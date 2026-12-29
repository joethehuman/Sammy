# Reproduce dependency notices

Run from the repository root with Python 3.9+, Node 22, pnpm 11.25.0 and
curl. The Python checks use the standard library. They read files without
importing application dependencies or running package lifecycle scripts.
The separate artwork checks use the installed Node dependencies.

## Check the package inventory

```sh
python3 scripts/notices/inventory.py --fetch
```

This compares six generated CSVs with three temporary installs of the frozen
production dependencies and five SHA-256-pinned wheels. It checks the package
patterns and libvips versions in the [source pins](../../docs/development/dependencies.sources.csv)
and compares installed declarations for the five packages under additional
review. This command contacts the public registries. No provider tokens or
database are needed. The temporary directories are discarded. The pnpm
package cache can persist.

## Export available texts

```sh
review=$(mktemp -d)
python3 scripts/notices/inventory.py --fetch --upstream --export "$review/notices"
```

Use a new directory outside the repository. The export includes the inventory
CSVs, npm and wheel notices under `npm/` and `pypi/`, and five public
`package.json` files under `declarations/`. Declarations document what a
publisher supplied. They stay separate from the license texts and counts.

With `--upstream` the collector fetches and verifies 62 additional SHA-256
pins and places the files under `upstream/`. Gitiles digests cover the decoded
text. Without `--upstream` the export omits those additional files. Discard
an incomplete export after a download, integrity or comparison failure.

The `source_evidence` column records how the extra files relate to each package.

| Value | Relationship |
| --- | --- |
| `release`, `same-version` | A matching project release or a later text for the same implementation and version |
| `maintainer` | The project maintainer explicitly identified this notice for the installed release |
| `source`, `branch` | The corresponding source repository or release branch, with limitations in the [review notes](../../docs/development/dependencies.md) |
| `builder`, `component`, `data`, `terms` | Build tools, components, data sources or a referenced license text |

## Verify the five source comparisons

Use the `review` directory from the export above or create one with `review=$(mktemp -d)`.

```sh
python3 scripts/notices/provenance.py --cache "$review/evidence" --fetch
python3 scripts/notices/provenance.py --cache "$review/evidence"
```

The first run downloads missing [public inputs](../../docs/development/dependencies.evidence.csv)
to the external cache, about 72 MiB. It checks every SHA-256 pin and compares
five npm archives to the SHA-512 values in `pnpm-lock.yaml` and the five
[installed manifest hashes](../../docs/development/dependencies.declarations.csv).
The second run performs the same comparisons **offline**. A missing or
modified input fails the check. The evidence cache contains source archives
and models. Keep it outside the notice export and the source tree.

The English model comparison converts the specific pinned network in memory.
It reads the upstream template literals as data. It never launches a package
generator, compiles a library, runs OCR or writes an output model.
The [review notes](../../docs/development/dependencies.md) describe the
comparisons and open attribution questions.

## Compare an inventory offline

Replace `--fetch` with `--inputs DIRECTORY`. Supply `darwin-arm64/`,
`linux-x64/` and `linux-arm64/` within that directory, each a fresh
`pnpm install --prod --frozen-lockfile --ignore-scripts` using the
corresponding `--os` and `--cpu`, plus `--libc glibc` for Linux. Each must
have the identical package manifest, lockfile and workspace YAML. Supply
five wheel archives under `wheels/` with their original filenames. With
`--upstream` supply the `upstream/` directory from a verified export. Set
`inputs` to this prepared directory. The comparison below uses the earlier
`review` directory containing the network-assisted export.

```sh
python3 scripts/notices/inventory.py --inputs "$inputs" --upstream --export "$review/offline"
diff -qr "$review/notices" "$review/offline"
```

Use trusted prepared directories. The collector compares manifests and
hashes the wheels and selected notices. It does not reinstall supplied
packages. The separate evidence check above can run on a machine without
the production installation directories.

## Check icons and expressions

After `pnpm install --frozen-lockfile` these commands compare decoded pixels
without writing artwork.

```sh
node scripts/notices/check-icons.mjs
node --import tsx scripts/sammy-expressions.ts --check
```

## After changing a dependency

Add `--write` to the inventory command to refresh the six generated CSVs
under `docs/development/`. Maintain `dependencies.sources.csv` and
`dependencies.evidence.csv` separately. Locate the corresponding release,
review the original notices and update version patterns, digests and
source comparisons. A changed archive hash warrants inspecting the actual
files before accepting it. Update the review notes and credits as needed.
