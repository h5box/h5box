// Wisp v1 packets (https://github.com/MercuryWorkshop/wisp-protocol): the
// framing of the kernel's network client (src/kernel/net/wisp.ts) and of the
// tunnel between a relay and a page that shares a port (src/portal/tunnel.ts).
//
// Every packet is one binary WebSocket message, `type u8 | stream id u32 LE | payload`:
//
//   CONNECT  0x01  stream type u8 (0x01 TCP, 0x02 UDP) | port u16 LE | host name (UTF-8)
//   DATA     0x02  bytes of the stream; on a UDP stream, one datagram
//   CONTINUE 0x03  u32: how many more DATA packets the receiver can buffer for the
//                  stream; the first, on stream 0, gives every stream's initial credit
//                  (never sent for UDP streams, which have no flow control)
//   CLOSE    0x04  reason u8

export const WISP_CONNECT = 0x01;
export const WISP_DATA = 0x02;
export const WISP_CONTINUE = 0x03;
export const WISP_CLOSE = 0x04;
export const WISP_INFO = 0x05;
export const WISP_TCP = 0x01;
export const WISP_UDP = 0x02;
/** Close reasons. */
export const WISP_UNSPECIFIED = 0x01;
export const WISP_VOLUNTARY = 0x02;
export const WISP_NETWORK_ERROR = 0x03;
export const WISP_INVALID = 0x41;
export const WISP_UNREACHABLE = 0x42;
export const WISP_REFUSED = 0x44;
export const WISP_BLOCKED = 0x48;
export const WISP_THROTTLED = 0x49;

export interface WispPacket {
  type: number;
  stream: number;
  payload: Uint8Array;
}

/** Encodes a packet (a fresh, unshared buffer, as WebSockets require). */
export function encodePacket(type: number, stream: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5 + payload.byteLength);
  out[0] = type;
  new DataView(out.buffer).setUint32(1, stream >>> 0, true);
  out.set(payload, 5);
  return out;
}

export function encodeConnect(stream: number, port: number, host: string, type = WISP_TCP): Uint8Array<ArrayBuffer> {
  const name = new TextEncoder().encode(host);
  const payload = new Uint8Array(3 + name.byteLength);
  payload[0] = type;
  payload[1] = port & 0xff;
  payload[2] = (port >> 8) & 0xff;
  payload.set(name, 3);
  return encodePacket(WISP_CONNECT, stream, payload);
}

export function encodeContinue(stream: number, credit: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, credit >>> 0, true);
  return encodePacket(WISP_CONTINUE, stream, payload);
}

export function encodeClose(stream: number, reason: number): Uint8Array<ArrayBuffer> {
  return encodePacket(WISP_CLOSE, stream, Uint8Array.of(reason));
}

export function decodePacket(bytes: Uint8Array): WispPacket | null {
  if (bytes.byteLength < 5) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { type: bytes[0], stream: view.getUint32(1, true), payload: bytes.subarray(5) };
}

/** The credit a CONTINUE payload gives, or null if it is too short. */
export function decodeContinue(payload: Uint8Array): number | null {
  return payload.byteLength < 4 ? null : new DataView(payload.buffer, payload.byteOffset).getUint32(0, true);
}

/** What a CONNECT payload asks for, or null if it is malformed. */
export function decodeConnect(payload: Uint8Array): { type: number; port: number; host: string } | null {
  if (payload.byteLength < 3) return null;
  try {
    const host = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(3));
    return { type: payload[0], port: payload[1] | (payload[2] << 8), host };
  } catch {
    return null;
  }
}

/** Normalizes the URL of a Wisp endpoint: ws: or wss: (http: and https: mean the same), ending in "/". */
export function wispUrl(url: string | URL, base?: string): string {
  const u = new URL(String(url), base);
  if (u.protocol === 'http:') u.protocol = 'ws:';
  else if (u.protocol === 'https:') u.protocol = 'wss:';
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') throw new TypeError(`a Wisp URL is ws: or wss:, not ${u.protocol}`);
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return u.href;
}
