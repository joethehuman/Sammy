#include "battery.h"

#include <stdbool.h>
#include <stdint.h>
#include "bsp/esp-bsp.h"
#include "driver/i2c_master.h"

// AXP2101 main-cell telemetry. The board's audio and touch drivers own the bus.
enum {
    PMU_ADDRESS = 0x34, REG_STATUS = 0x00, REG_MODULE_ENABLE = 0x18,
    REG_BATTERY_DETECT = 0x68, REG_PERCENT = 0xa4,
    BATTERY_PRESENT = 1 << 3, VBUS_GOOD = 1 << 5, GAUGE_ENABLED = 1 << 3,
};

static i2c_master_dev_handle_t pmu;

static bool read_register(uint8_t reg, uint8_t *data, size_t count)
{
    // A single 10 ms tick can expire just as this shared-bus read starts.
    // Allow one full tick even at a tick boundary.
    return i2c_master_transmit_receive(pmu, &reg, 1, data, count, 20) == ESP_OK;
}

// A cell can supplement a weak USB supply. Require both status registers
// from one transaction, even if the last gauge reading said discharging.
bool battery_on_cell(void)
{
    uint8_t status[2];
    return pmu && read_register(REG_STATUS, status, sizeof(status)) &&
           (status[0] & (BATTERY_PRESENT | VBUS_GOOD)) == BATTERY_PRESENT &&
           ((status[1] >> 5) & 3) == 2;
}

battery_reading_t battery_read(void)
{
    battery_reading_t reading = { .state = BATTERY_UNAVAILABLE, .percent = -1 };
    if (!pmu) {
        const i2c_device_config_t config = {
            .dev_addr_length = I2C_ADDR_BIT_LEN_7, .device_address = PMU_ADDRESS, .scl_speed_hz = 100000,
        };
        i2c_master_bus_handle_t bus = bsp_i2c_get_handle();
        if (!bus || i2c_master_bus_add_device(bus, &config, &pmu) != ESP_OK) return reading;
    }

    uint8_t status[2], enabled, percent;
    if (!read_register(REG_STATUS, status, sizeof(status))) return reading;
    if (!(status[0] & BATTERY_PRESENT)) {
        if (read_register(REG_BATTERY_DETECT, &enabled, 1) && (enabled & 1)) reading.state = BATTERY_ABSENT;
        return reading;
    }

    const int direction = (status[1] >> 5) & 3;
    if (direction == 1) reading.state = BATTERY_CHARGING;
    else if (direction == 2) reading.state = BATTERY_DISCHARGING;
    else if (status[0] & VBUS_GOOD) reading.state = BATTERY_EXTERNAL_POWER;
    // Direction 00 is standby and 11 is reserved. Neither proves discharge.

    if (read_register(REG_MODULE_ENABLE, &enabled, 1) && (enabled & GAUGE_ENABLED) &&
        read_register(REG_PERCENT, &percent, 1) && percent <= 100) {
        reading.percent = percent;
    }
    return reading;
}
