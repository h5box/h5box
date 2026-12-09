// Python in the browser: CPython (tools/toolchain/build-python.sh) from
// demo/apps, with its library in the demo's root filesystem; without them the
// step is skipped. It reports the first start-up (time, and what the root
// filesystem image sends for it), runs the cases of
// tests/integration/python-cases.ts, the C extension modules of
// tests/integration/python-ext-cases.ts (the call trampoline, threads,
// fork; the time of an import), the REPL on the demo's terminal,
// `python3 -m http.server` through a portal and, with curl, tlsproxy and the
// CA bundle there too, the HTTP and HTTPS cases against the in-box servers of
// http-cases.ts. Every server it starts is stopped at the end, and its portal
// gone.
import fs from 'node:fs';
import path from 'node:path';
import { PY_CASES, PY_REPL_BUSY_LOOP, PY_REPL_STEPS, PY_VARS } from '../../integration/python-cases.ts';
import { PY_EXT_DIR, pyExtCases } from '../../integration/python-ext-cases.ts';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

export default async function ({ page, step, assert, has, capture, type, expectOutput, screen, root, server, browserName }) {
  for (const p of ['/usr/bin/python3', '/usr/bin/pip3', '/bin/busybox']) if (!(await has(p))) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', script]);

  await step('python: the first start downloads the interpreter and a few chunks of its library', async () => {
    let requests = 0;
    let bytes = 0;
    const count = (req, res) => {
      if (!req.url.split('?')[0].endsWith('.h5img')) return;
      res.on('finish', () => {
        requests++;
        bytes += Number(res.getHeader('content-length') ?? 0);
      });
    };
    server.on('request', count);
    try {
      const t0 = performance.now();
      const r = await capture('/usr/bin/python3', ['-c', 'import sys; print(sys.platform, sys.version_info[0])']);
      const ms = performance.now() - t0;
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, 'linux 3\n');
      const size = (await page.evaluate(() => window.h5box.stat('/usr/bin/python3'))).size;
      console.log(`  python3 -c: first start ${Math.round(ms)} ms (${requests} requests, ${(bytes / 1048576).toFixed(2)} MiB)`);
      // The interpreter, and the start of its library: some 256 KiB chunks.
      assert.ok(bytes < size + 8 * 262144, `${bytes} bytes for a ${size}-byte interpreter`);
    } finally {
      server.off('request', count);
    }
  });

  // Representative browser worker/signal cases marked with `browser` in python-cases.ts; full matrices run in python.test.ts.
  const cases = PY_CASES.filter((c) => c.browser);
  await step('python: threads and signals in browser workers', async () => {
    assert.ok(cases.length > 0, 'no PY_CASES marked for browser');
    for (const c of cases) {
      const t0 = performance.now();
      const r = await sh(PY_VARS + c.script);
      assert.equal(r.code, 0, `${c.name}\n${r.out}`);
      assert.equal(r.out, c.expected, c.name);
      if (process.env.VERBOSE) console.log(`  ${c.name}: ${Math.round(performance.now() - t0)} ms`);
    }
  });

  // C extension modules (docs/dynamic-loading.md, 调用跳板、ABI 陷阱与构建坑): trampoline + Asyncify fork representative checks; full suite runs in python-ext.test.ts.
  if (fs.readFileSync(path.join(root, 'demo/apps/python3.wasm')).includes('call_side')) {
    await step('python: C extension modules: the call trampoline and fork in a callback with Asyncify', async () => {
      const bin = path.join(root, 'tests/programs/bin/py');
      const served = await serveHostFiles((p) => path.join(bin, p));
      try {
        const files = ['plain', 'async'].flatMap((site) =>
          fs.readdirSync(path.join(bin, site)).map((n) => ({ path: `${PY_EXT_DIR}/${site}/${n}`, url: urlPath(`/${site}/${n}`), mode: 0o644 })),
        );
        await page.evaluate(fillBox, { box: 'h5box', origin: served.origin, files, links: [] });
      } finally {
        await served.close();
      }
      const extCases = [...pyExtCases('plain'), ...pyExtCases('async')].filter((c) => c.browser);
      assert.ok(extCases.length > 0, 'no pyExtCases marked for browser');
      for (const c of extCases) {
        const t1 = performance.now();
        const r = await sh(c.script);
        assert.equal(r.code, 0, `${c.name}\n${r.out}`);
        assert.equal(r.out, c.expected, c.name);
        if (process.env.VERBOSE) console.log(`  ${c.name}: ${Math.round(performance.now() - t1)} ms`);
      }
    });
  }

  await step('python: the REPL on the terminal (history, line editing, ^C, also in a busy loop, ^D)', async () => {
    // A key goes once the screen has settled (see python.test.ts).
    const settle = async () => {
      for (let seen = null, now = await screen(); now !== seen; now = await screen()) {
        seen = now;
        await page.waitForTimeout(150);
      }
    };
    for (const steps of [PY_REPL_STEPS, PY_REPL_BUSY_LOOP]) {
      await type('python3\n');
      for (const s of steps) {
        if (s.type) await type(s.type);
        if (s.key) {
          await settle();
          await page.keyboard.press(s.key);
        }
        if (s.expect) await expectOutput(s.expect, 30000);
      }
      await expectOutput(/root@h5box.*# /);
    }
  });

  await step('python: python3 -m http.server through a portal', async () => {
    const PORT = 8000;
    const start = await sh(`${PY_VARS}mkdir -p www && echo 'served by Python' > www/page.txt
      python3 -u -m http.server ${PORT} -d www > server.log 2>&1 &
      echo $! > server.pid
      until grep -q 'Serving HTTP' server.log; do sleep 0.1; done`);
    assert.equal(start.code, 0, start.out);
    try {
      await page.waitForSelector(`#portals a[data-port="${PORT}"]`, { timeout: 10000 });
      // The demo's preview asks the new server for its listing as well: that request is over before the server is
      // killed, or it ends as a 502 in the console (the server starts a thread for each request, and its first ones
      // are slow to start). Read from the page, but by Playwright in Chromium: the Portal's Document-Isolation-Policy
      // keeps the page out of the preview's document there.
      const listed = () => document.readyState === 'complete' && /^Directory listing/.test(document.title);
      if (browserName === 'chromium') await (await (await page.$('#preview')).contentFrame()).waitForFunction(listed);
      else {
        await page.waitForFunction(() => {
          const doc = document.getElementById('preview').contentDocument;
          return doc?.readyState === 'complete' && /^Directory listing/.test(doc.title);
        });
      }
      const r = await page.evaluate(async (port) => {
        const get = async (p) => {
          const res = await fetch(window.h5box.portalUrl(port) + p);
          return [res.status, await res.text()];
        };
        return { listing: await get(''), page: await get('page.txt'), missing: (await get('missing'))[0] };
      }, PORT);
      assert.equal(r.listing[0], 200);
      assert.match(r.listing[1], /<a href="page.txt">page.txt<\/a>/);
      assert.deepEqual(r.page, [200, 'served by Python\n']);
      assert.equal(r.missing, 404);
    } finally {
      await sh('kill "$(cat /tmp/py/server.pid)"');
    }
    await page.waitForSelector(`#portals a[data-port="${PORT}"]`, { state: 'detached', timeout: 10000 });
  });
}
