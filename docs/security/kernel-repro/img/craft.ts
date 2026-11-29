// Hand-made .h5img images (version 3), as image.ts reads them, with whatever index and data the caller wants.
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

export const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

/** `indexText`: the JSON of the index (any text); `pad`: bytes of whitespace appended to it before deflating. */
export function buildImage(indexText: string, data: Uint8Array, pad = 0): { bytes: Uint8Array; sha256: string; indexStored: number } {
  let text = Buffer.from(indexText, 'utf8');
  if (pad > 0) text = Buffer.concat([text, Buffer.alloc(pad, 0x20)]);
  const stored = deflateRawSync(text, { level: 9 });
  const indexCheck = createHash('sha256').update(stored).digest().readUInt32LE(0);
  const header = Buffer.alloc(48);
  Buffer.from([0x89, 0x68, 0x35, 0x69, 0x6d, 0x67, 0x0d, 0x0a]).copy(header);
  header.writeUInt32LE(3, 8);
  header.writeUInt32LE(indexCheck, 12);
  header.writeBigUInt64LE(48n, 16);
  header.writeBigUInt64LE(BigInt(stored.length), 24);
  header.writeBigUInt64LE(BigInt(48 + stored.length), 32);
  header.writeBigUInt64LE(BigInt(data.length), 40);
  const head = Buffer.concat([header, stored]);
  const bytes = new Uint8Array(Buffer.concat([head, Buffer.from(data.buffer, data.byteOffset, data.byteLength)]));
  return { bytes, sha256: sha(head), indexStored: stored.length };
}

/** One chunk of `raw`, deflated (as the kernel stores a chunk that deflates smaller). */
export function chunk(raw: Uint8Array): { stored: Uint8Array; entry: [number, string] } {
  const stored = new Uint8Array(deflateRawSync(raw, { level: 9 }));
  return { stored, entry: [stored.length, sha(stored)] };
}

export const DIR = 0o040755;
export const REG = 0o100644;
