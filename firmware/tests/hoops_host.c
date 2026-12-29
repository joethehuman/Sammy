// Host LVGL acceptance test. Link the project's pinned LVGL and zlib, and embed
// hoops.atlas with the _binary_hoops_atlas_start symbol as the IDF build does.
#include <assert.h>
#include <stdio.h>
#include <stdalign.h>
#include "sammy_hoops.c"
// Observe events at the same LVGL clock and input edges as the board.
static unsigned cue_counts[GAME_AUDIO_EFFECT_COUNT];
static bool music_playing;
void game_audio_start(game_audio_game_t game_id) {
    assert(game_id == GAME_AUDIO_HOOPS);
    music_playing = true;
}
void game_audio_effect(game_audio_effect_t effect) { cue_counts[effect]++; }
void game_audio_end_music(void) { music_playing = false; }
void game_audio_stop(void) { music_playing = false; }

static alignas(16) uint16_t tiles[466*8],output[466*466],saved[466*466];
static bool pressed;
static lv_point_t position={232,410};
static lv_indev_t *pointer;
static void flush(lv_display_t *d,const lv_area_t *a,uint8_t *p){
    int width=a->x2-a->x1+1;
    for(int y=a->y1;y<=a->y2;y++)memcpy(output+y*466+a->x1,p+(y-a->y1)*2*width,2*width);
    lv_display_flush_ready(d);
}
static void read_pointer(lv_indev_t *p,lv_indev_data_t *d){(void)p;d->point=position;d->state=pressed?LV_INDEV_STATE_PRESSED:LV_INDEV_STATE_RELEASED;}
static void step(unsigned ms){lv_tick_inc(ms);sammy_hoops_tick(lv_tick_get());lv_timer_handler();}
static void frames(int n){while(n-->0)step(33);}
static void edge(bool down){pressed=down;lv_indev_read(pointer);}
static void swipe(int dx,int rise,unsigned ms){position=(lv_point_t){232,410};edge(true);step(ms);position.x+=dx*2;position.y-=rise*2;edge(false);}
static void save(const char *path){
    lv_refr_now(NULL);FILE *f=fopen(path,"wb");assert(f);fprintf(f,"P6\n466 466\n255\n");
    for(int i=0;i<466*466;i++){unsigned c=output[i];fputc((c>>11)*255/31,f);fputc(((c>>5)&63)*255/63,f);fputc((c&31)*255/31,f);}fclose(f);
}
static void check_repaint(void){
    lv_refr_now(NULL);memcpy(saved,output,sizeof(saved));lv_obj_invalidate(game.scene);lv_refr_now(NULL);assert(!memcmp(saved,output,sizeof(saved)));
}
static void check_avatars(void)
{
    assert(sammy_hoops_open(lv_screen_active(), AVATAR_PINK));
    assert(game.avatar == AVATAR_PINK);

    // Sample the tip of the snout in the rendered frame, clear of the ball and HUD.
    const int snout_y = 182;
    const int sample = snout_y * SIDE + HP_CX;
    uint16_t snouts[AVATAR_COUNT] = {0};
    for (int avatar = AVATAR_BLUE; avatar < AVATAR_COUNT; ++avatar) {
        sammy_hoops_set_avatar(avatar);
        frames(1);
        const int id = hoops_sammy_art[avatar];
        assert(id >= HOOPS_SAMMY_BLUE && id < HOOPS_ART_COUNT);
        const uint16_t *pixels = (const uint16_t *)(game.art + hoops_art[id].offset);
        const int row = snout_y - hoops_art[id].y;
        const int column = HP_CX - hoops_art[id].x;
        assert(game.pixels[sample] == pixels[row * hoops_art[id].w + column]);
        snouts[avatar] = game.pixels[sample];
        for (int previous = AVATAR_BLUE; previous < avatar; ++previous)
            assert(snouts[avatar] != snouts[previous]);
    }
    sammy_hoops_set_avatar(AVATAR_UNKNOWN);
    frames(1);
    assert(game.pixels[sample] == snouts[AVATAR_BLUE]);
    check_repaint();
    sammy_hoops_close();
}

int main(int argc,char **argv){
    (void)argc;(void)argv;
    hp_outcome_t expected[]={HP_MADE,HP_BACKBOARD,HP_LONG,HP_RIM_OUT,HP_SHORT,HP_WIDE};
    hp_input_t samples[]={{1,0},{1.25f,0},{1.72f,0},{1,12},{.65f,0},{1,40}};
    for(int i=0;i<6;i++)assert(hp_plan(samples[i]).outcome==expected[i]);
    unsigned cases=0;
    for(float depth=.45f;depth<=1.72f;depth+=.025f)for(int side=-65;side<=65;side+=5){
        hp_plan_t p=hp_plan((hp_input_t){depth,side});cases++;
        for(int i=0;i<=100;i++){
            hp_point_t b=hp_aftermath(p,i/100.f);
            if(p.outcome==HP_LONG)assert(b.y+b.r<HP_RIM);
            if((p.outcome==HP_BACKBOARD||p.outcome==HP_RIM_OUT)&&b.y>=HP_RIM&&b.y<=HP_RIM+14)assert(fabsf(b.x-HP_CX)>=HP_INNER-b.r);
        }
    }
    lv_init();lv_display_t *display=lv_display_create(466,466);lv_display_set_color_format(display,LV_COLOR_FORMAT_RGB565);
    lv_display_set_buffers(display,tiles,NULL,sizeof(tiles),LV_DISPLAY_RENDER_MODE_PARTIAL);lv_display_set_flush_cb(display,flush);
    pointer=lv_indev_create();lv_indev_set_type(pointer,LV_INDEV_TYPE_POINTER);lv_indev_set_read_cb(pointer,read_pointer);
    check_avatars();
    sammy_hoops_open(lv_screen_active(), AVATAR_BLUE);assert(game.phase==READY);frames(2);save("/tmp/sammy-hoops-native-ready.ppm");
    swipe(0,61,160);
    assert(game.shot_count == 1 && game.shots[0].plan.outcome == HP_MADE);
    assert(music_playing && cue_counts[GAME_AUDIO_SHOOT] == 1 && cue_counts[GAME_AUDIO_SWISH] == 0);
    swipe(0,61,100); // Too early to release again.
    assert(game.shot_count == 1 && cue_counts[GAME_AUDIO_SHOOT] == 1);
    step(20);
    swipe(0,61,100); // The second swipe can begin before the new ball is ready.
    assert(game.shot_count == 2 && !game.shots[0].landed && game.shots[1].plan.outcome == HP_MADE);
    step(60);
    swipe(0,90,160);
    assert(game.shot_count == 3 && game.shots[2].plan.outcome == HP_BACKBOARD);
    for (int i = 0; i < 10; i++) { step(33); check_repaint(); }
    assert(game.score == 1 && best == 1 && game.record_broken);
    assert(cue_counts[GAME_AUDIO_SWISH] == 1 && cue_counts[GAME_AUDIO_RIM] == 0);
    uint32_t first_record_at = game.record_at;
    save("/tmp/sammy-hoops-native-live.ppm");
    while (!game.shots[game.shot_count-1].landed) step(33);
    save("/tmp/sammy-hoops-native-backboard.ppm");
    frames(30);
    assert(game.score == 2 && best == 2 && game.record_at == first_record_at);

    swipe(0,110,55);
    assert(game.shots[0].plan.outcome == HP_LONG);
    frames(45);
    assert(game.score == 2 && game.shot_count == 0);
    assert(cue_counts[GAME_AUDIO_RIM] == 1 && cue_counts[GAME_AUDIO_SWISH] == 2);
    swipe(14,61,160);
    assert(game.shots[0].plan.outcome == HP_RIM_OUT);
    step(game.shots[0].arrives - lv_tick_get() - 33);
    assert(cue_counts[GAME_AUDIO_RIM] == 1);
    step(33);
    assert(cue_counts[GAME_AUDIO_RIM] == 2);
    step(game.ends - lv_tick_get() - 5000);
    for (unsigned seconds = 5; seconds > 0; seconds--) {
        assert(game.seconds == seconds && cue_counts[GAME_AUDIO_CLOCK] == 6 - seconds);
        step(seconds > 1 ? 1000 : 490);
    }
    swipe(0,61,160);
    step(60);
    swipe(0,61,160);
    step(60);
    swipe(0,61,160); // Started before the buzzer but released after it.
    assert(game.phase == LIVE && game.shot_count == 2);
    assert(!music_playing && cue_counts[GAME_AUDIO_BUZZER] == 1 && cue_counts[GAME_AUDIO_SWISH] == 2);
    swipe(0,61,160);
    assert(game.shot_count == 2);
    frames(35);
    assert(game.phase == OVER && game.score == 4 && best == 4);
    assert(cue_counts[GAME_AUDIO_SWISH] == 4 && cue_counts[GAME_AUDIO_BUZZER] == 1);

    step(400);
    for (int i = 0; i < 4; i++) {
        swipe(0,61,160);
        frames(40);
        assert(game.phase == LIVE && game.score == (unsigned)i + 1 && !game.record_broken);
    }
    swipe(0,61,160);
    frames(30);
    assert(game.record_broken && best == 5 && game.score == 5 && music_playing);
    sammy_hoops_close();assert(!sammy_hoops_active()&&!game.art);
    assert(!music_playing);
    for(int i=0;i<3;i++){
        sammy_hoops_open(lv_screen_active(), AVATAR_BLUE);
        assert(best == 5 && game.score == 0 && !game.record_broken);
        frames(2);sammy_hoops_close();assert(!game.art);
    }
    // At maximum cadence the shot pool must accept every release for a full round.
    sammy_hoops_open(lv_screen_active(), AVATAR_BLUE);
    unsigned releases = 0;
    do {
        swipe(0,61,160);
        releases++;
        assert(game.last_launch == lv_tick_get());
        step(RELOAD_MS - 160);
    } while ((int32_t)(game.ends - lv_tick_get()) > 160);
    frames(45);
    assert(releases > 100 && game.phase == OVER && game.score == releases && best == releases);
    sammy_hoops_close();
    printf("Native Hoops: %u shot cases; avatar changes, touch, scoring, rebounds, repaint, restart and reopen passed.\n",cases);
}
