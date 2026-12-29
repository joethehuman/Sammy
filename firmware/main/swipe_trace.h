#pragma once

#include "lvgl.h"

#ifdef SAMMY_SWIPE_TRACE
void swipe_trace_init(lv_display_t *display, lv_indev_t *input);
void swipe_trace_begin(lv_point_t point);
void swipe_trace_move(void);
void swipe_trace_end(const char *result, const char *panel);
void swipe_trace_settled(void);
#else
#define swipe_trace_init(display, input) ((void)0)
#define swipe_trace_begin(point) ((void)0)
#define swipe_trace_move() ((void)0)
#define swipe_trace_end(result, panel) ((void)0)
#define swipe_trace_settled() ((void)0)
#endif
