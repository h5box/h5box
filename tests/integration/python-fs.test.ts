// Regression tests for kernel and WALI gaps found while running CPython's
// filesystem test modules (test_os, test_posix, test_shutil, test_pathlib,
// test_tempfile, test_glob, test_stat, test_mmap, test_fcntl, test_zipfile).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installTree, mount, run, unmount } from '../../src/node/index.ts';
import { fakeDirHandle } from './dir-handle.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'xterm-256color' };
const ready = hasApp('python3') && hasApp('busybox') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));

/** Runs a Python snippet in the box; fails on non-zero exit or stderr. */
async function py(t: TestKernel, code: string, timeoutMs = 60000): Promise<string> {
  const r = await run(t.kernel, { path: '/usr/bin/python3', argv: ['python3', '-c', code], env: ENV, cwd: '/tmp', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  assert.equal(r.stderr, '', `unexpected stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('python fs compatibility', { skip: !ready }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t?.stop());

  it('ioctl(FICLONE) returns Linux errnos so pathlib.Path.copy() works', async () => {
    const out = await py(
      t,
      `
import errno, fcntl, os, pathlib, tempfile

with tempfile.TemporaryDirectory() as d:
    p = pathlib.Path(d)
    src = p / "src.txt"
    dst = p / "dst.txt"
    src.write_bytes(b"hello pathlib")
    dst.write_bytes(b"")

    def expect(dest_fd, src_fd, want):
        try:
            fcntl.ioctl(dest_fd, fcntl.FICLONE, src_fd)
        except OSError as e:
            assert e.errno == want, f"got {e.errno}, want {want}"
        else:
            raise AssertionError(f"expected errno {want}")

    fd_ro = os.open(src, os.O_RDONLY)
    fd_wo = os.open(src, os.O_WRONLY)
    fd_rw = os.open(dst, os.O_RDWR)
    fd_app = os.open(dst, os.O_RDWR | os.O_APPEND)
    fd_dir = os.open(d, os.O_RDONLY)
    pr, pw = os.pipe()
    try:
        expect(fd_rw, fd_ro, errno.EOPNOTSUPP)
        expect(fd_rw, 9999, errno.EBADF)
        expect(fd_ro, fd_ro, errno.EBADF)
        expect(fd_rw, fd_wo, errno.EBADF)
        expect(fd_app, fd_ro, errno.EBADF)
        expect(fd_dir, fd_ro, errno.EISDIR)
        expect(fd_rw, fd_dir, errno.EISDIR)
        expect(pw, fd_ro, errno.EXDEV)
        expect(fd_rw, pr, errno.EXDEV)
    finally:
        for fd in (fd_ro, fd_wo, fd_rw, fd_app, fd_dir, pr, pw):
            os.close(fd)

    copied = src.copy(p / "copied.txt")
    assert copied.read_bytes() == b"hello pathlib"
    sub = p / "sub"
    sub.mkdir()
    into = src.copy_into(sub)
    assert into == sub / "src.txt" and into.read_bytes() == b"hello pathlib"
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('AF_UNIX socket paths encode and decode UTF-8 properly', async () => {
    const out = await py(
      t,
      `
import os, pathlib, socket, stat, tempfile

with tempfile.TemporaryDirectory(suffix="æ_中文") as d:
    p = pathlib.Path(d) / "sock_æ.sock"
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.bind(str(p))
        s.listen(1)
        assert stat.S_ISSOCK(os.lstat(p).st_mode)
        assert p.is_socket()
        assert s.getsockname() == str(p)
        c.connect(str(p))
        conn, _ = s.accept()
        try:
            assert c.getpeername() == str(p)
            c.sendall(b"hi")
            assert conn.recv(8) == b"hi"
        finally:
            conn.close()
    finally:
        c.close()
        s.close()

    # Abstract socket names keep raw bytes untouched.
    a = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    try:
        name = b"\\x00h5box-abs-\\xff\\xfe"
        a.bind(name)
        assert a.getsockname() == name
    finally:
        a.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('preserves arbitrary non-UTF-8 bytes in filenames, symlinks and getcwd (PEP 383)', async () => {
    const out = await py(
      t,
      `
import os, tempfile

with tempfile.TemporaryDirectory() as base:
    d = os.path.join(os.fsencode(base), b"dir-\\xff")
    os.mkdir(d)
    f1 = os.path.join(d, b"a-\\xff")
    f2 = os.path.join(d, b"a-\\xfe")
    f3 = os.path.join(d, "a-\\ufffd".encode("utf-8"))
    for p, content in ((f1, b"1"), (f2, b"2"), (f3, b"3")):
        with open(p, "wb") as f:
            f.write(content)
    os.symlink(b"target-\\x80\\xff", os.path.join(d, b"link-\\xfe"))

    names = set(os.listdir(d))
    assert names == {b"a-\\xff", b"a-\\xfe", "a-\\ufffd".encode("utf-8"), b"link-\\xfe"}, names
    assert open(f1, "rb").read() == b"1"
    assert open(f2, "rb").read() == b"2"
    assert open(f3, "rb").read() == b"3"
    assert os.readlink(os.path.join(d, b"link-\\xfe")) == b"target-\\x80\\xff"

    old = os.getcwd()
    try:
        os.chdir(d)
        assert os.getcwdb() == d
    finally:
        os.chdir(old)
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('names that are not UTF-8 leave the kernel as their bytes: environ, cmdline, symlink sizes, host directories', async () => {
    const out = await py(
      t,
      `
import os, subprocess, sys
child = "import os; print(os.environb[b'H5'].hex(), open('/proc/self/environ','rb').read().count(b'H5=\\\\xff\\\\xfe'), open('/proc/self/cmdline','rb').read().split(b'\\\\0')[3].hex())"
r = subprocess.run([sys.executable, "-c", child, b"\\xfd"], env={b"H5": b"\\xff\\xfe"}, capture_output=True)
print(r.stdout.decode().strip(), r.stderr.decode())
os.symlink(b"\\xe4\\xb8\\xad\\xff", b"/tmp/raw-link")
print(os.lstat(b"/tmp/raw-link").st_size, os.readlink(b"/tmp/raw-link").hex())
`,
    );
    assert.equal(out, 'fffe 1 fd \n4 e4b8adff\n');

    const dir = mkdtempSync(join(tmpdir(), 'h5box-raw-'));
    const raw = (...bytes: number[]): Buffer => Buffer.concat([Buffer.from(`${dir}/`), Buffer.from(bytes)]);
    try {
      writeFileSync(raw(0x61, 0xff), 'ff');
      writeFileSync(raw(0x61, 0xfe), 'fe');
      const list = (at: string): Promise<string> => py(t, `import os; print(sorted(n.hex() for n in os.listdir(b"${at}")))`);
      installTree(t.kernel, dir, '/tmp/raw-copy');
      assert.equal(await list('/tmp/raw-copy'), "['61fe', '61ff']\n");
      // A host directory under Node takes the bytes as they are.
      await mount(t.kernel, '/mnt/raw', { type: 'host', directory: dir });
      try {
        assert.equal(await list('/mnt/raw'), "['61fe', '61ff']\n");
        await py(t, 'open(b"/mnt/raw/b\\xfd", "w").close(); open(b"/mnt/raw/a\\xff").read()');
        assert.ok(readdirSync(dir, { encoding: 'buffer' }).some((n) => n.equals(Buffer.from([0x62, 0xfd]))));
      } finally {
        await unmount(t.kernel, '/mnt/raw');
      }
      // A directory handle (the browser's) takes text only: such a name is EINVAL, not another name.
      await mount(t.kernel, '/mnt/text', { type: 'directory', handle: fakeDirHandle(dir) });
      try {
        assert.equal(
          await py(t, 'import errno\ntry:\n    open(b"/mnt/text/c\\xfc", "w")\nexcept OSError as e:\n    print(errno.errorcode[e.errno])'),
          'EINVAL\n',
        );
      } finally {
        await unmount(t.kernel, '/mnt/text');
      }
      assert.ok(!readdirSync(dir).some((n) => n.startsWith('c')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a leading byte-order mark in names and arguments', async () => {
    const out = await py(
      t,
      `
import os, subprocess, sys, tempfile
d = tempfile.mkdtemp().encode()
for n in (b"\\xef\\xbb\\xbfbom", b"bom"):
    open(os.path.join(d, n), "w").close()
print(sorted(n.hex() for n in os.listdir(d)))
r = subprocess.run([sys.executable, "-c", "import os,sys; print(os.fsencode(sys.argv[1]).hex(), os.environb[b'B'].hex())", b"\\xef\\xbb\\xbfa"], env={b"B": b"\\xef\\xbb\\xbfb"}, capture_output=True)
print(r.stdout.decode().strip(), r.stderr.decode())
`,
    );
    assert.equal(out, "['626f6d', 'efbbbf626f6d']\nefbbbf61 efbbbf62 \n");
  });

  it('readv/writev/preadv/pwritev reject IOV_MAX and 32-bit ssize_t overflow with EINVAL', async () => {
    const out = await py(
      t,
      `
import errno, os, tempfile

with tempfile.TemporaryFile() as f:
    fd = f.fileno()
    buf_big = [bytearray(1 << 16)] * (1 << 15)
    bytes_big = [b"x" * (1 << 16)] * (1 << 15)
    for call in (
        lambda: os.readv(fd, buf_big),
        lambda: os.writev(fd, bytes_big),
        lambda: os.preadv(fd, buf_big, 0),
        lambda: os.pwritev(fd, bytes_big, 0),
        lambda: os.readv(fd, [bytearray(1)] * 1025),
        lambda: os.writev(fd, [b"a"] * 1025),
    ):
        try:
            call()
        except OSError as e:
            assert e.errno == errno.EINVAL, e
        else:
            raise AssertionError("expected EINVAL")
    assert buf_big[0] == b"\\x00" * (1 << 16)
    for bad in (lambda: os.readv(9999, []), lambda: os.writev(9999, []), lambda: os.preadv(9999, [], 0), lambda: os.pwritev(9999, [], 0)):
        try:
            bad()
        except OSError as e:
            assert e.errno == errno.EBADF, e
        else:
            raise AssertionError("expected EBADF")
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('msync rejects unaligned offsets with EINVAL', async () => {
    const out = await py(
      t,
      `
import errno, mmap

mm = mmap.mmap(-1, mmap.PAGESIZE * 2)
try:
    mm.write(b"python")
    assert mm.flush() is None
    assert mm.flush(mmap.PAGESIZE, 16) is None
    try:
        mm.flush(1, 6)
    except OSError as e:
        assert e.errno == errno.EINVAL, e
    else:
        raise AssertionError("expected EINVAL")
finally:
    mm.close()
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('xattr syscalls validate paths and file descriptors before reporting empty/unsupported', async () => {
    const out = await py(
      t,
      `
import errno, os, tempfile

missing = "/tmp/no-such-xattr-target-xyz"
for fn in (
    lambda: os.listxattr(missing),
    lambda: os.listxattr(missing, follow_symlinks=False),
    lambda: os.getxattr(missing, "user.a"),
    lambda: os.setxattr(missing, "user.a", b"1"),
    lambda: os.removexattr(missing, "user.a"),
    lambda: os.removexattr(missing, "user.a", follow_symlinks=False),
):
    try:
        fn()
    except OSError as e:
        assert e.errno == errno.ENOENT and e.filename == missing, (e.errno, e.filename)
    else:
        raise AssertionError("expected ENOENT")

for fn in (
    lambda: os.listxattr(9999),
    lambda: os.getxattr(9999, "user.a"),
    lambda: os.setxattr(9999, "user.a", b"1"),
    lambda: os.removexattr(9999, "user.a"),
):
    try:
        fn()
    except OSError as e:
        assert e.errno == errno.EBADF, e
    else:
        raise AssertionError("expected EBADF")

with tempfile.NamedTemporaryFile() as f:
    assert os.listxattr(f.name) == []
    assert os.listxattr(f.fileno()) == []
    for fn, want in (
        (lambda: os.getxattr(f.name, "user.a"), errno.ENODATA),
        (lambda: os.setxattr(f.name, "user.a", b"1"), errno.EOPNOTSUPP),
        (lambda: os.removexattr(f.name, "user.a"), errno.ENODATA),
        (lambda: os.removexattr(f.fileno(), "user.a"), errno.ENODATA),
        (lambda: os.removexattr(f.name, "user.a", follow_symlinks=False), errno.ENODATA),
    ):
        try:
            fn()
        except OSError as e:
            assert e.errno == want, (e.errno, want)
        else:
            raise AssertionError(f"expected {want}")
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('sched_getaffinity and sched_setaffinity return ESRCH for negative pid', async () => {
    const out = await py(
      t,
      `
import errno, os

mask = os.sched_getaffinity(0)
assert len(mask) >= 1
for fn in (lambda: os.sched_getaffinity(-1), lambda: os.sched_setaffinity(-1, mask)):
    try:
        fn()
    except OSError as e:
        assert e.errno == errno.ESRCH, e
    else:
        raise AssertionError("expected ESRCH")
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('lseek supports SEEK_DATA and SEEK_HOLE with ENXIO past EOF or negative offset', async () => {
    const out = await py(
      t,
      `
import errno, os, tempfile

with tempfile.TemporaryFile() as f:
    fd = f.fileno()
    for whence in (os.SEEK_DATA, os.SEEK_HOLE):
        try:
            os.lseek(fd, 0, whence)
        except OSError as e:
            assert e.errno == errno.ENXIO, e
        else:
            raise AssertionError("expected ENXIO on empty file")
    f.write(b"hello")
    f.flush()
    for i in range(5):
        assert os.lseek(fd, i, os.SEEK_DATA) == i
        assert os.lseek(fd, i, os.SEEK_HOLE) == 5
    for off in (-1, 5, 10):
        for whence in (os.SEEK_DATA, os.SEEK_HOLE):
            try:
                os.lseek(fd, off, whence)
            except OSError as e:
                assert e.errno == errno.ENXIO, e
            else:
                raise AssertionError(f"expected ENXIO for off={off} whence={whence}")
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('splice moves bytes between pipes and files with Linux error semantics', async () => {
    const out = await py(
      t,
      `
import errno, os, tempfile

with tempfile.TemporaryFile() as f1, tempfile.TemporaryFile() as f2:
    f1.write(b"0123456789")
    f1.flush()
    f1.seek(0)
    r, w = os.pipe()
    r2, w2 = os.pipe()
    try:
        # file -> pipe (advances file position)
        assert os.splice(f1.fileno(), w, 4) == 4
        assert os.lseek(f1.fileno(), 0, os.SEEK_CUR) == 4
        assert os.read(r, 10) == b"0123"

        # file -> pipe with explicit offset_src (leaves file position alone)
        assert os.splice(f1.fileno(), w, 5, offset_src=3) == 5
        assert os.lseek(f1.fileno(), 0, os.SEEK_CUR) == 4
        # pipe -> pipe
        assert os.splice(r, w2, 5) == 5
        assert os.read(r2, 10) == b"34567"

        # pipe -> file with offset_dst
        os.write(w, b"abcdef")
        assert os.splice(r, f2.fileno(), 4, offset_dst=2) == 4
        f2.seek(0)
        assert f2.read() == b"\\x00\\x00abcd"
        assert os.read(r, 10) == b"ef"

        # SPLICE_F_NONBLOCK on empty pipe -> EAGAIN
        try:
            os.splice(r, f2.fileno(), 4, flags=os.SPLICE_F_NONBLOCK)
        except OSError as e:
            assert e.errno == errno.EAGAIN, e
        else:
            raise AssertionError("expected EAGAIN")

        # Error checks
        for fn, want in (
            (lambda: os.splice(f1.fileno(), f2.fileno(), 4), errno.EINVAL),
            (lambda: os.splice(r, w, 4), errno.EINVAL),
            (lambda: os.splice(r, f2.fileno(), 4, offset_src=0), errno.ESPIPE),
            (lambda: os.splice(f1.fileno(), w, 4, offset_dst=0), errno.ESPIPE),
            (lambda: os.splice(f1.fileno(), w, 4, offset_src=-1), errno.EINVAL),
            (lambda: os.splice(9999, w, 4), errno.EBADF),
        ):
            try:
                fn()
            except OSError as e:
                assert e.errno == want, (e.errno, want)
            else:
                raise AssertionError(f"expected {want}")
        assert os.splice(f1.fileno(), w, 0) == 0
    finally:
        for fd in (r, w, r2, w2):
            os.close(fd)
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  // --- pidfd, preadv2 (begin) ---
  // Without them in the interpreter (a program package from before pidfd_open and preadv2) Python says so and this passes.
  it('pidfds: os.pidfd_open, poll, waitid(P_PIDFD), signal.pidfd_send_signal, and asyncio waits for a subprocess with one', async () => {
    const out = await py(
      t,
      `
import asyncio, errno, os, select, signal, sys

try:
    os.close(os.pidfd_open(os.getpid()))
except OSError as e:
    assert e.errno == errno.ENOSYS
    print("no pidfd")
    raise SystemExit
for pid, flags, want in [(0, 0, errno.EINVAL), (-1, 0, errno.EINVAL), (999999, 0, errno.ESRCH), (os.getpid(), 1, errno.EINVAL)]:
    try:
        os.pidfd_open(pid, flags)
    except OSError as e:
        assert e.errno == want, (pid, flags, e.errno)
    else:
        raise AssertionError((pid, flags))

fd = os.pidfd_open(os.getpid())
assert not os.get_inheritable(fd)
try:
    os.waitid(os.P_PIDFD, fd, os.WEXITED | os.WNOHANG)
except ChildProcessError:
    pass
else:
    raise AssertionError("own process is no child")
signal.pidfd_send_signal(fd, 0)
os.close(fd)

child = os.fork()
if child == 0:
    signal.pause()
    os._exit(0)
fd = os.pidfd_open(child)
p = select.poll()
p.register(fd, select.POLLIN)
assert p.poll(0) == []
signal.pidfd_send_signal(fd, signal.SIGTERM)
assert p.poll(5000) == [(fd, select.POLLIN)]
info = os.waitid(os.P_PIDFD, fd, os.WEXITED)
assert (info.si_pid, info.si_code, info.si_status) == (child, os.CLD_KILLED, signal.SIGTERM), info
try:
    signal.pidfd_send_signal(fd, 0)
except ProcessLookupError:
    pass
else:
    raise AssertionError("the child was waited for")
os.close(fd)

async def main():
    loop = asyncio.get_running_loop()
    assert type(loop._watcher).__name__ == "_PidfdChildWatcher", type(loop._watcher)
    proc = await asyncio.create_subprocess_exec(sys.executable, "-c", "print(41 + 1)", stdout=asyncio.subprocess.PIPE)
    out, _ = await proc.communicate()
    return out, proc.returncode

assert asyncio.run(main()) == (b"42\\n", 0)
print("ok")
`,
      120000,
    );
    assert.match(out, /^(ok|no pidfd)\n$/);
  });

  it('preadv and pwritev take the RWF_* flags and an offset of -1 (preadv2, pwritev2)', async () => {
    const out = await py(
      t,
      `
import errno, os, tempfile

if not hasattr(os, "RWF_SYNC"):
    print("no preadv2")
    raise SystemExit

def err(f, *a):
    try:
        f(*a)
    except OSError as e:
        return e.errno
    return None

with tempfile.TemporaryFile() as f:
    fd = f.fileno()
    os.write(fd, b"0123456789")
    os.lseek(fd, 2, os.SEEK_SET)
    b = bytearray(4)
    assert os.preadv(fd, [b], -1) == 4 and b == b"2345" and os.lseek(fd, 0, os.SEEK_CUR) == 6
    assert os.preadv(fd, [b], 0, os.RWF_HIPRI) == 4 and b == b"0123" and os.lseek(fd, 0, os.SEEK_CUR) == 6
    assert os.pwritev(fd, [b"ab", b"cd"], -1, os.RWF_DSYNC | os.RWF_SYNC) == 4 and os.lseek(fd, 0, os.SEEK_CUR) == 10
    assert os.pread(fd, 10, 0) == b"012345abcd"
    assert os.pwritev(fd, [b"XY"], 0, os.RWF_APPEND) == 2 and os.pread(fd, 20, 0) == b"012345abcdXY"
    assert err(os.preadv, fd, [b], 0, os.RWF_NOWAIT) == errno.EOPNOTSUPP
    assert err(os.preadv, fd, [b], 0, 0x200) == errno.EOPNOTSUPP
    assert err(os.pwritev, fd, [b"x"], -2) == errno.EINVAL
r, w = os.pipe()
os.write(w, b"abcdef")
b = bytearray(4)
assert os.preadv(r, [b], -1) == 4
assert err(os.preadv, r, [b], 0) == errno.ESPIPE
assert os.preadv(r, [b], -1, os.RWF_NOWAIT) == 2
assert err(os.preadv, r, [b], -1, os.RWF_NOWAIT) == errno.EAGAIN
print("ok")
`,
    );
    assert.match(out, /^(ok|no preadv2)\n$/);
  });
  it('pwritev2 appends and does not append on files of external storage (a host directory, a directory handle) as Linux does', async () => {
    const script = `
import os
if not hasattr(os, 'RWF_SYNC'):
    print('no preadv2')
    raise SystemExit
def show(label, fd, r):
    print(label, r, os.lseek(fd, 0, os.SEEK_CUR), os.pread(fd, 100, 0).decode())
path = "MOUNT/f"
open(path, "w").write("0123456789")
fd = os.open(path, os.O_RDWR)
os.lseek(fd, 2, os.SEEK_SET)
show("at 3", fd, os.pwritev(fd, [b"ab"], 3))
show("at 3 APPEND", fd, os.pwritev(fd, [b"CD"], 3, 16))
show("at -1 APPEND", fd, os.pwritev(fd, [b"E", b"F"], -1, 16))
show("at -1", fd, os.pwritev(fd, [b"gh"], -1))
os.close(fd)
fd = os.open(path, os.O_RDWR | os.O_APPEND)
os.lseek(fd, 2, os.SEEK_SET)
show("O_APPEND at 3", fd, os.pwritev(fd, [b"IJ"], 3))
show("O_APPEND at 3 NOAPPEND", fd, os.pwritev(fd, [b"kl"], 3, 32))
show("O_APPEND at -1 NOAPPEND", fd, os.pwritev(fd, [b"mn"], -1, 32))
show("O_APPEND at -1", fd, os.pwritev(fd, [b"OP"], -1))
os.close(fd)
print(open(path).read())
`;
    const expected = [
      'at 3 2 2 012ab56789',
      'at 3 APPEND 2 2 012ab56789CD',
      'at -1 APPEND 2 14 012ab56789CDEF',
      'at -1 2 16 012ab56789CDEFgh',
      'O_APPEND at 3 2 2 012ab56789CDEFghIJ',
      'O_APPEND at 3 NOAPPEND 2 2 012kl56789CDEFghIJ',
      'O_APPEND at -1 NOAPPEND 2 4 01mnl56789CDEFghIJ',
      'O_APPEND at -1 2 20 01mnl56789CDEFghIJOP',
      '01mnl56789CDEFghIJOP',
      '',
    ].join('\n');
    const dir = mkdtempSync(join(tmpdir(), 'h5box-rwf-'));
    try {
      for (const [at, spec] of [
        ['/mnt/rwf-host', { type: 'host', directory: dir }],
        ['/mnt/rwf-handle', { type: 'directory', handle: fakeDirHandle(dir) }],
      ] as const) {
        await mount(t.kernel, at, spec);
        try {
          const out = await py(t, script.replace('MOUNT', at));
          if (out === 'no preadv2\n') return;
          assert.equal(out, expected, at);
          assert.equal(readFileSync(join(dir, 'f'), 'utf8'), '01mnl56789CDEFghIJOP', at);
        } finally {
          await unmount(t.kernel, at);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // --- pidfd, preadv2 (end) ---

  it('splice leaves an input pipe as it was when the call is interrupted or refused', async () => {
    // Expectations from Linux 6.18 (the same snippet run natively on tmpfs).
    const out = await py(
      t,
      `
import errno, os, resource, signal, tempfile

def code(fn):
    try:
        return fn()
    except OSError as e:
        return errno.errorcode[e.errno]

def drain(fd):
    os.set_blocking(fd, False)
    try:
        return os.read(fd, 1 << 20)
    except BlockingIOError:
        return b""
    finally:
        os.set_blocking(fd, True)

class Alarm(Exception):
    pass

def on_alarm(*_):
    raise Alarm()

signal.signal(signal.SIGALRM, on_alarm)
signal.signal(signal.SIGPIPE, signal.SIG_IGN)
signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
r, w = os.pipe()
r2, w2 = os.pipe()
assert code(lambda: os.splice(9998, 9999, 0)) == 0
assert code(lambda: os.splice(r, w2, 1, flags=0x100)) == "EINVAL"

# Output pipe full: a blocked splice that a signal interrupts takes nothing.
os.set_blocking(w2, False)
try:
    while True:
        os.write(w2, b"x" * 4096)
except BlockingIOError:
    pass
os.set_blocking(w2, True)
os.write(w, b"keep")
signal.setitimer(signal.ITIMER_REAL, 0.2)
try:
    os.splice(r, w2, 10)
except Alarm:
    pass
else:
    raise AssertionError("expected the alarm")
assert drain(r) == b"keep"

# No reader on the output pipe: EPIPE, and the input keeps its bytes.
os.close(r2)
os.write(w, b"left")
assert code(lambda: os.splice(r, w2, 10)) == "EPIPE"
assert drain(r) == b"left"

# RLIMIT_FSIZE: only what fits is taken; the next call is EFBIG.
with tempfile.TemporaryFile() as f:
    os.write(w, b"y" * 10000)
    resource.setrlimit(resource.RLIMIT_FSIZE, (4096, resource.RLIM_INFINITY))
    assert code(lambda: os.splice(r, f.fileno(), 10000)) == 4096
    assert code(lambda: os.splice(r, f.fileno(), 10000)) == "EFBIG"
    resource.setrlimit(resource.RLIMIT_FSIZE, (resource.RLIM_INFINITY, resource.RLIM_INFINITY))
    assert len(drain(r)) == 5904
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(problems(t), []);
  });
});
