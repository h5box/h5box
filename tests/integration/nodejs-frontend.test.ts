// Front-end projects as `npm create vite` makes them (create-vite 9.3.4's
// react-ts, vue-ts and svelte-ts templates: fixtures of
// tools/nodejs/fetch-fixtures.mjs), in a box booted from the demo's image:
// the dev server and the framework's hot update of a component, `npm run
// build` as the template has it (its type check included) against native
// Node's build, `vite preview`, vitest. Then what runs esbuild and Rollup 4:
// create-vite 7's react-ts template (Vite 7), tsx, tsup, esbuild itself. The
// native packages that publish no wasm32 build are replaced by the image's
// stand-ins (src/nodejs/standins.cjs), which install what they need from a
// registry in the box: no internet. Skips itself without the Node.js runtime,
// npm, BusyBox or the fixtures.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installTree, type H5Box, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { APPS_DIR, hasApp, hasNode } from './helpers.ts';
import { APP, ENV, appTools, bootApp, hostTree, nativeCopy } from './node-apps.ts';

const missing = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !existsSync(join(APPS_DIR, 'npm.tar.gz'))
    ? 'needs demo/apps/npm.tar.gz (node tools/nodejs/build.mjs)'
    : !hasApp('busybox')
      ? 'needs BusyBox in demo/apps (npm scripts run in /bin/sh)'
      : !fixtureDir('standins') && 'needs the standins fixture (node tools/nodejs/fetch-fixtures.mjs standins)';

interface Framework {
  template: string;
  /** The component the test edits: its button reads "Count is {count}". */
  component: string;
  /** What the dev server's version of the component has: the framework's hot-update code. */
  transformed: RegExp;
}

const FRAMEWORKS: Framework[] = [
  { template: 'react-ts', component: 'src/App.tsx', transformed: /\$RefreshReg\$/ },
  { template: 'vue-ts', component: 'src/components/HelloWorld.vue', transformed: /__hmrId/ },
  { template: 'svelte-ts', component: 'src/lib/Counter.svelte', transformed: /import\.meta\.hot/ },
];


for (const fw of FRAMEWORKS) {
  const fixture = fixtureDir(`vite-${fw.template}`);
  const skip = missing || (!fixture && `needs the vite-${fw.template} fixture (node tools/nodejs/fetch-fixtures.mjs vite-${fw.template})`);

  describe(`Vite's ${fw.template} template in the box`, { skip }, () => {
    let box: H5Box;
    let kernel: Kernel;
    before(async () => ({ box, kernel } = await bootApp(fixture!, 'standins')));
    after(() => kernel?.stop());
    const { sh, serve, get, boxTree } = appTools(() => ({ box, kernel }));

    it('builds as the template says (type check included) and as native Node does, the project untouched', async () => {
      const before = { pkg: await box.readFile(`${APP}/package.json`, 'utf-8'), lock: await box.readFile(`${APP}/package-lock.json`, 'utf-8') };
      const t0 = performance.now();
      const check = fw.template === 'svelte-ts' ? 'npm run check && ' : '';
      const b = await sh(`${check}npm run build`);
      assert.equal(b.code, 0, b.out);
      console.log(`  ${check}npm run build: ${Math.round(performance.now() - t0)} ms in the box (stand-ins installed from the registry)`);
      assert.match(b.out, /installing lightningcss-wasm@1\.33\.0 in its place/);
      if (fw.template === 'react-ts') assert.match(b.out, /installing typescript@~6\.0\.3 in its place/);
      assert.doesNotMatch(b.out, /ExperimentalWarning/);
      assert.deepEqual({ pkg: await box.readFile(`${APP}/package.json`, 'utf-8'), lock: await box.readFile(`${APP}/package-lock.json`, 'utf-8') }, before);

      // Native Node with the same WebAssembly bindings: lightningcss-wasm where the override in the message would put it.
      const native = mkdtempSync(join(tmpdir(), 'h5box-fe-'));
      try {
        cpSync(fixture!, native, { recursive: true, verbatimSymlinks: true });
        rmSync(join(native, 'node_modules/lightningcss'), { recursive: true });
        symlinkSync(join(fixtureDir('standins')!, 'node_modules/lightningcss-wasm'), join(native, 'node_modules/lightningcss'));
        const n = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { cwd: native, encoding: 'utf8', timeout: 120000 });
        assert.equal(n.status, 0, n.stdout + n.stderr);
        const nativeFiles = hostTree(join(native, 'dist'));
        const boxFiles = await boxTree(`${APP}/dist`);
        assert.deepEqual([...boxFiles.keys()].sort(), [...nativeFiles.keys()].sort());
        for (const [path, data] of nativeFiles) assert.equal(boxFiles.get(path), data, `dist/${path} differs`);
        assert.ok([...boxFiles.keys()].some((p) => /^assets\/index-[\w-]+\.css$/.test(p)));
      } finally {
        rmSync(native, { recursive: true, force: true });
      }

      if (fw.template === 'react-ts') {
        // Again, from the cache.
        const again = await sh('npm run build');
        assert.equal(again.code, 0, again.out);
        assert.doesNotMatch(again.out, /installing/);
      }
    });

    it('serves the build (vite preview)', async () => {
      const preview = await serve('node node_modules/vite/bin/vite.js preview --port 4173', /Local:/);
      try {
        const page = await get(4173, '/');
        assert.equal(page.status, 200);
        const script = /<script type="module" crossorigin src="(\/assets\/index-[\w-]+\.js)">/.exec(page.text)?.[1];
        assert.ok(script, page.text);
        assert.equal((await get(4173, script)).status, 200);
      } finally {
        await preview.stop();
      }
    });

    it('runs the dev server and updates an edited component in place (hot update)', async () => {
      const dev = await serve('node node_modules/vite/bin/vite.js --port 5173', /ready in/);
      console.log(`  dev server ready in ${Math.round(dev.ms)} ms`);
      try {
        const page = await get(5173, '/');
        assert.match(page.text, /<script type="module" src="\/@vite\/client"><\/script>/);
        const module = await get(5173, `/${fw.component}`);
        assert.equal(module.status, 200);
        assert.match(module.text, fw.transformed, module.text.slice(0, 500));
        const token = /const wsToken = "([^"]+)"/.exec((await get(5173, '/@vite/client')).text)?.[1];

        const messages: string[] = [];
        const ws = box.webSocket(5173, `/?token=${token}`, 'vite-hmr', { headers: { Origin: 'https://page.example' } });
        ws.onmessage = (e) => messages.push(String(e.data));
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = reject;
        });
        const until = async (what: string, test: () => boolean) => {
          const deadline = performance.now() + 20000;
          while (!test()) {
            if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}: ${messages.join('\n')}\n${dev.output()}`);
            await new Promise((r) => setTimeout(r, 25));
          }
        };
        await until('connected', () => messages.some((m) => JSON.parse(m).type === 'connected'));
        const file = `${APP}/${fw.component}`;
        const source = (await box.readFile(file, 'utf-8')) as string;
        const t1 = performance.now();
        await box.writeFile(file, source.replace('Count is', 'Clicked'));
        // The component accepts its own update: no full reload.
        const update = (m: string) => {
          const msg = JSON.parse(m);
          return msg.type === 'update' && msg.updates.some((u: { type: string; path: string }) => u.type === 'js-update' && u.path === `/${fw.component}`);
        };
        await until('the hot update', () => messages.some(update));
        console.log(`  hot update ${Math.round(performance.now() - t1)} ms after the edit`);
        assert.ok(!messages.some((m) => JSON.parse(m).type === 'full-reload'), messages.join('\n'));
        assert.match((await get(5173, `/${fw.component}?t=${Date.now()}`)).text, /Clicked/); // wall clock: a query no cache has seen
        ws.close();
      } finally {
        await dev.stop();
      }
      await assert.rejects(box.fetch(5173, { path: '/' }), { code: 'ECONNREFUSED' });
    });

    if (fw.template === 'react-ts') {
      it('runs vitest (npm install -D vitest: forks, the default pool, and threads)', async () => {
        await box.writeFile(`${APP}/src/sum.ts`, 'export const sum = (a: number, b: number) => a + b;\n');
        await box.writeFile(`${APP}/src/sum.test.ts`, "import { expect, test } from 'vitest';\nimport { sum } from './sum';\n\ntest('adds', () => {\n  expect(sum(1, 2)).toBe(3);\n});\n");
        for (const pool of ['forks', 'threads']) {
          const t0 = performance.now();
          const r = await sh(`npx vitest run --pool=${pool}`);
          assert.equal(r.code, 0, r.out);
          assert.match(r.out, /Tests\s+1 passed/);
          console.log(`  vitest run --pool=${pool}: ${Math.round(performance.now() - t0)} ms`);
        }
        await box.writeFile(`${APP}/src/sum.test.ts`, "import { expect, test } from 'vitest';\ntest('fails', () => { expect(1).toBe(2); });\n");
        const failing = await sh('npx vitest run');
        assert.equal(failing.code, 1, failing.out);
        assert.match(failing.out, /Tests\s+1 failed/);
        await box.remove(`${APP}/src/sum.test.ts`);
      });

      it('leaves npm alone: a directory without package.json is still its own project', async () => {
        const before = (await sh('ls -R /usr/lib/node')).out;
        const r = await sh('mkdir -p /tmp/fresh && cd /tmp/fresh && npm install typescript@6.0.3 --no-audit --no-fund --loglevel=error && ls node_modules && cat package.json');
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /^typescript\n[^]*"typescript": "\^6\.0\.3"/m);
        assert.equal((await sh('ls -R /usr/lib/node')).out, before);
      });

      it('says why the template\'s linter cannot run, and why a stand-in cannot be installed', async () => {
        const lint = await sh('npm run lint');
        assert.notEqual(lint.code, 0);
        assert.match(lint.out, /oxlint publishes no WebAssembly build, so it cannot run in a box/);
        // Nothing in the cache, no registry: the reason and the override to use instead.
        const offline = await sh('node node_modules/vite/bin/vite.js build', {
          XDG_CACHE_HOME: '/tmp/empty-cache',
          npm_config_registry: 'http://localhost:9/',
          npm_config_fetch_retries: '0',
        });
        assert.equal(offline.code, 1, offline.out);
        assert.match(offline.out, /lightningcss 1\.33\.0 publishes no build for linux-wasm32 \(this box\), so h5box installs lightningcss-wasm@1\.33\.0/);
        // Which package, why, and how to have it ready: a sentence of npm's failure, not its error dump.
        assert.match(offline.out, /that failed: the npm registry \(http:\/\/localhost:9\/\) could not be reached \(npm: ECONNREFUSED: /);
        assert.match(offline.out, /npm install lightningcss-wasm@1\.33\.0 --prefix \/tmp\/empty-cache\/h5box\/standins\/lightningcss-wasm@1\.33\.0\n/);
        assert.match(offline.out, /"overrides": \{ "lightningcss": "npm:lightningcss-wasm@1\.33\.0" \}/);
        assert.doesNotMatch(offline.out, /npm error/);
      });
    }
  });
}

// esbuild and Rollup 4 publish native builds only: esbuild runs the executable ESBUILD_BINARY_PATH names (the image
// sets it for every Node process), Rollup's dist/native.js throws on wasm32 (the runtime gives it the stand-in's
// exports). The stand-ins run esbuild-wasm and @rollup/wasm-node of the project's versions, from the box's registry.
const bundlerFixtures = ['vite7-react-ts', 'tsx-tsup', 'standins-bundlers'];
const TOOLS = '/root/tools';
const OFFLINE = { XDG_CACHE_HOME: '/tmp/empty-cache', npm_config_registry: 'http://localhost:9/', npm_config_fetch_retries: '0' };

describe('esbuild and Rollup 4 in the box: Vite 7, tsx, tsup, esbuild', {
  skip: missing || (!bundlerFixtures.every(fixtureDir) && `needs the fixtures ${bundlerFixtures.join(', ')} (node tools/nodejs/fetch-fixtures.mjs)`),
}, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => {
    ({ box, kernel } = await bootApp(fixtureDir('vite7-react-ts')!, 'standins-bundlers'));
    installTree(kernel, fixtureDir('tsx-tsup')!, TOOLS);
  });
  after(() => kernel?.stop());
  const { sh, serve, get, boxTree } = appTools(() => ({ box, kernel }));

  it("builds Vite 7's react-ts template as the template says, and as native Node with the overrides does", async () => {
    const before = { pkg: await box.readFile(`${APP}/package.json`, 'utf-8'), lock: await box.readFile(`${APP}/package-lock.json`, 'utf-8') };
    const t0 = performance.now();
    const b = await sh('npm run build');
    assert.equal(b.code, 0, b.out);
    console.log(`  npm run build: ${Math.round(performance.now() - t0)} ms in the box (stand-ins installed from the registry)`);
    assert.match(b.out, /esbuild publishes no build for linux-wasm32 \(this box\); installing esbuild-wasm@0\.28\.2 in its place/);
    assert.match(b.out, /rollup publishes no build for linux-wasm32 \(this box\); installing @rollup\/wasm-node@4\.68\.4 in its place/);
    assert.deepEqual({ pkg: await box.readFile(`${APP}/package.json`, 'utf-8'), lock: await box.readFile(`${APP}/package-lock.json`, 'utf-8') }, before);

    // Native Node with the WebAssembly builds where the overrides in the messages would put them.
    const packages = join(fixtureDir('standins-bundlers')!, 'node_modules');
    const native = nativeCopy(fixtureDir('vite7-react-ts')!, { esbuild: join(packages, 'esbuild-wasm'), rollup: join(packages, '@rollup/wasm-node') });
    try {
      const n = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { cwd: native, encoding: 'utf8', timeout: 120000 });
      assert.equal(n.status, 0, n.stdout + n.stderr);
      const nativeFiles = hostTree(join(native, 'dist'));
      const boxFiles = await boxTree(`${APP}/dist`);
      assert.deepEqual([...boxFiles.keys()].sort(), [...nativeFiles.keys()].sort());
      for (const [path, data] of nativeFiles) assert.equal(boxFiles.get(path), data, `dist/${path} differs`);
      assert.ok([...boxFiles.keys()].some((p) => /^assets\/index-[\w-]+\.js$/.test(p)));
    } finally {
      rmSync(native, { recursive: true, force: true });
    }

    const again = await sh('npm run build');
    assert.equal(again.code, 0, again.out);
    assert.doesNotMatch(again.out, /installing/);
  });

  it("runs Vite 7's dev server: esbuild transforms the TypeScript and pre-bundles the dependencies", async () => {
    const dev = await serve('node node_modules/vite/bin/vite.js --port 5173', /ready in/);
    console.log(`  dev server ready in ${Math.round(dev.ms)} ms`);
    try {
      const main = await get(5173, '/src/main.tsx');
      assert.equal(main.status, 200);
      assert.match(main.text, /createRoot\(document\.getElementById\("root"\)\)\.render\(/);
      const react = /from "(\/node_modules\/\.vite\/deps\/react\.js\?v=\w+)"/.exec(main.text)?.[1];
      assert.ok(react, main.text);
      const dep = await get(5173, react);
      assert.equal(dep.status, 200);
      assert.match(dep.text, /require_react/);
    } finally {
      await dev.stop();
    }
  });

  it('runs tsx and tsup', async () => {
    await box.writeFile(`${TOOLS}/src/index.ts`, 'export const add = (a: number, b: number): number => a + b;\n');
    await box.writeFile(`${TOOLS}/main.ts`, "import { add } from './src/index.ts';\nconst label: string = 'tsx';\nconsole.log(label, add(2, 3));\n");
    const tsx = await sh(`cd ${TOOLS} && npx tsx main.ts`);
    assert.equal(tsx.code, 0, tsx.out);
    assert.match(tsx.out, /^tsx 5$/m);
    const tsup = await sh(`cd ${TOOLS} && npx tsup src/index.ts --format esm,cjs && node -p "require('./dist/index.js').add(1, 2)" && cat dist/index.mjs`);
    assert.equal(tsup.code, 0, tsup.out);
    assert.match(tsup.out, /CJS ⚡️ Build success[^]*^3$/m);
    assert.match(tsup.out, /export \{\s*add\s*\}/);
  });

  it('installs esbuild with its install script and runs its command line', async () => {
    const env = await sh('node -p process.env.ESBUILD_BINARY_PATH; ESBUILD_BINARY_PATH=/opt/esbuild node -p process.env.ESBUILD_BINARY_PATH');
    assert.equal(env.out, '/usr/lib/h5box/bin/esbuild\n/opt/esbuild\n');
    const r = await sh('mkdir -p /tmp/esb && cd /tmp/esb && npm init -y >/dev/null && npm install esbuild@0.28.2 --no-audit --no-fund --loglevel=error && cat node_modules/esbuild/bin/esbuild');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /execFileSync\("\/usr\/lib\/h5box\/bin\/esbuild"/);
    // To a file as well as to a pipe: esbuild-wasm writes its output through Node's stream for the file. Then
    // from elsewhere: the version is that of the esbuild that runs the stand-in, as for a global one.
    const cli = await sh("cd /tmp/esb && npx esbuild --version > version.txt && cat version.txt && echo 'let a: number = 1' | npx esbuild --loader=ts | cat && cd / && /tmp/esb/node_modules/.bin/esbuild --version");
    assert.equal(cli.code, 0, cli.out);
    assert.equal(cli.out, '0.28.2\nlet a = 1;\n0.28.2\n');
  });

  it('says why esbuild and Rollup cannot run when the stand-ins cannot be installed', async () => {
    // Vite loads Rollup first.
    const vite = await sh('node node_modules/vite/bin/vite.js build', OFFLINE);
    assert.equal(vite.code, 1, vite.out);
    assert.match(vite.out, /rollup 4\.68\.4 publishes no build for linux-wasm32 \(this box\), so h5box installs @rollup\/wasm-node@4\.68\.4/);
    assert.match(vite.out, /ECONNREFUSED/);
    assert.match(vite.out, /"overrides": \{ "rollup": "npm:@rollup\/wasm-node@4\.68\.4" \}/);
    // The JavaScript API: the stand-in's reason, then esbuild's own error.
    const esbuild = await sh(`node -e "require('esbuild').transform('let a').catch((e) => { console.log(e.message); process.exit(1); })"`, OFFLINE);
    assert.equal(esbuild.code, 1, esbuild.out);
    assert.match(esbuild.out, /esbuild 0\.28\.2 publishes no build for linux-wasm32 \(this box\), so h5box installs esbuild-wasm@0\.28\.2/);
    assert.match(esbuild.out, /"overrides": \{ "esbuild": "npm:esbuild-wasm@0\.28\.2" \}/);
  });
});
