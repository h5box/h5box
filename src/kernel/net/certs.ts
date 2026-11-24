// Certificates for the fetch network's TLS termination (fetch.ts).
//
// Each boot makes its own certificate authority with WebCrypto: an ECDSA
// P-256 key that cannot be exported, so it lives in this worker's memory and
// nowhere else, never in the box, never on disk. The box trusts its
// certificate (fetch.ts writes it under /run, which no snapshot keeps), and
// gets a leaf certificate signed by it for every server name a program
// connects to. Programs in the box can read the leaf keys: they are root
// there anyway, and nothing outside the box trusts this authority.
//
// X.509 is written here as DER (RFC 5280): the few fields a TLS client checks.

const OID = {
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  ecdsaSha256: '1.2.840.10045.4.3.2',
  subjectKeyId: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  authorityKeyId: '2.5.29.35',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
};

const ORG = 'h5box fetch network';
const DAY_MS = 24 * 3600 * 1000;
const EC = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;

// --- DER ------------------------------------------------------------------------------------

function cat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function tlv(tag: number, ...content: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const body = cat(content);
  const n = body.byteLength;
  const len = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 255] : [0x83, n >> 16, (n >> 8) & 255, n & 255];
  return cat([new Uint8Array([tag, ...len]), body]);
}

const seq = (...c: Uint8Array[]): Uint8Array<ArrayBuffer> => tlv(0x30, ...c);
const set = (...c: Uint8Array[]): Uint8Array<ArrayBuffer> => tlv(0x31, ...c);
const octets = (b: Uint8Array): Uint8Array<ArrayBuffer> => tlv(0x04, b);
const bits = (b: Uint8Array, unused = 0): Uint8Array<ArrayBuffer> => tlv(0x03, new Uint8Array([unused]), b);
const utf8 = (s: string): Uint8Array<ArrayBuffer> => tlv(0x0c, new TextEncoder().encode(s));
const explicit = (n: number, ...c: Uint8Array[]): Uint8Array<ArrayBuffer> => tlv(0xa0 + n, ...c);
const TRUE = new Uint8Array([0x01, 0x01, 0xff]);

/** A non-negative INTEGER from big-endian bytes. */
function uint(b: Uint8Array): Uint8Array<ArrayBuffer> {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  const v = b.subarray(i);
  return tlv(0x02, v[0] & 0x80 ? cat([new Uint8Array([0]), v]) : v);
}

function oid(dotted: string): Uint8Array<ArrayBuffer> {
  const n = dotted.split('.').map(Number);
  const out = [n[0] * 40 + n[1]];
  for (const v of n.slice(2)) {
    const b = [v & 0x7f];
    for (let x = v >>> 7; x > 0; x >>>= 7) b.unshift(0x80 | (x & 0x7f));
    out.push(...b);
  }
  return tlv(0x06, new Uint8Array(out));
}

function time(ms: number): Uint8Array<ArrayBuffer> {
  const d = new Date(ms);
  const p = (v: number): string => String(v).padStart(2, '0');
  const s = `${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return tlv(0x17, new TextEncoder().encode(s));
}

/** One RDN per attribute, as OpenSSL writes them. */
const rdns = (cn: string): Uint8Array[] => [
  set(seq(oid(OID.commonName), utf8(cn))),
  set(seq(oid(OID.organization), utf8(ORG))),
];

const extension = (id: string, critical: boolean, value: Uint8Array): Uint8Array<ArrayBuffer> =>
  seq(oid(id), ...(critical ? [TRUE] : []), octets(value));

function ipv4(s: string): Uint8Array | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((v) => v < 256) ? new Uint8Array(b) : null;
}

/** ECDSA's IEEE P1363 signature (r ‖ s), as WebCrypto gives it, in DER. */
function derSignature(sig: Uint8Array): Uint8Array<ArrayBuffer> {
  const half = sig.byteLength / 2;
  return seq(uint(sig.subarray(0, half)), uint(sig.subarray(half)));
}

function pem(label: string, der: Uint8Array): string {
  let b64 = '';
  for (let i = 0; i < der.byteLength; i += 0x8000) b64 += String.fromCharCode(...der.subarray(i, i + 0x8000));
  b64 = btoa(b64);
  return `-----BEGIN ${label}-----\n${b64.replace(/.{1,64}/g, '$&\n')}-----END ${label}-----\n`;
}

// --- certificates ---------------------------------------------------------------------------

/** A certificate and its key, both PEM. */
export interface Issued {
  cert: string;
  key: string;
}

/** The key identifier of a public key: SHA-1 of its bits (RFC 5280, 4.2.1.2, method 1). */
async function keyId(subtle: SubtleCrypto, spki: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  // An EC SubjectPublicKeyInfo ends with the BIT STRING of the point, 65 bytes for P-256.
  return new Uint8Array(await subtle.digest('SHA-1', spki.subarray(spki.byteLength - 65)));
}

export class CertAuthority {
  /** The authority's certificate, PEM. */
  readonly cert: string;
  /** OpenSSL's hash of the authority's name: the file name in a CA directory is "<hash>.0". */
  readonly hash: string;
  private readonly subtle: SubtleCrypto;
  private readonly key: CryptoKey;
  private readonly name: Uint8Array;
  private readonly id: Uint8Array;
  private readonly issued = new Map<string, Promise<Issued>>();

  private constructor(subtle: SubtleCrypto, key: CryptoKey, name: Uint8Array, id: Uint8Array, cert: string, hash: string) {
    this.subtle = subtle;
    this.key = key;
    this.name = name;
    this.id = id;
    this.cert = cert;
    this.hash = hash;
  }

  /** A new authority, valid from a day ago for ten years; its private key cannot be exported. */
  static async create(subtle: SubtleCrypto = crypto.subtle): Promise<CertAuthority> {
    const pair = (await subtle.generateKey(EC, false, ['sign', 'verify'])) as CryptoKeyPair;
    const spki = new Uint8Array(await subtle.exportKey('spki', pair.publicKey));
    const id = await keyId(subtle, spki);
    // A name of its own per boot: two boxes' authorities are never confused.
    const tag = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, '0')).join('');
    const cn = `h5box fetch ca ${tag}`;
    const parts = rdns(cn);
    const name = seq(...parts);
    const now = Date.now(); // wall clock: a certificate's validity
    const der = await signCert(subtle, pair.privateKey, {
      issuer: name,
      subject: name,
      spki,
      notBefore: now - DAY_MS,
      notAfter: now + 3650 * DAY_MS,
      extensions: [
        extension(OID.basicConstraints, true, seq(TRUE)),
        // keyCertSign and cRLSign: bits 5 and 6.
        extension(OID.keyUsage, true, bits(new Uint8Array([0x06]), 1)),
        extension(OID.subjectKeyId, false, octets(id)),
      ],
    });
    // OpenSSL's canonical name is the RDNs without the outer SEQUENCE; the values are already lower case.
    const digest = new Uint8Array(await subtle.digest('SHA-1', cat(parts)));
    const hash = [3, 2, 1, 0].map((i) => digest[i].toString(16).padStart(2, '0')).join('');
    return new CertAuthority(subtle, pair.privateKey, name, id, pem('CERTIFICATE', der), hash);
  }

  /** A server certificate for `name` (a DNS name or an IPv4 address), made once per name. */
  issue(name: string): Promise<Issued> {
    let issued = this.issued.get(name);
    if (!issued) {
      issued = this.make(name);
      this.issued.set(name, issued);
      issued.catch(() => this.issued.delete(name));
    }
    return issued;
  }

  private async make(name: string): Promise<Issued> {
    const subtle = this.subtle;
    const pair = (await subtle.generateKey(EC, true, ['sign', 'verify'])) as CryptoKeyPair;
    const spki = new Uint8Array(await subtle.exportKey('spki', pair.publicKey));
    const ip = ipv4(name);
    const san = ip ? tlv(0x87, ip) : tlv(0x82, new TextEncoder().encode(name));
    const now = Date.now(); // wall clock: a certificate's validity
    const der = await signCert(subtle, this.key, {
      issuer: this.name,
      subject: seq(...rdns(name.slice(0, 64))),
      spki,
      notBefore: now - DAY_MS,
      notAfter: now + 365 * DAY_MS,
      extensions: [
        extension(OID.basicConstraints, true, seq()),
        // digitalSignature: bit 0.
        extension(OID.keyUsage, true, bits(new Uint8Array([0x80]), 7)),
        extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
        extension(OID.subjectAltName, false, seq(san)),
        extension(OID.subjectKeyId, false, octets(await keyId(subtle, spki))),
        extension(OID.authorityKeyId, false, seq(tlv(0x80, this.id))),
      ],
    });
    const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey));
    return { cert: pem('CERTIFICATE', der), key: pem('PRIVATE KEY', pkcs8) };
  }
}

interface CertFields {
  issuer: Uint8Array;
  subject: Uint8Array;
  spki: Uint8Array<ArrayBuffer>;
  notBefore: number;
  notAfter: number;
  extensions: Uint8Array[];
}

async function signCert(subtle: SubtleCrypto, key: CryptoKey, f: CertFields): Promise<Uint8Array<ArrayBuffer>> {
  const serial = crypto.getRandomValues(new Uint8Array(16));
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const alg = seq(oid(OID.ecdsaSha256));
  const tbs = seq(
    explicit(0, uint(new Uint8Array([2]))),
    uint(serial),
    alg,
    f.issuer,
    seq(time(f.notBefore), time(f.notAfter)),
    f.subject,
    f.spki,
    explicit(3, seq(...f.extensions)),
  );
  const sig = new Uint8Array(await subtle.sign(SIGN, key, tbs));
  return seq(tbs, alg, bits(derSignature(sig)));
}
