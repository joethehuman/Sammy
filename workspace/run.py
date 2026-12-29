"""Run the trusted workbook verifier in the disposable DigitalOcean guest."""
import ctypes
import errno
import os
import resource
import sys
from pathlib import Path

if len(sys.argv) != 3 or sys.argv[1] != "workbook":
    raise SystemExit("Usage: run.py workbook FILENAME")

root = Path("/workspace")
sec = ctypes.CDLL("libseccomp.so.2")
sec.seccomp_init.restype = ctypes.c_void_p
ctx = ctypes.c_void_p(sec.seccomp_init(0x7fff0000))
for syscall in (b"io_uring_setup", b"ptrace", b"unshare", b"setns", b"socket", b"socketpair"):
    number = sec.seccomp_syscall_resolve_name(syscall)
    if number >= 0 and sec.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, number, 0):
        raise RuntimeError("Could not restrict workbook verification")
if sec.seccomp_load(ctx):
    raise RuntimeError("Could not restrict workbook verification")
sec.seccomp_release(ctx)

program = (root / "workbook.py").read_text()
os.chdir(root / "files")
os.environ.clear()
os.setgroups([])
os.setgid(65534)
os.setuid(65534)
for limit, maximum in [(resource.RLIMIT_CPU, 15), (resource.RLIMIT_AS, 768 << 20),
                       (resource.RLIMIT_FSIZE, 6 << 20), (resource.RLIMIT_NPROC, 12)]:
    resource.setrlimit(limit, (maximum, maximum))
sys.path.insert(0, str(root / "packages"))
exec(compile(program, "<workbook verifier>", "exec"), {"__name__": "__main__"})
