// The release package of the built files (scripts/pack-dist.mjs, docs/architecture.md 构建与发布件):
// packed from the dist/ this run built, checked with sha256sum -c, unpacked, and served on its own by
// scripts/serve.mjs at /h5box/ (with the demo's image beside it, as an embedder would host one). A page of
// that server boots a full box with the package's files (and agent.js runs a command in it and loads its desktop tools), one in the
// package's frame.html, and, on a page without cross-origin isolation, the package's lite box.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** In the page: every wait is named and has its time limit. */
async function bootFromPackage({ base, frameBase, mode }) {
  const limit = (what, p, ms = 60_000) => {
    let timer;
    return Promise.race([p, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms)))]).finally(() =>
      clearTimeout(timer),
    );
  };
  const { boot } = await limit('import h5box.js', import(`${base}h5box.js`));
  // The image beside the package, on the origin of the box (in a frame, the kernel reads it from there).
  const rootfs = new URL('../rootfs.h5img', frameBase ?? base).href;
  const options = mode === 'lite' ? { fallback: 'lite', baseUrl: base } : { rootfs, ...(frameBase ? { frame: `${frameBase}frame.html` } : {}) };
  const box = await limit(`boot() (${mode})`, boot(options));
  try {
    const r = await limit('exec', box.exec(mode === 'lite' ? 'echo from-the-package' : 'uname; echo from-the-package', { stdin: '' }));
    const out = { mode: box.mode, stdout: r.stdout, exitCode: r.exitCode };
    if (mode === 'page') {
      const { AgentToolkit } = await limit('import agent.js', import(`${base}agent.js`));
      const kit = new AgentToolkit(box, { cwd: '/root', desktop: true });
      out.agent = (await limit('kit.exec()', kit.exec('echo agent-ok'))).stdout;
      // The desktop tools come from agent.desktop.js next to agent.js, loaded at their first use.
      out.desktop = typeof (await limit('kit.desktop()', kit.desktop())).input;
      await limit('kit.close()', kit.close());
    }
    return out;
  } finally {
    await limit('shutdown()', box.shutdown());
  }
}

export default async function ({ step, assert, root, page }) {
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);
  const { packDist } = await import(pathToFileURL(path.join(root, 'scripts/pack-dist.mjs')).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-dist-'));
  const servers = [];
  const context = await page.context().browser().newContext();
  const errors = [];
  const mapRequests = [];
  context.on('response', (res) => {
    if (/\.map(?:$|\?)/.test(res.url())) mapRequests.push(`${res.status()} ${res.url()}`);
  });
  context.on('requestfailed', (req) => {
    if (/\.map(?:$|\?)/.test(req.url())) mapRequests.push(`failed ${req.url()}`);
  });
  try {
    let site;
    await step('dist package: packed from this build without .map files, sha256sum -c passes, served on its own', async () => {
      const packed = packDist({ out: tmp, build: false });
      assert.ok(fs.existsSync(packed.maps.package) && fs.existsSync(packed.maps.sums), 'companion maps archive and sums written');
      execFileSync('tar', ['-xzf', packed.package, '-C', tmp]);
      execFileSync('sha256sum', ['--quiet', '-c', 'SHA256SUMS'], { cwd: tmp });
      // The site: only the main runtime package at /h5box/ (no .map files), an image beside it.
      site = path.join(tmp, 'site');
      fs.mkdirSync(site);
      fs.renameSync(path.join(tmp, path.basename(packed.package, '.tar.gz')), path.join(site, 'h5box'));
      fs.symlinkSync(path.join(root, 'demo/rootfs.h5img'), path.join(site, 'rootfs.h5img'));
      const unpacked = fs.readdirSync(path.join(site, 'h5box'));
      assert.ok(!unpacked.some((f) => f.endsWith('.map')), 'main package contains no .map files');
      assert.ok(fs.readFileSync(path.join(site, 'h5box/h5box.js'), 'utf8').includes('//# sourceMappingURL=h5box.js.map'), 'sourceMappingURL kept');
      for (const name of ['h5box.js', 'kernel.worker.js', 'process.worker.js', 'frame.html', 'lite.worker.js', 'agent.js', 'agent.desktop.js', 'LICENSE', 'MANIFEST.json']) {
        assert.ok(fs.existsSync(path.join(site, 'h5box', name)), name);
      }
    });

    const listen = async (server) => {
      servers.push(server);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    };
    const isolated = await listen(createServer(site));
    const plain = await listen(createServer(site, { isolated: false }));
    const p = await context.newPage();
    p.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    p.on('pageerror', (err) => errors.push(String(err)));

    await step('dist package: a page boots a full box from it, agent.js runs a command there and loads its desktop tools', async () => {
      // Any document of the server will do: it is cross-origin isolated (scripts/serve.mjs).
      await p.goto(`http://127.0.0.1:${isolated}/h5box/MANIFEST.json`);
      const r = await p.evaluate(bootFromPackage, { base: `http://127.0.0.1:${isolated}/h5box/`, mode: 'page' });
      assert.deepEqual(r, { mode: 'full', stdout: 'Linux\nfrom-the-package\n', exitCode: 0, agent: 'agent-ok\n', desktop: 'function' });
    });

    await step("dist package: a box in the package's frame.html", async () => {
      // The page's origin is 127.0.0.1, the frame's localhost: two origins of one server.
      const r = await p.evaluate(bootFromPackage, { base: `http://127.0.0.1:${isolated}/h5box/`, frameBase: `http://localhost:${isolated}/h5box/`, mode: 'frame' });
      assert.deepEqual(r, { mode: 'full', stdout: 'Linux\nfrom-the-package\n', exitCode: 0 });
    });

    await step("dist package: a page without shared memory gets the package's lite box", async () => {
      await p.goto(`http://127.0.0.1:${plain}/h5box/MANIFEST.json`);
      const r = await p.evaluate(bootFromPackage, { base: `http://127.0.0.1:${plain}/h5box/`, mode: 'lite' });
      assert.deepEqual(r, { mode: 'lite', stdout: 'from-the-package\n', exitCode: 0 });
    });

    await step('dist package: nothing unexpected in the console and no .map requests', async () => {
      assert.deepEqual(errors, []);
      assert.deepEqual(mapRequests, []);
    });
  } finally {
    await context.close();
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
