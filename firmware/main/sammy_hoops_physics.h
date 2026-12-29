#pragma once
#include <stdbool.h>
#include <math.h>

// Same logical world and trajectories as the reviewed browser prototype.
enum { HP_SIDE=233, HP_CX=116, HP_RIM=88, HP_OUTER=16, HP_INNER=14,
       HP_HOME_Y=166, HP_HOME_R=11, HP_PUSH=90, HP_FLIGHT=735, HP_LAND=330 };
typedef enum { HP_MADE, HP_BACKBOARD, HP_RIM_OUT, HP_LONG, HP_SHORT, HP_WIDE } hp_outcome_t;
typedef struct { float depth, side; } hp_input_t;
typedef struct { float x, y, r, spin; } hp_point_t;
typedef struct { hp_input_t input; hp_point_t contact; float t; hp_outcome_t outcome; bool impact; } hp_plan_t;
static inline float hp_clamp(float n,float a,float b){return fmaxf(a,fminf(b,n));}
static inline float hp_mix(float a,float b,float t){return a+(b-a)*t;}
static inline hp_input_t hp_measure(float dx,float rise,float ms){
    float energy=rise*.70f+fminf(rise/fmaxf(55,ms),1.4f)*43;
    float error=(energy-59)/60;
    return (hp_input_t){1+hp_clamp(error*(.20f+.33f*fminf(1,fabsf(error))),-.55f,.72f),hp_clamp(dx/fmaxf(rise,1),-1.8f,1.8f)*52};
}
static inline hp_point_t hp_project(hp_input_t s,float t){
    float scale=1-.32f*t*s.depth,arc=64+fmaxf(0,s.depth-1)*32;
    float height=hp_mix(200-HP_HOME_Y+9,44/.68f,t)+4*arc*t*(1-t);
    return (hp_point_t){hp_mix(HP_CX+1,HP_CX,t)+s.side*t,200-68*t*s.depth-height*scale,HP_HOME_R*scale,(s.side<0?-1:1)*t*3.1f};
}
static inline hp_outcome_t hp_at_hoop(hp_input_t s){
    hp_point_t p=hp_project(s,1);
    float x=(p.x-HP_CX)/(HP_INNER-p.r),y=(p.y-HP_RIM)/4.5f,e=hypotf(x,y);
    if(e<=1)return HP_MADE;
    if(e<1.4f||(fabsf(p.y-HP_RIM)<5+p.r*.3f&&fabsf(p.x-HP_CX)<HP_OUTER+p.r))return HP_RIM_OUT;
    if(fabsf(x)>fabsf(y))return HP_WIDE;
    return p.y<HP_RIM?HP_LONG:HP_SHORT;
}
static inline bool hp_touches_board(hp_point_t p){
    float rx[10],ry[10],x[46],y[46];int count=1;
    x[0]=HP_CX;y[0]=HP_RIM-2+.78f;
    for(int i=0;i<10;i++){
        float a=(-70+i*140.f/9)*.01745329252f,r=41-9*powf(fabsf(i-4.5f)/4.5f,1.55f);
        rx[i]=sinf(a)*r;ry[i]=-cosf(a)*r;
    }
    for(int i=0;i<9;i++){
        float tx=(rx[i]+rx[i+1])*.5f*1.115f,ty=(ry[i]+ry[i+1])*.5f*1.115f;
        float xx[5]={rx[i],hp_mix(rx[i],tx,.37f),tx,hp_mix(rx[i+1],tx,.37f),rx[i+1]};
        float yy[5]={ry[i],hp_mix(ry[i],ty,.76f),ty,hp_mix(ry[i+1],ty,.76f),ry[i+1]};
        for(int j=0;j<5;j++){x[count]=HP_CX+xx[j]*.78f;y[count++]=HP_RIM-2+yy[j]*.78f;}
    }
    bool inside=false;
    for(int i=0,j=count-1;i<count;j=i++){
        if((y[j]>p.y)!=(y[i]>p.y)&&p.x<(x[i]-x[j])*(p.y-y[j])/(y[i]-y[j])+x[j])inside=!inside;
        float dx=x[i]-x[j],dy=y[i]-y[j],d=dx*dx+dy*dy;
        float u=hp_clamp(((p.x-x[j])*dx+(p.y-y[j])*dy)/(d?d:1),0,1);
        if(hypotf(p.x-x[j]-u*dx,p.y-y[j]-u*dy)<=p.r)return true;
    }
    return inside;
}
static inline hp_plan_t hp_plan(hp_input_t s){
    hp_plan_t plan={.input=s,.t=1,.outcome=hp_at_hoop(s)};
    float board=1.10f/s.depth;
    if(board<=1&&hp_touches_board(hp_project(s,board))){plan.t=board;plan.outcome=HP_BACKBOARD;plan.impact=true;}
    if(hp_at_hoop(s)==HP_RIM_OUT){
        float lo=.5f,hi=1;
        for(int i=0;i<16;i++){float t=(lo+hi)/2;hp_point_t p=hp_project(s,t);if(p.y+p.r>=HP_RIM-1)hi=t;else lo=t;}
        if(!plan.impact||hi<plan.t){plan.t=hi;plan.outcome=HP_RIM_OUT;plan.impact=true;}
    }
    plan.contact=hp_project(s,plan.t);return plan;
}
static inline unsigned hp_settle(hp_outcome_t kind){return kind==HP_MADE?320:kind==HP_BACKBOARD?520:kind==HP_RIM_OUT?460:420;}
static inline hp_point_t hp_aftermath(hp_plan_t a,float t){
    hp_point_t p=a.contact;float side=p.x<HP_CX?-1:1;
    p.r*=1-.18f*t;p.spin+=t;
    if(a.outcome==HP_MADE){p.x=hp_mix(p.x,HP_CX,t*.75f);p.y+=32*t*t;}
    else if(a.outcome==HP_BACKBOARD||a.outcome==HP_RIM_OUT){p.x+=side*36*(1-(1-t)*(1-t));p.y+=(a.outcome==HP_BACKBOARD?68:48)*t*t-22*sinf(3.141592654f*t);}
    else if(a.outcome==HP_LONG){p.y=fminf(HP_RIM-10,p.y+18*t*t);p.r=a.contact.r*(1-.38f*t);}
    else{p.x+=side*10*t;p.y+=48*t*t+8*t;}
    return p;
}
