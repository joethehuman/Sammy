#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

enum {
    // Calls and notes never record together. Borrow part of the existing
    // 90-second note allocation, without increasing the board's RAM budget.
    MUSE_CALL_RING_SAMPLES = 16000 * 20, MUSE_LEGACY_RING_SAMPLES = 16000 * 6,
    MUSE_AUDIO_WINDOW = 16 * 2400, MUSE_AUDIO_ACK = 16 * 640, MUSE_REJOIN_MS = 12000,
    MUSE_NOTE_WINDOW = 16000 * 8, MUSE_NOTE_ACK = 16 * 1920,
    MUSE_NOTE_BYTES_PER_MS = 320,
    MUSE_CALL_FRAME_BYTES = 2048,
    MUSE_CALL_PERIOD_SAMPLES = 320, MUSE_ADPCM_MAX_SAMPLES = 1920, MUSE_CALL_CATCHUP_BYTES_PER_MS = 64,
};
typedef struct { uint32_t at_ms, credit; } muse_uplink_t;

// Measure local PCM production, including silence, independently of the
// network and playback. A full second losing ten 20 ms periods is far
// outside the 30 ms DMA queue. A blocked read needs attention immediately.
typedef struct { uint32_t since, audio_ms; bool retried; } muse_mic_clock_t;
typedef enum { MIC_OK, MIC_RESTART, MIC_FAILED } muse_mic_result_t;

static inline muse_mic_result_t muse_mic_period(muse_mic_clock_t *clock, uint32_t now, bool complete)
{
    uint32_t elapsed = now - clock->since;
    if (complete) {
        clock->audio_ms += MUSE_CALL_PERIOD_SAMPLES / 16;
        if (elapsed < 1000) return MIC_OK;
    }
    bool slow = !complete || elapsed >= clock->audio_ms + 200;
    clock->since = now;
    clock->audio_ms = 0;
    if (!slow) return MIC_OK;
    if (clock->retried) return MIC_FAILED;
    clock->retried = true;
    return MIC_RESTART;
}

// Cumulative decoded samples. An ACK can only advance within our contiguous
// upload. Bound how much a delayed TCP burst can send on to the live model.
static inline size_t muse_upload_window(size_t sent, size_t confirmed, size_t available, size_t window)
{
    if (confirmed > sent || sent - confirmed >= window) return 0;
    size_t space = window - (sent - confirmed);
    return available < space ? available : space;
}

// Send 80–120 ms blocks while recording. Drain even a single 20 ms tail on
// release. Bound catch-up to 10x real time so a delayed eight-second window
// plus a second of new upload still fits the gateway's 640 kB PCM budget.
static inline size_t muse_note_packet(muse_uplink_t *u, uint32_t now, size_t available, bool recording)
{
    const unsigned max_bytes = MUSE_ADPCM_MAX_SAMPLES * 2;
    uint32_t elapsed = now - u->at_ms;
    u->at_ms = now;
    u->credit = elapsed >= max_bytes / MUSE_NOTE_BYTES_PER_MS
        ? max_bytes : u->credit + elapsed * MUSE_NOTE_BYTES_PER_MS;
    if (u->credit > max_bytes) u->credit = max_bytes;
    size_t count = available < u->credit / 2 ? available : u->credit / 2;
    count -= count % MUSE_CALL_PERIOD_SAMPLES;
    if (recording && count < 4 * MUSE_CALL_PERIOD_SAMPLES) return 0;
    u->credit -= count * 2;
    return count;
}

// The server counts complete input blocks. Resume only at a boundary that
// the board still owns, never before the last ACK or beyond a staged frame.
static inline bool muse_resume_position(double samples, size_t confirmed, size_t sent, size_t captured)
{
    return samples >= confirmed && samples <= sent && sent <= captured &&
        captured-confirmed <= MUSE_CALL_RING_SAMPLES &&
        (size_t)samples == samples && (size_t)samples % MUSE_CALL_PERIOD_SAMPLES == 0;
}

// Silence inserted by the echo guard still advances the provider's clock.
// Only literal zeroes are eligible. Never classify quiet speech by volume.
static inline uint8_t muse_silent_periods(const int16_t *pcm, size_t n)
{
    if (!n || n > MUSE_ADPCM_MAX_SAMPLES || n % MUSE_CALL_PERIOD_SAMPLES) return 0;
    for (size_t i = 0; i < n; i++) if (pcm[i]) return 0;
    return n / MUSE_CALL_PERIOD_SAMPLES;
}

// A previously healthy socket gets one fast standby reconnect. A failing
// handshake or a flapping connection uses bounded exponential backoff.
// Never carry an old, long delay over to the loss of a healthy connection.
static inline uint32_t muse_link_retry_ms(uint32_t *delay, bool stable)
{
    if (stable) {
        *delay = 5000;
        return 1000;
    }
    uint32_t wait = *delay;
    *delay = wait < 60000 ? wait * 2 : 120000;
    return wait;
}

// Keep the chime on every connected call. Skip the greeting if input
// has already opened or this is an immediate redial.
static inline bool muse_call_greeting(uint32_t now, uint32_t epoch, uint32_t previous_epoch,
                                      uint32_t hangup, bool heard, bool check, bool questions)
{
    return !heard && !check && !questions && !(epoch && epoch == previous_epoch && now - hangup < 12000);
}

// Apply this limit before taking upload credit or copying into a TLS frame.
static inline size_t muse_sendable(size_t captured, size_t sent, size_t held)
{
    return captured >= sent && captured-sent >= held ? captured-sent-held : 0;
}

// Replace a tentative onset with the same duration of timed silence if
// Sammy continues. The unsent suffix always consists of whole mic periods.
static inline void muse_discard_onset(int16_t *ring, size_t captured, size_t held)
{
    for (size_t pos = captured-held; pos < captured; pos += MUSE_CALL_PERIOD_SAMPLES)
        memset(ring + pos % MUSE_CALL_RING_SAMPLES, 0, MUSE_CALL_PERIOD_SAMPLES * sizeof(*ring));
}

// Produce 80–120 ms ADPCM or 40–60 ms legacy PCM packets. Flush the last
// silence before a tentative onset and the first packet after admission.
// The same window and 2x catch-up limit still apply.
// Count credit in bytes; the caller owns a ring of signed 16-bit samples.
static inline size_t muse_call_packet(muse_uplink_t *u, uint32_t now, size_t available, bool adpcm, bool boundary)
{
    unsigned max_bytes = adpcm ? MUSE_ADPCM_MAX_SAMPLES*2 : MUSE_CALL_FRAME_BYTES;
    unsigned min_bytes = adpcm ? (boundary ? MUSE_CALL_PERIOD_SAMPLES*2 : 2560) : 1280;
    uint32_t elapsed = now - u->at_ms;
    u->at_ms = now;
    u->credit = elapsed >= max_bytes / MUSE_CALL_CATCHUP_BYTES_PER_MS
        ? max_bytes : u->credit + elapsed * MUSE_CALL_CATCHUP_BYTES_PER_MS;
    if (u->credit > max_bytes) u->credit = max_bytes;
    if (available < min_bytes / 2 || u->credit < min_bytes) return 0;
    size_t count = available < u->credit / 2 ? available : u->credit / 2;
    count -= count % MUSE_CALL_PERIOD_SAMPLES;
    u->credit -= count * 2;
    return count;
}

// Preserve the actual codec's cadence during the USB factory check and keep all
// room samples on the device. Muted PCM also keeps the live provider clock running.
static inline void muse_call_samples(int16_t *mono, size_t n, bool muted, bool check)
{
    if (muted || check) {
        for (size_t i = 0; i < n; ++i)
            mono[i] = muted ? 0 : (i / 16) % 2 ? -1024 : 1024;
    }
}
