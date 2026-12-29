#pragma once
#include "avatar.h"

#include "lvgl.h"
#include "turn.h"

enum { SAMMY_SIDE = 378, SAMMY_BUFFER_BYTES = SAMMY_SIDE * SAMMY_SIDE * sizeof(uint16_t) };

void sammy_create(lv_obj_t *parent, uint16_t *pixels);
void sammy_compact(bool compact);
void sammy_set_avatar(sammy_avatar_t avatar);
void sammy_swim(uint32_t now);
void sammy_animate(turn_state_t state, wake_stage_t wake, uint16_t audio_level, uint32_t now);
bool sammy_hit(lv_point_t point);

void sammy_portrait(lv_obj_t *parent);
