// Optional bench counters. No allocation, logging or I2C from the ISR.
#include "swipe_trace.h"
#ifdef SAMMY_SWIPE_TRACE
#include "esp_attr.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_lv_adapter_input.h"
#include "esp_timer.h"

static DRAM_ATTR volatile unsigned interrupts;
static unsigned last_irq, first_irqs, first_errors, empty_reads;
static bool down;

typedef struct {
    const char *result, *panel;
    bool active, pending, drawing, settled;
    lv_point_t start, last;
    unsigned irqs, reads, errors, changes, touch, previous, max_gap, elapsed;
    unsigned frames, tiles, pixels, first, latest, worst_gap;
    unsigned frame, frame_sum, worst_frame, io, submit, wait;
} swipe_metrics_t;

static swipe_metrics_t trace;

static unsigned us(void) { return (unsigned)esp_timer_get_time(); }

static void IRAM_ATTR interrupt(esp_lcd_touch_handle_t tp, void *ctx)
{
    interrupts++;
}

// Same read/get pair and return semantics as adapter 0.6.4. This runs
// after the binary semaphore, unlike PRESSING which can repeat a point.
static esp_err_t read_touch(esp_lcd_touch_handle_t tp, esp_lcd_touch_point_data_t *points,
                            uint8_t *count, uint8_t capacity, void *ctx)
{
    unsigned irq = interrupts;
    unsigned delta = irq - last_irq;
    last_irq = irq;
    esp_err_t read = esp_lcd_touch_read_data(tp);
    esp_err_t status = esp_lcd_touch_get_data(tp, points, count, capacity);
    bool pressed = status == ESP_OK && *count;
    unsigned error = read != ESP_OK || status != ESP_OK;
    if (!down) {
        first_irqs = delta;
        first_errors = error;
        if (!pressed && delta) empty_reads++;
    } else if (trace.active && !trace.result) {
        unsigned now = us();
        trace.irqs += delta;
        trace.reads++;
        trace.errors += error;
        trace.max_gap = LV_MAX(trace.max_gap, now-trace.previous);
        trace.previous = now;
        if (pressed && (points[0].x != trace.last.x || points[0].y != trace.last.y)) {
            trace.last = (lv_point_t){points[0].x, points[0].y};
            trace.changes++;
        }
    }
    down = pressed;
    return status;
}

static void report(void)
{
    trace.active = false;
    ESP_LOGI("swipe", "%s %s y=%d dx=%d dy=%d irq=%u reads=%u changed=%u err=%u contact_us=%u max_read_gap_us=%u",
             trace.panel ? trace.panel : "-", trace.result ? trace.result : "interrupted",
             (int)trace.start.y, (int)(trace.last.x-trace.start.x), (int)(trace.last.y-trace.start.y),
             trace.irqs, trace.reads, trace.changes, trace.errors, trace.elapsed, trace.max_gap);
    if (!trace.frames) return;
    ESP_LOGI("swipe", "frames=%u tiles=%u px=%u first_us=%u mean_gap_us=%u max_gap_us=%u refresh_us=%u max_refresh_us=%u submit_us=%u wait_us=%u",
             trace.frames, trace.tiles, trace.pixels, trace.first-trace.touch,
             trace.frames > 1 ? (trace.latest-trace.first)/(trace.frames-1) : 0,
             trace.worst_gap, trace.frame_sum, trace.worst_frame, trace.submit, trace.wait);
}

void swipe_trace_begin(lv_point_t point)
{
    if (trace.active) report();
    unsigned now = us();
    trace = (swipe_metrics_t){.active=true, .start=point, .last=point, .touch=now, .previous=now,
                            .irqs=first_irqs, .reads=1, .errors=first_errors};
}

void swipe_trace_move(void)
{
    if (trace.active) trace.pending = true;
}

void swipe_trace_end(const char *result, const char *panel)
{
    trace.elapsed = us()-trace.touch;
    trace.result = result;
    trace.panel = panel;
    if (!panel) report();
}

void swipe_trace_settled(void)
{
    if (!trace.active || !trace.result) return;
    trace.settled = true;
    if (!trace.pending) report();
}

static void frame_event(lv_event_t *event)
{
    if (!trace.active || !trace.pending) return;
    unsigned now = us();
    switch (lv_event_get_code(event)) {
    case LV_EVENT_REFR_START:
        trace.frame = now;
        break;
    case LV_EVENT_FLUSH_WAIT_START:
        trace.io = now;
        break;
    case LV_EVENT_FLUSH_WAIT_FINISH:
        trace.wait += now-trace.io;
        break;
    case LV_EVENT_FLUSH_START:
        if (!trace.drawing) {
            if (!trace.frames) trace.first = now;
            else trace.worst_gap = LV_MAX(trace.worst_gap, now-trace.latest);
            trace.latest = now;
            trace.frames++;
            trace.drawing = true;
        }
        trace.io = now;
        trace.tiles++;
        trace.pixels += lv_area_get_size(lv_event_get_param(event));
        break;
    case LV_EVENT_FLUSH_FINISH:
        trace.submit += now-trace.io;
        break;
    case LV_EVENT_REFR_READY:
        if (!trace.drawing) break;
        trace.frame_sum += now-trace.frame;
        trace.worst_frame = LV_MAX(trace.worst_frame, now-trace.frame);
        trace.pending = trace.drawing = false;
        if (trace.settled) report();
        break;
    default: break;
    }
}

static void heap_summary(lv_timer_t *timer)
{
    if (trace.active || down) return;
    if (empty_reads) {
        ESP_LOGI("swipe", "irq_reads_without_contact=%u", empty_reads);
        empty_reads = 0;
    }
    const unsigned dma = MALLOC_CAP_INTERNAL | MALLOC_CAP_DMA;
    const unsigned ram = MALLOC_CAP_SPIRAM;
    ESP_LOGI("swipe", "dma_free=%u largest=%u min=%u psram_free=%u largest=%u min=%u",
             heap_caps_get_free_size(dma), heap_caps_get_largest_free_block(dma), heap_caps_get_minimum_free_size(dma),
             heap_caps_get_free_size(ram), heap_caps_get_largest_free_block(ram), heap_caps_get_minimum_free_size(ram));
}

void swipe_trace_init(lv_display_t *display, lv_indev_t *input)
{
    const esp_lv_adapter_touch_callbacks_t callbacks = {.on_interrupt=interrupt, .custom_touch_read=read_touch};
    if (esp_lv_adapter_set_touch_callbacks(input, &callbacks) != ESP_OK) {
        ESP_LOGW("swipe", "Touch instrumentation unavailable");
        return;
    }
    lv_display_add_event_cb(display, frame_event, LV_EVENT_ALL, NULL);
    lv_timer_create(heap_summary, 5000, NULL);
}
#endif
