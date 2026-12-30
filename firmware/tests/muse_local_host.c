// Run from firmware/. Optional argument is an existing directory for raw
// mono s16le/16k before and after the clip-specific trim at maximum volume.
#include <assert.h>
#include <stdio.h>
#include "../main/muse_feedback.h"
#include "../main/muse_volume.h"

static void check_volume(void)
{
    assert(muse_level_from_percent(0) == 1 && muse_level_gain(1) > 0);
    assert(muse_level_gain(4) == 32768);
    for (unsigned i = 1; i <= MUSE_VOLUME_LEVELS; ++i)
        assert(muse_level_from_percent(muse_level_percent(i)) == i);
    for (unsigned p = 1; p <= 100; ++p) {
        double old = 40 * log10(p / 100.);
        int selected = muse_level_gain(muse_level_from_percent(p));
        for (unsigned i = 1; i <= MUSE_VOLUME_LEVELS; ++i)
            assert(fabs(old - 20 * log10(selected / 32768.)) <=
                   fabs(old - 20 * log10(muse_level_gain(i) / 32768.)));
    }
}

static void check_feedback(void)
{
    // The gateway wait starts on tap. A request queued near that deadline
    // still has a full provider window, even across the millisecond wrap.
    uint32_t start = UINT32_MAX - 4000;
    assert(!muse_dial_expired(start + 5999, start, false));
    assert(muse_dial_expired(start + 6000, start, false));
    uint32_t sent = start + 5999;
    assert(!muse_dial_expired(sent + 7999, sent, true));
    assert(muse_dial_expired(sent + 8000, sent, true));
    assert(muse_dial_expired(start + 8000, start, true));

    muse_failure_t missed = muse_failure(MUSE_SENDING, "no_speech", true, false, false);
    muse_failure_t outage = muse_failure(MUSE_DIALING, "call_unavailable", false, false, false);
    muse_failure_t link = muse_failure(MUSE_SENDING, "transport", false, false, false);
    assert(missed.clip == CLIP_MISSED && !missed.fault);
    assert(outage.clip == CLIP_CONNECT && outage.fault == SERVICE_VOICE);
    assert(link.clip == CLIP_CONNECT && link.fault == SERVICE_LINK);
    assert(!muse_failure(MUSE_DIALING, "call_unavailable", false, true, false).clip);
    assert(!muse_failure(MUSE_DIALING, "transport", false, false, true).clip);
    assert(!muse_failure(MUSE_RECORDING, "transport", false, false, false).clip);
    assert(!muse_failure(MUSE_IN_CALL, "provider_disconnected", false, false, false).clip);
    assert(!muse_failure(MUSE_NOTE_ACCEPTED, "audio_unavailable", true, false, false).fault);
    assert(!muse_failure(MUSE_SENDING, "note_unavailable", true, false, false).fault);
    muse_failure_t tts = muse_failure(MUSE_NOTE_ACCEPTED, "speech_unavailable", true, false, false);
    assert(tts.fault == SERVICE_VOICE && !tts.clip && tts.notice == VOICE_CHECK_CHAT);
    muse_failure_t offline = muse_failure(MUSE_DIALING, "wifi", false, false, false);
    assert(!offline.fault && offline.clip == CLIP_CONNECT);
    assert(!muse_failure(MUSE_IDLE, "call_unavailable", false, false, false).fault);
    assert(!muse_failure(MUSE_NOTE_ACCEPTED, "no_speech", true, false, false).clip);
    const char *silent[] = {"quiet_hours", "busy", "response_removed", "cancelled", "stopped", "ended"};
    for (size_t i = 0; i < sizeof(silent)/sizeof(*silent); ++i) {
        muse_failure_t f = muse_failure(MUSE_DIALING, silent[i], false, false, false);
        assert(!f.clip && !f.fault);
    }
    for (int sent = 0; sent < 2; ++sent) {
        muse_failure_t f = muse_failure(sent ? MUSE_SENDING : MUSE_NOTE_ACCEPTED, "transport", sent, false, false);
        assert(!f.clip && f.notice == VOICE_CHECK_CHAT);
    }

    muse_feedback_t state = {0};
    uint32_t t = UINT32_MAX - 1000;
    assert(!muse_service_failed(&state, t, 1, true));
    assert(!muse_feedback_record(&state, outage, t, 0, true, false));
    assert(!muse_feedback_record(&state, outage, t, 1, true, true));
    assert(!muse_service_failed(&state, t, 1, true));
    assert(muse_feedback_record(&state, outage, t, 1, true, false) == CLIP_CONNECT);
    assert(muse_service_failed(&state, t, 1, true));
    muse_service_recovered(&state, false); // Socket alone cannot prove voice health.
    assert(muse_service_failed(&state, t+44999, 1, true));
    assert(!muse_service_failed(&state, t+45000, 1, true));
    assert(!muse_feedback_record(&state, outage, t+59000, 1, true, false));
    assert(muse_service_failed(&state, t+59000, 1, true));
    assert(!muse_service_failed(&state, t+59001, 1, false));
    assert(muse_feedback_record(&state, link, t+60000, 1, false, false) == CLIP_CONNECT);
    assert(!muse_service_failed(&state, t+60001, 1, true));
    assert(!muse_feedback_record(&state, missed, t+60002, 1, true, false));
    assert(muse_feedback_record(&state, missed, t+66000, 1, true, false) == CLIP_MISSED);
    assert(!muse_feedback_record(&state, link, t+69000, 1, true, false));
    muse_service_recovered(&state, false);
    assert(!muse_service_failed(&state, t+69001, 1, true));
    assert(muse_feedback_record(&state, outage, t+70000, 2, true, false) == CLIP_CONNECT);
    muse_service_recovered(&state, true);
    assert(!muse_service_failed(&state, t+70001, 2, true));
}

static FILE *output(const char *dir, const char *name, const char *version)
{
    if (!dir) return NULL;
    char path[1024];
    int n = snprintf(path, sizeof(path), "%s/%s-%s.pcm", dir, name, version);
    assert(n > 0 && n < (int)sizeof(path));
    FILE *file = fopen(path, "wb");
    assert(file);
    return file;
}

static void check_clip(const char *dir, const char *name, muse_clip_kind_t kind, unsigned trim)
{
    char path[80];
#ifdef SAMMY_PRIVATE_PROMPTS
    snprintf(path, sizeof(path), "private-prompts/%s.ima", name);
#else
    snprintf(path, sizeof(path), "main/%s.ima", name);
#endif
    FILE *file = fopen(path, "rb");
    assert(file);
    uint8_t data[32000];
    size_t bytes = fread(data, 1, sizeof(data), file);
    assert(bytes && feof(file) && bytes % CLIP_BYTES == 0);
    fclose(file);
    FILE *before = output(dir, name, "before"), *after = output(dir, name, "after");
    muse_speech_t level = {0};
    muse_local_t full = { .kind = kind, .clip = {data, data+bytes, trim} }, split = full;
#ifdef SAMMY_PRIVATE_PROMPTS
    assert(trim == 4096);
#else
    assert(trim != 0);
#endif
    uint32_t now = UINT32_MAX-500, deadline = 0;
    int peak = 0, tail = 0;
    for (size_t i = 0; i < bytes; i += CLIP_BYTES) {
        int16_t old[CLIP_FRAMES], pcm[CLIP_FRAMES], partial[CLIP_FRAMES];
        assert(muse_adpcm_unpack(data+i, CLIP_BYTES, old, CLIP_FRAMES) == CLIP_FRAMES);
        muse_output_t prior = muse_speaker_block(&level, old, NULL, CLIP_FRAMES, 32768);
        assert(muse_clip_read(&full, pcm) == CLIP_FRAMES);
        assert(!full.quiet || prior.quiet);
        assert(muse_clip_read(&split, partial) == CLIP_FRAMES);
        muse_clip_advance(&split, 80);
        assert(muse_clip_read(&split, partial+80) == 80);
        assert(!memcmp(pcm, partial, sizeof(pcm)) && full.quiet == split.quiet);
        muse_clip_advance(&split, 80);
        muse_clip_advance(&full, CLIP_FRAMES);
        if (before) {
            assert(fwrite(old, sizeof(old), 1, before) == 1);
            assert(fwrite(pcm, sizeof(pcm), 1, after) == 1);
        }
        for (int j = 0; j < CLIP_FRAMES; ++j)
            if (abs(pcm[j]) > peak) peak = abs(pcm[j]);
        now += 10;
        tail = full.quiet ? tail+10 : 0;
        deadline = muse_echo_deadline(now, deadline, full.quiet);
        assert(deadline-now >= 50 && deadline-now <= 330);
    }
    if (before) { fclose(before); fclose(after); }
    assert(!full.kind && !split.kind && peak > 1000 && peak < 9650);
    if (kind == CLIP_GREETING) {
        assert(tail == 70 || tail == 80);
        assert(deadline-now == (unsigned)(330-tail));
    }
    printf("%-20s %4zu ms, peak %d, quiet tail %d ms\n", name, bytes/CLIP_BYTES*10, peak, tail);
}

int main(int argc, char **argv)
{
    const char *dir = argc > 1 ? argv[1] : NULL;
    check_volume();
    check_feedback();
#define TEST(name, greeting, missed, connect) \
    check_clip(dir, "greeting_" #name, CLIP_GREETING, MUSE_TRIM(greeting)); \
    check_clip(dir, "missed_" #name, CLIP_MISSED, MUSE_TRIM(missed)); \
    check_clip(dir, "connect_" #name, CLIP_CONNECT, MUSE_TRIM(connect));
    MUSE_CLIPS(TEST)
#undef TEST
}
