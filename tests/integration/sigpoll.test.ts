// Signals reach threads that make no system calls: the check that
// tools/prepare-wasm.mjs adds at loop headers (src/kernel/sigpoll.ts).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { prepareWasm } from '../../tools/prepare-wasm.mjs';
import { PROGRAMS_DIR, boot, hasApp, type Session, type TestKernel } from './helpers.ts';

describe('signals reach spinning threads', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  it('handlers, timers, siglongjmp, stop and continue, threads, fork, execve (tests/programs/spin.c)', async () => {
    const r = await t.exec(['spin']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of [
      /^handler: 20 signals to a spinning child, latency median \d+ us, max \d+ us$/m,
      /^setitimer: 10 ticks of 20 ms in \d+ ms$/m,
      /^alarm: 1 s in \d+ ms$/m,
      /^siglongjmp: 3 jumps out of a spin loop, mask restored$/m,
      /^longjmp: the signal stays blocked$/m,
      /^SIGSTOP: stopped a spinning child, SIGCONT resumed it$/m,
      /^SIGTSTP: stopped a spinning child, SIGCONT resumed it$/m,
      /^tgkill: 20 signals to a spinning thread, latency median \d+ us, max \d+ us; the sleeping one slept on$/m,
      /^kill: the spinning thread took the process's signal, the sleeping one blocks it$/m,
      /^execve: a handler of the new image interrupted its spin loop$/m,
    ]) {
      assert.match(r.stdout, line);
    }
    assert.match(r.stdout, /spin ok\n$/);
    for (const m of r.stdout.matchAll(/^(handler|tgkill): .*$/gm)) console.log(`# ${m[0]}`);
  });

  // ITIMER_VIRTUAL and ITIMER_PROF run on the kernel's CPU samples (kernel/acct.ts); tests/programs/itimer.c says why
  // the checks hold on a loaded machine.
  it('a CPU-time interval timer never expires before the time asked for (tests/programs/itimer.c)', async () => {
    const r = await t.exec(['itimer', 'early']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^early: 40 expiries, none before the time asked for/m);
    console.log(`# ${r.stdout.trim()}`);
  });

  it('a periodic CPU-time interval timer runs from its last expiry (tests/programs/itimer.c)', async () => {
    const r = await t.exec(['itimer', 'period']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^period: ITIMER_VIRTUAL every 25 ms, \d+ signals/m);
    assert.match(r.stdout, /^period: ITIMER_PROF every 25 ms, \d+ signals/m);
    for (const line of r.stdout.trim().split('\n')) console.log(`# ${line}`);
  });

  it('prepare-wasm upgrades a binary prepared before (Asyncify only) in place, once', async () => {
    // The committed musl-hello predates the signal poll: it runs without it
    // (tests/integration/musl.test.ts) and gains it here.
    const old = new Uint8Array(readFileSync(join(PROGRAMS_DIR, 'musl-hello.wasm')));
    const up = prepareWasm(old);
    assert.equal(up.changed, true);
    assert.match(up.reason, /^signal poll at \d+ loops$/);
    assert.deepEqual(prepareWasm(up.bytes), { bytes: up.bytes, changed: false, reason: 'already prepared' });
    t.kernel.writeFile('/bin/musl-hello-polled', up.bytes, 0o755);
    const r = await t.exec(['musl-hello-polled']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^threads: counter=40000 sum=14$/m);
    assert.match(r.stdout, /^setjmp: returned 42$/m);
    assert.match(r.stdout, /^fork: child said "counter=40000" and exited with 7$/m);
  });

  describe('on a terminal', () => {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const STEP = { timeout: 30000 };

    it('a program catches ^C in a spin loop', STEP, async () => {
      const s = await t.session(['sh']);
      await s.waitFor(/# /);
      s.send('spin until-int\r');
      await s.waitFor(/spinning until \^C\r\n/);
      await pause(200);
      s.send('\x03');
      await s.waitFor(/caught SIGINT in a spin loop\r\n/);
      await s.waitFor(/# /);
      s.send('exit\r');
      assert.equal(await s.exit, 0);
    });

    it('lua: ^C interrupts `while true do end` and returns to the prompt', { ...STEP, skip: !hasApp('lua') }, async () => {
      const s = await t.session(['/usr/bin/lua']);
      await s.waitFor(/> $/);
      s.send('while true do end\r');
      await pause(300);
      s.send('\x03');
      await s.waitFor(/interrupted![\s\S]*> $/);
      s.send('print(6 * 7)\r');
      await s.waitFor(/42\r\n> $/);
      s.send('os.exit(5)\r');
      assert.equal(await s.exit, 5 << 8);
    });

    /** ^C stops a loop in the shell itself; ^Z stops one in a child shell, fg resumes it. */
    const shellLoops = async (s: Session, shell: string): Promise<void> => {
      const prompt = /\$ $/;
      await s.waitFor(prompt);
      s.send('while :; do :; done\r');
      await pause(300);
      s.send('\x03');
      await s.waitFor(prompt);
      s.send('echo status=$?\r');
      await s.waitFor(/status=130\r\n\$ $/);
      s.send(`${shell} -c 'while :; do :; done'\r`);
      await pause(300);
      s.send('\x1a');
      await s.waitFor(/Stopped[^\n]*\n\$ $/);
      s.send('fg\r');
      await s.waitFor(/while :; do :; done/);
      await pause(300);
      s.send('\x03');
      await s.waitFor(prompt);
      // A kill by timeout(1) still ends such a loop.
      s.send(`/usr/bin/busybox timeout 1 ${shell} -c 'while :; do :; done'; echo timeout=$?\r`);
      await s.waitFor(/timeout=143\r\n\$ $/);
      s.send('exit\r');
      assert.equal(await s.exit, 0);
    };

    it('BusyBox ash: ^C, ^Z and fg with loops that make no system calls', { ...STEP, skip: !hasApp('busybox') }, async () => {
      await shellLoops(await t.session(['/usr/bin/busybox', 'sh', '-i'], { env: { PS1: '$ ' } }), '/usr/bin/busybox sh');
    });

    it('bash: ^C, ^Z and fg with loops that make no system calls', { ...STEP, skip: !hasApp('bash') || !hasApp('busybox') }, async () => {
      await shellLoops(await t.session(['/usr/bin/bash', '-i'], { env: { PS1: '$ ' } }), '/usr/bin/bash');
    });
  });
});
