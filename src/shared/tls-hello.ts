// The ClientHello that opens a TLS connection: what a server learns from it
// before the handshake (the server name, the protocols offered). Node's TLS
// server (src/nodejs/bindings/tls.ts) and the fetch network's TLS
// termination (src/kernel/net/fetch.ts) read it.

export interface Hello {
  servername: string | null;
  /** The client's protocol list, in its wire format. */
  alpn: Uint8Array | null;
  sessionId: Uint8Array;
  ticket: boolean;
  ocsp: boolean;
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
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
    if (type === 0 && data.length > 5 && data[2] === 0) hello.servername = String.fromCharCode(...data.subarray(5, 5 + ((data[3] << 8) | data[4])));
    else if (type === 16 && data.length > 2) hello.alpn = data.slice(2, 2 + ((data[0] << 8) | data[1]));
    else if (type === 5) hello.ocsp = true;
    else if (type === 35) hello.ticket = len > 0;
    p += 4 + len;
  }
  return hello;
}
