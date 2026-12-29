#pragma once
#include "lvgl.h"
#include "avatar.h"

bool sammy_hoops_open(lv_obj_t *parent, sammy_avatar_t avatar);
void sammy_hoops_set_avatar(sammy_avatar_t avatar);
bool sammy_hoops_active(void);
void sammy_hoops_close(void);
void sammy_hoops_tick(uint32_t now);
