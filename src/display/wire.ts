// The Wayland wire format: messages to and from a client, and the table of interfaces they are read by.
//
// A message is the object's id (u32), then the opcode (low 16 bits) and the message's size in bytes, header
// included (high 16 bits), then its arguments, each a multiple of 4 bytes, in the host's order (little-endian
// here): int, uint, fixed (24.8), object and new id are 4 bytes; a string is its length with the NUL (0: null)
// and its bytes padded to 4; an array is its length and its bytes padded to 4. A file descriptor takes no
// bytes: it comes in the connection's ancillary data, in the order of the arguments.

import type { FileHandle } from './host.ts';
import { ERR, PROTOCOL } from './protocol.ts';

/** The most bytes a message may have (libwayland's default). */
export const MAX_MESSAGE = 4096;

export interface Arg {
  type: 'i' | 'u' | 'f' | 's' | 'o' | 'n' | 'a' | 'h';
  nullable: boolean;
  /** For an object or a new id: its interface (null: any, or given by the message itself). */
  iface: string | null;
}

export interface Message {
  name: string;
  since: number;
  args: Arg[];
}

export interface Interface {
  name: string;
  version: number;
  requests: Message[];
  events: Message[];
  /** Event opcodes by name. */
  eventIndex: Map<string, number>;
}

function parse(text: string): Map<string, Interface> {
  const out = new Map<string, Interface>();
  let cur: Interface | null = null;
  for (const line of text.split('\n')) {
    const words = line.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    if (words[0] !== '>' && words[0] !== '<') {
      cur = { name: words[0], version: Number(words[1]), requests: [], events: [], eventIndex: new Map() };
      out.set(cur.name, cur);
      continue;
    }
    const [name, since] = words[1].split('@');
    const args = words.slice(2).map((w): Arg => {
      const nullable = w.startsWith('?');
      const [type, iface] = (nullable ? w.slice(1) : w).split(':');
      return { type: type as Arg['type'], nullable, iface: iface ?? null };
    });
    const message = { name, since: since ? Number(since) : 1, args };
    if (words[0] === '>') cur!.requests.push(message);
    else {
      cur!.eventIndex.set(name, cur!.events.length);
      cur!.events.push(message);
    }
  }
  return out;
}

export const INTERFACES = parse(PROTOCOL);

/** A request the client got wrong: the display posts it as wl_display.error and drops the client. */
export class ProtocolError extends Error {
  readonly object: number;
  readonly code: number;
  constructor(object: number, code: number, message: string) {
    super(message);
    this.object = object;
    this.code = code;
  }
}

/** A value of a decoded argument: numbers (fixed as a double), strings, arrays, descriptors; ids before they are looked up. */
export type Value = number | string | null | Uint8Array;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * The arguments of a message whose body is `body` (after the header), taking descriptors from `files` in order.
 * Throws ProtocolError (on `object`, wl_display's invalid_method) for a body that does not fit the message.
 */
export function decodeArgs(object: number, message: Message, body: DataView, files: FileHandle[]): Value[] {
  const out: Value[] = [];
  let p = 0;
  const bad = (why: string): never => {
    throw new ProtocolError(object, ERR.display.invalidMethod, `${message.name}: ${why}`);
  };
  const word = (): number => {
    if (p + 4 > body.byteLength) bad('message too short');
    const v = body.getUint32(p, true);
    p += 4;
    return v;
  };
  const bytes = (len: number): Uint8Array => {
    const padded = (len + 3) & ~3;
    if (len > body.byteLength - p || padded > body.byteLength - p) bad('message too short');
    const b = new Uint8Array(body.buffer, body.byteOffset + p, len);
    p += padded;
    return b;
  };
  for (const arg of message.args) {
    switch (arg.type) {
      case 'i':
        out.push(word() | 0);
        break;
      case 'u':
      case 'o':
      case 'n':
        out.push(word());
        break;
      case 'f':
        out.push((word() | 0) / 256);
        break;
      case 's': {
        const len = word();
        if (len === 0) {
          if (!arg.nullable) bad('null string');
          out.push(null);
          break;
        }
        const b = bytes(len);
        if (b[len - 1] !== 0) bad('string not terminated');
        out.push(decoder.decode(b.subarray(0, len - 1)));
        break;
      }
      case 'a':
        out.push(bytes(word()).slice());
        break;
      case 'h': {
        const fd = files.shift();
        if (fd === undefined) bad('file descriptor expected');
        out.push(fd!);
        break;
      }
    }
  }
  if (p !== body.byteLength) bad('message too long');
  return out;
}

/** Bytes of a string argument (with its NUL), or null for a null string. */
function stringBytes(s: string | null): Uint8Array | null {
  return s === null ? null : encoder.encode(s + '\0');
}

/**
 * Encodes event `opcode` of `object` with `args` (descriptors are collected in `files`, not written). Strings
 * longer than a message can hold are cut.
 */
export function encodeMessage(object: number, opcode: number, message: Message, args: unknown[], files: FileHandle[]): Uint8Array {
  const parts: (number | Uint8Array | null)[] = [];
  let size = 8;
  message.args.forEach((arg, i) => {
    const v = args[i];
    switch (arg.type) {
      case 's': {
        let b = stringBytes(v as string | null);
        if (b && b.byteLength > MAX_MESSAGE / 2) {
          b = b.slice(0, MAX_MESSAGE / 2);
          b[b.byteLength - 1] = 0;
        }
        parts.push(b);
        size += 4 + (b ? (b.byteLength + 3) & ~3 : 0);
        break;
      }
      case 'a': {
        const b = v as Uint8Array;
        parts.push(b);
        size += 4 + ((b.byteLength + 3) & ~3);
        break;
      }
      case 'h':
        files.push(v as FileHandle);
        break;
      case 'f':
        parts.push(Math.round((v as number) * 256) | 0);
        size += 4;
        break;
      default:
        parts.push((v as number) >>> 0);
        size += 4;
    }
  });
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, object, true);
  view.setUint32(4, (size << 16) | opcode, true);
  let p = 8;
  for (const part of parts) {
    if (part === null) {
      view.setUint32(p, 0, true);
      p += 4;
    } else if (typeof part === 'number') {
      view.setUint32(p, part >>> 0, true);
      p += 4;
    } else {
      view.setUint32(p, part.byteLength, true);
      out.set(part, p + 4);
      p += 4 + ((part.byteLength + 3) & ~3);
    }
  }
  return out;
}
