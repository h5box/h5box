// JavaScript executables (kernel/loader.ts): processes without a linear
// memory, and the kernel calls made for them, spawn (posix_spawn) and
// wait_events (a cancellable epoll_wait), exercised by a small program
// bundled here with esbuild (jsexe-probe.ts). Needs neither demo/apps nor the
// Node.js runtime. They run only in a kernel booted with jsExecutables.

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import * as esbuild from 'esbuild';
import { SCRIPT_MAGIC } from '../../src/shared/jsexe.ts';
import { CH_HEADER_BYTES, CH_NR, CH_REQ_LEN, CH_STATE, ST_IDLE, ST_REQUEST, ST_RESPONSE } from '../../src/shared/channel.ts';
import { E } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';
import { boot, hasApp, type TestKernel } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));

describe('JavaScript executables', () => {
  let t: TestKernel;
  let probe: string;
  let probeBody: string;
  before(async () => {
    t = boot({ kernel: { jsExecutables: true } });
    const out = await esbuild.build({ entryPoints: [join(here, 'jsexe-probe.ts')], bundle: true, write: false, format: 'iife', target: 'es2022' });
    probeBody = out.outputFiles[0].text;
    probe = SCRIPT_MAGIC + probeBody;
    t.kernel.writeFile('/bin/probe', probe, 0o755);
    t.kernel.writeFile('/tmp/script', '#!/bin/probe args\n', 0o755);
  });
  after(() => t.stop());

  it('are not executable unless the kernel was booted with jsExecutables', async () => {
    const plain = boot();
    try {
      plain.kernel.writeFile('/bin/probe', probe, 0o755);
      await assert.rejects(plain.exec(['/bin/probe', 'args']), /EACCES/);
      const viaShell = await plain.exec(['sh', '-c', '/bin/probe args; echo status=$?']);
      assert.match(viaShell.stdout, /status=12[67]\n$/);
      assert.doesNotMatch(viaShell.stdout, /\["\/bin\/probe"/);
      // One of another format is refused the same way, not as a file that is no executable (ENOEXEC).
      plain.kernel.writeFile('/bin/probe-v1', `//h5box:jsexe 1\n${probeBody}`, 0o755);
      await assert.rejects(plain.exec(['/bin/probe-v1', 'args']), /EACCES/);
      if (hasApp('busybox')) {
        // BusyBox's shell runs what exec refuses with ENOEXEC as a shell script: not these.
        for (const file of ['/bin/probe', '/bin/probe-v1']) {
          const r = await plain.exec(['/usr/bin/busybox', 'sh', '-c', `${file} args; echo status=$?`]);
          assert.equal(r.stdout, 'status=126\n', `${file}: ${r.stderr}`);
        }
      }
    } finally {
      plain.stop();
    }
  });

  it('run as processes with arguments and an exit status, also through #!', async () => {
    const r = await t.exec(['/bin/probe', 'args', 'x']);
    assert.deepEqual([r.code, r.stdout], [7, '["/bin/probe","args","x"] true\n']);
    const viaShell = await t.exec(['sh', '-c', '/tmp/script y; echo status=$?']);
    assert.equal(viaShell.stdout, '["/bin/probe","args","/tmp/script","y"] true\nstatus=7\n');
  });

  it('start children with spawn', async () => {
    const r = await t.exec(['/bin/probe', 'spawn']);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split('\n');
    assert.equal(lines[0], 'echo: from child');
    assert.equal(lines[1], 'waited true status 0');
    assert.equal(lines[2], 'cwd: /tmp');
    assert.equal(lines[3], 'own group: true true');
    assert.equal(lines[4], 'missing: -2');
    assert.equal(lines[5], 'bad request: -22');
  });

  it('wait for events in a way a synchronous call or a signal ends', async () => {
    const r = await t.exec(['/bin/probe', 'wait']);
    assert.equal(r.stdout, 'cancelled with [] by the call, then /\ntimeout: []\nsignal: -4\n', r.stderr);
    assert.equal(r.code, 0);
  });

  it('rejects outdated //h5box:jsexe 1 executables with ENOEXEC and legacy tag-7 wire frames with EIO', async () => {
    // 1. Old-format //h5box:jsexe 1 artifact must fail explicitly with ENOEXEC rather than running with misaligned codec.
    t.kernel.writeFile('/bin/probe-v1', `//h5box:jsexe 1\n${probeBody}`, 0o755);
    await assert.rejects(t.exec(['/bin/probe-v1', 'args']), /ENOEXEC.*jsexe 2/);
    // What is wrong with it is in the kernel's log too: a shell or execve says no more than ENOEXEC.
    assert.ok(t.logs.some((l) => l.startsWith('[warn]') && l.includes('/bin/probe-v1') && l.includes('//h5box:jsexe 2')), t.logs.join('\n'));
    const viaShell = await t.exec(['sh', '-c', '/bin/probe-v1 args; echo status=$?']);
    assert.doesNotMatch(viaShell.stdout, /\["\/bin\/probe-v1"/);
    assert.doesNotMatch(viaShell.stdout, /status=0\n$/);

    // 2. Even if a peer with a mismatched codec sends legacy unaligned tag-7 K.write, the kernel rejects it with -EIO
    // (writing zero bytes) and encodes K.read replies with tag 11 so an old decoder fails fast instead of reading garbage.
    const logs: string[] = [];
    const logged = boot({ kernel: { jsExecutables: true, log: (_lvl, msg) => logs.push(msg) } });
    try {
      const legacyWire = `${SCRIPT_MAGIC}
const hdr = new Int32Array($h5box.channel, 0, ${CH_HEADER_BYTES} >> 2);
const data = new Uint8Array($h5box.channel, ${CH_HEADER_BYTES});
const dv = new DataView($h5box.channel, ${CH_HEADER_BYTES});
const db = new Int32Array($h5box.doorbell, 0, 1);
function send(nr, len) {
  hdr[${CH_NR}] = nr;
  hdr[${CH_REQ_LEN}] = len;
  Atomics.store(hdr, ${CH_STATE}, ${ST_REQUEST});
  Atomics.add(db, 0, 1);
  Atomics.notify(db, 0);
  while (Atomics.load(hdr, ${CH_STATE}) === ${ST_REQUEST}) Atomics.wait(hdr, ${CH_STATE}, ${ST_REQUEST});
  return Atomics.load(hdr, ${CH_STATE}) === ${ST_RESPONSE};
}
function done() {
  Atomics.store(hdr, ${CH_STATE}, ${ST_IDLE});
}
// Legacy unaligned tag-7 K.write(1, "HELLO_LEGACY\\n").
let p = 0;
data[p++] = 8; dv.setUint32(p, 2, true); p += 4;
data[p++] = 4; dv.setInt32(p, 1, true); p += 4;
data[p++] = 7;
const msg = new TextEncoder().encode('HELLO_LEGACY\\n');
dv.setUint32(p, msg.byteLength, true); p += 4;
data.set(msg, p); p += msg.byteLength;
const writeOk = send(${K.write}, p);
const writeTag = data[0];
const writeRes = dv.getInt32(1, true);
done();

// K.read(0, 8) on stdin -> kernel reply must start with tag 11 (aligned), not retired tag 7.
p = 0;
data[p++] = 8; dv.setUint32(p, 2, true); p += 4;
data[p++] = 4; dv.setInt32(p, 0, true); p += 4;
data[p++] = 4; dv.setInt32(p, 8, true); p += 4;
const readOk = send(${K.read}, p);
const readTag = data[0];
done();

// Exit 0 only when K.write returned -EIO (tag 4, value -${E.IO}) and K.read replied with tag 11.
const code = writeOk && writeTag === 4 && writeRes === -${E.IO} && readOk && readTag === 11 ? 0 : 1;
p = 0;
data[p++] = 8; dv.setUint32(p, 1, true); p += 4;
data[p++] = 4; dv.setInt32(p, code, true); p += 4;
send(${K.exit_group}, p);
`;
      logged.kernel.writeFile('/bin/legacy-wire', legacyWire, 0o755);
      const r = await logged.exec(['/bin/legacy-wire'], { stdin: 'ABCDEFGH' });
      assert.equal(r.code, 0, `expected legacy tag-7 rejected with -EIO and reply tag 11, logs=${JSON.stringify(logs)}`);
      assert.equal(r.stdout, '', 'legacy tag-7 K.write must not silently write any bytes');
      // Named by the call it was made for, which the kernel reads before its arguments.
      assert.ok(logs.some((l) => l.includes('in write: Error: corrupt syscall message (tag 7')), `expected kernel log for tag 7, got ${JSON.stringify(logs)}`);
    } finally {
      logged.stop();
    }
  });
});
