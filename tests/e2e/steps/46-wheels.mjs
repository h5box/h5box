// numpy in the browser, from its wheel (tools/toolchain/wheels/numpy.sh; the program package brings it in
// demo/apps/wheels, never committed): into the demo's box and pip install, then import numpy and compute;
// and a box booted from an image with numpy installed (mkrootfs --wheels), which imports it right away.
// It reports the times of the import (the first in a box, then again), the memory of the process, how
// many libraries it loads, and what the image sends for booting and for the import. Skipped without
// python3 that loads extension modules, or without the wheel.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

/** Python that imports numpy, uses it, and says how long the import took, the process's memory and the libraries in it. */
const USE = `
import sys, time
t = time.perf_counter()
import numpy as np
ms = (time.perf_counter() - t) * 1000
m = np.arange(1.0, 10.0).reshape(3, 3) + np.eye(3)
libs = lambda: sum(1 for m_ in list(sys.modules.values()) if (getattr(m_, "__file__", None) or "").endswith(".so"))
loaded = libs()
print(round(float(np.linalg.det(m)), 6), round(float(np.abs(np.fft.fft(m.ravel())).sum()), 6), np.random.default_rng(12345).random())
status = dict(l.split(":", 1) for l in open("/proc/self/status").read().splitlines() if ":" in l)
print(f"import {ms:.0f} ms, VmSize {status['VmSize'].split()[0]} kB, {loaded} libraries, {libs()} with linalg, fft and random")
`;
const RESULT = /^-2\.0 109\.182268 0\.22733602246716966\nimport (\d+) ms, VmSize (\d+) kB, (\d+) libraries, (\d+) with linalg, fft and random\n$/;

export default async function ({ page, step, assert, has, capture, root, server, requested }) {
  const wheels = path.join(root, 'demo/apps/wheels');
  const wheel = fs.existsSync(wheels) && fs.readdirSync(wheels).find((f) => /^numpy-.*\.whl$/.test(f));
  if (!wheel || !(await has('/usr/bin/python3')) || !(await has('/bin/busybox'))) return;
  if (!fs.readFileSync(path.join(root, 'demo/apps/python3.wasm')).includes('call_side')) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', script]);

  await step('numpy: its wheel into the box, pip install, import numpy and compute (first in this box, then again)', async () => {
    const served = await serveHostFiles((p) => (p === `/${wheel}` ? path.join(wheels, wheel) : null));
    try {
      await page.evaluate(fillBox, { box: 'h5box', origin: served.origin, files: [{ path: `/opt/wheels/${wheel}`, url: urlPath(`/${wheel}`), mode: 0o644 }], links: [] });
    } finally {
      await served.close();
    }
    let t0 = performance.now();
    const install = await sh(`pip3 install -q --no-index /opt/wheels/${wheel}`);
    assert.equal(install.code, 0, install.out);
    console.log(`  pip install ${wheel}: ${Math.round(performance.now() - t0)} ms`);
    try {
      for (const when of ['first', 'again']) {
        t0 = performance.now();
        const r = await capture('/usr/bin/python3', ['-c', USE]);
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, RESULT);
        console.log(`  python3 -c 'import numpy ...' (${when}): ${Math.round(performance.now() - t0)} ms; ${r.out.split('\n')[1]}`);
      }
    } finally {
      const removed = await sh('pip3 uninstall -q -y numpy && rm -r /opt/wheels');
      assert.equal(removed.code, 0, removed.out);
    }
  });

  await step('numpy: a box booted from an image with it installed (mkrootfs --wheels) imports it right away; what the image sends', async () => {
    // The demo's image and one with numpy, next to it under names of this run (another browser may share the tree).
    // A file of this run in both: an image the same as the page's would get its chunks from the page's cache.
    const run = randomBytes(4).toString('hex');
    const names = { plain: `e2e-wheels-plain-${run}.h5img`, numpy: `e2e-wheels-numpy-${run}.h5img` };
    const appsDir = path.join(root, 'demo/apps');
    for (const [kind, name] of Object.entries(names)) {
      const entries = await rootfsEntries({ appsDir, wheels: kind === 'numpy' ? ['numpy'] : [] });
      entries.push({ path: '/etc/e2e-run', data: `${run}\n`, mode: 0o644 });
      fs.writeFileSync(path.join(root, 'demo', name), buildImage({ entries }).image);
    }
    const seen = requested.length;
    const sent = [];
    const count = (req, res) => {
      const name = Object.values(names).find((n) => req.url.split('?')[0].endsWith(`/${n}`));
      if (name) res.on('finish', () => sent.push({ name, range: req.headers.range ?? null, bytes: Number(res.getHeader('content-length') ?? 0) }));
    };
    server.on('request', count);
    try {
      const figures = {};
      const exec = async (argv) => {
        const before = sent.length;
        const x = await page.evaluate(async (argv) => {
          const t1 = performance.now();
          const x = await window.wheelbox.exec(argv);
          return { ms: performance.now() - t1, stdout: x.stdout, stderr: x.stderr, exitCode: x.exitCode };
        }, argv);
        assert.equal(x.exitCode, 0, x.stdout + x.stderr);
        const got = sent.slice(before);
        return { ...x, said: `${Math.round(x.ms)} ms, ${got.length} requests (${(got.reduce((n, s) => n + s.bytes, 0) / 1048576).toFixed(2)} MiB)` };
      };
      for (const [kind, name] of Object.entries(names)) {
        const r = await page.evaluate(async (name) => {
          const t0 = performance.now();
          window.wheelbox = await window.boot({ rootfs: name });
          const shell = await window.wheelbox.exec(['/bin/sh', '-c', 'echo shell']);
          return { toShell: performance.now() - t0, shell: shell.stdout };
        }, name);
        try {
          assert.equal(r.shell, 'shell\n');
          const boot = sent.filter((s) => s.name === name);
          figures[kind] = { toShell: Math.round(r.toShell), first: boot[0]?.range, requests: boot.length, bytes: boot.reduce((n, s) => n + s.bytes, 0) };
          console.log(`  ${kind} image: shell after ${figures[kind].toShell} ms, ${boot.length} requests (${(figures[kind].bytes / 1048576).toFixed(2)} MiB) by then, the first ${figures[kind].first}`);
          // Python first, so that what the import sends is numpy's.
          console.log(`  ${kind} image, python3 -c pass: ${(await exec(['/usr/bin/python3', '-c', 'pass'])).said}`);
          if (kind !== 'numpy') continue;
          for (const when of ['first', 'again']) {
            const x = await exec(['/usr/bin/python3', '-c', USE]);
            assert.match(x.stdout, RESULT);
            console.log(`  numpy image, python3 -c 'import numpy ...' (${when}): ${x.said}; ${x.stdout.split('\n')[1]}`);
          }
        } finally {
          await page.evaluate(() => window.wheelbox.shutdown());
        }
      }
      // The packages lengthen the image's index, which still comes with the first chunk.
      assert.equal(figures.numpy.first, figures.plain.first);
    } finally {
      server.off('request', count);
      for (const name of Object.values(names)) fs.rmSync(path.join(root, 'demo', name), { force: true });
      // The boxes of this step loaded the process worker's script: not the page's (run.mjs counts those).
      for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  });
}
