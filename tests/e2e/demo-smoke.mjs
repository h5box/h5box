#!/usr/bin/env node
// Checks a running demo in headless Chromium against the real internet: the
// page as a visitor opens it, then the same box in a frame on another origin.
// Not part of `npm run test:e2e`: it needs the internet, a gateway and an image
// with the optional programs (BusyBox, curl, git, Python, Node.js with its
// native library, npm). Run it by hand after changes to a network protocol, on
// a machine without TLS interception. Last: a Vite project from the real
// registry, its dev server in the preview with a hot update, and a build.
//
// Usage: NET=ws://localhost:8090/<token>/ node tests/e2e/demo-smoke.mjs [page|frame]
//   NET       the Wisp gateway (gateway/), token included
//   DEMO      the demo, on the origin that hosts the box   (default http://localhost:8080/)
//   EMBEDDER  the same server under another origin         (default http://127.0.0.1:8080/)

import { createRequire } from 'node:module';

// Playwright is not a dependency of this package (see run.mjs).
const { chromium } = createRequire(import.meta.url)('playwright');

const demo = process.env.DEMO ?? 'http://localhost:8080/';
const embedder = process.env.EMBEDDER ?? 'http://127.0.0.1:8080/';
if (!process.env.NET) throw new Error('NET: the URL of a Wisp gateway is required');
const query = `node=1&net=${encodeURIComponent(process.env.NET)}`;
const MODES = {
  page: `${demo}?${query}`,
  frame: `${embedder}?frame=${encodeURIComponent(new URL('dist/frame.html', demo))}&${query}`,
};

const FILES = {
  'get.js': `
    require('https').get('https://registry.npmjs.org/is-number/latest', (r) => {
      const protocol = r.socket.getProtocol();
      let n = 0;
      r.on('data', (d) => (n += d.length)).on('end', () => console.log(r.statusCode, protocol, n > 100));
    });`,
  'fetch.js': `
    fetch('https://example.com/').then(async (r) =>
      console.log(r.status, r.headers.get('content-encoding'), (await r.text()).includes('Example Domain')));`,
  'expired.js': `
    require('https').get('https://expired.badssl.com/', (r) => console.log('status', r.statusCode))
      .on('error', (e) => console.log(e.code));`,
  'threads.js': `
    const { Worker } = require('worker_threads'); const zlib = require('zlib'); const crypto = require('crypto');
    const w = new Worker('require("worker_threads").parentPort.postMessage(require("worker_threads").workerData * 2)', { eval: true, workerData: 21 });
    w.on('message', (n) => {
      const packed = zlib.brotliCompressSync(Buffer.from('framed'.repeat(100)));
      const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const ok = crypto.verify('sha256', packed, key.publicKey, crypto.sign('sha256', packed, key.privateKey));
      console.log(n, zlib.brotliDecompressSync(packed).length, ok);
    });
    w.on('exit', (code) => process.exit(code));`,
  'server.js': `
    const app = require('express')();
    app.get('/', (req, res) => res.send('<!doctype html><title>express in the box</title><h1>hello</h1>'));
    app.get('/hello/:name', (req, res) => res.json({ hello: req.params.name, node: process.version }));
    app.listen(3000, () => console.log('listening'));`,
  'https.py': `
import ssl, urllib.request
r = urllib.request.urlopen('https://pypi.org/simple/pip/')
print(r.status, ssl.OPENSSL_VERSION.split()[0])
`,
};

// [name, shell script (run in /root/smoke), what its output must match, modes (default: both)]
const CHECKS = [
  ['system', 'busybox | head -1; uname -sm; node -v; python3 -V; git --version; npm -v', /^BusyBox v[^]*Linux[^]*\nv\d+\.[^]*Python 3\.[^]*git version[^]*\n\d+\.\d+\.\d+\n$/],
  ['curl over https', "curl -sS -o /dev/null -w '%{http_code}\\n' https://example.com/", /^200\n$/],
  ['wget over https', "wget -q -O - https://example.com/ 2>/dev/null | grep -c 'Example Domain'", /^[1-9]\d*\n$/, ['page']],
  ['node https.get (the npm registry)', 'node get.js', /^200 TLSv1\.[23] true\n$/],
  ['node fetch (example.com)', 'node fetch.js', /^200 (br|gzip|null) true\n$/],
  ['node refuses an expired certificate', 'node expired.js', /^CERT_HAS_EXPIRED\n$/, ['page']],
  ['node worker thread, crypto, Brotli', 'node threads.js', /^42 600 true\n$/],
  ['npm install is-number express', `npm install is-number express --no-audit --no-fund --loglevel=error && node -e "console.log(require('is-number')('5e3'), typeof require('express'))"`, /true function\n$/],
  ['npx cowsay', 'npx --yes cowsay moo', /< moo >/, ['page']],
  ['python urllib over https', 'python3 https.py', /^200 OpenSSL\n$/],
  ['pip install six', 'python3 -m pip install -q --disable-pip-version-check --root-user-action=ignore six 2>&1 | grep -v WARNING; python3 -c "import six; print(six.__version__)"', /^\d+\.\d+/m, ['page']],
  ['git clone over https', 'rm -rf hw && git clone -q --depth 1 https://github.com/octocat/Hello-World hw && ls hw', /README/, ['page']],
];

const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no result in ${ms} ms`)), ms))]);

/** Runs the checks in one mode; resolves with the number that failed. */
async function check(browser, mode) {
  let failed = 0;
  const p = await (await browser.newContext()).newPage();
  const errors = [];
  p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  p.on('pageerror', (e) => errors.push(String(e)));
  const report = (name, ok, since, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${mode}: ${name} (${Date.now() - since} ms)`);
    if (!ok) console.log(`     ${String(detail).trim().split('\n').join('\n     ')}`);
    if (!ok) failed++;
  };
  let t0 = Date.now();
  await p.goto(MODES[mode]);
  await p.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
  report(`boots, cross-origin isolated, ${p.frames().length} frames`, await p.evaluate(() => crossOriginIsolated), t0, 'not isolated');
  await p.evaluate(async (files) => {
    await window.h5box.run('/bin/mkdir', ['-p', '/root/smoke']);
    for (const [name, text] of Object.entries(files)) await window.h5box.writeFile(`/root/smoke/${name}`, text);
  }, FILES);
  const sh = (script) =>
    p.evaluate(async (script) => {
      let out = '';
      const add = (d) => (out += new TextDecoder().decode(d));
      const code = await window.h5box.run('/bin/sh', ['-c', script], { cwd: '/root/smoke', onStdout: add, onStderr: add });
      return { code, out };
    }, script);
  for (const [name, script, expect, modes] of CHECKS) {
    if (modes && !modes.includes(mode)) continue;
    t0 = Date.now();
    const r = await within(240000, sh(script), name).catch((err) => ({ code: -1, out: String(err) }));
    report(name, expect.test(r.out), t0, `exit ${r.code}: ${r.out}`);
  }

  // An Express server in the box: through box.fetch, in the page's preview, and (not in a frame, whose
  // portals only load inside the embedding page) by its portal URL.
  t0 = Date.now();
  const answer = await within(
    60000,
    p.evaluate(async (byUrl) => {
      const wait = async (what) => {
        for (let i = 0; i < 800 && !what(); i++) await new Promise((r) => setTimeout(r, 25));
        return what();
      };
      let out = '';
      const add = (d) => (out += new TextDecoder().decode(d));
      window.h5box.run('/usr/bin/node', ['server.js'], { cwd: '/root/smoke', onStdout: add, onStderr: add });
      if (!(await wait(() => out.includes('listening')))) return `the server did not start: ${out}`;
      const direct = await window.h5box.fetch(3000, { path: '/hello/box' });
      const link = await wait(() => document.querySelector('#portals a'));
      if (!link) return 'the page lists no portal';
      const viaUrl = byUrl ? await (await fetch(new URL('hello/page', link.href))).text() : '';
      return `${direct.status} ${new TextDecoder().decode(direct.body)} ${viaUrl}`;
    }, mode === 'page'),
    'express',
  ).catch(String);
  const hello = (name) => `\\{"hello":"${name}","node":"v[\\d.]+"\\}`;
  report('an Express server through its portal', new RegExp(`^200 ${hello('box')} ${mode === 'page' ? hello('page') : ''}$`).test(answer), t0, answer);
  t0 = Date.now();
  const preview = await within(30000, (async () => {
    for (;;) {
      for (const f of p.frames()) if ((await f.title().catch(() => '')) === 'express in the box') return true;
      await p.waitForTimeout(100);
    }
  })(), 'preview').catch(String);
  report("the page's preview shows the server's page", preview === true, t0, preview);

  // Vite 8 as `npm create vite` sets it up: npm picks rolldown's WebAssembly binding (process.arch is
  // wasm32), the dev server's page shows in the preview, an edited stylesheet updates it without a reload.
  t0 = Date.now();
  const created = await within(
    300000,
    sh('rm -rf app && npm create --yes vite@latest app -- --template vanilla --no-interactive >/dev/null 2>&1; cd app && npm install --no-audit --no-fund --loglevel=error 2>&1 && ls node_modules/@rolldown'),
    'create-vite',
  ).catch((err) => ({ code: -1, out: String(err) }));
  report('npm create vite, npm install (rolldown for wasm32)', /binding-wasm32-wasi/.test(created.out), t0, `exit ${created.code}: ${created.out}`);
  t0 = Date.now();
  const dev = await within(
    120000,
    p.evaluate(async () => {
      window.viteOut = '';
      const add = (d) => (window.viteOut += new TextDecoder().decode(d));
      window.viteProc = window.h5box.run('/bin/sh', ['-c', 'exec npm run dev -- --port 5173'], { cwd: '/root/smoke/app', onStdout: add, onStderr: add });
      for (let i = 0; i < 4000 && !/ready in/.test(window.viteOut); i++) await new Promise((r) => setTimeout(r, 25));
      return window.viteOut;
    }),
    'vite dev',
  ).catch(String);
  report('vite dev server starts', /ready in/.test(dev), t0, dev);
  t0 = Date.now();
  const viteFrame = await within(60000, (async () => {
    for (;;) {
      for (const f of p.frames()) {
        if ((await f.title().catch(() => '')) === 'app' && (await f.textContent('#app h1').catch(() => null)) === 'Get started') return f;
      }
      await p.waitForTimeout(100);
    }
  })(), 'vite preview').catch(String);
  report("the preview shows Vite's page", typeof viteFrame === 'object', t0, viteFrame);
  if (typeof viteFrame === 'object') {
    t0 = Date.now();
    const hot = await within(30000, (async () => {
      await viteFrame.evaluate(() => (window.notReloaded = true));
      await p.evaluate(async () => {
        const css = await window.h5box.readFile('/root/smoke/app/src/style.css', 'utf-8');
        await window.h5box.writeFile('/root/smoke/app/src/style.css', `${css}\n#app h1 { color: rgb(1, 2, 3); }\n`);
      });
      await viteFrame.waitForFunction(() => getComputedStyle(document.querySelector('#app h1')).color === 'rgb(1, 2, 3)', null, { timeout: 20000 });
      return viteFrame.evaluate(() => window.notReloaded === true);
    })(), 'hot update').catch(String);
    report('an edited stylesheet updates the preview without a reload', hot === true, t0, hot);
  }
  t0 = Date.now();
  // Vite's client in the preview may ask the stopped server once before the preview moves on (a 502).
  const beforeStop = errors.length;
  const stopped = await within(30000, p.evaluate(async () => {
    await window.viteProc.kill();
    await window.viteProc.exited;
    for (let i = 0; i < 400 && document.querySelector('#portals a[data-port="5173"]'); i++) await new Promise((r) => setTimeout(r, 25));
    return !document.querySelector('#portals a[data-port="5173"]');
  }), 'vite stop').catch(String);
  report('the portal goes when the dev server stops', stopped === true, t0, stopped);
  await p.waitForTimeout(2000);
  for (let i = errors.length - 1; i >= beforeStop; i--) if (/status of 502/.test(errors[i])) errors.splice(i, 1);
  if (mode === 'page') {
    // lightningcss (Vite's CSS minifier) has no WebAssembly build npm would pick: its separate Wasm package stands in
    // (npm applies a new override to a fresh install only).
    t0 = Date.now();
    const built = await within(
      300000,
      sh('cd app && npm pkg set overrides.lightningcss=npm:lightningcss-wasm@^1.33.0 && rm -rf node_modules package-lock.json && npm install --no-audit --no-fund --loglevel=error 2>&1 && npm run build 2>&1 | tail -6'),
      'vite build',
    ).catch((err) => ({ code: -1, out: String(err) }));
    report('vite build (lightningcss-wasm in place of lightningcss)', /✓ built in/.test(built.out), t0, `exit ${built.code}: ${built.out}`);
  }
  report('nothing in the console', errors.length === 0, Date.now(), errors.map((e) => e.slice(0, 300)).join('\n'));
  await p.context().close();
  return failed;
}

const browser = await chromium.launch();
console.log(`Chromium ${browser.version()}`);
let failed = 0;
for (const mode of process.argv[2] ? [process.argv[2]] : Object.keys(MODES)) failed += await check(browser, mode);
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
