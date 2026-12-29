#include "sammy_power.h"
#include "battery.h"
#include "bsp/esp-bsp.h"
#include "driver/gpio.h"
#include "driver/usb_serial_jtag.h"
#include "esp_log.h"
#include "esp_pm.h"
#include "esp_sleep.h"
#include "esp_timer.h"
#include <stdatomic.h>

#if !CONFIG_FREERTOS_USE_TICKLESS_IDLE || !CONFIG_USJ_NO_AUTO_LS_ON_CONNECTION || !CONFIG_PM_LIGHT_SLEEP_CALLBACKS
#error "Reconfigure firmware with the battery sleep settings from sdkconfig.defaults"
#endif

// The display lock protects the pause, its deadline and LVGL's clock. Only
// the display worker pauses itself. ISRs and network tasks just signal it.
enum { PAUSED = 1, WAKE = 2 };
static TaskHandle_t worker;
static esp_pm_lock_handle_t keep_awake;
static bool paused;
static uint32_t paused_at, resume_at;
static atomic_uint light_ms;

static uint32_t now_ms(void) { return esp_timer_get_time() / 1000; }
bool sammy_light_sleep_ready(void) { return worker != NULL; }
unsigned sammy_light_sleep_ms(void) { return atomic_load(&light_ms); }

static esp_err_t IRAM_ATTR count_sleep(int64_t us, void *arg)
{
    atomic_fetch_add(&light_ms, (uint32_t)(us + 500) / 1000);
    return ESP_OK;
}

void sammy_sleep_interrupt(void)
{
    if (worker) xTaskNotify(worker, WAKE, eSetBits);
}

static void IRAM_ATTR button_wake(void *arg)
{
    // Mask the active level until the ordinary 10 ms debounce loop has
    // consumed the whole gesture. In particular, a held PWR cannot call.
    gpio_intr_disable((gpio_num_t)(uintptr_t)arg);
    BaseType_t yield = pdFALSE;
    if (worker) xTaskNotifyFromISR(worker, WAKE, eSetBits, &yield);
    if (yield) portYIELD_FROM_ISR();
}

static void resume_task(void *unused)
{
    TickType_t wait = portMAX_DELAY;
    for (;;) {
        uint32_t events = 0;
        xTaskNotifyWait(0, UINT32_MAX, &events, wait);
        wait = portMAX_DELAY;
        if (bsp_display_lock(portMAX_DELAY) != ESP_OK) {
            wait = 1; // Retry even if the last notification was a wake.
            continue;
        }
        if (paused) {
            uint32_t now = now_ms();
            int32_t remaining = (int32_t)(resume_at - now);
            // A button or a network result can arrive while arming. WAKE
            // wins even if both notifications arrived before this task ran.
            if (events == PAUSED && remaining >= portTICK_PERIOD_MS) {
                wait = pdMS_TO_TICKS(remaining);
            } else {
                esp_pm_lock_acquire(keep_awake);
                gpio_intr_disable(GPIO_NUM_0);
                gpio_intr_disable(GPIO_NUM_3);
                lv_tick_inc(now - paused_at);
                paused = false;
                esp_lv_adapter_resume();
            }
        }
        bsp_display_unlock();
    }
}

static bool enable_sleep(void)
{
    esp_pm_config_t config;
    if (esp_pm_get_configuration(&config) != ESP_OK ||
        esp_pm_lock_create(ESP_PM_NO_LIGHT_SLEEP, 0, "display", &keep_awake) != ESP_OK ||
        esp_pm_lock_acquire(keep_awake) != ESP_OK) return false;

    esp_err_t result = gpio_install_isr_service(0);
    if (result != ESP_OK && result != ESP_ERR_INVALID_STATE) return false;
    if (gpio_wakeup_enable(GPIO_NUM_0, GPIO_INTR_LOW_LEVEL) != ESP_OK ||
        gpio_wakeup_enable(GPIO_NUM_3, GPIO_INTR_HIGH_LEVEL) != ESP_OK ||
        esp_sleep_enable_gpio_wakeup() != ESP_OK) return false;
    const gpio_num_t pins[] = { GPIO_NUM_0, GPIO_NUM_3 };
    for (unsigned i = 0; i < 2; ++i) {
        if (gpio_isr_handler_add(pins[i], button_wake, (void *)(uintptr_t)pins[i]) != ESP_OK ||
            gpio_intr_disable(pins[i]) != ESP_OK) return false;
    }

    esp_pm_sleep_cbs_register_config_t callbacks = { .exit_cb = count_sleep };
    config.light_sleep_enable = true;
    return esp_pm_light_sleep_register_cbs(&callbacks) == ESP_OK &&
           esp_pm_configure(&config) == ESP_OK &&
           xTaskCreate(resume_task, "display_wake", 3072, NULL, 4, &worker) == pdPASS;
}

void sammy_sleep_init(void)
{
    if (!enable_sleep()) ESP_LOGW("sammy", "Light sleep unavailable, keeping ordinary standby");
}

void sammy_sleep_until(uint32_t now, uint32_t wait_ms)
{
    static uint32_t last_check;
    static bool retry;
    if (!worker || paused || wait_ms < 3 * portTICK_PERIOD_MS || usb_serial_jtag_is_connected()) return;
    if (retry && now - last_check < SAMMY_POWER_CHECK_MS) return;
    last_check = now;
    retry = true;
    if (!battery_on_cell() || usb_serial_jtag_is_connected()) return;

    // Arm before sampling both pins again to close the race with a press.
    if (gpio_intr_enable(GPIO_NUM_0) != ESP_OK || gpio_intr_enable(GPIO_NUM_3) != ESP_OK ||
        !gpio_get_level(GPIO_NUM_0) || gpio_get_level(GPIO_NUM_3) ||
        esp_lv_adapter_pause(-1) != ESP_OK) {
        gpio_intr_disable(GPIO_NUM_0);
        gpio_intr_disable(GPIO_NUM_3);
        return;
    }

    retry = false;
    paused = true;
    paused_at = now_ms();
    resume_at = now + wait_ms;
    esp_pm_lock_release(keep_awake);
    xTaskNotify(worker, PAUSED, eSetBits);
}
