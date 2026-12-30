// Run from firmware/ with tests/muse_speech_host.c and main/muse/muse_adpcm.c.
#include "../main/muse_speech.h"
#include "../main/muse_uplink.h"
#include "../main/muse_volume.h"
#include "../main/muse/muse_adpcm.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

enum { FRAMES = 160, BYTES = 84, UNITY = 32768 };

static float compare(const char *file, float scale)
{
    FILE *f = fopen(file, "rb");
    assert(f);
    uint8_t data[BYTES];
    int16_t pcm[FRAMES], stereo[2*FRAMES];
    muse_speech_t voice = {0};
    uint64_t before = 0, after = 0;
    unsigned peak = 0;
    while (fread(data, 1, BYTES, f) == BYTES) {
        assert(muse_adpcm_unpack(data, BYTES, pcm, FRAMES) == FRAMES);
        for (int i = 0; i < FRAMES; i++) {
            pcm[i] = (int16_t)(pcm[i] * scale);
            before += pcm[i] * pcm[i];
        }
        muse_output_t out = muse_speaker_block(&voice, pcm, stereo, FRAMES, UNITY);
        assert(out.peak <= 16384 || out.peak == out.raw_peak);
        if (out.peak > peak) peak = out.peak;
        after += out.squares;
    }
    assert(feof(f) && before > 0 && after >= before);
    fclose(f);
    float db = 10.0f * log10f((float)after / before);
    printf("%s at %.2fx, lift %.2f dB, peak %u\n", file, scale, db, peak);
    assert(db <= 5.47f);
    return db;
}

static void levels(void)
{
    int16_t pcm[FRAMES], stereo[FRAMES * 2];
    muse_speech_t voice = {0};
    for (int block = 0; block < 50; block++) {
        for (int i = 0; i < FRAMES; i++) pcm[i] = i%2 ? 1024 : -1024;
        muse_speaker_block(&voice, pcm, stereo, FRAMES, UNITY);
    }
    assert(pcm[0] < -1880 && pcm[1] > 1880);
    // Exercise a sudden full-scale transient, partial DMA writes, slider
    // positions, mute, stereo and the exact bypass used by calibration/cues.
    for (int length = 1; length <= FRAMES; length++) {
        int16_t source[FRAMES];
        for (int i = 0; i < FRAMES; i++)
            source[i] = i == length-1 ? INT16_MIN : i%2 ? INT16_MAX : 2000;
        for (int volume = 0; volume <= UNITY; volume += UNITY/4) {
            for (int active = 0; active < 2; active++) {
                memcpy(pcm, source, sizeof(pcm));
                voice.lift_q15 = 28672;
                muse_output_t out = muse_speaker_block(active ? &voice : NULL, pcm, stereo, length, volume);
                assert(out.raw_peak == 32768 && !out.quiet);
                for (int i = 0; i < length; i++) {
                    assert(pcm[i] == source[i] * volume / UNITY);
                    assert(pcm[i] == stereo[2*i] && pcm[i] == stereo[2*i+1]);
                }
                for (int i = length; i < FRAMES; i++) assert(pcm[i] == source[i]);
            }
        }
    }
    for (int floor = 0; floor <= 40; floor++) {
        for (int i = 0; i < FRAMES; i++) pcm[i] = floor;
        voice.lift_q15 = 28672;
        muse_output_t out = muse_speaker_block(&voice, pcm, stereo, FRAMES, UNITY);
        assert(out.peak == (unsigned)floor && out.quiet);
    }
    pcm[0] = 128;
    assert(!muse_speaker_block(&voice, pcm, stereo, FRAMES, 0).quiet);
}

static void network_audio(void)
{
    // The same 40 ms ADPCM packets serve the network and the factory test.
    // The factory path must stay bit-exact at full volume.
    FILE *f = fopen("main/device-duplex.ima", "rb");
    assert(f);
    uint8_t packet[324];
    int16_t decoded[640], block[FRAMES], stereo[2*FRAMES];
    muse_speech_t voice = {0};
    uint64_t input = 0, output = 0;
    for (int n = 0; n < 300; n++) {
        assert(fread(packet, 1, sizeof(packet), f) == sizeof(packet));
        assert(muse_adpcm_unpack(packet, sizeof(packet), decoded, 640) == 640);
        for (int at = 0; at < 640; at += FRAMES) {
            memcpy(block, &decoded[at], sizeof(block));
            muse_speaker_block(NULL, block, stereo, FRAMES, UNITY);
            assert(!memcmp(block, &decoded[at], sizeof(block)));
            for (int i = 0; i < FRAMES; i++) {
                block[i] /= 2;
                input += block[i] * block[i];
            }
            muse_output_t out = muse_speaker_block(&voice, block, stereo, FRAMES, UNITY);
            assert(out.peak <= 16384);
            output += out.squares;
        }
    }
    assert(fgetc(f) == EOF);
    fclose(f);
    printf("Twelve-second fixture at 0.50x, lift %.2f dB\n", 10 * log10((double)output / input));
    assert(output > input);
}

static void timing(uint32_t start)
{
    uint32_t tail = muse_echo_deadline(start, 0, false);
    for (uint32_t ms = 10; ms <= 480; ms += 10) {
        tail = muse_echo_deadline(start + ms, tail, true);
        assert(tail - start == (ms < 280 ? 330 : ms + 50));
    }
    assert(tail - start == 530);
    // A new word or a quiet consonant restarts the full guard.
    assert(muse_echo_deadline(start + 480, tail, false) - start == 810);
}

// Same 480 ms quiet window, delivered as 40 ms IMA packets. A 320/400 ms
// start reserve puts reply.end 170/90 ms after the last 10 ms voice write.
// Sweep the phase of the 20 ms reader. Signals here are synthetic PCM.
static unsigned recover(uint32_t start, unsigned end, unsigned phase, unsigned volume,
                        int floor, unsigned echo_ms, unsigned caller_ms)
{
    muse_live_tail_t tail = {0};
    int16_t mono[640], decoded[640];
    uint8_t ima[324];
    int gain = muse_level_gain(volume);
    int16_t echo = 0;
    for (int i = 0; i < FRAMES; i++) mono[i] = i%2 ? 12000 : -12000;
    muse_output_t sound = muse_speaker_block(NULL, mono, NULL, FRAMES, gain);
    echo = sound.peak / 2;
    muse_live_written(&tail, sound.raw_peak, start);
    uint32_t until = muse_echo_deadline(start, 0, false);
    size_t pending = 480*16;
    for (int i = 0; i < 640; i++) mono[i] = floor;
    assert(muse_adpcm_packet(mono,640,ima) == sizeof(ima));
    assert(muse_adpcm_unpack(ima,sizeof(ima),decoded,640) == 640);
    for (int i = 0; i < 12; i++) muse_live_received(&tail,decoded,640);

    for (unsigned ms = 1; ms <= 560; ms++) {
        uint32_t now = start + ms;
        bool open = ms < end;
        if (ms%10 == 0 && pending) {
            size_t trim = muse_live_trim(&tail,open,pending,now);
            if (trim) {
                assert(!open && pending <= 400*16 && floor <= MUSE_TAIL_PEAK);
                pending -= trim;
            } else {
                memcpy(mono, decoded, FRAMES*sizeof(*mono));
                muse_output_t out = muse_speaker_block(NULL,mono,NULL,FRAMES,gain);
                muse_live_written(&tail,out.raw_peak,now);
                until = muse_echo_deadline(now,until,out.quiet);
                pending -= FRAMES;
            }
        }
        if (ms%20 != phase) continue;
        // A speaker-only echo must never reach the upload, even at level 4.
        unsigned peak = ms <= echo_ms ? echo : ms > caller_ms ? 2000 : 0;
        bool quiet = muse_quiet_block(peak, 320ULL*peak*peak, 320);
        bool safe = muse_live_recovered(&tail,now,quiet);
        if (safe && !pending && !open) until = now;
        bool muted = open || pending || (int32_t)(until-now)>0;
        bool hold = muted && safe;
        if (hold) {
            assert(!open && ms >= end + MUSE_DRAIN_MS && ms > echo_ms);
            if (!tail.held) tail.held_at = now;
            tail.held += 320;
            assert(tail.held <= MUSE_ADPCM_MAX_SAMPLES);
        }
        for (int i = 0; i < 320; i++) mono[i] = peak;
        muse_call_samples(mono,320,muted && !hold,false);
        if ((muted && !hold) || ms <= echo_ms) assert(muse_silent_periods(mono,320) == 1);
        if (hold && ms > caller_ms) assert(mono[0] == 2000);
        if (!muted) {
            assert(!pending && !open && ms > echo_ms);
            if (ms > caller_ms) assert(mono[0] == 2000);
            assert(ms >= end + MUSE_CONTINUATION_MS);
            return tail.held ? tail.held_at-start : ms;
        }
    }
    assert(false);
    return 0;
}

static void recovery(void)
{
    for (unsigned volume=1; volume<=4; volume++) for (unsigned phase=0; phase<20; phase++) {
        unsigned first = recover(5000,170,phase,volume,0,40,230);
        unsigned next = recover(UINT32_MAX-100,90,phase,volume,8,40,160);
        assert(first >= 230 && first < 250 && next == 160+phase);
        unsigned ringing = recover(5000,90,phase,volume,0,300,900);
        assert(ringing >= 330 && ringing < 350);
        unsigned hiss = recover(5000,90,phase,volume,32,40,900);
        assert(hiss >= 530 && hiss < 550);
        unsigned early = recover(5000,90,phase,volume,0,40,60);
        assert(early >= 330 && early < 350); // don't mistake an overlap for safe input
    }
    muse_live_tail_t tail = {0};
    int16_t pause[480*16] = {0};
    muse_live_received(&tail,pause,460*16);
    assert(!muse_live_trim(&tail,true,160,2000)); // open pause, even with very little left
    int16_t consonant[] = {0,17,0,0};
    muse_live_received(&tail,consonant,4);
    assert(tail.quiet_samples == 2);
    assert(!muse_live_trim(&tail,false,2,2010));
    muse_live_received(&tail,pause,480*16);
    assert(!muse_live_trim(&tail,false,480*16+4,2020)); // preserve the soft ending
    assert(!muse_live_trim(&tail,true,160,2030)); // a missing end or transport stall
    assert(muse_live_trim(&tail,false,400*16,2040) == 160);
    assert(muse_live_trim(&tail,false,360*16,2080) == 160);
    assert(muse_live_trim(&tail,false,250*16,2190) == 160);
    assert(muse_live_trim(&tail,false,240*16,2200) == 240*16);
    muse_live_written(&tail,400,1900);
    for (int ms = 1960; ms <= 2080; ms += 20) assert(!muse_live_recovered(&tail,ms,true));
    assert(!muse_live_recovered(&tail,2150,true)); // acquisition gap
}

static void playback_handoff(uint32_t start)
{
    muse_live_tail_t tail = {0};
    assert(muse_handoff_ready(false, 0, start, 0, start)); // silent launch
    muse_live_written(&tail, 1500, start);
    uint32_t echo = muse_echo_deadline(start, 0, false);
    // Ordinary speech gets its existing guard, without a second wait.
    assert(!muse_handoff_ready(false, 0, echo, tail.sound_at, start + 329));
    assert(muse_handoff_ready(false, 0, echo, tail.sound_at, start + 330));
    assert(!muse_handoff_ready(true, 0, echo, tail.sound_at, start + 500));
    assert(!muse_handoff_ready(false, 1, echo, tail.sound_at, start + 500));

    // A long, soft ending can qualify as room quiet but still carry audio.
    // Model the last 10 ms DMA write and then 80 ms of digital padding.
    assert(muse_quiet_block(32, FRAMES * 32 * 32, FRAMES));
    uint32_t last = start + 300;
    muse_live_written(&tail, 32, last);
    echo = muse_echo_deadline(last, echo, true);
    assert(echo == last + MUSE_DRAIN_MS);
    assert(!muse_handoff_ready(false, 0, echo, tail.sound_at, echo));
    muse_live_written(&tail, MUSE_TAIL_PEAK, last + 80);
    echo = muse_echo_deadline(last + 80, echo, true);
    assert(!muse_handoff_ready(false, 0, echo, tail.sound_at, last + 249));
    assert(muse_handoff_ready(false, 0, echo, tail.sound_at, last + 250));
    assert(muse_handoff_ready(false, 0, echo, tail.sound_at, last + 480));
}

int main(void)
{
    levels();
    network_audio();
    timing(1000);
    timing(UINT32_MAX - 190);
    recovery();
    playback_handoff(1000);
    playback_handoff(UINT32_MAX - 420);
    const char *clips[] = {"cedar", "ash", "coral", "echo", "marin", "sage", "shimmer"};
    for (size_t i = 0; i < sizeof(clips) / sizeof(clips[0]); i++) {
        char file[80];
        snprintf(file, sizeof(file), "main/greeting_%s.ima", clips[i]);
        float normal = compare(file, 1);
        float softer = compare(file, 0.5f);
        if (!i) assert(normal < 0.75f && softer > 3.5f);
    }
    puts("Speech, headroom, mute, calibration and tail timing passed");
}
