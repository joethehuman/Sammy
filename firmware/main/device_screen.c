#include "device_screen.h"
#include "menu_palette.h"
#include "schedule_icon.h"
#include "muse_voice.h"
#include "sammy.h"
#include "sammy_swims.h"
#include "sammy_hoops.h"
#include "wifi_screen.h"
#include "family_pair.h"
#include "swipe_trace.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { MINT = 0xbaf4de, WAVE_POINTS = 23, WAVE_SWEEP_DEGREES = 20 };
// Measured clockwise from 12 o'clock on Waveshare's 1.75C enclosure drawing.
static const float pwr_button_degrees = 47.5f;
static const float radians_per_degree = 3.14159265f / 180.0f;
LV_FONT_DECLARE(settings_font_24);
LV_FONT_DECLARE(game_font_30);
LV_FONT_DECLARE(timer_digits_52);
LV_FONT_DECLARE(game_font_24);
LV_FONT_DECLARE(game_font_16);

enum { QUESTION_WIDTH = 330, QUESTION_MAX_HEIGHT = 94, QUESTION_LINE_SPACE = -2 };
enum { SHIMMER_BASE = 0x84c7c8, VOICE_TEAL = 0x4f9199, CALL_BLUE = 0x449fc0, CALL_WAIT = 0x386477, NOTE_RED = 0xea5454 };

enum { BAR_COUNT = 4 };
typedef struct {
    lv_obj_t *bars[BAR_COUNT];
    uint8_t level;
    device_level_cb_t change;
} level_control_t;

static struct {
    uint32_t rim;
    int rim_width, angle;
    lv_obj_t *home, *settings, *dot, *line, *hint;
    lv_obj_t *game_panel, *counter, *question, *game_status, *game_icon, *glints;
    lv_obj_t *shimmer_label;
    game_display_t game;
    lv_obj_t *battery_label, *battery_cells[5], *low_battery, *voice_warning;
    bool low, service_failed;
    level_control_t volume, brightness;
    lv_timer_t *battery_timer;
    battery_reading_t (*read_battery)(void);
    lv_point_precise_t wave[WAVE_POINTS];
    uint16_t history[WAVE_POINTS], amplitude;
    uint32_t sampled, last_frame;
    uint32_t voice_notice_at;
    muse_phase_t voice_phase;
    turn_state_t state;
    bool asleep, full, wifi_online;
    sammy_avatar_t avatar;
    wake_stage_t wake_stage;
} ui;

static void visible(lv_obj_t *obj, bool show)
{
    lv_obj_set_flag(obj, LV_OBJ_FLAG_HIDDEN, !show);
}

static lv_obj_t *panel(lv_obj_t *parent, int x, int y, int w, int h)
{
    lv_obj_t *obj = lv_obj_create(parent);
    lv_obj_remove_style_all(obj);
    lv_obj_remove_flag(obj, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_pos(obj, x, y);
    lv_obj_set_size(obj, w, h);
    return obj;
}

lv_obj_t *device_screen_create_status_dot(lv_obj_t *parent)
{
    lv_obj_t *dot = panel(parent, 229, 28, 8, 8);
    lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(dot, lv_color_hex(0xe66e69), 0);
    lv_obj_set_style_bg_opa(dot, LV_OPA_COVER, 0);
    return dot;
}

static lv_obj_t *label(lv_obj_t *parent, const char *str, const lv_font_t *font)
{
    lv_obj_t *obj = lv_label_create(parent);
    lv_label_set_text(obj, str);
    lv_obj_set_style_text_font(obj, font, 0);
    lv_obj_set_style_text_color(obj, lv_color_hex(MENU_INK), 0);
    return obj;
}

static void draw_trace(void)
{
    bool changed = false;
    for (int i = 0; i < WAVE_POINTS; ++i) {
        const float u = (float)i/(WAVE_POINTS-1);
        const float angle = (pwr_button_degrees + (u - .5f) * WAVE_SWEEP_DEGREES) * radians_per_degree;
        const float level = fminf(1, ui.history[i]/2400.0f);
        const float radius = 221 + (ui.state == TURN_LISTENING ? (i%2 ? -1 : 1)*level*7*sinf(3.141593f*u) : 0);
        int x = lroundf(233+radius*sinf(angle))-345;
        int y = lroundf(233-radius*cosf(angle))-39;
        changed |= ui.wave[i].x != x || ui.wave[i].y != y;
        ui.wave[i] = (lv_point_precise_t){x, y};
    }
    if (changed) lv_obj_invalidate(ui.line);
}

static void draw_shimmer(lv_event_t *event)
{
    lv_obj_t *label = lv_event_get_target_obj(event);
    if (label != ui.shimmer_label) return;
    const char *text = lv_label_get_text(label);
    const int length = (int)strlen(text);
    const int peak = (int)(ui.last_frame % 2000) * (length + 5) * 16 / 1700 - 40;
    lv_area_t area;
    lv_obj_get_content_coords(label, &area);
    lv_draw_label_dsc_t letter;
    lv_draw_label_dsc_init(&letter);
    letter.font = lv_obj_get_style_text_font(label, LV_PART_MAIN);
    letter.color = lv_color_hex(0xeaffec);
    for (int i = 0; i < length; ++i) {
        int strength = 255 - 7 * abs(16*i - peak);
        if (strength <= 0) continue;
        lv_point_t pos;
        lv_label_get_letter_pos(label, i, &pos);
        pos.x += area.x1;
        pos.y += area.y1;
        letter.opa = strength;
        lv_draw_character(lv_event_get_layer(event), &letter, &pos, text[i]);
    }
}

static void hint(void)
{
    const bool interrupted = ui.state == TURN_ERROR || ui.state == TURN_OFFLINE ||
                             ui.state == TURN_RECONNECTING;
    if (ui.game.phase != GAME_OFF) {
        const bool listening = ui.state == TURN_LISTENING;
        const bool guess = ui.game.phase == GAME_GUESS || ui.game.phase == GAME_WON;
        const char *cue = listening ? "YOUR TURN" :
            ui.state == TURN_THINKING ? "THINKING" : guess ? "MY GUESS" : "SAMMY";
        if (ui.game.phase == GAME_WON) cue = "GOT IT";
        const uint32_t accent = guess && !listening ? 0xffcf57 : SHIMMER_BASE;
        ui.shimmer_label = interrupted ? NULL : ui.game_status;
        lv_label_set_text_static(ui.game_status, cue);
        lv_obj_set_style_text_color(ui.game_status, lv_color_hex(accent), 0);
        visible(ui.game_status, !interrupted);
        visible(ui.game_icon, listening && !interrupted);
        visible(ui.glints, guess);
        visible(ui.hint, false);
        return;
    }
    ui.shimmer_label = NULL;

}

static lv_obj_t *block(lv_obj_t *parent, int x, int y, int w, int h, uint32_t color)
{
    lv_obj_t *obj = panel(parent, x, y, w, h);
    lv_obj_set_style_bg_color(obj, lv_color_hex(color), 0);
    lv_obj_set_style_bg_opa(obj, LV_OPA_COVER, 0);
    return obj;
}

// Tiny stepped shapes use the same pixel vocabulary as the sprite atlas.
static void star(lv_obj_t *parent, int x, int y, int unit)
{
    block(parent, x+2*unit, y, unit, 5*unit, 0xffcc49);
    block(parent, x, y+2*unit, 5*unit, unit, 0xffcc49);
    block(parent, x+unit, y+unit, 3*unit, 3*unit, 0xffdf73);
    block(parent, x+2*unit, y+2*unit, unit, unit, 0xfff5cc);
}

static struct {
    lv_obj_t *page, *timer_value, *alarm_value, *day, *status, *home_icon[2], *row_icon[2];
    lv_obj_t *rows, *empty, *empty_title;
    schedule_icon_t icons[2];
} schedule;

typedef struct {
    lv_obj_t *page;
    int offset;
    lv_dir_t edge;
    bool open;
} swipe_panel_t;

static void refresh_battery(lv_timer_t *timer);
static swipe_panel_t alarms_panel, games_panel, settings_panel;
static lv_obj_t *games_status, *transition_input;
static bool (*start_questions)(void);
enum { PANEL_SIZE = 466, MENU_WIDTH = 322, MENU_X = (PANEL_SIZE-MENU_WIDTH)/2 };

// The home page is fixed at (0,0). Its border spans the entire display, but
// only the perimeter changes. Leave the middle to Sammy's own dirty areas.
enum { RADIUS = PANEL_SIZE / 2, RIM_WIDTH = 2, LAP_MS = 3000, HALF_SWEEP = 28 };

static lv_area_t rim_area(int start, int end)
{
    lv_area_t area;
    lv_draw_arc_get_area(RADIUS, RADIUS, RADIUS, (start+360)%360, (end+360)%360,
                         RIM_WIDTH, false, &area);
    lv_area_increase(&area, 2, 2); // Include antialiasing and angle rounding.
    return area;
}

static void invalidate_rim(int start, int end)
{
    lv_area_t area = rim_area(start, end);
    lv_obj_invalidate_area(ui.home, &area);
}

static bool moving_rim(void)
{
    return ui.rim == CALL_BLUE && ui.game.phase == GAME_OFF;
}

static void draw_voice_rim(lv_event_t *event)
{
    if (!ui.rim) return;
    lv_layer_t *layer = lv_event_get_layer(event);
    lv_draw_arc_dsc_t arc;
    lv_draw_arc_dsc_init(&arc);
    arc.center = (lv_point_t){RADIUS, RADIUS};
    arc.radius = RADIUS;
    arc.width = ui.rim_width;
    arc.color = lv_color_hex(ui.rim);
    arc.start_angle = 0;
    arc.end_angle = 360;
    lv_draw_arc(layer, &arc);

    if (!moving_rim()) return;
    // Nest translucent arcs over the unbroken blue. Both ends taper equally.
    // Skip draw tasks outside the current partial display buffer.
    arc.color = lv_color_hex(0xbcfaff);
    static const uint8_t opacity[] = {20, 36, 52, 66, 72, 68, 50};
    for (int i = 0; i < (int)sizeof(opacity); ++i) {
        int half = HALF_SWEEP - 4*i;
        int start = ui.angle - half, end = ui.angle + half;
        lv_area_t area = rim_area(start, end);
        if (area.x2 < layer->buf_area.x1 || area.x1 > layer->buf_area.x2 ||
            area.y2 < layer->buf_area.y1 || area.y1 > layer->buf_area.y2) continue;
        arc.start_angle = (start + 360) % 360;
        arc.end_angle = end % 360;
        arc.opa = opacity[i];
        lv_draw_arc(layer, &arc);
    }
}

static int highlight_angle(uint32_t now)
{
    return now % LAP_MS * 360 / LAP_MS;
}

static void set_rim(uint32_t color, int width, uint32_t now)
{
    if (ui.rim == color && (!color || ui.rim_width == width)) return;
    ui.rim = color;
    ui.rim_width = width;
    if (moving_rim()) ui.angle = highlight_angle(now);

    // Interleave quadrants so transfers don't trace a growing circle. Use 16
    // of LVGL's 32 invalidation slots, leaving room for the caption and face.
    for (int i = 0; i < 4; ++i)
        for (int q = 0; q < 360; q += 90)
            invalidate_rim(q + i*90/4, q + (i+1)*90/4);
    lv_timer_ready(lv_display_get_refr_timer(lv_obj_get_display(ui.home)));
}

static void invalidate_sweep(int start, int end)
{
    // Short sections keep the diagonal bounding boxes small.
    for (int i = start; i < end; i += 14)
        invalidate_rim(i, LV_MIN(i+14, end));
}

static void move_highlight(uint32_t now)
{
    int angle = highlight_angle(now);
    if (ui.angle == angle) return;
    int step = (angle - ui.angle + 360) % 360;
    // Normally repaint the union. After a stall, skip the intervening arc.
    if (step > 12) {
        invalidate_sweep(ui.angle-HALF_SWEEP, ui.angle+HALF_SWEEP);
        step = 0;
    }
    invalidate_sweep(angle-HALF_SWEEP-step, angle+HALF_SWEEP);
    ui.angle = angle;
}

static struct {
    lv_point_t press;
    swipe_panel_t *panel;
    uint32_t pressed_at;
    int origin, peak;
    lv_timer_t *reader;
    bool from_home, interrupted;
    bool tracking, dragging, moved, held, tap;
    level_control_t *control;
    bool adjusting;
    uint8_t initial_level;
} gesture;

enum { BAR_X = 87, VOLUME_Y = 178, BRIGHTNESS_Y = 274, BAR_WIDTH = 67, GAP = 8, PITCH = BAR_WIDTH + GAP };

static void show_level(level_control_t *control, uint8_t level)
{
    control->level = level;
    for (int i = 0; i < BAR_COUNT; ++i)
        lv_obj_set_style_bg_color(control->bars[i], lv_color_hex(i < level ? MENU_ACCENT : MENU_TRACK), 0);
}

// All the bed and gaps are targets. Once a horizontal drag wins, keep it
// even outside the row. Four pixels of hysteresis steady a finger on a gap.
static void adjust_level(level_control_t *control, int x, bool dragging)
{
    const int relative = x - BAR_X + GAP / 2;
    int level = LV_CLAMP(1, 1 + relative / PITCH, BAR_COUNT);
    if (dragging && relative >= (control->level-1)*PITCH-4 && relative < control->level*PITCH+4) return;
    if (level == control->level) return;
    show_level(control, level);
    control->change(level, false);
}

static void choose_game(lv_event_t *event)
{
    if (!gesture.tap) return;
    int index = (int)(intptr_t)lv_event_get_user_data(event);
    if (index == 2 && !start_questions()) {
        lv_label_set_text(games_status,"CONNECTION UNAVAILABLE");
        return;
    }
    device_screen_settings(false);
    if (index == 0) device_screen_start_swims();
    if (index == 1) device_screen_start_hoops();
}

static void end_contact(void)
{
    if (gesture.reader) lv_timer_set_period(gesture.reader, LV_DEF_REFR_PERIOD);
    gesture.reader = NULL;
    gesture.tracking = false;
}

static void cancel_contact(void)
{
    if (gesture.tracking) swipe_trace_end("cancel", NULL);
    end_contact();
    gesture.tap = false;
}

static void battery_after_settle(void)
{
    if (ui.asleep) return;
    lv_timer_set_period(ui.battery_timer, 250);
    lv_timer_reset(ui.battery_timer);
    lv_timer_resume(ui.battery_timer);
}

// Page coordinates stay fixed. Only the band swept by the leading edge
// changes. Bounds are half-open distances from the panel's entry edge.
static lv_area_t panel_band(const swipe_panel_t *r, int start, int end)
{
    if (r->edge == LV_DIR_TOP) return (lv_area_t){0, start, PANEL_SIZE-1, end-1};
    if (r->edge == LV_DIR_LEFT) return (lv_area_t){start, 0, end-1, PANEL_SIZE-1};
    return (lv_area_t){PANEL_SIZE-end, 0, PANEL_SIZE-start-1, PANEL_SIZE-1};
}

enum { EDGE_WIDTH = 2 };

static void clip_panel(lv_event_t *event)
{
    swipe_panel_t *r = lv_event_get_user_data(event);
    if (r->offset == PANEL_SIZE) return;
    lv_area_t shown = panel_band(r, 0, r->offset);
    if (lv_event_get_code(event) == LV_EVENT_COVER_CHECK) {
        // Never start drawing at an opaque child across the reveal boundary.
        const lv_area_t *area = lv_event_get_cover_area(event);
        if (area->x1 < shown.x1 || area->x2 > shown.x2 || area->y2 > shown.y2)
            lv_event_set_cover_res(event, LV_COVER_RES_MASKED);
        return;
    }
    lv_layer_t *layer = lv_event_get_layer(event);
    if (lv_event_get_code(event) == LV_EVENT_DRAW_MAIN_BEGIN) {
        // LVGL 9.5 restores the incoming clip after this subtree.
        lv_area_t *clip = &layer->_clip_area;
        clip->x1 = LV_MAX(clip->x1, shown.x1);
        clip->x2 = LV_MIN(clip->x2, shown.x2);
        clip->y2 = LV_MIN(clip->y2, shown.y2);
    } else {
        // Both backgrounds match. Keep movement visible even over empty space.
        lv_area_t edge = panel_band(r, LV_MAX(0, r->offset-EDGE_WIDTH), r->offset);
        lv_draw_rect_dsc_t line;
        lv_draw_rect_dsc_init(&line);
        line.bg_color = lv_color_hex(MENU_TRACK);
        lv_draw_rect(layer, &line, &edge);
    }
}

static void move_panel(void *var, int32_t offset)
{
    swipe_panel_t *r = var;
    int old = r->offset;
    if (old == offset) return;
    r->offset = offset;
    lv_display_t *display = lv_obj_get_display(r->page);
    if (!old || !offset) {
        // Suppress only the automatic full-page invalidation on show/hide.
        lv_display_enable_invalidation(display, false);
        visible(r->page, offset != 0);
        lv_display_enable_invalidation(display, true);
    }
    lv_obj_set_flag(transition_input, LV_OBJ_FLAG_CLICKABLE, offset && offset < PANEL_SIZE);
    lv_area_t dirty = panel_band(r, LV_MAX(0, LV_MIN(old, offset)-EDGE_WIDTH), LV_MAX(old, offset));
    lv_obj_invalidate_area(lv_obj_get_parent(r->page), &dirty);
    swipe_trace_move();
}

static void page_touch(lv_event_t *event);

static void setup_panel(swipe_panel_t *r, lv_obj_t *page, lv_dir_t edge)
{
    r->page = page;
    r->edge = edge;
    visible(page, false);
    lv_obj_add_event_cb(page, clip_panel, LV_EVENT_COVER_CHECK, r);
    lv_obj_add_event_cb(page, clip_panel, LV_EVENT_DRAW_MAIN_BEGIN, r);
    lv_obj_add_event_cb(page, clip_panel, LV_EVENT_DRAW_POST, r);
}

static void panel_settled(swipe_panel_t *panel)
{
    if ((panel == &settings_panel && panel->open) ||
        (!panel->open && !settings_panel.open && !alarms_panel.open && !games_panel.open)) battery_after_settle();
    swipe_trace_settled();
}

static void settle_completed(lv_anim_t *animation)
{
    panel_settled(animation->var);
}

static void settle_panel(swipe_panel_t *r, bool open, bool animate)
{
    lv_anim_delete(r, move_panel);
    r->open = open;
    if (r == &games_panel && !open && *lv_label_get_text(games_status)) lv_label_set_text(games_status,"");
    int target = open ? PANEL_SIZE : 0;
    if (!animate || target == r->offset) {
        move_panel(r, target);
        panel_settled(r);
        return;
    }
    lv_anim_t a;
    lv_anim_init(&a);
    lv_anim_set_var(&a, r);
    lv_anim_set_exec_cb(&a, move_panel);
    lv_anim_set_values(&a, r->offset, target);
    lv_anim_set_duration(&a, 120 + abs(target-r->offset)/4);
    lv_anim_set_completed_cb(&a, settle_completed);
    lv_anim_set_path_cb(&a, lv_anim_path_ease_out);
    lv_anim_start(&a);
}

static void activate_settings(bool open, bool animate)
{
    if (open) device_screen_end_local_game();
    family_pair_close();
    wifi_screen_close();
    lv_timer_pause(ui.battery_timer);
    settle_panel(&settings_panel, open, animate);
}

static swipe_panel_t *current_panel(void)
{
    if (settings_panel.open || settings_panel.offset) return &settings_panel;
    if (alarms_panel.open || alarms_panel.offset) return &alarms_panel;
    if (games_panel.open || games_panel.offset) return &games_panel;
    return NULL;
}

enum {
    TOUCH_SLOP = 10, PREVIEW_DISTANCE = 16, FLICK_DISTANCE = 24,
    FLICK_MS = 150, SWIPE_DISTANCE = 42, CORRECTION_DISTANCE = 32,
    SETTINGS_START = PANEL_SIZE * 2 / 5
};

static swipe_panel_t *home_direction(int dx, int dy)
{
    int x = abs(dx), y = abs(dy);
    if (LV_MAX(x, y) < PREVIEW_DISTANCE) return NULL;
    // Require stronger evidence early. A longer diagonal can be less exact.
    int margin = LV_MAX(x, y) < SWIPE_DISTANCE ? 4 : 8;
    if (x*margin > y*(margin+1)) return dx > 0 ? &games_panel : &alarms_panel;
    if (dy*margin > x*(margin+1) && gesture.press.y <= SETTINGS_START) return &settings_panel;
    return NULL;
}

static bool along_panel(const swipe_panel_t *r, int dx, int dy)
{
    return r->edge == LV_DIR_TOP ? abs(dy) >= abs(dx) : abs(dx) >= abs(dy);
}

static void track_direction(int dx, int dy, bool idle)
{
    swipe_panel_t *r = gesture.panel;
    if (gesture.from_home) {
        if (!idle || gesture.peak > CORRECTION_DISTANCE) return;
        swipe_panel_t *candidate = home_direction(dx, dy);
        if (!candidate || candidate == r) return;
        // Undo a small false start before changing axes. Don't oscillate
        // between pages around the diagonal.
        if (r) {
            if (LV_MAX(abs(dx), abs(dy)) < SWIPE_DISTANCE) return;
            move_panel(r, 0);
        }
        gesture.panel = candidate;
        gesture.peak = 0;
    } else {
        if (gesture.dragging || LV_MAX(abs(dx), abs(dy)) < PREVIEW_DISTANCE) return;
        if (!along_panel(r, dx, dy)) return;
    }
    gesture.dragging = true;
}

static void page_touch(lv_event_t *event)
{
    const lv_event_code_t code = lv_event_get_code(event);
    if (code == LV_EVENT_LONG_PRESSED && gesture.tracking) gesture.held = true;
    if (code != LV_EVENT_PRESSED && code != LV_EVENT_PRESSING &&
        code != LV_EVENT_RELEASED && code != LV_EVENT_PRESS_LOST) return;
    if (ui.asleep || device_screen_questions_active() || device_screen_local_game_active()) return;
    lv_indev_t *input = lv_indev_active();
    if (!input) return;
    lv_point_t p;
    lv_indev_get_point(input, &p);
    const bool idle = ui.state == TURN_READY || ui.state == TURN_ERROR || ui.state == TURN_OFFLINE ||
                      (ui.voice_phase == MUSE_IDLE && ui.state == TURN_AWAKE);
    if (code == LV_EVENT_PRESSED) {
        cancel_contact();
        memset(&gesture, 0, sizeof(gesture));
        if (!idle) return;
        gesture.press = p;
        gesture.pressed_at = lv_tick_get();
        gesture.panel = current_panel();
        gesture.from_home = !gesture.panel;
        if (gesture.panel) {
            gesture.origin = gesture.panel->offset;
            gesture.interrupted = lv_anim_delete(gesture.panel, move_panel);
        }
        if (!gesture.interrupted && gesture.panel == &settings_panel && settings_panel.open &&
            settings_panel.offset == PANEL_SIZE && p.x >= 59 && p.x < 407) {
            if (p.y >= VOLUME_Y-6 && p.y < VOLUME_Y+58) gesture.control = &ui.volume;
            if (p.y >= BRIGHTNESS_Y-6 && p.y < BRIGHTNESS_Y+58) gesture.control = &ui.brightness;
            if (gesture.control) gesture.initial_level = gesture.control->level;
        }
        gesture.tracking = true;
        // Match the existing 10 ms button tick only for this contact.
        gesture.reader = lv_indev_get_read_timer(input);
        if (gesture.reader) lv_timer_set_period(gesture.reader, 10);
        swipe_trace_begin(p);
        return;
    }
    if (!gesture.tracking) return;
    const int dx = p.x-gesture.press.x, dy = p.y-gesture.press.y;
    const bool released = code == LV_EVENT_RELEASED;
    const bool lost = code == LV_EVENT_PRESS_LOST;
    level_control_t *control = gesture.control;
    if (control && !gesture.dragging) {
        bool horizontal = abs(dx) > TOUCH_SLOP && abs(dx) > abs(dy);
        bool tap = released && abs(dx) <= TOUCH_SLOP && abs(dy) <= TOUCH_SLOP;
        if (gesture.adjusting || horizontal || tap) {
            if (!lost) adjust_level(control, p.x, gesture.adjusting);
            gesture.adjusting = true;
            if (released || lost) {
                end_contact();
                swipe_trace_end(control == &ui.volume ? "volume" : "brightness", NULL);
                if (released && control->level != gesture.initial_level) control->change(control->level, true);
            }
            return;
        }
    }
    if (abs(dx)>TOUCH_SLOP || abs(dy)>TOUCH_SLOP) {
        gesture.moved = true;
        bool first = !gesture.dragging;
        if (!lost) track_direction(dx, dy, idle);
        if (first && gesture.dragging) lv_timer_ready(lv_display_get_refr_timer(lv_obj_get_display(ui.home)));
    }
    swipe_panel_t *r = gesture.panel;
    int progress = 0;
    if (gesture.dragging && !lost) {
        int delta = r->edge == LV_DIR_TOP ? dy : r->edge == LV_DIR_LEFT ? dx : -dx;
        progress = r->open ? -delta : delta;
        gesture.peak = LV_MAX(gesture.peak, progress);
        if (!released) move_panel(r, LV_CLAMP(0, gesture.origin+delta, PANEL_SIZE));
    }
    if (!released && !lost) return;
    end_contact();
    if (!gesture.dragging && !gesture.interrupted) {
        gesture.tap = released && idle && !gesture.moved && !gesture.held &&
            (!r || (r->open && r->offset == PANEL_SIZE));
        swipe_trace_end(lost ? "lost" : gesture.tap ? "tap" : "rejected", NULL);
        if (gesture.tap && !r && sammy_hit(p)) sammy_swim(lv_tick_get());
        return;
    }
    uint32_t elapsed = lv_tick_elaps(gesture.pressed_at);
    // Short travel needs a quick finish (at least 160 px/s on average).
    // A deliberate drag has no deadline. Never extrapolate a lone point.
    bool flick = progress >= FLICK_DISTANCE && elapsed <= FLICK_MS;
    bool reversed = gesture.peak-progress >= CORRECTION_DISTANCE;
    bool directed = gesture.from_home ? home_direction(dx, dy) == r : along_panel(r, dx, dy);
    bool commit = released && idle && directed && !reversed && (progress >= SWIPE_DISTANCE || flick);
    bool open = commit ? !r->open : r->open;
    swipe_trace_end(lost ? "lost" : !commit ? "return" : open ? "open" : "close",
                    r == &settings_panel ? "settings" : r == &games_panel ? "games" : "alarms");
    if (r == &settings_panel && open != r->open) activate_settings(open, true);
    else settle_panel(r,open,true);
}

static lv_obj_t *menu_text(lv_obj_t *parent, const char *text, const lv_font_t *font,
                           int x, int y, uint32_t color)
{
    lv_obj_t *obj = label(parent, text, font);
    lv_obj_set_style_text_color(obj, lv_color_hex(color), 0);
    if (x < 0) lv_obj_align(obj, LV_ALIGN_TOP_MID, 0, y);
    else lv_obj_set_pos(obj, x, y);
    return obj;
}

static void swipe_hint(lv_obj_t *page, lv_dir_t entry_edge)
{
    static const lv_point_precise_t up[] = {{3, 10}, {12, 3}, {21, 10}};
    static const lv_point_precise_t left[] = {{16, 1}, {8, 7}, {16, 13}};
    static const lv_point_precise_t right[] = {{8, 1}, {16, 7}, {8, 13}};
    lv_obj_t *arrow = lv_line_create(page);
    lv_obj_set_size(arrow, 25, 15);
    lv_obj_align(arrow, LV_ALIGN_BOTTOM_MID, 0, -20);
    lv_obj_set_style_line_color(arrow, lv_color_hex(MENU_ACCENT), 0);
    lv_obj_set_style_line_width(arrow, 2, 0);
    lv_obj_set_style_line_opa(arrow, LV_OPA_40, 0);
    lv_obj_set_style_line_rounded(arrow, true, 0);
    lv_line_set_points(arrow, entry_edge == LV_DIR_TOP ? up : entry_edge == LV_DIR_LEFT ? left : right, 3);
}

static lv_obj_t *menu_page(lv_obj_t *root, swipe_panel_t *r, lv_dir_t edge, const char *title)
{
    lv_obj_t *page = panel(root, 0, 0, PANEL_SIZE, PANEL_SIZE);
    setup_panel(r, page, edge);
    lv_obj_set_style_bg_color(page, lv_color_hex(MENU_BG), 0);
    lv_obj_set_style_bg_opa(page, LV_OPA_COVER, 0);
    lv_obj_add_flag(page, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_PRESS_LOCK);
    lv_obj_add_event_cb(page, page_touch, LV_EVENT_ALL, NULL);
    menu_text(page, title, &game_font_30, -1, 47, MENU_INK);
    swipe_hint(page, edge);
    return page;
}

static void menu_action(lv_obj_t *button)
{
    lv_obj_set_style_radius(button, 0, 0);
    lv_obj_set_style_shadow_width(button, 0, 0);
    lv_obj_set_style_border_side(button, LV_BORDER_SIDE_BOTTOM, 0);
    lv_obj_set_style_border_width(button, 4, 0);
    lv_obj_set_style_border_color(button, lv_color_hex(MENU_BUTTON_EDGE), 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(MENU_BUTTON), 0);
}

static lv_obj_t *menu_button(lv_obj_t *page, int x, int y, int width, int height,
                              lv_event_cb_t action, void *data)
{
    lv_obj_t *button = lv_button_create(page);
    // Keep instant press feedback without animating the entire row under a swipe.
    lv_obj_remove_style_all(button);
    lv_obj_set_style_bg_opa(button, LV_OPA_COVER, 0);
    lv_obj_set_pos(button, x, y);
    lv_obj_set_size(button, width, height);
    menu_action(button);
    lv_obj_set_style_pad_all(button, 0, 0);
    lv_obj_set_style_bg_color(button, lv_color_hex(MENU_BUTTON_PRESSED), LV_STATE_PRESSED);
    lv_obj_add_flag(button, LV_OBJ_FLAG_PRESS_LOCK);
    lv_obj_add_event_cb(button, page_touch, LV_EVENT_ALL, NULL);
    lv_obj_add_event_cb(button, action, LV_EVENT_SHORT_CLICKED, data);
    return button;
}

typedef struct {
    const char *title;
    uint32_t colors[3];
    const char *pixels[12];
} game_tile_t;

static const game_tile_t game_tiles[] = {
    {"SAMMY SWIMS", {0x62cedd, 0xf4f8e5, 0x102a45}, {
        ".......11...", "......111...", ".....1111...", "....11111...",
        "..11111111..", ".1111311111.", "111111111111", "112222222211",
        ".1222222221.", "...2222..11.", ".........1..", "............"}},
    {"SAMMY HOOPS", {0xffab64, 0xc95b42, 0xffe2a7}, {
        "...33333....", "..3112211...", ".311221111..", "31112211111.",
        "31112221111.", "11221122211.", "12211111221.", "22111111112.",
        ".1111111121.", ".111111122..", "..1111121...", "...22222...."}},
    {"20 QUESTIONS", {0x9477d2, 0xf8e8ff, 0x584779}, {
        "..11111111..", ".1111111111.", "111222211113", "112211221113",
        "111111221113", "111122211113", "111122111113", "111111111113",
        "111122111113", ".11111111133", "..333313333.", "......33...."}},
};

static void draw_game_tile(lv_event_t *event)
{
    const game_tile_t *tile = lv_event_get_user_data(event);
    lv_layer_t *layer = lv_event_get_layer(event);
    lv_area_t box;
    lv_obj_get_coords(lv_event_get_target_obj(event), &box);
    lv_draw_rect_dsc_t pixel;
    lv_draw_rect_dsc_init(&pixel);
    for (int row = 0; row < 12; row++) {
        for (int x = 0; x < 12;) {
            char color = tile->pixels[row][x];
            int end = x+1;
            while (end < 12 && tile->pixels[row][end] == color) end++;
            if (color != '.') {
                pixel.bg_color = lv_color_hex(tile->colors[color-'1']);
                lv_area_t block = {box.x1+4*x,box.y1+4*row,box.x1+4*end-1,box.y1+4*row+3};
                lv_draw_rect(layer,&pixel,&block);
            }
            x = end;
        }
    }
}

static void create_games(lv_obj_t *root)
{
    lv_obj_t *page = menu_page(root, &games_panel, LV_DIR_LEFT, "GAMES");
    for (int i = 0; i < (int)(sizeof(game_tiles)/sizeof(game_tiles[0])); i++) {
        lv_obj_t *row = menu_button(page, MENU_X, 112+i*86, MENU_WIDTH, 68, choose_game, (void *)(intptr_t)i);
        lv_obj_t *icon = panel(row, 22, 8, 48, 48);
        lv_obj_add_event_cb(icon,draw_game_tile,LV_EVENT_DRAW_MAIN,(void *)&game_tiles[i]);
        lv_obj_t *caption = label(row, game_tiles[i].title, &settings_font_24);
        lv_obj_set_style_text_color(caption, lv_color_hex(MENU_BG), 0);
        lv_obj_set_style_text_align(caption, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_width(caption, MENU_WIDTH-104);
        lv_obj_align(caption, LV_ALIGN_RIGHT_MID, -22, 0);
    }
    games_status = menu_text(page, "", &game_font_16, -1, 380, MENU_ACCENT);
}

static lv_obj_t *schedule_icon(lv_obj_t *parent, int x, int y, int size, unsigned kind)
{
    lv_obj_t *obj = panel(parent, x-size/2, y-size/2, size, size);
    lv_obj_add_event_cb(obj, schedule_icon_draw, LV_EVENT_DRAW_MAIN, &schedule.icons[kind]);
    return obj;
}

static void create_schedule(lv_obj_t *root)
{
    schedule.page = menu_page(root, &alarms_panel, LV_DIR_RIGHT, "ALARMS");
    schedule.rows = panel(schedule.page, 0, 0, 466, 466);
    schedule.icons[1].alarm = true;
    schedule.home_icon[0] = schedule_icon(ui.home, 92, 74, 32, 0);
    schedule.home_icon[1] = schedule_icon(ui.home, 62, 107, 30, 1);
    visible(schedule.home_icon[0], false);
    visible(schedule.home_icon[1], false);
    block(schedule.rows, MENU_X, 115, MENU_WIDTH, 108, MENU_BED);
    block(schedule.rows, MENU_X, 239, MENU_WIDTH, 108, MENU_BED);
    schedule.row_icon[0] = schedule_icon(schedule.rows, 118, 169, 49, 0);
    schedule.row_icon[1] = schedule_icon(schedule.rows, 118, 293, 45, 1);
    menu_text(schedule.rows, "TIMER", &game_font_24, 163, 127, MENU_DIM);
    menu_text(schedule.rows, "ALARM", &game_font_24, 163, 251, MENU_DIM);
    schedule.timer_value = menu_text(schedule.rows, "", &game_font_30, 163, 155, MENU_INK);
    schedule.alarm_value = menu_text(schedule.rows, "", &game_font_30, 163, 282, MENU_INK);
    schedule.day = menu_text(schedule.rows, "", &game_font_16, 163, 319, MENU_ACCENT);
    schedule.empty = panel(schedule.page, 0, 0, 466, 466);
    schedule.empty_title = menu_text(schedule.empty, "", &game_font_24, -1, 144, MENU_INK);
    lv_obj_t *help = menu_text(schedule.empty, "ASK SAMMY TO SET\nA TIMER OR AN ALARM",
                               &game_font_24, -1, 200, MENU_ACCENT);
    lv_obj_set_style_text_align(help, LV_TEXT_ALIGN_CENTER, 0);
    menu_text(schedule.empty, "\"SET A 5 MINUTE TIMER\"", &game_font_16, -1, 283, MENU_DIM);
    visible(schedule.rows, false);
    schedule.status = menu_text(schedule.page, "", &game_font_16, -1, 360, MENU_DIM);
}

static void update_text(lv_obj_t *obj, const char *value)
{
    if (strcmp(lv_label_get_text(obj), value)) lv_label_set_text(obj, value);
}

void device_screen_schedule(const family_schedule_t *data, uint64_t now_ms, bool online)
{
    uint64_t elapsed = now_ms - data->received_ms;
    uint32_t left = data->timer_ms > elapsed ? (data->timer_ms - elapsed + 999) / 1000 : 0;
    bool alarm = data->alarm_ms > elapsed;
    int degrees = data->timer_seconds ? LV_MIN(360u, (left * 360u + data->timer_seconds/2) / data->timer_seconds) : 0;
    for (unsigned i = 0; i < 2; ++i) {
        bool active = i ? alarm : left > 0;
        int angle = i ? 0 : degrees;
        if (schedule.icons[i].active == active && schedule.icons[i].degrees == angle) continue;
        schedule.icons[i].active = active;
        schedule.icons[i].degrees = angle;
        visible(schedule.home_icon[i], active && ui.game.phase == GAME_OFF);
        lv_obj_invalidate(schedule.home_icon[i]);
        lv_obj_invalidate(schedule.row_icon[i]);
    }
    bool any = left || alarm;
    visible(schedule.rows, any);
    visible(schedule.empty, !any);
    bool fresh = online && data->received_ms && elapsed < 45000;
    update_text(schedule.empty_title, fresh ? "NOTHING SET" : "");
    char countdown[20];
    if (left >= 3600) snprintf(countdown, sizeof(countdown), "%u:%02u:%02u",
                               (unsigned)(left/3600), (unsigned)(left/60%60), (unsigned)(left%60));
    else snprintf(countdown, sizeof(countdown), "%02u:%02u", (unsigned)(left/60), (unsigned)(left%60));
    const char *empty = data->received_ms ? "NONE SET" : "--";
    update_text(schedule.timer_value, left ? countdown : empty);
    const lv_font_t *digits = left && left < 3600 ? &timer_digits_52 : &game_font_30;
    if (lv_obj_get_style_text_font(schedule.timer_value, 0) != digits)
        lv_obj_set_style_text_font(schedule.timer_value, digits, 0);
    update_text(schedule.alarm_value, alarm ? data->alarm_clock : empty);
    update_text(schedule.day, alarm ? data->alarm_day : "");
    update_text(schedule.status, !online ? "OFFLINE" : !data->received_ms ? "SYNCING" :
                elapsed >= 45000 ? "SYNC DELAYED" : "");
}

bool device_screen_schedule_open(void) { return alarms_panel.open || alarms_panel.offset != 0; }

lv_obj_t *device_screen_alert(bool timer, bool alarm, lv_event_cb_t dismiss)
{
    lv_obj_t *screen = panel(lv_layer_top(), 0, 0, 466, 466);
    lv_obj_set_style_bg_color(screen, lv_color_hex(MENU_BG), 0);
    lv_obj_set_style_bg_opa(screen, LV_OPA_COVER, 0);
    lv_obj_add_flag(screen, LV_OBJ_FLAG_CLICKABLE);
    sammy_portrait(screen);
    menu_text(screen, timer && alarm ? "TIMER + ALARM" : timer ? "TIMER" : "ALARM",
              &game_font_24, -1, 202, MENU_ACCENT);
    menu_text(screen, timer && alarm ? "BOTH ARE DUE!" : timer ? "TIME'S UP!" : "ALARM TIME!",
              &game_font_30, -1, 245, MENU_INK);
    lv_obj_t *button = lv_button_create(screen);
    lv_obj_set_size(button, 220, 64);
    lv_obj_set_pos(button, 123, 318);
    menu_action(button);
    lv_obj_t *caption = label(button, "DISMISS", &game_font_30);
    lv_obj_set_style_text_color(caption, lv_color_hex(MENU_BG), 0);
    lv_obj_center(caption);
    lv_obj_add_event_cb(button, dismiss, LV_EVENT_CLICKED, NULL);
    return screen;
}

static void game_layout(void)
{
    ui.game_panel = panel(ui.home, 0, 0, 466, 466);
    visible(ui.game_panel, false);
    ui.counter = label(ui.game_panel, "", &settings_font_24);
    lv_obj_set_style_text_color(ui.counter, lv_color_hex(MINT), 0);
    // Leave a gap below the status icons, even for a two-digit counter.
    lv_obj_align(ui.counter, LV_ALIGN_TOP_MID, 0, 46);
    for (int i = 0; i < 3; ++i) {
        lv_obj_t *bubble = panel(ui.game_panel, 73+i*7, 185-i*24, 7+i*3, 7+i*3);
        lv_obj_set_style_radius(bubble, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_border_width(bubble, 2, 0);
        lv_obj_set_style_border_color(bubble, lv_color_hex(0x4c99b5), 0);
    }
    for (int bank = 0; bank < 2; ++bank) {
        int x = bank ? 401 : 60, dir = bank ? 1 : -1;
        for (int i=0; i<5; ++i) {
            block(ui.game_panel, x + (i%3)*dir*4, 326-i*6, 7, 8, 0x164650);
            block(ui.game_panel, x + (i+2)*dir*4, 324-i*4, 6, 6, 0x123944);
        }
    }
    ui.glints = panel(ui.game_panel, 357, 103, 54, 60);
    star(ui.glints, 0, 0, 4);
    star(ui.glints, 26, 31, 2);
    ui.question = label(ui.game_panel, "", &game_font_30);
    lv_obj_set_width(ui.question, QUESTION_WIDTH);
    lv_obj_set_style_text_align(ui.question, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_line_space(ui.question, QUESTION_LINE_SPACE, 0);
    lv_obj_set_style_text_color(ui.question, lv_color_hex(0xfff0d5), 0);
    lv_obj_align(ui.question, LV_ALIGN_CENTER, 0, 88);
    lv_obj_t *cue = panel(ui.game_panel, 80, 392, 306, 33);
    lv_obj_set_layout(cue, LV_LAYOUT_FLEX);
    lv_obj_set_flex_flow(cue, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(cue, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(cue, 8, 0);
    ui.game_icon = panel(cue, 0, 0, 18, 22);
    block(ui.game_icon, 5, 0, 8, 13, MINT);
    block(ui.game_icon, 1, 8, 2, 7, MINT);
    block(ui.game_icon, 15, 8, 2, 7, MINT);
    block(ui.game_icon, 3, 15, 12, 2, MINT);
    block(ui.game_icon, 8, 17, 2, 3, MINT);
    block(ui.game_icon, 5, 20, 8, 2, MINT);
    ui.game_status = label(cue, "", &settings_font_24);
    lv_obj_add_event_cb(ui.game_status, draw_shimmer, LV_EVENT_DRAW_MAIN_END, NULL);
}

static const lv_font_t *question_font(const char *text)
{
    static const lv_font_t *const sizes[] = { &game_font_30, &game_font_24 };
    for (size_t i = 0; i < sizeof(sizes) / sizeof(sizes[0]); ++i) {
        lv_point_t size;
        lv_text_get_size(&size, text, sizes[i], 0, QUESTION_LINE_SPACE, QUESTION_WIDTH, LV_TEXT_FLAG_NONE);
        if (size.y <= QUESTION_MAX_HEIGHT) return sizes[i];
    }
    return &game_font_16;
}

bool device_screen_questions_active(void) { return ui.game.phase != GAME_OFF; }

void device_screen_game(const game_display_t *value)
{
    const game_display_t empty = {0};
    if (!value) value = &empty;
    if (ui.game.phase == value->phase && ui.game.count == value->count && !strcmp(ui.game.text, value->text)) return;
    bool was_active = ui.game.phase != GAME_OFF;
    ui.game = *value;
    bool active = value->phase != GAME_OFF;
    sammy_compact(active);
    if (active && !was_active) {
        cancel_contact();
        settle_panel(&alarms_panel, false, false);
        settle_panel(&games_panel, false, false);
    }
    if (active != was_active) visible(ui.game_panel, active);
    visible(schedule.home_icon[0], !active && schedule.icons[0].active);
    visible(schedule.home_icon[1], !active && schedule.icons[1].active);
    visible(ui.line, !active);
    if (active) {
        if (value->count) lv_label_set_text_fmt(ui.counter, "QUESTION %u OF 20", value->count);
        else lv_label_set_text(ui.counter, "20 QUESTIONS");
        lv_obj_set_style_text_font(ui.question, question_font(value->text), 0);
        lv_label_set_text(ui.question, value->text);
    }
    hint();
}

static void home_indicators(void)
{
    // Stay in the clear strip around the Wi-Fi dot, above captions and art.
    ui.low_battery = panel(ui.home, 190, 26, 24, 12);
    lv_obj_t *shell = panel(ui.low_battery, 0, 0, 21, 12);
    lv_obj_set_style_border_width(shell, 2, 0);
    lv_obj_set_style_border_color(shell, lv_color_hex(MENU_LOW), 0);
    block(ui.low_battery, 21, 4, 3, 4, MENU_LOW);
    block(ui.low_battery, 4, 4, 3, 4, MENU_LOW);
    visible(ui.low_battery, false);

    // Pixel speech bubble with a cut-out exclamation mark.
    ui.voice_warning = panel(ui.home, 254, 23, 20, 17);
    block(ui.voice_warning, 2, 0, 16, 14, NOTE_RED);
    block(ui.voice_warning, 0, 2, 20, 10, NOTE_RED);
    block(ui.voice_warning, 4, 14, 6, 2, NOTE_RED);
    block(ui.voice_warning, 4, 16, 3, 1, NOTE_RED);
    block(ui.voice_warning, 9, 2, 2, 6, MENU_BG);
    block(ui.voice_warning, 9, 10, 2, 2, MENU_BG);
    visible(ui.voice_warning, false);
}

static void battery_row(void)
{
    lv_obj_t *row = panel(ui.settings, 0, 91, 466, 28);
    lv_obj_set_layout(row, LV_LAYOUT_FLEX);
    lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(row, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(row, 10, 0);

    lv_obj_t *icon = panel(row, 0, 0, 47, 20);
    lv_obj_t *shell = block(icon, 0, 0, 42, 20, MENU_BG);
    lv_obj_set_style_border_width(shell, 2, 0);
    lv_obj_set_style_border_color(shell, lv_color_hex(MENU_DIM), 0);
    block(icon, 42, 6, 4, 8, MENU_DIM);
    for (int i = 0; i < 5; ++i)
        ui.battery_cells[i] = block(icon, 4 + 7*i, 4, 6, 12, MENU_TRACK);
    ui.battery_label = label(row, "", &settings_font_24);
}

static void refresh_battery(lv_timer_t *timer)
{
    if (ui.asleep) { lv_timer_pause(timer); return; }
    if (gesture.tracking || (settings_panel.offset && settings_panel.offset != PANEL_SIZE)) return;
    // Use the existing Settings timer once on wake/return. No home poll,
    // radio work or read in the middle of a panel transition.
    if (settings_panel.open) lv_timer_set_period(timer, 5000);
    else lv_timer_pause(timer);
    if (device_screen_local_game_active() || alarms_panel.offset || games_panel.offset) return;
    battery_reading_t battery = ui.read_battery();
    const bool valid = battery.percent >= 0 && battery.percent <= 100;
    const bool low = valid && battery.state == BATTERY_DISCHARGING && battery.percent <= (ui.low ? 17 : 15);
    ui.low = low;
    visible(ui.low_battery, low);
    const char *state = "BATTERY";
    if (battery.state == BATTERY_CHARGING) state = "CHARGING";
    else if (battery.state == BATTERY_EXTERNAL_POWER) state = "PLUGGED IN";
    else if (low) state = "LOW";
    char text[32];
    if (battery.state == BATTERY_ABSENT) snprintf(text, sizeof(text), "NO BATTERY");
    else if (valid) snprintf(text, sizeof(text), "%d%%  %s", battery.percent, state);
    else if (battery.state == BATTERY_CHARGING) snprintf(text, sizeof(text), "CHARGING");
    else snprintf(text, sizeof(text), "BATTERY N/A");

    const uint32_t accent = low ? MENU_LOW : MENU_ACCENT;
    const int cells = valid ? (battery.percent+19)/20 : 0;
    for (int i = 0; i < 5; ++i)
        lv_obj_set_style_bg_color(ui.battery_cells[i], lv_color_hex(i<cells ? accent : MENU_TRACK), 0);
    lv_obj_set_style_text_color(ui.battery_label, lv_color_hex(valid ? accent : MENU_DIM), 0);
    lv_label_set_text(ui.battery_label, text);
}

static void level_control(level_control_t *control, const char *name, int y,
                          uint8_t level, device_level_cb_t change)
{
    control->change = change;
    menu_text(ui.settings, name, &settings_font_24, 70, y-32, MENU_INK);
    block(ui.settings, 69, y, 328, 52, MENU_BED);
    for (int i = 0; i < BAR_COUNT; ++i)
        control->bars[i] = block(ui.settings, BAR_X + i*PITCH, y+15, BAR_WIDTH, 22, MENU_TRACK);
    show_level(control, LV_CLAMP(1, level, BAR_COUNT));
}

static void open_wifi(lv_event_t *event)
{
    (void)event;
    if (gesture.tap) wifi_screen_open(ui.settings);
}

static void open_pair(lv_event_t *event)
{
    (void)event;
    if (gesture.tap) family_pair_open(ui.settings);
}

void device_screen_create(lv_obj_t *root, uint16_t *pixels, uint8_t volume, uint8_t brightness,
                          device_level_cb_t change_volume, device_level_cb_t change_brightness,
                          battery_reading_t (*read_battery)(void), bool (*open_questions)(void))
{
    start_questions = open_questions;
    lv_obj_remove_style_all(root);
    lv_obj_remove_flag(root, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_style_bg_color(root, lv_color_hex(MENU_BG), 0);
    lv_obj_set_style_bg_opa(root, LV_OPA_COVER, 0);
    ui.home = panel(root,0,0,466,466);
    lv_obj_add_flag(ui.home, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_PRESS_LOCK);
    lv_obj_add_event_cb(ui.home, page_touch, LV_EVENT_ALL, NULL);
    ui.avatar = AVATAR_BLUE;
    sammy_create(ui.home, pixels);
    ui.dot = device_screen_create_status_dot(ui.home);
    home_indicators();
    ui.line = lv_line_create(ui.home);
    lv_obj_set_pos(ui.line,345,39);
    lv_obj_set_size(ui.line,83,85);
    lv_obj_set_style_line_width(ui.line,2,0);
    lv_obj_set_style_line_rounded(ui.line,true,0);
    lv_obj_set_style_line_color(ui.line,lv_color_hex(MINT),0);
    lv_line_set_points(ui.line, ui.wave, WAVE_POINTS);
    // The upper strip is free of sprite pixels. Keep the area beneath Sammy clear.
    ui.hint = label(ui.home, "", &game_font_24);
    lv_obj_set_width(ui.hint, 330);
    lv_obj_set_style_text_align(ui.hint, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(ui.hint, LV_ALIGN_TOP_MID, 0, 40);
    lv_obj_add_event_cb(ui.hint, draw_shimmer, LV_EVENT_DRAW_MAIN_END, NULL);

    lv_obj_add_event_cb(ui.home, draw_voice_rim, LV_EVENT_DRAW_POST, NULL);
    create_schedule(root);
    create_games(root);
    game_layout();
    ui.settings = menu_page(root, &settings_panel, LV_DIR_TOP, "SETTINGS");
    battery_row();
    ui.read_battery = read_battery;
    ui.battery_timer = lv_timer_create(refresh_battery, 5000, NULL);
    lv_timer_pause(ui.battery_timer);
    level_control(&ui.volume, "VOLUME", VOLUME_Y, volume, change_volume);
    level_control(&ui.brightness, "BRIGHTNESS", BRIGHTNESS_Y, brightness, change_brightness);
    lv_obj_t *wifi = menu_button(ui.settings, 111, 340, 112, 54, open_wifi, NULL);
    lv_obj_t *pair = menu_button(ui.settings, 243, 340, 112, 54, open_pair, NULL);
    lv_obj_center(menu_text(wifi, "WI-FI", &settings_font_24, 0, 0, MENU_BG));
    lv_obj_center(menu_text(pair, "PAIR", &settings_font_24, 0, 0, MENU_BG));
    // A new touch can reverse the reveal without pressing a partially exposed control.
    transition_input = panel(root, 0, 0, PANEL_SIZE, PANEL_SIZE);
    lv_obj_add_flag(transition_input, LV_OBJ_FLAG_PRESS_LOCK);
    lv_obj_add_event_cb(transition_input, page_touch, LV_EVENT_ALL, NULL);
    device_screen_settings(false);
    ui.state = TURN_OFFLINE;
    device_screen_update(TURN_READY, WAKE_NONE);
}

bool device_screen_start_swims(void)
{
    return !ui.asleep && !device_screen_settings_open() && sammy_swims_open(lv_obj_get_parent(ui.home), ui.avatar);
}
bool device_screen_start_hoops(void)
{
    return !ui.asleep && !device_screen_settings_open() && sammy_hoops_open(lv_obj_get_parent(ui.home), ui.avatar);
}

bool device_screen_local_game_active(void)
{
    return sammy_swims_active() || sammy_hoops_active();
}

bool device_screen_end_local_game(void)
{
    const bool active = device_screen_local_game_active();
    sammy_swims_close();
    sammy_hoops_close();
    return active;
}

bool device_screen_settings_open(void) { return settings_panel.open || settings_panel.offset != 0; }
bool device_screen_games_open(void) { return games_panel.open || games_panel.offset != 0; }

void device_screen_open_pair(void)
{
    if (family_pair_in_progress()) return;
    device_screen_settings(true);
    family_pair_open(ui.settings);
}

void device_screen_settings(bool open)
{
    cancel_contact();
    settle_panel(&alarms_panel, false, false);
    settle_panel(&games_panel, false, false);
    activate_settings(open,false);
}

void device_screen_sleep(bool asleep)
{
    if (asleep) device_screen_end_local_game();
    ui.asleep = asleep;
    device_screen_settings(false);
}

void device_screen_set_avatar(sammy_avatar_t avatar) {
    if (avatar <= AVATAR_UNKNOWN || avatar >= AVATAR_COUNT || ui.avatar == avatar) return;
    ui.avatar = avatar;
    sammy_set_avatar(avatar);
    sammy_swims_set_avatar(avatar);
    sammy_hoops_set_avatar(avatar);
}

void device_screen_set_wifi_online(bool online)
{
    if (online == ui.wifi_online) return;
    ui.wifi_online = online;
    visible(ui.voice_warning, online && ui.service_failed);
    lv_obj_set_style_bg_color(ui.dot, lv_color_hex(online ? 0x7fe2a1 : 0xe66e69), 0);
}

void device_screen_update(turn_state_t state, wake_stage_t wake)
{
    if (ui.state == state && ui.wake_stage == wake) return;
    ui.wake_stage = wake;
    if (ui.state != state) {
        ui.state = state;
        ui.full = false;
        ui.amplitude = 0;
        memset(ui.history, 0, sizeof(ui.history));
        lv_obj_set_style_line_color(ui.line, lv_color_hex(state == TURN_READY ? MINT : VOICE_TEAL),0);
        draw_trace();
    }
    sammy_animate(state, wake, 0, lv_tick_get());
    hint();
}

void device_screen_level(uint16_t amplitude, bool full)
{
    ui.sampled = lv_tick_get();
    ui.amplitude = amplitude;
    if (ui.full != full) { ui.full = full; hint(); }
}

void device_screen_animate(uint32_t now)
{
    if (sammy_swims_active()) { sammy_swims_tick(now); return; }
    if (sammy_hoops_active()) { sammy_hoops_tick(now); return; }
    if (ui.asleep || settings_panel.offset != 0 || alarms_panel.offset != 0 || games_panel.offset != 0 || now-ui.last_frame < 50) return;
    ui.last_frame = now - (now-ui.last_frame)%50;
    if (moving_rim()) move_highlight(now);
    if (ui.shimmer_label) lv_obj_invalidate(ui.shimmer_label);
    const uint16_t amplitude = now-ui.sampled < 120 ? ui.amplitude : 0;
    if (ui.state == TURN_LISTENING) {
        memmove(ui.history, ui.history+1, sizeof(ui.history)-sizeof(ui.history[0]));
        ui.history[WAVE_POINTS-1] = ui.full ? 0 : amplitude;
        draw_trace();
    }
    sammy_animate(ui.state, ui.wake_stage, amplitude, now);
}

void device_screen_voice(muse_view_t v, bool paired)
{
    const bool in_call = v.phase == MUSE_DIALING || v.phase == MUSE_IN_CALL;
    // Questions and their final score belong to the underlying call.
    if (!in_call && device_screen_questions_active()) device_screen_game(NULL);
    bool failed = paired && v.service_failed && v.notice != VOICE_QUIET;
    if (ui.service_failed != failed) {
        ui.service_failed = failed;
        visible(ui.voice_warning, ui.wifi_online && failed);
    }
    const char *caption = "";
    char quiet[32];
    turn_state_t turn = TURN_READY;
    uint32_t now = lv_tick_get();
    if (ui.voice_phase != v.phase) {
        if (!muse_idle(ui.voice_phase) && muse_idle(v.phase) && !current_panel()) battery_after_settle();
        ui.voice_phase = v.phase;
        ui.voice_notice_at = now;
    }
    bool notice = now - ui.voice_notice_at < (v.notice == VOICE_DEFAULT ? 1800 : 4200);
    const bool listening = v.phase != MUSE_DIALING && v.microphone && !v.speaking && !v.check;
    switch (v.phase) {
        case MUSE_IDLE:
            // A short awake tail is visual only. No microphone, lockout or extra call.
            if (v.press_blocked || (v.note_spoken && now - ui.voice_notice_at < 2200)) turn = TURN_AWAKE;
            break;
        case MUSE_PRESSED:
            if (ui.state == TURN_AWAKE) turn = TURN_AWAKE;
            break;
        case MUSE_RECORDING:
            turn = listening ? TURN_LISTENING : TURN_WAKING; break;
        case MUSE_SENDING:
        case MUSE_NOTE_ACCEPTED:
            // The server accepts the text before it knows the answer. Gaps
            // between synthesized phrases are still part of that answer.
            turn = v.note_spoken || v.speaking ? TURN_AWAKE : TURN_THINKING;
            if (turn == TURN_THINKING) caption = "Thinking";
            break;
        case MUSE_DIALING:
            turn = TURN_WAKING;
            caption = "Connecting...";
            break;
        case MUSE_IN_CALL:
            // The face shows who is working. The rim independently reflects
            // whether this call can accept the member's next words.
            if (v.working && !v.speaking) {
                turn = TURN_THINKING;
                caption = "Thinking";
            } else {
                turn = listening ? TURN_LISTENING : TURN_WAKING;
                if (listening) caption = "Listening";
            }
            break;
        case MUSE_REMOVED:
            if (notice) { turn = TURN_ERROR; caption = "Reply removed"; }
            break;
        case MUSE_ERROR:
            if (notice && paired) {
                turn = TURN_ERROR;
                if (v.notice == VOICE_QUIET) {
                    // Keep the time clear of the curved edge and the audio trace.
                    snprintf(quiet, sizeof(quiet), "Quiet until\n%.8s", v.resumes);
                    caption = *v.resumes ? quiet : "Quiet hours";
                } else if (v.notice == VOICE_PAIR) {
                    caption = "Pair Sammy";
                } else if (v.notice == VOICE_OFFLINE) {
                    caption = "No Wi-Fi";
                } else if (v.notice == VOICE_CALL_FAILED) {
                    caption = "Can't connect\nTry again";
                } else if (v.notice == VOICE_MIC_FAILED) {
                    caption = "Mic stalled\nRestart Sammy";
                }
            }
            break;
        default:
            break;
    }
    if (turn == TURN_READY && !paired) caption = "Pair Sammy";
    if (v.speaking) turn = TURN_SPEAKING;
    if (ui.game.phase == GAME_OFF) {
        update_text(ui.hint, caption);
        visible(ui.hint, *caption != 0);
    }
    // Queue the caption and perimeter before any sprite updates.
    if (in_call && ui.game.phase != GAME_OFF)
        set_rim(listening ? CALL_BLUE : CALL_WAIT, listening && !v.working ? 2 : 1, now);
    else if (v.phase == MUSE_RECORDING && listening)
        set_rim(NOTE_RED, RIM_WIDTH, now);
    else
        set_rim(in_call && listening ? CALL_BLUE : 0, RIM_WIDTH, now);
    device_screen_update(turn, WAKE_NONE);
    device_screen_level(v.speaking || listening ? v.amplitude : 0, false);
}

void device_screen_phone_setup(void)
{
    device_screen_settings(true);
    wifi_screen_open_phone(ui.settings);
}
