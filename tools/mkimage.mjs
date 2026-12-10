#!/usr/bin/env node
// Builds a root filesystem image (*.h5img; the format is described in
// src/kernel/fs/image.ts) from host directories and/or a list of entries.
// The same input gives the same bytes (with the same zlib). It writes
// version 3, a whole tree; layers are snapshots, which boxes export
// themselves (docs/snapshots.md). It prints the image's digest, the SHA-256
// of its header and index, which pins every byte of it (boot({ rootfsSha256 })).
//
// Usage: node tools/mkimage.mjs <out.h5img> [<hostdir>[:<guest dir>]]... [--entries <list.json>]
//          [--chunk-size <KiB>] [--mtime <seconds>] [--keep-owners]
//        node tools/mkimage.mjs --check [--sha256 <hex>] <image.h5img>...
//
// --check reads images of any version as a box does, every chunk against its
// SHA-256 (versions 1 and 2: its CRC-32), tells what each holds and prints
// its digest; with --sha256, the image must have that digest, as a box given
// it checks. It exits 1 if one is damaged or not the one pinned.
//
// A list entry is { path, type, mode, uid, gid, mtime (ms), data | source, target, rdev } with
// type file (data: a string, or source: a host file), dir, symlink (target), link (a hard link
// to the entry at target), char, block (rdev) or fifo. Later entries replace earlier ones at the
// same path; a directory entry only updates the attributes of a directory that is there.
// --mtime (default: $SOURCE_DATE_EPOCH) gives every entry that time.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { BytesSource, DEFAULT_CHUNK_SIZE, HEADER_SIZE, IMAGE_VERSION, MAX_CHUNK_SIZE, encodeHeader, openImage } from '../src/kernel/fs/image.ts';
import { decodeOsBytes } from '../src/shared/codec.ts';
import { isWasm, prepareModule } from '../src/wasm/module.ts';

const SLASH = Buffer.from('/');

const TYPE_BITS = {
  file: 0o100000,
  dir: 0o040000,
  symlink: 0o120000,
  char: 0o020000,
  block: 0o060000,
  fifo: 0o010000,
};
const DEFAULT_MODE = { file: 0o644, dir: 0o755, symlink: 0o777, char: 0o600, block: 0o600, fifo: 0o644 };

/** Lists a host directory as image entries under `guestDir`. Hard links stay hard links. */
export function entriesFromDirectory(hostDir, guestDir = '/', { mtime, keepOwners = false } = {}) {
  const entries = [];
  const seen = new Map(); // dev:ino -> guest path, for files with several links
  const visit = (host, guest) => {
    const st = fs.lstatSync(host);
    const base = {
      path: guest,
      mode: st.mode & 0o7777,
      uid: keepOwners ? st.uid : 0,
      gid: keepOwners ? st.gid : 0,
      mtime: mtime ?? Math.floor(st.mtimeMs),
    };
    if (st.isDirectory()) {
      entries.push({ ...base, type: 'dir' });
      // Host paths as bytes: a name that is not UTF-8 goes into the image as itself (PEP 383 escapes, shared/codec.ts).
      const names = fs.readdirSync(host, { encoding: 'buffer' }).map((raw) => ({ raw, name: decodeOsBytes(raw) }));
      for (const { raw, name } of names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        visit(Buffer.concat([host, SLASH, raw]), guest === '/' ? `/${name}` : `${guest}/${name}`);
      }
    } else if (st.isSymbolicLink()) {
      entries.push({ ...base, type: 'symlink', target: decodeOsBytes(fs.readlinkSync(host, { encoding: 'buffer' })) });
    } else if (st.isFile()) {
      const key = `${st.dev}:${st.ino}`;
      if (st.nlink > 1 && seen.has(key)) entries.push({ path: guest, type: 'link', target: seen.get(key) });
      else entries.push({ ...base, type: 'file', source: host });
      seen.set(key, seen.get(key) ?? guest);
    } else if (st.isCharacterDevice() || st.isBlockDevice()) {
      entries.push({ ...base, type: st.isCharacterDevice() ? 'char' : 'block', rdev: st.rdev });
    } else if (st.isFIFO()) {
      entries.push({ ...base, type: 'fifo' });
    }
    // Sockets only mean something while their server runs.
  };
  visit(Buffer.from(path.resolve(hostDir)), normalize(guestDir));
  return entries;
}

/** Splits `<host dir>[:<guest dir>]` as the command lines take it, at the first colon: { from, to } (to: / when left out). */
export function splitDirSpec(spec) {
  const colon = spec.indexOf(':');
  return colon < 0 ? { from: spec, to: '/' } : { from: spec.slice(0, colon), to: spec.slice(colon + 1) };
}

function normalize(p) {
  if (typeof p !== 'string' || !p.startsWith('/')) throw new Error(`not an absolute path: ${p}`);
  const parts = p.split('/').filter((s) => s !== '' && s !== '.');
  if (parts.includes('..')) throw new Error(`path with "..": ${p}`);
  return '/' + parts.join('/');
}

const newDir = (mode, mtime) => ({ type: 'dir', mode, uid: 0, gid: 0, mtime, children: new Map() });

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes);

/**
 * Builds an image. Returns its bytes and figures about it:
 * { image, id, sha256 (its digest), entries, files, size (file contents), stored (contents after dedup), chunks }.
 * Its chunks are deflated at zlib's `level` (9; 0 stores them as they are: quick, for an image looked into once).
 */
export function buildImage({ entries = [], chunkSize = DEFAULT_CHUNK_SIZE, mtime = 0, level = 9, first = [], colocate = [] } = {}) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 4096 || chunkSize > MAX_CHUNK_SIZE) throw new Error(`bad chunk size ${chunkSize}`);

  // 1. The tree. A directory maps names to directories or inodes; hard links share an inode.
  const root = newDir(0o755, mtime);
  const lookup = (p) => {
    let node = root;
    for (const name of p.split('/').filter(Boolean)) {
      node = node.type === 'dir' ? node.children.get(name) : undefined;
      if (!node) return undefined;
    }
    return node;
  };
  const links = [];
  for (const e of entries) {
    const p = normalize(e.path);
    const type = e.type ?? 'file';
    const names = p.split('/').filter(Boolean);
    let dir = root;
    for (const name of names.slice(0, -1)) {
      let next = dir.children.get(name);
      if (!next) dir.children.set(name, (next = newDir(0o755, mtime)));
      if (next.type !== 'dir') throw new Error(`${p}: ${name} is not a directory`);
      dir = next;
    }
    const name = names[names.length - 1];
    const existing = name === undefined ? root : dir.children.get(name);
    if (type === 'link') {
      links.push({ dir, name, target: normalize(e.target), path: p });
      continue;
    }
    if (!(type in TYPE_BITS)) throw new Error(`${p}: unknown type ${type}`);
    const attrs = {
      type,
      mode: (e.mode ?? DEFAULT_MODE[type]) & 0o7777,
      uid: e.uid ?? 0,
      gid: e.gid ?? 0,
      mtime: Math.floor(e.mtime ?? mtime),
    };
    if (type === 'dir' && existing?.type === 'dir') {
      Object.assign(existing, attrs);
      continue;
    }
    if (name === undefined) throw new Error('the root must be a directory');
    const node = { ...attrs };
    if (type === 'dir') node.children = new Map();
    else if (type === 'file') {
      if (e.data === undefined && e.source === undefined) throw new Error(`${p}: no data or source`);
      node.data = e.data;
      node.source = e.source;
      if (e.prepareWasm) node.prepareWasm = true;
    } else if (type === 'symlink') {
      if (!e.target) throw new Error(`${p}: no target`);
      node.target = e.target;
    } else if (type === 'char' || type === 'block') node.rdev = e.rdev ?? 0;
    dir.children.set(name, node);
  }
  for (const l of links) {
    const target = lookup(l.target);
    if (!target || target.type === 'dir') throw new Error(`${l.path}: cannot link to ${l.target}`);
    l.dir.children.set(l.name, target);
  }

  // 2. The content stream: each directory's files next to each other, then its subdirectories.
  const sorted = (dir) => [...dir.children.keys()].sort();
  const parts = [];
  const offsets = new Map(); // content hash -> offset: identical files are stored once
  let size = 0;
  let total = 0;
  const place = (node) => {
    if (node.type !== 'file' || node.offset !== undefined) return;
    const raw = node.source !== undefined ? fs.readFileSync(node.source) : node.data;
    let data =
      typeof raw === 'string'
        ? Buffer.from(raw)
        : Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (node.prepareWasm && isWasm(data)) {
      try {
        const prepared = prepareModule(data).bytes;
        data = Buffer.isBuffer(prepared) ? prepared : Buffer.from(prepared.buffer, prepared.byteOffset, prepared.byteLength);
      } catch {
        // Keep raw bytes if the module is malformed or unsupported.
      }
    }
    node.size = data.length;
    total += data.length;
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    if (!offsets.has(hash)) {
      offsets.set(hash, size);
      parts.push(data);
      size += data.length;
    }
    node.offset = offsets.get(hash);
  };
  const layOut = (dir) => {
    const names = sorted(dir);
    for (const name of names) place(dir.children.get(name));
    for (const name of names) if (dir.children.get(name).type === 'dir') layOut(dir.children.get(name));
  };
  // `first`: these paths lead the stream, in this order (a directory: laid out as below); what they take is `warm`.
  for (const f of first) {
    const node = lookup(normalize(f));
    if (!node) throw new Error(`first: ${f} is not in the image`);
    if (node.type === 'dir') layOut(node);
    else place(node);
  }
  const warm = size;
  // `colocate`: directories/files laid out contiguously right after `warm` (not eagerly warmed on mount),
  // before tree-order dedup can scatter shared files (e.g. /usr/share/fonts/dejavu vs matplotlib fonts).
  for (const c of colocate) {
    const node = lookup(normalize(c));
    if (!node) continue;
    if (node.type === 'dir') layOut(node);
    else place(node);
  }
  layOut(root);

  // 3. Chunks: each deflated on its own, or stored as is when that is not smaller.
  const content = Buffer.concat(parts, size);
  const chunks = [];
  const stored = [];
  for (let at = 0; at < size; at += chunkSize) {
    const raw = content.subarray(at, Math.min(size, at + chunkSize));
    const packed = zlib.deflateRawSync(raw, { level });
    const chunk = packed.length < raw.length ? packed : raw;
    chunks.push([chunk.length, sha256(chunk).digest('hex')]);
    stored.push(chunk);
  }
  const data = Buffer.concat(stored);

  // 4. The index. An inode with several names gets a key; its first name carries the attributes.
  const nameCount = new Map();
  const count = (dir) => {
    for (const node of dir.children.values()) {
      nameCount.set(node, (nameCount.get(node) ?? 0) + 1);
      if (node.type === 'dir') count(node);
    }
  };
  count(root);
  const keys = new Map();
  let entryCount = 0;
  let fileCount = 0;
  const emit = (name, node) => {
    const e = { n: name };
    if (nameCount.get(node) > 1) {
      if (keys.has(node)) return { n: name, i: keys.get(node) };
      keys.set(node, keys.size);
      e.i = keys.get(node);
    }
    e.m = TYPE_BITS[node.type] | node.mode;
    if (node.uid) e.u = node.uid;
    if (node.gid) e.g = node.gid;
    e.t = node.mtime;
    if (node.type === 'file') {
      e.s = node.size;
      e.o = node.offset;
      fileCount++;
    } else if (node.type === 'symlink') e.l = node.target;
    else if (node.type === 'char' || node.type === 'block') e.r = node.rdev;
    else if (node.type === 'dir') {
      e.c = sorted(node).map((child) => {
        entryCount++;
        return emit(child, node.children.get(child));
      });
    }
    return e;
  };
  const tree = emit('', root);
  const id = sha256(JSON.stringify({ chunkSize, size, chunks, root: tree }))
    .update(data)
    .digest('hex')
    .slice(0, 32);
  const index = zlib.deflateRawSync(Buffer.from(JSON.stringify({ id, chunkSize, size, chunks, root: tree, ...(warm > 0 && { warm }) })), { level: 9 });

  const header = encodeHeader({
    indexCheck: sha256(index).digest().readUInt32LE(0),
    indexOffset: HEADER_SIZE,
    indexLength: index.length,
    dataOffset: HEADER_SIZE + index.length,
    dataLength: data.length,
  });
  const head = Buffer.concat([header, index]);
  // A plain Uint8Array: Buffer's slice() does not copy.
  const image = new Uint8Array(Buffer.concat([head, data]));
  const digest = sha256(head).digest('hex');
  return { image, id, sha256: digest, entries: entryCount, files: fileCount, size: total, stored: size, chunks: chunks.length };
}

/** Builds an image into `file`; returns what buildImage() does, without the bytes. */
export function writeImage(file, options) {
  const { image, ...info } = buildImage(options);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image);
  return { ...info, bytes: image.length };
}

/**
 * Reads a whole image (any version) as a box would: header, index, and every
 * chunk against its SHA-256 (versions 1 and 2: its CRC-32); with `sha256`, the
 * image must have that digest (and be of version 3). Throws on damage;
 * returns what the image holds.
 */
export async function checkImage(bytes, options = {}) {
  const opened = await openImage(new BytesSource(bytes), { memoryBudget: 0, sha256: options.sha256 });
  const { root, lower, local, reader } = opened;
  const counts = { entries: 0, files: 0, whiteouts: 0, below: 0 };
  const walk = (e) => {
    for (const c of e.c ?? []) {
      counts.entries++;
      if (c.w) counts.whiteouts++;
      else if (c.s !== undefined) {
        counts.files++;
        if (c.b !== undefined) counts.below++;
      }
      walk(c);
    }
  };
  walk(root);
  // Directories kept in memory under storages: their entries count with the rest.
  const saved = Object.keys(local ?? {});
  for (const path of saved) walk(local[path]);
  const step = 4 * DEFAULT_CHUNK_SIZE;
  for (let at = 0; at < reader.size; at += step) await reader.read(at, Math.min(step, reader.size - at));
  const { version, sha256: digest, lowerSha256 } = opened;
  return { version, id: reader.id, sha256: digest, lower, lowerSha256, local: saved, size: reader.size, ...counts };
}

const mib = (n) => (n / 1048576).toFixed(2);

async function checkCommand(files, pinned) {
  let damaged = 0;
  for (const file of files) {
    try {
      const i = await checkImage(new Uint8Array(fs.readFileSync(file)), { sha256: pinned });
      const below = i.lower?.map((id, k) => (i.lowerSha256 ? `${id} (sha256 ${i.lowerSha256[k]})` : id)).join(', ');
      const kind = `version ${i.version}${i.lower ? `, a layer over ${below}` : ''}`;
      // What a SHA-256 can pin: an image of version 3; of the others, the header and index only, which boot() refuses.
      const digest = i.version === IMAGE_VERSION ? `sha256 ${i.sha256}` : 'CRC-32 only, a SHA-256 cannot pin it';
      const whiteouts = i.lower ? ` (${i.whiteouts} whiteouts)` : '';
      const inBelow = i.lower ? ` (${i.below} with contents in the images below)` : '';
      const local = i.local.length ? `; directories kept in memory under storages: ${i.local.join(', ')}` : '';
      console.log(
        `${file}: ${kind}; id ${i.id}; ${digest}; ${i.entries} entries${whiteouts}, ${i.files} files${inBelow}, ` +
          `${mib(i.size)} MiB of contents${local}: intact${pinned ? ', the image pinned' : ''}`,
      );
    } catch (err) {
      damaged++;
      console.error(`${file}: ${err.message}`);
    }
  }
  process.exit(damaged ? 1 : 0);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === '--check') {
    const at = args.indexOf('--sha256');
    const pinned = at < 0 ? undefined : args.splice(at, 2)[1];
    if (args.length < 2 || (at >= 0 && !pinned)) {
      console.error('usage: mkimage.mjs --check [--sha256 <hex>] <image.h5img>...');
      process.exit(2);
    }
    await checkCommand(args.slice(1), pinned);
  }
  const take = (flag) => {
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args.splice(i, 2)[1];
  };
  const chunkKiB = take('--chunk-size');
  const seconds = take('--mtime') ?? process.env.SOURCE_DATE_EPOCH;
  const list = take('--entries');
  const keepOwners = args.includes('--keep-owners');
  const [out, ...dirs] = args.filter((a) => a !== '--keep-owners');
  if (!out || (dirs.length === 0 && !list) || dirs.some((d) => d.startsWith('--'))) {
    console.error('usage: mkimage.mjs <out.h5img> [<hostdir>[:<guest dir>]]... [--entries <list.json>]');
    console.error('         [--chunk-size <KiB>] [--mtime <seconds>] [--keep-owners]');
    console.error('       mkimage.mjs --check [--sha256 <hex>] <image.h5img>...');
    process.exit(2);
  }
  const mtime = seconds === undefined ? undefined : Number(seconds) * 1000;
  const entries = [];
  for (const d of dirs) {
    const { from, to } = splitDirSpec(d);
    entries.push(...entriesFromDirectory(from, to, { mtime, keepOwners }));
  }
  if (list) {
    for (const e of JSON.parse(fs.readFileSync(list, 'utf8'))) {
      entries.push({ ...e, source: e.source && path.resolve(path.dirname(list), e.source), mtime: mtime ?? e.mtime });
    }
  }
  const info = writeImage(path.resolve(out), {
    entries,
    mtime: mtime ?? 0,
    chunkSize: chunkKiB ? Number(chunkKiB) * 1024 : undefined,
  });
  console.log(
    `${out}: ${info.entries} entries, ${info.files} files, ${mib(info.size)} MiB of contents -> ` +
      `${mib(info.bytes)} MiB in ${info.chunks} chunks (id ${info.id})\nsha256 ${info.sha256}`,
  );
}
