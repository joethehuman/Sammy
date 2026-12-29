"""Install Sammy's verified toolchain in an isolated, previously empty directory."""
import hashlib
import json
from pathlib import Path
import shutil
import sys
import tarfile
import zipfile


def unpack(archive, target, pick):
    # Read only regular files from server-pinned upstream archives. Never restore links or owners.
    with tarfile.open(archive) as package:
        for entry in package:
            if not entry.isfile():
                continue
            path = Path(entry.name)
            if path.is_absolute() or ".." in path.parts:
                raise ValueError("Unexpected archive path")
            output = pick(path)
            if output is None or not output.parts:
                continue
            dest = target / output
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("wb") as f, package.extractfile(entry) as src:
                shutil.copyfileobj(src, f)
            dest.chmod(0o755 if entry.mode & 0o111 else 0o644)


def unpack_sources(archive, target):
    # The build step selects source blobs by ID and pins the resulting ZIP.
    # Only regular file content is copied, never links or owner information.
    with zipfile.ZipFile(archive) as package:
        for entry in package.infolist():
            path = Path(entry.filename)
            if path.is_absolute() or ".." in path.parts or entry.is_dir():
                raise ValueError("Unexpected source path")
            dest = target / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as f, package.open(entry) as src:
                shutil.copyfileobj(src, f)


def install(staging, destination, arch, inventory):
    for filename, expected in inventory.items():
        with (staging / filename).open("rb") as f:
            if hashlib.file_digest(f, "sha256").hexdigest() != expected:
                raise ValueError("Toolchain digest mismatch: " + filename)

    release = destination / "studio"
    build_tools = release / "buildTools" / arch
    unpack_sources(staging / "studio", release)
    unpack_sources(staging / "engine", release / "appData/engine/gbvm")

    def gbdk_path(path):
        if (path.parts[0] == "gbdk" and "examples" not in path.parts
                and path.suffix.lower() not in (".gb", ".gbc", ".sav", ".mod", ".uge", ".wav")):
            return path

    unpack(staging / "gbdk", build_tools, gbdk_path)
    unpack(staging / "cli", release / "out/cli", lambda p: p)
    unpack(staging / "samples", destination / "samples", lambda p: p)
    # The headless compiler can repair missing font/UI files via a template
    # lookup. Use the credited starter assets instead of upstream demo games.
    starter = destination / "samples/examples/starter/assets"
    fallback = release / "appData/templates/gbhtml/assets"
    for name in ("ui/cursor.png", "ui/frame.png", "fonts/bench-mono.png", "fonts/bench-mono.json"):
        target = fallback / name.replace("bench-mono", "gbs-mono")
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(starter / name, target)

    # Some Harness adapters provide a different Node version, or none. Keep verifier and author identical.
    def node_path(path):
        tail = path.parts[1:]
        if tail == ("bin","node"):
            return Path("node")
        if tail == ("LICENSE",):
            return Path("NODE-LICENSE.txt")
    unpack(staging / "node", destination, node_path)
    (destination / "gbdk").symlink_to(build_tools.relative_to(destination) / "gbdk", target_is_directory=True)
    (destination / "package.json").write_text('{"type":"commonjs"}\n')
    for name in ("build.py","new-game.py","song.cjs","AUTHORING.md","playtest.py","game-replay.cjs","binjgb.js","binjgb.wasm","BINJGB-LICENSE.txt","BINJGB-LICENSE.md","GB-STUDIO-LICENSE.txt"):
        shutil.copyfile(staging / name, destination / name)


if __name__ == "__main__":
    # The caller supplies a private staging directory outside family-authored files.
    import os
    import tempfile
    import fcntl
    stage, target, architecture, checks, version = sys.argv[1:]
    target = Path(target)
    with (target.parent / ".sammy-gbc-toolchain.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        marker = target / "version"
        if marker.is_file() and marker.read_text() == version:
            sys.exit(0)
        if target.exists():
            raise RuntimeError("This computer already has a different game toolchain. Start a fresh computer to upgrade.")
        with tempfile.TemporaryDirectory(dir=target.parent, prefix="gbc-install-") as temp:
            dest = Path(temp) / "game-studio"
            dest.mkdir(mode=0o755)
            install(Path(stage), dest, architecture, json.loads(checks))
            (dest / "version").write_text(version)
            os.rename(dest, target)
