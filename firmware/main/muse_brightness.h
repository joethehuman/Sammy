#pragma once

#include <stdint.h>

enum { MUSE_BRIGHTNESS_LEVELS = 4 };

// Keep NVS and the panel on the original percentage scale.
static inline uint8_t muse_brightness_percent(unsigned level)
{
    static const uint8_t values[] = {10, 23, 37, 50};
    return values[level >= 1 && level <= MUSE_BRIGHTNESS_LEVELS ? level-1 : 0];
}

// Round saved percentages to the nearest bar, preferring dimmer on a tie.
static inline uint8_t muse_brightness_from_percent(uint8_t percent)
{
    for (int i = 1; i < MUSE_BRIGHTNESS_LEVELS; ++i)
        if (2 * percent <= muse_brightness_percent(i) + muse_brightness_percent(i+1)) return i;
    return MUSE_BRIGHTNESS_LEVELS;
}
