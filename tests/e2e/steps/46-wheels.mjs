// numpy, pandas, pillow, lxml, matplotlib and pydantic in the browser, from their wheels (tools/toolchain/wheels/; the
// program package brings them in demo/apps/wheels, never committed): numpy into the demo's box and pip install, then
// import numpy and compute; boxes booted from images with numpy, with numpy and pandas, with pillow, with lxml, with
// matplotlib, and with pydantic (its core in Rust) installed (mkrootfs --wheels), which import them right away. It
// reports the times of the import (the first in a box, then again), the memory of the process, how many libraries it
// loads, and what the image sends for booting and for the import. Skipped without python3 that loads extension
// modules, or without the wheels.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildImage } from '../../../tools/mkimage.mjs';
import { fontCacheEntries, rootfsEntries } from '../../../tools/mkrootfs.mjs';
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
/** The same for pillow: a picture drawn with text (FreeType), through JPEG (libjpeg-turbo) and lossless WebP. */
const USE_PILLOW = `
import io, sys, time
t = time.perf_counter()
from PIL import Image
ms = (time.perf_counter() - t) * 1000
libs = lambda: len({f for m_ in list(sys.modules.values()) if (f := getattr(m_, "__file__", None) or "").endswith(".so")})
loaded = libs()
from PIL import ImageDraw, ImageFont
im = Image.radial_gradient("L").resize((96, 64)).convert("RGB")
ImageDraw.Draw(im).text((4, 4), "h5box", font=ImageFont.load_default(size=24), fill=(255, 0, 0))
def through(im, fmt, **kw):
    b = io.BytesIO()
    im.save(b, fmt, **kw)
    return Image.open(b)
jpeg = through(im, "JPEG", quality=90)
print(jpeg.format, jpeg.size, through(jpeg, "WEBP", lossless=True).tobytes() == jpeg.tobytes(), im.getpixel((48, 63)))
status = dict(l.split(":", 1) for l in open("/proc/self/status").read().splitlines() if ":" in l)
print(f"import {ms:.0f} ms, VmSize {status['VmSize'].split()[0]} kB, {loaded} libraries, {libs()} with FreeType, JPEG and WebP")
`;
const RESULT_PILLOW = /^JPEG \(96, 64\) True \(177, 177, 177\)\nimport (\d+) ms, VmSize (\d+) kB, (\d+) libraries, (\d+) with FreeType, JPEG and WebP\n$/;
/** The same for lxml: XML parsed, XPath, XSLT. */
const USE_LXML = `
import sys, time
t = time.perf_counter()
from lxml import etree
ms = (time.perf_counter() - t) * 1000
libs = lambda: len({f for m_ in list(sys.modules.values()) if (f := getattr(m_, "__file__", None) or "").endswith(".so")})
loaded = libs()
root = etree.fromstring(b"<r>" + b"".join(b"<i>%d</i>" % k for k in range(1000)) + b"</r>")
xslt = etree.XSLT(etree.XML(b'<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:output method="text"/>'
                            b'<xsl:template match="/">max <xsl:value-of select="//i[not(. &lt; //i)]"/></xsl:template></xsl:stylesheet>'))
print(root.xpath("sum(//i)"), str(xslt(root)), etree.LIBXML_VERSION)
status = dict(l.split(":", 1) for l in open("/proc/self/status").read().splitlines() if ":" in l)
print(f"import {ms:.0f} ms, VmSize {status['VmSize'].split()[0]} kB, {loaded} libraries, {libs()} with XPath and XSLT")
`;
const RESULT_LXML = /^499500\.0 max 999 \(2, 15, 4\)\nimport (\d+) ms, VmSize (\d+) kB, (\d+) libraries, (\d+) with XPath and XSLT\n$/;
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
const RESULT_MATPLOTLIB = /^PNG \(320, 240\) RGBA agg 0\.0\nimport (\d+) ms, PNG (\d+) ms, VmSize (\d+) kB, (\d+) libraries, (\d+) with a PNG\n$/;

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
      for (const when of ['first', 'again']) {
        const t0 = performance.now();
        const r = await capture('/usr/bin/python3', ['-c', USE_PANDAS]);
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, RESULT_PANDAS);
        console.log(`  python3 -c 'import pandas ...' (${when}): ${Math.round(performance.now() - t0)} ms; ${r.out.split('\n')[1]}`);
      }
    });
  }

  // pip's own way in: over the numpy the demo's image has (pip takes that one out first), or into a box without it.
  await step('numpy: its wheel into the box, pip install, import numpy and compute (first in this box, then again)', async () => {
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
      for (const when of ['first', 'again']) {
        t0 = performance.now();
        const r = await capture('/usr/bin/python3', ['-c', USE]);
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, RESULT);
        console.log(`  python3 -c 'import numpy ...' (${when}): ${Math.round(performance.now() - t0)} ms; ${r.out.split('\n')[1]}`);
      }
    } finally {
      // The box keeps the numpy its image had (pandas needs it).
      const removed = await sh(`${inDemo ? '' : 'pip3 uninstall -q -y numpy && '}rm -r /opt/wheels`);
      assert.equal(removed.code, 0, removed.out);
    }
  });

  /**
   * Boots a box from each image (kind -> the packages mkrootfs --wheels installs into the demo's image) and
   * runs `uses` (kind -> the Python of it to run twice) after python3 -c pass; reports and returns, per
   * kind, the time to a shell and the requests to the image by then, and asserts what each run prints.
   */
  const imageBoxes = async (images, uses) => {
    // The images next to the page's, under names of this run (another browser may share the tree). A file of
    // this run in each: an image the same as the page's would get its chunks from the page's cache.
    const run = randomBytes(4).toString('hex');
    const names = Object.fromEntries(Object.keys(images).map((kind) => [kind, `e2e-wheels-${kind}-${run}.h5img`]));
    const appsDir = path.join(root, 'demo/apps');
    for (const [kind, name] of Object.entries(names)) {
      const entries = await rootfsEntries({ appsDir, wheels: images[kind] });
      entries.push({ path: '/etc/e2e-run', data: `${run}\n`, mode: 0o644 });
      // Last, as mkrootfs: matplotlib's font cache.
      entries.push(...(await fontCacheEntries(entries)));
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
          // Python first, so that what the import sends is the package's.
          console.log(`  ${kind} image, python3 -c pass: ${(await exec(['/usr/bin/python3', '-c', 'pass'])).said}`);
          if (!uses[kind]) continue;
          for (const when of ['first', 'again']) {
            const x = await exec(['/usr/bin/python3', '-c', uses[kind].code]);
            assert.match(x.stdout, uses[kind].result);
            console.log(`  ${kind} image, python3 -c 'import ${kind} ...' (${when}): ${x.said}; ${x.stdout.split('\n')[1]}`);
          }
        } finally {
          await page.evaluate(() => window.wheelbox.shutdown());
        }
      }
      return figures;
    } finally {
      server.off('request', count);
      for (const name of Object.values(names)) fs.rmSync(path.join(root, 'demo', name), { force: true });
      // The boxes of this step loaded the process worker's script: not the page's (run.mjs counts those).
      for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  };

  let plain;
  await step('numpy: a box booted from an image with it installed (mkrootfs --wheels) imports it right away; what the image sends', async () => {
    const figures = await imageBoxes({ plain: [], numpy: ['numpy'] }, { numpy: { code: USE, result: RESULT } });
    // The packages lengthen the image's index, which still comes with the first chunk.
    assert.equal(figures.numpy.first, figures.plain.first);
    plain = figures.plain;
  });

  const PANDAS = 'pandas: a box booted from an image with numpy and pandas installed imports pandas right away and computes; what the image sends';
  const missing = ['pandas', 'python_dateutil', 'six'].filter((p) => !wheelOf(p));
  if (missing.length) skip(PANDAS, `no wheel of ${missing.join(', ')} in demo/apps/wheels (a program package before apps-d4p)`);
  else {
    await step(PANDAS, async () => {
      const figures = await imageBoxes({ pandas: ['numpy', 'pandas', 'python-dateutil', 'six'] }, { pandas: { code: USE_PANDAS, result: RESULT_PANDAS } });
      if (plain) assert.equal(figures.pandas.first, plain.first);
    });
  }

  const PILLOW_LXML = 'pillow and lxml: boxes booted from images with each installed import it right away and use it; what the image sends';
  if (!wheelOf('pillow') || !wheelOf('lxml')) skip(PILLOW_LXML, 'no wheel of pillow or lxml in demo/apps/wheels (a program package before apps-d6)');
  else {
    await step(PILLOW_LXML, async () => {
      const figures = await imageBoxes(
        { pillow: ['pillow'], lxml: ['lxml'] },
        { pillow: { code: USE_PILLOW, result: RESULT_PILLOW }, lxml: { code: USE_LXML, result: RESULT_LXML } },
      );
      if (plain) assert.equal(figures.pillow.first, plain.first);
    });
  }

  const MATPLOTLIB = 'matplotlib: a box booted from an image with it installed (and what it needs) imports pyplot right away and saves a PNG; what the image sends';
  if (!wheelOf('matplotlib')) skip(MATPLOTLIB, 'no wheel of matplotlib in demo/apps/wheels (a program package before apps-d7m)');
  else {
    await step(MATPLOTLIB, async () => {
      const figures = await imageBoxes({ matplotlib: ['matplotlib'] }, { matplotlib: { code: USE_MATPLOTLIB, result: RESULT_MATPLOTLIB } });
      if (plain) assert.equal(figures.matplotlib.first, plain.first);
    });
  }

  const PYDANTIC = 'pydantic: a box booted from an image with pydantic and pydantic-core (Rust) installed imports it right away and validates; what the image sends';
  const without = ['pydantic', 'pydantic_core', 'annotated_types', 'typing_extensions', 'typing_inspection'].filter((p) => !wheelOf(p));
  if (without.length) return skip(PYDANTIC, `no wheel of ${without.join(', ')} in demo/apps/wheels (a program package before apps-d6)`);
  await step(PYDANTIC, async () => {
    const figures = await imageBoxes(
      { pydantic: ['pydantic', 'pydantic-core', 'annotated-types', 'typing-extensions', 'typing-inspection'] },
      { pydantic: { code: USE_PYDANTIC, result: RESULT_PYDANTIC } },
    );
    if (plain) assert.equal(figures.pydantic.first, plain.first);
  });
}
