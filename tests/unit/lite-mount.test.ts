// Directories the page mounts into a lite box (src/lite/dirfs.ts, docs/lite.md), in Node: the box's page side
// and its worker's over a MessageChannel, the page serving the handle to the worker over another port (as in
// a browser, and in a frame), against the handle of tests/integration/dir-handle.ts over a directory of the
// host. What the shell and the box's file calls see and change there; scripts that run from it; what the box
// knows of the tree and when it asks again; read-only mounts and the storage's own errors; mounts whose changes
// need a grant; where a directory can be mounted, and unmounting; the agent's tools on a mount.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { WorkerLink } from '../../src/api/link.ts';
import { AgentToolkit, runClaudeTool, runTool } from '../../src/agent/index.ts';
import { LiteBox, LiteShell, startLite } from '../../src/lite/box.ts';
import { dirClock, DirFs, READ_MAX } from '../../src/lite/dirfs.ts';
import { serveLite } from '../../src/lite/service.ts';
import { handleAccess, RECHECK_MS } from '../../src/shared/dir-access.ts';
import { fakeDirHandle, type FakeOptions } from '../integration/dir-handle.ts';

const boxes: LiteBox[] = [];
const temps: string[] = [];
after(async () => {
  await Promise.all(boxes.map((b) => b.shutdown()));
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

// The time the box's listings go by stands still unless a test moves it.
let now = 0;
dirClock.now = () => now;
const tick = (ms = RECHECK_MS): void => void (now += ms);

async function lite(): Promise<LiteBox> {
  const { port1, port2 } = new MessageChannel();
  serveLite(port2 as never);
  const link = new WorkerLink(port1 as never, { type: 'lite-boot', reason: 'EOPNOTSUPP: no shared memory (test)' }, () => {
    port1.close();
    port2.close();
  });
  await link.ready;
  const box = await startLite(link, {});
  boxes.push(box);
  return box;
}

function tempDir(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-litemount-'));
  temps.push(dir);
  for (const [name, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    if (name.endsWith('/')) fs.mkdirSync(path.join(dir, name), { recursive: true });
    else fs.writeFileSync(path.join(dir, name), data);
  }
  return dir;
}

/** A lite box with `dir` mounted at `at` through a handle of `opts`, whose calls it counts. */
async function mounted(dir: string, opts: FakeOptions = {}, at = '/home/user', readOnly = false) {
  const box = await lite();
  const calls = (opts.calls ??= new Map());
  const info = await box.mount(at, { type: 'directory', handle: fakeDirHandle(dir, opts) }, { readOnly });
  const sh = async (command: string) => {
    const r = await box.exec(command, { cwd: at });
    return { out: r.stdout, err: r.stderr, code: r.exitCode };
  };
  return { box, calls, info, sh, count: (name: string) => calls.get(name) ?? 0, host: (p: string) => fs.readFileSync(path.join(dir, p), 'utf8') };
}

const hostText = (dir: string, name: string): string => fs.readFileSync(path.join(dir, name), 'utf8');

const failure = (p: Promise<unknown>) =>
  p.then(
    () => 'did not fail',
    (err) => `${err.name} ${err.code}`,
  );

describe('lite box: mounted directories', () => {
  it('shows and changes what the handle has, over what the box has there, which is back once unmounted', async () => {
    const dir = tempDir({ 'a.txt': 'hello\n', 'src/main.c': 'int main;\n', 'src/lib/x.h': '#x\n', 'docs/': '' });
    const box = await lite();
    await box.writeFile('/home/user/old.txt', 'mine\n');
    const info = await box.mount('/home/user', { type: 'directory', handle: fakeDirHandle(dir) });
    // As a full box's: what the top holds; the rest is read as it is used.
    assert.deepEqual(info, { path: '/home/user', fstype: 'localdir', writable: 'always', files: 1, directories: 2, bytes: 6 });
    const sh = async (command: string) => (await box.exec(command, { cwd: '/home/user' })).stdout;
    assert.equal(await sh('ls; cat a.txt; cat src/lib/x.h'), 'a.txt\ndocs\nsrc\nhello\n#x\n');
    assert.equal(await sh('echo hi > new.txt && echo more >> new.txt && cat new.txt'), 'hi\nmore\n');
    assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'hi\nmore\n');
    assert.equal(await sh('mkdir -p build/out && cp a.txt build/out/b.txt && mv src build/ && ls build build/src build/out'), 'build:\nout\nsrc\n\nbuild/out:\nb.txt\n\nbuild/src:\nlib\nmain.c\n');
    assert.equal(fs.readFileSync(path.join(dir, 'build/src/lib/x.h'), 'utf8'), '#x\n');
    assert.ok(!fs.existsSync(path.join(dir, 'src')));
    assert.equal(await sh('rm -r build docs && rm new.txt && ls'), 'a.txt\n');
    assert.deepEqual(fs.readdirSync(dir), ['a.txt']);
    // The box's file calls.
    await box.writeFile('/home/user/w/x.bin', new Uint8Array([1, 2, 3]));
    assert.deepEqual([...fs.readFileSync(path.join(dir, 'w/x.bin'))], [1, 2, 3]);
    assert.deepEqual([...(await box.readFile('/home/user/w/x.bin'))], [1, 2, 3]);
    assert.deepEqual(
      (await box.readDirectory('/home/user')).map((e) => `${e.name}:${e.type}`).sort(),
      ['a.txt:file', 'w:directory'],
    );
    const st = await box.stat('/home/user/w/x.bin');
    assert.deepEqual([st.type, st.size, st.mode], ['file', 3, 0o755]);
    assert.equal(st.mtimeMs, Math.floor(fs.statSync(path.join(dir, 'w/x.bin')).mtimeMs));
    // Modes and times are fixed, as on a full box's directory mount: chmod and touch change nothing.
    await box.chmod('/home/user/a.txt', 0o600);
    assert.equal((await box.stat('/home/user/a.txt')).mode, 0o755);
    await box.rename('/home/user/w/x.bin', '/home/user/y.bin');
    await box.createDirectory('/home/user/d/e', { recursive: true });
    assert.equal(await box.exists('/home/user/w/x.bin'), false);
    assert.equal(await box.exists('/home/user/d/e'), true);
    await box.remove('/home/user/d', { recursive: true });
    await box.remove('/home/user/w');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a.txt', 'y.bin']);
    // The mount's directories: the time the box first saw them (the storage keeps none), never 0.
    assert.ok((await box.stat('/home/user')).mtimeMs > 0);
    assert.equal(await box.unmount('/home/user'), undefined);
    assert.equal(await sh('ls; cat old.txt'), 'old.txt\nmine\n');
  });

  it('runs a script of the mount by its path, through PATH, and with bash, though the disk keeps no modes', async () => {
    const dir = tempDir({ 'bin/hello': 'echo "hello from $0"\n', 'run.sh': 'echo "ran with $1"\n' });
    const t = await mounted(dir);
    assert.equal((fs.statSync(path.join(dir, 'run.sh')).mode & 0o111) !== 0, false);
    const r = await t.sh('./run.sh one; PATH="$PWD/bin:$PATH" hello; bash run.sh two; . ./run.sh three; test -x run.sh && echo x');
    assert.deepEqual(r, { out: 'ran with one\nhello from /home/user/bin/hello\nran with two\nran with three\nx\n', err: '', code: 0 });
    assert.equal((await t.sh('ls -l run.sh; stat -c %a run.sh bin')).out.split('\n').slice(1).join('\n'), '755\n755\n');
  });

  it("runs a script of the mount whose #! names a host command: by its path, through PATH, and with bash", async () => {
    const dir = tempDir({ 'skills/demo/scripts/run': '#!/bin/skill run\necho "bash ran $0 with $1"\nexit 4\n' });
    const t = await mounted(dir, { metadata: true });
    const seen: { argv: string[]; cwd: string; stdin: string }[] = [];
    await t.box.registerCommand('skill', async (ctx) => {
      seen.push({ argv: ctx.argv, cwd: ctx.cwd, stdin: await ctx.stdin.text() });
      // The interpreter reads the script by the path it was given: an absolute one, of the mount.
      const script = await ctx.box.readFile(ctx.argv[2], 'utf-8');
      return { stdout: `skill ${ctx.argv.slice(3).join(' ')}: ${script.split('\n')[1]}\n`, exitCode: 7 };
    });
    const script = '/home/user/skills/demo/scripts/run';
    const byPath = await t.sh('echo in | ./skills/demo/scripts/run a b; echo "status $?"');
    const byPathEnv = await t.sh('cd skills/demo && PATH="$PWD/scripts:$PATH" run c; echo "status $?"');
    const withBash = await t.sh('bash skills/demo/scripts/run d; echo "status $?"');
    assert.deepEqual(byPath, { out: 'skill a b: echo "bash ran $0 with $1"\nstatus 7\n', err: '', code: 0 });
    assert.deepEqual(byPathEnv, { out: 'skill c: echo "bash ran $0 with $1"\nstatus 7\n', err: '', code: 0 });
    // bash reads the file as a shell script, its #! line a comment: the host command is not run.
    assert.deepEqual(withBash, { out: 'bash ran skills/demo/scripts/run with d\nstatus 4\n', err: '', code: 0 });
    assert.deepEqual(seen, [
      { argv: ['skill', 'run', script, 'a', 'b'], cwd: '/home/user', stdin: 'in\n' },
      { argv: ['skill', 'run', script, 'c'], cwd: '/home/user/skills/demo', stdin: '' },
    ]);
  });

  it('lists a directory once while what it knows stands, reads no file to walk the tree, and asks again after that', async () => {
    const files: Record<string, string> = {};
    for (let d = 0; d < 10; d++) for (let f = 0; f < 20; f++) files[`d${d}/sub/f${f}.txt`] = `file ${d} ${f}\n`;
    const dir = tempDir({ ...files, 'top.txt': 'top\n' });
    // An embedder's own handle whose getFile() is a download: it tells sizes without one (getMetadata()).
    const t = await mounted(dir, { metadata: true });
    const listed = t.count('entries');
    assert.equal(listed, 1);
    const walk = await t.sh('ls -la d3 >/dev/null; ls -R | wc -l; find . -name "f1*.txt" | wc -l; echo d*/sub/f19.txt | wc -w; stat -c %s d9/sub/f9.txt; du -s . >/dev/null; test -s top.txt && echo nonempty');
    assert.deepEqual(walk, { out: '262\n110\n10\n9\nnonempty\n', err: '', code: 0 });
    // Each directory once (21 of them, the top's from the mount), and no file read to do it.
    assert.equal(t.count('entries'), 21);
    assert.equal(t.count('getFile'), 0);
    assert.equal((await t.sh('cat d1/sub/f2.txt')).out, 'file 1 2\n');
    assert.equal(t.count('getFile'), 1);
    // Changed outside: seen once what the box knows is RECHECK_MS old, at the next look.
    fs.writeFileSync(path.join(dir, 'outside.txt'), 'from the host\n');
    fs.rmSync(path.join(dir, 'd0'), { recursive: true });
    assert.equal((await t.sh('ls | head -3')).out, 'd0\nd1\nd2\n');
    tick();
    assert.equal((await t.sh('ls | head -3; ls | grep outside; cat outside.txt')).out, 'd1\nd2\nd3\noutside.txt\nfrom the host\n');
    assert.equal((await t.sh('cat d0/sub/f0.txt')).err, 'cat: d0/sub/f0.txt: No such file or directory\n');
    assert.equal(t.count('entries'), 22);
    // A handle without getMetadata(): listing takes a snapshot of each file (the File System API has no other way).
    const plain = await mounted(tempDir({ 'a/1': '1', 'a/2': '2' }), {}, '/mnt/plain');
    await plain.sh('ls -R');
    assert.deepEqual([plain.count('entries'), plain.count('getFile')], [2, 2]);
  });

  it('sees a directory another was moved over once what it knows is RECHECK_MS old, and what it read below', async () => {
    const dir = tempDir({ 'docs/a.txt': 'a', 'docs/sub/x.txt': 'x', 'next/b.txt': 'b', 'next/sub/y.txt': 'y' });
    const t = await mounted(dir, { metadata: true });
    assert.equal((await t.sh('ls docs docs/sub')).out, 'docs:\na.txt\nsub\n\ndocs/sub:\nx.txt\n');
    // Outside: mv docs docs.old && mv next docs. Each listing is the directory's at that path, checked by its clock.
    fs.renameSync(path.join(dir, 'docs'), path.join(dir, 'docs.old'));
    fs.renameSync(path.join(dir, 'next'), path.join(dir, 'docs'));
    assert.equal((await t.sh('ls docs')).out, 'a.txt\nsub\n');
    tick();
    assert.equal((await t.sh('ls; ls docs docs/sub docs.old/sub; cat docs/sub/y.txt')).out, 'docs\ndocs.old\ndocs:\nb.txt\nsub\n\ndocs.old/sub:\nx.txt\n\ndocs/sub:\ny.txt\ny');
  });


  it('forgets what it knows of a path when the page says so (invalidate): every look that starts after asks again', async () => {
    const dir = tempDir({ 'a.txt': 'one\n', 'up/b.txt': 'b', 'd/x.txt': 'x', 'd/e/y.txt': 'y' });
    const t = await mounted(dir, { metadata: true });
    await t.sh('ls up d d/e >/dev/null');
    // The page writes through the handle; what the box knows stands (the clock stands still here).
    fs.writeFileSync(path.join(dir, 'up/new.png'), 'png');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two, longer\n');
    assert.deepEqual([(await t.sh('ls up')).out, (await t.box.stat('/home/user/a.txt')).size], ['b.txt\n', 4]);
    // A file the box does not know yet, at once: by the shell and by the box's calls.
    const t0 = performance.now();
    await t.box.invalidate('/home/user/up/new.png');
    assert.deepEqual(await t.sh('ls up; cat up/new.png'), { out: 'b.txt\nnew.png\npng', err: '', code: 0 });
    console.log(`  invalidate, then ls and cat: ${(performance.now() - t0).toFixed(1)} ms`);
    await t.box.invalidate('/home/user/a.txt');
    assert.equal((await t.box.stat('/home/user/a.txt')).size, 12);
    // A directory: its list; what is below it only with recursive.
    fs.writeFileSync(path.join(dir, 'd/new1'), '1');
    fs.writeFileSync(path.join(dir, 'd/e/new2'), '2');
    await t.box.invalidate('/home/user/d');
    assert.equal((await t.sh('ls d d/e')).out, 'd:\ne\nnew1\nx.txt\n\nd/e:\ny.txt\n');
    await t.box.invalidate('/home/user/d', { recursive: true });
    assert.equal((await t.sh('ls d/e')).out, 'new2\ny.txt\n');
    // Not there yet at all, a few levels down: the nearest listing that lacks it is asked again.
    fs.mkdirSync(path.join(dir, 'made/deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'made/deep/m.txt'), 'm');
    await t.box.invalidate('/home/user/made/deep/m.txt');
    assert.equal((await t.sh('cat made/deep/m.txt')).out, 'm');
    // Off the mount: nothing to forget, and nothing asked.
    const calls = [...t.calls.values()].reduce((a, b) => a + b, 0);
    for (const p of ['/tmp/x', '/home', '/nowhere/at/all', '/']) assert.equal(await t.box.invalidate(p), undefined);
    assert.equal([...t.calls.values()].reduce((a, b) => a + b, 0), calls);
    // With recursive, a path above mounts: all of them.
    const other = tempDir({ 'o.txt': 'o' });
    const o = fakeDirHandle(other, { metadata: true });
    await t.box.mount('/mnt/o', { type: 'directory', handle: o });
    await t.sh('ls /mnt/o');
    fs.writeFileSync(path.join(other, 'p.txt'), 'p');
    fs.writeFileSync(path.join(dir, 'top.txt'), 't');
    await t.box.invalidate('/', { recursive: true });
    assert.equal((await t.sh('ls /mnt/o; ls | grep top')).out, 'o.txt\np.txt\ntop.txt\n');
  });

  it('asks the handle nothing to invalidate, nor more than a look asks however many files it knows; nor keeps a list from before', async () => {
    const after = async (dirs: number) => {
      const files: Record<string, string> = {};
      for (let d = 0; d < dirs; d++) for (let i = 0; i < 10; i++) files[`s${d}/f${i}.md`] = `${d}.${i}`;
      const t = await mounted(tempDir(files), { metadata: true }, '/skills', true);
      await t.sh('ls -R >/dev/null');
      t.calls.clear();
      await t.box.invalidate('/skills', { recursive: true });
      await new Promise((r) => setTimeout(r, 50));
      const meanwhile = [...t.calls.values()].reduce((a, b) => a + b, 0);
      assert.equal((await t.box.stat('/skills/s3/f1.md')).size, 3);
      return { meanwhile, look: Object.fromEntries(t.calls) };
    };
    const small = await after(5);
    const large = await after(200);
    assert.deepEqual([small.meanwhile, large.meanwhile], [0, 0]);
    // The top and s3 listed again: s3's ten sizes, nothing of the other directories.
    assert.deepEqual(small.look, { entries: 2, getMetadata: 10 });
    assert.deepEqual(large.look, small.look);
    // A listing under way when invalidate() is called is not kept: the next look lists again.
    let release!: () => void;
    let holding = false;
    const dir = tempDir({ 'sub/a.txt': 'a' });
    const t = await mounted(dir, { metadata: true, listed: (at) => (holding && at.endsWith('sub') ? new Promise<void>((r) => (release = r)) : undefined) });
    holding = true;
    const under = t.box.readDirectory('/home/user/sub');
    while (!release) await new Promise((r) => setTimeout(r, 5));
    holding = false;
    fs.writeFileSync(path.join(dir, 'sub/b.txt'), 'b');
    await t.box.invalidate('/home/user/sub/b.txt');
    release();
    assert.deepEqual((await under).map((e) => e.name), ['a.txt']);
    assert.deepEqual((await t.box.readDirectory('/home/user/sub')).map((e) => e.name).sort(), ['a.txt', 'b.txt']);
  });

  it('keeps what it knows as the storage has it after writing, and after a write that fails', async () => {
    const dir = tempDir({ 'keep.txt': 'kept\n', 'big.log': 'x'.repeat(100_000) });
    let refused = false;
    const t = await mounted(dir, { metadata: true, refuse: (at) => (refused && at.endsWith('.txt') ? 'NotAllowedError' : undefined) });
    // Appending hands over the end only; the storage keeps what the file holds.
    await t.sh('echo tail >> big.log');
    assert.equal(t.count('createWritable(keep)'), 1);
    assert.equal(fs.statSync(path.join(dir, 'big.log')).size, 100_005);
    assert.equal((await t.sh('stat -c %s big.log')).out, '100005\n');
    refused = true;
    // The storage's refusal (NotAllowedError: EACCES): the shell says it as bash does, and goes on; the page gets its errno.
    const r = await t.sh('echo new > new.txt; echo after');
    assert.deepEqual([r.code, r.out, r.err], [0, 'after\n', 'bash: new.txt: Permission denied\n']);
    assert.equal(await failure(t.box.writeFile('/home/user/keep.txt', 'changed')), 'H5BoxError EACCES');
    assert.equal(await failure(t.box.rename('/home/user/keep.txt', '/home/user/k.txt')), 'H5BoxError EACCES');
    // Nothing half done is known: the files are as the storage has them.
    assert.equal((await t.sh('ls; cat keep.txt')).out, 'big.log\nkeep.txt\nkept\n');
    assert.equal(t.host('keep.txt'), 'kept\n');
    assert.equal(await t.box.exists('/home/user/new.txt'), false);
    refused = false;
    await t.box.writeFile('/home/user/keep.txt', 'changed\n');
    assert.deepEqual([(await t.box.stat('/home/user/keep.txt')).size, t.host('keep.txt')], [8, 'changed\n']);
  });

  it('refuses every change on a read-only mount with EROFS, and passes on what the handle refuses', async () => {
    const dir = tempDir({ 'a.txt': 'a\n', 'skills/s.md': 'skill\n', 'mine/m.txt': 'm\n' });
    const before = fs.readdirSync(dir, { recursive: true }).sort();
    const ro = await mounted(dir, {}, '/skills', true);
    assert.equal((await ro.sh('cat a.txt skills/s.md')).out, 'a\nskill\n');
    for (const call of [
      ro.box.writeFile('/skills/a.txt', 'x'),
      ro.box.writeFile('/skills/n.txt', 'x'),
      ro.box.createDirectory('/skills/d'),
      ro.box.remove('/skills/a.txt'),
      ro.box.rename('/skills/a.txt', '/skills/b.txt'),
      ro.box.chmod('/skills/a.txt', 0o600),
      ro.box.symlink('a.txt', '/skills/l'),
    ]) {
      assert.equal(await failure(call), 'H5BoxError EROFS');
    }
    for (const command of ['echo x > n.txt', 'echo x >> a.txt', 'mkdir d', 'rm a.txt', 'mv a.txt b.txt', 'cp a.txt c.txt', 'touch a.txt', 'touch t.txt']) {
      const r = await ro.sh(command);
      assert.notEqual(r.code, 0, command);
      assert.match(r.err, /EROFS|[Rr]ead-only/, `${command}: ${r.err}`);
    }
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), before);
    assert.equal(ro.count('createWritable') + ro.count('getFileHandle(create)') + ro.count('removeEntry') + ro.count('move'), 0);
    // A read-write handle whose subdirectory refuses writes (an embedder's own: ~/skills in ~): NoModificationAllowedError,
    // which is EROFS from a handle of the embedder's (the browser's say it of a lock only: EBUSY, tests/unit/localdir.test.ts).
    const rw = await mounted(dir, { refuse: (at) => (at.includes(`${path.sep}skills`) ? 'NoModificationAllowedError' : undefined) });
    assert.equal(await failure(rw.box.writeFile('/home/user/skills/s.md', 'x')), 'H5BoxError EROFS');
    assert.equal(await failure(rw.box.remove('/home/user/skills/s.md')), 'H5BoxError EROFS');
    // The shell says it as bash does, and goes on.
    assert.deepEqual(await rw.sh('echo x > skills/new.md; echo on'), { out: 'on\n', err: 'bash: skills/new.md: Read-only file system\n', code: 0 });
    assert.match((await rw.sh('rm skills/s.md')).err, /EROFS: NoModificationAllowedError/);
    assert.equal((await rw.sh('echo y > mine/m.txt && cat mine/m.txt')).out, 'y\n');
    assert.equal(rw.host('skills/s.md'), 'skill\n');
    // Every errno a mount gives is one a redirection can fail with, and only that command fails.
    for (const [name, words] of [
      ['InvalidStateError', 'Device or resource busy'],
      ['InvalidModificationError', 'Directory not empty'],
      ['TypeError', 'Invalid argument'],
      ['QuotaExceededError', 'No space left on device'],
      ['TimeoutError', 'Connection timed out'],
      ['NotSupportedError', 'Operation not supported'],
      ['SomethingElse', 'Input/output error'],
    ]) {
      const t = await mounted(tempDir(), { refuse: () => name }, `/mnt/${name}`);
      assert.deepEqual(await t.sh('echo x > f; echo on'), { out: 'on\n', err: `bash: f: ${words}\n`, code: 0 }, name);
    }
  });

  it('lets a command line change a mount whose changes need a grant only with one, its own: the others see it read-only', async () => {
    const dir = tempDir({ 'a.txt': 'a\n', 'sub/b.txt': 'b\n', 'empty/': '' });
    const box = await lite();
    const calls = new Map<string, number>();
    const at = '/home/user';
    const info = await box.mount(at, { type: 'directory', handle: fakeDirHandle(dir, { calls }) }, { writable: 'granted' });
    assert.equal(info.writable, 'granted');
    const changes = () => ['createWritable', 'createWritable(keep)', 'getFileHandle(create)', 'getDirectoryHandle(create)', 'removeEntry', 'move'].reduce((n, k) => n + (calls.get(k) ?? 0), 0);
    const before = fs.readdirSync(dir, { recursive: true }).sort();
    // Without one: every change refused as on a read-only mount, the handle asked none; reading as ever.
    for (const command of ['echo x > n.txt', 'echo x >> a.txt', ': > a.txt', 'mkdir d', 'rm a.txt', 'rmdir empty', 'mv a.txt c.txt', 'mv /tmp/x n.txt', 'cp a.txt c.txt', 'touch a.txt', 'touch t.txt', 'ln -s a.txt l']) {
      await box.writeFile('/tmp/x', 'x\n');
      const r = await box.exec(command, { cwd: at });
      assert.notEqual(r.exitCode, 0, command);
      assert.match(r.stderr, /EROFS|[Rr]ead-only/, `${command}: ${r.stderr}`);
    }
    assert.equal((await box.exec('cat a.txt sub/b.txt; ls; grep -r b .', { cwd: at })).stdout, 'a\nb\na.txt\nempty\nsub\nsub/b.txt:b\n');
    assert.deepEqual([changes(), fs.readdirSync(dir, { recursive: true }).sort()], [0, before]);
    // With one, and the embedder's own calls without any.
    const granted = await box.exec('echo x > n.txt && mkdir d && mv a.txt d/a.txt && rm sub/b.txt', { cwd: at, writable: [at] });
    assert.equal(granted.exitCode, 0, granted.stderr);
    await box.writeFile(`${at}/api.txt`, 'page\n');
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), ['api.txt', 'd', path.join('d', 'a.txt'), 'empty', 'n.txt', 'sub']);
    // Command lines at once, one with a grant and one without, keep to their own (they interleave at each sleep).
    const loop = (name: string) => `n=0; for i in 1 2 3 4 5; do echo $i >> ${name} || n=$((n+1)); sleep 0.02; done; echo refused $n`;
    const [g, u] = await Promise.all([box.exec(loop('g.txt'), { cwd: at, writable: [at] }), box.exec(loop('u.txt'), { cwd: at })]);
    assert.deepEqual([g.stdout, u.stdout], ['refused 0\n', 'refused 5\n']);
    assert.equal(hostText(dir, 'g.txt'), '1\n2\n3\n4\n5\n');
    assert.equal(fs.existsSync(path.join(dir, 'u.txt')), false);
    // A shell session: the grant holds for the one command it is given with, the next has none.
    const sh = new LiteShell(box, { cwd: at });
    assert.equal((await sh.run('echo one > s.txt; cat s.txt', { writable: [at] })).output, 'one\n');
    assert.match((await sh.run('echo two > s.txt; cat s.txt')).output, /^one\n[\s\S]*Read-only file system/);
    // What names no mount is refused, as readOnly with granted.
    assert.equal(await failure(box.exec('true', { writable: ['/tmp'] })), 'H5BoxError EINVAL');
    assert.equal(await failure(box.mount('/mnt/x', { type: 'directory', handle: fakeDirHandle(tempDir()) }, { readOnly: true, writable: 'granted' })), 'H5BoxError EINVAL');
  });

  it('fails with EACCES without the permission, at the mount and once it is taken back', async () => {
    const dir = tempDir({ 'a.txt': 'a\n' });
    const box = await lite();
    let permission = 'prompt';
    const handle = fakeDirHandle(dir, { permission: () => permission });
    await assert.rejects(box.mount('/mnt/p', { type: 'directory', handle }), (err: Error & { code?: string }) => err.name === 'H5BoxError' && err.code === 'EACCES' && /requestPermission/.test(err.message));
    permission = 'granted';
    await box.mount('/mnt/p', { type: 'directory', handle });
    permission = 'denied';
    assert.equal(await failure(box.readFile('/mnt/p/a.txt')), 'H5BoxError EACCES');
    tick();
    assert.equal(await failure(box.readDirectory('/mnt/p')), 'H5BoxError EACCES');
    const r = await box.exec('ls /mnt/p; cat /mnt/p/a.txt');
    assert.notEqual(r.exitCode, 0);
  });

  it('reads a file whole up to READ_MAX, and refuses a larger one without reading it', async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'model.bin'), new Uint8Array(21 << 20).fill(7));
    fs.closeSync(fs.openSync(path.join(dir, 'huge.bin'), 'w'));
    fs.truncateSync(path.join(dir, 'huge.bin'), READ_MAX + 1);
    const t = await mounted(dir, { metadata: true });
    const bytes = await t.box.readFile('/home/user/model.bin');
    assert.deepEqual([bytes.byteLength, bytes[0], bytes[bytes.byteLength - 1]], [21 << 20, 7, 7]);
    assert.equal((await t.sh('wc -c model.bin')).out, '22020096 model.bin\n');
    const reads = t.count('getFile');
    assert.equal(await failure(t.box.readFile('/home/user/huge.bin')), 'H5BoxError EFBIG');
    // just-bash's commands say "No such file or directory" whatever reading failed with.
    assert.notEqual((await t.sh('head -c 1 huge.bin')).code, 0);
    assert.equal(t.count('getFile'), reads);
  });

  it('reads a file that another writer is replacing whole right then: its snapshot is taken again', async () => {
    const dir = tempDir({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
    // The reads of a snapshot that fail as Chromium's do while a createWritable() elsewhere closes on the file. The
    // directory's own access here, not the page's over a port: a File cloned on the way loses what the test did to it.
    let reads = 0;
    let fail = (_n: number): boolean => false;
    const calls = new Map<string, number>();
    const handle = fakeDirHandle(dir, { calls, reading: () => (fail(++reads) ? 'NotFoundError' : undefined) });
    const d = await DirFs.open(await handleAccess(handle, false), false, '/mnt');
    const snapshots = (): number => calls.get('getFile') ?? 0;
    const text = async (p: string): Promise<string> => new TextDecoder().decode(await d.readFileBuffer(p));
    // The snapshots a read takes when none fails.
    let before = snapshots();
    assert.equal(await text('/b.txt'), 'two\n');
    const plain = snapshots() - before;
    // The first read fails: the file as it is all the same, from one snapshot more.
    [reads, fail, before] = [0, (n) => n === 1, snapshots()];
    assert.equal(await text('/a.txt'), 'one\n');
    assert.deepEqual([reads, snapshots() - before], [2, plain + 1], 'read again, from one snapshot more');
    // Every read failing so: an error after three snapshots more, not a loop.
    [reads, fail, before] = [0, () => true, snapshots()];
    await assert.rejects(text('/b.txt'), /NotFoundError/);
    assert.deepEqual([reads, snapshots() - before], [4, plain + 3], 'four reads, three snapshots more');
    // A file that is gone: not there at its snapshot, and nothing read.
    fs.rmSync(path.join(dir, 'a.txt'));
    [reads, fail] = [0, () => false];
    tick();
    await assert.rejects(text('/a.txt'), /ENOENT/);
    assert.equal(reads, 0);
  });

  it('mounts on a directory (made if missing), not on /, a file, twice, or inside another mount; unmounts what is not in use', async () => {
    const box = await lite();
    const handle = () => fakeDirHandle(tempDir({ 'f.txt': 'f\n' }));
    await box.writeFile('/etc/file', 'x');
    const code = (p: Promise<unknown>) => failure(p).then((s) => s.split(' ')[1]);
    assert.equal(await code(box.mount('/', { type: 'directory', handle: handle() })), 'EBUSY');
    assert.equal(await code(box.mount('/etc/file', { type: 'directory', handle: handle() })), 'ENOTDIR');
    assert.deepEqual((await box.mount('/skills', { type: 'directory', handle: handle() })).files, 1);
    assert.equal(await code(box.mount('/skills/', { type: 'directory', handle: handle() })), 'EBUSY');
    assert.equal(await code(box.mount('/skills/x', { type: 'directory', handle: handle() })), 'EOPNOTSUPP');
    assert.equal(await code(box.mount('/', { type: 'directory', handle: handle() })), 'EBUSY');
    await box.mount('/mnt/a', { type: 'directory', handle: handle() });
    assert.equal(await code(box.mount('/mnt', { type: 'directory', handle: handle() })), 'EOPNOTSUPP');
    await box.mount('/mnt/b', { type: 'directory', handle: handle() });
    // Two at once at the same place: one of them.
    const both = await Promise.all([1, 2].map(() => failure(box.mount('/mnt/c', { type: 'directory', handle: handle() }))));
    assert.deepEqual(both.sort(), ['H5BoxError EBUSY', 'did not fail']);
    await box.unmount('/mnt/c');
    assert.equal((await box.exec('ls /mnt; cat /mnt/a/f.txt /skills/f.txt')).stdout, 'a\nb\nc\nf\nf\n');
    assert.equal(await code(box.unmount('/mnt')), 'EINVAL');
    assert.equal(await code(box.unmount('/nowhere')), 'EINVAL');
    // In use: a command line started in it runs, or a file call on it is under way.
    const running = box.exec('sleep 0.3; echo done', { cwd: '/mnt/a' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await code(box.unmount('/mnt/a')), 'EBUSY');
    assert.equal((await running).stdout, 'done\n');
    await box.unmount('/mnt/a');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slowDir = tempDir({ 'sub/x': 'x' });
    await box.mount('/mnt/slow', { type: 'directory', handle: fakeDirHandle(slowDir, { listed: (at) => (at.endsWith('sub') ? held : undefined) }) });
    const listing = box.readDirectory('/mnt/slow/sub');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await code(box.unmount('/mnt/slow')), 'EBUSY');
    release();
    assert.deepEqual((await listing).map((e) => e.name), ['x']);
    await box.unmount('/mnt/slow');
    assert.equal((await box.exec('ls /mnt')).stdout, 'a\nb\nc\nslow\n');
    // Mounted again, the same directory shows what it holds now.
    await box.mount('/mnt/slow', { type: 'directory', handle: fakeDirHandle(slowDir) });
    assert.equal((await box.exec('cat /mnt/slow/sub/x')).stdout, 'x');
  });

  it('refuses storage other than a directory, and what a lite box cannot add to one, with EOPNOTSUPP', async () => {
    const box = await lite();
    const handle = fakeDirHandle(tempDir());
    for (const [source, options, words] of [
      [{ type: 'opfs', directory: 'a' }, {}, /mounts directories only .*"opfs"/],
      [{ type: 'files', files: [] }, {}, /"files"/],
      [{ type: 'host', directory: '/tmp' }, {}, /"host"/],
      [{ type: 'directory', handle, local: ['node_modules'] }, {}, /\(local\)/],
      [{ type: 'directory', handle, local: ['node_modules'], localVolume: { store: {}, key: 'k' } }, {}, /nor in a volume \(localVolume\)/],
      [{ type: 'directory', handle, localVolume: { store: {}, key: 'k' } }, {}, /\(localVolume\)/],
      [{ type: 'directory', handle }, { git: true }, /no git/],
    ] as const) {
      await assert.rejects(box.mount('/mnt/x', source as never, options), (err: Error & { code?: string }) => err.code === 'EOPNOTSUPP' && words.test(err.message));
    }
    // git: false is what a lite box does anyway.
    assert.equal((await box.mount('/mnt/x', { type: 'directory', handle }, { git: false })).fstype, 'localdir');
  });

  it('gives the agent tools the mounted directory: files, grep, glob, list_dir', async () => {
    const dir = tempDir({ 'proj/app.py': 'def greet():\n    return "hi"\n', 'proj/lib/util.py': 'X = 1\n', 'notes.md': '# notes\n' });
    const t = await mounted(dir, { metadata: true });
    const kit = new AgentToolkit(t.box, { cwd: '/home/user' });
    try {
      assert.match((await runTool(kit, 'grep', { pattern: 'return', path: '/home/user' })).content, /proj\/app\.py:2:\s+return "hi"/);
      assert.match((await runTool(kit, 'glob', { pattern: '**/*.py' })).content, /\/home\/user\/proj\/app\.py\n\/home\/user\/proj\/lib\/util\.py|\/home\/user\/proj\/lib\/util\.py\n\/home\/user\/proj\/app\.py/);
      assert.match((await runTool(kit, 'list_dir', { path: '/home/user/proj' })).content, /app\.py[\s\S]*lib/);
      assert.match((await runTool(kit, 'read_file', { path: 'notes.md' })).content, /# notes/);
      assert.equal((await runTool(kit, 'write_file', { path: 'proj/new.py', content: 'Y = 2\n' })).isError, false);
      const edit = await runClaudeTool(kit, { type: 'tool_use', id: 'e', name: 'str_replace_based_edit_tool', input: { command: 'str_replace', path: 'proj/app.py', old_str: '"hi"', new_str: '"hello"' } });
      assert.match(String(edit?.content), /^Replaced 1 occurrence/);
      assert.equal(t.host('proj/app.py'), 'def greet():\n    return "hello"\n');
      assert.equal(t.host('proj/new.py'), 'Y = 2\n');
      assert.deepEqual(await runTool(kit, 'bash', { command: 'cat proj/new.py; ls proj' }), { content: 'Y = 2\napp.py\nlib\nnew.py', isError: false });
    } finally {
      await kit.close();
    }
  });

  it('lets go of the handle when unmounted and when the box is shut down', async () => {
    const dir = tempDir({ 'a.txt': 'a' });
    const t = await mounted(dir);
    await t.sh('cat a.txt');
    await t.box.unmount('/home/user');
    const calls = [...t.calls.values()].reduce((a, b) => a + b, 0);
    assert.equal((await t.sh('ls')).out, '');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal([...t.calls.values()].reduce((a, b) => a + b, 0), calls);
    await t.box.mount('/mnt/again', { type: 'directory', handle: fakeDirHandle(dir) });
    await t.box.shutdown();
    assert.equal(await failure(t.box.readFile('/mnt/again/a.txt')), 'H5BoxError EIO');
  });

  it('cp and mv write over a file that is there: into a mount, out of one, inside one, from one to another; never over the file itself', async () => {
    const one = tempDir({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' });
    const two = tempDir({ 'a.txt': 'other\n' });
    const box = await lite();
    await box.mount('/mnt/one', { type: 'directory', handle: fakeDirHandle(one) });
    await box.mount('/mnt/two', { type: 'directory', handle: fakeDirHandle(two) });
    const cp = await box.exec('cd /tmp && echo mem > mem.txt && echo old > old.txt && cp /mnt/one/a.txt old.txt && cp mem.txt /mnt/one/b.txt && cp /mnt/one/a.txt /mnt/one/c.txt && cp /mnt/one/b.txt /mnt/two/a.txt && cat old.txt');
    assert.deepEqual([cp.exitCode, cp.stderr, cp.stdout], [0, '', 'a\n']);
    assert.deepEqual([hostText(one, 'b.txt'), hostText(one, 'c.txt'), hostText(two, 'a.txt')], ['mem\n', 'a\n', 'mem\n']);
    const mv = await box.exec('cd /tmp && mv /mnt/one/c.txt old.txt && mv mem.txt /mnt/one/b.txt && mv /mnt/one/a.txt /mnt/one/b.txt && mv /mnt/one/b.txt /mnt/two/a.txt && ls /tmp /mnt/one && cat old.txt');
    assert.deepEqual([mv.exitCode, mv.stderr, mv.stdout], [0, '', '/mnt/one:\n\n/tmp:\nold.txt\na\n']);
    assert.deepEqual([fs.readdirSync(one), fs.readdirSync(two), hostText(two, 'a.txt')], [[], ['a.txt'], 'a\n']);
    // The file itself, by its name or through a link to its directory: cp refuses, mv leaves it; it is as it was.
    const same = await box.exec('ln -s /mnt/two /tmp/l; cp /mnt/two/a.txt /mnt/two/a.txt; cp /mnt/two/a.txt /tmp/l/a.txt; mv /tmp/l/a.txt /mnt/two/a.txt; test /tmp/l/a.txt -ef /mnt/two/a.txt && cat /mnt/two/a.txt');
    assert.deepEqual([same.exitCode, same.stdout, same.stderr.match(/are the same file/g)?.length], [0, 'a\n', 2], same.stderr);
    assert.deepEqual([fs.readdirSync(two), hostText(two, 'a.txt')], [['a.txt'], 'a\n']);
  });

  /** What a directory of the host holds: each file with its contents. */
  const files = (dir: string, rel = ''): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) Object.assign(out, files(dir, name));
      else out[name] = fs.readFileSync(path.join(dir, name), 'utf8');
    }
    return out;
  };

  for (const order of ['the directory first', 'the one inside it first', 'the same directory twice'] as const) {
    it(`one directory mounted at more places: cp, mv and rename() of a file onto itself at another leave it (${order})`, async () => {
      const dir = tempDir({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n', 'd.txt': 'd\n', 'sub/e.txt': 'e\n', 'sub/f.txt': 'f\n', 'sub/g.txt': 'g\n' });
      const before = files(dir);
      const box = await lite();
      const inside = order !== 'the same directory twice';
      const mounts: [string, string][] = [['/mnt/x', dir], ['/mnt/y', dir]];
      if (order === 'the one inside it first') mounts.unshift(['/mnt/s', path.join(dir, 'sub')]);
      else if (inside) mounts.push(['/mnt/s', path.join(dir, 'sub')]);
      for (const [at, d] of mounts) await box.mount(at, { type: 'directory', handle: fakeDirHandle(d) });
      const sh = async (command: string) => {
        const r = await box.exec(command);
        return `${r.stdout}${r.stderr}[exit ${r.exitCode}]`;
      };
      // cp refuses the file itself; mv leaves it (just-bash's, by the identity stat gives); so does box.rename().
      assert.match(await sh('cp /mnt/x/a.txt /mnt/y/a.txt'), /are the same file\n\[exit 1\]$/);
      assert.equal(await sh('mv /mnt/x/b.txt /mnt/y/b.txt'), '[exit 0]');
      await box.rename('/mnt/y/c.txt', '/mnt/x/c.txt');
      // ... and so does a link into one of them.
      assert.equal(await sh('ln -s /mnt/y /tmp/to-y && mv /mnt/x/d.txt /tmp/to-y/d.txt'), '[exit 0]');
      const sub = inside ? '/mnt/s' : '/mnt/y/sub';
      assert.match(await sh(`cp ${sub}/e.txt /mnt/x/sub/e.txt`), /are the same file\n\[exit 1\]$/);
      assert.equal(await sh(`mv /mnt/x/sub/f.txt ${sub}/f.txt`), '[exit 0]');
      await box.rename(`${sub}/g.txt`, '/mnt/y/sub/g.txt');
      assert.deepEqual(files(dir), before);
      // Another file moves across them as across any two mounts.
      assert.equal(await sh(`mv /mnt/x/a.txt ${sub}/a2.txt`), '[exit 0]');
      await box.rename('/mnt/y/b.txt', '/mnt/x/sub/b2.txt');
      const { 'a.txt': a, 'b.txt': b, ...rest } = before;
      assert.deepEqual(files(dir), { ...rest, 'sub/a2.txt': a, 'sub/b2.txt': b });
      // One of them unmounted: the others go on as one.
      await box.unmount('/mnt/x');
      assert.match(await sh(`cp ${sub}/e.txt /mnt/y/sub/e.txt`), /are the same file\n\[exit 1\]$/);
      assert.deepEqual(files(dir), { ...rest, 'sub/a2.txt': a, 'sub/b2.txt': b });
    });
  }

  it('one directory mounted at more places: what one makes, moves or removes the others know at once', async () => {
    const dir = tempDir({ 'a.txt': 'a\n', 'c.txt': 'c\n', 'sub/s.txt': 's\n' });
    const box = await lite();
    for (const [at, d] of [['/mnt/x', dir], ['/mnt/y', dir], ['/mnt/s', path.join(dir, 'sub')]]) await box.mount(at, { type: 'directory', handle: fakeDirHandle(d) });
    const sh = async (command: string) => {
      const r = await box.exec(command);
      return `${r.stdout}${r.stderr}[exit ${r.exitCode}]`;
    };
    // Each has listed its directories (the clock stands still: no listing grows old).
    assert.equal(await sh('ls /mnt/y /mnt/y/sub /mnt/s /mnt/x > /dev/null'), '[exit 0]');
    // A file just made at one is the same file at the other: mv leaves it, cp refuses.
    assert.equal(await sh('echo new > /mnt/x/new.txt && mv /mnt/x/new.txt /mnt/y/new.txt && cat /mnt/y/new.txt'), 'new\n[exit 0]');
    assert.match(await sh('cp /mnt/x/new.txt /mnt/y/new.txt'), /are the same file\n\[exit 1\]$/);
    // ... so is one just renamed, and its old name is gone at the other.
    assert.equal(await sh('mv /mnt/x/a.txt /mnt/x/b.txt && mv /mnt/x/b.txt /mnt/y/b.txt && ls /mnt/y'), 'b.txt\nc.txt\nnew.txt\nsub\n[exit 0]');
    assert.match(await sh('cat /mnt/y/a.txt'), /No such file or directory\n\[exit 1\]$/);
    // ... in a directory inside, from either side, and through the API.
    assert.equal(await sh('echo in > /mnt/x/sub/in.txt && mv /mnt/x/sub/in.txt /mnt/s/in.txt && echo up > /mnt/s/up.txt && mv /mnt/s/up.txt /mnt/y/sub/up.txt && ls /mnt/s'), 'in.txt\ns.txt\nup.txt\n[exit 0]');
    await box.writeFile('/mnt/y/api.txt', 'api\n');
    await box.rename('/mnt/y/api.txt', '/mnt/x/api.txt');
    assert.deepEqual((await box.readDirectory('/mnt/x')).map((e) => e.name).sort(), ['api.txt', 'b.txt', 'c.txt', 'new.txt', 'sub']);
    // What one removes is gone at the others; a directory one makes can be written in at the others.
    assert.match(await sh('rm /mnt/y/c.txt /mnt/s/s.txt && cat /mnt/x/c.txt'), /No such file or directory\n\[exit 1\]$/);
    assert.equal(await sh('ls /mnt/x/sub && mkdir /mnt/s/d && echo deep > /mnt/y/sub/d/f.txt && cat /mnt/x/sub/d/f.txt'), 'in.txt\nup.txt\ndeep\n[exit 0]');
    assert.deepEqual(files(dir), { 'api.txt': 'api\n', 'b.txt': 'a\n', 'new.txt': 'new\n', 'sub/d/f.txt': 'deep\n', 'sub/in.txt': 'in\n', 'sub/up.txt': 'up\n' });
  });

  it('one directory mounted read-only and writable: the file itself is left, and each mount stays as it was mounted', async () => {
    const dir = tempDir({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const box = await lite();
    await box.mount('/mnt/w', { type: 'directory', handle: fakeDirHandle(dir) });
    await box.mount('/mnt/r', { type: 'directory', handle: fakeDirHandle(dir) }, { readOnly: true });
    await box.mount('/mnt/g', { type: 'directory', handle: fakeDirHandle(dir) }, { writable: 'granted' });
    const sh = async (command: string, writable?: string[]) => {
      const r = await box.exec(command, { writable });
      return `${r.stdout}${r.stderr}[exit ${r.exitCode}]`;
    };
    assert.match(await sh('cp /mnt/r/a.txt /mnt/w/a.txt'), /are the same file\n\[exit 1\]$/);
    assert.equal(await sh('mv /mnt/r/b.txt /mnt/w/b.txt; mv /mnt/w/a.txt /mnt/g/a.txt'), '[exit 0]');
    assert.match(await sh('echo x > /mnt/r/x.txt'), /Read-only file system\n\[exit 1\]$/);
    assert.match(await sh('echo x > /mnt/g/x.txt'), /Read-only file system\n\[exit 1\]$/);
    assert.equal(await sh('echo w > /mnt/w/w.txt && echo g > /mnt/g/g.txt', ['/mnt/g']), '[exit 0]');
    assert.deepEqual(files(dir), { 'a.txt': 'a\n', 'b.txt': 'b\n', 'g.txt': 'g\n', 'w.txt': 'w\n' });
  });
});

describe('lite box: symbolic links', () => {
  /** What the box has under `dirs`, as find lists it (a link by its name: find does not go into one). */
  const found = async (box: LiteBox, dirs: string): Promise<string[]> => (await box.exec(`find ${dirs} | sort`)).stdout.trim().split('\n');

  it('reads and changes what a link points to, through a link to a directory and through one to a file', async () => {
    const box = await lite();
    await box.createDirectory('/root/dir/sub', { recursive: true });
    await box.symlink('/root/dir', '/tmp/abs');
    await box.symlink('../root/dir/sub', '/tmp/rel');
    // The box's own calls.
    await box.writeFile('/tmp/abs/api.txt', 'page\n');
    await box.writeFile('/tmp/rel/deep/api.txt', 'deep\n');
    assert.equal(await box.readFile('/root/dir/api.txt', 'utf-8'), 'page\n');
    assert.equal(await box.readFile('/tmp/abs/sub/deep/api.txt', 'utf-8'), 'deep\n');
    assert.deepEqual((await box.readDirectory('/tmp/abs')).map((e) => e.name), ['api.txt', 'sub']);
    assert.deepEqual((await box.readDirectory('/tmp/abs/sub/deep')).map((e) => e.name), ['api.txt']);
    await box.createDirectory('/tmp/abs/made');
    await box.rename('/tmp/abs/api.txt', '/tmp/rel/moved.txt');
    await box.chmod('/tmp/rel/moved.txt', 0o600);
    assert.deepEqual([(await box.stat('/root/dir/sub/moved.txt')).mode, (await box.stat('/root/dir/made')).type], [0o600, 'directory']);
    await box.remove('/tmp/abs/made');
    assert.equal(await box.exists('/root/dir/made'), false);
    // The shell: redirections and the commands that change files.
    const r = await box.exec('cd /tmp && echo one > abs/sh.txt && echo two >> abs/sh.txt && mkdir abs/d && cp abs/sh.txt rel/copy.txt && mv abs/d rel/d2 && touch abs/t && ln -s sh.txt abs/l && cat abs/l rel/copy.txt && cd rel && pwd && ls');
    assert.deepEqual([r.exitCode, r.stderr, r.stdout], [0, '', 'one\ntwo\none\ntwo\n/tmp/rel\ncopy.txt\nd2\ndeep\nmoved.txt\n']);
    // A link to a file: what is written goes where it points, and it stays a link; one to nothing yet makes the file.
    await box.symlink('/root/dir/sh.txt', '/tmp/file');
    await box.symlink('/root/dir/later.txt', '/tmp/later');
    assert.equal(await box.exists('/tmp/later'), false);
    await box.writeFile('/tmp/file', 'through\n');
    await box.writeFile('/tmp/later', 'now\n');
    assert.equal((await box.exec('echo more >> /tmp/file; cat /root/dir/sh.txt /root/dir/later.txt')).stdout, 'through\nmore\nnow\n');
    assert.deepEqual((await box.readDirectory('/tmp')).map((e) => `${e.name} ${e.type}`), ['abs symlink', 'file symlink', 'later symlink', 'rel symlink']);
    // Every file is where it was put, once: none under the name it was written by.
    assert.deepEqual(await found(box, '/root/dir /tmp'), [
      '/root/dir',
      '/root/dir/l',
      '/root/dir/later.txt',
      '/root/dir/sh.txt',
      '/root/dir/sub',
      '/root/dir/sub/copy.txt',
      '/root/dir/sub/d2',
      '/root/dir/sub/deep',
      '/root/dir/sub/deep/api.txt',
      '/root/dir/sub/moved.txt',
      '/root/dir/t',
      '/tmp',
      '/tmp/abs',
      '/tmp/file',
      '/tmp/later',
      '/tmp/rel',
    ]);
    // cp without -r opens what it copies and what it writes over: a link gives way to its file at either end (a
    // relative one would point nowhere from where the copy is); with -r a link is copied as a link.
    const cp = await box.exec('cd /tmp && ln -s ../root/dir/sh.txt near && mkdir /root/cp && cp near /root/cp/copy.txt && cat /root/cp/copy.txt && echo new > new.txt && cp new.txt later && cat /root/dir/later.txt && cp -r near /root/cp/near && readlink later /root/cp/near');
    assert.deepEqual([cp.exitCode, cp.stderr, cp.stdout], [0, '', 'through\nmore\nnew\n/root/dir/later.txt\n../root/dir/sh.txt\n']);
    assert.deepEqual((await box.readDirectory('/root/cp')).map((e) => `${e.name} ${e.type}`), ['copy.txt file', 'near symlink']);
    // Removing or renaming a link takes the link, not what it points to.
    await box.remove('/tmp/abs');
    await box.rename('/tmp/rel', '/tmp/other');
    assert.equal(await box.readFile('/tmp/other/copy.txt', 'utf-8'), 'one\ntwo\n');
    assert.deepEqual([await box.exists('/tmp/abs'), await box.exists('/root/dir/sh.txt')], [false, true]);
    // Links in a circle.
    await box.symlink('/tmp/b', '/tmp/a');
    await box.symlink('/tmp/a', '/tmp/b');
    assert.equal(await failure(box.writeFile('/tmp/a/x', '')), 'H5BoxError ELOOP');
    assert.equal(await failure(box.readFile('/tmp/a')), 'H5BoxError ELOOP');
    assert.equal(await box.exists('/tmp/a'), false);
    assert.notEqual((await box.exec('echo x > /tmp/a/x')).exitCode, 0);
  });

  it('reaches a mounted directory through a link to it: what the handle has, and every change through the handle', async () => {
    const dir = tempDir({ 'a.txt': 'a\n', 'sub/b.txt': 'b\n' });
    const box = await lite();
    const calls = new Map<string, number>();
    await box.mount('/mnt/orders', { type: 'directory', handle: fakeDirHandle(dir, { calls }) });
    await box.symlink('/mnt/orders', '/tmp/link');
    await box.symlink('/mnt/orders/sub/b.txt', '/tmp/b');
    await box.symlink('link/sub', '/tmp/two');
    assert.equal(await box.readFile('/tmp/link/a.txt', 'utf-8'), 'a\n');
    assert.equal(await box.readFile('/tmp/two/b.txt', 'utf-8'), 'b\n');
    assert.deepEqual((await box.readDirectory('/tmp/link')).map((e) => `${e.name} ${e.type}`), ['a.txt file', 'sub directory']);
    assert.deepEqual([(await box.stat('/tmp/link')).type, (await box.stat('/tmp/b')).size], ['directory', 2]);
    // The box's own calls, then the shell's.
    await box.writeFile('/tmp/link/api.txt', 'page\n');
    await box.writeFile('/tmp/b', 'B\n');
    assert.deepEqual([hostText(dir, 'api.txt'), hostText(dir, 'sub/b.txt'), calls.get('createWritable')], ['page\n', 'B\n', 2]);
    const r = await box.exec('cd /tmp/link && pwd -P && ls && cat a.txt /tmp/two/b.txt && echo sh > sh.txt && echo more >> /tmp/b && mkdir d && mv sh.txt d/ && rm a.txt && ls /tmp/link /tmp/link/d');
    assert.deepEqual([r.exitCode, r.stderr, r.stdout], [0, '', '/mnt/orders\na.txt\napi.txt\nsub\na\nB\n/tmp/link:\napi.txt\nd\nsub\n\n/tmp/link/d:\nsh.txt\n']);
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).sort(), ['api.txt', 'd', path.join('d', 'sh.txt'), 'sub', path.join('sub', 'b.txt')]);
    assert.equal(hostText(dir, 'sub/b.txt'), 'B\nmore\n');
    // cp of a link to a file copies the file: into the mount, over a file of it through a link, and out of it.
    const cp = await box.exec('cp /tmp/b /tmp/link/copy.txt && cp /tmp/link/api.txt /tmp/b && cp /tmp/b /tmp/out.txt && cat /tmp/out.txt');
    assert.deepEqual([cp.exitCode, cp.stderr, cp.stdout], [0, '', 'page\n']);
    assert.deepEqual([hostText(dir, 'copy.txt'), hostText(dir, 'sub/b.txt'), (await box.stat('/tmp/out.txt')).type], ['B\nmore\n', 'page\n', 'file']);
    // With -r the link is copied as a link, which the mount does not hold.
    const linked = await box.exec('cp -r /tmp/b /tmp/link/b.link');
    assert.deepEqual([linked.exitCode, /EPERM/.test(linked.stderr), fs.existsSync(path.join(dir, 'b.link'))], [1, true, false], linked.stderr);
    // The mount holds no links, by whichever name.
    assert.equal(await failure(box.symlink('a.txt', '/tmp/link/l')), 'H5BoxError EPERM');
    // Nothing went into the memory the mount covers: unmounted, the links point at an empty directory.
    await box.unmount('/mnt/orders');
    assert.deepEqual(await found(box, '/mnt /tmp'), ['/mnt', '/mnt/orders', '/tmp', '/tmp/b', '/tmp/link', '/tmp/out.txt', '/tmp/two']);
    assert.equal(await failure(box.readFile('/tmp/link/api.txt')), 'H5BoxError ENOENT');
  });

  it('keeps a mount read-only, or in need of a grant, through a link to it; what the handle refuses is refused', async () => {
    const dir = tempDir({ 'a.txt': 'a\n' });
    const box = await lite();
    const calls = new Map<string, number>();
    let permission = 'granted';
    const handle = () => fakeDirHandle(dir, { calls, permission: (mode) => (mode === 'readwrite' ? permission : 'granted') });
    const changes = () => ['createWritable', 'createWritable(keep)', 'getFileHandle(create)', 'getDirectoryHandle(create)', 'removeEntry', 'move'].reduce((n, k) => n + (calls.get(k) ?? 0), 0);
    await box.mount('/mnt/ro', { type: 'directory', handle: handle() }, { readOnly: true });
    await box.mount('/mnt/g', { type: 'directory', handle: handle() }, { writable: 'granted' });
    await box.symlink('/mnt/ro', '/tmp/ro');
    await box.symlink('/mnt/g', '/tmp/g');
    await box.symlink('/mnt/g/a.txt', '/tmp/ga');
    // Read-only: by the box's own calls and by the shell.
    assert.equal(await failure(box.writeFile('/tmp/ro/n.txt', 'x')), 'H5BoxError EROFS');
    assert.equal(await failure(box.remove('/tmp/ro/a.txt')), 'H5BoxError EROFS');
    for (const command of ['echo x > /tmp/ro/n.txt', 'echo x >> /tmp/ro/a.txt', 'mkdir /tmp/ro/d', 'rm /tmp/ro/a.txt', 'cp /tmp/ro/a.txt /tmp/ro/c.txt', 'mv /tmp/ro/a.txt /tmp/ro/c.txt']) {
      const r = await box.exec(command);
      assert.notEqual(r.exitCode, 0, command);
      assert.match(r.stderr, /EROFS|[Rr]ead-only/, `${command}: ${r.stderr}`);
    }
    // In need of a grant: a command line without one is refused as on a read-only mount, by either link.
    for (const command of ['echo x > /tmp/g/n.txt', 'echo x >> /tmp/ga', ': > /tmp/ga', 'rm /tmp/g/a.txt', 'mkdir /tmp/g/d', 'cd /tmp/g && echo x > n.txt']) {
      const r = await box.exec(command);
      assert.notEqual(r.exitCode, 0, command);
      assert.match(r.stderr, /EROFS|[Rr]ead-only/, `${command}: ${r.stderr}`);
    }
    assert.equal((await box.exec('cat /tmp/ro/a.txt /tmp/g/a.txt /tmp/ga')).stdout, 'a\na\na\n');
    assert.deepEqual([changes(), fs.readdirSync(dir), hostText(dir, 'a.txt')], [0, ['a.txt'], 'a\n']);
    // With the grant, and the embedder's own calls.
    const granted = await box.exec('echo x > /tmp/g/n.txt && echo more >> /tmp/ga', { writable: ['/mnt/g'] });
    assert.equal(granted.exitCode, 0, granted.stderr);
    await box.writeFile('/tmp/g/api.txt', 'page\n');
    assert.deepEqual([hostText(dir, 'n.txt'), hostText(dir, 'a.txt'), hostText(dir, 'api.txt')], ['x\n', 'a\nmore\n', 'page\n']);
    // The handle's own word (the embedder asks its user there): EACCES, as on a full box.
    permission = 'denied';
    tick();
    assert.equal(await failure(box.writeFile('/tmp/g/refused.txt', 'x')), 'H5BoxError EACCES');
    assert.equal(fs.existsSync(path.join(dir, 'refused.txt')), false);
    // Nothing of all this is in the box's memory.
    assert.deepEqual(await found(box, '/tmp'), ['/tmp', '/tmp/g', '/tmp/ga', '/tmp/ro']);
  });

  it('mounts a directory where the path given leads, by whichever name it is then reached, granted or unmounted', async () => {
    const dir = tempDir({ 'a.txt': 'a\n' });
    const box = await lite();
    await box.createDirectory('/root/real');
    await box.symlink('/root/real', '/tmp/link');
    const info = await box.mount('/tmp/link/proj', { type: 'directory', handle: fakeDirHandle(dir) }, { writable: 'granted' });
    assert.deepEqual([info.path, info.files], ['/tmp/link/proj', 1]);
    assert.equal(await box.readFile('/tmp/link/proj/a.txt', 'utf-8'), 'a\n');
    assert.equal(await box.readFile('/root/real/proj/a.txt', 'utf-8'), 'a\n');
    // A grant names the mount by either name; without one, neither name changes it.
    assert.equal((await box.exec('echo x > /root/real/proj/n.txt', { writable: ['/tmp/link/proj'] })).exitCode, 0);
    assert.equal((await box.exec('echo y > /tmp/link/proj/m.txt', { writable: ['/root/real/proj'] })).exitCode, 0);
    for (const name of ['/tmp/link/proj', '/root/real/proj']) assert.match((await box.exec(`echo z > ${name}/z.txt`)).stderr, /Read-only/, name);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a.txt', 'm.txt', 'n.txt']);
    // The same place by its other name is taken; a link into the mount is inside it.
    assert.equal(await failure(box.mount('/root/real/proj', { type: 'directory', handle: fakeDirHandle(tempDir()) })), 'H5BoxError EBUSY');
    await box.symlink('/root/real/proj', '/tmp/in');
    assert.equal(await failure(box.mount('/tmp/in/sub', { type: 'directory', handle: fakeDirHandle(tempDir()) })), 'H5BoxError EOPNOTSUPP');
    await box.unmount('/root/real/proj');
    assert.deepEqual([await box.exists('/tmp/link/proj/a.txt'), await failure(box.unmount('/tmp/link/proj'))], [false, 'H5BoxError EINVAL']);
  });
});
