// Snapshots under Node with real programs (docs/snapshots.md): a git project
// rolled back after a failed attempt, what happens to processes and to an
// agent's shell, and boxes started from an exported snapshot.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, MemoryPersistStore, type H5Box } from '../../src/node/index.ts';
import { ShellSession } from '../../src/agent/shell.ts';
import { AgentToolkit, type Toolkit } from '../../src/agent/toolkit.ts';
import { runTool } from '../../src/agent/generic.ts';
import { serveToolkit } from '../../src/agent/remote/serve.ts';
import { ToolkitHub } from '../../src/agent/remote/client.ts';
import { memoryTransports } from '../../src/agent/remote/transport.ts';
import { openImage, BlobSource, type ImageEntry } from '../../src/kernel/fs/image.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { APPS_DIR, hasApp, rootfsImage } from './helpers.ts';

const READY = hasApp('busybox') && hasApp('git');
const NEEDS = { skip: !READY && 'needs demo/apps (busybox, git)' };
const GIT_ENV = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' };

async function bootBox(snapshot?: Blob, fetchNet = false): Promise<H5Box> {
  // A fetch network that never answers: what matters here is the bundle it extends at boot.
  const { box, kernel } = bootH5Box(fetchNet ? { network: { fetch: { fetch: () => Promise.reject(new Error('offline')) } } } : {});
  await mountImage(kernel, await rootfsImage(true));
  if (snapshot) await box.mountImage(snapshot);
  return box;
}

async function sh(box: H5Box, cmd: string): Promise<string> {
  const r = await box.exec(cmd, { env: GIT_ENV, timeoutMs: 60000 });
  assert.equal(r.exitCode, 0, `${cmd}\n${r.stderr}`);
  return r.stdout;
}

/** Names and contents under a directory, as find and md5sum see them. */
const tree = (box: H5Box, dir: string) => sh(box, `cd ${dir} && find . | sort && find . -type f | sort | xargs md5sum && ls -ln . | sed 1d`);

describe('snapshots with real programs', () => {
  let box: H5Box;
  before(async () => {
    if (!READY) return;
    box = await bootBox();
    await sh(
      box,
      'mkdir -p /root/project/src && cd /root/project && for i in 1 2 3; do echo "file $i" > src/f$i.txt; done && ' +
        'ln -s src/f1.txt link && chmod 600 src/f2.txt && git init -q && git add -A && git commit -qm init',
    );
  });
  after(() => box?.shutdown());

  it('goes back after a failed attempt: files, git, a removed tree, a new branch', NEEDS, async () => {
    const before = await tree(box, '/root/project');
    const cp = await box.snapshot();
    assert.ok(cp.inodes > 100 && cp.recorded === cp.inodes, JSON.stringify(cp));
    await sh(box, 'cd /root/project && git checkout -q -b attempt && rm -rf src && echo broken > main.txt && git add -A && git commit -qm broken');
    assert.notEqual(await tree(box, '/root/project'), before);
    const r = await box.restoreSnapshot(cp.id);
    assert.ok(r.changed > 0);
    assert.equal(await tree(box, '/root/project'), before);
    assert.equal(await sh(box, 'cd /root/project && git branch --list && git status --short && git log --oneline | wc -l'), '* master\n1\n');
    await box.dropSnapshot(cp.id);
    assert.deepEqual(await box.listSnapshots(), []);
  });

  it('ends processes by default; with processes: keep they run on and see the restored files', NEEDS, async () => {
    await box.writeFile('/root/state', 'old\n');
    const cp = await box.snapshot();
    await box.writeFile('/root/state', 'new\n');
    const sleeper = box.run('/bin/sleep', ['60']);
    await sleeper.started;
    const r = await box.restoreSnapshot(cp.id);
    // Others too, such as the detached git maintenance a commit may leave running.
    assert.ok(r.killed.includes(sleeper.pid!), JSON.stringify(r.killed));
    assert.deepEqual(await sleeper.exited, { code: null, signal: 9 });

    await box.writeFile('/root/state', 'newer\n');
    let out = '';
    const reader = box.run('/bin/sh', ['-c', 'cd /root && while :; do cat state; sleep 0.05; done'], {
      onStdout: (d) => (out += new TextDecoder().decode(d)),
    });
    while (!out.includes('newer')) await new Promise((r) => setTimeout(r, 20));
    const kept = await box.restoreSnapshot(cp.id, { processes: 'keep' });
    assert.deepEqual(kept.killed, []);
    const mark = out.length;
    while (!out.slice(mark).includes('old')) await new Promise((r) => setTimeout(r, 20));
    await reader.kill(9);
    await box.dropSnapshot(cp.id);
  });

  it("gives an agent's shell back in its directory with its exported variables", NEEDS, async () => {
    const shell = await ShellSession.start(box, { cwd: '/root' });
    try {
      await shell.run('cd /root/project/src && export STEP=two && NOT_EXPORTED=x');
      const cp = await box.snapshot();
      await shell.run('touch made-later');
      await box.restoreSnapshot(cp.id);
      const r = await shell.run('pwd; echo "$STEP/$NOT_EXPORTED"; ls made-later 2>&1 | head -1', { timeoutMs: 10000 });
      assert.match(r.restarted ?? '', /new shell was started in \/root\/project\/src with the exported variables/);
      assert.match(r.output, /^\/root\/project\/src\ntwo\/\n.*No such file/);
      await box.dropSnapshot(cp.id);
    } finally {
      await shell.close();
    }
  });

  it("gives a model checkpoints, in the box's page and across a connection (snapshot.take, snapshot.restore)", NEEDS, async () => {
    const options = { cwd: '/root/project', env: GIT_ENV, checkpoints: true };
    for (const remote of [false, true]) {
      const local = new AgentToolkit(box, options);
      let kit: Toolkit = local;
      let close = () => local.close();
      if (remote) {
        const hub = new ToolkitHub({ authenticate: () => 'run', toolkit: options });
        const page = serveToolkit(local, () => {
          const [a, b] = memoryTransports();
          void hub.accept(b).catch(() => {});
          return a;
        });
        kit = await hub.toolkit('run');
        close = async () => {
          await kit.close();
          await page.close();
        };
      }
      try {
        const text = async (name: string, args: object) => {
          const r = await runTool(kit, name, args);
          assert.equal(r.isError, false, r.content);
          return r.content;
        };
        await text('bash', { command: 'export STAGE=before; cd src; sleep 300 > /dev/null 2>&1 &' });
        const saved = await text('checkpoint', { label: 'three files' });
        const id = Number(/^Checkpoint (\d+) saved/.exec(saved)?.[1]);
        await text('bash', { command: 'cd .. && rm -rf src && git checkout -q -b wrong && echo x > x && git add x && git commit -qm x' });
        const back = await text('restore_checkpoint', { id });
        assert.match(back, new RegExp(`^The files of the sandbox are back as they were at checkpoint ${id} \\(three files\\): \\d+ change\\(s\\) undone\\.\nEvery process in the sandbox was ended \\(\\d+\\)`));
        // The shell comes back where it last was, with what it exported; the background sleep is gone.
        const after = await text('bash', { command: 'pwd; echo $STAGE; ls src; git branch --show-current; pgrep sleep || echo none' });
        assert.match(after, /^\/root\/project\nbefore\nf1.txt\nf2.txt\nf3.txt\nmaster\nnone\nNote: .*new shell was started in \/root\/project with the exported variables/s);
        assert.deepEqual((await kit.checkpoints()).map((c) => c.id), [id]);
        await kit.dropCheckpoint(id);
      } finally {
        await close();
      }
    }
  });

  it('leaves /tmp, /run and mounts alone, and keeps them out of an export', NEEDS, async () => {
    await box.writeFile('/tmp/scratch', 'tmp');
    await box.createDirectory('/run/h5box/tls', { recursive: true });
    await box.writeFile('/run/h5box/fetch-ca.crt', 'not for keeping');
    const cp = await box.snapshot();
    await box.writeFile('/tmp/scratch', 'tmp 2');
    await box.restoreSnapshot(cp.id);
    assert.equal(await box.readFile('/tmp/scratch', 'utf-8'), 'tmp 2');
    const { blob } = await box.exportSnapshot(cp.id);
    const { root } = await openImage(new BlobSource(blob));
    const names = (root.c ?? []).map((e: ImageEntry) => e.n);
    assert.ok(!names.includes('tmp') && !names.includes('run') && !names.includes('dev') && !names.includes('proc'), names.join(' '));
    await box.dropSnapshot(cp.id);
  });

  it("leaves the certificate bundle the fetch network extends alone: not rolled back, not exported, no whiteout for the image's", NEEDS, async () => {
    const BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
    if (!existsSync(join(APPS_DIR, 'ca-certificates.crt'))) return;
    // The image's bundle, as a box without the fetch network has it.
    const original = await box.readFile(BUNDLE, 'utf-8');
    const authority = async (b: H5Box) => (await b.readFile('/run/h5box/fetch-ca.crt', 'utf-8')).split('\n')[1];
    const a = await bootBox(undefined, true);
    try {
      // Before the first program: this boot's authority joins the image's bundle, in a file marked volatile.
      await sh(a, 'true');
      const mine = await authority(a);
      const extended = await a.readFile(BUNDLE, 'utf-8');
      assert.ok(extended.startsWith(original) && extended.includes(mine));
      await a.writeFile('/root/kept', 'before\n');
      const cp = await a.snapshot();
      await sh(a, `echo after > /root/kept && echo '# appended' >> ${BUNDLE}`);
      await a.restoreSnapshot(cp.id);
      assert.equal(await a.readFile('/root/kept', 'utf-8'), 'before\n');
      assert.equal(await a.readFile(BUNDLE, 'utf-8'), `${extended}# appended\n`, 'the bundle is not rolled back');

      const { blob } = await a.exportSnapshot(cp.id);
      // Neither the bundle nor a whiteout for the image's: nothing at its path in the layer.
      const { root } = await openImage(new BlobSource(blob));
      let at: ImageEntry | undefined = root;
      for (const name of BUNDLE.slice(1).split('/')) at = at?.c?.find((e: ImageEntry) => e.n === name);
      assert.equal(at, undefined, JSON.stringify(at));
      // Booted from it: the image's bundle, without the network and with this boot's authority only.
      const plain = await bootBox(blob);
      const again = await bootBox(blob, true);
      try {
        assert.equal(await plain.readFile('/root/kept', 'utf-8'), 'before\n');
        assert.equal(await plain.readFile(BUNDLE, 'utf-8'), original);
        await sh(again, 'true');
        const bundle = await again.readFile(BUNDLE, 'utf-8');
        const theirs = await authority(again);
        assert.ok(bundle.startsWith(original) && bundle.includes(theirs) && !bundle.includes(mine) && !bundle.includes('# appended'));
      } finally {
        plain.shutdown();
        again.shutdown();
      }
      await a.dropSnapshot(cp.id);
    } finally {
      a.shutdown();
    }
  });

  it('starts other boxes from an export, each with its own changes', NEEDS, async () => {
    const expected = await tree(box, '/root/project');
    for (const compress of [true, false]) {
      const { blob } = await box.exportSnapshot(null, { compress });
      const a = await bootBox(blob);
      const b = await bootBox(blob);
      try {
        assert.equal(await tree(a, '/root/project'), expected);
        assert.equal(await sh(a, 'cd /root/project && git status --short && git log --oneline | wc -l'), '1\n');
        await sh(a, 'cd /root/project && echo only-a > src/f1.txt && git commit -qam a');
        assert.equal(await tree(b, '/root/project'), expected, 'a clone does not see another clone');
        assert.equal(await tree(box, '/root/project'), expected, 'nor the box it came from');
        // The kernel's own files are each box's: not carried by the snapshot.
        assert.equal(await a.readFile('/etc/hostname', 'utf-8'), 'h5box\n');
      } finally {
        a.shutdown();
        b.shutdown();
      }
    }
  });

  it('clones: the same images below, this box as it is now over them, then each on its own', NEEDS, async () => {
    await box.writeFile('/root/unsaved', 'not in any snapshot\n');
    const expected = await tree(box, '/root');
    const clone = await box.clone({ hostname: 'clone' });
    try {
      assert.equal(await tree(clone, '/root'), expected);
      assert.equal(await clone.readFile('/etc/hostname', 'utf-8'), 'clone\n', 'boot options of its own');
      await sh(clone, 'cd /root/project && git checkout -q -b in-clone && echo c > src/f1.txt && git commit -qam c');
      await clone.writeFile('/root/unsaved', 'changed in the clone\n');
      assert.equal(await tree(box, '/root'), expected);
      const again = await clone.clone();
      try {
        assert.equal(await sh(again, 'cd /root/project && git branch --show-current && cat /root/unsaved'), 'in-clone\nchanged in the clone\n');
      } finally {
        again.shutdown();
      }
    } finally {
      clone.shutdown();
      await box.remove('/root/unsaved');
    }
  });
});

describe('snapshots with persistence on', () => {
  it('what a rollback put back is what the next boot from the store sees', async () => {
    const store = new MemoryPersistStore();
    const boot = async () => {
      const { box, kernel } = bootH5Box({ persistStore: store });
      await mountImage(kernel, await rootfsImage(false));
      await box.enablePersistence('snapshots', ['/']);
      return box;
    };
    const tick = () => new Promise((r) => setTimeout(r, 5));
    const box = await boot();
    const profile = await box.readFile('/etc/profile', 'utf-8');
    const motd = await box.readFile('/etc/motd', 'utf-8');
    try {
      await box.createDirectory('/root/kept/deep', { recursive: true });
      await box.writeFile('/root/kept/deep/file', 'kept\n');
      await box.writeFile('/root/changed', 'old\n');
      await box.writeFile('/root/same-size', 'aaaa\n');
      await box.writeFile('/root/removed', 'removed later\n');
      await box.sync();
      const cp = await box.snapshot();
      await tick();
      // After the checkpoint, and saved: new files, changed ones, removed ones, of the box's and of the image.
      await box.writeFile('/root/changed', 'new and longer\n');
      await box.writeFile('/root/same-size', 'bbbb\n');
      await box.writeFile('/root/new', 'made after the checkpoint\n');
      await box.createDirectory('/root/new-dir');
      await box.writeFile('/root/new-dir/file', 'x');
      await box.remove('/root/removed');
      await box.remove('/root/kept', { recursive: true });
      await box.remove('/etc/profile');
      await box.writeFile('/etc/motd', 'changed\n');
      await box.sync();
      assert.ok(store.records.has('/root/new') && store.records.get('/etc/profile')?.kind === 'whiteout' && !store.records.has('/root/kept'));
      await box.restoreSnapshot(cp.id);
      await box.sync();
      for (const p of ['/root/new', '/root/new-dir', '/root/new-dir/file', '/etc/profile']) assert.ok(!store.records.has(p), p);
    } finally {
      await box.shutdown();
    }
    const next = await boot();
    try {
      assert.equal(await next.readFile('/root/changed', 'utf-8'), 'old\n');
      assert.equal(await next.readFile('/root/same-size', 'utf-8'), 'aaaa\n');
      assert.equal(await next.readFile('/root/removed', 'utf-8'), 'removed later\n');
      assert.equal(await next.readFile('/root/kept/deep/file', 'utf-8'), 'kept\n');
      assert.equal(await next.readFile('/etc/profile', 'utf-8'), profile);
      assert.equal(await next.readFile('/etc/motd', 'utf-8'), motd);
      assert.equal(await next.exists('/root/new'), false);
      assert.equal(await next.exists('/root/new-dir'), false);
    } finally {
      await next.shutdown();
    }
  });
});

describe('what a box keeps and who may reach it', () => {
  let box: H5Box;
  before(async () => {
    const { box: b, kernel } = bootH5Box();
    await mountImage(kernel, await rootfsImage(false));
    box = b;
  });
  after(() => box?.shutdown());

  it('at most 64: one more is refused until one is dropped; the model keeps 10 of its own and is told when the box is full', async () => {
    const kit = new AgentToolkit(box, { checkpoints: true });
    try {
      for (let i = 0; i < 12; i++) assert.equal((await runTool(kit, 'checkpoint', {})).isError, false);
      assert.equal((await box.listSnapshots()).length, 10, "the model's oldest dropped");
      const page: number[] = [];
      for (let i = 0; i < 54; i++) page.push((await box.snapshot()).id);
      await assert.rejects(box.snapshot(), { name: 'H5BoxError', code: 'ENOSPC', message: 'ENOSPC: a box keeps at most 64 snapshots: drop one first' });
      assert.deepEqual(await runTool(kit, 'checkpoint', {}), { content: 'Error: ENOSPC: a box keeps at most 64 snapshots: drop one first (ENOSPC)', isError: true });
      await box.dropSnapshot(page.shift()!);
      assert.equal((await runTool(kit, 'checkpoint', {})).isError, false);
      assert.equal((await box.listSnapshots()).length, 63);
    } finally {
      await kit.close();
      for (const s of await box.listSnapshots()) await box.dropSnapshot(s.id);
    }
  });

  it("gives the server only its own checkpoints: the page's read as ones the box does not have; the page reaches the server's", async () => {
    const users = await box.snapshot();
    const local = new AgentToolkit(box);
    const hub = new ToolkitHub({ authenticate: () => 'run' });
    const page = serveToolkit(local, () => {
      const [a, b] = memoryTransports();
      void hub.accept(b).catch(() => {});
      return a;
    });
    const kit = await hub.toolkit('run');
    try {
      const theirs = await kit.checkpoint();
      assert.deepEqual((await kit.checkpoints()).map((c) => c.id), [theirs.id]);
      // The box's own answer for an id it does not have, word for word.
      const missing = await box.restoreSnapshot(1e6).catch((e: Error) => e);
      const as = (e: unknown, id: number) => {
        const err = e as { name: string; code: string; message: string };
        return [err.name, err.code, err.message.replace(String(id), 'N')];
      };
      for (const call of [() => kit.rollback(users.id), () => kit.dropCheckpoint(users.id)]) {
        assert.deepEqual(as(await call().catch((e: Error) => e), users.id), as(missing, 1e6));
      }
      assert.deepEqual((await box.listSnapshots()).map((c) => c.id), [users.id, theirs.id]);
      await box.restoreSnapshot(theirs.id);
      await box.dropSnapshot(theirs.id);
      assert.deepEqual(await kit.checkpoints(), []);
    } finally {
      await kit.close();
      await page.close();
      await box.dropSnapshot(users.id);
    }
  });
});
