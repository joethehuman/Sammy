#include "sammy_wifi.h"
#include "wifi_phone.h"

#include <stdatomic.h>
#include <stdio.h>
#include <string.h>
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mbedtls/platform_util.h"
#include "nvs_flash.h"

typedef struct {
    net_ap_t ap;
    char password[64];
} profile_t;

typedef struct {
    uint32_t count;
    profile_t items[WIFI_SAVED_MAX];
} profiles_t;

typedef enum { SCAN, JOIN, SAVED, FORGET } action_t;
typedef struct {
    action_t action;
    profile_t profile;
    unsigned ticket;
} command_t;

enum { GOT_IP = BIT0, DISCONNECTED = BIT1, REJOIN_MS = 5000, JOIN_MS = 14000, DHCP_MS = 15000, RESCAN_MS = 15000 };
static QueueHandle_t commands;
static SemaphoreHandle_t lock;
static EventGroupHandle_t events;
static esp_netif_t *station;
static atomic_uint generation = 1, verified_generation, sequence;
static bool joining;
static atomic_bool address_announced;
static atomic_int disconnect_reason;
static atomic_bool intentional_leave;
static net_ap_t last_connected;
typedef struct {
    uint8_t bssid[6], channel;
} radio_hint_t;
static radio_hint_t last_radio, scanned_radio[WIFI_SAVED_MAX];
static bool passive_next = true;
static bool try_last, retry_if_missing;
static net_view_t view;
static net_result_t results[8];
static atomic_bool scan_pending;
static profiles_t profiles;
static nvs_handle_t store;
static bool store_ready;
static int order[WIFI_SAVED_MAX], candidates, next_candidate;
static int64_t next_scan_ms;
static char current[WIFI_NAME_BYTES];

bool sammy_wifi_online(void)
{
    return atomic_load(&address_announced) && atomic_load(&verified_generation) == atomic_load(&generation);
}
int sammy_wifi_last_loss(void) { return atomic_load(&disconnect_reason); }
unsigned sammy_wifi_generation(void) { return atomic_load(&generation); }
static int64_t now_ms(void) { return esp_timer_get_time() / 1000; }

static void event(void *ctx, esp_event_base_t base, int32_t id, void *data)
{
    (void)ctx;
    if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        atomic_store(&address_announced, true);
        xEventGroupSetBits(events, GOT_IP);
    } else if ((base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) ||
               (base == IP_EVENT && id == IP_EVENT_STA_LOST_IP)) {
        if (base == WIFI_EVENT) {
            const wifi_event_sta_disconnected_t *lost = data;
            if (lost->reason != WIFI_REASON_ASSOC_LEAVE && lost->reason != WIFI_REASON_STA_LEAVING)
                atomic_store(&address_announced, false);
            atomic_store(&disconnect_reason, lost->reason);
            ESP_LOGI("sammy_wifi", "radio lost reason=%u rssi=%d local=%d",
                     (unsigned)lost->reason, (int)lost->rssi, atomic_load(&intentional_leave));
        } else atomic_store(&address_announced, false);
        // Invalidate the confirmation only after publishing the IP loss on the other core.
        atomic_fetch_add(&generation, 1);
        if (base == WIFI_EVENT) xEventGroupSetBits(events, DISCONNECTED);
    }
}

static bool same_ap(const net_ap_t *a, const net_ap_t *b)
{
    return a->security == b->security && !strcmp(a->name, b->name);
}

static int saved_index(const net_ap_t *ap)
{
    for (unsigned i = 0; i < profiles.count; ++i)
        if (same_ap(ap, &profiles.items[i].ap)) return i;
    return -1;
}

static bool valid(const profile_t *p)
{
    size_t n = strnlen(p->ap.name, sizeof(p->ap.name));
    size_t len = strnlen(p->password, sizeof(p->password));
    return n && n < sizeof(p->ap.name) &&
           ((p->ap.security == NET_OPEN && !len) ||
            (p->ap.security == NET_PERSONAL && len >= 8 && len < sizeof(p->password)));
}

// Write a single versioned blob. Publish the new list only after NVS commits it.
static bool save_change(const profile_t *p, bool remove)
{
    int i = saved_index(&p->ap);
    if (remove && i < 0) return true;
    if (!remove && i >= 0 && !strcmp(p->password, profiles.items[i].password)) return true;
    if (i < 0 && profiles.count == WIFI_SAVED_MAX) return false;
    profiles_t update = profiles;
    if (remove) {
        --update.count;
        memmove(&update.items[i], &update.items[i+1], (update.count-i)*sizeof(*p));
        memset(&update.items[update.count], 0, sizeof(*p));
    } else {
        if (i < 0) i = update.count++;
        update.items[i] = *p;
    }
    bool ok = store_ready && nvs_set_blob(store, "profiles_v1", &update, sizeof(update)) == ESP_OK &&
              nvs_commit(store) == ESP_OK;
    if (ok) {
        profiles = update;
        candidates = next_candidate = 0;
        xSemaphoreTake(lock, portMAX_DELAY);
        view.saved_count = profiles.count;
        for (unsigned j = 0; j < profiles.count; ++j) view.saved[j] = profiles.items[j].ap;
        ++view.revision;
        xSemaphoreGive(lock);
    }
    mbedtls_platform_zeroize(&update, sizeof(update));
    return ok;
}

static net_security_t security(wifi_auth_mode_t mode)
{
    switch (mode) {
    case WIFI_AUTH_OPEN: return NET_OPEN;
    case WIFI_AUTH_WPA2_PSK: case WIFI_AUTH_WPA_WPA2_PSK:
    case WIFI_AUTH_WPA3_PSK: case WIFI_AUTH_WPA2_WPA3_PSK: return NET_PERSONAL;
    default: return NET_UNSUPPORTED;
    }
}

static void scan(bool recovery)
{
    xSemaphoreTake(lock, portMAX_DELAY);
    view.scanning = true;
    ++view.revision;
    xSemaphoreGive(lock);
    net_ap_t nearby[WIFI_NEARBY_MAX];
    int count = 0;
    bool seen[WIFI_SAVED_MAX] = {0};
    candidates = next_candidate = 0;
    // A directed join and a normal active scan can both miss a weak probe
    // response. While offline, also listen for unsolicited beacons.
    bool passive = recovery && passive_next;
    wifi_scan_config_t cfg = {.scan_type = passive ? WIFI_SCAN_TYPE_PASSIVE : WIFI_SCAN_TYPE_ACTIVE};
    // Only the offline worker uses this filter. Let a moved access point or
    // mesh peer answer on any channel. A manual Nearby scan still shows all.
    if (recovery && profiles.count == 1) cfg.ssid = (uint8_t *)profiles.items[0].ap.name;
    if (passive) cfg.scan_time.passive = 360;
    else {
        cfg.scan_time.active.min = 100;
        cfg.scan_time.active.max = 240;
    }
    esp_err_t result = esp_wifi_scan_start(recovery ? &cfg : NULL, true);
    bool ok = result == ESP_OK;
    int beacons = 0, strongest = -128, saved_rssi = -128;
    wifi_ap_record_t rec;
    while (ok && esp_wifi_scan_get_ap_record(&rec) == ESP_OK) {
        ++beacons;
        if (rec.rssi > strongest) strongest = rec.rssi;
        if (!rec.ssid[0]) continue;
        net_ap_t ap = {.security = security(rec.authmode)};
        memcpy(ap.name, rec.ssid, WIFI_NAME_BYTES-1);
        int idx = saved_index(&ap);
        if (idx >= 0 && !seen[idx]) {
            seen[idx] = true;
            memcpy(scanned_radio[idx].bssid, rec.bssid, sizeof(rec.bssid));
            scanned_radio[idx].channel = rec.primary;
            if (rec.rssi > saved_rssi) saved_rssi = rec.rssi;
            order[candidates++] = idx; // ESP-IDF returns APs by descending RSSI.
        }
        int n = 0;
        while (n < count && !same_ap(&ap, &nearby[n])) ++n;
        if (n == count && count < WIFI_NEARBY_MAX) nearby[count++] = ap;
    }
    esp_wifi_clear_ap_list();
    if (recovery) {
        passive_next = !passive;
        ESP_LOGI("sammy_wifi", "recovery scan passive=%d result=%d aps=%d saved=%d peak_dbm=%d saved_dbm=%d",
                 passive, result, beacons, candidates, strongest, saved_rssi);
    }
    xSemaphoreTake(lock, portMAX_DELAY);
    if (ok && !cfg.ssid) {
        memcpy(view.nearby, nearby, count*sizeof(*nearby));
        view.nearby_count = count;
    }
    view.scan_failed = !ok;
    view.scanning = false;
    ++view.revision;
    xSemaphoreGive(lock);
    int last = saved_index(&last_connected);
    retry_if_missing = last >= 0 && !seen[last];
    next_scan_ms = now_ms() + RESCAN_MS;
}

static void publish_connection(const char *name)
{
    snprintf(current, sizeof(current), "%s", name);
    xSemaphoreTake(lock, portMAX_DELAY);
    snprintf(view.connected, sizeof(view.connected), "%s", name);
    ++view.revision;
    xSemaphoreGive(lock);
}

static void disconnect_station(void)
{
    wifi_ap_record_t ap;
    bool associated = esp_wifi_sta_get_ap_info(&ap) == ESP_OK;
    xEventGroupClearBits(events, DISCONNECTED | GOT_IP);
    atomic_fetch_add(&generation, 1); // Invalidate the old voice route before changing station configuration.
    if (associated || joining) {
        atomic_store(&intentional_leave, true);
        if (esp_wifi_disconnect() == ESP_OK)
            xEventGroupWaitBits(events, DISCONNECTED, pdTRUE, pdFALSE, pdMS_TO_TICKS(1000));
        atomic_store(&intentional_leave, false);
    }
    joining = false;
    publish_connection("");
}

// Driver events wake the worker. The station association and live IP interface establish
// which network is usable. A disconnect racing this check invalidates its generation.
static bool verify_station(const net_ap_t *expected, wifi_ap_record_t *rec)
{
    unsigned at = sammy_wifi_generation();
    esp_netif_ip_info_t ip;
    if (!atomic_load(&address_announced) || !esp_netif_is_netif_up(station) ||
        esp_netif_get_ip_info(station, &ip) != ESP_OK || !ip.ip.addr ||
        esp_wifi_sta_get_ap_info(rec) != ESP_OK ||
        strcmp((const char *)rec->ssid, expected->name) || security(rec->authmode) != expected->security)
        return false;
    atomic_store(&verified_generation, at);
    return sammy_wifi_online();
}

static const char *join(const profile_t *p, const radio_hint_t *radio)
{
    disconnect_station();
    wifi_config_t cfg = {.sta = {.scan_method = radio ? WIFI_FAST_SCAN : WIFI_ALL_CHANNEL_SCAN,
                                  .sort_method = WIFI_CONNECT_AP_BY_SIGNAL,
                                  .sae_pwe_h2e = WPA3_SAE_PWE_BOTH}};
    if (radio) {
        cfg.sta.channel = radio->channel;
        cfg.sta.bssid_set = true;
        memcpy(cfg.sta.bssid, radio->bssid, sizeof(radio->bssid));
    }
    cfg.sta.threshold.authmode = p->ap.security == NET_OPEN ? WIFI_AUTH_OPEN : WIFI_AUTH_WPA2_PSK;
    memcpy(cfg.sta.ssid, p->ap.name, strlen(p->ap.name));
    memcpy(cfg.sta.password, p->password, strlen(p->password));
    atomic_store(&address_announced, false);
    bool configured = esp_wifi_set_config(WIFI_IF_STA, &cfg) == ESP_OK;
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    xEventGroupClearBits(events, DISCONNECTED | GOT_IP);
    if (!configured || esp_wifi_connect() != ESP_OK) return "Could not connect. Try again.";
    joining = true;
    bool awaiting_ip = false;
    int64_t deadline = now_ms() + (radio ? REJOIN_MS : JOIN_MS);
    while (now_ms() < deadline) {
        EventBits_t bits = xEventGroupWaitBits(events, GOT_IP | DISCONNECTED, pdTRUE, pdFALSE, pdMS_TO_TICKS(250));
        wifi_ap_record_t rec;
        if (verify_station(&p->ap, &rec)) {
            joining = false;
            last_connected = p->ap;
            memcpy(last_radio.bssid, rec.bssid, sizeof(last_radio.bssid));
            last_radio.channel = rec.primary;
            passive_next = true;
            wifi_ps_type_t power_save;
            int ps = esp_wifi_get_ps(&power_save) == ESP_OK ? (int)power_save : -1;
            ESP_LOGI("sammy_wifi", "radio joined rssi=%d channel=%u ps=%d directed=%d",
                     (int)rec.rssi, (unsigned)rec.primary, ps, radio != NULL);
            publish_connection(p->ap.name);
            return NULL;
        }
        // A joined station can still be waiting on DHCP when the short
        // radio retry expires. Keep the association for a bounded IP wait.
        if (!awaiting_ip && esp_wifi_sta_get_ap_info(&rec) == ESP_OK &&
            strcmp((const char *)rec.ssid, p->ap.name) == 0 && security(rec.authmode) == p->ap.security) {
            awaiting_ip = true;
            deadline = now_ms() + DHCP_MS;
        }
        if (bits & DISCONNECTED) {
            int reason = atomic_load(&disconnect_reason);
            // Either local-leave code may arrive after esp_wifi_connect() starts a new attempt.
            if (reason == WIFI_REASON_ASSOC_LEAVE || reason == WIFI_REASON_STA_LEAVING) continue;
            joining = false;
            if (reason == WIFI_REASON_AUTH_FAIL || reason == WIFI_REASON_HANDSHAKE_TIMEOUT ||
                reason == WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT) return "Check the password and retry.";
            return "Could not join. Check network or password.";
        }
    }
    disconnect_station();
    return "Timed out. Check network or password.";
}

static const char *join_network(const profile_t *p, bool prefer_last)
{
    if (prefer_last && last_radio.channel && same_ap(&p->ap, &last_connected) && !join(p, &last_radio))
        return NULL;
    return join(p, NULL);
}

static void handle(const command_t *cmd)
{
    if (cmd->action == SCAN) { scan(false); atomic_store(&scan_pending, false); return; }
    const profile_t *p = &cmd->profile;
    int idx = saved_index(&p->ap);
    const char *msg = NULL;
    bool success = false;
    next_candidate = candidates;
    try_last = retry_if_missing = false;
    if (cmd->action == FORGET) {
        if (!save_change(p, true)) msg = "Could not forget. Try again.";
        else {
            if (!strcmp(current, p->ap.name)) disconnect_station();
            success = true;
            msg = "Network forgotten";
        }
    } else if (cmd->action == SAVED && idx < 0) {
        msg = "Network is no longer saved.";
    } else if (cmd->action == JOIN && idx < 0 && profiles.count == WIFI_SAVED_MAX) {
        msg = "Saved list full. Forget a network first.";
    } else {
        if (cmd->action == SAVED) p = &profiles.items[idx];
        wifi_ap_record_t rec;
        bool unchanged = idx >= 0 && !strcmp(p->password, profiles.items[idx].password);
        if (!(unchanged && sammy_wifi_online() && verify_station(&p->ap, &rec)))
            msg = join_network(p, unchanged);
        if (!msg && !sammy_wifi_online()) msg = "Connection lost. Try again.";
        if (!msg) {
            success = save_change(p, false);
            msg = success ? "Connected" : "Connected, but could not save.";
        }
    }
    next_scan_ms = 0;
    xSemaphoreTake(lock, portMAX_DELAY);
    net_result_t *result = &results[cmd->ticket % 8];
    result->ticket = cmd->ticket;
    result->success = success;
    snprintf(result->message, sizeof(result->message), "%s", msg);
    ++view.revision;
    xSemaphoreGive(lock);
}

static void worker(void *ctx)
{
    (void)ctx;
    command_t cmd;
    for (;;) {
        wifi_phone_poll();
        if (xQueueReceive(commands, &cmd, pdMS_TO_TICKS(180))) {
            handle(&cmd);
            mbedtls_platform_zeroize(&cmd, sizeof(cmd));
        } else if (!sammy_wifi_online() && !wifi_phone_setup_active()) {
            if (current[0]) {
                wifi_ap_record_t rec;
                if (verify_station(&last_connected, &rec)) continue;
                publish_connection("");
                try_last = true;
                next_candidate = candidates;
                next_scan_ms = 0;
            }
            if (try_last) {
                try_last = false;
                int idx = saved_index(&last_connected);
                if (idx >= 0) join_network(&profiles.items[idx], true);
            } else if (next_candidate < candidates) {
                int idx = order[next_candidate++];
                if (join(&profiles.items[idx], &scanned_radio[idx]))
                    join(&profiles.items[idx], NULL);
            } else if (profiles.count && now_ms() >= next_scan_ms) {
                if (retry_if_missing) {
                    // Even if all beacons are absent, allow one directed attempt per scan interval.
                    retry_if_missing = false;
                    try_last = true;
                } else scan(true);
            }
        }
    }
}

bool sammy_wifi_start(void)
{
    lock = xSemaphoreCreateMutex();
    commands = xQueueCreate(3, sizeof(command_t));
    events = xEventGroupCreate();
    if (!lock || !commands || !events || nvs_flash_init() != ESP_OK || esp_netif_init() != ESP_OK ||
        esp_event_loop_create_default() != ESP_OK) return false;
    station = esp_netif_create_default_wifi_sta();
    if (!station) return false;
    store_ready = nvs_open("sammy_wifi", NVS_READWRITE, &store) == ESP_OK;
    size_t size = sizeof(profiles);
    if (!store_ready || nvs_get_blob(store, "profiles_v1", &profiles, &size) != ESP_OK ||
        size != sizeof(profiles) || profiles.count > WIFI_SAVED_MAX) profiles.count = 0;
    for (unsigned i = 0; i < profiles.count; ++i)
        if (!valid(&profiles.items[i])) { profiles.count = 0; break; }
    try_last = profiles.count == 1;
    if (try_last) last_connected = profiles.items[0].ap;
    view.saved_count = profiles.count;
    for (unsigned i = 0; i < profiles.count; ++i) view.saved[i] = profiles.items[i].ap;
    wifi_init_config_t wifi = WIFI_INIT_CONFIG_DEFAULT();
    wifi.nvs_enable = false;
    if (esp_wifi_init(&wifi) != ESP_OK || esp_wifi_set_storage(WIFI_STORAGE_RAM) != ESP_OK ||
        esp_event_handler_register(WIFI_EVENT, WIFI_EVENT_STA_DISCONNECTED, event, NULL) != ESP_OK ||
        esp_event_handler_register(IP_EVENT, ESP_EVENT_ANY_ID, event, NULL) != ESP_OK ||
        esp_wifi_set_mode(WIFI_MODE_STA) != ESP_OK || esp_wifi_start() != ESP_OK ||
        esp_wifi_set_ps(WIFI_PS_NONE) != ESP_OK) return false;
    view.available = true;
    if (xTaskCreate(worker, "saved_wifi", 7168, NULL, 3, NULL) != pdPASS) view.available = false;
    return view.available;
}

// Called from the display task. Keep the station associated for scheduled alerts.
void sammy_wifi_standby(bool standby)
{
    static bool saving;
    static int64_t retry_at;
    if (!view.available || saving == standby || esp_timer_get_time() < retry_at) return;
    esp_err_t result = esp_wifi_set_ps(standby ? WIFI_PS_MIN_MODEM : WIFI_PS_NONE);
    if (result == ESP_OK) {
        saving = standby;
        retry_at = 0;
    } else {
        ESP_LOGW("wifi", "Could not change modem sleep (%s)", esp_err_to_name(result));
        retry_at = esp_timer_get_time() + 1000000;
    }
}

void sammy_wifi_view(net_view_t *out)
{
    if (!lock) { memset(out, 0, sizeof(*out)); return; }
    xSemaphoreTake(lock, portMAX_DELAY);
    *out = view;
    if (!sammy_wifi_online()) out->connected[0] = 0;
    xSemaphoreGive(lock);
}

// USB only needs counts. A full net_view_t in the command handler also
// occupies its stack during unrelated commands such as codec wake.
void sammy_wifi_usb_status(char *out, size_t size)
{
    const char *state = "UNAVAILABLE";
    int nearby = 0, saved = 0;
    if (lock) {
        xSemaphoreTake(lock, portMAX_DELAY);
        if (view.available) {
            state = view.scanning ? "SCANNING" :
                    view.connected[0] && sammy_wifi_online() ? "ONLINE" : "OFFLINE";
        }
        nearby = view.nearby_count;
        saved = view.saved_count;
        xSemaphoreGive(lock);
    }
    snprintf(out, size, "%s %d %d", state, nearby, saved);
}

static unsigned submit(action_t action, const net_ap_t *ap, const char *password)
{
    if (!view.available) return 0;
    command_t cmd = {.action = action, .ticket = action == SCAN ? 1 : atomic_fetch_add(&sequence, 1) + 1};
    if (ap) cmd.profile.ap = *ap;
    if (password && strlen(password) < sizeof(cmd.profile.password)) strcpy(cmd.profile.password, password);
    else if (password) return 0;
    bool accepted = (action != JOIN || valid(&cmd.profile)) && xQueueSend(commands, &cmd, 0) == pdTRUE;
    unsigned ticket = cmd.ticket;
    mbedtls_platform_zeroize(&cmd, sizeof(cmd));
    return accepted ? ticket : 0;
}

bool sammy_wifi_result(unsigned ticket, net_result_t *out)
{
    if (!lock || !ticket) return false;
    xSemaphoreTake(lock, portMAX_DELAY);
    *out = results[ticket % 8];
    xSemaphoreGive(lock);
    return out->ticket == ticket;
}

// A cable operator can exercise the same loss/rejoin path as a dropped access
// point. The worker owns reconnection and the saved network record.
bool sammy_wifi_reconnect(void)
{
    return sammy_wifi_online() && !wifi_phone_setup_active() && esp_wifi_disconnect() == ESP_OK;
}

void sammy_wifi_scan(void)
{
    if (!atomic_exchange(&scan_pending, true) && !submit(SCAN, NULL, NULL)) atomic_store(&scan_pending, false);
}
unsigned sammy_wifi_join(const net_ap_t *ap, const char *pass) { return submit(JOIN, ap, pass); }
unsigned sammy_wifi_use_saved(const net_ap_t *ap) { return submit(SAVED, ap, NULL); }
unsigned sammy_wifi_forget(const net_ap_t *ap) { return submit(FORGET, ap, NULL); }
