import io
import os
from pathlib import Path
import tempfile
import unittest
import zipfile

from checkpoint import GameSourcePending, save, restore, save_game, replace_game


class CheckpointTests(unittest.TestCase):
    def test_round_trip_and_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            work, resumed = base / "work", base / "resumed"
            work.mkdir()
            resumed.mkdir()
            (work / "data").mkdir()
            (work / "data/notes.txt").write_text("Fictional observations")
            (work / "build.py").write_text("print('fixture')")
            (base / "elsewhere").write_text("outside")
            (work / "link").symlink_to(base / "elsewhere")
            (work / ".private").write_text("excluded")
            (resumed / "build.py").symlink_to(base / "elsewhere")
            packed = io.BytesIO()
            src, dest = os.open(work, os.O_RDONLY), os.open(resumed, os.O_RDONLY)
            try:
                retained, limited = save(src, packed, {"data/notes.txt"}, "")
                self.assertEqual(retained, ["data/notes.txt", "build.py"])
                self.assertFalse(limited)
                packed.seek(0)
                manifest = restore(dest, packed)
                self.assertEqual(manifest[0]["excerpt"], "Fictional observations")
                self.assertEqual((resumed / "build.py").read_text(), "print('fixture')")
                self.assertEqual((base / "elsewhere").read_text(), "outside")
            finally:
                os.close(src)
                os.close(dest)

    def test_choosing_an_older_release_replaces_the_entire_active_game(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            (work / "game").mkdir()
            (work / "game/level.c").write_text("revised")
            (work / "game/second-garden.c").write_text("only in revision")
            packed = io.BytesIO()
            with zipfile.ZipFile(packed, "w") as z:
                z.writestr("game/level.c", "original")
            root = os.open(work, os.O_RDONLY)
            try:
                replace_game(root, packed)
                self.assertEqual([p.name for p in (work / "game").iterdir()], ["level.c"])
                self.assertEqual((work / "game/level.c").read_text(), "original")
                self.assertEqual((work / "game").stat().st_mode & 0o777, 0o777)
                self.assertEqual((work / "game/level.c").stat().st_mode & 0o777, 0o666)
            finally:
                os.close(root)

    def test_explicit_sources_are_found_past_the_bounded_scan(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            for i in range(1100):
                (work / ("draft-%04d.txt" % i)).write_text("fixture")
            with os.scandir(work) as entries:
                requested = list(entries)[-1].name
            (work / "linked").symlink_to(work)
            archive = io.BytesIO()
            fd = os.open(work, os.O_RDONLY)
            try:
                retained, limited = save(fd, archive, {requested, "linked/" + requested}, "")
            finally:
                os.close(fd)
            self.assertEqual(retained[0], requested)
            self.assertNotIn("linked/" + requested, retained)
            self.assertTrue(limited)
            with zipfile.ZipFile(archive) as packed:
                self.assertEqual(packed.read(requested), b"fixture")

    def test_game_round_trip_keeps_every_source_beyond_64_and_ignores_other_outputs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            work, resumed = root / "work", root / "resumed"
            resources = work / "game" / "project" / "scenes"
            resources.mkdir(parents=True)
            resumed.mkdir()
            expected = {}
            for i in range(140):
                name = "game/project/scenes/scene-%03d.gbsres" % i
                expected[name] = ("editable-%d" % i).encode()
                (work / name).write_bytes(expected[name])
            (work / "demo.gbc").write_bytes(b"built")
            packed = io.BytesIO()
            src, dest = os.open(work, os.O_RDONLY), os.open(resumed, os.O_RDONLY)
            try:
                self.assertEqual(set(save_game(src, packed)), set(expected))
                packed.seek(0)
                manifest = restore(dest, packed)
                self.assertEqual({row["path"] for row in manifest}, set(expected))
                self.assertEqual({name:(resumed / name).read_bytes() for name in expected}, expected)
                # File #139 is beyond the legacy cap. Edit, capture, and reopen it again.
                name = "game/project/scenes/scene-139.gbsres"
                (resumed / name).write_bytes(b"revised")
                revised = io.BytesIO()
                save_game(dest, revised)
                self.assertEqual(zipfile.ZipFile(revised).read(name), b"revised")
                self.assertEqual(zipfile.ZipFile(packed).read(name), expected[name])
                (resources / "outside").symlink_to(work / "demo.gbc")
                with self.assertRaises((ValueError, OSError)):
                    save_game(src, io.BytesIO())
            finally:
                os.close(src)
                os.close(dest)

    def test_game_waits_only_for_missing_or_empty_source(self):
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            root = os.open(work, os.O_RDONLY)
            try:
                with self.assertRaises(GameSourcePending):
                    save_game(root, io.BytesIO())
                (work / "game" / "src").mkdir(parents=True)
                with self.assertRaises(GameSourcePending):
                    save_game(root, io.BytesIO())
                (work / "game" / ".unreadable").touch()
                with self.assertRaises(ValueError):
                    save_game(root, io.BytesIO())
            finally:
                os.close(root)

    def test_rejects_parent_paths_and_compressed_entries(self):
        for name, method in [("../escaped", zipfile.ZIP_STORED), ("x", zipfile.ZIP_DEFLATED)]:
            with tempfile.TemporaryDirectory() as directory:
                archive = io.BytesIO()
                with zipfile.ZipFile(archive, "w", compression=method) as writer:
                    writer.writestr(name, "data")
                archive.seek(0)
                fd = os.open(directory, os.O_RDONLY)
                try:
                    with self.assertRaises(ValueError):
                        restore(fd, archive)
                    self.assertEqual(list(Path(directory).iterdir()), [])
                finally:
                    os.close(fd)


if __name__ == "__main__":
    unittest.main()
