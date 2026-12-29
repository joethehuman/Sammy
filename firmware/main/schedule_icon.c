#include "schedule_icon.h"
#include "menu_palette.h"
#include <math.h>

typedef struct {
    lv_layer_t *layer;
    int x, y;
    float scale;
} icon_canvas_t;

static void stroke(icon_canvas_t c, float x1, float y1, float x2, float y2, int width, uint32_t color)
{
    lv_draw_line_dsc_t line;
    lv_draw_line_dsc_init(&line);
    line.p1 = (lv_point_precise_t){c.x + lroundf(x1*c.scale), c.y + lroundf(y1*c.scale)};
    line.p2 = (lv_point_precise_t){c.x + lroundf(x2*c.scale), c.y + lroundf(y2*c.scale)};
    line.width = lroundf(width*c.scale);
    line.color = lv_color_hex(color);
    line.round_start = line.round_end = true;
    lv_draw_line(c.layer, &line);
}

static void arc(icon_canvas_t c, int x, int y, int radius, int width, int from, int to, uint32_t color)
{
    lv_draw_arc_dsc_t a;
    lv_draw_arc_dsc_init(&a);
    a.center = (lv_point_t){c.x + lroundf(x*c.scale), c.y + lroundf(y*c.scale)};
    a.radius = lroundf(radius*c.scale);
    a.width = lroundf(width*c.scale);
    a.start_angle = from;
    a.end_angle = to;
    a.color = lv_color_hex(color);
    lv_draw_arc(c.layer, &a);
}

void schedule_icon_draw(lv_event_t *event)
{
    const schedule_icon_t *icon = lv_event_get_user_data(event);
    lv_area_t bounds;
    lv_obj_get_coords(lv_event_get_target_obj(event), &bounds);
    icon_canvas_t c = {lv_event_get_layer(event), bounds.x1, bounds.y1, lv_area_get_width(&bounds)/32.f};
    uint32_t color = icon->active ? MENU_ACCENT : MENU_TRACK;
    if (icon->alarm) {
        arc(c, 8, 9, 6, 6, 145, 315, color);
        arc(c, 24, 9, 6, 6, 225, 35, color);
        arc(c, 16, 17, 11, 3, 0, 360, color);
        stroke(c, 16, 12, 16, 17, 2, color);
        stroke(c, 16, 17, 20, 20, 2, color);
        stroke(c, 10, 25, 8, 29, 3, color);
        stroke(c, 22, 25, 24, 29, 3, color);
    } else {
        stroke(c, 13, 2, 19, 2, 3, color);
        stroke(c, 16, 3, 16, 7, 3, color);
        stroke(c, 24, 10, 26, 8, 2, color);
        arc(c, 16, 19, 11, 3, 0, 360, MENU_TRACK);
        int deg = icon->degrees;
        if (deg == 360) arc(c, 16, 19, 11, 3, 0, 360, color);
        else if (deg > 0) arc(c, 16, 19, 11, 3, 270, (270 + deg) % 360, color);
        float a = (deg - 90) * (3.14159265f / 180);
        stroke(c, 16, 19, 16 + 5*cosf(a), 19 + 5*sinf(a), 2, color);
    }
}
