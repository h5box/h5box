// Directories a page mounts into a lite box (src/lite/dirfs.ts, docs/lite.md), in a page without shared
// memory: the page keeps the handle and does the box's file operations on it over a port, the box's worker
// in the page and on a frame's origin alike. Two kinds of handle: one the page writes itself (the
// embedder's own DirHandleLike over its own storage, in memory here: getFile() stands for a download,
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

/** In the page: a directory handle of the embedder's own, over a tree in memory (see the file's top). */
function installMemoryDir() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const dom = (name, message = name) => new DOMException(message, name);
  window.memoryDir = (files, opts = {}) => {
    const calls = {};
    const count = (name) => (calls[name] = (calls[name] ?? 0) + 1);
    const root = { dir: new Map() };
    let confirmed = !opts.confirmMs;
    const put = (p, data) => {
      const names = p.split('/');
      let d = root;
      for (const n of names.slice(0, -1)) {
        if (!d.dir.has(n)) d.dir.set(n, { dir: new Map() });
        d = d.dir.get(n);
      }
      if (p.endsWith('/')) return;
      d.dir.set(names[names.length - 1], { data: new TextEncoder().encode(data), mtime: Date.now() });
    };
    for (const [p, data] of Object.entries(files)) put(p, data);
    const check = (name) => {
      if (name === '' || name === '.' || name === '..' || /[/\\]/.test(name)) throw new TypeError(`Name is not allowed: ${name}`);
    };
    /** A change at `at` (its path from the top): what this storage says first. */
    const changing = async (at) => {
      await sleep(opts.delay ?? 0);
      if (opts.refuse?.(at)) throw dom('NoModificationAllowedError', `${at} is read-only (test)`);
      // The page asks the user before the first write: that may take a while.
      if (!confirmed) {
        await sleep(opts.confirmMs);
        confirmed = true;
      }
    };
    class FileHandle {
      kind = 'file';
      constructor(parent, name, at) {
        this.parent = parent;
        this.name = name;
        this.at = at;
      }
      node() {
        const n = this.parent.dir.get(this.name);
        if (!n || n.dir) throw dom('NotFoundError');
        return n;
      }
      async getFile() {
        count('getFile');
        await sleep(opts.delay ?? 0);
        const n = this.node();
        return new File([n.data], this.name, { lastModified: n.mtime });
      }
      async getMetadata() {
        count('getMetadata');
        const n = this.node();
        return { size: n.data.byteLength, lastModified: n.mtime };
      }
      async createWritable({ keepExistingData = false } = {}) {
        count(keepExistingData ? 'createWritable(keep)' : 'createWritable');
        await changing(this.at);
        let buf = keepExistingData ? this.node().data.slice() : new Uint8Array(0);
        this.node();
        return {
          write: async ({ position, data }) => {
            const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            const end = position + bytes.byteLength;
            if (end > buf.byteLength) {
              const grown = new Uint8Array(end);
              grown.set(buf);
              buf = grown;
            }
            buf.set(bytes, position);
          },
          truncate: async (size) => {
            const cut = new Uint8Array(size);
            cut.set(buf.subarray(0, size));
            buf = cut;
          },
          close: async () => {
            const n = this.node();
            n.data = buf;
            n.mtime = Date.now();
          },
          abort: async () => {},
        };
      }
      async move(dir, name) {
        count('move');
        await changing(this.at);
        check(name);
        const n = this.node();
        this.parent.dir.delete(this.name);
        dir.node.dir.set(name, n);
      }
    }
    class DirHandle {
      kind = 'directory';
      constructor(node, name, at) {
        this.node = node;
        this.name = name;
        this.at = at;
      }
      async getDirectoryHandle(name, { create = false } = {}) {
        check(name);
        await sleep(opts.delay ?? 0);
        const at = this.at ? `${this.at}/${name}` : name;
        let n = this.node.dir.get(name);
        if (n && !n.dir) throw dom('TypeMismatchError');
        if (!n) {
          if (!create) throw dom('NotFoundError');
          await changing(at);
          this.node.dir.set(name, (n = { dir: new Map() }));
        }
        return new DirHandle(n, name, at);
      }
      async getFileHandle(name, { create = false } = {}) {
        check(name);
        await sleep(opts.delay ?? 0);
        const at = this.at ? `${this.at}/${name}` : name;
        const n = this.node.dir.get(name);
        if (n?.dir) throw dom('TypeMismatchError');
        if (!n) {
          if (!create) throw dom('NotFoundError');
          await changing(at);
          this.node.dir.set(name, { data: new Uint8Array(0), mtime: Date.now() });
        }
        return new FileHandle(this.node, name, at);
      }
      async removeEntry(name, { recursive = false } = {}) {
        count('removeEntry');
        await changing(this.at ? `${this.at}/${name}` : name);
        const n = this.node.dir.get(name);
        if (!n) throw dom('NotFoundError');
        if (n.dir && n.dir.size > 0 && !recursive) throw dom('InvalidModificationError');
        this.node.dir.delete(name);
      }
      async *entries() {
        count('entries');
        await sleep(opts.delay ?? 0);
        for (const [name, n] of [...this.node.dir]) {
          const at = this.at ? `${this.at}/${name}` : name;
          yield [name, n.dir ? new DirHandle(n, name, at) : new FileHandle(this.node, name, at)];
        }
      }
    }
    const handle = new DirHandle(root, opts.name ?? 'memory', '');
    /** What the tree holds: "path" → its text (directories end in "/"). */
    const dump = () => {
      const out = {};
      const walk = (d, at) => {
        for (const [name, n] of [...d.dir].sort(([a], [b]) => (a < b ? -1 : 1))) {
          if (n.dir) {
            out[`${at}${name}/`] = '';
            walk(n, `${at}${name}/`);
          } else out[`${at}${name}`] = new TextDecoder().decode(n.data);
        }
      };
      walk(root, '');
      return out;
    };
    return { handle, calls, dump, put };
  };
}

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
    const skills = window.memoryDir({ 'a/SKILL.md': 'a skill\n', 'run.sh': 'echo skill ran\n' }, { name: 'skills' });
    await box.mount('/skills', { type: 'directory', handle: skills.handle }, { readOnly: true });
    out.skills = [await sh('cat a/SKILL.md; ./run.sh', '/skills'), await sh('echo x > b.txt', '/skills'), await sh('rm run.sh; mkdir d', '/skills')];
    out.skillsApi = await code(box.writeFile('/skills/c.txt', 'x'));
    out.skillsTree = skills.dump();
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
    for (const at of ['/home/user', '/skills', '/mnt/slow', ...(out.noOpfs ? [] : ['/mnt/opfs', '/mnt/opfs-ro'])]) await box.unmount(at);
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
    assert.deepEqual(r.info, { path: '/home/user', fstype: 'localdir', files: 1, directories: 2, bytes: 8 });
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
    assert.deepEqual(r.skillsTree, { 'a/': '', 'a/SKILL.md': 'a skill\n', 'run.sh': 'echo skill ran\n' });
    assert.equal(r.slow, 'slow\nout\n');
    assert.ok(r.slowMs >= 1500, `${r.slowMs} ms`);
    if (r.noOpfs) {
      console.log(`  (no OPFS in this browser context, ${r.noOpfs}: its part left out)`);
    } else {
      assert.deepEqual(r.opfsInfo, { path: '/mnt/opfs', fstype: 'localdir', files: 1, directories: 0, bytes: 20 });
      assert.equal(r.opfs, 'written by the page\n.:\nd\n\n./d:\ncopy.txt\nmoved.txt\n');
      assert.equal(r.opfsBack, 'box\n');
      assert.equal(r.opfsLater, 'later\n');
      assert.equal(r.opfsRo[0], 'later\n');
      assert.equal(r.opfsRo[1], '[err] bash: x.txt: Read-only file system\n[exit 1]');
      assert.deepEqual(r.opfsRoNames, ['d', 'later.txt']);
    }
    assert.equal(r.busy, 'H5BoxError EBUSY');
    assert.equal(r.unmounted, r.noOpfs ? 'old.txt\nslow\n' : 'old.txt\nopfs\nopfs-ro\nslow\n');
    assert.equal(r.notMounted, 'H5BoxError EINVAL');
  };

  try {
    await p.goto(`http://127.0.0.1:${plain}/lite-mount-embedder`);

    await step('lite box: mounts the page\'s directories (its own handle and OPFS), the worker in the page', async () => {
      const t0 = Date.now();
      const r = await p.evaluate(scenario, null);
      console.log(`  page's worker: the whole round in ${Date.now() - t0} ms (a write the user confirms after 1.5 s: ${Math.round(r.slowMs)} ms)`);
      check(r, false);
    });

    await step('lite box: mounts the page\'s directories in a frame without shared memory, the page serving the handles', async () => {
      const t0 = Date.now();
      const r = await p.evaluate(scenario, `http://localhost:${frames}/dist/frame.html`);
      console.log(`  frame's worker: the whole round in ${Date.now() - t0} ms`);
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
