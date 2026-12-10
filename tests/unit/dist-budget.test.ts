// Tiered first-screen size budgets and T0 dependency purity guard for the dist/ bundles
// (scripts/build.mjs, docs/architecture.md):
//   - T0 headless boot core (h5box.js + kernel.worker.js + process.worker.js): <= 300 KiB gz9,
//     with kernel.worker.js alone <= 210 KiB gz9;
//   - Full desktop first-screen (T0 + display.js + screen.js + display.worker.js + shell.js + desktop.js):
//     <= 400 KiB gz9 (complementing per-bundle DISPLAY_GZ in session-bus.test.ts and DESKTOP_GZ in shell-files.test.ts);
//   - Dependency purity: T0 bundles must never pull in picomatch, just-bash, snapdom, display runtime,
//     WebGPU/Vulkan backends, ARM64 runtime, serial driver, or agent layer.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { build, type BuildOptions } from 'esbuild';

export const T0_BUNDLES = ['h5box', 'kernel.worker', 'process.worker'] as const;
export const DESKTOP_FIRST_SCREEN_EXTRA = ['display', 'screen', 'display.worker', 'shell', 'desktop'] as const;
export const T0_GZ_BUDGET = 300 * 1024;
export const KERNEL_GZ_BUDGET = 210 * 1024;
export const DESKTOP_FIRST_SCREEN_GZ_BUDGET = 400 * 1024;

const FORBIDDEN_T0_INPUTS: readonly RegExp[] = [
  /(?:^|\/)node_modules\/picomatch\//,
  /(?:^|\/)node_modules\/just-bash\//,
  /(?:^|\/)node_modules\/@zumer\/snapdom\//,
  /^src\/display\//,
  /^src\/gpu\/(?:vulkan|webgpu|worker|gles)/,
  /^src\/arm64\/runtime/,
  /^src\/serial\/driver/,
  /^src\/agent\//,
  /^src\/lite\//,
  /^src\/browser\//,
  /^src\/portal\/capture-draw/,
];

interface BuiltBundle {
  raw: number;
  gz9: number;
  inputs: string[];
}

async function bundleDistTargets(names: readonly string[]): Promise<Map<string, BuiltBundle>> {
  const { builds } = (await import(new URL('../../scripts/build.mjs', import.meta.url).href)) as { builds: BuildOptions[] };
  const distBuilds = builds.filter((b) => b.outdir === 'dist');
  const results = new Map<string, BuiltBundle>();

  await Promise.all(
    names.map(async (name) => {
      const cfg = distBuilds.find((b) => typeof b.entryPoints === 'object' && !Array.isArray(b.entryPoints) && name in b.entryPoints);
      assert.ok(cfg, `dist build config for ${name}`);
      const entry = (cfg.entryPoints as Record<string, string>)[name];
      const r = await build({
        ...cfg,
        minify: true,
        entryPoints: { [name]: entry },
        write: false,
        metafile: true,
        logLevel: 'silent',
      });
      const jsOut = r.outputFiles.find((f) => f.path.endsWith('.js'));
      assert.ok(jsOut, `js output for ${name}`);
      const metaEntry = Object.entries(r.metafile.outputs).find(([k]) => k.endsWith('.js'));
      assert.ok(metaEntry, `metafile entry for ${name}`);
      const inputs = Object.entries(metaEntry[1].inputs)
        .filter(([, v]) => v.bytesInOutput > 0)
        .map(([f]) => f);
      results.set(name, {
        raw: jsOut.contents.byteLength,
        gz9: gzipSync(jsOut.contents, { level: 9 }).byteLength,
        inputs,
      });
    }),
  );
  return results;
}

describe('dist first-screen size budgets and T0 purity (scripts/build.mjs)', () => {
  it('T0 headless core <= 300 KiB gz9 (kernel.worker.js <= 210 KiB gz9), full desktop first-screen <= 400 KiB gz9, and T0 stays free of lazy/heavy deps', async () => {
    const all = [...T0_BUNDLES, ...DESKTOP_FIRST_SCREEN_EXTRA];
    const built = await bundleDistTargets(all);

    const kernel = built.get('kernel.worker')!;
    assert.ok(kernel.gz9 <= KERNEL_GZ_BUDGET, `kernel.worker.js: ${kernel.gz9} B gz9 exceeds ${KERNEL_GZ_BUDGET} B`);

    const t0Sum = T0_BUNDLES.reduce((sum, name) => sum + built.get(name)!.gz9, 0);
    const t0Detail = T0_BUNDLES.map((n) => `${n}.js=${built.get(n)!.gz9}`).join(', ');
    assert.ok(t0Sum <= T0_GZ_BUDGET, `T0 first-screen: ${t0Sum} B gz9 exceeds ${T0_GZ_BUDGET} B (${t0Detail})`);

    const desktopSum = all.reduce((sum, name) => sum + built.get(name)!.gz9, 0);
    const desktopDetail = all.map((n) => `${n}.js=${built.get(n)!.gz9}`).join(', ');
    assert.ok(desktopSum <= DESKTOP_FIRST_SCREEN_GZ_BUDGET, `desktop first-screen: ${desktopSum} B gz9 exceeds ${DESKTOP_FIRST_SCREEN_GZ_BUDGET} B (${desktopDetail})`);

    for (const name of T0_BUNDLES) {
      const inputs = built.get(name)!.inputs;
      for (const re of FORBIDDEN_T0_INPUTS) {
        const hit = inputs.find((f) => re.test(f));
        assert.equal(hit, undefined, `${name}.js unexpectedly bundled ${hit} (matched ${re})`);
      }
    }
  });
});
