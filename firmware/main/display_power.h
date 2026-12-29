#pragma once

// Called with the display locked, once per screen transition.
void sammy_panel_sleep(void);
void sammy_panel_wake(void);
const char *sammy_panel_status(void);
