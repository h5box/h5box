// A directory of the user's disk mounted in a box (docs/local-dir.md), under
// Node: a FileSystemDirectoryHandle over a host directory that behaves as
// Chromium's does (dir-handle.ts) stands in for what the page picks, so the
// box's programs run against what the browser would give them. The shell
// cases are shared with the browser (localdir-cases.ts); what changes on the
// disk outside the box, a disk that folds case, a permission taken back and
// npm with node_modules kept in memory are here. Prints how long things take.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installTree, mount, run, unmount } from '../../src/node/index.ts';
import { injectRestarts } from '../../src/kernel/fs/extfs.ts';
import { fakeDirHandle, installFakeObserver } from './dir-handle.ts';
import { LOCALDIR_CASES } from './localdir-cases.ts';
import { APPS_DIR, bootRootfs, hasApp, hasNode, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'dumb' };
const NO_BUSYBOX = !hasApp('busybox') && 'needs BusyBox (demo/apps)';
const root = join(import.meta.dirname, '..', '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What docs/local-dir.md gives to run in a repository on such a mount: git leaves the symbolic links it cannot see alone. */
const HIDE_LINKS =
  "git ls-files -s | while read -r mode object stage path; do [ \"$mode\" = 120000 ] && printf '%s\\n' \"$path\"; done | git update-index --skip-worktree --stdin";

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
    const uninstall = installFakeObserver();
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
      // On the disk there are no symbolic links for node_modules/.bin (npm says EPERM, as on vfat): --no-bin-links.
      const links = local ? '' : ' --no-bin-links';
      const r = await sh(`cd /mnt/app && npm ci --offline --ignore-scripts --no-audit --no-fund --loglevel=error${links} >/dev/null && ls node_modules | wc -l && find node_modules -type f | wc -l`);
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
      // execve of a script on the mount, which signals its parent once.
      "printf '#!/bin/sh\\necho ran >> \"$P/ran.log\"\\nkill -USR1 $PPID\\n' > a/run.sh",
      'trap \'echo signalled >> "$P/sig.log"\' USR1',
      './a/run.sh',
      'ln -s a/g link 2>/dev/null || echo no-link >> errors.log',
      'for i in 1 2 3 4 5; do echo $i >> nums; done',
      // readdir in pieces (several getdents for one listing).
      'mkdir many && i=0; while [ $i -lt 300 ]; do : > many/f$i; i=$((i+1)); done; ls many | wc -l; ls -R a',
      'rm -rf a/b && rm many/* && rmdir many',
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
    const env = { GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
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
      const calls = new Map<string, number>();
      await mount(t.kernel, '/mnt/inj', { type: 'directory', handle: fakeDirHandle(dir, { calls }), local: ['**/node_modules'] });
      const before = injectRestarts.count;
      injectRestarts.on = inject;
      let r;
      try {
        r = await sh(script, { P: '/mnt/inj', ...env });
      } finally {
        injectRestarts.on = false;
      }
      await release('/mnt/inj');
      return { ...r, restarts: injectRestarts.count - before, writes: WRITES.map((k) => `${k} ${calls.get(k) ?? 0}`), tree: tree(dir) };
    };
    const plain = await work(false);
    assert.equal(plain.code, 0, plain.stderr);
    const injected = await work(true);
    assert.equal(injected.code, 0, injected.stderr);
    assert.equal(injected.stdout, plain.stdout);
    assert.equal(injected.stderr, plain.stderr);
    assert.match(plain.stdout, /\nran\nsignalled\nno-link\n1\n2\n3\n4\n5\n$/);
    assert.deepEqual(injected.tree, plain.tree);
    assert.deepEqual(injected.writes, plain.writes);
    assert.equal(plain.restarts, 0);
    assert.ok(injected.restarts > 500, `${injected.restarts} restarts`);
    console.log(`  ${injected.restarts} restarts made (${injected.ms} ms against ${plain.ms} ms, npm ${npm ? 'included' : 'left out'}); changes to the disk, both times: ${plain.writes.join(', ')}`);
  });
  // Symbolic links the repository has are not there on such a mount (the API shows none): git would call them
  // deleted, and `git add -A` would commit that. The remedy (docs/local-dir.md): skip-worktree on them.
  it('keeps git from taking the symbolic links it cannot see for deleted (skip-worktree)', { skip: !hasApp('git') && 'needs git' }, async () => {
    const dir = temp();
    const host = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    host('init', '-q');
    writeFileSync(join(dir, 'target.txt'), 'target\n');
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs/a.md'), 'a\n');
    symlinkSync('target.txt', join(dir, 'link'));
    symlinkSync('docs', join(dir, 'docs link'));
    host('add', '-A');
    host('-c', 'user.email=t@h5box.test', '-c', 'user.name=t', 'commit', '-qm', 'with links');
    await mount(t.kernel, '/mnt/links', { type: 'directory', handle: fakeDirHandle(dir) });
    const git = (s: string) => ok(`cd /mnt/links && ${s}`);
    assert.equal(await git('git status --short'), ' D "docs link"\n D link\n');
    await git(HIDE_LINKS);
    assert.equal(await git('git status --short && git ls-files -v | grep "^S"'), 'S docs link\nS link\n');
    // What an agent would do next commits its own change only.
    await git('echo more >> target.txt && git add -A && git -c user.email=t@h5box.test -c user.name=t commit -qm edit && git show --stat --format= HEAD');
    assert.equal(host('show', '--name-status', '--format=', 'HEAD'), 'M\ttarget.txt\n');
    assert.match(host('ls-files', '-s', 'link'), /^120000 /);
    assert.equal(execFileSync('readlink', [join(dir, 'link')], { encoding: 'utf8' }), 'target.txt\n');
    assert.equal(host('status', '--short'), '');
    // Nothing is made where a link is that the box cannot see: what is there stays a link.
    assert.match((await sh('cd /mnt/links && echo x > link; echo x > "docs link"/new')).stderr, /can't create link: .*\n.*can't create docs link\/new/);
    assert.equal(execFileSync('readlink', [join(dir, 'link')], { encoding: 'utf8' }), 'target.txt\n');
    assert.deepEqual(readdirSync(join(dir, 'docs')), ['a.md']);
    await release('/mnt/links');
  });
});
