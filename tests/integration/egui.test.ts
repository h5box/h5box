// The native eframe renderers must return an error when there is no GPU worker: EGL's for glow and wgpu's GL
// backend, libwebgpu's for h5box's WebGPU (h5box-wgpu); built with both, WebGPU's and then EGL's. Nothing may wait
// for an answer that cannot come.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';
import { buildImage } from '../../tools/mkimage.mjs';
import { APPS_DIR, hasApp } from './helpers.ts';

const EGL = /^libEGL: no GPU here \(\/dev\/gpu: No such file or directory\)/gm;
const LIBWEBGPU = /^libwebgpu: no GPU here \(\/dev\/gpu: No such file or directory\)/gm;
const WHY = 'webgpu: no GPU here \\(/dev/gpu: No such file or directory\\): WebGPU needs a browser page';

const CASES = [
  { program: 'egui-glow-demo', egl: true, webgpu: false },
  { program: 'egui-wgpu-demo', egl: true, webgpu: false },
  { program: 'egui-webgpu-demo', egl: false, webgpu: true },
  { program: 'egui-webgpu-gl-demo', egl: true, webgpu: true },
];

for (const { program, egl, webgpu } of CASES) {
  it(`${program} exits when Node has no GPU`, { skip: hasApp(program) ? false : `demo/apps has no ${program}.wasm` }, async () => {
    const { box } = bootH5Box();
    try {
      const entries = await rootfsEntries({ appsDir: APPS_DIR, programs: ['busybox', program] });
      await box.mountImage(buildImage({ entries, level: 0 }).image);
      await box.display.enable();
      const result = await box.exec([`/usr/bin/${program}`, '--frames', '3'], { timeoutMs: 20000 });
      const out = result.stdout + result.stderr;
      assert.equal(result.timedOut, false, out);
      assert.equal(result.signal, null, out);
      assert.ok(result.exitCode !== null && result.exitCode > 0, out);
      assert.equal(out.match(EGL)?.length ?? 0, egl ? 1 : 0, out);
      assert.equal(out.match(LIBWEBGPU)?.length ?? 0, webgpu ? 1 : 0, out);
      // On WebGPU alone: libwebgpu's reason and exit 3, before a window; with GL besides, the fallback says why.
      if (webgpu && !egl) {
        assert.equal(result.exitCode, 3, out);
        assert.match(out, new RegExp(`^${program}: display or renderer unavailable \\(${WHY}`, 'm'));
      }
      if (webgpu && egl) assert.match(out, new RegExp(`^h5box-wgpu: backend gl \\(${WHY}`, 'm'));
    } finally {
      await box.shutdown();
    }
  });
}
