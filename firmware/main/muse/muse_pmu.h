#pragma once
#include "driver/i2c_master.h"
esp_err_t muse_pmu_init(i2c_master_bus_handle_t bus, bool key_irqs);
esp_err_t muse_pmu_set_key_shutdown(bool on);
esp_err_t muse_pmu_power_off(void);
