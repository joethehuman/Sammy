#include "sammy.h"

#include <math.h>
#include <string.h>
#include <stdlib.h>
#include <zlib.h>
#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#endif

#include "sammy_regions.h"

extern const uint8_t sammy_atlas[] asm("_binary_sammy_atlas_start");

enum { ORIGIN_X = (466 - SAMMY_SIDE) / 2, ORIGIN_Y = 240 - SAMMY_SIDE / 2, PALETTE_BYTES = 512 };
LV_FONT_DECLARE(game_font_16);
LV_FONT_DECLARE(game_font_24);
static lv_image_dsc_t bitmap, small_bitmap;
static lv_obj_t *image;
static lv_obj_t *sleep_marks[3];
static uint16_t *pixels;
static uint16_t palette[256];
static int previous[SAMMY_PARTS];
static sammy_avatar_t current_avatar;
static uint8_t *frames;
static int side = SAMMY_SIDE;
static uint16_t edge[145];

static void map_edges(void)
{
    for (int i = 0; i <= 144; ++i) edge[i] = (i * side + 72) / 144;
}
static uint32_t swim_start, next_blink, wake_start;
static bool swimming, dozing, waking;
static float aperture;

// Expand only a changed patch. Native RGB565 lets LVGL blit the dirty rectangle
// directly, with no scaling, frame decode, or allocation in the animation loop.
static void paint(int x, int y, int w, int h, const uint8_t *src)
{
    for (int row = 0; row < h; ++row) {
        uint16_t *dst = pixels + edge[y + row] * side + edge[x];
        uint16_t *out = dst;
        for (int col = x; col < x + w; ++col) {
            uint16_t color = palette[*src++];
            for (int i = edge[col]; i < edge[col + 1]; ++i) *out++ = color;
        }
        size_t bytes = (edge[x+w] - edge[x]) * sizeof(*dst);
        for (int line = 1; line < edge[y+row+1] - edge[y+row]; ++line)
            memcpy(dst + line * side, dst, bytes);
    }
}

static void part(enum sammy_part id, int frame)
{
    if (!current_avatar || previous[id] == frame) return;
    const struct sammy_region *r = &regions[id];
    paint(r->x, r->y, r->w, r->h, frames + r->offset + frame*r->w*r->h);
    previous[id] = frame;
    lv_area_t box;
    lv_obj_get_coords(image, &box);
    box.x1 += edge[r->x];
    box.y1 += edge[r->y];
    box.x2 = box.x1 + (edge[r->x+r->w] - edge[r->x]) - 1;
    box.y2 = box.y1 + (edge[r->y+r->h] - edge[r->y]) - 1;
    lv_obj_invalidate_area(image, &box);
}

static void load_profile(sammy_avatar_t avatar)
{
    const int face = previous[FACE];
    if (!frames || avatar <= AVATAR_UNKNOWN || avatar >= AVATAR_COUNT) return;
    if (avatar != current_avatar) {
        uLongf length = SAMMY_ATLAS_BYTES;
        if (uncompress(frames, &length, sammy_atlas + sammy_blocks[avatar].offset,
                sammy_blocks[avatar].length) != Z_OK || length != SAMMY_ATLAS_BYTES) {
            current_avatar = AVATAR_UNKNOWN;
            return;
        }
        current_avatar = avatar;
        memcpy(palette, frames, sizeof(palette));
    }
    paint(0, 0, 144, 144, frames + PALETTE_BYTES);
    for (int i = 0; i < SAMMY_PARTS; ++i) previous[i] = -1;
    if (face >= 0) part(FACE, face);
    lv_obj_invalidate(image);
}

void sammy_create(lv_obj_t *parent, uint16_t *buffer)
{
    map_edges();
    pixels = buffer;
    bitmap = (lv_image_dsc_t){
        .header = { .magic = LV_IMAGE_HEADER_MAGIC, .cf = LV_COLOR_FORMAT_RGB565,
                    .w = SAMMY_SIDE, .h = SAMMY_SIDE, .stride = SAMMY_SIDE * 2 },
        .data_size = SAMMY_BUFFER_BYTES, .data = (uint8_t *)pixels,
    };
    small_bitmap = bitmap;
    small_bitmap.header.w = small_bitmap.header.h = 288;
    small_bitmap.header.stride = 288 * sizeof(*pixels);
    small_bitmap.data_size = 288 * small_bitmap.header.stride;
    image = lv_image_create(parent);
    lv_image_set_src(image, &bitmap);
    lv_obj_set_pos(image, ORIGIN_X, ORIGIN_Y);
    lv_obj_remove_flag(image, LV_OBJ_FLAG_CLICKABLE);
#ifdef ESP_PLATFORM
    frames = heap_caps_malloc(SAMMY_ATLAS_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
#else
    frames = malloc(SAMMY_ATLAS_BYTES);
#endif
    load_profile(AVATAR_BLUE);
    for (unsigned i = 0; i < 3; ++i) {
        sleep_marks[i] = lv_label_create(parent);
        lv_label_set_text_static(sleep_marks[i], i == 2 ? "Z" : "z");
        lv_obj_set_style_text_font(sleep_marks[i], i == 2 ? &game_font_24 : &game_font_16, 0);
        lv_obj_set_style_text_color(sleep_marks[i], lv_color_hex(0xa8ddd9), 0);
        lv_obj_remove_flag(sleep_marks[i], LV_OBJ_FLAG_CLICKABLE);
    }
    sammy_animate(TURN_READY, WAKE_NONE, 0, lv_tick_get());
}

void sammy_compact(bool compact)
{
    if (compact == (side == 288)) return;
    side = compact ? 288 : SAMMY_SIDE;
    map_edges();
    lv_image_set_src(image, compact ? &small_bitmap : &bitmap);
    lv_obj_set_pos(image, compact ? 89 : ORIGIN_X, compact ? 29 : ORIGIN_Y);
    load_profile(current_avatar);
}

void sammy_set_avatar(sammy_avatar_t avatar)
{
    if (current_avatar != avatar) load_profile(avatar);
}

void sammy_swim(uint32_t now)
{
    swim_start = now;
    swimming = true;
}

static int eyelids(bool resting, wake_stage_t wake, uint32_t now)
{
    if (resting) return 4;
    if (wake != WAKE_NONE) {
        // The clock moves the lids. Only transport milestones let them open wider.
        static const uint8_t lids[] = {4, 4, 3, 2, 1, 1, 1, 1, 2, 3, 4, 3, 2, 1, 1, 2, 3};
        int drowsiest_open = wake == WAKE_REQUESTED ? 3 : wake == WAKE_DIALING ? 2 : 1;
        return LV_MAX(drowsiest_open, lids[((now - wake_start) / 105) % sizeof(lids)]);
    }
    const int32_t blink_ms = (int32_t)(now - next_blink);
    if (blink_ms < 0) return 0;
    if (blink_ms < 200) return blink_ms < 80 ? 1 + blink_ms/20 : (200-blink_ms+29)/30;
    next_blink = now + 2600 + now%2101;
    return 0;
}

void sammy_animate(turn_state_t state, wake_stage_t wake, uint16_t audio_level, uint32_t now)
{
    const bool resting = side == SAMMY_SIDE && (state == TURN_READY || state == TURN_OFFLINE || state == TURN_ERROR);
    if (wake != WAKE_NONE && !waking) wake_start = now;
    if (!resting && wake == WAKE_NONE && (waking || dozing)) next_blink = now + 2700;
    dozing = resting;
    waking = wake != WAKE_NONE;
    unsigned marks = resting || wake == WAKE_REQUESTED ? 3 : wake == WAKE_DIALING ? 2 :
                     wake == WAKE_WAITING_FOR_READY ? 1 : 0;
    for (unsigned i = 0; i < 3; ++i) {
        lv_obj_set_flag(sleep_marks[i], LV_OBJ_FLAG_HIDDEN, i >= marks);
        if (i >= marks) continue;
        unsigned phase = (now % 2700 + i*900) % 2700;
        int fade = LV_MIN(phase, 2700 - phase);
        int opacity = resting ? 210 : 65 + 35 * marks;
        lv_obj_set_pos(sleep_marks[i], 306 + phase*29/2700, 158 - (int)(phase*46/2700));
        lv_obj_set_style_text_opa(sleep_marks[i], LV_MIN(fade, 500)*opacity/500, 0);
    }
    const uint32_t elapsed = now - swim_start;
    if (swimming && elapsed >= 750) {
        swimming = false;
        lv_display_trigger_activity(NULL);
    }
    const float stroke = swimming ? sinf(3.141593f * elapsed / 750) : 0;
    lv_obj_set_pos(image, (side == 288 ? 89 : ORIGIN_X) + lroundf(9 * stroke), (side == 288 ? 29 : ORIGIN_Y) - lroundf(5 * stroke));

    const float cycle = (now % 3600) * (6.283185f / 3600);
    const float beat = swimming ? sinf(elapsed * .015f) * 3 : sinf(cycle) * (resting ? .55f : 1.25f);
    part(TAIL, 3 + lroundf(beat));
    part(NEAR_FIN, 3 + lroundf(swimming ? 2.6f*sinf(elapsed*.015f-.5f) : sinf(cycle-.65f)*1.15f));
    part(FAR_FIN, 3 - lroundf(beat*.75f));
    part(DORSAL, 3 + lroundf(sinf(cycle+.5f) * (state == TURN_THINKING ? 1.7f : 1.0f)));

    const int blink = eyelids(resting, wake, now);
    const int brow = resting || wake == WAKE_REQUESTED ? 1 : state == TURN_WAKING || state == TURN_LISTENING || swimming ? 0 :
                     state == TURN_THINKING ? 2 : (sinf(cycle*.999f) > .72f ? 0 : 1);
    part(FACE, brow*5 + blink);

    // Audio frames arrive every 20 ms. A quicker attack and slower release
    // keep syllable peaks legible while letting the mouth settle in pauses.
    const float target = state == TURN_SPEAKING && audio_level > 45
                         ? fminf(8, sqrtf((audio_level-45)/1800.0f)*8) : 0;
    aperture = state == TURN_SPEAKING ? aperture + (target-aperture)*(target>aperture ? .80f : .52f) : 0;
    part(JAW, lroundf(aperture));
}

bool sammy_hit(lv_point_t point)
{
    lv_area_t area;
    lv_obj_get_coords(image, &area);
    if (point.x < area.x1 || point.x > area.x2 || point.y < area.y1 || point.y > area.y2) return false;
    return pixels[(point.y-area.y1)*side + point.x-area.x1] != pixels[0];
}

void sammy_portrait(lv_obj_t *parent)
{
    part(FACE, 5); // Open eyes, level brow.
    part(JAW, 0);
    lv_obj_t *portrait = lv_image_create(parent);
    lv_image_set_src(portrait, &bitmap);
    lv_image_set_scale(portrait, 104); // 154 px on the ringing screen
    lv_obj_set_pos(portrait, ORIGIN_X, 125 - SAMMY_SIDE / 2);
    lv_obj_remove_flag(portrait, LV_OBJ_FLAG_CLICKABLE);
}
