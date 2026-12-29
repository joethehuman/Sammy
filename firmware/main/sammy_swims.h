#pragma once
#include "avatar.h"

#include "lvgl.h"

bool sammy_swims_open(lv_obj_t *parent, sammy_avatar_t avatar);
void sammy_swims_set_avatar(sammy_avatar_t avatar);
bool sammy_swims_active(void);
void sammy_swims_close(void);
void sammy_swims_tick(uint32_t now);
