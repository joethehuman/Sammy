#pragma once

#include "muse_socket_tx.h"

typedef struct {
    uint8_t header[4], payload[MUSE_WS_PAYLOAD_MAX+1];
    size_t header_used, size, used;
} muse_ws_rx_t;

typedef enum { MUSE_RX_PART, MUSE_RX_FRAME, MUSE_RX_BAD } muse_rx_result_t;

// Incremental RFC 6455 server frames. Our paired gateway sends FIN text/binary
// or control frames, never masks, extensions or continuation frames. Preserve
// partially received headers/payloads without waiting on more TLS input.
static inline muse_rx_result_t muse_ws_feed(muse_ws_rx_t *rx, const uint8_t *src, size_t n, size_t *used)
{
    *used = 0;
    while (rx->header_used < 2 && *used < n) rx->header[rx->header_used++] = src[(*used)++];
    if (rx->header_used < 2) return MUSE_RX_PART;
    unsigned op = rx->header[0] & 15, length = rx->header[1] & 127;
    if ((rx->header[0] & 0xf0) != 0x80 || (rx->header[1] & 0x80) ||
        (op != 1 && op != 2 && op != 8 && op != 9 && op != 10) ||
        length == 127 || (op >= 8 && length > 125)) return MUSE_RX_BAD;
    if (length == 126) {
        while (rx->header_used < 4 && *used < n) rx->header[rx->header_used++] = src[(*used)++];
        if (rx->header_used < 4) return MUSE_RX_PART;
        length = (unsigned)rx->header[2] * 256 + rx->header[3];
        if (length < 126 || length > MUSE_WS_PAYLOAD_MAX) return MUSE_RX_BAD;
    }
    rx->size = length;
    size_t copy = length - rx->used;
    if (copy > n - *used) copy = n - *used;
    memcpy(rx->payload + rx->used,src+*used,copy);
    rx->used += copy;
    *used += copy;
    return rx->used == length ? MUSE_RX_FRAME : MUSE_RX_PART;
}
