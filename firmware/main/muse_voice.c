/*
 * Sammy's audio and persistent connection for the Waveshare 1.75C.
 * The ES7210 stereo mix and 80 Hz high-pass are adapted from Meta's
 * muse_audio.c, copyright Meta Platforms, Inc. and affiliates, Apache-2.0.
 * See muse/LICENSE and ../README.md.
 */
#include "muse_voice.h"
#include "family_pair.h"
#include "game_audio.h"
#include "muse_uplink.h"
#include "muse_playout.h"
#include "muse_feedback.h"
#include "muse_volume.h"
#include "muse_socket_tx.h"
#include "muse_socket_rx.h"
#include "esp_random.h"
#include "esp_tls_errors.h"
#include <fcntl.h>
#include <errno.h>
#include "muse/muse_board_audio.h"
#include "muse/muse_adpcm.h"
#include "muse/muse_audio_dma.h"
#include "sammy_wifi.h"
#include "voice_link.h"

#include <stdatomic.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <sys/time.h>
#include "cJSON.h"
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_wifi.h"
#include "lwip/sockets.h"
#include "esp_timer.h"
#include "esp_transport_ssl.h"
#include "esp_transport_ws.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mbedtls/platform_util.h"

enum {
    RATE = 16000, MIC_FRAMES = MUSE_CALL_PERIOD_SAMPLES, DAC_FRAMES = 160, WIRE_BYTES = MUSE_CALL_FRAME_BYTES,
    PICKUP_SAMPLES = RATE * 130/1000, CONNECT_SAMPLES = RATE * 615/1000, NOTE_SAMPLES = RATE * 90, CALL_BUFFER = MUSE_CALL_RING_SAMPLES, PLAY_BUFFER = RATE * 6,
    PREVIEW_SAMPLES = RATE * 60/1000,
    IO_MS = 1500, KEEPALIVE_MS = 20000, DEAD_MS = 60000, WARM_IDLE_MS = 600000,
};

typedef struct {
    char id[VOICE_LINK_TURN_ID_SIZE], reply[96];
    uint32_t epoch, since, capture_generation;
    muse_phase_t phase;
    bool reply_open, ready, end_after_drain, first_audio, check, adpcm, down_adpcm, check_v2, snapshot, lookahead, pcm_check;
    unsigned live_playout;
    bool flow, recovering, recovered;
    uint32_t recovery_start, output_cursor;
    uint32_t note_first_frame_ms, note_dac_ms;
    bool note_muted;
    size_t confirmed;
    bool requested, connection_cue, start_questions, accepting, closing, farewell, heard, note_spoken, working;
    uint32_t previous_epoch, hangup;
    voice_notice_t notice;
    char resumes[9];
    muse_local_t local;
    const char *voice;
    unsigned preview_remaining;
    int64_t local_echo_until_us;
    muse_playout_t playout;
    uint32_t reply_started, last_dac_ms, last_rx_audio;
    uint32_t pressed_at, released_at, last_mic_peak, next_trace_at;
    bool calibration;
    unsigned calibration_peak, calibration_samples, calibration_max_gap;
    uint64_t calibration_squares;
    size_t captured, sent, played, queued;
    int16_t *capture, *play;
    game_display_t game;
    bool game_pending, game_after_playback, game_speech;
    size_t game_boundary;
    uint16_t amplitude, playback_level, pickup_remaining;
    uint32_t echo_until, last_voice_ms;
    muse_live_tail_t tail;
    size_t resumed_end;
    uint32_t resumed_at;
} session_t;

typedef struct {
    unsigned connection, action_connection, mic_bytes, upload_bytes, input_peak, muted_bytes, mic_restarts, mic_failed;
    unsigned speaker_bytes, down_bytes, peak_backlog, server_bytes, signal_samples, silent_samples;
    unsigned close_code, max_write_ms, wire_bytes, packets, blocked, max_loop_ms, max_ack_ms;
    unsigned underruns, max_gap_ms, max_dac_ms, rx_wire, retries, holds, rounds, check_ms, cues, cue_samples;
    int write_error, write_errno, rssi, min_rssi, power_save;
    unsigned free_internal_min, max_rx_gap, chime_dac_ms, greeting_dac_ms, live_ready_ms;
    game_phase_t launched_game;
    const char *end, *link;
    bool check, complete, adpcm, down_adpcm, v2, verified;
} media_stats_t;
static media_stats_t stats;
static session_t s;
static muse_feedback_t feedback;
static game_audio_synth_t game_synth;
_Static_assert(GAME_AUDIO_SAMPLE_RATE == (int)RATE, "Game audio must match the speaker sample rate");

static SemaphoreHandle_t lock, dac_lock;
static TaskHandle_t mic_handle, play_handle;
static bool mic_reading, dac_writing, audio_sleeping;
static atomic_bool resume_failed;
static atomic_uint dac_epoch;
static esp_codec_dev_handle_t mic, speaker;
static atomic_uint activity, chime_ticks;
static atomic_uint volume_q15 = 32768;
static atomic_bool audio_ok;
extern const uint8_t calibration_start[] asm("_binary_device_duplex_ima_start");
extern const uint8_t calibration_end[] asm("_binary_device_duplex_ima_end");

static uint32_t now_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }
static void enter(void) { xSemaphoreTake(lock, portMAX_DELAY); }
static void leave(void) { xSemaphoreGive(lock); }

static bool call_phase(void) { return s.phase == MUSE_DIALING || s.phase == MUSE_IN_CALL; }

typedef struct {
    const char *event;
    char id[VOICE_LINK_TURN_ID_SIZE];
    uint64_t wall_ms;
    uint32_t elapsed_ms, buffer_ms, peak, rms, dac_gap_ms, reply_ms, press_ms, peak_ms, return_ms;
    unsigned samples, uplink_ms, onset_ms;
    bool live;
    int gain;
} voice_trace_t;
static QueueHandle_t traces;

static void trace(const char *event, unsigned peak, unsigned rms, unsigned dac_gap)
{
    if (!call_phase()) return;
    struct timeval tv;
    gettimeofday(&tv, NULL);
    uint32_t now = now_ms();
    voice_trace_t row = {
        .event = event, .wall_ms = (uint64_t)tv.tv_sec*1000+tv.tv_usec/1000,
        .elapsed_ms = now-s.released_at, .buffer_ms = (s.queued-s.played)/16,
        .peak = peak, .rms = rms, .dac_gap_ms = dac_gap,
        .press_ms = s.pressed_at ? now - s.pressed_at : 0,
        .peak_ms = s.last_mic_peak ? now - s.last_mic_peak : 0,
        .reply_ms = now-s.reply_started,
        .return_ms = s.last_voice_ms ? now - s.last_voice_ms : 0,
        .live = s.tail.sound_at != 0, .uplink_ms = now - s.resumed_at,
        .onset_ms = (s.tail.held ? s.tail.held_at : now) - s.last_voice_ms,
    };
    memcpy(row.id, s.id, sizeof(row.id));
    // UART and USB console output can block longer than the I2S DMA reserve.
    // Preserve call counters even when the diagnostic queue cannot keep up.
    xQueueSend(traces, &row, 0);
}

static void trace_task(void *unused)
{
    voice_trace_t row;
    for (;;) {
        if (xQueueReceive(traces, &row, portMAX_DELAY) != pdTRUE) continue;
        if (row.samples) {
            ESP_LOGI("sammy", "voice_calibration mode=%s samples=%u peak=%u rms=%u dac_gap_ms=%u gain_q15=%d",
                     row.event, row.samples, (unsigned)row.peak, (unsigned)row.rms, (unsigned)row.dac_gap_ms, row.gain);
            continue;
        }
        if (row.press_ms && !strcmp(row.event, "first_mic_open"))
            ESP_LOGI("sammy", "voice_timing press_to_first_mic_ms=%u", (unsigned)row.press_ms);
        if (row.return_ms && !strcmp(row.event, "mic_resumed")) {
            ESP_LOGI("sammy", "voice_timing last_voice_to_mic_ms=%u", (unsigned)row.return_ms);
            if (row.live) ESP_LOGI("sammy", "voice_timing live_voice_to_mic_ms=%u live_voice_to_capture_ms=%u",
                                   (unsigned)row.return_ms, row.onset_ms);
        }
        if (!strcmp(row.event, "mic_uplink"))
            ESP_LOGI("sammy", "voice_timing mic_to_uplink_ms=%u", row.uplink_ms);
        if (row.return_ms && !strcmp(row.event, "game_taken"))
            ESP_LOGI("sammy", "voice_timing last_voice_to_game_ms=%u", (unsigned)row.return_ms);
        if (row.peak_ms && !strcmp(row.event, "first_dac_voice"))
            ESP_LOGI("sammy", "voice_timing last_mic_peak_to_dac_ms=%u", (unsigned)row.peak_ms);
        ESP_LOGI("sammy", "voice_trace call=%s event=%s wall_ms=%llu elapsed_ms=%u buffer_ms=%u peak=%u rms=%u dac_gap_ms=%u",
                 row.id, row.event, row.wall_ms, (unsigned)row.elapsed_ms, (unsigned)row.buffer_ms,
                 (unsigned)row.peak, (unsigned)row.rms, (unsigned)row.dac_gap_ms);
        if (!strcmp(row.event, "first_dac_voice"))
            ESP_LOGI("sammy", "voice_timing reply_to_dac_write_ms=%u", (unsigned)row.reply_ms);
    }
}

static bool local_tail(void)
{
    return esp_timer_get_time() < s.local_echo_until_us;
}

static bool call_input_blocked(void)
{
    return s.closing || s.pickup_remaining || s.local.kind || local_tail() || s.reply_open;
}
static bool playback_handoff(void)
{
    // Removing a result is display-only. A live caller can already be
    // asking the next question as the game panel disappears.
    return s.farewell || s.game_speech || (s.game_after_playback && s.game.phase != GAME_OFF);
}
static bool call_mic_muted(uint32_t now)
{
    return playback_handoff() || call_input_blocked() || s.queued != s.played || (int32_t)(s.echo_until-now)>0;
}
static void discard_onset(void)
{
    if (s.tail.held) {
        muse_discard_onset(s.capture, s.captured, s.tail.held);
        stats.muted_bytes += s.tail.held*2;
        s.tail.held = s.tail.quiet_frames = 0;
    }
}
static void discard_tail(void)
{
    discard_onset();
    s.tail = (muse_live_tail_t){0};
}
static void clear_reply(void)
{
    s.reply_open = s.end_after_drain = s.calibration = false;
    s.reply[0] = 0;
    atomic_fetch_add(&dac_epoch, 1);
    s.playback_level = s.last_dac_ms = s.last_voice_ms = 0;
    discard_tail();
    s.playout = (muse_playout_t){0};
    if (dac_lock && !audio_sleeping) {
        xSemaphoreTake(dac_lock, portMAX_DELAY);
        muse_audio_speaker_clear(NULL, 0);
        xSemaphoreGive(dac_lock);
    }
    s.queued = s.played = 0;
}
static void reset(muse_phase_t phase)
{
    s.capture_generation++;
    if (s.phase == MUSE_IN_CALL && !s.check && !s.start_questions && s.heard) {
        s.previous_epoch = s.epoch;
        s.hangup = now_ms();
    }
    s.closing = s.farewell = s.accepting = s.heard = s.working = false;
    s.game_pending = s.game_after_playback = s.game_speech = false;
    s.note_spoken = s.note_muted = false;
    s.note_first_frame_ms = s.note_dac_ms = 0;
    s.pressed_at = s.last_mic_peak = 0;
    s.resumes[0] = 0;
    s.notice = phase == MUSE_ERROR && s.phase == MUSE_NOTE_ACCEPTED ? VOICE_CHECK_CHAT : VOICE_DEFAULT;
    clear_reply();
    s.check = s.adpcm = s.down_adpcm = s.check_v2 = s.snapshot = s.lookahead = s.pcm_check = false;
    s.live_playout = 0;
    s.flow = s.recovering = s.recovered = false;
    s.confirmed = s.output_cursor = 0;
    s.requested = s.connection_cue = s.start_questions = false;
    // A fresh press can cancel local output between the DAC write and
    // its accounting. Exclude the remaining speaker tail from note pre-roll.
    if (s.local.kind >= CLIP_MISSED || s.preview_remaining)
        s.local_echo_until_us = esp_timer_get_time() + MUSE_ECHO_MS * 1000;
    s.local.kind = CLIP_NONE;
    s.preview_remaining = 0;
    s.next_trace_at = 0;
    s.calibration_peak = s.calibration_samples = s.calibration_max_gap = s.calibration_squares = 0;
    s.phase = phase;
    s.captured = s.sent = 0;
    s.resumed_end = 0;
    s.id[0] = 0;
    s.amplitude = s.pickup_remaining = 0;
    s.since = now_ms();
}
static void media_failure(const char *reason)
{
    if (call_phase()) stats.end = reason;
    reset(s.farewell ? MUSE_IDLE : MUSE_ERROR);
}
// Terminal paths only, with the session lock held. reset() invalidates
// pending writes and the old action ID before any local speech can start.
static void fail_action(const char *reason, bool submitted, const char *voice)
{
    bool dialing = s.phase == MUSE_DIALING && !s.check;
    uint32_t epoch = s.epoch;
    bool online = sammy_wifi_online();
    bool paired = epoch && epoch == voice_link_family_epoch() && !voice_link_needs_pairing();
    muse_failure_t failure = muse_failure(s.phase, reason, submitted, s.check, s.closing);
    if (!voice) voice = s.voice;
    reset(MUSE_ERROR);
    s.notice = failure.notice;
    if (!paired) { s.notice = VOICE_PAIR; return; }
    if (s.notice == VOICE_QUIET) family_feedback_pause(epoch);
    if (!online && s.notice == VOICE_DEFAULT) s.notice = VOICE_OFFLINE;
    if (dialing && s.notice != VOICE_QUIET && s.notice != VOICE_OFFLINE) s.notice = VOICE_CALL_FAILED;
    muse_clip_kind_t clip = muse_feedback_record(&feedback, failure, now_ms(), epoch, online && voice_link_clock_ready(),
        family_feedback_quiet(epoch) || atomic_load(&chime_ticks));
    if (clip) muse_clip_start(&s.local, clip, voice ? voice : "marin");
}

// Called under the session lock. Enforce the deadline independently of a
// blocking connect, and again before a send or an incoming ready event.
static void check_dial(void)
{
    if (s.phase != MUSE_DIALING || s.check) return;
    bool online = sammy_wifi_online();
    if (online && !muse_dial_expired(now_ms(), s.since, s.requested)) return;
    stats.end = online ? "timeout" : "wifi";
    fail_action(!online ? "wifi" : s.requested ? "call_unavailable" : "transport", false, NULL);
}

void muse_wake_link(void) { atomic_store(&activity, now_ms()); }
bool muse_audio_ready(void) { return atomic_load(&audio_ok) && !atomic_load(&resume_failed); }

static bool restore_audio(void)
{
    return muse_board_audio_resume() == ESP_OK &&
        esp_codec_dev_set_out_vol(speaker, 100) == ESP_CODEC_DEV_OK &&
        esp_codec_dev_set_in_gain(mic, 30) == ESP_CODEC_DEV_OK;
}

// Both workers mark the entire unlocked I/O interval under the session lock.
// A button, alarm or USB audio request restores the hardware before new work.
bool muse_audio_standby(bool sleep)
{
    if (!atomic_load(&audio_ok)) return false;
    enter();
    if (sleep && !audio_sleeping) {
        if (!muse_idle(s.phase) || s.id[0] || s.check || s.recovering || s.calibration ||
            s.reply_open || s.end_after_drain || s.played != s.queued || s.local.kind ||
            s.pickup_remaining || s.preview_remaining || atomic_load(&chime_ticks) ||
            game_audio_synth_active(&game_synth) || mic_reading || dac_writing) {
            leave();
            return false;
        }
        muse_audio_speaker_clear(NULL, 0);
        audio_sleeping = true;
        // Restore any partially stopped hardware on failure.
        if (muse_board_audio_suspend() != ESP_OK) atomic_store(&resume_failed, true);
    }
    if (audio_sleeping && (!sleep || atomic_load(&resume_failed))) {
        bool restored = restore_audio();
        // A transient microphone format write can fail on wake. Give the
        // idempotent restore one more attempt before rejecting the first
        // action. Keep both workers parked until all settings are restored.
        if (!restored && !sleep) {
            vTaskDelay(1);
            restored = restore_audio();
        }
        atomic_store(&resume_failed, !restored);
        if (restored) {
            audio_sleeping = false;
            xTaskNotifyGive(mic_handle);
            xTaskNotifyGive(play_handle);
        } else ESP_LOGW("sammy", "Audio restore failed");
    }
    bool ok = audio_sleeping == sleep && !atomic_load(&resume_failed);
    leave();
    return ok;
}

void muse_volume(unsigned level)
{
    atomic_store(&volume_q15, muse_level_gain(level));
}

void muse_volume_preview(void)
{
    if (!muse_audio_ready()) return;
    static uint32_t last;
    enter();
    uint32_t now = now_ms();
    if (muse_idle(s.phase) && !s.local.kind && !s.pickup_remaining && !s.calibration &&
        !atomic_load(&chime_ticks) && !game_audio_synth_active(&game_synth) &&
        (!last || now-last >= 250) && !family_feedback_quiet(voice_link_family_epoch())) {
        last = now;
        s.preview_remaining = PREVIEW_SAMPLES;
    }
    leave();
}
void game_audio_start(game_audio_game_t game)
{
    if (!muse_audio_ready()) return;
    enter();
    if (s.local.kind >= CLIP_MISSED || s.preview_remaining) reset(MUSE_IDLE);
    game_audio_synth_start(&game_synth, game);
    leave();
}
void game_audio_effect(game_audio_effect_t effect)
{
    if (!muse_audio_ready()) return;
    enter();
    game_audio_synth_effect(&game_synth, effect);
    leave();
}
void game_audio_end_music(void)
{
    if (!muse_audio_ready()) return;
    enter();
    game_audio_synth_end_music(&game_synth);
    leave();
}
void game_audio_stop(void)
{
    if (!muse_audio_ready()) return;
    enter();
    game_audio_synth_stop(&game_synth);
    leave();
}

void muse_chime(void) { atomic_store(&chime_ticks, 45); }
void muse_cancel(void)
{
    if (!lock) return;
    enter();
    if (call_phase()) stats.end = "cancelled";
    reset(MUSE_IDLE);
    leave();
}
bool muse_end_call(void)
{
    if (!lock) return false;
    enter();
    bool active = call_phase() && !s.check;
    if (active) {
        stats.end = "usb_end";
        reset(MUSE_IDLE);
    }
    leave();
    return active;
}
void muse_talk_down(uint32_t pressed_at)
{
    if (!lock || !muse_audio_ready()) return;
    muse_wake_link();
    enter();
    if (call_phase()) {
        stats.end = "button";
        reset(MUSE_IDLE);
    } else {
        reset(MUSE_PRESSED);
        s.pressed_at = pressed_at;
        s.epoch = voice_link_family_epoch();
        s.voice = voice_link_family_voice();
        if (s.epoch && !voice_link_needs_pairing()) voice_link_new_turn_id(s.id);
    }
    leave();
}
void muse_talk_hold(void)
{
    if (!lock) return;
    enter();
    if (s.phase == MUSE_PRESSED) {
        if (s.id[0]) {
            s.phase = MUSE_RECORDING;
            stats = (media_stats_t){ .connection=stats.connection, .link=stats.link };
        }
        else reset(MUSE_ERROR);
    }
    leave();
}
static void dial_call(uint32_t released_at, bool questions)
{
    s.capture_generation++; // Never carry note pre-roll into a call.
    stats = (media_stats_t){ .connection=stats.connection, .action_connection=stats.connection, .end="dialing", .link=stats.link };
    s.accepting = false;
    s.phase = MUSE_DIALING;
    s.released_at = released_at;
    s.since = now_ms();
    s.captured = s.sent = 0;
    s.start_questions = questions;
    trace("button_release",0,0,0);
    check_dial();
}

bool muse_start_call(bool questions)
{
    if (!muse_audio_ready()) return false;
    enter();
    bool ok = muse_idle(s.phase) &&
        sammy_wifi_online() && voice_link_family_epoch() && !voice_link_needs_pairing();
    if (ok) {
        reset(MUSE_DIALING);
        s.epoch = voice_link_family_epoch();
        s.voice = voice_link_family_voice();
        voice_link_new_turn_id(s.id);
        dial_call(now_ms(), questions);
        muse_wake_link();
    }
    leave();
    return ok;
}

void muse_finish_game(game_phase_t program, bool opened)
{
    enter();
    if (call_phase()) {
        stats.end = opened ? "game_started" : "game_unavailable";
        stats.launched_game = program;
    }
    if (opened) reset(MUSE_IDLE);
    else {
        reset(MUSE_ERROR);
        s.notice = VOICE_GAME_UNAVAILABLE;
    }
    leave();
}

void muse_talk_up(bool held, uint32_t released_at)
{
    if (!lock) return;
    enter();
    if (s.phase == MUSE_PRESSED || s.phase == MUSE_RECORDING) {
        if (!s.id[0]) reset(MUSE_ERROR);
        else if (held) {
            s.phase = MUSE_SENDING;
            s.released_at = released_at;
            ESP_LOGI("sammy", "voice_note capture_ms=%u reason=released", (unsigned)(s.captured / 16));
        }
        else dial_call(released_at, false);
        s.since = now_ms();
    }
    leave();
}
bool muse_start_check(bool pcm)
{
    if (!muse_audio_ready()) return false;
    enter();
    bool ok = s.ready && !s.id[0] && voice_link_family_epoch() && !voice_link_needs_pairing();
    if (ok) {
        reset(MUSE_DIALING);
        s.epoch = voice_link_family_epoch();
        s.check = true;
        s.pcm_check = pcm;
        s.released_at = now_ms();
        voice_link_new_turn_id(s.id);
        stats = (media_stats_t){ .connection=stats.connection, .action_connection=stats.connection, .end="dialing", .link=stats.link, .check=true };
        muse_wake_link();
    }
    leave();
    return ok;
}

bool muse_connect_check(void)
{
    if (!muse_audio_ready()) return false;
    enter();
    bool ok = s.phase == MUSE_IDLE && !s.calibration && !s.pickup_remaining &&
              !s.preview_remaining && !atomic_load(&chime_ticks);
    if (ok) {
        s.connection_cue = true;
        s.pickup_remaining = CONNECT_SAMPLES;
    }
    leave();
    return ok;
}

bool muse_local_check(void)
{
    enum { BLOCK_BYTES=324, BLOCK_SAMPLES=640, PHRASE_BLOCKS=150 };
    if (!muse_audio_ready() || (size_t)(calibration_end-calibration_start)<PHRASE_BLOCKS*BLOCK_BYTES) return false;
    enter();
    if (s.phase != MUSE_IDLE || s.calibration || s.pickup_remaining ||
        s.preview_remaining || atomic_load(&chime_ticks)) { leave(); return false; }
    clear_reply();
    for (size_t i=0; i<PHRASE_BLOCKS; ++i) {
        if (muse_adpcm_unpack(calibration_start+i*BLOCK_BYTES, BLOCK_BYTES, s.play+i*BLOCK_SAMPLES, BLOCK_SAMPLES)
            != BLOCK_SAMPLES) { leave(); return false; }
    }
    s.queued = PHRASE_BLOCKS*BLOCK_SAMPLES;
    s.calibration = true;
    s.calibration_peak = s.calibration_samples = s.calibration_max_gap = s.calibration_squares = 0;
    leave();
    return true;
}

void muse_call_stats(char *buf, size_t size)
{
    if (!lock) { snprintf(buf, size, "unavailable"); return; }
    enter();
    media_stats_t d = stats;
    bool idle = s.ready && !s.id[0] && s.phase == MUSE_IDLE;
    leave();
    snprintf(buf, size, "gen=%u/%u test=%u end=%s link=%s close=%u mic=%u peak=%u mute=%u tx=%u qmax=%u write=%u rx=%u dac=%u peer=%u sig=%u zero=%u result=%u idle=%u codec=%s wire=%u pkts=%u blocked=%u gap=%u down=%s rxwire=%u under=%u under_ms=%u retries=%u werr=%d errno=%d v2=%u dacgap=%u holds=%u rounds=%u elapsed=%u cues=%u cue_samples=%u rssi=%d min_rssi=%d ps=%d mem=%u rxgap=%u snapshot=%u mic_reset=%u mic_fail=%u",
             d.action_connection, d.connection, d.check, d.end ? d.end : "none", d.link ? d.link : "none", d.close_code,
             d.mic_bytes, d.input_peak, d.muted_bytes, d.upload_bytes, d.peak_backlog, d.max_write_ms, d.down_bytes,
             d.speaker_bytes, d.server_bytes, d.signal_samples, d.silent_samples, d.complete, idle, d.adpcm ? "ima" : "pcm", d.wire_bytes, d.packets, d.blocked, d.max_loop_ms,
             d.down_adpcm ? "ima" : "pcm",d.rx_wire,d.underruns,d.max_gap_ms,d.retries,d.write_error,d.write_errno,d.v2,d.max_dac_ms,d.holds,d.rounds,d.check_ms,d.cues,d.cue_samples,d.rssi,d.min_rssi,d.power_save,d.free_internal_min,d.max_rx_gap,d.verified,d.mic_restarts,d.mic_failed);
}
muse_view_t muse_view(void)
{
    if (!muse_audio_ready()) return (muse_view_t){ .phase = MUSE_ERROR };
    enter();
    uint32_t now = now_ms();
    bool speaking = s.last_dac_ms && now-s.last_dac_ms <= 30;
    bool transition = playback_handoff();
    if (transition && s.tail.sound_at && now-s.tail.sound_at > 30) speaking = false;
    muse_view_t view = { .phase = s.phase, .connected = s.ready, .check = s.check, .speaking = speaking,
        .notice = s.notice,
        .feedback = s.local.kind >= CLIP_MISSED,
        .service_failed = feedback.fault &&
            muse_service_failed(&feedback, now, voice_link_family_epoch(), sammy_wifi_online()) &&
            !family_feedback_quiet(feedback.epoch),
        .note_spoken = s.note_spoken,
        .working = s.working && !s.closing && !transition,
        .microphone = s.accepting && (s.phase == MUSE_RECORDING ||
            (s.phase == MUSE_IN_CALL && !s.check && !call_mic_muted(now))),
        .amplitude = speaking ? s.playback_level : s.phase == MUSE_PRESSED ? 0 : s.amplitude };
    memcpy(view.resumes, s.resumes, sizeof(view.resumes));
    leave();
    return view;
}
static void mic_task(void *unused)
{
    int16_t stereo[MIC_FRAMES * 2], mono[MIC_FRAMES];
    float x1 = 0, y1 = 0;
    bool primed = false;
    uint32_t generation = 0;
    muse_mic_clock_t clock = {0};
    for (;;) {
        enter();
        if (audio_sleeping) {
            primed = false;
            leave();
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        // A stalled Wi-Fi join or TLS handshake must not extend recording.
        if (s.recovering && (now_ms() - s.recovery_start >= MUSE_REJOIN_MS ||
                             voice_link_family_epoch() != s.epoch)) {
            stats.end = "link_lost";
            fail_action("transport", false, NULL);
        }
        check_dial();
        bool call_capture = s.phase == MUSE_IN_CALL;
        bool wanted = ((s.phase == MUSE_PRESSED || s.phase == MUSE_RECORDING) &&
                       s.id[0] && s.captured < NOTE_SAMPLES && !local_tail()) || call_capture;
        if (generation != s.capture_generation) {
            generation = s.capture_generation;
            primed = false;
        }
        mic_reading = wanted;
        leave();
        if (!wanted) {
            x1 = y1 = 0;
            primed = false;
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        // The stopped reader can have two queued 10 ms DMA buffers and a
        // partially consumed buffer. Drop their contents on every new press.
        bool complete = muse_board_mic_read(stereo, sizeof(stereo));
        if (!primed) {
            x1 = y1 = 0;
            complete = complete && muse_board_mic_read(stereo, MIC_FRAMES * sizeof(int16_t));
            clock = (muse_mic_clock_t){ .since = now_ms() };
            primed = true;
            if (complete) continue;
        }
        muse_mic_result_t result = muse_mic_period(&clock, now_ms(), complete);
        if (result != MIC_OK) {
            enter();
            if (generation == s.capture_generation && (call_phase() || s.phase == MUSE_PRESSED || s.phase == MUSE_RECORDING)) {
                s.accepting = false;
                s.amplitude = 0;
                x1 = y1 = 0;
                stats.mic_restarts = 1;
                if (result == MIC_FAILED || muse_board_mic_restart() != ESP_OK) {
                    stats.mic_failed = 1;
                    media_failure("mic_stalled");
                    s.notice = VOICE_MIC_FAILED;
                }
            }
            leave();
            continue;
        }
        unsigned peak = 0;
        uint64_t energy = 0;
        for (size_t i = 0; i < MIC_FRAMES; ++i) {
            float x = 0.5f * (stereo[i*2] + stereo[i*2+1]);
            float y = 0.96954f * (y1 + x - x1);
            x1 = x;
            y1 = y;
            mono[i] = (int16_t)fmaxf(-32768, fminf(32767, y));
            unsigned level = abs(mono[i]);
            if (level > peak) peak = level;
            energy += mono[i] * mono[i];
        }
        enter();
        if (generation != s.capture_generation) { leave(); continue; }
        if (call_capture && call_phase()) {
            uint32_t now = now_ms();
            bool safe = s.tail.sound_at && muse_live_recovered(&s.tail, now, muse_quiet_block(peak, energy, MIC_FRAMES)) &&
                !call_input_blocked();
            if (safe && s.queued == s.played && (int32_t)(s.echo_until-now) > 0) {
                trace("echo_recovered", peak, (unsigned)sqrtf((float)energy/MIC_FRAMES), 0);
                s.echo_until = now;
            }
            bool mute = call_mic_muted(now);
            stats.mic_bytes += sizeof(mono);
            if (peak > stats.input_peak) stats.input_peak = peak;
            // Hold unacknowledged samples until the gateway confirms them.
            // Older gateways retain the original six-second queue.
            size_t pending = s.captured - (s.flow ? s.confirmed : s.sent);
            bool space = pending + MIC_FRAMES <= (s.flow ? CALL_BUFFER : MUSE_LEGACY_RING_SAMPLES);
            s.accepting = !mute && space;
            // Only verified digital padding remains. Keep at most one IMA
            // packet behind the transmit cursor while waiting for a possible
            // continuation. A new reply, stop or gap turns it back into zeros.
            // The echo can recover during a handoff. Keep sending silence
            // without saving an onset during a launch or farewell.
            bool hold = safe && !playback_handoff() && space && !s.accepting && s.tail.held < MUSE_ADPCM_MAX_SAMPLES;
            if (hold) {
                if (!s.tail.held) s.tail.held_at = now;
                s.tail.held += MIC_FRAMES;
            } else if (s.tail.held && (!safe || !s.accepting)) discard_onset();
            if (mute && !hold) stats.muted_bytes += sizeof(mono);
            // Diagnostic proxy only. Never use this level for turn detection.
            if (s.accepting && !s.check && peak >= 512) s.last_mic_peak = now_ms();
            if (s.accepting && !s.check && !s.heard) {
                s.heard = true;
                trace("first_mic_open", peak, 0, 0);
            }
            if (s.accepting && s.last_voice_ms) {
                trace("mic_resumed", peak, 0, 0);
                if (s.flow && s.tail.sound_at) {
                    s.resumed_end = s.captured - s.tail.held + MIC_FRAMES;
                    s.resumed_at = now;
                }
                s.last_voice_ms = 0;
            }
            if (s.accepting && s.tail.sound_at) s.tail = (muse_live_tail_t){0};
            if (!space) {
                media_failure("mic_overrun");
            } else {
                muse_call_samples(mono, MIC_FRAMES, mute && !hold, s.check);
                memcpy(s.capture + s.captured % CALL_BUFFER, mono, sizeof(mono));
                s.captured += MIC_FRAMES;
                unsigned backlog = (pending + MIC_FRAMES) * 2;
                if (backlog > stats.peak_backlog) stats.peak_backlog = backlog;
                s.amplitude = mute ? 0 : peak;
            }
        } else if (s.phase == MUSE_PRESSED || s.phase == MUSE_RECORDING) {
            if (s.phase == MUSE_RECORDING) stats.mic_restarts = clock.retried;
            s.accepting = true;
            memcpy(s.capture + s.captured, mono, sizeof(mono));
            s.captured += MIC_FRAMES;
            unsigned backlog = (s.captured - (s.flow ? s.confirmed : s.sent)) * 2;
            if (backlog > stats.peak_backlog) stats.peak_backlog = backlog;
            s.amplitude = peak;
            if (s.captured == NOTE_SAMPLES) {
                s.phase = MUSE_SENDING;
                s.released_at = s.since = now_ms();
                s.amplitude = 0;
                ESP_LOGI("sammy", "voice_note capture_ms=%u reason=limit", NOTE_SAMPLES / 16);
            }
        }
        leave();
    }
}

// Quiet ascending pickup, with a short attack/release on each note.
static int pickup_sample(unsigned at)
{
    unsigned start = at < 960 ? 0 : 960;
    unsigned length = start ? PICKUP_SAMPLES-start : 800;
    unsigned i = at-start;
    if (i >= length) return 0;
    unsigned edge = i < length-1-i ? i : length-1-i;
    float envelope = edge < 80 ? (float)edge/80 : 1;
    float frequency = start ? 825 : 550;
    return (int)(1900*envelope*sinf(6.2831853f*frequency*i/RATE));
}

// Two groups of three soft, rising notes. Ramp both ends of each note.
static int connection_sample(unsigned at)
{
    static const unsigned frequencies[] = {523, 659, 784};
    unsigned ms = at / 16;
    unsigned within = ms < 350 ? ms : ms-350;
    unsigned note = within / 85;
    unsigned offset = at - (ms < 350 ? 0 : 350*16) - note*85*16;
    if (note >= 3 || offset >= 60*16) return 0;
    unsigned edge = offset < 60*16-1-offset ? offset : 60*16-1-offset;
    float envelope = edge < 160 ? (float)edge/160 : 1;
    return (int)(3300*envelope*sinf(6.2831853f*frequencies[note]*offset/RATE));
}

// The caller reserves the frame count with muse_audio_tx_note_begin under dac_lock.
static bool write_speaker(int16_t *stereo, const int16_t *mono, size_t frames)
{
    if (esp_codec_dev_write(speaker, stereo, frames * 4) != ESP_CODEC_DEV_OK) return false;
    muse_audio_tx_note_write(mono, frames, false);
    return true;
}

static void play_task(void *unused)
{
    int16_t stereo[DAC_FRAMES * 2];
    muse_speech_t level = {0};
    unsigned level_epoch = 0;
    uint32_t last_speech = 0;
    for (;;) {
        int16_t mono[DAC_FRAMES];
        enter();
        dac_writing = false;
        if (audio_sleeping) {
            leave();
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        if (s.id[0] && s.epoch != voice_link_family_epoch()) reset(MUSE_ERROR);
        if (s.local.kind >= CLIP_MISSED && (s.epoch != voice_link_family_epoch() ||
            voice_link_needs_pairing() || family_feedback_quiet(s.epoch) || atomic_load(&chime_ticks)))
            reset(MUSE_IDLE);
        if (s.preview_remaining && (family_feedback_quiet(voice_link_family_epoch()) || atomic_load(&chime_ticks)))
            s.preview_remaining = 0;
        const bool local_pending = s.local.kind != CLIP_NONE;
        size_t count = s.queued - s.played;
        // Only this task advances played. Retire verified padding in order
        // so the playback ACK includes it without changing the receive cursor.
        size_t trim = muse_live_trim(&s.tail, s.reply_open, count, now_ms());
        if (trim) {
            if (trim == count) trace("tail_trim", 0, 0, 0);
            s.played += trim;
            s.last_dac_ms = 0;
            leave();
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        bool spoke = stats.speaker_bytes != 0;
        size_t start = s.live_playout == 3 ? muse_live_v3_start(spoke, stats.underruns) :
            s.live_playout == 2 ? muse_live_playout_start(spoke) : s.lookahead ? MUSE_PLAYOUT_START : 16*320;
        size_t restart = s.live_playout == 3 ? muse_live_v3_restart(stats.underruns) :
            s.live_playout == 2 ? MUSE_LIVE_PLAYOUT_RESTART : s.lookahead ? MUSE_PLAYOUT_RESTART : 16*640;
        if (local_pending || !muse_playout_poll(&s.playout, count, s.reply_open, start, restart, now_ms())) count = 0;
        if (count && s.playout.starved) {
            // A later sample proves that the empty ring interrupted real speech.
            if (call_phase()) {
                stats.underruns++;
                uint32_t gap = now_ms()-s.playout.empty_at;
                if (gap > stats.max_gap_ms) stats.max_gap_ms = gap;
                trace("dac_rebuffer",0,0,gap);
            }
            s.playout.starved = false;
        }
        if (count > DAC_FRAMES) count = DAC_FRAMES;
        if (!count && !local_pending && !s.reply_open && s.queued == s.played) s.last_dac_ms = 0;
        bool is_reply = count != 0;
        unsigned pickup = s.pickup_remaining;
        unsigned chime = atomic_load(&chime_ticks);
        const bool connection = s.connection_cue;
        if (!count && pickup) count = pickup < DAC_FRAMES ? pickup : DAC_FRAMES;
        muse_clip_kind_t local = CLIP_NONE;
        bool local_quiet = false;
        if (!count && local_pending) {
            count = muse_clip_read(&s.local, mono);
            local = s.local.kind;
            local_quiet = s.local.quiet;
        }
        if (!count && chime) count = DAC_FRAMES;
        unsigned preview = !count ? s.preview_remaining : 0;
        if (preview) count = preview < DAC_FRAMES ? preview : DAC_FRAMES;
        bool game_can_play = muse_idle(s.phase);
        if (!count && game_can_play && !s.end_after_drain && !s.reply_open &&
            s.queued == s.played && game_audio_synth_active(&game_synth)) {
            // Reserve only the space available in this DMA descriptor so the synth
            // advances by exactly the number of samples sent to the speaker.
            xSemaphoreTake(dac_lock, portMAX_DELAY);
            size_t frames = muse_audio_tx_note_begin(DAC_FRAMES);
            game_audio_synth_render(&game_synth, mono, frames);
            int gain = (int)atomic_load(&volume_q15);
            dac_writing = true;
            leave();
            muse_speaker_block(NULL, mono, stereo, frames, gain);
            bool ok = write_speaker(stereo, mono, frames);
            xSemaphoreGive(dac_lock);
            if (!ok) {
                ESP_LOGW("sammy", "Game speaker write failed");
                game_audio_stop();
            }
            continue;
        }
        unsigned epoch = atomic_load(&dac_epoch);
        bool speech = is_reply && !s.calibration && !s.check;
        int gain = (int)atomic_load(&volume_q15);
        for (size_t i = 0; !local && i < count; ++i) {
            int sample = 0;
            if (is_reply) sample = s.play[(s.played+i) % PLAY_BUFFER];
            else if (preview) sample = connection_sample(85*16 + PREVIEW_SAMPLES-preview+i);
            else if (pickup) sample = connection ? connection_sample(CONNECT_SAMPLES-pickup+i) :
                pickup_sample(PICKUP_SAMPLES-pickup+i);
            else if (chime)
                sample = (int)(4200*sinf(i*(chime > 22 ? 0.392699f : 0.314159f)));
            mono[i] = sample;
        }
        if (!count && s.end_after_drain && !s.farewell && !s.game_after_playback && (int32_t)(now_ms()-s.echo_until) >= 0) {
            // Let the screen settle only after a normal, audible finish.
            // The next press can start immediately.
            bool spoke = s.note_spoken;
            reset(MUSE_IDLE);
            s.note_spoken = spoke;
        }
        dac_writing = count != 0;
        leave();
        if (!count) {
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        // A review stop waits for at most the in-progress DMA write, then
        // clears the hardware buffers. Never hold the session lock through I/O.
        xSemaphoreTake(dac_lock, portMAX_DELAY);
        bool current = epoch == atomic_load(&dac_epoch);
        bool ok = true;
        muse_output_t output = {0};
        if (current) {
            if (speech) {
                uint32_t now = now_ms();
                if (level_epoch != epoch || now - last_speech > 500) level = (muse_speech_t){0};
                level_epoch = epoch;
                last_speech = now;
            }
            count = muse_audio_tx_note_begin(count);
            output = muse_speaker_block(speech ? &level : NULL, mono, stereo, count, gain);
            ok = write_speaker(stereo, mono, count);
        }
        xSemaphoreGive(dac_lock);
        enter();
        if (current && epoch == atomic_load(&dac_epoch)) {
            if (!ok) {
                media_failure("dac_write");
            } else {
                unsigned peak = output.peak;
                uint64_t sum_squares = output.squares;
                if (is_reply) {
                    s.played += count;
                    uint32_t written_at = now_ms();
                    unsigned gap = s.last_dac_ms ? written_at-s.last_dac_ms : 0;
                    if (call_phase()) {
                        stats.speaker_bytes += count * 2;
                        if (gap > stats.max_dac_ms) stats.max_dac_ms = gap;
                    }
                    s.last_dac_ms = written_at;
                    if (s.calibration || s.check) {
                        if (peak > s.calibration_peak) s.calibration_peak = peak;
                        if (gap > s.calibration_max_gap) s.calibration_max_gap = gap;
                        s.calibration_squares += sum_squares;
                        s.calibration_samples += count;
                        if (s.calibration_samples==RATE*6) {
                            voice_trace_t row = {
                                .event = s.calibration ? "local" : "socket", .samples = s.calibration_samples,
                                .peak = s.calibration_peak, .rms = sqrtf((float)s.calibration_squares/s.calibration_samples),
                                .dac_gap_ms = s.calibration_max_gap, .gain = gain,
                            };
                            xQueueSend(traces, &row, 0);
                            s.calibration = false;
                        }
                    }
                    if (s.first_audio && output.raw_peak >= 64) {
                        s.first_audio = false;
                        if (s.phase == MUSE_NOTE_ACCEPTED && !s.note_spoken) {
                            s.note_spoken = true;
                            muse_service_recovered(&feedback, true);
                            s.note_dac_ms = written_at - s.released_at;
                            s.note_muted = gain == 0;
                        }
                        trace("first_dac_voice",peak,(unsigned)sqrtf((float)sum_squares/count),gap);
                        s.last_mic_peak = 0;
                        s.next_trace_at = written_at+500;
                    } else if (call_phase() && (gap > 25 || (int32_t)(written_at-s.next_trace_at)>=0)) {
                        trace("dac_write",peak,(unsigned)sqrtf((float)sum_squares/count),gap);
                        s.next_trace_at = written_at+500;
                    }
                } else if (local) {
                    s.last_dac_ms = now_ms();
                    if (local == CLIP_GREETING && !stats.greeting_dac_ms) {
                        stats.greeting_dac_ms = s.last_dac_ms - s.released_at;
                        trace("greeting_dac", peak, 0, 0);
                    }
                    muse_clip_advance(&s.local, count);
                } else if (preview) {
                    s.preview_remaining -= count;
                } else if (!pickup) atomic_fetch_sub(&chime_ticks, 1);
                if (pickup && !is_reply) {
                    unsigned total = connection ? CONNECT_SAMPLES : PICKUP_SAMPLES;
                    unsigned played = count < pickup ? count : pickup;
                    if (pickup == total) {
                        stats.cues++;
                        if (connection && call_phase()) {
                            stats.chime_dac_ms = now_ms()-s.released_at;
                            trace("connect_chime_dac",peak,0,0);
                        }
                    }
                    stats.cue_samples += played;
                    s.pickup_remaining -= played;
                    if (!s.pickup_remaining && connection && !call_phase()) {
                        voice_trace_t row = {.event="connect", .samples=total, .gain=gain};
                        xQueueSend(traces, &row, 0);
                        s.connection_cue = false;
                    }
                } else if (is_reply && connection) {
                    // Real speech takes precedence, so do not resume the cue after it.
                    s.pickup_remaining = 0;
                }
                s.playback_level = peak;
                uint32_t now = now_ms();
                bool live = is_reply && speech && call_phase();
                if (live) muse_live_written(&s.tail, output.raw_peak, now);
                bool greeting = local == CLIP_GREETING;
                bool quiet_tail = (live && output.quiet) || (greeting && local_quiet);
                if ((live || greeting) && !quiet_tail) s.last_voice_ms = now;
                if (preview || local >= CLIP_MISSED)
                    s.local_echo_until_us = esp_timer_get_time() + MUSE_ECHO_MS * 1000;
                else s.echo_until = pickup && !is_reply ? now + 80 :
                    muse_echo_deadline(now, s.echo_until, quiet_tail);
            }
        }
        leave();
    }
}

typedef struct {
    char id[VOICE_LINK_TURN_ID_SIZE];
    bool call, submitted, pong, snapshot, start_questions;
    bool supports_flow, supports_notes, resuming;
    uint32_t last_ack;
    size_t play_received, play_confirmed;
    uint8_t pong_data[125];
    size_t pong_len, pcm_bytes, payload_bytes;
    unsigned hold_count;
    uint32_t hold_until;
    muse_uplink_t uplink;
    muse_ws_frame_t tx;
    muse_ws_rx_t rx;
    int16_t decoded[MUSE_ADPCM_MAX_SAMPLES];
} wire_t;

static bool frame(wire_t *wire, int op, const void *data, size_t size)
{
    uint8_t mask[4];
    esp_fill_random(mask, sizeof(mask));
    return muse_ws_frame_begin(&wire->tx, op, data, size, mask, now_ms());
}

static bool control(wire_t *wire, const char *kind, const char *id)
{
    char json[320];
    bool pcm_check = !strcmp(kind, "call.check.pcm");
    bool check = pcm_check || !strcmp(kind, "call.check");
    bool note = wire->supports_notes && !strcmp(kind, "note.start");
    bool negotiate = note || check || !strcmp(kind, "call.start");
    const char *uplink = negotiate ? ",\"uplink\":\"ima-adpcm-v1\"" : "";
    const char *downlink = !negotiate ? "" : note ? ",\"downlink\":\"ima-adpcm-v1\"" : pcm_check
        ? ",\"downlink\":\"pcm16\",\"livePlayout\":3"
        : ",\"downlink\":\"ima-adpcm-v1\",\"livePlayout\":3,\"downlinkFrameSamples\":1280";
    const bool action = !strcmp(kind, "call.start") || !strcmp(kind, "note.start");
    const char *programs = action ? ",\"programs\":[\"sammy_swims\",\"sammy_hoops\"]" : "";
    const char *start_game = action && wire->start_questions ? ",\"startGame\":\"twenty_questions\"" : "";
    const char *flow = note || (wire->supports_flow && !strcmp(kind, "call.start")) ? ",\"mediaFlow\":1" : "";
    int n = snprintf(json, sizeof(json), "{\"type\":\"%s\",\"id\":\"%s\"%s%s%s%s%s%s%s}",
                     pcm_check ? "call.check" : kind, id, uplink, downlink, programs, start_game, flow,
                     !strcmp(kind, "call.start") ? ",\"workState\":true,\"endAfterPlayback\":true" : "",
                     check ? ",\"checkVersion\":2,\"checkSnapshot\":true" : "");
    return n > 0 && n < sizeof(json) && frame(wire, WS_TRANSPORT_OPCODES_TEXT, json, n);
}
static const char *field(cJSON *msg, const char *name)
{
    const char *str = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(msg, name));
    return str ? str : "";
}
static game_display_t read_game(cJSON *object)
{
    const char *phase = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(object, "gamePhase"));
    const char *text = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(object, "gameText"));
    double count = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(object, "gameCount"));
    game_display_t game = {0};
    if (!phase || !text || !*text || strlen(text) >= sizeof(game.text) ||
        !(count >= 0 && count <= 20) || count != (unsigned)count) return game;
    for (const char *p = text; *p; ++p) if (*p < 32 || *p > 126) return game;
    static const char *const phases[] = {"", "ready", "playing", "guess", "reveal", "won", "ended"};
    for (unsigned i = GAME_READY; i <= GAME_ENDED; ++i) {
        if (strcmp(phase, phases[i]) == 0) {
            game.phase = (game_phase_t)i;
            game.count = (unsigned)count;
            memcpy(game.text, text, strlen(text) + 1);
            break;
        }
    }
    return game;
}

bool muse_take_game(game_display_t *game)
{
    if (!lock) return false;
    enter();
    if (s.epoch != voice_link_family_epoch() || s.phase == MUSE_ERROR || s.phase == MUSE_REMOVED ||
        (!call_phase() && s.game.phase >= GAME_READY && s.game.phase <= GAME_ENDED))
        s.game_pending = s.game_after_playback = false;
    // The next Live phrase is the ready instructions. Never wait for that
    // second phrase to finish to show the question screen.
    bool instructions = s.game.phase == GAME_READY && s.played > s.game_boundary;
    bool ok = s.game_pending && (!s.game_after_playback || instructions ||
        muse_handoff_ready(s.reply_open, s.queued-s.played, s.echo_until, s.tail.sound_at, now_ms()));
    if (ok) {
        trace("game_taken", 0, 0, 0);
        *game = s.game;
        s.game_pending = false;
        if (game->phase == GAME_OFF) s.start_questions = false;
        // Local programs keep the gate closed through screen creation.
        if (game->phase != GAME_SWIMS && game->phase != GAME_HOOPS) s.game_after_playback = false;
    }
    leave();
    return ok;
}

static const char *peer_reason(const char *reason, const char *fallback)
{
    static const char *const known[] = {"check_incomplete", "check_bad_cadence", "check_invalid_pcm", "check_unavailable",
        "check_timeout", "response_removed", "disconnected", "ended", "provider_error", "playback_overrun", "device_unavailable",
        "quiet_hours", "provider_disconnected", "call_unavailable", "call_timeout", "context_changed", "playback_unavailable"};
    for (size_t i = 0; i < sizeof(known)/sizeof(known[0]); i++)
        if (!strcmp(reason, known[i])) return known[i];
    return fallback;
}

static bool handle_frame(wire_t *wire, uint8_t *buf, int n, int op)
{
    if (op == WS_TRANSPORT_OPCODES_PING) {
        if (n > sizeof(wire->pong_data)) return false;
        // RFC 6455 allows responding to just the most recent outstanding ping.
        memcpy(wire->pong_data, buf, n);
        wire->pong_len = n;
        wire->pong = true;
        return true;
    }
    if (op == WS_TRANSPORT_OPCODES_PONG) return true;
    if (op == WS_TRANSPORT_OPCODES_CLOSE) {
        enter();
        stats.close_code = n < 2 ? 0 : ((unsigned)buf[0] << 8) | buf[1];
        leave();
        return false;
    }
    if (op == WS_TRANSPORT_OPCODES_BINARY) {
        enter();
        const uint8_t *pcm = buf;
        size_t samples = n / 2;
        if (s.reply_open && s.epoch != voice_link_family_epoch()) reset(MUSE_ERROR);
        if (s.reply_open) {
            if (s.down_adpcm) {
                samples = muse_adpcm_unpack(buf, n, wire->decoded, MUSE_ADPCM_MAX_SAMPLES);
                pcm = (const uint8_t *)wire->decoded;
            } else if (n % 2) samples = 0;
            if (!samples) { leave(); return false; }
            if (s.queued - s.played + samples > PLAY_BUFFER) {
                media_failure("speaker_overrun");
            } else {
                size_t pos = s.queued % PLAY_BUFFER;
                size_t first = samples < PLAY_BUFFER-pos ? samples : PLAY_BUFFER-pos;
                memcpy(s.play+pos, pcm, first*2);
                memcpy(s.play, pcm+first*2, (samples-first)*2);
                s.queued += samples;
                if (s.phase == MUSE_IN_CALL && !s.check && s.live_playout == 3 && s.flow)
                    muse_live_received(&s.tail, wire->decoded, samples);
                if (!wire->play_received && s.phase == MUSE_NOTE_ACCEPTED)
                    s.note_first_frame_ms = now_ms() - s.released_at;
                wire->play_received += samples;
                if (s.flow && call_phase()) s.output_cursor++;
                if (call_phase()) {
                    uint32_t now = now_ms();
                    if (!s.last_rx_audio) trace("first_board_frame",0,0,0);
                    if (s.last_rx_audio && now-s.last_rx_audio > stats.max_rx_gap)
                        stats.max_rx_gap = now-s.last_rx_audio;
                    s.last_rx_audio = now;
                    stats.down_bytes += samples*2;
                    stats.rx_wire += n;
                }
            }
        }
        leave();
        return true;
    }
    if (op != WS_TRANSPORT_OPCODES_TEXT) return false;
    buf[n] = 0;
    cJSON *msg = cJSON_ParseWithLength((char *)buf, n+1);
    if (!msg) return false;
    const char *type = field(msg, "type"), *id = field(msg, "id"), *reply = field(msg, "replyId");
    enter();
    check_dial();
    if (!strcmp(type, "ready")) {
        wire->supports_flow = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "mediaFlow")) == 1;
        wire->supports_notes = wire->supports_flow && !strcmp(field(msg,"noteCodec"),"ima-adpcm-v1");
        if (wire->resuming && s.recovering && !strcmp(s.id,wire->id)) {
            double samples = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "samples"));
            if (!wire->supports_flow || strcmp(field(msg,"resumed"),s.id) || s.epoch != voice_link_family_epoch() ||
                now_ms()-s.recovery_start >= MUSE_REJOIN_MS ||
                !muse_resume_position(samples,s.confirmed,s.sent,s.captured)) {
                stats.end = "link_lost";
                fail_action("transport", false, NULL);
            } else {
                s.sent = s.confirmed = (size_t)samples;
                wire->play_received = wire->play_confirmed = stats.down_bytes/2;
                wire->uplink.at_ms = wire->last_ack = now_ms();
                s.recovering = false;
                stats.end = "active";
                trace("transport_resumed",0,0,0);
            }
        }
        voice_link_mark(LINK_READY);
        s.ready = true;
        muse_service_recovered(&feedback, false);
    }
    else if (s.id[0] && s.epoch == voice_link_family_epoch() && !strcmp(s.id, id)) {
        if (s.flow && s.phase == MUSE_IN_CALL && strcmp(type,"call.ack")) s.output_cursor++;
        if (!strcmp(type, "call.ready") && s.phase == MUSE_DIALING && s.requested && !s.closing) {
            // Only the live provider can authorize the connection sound.
            // The speaker plays the cue, then the cached greeting, then the
            // echo guard opens the mic. No early speech is buffered on a tap.
            if (!s.check) {
                const char *voice = muse_clip_voice(field(msg, "greetingVoice"));
                if (voice) s.voice = voice;
                s.connection_cue = true;
                s.pickup_remaining = CONNECT_SAMPLES;
                if (muse_call_greeting(s.released_at, s.epoch, s.previous_epoch, s.hangup,
                                       s.heard, s.check, s.start_questions))
                    muse_clip_start(&s.local, CLIP_GREETING, voice);
            }
            ESP_LOGI("sammy", "voice_timing talk_to_live_ready_ms=%u", (unsigned)(now_ms()-s.released_at));
            stats.live_ready_ms = now_ms()-s.released_at;
            trace("call_ready",0,0,0);
            s.adpcm = !strcmp(field(msg, "uplink"), "ima-adpcm-v1");
            s.down_adpcm = !strcmp(field(msg, "downlink"), "ima-adpcm-v1");
            s.lookahead = s.down_adpcm && cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg,"downlinkFrameSamples")) == 1280;
            double playout = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "livePlayout"));
            if (playout == 3 && (s.down_adpcm || (s.pcm_check && !strcmp(field(msg, "downlink"), "pcm16"))))
                s.live_playout = 3;
            else if (s.down_adpcm && playout == 2) s.live_playout = 2;
            s.check_v2 = s.check && cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "checkVersion")) == 2;
            s.flow = s.flow && s.adpcm && s.down_adpcm &&
                cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "mediaFlow")) == 1;
            wire->last_ack = now_ms();
            stats.adpcm = s.adpcm;
            stats.down_adpcm = s.down_adpcm;
            s.snapshot = s.check_v2 && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg, "checkSnapshot"));
            stats.v2 = s.check_v2;
            if (s.check_v2) s.pickup_remaining = PICKUP_SAMPLES;
            stats.end = "active";
            if (!s.check) muse_service_recovered(&feedback, true);
            s.phase = MUSE_IN_CALL;
            s.since = now_ms();
        } else if (s.flow && ((!strcmp(type,"call.ack") && s.phase == MUSE_IN_CALL) ||
                   (!strcmp(type,"note.ack") && (s.phase == MUSE_RECORDING || s.phase == MUSE_SENDING)))) {
            double samples = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "samples"));
            if (!(samples > s.confirmed && samples <= s.sent) || samples != (size_t)samples ||
                (size_t)samples % MIC_FRAMES) {
                leave();
                cJSON_Delete(msg);
                return false;
            }
            s.confirmed = (size_t)samples;
            uint32_t now = now_ms(), gap = now - wire->last_ack;
            if (gap > stats.max_ack_ms) stats.max_ack_ms = gap;
            wire->last_ack = now;
        } else if (!strcmp(type, "call.working") && s.phase == MUSE_IN_CALL && !s.check) {
            s.working = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg, "active"));
            s.game_speech = s.working && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg, "launch"));
        } else if (!strcmp(type, "call.closing") && !strcmp(field(msg, "reason"), "quiet_hours")) {
            s.closing = true;
            family_feedback_pause(s.epoch);
        } else if (!strcmp(type, "call.closing") && !strcmp(field(msg, "reason"), "farewell") &&
                   s.phase == MUSE_IN_CALL && !s.check && !s.farewell) {
            s.farewell = true;
            s.since = now_ms();
            s.accepting = false;
            discard_onset();
        } else if (!strcmp(type, "call.hangup") && s.farewell &&
                   cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg, "afterPlayback"))) {
            s.end_after_drain = true;
        } else if (!strcmp(type, "note.accepted")) {
            ESP_LOGI("sammy", "voice_timing send_to_note_accepted_ms=%u", (unsigned)(now_ms()-s.since));
            s.phase = MUSE_NOTE_ACCEPTED;
            s.since = now_ms();
        } else if (!strcmp(type, "reply.start") && *reply && strlen(reply) < sizeof(s.reply)) {
            // A normal new reply can arrive while the preceding closed reply
            // still has PCM in the jitter ring or DMA. Keep that audible tail.
            if (s.reply_open) clear_reply();
            else if (s.queued == s.played) {
                s.playout = (muse_playout_t){0};
                s.last_dac_ms = 0;
            }
            strcpy(s.reply, reply);
            discard_tail();
            s.accepting = false;
            s.reply_open = s.first_audio = true;
            s.reply_started = now_ms();
            s.last_rx_audio = 0;
            trace("reply_start",0,0,0);
        } else if (!strcmp(type, "reply.stop") && !strcmp(reply, s.reply)) {
            trace("reply_stop",0,0,0);
            clear_reply();
        }
        else if (!strcmp(type, "reply.end") && !strcmp(reply, s.reply)) {
            s.reply_open = false;
            trace("reply_end",0,0,0);
        }
        else if (!strcmp(type, "check.snapshot") && s.snapshot) wire->snapshot = true;
        else if (!strcmp(type, "check.result") && s.check) {
            double bytes = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "receivedBytes"));
            double signal = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "signalSamples"));
            double silence = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "silentSamples"));
            if (bytes >= 0 && bytes <= 2000000 && signal >= 0 && silence >= 0 && signal+silence <= bytes/2) {
                stats.server_bytes = (unsigned)bytes;
                stats.signal_samples = (unsigned)signal;
                stats.silent_samples = (unsigned)silence;
                if (s.check_v2) {
                    double rounds = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "rounds"));
                    double elapsed = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "elapsedMs"));
                    double down = cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(msg, "downlinkBytes"));
                    stats.verified = s.snapshot && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg,"snapshotVerified"));
                    if ((!s.snapshot || stats.verified) && rounds == 2 && elapsed >= 25000 && elapsed <= 55000 && down == 384000) {
                        stats.rounds = 2;
                        stats.check_ms = (unsigned)elapsed;
                        stats.complete = true;
                    }
                } else stats.complete = true;
            }
        } else if (!strcmp(type, "call.ended")) {
            const char *reason = field(msg, "reason");
            stats.end = peer_reason(reason, "peer_ended");
            if (s.check && stats.complete && !strcmp(reason, "check_complete")) stats.end = "checked";
            if ((s.phase == MUSE_DIALING && !s.check) ||
                muse_failure(s.phase, reason, false, s.check, s.closing).fault)
                fail_action(reason, false, NULL);
            else reset(!strcmp(reason, "response_removed") ? MUSE_REMOVED : MUSE_IDLE);
        } else if (!strcmp(type, "error")) {
            const char *reason = field(msg, "reason");
            if (call_phase()) stats.end = peer_reason(reason, "peer_error");
            fail_action(reason, wire->submitted, muse_clip_voice(field(msg, "feedbackVoice")));
            if (s.notice == VOICE_QUIET)
                snprintf(s.resumes, sizeof(s.resumes), "%.8s", field(msg, "until"));
        }
        else if (!strcmp(type, "device.game")) {
            const char *name = field(msg, "name");
            cJSON *game = cJSON_GetObjectItemCaseSensitive(msg, "game");
            s.game = (game_display_t){0};
            if (!strcmp(name, "sammy_swims")) s.game = (game_display_t){ .phase = GAME_SWIMS };
            else if (!strcmp(name, "sammy_hoops")) s.game = (game_display_t){ .phase = GAME_HOOPS };
            else if (cJSON_IsObject(game)) s.game = read_game(game);
            bool dismiss = cJSON_IsObject(game) && !strcmp(field(game, "gamePhase"), "off");
            s.game_pending = s.game.phase != GAME_OFF || dismiss;
            if (!dismiss) s.game_speech = false;
            s.game_after_playback = s.game_pending && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg,"afterPlayback"));
            s.game_boundary = s.queued;
            if (s.game_pending) trace("game_received", 0, 0, 0);
        } else if (!strcmp(type, "device.schedule.refresh")) {
            family_alert_refresh();
        } else if (!strcmp(type, "note.done")) {
            if (!strcmp(field(msg, "audio"), "removed")) {
                reset(MUSE_REMOVED);
            } else if (!strcmp(field(msg, "audio"), "unavailable")) {
                bool failed = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(msg, "voiceUnavailable"));
                fail_action(failed ? "speech_unavailable" : "audio_unavailable", true, NULL);
            } else {
                s.reply_open = false;
                s.end_after_drain = true;
            }
        }
    }
    leave();
    cJSON_Delete(msg);
    return true;
}

static bool receive(esp_transport_handle_t ws, wire_t *wire, uint8_t *buf)
{
    int n = esp_transport_read(ws, (char *)buf, WIRE_BYTES, IO_MS);
    if (n < 0 || !esp_transport_ws_get_fin_flag(ws)) return false;
    int op = esp_transport_ws_get_read_opcode(ws);
    int size = esp_transport_ws_get_read_payload_len(ws);
    if (size < n || size > WIRE_BYTES) return false;
    while (n < size) {
        int more = esp_transport_read(ws, (char *)buf+n, size-n, IO_MS);
        if (more <= 0) return false;
        n += more;
    }
    return handle_frame(wire, buf, n, op);
}

static int read_available(esp_transport_handle_t tls, wire_t *wire, uint8_t *buf)
{
    // One bounded TLS read per turn; all complete WS frames in that read are
    // delivered before rechecking writes. A fragmented TLS record is harmless.
    int n = esp_transport_read(tls, (char *)buf, WIRE_BYTES, 0);
    if (n == ERR_TCP_TRANSPORT_CONNECTION_TIMEOUT || n == ESP_TLS_ERR_SSL_WANT_WRITE) return 0;
    if (n <= 0) return -1;
    size_t at = 0;
    while (at < (size_t)n) {
        size_t eaten;
        muse_rx_result_t result = muse_ws_feed(&wire->rx, buf+at, (size_t)n-at, &eaten);
        if (!eaten || result == MUSE_RX_BAD) return -1;
        at += eaten;
        if (result == MUSE_RX_FRAME) {
            if (!handle_frame(wire,wire->rx.payload,wire->rx.size,wire->rx.header[0]&15)) return -1;
            wire->rx.header_used = wire->rx.used = 0;
        }
    }
    return n;
}

static bool check_snapshot(wire_t *wire)
{
    char json[224];
    enter();
    bool active = s.snapshot && !strcmp(wire->id,s.id);
    int n = active ? snprintf(json,sizeof(json),
        "{\"type\":\"check.snapshot\",\"id\":\"%s\",\"tx\":%u,\"wire\":%u,\"rx\":%u,\"dac\":%u,\"under\":%u,\"dacGapMs\":%u}",
        wire->id,stats.upload_bytes,stats.wire_bytes,stats.down_bytes,stats.speaker_bytes,stats.underruns,stats.max_dac_ms) : 0;
    leave();
    wire->snapshot = false;
    return !active || (n > 0 && (size_t)n < sizeof(json) && frame(wire,WS_TRANSPORT_OPCODES_TEXT,json,n));
}

// A broken socket cannot deliver call.end. Keep one numeric report in RAM
// for the next authenticated link to the same pairing. Never retry an action.
static struct {
    uint32_t epoch, at;
    char json[512];
} pending_link;

static void remember_loss(wire_t *wire, const char *loss, uint32_t now, uint32_t last_rx)
{
    int n = snprintf(pending_link.json, sizeof(pending_link.json),
        "{\"type\":\"link.report\",\"id\":\"%s\",\"kind\":\"%s\",\"reason\":\"%s\","
        "\"minRssi\":%d,\"wifiPowerSave\":%d,\"wifiReason\":%d,\"closeCode\":%u,"
        "\"backlogMs\":%u,\"blocked\":%u,\"maxWriteMs\":%u,\"maxLoopMs\":%u,\"maxAckMs\":%u,"
        "\"txAgeMs\":%u,\"lastRxMs\":%u,\"ackAgeMs\":%u,\"sentMs\":%u,\"confirmedMs\":%u,"
        "\"writeError\":%d,\"writeErrno\":%d,\"micRestarts\":%u,\"micFailed\":%u}",
        wire->id, wire->call ? "call" : "note", loss, stats.min_rssi, stats.power_save,
        !strcmp(loss,"wifi") ? sammy_wifi_last_loss() : 0, stats.close_code,
        stats.peak_backlog/32, stats.blocked, stats.max_write_ms, stats.max_loop_ms, stats.max_ack_ms,
        (unsigned)(wire->tx.size ? now - wire->tx.started : 0), (unsigned)(now - last_rx),
        (unsigned)(wire->last_ack ? now - wire->last_ack : 0), (unsigned)(s.sent/16), (unsigned)(s.confirmed/16),
        stats.write_error, stats.write_errno, stats.mic_restarts, stats.mic_failed);
    pending_link.epoch = n > 0 && n < sizeof(pending_link.json) ? s.epoch : 0;
    pending_link.at = now;
}

static bool upload(wire_t *wire, uint8_t *buf)
{
    if (pending_link.epoch) {
        bool send = wire->supports_flow && pending_link.epoch == voice_link_family_epoch() &&
            now_ms() - pending_link.at < WARM_IDLE_MS;
        pending_link.epoch = 0;
        if (send) return frame(wire, WS_TRANSPORT_OPCODES_TEXT, pending_link.json, strlen(pending_link.json));
    }
    enter();
    // Retire the action between complete socket writes. Its ordinary
    // call.end receipt must follow the last speaker write and DMA tail.
    if (s.farewell && s.end_after_drain &&
        muse_handoff_ready(s.reply_open, s.queued-s.played, s.echo_until, s.tail.sound_at, now_ms())) {
        trace("farewell_played", 0, 0, 0);
        stats.end = "farewell";
        reset(MUSE_IDLE);
    }
    check_dial();
    char id[sizeof(s.id)];
    memcpy(id, s.id, sizeof(id));
    muse_phase_t phase = s.phase;
    bool call = call_phase();
    bool adpcm = s.adpcm;
    bool actionable = s.ready && !s.recovering && s.epoch == voice_link_family_epoch() && id[0] && phase != MUSE_PRESSED;
    if (wire->id[0] && strcmp(wire->id, id)) {
        const char *reason = stats.end ? stats.end : "unspecified";
        media_stats_t ended = stats;
        leave();
        // The gateway detaches playback and preserves notes it has already submitted.
        bool ok;
        if (wire->call) {
            char json[512];
            int n = snprintf(json, sizeof(json),
                "{\"type\":\"call.end\",\"id\":\"%s\",\"reason\":\"%s\",\"underruns\":%u,"
                "\"rebufferMs\":%u,\"rxGapMs\":%u,\"dacGapMs\":%u,\"minRssi\":%d,\"wifiPowerSave\":%d,"
                "\"backlogMs\":%u,\"blocked\":%u,\"maxWriteMs\":%u,\"maxLoopMs\":%u,\"maxAckMs\":%u,"
                "\"chimeDacMs\":%u,\"greetingDacMs\":%u,\"liveReadyMs\":%u,\"micRestarts\":%u,\"micFailed\":%u,\"program\":\"%s\"}",
                wire->id, reason, ended.underruns, ended.max_gap_ms, ended.max_rx_gap,
                ended.max_dac_ms, ended.min_rssi, ended.power_save, ended.peak_backlog/32, ended.blocked,
                ended.max_write_ms, ended.max_loop_ms, ended.max_ack_ms, ended.chime_dac_ms, ended.greeting_dac_ms, ended.live_ready_ms,
                ended.mic_restarts, ended.mic_failed,
                ended.launched_game == GAME_HOOPS ? "sammy_hoops" : ended.launched_game == GAME_SWIMS ? "sammy_swims" : "");
            ok = n > 0 && n < sizeof(json) && frame(wire, WS_TRANSPORT_OPCODES_TEXT, json, n);
        } else ok = control(wire, "cancel", wire->id);
        wire->id[0] = 0;
        wire->submitted = wire->snapshot = false;
        wire->play_received = wire->play_confirmed = 0;
        wire->hold_count = 0;
        wire->hold_until = 0;
        wire->uplink = (muse_uplink_t){0};
        return ok;
    }
    if (!actionable) { leave(); return true; }
    if (!wire->id[0]) {
        memcpy(wire->id, id, sizeof(id));
        wire->call = call;
        wire->start_questions = s.start_questions;
        if (call) {
            s.requested = true;
            s.since = now_ms();
            s.flow = wire->supports_flow && !s.check;
            stats.action_connection = stats.connection;
            trace("call_start_queued",0,0,0);
        } else if (wire->supports_notes) {
            s.flow = s.adpcm = s.down_adpcm = true;
            wire->last_ack = now_ms();
        }
        const char *command = s.check ? (s.pcm_check ? "call.check.pcm" : "call.check") : call ? "call.start" : "note.start";
        wire->uplink.at_ms = now_ms();
        leave();
        return control(wire, command, id);
    }
    if (phase == MUSE_DIALING) { leave(); return true; } // Wait for codec negotiation.
    bool flow = s.flow;
    // Report actual device elapsed time. Keep formatting and logging away
    // from the audio task. Muted writes are marked separately.
    if (!call && s.note_dac_ms && phase == MUSE_NOTE_ACCEPTED) {
        unsigned dac_ms = s.note_dac_ms, accepted = s.since - s.released_at;
        unsigned first_frame = s.note_first_frame_ms;
        bool muted = s.note_muted;
        s.note_dac_ms = 0;
        leave();
        ESP_LOGI("sammy", "voice_timing release_to_note_dac_ms=%u",dac_ms);
        if (!flow) return true;
        char json[224];
        int n = snprintf(json,sizeof(json),
            "{\"type\":\"note.timing\",\"id\":\"%s\",\"releaseToDacMs\":%u,"
            "\"releaseToAcceptedMs\":%u,\"releaseToFirstFrameMs\":%u,\"muted\":%u}",
            id,dac_ms,accepted,first_frame,muted ? 1u : 0u);
        return n > 0 && (size_t)n < sizeof(json) && frame(wire,WS_TRANSPORT_OPCODES_TEXT,json,n);
    }
    if (flow && wire->play_received >= s.queued - s.played) {
        size_t drained = wire->play_received - (s.queued - s.played);
        if (drained >= wire->play_confirmed + MUSE_AUDIO_ACK) {
            wire->play_confirmed = drained;
            leave();
            char json[112];
            int n = snprintf(json,sizeof(json),"{\"type\":\"playback.ack\",\"id\":\"%s\",\"samples\":%u}",id,(unsigned)drained);
            return n > 0 && (size_t)n < sizeof(json) && frame(wire,WS_TRANSPORT_OPCODES_TEXT,json,n);
        }
    }
    size_t available = muse_sendable(s.captured, s.sent, s.tail.held);
    size_t pos = call ? s.sent % CALL_BUFFER : s.sent;
    if (flow) available = muse_upload_window(s.sent, s.confirmed, available, call ? MUSE_AUDIO_WINDOW : MUSE_NOTE_WINDOW);
    if (call) available = muse_call_packet(&wire->uplink, now_ms(), available, adpcm,
        s.tail.held || (s.resumed_end > s.sent && s.resumed_end <= s.sent + available));
    else if (adpcm) available = muse_note_packet(&wire->uplink, now_ms(), available, phase == MUSE_RECORDING);
    if (!adpcm && available > WIRE_BYTES/2) available = WIRE_BYTES/2;
    if (available) {
        size_t first = call && available > CALL_BUFFER-pos ? CALL_BUFFER-pos : available;
        memcpy(buf, s.capture+pos, first*2);
        if (first < available) memcpy(buf+first*2, s.capture, (available-first)*2);
    }
    // A full window or pacing delay can leave a final block pending. Only
    // commit once every captured sample has actually left the transmit queue.
    bool submit = s.sent == s.captured && phase == MUSE_SENDING && !wire->submitted;
    if (submit && flow) {
        wire->submitted = true;
        char json[320];
        int n = snprintf(json,sizeof(json),
            "{\"type\":\"note.send\",\"id\":\"%s\",\"samples\":%u,\"releaseToSendMs\":%u,"
            "\"minRssi\":%d,\"maxWriteMs\":%u,\"maxAckMs\":%u,\"blocked\":%u,\"backlogMs\":%u,\"micRestarts\":%u}",
            id,(unsigned)s.sent,(unsigned)(now_ms()-s.released_at),stats.min_rssi,
            stats.max_write_ms,stats.max_ack_ms,stats.blocked,stats.peak_backlog/32,stats.mic_restarts);
        leave();
        return n > 0 && (size_t)n < sizeof(json) && frame(wire,WS_TRANSPORT_OPCODES_TEXT,json,n);
    }
    leave();
    if (available) {
        uint8_t compressed[4 + MUSE_ADPCM_MAX_SAMPLES/2];
        size_t size = available*2;
        uint8_t silence = call && flow ? muse_silent_periods((const int16_t *)buf, available) : 0;
        if (silence) {
            compressed[0] = silence;
            size = 1;
        } else if (adpcm) size = muse_adpcm_packet((const int16_t *)buf, available, compressed);
        bool ok = frame(wire, WS_TRANSPORT_OPCODES_BINARY, adpcm ? compressed : buf, size);
        if (ok) {
            enter();
            if (!strcmp(s.id,id)) s.sent += available;
            else wire->tx.size = 0; // Cancelled while staging; nothing was sent.
            leave();
        }
        if (wire->tx.size && ok) {
            wire->pcm_bytes = available*2;
            wire->payload_bytes = size;
        }
        return ok;
    }
    if (submit) {
        wire->submitted = true;
        return control(wire, "note.send", id);
    }
    return true;
}

// IDF's WS writer sends its header and payload in separate TLS operations.
// Under backpressure a successful header makes replaying the WS frame unsafe.
// Keep the complete masked frame stable until mbedTLS accepts it. Only this task
// touches TLS. Restore blocking reads for the IDF WebSocket frame parser.
static bool flush_frame(wire_t *wire, esp_transport_handle_t tls, int fd, int flags)
{
    muse_ws_frame_t *tx = &wire->tx;
    if (!tx->size) return true;
    if (!(flags & O_NONBLOCK) && fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) return false;
    size_t remaining = tx->size-tx->offset;
    int written = esp_transport_write(tls, (char *)tx->data+tx->offset, remaining, 0);
    int saved_errno = errno;
    if (!(flags & O_NONBLOCK) && fcntl(fd, F_SETFL, flags) < 0) return false;
    // 0 means the initial poll saw no write space. WANT_* can mean the TLS
    // record has been partly sent internally; retry identical args in that case.
    bool retry = !written || written == ESP_TLS_ERR_SSL_WANT_WRITE || written == ESP_TLS_ERR_SSL_WANT_READ;
    if (retry && wire->pcm_bytes) { enter(); stats.retries++; leave(); }
    muse_tx_outcome_t outcome = muse_ws_advance(tx, written, retry);
    if (outcome == MUSE_TX_FAILED) {
        enter(); stats.write_error = written; stats.write_errno = saved_errno; leave();
        return false;
    }
    if (outcome == MUSE_TX_SENT) {
        if (wire->pcm_bytes) {
            enter();
            if (!strcmp(wire->id,s.id)) {
                stats.upload_bytes += wire->pcm_bytes;
                stats.wire_bytes += wire->payload_bytes;
                stats.packets++;
                if (s.resumed_end && s.sent >= s.resumed_end) {
                    trace("mic_uplink", 0, 0, 0);
                    s.resumed_end = 0;
                }
                uint32_t elapsed = now_ms()-tx->started;
                if (elapsed > stats.max_write_ms) stats.max_write_ms = elapsed;
            }
            leave();
        }
        tx->size = tx->offset = wire->pcm_bytes = wire->payload_bytes = 0;
    }
    return true;
}

static bool stay_warm(void)
{
    enter();
    bool active = s.id[0] != 0;
    if (active) muse_wake_link();
    leave();
    uint32_t last = atomic_load(&activity);
    return now_ms()-last < WARM_IDLE_MS;
}
static bool connection(uint32_t epoch)
{
    uint32_t started = now_ms(), last_rx = started;
    bool established = false, stable = false;
    uint32_t ready_at = 0;
    const char *loss = "upgrade";
    enter();
    stats.connection++;
    leave();
    wire_t *wire = NULL;
    voice_link_endpoint_t ep = {0};
    uint8_t *buf = NULL;
    esp_transport_handle_t tls = NULL, ws = NULL;
    if (!voice_link_device_endpoint(epoch, &ep)) goto done;
    voice_link_mark(LINK_SOCKET);
    tls = esp_transport_ssl_init();
    ws = tls ? esp_transport_ws_init(tls) : NULL;
    // Capture ring, codec and TLS buffers can share the board's external RAM.
    buf = heap_caps_malloc(MUSE_ADPCM_MAX_SAMPLES*2+1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    wire = heap_caps_calloc(1, sizeof(*wire), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!ws || !buf || !wire) goto done;
    esp_transport_ssl_crt_bundle_attach(tls, esp_crt_bundle_attach);
    char handoff[84];
    enter();
    if (s.recovering && s.epoch == epoch) {
        wire->resuming = wire->call = true;
        memcpy(wire->id, s.id, sizeof(wire->id));
        snprintf(handoff,sizeof(handoff),"X-Sammy-Resume: %s/%u\r\n",s.id,(unsigned)s.output_cursor);
    }
    leave();
    esp_transport_ws_config_t cfg = { .ws_path = "/api/voice/device", .auth = ep.auth,
        .headers = wire->resuming ? handoff : NULL, .propagate_control_frames = true };
    if (esp_transport_ws_set_config(ws, &cfg) != ESP_OK ||
        esp_transport_connect(ws, ep.host, ep.port, 8000) != 0) {
        if (esp_transport_ws_get_upgrade_request_status(ws) == 401 && epoch == voice_link_family_epoch())
            voice_link_reject(epoch);
        goto done;
    }
    int fd = esp_transport_get_socket(tls);
    int no_delay = 1;
    int flags = fd < 0 ? -1 : fcntl(fd, F_GETFL, 0);
    if (flags < 0) { loss = "socket_flags"; goto done; }
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &no_delay, sizeof(no_delay));
    last_rx = now_ms();
    uint32_t ping = last_rx, opened = last_rx;
    unsigned network = sammy_wifi_generation();
    bool incremental = false;
    uint32_t radio_sample = 0;
    uint32_t loop_at = opened;
    while (sammy_wifi_online() && sammy_wifi_generation() == network && epoch == voice_link_family_epoch() && stay_warm()) {
        uint32_t now = now_ms();
        enter();
        if (s.id[0] && now-loop_at > stats.max_loop_ms) stats.max_loop_ms = now-loop_at;
        loop_at = now;
        bool ready = s.ready;
        bool active = s.id[0] != 0;
        bool stalled = ready && s.flow && !wire->submitted &&
            s.sent-s.confirmed >= (wire->call ? MUSE_AUDIO_ACK : MUSE_NOTE_ACK) &&
            now - wire->last_ack >= MUSE_MEDIA_STALL_MS;
        if (ready && !established) {
            established = true;
            ready_at = now;
            ESP_LOGI("sammy", "voice_timing warm_socket_ms=%u", (unsigned)(now-started));
        }
        if (ready && now - ready_at >= KEEPALIVE_MS) stable = true;
        // The UI can update since between sampling now and acquiring the lock.
        int32_t age = (int32_t)(now - s.since);
        if (s.farewell && age > 12000) {
            stats.end = "timeout";
            reset(MUSE_IDLE);
        }
        // The submitted turn has a 180s server deadline. A lost note.done
        // must not keep the screen awake forever, even on a healthy socket.
        if ((s.phase == MUSE_DIALING && s.check && age > 20000) || (s.phase == MUSE_SENDING && age > 90000) ||
            (s.phase == MUSE_NOTE_ACCEPTED && age > 210000 && !s.end_after_drain &&
             (!s.last_dac_ms || (int32_t)(now-s.last_dac_ms) > 30000)) ||
            (s.check && s.phase == MUSE_IN_CALL && age > (s.check_v2 ? 55000 : 16000))) {
            stats.end = "timeout";
            fail_action(s.phase == MUSE_DIALING ? "call_unavailable" : "timeout", wire->submitted, NULL);
        }
        leave();
        if (stalled) { loss = "ack_stalled"; break; }
        if ((!ready && now-opened > 10000) || now-last_rx > DEAD_MS) { loss = "peer_timeout"; break; }
        if (active && (!radio_sample || now-radio_sample >= 2000)) {
            int rssi; wifi_ps_type_t ps;
            if (esp_wifi_sta_get_rssi(&rssi) == ESP_OK && esp_wifi_get_ps(&ps) == ESP_OK) {
                unsigned free_internal = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
                enter();
                if (s.id[0]) {
                    if (!stats.rssi) stats.rssi = rssi;
                    if (!stats.min_rssi || rssi < stats.min_rssi) stats.min_rssi = rssi;
                    if (!stats.free_internal_min || free_internal < stats.free_internal_min)
                        stats.free_internal_min = free_internal;
                    stats.power_save = (int)ps;
                }
                leave();
            }
            radio_sample = now;
        }
        if (!active) radio_sample = 0;
        // The IDF upgrade can retain the gateway's ready frame. Drain that
        // prebuffer before switching to our non-blocking incremental reader.
        int has_input = esp_transport_poll_read(incremental ? tls : ws, active || (!incremental && ready) ? 0 : 50);
        if (has_input < 0) { loss = "poll"; break; }
        if (has_input > 0) {
            has_input = incremental ? read_available(tls,wire,buf) : receive(ws,wire,buf) ? 1 : -1;
            if (has_input < 0) { loss = "receive"; break; }
            if (has_input > 0) last_rx = now_ms();
        } else if (!incremental && ready) {
            flags |= O_NONBLOCK;
            if (fcntl(fd,F_SETFL,flags) < 0) { loss = "socket_flags"; break; }
            incremental = true;
        }
        if (!wire->tx.size) {
            if (wire->pong) {
                if (!frame(wire, WS_TRANSPORT_OPCODES_PONG, wire->pong_data, wire->pong_len)) { loss = "pong"; break; }
                wire->pong = false;
            } else if (wire->snapshot) {
                if (!check_snapshot(wire)) { loss = "snapshot"; break; }
            } else if (now-ping >= KEEPALIVE_MS) {
                if (!control(wire, "ping", "")) { loss = "ping_send"; break; }
                ping = now;
            } else if (incremental && !upload(wire, buf)) { loss = "queue"; break; }
        }
        if (wire->tx.size) {
            // The USB-only long check holds two actual uplink frames in the
            // normal send queue while mic capture, review stops and DAC continue.
            enter();
            bool cancelled = wire->id[0] && strcmp(wire->id,s.id);
            bool media = s.flow && wire->id[0] && !cancelled;
            bool probe = s.check_v2 && s.phase == MUSE_IN_CALL && wire->pcm_bytes;
            if (probe && wire->hold_count < 2 &&
                now_ms()-s.since >= (wire->hold_count ? 14000 : 2000)) {
                wire->hold_until = now_ms() + (wire->hold_count ? 650 : 400);
                stats.holds = ++wire->hold_count;
            }
            leave();
            // A partial TLS record cannot be swapped for call.end. Close
            // instead of finishing a blocked upload after an explicit stop.
            if (cancelled) { loss = "cancelled"; break; }
            if (muse_ws_expired(&wire->tx, now_ms(), media)) { loss = "write_stalled"; break; }
            int writable = probe && wire->hold_count && (int32_t)(wire->hold_until-now_ms()) > 0
                           ? 0 : esp_transport_poll_write(tls, 0);
            if (!writable && active) { enter(); stats.blocked++; leave(); }
            if (writable < 0 || (writable && !flush_frame(wire, tls, fd, flags))) { loss = "upload"; break; }
        }
        // A single RTOS tick (10ms) only when no received data is waiting.
        // Immediately service the next read while recovering from a Wi-Fi burst.
        if (active && !has_input) vTaskDelay(1);
    }
    if (!sammy_wifi_online() || sammy_wifi_generation() != network) loss = "wifi";
    else if (epoch != voice_link_family_epoch()) loss = "binding";
    else if (!stay_warm()) loss = "idle";
done:
    enter();
    s.ready = false;
    stats.link = loss;
    if (call_phase() && wire && !strcmp(wire->id,s.id)) stats.end = "link_lost";
    // Rejoin only an acknowledged, uninterrupted listening phase. A fresh
    // socket without proof of ownership must never start this action again.
    if (s.id[0] && (s.recovering || (wire && !strcmp(s.id, wire->id)) || s.epoch != voice_link_family_epoch())) {
        bool submitted = wire && wire->submitted;
        if (wire && wire->id[0] && s.epoch == voice_link_family_epoch() && !s.check && !s.recovering)
            remember_loss(wire, loss, now_ms(), last_rx);
        bool transient = !strcmp(loss,"wifi") || !strcmp(loss,"poll") || !strcmp(loss,"upload") ||
            (!strcmp(loss,"receive") && !stats.close_code);
        if (s.farewell) {
            // The call was already ending. Do not redial or flag a failure.
            reset(MUSE_IDLE);
        } else if (wire && s.phase == MUSE_IN_CALL && s.flow && !s.recovered && transient &&
            s.epoch == voice_link_family_epoch() && !s.game_pending && !s.start_questions &&
            !call_mic_muted(now_ms()) && now_ms()-wire->last_ack < MUSE_MEDIA_STALL_MS) {
            s.recovering = s.recovered = true;
            s.recovery_start = now_ms();
            trace("transport_rejoining",0,0,0);
        } else {
            // A local stop or policy close is not a service outage.
            bool stopped = !strcmp(loss, "cancelled") || !strcmp(loss, "binding") || stats.close_code == 1008;
            fail_action(stopped ? "stopped" : !strcmp(loss, "wifi") ? "wifi" : "transport", submitted, NULL);
        }
    }
    leave();
    if (ws) { esp_transport_close(ws); esp_transport_destroy(ws); }
    if (tls) esp_transport_destroy(tls);
    mbedtls_platform_zeroize(&ep, sizeof(ep));
    free(wire);
    free(buf);
    return stable;
}
static void network_task(void *unused)
{
    uint32_t retry = 0, delay = 5000, previous = 0;
    unsigned generation = 0;
    for (;;) {
        uint32_t epoch = voice_link_family_epoch(), now = now_ms();
        unsigned net = sammy_wifi_generation();
        enter();
        if ((s.id[0] && epoch != s.epoch) ||
            (((s.phase == MUSE_DIALING && s.check) || s.phase == MUSE_SENDING) && !s.ready && (int32_t)(now-s.since) >= 20000)) {
            fail_action("transport", false, NULL);
        }
        bool pending = s.id[0] && s.phase != MUSE_NOTE_ACCEPTED;
        bool rejoining = s.recovering;
        bool sleeping = audio_sleeping;
        uint32_t since = s.since;
        leave();
        if (epoch != previous || net != generation) {
            previous = epoch; generation = net; retry = 0; delay = 5000;
            // A bouncing access point must not keep restarting the ten-minute clock.
            if (!sleeping) muse_wake_link();
        }
        if (epoch && voice_link_ready() && !voice_link_needs_pairing() && stay_warm() &&
            (!retry || rejoining || (int32_t)(now-retry) >= 0 || (pending && now-since < 150))) {
            bool stable = connection(epoch);
            retry = now_ms() + muse_link_retry_ms(&delay, stable);
        }
        vTaskDelay(pdMS_TO_TICKS(50));
    }
}

bool muse_voice_init(void)
{
    lock = xSemaphoreCreateMutex();
    dac_lock = xSemaphoreCreateMutex();
    traces = xQueueCreate(12, sizeof(voice_trace_t));
    s.capture = heap_caps_malloc(NOTE_SAMPLES * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s.play = heap_caps_malloc(PLAY_BUFFER * 2, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!lock || !dac_lock || !traces || !s.capture || !s.play || muse_board_audio_init(&speaker, &mic) != ESP_OK) return false;
    muse_audio_dma_t budget = muse_audio_dma_budget(MUSE_AUDIO_DMA_LIVE_DESC, MUSE_AUDIO_DMA_LIVE_FRAMES, 4, 2);
    if (!muse_audio_dma_fits(&budget, heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA),
                             heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA))) return false;
    esp_codec_dev_sample_info_t fmt = { .sample_rate = RATE, .channel = 2, .bits_per_sample = 16 };
    // Keep the calibrated ES8311 endpoint. One software gain controls
    // every speaker path before the DAC.
    esp_codec_dev_vol_map_t gain_map[] = {{.vol=0,.db_value=-50.0f},{.vol=100,.db_value=6.0f}};
    esp_codec_dev_vol_curve_t curve = {.vol_map=gain_map,.count=2};
    if (esp_codec_dev_open(speaker, &fmt) != ESP_CODEC_DEV_OK || esp_codec_dev_open(mic, &fmt) != ESP_CODEC_DEV_OK ||
        esp_codec_dev_set_vol_curve(speaker, &curve) != ESP_CODEC_DEV_OK ||
        esp_codec_dev_set_out_vol(speaker, 100) != ESP_CODEC_DEV_OK ||
        esp_codec_dev_set_in_gain(mic, 30) != ESP_CODEC_DEV_OK) return false;
    muse_wake_link();
    // Feed 10 ms speaker blocks and drain 20 ms mic blocks above LVGL (6)
    // during redraws. Keep RX on the application core so that its first
    // floating-point mix cannot pin it to the Wi-Fi core.
    bool ok = xTaskCreate(trace_task, "muse_trace", 3072, NULL, 2, NULL) == pdPASS &&
              xTaskCreatePinnedToCore(mic_task, "muse_mic", 6144, NULL, 7, &mic_handle, 1) == pdPASS &&
              xTaskCreate(play_task, "muse_speaker", 4096, NULL, 7, &play_handle) == pdPASS &&
              xTaskCreate(network_task, "muse_link", 8192, NULL, 4, NULL) == pdPASS;
    atomic_store(&audio_ok, ok);
    return ok;
}
