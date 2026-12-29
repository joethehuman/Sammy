#pragma once
#include "muse_clips.h"
#include "muse_voice.h"

typedef enum { SERVICE_OK, SERVICE_LINK, SERVICE_VOICE } muse_fault_t;

typedef struct {
    muse_fault_t fault;
    uint32_t epoch, failed_at, spoken_at, outage_at;
    bool announced, outage_announced;
} muse_feedback_t;

typedef struct {
    voice_notice_t notice;
    muse_clip_kind_t clip;
    muse_fault_t fault;
} muse_failure_t;

// Decide while we still know the original action, before reset clears it.
// A note.send without a receipt is ambiguous. Only the gateway's explicit
// pre-submission no_speech result makes it safe to ask again.
static inline muse_failure_t muse_failure(muse_phase_t phase, const char *reason,
                                          bool submitted, bool check, bool closing)
{
    muse_failure_t result = {0};
    if (check || muse_idle(phase)) return result;
    if (closing || !strcmp(reason, "quiet_hours"))
        return (muse_failure_t){ .notice = VOICE_QUIET };
    if (phase == MUSE_SENDING && !strcmp(reason, "no_speech"))
        return (muse_failure_t){ .notice = VOICE_NOT_HEARD, .clip = CLIP_MISSED };

    bool uncertain = phase == MUSE_NOTE_ACCEPTED || (phase == MUSE_SENDING && submitted);
    if (uncertain) result.notice = VOICE_CHECK_CHAT;
    else if (!strcmp(reason, "busy") || !strcmp(reason, "note_timeout") || !strcmp(reason, "note_unavailable"))
        result.notice = VOICE_BUSY;
    if (!strcmp(reason, "call_unavailable") || !strcmp(reason, "provider_disconnected") ||
        !strcmp(reason, "provider_error") || !strcmp(reason, "speech_unavailable"))
        result.fault = SERVICE_VOICE;
    else if (!strcmp(reason, "transport")) result.fault = SERVICE_LINK;

    // Never announce over an active recording, a submitted request, or a
    // call that may already have acted. No action is retried automatically.
    if ((result.fault || !strcmp(reason, "wifi")) &&
        (phase == MUSE_DIALING || (phase == MUSE_SENDING && !uncertain)))
        result.clip = CLIP_CONNECT;
    return result;
}

// Only terminal, user-initiated failures enter this state. Warm socket
// preparation, normal dormancy and a handoff in progress provide no signal.
static inline muse_clip_kind_t muse_feedback_record(muse_feedback_t *state, muse_failure_t failure,
                                                     uint32_t now, uint32_t epoch, bool online, bool quiet)
{
    if (!epoch || quiet) return CLIP_NONE;
    if (state->epoch != epoch) *state = (muse_feedback_t){ .epoch = epoch };
    if (online && failure.fault) {
        state->fault = failure.fault;
        state->failed_at = now;
    }
    if (!failure.clip || (state->announced && now - state->spoken_at < 6000)) return CLIP_NONE;
    if (failure.clip == CLIP_CONNECT) {
        if (state->outage_announced && now - state->outage_at < 60000) return CLIP_NONE;
        state->outage_announced = true;
        state->outage_at = now;
    }
    state->announced = true;
    state->spoken_at = now;
    return failure.clip;
}

static inline bool muse_service_failed(muse_feedback_t *state, uint32_t now, uint32_t epoch, bool online)
{
    if (!online || state->epoch != epoch || now - state->failed_at >= 45000)
        state->fault = SERVICE_OK;
    return state->fault != SERVICE_OK;
}

static inline void muse_service_recovered(muse_feedback_t *state, bool voice)
{
    if (voice || state->fault == SERVICE_LINK) state->fault = SERVICE_OK;
    if (voice) state->outage_announced = false;
}
