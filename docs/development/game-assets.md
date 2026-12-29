# Game tools, assets and notices

The [optional project builder](../../workspace/game-studio/README.md)
prepares game tools explicitly. The [web player](../../public/game-boy/)
ships separately. The firmware games have their own
[asset and board inventory](firmware-assets.md).

## Checked-in inputs

[The pinned hashes](../../workspace/game-studio/vendor.json) identify the
two vendor archives, emulator loader and core, both player images and their
notices. Verify them with `python3 scripts/check-game-inputs.py` from the
repository root. It also checks the archive contents and sample provenance.

| Artifact | Source and notice | Compatibility and scope |
| --- | --- | --- |
| `binjgb.js` and `binjgb.wasm` | Both match the individual Git blobs from [GB Studio 4.3.3](https://github.com/chrismaltby/gb-studio/tree/7d49d5d36739b3a68b2fc302019eb9bd473b93da/appData/wasm/binjgb). Keep the [fork notice](../../public/game-boy/BINJGB-LICENSE.md), [Ben Smith notice](../../public/game-boy/BINJGB-LICENSE.txt) and [Chris Maltby notices](../../public/game-boy/GB-STUDIO-LICENSE.txt). | The player version differs from the 4.3.2 authoring CLI. Preserve the matching loader/core pair and test both the web worker and independent verifier after updates. |
| `chromatic-codex.webp` | The bytes match the device bundle and provenance record in the ModRetro Chromatic plugin 1.0.35. Its record identifies a generated device shell based on photos and an earlier product image. Preserve the [Eric Provencher notice](../../public/game-boy/CHROMATIC-LICENSE.txt). | Device names and branding belong to their respective holders. |
| `chromatic-wide.webp` | Landscape adaptation of the portrait shell. The recorded attribution and both digests ship with the images. | When changing the shell, update both CSS backgrounds and retest the input targets in each orientation. |
| `gb-studio-cli-4.3.2.tgz` | Six files. The headless CLI, worker and UGE codec ship with two webpack notices and `THIRD_PARTY_NOTICES.txt`. The latter includes Chris Maltby’s MIT text and 48 dependency entries. | Two package fields say `undefined`. `map-stream` includes permission text, while `rgbquant` embeds a README describing an MIT license. The source comparison below identifies additional notices to preserve. The Glob logo’s separate CC license appears in its notice. No logo file is in this archive. |
| `modretro-samples-1.0.35.tgz` | All 96 files match the installed 1.0.35 source package. Its MIT text names Eric Provencher. The project metadata has Chris Maltby’s notices. The archive includes GBVM’s MIT notice, the GBDK GPLv2 linking exception, source recipes, provenance and upstream third-party notices. | The third-party document also describes proprietary device tools and other examples absent from Sammy. The archive contains no hardware CLI, driver, cartridge, save or recorded music. Keep the original notices intact. |

The sample archive includes the editable starter and Signal Lost example.
The checker verifies both source records, eight new asset hashes and seven
preserved images. To compare a reviewed local copy of the original material
and write a duplicate to a temporary directory, use Python 3.9 or newer.

```sh
candidate=$(mktemp -d)
python3 scripts/check-game-inputs.py --sample-source "$SAMPLE_SOURCE" \
    --write-samples "$candidate/modretro-samples-1.0.35.tgz"
```

For this check `SAMPLE_SOURCE` is the package directory that contains
`LICENSE`, `licenses/` and `examples/`. No plugin executable is invoked.
The source comparison includes plugins that define editor events in the
sample project. Those events run as part of the authoring environment.

## Downloaded input boundaries

The [release pins](../../workspace/game-studio/upstream.json) and
[selected source objects](../../workspace/game-studio/source-files.json)
cover the six build packages below. GitHub release downloads and the final
source ZIPs are each checked by SHA-256. The guest verifies its own transfer
before installation. The bundle cache is private build output.

| Input | Installed material |
| --- | --- |
| [GB Studio](https://github.com/chrismaltby/gb-studio/tree/ccb891b2670134ba8237416772eea4ed09d34e1e) | 181 files. Engine metadata, event definitions, translations, encoding data, two tool-version files and the MIT notice. The headless compiler uses the credited starter’s font and UI as fallbacks. |
| [GBVM](https://github.com/chrismaltby/gbvm/tree/bd6f41cc5e05cbe6601dcc7f8e2db89bed527fe3) | 139 files, including Toxa’s MIT notice, source and headers, two runtime libraries and their supporting sources. The GBT Player files name Antonio Niño Díaz and MIT. See the source matches below for hUGEDriver and hardware definitions. Verify the linked runtime binaries separately. |
| [GBDK 4.5.0](https://github.com/gbdk-2020/gbdk-2020/releases/tag/4.5.0) | Official Linux x64 and arm64 archives. Each guest installs the matching tools and 13 files under `gbdk/licenses/`. The examples, including percussion recordings, stay out of the guest. The sample’s GBDK linking exception matches the release file exactly. Review the compiler and library terms separately from the runtime exception. |
| [Node 22.23.5](https://nodejs.org/dist/v22.23.5/) | Official Linux x64 and arm64 archives. Each guest receives only its executable and the corresponding root license and notices as `NODE-LICENSE.txt`. |

There is no upstream song template in the installed game studio. The local
[tracker utility](../../workspace/game-studio/song.cjs) creates empty patterns
or converts the project’s own editable material. Preserve the creator’s
credits and review assets and music separately for each game. The toolchain
does not grant rights to content made with it.

## Additional source evidence

- **RgbQuant.js 1.1.2.** The CLI notice identifies the package and includes
  its MIT declaration. The [published source revision](https://github.com/leeoniya/RgbQuant.js/tree/a4067319ecd26260c2ed75fbc7518bca646cb13f)
  lacks a separate license file. Its `src/rgbquant.js` matches the file in
  [the revision with Leon Sorokin’s MIT text](https://github.com/leeoniya/RgbQuant.js/blob/dd80ef94c2256eb0af4b8451b3f5c4e1b5a70988/LICENSE)
  byte for byte. Preserve that notice alongside the original CLI credits.
- **hUGEDriver.** The main assembly, `include/hUGE.inc`, note table and C
  header match [upstream revision f879bf3](https://github.com/SuperDisk/hUGEDriver/tree/f879bf3f755a68aec6729c481a80c648e1753c40).
  The [upstream license section](https://github.com/SuperDisk/hUGEDriver/blob/f879bf3f755a68aec6729c481a80c648e1753c40/README.md#license)
  records a public domain dedication. The conversion utility matches
  [another upstream revision](https://github.com/SuperDisk/hUGEDriver/tree/3eec4bde11292d398fd60fdf78ce75743ced1373).
  The GBVM player adaptation and compiled libraries require separate review.
- **Hardware definitions.** The embedded `hardware.inc` matches the tokens
  of [revision 4.7.1](https://github.com/gbdev/hardware.inc/blob/7adde24b47833a226d33a54c3d3eddb27e6c91ab/hardware.inc)
  after normalizing whitespace. That revision has a [CC0 notice](https://github.com/gbdev/hardware.inc/blob/7adde24b47833a226d33a54c3d3eddb27e6c91ab/LICENSE).
  Check third-party branding separately, including the boot logo macro in
  the downloaded definitions.

## Check a build

Follow the [workshop instructions](../../workspace/game-studio/README.md) to build the editable starter with the pinned tools. Check the produced cartridge, replay trace, saved progress, notices, editable sources and game inputs together. ROM bytes can differ by platform. Compare reproducible input and frame sequences as well as the file digests. A successful replay does not verify the browser controls or physical hardware.
