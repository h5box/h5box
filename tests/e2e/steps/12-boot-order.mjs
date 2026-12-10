// What boot() asks of the server, and when: the image's first request is the page's, once; with `preload` the display's
// scripts and painter are asked for by the time boot() resolves and attach() asks for none of them. Only facts that do
// not depend on timing: which requests the server saw, and how many, before and after a call returned. Each box in a
// context of its own (an empty HTTP cache) on a bare page, with an image of its own: both under names of this run
// (another browser's run may share the tree).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HEAD_PROBE } from '../../../src/shared/image-head.ts';
import { manyFiles } from '../../integration/image-cases.ts';

const SCRIPTS = ['display.js', 'screen.js', 'shell.js', 'desktop.js', 'display.worker.js'];
const PAGE = `<!doctype html><meta charset="utf-8"><title>boot order</title>
<script type="module">
  import { boot } from './dist/h5box.js';
  window.boot = boot;
  window.container = () => {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:500px';
    document.body.append(el);
    return el;
  };
</script>`;

export default async function ({ page, step, assert, root, server, url, requested }) {
  const seen = requested.length;
  const run = randomBytes(4).toString('hex');
  const image = `e2e-boot-${run}.h5img`;
  const html = `e2e-boot-${run}.html`;
  fs.writeFileSync(path.join(root, 'demo', image), manyFiles(3000).image);
  fs.writeFileSync(path.join(root, 'demo', html), PAGE);
  const log = [];
  const note = (req) => log.push({ url: req.url.split('?')[0], range: req.headers.range ?? null });
  server.on('request', note);
  const browser = page.context().browser();
  const count = (log, suffix) => log.filter((e) => e.url.endsWith(suffix)).length;
  const heads = (log) => log.filter((e) => e.url.endsWith(`/${image}`) && e.range === `bytes=0-${HEAD_PROBE - 1}`).length;

  /** A box booted with `options` on a bare page of a new context: `at(...)` is what the server has seen since boot() was called. */
  async function withBox(options, body) {
    const context = await browser.newContext();
    try {
      // The library as built for the page (dist/), served where the demo's own copies of its scripts are.
      await context.route('**/dist/h5box.js', (route) => route.fulfill({ path: path.join(root, 'dist/h5box.js'), contentType: 'text/javascript' }));
      const p = await context.newPage();
      await p.goto(new URL(html, url).href);
      await p.waitForFunction(() => window.boot, null, { timeout: 60000 });
      const from = log.length;
      const mode = await p.evaluate(
        async ([image, options]) => {
          // Where a frame cannot be moved into the screen's element afterwards (no moveBefore(): WebKit 26.6), it is made in it.
          if (options.frame && typeof Element.prototype.moveBefore !== 'function') options.frame = { url: options.frame, parent: (window.el = window.container()) };
          window.box = await window.boot({ rootfs: new URL(image, location.href).href, ...options });
          return window.box.mode ?? 'full';
        },
        [image, options],
      );
      assert.equal(mode, 'full');
      await body({ p, at: () => log.slice(from) });
      await p.evaluate(() => window.box.shutdown());
    } finally {
      await context.close();
    }
  }
  /** Shows the box's display on the page, a desktop or not. */
  const attach = (p, desktop) =>
    p.evaluate(async (desktop) => {
      await window.box.display.enable();
      await window.box.display.attach(window.el ?? window.container(), desktop ? { desktop: true } : {});
    }, desktop);

  try {
    await step("boot() makes the image's first request once, and asks for no script of the display", async () => {
      await withBox({}, async ({ at }) => {
        assert.equal(heads(at()), 1, JSON.stringify(at()));
        for (const s of SCRIPTS) assert.equal(count(at(), s), 0, `${s} asked for without preload`);
      });
    });

    for (const [preload, wanted, not] of [
      ['desktop', SCRIPTS, []],
      ['display', ['display.js', 'screen.js', 'display.worker.js'], ['shell.js', 'desktop.js']],
    ]) {
      await step(`preload: '${preload}': its scripts are asked for once by the time boot() returns, and attach() asks for no more`, async () => {
        await withBox({ preload }, async ({ p, at }) => {
          // display.js is what the kernel's boot message waits for; the others are asked for at the same moment.
          for (const s of wanted) assert.equal(count(at(), s), 1, `${s} at boot: ${JSON.stringify(at())}`);
          for (const s of not) assert.equal(count(at(), s), 0, `${s} at boot`);
          assert.equal(heads(at()), 1, "the image's first request, once");
          const before = at().length;
          await attach(p, preload === 'desktop');
          const later = at().slice(before);
          for (const s of wanted) assert.equal(count(later, s), 0, `${s} asked for again by attach(): ${JSON.stringify(later)}`);
          assert.equal(heads(at()), 1, 'no second first request');
        });
      });
    }

    await step("preload: 'display', then a desktop attached: what the preload did not name is asked for by attach(), once each, and nothing twice", async () => {
      await withBox({ preload: 'display' }, async ({ p, at }) => {
        await attach(p, true);
        for (const s of SCRIPTS) assert.equal(count(at(), s), 1, `${s}: ${JSON.stringify(at())}`);
      });
    });

    await step("preload without cacheWorkerScript: the page does not fetch display.js; the kernel's own request, once, when it loads the display", async () => {
      await withBox({ preload: 'display', cacheWorkerScript: false }, async ({ p, at }) => {
        assert.equal(count(at(), 'display.js'), 0);
        assert.equal(count(at(), 'screen.js'), 1);
        await p.evaluate(() => window.box.display.enable());
        assert.equal(count(at(), 'display.js'), 1);
      });
    });

    await step('preload in a frame on another origin: the frame asks for them as the box starts, and attach() for no more', async () => {
      // The same server under its other name is another origin; the image is the frame's to read, from its own.
      const there = `http://localhost:${new URL(url).port}`;
      await withBox({ preload: 'desktop', frame: `${there}/dist/frame.html`, rootfs: `${there}/${image}` }, async ({ p, at }) => {
        for (const s of SCRIPTS) assert.equal(count(at(), s), 1, `${s} at boot: ${JSON.stringify(at())}`);
        assert.equal(heads(at()), 1, "the image's first request, the kernel's");
        const before = at().length;
        await attach(p, true);
        const later = at().slice(before);
        for (const s of SCRIPTS) assert.equal(count(later, s), 0, `${s} asked for again by attach(): ${JSON.stringify(later)}`);
      });
    });

    await step('without preload attach() asks for its scripts and painter together, once each', async () => {
      await withBox({}, async ({ p, at }) => {
        await attach(p, true);
        for (const s of SCRIPTS) assert.equal(count(at(), s), 1, `${s}: ${JSON.stringify(at())}`);
      });
    });
  } finally {
    server.off('request', note);
    fs.rmSync(path.join(root, 'demo', image), { force: true });
    fs.rmSync(path.join(root, 'demo', html), { force: true });
  }
  // Boxes of its own: run.mjs counts worker-script downloads per load of the page (as 10-clock.mjs).
  for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
}
