"""Check the pinned ESP32-S3 image and origin without accessing a board."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys

import yaml  # Included in the ESP-IDF Python environment.

from audio.prompts import verify as verify_prompts
from sammy_origin import BINDING_PATH, require_origin

ROOT = Path(__file__).resolve().parent
FLASH = {
    "0x0": "bootloader/bootloader.bin",
    "0x8000": "partition_table/partition-table.bin",
    "0x10000": "sammy.bin",
}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def verify_components():
    pins = yaml.safe_load((ROOT / "dependencies.lock").read_text())["dependencies"]
    count = 0
    for name, pin in pins.items():
        if name == "idf":
            continue
        folder = ROOT / "managed_components" / name.replace("/", "__")
        check((folder / ".component_hash").read_text().strip() == pin["component_hash"],
              f"{name} does not match dependencies.lock")
        checksums = json.loads((folder / "CHECKSUMS.json").read_text())
        check(checksums["algorithm"] == "sha256", f"Unknown hash algorithm for {name}")
        for entry in checksums["files"]:
            file = folder / entry["path"]
            check(file.resolve().is_relative_to(folder.resolve()), "Unexpected component path")
            check(sha256(file.read_bytes()).hexdigest() == entry["hash"], f"Changed component file {file}")
            count += 1
    print(f"Matched {count} files across {len(pins)-1} locked components.")


def verify(build, origin):
    metadata = json.loads((build / "project_description.json").read_text())
    check(metadata["target"] == "esp32s3" and metadata["git_revision"] == "v5.5.5",
          "Expected the ESP32-S3 and ESP-IDF v5.5.5")
    flash = json.loads((build / "flasher_args.json").read_text())
    check(flash["flash_files"] == FLASH and flash["flash_settings"]["flash_size"] == "32MB",
          "Unexpected firmware layout")
    idf = Path(os.environ["IDF_PATH"])
    layout = subprocess.check_output([sys.executable, idf / "components/partition_table/gen_esp32part.py",
                                      ROOT / "partitions.csv"])
    check(layout == (build / FLASH["0x8000"]).read_bytes(), "Partition table differs from partitions.csv")
    for address in ("0x0", "0x10000"):
        name = FLASH[address]
        image = (build / name).read_bytes()
        check(image[:1] == b"\xe9" and sha256(image[:-32]).digest() == image[-32:],
              f"Invalid ESP image or appended hash for {name}")
        print(f"{name}  {len(image)} bytes  sha256 {sha256(image).hexdigest()}")
    app = (build / "sammy.bin").read_bytes()
    check(len(app) <= 8 * 1024 * 1024, "Application is too large for the factory partition")
    expected = {f"{origin}{path}".encode() for path in (
        "", BINDING_PATH, "/api/device/avatar?alerts=1", "/api/pairing/start", "/api/pairing/claim"
    )}
    check(set(re.findall(rb"https://[a-z0-9][!-~]+", app)) == expected and b"/api/voice/device\0" in app,
          "Embedded HTTPS URLs or voice route differ from the expected service")
    check(not re.search(rb"-----BEGIN [A-Z ]*PRIVATE KEY-----\s+[a-zA-Z0-9+/=]+", app),
          "Unexpected PEM private key material")
    mode = os.environ.get("SAMMY_PRIVATE_PROMPTS", "0")
    cache = (build / "CMakeCache.txt").read_text().splitlines()
    check(f"SAMMY_CONFIGURED_PROMPTS:INTERNAL={mode}" in cache,
          "SAMMY_PRIVATE_PROMPTS differs from the configured build")
    speech = verify_prompts(mode)
    fixture = (ROOT / "main/device-duplex.ima").read_bytes()
    check(len(fixture) == 300 * 324 and fixture in app, "Incorrect embedded duplex check")
    for name, data in speech.items():
        check(data in app, f"Missing or stale embedded prompt {name}")
    print(f"Verified {len(speech)} local prompts, duplex check, pairing and voice routes for {origin}")
    print("ELF SHA-256", sha256((build / "sammy.elf").read_bytes()).hexdigest())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("-B", "--build", type=Path, default=Path("build"))
    options = parser.parse_args()
    try:
        verify(options.build, require_origin())
        verify_components()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError, yaml.YAMLError) as error:
        sys.exit(f"Firmware verification failed: {error}")
