// Vite 8 in the box: the project `npm create vite@latest -- --template
// vanilla` makes, with its dependencies as npm installs them in a box
// (rolldown's WebAssembly binding: napi-rs over node:wasi, threads in
// workers). `vite build` must give what native Node gives with the same
// binding; the dev server must serve the page and its transformed modules
// through the Portal API and push hot updates over its WebSocket when a file
// changes. Skips itself without demo/apps/node.jsexe or the fixture
// (node tools/nodejs/fetch-fixtures.mjs).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, installFile, installTree, type H5Box, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { NODE_RUNTIME, hasNode } from './helpers.ts';

const fixture = fixtureDir('vite');
const skip = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !fixture && 'needs the vite fixture (node tools/nodejs/fetch-fixtures.mjs vite)';
const APP = '/root/app';
const PORT = 5173;
const ENV = { HOME: '/root', PATH: '/usr/bin:/bin' };
/** Vite minifies CSS with lightningcss, which publishes no wasm32 build: this box has not the image's stand-in (nodejs-frontend.test.ts). */
const BUILD_CONFIG = 'export default { build: { cssMinify: false } };\n';
const decoder = new TextDecoder();

/** The files under `dir` on this machine, by path relative to it, base64. */
function hostTree(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out.set(relative(dir, join(e.parentPath, e.name)), readFileSync(join(e.parentPath, e.name)).toString('base64'));
  }
  return out;
}

describe('Vite 8 in the box', { skip }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(() => {
    ({ box, kernel } = bootH5Box({ jsExecutables: true }));
    installFile(kernel, NODE_RUNTIME, '/usr/bin/node');
    installTree(kernel, fixture!, APP);
  });
  after(() => kernel?.stop());

  /** Runs node with `args` in the app; resolves with its exit status and output. */
  const node = async (args: string[], env: Record<string, string> = {}) => {
    let out = '';
    const proc = await kernel.spawn({
      path: '/usr/bin/node',
      argv: ['node', ...args],
      env: { ...ENV, ...env },
      cwd: APP,
      stdout: (d) => (out += decoder.decode(d)),
      stderr: (d) => (out += decoder.decode(d)),
    });
    return { proc, output: () => out, exit: kernel.waitExit(proc) };
  };

  it('builds the project as native Node does with the same binding', async () => {
    const native = mkdtempSync(join(tmpdir(), 'h5box-vite-'));
    // Before anything that may fail: what is undone below is there to undo, and a failure is reported as it is.
    kernel.writeFile(`${APP}/vite.config.js`, BUILD_CONFIG);
    try {
      cpSync(fixture!, native, { recursive: true, verbatimSymlinks: true });
      writeFileSync(join(native, 'vite.config.js'), BUILD_CONFIG);
      const n = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { cwd: native, encoding: 'utf8', timeout: 120000 });
      assert.equal(n.status, 0, `native vite build: status ${n.status}, signal ${n.signal}, ${n.error ?? 'no error'}\n${n.stdout}${n.stderr}`);

      const t0 = performance.now();
      const b = await node(['node_modules/vite/bin/vite.js', 'build']);
      assert.equal(await b.exit, 0, b.output());
      console.log(`  vite build: ${Math.round(performance.now() - t0)} ms in the box`);
      assert.match(b.output(), /✓ built in/);

      const nativeFiles = hostTree(join(native, 'dist'));
      const boxFiles = await boxTree(`${APP}/dist`);
      assert.deepEqual([...boxFiles.keys()].sort(), [...nativeFiles.keys()].sort());
      for (const [path, data] of nativeFiles) assert.equal(boxFiles.get(path), data, `dist/${path} differs`);
      assert.ok([...boxFiles.keys()].some((p) => /^assets\/index-[\w-]+\.js$/.test(p)));
    } finally {
      rmSync(native, { recursive: true, force: true });
      await box.remove(`${APP}/vite.config.js`);
    }
  });

  it('serves the page, transforms modules and pushes hot updates (dev server)', async () => {
    const t0 = performance.now();
    // As a page shared through a relay would need: the relay's domain is allowed, others are not (server.allowedHosts).
    const dev = await node(['node_modules/vite/bin/vite.js', '--port', String(PORT)], { __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: '.relay.test' });
    let exited: number | null = null;
    void dev.exit.then((s) => (exited = s));
    try {
      while (!/ready in/.test(dev.output()) && exited === null && performance.now() - t0 < 60000) await new Promise((r) => setTimeout(r, 25));
      assert.match(dev.output(), /ready in/, dev.output());
      console.log(`  vite dev server ready in ${Math.round(performance.now() - t0)} ms`);

      const get = async (path: string) => {
        const r = await box.fetch(PORT, { path });
        const type = r.headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';
        return { status: r.status, type, text: decoder.decode(r.body) };
      };
      const page = await get('/');
      assert.equal(page.status, 200);
      assert.match(page.text, /<script type="module" src="\/@vite\/client"><\/script>/);
      assert.match(page.text, /<script type="module" src="\/src\/main\.js"><\/script>/);
      const main = await get('/src/main.js');
      assert.match(main.type, /javascript/);
      assert.match(main.text, /^import "\/src\/style\.css"/m);
      assert.match(main.text, /from "\/src\/counter\.js"/);
      const css = await get('/src/style.css');
      assert.match(css.text, /import\.meta\.hot = __vite__createHotContext\("\/src\/style\.css"\)/);
      const client = await get('/@vite/client');
      const token = /const wsToken = "([^"]+)"/.exec(client.text)?.[1];
      assert.ok(token, 'the client carries the WebSocket token');

      // The Host the Portal sends is localhost; the relay's (allowed by configuration) passes, another does not.
      assert.equal(await statusFor(box, 'abc.relay.test'), 200);
      assert.equal(await statusFor(box, 'elsewhere.example'), 403);

      const messages: string[] = [];
      const ws = box.webSocket(PORT, `/?token=${token}`, 'vite-hmr', { headers: { Origin: 'https://page.example' } });
      ws.onmessage = (e) => messages.push(String(e.data));
      await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
      });
      const until = async (what: string, test: () => boolean) => {
        const deadline = performance.now() + 15000;
        while (!test()) {
          if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}: ${messages.join('\n')}\n${dev.output()}`);
          await new Promise((r) => setTimeout(r, 25));
        }
      };
      await until('connected', () => messages.some((m) => JSON.parse(m).type === 'connected'));

      // A stylesheet changes in place; a module that accepts no update reloads the page.
      const style = decoder.decode(await kernel.readFile(`${APP}/src/style.css`));
      let t1 = performance.now();
      await box.writeFile(`${APP}/src/style.css`, `${style}\n#app h1 { color: rgb(1, 2, 3); }\n`);
      await until('the CSS update', () => messages.some((m) => /"type":"update".*"path":"\/src\/style\.css"/.test(m)));
      console.log(`  hot update ${Math.round(performance.now() - t1)} ms after the file changed`);
      assert.match((await get('/src/style.css')).text, /rgb\(1, 2, 3\)/);
      t1 = performance.now();
      const counter = decoder.decode(await kernel.readFile(`${APP}/src/counter.js`));
      await box.writeFile(`${APP}/src/counter.js`, counter.replace('Count is', 'Clicked'));
      await until('the reload', () => messages.some((m) => JSON.parse(m).type === 'full-reload'));
      assert.match((await get('/src/counter.js')).text, /Clicked/);
      ws.close();
    } finally {
      if (exited === null) kernel.sendSignal(dev.proc, 15);
      await dev.exit;
    }
    await assert.rejects(box.fetch(PORT, { path: '/' }), { code: 'ECONNREFUSED' });
  });

  /** The files under `dir` in the box, by path relative to it, base64. */
  async function boxTree(dir: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const walk = async (d: string) => {
      for (const entry of await box.readDirectory(d)) {
        const p = `${d}/${entry.name}`;
        if (entry.type === 'directory') await walk(p);
        else out.set(relative(dir, p), Buffer.from(await kernel.readFile(p)).toString('base64'));
      }
    };
    await walk(dir);
    return out;
  }
});

/** The status the dev server answers a request with this Host header (sent as is, over a raw connection). */
async function statusFor(box: H5Box, host: string): Promise<number> {
  const conn = await box.connect(PORT);
  const writer = conn.writable.getWriter();
  await writer.write(new TextEncoder().encode(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`));
  const reader = conn.readable.getReader();
  let head = '';
  while (!head.includes('\r\n')) {
    const { value, done } = await reader.read();
    if (done) break;
    head += new TextDecoder().decode(value);
  }
  conn.close();
  return Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0);
}
