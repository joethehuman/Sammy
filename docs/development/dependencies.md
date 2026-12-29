# Dependency inventory and attribution

The [notices summary](../../THIRD_PARTY_NOTICES.md) identifies major credits.
Use [the inventory collector](../../scripts/notices/README.md) to regenerate
the tables after changing the lockfile, wheels, icons or artwork.

## Source archives and installed builds

For a source release, keep the license files and credits that accompany the
code, artwork and vendored archives. A lockfile entry identifies what pnpm
will install. To look for copies of the four packages below, [check the
archive itself](../../scripts/notices/README.md#check-a-source-archive).
This also looks inside the two game tooling archives.

For a build, inspect the delivered files, including browser chunks, server
dependencies and container layers. A runtime import alone can miss code shipped
in an unused entry point. The following examples come from the production install.

| Package | Where to check |
| --- | --- |
| `client-only` | Next.js depends on `styled-jsx`, which imports this marker. Next.js also ships a copy under `next/dist/compiled/client-only/`. |
| `dfa`, `brotli` | [PDF generation](../../lib/family-pdf.ts) uses PDFKit, which depends on Fontkit. Fontkit’s Node build imports `dfa` and uses Node’s built-in Brotli decoder. Its browser build imports both npm packages. PDFKit also ships both implementations inside `js/pdfkit.standalone.js`. |
| `@tesseract.js-data/eng` | [PDF text recognition](../../lib/pdf-edit.ts) locates the package by its manifest and loads the integer model. An install of the entire package also carries its JavaScript wrapper and second model. |

Use the [export instructions](../../scripts/notices/README.md#export-available-texts)
to collect the original files. Match individual components and their terms
to the artifact. The collector cannot establish permission to redistribute it.

## Platform coverage

The inventory represents the [frozen lockfile](../../pnpm-lock.yaml)
installed with pnpm 11.25.0, production dependencies only and lifecycle
scripts disabled. Platform overrides select files for inspection.
The presence of a binary does not confirm compatibility with a machine.

| Target selection | Installed package versions |
| --- | ---: |
| macOS arm64 | 317 |
| Linux x64 | 319 |
| Linux arm64 | 319 |
| Distinct versions across all three | 331 |

There are 31 direct production packages. The Linux installations also
contained musl-specific optional packages despite requesting glibc.
The tables retain those files. The host-only pnpm report grouped multiple
versions of three packages and missed Linux-only modules, so the collector
uses the actual directories of each isolated production install.

The five optional Python wheel files cover four package versions. Their
digests matched [the release pins](../../workspace/wheels.json). The
collector reads metadata and notices directly from each archive. The
platform-specific Pillow wheels each contain 18 native files under
`pillow.libs/` and include third-party notices within the wheel license.

| Record | Contents |
| --- | --- |
| [Packages](dependencies.csv) | Names, versions, targets, purpose, declared terms, notice filenames and counts |
| [Notice texts](dependencies.notices.csv) | 469 package notice paths and SHA-256 digests, including 131 nested license files in Next.js and 18 source headers |
| [Supplemental sources](dependencies.sources.csv) | 62 source URLs, package matches, evidence types, versions and SHA-256 digests |
| [Package declarations](dependencies.declarations.csv) | Exact manifest digests for five packages that ship no standalone text |
| [Release inputs](dependencies.evidence.csv) | 21 pinned source files, models and archives for the independent release checks |
| [Native libraries](dependencies.native.csv) | Each sharp/libvips package’s version table and reported terms, plus Pillow wheel library filenames |
| [Selected binaries](dependencies.binaries.csv) | Digests of SWC, esbuild, sharp, libvips, PDFium, Tesseract and Pillow native or WebAssembly components |
| [Assets](dependencies.assets.csv) | The 17 public non-game images and icon files, two Nunito fonts and English OCR data |

The `notice` and `notice_count` columns report what came with each package.
`no standalone file` means the collector found no root notice or recognized
complete README license section. It can still find source headers. For example,
`brotli` has seven Google decoder headers. The collector also picks up eleven
zlib notices inside `pako`, the license sections of `pgpass` and `pg-types`
and the licensing tables in five libvips READMEs.

A short license is different from a missing one. Both `tslib` releases provide
Microsoft’s [0BSD text](https://spdx.org/licenses/0BSD.html), which states its permission without a condition to
pass along a notice. The export retains it. A missing file alone never
changes the terms a publisher declares.

## Matching upstream texts

Of 18 package versions without a standalone notice, 12 have a matching project
release, one has a matching implementation and version in a later commit,
and one has a maintainer-confirmed text in a subsequent release.
The collector keeps these texts under `upstream/` when requested. It records
the kind of match in `source_evidence` and leaves the package file count intact.

| Evidence | What matched |
| --- | --- |
| `release` · AWS SDK | The [3.1173.0 source](https://github.com/aws/aws-sdk-js-v3/tree/b90fc58acae6212a5eefcc92ddfbaf1117ba08e9/packages-internal) includes `credential-provider-http` 3.972.86, `credential-provider-login` 3.972.92 and `nested-clients` 3.998.3. Keep the root Apache 2.0 license as well as installed client licenses. Their copyright dates differ. |
| `release` · esbuild | All three platform packages identify [the same source revision](https://github.com/evanw/esbuild/tree/609683d892977362a0f99026cb74b96263d728a9/npm/%40esbuild). Their manifests match version 0.28.2. The root MIT text also matches the installed `esbuild` notice. |
| `release` · Next.js | Version 16.4.6 matches `@next/env` and five `@next/swc-*` packages. [The release script](https://github.com/vercel/next.js/blob/54b876b6b161b0ecda19562eb264bec637e60d6d/scripts/publish-release.js#L100-L140) assigns the project version to the placeholder native manifests. Its MIT text matches the installed `next` notice. Review embedded Rust dependencies separately. |
| `same-version` and `data` · tr46 | The author [added MIT text](https://github.com/jsdom/tr46/commit/3a6f29721e7063b9ffd421e461a54beae6170001) while `index.js` and `package.json` still matched the installed 0.0.3 files byte for byte. Rebuilding the mapping table from [Unicode IDNA 8.0.0](https://www.unicode.org/Public/idna/8.0.0/IdnaMappingTable.txt) reproduced all 260,049 bytes. The table credits © 1991–2015 Unicode, Inc. See [Unicode’s terms](https://www.unicode.org/terms_of_use.html) and the exported Unicode license. |
| `maintainer` · react-remove-scroll-bar | The [maintainer explicitly identified the text for 2.3.8](https://github.com/theKashey/react-remove-scroll-bar/issues/98#issuecomment-7572704424) and [explained the unpublished Git revision](https://github.com/theKashey/react-remove-scroll-bar/issues/96#issuecomment-7572704824). Retain the [2.3.9 MIT license](https://github.com/theKashey/react-remove-scroll-bar/blob/40feef13e0eb9df430e0e425c5664de93dc2750b/LICENSE) with Anton Korzunov’s attribution. All 26 files outside the 2.3.8 manifest match the 2.3.9 package. The new release adds the license and changes only the version in the manifest. |

## Packages with declarations but no standalone license text

The [release checks](../../scripts/notices/provenance.py) verify five npm
archives against lockfile integrity values and installed manifest hashes.
They cover the scroll bar above and the four entries here. The export
includes the actual package declarations in `declarations/` and lists
these four separately in its README. All four declare MIT. The [SPDX MIT
template](https://spdx.org/licenses/MIT.html) uses placeholders. An author
or publisher field alone does not identify a copyright holder. Confirm the
applicable notices before distributing these files or bundled copies.

### client-only 0.0.1

All three files in the [publisher’s package](https://www.npmjs.com/package/client-only/v/0.0.1)
match [the Next.js copy](https://github.com/vercel/next.js/tree/54b876b6b161b0ecda19562eb264bec637e60d6d/packages/next/src/compiled/client-only).
[React RFC 227](https://github.com/reactjs/rfcs/blob/d633174475a77d1538263cb42753b11ef641f5af/text/0227-server-module-conventions.md#L87-L114)
describes the marker. Neither the npm package nor the downstream copy
supplies an author notice or a separate license text. See the
[upstream discussion](https://github.com/vercel/next.js/discussions/99484).

### dfa 2.0.0

The [source manifest and README](https://github.com/foliojs/dfa/tree/0205982a2a4fff76a43ca0b678460925b409e1e9)
match the released package. Its source maps contain six distinct JavaScript
sources matching that revision and one generated PEG.js parser. The export
includes [David Majda’s PEG.js 0.10.0 license](https://github.com/pegjs/pegjs/blob/671166bbe82150042b71d5756405c0ee067df961/LICENSE).
The parser and Rollup outputs have not been rebuilt. The manifest names
Devon Govett as author. A [full dfa notice](https://github.com/foliojs/dfa/issues/9)
is absent from this package.

### brotli 2.1.0

The npm Git revision precedes the [2.1.0 version commit](https://github.com/foliojs/brotli.js/commit/2141e43e6daff96510b1f7c7270b10bf3b590ed9).
That commit matches **20 of 21** published files including the manifest.
The remaining file, `build/encode.js`, matches the output in 2.2.0.
The [Makefile](https://github.com/foliojs/brotli.js/blob/2141e43e6daff96510b1f7c7270b10bf3b590ed9/Makefile)
uses Emscripten, `compress.c` and the [Google Brotli submodule](https://github.com/foliojs/brotli.js/tree/2141e43e6daff96510b1f7c7270b10bf3b590ed9/vendor).
The export preserves [the submodule license](https://github.com/google/brotli/blob/ccec9628e49208173c9a8829ff66d0d7f6ceff5f/LICENSE),
seven Google decoder headers and their Apache 2.0 terms. The package names
Devon Govett as author. A [maintainer’s comment](https://github.com/foliojs/fontkit/issues/452#issuecomment-7274070299)
discusses MIT and Google’s Apache 2.0 headers for an earlier release.
It supplies no copyright text for the 2.1.0 wrapper. See the
[upstream notice discussion](https://github.com/foliojs/brotli.js/issues/66).

### @tesseract.js-data/eng 1.0.0

The [integerization commit](https://github.com/naptha/tessdata/commit/b86746569320a6103cea84cc2b8d9ee74f0f45d3)
introduces the data. Its generator predates the published wrapper.
The templates and both compressed models at [a later source revision](https://github.com/naptha/tessdata/tree/806cd9adc8c6e8abc11c782db1818c990576bebc)
reproduce all five npm files byte for byte. The release check reads template
literals as data. It executes no downloaded code.

| Data | Verified correspondence |
| --- | --- |
| `4.0.0_best_int` | [Sammy’s PDF worker](../../lib/pdf-edit.ts) selects this directory. The verifier starts from the [pinned tessdata_best model](https://github.com/tesseract-ocr/tessdata_best/tree/e9f15884bc503cf905c8a1dbbc9cb14458152628). It independently converts 1,461,007 weights across 18 matrices, updates the network metadata and offsets, and compares all 5,199,098 uncompressed bytes. |
| `4.0.0` | The other model in the installed package decompresses to the [official combined legacy and LSTM model](https://github.com/tesseract-ocr/tessdata/tree/ced78752cc61322fb554c280d13360b35b8684e4). |

The [upstream conversion script](https://github.com/naptha/tessdata/blob/806cd9adc8c6e8abc11c782db1818c990576bebc/gzip-integerize-traineddata.sh)
uses `combine_tessdata -c`. Compare the [weight conversion](https://github.com/tesseract-ocr/tesseract/blob/5.3.2/src/lstm/weightmatrix.cpp#L177-L264),
[training state](https://github.com/tesseract-ocr/tesseract/blob/5.3.2/src/lstm/network.cpp#L226-L235)
and [recognizer flags](https://github.com/tesseract-ocr/tesseract/blob/5.3.2/src/lstm/lstmrecognizer.h#L178-L187).
The match establishes the resulting bytes. It does not identify which
toolchain produced the original archive.

The export includes the Apache 2.0 texts from both model repositories and
[Naptha’s original license file](https://github.com/naptha/tessdata/blob/9c2fee3df42e6cdc19ebc1e4fb05a5bafa48dab0/LICENSE).
A [Naptha maintainer](https://github.com/naptha/tessdata/issues/4#issuecomment-1686457658)
added that file in the [next commit after integerization](https://github.com/naptha/tessdata/commit/9c2fee3df42e6cdc19ebc1e4fb05a5bafa48dab0)
without changing the models. This identifies the repository text for those data files.
The [generator](https://github.com/naptha/tessdata/blob/806cd9adc8c6e8abc11c782db1818c990576bebc/scripts/gen-pkg.js)
names Balearica as author, credits Balearica and jeromewu as contributors,
and declares MIT for the npm package. See the [discussion of the wrapper and data](https://github.com/naptha/tessdata/issues/8).

## Native code, data and images

- **Image processing.** The [sharp-libvips builder](https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/build/posix.sh)
  and its [component table](https://github.com/lovell/sharp-libvips/blob/ebb95f8add54eee8bed840e3fb587e4cbec857d7/THIRD-PARTY-NOTICES.md)
  identify 29 libraries. The source pins include evidence for all 29.
  The [libnsgif copy in libvips 8.18.7](https://github.com/libvips/libvips/tree/24ad4d042940e6bf99a68871ba886ca8847c9c82/libvips/foreign/libnsgif)
  supplies its notice without a separate version. The builder uses Apache 2.0.
  The native packages declare LGPL-3.0-or-later. Their table explains the
  use of later versions for libraries with LGPL 2 or 2.1 texts. Review actual
  linkage, patches, alternative licenses and source availability per platform.
- **OCR.** The component texts follow the nine submodules named in the
  [Tesseract.js core source](https://github.com/naptha/tesseract.js-core/tree/acffef2b66eb44a31df297e11d905f4b39001068/third_party).
  Preserve the JPEG and zlib README notices and the WebP patent text.
  Verify which components were included in each shipped WebAssembly build.
- **PDFs.** The installed PDFium WebAssembly file matches the
  [wrapper source](https://github.com/hyzyla/pdfium/tree/c60c75d08051454f0deadf093ffdb948aa179888/src/vendor).
  It identifies `pdfium-lib` release 8046d. The [builder configuration](https://github.com/paulocoutinhox/pdfium-lib/blob/f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871/modules/config.py#L5-L7)
  specifies Chromium branch 8046. The export includes the builder’s MIT text
  and a [PDFium notice from that branch](https://pdfium.googlesource.com/pdfium/+/f91ca5a72358bb0b00b4da9481b21fe668157614/LICENSE).
  The exact source commit that produced the binary, codecs, embedded fonts
  and PDF standard-font data still need verification.
- **Sammy artwork.** The [read-only icon check](../../scripts/notices/check-icons.mjs)
  matched every pixel of `public/icon.png` and `public/apple-icon.png` to
  the [blue avatar](../../public/avatars/reef-blue.png) on `#b9e4ff`. Its
  nontransparent 136 × 104 crop starts at (7, 22). The 192 and 180 pixel
  icons use nearest-neighbor samples at 171 × 131 and 160 × 122 respectively.
  All three `public/favicon.ico` sizes match Lanczos-3 reductions of the 192
  pixel icon. The [expression checker](../../scripts/sammy-expressions.ts)
  verified all seven sheets against the [handheld inputs](firmware-assets.md).
- The [game inventory](game-assets.md) and [firmware inventory](firmware-assets.md)
  track other optional tools and data. For the [demo container](../../Dockerfile.demo)
  inventory the resolved Debian image, PostgreSQL, CA certificates, Node,
  package manager and any development packages in the final image. This
  production-only scan does not identify container layers, installed OS
  libraries, generated client chunks or managed service components.
