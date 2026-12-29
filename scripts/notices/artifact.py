"""Look for the four declaration-only packages in a trusted local distribution."""

import gzip
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import re
from stat import S_ISLNK
import tarfile
from zipfile import ZipFile


def signatures(packages):
    # Derive the patterns from the verified npm files. PDFKit's standalone
    # build removes comments, export syntax and some formatting from these
    # two implementations. Compare their full remaining bodies.
    runtime = packages["dfa"]["dist/index.js"].split(b"export {", 1)[0]
    runtime = re.sub(rb"/\*.*?\*/|//[^\n]*", b"", runtime, flags=re.S)
    streams = packages["brotli"]["dec/streams.js"].replace(b"export ", b"")
    message = b"".join(re.findall(rb'"([^"]+)"', packages["client-only"]["error.js"]))
    return {
        "dfa": b"".join(runtime.split()),
        "brotli": b"".join(streams.split()),
        "client-only": b"".join(message.split()),
    }


def inspect_artifact(path, packages):
    """Inspect regular files and archive members without unpacking them to disk."""
    patterns = signatures(packages)
    if not all(patterns.values()):
        raise ValueError("Check package signatures against the current releases")
    exact, sizes = {}, set()

    def remember(data, name):
        if data:  # client-only's index.js is empty, which cannot identify a copy.
            exact[sha256(data).digest()] = name
            sizes.add(len(data))

    for package in (*patterns, "@tesseract.js-data/eng"):
        for relative, data in packages[package].items():
            remember(data, f"{package}/{relative}")
            if relative.endswith(".traineddata.gz"):
                remember(gzip.decompress(data), f"{package}/{relative[:-3]}")

    matches = []
    files = archives = links = 0

    def visit(label, size, stream):
        nonlocal files, archives, links
        if label.lower().endswith((".tar", ".tar.gz", ".tgz")):
            archives += 1
            with tarfile.open(fileobj=stream, mode="r|*") as archive:
                for member in archive:
                    if member.isfile():
                        with archive.extractfile(member) as data:
                            visit(f"{label}!{member.name}", member.size, data)
                    elif member.issym() or member.islnk():
                        links += 1
            return
        if label.lower().endswith(".zip"):
            archives += 1
            # A ZIP inside a streaming tar cannot seek in its parent.
            source = BytesIO(stream.read()) if isinstance(stream, tarfile.ExFileObject) else stream
            with ZipFile(source) as archive:
                for member in archive.infolist():
                    if S_ISLNK(member.external_attr >> 16):
                        links += 1
                    elif not member.is_dir():
                        with archive.open(member) as data:
                            visit(f"{label}!{member.filename}", member.file_size, data)
            return

        files += 1
        script = label.lower().endswith((".js", ".cjs", ".mjs", ".html"))
        if size not in sizes and not script:
            return
        data = stream.read()
        if size in sizes and (name := exact.get(sha256(data).digest())):
            matches.append((label, f"exact file {name}"))
        elif script:
            compact = b"".join(data.split())
            for name, pattern in patterns.items():
                if name == "client-only":
                    if pattern in compact.replace(b'"+"', b"").replace(b"'+'", b""):
                        matches.append((label, "client-only diagnostic"))
                elif pattern in compact:
                    matches.append((label, f"normalized {name} code"))

    def walk(file):
        nonlocal links
        if file.is_symlink():
            links += 1
        elif file.is_dir():
            for child in sorted(file.iterdir()):
                walk(child)
        elif file.is_file():
            label = str(file.relative_to(path.parent))
            with file.open("rb") as stream:
                visit(label, file.stat().st_size, stream)
        else:
            raise ValueError(f"Expected a regular file or directory at {file}")

    walk(Path(path))
    if not files:
        raise ValueError("No regular files to inspect")
    print(f"Inspected {files} regular files, opened {archives} archives and skipped {links} links.")
    print("This check can miss transformed files, other archive formats and code in links.")
    for label, evidence in sorted(matches):
        print(f"{label!r} contains {evidence}.")
    if matches:
        raise SystemExit("Review these matches against the distribution's notices.")
    print("No matches for the four targeted packages.")
