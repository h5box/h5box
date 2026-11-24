// A mount whose changes need a grant (box.mount's writable: 'granted', docs/local-dir.md), in the browser: a
// directory of the page's OPFS (the asynchronous interface a directory of the user's disk takes, as in
// 76-localdir.mjs), without a frame and with one (the page then does the file operations over a port), and
// OPFS mounted by the kernel itself ({ type: 'opfs' }, without a frame). box.exec without writable changes
// nothing (EROFS), with it changes what it says; a job it leaves running writes before it ends and not after,
// and what it wrote is in OPFS as exec resolves; the agent kit's shell session (dist/agent.js) the same for
// one run. Tests/integration/mount-grants.test.ts has the rest.
//
// OPFS runs in a persistent browser context of its own, as in 75-bigfile.mjs.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** In the page: what box.exec and a shell session do on a mount needing grants at `at`, read back from OPFS. */
async function grants({ kind, name, at }) {
  const box = window.h5box;
  const top = await navigator.storage.getDirectory();
  await top.removeEntry(name, { recursive: true }).catch(() => {});
  const dir = await top.getDirectoryHandle(name, { create: true });
  const disk = async () => {
    const out = {};
    const walk = async (d, prefix) => {
      for await (const [n, h] of d.entries()) {
        if (h.kind === 'directory') {
          out[`${prefix}${n}/`] = '';
          await walk(h, `${prefix}${n}/`);
        } else out[`${prefix}${n}`] = await (await h.getFile()).text();
      }
    };
    await walk(dir, '');
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };
  const until = async (file) => {
    for (const t0 = performance.now(); !(await box.exists(file)); await new Promise((r) => setTimeout(r, 20))) {
      if (performance.now() - t0 > 30_000) throw new Error(`${file} did not appear`);
    }
  };
  const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' };
  const source = kind === 'opfs' ? { type: 'opfs', directory: name } : { type: 'directory', handle: dir };
  const out = { info: await box.mount(at, source, { writable: 'granted' }) };
  out.without = await box.exec('echo x > a.txt; mkdir d; ls -A', { cwd: at, env });
  out.withoutDisk = await disk();
  out.with = await box.exec('echo x > a.txt && mkdir d && echo y > d/b.txt && ls', { cwd: at, env, writable: [at] });
  out.withDisk = await disk();
  // A job the command leaves running: it writes before the command ends (exec resolves with it on the disk), not after.
  const p = `${name}-left`;
  const job = `(exec 3>late.txt; echo during >&3; touch /tmp/${p}-started; until [ -e /tmp/${p}-go ]; do sleep 0.02; done; { echo after >&3; } 2>/dev/null || echo refused > /tmp/${p}-refused; touch /tmp/${p}-done) &`;
  out.left = await box.exec(`${job} until [ -e /tmp/${p}-started ]; do sleep 0.02; done`, { cwd: at, env, writable: [at] });
  out.leftSettled = (await disk())['late.txt'];
  await box.writeFile(`/tmp/${p}-go`, '');
  await until(`/tmp/${p}-done`);
  out.leftRefused = await box.exists(`/tmp/${p}-refused`);
  out.leftAfter = (await disk())['late.txt'];
  // The agent kit's shell session: a grant for one run, the next has none.
  if (kind !== 'opfs') {
    const { ShellSession } = await import(new URL('dist/agent.js', location.href).href);
    const sh = await ShellSession.start(box, { cwd: at });
    try {
      out.run = (await sh.run('echo one > s.txt; cat s.txt', { writable: [at] })).output;
      out.next = (await sh.run('echo two > s.txt; cat s.txt')).output;
    } finally {
      await sh.close();
    }
    out.runDisk = (await disk())['s.txt'];
  }
  for (let i = 0; ; i++) {
    try {
      await box.unmount(at);
      break;
    } catch (err) {
      // The job's shell may be a moment from gone.
      if (err.code !== 'EBUSY' || i > 100) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  await top.removeEntry(name, { recursive: true }).catch(() => {});
  return out;
}

export default async function ({ page, step, assert, url, requested }) {
  const browserType = page.context().browser().browserType();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-profile-'));
  const seen = requested.length;
  let persistent = null;

  /** What grants() gave, checked. */
  const check = (r, what) => {
    const all = JSON.stringify(r);
    assert.equal(r.info.writable, 'granted', all);
    assert.equal((r.without.stderr.match(/Read-only file system/g) ?? []).length, 2, `${what}: ${all}`);
    assert.deepEqual(r.withoutDisk, {}, `${what}: ${all}`);
    assert.deepEqual([r.with.exitCode, r.with.stdout], [0, 'a.txt\nd\n'], `${what}: ${all}`);
    assert.deepEqual(r.withDisk, { 'a.txt': 'x\n', 'd/': '', 'd/b.txt': 'y\n' }, `${what}: ${all}`);
    assert.equal(r.left.exitCode, 0, `${what}: ${all}`);
    assert.deepEqual([r.leftSettled, r.leftRefused, r.leftAfter], ['during\n', true, 'during\n'], `${what}: ${all}`);
    if ('run' in r) {
      assert.equal(r.run, 'one\n', `${what}: ${all}`);
      assert.match(r.next, /Read-only file system[\s\S]*one\n$|^one\n[\s\S]*Read-only file system/, `${what}: ${all}`);
      assert.equal(r.runDisk, 'one\n', `${what}: ${all}`);
    }
  };

  try {
    persistent = await browserType.launchPersistentContext(profile, { viewport: { width: 1280, height: 800 } });
    const p = persistent.pages()[0] ?? (await persistent.newPage());
    await p.goto(url);
    await p.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    if (!(await p.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false)))) {
      return console.log('     (no OPFS in this browser context)');
    }
    if (!(await p.evaluate(() => window.h5box.exists('/bin/busybox')))) return console.log('     (needs BusyBox)');

    await step('mount grants: a directory of OPFS needing grants, box.exec with and without one, a job left running, a shell session', async () => {
      const t0 = performance.now();
      check(await p.evaluate(grants, { kind: 'directory', name: 'grants-dir', at: '/mnt/granted' }), 'directory');
      console.log(`     ${Math.round(performance.now() - t0)} ms`);
    });

    await step("mount grants: OPFS the kernel mounts itself ({ type: 'opfs' }), the same", async () => {
      check(await p.evaluate(grants, { kind: 'opfs', name: 'grants-opfs', at: '/mnt/granted-opfs' }), 'opfs');
    });

    await step('mount grants: a box in a frame, the page doing its file operations', async () => {
      const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
      const fp = await persistent.newPage();
      try {
        await fp.goto(`${url}?frame=${encodeURIComponent(frameUrl)}`);
        await fp.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
        const t0 = performance.now();
        check(await fp.evaluate(grants, { kind: 'directory', name: 'grants-framed', at: '/mnt/granted' }), 'frame');
        console.log(`     ${Math.round(performance.now() - t0)} ms`);
      } finally {
        await fp.close();
      }
    });
  } finally {
    await persistent?.close();
    fs.rmSync(profile, { recursive: true, force: true });
    // Loads of other pages: a later step counts worker-script downloads for the first page's.
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}
