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
import { dirClock, READ_MAX } from '../../src/lite/dirfs.ts';
import { serveLite } from '../../src/lite/service.ts';
import { RECHECK_MS } from '../../src/shared/dir-access.ts';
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
});
