// Tailwind CSS 4 with Vite in the browser, set up as Tailwind's docs say: a
// new project, `npm install tailwindcss @tailwindcss/vite vite` from a
// registry in the box (the vite-tailwind and standins fixtures of
// tools/nodejs/fetch-fixtures.mjs), the plugin in vite.config.js,
// `@import "tailwindcss"`, then `vite build`. npm picks the wasm32-wasi
// builds of Tailwind's oxide and of rolldown (napi-rs over node:wasi, threads
// in workers); lightningcss's stand-in installs lightningcss-wasm
// (docs/node-addons.md). Not there without /usr/bin/node or the stand-ins (no program package); without the
// fixtures its step is skipped, saying which (the summary of npm run regress lists it).
import path from 'node:path';
import { REGISTRY, packedFixture } from '../../../tools/nodejs/fetch-fixtures.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

/** Fails saying which part hung, well before the runner gives up on the whole step (STEP_TIMEOUT). */
const within = (ms, what, promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no result in ${ms} ms`)), ms))]);
const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'dumb', npm_config_registry: 'http://localhost:4873/' };
const APP = {
  'package.json': '{ "name": "app", "private": true, "type": "module", "scripts": { "build": "vite build" } }\n',
  'vite.config.js': "import { defineConfig } from 'vite';\nimport tailwindcss from '@tailwindcss/vite';\nexport default defineConfig({ plugins: [tailwindcss()] });\n",
  'style.css': '@import "tailwindcss";\n',
  'index.html': '<!doctype html>\n<html><head><link rel="stylesheet" href="/style.css"></head>\n<body><h1 class="text-3xl font-bold underline p-4">Hello</h1></body></html>\n',
};

const STEP = 'Tailwind CSS 4 + Vite: a new project, npm install (wasm32-wasi builds), vite build';

export default async function ({ page, step, skip, assert, has, requested }) {
  // Without the program package (Node.js and the stand-ins) the run has none of these steps.
  if (!(await has('/usr/bin/node')) || !(await has('/usr/lib/h5box/standins.cjs'))) return;
  const packages = [packedFixture('vite-tailwind'), packedFixture('standins')];
  if (packages.includes(null)) return skip(STEP, 'needs the vite-tailwind and standins fixtures (node tools/nodejs/fetch-fixtures.mjs vite-tailwind standins)');
  const seen = requested.length;
  // The registry's packages, written into the box by the page.
  const hostFiles = new Map();
  for (const p of packages.flat()) {
    for (const host of [p.tgz, p.json]) hostFiles.set(`/srv/registry/${path.basename(p.tgz, '.tgz')}${path.extname(host)}`, host);
  }
  const files = [...hostFiles.keys()].map((p) => ({ path: p, url: urlPath(p), mode: 0o644 }));
  const served = await serveHostFiles((p) => hostFiles.get(p) ?? null);
  const sh = (script) =>
    page.evaluate(async ({ script, env }) => {
      let out = '';
      const add = (d) => (out += new TextDecoder().decode(d));
      const code = await window.twbox.run('/bin/sh', ['-c', script], { cwd: '/root/app', env, onStdout: add, onStderr: add });
      return { code, out };
    }, { script, env: ENV });

  try {
    await step(STEP, async () => {
      await within(60000, 'boot', page.evaluate(async ({ registry, app }) => {
        window.twbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, jsExecutables: true });
        await window.twbox.writeFile('/srv/registry.cjs', registry);
        for (const [name, text] of Object.entries(app)) await window.twbox.writeFile(`/root/app/${name}`, text);
      }, { registry: REGISTRY, app: APP }));
      await within(120000, 'write the registry', page.evaluate(fillBox, { box: 'twbox', origin: served.origin, files, links: [] }));

      const t0 = performance.now();
      const r = await within(300000, 'npm install and vite build', sh(`node /srv/registry.cjs /srv/registry 4873 </dev/null >/dev/null 2>&1 &
        i=0; until [ -e /srv/registry/ready ]; do i=$((i + 1)); [ $i -lt 400 ] || exit 9; sleep 0.05; done
        npm install tailwindcss @tailwindcss/vite vite --no-audit --no-fund 2>&1 && ls node_modules/@tailwindcss node_modules/@rolldown &&
        npm run build 2>&1; status=$?; kill %1; exit $status`));
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, /^oxide-wasm32-wasi$/m);
      assert.match(r.out, /^binding-wasm32-wasi$/m);
      assert.match(r.out, /installing lightningcss-wasm@1\.33\.0 in its place/);
      assert.match(r.out, /✓ built in/);
      const css = await sh('cat dist/assets/index-*.css');
      for (const rule of ['.p-4{padding:calc(var(--spacing) * 4)}', '.text-3xl{', '.font-bold{', '.underline{']) assert.ok(css.out.includes(rule), `${rule} in ${css.out.slice(0, 300)}`);
      console.log(`  Tailwind CSS 4 + Vite: npm install and vite build ${Math.round(performance.now() - t0)} ms`);
    });
  } finally {
    await served.close();
    await page.evaluate(async () => {
      await window.twbox?.shutdown();
      delete window.twbox;
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
