// Volumes in the browser (docs/volumes.md): box.mount's type: 'volume' with h5box's IndexedDB store
// (indexedDbVolumeStore) on the page's origin. Mounted at /root, written, synced, and the page reloaded: all of it
// is there; written and shut down at once: the next box has it; a second page of the browser gets EBUSY for the
// key until the first is closed, and mounts it as soon as another page's unmount() has resolved; a page going to the
// background commits without sync(); a box in a frame on another origin with its store on this page's origin; a
// context of the browser that is not persistent; a store whose put fails, then works again; a lite box refuses one.
// Then a real load: npm ci (the react-ts template, from the npm cache tests/integration/localdir.test.ts fills) into
// a volume against into /tmp, its commit, and the volume mounted again after a reload. Each prints its times.
// Empty embedding pages (../embedders.mjs) with h5box.js, in a persistent browser context of their own (its data
// directory under the system's temporary directory), as in 82-snapshots.mjs.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { serveEmbedders } from '../embedders.mjs';
import { serveHostFiles } from '../host-files.mjs';

/** In the page: what the steps use (boot() with the demo's image, h5box's IndexedDB store, a shell that must succeed). */
async function setup() {
  const { boot, indexedDbVolumeStore } = await import('/dist/h5box.js');
  window.boot = (options = {}) => boot({ rootfs: '/demo/rootfs.h5img', ...options });
  window.vol = {
    store: indexedDbVolumeStore,
    source: (name, key) => ({ type: 'volume', store: indexedDbVolumeStore(name), key }),
    sh: async (box, cmd) => {
      const r = await box.exec(cmd, { timeoutMs: 180_000 });
      if (r.exitCode !== 0) throw new Error(`${cmd}: exit ${r.exitCode}\n${r.stderr}`);
      return r.stdout;
    },
    code: (p) => p.then(() => 'ok', (e) => `${e.code}: ${e.message}`),
  };
}

const TREE =
  'cd /root && find proj | sort && stat -c "%n %a %s" proj/src proj/src/a.txt proj/big.txt && readlink proj/link && cat proj/link && md5sum proj/big.txt';

export default async function ({ page, step, skip, assert, root }) {
  // The first three steps (one volume: written, shut down at once, then taken over by a second page) use BusyBox's
  // find and stat; without demo/apps the image has only the toolbox, and they are skipped.
  const busybox = fs.existsSync(path.join(root, 'demo/apps/busybox.wasm'));
  const stepWithBusybox = (name, fn) => (busybox ? step(name, fn) : skip(name, 'demo/apps has no busybox.wasm: no find or stat'));
  const browserType = page.context().browser().browserType();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-profile-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-volumes-e2e-'));
  const served = new Map();
  const files = await serveHostFiles((p) => served.get(p) ?? null);
  const pages = await serveEmbedders(root);
  // Not cross-origin isolated: a lite box's.
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);
  const plain = createServer(root, { isolated: false });
  await new Promise((resolve) => plain.listen(0, '127.0.0.1', resolve));
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let context = null;
  try {
    context = await browserType.launchPersistentContext(profile, { viewport: { width: 1280, height: 800 } });
    const open = async (p) => {
      await p.goto(pages.pageAt());
      await p.evaluate(setup);
      return p;
    };
    let p = await open(context.pages()[0] ?? (await context.newPage()));

    await stepWithBusybox('volumes: in IndexedDB, mounted at /root and synced; after a reload mounted again with all of it', async () => {
      const r = await p.evaluate(async (TREE) => {
        const box = await window.boot();
        const t0 = performance.now();
        const info = await box.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home'));
        const mountMs = performance.now() - t0;
        await window.vol.sh(box, 'cd /root && mkdir -p proj/src && echo hello > proj/src/a.txt && ln -s src/a.txt proj/link && seq 1 50000 > proj/big.txt && chmod 700 proj/src');
        const tree = await window.vol.sh(box, TREE);
        const t1 = performance.now();
        await box.sync();
        const syncMs = performance.now() - t1;
        return { info, tree, mountMs, syncMs, status: await box.volumeStatus('/root'), names: await window.vol.store('vol-e2e-home').list() };
      }, TREE);
      assert.deepEqual([r.info.fstype, r.info.writable], ['volume', 'always']);
      // A commit of what the mount copied may have come before the shell's (a quiet second after the mount).
      assert.deepEqual([r.status.pending, r.status.error, r.status.gen >= 1, r.status.layers === r.status.gen], [false, null, true, true]);
      assert.deepEqual([...new Set(r.names.map((n) => n.replace(/-.*/, '')))].sort(), ['layer', 'manifest']);
      await p.reload();
      await p.evaluate(setup);
      const again = await p.evaluate(async (TREE) => {
        const box = await window.boot();
        window.vbox = box;
        const t0 = performance.now();
        await box.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home'));
        return { ms: performance.now() - t0, tree: await window.vol.sh(box, TREE), status: await box.volumeStatus('/root') };
      }, TREE);
      assert.equal(again.tree, r.tree);
      assert.deepEqual([again.status.pending, again.status.gen, again.status.layers], [false, r.status.gen, r.status.layers]);
      console.log(`     mount (first) ${r.mountMs.toFixed(0)} ms, sync ${r.syncMs.toFixed(0)} ms; after the reload mounted in ${again.ms.toFixed(0)} ms`);
    });

    await stepWithBusybox('volumes: written and shut down at once: the next box has it (the shutdown waits for the commit); with fsBytes, read again after it went from memory; a block of it changed, the commit writes that block', async () => {
      const r = await p.evaluate(async () => {
        const box = window.vbox;
        // Random bytes, deflated as they are committed: longer than the 300 ms a box without volumes is given to stop.
        const sum = await window.vol.sh(box, 'head -c 16000000 /dev/urandom > /root/last.bin && echo last > /root/last.txt && md5sum /root/last.bin');
        const t0 = performance.now();
        await box.shutdown();
        const ms = performance.now() - t0;
        // fsBytes counts what of the volume is in memory: the 16 MB read goes over it, and goes when more is read or written.
        const next = await window.boot({ limits: { fsBytes: 8 << 20 } });
        window.vbox = next;
        await next.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home'));
        const after = await window.vol.sh(next, 'md5sum /root/last.bin && cat /root/last.txt');
        const read = (await next.usage()).box.fsBytes;
        await window.vol.sh(next, 'head -c 4000000 /dev/zero > /root/zero.bin');
        const written = (await next.usage()).box.fsBytes;
        const t1 = performance.now();
        const again = await window.vol.sh(next, 'md5sum /root/last.bin');
        const againMs = performance.now() - t1;
        await window.vol.sh(next, 'dd if=/dev/urandom of=/root/last.bin bs=4096 count=1 seek=1000 conv=notrunc 2>/dev/null');
        await next.sync();
        const store = window.vol.store('vol-e2e-home');
        const newest = JSON.parse(await (await store.get('manifest')).text()).layers.at(-1);
        return { sum, ms, after, read, written, again, againMs, newest, changed: await window.vol.sh(next, 'md5sum /root/last.bin') };
      });
      assert.equal(r.after, `${r.sum}last\n`);
      assert.equal(r.again, r.sum);
      assert.ok(r.read <= 8 << 20 && r.written <= 8 << 20, `fsBytes in use: ${r.read} after reading, ${r.written} after writing`);
      assert.notEqual(r.changed, r.sum);
      assert.ok(r.newest.stored < 1 << 20, `the commit of a block changed is ${r.newest.stored} bytes`);
      console.log(`     shutdown with a 16 MB file to commit: ${r.ms.toFixed(0)} ms; read again from the store ${r.againMs.toFixed(0)} ms; a block changed, a layer of ${(r.newest.stored / 1024).toFixed(0)} KiB`);
    });

    await stepWithBusybox('volumes: a second page of the browser gets EBUSY for the key; the first closed, it mounts it', async () => {
      const q = await open(await context.newPage());
      const busy = await q.evaluate(async () => {
        const box = await window.boot();
        window.vbox = box;
        const t0 = performance.now();
        const r = await window.vol.code(box.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home')));
        return { r, ms: performance.now() - t0 };
      });
      assert.match(busy.r, /^EBUSY: .*volume "e2e-home" is in use by another box/);
      await p.close();
      p = q;
      const r = await p.evaluate(async () => {
        const t0 = performance.now();
        // The closed page's workers go a moment later: the mount waits for its lock a few seconds, once more if it must.
        let got = await window.vol.code(window.vbox.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home')));
        if (got.startsWith('EBUSY')) got = await window.vol.code(window.vbox.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home')));
        return { got, ms: performance.now() - t0, out: got === 'ok' ? await window.vol.sh(window.vbox, 'cat /root/last.txt') : '' };
      });
      assert.deepEqual([r.got, r.out], ['ok', 'last\n']);
      console.log(`     EBUSY after ${busy.ms.toFixed(0)} ms (the lock is waited for 3 s); mounted ${r.ms.toFixed(0)} ms after the first page closed`);
    });
    // What the three steps leave for the rest, when they are skipped: this page's box, the volume at /root.
    if (!busybox) {
      await p.evaluate(async () => {
        window.vbox = await window.boot();
        await window.vbox.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home'));
      });
    }

    await step('volumes: once unmount() has resolved, another page mounts the key at once and has what was just written', async () => {
      const q = await open(await context.newPage());
      await q.evaluate(async () => (window.vbox = await window.boot()));
      const written = await p.evaluate(async () => {
        await window.vol.sh(window.vbox, 'echo "written just before" > /root/fresh.txt');
        const t0 = performance.now();
        await window.vbox.unmount('/root');
        return { ms: performance.now() - t0, status: await window.vol.code(window.vbox.volumeStatus('/root')) };
      });
      assert.match(written.status, /^EINVAL: .*no volume is mounted on \/root/);
      const r = await q.evaluate(async () => {
        const t0 = performance.now();
        const got = await window.vol.code(window.vbox.mount('/root', window.vol.source('vol-e2e-home', 'e2e-home')));
        return { got, ms: performance.now() - t0, out: got === 'ok' ? await window.vol.sh(window.vbox, 'cat /root/fresh.txt') : '' };
      });
      assert.deepEqual([r.got, r.out], ['ok', 'written just before\n']);
      await p.close();
      p = q;
      console.log(`     unmount ${written.ms.toFixed(0)} ms; the other page mounted it in ${r.ms.toFixed(0)} ms`);
    });

    await step('volumes: the page going to the background commits without sync(), within the quiet second', async () => {
      const r = await p.evaluate(async () => {
        const box = window.vbox;
        // The store notes when each put comes: the commit's first is its start, however long the disk then takes.
        const inner = window.vol.store('vol-e2e-hidden');
        const puts = [];
        const store = { list: () => inner.list(), get: (n) => inner.get(n), delete: (n) => inner.delete(n), put: (n, d) => (puts.push(performance.now()), inner.put(n, d)) };
        await box.mount('/mnt/hidden', { type: 'volume', store, key: 'e2e-hidden' });
        // A commit asked for, as a measure of how long one takes here.
        await window.vol.sh(box, 'echo synced > /mnt/hidden/synced.txt');
        const ts = performance.now();
        await box.sync();
        const syncMs = performance.now() - ts;
        const before = await box.volumeStatus('/mnt/hidden');
        puts.length = 0;
        // The change is made after t0: a commit by the timer comes a quiet second after it, not sooner.
        const t0 = performance.now();
        await window.vol.sh(box, 'echo hidden > /mnt/hidden/hidden.txt');
        const pending = (await box.volumeStatus('/mnt/hidden')).pending;
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        let after;
        try {
          do {
            await new Promise((resolve) => setTimeout(resolve, 10));
            after = await box.volumeStatus('/mnt/hidden');
          } while ((after.pending || after.gen === before.gen) && performance.now() - t0 < 30_000);
        } finally {
          delete document.visibilityState;
        }
        const done = performance.now() - t0;
        await box.unmount('/mnt/hidden');
        return { syncMs, before, pending, after, started: puts[0] - t0, done };
      });
      assert.equal(r.pending, true);
      assert.ok(r.started < 1000, `the commit began ${r.started} ms after the change`);
      assert.deepEqual([r.after.pending, r.after.gen, r.after.error], [false, r.before.gen + 1, null]);
      console.log(`     the commit began ${r.started.toFixed(0)} ms after the change (hidden right after it), done at ${r.done.toFixed(0)} ms; one asked for with sync() here took ${r.syncMs.toFixed(0)} ms`);
    });

    await step("volumes: a box in a frame on another origin, its store on this page's origin", async () => {
      const r = await p.evaluate(async (frameUrl) => {
        const origin = new URL(frameUrl).origin;
        const boot = () => window.boot({ frame: frameUrl, rootfs: `${origin}/demo/rootfs.h5img` });
        const source = () => window.vol.source('vol-e2e-frame', 'e2e-frame');
        const a = await boot();
        const info = await a.mount('/root', source());
        await window.vol.sh(a, 'mkdir -p /root/f && echo framed > /root/f/x.txt && ln -s x.txt /root/f/l');
        await a.sync();
        await window.vol.sh(a, 'echo late > /root/f/late.txt');
        await a.shutdown();
        const names = await window.vol.store('vol-e2e-frame').list();
        const b = await boot();
        await b.mount('/root', source());
        const out = await window.vol.sh(b, 'cat /root/f/x.txt /root/f/l /root/f/late.txt');
        await b.unmount('/root');
        await b.shutdown();
        return { info, names, out };
      }, frameUrl);
      assert.equal(r.info.fstype, 'volume');
      assert.ok(r.names.includes('manifest'), JSON.stringify(r.names));
      assert.equal(r.out, 'framed\nframed\nlate\n');
    });

    await step('volumes: in a context of the browser that is not persistent (WebKit stores no Blob in IndexedDB there, the store keeps their bytes): committed and mounted again, in a frame too', async () => {
      const temporary = await page.context().browser().newContext();
      try {
        const q = await open(await temporary.newPage());
        const r = await q.evaluate(async (frameUrl) => {
          const origin = new URL(frameUrl).origin;
          const out = {};
          for (const [mode, options] of [['page', {}], ['frame', { frame: frameUrl, rootfs: `${origin}/demo/rootfs.h5img` }]]) {
            const source = () => window.vol.source(`vol-e2e-temporary-${mode}`, `e2e-temporary-${mode}`);
            const a = await window.boot(options);
            await a.mount('/root', source());
            await window.vol.sh(a, 'echo kept > /root/k.txt');
            const sync = await window.vol.code(a.sync());
            const { error } = await a.volumeStatus('/root');
            await window.vol.sh(a, 'echo more > /root/m.txt');
            await a.shutdown();
            const b = await window.boot(options);
            await b.mount('/root', source());
            out[mode] = { sync, error, back: await window.vol.sh(b, 'cat /root/k.txt /root/m.txt') };
            await b.shutdown();
          }
          return out;
        }, frameUrl);
        const kept = { sync: 'ok', error: null, back: 'kept\nmore\n' };
        assert.deepEqual(r, { page: kept, frame: kept });
      } finally {
        await temporary.close();
      }
    });

    await step('volumes: a store whose put fails: sync() fails, volumeStatus() says why; working again, a commit goes through', async () => {
      const r = await p.evaluate(async () => {
        const inner = window.vol.store('vol-e2e-faulty');
        let full = false;
        const store = {
          list: () => inner.list(),
          get: (name) => inner.get(name),
          delete: (names) => inner.delete(names),
          put: (name, data) => (full ? Promise.reject(new DOMException('no room left', 'QuotaExceededError')) : inner.put(name, data)),
        };
        const box = window.vbox;
        await box.mount('/mnt/faulty', { type: 'volume', store, key: 'e2e-faulty' });
        await box.sync();
        full = true;
        await window.vol.sh(box, 'echo x > /mnt/faulty/x');
        const failed = await window.vol.code(box.sync());
        const status = await box.volumeStatus('/mnt/faulty');
        full = false;
        await box.sync();
        const after = await box.volumeStatus('/mnt/faulty');
        await box.unmount('/mnt/faulty');
        return { failed, status, after };
      });
      assert.match(r.failed, /^EIO: .*commit failed: QuotaExceededError: no room left/);
      assert.equal(r.status.pending, true);
      assert.match(r.status.error, /^commit failed: QuotaExceededError: no room left$/);
      assert.deepEqual([r.after.pending, r.after.error, r.after.gen], [false, null, r.status.gen + 1]);
    });

    await step('volumes: a lite box cannot mount one (EOPNOTSUPP)', async () => {
      const q = await context.newPage();
      try {
        await q.goto(`http://127.0.0.1:${plain.address().port}/volume-lite`);
        const r = await q.evaluate(async () => {
          const { boot, indexedDbVolumeStore } = await import('/dist/h5box.js');
          const box = await boot({ fallback: 'lite' });
          const code = (p) => p.then(() => 'ok', (e) => `${e.code}: ${e.message}`);
          const out = {
            mode: box.mode,
            mount: await code(box.mount('/root', { type: 'volume', store: indexedDbVolumeStore('vol-e2e-lite'), key: 'e2e-lite' })),
            status: await code(box.volumeStatus('/root')),
          };
          await box.shutdown();
          return out;
        });
        assert.equal(r.mode, 'lite');
        assert.match(r.mount, /^EOPNOTSUPP: EOPNOTSUPP: a lite box cannot read a volume/);
        assert.match(r.status, /^EOPNOTSUPP: /);
      } finally {
        await q.close();
      }
    });

    await step('volumes: npm ci (react-ts template, offline) into a volume, against into /tmp; committed; mounted again after a reload', async () => {
      if (!(await p.evaluate(() => window.vbox.exists('/usr/bin/node')))) return console.log('     (no Node.js in the image)');
      const npmCache = path.join(root, 'node_modules/.cache/h5box-localdir-npm');
      if (!fs.existsSync(path.join(npmCache, '_cacache'))) return console.log('     (no npm cache: run node --test tests/integration/localdir.test.ts first)');
      const tar = path.join(work, 'npm-cache.tar');
      execFileSync('tar', ['-cf', tar, '-C', npmCache, '_cacache']);
      served.set('/npm-cache.tar', tar);
      for (const f of ['package.json', 'package-lock.json']) served.set(`/${f}`, path.join(root, 'tests/fixtures/vite-react-ts', f));
      const COUNT = 'ls node_modules | wc -l && find node_modules -type f | wc -l && find node_modules -type l | wc -l';
      const r = await p.evaluate(
        async ([origin, COUNT]) => {
          const box = await window.boot({ jsExecutables: true });
          const sh = (cmd) => window.vol.sh(box, cmd);
          await box.writeFile('/tmp/npm-cache.tar', new Uint8Array(await (await fetch(`${origin}/npm-cache.tar`)).arrayBuffer()));
          await sh('mkdir -p /root/.npm && tar -xf /tmp/npm-cache.tar -C /root/.npm && rm /tmp/npm-cache.tar');
          await box.mount('/work', window.vol.source('vol-e2e-npm', 'e2e-npm'));
          for (const dir of ['/tmp/app', '/work/app']) {
            for (const f of ['package.json', 'package-lock.json']) await box.writeFile(`${dir}/${f}`, await (await fetch(`${origin}/${f}`)).text());
          }
          const time = async (cmd) => {
            const t0 = performance.now();
            const out = await sh(cmd);
            return { ms: performance.now() - t0, out };
          };
          const NPM = 'npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null';
          const tmp = await time(`cd /tmp/app && ${NPM} && ${COUNT}`);
          const vol = await time(`cd /work/app && ${NPM} && ${COUNT}`);
          const t0 = performance.now();
          await box.sync();
          const syncMs = performance.now() - t0;
          const store = window.vol.store('vol-e2e-npm');
          let stored = 0;
          const names = await store.list();
          for (const name of names) stored += (await store.get(name)).size;
          const bytes = Number((await sh('du -sk /work/app/node_modules')).split('\t')[0]) * 1024;
          return { tmp, vol, syncMs, stored, layers: names.length - 1, bytes };
        },
        [files.origin, COUNT],
      );
      assert.equal(r.vol.out, r.tmp.out);
      await p.reload();
      await p.evaluate(setup);
      const again = await p.evaluate(async (COUNT) => {
        const box = await window.boot({ jsExecutables: true });
        const t0 = performance.now();
        const info = await box.mount('/work', window.vol.source('vol-e2e-npm', 'e2e-npm'));
        const mountMs = performance.now() - t0;
        const count = await window.vol.sh(box, `cd /work/app && ${COUNT}`);
        const usable = performance.now() - t0;
        const t1 = performance.now();
        const ran = await window.vol.sh(
          box,
          `cd /work/app && node -e "console.log(require('react').version, typeof require('react-dom').createPortal, typeof require('typescript'))" && test -L node_modules/.bin/vite && echo linked`,
        );
        return { info, mountMs, usable, count, ran, runMs: performance.now() - t1 };
      }, COUNT);
      assert.equal(again.count, r.vol.out);
      assert.match(again.ran, /^19\.\d+\.\d+ function object\nlinked\n$/);
      const MB = (n) => `${(n / 1048576).toFixed(1)} MiB`;
      const [dirs, regular, links] = r.vol.out.trim().split('\n');
      console.log(`     npm ci: into /tmp ${r.tmp.ms.toFixed(0)} ms, into the volume ${r.vol.ms.toFixed(0)} ms (${dirs} top-level entries, ${regular} files, ${links} links, ${MB(r.bytes)})`);
      console.log(`     box.sync() ${r.syncMs.toFixed(0)} ms: ${r.layers} layer(s), ${MB(r.stored)} stored`);
      console.log(`     after the reload: mounted in ${again.mountMs.toFixed(0)} ms (${again.info.files} files, ${MB(again.info.bytes)}), listed ${again.usable.toFixed(0)} ms after the mount began; node requiring react, react-dom and typescript ${again.runMs.toFixed(0)} ms`);
    });
  } finally {
    await context?.close();
    await Promise.all([files.close(), pages.close(), new Promise((resolve) => plain.close(resolve))]);
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}
