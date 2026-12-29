#pragma once
#include <stdbool.h>

typedef enum {
    BATTERY_UNAVAILABLE,
    BATTERY_ABSENT,
    BATTERY_DISCHARGING,
    BATTERY_CHARGING,
    BATTERY_EXTERNAL_POWER,
} battery_state_t;

typedef struct {
    battery_state_t state;
    int percent; // -1 when the gauge has no valid reading
} battery_reading_t;

battery_reading_t battery_read(void);
bool battery_on_cell(void);
