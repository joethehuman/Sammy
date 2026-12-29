#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum {
    MUSE_PLAYOUT_START = 16*960, MUSE_PLAYOUT_RESTART = 16*1280,
    MUSE_LIVE_PLAYOUT_START = 16*240, MUSE_LIVE_PLAYOUT_FOLLOWUP = 16*400,
    MUSE_LIVE_PLAYOUT_RESTART = 16*480
};
typedef struct {
    bool playing, starved;
    uint32_t empty_at;
} muse_playout_t;

static inline size_t muse_live_playout_start(bool already_spoke)
{
    // Keep the first reply quick and leave more room for short delivery gaps
    // once speech has started on the call.
    return already_spoke ? MUSE_LIVE_PLAYOUT_FOLLOWUP : MUSE_LIVE_PLAYOUT_START;
}

// V3 starts modestly, recovers quickly from an isolated stall, and keeps
// more reserve for later phrases once this call has actually underrun.
static inline size_t muse_live_v3_start(bool already_spoke, unsigned underruns)
{
    return 16 * (underruns ? 560 : already_spoke ? 400 : 320);
}

static inline size_t muse_live_v3_restart(unsigned underruns)
{
    return 16 * (underruns ? 480 : 320);
}

static inline bool muse_playout_poll(muse_playout_t *p, size_t available, bool open, size_t start, size_t restart, uint32_t now)
{
    if (p->playing && !available) {
        p->playing = false;
        p->starved = open;
        p->empty_at = now;
    }
    size_t target = p->starved ? restart : start;
    if (available && (!open || available >= target))
        p->playing = true;
    return p->playing && available;
}
