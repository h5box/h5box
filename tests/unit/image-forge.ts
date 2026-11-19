// Images written as no box writes them now, for the tests of src/kernel/fs/image.ts: as versions 1
// and 2 were (CRC-32s), and as someone who can write a box's image cache would, to change what
// later boxes run (an index rewritten to match changed chunks, a chunk changed with its CRC-32 kept).

import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { HEADER_SIZE, crc32, decodeHeader, encodeHeader, type ImageIndex } from '../../src/kernel/fs/image.ts';

export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');

/** The image's digest: the SHA-256 of its header and index. */
export function digestOf(image: Uint8Array): string {
  const h = decodeHeader(image);
  return sha256(image.subarray(0, h.indexOffset + h.indexLength));
}

export function indexOf(image: Uint8Array): ImageIndex {
  const h = decodeHeader(image);
  return JSON.parse(inflateRawSync(image.subarray(h.indexOffset, h.indexOffset + h.indexLength)).toString());
}

/** The stored bytes of chunk `i`. */
export function chunkOf(image: Uint8Array, i: number): Uint8Array {
  const h = decodeHeader(image);
  const at = indexOf(image).chunks.slice(0, i).reduce((n, [len]) => n + len, h.dataOffset);
  return image.subarray(at, at + indexOf(image).chunks[i][0]);
}

/**
 * The image with its index changed by `change` and a header to match (version 3 unless
 * `version` says otherwise), its data region as it was.
 */
export function reindex(image: Uint8Array, change: (index: ImageIndex) => ImageIndex, version = 3): Uint8Array {
  const h = decodeHeader(image);
  const packed = deflateRawSync(JSON.stringify(change(indexOf(image))));
  const indexCheck = version === 3 ? createHash('sha256').update(packed).digest().readUInt32LE(0) : version === 2 ? crc32(packed) : 0;
  const header = encodeHeader(
    { indexCheck, indexOffset: HEADER_SIZE, indexLength: packed.length, dataOffset: HEADER_SIZE + packed.length, dataLength: h.dataLength },
    version,
  );
  return new Uint8Array(Buffer.concat([header, packed, image.subarray(h.dataOffset)]));
}

/** The image as versions 1 (a plain image) and 2 (a layer) were written: a CRC-32 per chunk, no digests below. */
export function asOldVersion(image: Uint8Array): Uint8Array {
  const { lower } = indexOf(image);
  return reindex(
    image,
    ({ lowerSha256: _, ...index }) => ({ ...index, chunks: index.chunks.map(([len], i) => [len, crc32(chunkOf(image, i))]) }),
    lower ? 2 : 1,
  );
}

/**
 * Sets bytes [at, at + 4) of `data` so that its CRC-32 is `target`: what anyone can do to a
 * chunk to keep the CRC-32 an index has for it. CRC-32 is affine over GF(2) (crc(a ^ b) =
 * crc(a) ^ crc(b) ^ crc(0)), so the 32 bits are what a 32 x 32 linear system gives.
 */
export function forgeCrc(data: Uint8Array, at: number, target: number): void {
  data.fill(0, at, at + 4);
  const zero = crc32(new Uint8Array(data.length));
  const probe = new Uint8Array(data.length);
  // What flipping each of the 32 bits does to the CRC, and which bits make that (m).
  const columns = Array.from({ length: 32 }, (_, j) => {
    probe[at + (j >> 3)] = 1 << (j & 7);
    const v = (crc32(probe) ^ zero) >>> 0;
    probe[at + (j >> 3)] = 0;
    return { v, m: (1 << j) >>> 0 };
  });
  const pivots: { bit: number; v: number; m: number }[] = [];
  for (let bit = 31; bit >= 0; bit--) {
    const k = columns.findIndex((c) => (c.v >>> bit) & 1);
    if (k < 0) continue;
    const [p] = columns.splice(k, 1);
    for (const c of [...columns, ...pivots]) {
      if (!((c.v >>> bit) & 1)) continue;
      c.v = (c.v ^ p.v) >>> 0;
      c.m = (c.m ^ p.m) >>> 0;
    }
    pivots.push({ bit, ...p });
  }
  let want = (crc32(data) ^ target) >>> 0;
  let bits = 0;
  for (const p of pivots) {
    if (!((want >>> p.bit) & 1)) continue;
    want = (want ^ p.v) >>> 0;
    bits = (bits ^ p.m) >>> 0;
  }
  if (want !== 0) throw new Error('no 4 bytes there give that CRC');
  for (let i = 0; i < 4; i++) data[at + i] = (bits >>> (8 * i)) & 0xff;
}

/**
 * A server of one file at /image.h5img, as scripts/serve.mjs serves images: Range requests,
 * and an ETag that follows the bytes. `sent` counts the responses and the bytes in them.
 */
export async function imageServer(): Promise<{ url: string; serve(bytes: Uint8Array): void; sent: { responses: number; bytes: number }; close(): Promise<void> }> {
  let body: Uint8Array = new Uint8Array(0);
  const sent = { responses: 0, bytes: 0 };
  const server = http.createServer((req, res) => {
    const etag = `"${sha256(body).slice(0, 16)}"`;
    res.setHeader('ETag', etag);
    sent.responses++;
    if (req.headers['if-none-match'] === etag) return void res.writeHead(304).end();
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!range) {
      sent.bytes += body.length;
      return void res.end(body);
    }
    const from = Number(range[1]);
    const to = Math.min(Number(range[2]), body.length - 1);
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${body.length}` });
    sent.bytes += to + 1 - from;
    res.end(body.subarray(from, to + 1));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/image.h5img`,
    serve: (bytes) => void (body = bytes),
    sent,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

// What v0.1.0 wrote (tools/mkimage.mjs and Snapshots.export of commit 0ce0fa1): a plain image of
// version 1 (/etc/conf "x=1\n", /usr/bin/tool: 300,000 bytes (i * 31) & 0xff) and a layer of version 2
// over it (/root/note.txt added, /etc/conf removed).
export const V010_PLAIN = Buffer.from(
  'iWg1aW1nDQoBAAAAAAAAADAAAAAAAAAAuwAAAAAAAADrAAAAAAAAAB0HAAAAAAAAjc7BasMwDAbgd/nPOliWbCd6jR2DD63j' +
    'srAthia9tOTdB03HLhtEukjwCf0PTCMMp1EdV62hT2M5X2SMJUhK4VQ5SKwVhPJ+mz/epnuF+ehZlbA8N3HOOX2BBTYMLNqT' +
    'eq9951Q006DJk8QuBBbufc6Ea2sr7IEZBhC+YBy7lAgrjJP7LUKBDTusazlsS5svOxbhrvsLLzAlNJjb8kb72W25Hn5xnubD' +
    'dm3t8yeOj/xPHHmNDaZbfvb2De3P06IQBgAA0Ny6edk2b7Zt17Jt27a9hS27lm3btm3juX845w9O97yBAUES5KvTe9aWy59i' +
    'ZKvaedLa068ipi/betTSw49CJy/aeND83bd+xs9bu9fMzZc+Rs9apdPENadeRkhXptXIJYcehkpWpNHAebtu/oiXp1bPGZsu' +
    'foiWpXLHCatPvgiftnTLEYsPPgiZtHDDAXN33vgeN3fNHtM3XngfNXOlDuNXnXgeLk2pFsMXHbgfIkmhBv3n7Lj+LU6uv7pP' +
    '23D+XZRMFduPW3n8WdjUJZsPW7j/XvDEBev3+2f7ta+xc9boNnX9ubd/BlZoN3bFsacBqUo0G7pg391giQrU6/v3tqtfYuWo' +
    '3nXK/2ffRM5Yvu2Y5UefhElZvOmQ//beCZowf90+s7de+Rwze7Uuk9edeR0pQ7k2o5cdefxHimJNBv+757a/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/' +
    'v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7//7/9f' +
    '7c8DEhgGAACw2rbdrrZtY6tt27ZtW6tt27Zt235H75IfZOCCfXcDxM9bq+eMbVe/RM9aqeOEdWffhE9bpuWIZUefBE9WpOGA' +
    '+Xvv/I6Xp2aP6VuvfI6WpWKH8WvPvA6XpnSL4UuPPA6WtHCD/vP23P4VN3eN7tO2XP4UNXOF9uPWnH4VNnWp5sOWHH4UNEmh' +
    '+v3m7r71M06u6t2mbr70MUqm8u3Grj71Mkyqks2GLj70MEjigvX6ztl180fsnNW6Ttl08UPkjP+1HbPq5IvQKUs0HbLo4IPA' +
    'iQrU7TN7543vsXJU7TJ544X3kTL822b0yhPPQ6Uo3mTw/wfuB0qYv07vWTuuf4uZvUrnSRvOv4uYvlzrUSuOPwuZvFjjQQv3' +
    '3wuYIF/tXjO3X/saI1vlThPXn3sbIV3ZViOXH3sa4p+ijQb6+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7' +
    '+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7' +
    '+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7+/v7//X/Pw==',
  'base64',
);
export const V010_LAYER = Buffer.from(
  'iWg1aW1nDQoCAAAAVmRsWzAAAAAAAAAA1wAAAAAAAAAHAQAAAAAAABwAAAAAAAAAbY/NasNADITfZc5L2H/J+xo9mj3YuzIN' +
    'ab0Qu6Q0+N1L6pQGGt2kmfkGXXGsSBApgXiowrX4MExCznMNIw92DFMkKJTXj/n0cvwSJBut8V5h2Te+iwtS31tWxuhIznba' +
    '5axwbm1FumJGAhTekUxkIoUVyZD+G4WC1O9GWct/bxe0J++IrT105tFe2jxB4YJktryp/fhT/Atx9gmETaBHzNxWOayf95Rz' +
    'hvlZyt5Sy/54Q9Jb3rLC6Vau8NYuckbqMVSvjXgJHdUyTq7GEhxRGMQEF0WQt29mcm9tIGEgYm94IGJlZm9yZSB2ZXJzaW9u' +
    'IDMK',
  'base64',
);
