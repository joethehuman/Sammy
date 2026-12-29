#pragma once

#include "lvgl.h"

// Called on the LVGL task. Areas are inclusive, clipped to the display, and
// aligned to the CO5300's two-pixel addressing. The source is native RGB565.
bool swims_panel_open(void);
bool swims_panel_present(const uint16_t *frame, int stride, const lv_area_t *areas, unsigned count);
void swims_panel_close(void);
