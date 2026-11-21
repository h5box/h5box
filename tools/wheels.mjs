#!/usr/bin/env node
// Wheels for the box's python3 (docs/toolchain.md, Python 的 C 扩展): what is in one, whether the box
// takes it, its extension modules prepared, and a package index of some.
//
//   node tools/wheels.mjs check <wheel>...
//   node tools/wheels.mjs repack <in.whl> <out.whl> [--side-asyncify]
//   node tools/wheels.mjs index <out-dir> <wheel>... [--url <base>]
//
// check: whether each wheel is one that the box's pip installs and whose extension modules its python3
//   loads (checkWheel): its name and WHEEL say the same tags, one of which pip takes in a box; RECORD
//   lists every file of it with its sha256 and size; every .so is a side module that went through
//   tools/prepare-wasm.mjs, and none is named for another interpreter; a wheel for the box's platform
//   has extension modules, one for any platform none; every .pyc is the box's Python's, unchecked-hash,
//   in __pycache__ beside its .py. One line per wheel; exit status 1 when one fails.
// repack: the wheel again, every .so put through prepare-wasm -O (and --side-asyncify, given) and
//   RECORD rewritten for them. Every other file keeps its bytes, compressed as they were, and every
//   entry its place, time and attributes: the same wheel gives the same wheel, byte for byte.
//   tools/toolchain/wheels/build.sh runs it on the wheels it cross-compiles.
// index: a static package index, PEP 503's "simple" API that pip reads with --index-url:
//   <out-dir>/simple/index.html and <out-dir>/simple/<project>/index.html, whose links carry the
//   wheel's #sha256= (and data-requires-python). The wheels are copied next to their project's page,
//   or with --url the links point to <base>/<wheel>, where they are published.
//
// installEntries: what installing a wheel puts into a root filesystem image (tools/mkrootfs.mjs
// --wheels; docs/images.md), as the box's pip would install it.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import zlib from 'node:zlib';
import { parseDylink } from '../src/runtime/dylink.ts';
import { parseWasm } from '../src/wasm/module.ts';

/** The platform tag of the box's wheels: sysconfig.get_platform() there is linux-wasm32-wali. */
export const PLATFORM = 'linux_wasm32_wali';
/** The suffix of the box's extension modules (EXT_SUFFIX); .abi3.so and .so load too. */
export const EXT_SUFFIX = '.cpython-314-wasm32-linux-muslwali.so';
/** The box's Python is 3.<PY_MINOR>. */
const PY_MINOR = 14;
/** The first 4 bytes of its .pyc files (importlib.util.MAGIC_NUMBER: 3627 and \r\n), little-endian. */
const PYC_MAGIC = 3627 | (0x0a0d << 16);
const PREPARE = path.join(import.meta.dirname, 'prepare-wasm.mjs');

// --- zip files (wheels are zip files: PKZIP's APPNOTE, without zip64) ---

/**
 * The entries of a zip file in their order: `name`, `method` (0 stored, 8 deflated), `crc`, `size`, `raw`
 * (the bytes as stored), and what the central directory says besides (times, attributes), for writeZip.
 */
export function readZip(bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff) && end < 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) end = i;
  }
  if (end < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  if (count === 0xffff || p === 0xffffffff) throw new Error('a zip64 file (not supported)');
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('a broken central directory');
    const flags = buf.readUInt16LE(p + 8);
    const nameLen = buf.readUInt16LE(p + 28);
    const csize = buf.readUInt32LE(p + 20);
    const local = buf.readUInt32LE(p + 42);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('a broken local header');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + csize > buf.length) throw new Error('truncated');
    entries.push({
      name: buf.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen),
      madeBy: buf.readUInt16LE(p + 4),
      flags: flags & 0x800,
      method: buf.readUInt16LE(p + 10),
      time: buf.readUInt16LE(p + 12),
      date: buf.readUInt16LE(p + 14),
      crc: buf.readUInt32LE(p + 16),
      size: buf.readUInt32LE(p + 24),
      internalAttr: buf.readUInt16LE(p + 36),
      externalAttr: buf.readUInt32LE(p + 38),
      raw: bytes.subarray(start, start + csize),
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return entries;
}

/** The content of a zip entry (readZip), checked against its size and CRC. */
export function entryData(e) {
  const data = e.method === 0 ? e.raw : e.method === 8 ? zlib.inflateRawSync(e.raw) : null;
  if (!data) throw new Error(`${e.name}: compression method ${e.method} (not supported)`);
  if (data.length !== e.size || zlib.crc32(data) !== e.crc) throw new Error(`${e.name}: its content does not match its CRC`);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/** A zip file of entries as readZip gives them; one with `content` (bytes) gets it, compressed as the entry was. */
export function writeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    let { raw, crc, size } = e;
    if (e.content) {
      size = e.content.length;
      crc = zlib.crc32(e.content);
      raw = e.method === 0 ? e.content : zlib.deflateRawSync(e.content);
    }
    const name = Buffer.from(e.name, e.flags & 0x800 ? 'utf8' : 'latin1');
    const head = (sig, n) => {
      const b = Buffer.alloc(n);
      b.writeUInt32LE(sig, 0);
      return b;
    };
    const local = head(0x04034b50, 30);
    const fixed = [[20, 2], [e.flags, 2], [e.method, 2], [e.time, 2], [e.date, 2], [crc, 4], [raw.length, 4], [size, 4], [name.length, 2], [0, 2]];
    fixed.reduce((at, [v, n]) => (n === 2 ? local.writeUInt16LE(v, at) : local.writeUInt32LE(v, at), at + n), 4);
    const dir = head(0x02014b50, 46);
    dir.writeUInt16LE(e.madeBy, 4);
    local.copy(dir, 6, 4, 30); // version needed .. extra length
    dir.writeUInt16LE(e.internalAttr, 36);
    dir.writeUInt32LE(e.externalAttr, 38);
    dir.writeUInt32LE(offset, 42);
    parts.push(local, name, raw);
    central.push(dir, name);
    offset += local.length + name.length + raw.length;
  }
  const size = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(size, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, ...central, end]));
}

// --- wheels (the binary distribution format: PEP 427, PEP 491) ---

/** A project's name as an index and pip compare it (PEP 503). */
export const normalizeName = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

/** The parts of a wheel's file name: its distribution, version and tags (compressed tag sets expanded). */
export function wheelName(file) {
  const base = path.basename(file);
  const parts = base.endsWith('.whl') ? base.slice(0, -4).split('-') : [];
  if (parts.length !== 5 && parts.length !== 6) throw new Error(`${base} is not the name of a wheel`);
  const [py, abi, plat] = parts.slice(-3).map((p) => p.split('.'));
  return { distribution: parts[0], version: parts[1], tags: py.flatMap((a) => abi.flatMap((b) => plat.map((c) => `${a}-${b}-${c}`))) };
}

/**
 * Whether the box's pip takes a wheel of this tag: the 48 of packaging.tags.sys_tags() there
 * (python-ext-cases.ts prints them): cp314-cp314, cp314-abi3, cp3x-abi3 down to cp32, cp314-none,
 * py3x-none and py3-none, for linux_wasm32_wali and (the pure ones) any.
 */
export function supportedTag(tag) {
  const [py, abi, plat, more] = tag.split('-');
  const cp = /^cp3(\d+)$/.exec(py ?? '');
  const generic = /^py3(\d*)$/.exec(py ?? '');
  const anyPython = py === `cp3${PY_MINOR}` || (!!generic && (generic[1] === '' || Number(generic[1]) <= PY_MINOR));
  if (more !== undefined) return false;
  if (plat === 'any') return abi === 'none' && anyPython;
  if (plat !== PLATFORM) return false;
  if (abi === `cp3${PY_MINOR}`) return py === abi;
  if (abi === 'abi3') return !!cp && Number(cp[1]) >= 2 && Number(cp[1]) <= PY_MINOR;
  return abi === 'none' && anyPython;
}

/** The environment markers (PEP 508) of the box's python3; `extra` is none: no extras are installed. */
const BOX_MARKERS = {
  python_version: `3.${PY_MINOR}`,
  python_full_version: `3.${PY_MINOR}.10`,
  implementation_version: `3.${PY_MINOR}.10`,
  implementation_name: 'cpython',
  platform_python_implementation: 'CPython',
  os_name: 'posix',
  sys_platform: 'linux',
  platform_system: 'Linux',
  platform_machine: 'wasm32',
  platform_release: '',
  platform_version: '',
  extra: '',
};
const VERSION_MARKERS = new Set(['python_version', 'python_full_version', 'implementation_version']);

/**
 * Whether a requirement's environment marker (the part of Requires-Dist after `;`, PEP 508) holds in the
 * box. Versions compare by their numbers (3.14 > 3.9); one it cannot read holds (better a needless
 * warning than a missed one).
 */
export function markerApplies(marker) {
  const tokens = marker.match(/\s*(\(|\)|'[^']*'|"[^"]*"|===|==|!=|~=|<=|>=|<|>|[A-Za-z_][\w.]*|\S)/g)?.map((t) => t.trim()) ?? [];
  let at = 0;
  const version = (v) => (/^\d+(\.\d+)*/.exec(v)?.[0] ?? '').split('.').map(Number);
  const cmp = (a, b) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0) ? -1 : 1;
    return 0;
  };
  const value = () => {
    const t = tokens[at++];
    if (t === undefined) throw new Error('marker ends early');
    if (/^['"]/.test(t)) return { text: t.slice(1, -1) };
    if (!(t in BOX_MARKERS)) throw new Error(`no marker ${t}`);
    return { text: BOX_MARKERS[t], version: VERSION_MARKERS.has(t) };
  };
  const expr = () => {
    if (tokens[at] === '(') {
      at++;
      const r = or();
      if (tokens[at++] !== ')') throw new Error('no )');
      return r;
    }
    const left = value();
    let op = tokens[at++];
    if (op === 'not' && tokens[at] === 'in') op = `not ${tokens[at++]}`;
    const right = value();
    if (op === 'in' || op === 'not in') return right.text.includes(left.text) === (op === 'in');
    if (left.version || right.version) {
      const [a, b] = [version(left.text), version(right.text)];
      const c = cmp(a, b);
      const results = { '==': c === 0, '===': left.text === right.text, '!=': c !== 0, '<': c < 0, '<=': c <= 0, '>': c > 0, '>=': c >= 0 };
      if (op === '~=') return c >= 0 && cmp(a.slice(0, b.length - 1), b.slice(0, -1)) === 0;
      if (op in results) return results[op];
      throw new Error(`no operator ${op}`);
    }
    const results = { '==': left.text === right.text, '===': left.text === right.text, '!=': left.text !== right.text };
    if (op in results) return results[op];
    throw new Error(`${op} on strings`);
  };
  const and = () => {
    let r = expr();
    while (tokens[at] === 'and') at++, (r = expr() && r);
    return r;
  };
  const or = () => {
    let r = and();
    while (tokens[at] === 'or') at++, (r = and() || r);
    return r;
  };
  try {
    const r = or();
    if (at !== tokens.length) throw new Error(`more after ${tokens[at - 1]}`);
    return r;
  } catch {
    return true;
  }
}

/** The fields of a file in the email-header form of METADATA and WHEEL: name -> values. */
export function headers(text) {
  const out = new Map();
  let last = null;
  for (const line of text.split(/\r?\n/)) {
    if (line === '') break;
    if (/^[ \t]/.test(line) && last) {
      last[last.length - 1] += `\n${line.trim()}`;
      continue;
    }
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    if (!out.has(m[1])) out.set(m[1], []);
    (last = out.get(m[1])).push(m[2].trim());
  }
  return out;
}

/** The rows of a CSV file (RECORD): fields separated by commas, quoted with " where they need it. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(field), (field = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field), rows.push(row), (row = []), (field = '');
    } else field += c;
  }
  if (field !== '' || row.length) row.push(field), rows.push(row);
  return rows;
}

/** A RECORD file of these rows. */
export function csvText(rows) {
  const field = (f) => (/[",\r\n]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f);
  return rows.map((r) => r.map(field).join(',') + '\n').join('');
}

/** How RECORD says a file's content: its SHA-256, URL-safe base64 without padding. */
export const recordHash = (data) => `sha256=${crypto.createHash('sha256').update(data).digest('base64url')}`;

/**
 * A wheel opened: its zip entries by name (files only), its .dist-info directory and what WHEEL,
 * METADATA and RECORD say. Throws when it is not a wheel at all.
 */
export function openWheel(file, bytes) {
  const name = wheelName(file);
  const entries = new Map(readZip(bytes).filter((e) => !e.name.endsWith('/')).map((e) => [e.name, e]));
  const dirs = new Set([...entries.keys()].filter((n) => /^[^/]+\.dist-info\/RECORD$/.test(n)).map((n) => n.slice(0, n.indexOf('/'))));
  if (dirs.size !== 1) throw new Error(`${dirs.size} .dist-info directories with a RECORD, not one`);
  const [distInfo] = dirs;
  const text = (n) => {
    const e = entries.get(`${distInfo}/${n}`);
    if (!e) throw new Error(`no ${distInfo}/${n}`);
    return Buffer.from(entryData(e)).toString('utf8');
  };
  return { ...name, entries, distInfo, wheel: headers(text('WHEEL')), metadata: headers(text('METADATA')), record: parseCsv(text('RECORD')) };
}

/**
 * What keeps the box from installing the wheel at `file` (its bytes) or loading its extension modules
 * (see the head of this file); empty when nothing does. `summary` says what it is.
 */
export function checkWheel(file, bytes) {
  let w;
  try {
    w = openWheel(file, bytes);
  } catch (err) {
    return { problems: [err.message], summary: '' };
  }
  const problems = [];
  // pip takes a wheel when it takes one of its tags (py2.py3-none-any is two).
  if (!w.tags.some(supportedTag)) problems.push(`no tag the box's pip takes (${w.tags.join(' ')})`);
  const declared = new Set(w.wheel.get('Tag') ?? []);
  if ([...declared].sort().join() !== [...new Set(w.tags)].sort().join()) {
    problems.push(`WHEEL says the tags ${[...declared].join(' ')}, the name ${w.tags.join(' ')}`);
  }
  const native = w.tags.some((t) => t.endsWith(`-${PLATFORM}`));
  if ((w.wheel.get('Root-Is-Purelib')?.[0] ?? '') !== String(!native)) problems.push(`Root-Is-Purelib is not ${!native}`);

  const record = `${w.distInfo}/RECORD`;
  const data = new Map();
  for (const [n, e] of w.entries) {
    try {
      data.set(n, entryData(e));
    } catch (err) {
      problems.push(err.message);
    }
  }
  const listed = new Set();
  for (const [n, hash, size, ...more] of w.record.filter((r) => r.length && r.join('') !== '')) {
    listed.add(n);
    if (n === record) continue;
    const d = data.get(n);
    if (!w.entries.has(n)) problems.push(`RECORD lists ${n}, which the wheel does not have`);
    else if (d && (hash !== recordHash(d) || size !== String(d.length) || more.length)) {
      problems.push(`RECORD says ${hash},${size} for ${n}, which is ${recordHash(d)},${d.length}`);
    }
  }
  for (const n of w.entries.keys()) if (!listed.has(n) && !/\.dist-info\/RECORD\.(jws|p7s)$/.test(n)) problems.push(`${n} is not in RECORD`);

  // Compiled modules: unchecked-hash .pyc of the box's Python, each beside its source (build.sh's add_pyc).
  for (const n of [...w.entries.keys()].filter((n) => n.endsWith('.pyc'))) {
    const m = /^((?:.*\/)?)__pycache__\/([^/]+)\.cpython-3\d+\.pyc$/.exec(n);
    const d = data.get(n);
    if (!m || !n.endsWith(`.cpython-3${PY_MINOR}.pyc`)) problems.push(`${n} is not in __pycache__/<module>.cpython-3${PY_MINOR}.pyc`);
    else if (!w.entries.has(`${m[1]}${m[2]}.py`)) problems.push(`${n} has no ${m[1]}${m[2]}.py beside it`);
    else if (d && (d.length < 16 || Buffer.from(d.subarray(0, 4)).readUInt32LE(0) !== PYC_MAGIC)) problems.push(`${n} is not python3.${PY_MINOR}'s bytecode`);
    else if (d && Buffer.from(d.subarray(4, 8)).readUInt32LE(0) !== 1) problems.push(`${n} is not an unchecked-hash .pyc (Python would compile the module again)`);
  }

  const libs = [...w.entries.keys()].filter((n) => n.endsWith('.so')).sort();
  if (native && !libs.length) problems.push(`tagged for ${PLATFORM}, but has no extension modules (.so)`);
  if (!native && libs.length) problems.push('has extension modules (.so), but is tagged for any platform');
  const kinds = new Set();
  for (const n of libs) {
    if (/\.cpython-[^/]*\.so$/.test(n) && !n.endsWith(EXT_SUFFIX)) problems.push(`${n} is for another interpreter (this one's suffix is ${EXT_SUFFIX})`);
    const d = data.get(n);
    if (!d) continue;
    let imports;
    try {
      parseDylink(d);
      imports = new Set(parseWasm(d).imports.map((i) => `${i.module}.${i.name}`));
    } catch (err) {
      problems.push(`${n} is no side module for the box: ${err.message}`);
      continue;
    }
    if (imports.has('h5box.side_depth')) kinds.add('plain');
    else if (imports.has('env.__asyncify_state')) kinds.add('--side-asyncify');
    else {
      problems.push(`${n} did not go through tools/prepare-wasm.mjs`);
      continue;
    }
    if (!imports.has('h5box.signal_poll')) problems.push(`${n} has no signal poll (prepared with --no-signal-poll?)`);
  }
  const summary = `${w.tags.join('.')}, ${w.entries.size} files, ${libs.length} .so${kinds.size ? ` (${[...kinds].join(', ')})` : ''}`;
  return { problems, summary };
}

/**
 * The wheel `bytes` again with every .so prepared (see the head of this file): prepare-wasm runs as
 * `jobs` processes at a time, with -O and the given `flags`. Returns its bytes and the .so's sizes before
 * and after.
 */
export async function repackWheel(file, bytes, { flags = [], jobs = os.availableParallelism() } = {}) {
  const w = openWheel(file, bytes);
  const record = `${w.distInfo}/RECORD`;
  const files = [...w.entries.keys()];
  const listed = new Set(w.record.map((r) => r[0]));
  const unlisted = files.filter((n) => !listed.has(n));
  if (unlisted.length) throw new Error(`RECORD does not list ${unlisted.join(', ')}`);
  const libs = files.filter((n) => n.endsWith('.so'));
  if (!libs.length) throw new Error('no .so in it');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-repack-'));
  const prepared = new Map();
  try {
    const queue = libs.map((n, i) => [n, i]);
    const run = promisify(execFile);
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(jobs, libs.length)) }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
          const [n, i] = next;
          const [from, to] = [path.join(tmp, `${i}.in.so`), path.join(tmp, `${i}.so`)];
          fs.writeFileSync(from, entryData(w.entries.get(n)));
          try {
            await run(process.execPath, [PREPARE, from, to, '-O', ...flags], { maxBuffer: 1 << 26 });
          } catch (err) {
            throw new Error(`prepare-wasm ${n}: ${err.stderr || err.message}`);
          }
          prepared.set(n, new Uint8Array(fs.readFileSync(to)));
        }
      }),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const rows = w.record.map((r) => (prepared.has(r[0]) ? [r[0], recordHash(prepared.get(r[0])), String(prepared.get(r[0]).length)] : r));
  const content = (n) => (n === record ? new TextEncoder().encode(csvText(rows)) : prepared.get(n));
  const out = writeZip(readZip(bytes).map((e) => (content(e.name) ? { ...e, content: content(e.name) } : e)));
  const sum = (sizes) => sizes.reduce((a, b) => a + b, 0);
  return { bytes: out, before: sum(libs.map((n) => w.entries.get(n).size)), after: sum([...prepared.values()].map((d) => d.length)), libs: libs.length };
}

/** pip's name for the tool that installed a package (.dist-info/INSTALLER). */
export const INSTALLER = 'mkrootfs';

/**
 * What installing the wheel at `file` (its bytes) into an image puts there, as the box's pip would
 * (the "installing a wheel" part of PEP 427 and the binary distribution format): its files in
 * `site` (purelib and platlib alike: the box has one site-packages), <name>.data/scripts in
 * <prefix>/bin with `#!python` made `python` (the interpreter's path), .data/headers in
 * <prefix>/include/<python's name>/<project>, .data/data in <prefix>; a script in <prefix>/bin for each
 * console and GUI entry point, written as pip writes them; in the .dist-info directory INSTALLER,
 * REQUESTED (unless `requested` is false: a package installed because another needs it), and RECORD
 * listing all of it with its hashes (paths relative to `site`), so that the box's pip lists the
 * package, uninstalls it and takes it for installed. Files keep their mode's execute
 * bits (as pip does). The wheel's compiled modules (.pyc) go in as they are; Python compiles the others
 * on their first import.
 *
 * Throws on a wheel that checkWheel finds fault with (one the box would not load is not put into an
 * image), and on one that is not for `python` (python3.<minor>).
 */
export function installEntries(file, bytes, { site, prefix = '/usr', python, requested = true }) {
  const { problems } = checkWheel(file, bytes);
  if (problems.length) throw new Error(`${path.basename(file)}: ${problems.join('; ')}`);
  if (python !== `python3.${PY_MINOR}`) throw new Error(`${path.basename(file)}: the wheels are for python3.${PY_MINOR}, the image has ${python}`);
  const w = openWheel(file, bytes);
  const project = w.metadata.get('Name')?.[0] ?? w.distribution;
  const dataDir = `${w.distInfo.slice(0, -'.dist-info'.length)}.data/`;
  const interpreter = `${prefix}/bin/${python}`;
  const entries = [];
  const record = [];
  const add = (to, data, mode) => {
    entries.push({ path: to, data, mode });
    record.push([path.posix.relative(site, to), recordHash(data), String(data.length)]);
  };
  for (const [name, e] of w.entries) {
    if (name === `${w.distInfo}/RECORD` || /\.dist-info\/(INSTALLER|REQUESTED|RECORD\.(jws|p7s))$/.test(name)) continue;
    let data = entryData(e);
    const mode = (e.externalAttr >>> 16) & 0o111 ? 0o755 : 0o644;
    if (!name.startsWith(dataDir)) {
      add(`${site}/${name}`, data, mode);
      continue;
    }
    const [scheme, ...rest] = name.slice(dataDir.length).split('/');
    const rel = rest.join('/');
    if (scheme === 'purelib' || scheme === 'platlib') add(`${site}/${rel}`, data, mode);
    else if (scheme === 'headers') add(`${prefix}/include/${python}/${project}/${rel}`, data, 0o644);
    else if (scheme === 'data') add(`${prefix}/${rel}`, data, mode);
    else if (scheme === 'scripts') {
      const text = Buffer.from(data).toString('latin1');
      if (/^#!pythonw?(\r?\n|\s)/.test(text)) data = new Uint8Array(Buffer.from(text.replace(/^#!pythonw?/, `#!${interpreter}`), 'latin1'));
      add(`${prefix}/bin/${rel}`, data, 0o755);
    } else throw new Error(`${path.basename(file)}: ${name}: no such scheme as ${scheme}`);
  }
  // Entry points: a script each, as pip's (distlib's) template has it.
  const points = w.entries.get(`${w.distInfo}/entry_points.txt`);
  let group = '';
  for (const line of points ? Buffer.from(entryData(points)).toString('utf8').split(/\r?\n/) : []) {
    const head = /^\s*\[(.+)\]\s*$/.exec(line);
    if (head) group = head[1].trim();
    const m = /^\s*([^=#\s][^=]*?)\s*=\s*([\w.]+)\s*:\s*([\w.]+)/.exec(line);
    if (head || !m || (group !== 'console_scripts' && group !== 'gui_scripts')) continue;
    const [, name, module, attr] = m;
    const script = [
      `#!${interpreter}`,
      '# -*- coding: utf-8 -*-',
      'import re',
      'import sys',
      `from ${module} import ${attr.split('.')[0]}`,
      "if __name__ == '__main__':",
      "    sys.argv[0] = re.sub(r'(-script\\.pyw|\\.exe)?$', '', sys.argv[0])",
      `    sys.exit(${attr}())`,
      '',
    ].join('\n');
    add(`${prefix}/bin/${name}`, new TextEncoder().encode(script), 0o755);
  }
  add(`${site}/${w.distInfo}/INSTALLER`, new TextEncoder().encode(`${INSTALLER}\n`), 0o644);
  if (requested) add(`${site}/${w.distInfo}/REQUESTED`, new Uint8Array(0), 0o644);
  record.push([`${w.distInfo}/RECORD`, '', '']);
  entries.push({ path: `${site}/${w.distInfo}/RECORD`, data: new TextEncoder().encode(csvText(record)), mode: 0o644 });
  // What it needs in the box: its requirements whose markers hold there (an image takes what it is given).
  const requires = (w.metadata.get('Requires-Dist') ?? [])
    .filter((r) => !r.includes(';') || markerApplies(r.slice(r.indexOf(';') + 1)))
    .map((r) => normalizeName(/^[A-Za-z0-9._-]+/.exec(r)?.[0] ?? r));
  return { project: normalizeName(project), version: w.version, entries, requires: [...new Set(requires)] };
}

/** Writes the static index of these wheels (see the head of this file) to `outDir`; `url`: where they are published. */
export function writeIndex(outDir, wheels, { url } = {}) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const projects = new Map();
  for (const file of wheels) {
    const bytes = fs.readFileSync(file);
    const meta = openWheel(file, bytes).metadata;
    const project = normalizeName(meta.get('Name')?.[0] ?? wheelName(file).distribution);
    const base = path.basename(file);
    const href = url ? `${url.replace(/\/$/, '')}/${encodeURIComponent(base)}` : encodeURIComponent(base);
    const requires = meta.get('Requires-Python')?.[0];
    const sha = crypto.createHash('sha256').update(bytes).digest('hex');
    if (!projects.has(project)) projects.set(project, []);
    projects.get(project).push({ base, file, line: `<a href="${esc(href)}#sha256=${sha}"${requires ? ` data-requires-python="${esc(requires)}"` : ''}>${esc(base)}</a><br>` });
  }
  const page = (title, lines) => `<!DOCTYPE html>\n<html>\n<head><meta name="pypi:repository-version" content="1.0"><title>${esc(title)}</title></head>\n<body>\n${lines.join('\n')}\n</body>\n</html>\n`;
  const simple = path.join(outDir, 'simple');
  fs.mkdirSync(simple, { recursive: true });
  const names = [...projects.keys()].sort();
  fs.writeFileSync(path.join(simple, 'index.html'), page('Simple index', names.map((p) => `<a href="${p}/">${p}</a><br>`)));
  for (const p of names) {
    const dir = path.join(simple, p);
    fs.mkdirSync(dir, { recursive: true });
    const links = projects.get(p).sort((a, b) => (a.base < b.base ? -1 : 1));
    fs.writeFileSync(path.join(dir, 'index.html'), page(`Links for ${p}`, links.map((l) => l.line)));
    if (!url) for (const l of links) fs.copyFileSync(l.file, path.join(dir, l.base));
  }
  return names;
}

const USAGE = `usage: node tools/wheels.mjs check <wheel>...
       node tools/wheels.mjs repack <in.whl> <out.whl> [--side-asyncify]
       node tools/wheels.mjs index <out-dir> <wheel>... [--url <base>]
(see the head of tools/wheels.mjs)`;

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const usage = (message) => {
    console.error(`wheels: ${message}\n${USAGE}`);
    process.exit(2);
  };
  let args;
  try {
    args = parseArgs({ args: rest, allowPositionals: true, options: { 'side-asyncify': { type: 'boolean' }, url: { type: 'string' } } });
  } catch (err) {
    usage(err.message);
  }
  const files = args.positionals;
  try {
    if (command === 'check') {
      if (!files.length) usage('no wheel to check');
      let failed = false;
      for (const f of files) {
        const { problems, summary } = checkWheel(f, new Uint8Array(fs.readFileSync(f)));
        failed ||= problems.length > 0;
        console.log(problems.length ? `FAIL ${f}: ${problems.join('; ')}` : `ok ${f}: ${summary}`);
      }
      process.exit(failed ? 1 : 0);
    } else if (command === 'repack') {
      if (files.length !== 2) usage('repack takes a wheel and where to write it');
      const flags = args.values['side-asyncify'] ? ['--side-asyncify'] : [];
      const r = await repackWheel(files[0], new Uint8Array(fs.readFileSync(files[0])), { flags });
      fs.writeFileSync(`${files[1]}.tmp`, r.bytes);
      fs.renameSync(`${files[1]}.tmp`, files[1]);
      console.log(`repack: ${path.basename(files[1])}: ${r.libs} .so prepared (${flags.join(' ') || 'plain'}), ${r.before} -> ${r.after} bytes; the wheel ${fs.statSync(files[0]).size} -> ${r.bytes.length} bytes`);
    } else if (command === 'index') {
      if (files.length < 2) usage('index takes a directory and the wheels');
      const names = writeIndex(files[0], files.slice(1), { url: args.values.url });
      console.log(`index: ${path.join(files[0], 'simple')}: ${names.join(', ')}`);
    } else usage(command ? `no command ${command}` : 'no command');
  } catch (err) {
    console.error(`wheels: ${err.message}`);
    process.exit(1);
  }
}
