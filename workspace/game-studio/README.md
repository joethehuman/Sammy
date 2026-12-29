# Optional Game Boy Color studio

Game assignments use an isolated Linux computer with GB Studio 4.3.2, its
matching GBVM engine, GBDK 4.5.0 and Node 22.23.5. A second computer verifies
the result with the same Binjgb emulator as Sammy’s web player. The
[authoring guide](AUTHORING.md) covers editable source, input replays,
original audio and the native C workflow. No hardware plugin or cartridge
writer is needed.

## Build the project tools

Use Node 22, the repository’s pinned pnpm and Git 2.30 or newer with HTTPS
support. From the repository root, after `pnpm install --frozen-lockfile`,
run these commands to inspect the checked-in payload and prepare the tools.

```sh
python3 scripts/check-game-inputs.py
pnpm bundles
```

The standard web build skips these downloads. `pnpm build:projects` prepares
the same bundles and builds the web app. Network access is needed to GitHub
over HTTPS, its release asset hosts, `nodejs.org` and `files.pythonhosted.org`.
The build downloads software only. Running projects can incur charges for
computers, tokens and extra provider tools.

The [builder](../../scripts/build-computer-bundles.mjs) stages both Linux
CPU variants (x86_64 and aarch64). The [source manifest](source-files.json)
selects individual Git blobs from [pinned commits](upstream.json). The source
ZIPs omit example songs, saves, editor effects and demo projects. The official
GBDK release archives stay intact in the build cache for digest verification.
The guest installer skips the example directories and keeps license files.

Keep `workspace/`, `public/game-boy/`, the generated `workspace/bundles/`
and app source together on the worker. Keep generated bundles out of version
control. To reuse a verified local cache, run
`node scripts/build-computer-bundles.mjs --reuse`. A checksum mismatch during
download fails the build. Resolve it against the pinned release before
considering a version change.

[Runtime setup](../../lib/game-studio.ts) sends the matching CPU packages
only to game computers. The [installer](install.py) checks each digest before
an atomic install. An existing computer keeps its accepted toolchain during
recovery. Bring up a new computer to test an upgrade.

## Maintain the inputs

Read [game assets, notices and open questions](../../docs/development/game-assets.md)
before updating the [vendor hashes](vendor.json). To verify the selected
Studio and engine files against GitHub metadata and reassemble them in a
temporary directory, run `node scripts/refresh-game-sources.mjs`. This also
checks that Studio’s GBVM submodule points to the configured engine.
For an intentional upgrade, review the source selection rules in
[game-sources.mjs](../../scripts/game-sources.mjs), update the commits, run
with `--write` and inspect the manifest and archive digest changes.

The CLI is built from a clean checkout at the Studio commit in
`upstream.json`. Use Node 22, Python 3 and the Yarn version pinned by
that checkout. Point `GB_STUDIO_SOURCE` to the reviewed local source root
including Git metadata. Generate a candidate outside the repository.

```sh
scratch=$(mktemp -d)
(cd "$GB_STUDIO_SOURCE" && corepack yarn install --immutable --mode=skip-build)
node scripts/package-game-compiler.cjs "$GB_STUDIO_SOURCE" "$scratch/cli.tgz"
cmp "$scratch/cli.tgz" workspace/game-studio/vendor/gb-studio-cli-4.3.2.tgz
```

The [compiler packaging script](../../scripts/package-game-compiler.cjs)
targets Node, disables Electron and includes the UGE editor codec. Verify
the webpack-generated notices and `THIRD_PARTY_NOTICES.txt`, including
any modules without a license field. Use the offline sample checker with
`--sample-source` to compare the original starter source tree and reproduce
the sample archive. It only reads files. `--write-samples` writes a verified
copy to a new path outside the checkout.

## Tests and recovery

```sh
node --import ./scripts/fixtures/reject-unmocked-fetch.cjs --import tsx --test lib/game-verification.test.ts app/game-save.test.ts
```

Preview the optional end-to-end rehearsal without an account or bundles.

```sh
node --import tsx scripts/check-game-studio.ts --plan
```

Only `--live` opens **up to two billable DigitalOcean Harness computers**.
Review the [cost and cleanup guidance](../../docs/development/evaluations.md)
and build the bundles first. In an isolated shell, supply a dedicated
`SAMMY_WORKSPACE_TOKEN` and a separate verifier `SAMMY_WORKSPACE_CONFIG_ID`
with no agent and empty egress. The check uses token mode, makes no model
requests and needs no database. It builds a source example, compares replays
across a checkpoint restore and verifies that changing the start position
changes the result.

Each release keeps the exact played ROM, source checkpoint and associated
save data. GB Studio can vary runtime-loaded fields between builds. Rebuild
from the chosen release to edit it, and retain the exact playtested bytes
for playback. If source is missing, preserve the original release and
explain why it cannot be edited. Hiding a Saved item preserves the source.
Deleting a version also deletes its progress.
