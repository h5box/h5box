import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile, mount, unmount } from '../../../../src/node/index.ts';
const HERE = await workdir(import.meta.dirname);
test('vfs robustness', async () => {
  const t = boot({ kernel: { limits: { fsFiles: 400 } } });
  try {
    installFile(t.kernel, join(HERE, 'fsx.wasm'), '/bin/fsx');
    const u = () => t.kernel.limits.usage().box.fsFiles;
    let r = await t.exec(['sh', '-c', [
      'mkdir -p /tmp/a/b/c; echo hi > /tmp/a/b/keep.txt',
      'fsx renameat2 /tmp/a/b/c /tmp/a 2',
      'echo "ls /tmp:"; ls /tmp; echo "ls /tmp/a:"; ls /tmp/a',
      'fsx stat /tmp/a/b',
    ].join('; ')]);
    console.log('EXCHANGE', r.stdout, r.stderr);
    // The nodes of the subtree that went are still charged.
    console.log('fsFiles used', u());
    r = await t.exec(['sh', '-c', 'for i in 1 2 3 4 5 6 7 8 9 10; do mkdir -p /tmp/x$i/y$i/z$i; fsx renameat2 /tmp/x$i/y$i/z$i /tmp/x$i 2 >/dev/null; rmdir /tmp/x$i; done; echo done']);
    console.log('fsFiles used after 10 more (dirs gone from the tree)', u(), r.stdout.trim());
    // A parent of a mount point renamed: the mount table keeps the old path.
    mkdirSync(join(HERE, 'host3/proj'), { recursive: true });
    writeFileSync(join(HERE, 'host3/proj/file.txt'), 'data\n');
    await mount(t.kernel, '/mnt/proj', { type: 'host', directory: join(HERE, 'host3/proj') });
    r = await t.exec(['sh', '-c', 'fsx rename /mnt /mnt2; cat /proc/mounts | grep hostfs; cat /mnt2/proj/file.txt; fsx umount /mnt2/proj; fsx umount /mnt/proj']);
    console.log('MOUNT-PARENT', r.stdout, r.stderr);
    for (const p of ['/mnt/proj', '/mnt2/proj']) {
      try { await unmount(t.kernel, p); console.log('embedder unmount', p, 'ok'); } catch (e) { console.log('embedder unmount', p, '->', (e as Error).message); }
    }
  } finally { t.stop(); }
});
