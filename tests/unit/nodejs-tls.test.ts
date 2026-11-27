// The Node.js runtime's crypto and TLS pieces that run without a box: DER
// and PEM framing, key formats against this machine's Node, certificate
// fields, the server's ClientHello reader, and (when demo/apps has it) the
// native library's Mbed TLS with a TLS handshake between two connections in memory.

import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Runtime } from '../../src/nodejs/runtime.ts';
import * as D from '../../src/nodejs/bindings/der.ts';
import { KEY_ENCODING, KEY_FORMAT, jwk, parseKey, pkcs1, pkcs8, spki } from '../../src/nodejs/bindings/keys.ts';
import { PSA, SSL, mbedtls } from '../../src/nodejs/bindings/mbedtls.ts';
import type { Lib } from '../../src/nodejs/bindings/native.ts';
import { parseClientHello } from '../../src/nodejs/bindings/tls.ts';
import { Certificate } from '../../src/nodejs/bindings/x509.ts';
import { loadLib } from '../../src/nodejs/lib.ts';
import { NATIVE_LIB, nativeEntry } from '../../tools/nodejs/build.mjs';
import { BOX_CERT as CERT, BOX_KEY as KEY } from '../integration/tls-fixture.ts';

/** What the bindings take from a node process: random numbers, the clock. */
const rt = {
  host: { getRandomValues: <T extends ArrayBufferView>(a: T) => crypto.getRandomValues(a as never) as T, now: () => performance.now() },
  sys: { realtime: { now: () => Date.now() } }, // wall clock: the box's realtime clock
} as unknown as Runtime;

const pemOf = (s: string): Uint8Array => D.pemBlocks(s)[0].der;

describe('Node.js runtime: DER and PEM', () => {
  it('writes and reads integers, OIDs and nested structures', () => {
    const der = D.seq(D.int(Uint8Array.of(0x80, 1)), D.int(0), D.int(65537), D.oid('1.2.840.113549.1.1.1'), D.octets(new Uint8Array(200)), D.explicit(1, D.derNull()));
    const [a, b, c, o, s, x] = D.items(D.parse(der, D.TAG.SEQUENCE));
    assert.deepEqual([...a.body], [0, 0x80, 1]);
    assert.deepEqual([...D.uint(a)], [0x80, 1]);
    assert.equal(D.small(b), 0);
    assert.equal(D.small(c), 65537);
    assert.equal(D.oidString(o), '1.2.840.113549.1.1.1');
    assert.equal(s.body.length, 200);
    assert.equal(x.tag, 0xa1);
    assert.throws(() => D.parse(der.subarray(0, der.length - 1)), D.DerError);
  });

  it('reads PEM blocks with RFC 1421 headers and writes 64-column PEM', () => {
    const body = new Uint8Array(100).map((_, i) => i);
    const text = D.pem('RSA PRIVATE KEY', body, { 'Proc-Type': '4,ENCRYPTED', 'DEK-Info': 'AES-128-CBC,00' }) + D.pem('CERTIFICATE', body.subarray(0, 3));
    const blocks = D.pemBlocks(text);
    assert.deepEqual(blocks.map((b) => b.label), ['RSA PRIVATE KEY', 'CERTIFICATE']);
    assert.deepEqual(blocks[0].headers, { 'Proc-Type': '4,ENCRYPTED', 'DEK-Info': 'AES-128-CBC,00' });
    assert.deepEqual([...blocks[0].der], [...body]);
    assert.ok(text.split('\n').every((l) => l.length <= 64));
  });
});

describe('Node.js runtime: key formats as native Node writes them', () => {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });
  const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  const ed = crypto.generateKeyPairSync('ed25519');

  it('RSA: PKCS#1, PKCS#8, SPKI and JWK', () => {
    const k = parseKey(rt, Buffer.from(rsa.privateKey.export({ type: 'pkcs1', format: 'pem' })), KEY_FORMAT.PEM, null, null, null, false);
    assert.equal(k.kind, 'rsa');
    assert.deepEqual(Buffer.from(pkcs8(k, rt)), rsa.privateKey.export({ type: 'pkcs8', format: 'der' }));
    assert.deepEqual(Buffer.from(spki(k, rt)), rsa.publicKey.export({ type: 'spki', format: 'der' }));
    assert.deepEqual(jwk(k, rt, {}), rsa.privateKey.export({ format: 'jwk' }));
    const pub = parseKey(rt, rsa.publicKey.export({ type: 'pkcs1', format: 'der' }), KEY_FORMAT.DER, KEY_ENCODING.PKCS1, null, null, true);
    assert.deepEqual(Buffer.from(pkcs1(pub)), rsa.publicKey.export({ type: 'pkcs1', format: 'der' }));
  });

  it('EC: SEC1 with its public point, PKCS#8 and JWK; Ed25519', () => {
    const k = parseKey(rt, Buffer.from(ec.privateKey.export({ type: 'sec1', format: 'pem' })), KEY_FORMAT.PEM, null, null, null, false);
    assert.equal(k.curve!.name, 'secp384r1');
    assert.deepEqual(Buffer.from(pkcs8(k, rt)), ec.privateKey.export({ type: 'pkcs8', format: 'der' }));
    assert.deepEqual(jwk(k.publicKey(rt), rt, {}), ec.publicKey.export({ format: 'jwk' }));
    const fromJwk = parseKey(rt, ec.privateKey.export({ format: 'jwk' }) as never, KEY_FORMAT.JWK, null, null, null, false);
    assert.ok(fromJwk.equals(k, rt));
    const e = parseKey(rt, Buffer.from(ed.privateKey.export({ type: 'pkcs8', format: 'pem' })), KEY_FORMAT.PEM, null, null, null, false);
    assert.deepEqual(Buffer.from(spki(e, rt)), ed.publicKey.export({ type: 'spki', format: 'der' }));
  });

  it('a certificate gives its public key; unknown input is ERR_OSSL_UNSUPPORTED', () => {
    assert.throws(() => parseKey(rt, Buffer.from('not a key'), KEY_FORMAT.DER, null, null, null, null), { code: 'ERR_OSSL_UNSUPPORTED' });
  });
});

describe('Node.js runtime: certificates', () => {
  it('reads names, validity, extensions and the key of a certificate as OpenSSL does', () => {
    const c = new Certificate(pemOf(CERT));
    const native = new crypto.X509Certificate(CERT);
    assert.equal(c.notBefore.getTime(), native.validFromDate.getTime());
    assert.equal(Buffer.from(c.serial).toString('hex').toUpperCase(), native.serialNumber);
    assert.deepEqual(c.altNames(), [['DNS', 'box.test']]);
    assert.deepEqual([c.selfIssued, c.isCA(), c.publicKey().kind], [true, true, 'ec']);
    assert.deepEqual(Buffer.from(c.spki), native.publicKey.export({ type: 'spki', format: 'der' }));
  });
});

/** A ClientHello as a TLS client sends it, in `records` records. */
function clientHello(name: string, alpn: string[], records = 1): Uint8Array {
  const ext = (type: number, data: Uint8Array): Uint8Array => Uint8Array.from([type >> 8, type & 0xff, data.length >> 8, data.length & 0xff, ...data]);
  const host = new TextEncoder().encode(name);
  const sni = ext(0, Uint8Array.from([0, host.length + 3, 0, 0, host.length, ...host]));
  const list = alpn.flatMap((p) => [p.length, ...new TextEncoder().encode(p)]);
  const exts = [...sni, ...ext(16, Uint8Array.from([0, list.length, ...list])), ...ext(5, Uint8Array.of(1, 0, 0, 0, 0))];
  const body = [3, 3, ...new Array(32).fill(7), 4, 1, 2, 3, 4, 0, 2, 0x13, 0x01, 1, 0, exts.length >> 8, exts.length & 0xff, ...exts];
  const hs = [1, 0, body.length >> 8, body.length & 0xff, ...body];
  const out: number[] = [];
  const size = Math.ceil(hs.length / records);
  for (let at = 0; at < hs.length; at += size) {
    const part = hs.slice(at, at + size);
    out.push(22, 3, 1, part.length >> 8, part.length & 0xff, ...part);
  }
  return Uint8Array.from(out);
}

describe('Node.js runtime: the server reads the ClientHello', () => {
  it('finds the name, the protocols, the session id and the OCSP request, across records', () => {
    for (const records of [1, 2]) {
      const hello = parseClientHello(clientHello('box.test', ['h2', 'http/1.1'], records));
      assert.ok(hello && hello !== 'more');
      assert.equal(hello.servername, 'box.test');
      assert.deepEqual([...hello.alpn!], [2, 104, 50, 8, ...new TextEncoder().encode('http/1.1')]);
      assert.deepEqual([...hello.sessionId], [1, 2, 3, 4]);
      assert.equal(hello.ocsp, true);
    }
    const whole = clientHello('a.test', []);
    assert.equal(parseClientHello(whole.subarray(0, 20)), 'more');
    assert.equal(parseClientHello(new TextEncoder().encode('GET / HTTP/1.1\r\n')), null);
  });
});

describe('Node.js runtime: Mbed TLS in the native library', { skip: !existsSync(NATIVE_LIB) && 'needs demo/apps/node-native.wasmlib (tools/toolchain/build-node-native.sh)' }, () => {
  /** Moves what one connection produced to the other. */
  const pump = (lib: Lib, from: number, to: number): void => {
    const n = lib.x.nt_conn_out(from);
    if (!n) return;
    const data = lib.take(lib.x.nt_conn_out_data(from), n);
    lib.x.nt_conn_out_clear(from);
    const p = lib.put(data);
    lib.x.nt_conn_feed(to, p, n);
    lib.free(p);
  };

  it('signs with PSA and completes TLS 1.3 and 1.2 handshakes between two connections in memory', () => {
    loadLib(nativeEntry(readFileSync(NATIVE_LIB)));
    const lib = mbedtls(rt);
    const alg = PSA.ALG_ECDSA | 0x09;
    const id = lib.x.nt_key_generate(PSA.ECC_KEY_PAIR | PSA.ECC_FAMILY_SECP_R1, 256, alg, PSA.USAGE_SIGN_HASH, 0, 0);
    assert.ok(id > 0);
    const hash = crypto.createHash('sha256').update('m').digest();
    const sig = lib.run([hash], 64, ([h], out) => lib.x.nt_sign_hash(id, alg, h, 32, out, 64));
    assert.ok(sig instanceof Uint8Array && sig.length === 64);
    lib.x.nt_key_destroy(id);

    const crt = lib.x.nt_crt_new();
    const der = pemOf(CERT);
    const [cp, kp, host] = [lib.put(der), lib.put(pemOf(KEY)), lib.put('box.test')];
    assert.equal(lib.x.nt_crt_add(crt, cp, der.length), 0);
    const key = lib.x.nt_pk_new(kp, pemOf(KEY).length);
    assert.ok(key);
    for (const version of [0x304, 0x303]) {
      const client = lib.x.nt_conn_new(0, SSL.VERIFY_OPTIONAL, 0x303, version, crt, 0, 0, 0, 0, host, 0, 0, 0, 0);
      const server = lib.x.nt_conn_new(1, SSL.VERIFY_NONE, 0x303, 0x304, 0, crt, key, 0, 0, 0, 0, 0, 0, 0);
      let c = 1;
      let s = 1;
      for (let i = 0; i < 10 && (c || s); i++) {
        c = lib.x.nt_conn_handshake(client);
        pump(lib, client, server);
        s = lib.x.nt_conn_handshake(server);
        pump(lib, server, client);
      }
      assert.deepEqual([c, s, lib.cstr(lib.x.nt_conn_version(client)), lib.x.nt_conn_verify(client)], [0, 0, version === 0x304 ? 'TLSv1.3' : 'TLSv1.2', 0]);
      const msg = lib.put('over tls');
      assert.equal(lib.x.nt_conn_write(client, msg, 8), 8);
      pump(lib, client, server);
      const buf = lib.alloc(64);
      assert.equal(lib.x.nt_conn_read(server, buf, 64), 8);
      assert.equal(Buffer.from(lib.take(buf, 8)).toString(), 'over tls');
      lib.free(msg, buf);
      lib.x.nt_conn_free(client);
      lib.x.nt_conn_free(server);
    }
    lib.free(cp, kp, host);
    lib.x.nt_pk_free(key);
    lib.x.nt_crt_free(crt);
  });
});
