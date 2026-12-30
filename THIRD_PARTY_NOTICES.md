# Third-party notices and asset credits

Sammy uses software, fonts, artwork and data from multiple sources. Their
original notices and usage terms travel with those materials. The credits
below identify evidence in the reviewed source and dependency packages.
They do not grant permission to redistribute a build.

- [Package inventory](docs/development/dependencies.csv) lists the production
  Node packages and optional project-computer wheels by version, platform
  and declared license.
- [Dependency sources](docs/development/dependencies.md) cover missing notices,
  bundled libraries and what to verify for a specific distribution.
- [Export instructions](scripts/notices/README.md) copy available notice texts
  and compare their SHA-256 digests against the [package notice index](docs/development/dependencies.notices.csv)
  and the [additional source pins](docs/development/dependencies.sources.csv).
  The [release verifier](scripts/notices/provenance.py) compares five packages
  with [pinned public inputs](docs/development/dependencies.evidence.csv).
  It can run offline after the initial download.

## Web app and files

| Material | Credit and evidence |
| --- | --- |
| Application framework and interface | The inventory covers Next.js, React, Radix, Better Auth, the AWS SDK, PostgreSQL client, Markdown processing and their production dependencies. The export includes the notices within Next.js’s compiled packages. For `react-remove-scroll-bar` 2.3.8, credit Anton Korzunov under the [MIT text identified by the maintainer](https://github.com/theKashey/react-remove-scroll-bar/issues/98#issuecomment-7572704424). The `client-only` package declares MIT in its manifest. |
| [Lucide icons](https://lucide.dev/) | Copyright © 2026 Lucide Icons and Contributors, ISC. The package identifies icons derived from Feather, copyright © 2013–present Cole Bemis, MIT. Preserve both sections in `lucide-react/LICENSE`. |
| [Nunito](https://github.com/googlefonts/nunito) | Copyright © 2014 The Nunito Project Authors, SIL Open Font License 1.1. Sammy uses the Latin 400 and 700 WOFF files from `@fontsource/nunito` for [PDF text](lib/family-pdf.ts). The app’s CSS also requests locally installed system fonts. |
| Browser support data | [Can I use](https://caniuse.com/) data through [caniuse-lite](https://github.com/browserslist/caniuse-lite), maintained by Ben Briggs and contributors. The installed compact dataset declares [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The source tree does not edit the dataset. |
| Compression and domain names | The export preserves original zlib headers from `pako` and the Google decoder notices from `brotli`. The `brotli` and `dfa` manifests name Devon Govett as author. Both lack a package-specific MIT notice. The export includes [David Majda’s PEG.js license](https://github.com/pegjs/pegjs/blob/671166bbe82150042b71d5756405c0ee067df961/LICENSE) for the generator used by `dfa`. The `tr46` mapping table derives from [Unicode IDNA 8.0.0](https://www.unicode.org/Public/idna/8.0.0/IdnaMappingTable.txt), © 1991–2015 Unicode, Inc. [Unicode terms of use](https://www.unicode.org/terms_of_use.html) apply. |
| Image processing | [Sharp](https://sharp.pixelplumbing.com/) and its native libvips packages. Check the platform-specific license table and [native inventory](docs/development/dependencies.native.csv), including LGPL components and separately identified libraries. |
| PDF rendering and OCR | [PDFium wrapper](https://github.com/hyzyla/pdfium), [Tesseract.js](https://github.com/naptha/tesseract.js), its compiled core and [English training data](https://github.com/naptha/tessdata). The selected English model matches an integer conversion of [Tesseract’s best model](https://github.com/tesseract-ocr/tessdata_best/tree/e9f15884bc503cf905c8a1dbbc9cb14458152628). The Naptha package credits Balearica and jeromewu. Review the source’s Apache 2.0 license and npm’s MIT declaration separately, along with the WebAssembly components and embedded libraries. |

The [media index](docs/development/dependencies.assets.csv) identifies the web
icons, seven source avatars, seven generated expression sheets, PDF fonts and
OCR asset. [Pixel checks](scripts/notices/check-icons.mjs) link all five
icon sizes to the blue avatar. See [Sammy’s software license](LICENSE) and [artwork and branding terms](BRANDING.md) for the original materials.

## Optional features

- [Handheld assets and notices](docs/development/firmware-assets.md) cover
  the Muse port by Meta Platforms and affiliates, the
  [Apache 2.0 text](firmware/main/muse/LICENSE), [Silkscreen and its OFL
  notice](firmware/art/fonts/Silkscreen-OFL.txt), vendor libraries and game art.
  The 21 built-in spoken lines are AI-generated recordings made for Sammy
  with OpenAI’s GPT-Live and Realtime APIs. See [recording details](docs/development/firmware-assets.md#reproduce-the-local-speech).
  The separate duplex sound check uses [CMU Flite 2.2](firmware/audio/FLITE-COPYING.txt)
  and its [US English SLT voice](firmware/audio/SLT-NOTICE.txt).
- [Game assets and notices](docs/development/game-assets.md) cover the
  [Binjgb fork](public/game-boy/BINJGB-LICENSE.md), [original emulator](public/game-boy/BINJGB-LICENSE.txt),
  [GB Studio](public/game-boy/GB-STUDIO-LICENSE.txt), [device artwork](public/game-boy/CHROMATIC-LICENSE.txt),
  sample projects, GBVM, GBDK, the headless compiler and Node runtime.
- [Project-computer wheels](workspace/wheels.json) include pypdf, openpyxl,
  et_xmlfile and Pillow. The export includes their license files, the
  et_xmlfile authors list and Pillow’s bundled notices.

Before distributing a binary, container, firmware image, project, game or
other generated file, inspect that exact artifact. Include its applicable
notices and satisfy any additional requirements for the shipped code, data
and assets. The source inventory does not cover an operator’s base image,
service agreements, downloaded models, user uploads or later modifications.
