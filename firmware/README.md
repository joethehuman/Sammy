# Sammy on the Waveshare 1.75C

The handheld is optional. The [web app](../README.md) works without it.
This port targets **ESP32-S3-Touch-AMOLED-1.75C** with 32 MiB flash, 8 MiB
PSRAM and a 466 × 466 round screen. Sammy Swims and Sammy Hoops play locally.
Talk, notes, Twenty Questions, profiles and alerts use your Sammy server.

## Hardware and first start

Use the [Waveshare 1.75C board and enclosure](https://docs.waveshare.com/ESP32-S3-Touch-AMOLED-1.75C)
and a USB-C **data** cable. The display, touch controller, speaker and two
microphones are already part of this model. No external audio wiring or
breadboard is required. Similar round displays can use different drivers,
pin assignments or flash layouts.

1. Check the model marking, flash size and battery option against the
   [manufacturer’s board guide](https://docs.waveshare.com/ESP32-S3-Touch-AMOLED-1.75C).
   The battery-included version is the simplest starting point. For the
   battery-free version, follow Waveshare’s battery selection and installation
   instructions before using it away from USB.
2. Identify the **PWR** and **BOOT** buttons and the Type-C port. Connect
   directly to a trusted development computer. Identify the new serial port by
   comparing the list before and after connection. Close any serial monitor.
3. Build and verify the image below. Follow the [USB preflight and first
   installation](install.md#usb-preflight) to identify the board, back it up
   and write the image. Stop if the board, flash size or security settings
   differ from the guide.
4. Restart with BOOT released. Check touch and both buttons. Open a game
   from **Games** to check the screen and speaker offline, then join a 2.4 GHz
   network and [pair the device](#family-pairing). A working game does not
   establish microphone capture or server connectivity.

## Build for your own installation

1. Choose the HTTPS origin where the household signs in. Use the server's
   lowercase DNS name or IPv4 address, with an optional port. The board needs
   a reachable address, an IDF-trusted TLS certificate and WebSocket upgrades
   at `/api/voice/device`. A laptop’s `localhost` points to the board itself.
2. Install **ESP-IDF v5.5.5** for `esp32s3` and activate its Python
   environment. Use a checkout path without spaces. The first build fetches
   [pinned components](dependencies.lock), including Waveshare BSP 3.0.0 and
   LVGL 9.5.0. A normal build uses the checked-in art and sound assets.
3. From the repository root, replace the reserved example host below. A build
   and the offline checks work with a fictional address. Pairing needs a real
   installation.

```sh
cd firmware
idf.py --version
export SAMMY_APP_ORIGIN=https://sammy.example.test
idf.py build
python verify_build.py
```

You can also supply the origin for a single build with
`idf.py -DSAMMY_APP_ORIGIN=https://sammy.example.test build`. For verification,
set the same environment variable. Omit all paths, trailing slash, credentials,
query and fragment. Each DNS label can have up to 63 characters. The entire
origin plus `/api/voice/family` must fit in 200 ASCII bytes.

**Keep one build directory per server.** An incremental build fails without an
explicit origin or if the host differs. To build for another server, change the
environment variable and run `idf.py -B build-other build` followed by
`python verify_build.py -B build-other`. Keep the matching files together.
The verifier checks the image hashes, chip, flash layout, HTTPS routes, WebSocket
path, selected recordings and component checksums. Record the ELF hash for the USB check. Build output
includes your hostname. Keep it private.

The artifact is `build/sammy.bin`. [Install by USB](install.md) only on a board
you control, after checking its identity, layout and backup. Updating the web app
does not update a paired board. Use the [maintenance guide](diagnostics.md) for
focused host tests and troubleshooting. [Asset sources and notices](../docs/development/firmware-assets.md)
cover the art, fonts, calibration samples and board code, including the
[Muse port](main/muse/) and its [Apache 2.0 license](main/muse/LICENSE).

## Custom spoken prompts

The handheld includes **21 AI-generated recordings**. Each of the seven
voices has a greeting, “I didn’t catch that” and “I can’t connect.”
Choose a voice under **Customize Sammy**. After the board syncs, the local
lines follow that choice. You can switch voices without rebuilding. Tell
members that Sammy’s voice is AI-generated before they use the handheld.

The standard build needs no speech engine or provider key. Playback uses
the files on the board. To replace them, choose recordings you have permission
to use and follow these steps.

1. Keep your WAVs outside the checkout. Use 16 kHz mono, signed 16-bit PCM,
   up to three seconds per file and 0.25 to 1.6 seconds of speech per line.
2. For each of `marin`, `cedar`, `coral`, `echo`, `ash`, `shimmer` and `sage`,
   supply `greeting_NAME.wav`, `missed_NAME.wav` and `connect_NAME.wav`.
   For example, `missed_ash.wav` should say “I didn’t catch that.”
3. From `firmware/` with `SAMMY_APP_ORIGIN` set and a host C compiler available,
   build in a separate directory.

```sh
python audio/prompts.py pack /path/to/approved-wavs
export SAMMY_PRIVATE_PROMPTS=1
idf.py -B build-prompts build
python verify_build.py -B build-prompts
```

The encoder writes the complete set to the ignored `private-prompts/`
directory. Move that directory aside before encoding another set. Keep any
image containing private audio private. Run `unset SAMMY_PRIVATE_PROMPTS`
and return to the default build directory for the built-in voices. The
encoder levels your recordings separately. The built-in gain adjustments
apply only to their matching recordings. See [the audio guide](../docs/development/firmware-assets.md#reproduce-the-local-speech)
for the wording, sources and listening checks.

## Family pairing

On the **server**, set `FAMILY_VOICE_ENABLED=1`, `DEVICE_PAIRING_ENABLED=1`
and configure `OPENAI_API_KEY` along with the normal app secrets. Use the same
origin for your web app and device. Keep provider keys, Wi-Fi passwords and
device tokens out of the firmware build. Live calls and notes can incur provider
charges. The firmware build and local host tests do not request inference.

1. On Sammy, join [Wi-Fi](#wi-fi-on-the-device) and open **Settings → Pair**.
2. Sign in as an owner, select the intended profile and open **Device → Pair a
   handheld device**. Enter the six digits from the board and choose **Pair with**
   the displayed profile. A code expires after five minutes. Keep it private.
3. Check the name on the board and the entry under **Paired devices**. The
   board saves its credential in nonvolatile storage (NVS) and reconnects on boot.
   The [server](../lib/pairing.ts) currently issues a 90-day binding. Pair again
   on expiry or when moving the device to another profile.
4. To retire a board, select **Disconnect** on its profile. Clear the local
   pairing and remove saved networks separately before transferring ownership.

The saved `/api/voice/family` suffix marks a binding. Audio uses
`wss://<your-host>/api/voice/device`. During re-pairing the firmware can
authenticate the previous binding only to the same origin. After a host change,
a stale credential stays inactive. Revoke it on the previous server, clear it
from the board and pair with the new server. Wi-Fi settings and game scores are
independent.

### Optional USB checks

With the ESP-IDF environment active, run these from `firmware/` on a trusted
computer. Replace `PORT` with the board's actual USB data port. Opening a serial
connection can reboot the board.

```sh
python provision-voice.py origin PORT
python provision-voice.py firmware-info PORT
python provision-voice.py wifi-status PORT
python provision-voice.py status PORT
```

| Output | Next step |
| --- | --- |
| `LOCAL` | Check the installed origin. Pair if no matching binding is active. |
| `PAIR_AGAIN` | The server rejected the binding. Open Pair again. |
| `CONNECTING` | Check Wi-Fi, clock sync, TLS and WebSocket forwarding. Wake the board if it is idle. |
| `READY` | The authenticated gateway is connected. A call starts only on user action. |

`python provision-voice.py family-pair PORT` opens the same pairing screen and
prints the temporary code. `python provision-voice.py clear PORT` removes local
voice pairing only. Advanced `pair` and `set` require the full HTTPS
`/api/voice/family` URL for the installed origin and an interactive trusted
terminal or owner-only token file. Prefer on-device pairing so tokens remain
on the board.

### Recovery

- **No serial port or no boot.** Try another data cable and a direct USB
  port. Follow [USB preflight](install.md#usb-preflight) to enter download
  mode. Close the monitor before trying the USB tool again.
- **An update fails.** Keep the previous app image. With the same verified
  bootloader and partition table, use the [app-only rollback procedure](install.md#routine-app-only-usb-updates)
  and check the readback before rebooting. Leave NVS in place. Stop on
  layout or security mismatches. Never restore another board’s backup.
- **The code expires or the profile is wrong.** Check the server address and
  Wi-Fi first. Select **Disconnect** for the old binding in the owner’s
  interface. Use **Settings → Pair** and approve a fresh code while viewing
  the intended profile.
- **A board is lost.** Disconnect it from the owner’s account immediately.
  Remote revocation leaves saved Wi-Fi credentials on the board. For a board
  in hand, use `python provision-voice.py clear PORT` and **Settings → Wi-Fi →
  Saved → Forget network** for each saved network. Follow the owner’s data
  disposal process before transferring the board or its backups.

## Wi-Fi on the device

Open **Settings → Wi-Fi → Nearby**. Pick a visible 2.4 GHz network. For a personal WPA2/WPA3 network, enter its password with the touchscreen keyboard and tap **Join**. Use **ABC** for case, **1#** for numbers and punctuation, and **Show** to inspect the entry. A failed attempt leaves the entry available to edit. An open network asks for a join confirmation. Enterprise authentication and hotel-style sign-in pages are outside this implementation.

For phone entry, tap **Phone**, scan the QR code, join the temporary Sammy network, and open **http://192.168.4.1** on the phone. Choose the home network and enter its password. The setup network uses a new password each session and closes on success, leaving the setup screen, or after three minutes. When configuring a phone hotspot, use the device keyboard or use a second phone for setup.

Sammy remembers up to 12 verified networks in its NVS partition. Selecting **Join network** for the active network keeps the connection in place when the saved password still applies. At startup with one saved network it tries that network directly. After a lost connection it gives the last working access point up to five seconds to reconnect, then scans all channels for the same network. If that fails, it looks for other saved networks in signal-strength order and retries periodically. Explicit phone setup takes priority over automatic reconnects. A new password replaces the saved one only after a successful join and IP assignment. **Saved** allows joining, changing a password, and forgetting a network even when out of range. A full list asks you to forget a network before adding another one. The supported development setup uses unencrypted flash. Treat a board and its backups as sensitive even after forgetting a network. Owner-paired voice credentials have a separate NVS namespace and can be cleared independently.

While connected, Sammy does no periodic discovery scans. While offline, it alternates listening for access-point beacons with probing nearby channels. With just one saved network, automatic recovery filters for that name. This leaves room to change access points or channels on the same network. Opening Nearby or refreshing it still performs a full scan. When a scan sees a saved network, Sammy tries its strongest observed radio and channel first, then searches all channels if that attempt fails. Once associated, the station gets a separate 15-second window to obtain its IP address. USB recovery logs include access-point counts, saved-network matches and signal strength in dBm. A value of -128 means no signal measurement was available. Saved names and passwords remain in the board’s Wi-Fi settings.

## Using Sammy

| Control | Action |
| --- | --- |
| Either button while the screen is asleep | Wake the screen only. Release before pressing again. Holding the wake press cannot start a note or shut down Sammy. |
| Tap upper PWR (larger) on the lit home screen | Sammy shows **Connecting...** on release. Press again while connecting to cancel, or during a call to hang up. |
| Hold upper PWR for 850 ms or more on the lit home screen | Record up to 90 seconds. Release to send, or keep holding to send automatically at the limit. |
| Upper PWR while a note is sending or answering | Keep the current note. Release and press again after the reply. Lower BOOT can stop playback. |
| Upper PWR in settings, schedule, Games, a game or an alarm | Return home or dismiss the alarm. The next press can start voice. |
| Lower BOOT during voice outside a game | Cancel a recording, stop a reply or end the call. A note already accepted into chat can finish there. |
| Tap lower BOOT (smaller) while idle with the screen on | Turn the screen off. Double-tap to open or close phone Wi-Fi setup. A wake press never counts toward the double-tap. |
| Hold lower BOOT 1.5 seconds with the screen on | Shut down through the AXP2101. Use upper PWR to power on. The PMU’s normal long-press fallback is restored on release of PWR. |
| Swipe down from the upper 40% of home | Open Settings for volume, brightness, Wi-Fi and pairing. Swipe up to return home. |
| Swipe left from home | Open Alarms with the timer and alarm schedule. Swipe right to return home. |
| Swipe right from home | Open Games. Tap Sammy Swims, Sammy Hoops, or 20 Questions. Swipe left to return home. |

The screen also turns off after about 30 seconds of inactivity. The same wake rule applies whether the screen timed out or you turned it off. Waking prepares the audio hardware and the network connection. Sammy waits for a separate voice press before recording or calling.

Flick about a quarter of the way across the display and lift to finish opening a panel. A slower drag follows your finger. Pull back before lifting to cancel, or swipe in reverse while the panel is still moving.

If Wi-Fi is down, Sammy shows **No Wi-Fi**. When the voice link is asleep, one tap reconnects and continues the call automatically. If the connection takes too long, Sammy shows **Can't connect** and clears the request. Tap again to retry.

Wait for the chime and any greeting. Start speaking as soon as the blue rim appears. The whole rim lights up with **Listening** and stays blue as a soft highlight travels around it. During a lookup, save or other background work, Sammy shows **Thinking**. You can still speak while the blue rim is visible. The rim disappears when input closes, including while Sammy speaks. Twenty Questions keeps its own turn cues.

A press stays neutral until it qualifies as a hold. The red rim marks an active note and clears on send. Audio can reach your server while you hold the button. By default, the server sends it to the transcription provider after release. [Live note transcription](../docs/development/voice.md) also requires the operator and profile owner to opt in. The home dot is green with Wi-Fi and red without it.

A small amber battery appears at 15% or below while discharging. It clears at 18%, on external power or charging, or when the gauge is invalid. The board samples on wake and return to home and reuses the Settings timer. A red speech bubble marks a recent voice failure while Wi-Fi is up. A dormant socket, startup and a retry in progress leave it hidden. It expires after 45 seconds or clears on recovery. A socket handshake clears a link failure. A failed voice provider needs a successful call or spoken note.

**Volume** and **Brightness** each have four bars. Tap a bar or drag along the row. Move right to raise the setting and left to lower it. Swipe up across either row to close Settings.

- One volume bar is the quietest level. Four gives full volume. A volume change plays one 60 ms note on release when audio is free and quiet hours allow.
- Brightness changes immediately and silently. The four bars correspond to 10%, 23%, 37% and 50% on the original slider. Four bars is the default. Older saved percentages open at the nearest bar, with ties going to the dimmer setting. The device still saves percentages and restores the selected brightness on wake.

Sammy shows **Thinking** while the note sends and awaits a reply. The microphone stays closed. Sammy remains awake between phrases and for about two seconds after playback drains. You can start another interaction during that final pause. A press that began during the previous answer must be released first.

The upper-right trace follows audio level. The active profile’s pixel Sammy and its speaking animation use the sprite atlas. A game request can start Sammy Swims or Sammy Hoops on the device. Twenty Questions shows its question and count on screen.

Family review follows speech. A decline clears queued playback and briefly shows **Reply removed**. The schedule shows **Quiet hours** or **Quiet until** with the household end time. A call already answering stops taking input and drains its answer. An accepted voice note can finish silently in the member’s chat. **Pair Sammy** appears when pairing is required.

If a recording has no usable speech, Sammy can say “I didn’t catch that.” A failed connection before work could be submitted can play “I can’t connect.” BOOT stops the line. PWR can start a fresh interaction immediately, with input held closed through the speaker tail. Sammy stays silent on cancellation, quiet hours, or an uncertain submission. Check chat before repeating a request that may have gone through.

### Leaving Twenty Questions

Say “I’m done playing” to leave the game and keep talking. When a round ends, Sammy reacts and the result clears on its own. You can ask for another round even just after the result disappears.

Say “Goodbye, Sammy” to finish the call, including during a game. Sammy says goodbye and goes back to sleep. The upper PWR button still hangs up immediately. Either way, the question or result clears with the call.

## Sammy Swims

Try “Can we play the underwater game?” in a call or voice note. Swims and
Hoops start after a short optional spoken cue. If the cue is unavailable,
the game can still open. On a call, ask to play a game and choose a title
from Sammy's list. Twenty Questions stays on the call. During a
spoken handoff, Sammy finishes
speaking and holds the listening rim off until the game opens. Tapping a
game in Games starts it directly.

Tap to start swimming, then tap again to lift Sammy past the fish and coral.
The first stroke starts a looping underwater tune. Each stroke makes a rising
bubble sound. Hitting an obstacle, the surface or the sand ends the tune with
a splash. Tap to retry or press upper PWR to return home.

## Sammy Hoops

Press Talk on a connected, paired board and ask “Let’s play hoops,” “I wanna play
the basketball game,” or “Let’s shoot some hoops.” Sammy opens the game on the paired board. An uncertain basketball
invitation asks whether you mean Sammy Hoops. A generic request to play can ask
which game. Rules questions and real-world basketball plans stay conversational.
The authenticated device service sends the approved game command.

Swipe upward anywhere on the court to start a 30-second round and shoot. A longer,
faster flick goes farther. Angle the swipe to aim. Backboard hits rebound sideways,
overthrows clear the shell, and only scored baskets enter and move the net. Sammy
has another ball ready while the last shot is still in the air. Shots released
before the buzzer count. The scoreboard shows the best round on this
device, even after a reboot. Beating it triggers a brief celebration. Swipe
again after the round to restart. Press the upper PWR button to return home. Once
opened, the game runs locally without Wi-Fi.

The opening flick starts the court music. Each accepted flick makes a short
release sound. The rim and backboard ring on contact, and a made basket swishes
as the ball enters the net. The clock ticks on the last five seconds and the
buzzer sounds at zero, even with a ball still in the air. Both games follow
the board’s volume setting.

A timer or alarm ends an active Swims or Hoops round. Dismiss the alert to
return to the home screen.

The Hoops drawing is [reef-shootout.html](art/reef-shootout.html).
Its court, shell and overhead sprites for each of Sammy’s avatar skins are exported losslessly to `hoops.atlas` by
`art/pack_hoops.mjs`. For art changes, run that script with Playwright installed in
your tools environment (`PLAYWRIGHT_MODULE` can name its `index.mjs`). Ordinary
firmware builds use the checked-in atlas and need no browser or image provider.
The native game shares the prototype's 233-pixel world, expands changed pixels to
466 × 466, and uses completed frame regions for panel transfers. Host acceptance
coverage in `tests/hoops_host.c` uses LVGL 9.5.0 and zlib, exercising touch input,
shot outcomes, redraw consistency, round restart and cleanup. Compile as GNU C11
with your LVGL configuration and embed the atlas using the IDF symbol.

### Play both games on a Mac

The Mac playtest uses the firmware games, artwork and sound mixer. Select a game
at the top of the window. Click to swim, or click and drag upward to shoot.
For a straight basket, try an upward drag of about 120 pixels in a sixth of a
second. Angle the same flick slightly sideways to hear the rim. The Mac’s output
volume controls playback.

With CMake, the Xcode command-line tools and the pinned LVGL sources installed
in `firmware/managed_components/`, run the following from the repository root.

```sh
"firmware/playtest/Play Sammy Games.command"
```

The script builds and launches `firmware/playtest/build/Sammy Games.app`. You can
open that app directly for subsequent playtests. To build against another local
copy of LVGL 9.5.0, pass `-DLVGL_DIR=/path/to/lvgl` to the script.

## Device alarms and timers

In a paired family Talk, try “Set a five-minute timer” or “Set an alarm for 7:30 tomorrow morning.” Ask how much time is left or cancel by name. Each device can keep one countdown (up to 24 hours) and one one-time alarm. Alarms use the household time zone. Quiet hours apply when setting an alert and when it rings.

On the home screen, the mint stopwatch arc shows the fraction of the original timer remaining. Each icon appears only while its timer or alarm is set. Swipe left to see the countdown and local alarm time. When the schedule is empty it shows how to ask Sammy to set one. Swipe right to return home. Both icons use the Settings palette.

Keep the board powered and connected to Wi-Fi. The screen can sleep. When time is up, it wakes and plays a chime every ten seconds at the saved volume. The screen stays awake until you tap **Dismiss** or press PWR. A timer and an alarm that ring together share one dismissal. If quiet hours begin while a notice is open, the next schedule sync silences further chimes. Schedules survive a reboot on the same binding. After a brief disconnection, the board can still ring within one minute of the deadline.

## Firmware ownership map

Start with [`app_main` and `tick`](main/muse_sammy.c). Startup reserves
codec DMA before Wi-Fi and TLS, then creates the screen under the BSP display
lock. [Voice phases](main/muse_voice.h) and the LVGL screen are separate.
A key press enters `MUSE_PRESSED`. A tap dials and enters a call. Holding
records a note, then moves through sending and acceptance. Alert and local
game screens can take over the display while the voice worker finishes.

| Owner | Responsibility and handoff |
| --- | --- |
| [`muse_mic`](main/muse_voice.c) | Reads 20 ms blocks at 16 kHz, mixes down to mono and writes `s.capture` in PSRAM. Notes use up to 90 seconds linearly. Calls reuse that allocation as a [20-second ring](main/muse_uplink.h), with a six-second backlog limit in legacy mode. |
| [`muse_link`](main/muse_voice.c) | Operates the authenticated WebSocket, copies pending microphone samples, tracks acknowledgements and writes decoded replies into `s.play`, a six-second PSRAM ring. [Transport helpers](main/muse_socket_rx.h) and [the binding epoch](main/voice_link.c) keep each turn tied to its current connection and profile. |
| [`muse_speaker` and `muse_trace`](main/muse_voice.c) | The speaker task drains replies in 10 ms blocks and renders chimes, local clips and game sounds. `lock` guards shared session state. `dac_lock` serializes speaker writes and resets. The trace task takes queued measurements off the audio path. |
| [LVGL timer](main/muse_sammy.c) and [screen callbacks](main/device_screen.c) | Every 10 ms while active, `tick` reads buttons, snapshots voice state, handles game handoffs and alerts, and updates the screen. LVGL owns widgets and panel gestures. Callers outside the display task take `bsp_display_lock`. [Panel transfers](main/display_dma.c) share the SPI queue with the direct game renderer. Wait for DMA before reusing its storage. |
| [Standby policy](main/sammy_power.h) and [wake worker](main/sammy_sleep.c) | The display owner changes power modes. Idle Wi-Fi can save power after 10 seconds. A 30-second screen timeout disables touch and sleeps the panel. After three more idle seconds without ringing, audio can suspend. A paused display wakes on a button, a network event or a deadline. The wake task restores elapsed LVGL time under the display lock. |

Keep blocking socket operations out of LVGL callbacks. Use the
[scoped host checks](diagnostics.md) for logic changes. A device test still
needs to cover capture, playback, cancellation, display transitions and
wake during a call or alert.
