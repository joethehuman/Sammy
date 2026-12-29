"""Build an editable GB Studio or GBDK source tree into a genuine cartridge."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

TOOLS = Path(__file__).resolve().parent


def build(source, output):
    projects = sorted(source.glob("*.gbsproj"))
    if len(projects) > 1:
        raise ValueError("Keep one .gbsproj at the root of the game")
    if output.is_relative_to(source):
        raise ValueError("Write the resulting ROM outside the editable game directory")
    output.parent.mkdir(parents=True, exist_ok=True)
    # GB Studio uses fixed cache names, and GBDK emits temporary intermediates.
    # Give each invocation private paths, including overlapping revisions.
    with tempfile.TemporaryDirectory(prefix="gbc-build-") as temporary:
        work = Path(temporary)
        env = {**os.environ, "TMPDIR":temporary, "TMP":temporary, "TEMP":temporary}
        if projects:
            result = work / "release.gbc"
            subprocess.run([TOOLS / "node", TOOLS / "studio/out/cli/gb-studio-cli.js",
                            "make:rom", projects[0], result, "-v"], cwd=work, env=env, check=True)
        else:
            result = compile_c(source, work, env)
        if not result.is_file() or result.stat().st_size < 32768:
            raise ValueError("The compiler did not produce a Game Boy cartridge")
        with tempfile.NamedTemporaryFile(dir=output.parent, delete=False) as f:
            temp = Path(f.name)
            try:
                with result.open("rb") as src:
                    shutil.copyfileobj(src, f)
                f.flush()
                os.replace(temp, output)
            finally:
                temp.unlink(missing_ok=True)


def compile_c(source, work, env):
    config = source / "build.json"
    settings = json.loads(config.read_text()) if config.exists() else {}
    supported = {"title", "mapper", "ramBanks", "romBanks"}
    if not isinstance(settings, dict) or settings.keys() - supported:
        raise ValueError("Unknown GBDK build settings")
    title = settings.get("title", "SAMMY GAME")
    if not isinstance(title, str) or not re.fullmatch(r"[A-Z0-9 ._-]{1,15}", title):
        raise ValueError("Use 1 to 15 uppercase ASCII characters for the cartridge title")
    mapper = settings.get("mapper", 0x19)
    ram = settings.get("ramBanks", 0)
    rom = settings.get("romBanks", 2)
    # Restrict to the normal Codex cartridge family and its 4 MiB capacity.
    if (type(mapper) is not int or mapper not in (0x00, 0x19, 0x1a, 0x1b) or
        type(ram) is not int or ram not in (0,1,4) or
        type(rom) is not int or rom not in (2,4,8,16,32,64,128,256) or
        (mapper in (0x1a,0x1b)) != (ram > 0) or (mapper == 0 and rom != 2)):
        raise ValueError("Use ROM-only or MBC5 with valid bank counts and up to 4 MiB ROM")
    files = sorted(p for p in (source / "src").rglob("*") if p.suffix in (".c", ".s"))
    if not files:
        raise ValueError("Add a .gbsproj or GBDK sources under game/src/")
    gbdk = TOOLS / "gbdk"
    env["GBDKDIR"] = str(gbdk) + "/"
    compiler = gbdk / "bin/lcc"
    objects = []
    for i, file in enumerate(files):
        obj = work / f"unit-{i}.o"
        subprocess.run([compiler, "-msm83:gb", "-I" + str(source / "include"), "-I" + str(source / "src"),
                        "-c", "-o", obj, file], cwd=work, env=env, check=True)
        objects.append(obj)
    result = work / "release.gbc"
    subprocess.run([compiler, "-msm83:gb", "-Wm-yC", "-Wm-yn" + title, "-Wm-yt" + str(mapper),
                    "-Wm-yo" + str(rom), "-Wm-ya" + str(ram), "-o", result, *objects],
                   cwd=work, env=env, check=True)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    build(args.source.resolve(), args.output.resolve())
