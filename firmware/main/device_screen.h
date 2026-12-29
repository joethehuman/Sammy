#pragma once
#include "avatar.h"

#include "lvgl.h"
#include "turn.h"
#include "battery.h"
#include "family_pair.h"
#include "game_display.h"

// Apply changes as the finger moves, then commit once on release.
typedef void (*device_level_cb_t)(uint8_t level, bool released);

// Called in the LVGL task. The caller owns the permanent sprite backing store.
void device_screen_create(lv_obj_t *root, uint16_t *pixels, uint8_t volume, uint8_t brightness,
                          device_level_cb_t change_volume, device_level_cb_t change_brightness,
                          battery_reading_t (*read_battery)(void), bool (*open_questions)(void));
bool device_screen_start_swims(void);
bool device_screen_start_hoops(void);
bool device_screen_end_local_game(void);
bool device_screen_local_game_active(void);
bool device_screen_questions_active(void);
void device_screen_game(const game_display_t *game);
lv_obj_t *device_screen_create_status_dot(lv_obj_t *parent);
void device_screen_update(turn_state_t state, wake_stage_t wake);
void device_screen_set_wifi_online(bool online);
void device_screen_set_avatar(sammy_avatar_t avatar);
void device_screen_settings(bool open);
bool device_screen_settings_open(void);
bool device_screen_games_open(void);
void device_screen_open_pair(void);
void device_screen_sleep(bool asleep);
void device_screen_level(uint16_t amplitude, bool full);
void device_screen_animate(uint32_t now);

void device_screen_schedule(const family_schedule_t *data, uint64_t now_ms, bool online);
bool device_screen_schedule_open(void);
lv_obj_t *device_screen_alert(bool timer, bool alarm, lv_event_cb_t dismiss);

#include "muse_voice.h"
void device_screen_voice(muse_view_t voice, bool paired);
void device_screen_phone_setup(void);
