// A directory of the user's disk mounted in a box (docs/local-dir.md), in the browser.
//
// Playwright cannot answer showDirectoryPicker() (it is aborted) and a headless Chromium refuses
// the write permission, so reading and writing run on a directory handle of OPFS: the same
// asynchronous interface (getFile(), createWritable(), entries()) that a directory of the disk
// takes, FileSystemObserver included where the browser has one. The shell cases are shared with
// Node (tests/integration/localdir-cases.ts). Then: the page changes the directory behind the
// box's back; git on a few hundred files; npm ci with node_modules in the box's memory and on the
// directory (from the npm cache tests/integration/localdir.test.ts fills); a folder of this
// machine dropped on the page (Chromium hands the page a handle of it: read only), changed on the
// disk while mounted; and a box in a frame, whose page does the file operations over a port.
// Each prints how long it took.
//
// OPFS runs in a persistent browser context of its own, as in 75-bigfile.mjs.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCALDIR_CASES } from '../../integration/localdir-cases.ts';
import { serveHostFiles } from '../host-files.mjs';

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
      assert.deepEqual(info, { path: '/mnt/proj', fstype: 'localdir', files: 1, directories: 0, bytes: 6 });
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

    await step('localdir: a folder of this machine dropped on the page: read only, changes on the disk show', async () => {
      if (browserName !== 'chromium') return console.log('     (Chromium only: dropping through the DevTools protocol)');
      const folder = path.join(work, 'dropped');
      fs.mkdirSync(path.join(folder, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(folder, 'a.txt'), 'on the disk\n');
      fs.writeFileSync(path.join(folder, 'sub/b.txt'), 'b\n');
      fs.symlinkSync('/etc/passwd', path.join(folder, 'leak'));
      // What the page would do with a dropped folder: take its handle (before the demo takes the drop).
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
