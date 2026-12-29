#!/usr/bin/env python3
"""Collect file-backed notices without loading package code. See README.md."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import csv
from email.parser import BytesParser
from fnmatch import fnmatchcase
from hashlib import sha256
from io import StringIO
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import tempfile
from urllib.parse import urlsplit
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
DOCS = ROOT / "docs/development"
SOURCES = DOCS / "dependencies.sources.csv"
EVIDENCE = DOCS / "dependencies.evidence.csv"
SOURCE_HOSTS = {
    "aomedia.googlesource.com", "gitlab.com", "gitlab.freedesktop.org",
    "pdfium.googlesource.com", "raw.githubusercontent.com",
    "www.apache.org", "www.unicode.org",
}
TARGETS = ("darwin-arm64", "linux-x64", "linux-arm64")
MANIFESTS = ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml")
WHEELS = json.loads((ROOT / "workspace/wheels.json").read_text())
DIRECT = json.loads((ROOT / "package.json").read_text())["dependencies"]
LICENSE = re.compile(r"(?:licen[sc]es?|notices?|copying|copyright|third[-_. ]party[-_. ]*notices?)"
                     r"(?:[-.](?:md|txt|rst|mit|apache|bsd))?$", re.I)


def require(value, message):
    if not value:
        raise ValueError(message)


def csv_bytes(columns, entries):
    buf = StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(columns)
    writer.writerows(sorted(entries))
    return buf.getvalue().encode()


def fetch(dest):
    # Each target starts with only the three dependency manifests. In particular,
    # no production environment, Git history or project scripts are copied.
    for target in TARGETS:
        path = dest / target
        path.mkdir()
        for name in MANIFESTS:
            (path / name).write_bytes((ROOT / name).read_bytes())
        system, cpu = target.split("-")
        extra = ["--libc", "glibc"] if system == "linux" else []
        subprocess.run(["pnpm", "install", "--prod", "--frozen-lockfile", "--ignore-scripts",
                        "--os", system, "--cpu", cpu, *extra], cwd=path, check=True,
                       env={**os.environ, "CI": "1"})
    (dest / "wheels").mkdir()
    for pin in WHEELS:
        require(pin["url"].startswith("https://files.pythonhosted.org/"), "Unexpected wheel host")
        subprocess.run(["curl", "-q", "-fsS", "--max-time", "60", pin["url"], "-o",
                        dest / "wheels" / pin["name"]], check=True)


def node_packages(folder):
    # pnpm licenses reports the host architecture even for a cross-target
    # installation. Read regular package directories in each production store.
    for name in MANIFESTS:
        require((folder / name).read_bytes() == (ROOT / name).read_bytes(), f"Stale input {name}")
    modules = folder / "node_modules/.pnpm"
    seen = set()
    for entry in modules.glob("*/node_modules/*"):
        if entry.is_symlink() or not entry.is_dir():
            continue
        for package in entry.iterdir() if entry.name.startswith("@") else [entry]:
            manifest = package / "package.json"
            if package.is_symlink() or not manifest.is_file():
                continue
            meta = json.loads(manifest.read_text())
            seen.add(meta["name"])
            yield package, meta
    require(set(DIRECT) <= seen, f"Missing root dependencies in {folder.name}")


def node_texts(folder, name):
    texts = {}
    for file in folder.rglob("*"):
        if LICENSE.fullmatch(file.name) and not file.is_symlink() and file.is_file():
            texts[file.relative_to(folder).as_posix()] = file.read_bytes()
    if name.startswith("@img/sharp-libvips-"):
        texts["README.md"] = (folder / "README.md").read_bytes()
    if name in {"pgpass", "pg-types"}:
        readme = (folder / "README.md").read_text()
        text = re.search(r"^## license\b.*", readme, re.I | re.M | re.S)
        require(text and "Permission is hereby granted" in text[0], f"Check {name} README")
        texts["README-license.txt"] = text[0].encode()
    # The top-level pako license covers MIT. Its zlib sources carry a
    # separate notice. Brotli includes Google decoder headers under Apache 2.0.
    if name in {"pako", "brotli"}:
        if name == "pako":
            pattern = r"^// \(C\).*?^// 3\. This notice[^\n]*\n"
            files = folder.glob("lib/zlib/*.js")
        else:
            pattern = r"^/\* Copyright.*?limitations under the License\.\n"
            files = folder.glob("dec/*.js")
        for file in files:
            if file.is_symlink():
                continue
            match = re.search(pattern, file.read_text()[:2048], re.S | re.M)
            if match:
                texts["headers/" + file.relative_to(folder).as_posix() + ".txt"] = match[0].encode()
    return texts


def native_libraries(folder):
    versions = json.loads((folder / "versions.json").read_text())
    readme = (folder / "README.md").read_text()
    table = [line.split("|")[1:3] for line in readme.splitlines() if line.startswith("|")][2:]
    found = set()
    for library, terms in table:
        library = library.strip()
        key = "uhdr" if library == "libultrahdr" else library.removeprefix("lib")
        found.add(key)
        yield library, versions.get(key, "not listed"), terms.strip()
    require(set(versions) <= found, "Unexpected libvips component")


def source_evidence(packages, libraries):
    """Check source pins against installed package versions and libvips tables."""
    versions = {name + "@" + version for kind, name, version, *_ in packages if kind == "npm"}
    index, entries = {}, {}
    native = {(lib, version) for name, _, lib, version, _ in libraries if name.startswith("@img/")}
    found = set()
    for row in csv.DictReader(SOURCES.read_text().splitlines()):
        path = Path(row["relative_notice_path"])
        url = urlsplit(row["url"])
        require(not path.is_absolute() and ".." not in path.parts and path not in entries
                and path.suffix in {".md", ".txt"}, f"Invalid upstream path {path}")
        require(url.scheme == "https" and url.netloc in SOURCE_HOSTS and not url.fragment
                and url.query in {"", "format=TEXT"}, f"Unexpected URL for {path}")
        require(re.fullmatch("[0-9a-f]{64}", row["sha256"]), f"Invalid digest for {path}")
        for pattern in row["package_patterns"].split():
            matches = {name for name in versions if fnmatchcase(name, pattern)}
            require(matches, f"Stale upstream notice for {pattern}")
            for name in matches:
                index.setdefault(name, set()).add(row["evidence"])
        if path.parts[0] == "sharp" and row["evidence"] == "component":
            found.add((row["component"], row["version"]))
        entries[path] = row
    require(native == found, "Check libvips source pins against native versions")
    return index, entries


def source_notices(entries, inputs, export, online):
    def verify(item):
        path, row = item
        if online:
            data = subprocess.check_output([
                "curl", "-q", "-fsS", "--proto", "=https", "--connect-timeout", "10", "--max-time", "30",
                "--max-filesize", "1048576", "--retry", "2", row["url"]
            ])
            if urlsplit(row["url"]).query == "format=TEXT":
                data = base64.b64decode(data, validate=True)
        else:
            data = (inputs / "upstream" / path).read_bytes()
        require(sha256(data).hexdigest() == row["sha256"], f"Upstream mismatch for {path}")
        for folder in (inputs if online else None, export):
            if not folder:
                continue
            file = folder / "upstream" / path
            file.parent.mkdir(exist_ok=True, parents=True)
            file.write_bytes(data)

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(verify, entries.items()))
    print(f"Verified {len(entries)} supplementary source texts.")


def export_index(export, sources, gaps):
    """Identify declaration-only packages in the export itself, including offline exports."""
    lines = [
        "# Dependency notices",
        "",
        "This inventory covers the production installs and wheels in [dependencies.csv](dependencies.csv).",
        "Compare it with the files you ship, including embedded code, data and native libraries.",
        "The inventory does not establish permission to redistribute a build.",
        "",
        "- The [package index](dependencies.notices.csv) lists original notices and selected source headers.",
        "- [Supplemental texts](dependencies.sources.csv) " + (
            "are included under `upstream/`." if sources
            else "are omitted. Run the collector with `--upstream` to include them."
        ),
        "- [Manifest digests](dependencies.declarations.csv) identify the supplied package declarations.",
        "",
        "## Packages without a matched license text",
        "",
        "The manifests linked below record declared terms. Author and contributor fields alone",
        "do not establish copyright ownership. Component notices identify their own materials.",
        "The [SPDX MIT text](https://spdx.org/licenses/MIT.html) is a template with no package attribution.",
        "Check the applicable notices before shipping copies. Look inside bundles such as",
        "`pdfkit/js/pdfkit.standalone.js` and nested packages such as `next/dist/compiled/client-only/`.",
        "",
    ]
    for package, license_id in sorted(gaps.items()):
        lines.append(f"- [`{package}`](declarations/{package}/package.json) declares `{license_id}`.")
        for path, row in sorted(sources.items()):
            if any(fnmatchcase(package, pattern) for pattern in row["package_patterns"].split()):
                lines.append(f"  - [{row['component']}](upstream/{path.as_posix()}) ({row['evidence']})")
        for header in sorted((export / "npm" / package / "headers").rglob("*.txt")):
            relative = header.relative_to(export).as_posix()
            lines.append(f"  - [{header.stem}]({relative}) (source header)")
    (export / "README.md").write_text("\n".join(lines) + "\n")


def inventory(inputs, export, upstream, online):
    packages, texts, libraries, art, binaries = {}, {}, set(), set(), set()
    review = {row["package"] for row in csv.DictReader(EVIDENCE.read_text().splitlines())}
    declarations = {}
    assets = {p.relative_to(ROOT).as_posix(): p for p in (ROOT / "public").rglob("*")
              if p.suffix in {".png", ".ico", ".webp", ".svg", ".woff", ".woff2"}
              and "game-boy" not in p.parts}

    def binary(package, path, data):
        binaries.add((package, path, str(len(data)), sha256(data).hexdigest()))

    def record(kind, name, version, relation, target, declared, evidence):
        key = kind, name, version, relation, declared
        packages.setdefault(key, set()).add(target)
        for relative, content in evidence.items():
            path = Path(kind) / (name + "@" + version) / relative
            require(not path.is_absolute() and ".." not in path.parts, "Unexpected notice path")
            digest = sha256(content).hexdigest()
            require(texts.setdefault(path, digest) == digest, f"Notice varies by platform for {path}")
            if export:
                file = export / path
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(content)

    for target in TARGETS:
        for folder, meta in node_packages(inputs / target):
            name, version = meta["name"], meta["version"]
            record("npm", name, version, "direct" if name in DIRECT else "transitive", target,
                   meta.get("license", "not declared"), node_texts(folder, name))
            # Public package metadata is evidence of a declaration. Keep it
            # separate from actual license files and the notice count.
            identifier = name + "@" + version
            if identifier in review:
                data = (folder / "package.json").read_bytes()
                digest = sha256(data).hexdigest()
                require(declarations.setdefault(identifier, digest) == digest,
                        f"Different declarations for {identifier}")
                if export:
                    path = export / "declarations" / identifier / "package.json"
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
            if name.startswith(("@img/sharp-", "@next/swc-", "@esbuild/")) or name in {
                "@hyzyla/pdfium", "tesseract.js-core"
            }:
                for file in folder.rglob("*"):
                    if file.is_file() and not file.is_symlink() and re.search(
                        r"(?:\.wasm(?:\.js)?|\.node|\.so(?:\.[0-9.]+)?|\.dylib|^esbuild)$", file.name
                    ):
                        binary(name + "@" + version, file.relative_to(folder).as_posix(), file.read_bytes())
            if name.startswith("@img/sharp-libvips-"):
                for library, release, terms in native_libraries(folder):
                    libraries.add((name, version, library, release, terms))
            if name == "@fontsource/nunito":
                for weight in (400, 700):
                    file = folder / "files" / f"nunito-latin-{weight}-normal.woff"
                    assets[f"{name}@{version}/files/{file.name}"] = file
            if name == "@tesseract.js-data/eng":
                file = folder / "4.0.0_best_int/eng.traineddata.gz"
                assets[f"{name}@{version}/4.0.0_best_int/{file.name}"] = file

    for pin in WHEELS:
        file = inputs / "wheels" / pin["name"]
        require(sha256(file.read_bytes()).hexdigest() == pin["sha256"], f"Wheel mismatch {file.name}")
        with ZipFile(file) as archive:
            path = next(n for n in archive.namelist() if n.endswith(".dist-info/METADATA"))
            info = BytesParser().parsebytes(archive.read(path))
            declared = info.get("License-Expression") or info["License"]
            name, version = info["Name"], info["Version"]
            evidence = {}
            for entry in archive.namelist():
                part = Path(entry)
                if ".dist-info/" in entry and re.match(r"^(LICEN[CS]E|COPYING|NOTICE|AUTHORS)", part.name):
                    evidence[entry.split("/", 1)[1]] = archive.read(entry)
                if entry.startswith("pillow.libs/") and not entry.endswith("/"):
                    binary(file.name, entry, archive.read(entry))
                    libraries.add((file.name, version, part.name, "see filename", "Pillow wheel LICENSE"))
            required = info.get_all("License-File", [])
            require(evidence and all(any(path.endswith(n) for path in evidence) for n in required),
                    f"Missing wheel notices for {name}")
            record("pypi", name, version, "project computer", pin["arch"], declared, evidence)

    for name, file in assets.items():
        data = file.read_bytes()
        if name.endswith(".png"):
            width, height = struct.unpack(">II", data[16:24])
            details = f"{width}x{height}"
        elif name.endswith(".ico"):
            details = ", ".join(str(data[6 + 16*i] or 256) for i in range(int.from_bytes(data[4:6], "little")))
        else:
            details = "PDF text" if name.endswith(".woff") else "English OCR"
        art.add((name, details, str(len(data)), sha256(data).hexdigest()))

    require(review == set(declarations), "Check release evidence against installed versions")
    index, entries = source_evidence(packages, libraries)
    if upstream:
        source_notices(entries, inputs, export, online)
    if export:
        (export / SOURCES.name).write_bytes(SOURCES.read_bytes())
        (export / EVIDENCE.name).write_bytes(EVIDENCE.read_bytes())
    rows, gaps = [], {}
    for (kind, name, version, relation, declared), targets in packages.items():
        identifier = name + "@" + version
        prefix = Path(kind) / identifier
        files = [str(p.relative_to(prefix)) for p in texts if prefix in p.parents]
        direct = [f for f in files if "/" not in f or f.startswith("licenses/")]
        evidence = index.get(identifier, set())
        if not direct and not evidence.intersection({"release", "same-version", "maintainer"}):
            require(identifier in declarations, f"Check missing license text and declaration for {identifier}")
            gaps[identifier] = declared
        rows.append((kind, name, version, relation, " ".join(sorted(targets)), declared,
                     " | ".join(sorted(direct)) or "no standalone file", str(len(files)),
                     " ".join(sorted(evidence))))
    if export:
        export_index(export, entries if upstream else {}, gaps)
    print(f"Found {len(rows)} package versions, {len(texts)} notice paths and {len(art)} assets.")
    if gaps:
        print("No matching package license text for " + ", ".join(sorted(gaps)) + ".")
    return {
        "dependencies.csv": csv_bytes(
            ["registry", "package", "version", "role", "target", "declared_license", "notice",
             "notice_count", "source_evidence"], rows),
        "dependencies.declarations.csv": csv_bytes(
            ["package", "manifest_sha256"], declarations.items()),
        "dependencies.notices.csv": csv_bytes(
            ["relative_notice_path", "sha256"], [(str(p), h) for p, h in texts.items()]),
        "dependencies.native.csv": csv_bytes(
            ["provider", "version", "component", "component_version", "reported_terms"], libraries),
        "dependencies.binaries.csv": csv_bytes(["provider", "path", "bytes", "sha256"], binaries),
        "dependencies.assets.csv": csv_bytes(["path", "dimensions_or_role", "bytes", "sha256"], art),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--fetch", action="store_true", help="Install the lock and download pinned wheels")
    source.add_argument("--inputs", type=Path, help="Use prepared production install directories and wheels")
    parser.add_argument("--save-inputs", type=Path,
                        help="Keep fetched inputs in a new external directory for later offline checks")
    parser.add_argument("--upstream", action="store_true",
                        help="Verify and include additional texts pinned by dependencies.sources.csv")
    parser.add_argument("--write", action="store_true", help="Update generated CSVs in docs/development")
    parser.add_argument("--export", type=Path, help="Copy available notice texts to a new external directory")
    args = parser.parse_args()
    if args.save_inputs and not args.fetch:
        parser.error("--save-inputs requires --fetch")
    for path in (args.save_inputs, args.export):
        if path:
            require(not path.resolve().is_relative_to(ROOT), "Choose a new directory outside the repository")
            path.mkdir()
    with tempfile.TemporaryDirectory(prefix="sammy-notices-") as temp:
        inputs = args.inputs or args.save_inputs or Path(temp)
        if args.fetch:
            fetch(inputs)
        changed = []
        for name, content in inventory(inputs, args.export, args.upstream, args.fetch).items():
            file = DOCS / name
            if args.export:
                (args.export / name).write_bytes(content)
            if args.write:
                file.write_bytes(content)
            elif not file.exists() or file.read_bytes() != content:
                changed.append(name)
        if changed:
            raise SystemExit("Review dependency changes in " + ", ".join(changed))


if __name__ == "__main__":
    main()
