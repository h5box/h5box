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

  it('key formats: EC compressed/hybrid points, JWK/SEC1/raw validation, PKCS#1 BER, RSA-PSS WebCrypto & constraints, X.509 non-string names', async () => {
    await node(`
      const assert = require('node:assert');
      const crypto = require('node:crypto');
      const { subtle } = globalThis.crypto;

      // EC compressed/hybrid conversion and secp256k1 ECDH.
      const comp = '03672a31bfc59d3f04548ec9b7daeeba2f61814e8ccc40448045007f5479f693a3';
      const uncomp = '04672a31bfc59d3f04548ec9b7daeeba2f61814e8ccc40448045007f5479f693a32e02c7f93d13dc2732b760ca377a5897b9dd41a1c1b29dc0442fdce6d0a04d1d';
      assert.strictEqual(crypto.ECDH.convertKey(comp, 'secp256k1', 'hex', 'hex', 'uncompressed'), uncomp);
      assert.strictEqual(crypto.ECDH.convertKey(comp, 'secp256k1', 'hex', 'hex', 'compressed'), comp);
      const hybrid = crypto.ECDH.convertKey(comp, 'secp256k1', 'hex', 'buffer', 'hybrid');
      assert(hybrid[0] === 6 || hybrid[0] === 7);
      const ecdh = crypto.createECDH('secp256k1');
      ecdh.setPrivateKey('cafebabe'.repeat(8), 'hex');
      assert.strictEqual(ecdh.getPublicKey('hex', 'uncompressed'), uncomp);
      assert.strictEqual(ecdh.getPublicKey('hex', 'compressed'), comp);
      assert.deepStrictEqual(ecdh.getPublicKey(null, 'hybrid'), hybrid);

      // Compressed P-256 SPKI import in WebCrypto.
      const spkiComp = Buffer.from([48, 57, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 3, 34, 0, 2, 210, 16, 176, 166, 249, 217, 240, 18, 134, 128, 88, 180, 63, 164, 244, 113, 1, 133, 67, 187, 160, 12, 146, 80, 223, 146, 87, 194, 172, 174, 93, 209]);
      const ecPub = await subtle.importKey('spki', spkiComp, { name: 'ECDSA', namedCurve: 'P-256' }, true, []);
      assert.strictEqual((await subtle.exportKey('spki', ecPub)).byteLength, 91);

      // EC JWK leading-zero coordinates, oversized rejection, and private scalar consistency.
      const p256Jwk = { kty: 'EC', crv: 'P-256', x: Buffer.alloc(33).toString('base64url'), y: 'ZkhceA4vg9ckM71dhKBrtlQcKvMdrocXKL-FahdPk_Q' };
      assert.strictEqual(crypto.createPublicKey({ key: p256Jwk, format: 'jwk' }).export({ format: 'jwk' }).x, Buffer.alloc(32).toString('base64url'));
      assert.throws(() => crypto.createPublicKey({ key: { ...p256Jwk, x: Buffer.alloc(33, 1).toString('base64url') }, format: 'jwk' }), { code: 'ERR_CRYPTO_INVALID_JWK' });
      const ecPair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const ecPrivJwk = ecPair.privateKey.export({ format: 'jwk' });
      assert.throws(() => crypto.createPrivateKey({ format: 'jwk', key: { ...ecPrivJwk, d: Buffer.alloc(32).toString('base64url') } }), { code: 'ERR_CRYPTO_INVALID_JWK' });
      assert.throws(() => crypto.createPrivateKey({ format: 'jwk', key: { ...ecPrivJwk, x: p256Jwk.x, y: p256Jwk.y } }), { code: 'ERR_CRYPTO_INVALID_JWK' });

      // OKP JWK exact curve case & message, and raw key type validation.
      const edJwk = crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
      assert.throws(() => crypto.createPrivateKey({ format: 'jwk', key: { ...edJwk, crv: 'ed25519' } }), { code: 'ERR_CRYPTO_INVALID_JWK', message: 'Invalid JWK OKP key' });
      assert.throws(() => crypto.createPublicKey({ key: Buffer.alloc(32), format: 'raw-public', asymmetricKeyType: 'rsa' }), { code: 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS' });
      assert.throws(() => crypto.createPublicKey({ key: Buffer.alloc(32), format: 'raw-public', asymmetricKeyType: 'Ed25519' }), { code: 'ERR_INVALID_ARG_VALUE', message: 'Invalid asymmetricKeyType: Ed25519' });
      assert.throws(() => crypto.createPublicKey({ key: Buffer.alloc(32), format: 'raw-public', asymmetricKeyType: 'ml-dsa-44' }), { code: 'ERR_INVALID_ARG_VALUE', message: 'Unsupported key type' });

      // PKCS#1 RSA public key BER & trailing data, plus RSA JWK n === p*q check.
      assert.strictEqual(crypto.createPublicKey({ key: Buffer.from('30800201110201030000ffff', 'hex'), format: 'der', type: 'pkcs1' }).asymmetricKeyType, 'rsa');
      assert.throws(() => crypto.createPublicKey({ key: Buffer.from('3009020111020103020101', 'hex'), format: 'der', type: 'pkcs1' }));
      const rsaPair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
      const rsaJwk = rsaPair.privateKey.export({ format: 'jwk' });
      assert.throws(() => crypto.createPrivateKey({ format: 'jwk', key: { ...rsaJwk, n: 'A' + rsaJwk.n.slice(1) } }), { code: 'ERR_CRYPTO_INVALID_JWK' });
      const derPub = rsaPair.publicKey.export({ format: 'der', type: 'pkcs1' });
      assert.deepStrictEqual(crypto.createPublicKey({ key: Buffer.concat([derPub, Buffer.from('extra')]), format: 'der', type: 'pkcs1' }).export({ format: 'der', type: 'pkcs1' }), derPub);

      // RSA-PSS default saltLength, encryption/PKCS1 rejection, and WebCrypto RSA-PSS true PSS verification (saltLength sensitive).
      const pssPair = crypto.generateKeyPairSync('rsa-pss', { modulusLength: 512, hashAlgorithm: 'sha256' });
      assert.strictEqual(pssPair.publicKey.asymmetricKeyDetails.saltLength, 32);
      assert.throws(() => crypto.publicEncrypt(pssPair.publicKey, Buffer.from('hi')), /operation not supported for this keytype/);
      assert.throws(() => crypto.sign('sha256', Buffer.from('hi'), { key: pssPair.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }), /illegal or unsupported padding mode/);

      const wcPss = await subtle.generateKey({ name: 'RSA-PSS', modulusLength: 1024, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['sign', 'verify']);
      const msg = new Uint8Array([1, 2, 3, 4]);
      const pssSig0 = await subtle.sign({ name: 'RSA-PSS', saltLength: 0 }, wcPss.privateKey, msg);
      assert.strictEqual(await subtle.verify({ name: 'RSA-PSS', saltLength: 0 }, wcPss.publicKey, pssSig0, msg), true);
      assert.strictEqual(await subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, wcPss.publicKey, pssSig0, msg), false);
      assert.strictEqual(await subtle.verify({ name: 'RSA-PSS', saltLength: 1000 }, wcPss.publicKey, pssSig0, msg), false);
      await assert.rejects(subtle.sign({ name: 'RSA-PSS', saltLength: 1000 }, wcPss.privateKey, msg), { name: 'OperationError' });
    `);
  });

  it('structuredClone, MessageChannel and Worker preserve KeyObject, CryptoKey and X509Certificate brands without own keys', async () => {
    await node(`
      const assert = require('node:assert');
      const crypto = require('node:crypto');
      const { once } = require('node:events');
      const { types: { isKeyObject } } = require('node:util');
      const { MessageChannel, Worker, markAsUncloneable } = require('node:worker_threads');
      const { subtle } = globalThis.crypto;

      const viaPort = async (v) => {
        const { port1, port2 } = new MessageChannel();
        port1.postMessage(v);
        const [out] = await once(port2, 'message');
        port1.close();
        port2.close();
        return out;
      };

      // KeyObject: secret, public, private across structuredClone, MessageChannel and Worker.
      const secret = crypto.createSecretKey(Buffer.alloc(16, 7));
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
      for (const k of [secret, publicKey, privateKey]) {
        for (const c of [structuredClone(k), await viaPort(k)]) {
          assert.notStrictEqual(c, k);
          assert.strictEqual(isKeyObject(c), true);
          assert.strictEqual(c.equals(k), true);
          assert.deepStrictEqual(Reflect.ownKeys(c), []);
        }
      }
      const w = new Worker(\`
        const { parentPort, workerData } = require('node:worker_threads');
        const { types: { isKeyObject } } = require('node:util');
        parentPort.postMessage({ ok: isKeyObject(workerData), key: workerData });
      \`, { eval: true, workerData: secret });
      const [wMsg] = await once(w, 'message');
      await w.terminate();
      assert.strictEqual(wMsg.ok, true);
      assert.strictEqual(secret.equals(wMsg.key), true);

      // CryptoKey: preserves hidden slots even after mutating public algorithm/usages caches and Object.prototype.
      const { publicKey: ckPub, privateKey: ckPriv } = await subtle.generateKey(
        { name: 'RSA-PSS', modulusLength: 1024, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
        false,
        ['sign', 'verify'],
      );
      ckPub.algorithm.name = 'FORGED';
      ckPub.usages.push('forged');
      const ckClone = structuredClone(ckPub);
      assert.strictEqual(Object.getPrototypeOf(ckClone), CryptoKey.prototype);
      assert.strictEqual(ckClone.algorithm.name, 'RSA-PSS');
      assert.deepStrictEqual(ckClone.usages, ['verify']);
      assert.deepStrictEqual(Reflect.ownKeys(ckClone), []);
      const ckPort = await viaPort(ckPriv);
      assert.strictEqual(ckPort.extractable, false);
      const sig = await subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, ckPort, new Uint8Array([9, 8, 7]));
      assert.strictEqual(await subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, ckClone, sig, new Uint8Array([9, 8, 7])), true);

      // X509Certificate: clones cleanly, respects markAsUncloneable, and skips non-string CN entries in legacy object.
      const tlv = (tag, ...parts) => {
        const body = Buffer.concat(parts);
        const len = body.length < 128 ? Buffer.from([body.length]) : body.length < 256 ? Buffer.from([0x81, body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
        return Buffer.concat([Buffer.from([tag]), len, body]);
      };
      const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
      const algId = tlv(0x30, oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
      const cnOid = oid([0x55, 0x04, 0x03]);
      const name = tlv(0x30,
        tlv(0x31, tlv(0x30, cnOid, tlv(0x03, Buffer.from([0x00, 0x41, 0x41])))),
        tlv(0x31, tlv(0x30, cnOid, tlv(0x0c, Buffer.from('good.example')))),
      );
      const validity = tlv(0x30, tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('340101000000Z')));
      const spkiDer = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' });
      const tbs = tlv(0x30, tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, Buffer.from([1])), algId, name, validity, name, spkiDer);
      const derCert = tlv(0x30, tbs, algId, tlv(0x03, Buffer.from([0x00, 0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01])));
      const cert = new crypto.X509Certificate(derCert);
      assert.strictEqual(cert.toLegacyObject().subject.CN, 'good.example');
      const certClone = await viaPort(structuredClone(cert));
      assert(certClone instanceof crypto.X509Certificate);
      assert.strictEqual(certClone.subject, cert.subject);
      assert.deepStrictEqual(certClone.raw, cert.raw);
      assert.deepStrictEqual(Reflect.ownKeys(certClone), []);
      markAsUncloneable(cert);
      assert.throws(() => structuredClone(cert), { name: 'DataCloneError' });
    `);
  });
});
