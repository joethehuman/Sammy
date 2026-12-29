#include "wifi_phone.h"
#include "sammy_wifi.h"
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "lwip/sockets.h"
#include "mbedtls/platform_util.h"

static atomic_bool wanted;
static atomic_uint ticket;
static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
static wifi_phone_view_t view;
static httpd_handle_t server;
static esp_netif_t *ap;
static int64_t expires;
static char form_path[40];
static uint32_t ap_ip;

bool wifi_phone_setup_active(void) { return atomic_load(&wanted); }

void wifi_phone_request(bool enabled) { atomic_store(&wanted, enabled); }
void wifi_phone_view(wifi_phone_view_t *out)
{
    portENTER_CRITICAL(&mux);
    *out = view;
    portEXIT_CRITICAL(&mux);
}

static void status(const char *message, bool failed)
{
    if (failed) ESP_LOGW("wifi_phone", "%s", message);
    portENTER_CRITICAL(&mux);
    view.failed = failed;
    strlcpy(view.status, failed ? "" : message, sizeof(view.status));
    portEXIT_CRITICAL(&mux);
}

static esp_err_t local_client(httpd_handle_t srv, int fd)
{
    (void)srv;
    struct sockaddr_storage local;
    socklen_t length = sizeof(local);
    if (!atomic_load(&wanted) || getsockname(fd, (struct sockaddr *)&local, &length)) return ESP_FAIL;
    if (local.ss_family == AF_INET)
        return ((struct sockaddr_in *)&local)->sin_addr.s_addr == ap_ip ? ESP_OK : ESP_FAIL;
#if CONFIG_LWIP_IPV6
    if (local.ss_family == AF_INET6) {
        struct in6_addr *a = &((struct sockaddr_in6 *)&local)->sin6_addr;
        if (IN6_IS_ADDR_V4MAPPED(a) && !memcmp(&a->s6_addr[12], &ap_ip, 4)) return ESP_OK;
    }
#endif
    return ESP_FAIL;
}

static int digit(char c)
{
    if (c >= '0' && c <= '9') return c-'0';
    if (c >= 'a' && c <= 'f') return c-'a'+10;
    if (c >= 'A' && c <= 'F') return c-'A'+10;
    return -1;
}

static bool decode(char *dst, size_t capacity, const char *src)
{
    size_t n = 0;
    while (*src) {
        char c = *src++;
        if (c == '%') {
            if (!src[0] || !src[1] || digit(src[0]) < 0 || digit(src[1]) < 0) return false;
            c = digit(src[0])*16 + digit(src[1]);
            src += 2;
        } else if (c == '+') c = ' ';
        if (!c || n+1 >= capacity) return false;
        dst[n++] = c;
    }
    dst[n] = 0;
    return true;
}

static esp_err_t form(httpd_req_t *r)
{
    if (!atomic_load(&wanted)) return ESP_FAIL;
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    httpd_resp_set_hdr(r, "Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    httpd_resp_set_type(r, "text/html; charset=utf-8");
    net_view_t nets;
    sammy_wifi_view(&nets);
    char intro[640];
    snprintf(intro, sizeof(intro), "<meta name=viewport content='width=device-width,initial-scale=1'><title>Sammy Wi-Fi</title>"
        "<style>body{background:#091620;color:#e3eee9;font:18px system-ui;max-width:25em;margin:12vh auto;padding:1em}"
        "select,input,button{font:inherit;padding:.6em;width:100%%;box-sizing:border-box;margin:.4em 0 1em}button{background:#95e6d2}</style>"
        "<h1>Sammy Wi-Fi</h1><form method=post action='%s'><label>Network<select name=ap required>", form_path);
    if (httpd_resp_sendstr_chunk(r, intro) != ESP_OK) return ESP_FAIL;
    for (int i = 0; i < nets.nearby_count; ++i) {
        const net_ap_t *net = &nets.nearby[i];
        if (net->security == NET_UNSUPPORTED) continue;
        char escaped[200] = "", hex[65] = "", option[310];
        for (size_t j = 0; net->name[j]; ++j) {
            unsigned char c = net->name[j];
            snprintf(hex+2*j, 3, "%02x", c);
            const char literal[] = {(char)c, 0};
            strlcat(escaped, c == '<' ? "&lt;" : c == '>' ? "&gt;" : c == '&' ? "&amp;" : literal, sizeof(escaped));
        }
        snprintf(option, sizeof(option), "<option value='%d%s'>%s</option>", net->security, hex, escaped);
        if (httpd_resp_sendstr_chunk(r, option) != ESP_OK) return ESP_FAIL;
    }
    httpd_resp_sendstr_chunk(r, "</select></label><label>Password<input type=password name=p maxlength=63 autocomplete=off></label>"
        "<button>Join network</button></form><p>For an open network, leave the password blank.</p>");
    return httpd_resp_sendstr_chunk(r, NULL);
}

static esp_err_t submit(httpd_req_t *r)
{
    if (!atomic_load(&wanted) || strcmp(r->uri, form_path)) return ESP_FAIL;
    char body[300] = "", encoded[194], key[67], password[64] = "";
    bool ok = r->content_len > 0 && r->content_len < sizeof(body) && !atomic_load(&ticket);
    size_t n = 0;
    while (ok && n < r->content_len) {
        int got = httpd_req_recv(r, body+n, r->content_len-n);
        if (got <= 0) ok = false;
        else n += got;
    }
    net_ap_t net = {0};
    if (ok) ok = httpd_query_key_value(body, "ap", key, sizeof(key)) == ESP_OK &&
                 httpd_query_key_value(body, "p", encoded, sizeof(encoded)) == ESP_OK &&
                 decode(password, sizeof(password), encoded);
    if (ok) {
        size_t len = strlen(key);
        ok = len >= 3 && len <= 65 && len%2 && (key[0] == '0' || key[0] == '1');
        net.security = key[0] == '0' ? NET_OPEN : NET_PERSONAL;
        for (size_t i = 1; ok && i < len; i += 2) {
            int a = digit(key[i]), b = digit(key[i+1]);
            ok = a >= 0 && b >= 0 && (a || b);
            if (ok) net.name[i/2] = (char)(16*a+b);
        }
    }
    unsigned t = ok ? sammy_wifi_join(&net, password) : 0;
    if (t) {
        atomic_store(&ticket, t);
        status("Joining network...", false);
    }
    mbedtls_platform_zeroize(password, sizeof(password));
    mbedtls_platform_zeroize(encoded, sizeof(encoded));
    mbedtls_platform_zeroize(body, sizeof(body));
    httpd_resp_set_type(r, "text/plain; charset=utf-8");
    httpd_resp_set_hdr(r, "Cache-Control", "no-store");
    return httpd_resp_sendstr(r, t ? "Check Sammy for the result. If needed, go back and retry." :
                                     "Check your password or wait for the current attempt, then go back and retry.");
}

static bool start(void)
{
    uint32_t r[6];
    esp_fill_random(r, sizeof(r));
    snprintf(form_path, sizeof(form_path), "/%08lx%08lx%08lx", (unsigned long)r[3], (unsigned long)r[4], (unsigned long)r[5]);
    wifi_config_t cfg = {.ap = {.max_connection=1, .authmode=WIFI_AUTH_WPA2_PSK}};
    snprintf((char *)cfg.ap.ssid, sizeof(cfg.ap.ssid), "Sammy-%04x", (unsigned)(r[0]&0xffff));
    snprintf((char *)cfg.ap.password, sizeof(cfg.ap.password), "%08lx%08lx", (unsigned long)r[1], (unsigned long)r[2]);
    char qr[sizeof(view.qr)];
    snprintf(qr, sizeof(qr), "WIFI:T:WPA;S:%.16s;P:%.16s;;", cfg.ap.ssid, cfg.ap.password);
    ap = esp_netif_create_default_wifi_ap();
    if (!ap) return false;
    // Keep STA enabled while the phone uses the temporary AP.
    bool ok = esp_wifi_set_mode(WIFI_MODE_APSTA) == ESP_OK && esp_wifi_set_config(WIFI_IF_AP, &cfg) == ESP_OK;
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    esp_netif_ip_info_t info;
    if (!ok || esp_netif_get_ip_info(ap, &info) != ESP_OK) return false;
    ap_ip = info.ip.addr;
    static char url[] = "http://192.168.4.1/";
    esp_netif_dhcps_stop(ap);
    esp_netif_dhcps_option(ap, ESP_NETIF_OP_SET, ESP_NETIF_CAPTIVEPORTAL_URI, url, strlen(url));
    esp_netif_dhcps_start(ap);
    httpd_config_t config = HTTPD_DEFAULT_CONFIG();
    config.open_fn = local_client;
    config.stack_size = 7168;
    config.recv_wait_timeout = 3;
    config.send_wait_timeout = 3;
    config.lru_purge_enable = true;
    config.uri_match_fn = httpd_uri_match_wildcard;
    httpd_uri_t get = {.uri="/*", .method=HTTP_GET, .handler=form};
    httpd_uri_t post = {.uri=form_path, .method=HTTP_POST, .handler=submit};
    if (httpd_start(&server, &config) != ESP_OK || httpd_register_uri_handler(server, &get) != ESP_OK ||
        httpd_register_uri_handler(server, &post) != ESP_OK) return false;
    expires = esp_timer_get_time() + 180000000;
    portENTER_CRITICAL(&mux);
    strlcpy(view.qr, qr, sizeof(view.qr));
    strlcpy(view.status, "Then open 192.168.4.1", sizeof(view.status));
    view.running = true;
    view.failed = false;
    portEXIT_CRITICAL(&mux);
    return true;
}

static void stop(void)
{
    atomic_store(&wanted, false);
    if (server) { httpd_stop(server); server = NULL; }
    esp_wifi_set_mode(WIFI_MODE_STA);
    if (ap) { esp_netif_destroy_default_wifi(ap); ap = NULL; }
    atomic_store(&ticket, 0);
    portENTER_CRITICAL(&mux);
    memset(view.qr, 0, sizeof(view.qr));
    view.running = false;
    portEXIT_CRITICAL(&mux);
}

void wifi_phone_poll(void)
{
    if (!atomic_load(&wanted)) {
        if (ap) stop();
        return;
    }
    if (!ap) {
        if (!start()) { status("Phone setup unavailable", true); stop(); }
        return;
    }
    unsigned t = atomic_load(&ticket);
    if (t) {
        net_result_t result;
        if (sammy_wifi_result(t, &result)) {
            status(result.message, !result.success);
            atomic_store(&ticket, 0);
            if (result.success) { stop(); return; }
        }
    }
    if (esp_timer_get_time() >= expires) { status("Setup expired. Open again.", true); stop(); }
}
