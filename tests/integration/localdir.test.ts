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
import { after, afterEach, before, describe, it } from 'node:test';
import { bootH5Box, hostDirVolumeStore, installTree, mount, mountImage, run, unmount, type H5Box, type Kernel } from '../../src/node/index.ts';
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
  const fixture = join(root, 'tests/fixtures/vite-react-ts');
  const NPM_CI = 'npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error >/dev/null';
  /** The npm cache in the box, filled here once from the registry (what the box would download). */
  let npmCached = false;
  const npmCache = (): void => {
    if (npmCached) return;
    if (!existsSync(join(cacheDir, '_cacache'))) {
      const work = temp();
      for (const f of ['package.json', 'package-lock.json']) cpSync(join(fixture, f), join(work, f));
      execFileSync('npm', ['ci', '--cache', cacheDir, '--cpu=wasm32', '--os=linux', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: work, stdio: 'ignore' });
    }
    installTree(t.kernel, join(cacheDir, '_cacache'), '/root/.npm/_cacache');
    npmCached = true;
  };
  /** A project directory of the fixture's (package.json, its lockfile, a source file). */
  const project = (): string => {
    const dir = temp();
    for (const f of ['package.json', 'package-lock.json']) cpSync(join(fixture, f), join(dir, f));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src/main.js'), 'console.log(1)\n');
    return dir;
  };
  it('npm ci with node_modules in memory, and on the disk', { skip: npmMissing, timeout: 1800000 }, async () => {
    npmCache();
    const timings: string[] = [];
    for (const local of [true, false]) {
      const dir = project();
      await mount(t.kernel, '/mnt/app', { type: 'directory', handle: fakeDirHandle(dir), local: local ? ['node_modules'] : [] });
      // node_modules/.bin's links are the overlay's when node_modules is on the disk (in the box's memory only).
      const r = await sh(`cd /mnt/app && ${NPM_CI} && ls node_modules | wc -l && find node_modules -type f | wc -l && test -L node_modules/.bin/vite`);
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
  it('npm ci with node_modules kept in a volume: unmounted and mounted again, used at once; against npm ci again', { skip: npmMissing, timeout: 1800000 }, async () => {
    npmCache();
    const dir = project();
    const localVolume = { store: hostDirVolumeStore(join(temp(), 'store')), key: 'localdir-npm' };
    const source = () => ({ type: 'directory' as const, handle: fakeDirHandle(dir), local: ['node_modules'], localVolume });
    const COUNT = 'ls node_modules | wc -l && find node_modules -type f | wc -l && find node_modules -type l | wc -l';
    const USE = `cd /mnt/app && node -e "console.log(require('react').version, typeof require('react-dom').createPortal, typeof require('typescript'))" && test -L node_modules/.bin/vite && echo linked`;
    const ms = (t0: number): number => Math.round(performance.now() - t0);
    await mount(t.kernel, '/mnt/app', source());
    const ci = await sh(`cd /mnt/app && ${NPM_CI} && ${COUNT}`);
    assert.equal(ci.code, 0, ci.stderr);
    // Unmounted: committed (one layer, or two), the disk none the wiser.
    let t0 = performance.now();
    await release('/mnt/app');
    const unmountMs = ms(t0);
    assert.equal(existsSync(join(dir, 'node_modules')), false);
    t0 = performance.now();
    await mount(t.kernel, '/mnt/app', source());
    const mountMs = ms(t0);
    const used = await sh(USE);
    assert.equal(used.code, 0, used.stderr);
    assert.match(used.stdout, /^19\.\d+\.\d+ function object\nlinked\n$/);
    assert.equal((await sh(`cd /mnt/app && ${COUNT}`)).stdout, ci.stdout);
    await release('/mnt/app');
    // What a mount without the volume takes instead: npm ci again (node_modules in memory), then the same command.
    await mount(t.kernel, '/mnt/app', { type: 'directory', handle: fakeDirHandle(project()), local: ['node_modules'] });
    const again = await sh(`cd /mnt/app && ${NPM_CI}`);
    assert.equal(again.code, 0, again.stderr);
    const usedAgain = await sh(USE);
    assert.equal(usedAgain.stdout, used.stdout);
    await release('/mnt/app');
    const [entries, files, links] = ci.stdout.trim().split('\n');
    console.log(`  npm ci into the volume (${entries} entries, ${files} files, ${links} links): ${ci.ms} ms; unmounted (its commit) ${unmountMs} ms, mounted again ${mountMs} ms, then node requiring react, react-dom and typescript ${used.ms} ms`);
    console.log(`  against: npm ci again ${again.ms} ms, then the same command ${usedAgain.ms} ms`);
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

describe('one directory mounted at more than one place: a file is one file whichever mount reaches it (Node)', { skip: NO_BUSYBOX || (!hasApp('coreutils') && 'needs GNU coreutils') }, () => {
  let box: H5Box;
  let kernel: Kernel;
  const dirs: string[] = [];
  /** A directory of the host holding `files` (a name ending in "/" is a directory). */
  const hostDir = (files: Record<string, string>): string => {
    const d = mkdtempSync(join(tmpdir(), 'h5box-overlap-'));
    dirs.push(d);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(d, name, name.endsWith('/') ? '' : '..'), { recursive: true });
      if (!name.endsWith('/')) writeFileSync(join(d, name), text);
    }
    return d;
  };
  /** What a directory of the host holds: each file with its contents, each directory as "name/". */
  const tree = (d: string, rel = ''): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const e of readdirSync(join(d, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) Object.assign(out, { [`${name}/`]: '' }, tree(d, name));
      else out[name] = readFileSync(join(d, name), 'utf8');
    }
    return out;
  };
  const handle = (d: string, o: Parameters<typeof fakeDirHandle>[1] = {}) => fakeDirHandle(d, o) as unknown as FileSystemDirectoryHandle;
  /** Where a test mounted something: unmounted after it, whatever happened. */
  const mounted = new Set<string>();
  const mountAt = (path: string, source: Parameters<H5Box['mount']>[1], options: Parameters<H5Box['mount']>[2] = {}) => {
    mounted.add(path);
    return box.mount(path, source, { git: false, ...options });
  };
  const at = (path: string, d: string, options: { readOnly?: boolean; writable?: 'granted' } = {}) => mountAt(path, { type: 'directory', handle: handle(d) }, options);
  /** Runs `script`: what it wrote, its errors and its status. */
  const sh = async (script: string, options: { writable?: string[] } = {}): Promise<string> => {
    const r = await box.exec(script, { env: ENV, ...options });
    return `${r.stdout}${r.stderr ? `[err] ${r.stderr}` : ''}[exit ${r.exitCode}]`;
  };
  /** "device:inode" of each path, as stat in the box gives them. */
  const ids = async (paths: string[]): Promise<string[]> => {
    const r = await box.exec(`stat -c %d:%i ${paths.join(' ')}`, { env: ENV });
    assert.equal(r.exitCode, 0, r.stderr);
    return r.stdout.trim().split('\n');
  };
  /** The paths that stat as one file, together (in the order given). */
  const same = async (paths: string[]): Promise<string[][]> => {
    const by = new Map<string, string[]>();
    (await ids(paths)).forEach((id, i) => by.set(id, [...(by.get(id) ?? []), paths[i]]));
    return [...by.values()];
  };
  const device = async (path: string): Promise<string> => (await ids([path]))[0].split(':')[0];

  before(async () => {
    ({ box, kernel } = bootH5Box({ jsExecutables: true }));
    await mountImage(kernel, await rootfsImage());
  });
  afterEach(async () => {
    for (const path of mounted) await box.unmount(path).catch(() => {});
    mounted.clear();
  });
  after(() => {
    kernel.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  for (const order of ['the directory first', 'the one inside it first', 'the same directory twice'] as const) {
    it(`gives a file one device and inode whichever mount reaches it, and another file others: ${order}`, async () => {
      const d = hostDir({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'sub/c.txt': 'c\n' });
      const other = hostDir({ 'a.txt': 'other\n' });
      const inside = order !== 'the same directory twice';
      const mounts: [string, string][] = [['/mnt/x', d], ['/mnt/y', d]];
      if (order === 'the one inside it first') mounts.unshift(['/mnt/s', join(d, 'sub')]);
      else if (inside) mounts.push(['/mnt/s', join(d, 'sub')]);
      for (const [path, dir] of mounts) await at(path, dir);
      await at('/mnt/o', other);
      const s = (...paths: string[]): string[] => (inside ? paths : []);
      assert.deepEqual(
        await same(['/mnt/x', '/mnt/y', '/mnt/x/a.txt', '/mnt/y/a.txt', '/mnt/x/b.txt', '/mnt/y/b.txt', '/mnt/x/sub', '/mnt/y/sub', ...s('/mnt/s'), '/mnt/x/sub/c.txt', '/mnt/y/sub/c.txt', ...s('/mnt/s/c.txt'), '/mnt/o', '/mnt/o/a.txt']),
        [['/mnt/x', '/mnt/y'], ['/mnt/x/a.txt', '/mnt/y/a.txt'], ['/mnt/x/b.txt', '/mnt/y/b.txt'], ['/mnt/x/sub', '/mnt/y/sub', ...s('/mnt/s')], ['/mnt/x/sub/c.txt', '/mnt/y/sub/c.txt', ...s('/mnt/s/c.txt')], ['/mnt/o'], ['/mnt/o/a.txt']],
      );
      // One device for the mounts of the directory; another for a mount of another directory, as before.
      assert.equal(new Set(await Promise.all(['/mnt/x', '/mnt/y', ...s('/mnt/s')].map(device))).size, 1);
      assert.notEqual(await device('/mnt/o'), await device('/mnt/x'));
      // What the box makes and moves on one mount: the same file on the others (seen there at once after invalidate()),
      // a moved file keeping its number, as rename(2) keeps it.
      const [b] = await ids(['/mnt/x/b.txt']);
      assert.equal(await sh('echo n > /mnt/x/new.txt && mv /mnt/x/b.txt /mnt/x/sub/moved.txt'), '[exit 0]');
      await box.invalidate('/', { recursive: true });
      assert.deepEqual(await same(['/mnt/x/new.txt', '/mnt/y/new.txt', '/mnt/x/sub/moved.txt', '/mnt/y/sub/moved.txt', ...s('/mnt/s/moved.txt')]), [
        ['/mnt/x/new.txt', '/mnt/y/new.txt'],
        ['/mnt/x/sub/moved.txt', '/mnt/y/sub/moved.txt', ...s('/mnt/s/moved.txt')],
      ]);
      assert.equal((await ids(['/mnt/y/sub/moved.txt']))[0], b);
      // One of them unmounted: the others go on as they were.
      await box.unmount('/mnt/x');
      assert.deepEqual(await same(['/mnt/y/a.txt', '/mnt/y/sub/c.txt', ...s('/mnt/s/c.txt')]), [['/mnt/y/a.txt'], ['/mnt/y/sub/c.txt', ...s('/mnt/s/c.txt')]]);
      if (inside) assert.match(await sh('cp /mnt/s/c.txt /mnt/y/sub/c.txt'), /are the same file\n\[exit 1\]$/);
      for (const path of ['/mnt/y', ...s('/mnt/s'), '/mnt/o']) await box.unmount(path);
      assert.deepEqual(tree(d), { 'a.txt': 'a\n', 'new.txt': 'n\n', 'sub/': '', 'sub/c.txt': 'c\n', 'sub/moved.txt': 'b\n' });
    });
  }

  it('two directories mounted apart, then the one around both: one device, the files of each one file whichever mount reaches them', async () => {
    const d = hostDir({ 'b/x.txt': 'x\n', 'c/deep/y.txt': 'y\n', 'z.txt': 'z\n' });
    await at('/mnt/b', join(d, 'b'));
    await at('/mnt/c', join(d, 'c', 'deep'));
    assert.notEqual(await device('/mnt/b'), await device('/mnt/c'));
    const [x] = await ids(['/mnt/b/x.txt']);
    await at('/mnt/a', d);
    assert.deepEqual(await same(['/mnt/a/b/x.txt', '/mnt/b/x.txt', '/mnt/a/c/deep/y.txt', '/mnt/c/y.txt', '/mnt/a/c/deep', '/mnt/c', '/mnt/a/z.txt']), [
      ['/mnt/a/b/x.txt', '/mnt/b/x.txt'],
      ['/mnt/a/c/deep/y.txt', '/mnt/c/y.txt'],
      ['/mnt/a/c/deep', '/mnt/c'],
      ['/mnt/a/z.txt'],
    ]);
    // The first one's device and numbers stay; the other takes them up (as a mount made again would).
    assert.equal((await ids(['/mnt/b/x.txt']))[0], x);
    assert.equal(await device('/mnt/c'), await device('/mnt/b'));
    assert.equal(await sh('busybox mv /mnt/a/c/deep/y.txt /mnt/c/y.txt && busybox mv /mnt/b/x.txt /mnt/a/b/x.txt'), '[exit 0]');
    assert.match(await sh('cp /mnt/c/y.txt /mnt/a/c/deep/y.txt'), /are the same file\n\[exit 1\]$/);
    assert.deepEqual(tree(d), { 'b/': '', 'b/x.txt': 'x\n', 'c/': '', 'c/deep/': '', 'c/deep/y.txt': 'y\n', 'z.txt': 'z\n' });
  });

  it('cp and mv of a file onto itself at another mount: GNU and BusyBox refuse or leave it, and the disk keeps it', async () => {
    const files = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n', 'e.txt': 'e\n', 'j.txt': 'j\n', 'k.txt': 'k\n', 'sub/f.txt': 'f\n', 'sub/g.txt': 'g\n', 'sub/h.txt': 'h\n', 'sub/i.txt': 'i\n' };
    const d = hostDir(files);
    await at('/mnt/x', d);
    await at('/mnt/y', d);
    await at('/mnt/s', join(d, 'sub'));
    // GNU coreutils (cp and mv on PATH): the same device and inode, so the same file.
    assert.equal(await sh('mv /mnt/x/a.txt /mnt/y/a.txt'), "[err] mv: '/mnt/x/a.txt' and '/mnt/y/a.txt' are the same file\n[exit 1]");
    assert.equal(await sh('cp /mnt/x/b.txt /mnt/y/b.txt'), "[err] cp: '/mnt/x/b.txt' and '/mnt/y/b.txt' are the same file\n[exit 1]");
    assert.equal(await sh('mv /mnt/x/sub/f.txt /mnt/s/f.txt'), "[err] mv: '/mnt/x/sub/f.txt' and '/mnt/s/f.txt' are the same file\n[exit 1]");
    assert.equal(await sh('cp /mnt/s/g.txt /mnt/y/sub/g.txt'), "[err] cp: '/mnt/s/g.txt' and '/mnt/y/sub/g.txt' are the same file\n[exit 1]");
    // BusyBox: cp compares as GNU's does; mv renames first, which leaves the file itself as it is (POSIX), and stops there.
    assert.equal(await sh('busybox cp /mnt/x/c.txt /mnt/y/c.txt'), "[err] cp: '/mnt/x/c.txt' and '/mnt/y/c.txt' are the same file\n[exit 1]");
    assert.equal(await sh('busybox mv /mnt/x/d.txt /mnt/y/d.txt'), '[exit 0]');
    assert.equal(await sh('busybox cp /mnt/x/sub/h.txt /mnt/s/h.txt'), "[err] cp: '/mnt/x/sub/h.txt' and '/mnt/s/h.txt' are the same file\n[exit 1]");
    assert.equal(await sh('busybox mv /mnt/s/i.txt /mnt/y/sub/i.txt'), '[exit 0]');
    // A directory onto itself (into the directory that holds it, at the other mount).
    assert.equal(await sh('mv /mnt/x/sub /mnt/y/'), "[err] mv: '/mnt/x/sub' and '/mnt/y/sub' are the same file\n[exit 1]");
    assert.equal(await sh('busybox mv /mnt/x/sub /mnt/y/'), '[exit 0]');
    assert.equal(await sh('cp -r /mnt/x/sub /mnt/y/'), "[err] cp: '/mnt/x/sub' and '/mnt/y/sub' are the same file\n[exit 1]");
    assert.equal(await sh('busybox cp -r /mnt/x/sub /mnt/y/'), "[err] cp: '/mnt/x/sub' and '/mnt/y/sub' are the same file\n[exit 1]");
    // The API: box.rename() of the file onto itself does nothing; of another file it is EXDEV, as between any two mounts.
    await box.rename('/mnt/x/e.txt', '/mnt/y/e.txt');
    await assert.rejects(box.rename('/mnt/x/e.txt', '/mnt/y/e2.txt'), { code: 'EXDEV' });
    assert.deepEqual(tree(d), { ...files, 'sub/': '' });
    // Another file moves and copies across them as across any two mounts.
    assert.equal(await sh('mv /mnt/x/j.txt /mnt/y/j2.txt && busybox mv /mnt/y/k.txt /mnt/s/k.txt && cp /mnt/s/k.txt /mnt/x/k3.txt'), '[exit 0]');
    const { 'j.txt': j, 'k.txt': k, ...rest } = files;
    assert.deepEqual(tree(d), { ...rest, 'sub/': '', 'j2.txt': j, 'sub/k.txt': k, 'k3.txt': k });
    for (const path of ['/mnt/x', '/mnt/y', '/mnt/s']) await box.unmount(path);
  });

  it('what one mount writes, makes, moves or removes is so at the others at once', async () => {
    const d = hostDir({ 'a.txt': 'a\n', 'c.txt': 'c\n', 'log': 'line0\n', 't.txt': 't\n', 'sub/s.txt': 's\n' });
    await at('/mnt/x', d);
    await at('/mnt/y', d);
    await at('/mnt/s', join(d, 'sub'));
    // Each has read its directories and files (what it knows is fresh for a second).
    assert.equal(await sh('cat /mnt/y/log /mnt/y/t.txt /mnt/x/t.txt /mnt/s/s.txt /mnt/x/sub/s.txt > /dev/null; ls /mnt/x /mnt/y /mnt/y/sub /mnt/s > /dev/null'), '[exit 0]');
    // A file closed at one is as it was left when another opens it: appended to after it, cut and written over it.
    assert.equal(await sh('echo line1 >> /mnt/x/log; echo line2 >> /mnt/y/log; cat /mnt/x/log'), 'line0\nline1\nline2\n[exit 0]');
    assert.equal(await sh('echo 0123456789 > /mnt/x/t.txt; printf ab > /mnt/y/t.txt; cat /mnt/x/t.txt; stat -c %s /mnt/x/t.txt /mnt/y/t.txt'), 'ab2\n2\n[exit 0]');
    // A file just made at one is the same file at the other: mv and cp do not take it for another (nor fail to make it).
    assert.equal(await sh('echo new > /mnt/x/new.txt; mv /mnt/x/new.txt /mnt/y/new.txt'), "[err] mv: '/mnt/x/new.txt' and '/mnt/y/new.txt' are the same file\n[exit 1]");
    assert.equal(await sh('busybox mv /mnt/y/new.txt /mnt/x/new.txt; busybox cp /mnt/x/new.txt /mnt/y/new.txt; cat /mnt/y/new.txt'), "new\n[err] cp: '/mnt/x/new.txt' and '/mnt/y/new.txt' are the same file\n[exit 0]");
    // ... so is one just renamed, whose old name is gone at the other, and can be made again there.
    assert.equal(await sh('mv /mnt/x/a.txt /mnt/x/b.txt; busybox mv /mnt/x/b.txt /mnt/y/b.txt; cat /mnt/y/a.txt; echo again > /mnt/y/a.txt; cat /mnt/x/a.txt /mnt/x/b.txt'), 'again\na\n[err] cat: /mnt/y/a.txt: No such file or directory\n[exit 0]');
    // ... in the directory inside, from either side.
    assert.equal(await sh('echo in > /mnt/x/sub/in.txt; cat /mnt/s/in.txt; echo up > /mnt/s/up.txt; cat /mnt/y/sub/up.txt; rm /mnt/s/s.txt; ls /mnt/x/sub'), 'in\nup\nin.txt\nup.txt\n[exit 0]');
    // What one removes is gone at the others; a directory one makes can be written in at the others.
    assert.equal(await sh('rm /mnt/y/c.txt; ls /mnt/x; mkdir /mnt/s/d; echo deep > /mnt/y/sub/d/f.txt; cat /mnt/x/sub/d/f.txt'), 'a.txt\nb.txt\nlog\nnew.txt\nsub\nt.txt\ndeep\n[exit 0]');
    assert.deepEqual(tree(d), { 'a.txt': 'again\n', 'b.txt': 'a\n', 'log': 'line0\nline1\nline2\n', 'new.txt': 'new\n', 't.txt': 'ab', 'sub/': '', 'sub/d/': '', 'sub/d/f.txt': 'deep\n', 'sub/in.txt': 'in\n', 'sub/up.txt': 'up\n' });
    for (const path of ['/mnt/x', '/mnt/y', '/mnt/s']) await box.unmount(path);
  });

  it("keeps read-only and writable: 'granted' each mount's own", async () => {
    const d = hostDir({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const infos = [await at('/mnt/w', d), await at('/mnt/r', d, { readOnly: true }), await at('/mnt/g', d, { writable: 'granted' })];
    assert.deepEqual(infos.map((i) => i.writable), ['always', 'never', 'granted']);
    assert.deepEqual(await same(['/mnt/w/a.txt', '/mnt/r/a.txt', '/mnt/g/a.txt']), [['/mnt/w/a.txt', '/mnt/r/a.txt', '/mnt/g/a.txt']]);
    // From the read-only mount to the writable one: the file itself, which is neither emptied nor removed.
    assert.match(await sh('cp /mnt/r/a.txt /mnt/w/a.txt'), /are the same file\n\[exit 1\]$/);
    assert.match(await sh('mv /mnt/r/a.txt /mnt/w/a.txt'), /are the same file\n\[exit 1\]$/);
    assert.match(await sh('busybox cp /mnt/r/a.txt /mnt/w/a.txt'), /are the same file\n\[exit 1\]$/);
    // Renaming it on a mount that may not be changed is refused as such (EROFS), the file itself or not.
    assert.match(await sh('busybox mv /mnt/r/b.txt /mnt/w/b.txt'), /Read-only file system\n\[exit 1\]$/);
    assert.match(await sh('busybox mv /mnt/w/b.txt /mnt/g/b.txt'), /Read-only file system\n\[exit 1\]$/);
    // Writing is each mount's own: the grant is the granted mount's only.
    assert.equal(await sh('echo w > /mnt/w/w.txt'), '[exit 0]');
    assert.match(await sh('echo r > /mnt/r/r.txt'), /Read-only file system\n\[exit 1\]$/);
    assert.match(await sh('echo g > /mnt/g/g.txt'), /Read-only file system\n\[exit 1\]$/);
    assert.equal(await sh('echo g > /mnt/g/g.txt', { writable: ['/mnt/g'] }), '[exit 0]');
    assert.match(await sh('echo r > /mnt/r/r.txt', { writable: ['/mnt/g'] }), /Read-only file system\n\[exit 1\]$/);
    assert.deepEqual(tree(d), { 'a.txt': 'a\n', 'b.txt': 'b\n', 'g.txt': 'g\n', 'w.txt': 'w\n' });
    for (const path of ['/mnt/w', '/mnt/r', '/mnt/g']) await box.unmount(path);
  });

  it('Python and Node leave the file itself too: samefile, copyfile and rename; cpSync and renameSync', { skip: !(hasApp('python3') && hasNode()) && 'needs python3 and node' }, async () => {
    const d = hostDir({ 'm.txt': 'm\n', 'n.txt': 'n\n', 'p.txt': 'p\n', 'q.txt': 'q\n' });
    await at('/mnt/x', d);
    await at('/mnt/y', d);
    const py = [
      'import os, shutil',
      "print(os.path.samefile('/mnt/x/p.txt', '/mnt/y/p.txt'), os.path.samefile('/mnt/x/p.txt', '/mnt/y/q.txt'))",
      'try:',
      "    shutil.copyfile('/mnt/x/p.txt', '/mnt/y/p.txt')",
      'except shutil.SameFileError:',
      "    print('SameFileError')",
      "os.rename('/mnt/x/q.txt', '/mnt/y/q.txt')",
      'try:',
      "    os.rename('/mnt/x/q.txt', '/mnt/y/q2.txt')",
      'except OSError as e:',
      '    print(e.errno == 18)',
    ].join('\n');
    assert.equal(await sh(`python3 -c "${py}"`), 'True False\nSameFileError\nTrue\n[exit 0]');
    // Node's own cpSync refuses the file itself; this runtime's compares no paths (cpSyncCheckPaths), but reads the
    // file whole before it writes it, which leaves it as it was.
    const js = [
      "const fs = require('fs');",
      "fs.cpSync('/mnt/x/n.txt', '/mnt/y/n.txt');",
      "fs.renameSync('/mnt/x/m.txt', '/mnt/y/m.txt');",
      "console.log(fs.readFileSync('/mnt/y/n.txt', 'utf8').trim(), fs.readFileSync('/mnt/x/m.txt', 'utf8').trim());",
    ].join(' ');
    assert.equal(await sh(`node -e "${js}"`), 'n m\n[exit 0]');
    assert.deepEqual(tree(d), { 'm.txt': 'm\n', 'n.txt': 'n\n', 'p.txt': 'p\n', 'q.txt': 'q\n' });
    for (const path of ['/mnt/x', '/mnt/y']) await box.unmount(path);
  });

  it('tells a handle without isSameEntry() and resolve() mounted twice; not two such handles of one directory', async () => {
    const d = hostDir({ 'a.txt': 'a\n' });
    const h = handle(d, { noSame: true });
    await mountAt('/mnt/p', { type: 'directory', handle: h });
    await mountAt('/mnt/q', { type: 'directory', handle: h });
    await mountAt('/mnt/r', { type: 'directory', handle: handle(d, { noSame: true }) });
    assert.deepEqual(await same(['/mnt/p/a.txt', '/mnt/q/a.txt', '/mnt/r/a.txt']), [['/mnt/p/a.txt', '/mnt/q/a.txt'], ['/mnt/r/a.txt']]);
    assert.match(await sh('cp /mnt/p/a.txt /mnt/q/a.txt'), /are the same file\n\[exit 1\]$/);
    assert.deepEqual(tree(d), { 'a.txt': 'a\n' });
    for (const path of ['/mnt/p', '/mnt/q', '/mnt/r']) await box.unmount(path);
  });

  it("tells the host's directories by their real paths (type: 'host')", async () => {
    const d = hostDir({ 'a.txt': 'a\n', 'sub/c.txt': 'c\n' });
    const link = `${d}-link`;
    dirs.push(link);
    symlinkSync(d, link);
    await mountAt('/mnt/h', { type: 'host', directory: d });
    await mountAt('/mnt/l', { type: 'host', directory: join(link, 'sub') });
    await mountAt('/mnt/k', { type: 'host', directory: `${link}/sub/..` });
    assert.deepEqual(await same(['/mnt/h/a.txt', '/mnt/k/a.txt', '/mnt/h/sub/c.txt', '/mnt/k/sub/c.txt', '/mnt/l/c.txt']), [
      ['/mnt/h/a.txt', '/mnt/k/a.txt'],
      ['/mnt/h/sub/c.txt', '/mnt/k/sub/c.txt', '/mnt/l/c.txt'],
    ]);
    assert.equal(
      await sh('mv /mnt/h/sub/c.txt /mnt/l/c.txt; busybox mv /mnt/h/a.txt /mnt/k/a.txt; cp /mnt/l/c.txt /mnt/k/sub/c.txt'),
      "[err] mv: '/mnt/h/sub/c.txt' and '/mnt/l/c.txt' are the same file\ncp: '/mnt/l/c.txt' and '/mnt/k/sub/c.txt' are the same file\n[exit 1]",
    );
    assert.deepEqual(tree(d), { 'a.txt': 'a\n', 'sub/': '', 'sub/c.txt': 'c\n' });
    for (const path of ['/mnt/h', '/mnt/l', '/mnt/k']) await box.unmount(path);
  });

  it("what one mount of a host's directory makes, moves, removes or writes is so at the others at once (a tree read whole when mounted)", async () => {
    const d = hostDir({ 'a.txt': 'a\n', 'c.txt': 'c\n', 'log': 'line0\n', 'sub/s.txt': 's\n' });
    await mountAt('/mnt/h', { type: 'host', directory: d });
    await mountAt('/mnt/k', { type: 'host', directory: d });
    await mountAt('/mnt/l', { type: 'host', directory: join(d, 'sub') });
    // A file just made at one is the same file at the other, and one renamed there too.
    assert.equal(await sh('echo new > /mnt/h/new.txt; ls /mnt/k; mv /mnt/h/new.txt /mnt/k/new.txt'), "a.txt\nc.txt\nlog\nnew.txt\nsub\n[err] mv: '/mnt/h/new.txt' and '/mnt/k/new.txt' are the same file\n[exit 1]");
    assert.equal(await sh('mv /mnt/h/a.txt /mnt/h/b.txt; busybox mv /mnt/h/b.txt /mnt/k/b.txt; cat /mnt/k/b.txt; echo again > /mnt/k/a.txt; cat /mnt/h/a.txt'), 'a\nagain\n[exit 0]');
    // What is written in place shows its size at the others once it is closed; a file open there reads on.
    assert.equal(await sh('echo line1 >> /mnt/h/log; stat -c %s /mnt/k/log; echo line2 >> /mnt/k/log; cat /mnt/h/log'), '12\nline0\nline1\nline2\n[exit 0]');
    assert.equal(await sh('exec 3< /mnt/k/log; cat <&3 > /dev/null; echo line3 >> /mnt/h/log; cat <&3'), 'line3\n[exit 0]');
    // The directory inside, from either side: files, directories with what they hold, what is removed.
    assert.equal(await sh('mkdir -p /mnt/h/sub/d/e; echo deep > /mnt/h/sub/d/e/f.txt; cat /mnt/l/d/e/f.txt; echo up > /mnt/l/up.txt; rm /mnt/l/s.txt; ls /mnt/k/sub'), 'deep\nd\nup.txt\n[exit 0]');
    assert.equal(await sh('mv /mnt/l/d /mnt/l/moved; cat /mnt/k/sub/moved/e/f.txt; rm -r /mnt/k/sub/moved /mnt/k/c.txt; ls /mnt/l /mnt/h'), 'deep\n/mnt/h:\na.txt\nb.txt\nlog\nnew.txt\nsub\n\n/mnt/l:\nup.txt\n[exit 0]');
    assert.deepEqual(tree(d), { 'a.txt': 'again\n', 'b.txt': 'a\n', 'log': 'line0\nline1\nline2\nline3\n', 'new.txt': 'new\n', 'sub/': '', 'sub/up.txt': 'up\n' });
    for (const path of ['/mnt/h', '/mnt/k', '/mnt/l']) await box.unmount(path);
  });

  for (const kind of ['handle', 'host'] as const) {
    it(`two programs making files in one directory through two mounts of it at once lose none (${kind})`, async () => {
      const d = hostDir({});
      const source = (): Parameters<H5Box['mount']>[1] => (kind === 'handle' ? { type: 'directory', handle: handle(d) } : { type: 'host', directory: d });
      await mountAt('/mnt/p', source());
      await mountAt('/mnt/q', source());
      const N = 40;
      const make = (at: string, tag: string) => sh(`i=0; while [ $i -lt ${N} ]; do echo ${tag}$i > ${at}/${tag}$i.txt || exit 1; i=$((i+1)); done`);
      assert.deepEqual(await Promise.all([make('/mnt/p', 'p'), make('/mnt/q', 'q')]), ['[exit 0]', '[exit 0]']);
      const names = [...Array(N).keys()].flatMap((i) => [`p${i}.txt`, `q${i}.txt`]).sort();
      // Each mount has all of them, with what was written, and so has the disk.
      for (const at of ['/mnt/p', '/mnt/q']) {
        assert.equal(await sh(`ls ${at} | sort | tr '\\n' ' '; cat ${at}/p7.txt ${at}/q7.txt`), `${names.join(' ')} p7\nq7\n[exit 0]`, at);
      }
      assert.deepEqual(Object.keys(tree(d)).sort(), names);
      for (const path of ['/mnt/p', '/mnt/q']) await box.unmount(path);
    });
  }
});
