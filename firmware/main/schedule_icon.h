#pragma once
#include "lvgl.h"

typedef struct {
    bool alarm, active;
    int degrees; // Remaining countdown, 0..360.
} schedule_icon_t;

void schedule_icon_draw(lv_event_t *event);
