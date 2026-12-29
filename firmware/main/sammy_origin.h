#pragma once

#include <stdbool.h>
#include <string.h>

#ifndef SAMMY_APP_ORIGIN
#error "Build with SAMMY_APP_ORIGIN set to your HTTPS app origin."
#endif

// This marker is persisted in NVS. Audio uses /api/voice/device over WSS.
#define SAMMY_BINDING_URL SAMMY_APP_ORIGIN "/api/voice/family"

static inline bool sammy_binding_matches(const char *url)
{
    return url && strcmp(url, SAMMY_BINDING_URL) == 0;
}
