#include "sammy_origin.h"
#include "voice_link.h"
#include "muse_clips.h"

#include <stdint.h>
#include <stdlib.h>
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#include "sammy_wifi.h"
#include "esp_log.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_netif_sntp.h"
#include "esp_timer.h"
#include "esp_random.h"
#include "nvs.h"
#include "http_parser.h"

#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "mbedtls/platform_util.h"

_Static_assert(sizeof(SAMMY_BINDING_URL) <= VOICE_LINK_MAX_URL + 1, "Binding URL exceeds NVS field");

#define TAG "voice_link"
static atomic_uint startup_ms[LINK_READY + 1];
static atomic_uint active_epoch;
static atomic_uint family_epoch;
static atomic_int family_avatar;
// Only cache the voice and whether the profile uses quiet hours. A cold
// boot without a clock cannot safely infer the hour for a scheduled profile.
typedef struct { char voice[8]; uint8_t scheduled; } clip_settings_t;
static _Atomic(const char *) family_voice;
static atomic_bool quiet_schedule;
static atomic_uint rejected_epoch;
static uint32_t next_epoch;
static SemaphoreHandle_t config_lock;
typedef struct {
    char url[VOICE_LINK_MAX_URL + 1];
    char bearer[VOICE_LINK_MAX_TOKEN + 1];
} binding_t;

static binding_t binding;
static nvs_handle_t binding_store;
static bool store_open;
static bool valid_settings(const char *url, const char *token, const char *ssid, const char *password);

static bool read_binding(const char *key, binding_t *value)
{
    size_t size = sizeof(*value);
    return store_open && nvs_get_blob(binding_store, key, value, &size) == ESP_OK &&
           size == sizeof(*value) && memchr(value->url, 0, sizeof(value->url)) &&
           memchr(value->bearer, 0, sizeof(value->bearer));
}

// Called under config_lock or during startup. A persisted family binding wins
// even if power failed between saving it and erasing the old pilot credential.
static bool retire_pilot_binding(void)
{
    esp_err_t result = store_open ? nvs_erase_key(binding_store, "adult_v1") : ESP_FAIL;
    return result == ESP_ERR_NVS_NOT_FOUND || (result == ESP_OK && nvs_commit(binding_store) == ESP_OK);
}

// Call with config_lock held, or during single-threaded startup.
static void activate_binding(const binding_t *value)
{
    binding = *value;
    if (++next_epoch == 0) ++next_epoch;
    atomic_store(&rejected_epoch, 0);
    atomic_store(&family_epoch, next_epoch);
    uint8_t saved_avatar = AVATAR_BLUE;
    if (store_open) nvs_get_u8(binding_store, "avatar_v1", &saved_avatar);
    atomic_store(&family_avatar, saved_avatar > AVATAR_UNKNOWN && saved_avatar < AVATAR_COUNT ? saved_avatar : AVATAR_BLUE);
    clip_settings_t clips = {0};
    size_t length = sizeof(clips);
    bool cached = store_open && nvs_get_blob(binding_store, "clips_v1", &clips, &length) == ESP_OK &&
                  length == sizeof(clips) && !clips.voice[sizeof(clips.voice)-1];
    atomic_store(&family_voice, cached ? muse_clip_voice(clips.voice) : NULL);
    atomic_store(&quiet_schedule, cached && clips.scheduled);
    atomic_store(&active_epoch, next_epoch);
}

void voice_link_mark(voice_milestone_t stage)
{
    static const char *const names[] = {"ip", "clock", "socket", "ready"};
    unsigned unset = 0, ms = esp_timer_get_time() / 1000;
    if (atomic_compare_exchange_strong(&startup_ms[stage], &unset, ms))
        ESP_LOGI(TAG, "voice_startup %s_ms=%u", names[stage], ms);
}

void voice_link_startup_status(char *out, size_t size)
{
    snprintf(out, size, " ip_ms=%u clock_ms=%u socket_ms=%u ready_ms=%u",
             atomic_load(&startup_ms[LINK_IP]), atomic_load(&startup_ms[LINK_CLOCK]),
             atomic_load(&startup_ms[LINK_SOCKET]), atomic_load(&startup_ms[LINK_READY]));
}

static void time_synchronized(struct timeval *time)
{
    (void)time;
    voice_link_mark(LINK_CLOCK);
}

bool voice_link_clock_ready(void)
{
    return atomic_load(&startup_ms[LINK_CLOCK]) != 0;
}

uint32_t voice_link_epoch(void)
{
    return atomic_load(&active_epoch);
}

static void start_clock(void *ctx, esp_event_base_t base, int32_t id, void *data)
{
    (void)ctx; (void)base; (void)id; (void)data;
    voice_link_mark(LINK_IP);
    if (!voice_link_clock_ready() && esp_netif_sntp_start() != ESP_OK)
        ESP_LOGW(TAG, "Could not start clock sync");
}

bool voice_link_init(void)
{
    config_lock = xSemaphoreCreateMutex();
    if (!config_lock) {
        return false;
    }
    // lwIP advances to the next server on a missed reply. Let it manage
    // retries and periodic resync without a second timer or network task.
    esp_sntp_config_t sntp = ESP_NETIF_SNTP_DEFAULT_CONFIG_MULTIPLE(
        2, ESP_SNTP_SERVER_LIST("pool.ntp.org", "time.cloudflare.com"));
    sntp.sync_cb = time_synchronized;
    sntp.start = false;
    if (esp_netif_sntp_init(&sntp) != ESP_OK ||
        esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, start_clock, NULL) != ESP_OK)
        return false;
    if (sammy_wifi_online()) start_clock(NULL, IP_EVENT, IP_EVENT_STA_GOT_IP, NULL);
    // The SDK's debug level logs complete request headers, including Authorization.
    esp_log_level_set("HTTP_CLIENT", ESP_LOG_WARN);
    // IDF also logs the full upgrade request on a failed write at error level.
    esp_log_level_set("transport_ws", ESP_LOG_NONE);
    store_open = nvs_open("sammy_voice", NVS_READWRITE, &binding_store) == ESP_OK;
    binding_t saved = { 0 };
    if (read_binding("binding_v1", &saved) && valid_settings(saved.url, saved.bearer, NULL, NULL)) {
        activate_binding(&saved);
    }
    if (atomic_load(&family_epoch)) {
        if (!retire_pilot_binding()) ESP_LOGW(TAG, "Pilot credential cleanup will be retried");
    }
    mbedtls_platform_zeroize(&saved, sizeof(saved));
    return true;
}

bool voice_link_clear(void)
{
    if (!config_lock) {
        return false;
    }
    xSemaphoreTake(config_lock, portMAX_DELAY);
    if (atomic_load(&family_epoch) && !retire_pilot_binding()) {
        xSemaphoreGive(config_lock);
        return false;
    }
    esp_err_t erased = store_open ? nvs_erase_key(binding_store, "binding_v1") : ESP_FAIL;
    bool cleared = erased == ESP_ERR_NVS_NOT_FOUND ||
                   (erased == ESP_OK && nvs_commit(binding_store) == ESP_OK);
    if (!cleared) {
        xSemaphoreGive(config_lock);
        return false;
    }
    atomic_store(&family_avatar, AVATAR_BLUE);
    atomic_store(&family_voice, NULL);
    atomic_store(&quiet_schedule, false);
    atomic_store(&family_epoch, 0);
    atomic_store(&active_epoch, 0);
    atomic_store(&rejected_epoch, 0);
    mbedtls_platform_zeroize(&binding, sizeof(binding));
    xSemaphoreGive(config_lock);
    return true;
}

static bool valid_settings(const char *url, const char *token, const char *ssid, const char *password)
{
    if (!url || !token || ((ssid == NULL) != (password == NULL))) {
        return false;
    }
    // Both NVS at boot and USB provisioning must match the compiled app.
    return sammy_binding_matches(url) &&
           strlen(token) == 43 &&
           strspn(token, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") == strlen(token) &&
           (!ssid || (strlen(ssid) != 0 && strlen(ssid) <= VOICE_LINK_MAX_SSID &&
           strlen(password) >= 8 && strlen(password) <= VOICE_LINK_MAX_PASSWORD));
}

voice_link_settings_status_t voice_link_configure(const char *url, const char *token,
                                                 const char *ssid, const char *password)
{
    if (!valid_settings(url, token, ssid, password)) {
        return VOICE_LINK_SETTINGS_INVALID;
    }
    if (!config_lock) return VOICE_LINK_SETTINGS_ERROR;
    if (ssid) {
        net_ap_t ap = {.security = NET_PERSONAL};
        strcpy(ap.name, ssid);
        if (!sammy_wifi_join(&ap, password)) return VOICE_LINK_SETTINGS_ERROR;
    }
    binding_t next = { 0 };
    strcpy(next.url, url);
    strcpy(next.bearer, token);
    xSemaphoreTake(config_lock, portMAX_DELAY);
    bool changed = strcmp(next.bearer, binding.bearer) || strcmp(next.url, binding.url);
    if (store_open && changed) nvs_erase_key(binding_store, "clips_v1");
    bool stored = store_open && (!changed || nvs_set_u8(binding_store, "avatar_v1", AVATAR_BLUE) == ESP_OK) &&
                  nvs_set_blob(binding_store, "binding_v1", &next, sizeof(next)) == ESP_OK &&
                  nvs_commit(binding_store) == ESP_OK;
    if (stored) {
        activate_binding(&next);
        if (atomic_load(&family_epoch) && !retire_pilot_binding())
            ESP_LOGW(TAG, "Pilot credential cleanup will be retried");
    }
    xSemaphoreGive(config_lock);
    mbedtls_platform_zeroize(&next, sizeof(next));
    return stored ? VOICE_LINK_SETTINGS_OK : VOICE_LINK_SETTINGS_ERROR;
}

static bool endpoint_from_binding(const binding_t *value, voice_link_endpoint_t *out)
{
    struct http_parser_url parsed;
    http_parser_url_init(&parsed);
    if (http_parser_parse_url(value->url, strlen(value->url), 0, &parsed) ||
        !(parsed.field_set & (1 << UF_HOST)) || parsed.field_data[UF_HOST].len >= sizeof(out->host))
        return false;
    const size_t len = parsed.field_data[UF_HOST].len;
    memcpy(out->host, value->url + parsed.field_data[UF_HOST].off, len);
    out->host[len] = 0;
    out->port = parsed.field_set & (1 << UF_PORT) ? parsed.port : 443;
    snprintf(out->auth, sizeof(out->auth), "Bearer %s", value->bearer);
    return out->port != 0;
}

uint32_t voice_link_family_epoch(void)
{
    return atomic_load(&family_epoch);
}

bool voice_link_device_endpoint(uint32_t epoch, voice_link_endpoint_t *out)
{
    if (!config_lock) return false;
    xSemaphoreTake(config_lock, portMAX_DELAY);
    bool ok = epoch && epoch == voice_link_family_epoch() && endpoint_from_binding(&binding, out);
    xSemaphoreGive(config_lock);
    return ok;
}

bool voice_link_ready(void)
{
    const uint32_t epoch = voice_link_epoch();
    return epoch && epoch != atomic_load(&rejected_epoch) &&
           sammy_wifi_online() && voice_link_clock_ready();
}

bool voice_link_needs_pairing(void)
{
    const uint32_t epoch = voice_link_epoch();
    return epoch && (epoch != voice_link_family_epoch() || epoch == atomic_load(&rejected_epoch));
}

void voice_link_reject(uint32_t epoch)
{
    xSemaphoreTake(config_lock, portMAX_DELAY);
    if (voice_link_epoch() == epoch) atomic_store(&rejected_epoch, epoch);
    xSemaphoreGive(config_lock);
}

void voice_link_new_turn_id(char id[VOICE_LINK_TURN_ID_SIZE])
{
    uint8_t bytes[16];
    esp_fill_random(bytes, sizeof(bytes));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const char hex[] = "0123456789abcdef";
    size_t next = 0;
    for (size_t i = 0; i < sizeof(bytes); ++i) {
        if (i == 4 || i == 6 || i == 8 || i == 10) {
            id[next++] = '-';
        }
        id[next++] = hex[bytes[i] >> 4];
        id[next++] = hex[bytes[i] & 0x0f];
    }
    id[next] = '\0';
}

bool voice_link_pairing_auth(const char *origin, char *out, size_t size)
{
    if (!config_lock) return false;
    xSemaphoreTake(config_lock, portMAX_DELAY);
    bool ok = voice_link_epoch() && origin && strcmp(origin, SAMMY_APP_ORIGIN) == 0 &&
              sammy_binding_matches(binding.url);
    if (ok) snprintf(out, size, "Bearer %s", binding.bearer);
    xSemaphoreGive(config_lock);
    return ok;
}

void voice_link_set_appearance(uint32_t epoch, sammy_avatar_t avatar, const char *voice, bool scheduled)
{
    if (!epoch || avatar <= AVATAR_UNKNOWN || avatar >= AVATAR_COUNT || !config_lock) return;
    xSemaphoreTake(config_lock, portMAX_DELAY);
    if (epoch == voice_link_epoch() && avatar != atomic_load(&family_avatar)) {
        if (store_open && nvs_set_u8(binding_store, "avatar_v1", avatar) == ESP_OK)
            nvs_commit(binding_store);
        atomic_store(&family_avatar, avatar);
    }
    const char *name = muse_clip_voice(voice);
    if (epoch == voice_link_epoch() && name &&
        (name != atomic_load(&family_voice) || scheduled != atomic_load(&quiet_schedule))) {
        clip_settings_t clips = { .scheduled = scheduled };
        snprintf(clips.voice, sizeof(clips.voice), "%s", name);
        if (store_open && nvs_set_blob(binding_store, "clips_v1", &clips, sizeof(clips)) == ESP_OK)
            nvs_commit(binding_store);
        atomic_store(&family_voice, name);
        atomic_store(&quiet_schedule, scheduled);
    }
    xSemaphoreGive(config_lock);
}
sammy_avatar_t voice_link_family_avatar(void) { return atomic_load(&family_avatar); }
bool voice_link_has_quiet_schedule(void) { return atomic_load(&quiet_schedule); }
const char *voice_link_family_voice(void) { return atomic_load(&family_voice); }
