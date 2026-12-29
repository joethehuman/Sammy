#include "game_audio_synth.h"

#include <string.h>

enum waveform { SINE, TRIANGLE, REED, AIR };
typedef struct {
    enum waveform wave;
    unsigned hz_from, hz_to;
    unsigned length_ms, attack_ms, release_ms;
    unsigned gain;
} tone_t;

// Each cue has its own pair of voices so a shot at the horn can still ring or swish.
static const tone_t cues[GAME_AUDIO_EFFECT_COUNT][2] = {
    [GAME_AUDIO_TAP] = {
        {SINE, 470, 820, 85, 4, 72, 5900},
        {SINE, 920, 1490, 43, 3, 36, 1550},
    },
    [GAME_AUDIO_CRASH] = {
        {TRIANGLE, 245, 68, 210, 3, 200, 7800},
        {AIR, 0, 0, 155, 4, 145, 6500},
    },
    [GAME_AUDIO_SHOOT] = {
        {SINE, 330, 128, 65, 2, 60, 5600},
        {AIR, 0, 0, 82, 9, 69, 4350},
    },
    [GAME_AUDIO_RIM] = {
        {SINE, 705, 690, 166, 1, 164, 4900},
        {SINE, 1680, 1640, 80, 1, 78, 4000},
    },
    [GAME_AUDIO_SWISH] = {
        {AIR, 0, 0, 190, 28, 152, 9900},
        {AIR, 0, 0, 104, 73, 30, 3700},
    },
    [GAME_AUDIO_CLOCK] = {
        {SINE, 1360, 1080, 32, 1, 29, 5100},
        {AIR, 0, 0, 13, 1, 12, 3400},
    },
    [GAME_AUDIO_BUZZER] = {
        {REED, 193, 190, 460, 8, 65, 5500},
        {REED, 200, 197, 456, 8, 60, 3300},
    },
};

enum note_hz {
    D3=147, E3=165, Fsh3=185, G3=196, A3=220, B3=247, C4=262, D4=294,
    E4=330, G4=392, A4=440, Bflat4=466, B4=494, C5=523, Csh5=554,
    D5=587, E5=659, Fsh5=740,
};
typedef struct { uint16_t melody, bass; } beat_t;

// Four bars of eighth notes per loop. Zero leaves room for the game's cues.
enum { LOOP_STEPS = 32, MUSIC_FADE_FRAMES = GAME_AUDIO_SAMPLE_RATE * 5 / 1000 };
static const beat_t swims[LOOP_STEPS] = {
    {A4,D3}, {0}, {D5,0}, {Fsh5,A3}, {0}, {E5,D4}, {D5,0}, {0},
    {B4,G3}, {D5,0}, {0}, {E5,D4}, {0}, {D5,0}, {B4,G3}, {0},
    {Fsh5,B3}, {0}, {E5,0}, {D5,Fsh3}, {0}, {B4,A3}, {A4,0}, {0},
    {E5,A3}, {0}, {B4,0}, {0,E3}, {Csh5,0}, {0}, {0,A3}, {0},
};
static const beat_t hoops[LOOP_STEPS] = {
    {0,G3}, {G4,0}, {0}, {Bflat4,D4}, {D5,0}, {0}, {C5,G3}, {0,A3},
    {0,C4}, {G4,0}, {C5,0}, {0,G3}, {0}, {Bflat4,C4}, {0}, {G4,0},
    {0,G3}, {G4,0}, {0,D4}, {Bflat4,0}, {D5,0}, {C5,G3}, {0}, {G4,0},
    {0,D4}, {0}, {A4,0}, {C5,A3}, {0}, {A4,D4}, {G4,0}, {0},
};

static unsigned samples(unsigned ms)
{
    return ms * (GAME_AUDIO_SAMPLE_RATE / 1000);
}

static uint32_t increment(unsigned hz)
{
    return (uint32_t)(((uint64_t)hz << 32) / GAME_AUDIO_SAMPLE_RATE);
}

static void trigger(game_audio_voice_t *v, const tone_t *tone, uint32_t seed)
{
    uint32_t from = increment(tone->hz_from);
    uint32_t to = increment(tone->hz_to);
    unsigned duration = samples(tone->length_ms);
    *v = (game_audio_voice_t){
        .phase_step = from,
        .pitch_slide = ((int32_t)to - (int32_t)from) / (int32_t)duration,
        .noise = seed,
        .duration = duration,
        .attack = samples(tone->attack_ms),
        .release = samples(tone->release_ms),
        .gain = tone->gain,
        .wave = tone->wave,
    };
}

static int triangle(uint32_t phase)
{
    int position = phase >> 23;
    if (position < 128) return position;
    if (position < 384) return 256 - position;
    return position - 512;
}

static int wave_sample(game_audio_voice_t *v)
{
    if (v->wave == AIR) {
        // A filtered noise burst for the release, the net and the splash.
        v->noise = v->noise * 1664525u + 1013904223u;
        int noise = (int)(v->noise >> 24) - 128;
        v->filter += (noise - v->filter) / 2;
        return v->filter;
    }
    int tri = triangle(v->phase);
    if (v->wave == TRIANGLE) return tri;
    if (v->wave == REED) {
        // Flatten a triangle to make a buzzy reed with rounded transitions.
        int reed = tri * 3;
        if (reed > 128) return 128;
        if (reed < -128) return -128;
        return reed;
    }
    int magnitude = tri < 0 ? -tri : tri;
    return tri * (256 - magnitude) / 128;
}

static int voice_sample(game_audio_voice_t *v)
{
    if (v->age >= v->duration) return 0;
    int gain = v->gain;
    unsigned remaining = v->duration - v->age;
    if (v->age < v->attack) gain = gain * v->age / v->attack;
    else if (remaining < v->release) gain = gain * (int)remaining / v->release;
    int value = wave_sample(v) * gain / 128;
    v->phase += v->phase_step;
    v->phase_step += v->pitch_slide;
    v->age++;
    return value;
}

static void next_beat(game_audio_synth_t *s)
{
    bool swim = s->game == GAME_AUDIO_SWIMS;
    const beat_t *beat = swim ? &swims[s->step] : &hoops[s->step];
    if (beat->melody) {
        tone_t note = {
            swim ? SINE : TRIANGLE, beat->melody, beat->melody,
            swim ? 230u : 128u, swim ? 9u : 4u, swim ? 205u : 110u, swim ? 2650u : 2350u,
        };
        trigger(&s->melody, &note, 0);
    }
    if (beat->bass) {
        tone_t note = {TRIANGLE, beat->bass, beat->bass, swim ? 300u : 172u, 5, swim ? 270u : 154u, 2450};
        trigger(&s->bass, &note, 0);
    }
    s->until_step = samples(swim ? 274 : 241);
    s->step = (s->step + 1) % LOOP_STEPS;
}

void game_audio_synth_start(game_audio_synth_t *s, game_audio_game_t game)
{
    *s = (game_audio_synth_t){ .game = game, .music = true };
}

void game_audio_synth_effect(game_audio_synth_t *s, game_audio_effect_t effect)
{
    if ((unsigned)effect >= GAME_AUDIO_EFFECT_COUNT) return;
    for (unsigned i = 0; i < 2; i++) {
        trigger(&s->effects[effect][i], &cues[effect][i], 311u + 6977u * i + effect);
    }
}

void game_audio_synth_end_music(game_audio_synth_t *s)
{
    if (s->music) {
        s->music = false;
        s->music_fade = MUSIC_FADE_FRAMES;
    }
}

void game_audio_synth_stop(game_audio_synth_t *s)
{
    memset(s, 0, sizeof(*s));
}

bool game_audio_synth_active(const game_audio_synth_t *s)
{
    if (s->music || s->music_fade) return true;
    for (unsigned i = 0; i < GAME_AUDIO_EFFECT_COUNT; i++) {
        for (unsigned j = 0; j < 2; j++) {
            const game_audio_voice_t *v = &s->effects[i][j];
            if (v->age < v->duration) return true;
        }
    }
    return false;
}

void game_audio_synth_render(game_audio_synth_t *s, int16_t *pcm, size_t frames)
{
    for (size_t n = 0; n < frames; n++) {
        int mix = 0;
        if (s->music) {
            if (s->until_step == 0) next_beat(s);
            s->until_step--;
            mix = voice_sample(&s->melody) + voice_sample(&s->bass);
        } else if (s->music_fade) {
            mix = voice_sample(&s->melody) + voice_sample(&s->bass);
            mix = mix * (int)s->music_fade / MUSIC_FADE_FRAMES;
            s->music_fade--;
        }
        for (unsigned i = 0; i < GAME_AUDIO_EFFECT_COUNT; i++) {
            mix += voice_sample(&s->effects[i][0]) + voice_sample(&s->effects[i][1]);
        }
        // Keep coincident impacts below full scale with a smooth knee.
        int magnitude = mix < 0 ? -mix : mix;
        if (magnitude > 20000) {
            int excess = magnitude - 20000;
            int headroom = INT16_MAX - 20000;
            magnitude = 20000 + excess * headroom / (excess + headroom);
            mix = mix < 0 ? -magnitude : magnitude;
        }
        pcm[n] = mix;
    }
}
