#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

enum { MUSE_WS_PAYLOAD_MAX = 2048, MUSE_WS_STALL_MS = 4500, MUSE_MEDIA_STALL_MS = 15000 };
typedef struct {
    uint8_t data[MUSE_WS_PAYLOAD_MAX + 8];
    size_t size, offset;
    uint32_t started;
} muse_ws_frame_t;

// One RFC 6455 client frame per TLS write. Preserve its mask and remaining
// bytes across backpressure. Only the network task owns this frame.
static inline bool muse_ws_frame_begin(muse_ws_frame_t *frame, uint8_t op, const uint8_t *src,
                                       size_t n, const uint8_t mask[4], uint32_t now)
{
    if (frame->size || n > MUSE_WS_PAYLOAD_MAX || (op >= 8 && n > 125)) return false;
    size_t header = n <= 125 ? 2 : 4;
    frame->data[0] = 0x80 | op;
    frame->data[1] = 0x80 | (n <= 125 ? n : 126);
    if (n > 125) {
        frame->data[2] = n >> 8;
        frame->data[3] = n;
    }
    memcpy(frame->data + header, mask, 4);
    for (size_t i = 0; i < n; i++) frame->data[header + 4 + i] = src[i] ^ mask[i % 4];
    frame->size = header + 4 + n;
    frame->offset = 0;
    frame->started = now;
    return true;
}

typedef enum { MUSE_TX_WAIT, MUSE_TX_SENT, MUSE_TX_FAILED } muse_tx_outcome_t;

static inline muse_tx_outcome_t muse_ws_advance(muse_ws_frame_t *frame, int written, bool want)
{
    if (!frame->size) return MUSE_TX_FAILED;
    if (!written || want) return MUSE_TX_WAIT;
    if (written < 0 || (size_t)written > frame->size-frame->offset) return MUSE_TX_FAILED;
    frame->offset += written;
    return frame->offset == frame->size ? MUSE_TX_SENT : MUSE_TX_WAIT;
}

static inline bool muse_ws_expired(const muse_ws_frame_t *frame, uint32_t now, bool active_media)
{
    return frame->size && now - frame->started >= (active_media ? MUSE_MEDIA_STALL_MS : MUSE_WS_STALL_MS);
}
