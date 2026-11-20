// A program built with the real C toolchain (tools/toolchain: LLVM with the
// WALI target and wali-musl) rather than freestanding C. The binary is
// committed, so this test needs no toolchain; see tests/programs/musl/hello.c.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, type TestKernel } from './helpers.ts';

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

  it('children of fork, vfork and posix_spawn that abort die of SIGABRT and leave the parent alone (as on Linux)', async () => {
    // posix_spawnp finds the program itself on PATH by argv[0].
    const r = await t.exec(['musl-spawn'], { env: { PATH: '/bin:/usr/bin' } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.stdout,
      [
        'fork: killed by SIGABRT',
        'vfork: killed by SIGABRT',
        'posix_spawn: killed by SIGABRT',
        'posix_spawn of a missing program: No such file or directory',
        'the parent was signalled 0 times',
        '',
      ].join('\n'),
    );
  });

  // --- dynamic loading (begin) ---
  it('starts a program that uses dlopen() before the runtime can load libraries: dlopen fails with a reason', async () => {
    const r = await t.exec(['musl-dl']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(
      r.stdout,
      [
        'dlopen: NULL',
        'other thread: dlerror (null)',
        'dlerror: libnothing.so: dynamic loading is not supported yet',
        'dlerror again: (null)',
        'dlopen(NULL): a handle',
        'dlsym: NULL, printf: dynamic loading is not supported yet',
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

  it("ignores a signal set to wali-musl's SIG_IGN (-2)", async () => {
    const r = await t.exec(['musl-hello', 'sigign']);
    assert.equal(r.signal, null, t.logs.join('\n'));
    assert.equal(r.stdout, 'SIGUSR1 ignored\n');
  });
});
