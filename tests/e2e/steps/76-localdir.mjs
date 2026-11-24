// A directory of the user's disk mounted in a box (docs/local-dir.md), in the browser.
//
// Playwright cannot answer showDirectoryPicker() (it is aborted) and a headless Chromium refuses
// the write permission, so reading and writing run on a directory handle of OPFS: the same
// asynchronous interface (getFile(), createWritable(), entries()) that a directory of the disk
// takes, FileSystemObserver included where the browser has one. The shell cases are shared with
// Node (tests/integration/localdir-cases.ts). Then: the page changes the directory behind the
// box's back; git on a few hundred files; npm ci with node_modules in the box's memory and on the
// directory (from the npm cache tests/integration/localdir.test.ts fills), and kept in a volume
// (localVolume) across a reload of the page, with a frame and without; a folder of this
// machine dropped on the page (Chromium hands the page a handle of it: read only), changed on the
// disk while mounted; two directories swapped by renames outside the box (that folder in Chromium, whose
// FileSystemObserver reports them; OPFS renamed by the page elsewhere, looked at again by the clock);
// a box in a frame, whose page does the file operations over a port; and a handle of
// the embedder's own (../memory-dir.mjs), which the page serves over a port with a frame and without:
// read, write, rename, remove, a read-only subtree (EROFS), listing without reading (getMetadata()),
// invalidate() after the page writes, unmount. Each prints how long it took.
//
// OPFS runs in a persistent browser context of its own, as in 75-bigfile.mjs.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCALDIR_CASES } from '../../integration/localdir-cases.ts';
import { serveHostFiles } from '../host-files.mjs';
import { installMemoryDir } from '../memory-dir.mjs';

/**
 * In the page: a directory handle of the embedder's own (../memory-dir.mjs) mounted in its full box
 * (window.h5box, with a frame or without): this page serves it over a port either way. Every wait is named
 * and has its time limit.
 */
async function ownHandle() {
  const box = window.h5box;
  const limit = (what, p, ms = 30_000) => {
    let timer;
    return Promise.race([p, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
  };
  const sh = (script) => {
    let out = '';
    let err = '';
    const decode = (d) => new TextDecoder().decode(d);
    const run = box.run('/bin/sh', ['-c', script], {
      cwd: '/root',
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' },
      onStdout: (d) => (out += decode(d)),
      onStderr: (d) => (err += decode(d)),
    });
    return limit(script, run).then((code) => ({ code, out, err }));
  };
  const code = (p) => p.then(() => 'ok', (e) => `${e.name} ${e.code}`);
  const total = (calls) => Object.values(calls).reduce((a, b) => a + b, 0);
  const own = window.memoryDir(
    { 'README.md': '# own\n', 'src/a.c': 'int a;\n', 'skills/s/SKILL.md': 'skill\n' },
    { name: 'own', refuse: (at) => at === 'skills' || at.startsWith('skills/') },
  );
  const out = {};
  // What this page serves already: the store of the demo's /root volume.
  const before = box.served?.size ?? 0;
  out.info = await limit('mount', box.mount('/mnt/own', { type: 'directory', handle: own.handle }));
  // Served by this page (not cloned into the kernel's worker, which an object of the page's cannot be).
  out.served = box.served?.size - before;
  out.walk = await sh('cd /mnt/own && ls -laR >/dev/null && find . -type f | sort && stat -c %s src/a.c');
  out.walkReads = own.calls.getFile ?? 0;
  out.walkSizes = own.calls.getMetadata ?? 0;
  out.read = await sh('cat /mnt/own/README.md');
  out.write = await sh('cd /mnt/own && echo hi > new.txt && echo more >> new.txt && mkdir -p d/e && mv new.txt d/e/moved.txt && cat d/e/moved.txt && rm src/a.c && ls');
  out.tree = own.dump();
  out.refused = await sh('echo x > /mnt/own/skills/s/new.md');
  out.refusedApi = await limit('writeFile', code(box.writeFile('/mnt/own/skills/s/SKILL.md', 'x')));
  // The page adds a file through the handle: seen at once after invalidate(); one added without it, a second later.
  own.put('up/one.txt', 'one\n');
  const ti = performance.now();
  await limit('invalidate()', box.invalidate('/mnt/own/up/one.txt'));
  out.invalidated = await sh('cat /mnt/own/up/one.txt');
  out.invalidateMs = performance.now() - ti;
  own.put('up/two.txt', 'two\n');
  const tw = performance.now();
  out.notYet = await sh('ls /mnt/own/up');
  out.notYetMs = performance.now() - tw;
  await limit('a second and a bit', new Promise((r) => setTimeout(r, 1100)), 5000);
  out.later = await sh('ls /mnt/own/up');
  // Unmounted (once the shell's processes have let go): the page lets go of the handle, which is asked nothing more.
  for (let i = 0; ; i++) {
    const r = await limit('unmount', code(box.unmount('/mnt/own')));
    if (r === 'ok' || i > 100 || !r.endsWith('EBUSY')) {
      out.unmount = r;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // The page lets go when the box's end of the handle's port says so: another channel than unmount()'s own answer,
  // which Firefox and WebKit deliver first. Nothing is asked of the handle meanwhile (callsAfter, below).
  for (const t0 = performance.now(); box.served?.size > before && performance.now() - t0 < 1000; ) await new Promise((resolve) => setTimeout(resolve, 10));
  out.servedAfter = box.served?.size - before;
  const calls = total(own.calls);
  out.unmounted = await sh('ls -A /mnt/own | wc -l');
  out.callsAfter = total(own.calls) - calls;
  return out;
}

/**
 * In the page: a directory of OPFS mounted twice and a directory in it once (by handles got apart, as picking the
 * same folder twice gives), in the full box of this page (window.h5box): device and inode of each file through each
 * mount; cp and mv of a file onto itself at another mount (GNU's where the image has coreutils, BusyBox's) and
 * box.rename(); what the directory holds then.
 */
async function overlap() {
  const box = window.h5box;
  const top = await navigator.storage.getDirectory();
  await top.removeEntry('localdir-overlap', { recursive: true }).catch(() => {});
  const dir = await top.getDirectoryHandle('localdir-overlap', { create: true });
  const sub = await dir.getDirectoryHandle('sub', { create: true });
  const put = async (d, name) => {
    const w = await (await d.getFileHandle(name, { create: true })).createWritable();
    await w.write(`${name}\n`);
    await w.close();
  };
  for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']) await put(dir, name);
  for (const name of ['f.txt', 'g.txt']) await put(sub, name);
  const again = () => top.getDirectoryHandle('localdir-overlap');
  // The one inside between the two: the group's top moves as they come.
  await box.mount('/mnt/ox', { type: 'directory', handle: await again() });
  await box.mount('/mnt/os', { type: 'directory', handle: await (await again()).getDirectoryHandle('sub') });
  await box.mount('/mnt/oy', { type: 'directory', handle: await again() });
  const sh = async (script) => {
    let out = '';
    let err = '';
    const decode = (d) => new TextDecoder().decode(d);
    const code = await box.run('/bin/sh', ['-c', script], {
      cwd: '/root',
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' },
      onStdout: (d) => (out += decode(d)),
      onStderr: (d) => (err += decode(d)),
    });
    return { code, out, err };
  };
  const out = { gnu: await box.exists('/usr/bin/coreutils') };
  out.ids = (await sh('stat -c %d:%i /mnt/ox/a.txt /mnt/oy/a.txt /mnt/ox/sub/f.txt /mnt/os/f.txt /mnt/oy/sub /mnt/os /mnt/ox/b.txt')).out.trim().split('\n');
  if (out.gnu) out.gnuRun = await sh('mv /mnt/ox/a.txt /mnt/oy/a.txt; cp /mnt/ox/b.txt /mnt/oy/b.txt; cp /mnt/os/f.txt /mnt/ox/sub/f.txt');
  out.busybox = await sh('busybox mv /mnt/ox/c.txt /mnt/oy/c.txt && busybox mv /mnt/os/g.txt /mnt/oy/sub/g.txt && busybox cp /mnt/oy/d.txt /mnt/ox/d.txt');
  out.rename = await box.rename('/mnt/oy/e.txt', '/mnt/ox/e.txt').then(() => 'ok', (e) => `${e.name} ${e.code}`);
  // What one mount makes, appends or removes is so at the others at once: a file just made is the same file there,
  // and what is appended through two of them one after the other is all there.
  out.fresh = await sh('echo n > /mnt/ox/new.txt && busybox mv /mnt/ox/new.txt /mnt/oy/new.txt && cat /mnt/oy/new.txt && echo f2 >> /mnt/os/f.txt && echo f3 >> /mnt/oy/sub/f.txt && cat /mnt/ox/sub/f.txt && rm /mnt/oy/new.txt && ls /mnt/ox');
  for (const at of ['/mnt/ox', '/mnt/os', '/mnt/oy']) await box.unmount(at);
  out.tree = {};
  for (const [prefix, d] of [['', dir], ['sub/', sub]]) {
    for await (const [name, h] of d.entries()) out.tree[`${prefix}${name}`] = h.kind === 'file' ? await (await h.getFile()).text() : '/';
  }
  await top.removeEntry('localdir-overlap', { recursive: true });
  return out;
}

export default async function ({ page, step, assert, root, url, browserName, requested }) {
  const browserType = page.context().browser().browserType();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-localdir-e2e-'));
  const npmCache = path.join(root, 'node_modules/.cache/h5box-localdir-npm');
  const fixture = path.join(root, 'tests/fixtures/vite-react-ts');
  const served = new Map();
  const files = await serveHostFiles((p) => served.get(p) ?? null);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-profile-'));
  let persistent = null;
  const seen = requested.length;

  /** Runs a shell script in the box of `p`; resolves with its exit code, output and time. */
  const sh = (p, script, env = {}) =>
    p.evaluate(
      async ([script, env]) => {
        let out = '';
        let err = '';
        const t0 = performance.now();
        const code = await window.h5box.run('/bin/sh', ['-c', script], {
          cwd: '/root',
          env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root', ...env },
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (err += new TextDecoder().decode(d)),
        });
        return { code, out, err, ms: Math.round(performance.now() - t0) };
      },
      [script, env],
    );
  const ok = async (p, script, env) => {
    const r = await sh(p, script, env);
    assert.equal(r.code, 0, `exit ${r.code}\n--- stdout\n${r.out}\n--- stderr\n${r.err}`);
    return r;
  };
  /** A fresh directory of the page's OPFS (window.dirs[name]) with `contents` ({ name: text }), mounted at `at`. */
  const mountOpfs = (p, name, at, options = {}) =>
    p.evaluate(
      async ([name, at, options]) => {
        const top = await navigator.storage.getDirectory();
        await top.removeEntry(name, { recursive: true }).catch(() => {});
        const dir = await top.getDirectoryHandle(name, { create: true });
        for (const [file, text] of Object.entries(options.contents ?? {})) {
          const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
          await w.write(text);
          await w.close();
        }
        (window.dirs ??= {})[name] = dir;
        return window.h5box.mount(at, { type: 'directory', handle: dir, local: options.local });
      },
      [name, at, options],
    );
  /** Drops `folder` (of this machine) on page `p`, which takes its handle as window.dropped, as a page would do with a dropped folder (Chromium). */
  const drop = async (p, folder) => {
    // Taken before the demo takes the drop.
    await p.evaluate(() => {
      window.dropped = new Promise((resolve) => {
        addEventListener(
          'drop',
          (ev) => {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            resolve(ev.dataTransfer.items[0].getAsFileSystemHandle());
          },
          { capture: true, once: true },
        );
      });
    });
    const cdp = await persistent.newCDPSession(p);
    const data = { items: [], files: [folder], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: 20, y: 20, data });
  };
  /** Unmounts once nothing uses it (git leaves a process behind for a moment). */
  const release = (p, at) =>
    p.evaluate(async (at) => {
      for (let i = 0; ; i++) {
        try {
          return await window.h5box.unmount(at);
        } catch (err) {
          if (err.code !== 'EBUSY' || i > 100) throw err;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
    }, at);

  try {
    persistent = await browserType.launchPersistentContext(profile, { viewport: { width: 1280, height: 800 } });
    const p = persistent.pages()[0] ?? (await persistent.newPage());
    // ?node=1: JavaScript executables (npm) may run.
    await p.goto(`${url}?node=1`);
    await p.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    const has = (file) => p.evaluate((f) => window.h5box.exists(f), file);
    if (!(await p.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false)))) {
      return console.log('     (no OPFS in this browser context)');
    }
    if (!(await has('/bin/busybox'))) return console.log('     (needs BusyBox)');
    const watching = await p.evaluate(() => typeof FileSystemObserver === 'function');
    console.log(`     FileSystemObserver: ${watching ? 'yes' : 'no (the box checks again after a second)'}`);

    await step('localdir: a directory handle mounts at /mnt/proj (read as it is used)', async () => {
      const info = await mountOpfs(p, 'localdir-proj', '/mnt/proj', { contents: { 'README.md': 'hello\n' } });
      assert.deepEqual(info, { path: '/mnt/proj', fstype: 'localdir', writable: 'always', files: 1, directories: 0, bytes: 6 });
      const r = await ok(p, 'grep " /mnt/proj " /proc/mounts; cat /mnt/proj/README.md');
      assert.equal(r.out, 'directory:localdir-proj /mnt/proj localdir rw,nosuid,nodev,relatime 0 0\nhello\n');
    });

    for (const c of LOCALDIR_CASES) {
      await step(`localdir: ${c.name}`, async () => {
        if (c.needs && !(await has(`/usr/bin/${c.needs}`))) return console.log(`     (no ${c.needs})`);
        const r = await sh(p, c.script, { P: '/mnt/proj' });
        assert.equal(r.out, c.expected, `exit ${r.code}\n--- stderr\n${r.err}`);
        assert.equal(r.code, 0, r.err);
        console.log(`     ${r.ms} ms`);
      });
    }

    await step('localdir: what the page changes in the directory shows in the box, and the other way', async () => {
      // The page (standing in for the user's editor) writes a file and makes one.
      await p.evaluate(async () => {
        const dir = window.dirs['localdir-proj'];
        for (const [name, text] of [['README.md', 'changed outside\n'], ['outside.txt', 'made outside\n']]) {
          const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
          await w.write(text);
          await w.close();
        }
      });
      const t0 = performance.now();
      let r;
      do r = await sh(p, 'cat /mnt/proj/README.md /mnt/proj/outside.txt 2>/dev/null');
      while (r.out !== 'changed outside\nmade outside\n' && performance.now() - t0 < 5000);
      assert.equal(r.out, 'changed outside\nmade outside\n');
      console.log(`     seen in the box after ${Math.round(performance.now() - t0)} ms`);
      // What the box writes is the page's to read once the program closed it.
      await ok(p, 'echo "from the box" > /mnt/proj/box.txt && rm /mnt/proj/outside.txt');
      const back = await p.evaluate(async () => {
        const dir = window.dirs['localdir-proj'];
        const names = [];
        for await (const [name] of dir.entries()) names.push(name);
        return [await (await (await dir.getFileHandle('box.txt')).getFile()).text(), names.sort()];
      });
      assert.deepEqual(back, ['from the box\n', ['README.md', 'box.txt', 'repo']]);
    });

    await step('localdir: git on 300 files (against memory, /tmp)', async () => {
      if (!(await has('/usr/bin/git'))) return console.log('     (no git)');
      const make = 'mkdir -p src && i=0; while [ $i -lt 300 ]; do echo "line $i" > src/f$i.txt; i=$((i+1)); done';
      const times = {};
      await mountOpfs(p, 'localdir-git', '/mnt/git');
      for (const [where, at] of [['directory', '/mnt/git'], ['memory', '/tmp/git']]) {
        const git = (s) => ok(p, `mkdir -p ${at} && cd ${at} && ${s}`);
        await git('git init -q && git config user.email t@h5box.test && git config user.name t');
        const m = await git(make);
        const a = await git('git add -A');
        const c = await git('git commit -qm all');
        await ok(p, `echo edit >> ${at}/src/f7.txt`);
        const s = await git('git status --short');
        assert.equal(s.out, ' M src/f7.txt\n');
        const s2 = await git('git status --short');
        const r = await git('rm -rf src .git && ls -A | wc -l');
        assert.equal(r.out.trim(), '0');
        times[where] = `make ${m.ms}, add ${a.ms}, commit ${c.ms}, status ${s.ms}, again ${s2.ms}, rm -rf ${r.ms} ms`;
      }
      await release(p, '/mnt/git');
      await p.evaluate(() => navigator.storage.getDirectory().then((d) => d.removeEntry('localdir-git', { recursive: true })));
      console.log(`     on the directory: ${times.directory}`);
      console.log(`     in memory:        ${times.memory}`);
    });

    await step("localdir: a repository's index puts execute bits and links back into the box's view when mounted again", async () => {
      if (!(await has('/usr/bin/git'))) return console.log('     (no git)');
      await mountOpfs(p, 'localdir-repo', '/mnt/repo');
      await ok(
        p,
        "cd /mnt/repo && git init -q && printf '#!/bin/sh\\necho ran\\n' > run.sh && chmod +x run.sh && echo t > target.txt && ln -s target.txt link && git add -A && git -c user.email=t@h5box.test -c user.name=t commit -qm one",
      );
      await release(p, '/mnt/repo');
      // The folder has neither: no link, no modes.
      const names = await p.evaluate(async () => {
        const out = [];
        for await (const [name] of window.dirs['localdir-repo'].entries()) out.push(name);
        return out.sort();
      });
      assert.deepEqual(names, ['.git', 'run.sh', 'target.txt']);
      const t0 = performance.now();
      await p.evaluate(() => window.h5box.mount('/mnt/repo', { type: 'directory', handle: window.dirs['localdir-repo'] }));
      console.log(`     mounted with the index read in ${Math.round(performance.now() - t0)} ms`);
      const r = await ok(p, 'cd /mnt/repo && git status --porcelain && stat -c %a run.sh && readlink link && ./run.sh');
      assert.equal(r.out, '755\ntarget.txt\nran\n');
      await release(p, '/mnt/repo');
      await p.evaluate(() => navigator.storage.getDirectory().then((d) => d.removeEntry('localdir-repo', { recursive: true })));
    });

    await step('localdir: npm ci with node_modules in the box, against on the directory', async () => {
      if (!(await has('/usr/bin/node'))) return console.log('     (no Node.js in the image)');
      if (!fs.existsSync(path.join(npmCache, '_cacache'))) {
        return console.log('     (no npm cache: run node --test tests/integration/localdir.test.ts first)');
      }
      const tar = path.join(work, 'npm-cache.tar');
      execFileSync('tar', ['-cf', tar, '-C', npmCache, '_cacache']);
      served.set('/npm-cache.tar', tar);
      for (const f of ['package.json', 'package-lock.json']) served.set(`/${f}`, path.join(fixture, f));
      const contents = await p.evaluate(async (origin) => {
        await window.h5box.writeFile('/tmp/npm-cache.tar', new Uint8Array(await (await fetch(`${origin}/npm-cache.tar`)).arrayBuffer()));
        const out = {};
        for (const f of ['package.json', 'package-lock.json']) out[f] = await (await fetch(`${origin}/${f}`)).text();
        return out;
      }, files.origin);
      await ok(p, 'mkdir -p /root/.npm && tar -xf /tmp/npm-cache.tar -C /root/.npm && rm /tmp/npm-cache.tar');
      for (const local of [true, false]) {
        await mountOpfs(p, 'localdir-app', '/mnt/app', { contents, local: local ? ['**/node_modules'] : [] });
        // node_modules/.bin's links are the overlay's when node_modules is on the folder (in the box's memory only).
        const r = await ok(p, 'cd /mnt/app && npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null && find node_modules -type f | wc -l && test -L node_modules/.bin/vite');
        const g = await ok(p, 'cd /mnt/app && grep -rl "export" node_modules/vite/dist | wc -l');
        const onDisk = await p.evaluate(async () => {
          const names = [];
          for await (const [name] of window.dirs['localdir-app'].entries()) names.push(name);
          return names.sort();
        });
        assert.deepEqual(onDisk, local ? ['package-lock.json', 'package.json'] : ['node_modules', 'package-lock.json', 'package.json']);
        console.log(`     node_modules ${local ? 'in the box   ' : 'on the folder'}: npm ci ${r.ms} ms (${r.out.trim()} files), grep -rl over vite/dist ${g.ms} ms`);
        await release(p, '/mnt/app');
      }
      await p.evaluate(() => navigator.storage.getDirectory().then((d) => d.removeEntry('localdir-app', { recursive: true })));
    });

    await step('localdir: node_modules kept in a volume (localVolume): npm ci, the page reloaded, mounted again, all there; with a frame and without', async () => {
      if (!(await has('/usr/bin/node'))) return console.log('     (no Node.js in the image)');
      if (!fs.existsSync(path.join(npmCache, '_cacache'))) return console.log('     (no npm cache: run node --test tests/integration/localdir.test.ts first)');
      const tar = path.join(work, 'npm-cache.tar');
      if (!fs.existsSync(tar)) execFileSync('tar', ['-cf', tar, '-C', npmCache, '_cacache']);
      served.set('/npm-cache.tar', tar);
      for (const f of ['package.json', 'package-lock.json']) served.set(`/${f}`, path.join(fixture, f));
      // h5box's IndexedDB store (the demo bundles h5box.js, and its server does not have it).
      served.set('/h5box.js', path.join(root, 'dist/h5box.js'));
      const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
      const COUNT = 'ls node_modules | wc -l && find node_modules -type f | wc -l && find node_modules -type l | wc -l';
      const USE = `cd /mnt/kept && node -e "console.log(require('react').version, typeof require('react-dom').createPortal, typeof require('typescript'))" && test -L node_modules/.bin/vite && echo linked`;
      /** Mounts the page's OPFS directory `name` (made with `contents` if given) at /mnt/kept, its node_modules in an IndexedDB volume of this page's. */
      const mountKept = (q, name, contents) =>
        q.evaluate(
          async ([origin, name, contents]) => {
            const script = new Blob([await (await fetch(`${origin}/h5box.js`)).text()], { type: 'text/javascript' });
            const { indexedDbVolumeStore } = await import(URL.createObjectURL(script));
            const top = await navigator.storage.getDirectory();
            if (contents) await top.removeEntry(name, { recursive: true }).catch(() => {});
            const dir = await top.getDirectoryHandle(name, { create: true });
            for (const [file, text] of Object.entries(contents ?? {})) {
              const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
              await w.write(text);
              await w.close();
            }
            const t0 = performance.now();
            const localVolume = { store: indexedDbVolumeStore(`h5box-e2e-${name}`), key: `e2e-${name}` };
            const info = await window.h5box.mount('/mnt/kept', { type: 'directory', handle: dir, local: ['**/node_modules'], localVolume });
            return { info, ms: Math.round(performance.now() - t0) };
          },
          [files.origin, name, contents],
        );
      const ready = (q) => q.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
      for (const [mode, query] of [
        ['page', '?node=1'],
        ['frame', `?node=1&frame=${encodeURIComponent(frameUrl)}`],
      ]) {
        const name = `localdir-kept-${mode}`;
        let q = await persistent.newPage();
        try {
          await q.goto(`${url}${query}`);
          await ready(q);
          const contents = await q.evaluate(async (origin) => {
            await window.h5box.writeFile('/tmp/npm-cache.tar', new Uint8Array(await (await fetch(`${origin}/npm-cache.tar`)).arrayBuffer()));
            const out = {};
            for (const f of ['package.json', 'package-lock.json']) out[f] = await (await fetch(`${origin}/${f}`)).text();
            return out;
          }, files.origin);
          await ok(q, 'mkdir -p /root/.npm && tar -xf /tmp/npm-cache.tar -C /root/.npm && rm /tmp/npm-cache.tar');
          await mountKept(q, name, contents);
          const ci = await ok(q, `cd /mnt/kept && npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null && ${COUNT}`);
          // A renderer of the page's that ends (the frame's, which the browser may end: docs/architecture.md, 浏览器差异
          // 18) is told apart from one that only stops answering: when, from sync() on.
          const t0 = performance.now();
          let ended = null;
          q.once('crash', () => (ended = Math.round(performance.now() - t0)));
          const synced = await q
            .evaluate(async () => {
              const t0 = performance.now();
              await window.h5box.sync();
              return { ms: Math.round(performance.now() - t0), status: await window.h5box.volumeStatus('/mnt/kept') };
            })
            .catch((err) => {
              throw ended === null ? err : new Error(`${err.message} (a renderer of the page ended ${ended} ms after sync() began)`);
            });
          assert.deepEqual([synced.status.pending, synced.status.error], [false, null]);
          // The page goes; a new one mounts the directory again with the same volume. Playwright's Firefox never gets
          // through reloading a page whose box is in a frame on another origin (docs/testing.md): there the page is
          // closed and another opened.
          if (browserName === 'firefox' && mode === 'frame') {
            await q.close();
            q = await persistent.newPage();
            await q.goto(`${url}${query}`);
          } else await q.reload();
          await ready(q);
          // The first mount of the directory after the reload, without the volume: what the directory alone takes.
          const plainMs = await q.evaluate(async (name) => {
            const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(name);
            const t0 = performance.now();
            await window.h5box.mount('/mnt/plain', { type: 'directory', handle: dir });
            const ms = Math.round(performance.now() - t0);
            await window.h5box.unmount('/mnt/plain');
            return ms;
          }, name);
          const again = await mountKept(q, name);
          const used = await ok(q, USE);
          assert.match(used.out, /^19\.\d+\.\d+ function object\nlinked\n$/);
          assert.equal((await ok(q, `cd /mnt/kept && ${COUNT}`)).out, ci.out);
          const onDisk = await q.evaluate(async (name) => {
            const names = [];
            for await (const [n] of (await (await navigator.storage.getDirectory()).getDirectoryHandle(name)).entries()) names.push(n);
            return names.sort();
          }, name);
          assert.deepEqual(onDisk, ['package-lock.json', 'package.json']);
          await release(q, '/mnt/kept');
          const [entries, regular, links] = ci.out.trim().split('\n');
          console.log(
            `     ${mode}: npm ci into the volume ${ci.ms} ms (${entries} entries, ${regular} files, ${links} links), sync() ${synced.ms} ms; ` +
              `after the reload mounted in ${again.ms} ms (the directory alone, first: ${plainMs} ms), then node requiring react, react-dom and typescript ${used.ms} ms`,
          );
          await q.evaluate(async (name) => {
            await (await navigator.storage.getDirectory()).removeEntry(name, { recursive: true });
            await new Promise((resolve) => Object.assign(indexedDB.deleteDatabase(`h5box-e2e-${name}`), { onsuccess: resolve, onerror: resolve, onblocked: resolve }));
          }, name);
        } finally {
          await q.close();
        }
      }
    });

    await step('localdir: a folder of this machine dropped on the page: read only, changes on the disk show', async () => {
      if (browserName !== 'chromium') return console.log('     (Chromium only: dropping through the DevTools protocol)');
      const folder = path.join(work, 'dropped');
      fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'a.txt'), 'on the disk\n');
      fs.writeFileSync(path.join(folder, 'sub/b.txt'), 'b\n');
      fs.symlinkSync('/etc/passwd', path.join(folder, 'leak'));
      await drop(p, folder);
      const info = await p.evaluate(async () => window.h5box.mount('/mnt/host', { type: 'directory', handle: await window.dropped }, { readOnly: true }));
      assert.equal(info.fstype, 'localdir');
      const r = await sh(p, 'cd /mnt/host && ls && cat a.txt sub/b.txt && echo x > a.txt');
      assert.equal(r.out, 'a.txt\nsub\non the disk\nb\n');
      assert.match(r.err, /Read-only file system/);
      fs.writeFileSync(path.join(folder, 'a.txt'), 'changed on the disk\n');
      fs.writeFileSync(path.join(folder, 'new.txt'), 'new\n');
      const t0 = performance.now();
      let seen;
      do seen = await sh(p, 'cat /mnt/host/a.txt /mnt/host/new.txt 2>/dev/null');
      while (seen.out !== 'changed on the disk\nnew\n' && performance.now() - t0 < 5000);
      assert.equal(seen.out, 'changed on the disk\nnew\n');
      console.log(`     a change on the disk seen in the box after ${Math.round(performance.now() - t0)} ms`);
      await release(p, '/mnt/host');
    });

    await step('localdir: two directories swapped by renaming them outside: the box reads the ones there now', async () => {
      // Chromium: a folder of this machine (dropped on the page) that this process renames in, FileSystemObserver
      // telling the box. Firefox, WebKit: a directory of OPFS that the page renames with move(); no observer there:
      // the box looks again once a second is over.
      const files = { 'docs/a.txt': 'a\n', 'docs/sub/x.txt': 'x\n', 'next/b.txt': 'b\n', 'next/sub/y.txt': 'y\n' };
      let swap;
      if (browserName === 'chromium') {
        const folder = path.join(work, 'swap');
        for (const [f, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(folder, f)), { recursive: true });
          fs.writeFileSync(path.join(folder, f), text);
        }
        await drop(p, folder);
        await p.evaluate(async () => {
          window.swapDir = await window.dropped;
          await window.h5box.mount('/mnt/swap', { type: 'directory', handle: window.swapDir }, { readOnly: true });
        });
        swap = async () => {
          fs.renameSync(path.join(folder, 'docs'), path.join(folder, '.swap'));
          fs.renameSync(path.join(folder, 'next'), path.join(folder, 'docs'));
          fs.renameSync(path.join(folder, '.swap'), path.join(folder, 'next'));
        };
      } else {
        await p.evaluate(async (files) => {
          const top = await navigator.storage.getDirectory();
          await top.removeEntry('localdir-swap', { recursive: true }).catch(() => {});
          const root = await top.getDirectoryHandle('localdir-swap', { create: true });
          for (const [f, text] of Object.entries(files)) {
            const names = f.split('/');
            let d = root;
            for (const n of names.slice(0, -1)) d = await d.getDirectoryHandle(n, { create: true });
            const w = await (await d.getFileHandle(names[names.length - 1], { create: true })).createWritable();
            await w.write(text);
            await w.close();
          }
          window.swapDir = root;
          await window.h5box.mount('/mnt/swap', { type: 'directory', handle: root });
        }, files);
        swap = () =>
          p.evaluate(async () => {
            for (const [from, to] of [['docs', '.swap'], ['next', 'docs'], ['.swap', 'next']]) {
              const d = await window.swapDir.getDirectoryHandle(from);
              if (typeof d.move !== 'function') throw new Error('this browser cannot move a directory of OPFS (no move())');
              // Into the same directory under another name: WebKit (26.6) takes only this form, move(directory, name).
              await d.move(window.swapDir, to);
            }
          });
      }
      const look = 'cd /mnt/swap && ls docs docs/sub next next/sub && cat docs/sub/*';
      assert.equal((await ok(p, look)).out, 'docs:\na.txt\nsub\n\ndocs/sub:\nx.txt\n\nnext:\nb.txt\nsub\n\nnext/sub:\ny.txt\nx\n');
      // What the browser reports of it, as an observer of the page's own hears it.
      await p.evaluate(async () => {
        window.swapRecords = [];
        if (typeof FileSystemObserver !== 'function') return;
        window.swapObserver = new FileSystemObserver((records) => {
          for (const r of records) window.swapRecords.push(`${r.type} ${r.relativePathComponents.join('/')}${r.relativePathMovedFrom ? ` from ${r.relativePathMovedFrom.join('/')}` : ''}`);
        });
        await window.swapObserver.observe(window.swapDir, { recursive: true });
      });
      await swap();
      const swapped = 'docs:\nb.txt\nsub\n\ndocs/sub:\ny.txt\n\nnext:\na.txt\nsub\n\nnext/sub:\nx.txt\ny\n';
      const t0 = performance.now();
      let r;
      do r = await sh(p, look);
      while (r.out !== swapped && performance.now() - t0 < 5000);
      assert.equal(r.out, swapped, r.err);
      const records = await p.evaluate(() => {
        window.swapObserver?.disconnect();
        return window.swapRecords;
      });
      console.log(`     seen in the box after ${Math.round(performance.now() - t0)} ms; the browser reported: ${JSON.stringify(records)}`);
      await release(p, '/mnt/swap');
      if (browserName !== 'chromium') await p.evaluate(() => navigator.storage.getDirectory().then((d) => d.removeEntry('localdir-swap', { recursive: true })));
    });

    await step('localdir: a box in a frame mounts a directory, the page doing its file operations', async () => {
      const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
      const fp = await persistent.newPage();
      try {
        await fp.goto(`${url}?frame=${encodeURIComponent(frameUrl)}`);
        await fp.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
        // A directory of the page's own OPFS: the frame's origin could not reach it.
        await mountOpfs(fp, 'localdir-framed', '/mnt/framed', { contents: { 'a.txt': 'from the page\n' } });
        const r = await ok(fp, 'cd /mnt/framed && cat a.txt && mkdir d && echo framed > d/b.txt && mv d/b.txt c.txt && ls');
        assert.equal(r.out, 'from the page\na.txt\nc.txt\nd\n');
        const back = await fp.evaluate(async () => (await (await window.dirs['localdir-framed'].getFileHandle('c.txt')).getFile()).text());
        assert.equal(back, 'framed\n');
        if (await fp.evaluate(() => window.h5box.exists('/usr/bin/git'))) {
          const g = await ok(fp, 'cd /mnt/framed && git init -q && git add -A && git -c user.email=t@h5box.test -c user.name=t commit -qm framed && git log --oneline | wc -l');
          assert.equal(g.out, '1\n');
          console.log(`     git init, add, commit through the page: ${g.ms} ms`);
        }
        await release(fp, '/mnt/framed');
      } finally {
        await fp.close();
      }
    });

    await step("localdir: a handle of the embedder's own (DirHandleLike), with a frame and without: the page serves it", async () => {
      const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
      const fp = await persistent.newPage();
      try {
        await fp.goto(`${url}?frame=${encodeURIComponent(frameUrl)}`);
        await fp.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
        for (const [where, pg] of [
          ['without a frame', p],
          ['in a frame', fp],
        ]) {
          await pg.evaluate(installMemoryDir);
          const t0 = performance.now();
          const r = await pg.evaluate(ownHandle);
          console.log(
            `     ${where}: ${Math.round(performance.now() - t0)} ms in all; invalidate() and cat ${r.invalidateMs.toFixed(1)} ms; ls without it, ${r.notYetMs.toFixed(1)} ms later: ${JSON.stringify(r.notYet.out)}`,
          );
          const what = `${where}: ${JSON.stringify(r)}`;
          assert.deepEqual(r.info, { path: '/mnt/own', fstype: 'localdir', writable: 'always', files: 1, directories: 2, bytes: 6 }, what);
          assert.equal(r.served, 1, what);
          assert.deepEqual(r.walk, { code: 0, out: './README.md\n./skills/s/SKILL.md\n./src/a.c\n7\n', err: '' }, what);
          // Sizes from getMetadata(): listing and stat read no file.
          assert.equal(r.walkReads, 0, what);
          assert.ok(r.walkSizes >= 3, what);
          assert.deepEqual(r.read, { code: 0, out: '# own\n', err: '' }, what);
          assert.deepEqual(r.write, { code: 0, out: 'hi\nmore\nREADME.md\nd\nskills\nsrc\n', err: '' }, what);
          assert.deepEqual(
            r.tree,
            { 'README.md': '# own\n', 'd/': '', 'd/e/': '', 'd/e/moved.txt': 'hi\nmore\n', 'skills/': '', 'skills/s/': '', 'skills/s/SKILL.md': 'skill\n', 'src/': '' },
            what,
          );
          // NoModificationAllowedError from a handle of the embedder's own: EROFS.
          assert.notEqual(r.refused.code, 0, what);
          assert.match(r.refused.err, /Read-only file system/, what);
          assert.equal(r.refusedApi, 'H5BoxError EROFS', what);
          assert.deepEqual([r.invalidated.out, r.notYet.out, r.later.out], ['one\n', 'one.txt\n', 'one.txt\ntwo.txt\n'], what);
          assert.ok(r.notYetMs < 1000, what);
          assert.deepEqual([r.unmount, r.servedAfter, r.unmounted.out, r.callsAfter], ['ok', 0, '0\n', 0], what);
        }
      } finally {
        await fp.close();
      }
    });

    await step('localdir: one directory mounted twice and one inside it, with a frame and without: a file is one file whichever mount reaches it', async () => {
      const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
      const fp = await persistent.newPage();
      try {
        await fp.goto(`${url}?frame=${encodeURIComponent(frameUrl)}`);
        await fp.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
        // Without a frame the kernel compares the handles (the browser's, cloned into its worker); in a frame the page does.
        for (const [where, pg] of [
          ['without a frame', p],
          ['in a frame', fp],
        ]) {
          const r = await pg.evaluate(overlap);
          const what = `${where}: ${JSON.stringify(r)}`;
          const [xa, ya, xf, sf, ysub, s, xb] = r.ids;
          assert.deepEqual([xa === ya, xf === sf, ysub === s, xa !== xb, xa !== xf], [true, true, true, true, true], what);
          assert.equal(new Set(r.ids.map((id) => id.split(':')[0])).size, 1, what);
          if (r.gnu) {
            assert.deepEqual(
              r.gnuRun,
              {
                code: 1,
                out: '',
                err: "mv: '/mnt/ox/a.txt' and '/mnt/oy/a.txt' are the same file\ncp: '/mnt/ox/b.txt' and '/mnt/oy/b.txt' are the same file\ncp: '/mnt/os/f.txt' and '/mnt/ox/sub/f.txt' are the same file\n",
              },
              what,
            );
          } else console.log(`     ${where}: (no GNU coreutils in the image)`);
          assert.deepEqual(r.busybox, { code: 1, out: '', err: "cp: '/mnt/oy/d.txt' and '/mnt/ox/d.txt' are the same file\n" }, what);
          assert.equal(r.rename, 'ok', what);
          assert.deepEqual(r.fresh, { code: 0, out: 'n\nf.txt\nf2\nf3\na.txt\nb.txt\nc.txt\nd.txt\ne.txt\nsub\n', err: '' }, what);
          assert.deepEqual(
            r.tree,
            { 'a.txt': 'a.txt\n', 'b.txt': 'b.txt\n', 'c.txt': 'c.txt\n', 'd.txt': 'd.txt\n', 'e.txt': 'e.txt\n', sub: '/', 'sub/f.txt': 'f.txt\nf2\nf3\n', 'sub/g.txt': 'g.txt\n' },
            what,
          );
        }
      } finally {
        await fp.close();
      }
    });

    await step('localdir: unmounted, the directory is the page\'s again', async () => {
      await release(p, '/mnt/proj');
      assert.equal(await has('/mnt/proj/README.md'), false);
      await p.evaluate(() => navigator.storage.getDirectory().then((d) => d.removeEntry('localdir-proj', { recursive: true })));
    });
  } finally {
    await persistent?.close();
    await files.close();
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(profile, { recursive: true, force: true });
    // Loads of other pages: a later step counts worker-script downloads for the first page's.
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}
