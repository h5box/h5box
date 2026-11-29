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

import { sha256 } from '@noble/hashes/sha2';
import { DEFAULT_TLS_CIPHERS } from '../cli.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { UV_EOF } from '../uv.ts';
import { parseClientHello, type Hello } from '../../shared/tls-hello.ts';
import { decodeBytes, encodeString } from './buffer.ts';
import { concat } from './core.ts';
import * as D from './der.ts';
import { type AsymKey, pkcs8, spki } from './keys.ts';
import { SSL, mbedtls, strerror } from './mbedtls.ts';
import type { Lib } from './native.ts';
import { type StreamContext, WriteWrap, complete } from './stream.ts';
import { Certificate, type ParsedCrl, hexUpper, legacyObject, parseCrl, same } from './x509.ts';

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
const chachaFirst = (ids: number[]): number[] => [...ids.filter((id) => CHACHA.has(id)), ...ids.filter((id) => !CHACHA.has(id))];
const DEFAULT_TLS13_SUITES = DEFAULT_TLS_CIPHERS.split(':')
  .filter((c) => c.startsWith('TLS_') || c.startsWith('!TLS_'))
  .join(':');
const DEFAULT_TLS12_CIPHERS = DEFAULT_TLS_CIPHERS.split(':')
  .filter((c) => c.length > 0 && !c.startsWith('TLS_') && !c.startsWith('!TLS_'))
  .join(':');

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
/** Whether `issuer`'s key signed `c`, remembered by both certificates' bytes: a peer sends the same chain each time. */
const signatures = new Map<string, boolean>();
function signedBy(rt: Runtime, c: Certificate, issuer: Certificate): boolean {
  const key = hexUpper(sha256(c.raw)) + hexUpper(sha256(issuer.raw));
  let ok = signatures.get(key);
  if (ok === undefined) {
    if (signatures.size >= 256) signatures.clear();
    signatures.set(key, (ok = c.verifyWith(rt, issuer.publicKey())));
  }
  return ok;
}
/** A root: issued by itself and signed with its own key (a key-rollover certificate is only the former). */
const selfSigned = (rt: Runtime, c: Certificate): boolean => c.selfIssued && signedBy(rt, c, c);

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
  private parse(): Certificate[] {
    return (this.parsed ??= this.ders.flatMap((d) => {
      try {
        return [new Certificate(d)];
      } catch {
        return [];
      }
    }));
  }
  /** The anchor that issued `c`, if any (verified by signature when `rt` is given). */
  issuerOf(c: Certificate, rt?: Runtime): Certificate | undefined {
    const matches = this.parse().filter((a) => same(a.subjectRaw, c.issuerRaw) && (!rt || signedBy(rt, c, a)));
    return matches.find((a) => a.selfIssued) ?? matches[0];
  }
  /** Whether `c` matches a self-signed root anchor in this trust store. */
  hasSelfSignedAnchor(c: Certificate, rt: Runtime): boolean {
    return this.parse().some(
      (a) => (same(a.raw, c.raw) || (same(a.subjectRaw, c.subjectRaw) && same(a.spki, c.spki))) && selfSigned(rt, a),
    );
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

function readPemFile(rt: Runtime, file: string, trailingNewline = false): string[] {
  const text = rt.require('fs').readFileSync(file, 'latin1') as string;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const der of certificates(text)) {
    const raw = D.pem('CERTIFICATE', der);
    const pem = trailingNewline ? raw : raw.trimEnd();
    if (!seen.has(pem)) {
      seen.add(pem);
      out.push(pem);
    }
  }
  return out;
}

function bundled(rt: Runtime): string[] {
  if (!roots.bundled) {
    const file = (rt.process.env?.SSL_CERT_FILE as string | undefined) || '/etc/ssl/certs/ca-certificates.crt';
    try {
      roots.bundled = readPemFile(rt, file, false);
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
        roots.extra = readPemFile(rt, file, true);
      } catch (e) {
        const msg = (e as { code?: string; message?: string }).code === 'ENOENT' ? 'No such file or directory' : (e as Error).message;
        rt.process.emitWarning?.(`Ignoring extra certs from \`${file}\`, load failed: ${msg}\n`);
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
  seclevel = 1;
  allowPartialTrustChain = false;
  anchors: Anchors | null = null;
  ownAnchors: Uint8Array[] = [];
  crls: ParsedCrl[] = [];
  useRoots = false;
  chain: Uint8Array[] = [];
  chains: Uint8Array[][] = [];
  key: AsymKey | null = null;
  suites: number[] | null = null;
  suites13: number[] | null = null;
  suites13Default = false;
  groups: number[] | null = null;
  ticketKeys: Uint8Array;
  /** Seconds a session stays resumable (setSessionTimeout; OpenSSL's default). */
  sessionTimeout = 300;
  /** SSL_OP_NO_TICKET: no session tickets. */
  noTickets = false;
  /** Whether setSessionIdContext() was called on this SecureContext. */
  hasSessionIdContext = false;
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

  issuerOf(c: Certificate, rt?: Runtime): Certificate | undefined {
    if (this.ownAnchors.length) return (this.anchors ??= new Anchors(this.ownAnchors)).issuerOf(c, rt);
    return this.useRoots ? rootStore(this.rt).issuerOf(c, rt) : undefined;
  }

  hasSelfSignedAnchor(c: Certificate): boolean {
    if (this.ownAnchors.length) return (this.anchors ??= new Anchors(this.ownAnchors)).hasSelfSignedAnchor(c, this.rt);
    return this.useRoots ? rootStore(this.rt).hasSelfSignedAnchor(c, this.rt) : false;
  }

  identity(lib: Lib): [number, number] {
    if (!this.chain.length || !this.key) return [0, 0];
    this.lib = lib;
    if (!this.chainPtr) {
      const fullChain = [...this.chain];
      if (this.ownAnchors.length) {
        const own = (this.anchors ??= new Anchors(this.ownAnchors));
        try {
          let last = new Certificate(fullChain[fullChain.length - 1]);
          while (!last.selfIssued && fullChain.length < 10) {
            const issuer = own.issuerOf(last);
            if (!issuer) break;
            fullChain.push(issuer.raw);
            last = issuer;
          }
        } catch {
          // Leave chain as provided when a certificate cannot be parsed for chain completion.
        }
      }
      this.chainPtr = crtList(lib, fullChain);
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

const CIPHER_KEYWORDS = new Set([
  'DEFAULT', 'ALL', 'COMPLEMENTOFDEFAULT', 'COMPLEMENTOFALL', 'HIGH', 'MEDIUM', 'LOW',
  'NULL', 'eNULL', 'aNULL', 'kRSA', 'aRSA', 'RSA', 'kDHr', 'kDHd', 'kDH', 'kDHE', 'kEDH', 'DH', 'DHE', 'EDH', 'ADH', 'AECDH',
  'kECDHe', 'kECDHr', 'kECDH', 'ECDH', 'kEECDH', 'kECDHE', 'ECDHE', 'EECDH', 'aDSS', 'DSS', 'aDH', 'aECDH', 'aECDSA', 'ECDSA',
  'TLSv1.2', 'TLSv1', 'SSLv3', 'AES128', 'AES256', 'AES', 'AESGCM', 'AESCCM', 'AESCCM8', 'ARIA128', 'ARIA256', 'ARIA',
  'CAMELLIA128', 'CAMELLIA256', 'CAMELLIA', 'CHACHA20', '3DES', 'DES', 'RC4', 'RC2', 'IDEA', 'SEED', 'MD5', 'SHA1', 'SHA',
  'SHA256', 'SHA384', 'PSK', 'kPSK', 'kECDHEPSK', 'kDHEPSK', 'kRSAPSK', 'aPSK', 'SUITEB128', 'SUITEB128ONLY', 'SUITEB192',
  'CBC', 'GCM', 'CCM',
]);
const KNOWN_TLS12_SUITE =
  /^(?:(?:ECDHE|DHE|EDH|ADH|AECDH|PSK|ECDHE-PSK|DHE-PSK)-(?:RSA-|ECDSA-)?)?(?:AES(?:128|256)-(?:GCM-SHA(?:256|384)|CCM(?:8)?|SHA(?:256|384)?)|CHACHA20-POLY1305|NULL-SHA(?:256)?)$/;

/**
 * The suites a cipher list names, or null for Mbed TLS's defaults: lists with
 * OpenSSL's keywords (HIGH, !aNULL, ...) and lists of modern TLS 1.2 suites
 * Mbed TLS 4 does not have (static RSA, DHE) get the defaults; unknown names or
 * disabled legacy suites (DES, lowercase) throw ERR_SSL_NO_CIPHER_MATCH.
 */
function parseCiphers(list: string, tls13: boolean, ctx?: Context): number[] | null {
  if (!list) return null;
  const items = list.split(/[:, ]+/).filter(Boolean);
  if (!items.length) return null;
  if (tls13) {
    const excluded = new Set<number>();
    const included: number[] = [];
    for (const raw of items) {
      const neg = raw.startsWith('!');
      const name = neg ? raw.slice(1) : raw;
      const found = SUITES.find(([n, std, id]) => id < 0x1400 && (n === name || std === name));
      if (!found) {
        if (!neg) throw err(Error, 'No cipher match', 'ERR_SSL_NO_CIPHER_MATCH');
        continue;
      }
      if (neg) excluded.add(found[2]);
      else included.push(found[2]);
    }
    const ids = (included.length ? included : SUITES.filter(([, , id]) => id < 0x1400).map(([, , id]) => id)).filter((id) => !excluded.has(id));
    if (!ids.length) throw err(Error, 'No cipher match', 'ERR_SSL_NO_CIPHER_MATCH');
    return ids;
  }
  const ids: number[] = [];
  let hasKeywordOrLegacy = false;
  for (const item of items) {
    const sec = /@SECLEVEL=(\d+)/i.exec(item);
    if (sec && ctx) ctx.seclevel = Number(sec[1]);
    const base = item.replace(/@.*/, '');
    if (!base) {
      hasKeywordOrLegacy = true;
      continue;
    }
    if (/^[!+-]/.test(base) || base.includes('+')) {
      hasKeywordOrLegacy = true;
      continue;
    }
    if (CIPHER_KEYWORDS.has(base)) {
      hasKeywordOrLegacy = true;
      continue;
    }
    const found = SUITES.find(([name, std, id]) => id >= 0x1400 && (name === base || std === base));
    if (found) {
      ids.push(found[2]);
    } else if (KNOWN_TLS12_SUITE.test(base)) {
      hasKeywordOrLegacy = true;
    }
  }
  if (ids.length) return ids;
  if (hasKeywordOrLegacy) return null;
  throw err(Error, 'No cipher match', 'ERR_SSL_NO_CIPHER_MATCH');
}

function checkKeySecurityLevel(key: AsymKey, seclevel: number): void {
  if (seclevel <= 0 || !key.rsa) return;
  const minBits = seclevel >= 2 ? 2048 : 1024;
  if (key.modulusBits() < minBits) {
    throw Object.assign(new Error('error:0A00018F:SSL routines::ee key too small'), {
      code: 'ERR_SSL_EE_KEY_TOO_SMALL',
      library: 'SSL routines',
      reason: 'ee key too small',
    });
  }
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
    get _external(): unknown {
      if (!contexts.has(this)) throw err(TypeError, 'Illegal invocation', 'ERR_INVALID_THIS');
      return null;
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
      const c = contextOf(this);
      const s = String(list);
      if (s === DEFAULT_TLS12_CIPHERS) {
        c.suites = null;
        if (c.suites13Default && c.suites13) c.suites13 = chachaFirst(c.suites13);
      } else {
        c.suites = parseCiphers(s, false, c);
      }
    }
    setCipherSuites(list: string): void {
      const c = contextOf(this);
      const s = String(list);
      c.suites13 = parseCiphers(s, true, c);
      c.suites13Default = s === DEFAULT_TLS13_SUITES;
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
    addCRL(crl: unknown): void {
      const b = typeof crl === 'string'
        ? encodeString(crl, 1)
        : new Uint8Array((crl as ArrayBufferView).buffer, (crl as ArrayBufferView).byteOffset, (crl as ArrayBufferView).byteLength);
      const ders = D.isPem(b)
        ? D.pemBlocks(decodeBytes(b, 4)).filter((p) => p.label === 'X509 CRL').map((p) => p.der)
        : [b.slice()];
      if (!ders.length) throw err(Error, 'Failed to parse CRL', 'ERR_CRYPTO_OPERATION_FAILED');
      const parsed: ParsedCrl[] = [];
      for (const der of ders) {
        try {
          parsed.push(parseCrl(der));
        } catch {
          throw err(Error, 'Failed to parse CRL', 'ERR_CRYPTO_OPERATION_FAILED');
        }
      }
      contextOf(this).crls.push(...parsed);
    }
    addRootCerts(): void {
      contextOf(this).useRoots = true;
      if (rt.process.env?.NODE_EXTRA_CA_CERTS) extra(rt);
    }
    setAllowPartialTrustChain(): void {
      contextOf(this).allowPartialTrustChain = true;
    }
    setCert(cert: unknown): void {
      const all = certificates(cert);
      if (!all.length) throw err(Error, 'error:0480006C:PEM routines::no start line', 'ERR_OSSL_PEM_NO_START_LINE');
      const c = contextOf(this);
      try {
        checkKeySecurityLevel(new Certificate(all[0]).publicKey(), c.seclevel);
      } catch (e) {
        if ((e as { code?: string }).code === 'ERR_SSL_EE_KEY_TOO_SMALL') throw e;
      }
      c.chain = all;
      c.chains.push(all);
    }
    setKey(key: unknown, passphrase: unknown): void {
      const c = contextOf(this);
      // TLS supplies an empty password when passphrase is omitted (matching OpenSSL/Node).
      const parsed = h.keyArg(key, passphrase === undefined || passphrase === null ? '' : passphrase);
      checkKeySecurityLevel(parsed, c.seclevel);
      if (c.chains.length > 0) {
        const keySpki = spki(parsed.publicKey(rt), rt);
        let parsedAny = false;
        let matched: Uint8Array[] | null = null;
        for (const ch of c.chains) {
          let certSpki: Uint8Array | null = null;
          try {
            certSpki = new Certificate(ch[0]).spki;
          } catch {
            certSpki = null;
          }
          if (!certSpki) continue;
          parsedAny = true;
          if (same(certSpki, keySpki)) {
            matched = ch;
            break;
          }
        }
        if (parsedAny && !matched) {
          throw Object.assign(new Error('error:0B080074:x509 certificate routines:X509_check_private_key:key values mismatch'), {
            code: 'ERR_OSSL_X509_KEY_VALUES_MISMATCH',
            library: 'x509 certificate routines',
            function: 'X509_check_private_key',
            reason: 'key values mismatch',
          });
        }
        if (matched) c.chain = matched;
      }
      c.key = parsed;
    }
    setSessionIdContext(): void {
      contextOf(this).hasSessionIdContext = true;
    }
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
      if (certs.length === 0) {
        roots.user = [];
        roots.store = null;
        return;
      }
      const seen = new Set<string>();
      const valid: string[] = [];
      for (const c of certs) {
        const text =
          typeof c === 'string'
            ? c
            : decodeBytes(new Uint8Array((c as ArrayBufferView).buffer, (c as ArrayBufferView).byteOffset, (c as ArrayBufferView).byteLength), 4);
        const blocks = D.pemBlocks(text).filter(
          (p) => p.label === 'CERTIFICATE' || p.label === 'TRUSTED CERTIFICATE' || p.label === 'X509 CERTIFICATE',
        );
        for (const blk of blocks) {
          try {
            new Certificate(blk.der);
          } catch {
            throw err(Error, 'error:0480000D:PEM routines::ASN1 lib', 'ERR_OSSL_PEM_ASN1_LIB');
          }
          const pem = D.pem('CERTIFICATE', blk.der).trimEnd();
          if (!seen.has(pem)) {
            seen.add(pem);
            valid.push(pem);
          }
        }
      }
      if (valid.length === 0) {
        throw err(Error, 'No valid certificates found in the provided array', 'ERR_CRYPTO_OPERATION_FAILED');
      }
      roots.user = valid;
      roots.store = null;
    },
    startLoadingCertificatesOffThread() {},
    getSSLCiphers: () => SUITES.map(([name]) => name.toLowerCase()),
    getCertificateCompressionAlgorithms: () => [],
    addBlockedSPKIForTesting(hash: unknown): void {
      if (!ArrayBuffer.isView(hash)) {
        throw err(TypeError, 'The "hash" argument must be an instance of Buffer, TypedArray, or DataView', 'ERR_INVALID_ARG_TYPE');
      }
      if (hash.byteLength !== 32) {
        throw err(RangeError, 'The value of "hash.byteLength" is out of range. It must be 32.', 'ERR_OUT_OF_RANGE');
      }
      let set = blockedSpkis.get(rt);
      if (!set) {
        set = new Set();
        blockedSpkis.set(rt, set);
      }
      set.add(hexUpper(new Uint8Array(hash.buffer, hash.byteOffset, 32)));
    },
    clearBlockedSPKIsForTesting(): void {
      blockedSpkis.get(rt)?.clear();
    },
  };
}

const blockedSpkis = new WeakMap<Runtime, Set<string>>();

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

const VERIFY_PARTIAL_CHAIN = 0x80000000;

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
  flags = (flags & ~BADCERT_CN_MISMATCH) >>> 0;
  if (!flags) return null;
  if (flags & VERIFY_PARTIAL_CHAIN) return fail('UNABLE_TO_GET_ISSUER_CERT', 'unable to get issuer certificate');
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

export { parseClientHello };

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
   * Plaintext of one TLS record (up to READ_SIZE bytes), matching OpenSSL's
   * SSL_read so a listener that hands the socket to a nested TLSWrap sees the
   * next record on the new wrapper; else WANT_READ, PEER_CLOSE_NOTIFY or error.
   */
  read(): Uint8Array | number {
    const r = this.lib.x.nt_conn_read(this.ptr, this.buf, READ_SIZE);
    if (r > 0) return this.lib.take(this.buf, r);
    return r === 0 ? SSL.PEER_CLOSE_NOTIFY : r;
  }
  /** Encrypts data in records of at most `maxFragment` bytes; returns 0 or an error. */
  write(data: Uint8Array, maxFragment = READ_SIZE): number {
    const p = this.lib.put(data);
    try {
      for (let at = 0; at < data.length; ) {
        const len = Math.min(data.length - at, maxFragment);
        const r = this.lib.x.nt_conn_write(this.ptr, p + at, len);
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
  /** Flushes pending TLS 1.3 post-handshake messages (e.g. NewSessionTicket) before close_notify. */
  flushTickets(): void {
    this.lib.x.nt_conn_write(this.ptr, this.buf, 0);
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
    _parent: AnyObject | null;
    _parentWrap: unknown = null;
    _secureContext: unknown = null;
    onread: ((ab?: ArrayBuffer) => unknown) | null = null;
    bytesRead = 0;
    bytesWritten = 0;
    readonly isStreamBase = true;
    sni_context: unknown = null;
    [key: string | symbol]: any;

    private ctx: Context | null;
    private keyCertCtx: Context | null = null;
    private idCtx: Context | null = null;
    private trustCtx: Context | null = null;
    private acquiredCtxs: Context[] = [];
    private readonly server: boolean;
    private conn: Conn | null = null;
    private lib: Lib | null = null;
    private hello: Uint8Array[] = [];
    private helloInfo: Hello | null = null;
    private waiting: 'hello' | 'cert' | null = null;
    private established = false;
    private failed = false;
    private destroyed = false;
    private eof = false;
    private ended = false;
    private wantRead = true;
    private inParentRead = false;
    private inDrainFlush = false;
    private hasServerCert = true;
    private requestCert = false;
    private servername: string | null = null;
    private alpnList: Uint8Array | null = null;
    private sessionCallbacks = false;
    private certCb = false;
    private alpnCb = false;
    private newSessionWait = 0;
    private maxSendFragment = READ_SIZE;
    private waitingPrevWrites = false;
    private pendingOut: Uint8Array[] = [];
    private pendingOutReqs: AnyObject[] = [];
    private pendingPlain: Uint8Array | null = null;
    private peeked: Uint8Array | number | null = null;
    private checkedTickets = false;
    private queue: { data: Uint8Array; req: AnyObject }[] = [];
    private shutdownReq: AnyObject | null = null;
    private userBuffer: Uint8Array | null = null;
    private chain: Certificate[] = [];
    private verifyFlags = 0;
    private resumedSession = false;
    private trusted: Certificate[] | null = null;
    /** A client's session to offer (setSession), or a server's to resume (loadSession). */
    private offered: Session | null = null;
    /** The session this connection can be resumed with (getSession()), in its envelope. */
    private session: Uint8Array | null = null;
    /** Ticket matching the session currently being delivered to client onnewsession. */
    private currentTicket: Uint8Array | null = null;

    constructor(parent?: AnyObject, context?: unknown, server = false, hasActiveWriteFromPrevOwner = false) {
      this._parent = parent ?? null;
      this.ctx = context !== undefined ? contextOf(context) : null;
      this.server = server;
      this.waitingPrevWrites = !!hasActiveWriteFromPrevOwner;
      // The stream's reads come here now (Node's TLSWrap pushes itself as the stream's listener).
      if (parent) parent.onread = (ab?: ArrayBuffer) => this.onParentRead(ab);
    }

    get writeQueueSize(): number {
      return (this._parent?.writeQueueSize ?? 0) + this.queue.reduce((n, w) => n + w.data.length, 0);
    }

    get fd(): number {
      return this._parent?.fd ?? -1;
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
      this.alpnList = new Uint8Array(protocols.buffer, protocols.byteOffset, protocols.byteLength).slice();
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
    newSessionDone(): void {
      if (this.newSessionWait > 0) this.newSessionWait--;
      if (this.newSessionWait === 0 && this.established && this.conn && !this.failed && !this.destroyed && !this.waitingPrevWrites) {
        if (this.shutdownReq) this.doShutdown(this.shutdownReq);
      }
    }
    setOCSPResponse(): void {}
    requestOCSP(): void {}
    setMaxSendFragment(size: number): number {
      const n = Number(size) | 0;
      if (n < 512 || n > READ_SIZE) return 0;
      this.maxSendFragment = n;
      return 1;
    }
    writesIssuedByPrevListenerDone(): void {
      if (!this.waitingPrevWrites) return;
      this.waitingPrevWrites = false;
      const chunks = this.pendingOut.splice(0);
      const reqs = this.pendingOutReqs.splice(0);
      if (this.failed || this.destroyed) {
        for (const req of reqs) complete(rt, req, ECANCELED);
        return;
      }
      if (chunks.length && this._parent) {
        const out = chunks.length === 1 ? chunks[0] : concat(chunks);
        const w = this._parent.writeBuffer(null, out);
        if (typeof w === 'number') {
          for (const req of reqs) complete(rt, req, w);
        } else if (reqs.length) {
          w.oncomplete = (status: number) => {
            for (const req of reqs) complete(rt, req, status);
          };
        }
      } else {
        for (const req of reqs) complete(rt, req, 0);
      }
      if (this.shutdownReq && this.established && this.newSessionWait === 0) {
        this.doShutdown(this.shutdownReq);
      }
    }
    setKeyCert(context: unknown): void {
      this.keyCertCtx = contextOf(context);
    }

    /** Client: sends the ClientHello. */
    start(): void {
      if (this.conn || this.server || !this.ctx || this.destroyed || this.failed) return;
      try {
        this.setup(this.ctx, null, this.alpnList);
      } catch (e) {
        this.fail(e as Error);
        return;
      }
      this.cycle();
    }

    private maybeAutoStart(): void {
      if (this.conn || this.server || !this.ctx || this.destroyed || this.failed) return;
      if (this._parent && typeof this._parent.fd === 'number' && this._parent.fd < 0) return;
      this.start();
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

    private setup(baseCtx: Context, sniCtx: Context | null, alpn: Uint8Array | null): void {
      const cfgCtx = sniCtx ?? baseCtx;
      const min = sniCtx && (sniCtx.min !== TLS1_2 || sniCtx.max !== TLS1_3) ? sniCtx.min : baseCtx.min;
      const max = sniCtx && (sniCtx.min !== TLS1_2 || sniCtx.max !== TLS1_3) ? sniCtx.max : baseCtx.max;
      // Mbed TLS 4 speaks TLS 1.2 and 1.3 only.
      if (max < TLS1_2 || min > max) throw tlsReason('no protocols available');
      const lib = (this.lib = mbedtls(rt));
      const idCtx = this.keyCertCtx ?? (cfgCtx.chain.length && cfgCtx.key ? cfgCtx : baseCtx);
      // Match Node: an SNI context with its own cert/key or CA replaces the trust store; one setting neither keeps the server's.
      const trustCtx = sniCtx && (sniCtx.ownAnchors.length > 0 || sniCtx.chain.length > 0 || sniCtx.key !== null) ? sniCtx : baseCtx;
      const [chain, key] = idCtx.identity(lib);
      this.hasServerCert = !this.server || (chain !== 0 && key !== 0);
      const client = !this.server;
      const authmode = client || this.requestCert ? SSL.VERIFY_OPTIONAL : SSL.VERIFY_NONE;
      // WebAssembly has no AES instructions: ChaCha20-Poly1305 is a few times faster than AES-GCM here,
      // so it goes first when using defaults (explicit user cipher order is preserved).
      const all = (tls13: boolean): number[] => SUITES.map(([, , id]) => id).filter((id) => id < 0x1400 === tls13);
      const s13 = sniCtx && !sniCtx.suites13Default && sniCtx.suites13 ? sniCtx.suites13 : (baseCtx.suites13 ?? cfgCtx.suites13);
      const s12 = cfgCtx.suites ?? baseCtx.suites;
      const suites = [...(s13 ?? chachaFirst(all(true))), ...(s12 ?? chachaFirst(all(false))), 0];
      const groups = cfgCtx.groups ?? baseCtx.groups;
      const host = client && this.servername && !isIp(this.servername) ? this.servername : null;
      const args = [alpn, host, new Uint8Array(new Int32Array(suites).buffer), groups ? new Uint8Array(new Uint16Array([...groups, 0]).buffer) : null];
      const ptrs = args.map((a) => lib.put(a));
      // A server requesting client certs without a sessionIdContext cannot safely resume sessions.
      const allowResume = !this.server || !this.requestCert || baseCtx.hasSessionIdContext || !!sniCtx?.hasSessionIdContext;
      // A server's TLS 1.2 sessions go to the application's store when it listens for them.
      const flags = this.server && this.sessionCallbacks ? CONN_SESSION_CACHE : 0;
      const ptr = lib.x.nt_conn_new(this.server ? 1 : 0, authmode, min, max, trustCtx.trust(lib), chain, key, ptrs[0], alpn ? alpn.length : 0, ptrs[1], ptrs[2], ptrs[3], this.server && allowResume ? baseCtx.tickets(lib) : 0, flags);
      lib.free(...ptrs);
      if (!ptr) throw tlsError(lib, lib.x.nt_status(), 0);
      this.ctx = cfgCtx;
      this.idCtx = idCtx;
      this.trustCtx = trustCtx;
      const uniq = new Set([baseCtx, cfgCtx, idCtx, trustCtx]);
      this.acquiredCtxs = [...uniq];
      for (const c of this.acquiredCtxs) c.acquire();
      this.conn = new Conn(lib, ptr);
      // A session Mbed TLS cannot take is not offered: the handshake is a full one, as with OpenSSL.
      if (this.offered && !this.server) this.conn.setSession(this.offered.saved);
      if (this.offered && this.server && allowResume) this.conn.resume(this.offered.saved);
    }

    /**
     * The sessions Mbed TLS saved since the last look: a client's become its
     * session (getSession()) and 'session' events; a server's are TLS 1.2
     * sessions for the application's store ('newSession').
     */
    private takeSessions(): void {
      const saved = this.conn?.sessions() ?? [];
      // Mbed TLS 4 issues a TLS 1.3 NewSessionTicket on resumed handshakes too; OpenSSL/Node does not
      // fire 'session' or overwrite getSession() on an already-resumed client connection.
      if (!this.server && this.conn?.resumed()) return;
      const chain = this.chain.map((c) => c.raw);
      // When multiple TLS 1.3 tickets arrive in one read, nt_conn_ticket() only keeps the last;
      // align getTLSTicket() with each saved session as its 'session' callback runs.
      const lastTicket = !this.server && saved.length > 1 ? this.conn?.ticket() ?? null : null;
      const lastSaved = lastTicket ? saved[saved.length - 1] : null;
      const prefixLen =
        lastTicket && lastSaved && lastSaved.length >= lastTicket.length + 2 &&
        same(lastSaved.subarray(lastSaved.length - lastTicket.length), lastTicket) &&
        ((lastSaved[lastSaved.length - lastTicket.length - 2] << 8) | lastSaved[lastSaved.length - lastTicket.length - 1]) === lastTicket.length
          ? lastSaved.length - lastTicket.length
          : -1;
      try {
        for (let i = 0; i < saved.length; i++) {
          const id = this.server ? saved[i++] : new Uint8Array(0);
          if (i >= saved.length) break;
          const entry = saved[i];
          if (prefixLen >= 2 && entry.length >= prefixLen) {
            const len = (entry[prefixLen - 2] << 8) | entry[prefixLen - 1];
            this.currentTicket = prefixLen + len === entry.length ? entry.subarray(prefixLen) : null;
          } else {
            this.currentTicket = null;
          }
          const envelope = toBuffer(sessionEnvelope({ verify: this.verifyFlags, chain, saved: entry }));
          this.session = envelope;
          if (this.sessionCallbacks && typeof this.onnewsession === 'function') {
            const trackWait = this.server && !!(this[rt.symbols.owner_symbol] as AnyObject | undefined)?.server;
            if (trackWait) this.newSessionWait++;
            this.onnewsession(toBuffer(id), envelope);
          }
        }
      } finally {
        this.currentTicket = null;
      }
    }

    // --- the server's ClientHello ---

    private parseHello(): void {
      const hello = parseClientHello(concat(this.hello));
      if (hello === 'more') return;
      this.helloInfo = hello;
      this.servername = hello?.servername ?? null;
      if (hello?.servername) {
        const owner = this[rt.symbols.owner_symbol] as AnyObject | undefined;
        if (owner && owner.servername === null) owner.servername = hello.servername;
      }
      if (hello && this.sessionCallbacks && typeof this.onclienthello === 'function') {
        this.waiting = 'hello';
        const info = { sessionId: toBuffer(hello.sessionId), servername: hello.servername ?? '', tlsTicket: hello.ticket };
        rt.loop.setImmediate(() => {
          if (this.waiting !== 'hello' || this.destroyed || this.failed) return;
          this.onclienthello?.(info);
        });
        return;
      }
      this.afterHello();
    }

    private afterHello(): void {
      if (this.destroyed || this.failed) return;
      if (this.certCb && typeof this.oncertcb === 'function') {
        this.waiting = 'cert';
        const info = { servername: this.servername ?? '', OCSPRequest: !!this.helloInfo?.ocsp };
        rt.loop.setImmediate(() => {
          if (this.waiting !== 'cert' || this.destroyed || this.failed) return;
          this.oncertcb?.(info);
        });
        return;
      }
      this.serverSetup();
    }

    private serverSetup(): void {
      if (this.conn || this.failed || this.destroyed || !this.ctx) return;
      const sni = this.sni_context;
      if (sni && !contexts.has(sni as object)) {
        this.fail(err(TypeError, 'Invalid SNI context', 'ERR_TLS_INVALID_CONTEXT'));
        return;
      }
      const sniCtx = sni ? contextOf(sni) : null;
      let alpn = this.alpnList;
      if (this.alpnCb && this.helloInfo?.alpn) {
        const offered = this.helloInfo.alpn;
        const at = this.ALPNCallback(toBuffer(offered));
        if (this.destroyed || this.failed) return;
        // Nothing chosen: a list the client cannot match, so the handshake fails with no_application_protocol.
        alpn = at === undefined ? wireList(['\u0000']) : offered.slice(at, at + 1 + offered[at]);
      }
      try {
        this.setup(this.ctx, sniCtx, alpn);
      } catch (e) {
        this.fail(e as Error);
        return;
      }
      this.onhandshakestart?.(rt.host.now());
      if (this.destroyed || this.failed) return;
      const buffered = concat(this.hello);
      this.hello = [];
      this.onCipher(buffered);
    }

    // --- data from the socket ---

    private onParentRead(ab?: ArrayBuffer): void {
      const n = state[kReadBytesOrError];
      const prev = this.inParentRead;
      this.inParentRead = true;
      try {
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
      } finally {
        this.inParentRead = prev;
      }
    }

    private onCipher(data: Uint8Array): void {
      if (this.failed || this.destroyed || data.length === 0) return;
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
      if (!conn || this.failed || this.destroyed) return;
      if (!this.established) {
        const r = conn.handshake();
        if (r === SSL.WANT_READ || r === SSL.WANT_WRITE) {
          this.flush();
          return;
        }
        if (r !== 0) {
          this.flush();
          const e = this.server && !this.hasServerCert && r === -0x6e00
            ? tlsReason('no suitable signature algorithm')
            : tlsError(this.lib!, r, conn.alert());
          this.fail(e);
          return;
        }
        this.established = true;
        if (conn.resumed() && this.offered) {
          // No certificate in this handshake: the session's, as it was checked when it was made.
          this.resumedSession = true;
          this.verifyFlags = this.offered.verify;
          this.chain = this.offered.chain.map((d) => new Certificate(d));
          this.trusted = null;
          this.session = toBuffer(sessionEnvelope(this.offered));
        } else {
          this.resumedSession = false;
          this.verifyFlags = conn.verify();
          this.chain = conn.peer().map((d) => new Certificate(d));
          this.trusted = null;
          const trust = this.trustCtx ?? this.ctx;
          if (((this.verifyFlags & ~0x04) >>> 0) === 0 && this.chain.length && !trust?.allowPartialTrustChain) {
            const verified = this.trustedChain();
            const top = verified[verified.length - 1];
            if (!top.selfIssued || !trust?.hasSelfSignedAnchor(top)) {
              this.verifyFlags = (this.verifyFlags | VERIFY_PARTIAL_CHAIN) >>> 0;
            }
          }
        }
        const peerOrdered = this.orderedChain(false);
        for (let i = 0; i < peerOrdered.length - 1; i++) peerOrdered[i].issuerCert = peerOrdered[i + 1];
        this.takeSessions();
        // Run onhandshakedone before flushing Finished, matching OpenSSL/Node: if certificate
        // verification destroys the socket synchronously, Finished is not sent to the peer.
        this.onhandshakedone?.();
        if (!this.conn || this.failed || this.destroyed) return;
        this.flush();
        for (const w of this.queue.splice(0)) this.send(w.data, w.req);
        if (this.shutdownReq && this.newSessionWait === 0 && !this.waitingPrevWrites) {
          this.doShutdown(this.shutdownReq);
        }
      }
      this.readClear();
    }

    /**
     * Plaintext to the TLSSocket as it is decrypted, respecting readStart/readStop
     * backpressure so 'readable' and pause() do not overrun highWaterMark.
     */
    private readClear(): void {
      if (this.pendingPlain && this.wantRead && !this.ended && !this.failed && !this.destroyed) {
        const p = this.pendingPlain;
        this.pendingPlain = null;
        this.emit(p);
        if (this.inParentRead && rt.loop.hooks.ticksPending()) rt.call(rt.loop.hooks.ticks);
      }
      while (this.conn && !this.ended && !this.failed && !this.destroyed && this.wantRead && !this.pendingPlain) {
        let r: Uint8Array | number;
        if (this.peeked !== null) {
          r = this.peeked;
          this.peeked = null;
        } else {
          r = this.conn.read();
        }
        // TLS 1.3 tickets arrive after the handshake, before or immediately after the first data record.
        if (this.established) {
          this.takeSessions();
          if (typeof r !== 'number' && !this.server && !this.session && !this.checkedTickets && this.conn && !this.destroyed) {
            this.checkedTickets = true;
            const next = this.conn.read();
            this.takeSessions();
            if (next !== SSL.WANT_READ) this.peeked = next;
          }
        }
        if (typeof r !== 'number') {
          this.emit(r);
          // Match StreamBase::CallJSOnreadMethod (MakeCallback): drain nextTick between records so
          // 'readable' listeners calling read() once per event keep the buffer below highWaterMark.
          if (this.inParentRead && rt.loop.hooks.ticksPending()) rt.call(rt.loop.hooks.ticks);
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
      if (this.conn && !this.destroyed) this.flush();
    }

    private emit(data: Uint8Array): void {
      if (!this.userBuffer) {
        this.bytesRead += data.length;
        state[kReadBytesOrError] = data.length;
        state[kArrayBufferOffset] = 0;
        this.onread?.call(this, data.buffer as ArrayBuffer);
        return;
      }
      for (let at = 0; at < data.length; ) {
        if (!this.wantRead || this.destroyed || this.failed || this.ended) {
          this.pendingPlain = data.subarray(at);
          return;
        }
        const ub: Uint8Array | null = this.userBuffer;
        if (!ub) {
          const rest = data.slice(at);
          this.bytesRead += rest.length;
          state[kReadBytesOrError] = rest.length;
          state[kArrayBufferOffset] = 0;
          this.onread?.call(this, rest.buffer as ArrayBuffer);
          return;
        }
        const n = Math.min(data.length - at, ub.length);
        ub.set(data.subarray(at, at + n));
        at += n;
        this.bytesRead += n;
        state[kReadBytesOrError] = n;
        state[kArrayBufferOffset] = ub.byteOffset;
        const next: unknown = this.onread?.call(this, ub.buffer as ArrayBuffer);
        if (ArrayBuffer.isView(next)) this.userBuffer = new Uint8Array(next.buffer, next.byteOffset, next.byteLength);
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
      if (!out || !this._parent) return;
      if (this.waitingPrevWrites) {
        this.pendingOut.push(out);
        return;
      }
      this._parent.writeBuffer(null, out);
    }

    // --- writes from the TLSSocket ---

    private write(data: Uint8Array): number | AnyObject {
      state[kBytesWritten] = data.length;
      state[kLastWriteErr] = 0;
      if (!this.established) {
        this.maybeAutoStart();
        const req = new WriteWrap();
        this.queue.push({ data, req });
        state[kLastWriteWasAsync] = 1;
        return req;
      }
      return this.send(data, null);
    }

    /** Completes a TLS write request in the next pending phase, marking drain-flush re-entry. */
    private finishWrite(req: AnyObject, status: number): void {
      rt.loop.defer(() => {
        const prev = this.inDrainFlush;
        this.inDrainFlush = true;
        try {
          if (typeof req.oncomplete === 'function') req.oncomplete(status);
          else req.writeStatus = status;
        } finally {
          this.inDrainFlush = prev;
        }
      });
    }

    /** Encrypts and writes; `req` completes asynchronously as in Node's TLSWrap::DoWrite. */
    private send(data: Uint8Array, req: AnyObject | null): number | AnyObject {
      const conn = this.conn;
      const r = conn ? conn.write(data, this.maxSendFragment) : ECANCELED;
      if (r < 0) {
        const error = r === ECANCELED ? r : -32; /* EPIPE */
        if (req) this.finishWrite(req, error);
        return req ?? error;
      }
      this.bytesWritten += data.length;
      this.takeSessions();
      const out = conn!.out();
      state[kBytesWritten] = data.length;
      state[kLastWriteErr] = 0;
      if (this.waitingPrevWrites) {
        const mine = req ?? new WriteWrap();
        state[kLastWriteWasAsync] = 1;
        if (out) this.pendingOut.push(out);
        this.pendingOutReqs.push(mine);
        return mine;
      }
      const w = out && this._parent ? this._parent.writeBuffer(null, out) : 0;
      if (typeof w === 'number') {
        if (!req && this.inDrainFlush) {
          state[kLastWriteWasAsync] = 0;
          return w;
        }
        const mine = req ?? new WriteWrap();
        state[kLastWriteWasAsync] = 1;
        this.finishWrite(mine, w);
        return mine;
      }
      const mine = req ?? new WriteWrap();
      state[kLastWriteWasAsync] = 1;
      w.oncomplete = (status: number) => this.finishWrite(mine, status);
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
      if (!this.established && !this.eof && !this.failed && !this.destroyed) {
        this.maybeAutoStart();
        this.shutdownReq = req;
        return 0;
      }
      if ((this.newSessionWait > 0 || this.waitingPrevWrites) && !this.failed && !this.destroyed) {
        this.shutdownReq = req;
        return 0;
      }
      return this.doShutdown(req);
    }

    private doShutdown(req: AnyObject): number {
      this.shutdownReq = null;
      if (this.conn && this.established) {
        if (this.server) {
          this.conn.flushTickets();
          this.flush();
        }
        this.conn.closeNotify();
        this.flush();
      }
      return this._parent ? this._parent.shutdown(req) : 0;
    }

    // `reading` is lib/'s (an accessor on the handles that goes away with the socket's TLS state), as in Node.
    readStart(): number {
      this.wantRead = true;
      this.maybeAutoStart();
      if (this.established) this.readClear();
      return this._parent ? this._parent.readStart() : 0;
    }

    readStop(): number {
      this.wantRead = false;
      // The handshake goes on whether the TLSSocket reads or not.
      return this.established && this._parent ? this._parent.readStop() : 0;
    }

    reset(cb?: () => void): number {
      return this._parent?.reset ? this._parent.reset(cb) : 0;
    }

    destroySSL(): void {
      this.destroyed = true;
      this.waiting = null;
      this.pendingPlain = null;
      this.peeked = null;
      this.pendingOut = [];
      for (const w of this.queue.splice(0)) complete(rt, w.req, ECANCELED);
      for (const req of this.pendingOutReqs.splice(0)) complete(rt, req, ECANCELED);
      if (this.shutdownReq) {
        const req = this.shutdownReq;
        this.shutdownReq = null;
        complete(rt, req, ECANCELED, this, req);
      }
      if (this.conn) {
        this.conn.free();
        this.conn = null;
        for (const c of this.acquiredCtxs.splice(0)) c.release();
      }
    }

    // --- after the handshake ---

    /** The peer's chain completed from the trust anchors, walked once per chain this connection received. */
    private trustedChain(): Certificate[] {
      return (this.trusted ??= this.orderedChain(true));
    }

    /** Walks from the leaf along issuer links, deduplicating repeated certificates. */
    private orderedChain(completeFromTrust: boolean): Certificate[] {
      if (!this.chain.length) return [];
      const trust = completeFromTrust ? (this.trustCtx ?? this.ctx) : null;
      const out: Certificate[] = [this.chain[0]];
      let cur = this.chain[0];
      while (!selfSigned(rt, cur) && out.length < 10) {
        let next: Certificate | undefined;
        if (trust) {
          next = trust.issuerOf(cur, rt);
          if (!next) {
            const peerCandidates = this.chain.filter((c) => !out.some((x) => same(x.raw, c.raw)) && same(c.subjectRaw, cur.issuerRaw));
            next = peerCandidates.find((c) => signedBy(rt, cur, c)) ?? peerCandidates[0];
          }
        } else {
          next = this.chain.find((c) => !out.some((x) => same(x.raw, c.raw)) && same(c.subjectRaw, cur.issuerRaw));
        }
        if (!next || out.some((x) => same(x.raw, next.raw))) break;
        out.push(next);
        cur = next;
      }
      return out;
    }

    verifyError(): Error | null {
      const base = verifyError(this.verifyFlags, this.chain);
      if (!this.chain.length) return base;
      const trust = this.trustCtx ?? this.ctx;
      const verifiedChain = this.resumedSession ? this.orderedChain(false) : this.trustedChain();
      const blocked = blockedSpkis.get(rt);
      if (blocked && blocked.size > 0) {
        const toCheck = base ? new Set<Certificate>([...this.chain, ...verifiedChain]) : verifiedChain;
        for (const c of toCheck) {
          if (blocked.has(hexUpper(sha256(c.spki)))) {
            return Object.assign(new Error('certificate revoked'), { code: 'CERT_REVOKED' });
          }
        }
      }
      if (!base && !this.resumedSession && trust && trust.crls.length > 0) {
        const now = Date.now(); // wall clock: compare against CRL thisUpdate/nextUpdate timestamps
        for (let i = 0; i < verifiedChain.length; i++) {
          const c = verifiedChain[i];
          if (i > 0 && i === verifiedChain.length - 1 && c.selfIssued) continue;
          const matching = trust.crls.filter((crl) => same(crl.issuerRaw, c.issuerRaw));
          if (!matching.length) continue;
          const issuer = i + 1 < verifiedChain.length ? verifiedChain[i + 1] : c.selfIssued ? c : trust.issuerOf(c, rt);
          const serial = hexUpper(c.serial);
          for (const crl of matching) {
            if (!issuer || !crl.verifyWith(rt, issuer.publicKey())) {
              return Object.assign(new Error('CRL signature failure'), { code: 'CRL_SIGNATURE_FAILURE' });
            }
            if (crl.nextUpdate && now > crl.nextUpdate.getTime()) {
              return Object.assign(new Error('CRL has expired'), { code: 'CRL_HAS_EXPIRED' });
            }
            if (now < crl.thisUpdate.getTime()) {
              return Object.assign(new Error('CRL is not yet valid'), { code: 'CRL_NOT_YET_VALID' });
            }
            if (crl.revokedSerials.has(serial)) {
              return Object.assign(new Error('certificate revoked'), { code: 'CERT_REVOKED' });
            }
          }
        }
      }
      return base;
    }
    hasPeerCertificate(): boolean {
      return this.chain.length > 0;
    }
    getPeerCertificate(detailed?: boolean): AnyObject | null {
      if (!this.chain.length) return null;
      if (!detailed) return legacyObject(rt, this.chain[0], toBuffer);
      // The chain the peer sent, completed from the trust anchors; a self-signed root is its own issuer.
      const full = this.trustedChain();
      const objects = full.map((c) => legacyObject(rt, c, toBuffer));
      for (let i = 0; i < objects.length - 1; i++) objects[i].issuerCertificate = objects[i + 1];
      if (full[full.length - 1].selfIssued) objects[objects.length - 1].issuerCertificate = objects[objects.length - 1];
      return objects[0];
    }
    getCertificate(): AnyObject | null {
      const c = this.idCtx ?? this.keyCertCtx ?? this.ctx;
      return c?.chain.length ? legacyObject(rt, new Certificate(c.chain[0]), toBuffer) : null;
    }
    /** What InternalX509Certificate takes (x509.ts). */
    getPeerX509Certificate(): Certificate | undefined {
      return this.chain[0];
    }
    getX509Certificate(): Certificate | undefined {
      const c = this.idCtx ?? this.keyCertCtx ?? this.ctx;
      return c?.chain.length ? new Certificate(c.chain[0]) : undefined;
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
      if (this.session) return this.session;
      // In TLS 1.3, OpenSSL exposes a dummy, unresumable session immediately after the handshake
      // until NewSessionTicket arrives (openSession() ignores it, so passing it does a full handshake).
      if (!this.server && this.established && this.conn?.version() === 'TLSv1.3') {
        return toBuffer(new Uint8Array(SESSION_MAGIC));
      }
      return undefined;
    }
    isSessionReused(): boolean {
      return !!this.conn && this.established && this.conn.resumed();
    }
    getTLSTicket(): Uint8Array | undefined {
      const t = this.server || !this.established ? null : (this.currentTicket ?? this.conn?.ticket());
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
      throw Object.assign(new Error('error:1420410A:SSL routines:SSL_renegotiate:wrong ssl version'), {
        code: 'ERR_SSL_WRONG_SSL_VERSION',
        library: 'SSL routines',
        reason: 'wrong ssl version',
      });
    }
  }

  return {
    TLSWrap,
    wrap: (handle: AnyObject, context: unknown, isServer: boolean, hasActiveWriteFromPrevOwner?: boolean) =>
      new TLSWrap(handle, context, isServer, hasActiveWriteFromPrevOwner),
    HAVE_SSL_TRACE: 0,
  };
}
