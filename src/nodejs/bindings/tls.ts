// TLS: crypto's SecureContext and root certificates, and the tls_wrap
// binding's TLSWrap (node's crypto_context.cc, crypto_tls.cc), over Mbed TLS
// connections whose records pass through memory (mbedtls.ts).
//
// A TLSWrap takes over the stream under it (a TCP or pipe handle): what the
// socket reads goes into Mbed TLS, what Mbed TLS produces is written to the
// socket, and the plaintext goes up to the TLSSocket as the stream's own
// reads, through the same streamBaseState as any stream. A server first reads
// the ClientHello itself, so that Node's callbacks (SNICallback, ALPNCallback,
// session callbacks) can pick the context before Mbed TLS sees it. As in
// Node, the peer's certificate is checked during the handshake but judged
// afterwards (verifyError(), checkServerIdentity in lib/).
//
// Sessions resume as in Node: a client's 'session' events and getSession()
// give sessions that setSession() (https.Agent's cache) offers again; a
// server issues session tickets under its context's ticket keys and resumes
// them, and with newSession/resumeSession listeners keeps TLS 1.2 sessions
// by ID in the application's store. A session is Mbed TLS's saved session
// in an envelope (sessionEnvelope) that also keeps what the peer's
// certificate chain was and how its verification went: a resumed handshake
// has no certificate to check, and Mbed TLS keeps neither for TLS 1.3.
//
// Root certificates are the box's: /etc/ssl/certs/ca-certificates.crt (or
// SSL_CERT_FILE), the bundle curl, git and Python use there, plus
// NODE_EXTRA_CA_CERTS.

import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { UV_EOF } from '../uv.ts';
import { decodeBytes, encodeString } from './buffer.ts';
import { concat } from './core.ts';
import * as D from './der.ts';
import { type AsymKey, pkcs8 } from './keys.ts';
import { SSL, mbedtls, strerror } from './mbedtls.ts';
import type { Lib } from './native.ts';
import { type StreamContext, WriteWrap, complete } from './stream.ts';
import { Certificate, legacyObject, same } from './x509.ts';

const TLS1_2 = 0x0303;
/** tls.c's nt_conn_new flags: a server's TLS 1.2 session cache is the runtime's. */
const CONN_SESSION_CACHE = 1;
const TLS1_3 = 0x0304;
const READ_SIZE = 16384;
const ECANCELED = -125;
/** streamBaseState fields (stream.ts). */
const kReadBytesOrError = 0;
const kArrayBufferOffset = 1;
const kBytesWritten = 2;
const kLastWriteWasAsync = 3;
const kLastWriteErr = 4;

/** TLS 1.2 suites by OpenSSL's name, and TLS 1.3's by their standard name: what Mbed TLS 4 supports. */
const SUITES: [string, string, number][] = [
  ['TLS_AES_256_GCM_SHA384', 'TLS_AES_256_GCM_SHA384', 0x1302],
  ['TLS_CHACHA20_POLY1305_SHA256', 'TLS_CHACHA20_POLY1305_SHA256', 0x1303],
  ['TLS_AES_128_GCM_SHA256', 'TLS_AES_128_GCM_SHA256', 0x1301],
  ['TLS_AES_128_CCM_SHA256', 'TLS_AES_128_CCM_SHA256', 0x1304],
  ['TLS_AES_128_CCM_8_SHA256', 'TLS_AES_128_CCM_8_SHA256', 0x1305],
  ['ECDHE-RSA-AES128-GCM-SHA256', 'TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256', 0xc02f],
  ['ECDHE-ECDSA-AES128-GCM-SHA256', 'TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256', 0xc02b],
  ['ECDHE-RSA-AES256-GCM-SHA384', 'TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384', 0xc030],
  ['ECDHE-ECDSA-AES256-GCM-SHA384', 'TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384', 0xc02c],
  ['ECDHE-RSA-CHACHA20-POLY1305', 'TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256', 0xcca8],
  ['ECDHE-ECDSA-CHACHA20-POLY1305', 'TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256', 0xcca9],
  ['ECDHE-RSA-AES128-SHA256', 'TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA256', 0xc027],
  ['ECDHE-ECDSA-AES128-SHA256', 'TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA256', 0xc023],
  ['ECDHE-RSA-AES256-SHA384', 'TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA384', 0xc028],
  ['ECDHE-ECDSA-AES256-SHA384', 'TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA384', 0xc024],
  ['ECDHE-RSA-AES128-SHA', 'TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA', 0xc013],
  ['ECDHE-ECDSA-AES128-SHA', 'TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA', 0xc009],
  ['ECDHE-RSA-AES256-SHA', 'TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA', 0xc014],
  ['ECDHE-ECDSA-AES256-SHA', 'TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA', 0xc00a],
  ['ECDHE-ECDSA-AES128-CCM', 'TLS_ECDHE_ECDSA_WITH_AES_128_CCM', 0xc0ac],
  ['ECDHE-ECDSA-AES256-CCM', 'TLS_ECDHE_ECDSA_WITH_AES_256_CCM', 0xc0ad],
];

/** ChaCha20-Poly1305 suites (TLS 1.3 and 1.2). */
const CHACHA = new Set([0x1303, 0xcca8, 0xcca9]);

const GROUPS: Record<string, number> = {
  'p-256': 0x17, prime256v1: 0x17, secp256r1: 0x17, 'p-384': 0x18, secp384r1: 0x18, 'p-521': 0x19, secp521r1: 0x19,
  secp256k1: 0x16, x25519: 0x1d, x448: 0x1e, ffdhe2048: 0x100, ffdhe3072: 0x101, ffdhe4096: 0x102,
};

const err = (ctor: ErrorConstructor, message: string, code: string): Error => Object.assign(new ctor(message), { code });

// --- certificates --------------------------------------------------------------------------

/** The certificates of PEM text (or one DER certificate). */
function certificates(data: unknown): Uint8Array[] {
  const b = typeof data === 'string' ? encodeString(data, 1) : new Uint8Array((data as Uint8Array).buffer, (data as Uint8Array).byteOffset, (data as Uint8Array).byteLength);
  if (!D.isPem(b)) return [b.slice()];
  return D.pemBlocks(decodeBytes(b, 4))
    .filter((p) => p.label === 'CERTIFICATE' || p.label === 'TRUSTED CERTIFICATE' || p.label === 'X509 CERTIFICATE')
    .map((p) => p.der);
}

/** A certificate list in the library; certificates it cannot read are left out, as OpenSSL skips them in a bundle. */
function crtList(lib: Lib, ders: Uint8Array[]): number {
  const c = lib.x.nt_crt_new();
  for (const der of ders) {
    const p = lib.put(der);
    lib.x.nt_crt_add(c, p, der.length);
    lib.free(p);
  }
  return c;
}

/** Trust anchors: DER certificates, their library form (built on first use) and parsed ones (on demand). */
class Anchors {
  readonly ders: Uint8Array[];
  private crt = 0;
  private parsed: Certificate[] | null = null;
  constructor(ders: Uint8Array[]) {
    this.ders = ders;
  }
  ptr(lib: Lib): number {
    this.crt ||= crtList(lib, this.ders);
    return this.crt;
  }
  /** The anchor that issued `c`, if any. */
  issuerOf(c: Certificate): Certificate | undefined {
    this.parsed ??= this.ders.flatMap((d) => {
      try {
        return [new Certificate(d)];
      } catch {
        return [];
      }
    });
    return this.parsed.find((a) => same(a.subjectRaw, c.issuerRaw));
  }
  free(lib: Lib): void {
    if (this.crt) lib.x.nt_crt_free(this.crt);
    this.crt = 0;
  }
}

interface Roots {
  bundled: string[] | null;
  extra: string[] | null;
  store: Anchors | null;
  user: string[] | null;
}
const roots: Roots = { bundled: null, extra: null, store: null, user: null };

function readPemFile(rt: Runtime, file: string): string[] {
  const text = rt.require('fs').readFileSync(file, 'latin1') as string;
  return certificates(text).map((der) => D.pem('CERTIFICATE', der));
}

function bundled(rt: Runtime): string[] {
  if (!roots.bundled) {
    const file = (rt.process.env?.SSL_CERT_FILE as string | undefined) || '/etc/ssl/certs/ca-certificates.crt';
    try {
      roots.bundled = readPemFile(rt, file);
    } catch {
      roots.bundled = [];
    }
  }
  return roots.bundled;
}

function extra(rt: Runtime): string[] {
  if (!roots.extra) {
    roots.extra = [];
    const file = rt.process.env?.NODE_EXTRA_CA_CERTS as string | undefined;
    if (file) {
      try {
        roots.extra = readPemFile(rt, file);
      } catch (e) {
        rt.process.emitWarning?.(`Ignoring extra certs from \`${file}\`, load failed: ${(e as Error).message}\n`);
      }
    }
  }
  return roots.extra;
}

function rootStore(rt: Runtime): Anchors {
  roots.store ??= new Anchors((roots.user ?? [...bundled(rt), ...extra(rt)]).flatMap(certificates));
  return roots.store;
}

// --- SecureContext --------------------------------------------------------------------------

/** What a SecureContext holds (node_crypto's SecureContext over an SSL_CTX). */
class Context {
  min = TLS1_2;
  max = TLS1_3;
  anchors: Anchors | null = null;
  ownAnchors: Uint8Array[] = [];
  useRoots = false;
  chain: Uint8Array[] = [];
  key: AsymKey | null = null;
  suites: number[] | null = null;
  suites13: number[] | null = null;
  groups: number[] | null = null;
  ticketKeys: Uint8Array;
  /** Seconds a session stays resumable (setSessionTimeout; OpenSSL's default). */
  sessionTimeout = 300;
  /** SSL_OP_NO_TICKET: no session tickets. */
  noTickets = false;
  /** Library objects, built for the first connection (in `lib`, once there is one). */
  private lib: Lib | null = null;
  private chainPtr = 0;
  private keyPtr = 0;
  private ticketPtr = 0;
  private users = 0;
  private closed = false;
  private readonly rt: Runtime;

  constructor(rt: Runtime) {
    this.rt = rt;
    this.ticketKeys = rt.host.getRandomValues(new Uint8Array(48));
  }

  trust(lib: Lib): number {
    this.lib = lib;
    if (this.ownAnchors.length) {
      this.anchors ??= new Anchors(this.ownAnchors);
      return this.anchors.ptr(lib);
    }
    return this.useRoots ? rootStore(this.rt).ptr(lib) : 0;
  }

  issuerOf(c: Certificate): Certificate | undefined {
    if (this.ownAnchors.length) return (this.anchors ??= new Anchors(this.ownAnchors)).issuerOf(c);
    return this.useRoots ? rootStore(this.rt).issuerOf(c) : undefined;
  }

  identity(lib: Lib): [number, number] {
    if (!this.chain.length || !this.key) return [0, 0];
    this.lib = lib;
    if (!this.chainPtr) {
      this.chainPtr = crtList(lib, this.chain);
      const der = pkcs8(this.key, this.rt);
      const p = lib.put(der);
      this.keyPtr = lib.x.nt_pk_new(p, der.length);
      lib.free(p);
      if (!this.keyPtr) throw tlsError(lib, lib.x.nt_status(), 0);
    }
    return [this.chainPtr, this.keyPtr];
  }

  /** A server's session ticket module, under the ticket keys; 0 without tickets. */
  tickets(lib: Lib): number {
    if (this.noTickets) return 0;
    this.lib = lib;
    if (!this.ticketPtr) {
      this.ticketPtr = lib.x.nt_ticket_new();
      if (!this.ticketPtr) throw tlsError(lib, lib.x.nt_status(), 0);
      this.rekey();
    }
    return this.ticketPtr;
  }

  /** Gives the ticket module the current keys and lifetime. */
  rekey(): void {
    const lib = this.lib;
    if (!lib || !this.ticketPtr) return;
    const p = lib.put(this.ticketKeys);
    const r = lib.x.nt_ticket_keys(this.ticketPtr, p, Math.min(this.sessionTimeout, 7 * 86400) >>> 0);
    lib.free(p);
    if (r < 0) throw tlsError(lib, r, 0);
  }

  acquire(): void {
    this.users++;
  }

  release(): void {
    this.users--;
    if (this.closed && this.users === 0) this.free();
  }

  /** Frees the library objects once no connection uses them (secureContext.close(), or garbage collection). */
  close(): void {
    this.closed = true;
    if (this.users === 0) this.free();
  }

  private free(): void {
    const lib = this.lib;
    if (!lib) return;
    this.anchors?.free(lib);
    this.anchors = null;
    if (this.chainPtr) lib.x.nt_crt_free(this.chainPtr);
    if (this.keyPtr) lib.x.nt_pk_free(this.keyPtr);
    if (this.ticketPtr) lib.x.nt_ticket_free(this.ticketPtr);
    this.chainPtr = this.keyPtr = this.ticketPtr = 0;
  }
}

const contexts = new WeakMap<object, Context>();

function contextOf(x: unknown): Context {
  const c = x && typeof x === 'object' ? (contexts.get(x) ?? contexts.get((x as AnyObject).context)) : undefined;
  if (!c) throw err(TypeError, 'Illegal invocation', 'ERR_INVALID_THIS');
  return c;
}

/**
 * The suites a cipher list names, or null for Mbed TLS's defaults: lists with
 * OpenSSL's keywords (HIGH, !aNULL, ...) and lists of suites Mbed TLS 4 does
 * not have (static RSA, DHE, 3DES) get the defaults; a list of names that are
 * no suites at all is an error, as in OpenSSL.
 */
function parseCiphers(list: string, tls13: boolean): number[] | null {
  const items = list.split(/[:, ]+/).filter(Boolean);
  if (items.some((i) => /[@=+!]|^-|^[A-Z0-9]+$|^[ak][A-Z]/.test(i))) return null;
  if (items.some((i) => !/^[A-Za-z0-9]+(-[A-Za-z0-9]+)+$|^TLS_\w+$/.test(i))) throw err(Error, 'No cipher match', 'ERR_SSL_NO_CIPHER_MATCH');
  const ids = items.map((i) => SUITES.find(([name, std]) => name === i || std === i)?.[2]).filter((id): id is number => id !== undefined && (id < 0x1400) === tls13);
  return ids.length ? ids : null;
}

export interface TlsHelpers {
  keyArg(data: unknown, passphrase: unknown): AsymKey;
  toBuffer(b: Uint8Array): Uint8Array;
}

/** The crypto binding's part for TLS: SecureContext and the root certificates. */
export function createTlsCrypto(rt: Runtime, h: TlsHelpers): Binding {
  const finalize = new FinalizationRegistry<Context>((c) => c.close());

  class SecureContext {
    constructor() {
      const c = new Context(rt);
      contexts.set(this, c);
      finalize.register(this, c);
    }
    init(secureProtocol: string | undefined, min: number, max: number): void {
      const c = contextOf(this);
      c.min = Math.max(min, TLS1_2);
      c.max = max;
      if (secureProtocol) {
        // TLS 1.0 and 1.1 are accepted here, and their handshakes fail: Mbed TLS 4 has neither.
        const m = /^TLSv1(?:_([123]))?_(?:server_|client_)?method$/.exec(secureProtocol);
        if (m) c.min = c.max = 0x0301 + Number(m[1] ?? 0);
        else if (/^SSLv[23]_/.test(secureProtocol) && secureProtocol !== 'SSLv23_method') {
          throw err(Error, `${secureProtocol.slice(0, 5)} methods disabled`, 'ERR_TLS_INVALID_PROTOCOL_METHOD');
        } else if (!/^(TLS|SSLv23)_(server_|client_)?method$/.test(secureProtocol)) {
          throw err(TypeError, `Unknown method: ${secureProtocol}`, 'ERR_TLS_INVALID_PROTOCOL_METHOD');
        }
      }
    }
    setOptions(options: number): void {
      // SSL_OP_NO_TICKET; the rest of OpenSSL's options mean nothing to Mbed TLS.
      if (Number(options) & 0x4000) contextOf(this).noTickets = true;
    }
    setCiphers(list: string): void {
      contextOf(this).suites = parseCiphers(String(list), false);
    }
    setCipherSuites(list: string): void {
      contextOf(this).suites13 = parseCiphers(String(list), true);
    }
    setECDHCurve(curve: string): void {
      if (curve === 'auto') return;
      const ids = String(curve).split(':').map((n) => GROUPS[n.toLowerCase()]);
      if (ids.some((id) => id === undefined)) throw err(TypeError, 'Failed to set ECDH curve', 'ERR_CRYPTO_OPERATION_FAILED');
      contextOf(this).groups = ids;
    }
    setDHParam(): void {}
    setSigalgs(): void {}
    addCACert(cert: unknown): void {
      contextOf(this).ownAnchors.push(...certificates(cert));
    }
    addCRL(): void {}
    addRootCerts(): void {
      contextOf(this).useRoots = true;
    }
    setAllowPartialTrustChain(): void {}
    setCert(cert: unknown): void {
      const all = certificates(cert);
      if (!all.length) throw err(Error, 'error:0480006C:PEM routines::no start line', 'ERR_OSSL_PEM_NO_START_LINE');
      contextOf(this).chain = all;
    }
    setKey(key: unknown, passphrase: unknown): void {
      contextOf(this).key = h.keyArg(key, passphrase === undefined || passphrase === null ? null : passphrase);
    }
    setSessionIdContext(): void {}
    setSessionTimeout(seconds: number): void {
      const c = contextOf(this);
      c.sessionTimeout = Math.max(0, Number(seconds) | 0);
      c.rekey();
    }
    setTicketKeys(keys: Uint8Array): void {
      const c = contextOf(this);
      c.ticketKeys = new Uint8Array(keys.buffer, keys.byteOffset, 48).slice();
      c.rekey();
    }
    getTicketKeys(): Uint8Array {
      return h.toBuffer(contextOf(this).ticketKeys.slice());
    }
    enableTicketKeyCallback(): void {}
    setCertificateCompression(): void {}
    loadPKCS12(): never {
      throw err(Error, 'PKCS#12 (pfx) is not supported by this runtime', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    }
    getCertificate(): Uint8Array | null {
      const c = contextOf(this);
      return c.chain.length ? h.toBuffer(c.chain[0]) : null;
    }
    getIssuer(): Uint8Array | null {
      const c = contextOf(this);
      if (c.chain.length > 1) return h.toBuffer(c.chain[1]);
      const leaf = c.chain.length ? new Certificate(c.chain[0]) : null;
      const issuer = leaf ? c.issuerOf(leaf) : undefined;
      return issuer ? h.toBuffer(issuer.raw) : null;
    }
    setMinProto(v: number): void {
      contextOf(this).min = Math.max(v, TLS1_2);
    }
    setMaxProto(v: number): void {
      contextOf(this).max = v;
    }
    getMinProto(): number {
      return contextOf(this).min;
    }
    getMaxProto(): number {
      return contextOf(this).max;
    }
    close(): void {
      contextOf(this).close();
    }
  }

  return {
    SecureContext,
    getRootCertificates: () => bundled(rt),
    getBundledRootCertificates: () => bundled(rt),
    getSystemCACertificates: () => bundled(rt),
    getExtraCACertificates: () => extra(rt),
    getUserRootCertificates: () => roots.user ?? [...bundled(rt), ...extra(rt)],
    resetRootCertStore(certs: unknown[]) {
      roots.user = certs.map((c) => (typeof c === 'string' ? c : decodeBytes(c as Uint8Array, 4)));
      roots.store = null;
    },
    startLoadingCertificatesOffThread() {},
    getSSLCiphers: () => SUITES.map(([name]) => name.toLowerCase()),
    getCertificateCompressionAlgorithms: () => [],
  };
}

// --- errors ----------------------------------------------------------------------------------

const ALERTS: Record<number, string> = {
  10: 'sslv3 alert unexpected message', 20: 'sslv3 alert bad record mac', 40: 'sslv3 alert handshake failure',
  42: 'sslv3 alert bad certificate', 43: 'sslv3 alert unsupported certificate', 44: 'sslv3 alert certificate revoked',
  45: 'sslv3 alert certificate expired', 46: 'sslv3 alert certificate unknown', 47: 'sslv3 alert illegal parameter',
  48: 'tlsv1 alert unknown ca', 49: 'tlsv1 alert access denied', 50: 'tlsv1 alert decode error',
  51: 'tlsv1 alert decrypt error', 70: 'tlsv1 alert protocol version', 71: 'tlsv1 alert insufficient security',
  80: 'tlsv1 alert internal error', 86: 'tlsv1 alert inappropriate fallback', 109: 'tlsv13 alert missing extension',
  110: 'tlsv1 unsupported extension', 112: 'tlsv1 unrecognized name', 116: 'tlsv13 alert certificate required',
  120: 'tlsv1 alert no application protocol',
};

const LOCAL: Record<number, string> = {
  [-0x7200]: 'wrong version number',
  [-0x6e80]: 'unsupported protocol',
  [-0x6e00]: 'handshake failure',
  [-0x7580]: 'no application protocol',
  [-0x7300]: 'decode error',
  [-0x7a00]: 'bad certificate',
  [-0x2700]: 'certificate verify failed',
};

/** A TLS error the way Node reports OpenSSL's (library, reason, code ERR_SSL_*). */
function tlsError(lib: Lib, code: number, alert: number): Error {
  return tlsReason(code === SSL.FATAL_ALERT_MESSAGE ? (ALERTS[alert] ?? `alert ${alert}`) : (LOCAL[code] ?? strerror(lib, code).replace(/^SSL - /, '').toLowerCase()));
}

function tlsReason(reason: string): Error {
  return Object.assign(new Error(`error:0A000000:SSL routines::${reason}`), {
    library: 'SSL routines',
    reason,
    code: `ERR_SSL_${reason.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
  });
}

/** An ALPN protocol list (wire format: length-prefixed names) without `name`; null if nothing is left. */
function withoutProtocol(list: Uint8Array, name: string): Uint8Array | null {
  const kept: number[] = [];
  for (let at = 0; at < list.length; at += 1 + list[at]) {
    const entry = list.subarray(at, at + 1 + list[at]);
    if (decodeBytes(entry.subarray(1), 4) !== name) kept.push(...entry);
  }
  return kept.length ? new Uint8Array(kept) : null;
}

/** The peer certificate's verification result as OpenSSL names it (verifyError()). */
function verifyError(flags: number, chain: Certificate[]): Error | null {
  const BADCERT_EXPIRED = 0x01;
  const BADCERT_REVOKED = 0x02;
  const BADCERT_NOT_TRUSTED = 0x08;
  const BADCERT_FUTURE = 0x0200;
  const BADCERT_USAGE = 0x0800 | 0x1000 | 0x2000;
  const BADCERT_CN_MISMATCH = 0x04;
  const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });
  if (!chain.length) return fail('UNABLE_TO_GET_ISSUER_CERT', 'unable to get issuer certificate');
  flags &= ~BADCERT_CN_MISMATCH;
  if (!flags) return null;
  if (flags & BADCERT_NOT_TRUSTED) {
    if (chain.length === 1 && chain[0].selfIssued) return fail('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate');
    if (chain[chain.length - 1].selfIssued) return fail('SELF_SIGNED_CERT_IN_CHAIN', 'self-signed certificate in certificate chain');
    if (chain.length === 1) return fail('UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'unable to verify the first certificate');
    return fail('UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'unable to get local issuer certificate');
  }
  if (flags & BADCERT_EXPIRED) return fail('CERT_HAS_EXPIRED', 'certificate has expired');
  if (flags & BADCERT_FUTURE) return fail('CERT_NOT_YET_VALID', 'certificate is not yet valid');
  if (flags & BADCERT_REVOKED) return fail('CERT_REVOKED', 'certificate revoked');
  if (flags & BADCERT_USAGE) return fail('INVALID_PURPOSE', 'unsupported certificate purpose');
  return fail('CERT_REJECTED', 'certificate rejected');
}

// --- ClientHello ------------------------------------------------------------------------------

interface Hello {
  servername: string | null;
  /** The client's protocol list, in its wire format. */
  alpn: Uint8Array | null;
  sessionId: Uint8Array;
  ticket: boolean;
  ocsp: boolean;
}

/** Reads the ClientHello at the start of `buf`: 'more' until it is all there, null if it is not one. */
export function parseClientHello(buf: Uint8Array): Hello | null | 'more' {
  const parts: Uint8Array[] = [];
  for (let at = 0; ; ) {
    if (at + 5 > buf.length) return 'more';
    if (buf[at] !== 22) return null;
    const len = (buf[at + 3] << 8) | buf[at + 4];
    if (at + 5 + len > buf.length) return 'more';
    parts.push(buf.subarray(at + 5, at + 5 + len));
    at += 5 + len;
    const hs = concat(parts);
    if (hs.length < 4) continue;
    if (hs[0] !== 1) return null;
    const need = 4 + ((hs[1] << 16) | (hs[2] << 8) | hs[3]);
    if (hs.length >= need) return helloBody(hs.subarray(4, need));
  }
}

function helloBody(b: Uint8Array): Hello | null {
  const hello: Hello = { servername: null, alpn: null, sessionId: new Uint8Array(0), ticket: false, ocsp: false };
  const u16 = (p: number): number => (b[p] << 8) | b[p + 1];
  let p = 34;
  if (p >= b.length) return null;
  hello.sessionId = b.slice(p + 1, p + 1 + b[p]);
  p += 1 + b[p];
  p += 2 + u16(p);
  p += 1 + b[p];
  if (p + 2 > b.length) return hello;
  const end = Math.min(b.length, p + 2 + u16(p));
  for (p += 2; p + 4 <= end; ) {
    const type = u16(p);
    const len = u16(p + 2);
    const data = b.subarray(p + 4, p + 4 + len);
    if (type === 0 && data.length > 5 && data[2] === 0) hello.servername = decodeBytes(data.subarray(5, 5 + ((data[3] << 8) | data[4])), 4);
    else if (type === 16 && data.length > 2) hello.alpn = data.slice(2, 2 + ((data[0] << 8) | data[1]));
    else if (type === 5) hello.ocsp = true;
    else if (type === 35) hello.ticket = len > 0;
    p += 4 + len;
  }
  return hello;
}

// --- sessions --------------------------------------------------------------------------------

/** What a session envelope starts with: its format, version 1. */
const SESSION_MAGIC = [0x68, 0x35, 0x73, 0x31]; // "h5s1"

/** A session as Node's API passes it: the peer's verification and chain, then Mbed TLS's saved session. */
interface Session {
  verify: number;
  chain: Uint8Array[];
  saved: Uint8Array;
}

/** A session in its envelope: magic, verification flags (32 bits), certificates (a count, then each 24-bit length and DER), saved session. */
function sessionEnvelope(s: Session): Uint8Array {
  const head = [...SESSION_MAGIC, s.verify >>> 24, (s.verify >>> 16) & 255, (s.verify >>> 8) & 255, s.verify & 255, s.chain.length];
  return concat([new Uint8Array(head), ...s.chain.flatMap((c) => [new Uint8Array([c.length >>> 16, (c.length >>> 8) & 255, c.length & 255]), c]), s.saved]);
}

/** The session in an envelope; null for anything else (as OpenSSL ignores a session it cannot read). */
function openSession(b: Uint8Array): Session | null {
  if (b.length < 9 || SESSION_MAGIC.some((m, i) => b[i] !== m)) return null;
  const verify = ((b[4] << 24) | (b[5] << 16) | (b[6] << 8) | b[7]) >>> 0;
  const chain: Uint8Array[] = [];
  let at = 9;
  for (let i = 0; i < b[8]; i++) {
    const len = (b[at] << 16) | (b[at + 1] << 8) | b[at + 2];
    if (at + 3 + len > b.length) return null;
    chain.push(b.slice(at + 3, at + 3 + len));
    at += 3 + len;
  }
  return at < b.length ? { verify, chain, saved: b.slice(at) } : null;
}

/** Records of a connection's sessions in the library (tls.c: each a 4-byte length, little-endian, and bytes). */
function records(b: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at + 4 <= b.length; ) {
    const len = (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
    out.push(b.slice(at + 4, at + 4 + len));
    at += 4 + len;
  }
  return out;
}

// --- connections ------------------------------------------------------------------------------

const isIp = (s: string): boolean => /^\d+\.\d+\.\d+\.\d+$/.test(s) || s.includes(':');

/** A protocol list in its wire format. */
function wireList(names: string[]): Uint8Array {
  return concat(names.map((n) => {
    const b = encodeString(n, 1);
    const out = new Uint8Array(b.length + 1);
    out[0] = b.length;
    out.set(b, 1);
    return out;
  }));
}

/** An Mbed TLS connection. */
class Conn {
  private readonly lib: Lib;
  private readonly ptr: number;
  private readonly buf: number;
  constructor(lib: Lib, ptr: number) {
    this.lib = lib;
    this.ptr = ptr;
    this.buf = lib.alloc(READ_SIZE);
  }
  feed(data: Uint8Array): void {
    const p = this.lib.put(data);
    const r = this.lib.x.nt_conn_feed(this.ptr, p, data.length);
    this.lib.free(p);
    if (r < 0) throw tlsError(this.lib, r, 0);
  }
  handshake(): number {
    return this.lib.x.nt_conn_handshake(this.ptr);
  }
  /**
   * Plaintext of as many records as are there, up to READ_SIZE bytes (as
   * OpenSSL's SSL_read gives Node: streams read one chunk per 'readable');
   * else WANT_READ, PEER_CLOSE_NOTIFY or an error, which a read after the
   * data returns again.
   */
  read(): Uint8Array | number {
    let n = 0;
    for (;;) {
      const r = this.lib.x.nt_conn_read(this.ptr, this.buf + n, READ_SIZE - n);
      if (r > 0 && (n += r) < READ_SIZE) continue;
      if (n > 0) return this.lib.take(this.buf, n);
      return r === 0 ? SSL.PEER_CLOSE_NOTIFY : r;
    }
  }
  /** Encrypts data; returns 0 or an error. */
  write(data: Uint8Array): number {
    const p = this.lib.put(data);
    try {
      for (let at = 0; at < data.length; ) {
        const r = this.lib.x.nt_conn_write(this.ptr, p + at, data.length - at);
        if (r < 0) return r;
        at += r;
      }
      return 0;
    } finally {
      this.lib.free(p);
    }
  }
  out(): Uint8Array | null {
    const n = this.lib.x.nt_conn_out(this.ptr);
    if (!n) return null;
    const data = this.lib.take(this.lib.x.nt_conn_out_data(this.ptr), n);
    this.lib.x.nt_conn_out_clear(this.ptr);
    return data;
  }
  closeNotify(): void {
    this.lib.x.nt_conn_close_notify(this.ptr);
  }
  alert(): number {
    return this.lib.x.nt_conn_alert(this.ptr);
  }
  version(): string {
    return this.lib.cstr(this.lib.x.nt_conn_version(this.ptr));
  }
  suite(): number {
    return this.lib.x.nt_conn_suite(this.ptr);
  }
  alpn(): string | null {
    const p = this.lib.x.nt_conn_alpn(this.ptr);
    return p ? this.lib.cstr(p) : null;
  }
  verify(): number {
    return this.lib.x.nt_conn_verify(this.ptr) >>> 0;
  }
  /** Loads a client's session to offer (before the handshake); 0 or an error. */
  setSession(saved: Uint8Array): number {
    const p = this.lib.put(saved);
    const r = this.lib.x.nt_conn_set_session(this.ptr, p, saved.length);
    this.lib.free(p);
    return r;
  }
  /** Gives a server the session for the ID the client offers (before the ClientHello). */
  resume(saved: Uint8Array): void {
    const p = this.lib.put(saved);
    this.lib.x.nt_conn_resume(this.ptr, p, saved.length);
    this.lib.free(p);
  }
  /** The sessions Mbed TLS saved for the runtime since the last call (tls.c). */
  sessions(): Uint8Array[] {
    const n = this.lib.x.nt_conn_sessions(this.ptr);
    if (!n) return [];
    const data = this.lib.take(this.lib.x.nt_conn_sessions_data(this.ptr), n);
    this.lib.x.nt_conn_sessions_clear(this.ptr);
    return records(data);
  }
  resumed(): boolean {
    return this.lib.x.nt_conn_resumed(this.ptr) !== 0;
  }
  ticket(): Uint8Array | null {
    const p = this.lib.x.nt_conn_ticket(this.ptr);
    return p ? this.lib.take(p, this.lib.x.nt_crt_len()) : null;
  }
  peer(): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (let i = 0; ; i++) {
      const p = this.lib.x.nt_conn_peer(this.ptr, i);
      if (!p) return out;
      out.push(this.lib.take(p, this.lib.x.nt_crt_len()));
    }
  }
  free(): void {
    this.lib.free(this.buf);
    this.lib.x.nt_conn_free(this.ptr);
  }
}

/** The tls_wrap binding. */
export function createTlsWrapBinding(streams: StreamContext): Binding {
  const rt = streams.rt;
  const state = streams.state;
  const toBuffer = (u: Uint8Array): Uint8Array => rt.require('buffer').Buffer.from(u.buffer, u.byteOffset, u.byteLength);

  class TLSWrap {
    _parent: AnyObject;
    _parentWrap: unknown = null;
    _secureContext: unknown = null;
    reading = false;
    onread: ((ab?: ArrayBuffer) => unknown) | null = null;
    bytesRead = 0;
    bytesWritten = 0;
    readonly isStreamBase = true;
    sni_context: unknown = null;
    [key: string | symbol]: any;

    private ctx: Context;
    private readonly server: boolean;
    private conn: Conn | null = null;
    private lib: Lib | null = null;
    private hello: Uint8Array[] = [];
    private helloInfo: Hello | null = null;
    private waiting: 'hello' | 'cert' | null = null;
    private established = false;
    private failed = false;
    private eof = false;
    private ended = false;
    private requestCert = false;
    private servername: string | null = null;
    private alpnList: Uint8Array | null = null;
    private sessionCallbacks = false;
    private certCb = false;
    private alpnCb = false;
    private queue: { data: Uint8Array; req: AnyObject }[] = [];
    private shutdownReq: AnyObject | null = null;
    private userBuffer: Uint8Array | null = null;
    private chain: Certificate[] = [];
    private verifyFlags = 0;
    /** A client's session to offer (setSession), or a server's to resume (loadSession). */
    private offered: Session | null = null;
    /** The session this connection can be resumed with (getSession()), in its envelope. */
    private session: Uint8Array | null = null;

    constructor(parent: AnyObject, context: unknown, server: boolean) {
      this._parent = parent;
      this.ctx = contextOf(context);
      this.server = server;
      // The stream's reads come here now (Node's TLSWrap pushes itself as the stream's listener).
      parent.onread = (ab?: ArrayBuffer) => this.onParentRead(ab);
    }

    get writeQueueSize(): number {
      return (this._parent.writeQueueSize ?? 0) + this.queue.reduce((n, w) => n + w.data.length, 0);
    }

    get fd(): number {
      return this._parent.fd;
    }

    getAsyncId(): number {
      return -1;
    }

    getProviderType(): number {
      return 0;
    }

    useUserBuffer(buf: Uint8Array): void {
      this.userBuffer = buf;
    }

    // --- settings before the handshake ---

    setVerifyMode(requestCert: boolean): void {
      this.requestCert = requestCert;
    }
    setServername(name: string): void {
      this.servername = name;
    }
    getServername(): string | false {
      return this.servername ?? false;
    }
    setALPNProtocols(protocols: Uint8Array): void {
      const list = new Uint8Array(protocols.buffer, protocols.byteOffset, protocols.byteLength).slice();
      // HTTP/2 is not implemented (bindings/index.ts): a client does not offer it, so that a server
      // that has both chooses HTTP/1.1 (fetch offers both, and would then speak HTTP/2).
      this.alpnList = this.server ? list : withoutProtocol(list, 'h2');
    }
    enableSessionCallbacks(): void {
      this.sessionCallbacks = true;
    }
    enableCertCb(): void {
      this.certCb = true;
    }
    enableALPNCb(): void {
      this.alpnCb = true;
    }
    enableKeylogCallback(): void {}
    enableTrace(): void {}
    setSession(session: Uint8Array): void {
      const s = openSession(new Uint8Array(session.buffer, session.byteOffset, session.byteLength));
      if (!s) return;
      this.offered = s;
      if (this.conn && !this.established && !this.server) this.conn.setSession(s.saved);
    }
    loadSession(session: unknown): void {
      if (!(session instanceof Uint8Array)) return;
      this.offered = openSession(new Uint8Array(session.buffer, session.byteOffset, session.byteLength));
    }
    newSessionDone(): void {}
    setOCSPResponse(): void {}
    requestOCSP(): void {}
    setMaxSendFragment(): number {
      return 1;
    }
    writesIssuedByPrevListenerDone(): void {}
    setKeyCert(context: unknown): void {
      this.ctx = contextOf(context);
    }

    /** Client: sends the ClientHello. */
    start(): void {
      if (this.conn || this.server) return;
      try {
        this.setup(this.ctx, this.alpnList);
      } catch (e) {
        this.fail(e as Error);
        return;
      }
      this.cycle();
    }

    /** Ciphertext that came with the socket (bytes it had read before the TLSSocket took over). */
    receive(data: Uint8Array): void {
      this.onCipher(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice());
    }

    clientHelloDone(): void {
      if (this.waiting !== 'hello') return;
      this.waiting = null;
      this.afterHello();
    }

    certCbDone(): void {
      if (this.waiting !== 'cert') return;
      this.waiting = null;
      this.serverSetup();
    }

    private setup(ctx: Context, alpn: Uint8Array | null): void {
      // Mbed TLS 4 speaks TLS 1.2 and 1.3 only.
      if (ctx.max < TLS1_2 || ctx.min > ctx.max) throw tlsReason('no protocols available');
      const lib = (this.lib = mbedtls(rt));
      const [chain, key] = ctx.identity(lib);
      const client = !this.server;
      const authmode = client || this.requestCert ? SSL.VERIFY_OPTIONAL : SSL.VERIFY_NONE;
      // WebAssembly has no AES instructions: ChaCha20-Poly1305 is a few times faster than AES-GCM here,
      // so it goes first (as OpenSSL's ChaCha prioritization does for peers without AES-NI).
      const all = (tls13: boolean): number[] => SUITES.map(([, , id]) => id).filter((id) => id < 0x1400 === tls13);
      const chachaFirst = (ids: number[]): number[] => [...ids.filter((id) => CHACHA.has(id)), ...ids.filter((id) => !CHACHA.has(id))];
      const suites = [...chachaFirst(ctx.suites13 ?? all(true)), ...chachaFirst(ctx.suites ?? all(false)), 0];
      const host = client && this.servername && !isIp(this.servername) ? this.servername : null;
      const args = [alpn, host, new Uint8Array(new Int32Array(suites).buffer), ctx.groups ? new Uint8Array(new Uint16Array([...ctx.groups, 0]).buffer) : null];
      const ptrs = args.map((a) => lib.put(a));
      // A server's TLS 1.2 sessions go to the application's store when it listens for them.
      const flags = this.server && this.sessionCallbacks ? CONN_SESSION_CACHE : 0;
      const ptr = lib.x.nt_conn_new(this.server ? 1 : 0, authmode, ctx.min, ctx.max, ctx.trust(lib), chain, key, ptrs[0], alpn ? alpn.length : 0, ptrs[1], ptrs[2], ptrs[3], this.server ? ctx.tickets(lib) : 0, flags);
      lib.free(...ptrs);
      if (!ptr) throw tlsError(lib, lib.x.nt_status(), 0);
      this.ctx = ctx;
      ctx.acquire();
      this.conn = new Conn(lib, ptr);
      // A session Mbed TLS cannot take is not offered: the handshake is a full one, as with OpenSSL.
      if (this.offered && !this.server) this.conn.setSession(this.offered.saved);
      if (this.offered && this.server) this.conn.resume(this.offered.saved);
    }

    /**
     * The sessions Mbed TLS saved since the last look: a client's become its
     * session (getSession()) and 'session' events; a server's are TLS 1.2
     * sessions for the application's store ('newSession').
     */
    private takeSessions(): void {
      const saved = this.conn?.sessions() ?? [];
      const chain = this.chain.map((c) => c.raw);
      for (let i = 0; i < saved.length; i++) {
        const id = this.server ? saved[i++] : new Uint8Array(0);
        if (i >= saved.length) break;
        const envelope = toBuffer(sessionEnvelope({ verify: this.verifyFlags, chain, saved: saved[i] }));
        this.session = envelope;
        if (this.sessionCallbacks && typeof this.onnewsession === 'function') this.onnewsession(toBuffer(id), envelope);
      }
    }

    // --- the server's ClientHello ---

    private parseHello(): void {
      const hello = parseClientHello(concat(this.hello));
      if (hello === 'more') return;
      this.helloInfo = hello;
      this.servername = hello?.servername ?? null;
      if (hello && this.sessionCallbacks && typeof this.onclienthello === 'function') {
        this.waiting = 'hello';
        this.onclienthello({ sessionId: toBuffer(hello.sessionId), servername: hello.servername ?? '', tlsTicket: hello.ticket });
        return;
      }
      this.afterHello();
    }

    private afterHello(): void {
      if (this.certCb && typeof this.oncertcb === 'function') {
        this.waiting = 'cert';
        this.oncertcb({ servername: this.servername ?? '', OCSPRequest: !!this.helloInfo?.ocsp });
        return;
      }
      this.serverSetup();
    }

    private serverSetup(): void {
      if (this.conn || this.failed) return;
      const sni = this.sni_context;
      if (sni && !contexts.has(sni as object)) {
        this.fail(err(TypeError, 'Invalid SNI context', 'ERR_TLS_INVALID_CONTEXT'));
        return;
      }
      const ctx = sni ? contextOf(sni) : this.ctx;
      let alpn = this.alpnList;
      if (this.alpnCb && this.helloInfo?.alpn) {
        const offered = this.helloInfo.alpn;
        const at = this.ALPNCallback(toBuffer(offered));
        // Nothing chosen: a list the client cannot match, so the handshake fails with no_application_protocol.
        alpn = at === undefined ? wireList(['\u0000']) : offered.slice(at, at + 1 + offered[at]);
      }
      try {
        this.setup(ctx, alpn);
      } catch (e) {
        this.fail(e as Error);
        return;
      }
      this.onhandshakestart?.(Date.now());
      const buffered = concat(this.hello);
      this.hello = [];
      this.onCipher(buffered);
    }

    // --- data from the socket ---

    private onParentRead(ab?: ArrayBuffer): void {
      const n = state[kReadBytesOrError];
      if (n > 0) {
        this.onCipher(new Uint8Array(ab!, state[kArrayBufferOffset], n).slice());
        return;
      }
      if (n === UV_EOF) {
        this.eof = true;
        if (this.established) this.readClear();
        else this.end();
        return;
      }
      if (n < 0) {
        state[kReadBytesOrError] = n;
        this.onread?.call(this, undefined);
      }
    }

    private onCipher(data: Uint8Array): void {
      if (this.failed || data.length === 0) return;
      if (!this.conn) {
        if (!this.server) return;
        this.hello.push(data);
        if (!this.waiting) this.parseHello();
        return;
      }
      this.conn.feed(data);
      this.cycle();
    }

    private cycle(): void {
      const conn = this.conn;
      if (!conn || this.failed) return;
      if (!this.established) {
        const r = conn.handshake();
        this.flush();
        if (r === SSL.WANT_READ || r === SSL.WANT_WRITE) return;
        if (r !== 0) {
          this.fail(tlsError(this.lib!, r, conn.alert()));
          return;
        }
        this.established = true;
        if (conn.resumed() && this.offered) {
          // No certificate in this handshake: the session's, as it was checked when it was made.
          this.verifyFlags = this.offered.verify;
          this.chain = this.offered.chain.map((d) => new Certificate(d));
          this.session = toBuffer(sessionEnvelope(this.offered));
        } else {
          this.verifyFlags = conn.verify();
          this.chain = conn.peer().map((d) => new Certificate(d));
        }
        this.takeSessions();
        this.onhandshakedone?.();
        if (!this.conn) return;
        for (const w of this.queue.splice(0)) this.send(w.data, w.req);
        if (this.shutdownReq) this.doShutdown(this.shutdownReq);
      }
      this.readClear();
    }

    /**
     * Plaintext to the TLSSocket as it is decrypted, then the end once the
     * peer said so (or the socket ended). As in Node, this does not wait for
     * the TLSSocket to read: it stops the socket under it when it has enough.
     */
    private readClear(): void {
      while (this.conn && !this.ended && !this.failed) {
        const r = this.conn.read();
        // TLS 1.3 tickets arrive after the handshake, before or with the data.
        if (this.established) this.takeSessions();
        if (typeof r !== 'number') {
          this.emit(r);
          continue;
        }
        if (r === SSL.WANT_READ) {
          if (this.eof) this.end();
          break;
        }
        if (r === SSL.PEER_CLOSE_NOTIFY) {
          this.end();
          break;
        }
        this.fail(tlsError(this.lib!, r, this.conn.alert()));
        break;
      }
      this.flush();
    }

    private emit(data: Uint8Array): void {
      this.bytesRead += data.length;
      if (!this.userBuffer) {
        state[kReadBytesOrError] = data.length;
        state[kArrayBufferOffset] = 0;
        this.onread?.call(this, data.buffer as ArrayBuffer);
        return;
      }
      for (let at = 0; at < data.length; at += this.userBuffer.length) {
        const part = data.subarray(at, at + this.userBuffer.length);
        this.userBuffer.set(part);
        state[kReadBytesOrError] = part.length;
        state[kArrayBufferOffset] = 0;
        this.onread?.call(this, this.userBuffer.buffer as ArrayBuffer);
      }
    }

    private end(): void {
      if (this.ended) return;
      this.ended = true;
      state[kReadBytesOrError] = UV_EOF;
      this.onread?.call(this, undefined);
    }

    private fail(e: Error): void {
      if (this.failed) return;
      this.failed = true;
      this.flush();
      if (typeof this.onerror === 'function') this.onerror(e);
    }

    /** Sends what Mbed TLS produced (handshake records, alerts). */
    private flush(): void {
      const out = this.conn?.out();
      if (out) this._parent.writeBuffer(null, out);
    }

    // --- writes from the TLSSocket ---

    private write(data: Uint8Array): number | AnyObject {
      state[kBytesWritten] = data.length;
      state[kLastWriteErr] = 0;
      if (!this.established) {
        const req = new WriteWrap();
        this.queue.push({ data, req });
        state[kLastWriteWasAsync] = 1;
        return req;
      }
      return this.send(data, null);
    }

    /** Encrypts and writes; `req` completes when the socket has written it. */
    private send(data: Uint8Array, req: AnyObject | null): number | AnyObject {
      const conn = this.conn;
      const r = conn ? conn.write(data) : ECANCELED;
      if (r < 0) {
        const error = r === ECANCELED ? r : -32; /* EPIPE */
        if (req) complete(rt, req, error);
        return req ?? error;
      }
      this.bytesWritten += data.length;
      this.takeSessions();
      const out = conn!.out();
      const w = out ? this._parent.writeBuffer(null, out) : 0;
      state[kBytesWritten] = data.length;
      state[kLastWriteErr] = 0;
      if (typeof w === 'number') {
        state[kLastWriteWasAsync] = 0;
        if (!req) return w;
        complete(rt, req, w);
        return req;
      }
      const mine = req ?? new WriteWrap();
      w.oncomplete = (status: number) => complete(rt, mine, status);
      state[kLastWriteWasAsync] = 1;
      return mine;
    }

    writeBuffer(_req: unknown, buf: Uint8Array): number | AnyObject {
      return this.write(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice());
    }

    writev(_req: unknown, chunks: unknown[], allBuffers: boolean): number | AnyObject {
      const parts: Uint8Array[] = [];
      if (allBuffers) {
        for (const c of chunks as Uint8Array[]) parts.push(new Uint8Array(c.buffer, c.byteOffset, c.byteLength));
      } else {
        for (let i = 0; i < chunks.length; i += 2) {
          const c = chunks[i];
          parts.push(typeof c === 'string' ? toBuffer(rt.require('buffer').Buffer.from(c, chunks[i + 1])) : new Uint8Array((c as Uint8Array).buffer, (c as Uint8Array).byteOffset, (c as Uint8Array).byteLength));
        }
      }
      return this.write(concat(parts).slice());
    }

    writeUtf8String(_req: unknown, s: string): number | AnyObject {
      return this.write(encodeString(s, 1));
    }
    writeAsciiString(_req: unknown, s: string): number | AnyObject {
      return this.write(encodeString(s, 4));
    }
    writeLatin1String(_req: unknown, s: string): number | AnyObject {
      return this.write(encodeString(s, 4));
    }
    writeUcs2String(_req: unknown, s: string): number | AnyObject {
      return this.write(encodeString(s, 3));
    }

    shutdown(req: AnyObject): number {
      if (!this.established && this.conn && !this.failed) {
        this.shutdownReq = req;
        return 0;
      }
      return this.doShutdown(req);
    }

    private doShutdown(req: AnyObject): number {
      this.shutdownReq = null;
      if (this.conn && this.established) {
        this.conn.closeNotify();
        this.flush();
      }
      return this._parent.shutdown(req);
    }

    readStart(): number {
      this.reading = true;
      return this._parent.readStart();
    }

    readStop(): number {
      this.reading = false;
      // The handshake goes on whether the TLSSocket reads or not.
      return this.established ? this._parent.readStop() : 0;
    }

    reset(cb?: () => void): number {
      return this._parent.reset ? this._parent.reset(cb) : 0;
    }

    destroySSL(): void {
      for (const w of this.queue.splice(0)) complete(rt, w.req, ECANCELED);
      if (this.conn) {
        this.conn.free();
        this.conn = null;
        this.ctx.release();
      }
    }

    // --- after the handshake ---

    verifyError(): Error | null {
      return verifyError(this.verifyFlags, this.chain);
    }
    hasPeerCertificate(): boolean {
      return this.chain.length > 0;
    }
    getPeerCertificate(detailed?: boolean): AnyObject | null {
      if (!this.chain.length) return null;
      const objects = this.chain.map((c) => legacyObject(rt, c, toBuffer));
      if (!detailed) return objects[0];
      // The chain the peer sent, completed from the trust anchors; a self-signed root is its own issuer.
      let last = this.chain[this.chain.length - 1];
      for (let anchor = last.selfIssued ? undefined : this.ctx.issuerOf(last); anchor && objects.length < 10; anchor = last.selfIssued ? undefined : this.ctx.issuerOf(last)) {
        objects.push(legacyObject(rt, anchor, toBuffer));
        last = anchor;
      }
      for (let i = 0; i < objects.length - 1; i++) objects[i].issuerCertificate = objects[i + 1];
      if (last.selfIssued) objects[objects.length - 1].issuerCertificate = objects[objects.length - 1];
      return objects[0];
    }
    getCertificate(): AnyObject | null {
      return this.ctx.chain.length ? legacyObject(rt, new Certificate(this.ctx.chain[0]), toBuffer) : null;
    }
    /** What InternalX509Certificate takes (x509.ts). */
    getPeerX509Certificate(): Certificate | undefined {
      return this.chain[0];
    }
    getX509Certificate(): Certificate | undefined {
      return this.ctx.chain.length ? new Certificate(this.ctx.chain[0]) : undefined;
    }
    getProtocol(): string | null {
      return this.conn && this.established ? this.conn.version() : null;
    }
    getCipher(): AnyObject | undefined {
      if (!this.conn || !this.established) return undefined;
      const id = this.conn.suite();
      const s = SUITES.find(([, , x]) => x === id);
      return { name: s?.[0] ?? `0x${id.toString(16)}`, standardName: s?.[1] ?? `0x${id.toString(16)}`, version: this.conn.version() };
    }
    getALPNNegotiatedProtocol(): string | false {
      return this.conn?.alpn() ?? false;
    }
    getSession(): Uint8Array | undefined {
      return this.session ?? undefined;
    }
    isSessionReused(): boolean {
      return !!this.conn && this.established && this.conn.resumed();
    }
    getTLSTicket(): Uint8Array | undefined {
      const t = this.server || !this.established ? null : this.conn?.ticket();
      return t ? toBuffer(t) : undefined;
    }
    getFinished(): undefined {
      return undefined;
    }
    getPeerFinished(): undefined {
      return undefined;
    }
    getSharedSigalgs(): string[] {
      return [];
    }
    getEphemeralKeyInfo(): AnyObject {
      return {};
    }
    exportKeyingMaterial(): never {
      throw err(Error, 'exportKeyingMaterial is not supported by this runtime', 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM');
    }
    renegotiate(): never {
      throw err(Error, 'error:0A00010A:SSL routines::wrong ssl version', 'ERR_SSL_WRONG_SSL_VERSION');
    }
  }

  return {
    TLSWrap,
    wrap: (handle: AnyObject, context: unknown, isServer: boolean) => new TLSWrap(handle, context, isServer),
    HAVE_SSL_TRACE: 0,
  };
}
