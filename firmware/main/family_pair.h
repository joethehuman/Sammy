#pragma once
#include "lvgl.h"
#include <stdbool.h>
#include <stddef.h>

void family_pair_open(lv_obj_t *parent);
void family_pair_close(void);
bool family_pair_in_progress(void);
void family_pair_usb_status(char *out, size_t size);

// Milliseconds until the display worker needs to check again in standby.
uint32_t family_avatar_sync(uint32_t now, bool idle, bool standby);
unsigned family_poll_ms(void);
void family_alert_refresh(void);
bool family_feedback_quiet(uint32_t epoch);
void family_feedback_pause(uint32_t epoch);
bool family_alert_read(uint32_t epoch, uint64_t *countdown, uint64_t *alarm);

typedef struct {
    uint64_t received_ms;
    uint32_t timer_ms, alarm_ms, timer_seconds;
    char alarm_clock[12], alarm_day[12];
} family_schedule_t;

family_schedule_t family_schedule_read(uint32_t epoch);
