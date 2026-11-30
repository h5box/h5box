// Crypto, TLS and HTTPS of the experimental Node.js runtime (src/nodejs/
// bindings: crypto, keys, asym, x509, tls, mbedtls, native). The crypto cases check
// the box against this machine's Node (OpenSSL): data one encrypts or signs
// the other decrypts or verifies, and certificates read the same. The HTTPS
// cases run https.get and fetch against the servers outside the box of
// http-box.ts, an https.createServer in the box against curl (Mbed TLS),
// Python (OpenSSL) and Node clients, and npm against an HTTPS registry.
// Skips itself without demo/apps/node.jsexe or without the native library in
// it (demo/apps/node-native.wasmlib, tools/toolchain/build-node-native.sh); the
// HTTPS cases also need curl, tlsproxy and BusyBox from demo/apps.

import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { createSecureServer, type Http2SecureServer } from 'node:http2';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo, Server as NetServer, Socket as NetSocket } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createServer as createTlsServer, connect as tlsConnect, type Server as TlsServer, type TLSSocket } from 'node:tls';
import * as zlib from 'node:zlib';
import { DirectBackend, installTree } from '../../src/node/index.ts';
import { NODE_VERSION, sourceTree } from '../../tools/nodejs/build.mjs';
import { httpAppsReady, httpBox, outsideServers, publish, type HttpBox, type OutsideServers } from './http-box.ts';
import { boot, bootRootfs, hasApp, hasNode, nodeHasNative, type TestKernel } from './helpers.ts';
import { BOX_CERT, BOX_KEY, FIELDS_CERT as CERT } from './tls-fixture.ts';

const skip = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !nodeHasNative()
    ? 'needs the runtime built with demo/apps/node-native.wasmlib (tools/toolchain/build-node-native.sh)'
    : false;

/** Runs `script` with node in the box, `input` as JSON on stdin; returns what it prints as JSON. */
async function nodeJson(t: TestKernel, script: string, input: unknown = null): Promise<any> {
  t.kernel.writeFile('/tmp/case.js', `const input = JSON.parse(require('fs').readFileSync(0, 'utf8'));\n${script}`, 0o644);
  const r = await t.exec(['/usr/bin/node', '/tmp/case.js'], { stdin: JSON.stringify(input), cwd: '/tmp' });
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
  return JSON.parse(r.stdout);
}

const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64');

/** npm comes from the release's source tarball, when tools/nodejs/build.mjs has it (nothing is downloaded here). */
const npmTarball = join(import.meta.dirname, '../../node_modules/.cache/h5box-nodejs', `node-v${NODE_VERSION}.tar.gz`);

describe('Node.js runtime: crypto against native Node', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  it('ciphers: AES-GCM, CBC, CTR, ECB, CCM and ChaCha20-Poly1305 both ways', async () => {
    const cases = ['aes-128-gcm', 'aes-256-gcm', 'aes-192-cbc', 'aes-256-cbc', 'aes-128-ctr', 'aes-256-ecb', 'aes-128-ccm', 'chacha20-poly1305'].map((name) => {
      const info = crypto.getCipherInfo(name)!;
      const key = crypto.randomBytes(info.keyLength);
      const iv = name.endsWith('ecb') ? null : crypto.randomBytes(name.endsWith('ccm') ? 12 : info.ivLength!);
      const aead = /gcm|ccm|poly/.test(name);
      const opts = aead ? { authTagLength: 16 } : undefined;
      const plain = crypto.randomBytes(1000 + Math.floor(Math.random() * 100));
      const c = crypto.createCipheriv(name, key, iv, opts as never) as crypto.CipherGCM;
      if (aead) c.setAAD(Buffer.from('header'), { plaintextLength: plain.length });
      const ct = Buffer.concat([c.update(plain), c.final()]);
      return { name, key: b64(key), iv: iv && b64(iv), plain: b64(plain), ct: b64(ct), tag: aead ? b64(c.getAuthTag()) : null };
    });
    const out = await nodeJson(t, `
      const crypto = require('crypto');
      const B = (s) => s === null ? null : Buffer.from(s, 'base64');
      console.log(JSON.stringify(input.map((c) => {
        const opts = c.tag ? { authTagLength: 16 } : undefined;
        const d = crypto.createDecipheriv(c.name, B(c.key), B(c.iv), opts);
        if (c.tag) { d.setAAD(Buffer.from('header'), { plaintextLength: B(c.ct).length }); d.setAuthTag(B(c.tag)); }
        const plain = Buffer.concat([d.update(B(c.ct)), d.final()]);
        const e = crypto.createCipheriv(c.name, B(c.key), B(c.iv), opts);
        if (c.tag) e.setAAD(Buffer.from('header'), { plaintextLength: plain.length });
        const ct = Buffer.concat([e.update(plain.subarray(0, 7)), e.update(plain.subarray(7)), e.final()]);
        let tampered = 'no error';
        if (c.tag) {
          const bad = crypto.createDecipheriv(c.name, B(c.key), B(c.iv), opts);
          bad.setAAD(Buffer.from('header'), { plaintextLength: B(c.ct).length });
          bad.setAuthTag(Buffer.alloc(16));
          bad.update(B(c.ct));
          try { bad.final(); } catch (e) { tampered = e.message; }
        }
        return { plain: plain.toString('base64'), ct: ct.toString('base64'), tag: c.tag && e.getAuthTag().toString('base64'), tampered };
      })));`, cases);
    for (const [i, c] of cases.entries()) {
      assert.equal(out[i].plain, c.plain, c.name);
      assert.equal(out[i].ct, c.ct, c.name);
      assert.equal(out[i].tag, c.tag, c.name);
      if (c.tag) assert.equal(out[i].tampered, 'Unsupported state or unable to authenticate data');
    }
    const errors = await nodeJson(t, `
      const crypto = require('crypto');
      const codes = [];
      for (const f of [() => crypto.createCipheriv('aes-128-cbc', Buffer.alloc(15), Buffer.alloc(16)),
                       () => crypto.createCipheriv('aes-128-cbc', Buffer.alloc(16), Buffer.alloc(8)),
                       () => crypto.createCipheriv('nope', Buffer.alloc(16), null),
                       () => { const d = crypto.createDecipheriv('aes-128-cbc', Buffer.alloc(16), Buffer.alloc(16)); d.update(Buffer.alloc(16)); d.final(); }]) {
        try { f(); codes.push('none'); } catch (e) { codes.push(e.code); }
      }
      console.log(JSON.stringify(codes));`);
    assert.deepEqual(errors, ['ERR_CRYPTO_INVALID_KEYLEN', 'ERR_CRYPTO_INVALID_IV', 'ERR_CRYPTO_UNKNOWN_CIPHER', 'ERR_OSSL_BAD_DECRYPT']);
  });

  it('signatures: RSA PKCS#1 and PSS, ECDSA (DER and IEEE P1363), Ed25519, verified both ways', async () => {
    const msg = Buffer.from('the message');
    const keys = {
      rsa: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }),
      p256: crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
      p384: crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }),
      ed: crypto.generateKeyPairSync('ed25519'),
    };
    const pem = (k: { publicKey: crypto.KeyObject; privateKey: crypto.KeyObject }) => ({
      pub: k.publicKey.export({ type: 'spki', format: 'pem' }),
      priv: k.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    const P = crypto.constants;
    const cases = [
      { key: 'rsa', alg: 'sha256', opts: {} },
      { key: 'rsa', alg: 'sha512', opts: { padding: P.RSA_PKCS1_PSS_PADDING, saltLength: 64 } },
      { key: 'p256', alg: 'sha256', opts: {} },
      { key: 'p384', alg: 'sha384', opts: { dsaEncoding: 'ieee-p1363' } },
      { key: 'ed', alg: null, opts: {} },
    ] as const;
    const input = cases.map((c) => {
      const k = keys[c.key];
      return { ...pem(k), alg: c.alg, opts: c.opts, sig: b64(crypto.sign(c.alg, msg, { key: k.privateKey, ...c.opts })) };
    });
    const out = await nodeJson(t, `
      const crypto = require('crypto');
      const msg = Buffer.from('the message');
      console.log(JSON.stringify(input.map((c) => ({
        verified: crypto.verify(c.alg, msg, { key: c.pub, ...c.opts }, Buffer.from(c.sig, 'base64')),
        forged: crypto.verify(c.alg, Buffer.from('other'), { key: c.pub, ...c.opts }, Buffer.from(c.sig, 'base64')),
        sig: crypto.sign(c.alg, msg, { key: c.priv, ...c.opts }).toString('base64'),
        streamed: crypto.createVerify(c.alg ?? 'sha256').update(msg).verify({ key: c.pub, ...c.opts }, Buffer.from(c.sig, 'base64')),
      }))));`, input);
    for (const [i, c] of cases.entries()) {
      assert.equal(out[i].verified, true, `${c.key} ${c.alg}`);
      assert.equal(out[i].forged, false, `${c.key} ${c.alg}`);
      if (c.key !== 'ed') assert.equal(out[i].streamed, true);
      const k = keys[c.key];
      assert.equal(crypto.verify(c.alg, msg, { key: k.publicKey, ...c.opts }, Buffer.from(out[i].sig, 'base64')), true, `${c.key} ${c.alg} (box signed)`);
    }
  });

  it('keys: PEM, DER, JWK and encrypted PKCS#8 read and written as native Node does', async () => {
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, publicExponent: 3 });
    const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ed = crypto.generateKeyPairSync('ed25519');
    const x = crypto.generateKeyPairSync('x25519');
    const input = {
      encrypted: rsa.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'top secret' }),
      legacy: ec.privateKey.export({ type: 'sec1', format: 'pem', cipher: 'aes-128-cbc', passphrase: 'pw' }),
      pkcs1: rsa.publicKey.export({ type: 'pkcs1', format: 'der' }).toString('base64'),
      ed: ed.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      x: x.publicKey.export({ format: 'jwk' }),
      ecJwk: ec.privateKey.export({ format: 'jwk' }),
    };
    const out = await nodeJson(t, `
      const crypto = require('crypto');
      const rsa = crypto.createPrivateKey({ key: input.encrypted, passphrase: 'top secret' });
      let missing; try { crypto.createPrivateKey(input.encrypted); } catch (e) { missing = e.code; }
      let wrong; try { crypto.createPrivateKey({ key: input.encrypted, passphrase: 'wrong' }); } catch (e) { wrong = e.code; }
      const ec = crypto.createPrivateKey({ key: input.legacy, passphrase: 'pw' });
      const pub = crypto.createPublicKey({ key: Buffer.from(input.pkcs1, 'base64'), format: 'der', type: 'pkcs1' });
      const ed = crypto.createPrivateKey(input.ed);
      const x = crypto.createPublicKey({ key: input.x, format: 'jwk' });
      const fromJwk = crypto.createPrivateKey({ key: input.ecJwk, format: 'jwk' });
      console.log(JSON.stringify({
        missing, wrong,
        rsa: rsa.export({ format: 'jwk' }), rsaDetails: { ...rsa.asymmetricKeyDetails, publicExponent: Number(rsa.asymmetricKeyDetails.publicExponent) },
        pubPem: pub.export({ type: 'spki', format: 'pem' }),
        ec: ec.export({ format: 'jwk' }), ecType: ec.asymmetricKeyType, ecCurve: ec.asymmetricKeyDetails.namedCurve,
        edPub: crypto.createPublicKey(ed).export({ type: 'spki', format: 'der' }).toString('base64'),
        x: x.export({ type: 'spki', format: 'pem' }),
        ecPkcs8: fromJwk.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
        reencrypted: rsa.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-128-cbc', passphrase: 'again' }),
        equal: ec.equals(fromJwk),
      }));`, input);
    assert.equal(out.missing, 'ERR_MISSING_PASSPHRASE');
    assert.equal(out.wrong, 'ERR_OSSL_BAD_DECRYPT');
    assert.deepEqual(out.rsa, rsa.privateKey.export({ format: 'jwk' }));
    assert.deepEqual(out.rsaDetails, { modulusLength: 1024, publicExponent: 3 });
    assert.equal(out.pubPem, rsa.publicKey.export({ type: 'spki', format: 'pem' }));
    assert.deepEqual(out.ec, ec.privateKey.export({ format: 'jwk' }));
    assert.deepEqual([out.ecType, out.ecCurve], ['ec', 'prime256v1']);
    assert.equal(out.edPub, ed.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
    assert.equal(out.x, x.publicKey.export({ type: 'spki', format: 'pem' }));
    assert.equal(out.ecPkcs8, ec.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'));
    assert.ok(crypto.createPrivateKey({ key: out.reencrypted, passphrase: 'again' }).equals(rsa.privateKey));
    assert.equal(out.equal, true);
  });

  it('a wrong passphrase is a bad decrypt, also when the padding it leaves happens to be valid', async () => {
    // One wrong passphrase in 256 decrypts to bytes that end in valid padding and are no key.
    const input = {
      pkcs8: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-128-cbc', passphrase: 'right' }),
      legacy: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem', cipher: 'aes-128-cbc', passphrase: 'right' }),
    };
    const out = await nodeJson(t, `
      const crypto = require('crypto');
      const codes = (key, n) => {
        const seen = {};
        for (let i = 0; i < n; i++) {
          try { crypto.createPrivateKey({ key, passphrase: 'wrong' + i }); seen.none = 1; } catch (e) { seen[e.code] = (seen[e.code] ?? 0) + 1; }
        }
        return seen;
      };
      console.log(JSON.stringify({ pkcs8: codes(input.pkcs8, 700), legacy: codes(input.legacy, 3000) }));`, input);
    assert.deepEqual(out, { pkcs8: { ERR_OSSL_BAD_DECRYPT: 700 }, legacy: { ERR_OSSL_BAD_DECRYPT: 3000 } });
  });

  it('key agreement, key derivation and RSA encryption agree with native Node', async () => {
    const ecdh = crypto.createECDH('secp384r1');
    ecdh.generateKeys();
    const xa = crypto.generateKeyPairSync('x25519');
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const input = {
      ecdhPub: b64(ecdh.getPublicKey()),
      xPub: xa.publicKey.export({ type: 'spki', format: 'pem' }),
      rsaPub: rsa.publicKey.export({ type: 'spki', format: 'pem' }),
      oaep: b64(crypto.publicEncrypt({ key: rsa.publicKey, oaepHash: 'sha256' }, Buffer.from('to the box'))),
    };
    const out = await nodeJson(t, `
      const crypto = require('crypto');
      const e = crypto.createECDH('secp384r1'); e.generateKeys();
      const x = crypto.generateKeyPairSync('x25519');
      console.log(JSON.stringify({
        ecdhPub: e.getPublicKey('base64'), ecdhSecret: e.computeSecret(Buffer.from(input.ecdhPub, 'base64')).toString('base64'),
        compressed: e.getPublicKey('base64', 'compressed'),
        xPub: x.publicKey.export({ type: 'spki', format: 'pem' }),
        xSecret: crypto.diffieHellman({ privateKey: x.privateKey, publicKey: crypto.createPublicKey(input.xPub) }).toString('base64'),
        hkdf: Buffer.from(crypto.hkdfSync('sha512', 'ikm', 'salt', 'info', 100)).toString('base64'),
        pbkdf2: crypto.pbkdf2Sync('pw', 'salt', 1000, 48, 'sha384').toString('base64'),
        scrypt: crypto.scryptSync('pw', 'salt', 32, { N: 1024, r: 8, p: 2 }).toString('base64'),
        pkcs1: crypto.publicEncrypt({ key: input.rsaPub, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from('from the box')).toString('base64'),
      }));`, input);
    assert.equal(ecdh.computeSecret(Buffer.from(out.ecdhPub, 'base64')).toString('base64'), out.ecdhSecret);
    assert.equal(crypto.ECDH.convertKey(out.ecdhPub, 'secp384r1', 'base64', 'base64', 'compressed'), out.compressed);
    assert.equal(crypto.diffieHellman({ privateKey: xa.privateKey, publicKey: crypto.createPublicKey(out.xPub) }).toString('base64'), out.xSecret);
    assert.equal(out.hkdf, Buffer.from(crypto.hkdfSync('sha512', 'ikm', 'salt', 'info', 100)).toString('base64'));
    assert.equal(out.pbkdf2, crypto.pbkdf2Sync('pw', 'salt', 1000, 48, 'sha384').toString('base64'));
    assert.equal(out.scrypt, crypto.scryptSync('pw', 'salt', 32, { N: 1024, r: 8, p: 2 }).toString('base64'));
    assert.equal(crypto.privateDecrypt({ key: rsa.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(out.pkcs1, 'base64')).toString(), 'from the box');
    const back = await nodeJson(t, `
      const crypto = require('crypto');
      const k = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      console.log(JSON.stringify({ priv: k.privateKey.export({ type: 'pkcs1', format: 'pem' }) }));`);
    const ct = crypto.publicEncrypt({ key: back.priv, oaepHash: 'sha256' }, Buffer.from('round trip'));
    const plain = await nodeJson(t, `
      const crypto = require('crypto');
      console.log(JSON.stringify(crypto.privateDecrypt({ key: input.priv, oaepHash: 'sha256' }, Buffer.from(input.ct, 'base64')).toString()));`, { priv: back.priv, ct: b64(ct) });
    assert.equal(plain, 'round trip');
  });

  it('WebCrypto: generate, sign, verify, encrypt, decrypt, derive, import and export', async () => {
    const out = await nodeJson(t, `
      const { subtle } = globalThis.crypto;
      (async () => {
        const res = {};
        res.digest = Buffer.from(await subtle.digest('SHA-384', Buffer.from('abc'))).toString('hex');
        const hmac = await subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign', 'verify']);
        const mac = await subtle.sign('HMAC', hmac, Buffer.from('m'));
        res.hmac = await subtle.verify('HMAC', hmac, mac, Buffer.from('m'));
        const rsa = await subtle.generateKey({ name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
        const pss = await subtle.sign({ name: 'RSA-PSS', saltLength: 32 }, rsa.privateKey, Buffer.from('m'));
        res.pss = await subtle.verify({ name: 'RSA-PSS', saltLength: 32 }, rsa.publicKey, pss, Buffer.from('m'));
        res.rsaSpki = Buffer.from(await subtle.exportKey('spki', rsa.publicKey)).toString('base64');
        const oaep = await subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
        res.oaep = Buffer.from(await subtle.decrypt({ name: 'RSA-OAEP' }, oaep.privateKey, await subtle.encrypt({ name: 'RSA-OAEP' }, oaep.publicKey, Buffer.from('oaep')))).toString();
        const aes = await subtle.importKey('raw', Buffer.alloc(16, 7), 'AES-CTR', true, ['encrypt']);
        res.ctr = Buffer.from(await subtle.encrypt({ name: 'AES-CTR', counter: Buffer.alloc(16, 0xff), length: 8 }, aes, Buffer.alloc(40, 1))).toString('base64');
        const cbc = await subtle.importKey('raw', Buffer.alloc(32, 3), 'AES-CBC', false, ['encrypt']);
        res.cbc = Buffer.from(await subtle.encrypt({ name: 'AES-CBC', iv: Buffer.alloc(16, 1) }, cbc, Buffer.from('cbc data'))).toString('base64');
        const ed = await subtle.generateKey('Ed25519', true, ['sign', 'verify']);
        res.ed = await subtle.verify('Ed25519', ed.publicKey, await subtle.sign('Ed25519', ed.privateKey, Buffer.from('e')), Buffer.from('e'));
        res.edJwk = (await subtle.exportKey('jwk', ed.privateKey)).crv;
        const a = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        const b = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        const ab = await subtle.deriveBits({ name: 'ECDH', public: b.publicKey }, a.privateKey, 256);
        const ba = await subtle.deriveBits({ name: 'ECDH', public: a.publicKey }, b.privateKey, 256);
        res.ecdh = Buffer.from(ab).equals(Buffer.from(ba));
        const x1 = await subtle.generateKey('X25519', true, ['deriveBits']);
        const x2 = await subtle.generateKey('X25519', true, ['deriveBits']);
        res.x25519 = Buffer.from(await subtle.deriveBits({ name: 'X25519', public: x2.publicKey }, x1.privateKey, 256)).length;
        const base = await subtle.importKey('raw', Buffer.from('password'), 'PBKDF2', false, ['deriveBits']);
        res.pbkdf2 = Buffer.from(await subtle.deriveBits({ name: 'PBKDF2', salt: Buffer.from('salt'), iterations: 100, hash: 'SHA-256' }, base, 128)).toString('hex');
        const ikm = await subtle.importKey('raw', Buffer.from('ikm'), 'HKDF', false, ['deriveKey']);
        const derived = await subtle.deriveKey({ name: 'HKDF', salt: Buffer.from('s'), info: Buffer.from('i'), hash: 'SHA-256' }, ikm, { name: 'AES-GCM', length: 128 }, true, ['encrypt']);
        res.hkdf = Buffer.from(await subtle.exportKey('raw', derived)).toString('hex');
        const jwk = await subtle.exportKey('jwk', a.privateKey);
        const back = await subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        res.jwkRoundTrip = Buffer.from(await subtle.exportKey('pkcs8', back)).equals(Buffer.from(await subtle.exportKey('pkcs8', a.privateKey)));
        try { await subtle.decrypt({ name: 'AES-GCM', iv: Buffer.alloc(12) }, await subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['decrypt']), Buffer.alloc(32)); } catch (e) { res.gcmError = e.name; }
        console.log(JSON.stringify(res));
      })();`);
    const { subtle } = crypto.webcrypto;
    assert.equal(out.digest, crypto.createHash('sha384').update('abc').digest('hex'));
    assert.deepEqual([out.hmac, out.pss, out.oaep, out.ed, out.edJwk, out.ecdh, out.x25519, out.jwkRoundTrip, out.gcmError], [true, true, 'oaep', true, 'Ed25519', true, 32, true, 'OperationError']);
    const aes = await subtle.importKey('raw', Buffer.alloc(16, 7), 'AES-CTR', true, ['encrypt']);
    assert.equal(out.ctr, Buffer.from(await subtle.encrypt({ name: 'AES-CTR', counter: Buffer.alloc(16, 0xff), length: 8 }, aes, Buffer.alloc(40, 1))).toString('base64'));
    const cbc = await subtle.importKey('raw', Buffer.alloc(32, 3), 'AES-CBC', false, ['encrypt']);
    assert.equal(out.cbc, Buffer.from(await subtle.encrypt({ name: 'AES-CBC', iv: Buffer.alloc(16, 1) }, cbc, Buffer.from('cbc data'))).toString('base64'));
    const base = await subtle.importKey('raw', Buffer.from('password'), 'PBKDF2', false, ['deriveBits']);
    assert.equal(out.pbkdf2, Buffer.from(await subtle.deriveBits({ name: 'PBKDF2', salt: Buffer.from('salt'), iterations: 100, hash: 'SHA-256' }, base, 128)).toString('hex'));
    const ikm = await subtle.importKey('raw', Buffer.from('ikm'), 'HKDF', false, ['deriveKey']);
    const derived = await subtle.deriveKey({ name: 'HKDF', salt: Buffer.from('s'), info: Buffer.from('i'), hash: 'SHA-256' }, ikm, { name: 'AES-GCM', length: 128 }, true, ['encrypt']);
    assert.equal(out.hkdf, Buffer.from(await subtle.exportKey('raw', derived)).toString('hex'));
    assert.ok(crypto.createPublicKey({ key: Buffer.from(out.rsaSpki, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType === 'rsa');
  });

  it("WebCrypto: what a key exports is an ArrayBuffer of exactly its bytes, and an RSA key's publicExponent its three", async () => {
    // The webcrypto code takes `.buffer` of what the key handle exports: a Buffer that was a view gave the whole of what it looked into.
    const out = await nodeJson(t, `
      const { subtle } = globalThis.crypto;
      (async () => {
        const res = {};
        // From a Buffer out of the pool, as most are.
        const aes = await subtle.importKey('raw', Buffer.from('07'.repeat(32), 'hex'), 'AES-GCM', true, ['encrypt']);
        res.aes = (await subtle.exportKey('raw', aes)).byteLength;
        const ed = await subtle.generateKey('Ed25519', true, ['sign', 'verify']);
        res.ed = (await subtle.exportKey('raw', ed.publicKey)).byteLength;
        const ec = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        res.ec = (await subtle.exportKey('raw', ec.publicKey)).byteLength;
        res.spki = (await subtle.exportKey('spki', ec.publicKey)).byteLength;
        const rsa = await subtle.generateKey({ name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
        res.e = Array.from(rsa.publicKey.algorithm.publicExponent);
        res.eBuffer = rsa.publicKey.algorithm.publicExponent.buffer.byteLength;
        const again = await subtle.importKey('spki', await subtle.exportKey('spki', rsa.publicKey), { name: 'RSA-PSS', hash: 'SHA-256' }, true, ['verify']);
        res.eAgain = Array.from(new Uint8Array(again.algorithm.publicExponent.buffer));
        console.log(JSON.stringify(res));
      })();`);
    assert.deepEqual(out, { aes: 32, ed: 32, ec: 65, spki: 91, e: [1, 0, 1], eBuffer: 3, eAgain: [1, 0, 1] });
  });

  it('WebCrypto: AES-KW wraps and unwraps as RFC 3394 and native Node do, and refuses short, odd-sized and altered input', async () => {
    const { subtle } = globalThis.crypto;
    // RFC 3394, 4.1 (128-bit KEK, 128-bit data) and 4.6 (256-bit KEK, 256-bit data).
    const vectors = [
      ['000102030405060708090a0b0c0d0e0f', '00112233445566778899aabbccddeeff', '1fa68b0a8112b447aef34bd8fb5a7b829d3e862371d2cfe5'],
      ['000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', '00112233445566778899aabbccddeeff000102030405060708090a0b0c0d0e0f',
        '28c9f404c4b810f4cbccb35cfb87f8263f5786e2d80ed326cbc7f0e71a99f43bfb988b9b7a02dd21'],
    ];
    const out = await nodeJson(t, `
      const { subtle } = globalThis.crypto;
      (async () => {
        const res = { wrapped: [], unwrapped: [], errors: {} };
        for (const [kek, data] of input.vectors) {
          const key = await subtle.importKey('raw', Buffer.from(kek, 'hex'), 'AES-KW', false, ['wrapKey', 'unwrapKey']);
          const payload = await subtle.importKey('raw', Buffer.from(data, 'hex'), { name: 'AES-GCM' }, true, ['encrypt']);
          const wrapped = await subtle.wrapKey('raw', payload, key, 'AES-KW');
          res.wrapped.push(Buffer.from(wrapped).toString('hex'));
          const back = await subtle.unwrapKey('raw', wrapped, key, 'AES-KW', 'AES-GCM', true, ['encrypt']);
          res.unwrapped.push(Buffer.from(await subtle.exportKey('raw', back)).toString('hex'));
        }
        const key = await subtle.generateKey({ name: 'AES-KW', length: 192 }, true, ['wrapKey', 'unwrapKey']);
        const attempt = async (name, f) => { try { await f(); res.errors[name] = 'none'; } catch (e) { res.errors[name] = e.name; } };
        // The wrapped key must be 16 bytes at least, a wrapped one 24 and a multiple of 8.
        await attempt('wrap 8 bytes', async () => subtle.wrapKey('raw', await subtle.importKey('raw', new Uint8Array(8), { name: 'HMAC', hash: 'SHA-256' }, true, ['sign']), key, 'AES-KW'));
        for (const n of [0, 8, 16, 23, 25]) await attempt('unwrap ' + n, () => subtle.unwrapKey('raw', new Uint8Array(n), key, 'AES-KW', 'HKDF', false, ['deriveBits']));
        const aes = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
        const good = new Uint8Array(await subtle.wrapKey('raw', aes, key, 'AES-KW'));
        res.size = good.length;
        good[3] ^= 1;
        await attempt('unwrap altered', () => subtle.unwrapKey('raw', good, key, 'AES-KW', 'AES-GCM', true, ['encrypt']));
        console.log(JSON.stringify(res));
      })();`, { vectors: vectors.map(([kek, data]) => [kek, data]) });
    assert.deepEqual(out.wrapped, vectors.map((v) => v[2]));
    assert.deepEqual(out.unwrapped, vectors.map((v) => v[1]));
    assert.equal(out.size, 40);
    assert.deepEqual(
      out.errors,
      Object.fromEntries(['wrap 8 bytes', 'unwrap 0', 'unwrap 8', 'unwrap 16', 'unwrap 23', 'unwrap 25', 'unwrap altered'].map((k) => [k, 'OperationError'])),
    );
    // A key this machine's Node (OpenSSL) wraps, the box unwraps.
    const kek = await subtle.generateKey({ name: 'AES-KW', length: 256 }, true, ['wrapKey', 'unwrapKey']);
    const payload = await subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
    const wrapped = Buffer.from(await subtle.wrapKey('raw', payload, kek, 'AES-KW')).toString('hex');
    const raw = Buffer.from(await subtle.exportKey('raw', kek)).toString('hex');
    const outside = await nodeJson(t, `
      const { subtle } = globalThis.crypto;
      (async () => {
        const kek = await subtle.importKey('raw', Buffer.from(input.raw, 'hex'), 'AES-KW', false, ['unwrapKey', 'wrapKey']);
        const key = await subtle.unwrapKey('raw', Buffer.from(input.wrapped, 'hex'), kek, 'AES-KW', { name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
        const again = await subtle.wrapKey('raw', key, kek, 'AES-KW');
        console.log(JSON.stringify({ key: Buffer.from(await subtle.exportKey('raw', key)).toString('hex'), again: Buffer.from(again).toString('hex') }));
      })();`, { raw, wrapped });
    assert.equal(outside.key, Buffer.from(await subtle.exportKey('raw', payload)).toString('hex'));
    assert.equal(outside.again, wrapped);
  });


  it('WebCrypto: TurboSHAKE128/256 and KT128/256 give the vectors of RFC 9861: customization, domain byte, a message of several leaves', async () => {
    // RFC 9861, section 5. A message is its hex, or the length of ptn(n) = the bytes 00 01 .. fa 00 01 ..; [algorithm, message, output bytes, expected, customization (hex or ptn length) | domain byte].
    const vectors: [string, string | number, number, string, (string | number)?][] = [
      ['TurboSHAKE128', '', 32, '1e415f1c5983aff2169217277d17bb538cd945a397ddec541f1ce41af2c1b74c'],
      ['TurboSHAKE128', 'ffffff', 32, 'bf323f940494e88ee1c540fe660be8a0c93f43d15ec006998462fa994eed5dab', 0x01],
      ['TurboSHAKE256', 17 ** 3, 64, 'c74ebc919a5b3b0dd1228185ba02d29ef442d69d3d4276a93efe0bf9a16a7dc0cd4eabadab8cd7a5edd96695f5d360abe09e2c6511a3ec397da3b76b9e1674fb'],
      ['KT128', '', 32, '1ac2d450fc3b4205d19da7bfca1b37513c0803577ac7167f06fe2ce1f0ef39e5'],
      ['KT128', 17 ** 4, 32, '8701045e22205345ff4dda05555cbb5c3af1a771c2b89baef37db43d9998b9fe'],
      ['KT128', 'ff', 32, 'd848c5068ced736f4462159b9867fd4c20b808acc3d5bc48e0b06ba0a3762ec4', 41],
      ['KT256', '', 64, 'b23d2e9cea9f4904e02bec06817fc10ce38ce8e93ef4c89e6537076af8646404e3e8b68107b8833a5d30490aa33482353fd4adc7148ecb782855003aaebde4a9'],
      ['KT256', 17 ** 4, 64, 'b06275d284cd1cf205bcbe57dccd3ec1ff6686e3ed15776383e1f2fa3c6ac8f08bf8a162829db1a44b2a43ff83dd89c3cf1ceb61ede659766d5ccf817a62ba8d'],
      ['KT256', 'ff', 64, '47ef96dd616f200937aa7847e34ec2feae8087e3761dc0f8c1a154f51dc9ccf845d7adbce57ff64b639722c6a1672e3bf5372d87e00aff89be97240756998853', 41],
    ];
    const out = await nodeJson(t, `
      const { subtle } = globalThis.crypto;
      const ptn = (n) => Buffer.from(Array.from({ length: n }, (_, i) => i % 251));
      const bytes = (v) => (typeof v === 'number' ? ptn(v) : Buffer.from(v, 'hex'));
      (async () => {
        const digests = [];
        for (const [name, message, length, , extra] of input) {
          const algorithm = { name, outputLength: length * 8 };
          if (extra !== undefined) {
            if (name.startsWith('KT')) algorithm.customization = ptn(extra);
            else algorithm.domainSeparation = extra;
          }
          digests.push(Buffer.from(await subtle.digest(algorithm, bytes(message))).toString('hex'));
        }
        console.log(JSON.stringify(digests));
      })();`, vectors);
    assert.deepEqual(out, vectors.map((v) => v[3]));
  });

  it('an RSA key larger than the native library can use is refused when it is generated, asynchronously as synchronously (the host is not asked for it)', async () => {
    const out = await nodeJson(t, `
      const crypto = require('crypto');
      const options = { modulusLength: 5120 };
      (async () => {
        const res = {};
        try { crypto.generateKeyPairSync('rsa', options); res.sync = 'made'; } catch (e) { res.sync = e.message; }
        res.async = await new Promise((resolve) => crypto.generateKeyPair('rsa', options, (e) => resolve(e ? e.message : 'made')));
        console.log(JSON.stringify(res));
      })();`);
    assert.notEqual(out.sync, 'made');
    assert.equal(out.async, out.sync);
  });

  it('RSA keys the box generates asynchronously (the host makes them) or with Mbed TLS work alike: sign, verify, encrypt and every export format, against native Node', async () => {
    // generateKeyPair and subtle.generateKey go to the host's WebCrypto for 1024 bits and more with e = 3 or 65537; the synchronous one, e = 5 and 512 bits are Mbed TLS's.
    const cases: [string, number, number][] = [['async', 2048, 65537], ['webcrypto', 2048, 65537], ['webcrypto-e3', 1024, 3], ['sync', 1024, 65537], ['async-e5', 1024, 5], ['async-512', 512, 65537]];
    const out = await nodeJson(t, `
      const crypto = require('crypto');
      const { subtle } = globalThis.crypto;
      const message = Buffer.from('rsa test message');
      const pair = (how, bits, e) => {
        const options = { modulusLength: bits, publicExponent: e, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } };
        if (how === 'sync') return crypto.generateKeyPairSync('rsa', options);
        return new Promise((resolve, reject) => crypto.generateKeyPair('rsa', options, (err, publicKey, privateKey) => (err ? reject(err) : resolve({ publicKey, privateKey }))));
      };
      (async () => {
        const res = {};
        for (const [name, bits, e] of input) {
          const r = {};
          if (name.startsWith('webcrypto')) {
            const exponent = e === 3 ? new Uint8Array([3]) : new Uint8Array([1, 0, 1]);
            const key = await subtle.generateKey({ name: 'RSA-OAEP', modulusLength: bits, publicExponent: exponent, hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);
            r.algorithm = [key.publicKey.algorithm.modulusLength, Array.from(key.publicKey.algorithm.publicExponent)];
            r.privateJwk = await subtle.exportKey('jwk', key.privateKey);
            r.publicSpki = Buffer.from(await subtle.exportKey('spki', key.publicKey)).toString('base64');
            r.privatePkcs8 = Buffer.from(await subtle.exportKey('pkcs8', key.privateKey)).toString('base64');
            r.encrypted = Buffer.from(await subtle.encrypt({ name: 'RSA-OAEP' }, key.publicKey, message)).toString('base64');
            r.decrypted = Buffer.from(await subtle.decrypt({ name: 'RSA-OAEP' }, key.privateKey, Buffer.from(r.encrypted, 'base64'))).toString();
          } else {
            const { publicKey, privateKey } = await pair(name, bits, e);
            const priv = crypto.createPrivateKey(privateKey);
            const pub = crypto.createPublicKey(publicKey);
            r.details = [priv.asymmetricKeyDetails.modulusLength, Number(priv.asymmetricKeyDetails.publicExponent)];
            r.publicPem = publicKey;
            r.privatePem = privateKey;
            r.pkcs1 = priv.export({ type: 'pkcs1', format: 'pem' });
            r.jwk = priv.export({ format: 'jwk' });
            r.signature = crypto.sign('sha256', message, priv).toString('base64');
            r.verified = crypto.verify('sha256', message, pub, Buffer.from(r.signature, 'base64'));
            r.pss = crypto.sign('sha256', message, { key: priv, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }).toString('base64');
            r.encrypted = crypto.publicEncrypt(pub, message).toString('base64');
            r.decrypted = crypto.privateDecrypt(priv, Buffer.from(r.encrypted, 'base64')).toString();
          }
          res[name] = r;
        }
        console.log(JSON.stringify(res));
      })();`, cases);
    const message = Buffer.from('rsa test message');
    for (const [name, bits, e] of cases) {
      const r = out[name];
      if (name.startsWith('webcrypto')) {
        assert.deepEqual(r.algorithm, [bits, e === 3 ? [3] : [1, 0, 1]], name);
        const priv = crypto.createPrivateKey({ key: r.privateJwk, format: 'jwk' });
        const pub = crypto.createPublicKey({ key: Buffer.from(r.publicSpki, 'base64'), format: 'der', type: 'spki' });
        assert.equal(priv.asymmetricKeyDetails!.modulusLength, bits, name);
        assert.equal(Number(priv.asymmetricKeyDetails!.publicExponent), e, name);
        assert.equal(crypto.createPrivateKey({ key: Buffer.from(r.privatePkcs8, 'base64'), format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'der' }).toString('base64'), priv.export({ type: 'pkcs8', format: 'der' }).toString('base64'), name);
        assert.equal(crypto.privateDecrypt({ key: priv, oaepHash: 'sha256' }, Buffer.from(r.encrypted, 'base64')).toString(), message.toString(), name);
        assert.equal(r.decrypted, message.toString(), name);
        assert.equal(crypto.createPublicKey(priv).export({ type: 'spki', format: 'der' }).toString('base64'), r.publicSpki, name);
        continue;
      }
      const priv = crypto.createPrivateKey(r.privatePem);
      assert.deepEqual(r.details, [bits, e], name);
      assert.equal(priv.asymmetricKeyDetails!.modulusLength, bits, name);
      assert.equal(r.verified, true, name);
      // Both primes are prime to OpenSSL's test, and their product is the modulus (whichever library searched for them).
      const jwk = priv.export({ format: 'jwk' });
      for (const prime of [jwk.p!, jwk.q!]) assert.equal(crypto.checkPrimeSync(Buffer.from(prime, 'base64url')), true, name);
      assert.equal(BigInt('0x' + Buffer.from(jwk.p!, 'base64url').toString('hex')) * BigInt('0x' + Buffer.from(jwk.q!, 'base64url').toString('hex')), BigInt('0x' + Buffer.from(jwk.n!, 'base64url').toString('hex')), name);
      // Native Node (OpenSSL) reads every form of the key, and the signatures and ciphertext of the box.
      assert.equal(crypto.createPrivateKey(r.pkcs1).export({ type: 'pkcs8', format: 'pem' }), r.privatePem, name);
      assert.equal(crypto.createPrivateKey({ key: r.jwk, format: 'jwk' }).export({ type: 'pkcs8', format: 'pem' }), r.privatePem, name);
      assert.equal(crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' }), r.publicPem, name);
      assert.equal(crypto.verify('sha256', message, r.publicPem, Buffer.from(r.signature, 'base64')), true, name);
      assert.equal(crypto.verify('sha256', message, { key: r.publicPem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING }, Buffer.from(r.pss, 'base64')), true, name);
      assert.equal(crypto.privateDecrypt(priv, Buffer.from(r.encrypted, 'base64')).toString(), message.toString(), name);
      assert.equal(r.decrypted, message.toString(), name);
      // And the key is a key: signing with it natively gives what the box signs (PKCS#1 v1.5 is deterministic).
      assert.equal(crypto.sign('sha256', message, priv).toString('base64'), r.signature, name);
    }
  });

  it('X509Certificate and the legacy certificate object read as with OpenSSL', async () => {
    const fields = ['subject', 'subjectAltName', 'issuer', 'infoAccess', 'validFrom', 'validTo', 'fingerprint', 'fingerprint256', 'fingerprint512', 'keyUsage', 'serialNumber', 'ca', 'signatureAlgorithm'] as const;
    const out = await nodeJson(t, `
      const { X509Certificate } = require('crypto');
      const c = new X509Certificate(input.cert);
      const legacy = c.toLegacyObject();
      delete legacy.raw; delete legacy.pubkey;
      console.log(JSON.stringify({
        fields: Object.fromEntries(input.fields.map((f) => [f, c[f]])),
        legacy,
        validToDate: c.validToDate.toISOString(),
        checks: [c.checkHost('box.test'), c.checkHost('a.box.test'), c.checkHost('a.b.box.test'), c.checkHost('other.test'), c.checkEmail('admin@box.test'), c.checkIP('127.0.0.1'), c.checkIP('::1'), c.checkIP('10.0.0.1')],
        selfIssued: c.checkIssued(c), verified: c.verify(c.publicKey), keyType: c.publicKey.asymmetricKeyType,
        pem: c.toString() === input.cert,
      }));`, { cert: CERT, fields });
    const c = new crypto.X509Certificate(CERT);
    // What this machine's Node has (signatureAlgorithm is newer than Node 22).
    const known = fields.filter((f) => c[f] !== undefined);
    assert.deepEqual(Object.fromEntries(known.map((f) => [f, out.fields[f]])), Object.fromEntries(known.map((f) => [f, c[f]])));
    const legacy = c.toLegacyObject() as unknown as Record<string, unknown>;
    delete legacy.raw;
    delete legacy.pubkey;
    assert.deepEqual(out.legacy, JSON.parse(JSON.stringify(legacy)));
    assert.equal(out.validToDate, c.validToDate.toISOString());
    assert.deepEqual(out.checks, ['box.test', '*.box.test', undefined, undefined, 'admin@box.test', '127.0.0.1', '::1', undefined].map((v) => v ?? null));
    assert.deepEqual([out.selfIssued, out.verified, out.keyType, out.pem], [true, true, 'rsa', true]);
  });
});

describe('Node.js runtime: HTTPS to servers outside the box', { skip: skip || (!httpAppsReady(false) && 'needs curl, tlsproxy and busybox in demo/apps') }, () => {
  let servers: OutsideServers;
  let box: HttpBox;
  before(async () => {
    servers = await outsideServers({ git: false });
    const network = new DirectBackend({ allowPrivate: true, lookup: async (name) => [{ address: await servers.resolve(name), family: 4 }] });
    box = await httpBox(servers.target, { git: false, kernel: { network, jsExecutables: true } });
  });
  after(async () => {
    await box?.stop();
    await servers?.stop();
  });

  /** Runs a node script in the box with the cases' variables in its environment. */
  const node = (script: string, env = ''): Promise<string> => {
    box.t.kernel.writeFile('/tmp/net/case.js', script, 0o644);
    return box.sh(`${env} HTTPS="$HTTPS" WRONG_NAME="$WRONG_NAME" CA="$CA" OTHER_CA="$OTHER_CA" node /tmp/net/case.js`);
  };

  it('https.get and fetch: verified with the right CA, refused with the wrong CA and the wrong name', async () => {
    const out = await node(`
      const https = require('https'); const fs = require('fs'); const { HTTPS, WRONG_NAME, CA, OTHER_CA } = process.env;
      const get = (url, opts) => new Promise((resolve) => https.get(url, opts, (res) => {
        let body = ''; const tls = [res.socket.authorized, res.socket.getProtocol(), res.socket.getPeerCertificate(true).issuerCertificate.subject.CN];
        res.on('data', (d) => (body += d)).on('end', () => resolve(['ok', res.statusCode, body.trim(), ...tls]));
      }).on('error', (e) => resolve(['error', e.code])));
      (async () => {
        console.log(JSON.stringify(await get(HTTPS + '/hello.txt', { ca: fs.readFileSync(CA) })));
        console.log(JSON.stringify(await get(HTTPS + '/hello.txt', { ca: fs.readFileSync(OTHER_CA) })));
        console.log(JSON.stringify(await get(WRONG_NAME + '/hello.txt', { ca: fs.readFileSync(CA) })));
        console.log(JSON.stringify(await get(HTTPS + '/hello.txt', {})));
        console.log(JSON.stringify(await get(WRONG_NAME + '/hello.txt', { rejectUnauthorized: false })));
        const res = await fetch(HTTPS + '/cgi-bin/echo?q=1', { method: 'POST', body: 'from fetch', headers: { 'x-test': 'tls' } });
        console.log(res.status, (await res.text()).split('\\n').filter((l) => /^(method|query|x-test|body)=/.test(l)).join(' '));
        await fetch(WRONG_NAME + '/hello.txt').catch((e) => console.log('fetch', e.cause?.code));
      })();`, 'NODE_EXTRA_CA_CERTS="$CA"');
    assert.equal(out, [
      '["ok",200,"hello from the box",true,"TLSv1.3","h5box test CA"]',
      '["error","UNABLE_TO_VERIFY_LEAF_SIGNATURE"]',
      '["error","ERR_TLS_CERT_ALTNAME_INVALID"]',
      '["ok",200,"hello from the box",true,"TLSv1.3","h5box test CA"]',
      '["ok",200,"hello from the box",false,"TLSv1.3","h5box test CA"]',
      '200 method=POST query=q=1 x-test=tls body=from fetch',
      'fetch ERR_TLS_CERT_ALTNAME_INVALID',
      '',
    ].join('\n'));
  });

  it('downloads and uploads 16 MiB over TLS', async () => {
    const out = await node(`
      const https = require('https'); const crypto = require('crypto'); const { HTTPS } = process.env;
      const t0 = performance.now();
      https.get(HTTPS + '/big.bin', (res) => {
        const h = crypto.createHash('sha256'); let n = 0; const chunks = [];
        res.on('data', (d) => { h.update(d); n += d.length; chunks.push(d); });
        res.on('end', () => {
          const sum = h.digest('hex'); const body = Buffer.concat(chunks); const t1 = performance.now();
          https.get(HTTPS + '/big.bin.sha256', (r) => {
            let want = ''; r.on('data', (d) => (want += d)).on('end', () => {
              console.log(n, sum === want.trim() ? 'download-ok' : 'download-bad');
              const req = https.request(HTTPS + '/cgi-bin/sum', { method: 'POST', headers: { 'content-length': body.length } }, (res2) => {
                let s = ''; res2.on('data', (d) => (s += d)).on('end', () => {
                  console.log(s.trim() === body.length + ' ' + sum ? 'upload-ok' : 'upload-bad ' + s);
                  console.error = () => {}; process.stdout.write('');
                  require('fs').writeFileSync('/tmp/net/timing', JSON.stringify({ download: Math.round(t1 - t0), upload: Math.round(performance.now() - t1) }));
                });
              });
              req.end(body);
            });
          });
        });
      });`, 'NODE_EXTRA_CA_CERTS="$CA"');
    assert.equal(out, '16777216 download-ok\nupload-ok\n');
    console.log(`  16 MiB over TLS in the box (ms): ${await box.sh('cat /tmp/net/timing')}`);
  });
});

// The servers above are Mbed TLS's, which has no HTTP/2. OpenSSL, like the servers of the
// Internet, sends NewSessionTicket messages right after a TLS 1.3 handshake (reads and writes
// must get past them), and many servers offer HTTP/2 too. They also answer fetch's
// Accept-Encoding: br, gzip, deflate, zstd with Brotli, or (some, like www.facebook.com) Zstandard.
const zstdNative = typeof zlib.zstdCompressSync === 'function';
describe('Node.js runtime: HTTPS to native Node (OpenSSL): session tickets, HTTP/2 on offer, Brotli, Zstandard', { skip }, () => {
  let t: TestKernel;
  let server: HttpsServer;
  let h2: Http2SecureServer;
  let url = '';
  let h2url = '';
  const listen = async (s: HttpsServer | Http2SecureServer): Promise<string> => {
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    return `https://box.test:${(s.address() as AddressInfo).port}`;
  };
  /** What /encoded sends, compressed as the request's Accept-Encoding allows. */
  const TEXT = Array.from({ length: 3000 }, (_, i) => `line ${i} of the encoded response\n`).join('');
  /** The streamed Brotli response's pieces; each waits for the client to say it has the one before. */
  const PIECES = 4;
  const piece = (i: number): string => `piece ${i}\n`.repeat(300);
  let acks: (() => void)[] = [];
  const respond = (req: IncomingMessage, res: ServerResponse): void => {
    const accept = String(req.headers['accept-encoding'] ?? '');
    if (req.url === '/big') res.end(Buffer.alloc(1 << 20, 'x'));
    else if (req.url === '/encoded') {
      const [encoding, body] = /\bbr\b/.test(accept) ? ['br', zlib.brotliCompressSync(TEXT)] : /\bgzip\b/.test(accept) ? ['gzip', zlib.gzipSync(TEXT)] : ['identity', Buffer.from(TEXT)];
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': encoding, 'x-accepted': accept });
      res.end(body);
    } else if (req.url === '/zstd') {
      // A server that prefers Zstandard when it is offered.
      const [encoding, body] = /\bzstd\b/.test(accept) ? ['zstd', zlib.zstdCompressSync(TEXT)] : ['gzip', zlib.gzipSync(TEXT)];
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': encoding, 'x-accepted': accept });
      res.end(body);
    } else if (req.url === '/br-stream' || req.url === '/zstd-stream') {
      const zstd = req.url === '/zstd-stream';
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': zstd ? 'zstd' : 'br' });
      const enc: zlib.BrotliCompress | zlib.ZstdCompress = zstd ? zlib.createZstdCompress() : zlib.createBrotliCompress();
      enc.pipe(res);
      const gates = Array.from({ length: PIECES }, () => Promise.withResolvers<void>());
      acks = gates.map((g) => g.resolve);
      (async () => {
        for (let i = 0; i < PIECES; i++) {
          enc.write(piece(i));
          await new Promise<void>((resolve) => enc.flush(() => resolve()));
          // A client that gets the body only at its end never says it has a piece.
          const late = await Promise.race([gates[i].promise.then(() => false), new Promise<boolean>((resolve) => setTimeout(resolve, 10_000, true))]);
          if (late) enc.write('the client did not see this piece before the end\n');
        }
        enc.end();
      })();
    } else if (req.url?.startsWith('/ack/')) {
      acks[Number(req.url.slice(5))]?.();
      res.end('ok');
    } else res.end(`hello ${req.url}\n`);
  };
  before(async () => {
    server = createHttpsServer({ key: BOX_KEY, cert: BOX_CERT }, respond);
    h2 = createSecureServer({ allowHTTP1: true, key: BOX_KEY, cert: BOX_CERT }, (req, res) => res.end(`HTTP/${req.httpVersion}\n`));
    url = await listen(server);
    h2url = await listen(h2);
    const network = new DirectBackend({ allowPrivate: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    t = boot({ kernel: { network, jsExecutables: true } });
    t.kernel.writeFile('/tmp/ca.pem', BOX_CERT, 0o644);
  });
  after(async () => {
    t?.stop();
    for (const s of [server, h2]) await new Promise((resolve) => (s ? s.close(resolve) : resolve(null)));
  });

  it('https.get on kept-alive and closed connections, 1 MiB, and a request written some time after the handshake', async () => {
    const out = await nodeJson(t, `
      const https = require('https'); const tls = require('tls'); const { url, ca } = input;
      const get = (path, opts) => new Promise((resolve, reject) => https.get(url + path, { ca, ...opts }, (res) => {
        let n = 0; let first = ''; const tls = [res.socket.getProtocol(), res.socket.authorized];
        res.on('data', (d) => { if (!n) first = String(d.subarray(0, 12)).trim(); n += d.length; });
        res.on('end', () => resolve([res.statusCode, ...tls, n, first]));
      }).on('error', reject));
      // The tickets have arrived, and nothing behind them, by the time this one writes.
      const late = () => new Promise((resolve, reject) => {
        const s = tls.connect({ host: 'box.test', port: new URL(url).port, servername: 'box.test', ca }, () => {
          setTimeout(() => s.write('GET /late HTTP/1.1\\r\\nHost: box.test\\r\\nConnection: close\\r\\n\\r\\n'), 300);
        });
        let body = ''; s.on('data', (d) => (body += d)).on('end', () => resolve(body.split('\\r\\n')[0])).on('error', reject);
      });
      (async () => {
        const out = [await get('/a'), await get('/b'), await get('/c', { agent: false, headers: { connection: 'close' } }), await get('/big'), await late()];
        console.log(JSON.stringify(out));
        process.exit(0);
      })().catch((e) => { console.log(JSON.stringify(['error', e.code, e.message])); process.exit(0); });`, { url, ca: BOX_CERT });
    assert.deepEqual(out, [
      [200, 'TLSv1.3', true, 9, 'hello /a'],
      [200, 'TLSv1.3', true, 9, 'hello /b'],
      [200, 'TLSv1.3', true, 9, 'hello /c'],
      [200, 'TLSv1.3', true, 1 << 20, 'xxxxxxxxxxxx'],
      'HTTP/1.1 200 OK',
    ]);
  });

  it('fetch speaks HTTP/2 to a server that offers both, https.get HTTP/1.1', async () => {
    const script = `
      const https = require('https'); const url = process.argv[2];
      (async () => {
        const res = await fetch(url + '/');
        console.log('fetch', res.status, (await res.text()).trim());
        https.get(url + '/', (r) => { console.log('https.get', r.socket.alpnProtocol, 'HTTP/' + r.httpVersion); r.resume(); r.on('end', () => process.exit(0)); });
      })().catch((e) => { console.log('error', e.cause?.code ?? e.code, e.message); process.exit(0); });`;
    t.kernel.writeFile('/tmp/h2.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/h2.js', h2url], { env: { NODE_EXTRA_CA_CERTS: '/tmp/ca.pem' }, cwd: '/tmp' });
    // https.get offers no protocols (as in Node); fetch offers both, and the server prefers h2.
    assert.equal(r.stdout, 'fetch 200 HTTP/2.0\nhttps.get false HTTP/1.1\n', r.stderr);
  });

  /** Runs `script` (with `url`) by node in the box, trusting the server's certificate; returns its output as JSON. */
  const fetchJson = async (script: string): Promise<any> => {
    t.kernel.writeFile('/tmp/fetch.js', `const url = process.argv[2];\n${script}`, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/fetch.js', url], { env: { NODE_EXTRA_CA_CERTS: '/tmp/ca.pem' }, cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    return JSON.parse(r.stdout);
  };

  it('fetch reads a body sent with Brotli (the default Accept-Encoding gets it), gzip or no encoding', async () => {
    const out = await fetchJson(`
      const crypto = require('crypto');
      (async () => {
        const out = [];
        for (const accept of [undefined, 'gzip, deflate', 'identity']) {
          const res = await fetch(url + '/encoded', accept ? { headers: { 'accept-encoding': accept } } : {});
          const text = await res.text();
          out.push([res.status, res.headers.get('content-encoding'), res.headers.get('x-accepted'), text.length, crypto.createHash('sha256').update(text).digest('hex')]);
        }
        console.log(JSON.stringify(out));
      })();`);
    const sum = crypto.createHash('sha256').update(TEXT).digest('hex');
    // undici's default.
    assert.deepEqual(out, [
      [200, 'br', 'br, gzip, deflate, zstd', TEXT.length, sum],
      [200, 'gzip', 'gzip, deflate', TEXT.length, sum],
      [200, 'identity', 'identity', TEXT.length, sum],
    ]);
  });

  it('fetch reads a body sent with Zstandard by a server that prefers it', { skip: !zstdNative && 'needs a Node with zlib.zstd* to serve it' }, async () => {
    const out = await fetchJson(`
      const crypto = require('crypto');
      (async () => {
        const res = await fetch(url + '/zstd');
        const text = await res.text();
        console.log(JSON.stringify([res.status, res.headers.get('content-encoding'), res.headers.get('x-accepted'), text.length, crypto.createHash('sha256').update(text).digest('hex')]));
      })();`);
    assert.deepEqual(out, [200, 'zstd', 'br, gzip, deflate, zstd', TEXT.length, crypto.createHash('sha256').update(TEXT).digest('hex')]);
  });

  for (const [name, path] of [['Brotli', '/br-stream'], ['Zstandard', '/zstd-stream']]) {
  it(`fetch decodes a streamed ${name} response piece by piece, as the server flushes them`, { skip: path === '/zstd-stream' && !zstdNative && 'needs a Node with zlib.zstd* to serve it' }, async () => {
    const out = await fetchJson(`
      (async () => {
        const res = await fetch(url + '${path}');
        const reader = res.body.getReader(); const decoder = new TextDecoder();
        const pieces = ${JSON.stringify(Array.from({ length: PIECES }, (_, i) => piece(i)))};
        let text = ''; let seen = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          // Tell the server about each piece as soon as it is all here: it sends the next one only then.
          while (seen < pieces.length && text.length >= pieces.slice(0, seen + 1).join('').length) await (await fetch(url + '/ack/' + seen++)).text();
        }
        console.log(JSON.stringify([res.headers.get('content-encoding'), seen, text === pieces.join('')]));
      })();`);
    assert.deepEqual(out, [path === '/br-stream' ? 'br' : 'zstd', PIECES, true]);
  });
  }
});

// Session resumption against OpenSSL, both ways: the box's clients resume with native Node's
// servers, and native Node's clients with the box's servers; each side's own isSessionReused()
// says what happened, so the other end is not taking the box's word for it.
describe('Node.js runtime: TLS session resumption against native Node (OpenSSL)', { skip }, () => {
  let t: TestKernel;
  const servers: (TlsServer | HttpsServer)[] = [];
  const bridges: NetServer[] = [];
  const sockets = new Set<NetSocket>();
  let port13 = 0;
  let port12 = 0;
  let httpsPort = 0;
  const listen = async (s: TlsServer | HttpsServer): Promise<number> => {
    servers.push(s);
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
    return (s.address() as AddressInfo).port;
  };
  /** Says whether OpenSSL resumed the session, and closes. */
  const greet = (s: TLSSocket): void => {
    s.end(`${s.isSessionReused() ? 'resumed' : 'full'} ${s.getProtocol()}`);
  };
  before(async () => {
    port13 = await listen(createTlsServer({ key: BOX_KEY, cert: BOX_CERT }, greet));
    port12 = await listen(createTlsServer({ key: BOX_KEY, cert: BOX_CERT, maxVersion: 'TLSv1.2' }, greet));
    httpsPort = await listen(createHttpsServer({ key: BOX_KEY, cert: BOX_CERT }, (req, res) => res.end(`${(req.socket as TLSSocket).isSessionReused() ? 'resumed' : 'full'}`)));
    const network = new DirectBackend({ allowPrivate: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] });
    t = boot({ kernel: { network, jsExecutables: true } });
    t.kernel.writeFile('/tmp/ca.pem', BOX_CERT, 0o644);
    t.kernel.writeFile('/tmp/key.pem', BOX_KEY, 0o600);
  });
  after(async () => {
    for (const s of sockets) s.destroy();
    for (const s of [...servers, ...bridges]) await new Promise((resolve) => s.close(resolve));
    t?.stop();
  });

  it('the box\'s client resumes with OpenSSL\'s server: TLS 1.3 and 1.2 tickets, \'session\' events, getSession(), https.Agent', async () => {
    const out = await nodeJson(t, `
      const tls = require('tls'); const https = require('https'); const fs = require('fs');
      const ca = fs.readFileSync('/tmp/ca.pem');
      const connect = (port, opts = {}) => new Promise((resolve, reject) => {
        const s = tls.connect({ host: 'box.test', port, servername: 'box.test', ca, ...opts });
        const sessions = []; let said = ''; let seen;
        s.on('session', (session) => sessions.push(session));
        s.on('secureConnect', () => (seen = { reused: s.isSessionReused(), authorized: s.authorized, cn: s.getPeerCertificate().subject?.CN }));
        s.on('data', (d) => { said += d; seen.session = s.getSession(); seen.ticket = !!s.getTLSTicket(); });
        s.on('error', reject);
        s.on('close', () => resolve({ said, sessions, ...seen }));
      });
      const summary = (r) => [r.said, r.reused, r.authorized, r.cn, r.sessions.length > 0, !!r.session];
      (async () => {
        const out = {};
        for (const [name, port] of [['13', input.port13], ['12', input.port12]]) {
          const first = await connect(port);
          const second = await connect(port, { session: first.sessions.at(-1) });
          // getSession() gives a session that resumes too, and the resumed connection gets new tickets (TLS 1.3).
          const third = await connect(port, { session: second.session });
          // A session is only offered to the name it was made for (Node's own check).
          const other = await connect(port, { session: first.sessions.at(-1), servername: 'other.test', checkServerIdentity: () => undefined });
          out[name] = [summary(first), summary(second), summary(third), other.said, second.ticket, first.sessions.length];
        }
        const agent = new https.Agent({ keepAlive: false });
        const get = () => new Promise((resolve, reject) => https.get({ host: 'box.test', port: input.httpsPort, path: '/', ca, agent }, (res) => {
          let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve([body, res.socket.isSessionReused()]));
        }).on('error', reject));
        out.agent = [await get(), await get(), await get()];
        console.log(JSON.stringify(out));
      })().catch((e) => { console.log(JSON.stringify(['error', e.code, e.message])); });`, { port13, port12, httpsPort });
    // OpenSSL sends two tickets after a full TLS 1.3 handshake (two 'session' events) and, here, none
    // after a resumed one; native Node's client sees the same.
    assert.deepEqual(out['13'], [
      ['full TLSv1.3', false, true, 'box.test', true, true],
      ['resumed TLSv1.3', true, true, 'box.test', false, true],
      ['resumed TLSv1.3', true, true, 'box.test', false, true],
      'full TLSv1.3', true, 2,
    ]);
    assert.deepEqual(out['12'], [
      ['full TLSv1.2', false, true, 'box.test', true, true],
      ['resumed TLSv1.2', true, true, 'box.test', false, true],
      ['resumed TLSv1.2', true, true, 'box.test', false, true],
      'full TLSv1.2', true, 1,
    ]);
    assert.deepEqual(out.agent, [['full', false], ['resumed', true], ['resumed', true]]);
  });

  /** Runs `script` in the box as a TLS server on `port`, published on this machine's loopback; returns that port and its end. */
  const boxServer = async (port: number, script: string): Promise<{ port: number; done: Promise<string> }> => {
    const ready = `/tmp/ready-${port}`;
    t.kernel.writeFile(`/tmp/server-${port}.js`, `
      const tls = require('tls'); const fs = require('fs');
      const options = { key: fs.readFileSync('/tmp/key.pem'), cert: fs.readFileSync('/tmp/ca.pem') };
      const listen = (server) => server.listen(${port}, () => fs.writeFileSync('${ready}', ''));
      ${script}`, 0o644);
    const done = t.exec(['/usr/bin/node', `/tmp/server-${port}.js`], { cwd: '/tmp' }).then((r) => {
      assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
      return r.stdout;
    });
    for (let i = 0; ; i++) {
      try {
        await t.kernel.readFile(ready);
        break;
      } catch {
        if (i > 400) throw new Error(`the box's server on ${port} did not start`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    const bridge = await publish(t.kernel, port, sockets);
    bridges.push(bridge);
    return { port: (bridge.address() as AddressInfo).port, done };
  };

  /** Native Node's client: connects `n` times, each offering the session the one before got; what each saw. */
  const nativeClients = async (port: number, n: number, opts: Record<string, unknown> = {}): Promise<[string, boolean][]> => {
    const out: [string, boolean][] = [];
    let session: Buffer | undefined;
    for (let i = 0; i < n; i++) {
      out.push(await new Promise((resolve, reject) => {
        const s = tlsConnect({ host: '127.0.0.1', port, servername: 'box.test', ca: BOX_CERT, session, ...opts });
        let said = '';
        let reused = false;
        s.on('secureConnect', () => (reused = s.isSessionReused()));
        s.on('session', (got) => (session = got));
        s.on('data', (d) => (said += d));
        s.on('error', reject);
        s.on('close', () => resolve([said, reused]));
      }));
    }
    return out;
  };

  it('OpenSSL\'s client resumes with the box\'s server: TLS 1.3 and 1.2 tickets, sessions by ID (newSession, resumeSession), shared ticket keys', async () => {
    const box = await boxServer(19443, `
      let n = 0;
      const greet = (s) => { s.end((s.isSessionReused() ? 'resumed ' : 'full ') + s.getProtocol()); if (++n === 6) server.close(); };
      const server = tls.createServer(options, greet);
      listen(server);`);
    assert.deepEqual(await nativeClients(box.port, 3), [['full TLSv1.3', false], ['resumed TLSv1.3', true], ['resumed TLSv1.3', true]]);
    assert.deepEqual(await nativeClients(box.port, 3, { maxVersion: 'TLSv1.2' }), [['full TLSv1.2', false], ['resumed TLSv1.2', true], ['resumed TLSv1.2', true]]);
    await box.done;

    // No tickets: TLS 1.2 sessions go by ID through the application's store.
    const byId = await boxServer(19444, `
      const store = new Map(); const events = []; let n = 0;
      const server = tls.createServer({ ...options, maxVersion: 'TLSv1.2', secureOptions: require('crypto').constants.SSL_OP_NO_TICKET }, (s) => {
        s.end((s.isSessionReused() ? 'resumed ' : 'full ') + s.getProtocol());
        if (++n === 2) server.close(() => console.log(JSON.stringify(events)));
      });
      server.on('newSession', (id, data, done) => { events.push('new ' + id.toString('hex')); store.set(id.toString('hex'), data); setTimeout(done, 10); });
      server.on('resumeSession', (id, done) => { events.push('resume ' + id.toString('hex') + store.has(id.toString('hex'))); done(null, store.get(id.toString('hex'))); });
      listen(server);`);
    assert.deepEqual(await nativeClients(byId.port, 2), [['full TLSv1.2', false], ['resumed TLSv1.2', true]]);
    // OpenSSL's first ClientHello has a session ID of its own too (as Node notes, 'resumeSession' sees it).
    const events: string[] = JSON.parse(await byId.done);
    const id = events.find((e) => e.startsWith('new '))?.slice(4);
    assert.deepEqual(events.filter((e) => !/^resume \w+false$/.test(e)), [`new ${id}`, `resume ${id}true`]);
    assert.equal(id?.length, 64);

    // Two servers with the same ticket keys resume each other's sessions; another server's do not.
    const shared = await boxServer(19445, `
      const a = tls.createServer(options, (s) => s.end('a ' + (s.isSessionReused() ? 'resumed' : 'full')));
      const b = tls.createServer(options, (s) => { s.end('b ' + (s.isSessionReused() ? 'resumed' : 'full')); a.close(); b.close(); c.close(); });
      const c = tls.createServer(options, (s) => s.end('c ' + (s.isSessionReused() ? 'resumed' : 'full')));
      b.setTicketKeys(a.getTicketKeys());
      a.listen(19446); c.listen(19447); listen(b);`);
    const viaA = await publish(t.kernel, 19446, sockets);
    const viaC = await publish(t.kernel, 19447, sockets);
    bridges.push(viaA, viaC);
    const session = await new Promise<Buffer>((resolve, reject) => {
      const s = tlsConnect({ host: '127.0.0.1', port: (viaA.address() as AddressInfo).port, servername: 'box.test', ca: BOX_CERT });
      let got: Buffer;
      s.on('session', (x) => (got = x)).on('data', () => {}).on('error', reject).on('close', () => resolve(got));
    });
    const reuse = (p: number): Promise<string> => new Promise((resolve, reject) => {
      const s = tlsConnect({ host: '127.0.0.1', port: p, servername: 'box.test', ca: BOX_CERT, session });
      let said = '';
      let reused = false;
      s.on('secureConnect', () => (reused = s.isSessionReused()));
      s.on('data', (d) => (said += d)).on('error', reject).on('close', () => resolve(`${said} ${reused}`));
    });
    assert.equal(await reuse((viaC.address() as AddressInfo).port), 'c full false');
    assert.equal(await reuse(shared.port), 'b resumed true');
    await shared.done;
  });

  it('the box resumes with itself, and a session is not resumed after its context\'s timeout', async () => {
    const out = await nodeJson(t, `
      const tls = require('tls'); const fs = require('fs');
      const options = { key: fs.readFileSync('/tmp/key.pem'), cert: fs.readFileSync('/tmp/ca.pem') };
      const server = tls.createServer({ ...options, sessionTimeout: 1 }, (s) => s.end(s.isSessionReused() ? 'resumed' : 'full'));
      const connect = (port, session, opts = {}) => new Promise((resolve, reject) => {
        const s = tls.connect({ port, host: '127.0.0.1', servername: 'box.test', ca: options.cert, session, ...opts });
        let said = ''; let got; let reused;
        s.on('secureConnect', () => (reused = s.isSessionReused()));
        s.on('session', (x) => (got = x)).on('data', (d) => (said += d)).on('error', reject).on('close', () => resolve([said, reused, got]));
      });
      server.listen(0, async () => {
        const { port } = server.address(); const out = [];
        for (const maxVersion of ['TLSv1.3', 'TLSv1.2']) {
          const [a, , session] = await connect(port, undefined, { maxVersion });
          const [b, reused] = await connect(port, session, { maxVersion });
          await new Promise((resolve) => setTimeout(resolve, 2100));
          const [c] = await connect(port, session, { maxVersion });
          out.push([a, b, reused, c]);
        }
        server.close();
        console.log(JSON.stringify(out));
      });`);
    assert.deepEqual(out, [['full', 'resumed', true, 'full'], ['full', 'resumed', true, 'full']]);
  });
});

describe('Node.js runtime: an HTTPS server in the box, and npm over HTTPS', { skip: skip || (!hasApp('busybox') && 'needs BusyBox in demo/apps') || (!hasApp('curl') && 'needs curl in demo/apps') || (!hasApp('tlsproxy') && 'needs tlsproxy in demo/apps') }, () => {
  let t: TestKernel;
  const sh = async (script: string): Promise<string> => {
    const r = await t.exec(['/bin/sh', '-c', `set -e\n${script}`], { cwd: '/root', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' } });
    assert.equal(r.code, 0, `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    return r.stdout;
  };
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    await sh(`mkdir -p /srv/tls && tlsproxy ca /srv/tls box.test registry.test
      echo '127.0.0.1 box.test registry.test' >> /etc/hosts`);
    t.kernel.writeFile('/srv/server.js', `
      const https = require('https'); const fs = require('fs');
      const opts = { key: fs.readFileSync('/srv/tls/server.key'), cert: fs.readFileSync('/srv/tls/server.crt') };
      https.createServer(opts, (req, res) => {
        if (req.url === '/stream') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          let i = 0;
          const timer = setInterval(() => { res.write('chunk ' + i + '\\n'); if (++i === 5) { clearInterval(timer); res.end('done\\n'); } }, 20);
          return;
        }
        let body = ''; req.on('data', (d) => (body += d)).on('end', () => res.end(req.method + ' ' + req.url + ' ' + body + ' via ' + req.socket.getProtocol() + '\\n'));
      }).listen(18443, () => fs.writeFileSync('/srv/ready', ''));`, 0o644);
    await sh(`node /srv/server.js </dev/null >/srv/server.log 2>&1 &
      echo $! > /srv/server.pid
      i=0; until [ -e /srv/ready ]; do i=$((i + 1)); [ $i -lt 200 ] || { cat /srv/server.log; exit 1; }; sleep 0.05; done`);
  });
  after(async () => {
    await sh('kill $(cat /srv/server.pid) 2>/dev/null || true').catch(() => {});
    t?.stop();
  });

  it('curl (Mbed TLS), Python (OpenSSL) and Node reach it with verification; a streamed response', async () => {
    assert.equal(await sh(`curl -sS --cacert /srv/tls/ca.crt -d from=curl https://box.test:18443/c`), 'POST /c from=curl via TLSv1.3\n');
    assert.equal(await sh(`curl -sS --cacert /srv/tls/ca.crt --tls-max 1.2 https://box.test:18443/t12`), 'GET /t12  via TLSv1.2\n');
    assert.equal(await sh(`curl -sS --cacert /srv/tls/ca.crt -N https://box.test:18443/stream`), 'chunk 0\nchunk 1\nchunk 2\nchunk 3\nchunk 4\ndone\n');
    assert.equal(await sh(`curl -sS https://box.test:18443/ 2>/dev/null || echo "no-ca=$?"`), 'no-ca=60\n');
    t.kernel.writeFile('/tmp/client.js', `
      const https = require('https');
      https.get('https://box.test:18443/node', { ca: require('fs').readFileSync('/srv/tls/ca.crt') }, (res) => res.pipe(process.stdout));`, 0o644);
    assert.equal(await sh('node /tmp/client.js'), 'GET /node  via TLSv1.3\n');
    if (hasApp('python3')) {
      const py = `import ssl, urllib.request
ctx = ssl.create_default_context(cafile='/srv/tls/ca.crt')
print(urllib.request.urlopen('https://box.test:18443/py', context=ctx).read().decode(), end='')
try:
    urllib.request.urlopen('https://box.test:18443/py', context=ssl.create_default_context())
except Exception as e:
    print(type(e.reason).__name__)`;
      t.kernel.writeFile('/tmp/client.py', py, 0o644);
      assert.equal(await sh('python3 /tmp/client.py'), 'GET /py  via TLSv1.3\nSSLCertVerificationError\n');
    }
  });

  it('npm installs a package from an HTTPS registry (NODE_EXTRA_CA_CERTS)', { skip: !existsSync(npmTarball) && 'needs the Node.js source tarball in node_modules/.cache/h5box-nodejs' }, async () => {
    const npm = join(await sourceTree(undefined, 'npm'), 'deps/npm');
    installTree(t.kernel, npm, '/usr/lib/node_modules/npm');
    await sh(`mkdir -p /srv/pkg/package /tmp/app && cd /srv/pkg
      printf '{"name":"tiny-pkg","version":"1.0.0","main":"index.js"}' > package/package.json
      echo "module.exports = 'tiny over https';" > package/index.js
      tar -czf tiny-pkg-1.0.0.tgz package
      echo '{"name":"app","version":"1.0.0"}' > /tmp/app/package.json`);
    t.kernel.writeFile('/srv/registry.js', `
      const https = require('https'); const fs = require('fs'); const crypto = require('crypto');
      const tgz = fs.readFileSync('/srv/pkg/tiny-pkg-1.0.0.tgz');
      const base = 'https://registry.test:4873';
      const doc = { name: 'tiny-pkg', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { name: 'tiny-pkg', version: '1.0.0', main: 'index.js',
        dist: { tarball: base + '/tiny-pkg/-/tiny-pkg-1.0.0.tgz', shasum: crypto.createHash('sha1').update(tgz).digest('hex'),
                integrity: 'sha512-' + crypto.createHash('sha512').update(tgz).digest('base64') } } } };
      https.createServer({ key: fs.readFileSync('/srv/tls/server.key'), cert: fs.readFileSync('/srv/tls/server.crt') }, (req, res) => {
        if (req.url === '/tiny-pkg') return res.end(JSON.stringify(doc));
        if (req.url === '/tiny-pkg/-/tiny-pkg-1.0.0.tgz') return res.end(tgz);
        res.statusCode = 404; res.end('{}');
      }).listen(4873, () => fs.writeFileSync('/srv/registry-ready', ''));`, 0o644);
    await sh(`node /srv/registry.js </dev/null >/srv/registry.log 2>&1 &
      echo $! > /srv/registry.pid
      i=0; until [ -e /srv/registry-ready ]; do i=$((i + 1)); [ $i -lt 200 ] || { cat /srv/registry.log; exit 1; }; sleep 0.05; done`);
    try {
      const t0 = performance.now();
      const out = await sh(`cd /tmp/app
        NODE_EXTRA_CA_CERTS=/srv/tls/ca.crt node /usr/lib/node_modules/npm/bin/npm-cli.js install tiny-pkg --registry https://registry.test:4873/ --no-audit --no-fund --loglevel=error >/tmp/npm.log 2>&1 || { cat /tmp/npm.log; exit 1; }
        node -p "require('tiny-pkg') + ' ' + JSON.stringify(require('./package.json').dependencies)"`);
      assert.equal(out, 'tiny over https {"tiny-pkg":"^1.0.0"}\n');
      console.log(`  npm install over HTTPS: ${Math.round(performance.now() - t0)} ms`);
    } finally {
      await sh('kill $(cat /srv/registry.pid) 2>/dev/null || true');
    }
  });
});

describe('Node.js runtime: TLS compatibility', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.writeFile('/tmp/ca-dup.pem', `${BOX_CERT}\n${BOX_CERT}\n`, 0o644);
  });
  after(() => t.stop());

  it('CA certificate store: deduplication, formatting, DataView/validation recovery, system CA and CLI flags', async () => {
    const script = `
      const tls = require('tls');
      const { Worker } = require('worker_threads');
      const fs = require('fs');
      const pem = fs.readFileSync('/tmp/ca-dup.pem');
      const bundled = tls.rootCertificates;
      const extra = tls.getCACertificates('extra');
      const dv = new DataView(pem.buffer, pem.byteOffset, pem.byteLength);
      tls.setDefaultCACertificates([dv, pem.toString('utf8')]);
      const afterSet = tls.getCACertificates('default');
      let badAsn1, noCerts;
      try {
        tls.setDefaultCACertificates(['-----BEGIN CERTIFICATE-----\\nAAAA\\n-----END CERTIFICATE-----\\n']);
      } catch (e) { badAsn1 = e.code; }
      try {
        tls.setDefaultCACertificates(['not a pem']);
      } catch (e) { noCerts = e.code; }
      const recovered = tls.getCACertificates('default').length;
      const runWorker = (execArgv) => new Promise((resolve, reject) => {
        const w = new Worker("const { parentPort } = require('worker_threads'); parentPort.postMessage(process.execArgv);", { eval: true, execArgv });
        w.once('message', resolve);
        w.once('error', reject);
      });
      (async () => {
        const w1 = await runWorker(['--use-system-ca']);
        const w2 = await runWorker(['--no-use-system-ca']);
        console.log(JSON.stringify({
          bundledCount: bundled.length,
          bundledEndsClean: bundled[0].endsWith('-----END CERTIFICATE-----'),
          extraCount: extra.length,
          extraEndsNewline: extra[0].endsWith('-----END CERTIFICATE-----\\n'),
          afterSetCount: afterSet.length,
          badAsn1,
          noCerts,
          recovered,
          w1,
          w2,
        }));
      })();
    `;
    t.kernel.writeFile('/tmp/ca-test.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/ca-test.js'], {
      cwd: '/tmp',
      env: { SSL_CERT_FILE: '/tmp/ca-dup.pem', NODE_EXTRA_CA_CERTS: '/tmp/ca-dup.pem', NODE_USE_SYSTEM_CA: '1' },
    });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), {
      bundledCount: 1,
      bundledEndsClean: true,
      extraCount: 1,
      extraEndsNewline: true,
      afterSetCount: 1,
      badAsn1: 'ERR_OSSL_PEM_ASN1_LIB',
      noCerts: 'ERR_CRYPTO_OPERATION_FAILED',
      recovered: 1,
      w1: ['--use-system-ca'],
      w2: ['--no-use-system-ca'],
    });

    const missing = await t.exec(['/usr/bin/node', '-e', "require('tls').createSecureContext()"], {
      cwd: '/tmp',
      env: { NODE_EXTRA_CA_CERTS: '/tmp/no-such-ca.pem' },
    });
    assert.equal(missing.code, 0, missing.stderr);
    assert.match(missing.stderr, /Ignoring extra certs from `\/tmp\/no-such-ca\.pem`, load failed: No such file or directory/);

    const conflict = await t.exec(['/usr/bin/node', '--tls-min-v1.3', '--tls-max-v1.2', '-e', ''], { cwd: '/tmp' });
    assert.equal(conflict.code, 9);
    assert.match(conflict.stderr, /either --tls-min-v1\.3 or --tls-max-v1\.2 can be used, not both/);
  });

  it('TLSWrap lifecycle, validation, SNI/ALPN/setKeyCert, backpressure, onread buffer and double-TLS', async () => {
    t.kernel.writeFile('/tmp/box.key', BOX_KEY, 0o600);
    t.kernel.writeFile('/tmp/box.crt', BOX_CERT, 0o644);
    const script = `
      const assert = require('assert');
      const crypto = require('crypto');
      const net = require('net');
      const tls = require('tls');
      const fs = require('fs');
      const key = fs.readFileSync('/tmp/box.key');
      const cert = fs.readFileSync('/tmp/box.crt');

      // 1. SecureContext validation: _external, ciphers, key-cert mismatch, @SECLEVEL, empty default passphrase
      const pctx = tls.createSecureContext().context;
      assert.throws(() => ({ __proto__: pctx })._external, TypeError);
      void pctx._external;
      for (const bad of ['DES-CBC-SHA', 'FOOBARBAZ', 'TLS_not_a_cipher', 'aes256-sha', 'no-such-cipher']) {
        assert.throws(() => tls.createSecureContext({ ciphers: bad }), /no[_ ]cipher[_ ]match/i);
      }
      const otherKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
      assert.throws(() => tls.createSecureContext({ key: otherKey.export({ type: 'pkcs8', format: 'pem' }), cert }), /key values mismatch/);
      const encKey = otherKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'pw' });
      assert.throws(() => tls.createSecureContext({ key: encKey }), /bad[ _]decrypt/i);

      // 2. bufferSize, setMaxSendFragment, onread static buffer + pause/resume, direct new TLSSocket().connect()
      const runAll = async () => {
        // 2a. bufferSize + setMaxSendFragment + direct new TLSSocket().connect()
        const srv1 = tls.createServer({ key, cert }, (s) => {
          assert.strictEqual(s.setMaxSendFragment(511), false);
          assert.strictEqual(s.setMaxSendFragment(16385), false);
          assert.strictEqual(s.setMaxSendFragment(768), true);
          let got = '';
          s.on('data', (d) => (got += d));
          s.on('end', () => s.end('x'.repeat(2000) + ':' + got));
        });
        await new Promise((r) => srv1.listen(0, '127.0.0.1', r));
        const port1 = srv1.address().port;

        const maxChunk = await new Promise((resolve, reject) => {
          const c = tls.connect({ host: '127.0.0.1', port: port1, rejectUnauthorized: false }, () => {
            assert.strictEqual(c.bufferSize, 0);
            for (let i = 1; i <= 5; i++) {
              c.write('a');
              assert.strictEqual(c.bufferSize, i);
            }
            c.end();
          });
          let max = 0; let body = '';
          c.on('data', (d) => { if (d.length > max) max = d.length; body += d; });
          c.on('end', () => resolve({ max, tail: body.slice(-6), len: body.length }));
          c.on('error', reject);
        });
        assert.ok(maxChunk.max <= 768, 'maxChunk ' + maxChunk.max);
        assert.strictEqual(maxChunk.tail, ':aaaaa');
        assert.strictEqual(maxChunk.len, 2006);

        // 2b. Direct new TLSSocket().connect() auto-starts handshake
        const directBody = await new Promise((resolve, reject) => {
          const s = new tls.TLSSocket();
          let body = '';
          s.connect(port1, '127.0.0.1', () => s.end('hi'));
          s.on('data', (d) => (body += d));
          s.on('end', () => resolve(body.slice(-3)));
          s.on('error', reject);
        });
        assert.strictEqual(directBody, ':hi');
        srv1.close();

        // 3. ALPNCallback sync end + setKeyCert + SNI servername on tlsClientError + client reject before Finished
        let sniErrName = null;
        const srv2 = tls.createServer({
          key, cert,
          SNICallback(name, cb) {
            if (name === 'bad.test') return cb(new Error('nope'));
            cb(null, tls.createSecureContext({ key, cert }));
          },
          ALPNCallback({ protocols }) {
            this.end();
            return protocols[0];
          },
        });
        srv2.on('tlsClientError', (_e, sock) => { sniErrName = sock.servername; });
        await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
        const port2 = srv2.address().port;

        // ALPN sync end -> clean EOF, no error
        const alpnRes = await new Promise((resolve, reject) => {
          const c = tls.connect({ host: '127.0.0.1', port: port2, ALPNProtocols: ['p1'], rejectUnauthorized: false });
          let ended = false;
          c.on('end', () => (ended = true));
          c.on('close', (hadErr) => resolve({ proto: c.alpnProtocol, ended, hadErr }));
          c.on('error', reject);
        });
        assert.deepStrictEqual(alpnRes, { proto: 'p1', ended: true, hadErr: false });

        // SNI error pins socket.servername
        await new Promise((resolve) => {
          const c = tls.connect({ host: '127.0.0.1', port: port2, servername: 'bad.test', rejectUnauthorized: false });
          c.on('error', () => {});
          c.on('close', resolve);
        });
        await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(sniErrName, 'bad.test');
        srv2.close();

        // 4. Readable single-read backpressure (destroy-soon pattern) + onread static buffer with pause/resume
        const big = Buffer.alloc(128 * 1024, 'Z');
        const srv3 = tls.createServer({ key, cert }, (s) => { s.end(big); s.destroySoon(); });
        await new Promise((r) => srv3.listen(0, '127.0.0.1', r));
        const port3 = srv3.address().port;

        const readTotal = await new Promise((resolve, reject) => {
          let total = 0;
          const c = tls.connect({ host: '127.0.0.1', port: port3, rejectUnauthorized: false }, () => {
            c.on('readable', () => { const d = c.read(); if (d) total += d.length; });
            c.on('end', () => resolve(total));
          });
          c.on('error', reject);
        });
        assert.strictEqual(readTotal, big.length);

        const staticTotal = await new Promise((resolve, reject) => {
          let total = 0; let paused = false;
          const pool = [Buffer.alloc(64), Buffer.alloc(64)];
          let idx = -1;
          const c = tls.connect({
            host: '127.0.0.1', port: port3, rejectUnauthorized: false,
            onread: {
              buffer: () => pool[(idx = (idx + 1) % pool.length)],
              callback: (n, buf) => {
                assert.strictEqual(buf, pool[idx]);
                total += n;
                if (!paused) { paused = true; setTimeout(() => c.resume(), 20); return false; }
                return true;
              },
            },
          });
          c.on('end', () => resolve(total));
          c.on('error', reject);
        });
        assert.strictEqual(staticTotal, big.length);
        srv3.close();

        // 5. Socket writes queued before TLSSocket takeover + nested double-TLS
        const HEAD = Buffer.alloc(64 * 1024, 0x41);
        const rawSrv = net.createServer((sock) => {
          const chunks = []; let len = 0;
          sock.on('data', (d) => {
            chunks.push(d); len += d.length;
            if (len > HEAD.length) {
              const all = Buffer.concat(chunks);
              assert.strictEqual(all[HEAD.length], 0x16);
              sock.destroy();
              rawSrv.close();
            }
          });
        });
        await new Promise((r) => rawSrv.listen(0, '127.0.0.1', r));
        await new Promise((resolve) => {
          const sock = net.createConnection({ host: '127.0.0.1', port: rawSrv.address().port });
          sock.write(HEAD.subarray(0, HEAD.length / 2));
          sock.write(HEAD.subarray(HEAD.length / 2));
          const ts = tls.connect({ socket: sock, rejectUnauthorized: false });
          ts.on('error', () => {});
          ts.on('close', resolve);
        });

        const innerSrv = tls.createServer({ key, cert });
        const outerSrv = tls.createServer({ key, cert }, (s) => {
          s.once('data', (chunk) => {
            assert.strictEqual(chunk.toString(), 'PRE!');
            innerSrv.emit('connection', s);
          });
        });
        await new Promise((r) => outerSrv.listen(0, '127.0.0.1', r));
        await new Promise((resolve, reject) => {
          innerSrv.once('secureConnection', (s) => { s.end('inner-ok'); });
          const outer = tls.connect({ host: '127.0.0.1', port: outerSrv.address().port, rejectUnauthorized: false }, () => {
            outer.write('PRE!');
            const inner = tls.connect({ socket: outer, rejectUnauthorized: false });
            let msg = '';
            inner.on('data', (d) => (msg += d));
            inner.on('end', () => {
              assert.strictEqual(msg, 'inner-ok');
              outerSrv.close();
              resolve();
            });
            inner.on('error', reject);
          });
          outer.on('error', reject);
        });

        console.log(JSON.stringify({ ok: true }));
      };
      runAll().catch((e) => { console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-compat.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-compat.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('certificate chains, issuerCert, allowPartialTrustChain, CRL bundles, malformed SAN and canonical IPv6', async () => {
    const script = `
      const assert = require('assert');
      const crypto = require('crypto');
      const tls = require('tls');

      // Minimal DER builder for self-contained 3-level ECDSA chain + CRL + malformed SAN.
      const derLen = (n) => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
      const seq = (...xs) => tlv(0x30, Buffer.concat(xs));
      const set = (...xs) => tlv(0x31, Buffer.concat(xs));
      const int = (n) => {
        const b = Buffer.from([n]);
        return tlv(0x02, b[0] & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
      };
      const bitStr = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
      const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
      const utf8 = (s) => tlv(0x0c, Buffer.from(s));
      const utc = (s) => tlv(0x17, Buffer.from(s));
      const cn = (s) => seq(set(seq(oid([0x55, 0x04, 0x03]), utf8(s))));
      const ecdsaSha256 = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
      const toPem = (label, der) =>
        '-----BEGIN ' + label + '-----\\n' +
        der.toString('base64').replace(/.{1,64}/g, '$&\\n') +
        '-----END ' + label + '-----\\n';

      const makeCert = ({ serial, subject, issuer, pubDer, signerKey, isCa, sanExt }) => {
        const exts = [];
        if (isCa) {
          // basicConstraints (2.5.29.19) critical CA:TRUE
          exts.push(seq(oid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), tlv(0x04, seq(Buffer.from([0x01, 0x01, 0xff])))));
        }
        if (sanExt) {
          // subjectAltName (2.5.29.17)
          exts.push(seq(oid([0x55, 0x1d, 0x11]), tlv(0x04, sanExt)));
        }
        const tbs = seq(
          tlv(0xa0, int(2)), // v3
          int(serial),
          ecdsaSha256,
          cn(issuer),
          seq(utc('250101000000Z'), utc('350101000000Z')),
          cn(subject),
          pubDer,
          ...(exts.length ? [tlv(0xa3, seq(...exts))] : []),
        );
        const sig = crypto.sign('sha256', tbs, signerKey);
        return toPem('CERTIFICATE', seq(tbs, ecdsaSha256, bitStr(sig)));
      };

      const makeCrl = (issuer, revokedSerials, signerKey) => {
        const entries = revokedSerials.map((s) => seq(int(s), utc('250601000000Z')));
        const tbs = seq(
          int(1), // v2
          ecdsaSha256,
          cn(issuer),
          utc('250101000000Z'),
          utc('350101000000Z'),
          ...(entries.length ? [seq(...entries)] : []),
        );
        const sig = crypto.sign('sha256', tbs, signerKey);
        return toPem('X509 CRL', seq(tbs, ecdsaSha256, bitStr(sig)));
      };

      const rootKP = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const interKP = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const leafKP = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

      const spkiDer = (k) => k.publicKey.export({ type: 'spki', format: 'der' });
      const privPem = (k) => k.privateKey.export({ type: 'pkcs8', format: 'pem' });

      const rootPem = makeCert({ serial: 1, subject: 'TestRoot', issuer: 'TestRoot', pubDer: spkiDer(rootKP), signerKey: rootKP.privateKey, isCa: true });
      const interPem = makeCert({ serial: 2, subject: 'TestInter', issuer: 'TestRoot', pubDer: spkiDer(interKP), signerKey: rootKP.privateKey, isCa: true });
      const leafPem = makeCert({
        serial: 3, subject: 'leaf.test', issuer: 'TestInter', pubDer: spkiDer(leafKP), signerKey: interKP.privateKey, isCa: false,
        sanExt: seq(tlv(0x82, Buffer.from('leaf.test')), tlv(0x87, Buffer.from([127, 0, 0, 1]))),
      });

      // 1. Malformed SAN (unknown GeneralName tag 0x97): X509Certificate.subjectAltName throws, legacy emits 'DNS:'
      const badSanPem = makeCert({
        serial: 4, subject: 'bad.test', issuer: 'TestRoot', pubDer: spkiDer(leafKP), signerKey: rootKP.privateKey, isCa: false,
        sanExt: seq(tlv(0x97, Buffer.from('weird'))),
      });
      const badX509 = new crypto.X509Certificate(badSanPem);
      assert.throws(() => badX509.subjectAltName, { code: 'ERR_CRYPTO_OPERATION_FAILED' });
      assert.strictEqual(badX509.checkHost('bad.test'), undefined);
      assert.strictEqual(badX509.toLegacyObject().subjectaltname, 'DNS:');

      // 2. CRL bundle validation: corrupted second entry throws ERR_CRYPTO_OPERATION_FAILED
      const crl1 = makeCrl('TestInter', [99], interKP.privateKey);
      const crl2 = makeCrl('TestInter', [3], interKP.privateKey);
      const badLines = crl2.split('\\n');
      badLines[2] = 'AAAA' + badLines[2].slice(4);
      assert.throws(() => tls.createSecureContext({ crl: crl1 + badLines.join('\\n') }), { code: 'ERR_CRYPTO_OPERATION_FAILED' });

      // 2b. Multi-identity key/cert arrays in matching or reversed order do not trigger false key mismatch.
      tls.createServer({ key: [privPem(leafKP), privPem(rootKP)], cert: [rootPem, leafPem] });

      const fp = (pem) => new crypto.X509Certificate(pem).fingerprint256;
      const run = async () => {
        // 3. Duplicate intermediate in peer chain + repeated getPeerCertificate/getPeerX509Certificate + canonical IPv4-mapped IPv6
        const srv = tls.createServer({
          key: privPem(leafKP),
          cert: leafPem + interPem + interPem + rootPem,
        }, (s) => {
          assert.strictEqual(s.getX509Certificate().fingerprint256, fp(leafPem));
          s.end('ok');
        });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const port = srv.address().port;

        // 3a. Normal full verification + duplicate intermediate deduplication + repeated getPeerCertificate/getPeerX509Certificate
        await new Promise((resolve, reject) => {
          const c = tls.connect({ host: '127.0.0.1', port, ca: rootPem, servername: 'leaf.test' }, () => {
            assert.strictEqual(c.authorized, true);
            for (let i = 0; i < 2; i++) {
              const x = c.getPeerX509Certificate();
              assert.strictEqual(x.fingerprint256, fp(leafPem));
              assert.strictEqual(x.issuerCertificate.fingerprint256, fp(interPem));
              assert.strictEqual(x.issuerCertificate.issuerCertificate.fingerprint256, fp(rootPem));
              const d = c.getPeerCertificate(true);
              assert.strictEqual(d.fingerprint256, fp(leafPem));
              assert.strictEqual(d.issuerCertificate.fingerprint256, fp(interPem));
              assert.strictEqual(d.issuerCertificate.issuerCertificate.fingerprint256, fp(rootPem));
            }
          });
          c.resume();
          c.on('end', resolve);
          c.on('error', reject);
        });

        // 3b. Partial trust chain (only intermediate in ca) fails without allowPartialTrustChain, passes with it
        const partialSrv = tls.createServer({ key: privPem(leafKP), cert: leafPem }, (s) => s.end('ok'));
        await new Promise((r) => partialSrv.listen(0, '127.0.0.1', r));
        const pPort = partialSrv.address().port;

        const partialErr = await new Promise((resolve) => {
          const c = tls.connect({ host: '127.0.0.1', port: pPort, ca: interPem, servername: 'leaf.test' }, () => resolve(null));
          c.on('error', (e) => resolve(e.code));
        });
        assert.strictEqual(partialErr, 'UNABLE_TO_GET_ISSUER_CERT');

        await new Promise((resolve, reject) => {
          const c = tls.connect({
            host: '127.0.0.1', port: pPort, ca: interPem, servername: 'leaf.test',
            secureContext: tls.createSecureContext({ ca: interPem, allowPartialTrustChain: true }),
          }, () => {
            assert.strictEqual(c.authorized, true);
          });
          c.resume();
          c.on('end', resolve);
          c.on('error', reject);
        });
        partialSrv.close();

        // 3c. CRL bundle revoking leaf in 2nd CRL entry rejects with CERT_REVOKED
        const crlErr = await new Promise((resolve) => {
          const c = tls.connect({ host: '127.0.0.1', port, ca: rootPem, crl: crl1 + crl2, servername: 'leaf.test' }, () => resolve(null));
          c.on('error', (e) => resolve(e.code));
        });
        assert.strictEqual(crlErr, 'CERT_REVOKED');

        // 3d. Canonical IPv4-mapped IPv6 matching in checkServerIdentity
        const mappedCert = new crypto.X509Certificate(makeCert({
          serial: 5, subject: 'mapped.test', issuer: 'TestRoot', pubDer: spkiDer(leafKP), signerKey: rootKP.privateKey, isCa: false,
          sanExt: seq(tlv(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 192, 168, 1, 1]))),
        })).toLegacyObject();
        assert.strictEqual(tls.checkServerIdentity('0:0:0:0:0:ffff:c0a8:101', mappedCert), undefined);
        assert.strictEqual(tls.checkServerIdentity('::ffff:192.168.1.1', mappedCert), undefined);

        srv.close();
        console.log(JSON.stringify({ ok: true }));
      };
      run().catch((e) => { console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-chain-crl.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-chain-crl.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('session tickets: sessionIdContext gating, flush before close_notify, per-ticket getTLSTicket and no duplicate resumed session events', async () => {
    t.kernel.writeFile('/tmp/box.key', BOX_KEY, 0o600);
    t.kernel.writeFile('/tmp/box.crt', BOX_CERT, 0o644);
    const script = `
      const assert = require('assert');
      const net = require('net');
      const tls = require('tls');
      const fs = require('fs');
      const key = fs.readFileSync('/tmp/box.key');
      const cert = fs.readFileSync('/tmp/box.crt');

      const run = async () => {
        // 1. Server with requestCert and no sessionIdContext refuses resumption (TLS 1.2 & 1.3)
        //    and immediate end() on 'secure' still delivers TLS 1.3 NewSessionTicket before close_notify.
        const sc = tls.createSecureContext({ key, cert });
        const reused = [];
        const listenRaw = (requestCert) => new Promise((resolve) => {
          const srv = net.createServer((sock) => {
            const ts = new tls.TLSSocket(sock, { isServer: true, secureContext: sc, requestCert });
            ts.on('secure', () => { reused.push(ts.isSessionReused()); ts.end(); });
          });
          srv.listen(0, '127.0.0.1', () => resolve(srv));
        });
        const open = await listenRaw(false);
        const verifying = await listenRaw(true);
        const dial = (srv, opts) => new Promise((resolve, reject) => {
          let firstSession, preTicket, firstTicket, reusedTicket, finalSession;
          let sessionCount = 0;
          const c = tls.connect({ host: '127.0.0.1', port: srv.address().port, rejectUnauthorized: false, ...opts }, () => {
            preTicket = c.getSession();
            if (c.isSessionReused()) reusedTicket = c.getTLSTicket();
          });
          c.on('session', (s) => {
            sessionCount++;
            if (!firstSession) {
              firstSession = s;
              firstTicket = c.getTLSTicket();
            }
          });
          c.on('end', () => { finalSession = c.getSession(); });
          c.on('error', reject);
          c.on('close', () => resolve({ firstSession, preTicket, firstTicket, reusedTicket, sessionCount, finalSession }));
          c.resume();
        });

        for (const maxVersion of ['TLSv1.2', 'TLSv1.3']) {
          reused.length = 0;
          const r1 = await dial(open, { maxVersion });
          assert.ok(r1.firstSession, maxVersion + ' firstSession');
          assert.ok(r1.preTicket, maxVersion + ' preTicket');
          if (maxVersion === 'TLSv1.3') {
            assert.notStrictEqual(r1.preTicket.compare(r1.firstSession), 0);
            assert.strictEqual(r1.sessionCount, 2);
          } else {
            assert.strictEqual(r1.preTicket.compare(r1.firstSession), 0);
            assert.strictEqual(r1.sessionCount, 1);
          }
          // Resuming with firstSession must reuse, keep getSession() equal, match firstTicket, and fire 0 'session' events.
          const r2 = await dial(open, { maxVersion, session: r1.firstSession });
          assert.strictEqual(r2.sessionCount, 0, maxVersion + ' resumed session events');
          assert.strictEqual(r2.finalSession.compare(r1.firstSession), 0, maxVersion + ' resumed getSession');
          if (maxVersion === 'TLSv1.3') {
            assert.strictEqual(r2.reusedTicket.compare(r1.firstTicket), 0, 'first ticket matches resumed ticket');
          }
          // Verifying server without sessionIdContext must NOT resume.
          await dial(verifying, { maxVersion, session: r1.firstSession });
          assert.deepStrictEqual(reused, [false, true, false], maxVersion);
        }

        open.close();
        verifying.close();
        console.log(JSON.stringify({ ok: true }));
      };
      run().catch((e) => { console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-tickets.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-tickets.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('prefers ChaCha20-Poly1305 by default on TLS 1.2 and TLS 1.3 while preserving explicit cipher order', async () => {
    t.kernel.writeFile('/tmp/box.key', BOX_KEY, 0o600);
    t.kernel.writeFile('/tmp/box.crt', BOX_CERT, 0o644);
    const script = `
      const assert = require('assert');
      const tls = require('tls');
      const fs = require('fs');
      const key = fs.readFileSync('/tmp/box.key');
      const cert = fs.readFileSync('/tmp/box.crt');

      const negotiate = (serverOpts, clientOpts) => new Promise((resolve, reject) => {
        const srv = tls.createServer({ key, cert, ...serverOpts }, (s) => s.end('ok'));
        srv.listen(0, '127.0.0.1', () => {
          let info = null;
          const c = tls.connect({ host: '127.0.0.1', port: srv.address().port, ca: cert, servername: 'box.test', ...clientOpts }, () => {
            info = { protocol: c.getProtocol(), cipher: c.getCipher().name };
          });
          c.resume();
          c.on('error', (e) => srv.close(() => reject(e)));
          c.on('close', () => srv.close(() => resolve(info)));
        });
      });

      (async () => {
        // 1. Default options on TLS 1.3 -> ChaCha20-Poly1305.
        const def13 = await negotiate({}, {});
        assert.strictEqual(def13.protocol, 'TLSv1.3');
        assert.strictEqual(def13.cipher, 'TLS_CHACHA20_POLY1305_SHA256');

        // 2. Default options on TLS 1.2 -> ChaCha20-Poly1305.
        const def12 = await negotiate({ maxVersion: 'TLSv1.2' }, { maxVersion: 'TLSv1.2' });
        assert.strictEqual(def12.protocol, 'TLSv1.2');
        assert.strictEqual(def12.cipher, 'ECDHE-ECDSA-CHACHA20-POLY1305');

        // 3. Explicit cipher order is preserved on both TLS 1.3 and TLS 1.2.
        const exp13 = await negotiate(
          { ciphers: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256' },
          { ciphers: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256' },
        );
        assert.strictEqual(exp13.protocol, 'TLSv1.3');
        assert.strictEqual(exp13.cipher, 'TLS_AES_256_GCM_SHA384');

        const exp12 = await negotiate(
          { maxVersion: 'TLSv1.2', ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-CHACHA20-POLY1305' },
          { maxVersion: 'TLSv1.2', ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-CHACHA20-POLY1305' },
        );
        assert.strictEqual(exp12.protocol, 'TLSv1.2');
        assert.strictEqual(exp12.cipher, 'ECDHE-ECDSA-AES128-GCM-SHA256');

        console.log(JSON.stringify({ ok: true }));
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-chacha-default.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-chacha-default.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('does not fall back to base server CA when SNI context has no CA of its own', async () => {
    t.kernel.writeFile('/tmp/box.key', BOX_KEY, 0o600);
    t.kernel.writeFile('/tmp/box.crt', BOX_CERT, 0o644);
    const script = `
      const assert = require('assert');
      const crypto = require('crypto');
      const tls = require('tls');
      const fs = require('fs');
      const srvKey = fs.readFileSync('/tmp/box.key');
      const srvCert = fs.readFileSync('/tmp/box.crt');

      const derLen = (n) => {
        if (n < 128) return Buffer.from([n]);
        const b = [];
        for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff);
        return Buffer.from([0x80 | b.length, ...b]);
      };
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
      const seq = (...p) => tlv(0x30, Buffer.concat(p));
      const set = (...p) => tlv(0x31, Buffer.concat(p));
      const int = (n) => tlv(0x02, Buffer.from([n]));
      const oid = (b) => tlv(0x06, Buffer.from(b));
      const bits = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
      const cn = (s) => seq(set(seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(s)))));
      const alg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
      const pem = (label, der) =>
        '-----BEGIN ' + label + '-----\\n' + der.toString('base64').match(/.{1,64}/g).join('\\n') + '\\n-----END ' + label + '-----\\n';
      const kp = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const makeCert = (serial, subject, issuer, pubKey, signKey, isCa) => {
        const spki = pubKey.export({ type: 'spki', format: 'der' });
        const bc = seq(oid([0x55, 0x1d, 0x13]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([isCa ? 0xff : 0x00])))));
        const tbs = seq(
          tlv(0xa0, int(2)), int(serial), alg, cn(issuer),
          seq(tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('350101000000Z'))),
          cn(subject), spki, tlv(0xa3, seq(bc)),
        );
        return pem('CERTIFICATE', seq(tbs, alg, bits(crypto.sign('sha256', tbs, signKey))));
      };

      const caKP = kp();
      const cliKP = kp();
      const caPem = makeCert(1, 'ClientCA-A', 'ClientCA-A', caKP.publicKey, caKP.privateKey, true);
      const cliPem = makeCert(2, 'client.test', 'ClientCA-A', cliKP.publicKey, caKP.privateKey, false);
      const cliKeyPem = cliKP.privateKey.export({ type: 'pkcs8', format: 'pem' });

      const dial = (sniCtx, rejectUnauthorized) => new Promise((resolve) => {
        let serverAuth = null;
        let serverErr = null;
        const srv = tls.createServer({
          key: srvKey, cert: srvCert, ca: caPem,
          requestCert: true, rejectUnauthorized,
          SNICallback: (_name, cb) => cb(null, sniCtx),
        }, (s) => {
          serverAuth = s.authorized;
          s.end('ok');
        });
        srv.on('tlsClientError', (e) => { serverErr = e.code || e.message; });
        srv.listen(0, '127.0.0.1', () => {
          let clientErr = null;
          const c = tls.connect({
            host: '127.0.0.1', port: srv.address().port,
            ca: srvCert, servername: 'box.test',
            key: cliKeyPem, cert: cliPem,
          });
          c.resume();
          c.on('error', (e) => { clientErr = e.code || e.message; });
          c.on('close', () => srv.close(() => resolve({ serverAuth, serverErr, clientErr })));
        });
      });

      (async () => {
        // 1. SNI context has only key/cert (no ca): must NOT inherit base server CA A.
        const noCaReject = await dial(tls.createSecureContext({ key: srvKey, cert: srvCert }), true);
        assert.strictEqual(noCaReject.serverAuth, null, 'must reject client cert when SNI context omits ca: ' + JSON.stringify(noCaReject));
        assert.ok(noCaReject.serverErr || noCaReject.clientErr, 'expected handshake rejection');

        const noCaUnauth = await dial(tls.createSecureContext({ key: srvKey, cert: srvCert }), false);
        assert.strictEqual(noCaUnauth.serverAuth, false, 'client cert must be unauthorized under SNI context default roots');

        // 2. SNI context with its own ca: A accepts the client cert.
        const withCa = await dial(tls.createSecureContext({ key: srvKey, cert: srvCert, ca: caPem }), true);
        assert.strictEqual(withCa.serverAuth, true);
        assert.strictEqual(withCa.clientErr, null);

        console.log(JSON.stringify({ ok: true }));
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-sni-ca.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-sni-ca.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('rejects partial trust chains even when peer sends a forged or untrusted self-signed root', async () => {
    const script = `
      const assert = require('assert');
      const crypto = require('crypto');
      const tls = require('tls');

      const derLen = (n) => {
        if (n < 128) return Buffer.from([n]);
        const b = [];
        for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff);
        return Buffer.from([0x80 | b.length, ...b]);
      };
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
      const seq = (...p) => tlv(0x30, Buffer.concat(p));
      const set = (...p) => tlv(0x31, Buffer.concat(p));
      const int = (n) => tlv(0x02, Buffer.from([n]));
      const oid = (b) => tlv(0x06, Buffer.from(b));
      const bits = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
      const cn = (s) => seq(set(seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(s)))));
      const alg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
      const pem = (der) =>
        '-----BEGIN CERTIFICATE-----\\n' + der.toString('base64').match(/.{1,64}/g).join('\\n') + '\\n-----END CERTIFICATE-----\\n';
      const kp = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const makeCert = (serial, subject, issuer, pubKey, signKey, isCa, sanDns) => {
        const spki = pubKey.export({ type: 'spki', format: 'der' });
        const exts = [seq(oid([0x55, 0x1d, 0x13]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([isCa ? 0xff : 0x00])))))];
        if (sanDns) exts.push(seq(oid([0x55, 0x1d, 0x11]), tlv(0x04, seq(tlv(0x82, Buffer.from(sanDns))))));
        const tbs = seq(
          tlv(0xa0, int(2)), int(serial), alg, cn(issuer),
          seq(tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('350101000000Z'))),
          cn(subject), spki, tlv(0xa3, seq(...exts)),
        );
        return pem(seq(tbs, alg, bits(crypto.sign('sha256', tbs, signKey))));
      };

      const rootKP = kp(), forgedKP = kp(), interKP = kp(), leafKP = kp();
      const rootPem = makeCert(1, 'RootA', 'RootA', rootKP.publicKey, rootKP.privateKey, true);
      const forgedPem = makeCert(9, 'RootA', 'RootA', forgedKP.publicKey, forgedKP.privateKey, true);
      const interPem = makeCert(2, 'InterA', 'RootA', interKP.publicKey, rootKP.privateKey, true);
      const leafPem = makeCert(3, 'leaf.test', 'InterA', leafKP.publicKey, interKP.privateKey, false, 'leaf.test');
      const leafKey = leafKP.privateKey.export({ type: 'pkcs8', format: 'pem' });

      const dial = (srvCert, ca, allowPartialTrustChain) => new Promise((resolve) => {
        const srv = tls.createServer({ key: leafKey, cert: srvCert }, (s) => s.end('ok'));
        srv.listen(0, '127.0.0.1', () => {
          let err = null, authorized = false;
          const c = tls.connect({
            host: '127.0.0.1', port: srv.address().port, servername: 'leaf.test',
            secureContext: tls.createSecureContext({ ca, allowPartialTrustChain }),
          }, () => {
            authorized = c.authorized;
          });
          c.resume();
          c.on('error', (e) => { err = e.code; });
          c.on('close', () => srv.close(() => resolve({ authorized, err })));
        });
      });

      (async () => {
        // 1. Forged self-signed root sent by peer with ca=[inter], allowPartialTrustChain=false -> must reject.
        const r1 = await dial(leafPem + interPem + forgedPem, interPem, false);
        assert.strictEqual(r1.authorized, false);
        assert.strictEqual(r1.err, 'UNABLE_TO_GET_ISSUER_CERT');

        // 2. Real self-signed root sent by peer but NOT in ca=[inter], allowPartialTrustChain=false -> must reject.
        const r2 = await dial(leafPem + interPem + rootPem, interPem, false);
        assert.strictEqual(r2.authorized, false);
        assert.strictEqual(r2.err, 'UNABLE_TO_GET_ISSUER_CERT');

        // 3. Same chain with allowPartialTrustChain=true -> accepted.
        const r3 = await dial(leafPem + interPem + forgedPem, interPem, true);
        assert.strictEqual(r3.authorized, true);
        assert.strictEqual(r3.err, null);

        // 4. Peer sends forged root alongside valid inter, client trusts real root -> accepted via trust store root.
        const r4 = await dial(leafPem + interPem + forgedPem, rootPem, false);
        assert.strictEqual(r4.authorized, true);
        assert.strictEqual(r4.err, null);

        console.log(JSON.stringify({ ok: true }));
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-partial-bypass.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-partial-bypass.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('checks CRL nextUpdate/thisUpdate validity and verifies CRL signatures', async () => {
    const script = `
      const assert = require('assert');
      const crypto = require('crypto');
      const tls = require('tls');

      const derLen = (n) => {
        if (n < 128) return Buffer.from([n]);
        const b = [];
        for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff);
        return Buffer.from([0x80 | b.length, ...b]);
      };
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
      const seq = (...p) => tlv(0x30, Buffer.concat(p));
      const set = (...p) => tlv(0x31, Buffer.concat(p));
      const int = (n) => tlv(0x02, Buffer.from([n]));
      const oid = (b) => tlv(0x06, Buffer.from(b));
      const bits = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
      const cn = (s) => seq(set(seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(s)))));
      const alg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
      const pem = (label, der) =>
        '-----BEGIN ' + label + '-----\\n' + der.toString('base64').match(/.{1,64}/g).join('\\n') + '\\n-----END ' + label + '-----\\n';
      const kp = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const makeCert = (serial, subject, issuer, pubKey, signKey, isCa, sanDns) => {
        const spki = pubKey.export({ type: 'spki', format: 'der' });
        const exts = [seq(oid([0x55, 0x1d, 0x13]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([isCa ? 0xff : 0x00])))))];
        if (sanDns) exts.push(seq(oid([0x55, 0x1d, 0x11]), tlv(0x04, seq(tlv(0x82, Buffer.from(sanDns))))));
        const tbs = seq(
          tlv(0xa0, int(2)), int(serial), alg, cn(issuer),
          seq(tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('350101000000Z'))),
          cn(subject), spki, tlv(0xa3, seq(...exts)),
        );
        return pem('CERTIFICATE', seq(tbs, alg, bits(crypto.sign('sha256', tbs, signKey))));
      };
      const makeCrl = (issuer, signKey, thisUpd, nextUpd, revokedSerials, corruptSig = false) => {
        const parts = [int(1), alg, cn(issuer), tlv(0x17, Buffer.from(thisUpd))];
        if (nextUpd) parts.push(tlv(0x17, Buffer.from(nextUpd)));
        if (revokedSerials.length) parts.push(seq(...revokedSerials.map((s) => seq(int(s), tlv(0x17, Buffer.from('240102000000Z'))))));
        const tbs = seq(...parts);
        const sig = crypto.sign('sha256', tbs, signKey);
        if (corruptSig) sig[sig.length - 1] ^= 0xff;
        return pem('X509 CRL', seq(tbs, alg, bits(sig)));
      };

      const rootKP = kp(), otherKP = kp(), leafKP = kp();
      const rootPem = makeCert(1, 'CrlRoot', 'CrlRoot', rootKP.publicKey, rootKP.privateKey, true);
      const leafPem = makeCert(2, 'leaf.test', 'CrlRoot', leafKP.publicKey, rootKP.privateKey, false, 'leaf.test');
      const leafKey = leafKP.privateKey.export({ type: 'pkcs8', format: 'pem' });

      const srv = tls.createServer({ key: leafKey, cert: leafPem }, (s) => s.end('ok'));
      const dial = (port, crl) => new Promise((resolve) => {
        let err = null, authorized = false;
        const c = tls.connect({ host: '127.0.0.1', port, ca: rootPem, crl, servername: 'leaf.test' }, () => {
          authorized = c.authorized;
        });
        c.resume();
        c.on('error', (e) => { err = e.code; });
        c.on('close', () => resolve({ authorized, err }));
      });

      (async () => {
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const { port } = srv.address();

        // 1. Valid CRL not revoking leaf -> accepted.
        const ok = await dial(port, makeCrl('CrlRoot', rootKP.privateKey, '240101000000Z', '350101000000Z', [99]));
        assert.deepStrictEqual(ok, { authorized: true, err: null });

        // 2. Valid CRL revoking leaf -> CERT_REVOKED.
        const rev = await dial(port, makeCrl('CrlRoot', rootKP.privateKey, '240101000000Z', '350101000000Z', [2]));
        assert.deepStrictEqual(rev, { authorized: false, err: 'CERT_REVOKED' });

        // 3. Expired CRL (nextUpdate in the past) -> CRL_HAS_EXPIRED.
        const exp = await dial(port, makeCrl('CrlRoot', rootKP.privateKey, '200101000000Z', '210101000000Z', [99]));
        assert.deepStrictEqual(exp, { authorized: false, err: 'CRL_HAS_EXPIRED' });

        // 4. Not-yet-valid CRL (thisUpdate in the future) -> CRL_NOT_YET_VALID.
        const fut = await dial(port, makeCrl('CrlRoot', rootKP.privateKey, '340101000000Z', '350101000000Z', [99]));
        assert.deepStrictEqual(fut, { authorized: false, err: 'CRL_NOT_YET_VALID' });

        // 5. CRL signed by wrong key -> CRL_SIGNATURE_FAILURE.
        const wrongKey = await dial(port, makeCrl('CrlRoot', otherKP.privateKey, '240101000000Z', '350101000000Z', [99]));
        assert.deepStrictEqual(wrongKey, { authorized: false, err: 'CRL_SIGNATURE_FAILURE' });

        // 6. CRL with tampered signature -> CRL_SIGNATURE_FAILURE.
        const badSig = await dial(port, makeCrl('CrlRoot', rootKP.privateKey, '240101000000Z', '350101000000Z', [2], true));
        assert.deepStrictEqual(badSig, { authorized: false, err: 'CRL_SIGNATURE_FAILURE' });

        srv.close();
        console.log(JSON.stringify({ ok: true }));
      })().catch((e) => { srv.close(); console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-crl-validate.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-crl-validate.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('reuses original verification result when resuming a session with a different CA', async () => {
    const script = `
      const assert = require('assert');
      const crypto = require('crypto');
      const tls = require('tls');

      const derLen = (n) => {
        if (n < 128) return Buffer.from([n]);
        const b = [];
        for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff);
        return Buffer.from([0x80 | b.length, ...b]);
      };
      const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
      const seq = (...p) => tlv(0x30, Buffer.concat(p));
      const set = (...p) => tlv(0x31, Buffer.concat(p));
      const int = (n) => tlv(0x02, Buffer.from([n]));
      const oid = (b) => tlv(0x06, Buffer.from(b));
      const bits = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
      const cn = (s) => seq(set(seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(s)))));
      const alg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
      const pem = (der) =>
        '-----BEGIN CERTIFICATE-----\\n' + der.toString('base64').match(/.{1,64}/g).join('\\n') + '\\n-----END CERTIFICATE-----\\n';
      const kp = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const makeCert = (serial, subject, issuer, pubKey, signKey, isCa, sanDns) => {
        const spki = pubKey.export({ type: 'spki', format: 'der' });
        const exts = [seq(oid([0x55, 0x1d, 0x13]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([isCa ? 0xff : 0x00])))))];
        if (sanDns) exts.push(seq(oid([0x55, 0x1d, 0x11]), tlv(0x04, seq(tlv(0x82, Buffer.from(sanDns))))));
        const tbs = seq(
          tlv(0xa0, int(2)), int(serial), alg, cn(issuer),
          seq(tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('350101000000Z'))),
          cn(subject), spki, tlv(0xa3, seq(...exts)),
        );
        return pem(seq(tbs, alg, bits(crypto.sign('sha256', tbs, signKey))));
      };

      const rootA = kp(), rootB = kp(), leafKP = kp();
      const rootAPem = makeCert(1, 'RootA', 'RootA', rootA.publicKey, rootA.privateKey, true);
      const rootBPem = makeCert(2, 'RootB', 'RootB', rootB.publicKey, rootB.privateKey, true);
      const leafPem = makeCert(3, 'leaf.test', 'RootA', leafKP.publicKey, rootA.privateKey, false, 'leaf.test');
      const leafKey = leafKP.privateKey.export({ type: 'pkcs8', format: 'pem' });

      const srv = tls.createServer({ key: leafKey, cert: leafPem }, (s) => s.end('ok'));
      const dial = (port, opts) => new Promise((resolve, reject) => {
        let session = null, reused = false, authorized = false;
        const c = tls.connect({ host: '127.0.0.1', port, servername: 'leaf.test', ...opts }, () => {
          reused = c.isSessionReused();
          authorized = c.authorized;
        });
        c.on('session', (s) => { if (!session) session = s; });
        c.resume();
        c.on('error', reject);
        c.on('close', () => resolve({ session: session || c.getSession(), reused, authorized }));
      });

      (async () => {
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const { port } = srv.address();

        for (const maxVersion of ['TLSv1.2', 'TLSv1.3']) {
          const r1 = await dial(port, { ca: rootAPem, maxVersion });
          assert.strictEqual(r1.authorized, true, maxVersion + ' initial');
          assert.ok(r1.session, maxVersion + ' session');

          // Resuming with a different CA (rootB) must preserve the session's original verification result.
          const r2 = await dial(port, { ca: rootBPem, maxVersion, session: r1.session });
          assert.strictEqual(r2.reused, true, maxVersion + ' reused');
          assert.strictEqual(r2.authorized, true, maxVersion + ' authorized on resume');
        }

        srv.close();
        console.log(JSON.stringify({ ok: true }));
      })().catch((e) => { srv.close(); console.error(e); process.exit(1); });
    `;
    t.kernel.writeFile('/tmp/tls-resume-ca.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/tls-resume-ca.js'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  });

  it('a key-rollover certificate (self-issued, not self-signed) leads on to the root, and is no root itself', async () => {
    const out = await pkiCases(t, `
      const root = kp(), next = kp();
      const rootPem = makeCert(1, 'RollRoot', 'RollRoot', root.publicKey, root.privateKey, true, null, root.publicKey);
      const rollPem = makeCert(2, 'RollRoot', 'RollRoot', next.publicKey, root.privateKey, true, null, root.publicKey);
      const leafPem = makeCert(3, 'leaf.test', 'RollRoot', leafKP.publicKey, next.privateKey, false, 'leaf.test', next.publicKey);
      return {
        trustRoot: (await dial(leafPem + rollPem, { ca: rootPem })).result,
        trustRollover: (await dial(leafPem, { ca: rollPem })).result,
      };
    `);
    // As OpenSSL: the chain goes on past the rollover certificate, which as the only anchor is a partial chain.
    assert.deepEqual(out, { trustRoot: 'OK', trustRollover: 'UNABLE_TO_GET_ISSUER_CERT' });
  });
});

/** In-box helpers for the chain and CRL cases: DER certificates and CRLs signed with P-256, and one TLS dial. */
const PKI = `
  const crypto = require('crypto');
  const tls = require('tls');
  const derLen = (n) => {
    if (n < 128) return Buffer.from([n]);
    const b = [];
    for (let v = n; v > 0; v >>= 8) b.unshift(v & 0xff);
    return Buffer.from([0x80 | b.length, ...b]);
  };
  const tlv = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
  const seq = (...p) => tlv(0x30, Buffer.concat(p));
  const set = (...p) => tlv(0x31, Buffer.concat(p));
  const int = (n) => tlv(0x02, Buffer.from([n]));
  const oid = (b) => tlv(0x06, Buffer.from(b));
  const bits = (b) => tlv(0x03, Buffer.concat([Buffer.from([0]), b]));
  const cn = (s) => seq(set(seq(oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from(s)))));
  const alg = seq(oid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const utc = (ms) => tlv(0x17, Buffer.from(new Date(ms).toISOString().replace(/^\\d\\d|[-:T]|\\.\\d+/g, '')));
  const pem = (label, der) =>
    '-----BEGIN ' + label + '-----\\n' + der.toString('base64').match(/.{1,64}/g).join('\\n') + '\\n-----END ' + label + '-----\\n';
  const kp = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const keyId = (pub) => crypto.createHash('sha1').update(pub.export({ type: 'spki', format: 'der' })).digest();
  // issuerPub: the signer's public key, named in the authority key identifier (as CAs do).
  const makeCert = (serial, subject, issuer, pubKey, signKey, isCa, sanDns, issuerPub) => {
    const exts = [seq(oid([0x55, 0x1d, 0x13]), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(tlv(0x01, Buffer.from([isCa ? 0xff : 0x00]))))),
      seq(oid([0x55, 0x1d, 0x0e]), tlv(0x04, tlv(0x04, keyId(pubKey)))),
      seq(oid([0x55, 0x1d, 0x23]), tlv(0x04, seq(tlv(0x80, keyId(issuerPub)))))];
    if (sanDns) exts.push(seq(oid([0x55, 0x1d, 0x11]), tlv(0x04, seq(tlv(0x82, Buffer.from(sanDns))))));
    const tbs = seq(tlv(0xa0, int(2)), int(serial), alg, cn(issuer), seq(utc(Date.now() - 864e5), utc(Date.now() + 864e7)), // wall clock: certificates valid around the time the box checks them
      cn(subject), pubKey.export({ type: 'spki', format: 'der' }), tlv(0xa3, seq(...exts)));
    return pem('CERTIFICATE', seq(tbs, alg, bits(crypto.sign('sha256', tbs, signKey))));
  };
  const makeCrl = (issuer, signKey, thisUpd, nextUpd, revoked) => {
    const parts = [int(1), alg, cn(issuer), utc(thisUpd), utc(nextUpd)];
    if (revoked.length) parts.push(seq(...revoked.map((n) => seq(int(n), utc(Date.now() - 864e5))))); // wall clock: revocation dates before now
    const tbs = seq(...parts);
    return pem('X509 CRL', seq(tbs, alg, bits(crypto.sign('sha256', tbs, signKey))));
  };
  const leafKP = kp();
  const leafKey = leafKP.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dial = (cert, opts) => new Promise((resolve) => {
    const srv = tls.createServer({ key: leafKey, cert }, (s) => s.end('ok'));
    srv.listen(0, '127.0.0.1', () => {
      let session = null;
      const c = tls.connect({ host: '127.0.0.1', port: srv.address().port, servername: 'leaf.test', ...opts });
      c.on('session', (s) => { session ??= s; });
      c.on('secureConnect', () => { c.result = c.authorized ? 'OK' : c.authorizationError.code; });
      c.on('error', (e) => { c.result = e.code; });
      c.resume();
      c.on('close', () => { srv.close(); resolve({ result: c.result + (c.isSessionReused() ? ' (resumed)' : ''), session }); });
    });
  });
`;

async function pkiCases(t: TestKernel, body: string): Promise<unknown> {
  t.kernel.writeFile('/tmp/pki-case.js', `${PKI}\n(async () => { console.log(JSON.stringify(await (async () => { ${body} })())); })();`, 0o644);
  const r = await t.exec(['/usr/bin/node', '/tmp/pki-case.js'], { cwd: '/tmp' });
  assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
  return JSON.parse(String(r.stdout));
}
