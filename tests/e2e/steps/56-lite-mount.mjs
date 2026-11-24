// Directories a page mounts into a lite box (src/lite/dirfs.ts, docs/lite.md), in a page without shared
// memory: the page keeps the handle and does the box's file operations on it over a port, the box's worker
// in the page and on a frame's origin alike. Two kinds of handle: one the page writes itself (the
// embedder's own DirHandleLike over its own storage, in memory here, ../memory-dir.mjs: getFile() stands for a download,
// getMetadata() tells sizes without one; a subdirectory that refuses writes; a write the user must
// confirm first), and a directory of OPFS, the browser's own handle. Read, write, list, remove, rename,
// read-only (EROFS from the own handle's refusal too), unmount; what the page writes through its handle, seen
// at once after box.invalidate() and only a second later without; scripts of the mount run; a walk of the
// tree reads no file. Playwright's WebKit has no
// OPFS in a browser context that is not persistent: there the part on OPFS is left out, and the log says why.
//
// Servers of their own, as 56-lite's: the repository without COOP and COEP at 127.0.0.1, the demo's files
// at localhost without Document-Isolation-Policy on frame.html (so that the frame falls back too).

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installMemoryDir } from '../memory-dir.mjs';

/** In the page: the scenario, on a lite box booted here (`frame` null) or in a frame. */
async function scenario(frame) {
  const { boot } = await import('/dist/h5box.js');
  const box = await boot({ fallback: 'lite', ...(frame ? { frame } : {}) });
  const sh = async (command, cwd = '/home/user') => {
    const r = await box.exec(command, { cwd });
    return `${r.stdout}${r.stderr ? `[err] ${r.stderr}` : ''}${r.exitCode ? `[exit ${r.exitCode}]` : ''}`;
  };
  const code = (p) => p.then(() => 'ok', (err) => `${err.name} ${err.code}`);
  const out = { mode: box.mode, framed: !!frame };
  try {
    // ~: the embedder's own handle over its storage, on a directory the box has things in.
    await box.writeFile('/home/user/old.txt', 'memory\n');
    const home = window.memoryDir(
      { 'notes.md': '# notes\n', 'proj/app.sh': 'echo "app ran: $1"\n', 'proj/src/main.c': 'int main;\n', 'skills/s1/SKILL.md': 'skill one\n' },
      { refuse: (at) => at === 'skills' || at.startsWith('skills/'), delay: 1 },
    );
    out.info = await box.mount('/home/user', { type: 'directory', handle: home.handle });
    out.walk = await sh('ls -laR >/dev/null; find . -type f | sort; echo */*/*; stat -c %s proj/src/main.c');
    out.walkReads = home.calls.getFile ?? 0;
    out.listing = await sh('ls; cat notes.md');
    out.scripts = await sh('./proj/app.sh one; PATH=$PWD/proj:$PATH app.sh two; bash proj/app.sh three');
    // The page adds a file through its handle (an upload): seen at once after box.invalidate(); one added without it,
    // only once what the box knows is a second old (so this measures invalidate(), not the clock).
    const limit = (what, p, ms = 10_000) => {
      let timer;
      return Promise.race([p, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
    };
    home.put('up/one.txt', 'one\n');
    const ti = performance.now();
    await limit('invalidate()', box.invalidate('/home/user/up/one.txt'));
    out.invalidated = await limit('cat after invalidate()', sh('cat up/one.txt'));
    out.invalidateMs = performance.now() - ti;
    home.put('up/two.txt', 'two\n');
    const tw = performance.now();
    out.notYet = await limit('ls without invalidate()', sh('ls up'));
    out.notYetMs = performance.now() - tw;
    await limit('a second and a bit', new Promise((r) => setTimeout(r, 1100)), 5000);
    out.later = await limit('ls a second later', sh('ls up'));
    out.changes = await sh(
      'echo hi > new.txt && echo more >> new.txt && mkdir -p build/out && cp new.txt build/out/ && mv proj/src build/ && rm notes.md && ls; cat new.txt',
    );
    out.tree = home.dump();
    out.refused = await sh('echo x > skills/s1/new.md');
    out.refusedApi = await code(box.writeFile('/home/user/skills/s1/SKILL.md', 'changed'));
    out.api = {
      read: await box.readFile('/home/user/new.txt', 'utf-8'),
      entries: (await box.readDirectory('/home/user/build')).map((e) => `${e.name}:${e.type}`).sort(),
      stat: await box.stat('/home/user/build/out/new.txt').then((s) => [s.type, s.size, s.mode.toString(8)]),
    };
    await box.writeFile('/home/user/api/w.txt', 'from the page api\n');
    await box.rename('/home/user/api/w.txt', '/home/user/api/v.txt');
    await box.remove('/home/user/build', { recursive: true });
    out.afterApi = Object.keys(home.dump()).filter((k) => !k.startsWith('skills/') && !k.startsWith('proj/'));
    // /skills: read-only.
    const run = '#!/bin/skill run\necho "bash ran $0 with $1"\nexit 4\n';
    const skills = window.memoryDir({ 'a/SKILL.md': 'a skill\n', 'run.sh': 'echo skill ran\n', 'x/run': run }, { name: 'skills' });
    await box.mount('/skills', { type: 'directory', handle: skills.handle }, { readOnly: true });
    out.skills = [await sh('cat a/SKILL.md; ./run.sh', '/skills'), await sh('echo x > b.txt', '/skills'), await sh('rm run.sh; mkdir d', '/skills')];
    out.skillsApi = await code(box.writeFile('/skills/c.txt', 'x'));
    out.skillsTree = skills.dump();
    // A script of the mount whose #! names a host command: by its path, through PATH, and with bash (which reads it as a shell script).
    await box.registerCommand('skill', async (ctx) => {
      const text = await ctx.box.readFile(ctx.argv[2], 'utf-8');
      return { stdout: `${ctx.argv.join(' ')}: ${text.split('\n')[1]}\n`, exitCode: 7 };
    });
    out.hostScript = [
      await sh('./x/run a; echo "status $?"', '/skills'),
      await sh('cd /tmp && PATH=/skills/x:$PATH run b; echo "status $?"', '/skills'),
      await sh('bash x/run c; echo "status $?"', '/skills'),
    ];
    // /mnt/name: a handle whose first write waits for the user, longer than any short timeout would.
    const slow = window.memoryDir({ 'in.txt': 'slow\n' }, { confirmMs: 1500 });
    await box.mount('/mnt/slow', { type: 'directory', handle: slow.handle });
    const t0 = performance.now();
    out.slow = await sh('echo out > out.txt && cat in.txt out.txt', '/mnt/slow');
    out.slowMs = performance.now() - t0;
    // A directory of OPFS: the browser's handle (the embedding page's; the worker never has it). Playwright's WebKit
    // has none in a browser context that is not persistent (UnknownError): that part is then left out, saying why.
    let top = null;
    let opfs = null;
    try {
      top = await navigator.storage.getDirectory();
      await top.removeEntry('lite-mount-e2e', { recursive: true }).catch(() => {});
      opfs = await top.getDirectoryHandle('lite-mount-e2e', { create: true });
      const w = await (await opfs.getFileHandle('page.txt', { create: true })).createWritable();
      await w.write('written by the page\n');
      await w.close();
    } catch (err) {
      out.noOpfs = `${err.name}: ${err.message}`;
    }
    if (!out.noOpfs) await withOpfs(opfs);
    // Unmounting: what the box had there is back; the handles are let go of.
    const sleeping = box.exec('sleep 0.5', { cwd: '/mnt/slow' });
    await new Promise((r) => setTimeout(r, 100));
    out.busy = await code(box.unmount('/mnt/slow'));
    await sleeping;
    for (const at of ['/home/user', '/skills', '/mnt/slow', ...(out.noOpfs ? [] : ['/mnt/opfs', '/mnt/opfs-ro', '/mnt/opfs-d'])]) await box.unmount(at);
    out.unmounted = await sh('ls; ls /mnt; ls /skills');
    out.notMounted = await code(box.unmount('/home/user'));
    if (!out.noOpfs) await top.removeEntry('lite-mount-e2e', { recursive: true });
    return out;
  } finally {
    await box.shutdown();
  }

  /** The part on a directory of OPFS. */
  async function withOpfs(opfs) {
    out.opfsInfo = await box.mount('/mnt/opfs', { type: 'directory', handle: opfs });
    out.opfs = await sh('cat page.txt && echo box > box.txt && mkdir d && mv box.txt d/moved.txt && cp page.txt d/copy.txt && rm page.txt && ls -R', '/mnt/opfs');
    const d = await opfs.getDirectoryHandle('d');
    out.opfsBack = await (await (await d.getFileHandle('moved.txt')).getFile()).text();
    // Changed by the page behind the box's back: seen once what the box knows is a second old.
    const w2 = await (await opfs.getFileHandle('later.txt', { create: true })).createWritable();
    await w2.write('later\n');
    await w2.close();
    await new Promise((r) => setTimeout(r, 1100));
    out.opfsLater = await sh('cat later.txt', '/mnt/opfs');
    // Read-only, the same directory again.
    await box.mount('/mnt/opfs-ro', { type: 'directory', handle: opfs }, { readOnly: true });
    out.opfsRo = [await sh('cat later.txt', '/mnt/opfs-ro'), await sh('echo x > x.txt', '/mnt/opfs-ro')];
    out.opfsRoNames = [];
    for await (const [name] of opfs.entries()) out.opfsRoNames.push(name);
    out.opfsRoNames.sort();
    // By symbolic links, which the box's memory holds: what is written by a link into the mount is in the storage
    // (the page's own call, the shell's redirection), cp writes over a file that is there, and the read-only mount
    // of the same directory stays read-only by a link to it.
    await box.symlink('/mnt/opfs', '/tmp/to-opfs');
    await box.symlink('/mnt/opfs-ro', '/tmp/to-ro');
    await box.writeFile('/tmp/to-opfs/linked.txt', 'by a link\n');
    out.linked = await sh('echo shell >> /tmp/to-opfs/linked.txt && cp /tmp/to-opfs/linked.txt /tmp/to-opfs/later.txt && cat /mnt/opfs/later.txt && ls /mnt/opfs; echo x > /tmp/to-ro/refused.txt');
    out.linkedBack = await (await (await opfs.getFileHandle('later.txt')).getFile()).text();
    out.linkedApi = await code(box.writeFile('/tmp/to-ro/refused.txt', 'x'));
    out.linkedNames = [];
    for await (const [name] of opfs.entries()) out.linkedNames.push(name);
    out.linkedNames.sort();
    // A directory in it too, by a handle got apart (as picking it gives): a file is one file whichever of the three
    // mounts reaches it. cp refuses it, mv and box.rename() leave it, from the read-only mount as well.
    const again = await (await navigator.storage.getDirectory()).getDirectoryHandle('lite-mount-e2e');
    await box.mount('/mnt/opfs-d', { type: 'directory', handle: await again.getDirectoryHandle('d') });
    out.overlap = await sh('cp /mnt/opfs/d/moved.txt /mnt/opfs-d/moved.txt; mv /mnt/opfs-d/copy.txt /mnt/opfs/d/copy.txt && mv /mnt/opfs-ro/later.txt /mnt/opfs/later.txt && cat /mnt/opfs-d/moved.txt', '/tmp');
    out.overlapApi = await code(box.rename('/mnt/opfs/d/moved.txt', '/mnt/opfs-d/moved.txt'));
    // What one of them makes or removes, the others have at once (their listings are not a second old): a file
    // just made is moved onto itself and left.
    out.overlapNew = await sh('echo fresh > /mnt/opfs/d/fresh.txt && mv /mnt/opfs/d/fresh.txt /mnt/opfs-d/fresh.txt && cat /mnt/opfs-ro/d/fresh.txt && rm /mnt/opfs-d/fresh.txt && ls /mnt/opfs/d', '/tmp');
    out.overlapFiles = {};
    for (const [prefix, d] of [['', opfs], ['d/', await opfs.getDirectoryHandle('d')]]) {
      for await (const [name, h] of d.entries()) out.overlapFiles[`${prefix}${name}`] = h.kind === 'file' ? await (await h.getFile()).text() : '/';
    }
  }
}

/** In the page: a tree of 10,000 files (100 directories of 100) on the embedder's own handle; how long a walk takes. */
async function bigTree(frame) {
  const { boot } = await import('/dist/h5box.js');
  const box = await boot({ fallback: 'lite', ...(frame ? { frame } : {}) });
  try {
    const files = {};
    for (let d = 0; d < 100; d++) for (let f = 0; f < 100; f++) files[`d${d}/f${f}.md`] = `skill ${d}.${f}${d === 42 && f === 7 ? ' needle' : ''}\n`;
    const tree = window.memoryDir(files);
    const timed = async (what) => {
      const t0 = performance.now();
      const r = await box.exec(what, { cwd: '/skills' });
      return { out: r.stdout + r.stderr, ms: Math.round(performance.now() - t0), reads: tree.calls.getFile ?? 0, listed: tree.calls.entries };
    };
    const t0 = performance.now();
    await box.mount('/skills', { type: 'directory', handle: tree.handle }, { readOnly: true });
    const mountMs = Math.round(performance.now() - t0);
    const find = await timed('find . -type f | wc -l');
    const ls = await timed('ls -laR | wc -l');
    const glob = await timed('echo */f99.md | wc -w');
    const grep = await timed('grep -rl needle .');
    return { mountMs, find, ls, glob, grep };
  } finally {
    await box.shutdown();
  }
}

export default async function ({ page, step, assert, root }) {
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);
  const listen = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return server.address().port;
  };
  const servers = [createServer(root, { isolated: false }), createServer(path.join(root, 'demo'), { documentIsolation: false })];
  const [plain, frames] = await Promise.all(servers.map(listen));
  const context = await page.context().browser().newContext();
  const errors = [];
  const p = await context.newPage();
  p.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  p.on('pageerror', (err) => errors.push(String(err)));
  await p.addInitScript(installMemoryDir);

  const check = (r, framed) => {
    assert.equal(r.mode, 'lite');
    assert.equal(r.framed, framed);
    assert.deepEqual(r.info, { path: '/home/user', fstype: 'localdir', writable: 'always', files: 1, directories: 2, bytes: 8 });
    assert.equal(r.listing, 'notes.md\nproj\nskills\n# notes\n');
    assert.equal(r.walk, './notes.md\n./proj/app.sh\n./proj/src/main.c\n./skills/s1/SKILL.md\nproj/src/main.c skills/s1/SKILL.md\n10\n');
    assert.equal(r.walkReads, 0);
    assert.equal(r.scripts, 'app ran: one\napp ran: two\napp ran: three\n');
    console.log(`  invalidate() and cat of the file the page wrote: ${r.invalidateMs.toFixed(1)} ms; ls without it, ${r.notYetMs.toFixed(1)} ms later: ${JSON.stringify(r.notYet)}`);
    assert.equal(r.invalidated, 'one\n');
    assert.equal(r.notYet, 'one.txt\n');
    assert.equal(r.later, 'one.txt\ntwo.txt\n');
    assert.ok(r.notYetMs < 1000, `${r.notYetMs} ms`);
    assert.equal(r.changes, 'build\nnew.txt\nproj\nskills\nup\nhi\nmore\n');
    assert.deepEqual(r.tree, {
      'build/': '',
      'build/out/': '',
      'build/out/new.txt': 'hi\nmore\n',
      'build/src/': '',
      'build/src/main.c': 'int main;\n',
      'new.txt': 'hi\nmore\n',
      'proj/': '',
      'proj/app.sh': 'echo "app ran: $1"\n',
      'skills/': '',
      'skills/s1/': '',
      'skills/s1/SKILL.md': 'skill one\n',
      'up/': '',
      'up/one.txt': 'one\n',
      'up/two.txt': 'two\n',
    });
    // What the handle refused (NoModificationAllowedError, from a handle of the embedder's own): EROFS, for the shell and the page.
    assert.equal(r.refused, '[err] bash: skills/s1/new.md: Read-only file system\n[exit 1]');
    assert.equal(r.refusedApi, 'H5BoxError EROFS');
    assert.deepEqual(r.api, { read: 'hi\nmore\n', entries: ['out:directory', 'src:directory'], stat: ['file', 8, '755'] });
    assert.deepEqual(r.afterApi, ['api/', 'api/v.txt', 'new.txt', 'up/', 'up/one.txt', 'up/two.txt']);
    assert.equal(r.skills[0], 'a skill\nskill ran\n');
    assert.equal(r.skills[1], '[err] bash: b.txt: Read-only file system\n[exit 1]');
    assert.match(r.skills[2], /^\[err\] rm: cannot remove 'run\.sh': .*EROFS[\s\S]*mkdir: cannot create directory 'd': .*EROFS/);
    assert.equal(r.skillsApi, 'H5BoxError EROFS');
    assert.deepEqual(r.skillsTree, { 'a/': '', 'a/SKILL.md': 'a skill\n', 'run.sh': 'echo skill ran\n', 'x/': '', 'x/run': '#!/bin/skill run\necho "bash ran $0 with $1"\nexit 4\n' });
    // The host command gets the script's absolute path; bash runs the file itself.
    assert.deepEqual(r.hostScript, [
      'skill run /skills/x/run a: echo "bash ran $0 with $1"\nstatus 7\n',
      'skill run /skills/x/run b: echo "bash ran $0 with $1"\nstatus 7\n',
      'bash ran x/run with c\nstatus 4\n',
    ]);
    assert.equal(r.slow, 'slow\nout\n');
    assert.ok(r.slowMs >= 1500, `${r.slowMs} ms`);
    if (r.noOpfs) {
      console.log(`  (no OPFS in this browser context, ${r.noOpfs}: its part left out)`);
    } else {
      assert.deepEqual(r.opfsInfo, { path: '/mnt/opfs', fstype: 'localdir', writable: 'always', files: 1, directories: 0, bytes: 20 });
      assert.equal(r.opfs, 'written by the page\n.:\nd\n\n./d:\ncopy.txt\nmoved.txt\n');
      assert.equal(r.opfsBack, 'box\n');
      assert.equal(r.opfsLater, 'later\n');
      assert.equal(r.opfsRo[0], 'later\n');
      assert.equal(r.opfsRo[1], '[err] bash: x.txt: Read-only file system\n[exit 1]');
      assert.deepEqual(r.opfsRoNames, ['d', 'later.txt']);
      assert.equal(r.linked, 'by a link\nshell\nd\nlater.txt\nlinked.txt\n[err] bash: /tmp/to-ro/refused.txt: Read-only file system\n[exit 1]');
      assert.deepEqual([r.linkedBack, r.linkedApi, r.linkedNames], ['by a link\nshell\n', 'H5BoxError EROFS', ['d', 'later.txt', 'linked.txt']]);
      assert.match(r.overlap, /^box\n\[err\] cp: .*are the same file\n$/);
      assert.equal(r.overlapApi, 'ok');
      assert.equal(r.overlapNew, 'fresh\ncopy.txt\nmoved.txt\n');
      assert.deepEqual(r.overlapFiles, { d: '/', 'd/copy.txt': 'written by the page\n', 'd/moved.txt': 'box\n', 'later.txt': 'by a link\nshell\n', 'linked.txt': 'by a link\nshell\n' });
    }
    assert.equal(r.busy, 'H5BoxError EBUSY');
    assert.equal(r.unmounted, r.noOpfs ? 'old.txt\nslow\n' : 'old.txt\nopfs\nopfs-d\nopfs-ro\nslow\n');
    assert.equal(r.notMounted, 'H5BoxError EINVAL');
  };

  try {
    await p.goto(`http://127.0.0.1:${plain}/lite-mount-embedder`);

    await step('lite box: mounts the page\'s directories (its own handle and OPFS), the worker in the page', async () => {
      const t0 = performance.now();
      const r = await p.evaluate(scenario, null);
      console.log(`  page's worker: the whole round in ${Math.round(performance.now() - t0)} ms (a write the user confirms after 1.5 s: ${Math.round(r.slowMs)} ms)`);
      check(r, false);
    });

    await step('lite box: mounts the page\'s directories in a frame without shared memory, the page serving the handles', async () => {
      const t0 = performance.now();
      const r = await p.evaluate(scenario, `http://localhost:${frames}/dist/frame.html`);
      console.log(`  frame's worker: the whole round in ${Math.round(performance.now() - t0)} ms`);
      check(r, true);
    });

    await step('lite box: a mount of 10,000 files: walking it lists each directory once and reads none', async () => {
      for (const frame of [null, `http://localhost:${frames}/dist/frame.html`]) {
        const r = await p.evaluate(bigTree, frame);
        console.log(
          `  ${frame ? 'frame' : 'page'}: mount ${r.mountMs} ms; find ${r.find.ms} ms, ls -laR ${r.ls.ms} ms, a glob ${r.glob.ms} ms (no file read); grep -rl ${r.grep.ms} ms (10,000 read)`,
        );
        assert.deepEqual([r.find.out, r.find.reads, r.ls.reads, r.glob.out, r.glob.reads], ['10000\n', 0, 0, '100\n', 0]);
        // Within a second of mounting, each directory once (the top's at the mount); grep runs longer, and lists them again as they age.
        if (r.find.ms + r.ls.ms + r.glob.ms < 900) assert.deepEqual([r.find.listed, r.glob.listed], [101, 101]);
        assert.deepEqual([r.grep.out, r.grep.reads], ['d42/f7.md\n', 10000]);
      }
    });

    await step('lite box: mounting, nothing unexpected in the console', async () => {
      // The embedding document is a 404 on purpose.
      assert.deepEqual(errors.filter((e) => !/status of 404/.test(e)), []);
    });
  } finally {
    await context.close();
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  }
}
