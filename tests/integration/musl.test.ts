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

  it("ignores a signal set to wali-musl's SIG_IGN (-2)", async () => {
    const r = await t.exec(['musl-hello', 'sigign']);
    assert.equal(r.signal, null, t.logs.join('\n'));
    assert.equal(r.stdout, 'SIGUSR1 ignored\n');
  });
});
