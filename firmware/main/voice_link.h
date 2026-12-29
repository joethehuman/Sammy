#pragma once
#include "avatar.h"

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum {
    VOICE_LINK_TURN_ID_SIZE = 37,
    VOICE_LINK_MAX_URL = 200,
    VOICE_LINK_MAX_TOKEN = 64,
    VOICE_LINK_MAX_SSID = 32,
    VOICE_LINK_MAX_PASSWORD = 63,
};

typedef enum {
    VOICE_LINK_SETTINGS_OK,
    VOICE_LINK_SETTINGS_INVALID,
    VOICE_LINK_SETTINGS_ERROR,
} voice_link_settings_status_t;

// The application initializes once and the pairing UI or USB can update the binding.
bool voice_link_init(void);
voice_link_settings_status_t voice_link_configure(const char *url, const char *token,
                                                 const char *ssid, const char *password);
bool voice_link_clear(void);
// Zero means unpaired. Each accepted configuration receives a new epoch.
uint32_t voice_link_epoch(void);
bool voice_link_ready(void);
typedef struct {
    char host[VOICE_LINK_MAX_URL + 1];
    unsigned port;
    char auth[sizeof("Bearer ") + VOICE_LINK_MAX_TOKEN];
} voice_link_endpoint_t;
bool voice_link_needs_pairing(void);
uint32_t voice_link_family_epoch(void);
bool voice_link_device_endpoint(uint32_t epoch, voice_link_endpoint_t *out);
void voice_link_reject(uint32_t epoch);
void voice_link_new_turn_id(char id[VOICE_LINK_TURN_ID_SIZE]);

bool voice_link_pairing_auth(const char *origin, char *out, size_t size);
bool voice_link_clock_ready(void);
// First milestones since boot. Zero means the event has not occurred yet.
typedef enum { LINK_IP, LINK_CLOCK, LINK_SOCKET, LINK_READY } voice_milestone_t;
void voice_link_mark(voice_milestone_t stage);
void voice_link_startup_status(char *out, size_t size);
void voice_link_set_appearance(uint32_t epoch, sammy_avatar_t avatar, const char *voice, bool scheduled);
bool voice_link_has_quiet_schedule(void);
const char *voice_link_family_voice(void);
sammy_avatar_t voice_link_family_avatar(void);
