#include "sammy_origin.h"
#include "voice_usb.h"
#include "family_pair.h"
#include "muse_voice.h"

#include <stdio.h>
#include <string.h>

#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "esp_log.h"
#include "esp_app_desc.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "mbedtls/platform_util.h"
#include "voice_link.h"
#include "sammy_wifi.h"
#include "sammy_power.h"

enum {
    COMMAND_CAPACITY = 64 + 2 * (VOICE_LINK_MAX_URL + VOICE_LINK_MAX_TOKEN +
                                 VOICE_LINK_MAX_SSID + VOICE_LINK_MAX_PASSWORD),
    NONCE_SIZE = 16,
};

static bool (*open_family_pair)(void);
static const char protocol[] = "WAVESHARE_VOICE_V1";
static const char hex_digits[] = "0123456789abcdef";

static int hex_value(char character)
{
    const char *digit = strchr(hex_digits, character);
    return digit ? (int)(digit - hex_digits) : -1;
}

// Decode each field in place so no second copy of the secrets is needed.
static bool decode_field(char *encoded, size_t max_bytes)
{
    if (!encoded) {
        return false;
    }
    const size_t length = strlen(encoded);
    if (length == 0 || length % 2 != 0 || length / 2 > max_bytes) {
        return false;
    }
    for (size_t i = 0; i < length; i += 2) {
        const int high = hex_value(encoded[i]);
        const int low = hex_value(encoded[i + 1]);
        if (high < 0 || low < 0 || (high == 0 && low == 0)) {
            return false;
        }
        encoded[i / 2] = (char)(16 * high + low);
    }
    encoded[length / 2] = '\0';
    return true;
}

static const char *set_options(char **save, bool voice_only)
{
    char *url = strtok_r(NULL, " ", save);
    char *token = strtok_r(NULL, " ", save);
    char *ssid = strtok_r(NULL, " ", save);
    char *password = strtok_r(NULL, " ", save);
    if (strtok_r(NULL, " ", save) || !decode_field(url, VOICE_LINK_MAX_URL) ||
        !decode_field(token, VOICE_LINK_MAX_TOKEN) || (voice_only ? (ssid || password) :
        (!decode_field(ssid, VOICE_LINK_MAX_SSID) || !decode_field(password, VOICE_LINK_MAX_PASSWORD)))) {
        return "INVALID";
    }
    switch (voice_link_configure(url, token, ssid, password)) {
    case VOICE_LINK_SETTINGS_OK: return "OK";
    case VOICE_LINK_SETTINGS_INVALID: return "INVALID";
    default: return "ERROR";
    }
}

static void handle_command(char *line)
{
    char *save;
    const char *prefix = strtok_r(line, " ", &save);
    const char *nonce = strtok_r(NULL, " ", &save);
    const char *action = strtok_r(NULL, " ", &save);
    if (!prefix || strcmp(prefix, protocol) != 0 || !nonce || strlen(nonce) != NONCE_SIZE ||
        strspn(nonce, hex_digits) != NONCE_SIZE || !action) {
        return;
    }
    char counts[512];
    const char *status = "INVALID";
    if (strcmp(action, "set") == 0 || strcmp(action, "bind") == 0) {
        status = set_options(&save, strcmp(action, "bind") == 0);
    } else if (strtok_r(NULL, " ", &save) == NULL) {
        if (strcmp(action, "origin") == 0) {
            status = SAMMY_APP_ORIGIN;
        } else if (strcmp(action, "power-status") == 0) {
            sammy_power_status(counts, sizeof(counts));
            if (strcmp(counts, "BUSY") != 0) {
                size_t used = strlen(counts);
                voice_link_startup_status(counts + used, sizeof(counts) - used);
                used = strlen(counts);
                snprintf(counts + used, sizeof(counts) - used, " usb_stack_min_bytes=%u",
                         (unsigned)uxTaskGetStackHighWaterMark(NULL));
            }
            status = counts;
        } else if (strcmp(action, "family-pair") == 0) {
            status = open_family_pair() ? "OPEN" : "BUSY";
        } else if (strcmp(action, "family-pair-status") == 0) {
            family_pair_usb_status(counts, sizeof(counts));
            status = counts;
        } else if (strcmp(action, "end-call") == 0) {
            status = muse_end_call() ? "ENDED" : "NO_CALL";
        } else if (strcmp(action, "call-check") == 0 || strcmp(action, "call-check-pcm") == 0) {
            status = sammy_wake_for_audio() && muse_start_check(strcmp(action, "call-check-pcm") == 0) ? "STARTED" : "BUSY_OR_OFFLINE";
        } else if (strcmp(action, "start-call") == 0) {
            status = sammy_wake_for_audio() && muse_start_call(false) ? "STARTED" : "BUSY_OR_OFFLINE";
        } else if (strcmp(action, "chime-check") == 0) {
            status = sammy_wake_for_audio() && muse_connect_check() ? "STARTED" : "BUSY_OR_UNAVAILABLE";
        } else if (strcmp(action, "local-check") == 0) {
            status = sammy_wake_for_audio() && muse_local_check() ? "STARTED" : "BUSY_OR_UNAVAILABLE";
        } else if (strcmp(action, "firmware-info") == 0) {
            const esp_app_desc_t *app = esp_app_get_description();
            char sha[65];
            esp_app_get_elf_sha256(sha,sizeof(sha));
            snprintf(counts,sizeof(counts),"version=%s idf=%s elf_sha256=%s",app->version,app->idf_ver,sha);
            status = counts;
        } else if (strcmp(action, "call-stats") == 0) {
            muse_call_stats(counts, sizeof(counts));
            status = counts;
        } else if (strcmp(action, "audio-check") == 0) {
            status = muse_audio_ready() ? "READY" : "FAILED";
        } else if (strcmp(action, "transport") == 0) {
            status = "MUSE";
        } else if (strcmp(action, "clear") == 0) {
            status = voice_link_clear() ? "OK" : "ERROR";
        } else if (strcmp(action, "reconnect") == 0) {
            status = sammy_wifi_reconnect() ? "OK" : "UNAVAILABLE";
        } else if (strcmp(action, "scan") == 0) {
            sammy_wifi_scan();
            status = "OK";
        } else if (strcmp(action, "net") == 0) {
            sammy_wifi_usb_status(counts, sizeof(counts));
            status = counts;
        } else if (strcmp(action, "status") == 0) {
            status = !voice_link_epoch() ? "LOCAL" : voice_link_needs_pairing() ? "PAIR_AGAIN" :
                     muse_view().connected ? "READY" : "CONNECTING";
        }
    }

    char reply[576];
    const int length = snprintf(reply, sizeof(reply), "\r\n%s %s %s\r\n", protocol, nonce, status);
    if (length > 0 && (size_t)length < sizeof(reply)) {
        usb_serial_jtag_write_bytes(reply, length, pdMS_TO_TICKS(200));
    }
}

static void provision_task(void *context)
{
    (void)context;
    char line[COMMAND_CAPACITY];
    uint8_t received[128];
    size_t used = 0;
    bool discard = false;
    for (;;) {
        const int length = usb_serial_jtag_read_bytes(received, sizeof(received), pdMS_TO_TICKS(1000));
        if (length <= 0 && (used || discard)) {
            // Expire incomplete commands after an idle interval.
            mbedtls_platform_zeroize(line, sizeof(line));
            used = 0;
            discard = false;
        }
        for (int i = 0; i < length; ++i) {
            const uint8_t byte = received[i];
            if (byte == '\n') {
                if (!discard && used) {
                    line[used] = '\0';
                    handle_command(line);
                }
                mbedtls_platform_zeroize(line, sizeof(line));
                used = 0;
                discard = false;
            } else if (byte != '\r' && !discard) {
                if (byte < 0x20 || byte > 0x7e || used == sizeof(line) - 1) {
                    mbedtls_platform_zeroize(line, sizeof(line));
                    discard = true;
                } else {
                    line[used++] = (char)byte;
                }
            }
        }
        mbedtls_platform_zeroize(received, sizeof(received));
    }
}

bool voice_usb_start(bool (*open_pair)(void))
{
    open_family_pair = open_pair;
    usb_serial_jtag_driver_config_t port = { .rx_buffer_size = 1024, .tx_buffer_size = 1024 };
    if (usb_serial_jtag_driver_install(&port) != ESP_OK) {
        return false;
    }
    usb_serial_jtag_vfs_use_driver();
    // USB audio checks can restore both codecs and the display on this task.
    if (xTaskCreate(provision_task, "voice_usb", 8192, NULL, 3, NULL) != pdPASS) {
        usb_serial_jtag_vfs_use_nonblocking();
        usb_serial_jtag_driver_uninstall();
        return false;
    }
    return true;
}
