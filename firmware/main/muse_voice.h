#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Physical Talk captures from key-down. A short release starts a call, a
// hold sends a note. A second press hangs up a call, including while dialing.
typedef enum {
    MUSE_IDLE, MUSE_PRESSED, MUSE_RECORDING, MUSE_SENDING, MUSE_NOTE_ACCEPTED,
    MUSE_DIALING, MUSE_IN_CALL, MUSE_ERROR, MUSE_REMOVED
} muse_phase_t;

static inline bool muse_idle(muse_phase_t phase)
{
    return phase == MUSE_IDLE || phase == MUSE_ERROR || phase == MUSE_REMOVED;
}

typedef enum {
    VOICE_DEFAULT, VOICE_QUIET, VOICE_NOT_HEARD, VOICE_CHECK_CHAT, VOICE_OFFLINE, VOICE_BUSY, VOICE_PAIR,
    VOICE_GAME_UNAVAILABLE, VOICE_MIC_FAILED, VOICE_CALL_FAILED
} voice_notice_t;

// A tap may wait briefly for a sleeping socket. Once requested, give the
// provider its own deadline. Both clocks use the start of the current stage.
static inline bool muse_dial_expired(uint32_t now, uint32_t since, bool requested)
{
    return now - since >= (requested ? 8000U : 6000U);
}

typedef struct {
    muse_phase_t phase;
    voice_notice_t notice;
    char resumes[9];
    bool connected, speaking, microphone, working, check;
    bool note_spoken, press_blocked, service_failed, feedback;
    uint16_t amplitude;
} muse_view_t;
bool muse_voice_init(void);
bool muse_audio_ready(void);
bool muse_audio_standby(bool sleep);
void muse_volume(unsigned level);
void muse_volume_preview(void);
void muse_talk_down(uint32_t pressed_at);
void muse_talk_hold(void);
void muse_talk_up(bool held, uint32_t released_at);
void muse_cancel(void);
bool muse_end_call(void);
void muse_wake_link(void);
void muse_chime(void);
muse_view_t muse_view(void);

#include "game_display.h"
bool muse_take_game(game_display_t *game);

// USB-only, provider-free factory check. Actual microphone samples stay local.
bool muse_start_check(bool pcm);
bool muse_local_check(void);
bool muse_connect_check(void);
bool muse_start_call(bool questions);
void muse_finish_game(game_phase_t program, bool opened);
void muse_call_stats(char *buf, size_t size);
