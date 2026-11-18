// A directory of the user's disk mounted in a box (docs/local-dir.md), under
// Node: a FileSystemDirectoryHandle over a host directory that behaves as
// Chromium's does (dir-handle.ts) stands in for what the page picks, so the
// box's programs run against what the browser would give them. The shell
// cases are shared with the browser (localdir-cases.ts); what changes on the
// disk outside the box, a disk that folds case, a permission taken back and
// npm with node_modules kept in memory are here. Prints how long things take.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';

import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, installTree, mount, mountImage, run, unmount, type H5Box, type Kernel } from '../../src/node/index.ts';
import { injectRestarts } from '../../src/kernel/fs/extfs.ts';
import { fakeDirHandle, installFakeObserver } from './dir-handle.ts';
import { LOCALDIR_CASES } from './localdir-cases.ts';
import { APPS_DIR, bootRootfs, hasApp, hasNode, rootfsImage, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'dumb' };
const NO_BUSYBOX = !hasApp('busybox') && 'needs BusyBox (demo/apps)';
const root = join(import.meta.dirname, '..', '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** git's dates, so that the same work makes the same objects. */
const GIT_DATES = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

/**
 * The changes a run made to the disk (dir-handle.ts's log), sorted, with the names of temporary files made the same,
 * and without git rewriting its index: whether it does once more depends on time (its racy-index check), measured
 * to vary between runs alike.
 */
function changes(log: string[], dir: string): string[] {
  return log
    .map((l) => l.split(dir).join('').replace(/tmp_obj_\w+/g, 'tmp_obj_X').replace(/\/t[A-Za-z0-9]{6}\b/g, '/tX'))
    .filter((l) => !/\/\.git\/index(\.lock)?$/.test(l))
    .sort();
}

describe('a directory of the user\'s disk, mounted (Node)', { skip: NO_BUSYBOX }, () => {
  let t: TestKernel;
  const temps: string[] = [];
  const temp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'h5box-localdir-'));
    temps.push(d);
    return d;
  };
  /** Unmounts once nothing uses the mount: git leaves a process of its own behind for a moment (auto maintenance). */
  const release = async (at: string): Promise<void> => {
    for (let i = 0; ; i++) {
      try {
        return await unmount(t.kernel, at);
      } catch (err) {
        if ((err as { errno?: number }).errno !== 16 || i >= 100) throw err;
        await sleep(50);
      }
    }
  };
  const sh = async (script: string, env: Record<string, string> = {}, cwd = '/root') => {
    const t0 = performance.now();
    const r = await run(t.kernel, { path: '/bin/sh', argv: ['sh', '-c', script], env: { ...ENV, ...env }, cwd, timeoutMs: 600000 });
    return { ...r, ms: Math.round(performance.now() - t0) };
  };
  /** Runs `script`, which must succeed; resolves with its output. */
  const ok = async (script: string, env: Record<string, string> = {}): Promise<string> => {
    const r = await sh(script, env);
    assert.equal(r.code, 0, `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    return r.stdout;
  };

  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
  });
  after(() => {
    t.stop();
    for (const d of temps) rmSync(d, { recursive: true, force: true });
  });

  describe('the shared cases', () => {
    let dir: string;
    before(async () => {
      dir = temp();
      await mount(t.kernel, '/mnt/proj', { type: 'directory', handle: fakeDirHandle(dir) });
    });
    after(() => release('/mnt/proj'));

    for (const c of LOCALDIR_CASES) {
      it(c.name, { skip: c.needs && !hasApp(c.needs) && `needs ${c.needs}` }, async () => {
        const r = await sh(c.script, { P: '/mnt/proj' });
        assert.equal(r.stdout, c.expected, `exit ${r.code}\n--- stderr\n${r.stderr}`);
        assert.equal(r.code, 0, r.stderr);
        console.log(`  ${c.name}: ${r.ms} ms`);
        // No swap files or trash left behind on the disk.
        assert.deepEqual(readdirSync(dir).filter((n) => /crswap|h5box/.test(n)), []);
      });
    }
  });

  it('shows what the user changes on the disk: after a second, or at once where the browser tells', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a.txt'), 'one\n');
    await mount(t.kernel, '/mnt/plain', { type: 'directory', handle: fakeDirHandle(dir) });
    const { uninstall } = installFakeObserver();
    try {
      await mount(t.kernel, '/mnt/told', { type: 'directory', handle: fakeDirHandle(dir) });
    } finally {
      uninstall();
    }
    assert.equal(await ok('cat /mnt/plain/a.txt /mnt/told/a.txt; ls /mnt/plain'), 'one\none\na.txt\n');
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    writeFileSync(join(dir, 'b.txt'), 'new\n');
    await sleep(100);
    // Told: at once. Not told: what the box had stands for a second, but a file opened is read as it is now.
    assert.equal(await ok('ls /mnt/told; cat /mnt/told/a.txt'), 'a.txt\nb.txt\ntwo\n');
    assert.equal(await ok('ls /mnt/plain; cat /mnt/plain/a.txt'), 'a.txt\ntwo\n');
    await sleep(1000);
    assert.equal(await ok('ls /mnt/plain'), 'a.txt\nb.txt\n');
    await release('/mnt/plain');
    await release('/mnt/told');
  });

  it('git sees what the user edited, and the user sees what git wrote', { skip: !hasApp('git') && 'needs git' }, async () => {
    const dir = temp();
    await mount(t.kernel, '/mnt/repo', { type: 'directory', handle: fakeDirHandle(dir) });
    const git = (s: string) => ok(`cd /mnt/repo && ${s}`, { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' });
    await git("git init -q && git config user.email t@h5box.test && git config user.name t && printf 'v1\\n' > f.txt && git add f.txt && git commit -qm v1");
    writeFileSync(join(dir, 'f.txt'), 'v2 from the editor\n');
    await sleep(1100);
    assert.equal(await git('git status --short && git diff | tail -1'), ' M f.txt\n+v2 from the editor\n');
    await git('git commit -qam v2');
    // The repository on the disk is one git outside the box takes.
    const host = (args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(host(['log', '--format=%s']), 'v2\nv1\n');
    assert.equal(host(['fsck', '--no-progress']), '');
    await release('/mnt/repo');
  });

  it('folds case where the disk does (Windows, macOS), and git finds so', { skip: !hasApp('git') && 'needs git' }, async () => {
    const dir = temp();
    writeFileSync(join(dir, 'README.md'), 'read me\n');
    await mount(t.kernel, '/mnt/ci', { type: 'directory', handle: fakeDirHandle(dir, { foldCase: true }) });
    assert.equal(
      await ok('cd /mnt/ci && cat readme.md && mv README.md Readme.md && ls && git init -q && git config core.ignorecase'),
      'read me\nReadme.md\ntrue\n',
    );
    assert.deepEqual(readdirSync(dir).sort(), ['.git', 'Readme.md']);
    await release('/mnt/ci');
  });

  it('answers EACCES once the user takes the permission back, without hanging', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    let state = 'granted';
    await mount(t.kernel, '/mnt/perm', { type: 'directory', handle: fakeDirHandle(dir, { permission: () => state }) });
    assert.equal(await ok('cat /mnt/perm/a.txt'), 'a\n');
    state = 'denied';
    await sleep(1100);
    const r = await sh('cat /mnt/perm/a.txt; echo x > /mnt/perm/b.txt; ls /mnt/perm; echo done');
    assert.match(r.stderr, /Permission denied/);
    assert.match(r.stdout, /done\n$/);
    assert.ok(r.ms < 5000, `${r.ms} ms`);
    state = 'granted';
    await release('/mnt/perm');
  });

  // npm ci of a real project (the `vite-react-ts` fixture's lockfile: create-vite's react-ts template) from a cache
  // npm on this machine fills: once with node_modules in the box's memory, once on the disk.
  const cacheDir = join(root, 'node_modules/.cache/h5box-localdir-npm');
  const npmMissing = !hasNode()
    ? 'needs demo/apps/node.jsexe'
    : !existsSync(join(APPS_DIR, 'npm.tar.gz'))
      ? 'needs demo/apps/npm.tar.gz'
      : process.env.H5BOX_SKIP_NPM && 'H5BOX_SKIP_NPM';
  it('npm ci with node_modules in memory, and on the disk', { skip: npmMissing, timeout: 1800000 }, async () => {
    const fixture = join(root, 'tests/fixtures/vite-react-ts');
    if (!existsSync(join(cacheDir, '_cacache'))) {
      // What the box would download, fetched here once (needs the npm registry).
      const work = temp();
      for (const f of ['package.json', 'package-lock.json']) cpSync(join(fixture, f), join(work, f));
      execFileSync('npm', ['ci', '--cache', cacheDir, '--cpu=wasm32', '--os=linux', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: work, stdio: 'ignore' });
    }
    installTree(t.kernel, join(cacheDir, '_cacache'), '/root/.npm/_cacache');
    const timings: string[] = [];
    for (const local of [true, false]) {
      const dir = temp();
      for (const f of ['package.json', 'package-lock.json']) cpSync(join(fixture, f), join(dir, f));
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src/main.js'), 'console.log(1)\n');
      await mount(t.kernel, '/mnt/app', { type: 'directory', handle: fakeDirHandle(dir), local: local ? ['node_modules'] : [] });
      // node_modules/.bin's links are the overlay's when node_modules is on the disk (in the box's memory only).
      const r = await sh('cd /mnt/app && npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null && ls node_modules | wc -l && find node_modules -type f | wc -l && test -L node_modules/.bin/vite');
      assert.equal(r.code, 0, r.stderr);
      const [packages, files] = r.stdout.trim().split('\n').map(Number);
      assert.ok(packages > 30 && files > 1000, r.stdout);
      // Kept in memory: the disk has none of it, and the lockfile as it was.
      assert.equal(existsSync(join(dir, 'node_modules')), !local);
      assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), readFileSync(join(fixture, 'package-lock.json'), 'utf8'));
      const g = await sh('cd /mnt/app && grep -rl "export" node_modules/vite/dist | wc -l');
      // What node_modules holds, in the box's memory when it is kept there.
      const du = (await sh('du -sk /mnt/app/node_modules')).stdout.split('\t')[0];
      timings.push(`npm ci (${packages} entries, ${files} files, ${Math.round(Number(du) / 1024)} MiB) with node_modules ${local ? 'in memory' : 'on the disk'}: ${r.ms} ms; grep -rl over vite/dist: ${g.ms} ms`);
      await release('/mnt/app');
    }
    for (const line of timings) console.log(`  ${line}`);
  });
  it('runs the shared cases restarting every call at every check, with the same results and changes', async () => {
    let restarts = 0;
    for (const c of LOCALDIR_CASES) {
      if (c.needs && !hasApp(c.needs)) continue;
      const results = [];
      for (const inject of [false, true]) {
        const dir = temp();
        const log: string[] = [];
        await mount(t.kernel, '/mnt/inj', { type: 'directory', handle: fakeDirHandle(dir, { log }) });
        const before = injectRestarts.count;
        injectRestarts.on = inject;
        let r;
        try {
          r = await sh(c.script, { P: '/mnt/inj', ...GIT_DATES });
        } finally {
          injectRestarts.on = false;
        }
        restarts += injectRestarts.count - before;
        await release('/mnt/inj');
        results.push({ out: r.stdout, code: r.code, changes: changes(log, dir) });
      }
      assert.equal(results[1].out, c.expected, c.name);
      assert.deepEqual(results[1], results[0], c.name);
    }
    console.log(`  shared cases: ${restarts} restarts made, same output and the same changes to the disk`);
  });

  // Lookups that must ask the disk throw a Restart and the call runs again from the start: safe only if no
  // call has changed anything before it throws. With injectRestarts, every check of every call throws once
  // first; the same work then must leave the same disk, print the same, and make the same changes to the
  // disk (no file made twice, nothing appended twice, no signal sent twice).
  it('restarts each call at every check it makes, and nothing happens twice', { timeout: 1800000 }, async () => {
    const npm = hasNode() && (await sh('test -d /root/.npm/_cacache')).code === 0;
    const script = [
      'set -e',
      'cd "$P"',
      'mkdir -p a/b/c && echo one > a/b/c/f && echo two >> a/b/c/f && echo three >> a/b/c/f',
      'mv a/b/c/f a/g && cat a/g && cd a/b && pwd && cd ../..',
      // Across directories, and O_CREAT|O_EXCL (noclobber) that must fail the second time.
      'mkdir -p x/y && cp a/g x/g && mv x/g x/y/g2 && cat x/y/g2 | wc -l',
      'set -C; echo once > excl; { echo twice > excl; } 2>/dev/null || echo exists >> errors.log; set +C; cat excl',
      // execve of a script on the mount, which signals its parent once.
      "printf '#!/bin/sh\\necho ran >> \"$P/ran.log\"\\nkill -USR1 $PPID\\n' > a/run.sh",
      'trap \'echo signalled >> "$P/sig.log"\' USR1',
      './a/run.sh',
      'ln a/g hard 2>/dev/null || echo no-hardlink >> errors.log',
      'ln -s a/g link && readlink link >> errors.log && rm link',
      'for i in 1 2 3 4 5; do echo $i >> nums; done',
      // readdir in pieces (several getdents for one listing).
      'mkdir many && i=0; while [ $i -lt 300 ]; do : > many/f$i; i=$((i+1)); done; ls many | wc -l; ls -R a',
      'rm -rf a/b many',
      ...(hasApp('git')
        ? [
            'git init -q repo && cd repo && git config user.email t@h5box.test && git config user.name t',
            'echo hello > a.txt && mkdir d && echo x > d/x.txt && git add -A && git commit -qm one',
            'git mv a.txt b.txt && git commit -qm two',
            'git checkout -q -b side && echo side >> b.txt && rm d/x.txt && git commit -qam side && git checkout -q -',
            'git log --format=%s --all | sort && git rev-parse HEAD side && git status --short && cd ..',
          ]
        : []),
      ...(npm ? ['cd app && npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null && find node_modules -type f | wc -l && cd ..'] : []),
      'cat ran.log sig.log errors.log nums',
    ].join('\n');
    const env = GIT_DATES;
    /** What the disk holds, but for git's own files (its index has the times and inode numbers of the files). */
    const tree = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        const rel = join(e.parentPath, e.name).slice(dir.length + 1);
        if (/(^|\/)\.git(\/|$)/.test(rel)) continue;
        out[rel] = e.isFile() ? createHash('sha256').update(readFileSync(join(dir, rel))).digest('hex').slice(0, 12) : 'dir';
      }
      return out;
    };
    const WRITES = ['getFileHandle(create)', 'getDirectoryHandle(create)', 'createWritable', 'createWritable(keep)', 'move', 'removeEntry'];
    const work = async (inject: boolean) => {
      const dir = temp();
      if (npm) {
        mkdirSync(join(dir, 'app'));
        for (const f of ['package.json', 'package-lock.json']) cpSync(join(root, 'tests/fixtures/vite-react-ts', f), join(dir, 'app', f));
      }
      const log: string[] = [];
      await mount(t.kernel, '/mnt/inj', { type: 'directory', handle: fakeDirHandle(dir, { log }), local: ['**/node_modules'] });
      const before = injectRestarts.count;
      injectRestarts.on = inject;
      let r;
      try {
        r = await sh(script, { P: '/mnt/inj', ...env });
      } finally {
        injectRestarts.on = false;
      }
      await release('/mnt/inj');
      const done = changes(log, dir);
      return { ...r, restarts: injectRestarts.count - before, changes: done, writes: WRITES.map((k) => `${k} ${done.filter((l) => l.startsWith(`${k} `)).length}`), tree: tree(dir) };
    };
    const plain = await work(false);
    assert.equal(plain.code, 0, plain.stderr);
    const injected = await work(true);
    assert.equal(injected.code, 0, injected.stderr);
    assert.equal(injected.stdout, plain.stdout);
    assert.equal(injected.stderr, plain.stderr);
    assert.match(plain.stdout, /\nran\nsignalled\nexists\nno-hardlink\na\/g\n1\n2\n3\n4\n5\n$/);
    assert.deepEqual(injected.tree, plain.tree);
    assert.deepEqual(injected.changes, plain.changes);
    assert.equal(plain.restarts, 0);
    assert.ok(injected.restarts > 500, `${injected.restarts} restarts`);
    console.log(`  ${injected.restarts} restarts made (${injected.ms} ms against ${plain.ms} ms, npm ${npm ? 'included' : 'left out'}); changes to the disk, both times: ${plain.writes.join(', ')}`);
  });
});

// The overlay (src/kernel/fs/extfs.ts, src/api/git-overlay.ts) against git on this machine: a repository made
// here (core.filemode=true) with an executable script and links to a file and to a directory, mounted through
// H5Box.mount(), which reads its index into the box's view.
describe('a git repository on such a mount: execute bits and links from the index (Node)', { skip: NO_BUSYBOX || (!hasApp('git') && 'needs git') }, () => {
  let box: H5Box;
  let kernel: Kernel;
  let dir: string;
  const env = { HOME: '/root', PATH: '/usr/bin:/bin', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@h5box.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@h5box.test' };
  const sh = async (script: string): Promise<string> => {
    const r = await box.exec(script, { cwd: '/mnt/repo', env });
    assert.equal(r.exitCode, 0, `${script}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    return r.stdout;
  };
  const host = (...args: string[]): string =>
    execFileSync('git', ['-C', dir, '-c', 'user.email=t@h5box.test', '-c', 'user.name=t', ...args], { encoding: 'utf8' });

  before(async () => {
    ({ box, kernel } = bootH5Box());
    await mountImage(kernel, await rootfsImage());
    dir = mkdtempSync(join(tmpdir(), 'h5box-overlay-'));
    host('init', '-q');
    writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho ran\n', { mode: 0o755 });
    writeFileSync(join(dir, 'target.txt'), 'target\n');
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs/a.md'), 'a\n');
    symlinkSync('target.txt', join(dir, 'link-file'));
    symlinkSync('docs', join(dir, 'link-dir'));
    host('add', '-A');
    host('commit', '-qm', 'one');
    // A branch that drops one link and adds another.
    host('checkout', '-q', '-b', 'other');
    rmSync(join(dir, 'link-file'));
    symlinkSync('docs/a.md', join(dir, 'link-new'));
    host('add', '-A');
    host('commit', '-qm', 'other links');
    host('checkout', '-q', '-');
  });
  after(() => {
    kernel.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads the index on mount: git sees the repository as it is', async () => {
    assert.equal(host('config', 'core.filemode'), 'true\n');
    const t0 = performance.now();
    await box.mount('/mnt/repo', { type: 'directory', handle: fakeDirHandle(dir) as unknown as FileSystemDirectoryHandle });
    console.log(`  mount with the index read: ${Math.round(performance.now() - t0)} ms`);
    assert.equal(await sh('git status --porcelain'), '');
    assert.equal(await sh('stat -c "%a %n" run.sh target.txt && readlink link-file && readlink link-dir && cat link-file && ls link-dir/'), '755 run.sh\n644 target.txt\ntarget.txt\ndocs\ntarget\na.md\n');
  });

  it('commits what the box changes without changing modes or links', async () => {
    const tree = host('ls-tree', '-r', 'HEAD').replace(/^.*target\.txt\n/m, '');
    await sh('echo more >> target.txt && git commit -qam edit');
    assert.equal(host('ls-tree', '-r', 'HEAD').replace(/^.*target\.txt\n/m, ''), tree);
    assert.equal(host('show', '--name-status', '--format=', 'HEAD'), 'M\ttarget.txt\n');
  });

  it('records chmod +x as 100755 and ln -s as 120000', async () => {
    assert.equal(
      await sh("printf '#!/bin/sh\\n' > new.sh && chmod +x new.sh && ln -s docs/a.md newlink && git add new.sh newlink && git ls-files -s new.sh newlink | cut -d' ' -f1"),
      '100755\n120000\n',
    );
    await sh('git commit -qm "new script and link" && test -z "$(git status --porcelain)"');
  });

  it('switches to a branch that adds and drops links, and back', async () => {
    assert.equal(await sh('git checkout -q other && git status --porcelain && ls && readlink link-new'), 'docs\nlink-dir\nlink-new\nrun.sh\ntarget.txt\ndocs/a.md\n');
    await sh('git checkout -q - && test -z "$(git status --porcelain)" && test -L link-file');
  });

  it('leaves the disk without what only the box can hold, which git on this machine then reports', () => {
    // What the box committed is in the repository; the new link and the execute bit are not on the disk.
    assert.equal(host('ls-files', '-s', 'new.sh', 'newlink').replace(/ [0-9a-f]{40} /g, ' '), '100755 0\tnew.sh\n120000 0\tnewlink\n');
    assert.equal(host('status', '--porcelain'), ' M new.sh\n D newlink\n');
    assert.equal(host('diff', 'new.sh'), 'diff --git a/new.sh b/new.sh\nold mode 100755\nnew mode 100644\n');
  });

  it('mounted read-only through a handle that refuses every write, changes nothing on the disk', async () => {
    const snapshot = (): string => {
      const h = createHash('sha256');
      for (const e of readdirSync(dir, { recursive: true, withFileTypes: true }).sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))) {
        const p = join(e.parentPath, e.name);
        h.update(p);
        if (e.isFile()) h.update(readFileSync(p));
      }
      return h.digest('hex');
    };
    const before = snapshot();
    const calls = new Map<string, number>();
    const handle = fakeDirHandle(dir, { calls, permission: (mode) => (mode === 'read' ? 'granted' : 'denied') });
    await box.mount('/mnt/ro', { type: 'directory', handle: handle as unknown as FileSystemDirectoryHandle }, { readOnly: true });
    const r = await box.exec('cat run.sh && readlink link-file && git status --porcelain && git log --oneline | wc -l; echo x > new.txt || echo refused; mkdir d || echo refused', { cwd: '/mnt/ro', env });
    assert.match(r.stdout, /^#!\/bin\/sh\necho ran\ntarget\.txt\n/);
    assert.match(r.stdout, /refused\nrefused\n$/);
    await box.unmount('/mnt/ro');
    assert.deepEqual(['getFileHandle(create)', 'getDirectoryHandle(create)', 'createWritable', 'createWritable(keep)', 'move', 'removeEntry'].map((k) => calls.get(k) ?? 0), [0, 0, 0, 0, 0, 0]);
    assert.equal(snapshot(), before);
  });

  it('reads the index again when it changes outside: at once where the browser tells, or when asked', async () => {
    await box.unmount('/mnt/repo');
    host('checkout', '-q', '--', 'new.sh', 'newlink');
    const { uninstall } = installFakeObserver();
    try {
      await box.mount('/mnt/repo', { type: 'directory', handle: fakeDirHandle(dir) as unknown as FileSystemDirectoryHandle });
    } finally {
      uninstall();
    }
    assert.equal(await sh('git status --porcelain'), '');
    // A new index put in place of the old one, as git writes it (index.lock moved over it), before the switch too:
    // what changes after that is told all the same.
    cpSync(join(dir, '.git/index'), join(dir, '.git/index.lock'));
    renameSync(join(dir, '.git/index.lock'), join(dir, '.git/index'));
    // The user switches branches on this machine: the index, files and links change there.
    host('checkout', '-q', 'other');
    // (Told, then checked, then the index read with the box's git: well under a second, but give a loaded machine room.
    // Meanwhile a look can fail: a link ls listed can be gone from the overlay by the time it looks at it.)
    let status = '';
    for (let i = 0; i < 200; i++) {
      await sleep(50);
      status = (await box.exec('git status --porcelain; ls', { cwd: '/mnt/repo', env })).stdout;
      if (status === 'docs\nlink-dir\nlink-new\nrun.sh\ntarget.txt\n') break;
    }
    assert.equal(status, 'docs\nlink-dir\nlink-new\nrun.sh\ntarget.txt\n');
    host('checkout', '-q', '-');
    // Without telling (here: unmounted and mounted again without the observer, then switched): readGitIndex().
    await box.unmount('/mnt/repo');
    await box.mount('/mnt/repo', { type: 'directory', handle: fakeDirHandle(dir) as unknown as FileSystemDirectoryHandle });
    host('checkout', '-q', 'other');
    await sleep(1100);
    assert.deepEqual(await box.readGitIndex('/mnt/repo'), { executables: 1, links: 2 });
    assert.equal(await sh('git status --porcelain'), '');
    host('checkout', '-q', '-');
    await box.unmount('/mnt/repo');
  });
});

describe('box.invalidate() of directory mounts (Node)', { skip: NO_BUSYBOX }, () => {
  let box: H5Box;
  let kernel: Kernel;
  const dirs: string[] = [];
  const dir = (files: Record<string, string>): string => {
    const d = mkdtempSync(join(tmpdir(), 'h5box-invalidate-'));
    dirs.push(d);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(d, name, '..'), { recursive: true });
      writeFileSync(join(d, name), text);
    }
    return d;
  };
  const sh = async (script: string): Promise<string> => {
    const r = await box.exec(script, { env: ENV });
    assert.equal(r.exitCode, 0, `${script}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    return r.stdout;
  };
  const handle = (d: string) => fakeDirHandle(d, { metadata: true, copy: true }) as unknown as FileSystemDirectoryHandle;

  before(async () => {
    ({ box, kernel } = bootH5Box());
    await mountImage(kernel, await rootfsImage());
  });
  after(() => {
    kernel.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it('shows what the page wrote through the handle at once, on the mounts it names, through every box call', async () => {
    const home = dir({ 'a.txt': 'a\n', 'up/x': 'x' });
    const skills = dir({ 's/SKILL.md': 'one\n' });
    await box.mount('/root/home', { type: 'directory', handle: handle(home), local: ['node_modules'] }, { git: false });
    await box.mount('/skills', { type: 'directory', handle: handle(skills) }, { readOnly: true, git: false });
    assert.equal(await sh('ls /root/home/up; cat /skills/s/SKILL.md'), 'x\none\n');
    writeFileSync(join(home, 'up/new.png'), 'png');
    writeFileSync(join(skills, 's/SKILL.md'), 'two, longer\n');
    // What the box knows stands for a second: not yet (a file opened is read as it is now, as always).
    assert.equal(await sh('ls /root/home/up; stat -c %s /skills/s/SKILL.md'), 'x\n4\n');
    const t0 = performance.now();
    await box.invalidate('/root/home/up/new.png');
    assert.equal(await sh('ls /root/home/up; cat /root/home/up/new.png'), 'new.png\nx\npng');
    console.log(`  invalidate, then ls and cat in the box: ${Math.round(performance.now() - t0)} ms`);
    await box.invalidate('/skills/s/SKILL.md');
    assert.equal((await box.stat('/skills/s/SKILL.md')).size, 12);
    assert.equal(new TextDecoder().decode(await box.readFile('/skills/s/SKILL.md')), 'two, longer\n');
    // Off the directory mounts, or in what such a mount keeps in memory: nothing to forget, and no error.
    await sh('mkdir -p /root/home/node_modules/m');
    for (const p of ['/tmp/x', '/nowhere/at/all', '/', '/root', '/root/home/node_modules/m', 'relative/path']) assert.equal(await box.invalidate(p), undefined);
    assert.equal(await box.invalidate('/', { recursive: false }), undefined);
    // With recursive, a path above mounts: each of them, all through.
    writeFileSync(join(home, 'up/later.txt'), 'l');
    writeFileSync(join(skills, 's/more.md'), 'm');
    await box.invalidate('/', { recursive: true });
    assert.equal(await sh('ls /root/home/up /skills/s'), '/root/home/up:\nlater.txt\nnew.png\nx\n\n/skills/s:\nSKILL.md\nmore.md\n');
    await box.unmount('/root/home');
    await box.unmount('/skills');
  });
});
