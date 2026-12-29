#pragma once

#include <stdint.h>

enum { MUSE_VOLUME_LEVELS = 4 };

// The previous control squared its percentage before scaling PCM. Split
// the old curve at the dB midpoints (-16, -9 and -3), including old mute.
static inline uint8_t muse_level_from_percent(unsigned percent)
{
    return percent < 40 ? 1 : percent < 60 ? 2 : percent < 85 ? 3 : 4;
}

// Keep the existing NVS key and units. Older firmware can still read it.
static inline uint8_t muse_level_percent(unsigned level)
{
    static const uint8_t values[] = {32, 50, 71, 100};
    return values[level >= 1 && level <= MUSE_VOLUME_LEVELS ? level-1 : 0];
}

// Close, personal, arm's length, full. -20, -12, -6 and 0 dB relative
// to the calibrated endpoint, shared by every speaker path.
static inline int muse_level_gain(unsigned level)
{
    static const uint16_t gains[] = {3277, 8231, 16423, 32768};
    return gains[level >= 1 && level <= MUSE_VOLUME_LEVELS ? level-1 : 0];
}
