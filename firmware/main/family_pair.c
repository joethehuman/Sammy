#include "sammy_origin.h"
#include "family_pair.h"
#include "menu_palette.h"
#include "device_screen.h"
#include "esp_log.h"
#include "voice_link.h"
#include "sammy_wifi.h"
#include "sammy_power.h"
#include "cJSON.h"
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mbedtls/platform_util.h"
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

static lv_obj_t *screen, *message, *error_dot;
static lv_timer_t *timer;
static portMUX_TYPE guard = portMUX_INITIALIZER_UNLOCKED;
static char notice[180];
static char usb_status[12] = "IDLE";
static atomic_uint generation;
static atomic_bool working;

static void report(unsigned run, const char *status, const char *text)
{
    const bool failed = !strcmp(status, "FAILED");
    if (failed) ESP_LOGW("family_pair", "%s", text);
    portENTER_CRITICAL(&guard);
    if (atomic_load(&generation) == run) {
        snprintf(notice, sizeof(notice), "%s", failed ? "" : text);
        snprintf(usb_status, sizeof(usb_status), "%s", status);
    }
    portEXIT_CRITICAL(&guard);
}

typedef struct { char data[768]; size_t used; bool overflow; } response_t;

static esp_err_t receive(esp_http_client_event_t *event)
{
    response_t *body = event->user_data;
    if (event->event_id == HTTP_EVENT_ON_DATA && event->data_len > 0) {
        if ((size_t)event->data_len >= sizeof(body->data) - body->used) { body->overflow = true; return ESP_FAIL; }
        memcpy(body->data + body->used, event->data, event->data_len);
        body->used += event->data_len;
        body->data[body->used] = 0;
    }
    return ESP_OK;
}

static int send_request(const char *url, const char *auth, const char *json, response_t *body)
{
    memset(body, 0, sizeof(*body));
    esp_http_client_config_t cfg = { .url=url, .method=json ? HTTP_METHOD_POST : HTTP_METHOD_GET, .timeout_ms=6000,
        .crt_bundle_attach=esp_crt_bundle_attach, .disable_auto_redirect=true,
        .event_handler=receive, .user_data=body };
    esp_http_client_handle_t http = esp_http_client_init(&cfg);
    if (!http) return 0;
    esp_http_client_set_header(http, "Content-Type", "application/json");
    if (*auth) esp_http_client_set_header(http, "Authorization", auth);
    if (json) esp_http_client_set_post_field(http, json, strlen(json));
    int status = esp_http_client_perform(http) == ESP_OK && !body->overflow ? esp_http_client_get_status_code(http) : 0;
    esp_http_client_cleanup(http);
    return status;
}

// Read profile settings without opening a voice session. Cache only successful,
// binding-scoped replies so Sammy keeps the selected avatar while offline.
static atomic_bool syncing_avatar;
static atomic_bool refresh_requested;
static atomic_bool alert_armed;
static atomic_uint poll_interval = SAMMY_POLL_MS;
static bool checked_in_standby; // Display task only.
static uint64_t timer_due, alarm_due;
static uint32_t alert_epoch;
static bool quiet_hours;
static uint64_t quiet_start_ms;
static uint32_t paused_epoch;
static family_schedule_t schedule;

family_schedule_t family_schedule_read(uint32_t epoch)
{
    portENTER_CRITICAL(&guard);
    family_schedule_t value = epoch && epoch == alert_epoch ? schedule : (family_schedule_t){0};
    portEXIT_CRITICAL(&guard);
    return value;
}

// Honor a known bedtime even if the link drops before the next sync.
bool family_feedback_quiet(uint32_t epoch)
{
    uint64_t now = esp_timer_get_time() / 1000;
    portENTER_CRITICAL(&guard);
    bool quiet = epoch && (epoch == paused_epoch || (epoch == alert_epoch
        ? quiet_hours || (quiet_start_ms && now >= quiet_start_ms)
        : voice_link_has_quiet_schedule()));
    portEXIT_CRITICAL(&guard);
    return quiet;
}

// A gateway quiet-hours result takes precedence over the previous sync.
void family_feedback_pause(uint32_t epoch)
{
    portENTER_CRITICAL(&guard);
    paused_epoch = epoch;
    portEXIT_CRITICAL(&guard);
}

void family_alert_refresh(void)
{
    atomic_store(&refresh_requested, true);
    sammy_sleep_interrupt();
}

unsigned family_poll_ms(void)
{
    return sammy_next_poll_ms(atomic_load(&poll_interval), checked_in_standby);
}

// A missing field is not a confirmation that the schedule is clear. cJSON
// returns NaN for absent or nonnumeric values, which fails the zero checks.
static uint32_t poll_ms(const cJSON *reply)
{
    bool clear = cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(reply, "armed")) &&
        cJSON_IsBool(cJSON_GetObjectItemCaseSensitive(reply, "quiet")) &&
        cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(reply, "timer")) == 0 &&
        cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(reply, "alarm")) == 0 &&
        cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(reply, "timerMs")) == 0 &&
        cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(reply, "alarmMs")) == 0;
    return sammy_poll_ms(cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(reply, "pollMs")), clear,
                         cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(reply, "quietInMs")));
}

static uint64_t alert_stamp(cJSON *reply, const char *key)
{
    double value = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(reply, key));
    return value >= 1 && value < 9007199254740992.0 ? (uint64_t)value : 0;
}

// Only the authenticated response for the current pairing can raise an alert.
bool family_alert_read(uint32_t epoch, uint64_t *countdown, uint64_t *alarm)
{
    portENTER_CRITICAL(&guard);
    *countdown = epoch && epoch == alert_epoch ? timer_due : 0;
    *alarm = epoch && epoch == alert_epoch ? alarm_due : 0;
    timer_due = alarm_due = 0;
    bool audible = epoch && epoch == alert_epoch && !quiet_hours;
    portEXIT_CRITICAL(&guard);
    return audible;
}

static void sync_avatar_task(void *argument)
{
    uint32_t epoch = (uintptr_t)argument;
    char auth[sizeof("Bearer ") + VOICE_LINK_MAX_TOKEN] = {0};
    response_t body;
    int status = 0;
    uint64_t requested_ms = esp_timer_get_time() / 1000;
    if (epoch == voice_link_epoch() && voice_link_pairing_auth(SAMMY_APP_ORIGIN, auth, sizeof(auth))) {
        status = send_request(SAMMY_APP_ORIGIN "/api/device/avatar?alerts=1", auth, NULL, &body);
    }
    if (status == 200 && epoch == voice_link_epoch()) {
        cJSON *reply = cJSON_Parse(body.data);
        const char *avatar = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "avatar"));
        // Previous gateways return a plain avatar id for this request.
        const char *voice = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "feedbackVoice"));
        uint64_t quiet_in = alert_stamp(reply, "quietInMs");
        bool quiet = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "quiet"));
        voice_link_set_appearance(epoch, avatar_from_id(avatar ? avatar : body.data), voice, quiet || quiet_in);
        if (reply && avatar) {
            uint64_t countdown = alert_stamp(reply, "timer"), alarm = alert_stamp(reply, "alarm");
            atomic_store(&alert_armed, cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(reply, "armed")));
            atomic_store(&poll_interval, poll_ms(reply));
            family_schedule_t next = {
                .received_ms = esp_timer_get_time() / 1000,
                .timer_ms = alert_stamp(reply, "timerMs"),
                .alarm_ms = alert_stamp(reply, "alarmMs"),
                .timer_seconds = alert_stamp(reply, "timerSeconds"),
            };
            const char *clock = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "alarmClock"));
            const char *day = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(reply, "alarmDay"));
            snprintf(next.alarm_clock, sizeof(next.alarm_clock), "%s", clock ? clock : "");
            snprintf(next.alarm_day, sizeof(next.alarm_day), "%s", day ? day : "");
            portENTER_CRITICAL(&guard);
            schedule = next;
            quiet_hours = quiet;
            paused_epoch = 0;
            quiet_start_ms = quiet_in ? requested_ms + quiet_in : 0;
            alert_epoch = epoch;
            timer_due = countdown;
            alarm_due = alarm;
            portEXIT_CRITICAL(&guard);
        }
        cJSON_Delete(reply);
    } else if ((status == 401 || status == 403 || status == 404) && epoch == voice_link_epoch()) {
        portENTER_CRITICAL(&guard);
        schedule = (family_schedule_t){0};
        alert_epoch = 0;
        timer_due = alarm_due = 0;
        portEXIT_CRITICAL(&guard);
        atomic_store(&alert_armed, false);
    }
    mbedtls_platform_zeroize(auth, sizeof(auth));
    atomic_store(&syncing_avatar, false);
    // A reply can be due now, or shorten the next scheduled check.
    sammy_sleep_interrupt();
    vTaskDelete(NULL);
}

uint32_t family_avatar_sync(uint32_t now, bool idle, bool standby)
{
    static uint32_t last_epoch, last_network, last_sync;
    // A pre-call result cannot justify slowing the first check after a call.
    if (!standby) checked_in_standby = false;
    uint32_t epoch = voice_link_epoch(), network = sammy_wifi_generation();
    if (!epoch || !voice_link_ready() || voice_link_family_epoch() != epoch) return SAMMY_POWER_CHECK_MS;
    uint32_t interval = family_poll_ms();
    if (!atomic_load(&refresh_requested) && last_epoch == epoch && network == last_network &&
        (now - last_sync < interval || (!idle && !atomic_load(&alert_armed))))
        return sammy_standby_wait(now, last_sync, interval);
    if (atomic_exchange(&syncing_avatar, true)) return SAMMY_POWER_CHECK_MS;
    atomic_exchange(&refresh_requested, false);
    // Retry a failed deadline poll without spinning on an expired interval.
    atomic_store(&poll_interval, 3000);
    checked_in_standby = standby;
    last_epoch = epoch;
    last_network = network;
    last_sync = now;
    if (xTaskCreate(sync_avatar_task, "avatar_sync", 7168, (void *)(uintptr_t)epoch, 3, NULL) != pdPASS)
        atomic_store(&syncing_avatar, false);
    return SAMMY_POWER_CHECK_MS;
}

static const char *field(cJSON *obj, const char *key)
{
    const char *v = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(obj, key));
    return v ? v : "";
}

static bool wait_for_pairing_clock(unsigned run)
{
    const int64_t deadline = esp_timer_get_time() + 30000000LL;
    while (atomic_load(&generation) == run) {
        if (!sammy_wifi_online()) {
            report(run, "FAILED", "Join Wi-Fi first.");
            return false;
        }
        if (voice_link_clock_ready()) return true;
        if (esp_timer_get_time() >= deadline) {
            report(run, "FAILED", "Clock sync timed out. Check Wi-Fi and open Pair again.");
            return false;
        }
        report(run, "STARTING", "Syncing the clock...");
        vTaskDelay(pdMS_TO_TICKS(200));
    }
    return false;
}

static void pair(void *arg)
{
    const unsigned run = (uintptr_t)arg;
    response_t body;
    char auth[80] = "", request[64], display[180];
    cJSON *reply = NULL;
    if (!wait_for_pairing_clock(run)) goto done;
    voice_link_pairing_auth(SAMMY_APP_ORIGIN, auth, sizeof(auth));
    int status = send_request(SAMMY_APP_ORIGIN "/api/pairing/start", auth, "{}", &body);
    if (status != 201) {
        report(run, "FAILED", status == 429 ? "Please try again in a minute." : "Could not start pairing. Check Wi-Fi and try again.");
        goto done;
    }
    reply = cJSON_Parse(body.data);
    const char *id = field(reply, "id"), *code = field(reply, "code"), *poll = field(reply, "pollToken");
    if (strlen(id) != 36 || strspn(id,"0123456789abcdef-") != 36 || strlen(code) != 6 ||
        strspn(code,"0123456789") != 6 || strlen(poll) != 43 || strspn(poll,"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_") != 43) {
        report(run, "FAILED", "Invalid pairing response."); goto done;
    }
    snprintf(request, sizeof(request), "{\"id\":\"%s\"}", id);
    snprintf(auth, sizeof(auth), "Bearer %s", poll);
    snprintf(display, sizeof(display), "Enter this code in the Device tab:\n\n%s", code);
    report(run, code, display);
    cJSON_Delete(reply); reply = NULL;
    const int64_t until = esp_timer_get_time() + 300000000LL;
    while (atomic_load(&generation) == run && esp_timer_get_time() < until) {
        vTaskDelay(pdMS_TO_TICKS(2200));
        if (atomic_load(&generation) != run) break;
        status = send_request(SAMMY_APP_ORIGIN "/api/pairing/claim", auth, request, &body);
        if (status == 202 || status == 429 || !status || status >= 500) continue;
        if (status == 200) {
            reply = cJSON_Parse(body.data);
            if (voice_link_configure(SAMMY_BINDING_URL, field(reply, "token"), NULL, NULL) == VOICE_LINK_SETTINGS_OK) {
                snprintf(display, sizeof(display), "Paired to %s", field(reply, "profileName"));
                report(run, "PAIRED", display);
            } else report(run, "FAILED", "Could not store pairing. Start again.");
            goto done;
        }
        break;
    }
    report(run, "FAILED", "Code expired. Open Pair again.");
done:
    cJSON_Delete(reply);
    mbedtls_platform_zeroize(auth, sizeof(auth));
    mbedtls_platform_zeroize(&body, sizeof(body));
    atomic_store(&working, false);
    vTaskDelete(NULL);
}

static void refresh(lv_timer_t *unused)
{
    (void)unused;
    char copy[sizeof(notice)];
    portENTER_CRITICAL(&guard);
    memcpy(copy, notice, sizeof(copy));
    bool failed = !strcmp(usb_status, "FAILED");
    portEXIT_CRITICAL(&guard);
    lv_obj_set_flag(error_dot, LV_OBJ_FLAG_HIDDEN, !failed);
    if (strcmp(lv_label_get_text(message), copy)) {
        lv_label_set_text(message, copy);
        lv_display_trigger_activity(NULL);
    }
    if (atomic_load(&working)) lv_display_trigger_activity(NULL);
}
void family_pair_usb_status(char *out, size_t size)
{
    portENTER_CRITICAL(&guard);
    snprintf(out, size, "%s", usb_status);
    portEXIT_CRITICAL(&guard);
}

bool family_pair_in_progress(void) { return screen != NULL && atomic_load(&working); }

void family_pair_close(void)
{
    if (!screen) return;
    unsigned next = atomic_fetch_add(&generation, 1) + 1;
    report(next, "IDLE", "");
    lv_timer_delete(timer);
    lv_obj_delete(screen);
    screen = NULL;
}
static void back(lv_event_t *e) { (void)e; family_pair_close(); }
void family_pair_open(lv_obj_t *parent)
{
    if (screen) return;
    unsigned run = atomic_fetch_add(&generation, 1) + 1;
    screen = lv_obj_create(parent);
    lv_obj_set_size(screen, 466, 466);
    lv_obj_center(screen);
    lv_obj_set_style_bg_color(screen, lv_color_hex(MENU_BG), 0);
    lv_obj_remove_flag(screen, LV_OBJ_FLAG_SCROLLABLE);
    error_dot = device_screen_create_status_dot(screen);
    message = lv_label_create(screen);
    lv_obj_set_width(message, 310);
    lv_obj_set_style_text_align(message, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_color(message, lv_color_hex(MENU_INK), 0);
#if LV_FONT_MONTSERRAT_22
    lv_obj_set_style_text_font(message, &lv_font_montserrat_22, 0);
#endif
    lv_obj_align(message, LV_ALIGN_CENTER, 0, -15);
    lv_obj_t *button = lv_button_create(screen);
    lv_obj_align(button, LV_ALIGN_CENTER, 0, 104);
    lv_label_set_text(lv_label_create(button), "Close");
    lv_obj_add_event_cb(button, back, LV_EVENT_CLICKED, NULL);
    report(run, "STARTING", "Getting pairing code...");
    if (atomic_exchange(&working, true)) report(run, "FAILED", "Finishing prior request. Open Pair again.");
    else if (xTaskCreate(pair, "family_pair", 8192, (void *)(uintptr_t)run, 4, NULL) != pdPASS) {
        atomic_store(&working, false);
        report(run, "FAILED", "Could not start pairing.");
    }
    timer = lv_timer_create(refresh, 250, NULL);
    refresh(NULL);
}
