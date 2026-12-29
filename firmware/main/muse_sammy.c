#include "bsp/esp-bsp.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_pm.h"
#include "esp_wifi.h"
#include "display_power.h"
#include "sammy_power.h"
#include "nvs.h"
#include "lvgl.h"
#include "sammy.h"
#include "sammy_wifi.h"
#include "family_pair.h"
#include "wifi_screen.h"
#include "wifi_phone.h"
#include "device_screen.h"
#include "swipe_trace.h"
#include "voice_link.h"
#include "voice_usb.h"
#include "muse_voice.h"
#include "muse_volume.h"
#include "muse_brightness.h"
#include "muse_buttons.h"
#include "muse/muse_pmu.h"
#include <stdatomic.h>
#include <stdio.h>

static muse_buttons_t keys;
static bool standby, pmu_ready;
static esp_pm_lock_handle_t active_cpu;
static sammy_power_t power;
static uint32_t last_idle_ms;
static int start_percent = -1, end_percent = -1;
static atomic_bool display_ready;
static uint8_t volume = MUSE_VOLUME_LEVELS, brightness = MUSE_BRIGHTNESS_LEVELS;
static uint8_t saved_volume, saved_brightness;
static nvs_handle_t settings_store;
static bool settings_available;
static uint32_t settings_changed_at;
static lv_obj_t *alert_screen;
static uint64_t last_timer, last_alarm;
static uint32_t next_chime;
static bool timer_ringing, alarm_ringing, chime_silenced;

static void load_settings(void)
{
    settings_available = nvs_open("device_settings", NVS_READWRITE, &settings_store) == ESP_OK;
    uint8_t value;
    if (settings_available) {
        nvs_get_u64(settings_store, "last_timer", &last_timer);
        nvs_get_u64(settings_store, "last_alarm", &last_alarm);
        if (nvs_get_u8(settings_store, "volume", &value) == ESP_OK && value <= 100) volume = muse_level_from_percent(value);
        if (nvs_get_u8(settings_store, "brightness", &value) == ESP_OK && value >= 5 && value <= 100)
            brightness = muse_brightness_from_percent(value);
    } else ESP_LOGW("sammy", "Device settings storage unavailable");
    saved_volume = volume;
    saved_brightness = brightness;
    muse_volume(volume);
    ESP_LOGI("sammy", "Device settings volume=%u brightness=%u", volume, muse_brightness_percent(brightness));
}

static void save_settings(void)
{
    if (!settings_available || (volume == saved_volume && brightness == saved_brightness)) return;
    esp_err_t result = ESP_OK;
    if (volume != saved_volume) result = nvs_set_u8(settings_store, "volume", muse_level_percent(volume));
    if (result == ESP_OK && brightness != saved_brightness)
        result = nvs_set_u8(settings_store, "brightness", muse_brightness_percent(brightness));
    if (result == ESP_OK) result = nvs_commit(settings_store);
    if (result == ESP_OK) {
        saved_volume = volume;
        saved_brightness = brightness;
    } else ESP_LOGW("sammy", "Could not save device settings (%s)", esp_err_to_name(result));
}
static uint32_t clock_ms(void)
{
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static void set_volume(uint8_t level, bool released)
{
    if (released) {
        save_settings();
        muse_volume_preview();
        return;
    }
    volume = level;
    muse_volume(level);
    settings_changed_at = clock_ms();
}

static void apply_brightness(void)
{
    bsp_display_brightness_set(muse_brightness_percent(brightness));
}

static void set_brightness(uint8_t level, bool released)
{
    if (released) { save_settings(); return; }
    brightness = level;
    apply_brightness();
    settings_changed_at = clock_ms();
}

// Only the display owner changes power modes. Keep normal CPU and radio
// performance through wake, interaction and the entire voice session.
static void update_power(bool idle)
{
    uint32_t now = clock_ms();
    sammy_wifi_standby(sammy_radio_idle(idle, standby, lv_display_get_inactive_time(NULL)));
    // The alert can outlast the screen. An audible repeat still needs the
    // speaker, even with no button activity between chimes.
    bool idle_dark = sammy_can_suspend_audio(idle, standby, alert_screen && !chime_silenced);
    if (power.saving != idle_dark) {
        if (idle_dark) {
            start_percent = battery_read().percent;
        } else {
            last_idle_ms = now - power.since;
            end_percent = battery_read().percent;
            family_alert_refresh();
        }
    }
    sammy_audio_action_t action = sammy_power_step(&power, idle_dark, now);
    if (action == AUDIO_UNCHANGED) return;
    if (power.audio_off && active_cpu) esp_pm_lock_acquire(active_cpu);
    power.retry = !muse_audio_standby(action == AUDIO_SUSPEND);
    power.audio_off = action == AUDIO_SUSPEND && !power.retry;
    if (power.audio_off && active_cpu) esp_pm_lock_release(active_cpu);
}

static void set_standby(bool sleep)
{
    if (standby == sleep) return;
    standby = sleep;
    device_screen_sleep(sleep);
    lv_display_trigger_activity(NULL);
    lv_indev_t *touch = bsp_display_get_input_dev();
    if (sleep) {
        if (touch) {
            lv_indev_enable(touch, false);
            lv_indev_reset(touch, NULL);
        }
        bsp_display_backlight_off();
        sammy_panel_sleep();
    } else {
        sammy_sleep_interrupt();
        update_power(false);
        muse_wake_link();
        sammy_panel_wake();
        apply_brightness();
        if (touch) lv_indev_enable(touch, true);
    }
}

bool sammy_wake_for_audio(void)
{
    if (!atomic_load(&display_ready) || bsp_display_lock(500) != ESP_OK) return false;
    set_standby(false);
    sammy_wifi_standby(false);
    lv_display_trigger_activity(NULL);
    bsp_display_unlock();
    return muse_audio_ready();
}

void sammy_power_status(char *out, size_t size)
{
    if (!atomic_load(&display_ready) || bsp_display_lock(500) != ESP_OK) {
        snprintf(out, size, "BUSY");
        return;
    }
    wifi_ps_type_t ps;
    battery_reading_t battery = battery_read();
    const char *source = battery.state == BATTERY_CHARGING ? "charging" :
                         battery.state == BATTERY_DISCHARGING ? "discharging" :
                         battery.state == BATTERY_EXTERNAL_POWER ? "external" :
                         battery.state == BATTERY_ABSENT ? "absent" : "unknown";
    snprintf(out, size, "uptime_s=%u screen=%s wifi=%s wifi_ps=%s audio=%s cpu=%s poll_ms=%u "
             "battery=%s battery_pct=%d idle_s=%u idle_start_pct=%d idle_end_pct=%d panel=%s "
             "light_ready=%d light_ms=%u",
             (unsigned)(clock_ms()/1000), standby ? "off" : "on", sammy_wifi_online() ? "online" : "offline",
             esp_wifi_get_ps(&ps) != ESP_OK ? "unknown" :
             ps == WIFI_PS_MIN_MODEM ? "min" : ps == WIFI_PS_NONE ? "none" : "max",
             !muse_audio_ready() ? "error" : power.audio_off ? "off" : "on",
             active_cpu && power.audio_off ? "dynamic" : "full", family_poll_ms(), source, battery.percent,
             (unsigned)((power.saving ? clock_ms()-power.since : last_idle_ms)/1000),
             start_percent, power.saving ? battery.percent : end_percent, sammy_panel_status(),
             sammy_light_sleep_ready(), sammy_light_sleep_ms());
    bsp_display_unlock();
}

static bool open_pair_from_usb(void)
{
    if (!atomic_load(&display_ready) || bsp_display_lock(500) != ESP_OK) return false;
    muse_phase_t phase = muse_view().phase;
    bool idle = muse_idle(phase);
    if (idle) {
        set_standby(false);
        device_screen_open_pair();
    }
    bsp_display_unlock();
    return idle;
}
static void dismiss_alert(void)
{
    if (!alert_screen) return;
    lv_obj_delete(alert_screen);
    alert_screen = NULL;
    timer_ringing = alarm_ringing = false;
    lv_display_trigger_activity(NULL);
}

static void dismiss_tap(lv_event_t *event)
{
    (void)event;
    dismiss_alert();
}

static void check_alerts(uint32_t epoch, uint32_t now)
{
    uint64_t countdown, alarm;
    bool audible = family_alert_read(epoch, &countdown, &alarm);
    bool timer_due = countdown && countdown != last_timer;
    bool alarm_due = alarm && alarm != last_alarm;
    if (timer_due || alarm_due) {
        device_screen_end_local_game();
        if (timer_due) last_timer = countdown;
        if (alarm_due) last_alarm = alarm;
        if (settings_available) {
            if (timer_due) nvs_set_u64(settings_store, "last_timer", last_timer);
            if (alarm_due) nvs_set_u64(settings_store, "last_alarm", last_alarm);
            nvs_commit(settings_store);
        }
        muse_cancel();
        set_standby(false);
        device_screen_game(NULL);
        device_screen_settings(false);
        timer_ringing |= timer_due;
        alarm_ringing |= alarm_due;
        if (alert_screen) lv_obj_delete(alert_screen);
        alert_screen = device_screen_alert(timer_ringing, alarm_ringing, dismiss_tap);
        chime_silenced = false;
        next_chime = now;
        lv_display_trigger_activity(NULL);
    }
    if (alert_screen && !audible) chime_silenced = true;
    if (alert_screen && !chime_silenced && (int32_t)(now - next_chime) >= 0) {
        next_chime = now + 10000;
        muse_chime();
    }
}

static void buttons(uint32_t now)
{
    muse_view_t v = muse_view();
    bool questions = device_screen_questions_active();
    muse_button_context_t context = {
        .asleep = standby,
        .alert = alert_screen != NULL,
        .game = questions || device_screen_local_game_active(),
        .overlay = device_screen_settings_open() || device_screen_schedule_open() || device_screen_games_open(),
        .call = v.phase == MUSE_DIALING || v.phase == MUSE_IN_CALL,
        .busy = !muse_idle(v.phase), .feedback = v.feedback,
    };
    unsigned action = muse_buttons_poll(&keys, gpio_get_level(GPIO_NUM_3) != 0,
                                        gpio_get_level(GPIO_NUM_0) == 0, now, context);
    if (action & TOUCH_ACTIVITY) lv_display_trigger_activity(NULL);
    if (pmu_ready && (action & (KEY_DOWN | KEY_UP))) muse_pmu_set_key_shutdown(action & KEY_UP);
    if (action & SHOW_HOME) {
        dismiss_alert();
        device_screen_end_local_game();
        if (questions) {
            device_screen_game(NULL);
            action |= CANCEL;
        }
        set_standby(false);
        device_screen_settings(false);
    }
    if (action & TALK_DOWN) muse_talk_down(keys.talk_ms);
    if (action & NOTE_HOLD) muse_talk_hold();
    if (action & (SEND_NOTE | CALL_TAP)) muse_talk_up(action & SEND_NOTE, keys.talk.changed_ms);
    if (action & CANCEL) muse_cancel();
    if (action & WAKE_SCREEN) set_standby(false);
    if (action & SLEEP_SCREEN) set_standby(true);
    if (action & PHONE_SETUP) {
        set_standby(false);
        if (wifi_phone_setup_active()) device_screen_settings(false);
        else device_screen_phone_setup();
    }
    if (action & POWER_OFF) {
        save_settings();
        if (pmu_ready) {
            muse_pmu_set_key_shutdown(true);
            muse_pmu_power_off();
        }
    }
}
static void tick(lv_timer_t *timer)
{
    uint32_t now = clock_ms(), epoch = voice_link_epoch();
    buttons(now);
    muse_view_t view = muse_view();
    if ((view.check || view.phase == MUSE_DIALING || view.phase == MUSE_IN_CALL) && standby) set_standby(false);
    bool idle = muse_idle(view.phase);
    view.press_blocked = keys.press_blocked;
    game_display_t game;
    if (muse_take_game(&game)) {
        if (game.phase == GAME_SWIMS || game.phase == GAME_HOOPS) {
            bool opened = !alert_screen && (game.phase == GAME_SWIMS ? device_screen_start_swims() : device_screen_start_hoops());
            muse_finish_game(game.phase, opened);
        } else if (!alert_screen) device_screen_game(&game);
    }
    check_alerts(epoch, now);
    static uint32_t last_panel;
    static bool mic, working;
    // Don't leave a stale ring on screen until the next 100 ms status poll.
    bool refresh = !standby && !alert_screen && now-last_panel >= 100;
    if (refresh) {
        last_panel = now;
        device_screen_set_wifi_online(sammy_wifi_online());
        device_screen_set_avatar(voice_link_family_avatar());
        family_schedule_t current = family_schedule_read(epoch);
        device_screen_schedule(&current, esp_timer_get_time()/1000, sammy_wifi_online());
    }
    if (!standby && !alert_screen && (refresh || mic != view.microphone || working != view.working)) {
        mic = view.microphone;
        working = view.working;
        device_screen_voice(view, voice_link_family_epoch() && !voice_link_needs_pairing());
    }
    if ((volume != saved_volume || brightness != saved_brightness) && now-settings_changed_at >= 1000) {
        save_settings();
        settings_changed_at = now;
    }
    bool busy = !idle || view.speaking || view.feedback || wifi_screen_busy() ||
                wifi_phone_setup_active() || family_pair_in_progress();
    if (busy) lv_display_trigger_activity(NULL);
    bool inactive = !busy && !keys.aux.pressed && !keys.talk.pressed;
    if (!standby && sammy_screen_timeout(inactive, lv_display_get_inactive_time(NULL)))
        set_standby(true);
    update_power(inactive && !device_screen_local_game_active());
    uint32_t wait_ms = family_avatar_sync(now, idle, power.saving);
    if (!alert_screen) device_screen_animate(lv_tick_get());
    if (sammy_can_pause_display(&power, standby, keys.aux.sample || keys.talk.sample, sammy_wifi_online()))
        sammy_sleep_until(now, wait_ms);
}
static bool open_twenty_questions(void)
{
    return muse_start_call(true);
}

void app_main(void)
{
    const esp_pm_config_t pm = {
        .max_freq_mhz = CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ, .min_freq_mhz = 40, .light_sleep_enable = false,
    };
    if (esp_pm_lock_create(ESP_PM_CPU_FREQ_MAX, 0, "sammy", &active_cpu) == ESP_OK) {
        esp_pm_lock_acquire(active_cpu);
        if (esp_pm_configure(&pm) != ESP_OK) {
            esp_pm_lock_release(active_cpu);
            esp_pm_lock_delete(active_cpu);
            active_cpu = NULL;
        }
    }
    if (!active_cpu) ESP_LOGW("sammy", "CPU scaling unavailable");
    const gpio_config_t cfg_boot = { .pin_bit_mask = 1ULL << GPIO_NUM_0, .mode = GPIO_MODE_INPUT,
                                    .pull_up_en = GPIO_PULLUP_ENABLE };
    const gpio_config_t cfg_talk = { .pin_bit_mask = 1ULL << GPIO_NUM_3, .mode = GPIO_MODE_INPUT };
    ESP_ERROR_CHECK(gpio_config(&cfg_boot));
    ESP_ERROR_CHECK(gpio_config(&cfg_talk));
    keys.talk.sample = keys.talk.pressed = gpio_get_level(GPIO_NUM_3) != 0;
    keys.aux.sample = keys.aux.pressed = gpio_get_level(GPIO_NUM_0) == 0;
    keys.powered_off = keys.aux.pressed;
    if (!bsp_display_start()) { ESP_LOGE("sammy", "Display unavailable"); return; }
    // The BSP has already started the LVGL task. Serialize the initial
    // brightness command with its first SPI frame, just as on later wakes.
    if (bsp_display_lock(1000) == ESP_OK) {
        apply_brightness();
        bsp_display_unlock();
    }
    pmu_ready = muse_pmu_init(bsp_i2c_get_handle(), false) == ESP_OK;
    if (pmu_ready) muse_pmu_set_key_shutdown(true);
    bool audio = muse_voice_init(); // Reserve codec DMA before starting Wi-Fi and TLS.
    if (active_cpu && pmu_ready) sammy_sleep_init();
    bool wifi_ok = sammy_wifi_start();
    if (wifi_ok) voice_link_init();
    load_settings();
    voice_usb_start(open_pair_from_usb);
    if (bsp_display_lock(1000) != ESP_OK) return;
    uint16_t *pixels = heap_caps_malloc(SAMMY_BUFFER_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!pixels) { bsp_display_unlock(); ESP_LOGE("sammy", "Display buffer unavailable"); return; }
    device_screen_create(lv_screen_active(), pixels, volume, brightness, set_volume, set_brightness,
                         battery_read, open_twenty_questions);
    apply_brightness();
    lv_display_trigger_activity(NULL);
    swipe_trace_init(lv_display_get_default(), bsp_display_get_input_dev());
    lv_timer_create(tick, 10, NULL);
    atomic_store(&display_ready, true);
    bsp_display_unlock();
    ESP_LOGI("sammy", "Muse firmware ready, audio=%d wifi=%d pmu=%d", audio, wifi_ok, pmu_ready);
}
