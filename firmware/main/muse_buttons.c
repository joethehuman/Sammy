#include "muse_buttons.h"

enum { DEBOUNCE_MS = 20, HOLD_MS = 850, OFF_MS = 1500, DOUBLE_MS = 350 };

static bool edge(muse_key_t *key, bool sample, uint32_t now)
{
    if (sample != key->sample) {
        key->sample = sample;
        key->changed_ms = now;
    }
    if (sample == key->pressed || now-key->changed_ms < DEBOUNCE_MS) return false;
    key->pressed = sample;
    return true;
}

unsigned muse_buttons_poll(muse_buttons_t *k, bool talk, bool aux, uint32_t now, muse_button_context_t c)
{
    bool talk_edge = edge(&k->talk, talk, now);
    bool aux_edge = edge(&k->aux, aux, now);
    unsigned action = (talk_edge || aux_edge) ? TOUCH_ACTIVITY : 0;
    if (talk_edge) action |= k->talk.pressed ? KEY_DOWN : KEY_UP;

    // Preserve PWR edges for the PMU, but consume the whole wake gesture.
    // The screen is already lit by the time a hold or release is detected.
    if (c.asleep && ((talk_edge && k->talk.pressed) || (aux_edge && k->aux.pressed))) {
        k->single_at = 0;
        k->waking = true;
        action |= WAKE_SCREEN;
    }
    if (k->waking) {
        k->waking = k->talk.pressed || k->aux.pressed;
        return action;
    }

    if (talk_edge) {
        if (k->talk.pressed) {
            k->single_at = 0;
            k->talk_ms = k->talk.changed_ms;
            // Consume this entire press even if the previous note finishes
            // while the key is down. BOOT still explicitly stops the reply.
            k->press_blocked = c.busy && !(c.overlay || c.alert || c.game || c.call);
            k->talking = !(c.overlay || c.alert || c.game || c.call || c.busy);
            k->note_qualified = false;
            action |= SHOW_HOME;
            if (c.call) action |= CANCEL;
            else if (k->talking) action |= TALK_DOWN;
        } else {
            k->press_blocked = false;
            if (k->talking) {
                bool held = k->talk.changed_ms-k->talk_ms >= HOLD_MS;
                action |= held ? SEND_NOTE : CALL_TAP;
            }
            k->talking = false;
        }
    }
    if (k->talking && !k->note_qualified && talk && k->talk.pressed && now-k->talk_ms >= HOLD_MS) {
        k->note_qualified = true;
        action |= NOTE_HOLD;
    }
    if (c.game) {
        k->single_at = 0;
        if (k->aux.pressed || aux_edge) k->aux_consumed = true;
    }
    if (aux_edge) {
        if (k->aux.pressed) {
            k->aux_ms = k->aux.changed_ms;
            k->powered_off = false;
            k->aux_consumed = c.alert || c.game || c.busy || c.feedback || k->talking || (action & (SEND_NOTE | CALL_TAP));
            if (k->aux_consumed) {
                k->single_at = 0;
                k->talking = false;
                action &= ~(TALK_DOWN | NOTE_HOLD | SEND_NOTE | CALL_TAP);
                if (!c.game || c.alert) action |= CANCEL;
                if (c.alert) action |= SHOW_HOME;
            }
        } else if (!k->powered_off && !k->aux_consumed) {
            if (k->single_at && (int32_t)(now-k->single_at) <= 0) {
                k->single_at = 0;
                action |= PHONE_SETUP;
            } else k->single_at = now + DOUBLE_MS;
        }
    }
    if (k->aux.pressed && !k->powered_off && now-k->aux_ms >= OFF_MS) {
        k->powered_off = true;
        k->single_at = 0;
        action |= POWER_OFF | CANCEL;
    }
    if (k->single_at && !aux && !k->aux.pressed && (int32_t)(now-k->single_at) > 0) {
        k->single_at = 0;
        action |= SLEEP_SCREEN;
    }
    return action;
}
