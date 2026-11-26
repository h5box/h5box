// wgpu, the Rust library (docs/webgpu.md "Rust：wgpu"), where there is no GPU: in Node a process has no GPU worker
// (/dev/gpu). wgpu-rs-triangle's gles backend gets EGL's failure; on h5box's WebGPU (h5box-wgpu, wgpu's custom
// backend through libwebgpu) libwebgpu's; built with both, it gets the one and then the other. Each program must hear
// that there is no adapter and exit 3, with the reason, and nothing may wait for an answer that cannot come.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { APPS_DIR, hasApp } from './helpers.ts';

const decoder = new TextDecoder();
const EGL = /^libEGL: no GPU here \(\/dev\/gpu: No such file or directory\)/gm;
const LIBWEBGPU = /^libwebgpu: no GPU here \(\/dev\/gpu: No such file or directory\)/gm;
const WEBGPU = /webgpu: no GPU here \(\/dev\/gpu: No such file or directory\): WebGPU needs a browser page/;

const CASES = [
  { program: 'wgpu-rs-triangle', args: ['--frames', '3'], egl: true, webgpu: false },
  { program: 'wgpu-rs-triangle-webgpu', args: ['--frames', '3'], egl: false, webgpu: true },
  { program: 'wgpu-rs-triangle-both', args: ['--frames', '3'], egl: true, webgpu: true },
  { program: 'wgpu-rs-compute', args: [], egl: false, webgpu: true },
];

describe('wgpu (Rust) without a GPU (Node: no GPU worker)', () => {
  for (const { program, args, egl, webgpu } of CASES) {
    const what = [webgpu && 'WebGPU', egl && 'the gles backend'].filter(Boolean).join(', then ');
    const skip = hasApp(program) ? false : `needs ${program} in demo/apps (tools/toolchain/rust/build-wgpu-rs.sh; docs/third-party-programs.md)`;
    it(`${program}: ${what} gives no adapter, and says why (no /dev/gpu); the program exits 3, nothing hangs`, { skip }, async () => {
      const { buildImage } = await import('../../tools/mkimage.mjs');
      const { rootfsEntries } = await import('../../tools/mkrootfs.mjs');
      const logs: string[] = [];
      const { box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
      try {
        await box.mountImage(buildImage({ entries: await rootfsEntries({ appsDir: APPS_DIR, programs: ['busybox', program] }), level: 0 }).image);
        await box.display.enable();
        let out = '';
        const t0 = performance.now();
        const code = await box.run(`/usr/bin/${program}`, args, {
          onStdout: (d) => (out += decoder.decode(d)),
          onStderr: (d) => (out += decoder.decode(d)),
        });
        assert.equal(code, 3, out);
        assert.ok(performance.now() - t0 < 20000, 'it does not wait for an answer that cannot come');
        assert.match(out, /^no-adapter /m);
        // h5box's EGL and libwebgpu say why, once each; libwebgpu's reason is in the program's line too.
        assert.equal(out.match(EGL)?.length ?? 0, egl ? 1 : 0, out);
        assert.equal(out.match(LIBWEBGPU)?.length ?? 0, webgpu ? 1 : 0, out);
        if (webgpu) assert.match(out.match(/^no-adapter .*$/m)![0], WEBGPU);
        assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented|fatal/.test(l)), []);
      } finally {
        await box.shutdown();
      }
    });
  }
});
