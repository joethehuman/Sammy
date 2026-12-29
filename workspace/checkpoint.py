"""Copy ordinary project files between disposable guests. Always run as the guest user."""
import json
import os
from pathlib import Path, PurePosixPath
import stat
import sys
import zipfile
from uuid import uuid4

LIMIT = 12 * 1024 * 1024
COUNT = 64
GAME_COUNT = 4096
GAME_ARCHIVE_LIMIT = LIMIT + 128 * 1024
SCAN = 1024
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW
SOURCE = {".py", ".md", ".txt", ".json", ".csv", ".tsv"}


def safe(name):
    parts = name.split("/")
    return (len(name) <= 220 and len(parts) <= (16 if parts[0] == "game" else 8) and
            all(p and not p.startswith(".") and "\\" not in p and p.isprintable() for p in parts))


def parent_fd(root, path, create=False):
    fd = os.dup(root)
    try:
        for part in path.parts[:-1]:
            if create:
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def collect(root, preferred, output):
    files = {}
    visited = 0

    # Resolve explicitly requested paths before checking the discovery budget.
    for name in preferred:
        if not safe(name):
            continue
        path = PurePosixPath(name)
        try:
            folder = parent_fd(root, path)
            try:
                info = os.stat(path.name, dir_fd=folder, follow_symlinks=False)
            finally:
                os.close(folder)
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= LIMIT:
            files[name] = info.st_mtime_ns

    def scan(fd, prefix):
        nonlocal visited
        with os.scandir(fd) as entries:
            for entry in entries:
                if visited >= SCAN:
                    return True
                visited += 1
                name = prefix + entry.name
                if name in files or not safe(name):
                    continue
                try:
                    if entry.is_dir(follow_symlinks=False):
                        child = os.open(entry.name, DIRECTORY, dir_fd=fd)
                        try:
                            if scan(child, name + "/"):
                                return True
                        finally:
                            os.close(child)
                    elif entry.is_file(follow_symlinks=False):
                        info = entry.stat(follow_symlinks=False)
                        if info.st_nlink == 1 and info.st_size <= LIMIT:
                            files[name] = info.st_mtime_ns
                except OSError:
                    continue
        return False

    limited = scan(root, "")
    ordered = sorted(files, key=lambda name: (name not in preferred, name == output,
                                               PurePosixPath(name).suffix.lower() not in SOURCE, -files[name], name))
    return ordered, limited


def save(root, archive, preferred, output):
    total = 0
    names = []
    files, limited = collect(root, preferred, output)
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_STORED) as writer:
        for name in files:
            if len(names) == COUNT:
                limited = True
                break
            path = PurePosixPath(name)
            try:
                folder = parent_fd(root, path)
                try:
                    fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
                finally:
                    os.close(folder)
                with os.fdopen(fd, "rb") as source:
                    info = os.fstat(source.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or total + info.st_size > LIMIT:
                        limited = True
                        continue
                    data = source.read(info.st_size + 1)
                    if len(data) != info.st_size:
                        limited = True
                        continue
            except OSError:
                limited = True
                continue
            writer.writestr(name, data)
            total += len(data)
            names.append(name)
    return names, limited


class GameSourcePending(Exception):
    """The helper has not written its first game source yet."""


def save_game(root, archive):
    """A release keeps every regular file under game/, or the capture fails."""
    try:
        game = os.open("game", DIRECTORY, dir_fd=root)
    except FileNotFoundError as exc:
        raise GameSourcePending() from exc
    total = count = visited = 0
    names = []

    def visit(folder, prefix, writer):
        nonlocal total, count, visited
        with os.scandir(folder) as entries:
            names_here = []
            for entry in entries:
                if len(names_here) + visited >= GAME_COUNT * 2:
                    raise ValueError("Too many game source entries")
                names_here.append(entry.name)
        for name in sorted(names_here):
            visited += 1
            path = prefix + "/" + name
            if visited > GAME_COUNT * 2 or not safe(path):
                raise ValueError("Unsupported game source path or too many entries")
            info = os.stat(name, dir_fd=folder, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                child = os.open(name, DIRECTORY, dir_fd=folder)
                try:
                    visit(child, path, writer)
                finally:
                    os.close(child)
                continue
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            with os.fdopen(fd, "rb") as source:
                info = os.fstat(source.fileno())
                count += 1
                total += info.st_size
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                        total > LIMIT or count > GAME_COUNT):
                    raise ValueError("Unsupported or oversized game source")
                data = source.read(info.st_size + 1)
                if len(data) != info.st_size:
                    raise ValueError("Game sources changed during capture")
                writer.writestr(path, data)
                names.append(path)

    try:
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_STORED) as writer:
            visit(game, "game", writer)
    finally:
        os.close(game)
    if not names:
        raise GameSourcePending()
    if writer.start_dir > GAME_ARCHIVE_LIMIT:
        raise ValueError("Oversized game source snapshot")
    return names


def restore(root, archive):
    manifest = []
    preview_budget = 12000
    with zipfile.ZipFile(archive) as reader:
        items = reader.infolist()
        count_limit = GAME_COUNT if all(i.filename.startswith("game/") for i in items) else COUNT
        if len(items) > count_limit or sum(i.file_size for i in items) > LIMIT:
            raise ValueError("Oversized checkpoint")
        paths = {i.filename for i in items}
        if len(paths) != len(items):
            raise ValueError("Duplicate checkpoint entry")
        for item in items:
            if (not safe(item.filename) or item.compress_type != zipfile.ZIP_STORED or
                    any(str(p) in paths for p in PurePosixPath(item.filename).parents)):
                raise ValueError("Invalid checkpoint entry")
        if reader.testzip() is not None:
            raise ValueError("Invalid checkpoint checksum")
        for item in items:
            path = PurePosixPath(item.filename)
            folder = parent_fd(root, path, create=True)
            try:
                # Replacing the directory entry avoids following a prior link.
                tmp = ".restore-" + os.urandom(12).hex()
                fd = os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=folder)
                with os.fdopen(fd, "wb") as dest:
                    data = reader.read(item)
                    dest.write(data)
                os.replace(tmp, path.name, src_dir_fd=folder, dst_dir_fd=folder)
                entry = {"path": item.filename, "bytes": item.file_size}
                if path.suffix.lower() in SOURCE and item.file_size <= 12000 and preview_budget:
                    excerpt = data[:min(preview_budget, 3000)].decode("utf8", errors="replace")
                    entry["excerpt"] = excerpt
                    preview_budget -= len(excerpt.encode())
                    preview_budget = max(0, preview_budget)
                manifest.append(entry)
            finally:
                os.close(folder)
    return manifest


def replace_game(root, archive):
    # Restore and validate everything before swapping the directory entry.
    # The previous working copy remains in this disposable guest for recovery.
    stage = ".release-" + uuid4().hex
    os.mkdir(stage, mode=0o700, dir_fd=root)
    staging = os.open(stage, DIRECTORY, dir_fd=root)
    try:
        names = restore(staging, archive)
        if not names or any(not entry["path"].startswith("game/") for entry in names):
            raise ValueError("Expected game sources")
        # Normal worker restoration also grants the managed authoring UID access.
        # Apply modes to the validated new tree before it becomes active.
        for _, _, files, folder in os.fwalk("game", dir_fd=staging):
            os.fchmod(folder, 0o777)
            for file in files:
                os.chmod(file, 0o666, dir_fd=folder)
        moved = False
        try:
            os.rename("game", "previous", src_dir_fd=root, dst_dir_fd=staging)
            moved = True
        except FileNotFoundError:
            pass
        try:
            os.rename("game", "game", src_dir_fd=staging, dst_dir_fd=root)
        except OSError:
            if moved:
                os.rename("previous", "game", src_dir_fd=staging, dst_dir_fd=root)
            raise
    finally:
        os.close(staging)


if __name__ == "__main__":
    work = Path("/workspace/files")
    root = os.open(work, DIRECTORY)
    try:
        if sys.argv[1] == "game":
            try:
                save_game(root, sys.stdout.buffer)
            except GameSourcePending:
                print("GAME_SOURCE_PENDING", file=sys.stderr)
                sys.exit(3)
        elif sys.argv[1] == "replace-game":
            replace_game(root, sys.argv[2])
        elif sys.argv[1] == "save":
            _, limited = save(root, sys.stdout.buffer, set(json.loads(sys.argv[2])), sys.argv[3])
            if limited:
                print("PROJECT_CHECKPOINT_LIMITED", file=sys.stderr)
        else:
            names = restore(root, "/workspace/restore.zip")
            if sys.argv[1] == "restore-game":
                print("restored")
            else:
                print(json.dumps(names, ensure_ascii=False))
    finally:
        os.close(root)
