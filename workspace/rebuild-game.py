"""Rebuild the captured source with fixed tooling in the secret-free verification computer."""
import ctypes
import errno
import json
import os
from pathlib import Path
import resource
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import zipfile

MAX_ROM = 4 * 1024 * 1024

def build(archive, output):
    # Each attempt has an empty guest workspace. Only the compiled cartridge
    # crosses back to the trusted process; project-local plugins run as nobody.
    with tempfile.TemporaryDirectory(prefix="gbc-") as scratch:
        root = Path(scratch)
        uid = 20_000 + secrets.randbelow(40_000)
        work = root / "build"
        work.mkdir(mode=0o700)
        os.chown(work, uid, uid)
        dest = work / "result.gbc"
        with zipfile.ZipFile(archive) as z:
            entries = z.infolist()
            if (len(entries) > 4096 or sum(e.file_size for e in entries) > 12 * 1024 * 1024 or
                    any(e.compress_type != zipfile.ZIP_STORED or not e.filename.startswith("game/") or
                    any(not part or part.startswith(".") or "\\" in part for part in e.filename.split("/")) for e in entries)):
                raise ValueError("Invalid game source archive")
            for entry in entries:
                item = work / entry.filename
                item.parent.mkdir(parents=True, exist_ok=True)
                with item.open("xb") as f, z.open(entry) as src:
                    shutil.copyfileobj(src, f)
        for directory, dirs, files in os.walk(work):
            for name in dirs + files:
                os.chown(Path(directory) / name, uid, uid)
        root.chmod(0o711)

        def limits():
            # Descendants inherit this filter. Keep them in the process group
            # that the supervisor kills after a successful or timed-out build.
            sec = ctypes.CDLL("libseccomp.so.2")
            sec.seccomp_init.restype = ctypes.c_void_p
            ctx = ctypes.c_void_p(sec.seccomp_init(0x7fff0000))
            if not ctx.value:
                os._exit(126)
            for syscall in (b"setsid", b"setpgid", b"ptrace", b"unshare", b"setns", b"io_uring_setup"):
                number = sec.seccomp_syscall_resolve_name(syscall)
                if number >= 0 and sec.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, number, 0):
                    os._exit(126)
            if sec.seccomp_load(ctx):
                os._exit(126)
            sec.seccomp_release(ctx)
            resource.setrlimit(resource.RLIMIT_CPU, (90, 100))
            resource.setrlimit(resource.RLIMIT_FSIZE, (64 << 20, 64 << 20))
            resource.setrlimit(resource.RLIMIT_NPROC, (96, 96))
            os.umask(0o077)
        with tempfile.TemporaryFile() as log:
            proc = subprocess.Popen(["setpriv", "--reuid="+str(uid), "--regid="+str(uid), "--clear-groups", "--no-new-privs",
                    sys.executable, "-I", "/workspace/game-studio/build.py", str(work / "game"), str(dest)],
                    cwd=work, env={"PATH":"/usr/local/bin:/usr/bin:/bin", "HOME": str(work), "TMPDIR":str(work)},
                    stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                    start_new_session=True, preexec_fn=limits)
            try:
                status = proc.wait(timeout=115)
            finally:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if status:
                log.seek(0, 2)
                log.seek(max(0, log.tell()-1000))
                print(json.dumps({"buildError":log.read(1000).decode(errors="replace")}))
                raise SystemExit(2)
        # Both directory and final basename may have been modified by the build.
        folder = os.open(work, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fd = os.open("result.gbc", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
            with os.fdopen(fd, "rb") as src:
                info = os.fstat(src.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1 or
                        not 0 < info.st_size <= MAX_ROM):
                    raise ValueError("Invalid compiler output")
                data = src.read(MAX_ROM+1)
                if len(data) != info.st_size:
                    raise ValueError("Incomplete compiler output")
        finally:
            os.close(folder)
        with open(output, "xb") as out:
            out.write(data)
        os.chmod(output, 0o644)

if __name__ == "__main__":
    build(sys.argv[1], sys.argv[2])
