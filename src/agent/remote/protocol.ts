// The wire format between a page that serves a box's tools (serve.ts) and
// the agent's server that uses them (client.ts). docs/agent-remote.md has
// the tables; this file is the reference.
//
// One connection (a WebSocket, or anything with the Transport interface)
// carries two kinds of messages:
//
// - Text: one JSON object, `{ "t": <type>, ... }` (Message).
// - Binary: a 6-byte header, then a payload (encodeFrame):
//     byte 0     kind: 1 PART (a piece of a JSON message), 2 DATA (bytes of a stream)
//     byte 1     flags: bit 0 END (the last piece of the message / the end of the stream)
//     bytes 2-5  id, unsigned 32-bit little-endian: PART, the message's number; DATA, the call's id
//
// A JSON message longer than the receiver's `frame` limit goes as PART
// frames instead, its UTF-8 text cut into pieces; the receiver joins them up
// to its `message` limit. A sender has one such message under way at a time
// (other frames may come between its pieces).
//
// DATA frames carry the bytes of a file (files.download from the page,
// files.upload to it). Each costs one credit: the receiver's `credit` limit
// is how many a sender may send ahead on a stream, and it grants more with
// `credit` messages as it takes them, so no side buffers more than that.

import { H5BoxError, isH5BoxError } from '../../api/link.ts';
import { ToolError, isToolError } from '../text.ts';

export const PROTOCOL = 'h5box-agent';
/** Protocol versions this code speaks. */
export const VERSIONS: readonly number[] = [1];

/** WebSocket close codes, and what they mean. */
export const CLOSE = {
  NORMAL: 1000,
  /** The other side broke the protocol (a malformed or oversized message). */
  PROTOCOL: 4400,
  /** The server refused the credential. */
  UNAUTHORIZED: 4401,
  /** No hello in time, or the other side went silent. */
  TIMEOUT: 4408,
  /** The same box connected again on another connection. */
  REPLACED: 4409,
  /** No protocol version in common. */
  VERSION: 4426,
} as const;

/** What a side accepts; each side sends its own in hello / welcome. */
export interface Limits {
  /** Bytes of one transport message. */
  frame: number;
  /** Bytes of one JSON message, put together from PART frames. */
  message: number;
  /** DATA frames the other side may send ahead on a stream. */
  credit: number;
}

export const DEFAULT_LIMITS: Limits = { frame: 64 * 1024, message: 32 << 20, credit: 32 };
/** Before the handshake: hello and welcome are single text frames this large at most. */
export const HANDSHAKE_LIMITS: Limits = { frame: 64 * 1024, message: 64 * 1024, credit: 0 };
const MIN_LIMITS: Limits = { frame: 4096, message: 64 * 1024, credit: 1 };

/** Limits the other side sent, checked: numbers no smaller than the least that works. */
export function checkLimits(l: unknown): Limits {
  const v = l as Partial<Limits> | null;
  const ok = (k: keyof Limits) => Number.isSafeInteger(v?.[k]) && (v![k] as number) >= MIN_LIMITS[k];
  if (!v || !ok('frame') || !ok('message') || !ok('credit')) throw new RemoteError('protocol', `bad limits ${JSON.stringify(l)}`);
  return { frame: v.frame!, message: v.message!, credit: v.credit! };
}

/**
 * What the server may do with a box, in groups of operations; the page
 * chooses (ServeOptions.allow.tools) and says in BoxInfo.tools. `audit`
 * (reading the box's audit record) and `display` (the desktop the user sees:
 * its pictures, pointer and keys, clipboard) only if the page names them: not
 * by default.
 */
export type ToolGroup = 'exec' | 'shell' | 'jobs' | 'read' | 'write' | 'search' | 'snapshot' | 'audit' | 'display';
export const TOOL_GROUPS: readonly ToolGroup[] = ['exec', 'shell', 'jobs', 'read', 'write', 'search', 'snapshot', 'audit', 'display'];
/** The groups a page allows unless it says (all but `audit` and `display`). */
export const DEFAULT_TOOL_GROUPS: readonly ToolGroup[] = TOOL_GROUPS.filter((g) => g !== 'audit' && g !== 'display');
/** Longest an audit.read waits for new events. */
export const AUDIT_WAIT_MAX_MS = 30000;

/** A box served on a connection. */
export interface BoxInfo {
  /** Names it on the connection (the page chooses; unique there). */
  name: string;
  /** Random, new for each serving: another value under the same name is another box (the page was reloaded). */
  instance: string;
  /** The groups of operations allowed. */
  tools: ToolGroup[];
  /** The box keeps an audit record: audit.note is recorded (reading it needs the `audit` group). Absent: no. */
  audit?: boolean;
  /** 'lite': a lite box (docs/lite.md), a shell emulated in the page, without jobs, checkpoints or an audit record. Absent: a full box. */
  mode?: 'lite';
  /** The page reads images for a model: files.read takes `image` and sends one's bytes as DATA. Absent: it does not (older, or images off). */
  images?: boolean;
}

/** An error as it crosses the connection. */
export interface WireError {
  /** tool: ToolError (meant for the model); box: H5BoxError (with code and errno); remote: RemoteError. */
  kind: 'tool' | 'box' | 'remote';
  code: string;
  message: string;
  errno?: number;
}

export type Message =
  // page → server, first message
  | { t: 'hello'; protocol: string; versions: number[]; credential?: string; boxes: BoxInfo[]; limits: Limits }
  // server → page, the answer to hello
  | { t: 'welcome'; version: number; limits: Limits }
  | { t: 'refused'; reason: string; versions?: number[] }
  // page → server: a box added, or gone for good
  | { t: 'box'; box: BoxInfo }
  | { t: 'gone'; box: string; reason: string }
  // server → page
  | { t: 'call'; id: number; box: string; op: string; args: Record<string, unknown>; stream?: boolean }
  | { t: 'cancel'; id: number }
  // page → server, about a call
  | { t: 'event'; id: number; stream: 'stdout' | 'stderr'; data: string; skipped?: number }
  | { t: 'result'; id: number; value: unknown }
  | { t: 'error'; id: number; error: WireError }
  // both ways
  | { t: 'credit'; id: number; n: number }
  | { t: 'ping' };

/** A failure of the connection or the protocol, not of the tool (`code` says which). */
export class RemoteError extends Error {
  /**
   * disconnected: the connection dropped (a call under way may or may not have run);
   * box_lost: the box is gone for good (the page was reloaded or closed it);
   * timeout, cancelled, busy, rate_limited, not_allowed, too_large, unknown_box, unknown_op, invalid, protocol,
   * unauthorized, version, closed, internal.
   */
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RemoteError';
    this.code = code;
  }
}

export function isRemoteError(err: unknown, code?: string): err is RemoteError {
  const ok = err instanceof RemoteError || (err instanceof Error && err.name === 'RemoteError' && typeof (err as RemoteError).code === 'string');
  return ok && (code === undefined || (err as RemoteError).code === code);
}

export function toWire(err: unknown): WireError {
  if (isToolError(err)) return { kind: 'tool', code: 'tool', message: err.message };
  if (isH5BoxError(err)) return { kind: 'box', code: err.code, errno: err.errno, message: err.message };
  if (isRemoteError(err)) return { kind: 'remote', code: err.code, message: err.message };
  return { kind: 'remote', code: 'internal', message: String((err as Error)?.message ?? err) };
}

export function fromWire(e: WireError): Error {
  const message = String(e?.message ?? 'unknown error');
  if (e?.kind === 'tool') return new ToolError(message);
  if (e?.kind === 'box') return new H5BoxError(message, Number.isInteger(e.errno) ? e.errno : 5);
  return new RemoteError(typeof e?.code === 'string' ? e.code : 'internal', message);
}

// --- binary frames ------------------------------------------------------------------

export const PART = 1;
export const DATA = 2;
export const HEADER = 6;

export function encodeFrame(kind: number, id: number, end: boolean, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER + payload.byteLength);
  out[0] = kind;
  out[1] = end ? 1 : 0;
  new DataView(out.buffer).setUint32(2, id, true);
  out.set(payload, HEADER);
  return out;
}

export function decodeFrame(bytes: Uint8Array): { kind: number; id: number; end: boolean; payload: Uint8Array } {
  if (bytes.byteLength < HEADER) throw new RemoteError('protocol', 'a binary frame shorter than its header');
  const kind = bytes[0];
  if (kind !== PART && kind !== DATA) throw new RemoteError('protocol', `unknown binary frame kind ${kind}`);
  const id = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2, true);
  return { kind, id, end: (bytes[1] & 1) === 1, payload: bytes.subarray(HEADER) };
}

// --- helpers ------------------------------------------------------------------------

/** Bytes of `s` in UTF-8. */
export function utf8Length(s: string): number {
  let n = s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x80) n += c >= 0x800 && (c < 0xd800 || c > 0xdfff) ? 2 : 1;
  }
  return n;
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.byteLength; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Bytes on the wire inside JSON: `{ "b64": "<base64>" }`. */
export interface WireBytes {
  b64: string;
}

export function bytesArg(v: unknown): Uint8Array | string | undefined {
  if (v === undefined || v === null || typeof v === 'string') return v ?? undefined;
  if (typeof (v as WireBytes).b64 === 'string') return fromBase64((v as WireBytes).b64);
  throw new RemoteError('invalid', 'bytes must be a string or { b64 }');
}
