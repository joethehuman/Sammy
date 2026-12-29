#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { GAME_AUDIO_SAMPLE_RATE = 16000 };
typedef enum { GAME_AUDIO_SWIMS, GAME_AUDIO_HOOPS } game_audio_game_t;
typedef enum {
    GAME_AUDIO_TAP, GAME_AUDIO_CRASH, GAME_AUDIO_SHOOT, GAME_AUDIO_RIM,
    GAME_AUDIO_SWISH, GAME_AUDIO_CLOCK, GAME_AUDIO_BUZZER, GAME_AUDIO_EFFECT_COUNT
} game_audio_effect_t;

// Storage for the board and host mixers. A zero-initialized mixer is silent.
typedef struct {
    uint32_t phase, phase_step;
    int32_t pitch_slide;
    uint32_t noise;
    int filter;
    uint16_t age, duration, attack, release, gain;
    uint8_t wave;
} game_audio_voice_t;

typedef struct {
    game_audio_game_t game;
    bool music;
    unsigned step, until_step, music_fade;
    game_audio_voice_t melody, bass;
    game_audio_voice_t effects[GAME_AUDIO_EFFECT_COUNT][2];
} game_audio_synth_t;

void game_audio_synth_start(game_audio_synth_t *synth, game_audio_game_t game);
void game_audio_synth_effect(game_audio_synth_t *synth, game_audio_effect_t effect);
void game_audio_synth_end_music(game_audio_synth_t *synth);
void game_audio_synth_stop(game_audio_synth_t *synth);
bool game_audio_synth_active(const game_audio_synth_t *synth);
void game_audio_synth_render(game_audio_synth_t *synth, int16_t *pcm, size_t frames);
