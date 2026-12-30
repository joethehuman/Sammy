#pragma once
#include "muse_speech.h"
#include "muse/muse_adpcm.h"
#include <string.h>

// Stable voice names match the authenticated greeting and profile settings.
// Each column is a post-leveler Q12 trim for one specific recording. Never
// apply a greeting's trim to another line, a live voice or a note.
// The private pack encoder normalizes each line before compression.
#ifdef SAMMY_PRIVATE_PROMPTS
#define MUSE_TRIM(q12) 4096
#else
#define MUSE_TRIM(q12) (q12)
#endif
#define MUSE_CLIPS(X) \
    X(marin,   3329, 3567,  4096) \
    X(cedar,   3912, 4049,  4240) \
    X(coral,   5039, 4924,  4812) \
    X(echo,    3002, 3329,  3912) \
    X(ash,     3567, 3779,  4757) \
    X(shimmer, 3912, 2584,  3329) \
    X(sage,    6720, 7627, 12370)

typedef enum { CLIP_NONE, CLIP_GREETING, CLIP_MISSED, CLIP_CONNECT } muse_clip_kind_t;
enum { CLIP_FRAMES = 160, CLIP_BYTES = 4 + CLIP_FRAMES / 2 };

typedef struct {
    const uint8_t *start, *end;
    uint16_t trim_q12;
} muse_clip_t;

typedef struct {
    muse_clip_kind_t kind;
    muse_clip_t clip;
    unsigned offset;
    muse_speech_t level;
    int16_t pcm[CLIP_FRAMES];
    bool quiet;
} muse_local_t;

const char *muse_clip_voice(const char *voice);
bool muse_clip_start(muse_local_t *local, muse_clip_kind_t kind, const char *voice);

// A smooth knee affects only occasional peaks above -13.4 dBFS. The
// calibrated ES8311 has additional digital gain after our PCM output.
static inline int16_t muse_clip_trim(int sample, unsigned trim_q12)
{
    int magnitude = abs(sample) * (int)trim_q12 / 4096;
    if (magnitude > 7000) {
        int excess = magnitude - 7000;
        magnitude = 7000 + (2650 * excess) / (2650 + excess);
    }
    return sample < 0 ? -magnitude : magnitude;
}

// The 615 ms chime can leave half a DMA descriptor. Level and classify
// each complete 10 ms IMA block once, even when it needs multiple writes.
static inline size_t muse_clip_read(muse_local_t *local, int16_t *out)
{
    if (local->kind == CLIP_NONE) return 0;
    if (!local->offset) {
        if (local->clip.end - local->clip.start < CLIP_BYTES ||
            muse_adpcm_unpack(local->clip.start, CLIP_BYTES, local->pcm, CLIP_FRAMES) != CLIP_FRAMES) {
            local->kind = CLIP_NONE;
            return 0;
        }
        muse_output_t original = muse_speaker_block(&local->level, local->pcm, NULL, CLIP_FRAMES, 32768);
        uint64_t energy = 0;
        unsigned peak = 0;
        for (int i = 0; i < CLIP_FRAMES; ++i) {
            int sample = muse_clip_trim(local->pcm[i], local->clip.trim_q12);
            local->pcm[i] = sample;
            energy += sample * sample;
            if ((unsigned)abs(sample) > peak) peak = abs(sample);
        }
        // Attenuation must never turn a consonant into an early mic cue.
        local->quiet = original.quiet && muse_quiet_block(peak, energy, CLIP_FRAMES);
    }
    size_t n = CLIP_FRAMES - local->offset;
    memcpy(out, local->pcm + local->offset, n * sizeof(*out));
    return n;
}

static inline void muse_clip_advance(muse_local_t *local, size_t written)
{
    local->offset += written;
    if (local->offset < CLIP_FRAMES) return;
    local->offset = 0;
    local->clip.start += CLIP_BYTES;
    if (local->clip.start == local->clip.end) local->kind = CLIP_NONE;
}
