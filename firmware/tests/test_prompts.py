"""Run from firmware/ with python -B -m unittest discover -s tests -p test_prompts.py."""

from array import array
import os
from pathlib import Path
from shutil import copyfile
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
import wave

from audio import prompts


class LocalPrompts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.scratch = TemporaryDirectory()
        cls.addClassCleanup(cls.scratch.cleanup)
        cls.tmp = Path(cls.scratch.name)
        cls.codec = cls.tmp / "voice-clip"
        cls.compile("tools/voice_clip.c", cls.codec)
        cls.wavs = cls.tmp / "approved"
        cls.wavs.mkdir()
        # Exercise the whole private pack path using just the built-in cues.
        for line in prompts.PROMPTS:
            pcm = cls.decode(f"{line}_default", "clip")
            for voice in prompts.VOICES:
                path = cls.wavs / f"{line}_{voice}.wav"
                with wave.open(str(path), "wb") as wav:
                    wav.setparams((1, 2, 16000, 0, "NONE", "NONE"))
                    wav.writeframes(pcm)

    @staticmethod
    def compile(source, path, *options):
        subprocess.run(["cc", "-std=c11", "-Wall", "-Wextra", "-Werror", *options, source,
                        "main/muse/muse_adpcm.c", "-lm", "-o", path], check=True)

    @classmethod
    def decode(cls, name, kind):
        data = (prompts.ROOT / "main" / f"{name}.ima").read_bytes()
        return subprocess.check_output([cls.codec, "decode", kind], input=data)

    def setUp(self):
        directory = TemporaryDirectory(dir=self.tmp)
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for file in ("audio/prompts.py", "tools/voice_clip.c", "main/muse/muse_adpcm.c", "main/muse/muse_adpcm.h"):
            target = self.root / file
            target.parent.mkdir(parents=True, exist_ok=True)
            copyfile(prompts.ROOT / file, target)
        for path in (prompts.ROOT / "main").glob("*.ima"):
            copyfile(path, self.root / "main" / path.name)
        self.pack = self.root / "private-prompts"

    def command(self, *args, mode=None, error=None):
        env = os.environ.copy()
        env.pop("SAMMY_PRIVATE_PROMPTS", None)
        if mode is not None:
            env["SAMMY_PRIVATE_PROMPTS"] = mode
        result = subprocess.run([sys.executable, "-B", "audio/prompts.py", *args],
                                cwd=self.root, env=env, text=True, capture_output=True)
        if error is None:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)

    def test_playback(self):
        self.command("verify", "0")
        for program in ("muse_speech", "muse_local"):
            self.compile(f"tests/{program}_host.c", self.tmp / program)
            subprocess.run([self.tmp / program], cwd=self.root, check=True, stdout=subprocess.DEVNULL)

    def test_calibration(self):
        decoded = array("h", self.decode("device-duplex", "fixture"))
        if sys.byteorder != "little":
            decoded.byteswap()
        self.assertEqual(len(decoded), 192000)
        for check in (decoded[:96000], decoded[96000:]):
            # The gateway inserts a delivery pause at 3 s, during speech.
            self.assertGreater(max(map(abs, check[47360:48000])), 128)
            self.assertGreater(max(map(abs, check[48000:48640])), 128)
            self.assertGreater(max(map(abs, check[-8000:])), 1000)
            self.assertLess(max(map(abs, check)), 9650)

    def test_private_pack_requires_opt_in(self):
        self.command("verify", "1", mode="1", error="Missing or invalid")
        self.command("pack", self.wavs)
        self.assertEqual(len(list(self.pack.glob("*.ima"))), 21)
        self.command("pack", self.wavs, error="move aside")
        self.command("verify", "0")
        self.command("verify", "1", mode="1")
        for mode, expected in ((None, "1"), ("0", "1"), ("1", "0"), ("yes", "0"), ("", "0")):
            self.command("verify", expected, mode=mode, error="SAMMY_PRIVATE_PROMPTS")
        private = self.tmp / "custom"
        self.compile("tests/muse_local_host.c", private, "-DSAMMY_PRIVATE_PROMPTS=1")
        output = subprocess.check_output([private], cwd=self.root, text=True)
        self.assertEqual(set(prompts.names(True)), {line.split()[0] for line in output.splitlines()})

        path = self.pack / "connect_sage.ima"
        original = path.read_bytes()
        path.write_bytes(original[:2] + b"\xff" + original[3:])
        self.command("verify", "1", mode="1", error="Invalid packet")
        path.write_bytes(original[:20] + bytes([original[20] ^ 1]) + original[21:])
        self.command("verify", "1", mode="1", error="pack changed")
        path.unlink()
        self.command("verify", "1", mode="1", error="Missing or invalid")
        self.command("verify", "0")  # A broken unused pack cannot change a normal build.

    def test_reject_invalid_wav_or_partial_pack(self):
        path = self.root / "greeting_marin.wav"
        for rate, sample, frames, message in (
            (8000, 2000, 5000, "16 kHz"),
            (16000, 0, 5000, "Silent"),
            (16000, 32767, 5000, "clipped"),
            (16000, 2000, 100, "0.25"),
            (16000, 2000, 32000, "1.6"),
        ):
            with wave.open(str(path), "wb") as wav:
                wav.setparams((1, 2, rate, 0, "NONE", "NONE"))
                wav.writeframes(sample.to_bytes(2, "little") * frames)
            self.command("pack", self.root, error=message)
            self.assertFalse(self.pack.exists())
        copyfile(self.wavs / path.name, path)
        self.command("pack", self.root, error="missed_marin.wav")
        self.assertFalse(self.pack.exists())
