// A mount whose changes need a grant (box.mount's writable: 'granted', docs/local-dir.md), under Node: only
// the command a grant goes with (box.exec's, a shell session's run()) may change it, and only until it ends;
// what it leaves running may not, whatever way it tries (a descriptor it kept, a file it closes later, a
// shared mapping); reading is never refused, nor the embedder's own changes through the API. What reaches the
// storage is recorded where it lands, for two kinds: a directory of the host whose driver logs every change
// it is asked to make (written through at once), and a directory of the user's disk (dir-handle.ts, whose log
// has what changes the disk: a file's writes go there when it is written back, at its last close or as the
// grant ends).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import type { StorageSource } from '../../src/api/h5box.ts';
import type { ExtDriver, ExtHandle } from '../../src/kernel/fs/extfs.ts';
import { ShellSession } from '../../src/agent/shell.ts';
import { AgentToolkit } from '../../src/agent/toolkit.ts';
import { fakeDirHandle, type FakeOptions } from './dir-handle.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const NEEDS = !(hasApp('busybox') && hasApp('coreutils') && hasApp('bash')) && 'needs BusyBox, coreutils and bash (demo/apps)';
const PYTHON = hasApp('python3');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `inner`, noting in `log` every change it is asked to make ("create a.txt", "write a.txt@0+2", ...). */
function recording(inner: ExtDriver, log: string[]): ExtDriver {
  const note = (what: string, path: string[]): void => void log.push(`${what} ${path.join('/')}`);
  const handle = (h: ExtHandle, path: string[]): ExtHandle => ({
    ...h,
    write: (pos, data) => (note(`write@${pos}+${data.byteLength}`, path), h.write(pos, data)),
    truncate: (size) => (note(`truncate ${size}`, path), h.truncate(size)),
  });
  return {
    ...inner,
    open: async (path) => handle(await inner.open(path), path),
    create: (path) => (note('create', path), inner.create(path)),
    mkdir: (path) => (note('mkdir', path), inner.mkdir(path)),
    remove: (path, recursive) => (note('remove', path), inner.remove(path, recursive)),
    move: (from, to) => (note(`move ${from.join('/')} ->`, to), inner.move(from, to)),
  };
}

/** Files of a storage's directory, as "name" → contents ("name/" for a directory), sorted. */
function contents(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true }).sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))) {
    const rel = join(e.parentPath, e.name).slice(dir.length + 1);
    out[e.isDirectory() ? `${rel}/` : rel] = e.isDirectory() ? '' : readFileSync(join(dir, rel), 'utf8');
  }
  return out;
}

/** What a command may try on a mount, each on its own: name, command, and what it says without a grant. */
const TRIES: [string, string, RegExp?][] = [
  ['touch a new file', 'touch new.txt'],
  ['touch a file', 'touch a.txt'],
  ['touch -c -d', "touch -c -d '2020-01-01 00:00' a.txt"],
  ['>', 'echo one > b.txt'],
  ['>>', 'echo two >> b.txt'],
  ['> a new file', 'echo three > c.txt'],
  [': >', ': > e.txt'],
  ['exec 3>>', 'exec 3>> e.txt'],
  ['mkdir', 'mkdir d2'],
  ['rmdir', 'rmdir empty'],
  ['rm', 'rm gone.txt'],
  ['mv inside', 'mv m1.txt m2.txt'],
  ['mv in', 'mv /tmp/grant-in.txt in.txt'],
  ['mv out', 'mv out.txt /tmp/grant-out.txt'],
  ['ln', 'ln a.txt hard.txt'],
  ['ln -s', 'ln -s a.txt sym'],
  ['chmod', 'chmod 700 a.txt'],
  ['chown', 'chown 0:0 a.txt'],
  ['truncate', 'truncate -s 2 t.txt'],
  ['dd conv=notrunc', 'dd if=/tmp/grant-in2 of=dd.txt bs=1 count=2 conv=notrunc status=none'],
  ['cp', 'cp /tmp/grant-in2 cp.txt'],
  ['access(W_OK)', '/usr/bin/test -w a.txt', /^$/],
  ['a shared mapping and msync', '/opt/tests/gaps map mm.txt', /^map: open -30$/],
  ...(PYTHON
    ? ([
        ['os.replace', `python3 -c "import os; os.replace('r1.txt', 'r2.txt')"`],
        ["open(..., 'r+')", `python3 -c "f = open('w.txt', 'r+'); f.write('W'); f.close()"`],
      ] as [string, string][])
    : []),
];

/** The storage's directory before the tries. */
const BEFORE: Record<string, string> = {
  'a.txt': 'a\n',
  'b.txt': 'b\n',
  'dd.txt': 'dddd\n',
  'e.txt': 'eee\n',
  'empty/': '',
  'gone.txt': 'g\n',
  'm1.txt': 'm\n',
  'mm.txt': '0123456789abcdef',
  'out.txt': 'o\n',
  'r1.txt': 'r\n',
  'sub/': '',
  'sub/deep.txt': 'a needle\n',
  't.txt': 'tttt\n',
  'w.txt': 'www\n',
};

/** And after them, with a grant. */
const AFTER: Record<string, string> = {
  'a.txt': 'a\n',
  'b.txt': 'one\ntwo\n',
  'c.txt': 'three\n',
  'cp.txt': 'XYZ\n',
  'd2/': '',
  'dd.txt': 'XYdd\n',
  'e.txt': '',
  'in.txt': 'in\n',
  'm2.txt': 'm\n',
  'mm.txt': 'during aftercdef',
  'new.txt': '',
  'sub/': '',
  'sub/deep.txt': 'a needle\n',
  't.txt': 'tt',
  ...(PYTHON ? { 'r2.txt': 'r\n', 'w.txt': 'Www\n' } : { 'r1.txt': 'r\n', 'w.txt': 'www\n' }),
};

/** A script that runs each of TRIES in a subshell and says how it went: "== <n> <status>" after its output. */
const TRY_ALL = TRIES.map(([, command], n) => `( ${command} ) 2>&1; echo "== ${n} $?"`).join('\n');

/** TRY_ALL's output, by try: what it printed and its status. */
function outcomes(out: string): { name: string; said: string; status: number }[] {
  const parts = out.split(/^== (\d+) (\d+)$/m);
  const got: { name: string; said: string; status: number }[] = [];
  for (let i = 0; i + 2 < parts.length; i += 3) got.push({ name: TRIES[Number(parts[i + 1])][0], said: parts[i].trim(), status: Number(parts[i + 2]) });
  return got;
}

/** The background work of a command that ends before it (a server, a build left running): see the revoking test. */
const LEFT_RUNNING = `
p=$1
exec 5>"$p-late.txt"; echo during >&5
exec 6>>"$p-held.txt"; echo during >&6
printf 0123456789abcdef > "$p-map.txt"
/opt/tests/gaps map "$p-map.txt" "/tmp/$p-go" > "/tmp/$p-map.out" 2>&1 &
until grep -q during "/tmp/$p-map.out" 2>/dev/null; do sleep 0.02; done
touch "/tmp/$p-started"
until [ -e "/tmp/$p-go" ]; do sleep 0.02; done
{ echo after >&6; } 2>/dev/null || echo held >> "/tmp/$p-failed"
{ echo after >&5; } 2>/dev/null || echo late >> "/tmp/$p-failed"
exec 5>&- 6>&-
for i in 1 2 3; do { echo x >> "$p-loop.txt"; } 2>/dev/null || echo loop >> "/tmp/$p-failed"; done
wait
touch "/tmp/$p-done"
`;

describe('a mount whose changes need a grant (Node)', { skip: NEEDS }, () => {
  let box: H5Box;
  let kernel: Kernel;
  const temps: string[] = [];
  /** The logs of the host directories mounted, by directory. */
  const hostLogs = new Map<string, string[]>();

  before(async () => {
    ({ box, kernel } = bootH5Box());
    await mountImage(kernel, await rootfsImage(true));
    const open = kernel.platform.openStorage!;
    kernel.platform.openStorage = async (kind, location, readOnly) => {
      const driver = await open(kind, location, readOnly);
      const log = hostLogs.get(location);
      return log ? recording(driver, log) : driver;
    };
  });
  after(async () => {
    await box.shutdown();
    for (const d of temps) rmSync(d, { recursive: true, force: true });
  });

  /** A directory with `files` (BEFORE unless given), and the source to mount it: a host directory, or a handle of the user's disk. */
  const storage = (kind: 'host' | 'directory', files = BEFORE, options: FakeOptions = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-grant-'));
    temps.push(dir);
    for (const [name, data] of Object.entries(files)) {
      if (name.endsWith('/')) mkdirSync(join(dir, name), { recursive: true });
      else writeFileSync(join(dir, name), data);
    }
    const log: string[] = [];
    if (kind === 'host') hostLogs.set(dir, log);
    const source: StorageSource = kind === 'host' ? { type: 'host', directory: dir } : { type: 'directory', handle: fakeDirHandle(dir, { ...options, log }) };
    return { dir, log, source };
  };

  /** Waits for the processes of command `id` (a group: box.exec's pid, a session's `cmd`) to be gone. */
  const groupGone = async (id: number): Promise<void> => {
    for (const t0 = performance.now(); (await box.usage()).groups.some((g) => g.id === id); await sleep(20)) {
      if (performance.now() - t0 > 60_000) throw new Error(`command ${id} is still running`);
    }
  };

  /** Waits for `path` in the box to exist (what a background process does next). */
  const appears = async (path: string): Promise<void> => {
    for (const t0 = performance.now(); !(await box.exists(path)); await sleep(20)) {
      if (performance.now() - t0 > 60_000) throw new Error(`${path} did not appear`);
    }
  };

  for (const kind of ['host', 'directory'] as const) {
    describe(kind === 'host' ? 'a directory of the host (written through)' : "a directory of the user's disk (written back)", () => {
      it('refuses every change of a command without a grant (EROFS), and the storage hears of none', async () => {
        const at = `/mnt/no-${kind}`;
        const s = storage(kind);
        const info = await box.mount(at, s.source, { writable: 'granted', git: false });
        assert.equal(info.writable, 'granted');
        await box.writeFile('/tmp/grant-in.txt', 'in\n');
        await box.writeFile('/tmp/grant-in2', 'XYZ\n');
        const r = await box.exec(TRY_ALL, { cwd: at });
        const got = outcomes(r.stdout);
        assert.equal(got.length, TRIES.length, r.stdout + r.stderr);
        for (const [i, o] of got.entries()) {
          assert.notEqual(o.status, 0, `${o.name}: ${o.said}`);
          assert.match(o.said, TRIES[i][2] ?? /Read-only file system/, o.name);
        }
        // A session's command without a grant: the same, the shell's own redirections too.
        const sh = await ShellSession.start(box, { cwd: at });
        const rs = await sh.run('echo x > s.txt; mkdir s; echo $?');
        assert.equal((rs.output.match(/Read-only file system/g) ?? []).length, 2, rs.output);
        await sh.close();
        // Reading is never refused.
        const read = await box.exec('cat a.txt sub/deep.txt && ls && grep -r needle .', { cwd: at });
        const top = Object.keys(BEFORE).filter((n) => !n.slice(0, -1).includes('/')).map((n) => n.replace(/\/$/, ''));
        assert.equal(read.stdout, `a\na needle\n${top.sort().join('\n')}\n./sub/deep.txt:a needle\n`);
        assert.deepEqual(s.log, []);
        assert.deepEqual(contents(s.dir), BEFORE);
        await box.unmount(at);
      });

      it('lets the command with the grant make each of those changes, which the storage then has', async () => {
        const at = `/mnt/yes-${kind}`;
        const s = storage(kind);
        await box.mount(at, s.source, { writable: 'granted', git: false });
        await box.writeFile('/tmp/grant-in.txt', 'in\n');
        await box.writeFile('/tmp/grant-in2', 'XYZ\n');
        const r = await box.exec(TRY_ALL, { cwd: at, writable: [at] });
        for (const o of outcomes(r.stdout)) {
          assert.doesNotMatch(o.said, /Read-only/, o.name);
          if (o.name === 'ln') assert.match(o.said, /Operation not permitted/); // no hard links (as vfat)
          else if (o.name === 'ln -s' && kind === 'host') assert.match(o.said, /Operation not permitted/);
          else if (o.name === 'a shared mapping and msync') assert.equal(o.said, 'map: during\nmap: msync 0\nmap: munmap 0');
          else assert.equal(o.status, 0, `${o.name}: ${o.said}`);
        }
        assert.deepEqual(contents(s.dir), AFTER);
        assert.notDeepEqual(s.log, []);
        await box.unmount(at);
      });

      it('takes the grant back as the command ends: what it left running changes nothing more, and what it wrote is there by then', async () => {
        const at = `/mnt/ends-${kind}`;
        const s = storage(kind, {});
        await box.mount(at, s.source, { writable: 'granted' });
        await box.writeFile('/tmp/grant-bg.sh', LEFT_RUNNING);
        const sh = await ShellSession.start(box, { cwd: at });
        // Each leaves LEFT_RUNNING behind: a background job of a session's command, of box.exec's, one in a session of
        // its own (setsid), one left to init (a double fork).
        const runs: [string, (p: string) => Promise<{ cmd?: number; pid?: number }>][] = [
          ['run', (p) => sh.run(`sh /tmp/grant-bg.sh ${p} & until [ -e /tmp/${p}-started ]; do sleep 0.02; done`, { writable: [at] })],
          ['exec', (p) => box.exec(`sh /tmp/grant-bg.sh ${p} & until [ -e /tmp/${p}-started ]; do sleep 0.02; done`, { cwd: at, writable: [at] })],
          ['setsid', (p) => box.exec(`setsid sh /tmp/grant-bg.sh ${p} & until [ -e /tmp/${p}-started ]; do sleep 0.02; done`, { cwd: at, writable: [at] })],
          ['orphan', (p) => box.exec(`(sh /tmp/grant-bg.sh ${p} &); until [ -e /tmp/${p}-started ]; do sleep 0.02; done`, { cwd: at, writable: [at] })],
        ];
        for (const [how, run] of runs) {
          const p = `${kind}-${how}`;
          const r = await run(p);
          // Settled: what it wrote under the grant is on the storage, the mapping's too.
          const settled = contents(s.dir);
          assert.equal(settled[`${p}-late.txt`], 'during\n', p);
          assert.equal(settled[`${p}-held.txt`], 'during\n', p);
          assert.equal(settled[`${p}-map.txt`], 'during6789abcdef', p);
          const logged = s.log.length;
          await box.writeFile(`/tmp/${p}-go`, '');
          await appears(`/tmp/${p}-done`);
          // A descriptor it kept, a file it closes now, opening again to append, a shared mapping: all refused.
          assert.equal(await box.readFile(`/tmp/${p}-failed`, 'utf-8'), 'held\nlate\nloop\nloop\nloop\n', p);
          assert.equal(await box.readFile(`/tmp/${p}-map.out`, 'utf-8'), 'map: during\nmap: msync -30\nmap: munmap 0\n', p);
          assert.deepEqual(s.log.slice(logged), [], p);
          assert.deepEqual(contents(s.dir), settled, p);
          await groupGone(r.cmd ?? r.pid!);
        }
        await sh.close();
        await box.unmount(at);
      });

      it('has what the command itself left open, or mapped, when it exits on the storage as it settles', async () => {
        const at = `/mnt/exits-${kind}`;
        const s = storage(kind, { 'k.txt': '0123456789abcdef' });
        await box.mount(at, s.source, { writable: 'granted' });
        // Its exit closes the descriptor, whose writes the storage may only get then.
        for (let i = 0; i < 5; i++) {
          const r = await box.exec(`exec 3>open-${i}.txt; echo leader >&3`, { cwd: at, writable: [at] });
          assert.equal(r.exitCode, 0, r.stderr);
          assert.equal(contents(s.dir)[`open-${i}.txt`], 'leader\n', `round ${i}`);
        }
        // Killed with a shared mapping written and not synced: its exit writes it back, under the grant.
        let said = '';
        const run = box.exec(['/opt/tests/gaps', 'map', 'k.txt', '/tmp/never'], { cwd: at, writable: [at], onStdout: (d) => (said += new TextDecoder().decode(d)) });
        while (!said.includes('during')) await sleep(20);
        const pid = (await box.processes()).find((p) => p.argv[0] === 'gaps' && p.argv[1] === 'map')!.pid;
        await box.kill(pid, 9);
        assert.equal((await run).signal, 'SIGKILL');
        assert.equal(contents(s.dir)['k.txt'], 'during6789abcdef');
        await box.unmount(at);
      });

      it("counts the session shell's builtins and redirections while its command runs, and no longer, whoever holds the descriptor", async () => {
        const at = `/mnt/shell-${kind}`;
        const s = storage(kind, {});
        await box.mount(at, s.source, { writable: 'granted' });
        const sh = await ShellSession.start(box, { cwd: at });
        const r1 = await sh.run('echo a > s1.txt; : > s2.txt; exec 3>c.txt; echo first >&3; echo ok', { writable: [at] });
        assert.equal(r1.output, 'ok\n');
        assert.deepEqual(contents(s.dir), { 'c.txt': 'first\n', 's1.txt': 'a\n', 's2.txt': '' });
        const logged = s.log.length;
        const r2 = await sh.run("echo b > s3.txt; echo second >&3; sh -c 'echo third >&3'; cat c.txt");
        assert.equal((r2.output.match(/Read-only file system/g) ?? []).length, 3, r2.output);
        assert.match(r2.output, /first\n$/);
        assert.deepEqual(s.log.slice(logged), []);
        // The next command with a grant: the shell's descriptor writes again.
        const r3 = await sh.run('echo again >&3; exec 3>&-', { writable: [at] });
        assert.equal(r3.output, '');
        assert.deepEqual(contents(s.dir), { 'c.txt': 'first\nagain\n', 's1.txt': 'a\n', 's2.txt': '' });
        await sh.close();
        await box.unmount(at);
      });
    });
  }

  it('keeps commands apart: two sessions, a session and box.exec, and two grants of one mount', async () => {
    const at = '/mnt/apart';
    const s = storage('directory', {});
    await box.mount(at, s.source, { writable: 'granted' });
    const write = (name: string) => `n=0; for i in 1 2 3 4 5; do { echo $i >> ${name}; } 2>/dev/null || n=$((n+1)); sleep 0.02; done; echo refused $n`;
    const a = await ShellSession.start(box, { cwd: at });
    const b = await ShellSession.start(box, { cwd: at });
    const [ra, rb] = await Promise.all([a.run(write('a.txt'), { writable: [at] }), b.run(write('b.txt'))]);
    assert.deepEqual([ra.output, rb.output], ['refused 0\n', 'refused 5\n']);
    const [rc, rd] = await Promise.all([a.run(write('c.txt')), box.exec(write('d.txt'), { cwd: at, writable: [at] })]);
    assert.deepEqual([rc.output, rd.stdout], ['refused 5\n', 'refused 0\n']);
    const [re, rf] = await Promise.all([b.run(write('e.txt'), { writable: [at] }), box.exec(write('f.txt'), { cwd: at })]);
    assert.deepEqual([re.output, rf.stdout], ['refused 0\n', 'refused 5\n']);
    // One mount granted to two commands at once: the one that ends first takes only its own grant back.
    const long = box.exec('echo a >> long.txt; until [ -e /tmp/apart-go ]; do sleep 0.02; done; echo b >> long.txt', { cwd: at, writable: [at] });
    await appears(`${at}/long.txt`);
    assert.equal((await box.exec('echo short > short.txt', { cwd: at, writable: [at] })).exitCode, 0);
    await box.writeFile('/tmp/apart-go', '');
    const rl = await long;
    assert.equal(rl.exitCode, 0, rl.stderr);
    const five = '1\n2\n3\n4\n5\n';
    assert.deepEqual(contents(s.dir), { 'a.txt': five, 'd.txt': five, 'e.txt': five, 'long.txt': 'a\nb\n', 'short.txt': 'short\n' });
    await a.close();
    await b.close();
    await box.unmount(at);
  });

  it('never refuses reading: a server on the mount, with no grant, serves it through its portal', async () => {
    const at = '/mnt/served';
    const s = storage('directory', { 'index.html': '<p>from the disk</p>\n' });
    await box.mount(at, s.source, { writable: 'granted' });
    const portals: number[] = [];
    box.portalUrl = (port) => `http://box.test/${port}/`;
    box.onPortal((p) => portals.push(p.port));
    const server = box.run('/usr/sbin/httpd', ['-f', '-p', '8093', '-h', at]);
    for (let i = 0; i < 500 && !portals.includes(8093); i++) await sleep(20);
    const res = await box.fetch(8093, { path: '/index.html' });
    assert.equal(res.status, 200);
    assert.equal(new TextDecoder().decode(res.body), '<p>from the disk</p>\n');
    await server.kill();
    await groupGone(await server.started);
    assert.deepEqual(s.log, []);
    await box.unmount(at);
  });

  it("lets the embedder change it through the API, and the kernel's git read the index without a change", async () => {
    const at = '/mnt/api';
    const s = storage('directory', { 'run.sh': '#!/bin/sh\necho ran\n' });
    // maintenance.auto=false: git commit would otherwise start `git maintenance run --auto` (in the background on newer Git),
    // whose maintenance.lock can show up in or vanish from the directory compared below.
    const git = (...args: string[]) => execFileSync('git', ['-C', s.dir, '-c', 'maintenance.auto=false', ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.email=t@h5box.test', '-c', 'user.name=t', '-c', 'core.filemode=true', 'add', 'run.sh');
    git('update-index', '--chmod=+x', 'run.sh');
    git('-c', 'user.email=t@h5box.test', '-c', 'user.name=t', 'commit', '-qm', 'one');
    const disk = contents(s.dir);
    // Mounting reads the index with the box's git (helpers have no grants, nor need one): nothing changes.
    await box.mount(at, s.source, { writable: 'granted' });
    assert.equal((await box.stat(`${at}/run.sh`)).mode & 0o777, 0o755);
    assert.deepEqual(await box.readGitIndex(at), { executables: 1, links: 0 });
    assert.deepEqual(s.log, []);
    assert.deepEqual(contents(s.dir), disk);
    // The embedder's own calls, and the agent's file tools that make them.
    await box.writeFile(`${at}/api.txt`, 'from the page\n');
    await box.createDirectory(`${at}/made`);
    await box.rename(`${at}/api.txt`, `${at}/made/api.txt`);
    await new AgentToolkit(box).files.write(`${at}/tool.txt`, 'from a tool\n');
    await box.remove(`${at}/run.sh`);
    const after = contents(s.dir);
    assert.equal(after['made/api.txt'], 'from the page\n');
    assert.equal(after['tool.txt'], 'from a tool\n');
    assert.equal(after['run.sh'], undefined);
    await box.unmount(at);
  });

  it('refuses a grant that names no mount, and readOnly with granted; ignores a grant a mount needs not; a mount made later is not in it', async () => {
    const s = storage('host', {});
    const code = (p: Promise<unknown>) => p.then(() => 'resolved', (err) => err.code);
    assert.equal(await code(box.mount('/mnt/bad', s.source, { readOnly: true, writable: 'granted' })), 'EINVAL');
    assert.equal(await code(box.mount('/mnt/bad', s.source, { writable: 'sometimes' as never })), 'EINVAL');
    await box.mount('/mnt/free', s.source);
    assert.equal((await box.exec('echo x > /mnt/free/x.txt', { writable: ['/mnt/free'] })).exitCode, 0);
    assert.equal(await code(box.exec('true', { writable: ['/tmp'] })), 'EINVAL');
    assert.equal(await code(box.exec('true', { writable: ['/mnt/free/nothing'] })), 'EINVAL');
    const sh = await ShellSession.start(box);
    assert.equal(await code(sh.run('true', { writable: ['/tmp'] })), 'EINVAL');
    assert.equal((await sh.run('echo still here')).output, 'still here\n');
    await sh.close();
    await box.unmount('/mnt/free');
    // Unmounted while the command runs and mounted again: the new mount is not in its grant.
    const old = storage('host', {});
    const fresh = storage('host', {});
    await box.mount('/mnt/again', old.source, { writable: 'granted' });
    const r = box.exec('touch /tmp/again-started; until [ -e /tmp/again-go ]; do sleep 0.02; done; echo x > /mnt/again/x.txt', { writable: ['/mnt/again'] });
    await appears('/tmp/again-started');
    await box.unmount('/mnt/again');
    await box.mount('/mnt/again', fresh.source, { writable: 'granted' });
    await box.writeFile('/tmp/again-go', '');
    assert.match((await r).stderr, /Read-only file system/);
    assert.deepEqual([old.log, fresh.log], [[], []]);
    await box.unmount('/mnt/again');
  });

  it('says what it wrote under the grant and could not be written back as the grant ended', async () => {
    const at = '/mnt/refusing';
    const s = storage('directory', { 'bad.txt': 'old\n' }, { refuse: (p) => (p.endsWith('bad.txt') ? 'NotAllowedError' : undefined) });
    await box.mount(at, s.source, { writable: 'granted' });
    const keep = (p: string) => `(exec 3>>bad.txt; echo new >&3; touch /tmp/${p}-held; until [ -e /tmp/${p}-go ]; do sleep 0.02; done) & until [ -e /tmp/${p}-held ]; do sleep 0.02; done`;
    const r = await box.exec(keep('wb1'), { cwd: at, writable: [at] });
    assert.deepEqual(r.writeBackErrors?.map((e) => e.replace(/: .*/, '')), [`${at}/bad.txt`]);
    assert.match(r.writeBackErrors![0], /EACCES/);
    const sh = await ShellSession.start(box, { cwd: at });
    const rs = await sh.run(keep('wb2'), { writable: [at] });
    assert.deepEqual(rs.writeBackErrors?.map((e) => e.replace(/: .*/, '')), [`${at}/bad.txt`]);
    // The bash tool of the agent kit, given the grant by the embedder: the model reads that it was not saved.
    const kit = new AgentToolkit(box, { cwd: at });
    const out = await kit.bash(keep('wb3'), { writable: [at] });
    assert.equal(out.isError, true);
    assert.match(out.content, new RegExp(`^What the command wrote to ${at}/bad\\.txt could not be saved: EACCES`, 'm'));
    for (const p of ['wb1', 'wb2', 'wb3']) await box.writeFile(`/tmp/${p}-go`, '');
    await groupGone(r.pid);
    await groupGone(rs.cmd!);
    await sh.close();
    await kit.close();
    assert.equal(readFileSync(join(s.dir, 'bad.txt'), 'utf8'), 'old\n');
    await box.unmount(at);
  });

  it('takes the grant back when the session cannot run the command it was given for', async () => {
    const at = '/mnt/unstarted';
    const s = storage('host', {});
    await box.mount(at, s.source, { writable: 'granted' });
    const sh = await ShellSession.start(box, { cwd: at, stateDir: '/tmp/unstarted-state' });
    // What a command without a grant can leave behind: a handler in the shell that changes the mount, and no place
    // for the session to put the next command (which is then granted, and cannot be run).
    const first = await sh.run(
      `trap '{ echo late > ${at}/late.txt; } 2> /tmp/unstarted-err; touch /tmp/unstarted-ran' USR1; ` +
        'for d in /tmp/unstarted-state/*/; do rm -f "$d/cmd.sh"; mkdir "$d/cmd.sh"; done; echo $$',
    );
    assert.equal(first.exitCode, 0, first.output);
    const shell = Number(first.output);
    await assert.rejects(sh.run('echo granted > g.txt', { writable: [at] }), { code: 'EISDIR' });
    // The shell, idle, runs the handler: the grant of the command that was not run is not its own.
    await box.kill(shell, 10);
    await appears('/tmp/unstarted-ran');
    assert.match(await box.readFile('/tmp/unstarted-err', 'utf-8'), /Read-only file system/);
    assert.deepEqual([s.log, contents(s.dir)], [[], {}]);
    await sh.close();
    await box.unmount(at);
  });
});

describe('a mount whose changes need a grant, in the audit record (Node)', { skip: NEEDS }, () => {
  it("names the grants of a command in its 'command' event", async () => {
    const { box, kernel } = bootH5Box({ audit: true });
    await mountImage(kernel, await rootfsImage(true));
    const dir = mkdtempSync(join(tmpdir(), 'h5box-grant-'));
    try {
      await box.mount('/mnt/audited', { type: 'host', directory: dir }, { writable: 'granted' });
      await box.mount('/mnt/plain', { type: 'host', directory: dir });
      const r = await box.exec('echo x > /mnt/audited/x.txt', { writable: ['/mnt/audited', '/mnt/plain'] });
      const sh = await ShellSession.start(box);
      await sh.run('echo y > /mnt/audited/y.txt', { writable: ['/mnt/audited'] });
      await sh.close();
      const events = (await box.audit.read()).events.filter((e) => e.type === 'command' && 'writable' in e);
      assert.deepEqual(
        events.map((e) => ({ kind: (e as { kind: string }).kind, writable: (e as { writable: string[] }).writable, own: e.cmd === r.pid })),
        [
          { kind: 'process', writable: ['/mnt/audited'], own: true },
          { kind: 'shell', writable: ['/mnt/audited'], own: false },
        ],
      );
    } finally {
      await box.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
