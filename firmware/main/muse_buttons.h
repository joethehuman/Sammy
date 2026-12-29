#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef struct { bool sample, pressed; uint32_t changed_ms; } muse_key_t;
typedef struct {
    muse_key_t talk, aux;
    bool waking, talking, note_qualified, press_blocked, aux_consumed, powered_off;
    uint32_t talk_ms, aux_ms, single_at;
} muse_buttons_t;
typedef struct { bool asleep, overlay, game, alert, busy, call, feedback; } muse_button_context_t;

enum {
    KEY_DOWN = 1 << 0, KEY_UP = 1 << 1, SHOW_HOME = 1 << 2, TALK_DOWN = 1 << 3,
    NOTE_HOLD = 1 << 4, SEND_NOTE = 1 << 5, CALL_TAP = 1 << 6, CANCEL = 1 << 7,
    SLEEP_SCREEN = 1 << 8, PHONE_SETUP = 1 << 9, POWER_OFF = 1 << 10, TOUCH_ACTIVITY = 1 << 11,
    WAKE_SCREEN = 1 << 12
};
unsigned muse_buttons_poll(muse_buttons_t *keys, bool talk, bool aux, uint32_t now, muse_button_context_t context);
