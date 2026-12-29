#pragma once

typedef enum { GAME_OFF, GAME_READY, GAME_ASK, GAME_GUESS, GAME_REVEAL, GAME_WON, GAME_ENDED, GAME_SWIMS, GAME_HOOPS } game_phase_t;
typedef struct {
    game_phase_t phase;
    unsigned count;
    char text[64];
} game_display_t;
