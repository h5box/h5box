// Snapshots in the browser (docs/snapshots.md): a box of its own in the demo
// page (restoring ends processes, so not the demo's) with a git project;
// a checkpoint, a failed attempt and the rollback; the snapshot exported
// and booted from the Blob, from a file in OPFS and in a frame on another
// origin; a clone (box.clone()) that changes without touching the box it
// came from; a directory kept in memory under a mounted OPFS directory
// (local) that the export carries and a box booted from it gets back when it
// mounts the directory at the same path.
// The steps run in a page of a persistent browser context of their own, as in 75-bigfile.mjs:
// WebKit's temporary contexts have no OPFS (browser-quirks.mjs).
// Needs BusyBox and git.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export default async function ({ page, url, step, assert, has, requested }) {
  if (!(await has('/bin/busybox')) || !(await has('/usr/bin/git'))) return;
  const browserType = page.context().browser().browserType();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-profile-'));
  let persistent = null;
  const seen = requested.length;
  try {
    persistent = await browserType.launchPersistentContext(profile, { viewport: { width: 1280, height: 800 } });
    const p = persistent.pages()[0] ?? (await persistent.newPage());
    await p.goto(url);
    await p.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    await steps({ page: p, url, step, assert });
  } finally {
    await persistent?.close();
    fs.rmSync(profile, { recursive: true, force: true });
    // Loads of another page and boxes of its own: run.mjs counts worker-script downloads for the first page's.
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}

async function steps({ page, url, step, assert }) {
  const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;

  await page.evaluate(() => {
    const env = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' };
    window.snapSh = async (box, cmd) => {
      const r = await box.exec(cmd, { env, timeoutMs: 60000 });
      if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.exitCode} ${r.stderr}`);
      return r.stdout;
    };
    window.snapTree = (box) =>
      window.snapSh(box, 'cd /root/project && find . | sort && find . -type f | sort | xargs md5sum && git log --oneline | wc -l && git status --short');
  });

  await step('snapshots: a checkpoint, a failed attempt, the rollback (processes end, the tree comes back)', async () => {
    const r = await page.evaluate(async () => {
      const box = await window.boot({ rootfs: 'rootfs.h5img' });
      window.snapBox = box;
      await window.snapSh(
        box,
        'mkdir -p /root/project/src && cd /root/project && for i in 1 2 3; do echo "file $i" > src/f$i.txt; done && ' +
          'ln -s src/f1.txt link && git init -q && git add -A && git commit -qm init',
      );
      window.snapExpected = await window.snapTree(box);
      const cp = await box.snapshot();
      await window.snapSh(box, 'cd /root/project && git checkout -q -b attempt && rm -rf src && echo broken > main.txt && git add -A && git commit -qm broken');
      const broken = await window.snapTree(box);
      const sleeper = box.run('/bin/sleep', ['60']);
      const pid = await sleeper.started;
      const t = performance.now();
      const restored = await box.restoreSnapshot(cp.id);
      const ms = performance.now() - t;
      const exit = await sleeper.exited;
      window.snapCp = cp.id;
      return { cp, broken, restored, ms, pid, exit, tree: await window.snapTree(box), expected: window.snapExpected };
    });
    assert.notEqual(r.broken, r.expected);
    assert.equal(r.tree, r.expected);
    assert.ok(r.restored.killed.includes(r.pid));
    assert.deepEqual(r.exit, { code: null, signal: 9 });
    assert.ok(r.cp.inodes > 100, JSON.stringify(r.cp));
    console.log(`    checkpoint of ${r.cp.inodes} inodes ${r.cp.ms.toFixed(1)} ms; rollback ${r.ms.toFixed(0)} ms`);
  });

  await step('snapshots: exported, then booted from the Blob, from a file in OPFS, and in a frame on another origin', async () => {
    const r = await page.evaluate(async (frameUrl) => {
      const box = window.snapBox;
      const { blob, entries } = await box.exportSnapshot(window.snapCp);
      const out = { size: blob.size, entries, trees: {} };
      const fromBlob = await window.boot({ rootfs: 'rootfs.h5img', snapshot: blob });
      out.trees.blob = await window.snapTree(fromBlob);
      await fromBlob.shutdown();
      // Kept in OPFS, as an embedder would between visits: booted from the File, read as it is used.
      const dir = await navigator.storage.getDirectory().catch(() => null);
      if (dir) {
        const handle = await dir.getFileHandle('snapshot-e2e.h5img', { create: true });
        const w = await handle.createWritable();
        await w.write(blob);
        await w.close();
        const fromFile = await window.boot({ rootfs: 'rootfs.h5img', snapshot: await handle.getFile() });
        out.trees.opfs = await window.snapTree(fromFile);
        await fromFile.shutdown();
        await dir.removeEntry('snapshot-e2e.h5img');
      }
      const origin = new URL(frameUrl).origin;
      const framed = await window.boot({ frame: frameUrl, rootfs: `${origin}/rootfs.h5img`, snapshot: blob });
      out.trees.frame = await window.snapTree(framed);
      await framed.shutdown();
      return out;
    }, frameUrl);
    const expected = await page.evaluate(() => window.snapExpected);
    assert.equal(r.trees.blob, expected);
    if ('opfs' in r.trees) assert.equal(r.trees.opfs, expected);
    else console.log('     (no OPFS in this browser context: the boot from a file in OPFS is left out)');
    assert.equal(r.trees.frame, expected);
    console.log(`    snapshot ${(r.size / 1024).toFixed(0)} KiB, ${r.entries} entries`);
  });

  await step('snapshots: a clone changes on its own; the box it came from does not see it', async () => {
    const r = await page.evaluate(async () => {
      const box = window.snapBox;
      const t = performance.now();
      const clone = await box.clone();
      await window.snapSh(clone, 'true');
      const ms = performance.now() - t;
      await window.snapSh(clone, 'cd /root/project && echo clone > src/f1.txt && git commit -qam clone');
      const out = { ms, clone: await window.snapTree(clone), origin: await window.snapTree(box) };
      await clone.shutdown();
      await box.dropSnapshot(window.snapCp);
      out.left = await box.listSnapshots();
      await box.shutdown();
      return out;
    });
    const expected = await page.evaluate(() => window.snapExpected);
    assert.notEqual(r.clone, expected);
    assert.equal(r.origin, expected);
    assert.deepEqual(r.left, []);
    console.log(`    clone to a shell ${r.ms.toFixed(0)} ms`);
  });

  await step('snapshots: a directory kept in memory under a mounted directory goes out with the export and comes back when one is mounted there again', async () => {
    const r = await page.evaluate(async () => {
      const top = await navigator.storage.getDirectory().catch(() => null);
      if (!top) return null;
      await top.removeEntry('snapshot-local-e2e', { recursive: true }).catch(() => {});
      const dir = await top.getDirectoryHandle('snapshot-local-e2e', { create: true });
      const source = { type: 'directory', handle: dir, local: ['node_modules'] };
      const sums = 'cd /root/app && md5sum node_modules/dep/* node_modules/main && ls -l node_modules/main | cut -c1';
      const box = await window.boot({ rootfs: 'rootfs.h5img' });
      await box.mount('/root/app', source);
      await window.snapSh(
        box,
        'cd /root/app && echo app > app.js && mkdir -p node_modules/dep && echo box > node_modules/dep/index.js && ' +
          'head -c 300000 /dev/urandom > node_modules/dep/big.bin && ln -s dep/index.js node_modules/main',
      );
      const before = await window.snapSh(box, sums);
      const { blob } = await box.exportSnapshot(null);
      await box.shutdown();
      const next = await window.boot({ rootfs: 'rootfs.h5img', snapshot: blob });
      await next.mount('/root/app', source);
      const after = await window.snapSh(next, sums);
      await next.shutdown();
      const onDisk = [];
      for await (const name of dir.keys()) onDisk.push(name);
      await top.removeEntry('snapshot-local-e2e', { recursive: true });
      return { before, after, onDisk };
    });
    if (!r) return console.log('     (no OPFS in this browser context)');
    assert.equal(r.after, r.before);
    assert.ok(r.before.endsWith('l\n'), r.before);
    assert.deepEqual(r.onDisk, ['app.js'], 'node_modules never reached the directory');
  });
}
