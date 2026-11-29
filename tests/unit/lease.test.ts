// Files a thread reads without the kernel (src/kernel/lease.ts, src/runtime/wali/lease.ts): when the kernel gives a
// lease and when it takes the file back, with the thread's side played by writing its lease word; and the thread's
// side against a kernel played by a function. Programs that read files this way run in tests/integration/lease.test.ts.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { Channel, LEASE_CLOSED, LEASE_INLINE_BYTES, LEASE_NONE, LEASE_SLOTS, SyscallServer } from '../../src/shared/channel.ts';
import type { KValue } from '../../src/shared/codec.ts';
import { E, KError } from '../../src/shared/errno.ts';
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

// Files, leases and inodes are compared as booleans, and bytes by a helper: a failed assert.equal of two of them
// would print the kernel behind each (gigabytes of it), a failed deepEqual of two files' bytes megabytes.
/** `actual` is the very thing `expected` is. */
const is = (actual: unknown, expected: unknown, what = 'not the same thing'): void => assert.ok(actual === expected, what);
/** The two hold the same bytes. */
const bytesAre = (actual: Uint8Array, expected: Uint8Array, what = 'bytes'): void => {
  if (actual.byteLength === expected.byteLength && Buffer.compare(actual, expected) === 0) return;
  const at = actual.findIndex((b, i) => b !== expected[i]);
  assert.fail(`${what}: ${actual.byteLength} bytes for ${expected.byteLength}, the first that differs at ${at}`);
};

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
    is(a.file.lease, a.lease);
    assert.equal(words[a.lease.slot], 1, 'the offset, 0, plus one');
    assert.equal(proc.leases.length, 1);
    is(proc.leases[0], a.lease);
    assert.equal(inode('/dir/a').leases?.length, 1);
    is(inode('/dir/a').leases![0], a.lease);
    is(task.leases[a.lease.slot], a.lease);

    is((await open('/dir/a', A.O_RDWR)).lease, null, 'opened to write');
    is((await open('/dir/a', A.O_WRONLY)).lease, null, 'opened to write only');
    is((await open('/dir/a', A.O_PATH)).lease, null, 'opened as a path');
    is((await open('/dir', A.O_RDONLY | A.O_DIRECTORY)).lease, null, 'a directory');
    // A second reference to the open file: its offset is shared.
    const shared = await vfs.open(ctx, cred, vfs.root, '/dir/b', A.O_RDONLY, 0, task);
    const fd = proc.fds.alloc(shared);
    proc.fds.alloc(shared);
    is(grantLease(task, fd, shared), null, 'two descriptors of one open file');
    // Not twice.
    is(grantLease(task, a.fd, a.file), null, 'a second lease');
    is(a.file.lease, a.lease);
  });

  it('gives none for a file that is watched, or whose directory is', async () => {
    const { open, inode } = await setup();
    const group = new InotifyGroup();
    const wd = group.addWatch(inode('/dir/a'), A.IN_ACCESS);
    is((await open('/dir/a')).lease, null, 'a watched file');
    assert.ok((await open('/dir/b')).lease);
    group.removeWatch(wd);
    assert.ok((await open('/dir/a')).lease);
    group.addWatch(inode('/dir'), A.IN_OPEN);
    is((await open('/dir/a')).lease, null, 'a file of a watched directory');
  });

  it('has as many as the channel has lease words, and gives a word out again', async () => {
    const { proc, words, open } = await setup();
    const all = [];
    for (let i = 0; i < LEASE_SLOTS; i++) all.push(await open('/dir/a'));
    assert.ok(all.every((o) => o.lease));
    assert.deepEqual(all.map((o) => o.lease!.slot), [...Array(LEASE_SLOTS).keys()]);
    is((await open('/dir/a')).lease, null, 'one more than there are words');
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
    // A call that leaves the file to the thread, and a look at the descriptors.
    is(proc.fds.held(a.fd).file, a.file);
    assert.deepEqual([...proc.fds.entries()].map(([fd]) => fd), [a.fd]);
    is(a.file.lease, a.lease, 'held() and entries() leave the lease');
    assert.equal(words[slot], 6);
    // One that does not.
    is(proc.fds.get(a.fd), a.file);
    is(a.file.lease, null, 'get() takes the file back');
    assert.equal(a.file.pos, 5);
    assert.equal(words[slot], LEASE_NONE);
    assert.equal(proc.leases.length, 0);
    is(inode('/dir/a').leases, null);
    assert.equal(new TextDecoder().decode(a.file.read(null, 3) as Uint8Array), '567');

    // The other ways to the file: entry(), has(), a fork's copy of the descriptors.
    for (const use of ['entry', 'has', 'clone'] as const) {
      const o = await open('/dir/b');
      Atomics.store(words, o.lease!.slot, 2 + 1);
      if (use === 'entry') is(proc.fds.entry(o.fd).file, o.file);
      else if (use === 'has') assert.equal(proc.fds.has(o.fd), true);
      else {
        is(proc.fds.clone().get(o.fd), o.file);
        assert.equal(o.file.refs, 2);
      }
      is(o.file.lease, null, `${use}() takes the file back`);
      assert.equal(o.file.pos, 2, use);
    }
  });

  it('closes a descriptor its thread closed before the process is served again, and for whoever comes upon it', async () => {
    const { proc, words, open, inode } = await setup();
    const file = inode('/dir/a');
    const closeHere = (o: { lease: Lease | null }): void => void Atomics.store(words, o.lease!.slot, LEASE_CLOSED);
    /** The file at `fd` as the table has it, untouched. */
    const at = (fd: number): File | null => [...proc.fds.entries()].find(([n]) => n === fd)?.[1].file ?? null;

    // Before each call of the process (Kernel.dispatch): every one that is closed, and no other.
    const many = [await open('/dir/a'), await open('/dir/a'), await open('/dir/b')];
    assert.deepEqual(many.map((o) => o.fd), [0, 1, 2]);
    closeHere(many[0]);
    closeHere(many[2]);
    assert.equal(many[0].lease!.closed, true);
    assert.equal(file.opens, 2, 'not closed yet');
    reapClosed(proc);
    assert.equal(file.opens, 1, 'the open file is released');
    assert.equal(proc.leases.length, 1);
    is(proc.leases[0], many[1].lease);
    is(many[0].file.lease, null);
    assert.equal(words[many[0].lease!.slot], LEASE_NONE);
    is(at(many[1].fd), many[1].file);
    assert.throws(() => proc.fds.held(many[0].fd), /EBADF/);
    assert.throws(() => proc.fds.get(many[2].fd), /EBADF/);
    // Their numbers are free again, lowest first.
    const again = await open('/dir/b');
    assert.equal(again.fd, 0);
    proc.fds.close(again.fd);
    proc.fds.close(many[1].fd);
    assert.equal(file.opens, 0);

    // In between, whoever asks for the descriptor finds it closed, and it is.
    for (const use of ['get', 'entry', 'has', 'close'] as const) {
      const o = await open('/dir/a');
      closeHere(o);
      if (use === 'has') assert.equal(proc.fds.has(o.fd), false);
      else assert.throws(() => proc.fds[use](o.fd), /EBADF/, use);
      assert.equal(file.opens, 0, `${use}() closes it`);
      is(o.file.lease, null);
      assert.equal(words[o.lease!.slot], LEASE_NONE);
    }
    // A look at the descriptors does not show it; a fork does not copy it; another file takes its number over (dup2).
    const kept = await open('/dir/b');
    let o = await open('/dir/a');
    closeHere(o);
    assert.deepEqual([...proc.fds.entries()].map(([fd]) => fd), [kept.fd]);
    assert.equal(file.opens, 1, 'entries() changes nothing');
    assert.deepEqual([...proc.fds.clone().entries()].map(([fd]) => fd), [kept.fd]);
    assert.equal(file.opens, 0, 'clone() closes it');
    o = await open('/dir/a');
    closeHere(o);
    const other = await open('/dir/b', A.O_WRONLY);
    proc.fds.install(o.fd, other.file);
    assert.equal(file.opens, 0);
    is(proc.fds.get(o.fd), other.file);
    // The process ends.
    const last = await open('/dir/a');
    assert.ok(last.lease);
    closeHere(await open('/dir/a'));
    proc.fds.closeAll();
    assert.equal(file.opens, 0);
    assert.equal(proc.leases.length, 0);
    is(kept.file.lease, null);
  });

  it('takes the file back before its contents or what stat says of it change', async () => {
    const { vfs, ctx, cred, proc, words, put, open, inode } = await setup();
    const leased = async (path = '/dir/a'): Promise<{ fd: number; file: File; lease: Lease | null }> => {
      const o = await open(path);
      assert.ok(o.lease, 'a lease to break');
      Atomics.store(words, o.lease.slot, 3 + 1);
      return o;
    };
    const broken = (o: { fd: number; file: File }, what: string): void => {
      is(o.file.lease, null, `${what}: the lease is still there`);
      assert.equal(o.file.pos, 3, what);
      proc.fds.close(o.fd);
    };
    const a = inode('/dir/a');
    const w = await open('/dir/a', A.O_WRONLY);
    const changes: [string, () => void | Promise<void>][] = [
      ['a write inside the file', () => void w.file.pwrite(text('X'), 1)],
      ['a write past its end', () => void w.file.pwrite(text('X'), 40)],
      ['a longer file', () => w.file.truncate(60)],
      ['a shorter file', () => w.file.truncate(10)],
      ['truncate() by its path', () => vfs.truncate(a, cred, 12)],
      ['the kernel replacing the contents', () => a.setContents(text('0123456789'))],
      ['contents to be loaded in place of them', () => a.setLazy(10, () => text('0123456789'))],
      ['chmod', () => vfs.chmod(a, cred, 0o600, null)],
      ['chown', () => vfs.chown(a, cred, 5, 5, null)],
      ['both times set', () => vfs.utimes(a, cred, 1000, 2000, 0, 0, null)],
      ['the time of the last access set', () => vfs.utimes(a, cred, 1000, 0, 0, A.UTIME_OMIT, null)],
      ['the time of the last change of its attributes alone (utimensat that omits both)', () => vfs.utimes(a, cred, 0, 0, A.UTIME_OMIT, A.UTIME_OMIT, null)],
      ['another name', () => vfs.link(ctx, cred, vfs.root, '/dir/a', vfs.root, '/dir/a2', false, null)],
      ['a name less', () => vfs.unlink(ctx, cred, vfs.root, '/dir/a2', null)],
      ['renamed', () => vfs.rename(ctx, cred, vfs.root, '/dir/a', vfs.root, '/dir/moved', 0, null)],
      ['renamed to another directory', () => vfs.rename(ctx, cred, vfs.root, '/dir/moved', vfs.root, '/a', 0, null)],
      ['exchanged with another file', () => vfs.rename(ctx, cred, vfs.root, '/a', vfs.root, '/dir/b', A.RENAME_EXCHANGE, null)],
    ];
    for (const [what, change] of changes) {
      // (The file keeps its inode through all of these, whatever its name.)
      const o = await leasedOf(a);
      await change();
      broken(o, what);
    }
    /** A lease on `inode`, wherever its name is by now. */
    async function leasedOf(node: MemFile): Promise<{ fd: number; file: File; lease: Lease | null }> {
      for (const path of ['/dir/a', '/dir/moved', '/a', '/dir/b']) {
        let found: unknown = null;
        try {
          found = vfs.resolveInode(ctx, vfs.root, path, true, null);
        } catch {
          // No such name now.
        }
        if (found === node) return leased(path);
      }
      throw new Error('the file has none of its names');
    }
    proc.fds.close(w.fd);

    // What a snapshot's restore does: the contents put back (MemFile.thaw).
    let o = await leasedOf(a);
    const before = a.freeze();
    a.setContents(text('changed since'));
    broken(o, 'setContents');
    o = await leasedOf(a);
    a.thaw(before);
    broken(o, 'the contents a snapshot kept put back');

    // Another file renamed over it: its last name goes.
    await put('/dir/victim', 'victim');
    const victim = inode('/dir/victim');
    o = await leased('/dir/victim');
    await put('/dir/new', 'new');
    vfs.rename(ctx, cred, vfs.root, '/dir/new', vfs.root, '/dir/victim', 0, null);
    broken(o, 'another file renamed over it');
    assert.equal(victim.nlink, 0);

    // What happens to other files, and to the directory, leaves a reader alone.
    await put('/dir/still', 'still');
    o = await leased('/dir/still');
    await put('/dir/b2', 'changed');
    await put('/dir/created', 'x');
    vfs.unlink(ctx, cred, vfs.root, '/dir/created', null);
    vfs.chmod(inode('/dir'), cred, 0o700, null);
    is(o.file.lease, o.lease, 'changes around the file end no lease');
    // And another reader of the same file.
    const second = await open('/dir/still');
    assert.ok(second.lease && o.file.lease);
    assert.equal(inode('/dir/still').leases!.length, 2);
    inode('/dir/still').setContents(text('z'));
    is(o.file.lease, null);
    is(second.file.lease, null);
  });

  it('ends the leases at each of the entries a change goes through: what stat says set, the length set, the buffer to change bytes in', async () => {
    const { proc, words, open, inode } = await setup();
    const a = inode('/dir/a');
    // Each on its own, as code to come may use it: what the kernel does to a file today goes through several.
    const entries: [string, () => void][] = [
      ...(['mode', 'uid', 'gid', 'nlink', 'atime', 'mtime', 'ctime'] as const).map((name): [string, () => void] => [
        name,
        () => {
          const same = a[name];
          a[name] = same;
        },
      ]),
      ['the length', () => void ((a as unknown as { len: number }).len = a.size)],
      ['the buffer to change bytes in', () => void (a as unknown as { reserve(capacity: number): Uint8Array }).reserve(a.size)],
    ];
    for (const [what, entry] of entries) {
      const o = await open('/dir/a');
      assert.ok(o.lease, 'a lease to end');
      Atomics.store(words, o.lease.slot, 3 + 1);
      entry();
      is(o.file.lease, null, `${what}: the lease is still there`);
      is(a.leases, null, what);
      assert.equal(o.file.pos, 3, what);
      proc.fds.close(o.fd);
    }
    bytesAre(a.read(0, 100), text('0123456789'), 'none of which changed the file');
  });

  it('leaves no lease on a file that is no longer what the lease said, whatever is done to the files (random changes)', async () => {
    const { vfs, ctx, cred, proc, open } = await setup();
    vfs.mkdir(ctx, cred, vfs.root, '/else', 0o755, null);
    // Deterministic: the same changes every run.
    let seed = 20261129;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 8) % n;
    };
    const names = ['/dir/a', '/dir/b', '/dir/c', '/dir/d', '/else/e', '/else/f'];
    const name = (): string => names[rnd(names.length)];
    const node = (path: string): MemFile | null => {
      try {
        const found = vfs.resolveInode(ctx, vfs.root, path, false, null);
        return found instanceof MemFile ? found : null;
      } catch {
        return null;
      }
    };
    const bytes = (): Uint8Array => Uint8Array.from({ length: rnd(40) }, () => 97 + rnd(26));
    /** What each lease said of its file when it was given. */
    const said: { path: string; fd: number; file: File; node: MemFile; stat: number[]; bytes: Uint8Array }[] = [];
    const kept: { node: MemFile; content: ReturnType<MemFile['freeze']> }[] = [];
    const write = async (path: string, flags: number, at: number): Promise<void> => {
      const f = await vfs.open(ctx, cred, vfs.root, path, flags, 0o644, null);
      f.ref();
      await f.pwrite(bytes(), at);
      f.unref();
    };
    // Each does one thing to the files, and says what; one that cannot be done here and now (no such file) is skipped.
    const steps: (() => string | Promise<string>)[] = [
      async () => {
        const path = name();
        const o = await open(path);
        if (o.lease) said.push({ path, fd: o.fd, file: o.file, node: o.file.inode as MemFile, stat: packStat(o.file.stat()), bytes: (o.file.inode as MemFile).contents().slice() });
        else proc.fds.close(o.fd);
        return `open ${path}`;
      },
      () => {
        const g = said.splice(rnd(said.length || 1), 1)[0];
        if (g) proc.fds.close(g.fd);
        return 'close';
      },
      async () => (await write(name(), A.O_WRONLY | A.O_CREAT, rnd(50)), 'write'),
      async () => (await write(name(), A.O_WRONLY | A.O_CREAT | A.O_TRUNC, 0), 'open with O_TRUNC and write'),
      async () => (await write(name(), A.O_WRONLY | A.O_CREAT, 0), 'write over the first bytes'),
      async () => (await vfs.truncate(vfs.resolveInode(ctx, vfs.root, name(), true, null), cred, rnd(60)), 'truncate'),
      () => (vfs.chmod(vfs.resolveInode(ctx, vfs.root, name(), true, null), cred, 0o600 + rnd(64), null), 'chmod'),
      () => (vfs.chown(vfs.resolveInode(ctx, vfs.root, name(), true, null), cred, rnd(3), rnd(3), null), 'chown'),
      () => (vfs.utimes(vfs.resolveInode(ctx, vfs.root, name(), true, null), cred, 1000 + rnd(9), 2000 + rnd(9), rnd(2) ? 0 : A.UTIME_OMIT, rnd(2) ? 0 : A.UTIME_OMIT, null), 'utimensat'),
      () => (vfs.link(ctx, cred, vfs.root, name(), vfs.root, name(), false, null), 'link'),
      () => (vfs.unlink(ctx, cred, vfs.root, name(), null), 'unlink'),
      () => (vfs.rename(ctx, cred, vfs.root, name(), vfs.root, name(), 0, null), 'rename'),
      () => (vfs.rename(ctx, cred, vfs.root, name(), vfs.root, name(), A.RENAME_EXCHANGE, null), 'rename, exchanging'),
      () => (node(name())?.setContents(bytes()), 'the contents replaced (setContents)'),
      () => {
        const n = node(name());
        const b = bytes();
        // (Only a file nobody has open is laid lazily: one that is open is read as loaded.)
        if (n && n.opens === 0 && b.byteLength > 0) n.setLazy(b.byteLength, () => b);
        return 'contents to be loaded (setLazy)';
      },
      () => {
        const n = node(name());
        if (n && n.isLoaded) kept.push({ node: n, content: n.freeze() });
        return 'the contents kept (freeze)';
      },
      () => {
        const k = kept.splice(rnd(kept.length || 1), 1)[0];
        if (k && k.node.isLoaded) {
          k.node.thaw(k.content);
          k.node.settle();
        }
        return 'kept contents put back (thaw)';
      },
    ];
    const counts = new Map<string, number>();
    /** Leases that ended while their descriptors stayed open. */
    const ended = new Set<File>();
    for (let i = 0; i < 4000; i++) {
      let what: string;
      try {
        what = await steps[rnd(steps.length)]();
      } catch (err) {
        if (!(err instanceof KError)) throw err;
        continue;
      }
      counts.set(what, (counts.get(what) ?? 0) + 1);
      for (const g of said) {
        if (g.file.lease === null) {
          ended.add(g.file);
          continue;
        }
        const now = packStat(g.file.stat());
        assert.ok(now.every((v, j) => v === g.stat[j]), `step ${i}, ${what}: ${g.path} is still read by its thread, but stat() says [${now}], no longer [${g.stat}]`);
        bytesAre(g.node.contents(), g.bytes, `step ${i}, ${what}: ${g.path} is still read by its thread, but its bytes changed`);
      }
      while (said.length > 30) proc.fds.close(said.shift()!.fd);
    }
    // Every kind of change happened, and there were leases for them to end.
    assert.ok(ended.size >= 50, `${ended.size} leases ended`);
    for (const what of ['write', 'truncate', 'chmod', 'chown', 'utimensat', 'link', 'unlink', 'rename', 'rename, exchanging', 'the contents replaced (setContents)', 'kept contents put back (thaw)']) {
      assert.ok((counts.get(what) ?? 0) >= 20, `${what}: ${counts.get(what) ?? 0} times`);
    }
  });

  it('takes it back when someone starts to watch the file or its directory, a closed one first', async () => {
    const { proc, words, open, inode } = await setup();
    const group = new InotifyGroup();
    const a = await open('/dir/a');
    const b = await open('/dir/b');
    const closedA = await open('/dir/a');
    Atomics.store(words, closedA.lease!.slot, LEASE_CLOSED);
    group.addWatch(inode('/dir/a'), A.IN_ALL_EVENTS);
    is(a.file.lease, null, 'a watch on the file');
    is(b.file.lease, b.lease, 'another file');
    assert.throws(() => proc.fds.held(closedA.fd), /EBADF/);
    assert.equal(group.pending, 0, 'the close came before the watch');

    const closedB = await open('/dir/b');
    Atomics.store(words, closedB.lease!.slot, LEASE_CLOSED);
    group.addWatch(inode('/dir'), A.IN_ALL_EVENTS);
    is(b.file.lease, null, 'a watch on the directory');
    assert.throws(() => proc.fds.held(closedB.fd), /EBADF/);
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
    is(theirs.file.lease, null);
    assert.equal(theirs.file.pos, 2);
    is(mine.file.lease, mine.lease);
    assert.equal(proc.leases.length, 1);
    is(proc.leases[0], mine.lease);
    assert.equal(words[0], 1);
    revokeLeases(task);
    assert.equal(proc.leases.length, 0);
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
  const sys: LeaseSys = { leases: words, call, beforeCall: null, beforeWait: null };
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
  /** The thread goes to wait without the kernel (SyscallClient.enterWait). */
  const wait = (): void => sys.beforeWait?.();
  /** The bytes a call put at `at`. */
  const at = (ptr: number, len: number): Uint8Array => mem.u8.slice(ptr, ptr + len);
  return { words, mem, calls, leases, open, other, wait, at, hooks };
}

const pattern = (n: number, seed = 0): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 7 + (i >> 9) * 13 + seed) % 251);

describe('file leases: the thread', () => {
  it('reads a file to its end from what came with the lease, moving the offset in its word', () => {
    const file = pattern(1000);
    const t = thread({ 3: file });
    t.open(3, 0);
    assert.equal(t.leases.read(3, 100, 0), 0);
    assert.equal(t.leases.read(3, 100, 300), 300);
    bytesAre(t.at(100, 300), file.subarray(0, 300));
    assert.equal(t.words[0], 301);
    assert.equal(t.leases.read(3, 5000, 2000), 700);
    bytesAre(t.at(5000, 700), file.subarray(300));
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
    bytesAre(t.at(0, 5000), file.subarray(1000, 6000));
    // So do those of a file when another is opened, and when bytes of the other are fetched.
    t.open(4, 1);
    assert.equal(t.leases.read(4, 0, 100), 100);
    bytesAre(t.at(0, 100), pattern(500, 9).subarray(0, 100));
    assert.equal(t.leases.read(3, 0, 5000), 5000);
    bytesAre(t.at(0, 5000), file.subarray(6000, 11_000));
    assert.equal(t.calls.length, 0, 'nothing was fetched twice');
    // What lay before the offset was not kept: the kernel has it.
    assert.equal(t.leases.pread(3, 0, 100, 0), 100);
    bytesAre(t.at(0, 100), file.subarray(0, 100));
    assert.equal(t.calls.length, 1);
    assert.equal(t.leases.read(3, 0, 100), 100);
    bytesAre(t.at(0, 100), file.subarray(11_000, 11_100));
    // A window fetched for a larger file, read on after calls in between.
    t.open(5, 2);
    t.calls.length = 0;
    for (let pos = 0; pos < 10_000; pos += 1000) {
      assert.equal(t.leases.read(5, 0, 1000), 1000);
      bytesAre(t.at(0, 1000), pattern(40_000, 5).subarray(pos, pos + 1000));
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
        bytesAre(t.at(4096, n), file.subarray(pos, pos + n));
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
    bytesAre(t.at(0, 100), file.subarray(file.byteLength - 100));
    assert.deepEqual(t.calls, [[K.lease_pread, 6, 100, file.byteLength - 100]]);
    t.calls.length = 0;
    assert.equal(t.leases.lseek(5, 10, A.SEEK_SET), 10);
    assert.equal(t.leases.read(5, 65536, 600 * 1024), 600 * 1024);
    bytesAre(t.at(65536, 600 * 1024), file.subarray(10, 10 + 600 * 1024));
    assert.equal(t.calls.length, 1, 'one call for the whole of it');
    // pread leaves the offset.
    assert.equal(t.leases.pread(5, 65536, 5000, 699 * 1024), 1024);
    bytesAre(t.at(65536, 1024), file.subarray(699 * 1024));
    assert.equal(t.leases.pread(5, 65536, 10, file.byteLength), 0);
    assert.equal(t.words[2], 10 + 600 * 1024 + 1);
  });

  it('reads into several buffers as one read: the bytes follow one another, the offset moves once', () => {
    const file = pattern(100 * 1024);
    const t = thread({ 3: file, 4: pattern(9000, 3), 5: file, 6: file });
    const vecs = (lens: number[]): { base: number; len: number }[] => lens.map((len, i) => ({ base: i * 0x10000, len }));
    t.open(4, 1);
    assert.equal(t.leases.readv(4, vecs([4000, 1, 3000])), 7001);
    bytesAre(t.at(0, 4000), pattern(9000, 3).subarray(0, 4000));
    bytesAre(t.at(0x10000, 1), pattern(9000, 3).subarray(4000, 4001));
    bytesAre(t.at(0x20000, 3000), pattern(9000, 3).subarray(4001, 7001));
    assert.equal(t.words[1], 7002);
    // Up to the end of the file, and nothing past it.
    assert.equal(t.leases.readv(4, vecs([1000, 5000, 5000])), 1999);
    bytesAre(t.at(0x10000, 999), pattern(9000, 3).subarray(8001));
    assert.equal(t.leases.readv(4, vecs([10, 10])), 0);
    assert.equal(t.words[1], 9001);
    assert.equal(t.calls.length, 0);
    assert.equal(t.leases.readv(7, vecs([10])), null, 'no file of its own');

    // Across windows of a larger file.
    t.open(3, 0);
    assert.equal(t.leases.readv(3, vecs([20_000, 20_000, 20_000])), 60_000);
    for (let i = 0; i < 3; i++) bytesAre(t.at(i * 0x10000, 20_000), file.subarray(i * 20_000, (i + 1) * 20_000), `buffer ${i}`);
    assert.equal(t.words[0], 60_001);

    // The lease ends while the second buffer's bytes are fetched, or once all are in hand: nothing was read as far as
    // the offset goes, and the kernel is to do the whole of it (not the rest: another reader may have read in between).
    t.open(5, 2);
    assert.equal(t.leases.read(5, 0, 1000), 1000);
    assert.equal(t.leases.lseek(5, 30_000, A.SEEK_SET), 30_000);
    let fetches = 0;
    t.hooks.pread = () => {
      if (++fetches === 2) t.words[2] = LEASE_NONE;
    };
    assert.equal(t.leases.readv(5, vecs([20_000, 20_000])), null);
    assert.equal(fetches, 2);
    t.hooks.pread = null;
    assert.equal(t.leases.readv(5, vecs([10])), null, 'and the file is forgotten');
    t.open(6, 3);
    t.hooks.answered = () => void (t.words[3] = LEASE_NONE);
    assert.equal(t.leases.readv(6, vecs([100, 100])), null);
    t.hooks.answered = null;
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
    // With every byte at hand, where nothing is asked of the kernel: a file that came whole with its lease, read by
    // pread alone (the offset never moves), by fstat, by a seek. Each looks at the lease word all the same.
    const small = pattern(2000, 7);
    const s = thread({ 3: small });
    for (const [what, ask] of [
      ['pread', () => s.leases.pread(3, 0, 100, 500)],
      ['pread past the end', () => s.leases.pread(3, 0, 100, 5000)],
      ['read', () => s.leases.read(3, 0, 100)],
      ['read of nothing', () => s.leases.read(3, 0, 0)],
      ['readv', () => s.leases.readv(3, [{ base: 0, len: 100 }])],
      ['fstat', () => s.leases.fstat(3)],
      ['lseek', () => s.leases.lseek(3, 10, A.SEEK_SET)],
    ] as const) {
      s.open(3, 0);
      assert.equal(s.leases.pread(3, 0, 100, 500), 100, 'while the lease holds');
      bytesAre(s.at(0, 100), small.subarray(500, 600));
      s.words[0] = LEASE_NONE;
      assert.equal(ask(), null, `${what} after the file was taken back`);
      assert.equal(s.calls.length, 0, 'nothing was fetched');
    }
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

  it('closes by marking the word, and tells the kernel before it waits without it', () => {
    const t = thread({ 3: pattern(10), 4: pattern(10), 5: pattern(100 * 1024) });
    t.wait();
    assert.equal(t.calls.length, 0, 'nothing to tell');
    t.open(3, 0);
    assert.equal(t.leases.read(3, 0, 4), 4);
    assert.equal(t.leases.close(3), 0);
    assert.equal(t.words[0], LEASE_CLOSED);
    assert.equal(t.leases.close(3), null, 'the number is no file of its own any more');
    assert.equal(t.leases.read(3, 0, 4), null);
    assert.equal(t.calls.length, 0, 'the close itself is no call');
    // A sleep, a futex wait: the kernel hears of the close first, once.
    t.wait();
    assert.deepEqual(t.calls, [[K.lease_sync]]);
    t.wait();
    assert.equal(t.calls.length, 1);
    // A call of the thread's own that the kernel serves in between has told it already: an open, a fetch of bytes.
    t.words[0] = LEASE_NONE;
    t.open(3, 0);
    assert.equal(t.leases.close(3), 0);
    t.words[0] = LEASE_NONE;
    t.open(4, 0);
    t.wait();
    assert.equal(t.calls.length, 1, 'after an open');
    t.open(5, 1);
    assert.equal(t.leases.close(4), 0);
    assert.equal(t.leases.read(5, 0, 100), 100);
    assert.equal(t.calls.at(-1)![0], K.lease_pread);
    t.wait();
    assert.equal(t.calls.length, 2, 'after a fetch');
    // Closed after it was taken back: the close is the kernel's, and there is nothing to tell.
    t.words[1] = LEASE_NONE;
    assert.equal(t.leases.close(5), null);
    t.wait();
    assert.equal(t.calls.length, 2);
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
    bytesAre(t.at(0, 10), b.subarray(0, 10));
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
        bytesAre(t.at(0, 5000), files[fd].subarray(from, from + 5000), `file ${fd}, round ${round}`);
      }
    }
    assert.equal(t.calls.length, 40, 'one window for each file: 30 000 bytes read of 32 KiB');
    for (let fd = 3; fd < 43; fd++) {
      assert.equal(t.leases.pread(fd, 0, 100, 10), 100);
      bytesAre(t.at(0, 100), files[fd].subarray(10, 110));
      assert.equal(t.leases.close(fd), 0);
    }
  });
});
