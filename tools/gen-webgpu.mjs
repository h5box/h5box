#!/usr/bin/env node
// webgpu.h on the browser's WebGPU (docs/webgpu.md): writes what both ends of it know of the API.
//
//   node tools/gen-webgpu.mjs --from <webgpu.json>   writes src/gpu/webgpu-api.ts from webgpu-headers' webgpu.json
//                                                    (the machine-readable webgpu.yml; ops given before keep their numbers)
//   node tools/gen-webgpu.mjs                        writes tools/toolchain/webgpu/wgpu-gen.h, the C half, from
//                                                    webgpu-api.ts and webgpu-ops.ts, and the Rust declarations of
//                                                    webgpu.h (tools/toolchain/rust/h5box-wgpu/src/ffi.rs) from webgpu-api.ts
//   node tools/gen-webgpu.mjs --check                exits 1 if either is not up to date (the unit tests check them too)
//
// The C half: the ops, the members of each struct as a table that one function walks to put a descriptor in the
// ring (offsets from the header itself, sizes checked against what webgpu-api.ts says), the encoder of each method,
// and whole C functions for the methods the library does not write by hand (webgpu-ops.ts, OWN_C).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const API = path.join(here, '../src/gpu/webgpu-api.ts');
export const OUT = path.join(here, 'toolchain/webgpu/wgpu-gen.h');

// --- webgpu.json → webgpu-api.ts --------------------------------------------------------------------------

/** WebGPU's JS name of a texture format of webgpu.yml (R8_unorm → r8unorm, BC1_RGBA_unorm_srgb → bc1-rgba-unorm-srgb). */
function textureFormat(name) {
  const t = name.toLowerCase().split('_');
  if (/^(bc|astc)/.test(t[0])) return t.join('-');
  if (/^(etc2|eac)/.test(t[0])) return [t[0], t[1] + t[2], ...t.slice(3)].join('-');
  return t.reduce((s, x, i) => s + (i && (x === 'srgb' || x === 'stencil8') ? '-' : '') + x, '');
}

/** Feature names that do not follow the rule (they name a texture format, or a tier). */
const FEATURES = {
  depth32_float_stencil8: 'depth32float-stencil8',
  RG11B10_ufloat_renderable: 'rg11b10ufloat-renderable',
  BGRA8_unorm_storage: 'bgra8unorm-storage',
  texture_formats_tier_1: 'texture-formats-tier1',
  texture_formats_tier_2: 'texture-formats-tier2',
};

/** WGSL language feature names where webgpu.yml differs from WebGPU's JS name. */
const WGSL_FEATURES = {
  packed4x8_integer_dot_product: 'packed_4x8_integer_dot_product',
};

/** Asserts that `WGSL_language_feature_name` enum values fit in the 32-bit handshake bitmask (0..31). */
export function assertWgslFeatureMask(entries) {
  if (entries.length > 32) {
    throw new Error(`WGSL_language_feature_name has ${entries.length} entries (max enum value ${entries.length - 1} > 31)`);
  }
}

/** WebGPU's JS value of entry `name` of enum `e` (null: none, the entry that means "not given"). */
export function jsEnum(e, name) {
  if (name === null || (name === 'undefined' && e !== 'optional_bool')) return null;
  if (e === 'optional_bool') return name === 'true' ? true : name === 'false' ? false : null;
  if (e === 'texture_format') return textureFormat(name);
  if (e === 'vertex_format') return name.replace(/__/g, '-').replace('_B_G_R_A', '-bgra');
  if (e === 'feature_name' && FEATURES[name]) return FEATURES[name];
  if (e === 'WGSL_language_feature_name') return WGSL_FEATURES[name] ?? name;
  return name.toLowerCase().replace(/_/g, '-');
}

/** A member's or argument's kind (see webgpu-ops.ts). */
function kindOf(m) {
  const t = m.type;
  const sentinel = typeof m.default === 'string' && /^constant\..*undefined$|^constant\.whole_(map_)?size$/.test(m.default) ? '?' : '';
  if (t.startsWith('array<')) return `A.${kindOf({ type: t.slice(6, -1) })}`;
  const [base, ref] = t.split('.');
  // A pointer to numbers (SPIR-V's code): an address, as c_void's.
  if (m.pointer && !['struct', 'object'].includes(base)) return 'p';
  switch (base) {
    case 'uint32':
      return 'u32' + sentinel;
    case 'int32':
      return 'i32';
    case 'uint16':
      return 'u16';
    case 'uint64':
      return 'u64' + sentinel;
    case 'usize':
      return 'usize' + sentinel;
    case 'float32':
      return 'f32' + sentinel;
    case 'nullable_float32':
      return 'f32?';
    case 'float64_supertype':
    case 'float64':
      return 'f64';
    case 'bool':
      return 'bool';
    case 'enum':
      return `e.${ref}`;
    case 'bitflag':
      return `b.${ref}`;
    case 'object':
      return `o.${ref}`;
    case 'struct':
      return m.pointer ? `P.${ref}` : `S.${ref}`;
    case 'string_with_default_empty':
    case 'out_string':
      return 's';
    case 'nullable_string':
      return 'n';
    case 'callback':
      return 'x';
    default:
      if (base.startsWith('c_void')) return 'p';
      throw new Error(`no kind for type ${t}`);
  }
}

/** The ops of the methods in `text` (an earlier webgpu-api.ts): "object.method" → op. */
function earlierOps(text) {
  const ops = new Map();
  for (const m of text.matchAll(/^ {2}\[(\d+), '(\w+)', '(\w+)'/gm)) ops.set(`${m[2]}.${m[3]}`, Number(m[1]));
  return ops;
}

export function fromJson(json, { commit, sha256 }, earlier = '') {
  const y = JSON.parse(json);
  const { METHOD_OP } = OPS;
  const q = (v) => (v === null ? 'null' : typeof v === 'boolean' ? String(v) : `'${v}'`);
  const out = [
    `// Generated by tools/gen-webgpu.mjs from webgpu.json of webgpu-headers ${commit} (sha256 ${sha256}): do not edit.`,
    '// What both ends of webgpu.h on the browser\'s WebGPU know of the API (docs/webgpu.md, webgpu-ops.ts): its objects,',
    '// its enums with WebGPU\'s JS values, the members of its structs with their kinds and sizes (wasm32), its methods',
    '// with their ops. webgpu.yml\'s notice follows:',
    '//',
    ...y.__copyright.trimEnd().split('\n').map((l) => `//   ${l}`.trimEnd()),
    '//',
    '//   with the licence of webgpu-headers (LICENSE):',
    '//',
    ...LICENSE.trimEnd().split('\n').map((l) => `//   ${l}`.trimEnd()),
    '',
    `export const HEADERS_COMMIT = '${commit}';`,
    '',
    '/** The objects; an object\'s type is its index + 1. */',
    `export const OBJECTS: readonly string[] = [${y.objects.map((o) => q(o.name)).join(', ')}];`,
    '',
    '/** The enums: entry `value` is WebGPU\'s JS value of value `value` (null: none). */',
    'export const ENUMS: Record<string, readonly (string | boolean | null)[]> = {',
  ];
  for (const e of y.enums) {
    if (e.name === 'WGSL_language_feature_name') assertWgslFeatureMask(e.entries);
    out.push(`  ${e.name}: [${e.entries.map((x) => q(jsEnum(e.name, x?.name ?? null))).join(', ')}],`);
  }
  out.push('};', '');
  // Sizes in wasm32: the asserts in wgpu-gen.h check the header has the members this says.
  const structs = new Map(y.structs.map((s) => [s.name, s]));
  const layout = new Map();
  const sizeOf = (kind) => {
    if (/^(u32|i32|f32|bool|usize|e\.|o\.|P\.|p)/.test(kind)) return [4, 4];
    if (kind.startsWith('u16')) return [2, 2];
    if (/^(u64|f64|b\.)/.test(kind)) return [8, 8];
    if (kind === 's' || kind === 'n') return [8, 4];
    if (kind.startsWith('S.')) return structLayout(kind.slice(2));
    throw new Error(kind);
  };
  const callbackSize = (name) => (y.callbacks.find((c) => c.name === name).style === 'callback_mode' ? 20 : 16);
  function structLayout(name) {
    if (layout.has(name)) return layout.get(name);
    const s = structs.get(name);
    let size = s.type === 'extension' ? 8 : s.type === 'standalone' ? 0 : 4;
    let align = 4;
    const put = ([sz, al]) => {
      size = Math.ceil(size / al) * al + sz;
      align = Math.max(align, al);
    };
    for (const m of s.members ?? []) {
      const k = kindOf(m);
      if (k.startsWith('A.')) {
        put([4, 4]);
        put([4, 4]);
      } else if (k === 'x') put([callbackSize(m.type.split('.')[1]), 4]);
      else put(sizeOf(k));
    }
    const r = [Math.ceil(size / align) * align, align];
    layout.set(name, r);
    return r;
  }
  const sTypes = y.enums.find((e) => e.name === 's_type').entries.map((x) => x?.name ?? null);
  out.push(
    '/**',
    ' * The structs: their members, [name, kind] (webgpu-ops.ts); `chain`: whether it has nextInChain (`in`) or is in',
    ' * one, with its sType (`ext`); `size`: sizeof in wasm32.',
    ' */',
    'export interface StructSpec {',
    '  members: readonly (readonly [string, string])[];',
    "  chain?: 'in' | 'ext';",
    '  sType?: number;',
    '  size: number;',
    '}',
    'export const STRUCTS: Record<string, StructSpec> = {',
  );
  for (const s of y.structs) {
    const members = (s.members ?? []).map((m) => `['${m.name}', '${kindOf(m)}']`).join(', ');
    const chain = s.type === 'extension' ? `, chain: 'ext', sType: ${sTypes.indexOf(s.name)}` : s.type === 'standalone' ? '' : ", chain: 'in'";
    if (s.type === 'extension' && sTypes.indexOf(s.name) < 0) throw new Error(`no sType for ${s.name}`);
    out.push(`  ${s.name}: { members: [${members}]${chain}, size: ${structLayout(s.name)[0]} },`);
  }
  out.push('};', '');
  // Methods: ops kept from before, new ones after the last.
  const ops = earlierOps(earlier);
  let next = Math.max(METHOD_OP - 1, ...ops.values()) + 1;
  out.push(
    '/** The methods: [op, object, name, argument kinds, what it returns (null: nothing), its callback (null: none)]. */',
    'export const METHODS: readonly (readonly [number, string, string, readonly string[], string | null, string | null])[] = [',
  );
  for (const o of y.objects) {
    for (const m of o.methods ?? []) {
      const key = `${o.name}.${m.name}`;
      if (!ops.has(key)) ops.set(key, next++);
      const args = (m.args ?? []).map((a) => `'${a.type.startsWith('c_void') ? 'p' : kindOf(a)}'`);
      const ret = m.returns ? `'${m.returns.type.startsWith('c_void') ? 'p' : kindOf(m.returns)}'` : 'null';
      out.push(`  [${ops.get(key)}, '${o.name}', '${m.name}', [${args.join(', ')}], ${ret}, ${m.callback ? `'${m.callback.split('.')[1]}'` : 'null'}],`);
    }
  }
  out.push('];', '');
  // For the Rust declarations only (generateRust; webgpu.ts does not import them, so they are not in its bundle).
  out.push('/** The bitflags (webgpu.h\'s WGPUFlags, 64 bits): [entry, value]. */');
  out.push('export const BITFLAGS: Record<string, readonly (readonly [string, number])[]> = {');
  for (const b of y.bitflags) {
    const value = (e, i) => (e.value_combination ? e.value_combination.reduce((v, n) => v | (1 << (b.entries.findIndex((x) => x.name === n) - 1)), 0) : i && 1 << (i - 1));
    out.push(`  ${b.name}: [${b.entries.map((e, i) => `['${e.name}', ${value(e, i)}]`).join(', ')}],`);
  }
  out.push('};', '');
  // An argument that points to an object (the device in the device-lost callback): *o.
  const argKind = (a) => (a.pointer && a.type.startsWith('object.') ? '*' : '') + kindOf(a);
  out.push(
    '/** The callbacks: their arguments\' kinds (before the two userdata; *o. points to an object); `mode`: whether their info has one. */',
    'export const CALLBACKS: Record<string, { args: readonly string[]; mode: boolean }> = {',
  );
  for (const c of y.callbacks) out.push(`  ${c.name}: { args: [${c.args.map((a) => `'${argKind(a)}'`).join(', ')}], mode: ${c.style === 'callback_mode'} },`);
  out.push('};', '');
  out.push(
    '/** The functions of no object, and each struct\'s FreeMembers: [name, argument kinds, what it returns (null: nothing)]. */',
    'export const FUNCTIONS: readonly (readonly [string, readonly string[], string | null])[] = [',
  );
  for (const f of y.functions) out.push(`  ['${f.name}', [${(f.args ?? []).map((a) => `'${kindOf(a)}'`).join(', ')}], ${f.returns ? `'${kindOf(f.returns)}'` : 'null'}],`);
  for (const s of y.structs) if (s.free_members) out.push(`  ['${s.name}_free_members', ['S.${s.name}'], null],`);
  out.push('];', '');
  return out.join('\n');
}

// --- webgpu-api.ts → wgpu-gen.h ------------------------------------------------------------------------------

/** snake_case → PascalCase, as webgpu.h names types and functions (texel_copy_buffer_info → TexelCopyBufferInfo). */
export const pascal = (s) => s.split('_').map((t) => t[0].toUpperCase() + t.slice(1)).join('');
/** snake_case → camelCase, as webgpu.h and WebGPU's JS name members (depth_or_array_layers → depthOrArrayLayers). */
export const camel = (s) => s.split('_').map((t, i) => (i ? t[0].toUpperCase() + t.slice(1) : t)).join('');
/** The count member of array member `name` (entries → entryCount, present_modes → presentModeCount). */
const countOf = (name) => camel(name.replace(/ies$/, 'y').replace(/s$/, '')) + 'Count';

/** Kinds as the C walker knows them. */
const K = ['end', 'u32', 'i32', 'u16', 'f32', 'f64', 'u64', 'usize', 'bool', 'enum', 'flags', 'object', 'string', 'nstring', 'struct', 'ptr', 'array', 'skip', 'chain'];
const kcode = (k) => K.indexOf(k);
/** The walker's kind of a kind of webgpu-api.ts. */
function walkKind(kind) {
  const k = kind.replace('?', '');
  if (/^(u32|i32|u16|f32|f64|u64|usize|bool)$/.test(k)) return k;
  return { e: 'enum', b: 'flags', o: 'object', S: 'struct', P: 'ptr', A: 'array' }[k[0]] ?? { s: 'string', n: 'nstring', x: 'skip', p: 'skip' }[k];
}

/** The C type of a kind (an argument's), and for an array the pair. */
function cType(kind) {
  const k = kind.replace('?', '');
  const simple = { u32: 'uint32_t', i32: 'int32_t', u16: 'uint16_t', f32: 'float', f64: 'double', u64: 'uint64_t', usize: 'size_t', bool: 'WGPUBool', s: 'WGPUStringView', n: 'WGPUStringView', p: 'void *' };
  if (simple[k]) return simple[k];
  const [base, ref] = [k[0], k.slice(2)];
  if (base === 'P') return `WGPU${pascal(ref)} const *`;
  return `WGPU${pascal(ref)}`;
}

/** Words a direct argument takes (an array's: its count word; the elements follow). */
const directWords = (k) => (/^(u64|f64)/.test(k) ? 2 : 1);

/** C's expression of a word of direct argument `a` of kind `k`. */
function cWord(k, a) {
  if (k.startsWith('f32')) return `h5w_f32(${a})`;
  if (k.startsWith('o.')) return `h5w_id(${a})`;
  if (k === 'bool') return `(${a} ? 1u : 0u)`;
  return `(uint32_t)(${a})`;
}

export async function generateC() {
  const api = await import(`${API}?${Date.now()}`);
  const ops = await import(path.join(here, '../src/gpu/webgpu-ops.ts'));
  assertWgslFeatureMask(api.ENUMS.WGSL_language_feature_name);
  const names = Object.keys(api.STRUCTS);
  const idx = (s) => names.indexOf(s);
  const out = [
    '/* Generated by tools/gen-webgpu.mjs from src/gpu/webgpu-api.ts and webgpu-ops.ts: do not edit.',
    ` * webgpu.h of webgpu-headers ${api.HEADERS_COMMIT} (BSD-3-Clause, its notice in webgpu-api.ts); h5box's own`,
    ' * (SPDX-License-Identifier: Apache-2.0 OR MIT). Included once, by wgpu.c, after h5wgpu.h. */',
    '',
    `#define H5W_VERSION ${ops.WEBGPU_VERSION}`,
    `#define H5W_SURFACE_KEY 0x${ops.SURFACE_KEY.toString(16)}u`,
    `#define H5W_EVENT_RING_BYTES ${ops.EVENT_RING_BYTES}`,
    `#define H5W_MAX_DYNAMIC_OFFSETS ${ops.MAX_DYNAMIC_OFFSETS}`,
  ];
  for (const [k, v] of Object.entries(ops.OWN)) out.push(`#define H5W_OP_${k} 0x${v.toString(16)}`);
  for (const [k, v] of Object.entries(ops.EVENT)) out.push(`#define H5W_EVENT_${k} ${v}`);
  out.push('', '/* The objects\' types. */');
  api.OBJECTS.forEach((o, i) => out.push(`#define H5W_T_${o} ${i + 1}`));
  out.push(`#define H5W_TYPES ${api.OBJECTS.length + 1}`, '', '/* The methods\' ops. */');
  for (const [op, o, m] of api.METHODS) out.push(`#define H5W_OP_${o}_${m} 0x${op.toString(16)}`);
  out.push('', '/* The walker\'s kinds (wgpu.c, h5w_put_value). */');
  K.forEach((k, i) => out.push(`#define H5W_K_${k.toUpperCase()} ${i}`));
  out.push('', '/* The structs: their numbers, sizes checked against the header. */');
  names.forEach((s, i) => out.push(`#define H5W_S_${s} ${i}`));
  for (const s of names) out.push(`_Static_assert(sizeof(WGPU${pascal(s)}) == ${api.STRUCTS[s].size}, "webgpu.h's WGPU${pascal(s)} is not webgpu-api.ts's");`);
  out.push('', '/* Each struct\'s members: kind, element kind (arrays), struct (struct, pointer, array of structs), offset, the count\'s offset (arrays). */');
  for (const s of names) {
    const spec = api.STRUCTS[s];
    const T = `WGPU${pascal(s)}`;
    out.push(`static const struct h5w_member h5w_m_${s}[] = {`);
    for (const [m, kind] of spec.members) {
      const wk = walkKind(kind);
      const off = `offsetof(${T}, ${camel(m)})`;
      if (wk === 'array') {
        const ek = kind.slice(2);
        const ref = ek.startsWith('S.') ? idx(ek.slice(2)) : 0;
        out.push(`  {H5W_K_ARRAY, H5W_K_${walkKind(ek).toUpperCase()}, ${ref}, ${off}, offsetof(${T}, ${countOf(m)})},`);
      } else {
        const ref = wk === 'struct' || wk === 'ptr' ? idx(kind.slice(2)) : 0;
        out.push(`  {H5W_K_${wk.toUpperCase()}, 0, ${ref}, ${off}, 0},`);
      }
    }
    if (spec.chain === 'in') out.push(`  {H5W_K_CHAIN, 0, 0, offsetof(${T}, nextInChain), 0},`);
    out.push('  {H5W_K_END, 0, 0, 0, 0},', '};');
  }
  out.push('static const struct h5w_struct h5w_structs[] = {');
  for (const s of names) out.push(`  {h5w_m_${s}, sizeof(WGPU${pascal(s)}), ${api.STRUCTS[s].sType ?? 0}},`);
  out.push('};', `#define H5W_STRUCTS ${names.length}`, '');
  // Encoders and functions.
  out.push('/* Each method\'s encoder: its command, [object][ids][future][arguments]. */');
  const fns = [];
  for (const [, o, m, args, ret, callback] of api.METHODS) {
    const key = `${o}.${m}`;
    // Methods with data or pointers (writeBuffer, getMappedRange): by hand, encoders too.
    if (args.includes('p') || ret === 'p') continue;
    const made = [...(ret?.startsWith('o.') ? ['id'] : []), ...(ops.MADE[key] ?? [])];
    const params = [`WGPU${pascal(o)} self`, ...made.map((n) => `uint32_t ${n}`), ...(callback ? ['uint32_t future'] : [])];
    const cargs = [];
    args.forEach((k, i) => {
      if (k.startsWith('A.')) {
        params.push(`size_t a${i}Count`, `${cType(k.slice(2))} const *a${i}`);
        cargs.push(`a${i}Count`, `a${i}`);
      } else {
        params.push(`${cType(k)} a${i}`);
        cargs.push(`a${i}`);
      }
    });
    const op = `H5W_OP_${o}_${m}`;
    const head = ['h5w_id(self)', ...made, ...(callback ? ['future'] : [])];
    out.push(`static inline void h5w_put_${o}_${m}(${params.join(', ')}) {`);
    if (ops.isDirect(args)) {
      const fixed = head.length + args.reduce((n, k) => n + directWords(k), 0);
      const arr = args.at(-1)?.startsWith('A.') ? `a${args.length - 1}` : null;
      // A last array of u32 (setBindGroup's dynamic offsets): past the most there are, its count alone.
      const words = args.at(-1) === 'A.u32' ? `(${arr}Count <= H5W_MAX_DYNAMIC_OFFSETS ? ${arr}Count : 0)` : `${arr}Count`;
      out.push(`  uint32_t *w = h5_begin(${op}, ${fixed}${arr ? ` + (int)${words}` : ''}, 0);`, '  if (!w) return;');
      let n = 0;
      for (const h of head) out.push(`  w[${n++}] = ${h};`);
      args.forEach((k, i) => {
        if (k === 'A.u32') {
          out.push(`  w[${n}] = (uint32_t)a${i}Count;`, `  if (a${i}Count && a${i}Count <= H5W_MAX_DYNAMIC_OFFSETS) memcpy(&w[${n + 1}], a${i}, a${i}Count * 4);`);
          n++;
        } else if (k.startsWith('A.o.')) {
          out.push(`  w[${n}] = (uint32_t)a${i}Count;`, `  for (size_t k = 0; k < a${i}Count; k++) w[${n + 1} + k] = h5w_id(a${i}[k]);`);
          n++;
        } else if (/^(u64|f64)/.test(k)) {
          out.push(`  h5w_put64(&w[${n}], &a${i}, sizeof a${i});`);
          n += 2;
        } else out.push(`  w[${n++}] = ${cWord(k, `a${i}`)};`);
      });
      out.push('  h5_end();', '}');
    } else {
      out.push('  struct h5w_buf *b = h5w_stream();');
      args.forEach((k, i) => {
        const wk = walkKind(k);
        if (wk === 'array') {
          const ek = k.slice(2);
          const ref = ek.startsWith('S.') ? `H5W_S_${ek.slice(2)}` : '0';
          out.push(`  h5w_put_array(b, H5W_K_${walkKind(ek).toUpperCase()}, ${ref}, a${i}, a${i}Count);`);
        } else {
          const ref = wk === 'struct' || wk === 'ptr' ? `H5W_S_${k.slice(2)}` : '0';
          const v = wk === 'ptr' ? `a${i}` : `&a${i}`;
          out.push(`  h5w_put_value(b, H5W_K_${wk.toUpperCase()}, ${ref}, ${v});`);
        }
      });
      out.push(`  h5w_send(${op}, ${head.length}, (uint32_t[]){${head.join(', ')}}, b);`, '}');
    }
    if (ops.OWN_C.has(key) || callback) continue;
    // The whole function: put the command; a method that makes an object gives it its id first.
    const cparams = [`WGPU${pascal(o)} self`];
    args.forEach((k, i) => {
      if (k.startsWith('A.')) cparams.push(`size_t a${i}Count`, `${cType(k.slice(2))} const *a${i}`);
      else cparams.push(`${cType(k)} a${i}`);
    });
    const fn = `wgpu${pascal(o)}${pascal(m)}`;
    if (ret?.startsWith('o.')) {
      const t = ret.slice(2);
      fns.push(`WGPU_EXPORT WGPU${pascal(t)} ${fn}(${cparams.join(', ')}) {`, `  struct h5w_object *x = h5w_make(H5W_T_${t}, sizeof(struct h5w_object));`, '  if (!x) return NULL;');
      fns.push(`  h5w_put_${o}_${m}(self, x->id${cargs.length ? ', ' + cargs.join(', ') : ''});`, `  return (WGPU${pascal(t)})x;`, '}');
    } else fns.push(`WGPU_EXPORT void ${fn}(${cparams.join(', ')}) {`, `  h5w_put_${o}_${m}(self${cargs.length ? ', ' + cargs.join(', ') : ''});`, '}');
  }
  out.push('', '/* The methods the library does not write by hand: their commands only. */', ...fns, '');
  // Every object's reference counting.
  out.push('/* Every object: a reference more, one less (the last one tells the worker to forget it, wgpu.c). */');
  for (const o of api.OBJECTS) {
    out.push(`WGPU_EXPORT void wgpu${pascal(o)}AddRef(WGPU${pascal(o)} self) { h5w_add_ref((struct h5w_object *)self); }`);
    out.push(`WGPU_EXPORT void wgpu${pascal(o)}Release(WGPU${pascal(o)} self) { h5w_release((struct h5w_object *)self); }`);
  }
  out.push('');
  return out.join('\n');
}

// --- webgpu-api.ts → ffi.rs -----------------------------------------------------------------------------------

export const RUST_OUT = path.join(here, 'toolchain/rust/h5box-wgpu/src/ffi.rs');

/** A Rust constant's name for WebGPU's JS value `v` of an enum (rgba8unorm-srgb → RGBA8UNORM_SRGB, 2d → D2D). */
const rustEnum = (v) => {
  const s = String(v).replace(/[-.]/g, '_').toUpperCase();
  return /^[0-9]/.test(s) ? `D${s}` : s;
};

/** A member's name in Rust (a keyword escaped). */
const rustName = (n) => (['type', 'ref', 'mod', 'fn', 'loop', 'move', 'match', 'self', 'struct', 'impl'].includes(n) ? `r#${n}` : n);

/** The Rust type of a kind; `ret`: what a function returns (a pointer it gives is mutable). */
function rustType(kind, ret = false) {
  const k = kind.replace('?', '');
  const simple = { u32: 'u32', i32: 'i32', u16: 'u16', f32: 'f32', f64: 'f64', u64: 'u64', usize: 'usize', bool: 'WGPUBool', s: 'WGPUStringView', n: 'WGPUStringView' };
  if (simple[k]) return simple[k];
  if (k === 'p') return ret ? '*mut c_void' : '*const c_void';
  if (k.startsWith('*o.')) return `*const WGPU${pascal(k.slice(3))}`;
  if (k.startsWith('P.')) return `*const WGPU${pascal(k.slice(2))}`;
  if (/^[ebosS]\./.test(k)) return `WGPU${pascal(k.slice(2))}`;
  throw new Error(`no Rust type for kind ${kind}`);
}

/** A member's value in the struct's Default: webgpu.h's INIT macros' "undefined" where the kind has one, else zero. */
function rustDefault(kind) {
  if (kind.endsWith('?')) return { u32: 'u32::MAX', u64: 'u64::MAX', usize: 'usize::MAX', f32: 'f32::NAN' }[kind.slice(0, -1)];
  if (kind === 's' || kind === 'n') return 'WGPUStringView::NULL';
  if (kind.startsWith('S.') || kind === 'x') return 'Default::default()';
  if (/^(P\.|o\.|p$)/.test(kind)) return 'core::ptr::null_mut()';
  if (kind === 'f32' || kind === 'f64') return '0.0';
  return '0';
}

/** The Rust declarations of webgpu.h for the wgpu backend (tools/toolchain/rust/h5box-wgpu, docs/webgpu.md). */
export async function generateRust() {
  const api = await import(`${API}?${Date.now()}`);
  const out = [
    '// Generated by tools/gen-webgpu.mjs from src/gpu/webgpu-api.ts: do not edit.',
    `// webgpu.h of webgpu-headers ${api.HEADERS_COMMIT} (BSD-3-Clause, its notice in webgpu-api.ts) for Rust, laid out as`,
    "// in wasm32 (the sizes are checked at compile time); h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).",
    '#![allow(non_camel_case_types, non_snake_case, non_upper_case_globals, dead_code, unused_imports, clippy::all)]',
    '',
    'use core::ffi::c_void;',
    '',
    'pub type WGPUBool = u32;',
    'pub type WGPUFlags = u64;',
    '/** The length of a string view that ends at a NUL (WGPU_STRLEN). */',
    'pub const WGPU_STRLEN: usize = usize::MAX;',
    '/** The rest of a buffer (WGPU_WHOLE_SIZE). */',
    'pub const WGPU_WHOLE_SIZE: u64 = u64::MAX;',
    '',
    '#[repr(C)]',
    '#[derive(Clone, Copy, Debug)]',
    'pub struct WGPUStringView {',
    '    pub data: *const u8,',
    '    pub length: usize,',
    '}',
    'impl WGPUStringView {',
    '    /** No string (WGPU_STRING_VIEW_INIT). */',
    '    pub const NULL: Self = Self { data: core::ptr::null(), length: WGPU_STRLEN };',
    '}',
    'impl Default for WGPUStringView {',
    '    fn default() -> Self {',
    '        Self::NULL',
    '    }',
    '}',
    '',
    '#[repr(C)]',
    '#[derive(Clone, Copy, Debug)]',
    'pub struct WGPUChainedStruct {',
    '    pub next: *mut WGPUChainedStruct,',
    '    pub sType: WGPUSType,',
    '}',
    '',
    '// The objects.',
  ];
  for (const o of api.OBJECTS) {
    const T = `WGPU${pascal(o)}`;
    out.push(`#[repr(C)]`, `pub struct ${T}Impl {`, '    _private: [u8; 0],', '}', `pub type ${T} = *mut ${T}Impl;`);
  }
  out.push('', '// The enums: one module of constants each, named after WebGPU\'s JS values (the first value with none: UNDEFINED).');
  for (const [e, values] of Object.entries(api.ENUMS)) {
    out.push(`pub type WGPU${pascal(e)} = u32;`, `pub mod ${e.toLowerCase()} {`);
    const first = values.indexOf(null);
    values.forEach((v, i) => {
      if (v !== null) out.push(`    pub const ${rustEnum(v)}: u32 = ${i};`);
      else if (i === first) out.push(`    pub const UNDEFINED: u32 = ${i};`);
    });
    out.push('}');
  }
  out.push('', '// The bitflags.');
  for (const [b, entries] of Object.entries(api.BITFLAGS)) {
    out.push(`pub type WGPU${pascal(b)} = WGPUFlags;`, `pub mod ${b} {`);
    for (const [n, v] of entries) out.push(`    pub const ${n.toUpperCase()}: u64 = ${v};`);
    out.push('}');
  }
  out.push('', '// The callbacks and their infos.');
  for (const [c, { args, mode }] of Object.entries(api.CALLBACKS)) {
    const T = `WGPU${pascal(c)}Callback`;
    const params = args.map((k, i) => `a${i}: ${rustType(k)}`).concat(['userdata1: *mut c_void', 'userdata2: *mut c_void']);
    out.push(`pub type ${T} = Option<unsafe extern "C" fn(${params.join(', ')})>;`);
    out.push('#[repr(C)]', '#[derive(Clone, Copy, Debug)]', `pub struct ${T}Info {`, '    pub nextInChain: *mut WGPUChainedStruct,');
    if (mode) out.push('    pub mode: WGPUCallbackMode,');
    out.push(`    pub callback: ${T},`, '    pub userdata1: *mut c_void,', '    pub userdata2: *mut c_void,', '}');
    out.push(`impl Default for ${T}Info {`, '    fn default() -> Self {', '        Self {', '            nextInChain: core::ptr::null_mut(),');
    if (mode) out.push('            mode: 0,');
    out.push('            callback: None,', '            userdata1: core::ptr::null_mut(),', '            userdata2: core::ptr::null_mut(),', '        }', '    }', '}');
  }
  // A member's kind: a callback info's from its name (device_lost_callback_info → device_lost).
  const memberKind = (m, kind) => {
    if (kind !== 'x') return kind;
    const c = m.replace(/_callback_info$/, '');
    if (!api.CALLBACKS[c]) throw new Error(`no callback for member ${m}`);
    return `x.${c}`;
  };
  out.push('', '// The structs.');
  for (const [s, spec] of Object.entries(api.STRUCTS)) {
    const T = `WGPU${pascal(s)}`;
    const fields = [];
    if (spec.chain === 'in') fields.push(['nextInChain', '*mut WGPUChainedStruct', 'core::ptr::null_mut()']);
    if (spec.chain === 'ext') fields.push(['chain', 'WGPUChainedStruct', `WGPUChainedStruct { next: core::ptr::null_mut(), sType: ${spec.sType} }`]);
    for (const [m, k] of spec.members) {
      const kind = memberKind(m, k);
      if (kind.startsWith('A.')) {
        fields.push([countOf(m), 'usize', '0'], [camel(m), `*const ${rustType(kind.slice(2))}`, 'core::ptr::null()']);
      } else if (kind.startsWith('x.')) {
        fields.push([camel(m), `WGPU${pascal(kind.slice(2))}CallbackInfo`, 'Default::default()']);
      } else {
        const t = kind === 'p' ? '*mut c_void' : rustType(kind);
        fields.push([camel(m), t, t.startsWith('*const') ? 'core::ptr::null()' : rustDefault(kind)]);
      }
    }
    out.push('#[repr(C)]', '#[derive(Clone, Copy, Debug)]', `pub struct ${T} {`);
    for (const [n, t] of fields) out.push(`    pub ${rustName(n)}: ${t},`);
    out.push('}', `impl Default for ${T} {`, '    fn default() -> Self {', '        Self {');
    for (const [n, , d] of fields) out.push(`            ${rustName(n)}: ${d},`);
    out.push('        }', '    }', '}');
  }
  out.push('', '// The sizes webgpu-api.ts gives, which wgpu-gen.h checks against the header.', '#[cfg(target_pointer_width = "32")]', 'const _: () = {');
  for (const [s, spec] of Object.entries(api.STRUCTS)) out.push(`    assert!(core::mem::size_of::<WGPU${pascal(s)}>() == ${spec.size});`);
  for (const [c, { mode }] of Object.entries(api.CALLBACKS)) out.push(`    assert!(core::mem::size_of::<WGPU${pascal(c)}CallbackInfo>() == ${mode ? 20 : 16});`);
  out.push('};', '', '// The functions.', 'unsafe extern "C" {');
  const params = (args) =>
    args.flatMap((k, i) => (k.startsWith('A.') ? [`a${i}Count: usize`, `a${i}: *const ${rustType(k.slice(2))}`] : [`a${i}: ${rustType(k)}`]));
  const ret = (r) => (r ? ` -> ${rustType(r, true)}` : '');
  for (const [name, args, r] of api.FUNCTIONS) out.push(`    pub fn wgpu${pascal(name)}(${params(args).join(', ')})${ret(r)};`);
  for (const [, o, m, args, r, callback] of api.METHODS) {
    const ps = [`self_: WGPU${pascal(o)}`, ...params(args), ...(callback ? [`callbackInfo: WGPU${pascal(callback)}CallbackInfo`] : [])];
    out.push(`    pub fn wgpu${pascal(o)}${pascal(m)}(${ps.join(', ')})${callback ? ' -> WGPUFuture' : ret(r)};`);
  }
  for (const o of api.OBJECTS) {
    out.push(`    pub fn wgpu${pascal(o)}AddRef(self_: WGPU${pascal(o)});`, `    pub fn wgpu${pascal(o)}Release(self_: WGPU${pascal(o)});`);
  }
  out.push('}', '');
  return out.join('\n');
}

/** webgpu-ops.ts's constants (fromJson needs METHOD_OP). */
const OPS = await import(path.join(here, '../src/gpu/webgpu-ops.ts'));

/** webgpu-headers' LICENSE, which the generated tables carry with webgpu.yml's notice. */
const LICENSE = `BSD 3-Clause License

Copyright (c) 2019, "WebGPU native" developers
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const from = process.argv.indexOf('--from');
  if (from > 0) {
    const file = process.argv[from + 1];
    const json = fs.readFileSync(file, 'utf8');
    const { createHash } = await import('node:crypto');
    const commit = process.argv[process.argv.indexOf('--commit') + 1];
    if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('--commit <webgpu-headers commit> with --from');
    const sha256 = createHash('sha256').update(json).digest('hex');
    fs.writeFileSync(API, fromJson(json, { commit, sha256 }, fs.existsSync(API) ? fs.readFileSync(API, 'utf8') : ''));
  } else {
    let stale = false;
    for (const [file, text] of [[OUT, await generateC()], [RUST_OUT, await generateRust()]]) {
      if (!process.argv.includes('--check')) fs.writeFileSync(file, text);
      else if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
        console.error(`${path.relative(process.cwd(), file)} is not up to date: node tools/gen-webgpu.mjs`);
        stale = true;
      }
    }
    if (stale) process.exit(1);
  }
}
