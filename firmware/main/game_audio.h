#pragma once
#include "game_audio_synth.h"

// Called by the game on a round transition or a single accepted action.
void game_audio_start(game_audio_game_t game);
void game_audio_effect(game_audio_effect_t effect);
void game_audio_end_music(void);
void game_audio_stop(void);
