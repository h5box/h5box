// wgpu, the Rust library (docs/webgpu.md "Rust"), where there is no GPU: in Node a process has no GPU worker
// (/dev/gpu), so wgpu-rs-triangle's gles backend gets EGL's failure. The program must hear that there is no
// adapter and exit, with the reason, and nothing may wait for an answer that cannot come.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';

const decoder = new TextDecoder();

describe('wgpu (Rust) without a GPU (Node: no GPU worker)', { skip: hasApp('wgpu-rs-triangle') ? false : 'needs wgpu-rs-triangle in demo/apps (tools/toolchain/rust/build-wgpu-rs.sh; the program package apps-g14)' }, () => {
  it('the gles backend gets no adapter, and says why (no /dev/gpu); the program exits 3, nothing hangs', async () => {
    const { buildImage } = await import('../../tools/mkimage.mjs');
    const { rootfsEntries } = await import('../../tools/mkrootfs.mjs');
    const logs: string[] = [];
    const { box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
    try {
      await box.mountImage(buildImage({ entries: await rootfsEntries({ appsDir: APPS_DIR, programs: ['busybox', 'wgpu-rs-triangle'] }), level: 0 }).image);
      await box.display.enable();
      let out = '';
      const t0 = performance.now();
      const code = await box.run('/usr/bin/wgpu-rs-triangle', ['--frames', '3'], {
        onStdout: (d) => (out += decoder.decode(d)),
        onStderr: (d) => (out += decoder.decode(d)),
      });
      assert.equal(code, 3, out);
      assert.ok(performance.now() - t0 < 20000, 'it does not wait for an answer that cannot come');
      assert.match(out, /^no-adapter /m);
      // h5box's EGL says why, once.
      assert.equal(out.match(/^libEGL: no GPU here \(\/dev\/gpu: No such file or directory\)/gm)?.length, 1, out);
      assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented|fatal/.test(l)), []);
    } finally {
      await box.shutdown();
    }
  });
});
