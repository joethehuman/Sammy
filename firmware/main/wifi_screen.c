#include "wifi_screen.h"
#include "menu_palette.h"
#include "device_screen.h"
#include "esp_log.h"
#include "sammy_wifi.h"
#include "wifi_phone.h"
#include <stdio.h>
#include <string.h>

LV_FONT_DECLARE(settings_font_24);
typedef enum { NEARBY, STORED, DETAIL, EDIT, CONFIRM, PHONE } page_t;
static struct {
    lv_obj_t *root, *field, *status, *dot;
    lv_timer_t *timer;
    net_view_t view;
    net_ap_t selected;
    page_t page, list_page;
    unsigned ticket;
    bool redraw, failed;
    char notice[64];
} ui;

static void go(page_t page)
{
    if (ui.page == PHONE || page == PHONE) wifi_phone_request(page == PHONE);
    ui.page = page;
    ui.redraw = true;
    ui.failed = false;
    ui.notice[0] = 0;
}

#if LV_FONT_MONTSERRAT_22
#define READABLE_FONT (&lv_font_montserrat_22)
#else
#define READABLE_FONT LV_FONT_DEFAULT
#endif

static lv_obj_t *text(lv_obj_t *parent, const char *s, bool pixel)
{
    lv_obj_t *l = lv_label_create(parent);
    lv_obj_set_style_text_font(l, pixel ? &settings_font_24 : READABLE_FONT, 0);
    lv_obj_set_style_text_color(l, lv_color_hex(MENU_INK), 0);
    lv_label_set_text(l, s);
    return l;
}

static lv_obj_t *line(const char *s, int y, int width, bool pixel)
{
    lv_obj_t *l = text(ui.root, s, pixel);
    lv_label_set_long_mode(l, LV_LABEL_LONG_MODE_DOTS);
    lv_obj_set_size(l, width, (pixel ? settings_font_24.line_height : READABLE_FONT->line_height) + 4);
    lv_obj_set_style_text_align(l, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(l, LV_ALIGN_TOP_MID, 0, y);
    return l;
}

static lv_obj_t *button(lv_obj_t *parent, const char *s, int x, int y, int w, int h, lv_event_cb_t cb, void *data)
{
    lv_obj_t *b = lv_button_create(parent);
    lv_obj_set_size(b, w, h);
    lv_obj_set_pos(b, x, y);
    lv_obj_set_style_bg_color(b, lv_color_hex(MENU_WIFI_BED), 0);
    lv_obj_set_style_radius(b, 7, 0);
    lv_obj_set_style_shadow_width(b, 0, 0);
    lv_obj_set_style_pad_all(b, 3, 0);
    if (s) {
        lv_obj_t *l = text(b, s, false);
        lv_obj_set_width(l, w-14);
        lv_obj_set_style_text_align(l, LV_TEXT_ALIGN_CENTER, 0);
        lv_label_set_long_mode(l, LV_LABEL_LONG_MODE_DOTS);
        lv_obj_center(l);
    }
    lv_obj_add_event_cb(b, cb, LV_EVENT_CLICKED, data);
    return b;
}

static bool saved(const net_ap_t *ap)
{
    for (int i = 0; i < ui.view.saved_count; ++i)
        if (ui.view.saved[i].security == ap->security && !strcmp(ui.view.saved[i].name, ap->name)) return true;
    return false;
}

static void change(lv_event_t *e)
{
    page_t page = (page_t)(uintptr_t)lv_event_get_user_data(e);
    if (page == NEARBY || page == STORED) ui.list_page = page;
    go(page);
}

static void nav(const char *s, int x, int y, int w, page_t page)
{
    button(ui.root, s, x, y, w, 44, change, (void *)(uintptr_t)page);
}

static void back(lv_event_t *e)
{
    (void)e;
    if (ui.page == NEARBY || ui.page == STORED) wifi_screen_close();
    else if (ui.page == CONFIRM) go(DETAIL);
    else go(ui.list_page);
}

static void select_ap(lv_event_t *e)
{
    ui.selected = *(const net_ap_t *)lv_event_get_user_data(e);
    go(!saved(&ui.selected) && ui.selected.security == NET_PERSONAL ? EDIT : DETAIL);
}

static void refresh(lv_event_t *e)
{
    (void)e;
    sammy_wifi_scan();
}

static void result_notice(const char *s, bool failed)
{
    ui.failed = failed;
    if (failed) {
        ESP_LOGW("wifi_screen", "%s", s);
        s = "";
    }
    if (ui.dot) lv_obj_set_flag(ui.dot, LV_OBJ_FLAG_HIDDEN, !failed);
    snprintf(ui.notice, sizeof(ui.notice), "%s", s);
    if (ui.status) {
        lv_obj_set_style_text_font(ui.status, LV_FONT_DEFAULT, 0);
        lv_label_set_text(ui.status, s);
    }
}

static void action(lv_event_t *e)
{
    (void)e;
    if (ui.ticket) return;
    if (ui.page == CONFIRM) ui.ticket = sammy_wifi_forget(&ui.selected);
    else if (ui.page == EDIT) {
        const char *pass = lv_textarea_get_text(ui.field);
        if (strlen(pass) < 8 || strlen(pass) > 63) {
            result_notice("Wi-Fi password length out of range", true); return;
        }
        ui.ticket = sammy_wifi_join(&ui.selected, pass);
    } else if (saved(&ui.selected)) ui.ticket = sammy_wifi_use_saved(&ui.selected);
    else ui.ticket = sammy_wifi_join(&ui.selected, "");
    result_notice(ui.ticket ? (ui.page == CONFIRM ? "Forgetting..." : "Joining...") : "Busy", !ui.ticket);
}

static void list_page(void)
{
    line("NETWORKS", 38, 200, true);
    char state[64] = "";
    if (ui.view.connected[0]) snprintf(state, sizeof(state), "Connected to %s", ui.view.connected);
    ui.status = line(ui.notice[0] ? ui.notice : state, 77, 298, false);
    if (ui.notice[0]) lv_obj_set_style_text_font(ui.status, LV_FONT_DEFAULT, 0);
    nav("Nearby", 88, 104, 140, NEARBY);
    nav("Saved", 238, 104, 140, STORED);
    bool nearby = ui.page == NEARBY;
    lv_obj_t *tab = lv_obj_get_child(ui.root, nearby ? 2 : 3);
    lv_obj_set_style_border_width(tab, 2, 0);
    lv_obj_set_style_border_color(tab, lv_color_hex(MENU_ACCENT), 0);

    lv_obj_t *list = lv_obj_create(ui.root);
    lv_obj_remove_style_all(list);
    lv_obj_set_pos(list, 48, 159);
    lv_obj_set_size(list, 370, 172);
    lv_obj_set_scroll_dir(list, LV_DIR_VER);
    const net_ap_t *aps = nearby ? ui.view.nearby : ui.view.saved;
    int count = nearby ? ui.view.nearby_count : ui.view.saved_count;
    if (!count) lv_obj_center(text(list, nearby ? (ui.view.scanning ? "Scanning..." : "No networks found") :
                                              "No saved networks yet", false));
    for (int i = 0; i < count; ++i) {
        char row[70];
        const char *tag = saved(&aps[i]) && nearby ? "  /  Saved" :
                          aps[i].security == NET_OPEN ? "  /  Open" :
                          aps[i].security == NET_UNSUPPORTED ? "  /  Unsupported" : "";
        snprintf(row, sizeof(row), "%s%s", aps[i].name, tag);
        button(list, row, 3, 52*i, 360, 48, select_ap, (void *)&aps[i]);
    }
    button(ui.root, "Back", 80, 345, 90, 45, back, NULL);
    lv_obj_t *scan = button(ui.root, ui.view.scanning ? NULL : "Scan", 177, 345, 101, 45, refresh, NULL);
    if (ui.view.scanning) {
        lv_obj_remove_flag(scan, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_t *spinner = lv_spinner_create(scan);
        lv_obj_set_size(spinner, 24, 24);
        lv_obj_set_style_arc_width(spinner, 3, LV_PART_MAIN);
        lv_obj_set_style_arc_width(spinner, 3, LV_PART_INDICATOR);
        lv_obj_set_style_arc_color(spinner, lv_color_hex(MENU_BG), LV_PART_MAIN);
        lv_obj_set_style_arc_color(spinner, lv_color_hex(MENU_ACCENT), LV_PART_INDICATOR);
        lv_obj_center(spinner);
    }
    nav("Phone", 285, 345, 98, PHONE);
}

static void reveal(lv_event_t *e)
{
    bool hide = !lv_textarea_get_password_mode(ui.field);
    lv_textarea_set_password_mode(ui.field, hide);
    lv_label_set_text(lv_obj_get_child(lv_event_get_target_obj(e), 0), hide ? "Show" : "Hide");
}

// Keep the ten-letter row in the widest band. The three pages cover all printable ASCII.
#define K (1 | LV_BUTTONMATRIX_CTRL_POPOVER)
#define ROW10 K,K,K,K,K,K,K,K,K,K
#define ROW9 K,K,K,K,K,K,K,K,K
#define MODE (2 | LV_KEYBOARD_CTRL_BUTTON_FLAGS)
static const char *const lower[] = {"q","w","e","r","t","y","u","i","o","p","\n",
    "a","s","d","f","g","h","j","k","l","\n","ABC","z","x","c","v","b","n","m",LV_SYMBOL_BACKSPACE,"\n","1#"," ",LV_SYMBOL_LEFT,LV_SYMBOL_RIGHT,""};
static const char *const upper[] = {"Q","W","E","R","T","Y","U","I","O","P","\n",
    "A","S","D","F","G","H","J","K","L","\n","abc","Z","X","C","V","B","N","M",LV_SYMBOL_BACKSPACE,"\n","1#"," ",LV_SYMBOL_LEFT,LV_SYMBOL_RIGHT,""};
static const lv_buttonmatrix_ctrl_t alpha_ctrl[] = {ROW10,ROW9,MODE,K,K,K,K,K,K,K,2,MODE,5,1,1};
static const char *const symbols[] = {"1","2","3","4","5","6","7","8","9","0","\n",
    "!","@","#","$","%","^","&","*","(",")","-","_","\n",
    "=","+","[","]","{","}","\\","|",";",":","'","\"","\n",
    "abc",",",".","<",">","/","?","`","~"," ",LV_SYMBOL_BACKSPACE,""};
static const lv_buttonmatrix_ctrl_t symbol_ctrl[] = {ROW10,ROW10,K,K,ROW10,K,K,MODE,K,K,K,K,K,K,K,K,K,2};

static void editor(void)
{
    line(ui.selected.name, 49, 286, false);
    ui.status = line("Wi-Fi password (8-63 bytes)", 78, 330, false);
    lv_obj_set_style_text_font(ui.status, LV_FONT_DEFAULT, 0);
    ui.field = lv_textarea_create(ui.root);
    lv_obj_set_style_text_font(ui.field, READABLE_FONT, 0);
    lv_obj_set_style_bg_color(ui.field, lv_color_hex(MENU_WIFI_BED), 0);
    lv_obj_set_style_text_color(ui.field, lv_color_hex(MENU_INK), 0);
    lv_obj_set_style_border_color(ui.field, lv_color_hex(MENU_ACCENT), 0);
    lv_textarea_set_one_line(ui.field, true);
    lv_textarea_set_password_mode(ui.field, true);
    lv_textarea_set_max_length(ui.field, 63);
    lv_obj_set_pos(ui.field, 74, 104);
    lv_obj_set_size(ui.field, 228, 48);
    button(ui.root, "Show", 309, 104, 78, 48, reveal, NULL);
    lv_obj_t *kb = lv_keyboard_create(ui.root);
    lv_keyboard_set_map(kb, LV_KEYBOARD_MODE_TEXT_LOWER, lower, alpha_ctrl);
    lv_keyboard_set_map(kb, LV_KEYBOARD_MODE_TEXT_UPPER, upper, alpha_ctrl);
    lv_keyboard_set_map(kb, LV_KEYBOARD_MODE_SPECIAL, symbols, symbol_ctrl);
    lv_keyboard_set_mode(kb, LV_KEYBOARD_MODE_TEXT_LOWER);
    lv_obj_set_align(kb, LV_ALIGN_TOP_LEFT);
    lv_obj_set_pos(kb, 39, 168);
    lv_obj_set_size(kb, 388, 183);
    lv_obj_set_style_bg_opa(kb, LV_OPA_TRANSP, 0);
    lv_obj_set_style_pad_all(kb, 2, 0);
    lv_obj_set_style_pad_gap(kb, 3, 0);
    lv_obj_set_style_bg_color(kb, lv_color_hex(MENU_WIFI_BED), LV_PART_ITEMS);
    lv_obj_set_style_text_color(kb, lv_color_hex(MENU_INK), LV_PART_ITEMS);
    lv_obj_set_style_text_font(kb, READABLE_FONT, LV_PART_ITEMS);
    lv_keyboard_set_textarea(kb, ui.field);
    lv_keyboard_set_popovers(kb, true);
    button(ui.root, "Back", 117, 365, 108, 48, back, NULL);
    button(ui.root, "Join", 241, 365, 108, 48, action, NULL);
}

static void detail(void)
{
    line(ui.page == CONFIRM ? "FORGET NETWORK" : "NETWORK", 62, 300, true);
    line(ui.selected.name, 113, 340, false);
    bool known = saved(&ui.selected);
    bool unsupported = ui.selected.security == NET_UNSUPPORTED;
    ui.status = line(ui.page == CONFIRM ? "Remove from auto-join?" : unsupported ? "Unsupported security" :
                     known ? "Saved for auto-join" : "Open network", 147, 360, false);
    if (ui.page == CONFIRM) button(ui.root, "Forget network", 115, 211, 236, 52, action, NULL);
    else if (!unsupported) {
        button(ui.root, "Join network", 115, 188, 236, 52, action, NULL);
        if (known) {
            if (ui.selected.security == NET_PERSONAL) nav("Change password", 115, 249, 236, EDIT);
            nav("Forget network", 115, 304, 236, CONFIRM);
        }
    }
    button(ui.root, "Back", 168, 368, 130, 45, back, NULL);
}

static wifi_phone_view_t phone;

static void phone_page(void)
{
    line("PHONE SETUP", 45, 270, true);
    if (phone.running) line("Scan to join Sammy", 79, 310, false);
    if (phone.running) {
        lv_obj_t *qr = lv_qrcode_create(ui.root);
        lv_qrcode_set_size(qr, 207);
        lv_qrcode_set_dark_color(qr, lv_color_black());
        lv_qrcode_set_light_color(qr, lv_color_white());
        lv_qrcode_set_quiet_zone(qr, true);
        lv_obj_align(qr, LV_ALIGN_TOP_MID, 0, 114);
        lv_qrcode_update(qr, phone.qr, strlen(phone.qr));
    }
    if (!phone.failed) line(phone.status[0] ? phone.status : "Starting phone setup...", 340, 355, false);
    button(ui.root, "Back", 168, 374, 130, 45, back, NULL);
}

bool wifi_screen_busy(void)
{
    return ui.root && (ui.ticket || (ui.page == PHONE && phone.running));
}

static void render(void)
{
    ui.redraw = false;
    ui.field = ui.status = ui.dot = NULL;
    lv_obj_clean(ui.root);
    if (ui.page == NEARBY || ui.page == STORED) list_page();
    else if (ui.page == EDIT) editor();
    else if (ui.page == PHONE) phone_page();
    else detail();
    ui.dot = device_screen_create_status_dot(ui.root);
    bool list = ui.page == NEARBY || ui.page == STORED;
    bool offline = list && (!ui.view.connected[0] || !ui.view.available || ui.view.scan_failed);
    lv_obj_set_flag(ui.dot, LV_OBJ_FLAG_HIDDEN, !(ui.failed || offline || (ui.page == PHONE && phone.failed)));
}

static void update(lv_timer_t *timer)
{
    (void)timer;
    if (ui.page == PHONE) {
        wifi_phone_view_t state;
        wifi_phone_view(&state);
        if (memcmp(&phone, &state, sizeof(state))) { phone = state; ui.redraw = true; }
    }
    unsigned before = ui.view.revision;
    sammy_wifi_view(&ui.view);
    net_result_t result;
    if (sammy_wifi_result(ui.ticket, &result)) {
        ui.ticket = 0;
        if (result.success) {
            go(ui.list_page);
        }
        result_notice(result.message, !result.success);
    }
    if (ui.redraw || (before != ui.view.revision && (ui.page == NEARBY || ui.page == STORED))) render();
}

void wifi_screen_open(lv_obj_t *parent)
{
    if (ui.root) return;
    ui.root = lv_obj_create(parent);
    lv_obj_remove_style_all(ui.root);
    lv_obj_remove_flag(ui.root, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_size(ui.root, 466, 466);
    lv_obj_set_style_bg_color(ui.root, lv_color_hex(MENU_BG), 0);
    lv_obj_set_style_bg_opa(ui.root, LV_OPA_COVER, 0);
    ui.list_page = NEARBY;
    go(NEARBY);
    sammy_wifi_scan();
    update(NULL);
    ui.timer = lv_timer_create(update, 120, NULL);
}

void wifi_screen_close(void)
{
    if (!ui.root) return;
    if (ui.page == PHONE) wifi_phone_request(false);
    memset(&phone, 0, sizeof(phone));
    lv_timer_delete(ui.timer);
    lv_obj_delete(ui.root);
    memset(&ui, 0, sizeof(ui));
}

void wifi_screen_open_phone(lv_obj_t *parent)
{
    wifi_screen_open(parent);
    go(PHONE);
    update(NULL);
}
