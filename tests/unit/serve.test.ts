// scripts/serve.mjs: a file that goes, or cannot be read, while a request of it is being answered fails that request only.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it, type TestContext } from 'node:test';
import { createServer } from '../../scripts/serve.mjs';

/** A server of a directory with one file, a.h5img; `open` stands in for fs.createReadStream of it. */
async function serving(t: TestContext, open: (file: string, options: { start: number; end: number }) => Readable) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-serve-'));
  fs.writeFileSync(path.join(dir, 'a.h5img'), Buffer.alloc(1 << 20, 7));
  t.mock.method(fs, 'createReadStream', open);
  const server = createServer(dir).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.h5img`;
  return { dir, url };
}

describe('scripts/serve.mjs', () => {
  it('answers 404 when the file went between its stat and its opening, and goes on serving', async (t) => {
    const real = fs.createReadStream;
    let gone = false;
    const { dir, url } = await serving(t, (file, options) => {
      if (!gone) {
        gone = true;
        fs.renameSync(file, path.join(dir, 'b'));
      }
      return real(file, options);
    });
    const res = await fetch(url, { headers: { Range: 'bytes=0-99' } });
    assert.equal(res.status, 404);
    assert.equal(await res.text(), 'not found');
    fs.renameSync(path.join(dir, 'b'), path.join(dir, 'a.h5img'));
    const again = await fetch(url, { headers: { Range: 'bytes=0-99' } });
    assert.equal(again.status, 206);
    assert.equal((await again.arrayBuffer()).byteLength, 100);
  });

  it('cuts the connection when the file fails once its answer has begun, and goes on serving', async (t) => {
    let first = true;
    const { url } = await serving(t, (_file, { start, end }) => {
      const body = Buffer.alloc(end - start + 1, 7);
      if (!first) return Readable.from([body]);
      first = false;
      // A part of the file, then a read error.
      const broken = new Readable({ read() {} });
      broken.push(body.subarray(0, 1000));
      setTimeout(() => broken.destroy(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })), 50);
      return broken;
    });
    const res = await fetch(url, { headers: { Range: 'bytes=0-99999' } });
    assert.equal(res.status, 206);
    await assert.rejects(res.arrayBuffer());
    const again = await fetch(url, { headers: { Range: 'bytes=0-99' } });
    assert.equal(again.status, 206);
    assert.equal((await again.arrayBuffer()).byteLength, 100);
  });
});
