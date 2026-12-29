#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

bool sammy_wake_for_audio(void);
void sammy_power_status(char *out, size_t size);
void sammy_sleep_init(void);
void sammy_sleep_interrupt(void);
void sammy_sleep_until(uint32_t now, uint32_t wait_ms);
unsigned sammy_light_sleep_ms(void);
bool sammy_light_sleep_ready(void);

enum {
    SAMMY_RADIO_IDLE_MS = 10000,
    SAMMY_SCREEN_IDLE_MS = 30000,
    SAMMY_AUDIO_IDLE_MS = 3000,
    SAMMY_POWER_CHECK_MS = 500,
    SAMMY_POLL_MS = 15000,
    // A detached voice note may still schedule an alert after a clear reply.
    // Leave one normal poll of margin inside the gateway's 60 s ringing window.
    SAMMY_STANDBY_POLL_MS = 45000,
};

// An unattended alert stays on the top layer for the next wake. A new alert
// resets the inactivity timer, but repeating the sound should not reset it.
static inline bool sammy_screen_timeout(bool idle, uint32_t inactive_ms)
{
    return idle && inactive_ms >= SAMMY_SCREEN_IDLE_MS;
}

static inline bool sammy_radio_idle(bool idle, bool dark, uint32_t inactive_ms)
{
    return idle && (dark || inactive_ms >= SAMMY_RADIO_IDLE_MS);
}

static inline bool sammy_can_suspend_audio(bool idle, bool dark, bool ringing)
{
    return idle && dark && !ringing;
}

typedef struct {
    bool saving, audio_off, retry;
    uint32_t since, last_attempt;
} sammy_power_t;

static inline bool sammy_can_pause_display(const sammy_power_t *p, bool dark,
                                           bool key_sample, bool online)
{
    return dark && p->saving && p->audio_off && !p->retry && !key_sample && online;
}

// Wake for the next check even when its deadline falls between power samples.
static inline uint32_t sammy_standby_wait(uint32_t now, uint32_t last, uint32_t interval)
{
    uint32_t elapsed = now - last;
    if (elapsed >= interval) return 0;
    uint32_t remaining = interval - elapsed;
    return remaining < SAMMY_POWER_CHECK_MS ? remaining : SAMMY_POWER_CHECK_MS;
}

typedef enum { AUDIO_UNCHANGED, AUDIO_SUSPEND, AUDIO_RESUME } sammy_audio_action_t;

// A failed transition may have stopped only part of the hardware. A wake
// must retry immediately even if the last suspend wasn't fully successful.
static inline sammy_audio_action_t sammy_power_step(sammy_power_t *p, bool saving, uint32_t now)
{
    bool changed = saving != p->saving;
    if (changed && saving) p->since = now;
    p->saving = saving;
    bool suspend = saving && now - p->since >= SAMMY_AUDIO_IDLE_MS;
    if (p->retry) {
        if (!changed && now - p->last_attempt < 1000) return AUDIO_UNCHANGED;
    } else if (suspend == p->audio_off) return AUDIO_UNCHANGED;
    p->last_attempt = now;
    return suspend ? AUDIO_SUSPEND : AUDIO_RESUME;
}

static inline uint32_t sammy_poll_ms(double requested, bool clear, double quiet_in)
{
    if (requested > 0 && requested < SAMMY_POLL_MS) return (uint32_t)requested + 1;
    if (!clear || requested != SAMMY_POLL_MS || !(quiet_in >= 0)) return SAMMY_POLL_MS;
    if (quiet_in > 0 && quiet_in < SAMMY_STANDBY_POLL_MS)
        return quiet_in < SAMMY_POLL_MS ? SAMMY_POLL_MS : (uint32_t)quiet_in;
    return SAMMY_STANDBY_POLL_MS;
}

static inline uint32_t sammy_next_poll_ms(uint32_t interval, bool standby)
{
    return !standby && interval > SAMMY_POLL_MS ? SAMMY_POLL_MS : interval;
}
