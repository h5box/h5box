#!/usr/bin/env node
// Checks a running demo in a headless browser against the real internet: the
// page as a visitor opens it, then the same box in a frame on another origin.
// Not part of `npm run test:e2e`: it needs the internet, a gateway and an image
// with the optional programs (BusyBox, curl, git, Python, Node.js with its
// native library, npm). Run it by hand after changes to a network protocol, on
// a machine without TLS interception. Last: a Vite project from the real
// registry, its dev server in the preview with a hot update, and a build;
// then each of create-vite's main templates (React, Vue, Svelte, vanilla-ts):
// build, dev server with a hot update that keeps state, preview, ESLint,
// svelte-check, and vitest with happy-dom and jsdom; then what runs esbuild
// and Rollup 4 (Vite 7 and 5, esbuild itself, tsx, tsup) (page mode only).
//
// Usage: NET=ws://localhost:8090/<token>/ node tests/e2e/demo-smoke.mjs [page|frame]
//   NET       the Wisp gateway (gateway/), token included
//   UDP       1: also the UDP checks (the gateway then runs with --allow-udp 53,123)
//   DEMO      the demo's developer view, on the origin that hosts the box   (default http://localhost:8080/dev.html)
//   EMBEDDER  the same page under another origin            (default http://127.0.0.1:8080/dev.html)
//   BROWSER   chromium, firefox or webkit                  (default chromium)

import { createRequire } from 'node:module';

// Playwright is not a dependency of this package (see run.mjs).
const playwright = createRequire(import.meta.url)('playwright');
const browserName = process.env.BROWSER || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(browserName)) throw new Error(`BROWSER=${browserName}: chromium, firefox or webkit`);

const demo = process.env.DEMO ?? 'http://localhost:8080/dev.html';
const embedder = process.env.EMBEDDER ?? 'http://127.0.0.1:8080/dev.html';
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

/**
 * Outbound UDP (UDP=1; the gateway allows it with `--allow-udp 53,123`): BusyBox nslookup asks a public DNS server
 * itself, ntpd asks the NTP pool (a box's clock is its own: setting it changes nothing outside). nslookup
 * tries a query twice in 5 s; where the way to the server loses datagrams, that is not always enough (on
 * the workstation 9 of 50 replies from 8.8.8.8 are lost without h5box too): up to three runs.
 */
async function udp(sh, report) {
  const nslookup = "for i in 1 2 3; do nslookup example.com 8.8.8.8 > ns.out; grep -q -E '^Address: [0-9.]+$' ns.out && break; done; cat ns.out";
  for (const [name, script, expect] of [
    ['nslookup asks a public DNS server over UDP', nslookup, /Name:\s+example\.com\nAddress:\s+\d+\.\d+\.\d+\.\d+/],
    ['ntpd asks the NTP pool over UDP', 'ntpd -d -n -q -p pool.ntp.org 2>&1 | grep -m 1 "reply from"', /^ntpd: reply from [\d.]+: offset:[-+]\d/],
  ]) {
    const t0 = performance.now();
    const r = await within(60000, sh(script), name).catch((err) => ({ code: -1, out: String(err) }));
    report(name, expect.test(r.out), t0, `exit ${r.code}: ${r.out}`);
  }
}

const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no result in ${ms} ms`)), ms))]);

// A Vite build that ended well. Node's own warnings are left out: a deprecation's text speaks of "errors", and where
// frames carry no file (JavaScriptCore) Node prints the ones it keeps quiet about for code inside node_modules.
const builtCleanly = (out) => /✓ built in/.test(out) && !/error/i.test(out.replace(/gzip/g, '').replace(/^\(node:\d+\).*$/gm, ''));

// create-vite's templates as its documentation has them: [template, options]. `component` is the file with the
// counter ("Count is {count}") that the dev server's check edits; `eslint` makes the React template's ESLint variant.
const TEMPLATES = [
  ['react-ts', { component: 'src/App.tsx', vitest: true }],
  ['react', { eslint: true }],
  ['vue-ts', { component: 'src/components/HelloWorld.vue' }],
  ['vue', {}],
  // Svelte 5's hot update keeps no component state: the counter starts again.
  ['svelte-ts', { component: 'src/lib/Counter.svelte', check: true, resetsState: true }],
  ['svelte', {}],
  ['vanilla-ts', {}],
];

/**
 * Each template from the real registry: create, install, build (type checks included; the image's stand-ins
 * for native packages without a wasm32 build); for the three with a component, the dev server in the preview
 * with a hot update that keeps the counter's state, then `npm run preview`; ESLint, svelte-check, vitest.
 */
/**
 * node:http2 and fetch against sites that speak HTTP/2: ALPN must pick h2 for both (fetch's
 * connection is seen through undici's diagnostics channel).
 */
async function nodeHttp2(p, sh, report) {
  await p.evaluate((text) => window.h5box.writeFile('/root/smoke/h2.js', text), `
    const http2 = require('http2'); const dc = require('diagnostics_channel');
    const url = process.argv[2]; const out = []; const seen = [];
    dc.subscribe('undici:client:connected', ({ socket }) => seen.push(socket.alpnProtocol));
    const client = http2.connect(url);
    client.on('error', (e) => { console.log('error', e.code, e.message); process.exit(1); });
    const req = client.request({ ':path': '/' });
    req.on('response', (h) => out.push(h[':status'], client.alpnProtocol));
    req.resume();
    req.on('end', async () => {
      client.close();
      const r = await fetch(url);
      await r.arrayBuffer();
      console.log(out.concat(r.status, seen.join(',')).join(' '));
    });`);
  for (const site of ['https://www.google.com/', 'https://www.cloudflare.com/', 'https://nghttp2.org/']) {
    const t0 = performance.now();
    const r = await within(60000, sh(`node h2.js ${site}`), site).catch((err) => ({ code: -1, out: String(err) }));
    report(`http2.connect and fetch speak h2 to ${site}`, /^[23]\d\d h2 200 h2(,h2)*$/m.test(r.out), t0, `exit ${r.code}: ${r.out}`);
  }
}

async function templates(p, sh, report) {
  const run = (what, ms, script) =>
    within(ms, sh(script), what).then((r) => ({ ...r, out: r.out.replace(/\x1b\[[0-9;]*m/g, '') }), (err) => ({ code: -1, out: String(err) }));
  const counter = (text) =>
    within(60000, (async () => {
      for (;;) {
        for (const f of p.frames()) {
          const t = await f.textContent('button.counter', { timeout: 100 }).catch(() => null);
          if (t !== null && text.test(t)) return f;
        }
        await p.waitForTimeout(100);
      }
    })(), `a preview with ${text}`).catch(String);
  const serve = (script, ready) =>
    within(120000, p.evaluate(async ({ script, ready }) => {
      window.feOut = '';
      const add = (d) => (window.feOut += new TextDecoder().decode(d));
      window.feProc = window.h5box.run('/bin/sh', ['-c', `exec ${script}`], { cwd: window.feDir, onStdout: add, onStderr: add });
      for (let i = 0; i < 4000 && !new RegExp(ready).test(window.feOut); i++) await new Promise((r) => setTimeout(r, 25));
      return window.feOut;
    }, { script, ready: ready.source }), script).catch(String);
  const stop = (port) =>
    within(30000, p.evaluate(async (port) => {
      await window.feProc.kill();
      await window.feProc.exited;
      for (let i = 0; i < 400 && document.querySelector(`#portals a[data-port="${port}"]`); i++) await new Promise((r) => setTimeout(r, 25));
      return !document.querySelector(`#portals a[data-port="${port}"]`);
    }, port), 'stop').catch(String);

  for (const [template, opts] of TEMPLATES) {
    const dir = `t-${template}`;
    let t0 = performance.now();
    const created = await run('create', 300000, `rm -rf ${dir} && npm create --yes vite@latest ${dir} -- --template ${template}${opts.eslint ? ' --eslint' : ''} --no-interactive >/dev/null 2>&1; cd ${dir} && npm install --no-audit --no-fund --loglevel=error 2>&1 | tail -3 && ls node_modules/.bin/vite`);
    report(`${template}: npm create vite, npm install`, created.code === 0, t0, `exit ${created.code}: ${created.out}`);
    if (created.code !== 0) continue;
    t0 = performance.now();
    const built = await run('build', 300000, `cd ${dir} && npm run build 2>&1 | tail -12`);
    report(`${template}: npm run build`, builtCleanly(built.out), t0, `exit ${built.code}: ${built.out}`);
    if (opts.eslint) {
      t0 = performance.now();
      const lint = await run('lint', 120000, `cd ${dir} && npm run lint 2>&1 | tail -5`);
      report(`${template}: npm run lint (ESLint)`, lint.code === 0 && /eslint \./.test(lint.out), t0, `exit ${lint.code}: ${lint.out}`);
    }
    if (opts.check) {
      t0 = performance.now();
      const check = await run('check', 180000, `cd ${dir} && npm run check 2>&1 | tail -4`);
      report(`${template}: npm run check (svelte-check, tsc)`, /svelte-check found 0 errors/.test(check.out), t0, `exit ${check.code}: ${check.out}`);
    }
    if (opts.component) {
      await p.evaluate((dir) => (window.feDir = `/root/smoke/${dir}`), dir);
      t0 = performance.now();
      const dev = await serve('npm run dev -- --port 5180', /ready in/);
      report(`${template}: npm run dev`, /ready in/.test(dev), t0, dev);
      t0 = performance.now();
      const frame = await counter(/count is 0/i);
      report(`${template}: the preview shows the counter`, typeof frame === 'object', t0, frame);
      if (typeof frame === 'object') {
        t0 = performance.now();
        const hot = await within(30000, (async () => {
          await frame.click('button.counter');
          await frame.waitForFunction(() => /1/.test(document.querySelector('button.counter').textContent));
          await frame.evaluate(() => (window.notReloaded = true));
          await p.evaluate(async (file) => {
            const text = await window.h5box.readFile(file, 'utf-8');
            await window.h5box.writeFile(file, text.replace('Count is', 'Clicked'));
          }, `/root/smoke/${dir}/${opts.component}`);
          // Vue's template leaves white space around the text.
          await frame.waitForFunction(() => /^Clicked/.test(document.querySelector('button.counter').textContent.trim()), null, { timeout: 20000 });
          return `${(await frame.textContent('button.counter')).trim()} ${await frame.evaluate(() => window.notReloaded === true)}`;
        })(), 'hot update').catch(String);
        const expected = opts.resetsState ? 'Clicked 0 true' : 'Clicked 1 true';
        report(`${template}: an edited component updates in place${opts.resetsState ? '' : ', its state kept'}`, hot === expected, t0, hot);
      }
      t0 = performance.now();
      report(`${template}: the portal goes when the dev server stops`, (await stop(5180)) === true, t0, 'still listed');
      t0 = performance.now();
      const preview = await serve('npm run preview -- --port 4180', /Local:/);
      const built = /Local:/.test(preview) ? await counter(/count is 0/i) : preview;
      report(`${template}: npm run preview shows the build`, typeof built === 'object', t0, built);
      await stop(4180);
    }
    if (opts.vitest) {
      t0 = performance.now();
      await p.evaluate(async (dir) => {
        await window.h5box.writeFile(`${dir}/src/sum.test.ts`, "import { expect, test } from 'vitest';\ntest('adds', () => { expect(1 + 2).toBe(3); });\n");
        await window.h5box.writeFile(`${dir}/src/App.test.tsx`, "import { expect, test } from 'vitest';\nimport { render, screen, fireEvent } from '@testing-library/react';\nimport App from './App';\n" +
          "test('counts', () => {\n  render(<App />);\n  const b = screen.getByRole('button', { name: /count is|clicked/i });\n  fireEvent.click(b);\n  expect(b.textContent).toMatch(/1/);\n});\n");
      }, `/root/smoke/${dir}`);
      const node = await run('vitest', 300000, `cd ${dir} && npm install -D vitest --no-audit --no-fund --loglevel=error 2>&1 | tail -2; npx vitest run src/sum.test.ts 2>&1 | tail -6`);
      report(`${template}: npm install -D vitest, npx vitest run (node)`, /Tests\s+1 passed/.test(node.out), t0, node.out);
      for (const env of ['happy-dom', 'jsdom']) {
        t0 = performance.now();
        const dom = await run('vitest', 300000, `cd ${dir} && npm install -D ${env} @testing-library/react --no-audit --no-fund --loglevel=error 2>&1 | tail -2; npx vitest run --environment=${env} src/App.test.tsx 2>&1 | tail -12`);
        report(`${template}: vitest with ${env} and Testing Library`, /Tests\s+1 passed/.test(dom.out), t0, dom.out);
      }
    }
  }
}

/**
 * esbuild and Rollup's native binding publish no wasm32 build; the image's stand-ins run esbuild-wasm and
 * @rollup/wasm-node of the same versions instead. Projects as their documentation sets them up, untouched:
 * create-vite 7's React and Vue templates (Vite 7 transforms with esbuild and builds with Rollup) with the dev
 * server in the preview, a hot update that keeps state, and a build; Vite 5's build; esbuild's command line,
 * tsx and tsup.
 */
async function bundlers(p, sh, report) {
  const run = (what, ms, script) =>
    within(ms, sh(script), what).then((r) => ({ ...r, out: r.out.replace(/\x1b\[[0-9;]*m/g, '') }), (err) => ({ code: -1, out: String(err) }));
  for (const [vite, template, component] of [[7, 'react-ts', 'src/App.tsx'], [7, 'vue-ts', 'src/components/HelloWorld.vue'], [5, 'vue-ts']]) {
    const name = `vite@${vite} ${template}`;
    const dir = `v${vite}-${template}`;
    let t0 = performance.now();
    const created = await run('create', 300000, `rm -rf ${dir} && npm create --yes vite@${vite} ${dir} -- --template ${template} --no-interactive >/dev/null 2>&1; cd ${dir} && npm install --no-audit --no-fund --loglevel=error 2>&1 | tail -3 && ls node_modules/.bin/vite`);
    report(`${name}: npm create, npm install (esbuild's install script)`, created.code === 0, t0, `exit ${created.code}: ${created.out}`);
    if (created.code !== 0) continue;
    t0 = performance.now();
    const built = await run('build', 300000, `cd ${dir} && npm run build 2>&1 | tail -12`);
    report(`${name}: npm run build`, builtCleanly(built.out), t0, `exit ${built.code}: ${built.out}`);
    if (!component) continue;
    t0 = performance.now();
    const dev = await within(120000, p.evaluate(async (dir) => {
      window.bundlerOut = '';
      const add = (d) => (window.bundlerOut += new TextDecoder().decode(d));
      window.bundlerProc = window.h5box.run('/bin/sh', ['-c', 'exec npm run dev -- --port 5190'], { cwd: `/root/smoke/${dir}`, onStdout: add, onStderr: add });
      for (let i = 0; i < 4000 && !/ready in/.test(window.bundlerOut); i++) await new Promise((r) => setTimeout(r, 25));
      return window.bundlerOut;
    }, dir), 'dev').catch(String);
    report(`${name}: npm run dev`, /ready in/.test(dev), t0, dev);
    t0 = performance.now();
    // The templates' only button: "count is {count}".
    const frame = await within(60000, (async () => {
      for (;;) {
        for (const f of p.frames()) if (/count is 0/.test((await f.textContent('button', { timeout: 100 }).catch(() => null)) ?? '')) return f;
        await p.waitForTimeout(100);
      }
    })(), 'the preview').catch(String);
    report(`${name}: the preview shows the counter`, typeof frame === 'object', t0, frame);
    if (typeof frame === 'object') {
      t0 = performance.now();
      const hot = await within(30000, (async () => {
        await frame.click('button');
        await frame.waitForFunction(() => /1/.test(document.querySelector('button').textContent));
        await frame.evaluate(() => (window.notReloaded = true));
        await p.evaluate(async (file) => {
          await window.h5box.writeFile(file, (await window.h5box.readFile(file, 'utf-8')).replace('count is', 'Clicked'));
        }, `/root/smoke/${dir}/${component}`);
        await frame.waitForFunction(() => /^Clicked/.test(document.querySelector('button').textContent.trim()), null, { timeout: 20000 });
        return `${(await frame.textContent('button')).trim()} ${await frame.evaluate(() => window.notReloaded === true)}`;
      })(), 'hot update').catch(String);
      report(`${name}: an edited component updates in place, its state kept`, hot === 'Clicked 1 true', t0, hot);
    }
    t0 = performance.now();
    const stopped = await within(30000, p.evaluate(async () => {
      await window.bundlerProc.kill();
      await window.bundlerProc.exited;
      for (let i = 0; i < 400 && document.querySelector('#portals a[data-port="5190"]'); i++) await new Promise((r) => setTimeout(r, 25));
      return !document.querySelector('#portals a[data-port="5190"]');
    }), 'stop').catch(String);
    report(`${name}: the portal goes when the dev server stops`, stopped === true, t0, stopped);
  }

  let t0 = performance.now();
  const tools = await run('install', 300000, `rm -rf /root/smoke/esb && mkdir -p /root/smoke/esb/src && cd /root/smoke/esb && npm init -y >/dev/null &&
    printf 'export const add = (a: number, b: number): number => a + b;\\n' > src/index.ts &&
    printf 'import { add } from "./src/index.ts";\\nconsole.log("tsx", add(2, 3));\\n' > main.ts &&
    npm install -D esbuild tsx tsup typescript --no-audit --no-fund --loglevel=error 2>&1 | tail -3; ls node_modules/.bin`);
  report('npm install -D esbuild tsx tsup typescript', /esbuild[^]*tsup[^]*tsx/.test(tools.out), t0, `exit ${tools.code}: ${tools.out}`);
  const commands = [
    ['npx esbuild --version, a bundle', `npx esbuild --version && npx esbuild main.ts --bundle --minify --platform=node --outfile=out.js 2>&1 && node out.js`, /^0\.\d+\.\d+\n[^]*out\.js[^]*\ntsx 5\n$/],
    ['npx tsx main.ts', 'npx tsx main.ts', /^tsx 5\n$/],
    ['npx tsup', `npx tsup src/index.ts --format esm,cjs 2>&1 | tail -6; node -p "require('./dist/index.js').add(1, 2)"`, /Build success[^]*Build success[^]*\n3\n$/],
  ];
  for (const [what, script, expect] of commands) {
    t0 = performance.now();
    const r = await run(what, 180000, `cd /root/smoke/esb && ${script}`);
    report(what, expect.test(r.out), t0, `exit ${r.code}: ${r.out}`);
  }
}

/**
 * React Router in the preview (src/portal/routing.ts): create-vite's react-ts template with react-router-dom and
 * two routes written for the root, no basename. The dev server's page shows the first route, a link switches to
 * the second, and a reload of the preview comes back to it from the box. `errors`: the console's, see below.
 */
async function routing(p, sh, report, errors) {
  const app = `import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
export default function App() {
  return (
    <BrowserRouter>
      <nav><Link id="to-about" to="/about">About</Link></nav>
      <Routes>
        <Route path="/" element={<h1 id="route">home</h1>} />
        <Route path="/about" element={<h1 id="route">about</h1>} />
      </Routes>
    </BrowserRouter>
  );
}
`;
  let t0 = performance.now();
  const created = await within(300000, sh(`rm -rf router && npm create --yes vite@latest router -- --template react-ts --no-interactive >/dev/null 2>&1; cd router && npm install --no-audit --no-fund --loglevel=error react-router-dom 2>&1 | tail -3 && ls node_modules/react-router-dom/package.json`), 'create').catch((err) => ({ code: -1, out: String(err) }));
  report('react-ts with react-router-dom: npm create vite, npm install', created.code === 0, t0, `exit ${created.code}: ${created.out}`);
  if (created.code !== 0) return;
  await p.evaluate((text) => window.h5box.writeFile('/root/smoke/router/src/App.tsx', text), app);
  t0 = performance.now();
  const dev = await within(120000, p.evaluate(async () => {
    window.routerOut = '';
    const add = (d) => (window.routerOut += new TextDecoder().decode(d));
    window.routerProc = window.h5box.run('/bin/sh', ['-c', 'exec npm run dev -- --port 5182'], { cwd: '/root/smoke/router', onStdout: add, onStderr: add });
    for (let i = 0; i < 4000 && !/ready in/.test(window.routerOut); i++) await new Promise((r) => setTimeout(r, 25));
    return window.routerOut;
  }), 'router dev').catch(String);
  report('react-router: npm run dev', /ready in/.test(dev), t0, dev);
  /** The preview's frame once it shows `route` at `path` in a document it has not shown before. */
  const shown = (route, path) =>
    within(60000, (async () => {
      for (;;) {
        for (const f of p.frames()) {
          const now = await f.evaluate(() => [document.getElementById('route')?.textContent, location.pathname, window.seenBySmoke]).catch(() => []);
          if (now[0] === route && now[1] === path && !now[2]) return f;
        }
        await p.waitForTimeout(100);
      }
    })(), `the preview at ${path}`).catch(String);
  t0 = performance.now();
  const routes = await (async () => {
    const home = await shown('home', '/');
    if (typeof home !== 'object') return `first screen: ${home}`;
    await home.evaluate(() => (window.seenBySmoke = true));
    await home.click('#to-about');
    await home.waitForFunction(() => document.getElementById('route')?.textContent === 'about' && location.pathname === '/about', null, { timeout: 10000 });
    await home.evaluate(() => location.reload());
    const again = await shown('about', '/about');
    return typeof again === 'object' ? 'home, about, about after a reload' : `after the reload: ${again}`;
  })().catch(String);
  report('react-router: the preview matches "/", switches to "/about" and reloads there', routes === 'home, about, about after a reload', t0, routes);
  t0 = performance.now();
  const beforeStop = errors.length;
  const stopped = await within(30000, p.evaluate(async () => {
    await window.routerProc.kill();
    await window.routerProc.exited;
    for (let i = 0; i < 400 && document.querySelector('#portals a[data-port="5182"]'); i++) await new Promise((r) => setTimeout(r, 25));
    return !document.querySelector('#portals a[data-port="5182"]');
  }), 'router stop').catch(String);
  report('react-router: the portal goes when the dev server stops', stopped === true, t0, stopped);
  // As for the vanilla template below: Vite's client may ask the stopped server once (a 502).
  await p.waitForTimeout(2000);
  for (let i = errors.length - 1; i >= beforeStop; i--) if (/status of 502/.test(errors[i])) errors.splice(i, 1);
}

/**
 * HTTP/2 from the box's curl and git (libcurl with nghttp2): HEAD requests to sites that serve it, a shallow
 * clone whose trace shows it, and 20 small requests to one site, timed here: HTTP/1.1 one after another on one
 * connection against HTTP/2 all at once on one connection (`--parallel`).
 */
async function curlHttp2(sh, report) {
  const run = (what, script) => within(120000, sh(script), what).catch((err) => ({ code: -1, out: String(err) }));
  let t0 = performance.now();
  const heads = await run('curl -sI', `for u in https://github.com/ https://www.google.com/ https://curl.se/; do curl -sSI -o /tmp/h2h "$u" && head -1 /tmp/h2h | cut -d' ' -f1,2; done`);
  report('curl -sI to github.com, www.google.com, curl.se: HTTP/2 200', heads.out === 'HTTP/2 200\n'.repeat(3), t0, `exit ${heads.code}: ${heads.out}`);
  t0 = performance.now();
  const clone = await run('git clone', 'rm -rf h2w && GIT_TRACE_CURL=/tmp/h2w.trace git clone -q --depth 1 https://github.com/octocat/Hello-World h2w && ls h2w && grep -c "Recv header: HTTP/2 200" /tmp/h2w.trace');
  report('git clone --depth 1 over HTTP/2 (GIT_TRACE_CURL)', /^README\n[1-9]\d*\n$/.test(clone.out), t0, `exit ${clone.code}: ${clone.out}`);
  const time = async (flags) => {
    const t = performance.now();
    const r = await run('20 requests', `curl -sS ${flags} 'https://github.com/favicon.ico?i=[1-20]' > /dev/null`);
    return r.code === 0 ? `${Math.round(performance.now() - t)} ms` : `failed: ${r.out}`;
  };
  t0 = performance.now();
  const [one, two] = [await time('--http1.1'), await time('--parallel')];
  report(`20 requests to github.com: HTTP/1.1 in turn ${one}, HTTP/2 --parallel ${two}`, !/failed/.test(one + two), t0, `${one}\n${two}`);
}

/** Runs the checks in one mode; resolves with the number that failed. */
async function check(browser, mode) {
  let failed = 0;
  const p = await (await browser.newContext()).newPage();
  const errors = [];
  p.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  p.on('pageerror', (e) => errors.push(String(e)));
  const report = (name, ok, since, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${mode}: ${name} (${Math.round(performance.now() - since)} ms)`);
    if (!ok) console.log(`     ${String(detail).trim().split('\n').join('\n     ')}`);
    if (!ok) failed++;
  };
  let t0 = performance.now();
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
    t0 = performance.now();
    const r = await within(240000, sh(script), name).catch((err) => ({ code: -1, out: String(err) }));
    report(name, expect.test(r.out), t0, `exit ${r.code}: ${r.out}`);
  }
  if (mode === 'page') await curlHttp2(sh, report);
  if (process.env.UDP === '1') await udp(sh, report);
  await nodeHttp2(p, sh, report);

  // An Express server in the box: through box.fetch, in the page's preview, and (not in a frame, whose
  // portals only load inside the embedding page) by its portal URL.
  t0 = performance.now();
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
  t0 = performance.now();
  const preview = await within(30000, (async () => {
    for (;;) {
      for (const f of p.frames()) if ((await f.title().catch(() => '')) === 'express in the box') return true;
      // Playwright's Firefox may take the preview for still loading, for good (title() then answers "Loading <URL>"):
      // the portal's routing replaces the address in the document's first script, and the document is at times
      // reported under the new address only. A page can look into its preview itself.
      if (mode === 'page' && (await p.evaluate(() => document.querySelector('#preview').contentDocument?.title).catch(() => '')) === 'express in the box') return true;
      await p.waitForTimeout(100);
    }
  })(), 'preview').catch(String);
  report("the page's preview shows the server's page", preview === true, t0, preview);

  // Vite 8 as `npm create vite` sets it up: npm picks rolldown's WebAssembly binding (process.arch is
  // wasm32), the dev server's page shows in the preview, an edited stylesheet updates it without a reload.
  t0 = performance.now();
  const created = await within(
    300000,
    sh('rm -rf app && npm create --yes vite@latest app -- --template vanilla --no-interactive >/dev/null 2>&1; cd app && npm install --no-audit --no-fund --loglevel=error 2>&1 && ls node_modules/@rolldown'),
    'create-vite',
  ).catch((err) => ({ code: -1, out: String(err) }));
  report('npm create vite, npm install (rolldown for wasm32)', /binding-wasm32-wasi/.test(created.out), t0, `exit ${created.code}: ${created.out}`);
  t0 = performance.now();
  // Vite's client in the preview says when its WebSocket is open: an update sent before that reaches nobody.
  const viteClient = new Promise((resolve) => {
    const onConsole = (msg) => {
      if (!msg.text().includes('[vite] connected.')) return;
      p.off('console', onConsole);
      resolve();
    };
    p.on('console', onConsole);
  });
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
  t0 = performance.now();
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
    t0 = performance.now();
    const hot = await within(30000, (async () => {
      await viteFrame.evaluate(() => (window.notReloaded = true));
      await viteClient;
      await p.evaluate(async () => {
        const css = await window.h5box.readFile('/root/smoke/app/src/style.css', 'utf-8');
        await window.h5box.writeFile('/root/smoke/app/src/style.css', `${css}\n#app h1 { color: rgb(1, 2, 3); }\n`);
      });
      await viteFrame.waitForFunction(() => getComputedStyle(document.querySelector('#app h1')).color === 'rgb(1, 2, 3)', null, { timeout: 20000 });
      return viteFrame.evaluate(() => window.notReloaded === true);
    })(), 'hot update').catch(String);
    report('an edited stylesheet updates the preview without a reload', hot === true, t0, hot);
  }
  t0 = performance.now();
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
  await routing(p, sh, report, errors);
  if (mode === 'page') {
    // lightningcss (Vite's CSS minifier) has no wasm32 build: the image's stand-in installs lightningcss-wasm.
    t0 = performance.now();
    const built = await within(300000, sh('cd app && npm run build 2>&1 | grep -E "h5box|built in|rror"'), 'vite build').catch((err) => ({ code: -1, out: String(err) }));
    report('vite build (the stand-in for lightningcss)', /✓ built in/.test(built.out) && /lightningcss-wasm/.test(built.out), t0, `exit ${built.code}: ${built.out}`);
    await templates(p, sh, report);
    await bundlers(p, sh, report);
  }
  // As run.mjs: Firefox reports a body the service worker was streaming when its reader went away (the preview
  // leaving the page of a server that stopped) as an error of the service worker (docs/architecture.md, 浏览器差异).
  const cancelled = /A ServiceWorker intercepted the request and encountered an unexpected error/;
  const unexpected = errors.filter((e) => !(browserName === 'firefox' && cancelled.test(e)));
  report('nothing in the console', unexpected.length === 0, performance.now(), unexpected.map((e) => e.slice(0, 300)).join('\n'));
  await p.context().close();
  return failed;
}

const browser = await playwright[browserName].launch();
console.log(`${browserName} ${browser.version()}`);
let failed = 0;
for (const mode of process.argv[2] ? [process.argv[2]] : Object.keys(MODES)) failed += await check(browser, mode);
await browser.close();
console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
