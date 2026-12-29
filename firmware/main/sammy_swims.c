#include "sammy_swims.h"
#include "game_audio.h"
#include "src/misc/lv_area_private.h"
#include "src/misc/cache/instance/lv_image_cache.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <zlib.h>
#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#include "swims_panel.h"
#endif
#include "swims_art.h"

LV_FONT_DECLARE(game_font_16);
LV_FONT_DECLARE(game_font_24);
LV_FONT_DECLARE(game_font_30);
LV_FONT_DECLARE(swims_title_40);

// Physics and art share a 233-pixel world. The round panel draws each pixel at 2x.
enum { SIDE = 233, SURFACE = 33, SAND = 201, SHARK_X = 68, SPACING = 136, STEP_MS = 20 };
enum { HIGHEST_OPENING = 76, LOWEST_OPENING = 158, MIN_SHIFT = 11, MAX_SHIFT = 50, SPEED_RAMP_MS = 60000 };
enum { PANEL_SIDE = 2*SIDE, FRAME_BYTES = PANEL_SIDE*PANEL_SIDE*sizeof(uint16_t) };
typedef enum { TITLE, SWIMMING, FINISHED, UNAVAILABLE } phase_t;
typedef struct {
    float x;
    int top, bottom;
    bool passed;
} passage_t;

enum { FISH_0, REEF_0, FISH_1, REEF_1, BUBBLE_0, BUBBLE_1, BUBBLE_2, SHARK, ACTOR_COUNT };
typedef struct {
    enum swims_art art;
    int x, y;
    bool visible;
} actor_t;

static struct {
    lv_obj_t *screen, *scene, *heading, *prompt, *instruction, *score;
    lv_image_dsc_t frame;
    uint16_t *frame_pixels;
    actor_t actors[ACTOR_COUNT], previous[ACTOR_COUNT];
    passage_t passages[2];
    phase_t phase;
    uint8_t *atlas_pixels;
    lv_image_dsc_t images[ART_COUNT];
    sammy_avatar_t avatar;
    bool direct;
    uint32_t tick, elapsed, finished_at;
    unsigned points, best;
    int last_center;
    float y, velocity;
} game;

static lv_obj_t *layer(lv_obj_t *parent, int y, int h)
{
    lv_obj_t *obj = lv_obj_create(parent);
    lv_obj_remove_style_all(obj);
    lv_obj_remove_flag(obj, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_pos(obj, 0, y*2);
    lv_obj_set_size(obj, SIDE*2, h*2);
    return obj;
}

// Reserve the background, sprites and finished frame in external RAM for this visit.
static bool load_art(void)
{
#ifdef ESP_PLATFORM
    game.atlas_pixels = heap_caps_malloc(ART_RAW_BYTES + FRAME_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
#else
    game.atlas_pixels = malloc(ART_RAW_BYTES + FRAME_BYTES);
#endif
    if (!game.atlas_pixels) return false;
    uLongf length = ART_RAW_BYTES;
    if (uncompress(game.atlas_pixels, &length, swims_atlas, ART_PACKED_BYTES) != Z_OK || length != ART_RAW_BYTES) {
        free(game.atlas_pixels);
        game.atlas_pixels = NULL;
        return false;
    }
    for (int i = 0; i < ART_COUNT; ++i) {
        const uint16_t w = art_layout[i].w, h = art_layout[i].h;
        const lv_color_format_t format = art_layout[i].format;
        game.images[i] = (lv_image_dsc_t){
            .header = { .magic = LV_IMAGE_HEADER_MAGIC, .cf = format, .w = w, .h = h, .stride = w*2 },
            .data_size = w*h*(format == LV_COLOR_FORMAT_RGB565A8 ? 3 : 2),
            .data = game.atlas_pixels + art_layout[i].offset,
        };
    }
    game.frame = game.images[ART_SEA];
    game.frame_pixels = (uint16_t *)(game.atlas_pixels + ART_RAW_BYTES);
    memcpy(game.frame_pixels, game.frame.data, game.frame.data_size);
    game.frame.data = (const uint8_t *)game.frame_pixels;
    return true;
}

// All coordinates below are panel pixels. Restore the old rectangles, then paint
// the entire new pose before LVGL submits any of the panel's short DMA transfers.
static bool visible_area(actor_t actor, lv_area_t *area)
{
    if (!actor.visible) return false;
    const int w = art_layout[actor.art].w, h = art_layout[actor.art].h;
    *area = (lv_area_t){LV_MAX(0, actor.x), LV_MAX(2*SURFACE, actor.y),
                        LV_MIN(2*SIDE - 1, actor.x + w - 1), LV_MIN(2*SAND - 1, actor.y + h - 1)};
    return area->x1 <= area->x2 && area->y1 <= area->y2;
}

static void restore_rect(const lv_area_t *a)
{
    const uint16_t *sea = (const uint16_t *)game.images[ART_SEA].data;
    const size_t bytes = (a->x2 - a->x1 + 1)*sizeof(*game.frame_pixels);
    for (int y = a->y1; y <= a->y2; ++y) {
        const int start = y*PANEL_SIDE + a->x1;
        memcpy(game.frame_pixels + start, sea + start, bytes);
    }
}

static void paint_actor(actor_t actor, const lv_area_t *a)
{
    const lv_image_dsc_t *img = &game.images[actor.art];
    const uint16_t *rgb = (const uint16_t *)img->data;
    const uint8_t *mask = img->data + img->header.stride*img->header.h;
    const int width = a->x2 - a->x1 + 1;
    for (int y = a->y1; y <= a->y2; ++y) {
        const int source = (y - actor.y)*img->header.w + a->x1 - actor.x;
        uint16_t *dst = game.frame_pixels + y*PANEL_SIDE + a->x1;
        const uint8_t *alpha = mask + source;
        int x = 0;
        while (x < width) {
            while (x < width && !alpha[x]) ++x;
            const int start = x;
            while (x < width && alpha[x]) ++x;
            if (x > start) memcpy(dst + start, rgb + source + start, (x - start)*sizeof(*dst));
        }
    }
}

static void present(void)
{
    lv_area_t origin;
    lv_obj_get_coords(game.scene, &origin);
    lv_area_t damage[2*ACTOR_COUNT];
    unsigned count = 0;
    for (int i = 0; i < ACTOR_COUNT; ++i) {
        const actor_t old = game.previous[i], next = game.actors[i];
        if (old.visible == next.visible && old.x == next.x && old.y == next.y && old.art == next.art) continue;
        lv_area_t prev_box, next_box;
        const bool was_visible = visible_area(old, &prev_box);
        if (was_visible) {
            restore_rect(&prev_box);
            damage[count++] = prev_box;
        }
        if (visible_area(next, &next_box)) {
            if (was_visible && lv_area_is_on(&prev_box, &next_box))
                lv_area_join(&damage[count-1], &prev_box, &next_box);
            else damage[count++] = next_box;
        }
        game.previous[i] = next;
    }
    if (!count) return;
    for (int i = 0; i < ACTOR_COUNT; ++i) {
        lv_area_t box;
        if (visible_area(game.actors[i], &box)) paint_actor(game.actors[i], &box);
    }
#ifdef ESP_PLATFORM
    // Only the swimming playfield is label-free. Title, score, retry and home
    // remain normal LVGL content, backed by the same completed scene.
    if (game.phase == SWIMMING && game.direct && origin.x1 == 0 && origin.y1 == 0) {
        for (unsigned i = 0; i < count; ++i) {
            damage[i].x1 &= ~1; damage[i].y1 &= ~1;
            damage[i].x2 |= 1; damage[i].y2 |= 1;
        }
        if (swims_panel_present(game.frame_pixels, PANEL_SIDE, damage, count)) return;
        game.direct = false;
        lv_obj_invalidate(game.scene);
        return;
    }
#endif
    for (unsigned i = 0; i < count; ++i) {
        lv_area_move(&damage[i], origin.x1, origin.y1);
        lv_obj_invalidate_area(game.scene, &damage[i]);
    }
}

static lv_obj_t *caption(const char *text, const lv_font_t *font, uint32_t color, int y)
{
    lv_obj_t *obj = lv_label_create(game.screen);
    lv_label_set_text(obj, text);
    lv_obj_set_style_text_font(obj, font, 0);
    lv_obj_set_style_text_color(obj, lv_color_hex(color), 0);
    lv_obj_align(obj, LV_ALIGN_TOP_MID, 0, y*2);
    return obj;
}

static void show(lv_obj_t *obj, bool visible)
{
    lv_obj_set_flag(obj, LV_OBJ_FLAG_HIDDEN, !visible);
}

static void place_passage(passage_t *gate, float x)
{
    // Pick uniformly among the reachable heights above and below the last opening.
    const int high = LV_MAX(HIGHEST_OPENING, game.last_center - MAX_SHIFT);
    const int low = LV_MIN(LOWEST_OPENING, game.last_center + MAX_SHIFT);
    const int above = LV_MAX(0, game.last_center - MIN_SHIFT - high + 1);
    const int below = LV_MAX(0, low - (game.last_center + MIN_SHIFT) + 1);
    const int pick = (int)arc4random_uniform((uint32_t)(above + below));
    const int center = pick < above ? high + pick : game.last_center + MIN_SHIFT + (pick - above);
    game.last_center = center;

    const int half_gap = 33 - (game.points < 6 ? game.points : 6);
    gate->x = x;
    gate->top = center - half_gap;
    gate->bottom = center + half_gap;
    gate->passed = false;
}

static void draw_passage(int index)
{
    const passage_t *gate = &game.passages[index];
    const int x = lroundf(gate->x)*2;
    game.actors[2*index] = (actor_t){ART_SHOAL, x, gate->top*2 - art_layout[ART_SHOAL].h, true};
    game.actors[2*index + 1] = (actor_t){ART_CORAL, x, gate->bottom*2, true};
}

static void draw_swimmer(int x, int y, bool large)
{
    enum { UP, LEVEL, DOWN, TITLE_POSE };
    int angle = LEVEL;
    if (large) angle = TITLE_POSE;
    else if (game.velocity < -0.8f) angle = UP;
    else if (game.velocity > 0.8f) angle = DOWN;
    enum swims_art pose = swimmer_art[game.avatar][angle];
    game.actors[SHARK] = (actor_t){pose, x*2 - art_layout[pose].w/2, y*2 - art_layout[pose].h/2, true};
    for (int i=0; i<3; ++i) {
        const int drift = (game.elapsed/55 + i*8)%24;
        game.actors[BUBBLE_0 + i] = (actor_t){ART_BUBBLE, (x-12-drift)*2, (y+2-drift/3+(i%2)*3)*2, true};
    }
    present();
}

static void scoreboard(void)
{
    lv_label_set_text_fmt(game.score, "SCORE %u", game.points);
}

static void swim_stroke(void)
{
    game.velocity = -2.2f;
    game_audio_effect(GAME_AUDIO_TAP);
}

static void start(void)
{
    game.phase = SWIMMING;
    game.tick = lv_tick_get();
    game.elapsed = game.points = 0;
    game.y = 116;
    game_audio_start(GAME_AUDIO_SWIMS);
    swim_stroke();
    game.last_center = (int)game.y;
    place_passage(&game.passages[0], 184);
    place_passage(&game.passages[1], 184+SPACING);
    scoreboard();
    show(game.score, true);
    show(game.heading, false);
    show(game.instruction, false);
    show(game.prompt, false);
    for (int i=0; i<2; ++i) draw_passage(i);
    draw_swimmer(SHARK_X, lroundf(game.y), false);
}

static void finish(void)
{
    game.phase = FINISHED;
    game_audio_end_music();
    game_audio_effect(GAME_AUDIO_CRASH);
    game.finished_at = lv_tick_get();
    if (game.points > game.best) game.best = game.points;
    for (int i = FISH_0; i <= REEF_1; ++i) game.actors[i].visible = false;
    show(game.score, false);
    lv_label_set_text(game.heading, "GOOD SWIM!");
    lv_label_set_text_fmt(game.instruction, "Score %u   Best %u", game.points, game.best);
    lv_label_set_text(game.prompt, "TAP TO RETRY");
    show(game.heading, true);
    show(game.instruction, true);
    show(game.prompt, true);
    draw_swimmer(SIDE/2, 108, true);
    lv_display_trigger_activity(NULL);
}

static void press(lv_event_t *event)
{
    (void)event;
    if (game.phase == UNAVAILABLE) return;
    if (game.phase == SWIMMING) swim_stroke();
    else if (game.phase == TITLE || lv_tick_get() - game.finished_at >= 350) start();
}

bool sammy_swims_open(lv_obj_t *parent, sammy_avatar_t avatar)
{
    if (game.screen) return game.phase != UNAVAILABLE;
    game.screen = layer(parent, 0, SIDE);
    lv_obj_set_style_bg_opa(game.screen, LV_OPA_COVER, 0);
    lv_obj_add_flag(game.screen, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(game.screen, press, LV_EVENT_PRESSED, NULL);
    if (!load_art()) {
        game.phase = UNAVAILABLE;
        caption("Game unavailable", &game_font_24, 0xffefd0, 99);
        caption("PWR TO EXIT", &game_font_16, 0xe8dbbb, 126);
        return false;
    }
#ifdef ESP_PLATFORM
    game.direct = swims_panel_open();
#endif
    game.avatar = avatar;
    memset(game.actors, 0, sizeof(game.actors));
    memset(game.previous, 0, sizeof(game.previous));
    game.scene = lv_image_create(game.screen);
    lv_obj_remove_flag(game.scene, LV_OBJ_FLAG_CLICKABLE);
    lv_image_set_src(game.scene, &game.frame);
    lv_obj_update_layout(game.scene);
    game.heading = caption("SAMMY SWIMS", &swims_title_40, 0xffe9b9, 51);
    game.instruction = caption("Dodge fish and coral", &game_font_24, 0xd2f6ed, 147);
    game.prompt = caption("TAP TO SWIM", &game_font_30, 0xffdc89, 166);
    caption("PWR TO EXIT", &game_font_16, 0xe8dbbb, 209);
    game.score = caption("", &game_font_24, 0xffefd0, 12);
    show(game.score, false);
    game.phase = TITLE;
    game.tick = lv_tick_get();
    game.elapsed = 0;
    draw_swimmer(SIDE/2, 108, true);
    lv_display_trigger_activity(NULL);
    return true;
}

void sammy_swims_set_avatar(sammy_avatar_t avatar) { game.avatar = avatar; }

bool sammy_swims_active(void) { return game.screen != NULL; }

void sammy_swims_close(void)
{
    if (!game.screen) return;
    game_audio_stop();
#ifdef ESP_PLATFORM
    swims_panel_close();
#endif
    lv_obj_delete(game.screen);
    if (game.atlas_pixels) {
        lv_image_cache_drop(&game.frame);
        free(game.atlas_pixels);
        game.atlas_pixels = NULL;
        game.frame_pixels = NULL;
    }
    game.screen = NULL;
    lv_display_trigger_activity(NULL);
}

static void swim_step(void)
{
    game.velocity = fminf(3.6f, game.velocity + .105f);
    game.y += game.velocity;
    if (game.y-7 <= SURFACE || game.y+7 >= SAND) { finish(); return; }
    const float ramp = (float)LV_MIN(game.elapsed, SPEED_RAMP_MS) / SPEED_RAMP_MS;
    const float speed = 1.15f + .75f * ramp;
    for (int i=0; i<2; ++i) {
        passage_t *gate = &game.passages[i];
        gate->x -= speed;
        // Use the solid center of each sprite so grazing a tail or fin is safe.
        if (gate->x+5 < SHARK_X+11 && gate->x+25 > SHARK_X-10 &&
            (game.y-6 < gate->top-2 || game.y+7 > gate->bottom+3)) {
            finish();
            return;
        }
        if (!gate->passed && gate->x+30 < SHARK_X-10) {
            gate->passed = true;
            ++game.points;
            scoreboard();
        }
        if (gate->x < -32) place_passage(gate, gate->x+2*SPACING);
    }
}

void sammy_swims_tick(uint32_t now)
{
    if (!game.screen || game.phase == UNAVAILABLE) return;
    // Cap catch-up after a stalled frame so a delayed redraw cannot kill a run.
    if (now-game.tick > 100) game.tick = now-100;
    if (now-game.tick < STEP_MS) return;
    while (now-game.tick >= STEP_MS) {
        game.tick += STEP_MS;
        game.elapsed += STEP_MS;
        if (game.phase == SWIMMING) swim_step();
    }
    if (game.phase == SWIMMING) {
        for (int i=0; i<2; ++i) draw_passage(i);
        draw_swimmer(SHARK_X, lroundf(game.y), false);
    } else {
        draw_swimmer(SIDE/2, 108+lroundf(2*sinf(game.elapsed*.003f)), true);
    }
}
