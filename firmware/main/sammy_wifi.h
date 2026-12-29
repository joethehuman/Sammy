#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { WIFI_SAVED_MAX = 12, WIFI_NEARBY_MAX = 32, WIFI_NAME_BYTES = 33 };
typedef enum { NET_OPEN, NET_PERSONAL, NET_UNSUPPORTED } net_security_t;
typedef struct {
    char name[WIFI_NAME_BYTES];
    net_security_t security;
} net_ap_t;

typedef struct {
    unsigned revision;
    bool available, scanning;
    char connected[WIFI_NAME_BYTES];
    bool scan_failed;
    int nearby_count, saved_count;
    net_ap_t nearby[WIFI_NEARBY_MAX], saved[WIFI_SAVED_MAX];
} net_view_t;

bool sammy_wifi_start(void);
void sammy_wifi_standby(bool standby);
void sammy_wifi_view(net_view_t *view);
void sammy_wifi_usb_status(char *out, size_t size);
void sammy_wifi_scan(void);
bool sammy_wifi_reconnect(void);
// Nonzero ticket identifies completion in the public view. Passwords never enter the view.
unsigned sammy_wifi_join(const net_ap_t *ap, const char *password);
unsigned sammy_wifi_use_saved(const net_ap_t *ap);
unsigned sammy_wifi_forget(const net_ap_t *ap);
typedef struct {
    unsigned ticket;
    bool success;
    char message[64];
} net_result_t;
bool sammy_wifi_result(unsigned ticket, net_result_t *out);
bool sammy_wifi_online(void);
int sammy_wifi_last_loss(void);
unsigned sammy_wifi_generation(void);
