#include <assert.h>
#include <math.h>
#include "../main/sammy_power.h"

static void unattended_alert(void)
{
    assert(!sammy_radio_idle(true, false, 9999));
    assert(sammy_radio_idle(true, false, 10000));
    assert(sammy_radio_idle(true, true, 0));
    assert(!sammy_radio_idle(false, true, 60000));
    assert(!sammy_radio_idle(false, false, 60000));
    assert(!sammy_screen_timeout(true, 29999));
    assert(!sammy_screen_timeout(false, 30000));
    assert(sammy_screen_timeout(true, 30000));
    assert(!sammy_can_suspend_audio(true, false, false));
    assert(!sammy_can_suspend_audio(false, true, false));

    // Repeating chimes continue after the screen goes dark. When quiet
    // hours silence the alert it can use ordinary connected standby.
    sammy_power_t p = {0};
    for (uint32_t ms = 30000; ms <= 90000; ms += 10000) {
        assert(sammy_power_step(&p, sammy_can_suspend_audio(true, true, true), ms) == AUDIO_UNCHANGED);
        assert(!p.saving);
    }
    assert(sammy_power_step(&p, sammy_can_suspend_audio(true, true, false), 91000) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, true, 91000 + SAMMY_AUDIO_IDLE_MS) == AUDIO_SUSPEND);
    p.audio_off = true;
    assert(sammy_power_step(&p, sammy_can_suspend_audio(true, false, true), 120000) == AUDIO_RESUME);
}

static void sleep_and_wake(uint32_t start)
{
    sammy_power_t p = {0};
    assert(sammy_power_step(&p, false, start) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, true, start) == AUDIO_UNCHANGED);
    assert(p.saving && p.since == start);
    assert(sammy_power_step(&p, true, start + 2999) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, true, start + 3000) == AUDIO_SUSPEND);
    p.audio_off = true;
    assert(sammy_power_step(&p, true, start + 600000) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, false, start + 600001) == AUDIO_RESUME);
    p.audio_off = false;
    assert(!p.saving);
    assert(sammy_power_step(&p, false, start + 600002) == AUDIO_UNCHANGED);
}

static void interrupted_standby(void)
{
    sammy_power_t p = {0};
    assert(sammy_power_step(&p, true, 0) == AUDIO_UNCHANGED);
    // An early wake or a busy device restarts the grace period.
    assert(sammy_power_step(&p, false, 2999) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, true, 10000) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, true, 12999) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, true, 13000) == AUDIO_SUSPEND);
    // An in-flight write can delay suspension. Do not spin or delay a wake.
    p.retry = true;
    assert(sammy_power_step(&p, true, 13999) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, true, 14000) == AUDIO_SUSPEND);
    assert(sammy_power_step(&p, false, 14001) == AUDIO_RESUME);
    assert(sammy_power_step(&p, false, 14002) == AUDIO_UNCHANGED);
    assert(sammy_power_step(&p, false, 15001) == AUDIO_RESUME);
}

static void connected_standby(uint32_t start)
{
    sammy_power_t p = {0};
    assert(sammy_power_step(&p, true, start) == AUDIO_UNCHANGED);
    assert(!sammy_can_pause_display(&p, true, false, true));
    assert(sammy_power_step(&p, true, start + SAMMY_AUDIO_IDLE_MS) == AUDIO_SUSPEND);
    assert(!sammy_can_pause_display(&p, true, false, true));
    p.audio_off = true;
    assert(sammy_can_pause_display(&p, true, false, true));
    // A raw edge must run through debounce before the display can pause.
    assert(!sammy_can_pause_display(&p, true, true, true));
    assert(!sammy_can_pause_display(&p, false, false, true));
    assert(!sammy_can_pause_display(&p, true, false, false));
    p.retry = true;
    assert(!sammy_can_pause_display(&p, true, false, true));
    p.retry = false;
    assert(sammy_power_step(&p, false, start + 5000) == AUDIO_RESUME);
    assert(!sammy_can_pause_display(&p, true, false, true));

    assert(sammy_standby_wait(start, start, 45000) == SAMMY_POWER_CHECK_MS);
    assert(sammy_standby_wait(start + 14751, start, 15000) == 249);
    assert(sammy_standby_wait(start + 2999, start, 3000) == 1);
    assert(sammy_standby_wait(start + 3000, start, 3000) == 0);
    assert(sammy_standby_wait(start + 3001, start, 3000) == 0);
}

static void schedule(void)
{
    uint32_t clear = sammy_poll_ms(15000, true, 0);
    assert(clear == 45000 && clear + 15000 <= 60000);
    assert(sammy_next_poll_ms(clear, false) == 15000);
    assert(sammy_next_poll_ms(clear, true) == clear);
    assert(sammy_poll_ms(15000, true, 32000) == 32000);
    assert(sammy_poll_ms(15000, true, 5000) == 15000);
    assert(sammy_poll_ms(15000, true, NAN) == 15000);
    assert(sammy_poll_ms(NAN, true, 0) == 15000);
    assert(sammy_poll_ms(15000, false, 0) == 15000);
    assert(sammy_poll_ms(1800, false, 0) == 1801);
    assert(sammy_poll_ms(1, true, 0) == 2);
    assert(sammy_next_poll_ms(3000, false) == 3000);
    assert(sammy_next_poll_ms(3000, true) == 3000);
}

int main(void)
{
    unattended_alert();
    sleep_and_wake(1000);
    sleep_and_wake(UINT32_MAX - 3000);
    interrupted_standby();
    connected_standby(0);
    connected_standby(UINT32_MAX - 1500);
    schedule();
    return 0;
}
