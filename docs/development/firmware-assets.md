# Handheld assets and build inputs

The [Waveshare handheld](../../firmware/README.md) builds from the packed
artwork and speech in source control. You only need the generators to change
those assets. Run the commands here from `firmware/` unless noted otherwise.

## Sources and credits

| Asset | Source and use |
| --- | --- |
| [Board audio and power](../../firmware/main/muse/) | The [audio port](../../firmware/main/muse_voice.c) adapts the [Muse Gadget SDK](https://github.com/facebookincubator/muse-gadget-sdk/tree/1ed2f5a2947c51bb40540c769efc6a43d0131081/esp32) for the microphone, DMA, IMA codec and power management. The files carry Meta’s notices, modification notes and the [Apache 2.0 license](../../firmware/main/muse/LICENSE). |
| [LVGL font subsets](../../firmware/art/fonts/) | Display text in games, settings and timers uses Silkscreen Regular. The generated C headers include the conversion options. See the [copyright and OFL 1.1 notice](../../firmware/art/fonts/Silkscreen-OFL.txt). |
| [Sammy poses](../../firmware/art/) and [avatar sheets](../../public/avatars/) | `pack_sammy.py` produces `sammy.atlas` and `sammy_regions.h` for the face, jaw, tail and fins. The web expressions share these sources. |
| [Swims](../../firmware/art/pack_swims.py) | Seeded drawing and the avatar sheets generate `swims.atlas` and `swims_art.h`. |
| [Hoops](../../firmware/art/reef-shootout.html) | The [canvas packer](../../firmware/art/pack_hoops.mjs) exports the court, backboard and overhead sprites to `hoops.atlas` and `hoops_art.h`. Both handheld games generate their [sound in code](../../firmware/main/game_audio_synth.c). |
| [Local speech](../../firmware/main/muse_clips.h) | 21 AI-generated recordings made for Sammy with OpenAI’s GPT-Live 1.1 and Realtime 2.1 mini APIs. The firmware includes each encoded line and its own playback adjustment. |
| [Duplex sound check](../../firmware/audio/prompts.py) | CMU Flite 2.2 with its US English SLT voice synthesizes the two diagnostic phrases offline. See [Flite COPYING](../../firmware/audio/FLITE-COPYING.txt) and the [SLT voice notice](../../firmware/audio/SLT-NOTICE.txt). |

Check [assets.sha256](../../firmware/assets.sha256) with `shasum -a 256 -c assets.sha256`
or `sha256sum -c assets.sha256`. After changing an asset, compare the generated
output with its source before updating the corresponding hashes.

## Reproduce the local speech

Each voice has one recording of each line in `main/`. These are fixed
AI-generated recordings of scripts written for Sammy. They contain no
household audio. The voice names are `marin`, `cedar`, `coral`, `echo`,
`ash`, `shimmer` and `sage`.

| File for each voice | Words | Generation model |
| --- | --- | --- |
| `greeting_NAME.ima` | Hi, it’s Sammy! | `gpt-live-1.1` |
| `missed_NAME.ima` | I didn’t catch that. | `gpt-realtime-2.1-mini` |
| `connect_NAME.ima` | I can’t connect. | `gpt-realtime-2.1-mini` |

The source files are the inputs for a reproducible build. Synthesizing
the words again can produce a different take. Check the files and play
them through the [host player](../../firmware/diagnostics.md#focused-checks)
without a network, board or API key.

```sh
python -B audio/prompts.py verify 0
python -B -m unittest discover -s tests -p test_prompts.py
```

The [voice table](../../firmware/main/muse_clips.h) lists gain adjustments
in greeting, missed speech and connection order. A value of 4096 means
unity gain. The player applies the adjustment after speech leveling and
before peak limiting. For new takes, use a [private pack](../../firmware/README.md#custom-spoken-prompts).
The pack encoder normalizes the new audio and the player uses unity gain
for the adjustment. Keep the original files and checksums together.

### Rebuild the diagnostic sound check

Only `device-duplex.ima` uses the offline generator. It plays during
diagnostic checks. It never supplies the greeting or error messages.

The [generator](../../firmware/audio/prompts.py) uses the stock SLT voice from
[Flite v2.2](https://github.com/festvox/flite/tree/e9e2e37c329dbe98bfeb27a1828ef9a71fa84f88).
To check the audio from source, use Python 3.9 or newer, a C compiler and
Make. The first command group downloads and verifies the Flite source
archive. You can also provide the verified archive locally.

```sh
work=$(mktemp -d)
curl -fL https://codeload.github.com/festvox/flite/tar.gz/refs/tags/v2.2 -o "$work/flite.tar.gz"
echo "ab1555fe5adc3f99f1d4a1a0eb1596d329fd6d74f1464a0097c81f53c0cf9e5c  $work/flite.tar.gz" | shasum -a 256 -c -
```

Once the checksum matches, the rest runs offline. Flite writes temporary WAV
files. The generator uses [the firmware codec](../../firmware/tools/voice_clip.c)
and compares the encoded bytes to the tracked sound check without replacing it.

```sh
tar -xzf "$work/flite.tar.gz" -C "$work"
(
  cd "$work/flite-2.2" &&
  CFLAGS="-O2 -ffp-contract=off" ./configure --disable-shared --disable-sockets --with-audio=none --with-vox=cmu_us_slt &&
  make -j4
)
python audio/prompts.py generate --flite "$work/flite-2.2/bin/flite"
```

For a new diagnostic phrase, change the text and duration stretch in `prompts.py` and
add `--output "$work/new"` to the generation command. Compare the audio
before copying replacements into `main/`. Floating-point math in the speech
engine can vary with compiler, platform and optimization flags.

### Codec and timing

Raw audio uses signed 16-bit little-endian mono PCM at 16 kHz. A local cue
uses independent 10 ms packets of 160 samples (84 encoded bytes). The
built-in greetings end with 70–80 ms of quiet audio. The private pack
encoder adds 80 ms of digital silence to each line. The [speaker test](../../firmware/main/device-duplex.ima)
and [server transport check](../../server/device-check.ts) share a 12-second
file of 300 independent 40 ms packets of 640 samples (324 encoded bytes).
Each six-second phrase pauses for 310 ms after the count. Listen for the
final words **blue** and **green**. The server delays delivery at the
three-second mark, during speech, to exercise the jitter buffer.

```sh
work=$(mktemp -d)
cc -std=c11 -Wall -Wextra -Werror tools/voice_clip.c main/muse/muse_adpcm.c -o "$work/voice-clip"
"$work/voice-clip" decode clip < main/greeting_marin.ima > "$work/greeting.pcm"
"$work/voice-clip" decode fixture < main/device-duplex.ima > "$work/duplex.pcm"
```

The [speech tests](../../firmware/diagnostics.md#focused-checks) exercise the
player, gain and microphone handoff. Check intelligibility and echo on the
assembled board at each volume level. After changing `device-duplex.ima`,
use the same file on both sides of the transport check.

## Rebuild the artwork

Use a Python environment with Pillow 13.0.0. The packers overwrite the
generated atlases and headers. Compression can vary by zlib version. Compare
the decoded pixels when compressed bytes differ.

```sh
python art/pack_sammy.py
python art/pack_swims.py
shasum -a 256 -c assets.sha256
```

With web dependencies installed, run these commands from the **repository
root** to compare web expressions and app icons to their source sprites.
Omitting `--check` rewrites the expression PNGs.

```sh
node --import tsx scripts/sammy-expressions.ts --check
node scripts/notices/check-icons.mjs
```

The [icon comparison](../../scripts/notices/check-icons.mjs) uses the blue
avatar for the app icon, Apple icon and favicon. The [dependency guide](dependencies.md)
describes the crop, background and sampling.

Hoops uses Chromium to render the canvas. Install Playwright and Chromium
in a separate tool environment. If needed, point `PLAYWRIGHT_MODULE` at the
absolute path to Playwright’s `index.mjs`. From `firmware/`, run
`node art/pack_hoops.mjs` to launch Chromium locally and overwrite the atlas
and header. Inspect all nine layers after regeneration.

## Board dependencies

[main/idf_component.yml](../../firmware/main/idf_component.yml) fixes ESP-IDF
5.5.5, the 1.75C BSP 3.0.0 and LVGL 9.5.0. [dependencies.lock](../../firmware/dependencies.lock)
pins managed packages, including transitive dependencies. The firmware version
comes from [version.txt](../../firmware/version.txt). The [build verifier](../../firmware/verify_build.py)
checks the managed source files against package checksums and confirms the
selected recordings, service routes, image hashes and flash layout.

For image distribution, identify linked libraries in `build/sammy.map` and
`build/bootloader/bootloader.map`. Some downloaded components supply only
headers or build tooling. Include the notices for the code and libraries
that ship with the image.

| Installed source | License information |
| --- | --- |
| `managed_components/lvgl__lvgl` | `LICENCE.txt` (MIT), `COPYRIGHTS.md` and enabled library and font licenses, including Montserrat |
| Waveshare board package, CST9217 and Espressif drivers and adapters | Component `LICENSE` or `license.txt` files, including Apache 2.0 and file-specific notices |
| `espressif__esp_new_jpeg` | `LICENSE` includes an Espressif product restriction. Consult it before using the library in a host tool. |
| `espressif__freetype`, `espressif__libpng`, `espressif__qoi`, `espressif__zlib` | Individual `LICENSE` files, including FreeType’s licensing alternatives and third-party notices |
| ESP-IDF and toolchain | SDK and compiler runtime notices, including those for linked precompiled radio, PHY and codec libraries |
