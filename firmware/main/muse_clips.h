#pragma once
#include "muse_speech.h"
#include "muse/muse_adpcm.h"
#include <string.h>

// Stable voice names match the authenticated greeting and profile settings.
// A standard build shares one set of local lines across all Live voices.
#define MUSE_VOICES(X) X(marin) X(cedar) X(coral) X(echo) X(ash) X(shimmer) X(sage)
#ifdef SAMMY_PRIVATE_PROMPTS
#define MUSE_RECORDINGS(X) MUSE_VOICES(X)
#else
#define MUSE_RECORDINGS(X) X(default)
#endif

typedef enum { CLIP_NONE, CLIP_GREETING, CLIP_MISSED, CLIP_CONNECT } muse_clip_kind_t;
enum { CLIP_FRAMES = 160, CLIP_BYTES = 4 + CLIP_FRAMES / 2 };

typedef struct {
    const uint8_t *start, *end;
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
static inline int16_t muse_clip_limit(int sample)
{
    int magnitude = abs(sample);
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
            int sample = muse_clip_limit(local->pcm[i]);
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
