// Python wheels in the browser (tools/toolchain/wheels/; the program package
// brings them in demo/apps/wheels, never committed): pandas from the demo's
// image, numpy installed in the box with pip, and one mkrootfs --wheels image
// booted beside a plain image to check first-chunk range loading, C/C++
// extensions with a prebuilt font cache (matplotlib), and a Rust extension
// (pydantic). Full per-wheel checks (numpy, pandas, pillow, lxml, matplotlib,
// pydantic) run in tests/integration/wheels.test.ts. Skipped without python3
// that loads extension modules, or without the wheels.
import fs from 'node:fs';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { IMAGE_EPOCH } from '../../../tools/image-epoch.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

/** Python that imports numpy, uses it, and says how long the import took, the process's memory and the libraries in it. */
const USE = `
import sys, time
t = time.perf_counter()
import numpy as np
ms = (time.perf_counter() - t) * 1000
m = np.arange(1.0, 10.0).reshape(3, 3) + np.eye(3)
libs = lambda: len({f for m_ in list(sys.modules.values()) if (f := getattr(m_, "__file__", None) or "").endswith(".so")})
loaded = libs()
print(round(float(np.linalg.det(m)), 6), round(float(np.abs(np.fft.fft(m.ravel())).sum()), 6), np.random.default_rng(12345).random())
status = dict(l.split(":", 1) for l in open("/proc/self/status").read().splitlines() if ":" in l)
print(f"import {ms:.0f} ms, VmSize {status['VmSize'].split()[0]} kB, {loaded} libraries, {libs()} with linalg, fft and random")
`;
const RESULT = /^-2\.0 109\.182268 0\.22733602246716966\nimport (\d+) ms, VmSize (\d+) kB, (\d+) libraries, (\d+) with linalg, fft and random\n$/;
/** The same for pandas: a frame through to_csv and read_csv, groupby, rolling, a time zone. */
const USE_PANDAS = `
import io, sys, time
t = time.perf_counter()
import pandas as pd
ms = (time.perf_counter() - t) * 1000
libs = lambda: len({f for m_ in list(sys.modules.values()) if (f := getattr(m_, "__file__", None) or "").endswith(".so")})
loaded = libs()
df = pd.DataFrame({"k": list("abcab") * 200, "v": range(1000)})
back = pd.read_csv(io.StringIO(df.to_csv(index=False)))
print(back.groupby("k")["v"].sum().to_dict(), back["v"].rolling(10).mean().iloc[-1], pd.Timestamp("2026-11-21", tz="Asia/Shanghai").tz_convert("UTC"))
status = dict(l.split(":", 1) for l in open("/proc/self/status").read().splitlines() if ":" in l)
print(f"import {ms:.0f} ms, VmSize {status['VmSize'].split()[0]} kB, {loaded} libraries, {libs()} with read_csv, groupby and rolling")
`;
const RESULT_PANDAS = /^\{'a': 199600, 'b': 200000, 'c': 99900\} 994\.5 2026-11-20 16:00:00\+00:00\nimport (\d+) ms, VmSize (\d+) kB, (\d+) libraries, (\d+) with read_csv, groupby and rolling\n$/;
/** The same for pydantic (its core is written in Rust): a model, validation from JSON, a JSON round trip, an error. */
const USE_PYDANTIC = `
import sys, time
t = time.perf_counter()
from pydantic import BaseModel, Field, ValidationError
ms = (time.perf_counter() - t) * 1000
libs = lambda: len({f for m_ in list(sys.modules.values()) if (f := getattr(m_, "__file__", None) or "").endswith(".so")})
class Item(BaseModel):
    n: int = Field(gt=0)
    tags: list[str] = []
item = Item.model_validate_json('{"n": 9223372036854775808, "tags": ["a"]}')
try:
    Item(n=0)
except ValidationError as e:
    error = e.errors()[0]["type"]
print(item.n, Item.model_validate_json(item.model_dump_json()) == item, error)
status = dict(l.split(":", 1) for l in open("/proc/self/status").read().splitlines() if ":" in l)
print(f"import {ms:.0f} ms, VmSize {status['VmSize'].split()[0]} kB, {libs()} libraries with a model")
`;
const RESULT_PYDANTIC = /^9223372036854775808 True greater_than\nimport (\d+) ms, VmSize (\d+) kB, (\d+) libraries with a model\n$/;
/**
 * The same for matplotlib: pyplot, a plot saved as PNG and read back; and the time of its font cache, which comes with
 * the image (mkrootfs makes it, fontCacheEntries): the image's (0), as no import wrote it again.
 */
const USE_MATPLOTLIB = `
import io, os, sys, time
t = time.perf_counter()
import matplotlib.pyplot as plt
ms = (time.perf_counter() - t) * 1000
from matplotlib import font_manager, get_cachedir
cache = os.stat(os.path.join(get_cachedir(), f"fontlist-v{font_manager.FontManager.__version__}.json")).st_mtime
libs = lambda: len({f for m_ in list(sys.modules.values()) if (f := getattr(m_, "__file__", None) or "").endswith(".so")})
loaded = libs()
t = time.perf_counter()
fig, ax = plt.subplots(figsize=(4, 3), dpi=80)
ax.plot([0, 1, 2, 3], [0, 1, 4, 9], "o-", label="x²")
ax.set_title("h5box")
ax.legend()
b = io.BytesIO()
fig.savefig(b, format="png")
png = (time.perf_counter() - t) * 1000
from PIL import Image
im = Image.open(b)
print(im.format, im.size, im.mode, plt.get_backend(), cache)
status = dict(l.split(":", 1) for l in open("/proc/self/status").read().splitlines() if ":" in l)
print(f"import {ms:.0f} ms, PNG {png:.0f} ms, VmSize {status['VmSize'].split()[0]} kB, {loaded} libraries, {libs()} with a PNG")
`;
const RESULT_MATPLOTLIB = new RegExp(String.raw`^PNG \(320, 240\) RGBA agg ${IMAGE_EPOCH}\.0\nimport (\d+) ms, PNG (\d+) ms, VmSize (\d+) kB, (\d+) libraries, (\d+) with a PNG\n$`);

export default async function ({ page, step, skip, assert, has, capture, root, server, requested }) {
  const wheels = path.join(root, 'demo/apps/wheels');
  const wheelOf = (project) => fs.existsSync(wheels) && fs.readdirSync(wheels).find((f) => new RegExp(`^${project}-.*\\.whl$`).test(f));
  const wheel = wheelOf('numpy');
  if (!wheel || !(await has('/usr/bin/python3')) || !(await has('/bin/busybox'))) return;
  if (!fs.readFileSync(path.join(root, 'demo/apps/python3.wasm')).includes('call_side')) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', script]);

  // The demo's image has numpy and pandas installed when the program package has their wheels (scripts/build.mjs).
  const DEMO = "the demo's image has numpy and pandas installed: the page's box imports pandas right away and computes";
  const inDemo = (await has('/usr/lib/python3.14/site-packages/numpy/__init__.py')) && (await has('/usr/lib/python3.14/site-packages/pandas/__init__.py'));
  if (!inDemo) skip(DEMO, 'no wheel of numpy or pandas in demo/apps/wheels (a program package before apps-d4p)');
  else {
    await step(DEMO, async () => {
      const t0 = performance.now();
      const r = await capture('/usr/bin/python3', ['-c', USE_PANDAS]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, RESULT_PANDAS);
      console.log(`  python3 -c 'import pandas ...': ${Math.round(performance.now() - t0)} ms; ${r.out.split('\n')[1]}`);
    });
  }

  // pip's own way in: over the numpy the demo's image has (pip takes that one out first), or into a box without it.
  await step('numpy: its wheel into the box, pip install, import numpy and compute', async () => {
    const served = await serveHostFiles((p) => (p === `/${wheel}` ? path.join(wheels, wheel) : null));
    try {
      await page.evaluate(fillBox, { box: 'h5box', origin: served.origin, files: [{ path: `/opt/wheels/${wheel}`, url: urlPath(`/${wheel}`), mode: 0o644 }], links: [] });
    } finally {
      await served.close();
    }
    let t0 = performance.now();
    const install = await sh(`pip3 install -q --no-index ${inDemo ? '--force-reinstall --no-deps ' : ''}/opt/wheels/${wheel}`);
    assert.equal(install.code, 0, install.out);
    console.log(`  pip install ${wheel}: ${Math.round(performance.now() - t0)} ms`);
    try {
      t0 = performance.now();
      const r = await capture('/usr/bin/python3', ['-c', USE]);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, RESULT);
      console.log(`  python3 -c 'import numpy ...': ${Math.round(performance.now() - t0)} ms; ${r.out.split('\n')[1]}`);
    } finally {
      // The box keeps the numpy its image had (pandas needs it).
      const removed = await sh(`${inDemo ? '' : 'pip3 uninstall -q -y numpy && '}rm -r /opt/wheels`);
      assert.equal(removed.code, 0, removed.out);
    }
  });

  // One representative mkrootfs --wheels image (matplotlib + pydantic when available, else numpy) booted beside a plain
  // image: checks that the longer index still fits in the first HTTP Range chunk and imports C/C++ + Rust .so wheels.
  const chosen = [];
  const checks = [];
  if (wheelOf('matplotlib')) {
    chosen.push('matplotlib');
    checks.push({ name: 'matplotlib', code: USE_MATPLOTLIB, result: RESULT_MATPLOTLIB });
  }
  if (['pydantic', 'pydantic_core', 'annotated_types', 'typing_extensions', 'typing_inspection'].every(wheelOf)) {
    chosen.push('pydantic');
    checks.push({ name: 'pydantic', code: USE_PYDANTIC, result: RESULT_PYDANTIC });
  }
  if (!chosen.length) {
    chosen.push('numpy');
    checks.push({ name: 'numpy', code: USE, result: RESULT });
  }

  await step(`wheels: a box booted from an image with ${chosen.join(' and ')} installed (mkrootfs --wheels) imports them right away; what the image sends`, async () => {
    // Shared uncompressed images, linked under names of this run; a fixed marker entry gives them a distinct id from
    // demo/rootfs.h5img so the page's Cache API never serves chunks of demo/rootfs.h5img for them.
    const appsDir = path.join(root, 'demo/apps');
    const images = { plain: [], wheels: chosen };
    const linked = {};
    const names = {};
    for (const [kind, pkgs] of Object.entries(images)) {
      const l = await linkCachedImage(root, `wheels-${kind}`, {
        appsDir,
        wheels: pkgs,
        extraEntries: [{ path: '/etc/e2e-wheels', data: '1\n', mode: 0o644 }],
      });
      linked[kind] = l;
      names[kind] = l.name;
    }
    const seen = requested.length;
    const sent = [];
    const count = (req, res) => {
      const name = Object.values(names).find((n) => req.url.split('?')[0].endsWith(`/${n}`));
      if (name) {
        const answer = () => ({ status: res.statusCode, etag: res.getHeader('etag') });
        res.on('finish', () => sent.push({ name, range: req.headers.range ?? null, bytes: Number(res.getHeader('content-length') ?? 0), ...answer() }));
        // A request the server never finished (the connection went first) is one the box's read fails on too.
        res.on('close', () => res.writableFinished || sent.push({ name, range: req.headers.range ?? null, bytes: 0, ...answer(), closed: true }));
      }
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
        const got = sent.slice(before);
        // The box's EIO says nothing of the cause: what the server answered for the images, statuses and ETags, does.
        const answers = [...new Set(sent.map((s) => `${s.name} ${s.status}${s.closed ? ' (closed)' : ''} ${s.etag}`))];
        assert.equal(x.exitCode, 0, `${x.stdout}${x.stderr}\nthe images' answers: ${answers.join('; ')}`);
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
          if (kind !== 'wheels') continue;
          for (const check of checks) {
            const x = await exec(['/usr/bin/python3', '-c', check.code]);
            assert.match(x.stdout, check.result);
            console.log(`  wheels image, python3 -c 'import ${check.name} ...': ${x.said}; ${x.stdout.split('\n')[1]}`);
          }
        } finally {
          await page.evaluate(() => window.wheelbox.shutdown());
        }
      }
      // The packages lengthen the image's index, which still comes with the first chunk.
      assert.equal(figures.wheels.first, figures.plain.first);
    } finally {
      server.off('request', count);
      for (const l of Object.values(linked)) l.cleanup();
      // The boxes of this step loaded the process worker's script: not the page's (run.mjs counts those).
      for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  });
}
