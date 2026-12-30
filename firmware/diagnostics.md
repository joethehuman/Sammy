# Handheld diagnostics

Start with [the build and pairing instructions](README.md). Host tests can run without a board, a server, or provider credentials. Use a test profile for any live diagnosis and keep captures private.

## Standby and battery checks

Sammy stays connected so timers and alarms can wake the screen and play a chime. On battery, the processor can also enter automatic light sleep between Wi-Fi and timer events. This keeps the running app in memory.

| When | What changes |
| --- | --- |
| After 10 seconds without interaction while idle | Wi-Fi enters minimum modem sleep. A button, touch or voice interaction brings back full radio performance. Manually blanking the screen can start radio saving sooner. |
| After 30 seconds idle or a short lower button tap | The display turns off and the CO5300 enters Sleep In. Screen refreshes and touch reads pause. Both buttons and scheduled alerts can still wake Sammy. |
| After 3 uninterrupted seconds in standby | The board mutes the amplifier, powers down the speaker and microphone codecs, stops both I2S channels and blocks the two audio tasks. The processor can scale down to 40 MHz between tasks. Active audio and unfinished reads or writes defer this step. |
| Audio is off and Wi-Fi is online | With a discharging cell, no external supply and no USB host, Sammy pauses the display clock for up to 500 ms at a time. Either button or a schedule reply ends the pause early. The next scheduled check can shorten it. A missing power reading, pending button press or audio retry keeps ordinary standby. |
| A standby schedule check confirms no alerts | Routine checks slow from every 15 seconds to at most 45 seconds. The next known bedtime can shorten this interval. A submitted voice note can finish after disconnect, so the interval stays inside the server’s one-minute ringing window. |
| A timer or alarm is pending | The board follows the server’s normal interval of 15 seconds or sooner. A failed request retries after three seconds. Reconnection, a new pairing, a schedule change or a wake prompts another check. |
| A button wakes the screen or an alert arrives | The board restores full performance and audio. A failed codec restore gets one immediate retry. The display comes back at the saved brightness. |
| Nobody dismisses an alert | The screen sleeps after 30 seconds. An audible alert keeps its repeating chime until dismissal or quiet hours. A silenced alert allows audio standby. Wake with either button to see the pending alert, then dismiss it as usual. |

To check transitions without starting voice, run `python3 firmware/provision-voice.py power-status PORT --watch` from the repository root. It keeps one USB connection open and prints a sample every five seconds. Omit `--watch` for one reading. With no alarms, look for `wifi_ps=min`, then `screen=off panel=sleep`, `audio=off`, `cpu=dynamic` and eventually `poll_ms=45000`. The CPU field shows the scaling policy. The panel field records the controller command result. The serial log measures panel wake from Sleep Out through the first redraw and display enable. A USB status request can take longer while it waits for the display lock. On wake expect `panel=on`, `wifi_ps=none`, `audio=on` and `cpu=full`. An in-flight check temporarily shows the retry interval.

`light_ready=1` means the wake handlers and sleep controls initialized. `light_ms` estimates cumulative time in processor light sleep since boot. It should stay flat on USB. To check battery operation, unplug the board while it stays powered, let it sleep, try each wake button and let a timer ring. Reconnect without resetting the chip and check that uptime continued, sleep time advanced and the counter stops advancing on external power. A reboot clears both counters.

The board reports the gauge and the current or last idle interval in seconds with its starting and ending percentages. A value of `-1` means no valid percentage. These samples stay in RAM. Opening USB can reset the board, and USB can charge the battery. For a runtime comparison, record the percentage in Settings, leave the same device unplugged in the same spot for an hour, then check Settings again before reconnecting USB. Compare the two builds with similar starting charge and Wi-Fi conditions.

For a USB wake check, keep the same serial connection open through standby. Send the local `chime-check` command when `audio=off`. Confirm `STARTED`, one cue of 9,840 samples in `call-stats`, increasing uptime and a return to standby. The `usb_stack_min_bytes` field in `power-status` reports the lowest free USB task stack space observed since startup.

## Voice transport

On first IP acquisition the board syncs time using `pool.ntp.org` with `time.cloudflare.com` as the next server. Startup jitter is under one second. After a missed reply the SDK tries the next server at the 15-second receive timeout. Until a clock sync succeeds the gateway stays closed.

The `power-status` fields `ip_ms`, `clock_ms`, `socket_ms` and `ready_ms` report the first IP, time sync, socket attempt and gateway acknowledgment in milliseconds since boot. Zero means still unobserved. Each value is also logged once under `voice_startup`. These timestamps stay fixed across reconnects. Use `status` for current gateway readiness and `talk_to_live_ready_ms` for a specific live call.

When the saved Wi-Fi and network clock are ready, the board opens a certificate-verified WebSocket to the bound host at `/api/voice/device`. The bound device token authenticates the upgrade. WebSocket readiness opens no model session. The gateway opens live inference on an explicit call request. Keepalive is 20 seconds, the dead-peer limit is 60 seconds, and an unused link rests after ten minutes. A new press or wake restarts it. Network changes extend this window only while the audio hardware is awake. If a ready link lasted at least 20 seconds, the board can retry standby once after one second while still awake to the network. Failed handshakes and short-lived links back off from 5 to 120 seconds. Reconnecting never repeats the interrupted action.

A tap waits up to six seconds for the authenticated gateway. Once the board queues the request it allows eight seconds for the matching `call.ready`. The microphone task checks the deadline even if the network task is blocked. Cancelling or timing out clears the action ID, so a late reply cannot open the microphone. A successful live session starts the 615 ms pair of rising chimes, followed by a local greeting when applicable. The greeting and two failure lines play from flash in independent 10 ms mono IMA ADPCM blocks at 16 kHz. Each of the seven voice selections has its own three AI-generated recordings. A [custom image](README.md#custom-spoken-prompts) can replace all 21.

The authenticated avatar and alert sync supplies the voice and time until quiet hours. The board caches the voice and whether quiet hours are configured per binding. A scheduled profile stays silent for local feedback after an offline reboot until a fresh schedule arrives. During a network outage the board respects the last known bedtime. A compatible gateway can supply a newer voice on an error. Before the first voice sync, local failures use the Marin slot. Greetings still require a valid gateway selection.

Only an explicit pre-submission `no_speech` allows the missed line after `note.send`. A missing receipt could mean the note still finishes in chat. An exhausted speech request can flag the voice service without prompting another submission. Changed answers, playback errors and review stops provide no evidence of an outage. Local lines are never queued across actions. A six-second cooldown limits repeats, and the connection line has a one-minute cooldown during an outage.

A late greeting cannot interrupt accepted microphone input. A redial within 12 seconds of hanging up an open-mic call on the same binding skips the spoken greeting. The chime still plays. A missing clip also leaves the greeting silent. Sammy Swims and Sammy Hoops run locally. Opening Twenty Questions directly starts a live session with its own introduction.

Each action has a random UUID. A tap discards the press pre-roll. A hold can upload while recording and buffer the full 90 seconds during startup. Live microphone transmission waits for `call.ready`. A gateway advertising `mediaFlow:1` and a matching IMA call can use 20 seconds of the existing note buffer for live microphone input. Calls using an older peer without confirmed flow control have a six-second limit. Dialing never queues microphone audio. The board stops indicating listening when its buffer fills. If the link cannot catch up, the action can end.

When the gateway advertises `noteCodec: "ima-adpcm-v1"` and `mediaFlow: 1`, a new board requests both directions in `note.start`. Otherwise it sends the original PCM note. It uploads independent 80–120 ms blocks while the button is held, including the audio captured from the press. Release flushes the last 20 ms slices. The gateway can send audio to OpenAI during the hold. It checks the decoded sample count against `note.send` before committing the recording. The 90-second limit applies to the original audio. The upload can catch up at up to ten times real time with eight seconds in flight. The gateway acknowledges about every 1.92 seconds of decoded audio. Cancelling discards the live transcript. An incomplete or cancelled upload cannot submit a turn. Set `SAMMY_NOTE_TRANSCRIPTION=file` on the server to defer sending note audio to OpenAI until release. Cancelling a live upload cannot retract audio already transmitted.

The codec uses little-endian mono PCM16 at 16 kHz. Two ES7210 mic slots feed an 80 Hz high-pass filter. Both directions use three 160-frame DMA descriptors. During speech and the echo guard the board sends timed silence. It keeps the mic reader running, so it can admit a complete 20 ms frame without restarting the codec. The live model handles pauses in the member's speech.

The microphone reader runs on core 1 above the display task. It checks the number of samples captured each second, including silence. A failed read or at least 200 ms of missing input triggers one reset of the I2S receiver during that capture. The speaker, connection and queued samples stay in place. If the reset fails or the fault recurs, the board stops listening and displays “Mic stalled” and “Restart Sammy”. It never resubmits a request. USB `call-stats` shows `mic_reset` and `mic_fail`.

A flow-controlled v3 call can retire near-zero padding once a reply closes. The board waits for speaker drain and checks for residual sound. While allowing time for a continuation, it can hold up to one packet of the member's first words in the existing unsent ring. Another phrase or a stop replaces those samples with timed silence. The blue rim appears only when input is admitted.

Live answers, spoken game transitions, note replies and cached speech share [speech leveling](main/muse_speech.h). It follows strong syllables and raises softer speech by up to 5.46 dB. Boosted samples stay within half scale. After leveling, each built-in recording gets its [individual gain adjustment](main/muse_clips.h). Private packs skip that adjustment. Both sets pass through the same smooth peak limiter. Each 160-sample block is processed once, including when the 615 ms chime leaves a half-full DMA descriptor. A greeting earns echo-guard overlap only when both the leveled block and the final block qualify as quiet.

[Speaker gain](main/muse_volume.h) applies last, including to chimes, alarms, games, effects and calibration. The old slider squared the percentage, giving 40 log₁₀(p / 100) dB for nonzero p. Midpoints at −16, −9 and −3 dB map old settings to the nearest level. The first step is wider to give extra attenuation close to the face. The next two steps each roughly double amplitude. The calibrated codec endpoint is unchanged.

| Listening distance | Q15 gain | Relative dB | Old setting | Stored on change |
| --- | ---: | ---: | ---: | ---: |
| Close | 3277 | −20 | 0–39 | 32 |
| Personal | 8231 | −12 | 40–59 | 50 |
| Arm’s length | 16423 | −6 | 60–84 | 71 |
| Maximum | 32768 | 0 | 85–100 | 100 |

Loading settings does not rewrite NVS. A later volume change keeps the original percentage key and units. Application silence and microphone muting remain independent of this control.

Reply start, end and stop messages identify the action and reply. The board accepts binary audio only inside an active reply. Playout uses 10 ms writes and a bounded PSRAM queue. Microphone capture and speaker playback run at priority 7, above display rendering at 6. A matching review stop discards the queue and clears the unplayed I2S DMA in place, leaving the duplex clock running. Rebinding always ends the active action. Live calls preserve up to 800 ms of audio already available to the gateway. The board starts with a short reserve and raises the target for later phrases if the call underruns. The gateway logs the board’s receive gaps, DAC gaps, underruns and minimum signal strength when the board ends a call. Audio stays in volatile buffers. The web thread owns the transcript and delivered files.

Upstream source is pinned to Muse Gadget SDK commit `1ed2f5a2947c51bb40540c769efc6a43d0131081`. The 4-bit IMA ADPCM encoder, 1.75C codec setup, AXP2101 key handling, DMA budgeting and speaker clear come from the upstream board sources. Their license and notices ship in this repository. Sammy uses an 850 ms hold to accommodate slower taps. The recording rim clears when a note is sent on release or reaches the 90-second limit. The tap/hold mapping, half-duplex behavior, and warm-link/backoff policy follow the Muse reference. Sammy supplies its own UI, app protocol, provisioning, schedules and games. [Muse firmware and controls](https://github.com/facebookincubator/muse-gadget-sdk/tree/1ed2f5a2947c51bb40540c769efc6a43d0131081/esp32) · [Ported code](main/muse)

### Slow links and call recovery

The gateway acknowledges cumulative input samples roughly every 640 ms. The board counts both speaker writes and retired digital padding in its playback acknowledgements. The DAC byte counter includes only actual writes. In a live call each direction allows 2.4 seconds of unacknowledged audio. A call can catch up at twice recording speed after a stall. An all-zero microphone block can travel as one byte counting 20 ms intervals. The gateway restores the full interval and applies the same decoded-audio limits.

Active media gets up to 15 seconds for a blocked write. A missing microphone acknowledgement also has a 15-second deadline. An explicit stop still cancels locally. After an unexpected transport loss during listening, the board can try one handoff within 12 seconds. The previous call must still be open on the same gateway. It checks the current pairing, call lease, conversation revision, quiet hours and number of application frames received. Only the next unreceived microphone sample can follow. A missed reply, ended call, changed binding, restart or failed check requires a fresh press. There is no second model session. A transport loss during playback ends the call. A sent note is never submitted twice.

## USB status and timing

Use `python3 firmware/provision-voice.py audio-check PORT` from the repository root to check that the codec and audio tasks initialized. `transport` reports `MUSE`. `status` reports `LOCAL` when no binding matches this app, `PAIR_AGAIN` for a rejected binding, `CONNECTING` for a paired board waiting for its device link, and `READY` after the service acknowledges the warm socket. `wifi-status` reports station status and counts. Opening a USB handle can reboot the board.

Numeric USB timing events measure socket startup, press to first accepted microphone frame, tap release to live readiness, note release to acceptance and the interval between the last microphone peak and first nonquiet reply write. For a recorded note, `release_to_note_dac_ms` ends at the first nonquiet write to the speaker. A compatible board also sends one `note.timing` event with elapsed times for acceptance, first received frame and first nonquiet write. It marks a muted speaker separately. `python3 firmware/voice-timing.py capture.log --group warm` summarizes a capture. The last peak can be noise or a partial syllable. Measure the end of the actual question and audible reply separately.

## Focused checks

Run the following from `firmware/`. The Python checks simulate the USB connection, including a mismatched server. The C test covers the actual binding predicate used on startup and when storing a new credential.

```sh
python -m unittest discover -s tests -p test_origin.py
scratch=$(mktemp -d)
cc -std=c11 -Wall -Wextra -Werror tests/origin_host.c -o "$scratch/origin"
"$scratch/origin"
```

The host control test uses the same debounce, sleep, cancellation and gesture policy as the board. On battery, check both buttons after automatic and manual screen-off. Verify a held wake press stays silent, the next PWR tap calls, and a second BOOT tap puts the screen back to sleep without opening Wi-Fi setup.

```sh
cc -std=c11 -Wall -Wextra -Werror main/muse_buttons.c tests/muse_buttons_host.c -o "$scratch"/sammy-buttons
"$scratch"/sammy-buttons
cc -std=c11 -Wall -Wextra -Werror tests/sammy_power_host.c -o "$scratch"/sammy-power
"$scratch"/sammy-power
```

The power test checks the grace period, interrupted standby, retry timing, display pause conditions, clock rollover and schedule deadlines. On the test board also check a timer spanning a ten-minute idle period, quiet hours, a Wi-Fi reconnect, repeated wake cycles, the first recorded words and a full battery power cycle.

The transport checks exercise microphone retention, blocked writes, negotiated call and note pacing, the last 20 ms of a recording, speaker buffers and frame parsing.

```sh
cc -std=c11 -Wall -Wextra -Werror tests/muse_uplink_host.c main/muse/muse_adpcm.c -o "$scratch"/sammy-uplink
"$scratch"/sammy-uplink
cc -std=c11 -Wall -Wextra -Werror tests/muse_duplex_host.c main/muse/muse_adpcm.c -o "$scratch"/sammy-duplex
"$scratch"/sammy-duplex
```

The speech test exercises all seven built-in greetings, both six-second phrases of the duplex fixture, full-scale transitions, partial writes, mute and guard timing including clock rollover. It sweeps all four volume levels and 20 mic phases with synthetic quiet, early words and speaker echo. The uplink test includes discarding a held onset across the ring boundary.

```sh
cc -std=c11 -Wall -Wextra -Werror tests/muse_speech_host.c main/muse/muse_adpcm.c -lm -o "$scratch"/sammy-speech
"$scratch"/sammy-speech
```

The local speech test checks volume migration, failure selection, cooldowns, split DMA writes and greeting tails. The Python tests run both speech programs, exercise a temporary custom pack built from the default cues and check that invalid or incomplete inputs fail. They need Python and a host C compiler.

```sh
python -B -m unittest discover -s tests -p test_prompts.py
```

To compare the default cues, export mono PCM at level four and measure each file separately. The first pass is the common leveler. The second includes the recording’s gain adjustment and peak limiter. Add `-DSAMMY_PRIVATE_PROMPTS=1` to the `cc` command to test all 21 recordings in your own `private-prompts/` folder.

```sh
cc -std=c11 -Wall -Wextra -Werror tests/muse_local_host.c main/muse/muse_adpcm.c -lm -o "$scratch"/sammy-local
clips=$(mktemp -d)
"$scratch"/sammy-local "$clips"
for f in "$clips"/*.pcm; do
  echo "$f"
  ffmpeg -hide_banner -nostats -f s16le -ar 16000 -ac 1 -i "$f" -af ebur128=peak=true:framelog=verbose -f null -
done
```

The ES8311 uses a +6 dB endpoint. With the configured 3.3 V DAC and 5 V amplifier, the pinned driver computes approximately +9.5 dB at [register 0x32](https://files.waveshare.com/wiki/common/ES8311.user.Guide.pdf#page=29). These are digital estimates. Verify clarity, loudness at each distance, clipping and acoustic echo on the assembled unit.

The LVGL test in `tests/wake_host.c` covers volume and brightness taps and drags, saved brightness conversion, battery hysteresis, service warnings, interrupted questions, capture, dialing, muted and speaking indicators, review removal, the recording rim, long note waits, pauses within playback, settling after the reply, game launch failure, connectivity colors and home gestures. Link the pinned host LVGL library, embedded atlas, zlib and device fonts. It also covers greeting eligibility and quick redial. With an eight-row RGB565 buffer and the board’s coordinate rounding, it compares partial updates against full redraws through a three-second lap, a change to Thinking and a pause for Settings and sleep. Host tests cannot establish acoustic quality. Verify Wi-Fi, pairing, audio initialization and the authenticated warm socket before starting a real note or call. Real model sessions can incur charges.

See [panel motion and swipe diagnostics](swipe-performance.md) for the gesture thresholds, redraw budget and optional `-DSAMMY_SWIPE_TRACE=ON` bench build. The normal build skips touch logging.

## Transport checks

With an idle, ready board, USB `call-check` exercises the complete call transport. A generated waveform replaces room audio before upload. Current gateways negotiate independent Muse IMA ADPCM blocks for both directions and run a provider-free test lasting at least 25 seconds. A 130 ms local pickup cue plays once when a call connects. The microphone mutes through its hardware tail and hangup clears it immediately. The board plays two six-second spoken calibration phrases, ending in “blue” and “green.” Two deliberate microphone upload stalls and a mid-phrase delivery pause exercise buffering and listening recovery on the live Wi-Fi connection. The host checks 384,000 decoded bytes at the DAC, both mute/recovery intervals, zero playout underruns, and the longest interval between codec writes. The board acknowledges its exact transmit and DAC counters at a frame boundary for the gateway to compare with received audio. It also checks that the same socket returns to idle. Listening for both final words checks the physical speaker. A real call separately checks the cached greeting and model conversation. Earlier gateways can still run the short PCM test. The USB validation command requires the sustained test. `call-stats` reports the local microphone peak, decoded and encoded data counts, maximum service and DAC gaps, and connection failures. `end-call` hangs up a real call and returns `NO_CALL` during a check, note, or idle.

On weak Wi-Fi links the 1.75C uses Muse’s 16 KiB TCP windows and 32-block radio acknowledgement windows. Negotiated microphone packets normally cover 80–120 ms. At a Live reply boundary the board can flush a single 20 ms period within the same credit and acknowledgement limits. With live playout v3 the gateway can lead by 800 ms in 40 ms frames. The first phrase starts with 320 ms buffered, later phrases with 400 ms and phrases after an underrun with 560 ms. On starvation, the restart target can rise to 480 ms. Short finished phrases can start once their end arrives. Version 2 keeps the earlier 240, 400 and 480 ms targets and 640 ms lead. Partial TLS and WebSocket frames remain buffered while microphone and playback tasks continue. USB statistics include initial and minimum RSSI, modem sleep mode, minimum free internal heap and longest receive gap.

### Comparing local and live playback

Use `firmware-info` over USB to read the installed image version and ELF SHA-256. Run `local-check`, `call-check` (ADPCM), and `call-check-pcm` (PCM downlink) at the same saved volume. All three play the same first six-second phrase. The network checks use the same packet timing and deliberate pause. Listen for “blue” at the end and compare `voice_calibration` peak and RMS at the DAC, longest write gap, and the gain setting. The ADPCM check re-encodes the fixture using the same 40 ms packets as live calls. The PCM check sends the decoded fixture directly. The PCM levels are digital values. Measure acoustic loudness separately at a fixed distance from the board.

For a live test, record press, release, the first **Listening** cue, any greeting, end of the question and first intelligible reply. Try a quick redial and a pause mid-sentence. Use synthetic questions. Note any clipped or missing words. Match USB `voice_trace` and gateway `device_timeline` by call UUID.

```sh
python firmware/voice-timing.py board.log --gateway-log gateway.log --call "$CALL_ID"
```

The trace compares monotonic board timings with gateway events aligned via wall clocks. Compare the board’s `call_start_queued` and `call_ready` against the gateway events to spot clock skew. Keep the measured acoustic onset separate from the first nonquiet DAC write. The trace contains timing, counts, review outcomes and signal levels. It contains no audio payloads or transcript text.
