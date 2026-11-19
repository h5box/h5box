// A React project in the browser as `npm create vite@latest -- --template
// react-ts` makes it (the vite-react-ts fixture of
// tools/nodejs/fetch-fixtures.mjs), in a box of its own: `npm run dev`, the
// page in a portal, the counter clicked, the component edited with
// box.writeFile and Fast Refresh updating it in place with its state kept;
// then `npm run build` as the template has it (tsc -b, CSS minified), the
// packages without a wasm32 build replaced by the image's stand-ins
// (src/nodejs/standins.cjs), which install from a registry in the box.
// Not there without /usr/bin/node or the stand-ins (no program package); without the fixtures its steps are
// skipped, saying which (the summary of npm run regress lists them).
import fs from 'node:fs';
import path from 'node:path';
import { REGISTRY, fixtureDir, packedFixture } from '../../../tools/nodejs/fetch-fixtures.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const PORT = 5173;
/** Fails saying which part hung, well before the runner gives up on the whole step (STEP_TIMEOUT). */
const within = (ms, what, promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no result in ${ms} ms`)), ms))]);
const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'dumb', npm_config_registry: 'http://localhost:4873/' };

const DEV = 'Vite + React: npm run dev, the counter in a portal, Fast Refresh keeps its state after an edit';
const BUILD = 'Vite + React: npm run build as the template has it (tsc -b, CSS minified through the stand-ins)';

export default async function ({ page, step, skip, assert, has, requested }) {
  // Without the program package (Node.js and the stand-ins) the run has none of these steps.
  if (!(await has('/usr/bin/node')) || !(await has('/usr/lib/h5box/standins.cjs'))) return;
  const fixture = fixtureDir('vite-react-ts');
  const standins = packedFixture('standins');
  if (!fixture || !standins) {
    for (const name of [DEV, BUILD]) skip(name, 'needs the vite-react-ts and standins fixtures (node tools/nodejs/fetch-fixtures.mjs vite-react-ts standins)');
    return;
  }
  const seen = requested.length;
  // What the page writes into the box: the app (modes travel too: node_modules/.bin) and the registry's packages.
  const hostFiles = new Map();
  const files = [];
  const links = [];
  for (const e of fs.readdirSync(fixture, { recursive: true, withFileTypes: true })) {
    const rel = path.relative(fixture, path.join(e.parentPath, e.name));
    if (rel.startsWith('.packed') || e.name.startsWith('.complete-')) continue;
    if (e.isSymbolicLink()) links.push({ path: `/root/app/${rel}`, target: fs.readlinkSync(path.join(fixture, rel)) });
    else if (e.isFile()) files.push({ path: `/root/app/${rel}`, mode: fs.statSync(path.join(fixture, rel)).mode & 0o777 });
  }
  for (const p of standins) {
    for (const host of [p.tgz, p.json]) {
      const ext = path.extname(host);
      files.push({ path: `/srv/registry/${path.basename(p.tgz, '.tgz')}${ext}`, mode: 0o644 });
      hostFiles.set(`/srv/registry/${path.basename(p.tgz, '.tgz')}${ext}`, host);
    }
  }
  for (const f of files) if (!hostFiles.has(f.path)) hostFiles.set(f.path, path.join(fixture, f.path.slice('/root/app/'.length)));
  for (const f of files) f.url = urlPath(f.path);
  const served = await serveHostFiles((p) => hostFiles.get(p) ?? null);
  const sh = (script) =>
    page.evaluate(async ({ script, env }) => {
      let out = '';
      const add = (d) => (out += new TextDecoder().decode(d));
      const code = await window.reactbox.run('/bin/sh', ['-c', script], { cwd: '/root/app', env, onStdout: add, onStderr: add });
      return { code, out };
    }, { script, env: ENV });

  try {
    await step(DEV, async () => {
      await within(60000, 'boot', page.evaluate(async (registry) => {
        window.reactbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
        await window.reactbox.enablePortals({ serviceWorkerUrl: new URL('portal.sw.js', location.href) });
        window.reactPortals = [];
        window.reactbox.onPortal(({ port }) => window.reactPortals.push(`open ${port}`));
        window.reactbox.onPortalClosed((port) => window.reactPortals.push(`closed ${port}`));
        await window.reactbox.writeFile('/srv/registry.cjs', registry);
      }, REGISTRY));
      await within(120000, 'write the app', page.evaluate(fillBox, { box: 'reactbox', origin: served.origin, files, links }));

      const t0 = performance.now();
      const started = await within(120000, 'npm run dev', page.evaluate(async ({ port, env }) => {
        window.reactOut = '';
        const add = (d) => (window.reactOut += new TextDecoder().decode(d));
        window.reactProc = window.reactbox.run('/bin/sh', ['-c', `exec npm run dev -- --port ${port}`], { cwd: '/root/app', env, onStdout: add, onStderr: add });
        let exited = false;
        window.reactProc.exited.then(() => (exited = true));
        for (let i = 0; i < 2400 && !exited && !/ready in/.test(window.reactOut); i++) await new Promise((r) => setTimeout(r, 25));
        return { ready: /ready in/.test(window.reactOut), out: window.reactOut };
      }, { port: PORT, env: ENV }));
      assert.ok(started.ready, started.out);
      const ready = performance.now() - t0;

      await page.evaluate((port) => {
        const frame = document.createElement('iframe');
        frame.id = 'react-preview';
        frame.src = window.reactbox.portalUrl(port);
        document.body.append(frame);
      }, PORT);
      const frame = await (await page.waitForSelector('#react-preview')).contentFrame();
      const button = await frame.waitForSelector('button.counter', { timeout: 30000 });
      await button.click();
      await button.click();
      await frame.waitForFunction(() => document.querySelector('button.counter').textContent === 'Count is 2');
      await frame.evaluate(() => (window.notReloaded = true));

      const t1 = performance.now();
      await page.evaluate(async () => {
        const app = await window.reactbox.readFile('/root/app/src/App.tsx', 'utf-8');
        await window.reactbox.writeFile('/root/app/src/App.tsx', app.replace('Count is', 'Clicked'));
      });
      await frame.waitForFunction(() => document.querySelector('button.counter').textContent.startsWith('Clicked'), null, { timeout: 20000 });
      const updated = performance.now() - t1;
      assert.equal(await frame.textContent('button.counter'), 'Clicked 2', 'Fast Refresh lost the state');
      assert.equal(await frame.evaluate(() => window.notReloaded), true, 'the page was reloaded instead of refreshed');
      console.log(`  React dev server ready in ${Math.round(ready)} ms; Fast Refresh in the page ${Math.round(updated)} ms after the edit`);

      await within(60000, 'stop the dev server', page.evaluate(async () => {
        document.getElementById('react-preview').remove();
        await window.reactProc.kill();
        await window.reactProc.exited;
        for (let i = 0; i < 400 && window.reactPortals.at(-1) !== 'closed 5173'; i++) await new Promise((r) => setTimeout(r, 25));
      }));
      const portals = await page.evaluate(() => window.reactPortals);
      assert.ok(portals.includes(`open ${PORT}`) && portals.at(-1) === `closed ${PORT}`, portals.join(', '));
    });

    await step(BUILD, async () => {
      const t0 = performance.now();
      const r = await within(180000, 'npm run build', sh(`node /srv/registry.cjs /srv/registry 4873 </dev/null >/dev/null 2>&1 &
        i=0; until [ -e /srv/registry/ready ]; do i=$((i + 1)); [ $i -lt 400 ] || exit 9; sleep 0.05; done
        npm run build 2>&1; status=$?; kill %1; [ $status = 0 ] && echo "css lines: $(cat dist/assets/index-*.css | wc -l)"`));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /installing typescript@~6\.0\.3 in its place/);
      assert.match(r.out, /installing lightningcss-wasm@1\.33\.0 in its place/);
      assert.match(r.out, /✓ built in/);
      // Minified: the stylesheet is one line (the template's has about 200).
      assert.match(r.out, /css lines: [01]\n$/);
      console.log(`  npm run build (React, stand-ins installed): ${Math.round(performance.now() - t0)} ms`);
    });
  } finally {
    await served.close();
    await page.evaluate(async () => {
      await window.reactbox?.shutdown();
      delete window.reactbox;
      // The click went into the preview: give the keyboard back to the terminal, as the next steps type there.
      window.xterm.focus();
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
