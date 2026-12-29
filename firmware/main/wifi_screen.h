#pragma once
#include "lvgl.h"

void wifi_screen_open(lv_obj_t *parent);
void wifi_screen_close(void);
bool wifi_screen_busy(void);

void wifi_screen_open_phone(lv_obj_t *parent);
