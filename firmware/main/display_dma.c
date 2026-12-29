#include "esp_lv_adapter_display.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "esp_lcd_panel_commands.h"
#include "esp_lcd_panel_ops.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "display_power.h"
#include "swims_panel.h"
#include "src/draw/sw/lv_draw_sw_utils.h"
#include <string.h>
#include "esp_memory_utils.h"

lv_display_t *__real_esp_lv_adapter_register_display(const esp_lv_adapter_display_config_t *config);

static esp_lcd_panel_io_handle_t panel_io;
static esp_lcd_panel_handle_t lcd;
static uint16_t *swim_tile;
enum { SWIM_TILE_PIXELS = 8192 };

static enum { PANEL_ON, PANEL_ASLEEP, PANEL_WAKING, PANEL_ERROR } panel_state;
static int64_t transition_started;

// A parameter transaction with no command or payload waits for queued SPI
// DMA. Both LVGL and the game's direct renderer use the same panel and task.
static bool wait_for_panel(void)
{
    return esp_lcd_panel_io_tx_param(panel_io, -1, NULL, 0) == ESP_OK;
}

// Block on the SPI driver instead of spinning through each tile transfer.
// Leave LVGL's own completion check in place before it reuses the buffer.
static void wait_for_tile(lv_event_t *event)
{
    wait_for_panel();
}

// The display stays black until LVGL has sent a complete fresh frame. A
// parameter transfer waits for the final SPI color transaction to finish.
static void show_after_redraw(lv_event_t *event)
{
    if (panel_state != PANEL_WAKING) return;
    panel_state = esp_lcd_panel_disp_on_off(lcd, true) == ESP_OK ? PANEL_ON : PANEL_ERROR;
    if (panel_state == PANEL_ERROR) ESP_LOGE("display", "Panel enable failed");
    else ESP_LOGI("display", "Panel wake in %u ms", (unsigned)((esp_timer_get_time() - transition_started) / 1000));
}

// BSP 3.0.0 hardcodes two 50-row PSRAM tiles. Its QSPI driver then needs up
// to 46,600 contiguous internal bytes per flush, even after Wi-Fi starts.
lv_display_t *__wrap_esp_lv_adapter_register_display(const esp_lv_adapter_display_config_t *config)
{
    esp_lv_adapter_display_config_t panel = *config;
    panel.profile.buffer_height = 8;
    panel.profile.use_psram = false;
    panel.profile.require_double_buffer = false;
    lv_display_t *display = __real_esp_lv_adapter_register_display(&panel);
    if (display) {
        panel_io = config->panel_io;
        lcd = config->panel;
        lv_display_add_event_cb(display, wait_for_tile, LV_EVENT_FLUSH_WAIT_START, NULL);
        lv_display_add_event_cb(display, show_after_redraw, LV_EVENT_REFR_READY, NULL);
        const lv_draw_buf_t *tile = lv_display_get_buf_active(display);
        ESP_LOGI("display", "QSPI tile bytes=%u internal_dma=%d", (unsigned)tile->data_size,
                 esp_ptr_internal(tile->data) && esp_ptr_dma_capable(tile->data));
    }
    return display;
}

bool swims_panel_open(void)
{
    if (!lcd || !panel_io) return false;
    if (!swim_tile) swim_tile = heap_caps_malloc(SWIM_TILE_PIXELS*sizeof(*swim_tile), MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA);
    return swim_tile != NULL;
}

// CO5300 datasheet 7.5.11–12. Use the controller's normal Sleep In/Out
// commands over QSPI. The component's deeper DSTBON path resets the panel
// and replays the BSP's two 600 ms delays and full-brightness startup.
static esp_err_t sleep_command(int cmd)
{
    const int write_command = (0x02 << 24) | (cmd << 8);
    return esp_lcd_panel_io_tx_param(panel_io, write_command, NULL, 0);
}

static void wait_for_sleep_transition(int64_t started)
{
    int64_t remaining = 120000 - (esp_timer_get_time() - started);
    if (remaining > 0) vTaskDelay(pdMS_TO_TICKS((remaining + 999) / 1000) + 1);
}

void sammy_panel_sleep(void)
{
    lv_display_t *display = lv_display_get_default();
    lv_display_enable_invalidation(display, false);
    lv_timer_pause(lv_display_get_refr_timer(display));
    bool ok = wait_for_panel() && esp_lcd_panel_disp_on_off(lcd, false) == ESP_OK &&
              sleep_command(LCD_CMD_SLPIN) == ESP_OK;
    transition_started = esp_timer_get_time();
    panel_state = ok ? PANEL_ASLEEP : PANEL_ERROR;
    if (!ok) ESP_LOGW("display", "Panel sleep failed, keeping brightness at zero");
}

void sammy_panel_wake(void)
{
    // Avoid blocking button polling on entry. Only a very fast wake still
    // has time left on the first transition.
    wait_for_sleep_transition(transition_started);
    transition_started = esp_timer_get_time();
    bool ok = sleep_command(LCD_CMD_SLPOUT) == ESP_OK;
    wait_for_sleep_transition(esp_timer_get_time());
    if (!ok) {
        ESP_LOGW("display", "Retrying wake with a panel reset");
        ok = esp_lcd_panel_reset(lcd) == ESP_OK && esp_lcd_panel_init(lcd) == ESP_OK;
    }
    panel_state = ok ? PANEL_WAKING : PANEL_ERROR;
    lv_display_t *display = lv_display_get_default();
    lv_display_enable_invalidation(display, true);
    lv_obj_invalidate(lv_screen_active());
    lv_timer_resume(lv_display_get_refr_timer(display));
}

const char *sammy_panel_status(void)
{
    switch (panel_state) {
        case PANEL_ASLEEP: return "sleep";
        case PANEL_WAKING: return "waking";
        case PANEL_ON: return "on";
        default: return "error";
    }
}

bool swims_panel_present(const uint16_t *frame, int stride, const lv_area_t *areas, unsigned count)
{
    if (!swim_tile || !wait_for_panel()) return false;
    for (unsigned i = 0; i < count; ++i) {
        const lv_area_t *a = &areas[i];
        const int width = lv_area_get_width(a);
        const int max_rows = (SWIM_TILE_PIXELS / width) & ~1;
        for (int y = a->y1; y <= a->y2; ) {
            const int rows = LV_MIN(max_rows, a->y2 - y + 1);
            for (int row = 0; row < rows; ++row)
                memcpy(swim_tile + row*width, frame + (y + row)*stride + a->x1, width*sizeof(*frame));
            lv_draw_sw_rgb565_swap(swim_tile, (unsigned)(width*rows));
            if (esp_lcd_panel_draw_bitmap(lcd, a->x1, y, a->x2 + 1, y + rows, swim_tile) != ESP_OK ||
                !wait_for_panel()) return false;
            y += rows;
        }
    }
    return true;
}

void swims_panel_close(void)
{
    if (swim_tile && wait_for_panel()) {
        free(swim_tile);
        swim_tile = NULL;
    }
}
