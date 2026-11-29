// Files a thread reads without the kernel (src/kernel/lease.ts, src/runtime/wali/lease.ts): when the kernel gives a
// lease and when it takes the file back, with the thread's side played by writing its lease word; and the thread's
// side against a kernel played by a function. Programs that read files this way run in tests/integration/lease.test.ts.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { Channel, LEASE_CLOSED, LEASE_INLINE_BYTES, LEASE_NONE, LEASE_SLOTS, SyscallServer } from '../../src/shared/channel.ts';
import type { KValue } from '../../src/shared/codec.ts';
import { E } from '../../src/shared/errno.ts';
import { K, packStat } from '../../src/shared/kcalls.ts';
import type { File } from '../../src/kernel/fs/file.ts';
import { MemFile, MemFs, type FsHost } from '../../src/kernel/fs/memfs.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { InotifyGroup } from '../../src/kernel/inotify.ts';
import { grantLease, reapClosed, revokeLeases, type Lease } from '../../src/kernel/lease.ts';
import { Process, Task, rootCred } from '../../src/kernel/task.ts';
import { Mem } from '../../src/runtime/mem.ts';
import { createFileLeases, type LeaseSys } from '../../src/runtime/wali/lease.ts';

const host: FsHost = {
  openDevice: () => {
    throw new Error('no devices in this test');
  },
  openFifo: () => {
    throw new Error('no fifos in this test');
  },
};

const text = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A filesystem with /dir/a ("0123456789") and /dir/b, and a process of one thread with a channel. */
async function setup() {
  const vfs = new Vfs(new MemFs(host));
  const ctx = vfs.rootContext();
  const cred = rootCred();
  const proc = new Process(100, ctx, cred);
  const task = new Task(100, proc);
  task.server = new SyscallServer(new Channel());
  proc.threads.set(task.tid, task);
  const words = task.server.channel.leases;
  const put = async (path: string, content: string): Promise<void> => {
    const f = await vfs.open(ctx, cred, vfs.root, path, A.O_WRONLY | A.O_CREAT | A.O_TRUNC, 0o644, null);
    f.ref();
    await f.write(null, text(content));
    f.unref();
  };
  /** open() by the thread, as K.openat does it for one that reads files itself. */
  const open = async (path: string, flags = A.O_RDONLY, by = task): Promise<{ fd: number; file: File; lease: Lease | null }> => {
    const file = await vfs.open(ctx, cred, vfs.root, path, flags, 0, by);
    const fd = proc.fds.alloc(file);
    return { fd, file, lease: grantLease(by, fd, file) };
  };
  const inode = (path: string): MemFile => vfs.resolveInode(ctx, vfs.root, path, true, null) as MemFile;
  vfs.mkdir(ctx, cred, vfs.root, '/dir', 0o755, null);
  await put('/dir/a', '0123456789');
  await put('/dir/b', 'bbbb');
  return { vfs, ctx, cred, proc, task, words, put, open, inode };
}

describe('file leases: the kernel', () => {
  it('gives one for a regular file opened to read, alone', async () => {
    const { vfs, ctx, cred, proc, task, words, open, inode } = await setup();
    const a = await open('/dir/a');
    assert.ok(a.lease);
    assert.equal(a.file.lease, a.lease);
    assert.equal(words[a.lease.slot], 1, 'the offset, 0, plus one');
    assert.deepEqual(proc.leases, [a.lease]);
    assert.deepEqual(inode('/dir/a').leases, [a.lease]);
    assert.equal(task.leases[a.lease.slot], a.lease);

    assert.equal((await open('/dir/a', A.O_RDWR)).lease, null, 'opened to write');
    assert.equal((await open('/dir/a', A.O_WRONLY)).lease, null);
    assert.equal((await open('/dir/a', A.O_PATH)).lease, null);
    assert.equal((await open('/dir', A.O_RDONLY | A.O_DIRECTORY)).lease, null, 'a directory');
    // A second reference to the open file: its offset is shared.
    const shared = await vfs.open(ctx, cred, vfs.root, '/dir/b', A.O_RDONLY, 0, task);
    const fd = proc.fds.alloc(shared);
    proc.fds.alloc(shared);
    assert.equal(grantLease(task, fd, shared), null);
    // Not twice.
    assert.equal(grantLease(task, a.fd, a.file), null);
    assert.equal(a.file.lease, a.lease);
  });

  it('gives none for a file that is watched, or whose directory is', async () => {
    const { open, inode } = await setup();
    const group = new InotifyGroup();
    const wd = group.addWatch(inode('/dir/a'), A.IN_ACCESS);
    assert.equal((await open('/dir/a')).lease, null);
    assert.ok((await open('/dir/b')).lease);
    group.removeWatch(wd);
    assert.ok((await open('/dir/a')).lease);
    group.addWatch(inode('/dir'), A.IN_OPEN);
    assert.equal((await open('/dir/a')).lease, null);
  });

  it('has as many as the channel has lease words, and gives a word out again', async () => {
    const { proc, words, open } = await setup();
    const all = [];
    for (let i = 0; i < LEASE_SLOTS; i++) all.push(await open('/dir/a'));
    assert.ok(all.every((o) => o.lease));
    assert.deepEqual(all.map((o) => o.lease!.slot), [...Array(LEASE_SLOTS).keys()]);
    assert.equal((await open('/dir/a')).lease, null);
    proc.fds.close(all[7].fd);
    assert.equal(words[7], LEASE_NONE);
    const again = await open('/dir/b');
    assert.equal(again.lease!.slot, 7);
    assert.equal(again.fd, all[7].fd);
  });

  it('takes the file back, offset and all, when the descriptor is used through it', async () => {
    const { proc, words, open, inode } = await setup();
    const a = await open('/dir/a');
    const slot = a.lease!.slot;
    // The thread read 5 bytes.
    Atomics.store(words, slot, 5 + 1);
    assert.equal(a.file.pos, 0);
    // A call that leaves the file to the thread.
    assert.equal(proc.fds.held(a.fd).file, a.file);
    assert.equal(a.file.lease, a.lease);
    // One that does not.
    assert.equal(proc.fds.get(a.fd), a.file);
    assert.equal(a.file.lease, null);
    assert.equal(a.file.pos, 5);
    assert.equal(words[slot], LEASE_NONE);
    assert.deepEqual(proc.leases, []);
    assert.equal(inode('/dir/a').leases, null);
    assert.deepEqual(new TextDecoder().decode(a.file.read(null, 3) as Uint8Array), '567');

    // Listing the descriptors, and a fork's copy of them.
    const b = await open('/dir/b');
    Atomics.store(words, b.lease!.slot, 2 + 1);
    assert.equal([...proc.fds.entries()].length, 2);
    assert.equal(b.file.lease, null);
    assert.equal(b.file.pos, 2);
    const c = await open('/dir/a');
    Atomics.store(words, c.lease!.slot, 9 + 1);
    const child = proc.fds.clone();
    assert.equal(c.file.lease, null);
    assert.equal(child.get(c.fd), c.file);
    assert.equal(c.file.pos, 9);
    assert.equal(c.file.refs, 2);
  });

  it('closes a descriptor its thread closed by the time anyone looks', async () => {
    const { proc, words, open, inode } = await setup();
    const file = inode('/dir/a');
    const closeHere = (o: { lease: Lease | null }): void => void Atomics.store(words, o.lease!.slot, LEASE_CLOSED);

    let a = await open('/dir/a');
    assert.equal(file.opens, 1);
    closeHere(a);
    assert.equal(a.lease!.closed, true);
    assert.equal(proc.fds.has(a.fd), false);
    assert.equal(file.opens, 0, 'the open file is released');
    assert.equal(a.file.lease, null);
    assert.equal(words[a.lease!.slot], LEASE_NONE);
    assert.throws(() => proc.fds.get(a.fd), /EBADF/);
    assert.throws(() => proc.fds.close(a.fd), /EBADF/);

    // The lowest free number is that one, for whoever asks next, though nothing reaped it.
    a = await open('/dir/a');
    const b = await open('/dir/b');
    assert.deepEqual([a.fd, b.fd], [0, 1]);
    closeHere(a);
    const c = await open('/dir/b');
    assert.equal(c.fd, 0);
    assert.equal(file.opens, 0);
    assert.ok(b.lease && b.file.lease === b.lease, 'the one beside it is left alone');

    // A call that leaves leases alone still finds it closed; a fork does not copy it; a list does not show it.
    closeHere(c);
    assert.throws(() => proc.fds.held(c.fd), /EBADF/);
    const d = await open('/dir/a');
    closeHere(d);
    assert.deepEqual([...proc.fds.clone().entries()].map(([fd]) => fd), [b.fd]);
    const e = await open('/dir/a');
    closeHere(e);
    assert.deepEqual([...proc.fds.entries()].map(([fd]) => fd), [b.fd]);

    // Before each call of the process: all of them at once.
    const many = [await open('/dir/a'), await open('/dir/a'), await open('/dir/b')];
    closeHere(many[0]);
    closeHere(many[2]);
    assert.equal(file.opens, 2);
    reapClosed(proc);
    assert.equal(file.opens, 1);
    assert.deepEqual(proc.leases, [many[1].lease]);
    assert.equal(proc.fds.leased(many[0].fd), null);
    assert.equal(proc.fds.leased(many[1].fd), many[1].file);

    // dup2 over it, and exit.
    closeHere(many[1]);
    const other = await open('/dir/b', A.O_WRONLY);
    proc.fds.install(many[1].fd, other.file);
    assert.equal(file.opens, 0);
    assert.equal(proc.fds.get(many[1].fd), other.file);
    const last = await open('/dir/a');
    assert.ok(last.lease);
    proc.fds.closeAll();
    assert.equal(file.opens, 0);
    assert.deepEqual(proc.leases, []);
  });

  it('takes the file back before its contents or what stat says of it change', async () => {
    const { vfs, ctx, cred, proc, words, put, open, inode } = await setup();
    const leased = async (): Promise<{ fd: number; file: File; lease: Lease | null }> => {
      const o = await open('/dir/a');
      assert.ok(o.lease, 'a lease to break');
      Atomics.store(words, o.lease.slot, 3 + 1);
      return o;
    };
    const broken = (o: { fd: number; file: File }, what: string): void => {
      assert.equal(o.file.lease, null, what);
      assert.equal(o.file.pos, 3, what);
      proc.fds.close(o.fd);
    };
    const a = inode('/dir/a');

    let o = await leased();
    const w = await open('/dir/a', A.O_WRONLY);
    await w.file.pwrite(text('X'), 1);
    broken(o, 'a write');
    o = await leased();
    w.file.truncate(20);
    broken(o, 'a longer file');
    o = await leased();
    a.setContents(text('0123456789'));
    broken(o, 'the kernel replacing the contents');
    o = await leased();
    vfs.chmod(a, cred, 0o600, null);
    broken(o, 'chmod');
    o = await leased();
    vfs.chown(a, cred, 5, 5, null);
    broken(o, 'chown');
    o = await leased();
    vfs.utimes(a, cred, 1000, 2000, 0, 0, null);
    broken(o, 'utimensat');
    o = await leased();
    vfs.link(ctx, cred, vfs.root, '/dir/a', vfs.root, '/dir/a2', false, null);
    broken(o, 'another name');
    o = await leased();
    vfs.unlink(ctx, cred, vfs.root, '/dir/a2', null);
    broken(o, 'a name less');
    o = await leased();
    vfs.rename(ctx, cred, vfs.root, '/dir/a', vfs.root, '/dir/moved', 0, null);
    broken(o, 'renamed');
    vfs.rename(ctx, cred, vfs.root, '/dir/moved', vfs.root, '/dir/a', 0, null);
    o = await leased();
    await put('/dir/new', 'new');
    vfs.rename(ctx, cred, vfs.root, '/dir/new', vfs.root, '/dir/a', 0, null);
    broken(o, 'another file renamed over it');
    assert.equal(a.nlink, 0);
    proc.fds.close(w.fd);

    // What happens to other files, and to the directory, leaves a reader alone.
    o = await leased();
    await put('/dir/b', 'changed');
    await put('/dir/created', 'x');
    vfs.unlink(ctx, cred, vfs.root, '/dir/created', null);
    vfs.chmod(inode('/dir'), cred, 0o700, null);
    assert.ok(o.file.lease, 'changes around the file');
    // And another reader of the same file.
    const second = await open('/dir/a');
    assert.ok(second.lease && o.file.lease);
    assert.equal(inode('/dir/a').leases!.length, 2);
    inode('/dir/a').setContents(text('z'));
    assert.equal(o.file.lease, null);
    assert.equal(second.file.lease, null);
  });

  it('takes it back when someone starts to watch the file or its directory, a closed one first', async () => {
    const { proc, words, open, inode } = await setup();
    const group = new InotifyGroup();
    const a = await open('/dir/a');
    const b = await open('/dir/b');
    const closedA = await open('/dir/a');
    Atomics.store(words, closedA.lease!.slot, LEASE_CLOSED);
    group.addWatch(inode('/dir/a'), A.IN_ALL_EVENTS);
    assert.equal(a.file.lease, null);
    assert.ok(b.file.lease, 'another file');
    assert.equal(proc.fds.leased(closedA.fd), null);
    assert.equal(group.pending, 0, 'the close came before the watch');

    const closedB = await open('/dir/b');
    Atomics.store(words, closedB.lease!.slot, LEASE_CLOSED);
    group.addWatch(inode('/dir'), A.IN_ALL_EVENTS);
    assert.equal(b.file.lease, null);
    assert.equal(proc.fds.leased(closedB.fd), null);
    assert.equal(group.pending, 0);
    // From here on the kernel serves the reads, and tells.
    b.file.read(null, 1);
    assert.equal(group.pending, 1);
  });

  it('takes back what a thread holds when the thread ends', async () => {
    const { proc, task, words, open } = await setup();
    const other = new Task(101, proc);
    other.server = new SyscallServer(new Channel());
    proc.threads.set(other.tid, other);
    const mine = await open('/dir/a');
    const theirs = await open('/dir/b', A.O_RDONLY, other);
    const theirWords = other.server.channel.leases;
    assert.equal(theirs.lease!.slot, 0);
    assert.equal(mine.lease!.slot, 0);
    Atomics.store(theirWords, 0, 2 + 1);
    revokeLeases(other);
    assert.equal(theirs.file.lease, null);
    assert.equal(theirs.file.pos, 2);
    assert.equal(mine.file.lease, mine.lease);
    assert.deepEqual(proc.leases, [mine.lease]);
    assert.equal(words[0], 1);
    revokeLeases(task);
    assert.deepEqual(proc.leases, []);
  });
});

// --- the thread's side -------------------------------------------------------------------------------------------

/**
 * A thread's leases against a kernel that is `call`: files are `Uint8Array`s by descriptor, the lease words a
 * plain array, the process's memory 64 KiB pages of its own. Bytes the kernel answers with lie in one buffer
 * that every call overwrites, as the channel's do, after the hook the thread's side set for that (beforeCall).
 */
function thread(files: Record<number, Uint8Array>) {
  const words = new Int32Array(new SharedArrayBuffer(LEASE_SLOTS * 4));
  const mem = new Mem(new WebAssembly.Memory({ initial: 32, maximum: 32, shared: true }));
  const channel = new Uint8Array(1 << 20);
  const calls: KValue[][] = [];
  const slots = new Map<number, number>();
  /** Called at each K.lease_pread: before the kernel looks at the lease, and once it has its answer. */
  const hooks: { pread: (() => void) | null; answered: (() => void) | null } = { pread: null, answered: null };
  const call = (nr: number, ...args: KValue[]): KValue => {
    calls.push([nr, ...args]);
    sys.beforeCall?.();
    channel.fill(0xee);
    if (nr === K.lease_sync) return 0;
    assert.equal(nr, K.lease_pread);
    hooks.pread?.();
    const [fd, len, pos] = args as number[];
    if (words[slots.get(fd)!] <= 0) return -E.STALE;
    const bytes = files[fd].subarray(pos, pos + len);
    channel.set(bytes);
    hooks.answered?.();
    return channel.subarray(0, bytes.byteLength);
  };
  const sys: LeaseSys = { leases: words, call, beforeCall: null };
  const leases = createFileLeases(sys, mem);
  /** An open by the thread that the kernel answers with a lease. */
  const open = (fd: number, slot: number): void => {
    const size = files[fd].byteLength;
    slots.set(fd, slot);
    sys.beforeCall?.();
    channel.fill(0xee);
    words[slot] = 1;
    const stat = packStat({ dev: 1, ino: fd, mode: A.S_IFREG | 0o644, nlink: 1, uid: 0, gid: 0, rdev: 0, size, blksize: 4096, blocks: 8, atime: 1, mtime: 2, ctime: 3 });
    const first = size <= LEASE_INLINE_BYTES ? files[fd] : new Uint8Array(0);
    channel.set(first);
    assert.equal(leases.opened([fd, slot, stat, channel.subarray(0, first.byteLength)]), fd);
  };
  /** Any other call of the thread's: it writes over the channel. */
  const other = (): void => {
    sys.beforeCall?.();
    channel.fill(0xee);
  };
  /** The bytes a call put at `at`. */
  const at = (ptr: number, len: number): Uint8Array => mem.u8.slice(ptr, ptr + len);
  return { words, mem, calls, leases, open, other, at, hooks };
}

const pattern = (n: number, seed = 0): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 9) * 13 + seed) % 251);

describe('file leases: the thread', () => {
  it('reads a file to its end from what came with the lease, moving the offset in its word', () => {
    const file = pattern(1000);
    const t = thread({ 3: file });
    t.open(3, 0);
    assert.equal(t.leases.read(3, 100, 0), 0);
    assert.equal(t.leases.read(3, 100, 300), 300);
    assert.deepEqual(t.at(100, 300), file.subarray(0, 300));
    assert.equal(t.words[0], 301);
    assert.equal(t.leases.read(3, 5000, 2000), 700);
    assert.deepEqual(t.at(5000, 700), file.subarray(300));
    assert.equal(t.leases.read(3, 5000, 2000), 0);
    assert.equal(t.words[0], 1001);
    assert.deepEqual(t.leases.fstat(3)!.slice(7, 8), [1000]);
    assert.equal(t.calls.length, 0, 'nothing asked of the kernel');
    // Descriptors it holds no lease for are the kernel's.
    assert.equal(t.leases.read(4, 0, 1), null);
    assert.equal(t.leases.fstat(4), null);
    assert.equal(t.leases.close(4), null);
  });

  it('reads bytes where the kernel left them, and keeps what is still to be read when another call comes', () => {
    const file = pattern(16_000);
    const t = thread({ 3: file, 4: pattern(500, 9), 5: pattern(40_000, 5) });
    t.open(3, 0);
    assert.equal(t.leases.read(3, 0, 1000), 1000);
    // The thread asks the kernel something else: the bytes it has not read yet survive that.
    t.other();
    assert.equal(t.leases.read(3, 0, 5000), 5000);
    assert.deepEqual(t.at(0, 5000), file.subarray(1000, 6000));
    // So do those of a file when another is opened, and when bytes of the other are fetched.
    t.open(4, 1);
    assert.equal(t.leases.read(4, 0, 100), 100);
    assert.deepEqual(t.at(0, 100), pattern(500, 9).subarray(0, 100));
    assert.equal(t.leases.read(3, 0, 5000), 5000);
    assert.deepEqual(t.at(0, 5000), file.subarray(6000, 11_000));
    assert.equal(t.calls.length, 0, 'nothing was fetched twice');
    // What lay before the offset was not kept: the kernel has it.
    assert.equal(t.leases.pread(3, 0, 100, 0), 100);
    assert.deepEqual(t.at(0, 100), file.subarray(0, 100));
    assert.equal(t.calls.length, 1);
    assert.equal(t.leases.read(3, 0, 100), 100);
    assert.deepEqual(t.at(0, 100), file.subarray(11_000, 11_100));
    // A window fetched for a larger file, read on after calls in between.
    t.open(5, 2);
    t.calls.length = 0;
    for (let pos = 0; pos < 10_000; pos += 1000) {
      assert.equal(t.leases.read(5, 0, 1000), 1000);
      assert.deepEqual(t.at(0, 1000), pattern(40_000, 5).subarray(pos, pos + 1000));
      t.other();
    }
    assert.equal(t.calls.length, 1, 'one window for the ten reads');
  });

  it('fetches what it has not got a window ahead of small reads, and large reads straight to the buffer', () => {
    const file = pattern(700 * 1024);
    const t = thread({ 5: file, 6: file });
    t.open(5, 2);
    /** Reads the file from its offset to the end, `size` bytes at a time; the calls that took. */
    const toEnd = (from: number, size: number): number[][] => {
      t.calls.length = 0;
      for (let pos = from; pos < file.byteLength; ) {
        const n = t.leases.read(5, 4096, size)!;
        assert.equal(n, Math.min(size, file.byteLength - pos));
        assert.deepEqual(t.at(4096, n), file.subarray(pos, pos + n));
        pos += n;
      }
      assert.equal(t.words[2], file.byteLength + 1);
      return t.calls.map((c) => {
        assert.equal(c[0], K.lease_pread);
        return [c[3] as number, c[2] as number];
      });
    };
    // Nothing of a file this large came with the lease. Reads of 1000 bytes fetch 16 KiB at a time, each window where the last ended.
    let fetched = toEnd(0, 1000);
    assert.equal(fetched.length, Math.ceil(file.byteLength / 16384));
    let next = 0;
    for (const [pos, len] of fetched) {
      assert.equal(pos, next);
      assert.equal(len, Math.min(16384, file.byteLength - pos));
      next = pos + len;
    }
    // Larger reads look further ahead, up to 32 KiB.
    for (const size of [4096, 30_000]) {
      assert.equal(t.leases.lseek(5, 0, A.SEEK_SET), 0);
      assert.deepEqual(toEnd(0, size).slice(0, 3), [
        [0, 32 * 1024],
        [32 * 1024, 32 * 1024],
        [64 * 1024, 32 * 1024],
      ]);
    }
    // From 32 KiB on, a read is fetched for itself alone (what of it is at hand comes from there); so is one that reaches the end of the file.
    assert.equal(t.leases.lseek(5, 0, A.SEEK_SET), 0);
    fetched = toEnd(0, 40_000);
    assert.deepEqual(fetched.slice(0, 3), [
      [0, 40_000],
      [40_000, 40_000],
      [80_000, 40_000],
    ]);
    assert.equal(fetched.length, Math.ceil(file.byteLength / 40_000), 'a call for each read');
    t.open(6, 3);
    t.calls.length = 0;
    assert.equal(t.leases.lseek(6, -100, A.SEEK_END), file.byteLength - 100);
    assert.equal(t.leases.read(6, 0, 100), 100);
    assert.deepEqual(t.at(0, 100), file.subarray(file.byteLength - 100));
    assert.deepEqual(t.calls, [[K.lease_pread, 6, 100, file.byteLength - 100]]);
    t.calls.length = 0;
    assert.equal(t.leases.lseek(5, 10, A.SEEK_SET), 10);
    assert.equal(t.leases.read(5, 65536, 600 * 1024), 600 * 1024);
    assert.deepEqual(t.at(65536, 600 * 1024), file.subarray(10, 10 + 600 * 1024));
    assert.equal(t.calls.length, 1, 'one call for the whole of it');
    // pread leaves the offset.
    assert.equal(t.leases.pread(5, 65536, 5000, 699 * 1024), 1024);
    assert.deepEqual(t.at(65536, 1024), file.subarray(699 * 1024));
    assert.equal(t.leases.pread(5, 65536, 10, file.byteLength), 0);
    assert.equal(t.words[2], 10 + 600 * 1024 + 1);
  });

  it('seeks within what the lease word holds, and leaves the rest to the kernel', () => {
    const t = thread({ 3: pattern(100), 4: pattern(100), 5: pattern(100), 6: pattern(100) });
    t.open(3, 0);
    assert.equal(t.leases.lseek(3, 40, A.SEEK_SET), 40);
    assert.equal(t.leases.lseek(3, -10, A.SEEK_CUR), 30);
    assert.equal(t.leases.lseek(3, -1, A.SEEK_END), 99);
    assert.equal(t.leases.lseek(3, 0x7ffffffe, A.SEEK_SET), 0x7ffffffe);
    assert.equal(t.words[0], 0x7fffffff);
    assert.equal(t.leases.read(3, 0, 10), 0);
    // An offset the word cannot hold, an error, another whence: the kernel answers, and reads from then on.
    assert.equal(t.leases.lseek(3, 1, A.SEEK_CUR), null);
    assert.equal(t.leases.read(3, 0, 10), null);
    t.open(4, 1);
    assert.equal(t.leases.lseek(4, -1, A.SEEK_SET), null);
    assert.equal(t.leases.fstat(4), null);
    t.open(5, 2);
    assert.equal(t.leases.lseek(5, 0, A.SEEK_DATA), null);
    t.open(6, 3);
    assert.equal(t.leases.pread(6, 0, 10, -1), null);
    assert.equal(t.leases.read(6, 0, 10), null);
  });

  it('throws its answer away once the kernel has taken the file back', () => {
    const file = pattern(300 * 1024);
    const t = thread({ 3: file, 4: file, 5: file, 6: file });
    t.open(3, 0);
    assert.equal(t.leases.read(3, 0, 10), 10);
    t.words[0] = LEASE_NONE;
    assert.equal(t.leases.read(3, 0, 10), null);
    assert.equal(t.leases.read(3, 0, 10), null, 'and it is forgotten');
    for (const [fd, slot, ask] of [
      [4, 1, () => t.leases.pread(4, 0, 10, 0)],
      [5, 2, () => t.leases.fstat(5)],
      [6, 3, () => t.leases.lseek(6, 0, A.SEEK_CUR)],
    ] as const) {
      t.open(fd, slot);
      t.words[slot] = LEASE_NONE;
      assert.equal(ask(), null);
    }
    // Taken back while the thread was fetching bytes: with them in hand, or refused.
    t.open(3, 0);
    assert.equal(t.leases.lseek(3, 100 * 1024, A.SEEK_SET), 100 * 1024);
    t.hooks.pread = () => void (t.words[0] = LEASE_NONE);
    assert.equal(t.leases.read(3, 0, 10), null);
    t.hooks.pread = null;
    // Part of a read is in hand (the end of a window), the lease ends before the rest is asked for: the kernel refuses.
    t.open(4, 1);
    assert.equal(t.leases.read(4, 0, 1000), 1000);
    assert.equal(t.leases.lseek(4, 16_384 - 100, A.SEEK_SET), 16_384 - 100);
    t.hooks.pread = () => void (t.words[1] = LEASE_NONE);
    assert.equal(t.leases.read(4, 0, 8 * 1024), null);
    assert.equal(t.calls.at(-1)![0], K.lease_pread);
    t.hooks.pread = null;
    // All of it is in hand, fetched while the lease still held, which ended before the offset moved.
    for (const size of [8 * 1024, 100 * 1024]) {
      t.open(6, 3);
      assert.equal(t.leases.lseek(6, 100 * 1024, A.SEEK_SET), 100 * 1024);
      t.hooks.answered = () => void (t.words[3] = LEASE_NONE);
      assert.equal(t.leases.read(6, 0, size), null, `a read of ${size} bytes`);
      t.hooks.answered = null;
    }
    // Close after it was taken back is the kernel's too.
    t.open(5, 2);
    t.words[2] = LEASE_NONE;
    assert.equal(t.leases.close(5), null);
  });

  it('closes by marking the word, and tells the kernel before it waits', () => {
    const t = thread({ 3: pattern(10), 4: pattern(10) });
    t.leases.flush();
    assert.equal(t.calls.length, 0);
    t.open(3, 0);
    assert.equal(t.leases.read(3, 0, 4), 4);
    assert.equal(t.leases.close(3), 0);
    assert.equal(t.words[0], LEASE_CLOSED);
    assert.equal(t.leases.close(3), null, 'the number is no file of its own any more');
    assert.equal(t.leases.read(3, 0, 4), null);
    t.leases.flush();
    assert.deepEqual(t.calls, [[K.lease_sync]]);
    t.leases.flush();
    assert.equal(t.calls.length, 1);
    // An open is a call: the kernel has seen the close by then.
    t.words[0] = LEASE_NONE;
    t.open(3, 0);
    assert.equal(t.leases.close(3), 0);
    t.words[0] = LEASE_NONE;
    t.open(4, 0);
    t.leases.flush();
    assert.equal(t.calls.length, 1);
  });

  it('forgets a file when its lease word or its number is given out again', () => {
    const a = pattern(100, 1);
    const b = pattern(100, 2);
    const t = thread({ 3: a, 4: b, 5: b });
    t.open(3, 0);
    // The kernel took 3 back; the thread has not looked. The word goes to the next file it opens.
    t.words[0] = LEASE_NONE;
    t.open(4, 0);
    assert.equal(t.leases.read(3, 0, 10), null, 'not read by the other file\'s word');
    assert.equal(t.leases.read(4, 0, 10), 10);
    assert.deepEqual(t.at(0, 10), b.subarray(0, 10));
    // The number goes to a descriptor that comes without a lease.
    assert.equal(t.leases.opened(4), 4);
    assert.equal(t.leases.read(4, 0, 10), null);
    assert.equal(t.leases.opened(-E.NOENT), -E.NOENT);
  });

  it('keeps the bytes of every open file apart', () => {
    const files: Record<number, Uint8Array> = {};
    for (let fd = 3; fd < 3 + 40; fd++) files[fd] = pattern(300 * 1024 + fd, fd);
    const t = thread(files);
    for (let fd = 3; fd < 43; fd++) t.open(fd, fd - 3);
    // Round after round, each file a bit further: each has a window of its own, kept while the others are read.
    for (let round = 0; round < 6; round++) {
      for (let fd = 3; fd < 43; fd++) {
        const from = round * 5000;
        assert.equal(t.leases.read(fd, 0, 5000), 5000);
        assert.deepEqual(t.at(0, 5000), files[fd].subarray(from, from + 5000), `file ${fd}, round ${round}`);
      }
    }
    assert.equal(t.calls.length, 40, 'one window for each file: 30 000 bytes read of 32 KiB');
    for (let fd = 3; fd < 43; fd++) {
      assert.equal(t.leases.pread(fd, 0, 100, 10), 100);
      assert.deepEqual(t.at(0, 100), files[fd].subarray(10, 110));
      assert.equal(t.leases.close(fd), 0);
    }
  });
});
