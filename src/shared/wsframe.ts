// WebSocket frames (RFC 6455, 5.2): the portal's client (src/portal/websocket.ts)
// writes masked ones, the fetch network's server end (src/kernel/net/fetch.ts)
// writes plain ones and reads masked ones.

export const OP_CONTINUATION = 0;
export const OP_TEXT = 1;
export const OP_BINARY = 2;
export const OP_CLOSE = 8;
export const OP_PING = 9;
export const OP_PONG = 10;

/** A frame with FIN set; a client's is masked with a fresh key. */
export function encodeFrame(opcode: number, payload: Uint8Array, masked: boolean): Uint8Array<ArrayBuffer> {
  const n = payload.byteLength;
  const lengthBytes = n < 126 ? 0 : n < 65536 ? 2 : 8;
  const at = 2 + lengthBytes;
  const frame = new Uint8Array(at + (masked ? 4 : 0) + n);
  frame[0] = 0x80 | opcode;
  frame[1] = (masked ? 0x80 : 0) | (n < 126 ? n : n < 65536 ? 126 : 127);
  for (let i = 0, v = n; i < lengthBytes; i++, v = Math.floor(v / 256)) frame[1 + lengthBytes - i] = v % 256;
  if (!masked) {
    frame.set(payload, at);
    return frame;
  }
  const mask = crypto.getRandomValues(new Uint8Array(4));
  frame.set(mask, at);
  for (let i = 0; i < n; i++) frame[at + 4 + i] = payload[i] ^ mask[i & 3];
  return frame;
}

export interface Frame {
  fin: boolean;
  opcode: number;
  /** Unmasked. */
  payload: Uint8Array;
}

/**
 * The frame at the start of `buf` and its size; null until it is all there,
 * 'bad' for a frame a server must refuse from a client (unmasked, reserved
 * bits, a fragmented or long control frame, longer than `max`).
 */
export function parseClientFrame(buf: Uint8Array, max: number): { frame: Frame; size: number } | null | 'bad' {
  if (buf.byteLength < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const opcode = b0 & 0x0f;
  const fin = (b0 & 0x80) !== 0;
  let length = b1 & 0x7f;
  let at = 2;
  if (length >= 126) {
    const n = length === 126 ? 2 : 8;
    if (buf.byteLength < 2 + n) return null;
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + buf[2 + i];
    at += n;
  }
  if (b0 & 0x70 || !(b1 & 0x80) || (opcode >= 8 && (!fin || length > 125)) || length > max) return 'bad';
  if (buf.byteLength < at + 4 + length) return null;
  const mask = buf.subarray(at, at + 4);
  const payload = buf.slice(at + 4, at + 4 + length);
  for (let i = 0; i < length; i++) payload[i] ^= mask[i & 3];
  return { frame: { fin, opcode, payload }, size: at + 4 + length };
}
