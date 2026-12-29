#include <assert.h>
#include "../main/muse_buttons.h"

static muse_buttons_t keys;
static muse_button_context_t context;
static unsigned sample(bool talk, bool aux, uint32_t ms)
{
    return muse_buttons_poll(&keys, talk, aux, ms, context);
}
static unsigned change(bool talk, bool aux, uint32_t ms)
{
    sample(talk, aux, ms);
    return sample(talk, aux, ms+20);
}

static void check_wake_tap(bool upper)
{
    keys = (muse_buttons_t){0};
    // Either button wakes on the debounced down edge, with no audio pre-roll.
    context.asleep = true;
    assert(!sample(upper,!upper,10));
    assert(!sample(upper,!upper,29));
    assert(sample(upper,!upper,30) == (WAKE_SCREEN | TOUCH_ACTIVITY | (upper ? KEY_DOWN : 0)));
    context.asleep = false;
    assert(change(false,false,100) == (TOUCH_ACTIVITY | (upper ? KEY_UP : 0)));
    assert(!keys.waking && !keys.single_at);

    // Either choice works right away. A lower wake tap never counts toward Wi-Fi setup.
    muse_buttons_t awake = keys;
    assert(change(true,false,170) & TALK_DOWN);
    assert(change(false,false,230) & CALL_TAP);
    keys = awake;
    assert(change(false,true,170) == TOUCH_ACTIVITY);
    assert(change(false,false,230) == TOUCH_ACTIVITY);
    assert(sample(false,false,610) == SLEEP_SCREEN);
}

static void check_sleeping_alert(bool upper)
{
    keys = (muse_buttons_t){0};
    context = (muse_button_context_t){.alert = true, .asleep = true};
    unsigned wake = change(upper, !upper, 10);
    assert((wake & WAKE_SCREEN) && !(wake & (SHOW_HOME | CANCEL | TALK_DOWN)));
    context.asleep = false;
    assert(!sample(upper, !upper, 1800));
    assert(!(change(false, false, 1900) & (SEND_NOTE | CALL_TAP | SHOW_HOME)));
    unsigned dismiss = change(upper, !upper, 2100);
    assert((dismiss & SHOW_HOME) && !(dismiss & TALK_DOWN));
    assert(!(change(false, false, 2300) & (SEND_NOTE | CALL_TAP)));
    context = (muse_button_context_t){0};
}

static void check_wake_holds(void)
{
    keys = (muse_buttons_t){0};
    // Holding through wake must not start a note or send one on release.
    context.asleep = true;
    assert(change(true,false,1000) == (WAKE_SCREEN | KEY_DOWN | TOUCH_ACTIVITY));
    context.asleep = false;
    assert(!sample(true,false,1850));
    assert(change(false,false,2000) == (KEY_UP | TOUCH_ACTIVITY));
    assert(change(true,false,2100) & TALK_DOWN);
    assert(sample(true,false,2950) & NOTE_HOLD);
    assert(change(false,false,3000) & SEND_NOTE);

    // No shutdown from a long wake press, even with both buttons down.
    context.asleep = true;
    assert(change(false,true,3200) == (WAKE_SCREEN | TOUCH_ACTIVITY));
    context.asleep = false;
    assert(!sample(false,true,4700));
    assert(change(true,true,4800) == (KEY_DOWN | TOUCH_ACTIVITY));
    assert(change(true,false,4900) == TOUCH_ACTIVITY);
    assert(change(false,false,5000) == (KEY_UP | TOUCH_ACTIVITY));
    assert(!sample(false,false,5500));
    assert(!keys.waking && !keys.single_at);
}

int main(void)
{
    check_wake_tap(true);
    check_wake_tap(false);
    check_sleeping_alert(true);
    check_sleeping_alert(false);
    check_wake_holds();
    keys = (muse_buttons_t){0};
    assert(change(true,false,100) & TALK_DOWN);
    assert(change(false,false,240) & CALL_TAP);
    assert(!(sample(false,false,300) & CALL_TAP));
    change(true,false,400);
    assert(!(sample(true,false,1120) & NOTE_HOLD));
    assert(change(false,false,1140) & CALL_TAP);
    change(true,false,1200);
    assert(sample(true,false,2050) & NOTE_HOLD);
    assert(!(sample(true,false,2060) & (NOTE_HOLD | SEND_NOTE)));
    assert(change(false,false,2110) & SEND_NOTE);

    context.alert = true;
    unsigned dismiss = change(true,false,2200);
    assert((dismiss & SHOW_HOME) && !(dismiss & TALK_DOWN));
    assert(!(change(false,false,2850) & (CALL_TAP | SEND_NOTE)));
    context.alert = false;
    change(false,true,2880);
    change(false,false,2930); // A pending BOOT tap must not sleep the screen when a game starts.
    context.game = true;
    assert(!sample(false,false,2950));
    assert(change(false,true,3000) == TOUCH_ACTIVITY);
    assert(change(false,false,3050) == TOUCH_ACTIVITY);

    context.call = context.busy = true;
    assert(change(false,true,3120) == TOUCH_ACTIVITY);
    assert(change(false,false,3170) == TOUCH_ACTIVITY);
    dismiss = change(true,false,3220);
    assert((dismiss & SHOW_HOME) && (dismiss & CANCEL) && !(dismiss & TALK_DOWN));
    context.game = context.call = context.busy = false;
    assert(!(change(false,false,3270) & (CALL_TAP | SEND_NOTE)));
    assert(!sample(false,false,3470));

    change(true,false,3500);
    assert(change(false,true,3800) & CANCEL);
    assert(!(change(false,false,3850) & SLEEP_SCREEN));
    change(false,true,4000);
    change(false,false,4050);
    change(false,true,4200);
    assert(change(false,false,4250) & PHONE_SETUP);
    change(false,true,5000);
    change(false,false,5050);
    assert(sample(false,false,5450) & SLEEP_SCREEN);
    change(false,true,6000);
    assert(sample(false,true,7500) & POWER_OFF);
    assert(!(sample(false,true,7510) & POWER_OFF));
    assert(!(change(false,false,7600) & (PHONE_SETUP | SLEEP_SCREEN)));

    context.call = context.busy = true;
    unsigned end = change(true,false,7800);
    assert((end & CANCEL) && !(end & TALK_DOWN));
    context.call = context.busy = false;
    assert(!(sample(true,false,8700) & NOTE_HOLD));
    assert(!(change(false,false,8750) & (CALL_TAP | SEND_NOTE)));
    context.busy = true;
    assert(change(false,true,9000) & CANCEL);
    assert(!(change(false,false,9110) & SLEEP_SCREEN));

    context.busy = false;
    change(false,true,9250);
    context.game = true;
    assert(!(change(false,false,9300) & (CANCEL | SHOW_HOME | SLEEP_SCREEN)));
    assert(!sample(false,false,9700));
    dismiss = change(true,false,9750);
    assert((dismiss & SHOW_HOME) && !(dismiss & TALK_DOWN));
    context.game = false;
    assert(!(change(false,false,9870) & (CALL_TAP | SEND_NOTE)));

    // A second press during transcription or a reply never silently takes
    // ownership of the microphone, even if the note ends during the hold.
    context.busy = true;
    unsigned blocked = change(true,false,10000);
    assert(keys.press_blocked && (blocked & KEY_DOWN) && !(blocked & (TALK_DOWN | CANCEL)));
    assert(!(change(false,false,10100) & (CALL_TAP | SEND_NOTE | CANCEL)));
    assert(!keys.press_blocked);
    assert(!(change(true,false,10200) & (TALK_DOWN | CANCEL)));
    context.busy = false;
    assert(keys.press_blocked && !(sample(true,false,11100) & NOTE_HOLD));
    assert(!(change(false,false,11200) & (SEND_NOTE | CALL_TAP)));
    assert(!keys.press_blocked && (change(true,false,11300) & TALK_DOWN));
    assert(sample(true,false,12150) & NOTE_HOLD);
    assert(change(false,false,12200) & SEND_NOTE);

    context.feedback = true; // A local response owns neither a request nor the mic.
    assert(change(false,true,12400) & CANCEL);
    assert(!(change(false,false,12500) & SLEEP_SCREEN));
    assert(!sample(false,false,13000));
    assert(change(true,false,13100) & TALK_DOWN);
    context.feedback = false;
    assert(change(false,false,13200) & CALL_TAP);

    // A game can start on the exact tick that BOOT is released.
    assert(change(false,true,13300) == TOUCH_ACTIVITY);
    assert(!sample(false,false,13400));
    context.game = true;
    assert(sample(false,false,13420) == TOUCH_ACTIVITY);
    context.game = false;
    assert(!sample(false,false,13800));
}
