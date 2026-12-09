// AArch64 Vulkan 1.1/1.2 Compute + Headless ICD -> WebGPU in the browser (src/gpu/vulkan.ts, gpu.vulkan.js, gpu.naga.wasm):
// 1. No-WebGPU degradation (browser without WebGPU switches): vk-compute-test --expect-no-device exits 0 cleanly.
// 2. Unmodified AArch64 vulkaninfo --summary (Debian 12 libvulkan1 + vulkan-tools) discovers h5box (WebGPU).
// 3. AArch64 vk-compute-test passes vecadd, matmul, push constants, specialization constants, std140 UBO, dynamic offset,
//    same-VkDeviceMemory aliasing, transfers (fill/update/unaligned 18-byte copy), dispatchIndirect, 16/8-bit quantized
//    aliased storage + atomic CAS stores, timeline semaphore, and malformed SPIR-V / unsupported feature recovery.
// 4. SIGKILL x 10 consecutive runs verify the GPU worker closes and releases all GPU resources with zero handle leaks.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { serveEmbedders } from '../embedders.mjs';

const WEBGPU_SWITCHES = [
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--use-angle=swiftshader',
];

/** Collects minimal runtime files & symlinks from demo/apps/arm64-vulkan/sysroot/ (skips gconv/doc/lintian). */
function collectSysrootManifest(sysroot) {
  const files = [];
  const symlinks = [];
  const walk = (rel) => {
    const full = path.join(sysroot, rel);
    if (!fs.existsSync(full)) return;
    for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (r.includes('/gconv') || r.startsWith('usr/share/lintian') || r.startsWith('usr/share/doc')) continue;
      if (ent.name === 'vkcube' || ent.name === 'vkcubepp' || ent.name === 'vkcube-wayland') continue;
      const fp = path.join(sysroot, r);
      if (ent.isSymbolicLink()) {
        symlinks.push({ dst: `/${r}`, target: fs.readlinkSync(fp) });
      } else if (ent.isDirectory()) {
        walk(r);
      } else if (ent.isFile()) {
        const st = fs.statSync(fp);
        files.push({ dst: `/${r}`, url: `/demo/apps/arm64-vulkan/sysroot/${r}`, mode: st.mode & 0o777 });
      }
    }
  };
  walk('lib');
  walk('usr');
  return { files, symlinks };
}

async function setupPage(manifest) {
  const { boot } = await import('/dist/h5box.js');
  const dec = new TextDecoder();
  window.vk = {
    boot: async () => {
      const box = await boot({ rootfs: '/demo/rootfs.h5img', arm64: true });
      const dirs = new Set();
      for (const f of manifest.files) {
        const d = f.dst.slice(0, f.dst.lastIndexOf('/'));
        if (d) dirs.add(d);
      }
      for (const s of manifest.symlinks) {
        const d = s.dst.slice(0, s.dst.lastIndexOf('/'));
        if (d) dirs.add(d);
      }
      for (const d of dirs) await box.createDirectory(d, { recursive: true });
      await Promise.all(
        manifest.files.map(async (f) => {
          const res = await fetch(f.url);
          if (!res.ok) throw new Error(`fetch ${f.url}: HTTP ${res.status}`);
          const buf = new Uint8Array(await res.arrayBuffer());
          await box.writeFile(f.dst, buf, { mode: f.mode });
        }),
      );
      for (const s of manifest.symlinks) {
        const r = await box.exec(`/bin/toolbox ln -sf "${s.target}" "${s.dst}"`);
        if (r.exitCode !== 0) throw new Error(`ln -sf ${s.target} ${s.dst}: ${r.stderr}`);
      }
      window.box = box;
      return box;
    },
    runs: {},
    procs: {},
    startRun(name, bin, args = [], env = {}) {
      const rec = (this.runs[name] = { stdout: '', stderr: '', code: null });
      const proc = window.box.run(bin, args, {
        env,
        onStdout: (d) => (rec.stdout += dec.decode(d)),
        onStderr: (d) => (rec.stderr += dec.decode(d)),
      });
      this.procs[name] = proc;
      proc.then(
        (c) => (rec.code = c),
        (e) => (rec.code = String(e)),
      );
    },
    async killRun(name, sig) {
      await this.procs[name].kill(sig);
    },
    async execBin(bin, args = [], env = {}) {
      let stdout = '';
      let stderr = '';
      const code = await window.box.run(bin, args, {
        env,
        onStdout: (d) => (stdout += dec.decode(d)),
        onStderr: (d) => (stderr += dec.decode(d)),
      });
      return { code, stdout, stderr };
    },
  };
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const sysroot = path.join(root, 'demo', 'apps', 'arm64-vulkan', 'sysroot');
  const required = [
    'usr/bin/vulkaninfo',
    'usr/bin/vk-compute-test',
    'usr/lib/aarch64-linux-gnu/libvulkan.so.1',
    'usr/lib/aarch64-linux-gnu/libvulkan_h5box.so',
    'usr/share/vulkan/icd.d/h5box_icd.json',
  ];
  const missing = required.filter((f) => !fs.existsSync(path.join(sysroot, f)));
  if (missing.length) {
    skip(
      'ARM64 Vulkan ICD -> WebGPU',
      `demo/apps/arm64-vulkan/sysroot missing ${missing.join(', ')} (run: node tools/toolchain/vulkan/fetch-arm64-vulkan.mjs)`,
    );
    return;
  }

  const manifest = collectSysrootManifest(sysroot);
  const pages = await serveEmbedders(root);
  const runBrowser = page.context().browser();
  const own =
    browserName === 'chromium'
      ? await createRequire(import.meta.url)('playwright').chromium.launch({ args: WEBGPU_SWITCHES })
      : null;
  const opened = [];

  const openPage = async (browser) => {
    const ctx = await browser.newContext();
    opened.push(ctx);
    const p = await ctx.newPage();
    if (process.env.VERBOSE) p.on('console', (m) => console.log(`[arm64-vk ${m.type()}] ${m.text()}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setupPage, manifest);
    return p;
  };

  const adapterIn = async (browser) => {
    const p = await openPage(browser);
    return p.evaluate(
      () =>
        new Promise((resolve) => {
          const src =
            'navigator.gpu ? navigator.gpu.requestAdapter().then((a) => postMessage(!!a), () => postMessage(false)) : postMessage(false)';
          const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
          w.onmessage = (e) => {
            w.terminate();
            resolve(e.data);
          };
          w.onerror = () => {
            w.terminate();
            resolve(false);
          };
        }),
    );
  };

  const gpuWorkers = (p) => p.workers().filter((w) => w.url().includes('gpu.worker.js'));
  const waitGpuWorker = async (p) => {
    for (const end = performance.now() + 15000; performance.now() < end; await p.waitForTimeout(30)) {
      const ws = gpuWorkers(p);
      if (ws.length > 0) return ws[ws.length - 1];
    }
    throw new Error('no gpu.worker.js spawned');
  };
  const waitWorkerClosed = (p, w, label) =>
    Promise.race([
      new Promise((resolve) => w.once('close', resolve)),
      p.waitForTimeout(10000).then(() => assert.fail(`${label}: GPU worker did not close within 10 s`)),
    ]);

  try {
    // 1. No-WebGPU degradation test on the run's default browser (no WebGPU switches).
    const runHas = await adapterIn(runBrowser);
    if (!runHas) {
      await step(`arm64-vulkan: without WebGPU (${browserName}), vk-compute-test degrades cleanly without hang or crash`, async () => {
        const p = await openPage(runBrowser);
        await p.evaluate(() => window.vk.boot());
        const res = await p.evaluate(() => window.vk.execBin('/usr/bin/vk-compute-test', ['--expect-no-device']));
        assert.equal(res.code, 0, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
        assert.match(res.stdout, /PASS no_webgpu_degradation/);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    const browser = own ?? runBrowser;
    if (!(own ? await adapterIn(own) : runHas)) {
      skip('arm64-vulkan: vulkaninfo, compute suite, SIGKILL x10', `${browserName} workers have no WebGPU adapter`);
      return;
    }

    // 2. Unmodified AArch64 vulkaninfo --summary + lazy load check.
    await step('arm64-vulkan: unmodified AArch64 vulkaninfo --summary detects h5box (WebGPU) and lazy-loads gpu.vulkan.js + gpu.naga.wasm', async () => {
      const p = await openPage(browser);
      await p.evaluate(() => window.vk.boot());
      const reqBefore = pages.requested.length;
      const res = await p.evaluate(() => window.vk.execBin('/usr/bin/vulkaninfo', ['--summary']));
      const added = pages.requested.slice(reqBefore);
      assert.equal(res.code, 0, `vulkaninfo failed (${res.code}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
      assert.match(res.stdout, /deviceName\s*=\s*h5box \(WebGPU/i, `unexpected vulkaninfo output:\n${res.stdout}`);
      assert.match(res.stdout, /apiVersion\s*=\s*1\.2\.0/i, `expected apiVersion 1.2.0:\n${res.stdout}`);
      assert.ok(added.some((u) => u.endsWith('/dist/gpu.vulkan.js')), `gpu.vulkan.js not fetched: ${added.join(', ')}`);
      assert.ok(added.some((u) => u.endsWith('/dist/gpu.naga.wasm')), `gpu.naga.wasm not fetched: ${added.join(', ')}`);
      console.log('  vulkaninfo --summary device:\n' + res.stdout.split('\n').filter((l) => /deviceName|apiVersion|driverName|driverInfo|deviceType/.test(l)).map((l) => '    ' + l.trim()).join('\n'));
      await p.evaluate(() => window.box.shutdown());
    });

    // 3. Full AArch64 Vulkan compute test suite.
    await step('arm64-vulkan: AArch64 compute suite (vecadd, matmul, push/spec/ubo/aliasing/dynOffset, transfers/indirect/timeline, q4_sub32, error recovery)', async () => {
      const p = await openPage(browser);
      await p.evaluate(() => window.vk.boot());
      const res = await p.evaluate(() => window.vk.execBin('/usr/bin/vk-compute-test', []));
      assert.equal(res.code, 0, `vk-compute-test failed (${res.code}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
      for (const expected of [
        'PASS vecadd',
        'PASS matmul',
        'PASS push_spec_ubo_alias_indirect_dynOffset',
        'PASS transfers_and_timeline',
        'PASS q4_sub32',
        'PASS error_recovery',
        'PASS transfer_hazards',
        'ALL_TESTS_PASSED',
      ]) {
        assert.ok(res.stdout.includes(expected), `missing ${expected} in:\n${res.stdout}`);
      }
      console.log(res.stdout.trim().split('\n').map((l) => '  ' + l).join('\n'));
      await p.evaluate(() => window.box.shutdown());
    });

    // 4. SIGKILL x 10 consecutive leak test.
    await step('arm64-vulkan: SIGKILL x 10 consecutive runs close GPU worker and release all GPU resources without leaks', async () => {
      const p = await openPage(browser);
      await p.evaluate(() => window.vk.boot());
      for (let i = 0; i < 10; i++) {
        const name = `hold_${i}`;
        await p.evaluate(([n]) => window.vk.startRun(n, '/usr/bin/vk-compute-test', ['--hold']), [name]);
        await p.waitForFunction(
          (n) => (window.vk.runs[n]?.stdout ?? '').includes('HOLD_READY') || window.vk.runs[n]?.code !== null,
          name,
          { timeout: 30000 },
        );
        const snap = await p.evaluate((n) => window.vk.runs[n], name);
        assert.ok(snap.stdout.includes('HOLD_READY'), `iter ${i} did not reach HOLD_READY: ${JSON.stringify(snap)}`);
        const gw = await waitGpuWorker(p);
        const closed = waitWorkerClosed(p, gw, `SIGKILL iter ${i}`);
        await p.evaluate((n) => window.vk.killRun(n, 9), name);
        await p.waitForFunction((n) => window.vk.runs[n].code !== null, name, { timeout: 15000 });
        const code = await p.evaluate((n) => window.vk.runs[n].code, name);
        assert.equal(code, 128 + 9, `iter ${i} exit code ${code}`);
        await closed;
      }
      assert.equal(gpuWorkers(p).length, 0, 'lingering GPU workers after 10 SIGKILL cycles');
      await p.evaluate(() => window.box.shutdown());
    });
  } finally {
    for (const c of opened) await c.close();
    await own?.close();
    await pages.close();
  }
}
