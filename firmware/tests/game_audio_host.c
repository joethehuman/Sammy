// cc -std=c11 -O2 -Wall -Wextra -Werror main/game_audio_synth.c tests/game_audio_host.c -o /tmp/game-audio
#include "../main/game_audio_synth.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int peak(const int16_t *pcm, size_t frames)
{
    int result = 0;
    for (size_t i = 0; i < frames; i++) {
        int absolute = abs(pcm[i]);
        if (absolute > result) result = absolute;
    }
    return result;
}

int main(void)
{
    enum { BLOCK = GAME_AUDIO_SAMPLE_RATE / 100 };
    int16_t pcm[BLOCK], other[BLOCK];
    game_audio_synth_t synth = {0};
    assert(!game_audio_synth_active(&synth));
    for (unsigned effect = 0; effect < GAME_AUDIO_EFFECT_COUNT; effect++) {
        game_audio_synth_effect(&synth, (game_audio_effect_t)effect);
        assert(game_audio_synth_active(&synth));
        game_audio_synth_render(&synth, pcm, BLOCK);
        assert(peak(pcm, BLOCK) > 500);  // Audible within the first 10 ms.
        for (int i = 0; i < 50; i++) game_audio_synth_render(&synth, pcm, BLOCK);
        assert(!game_audio_synth_active(&synth));
        assert(peak(pcm, BLOCK) == 0);
    }

    int16_t opening[BLOCK];
    for (unsigned game = GAME_AUDIO_SWIMS; game <= GAME_AUDIO_HOOPS; game++) {
        game_audio_synth_start(&synth, (game_audio_game_t)game);
        game_audio_synth_t reference = synth;
        // Two full loops drawn in different callback sizes retain the same tempo.
        for (int i = 0; i < 1800; i++) {
            game_audio_synth_render(&synth, pcm, BLOCK);
            game_audio_synth_render(&reference, other, 37);
            game_audio_synth_render(&reference, other + 37, BLOCK - 37);
            assert(memcmp(pcm, other, sizeof(pcm)) == 0);
            if (i == 0) {
                assert(peak(pcm, BLOCK) > 500);
                if (game == GAME_AUDIO_SWIMS) memcpy(opening, pcm, sizeof(pcm));
                else assert(memcmp(opening, pcm, sizeof(pcm)) != 0);
            }
        }
        game_audio_synth_end_music(&synth);
        game_audio_synth_render(&synth, pcm, BLOCK);
        assert(!game_audio_synth_active(&synth));
        assert(peak(pcm + BLOCK / 2, BLOCK / 2) == 0);
    }

    // The horn can ring while a shot already in flight scores. Each component
    // must survive mixing, even when the game clock has stopped the music.
    game_audio_synth_t horn = {0}, basket = {0};
    game_audio_synth_effect(&synth, GAME_AUDIO_BUZZER);
    game_audio_synth_effect(&synth, GAME_AUDIO_SWISH);
    game_audio_synth_effect(&horn, GAME_AUDIO_BUZZER);
    game_audio_synth_effect(&basket, GAME_AUDIO_SWISH);
    int16_t net[BLOCK];
    for (int i = 0; i < 50; i++) {
        game_audio_synth_render(&synth, pcm, BLOCK);
        game_audio_synth_render(&horn, other, BLOCK);
        game_audio_synth_render(&basket, net, BLOCK);
        for (int j = 0; j < BLOCK; j++) assert(pcm[j] == other[j] + net[j]);
    }

    game_audio_synth_start(&synth, GAME_AUDIO_HOOPS);
    for (int effect = 0; effect < GAME_AUDIO_EFFECT_COUNT; effect++)
        game_audio_synth_effect(&synth, (game_audio_effect_t)effect);
    int overlap_peak = 0;
    for (int i = 0; i < 50; i++) {
        game_audio_synth_render(&synth, pcm, BLOCK);
        int p = peak(pcm, BLOCK);
        if (p > overlap_peak) overlap_peak = p;
    }
    assert(overlap_peak > 0 && overlap_peak < INT16_MAX);
    game_audio_synth_stop(&synth);
    game_audio_synth_render(&synth, pcm, BLOCK);
    assert(!game_audio_synth_active(&synth) && peak(pcm, BLOCK) == 0);
    printf("Game audio passed. Peak with all cues together: %d / %d\n", overlap_peak, INT16_MAX);
    return 0;
}
