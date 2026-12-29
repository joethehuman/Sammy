# Make a Game Boy Color game

Work in `/workspace/files/game/`. Open the existing project, README, mechanics, assets and input trace first. An edit should preserve the member's characters, controls and prior decisions. For a requested revision, work from the restored version. If its sources are missing or incomplete, report the blocker and preserve the existing cartridge. Only start a new project when the member wants a new game.

For a new native GB Studio game, run the starter command from the files directory.

    cd /workspace/files
    python3 -I /workspace/game-studio/new-game.py game "Your title"

This copies the real, editable color project supplied with the ModRetro authoring plugin and retains its notices. The starter is a quiet workshop. Make the world and its art fit the requested game. Choose an original goal, a player action with interesting consequences, and a satisfying ending or replay loop. Design a small complete version the member can play and change.

## Author in GB Studio

Use `project.gbsproj` and the separate files in `project/`, `assets/` and `plugins/`. Keep native IDs, references, subdirectories and asset sidecars intact. Actor and trigger coordinates use gameplay tiles. Scene x/y position the scene on the editor canvas. Copy a nearby native resource before introducing a new format. For examples of branching dialogue, actors, endings and scene transitions, read the playable `/workspace/game-studio/samples/examples/dogfood-signal-lost` project. Read the installed event definitions in `/workspace/game-studio/studio/src/lib/events/` and engine headers in `/workspace/game-studio/studio/appData/engine/gbvm/include/`. Start with native events, scene types and reusable scripts. Use a project-local GBVM/C extension when a mechanic needs frame-level updates.

In the stock GB Studio dialogue box, budget about 18 stock-font characters per line. Avatars and wide glyphs can leave less room. Place a line or page break before text spills over and read the last word of each line in the native framebuffer.

Build the full project with the pinned compiler.

    python3 -I /workspace/game-studio/build.py /workspace/files/game /workspace/files/MyGame.gbc

Keep the output outside the editable directory. Use the compiler's diagnostics and the actual ROM for iteration. Record how the game is built, its objective, controls, assets and credits in game/README.md. Put original generator scripts and their generated inputs into game/. Standard builds use the committed input files. A fresh computer must be able to rebuild from this directory alone. Keep the README within 12,000 bytes. The complete editable game must fit in 4,096 regular files and 12 MiB. Use ordinary visible paths and keep build caches, generated ROMs, symlinks and scratch files outside game/.

## Shape the experience

Teach the main action in a safe place, show a visible consequence, then let players use it under pressure. Give them a fast retry and a goal they can recognize. For a mystery, walk the entire clue and return path. For an arcade game, play the action at normal speed, try a fair failure and confirm restart. For a puzzle, verify at least one solution and recovery from a mistake. For a HUD using an 8 px font, only 20 cells span the screen. Check the rightmost HUD character and the entire title with its prompt visible. Keep labels clear of the artwork and one another.

Design pixel art at the native 160 × 144 scale. Favor coherent palettes, expressive silhouettes, clear hazard shapes and short animations with readable poses. GB backgrounds are 8 × 8 tiles with up to four colors per tile. Keep visually important edges independent of palette differences. Inspect scrolling, HUD readability and crowded sprites in motion. The starter's editable pixel art recipes and native cells are under samples/examples/original-art/. Build tiled art from reusable motifs, and inspect contacts at native size. The family-approved illustration tool can provide visual references when enabled. Draw the final tiles and sprites on their native grid. Preserve approved character designs across revisions.

For custom GBDK tiles, prefer the supplied `png2asset` converter. If you generate 2 bpp data yourself, each 8 × 8 tile occupies 16 bytes. For row `y`, write the low plane at `tile[2*y]` and the high plane at `tile[2*y+1]`, with the leftmost pixel at bit 7. Check one asymmetric glyph such as F, a score digit and a sprite from the compiled ROM. Read the actual HUD and success/retry text in the framebuffer. If a glyph repeats half its rows or the art looks striped, correct the tile encoding before delivery. In GBDK, convert visible screen coordinates to hardware OAM coordinates with `move_sprite(id, x + 8, y + 16)`. Test collisions on each visible side and along screen edges.

For game audio, use original effects and original compositions or material supplied for this project. Keep the selected project's native format, editable inputs and credits. Avoid recognizable melodies and hooks from other games. No example songs ship in the workspace.

Use the editor's UGE reader and writer to work from a silent four-channel template. Choose your instruments and create new patterns. Preserve the composition script and link the track to the intended scene. To edit an existing project track, use `read` with that project's own file.

    S=/workspace/game-studio
    "$S/node" "$S/song.cjs" blank /tmp/song.json
    # Edit the empty patterns and instrument settings before exporting.
    "$S/node" "$S/song.cjs" write /tmp/song.json /workspace/files/game/assets/music/theme.uge

Use `PYTHONPATH=/workspace/packages python3` for Pillow-based native art generators in the guest.

## Keep screen changes smooth

Keep the LCD on once the first picture appears. Reserve `DISPLAY_OFF` for initialization. Disabling the LCD to redraw can flash the whole screen white on hardware, even when the web player hides it. Check shared drawing routines when revising an older game. Avoid white clears between scenes.

- In GB Studio, use normal scene changes and short fades. Keep menu navigation in one scene when possible.
- For a cursor, score, outfit or selection change, update just the affected sprites, tiles or palettes. For scrolling, load new rows or columns offscreen as they approach.
- For a full GBDK scene change, prepare the next layout in RAM. If the other background map is free, fill it with tile IDs and color attributes using LCD-safe routines over as many frames as needed. Keep visible tile graphics and palettes intact. Switch the background map during VBlank and update sprites and scroll position together. If the Window needs the other map for a HUD, fade to a dark palette, update in small batches with the LCD running, then fade back in.

For example, with the Window hidden and unused, point its map selector (`LCDCF_WIN9C00`) at the map opposite the visible background. Use `set_win_tiles()` with `VBK_REG = VBK_ATTRIBUTES` for attributes, then with `VBK_REG = VBK_TILES` for tile IDs. After `vsync()`, flip only the `LCDCF_BG9C00` bit in `LCDC_REG`. Choose the inactive map again before the next redraw.

Record the path from the title into play, menu selections, level changes and a retry where applicable. The playtester checks every display event on both the recorded and idle runs. If it reports an LCD shutdown, find the redraw near the reported frame, fix the code and replay the same inputs. Keep the failing transition in the recording.

## Direct GBDK for custom games

For a fundamentally custom action game or simulation, author C and SM83 assembly under game/src/ and headers under game/include/. The same build.py compiles these when the project has no root .gbsproj. It uses the pinned GBDK 4.5.0 compiler. Check the installed headers under `/workspace/game-studio/gbdk/include/` for function signatures and constants. For generated art, run the installed gbdk/bin/png2asset tool in the authoring computer and include its generated .c/.h along with the source artwork. For CGB graphics, program actual color palettes.

Optional game/build.json options include the uppercase cartridge title (1–15 ASCII characters), mapper, romBanks and ramBanks. The defaults use MBC5, two ROM banks and no save RAM. For a battery-backed save set mapper to 27 and ramBanks to 1 or 4. ROM banks are powers of two from 2 to 256. Bank code and assets when needed. Verify saving and loading in the game's own save flow. Include the GBDK linking notice under credits/ and attribute any external code or assets.

## Play the actual cartridge

Create `game/playtest.json` for the main gameplay sequence, using a JSON array of at least two ordered steps. Each step specifies the complete held-button set and 1 to 600 frames. For distinct paths such as a collision, retry or alternate ending, include up to four additional recordings under `game/playtests/<name>.json` (for example `game/playtests/collision-reset.json`). Each boots a fresh cartridge, so include its own startup and menu inputs. Use 1 to 48 lowercase ASCII letters, digits, hyphens or underscores in the name. Start with a letter or digit. All recordings together can use 4800 frames and 12000 bytes of JSON. On each route you may mark up to four steps with `"capture": true` to show a concrete outcome, change or recovery. Run the playtester on each trace and inspect its actual frames. The reviewer receives every recognized recording and its mapped samples. Use the names up, down, left, right, a, b, start and select. Release, then press a button again for a fresh press. Replace these example inputs and durations with ones that reach this game’s objective or mechanic.

    [{"buttons":[],"frames":120},{"buttons":["start"],"frames":3},{"buttons":[],"frames":50},{"buttons":["right","a"],"frames":24}]

    python3 -I /workspace/game-studio/playtest.py /workspace/files/MyGame.gbc /workspace/files/game/playtest.json /tmp/gameplay.png

Inspect the actual frame sheet. The result also compares your inputs against an idle run of equal duration. A different frame proves that the ROM responded to input. Inspect whether the requested mechanic worked, whether the character stayed readable and whether the game can be finished or replayed. Keep a trace for a tricky part and rerun it after a fix on the rebuilt cartridge. When the result meets the latest instructions, use submit_result with the built ROM basename. Sammy retains the complete game/ tree with the approved release.

## Primary references

- [GB Studio scene types](https://www.gbstudio.dev/docs/project-editor/scenes/types/) and [project plugins](https://www.gbstudio.dev/docs/extending-gbstudio/plugins/)
- [GB Studio background art](https://www.gbstudio.dev/docs/assets/backgrounds/) and [native music](https://www.gbstudio.dev/docs/assets/music/)
- [GBDK examples](https://gbdk.org/docs/api/docs_example_programs.html) and [memory banking](https://gbdk.org/docs/api/docs_rombanking_mbcs.html)
- [Cartridge header fields](https://gbdev.io/pandocs/The_Cartridge_Header.html)
