#pragma once

#include <string.h>

typedef enum {
    AVATAR_UNKNOWN, AVATAR_BLUE, AVATAR_PINK, AVATAR_GREEN, AVATAR_ROBOT,
    AVATAR_PUNK, AVATAR_X_RAY, AVATAR_PONY, AVATAR_COUNT
} sammy_avatar_t;

static inline sammy_avatar_t avatar_from_id(const char *id)
{
    static const char *const ids[AVATAR_COUNT] = {
        [AVATAR_BLUE] = "reef-blue", [AVATAR_PINK] = "reef-pink", [AVATAR_GREEN] = "reef-green",
        [AVATAR_ROBOT] = "reef-robot", [AVATAR_PUNK] = "reef-punk", [AVATAR_X_RAY] = "reef-x-ray",
        [AVATAR_PONY] = "reef-pony",
    };
    if (id) for (int i = 1; i < AVATAR_COUNT; ++i) if (!strcmp(id, ids[i])) return (sammy_avatar_t)i;
    return AVATAR_UNKNOWN;
}
