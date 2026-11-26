#!/usr/bin/env node
// node prototypes/wordcraft-size/data-segments.mjs RAW_WASM STAGE UI_FONTS_DIR [OTHER_WASM ...]
// STAGE is the build-craft.sh src/craft-wordcraft directory (app, i18n, root).
// UI_FONTS_DIR is the wordcraft-ui-egui build script's out/craft-fonts-ui directory.
// Leave it in its Cargo build tree to also scan generated resources from other crates.
// Usage example with the delivery build's own dependencies:
//   b=~/h5box-toolchain/wordcraft-build
//   fonts="$b/src/craft-target/wordcraft/wasm32-wali-linux-musl/release/build"
//   node prototypes/wordcraft-size/data-segments.mjs "$b/out/delivery/wordcraft.wasm" \
//     "$b/src/craft-wordcraft" "$fonts"/wordcraft-ui-egui/<build-id>/out/craft-fonts-ui \
//     "$b/out/delivery/prepared/wordcraft.wasm"
// Matches longer byte strings first and charges each physical offset once.
// sharedAttributedBytes counts the smaller credited size of every matched
// resource common to the primary and comparison modules.
// Exact matches give a lower bound. The residual also includes relocations,
// alignment, Rust constants and data generated or transformed by the compiler.
// The residual profile counts zeros, zeros in runs of at least 16, and printable
// UTF-8 spans of at least 24 bytes with a run of four letters. These measurements
// describe the bytes and cannot distinguish padding from initialized zeros.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

const [wasmFile, stage, uiFonts, ...otherFiles] = process.argv.slice(2);
if (!wasmFile || !stage || !uiFonts) {
  console.error('usage: node data-segments.mjs RAW_WASM STAGE UI_FONTS_DIR [OTHER_WASM ...]');
  process.exit(1);
}

const wasmMagic = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const arMagic = Buffer.from('!<arch>\n');
const minBytes = 32;
const candidateMinTextBytes = 20;
const minDataZeros = 16;
const minPrintableBytes = 24;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function readDataSection(wasm) {
  if (!wasm.subarray(0, 8).equals(wasmMagic)) throw new Error('expected a version 1 core Wasm module');
  let pos = 8;
  let code;
  function skipLeb(maxBytes) {
    const start = pos;
    for (let i = 0; i < maxBytes && pos < wasm.length; i++) {
      if (wasm[pos++] < 0x80) return start;
    }
    throw new Error('invalid Wasm LEB128 at ' + start);
  }
  function u32() {
    const start = skipLeb(5);
    let value = 0;
    for (let i = start; i < pos; i++) value += (wasm[i] & 0x7f) * 2 ** (7 * (i - start));
    if (value > 0xffffffff) throw new Error('Wasm u32 overflow at ' + start);
    return value;
  }
  while (pos < wasm.length) {
    const sectionStart = pos;
    const id = wasm[pos++];
    const payloadBytes = u32();
    const payloadStart = pos;
    const end = pos + payloadBytes;
    const headerBytes = pos - sectionStart;
    if (end > wasm.length) throw new Error('truncated Wasm section ' + id);
    if (id === 10) code = wasm.subarray(payloadStart, end);
    if (id !== 11) {
      pos = end;
      continue;
    }
    const segments = [];
    const count = u32();
    for (let index = 0; index < count; index++) {
      const flags = u32();
      let address;
      if (flags === 0 || flags === 2) {
        const memory = flags === 2 ? u32() : 0;
        // LLD uses these single-instruction expressions for active segments.
        const op = wasm[pos++];
        if (![0x41, 0x42, 0x23].includes(op)) throw new Error('unsupported data offset expression');
        const start = skipLeb(op === 0x42 ? 10 : 5); // i32.const, i64.const, or global.get
        if (op === 0x41 && memory === 0) {
          let signed = 0;
          for (let i = start; i < pos; i++) signed += (wasm[i] & 0x7f) * 2 ** (7 * (i - start));
          if (wasm[pos - 1] & 0x40) signed -= 2 ** (7 * (pos - start));
          address = signed >>> 0;
        }
        if (wasm[pos++] !== 0x0b) throw new Error('unsupported extended data offset expression');
      } else if (flags !== 1) {
        throw new Error('invalid data segment flags');
      }
      const size = u32();
      if (pos + size > end) throw new Error('truncated data segment');
      segments.push({ fileOffset: pos, flags, address, content: wasm.subarray(pos, pos + size) });
      pos += size;
    }
    if (pos !== end) throw new Error('unexpected bytes after Wasm data segments');
    const segmentBytes = segments.reduce((sum, s) => sum + s.content.length, 0);
    return {
      payloadBytes, headerBytes, segmentBytes, metadataBytes: payloadBytes - segmentBytes,
      payloadSha256: sha256(wasm.subarray(payloadStart, end)), segments, code,
    };
  }
  return { payloadBytes: 0, headerBytes: 0, segmentBytes: 0, metadataBytes: 0, segments: [], code };
}

// The WALI sysroot archives use the GNU ar format with a long-name table.
function* arMembers(archive) {
  if (!archive.subarray(0, 8).equals(arMagic)) throw new Error('expected a GNU ar archive');
  let names = Buffer.alloc(0);
  for (let p = 8; p < archive.length;) {
    const n = Number(archive.toString('ascii', p + 48, p + 58).trim());
    const start = p + 60;
    if (!Number.isSafeInteger(n) || n < 0 || start + n > archive.length
        || archive.toString('ascii', p + 58, start) !== '\x60\n') throw new Error('invalid ar member');
    let name = archive.toString('ascii', p, p + 16).trim();
    const bytes = archive.subarray(start, start + n);
    p = start + n + n % 2;
    if (name === '//') {
      names = bytes;
    } else if (/^\/\d+$/.test(name)) {
      const at = Number(name.slice(1));
      const stop = names.indexOf('/\n', at);
      if (stop < 0) throw new Error('invalid ar member name');
      yield [names.toString('ascii', at, stop), bytes];
    } else if (!name.startsWith('/')) {
      yield [name.replace(/\/$/, ''), bytes];
    }
  }
}

function* walk(dir, relative = '', skip = new Set()) {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (skip.has(e.name)) continue;
    const rel = relative + e.name;
    if (e.isDirectory()) yield* walk(join(dir, e.name), rel + '/', skip);
    if (e.isFile()) yield rel;
  }
}

const candidates = new Map();
function add(source, category, bytes) {
  if (bytes.length < minBytes || !bytes.some((byte) => byte !== 0)) return;
  const hash = sha256(bytes);
  const prior = candidates.get(hash);
  if (prior) prior.sources.push(source);
  else candidates.set(hash, { hash, category, bytes, sources: [source] });
}

function addFiles(dir, prefix, select, skip) {
  for (const name of walk(dir, '', skip)) {
    const category = select(name);
    if (category) add(prefix + name, category, readFileSync(join(dir, name)));
  }
}

// Scan candidate resources from the pinned app, Cargo vendor tree and staged
// locales. A file counts only when its entire byte string occurs in a segment.
const asset = /\.(?:[ot]tf|ttc|woff2?|postcard|svg|icc|png|jpe?g|bin|dic|pat|deflate|gz|json|docx|zip|xml|ftl|txt|bmp|webp|gif|csv|tsv|cddl|xsd|xsl|html|rels|rtf)$/i;
const font = /\.(?:[ot]tf|ttc|woff2?)$/i;
function resourceCategory(name) {
  if (!asset.test(name)) return;
  if (font.test(name)) {
    if (name.startsWith('assets/fonts/')) return 'WordCraft fonts';
    if (name.startsWith('epaint_default_fonts-')) return 'egui default fonts';
    return 'Other fonts';
  }
  if (/^craft-(cms|color|draw)-[^/]+\/.*\.icc$/.test(name)) return 'ICC profiles';
  if (/\.icc$/i.test(name)) return 'Other ICC profiles';
  if (/^craft-i18n-[^/]+\/data\/.*\.postcard$/.test(name)) return 'ICU postcard data';
  if (/^craft-(proof|text)-[^/]+\/(?:data|assets)\//.test(name)) return 'Proofing and hyphenation';
  if (/\.svg$/i.test(name)) return 'SVG assets';
  if (/\.(?:cddl|xml|xsd|xsl|rels)$/i.test(name)) return 'Markup and schema assets';
  return 'Other embedded assets';
}
const app = join(stage, 'app');
const vendor = join(app, '.cargo', 'wali-vendor');
addFiles(app, 'app/', resourceCategory, new Set(['.cargo', '.git', 'target']));
addFiles(vendor, 'vendor/', resourceCategory);
addFiles(join(stage, 'i18n'), 'i18n/', (name) => name.endsWith('.tsv') ? 'Translation catalogs' : undefined);
addFiles(uiFonts, 'generated-ui-fonts/', (name) => font.test(name) ? 'Generated UI fonts' : undefined);


// Cargo's build scripts emit these Deflate streams beside wordcraft-ui-egui.
// Both cached build ids can supply the inputs. Identical streams are one
// candidate and are counted again only when they occur at distinct offsets.
const buildDir = join(uiFonts, '..', '..', '..', '..');
const uiContract = join(buildDir, 'craft-ui-contract');
if (existsSync(uiContract)) {
  for (const id of readdirSync(uiContract).sort()) {
    const dir = join(uiContract, id, 'out', 'egui_fonts');
    if (!existsSync(dir)) continue;
    for (const name of walk(dir)) {
      if (!name.endsWith('.ttf.deflate')) continue;
      const bytes = readFileSync(join(dir, name));
      const original = inflateRawSync(bytes, { maxOutputLength: 16 << 20 });
      add('build/craft-ui-contract/' + id + '/out/egui_fonts/' + name, 'Deflated UI fonts', bytes);
      Object.assign(candidates.get(sha256(bytes)), { inflatedSha256: sha256(original), inflatedBytes: original.length });
    }
  }
}

const rustEscapes = { 0: '\0', n: '\n', r: '\r', t: '\t', '"': '"', "'": "'", '\\': '\\' };
const escapeToken = /\\(x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|[0nrt"'\\]|\n[ \t\n]*)|\\/g;
function unescapeRust(text) {
  let valid = true;
  const decoded = text.replace(escapeToken, (_, token) => {
    if (!token) { valid = false; return ''; }
    if (token[0] === '\n') return '';
    if (token.length === 1) return rustEscapes[token];
    if (token[0] === 'x') return String.fromCharCode(parseInt(token.slice(1), 16));
    const code = parseInt(token.slice(2, -1).replaceAll('_', ''), 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) { valid = false; return ''; }
    return String.fromCodePoint(code);
  });
  return valid ? decoded : undefined;
}

// Literal source bytes are evidence of content, even when LTO merges strings.
// Ignore comments and character literals. For format strings, also try the
// unescaped literal pieces, which Rust writes separately from the arguments.
const rustToken = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\b(br|cr|r)(#*)"([\s\S]*?)"\2|(?<![\w])([bc]?)"((?:[^"\\]|\\[\s\S])*)"|(?:\bb)?'(?:\\[\s\S]|[^'\\\r\n])'/g;
const textCandidates = new Map();
function addText(source, category, value) {
  if (value.length < candidateMinTextBytes || !/\p{L}{3}/u.test(value)) return;
  const bytes = Buffer.from(value);
  const anchor = bytes.readUInt32LE(0);
  let bucket = textCandidates.get(anchor);
  if (!bucket) textCandidates.set(anchor, bucket = new Map());
  const existing = bucket.get(value);
  if (existing) {
    if (existing.sources.at(-1) !== source) existing.sources.push(source);
    return;
  }
  bucket.set(value, { category, bytes, sources: [source] });
}

// Only static arrays with explicit numeric elements can be reconstructed
// without Rust's layout rules. Flatten homogeneous nested arrays as well.
const numericTable = /\b(?:static|const)\s+(\w+)\s*:\s*&?\s*(?:Align\d+<)?\[{1,3}\s*([uif])(8|16|32|64)\b[^=\n]*=\s*&?\s*(?:Align\d+\()?\s*\[([^;=]+)\]\)?\s*;/g;
const numericValue = /^-?(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;
function readNumericTables(contents, source) {
  for (const [, name, kind, bits, body] of contents.matchAll(numericTable)) {
    const values = body.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|[\[\]]/g, '')
      .split(',').map((n) => n.trim().replaceAll('_', '')).filter(Boolean);
    const width = Number(bits) / 8;
    if (values.length * width < 128 || !values.every((n) => numericValue.test(n))) continue;
    const bytes = Buffer.alloc(values.length * width);
    try {
      for (const [index, value] of values.entries()) {
        const at = index * width;
        if (kind === 'f') {
          if (width === 4) bytes.writeFloatLE(Number(value), at);
          else if (width === 8) bytes.writeDoubleLE(Number(value), at);
          else throw new RangeError('unsupported float width');
        } else {
          const n = value.startsWith('-') ? -BigInt(value.slice(1)) : BigInt(value);
          const bits = BigInt.asUintN(width * 8, n);
          if (width === 8) bytes.writeBigUInt64LE(bits, at);
          else bytes.writeUIntLE(Number(bits), at, width);
        }
      }
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof RangeError) continue;
      throw error;
    }
    if (new Set(bytes).size >= 8) add(source + '#' + name, 'Rust numeric tables', bytes);
  }
}


// These tuple tables have naturally aligned 8-byte entries in the WALI build.
// Credit them only after the entire serialized table matches.
const unicodeTable = /\b(?:const|static)\s+(\w+)\s*:\s*&(?:'static\s*)?\[\s*\((char,\s*char|u32,\s*char|u32,\s*\(u16,\s*u16\))\)\s*\]\s*=\s*&\s*\[([\s\S]*?)\]\s*;/g;
const charToken = /'((?:[^'\\]|\\u\{[\da-fA-F_]+\}|\\x[\da-fA-F]{2}|\\[nrt0"'\\]))'/gu;
function readUnicodeTables(contents, source) {
  if (!/^vendor\/(?:regex-syntax|unicode-[\w-]+)-/.test(source)) return;
  for (const [, name, type, body] of contents.matchAll(unicodeTable)) {
    let valid = true;
    const words = body.replace(charToken, (_, token) => {
      const decoded = unescapeRust(token);
      if (decoded === undefined || [...decoded].length !== 1) valid = false;
      return decoded?.codePointAt(0) ?? '';
    }).split(/[(),\s]+/).filter(Boolean);
    if (!valid || !words.every((word) => /^(?:\d+|0x[\da-f]+)$/i.test(word))) continue;
    const numbers = words.map(Number);
    const triple = type.includes('u16');
    const step = triple ? 3 : 2;
    if (numbers.length % step !== 0 || numbers.length / step * 8 < 128) continue;
    const bytes = Buffer.alloc(numbers.length / step * 8);
    for (let i = 0; i < numbers.length; i += step) {
      const pos = i / step * 8;
      bytes.writeUInt32LE(numbers[i], pos);
      if (triple) {
        bytes.writeUInt16LE(numbers[i + 1], pos + 4);
        bytes.writeUInt16LE(numbers[i + 2], pos + 6);
      } else {
        bytes.writeUInt32LE(numbers[i + 1], pos + 4);
      }
    }
    const category = source.startsWith('vendor/regex-syntax-') ? 'Regex Unicode ranges' : 'Unicode normalization tables';
    add(source + '#' + name, category, bytes);
  }
}

function scanRust(file, source) {
  const contents = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  readNumericTables(contents, source);
  readUnicodeTables(contents, source);
  let ordinal = 0;
  for (const match of contents.matchAll(rustToken)) {
    const [, rawKind, , raw, quotedKind, quoted] = match;
    if (raw === undefined && quoted === undefined) continue;
    const value = raw ?? unescapeRust(quoted);
    if (value === undefined) continue;
    if ((rawKind ?? quotedKind).startsWith('b')) {
      if (value.length >= 64 && !/[^\x00-\xff]/.test(value)) {
        const bytes = Buffer.from(value, 'latin1');
        const category = source.startsWith('vendor/webpki-roots-') ? 'TLS trust anchors' : 'Rust byte literals';
        ordinal++;
        if (new Set(bytes).size >= 8) add(source + '#bytes-' + ordinal, category, bytes);
      }
      continue;
    }
    if (value.length < candidateMinTextBytes) continue;
    const preceding = contents.slice(Math.max(0, match.index - 80), match.index);
    const category = /^\s*<(?:\?xml|\/?[\w][\w:.-]*[\s/>]|\/>)/.test(value) ? 'XML literals'
      : source === 'app/crates/engine/src/catalog.rs' && value.length > 20000 ? 'WordCraft command catalog'
      : source.startsWith('app/crates/engine/src/cmd/') && /\.params\(\s*$/.test(preceding) ? 'WordCraft command parameter literals'
      : 'Other Rust string literals';
    addText(source, category, value);
    if (value.includes('{')) {
      for (const piece of value.replaceAll('{{', '{').replaceAll('}}', '}').split(/\{[\w\s:.+?!#<>-]{0,32}\}/)) {
        if (piece !== value) addText(source, category, piece);
      }
    }
  }
}

// crates.txt lists the target's dependencies. Whole-file resource scans also
// use the vendor tree when crates.txt is unavailable, as in some early builds.
const crateList = [
  join(dirname(wasmFile), 'crates.txt'),
  join(dirname(dirname(wasmFile)), 'crates.txt'),
].find(existsSync);
const linked = crateList ? new Set(readFileSync(crateList, 'utf8').split('\n')
  .map((line) => line.match(/^(\S+) v(\S+)/))
  .filter(Boolean)
  .map(([, name, rev]) => name + '-' + rev)) : null;
const skipRust = new Set(['.cargo', '.git', 'target', 'tests', 'tests.rs', 'benches', 'examples']);
function scanRustTree(dir, prefix, remappedPath) {
  for (const name of walk(dir, '', skipRust)) {
    if (!name.endsWith('.rs')) continue;
    const source = prefix + name;
    scanRust(join(dir, name), source);
    if (remappedPath === undefined) continue;
    for (const root of ['/src/', '/work/src/']) {
      addText(source, 'Rust source paths', root + 'craft-wordcraft/app/' + remappedPath + name);
    }
  }
}
scanRustTree(app, 'app/', '');
for (const pkg of readdirSync(vendor).sort()) {
  if (linked && !linked.has(pkg)) continue;
  const dir = join(vendor, pkg);
  if (statSync(dir).isDirectory()) scanRustTree(dir, 'vendor/' + pkg + '/', '.cargo/wali-vendor/' + pkg + '/');
}
for (const pkg of ['unicode-general-category', 'craft-ui-contract', 'wordcraft-ui-egui', 'craft-proof']) {
  const dir = join(buildDir, pkg);
  if (!existsSync(dir)) continue;
  for (const id of readdirSync(dir).sort()) {
    const out = join(dir, id, 'out');
    if (existsSync(out)) scanRustTree(out, 'build/' + pkg + '/' + id + '/out/');
  }
}

// ICU's baked data generator emits b"..." literals to initialize its tries.
// Match each decoded literal. Pointer-bearing Rust structs remain unassigned.

for (const e of readdirSync(vendor).sort()) {
  if (!/^icu_\w+_data-/.test(e)) continue;
  for (const name of walk(join(vendor, e, 'data'))) {
    if (!name.endsWith('.rs.data')) continue;
    const source = join(vendor, e, 'data', name);
    let index = 0;
    for (const m of readFileSync(source, 'utf8').matchAll(/\bb"((?:[^"\\]|\\[\s\S])*)"/g)) {
      index++;
      if (!/^(?:[ -!#-\[\]-~]|\\(?:x[\da-fA-F]{2}|[0nrt"'\\]))*$/.test(m[1])) continue;
      const decoded = m[1].replace(/\\(x[\da-fA-F]{2}|[0nrt"'\\])/g, (_, code) =>
        code.length === 1 ? rustEscapes[code] : String.fromCharCode(parseInt(code.slice(1), 16)));
      add('vendor/' + e + '/data/' + name + '#' + index, 'ICU baked data', Buffer.from(decoded, 'latin1'));
    }
  }
}

// There is no saved LLD map. An exact match of a large static C object segment
// can still assign it to its input member. Sections with relocations may differ.
const syslib = join(stage, 'root', 'usr', 'lib');
for (const name of readdirSync(syslib).sort()) {
  if (!name.endsWith('.a')) continue;
  for (const [member, object] of arMembers(readFileSync(join(syslib, name)))) {
    if (!object.subarray(0, 8).equals(wasmMagic)) continue;
    const { segments } = readDataSection(object);
    for (const [i, { content }] of segments.entries()) {
      if (content.length < 64 || new Set(content).size < 8) continue;
      add('root/usr/lib/' + name + '(' + member + ')#' + i, name, content);
    }
  }
}

// The Web build's Wasm optimizer splits active data around runs of zeros. For a
// disjoint memory-0 layout, restore the zeros for matching. Charge only bytes
// that are stored in the file. Passive WALI segments are matched individually.
function initializedMemory(segments) {
  if (!segments.length || segments.some((s) => s.address === undefined)) return;
  const ranges = segments.map((s, index) => ({ ...s, index })).sort((a, b) => a.address - b.address);
  const base = ranges[0].address;
  let end = 0;
  for (const range of ranges) {
    range.start = range.address - base;
    if (range.start < end) return;
    end = range.end = range.start + range.content.length;
  }
  if (end > 128 * 1024 * 1024) return;
  const content = Buffer.alloc(end);
  for (const r of ranges) r.content.copy(content, r.start);
  return { content, ranges, base };
}

function firstIntersecting(ranges, start) {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].end <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const bySize = (a, b) => b.bytes.length - a.bytes.length;
const sources = [...candidates.values()].sort(bySize);
function findTextMatches(views, claimed) {
  const matches = new Map();
  for (const [view, { content, ranges }] of views.entries()) {
    for (const range of ranges) {
      for (let start = range.start; start + candidateMinTextBytes <= content.length && start < range.end; start++) {
        if (claimed[range.index][start - range.start]) continue;
        const bucket = textCandidates.get(content.readUInt32LE(start));
        if (!bucket) continue;
        for (const source of bucket.values()) {
          if (!content.subarray(start, start + source.bytes.length).equals(source.bytes)) continue;
          let positions = matches.get(source);
          if (!positions) matches.set(source, positions = []);
          positions.push({ view, start });
        }
      }
    }
  }
  return [...matches].sort(([a], [b]) => bySize(a, b));
}

function* occurrences(views, bytes) {
  for (const [view, { content }] of views.entries()) {
    for (let start = content.indexOf(bytes); start !== -1; start = content.indexOf(bytes, start + 1)) {
      yield { view, start };
    }
  }
}

// LLD initializes the first passive segment with memory.init. Find the unique
// literal destination used to copy the whole segment into memory 0.
function passiveDataBase(code, size) {
  if (!code || !size) return;
  const length = [];
  for (; size >= 0x80; size >>>= 7) length.push((size & 0x7f) | 0x80);
  length.push(size);
  if (size & 0x40) {
    length[length.length - 1] |= 0x80;
    length.push(0);
  }
  const pattern = Buffer.from([0x41, 0, 0x41, ...length, 0xfc, 8, 0, 0]);
  const bases = new Set();
  for (let end = code.indexOf(pattern); end !== -1; end = code.indexOf(pattern, end + 1)) {
    for (let start = Math.max(0, end - 6); start < end - 1; start++) {
      if (code[start] !== 0x41) continue;
      const operand = code.subarray(start + 1, end);
      if (!operand.subarray(0, -1).every((byte) => byte >= 0x80) || operand.at(-1) >= 0x40) continue;
      const base = operand.reduce((value, byte, i) => value + (byte & 0x7f) * 2 ** (7 * i), 0);
      if (base >= 0x400 && base <= 0x7fffffff && base % 4 === 0) bases.add(base);
    }
  }
  if (bases.size === 1) return bases.values().next().value;
}

// rustc's core::panic::Location consists of a string pointer and length,
// followed by two u32s (line and column). Accept only a NUL-terminated staged
// path with in-bounds coordinates, or a Rust sysroot path with plausible
// coordinates. Count these structures separately from exact resource matches.
// Layout source: rust-lang/rust 5df8c02afdf6, library/core/src/panic/location.rs.
function profileRustLocations(segments, code, matched, claimed) {
  const first = segments[0];
  if (first?.flags !== 1) return;
  const { content, fileOffset } = first;
  const base = passiveDataBase(code, content.length);
  if (base === undefined) return;
  const paths = new Map();
  for (const row of matched) {
    if (row.category !== 'Rust source paths') continue;
    const source = row.sources[0];
    const root = source.startsWith('app/') ? app : vendor;
    const path = join(root, source.slice(source.indexOf('/') + 1));
    const lines = readFileSync(path, 'utf8').split(/\r?\n/).map((line) => [...line].length);
    for (const hit of row.occurrences) {
      if (hit.segment === 0) paths.set(hit.offset - fileOffset, { length: row.bytes, lines });
    }
  }
  if (!paths.size) return;
  const found = { memoryBase: base, sourceVerifiedRecords: 0, standardLibraryCandidates: 0 };
  const flags = claimed[0];
  for (let i = 0; i + 16 <= content.length; i += 4) {
    const start = content.readUInt32LE(i) - base;
    const length = content.readUInt32LE(i + 4);
    if (start < 0 || length < 28 || length > 300 || content[start + length] !== 0) continue;
    const line = content.readUInt32LE(i + 8);
    const column = content.readUInt32LE(i + 12);
    if (!line || line > 20000 || !column || column > 1000) continue;
    if (flags.subarray(i, i + 16).some((flag) => flag)) continue;
    const known = paths.get(start);
    if (known && known.length === length && column <= (known.lines[line - 1] ?? -1) + 1) {
      found.sourceVerifiedRecords++;
    } else if (/^\/opt\/rust\/lib\/rustlib\/src\/rust\/library\/[\w/.-]+\.rs$/.test(
      content.toString('utf8', start, start + length),
    )) {
      found.standardLibraryCandidates++;
    } else {
      continue;
    }
    i += 12; // Count each byte only once.
  }
  return {
    ...found,
    sourceVerifiedBytes: found.sourceVerifiedRecords * 16,
    standardLibraryCandidateBytes: found.standardLibraryCandidates * 16,
  };
}

function inspect(file, primary) {
  const wasm = readFileSync(file);
  const { segments, code, ...section } = readDataSection(wasm);
  const claimed = segments.map(({ content }) => new Uint8Array(content.length));
  const image = initializedMemory(segments);
  const views = image ? [image] : segments.map(({ content, fileOffset }, index) => ({
    content, ranges: [{ index, fileOffset, start: 0, end: content.length }],
  }));
  const categories = new Map();
  const sharedCategories = new Map();
  const matched = [];
  let attributedBytes = 0;
  let additionalCopyBytes = 0;
  let sharedAttributedBytes = 0;
  function countSource(source, positions) {
    const { bytes, category, inflatedBytes, inflatedSha256 } = source;
    const hash = source.hash ?? sha256(bytes);
    const occurrences = [];
    let creditedBytes = 0;
    let distinctFullCopies = 0;
    for (const { view, start } of positions) {
      const { ranges, base } = views[view];
      const stop = start + bytes.length;
      const first = firstIntersecting(ranges, start);
      let newlyCredited = 0;
      let fragments = 0;
      for (let i = first; i < ranges.length && ranges[i].start < stop; i++) {
        const range = ranges[i];
        const lo = Math.max(start, range.start) - range.start;
        const hi = Math.min(stop, range.end) - range.start;
        if (lo < hi) fragments++;
        for (let j = lo; j < hi; j++) {
          if (claimed[range.index][j]) continue;
          claimed[range.index][j] = 1;
          newlyCredited++;
        }
      }
      if (!fragments) continue;
      if (newlyCredited === bytes.length) distinctFullCopies++;
      creditedBytes += newlyCredited;
      const range = ranges[first];
      const offset = range.fileOffset + Math.max(0, start - range.start);
      occurrences.push({
        segment: range.index, offset, creditedBytes: newlyCredited,
        ...(base === undefined ? {} : { address: base + start, fragments }),
      });
    }
    if (!creditedBytes) return;
    attributedBytes += creditedBytes;
    additionalCopyBytes += Math.max(0, distinctFullCopies - 1) * bytes.length;
    const sharedBytes = Math.min(primary?.get(hash) ?? 0, creditedBytes);
    sharedAttributedBytes += sharedBytes;
    if (sharedBytes) sharedCategories.set(category, (sharedCategories.get(category) ?? 0) + sharedBytes);
    categories.set(category, (categories.get(category) ?? 0) + creditedBytes);
    matched.push({
      sha256: hash, category, bytes: bytes.length, sources: source.sources, creditedBytes, occurrences,
      ...(inflatedSha256 ? { inflatedBytes, inflatedSha256 } : {}),
    });
  }

  for (const source of sources) countSource(source, occurrences(views, source.bytes));
  for (const [source, positions] of findTextMatches(views, claimed)) countSource(source, positions);

  const plainFonts = new Set(matched.filter((row) => row.category.endsWith('fonts') && !row.inflatedSha256)
    .map((row) => row.sha256));
  const deflatedFontsAlsoStoredRaw = matched.filter((row) => plainFonts.has(row.inflatedSha256))
    .map(({ sources, inflatedSha256, creditedBytes }) => ({ source: sources[0], inflatedSha256, creditedBytes }));

  const unassigned = [];
  const unassignedContents = { zeroBytes: 0, zeroRunBytes: 0, printableUtf8RunBytes: 0 };
  const printable = /[\p{L}\p{N}\p{P}\p{Sc}\p{Sk}\p{Sm}\p{M}\p{Zs}\t\n\r]+/gu;
  const segmentDetails = segments.map(({ content, fileOffset, flags: segmentFlags }, index) => {
    let unassignedZeroBytes = 0;
    let unassignedBytes = 0;
    const flags = claimed[index];
    for (let i = 0; i < flags.length;) {
      if (flags[i]) { i++; continue; }
      const start = i;
      while (i < flags.length && !flags[i]) i++;
      const bytes = i - start;
      unassignedBytes += bytes;
      unassigned.push({ segment: index, offset: fileOffset + start, bytes });
      for (let p = start; p < i;) {
        if (content[p] !== 0) { p++; continue; }
        const first = p;
        while (p < i && content[p] === 0) p++;
        unassignedZeroBytes += p - first;
        if (p - first >= minDataZeros) unassignedContents.zeroRunBytes += p - first;
      }
      for (const [span] of content.toString('utf8', start, i).matchAll(printable)) {
        const length = Buffer.byteLength(span);
        if (length >= minPrintableBytes && /\p{L}{4}/u.test(span)) unassignedContents.printableUtf8RunBytes += length;
      }
    }
    unassignedContents.zeroBytes += unassignedZeroBytes;
    return { fileOffset, bytes: content.length, flags: segmentFlags, unassignedBytes, unassignedZeroBytes };
  });

  return {
    file, sha256: sha256(wasm), section: { ...section, segments: segmentDetails },
    matchScope: image ? 'active memory with zero gaps' : 'individual segment payloads',
    attributedBytes, unassignedBytes: section.segmentBytes - attributedBytes, additionalCopyBytes,
    deflatedFontsAlsoStoredRaw, unassignedContents,
    rustLocationProfile: profileRustLocations(segments, code, matched, claimed),
    ...(primary ? { sharedAttributedBytes, sharedCategories: Object.fromEntries(sharedCategories) } : {}),
    categories: Object.fromEntries([...categories.entries()].filter(([, n]) => n).sort((a, b) => b[1] - a[1])),
    largestUnassignedRanges: unassigned.sort((a, b) => b.bytes - a.bytes).slice(0, 10),
    matched,
  };
}

const main = inspect(wasmFile);
const primary = new Map(main.matched.map((row) => [row.sha256, row.creditedBytes]));
console.log(JSON.stringify([main, ...otherFiles.map((file) => inspect(file, primary))], null, 2));
