// Repro: the box's fsBytes limit and memory the box's files make the kernel hold.
import { workdir } from '../lib.ts';
import { test } from 'node:test';
import { join } from 'node:path';
import { boot } from '../../../../tests/integration/helpers.ts';
import { installFile } from '../../../../src/node/index.ts';

const HERE = await workdir(import.meta.dirname);

test('fsBytes: linked vs unlinked-while-open, and long symlink targets', async () => {
  const t = boot({ kernel: { limits: { fsBytes: 8 << 20, fsFiles: 2000 } } });
  try {
    installFile(t.kernel, join(HERE, 'grow.wasm'), '/bin/grow');
    const usage = () => {
      const u = t.kernel.limits.usage();
      return `fsBytes used=${u.box.fsBytes} limit=${u.box.limits.fsBytes} fsFiles used=${u.box.fsFiles}`;
    };
    console.log('start', usage());
    let r = await t.exec(['grow', 'linked', '64'], { timeoutMs: 60000 });
    console.log(r.stdout.trim(), r.stderr.trim());
    console.log('after linked', usage());
    const rss0 = process.memoryUsage().arrayBuffers;
    r = await t.exec(['sh', '-c', 'rm -f /tmp/grow.bin; grow unlinked 512'], { timeoutMs: 60000 });
    console.log(r.stdout.trim(), r.stderr.trim());
    console.log('after unlinked', usage(), 'host arrayBuffers grew by', ((process.memoryUsage().arrayBuffers - rss0) / 2 ** 20).toFixed(0), 'MiB (file closed again at exit)');
    r = await t.exec(['grow', 'symlinks', '1000', '1000'], { timeoutMs: 120000 });
    console.log(r.stdout.trim(), r.stderr.trim());
    console.log('after symlinks', usage(), 'host heapUsed', (process.memoryUsage().heapUsed / 2 ** 20).toFixed(0), 'MiB');
  } finally {
    t.stop();
  }
});
