// A program built with the real C toolchain (tools/toolchain: LLVM with the
// WALI target and wali-musl) rather than freestanding C. The binary is
// committed, so this test needs no toolchain; see tests/programs/musl/hello.c.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installFile } from '../../src/node/index.ts';
import { PROGRAMS_DIR, boot, type TestKernel } from './helpers.ts';

describe('a program linked against wali-musl', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  it('runs stdio, malloc, errno, fcntl, pthreads, setjmp and fork from the libc', async () => {
    const r = await t.exec(['musl-hello', 'one', 'two']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.stdout,
      [
        'hello from musl: argc=3 argv[0]=musl-hello',
        'sizes: long=8 pointer=4',
        'env: HOME=/root',
        'malloc: big[1048575]=x small[999]="block 999" total=8890',
        'errno: open=-1 No such file or directory',
        'fcntl: F_DUPFD_CLOEXEC -> 10',
        'threads: counter=40000 sum=14',
        'setjmp: returned 42',
        'fork: child said "counter=40000" and exited with 7',
        '',
      ].join('\n'),
    );
  });

  // --- ffmpeg (begin) ---
  it('runs setjmp/longjmp lowered to WebAssembly exceptions (as libvpx is built), also in threads', async () => {
    const r = await t.exec(['musl-sjlj']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'longjmp(0) returns 102\nlongjmp(5) returns 502\nthreads 3145 3145\n');
  });
  // --- ffmpeg (end) ---

  it('fork, vfork and posix_spawn (file actions, signals, groups, errors, system, popen) print what Linux prints', async () => {
    // posix_spawnp finds the program itself on PATH by argv[0].
    const r = await t.exec(['musl-spawn'], { env: { PATH: '/bin:/usr/bin' }, timeoutMs: 30000 });
    assert.equal(r.code, 0, r.stderr + t.logs.join('\n'));
    assert.equal(r.stdout, readFileSync(join(PROGRAMS_DIR, '..', 'musl', 'spawn.expected'), 'utf8'));
  });

  // --- dynamic loading (begin) ---
  it('a program that uses dlopen(): errors per thread, dlopen(NULL) and dlsym of the libc, long double', async () => {
    // Linked with -rdynamic, it carries the whole libc (744 kB): not in the images, like the other dynamic-loading fixtures.
    installFile(t.kernel, join(PROGRAMS_DIR, 'dl', 'musl-dl.wasm'), '/bin/musl-dl');
    const r = await t.exec(['musl-dl']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.stdout,
      [
        'dlopen: NULL',
        'other thread: dlerror (null)',
        'dlerror: libnothing.so: cannot open shared object file: No such file or directory',
        'dlerror again: (null)',
        'dlopen(NULL): a handle',
        'dlsym: found, (null)',
        'dlsym with a bad handle: invalid library handle',
        "dlclose(NULL's handle): 0",
        'dlinfo: -1 dlinfo is not supported',
        'dladdr: 0',
        'long double: 1.18973e+4932 0.333333333333333333333333333333 1',
        '',
      ].join('\n'),
    );
    // The four imports are implemented: none of them is reported as missing.
    assert.ok(!t.logs.some((l) => l.includes('h5box_dl')), t.logs.join('\n'));
  });
  // --- dynamic loading (end) ---

  // --- pidfd, preadv2 (begin) ---
  it('pidfd_open, pidfd_send_signal, waitid(P_PIDFD), preadv2 and pwritev2 print what Linux prints (pidfd.c, run on a tmpfs there)', async () => {
    const r = await t.exec(['musl-pidfd', '/tmp'], { timeoutMs: 60000 });
    assert.equal(r.code, 0, r.stderr + t.logs.join('\n'));
    assert.equal(r.stdout, readFileSync(join(PROGRAMS_DIR, '..', 'musl', 'pidfd.expected'), 'utf8'));
  });
  // --- pidfd, preadv2 (end) ---

  it("ignores a signal set to wali-musl's SIG_IGN (-2)", async () => {
    const r = await t.exec(['musl-hello', 'sigign']);
    assert.equal(r.signal, null, t.logs.join('\n'));
    assert.equal(r.stdout, 'SIGUSR1 ignored\n');
  });

  it('delivers siginfo_t (kill, pthread_kill, sigqueue, SIGCHLD) and updates uid consistently across threads', async () => {
    const r = await t.exec(['musl-siginfo'], { timeoutMs: 10000 });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(
      r.stdout,
      [
        'kill: n=1 code=0 pid_ok=1 uid=0',
        'tkill: n=1 code=-6 pid_ok=1 uid=0',
        'sigqueue: rc=0 n=1 code=-1 pid_ok=1 val=0x13572468',
        'sigchld: n=1 code=1 pid_ok=1 uid=0 status=29',
        'mt-setuid: rc=0 main=1000:1000 w0=1000:1000 w1=1000:1000',
        '',
      ].join('\n'),
    );
  });
});
