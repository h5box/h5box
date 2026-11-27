// Package manager workloads (npm workspaces/ci/exec/create, pnpm 11 & 12 via
// @pnpm/wasm stand-in, Yarn 1 Classic, Yarn 4 Berry PnP + linkers + stand-ins,
// and Corepack) in a box booted from the demo's image, completely offline
// against an in-box registry serving tests/fixtures/pm, pm-wasm, standins and
// standins-bundlers. Also covers the Node.js runtime primitives they rely on.
// Skips cleanly when Node.js, npm, BusyBox or the fixtures are missing.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { APPS_DIR, hasApp, hasNode, rootfsImage } from './helpers.ts';
import { APP, ENV, REGISTRY_PORT, appTools, bootApp } from './node-apps.ts';

const baseMissing = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !existsSync(join(APPS_DIR, 'npm.tar.gz'))
    ? 'needs demo/apps/npm.tar.gz (node tools/nodejs/build.mjs)'
    : !hasApp('busybox') && 'needs BusyBox in demo/apps (npm scripts run in /bin/sh)';

function fixtureMissing(...names: string[]): string | false {
  if (baseMissing) return baseMissing;
  for (const name of names) {
    if (!fixtureDir(name)) return `needs the ${name} fixture (node tools/nodejs/fetch-fixtures.mjs ${name})`;
  }
  return false;
}

/** Boots a clean box with an empty APP directory and the named fixtures served from REGISTRY. */
async function bootClean(...packages: string[]): Promise<{ box: H5Box; kernel: Kernel; cleanup: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'h5box-pm-'));
  const { box, kernel } = await bootApp(dir, ...packages);
  return {
    box,
    kernel,
    cleanup: () => {
      kernel.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('Node.js runtime primitives for package managers', { skip: baseMissing }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => {
    ({ box, kernel } = bootH5Box({ jsExecutables: true }));
    await mountImage(kernel, await rootfsImage());
    kernel.mkdirp(APP);
  });
  after(() => kernel?.stop());
  const { sh } = appTools(() => ({ box, kernel }));

  it('caches Hash digest across stream _flush() and digest(), and guards Hmac post-digest', async () => {
    const r = await sh(`node -e '
      const assert = require("node:assert/strict");
      const crypto = require("node:crypto");
      const { Readable } = require("node:stream");
      const { pipeline } = require("node:stream/promises");
      (async () => {
        const expected = crypto.createHash("sha512").update("corepack-payload").digest("hex");
        const h = crypto.createHash("sha512");
        await pipeline(Readable.from(["corepack-", "payload"]), h);
        assert.equal(h.digest("hex"), expected);
        assert.throws(() => h.update("more"), { code: "ERR_CRYPTO_HASH_FINALIZED" });
        const hmac = crypto.createHmac("sha256", "k");
        await pipeline(Readable.from(["abc"]), hmac);
        assert.equal(hmac.digest("hex"), "");
        assert.throws(() => hmac.update("x"), { code: "ERR_CRYPTO_HASH_FINALIZED" });
        console.log("hash-ok");
      })();
    '`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /hash-ok/);
  });

  it('reports ENOTSUP for fs.copyFileSync COPYFILE_FICLONE_FORCE while preserving ENOENT and EEXIST', async () => {
    const r = await sh(`node -e '
      const assert = require("node:assert/strict");
      const fs = require("node:fs");
      const { COPYFILE_EXCL, COPYFILE_FICLONE_FORCE } = fs.constants;
      fs.writeFileSync("/tmp/cf-src", "hello");
      assert.throws(() => fs.copyFileSync("/tmp/cf-src", "/tmp/cf-dst", COPYFILE_FICLONE_FORCE), { code: "ENOTSUP" });
      assert.equal(fs.existsSync("/tmp/cf-dst"), false);
      assert.throws(() => fs.copyFileSync("/tmp/cf-missing", "/tmp/cf-dst", COPYFILE_FICLONE_FORCE), { code: "ENOENT" });
      fs.writeFileSync("/tmp/cf-exists", "x");
      assert.throws(() => fs.copyFileSync("/tmp/cf-src", "/tmp/cf-exists", COPYFILE_FICLONE_FORCE | COPYFILE_EXCL), { code: "EEXIST" });
      assert.throws(() => fs.copyFileSync("/tmp/cf-src", "/tmp/no-dir/dst", COPYFILE_FICLONE_FORCE), { code: "ENOENT" });
      console.log("copyfile-ok");
    '`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /copyfile-ok/);
  });

  it('retries shebang-less text scripts with /bin/sh in child_process.spawn while keeping ENOEXEC for native binaries', async () => {
    const r = await sh(`node -e '
      const assert = require("node:assert/strict");
      const cp = require("node:child_process");
      const fs = require("node:fs");
      fs.writeFileSync("/tmp/no-shebang", "echo ran:$1\\n", { mode: 0o755 });
      const ok = cp.spawnSync("/tmp/no-shebang", ["ok"], { encoding: "utf8" });
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(ok.stdout.trim(), "ran:ok");
      fs.writeFileSync("/tmp/elf-bin", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), { mode: 0o755 });
      const bad = cp.spawnSync("/tmp/elf-bin", [], { encoding: "utf8" });
      assert.equal(bad.error?.code, "ENOEXEC");
      console.log("execvp-ok");
    '`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /execvp-ok/);
  });

  it('stops package.json scope traversal at a node_modules boundary', async () => {
    const r = await sh(`
      mkdir -p /tmp/nm-bound/node_modules/plain/lib
      echo '{"name":"app","type":"module"}' > /tmp/nm-bound/package.json
      echo 'module.exports = { answer: 42 };' > /tmp/nm-bound/node_modules/plain/lib/main.js
      node -e '
        const assert = require("node:assert/strict");
        const { createRequire } = require("node:module");
        const req = createRequire("/tmp/nm-bound/index.js");
        assert.deepEqual(req("./node_modules/plain/lib/main.js"), { answer: 42 });
        console.log("scope-ok");
      '
    `);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /scope-ok/);
  });
});

describe('npm workspaces, npm ci, npm exec and npm create offline', { skip: fixtureMissing('pm') }, () => {
  let state: { box: H5Box; kernel: Kernel; cleanup: () => void };
  before(async () => (state = await bootClean('pm')));
  after(() => state?.cleanup());
  const { sh } = appTools(() => state);

  it('installs and runs npm workspaces with conflicting dependency versions and ESM exports', async () => {
    const r = await sh(`
      set -e
      mkdir -p ws/packages/a ws/packages/b
      cat > ws/package.json <<'EOF'
{"name":"root","private":true,"workspaces":["packages/*"]}
EOF
      cat > ws/packages/a/package.json <<'EOF'
{"name":"@ws/a","version":"1.0.0","type":"module","exports":{".":"./index.js"},"dependencies":{"is-number":"7.0.0"},"scripts":{"test":"node check.mjs"}}
EOF
      cat > ws/packages/a/index.js <<'EOF'
import isNumber from 'is-number';
export const isNum = (v) => isNumber(v);
EOF
      cat > ws/packages/a/check.mjs <<'EOF'
import { isNum } from './index.js';
if (!isNum(42)) process.exit(1);
console.log('ws-a-ok');
EOF
      cat > ws/packages/b/package.json <<'EOF'
{"name":"@ws/b","version":"1.0.0","type":"module","dependencies":{"@ws/a":"*","is-odd":"3.0.1"},"scripts":{"test":"node check.mjs"}}
EOF
      cat > ws/packages/b/check.mjs <<'EOF'
import { isNum } from '@ws/a';
import isOdd from 'is-odd';
if (!isNum(7) || !isOdd(3)) process.exit(1);
console.log('ws-b-ok');
EOF
      cd ws
      npm install --no-audit --no-fund --loglevel=error
      npm run --workspaces test
      npm run -w @ws/b test
      npm exec -w @ws/b -- node check.mjs
      npm ls --workspaces --depth=0
    `);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /ws-a-ok/);
    assert.match(r.out, /ws-b-ok/);
  });

  it('runs npm ci cleanly and fails on lockfile mismatch', async () => {
    const r = await sh(`
      set -e
      cd ws
      touch node_modules/extraneous.txt
      npm ci --no-audit --no-fund --loglevel=error
      test ! -e node_modules/extraneous.txt
      npm run --workspaces test
      cp package.json package.json.bak
      node -e 'const fs=require("node:fs"); const p=JSON.parse(fs.readFileSync("package.json","utf8")); p.dependencies={"picocolors":"1.1.1"}; fs.writeFileSync("package.json", JSON.stringify(p));'
      set +e
      npm ci --no-audit --no-fund 2>&1
      bad=$?
      set -e
      mv package.json.bak package.json
      test "$bad" -ne 0
      echo "ci-mismatch=$bad"
    `);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /ci-mismatch=[1-9]/);
  });

  it('runs npm create vite offline through the in-box registry', async () => {
    const r = await sh(`
      set -e
      mkdir -p create-test && cd create-test
      npm create --yes vite@9.4.0 app -- --template vanilla --no-interactive
      test -f app/package.json && test -f app/index.html
      echo "create-ok"
    `);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /create-ok/);
  });
});

describe('pnpm 11, pnpm 12 (@pnpm/wasm stand-in) and Corepack offline', { skip: fixtureMissing('pm', 'pm-wasm') }, () => {
  let state: { box: H5Box; kernel: Kernel; cleanup: () => void };
  before(async () => {
    state = await bootClean('pm', 'pm-wasm');
    // Corepack queries GET /<pkg>/<version>; forward to the in-box REGISTRY's /<pkg> packument without modifying REGISTRY.
    const proxy = `
      const http = require('node:http');
      const fs = require('node:fs');
      const upstream = 'http://localhost:${REGISTRY_PORT}';
      http.createServer(async (req, res) => {
        const u = decodeURIComponent(req.url.split('?')[0]);
        const m = /^\\/([^/]+)\\/([^/]+)$/.exec(u);
        if (m) {
          const r = await fetch(upstream + '/' + m[1]);
          if (!r.ok) return res.writeHead(404).end();
          const doc = await r.json();
          const ver = doc.versions && doc.versions[m[2]];
          if (!ver) return res.writeHead(404).end();
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(ver));
        }
        const r = await fetch(upstream + req.url);
        res.writeHead(r.status).end(Buffer.from(await r.arrayBuffer()));
      }).listen(${REGISTRY_PORT + 1}, () => fs.writeFileSync('/srv/corepack-proxy-ready', ''));
    `;
    state.kernel.writeFile('/srv/corepack-proxy.cjs', proxy, 0o644);
    await state.kernel.spawn({ path: '/usr/bin/node', argv: ['node', '/srv/corepack-proxy.cjs'], env: ENV, cwd: '/srv' });
    for (let i = 0; i < 400 && !(await state.box.exists('/srv/corepack-proxy-ready')); i++) await new Promise((r) => setTimeout(r, 25));
  });
  after(() => state?.cleanup());
  const { sh } = appTools(() => state);

  it('runs pnpm 11 workspaces with default auto hardlinks, symlinks and --frozen-lockfile', async () => {
    const r = await sh(
      `
      set -e
      mkdir -p /root/.config/pnpm
      printf "registry=http://localhost:${REGISTRY_PORT}/\nfetch-retries=0\n" > /root/.config/pnpm/rc
      npm install -g pnpm@11.29.0 --no-audit --no-fund --loglevel=error
      test "$(pnpm --version)" = "11.29.0"
      mkdir -p p11/packages/a p11/packages/b
      printf "packages:\n  - packages/*\nregistry: http://localhost:${REGISTRY_PORT}/\n" > p11/pnpm-workspace.yaml
      echo '{"name":"p11-root","private":true}' > p11/package.json
      echo '{"name":"@ws/a","version":"1.0.0","main":"index.js","dependencies":{"is-number":"7.0.0"},"scripts":{"check":"node check.js"}}' > p11/packages/a/package.json
      echo 'module.exports = require("is-number");' > p11/packages/a/index.js
      echo 'if (!require("./index.js")(9)) process.exit(1); console.log("p11-a-ok");' > p11/packages/a/check.js
      echo '{"name":"@ws/b","version":"1.0.0","dependencies":{"@ws/a":"workspace:*"},"scripts":{"check":"node check.js"}}' > p11/packages/b/package.json
      echo 'if (!require("@ws/a")(42)) process.exit(1); console.log("p11-b-ok");' > p11/packages/b/check.js
      cd p11
      pnpm install --reporter=append-only
      node -e '
        const assert = require("node:assert/strict");
        const fs = require("node:fs");
        assert.ok(fs.statSync("packages/a/node_modules/is-number/package.json").nlink >= 2, "expected hardlink");
        assert.ok(fs.lstatSync("packages/b/node_modules/@ws/a").isSymbolicLink(), "expected workspace symlink");
      '
      pnpm -r run check
      pnpm --filter @ws/b run check
      pnpm install --frozen-lockfile --reporter=append-only
      pnpm store status
    `,
      { pnpm_config_registry: `http://localhost:${REGISTRY_PORT}/`, pnpm_config_fetch_retries: '0' },
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Packages are hard linked/);
    assert.match(r.out, /p11-a-ok/);
    assert.match(r.out, /p11-b-ok/);
  });

  it('installs and runs pnpm 12 via @pnpm/wasm ESM stand-in, spawnSync fallback, catalog and hardlinks', async () => {
    const r = await sh(
      `
      set -e
      npm install -g pnpm@12.23.0 --force --no-audit --no-fund --loglevel=error
      test "$(pnpm --version)" = "12.23.0"
      node -e '
        const assert = require("node:assert/strict");
        const cp = require("node:child_process");
        const out = cp.spawnSync("/usr/bin/pnpm", ["--version"], { encoding: "utf8" });
        assert.equal(out.status, 0, out.stderr);
        assert.equal(out.stdout.trim(), "12.23.0");
      '
      mkdir -p p12/packages/a p12/packages/b
      printf "packages:\n  - packages/*\nregistry: http://localhost:${REGISTRY_PORT}/\ncatalog:\n  is-number: 7.0.0\n" > p12/pnpm-workspace.yaml
      echo '{"name":"p12-root","private":true}' > p12/package.json
      echo '{"name":"@ws/a","version":"1.0.0","main":"index.js","dependencies":{"is-number":"catalog:"},"scripts":{"check":"node check.js"}}' > p12/packages/a/package.json
      echo 'module.exports = require("is-number");' > p12/packages/a/index.js
      echo 'if (!require("./index.js")(9)) process.exit(1); console.log("p12-a-ok");' > p12/packages/a/check.js
      echo '{"name":"@ws/b","version":"1.0.0","dependencies":{"@ws/a":"workspace:*"},"scripts":{"check":"node check.js"}}' > p12/packages/b/package.json
      echo 'if (!require("@ws/a")(42)) process.exit(1); console.log("p12-b-ok");' > p12/packages/b/check.js
      cd p12
      pnpm install
      node -e '
        const assert = require("node:assert/strict");
        const fs = require("node:fs");
        assert.ok(fs.statSync("packages/a/node_modules/is-number/package.json").nlink >= 2, "expected hardlink");
        assert.ok(fs.lstatSync("packages/b/node_modules/@ws/a").isSymbolicLink(), "expected workspace symlink");
      '
      pnpm -r run check
      pnpm --filter @ws/b run check
      pnpm install --frozen-lockfile
      pnpm store status
      mkdir -p ../p12-create && cd ../p12-create
      pnpx create-vite@9.4.0 app --template vanilla --no-interactive
      test -f app/package.json && echo "p12-pnpx-ok"
    `,
      { pnpm_config_registry: `http://localhost:${REGISTRY_PORT}/`, pnpm_config_fetch_retries: '0' },
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /installing @pnpm\/wasm@12\.23\.0 in its place/);
    assert.match(r.out, /p12-a-ok/);
    assert.match(r.out, /p12-b-ok/);
    assert.match(r.out, /p12-pnpx-ok/);
  });

  it('runs Corepack switching across yarn 1, pnpm 11 and pnpm 12 (stand-in), plus pack/hydrate offline', async () => {
    const r = await sh(
      `
      set -e
      mkdir -p cp/pkg cp/shims cp/y1 cp/p11 cp/p12
      npm install --prefix "${APP}/cp/pkg" corepack@0.36.0 --no-audit --no-fund --loglevel=error
      CP="${APP}/cp/pkg/node_modules/.bin/corepack"
      test "$("$CP" --version)" = "0.36.0"
      echo '{"name":"y1","packageManager":"yarn@1.22.22"}' > cp/y1/package.json
      echo '{"name":"p11","packageManager":"pnpm@11.29.0"}' > cp/p11/package.json
      echo '{"name":"p12","packageManager":"pnpm@12.23.0"}' > cp/p12/package.json
      "$CP" enable --install-directory "${APP}/cp/shims"
      export PATH="${APP}/cp/shims:$PATH"
      test "$(cd cp/y1 && yarn --version)" = "1.22.22"
      test "$(cd cp/p11 && pnpm --version)" = "11.29.0"
      test "$(cd cp/p12 && pnpm --version)" = "12.23.0"
      "$CP" pack yarn@1.22.22 -o cp/y1.tgz
      COREPACK_HOME="${APP}/cp/hydrated" "$CP" hydrate cp/y1.tgz
      test "$(COREPACK_HOME="${APP}/cp/hydrated" COREPACK_ENABLE_NETWORK=0 sh -c 'cd cp/y1 && yarn --version')" = "1.22.22"
      "$CP" disable --install-directory "${APP}/cp/shims"
      echo "corepack-ok"
      `,
      {
        ...ENV,
        COREPACK_NPM_REGISTRY: `http://localhost:${REGISTRY_PORT + 1}`,
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
        COREPACK_ENABLE_STRICT: '0',
        COREPACK_INTEGRITY_KEYS: '0',
      },
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /corepack-ok/);
  });

  it('reports H5BOX_STANDIN_UNAVAILABLE when @pnpm/wasm cannot be fetched', async () => {
    const r = await sh(
      'rm -rf /root/.cache/h5box/standins && pnpm --version',
      { npm_config_registry: 'http://127.0.0.1:1/', npm_config_fetch_retries: '0' },
    );
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /H5BOX_STANDIN_UNAVAILABLE/);
    assert.match(r.out, /@pnpm\/wasm@12\.23\.0/);
  });
});

describe('Yarn 1 Classic and Yarn 4 PnP offline', { skip: fixtureMissing('pm', 'standins', 'standins-bundlers') }, () => {
  let state: { box: H5Box; kernel: Kernel; cleanup: () => void };
  before(async () => {
    state = await bootClean('pm', 'standins', 'standins-bundlers');
    // Yarn 4 resolves and caches every platform optionalDependency (including fsevents and foreign OS/CPU
    // binaries) even when unused on linux-wasm32; strip optionalDependencies from our offline registry metadata.
    const proxy = `
      const http = require('node:http');
      const fs = require('node:fs');
      const upstream = 'http://localhost:${REGISTRY_PORT}';
      http.createServer(async (req, res) => {
        const r = await fetch(upstream + req.url);
        const buf = Buffer.from(await r.arrayBuffer());
        if (r.ok && !req.url.endsWith('.tgz')) {
          const doc = JSON.parse(buf.toString('utf8'));
          for (const v of Object.values(doc.versions || {})) delete v.optionalDependencies;
          return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
        }
        res.writeHead(r.status).end(buf);
      }).listen(${REGISTRY_PORT + 1}, () => fs.writeFileSync('/srv/yarn-proxy-ready', ''));
    `;
    state.kernel.writeFile('/srv/yarn-proxy.cjs', proxy, 0o644);
    await state.kernel.spawn({ path: '/usr/bin/node', argv: ['node', '/srv/yarn-proxy.cjs'], env: ENV, cwd: '/srv' });
    for (let i = 0; i < 400 && !(await state.box.exists('/srv/yarn-proxy-ready')); i++) await new Promise((r) => setTimeout(r, 25));
  });
  after(() => state?.cleanup());
  const { sh } = appTools(() => state);

  it('runs Yarn 1 workspaces and --frozen-lockfile', async () => {
    const r = await sh(`
      set -e
      npm install -g yarn@1.22.22 --no-audit --no-fund --loglevel=error
      test "$(yarn --version)" = "1.22.22"
      mkdir -p y1/packages/a y1/packages/b
      echo '{"name":"y1-root","private":true,"workspaces":["packages/*"]}' > y1/package.json
      echo '{"name":"@ws/a","version":"1.0.0","main":"index.js","dependencies":{"is-number":"7.0.0"}}' > y1/packages/a/package.json
      echo 'module.exports = require("is-number");' > y1/packages/a/index.js
      echo '{"name":"@ws/b","version":"1.0.0","dependencies":{"@ws/a":"1.0.0"},"scripts":{"check":"node check.js"}}' > y1/packages/b/package.json
      echo 'if (!require("@ws/a")(42)) process.exit(1); console.log("y1-b-ok");' > y1/packages/b/check.js
      cd y1
      yarn install --non-interactive --registry "http://localhost:${REGISTRY_PORT}"
      yarn workspaces info
      yarn workspace @ws/b run check
      yarn install --frozen-lockfile --non-interactive --registry "http://localhost:${REGISTRY_PORT}"
    `);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /y1-b-ok/);
  });

  it('runs Yarn 4 PnP (CJS, ESM, require(esm), worker_threads, workspaces, linkers) and cold-cache stand-ins', async () => {
    const yarnrc = [
      `npmRegistryServer: "http://localhost:${REGISTRY_PORT + 1}"`,
      'unsafeHttpWhitelist:',
      '  - localhost',
      'npmMinimalAgeGate: 0',
      'supportedArchitectures:',
      '  os:',
      '    - linux',
      '  cpu:',
      '    - wasm32',
      'enableGlobalCache: false',
      'enableTelemetry: false',
    ].join('\n');
    const r = await sh(`
      set -e
      npm install -g @yarnpkg/cli-dist@4.19.0 --force --no-audit --no-fund --loglevel=error
      test "$(yarn --version)" = "4.19.0"

      mkdir -p y4-pnp && cd y4-pnp
      cat > .yarnrc.yml <<'EOF'
nodeLinker: pnp
${yarnrc}
EOF
      cat > package.json <<'EOF'
{"name":"y4-pnp","private":true,"type":"module","dependencies":{"is-number":"7.0.0","chalk":"5.4.1","esbuild":"0.28.2","rollup":"4.68.4","lightningcss":"1.33.0"}}
EOF
      touch yarn.lock
      yarn install
      test -f .pnp.cjs && test -f .pnp.loader.mjs
      yarn install --immutable

      cat > check.cjs <<'EOF'
const assert = require('node:assert/strict');
const isNum = require('is-number');
const chalk = require('chalk');
const esbuild = require('esbuild');
assert.equal(isNum(42), true);
assert.equal(typeof chalk.default.blue, 'function');
assert.equal(esbuild.transformSync('const x: number = 1;', { loader: 'ts' }).code.trim(), 'const x = 1;');
console.log('pnp-cjs-esbuild-ok');
EOF
      cat > check.mjs <<'EOF'
import assert from 'node:assert/strict';
import chalk from 'chalk';
import { VERSION } from 'rollup';
import { transform } from 'lightningcss';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
const req = createRequire(import.meta.url);
assert.equal(typeof chalk.red, 'function');
assert.equal(req('is-number')(7), true);
assert.ok(import.meta.resolve('chalk').includes('.zip'));
assert.equal(VERSION, '4.68.4');
const css = transform({ filename: 'a.css', code: Buffer.from('.a { color: red; }'), minify: true }).code.toString();
assert.equal(css, '.a{color:red}');
await new Promise((res, rej) => {
  const w = new Worker('const isNum = require("is-number"); const { parentPort } = require("node:worker_threads"); parentPort.postMessage(isNum(9));', { eval: true });
  w.once('message', (v) => (v ? res() : rej(new Error('worker bad'))));
  w.once('error', rej);
});
console.log('pnp-esm-standins-worker-ok');
EOF
      yarn node check.cjs
      yarn node check.mjs

      cd "${APP}"
      mkdir -p y4-ws/packages/a y4-ws/packages/b
      cat > y4-ws/.yarnrc.yml <<'EOF'
nodeLinker: pnp
${yarnrc}
EOF
      echo '{"name":"y4-ws","private":true,"workspaces":["packages/*"]}' > y4-ws/package.json
      echo '{"name":"@ws/a","version":"1.0.0","main":"index.js","dependencies":{"is-number":"7.0.0"},"scripts":{"check":"node check.js"}}' > y4-ws/packages/a/package.json
      echo 'module.exports = require("is-number");' > y4-ws/packages/a/index.js
      echo 'if (!require("./index.js")(5)) process.exit(1); console.log("y4-ws-a-ok");' > y4-ws/packages/a/check.js
      echo '{"name":"@ws/b","version":"1.0.0","dependencies":{"@ws/a":"workspace:*"},"scripts":{"check":"node check.js"}}' > y4-ws/packages/b/package.json
      echo 'if (!require("@ws/a")(42)) process.exit(1); console.log("y4-ws-b-ok");' > y4-ws/packages/b/check.js
      touch y4-ws/yarn.lock
      (cd y4-ws && yarn install && yarn workspaces foreach -A run check && yarn workspace @ws/b run check)

      mkdir -p y4-nm y4-pn
      cat > y4-nm/.yarnrc.yml <<'EOF'
nodeLinker: node-modules
${yarnrc}
EOF
      echo '{"name":"nm","private":true,"dependencies":{"is-number":"7.0.0"}}' > y4-nm/package.json
      touch y4-nm/yarn.lock
      (cd y4-nm && yarn install && test -f node_modules/is-number/package.json)
      cat > y4-pn/.yarnrc.yml <<'EOF'
nodeLinker: pnpm
${yarnrc}
EOF
      echo '{"name":"pn","private":true,"dependencies":{"is-number":"7.0.0"}}' > y4-pn/package.json
      touch y4-pn/yarn.lock
      (cd y4-pn && yarn install && test -L node_modules/is-number)
      echo "y4-linkers-ok"
    `);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /installing esbuild-wasm@0\.28\.2 in its place/);
    assert.match(r.out, /installing @rollup\/wasm-node@4\.68\.4 in its place/);
    assert.match(r.out, /installing lightningcss-wasm@1\.33\.0 in its place/);
    assert.match(r.out, /pnp-cjs-esbuild-ok/);
    assert.match(r.out, /pnp-esm-standins-worker-ok/);
    assert.match(r.out, /y4-ws-a-ok/);
    assert.match(r.out, /y4-ws-b-ok/);
    assert.match(r.out, /y4-linkers-ok/);
  });
});
