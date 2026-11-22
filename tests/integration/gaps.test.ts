// Kernel gaps that Node.js and Python programs ran into: descriptors and
// credentials over UNIX sockets, copy_file_range, socket options and the
// kernel's named semaphores (tests/programs/gaps.c), the memory a box
// reports (a boot option), and a reset that leaves the box through the
// direct network backend.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import { DirectBackend } from '../../src/node/index.ts';
import { boot, bootRootfs, hasApp, hasNode } from './helpers.ts';

const GiB = 1024 ** 3;

describe('kernel gaps', () => {
  it('passes descriptors, copies file ranges, honours socket options, keeps named semaphores', async () => {
    const t = boot();
    try {
      const r = await t.exec(['gaps']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout, 'rights ok\ncopy_file_range ok\nsockopts ok\nsemaphores ok\nshared mappings ok\ngaps ok\n');
    } finally {
      t.stop();
    }
  });

  it('makes memfd files with seals (tests/programs/memfd.c), whose bytes count until the last reference goes', async () => {
    const t = boot();
    try {
      const before = { bytes: t.kernel.limits.fsUsed, files: t.kernel.limits.filesUsed };
      const r = await t.exec(['memfd']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout, 'memfd: ok\n');
      assert.deepEqual({ bytes: t.kernel.limits.fsUsed, files: t.kernel.limits.filesUsed }, before);
    } finally {
      t.stop();
    }
  });

  it('reports the memory it was booted with: sysinfo, /proc/meminfo, free, os.sysconf, os.totalmem()', async () => {
    const plain = boot();
    try {
      assert.equal((await plain.exec(['gaps', 'memory'])).stdout, `memory ${2 * GiB}\n`);
    } finally {
      plain.stop();
    }
    // The demo's root filesystem, for Python's library.
    const t = await bootRootfs({ kernel: { memory: 3 * GiB, jsExecutables: true } });
    try {
      assert.equal((await t.exec(['/opt/tests/gaps', 'memory'])).stdout, `memory ${3 * GiB}\n`);
      if (hasApp('busybox')) {
        const free = await t.exec(['/bin/busybox', 'free']);
        assert.match(free.stdout, new RegExp(`^Mem:\\s+${3 * 1024 * 1024}\\s`, 'm'), free.stdout);
      }
      if (hasApp('python3')) {
        const py = await t.exec(['/usr/bin/python3', '-c', "import os; print(os.sysconf('SC_PHYS_PAGES') * os.sysconf('SC_PAGE_SIZE'))"]);
        assert.equal(py.stdout, `${3 * GiB}\n`, py.stderr);
      }
      if (hasNode()) {
        const node = await t.exec(['/usr/bin/node', '-p', 'os.totalmem()']);
        assert.equal(node.stdout, `${3 * GiB}\n`, node.stderr);
      }
    } finally {
      t.stop();
    }
  });

  it('resets a connection outside the box when it closes with SO_LINGER at zero (direct backend)', async () => {
    const accepted: Socket[] = [];
    const server = createServer((s) => accepted.push(s));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const t = boot({ kernel: { network: new DirectBackend({ allowPrivate: true }) } });
    try {
      const run = t.exec(['gaps', 'reset', String(port)]);
      while (accepted.length === 0) await new Promise((r) => setTimeout(r, 10));
      const conn = accepted[0];
      let data = '';
      conn.on('data', (d) => (data += d));
      const [err] = (await once(conn, 'error')) as [NodeJS.ErrnoException];
      assert.equal(err.code, 'ECONNRESET');
      assert.equal(data, 'x');
      const r = await run;
      assert.equal(r.stdout, 'reset sent\n', r.stderr);
    } finally {
      t.stop();
      server.close();
    }
  });
});
