// Regression tests for buffer, string_decoder, and blob bindings in the
// experimental Node.js runtime (src/nodejs/bindings/buffer.ts, blob.ts).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const skip = !hasNode() && 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime: buffer, string_decoder, and blob', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/buf');
  });
  after(() => t.stop());

  const node = async (script: string, extraArgs: string[] = []): Promise<string> => {
    t.kernel.writeFile('/tmp/buf/case.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', ...extraArgs, '/tmp/buf/case.js'], { cwd: '/tmp/buf' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    return r.stdout;
  };

  it('URL.revokeObjectURL removes blob URLs created by URL.createObjectURL', async () => {
    await node(`
      const assert = require('node:assert');
      const { Blob, resolveObjectURL } = require('node:buffer');
      const id = URL.createObjectURL(new Blob(['hello']));
      assert.strictEqual(resolveObjectURL(id).size, 5);
      URL.revokeObjectURL(id);
      assert.strictEqual(resolveObjectURL(id), undefined);
    `);
  });

  it('isAscii, isUtf8, and Buffer.stringLength handle detached buffers, SABs, and invalid UTF-8', async () => {
    await node(`
      const assert = require('node:assert');
      const { Buffer, isAscii, isUtf8 } = require('node:buffer');

      // Detached ArrayBuffer and views are treated as empty.
      const ab = new ArrayBuffer(2);
      const u8 = new Uint8Array(ab);
      u8.set([0xff, 0xfe]);
      const buf = Buffer.from(ab);
      assert.strictEqual(isAscii(ab), false);
      assert.strictEqual(isUtf8(ab), false);
      structuredClone(ab, { transfer: [ab] });
      for (const x of [ab, u8, buf]) {
        assert.strictEqual(isAscii(x), true);
        assert.strictEqual(isUtf8(x), true);
        assert.strictEqual(Buffer.stringLength(x), 0);
      }

      // UTF-8 stringLength matches toString().length including multi-byte, invalid UTF-8, and SAB.
      const src = Buffer.from('héllo € 😀');
      assert.strictEqual(Buffer.stringLength(src), src.toString('utf8').length);
      const sab = new SharedArrayBuffer(src.length);
      new Uint8Array(sab).set(src);
      assert.strictEqual(Buffer.stringLength(sab), src.toString('utf8').length);
      const bad = Buffer.from([0x41, 0xf0, 0x9f, 0x98, 0x41, 0xff]);
      assert.strictEqual(Buffer.stringLength(bad), bad.toString('utf8').length);
    `);
  });

  it('Buffer pool ArrayBuffer rejects transfer() and binding fill rejects negative bounds', async () => {
    await node(`
      const assert = require('node:assert');
      const a = Buffer.from('hello world');
      assert.throws(() => a.buffer.transfer(), { name: 'TypeError' });
      assert.throws(() => a.buffer.transferToFixedLength(), { name: 'TypeError' });
      assert.strictEqual(a.toString(), 'hello world');
    `);
    await node(`
      const assert = require('node:assert');
      const { internalBinding } = require('internal/test/binding');
      assert.throws(() => internalBinding('buffer').fill(Buffer.alloc(1), 1, 1, -2, 1), { code: 'ERR_OUT_OF_RANGE' });
    `, ['--expose-internals']);
  });

  it('StringDecoder utf16le handles high surrogate with trailing odd byte', async () => {
    await node(`
      const assert = require('node:assert');
      const { StringDecoder } = require('node:string_decoder');

      let d = new StringDecoder('utf16le');
      assert.strictEqual(d.write(Buffer.from('3DD84D', 'hex')), '\\ud83d');
      assert.strictEqual(d.end(), '');

      d = new StringDecoder('utf16le');
      assert.strictEqual(d.write(Buffer.from('3DD8', 'hex')), '');
      assert.strictEqual(d.write(Buffer.from('4D', 'hex')), '');
      assert.strictEqual(d.end(), '\\ud83d');

      d = new StringDecoder('utf16le');
      assert.strictEqual(d.write(Buffer.from('3DD8', 'hex')), '');
      assert.strictEqual(d.write(Buffer.from('4D', 'hex')), '');
      assert.strictEqual(d.write(Buffer.from('DC', 'hex')), '\\ud83d\\udc4d');
      assert.strictEqual(d.end(), '');
    `);
  });
});
