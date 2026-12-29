// Link with the pinned host LVGL, zlib, device fonts and embedded sammy.atlas.
#include <assert.h>
#include "muse_uplink.h"
#include "muse_brightness.h"
#include "muse_volume.h"
#include "device_screen.c"
#include "sammy.c"

static unsigned wifi_opens, pair_opens;
void wifi_screen_open(lv_obj_t *parent) { wifi_opens++; }
void wifi_screen_open_phone(lv_obj_t *parent) {}
void wifi_screen_close(void) {}
void family_pair_open(lv_obj_t *parent) { pair_opens++; }
void family_pair_close(void) {}
bool family_pair_in_progress(void) { return false; }
static unsigned swims_launches;
static bool local_swims, local_hoops;
bool sammy_swims_open(lv_obj_t *parent, sammy_avatar_t avatar) { swims_launches++; return true; }
void sammy_swims_set_avatar(sammy_avatar_t avatar) {}
void sammy_swims_close(void) {}
void sammy_swims_tick(uint32_t now) {}
bool sammy_swims_active(void) { return local_swims; }
static unsigned hoops_launches, questions_launches;
static sammy_avatar_t hoops_open_avatar, hoops_current_avatar;
bool sammy_hoops_open(lv_obj_t *parent, sammy_avatar_t avatar) {
    hoops_launches++;
    hoops_open_avatar = avatar;
    return true;
}
void sammy_hoops_set_avatar(sammy_avatar_t avatar) { hoops_current_avatar = avatar; }
static bool questions(void) { questions_launches++; return true; }
void sammy_hoops_close(void) {}
void sammy_hoops_tick(uint32_t now) {}
bool sammy_hoops_active(void) { return local_hoops; }

static uint32_t now;
static uint32_t tick(void) { return now; }
static uint16_t sprite[SAMMY_SIDE * SAMMY_SIDE];
static unsigned battery_reads, level_changes, previews;
static battery_reading_t reading = {BATTERY_CHARGING, 80};
static void volume_changed(uint8_t level, bool preview)
{
    assert(level == ui.volume.level && level >= 1 && level <= MUSE_VOLUME_LEVELS);
    if (preview) ++previews;
    else ++level_changes;
}
static battery_reading_t battery(void) {
    battery_reads++;
    return reading;
}
static unsigned brightness_changes, brightness_saves;
static void brightness_changed(uint8_t level, bool released)
{
    assert(level == ui.brightness.level && level >= 1 && level <= MUSE_BRIGHTNESS_LEVELS);
    if (released) ++brightness_saves;
    else ++brightness_changes;
}

static void check_brightness(void)
{
    const int expected[] = {10, 23, 37, 50};
    assert(BAR_COUNT == 4 && MUSE_VOLUME_LEVELS == 4 && MUSE_BRIGHTNESS_LEVELS == 4);
    for (int i = 0; i < BAR_COUNT; ++i) {
        assert(muse_brightness_percent(i+1) == expected[i]);
        assert(muse_brightness_from_percent(expected[i]) == i+1);
    }
    for (int old = 5; old <= 100; ++old) {
        int level = muse_brightness_from_percent(old);
        assert(level >= 1 && level <= BAR_COUNT);
        for (int i = 0; i < BAR_COUNT; ++i)
            assert(abs(old - expected[level-1]) <= abs(old - expected[i]));
    }
    assert(muse_brightness_from_percent(30) == 2);
}

static bool touching;
static lv_point_t touch_point = {230, 230};
static void read_touch(lv_indev_t *pointer, lv_indev_data_t *data) {
    data->point = touch_point;
    data->state = touching ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
}

static void sample_touch(lv_indev_t *pointer, int x, int y, bool pressed, unsigned elapsed) {
    now += elapsed;
    touch_point = (lv_point_t){x, y};
    touching = pressed;
    lv_indev_read(pointer);
}

static void finish_slide(void) {
    now += 250;
    lv_timer_handler();
    lv_obj_update_layout(lv_screen_active());
}

static void tap_bars(lv_indev_t *pointer, level_control_t *control, int y)
{
    for (int i = 0; i < BAR_COUNT; ++i) {
        assert(lv_obj_get_width(control->bars[i]) == 67);
        assert(lv_obj_get_x(control->bars[i]) == 87+i*75);
        int x = 120+i*75;
        sample_touch(pointer, x, y, true, 25);
        sample_touch(pointer, x, y, false, 25);
        assert(control->level == i+1);
        for (int j = 0; j < BAR_COUNT; ++j)
            assert(lv_color_eq(lv_obj_get_style_bg_color(control->bars[j], 0),
                               lv_color_hex(j <= i ? MENU_ACCENT : MENU_TRACK)));
    }
}

static void check_segments(lv_indev_t *pointer)
{
    tap_bars(pointer, &ui.volume, 205);
    assert(level_changes == 3 && previews == 3);
    sample_touch(pointer, 400, 174, true, 25);
    sample_touch(pointer, 226, 192, true, 30);
    assert(ui.volume.level == 2);
    sample_touch(pointer, 235, 193, true, 30); // Hysteresis inside the gap
    assert(ui.volume.level == 2);
    sample_touch(pointer, 240, 200, true, 30);
    assert(ui.volume.level == 3);
    sample_touch(pointer, 42, 250, true, 30); // Keep the drag outside the row.
    assert(ui.volume.level == 1 && previews == 3);
    sample_touch(pointer, 42, 250, false, 20);
    assert(previews == 4 && settings_panel.open);
    sample_touch(pointer, 404, 232, true, 25);
    sample_touch(pointer, 404, 232, false, 25);
    assert(ui.volume.level == 4 && previews == 5);

    assert(!brightness_changes && !brightness_saves);
    tap_bars(pointer, &ui.brightness, 300);
    assert(brightness_changes == 4 && brightness_saves == 4);
    sample_touch(pointer, 340, 300, true, 25);
    sample_touch(pointer, 226, 300, true, 30);
    assert(ui.brightness.level == 2 && brightness_saves == 4);
    sample_touch(pointer, 235, 300, true, 30);
    assert(ui.brightness.level == 2);
    sample_touch(pointer, 240, 300, true, 30);
    assert(ui.brightness.level == 3);
    sample_touch(pointer, 120, 205, true, 30); // Crossing into Volume keeps adjusting Brightness.
    sample_touch(pointer, 120, 205, false, 20);
    assert(ui.brightness.level == 1 && brightness_changes == 7 && brightness_saves == 5);
    assert(ui.volume.level == 4 && previews == 5 && settings_panel.open);
    sample_touch(pointer, 340, 300, true, 25);
    sample_touch(pointer, 340, 230, true, 60);
    sample_touch(pointer, 340, 230, false, 25);
    assert(!settings_panel.open && ui.brightness.level == 1 && brightness_changes == 7);
    finish_slide();
    device_screen_settings(true);
    finish_slide();
    sample_touch(pointer, 191, 207, true, 25);
    sample_touch(pointer, 196, 135, true, 60);
    sample_touch(pointer, 196, 135, false, 25);
    assert(!settings_panel.open && ui.volume.level == 4 && previews == 5);
    finish_slide();
    device_screen_settings(true);
    finish_slide();
}

static void check_home_touch(void) {
    lv_indev_t *pointer = lv_indev_create();
    lv_indev_set_type(pointer, LV_INDEV_TYPE_POINTER);
    lv_indev_set_read_cb(pointer, read_touch);
    lv_obj_update_layout(ui.home);
    assert(sammy_hit((lv_point_t){230, 230}));

    device_screen_update(TURN_READY, WAKE_NONE);
    touching = true;
    lv_indev_read(pointer);
    now += 2000;
    lv_indev_read(pointer);
    touching = false;
    lv_indev_read(pointer);
    assert(swims_launches == 0 && !swimming);

    touching = true;
    lv_indev_read(pointer);
    touching = false;
    lv_indev_read(pointer);
    assert(swims_launches == 0 && swimming);

    assert(lv_obj_has_flag(schedule.home_icon[0], LV_OBJ_FLAG_HIDDEN));
    assert(lv_obj_has_flag(schedule.home_icon[1], LV_OBJ_FLAG_HIDDEN));
    family_schedule_t data = {.received_ms = 1000, .timer_ms = 300000, .timer_seconds = 300,
                              .alarm_ms = 3600000, .alarm_clock = "7:30 AM", .alarm_day = "TOMORROW"};
    device_screen_schedule(&data, 76000, true);
    assert(schedule.icons[0].degrees == 270 && schedule.icons[1].active);
    assert(!lv_obj_has_flag(schedule.home_icon[0], LV_OBJ_FLAG_HIDDEN));
    assert(!lv_obj_has_flag(schedule.home_icon[1], LV_OBJ_FLAG_HIDDEN));
    assert(lv_obj_has_flag(schedule.empty, LV_OBJ_FLAG_HIDDEN));
    assert(!strcmp(lv_label_get_text(schedule.timer_value), "03:45"));

    touching = true;
    lv_indev_read(pointer);
    touch_point.x -= 110;
    lv_indev_read(pointer);
    assert(alarms_panel.offset == 110);
    lv_obj_update_layout(lv_screen_active());
    assert(lv_obj_get_x(alarms_panel.page) == 0 && lv_obj_get_y(alarms_panel.page) == 0);
    touching = false;
    lv_indev_read(pointer);
    assert(alarms_panel.open);
    data.alarm_ms = 0;
    device_screen_schedule(&data, 76000, true);
    assert(!lv_obj_has_flag(schedule.home_icon[0], LV_OBJ_FLAG_HIDDEN));
    assert(lv_obj_has_flag(schedule.home_icon[1], LV_OBJ_FLAG_HIDDEN));
    data.alarm_ms = 3600000;
    data.timer_ms = 0;
    device_screen_schedule(&data, 76000, true);
    assert(lv_obj_has_flag(schedule.home_icon[0], LV_OBJ_FLAG_HIDDEN));
    assert(!lv_obj_has_flag(schedule.home_icon[1], LV_OBJ_FLAG_HIDDEN));
    data.alarm_ms = 0;
    data.received_ms = 76000;
    device_screen_schedule(&data, 76000, true);
    assert(lv_obj_has_flag(schedule.home_icon[1], LV_OBJ_FLAG_HIDDEN));
    assert(!lv_obj_has_flag(schedule.empty, LV_OBJ_FLAG_HIDDEN));
    assert(!strcmp(lv_label_get_text(schedule.empty_title), "NOTHING SET"));
    device_screen_schedule(&(family_schedule_t){0}, 76000, false);
    assert(!*lv_label_get_text(schedule.empty_title));
    assert(!strcmp(lv_label_get_text(schedule.status), "OFFLINE"));
    finish_slide();
    sample_touch(pointer, 220, 215, true, 25);
    sample_touch(pointer, 250, 211, true, 80);
    sample_touch(pointer, 250, 211, false, 20); // Short right flick from the alarm content.
    assert(!alarms_panel.open && alarms_panel.offset == 436);
    finish_slide();
    assert(alarms_panel.offset == 0 && !alarms_panel.open);

    touch_point = (lv_point_t){230, 250};
    touching = true;
    lv_indev_read(pointer);
    touch_point.y += 95;
    lv_indev_read(pointer);
    touching = false;
    lv_indev_read(pointer);
    assert(!settings_panel.open);

    touch_point = (lv_point_t){230, 45};
    touching = true;
    lv_indev_read(pointer);
    touch_point.x += 15;
    touch_point.y += 15;
    lv_indev_read(pointer);
    assert(!settings_panel.offset && !alarms_panel.offset);
    touch_point.y += 105;
    lv_indev_read(pointer);
    assert(settings_panel.offset == 120);
    lv_obj_update_layout(lv_screen_active());
    assert(lv_obj_get_x(settings_panel.page) == 0 && lv_obj_get_y(settings_panel.page) == 0);
    assert(!settings_panel.open);
    touching = false;
    lv_indev_read(pointer);
    assert(device_screen_settings_open());
    assert(battery_reads == 0);
    now += 250;
    lv_timer_handler();
    assert(settings_panel.offset == 466);
    lv_obj_update_layout(lv_screen_active());
    assert(lv_obj_get_y(settings_panel.page) == 0);
    assert(battery_reads == 0);
    now += 250;
    lv_timer_handler();
    assert(battery_reads == 1);
    check_segments(pointer);
    sample_touch(pointer, 150, 365, true, 25);
    sample_touch(pointer, 150, 365, false, 25);
    assert(wifi_opens == 1);
    sample_touch(pointer, 295, 365, true, 25);
    sample_touch(pointer, 295, 365, false, 25);
    assert(pair_opens == 1);
    sample_touch(pointer, 295, 365, true, 25);
    sample_touch(pointer, 299, 311, true, 170);
    sample_touch(pointer, 299, 305, false, 25);
    assert(!settings_panel.open && pair_opens == 1);
    finish_slide();
    device_screen_start_swims();
    assert(swims_launches == 1);
    // A right swipe opens Games and a tap launches a row.
    touch_point = (lv_point_t){120, 235};
    touching = true;
    lv_indev_read(pointer);
    touch_point.x += 115;
    lv_indev_read(pointer);
    assert(games_panel.offset == 115 && alarms_panel.offset == 0);
    lv_obj_update_layout(lv_screen_active());
    assert(lv_obj_get_x(games_panel.page) == 0 && lv_obj_get_y(games_panel.page) == 0);
    touching = false;
    lv_indev_read(pointer);
    assert(games_panel.open);
    now += 240;
    lv_timer_handler();
    assert(games_panel.offset == 466);
    lv_obj_update_layout(lv_screen_active());
    assert(lv_obj_get_x(games_panel.page) == 0);
    device_screen_set_avatar(AVATAR_PUNK);
    assert(hoops_current_avatar == AVATAR_PUNK);
    touch_point = (lv_point_t){222, 234};  // Hoops row
    touching = true;
    lv_indev_read(pointer);
    touching = false;
    lv_indev_read(pointer);
    assert(hoops_launches == 1 && hoops_open_avatar == AVATAR_PUNK && !device_screen_games_open());

    touch_point = (lv_point_t){120, 240};
    touching = true;
    lv_indev_read(pointer);
    touch_point.x += 110;
    lv_indev_read(pointer);
    touching = false;
    lv_indev_read(pointer);
    now += 240;
    lv_timer_handler();
    sample_touch(pointer, 222, 320, true, 25);
    sample_touch(pointer, 222, 248, true, 100);
    sample_touch(pointer, 222, 248, false, 20); // An upward drag from a game row does not dismiss or launch it.
    assert(games_panel.offset == PANEL_SIZE && questions_launches == 0);
    sample_touch(pointer, 222, 320, true, 25);
    sample_touch(pointer, 191, 320, true, 180);
    sample_touch(pointer, 191, 320, false, 30); // Too short and slow. Settle open without a click.
    assert(games_panel.open && questions_launches == 0);
    finish_slide();
    sample_touch(pointer, 222, 320, true, 25);
    sample_touch(pointer, 170, 309, true, 180);
    sample_touch(pointer, 167, 309, false, 30);
    assert(!games_panel.open && games_panel.offset == 414 && questions_launches == 0);
    now += 90;
    lv_timer_handler();
    assert(games_panel.offset > 0 && games_panel.offset < 414);
    finish_slide();
    assert(!device_screen_games_open());

    sample_touch(pointer, 120, 240, true, 25);
    sample_touch(pointer, 235, 240, true, 100);
    sample_touch(pointer, 235, 240, false, 25);
    finish_slide();
    assert(lv_obj_get_x(games_panel.page) == 0 && lv_obj_get_y(games_panel.page) == 0);
    sample_touch(pointer, 230, 320, true, 20);
    sample_touch(pointer, 200, 317, true, 70);
    sample_touch(pointer, 200, 317, false, 20); // Short left flick from the Twenty Questions button.
    finish_slide();
    assert(!device_screen_games_open() && questions_launches == 0);

    sample_touch(pointer, 120, 240, true, 25);
    sample_touch(pointer, 235, 240, true, 100);
    sample_touch(pointer, 235, 240, false, 25);
    finish_slide();
    sample_touch(pointer, 222, 320, true, 20); // Twenty Questions row
    sample_touch(pointer, 222, 320, false, 20);
    assert(questions_launches == 1 && !device_screen_games_open());

    device_screen_game(&(game_display_t){.phase=GAME_ASK, .count=1, .text="Is it big?"});
    assert(!lv_obj_get_child_by_type(ui.game_panel, 0, &lv_line_class));
    device_screen_voice((muse_view_t){.phase=MUSE_IN_CALL}, true);
    assert(ui.rim == CALL_WAIT && ui.rim_width == 1);
    assert(strcmp(lv_label_get_text(ui.game_status), "YOUR TURN"));
    device_screen_voice((muse_view_t){.phase=MUSE_IN_CALL,.microphone=true}, true);
    assert(ui.rim == CALL_BLUE && ui.rim_width == 2 && !moving_rim());
    assert(!strcmp(lv_label_get_text(ui.game_status), "YOUR TURN"));
    finish_slide();
    sample_touch(pointer, 235, 355, true, 25);
    sample_touch(pointer, 170, 350, true, 190);
    sample_touch(pointer, 169, 350, false, 25);
    finish_slide();
    assert(device_screen_questions_active() && !lv_obj_has_flag(ui.game_panel, LV_OBJ_FLAG_HIDDEN));

    device_screen_update(TURN_READY, WAKE_NONE);
    sample_touch(pointer, 115, 235, true, 25);
    sample_touch(pointer, 245, 235, true, 100);
    sample_touch(pointer, 245, 235, false, 25);
    sample_touch(pointer, 235, 80, true, 25);
    sample_touch(pointer, 235, 210, true, 100);
    sample_touch(pointer, 235, 210, false, 25);
    sample_touch(pointer, 235, 355, true, 25);
    sample_touch(pointer, 105, 355, true, 100);
    sample_touch(pointer, 105, 355, false, 25);
    finish_slide();
    assert(device_screen_questions_active());
    assert(!device_screen_games_open() && !device_screen_settings_open() && !device_screen_schedule_open());
    device_screen_game(NULL);
    assert(lv_obj_has_flag(ui.game_panel, LV_OBJ_FLAG_HIDDEN));
    lv_indev_delete(pointer);
}

static void check_voice(muse_view_t view, const char *caption, uint32_t ring) {
    device_screen_voice(view, true);
    assert(!strcmp(lv_label_get_text(ui.hint), caption));
    lv_point_t size;
    lv_text_get_size(&size, caption, &game_font_24, 0, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
    // The 330 px label is wider than the safe area at the top of the round display.
    assert(size.x <= 252 && size.y <= 54);
    assert((ui.state == TURN_LISTENING) == (view.phase != MUSE_DIALING &&
        view.microphone && !view.speaking && !view.check && !view.working));
    if (ring) assert(ui.rim_width == 2);
    assert(lv_obj_has_flag(ui.hint, LV_OBJ_FLAG_HIDDEN) == !*caption);
    assert(ui.rim == ring);
    assert(moving_rim() == (ring == CALL_BLUE));
    now += 50;
    device_screen_animate(now);
}

static void check_battery(battery_state_t state, int percent, bool low)
{
    reading = (battery_reading_t){state, percent};
    refresh_battery(ui.battery_timer);
    assert(lv_obj_has_flag(ui.low_battery, LV_OBJ_FLAG_HIDDEN) == !low);
}

static void check_warnings(void)
{
    check_battery(BATTERY_DISCHARGING, 16, false);
    check_battery(BATTERY_DISCHARGING, 15, true);
    check_battery(BATTERY_DISCHARGING, 17, true);
    check_battery(BATTERY_DISCHARGING, 18, false);
    check_battery(BATTERY_DISCHARGING, 0, true);
    check_battery(BATTERY_DISCHARGING, -1, false);
    check_battery(BATTERY_DISCHARGING, 101, false);
    check_battery(BATTERY_CHARGING, 9, false);
    check_battery(BATTERY_EXTERNAL_POWER, 8, false);
    check_battery(BATTERY_ABSENT, 0, false);
    check_battery(BATTERY_UNAVAILABLE, 0, false);
    check_battery(BATTERY_DISCHARGING, 7, true);
    assert(lv_obj_has_flag(ui.voice_warning, LV_OBJ_FLAG_HIDDEN));
    muse_view_t failure = {.phase=MUSE_ERROR, .service_failed=true, .feedback=true, .speaking=true};
    check_voice(failure, "", 0);
    assert(ui.state == TURN_SPEAKING && !lv_obj_has_flag(ui.voice_warning, LV_OBJ_FLAG_HIDDEN));
    assert(lv_color_eq(lv_obj_get_style_bg_color(ui.dot, 0), lv_color_hex(0x7fe2a1)));
    device_screen_set_wifi_online(false);
    assert(lv_obj_has_flag(ui.voice_warning, LV_OBJ_FLAG_HIDDEN));
    assert(lv_color_eq(lv_obj_get_style_bg_color(ui.dot, 0), lv_color_hex(0xe66e69)));
    device_screen_set_wifi_online(true);
    device_screen_voice(failure, false);
    assert(lv_obj_has_flag(ui.voice_warning, LV_OBJ_FLAG_HIDDEN));
    check_voice((muse_view_t){.phase=MUSE_ERROR, .service_failed=true, .notice=VOICE_QUIET}, "Quiet hours", 0);
    assert(lv_obj_has_flag(ui.voice_warning, LV_OBJ_FLAG_HIDDEN));
    check_voice((muse_view_t){.phase=MUSE_IDLE}, "", 0);
    assert(ui.state == TURN_READY);
    finish_slide(); // drain any final page settlement and its one-shot read
    finish_slide();
    unsigned reads = battery_reads;
    now += 30000;
    lv_timer_handler();
    assert(battery_reads == reads); // No new recurring home poll
    device_screen_sleep(true);
    finish_slide();
    assert(battery_reads == reads);
    reading = (battery_reading_t){BATTERY_CHARGING, 10};
    device_screen_sleep(false);
    finish_slide();
    assert(battery_reads == reads+1 && lv_obj_has_flag(ui.low_battery, LV_OBJ_FLAG_HIDDEN));
}

static void check_interruption(void)
{
    for (int stage = GAME_READY; stage <= GAME_ENDED; ++stage) {
        device_screen_game(&(game_display_t){.phase=stage, .count=2, .text="Is it big?"});
        device_screen_voice((muse_view_t){.phase=MUSE_IN_CALL}, true);
        assert(device_screen_questions_active());
        lv_obj_update_layout(ui.home);
        assert(lv_obj_get_y(ui.counter) > lv_obj_get_y(ui.voice_warning) + lv_obj_get_height(ui.voice_warning));
        assert(lv_obj_get_y(ui.counter) > lv_obj_get_y(ui.low_battery) + lv_obj_get_height(ui.low_battery));
        if (stage == GAME_WON || stage == GAME_ENDED) {
            device_screen_voice((muse_view_t){.phase=MUSE_IN_CALL,.speaking=true}, true);
            assert(device_screen_questions_active() && ui.rim != CALL_BLUE);
            device_screen_game(&(game_display_t){.phase=GAME_OFF});
            check_voice((muse_view_t){.phase=MUSE_IN_CALL,.microphone=true}, "Listening", CALL_BLUE);
            assert(!device_screen_questions_active() && lv_obj_has_flag(ui.game_panel, LV_OBJ_FLAG_HIDDEN));
            check_voice((muse_view_t){.phase=MUSE_IN_CALL,.speaking=true}, "", 0);
            check_voice((muse_view_t){.phase=MUSE_IN_CALL}, "", 0);
            check_voice((muse_view_t){.phase=MUSE_IDLE}, "", 0);
            assert(ui.state == TURN_READY);
            game_display_t result = {.phase=stage,.count=20};
            strcpy(result.text, stage == GAME_WON ? "I guessed it!" : "You stumped me!");
            device_screen_game(&result);
        }
        device_screen_voice((muse_view_t){.phase=MUSE_ERROR}, true);
        assert(!device_screen_questions_active());
        device_screen_game(NULL);
    }
    assert(questions_launches == 1);
}

// Mirror the 1.75C's eight-row RGB565 tile and even-coordinate alignment.
// Compare incremental updates with a complete redraw to catch stale arcs.
_Alignas(LV_DRAW_BUF_ALIGN) static uint16_t tile[466 * 8];
static uint16_t display[466][466], partial[466][466];
static unsigned transferred;
static void align_tile(lv_event_t *event)
{
    lv_area_t *area = lv_event_get_param(event);
    area->x1 &= ~1;
    area->y1 &= ~1;
    area->x2 |= 1;
    area->y2 |= 1;
}

static void flush_tile(lv_display_t *d, const lv_area_t *area, uint8_t *data)
{
    int width = lv_area_get_width(area);
    for (int y = area->y1; y <= area->y2; ++y) {
        memcpy(&display[y][area->x1], data, width*2);
        data += width*2;
        transferred += width;
    }
    lv_display_flush_ready(d);
}

static void check_partial(void)
{
    transferred = 0;
    lv_refr_now(NULL);
    assert(transferred && transferred < 466*466);
    memcpy(partial, display, sizeof(display));
    lv_obj_invalidate(ui.home);
    lv_refr_now(NULL);
    assert(!memcmp(partial, display, sizeof(display)));
}

static void check_rim(void)
{
    lv_display_t *d = lv_display_get_default();
    lv_display_set_buffers(d, tile, NULL, sizeof(tile), LV_DISPLAY_RENDER_MODE_PARTIAL);
    lv_display_set_flush_cb(d, flush_tile);
    lv_display_add_event_cb(d, align_tile, LV_EVENT_INVALIDATE_AREA, NULL);
    now += LAP_MS - now % LAP_MS;
    device_screen_voice((muse_view_t){.phase=MUSE_IN_CALL}, true);
    lv_refr_now(d);
    const uint16_t bg = lv_color_to_u16(lv_color_hex(MENU_BG));
    const uint16_t blue = lv_color_to_u16(lv_color_hex(CALL_BLUE));
    assert(display[233][465] == bg);
    muse_view_t live = {.phase=MUSE_IN_CALL, .microphone=true};
    device_screen_voice(live, true);
    check_partial(); // The full rim and caption precede even the first animation tick.
    assert(!strcmp(lv_label_get_text(ui.hint), "Listening"));
    assert(display[0][233] == blue && display[465][233] == blue && display[233][0] == blue);
    uint16_t peak = display[233][465];
    assert(peak > blue);
    for (int elapsed = 50; elapsed <= LAP_MS; elapsed += 50) {
        now += 50;
        if (elapsed == 750) {
            live.working = true;
            device_screen_voice(live, true);
            assert(!strcmp(lv_label_get_text(ui.hint), "Thinking"));
        }
        device_screen_animate(now);
        check_partial();
        if (elapsed == 750) assert(display[465][233] == peak && display[233][465] == blue);
    }
    assert(display[233][465] == peak);
    device_screen_settings(true);
    int angle = ui.angle;
    now += 500;
    device_screen_animate(now);
    assert(ui.angle == angle);
    device_screen_settings(false);
    device_screen_sleep(true);
    now += 500;
    device_screen_animate(now);
    assert(ui.angle == angle);
    device_screen_sleep(false);
    lv_refr_now(d);
    now += 50;
    device_screen_animate(now);
    check_partial();
    live.microphone = false;
    device_screen_voice(live, true);
    check_partial();
    assert(display[0][233] == bg && display[233][465] == bg && !moving_rim());
}

// Build the expected image from the two settled endpoints, independently
// of clipping. Compare every pixel, including the moving seam, both ways.
static void check_reveal(swipe_panel_t *r)
{
    static uint16_t home[466][466];
    lv_refr_now(NULL);
    memcpy(home, display, sizeof(home));
    move_panel(r, 466);
    lv_refr_now(NULL);
    memcpy(partial, display, sizeof(partial));
    assert(memcmp(home, partial, sizeof(home)));
    const uint16_t edge = lv_color_to_u16(lv_color_hex(MENU_TRACK));
    for (int direction = -1; direction <= 1; direction += 2) {
        transferred = 0;
        for (int step = 1; step <= 30; step++) {
            int offset = direction < 0 ? 466 - 466*step/30 : 466*step/30;
            move_panel(r, offset);
            lv_refr_now(NULL);
            for (int y = 0; y < 466; y++) for (int x = 0; x < 466; x++) {
                int distance = r == &settings_panel ? y : r == &games_panel ? x : 465-x;
                uint16_t expected = distance >= offset ? home[y][x] :
                    offset != 466 && distance >= offset-2 ? edge : partial[y][x];
                assert(display[y][x] == expected);
            }
        }
        assert(transferred < 280000); // One screen plus seam and tile rounding.
    }
    move_panel(r, 0);
    lv_refr_now(NULL);
}

static void flick(lv_indev_t *pointer, int x, int y, int dx, int dy)
{
    sample_touch(pointer, x, y, true, 16);
    sample_touch(pointer, x+dx, y+dy, true, 28);
    // The board repeats the last coordinate on release.
    sample_touch(pointer, x+dx, y+dy, false, 12);
}

// Sweep all phases relative to a 16 ms idle poll. A synthetic controller
// holds its latest coordinate for 8 ms and reports no final position on lift.
static unsigned scheduled_flicks(lv_indev_t *pointer, int duration)
{
    unsigned successes = 0;
    lv_timer_t *reader = lv_indev_get_read_timer(pointer);
    for (int phase = 0; phase < 16; phase++) {
        lv_timer_set_period(reader, 16);
        lv_timer_reset(reader);
        for (int t = -phase; t < duration+32; t++) {
            touching = t >= 0 && t < duration;
            if (touching) {
                int sample = t/8*8;
                touch_point = (lv_point_t){163+108*sample/duration, 213+24*sample/duration};
            }
            now++;
            lv_timer_handler();
        }
        assert(!gesture.tracking && !gesture.reader);
        successes += games_panel.open;
        device_screen_settings(false);
    }
    return successes;
}

static void check_navigation(void)
{
    device_screen_voice((muse_view_t){.phase=MUSE_IDLE}, true);
    finish_slide();
    check_reveal(&settings_panel);
    check_reveal(&games_panel);
    check_reveal(&alarms_panel);
    lv_indev_t *pointer = lv_indev_create();
    lv_indev_set_type(pointer, LV_INDEV_TYPE_POINTER);
    lv_indev_set_read_cb(pointer, read_touch);
    assert(scheduled_flicks(pointer, 24) >= 14);
    assert(scheduled_flicks(pointer, 32) == 16);
    for (int y = 20; y <= 186; y++) {
        for (int drift = 0; drift <= 24; drift += 12) {
            sample_touch(pointer, 210, y, true, 20);
            sample_touch(pointer, 210+drift, y+3, true, 12);
            sample_touch(pointer, 221, y+110, true, 32);
            sample_touch(pointer, 221, y+110, false, 16);
            assert(settings_panel.open && !games_panel.offset && !alarms_panel.offset);
            device_screen_settings(false);
        }
    }
    flick(pointer, 225, 187, 0, 115);
    flick(pointer, 225, 233, 6, 7);
    assert(!current_panel() && swimming);
    flick(pointer, 225, 233, 23, 3);
    finish_slide();
    assert(!current_panel() && !gesture.tap);
    flick(pointer, 210, 136, 68, 66);
    assert(!current_panel());
    // A false horizontal start outside the top region must not commit Games.
    sample_touch(pointer, 140, 211, true, 16);
    sample_touch(pointer, 166, 212, true, 10);
    sample_touch(pointer, 170, 307, true, 20);
    sample_touch(pointer, 170, 307, false, 12);
    finish_slide();
    assert(!current_panel());

    for (int sign = -1; sign <= 1; sign += 2) {
        swipe_panel_t *r = sign > 0 ? &games_panel : &alarms_panel;
        flick(pointer, 233, 230, 24*sign, 7);
        assert(r->open);
        now += 64;
        lv_timer_handler();
        int caught = r->offset;
        assert(caught > 24 && caught < 466);
        sample_touch(pointer, 230, 228, true, 16);
        now += 48;
        lv_timer_handler();
        assert(r->offset == caught);
        sample_touch(pointer, 230-90*sign, 248, true, 20);
        sample_touch(pointer, 230-90*sign, 248, false, 12);
        finish_slide();
        assert(!current_panel());
        for (int i = 0; i < 3; i++) {
            flick(pointer, 233-170*sign, 220, 108*sign, -48);
            finish_slide();
            assert(r->open && r->offset == 466);
            flick(pointer, 225, 215, -100*sign, 20);
            finish_slide();
            assert(!current_panel());
        }
    }
    // Slow follow, then change one's mind while still beyond the commit distance.
    sample_touch(pointer, 167, 210, true, 16);
    for (int n = 1; n <= 5; n++) {
        sample_touch(pointer, 167+24*n, 215, true, 100);
        assert(games_panel.offset == 24*n);
    }
    sample_touch(pointer, 229, 220, true, 60);
    sample_touch(pointer, 229, 220, false, 16);
    finish_slide();
    assert(!current_panel());
    sample_touch(pointer, 240, 217, true, 16);
    sample_touch(pointer, 163, 222, true, 16);
    lv_indev_wait_release(pointer);
    sample_touch(pointer, 163, 222, false, 12);
    finish_slide();
    assert(!current_panel() && !gesture.tracking);

    int brightness = ui.brightness.level;
    flick(pointer, 220, 164, 34, 106);
    now += 112;
    lv_timer_handler();
    assert(settings_panel.offset > 300 && settings_panel.offset < 466);
    flick(pointer, 340, 295, 1, -101);
    finish_slide();
    assert(!current_panel() && ui.brightness.level == brightness);
    device_screen_voice((muse_view_t){.phase=MUSE_IN_CALL, .microphone=true}, true);
    flick(pointer, 140, 230, 117, 10);
    device_screen_voice((muse_view_t){.phase=MUSE_IDLE}, true);
    local_swims = true;
    flick(pointer, 240, 144, 2, 100);
    local_swims = false;
    local_hoops = true;
    flick(pointer, 260, 318, -125, -30);
    local_hoops = false;
    assert(!current_panel() && !gesture.reader);
    lv_indev_delete(pointer);
}

int main(void) {
    lv_init();
    lv_tick_set_cb(tick);
    lv_display_create(466, 466);
    check_brightness();
    device_screen_create(lv_screen_active(), sprite, 1, muse_brightness_from_percent(80),
                         volume_changed, brightness_changed, battery, questions);
    assert(!lv_obj_get_child_by_type(ui.settings, 0, &lv_slider_class));
    assert(ui.volume.level == 1 && ui.brightness.level == 4);
    device_screen_set_wifi_online(true);
    check_voice((muse_view_t){.phase=MUSE_PRESSED}, "", 0);
    assert(muse_call_greeting(1500, 3, 0, 0, false, false, false));
    assert(!muse_call_greeting(1500, 3, 3, 1300, false, false, false));
    assert(muse_call_greeting(15000, 3, 3, 1300, false, false, false));
    assert(muse_call_greeting(1500, 4, 3, 1300, false, false, false));
    assert(!muse_call_greeting(1500, 4, 3, 1300, true, false, false));
    assert(!muse_call_greeting(1500, 4, 3, 1300, false, false, true));
    check_voice((muse_view_t){.phase=MUSE_DIALING}, "Connecting...", 0);
    check_voice((muse_view_t){.phase=MUSE_DIALING,.connected=true,.microphone=true}, "Connecting...", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_CALL_FAILED}, "Can't connect\nTry again", 0);
    assert(!muse_idle(MUSE_SENDING) && !muse_idle(MUSE_NOTE_ACCEPTED));
    check_voice((muse_view_t){.phase=MUSE_RECORDING}, "", 0);
    assert(!dozing);
    check_voice((muse_view_t){.phase=MUSE_RECORDING,.microphone=true}, "", NOTE_RED);
    assert(!dozing);
    check_voice((muse_view_t){.phase=MUSE_SENDING}, "Thinking", 0);
    assert(!dozing);
    check_voice((muse_view_t){.phase=MUSE_NOTE_ACCEPTED}, "Thinking", 0);
    now += 31000;
    check_voice((muse_view_t){.phase=MUSE_NOTE_ACCEPTED,.press_blocked=true}, "Thinking", 0);
    assert(!dozing && ui.state == TURN_THINKING);
    muse_view_t reply = {.phase=MUSE_NOTE_ACCEPTED,.note_spoken=true,.speaking=true,.amplitude=1000};
    check_voice(reply, "", 0);
    assert(!dozing && ui.state == TURN_SPEAKING && aperture > 0);
    reply.speaking = false;
    reply.press_blocked = true;
    now += 900;
    check_voice(reply, "", 0);
    assert(!dozing && ui.state == TURN_AWAKE && aperture == 0);
    reply.speaking = true;
    check_voice(reply, "", 0);
    assert(!dozing && ui.state == TURN_SPEAKING);
    muse_view_t done = {.phase=MUSE_IDLE,.note_spoken=true};
    check_voice(done, "", 0);
    now += 2000;
    check_voice(done, "", 0);
    assert(!dozing);
    now += 200;
    check_voice(done, "", 0);
    assert(dozing);
    check_voice((muse_view_t){.phase=MUSE_NOTE_ACCEPTED}, "Thinking", 0);
    check_voice((muse_view_t){.phase=MUSE_IDLE,.press_blocked=true}, "", 0);
    assert(!dozing);
    check_voice((muse_view_t){.phase=MUSE_IDLE}, "", 0);
    assert(dozing); // A cancellation has no spoken tail.
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.microphone=true}, "Listening", CALL_BLUE);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.working=true,.speaking=true}, "", 0);
    assert(ui.state == TURN_SPEAKING);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.working=true}, "Thinking", 0);
    assert(ui.state == TURN_THINKING);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.working=true,.microphone=true}, "Thinking", CALL_BLUE);
    assert(ui.state == TURN_THINKING);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.speaking=true}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.microphone=true}, "Listening", CALL_BLUE);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.check=true,.microphone=true}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.speaking=true,.microphone=true}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_QUIET,.resumes="10:00 AM"}, "Quiet until\n10:00 AM", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_QUIET,.resumes="7:30 PM"}, "Quiet until\n7:30 PM", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_QUIET}, "Quiet hours", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_BUSY}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_GAME_UNAVAILABLE}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_PAIR}, "Pair Sammy", 0);
    check_voice((muse_view_t){.phase=MUSE_IN_CALL,.microphone=true}, "Listening", CALL_BLUE);
    device_screen_set_wifi_online(false);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_OFFLINE}, "No Wi-Fi", 0);
    device_screen_set_wifi_online(true);
    check_voice((muse_view_t){.phase=MUSE_NOTE_ACCEPTED}, "Thinking", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_CHECK_CHAT}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.notice=VOICE_NOT_HEARD}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_REMOVED}, "Reply removed", 0);
    now += 1800;
    check_voice((muse_view_t){.phase=MUSE_REMOVED}, "", 0);
    device_screen_voice((muse_view_t){.phase=MUSE_IDLE}, false);
    assert(!strcmp(lv_label_get_text(ui.hint), "Pair Sammy") && !lv_obj_has_flag(ui.hint, LV_OBJ_FLAG_HIDDEN));
    check_voice((muse_view_t){.phase=MUSE_ERROR}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_ERROR,.connected=true}, "", 0);
    check_voice((muse_view_t){.phase=MUSE_IDLE,.connected=true}, "", 0);
    assert(lv_color_eq(lv_obj_get_style_bg_color(ui.dot, 0), lv_color_hex(0x7fe2a1)));
    device_screen_voice((muse_view_t){.phase=MUSE_IDLE}, true);
    assert(lv_color_eq(lv_obj_get_style_bg_color(ui.dot, 0), lv_color_hex(0x7fe2a1)));
    check_home_touch();
    check_warnings();
    check_interruption();
    check_rim();
    check_navigation();
    return 0;
}
