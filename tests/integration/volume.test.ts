// Volumes through the box's own API (box.mount's type: 'volume', docs/volumes.md), under Node, kept in a
// directory of the host (hostDirVolumeStore): what the shell makes in /root comes back in another box; one box
// at a time; what volumeStatus() says; an unmount refused while something uses it, saying what; options that do
// not apply; a directory mounted inside a volume stays out of it.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { bootH5Box, hostDirVolumeStore, mountImage, type H5Box, type VolumeStore } from '../../src/node/index.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const NEEDS = !hasApp('busybox') && 'needs BusyBox (demo/apps)';

describe('volumes through box.mount', { skip: NEEDS }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'h5box-volume-'));
  const boxes: H5Box[] = [];
  after(async () => {
    await Promise.all(boxes.map((b) => b.shutdown().catch(() => {})));
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = async (): Promise<H5Box> => {
    const { box, kernel } = bootH5Box();
    boxes.push(box);
    await mountImage(kernel, await rootfsImage(true));
    return box;
  };
  const sh = async (box: H5Box, script: string): Promise<string> => {
    const r = await box.exec(script, { timeoutMs: 60_000 });
    assert.equal(r.exitCode, 0, `${script}\n${r.stderr}`);
    return r.stdout;
  };
  const volume = (store: VolumeStore, key: string) => ({ type: 'volume' as const, store, key });

  it('keeps /root across boxes: files, directories, links and modes the shell made; one box at a time', async () => {
    const store = hostDirVolumeStore(join(dir, 'home'));
    const a = await boot();
    const info = await a.mount('/root', volume(store, 'home'));
    // The image's /root came in with the first mount.
    assert.deepEqual([info.path, info.fstype, info.writable], ['/root', 'volume', 'always']);
    assert.ok(info.files >= 1, JSON.stringify(info));
    await sh(
      a,
      'cd /root && mkdir -p proj/src/deep && echo hello > proj/src/a.txt && seq 1 20000 > proj/big.txt && ln -s src/a.txt proj/link && ' +
        'ln proj/src/a.txt proj/hard && chmod 750 proj/src && chmod 600 proj/big.txt && mkfifo proj/fifo && touch -d "2023-11-14 22:13:20" proj/src/deep',
    );
    const listing =
      'cd /root && find proj | sort && stat -c "%n %a %h %s" proj/src proj/src/a.txt proj/hard proj/big.txt proj/link && ' +
      'stat -c %Y proj/src/deep && readlink proj/link && cat proj/link && md5sum proj/big.txt && ls -l proj/fifo | cut -c1 && ' +
      '[ "$(stat -c %i proj/src/a.txt)" = "$(stat -c %i proj/hard)" ] && echo one-inode';
    const before = await sh(a, listing);
    assert.match(before, /one-inode\n$/);
    await a.sync();
    const status = await a.volumeStatus('/root');
    assert.equal(status.pending, false);
    assert.equal(status.error, null);
    assert.ok(status.gen >= 1 && status.layers >= 1 && status.layers <= status.gen, JSON.stringify(status));
    assert.ok(typeof status.committedAt === 'number' && Math.abs(status.committedAt - Date.now()) < 60_000, JSON.stringify(status)); // wall clock: the box's clock against the host's
    // Not yet committed: pending until a commit.
    await sh(a, 'echo later > /root/later.txt');
    assert.equal((await a.volumeStatus('/root')).pending, true);
    await a.shutdown();

    const b = await boot();
    await b.mount('/root', volume(store, 'home'));
    assert.equal(await sh(b, listing), before);
    assert.equal(await sh(b, 'cat /root/later.txt'), 'later\n', 'the shutdown committed it');
    // A second box mounting the key while this one has it: EBUSY at once.
    const c = await boot();
    await assert.rejects(c.mount('/root', volume(store, 'home')), (err: Error & { code?: string }) => err.code === 'EBUSY' && /volume "home" is in use by another box/.test(err.message));
    // An unmount while a process works in it: EBUSY, saying which; then it goes.
    const sleeper = b.run('/bin/sleep', ['60'], { cwd: '/root/proj' });
    const pid = await sleeper.started;
    await assert.rejects(b.unmount('/root'), (err: Error & { code?: string }) => err.code === 'EBUSY' && new RegExp(`^EBUSY: /root is in use: process ${pid} \\(\\w+\\) works in it$`).test(err.message));
    await b.kill(pid, 9);
    await sleeper.exited;
    // And while one has a file of it open, working elsewhere: EBUSY, naming the file.
    const ready = Promise.withResolvers<void>();
    const holder = b.run('/bin/sh', ['-c', 'exec 3< /root/later.txt; echo ready; exec sleep 60'], { cwd: '/', onStdout: () => ready.resolve() });
    const held = await holder.started;
    await ready.promise;
    await assert.rejects(b.unmount('/root'), (err: Error & { code?: string }) => err.code === 'EBUSY' && new RegExp(`^EBUSY: /root is in use: process ${held} \\(\\w+\\) has /root/later.txt open$`).test(err.message));
    await b.kill(held, 9);
    await holder.exited;
    await b.unmount('/root');
    // Free now: the other box mounts it, as the last one left it.
    await c.mount('/root', volume(store, 'home'));
    assert.equal(await sh(c, listing), before);
    await c.unmount('/root');
  });

  it('refuses what does not apply to a volume with EINVAL, saying why', async () => {
    const box = await boot();
    const store = hostDirVolumeStore(join(dir, 'options'));
    await assert.rejects(box.mount('/mnt/v', volume(store, 'options'), { readOnly: true }), { code: 'EINVAL', message: /readOnly: a volume is always writable/ });
    await assert.rejects(box.mount('/mnt/v', volume(store, 'options'), { writable: 'granted' }), { code: 'EINVAL', message: /writable: 'granted'/ });
    await assert.rejects(box.mount('/mnt/v', volume(store, 'options'), { git: true }), { code: 'EINVAL', message: /git: a volume keeps/ });
    await assert.rejects(box.mount('/', volume(store, 'options')), { code: 'EINVAL', message: /cannot be mounted on \// });
    await assert.rejects(box.mount('/mnt/v', { type: 'volume', store, key: '' }), { code: 'EINVAL' });
    await assert.rejects(box.volumeStatus('/tmp'), { code: 'EINVAL', message: /no volume is mounted on \/tmp/ });
    assert.deepEqual(readdirSync(dir).filter((n) => n === 'options'), [], 'the store was never written');
  });

  it('keeps a directory mounted inside a volume out of it; the inside one is unmounted first', async () => {
    const store = hostDirVolumeStore(join(dir, 'outer'));
    const skills = mkdtempSync(join(dir, 'skills-'));
    const a = await boot();
    await a.mount('/root', volume(store, 'outer'));
    await sh(a, 'mkdir -p /root/skills && echo own > /root/own.txt');
    await a.mount('/root/skills', { type: 'host', directory: skills });
    await sh(a, 'echo skill > /root/skills/s.md && mkdir /root/skills/d && echo deep > /root/skills/d/x && echo more > /root/more.txt');
    await a.sync();
    assert.deepEqual(readdirSync(skills).sort(), ['d', 's.md']);
    // Held by what is mounted inside it: EBUSY, saying so; the volume stays, with all it has.
    await assert.rejects(a.unmount('/root'), (err: Error & { code?: string }) => err.code === 'EBUSY' && err.message === 'EBUSY: /root is in use: /root/skills is mounted inside it');
    assert.equal(await sh(a, 'cat /root/own.txt /root/skills/s.md'), 'own\nskill\n');
    await a.unmount('/root/skills');
    await a.unmount('/root');

    const b = await boot();
    await b.mount('/root', volume(store, 'outer'));
    // The mount point is the volume's (an empty directory); what was mounted there is not.
    assert.equal(await sh(b, 'ls -A /root/skills | wc -l && cat /root/own.txt /root/more.txt'), '0\nown\nmore\n');
    await b.unmount('/root');
  });
});
