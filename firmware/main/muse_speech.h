#pragma once

#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

// PCM16, 16 kHz. Track the strongest recent syllable, so a natural pause or a
// quiet consonant doesn't turn the next word into a sudden jump in volume.
typedef struct {
    float envelope;
    int lift_q15;
} muse_speech_t;

typedef struct {
    uint64_t squares;
    unsigned raw_peak, peak;
    bool quiet;
} muse_output_t;

static inline bool muse_quiet_block(unsigned peak, uint64_t energy, size_t count)
{
    return peak < 128 && energy <= count * 40 * 40;
}

// Live speech follows each DMA reservation. Local speech can also be
// leveled into mono once per independent IMA block before split writes.
// Pass NULL for cues and calibration. Volume/mute always apply last.
static inline muse_output_t muse_speaker_block(muse_speech_t *speech, int16_t *mono,
                                               int16_t *stereo, size_t count, int volume_q15)
{
    muse_output_t out = {0};
    uint64_t energy = 0;
    for (size_t i = 0; i < count; i++) {
        int sample = mono[i];
        unsigned amplitude = abs(sample);
        if (amplitude > out.raw_peak) out.raw_peak = amplitude;
        energy += sample * sample;
    }
    // Conservative subset of the gateway's quiet frames. A transient in
    // otherwise silent media still gets the full acoustic guard.
    out.quiet = muse_quiet_block(out.raw_peak, energy, count);
    int from = 0, to = 0;
    if (speech && count) {
        float rms = sqrtf((float)energy / count);
        speech->envelope = fmaxf(rms, speech->envelope * (1.0f - count / 24000.0f));
        // Strong syllables in the reference greeting reach ~3000 RMS. Only
        // lift quieter voices, by at most 5.46 dB. Never chase background hiss.
        int target = 0;
        if (rms >= 160 && speech->envelope < 3000)
            target = (int)(32768 * fminf(0.875f, 3000.0f / speech->envelope - 1));
        from = speech->lift_q15;
        to = from + (target - from) * (int)count / (target > from ? 800 : 320);
        // Keep 6 dB of headroom on gained samples for the calibrated codec.
        // Never attenuate an already louder input or saturate a peak.
        int limit = out.quiet || !out.raw_peak || out.raw_peak >= 16384 ? 0 :
            (16384 - (int)out.raw_peak) * 32768 / (int)out.raw_peak;
        if (from > limit) from = limit;
        if (to > limit) to = limit;
        speech->lift_q15 = to;
    }
    for (int i = 0; i < (int)count; i++) {
        int sample = mono[i];
        int lift = from + (to - from) * (i + 1) / (int)count;
        sample += sample * lift / 32768;
        mono[i] = (int16_t)(sample * volume_q15 / 32768);
        if (stereo) stereo[2*i] = stereo[2*i+1] = mono[i];
        unsigned amplitude = abs(mono[i]);
        if (amplitude > out.peak) out.peak = amplitude;
        out.squares += mono[i] * mono[i];
    }
    return out;
}

// Quiet playout already drains the acoustic tail. Keep the
// last audible deadline and always allow 30 ms of DMA plus one 20 ms mic
// period. The caller also gates on reply.end and an empty playout ring.
enum { MUSE_ECHO_MS = 330, MUSE_DRAIN_MS = 50 };
static inline uint32_t muse_echo_deadline(uint32_t now, uint32_t previous, bool quiet_tail)
{
    if (!quiet_tail) return now + MUSE_ECHO_MS;
    uint32_t remaining = previous - now;
    return remaining > MUSE_DRAIN_MS && remaining <= MUSE_ECHO_MS ? previous : now + MUSE_DRAIN_MS;
}

// A Live reply carries the gateway's quiet lookahead through the jitter
// buffer. Only the playout task can retire that suffix, after reply.end.
// Count decoded samples before gain. Even a soft onset breaks the run.
typedef struct {
    size_t quiet_samples, held;
    uint32_t sound_at, drain_at, mic_at, held_at;
    unsigned quiet_frames;
} muse_live_tail_t;

enum {
    MUSE_TAIL_PEAK = 16, MUSE_TAIL_PAD = 80 * 16, MUSE_TAIL_MIN = 400 * 16,
    MUSE_RECOVERY_MS = 160, MUSE_QUIET_READS = 4,
    MUSE_CONTINUATION_MS = 4 * 40, MUSE_HOLD_AFTER_MS = MUSE_DRAIN_MS + 10,
};

static inline void muse_live_received(muse_live_tail_t *tail, const int16_t *pcm, size_t n)
{
    size_t i = n;
    while (i && abs(pcm[i-1]) <= MUSE_TAIL_PEAK) --i;
    tail->quiet_samples = i ? n-i : tail->quiet_samples+n;
}

// The DMA drains while the playout task still counts off one silent 10 ms
// block per tick. Give the next phrase four 40 ms packet periods to arrive
// and inherit the original pause and reserve, without reopening mid-sentence.
static inline size_t muse_live_trim(muse_live_tail_t *tail, bool open, size_t pending, uint32_t now)
{
    if (open || !pending || tail->quiet_samples < MUSE_TAIL_MIN ||
        pending > tail->quiet_samples - MUSE_TAIL_PAD) return 0;
    if (!tail->drain_at) tail->drain_at = now;
    return now-tail->drain_at < MUSE_CONTINUATION_MS && pending > 160 ? 160 : pending;
}

static inline void muse_live_written(muse_live_tail_t *tail, unsigned raw_peak, uint32_t now)
{
    if (raw_peak > MUSE_TAIL_PEAK) {
        tail->sound_at = now;
        tail->quiet_frames = 0;
    }
}

// A quiet ending can be below the echo threshold and still be speech.
// Count the beat from the last write above digital padding. The ring,
// speaker drain, quiet playout and echo guard all run concurrently.
enum { MUSE_HANDOFF_BEAT_MS = 200 };
static inline bool muse_handoff_ready(bool open, size_t pending, uint32_t echo_until,
                                   uint32_t sound_at, uint32_t now)
{
    return !open && !pending && (int32_t)(now - echo_until) >= 0 &&
           (!sound_at || now - sound_at >= MUSE_DRAIN_MS + MUSE_HANDOFF_BEAT_MS);
}

// While muted, require four preceding quiet 20 ms reads after DMA drain.
// The new frame may contain the first word. Never replay the guard frames.
// Noisy room, lingering echo or a scheduling gap keeps the normal guard.
static inline bool muse_live_recovered(muse_live_tail_t *tail, uint32_t now, bool quiet)
{
    if (!tail->sound_at || now-tail->sound_at < MUSE_DRAIN_MS) return false;
    uint32_t interval = now-tail->mic_at;
    if (interval < 10 || interval > 30) tail->quiet_frames = 0;
    tail->mic_at = now;
    if (tail->drain_at && now-tail->drain_at >= MUSE_HOLD_AFTER_MS &&
        now-tail->sound_at >= MUSE_RECOVERY_MS && tail->quiet_frames >= MUSE_QUIET_READS) return true;
    tail->quiet_frames = quiet ? tail->quiet_frames+1 : 0;
    return false;
}
