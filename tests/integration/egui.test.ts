// Both native eframe renderers must return an error when there is no GPU worker.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { bootH5Box } from '../../src/node/index.ts';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';
import { buildImage } from '../../tools/mkimage.mjs';
import { APPS_DIR, hasApp } from './helpers.ts';

for (const program of ['egui-glow-demo', 'egui-wgpu-demo']) {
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
      assert.match(out, /^libEGL: no GPU here \(\/dev\/gpu: No such file or directory\)/m);
    } finally {
      await box.shutdown();
    }
  });
}
