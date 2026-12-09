// AArch64 Linux programs on the real kernel (src/arm64, docs/arm64-jit.md): the committed fixtures of
// tests/programs/arm64, then the third-party programs tests/programs/arm64/fetch.mjs fetches when it has: BusyBox
// static and dynamically linked (musl), openssl (musl, with libraries it loads itself), GNU coreutils (glibc), a Go
// program, and the interpreters python3 (with its C extensions), lua, sqlite3 and bash (musl).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RECORD_HEAD, RECORD_OWNER, cacheRecords } from '../../src/arm64/cache.ts';
import { CODE_EPOCH, CODE_LOCK } from '../../src/arm64/cpu.ts';
import { parseElf } from '../../src/arm64/elf.ts';
import { Snapshots } from '../../src/kernel/snapshot.ts';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';
import { bootH5Box, installFile, installTree, run, type H5Box, type Kernel, type NodeBootOptions } from '../../src/node/index.ts';
import { exitWith, tinyElf } from '../unit/arm64-machine.ts';
import { APPS_DIR, boot, type TestKernel } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, '..', 'programs', 'arm64', 'bin');
/** Whether `done` comes true within a second: messages from the workers come to the kernel after the processes have ended. */
async function settled(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
}
/** The records the workers of `t`'s processes tell the kernel they compiled a module of ('arm64-module'), from now on. */
function compiledTold(t: TestKernel): number[] {
  const told: number[] = [];
  const kernel = t.kernel as unknown as { onWorkerMessage(task: unknown, msg: { type: string; record?: number }): void };
  const handle = kernel.onWorkerMessage.bind(kernel);
  kernel.onWorkerMessage = (task, msg) => {
    if (msg.type === 'arm64-module') told.push(msg.record!);
    handle(task, msg);
  };
  return told;
}
const BUSYBOX = join(APPS_DIR, 'arm64', 'busybox');
const ALPINE = join(APPS_DIR, 'arm64', 'alpine');
const DEBIAN = join(APPS_DIR, 'arm64', 'debian');
const GO_TEST = join(APPS_DIR, 'arm64', 'go-test');
const FETCH = 'tests/programs/arm64/fetch.mjs';

/** The C libraries and ld.so of the fetched packages, where their programs look for them. */
function installLibraries(t: TestKernel): void {
  for (const root of [ALPINE, DEBIAN]) {
    installTree(t.kernel, join(root, 'lib'), '/lib');
    installTree(t.kernel, join(root, 'usr', 'lib'), '/usr/lib');
  }
}

const HELLO =
  'pagesz=4096 at_random=1\n' +
  'machine=aarch64\n' +
  'fib63=6557470319842 mulhi=1440672 div=-76923077\n' +
  'file: line 42\n' +
  'size=8 mode=644\n';

/** A kernel with the fixtures in /a64; `arm64`: the kernel's option (undefined: as booted by default). */
function bootArm64(arm64?: boolean | { jit: boolean }): TestKernel {
  const t = boot({ kernel: arm64 === undefined ? {} : { arm64 } });
  t.kernel.mkdirp('/a64');
  for (const name of ['hello', 'hello-pie', 'threads', 'compute', 'float', 'neon', 'smp', 'siginfo']) installFile(t.kernel, join(FIXTURES, name), `/a64/${name}`);
  return t;
}

// Everything runs twice: with the code a program runs often translated to WebAssembly (as by default), and interpreted.
const ENGINES: [string, boolean | { jit: boolean }][] = [
  ['interpreted', { jit: false }],
  ['translated', true],
];

for (const [engine, option] of ENGINES) {
  describe(`AArch64 programs, ${engine}`, () => {
    let t: TestKernel;
    before(() => {
      t = bootArm64(option);
    });
    after(() => t.stop());

    for (const name of ['hello', 'hello-pie']) {
      it(`${name}: start-up, arguments, environment, auxv, malloc, a file`, async () => {
        const r = await t.exec([`/a64/${name}`, 'one', 'two words'], { env: { HELLO_VAR: 'ni hao' } });
        assert.equal(r.stderr, '');
        assert.equal(r.stdout, 'hello from aarch64: argc=3\narg 1: one\narg 2: two words\nHELLO_VAR=ni hao\n' + HELLO);
        assert.equal(r.code, 0);
      });
    }

    it('reports the exit status', async () => {
      const r = await t.exec(['/a64/hello', 'fail']);
      assert.equal(r.code, 3);
      assert.equal(r.signal, null);
    });

    it('threads: clone, futex, atomics and thread-local storage', async () => {
      const r = await t.exec(['/a64/threads', 'threads']);
      assert.equal(r.stdout, 'threads: counter=80000 plain=80000 sum=100\n');
      assert.equal(r.code, 0);
    });

    it('signals: a handler with a frame on the stack, and a restarted read', async () => {
      const r = await t.exec(['/a64/threads', 'signal']);
      assert.equal(r.stdout, 'signal: got=10 fp=3.0\nrestart: n=1 c=x got=14\n');
    });

    it('signals: a fault handled on the alternate stack, told where the access was, going on past the instruction', async () => {
      const r = await t.exec(['/a64/threads', 'altstack']);
      assert.equal(r.stdout, 'altstack: addr=0x1234 code=1 context=0x1234 on=1 after=0\n');
    });

    it('signals: siginfo_t for kill, tkill/tgkill (SI_TKILL cancel & setuid handshakes), rt_sigqueueinfo, SIGCHLD, signalfd, sigtimedwait', async () => {
      const cancel = await t.exec(['/a64/siginfo', 'cancel'], { timeoutMs: 10000 });
      assert.equal(cancel.code, 0, cancel.stderr + cancel.stdout);
      assert.equal(cancel.stdout, 'cancel ok\n');
      const setuid = await t.exec(['/a64/siginfo', 'setuid'], { timeoutMs: 10000 });
      assert.equal(setuid.code, 0, setuid.stderr + setuid.stdout);
      assert.equal(setuid.stdout, 'setuid ok\n');
      const info = await t.exec(['/a64/siginfo', 'siginfo'], { timeoutMs: 10000 });
      assert.equal(info.code, 0, info.stderr + info.stdout);
      assert.equal(info.stdout, 'siginfo ok\n');
    });

    it('where a program\'s mappings go does not depend on whether something was translated before them', async () => {
      const hot = await t.exec(['/a64/threads', 'place', 'hot']);
      const cold = await t.exec(['/a64/threads', 'place', 'cold']);
      assert.match(hot.stdout, /^place: 0x[0-9a-f]+\n$/);
      assert.equal(cold.stdout, hot.stdout);
    });

    it('memory reserved without access is cleared when mprotect opens it up', async () => {
      const r = await t.exec(['/a64/threads', 'reserve']);
      assert.equal(r.stdout, 'reserve: same=1 dirty=0\n');
    });

    it('a recursion that runs out of the main thread\'s stack faults below 64 KiB, as at Linux\'s guard gap, on the alternate stack', async () => {
      const r = await t.exec(['/a64/threads', 'deep']);
      assert.equal(r.stdout, 'deep: signal=11 below=1 alt=1 frames=1\n');
    });

    it('a user or group id of -1 (uid_t, gid_t: zero-extended in the register) leaves it as it is: chown, setresuid', async () => {
      const r = await t.exec(['/a64/threads', 'ids']);
      assert.equal(r.stdout, 'ids: 5:9 6:9 0:0:0\n');
    });

    it('2 GiB or more is more memory than there is: ENOMEM (EINVAL for munmap), nothing mapped, and malloc() gives NULL', async () => {
      const r = await t.exec(['/a64/threads', 'huge']);
      assert.equal(r.stdout, 'huge: 12 12 12 12 22 malloc=null\n');
    });

    it('integer work without a system call', async () => {
      const r = await t.exec(['/a64/compute']);
      assert.equal(r.code, 0, 'the number of the check that failed');
    });

    it('floating point without a system call, fused multiply-add among it', async () => {
      const r = await t.exec(['/a64/float']);
      assert.equal(r.code, 0, 'the number of the part whose result is not a native build\'s');
    });

    it('loops the compiler vectorised (Advanced SIMD)', async () => {
      const r = await t.exec(['/a64/neon']);
      assert.equal(r.code, 0, 'the number of the part whose result is not a native build\'s');
    });

    it('fork and wait', async () => {
      const r = await t.exec(['/a64/threads', 'fork']);
      assert.equal(r.stdout, 'fork: exited=1 code=7\n');
    });

    it('the order of two threads\' accesses: no outcome the architecture forbids (SB and MP, with LDAR/STLR and with DMB)', async () => {
      // On a host with a strong order of its own (x86) only the store-buffering ones can fail; the others are for ARM hosts.
      const r = await t.exec(['/a64/smp', 'order']);
      assert.equal(r.stdout, 'order: sb=0 sb+dmb=0 mp=0 mp+dmb=0 spin=80000\n');
    });

    it('code one thread replaces (IC IVAU; a mapping put over it) is what another thread then runs', async () => {
      t.kernel.mkdirp('/tmp');
      assert.equal((await t.exec(['/a64/smp', 'patch'])).stdout, 'patch: the new code runs\n');
      assert.equal((await t.exec(['/a64/smp', 'remap'])).stdout, 'remap: the new code runs\n');
    });

    it('pairs of words exchanged as one by eight threads (LDXP/STXP, CASP and C11\'s 16 bytes, of 64-bit and of 32-bit words): no update lost or torn', async () => {
      assert.equal((await t.exec(['/a64/smp', 'pairs'])).stdout, 'pairs: 200000 200000 200000 200000\n');
    });

    it('a lock-free stack (a 16-byte head) and a lock-free queue between four threads: nothing lost, nothing twice', async () => {
      assert.equal((await t.exec(['/a64/smp', 'lockfree'], { timeoutMs: 60000 })).stdout, 'lockfree: stack=1000 twice=0 queue=100000 sum=right\n');
    });

    it('sixteen threads, an atomic counter and a mutex', async () => {
      assert.equal((await t.exec(['/a64/smp', 'many'])).stdout, 'many: 80000 80000\n');
    });

    it('code the thread that runs it rewrites in place, 1000 times new and then hot between rewrites: always the new', async () => {
      assert.equal((await t.exec(['/a64/smp', 'selfmod'])).stdout, 'selfmod: wrong=0 0\n');
    });

    it('user and group ids of 2^31 and more are ids: setresuid, then setuid to one as not root', async () => {
      assert.equal((await t.exec(['/a64/threads', 'bigid'])).stdout, 'bigid: 0 0 2147483649:2147483649:0\n');
    });

    it('a thread\'s id asked to be written below 64 KiB or past 4 GiB is not (the runtime\'s lock of code changes is there); the process goes on changing its code', async () => {
      assert.equal((await t.exec(['/a64/threads', 'lowtid'])).stdout, 'lowtid: 1 1 wrong=0\n');
    });

    it('sendmsg and recvmsg: data from two buffers and a descriptor (SCM_RIGHTS); no room for it, MSG_CTRUNC', async () => {
      t.kernel.mkdirp('/tmp');
      assert.equal((await t.exec(['/a64/threads', 'scm'])).stdout, 'scm: hello passed other=1 ctrunc=0,1\n');
    });

    it('a thousand threads one after another: each one\'s block goes back when it ends, and the process does not grow', async () => {
      assert.equal((await t.exec(['/a64/threads', 'churn'], { timeoutMs: 60000 })).stdout, 'churn: 1000 grew=little\n');
    });

    it('a process that would share the memory (CLONE_VM without CLONE_THREAD or CLONE_VFORK): ENOSYS; vfork() is a copy and works', async () => {
      assert.equal((await t.exec(['/a64/threads', 'sharedvm'])).stdout, 'sharedvm: -38 vfork=5\n');
    });

    it('one linked at 64 KiB, in 3 MiB: its stack and its block come from the mmap area, the translator\'s room if there is any left; it runs', async () => {
      t.kernel.writeFile('/a64/low', tinyElf({ vaddr: 0x10000, code: exitWith(42) }), 0o755);
      const r = await run(t.kernel, { path: '/a64/low', argv: ['/a64/low'], limits: { memoryBytes: 3 << 20 }, timeoutMs: 20000 });
      assert.deepEqual([r.code, r.signal], [42, null]);
    });

    it('an interpreter linked at fixed addresses is not one: ENOEXEC; nor is a program linked below 64 KiB', async () => {
      t.kernel.writeFile('/a64/fixed-ld', tinyElf({ vaddr: 0x10000, code: exitWith(0) }), 0o755);
      t.kernel.writeFile('/a64/needs-fixed', tinyElf({ vaddr: 0, dyn: true, code: exitWith(0), interp: '/a64/fixed-ld' }), 0o755);
      await assert.rejects(t.exec(['/a64/needs-fixed']), (err: Error & { errno?: number }) => err.errno === E.NOEXEC && /fixed addresses/.test(err.message));
      t.kernel.writeFile('/a64/below', tinyElf({ vaddr: 0x2000, code: exitWith(0) }), 0o755);
      await assert.rejects(t.exec(['/a64/below']), (err: Error & { errno?: number }) => err.errno === E.NOEXEC);
    });

    it('arguments too large for the stack: a spawn fails with E2BIG', async () => {
      const many = Array.from({ length: 40000 }, (_, i) => String(i));
      await assert.rejects(t.exec(['/a64/hello', ...many]), (err: Error & { errno?: number }) => err.errno === E.TOOBIG);
      await assert.rejects(t.exec(['/a64/hello', 'x'.repeat(128 << 10)]), (err: Error & { errno?: number }) => err.errno === E.TOOBIG);
      // As much as fits runs.
      assert.match((await t.exec(['/a64/hello', ...many.slice(0, 20000)])).stdout, /argc=20001/);
    });

    it('a WebAssembly shell runs an AArch64 program and takes its status and output', async () => {
      const r = await t.exec(['sh', '-c', '/a64/hello fail | head -1; /a64/hello fail > /dev/null; echo rc=$?']);
      assert.equal(r.stdout, 'hello from aarch64: argc=2\nrc=3\n');
    });
  });
}

describe('AArch64 programs under the box\'s limits and in its audit record', () => {
  const boxWith = (opts: Partial<NodeBootOptions>): { box: H5Box; kernel: Kernel } => {
    const booted = bootH5Box({ arm64: true, ...opts });
    booted.kernel.mkdirp('/a64');
    booted.kernel.mkdirp('/tmp');
    for (const name of ['threads', 'hello']) installFile(booted.kernel, join(FIXTURES, name), `/a64/${name}`);
    return booted;
  };

  it('processes: fork fails with EAGAIN past the limit', async () => {
    const { box } = boxWith({ limits: { processes: 6 } });
    try {
      const r = await box.exec(['/a64/threads', 'forks']);
      assert.equal(r.stdout, 'forks: 5, then EAGAIN\n');
      assert.deepEqual(r.limitsHit, [{ kind: 'processes', scope: 'box', limit: 6, count: 1 }]);
    } finally {
      await box.shutdown();
    }
  });

  it('tasks: a thread past the limit is not made (EAGAIN); those made run and end', async () => {
    const { box } = boxWith({ limits: { tasks: 12 } });
    try {
      assert.equal((await box.exec(['/a64/threads', 'spawn'])).stdout, 'spawn: 11, then EAGAIN\n');
    } finally {
      await box.shutdown();
    }
  });

  it('memory: mappings fail with ENOMEM, and so does fork; the program\'s stack, blocks and translator\'s room count', async () => {
    const { box } = boxWith({ limits: { memoryBytes: 64 << 20 } });
    try {
      const r = await box.exec(['/a64/threads', 'maps']);
      const m = /^maps: (\d+) MiB, then ENOMEM, fork ENOMEM\n$/.exec(r.stdout);
      assert.ok(m && +m[1] > 48 && +m[1] < 64, r.stdout + r.stderr);
    } finally {
      await box.shutdown();
    }
  });

  it('the audit record has an AArch64 program as any other: its exec, its files, its exit', async () => {
    const { box } = boxWith({ audit: true });
    try {
      const r = await box.exec(['/a64/hello', 'one']);
      assert.equal(r.exitCode, 0);
      const all = (await box.audit.read({ limit: 100000 })).events as { type: string; cmd?: number; argv?: string[]; op?: string; path?: string; code?: number }[];
      const cmd = all.find((e) => e.type === 'command')!.cmd;
      const mine = all.filter((e) => e.cmd === cmd);
      assert.deepEqual(mine.find((e) => e.type === 'exec')!.argv!.slice(-1), ['one']);
      // hello writes a file and reads it back (tests/programs/arm64/hello.c).
      assert.ok(mine.some((e) => e.type === 'file' && e.op === 'create' && e.path?.startsWith('/tmp/')), JSON.stringify(mine));
      assert.deepEqual(mine.filter((e) => e.type === 'exit').map((e) => e.code), [0]);
    } finally {
      await box.shutdown();
    }
  });
});

describe('AArch64 programs: what is translated of a file is translated once', () => {
  let t: TestKernel;
  before(() => {
    t = bootArm64(true);
  });
  after(() => t.stop());

  /** What the loader keeps with the image of the file at `path`: its cache (src/arm64/cache.ts) and the modules compiled of it. */
  const arm64Of = async (path: string): Promise<{ cache?: SharedArrayBuffer; modules?: Map<number, WebAssembly.Module> }> => {
    const nodes = t.kernel.vfs.walk(t.kernel.hostCtx, t.kernel.vfs.root, path, true, null).path;
    const images = (t.kernel.loader as unknown as { cache: WeakMap<object, { image: Promise<{ descriptor: { arm64?: { cache?: SharedArrayBuffer } } }> }> }).cache;
    return (await images.get(nodes[nodes.length - 1].inode)!.image).descriptor.arm64!;
  };
  const cacheOf = async (path: string): Promise<SharedArrayBuffer | undefined> => (await arm64Of(path)).cache;
  /** The addresses the records of that cache were asked for, in the order they were entered. */
  const asked = async (path: string): Promise<number[]> => {
    const cache = (await cacheOf(path))!;
    return cacheRecords(cache).map((at) => new Int32Array(cache)[(at >> 2) + RECORD_HEAD]);
  };

  for (const name of ['compute', 'float']) {
    it(`${name}: the processes after the first take what it translated, compiled, and translate and compile nothing`, async () => {
      assert.equal((await t.exec([`/a64/${name}`])).code, 0);
      const first = await asked(`/a64/${name}`);
      assert.ok(first.length > 3, `${first.length} modules`);
      assert.equal(new Set(first).size, first.length);
      const { cache, modules } = await arm64Of(`/a64/${name}`);
      await settled(() => modules!.size === first.length);
      assert.deepEqual([...modules!.keys()].sort(), cacheRecords(cache!).map((at) => at >> 2).sort());
      const kept = [...modules!.values()];
      const told = compiledTold(t);
      for (let i = 0; i < 3; i++) assert.equal((await t.exec([`/a64/${name}`])).code, 0);
      assert.deepEqual(await asked(`/a64/${name}`), first);
      assert.deepEqual([...modules!.values()], kept);
      assert.equal(told.length, 0, 'no worker compiled one again');
    });
  }

  it('a program that starts threads: what it translates once it has another is its own, kept from the next processes and the kernel', async () => {
    // smp's main thread runs hot code of its own after it has started the other (the litmus tests); a file of its own,
    // so that its cache has only these runs' records.
    installFile(t.kernel, join(FIXTURES, 'smp'), '/a64/smp-owners');
    const run = async (): Promise<void> => assert.match((await t.exec(['/a64/smp-owners', 'order'], { timeoutMs: 60000 })).stdout, /^order: sb=0 /);
    await run();
    const { cache, modules } = await arm64Of('/a64/smp-owners');
    const words = new Int32Array(cache!);
    const owners = (): number[] => cacheRecords(cache!).map((at) => words[(at >> 2) + RECORD_OWNER]);
    const first = owners();
    // Everyone's while it had one thread, its own after: none of everyone's comes after one of its own.
    const tagged = first.findIndex((o) => o !== 0);
    assert.ok(tagged >= 0, first.join(' '));
    assert.deepEqual(new Set(first.slice(tagged)), new Set([first[tagged]]), first.join(' '));
    const everyone = cacheRecords(cache!).filter((at) => words[(at >> 2) + RECORD_OWNER] === 0).map((at) => at >> 2);
    await settled(() => modules!.size === everyone.length);
    assert.deepEqual([...modules!.keys()].sort(), everyone.sort());
    // The next process has a tag of its own: it translates again what the first one did with another thread.
    await run();
    assert.equal(new Set(owners().filter((o) => o !== 0)).size, 2);
  });

  it('a file has its own cache, which lasts as long as the file is what it was', async () => {
    assert.notEqual(await cacheOf('/a64/compute'), await cacheOf('/a64/float'));
    const before = await cacheOf('/a64/compute');
    installFile(t.kernel, join(FIXTURES, 'compute'), '/a64/compute');
    assert.equal((await t.exec(['/a64/compute'])).code, 0);
    assert.notEqual(await cacheOf('/a64/compute'), before);
  });

  it('a rollback that puts an older program back: the next process runs that one, translated as that one was', async () => {
    const snapshots = new Snapshots(t.kernel);
    installFile(t.kernel, join(FIXTURES, 'compute'), '/a64/swap');
    assert.equal((await t.exec(['/a64/swap'])).code, 0);
    const cp = snapshots.take();
    installFile(t.kernel, join(FIXTURES, 'hello'), '/a64/swap');
    assert.match((await t.exec(['/a64/swap'])).stdout, /hello/);
    const hello = await cacheOf('/a64/swap');
    snapshots.restore(cp.id, { processes: 'keep' });
    const r = await t.exec(['/a64/swap']);
    assert.deepEqual([r.code, r.stdout], [0, '']);
    assert.notEqual(await cacheOf('/a64/swap'), hello);
    assert.ok((await asked('/a64/swap')).length > 3, 'translated');
  });

  it('without translation there is none', async () => {
    const plain = bootArm64({ jit: false });
    try {
      assert.equal((await plain.exec(['/a64/compute'])).code, 0);
      const nodes = plain.kernel.vfs.walk(plain.kernel.hostCtx, plain.kernel.vfs.root, '/a64/compute', true, null).path;
      const images = (plain.kernel.loader as unknown as { cache: WeakMap<object, { image: Promise<{ descriptor: { arm64?: { cache?: SharedArrayBuffer } } }> }> }).cache;
      assert.equal((await images.get(nodes[nodes.length - 1].inode)!.image).descriptor.arm64!.cache, undefined);
    } finally {
      plain.stop();
    }
  });
});

describe('AArch64 regressions: low-memory guards, clone tids, page invalidation and grown-page SIGILL', () => {
  const u = (n: number): number => n >>> 0;
  const movz = (rd: number, imm: number, shift = 0): number => u(0xd2800000 | ((shift >> 4) << 21) | ((imm & 0xffff) << 5) | rd);
  const movk = (rd: number, imm: number, shift = 0): number => u(0xf2800000 | ((shift >> 4) << 21) | ((imm & 0xffff) << 5) | rd);
  const mov32 = (rd: number, val: number): number[] => [movz(rd, val & 0xffff), movk(rd, (val >>> 16) & 0xffff, 16)];
  const addI = (rd: number, rn: number, imm: number): number => u(0x91000000 | ((imm & 0xfff) << 10) | (rn << 5) | rd);
  const subsI = (rd: number, rn: number, imm: number): number => u(0xf1000000 | ((imm & 0xfff) << 10) | (rn << 5) | rd);
  const strW = (rt: number, rn: number, off = 0): number => u(0xb9000000 | (((off >> 2) & 0xfff) << 10) | (rn << 5) | rt);
  const ldrW = (rt: number, rn: number, off = 0): number => u(0xb9400000 | (((off >> 2) & 0xfff) << 10) | (rn << 5) | rt);
  const strX = (rt: number, rn: number, off = 0): number => u(0xf9000000 | (((off >> 3) & 0xfff) << 10) | (rn << 5) | rt);
  const adr = (rd: number, bytes: number): number => u(0x10000000 | ((bytes & 3) << 29) | (((bytes >> 2) & 0x7ffff) << 5) | rd);
  const ldar = (rt: number, rn: number): number => u(0xc8dffc00 | (rn << 5) | rt);
  const stlr = (rt: number, rn: number): number => u(0xc89ffc00 | (rn << 5) | rt);
  const blr = (rn: number): number => u(0xd63f0000 | (rn << 5));
  const br = (rn: number): number => u(0xd61f0000 | (rn << 5));
  const cbz = (rt: number, insns: number): number => u(0xb4000000 | ((insns & 0x7ffff) << 5) | rt);
  const cbnz = (rt: number, insns: number): number => u(0xb5000000 | ((insns & 0x7ffff) << 5) | rt);
  const bRel = (insns: number): number => u(0x14000000 | (insns & 0x3ffffff));
  const bCond = (cond: number, insns: number): number => u(0x54000000 | ((insns & 0x7ffff) << 5) | cond);
  const svc = (): number => 0xd4000001;

  it('clock_adjtime, msgctl, semctl and shmctl return EFAULT on < 64 KiB pointers and never write below 64 KiB', async () => {
    const t = boot({ kernel: { arm64: true } });
    try {
      const check = async (name: string, callInsns: number[]): Promise<void> => {
        const code = [
          ...callInsns,
          u(0xf100001f), // cmp x0, #0
          bCond(0xa, 3), // b.ge +3 -> exit 0
          u(0xcb0003e0), // neg x0, x0
          bRel(2),
          movz(0, 0),
          movz(8, 94),
          svc(),
        ];
        t.kernel.writeFile(`/${name}`, tinyElf({ vaddr: 0x400000, code }), 0o755);
        const r = await t.exec([`/${name}`]);
        assert.equal(r.code, E.FAULT, `${name} should return -EFAULT`);
      };
      await check('adj', [movz(0, 0), movz(1, 0x8000), movz(8, 266), svc()]);
      await check('msg', [movz(0, 0), movz(1, A.IPC_INFO), movz(2, 0x8000), movz(8, 187), svc()]);
      await check('sem-info', [movz(0, 0), movz(1, 0), movz(2, A.IPC_INFO), movz(3, 0x8000), movz(8, 191), svc()]);
      await check('shm', [movz(0, 0), movz(1, A.IPC_INFO), movz(2, 0x8000), movz(8, 195), svc()]);
      // Also semget + semctl(GETALL, 0x400) attempting to overwrite core.wasm tables below 64 KiB.
      await check('sem-getall', [
        movz(0, 0), movz(1, 4), movz(2, 0o1600), movz(8, 190), svc(),
        movz(1, 0), movz(2, A.GETALL), movz(3, 0x400), movz(8, 191), svc(),
      ]);
      // rt_sigreturn with SP >= 2^32 returns -EFAULT instead of truncating SP to 32 bits.
      await check('sigret-highsp', [
        movz(9, 1, 32), movk(9, 2, 16), addI(31, 9, 0), movz(8, 139), svc(),
      ]);
    } finally {
      t.stop();
    }
  });

  it('clone(CLONE_PARENT_SETTID) does not overwrite *ptid from the child thread, and tampering with the child block cannot write below 64 KiB', async () => {
    const t = boot({ kernel: { arm64: true } });
    try {
      const CLONE_BASE = 0x100 | 0x200 | 0x400 | 0x800 | 0x10000 | 0x40000;
      // Part 1: parent overwrites *ptid immediately after clone() returns; child must not clobber it back to tid.
      const codeDup: number[] = [
        movz(0, 0), movz(1, 1, 16), movz(2, 3), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        addI(19, 0, 0),
        ...mov32(0, CLONE_BASE | 0x100000), // + CLONE_PARENT_SETTID
        addI(1, 19, 0x800), addI(2, 19, 0), movz(3, 0), movz(4, 0), movz(8, 220), svc(),
        cbnz(0, 6),
        // child: mark done, exit thread
        movz(9, 1), strW(9, 19, 0x200), movz(0, 0), movz(8, 93), svc(),
        // parent: save tid, immediately verify *ptid == tid, then overwrite *ptid = 0x7777
        addI(20, 0, 0),
        ldrW(9, 19, 0),
        u(0xeb14013f), // cmp x9, x20
        bCond(0, 3),   // b.eq ok
        movz(0, 2), movz(8, 94), svc(),
        movz(9, 0x7777), strW(9, 19, 0),
        // wait until child sets [x19 + 0x200] == 1
        movz(9, 0), strX(9, 19, 0x100),
        ...mov32(9, 5_000_000), strX(9, 19, 0x108),
        ldrW(9, 19, 0x200), cbnz(9, 6),
        addI(0, 19, 0x100), movz(1, 0), movz(8, 101), svc(),
        bRel(-6),
        // *ptid must still be 0x7777, not overwritten back to tid
        ldrW(9, 19, 0),
        movz(10, 0x7777),
        u(0xeb0a013f), // cmp x9, x10
        bCond(0, 3),   // b.eq exit 0
        movz(0, 1), bRel(2),
        movz(0, 0),
        movz(8, 94), svc(),
      ];
      t.kernel.writeFile('/clone-ptid', tinyElf({ vaddr: 0x400000, code: codeDup }), 0o755);
      const rDup = await t.exec(['/clone-ptid']);
      assert.deepEqual([rDup.code, rDup.signal], [0, null]);

      // Part 2: parent tries to tamper with child's block + 0x440 right after clone(); CODE_EPOCH & CODE_LOCK must stay 0.
      const BLOCK_CLONE_OFF = 0x440;
      const codeTamper: number[] = [
        movz(0, 0), movz(1, 1, 16), movz(2, 3), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        addI(19, 0, 0),
        movz(0, 0), movz(1, 5, 16), movz(2, 3), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        addI(21, 0, 0), movz(1, 5, 16), movz(8, 215), svc(),
        ...mov32(0, CLONE_BASE), addI(1, 19, 0x800), movz(2, 0), movz(3, 0), movz(4, 0), movz(8, 220), svc(),
        cbnz(0, 6),
        movz(9, 1), strW(9, 19, 0x200), movz(0, 0), movz(8, 93), svc(),
        ...mov32(9, 0x100000 | 0x1000000), strW(9, 21, BLOCK_CLONE_OFF),
        movz(9, CODE_EPOCH), strW(9, 21, BLOCK_CLONE_OFF + 4),
        movz(9, CODE_LOCK), strW(9, 21, BLOCK_CLONE_OFF + 8),
        movz(9, 0), strX(9, 19, 0x100), ...mov32(9, 5_000_000), strX(9, 19, 0x108),
        ldrW(9, 19, 0x200), cbnz(9, 6),
        addI(0, 19, 0x100), movz(1, 0), movz(8, 101), svc(),
        bRel(-6),
        movz(0, 0), movz(8, 94), svc(),
      ];
      let seenEpoch = -1;
      let seenLock = -1;
      const origRelease = t.kernel.memoryPool.release.bind(t.kernel.memoryPool);
      t.kernel.memoryPool.release = (mem, ...rest) => {
        const dv = new DataView(mem.buffer);
        seenEpoch = dv.getUint32(CODE_EPOCH, true);
        seenLock = dv.getUint32(CODE_LOCK, true);
        return origRelease(mem, ...rest);
      };
      t.kernel.writeFile('/clone-tamper', tinyElf({ vaddr: 0x400000, code: codeTamper }), 0o755);
      const rTamper = await t.exec(['/clone-tamper']);
      assert.deepEqual([rTamper.code, rTamper.signal, seenEpoch, seenLock], [0, null, 0, 0]);
    } finally {
      t.stop();
    }
  });

  it('non-page-multiple mmap(MAP_FIXED) and munmap invalidate translated code across the whole page', async () => {
    const t = boot({ kernel: { arm64: true } });
    try {
      // MAP_FIXED with len = 1 zeroes the whole page (including P + 0x100): calling P + 0x100 must SIGILL, not return stale 42.
      const codeMapFixed: number[] = [
        movz(0, 0), movz(1, 4096), movz(2, 7), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        addI(19, 0, 0),
        ...mov32(9, 0x52800540), strW(9, 19, 0x100), // mov w0, #42
        ...mov32(9, 0xd65f03c0), strW(9, 19, 0x104), // ret
        addI(22, 19, 0x100),
        movz(21, 1500),
        blr(22), subsI(21, 21, 1), bCond(1, -2),     // b.ne -2
        addI(0, 19, 0), movz(1, 1), movz(2, 7), movz(3, 0x32), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        blr(22),
        movz(8, 94), svc(),
      ];
      t.kernel.writeFile('/mapfixed-1', tinyElf({ vaddr: 0x400000, code: codeMapFixed }), 0o755);
      const rFixed = await t.exec(['/mapfixed-1']);
      assert.equal(rFixed.signal, A.SIG.ILL);

      // munmap(P, 1) unmaps the whole page; a fresh non-MAP_FIXED mmap reuses P, writes mov w0,#99; ret at P+0x100 and must run 99.
      const codeMunmap: number[] = [
        movz(0, 0), movz(1, 4096), movz(2, 7), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        addI(19, 0, 0),
        ...mov32(9, 0x52800540), strW(9, 19, 0x100), // mov w0, #42
        ...mov32(9, 0xd65f03c0), strW(9, 19, 0x104), // ret
        addI(22, 19, 0x100),
        movz(21, 1500),
        blr(22), subsI(21, 21, 1), bCond(1, -2),
        addI(0, 19, 0), movz(1, 1), movz(8, 215), svc(), // munmap(P, 1)
        movz(0, 0), movz(1, 4096), movz(2, 7), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        addI(19, 0, 0),
        ...mov32(9, 0x52800c60), strW(9, 19, 0x100), // mov w0, #99
        ...mov32(9, 0xd65f03c0), strW(9, 19, 0x104), // ret
        addI(22, 19, 0x100),
        blr(22),
        movz(8, 94), svc(),
      ];
      t.kernel.writeFile('/munmap-1', tinyElf({ vaddr: 0x400000, code: codeMunmap }), 0o755);
      const rUnmap = await t.exec(['/munmap-1']);
      assert.deepEqual([rUnmap.code, rUnmap.signal], [99, null]);
    } finally {
      t.stop();
    }
  });

  it('EXIT_UNDEFINED on a page freshly grown by another thread refreshes views and delivers SIGILL instead of trapping', async () => {
    const t = boot({ kernel: { arm64: true, threadReserveBytes: 0 } });
    try {
      const CLONE_BASE = 0x100 | 0x200 | 0x400 | 0x800 | 0x10000 | 0x40000;
      const code: number[] = [
        // 0..8: control & child-stack page
        movz(0, 0), movz(1, 1, 16), movz(2, 3), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        addI(19, 0, 0),
        // 9..16: install SIGILL handler (adr patched below)
        0,
        strX(9, 19, 0),
        movz(0, A.SIG.ILL), addI(1, 19, 0), movz(2, 0), movz(3, 8), movz(8, 134), svc(),
        // 17..25: spawn child thread
        ...mov32(0, CLONE_BASE), addI(1, 19, 0x800), movz(2, 0), movz(3, 0), movz(4, 0), movz(8, 220), svc(),
        cbnz(0, 0), // patched to parent offset
      ];
      const adrIdx = 9;
      const cbnzIdx = code.length - 1;
      // child: mmap 4 MiB (grows WebAssembly.Memory past parent's cached cpu.dv), publish top page address, exit thread
      code.push(
        movz(0, 0), movz(1, 0x40, 16), movz(2, 7), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
        movz(11, 0x3f, 16),
        u(0x8b0b0000), // add x0, x0, x11 (near top of newly grown 4 MiB mapping)
        addI(10, 19, 0x200),
        stlr(0, 10),
        movz(0, 0), movz(8, 93), svc(),
      );
      const parentIdx = code.length;
      code[cbnzIdx] = cbnz(0, parentIdx - cbnzIdx);
      // parent: spin with NO syscalls until child publishes the grown page, then jump straight into 0x00000000 (UDF #0)
      code.push(
        addI(10, 19, 0x200),
        ldar(9, 10),
        cbz(9, -1),
        br(9),
      );
      const handlerIdx = code.length;
      code[adrIdx] = adr(9, (handlerIdx - adrIdx) * 4);
      // SIGILL handler: exit_group(77)
      code.push(movz(0, 77), movz(8, 94), svc());

      t.kernel.writeFile('/grown-ill', tinyElf({ vaddr: 0x400000, code }), 0o755);
      const r = await t.exec(['/grown-ill']);
      assert.deepEqual([r.code, r.signal], [77, null]);
    } finally {
      t.stop();
    }
  });

  it('close_range(436), get_mempolicy(236), rt_sigqueueinfo(138), execveat(281) and pidfd_open(434)', async () => {
    const movn = (rd: number, imm: number, shift = 0): number => u(0x92800000 | ((shift >> 4) << 21) | ((imm & 0xffff) << 5) | rd);
    const cmpI = (rn: number, imm: number): number => u(0xf100001f | ((imm & 0xfff) << 10) | (rn << 5));
    const cmnI = (rn: number, imm: number): number => u(0xb100001f | ((imm & 0xfff) << 10) | (rn << 5));
    const strB = (rt: number, rn: number, off: number): number => u(0x39000000 | ((off & 0xfff) << 10) | (rn << 5) | rt);
    const ldrX = (rt: number, rn: number, off = 0): number => u(0xf9400000 | (((off >> 3) & 0xfff) << 10) | (rn << 5) | rt);
    const ret = (): number => 0xd65f03c0;
    const failIfNe = (rn: number, imm: number, code: number): number[] => [cmpI(rn, imm), bCond(0, 4), movz(0, code), movz(8, 94), svc()];
    const failIfNotNeg = (rn: number, errno: number, code: number): number[] => [cmnI(rn, errno), bCond(0, 4), movz(0, code), movz(8, 94), svc()];
    const failIfLt0 = (rn: number, code: number): number[] => [cmpI(rn, 0), bCond(0xa, 4), movz(0, code), movz(8, 94), svc()];
    const writeCstr = (baseReg: number, off: number, text: string): number[] => {
      const out: number[] = [];
      for (let i = 0; i < text.length; i++) out.push(movz(9, text.charCodeAt(i)), strB(9, baseReg, off + i));
      out.push(movz(9, 0), strB(9, baseReg, off + text.length));
      return out;
    };

    for (const [engine, option] of ENGINES) {
      const t = boot({ kernel: { arm64: option } });
      try {
        t.kernel.mkdirp('/a64');
        // 1. close_range(436): validation, CLOSE_RANGE_CLOEXEC, closing to ~0U without touching < first.
        const codeCloseRange: number[] = [
          // dup(0) x3 -> x20, x21, x22 (fds 3, 4, 5)
          movz(0, 0), movz(8, 23), svc(), addI(20, 0, 0),
          movz(0, 0), movz(8, 23), svc(), addI(21, 0, 0),
          movz(0, 0), movz(8, 23), svc(), addI(22, 0, 0),
          // first > last -> -EINVAL
          movz(0, 10), movz(1, 5), movz(2, 0), movz(8, 436), svc(),
          ...failIfNotNeg(0, E.INVAL, 1),
          // unknown flag -> -EINVAL
          addI(0, 20, 0), addI(1, 21, 0), movz(2, 0x100), movz(8, 436), svc(),
          ...failIfNotNeg(0, E.INVAL, 2),
          // CLOSE_RANGE_CLOEXEC(4) on [x20, x21]
          addI(0, 20, 0), addI(1, 21, 0), movz(2, 4), movz(8, 436), svc(),
          ...failIfNe(0, 0, 3),
          addI(0, 20, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNe(0, A.FD_CLOEXEC, 4),
          addI(0, 21, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNe(0, A.FD_CLOEXEC, 5),
          addI(0, 22, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNe(0, 0, 6),
          // close_range(x20, ~0U, 0)
          addI(0, 20, 0), ...mov32(1, 0xffffffff), movz(2, 0), movz(8, 436), svc(),
          ...failIfNe(0, 0, 7),
          addI(0, 20, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNotNeg(0, E.BADF, 8),
          addI(0, 21, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNotNeg(0, E.BADF, 9),
          addI(0, 22, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNotNeg(0, E.BADF, 10),
          movz(0, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNe(0, 0, 11),
          movz(0, 0), movz(8, 94), svc(),
        ];
        t.kernel.writeFile('/a64/t-close-range', tinyElf({ vaddr: 0x400000, code: codeCloseRange }), 0o755);
        const rCr = await t.exec(['/a64/t-close-range']);
        assert.deepEqual([rCr.code, rCr.signal], [0, null], `close_range (${engine})`);

        // 2. get_mempolicy(236): MPOL_F_MEMS_ALLOWED, MPOL_DEFAULT, MPOL_F_NODE|MPOL_F_ADDR, errors.
        const codeMempol: number[] = [
          movz(0, 0), movz(1, 4096), movz(2, 3), movz(3, 0x22), movn(4, 0), movz(5, 0), movz(8, 222), svc(),
          addI(19, 0, 0),
          movz(9, 0x77), strW(9, 19, 0),
          movz(9, 0x55), strX(9, 19, 16),
          // get_mempolicy(NULL, mask, 64, NULL, MPOL_F_MEMS_ALLOWED=4)
          movz(0, 0), addI(1, 19, 16), movz(2, 64), movz(3, 0), movz(4, 4), movz(8, 236), svc(),
          ...failIfNe(0, 0, 1),
          ldrX(9, 19, 16), ...failIfNe(9, 1, 2),
          ldrW(9, 19, 0), ...failIfNe(9, 0x77, 3),
          // get_mempolicy(&mode, mask, 64, NULL, 0) -> mode=0, mask=0
          movz(9, 0x77), strW(9, 19, 0),
          movz(9, 0x55), strX(9, 19, 16),
          addI(0, 19, 0), addI(1, 19, 16), movz(2, 64), movz(3, 0), movz(4, 0), movz(8, 236), svc(),
          ...failIfNe(0, 0, 4),
          ldrW(9, 19, 0), ...failIfNe(9, 0, 5),
          ldrX(9, 19, 16), ...failIfNe(9, 0, 6),
          // get_mempolicy(&mode, NULL, 0, &dummy, MPOL_F_NODE|MPOL_F_ADDR=3) -> mode=0
          movz(9, 0x77), strW(9, 19, 0),
          addI(0, 19, 0), movz(1, 0), movz(2, 0), addI(3, 19, 64), movz(4, 3), movz(8, 236), svc(),
          ...failIfNe(0, 0, 7),
          ldrW(9, 19, 0), ...failIfNe(9, 0, 8),
          // bad flag -> -EINVAL; low pointer -> -EFAULT
          addI(0, 19, 0), movz(1, 0), movz(2, 0), movz(3, 0), movz(4, 8), movz(8, 236), svc(),
          ...failIfNotNeg(0, E.INVAL, 9),
          movz(0, 0x8000), movz(1, 0), movz(2, 0), movz(3, 0), movz(4, 0), movz(8, 236), svc(),
          ...failIfNotNeg(0, E.FAULT, 10),
          movz(0, 0), movz(8, 94), svc(),
        ];
        t.kernel.writeFile('/a64/t-mempol', tinyElf({ vaddr: 0x400000, code: codeMempol }), 0o755);
        const rMp = await t.exec(['/a64/t-mempol']);
        assert.deepEqual([rMp.code, rMp.signal], [0, null], `get_mempolicy (${engine})`);

        // 3. rt_sigqueueinfo(138): delivers SIGUSR1 to self, rejects spoofed si_code to pid 1 with EPERM, missing pid with ESRCH.
        const codeSigq: number[] = [
          movz(0, 0), movz(1, 4096), movz(2, 3), movz(3, 0x22), movn(4, 0), movz(5, 0), movz(8, 222), svc(),
          addI(19, 0, 0),
        ];
        const sigAdrIdx = codeSigq.length;
        codeSigq.push(
          0, // patched: adr x9, handler
          strX(9, 19, 0),
          movz(0, A.SIG.USR1), addI(1, 19, 0), movz(2, 0), movz(3, 8), movz(8, 134), svc(),
          ...failIfNe(0, 0, 1),
          // siginfo at x19+0x100: si_code = -1 (SI_QUEUE)
          movn(9, 0), strW(9, 19, 0x108),
          movz(8, 172), svc(), addI(20, 0, 0), // getpid -> x20
          addI(0, 20, 0), movz(1, A.SIG.USR1), addI(2, 19, 0x100), movz(8, 138), svc(),
          ...failIfNe(0, 0, 2),
          // handler must have written 42 to [x19+0x200]
          ldrW(9, 19, 0x200), ...failIfNe(9, 42, 3),
          // missing pid with SI_QUEUE -> -ESRCH
          ...mov32(0, 999999), movz(1, 0), addI(2, 19, 0x100), movz(8, 138), svc(),
          ...failIfNotNeg(0, E.SRCH, 4),
          // another process (pid 1) with si_code=0 -> -EPERM
          movz(9, 0), strW(9, 19, 0x108),
          movz(0, 1), movz(1, 0), addI(2, 19, 0x100), movz(8, 138), svc(),
          ...failIfNotNeg(0, E.PERM, 5),
          movz(0, 0), movz(8, 94), svc(),
        );
        const handlerIdx = codeSigq.length;
        codeSigq[sigAdrIdx] = adr(9, (handlerIdx - sigAdrIdx) * 4);
        codeSigq.push(movz(9, 42), strW(9, 19, 0x200), ret());
        t.kernel.writeFile('/a64/t-sigq', tinyElf({ vaddr: 0x400000, code: codeSigq }), 0o755);
        const rSq = await t.exec(['/a64/t-sigq']);
        assert.deepEqual([rSq.code, rSq.signal], [0, null], `rt_sigqueueinfo (${engine})`);

        // 4. execveat(281): relative via dirfd, AT_EMPTY_PATH (fexecve), AT_SYMLINK_NOFOLLOW -> ELOOP, bad flags -> EINVAL.
        t.kernel.writeFile('/a64/exec-target', tinyElf({ vaddr: 0x400000, code: exitWith(42) }), 0o755);
        t.kernel.symlink('/a64/exec-target', '/a64/exec-link');
        const codeExecDir: number[] = [
          movz(0, 0), movz(1, 4096), movz(2, 3), movz(3, 0x22), movn(4, 0), movz(5, 0), movz(8, 222), svc(),
          addI(19, 0, 0),
          ...writeCstr(19, 0, '/a64'),
          ...writeCstr(19, 32, 'exec-target'),
          addI(9, 19, 32), strX(9, 19, 64), movz(9, 0), strX(9, 19, 72), // argv = ["exec-target", NULL]
          // openat(AT_FDCWD, "/a64", O_RDONLY|O_DIRECTORY(0x4000 on arm64), 0)
          movn(0, 99), addI(1, 19, 0), movz(2, 0x4000), movz(3, 0), movz(8, 56), svc(),
          ...failIfLt0(0, 1),
          // execveat(dirfd, "exec-target", argv, NULL, 0)
          addI(1, 19, 32), addI(2, 19, 64), movz(3, 0), movz(4, 0), movz(8, 281), svc(),
          movz(0, 2), movz(8, 94), svc(),
        ];
        t.kernel.writeFile('/a64/t-exec-dir', tinyElf({ vaddr: 0x400000, code: codeExecDir }), 0o755);
        assert.deepEqual([(await t.exec(['/a64/t-exec-dir'])).code], [42], `execveat dirfd (${engine})`);

        const codeExecEmpty: number[] = [
          movz(0, 0), movz(1, 4096), movz(2, 3), movz(3, 0x22), movn(4, 0), movz(5, 0), movz(8, 222), svc(),
          addI(19, 0, 0),
          ...writeCstr(19, 0, '/a64/exec-target'),
          ...writeCstr(19, 32, ''),
          ...writeCstr(19, 48, '/a64/exec-link'),
          addI(9, 19, 0), strX(9, 19, 80), movz(9, 0), strX(9, 19, 88),
          // bad flags -> -EINVAL
          movn(0, 99), addI(1, 19, 0), addI(2, 19, 80), movz(3, 0), movz(4, 0x9999), movz(8, 281), svc(),
          ...failIfNotNeg(0, E.INVAL, 1),
          // AT_SYMLINK_NOFOLLOW on symlink -> -ELOOP
          movn(0, 99), addI(1, 19, 48), addI(2, 19, 80), movz(3, 0), movz(4, A.AT_SYMLINK_NOFOLLOW), movz(8, 281), svc(),
          ...failIfNotNeg(0, E.LOOP, 2),
          // openat(AT_FDCWD, "/a64/exec-target", O_RDONLY|O_CLOEXEC(0x80000), 0)
          movn(0, 99), addI(1, 19, 0), ...mov32(2, 0x80000), movz(3, 0), movz(8, 56), svc(),
          ...failIfLt0(0, 3),
          // execveat(binfd, "", argv, NULL, AT_EMPTY_PATH=0x1000)
          addI(1, 19, 32), addI(2, 19, 80), movz(3, 0), movz(4, A.AT_EMPTY_PATH), movz(8, 281), svc(),
          movz(0, 4), movz(8, 94), svc(),
        ];
        t.kernel.writeFile('/a64/t-exec-empty', tinyElf({ vaddr: 0x400000, code: codeExecEmpty }), 0o755);
        assert.deepEqual([(await t.exec(['/a64/t-exec-empty'])).code], [42], `execveat AT_EMPTY_PATH (${engine})`);

        // 5. pidfd_open(434): opens CLOEXEC pidfd for self, rejects bad pid/flags.
        const codePidfd: number[] = [
          movz(0, 0), movz(1, 0), movz(8, 434), svc(),
          ...failIfNotNeg(0, E.INVAL, 1),
          ...mov32(0, 999999), movz(1, 0), movz(8, 434), svc(),
          ...failIfNotNeg(0, E.SRCH, 2),
          movz(8, 172), svc(), addI(20, 0, 0), // getpid
          addI(0, 20, 0), movz(1, 1), movz(8, 434), svc(),
          ...failIfNotNeg(0, E.INVAL, 3),
          addI(0, 20, 0), movz(1, 0), movz(8, 434), svc(),
          ...failIfLt0(0, 4),
          addI(21, 0, 0),
          addI(0, 21, 0), movz(1, A.F_GETFD), movz(2, 0), movz(8, 25), svc(),
          ...failIfNe(0, A.FD_CLOEXEC, 5),
          addI(0, 21, 0), movz(8, 57), svc(),
          ...failIfNe(0, 0, 6),
          movz(0, 0), movz(8, 94), svc(),
        ];
        t.kernel.writeFile('/a64/t-pidfd', tinyElf({ vaddr: 0x400000, code: codePidfd }), 0o755);
        const rPf = await t.exec(['/a64/t-pidfd']);
        assert.deepEqual([rPf.code, rPf.signal], [0, null], `pidfd_open (${engine})`);

        // None of the five syscalls should log "not implemented".
        assert.deepEqual(t.logs.filter((l) => /not implemented/.test(l)), [], `unexpected logs (${engine})`);
      } finally {
        t.stop();
      }
    }
  });

  it('large PROT_NONE reservations (400 MiB and 1200 MiB) do not cause WorkerPool to kill workers on subsequent forks', async () => {
    const reserveElf = (mib: number): Uint8Array =>
      tinyElf({
        vaddr: 0x400000,
        code: [
          // mmap(0, mib << 20, PROT_NONE(0), MAP_PRIVATE|MAP_ANONYMOUS(0x22), -1, 0)
          movz(0, 0), ...mov32(1, mib << 20), movz(2, 0), movz(3, 0x22), u(0x92800004), movz(5, 0), movz(8, 222), svc(),
          movz(0, 0), movz(8, 94), svc(),
        ],
      });
    // Forks `count` times (clone(SIGCHLD) + wait4) and exits 0.
    const forkLoopElf = (count: number): Uint8Array =>
      tinyElf({
        vaddr: 0x400000,
        code: [
          movz(19, count),
          // loop (index 1):
          movz(0, 17), movz(1, 0), movz(2, 0), movz(3, 0), movz(4, 0), movz(8, 220), svc(),
          cbnz(0, 4),
          movz(0, 0), movz(8, 94), svc(), // child: exit_group(0)
          // parent (index 12): wait4(pid, 0, 0, 0)
          movz(1, 0), movz(2, 0), movz(3, 0), movz(8, 260), svc(),
          subsI(19, 19, 1),
          bCond(1, -17), // b.ne loop
          movz(0, 0), movz(8, 94), svc(),
        ],
      });

    // Case 1: 400 MiB PROT_NONE (> 256 MiB pinnedBytes, 2 x ~406 MiB <= 1 GiB LARGE_POOL_BYTES) -> routed to large slots.
    {
      const t = boot({ kernel: { arm64: true } });
      try {
        t.kernel.mkdirp('/a64');
        t.kernel.writeFile('/a64/res400', reserveElf(400), 0o755);
        t.kernel.writeFile('/a64/fork20', forkLoopElf(20), 0o755);
        const rRes = await t.exec(['/a64/res400'], { timeoutMs: 30000 });
        assert.equal(rRes.code, 0, rRes.stderr);
        assert.equal(t.kernel.memoryPool.largeMemories().length, 1, '400 MiB PROT_NONE must be in large slots');
        const w0 = t.kernel.workers.stats();
        const rFork = await t.exec(['/a64/fork20'], { timeoutMs: 30000 });
        assert.equal(rFork.code, 0, rFork.stderr);
        const w1 = t.kernel.workers.stats();
        assert.equal(w1.ended - w0.ended, 0, `expected 0 worker terminations after 400 MiB PROT_NONE: ${JSON.stringify({ w0, w1 })}`);
        assert.ok(w1.reused - w0.reused >= 18, `expected high worker reuse: ${JSON.stringify({ w0, w1 })}`);
        t.kernel.memoryPool.dropLarge();
        assert.equal(t.kernel.memoryPool.largeMemories().length, 0, 'dropLarge() must clear 400 MiB PROT_NONE slots');
      } finally {
        t.stop();
      }
    }

    // Case 2: 1200 MiB PROT_NONE (> 1 GiB LARGE_POOL_BYTES, Go heap shape) -> dropped on exit, subsequent forks stay small & reuse workers.
    {
      const t = boot({ kernel: { arm64: true } });
      try {
        t.kernel.mkdirp('/a64');
        t.kernel.writeFile('/a64/res1200', reserveElf(1200), 0o755);
        t.kernel.writeFile('/a64/fork20', forkLoopElf(20), 0o755);
        const rRes = await t.exec(['/a64/res1200'], { timeoutMs: 30000 });
        assert.equal(rRes.code, 0, rRes.stderr);
        assert.equal(t.kernel.memoryPool.stats.pooled, 0, '>1 GiB PROT_NONE memory must not be pooled');
        assert.equal(t.kernel.memoryPool.largeMemories().length, 0);
        // Warm run cleans up any worker that held the dropped 1200 MiB memory; second run must have 0 ended and full reuse.
        assert.equal((await t.exec(['/a64/fork20'], { timeoutMs: 30000 })).code, 0);
        const w0 = t.kernel.workers.stats();
        assert.equal((await t.exec(['/a64/fork20'], { timeoutMs: 30000 })).code, 0);
        const w1 = t.kernel.workers.stats();
        assert.equal(w1.ended - w0.ended, 0, `expected 0 worker terminations on second fork loop: ${JSON.stringify({ w0, w1 })}`);
        assert.ok(w1.reused - w0.reused >= 20, `expected full worker reuse: ${JSON.stringify({ w0, w1 })}`);
        assert.ok(w1.pinnedMiB < 64, `subsequent forks must stay on small memory, got pinnedMiB=${w1.pinnedMiB}`);
      } finally {
        t.stop();
      }
    }
  });
});

describe('AArch64 programs: off by default', () => {
  let t: TestKernel;
  before(() => {
    t = bootArm64();
  });
  after(() => t.stop());

  it('an AArch64 executable is not executable without the option', async () => {
    await assert.rejects(() => t.exec(['/a64/hello']), /ENOEXEC/);
    const r = await t.exec(['sh', '-c', '/a64/hello; echo rc=$?']);
    assert.match(r.stdout, /rc=126\n$/);
  });
});

// The same BusyBox applets statically linked and dynamically linked (musl's ld.so loads the program and is its C library).
const BUSYBOXES: [string, string, string][] = [
  ['static', BUSYBOX, 'demo/apps/arm64/busybox'],
  ['dynamically linked', join(ALPINE, 'bin', 'busybox'), 'demo/apps/arm64/alpine'],
];

for (const [engine, option] of ENGINES) for (const [linked, file, fetched] of BUSYBOXES) {
  describe(`AArch64 BusyBox, ${linked}, ${engine}`, { skip: existsSync(file) ? false : `${fetched} is not there (${FETCH})` }, () => {
    let t: TestKernel;
    const ENV = { PATH: '/a64/bb:/bin', HOME: '/root' };
    const sh = (script: string, stdin?: string) => t.exec(['/a64/bb/sh', '-c', script], { env: ENV, cwd: '/root', stdin, timeoutMs: 60000 });

    before(async () => {
      t = bootArm64(option);
      t.kernel.mkdirp('/a64/bb');
      installFile(t.kernel, file, '/a64/bb/busybox');
      if (file !== BUSYBOX) installLibraries(t);
      for (const applet of ['sh', 'echo', 'ls', 'cat', 'wc', 'tr', 'seq', 'awk', 'sed', 'sort', 'head', 'printf', 'yes', 'sleep', 'grep', 'mkdir', 'rm', 'stat', 'find', 'md5sum', 'expr', 'env']) {
        t.kernel.symlink('busybox', `/a64/bb/${applet}`);
      }
      t.kernel.mkdirp('/root/t/sub');
      t.kernel.writeFile('/root/t/fruits.txt', 'banana\napple\ncherry\n');
      t.kernel.writeFile('/root/t/sub/b.txt', 'b\n');
    });
    after(() => t.stop());

    const CHECKS: [name: string, script: string, expect: string | RegExp, stdin?: string][] = [
      ['echo', 'echo hi there', 'hi there\n'],
      ['ls', 'ls /root/t', 'fruits.txt\nsub\n'],
      ['ls -l', 'ls -l /root/t/fruits.txt', /^-rw-r--r-- +1 root +root +20 .* \/root\/t\/fruits.txt\n$/],
      ['sh -c: arithmetic and expansion', 'x=3; echo $((x*7)) ${x}abc', '21 3abc\n'],
      ['sh: pipes between processes', 'echo abc | tr a-z A-Z | cat', 'ABC\n'],
      ['sh: command substitution and loops', 'for i in $(seq 1 3); do echo n$i; done | wc -l', /^\s*3\n$/],
      ['sh: functions and exit status', 'f() { return 3; }; f; echo rc=$?', 'rc=3\n'],
      ['sh: redirection and a here-document', 'cat > /tmp/a64.txt <<EOF\nline $((1+1))\nEOF\ncat /tmp/a64.txt; rm /tmp/a64.txt', 'line 2\n'],
      ['sh: background job and wait', 'sleep 0.1 & wait $!; echo waited $?', 'waited 0\n'],
      ['sh: trap on exit', 'trap "echo trapped" EXIT; echo body', 'body\ntrapped\n'],
      ['sh: killed by a signal', 'sh -c "kill -TERM \\$\\$"; echo rc=$?', 'rc=143\n'],
      ['sh: SIGPIPE ends the writer', 'yes | head -1; echo rc=$?', 'y\nrc=0\n'],
      ['a program that makes no system call is ended by a signal', '/a64/threads sleep & sleep 0.2; kill -TERM $!; wait $!; echo rc=$?', 'rc=143\n'],
      ['stdin', 'cat', 'piped\n', 'piped\n'],
      ['stat, find, sort', 'stat -c "%s %F" /root/t/fruits.txt; find /root/t -name "*.txt" | sort', '20 regular file\n/root/t/fruits.txt\n/root/t/sub/b.txt\n'],
      ['awk: floating point', 'seq 1 5 | awk "{s+=\\$1} END {printf \\"%d %.3f\\\\n\\", s, s/3}"', '15 5.000\n'],
      ['printf: floating point', 'printf "%5.2f %e\\n" 3.14159 1234.5', ' 3.14 1.234500e+03\n'],
      ['sed, grep, expr', 'sed -n 2p /root/t/fruits.txt; grep -c an /root/t/fruits.txt; expr 6 \\* 7', 'apple\n1\n42\n'],
      ['md5sum', 'printf abc | md5sum', '900150983cd24fb0d6963f7d28e17f72  -\n'],
      ['runs a WebAssembly program, and that one an AArch64 one', '/bin/sh -c "/a64/bb/echo from wasm sh"; /bin/hello | head -1', 'from wasm sh\nhello from h5box\n'],
      ['uname -m', 'busybox uname -m', 'aarch64\n'],
    ];
    for (const [name, script, expect, stdin] of CHECKS) {
      it(name, async () => {
        const r = await sh(script, stdin);
        if (typeof expect === 'string') assert.equal(r.stdout, expect, r.stderr);
        else assert.match(r.stdout, expect, r.stderr);
      });
    }
  });
}

const GO_OUTPUT =
  'hello from go arm64 1\n' +
  'sums [0 500500 2001000 4501500 8002000 12502500 18003000 24503500]\n' +
  'list 2000 gc true\n' +
  'map 97 5390\n' +
  'sha256 852bfb1bba781710074a54affaa855dd3322221236e7ca6bb8a30cb19a87e7ef\n' +
  'slept true\n' +
  'recovered: runtime error: invalid memory address or nil pointer dereference\n' +
  'read "written by go\\n" <nil>\n' +
  'env from the box\n';

for (const [engine, option] of ENGINES) {
  describe(`AArch64 dynamically linked programs and Go, ${engine}`, { skip: existsSync(DEBIAN) && existsSync(ALPINE) ? false : `demo/apps/arm64/alpine and debian are not there (${FETCH})` }, () => {
    let t: TestKernel;
    const sh = (script: string) => t.exec(['/a64/dyn/busybox', 'sh', '-c', script], { env: { PATH: '/a64/gnu:/a64/dyn:/bin' }, cwd: '/root', timeoutMs: 60000 });

    before(() => {
      t = bootArm64(option);
      installLibraries(t);
      t.kernel.mkdirp('/a64/dyn');
      t.kernel.mkdirp('/a64/gnu');
      installFile(t.kernel, join(ALPINE, 'bin', 'busybox'), '/a64/dyn/busybox');
      installFile(t.kernel, join(ALPINE, 'usr', 'bin', 'openssl'), '/a64/dyn/openssl');
      installFile(t.kernel, join(FIXTURES, 'glibc-sig'), '/a64/gnu/glibc-sig');
      for (const name of ['ls', 'cat', 'sort', 'md5sum', 'date', 'false']) {
        const bin = join(DEBIAN, 'bin', name);
        installFile(t.kernel, existsSync(bin) ? bin : join(DEBIAN, 'usr', 'bin', name), `/a64/gnu/${name}`);
      }
      t.kernel.symlink('/lib/ld-musl-aarch64.so.1', '/a64/dyn/ldd');
      t.kernel.mkdirp('/root');
      t.kernel.writeFile('/root/fruits.txt', 'banana\napple\ncherry\n');
    });
    after(() => t.stop());

    it('glibc: GNU coreutils, with the libraries ld.so finds in /lib and /usr/lib', async () => {
      const r = await sh('ls -l /root/fruits.txt; sort /root/fruits.txt | cat; printf abc | md5sum; date -u -d @86400 +%F; false; echo rc=$?');
      assert.match(r.stdout, /^-rw-r--r-- 1 root root 20 .* \/root\/fruits.txt\napple\nbanana\ncherry\n900150983cd24fb0d6963f7d28e17f72  -\n1970-01-02\nrc=1\n$/, r.stderr);
    });

    it('glibc: pthread_cancel (deferred and async) cancels and joins a worker thread without deadlocking', async () => {
      const r = await t.exec(['/a64/gnu/glibc-sig', 'cancel'], { timeoutMs: 10000 });
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout, 'cancel: deferred=1 async=1 cleanup=110 ok=1\n');
    });

    it('glibc: multithreaded setuid returns and updates uid consistently across all threads', async () => {
      const r = await t.exec(['/a64/gnu/glibc-sig', 'setuid'], { timeoutMs: 10000 });
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout, 'setuid: rc=0 main=1000:1000 w0=1000:1000 w1=1000:1000 ok=1\n');
    });

    it('glibc: siginfo_t delivers si_code, si_pid, si_uid, 64-bit si_value, SIGCHLD, SIGSEGV, signalfd, sigtimedwait', async () => {
      const r = await t.exec(['/a64/gnu/glibc-sig', 'siginfo'], { timeoutMs: 10000 });
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout, 'siginfo: ok\n');
    });

    it('musl: openssl hashes and ciphers as a native one, and loads a provider it is asked for (dlopen)', async () => {
      const key = '-K 000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f -iv 0f0e0d0c0b0a09080706050403020100';
      const r = await sh(`printf abc | openssl dgst -sha256; printf "hello world" | openssl enc -aes-256-cbc -a ${key}; openssl list -provider legacy -providers | grep -c active`);
      assert.equal(r.stdout, 'SHA2-256(stdin)= ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\nfpqXEo7wtKRZNTE7CEMP2g==\n1\n', r.stderr);
    });

    it('musl: openssl advertises HWCAP SHA1/SHA2 by default (armcap=0x19), matches Node crypto on 256 KiB, and handles forced AES without SIGILL', async () => {
      const ver = await t.exec(['/a64/dyn/openssl', 'version', '-a'], { timeoutMs: 60000 });
      assert.equal(ver.code, 0, ver.stderr);
      assert.match(ver.stdout, /OPENSSL_armcap=0x19\b/, ver.stdout);

      const payload = Buffer.alloc(256 * 1024);
      for (let i = 0; i < payload.length; i++) payload[i] = (i * 131 + 17) & 0xff;
      t.kernel.mkdirp('/tmp');
      t.kernel.writeFile('/tmp/crypto-256k.bin', payload);
      const wantSha256 = `SHA2-256(/tmp/crypto-256k.bin)= ${createHash('sha256').update(payload).digest('hex')}\n`;
      const wantSha1 = `SHA1(/tmp/crypto-256k.bin)= ${createHash('sha1').update(payload).digest('hex')}\n`;

      const d256 = await t.exec(['/a64/dyn/openssl', 'dgst', '-sha256', '/tmp/crypto-256k.bin'], { timeoutMs: 60000 });
      assert.equal(d256.code, 0, d256.stderr);
      assert.equal(d256.stdout, wantSha256);

      const d1 = await t.exec(['/a64/dyn/openssl', 'dgst', '-sha1', '/tmp/crypto-256k.bin'], { timeoutMs: 60000 });
      assert.equal(d1.code, 0, d1.stderr);
      assert.equal(d1.stdout, wantSha1);

      const d256Ref = await t.exec(['/a64/dyn/openssl', 'dgst', '-sha256', '/tmp/crypto-256k.bin'], { env: { OPENSSL_armcap: '0' }, timeoutMs: 60000 });
      assert.equal(d256Ref.code, 0, d256Ref.stderr);
      assert.equal(d256Ref.stdout, wantSha256);

      // Force ARMv8 AES instructions (AESE/AESD/AESMC/AESIMC): must produce identical ciphertext and decrypt cleanly without SIGILL.
      const aesKey = '000102030405060708090a0b0c0d0e0f';
      const aesIv = '0f0e0d0c0b0a09080706050403020100';
      const plain = 'ARMv8 AES canonical check payload for encrypt and decrypt round-trip!';
      const encDefault = await t.exec(['/a64/dyn/openssl', 'enc', '-aes-128-cbc', '-a', '-K', aesKey, '-iv', aesIv], { stdin: plain, timeoutMs: 60000 });
      assert.equal(encDefault.code, 0, encDefault.stderr);
      const encHw = await t.exec(['/a64/dyn/openssl', 'enc', '-aes-128-cbc', '-a', '-K', aesKey, '-iv', aesIv], {
        env: { OPENSSL_armcap: '0x05' },
        stdin: plain,
        timeoutMs: 60000,
      });
      assert.equal(encHw.code, 0, encHw.stderr);
      assert.equal(encHw.stdout, encDefault.stdout);
      const decHw = await t.exec(['/a64/dyn/openssl', 'enc', '-aes-128-cbc', '-d', '-a', '-K', aesKey, '-iv', aesIv], {
        env: { OPENSSL_armcap: '0x05' },
        stdin: encHw.stdout,
        timeoutMs: 60000,
      });
      assert.equal(decHw.code, 0, decHw.stderr);
      assert.equal(decHw.stdout, plain);
    });

    it('musl: ld.so run by itself is ldd, and runs a program it is given', async () => {
      const r = await sh('ldd /a64/dyn/openssl; /lib/ld-musl-aarch64.so.1 /a64/dyn/busybox echo through ld.so');
      assert.match(r.stdout, /libssl\.so\.3 => \/usr\/lib\/libssl\.so\.3 \(0x[0-9a-f]+\)\n/);
      assert.match(r.stdout, /libcrypto\.so\.3 => \/usr\/lib\/libcrypto\.so\.3 \(0x[0-9a-f]+\)\n/);
      assert.match(r.stdout, /through ld\.so\n$/);
    });

    it('an interpreter that is not there is ENOENT; one that is not an AArch64 executable, ENOEXEC', async () => {
      // The program with another interpreter: the same length of path, put where its PT_INTERP has it.
      const bytes = new Uint8Array(readFileSync(join(ALPINE, 'bin', 'busybox')));
      const at = Buffer.from(bytes).indexOf('/lib/ld-musl-aarch64.so.1');
      assert.ok(at > 0);
      for (const [name, interp] of [['missing', '/lib/ld-none-aarch64.so.1'], ['text', '/lib/ld-text-aarch64.so.1']]) {
        bytes.set(Buffer.from(interp), at);
        t.kernel.writeFile(`/a64/dyn/${name}`, bytes, 0o755);
      }
      t.kernel.writeFile('/lib/ld-text-aarch64.so.1', 'not a program\n', 0o755);
      await assert.rejects(() => t.exec(['/a64/dyn/missing', 'true']), /ENOENT/);
      await assert.rejects(() => t.exec(['/a64/dyn/text', 'true']), /ENOEXEC/);
    });

    it('Go: goroutines on threads, the garbage collector, timers, preemption by signals, a recovered nil pointer', { skip: existsSync(GO_TEST) ? false : `demo/apps/arm64/go-test is not there (${FETCH} builds it with go)` }, async () => {
      installFile(t.kernel, GO_TEST, '/a64/go-test');
      const r = await t.exec(['/a64/go-test'], { env: { GO_TEST: 'from the box' }, timeoutMs: 60000 });
      assert.equal(r.stdout, GO_OUTPUT, r.stderr);
      assert.equal(r.code, 0);
    });
  });
}

// Interpreters as a distribution builds them (Alpine's musl packages): the code that runs is a real program's, not
// a test's. The same results with the code translated as interpreted, and as native builds of the same versions give
// (the Python lines are CPython 3.13's on x86-64; bash's and SQLite's, bash 5 and Python's sqlite3 on the host).
const PYTHON = `
import json, re, hashlib, zlib, decimal, struct, threading, os, sqlite3, math
d = [{"k": i, "v": i / 7, "s": "x" * (i % 5)} for i in range(3000)]
s = json.dumps(d)
print(len(s), hashlib.sha256(s.encode()).hexdigest()[:16], len(zlib.compress(s.encode(), 9)), json.loads(s)[2999]["v"])
print(sum(len(m.group()) for m in re.finditer(r"x{3,}", s)), re.sub(r"(\\d+)\\.(\\d)", r"\\2.\\1", "3.14 and 2.71"))
decimal.getcontext().prec = 40
print(decimal.Decimal(2).sqrt(), struct.pack("<dq", 1 / 3, -5).hex(), 3 ** 200 % 1000000007, math.fsum(1 / k for k in range(1, 10001)))
r = []
ts = [threading.Thread(target=lambda n=n: r.append(sum(i * i for i in range(n)))) for n in (10000, 20000)]
[t.start() for t in ts]; [t.join() for t in ts]
pid = os.fork()
if pid == 0: os._exit(7)
print(sorted(r), os.waitpid(pid, 0)[1] >> 8)
c = sqlite3.connect(":memory:")
print(c.execute("with recursive n(x) as (select 1 union all select x + 1 from n limit 1000) select sum(x), count(*), avg(x * 1.5) from n").fetchone())
`;
const INTERPRETERS: [string, string[], string | undefined, string][] = [
  [
    'python3: json, re, hashlib, zlib, decimal (libmpdec), threads, fork and sqlite3, its C extensions loaded with dlopen',
    ['/a64/dyn/python3', '-W', 'ignore', '-c', PYTHON],
    undefined,
    '139540 1a57cef08af6baf1 16161 428.42857142857144\n4200 1.34 and 7.21\n' +
      '1.414213562373095048801688724209698078570 555555555555d53ffbffffffffffffff 136318165 9.787606036044382\n' +
      '[333283335000, 2666466670000] 7\n(500500, 1000, 750.75)\n',
  ],
  [
    'lua: tables, sorting, floating point, string patterns',
    ['/a64/dyn/lua', '-e', 'local t = {} for i = 1, 20000 do t[i] = (i * 2654435761) % 4294967296 end table.sort(t) local s = 0 for i = 1, #t, 97 do s = s + t[i] end print(s) local x = 0.0 for i = 1, 100000 do x = x + math.sin(i) / i end print(string.format("%.12f", x), ("hello world"):rep(100):gsub("o w", "O_W"):len(), string.format("%q", 1/3), math.tointeger(2^53), 7 // 2, -7 % 3, 2^-1074)'],
    undefined,
    '444137414653\n1.070805652123\t1100\t0x1.5555555555555p-2\t9007199254740992\t3\t2\t4.9406564584125e-324\n',
  ],
  [
    'sqlite3: a recursive query',
    ['/a64/dyn/sqlite3'],
    "with recursive c(x) as (select 1 union all select x + 1 from c limit 20000) select count(*), sum(x * x), total(x / 3.0), max(hex(x)), group_concat(x % 7, '') filter (where x < 20) from c;",
    '20000|2666866670000|66670000.0|39393939|1234560123456012345\n',
  ],
  [
    'bash: arithmetic, associative arrays, expansions, regular expressions',
    ['/a64/dyn/bash', '-c', 'declare -A h; s=0; for ((i = 0; i < 3000; i++)); do h[$((i % 100))]=$i; s=$((s + i * i % 7)); done; echo $s ${#h[@]}; x=; for i in {1..500}; do x+=${i: -1}; done; echo ${#x} ${x:100:20}; printf \'%05d|%-6s|%x\\n\' 42 ab 255; a=(z y x w); echo "${a[@]^^}" "${a[*]:1:2}"; [[ abc123 =~ ^([a-z]+)([0-9]+)$ ]] && echo ${BASH_REMATCH[2]}${BASH_REMATCH[1]}'],
    undefined,
    '5999 100\n500 12345678901234567890\n00042|ab    |ff\nZ Y X W y x\n123abc\n',
  ],
];

for (const [engine, option] of ENGINES) {
  const python = join(ALPINE, 'usr', 'bin', 'python3.12');
  describe(`AArch64 interpreters from Alpine: python3, lua, sqlite3, bash, ${engine}`, { skip: existsSync(python) ? false : `${python} is not there (${FETCH})` }, () => {
    let t: TestKernel;
    before(() => {
      t = bootArm64(option);
      installLibraries(t);
      t.kernel.mkdirp('/a64/dyn');
      for (const [from, to] of [['usr/bin/python3.12', 'python3'], ['usr/bin/lua5.4', 'lua'], ['usr/bin/sqlite3', 'sqlite3'], ['bin/bash', 'bash']]) installFile(t.kernel, join(ALPINE, from), `/a64/dyn/${to}`);
    });
    after(() => t.stop());

    for (const [name, argv, stdin, want] of INTERPRETERS) {
      it(name, async () => {
        const r = await t.exec(argv, { stdin, timeoutMs: 120000 });
        assert.equal(r.stdout, want, r.stderr);
        assert.equal(r.code, 0);
      });
    }

    it('python3: hashlib sha256 and sha1 on 512 KiB match Node crypto', async () => {
      const unit = Buffer.alloc(1021);
      for (let i = 0; i < unit.length; i++) unit[i] = (i * 37 + 11) & 0xff;
      const buf = Buffer.concat(Array.from({ length: 512 }, () => unit));
      const want = `${createHash('sha256').update(buf).digest('hex')} ${createHash('sha1').update(buf).digest('hex')}\n`;
      const script = 'import hashlib; b = bytes((i * 37 + 11) & 255 for i in range(1021)) * 512; print(hashlib.sha256(b).hexdigest(), hashlib.sha1(b).hexdigest())';
      const r = await t.exec(['/a64/dyn/python3', '-S', '-c', script], { timeoutMs: 120000 });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, want);
    });
  });
}

describe('AArch64 dynamically linked programs: what is translated is translated once, the interpreter\'s code too', { skip: existsSync(ALPINE) ? false : `demo/apps/arm64/alpine is not there (${FETCH})` }, () => {
  let t: TestKernel;
  before(() => {
    t = bootArm64(true);
    installLibraries(t);
    t.kernel.mkdirp('/a64/dyn');
    installFile(t.kernel, join(ALPINE, 'bin', 'busybox'), '/a64/dyn/busybox');
    installFile(t.kernel, join(ALPINE, 'usr', 'bin', 'openssl'), '/a64/dyn/openssl');
  });
  after(() => t.stop());

  it('the processes after the first take what it translated of the program and of musl, compiled, and translate and compile nothing', async () => {
    const loop = ['/a64/dyn/busybox', 'sh', '-c', 'i=0; while [ $i -lt 3000 ]; do i=$((i+1)); done; echo $i'];
    const arm64 = async () => (await t.kernel.loader.load(t.kernel.hostCtx, t.kernel.hostCred, t.kernel.vfs.root, loop[0], loop, null)).image.descriptor.arm64!;
    const cache = async (): Promise<SharedArrayBuffer> => (await arm64()).cache!;
    assert.equal((await t.exec(loop)).stdout, '3000\n');
    const shared = await cache();
    const first = cacheRecords(shared).map((at) => new Int32Array(shared)[(at >> 2) + RECORD_HEAD]);
    assert.ok(first.length > 3, `${first.length} modules`);
    // musl is the interpreter, put past the program: the cache's code is both.
    const end = parseElf(new Uint8Array(readFileSync(join(ALPINE, 'bin', 'busybox')))).end;
    assert.ok(first.some((pc) => pc >= end) && first.some((pc) => pc < end), first.map((pc) => pc.toString(16)).join(' '));
    const modules = (await arm64()).modules!;
    await settled(() => modules.size === first.length);
    assert.equal(modules.size, first.length);
    const told = compiledTold(t);
    for (let i = 0; i < 2; i++) assert.equal((await t.exec(loop)).stdout, '3000\n');
    assert.equal(await cache(), shared);
    assert.equal(cacheRecords(shared).length, first.length);
    assert.equal(told.length, 0, 'no worker compiled one again');
  });

  it('an exec with arguments too large for the stack fails with E2BIG, and the shell that made it goes on', async () => {
    const r = await t.exec(['/a64/dyn/busybox', 'sh', '-c', 'set -- $(seq 1 40000); /a64/hello "$@"; echo rc=$?; exec /a64/hello "$@"; echo after']);
    assert.match(r.stderr, /Argument list too long/);
    assert.equal(r.stdout, 'rc=126\n');
    assert.equal(r.code, 126);
  });

  it('so do they of the libraries ld.so maps for the program: openssl hashes in libcrypto, translated once', async () => {
    const data = Buffer.alloc(1 << 20, 'abc');
    t.kernel.mkdirp('/root');
    t.kernel.writeFile('/root/data', data);
    const dgst = ['/a64/dyn/openssl', 'dgst', '-sha256', '/root/data'];
    const want = `SHA2-256(/root/data)= ${createHash('sha256').update(data).digest('hex')}\n`;
    const { image } = await t.kernel.loader.load(t.kernel.hostCtx, t.kernel.hostCred, t.kernel.vfs.root, dgst[0], dgst, null);
    const shared = image.descriptor.arm64!.cache!;
    assert.equal((await t.exec(dgst)).stdout, want);
    const first = cacheRecords(shared).map((at) => new Int32Array(shared)[(at >> 2) + RECORD_HEAD]);
    // The libraries are mapped past the image the memory starts with (the program and its interpreter).
    const end = image.initialPages * 65536;
    assert.ok(first.some((pc) => pc >= end), first.map((pc) => pc.toString(16)).join(' '));
    for (let i = 0; i < 2; i++) assert.equal((await t.exec(dgst)).stdout, want);
    assert.equal(cacheRecords(shared).length, first.length);
  });
});
