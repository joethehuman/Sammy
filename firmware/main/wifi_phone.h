#pragma once
#include <stdbool.h>

typedef struct {
    char qr[88];
    char status[64];
    bool running, failed;
} wifi_phone_view_t;

void wifi_phone_request(bool enabled);
bool wifi_phone_setup_active(void);
void wifi_phone_view(wifi_phone_view_t *out);
void wifi_phone_poll(void); // Radio worker owns the AP lifecycle.
