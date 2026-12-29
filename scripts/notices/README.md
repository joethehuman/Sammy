# Reproduce dependency notices

Run from the repository root. The source check uses Python 3.9+ and curl.
The production inventory also needs Node 22 and pnpm 11.25.0. The Python
checks use the standard library. They read files without importing application
dependencies or running package lifecycle scripts. The separate artwork checks
use installed Node dependencies.

## Check a source archive

To test the committed source without installing the app, create a temporary
directory outside the checkout. Replace the archive path with the release
file when checking a specific distribution.

```sh
review=$(mktemp -d)
git archive --format=tar --output="$review/source.tar" HEAD
python3 scripts/notices/provenance.py --cache "$review/evidence" --fetch --inspect "$review/source.tar"
```

The first run downloads about 72 MiB of [public inputs](../../docs/development/dependencies.evidence.csv)
to the external cache. It checks every SHA-256 pin, compares five npm archives
with the SHA-512 values in `pnpm-lock.yaml` and confirms their [installed
manifest hashes](../../docs/development/dependencies.declarations.csv).
The English model comparison reads the upstream templates as data and
converts the pinned network in memory. It never runs a generator or writes a model.

Repeat the command without `--fetch` to work offline. A missing or modified
input fails the check. Omit `--inspect` to verify only the five source
comparisons. Keep the cache separate from the notice export and source tree.

### Check an installed build

Pass an unpacked build directory or a local archive to `--inspect`. Use
trusted inputs only. The [inspector](artifact.py) reads regular files, including
nested `.tar`, `.tar.gz`, `.tgz` and `.zip` members. It skips links. It reports
matches and exits with a nonzero status when it finds any of the following.

- A nonempty file from the four [declaration-only packages](../../docs/development/dependencies.md#packages-with-declarations-but-no-standalone-license-text)
  or either uncompressed English model, even under a different filename.
- The `client-only` diagnostic, the `dfa` runtime or the Brotli stream classes
  in JavaScript or HTML. It normalizes whitespace and checks the code embedded
  in PDFKit’s standalone browser bundle.

Inspect each match. A manifest alone can trigger a match. Rewritten or
minified code, other archive formats and files behind links can escape detection.
Check the full artifact, its build inputs and applicable notices separately.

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

Use a new directory outside the repository. The export’s README identifies the
packages without a matching license text and links to available declarations,
component notices and source headers. The export includes the inventory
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
| `source`, `branch` | The corresponding source repository or release branch, with limitations in the [attribution guide](../../docs/development/dependencies.md) |
| `builder`, `component`, `data`, `terms` | Build tools, components, data sources or a referenced license text |

## Compare an inventory offline

Use `--save-inputs` on the first run to keep all three installs, the wheels
and the supplemental texts in a new directory outside the repository.
Allow several gigabytes for package files and caches. The second command
using `--inputs` works offline.

```sh
review=$(mktemp -d)
python3 scripts/notices/inventory.py --fetch --upstream --save-inputs "$review/inputs" --export "$review/notices"
python3 scripts/notices/inventory.py --inputs "$review/inputs" --upstream --export "$review/offline"
diff -qr "$review/notices" "$review/offline"
```

Keep the inputs separate from any files you distribute. Use trusted prepared
directories. The collector compares manifests and hashes the wheels and
selected notices. It does not reinstall supplied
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
files before accepting it. Update the attribution guide and credits as needed.
