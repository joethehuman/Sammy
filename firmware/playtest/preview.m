// A Mac display, touch pointer and speaker for the device games.
#import <AppKit/AppKit.h>
#import <AudioToolbox/AudioToolbox.h>
#include <os/lock.h>
#include <stdalign.h>
#include <time.h>
#include "game_audio.h"
#include "game_audio_synth.h"
#include "sammy_hoops.h"
#include "sammy_swims.h"

enum { PANEL_SIZE = 466, BUFFER_FRAMES = GAME_AUDIO_SAMPLE_RATE / 100 };
static game_audio_synth_t synth;
static os_unfair_lock audio_lock = OS_UNFAIR_LOCK_INIT;
static AudioQueueRef speaker;

void game_audio_start(game_audio_game_t game)
{
    os_unfair_lock_lock(&audio_lock);
    game_audio_synth_start(&synth, game);
    os_unfair_lock_unlock(&audio_lock);
}

void game_audio_effect(game_audio_effect_t effect)
{
    os_unfair_lock_lock(&audio_lock);
    game_audio_synth_effect(&synth, effect);
    os_unfair_lock_unlock(&audio_lock);
}

void game_audio_end_music(void)
{
    os_unfair_lock_lock(&audio_lock);
    game_audio_synth_end_music(&synth);
    os_unfair_lock_unlock(&audio_lock);
}

void game_audio_stop(void)
{
    os_unfair_lock_lock(&audio_lock);
    game_audio_synth_stop(&synth);
    os_unfair_lock_unlock(&audio_lock);
}

static void render_audio(void *context, AudioQueueRef queue, AudioQueueBufferRef buffer)
{
    os_unfair_lock_lock(&audio_lock);
    game_audio_synth_render(&synth, buffer->mAudioData, BUFFER_FRAMES);
    os_unfair_lock_unlock(&audio_lock);
    buffer->mAudioDataByteSize = BUFFER_FRAMES * sizeof(int16_t);
    AudioQueueEnqueueBuffer(queue, buffer, 0, NULL);
}

static OSStatus open_speaker(void)
{
    AudioStreamBasicDescription format = {
        .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
        .mSampleRate = GAME_AUDIO_SAMPLE_RATE, .mChannelsPerFrame = 1, .mBitsPerChannel = 16,
        .mBytesPerFrame = 2, .mFramesPerPacket = 1, .mBytesPerPacket = 2,
    };
    OSStatus status = AudioQueueNewOutput(&format, render_audio, NULL, NULL, NULL, 0, &speaker);
    if (status != noErr) return status;
    for (int i = 0; i < 3; ++i) {
        AudioQueueBufferRef buffer;
        status = AudioQueueAllocateBuffer(speaker, BUFFER_FRAMES * sizeof(int16_t), &buffer);
        if (status != noErr) return status;
        render_audio(NULL, speaker, buffer);
    }
    return AudioQueueStart(speaker, NULL);
}

static NSBitmapImageRep *frame;
static alignas(16) uint16_t tiles[PANEL_SIZE * 16];
static lv_indev_t *pointer;
static lv_point_t point;
static bool pressed, frame_dirty;

static void flush(lv_display_t *display, const lv_area_t *area, uint8_t *pixels)
{
    const uint16_t *source = (const uint16_t *)pixels;
    for (int y = area->y1; y <= area->y2; ++y) {
        uint8_t *out = frame.bitmapData + y * frame.bytesPerRow + 4 * area->x1;
        for (int x = area->x1; x <= area->x2; ++x) {
            uint16_t color = *source++;
            *out++ = ((color >> 11) * 255) / 31;
            *out++ = (((color >> 5) & 63) * 255) / 63;
            *out++ = ((color & 31) * 255) / 31;
            *out++ = 255;
        }
    }
    frame_dirty = true;
    lv_display_flush_ready(display);
}

static void read_pointer(lv_indev_t *indev, lv_indev_data_t *data)
{
    data->point = point;
    data->state = pressed ? LV_INDEV_STATE_PRESSED : LV_INDEV_STATE_RELEASED;
}

static uint32_t milliseconds(void)
{
    return (uint32_t)(clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000000);
}

static void setup_display(void)
{
    frame = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:PANEL_SIZE
        pixelsHigh:PANEL_SIZE bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
        colorSpaceName:NSDeviceRGBColorSpace bytesPerRow:4 * PANEL_SIZE bitsPerPixel:32];
    lv_init();
    lv_tick_set_cb(milliseconds);
    lv_display_t *display = lv_display_create(PANEL_SIZE, PANEL_SIZE);
    lv_display_set_color_format(display, LV_COLOR_FORMAT_RGB565);
    lv_display_set_buffers(display, tiles, NULL, sizeof(tiles), LV_DISPLAY_RENDER_MODE_PARTIAL);
    lv_display_set_flush_cb(display, flush);
    pointer = lv_indev_create();
    lv_indev_set_type(pointer, LV_INDEV_TYPE_POINTER);
    lv_indev_set_read_cb(pointer, read_pointer);
}

@interface GameView : NSView
@end

@implementation GameView
- (void)drawRect:(NSRect)dirty
{
    [[NSBezierPath bezierPathWithOvalInRect:self.bounds] addClip];
    [NSGraphicsContext currentContext].imageInterpolation = NSImageInterpolationNone;
    [frame drawInRect:self.bounds];
}

- (void)touch:(NSEvent *)event down:(bool)down
{
    NSPoint location = [self convertPoint:event.locationInWindow fromView:nil];
    point.x = MAX(0, MIN(PANEL_SIZE - 1, (int)location.x));
    point.y = MAX(0, MIN(PANEL_SIZE - 1, PANEL_SIZE - 1 - (int)location.y));
    pressed = down;
    lv_indev_read(pointer);
}

- (void)mouseDown:(NSEvent *)event
{
    NSPoint location = [self convertPoint:event.locationInWindow fromView:nil];
    if ([[NSBezierPath bezierPathWithOvalInRect:self.bounds] containsPoint:location]) [self touch:event down:true];
}
- (void)mouseDragged:(NSEvent *)event { if (pressed) [self touch:event down:true]; }
- (void)mouseUp:(NSEvent *)event { if (pressed) [self touch:event down:false]; }
@end

@interface Preview : NSObject <NSApplicationDelegate>
@property(strong) NSWindow *window;
@property(strong) GameView *view;
@end

@implementation Preview
- (void)chooseGame:(NSSegmentedControl *)selection
{
    pressed = false;
    lv_indev_reset(pointer, NULL);
    sammy_hoops_close();
    sammy_swims_close();
    if (selection.selectedSegment == 1) sammy_hoops_open(lv_screen_active(), AVATAR_BLUE);
    else sammy_swims_open(lv_screen_active(), AVATAR_BLUE);
    lv_refr_now(NULL);
    [self.view setNeedsDisplay:YES];
}

- (void)update:(NSTimer *)timer
{
    uint32_t now = lv_tick_get();
    sammy_swims_tick(now);
    sammy_hoops_tick(now);
    lv_timer_handler();
    if (frame_dirty) [self.view setNeedsDisplay:YES];
    frame_dirty = false;
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification
{
    setup_display();
    NSRect panel = NSMakeRect(12, 12, PANEL_SIZE, PANEL_SIZE);
    self.view = [[GameView alloc] initWithFrame:panel];
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, PANEL_SIZE + 24, PANEL_SIZE + 66)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable
        backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"Sammy Games";
    self.window.backgroundColor = NSColor.controlBackgroundColor;
    [self.window.contentView addSubview:self.view];
    NSSegmentedControl *selector = [NSSegmentedControl segmentedControlWithLabels:@[@"Sammy Swims", @"Sammy Hoops"]
        trackingMode:NSSegmentSwitchTrackingSelectOne target:self action:@selector(chooseGame:)];
    [selector sizeToFit];
    [selector setFrameOrigin:NSMakePoint(round((NSWidth(self.window.contentView.bounds) - NSWidth(selector.frame)) / 2),
                                         NSMaxY(panel) + 12)];
    [self.window.contentView addSubview:selector];
    selector.selectedSegment = 0;
    [self chooseGame:selector];
    [self.window center];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    OSStatus error = open_speaker();
    if (error != noErr) {
        NSAlert *alert = [NSAlert new];
        alert.messageText = @"Couldn’t start the Mac speaker";
        alert.informativeText = [NSString stringWithFormat:@"Choose an audio output in System Settings and reopen Sammy Games (Core Audio %d).", (int)error];
        [alert beginSheetModalForWindow:self.window completionHandler:nil];
    }
    NSTimer *timer = [NSTimer timerWithTimeInterval:1.0 / 60 target:self selector:@selector(update:)
                                           userInfo:nil repeats:YES];
    [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
}

- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)app { return YES; }

- (void)applicationWillTerminate:(NSNotification *)notification
{
    if (speaker) AudioQueueDispose(speaker, true);
}
@end

int main(void)
{
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        Preview *delegate = [Preview new];
        app.delegate = delegate;
        [app run];
        (void)delegate.window;
    }
    return 0;
}
