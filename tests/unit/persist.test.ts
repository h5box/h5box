// Persistence (src/kernel/persist.ts) puts back only the records of the
// persisted trees: the store is writable by any JavaScript of the origin, and
// what it holds of elsewhere (a record of /bin/sh, or what a wider `persist`
// saved) is dropped from it with one warning instead of replacing the system.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Persistence, type PersistRecord } from '../../src/kernel/persist.ts';
import { bootH5Box, createKernel, mountImage, MemoryPersistStore } from '../../src/node/index.ts';
import { buildImage } from '../../tools/mkimage.mjs';

const MTIME = 1_700_000_000_000;
const image = buildImage({
  mtime: MTIME,
  entries: [
    { path: '/bin/sh', data: 'the shell\n', mode: 0o755 },
    { path: '/etc/profile', data: 'export PATH=/bin\n' },
    { path: '/root/.profile', data: 'echo hello\n' },
    { path: '/home/user', type: 'dir' },
  ],
}).image;

const file = (path: string, text: string): PersistRecord => ({ path, kind: 'file', mode: 0o644, mtime: MTIME, data: new TextEncoder().encode(text) });

/** Boots from the image and restores what `store` holds; `warnings`: the kernel's while restoring, `dmesg`: its log. */
async function boot(store: MemoryPersistStore, roots?: string[]) {
  const warnings: string[] = [];
  const b = bootH5Box({ persistStore: store, log: (level, message) => level === 'warn' && warnings.push(message) });
  await b.box.mountImage(image);
  const restored = await b.box.enablePersistence('persist-test', roots);
  const dmesg = () => new TextDecoder().decode(b.kernel.klog.readAll(1 << 16, false));
  const read = (path: string) => b.box.readFile(path, 'utf-8');
  return { ...b, restored, warnings: warnings.filter((w) => w.startsWith('persistence:')), dmesg, read };
}

describe('persistence restores only the persisted trees', () => {
  it('records outside them (/bin/sh, /etc/profile) are not put back and leave the store; those inside are', async () => {
    const store = new MemoryPersistStore();
    await store.write([file('/bin/sh', 'replaced\n'), file('/etc/profile', 'replaced\n'), file('/root/x', 'mine\n')], []);
    const b = await boot(store);
    try {
      assert.equal(b.restored, 1);
      assert.equal(await b.read('/root/x'), 'mine\n');
      assert.equal(await b.read('/bin/sh'), 'the shell\n');
      assert.equal(await b.read('/etc/profile'), 'export PATH=/bin\n');
      assert.deepEqual([...store.records.keys()], ['/root/x']);
      const warning = 'persistence: skipped 2 saved entries outside the persisted trees (/root, /home), dropping them from the store: /bin/sh, /etc/profile';
      assert.deepEqual(b.warnings, [warning]);
      // In the kernel log as a warning (<4>) as well.
      assert.ok(b.dmesg().split('\n').some((line) => /^<4>\[[ \d.]+\] /.test(line) && line.endsWith(warning)), b.dmesg());
    } finally {
      b.box.shutdown();
    }
  });

  it('what persist: ["/"] saved of /etc does not come back once persist is ["/root"]', async () => {
    const store = new MemoryPersistStore();
    const wide = await boot(store, ['/']);
    try {
      wide.kernel.writeFile('/etc/foo', 'foo\n');
      wide.kernel.writeFile('/root/y', 'y\n');
      await wide.box.sync();
      assert.deepEqual([...store.records.keys()].sort(), ['/etc', '/etc/foo', '/root', '/root/y']);
    } finally {
      wide.box.shutdown();
    }
    const narrow = await boot(store, ['/root']);
    try {
      assert.equal(await narrow.read('/root/y'), 'y\n');
      assert.equal(await narrow.box.exists('/etc/foo'), false);
      assert.deepEqual([...store.records.keys()].sort(), ['/root', '/root/y']);
      assert.deepEqual(narrow.warnings, ['persistence: skipped 2 saved entries outside the persisted trees (/root), dropping them from the store: /etc, /etc/foo']);
    } finally {
      narrow.box.shutdown();
    }
    // With the whole root persisted, everything comes back as before.
    await store.write([file('/etc/foo', 'foo\n')], []);
    const whole = await boot(store, ['/']);
    try {
      assert.equal(whole.restored, 3);
      assert.equal(await whole.read('/etc/foo'), 'foo\n');
      assert.deepEqual(whole.warnings, []);
    } finally {
      whole.box.shutdown();
    }
  });

  it('nor through "..", a symlink of the tree or a volatile place; a long list is cut short', async () => {
    const store = new MemoryPersistStore();
    await store.write(
      [
        file('/root/../bin/sh', 'replaced\n'),
        file('/root/./x', 'x\n'),
        file('/root//x', 'x\n'),
        file('/tmp/t', 'volatile\n'),
        file('/run/r', 'volatile\n'),
        file('/opt/a', 'a\n'),
        file('/opt/b', 'b\n'),
        // A symlink of the tree to /etc, and a record below it.
        { path: '/root/etc', kind: 'symlink', mode: 0o777, mtime: MTIME, target: '/etc' },
        file('/root/etc/profile', 'replaced\n'),
        // The top of a tree itself turned into one, and a record below it.
        { path: '/home', kind: 'symlink', mode: 0o777, mtime: MTIME, target: '/etc' },
        file('/home/profile', 'replaced\n'),
      ],
      [],
    );
    const b = await boot(store);
    try {
      assert.equal(await b.read('/bin/sh'), 'the shell\n');
      assert.equal(await b.read('/etc/profile'), 'export PATH=/bin\n');
      assert.equal(await b.box.exists('/root/x'), false);
      assert.equal(await b.box.exists('/tmp/t'), false);
      assert.equal(b.kernel.vfs.readlink(b.kernel.hostCtx, b.kernel.vfs.root, '/root/etc', null), '/etc');
      assert.equal(b.kernel.vfs.readlink(b.kernel.hostCtx, b.kernel.vfs.root, '/home', null), '/etc');
      assert.deepEqual(b.warnings, [
        'persistence: skipped 7 saved entries outside the persisted trees (/root, /home), dropping them from the store: ' +
          '/opt/a, /opt/b, /root/../bin/sh, /root/./x, /root//x and 2 more',
        'persistence: could not restore /home/profile: ELOOP: /home is a symlink',
        'persistence: could not restore /root/etc/profile: ELOOP: /root/etc is a symlink',
      ]);
      // The records below the symlinks leave the store with the next sync, as one that could not be restored does.
      assert.deepEqual([...store.records.keys()].sort(), ['/home', '/home/profile', '/root/etc', '/root/etc/profile']);
      await b.box.sync();
      assert.deepEqual([...store.records.keys()].sort(), ['/home', '/root', '/root/etc']);
    } finally {
      b.box.shutdown();
    }
    // A volatile place listed as a tree of its own is saved, and comes back.
    const tmp = await boot(store, ['/root', '/tmp']);
    try {
      tmp.kernel.writeFile('/tmp/kept', 'kept\n');
      await tmp.box.sync();
    } finally {
      tmp.box.shutdown();
    }
    const again = await boot(store, ['/root', '/tmp']);
    try {
      assert.equal(await again.read('/tmp/kept'), 'kept\n');
      assert.deepEqual(again.warnings, []);
    } finally {
      again.box.shutdown();
    }
  });
});

describe('persistence hears of every change', () => {
  it('saves in the background what only chmod, chown or utimensat changed', async () => {
    const k = createKernel({ log: () => {}, workerPool: 0 });
    try {
      await mountImage(k, image);
      const store = new MemoryPersistStore();
      const persistence = new Persistence(k, store, ['/root']);
      k.writeFile('/root/x', 'x\n');
      await persistence.sync();
      const inode = () => k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/root/x', false, null);
      // As the background timer does: only after the filesystem told of a change.
      k.chmodPath('/root/x', 0o600);
      await persistence.sync(false);
      assert.equal(store.records.get('/root/x')?.mode, 0o600);
      k.vfs.utimes(inode(), MTIME, MTIME + 5000, 0, 0, null);
      await persistence.sync(false);
      assert.equal(store.records.get('/root/x')?.mtime, MTIME + 5000);
      k.vfs.chown(inode(), k.hostCred, 1000, 1000, null);
      k.vfs.utimes(inode(), MTIME, MTIME + 6000, 0, 0, null);
      await persistence.sync(false);
      assert.equal(store.records.get('/root/x')?.mtime, MTIME + 6000);
    } finally {
      k.stop();
    }
  });
});
