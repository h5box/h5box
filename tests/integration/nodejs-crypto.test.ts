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

  it('crypto jobs validate synchronously, honor domain/species/detached/brand checks, and reject unsupported MAC/CTS/short GCM tags', async () => {
    await node(`
      const assert = require('node:assert');
      const crypto = require('node:crypto');
      const domain = require('node:domain');
      const { subtle } = globalThis.crypto;

      // Sync validation in async crypto jobs.
      assert.throws(() => crypto.pbkdf2('p', 's', 1, 8, 'no-such-digest', () => {}), { code: 'ERR_CRYPTO_INVALID_DIGEST' });
      assert.throws(() => crypto.hkdf('unknown', 'a', '', Buffer.alloc(1025), 10, () => {}), { code: 'ERR_OUT_OF_RANGE' });
      assert.throws(() => crypto.hkdf('unknown', 'a', '', '', 10, () => {}), { code: 'ERR_CRYPTO_INVALID_DIGEST' });
      assert.throws(() => crypto.hkdf('sha512', 'a', '', '', 64 * 255 + 1, () => {}), { code: 'ERR_CRYPTO_INVALID_KEYLEN' });
      assert.throws(() => crypto.scrypt('p', 's', 1, { N: 3, r: 1, p: 1 }, () => {}), { code: 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS' });
      assert.throws(() => crypto.scrypt('p', 's', 1, { N: 1024, r: 8, p: 1, maxmem: 2 ** 20 }, () => {}), {
        code: 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS',
        message: /memory limit exceeded/,
      });
      assert.throws(() => crypto.generateKeyPair('ec', { namedCurve: 'no-such-curve' }, () => {}), { code: 'ERR_CRYPTO_INVALID_CURVE' });
      assert.throws(() => crypto.generateKeyPair('ED25519', () => {}), { code: 'ERR_INVALID_ARG_VALUE' });

      // Async pbkdf2 & scrypt deliver Buffer results (ondone error arg is undefined, not null).
      const dk = await new Promise((res, rej) => crypto.pbkdf2('password', 'salt', 1, 8, 'sha256', (e, b) => (e ? rej(e) : res(b))));
      assert.deepStrictEqual(dk, crypto.pbkdf2Sync('password', 'salt', 1, 8, 'sha256'));
      const sk = await new Promise((res, rej) => crypto.scrypt('pass', 'salt', 4, (e, b) => (e ? rej(e) : res(b))));
      assert.strictEqual(sk.toString('hex'), '4cac4540');

      // CipherBase ctsMode/xtsStandard and implicit short GCM tag.
      const k16 = Buffer.alloc(16);
      const iv16 = Buffer.alloc(16);
      assert.throws(() => crypto.createCipheriv('aes-128-cbc', k16, iv16, { ctsMode: 'CS1' }), { code: 'ERR_CRYPTO_UNSUPPORTED_OPERATION' });
      assert.throws(() => crypto.createDecipheriv('aes-128-cbc', k16, iv16, { xtsStandard: 'GB' }), { code: 'ERR_CRYPTO_UNSUPPORTED_OPERATION' });
      assert.throws(() => crypto.createDecipheriv('aes-128-gcm', k16, Buffer.alloc(12)).setAuthTag(Buffer.alloc(12)), {
        code: 'ERR_CRYPTO_INVALID_AUTH_TAG',
      });

      // SecretKeyGenJob bit-length semantics: Node floors bytes, WebCrypto ceils and zeroes trailing bits.
      assert.strictEqual(crypto.generateKeySync('hmac', { length: 123 }).export().byteLength, 15);
      const wcHmac = await subtle.generateKey({ name: 'HMAC', hash: 'SHA-256', length: 9 }, true, ['sign']);
      const raw9 = new Uint8Array(await subtle.exportKey('raw', wcHmac));
      assert.strictEqual(raw9.byteLength, 2);
      assert.strictEqual(raw9[1] & 0x7f, 0);

      // KeyObject brand check and unsupported createMac.
      const typeGetter = Object.getOwnPropertyDescriptor(crypto.KeyObject.prototype, 'type').get;
      const spoofed = Object.create(Object.getPrototypeOf(crypto.createSecretKey(Buffer.alloc(16))));
      assert.throws(() => typeGetter.call(spoofed), { code: 'ERR_INVALID_THIS' });
      assert.strictEqual(crypto.Mac, undefined);
      assert.throws(() => crypto.createMac('hmac', Buffer.from('k'), { digest: 'sha256' }), { code: 'ERR_CRYPTO_MAC_NOT_SUPPORTED' });

      // Detached parameters, shadowed properties, and Symbol.species immunity.
      const ab = new ArrayBuffer(16);
      const view = new Uint8Array(ab);
      ab.transfer();
      assert.deepStrictEqual(await subtle.digest('SHA-256', view), await subtle.digest('SHA-256', new Uint8Array(0)));
      const store = new Uint8Array(64);
      const sub = new Uint16Array(store.buffer, 16, 8);
      for (const p of ['buffer', 'byteOffset', 'byteLength', 'BYTES_PER_ELEMENT']) {
        Object.defineProperty(sub, p, { get() { throw new Error('getter called: ' + p); } });
      }
      globalThis.crypto.getRandomValues(sub);
      assert(store.subarray(16, 32).some((b) => b !== 0));
      Object.defineProperty(Uint8Array, Symbol.species, { configurable: true, value: Float64Array });
      try {
        const aes = await subtle.importKey('raw', new Uint8Array(16), 'AES-GCM', false, ['encrypt']);
        const ct = await subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, aes, new Uint8Array(16));
        assert.strictEqual(ct.byteLength, 32);
      } finally {
        delete Uint8Array[Symbol.species];
      }

      // Domain propagation across async crypto callbacks.
      const caught = await new Promise((resolve) => {
        const d = domain.create();
        d.on('error', (err) => resolve(err.message));
        d.run(() => {
          crypto.pbkdf2('a', 'b', 1, 8, 'sha1', () => {
            throw new Error('domain-pbkdf2');
          });
        });
      });
      assert.strictEqual(caught, 'domain-pbkdf2');
    `);
  });
});
