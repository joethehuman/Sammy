#include "sammy_hoops.h"
#include "game_audio.h"
#include "sammy_hoops_physics.h"
#include "hoops_art.h"
#include "src/misc/cache/instance/lv_image_cache.h"
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <zlib.h>
#ifdef ESP_PLATFORM
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "nvs.h"
#include "swims_panel.h"
#endif

enum { SIDE=233, PANEL=466, PIXELS=SIDE*SIDE, PANEL_PIXELS=PANEL*PANEL, ROUND_MS=30000 };
enum { RELOAD_MS = 220, CELEBRATION_MS = 1100,
       // Longest flight plus rebound, rounded up, with one slot for the next release.
       MAX_SHOTS = (HP_FLIGHT + 520) / RELOAD_MS + 2 };
typedef struct {
    hp_plan_t plan;
    uint32_t started, arrives;
    bool landed;
} shot_t;

typedef enum { READY, LIVE, OVER, UNAVAILABLE } phase_t;
static struct {
    lv_obj_t *screen,*scene;
    lv_image_dsc_t image;
    uint8_t *art;
    uint16_t *pixels,*previous,*panel;
    phase_t phase;
    sammy_avatar_t avatar;
    shot_t shots[MAX_SHOTS];
    unsigned shot_count, score, seconds;
    bool direct, first, dragging, record_broken;
    uint32_t frame_at, last_launch, ends, press_at, finished, record_at;
    float press_x,press_y,drag_x,drag_y;
} game;

// Keep the record in RAM across game closes, including if flash is unavailable.
static uint32_t best;
#ifdef ESP_PLATFORM
static nvs_handle_t record_store;
static bool record_store_open;

static void open_record(void) {
    esp_err_t err = nvs_open("device_settings", NVS_READWRITE, &record_store);
    if (err == ESP_OK) {
        uint32_t saved = 0;
        err = nvs_get_u32(record_store, "hoops_best", &saved);
        if (err == ESP_OK || err == ESP_ERR_NVS_NOT_FOUND) {
            best = LV_MAX(best, saved);
            record_store_open = true;
            return;
        }
        nvs_close(record_store);
    }
    ESP_LOGW("hoops", "Could not load high score (%s)", esp_err_to_name(err));
}

static void save_record(void) {
    if (!record_store_open) return;
    esp_err_t err = nvs_set_u32(record_store, "hoops_best", best);
    if (err == ESP_OK) err = nvs_commit(record_store);
    if (err != ESP_OK) ESP_LOGW("hoops", "Could not save high score (%s)", esp_err_to_name(err));
}
#endif

static uint16_t color(unsigned c){return ((c>>19)&31)<<11|((c>>10)&63)<<5|((c>>3)&31);}
static void box(int x,int y,int w,int h,unsigned c){
    uint16_t rgb=color(c);
    for(int v=LV_MAX(0,y);v<LV_MIN(SIDE,y+h);v++)
        for(int u=LV_MAX(0,x);u<LV_MIN(SIDE,x+w);u++)game.pixels[v*SIDE+u]=rgb;
}
static void line(float x,float y,float u,float v,unsigned c,int size){
    int n=LV_MAX(1,(int)ceilf(fmaxf(fabsf(u-x),fabsf(v-y))));
    for(int i=0;i<=n;i++)box(lroundf(hp_mix(x,u,(float)i/n)),lroundf(hp_mix(y,v,(float)i/n)),size,size,c);
}
static void oval(int x,int y,int rx,int ry,unsigned c){
    for(int j=-ry;j<=ry;j++){
        int w=(int)floorf(rx*sqrtf(fmaxf(0,1-(float)(j*j)/(ry*ry))));
        box(x-w,y+j,2*w+1,1,c);
    }
}
static void art(int id,int dx,int dy){
    int w=hoops_art[id].w,h=hoops_art[id].h;
    const uint16_t *rgb=(const uint16_t *)(game.art+hoops_art[id].offset);
    const uint8_t *alpha=(const uint8_t *)rgb+w*h*2;
    for(int y=0;y<h;y++)for(int x=0;x<w;x++){
        int u=x+hoops_art[id].x+dx,v=y+hoops_art[id].y+dy;
        if(u>=0&&u<SIDE&&v>=0&&v<SIDE&&(!hoops_art[id].masked||alpha[y*w+x]))game.pixels[v*SIDE+u]=rgb[y*w+x];
    }
}
static void ball(hp_point_t p){
    static const unsigned shades[4][3]={{0xff9877,0xec6e61,0xbc5560},{0xfff1cb,0xf6d69d,0xcda980},{0x84ddce,0x4cb4ae,0x38878d},{0xffe3a4,0xf7bf72,0xd78e60}};
    float cs=cosf(p.spin),sn=sinf(p.spin);
    for(int j=-(int)ceilf(p.r);j<=p.r;j++)for(int i=-(int)ceilf(p.r);i<=p.r;i++){
        float a=i/p.r,b=j/p.r,d=a*a+b*b;if(d>1)continue;
        unsigned c=0x3d4255;
        if(d<(1-1/p.r)*(1-1/p.r)){
            float z=sqrtf(1-d),u=a*cs+b*sn,v=b*cs-a*sn,phi=atan2f(v*.88f+z*.40f,u+.32f*z)+3.141592654f;
            int band=(int)floorf(phi/(3.141592654f/4))%4;
            c=shades[band][a*.37f+b*.66f>.45f?2:a*.37f+b*.66f>-.15f?1:0];
            if((u+.28f)*(u+.28f)+(v+.38f)*(v+.38f)<.018f)c=0xfff3ce;
        }
        box(lroundf(p.x+i),lroundf(p.y+j),1,1,c);
    }
    if(p.r>8){box(lroundf(p.x-p.r*.5f),lroundf(p.y-p.r*.57f),3,1,0xfff4d4);box(lroundf(p.x-p.r*.61f),lroundf(p.y-p.r*.46f),2,1,0xfff4d4);}
}
static void hoop_back(void){
    oval(HP_CX,HP_RIM,16,4,0x693e58);oval(HP_CX,HP_RIM-1,15,3,0xf2a18b);oval(HP_CX,HP_RIM,14,2,0x504251);
}
static void hoop_front(float tug){
    int y=HP_RIM+lroundf(tug);float end=y+14+tug;
    for(int i=0;i<=8;i++){
        float f=i/8.f,x=hp_mix(101,131,f),bot=hp_mix(108,124,f),s=sinf(3.141592654f*f);
        float ay=y+s*3,bx=hp_mix(x,bot,.52f),by=y+8+s*2,cy=end+s;
        unsigned c=i%2?0xeaca9d:0xffe3b2;
        line(x,ay,bx,by,c,1);line(bx,by,bot,cy,c,1);
        if(i<8){float nx=hp_mix(x+3.75f,bot+2,.52f);line(x,ay,nx,by,0xf5deab,1);line(nx,by,bot,cy,0xf5deab,1);}
    }
    line(108,end,112,end+1,0xdba582,1);line(112,end+1,120,end+1,0xdba582,1);line(120,end+1,124,end,0xdba582,1);
    float px[6]={100,103,109,123,129,132},py[6]={HP_RIM,y+2,y+4,y+4,y+2,HP_RIM};
    for(int i=1;i<6;i++)line(px[i-1],py[i-1],px[i],py[i],0x673e51,3);
    for(int i=1;i<6;i++)line(px[i-1],py[i-1]-1,px[i],py[i]-1,0xfc9372,3);
    for(int i=2;i<5;i++)line(px[i-1],py[i-1],px[i],py[i],0xffce9b,1);
}
static const uint8_t glyphs[36][5]={
    {7,5,5,5,7},{2,6,2,2,7},{7,1,7,4,7},{7,1,7,1,7},{5,5,7,1,1},{7,4,7,1,7},{7,4,7,5,7},{7,1,2,2,2},{7,5,7,5,7},{7,5,7,1,7},
    {2,5,7,5,5},{6,5,6,5,6},{7,4,4,4,7},{6,5,5,5,6},{7,4,6,4,7},{7,4,6,4,4},{7,4,5,5,7},{5,5,7,5,5},{7,2,2,2,7},{1,1,1,5,7},{5,5,6,5,5},{4,4,4,4,7},{5,7,7,5,5},{5,7,7,7,5},{7,5,5,5,7},{7,5,7,4,4},{7,5,5,7,1},{6,5,6,5,5},{7,4,7,1,7},{7,2,2,2,2},{5,5,5,5,7},{5,5,5,5,2},{5,5,7,7,5},{5,5,2,5,5},{5,5,2,2,2},{7,1,2,4,7}
};
static void text(const char *s,int x,int y,int scale,unsigned c){
    for(;*s;s++,x+=4*scale){
        int id=*s>='0'&&*s<='9'?*s-'0':*s>='A'&&*s<='Z'?*s-'A'+10:-1;
        if(id<0)continue;
        for(int row=0;row<5;row++)for(int col=0;col<3;col++)if(glyphs[id][row]&(1<<(2-col)))box(x+col*scale,y+row*scale,scale,scale,c);
    }
}
static void label(const char *s,int y,unsigned c){int w=strlen(s)*4-1,x=HP_CX-w/2;box(x-4,y-3,w+8,11,0x1b4a59);text(s,x,y,1,c);}
static void scoreboard(void){
    // This is the same fixed panel as the approved game, without a font dependency.
    box(85,15,62,19,0x1a4c5c);box(81,19,69,11,0x1a4c5c);
    box(86,15,59,1,0xb2ded0);box(85,32,62,1,0x37727c);box(115,19,1,11,0x548587);
    oval(90,24,4,4,0xa6deca);oval(90,24,3,3,0x1a4c5c);line(90,21,90,24,0xd3e8c9,1);line(90,24,92,25,0xd3e8c9,1);
    line(121,23,123,28,0xe6c9a9,1);line(123,28,126,28,0xe6c9a9,1);line(126,28,128,23,0xe6c9a9,1);box(120,21,10,2,0xffab8d);
    char value[12];snprintf(value,sizeof(value),"%02u",game.seconds);text(value,97,19,2,game.seconds<=5?0xffae91:0xfff0c7);
    snprintf(value,sizeof(value),"%02u",game.score);
    text(value,133,game.score < 100 ? 19 : 22,game.score < 100 ? 2 : 1,0xfff0c7);
    char record[20];
    snprintf(record,sizeof(record),"BEST %u",(unsigned)best);
    label(record,37,0xffdc89);
}
static void present(void){
    int x1=SIDE,y1=SIDE,x2=-1,y2=-1;
    for(int y=0;y<SIDE;y++)for(int x=0;x<SIDE;x++){
        int i=y*SIDE+x;if(!game.first&&game.pixels[i]==game.previous[i])continue;
        x1=LV_MIN(x1,x);x2=LV_MAX(x2,x);y1=LV_MIN(y1,y);y2=LV_MAX(y2,y);game.previous[i]=game.pixels[i];
        uint16_t p=game.pixels[i];int dst=y*2*PANEL+x*2;
        game.panel[dst]=game.panel[dst+1]=game.panel[dst+PANEL]=game.panel[dst+PANEL+1]=p;
    }
    game.first=false;if(x2<x1)return;
    lv_area_t dirty={x1*2,y1*2,x2*2+1,y2*2+1};
#ifdef ESP_PLATFORM
    if(game.direct&&swims_panel_present(game.panel,PANEL,&dirty,1))return;
    game.direct=false;
#endif
    lv_obj_invalidate_area(game.scene,&dirty);
}
static void start(uint32_t now) {
    game.phase = LIVE;
    game.ends = now + ROUND_MS;
    game.seconds = ROUND_MS / 1000;
    game_audio_start(GAME_AUDIO_HOOPS);
    game.score = game.shot_count = 0;
    game.record_broken = false;
}

static void launch(uint32_t now, hp_input_t input) {
    if (game.shot_count == MAX_SHOTS) return;
    hp_plan_t plan = hp_plan(input);
    game.shots[game.shot_count++] = (shot_t){
        .plan = plan, .started = now,
        .arrives = now + HP_PUSH + lroundf((HP_FLIGHT - HP_PUSH) * plan.t)
    };
    game.last_launch = now;
    game_audio_effect(GAME_AUDIO_SHOOT);
}

static void land(shot_t *shot, uint32_t now) {
    shot->landed = true;
    if (shot->plan.impact) game_audio_effect(GAME_AUDIO_RIM);
    if (shot->plan.outcome != HP_MADE) return;
    game_audio_effect(GAME_AUDIO_SWISH);
    if (++game.score <= best) return;
    best = game.score;
#ifdef ESP_PLATFORM
    save_record();
#endif
    if (!game.record_broken) {
        game.record_broken = true;
        game.record_at = now;
    }
}

static void update_clock(uint32_t now) {
    if (game.phase != LIVE) return;
    int32_t left = (int32_t)(game.ends - now);
    unsigned seconds = left > 0 ? (unsigned)(left + 999) / 1000 : 0;
    if (seconds == game.seconds) return;
    game.seconds = seconds;
    if (seconds == 0) {
        game_audio_end_music();
        game_audio_effect(GAME_AUDIO_BUZZER);
    } else if (seconds <= 5) {
        game_audio_effect(GAME_AUDIO_CLOCK);
    }
}

static void advance_shots(uint32_t now) {
    unsigned remaining = 0;
    bool airborne = false;
    for (unsigned i = 0; i < game.shot_count; i++) {
        shot_t shot = game.shots[i];
        if ((int32_t)(now - shot.arrives) >= 0) {
            if (!shot.landed) land(&shot, now);
            if (now - shot.arrives >= hp_settle(shot.plan.outcome)) continue;
        } else {
            airborne = true;
        }
        game.shots[remaining++] = shot;
    }
    game.shot_count = remaining;
    if (game.phase == LIVE && (int32_t)(now - game.ends) >= 0) {
        game.dragging = false;
        if (!airborne) {
            game.phase = OVER;
            game.finished = now;
        }
    }
}

typedef enum { IN_HAND, BEHIND_BOARD, IN_NET, REBOUND, IN_FRONT } layer_t;
typedef struct {
    hp_point_t point;
    layer_t layer;
    float progress;
} ball_frame_t;

static ball_frame_t ball_frame(const shot_t *shot, uint32_t now) {
    hp_plan_t plan = shot->plan;
    if (shot->landed) {
        float t = (float)(now - shot->arrives) / hp_settle(plan.outcome);
        layer_t layer = plan.outcome == HP_LONG ? BEHIND_BOARD : plan.outcome == HP_MADE ? IN_NET : REBOUND;
        return (ball_frame_t){hp_aftermath(plan, t), layer, t};
    }
    uint32_t elapsed = now - shot->started;
    if (elapsed < HP_PUSH) return (ball_frame_t){.layer = IN_HAND};
    float t = (float)(elapsed - HP_PUSH) / (HP_FLIGHT - HP_PUSH);
    hp_point_t p = hp_project(plan.input, t);
    layer_t layer = IN_FRONT;
    if (t * plan.input.depth > 1.10f) layer = BEHIND_BOARD;
    else if (plan.outcome == HP_MADE && t > .7f && p.y <= HP_RIM + 4) layer = IN_NET;
    return (ball_frame_t){p, layer, t};
}

static void draw_balls(const ball_frame_t *frames, layer_t layer, uint32_t now) {
    for (unsigned i = 0; i < game.shot_count; i++) {
        if (frames[i].layer != layer) continue;
        const shot_t *shot = &game.shots[i];
        if (layer == IN_FRONT && frames[i].progress > .08f) {
            for (int j = 0; j < 2; j++) {
                hp_point_t trail = hp_project(shot->plan.input, frames[i].progress - (j ? .045f : .08f));
                box(lroundf(trail.x),lroundf(trail.y),2,2,0xe6ebc5);
            }
        }
        ball(frames[i].point);
        if (layer == REBOUND && shot->plan.impact && now - shot->arrives < 110) {
            hp_point_t p = shot->plan.contact;
            float r = p.r + 2;
            for(int d=-1;d<=1;d+=2)line(p.x+d*r,p.y-2,p.x+d*(r+3),p.y-5,0xfff1c8,1);
            line(p.x,p.y-r,p.x,p.y-r-4,0xfff1c8,1);
        }
    }
}

static void celebrate(uint32_t age) {
    int lift = lroundf(3 * sinf(age / (float)CELEBRATION_MS * 3.141592654f));
    int y = 148 - lift;
    label("NEW HIGH SCORE", y, 0xffdc89);
    for (int side = -1; side <= 1; side += 2) {
        int x = HP_CX + side * (34 + (int)(age / 100) % 5);
        int radius = 1 + (age / 140) % 3;
        box(x-radius,y+2,2*radius+1,1,0xffdc89);
        box(x,y+2-radius,1,2*radius+1,0xfff1c8);
    }
}

static void render(uint32_t now){
    update_clock(now);
    advance_shots(now);
    ball_frame_t frames[MAX_SHOTS];
    float tug = 0;
    for (unsigned i = 0; i < game.shot_count; i++) {
        const shot_t *shot = &game.shots[i];
        frames[i] = ball_frame(shot, now);
        uint32_t age = now - shot->arrives;
        if (shot->landed && shot->plan.outcome == HP_MADE && age < 285)
            tug = fmaxf(tug, 3 * sinf(age / 285.f * 3.141592654f));
    }
    memcpy(game.pixels,game.art+hoops_art[HOOPS_COURT].offset,PIXELS*2);
    draw_balls(frames, BEHIND_BOARD, now);
    art(HOOPS_BOARD,0,0);hoop_back();
    draw_balls(frames, IN_NET, now);
    hoop_front(tug);
    draw_balls(frames, REBOUND, now);
    uint32_t elapsed = now - game.last_launch;
    float hop = 0;
    if (game.shot_count && elapsed < HP_LAND) {
        hop = elapsed < HP_PUSH ? sinf(elapsed/(float)HP_PUSH*1.570796327f)
            : powf(cosf((elapsed-HP_PUSH)/(float)(HP_LAND-HP_PUSH)*1.570796327f),2);
    }
    int dx=lroundf(hop),dy=-lroundf(9*hop);
    art(hoops_sammy_art[game.avatar], dx, dy);
    bool accepting = game.phase == LIVE && (int32_t)(game.ends - now) > 0;
    if (game.phase == READY || (game.shot_count && elapsed < HP_PUSH) || (accepting && elapsed >= RELOAD_MS))
        ball((hp_point_t){HP_CX+dx,HP_HOME_Y+dy,HP_HOME_R,0});
    draw_balls(frames, IN_FRONT, now);
    if(game.dragging&&game.press_y-game.drag_y>7){
        hp_input_t aim=hp_measure(game.drag_x-game.press_x,game.press_y-game.drag_y,now-game.press_at);
        for(int i=0;i<3;i++){hp_point_t p=hp_project(aim,.10f+.08f*i);oval(lroundf(p.x),lroundf(p.y),1,1,0xfff2c7);}
    }
    scoreboard();
    if(game.phase==READY)label("SWIPE UP TO SHOOT",132,0xffdc89);
    else if(game.phase==OVER){label("TIME UP",114,0xfff1c8);label("SWIPE TO PLAY AGAIN",130,0xffdc89);}
    if (game.record_broken && now - game.record_at < CELEBRATION_MS) celebrate(now - game.record_at);
    present();
}
static void touch(lv_event_t *event){
    uint32_t now=lv_tick_get();lv_event_code_t code=lv_event_get_code(event);
    if(code==LV_EVENT_PRESS_LOST){game.dragging=false;return;}
    lv_indev_t *indev=lv_event_get_indev(event);if(!indev||game.phase==UNAVAILABLE)return;
    lv_point_t p;lv_indev_get_point(indev,&p);
    if(code==LV_EVENT_PRESSED){
        if ((game.phase == OVER && now - game.finished < 350) ||
            (game.phase == LIVE && (int32_t)(now - game.ends) >= 0)) return;
        game.dragging=true;game.press_at=now;game.press_x=game.drag_x=p.x/2.f;game.press_y=game.drag_y=p.y/2.f;
    }else if(game.dragging){
        game.drag_x=p.x/2.f;game.drag_y=p.y/2.f;
        if(code==LV_EVENT_RELEASED){
            game.dragging=false;float rise=game.press_y-game.drag_y;
            if(rise>=10){
                if (game.phase == LIVE) {
                    if ((int32_t)(now - game.ends) >= 0 || now - game.last_launch < RELOAD_MS) return;
                } else {
                    start(now);
                }
                launch(now, hp_measure(game.drag_x-game.press_x,rise,now-game.press_at));
            }
        }
    }
}
void sammy_hoops_set_avatar(sammy_avatar_t avatar)
{
    game.avatar = avatar > AVATAR_UNKNOWN && avatar < AVATAR_COUNT ? avatar : AVATAR_BLUE;
}

bool sammy_hoops_open(lv_obj_t *parent, sammy_avatar_t avatar){
    if(game.screen)return game.phase!=UNAVAILABLE;
    game.screen=lv_obj_create(parent);lv_obj_remove_style_all(game.screen);lv_obj_set_size(game.screen,PANEL,PANEL);
    lv_obj_remove_flag(game.screen,LV_OBJ_FLAG_SCROLLABLE);lv_obj_add_flag(game.screen,LV_OBJ_FLAG_CLICKABLE);
    size_t bytes=HOOPS_RAW_BYTES+PIXELS*4+PANEL_PIXELS*2;
#ifdef ESP_PLATFORM
    game.art=heap_caps_malloc(bytes,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT);
#else
    game.art=malloc(bytes);
#endif
    uLongf size=HOOPS_RAW_BYTES;
    if(!game.art||uncompress(game.art,&size,hoops_atlas,HOOPS_PACKED_BYTES)!=Z_OK||size!=HOOPS_RAW_BYTES){
        free(game.art);game.art=NULL;game.phase=UNAVAILABLE;
        lv_obj_t *error=lv_label_create(game.screen);lv_label_set_text(error,"Game unavailable\nPWR to exit");lv_obj_center(error);return false;
    }
    game.pixels=(uint16_t *)(game.art+HOOPS_RAW_BYTES);game.previous=game.pixels+PIXELS;game.panel=game.previous+PIXELS;
    game.image=(lv_image_dsc_t){.header={.magic=LV_IMAGE_HEADER_MAGIC,.cf=LV_COLOR_FORMAT_RGB565,.w=PANEL,.h=PANEL,.stride=PANEL*2},.data_size=PANEL_PIXELS*2,.data=(uint8_t *)game.panel};
    game.scene=lv_image_create(game.screen);lv_obj_remove_flag(game.scene,LV_OBJ_FLAG_CLICKABLE);lv_image_set_src(game.scene,&game.image);
    lv_obj_update_layout(game.scene);
#ifdef ESP_PLATFORM
    open_record();
    game.direct=swims_panel_open();
#endif
    game.phase=READY;
    game.seconds = ROUND_MS / 1000;
    sammy_hoops_set_avatar(avatar);
    game.first=true;
    const lv_event_code_t events[]={LV_EVENT_PRESSED,LV_EVENT_PRESSING,LV_EVENT_RELEASED,LV_EVENT_PRESS_LOST};
    for(unsigned i=0;i<sizeof(events)/sizeof(events[0]);i++)lv_obj_add_event_cb(game.screen,touch,events[i],NULL);
    render(lv_tick_get());lv_display_trigger_activity(NULL);
    return true;
}
bool sammy_hoops_active(void){return game.screen!=NULL;}
void sammy_hoops_close(void){
    if(!game.screen)return;
    game_audio_stop();
#ifdef ESP_PLATFORM
    if (record_store_open) nvs_close(record_store);
    record_store_open = false;
    swims_panel_close();
#endif
    lv_obj_delete(game.screen);if(game.art){lv_image_cache_drop(&game.image);free(game.art);}
    memset(&game,0,sizeof(game));lv_display_trigger_activity(NULL);
}
void sammy_hoops_tick(uint32_t now){
    if(!game.screen||game.phase==UNAVAILABLE||now-game.frame_at<33)return;
    game.frame_at=now;render(now);if(game.phase==LIVE)lv_display_trigger_activity(NULL);
}
