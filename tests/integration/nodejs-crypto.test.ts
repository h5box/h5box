// Regression tests for crypto and WebCrypto bindings in the experimental
// Node.js runtime (src/nodejs/bindings/crypto.ts, keys.ts, asym.ts, x509.ts).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasNode, nodeHasNative, type TestKernel } from './helpers.ts';

const skip = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !nodeHasNative() && 'needs the runtime built with demo/apps/node-native.wasmlib';

describe('Node.js runtime: crypto and WebCrypto compatibility fixes', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/cr');
  });
  after(() => t.stop());

  const node = async (script: string, extraArgs: string[] = []): Promise<string> => {
    t.kernel.writeFile('/tmp/cr/case.js', `'use strict';\n(async () => {\n${script}\n})().catch((e) => { console.error(e); process.exit(1); });\n`, 0o644);
    const r = await t.exec(['/usr/bin/node', ...extraArgs, '/tmp/cr/case.js'], { cwd: '/tmp/cr' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    return r.stdout;
  };

  it('Hash copy() after _flush throws ERR_OSSL_EVP_FINAL_ERROR and shake copy() resets default outputLength', async () => {
    await node(`
      const assert = require('node:assert');
      const crypto = require('node:crypto');

      // Copy after stream _flush() throws ERR_OSSL_EVP_FINAL_ERROR.
      const h = crypto.createHash('sha256');
      h.end('abc');
      await new Promise((r) => { h.on('end', r); h.resume(); });
      assert.throws(() => h.copy(), { code: 'ERR_OSSL_EVP_FINAL_ERROR' });

      // shake128/256 copy() without outputLength reverts to algorithm default length.
      assert.strictEqual(
        crypto.createHash('shake256', { outputLength: 0 }).copy().digest('hex'),
        crypto.createHash('shake256').digest('hex'),
      );
      assert.strictEqual(
        crypto.createHash('shake128', { outputLength: 0 }).copy({ outputLength: 5 }).digest('hex'),
        crypto.createHash('shake128', { outputLength: 5 }).digest('hex'),
      );

      // Non-XOF outputLength validation on createHash and one-shot crypto.hash.
      assert.throws(() => crypto.createHash('sha256', { outputLength: 28 }), { code: 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH' });
      assert.strictEqual(crypto.hash('sha224', '', { outputLength: 28 }).length, 56);
      assert.throws(() => crypto.hash('sha224', '', { outputLength: 32 }), {
        message: 'Output length 32 is invalid for sha224, which does not support XOF',
      });

      // Historical dss1 alias for HMAC-SHA1.
      assert.strictEqual(
        crypto.createHmac('dss1', 'key').update('data').digest('hex'),
        crypto.createHmac('sha1', 'key').update('data').digest('hex'),
      );

      // WebCrypto cSHAKE128/256 outputLength is in bits.
      const d1 = await globalThis.crypto.subtle.digest({ name: 'cSHAKE128', outputLength: 128 }, new Uint8Array([1, 2, 3]));
      assert.strictEqual(d1.byteLength, 16);
      assert.strictEqual(
        Buffer.from(d1).toString('hex'),
        crypto.createHash('shake128', { outputLength: 16 }).update(new Uint8Array([1, 2, 3])).digest('hex'),
      );
      const d2 = await globalThis.crypto.subtle.digest({ name: 'cSHAKE256', outputLength: 512 }, new Uint8Array([1, 2, 3]));
      assert.strictEqual(d2.byteLength, 64);
    `);
  });
});
