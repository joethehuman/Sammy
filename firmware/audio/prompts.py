"""Build local spoken cues with the firmware codec. No network or audio device needed."""

import argparse
from array import array
from hashlib import sha256
from math import isqrt
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import wave

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "private-prompts"
RATE = 16000
BLOCK = RATE // 100  # One 10 ms prompt packet.
SILENCE = bytes([0, 0, 0, 1]) + bytes(80)
VOICES = ("marin", "cedar", "coral", "echo", "ash", "shimmer", "sage")
PROMPTS = ("greeting", "missed", "connect")
CHECKS = (
    (("One, two, three.", "1.06"), ("This is a sound check. This round ends with the color blue.", "1.02")),
    (("Four, five, six.", "1.12"), ("This is a sound check. This round ends with the color green.", "1.13")),
)


def names():
    return [f"{line}_{voice}" for voice in VOICES for line in PROMPTS]


def read_speech(path, limit):
    with wave.open(str(path), "rb") as source:
        frames = source.getnframes()
        if (source.getframerate(), source.getsampwidth(), source.getnchannels()) != (RATE, 2, 1):
            raise ValueError(f"{path.name} needs 16 kHz mono signed 16-bit PCM")
        if not 0 < frames <= limit * RATE:
            raise ValueError(f"{path.name} must contain at most {limit} seconds of audio")
        pcm = array("h", source.readframes(frames))
    if len(pcm) != frames:
        raise ValueError(f"Truncated WAV in {path.name}")
    if sys.byteorder != "little":
        pcm.byteswap()
    peak = max(map(abs, pcm))
    if not 500 <= peak < 32767:
        raise ValueError(f"Silent, too quiet or clipped audio in {path.name}")

    # Drop surrounding silence, then set a common RMS with headroom for the
    # speech leveler. Use integer scaling so the final quantization is stable.
    start = next(i for i, v in enumerate(pcm) if abs(v) >= 60)
    end = frames - next(i for i, v in enumerate(reversed(pcm)) if abs(v) >= 60)
    pcm = pcm[start:end]
    rms = isqrt(sum(v * v for v in pcm) // len(pcm))
    if rms < 100 or peak > 10 * rms:
        raise ValueError(f"Insufficient speech level in {path.name}")
    gain = min(1950 * 65536 // rms, 8000 * 65536 // peak)
    return array("h", ((v * gain + 32768) // 65536 for v in pcm))


def silence(frames):
    return array("h", [0]) * frames


def prompt(pcm):
    if not RATE // 4 <= len(pcm) <= 160 * BLOCK:
        raise ValueError("Each spoken cue must last 0.25 to 1.6 seconds after removing silence")
    pcm = silence(BLOCK + (-len(pcm)) % BLOCK) + pcm
    # Preserve final consonants but keep the quiet tail to eight packets.
    while pcm and max(map(abs, pcm[-BLOCK:])) < 180 and sum(v * v for v in pcm[-BLOCK:]) < BLOCK * 60**2:
        del pcm[-BLOCK:]
    if len(pcm) < 26 * BLOCK:
        raise ValueError("Each spoken cue needs at least 0.25 seconds of useful audio")
    return pcm + silence(8 * BLOCK)


def calibration(say):
    result = array("h")
    for first, last in CHECKS:
        phrase = say(*first) + silence(310 * 16) + say(*last)
        pad = RATE * 6 - len(phrase)
        if not 2 * BLOCK <= pad <= RATE // 2:
            raise ValueError("Unexpected speech length in duplex check. Use Flite 2.2 with CMU US SLT.")
        result += silence(pad // 2) + phrase + silence(pad - pad // 2)
    return result


def encode(codec, pcm, kind):
    if sys.byteorder != "little":
        pcm.byteswap()
    return subprocess.check_output([codec, "encode", kind], input=pcm.tobytes())


def build(tmp, args):
    codec = tmp / "voice-clip"
    subprocess.run(["cc", "-std=c11", ROOT / "tools/voice_clip.c", ROOT / "main/muse/muse_adpcm.c",
                    "-o", codec], check=True)
    if args.action == "pack":
        return {name: encode(codec, prompt(read_speech(args.wavs / f"{name}.wav", 3)), "clip")
                for name in names()}

    def say(text, speed):
        wav = tmp / "speech.wav"
        wav.unlink(missing_ok=True)
        subprocess.run([args.flite, "-voice", "slt", "-set", f"duration_stretch={speed}",
                        "-t", text, "-o", wav], check=True)
        return read_speech(wav, 5)

    return {"device-duplex": encode(codec, calibration(say), "fixture")}


def manifest(outputs):
    return "".join(f"{sha256(data).hexdigest()}  {name}.ima\n" for name, data in sorted(outputs.items()))


def verify(mode):
    if mode not in ("0", "1") or mode != os.environ.get("SAMMY_PRIVATE_PROMPTS", "0"):
        raise ValueError("SAMMY_PRIVATE_PROMPTS changed or invalid. Use 0 or 1 with a fresh build directory.")
    private = mode == "1"
    folder = PACK if private else ROOT / "main"
    outputs = {}
    for name in names():
        path = folder / f"{name}.ima"
        if not path.is_file() or path.is_symlink() or not 34 * 84 <= path.stat().st_size <= 169 * 84:
            raise ValueError(f"Missing or invalid {path}. Use audio/prompts.py pack for custom recordings.")
        data = path.read_bytes()
        if len(data) % 84 or data == SILENCE * (len(data) // 84):
            raise ValueError(f"Invalid length or silence in {name}")
        # The private encoder pads with eight zero packets. The calibrated
        # recordings have natural tails, verified by digest and playback tests.
        if private and not data.endswith(SILENCE * 8):
            raise ValueError(f"Invalid silence tail in {name}")
        for start in range(0, len(data), 84):
            if data[start + 2] > 88 or data[start + 3] != 1 or data[start + 83] & 0xf0:
                raise ValueError(f"Invalid packet in {name}")
        outputs[name] = data
    if private:
        if (PACK / "prompts.sha256").read_text() != manifest(outputs):
            raise ValueError("Private prompt pack changed. Regenerate it from the WAV files.")
    else:
        # A voice or line swap would also apply the wrong playback gain.
        assets = (ROOT / "assets.sha256").read_text().splitlines()
        for name, data in outputs.items():
            if f"{sha256(data).hexdigest()}  main/{name}.ima" not in assets:
                raise ValueError(f"Built-in prompt differs from assets.sha256: {name}")
    return outputs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    generate = commands.add_parser("generate", help="Reproduce only the duplex sound check and compare it to the tracked file")
    generate.add_argument("--flite", default="flite", help="Path to the Flite 2.2 executable with stock SLT")
    generate.add_argument("--output", type=Path, help="Write to a new directory instead of comparing")
    pack = commands.add_parser("pack", help="Convert a full set of approved recordings to private-prompts/")
    pack.add_argument("wavs", type=Path, help="Folder containing the 21 mono WAV files")
    check = commands.add_parser("verify", help="Check the selected mode and prompt files before building")
    check.add_argument("mode", choices=["0", "1"])
    args = parser.parse_args()
    if args.action == "verify":
        verify(args.mode)
        return
    private = args.action == "pack"
    folder = PACK if private else args.output
    if folder is not None and (folder.exists() or folder.is_symlink()):
        raise ValueError(f"Choose a new directory or move aside {folder} before writing another pack")
    with TemporaryDirectory(prefix=".private-prompts-", dir=ROOT if private else None) as temp:
        # Never leave a partial private pack in the build input directory.
        tmp = Path(temp)
        outputs = build(tmp, args)
        if folder is None:
            for name, data in outputs.items():
                if (ROOT / "main" / f"{name}.ima").read_bytes() != data:
                    raise ValueError(f"Generated {name}.ima differs. Check the Flite version and build flags.")
        else:
            dest = tmp / "pack" if private else folder
            dest.mkdir(mode=0o700)
            for name, data in outputs.items():
                (dest / f"{name}.ima").write_bytes(data)
            if private:
                (dest / "prompts.sha256").write_text(manifest(outputs))
                dest.rename(folder)
        print(manifest(outputs), end="")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, EOFError, wave.Error, subprocess.CalledProcessError) as error:
        sys.exit(f"Prompt preparation failed: {error}")
