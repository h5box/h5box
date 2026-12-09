// webgpu.h on the browser's WebGPU (src/gpu/webgpu.ts, docs/webgpu.md), the parts that need no browser: the C half
// is what the generator writes; WebGPU's JS names of webgpu.yml's enums; commands as the library puts them (encoded
// here as tools/toolchain/webgpu/wgpu.c's walker does, from the same tables) carried out on a WebGPU of the test's
// own, with what each call got; ids, futures answered in the event ring (which rings its bell: the library's wait
// sleeps on it), errors; what makes no sense ends the ring; the kernel's sessions by API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { assertWgslFeatureMask, generateC, generateRust, OUT, RUST_OUT } from '../../tools/gen-webgpu.mjs';
import { DATA_INLINE, DATA_POINTER } from '../../src/gpu/commands.ts';
import { GPU_API_GLES, GPU_API_WEBGPU, type ToGpu } from '../../src/gpu/protocol.ts';
import { BELL, RESULT, RingError, RingReader, RingWriter, STATE, STATE_LOST, STATE_OK } from '../../src/gpu/ring.ts';
import { GpuSession, type SessionHost } from '../../src/gpu/session.ts';
import { WebGpuSession, type WebGpuHost } from '../../src/gpu/webgpu.ts';
import { ENUMS, METHODS, STRUCTS } from '../../src/gpu/webgpu-api.ts';
import { EVENT, isDirect, isWebGpu, MADE, MAX_DYNAMIC_OFFSETS, METHOD_OP, OWN, SURFACE_KEY, WEBGPU_VERSION } from '../../src/gpu/webgpu-ops.ts';
import { Gpu } from '../../src/kernel/gpu.ts';
import type { Kernel } from '../../src/kernel/kernel.ts';
import { Mm } from '../../src/kernel/mm.ts';
import type { Process } from '../../src/kernel/task.ts';
import { E, type KError } from '../../src/shared/errno.ts';

const op = (key: string): number => METHODS.find(([, o, m]) => `${o}.${m}` === key)![0];
const value = (e: string, v: string): number => ENUMS[e].indexOf(v);

/** A stream as wgpu.c's walker makes it: `v` of kind `kind`, structs given with webgpu.yml's member names. */
function put(w: number[], kind: string, v: unknown): void {
  const k = kind.replace('?', '');
  const enc = new TextEncoder();
  if (k === 'x' || k === 'p') return;
  // A member not given: webgpu.h's "undefined" (the INIT macros' value) where it has one.
  if (v === undefined && kind.endsWith('?')) v = k === 'f32' ? NaN : k === 'u64' ? 0xffffffffffffffffn : 0xffffffff;
  if (k === 'u64' || k === 'f64') {
    const b = new DataView(new ArrayBuffer(8));
    if (k === 'f64') b.setFloat64(0, (v as number) ?? 0, true);
    else b.setBigUint64(0, BigInt((v as number | bigint | undefined) ?? 0), true);
    w.push(b.getUint32(0, true), b.getUint32(4, true));
  } else if (k === 'f32') {
    const b = new DataView(new ArrayBuffer(4));
    b.setFloat32(0, (v as number) ?? 0, true);
    w.push(b.getUint32(0, true));
  } else if (k === 's' || k === 'n') {
    if (v === undefined || v === null) return void w.push(k === 'n' ? 0xffffffff : 0);
    const b = enc.encode(v as string);
    w.push(b.length);
    const padded = new Uint8Array(Math.ceil(b.length / 4) * 4);
    padded.set(b);
    w.push(...new Uint32Array(padded.buffer));
  } else if (k.startsWith('S.')) putStruct(w, k.slice(2), (v ?? {}) as Record<string, unknown>);
  else if (k.startsWith('P.')) {
    w.push(v ? 1 : 0);
    if (v) putStruct(w, k.slice(2), v as Record<string, unknown>);
  } else if (k.startsWith('A.')) {
    const a = (v ?? []) as unknown[];
    w.push(a.length);
    for (const e of a) put(w, k.slice(2), e);
  } else if (k.startsWith('e.')) w.push(typeof v === 'string' ? value(k.slice(2), v) : ((v as number) ?? 0));
  else w.push(((v as number) ?? 0) >>> 0);
}

function putStruct(w: number[], name: string, o: Record<string, unknown>): void {
  const spec = STRUCTS[name];
  for (const [m, kind] of spec.members) put(w, kind, o[m]);
  if (spec.chain !== 'in') return;
  for (const [ext, v] of (o.$chain ?? []) as [string, Record<string, unknown>][]) {
    w.push(STRUCTS[ext].sType!);
    putStruct(w, ext, v);
  }
  w.push(0);
}

/** A WebGPU of the test's own: objects that record what was called on them. */
function fakeGpu() {
  const calls: string[] = [];
  const object = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
    new Proxy(
      { name, ...extra },
      {
        get(t, p) {
          if (p === 'toJSON') return () => `<${name}>`;
          if (p in t || typeof p !== 'string' || p === 'then') return (t as Record<string, unknown>)[p as string];
          return (...args: unknown[]) => {
            // writeBuffer(buffer, offset, memory, dataOffset, size): the bytes it takes.
            if (p === 'writeBuffer' && args.length === 5) args = [args[0], args[1], (args[2] as Uint8Array).subarray(args[3] as number, (args[3] as number) + (args[4] as number))];
            calls.push(`${name}.${p}(${JSON.stringify(args, (_k, x) => (ArrayBuffer.isView(x) ? `bytes:${Array.from(x as Uint8Array).join(',')}` : x)).slice(1, -1)})`);
            if (p.startsWith('create') || p.startsWith('begin') || p === 'finish' || p === 'getBindGroupLayout') return object(`${p.replace(/^(create|begin)/, '').toLowerCase()}${calls.length}`);
            return undefined;
          };
        },
      },
    );
  let lost!: (info: { reason: string; message: string }) => void;
  const queue = object('queue');
  const device = object('device', { queue, lost: new Promise((r) => (lost = r)), onuncapturederror: null, adapterInfo: undefined, features: new Set(['shader-f16']), limits: { maxBindGroups: 4 } });
  const adapter = {
    name: 'adapter',
    info: { vendor: 'test', architecture: 'fake', device: '', description: 'a fake adapter', subgroupMinSize: 4, subgroupMaxSize: 64 },
    features: new Set(['depth-clip-control', 'shader-f16', 'no-such-feature']),
    limits: { maxBindGroups: 4, maxBufferSize: 2 ** 40 },
    requestDevice: async (d: unknown) => {
      calls.push(`adapter.requestDevice(${JSON.stringify(d)})`);
      return device;
    },
  };
  const gpu = {
    requestAdapter: async () => adapter,
    getPreferredCanvasFormat: () => 'bgra8unorm',
    wgslLanguageFeatures: new Set(['readonly_and_readwrite_storage_textures', 'packed_4x8_integer_dot_product', 'subgroup_id']),
  } as unknown as GPU;
  return { calls, gpu, device, queue, lost: (reason: string, message: string) => lost({ reason, message }) };
}

/** A process's memory, its command ring at 1024 and event ring at 65536; the executor serving it. */
function harness(gpu?: GPU) {
  const buffer = new SharedArrayBuffer(1 << 20);
  const u8 = new Uint8Array(buffer);
  const mem = { bytes: (p: number, n: number) => (p >= 0 && n >= 0 && p + n <= u8.length ? u8.subarray(p, p + n) : null), buffer: () => buffer };
  const logs: string[] = [];
  const host: WebGpuHost = { gpu, canvas: () => ({}) as OffscreenCanvas, captured: () => {}, log: (m) => logs.push(m), now: () => performance.now() };
  const s = new WebGpuSession(host, mem);
  const w = new RingWriter(buffer, 1024, 16384);
  const r = new RingReader(buffer, 1024);
  /** Carries out what was written; what each command answered. */
  const run = () => {
    const answers: Int32Array[] = [];
    for (let c = r.next(); c; c = r.next()) {
      r.advance(c);
      const reply = Atomics.load(w.i32, (1024 >> 2) + 3);
      s.run(r, c);
      if (Atomics.load(w.i32, (1024 >> 2) + 3) !== reply) answers.push(w.i32.slice((1024 >> 2) + RESULT, (1024 >> 2) + RESULT + 2));
    }
    r.done();
    return answers;
  };
  /** Puts method `key`'s command: [object][ids][future][arguments] as the library lays them out. */
  const call = (key: string, self: number, ids: number[], args: unknown[] = [], future?: number) => {
    const [, , , kinds, , callback] = METHODS.find(([, o, m]) => `${o}.${m}` === key)!;
    const head = [self, ...ids, ...(callback ? [future!] : [])];
    const stream: number[] = [];
    kinds.forEach((k, i) => put(stream, k, args[i]));
    if (isDirect(kinds)) w.put(op(key), [...head, ...stream]);
    else w.put(op(key), [...head, DATA_INLINE, stream.length * 4], new Uint8Array(new Uint32Array(stream).buffer));
  };
  const events = () => {
    const out: { op: number; words: number[] }[] = [];
    const er = new RingReader(buffer, 65536);
    for (let c = er.next(); c; c = er.next()) {
      out.push({ op: c.op, words: Array.from(er.i32.subarray(c.at, c.at + c.words)) });
      er.advance(c);
    }
    er.done();
    return out;
  };
  const instance = () => {
    w.put(OWN.instance, [1, WEBGPU_VERSION, 65536]);
    return run();
  };
  return { s, w, r, run, call, events, instance, logs, buffer, u8 };
}

/** The string at word `at` of an event's words (the length, then the bytes). */
const text = (words: number[], at: number): string => new TextDecoder().decode(new Uint8Array(new Uint32Array(words.slice(at + 1)).buffer, 0, words[at]));
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('webgpu: the C half', () => {
  it('tools/toolchain/webgpu/wgpu-gen.h is what tools/gen-webgpu.mjs writes', async () => {
    assert.equal(fs.readFileSync(OUT, 'utf8'), await generateC(), 'run: node tools/gen-webgpu.mjs');
  });

  it('the wgpu backend\'s Rust declarations (h5box-wgpu/src/ffi.rs) are what tools/gen-webgpu.mjs writes', async () => {
    assert.equal(fs.readFileSync(RUST_OUT, 'utf8'), await generateRust(), 'run: node tools/gen-webgpu.mjs');
  });

  it('every method has an op of its own, above the library\'s own ones and OpenGL ES\'s', () => {
    const ops = METHODS.map(([o]) => o);
    assert.equal(new Set(ops).size, ops.length);
    assert.ok(ops.every((o) => o >= 0x1000 && o < OWN.instance));
    assert.equal(MADE['adapter.request_device'].length, 3);
  });

  it('the ring\'s ordered commands (kept in the program\'s order across threads, gles/ring.c) are webgpu.h\'s, its own included', () => {
    const h = fs.readFileSync(new URL('../../tools/toolchain/gles/h5ring.h', import.meta.url), 'utf8');
    assert.equal(Number(h.match(/^#define H5_ORDERED_OP (0x[0-9a-f]+)$/m)?.[1]), METHOD_OP);
    assert.ok(Object.values(OWN).every((o) => isWebGpu(o) && o >= METHOD_OP));
  });
});

describe('webgpu: webgpu.yml\'s enums as WebGPU\'s JS has them', () => {
  it('texture formats, vertex formats and features: the WebGPU specification\'s names', () => {
    const formats = ENUMS.texture_format;
    for (const f of ['r8unorm', 'rgba8unorm-srgb', 'bgra8unorm', 'rgb10a2unorm', 'rg11b10ufloat', 'rgb9e5ufloat', 'depth24plus-stencil8', 'depth32float-stencil8', 'stencil8', 'bc1-rgba-unorm-srgb', 'bc6h-rgb-ufloat', 'etc2-rgb8a1unorm', 'eac-rg11snorm', 'astc-10x10-unorm-srgb', 'r16unorm']) assert.ok(formats.includes(f), f);
    for (const f of ['unorm10-10-10-2', 'unorm8x4-bgra', 'float32x3']) assert.ok(ENUMS.vertex_format.includes(f), f);
    for (const f of ['depth32float-stencil8', 'rg11b10ufloat-renderable', 'bgra8unorm-storage', 'texture-compression-bc-sliced-3d', 'texture-formats-tier1', 'shader-f16']) assert.ok(ENUMS.feature_name.includes(f), f);
    for (const f of ['readonly_and_readwrite_storage_textures', 'packed_4x8_integer_dot_product', 'unrestricted_pointer_parameters', 'pointer_composite_access', 'uniform_buffer_standard_layout', 'subgroup_id']) {
      assert.ok(ENUMS.WGSL_language_feature_name.includes(f), f);
    }
    assertWgslFeatureMask(ENUMS.WGSL_language_feature_name);
    assert.throws(() => assertWgslFeatureMask(new Array(33)), /> 31/);
    assert.deepEqual([ENUMS.load_op[0], ENUMS.load_op[1], ENUMS.load_op[2]], [null, 'load', 'clear']);
    assert.deepEqual(ENUMS.optional_bool, [false, true, null]);
    assert.equal(ENUMS.texture_view_dimension[3], '2d-array');
  });
});

describe('webgpu: commands carried out on WebGPU', () => {
  it('the instance: the event ring, versions, and WGSL language features bitmask (unknown names ignored, no GPU gives 0); another version gets no WebGPU', () => {
    const g = fakeGpu();
    (g.gpu.wgslLanguageFeatures as unknown as Set<string>).add('no_such_wgsl_feature');
    const h = harness(g.gpu);
    assert.deepEqual(Array.from(h.instance()[0]), [1, WEBGPU_VERSION]);
    const mask = new Int32Array(h.buffer)[(1024 >> 2) + RESULT + 2] >>> 0;
    const expected =
      (1 << value('WGSL_language_feature_name', 'readonly_and_readwrite_storage_textures')) |
      (1 << value('WGSL_language_feature_name', 'packed_4x8_integer_dot_product')) |
      (1 << value('WGSL_language_feature_name', 'subgroup_id'));
    assert.equal(mask, expected);
    // Version mismatch answers 2 words; RingReader.answer() zeroes remaining RESULT words (RESULT+2 becomes 0),
    // pinning backward compatibility with older workers that only answer 2 words.
    new Int32Array(h.buffer)[(1024 >> 2) + RESULT + 2] = 0x55aa55aa;
    h.w.put(OWN.instance, [2, WEBGPU_VERSION + 1, 65536]);
    assert.deepEqual(Array.from(h.run()[0]), [0, WEBGPU_VERSION]);
    assert.equal(new Int32Array(h.buffer)[(1024 >> 2) + RESULT + 2] >>> 0, 0);
    assert.match(h.logs[0], /version/);

    // No navigator.gpu: handshake succeeds and writes 0 into word 2.
    const hNoGpu = harness(undefined);
    new Int32Array(hNoGpu.buffer)[(1024 >> 2) + RESULT + 2] = 0x55aa55aa;
    assert.deepEqual(Array.from(hNoGpu.instance()[0]), [1, WEBGPU_VERSION]);
    assert.equal(new Int32Array(hNoGpu.buffer)[(1024 >> 2) + RESULT + 2] >>> 0, 0);
  });

  it('writeBuffer by pointer accepts unaligned host addresses (byteOffset % 4 != 0) and answers the command', () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    (h.s as unknown as { objects: Map<number, unknown> }).objects.set(4, g.device);
    (h.s as unknown as { objects: Map<number, unknown> }).objects.set(5, g.queue);
    h.call('device.create_buffer', 4, [8], [{ label: 'w', usage: 0x28, size: 64, mapped_at_creation: false }]);
    const ptr = 4097; // intentionally not 4-byte aligned
    h.u8.set([10, 20, 30, 40, 50, 60, 70, 80], ptr);
    h.w.put(op('queue.write_buffer'), [5, 8, 0, 0, DATA_POINTER, ptr, 8]);
    assert.equal(h.run().length, 1, 'writeBuffer by pointer must advance REPLY');
    assert.ok(g.calls.some((c) => c.startsWith('queue.writeBuffer("<buffer') && c.endsWith('0,"bytes:10,20,30,40,50,60,70,80")')), g.calls.join('\n'));
  });

  it('writeTexture: inline stream, 4-byte aligned pointer stream, and unaligned pointer stream (RingError)', () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    (h.s as unknown as { objects: Map<number, unknown> }).objects.set(4, g.device);
    (h.s as unknown as { objects: Map<number, unknown> }).objects.set(5, g.queue);
    h.call('device.create_texture', 4, [11], [{ usage: 0x10, dimension: '2d', size: { width: 2, height: 1, depth_or_array_layers: 1 }, format: 'rgba8unorm', mip_level_count: 1, sample_count: 1 }]);
    h.run();

    const makeStream = (inline: boolean, pixelPtr?: number, pixels?: number[]) => {
      const stream: number[] = [];
      put(stream, 'P.texel_copy_texture_info', { texture: 11, mip_level: 0, origin: { x: 0, y: 0, z: 0 }, aspect: 'all' });
      put(stream, 'P.texel_copy_buffer_layout', { offset: 0, bytes_per_row: 8, rows_per_image: 1 });
      put(stream, 'P.extent_3D', { width: 2, height: 1, depth_or_array_layers: 1 });
      if (inline) {
        const b = new Uint8Array(pixels!);
        stream.push(b.length);
        const padded = new Uint8Array(Math.ceil(b.length / 4) * 4);
        padded.set(b);
        stream.push(...new Uint32Array(padded.buffer));
      } else {
        stream.push(pixelPtr!, pixels!.length);
      }
      return new Uint8Array(new Uint32Array(stream).buffer);
    };

    // 1. Inline stream + inline pixels: no REPLY needed.
    const inlineBytes = makeStream(true, undefined, [1, 2, 3, 4, 5, 6, 7, 8]);
    h.w.put(op('queue.write_texture'), [5, 1, DATA_INLINE, inlineBytes.length], inlineBytes);
    assert.equal(h.run().length, 0);
    assert.ok(g.calls.some((c) => c.startsWith('queue.writeTexture(') && c.includes('"bytes:1,2,3,4,5,6,7,8"')), g.calls.join('\n'));

    // 2. 4-byte aligned DATA_POINTER stream + out-of-band pixels: advances REPLY.
    const pixPtr = 12288;
    h.u8.set([9, 10, 11, 12, 13, 14, 15, 16], pixPtr);
    const ptrBytes = makeStream(false, pixPtr, [9, 10, 11, 12, 13, 14, 15, 16]);
    const alignedPtr = 8192;
    h.u8.set(ptrBytes, alignedPtr);
    h.w.put(op('queue.write_texture'), [5, 0, DATA_POINTER, alignedPtr, ptrBytes.length]);
    assert.equal(h.run().length, 1, 'aligned pointer writeTexture must advance REPLY');
    assert.ok(g.calls.some((c) => c.startsWith('queue.writeTexture(') && c.includes('"bytes:9,10,11,12,13,14,15,16"')), g.calls.join('\n'));

    // 3. Unaligned DATA_POINTER stream: throws RingError (proves aligned=true is enforced) and answers the ring.
    const unalignedPtr = 8193;
    h.u8.set(ptrBytes, unalignedPtr);
    const replyBefore = Atomics.load(h.w.i32, (1024 >> 2) + 3);
    h.w.put(op('queue.write_texture'), [5, 0, DATA_POINTER, unalignedPtr, ptrBytes.length]);
    assert.throws(() => h.run(), (err) => err instanceof RingError && /not 4-byte aligned/.test(err.message));
    assert.notEqual(Atomics.load(h.w.i32, (1024 >> 2) + 3), replyBefore, 'unaligned RingError still answers the waiting writer');
  });

  it('requestAdapter where the browser has no WebGPU: the future is done, unavailable, with why, and the bell rings', async () => {
    const h = harness(undefined);
    h.instance();
    const bell = Atomics.load(new Int32Array(h.buffer), (65536 >> 2) + BELL);
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    const [e] = h.events();
    assert.equal(e.op, EVENT.future);
    assert.equal(e.words[0], 3);
    assert.equal(e.words[1], value('request_adapter_status', 'unavailable'));
    assert.match(text(e.words, 4), /no WebGPU/);
    assert.ok(Atomics.load(new Int32Array(h.buffer), (65536 >> 2) + BELL) !== bell, 'the bell rang (the library sleeps on it)');
  });

  it('requestAdapter and requestDevice: info, features and limits back; a device and its queue by the library\'s ids', async () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [{ power_preference: 'high-performance' }], 3);
    h.run();
    await tick();
    const [a] = h.events();
    assert.equal(a.words[1], value('request_adapter_status', 'success'));
    // The message (empty), then vendor, architecture, device, description.
    assert.equal(a.words[4], 0);
    assert.equal(text(a.words, 5), 'test');
    h.call('adapter.request_device', 2, [4, 5, 6], [{ label: 'dev', required_features: ['shader-f16'], required_limits: { max_bind_groups: 4, max_immediate_size: 16 } }], 7);
    h.run();
    await tick();
    const [d] = h.events();
    assert.equal(d.words[0], 7);
    assert.equal(d.words[1], value('request_device_status', 'success'));
    // Limits not asked for (webgpu.h's undefined) left out, and one the browser does not know (with a word in the log).
    assert.match(g.calls.find((c) => c.startsWith('adapter.requestDevice'))!, /^adapter.requestDevice\(\{"label":"dev","requiredFeatures":\["shader-f16"\],"requiredLimits":\{"maxBindGroups":4\},"defaultQueue":\{"label":""\}\}\)$/);
    assert.match(h.logs.join('\n'), /no limit maxImmediateSize/);
    // The queue: id 5, writeBuffer goes to it.
    h.call('device.create_buffer', 4, [8], [{ label: 'vb', usage: 0x28, size: 64, mapped_at_creation: false }]);
    const data = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    h.w.put(op('queue.write_buffer'), [5, 8, 16, 0, DATA_INLINE, data.length], data);
    h.run();
    assert.ok(g.calls.includes('device.createBuffer({"label":"vb","usage":40,"size":64,"mappedAtCreation":false})'), g.calls.join('\n'));
    assert.ok(g.calls.some((c) => c.startsWith('queue.writeBuffer("<buffer') && c.endsWith('16,"bytes:1,2,3,4,5,6,7,8")')), g.calls.join('\n'));
    // The device lost: its future (6) answered with the reason.
    g.lost('destroyed', 'gone');
    await tick();
    const [lost] = h.events();
    assert.deepEqual([lost.words[0], lost.words[1]], [6, value('device_lost_reason', 'destroyed')]);
  });

  it('a render pass: its descriptor made WebGPU\'s; setBindGroup with dynamic offsets (a copy), draw, end', async () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    h.run();
    await tick();
    h.call('device.create_command_encoder', 4, [10], [undefined]);
    h.call('device.create_texture', 4, [11], [{ usage: 0x10, dimension: '2d', size: { width: 8, height: 8, depth_or_array_layers: 1 }, format: 'bgra8unorm', mip_level_count: 1, sample_count: 1 }]);
    h.call('texture.create_view', 11, [12], [undefined]);
    h.call('command_encoder.begin_render_pass', 10, [13], [{ color_attachments: [{ view: 12, depth_slice: 0xffffffff, load_op: 'clear', store_op: 'store', clear_value: { r: 0, g: 0.25, b: 0.5, a: 1 } }] }]);
    h.call('device.create_bind_group', 4, [14], [{ layout: 0, entries: [{ binding: 0, buffer: 11, offset: 0, size: 0xffffffffffffffffn }] }]);
    h.call('render_pass_encoder.set_bind_group', 13, [], [0, 14, [256, 512]]);
    h.call('render_pass_encoder.set_bind_group', 13, [], [1, 14, []]);
    h.call('render_pass_encoder.set_vertex_buffer', 13, [], [0, 11, 0, 0xffffffffffffffffn]);
    h.call('render_pass_encoder.draw', 13, [], [3, 1, 0, 0]);
    h.call('render_pass_encoder.end', 13, []);
    h.run();
    const c = g.calls.join('\n');
    assert.match(c, /createTexture\(\{"label":"","usage":16,"dimension":"2d","size":\{"width":8,"height":8,"depthOrArrayLayers":1\},"format":"bgra8unorm","mipLevelCount":1,"sampleCount":1,"viewFormats":\[\]\}\)/);
    // The depth slice not given (webgpu.h's undefined): left out.
    assert.match(c, /beginRenderPass\(\{"label":"","colorAttachments":\[\{"view":"<view\d+>","loadOp":"clear","storeOp":"store","clearValue":\{"r":0,"g":0.25,"b":0.5,"a":1\}\}\]\}\)/);
    // A bind group's buffer: WebGPU's resource; the whole size: not given.
    assert.match(c, /createBindGroup\(\{"label":"","entries":\[\{"binding":0,"resource":\{"buffer":"<texture\d+>","offset":0\}\}\]\}\)/);
    // The offsets from a copy of the worker's own (start, length); none: two arguments only.
    assert.match(c, /renderpass\d+\.setBindGroup\(0,"<bindgroup\d+>","bytes:256,512(,0)*",0,2\)/);
    assert.match(c, /renderpass\d+\.setBindGroup\(1,"<bindgroup\d+>"\)\n/);
    // The whole size (webgpu.h's undefined, the last argument): not passed at all.
    assert.match(c, /renderpass\d+\.setVertexBuffer\(0,"<texture\d+>",0\)\n/);
    assert.match(c, /renderpass\d+\.draw\(3,1,0,0\)/);
    assert.match(c, /renderpass\d+\.end\(\)/);
  });

  it('setBindGroup with more dynamic offsets than any layout has: WebGPU\'s own validation error (its scope or uncaptured), the ring goes on', async () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    h.run();
    await tick();
    h.call('device.create_command_encoder', 4, [10], [undefined]);
    h.call('command_encoder.begin_compute_pass', 10, [11], [undefined]);
    // As the library puts it past the limit: the count alone, no offsets (the command stays short).
    h.w.put(op('compute_pass_encoder.set_bind_group'), [11, 0, 0, MAX_DYNAMIC_OFFSETS + 1]);
    h.call('compute_pass_encoder.end', 11, []);
    h.run();
    const c = g.calls.join('\n');
    // More offsets than WebGPU takes for any layout: its validation error, where webgpu.h reports one.
    assert.match(c, new RegExp(`computepass\\d+\\.setBindGroup\\(0,null,"bytes:(0,){${MAX_DYNAMIC_OFFSETS}}0"\\)`));
    assert.match(c, /computepass\d+\.end\(\)/);
    assert.equal(h.w.lost, false);
  });

  it('mapAsync: the mapped bytes into the library\'s copy, then the future; unmap writes back what was written', async () => {
    const h = harness(fakeGpu().gpu);
    h.instance();
    const mapped = new Uint8Array([9, 8, 7, 6]);
    const buf = {
      name: 'buf',
      mapAsync: async () => {},
      getMappedRange: () => mapped.buffer,
      unmap: () => {},
    };
    (h.s as unknown as { objects: Map<number, unknown> }).objects.set(20, buf);
    h.w.put(op('buffer.map_async'), [20, 21, 1, 0, 4, 4096]);
    h.run();
    await tick();
    assert.deepEqual(Array.from(h.u8.subarray(4096, 4100)), [9, 8, 7, 6]);
    assert.equal(h.events()[0].words[1], value('map_async_status', 'success'));
    // Unmap after a write mapping: the bytes, inline.
    const back = new Uint8Array([1, 1, 2, 2]);
    h.w.put(op('buffer.unmap'), [20, 0, DATA_INLINE, 4], back);
    h.run();
    assert.deepEqual(Array.from(mapped), [1, 1, 2, 2]);
  });

  it('a descriptor by pointer (long): read from the process\'s memory, and the command answers (the library waits)', () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    (h.s as unknown as { objects: Map<number, unknown> }).objects.set(4, g.device);
    const stream: number[] = [];
    put(stream, 'P.shader_module_descriptor', { label: 'big', $chain: [['shader_source_WGSL', { code: 'x'.repeat(40000) }]] });
    new Uint32Array(h.buffer, 8192, stream.length).set(stream);
    h.w.put(op('device.create_shader_module'), [4, 30, DATA_POINTER, 8192, stream.length * 4]);
    assert.equal(h.run().length, 1, 'answered');
    assert.ok(g.calls.some((c) => c.startsWith('device.createShaderModule({"label":"big","code":"xxx')));
    // Unaligned descriptor pointer and out-of-bounds descriptor pointer report distinct RingErrors.
    h.w.put(op('device.create_shader_module'), [4, 31, DATA_POINTER, 8193, stream.length * 4]);
    assert.throws(() => h.run(), (err) => err instanceof RingError && /not 4-byte aligned/.test(err.message));
    h.w.put(op('device.create_shader_module'), [4, 32, DATA_POINTER, h.buffer.byteLength, 16]);
    assert.throws(() => h.run(), (err) => err instanceof RingError && /not in the memory/.test(err.message));
  });

  it('what WebGPU throws goes to the device\'s uncaptured errors; an id that is nothing, or a short command, ends the ring', async () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    h.run();
    await tick();
    h.events();
    // The browser's own uncaptured error.
    (g.device as unknown as { onuncapturederror: (ev: unknown) => void }).onuncapturederror({ preventDefault() {}, error: { message: 'bad' } });
    await tick();
    const [e] = h.events();
    assert.equal(e.op, EVENT.error);
    assert.deepEqual([e.words[0], e.words[1]], [4, value('error_type', 'unknown')]);
    assert.equal(text(e.words, 2), 'bad');
    h.call('render_pass_encoder.draw', 999, [], [3, 1, 0, 0]);
    assert.throws(() => h.run(), RingError);
    const h2 = harness(g.gpu);
    h2.w.put(op('render_pass_encoder.draw'), [0, 3]);
    assert.throws(() => h2.run(), RingError);
    // An op in the library's own range that no command has (wgpu-triangle --lose-ring puts it).
    const h3 = harness(g.gpu);
    h3.instance();
    h3.w.put(0x18ff, []);
    assert.throws(() => h3.run(), RingError);
  });

  it('a surface\'s frame: drawn into the worker\'s own texture, copied into the window\'s canvas at present (an sRGB format: the canvas\'s plain one)', async () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    h.run();
    await tick();
    const configured: unknown[] = [];
    const context = { configure: (c: unknown) => configured.push(c), getCurrentTexture: () => ({ toJSON: () => '<canvas texture>' }), getConfiguration: () => configured.at(-1) };
    const canvas = { width: 0, height: 0, getContext: (kind: string) => (kind === 'webgpu' ? context : null) };
    h.call('instance.create_surface', 1, [40], [{ label: 'win' }]);
    h.s.canvas((SURFACE_KEY | 40) >>> 0, canvas as unknown as OffscreenCanvas);
    h.call('surface.configure', 40, [], [{ device: 4, format: 'bgra8unorm-srgb', usage: 0x10, width: 320, height: 240, alpha_mode: 'opaque', present_mode: 'fifo' }]);
    h.w.put(op('surface.get_current_texture'), [40, 41]);
    h.call('texture.create_view', 41, [42], [undefined]);
    h.run();
    // Not on the canvas yet: the worker's texture, the configured size and format, which can be copied from.
    assert.match(g.calls.join('\n'), /device\.createTexture\(\{"label":"surface 40","size":\[320,240\],"format":"bgra8unorm-srgb","usage":17,"viewFormats":\[\]\}\)/);
    h.w.put(op('surface.present'), [40]);
    let presented = false;
    for (let c = h.r.next(); c; c = h.r.next()) {
      h.r.advance(c);
      presented ||= h.s.run(h.r, c);
    }
    assert.ok(presented, 'present says so: the worker lets the browser show the frame');
    assert.deepEqual([canvas.width, canvas.height], [320, 240]);
    assert.equal((configured[0] as { format: string }).format, 'bgra8unorm');
    assert.match(g.calls.join('\n'), /copyTextureToTexture\(\{"texture":"<texture\d+>"\},\{"texture":"<canvas texture>"\},\[320,240\]\)\ncommandencoder\d+\.finish\(\)\nqueue\.submit/);
  });

  it('two surfaces of one process: each its own canvas, configuration, texture and frames; one let go, the other presents on', async () => {
    const g = fakeGpu();
    const h = harness(g.gpu);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    h.run();
    await tick();
    const windows = [40, 50].map((id) => {
      const w = { id, configured: [] as { format: string }[], unconfigured: 0, canvas: null as unknown as { width: number; height: number } };
      const context = {
        configure: (c: { format: string }) => w.configured.push(c),
        unconfigure: () => w.unconfigured++,
        getCurrentTexture: () => ({ toJSON: () => `<canvas ${id}>` }),
        getConfiguration: () => w.configured.at(-1),
      };
      w.canvas = { width: 0, height: 0, getContext: (kind: string) => (kind === 'webgpu' ? context : null) } as unknown as typeof w.canvas;
      h.call('instance.create_surface', 1, [id], [{ label: `win${id}` }]);
      h.s.canvas((SURFACE_KEY | id) >>> 0, w.canvas as unknown as OffscreenCanvas);
      return w;
    });
    const size = (id: number) => (id === 40 ? [320, 240] : [160, 120]);
    for (const { id } of windows) {
      const [width, height] = size(id);
      h.call('surface.configure', id, [], [{ device: 4, format: id === 40 ? 'bgra8unorm' : 'rgba8unorm', usage: 0x10, width, height, alpha_mode: 'opaque', present_mode: 'fifo' }]);
    }
    const present = (ids: number[]) => {
      for (const id of ids) {
        h.w.put(op('surface.get_current_texture'), [id, id + 1]);
        h.w.put(op('surface.present'), [id]);
      }
      let presented = 0;
      for (let c = h.r.next(); c; c = h.r.next()) {
        h.r.advance(c);
        if (h.s.run(h.r, c)) presented++;
      }
      return presented;
    };
    assert.equal(present([40, 50]), 2);
    for (const w of windows) {
      assert.deepEqual([w.canvas.width, w.canvas.height], size(w.id));
      assert.equal(w.configured[0].format, w.id === 40 ? 'bgra8unorm' : 'rgba8unorm');
    }
    assert.match(g.calls.join('\n'), /copyTextureToTexture\(\{"texture":"<texture\d+>"\},\{"texture":"<canvas 40>"\},\[320,240\]\)/);
    assert.match(g.calls.join('\n'), /copyTextureToTexture\(\{"texture":"<texture\d+>"\},\{"texture":"<canvas 50>"\},\[160,120\]\)/);
    // The first let go (its window closed): its canvas unconfigured, a capture of it answered at once with nothing;
    // the second presents on.
    h.w.put(OWN.release, [40]);
    h.run();
    assert.equal(windows[0].unconfigured, 1);
    const captured: number[] = [];
    (h.s as unknown as { host: WebGpuHost }).host.captured = (id) => void captured.push(id);
    h.s.captureNext(9, (SURFACE_KEY | 40) >>> 0);
    assert.deepEqual(captured, [9]);
    const copies = () => g.calls.filter((c) => c.includes('<canvas 50>')).length;
    const before = copies();
    assert.equal(present([50]), 1);
    assert.equal(copies(), before + 1);
    assert.equal(windows[1].unconfigured, 0);
  });

  it('surfaces have keys of their own (SURFACE_KEY): a canvas given early goes to the surface made later', () => {
    const h = harness(fakeGpu().gpu);
    h.instance();
    // As the display gives it: Wayland's uint, a number above 2^31 here.
    h.s.canvas((SURFACE_KEY | 40) >>> 0, null);
    h.call('instance.create_surface', 1, [40], [{ label: 'win' }]);
    h.run();
    assert.equal(h.s.canvasKnown(SURFACE_KEY | 40), true);
    assert.equal(h.s.canvasKnown(SURFACE_KEY | 41), true, 'no such surface: nothing to wait for');
  });

  it('captureNext: notifies capturing once copyTextureToBuffer is submitted, delivers RGBA on mapAsync, destroys buffer on rejection', async () => {
    const g = fakeGpu();
    let resolveMap!: () => void;
    let rejectMap!: (e: Error) => void;
    let mapPromise!: Promise<void>;
    let destroyed = 0;
    // 2x1 bgra8unorm padded to 256 bytes/row: pixel 0 = (B=30,G=20,R=10,A=0), pixel 1 = (B=60,G=50,R=40,A=128)
    const mapped = new Uint8Array(256);
    mapped.set([30, 20, 10, 0, 60, 50, 40, 128]);
    const origCreateBuffer = g.device.createBuffer as (...a: unknown[]) => unknown;
    (g.device as Record<string, unknown>).createBuffer = (desc: { usage?: number }) => {
      if (desc?.usage === 9) {
        mapPromise = new Promise<void>((res, rej) => ((resolveMap = res), (rejectMap = rej)));
        return {
          mapAsync: () => mapPromise,
          getMappedRange: () => mapped.buffer,
          destroy: () => void destroyed++,
        };
      }
      return origCreateBuffer(desc);
    };
    const h = harness(g.gpu);
    const capturing: number[] = [];
    const captured: [number, number, number, Uint8Array | null][] = [];
    const host = (h.s as unknown as { host: WebGpuHost }).host;
    host.capturing = (id) => void capturing.push(id);
    host.captured = (id, w, ht, rgba) => void captured.push([id, w, ht, rgba]);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    h.run();
    await tick();
    const context = { configure: () => {}, unconfigure: () => {}, getCurrentTexture: () => ({ toJSON: () => '<canvas>' }), getConfiguration: () => null };
    const canvas = { width: 0, height: 0, getContext: (k: string) => (k === 'webgpu' ? context : null) };
    h.call('instance.create_surface', 1, [40], [{ label: 'win' }]);
    h.s.canvas((SURFACE_KEY | 40) >>> 0, canvas as unknown as OffscreenCanvas);
    h.call('surface.configure', 40, [], [{ device: 4, format: 'bgra8unorm', usage: 0x10, width: 2, height: 1, alpha_mode: 'opaque', present_mode: 'fifo' }]);
    h.w.put(op('surface.get_current_texture'), [40, 41]);
    h.run();

    // Capture arrives before present: nothing notified until present submits copyTextureToBuffer.
    h.s.captureNext(11, (SURFACE_KEY | 40) >>> 0);
    assert.deepEqual(capturing, []);
    assert.deepEqual(captured, []);
    h.w.put(op('surface.present'), [40]);
    h.run();
    assert.deepEqual(capturing, [11], 'notified before mapAsync resolves');
    assert.deepEqual(captured, [], 'pixels not delivered while mapAsync is pending');
    resolveMap();
    await tick();
    assert.equal(destroyed, 1);
    assert.equal(captured.length, 1);
    assert.deepEqual([captured[0][0], captured[0][1], captured[0][2], Array.from(captured[0][3]!)], [11, 2, 1, [10, 20, 30, 255, 40, 50, 60, 255]]);

    // Rejection destroys the staging buffer and answers null.
    h.s.captureNext(12, (SURFACE_KEY | 40) >>> 0);
    h.w.put(op('surface.present'), [40]);
    h.run();
    assert.deepEqual(capturing, [11, 12]);
    rejectMap(new Error('device lost'));
    await tick();
    assert.equal(destroyed, 2);
    assert.deepEqual(captured[1], [12, 0, 0, null]);

    // The session closes while readbacks are under way: their buffers go, and nothing more is answered (the kernel
    // already gave its captures none). One mapped before, one failed after the close.
    const maps: (() => void)[] = [];
    h.s.captureNext(13, (SURFACE_KEY | 40) >>> 0);
    h.w.put(op('surface.present'), [40]);
    h.run();
    maps.push(resolveMap);
    h.s.captureNext(14, (SURFACE_KEY | 40) >>> 0);
    h.w.put(op('surface.present'), [40]);
    h.run();
    const fail = rejectMap;
    assert.deepEqual(capturing, [11, 12, 13, 14]);
    h.s.close();
    maps[0]();
    fail(new Error('destroyed'));
    await tick();
    assert.equal(destroyed, 4);
    assert.equal(captured.length, 2);
  });

  it('captureNext on a static surface reads the last presented texture at once (even mid-next-frame) and ping-pongs two textures', async () => {
    const g = fakeGpu();
    let texSeq = 0;
    const destroyedTex: number[] = [];
    const copiedFrom: number[] = [];
    let resolveMap!: () => void;
    const mapped = new Uint8Array(256);
    mapped.set([30, 20, 10, 0, 60, 50, 40, 128]);
    (g.device as Record<string, unknown>).createTexture = () => {
      const n = ++texSeq;
      return { n, destroy: () => void destroyedTex.push(n), createView: () => ({ viewOf: n }) };
    };
    const origEncoder = g.device.createCommandEncoder as () => Record<string, unknown>;
    (g.device as Record<string, unknown>).createCommandEncoder = () => {
      const enc = origEncoder();
      enc.copyTextureToBuffer = (src: { texture: { n: number } }) => void copiedFrom.push(src.texture.n);
      return enc;
    };
    const origCreateBuffer = g.device.createBuffer as (...a: unknown[]) => unknown;
    (g.device as Record<string, unknown>).createBuffer = (desc: { usage?: number }) => {
      if (desc?.usage === 9) {
        return {
          mapAsync: () => new Promise<void>((res) => (resolveMap = res)),
          getMappedRange: () => mapped.buffer,
          destroy: () => {},
        };
      }
      return origCreateBuffer(desc);
    };
    const h = harness(g.gpu);
    const capturing: number[] = [];
    const captured: [number, number, number, Uint8Array | null][] = [];
    const host = (h.s as unknown as { host: WebGpuHost }).host;
    host.capturing = (id) => void capturing.push(id);
    host.captured = (id, w, ht, rgba) => void captured.push([id, w, ht, rgba]);
    h.instance();
    h.call('instance.request_adapter', 1, [2], [undefined], 3);
    h.run();
    await tick();
    h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    h.run();
    await tick();
    const context = { configure: () => {}, unconfigure: () => {}, getCurrentTexture: () => ({ toJSON: () => '<canvas>' }), getConfiguration: () => null };
    const canvas = { width: 0, height: 0, getContext: (k: string) => (k === 'webgpu' ? context : null) };
    h.call('instance.create_surface', 1, [40], [{ label: 'win' }]);
    h.s.canvas((SURFACE_KEY | 40) >>> 0, canvas as unknown as OffscreenCanvas);
    h.call('surface.configure', 40, [], [{ device: 4, format: 'bgra8unorm', usage: 0x10, width: 2, height: 1, alpha_mode: 'opaque', present_mode: 'fifo' }]);

    // Frame 1: allocates texture 1, presents it.
    h.w.put(op('surface.get_current_texture'), [40, 41]);
    h.w.put(op('surface.present'), [40]);
    h.run();
    assert.equal(texSeq, 1, 'a single-frame surface allocates only one texture');

    // Frame 2 starts (get_current_texture allocates texture 2), then sits mid-frame without presenting.
    h.w.put(op('surface.get_current_texture'), [40, 42]);
    h.run();
    assert.equal(texSeq, 2);

    // Static capture reads immediately from texture 1 (the last presented frame), NOT texture 2 (in-progress).
    h.s.captureNext(21, (SURFACE_KEY | 40) >>> 0, 2, 1);
    assert.deepEqual(capturing, [21]);
    assert.deepEqual(copiedFrom, [1]);
    resolveMap();
    await tick();
    assert.deepEqual([captured[0][0], captured[0][1], captured[0][2], Array.from(captured[0][3]!)], [21, 2, 1, [10, 20, 30, 255, 40, 50, 60, 255]]);

    // Finish frame 2, then frame 3 reuses texture 1 (spare) without creating a 3rd texture.
    h.w.put(op('surface.present'), [40]);
    h.w.put(op('surface.get_current_texture'), [40, 43]);
    h.w.put(op('surface.present'), [40]);
    h.run();
    assert.equal(texSeq, 2, 'subsequent frames ping-pong two textures without extra allocations');

    // Size mismatch waits until surface is reconfigured and presented at the expected size.
    h.s.captureNext(22, (SURFACE_KEY | 40) >>> 0, 4, 2);
    assert.deepEqual(capturing, [21], 'size mismatch does not answer with stale frame');
    h.call('surface.configure', 40, [], [{ device: 4, format: 'bgra8unorm', usage: 0x10, width: 4, height: 2, alpha_mode: 'opaque', present_mode: 'fifo' }]);
    h.run();
    assert.deepEqual(destroyedTex.sort(), [1, 2], 'reconfigure destroys both previous textures');
    h.w.put(op('surface.get_current_texture'), [40, 44]);
    h.w.put(op('surface.present'), [40]);
    h.run();
    assert.deepEqual(capturing, [21, 22]);
    resolveMap();
    await tick();
    assert.equal(captured.length, 2);
    assert.deepEqual([captured[1][0], captured[1][1], captured[1][2]], [22, 4, 2]);
  });
});

describe('webgpu: in the GPU worker\'s session', () => {
  it('a RingError of gpu.webgpu.js (a bundle of its own, with its own copy of ring.ts) gives the ring up, as the worker\'s own do', async () => {
    // ring.ts loaded a second time: another RingError class, as the other bundle has.
    const other = (await import(new URL('../../src/gpu/ring.ts?another-bundle', import.meta.url).href)) as typeof import('../../src/gpu/ring.ts');
    assert.notEqual(other.RingError, RingError);
    const buffer = new SharedArrayBuffer(1 << 20);
    const u8 = new Uint8Array(buffer);
    const mem = { bytes: (p: number, n: number) => (p >= 0 && n >= 0 && p + n <= u8.length ? u8.subarray(p, p + n) : null), buffer: () => buffer };
    const errors: string[] = [];
    const webgpu = { mustWait: () => null, run: () => { throw new other.RingError('no WebGPU command of op 6399'); }, lose() {}, close() {} } as unknown as WebGpuSession;
    const host: SessionHost = { canvas: () => ({}) as OffscreenCanvas, captured() {}, ringError: (_base, m) => void errors.push(m), log() {}, now: () => 0, webgpu: () => webgpu };
    const s = new GpuSession(host, mem);
    const w = new RingWriter(buffer, 1024, 16384);
    const rg = s.addRing(new RingReader(buffer, 1024))!;
    w.put(0x18ff, []);
    w.ring();
    assert.equal(s.serve(rg), true);
    assert.deepEqual(errors, ['no WebGPU command of op 6399']);
    assert.equal(w.lost, true);
  });

  it('a ring that carried WebGPU\'s commands given up, or the session closed: the event ring is lost too, its bell rung (any thread\'s wait ends)', () => {
    const buffer = new SharedArrayBuffer(1 << 20);
    const u8 = new Uint8Array(buffer);
    const i32 = new Int32Array(buffer);
    const mem = { bytes: (p: number, n: number) => (p >= 0 && n >= 0 && p + n <= u8.length ? u8.subarray(p, p + n) : null), buffer: () => buffer };
    const wgpuHost: WebGpuHost = { gpu: undefined, canvas: () => ({}) as OffscreenCanvas, captured() {}, log() {}, now: () => 0 };
    const host: SessionHost = { canvas: () => ({}) as OffscreenCanvas, captured() {}, ringError() {}, log() {}, now: () => 0, webgpu: () => new WebGpuSession(wgpuHost, mem) };
    const s = new GpuSession(host, mem);
    const events = (65536 >> 2);
    // A thread's ring with WebGPU's commands (the instance: the event ring), another's with OpenGL ES's only.
    const w = new RingWriter(buffer, 1024, 16384);
    const rg = s.addRing(new RingReader(buffer, 1024))!;
    const gl = new RingWriter(buffer, 32768, 16384);
    const rgl = s.addRing(new RingReader(buffer, 32768))!;
    w.put(OWN.instance, [1, WEBGPU_VERSION, 65536]);
    s.serve(rg);
    assert.equal(Atomics.load(i32, events + STATE), STATE_OK);
    const bell = Atomics.load(i32, events + BELL);
    // The OpenGL ES ring given up: WebGPU's waits go on.
    gl.put(60000, []);
    s.serve(rgl);
    assert.equal(gl.lost, true);
    assert.equal(Atomics.load(i32, events + STATE), STATE_OK);
    // WebGPU's: what was put after the bad command is never answered, whichever thread waits for it.
    w.put(0x18ff, []);
    s.serve(rg);
    assert.equal(Atomics.load(i32, events + STATE), STATE_LOST);
    assert.notEqual(Atomics.load(i32, events + BELL), bell, 'the bell rang: a wait sleeping on it wakes');
    // Closed (exec, exit, the worker going): the same.
    const s2 = new GpuSession(host, mem);
    const w2 = new RingWriter(buffer, 1024, 16384);
    const rg2 = s2.addRing(new RingReader(buffer, 1024))!;
    w2.put(OWN.instance, [1, WEBGPU_VERSION, 65536]);
    s2.serve(rg2);
    assert.equal(Atomics.load(i32, events + STATE), STATE_OK);
    s2.close();
    assert.equal(Atomics.load(i32, events + STATE), STATE_LOST);
  });
});

describe('webgpu: the kernel\'s sessions by API (/dev/gpu)', () => {
  function kernelGpu(no: number | null) {
    const workers: ToGpu[][] = [];
    const ports: MessagePort[] = [];
    const k = { platform: { nativeWaitAsync: () => true, log: () => {} } } as unknown as Kernel;
    const gpu = new Gpu(k, (port) => {
      const heard: ToGpu[] = [];
      workers.push(heard);
      ports.push(port);
      port.onmessage = (ev: MessageEvent<ToGpu>) => {
        heard.push(ev.data);
        if (ev.data.type === 'start') port.postMessage(ev.data.api === no ? { type: 'unsupported', reason: `no ${no}` } : { type: 'ready', renderer: 'test' });
      };
      port.start();
    });
    const proc = (pid: number) => {
      const memory = new WebAssembly.Memory({ initial: 4, maximum: 16, shared: true });
      return { pid, memory, mm: new Mm(memory, 0, 16 * 65536) } as unknown as Process;
    };
    return { gpu, workers, proc, close: () => ports.forEach((p) => p.close()) };
  }

  it('the worker is told the API; no WebGPU does not keep OpenGL ES from a later process, nor the other way', async () => {
    const t = kernelGpu(GPU_API_WEBGPU);
    const u = kernelGpu(GPU_API_GLES);
    try {
    await assert.rejects(t.gpu.connect(t.proc(1), GPU_API_WEBGPU), (e: KError) => e.errno === E.NODEV);
    assert.equal((t.workers[0][0] as Extract<ToGpu, { type: 'start' }>).api, GPU_API_WEBGPU);
    await assert.rejects(t.gpu.connect(t.proc(2), GPU_API_WEBGPU), (e: KError) => e.errno === E.NODEV);
    assert.equal(t.workers.length, 1, 'told at once');
    await t.gpu.connect(t.proc(3), GPU_API_GLES);
    assert.equal(t.workers.length, 2);
    await assert.rejects(u.gpu.connect(u.proc(1)), (e: KError) => e.errno === E.NODEV);
    const s = await u.gpu.connect(u.proc(2), GPU_API_WEBGPU);
    // A thread's ring of that process goes to its session, whichever API it connected for.
    assert.equal(await u.gpu.session(s.proc), s);
    } finally {
      t.close();
      u.close();
    }
  });
});

describe('webgpu: transparent async pipeline compilation', () => {
  it('upgrades sync createRenderPipeline/createComputePipeline to async, pauses uses until ready, and routes errors through nested error scopes', async () => {
    const buffer = new SharedArrayBuffer(1 << 20);
    const u8 = new Uint8Array(buffer);
    const mem = { bytes: (p: number, n: number) => (p >= 0 && n >= 0 && p + n <= u8.length ? u8.subarray(p, p + n) : null), buffer: () => buffer };
    const calls: string[] = [];
    const deferred: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
    const device = {
      name: 'device',
      queue: { name: 'queue' },
      lost: new Promise(() => {}),
      onuncapturederror: null as ((ev: unknown) => void) | null,
      features: new Set<string>(),
      limits: { maxBindGroups: 4 },
      createShaderModule: () => ({ name: 'mod' }),
      createCommandEncoder: () => ({
        beginRenderPass: () => ({ setPipeline: (p: unknown) => calls.push(`setPipeline(${(p as { name?: string })?.name ?? p})`), end: () => calls.push('end') }),
      }),
      createRenderPipeline: () => {
        calls.push('sync.render');
        return { name: 'syncRender' };
      },
      createComputePipeline: () => {
        calls.push('sync.compute');
        return { name: 'syncCompute' };
      },
      createRenderPipelineAsync: () => {
        calls.push('async.render');
        return new Promise((resolve, reject) => deferred.push({ resolve, reject }));
      },
      createComputePipelineAsync: () => {
        calls.push('async.compute');
        return new Promise((resolve, reject) => deferred.push({ resolve, reject }));
      },
      pushErrorScope: (f: string) => calls.push(`pushScope(${f})`),
      popErrorScope: async () => {
        calls.push('popScope');
        return null;
      },
      destroy: () => {},
    };
    const gpu = {
      requestAdapter: async () => ({
        info: { vendor: '', architecture: '', device: '', description: '' },
        features: new Set<string>(),
        limits: { maxBindGroups: 4 },
        requestDevice: async () => device,
      }),
      getPreferredCanvasFormat: () => 'bgra8unorm',
      wgslLanguageFeatures: new Set<string>(),
    } as unknown as GPU;

    let resumes = 0;
    let wgpuSession!: WebGpuSession;
    const session = new GpuSession(
      {
        canvas: () => ({}) as OffscreenCanvas,
        captured: () => {},
        ringError: (_b, msg) => {
          throw new Error(`unexpected ringError: ${msg}`);
        },
        log: () => {},
        now: () => performance.now(),
        webgpu: () =>
          (wgpuSession = new WebGpuSession(
            { gpu, canvas: () => ({}) as OffscreenCanvas, captured: () => {}, log: () => {}, now: () => performance.now(), resume: () => resumes++ },
            mem,
          )),
      },
      mem,
    );
    const w = new RingWriter(buffer, 1024, 16384);
    const ring = session.addRing(new RingReader(buffer, 1024))!;
    const call = (key: string, self: number, ids: number[], args: unknown[] = [], future?: number) => {
      const [, , , kinds, , callback] = METHODS.find(([, o, m]) => `${o}.${m}` === key)!;
      const head = [self, ...ids, ...(callback ? [future!] : [])];
      const stream: number[] = [];
      kinds.forEach((k, i) => put(stream, k, args[i]));
      if (isDirect(kinds)) w.put(op(key), [...head, ...stream]);
      else w.put(op(key), [...head, DATA_INLINE, stream.length * 4], new Uint8Array(new Uint32Array(stream).buffer));
    };

    w.put(OWN.instance, [1, WEBGPU_VERSION, 65536]);
    call('instance.request_adapter', 1, [2], [undefined], 3);
    assert.equal(session.serve(ring), true);
    await tick();
    call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
    assert.equal(session.serve(ring), true);
    await tick();

    // 1. Outside error scope: create_render_pipeline (id=10), create_compute_pipeline (id=11), and released-while-pending (id=12).
    call('device.create_render_pipeline', 4, [10], [{}]);
    call('device.create_compute_pipeline', 4, [11], [{}]);
    call('device.create_render_pipeline', 4, [12], [{}]);
    w.put(OWN.release, [12]);
    call('device.create_command_encoder', 4, [20], [undefined]);
    call('command_encoder.begin_render_pass', 20, [21], [{ color_attachments: [] }]);
    call('render_pass_encoder.set_pipeline', 21, [], [10]);
    call('render_pass_encoder.end', 21, []);

    // serve() runs through begin_render_pass, then pauses before set_pipeline(10) because id 10 is pending.
    assert.equal(session.serve(ring), false);
    assert.deepEqual(calls, ['async.render', 'async.compute', 'async.render']);
    assert.deepEqual(session.ready(), []);

    // Resolve id 10, reject id 11 (uncaptured error), resolve released id 12.
    deferred[0].resolve({ name: 'rp10', getBindGroupLayout: () => ({ name: 'bgl' }) });
    deferred[1].reject(Object.assign(new Error('bad compute'), { reason: 'validation' }));
    deferred[2].resolve({ name: 'rp12' });
    await tick();

    assert.ok(resumes >= 1, 'host.resume called when pipelines settle');
    const readyRings = session.ready();
    assert.deepEqual(readyRings, [ring]);
    assert.equal(session.serve(ring), true);
    assert.ok(calls.includes('setPipeline(rp10)'), calls.join(','));
    assert.ok(calls.includes('end'));
    assert.equal((wgpuSession as unknown as { objects: Map<number, unknown> }).objects.has(12), false, 'released pending pipeline was discarded');

    // Verify rejected id 11 emitted an uncaptured validation error event.
    const er = new RingReader(buffer, 65536);
    const evs: { op: number; words: number[] }[] = [];
    for (let c = er.next(); c; c = er.next()) {
      evs.push({ op: c.op, words: Array.from(er.i32.subarray(c.at, c.at + c.words)) });
      er.advance(c);
    }
    er.done();
    assert.ok(evs.some((e) => e.op === EVENT.error && e.words[0] === 4 && e.words[1] === value('error_type', 'validation')));

    // 2. Inside error scope: still compiles asynchronously, routes matching GPUPipelineError into popErrorScope,
    //    and holds popErrorScope until the pending pipeline settles (no uncaptured error).
    call('device.push_error_scope', 4, [], ['internal']);
    call('device.push_error_scope', 4, [], ['validation']);
    call('device.create_render_pipeline', 4, [13], [{}]);
    call('device.create_compute_pipeline', 4, [14], [{}]);
    call('device.pop_error_scope', 4, [], [], 30);
    call('device.pop_error_scope', 4, [], [], 31);
    assert.equal(session.serve(ring), true);
    assert.equal(calls.filter((c) => c === 'sync.render').length, 0, 'stays async inside error scope');
    assert.equal(calls.filter((c) => c === 'async.render').length, 3);
    assert.equal(calls.filter((c) => c === 'async.compute').length, 2);
    // Reject id 13 with validation (captured by inner scope 30), id 14 with internal (captured by outer scope 31).
    deferred[3].reject(Object.assign(new Error('bad shader'), { reason: 'validation' }));
    deferred[4].reject(Object.assign(new Error('driver oops'), { reason: 'internal' }));
    await tick();

    const er2 = new RingReader(buffer, 65536);
    const evs2: { op: number; words: number[] }[] = [];
    for (let c = er2.next(); c; c = er2.next()) {
      evs2.push({ op: c.op, words: Array.from(er2.i32.subarray(c.at, c.at + c.words)) });
      er2.advance(c);
    }
    er2.done();
    const f30 = evs2.find((e) => e.op === EVENT.future && e.words[0] === 30);
    const f31 = evs2.find((e) => e.op === EVENT.future && e.words[0] === 31);
    assert.ok(f30, 'inner popErrorScope settled');
    assert.ok(f31, 'outer popErrorScope settled');
    assert.equal(f30.words[1], value('pop_error_scope_status', 'success'));
    assert.equal(f30.words[2], value('error_type', 'validation'));
    assert.match(text(f30.words, 4), /bad shader/);
    assert.equal(f31.words[1], value('pop_error_scope_status', 'success'));
    assert.equal(f31.words[2], value('error_type', 'internal'));
    assert.match(text(f31.words, 4), /driver oops/);
    assert.equal(evs2.filter((e) => e.op === EVENT.error).length, 0, 'captured errors must not also fire uncaptured');
    session.close();
  });

  /** Harness for transparent async pipeline compilation edge-case tests. */
  function asyncHarness(opts: { withSyncPlaceholders?: boolean; onDestroy?: () => void; syncResume?: boolean } = {}) {
    const buffer = new SharedArrayBuffer(1 << 20);
    const u8 = new Uint8Array(buffer);
    const mem = { bytes: (p: number, n: number) => (p >= 0 && n >= 0 && p + n <= u8.length ? u8.subarray(p, p + n) : null), buffer: () => buffer };
    const logs: string[] = [];
    const ringErrors: string[] = [];
    const deferred: { kind: 'render' | 'compute'; resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
    let lostResolve!: (info: { reason: string; message: string }) => void;
    let nativePopResult: unknown = null;
    let syncRenderPlaceholderCalls = 0;
    let syncComputePlaceholderCalls = 0;
    let destroyCalls = 0;
    let nativeScopeDepth = 0;
    let resumes = 0;

    const device: Record<string, unknown> = {
      name: 'device',
      queue: { name: 'queue' },
      lost: new Promise((r) => (lostResolve = r)),
      onuncapturederror: null as ((ev: unknown) => void) | null,
      features: new Set<string>(),
      limits: { maxBindGroups: 4 },
      createBuffer: () => ({ kind: 'buffer' }),
      createCommandEncoder: () => ({
        beginRenderPass: () => ({
          setPipeline: (p: unknown) => {
            if (!p) throw new TypeError("Failed to execute 'setPipeline': parameter 1 is not of type 'GPURenderPipeline'");
          },
          end: () => {},
        }),
        beginComputePass: () => ({
          setPipeline: (p: unknown) => {
            if (!p) throw new TypeError("Failed to execute 'setPipeline': parameter 1 is not of type 'GPUComputePipeline'");
          },
          end: () => {},
        }),
      }),
      createRenderPipelineAsync: () => new Promise((resolve, reject) => deferred.push({ kind: 'render', resolve, reject })),
      createComputePipelineAsync: () => new Promise((resolve, reject) => deferred.push({ kind: 'compute', resolve, reject })),
      pushErrorScope: () => {
        nativeScopeDepth++;
      },
      popErrorScope: async () => {
        nativeScopeDepth--;
        return nativePopResult;
      },
      destroy: () => {
        destroyCalls++;
        nativePopResult = null;
        opts.onDestroy?.();
        lostResolve({ reason: 'destroyed', message: 'destroyed' });
      },
    };
    if (opts.withSyncPlaceholders !== false) {
      device.createShaderModule = () => ({ kind: 'shader' });
      device.createRenderPipeline = () => {
        syncRenderPlaceholderCalls++;
        return { kind: 'invalid-render', label: '', getBindGroupLayout: () => ({ kind: 'invalid-bgl' }) };
      };
      device.createComputePipeline = () => {
        syncComputePlaceholderCalls++;
        return { kind: 'invalid-compute', label: '', getBindGroupLayout: () => ({ kind: 'invalid-bgl' }) };
      };
    }

    const gpu = {
      requestAdapter: async () => ({
        info: { vendor: '', architecture: '', device: '', description: '' },
        features: new Set<string>(),
        limits: { maxBindGroups: 4 },
        requestDevice: async () => device,
      }),
      getPreferredCanvasFormat: () => 'bgra8unorm',
      wgslLanguageFeatures: new Set<string>(),
    } as unknown as GPU;

    let wgpu!: WebGpuSession;
    let session!: GpuSession;
    session = new GpuSession(
      {
        canvas: () => ({}) as OffscreenCanvas,
        captured: () => {},
        ringError: (_b, msg) => void ringErrors.push(msg),
        log: (m) => void logs.push(m),
        now: () => performance.now(),
        webgpu: () =>
          (wgpu = new WebGpuSession(
            {
              gpu,
              canvas: () => ({}) as OffscreenCanvas,
              captured: () => {},
              log: (m) => void logs.push(m),
              now: () => performance.now(),
              resume: () => {
                resumes++;
                if (opts.syncResume) for (const r of session.ready()) session.serve(r);
              },
            },
            mem,
          )),
      },
      mem,
    );
    const w = new RingWriter(buffer, 1024, 65536);
    const ring = session.addRing(new RingReader(buffer, 1024))!;
    const call = (key: string, self: number, ids: number[], args: unknown[] = [], future?: number) => {
      const [, , , kinds, , callback] = METHODS.find(([, o, m]) => `${o}.${m}` === key)!;
      const head = [self, ...ids, ...(callback ? [future!] : [])];
      const stream: number[] = [];
      kinds.forEach((k, i) => put(stream, k, args[i]));
      if (isDirect(kinds)) w.put(op(key), [...head, ...stream]);
      else w.put(op(key), [...head, DATA_INLINE, stream.length * 4], new Uint8Array(new Uint32Array(stream).buffer));
    };
    const drainEvents = () => {
      const er = new RingReader(buffer, 65536);
      const evs: { op: number; words: number[] }[] = [];
      for (let c = er.next(); c; c = er.next()) {
        evs.push({ op: c.op, words: Array.from(er.i32.subarray(c.at, c.at + c.words)) });
        er.advance(c);
      }
      er.done();
      return evs;
    };
    const init = async () => {
      w.put(OWN.instance, [1, WEBGPU_VERSION, 65536]);
      call('instance.request_adapter', 1, [2], [undefined], 3);
      session.serve(ring);
      await tick();
      call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
      session.serve(ring);
      await tick();
      drainEvents();
    };
    return {
      session,
      ring,
      w,
      call,
      drainEvents,
      init,
      deferred,
      logs,
      ringErrors,
      device,
      lost: (reason: string, message: string) => lostResolve({ reason, message }),
      setNativePop: (v: unknown) => (nativePopResult = v),
      getWgpu: () => wgpu,
      getSyncRenderPlaceholders: () => syncRenderPlaceholderCalls,
      getSyncComputePlaceholders: () => syncComputePlaceholderCalls,
      getDestroyCalls: () => destroyCalls,
      getNativeScopeDepth: () => nativeScopeDepth,
      getResumes: () => resumes,
    };
  }

  it('must-fix 1: OWN.release before reject still routes errors into ErrorScope, and reusing a released id neither fails nor leaks', async () => {
    const h = asyncHarness();
    await h.init();
    // 1a. Repro 1: release before async pipeline rejects must still report validation error to popErrorScope.
    h.call('device.push_error_scope', 4, [], ['validation']);
    h.call('device.create_render_pipeline', 4, [10], [{}]);
    h.w.put(OWN.release, [10]);
    h.call('device.pop_error_scope', 4, [], [], 30);
    assert.equal(h.session.serve(h.ring), true);
    h.deferred[0].reject(Object.assign(new Error('bad pipeline'), { reason: 'validation' }));
    await tick();
    const f30 = h.drainEvents().find((e) => e.op === EVENT.future && e.words[0] === 30);
    assert.ok(f30, 'popErrorScope settled');
    assert.equal(f30.words[2], value('error_type', 'validation'), 'release before reject must not swallow scope error');
    const objs = (h.getWgpu() as unknown as { objects: Map<number, unknown> }).objects;
    assert.equal(objs.has(10), false, 'released failed pipeline must not populate objects');

    // 1b. Reusing released id 10 for a new pipeline before old pipeline settles must not throw RingError.
    h.call('device.create_render_pipeline', 4, [10], [{}]);
    h.w.put(OWN.release, [10]);
    h.call('device.create_render_pipeline', 4, [10], [{}]);
    assert.equal(h.session.serve(h.ring), true);
    assert.deepEqual(h.ringErrors, []);
    h.deferred[1].resolve({ name: 'old10' });
    h.deferred[2].resolve({ name: 'new10' });
    await tick();
    assert.equal((objs.get(10) as { name?: string })?.name, 'new10');

    // 1c. Reusing released id 11 for a buffer and releasing it must delete the buffer (no leak).
    h.call('device.create_render_pipeline', 4, [11], [{}]);
    h.w.put(OWN.release, [11]);
    h.call('device.create_buffer', 4, [11], [{ size: 16, usage: 1 }]);
    h.w.put(OWN.release, [11]);
    assert.equal(h.session.serve(h.ring), true);
    assert.deepEqual(h.ringErrors, []);
    assert.equal(objs.has(11), false, 'buffer reusing released pending pipeline id must be deleted on release');
    h.deferred[3].resolve({ name: 'stale11' });
    await tick();
    assert.equal(objs.has(11), false, 'stale released pipeline settling must not repopulate objects');
    h.session.close();
  });

  it('must-fix 2: failed async pipeline stores a cached invalid placeholder so subsequent uses stay in ErrorScope without uncaptured errors', async () => {
    const h = asyncHarness({ withSyncPlaceholders: true });
    await h.init();
    h.call('device.push_error_scope', 4, [], ['validation']);
    h.call('device.create_render_pipeline', 4, [10], [{}]);
    h.call('render_pipeline.get_bind_group_layout', 10, [11], [0]);
    h.call('render_pipeline.set_label', 10, [], ['bad']);
    h.call('device.create_command_encoder', 4, [20], [undefined]);
    h.call('command_encoder.begin_render_pass', 20, [21], [{ color_attachments: [] }]);
    h.call('render_pass_encoder.set_pipeline', 21, [], [10]);
    h.call('render_pass_encoder.end', 21, []);
    assert.equal(h.session.serve(h.ring), false);
    h.deferred[0].reject(Object.assign(new Error('bad shader'), { reason: 'validation' }));
    await tick();
    assert.deepEqual(h.session.ready(), [h.ring]);
    assert.equal(h.session.serve(h.ring), true);

    const evs = h.drainEvents();
    assert.equal(evs.filter((e) => e.op === EVENT.error).length, 0, 'invalid placeholder must not trigger uncapturederror');
    assert.deepEqual(h.logs, [], 'invalid placeholder must not log host warnings');
    const objs = (h.getWgpu() as unknown as { objects: Map<number, unknown> }).objects;
    assert.notEqual(objs.get(10), null, 'failed render pipeline id must hold an invalid placeholder, not null');
    assert.notEqual(objs.get(11), null, 'getBindGroupLayout on failed pipeline must return a BGL object');
    assert.equal(h.getSyncRenderPlaceholders(), 1, 'invalid render placeholder built once');
    assert.equal(h.getNativeScopeDepth(), 1, 'dummy scope popped cleanly without disturbing user scope');

    // Second failed render pipeline reuses the cached placeholder; failed compute pipeline caches its own.
    h.call('device.create_render_pipeline', 4, [12], [{}]);
    h.call('device.create_compute_pipeline', 4, [13], [{}]);
    h.call('compute_pipeline.get_bind_group_layout', 13, [14], [0]);
    h.call('command_encoder.begin_compute_pass', 20, [22], [undefined]);
    h.call('compute_pass_encoder.set_pipeline', 22, [], [13]);
    h.call('compute_pass_encoder.end', 22, []);
    assert.equal(h.session.serve(h.ring), false);
    h.deferred[1].reject(Object.assign(new Error('bad shader 2'), { reason: 'validation' }));
    h.deferred[2].reject(Object.assign(new Error('bad compute'), { reason: 'validation' }));
    await tick();
    assert.deepEqual(h.session.ready(), [h.ring]);
    assert.equal(h.session.serve(h.ring), true);
    assert.equal(h.getSyncRenderPlaceholders(), 1, 'second failed render pipeline reuses cached placeholder');
    assert.equal(h.getSyncComputePlaceholders(), 1, 'invalid compute placeholder built once');
    assert.equal(objs.get(12), objs.get(10));
    assert.notEqual(objs.get(13), null);
    assert.notEqual(objs.get(14), null);
    assert.equal(h.drainEvents().filter((e) => e.op === EVENT.error).length, 0);
    assert.deepEqual(h.logs, []);
    h.session.close();
  });

  it('must-fix 3: destroyed or lost device makes popErrorScope return no-error and suppresses late uncaptured errors, while pop-before-destroy keeps its error', async () => {
    // 3a. Repro 3: push -> create(bad, rejects) -> destroy -> popErrorScope => no-error.
    {
      const h = asyncHarness();
      await h.init();
      h.call('device.push_error_scope', 4, [], ['validation']);
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      h.session.serve(h.ring);
      h.deferred[0].reject(Object.assign(new Error('bad shader'), { reason: 'validation' }));
      await tick();
      h.call('device.destroy', 4, []);
      h.call('device.pop_error_scope', 4, [], [], 31);
      h.session.serve(h.ring);
      await tick();
      const f31 = h.drainEvents().find((e) => e.op === EVENT.future && e.words[0] === 31);
      assert.ok(f31);
      assert.equal(f31.words[2], value('error_type', 'no-error'), 'popErrorScope after device.destroy must return no-error');
      h.session.close();
    }

    // 3b. Rejecting async pipeline on an already destroyed device must not emit uncaptured error.
    {
      const h = asyncHarness();
      await h.init();
      h.call('device.destroy', 4, []);
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      h.session.serve(h.ring);
      h.deferred[0].reject(Object.assign(new Error('late reject'), { reason: 'validation' }));
      await tick();
      const evs = h.drainEvents();
      assert.equal(evs.filter((e) => e.op === EVENT.error).length, 0, 'destroyed device must not emit uncaptured error');
      h.session.close();
    }

    // 3c. Unexpected device.lost before popErrorScope resolves -> no-error and no uncaptured error.
    {
      const h = asyncHarness();
      await h.init();
      h.call('device.push_error_scope', 4, [], ['validation']);
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      h.session.serve(h.ring);
      h.lost('unknown', 'gpu crashed');
      await tick();
      h.deferred[0].reject(Object.assign(new Error('bad'), { reason: 'validation' }));
      h.call('device.pop_error_scope', 4, [], [], 32);
      h.session.serve(h.ring);
      await tick();
      const evs = h.drainEvents();
      const f32 = evs.find((e) => e.op === EVENT.future && e.words[0] === 32);
      assert.ok(f32);
      assert.equal(f32.words[2], value('error_type', 'no-error'));
      assert.equal(evs.filter((e) => e.op === EVENT.error).length, 0);
      h.session.close();
    }

    // 3d. Suggestion 1 (Chromium 153 Probe A): push -> create(bad) -> popErrorScope -> destroy immediately
    //     waits for in-flight pipeline before destroying, preserving the captured validation error.
    {
      const h = asyncHarness();
      await h.init();
      h.call('device.push_error_scope', 4, [], ['validation']);
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      h.call('device.pop_error_scope', 4, [], [], 33);
      h.call('device.destroy', 4, []);
      assert.equal(h.session.serve(h.ring), false, 'device.destroy pauses until device in-flight pipelines settle');
      assert.equal(h.getDestroyCalls(), 0);
      h.deferred[0].reject(Object.assign(new Error('bad shader'), { reason: 'validation' }));
      await tick();
      const f33 = h.drainEvents().find((e) => e.op === EVENT.future && e.words[0] === 33);
      assert.ok(f33, 'popErrorScope resolved before destroy ran');
      assert.equal(f33.words[2], value('error_type', 'validation'));
      assert.deepEqual(h.session.ready(), [h.ring]);
      assert.equal(h.session.serve(h.ring), true);
      assert.equal(h.getDestroyCalls(), 1);
      h.session.close();
    }

    // 3e. Recheck Edge 1: push -> create(bad, already settled) -> popErrorScope -> device.destroy() in same batch
    //     must preserve the captured validation error instead of erasing it via a second lostDevices check.
    {
      const h = asyncHarness();
      await h.init();
      h.call('device.push_error_scope', 4, [], ['validation']);
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      assert.equal(h.session.serve(h.ring), true);
      h.deferred[0].reject(Object.assign(new Error('bad shader settled'), { reason: 'validation' }));
      await tick();
      h.call('device.pop_error_scope', 4, [], [], 34);
      h.call('device.destroy', 4, []);
      assert.equal(h.session.serve(h.ring), true);
      assert.equal(h.getDestroyCalls(), 1);
      await tick();
      const evs = h.drainEvents();
      const f34 = evs.find((e) => e.op === EVENT.future && e.words[0] === 34);
      assert.ok(f34, 'popErrorScope settled');
      assert.equal(f34.words[2], value('error_type', 'validation'), 'popErrorScope before device.destroy must keep settled pipeline error');
      assert.match(text(f34.words, 4), /bad shader settled/);
      assert.equal(evs.filter((e) => e.op === EVENT.error).length, 0);
      h.session.close();
    }

    // 3f. Recheck Edge 3: push -> create(bad, pending) -> popErrorScope -> destroy with synchronous host.resume
    //     still preserves the captured validation error even when destroy runs before wait.then() microtask.
    {
      const h = asyncHarness({ syncResume: true });
      await h.init();
      h.call('device.push_error_scope', 4, [], ['validation']);
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      h.call('device.pop_error_scope', 4, [], [], 35);
      h.call('device.destroy', 4, []);
      assert.equal(h.session.serve(h.ring), false);
      assert.equal(h.getDestroyCalls(), 0);
      h.deferred[0].reject(Object.assign(new Error('bad shader sync-resume'), { reason: 'validation' }));
      await tick();
      assert.equal(h.getDestroyCalls(), 1);
      const evs = h.drainEvents();
      const f35 = evs.find((e) => e.op === EVENT.future && e.words[0] === 35);
      assert.ok(f35, 'popErrorScope settled');
      assert.equal(f35.words[2], value('error_type', 'validation'), 'sync resume running destroy must not erase scope error');
      assert.match(text(f35.words, 4), /bad shader sync-resume/);
      assert.equal(evs.filter((e) => e.op === EVENT.error).length, 0);
      h.session.close();
    }

    // 3g. Device lost AFTER popErrorScope while pipeline is still pending (before reject) returns no-error.
    {
      const h = asyncHarness();
      await h.init();
      h.call('device.push_error_scope', 4, [], ['validation']);
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      h.call('device.pop_error_scope', 4, [], [], 36);
      assert.equal(h.session.serve(h.ring), true);
      h.lost('unknown', 'gpu crashed mid-compile');
      await tick();
      h.deferred[0].reject(Object.assign(new Error('bad after lost'), { reason: 'validation' }));
      await tick();
      const evs = h.drainEvents();
      const f36 = evs.find((e) => e.op === EVENT.future && e.words[0] === 36);
      assert.ok(f36, 'popErrorScope settled');
      assert.equal(f36.words[2], value('error_type', 'no-error'), 'pipeline rejecting after device.lost must not populate waiting scope');
      assert.equal(evs.filter((e) => e.op === EVENT.error).length, 0);
      h.session.close();
    }
  });

  it('must-fix 4: duplicate id while a pipeline is pending throws RingError synchronously without unhandled rejection', async () => {
    let unhandled: unknown = null;
    const onUnhandled = (err: unknown) => {
      unhandled = err;
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // 4a. Repro 4: sync->async create_render_pipeline(10) followed by create_buffer(10).
      {
        const h = asyncHarness();
        await h.init();
        h.call('device.create_render_pipeline', 4, [10], [{}]);
        h.call('device.create_buffer', 4, [10], [{ size: 16, usage: 1 }]);
        h.session.serve(h.ring);
        assert.equal(h.ringErrors.length, 1, 'duplicate id must drop ring synchronously');
        assert.match(h.ringErrors[0], /object 10 made twice/);
        assert.equal(h.ring.reader.lost, true);
        h.deferred[0].resolve({ name: 'p10' });
        await tick();
        assert.equal(unhandled, null, `unexpected unhandledRejection: ${unhandled}`);
        h.session.close();
      }
      // 4b. Explicit create_render_pipeline_async(15) followed by create_buffer(15).
      {
        const h = asyncHarness();
        await h.init();
        h.call('device.create_render_pipeline_async', 4, [15], [{}], 40);
        h.call('device.create_buffer', 4, [15], [{ size: 16, usage: 1 }]);
        h.session.serve(h.ring);
        assert.equal(h.ringErrors.length, 1, 'duplicate id with createPipelineAsync must drop ring synchronously');
        assert.match(h.ringErrors[0], /object 15 made twice/);
        h.deferred[0].resolve({ name: 'pa15' });
        await tick();
        assert.equal(unhandled, null, `unexpected unhandledRejection: ${unhandled}`);
        h.session.close();
      }
      // 4c. Sync fallback path (no host.resume): duplicate id drops ring before calling native createRenderPipeline.
      {
        const g = fakeGpu();
        const h = harness(g.gpu);
        h.instance();
        h.call('instance.request_adapter', 1, [2], [undefined], 3);
        h.run();
        await tick();
        h.call('adapter.request_device', 2, [4, 5, 6], [undefined], 7);
        h.run();
        await tick();
        h.call('device.create_buffer', 4, [10], [{ size: 16, usage: 1 }]);
        h.run();
        h.call('device.create_render_pipeline', 4, [10], [{}]);
        assert.throws(() => h.run(), (err) => err instanceof RingError && /object 10 made twice/.test(err.message));
        assert.equal(g.calls.filter((c) => c.startsWith('device.createRenderPipeline(')).length, 0, 'duplicate id must throw before native createRenderPipeline');
      }
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('must-fix 5: 32-bit ids with bit 30/31 do not collide in mustWait/ready and distinguish surface vs pipeline waits', async () => {
    const h = asyncHarness();
    await h.init();
    // 5a. Repro 5: pipeline id 0x40000001 (bit 30) and 0xc0000002 (bits 30+31).
    for (const badId of [0x40000001, 0xc0000002]) {
      const encId = badId + 100;
      const passId = badId + 101;
      h.call('device.create_render_pipeline', 4, [badId], [{}]);
      h.call('device.create_command_encoder', 4, [encId], [undefined]);
      h.call('command_encoder.begin_render_pass', encId, [passId], [{ color_attachments: [] }]);
      h.call('render_pass_encoder.set_pipeline', passId, [], [badId]);
      h.call('render_pass_encoder.end', passId, []);
      assert.equal(h.session.serve(h.ring), false);
      assert.equal(h.session.ready().length, 0, `ring must stay paused while pipeline 0x${badId.toString(16)} is pending`);
      const w = h.ring.waiting as unknown as { kind?: string; wait?: { kind?: string; id?: number } };
      assert.equal(w?.kind, 'webgpu');
      assert.equal(w?.wait?.kind, 'pipeline');
      assert.equal(w?.wait?.id, badId);
      h.deferred[h.deferred.length - 1].resolve({ name: `p_${badId}` });
      await tick();
      assert.deepEqual(h.session.ready(), [h.ring]);
      assert.equal(h.session.serve(h.ring), true);
    }
    // 5b. Surface with bit 30 set (0x40000005) must stay a surface wait, not misclassified as pipeline wait.
    const surfId = 0x40000005;
    h.call('instance.create_surface', 1, [surfId], [{ label: 'hi-bit' }]);
    h.w.put(op('surface.present'), [surfId]);
    assert.equal(h.session.serve(h.ring), false);
    assert.equal(h.session.ready().length, 0, 'surface wait with bit 30 must not wake prematurely');
    const sw = h.ring.waiting as unknown as { kind?: string; wait?: { kind?: string; id?: number } };
    assert.equal(sw?.kind, 'webgpu');
    assert.equal(sw?.wait?.kind, 'surface');
    assert.equal(sw?.wait?.id, surfId);
    h.session.close();
  });

  it('must-fix 6: caps concurrent in-flight pipelines and errorScope depth, attaches O(1) matching scopes, and keeps first-error creation order', async () => {
    // 6a. Concurrency cap (64) applies even when pipelines are released immediately after creation.
    {
      const h = asyncHarness();
      await h.init();
      for (let i = 0; i < 70; i++) {
        h.call('device.create_render_pipeline', 4, [100 + i], [{}]);
        h.w.put(OWN.release, [100 + i]);
      }
      assert.equal(h.session.serve(h.ring), false, 'ring pauses once in-flight pipelines reach cap');
      assert.equal(h.deferred.length, 64, 'at most 64 concurrent async pipeline compilations in flight');
      assert.equal(h.session.ready().length, 0);
      for (let i = 0; i < 6; i++) h.deferred[i].resolve({ name: `p${i}` });
      await tick();
      assert.deepEqual(h.session.ready(), [h.ring]);
      assert.equal(h.session.serve(h.ring), true, 'remaining 6 pipelines start once slots free up');
      assert.equal(h.deferred.length, 70);
      h.session.close();
    }

    // 6b. Nested scopes: O(1) attachment (at most innermost validation + innermost internal) and creation-order first error.
    {
      const h = asyncHarness();
      await h.init();
      for (let i = 0; i < 20; i++) {
        h.call('device.push_error_scope', 4, [], ['out-of-memory']);
        h.call('device.push_error_scope', 4, [], ['validation']);
        h.call('device.push_error_scope', 4, [], ['internal']);
      }
      h.call('device.create_render_pipeline', 4, [10], [{}]);
      h.call('device.create_render_pipeline', 4, [11], [{}]);
      assert.equal(h.session.serve(h.ring), true);
      const map = (h.getWgpu() as unknown as { errorScopes: WeakMap<object, { stack?: { pending: Set<unknown> }[]; length?: number }> }).errorScopes;
      const entry = map.get(h.device);
      const stack = Array.isArray(entry) ? entry : entry?.stack ?? [];
      assert.equal(stack.length, 60);
      const nonEmpty = stack.filter((s) => s.pending.size > 0);
      assert.equal(nonEmpty.length, 2, 'only innermost validation and innermost internal scopes track pending pipelines');
      assert.equal(nonEmpty[0].pending.size, 2);
      assert.equal(nonEmpty[1].pending.size, 2);

      // Creation-order first error: reject second pipeline (11) BEFORE first pipeline (10).
      h.call('device.pop_error_scope', 4, [], [], 40); // internal
      h.call('device.pop_error_scope', 4, [], [], 41); // validation
      assert.equal(h.session.serve(h.ring), true);
      h.deferred[1].reject(Object.assign(new Error('second error'), { reason: 'validation' }));
      h.deferred[0].reject(Object.assign(new Error('first error'), { reason: 'validation' }));
      await tick();
      const f41 = h.drainEvents().find((e) => e.op === EVENT.future && e.words[0] === 41);
      assert.ok(f41);
      assert.equal(f41.words[2], value('error_type', 'validation'));
      assert.match(text(f41.words, 4), /first error/, 'earlier-created pipeline error must win over faster-rejecting later pipeline');
      h.session.close();
    }

    // 6c. ErrorScope depth cap (1024) drops bad ring cleanly on the 1025th push.
    {
      const h = asyncHarness();
      await h.init();
      for (let i = 0; i < 1024; i++) h.call('device.push_error_scope', 4, [], ['validation']);
      assert.equal(h.session.serve(h.ring), true);
      assert.deepEqual(h.ringErrors, []);
      h.call('device.push_error_scope', 4, [], ['validation']);
      assert.equal(h.session.serve(h.ring), true);
      assert.equal(h.ringErrors.length, 1);
      assert.match(h.ringErrors[0], /error scopes/i);
      assert.equal(h.ring.reader.lost, true);
      h.session.close();
    }
  });
});


