#include "../main/muse_uplink.h"
#include "../main/muse_socket_tx.h"
#include "../main/muse/muse_adpcm.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>

// Simulate a delayed call.ready followed by missing ACKs. Model real 20 ms
// microphone slices and the 10 ms network loop, including ring wrap. No
// captured sample may be overwritten until its contiguous upload is known.
static void exercise_link(unsigned dial_ms, unsigned blocked_at, unsigned blocked_ms)
{
    static int16_t ring[MUSE_CALL_RING_SAMPLES];
    size_t captured = 0, sent = 0, confirmed = 0, peak = 0;
    muse_uplink_t uplink = {0};
    unsigned last_ack = dial_ms;
    for (unsigned now = 0; now < 65000; now += 10) {
        if (now >= 700 && now % 20 == 0) {
            assert(captured - confirmed + 320 <= MUSE_CALL_RING_SAMPLES);
            for (unsigned i = 0; i < 320; ++i) {
                ring[captured % MUSE_CALL_RING_SAMPLES] = (int16_t)captured;
                captured++;
            }
        }
        if (captured-confirmed > peak) peak = captured-confirmed;
        if (now < dial_ms) continue;
        if (sent-confirmed >= MUSE_AUDIO_ACK && (now < blocked_at || now >= blocked_at + blocked_ms)) {
            confirmed = sent;
            assert(now-last_ack < MUSE_MEDIA_STALL_MS);
            last_ack = now;
        }
        size_t eligible = muse_upload_window(sent, confirmed, captured-sent, MUSE_AUDIO_WINDOW);
        size_t n = muse_call_packet(&uplink,now,eligible,true,false);
        assert(n <= eligible && n <= 1920 && n % 320 == 0);
        for (size_t i = 0; i < n; ++i) {
            assert(ring[sent % MUSE_CALL_RING_SAMPLES] == (int16_t)sent);
            sent++;
        }
        assert(sent-confirmed <= MUSE_AUDIO_WINDOW);
    }
    assert(peak > MUSE_LEGACY_RING_SAMPLES);
    assert(captured-sent < 1280 && captured > MUSE_CALL_RING_SAMPLES*3);
}

static size_t exercise_note(unsigned duration_ms, unsigned hold_ms)
{
    size_t sent = 0, confirmed = 0, bytes = 0;
    muse_uplink_t u = {.at_ms=850};
    int16_t pcm[MUSE_ADPCM_MAX_SAMPLES] = {0}, decoded[MUSE_ADPCM_MAX_SAMPLES];
    uint8_t block[4+MUSE_ADPCM_MAX_SAMPLES/2];
    for (unsigned ms=860; ms < duration_ms+15000; ms+=10) {
        bool recording = ms < duration_ms;
        size_t captured = (recording ? ms/20*20 : duration_ms)*16;
        if (ms >= 860+hold_ms && sent-confirmed >= MUSE_NOTE_ACK) confirmed = sent;
        size_t available = muse_upload_window(sent,confirmed,captured-sent,MUSE_NOTE_WINDOW);
        size_t n = muse_note_packet(&u,ms,available,recording);
        if (!n) continue; // Partial block or exhausted window, never a submit.
        assert(n <= available && n <= MUSE_ADPCM_MAX_SAMPLES && n % 320 == 0);
        assert(!recording || n >= 1280);
        size_t encoded = muse_adpcm_packet(pcm,n,block);
        assert(muse_adpcm_unpack(block,encoded,decoded,MUSE_ADPCM_MAX_SAMPLES) == n);
        assert(!memcmp(decoded,pcm,n*sizeof(*pcm)));
        bytes += encoded;
        sent += n;
        assert(sent-confirmed <= MUSE_NOTE_WINDOW);
        if (!recording && sent == captured) break;
        if (recording && sent == duration_ms*16u) break;
    }
    assert(sent == duration_ms*16u);
    assert(bytes < sent*2*26/100);
    return bytes;
}

static void exercise_mic_clock(void)
{
    // Real-time PCM with bursty delivery, including timer rollover. It
    // doesn't matter whether the samples contain speech or silence.
    uint32_t now = UINT32_MAX-600;
    muse_mic_clock_t clock = { .since = now };
    for (unsigned i = 0; i < 500; ++i) {
        now += i % 2 ? 5 : 35;
        assert(muse_mic_period(&clock, now, true) == MIC_OK);
    }
    // Every read returns success but only ~71% of the audio arrives.
    for (unsigned i = 0; i < 35; ++i) assert(muse_mic_period(&clock, now += 28, true) == MIC_OK);
    assert(muse_mic_period(&clock, now += 28, true) == MIC_RESTART);
    for (unsigned i = 0; i < 100; ++i) assert(muse_mic_period(&clock, now += 20, true) == MIC_OK);
    assert(muse_mic_period(&clock, now += 100, false) == MIC_FAILED);

    // A new session gets its own recovery even during the initial flush.
    clock = (muse_mic_clock_t){ .since = now };
    assert(muse_mic_period(&clock, now += 100, false) == MIC_RESTART);
    assert(muse_mic_period(&clock, now += 1000, true) == MIC_FAILED);
}

int main(void)
{
    exercise_mic_clock();
    for (unsigned ms=860; ms<=1260; ms+=20) exercise_note(ms,0);
    exercise_note(4160,0);
    exercise_note(18360,12500);
    exercise_note(90000,13000);
    muse_uplink_t partial = {0};
    assert(!muse_note_packet(&partial,100,320,true));
    assert(muse_note_packet(&partial,101,320,false)==320);
    exercise_link(5060,5060,12800);
    exercise_link(800,23000,13000);
    assert(muse_resume_position(320,320,640,960));
    assert(muse_resume_position(640,320,640,960));
    assert(!muse_resume_position(0,320,640,960));
    assert(!muse_resume_position(640.25,320,960,960));
    assert(!muse_resume_position(321,320,640,960));
    assert(!muse_resume_position(960,320,640,960));
    assert(!muse_resume_position(320,320,640,MUSE_CALL_RING_SAMPLES+640));
    assert(muse_upload_window(10,11,50,MUSE_AUDIO_WINDOW)==0);
    assert(muse_upload_window(MUSE_AUDIO_WINDOW,0,320,MUSE_AUDIO_WINDOW)==0);
    uint32_t delay = 5000;
    const uint32_t waits[] = {5000, 10000, 20000, 40000, 80000, 120000, 120000};
    for (size_t i=0; i<sizeof(waits)/sizeof(waits[0]); i++)
        assert(muse_link_retry_ms(&delay, false) == waits[i]);
    assert(muse_link_retry_ms(&delay, true) == 1000);
    assert(muse_link_retry_ms(&delay, false) == 5000);
    assert(muse_link_retry_ms(&delay, false) == 10000);

    muse_uplink_t wire = {0};
    size_t queued = 0, total = 0, max_backlog = 0, windows[30] = {0};
    // Model a real 16 kHz microphone and a 3.9-second WAN send stall. The
    // original one-second queue ended the call before the write could recover.
    for (uint32_t ms = 0; ms < 24000; ms += 5) {
        if (ms && ms % 20 == 0 && ms <= 20000) queued += 320;
        if (queued > max_backlog) max_backlog = queued;
        assert(queued <= MUSE_CALL_RING_SAMPLES);
        if (ms >= 1000 && ms < 4900) continue;
        size_t n = muse_call_packet(&wire,ms,queued,true,false);
        assert(n == 0 || (n >= 1280 && n <= 1920 && n % 320 == 0));
        windows[ms / 1000] += 2*n;
        assert(windows[ms / 1000] < 80000);
        queued -= n;
        total += n;
    }
    assert(max_backlog > 16000 && total + queued == 320000 && queued < 1280);

    muse_uplink_t fallback = {0};
    assert(muse_call_packet(&fallback,80,1280,false,false)==960); // Legacy PCM fits one 2048-byte frame.
    muse_uplink_t resumed = {0};
    assert(!muse_call_packet(&resumed,9,320,true,true)); // still paced
    assert(!muse_call_packet(&resumed,10,319,true,true)); // whole mic reads only
    assert(muse_call_packet(&resumed,10,320,true,true)==320);
    assert(!muse_call_packet(&resumed,30,320,true,false));
    assert(muse_call_packet(&resumed,90,1280,true,false)==1280);
    // A short word entirely within the hold stays local until admission.
    // The preceding silence flushes on its own and the word survives IMA.
    int16_t onset[1920] = {0}, heard[1920];
    uint8_t encoded[964];
    for (int i=0; i<640; i++) onset[i] = i%32<16 ? -1500 : 1500;
    assert(muse_call_packet(&resumed,120,muse_sendable(640,0,320),true,true)==320);
    for (size_t held=320; held<=1600; held+=320)
        assert(muse_call_packet(&resumed,120+held/16,muse_sendable(320+held,320,held),true,true)==0);
    assert(muse_call_packet(&resumed,240,muse_sendable(2240,320,0),true,true)==1920);
    size_t bytes = muse_adpcm_packet(onset,1920,encoded);
    assert(muse_adpcm_unpack(encoded,bytes,heard,1920)==1920);
    assert(heard[0]==onset[0] && heard[639]>1000 && abs(heard[1919])<16);
    // Another phrase or a stop replaces the entire uncommitted suffix,
    // including across ring wrap. The preceding upload stays untouched.
    static int16_t provisional[MUSE_CALL_RING_SAMPLES];
    const size_t captured = MUSE_CALL_RING_SAMPLES+640;
    for (size_t held = 320; held <= MUSE_ADPCM_MAX_SAMPLES; held += 320) {
        for (size_t i=captured-held-320; i<captured; i++) provisional[i%MUSE_CALL_RING_SAMPLES] = 1234;
        muse_discard_onset(provisional,captured,held);
        for (size_t i=captured-held-320; i<captured; i++)
            assert(provisional[i%MUSE_CALL_RING_SAMPLES] == (i < captured-held ? 1234 : 0));
    }
    // Independent block expected by the gateway's IMA reference-vector test.
    const int16_t source[] = {1000, 1100, -4000, 32767, -32768, 135, 135};
    const uint8_t reference[] = {0xe8, 0x03, 0x1c, 0, 0xf3, 0xf7, 0x09};
    uint8_t block[484];
    assert(muse_adpcm_packet(source, 7, block) == sizeof(reference));
    assert(!memcmp(block, reference, sizeof(reference)));
    assert(muse_adpcm_packet(source, 6, block) == 7 && block[3] == 1 && block[6] == 9);
    int16_t silent[960] = {0};
    assert(muse_silent_periods(silent,960)==3);
    assert(!muse_silent_periods(silent,959));
    silent[959] = 1;
    assert(!muse_silent_periods(silent,960));
    silent[959] = 0;
    assert(muse_adpcm_packet(silent, 960, block) == sizeof(block));
    assert(block[3] == 1);
    for (unsigned i = 4; i < sizeof(block); i++) assert(!block[i]);

    int16_t room[320], expected[320];
    for (int i=0; i<320; i++) expected[i] = room[i] = (int16_t)(i + 100);
    muse_call_samples(room,320,false,false);
    assert(!memcmp(room,expected,sizeof(room)));
    muse_call_samples(room,320,false,true);
    for (int i=0; i<320; i++) assert(room[i] == (i/16 % 2 ? -1024 : 1024));
    muse_call_samples(room,320,true,true);
    for (int i=0; i<320; i++) assert(!room[i]);
    muse_call_samples(expected,320,true,false);
    assert(!memcmp(room,expected,sizeof(room)));
}
