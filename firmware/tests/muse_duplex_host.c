// cc -std=c11 tests/muse_duplex_host.c main/muse/muse_adpcm.c -o /tmp/muse-duplex
#include "../main/muse_socket_rx.h"
#include "../main/muse_playout.h"
#include "../main/muse/muse_adpcm.h"
#include <assert.h>

int main(void)
{
    muse_ws_frame_t f = {0};
    const uint8_t mask[] = {2,11,57,255};
    uint8_t source[2048];
    for (size_t i=0; i<sizeof source; i++) source[i] = i;
    for (size_t n=0; n<=sizeof source; n++) {
        assert(muse_ws_frame_begin(&f,2,source,n,mask,42));
        assert(!muse_ws_frame_begin(&f,9,source,3,mask,43)); // No interleaved ping.
        size_t header = n<=125 ? 2 : 4;
        assert(f.data[0]==0x82 && f.data[1]==(0x80|(n<=125 ? n : 126)));
        if (n>125) assert((f.data[2]*256 + f.data[3])==(int)n);
        assert(f.size==n+header+4 && !memcmp(f.data+header,mask,4));
        for (size_t i=0; i<n; i++) assert((f.data[header+4+i]^mask[i%4])==source[i]);
        f.size = 0;
    }
    assert(!muse_ws_frame_begin(&f,9,source,126,mask,0));
    assert(muse_ws_frame_begin(&f,2,source,323,mask,0xffffff00));
    uint8_t saved[331];
    assert(sizeof saved==f.size);
    memcpy(saved,f.data,f.size);
    assert(muse_ws_advance(&f,7,false)==MUSE_TX_WAIT);
    uint8_t *pending=f.data+f.offset;
    size_t remaining=f.size-f.offset;
    const int transient[]={-0x6880,-0x6900,0,-0x6880};
    for (size_t i=0;i<sizeof transient/sizeof transient[0];i++) {
        assert(muse_ws_advance(&f,transient[i],transient[i]!=0)==MUSE_TX_WAIT);
        assert(f.data+f.offset==pending && f.size-f.offset==remaining && !memcmp(saved,f.data,f.size));
        assert(!muse_ws_frame_begin(&f,1,source,8,mask,600));
    }
    assert(!muse_ws_expired(&f,0xffffff00u+4499u,false));
    assert(muse_ws_expired(&f,0xffffff00u+4500u,false));
    assert(!muse_ws_expired(&f,0xffffff00u+14999u,true));
    assert(muse_ws_expired(&f,0xffffff00u+15000u,true));
    assert(muse_ws_advance(&f,-5,false)==MUSE_TX_FAILED && f.offset==7);
    assert(muse_ws_advance(&f,remaining+1,false)==MUSE_TX_FAILED && f.offset==7);
    assert(muse_ws_advance(&f,remaining,false)==MUSE_TX_SENT && f.offset==f.size);

    // A partial extended header and body never hold up capture. Split an
    // entire frame at every byte boundary, then consume an adjacent empty ping.
    const size_t bytes = 1280;
    uint8_t packet[1286] = {0x82,126,5,0};
    memcpy(packet+4,source,bytes);
    packet[1284]=0x89; packet[1285]=0;
    for (size_t split=1;split<1284;split++) {
        muse_ws_rx_t rx={0};
        size_t used;
        assert(muse_ws_feed(&rx,packet,split,&used)==MUSE_RX_PART && used==split);
        assert(muse_ws_feed(&rx,packet+split,sizeof(packet)-split,&used)==MUSE_RX_FRAME);
        assert(used==1284-split && rx.size==bytes && !memcmp(rx.payload,source,bytes));
        rx.header_used=rx.used=0;
        assert(muse_ws_feed(&rx,packet+1284,2,&used)==MUSE_RX_FRAME && used==2 && !rx.size);
    }
    const uint8_t bad[][4]={{0x82,127,0,0},{0x89,126,0,126},{0x81,0x80,0,0},{0x02,5,0,0},
        {0x82,126,0,2},{0x82,126,12,128},{0x84,1,0,0}};
    for (size_t i=0;i<sizeof(bad)/sizeof(bad[0]);i++) {
        muse_ws_rx_t rx={0}; size_t used;
        assert(muse_ws_feed(&rx,bad[i],4,&used)==MUSE_RX_BAD);
    }

    muse_playout_t p = {0};
    const size_t startup = muse_live_playout_start(false), recovery = MUSE_LIVE_PLAYOUT_RESTART;
    assert(!muse_playout_poll(&p,16*80,true,startup,recovery,0));
    assert(!muse_playout_poll(&p,16*160,true,startup,recovery,80));
    assert(muse_playout_poll(&p,16*240,true,startup,recovery,160));
    assert(muse_playout_poll(&p,160,true,startup,recovery,390));
    assert(!muse_playout_poll(&p,0,true,startup,recovery,400));
    assert(p.starved && p.empty_at==400);
    assert(!muse_playout_poll(&p,16*400,true,startup,recovery,800));
    assert(muse_playout_poll(&p,16*480,true,startup,recovery,880));
    p = (muse_playout_t){0};
    assert(muse_playout_poll(&p,12,false,startup,recovery,40)); // Short finished phrase.
    assert(!muse_playout_poll(&p,0,false,startup,recovery,50) && !p.starved);

    p = (muse_playout_t){0};
    const size_t followup = muse_live_playout_start(true);
    assert(!muse_playout_poll(&p,16*320,true,followup,recovery,320));
    assert(muse_playout_poll(&p,16*400,true,followup,recovery,400));
    assert(muse_playout_poll(&p,16*100,true,followup,recovery,700)); // A 300 ms delivery hold.
    p = (muse_playout_t){0};
    assert(muse_playout_poll(&p,16*80,false,followup,recovery,80)); // Finished short reply.

    p=(muse_playout_t){0};
    assert(!muse_playout_poll(&p,16*320,true,MUSE_PLAYOUT_START,MUSE_PLAYOUT_RESTART,320));
    assert(muse_playout_poll(&p,16*960,true,MUSE_PLAYOUT_START,MUSE_PLAYOUT_RESTART,960));

    p = (muse_playout_t){0};
    assert(!muse_playout_poll(&p,16*280,true,muse_live_v3_start(false,0),muse_live_v3_restart(0),280));
    assert(muse_playout_poll(&p,16*320,true,muse_live_v3_start(false,0),muse_live_v3_restart(0),320));
    assert(!muse_playout_poll(&p,0,true,muse_live_v3_start(true,0),muse_live_v3_restart(0),640));
    assert(muse_playout_poll(&p,16*320,true,muse_live_v3_start(true,0),muse_live_v3_restart(0),960));
    p = (muse_playout_t){0};
    assert(!muse_playout_poll(&p,16*480,true,muse_live_v3_start(true,1),muse_live_v3_restart(1),480));
    assert(muse_playout_poll(&p,16*560,true,muse_live_v3_start(true,1),muse_live_v3_restart(1),560));

    const uint8_t encoded[] = {0xe8,0x03,0x1c,0,0xf3,0xf7,0x09};
    const int16_t reference[] = {1000,1092,911,1302,461,101,210};
    int16_t actual[7];
    assert(muse_adpcm_unpack(encoded,sizeof encoded,actual,7)==7);
    assert(!memcmp(actual,reference,sizeof actual));
    assert(!muse_adpcm_unpack(encoded,sizeof encoded,actual,6));
    assert(!muse_adpcm_unpack(encoded,3,actual,7));
    const uint8_t bad_index[] = {0,0,89,0};
    const uint8_t bad_nibble[] = {0,0,0,1,0xf0};
    assert(!muse_adpcm_unpack(bad_index,4,actual,7));
    assert(!muse_adpcm_unpack(bad_nibble,5,actual,7));
}
