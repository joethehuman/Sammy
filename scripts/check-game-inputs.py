"""Verify local game dependencies and optionally rebuild the sample archive offline."""

import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parents[1]
STUDIO = ROOT / "workspace/game-studio"
SAMPLES = STUDIO / "vendor/modretro-samples-1.0.35.tgz"
CLI = STUDIO / "vendor/gb-studio-cli-4.3.2.tgz"
ROOT_FILES = ("LICENSE", "THIRD_PARTY_NOTICES.md", "licenses/GBVM-MIT.txt",
              "licenses/GBDK-GPL-2.0-linking-exception.txt", "examples/SAMPLE-PROVENANCE.json")
TREES = ("examples/starter", "examples/dogfood-signal-lost", "examples/original-art")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def contents(path):
    files = {}
    with tarfile.open(path) as archive:
        for entry in archive:
            name = Path(entry.name)
            require(entry.isfile() and not name.is_absolute() and ".." not in name.parts
                    and name.as_posix() not in files, f"Unexpected archive entry {entry.name}")
            files[name.as_posix()] = archive.extractfile(entry).read()
    return files


def sample_files(root):
    # Only editable projects and credit material. Never archive a whole plugin,
    # generated cartridge, save, recorded soundtrack or hardware executable.
    paths = [Path(name) for name in ROOT_FILES]
    for tree in TREES:
        folder = root / tree
        for item in sorted(folder.rglob("*")):
            if not item.is_file() or item.name.startswith("."):
                continue
            if item.name == "LICENSE" or item.suffix in {
                ".gbsproj", ".gbsres", ".json", ".md", ".png", ".js", ".mjs"
            }:
                paths.append(item.relative_to(root))
    files = {}
    for name in paths:
        source = root / name
        require(source.resolve().is_relative_to(root.resolve()) and not source.is_symlink(),
                f"Unexpected source link {name}")
        files[name.as_posix()] = source.read_bytes()
    return files


def pack(files):
    data = io.BytesIO()
    with gzip.GzipFile(fileobj=data, mode="wb", filename="", mtime=0, compresslevel=9) as zipped, \
            tarfile.open(fileobj=zipped, mode="w") as archive:
        for name, content in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            info.mode = 0o644
            archive.addfile(info, io.BytesIO(content))
    return data.getvalue()


def check(source, output):
    pins = json.loads((STUDIO / "vendor.json").read_text())
    for name, sha in pins.items():
        require(digest((ROOT / name).read_bytes()) == sha, f"Changed game dependency {name}")
    cli = contents(CLI)
    require(set(cli) == {"THIRD_PARTY_NOTICES.txt", "gb-studio-cli.js", "gb-studio-cli.js.LICENSE.txt",
                         "buildWorker.js", "buildWorker.js.LICENSE.txt", "uge.js"}, "Unexpected CLI payload")
    samples = contents(SAMPLES)
    require(all(name in samples for name in ROOT_FILES), "Missing sample credits")
    for name in samples:
        path = Path(name)
        require(path.name == "LICENSE" or path.suffix in {
            ".txt", ".gbsproj", ".gbsres", ".json", ".md", ".png", ".js", ".mjs"
        }, f"Unexpected game sample {name}")
    provenance = json.loads(samples[ROOT_FILES[-1]])
    assets = [provenance["sourceCells"], provenance["sourceRecipes"],
              *provenance["newAssets"], *provenance["preservedSignalLostImages"]]
    for item in assets:
        require(digest(samples[item["path"]]) == item["sha256"], "Mismatched art source " + item["path"])
    if source:
        files = sample_files(source)
        require(files == samples, "Sample files differ from the reviewed subset")
        archive = pack(files)
        require(archive == SAMPLES.read_bytes(), "Archive bytes differ. Check Python and zlib versions.")
        if output:
            with output.open("xb") as dest:
                dest.write(archive)
    print(f"Verified {len(pins)} pinned files, {len(cli)} compiler entries, "
          f"{len(samples)} sample entries and {len(assets)} provenance hashes.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sample-source", type=Path, help="Reviewed 1.0.35 source root")
    parser.add_argument("--write-samples", type=Path, help="New output file, outside the checkout")
    args = parser.parse_args()
    if args.write_samples and (not args.sample_source or args.write_samples.resolve().is_relative_to(ROOT)):
        parser.error("Provide --sample-source and a new output file outside the checkout")
    check(args.sample_source, args.write_samples)
