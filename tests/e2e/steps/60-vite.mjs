// Vite 8 in the browser: the project `npm create vite@latest -- --template
// vanilla` makes, with its dependencies as npm installs them in a box (the
// fixture of tools/nodejs/fetch-fixtures.mjs: rolldown's WebAssembly binding,
// napi-rs over node:wasi, threads in workers). `npm run dev` in a box of its
// own: the page through its portal in an iframe, a stylesheet edited with
// box.writeFile updating the page without a reload (the HMR WebSocket goes
// through the portal's shim), then the server stopped and its portal gone;
// `vite build` last. Skipped without /usr/bin/node or the fixture.
import fs from 'node:fs';
import path from 'node:path';
import { fixtureDir } from '../../../tools/nodejs/fetch-fixtures.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const PORT = 5173;
/** Fails saying which part hung, well before the runner gives up on the whole step (STEP_TIMEOUT). */
const within = (ms, what, promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no result in ${ms} ms`)), ms))]);

export default async function ({ page, step, assert, has, requested }) {
  const fixture = fixtureDir('vite');
  if (!fixture || !(await has('/usr/bin/node'))) return;
  const seen = requested.length;
  // The app's files, served to the page from here; their modes travel too (node_modules/.bin).
  const files = [];
  const links = [];
  for (const e of fs.readdirSync(fixture, { recursive: true, withFileTypes: true })) {
    const rel = path.relative(fixture, path.join(e.parentPath, e.name));
    if (e.isSymbolicLink()) links.push({ path: `/root/app/${rel}`, target: fs.readlinkSync(path.join(fixture, rel)) });
    else if (e.isFile() && !e.name.startsWith('.complete-')) files.push({ path: `/root/app/${rel}`, url: urlPath(`/${rel}`), mode: fs.statSync(path.join(fixture, rel)).mode & 0o777 });
  }
  const served = await serveHostFiles((p) => path.join(fixture, p));
  const sh = (script) =>
    page.evaluate(async (script) => {
      let out = '';
      const add = (d) => (out += new TextDecoder().decode(d));
      const code = await window.vitebox.run('/bin/sh', ['-c', script], { cwd: '/root/app', onStdout: add, onStderr: add });
      return { code, out };
    }, script);

  try {
    await step('Vite: npm run dev, the page in a portal, hot update without a reload, the portal gone when it stops', async () => {
      await within(60000, 'boot', page.evaluate(async () => {
        window.vitebox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
        await window.vitebox.enablePortals({ serviceWorkerUrl: new URL('portal.sw.js', location.href) });
        window.vitePortals = [];
        window.vitebox.onPortal(({ port }) => window.vitePortals.push(`open ${port}`));
        window.vitebox.onPortalClosed((port) => window.vitePortals.push(`closed ${port}`));
      }));
      await within(120000, 'write the app', page.evaluate(fillBox, { box: 'vitebox', origin: served.origin, files, links }));

      const t0 = performance.now();
      const started = await within(120000, 'npm run dev', page.evaluate(async (port) => {
        window.viteOut = '';
        const add = (d) => (window.viteOut += new TextDecoder().decode(d));
        window.viteProc = window.vitebox.run('/bin/sh', ['-c', `exec npm run dev -- --port ${port}`], { cwd: '/root/app', onStdout: add, onStderr: add });
        let exited = false;
        window.viteProc.exited.then(() => (exited = true));
        for (let i = 0; i < 2400 && !exited && !/ready in/.test(window.viteOut); i++) await new Promise((r) => setTimeout(r, 25));
        return { ready: /ready in/.test(window.viteOut), out: window.viteOut };
      }, PORT));
      assert.ok(started.ready, started.out);
      const ready = performance.now() - t0;

      const fetched = await page.evaluate(async (port) => {
        const text = async (path) => new TextDecoder().decode((await window.vitebox.fetch(port, { path })).body);
        return { page: await text('/'), main: await text('/src/main.js') };
      }, PORT);
      assert.match(fetched.page, /<script type="module" src="\/@vite\/client"><\/script>/);
      assert.match(fetched.main, /^import "\/src\/style\.css"/m);

      // The page through its portal, in an iframe of this page. Vite's client there says when its
      // WebSocket is open: an update the server sends before that reaches nobody.
      const connected = new Promise((resolve) => {
        const onConsole = (msg) => {
          if (!msg.text().includes('[vite] connected.')) return;
          page.off('console', onConsole);
          resolve(performance.now());
        };
        page.on('console', onConsole);
      });
      await page.evaluate((port) => {
        const frame = document.createElement('iframe');
        frame.id = 'vite-preview';
        frame.src = window.vitebox.portalUrl(port);
        document.body.append(frame);
      }, PORT);
      const frame = await (await page.waitForSelector('#vite-preview')).contentFrame();
      await frame.waitForSelector('#app h1', { timeout: 30000 });
      assert.equal(await frame.textContent('#app h1'), 'Get started');
      await frame.evaluate(() => (window.notReloaded = true));
      const rendered = performance.now();
      const client = (await within(30000, "Vite's client to connect", connected)) - rendered;

      const t1 = performance.now();
      await page.evaluate(async () => {
        const css = await window.vitebox.readFile('/root/app/src/style.css', 'utf-8');
        await window.vitebox.writeFile('/root/app/src/style.css', `${css}\n#app h1 { color: rgb(1, 2, 3); }\n`);
      });
      await frame.waitForFunction(() => getComputedStyle(document.querySelector('#app h1')).color === 'rgb(1, 2, 3)', null, { timeout: 20000 });
      const updated = performance.now() - t1;
      assert.equal(await frame.evaluate(() => window.notReloaded), true, 'the page was reloaded instead of updated');

      const threads = await page.evaluate(async () => {
        const vite = (await window.vitebox.processes()).find((p) => p.comm === 'node' && p.argv.some((a) => a.includes('vite')));
        const status = await window.vitebox.readFile(`/proc/${vite.pid}/status`, 'utf-8');
        return Number(/Threads:\s*(\d+)/.exec(status)?.[1]);
      });
      console.log(
        `  vite dev server ready in ${Math.round(ready)} ms (${threads} threads); its client connected ${Math.round(client)} ms after the page showed; hot update in the page ${Math.round(updated)} ms after the edit`,
      );

      // The page goes first: its client would keep asking the stopped server (502 in the console).
      await within(60000, 'stop the dev server', page.evaluate(async () => {
        document.getElementById('vite-preview').remove();
        await window.viteProc.kill();
        await window.viteProc.exited;
        for (let i = 0; i < 400 && window.vitePortals.at(-1) !== 'closed 5173'; i++) await new Promise((r) => setTimeout(r, 25));
      }));
      // Vite listens once to see whether the port is free, then for good.
      const portals = await page.evaluate(() => window.vitePortals);
      assert.ok(portals.includes(`open ${PORT}`) && portals.at(-1) === `closed ${PORT}`, portals.join(', '));
    });

    await step('Vite: vite build (CSS left unminified: 65-vite-react builds with the stand-in for lightningcss)', async () => {
      await page.evaluate(() => window.vitebox.writeFile('/root/app/vite.config.js', 'export default { build: { cssMinify: false } };\n'));
      const t0 = performance.now();
      const r = await sh('npm run build 2>&1 && ls dist/assets');
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /✓ built in/);
      assert.match(r.out, /index-[\w-]+\.js\n/);
      console.log(`  vite build: ${Math.round(performance.now() - t0)} ms`);
    });
  } finally {
    await served.close();
    await page.evaluate(async () => {
      await window.vitebox?.shutdown();
      delete window.vitebox;
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
