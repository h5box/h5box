import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { Channel, REPLY_READY, SyscallServer } from '../../src/shared/channel.ts';
import { CodecOverflow, Decoder } from '../../src/shared/codec.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { ZeroFile } from '../../src/kernel/devices.ts';
import { MemFs, type FsHost } from '../../src/kernel/fs/memfs.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { PIPE_BUF, Pipe, PipeEnd } from '../../src/kernel/pipe.ts';
import { Process, Task, rootCred } from '../../src/kernel/task.ts';
import { WaitQueue, type Wakeable } from '../../src/kernel/wait.ts';

const host: FsHost = {
  openDevice: () => {
    throw new Error('no devices');
  },
  openFifo: () => {
    throw new Error('no fifos');
  },
};

function makeTask(channelBytes = 4096): { task: Task; server: SyscallServer } {
  const vfs = new Vfs(new MemFs(host));
  const proc = new Process(10, vfs.rootContext(), rootCred());
  const task = new Task(10, proc);
  const server = new SyscallServer(new Channel(new SharedArrayBuffer(channelBytes)));
  task.server = server;
  proc.threads.set(task.tid, task);
  return { task, server };
}

describe('pipe fast paths, zero-alloc I/O and semantics', () => {
  it('Pipe.takeInto copies across ring wrap-around without extra allocation', () => {
    const pipe = new Pipe(4096);
    const a = new Uint8Array(3000).map((_, i) => i & 0xff);
    assert.equal(pipe.put(a), 3000);
    const dst = new Uint8Array(4096);
    assert.equal(pipe.takeInto(dst, 16, 2000), 2000);
    assert.deepEqual(dst.subarray(16, 2016), a.subarray(0, 2000));

    // Write 3000 more bytes so the ring wraps around 4096.
    const b = new Uint8Array(3000).map((_, i) => (i + 77) & 0xff);
    assert.equal(pipe.put(b), 3000);
    assert.equal(pipe.available, 4000);

    const out = new Uint8Array(4100);
    assert.equal(pipe.takeInto(out, 8, 4000), 4000);
    assert.equal(pipe.available, 0);
    assert.deepEqual(out.subarray(8, 1008), a.subarray(2000, 3000));
    assert.deepEqual(out.subarray(1008, 4008), b);
  });

  it('PipeEnd.read and PipeEnd.write take synchronous fast paths when no wait is needed', () => {
    const pipe = new Pipe(8192);
    const sigs: number[] = [];
    const r = new PipeEnd(pipe, A.O_RDONLY, (_t, s) => sigs.push(s)).ref();
    const w = new PipeEnd(pipe, A.O_WRONLY, (_t, s) => sigs.push(s)).ref();

    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const wn = w.write(null, payload);
    assert.equal(wn instanceof Promise, false, 'write with room returns synchronously');
    assert.equal(wn, 8);

    const rd = r.read(null, 8);
    assert.equal(rd instanceof Promise, false, 'read with data returns synchronously');
    assert.deepEqual(rd, payload);

    // Non-blocking empty read throws EAGAIN synchronously; zero-len returns EMPTY synchronously.
    assert.equal(r.read(null, 0) instanceof Promise, false);
    r.flags |= A.O_NONBLOCK;
    assert.throws(() => r.read(null, 4), (e: unknown) => e instanceof KError && e.errno === E.AGAIN);
    r.flags &= ~A.O_NONBLOCK;

    // EOF returns empty synchronously once writer closes.
    w.unref();
    const eof = r.read(null, 16);
    assert.equal(eof instanceof Promise, false, 'EOF returns synchronously');
    assert.equal((eof as Uint8Array).byteLength, 0);
    assert.equal(r.poll() & A.POLLHUP, A.POLLHUP);
    r.unref();
  });

  it('PipeEnd.readInto encodes 8-byte-aligned T_BYTES directly into SyscallServer channel', async () => {
    const { task, server } = makeTask(8192);
    const pipe = new Pipe(8192);
    const r = new PipeEnd(pipe, A.O_RDONLY, () => {}).ref();
    const w = new PipeEnd(pipe, A.O_WRONLY, () => {}).ref();

    // Sync fast path.
    const data = new Uint8Array(100).map((_, i) => (i * 3) & 0xff);
    assert.equal(w.write(null, data), 100);
    const res = r.readInto(task, 100, server);
    assert.equal(res, REPLY_READY);
    assert.equal(server.encodedBytesLen(), 100);
    const decoded = new Decoder(server.channel.data).value() as Uint8Array;
    assert.equal(decoded.byteOffset & 7, 0);
    assert.deepEqual([...decoded], [...data]);

    // Blocking wait path.
    const pending = r.readInto(task, 64, server);
    assert.ok(pending instanceof Promise);
    const more = new Uint8Array([11, 22, 33, 44, 55]);
    assert.equal(w.write(null, more), 5);
    assert.equal(await pending, REPLY_READY);
    const decoded2 = new Decoder(server.channel.data).value() as Uint8Array;
    assert.equal(decoded2.byteOffset & 7, 0);
    assert.deepEqual([...decoded2], [...more]);

    // CodecOverflow leaves pipe data untouched.
    const { task: smallTask, server: smallServer } = makeTask(1024);
    const big = new Uint8Array(2000).fill(9);
    assert.equal(w.write(null, big), 2000);
    assert.throws(() => r.readInto(smallTask, 2000, smallServer), CodecOverflow);
    assert.equal(pipe.available, 2000);
    assert.equal((r.read(null, 2000) as Uint8Array).byteLength, 2000);

    // Exited task does not overwrite channel after wakeup.
    server.channel.data.fill(0xaa, 0, 32);
    const blocked = r.readInto(task, 16, server);
    assert.ok(blocked instanceof Promise);
    task.exited = true;
    w.write(null, new Uint8Array([1, 2, 3, 4]));
    await blocked;
    assert.equal(server.channel.data[0], 0xaa);

    r.unref();
    w.unref();
  });

  it('PipeEnd.write pinned avoids slice while unpinned isolates mutation, preserving PIPE_BUF, SIGPIPE and poll', async () => {
    const { task } = makeTask(8192);
    const pipe = new Pipe(PIPE_BUF);
    const sigs: number[] = [];
    const r = new PipeEnd(pipe, A.O_RDONLY, () => {}).ref();
    const w = new PipeEnd(pipe, A.O_WRONLY, (_t, s) => sigs.push(s)).ref();

    // Unpinned write copies the unwritten tail so caller mutation after await does not corrupt data.
    const unpinned = new Uint8Array(PIPE_BUF + 128);
    unpinned.fill(1, 0, PIPE_BUF);
    unpinned.fill(2, PIPE_BUF);
    const p1 = w.write(null, unpinned, false);
    assert.ok(p1 instanceof Promise);
    unpinned.fill(9); // mutate caller buffer while writer sleeps
    assert.equal((r.read(null, PIPE_BUF) as Uint8Array)[0], 1);
    assert.equal(await p1, PIPE_BUF + 128);
    const tail1 = r.read(null, 128) as Uint8Array;
    assert.equal(tail1.byteLength, 128);
    assert.ok(tail1.every((b) => b === 2));

    // Pinned write reads directly from the view without slicing.
    const pinned = new Uint8Array(PIPE_BUF + 64);
    pinned.fill(3, 0, PIPE_BUF);
    pinned.fill(4, PIPE_BUF);
    const p2 = w.write(task, pinned, true);
    assert.ok(p2 instanceof Promise);
    assert.equal((r.read(null, PIPE_BUF) as Uint8Array)[0], 3);
    assert.equal(await p2, PIPE_BUF + 64);
    const tail2 = r.read(null, 64) as Uint8Array;
    assert.ok(tail2.every((b) => b === 4));

    // Atomic <= PIPE_BUF writer wakes when exact space (< PIPE_BUF) opens, without spurious wakeups.
    assert.equal(w.write(null, new Uint8Array(PIPE_BUF).fill(5)), PIPE_BUF);
    assert.equal(w.poll() & A.POLLOUT, 0);
    const atomicData = new Uint8Array(100).fill(6);
    const pAtomic = w.write(task, atomicData, true);
    assert.ok(pAtomic instanceof Promise);
    const origWaiter = task.waiter;
    assert.ok(origWaiter !== null);
    // Reading 50 bytes (< 100 needed) must NOT spuriously wake the atomic writer.
    assert.equal((r.read(null, 50) as Uint8Array).byteLength, 50);
    await Promise.resolve();
    assert.equal(task.waiter, origWaiter, 'writer stayed asleep until 100 bytes free');
    // Reading 50 more bytes (100 free, still < PIPE_BUF) MUST wake it (no deadlock).
    assert.equal((r.read(null, 50) as Uint8Array).byteLength, 50);
    assert.equal(await pAtomic, 100);
    // Drain pipe.
    assert.equal((r.read(null, PIPE_BUF) as Uint8Array).byteLength, PIPE_BUF);
    assert.equal(w.poll() & A.POLLOUT, A.POLLOUT);

    // O_NONBLOCK atomic write fails EAGAIN when space < len; > PIPE_BUF allows partial write.
    assert.equal(w.write(null, new Uint8Array(PIPE_BUF - 10)), PIPE_BUF - 10);
    w.flags |= A.O_NONBLOCK;
    assert.throws(() => w.write(null, new Uint8Array(20)), (e: unknown) => e instanceof KError && e.errno === E.AGAIN);
    assert.equal(w.write(null, new Uint8Array(PIPE_BUF + 100)), 10);
    w.flags &= ~A.O_NONBLOCK;
    assert.equal((r.read(null, PIPE_BUF) as Uint8Array).byteLength, PIPE_BUF);

    // Partial write followed by reader close returns partial count and delivers SIGPIPE.
    const partial = w.write(task, new Uint8Array(PIPE_BUF + 50), true);
    assert.ok(partial instanceof Promise);
    r.unref();
    assert.equal(await partial, PIPE_BUF);
    assert.deepEqual(sigs, [A.SIG.PIPE]);
    // Subsequent write throws EPIPE and delivers SIGPIPE synchronously.
    assert.throws(() => w.write(task, new Uint8Array(1), true), (e: unknown) => e instanceof KError && e.errno === E.PIPE);
    assert.deepEqual(sigs, [A.SIG.PIPE, A.SIG.PIPE]);
    assert.equal(w.poll() & A.POLLERR, A.POLLERR);
    w.unref();
  });

  it('clears Pipe.writerWaiter and Waiter.owner on EINTR and task exit without clobbering another waiter', async () => {
    const pipe = new Pipe(PIPE_BUF);
    const r = new PipeEnd(pipe, A.O_RDONLY, () => {}).ref();
    const w = new PipeEnd(pipe, A.O_WRONLY, () => {}).ref();
    assert.equal(w.write(null, new Uint8Array(PIPE_BUF)), PIPE_BUF);

    // EINTR must clear both pipe.writerWaiter and waiter.owner.
    const { task: t1 } = makeTask(4096);
    const p1 = w.write(t1, new Uint8Array(100), true);
    assert.ok(p1 instanceof Promise);
    const w1 = t1.waiter!;
    assert.ok(w1 !== null);
    w1.interrupt(new KError(E.INTR));
    await assert.rejects(p1, (e: unknown) => e instanceof KError && e.errno === E.INTR);
    assert.equal((pipe as unknown as { writerWaiter: unknown }).writerWaiter, null);
    assert.equal((w1 as unknown as { owner: unknown }).owner, null);

    // Task exit (SIGKILL path) waking waiter must also clear pipe.writerWaiter and waiter.owner.
    const { task: t2 } = makeTask(4096);
    const p2 = w.write(t2, new Uint8Array(100), true);
    assert.ok(p2 instanceof Promise);
    const w2 = t2.waiter!;
    t2.exited = true;
    w2.wake();
    assert.equal(await p2, 0);
    assert.equal((pipe as unknown as { writerWaiter: unknown }).writerWaiter, null);
    assert.equal((w2 as unknown as { owner: unknown }).owner, null);

    // Interrupting an earlier waiter must not clear a later active waiter's writerWaiter slot.
    const { task: ta } = makeTask(4096);
    const { task: tb } = makeTask(4096);
    const pa = w.write(ta, new Uint8Array(200), true);
    assert.ok(pa instanceof Promise);
    const wa = ta.waiter!;
    const pb = w.write(tb, new Uint8Array(100), true);
    assert.ok(pb instanceof Promise);
    const wb = tb.waiter!;
    wa.interrupt(new KError(E.INTR));
    await assert.rejects(pa, (e: unknown) => e instanceof KError && e.errno === E.INTR);
    assert.equal((pipe as unknown as { writerWaiter: unknown }).writerWaiter, wb);
    assert.equal((r.read(null, 100) as Uint8Array).byteLength, 100);
    assert.equal(await pb, 100);
    assert.equal((pipe as unknown as { writerWaiter: unknown }).writerWaiter, null);

    r.unref();
    w.unref();
  });

  it('Pipe.grow does not spuriously wake writeWait while setCapacity growth wakes writers', () => {
    const pipe = new Pipe(65536);
    let wakes = 0;
    const watcher: Wakeable = { wake: () => wakes++ };
    pipe.writeWait.add(watcher);

    // Lazy backing-buffer growth during put() reduces space and must not wake writeWait.
    assert.equal(pipe.put(new Uint8Array(16384)), 16384);
    assert.equal(pipe.allocated, 16384);
    assert.equal(wakes, 0);

    // Logical capacity growth via setCapacity() increases space and must wake writeWait.
    pipe.setCapacity(131072);
    assert.equal(wakes, 1);
    pipe.writeWait.remove(watcher);
  });

  it('WaitQueue handles single-to-multi transitions and isOnly accurately', () => {
    const q = new WaitQueue();
    const woken: string[] = [];
    const a: Wakeable = { wake: () => woken.push('a') };
    const b: Wakeable = { wake: () => woken.push('b') };

    assert.equal(q.size, 0);
    assert.equal(q.isOnly(a), false);
    q.add(a);
    q.add(a); // duplicate
    assert.equal(q.size, 1);
    assert.equal(q.isOnly(a), true);
    assert.equal(q.isOnly(b), false);

    q.add(b);
    assert.equal(q.size, 2);
    assert.equal(q.isOnly(a), false);
    q.remove(a);
    assert.equal(q.size, 1);
    assert.equal(q.isOnly(b), true);

    q.wake();
    assert.deepEqual(woken, ['b']);
    q.remove(b);
    assert.equal(q.size, 0);
    assert.equal(q.isOnly(b), false);
  });

  it('ZeroFile.read and pread reuse a zeroed 8-byte-aligned buffer without per-read allocation', () => {
    const z = new ZeroFile(A.O_RDONLY);
    const a = z.read(null, 65536);
    const b = z.read(null, 65536);
    assert.equal(a.buffer, b.buffer);
    assert.equal(a.byteOffset, 0);
    assert.equal(a.byteLength, 65536);
    assert.equal(a[0], 0);
    assert.equal(a[65535], 0);

    const m1 = z.read(null, 1 << 20);
    const m2 = z.pread(1 << 20);
    assert.equal(m1.buffer, m2.buffer);
    assert.equal(m1.byteOffset, 0);
    assert.equal(m1.byteLength, 1 << 20);
    assert.equal(z.read(null, 0).byteLength, 0);
    assert.equal(z.read(null, -1).byteLength, 0);
    assert.equal(z.pread(-16).byteLength, 0);
    assert.equal(z.read(null, (1 << 20) + 16).byteLength, (1 << 20) + 16);
  });
});
