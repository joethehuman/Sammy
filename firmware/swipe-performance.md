# Home swipes and panel motion

[Home navigation](main/device_screen.c) tracks the touch from its first sample.
Downward swipes for Settings must begin within the top 40% of the screen.
A horizontal swipe can start anywhere. The volume and brightness rows capture
horizontal gestures and still allow an upward swipe to dismiss Settings.

| Gesture | Result |
| --- | --- |
| Movement within 10 px | Tap remains possible |
| Directed movement of at least 16 px | Preview the panel |
| At least 24 px within 150 ms, or at least 42 px at any speed | Commit on release if idle, still directed and uninterrupted |
| Pull back 32 px from peak travel | Cancel |
| Touch during a transition | Catch the divider at its current position, then continue or reverse |

The divider tracks the finger. The menu stays at its final coordinates, with
only newly exposed regions redrawn. The first drag requests a refresh
immediately. Subsequent updates use LVGL's 16 ms refresh cadence. On release,
the animation lasts 120 ms plus one millisecond per four remaining pixels.
These are scheduling targets. They do not measure physical display latency.

[The display adapter](main/display_dma.c) uses a single eight-row internal DMA
buffer (7,456 bytes at RGB565, 466 pixels wide). When changing the BSP or LVGL,
repeat partial versus full redraw comparisons, including the reversed drag,
transition to sleep, alarm updates and a game exit. Check the largest free DMA
allocation as well as total heap on a board with Wi-Fi running.

## Optional touch diagnostics

After [configuring the origin](README.md#build-for-your-own-installation), use
a separate build directory so normal firmware keeps touch logging off.

```sh
idf.py -B build-trace -DSAMMY_SWIPE_TRACE=ON build
python verify_build.py -B build-trace
```

After an intentional [USB install](install.md) using that build's paths,
capture only the `swipe` tag. Open and close Settings, Games and Alarms with
six casual quarter-screen flicks. Try slowing down, reversing and catching a
transition. Check for accidental taps, stale edges and tearing. Verify both
sliders and a sleep/wake cycle on battery. These checks need no voice session.

[Trace counters](main/swipe_trace.c) distinguish touch interrupts, reads, changed
points, errors and the maximum gap between reads. An absent interrupt cannot be
inferred from silence. `first_us` ends at the first submitted flush. Frame gaps
compare first flushes. `refresh_us` includes explicit `submit_us` and `wait_us`.
Treat the difference as a rough estimate of other rendering work. Keep raw
serial captures private.
