// GPU worker side of h5box's Vulkan-on-WebGPU backend (dist/gpu.vulkan.js, docs/tasks/arm64-vulkan-protocol.md).
// Loaded on demand by src/gpu/worker.ts the first time a process sends a Vulkan ring command (op in 0x2000..0x20ff).
// Translates SPIR-V -> WGSL via dist/gpu.naga.wasm (loaded lazily on handshake) and executes on WebGPU GPUDevice.
//
// Security invariant: nothing read from the guest command ring or guest linear memory is trusted. Framing errors throw
// RingError (which drops only that ring); OOB pointers, invalid handles, malformed SPIR-V, or unsupported capabilities
// return explicit VkResult errors without crashing the worker or affecting other rings/processes.

import type { ProcessMemory } from './gles.ts';
import { RingError, type Command, type RingReader } from './ring.ts';
import {
  VK_ADAPTER_INFO_BYTES,
  VK_CMD,
  VK_FEAT,
  VK_GUEST_MIN_ADDR,
  VK_MAX_DEVICES,
  VK_MAX_DIRECT_UPLOAD_BYTES,
  VK_MAX_DIRECT_UPLOAD_COUNT,
  VK_MAX_FUSED_READBACK_BYTES,
  VK_MAX_FUSED_READBACK_COUNT,
  VK_MAX_INFLIGHT_READBACK_BYTES,
  VK_MAX_INFLIGHT_READBACK_COUNT,
  VK_MAX_PC_SLOTS_PER_SUBMIT,
  VK_MAX_SUBMIT_STREAM_BYTES,
  VK_MAX_UPDATE_BYTES_PER_SUBMIT,
  VK_MAX_UPLOAD_OP_BYTES,
  VK_OP,
  VK_RESULT,
  VK_TRANSFER_CHUNK_BYTES,
  VK_UPLOAD_CHUNK_BYTES,
  VULKAN_PROTO_VERSION,
} from './vulkan-ops.ts';

/** What VulkanSession needs of its GPU worker host (or a unit-test harness). */
export interface VulkanHost {
  /** Browser navigator.gpu (undefined when WebGPU is unavailable). */
  gpu: GPU | undefined;
  /** Loads gpu.naga.wasm bytes on demand. */
  loadNaga(): Promise<ArrayBuffer>;
  /** Schedules ring `base` to resume draining after an async Vulkan command completes. */
  resume(ringBase: number): void;
  log(message: string): void;
  /** Minimum valid guest pointer address (default VK_GUEST_MIN_ADDR = 0x10000). */
  minAddr?: number;
  /** Optional idle timeout (ms) before pooled MAP_READ staging buffers are destroyed (default 10000). */
  readbackPoolIdleMs?: number;
  /** Optional GPUBindGroup LRU cache entry limit per device (default 2048). */
  bgCacheMax?: number;
}

/** WebGPU numeric usage / map constants (safe in Node unit tests where browser globals do not exist). */
const BUFFER_MAP_READ = 0x0001;
const BUFFER_COPY_SRC = 0x0004;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_UNIFORM = 0x0040;
const BUFFER_STORAGE = 0x0080;
const BUFFER_INDIRECT = 0x0100;
const MAP_READ = 0x0001;
const SHADER_STAGE_COMPUTE = 0x0004;

const PC_SLOT_STRIDE = 256;
const PC_BUF_INIT_BYTES = 4096;
const BG_CACHE_MAX = 2048;

const READBACK_POOL_MIN_BYTES = 4096;
const READBACK_POOL_MAX_TOTAL_BYTES = 96 << 20;
const READBACK_POOL_MAX_COUNT = 8;
const READBACK_POOL_IDLE_MS = 10_000;

const td = new TextDecoder();
const te = new TextEncoder();

interface NagaExports {
  memory: WebAssembly.Memory;
  naga_alloc(size: number): number;
  naga_free(ptr: number, size: number): void;
  naga_out_ptr(): number;
  naga_out_len(): number;
  naga_meta_ptr(): number;
  naga_meta_len(): number;
  spv_validate(spvPtr: number, spvLen: number, flags: number): number;
  spv_to_wgsl(
    spvPtr: number,
    spvLen: number,
    entryPtr: number,
    entryLen: number,
    specPtr: number,
    specLen: number,
    flags: number,
    pcGroup: number,
    maxWgX: number,
    maxWgInv: number,
    maxBindGroups: number,
  ): number;
}

export interface ShaderBindingMeta {
  group: number;
  binding: number;
  kind: 'storage' | 'read-only-storage' | 'uniform';
}

export interface ShaderMeta {
  wg: [number, number, number];
  virtWg: [number, number, number];
  pcGroup: number | null;
  pcSize: number;
  usesSubgroups: boolean;
  usesF16: boolean;
  bindings: ShaderBindingMeta[];
}

/** Wrapper around instantiated gpu.naga.wasm. */
export class NagaTranslator {
  private readonly ex: NagaExports;

  private constructor(ex: NagaExports) {
    this.ex = ex;
  }

  static async create(wasmBytes: ArrayBuffer | Uint8Array): Promise<NagaTranslator> {
    const src = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
    const { instance } = await WebAssembly.instantiate(src as BufferSource, {});
    return new NagaTranslator(instance.exports as unknown as NagaExports);
  }

  private mem(): Uint8Array {
    return new Uint8Array(this.ex.memory.buffer);
  }

  private readOut(): string {
    const ptr = this.ex.naga_out_ptr() >>> 0;
    const len = this.ex.naga_out_len() >>> 0;
    return len ? td.decode(this.mem().subarray(ptr, ptr + len)) : '';
  }

  private readMeta(): string {
    const ptr = this.ex.naga_meta_ptr() >>> 0;
    const len = this.ex.naga_meta_len() >>> 0;
    return len ? td.decode(this.mem().subarray(ptr, ptr + len)) : '';
  }

  validate(spv: Uint8Array, flags: number): { ok: true } | { ok: false; error: string } {
    const spvPtr = this.ex.naga_alloc(spv.length) >>> 0;
    if (!spvPtr && spv.length > 0) return { ok: false, error: 'naga_alloc failed' };
    try {
      this.mem().set(spv, spvPtr);
      const rc = this.ex.spv_validate(spvPtr, spv.length, flags >>> 0);
      if (rc !== 0) return { ok: false, error: this.readOut() || `spv_validate failed (${rc})` };
      return { ok: true };
    } finally {
      this.ex.naga_free(spvPtr, spv.length);
    }
  }

  toWgsl(
    spv: Uint8Array,
    entry: string,
    spec: Uint8Array,
    flags: number,
    pcGroup: number,
    maxWgX: number,
    maxWgInv: number,
    maxBindGroups: number,
  ): { ok: true; wgsl: string; meta: ShaderMeta } | { ok: false; error: string } {
    const entryBytes = te.encode(entry);
    const spvPtr = this.ex.naga_alloc(spv.length) >>> 0;
    const entryPtr = this.ex.naga_alloc(entryBytes.length) >>> 0;
    const specPtr = spec.length > 0 ? (this.ex.naga_alloc(spec.length) >>> 0) : 0;
    try {
      if (spv.length > 0) this.mem().set(spv, spvPtr);
      if (entryBytes.length > 0) this.mem().set(entryBytes, entryPtr);
      if (spec.length > 0) this.mem().set(spec, specPtr);
      const rc = this.ex.spv_to_wgsl(
        spvPtr,
        spv.length,
        entryPtr,
        entryBytes.length,
        specPtr,
        spec.length,
        flags >>> 0,
        pcGroup >>> 0,
        maxWgX >>> 0,
        maxWgInv >>> 0,
        maxBindGroups >>> 0,
      );
      if (rc !== 0) return { ok: false, error: this.readOut() || `spv_to_wgsl failed (${rc})` };
      const wgsl = this.readOut();
      const meta = JSON.parse(this.readMeta()) as ShaderMeta;
      return { ok: true, wgsl, meta };
    } catch (err) {
      return { ok: false, error: String(err) };
    } finally {
      this.ex.naga_free(spvPtr, spv.length);
      this.ex.naga_free(entryPtr, entryBytes.length);
      if (spec.length > 0) this.ex.naga_free(specPtr, spec.length);
    }
  }
}

interface VkMemoryState {
  buf: GPUBuffer;
  size: number;
  alignedSize: number;
  memType: number;
}

interface VkPipelineState {
  id: number;
  pipeline: GPUComputePipeline;
  meta: ShaderMeta;
  groupLayouts: Map<number, GPUBindGroupLayout>;
  bindingsByGroup: Map<number, ShaderBindingMeta[]>;
  emptyGroups: Map<number, GPUBindGroup>;
  pcLayout: GPUBindGroupLayout | null;
  pcBg: GPUBindGroup | null;
  pcBgGen: number;
}

interface VkFenceState {
  signaled: boolean;
  error: number;
  promise: Promise<void> | null;
}

interface BoundDescriptorEntry {
  binding: number;
  memId: number;
  offset: number;
  size: number;
  isUniform: boolean;
}

interface PooledReadbackBuf {
  buf: GPUBuffer;
  size: number;
  pooled: boolean;
  lastUsedMs: number;
}

interface InflightReadback {
  dstMemId: number;
  dstStart: number;
  dstEnd: number;
  aborted: boolean;
  done: Promise<void>;
  resolveDone: () => void;
}

interface BgCacheEntry {
  bg: GPUBindGroup;
  pipeId: number;
  memIds: number[];
}

interface VkDeviceState {
  id: number;
  device: GPUDevice;
  lost: boolean;
  featuresMask: number;
  limits: GPUSupportedLimits;
  memories: Map<number, VkMemoryState>;
  shaders: Map<number, Uint8Array>;
  pipelines: Map<number, VkPipelineState>;
  fences: Map<number, VkFenceState>;
  ephemeral: Set<GPUBuffer>;
  pendingWork: Set<Promise<void>>;
  readbackPool: PooledReadbackBuf[];
  readbackPoolBytes: number;
  readbackInFlight: Set<PooledReadbackBuf>;
  readbackInFlightBytes: number;
  inflightReadbacks: Set<InflightReadback>;
  lostWaiters: Set<() => void>;
  pendingIdleError: number;
  poolTimer: ReturnType<typeof setTimeout> | null;
  rbPoolHits: number;
  rbPoolMisses: number;
  bgCache: Map<string, BgCacheEntry>;
  bgByMem: Map<number, Set<string>>;
  bgByPipe: Map<number, Set<string>>;
  bgCacheHits: number;
  bgCacheMisses: number;
  pcBuf: GPUBuffer | null;
  pcBufSize: number;
  pcBufGen: number;
  fillPipe: { pipeline: GPUComputePipeline; bgl: GPUBindGroupLayout } | null;
  byteCopyPipe: { pipeline: GPUComputePipeline; bgl: GPUBindGroupLayout } | null;
}

const u64 = (lo: number, hi: number): number => (hi >>> 0) * 0x100000000 + (lo >>> 0);

function writeU64(dv: DataView, off: number, val: number): void {
  const safe = Math.max(0, Math.floor(val));
  dv.setUint32(off, safe >>> 0, true);
  dv.setUint32(off + 4, Math.floor(safe / 0x100000000) >>> 0, true);
}

function writeCString(dst: Uint8Array, off: number, cap: number, str: string): void {
  dst.fill(0, off, off + cap);
  if (cap <= 1) return;
  const enc = te.encode(str);
  const n = Math.min(enc.length, cap - 1);
  dst.set(enc.subarray(0, n), off);
}

const FILL_WGSL = `
struct FillParams { wordOff: u32, wordCount: u32, val: u32, stride: u32 }
@group(0) @binding(0) var<uniform> p: FillParams;
@group(0) @binding(1) var<storage, read_write> dst: array<u32>;
@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  var i = gid.x;
  while (i < p.wordCount) {
    dst[p.wordOff + i] = p.val;
    i = i + p.stride;
  }
}
`;

const BYTE_COPY_WGSL = `
struct CopyParams { srcOff: u32, dstOff: u32, byteCount: u32, stride: u32 }
@group(0) @binding(0) var<uniform> p: CopyParams;
@group(0) @binding(1) var<storage, read_write> src: array<u32>;
@group(0) @binding(2) var<storage, read_write> dst: array<atomic<u32>>;
fn writeByte(off: u32, b: u32) {
  let w = off >> 2u;
  let sh = (off & 3u) * 8u;
  let clr = ~(0xffu << sh);
  let ins = (b & 0xffu) << sh;
  loop {
    let old = atomicLoad(&dst[w]);
    let res = atomicCompareExchangeWeak(&dst[w], old, (old & clr) | ins);
    if (res.exchanged) { break; }
  }
}
@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  var i = gid.x;
  while (i < p.byteCount) {
    let so = p.srcOff + i;
    let b = (src[so >> 2u] >> ((so & 3u) * 8u)) & 0xffu;
    writeByte(p.dstOff + i, b);
    i = i + p.stride;
  }
}
`;

/** One process's Vulkan-on-WebGPU session inside the GPU worker. */
export class VulkanSession {
  private readonly host: VulkanHost;
  private readonly mem: ProcessMemory;
  private readonly minAddr: number;
  private naga: NagaTranslator | null = null;
  private nagaLoading: Promise<NagaTranslator> | null = null;
  private adapter: GPUAdapter | null = null;
  private readonly devices = new Map<number, VkDeviceState>();
  private creatingDevices = 0;
  /** Rings currently awaiting an async Vulkan completion (prevents overlapping reads on the same ring). */
  private readonly pendingRings = new Set<number>();
  /** Rings dropped by dropRing() so settled promises never answer a lost ring. */
  private readonly droppedRings = new Set<number>();
  private closed = false;

  constructor(host: VulkanHost, mem: ProcessMemory) {
    this.host = host;
    this.mem = mem;
    this.minAddr = host.minAddr ?? VK_GUEST_MIN_ADDR;
  }

  /** Whether ring `base` has an async Vulkan operation in flight. */
  isPending(ringBase: number): boolean {
    return this.pendingRings.has(ringBase);
  }

  /** Marks ring `base` dropped so any in-flight async reply on it is discarded. */
  dropRing(ringBase: number): void {
    this.pendingRings.delete(ringBase);
    this.droppedRings.add(ringBase);
  }

  /** Releases every WebGPU device, buffer, and staging resource immediately (e.g. on process exit / SIGKILL). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingRings.clear();
    for (const id of [...this.devices.keys()]) this.destroyDevice(id);
    this.adapter = null;
  }

  /** Diagnostic counts for unit/integration/E2E leak verification. */
  stats(): { devices: number; buffers: number; ephemeral: number; pendingRings: number } {
    let buffers = 0;
    let ephemeral = 0;
    for (const d of this.devices.values()) {
      buffers += d.memories.size;
      ephemeral += d.ephemeral.size + d.readbackInFlight.size;
    }
    return { devices: this.devices.size, buffers, ephemeral, pendingRings: this.pendingRings.size };
  }

  /** Pool/cache diagnostics for unit tests (does not change stats() shape). */
  cacheStats(): {
    rbPoolIdle: number;
    rbPoolBytes: number;
    rbPoolInFlight: number;
    rbPoolHits: number;
    rbPoolMisses: number;
    bgCacheSize: number;
    bgCacheHits: number;
    bgCacheMisses: number;
    pcBufBytes: number;
  } {
    let rbPoolIdle = 0;
    let rbPoolBytes = 0;
    let rbPoolInFlight = 0;
    let rbPoolHits = 0;
    let rbPoolMisses = 0;
    let bgCacheSize = 0;
    let bgCacheHits = 0;
    let bgCacheMisses = 0;
    let pcBufBytes = 0;
    for (const d of this.devices.values()) {
      rbPoolIdle += d.readbackPool.length;
      rbPoolBytes += d.readbackPoolBytes;
      rbPoolInFlight += d.readbackInFlight.size;
      rbPoolHits += d.rbPoolHits;
      rbPoolMisses += d.rbPoolMisses;
      bgCacheSize += d.bgCache.size;
      bgCacheHits += d.bgCacheHits;
      bgCacheMisses += d.bgCacheMisses;
      pcBufBytes += d.pcBufSize;
    }
    return { rbPoolIdle, rbPoolBytes, rbPoolInFlight, rbPoolHits, rbPoolMisses, bgCacheSize, bgCacheHits, bgCacheMisses, pcBufBytes };
  }

  private guestBytes(ptr: number, len: number): Uint8Array | null {
    const p = ptr >>> 0;
    const n = len >>> 0;
    if (n === 0) return new Uint8Array(0);
    if (p < this.minAddr) return null;
    return this.mem.bytes(p, n);
  }

  private ensureNaga(): Promise<NagaTranslator> {
    if (this.naga) return Promise.resolve(this.naga);
    if (!this.nagaLoading) {
      this.nagaLoading = this.host.loadNaga().then(async (buf) => {
        const tr = await NagaTranslator.create(buf);
        this.naga = tr;
        return tr;
      });
      this.nagaLoading.catch(() => {
        this.nagaLoading = null;
      });
    }
    return this.nagaLoading;
  }

  private detectWgslFeatures(): number {
    let mask = 0;
    const wgslFeats = (this.host.gpu as (GPU & { wgslLanguageFeatures?: ReadonlySet<string> }) | undefined)?.wgslLanguageFeatures;
    if (wgslFeats?.has('uniform_buffer_standard_layout')) mask |= VK_FEAT.UNIFORM_STD_LAYOUT;
    return mask;
  }

  private writeAdapterInfo(
    out: Uint8Array,
    adapter: GPUAdapter,
    limits: GPUSupportedLimits,
    featuresMask: number,
  ): void {
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    out.fill(0, 0, VK_ADAPTER_INFO_BYTES);
    const info = (adapter as GPUAdapter & {
      info?: {
        vendor?: string;
        architecture?: string;
        device?: string;
        description?: string;
        subgroupMinSize?: number;
        subgroupMaxSize?: number;
        isFallbackAdapter?: boolean;
      };
    }).info;
    const isFallback = !!(info?.isFallbackAdapter || (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter);
    const mask = featuresMask | (isFallback ? VK_FEAT.FALLBACK_ADAPTER : 0);
    const sgMin = info?.subgroupMinSize && info.subgroupMinSize > 0 ? info.subgroupMinSize : 4;
    const sgMax = info?.subgroupMaxSize && info.subgroupMaxSize >= sgMin ? info.subgroupMaxSize : sgMin;

    dv.setUint32(0, VK_ADAPTER_INFO_BYTES, true);
    dv.setUint32(4, mask >>> 0, true);
    dv.setUint32(8, sgMin >>> 0, true);
    dv.setUint32(12, sgMax >>> 0, true);
    writeU64(dv, 16, limits.maxBufferSize);
    writeU64(dv, 24, limits.maxStorageBufferBindingSize);
    writeU64(dv, 32, limits.maxUniformBufferBindingSize);
    dv.setUint32(40, limits.maxBindGroups >>> 0, true);
    dv.setUint32(44, limits.maxStorageBuffersPerShaderStage >>> 0, true);
    dv.setUint32(48, limits.maxUniformBuffersPerShaderStage >>> 0, true);
    dv.setUint32(52, limits.maxDynamicStorageBuffersPerPipelineLayout >>> 0, true);
    dv.setUint32(56, limits.maxDynamicUniformBuffersPerPipelineLayout >>> 0, true);
    dv.setUint32(60, limits.minStorageBufferOffsetAlignment >>> 0, true);
    dv.setUint32(64, limits.minUniformBufferOffsetAlignment >>> 0, true);
    dv.setUint32(68, limits.maxComputeWorkgroupStorageSize >>> 0, true);
    dv.setUint32(72, limits.maxComputeInvocationsPerWorkgroup >>> 0, true);
    dv.setUint32(76, limits.maxComputeWorkgroupSizeX >>> 0, true);
    dv.setUint32(80, limits.maxComputeWorkgroupSizeY >>> 0, true);
    dv.setUint32(84, limits.maxComputeWorkgroupSizeZ >>> 0, true);
    dv.setUint32(88, limits.maxComputeWorkgroupsPerDimension >>> 0, true);
    dv.setUint32(92, 0, true);

    const vendor = (info?.vendor || 'webgpu').trim();
    const detail = (info?.description || info?.device || info?.architecture || '').trim();
    const label = detail ? `h5box (WebGPU: ${vendor} ${detail})` : `h5box (WebGPU: ${vendor})`;
    writeCString(out, 96, 64, label);
    writeCString(out, 160, 32, vendor);
  }

  /** Launches an async operation on ring `r`, pausing only that ring until it answers. */
  private runAsync(r: RingReader, fn: () => Promise<number[]>): boolean {
    const base = r.base;
    this.droppedRings.delete(base);
    this.pendingRings.add(base);
    void fn()
      .catch((err) => {
        this.host.log(`vulkan async error: ${err instanceof Error ? err.message : String(err)}`);
        return [VK_RESULT.ERROR_DEVICE_LOST];
      })
      .then((reply) => {
        if (this.closed || this.droppedRings.has(base)) return;
        this.pendingRings.delete(base);
        if (r.lost) return;
        r.answer(reply);
        this.host.resume(base);
      });
    return true;
  }

  /**
   * Executes one Vulkan command `c` on ring `r`.
   * Returns `true` if the command launched an async promise and paused `r` until completion, `false` if handled synchronously.
   */
  run(r: RingReader, c: Command): boolean {
    const w = (i: number): number => r.i32[c.at + i] >>> 0;
    const need = (n: number): void => {
      if (c.words < n) throw new RingError(`vulkan op 0x${c.op.toString(16)} needs ${n} words, got ${c.words}`);
    };

    switch (c.op) {
      case VK_OP.HANDSHAKE: {
        need(1);
        const clientVer = w(0);
        if (clientVer !== VULKAN_PROTO_VERSION) {
          r.answer([VK_RESULT.ERROR_INCOMPATIBLE_DRIVER, VULKAN_PROTO_VERSION, 0]);
          return false;
        }
        return this.runAsync(r, async () => {
          try {
            await this.ensureNaga();
            return [VK_RESULT.SUCCESS, VULKAN_PROTO_VERSION, this.detectWgslFeatures()];
          } catch (err) {
            this.host.log(`vulkan handshake: failed to load gpu.naga.wasm: ${err}`);
            return [VK_RESULT.ERROR_INITIALIZATION_FAILED, VULKAN_PROTO_VERSION, 0];
          }
        });
      }

      case VK_OP.ENUMERATE_ADAPTER: {
        need(2);
        const outPtr = w(0);
        const outCap = w(1);
        if (outCap < VK_ADAPTER_INFO_BYTES) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY, 0, 0]);
          return false;
        }
        if (!this.guestBytes(outPtr, VK_ADAPTER_INFO_BYTES)) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY, 0, 0]);
          return false;
        }
        return this.runAsync(r, async () => {
          if (!this.host.gpu) return [VK_RESULT.SUCCESS, 0, 0];
          let adapter = this.adapter;
          if (!adapter) {
            adapter = (await this.host.gpu.requestAdapter({ powerPreference: 'high-performance' })) ?? (await this.host.gpu.requestAdapter());
            if (!adapter) return [VK_RESULT.SUCCESS, 0, 0];
            this.adapter = adapter;
          }
          let feats = this.detectWgslFeatures();
          if (adapter.features.has('subgroups')) feats |= VK_FEAT.SUBGROUPS;
          if (adapter.features.has('shader-f16')) feats |= VK_FEAT.SHADER_F16;
          if (adapter.features.has('timestamp-query')) feats |= VK_FEAT.TIMESTAMP_QUERY;
          const out = this.guestBytes(outPtr, VK_ADAPTER_INFO_BYTES);
          if (!out) return [VK_RESULT.ERROR_OUT_OF_HOST_MEMORY, 0, 0];
          this.writeAdapterInfo(out, adapter, adapter.limits, feats);
          return [VK_RESULT.SUCCESS, 1, VK_ADAPTER_INFO_BYTES];
        });
      }

      case VK_OP.CREATE_DEVICE: {
        need(4);
        const devId = w(0);
        const reqFeats = w(1);
        const outPtr = w(2);
        const outCap = w(3);
        if (!devId || this.devices.has(devId)) {
          r.answer([VK_RESULT.ERROR_INITIALIZATION_FAILED, 0]);
          return false;
        }
        if (this.devices.size + this.creatingDevices >= VK_MAX_DEVICES) {
          r.answer([VK_RESULT.ERROR_TOO_MANY_OBJECTS, 0]);
          return false;
        }
        if (outCap > 0 && (outCap < VK_ADAPTER_INFO_BYTES || !this.guestBytes(outPtr, VK_ADAPTER_INFO_BYTES))) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY, 0]);
          return false;
        }
        this.creatingDevices++;
        return this.runAsync(r, async () => {
          try {
          if (!this.host.gpu) return [VK_RESULT.ERROR_INCOMPATIBLE_DRIVER, 0];
          let adapter = this.adapter;
          if (!adapter) {
            adapter = (await this.host.gpu.requestAdapter({ powerPreference: 'high-performance' })) ?? (await this.host.gpu.requestAdapter());
            if (!adapter) return [VK_RESULT.ERROR_INCOMPATIBLE_DRIVER, 0];
            this.adapter = adapter;
          }
          const requiredFeatures: GPUFeatureName[] = [];
          let enabledMask = this.detectWgslFeatures();
          if (adapter.features.has('subgroups') && (reqFeats === 0 || (reqFeats & VK_FEAT.SUBGROUPS))) {
            requiredFeatures.push('subgroups' as GPUFeatureName);
            enabledMask |= VK_FEAT.SUBGROUPS;
          }
          if (adapter.features.has('shader-f16') && (reqFeats & VK_FEAT.SHADER_F16)) {
            requiredFeatures.push('shader-f16' as GPUFeatureName);
            enabledMask |= VK_FEAT.SHADER_F16;
          }
          const lim = adapter.limits;
          const requiredLimits: Record<string, number> = {
            maxBufferSize: lim.maxBufferSize,
            maxStorageBufferBindingSize: lim.maxStorageBufferBindingSize,
            maxUniformBufferBindingSize: lim.maxUniformBufferBindingSize,
            maxBindGroups: lim.maxBindGroups,
            maxStorageBuffersPerShaderStage: lim.maxStorageBuffersPerShaderStage,
            maxUniformBuffersPerShaderStage: lim.maxUniformBuffersPerShaderStage,
            maxComputeWorkgroupStorageSize: lim.maxComputeWorkgroupStorageSize,
            maxComputeInvocationsPerWorkgroup: lim.maxComputeInvocationsPerWorkgroup,
            maxComputeWorkgroupSizeX: lim.maxComputeWorkgroupSizeX,
            maxComputeWorkgroupSizeY: lim.maxComputeWorkgroupSizeY,
            maxComputeWorkgroupSizeZ: lim.maxComputeWorkgroupSizeZ,
            maxComputeWorkgroupsPerDimension: lim.maxComputeWorkgroupsPerDimension,
          };
          let device: GPUDevice;
          try {
            device = await adapter.requestDevice({ requiredFeatures, requiredLimits });
          } catch {
            // Fallback with default limits if any requested limit was rejected by a mock or older browser.
            try {
              device = await adapter.requestDevice({ requiredFeatures });
            } catch (err) {
              this.host.log(`vulkan requestDevice failed: ${err}`);
              return [VK_RESULT.ERROR_INITIALIZATION_FAILED, 0];
            }
          }
          if (this.closed) {
            device.destroy();
            return [VK_RESULT.ERROR_DEVICE_LOST, 0];
          }
          if (this.devices.has(devId)) {
            device.destroy();
            return [VK_RESULT.ERROR_INITIALIZATION_FAILED, 0];
          }
          const state: VkDeviceState = {
            id: devId,
            device,
            lost: false,
            featuresMask: enabledMask,
            limits: device.limits,
            memories: new Map(),
            shaders: new Map(),
            pipelines: new Map(),
            fences: new Map(),
            ephemeral: new Set(),
            pendingWork: new Set(),
            readbackPool: [],
            readbackPoolBytes: 0,
            readbackInFlight: new Set(),
            readbackInFlightBytes: 0,
            inflightReadbacks: new Set(),
            lostWaiters: new Set(),
            pendingIdleError: 0,
            poolTimer: null,
            rbPoolHits: 0,
            rbPoolMisses: 0,
            bgCache: new Map(),
            bgByMem: new Map(),
            bgByPipe: new Map(),
            bgCacheHits: 0,
            bgCacheMisses: 0,
            pcBuf: null,
            pcBufSize: 0,
            pcBufGen: 0,
            fillPipe: null,
            byteCopyPipe: null,
          };
          device.addEventListener?.('uncapturederror', (ev: Event) => {
            const err = (ev as Event & { error?: { message?: string } }).error;
            this.host.log(`vulkan WebGPU uncaptured error (dev ${devId}): ${err?.message ?? ev}`);
          });
          void device.lost?.then((info) => {
            state.lost = true;
            if (state.poolTimer !== null) {
              clearTimeout(state.poolTimer);
              state.poolTimer = null;
            }
            for (const rb of state.inflightReadbacks) {
              rb.aborted = true;
              rb.resolveDone();
            }
            state.inflightReadbacks.clear();
            for (const wake of [...state.lostWaiters]) wake();
            state.lostWaiters.clear();
            for (const e of state.readbackPool) {
              try {
                e.buf.destroy();
              } catch {
                // Ignore.
              }
            }
            state.readbackPool.length = 0;
            state.readbackPoolBytes = 0;
            if (!this.closed && info?.reason !== 'destroyed') {
              this.host.log(`vulkan WebGPU device ${devId} lost: ${info?.message ?? info?.reason}`);
            }
          });
          this.devices.set(devId, state);
          if (outCap >= VK_ADAPTER_INFO_BYTES) {
            const out = this.guestBytes(outPtr, VK_ADAPTER_INFO_BYTES);
            if (!out) return [VK_RESULT.ERROR_OUT_OF_HOST_MEMORY, 0];
            this.writeAdapterInfo(out, adapter, device.limits, enabledMask);
            return [VK_RESULT.SUCCESS, VK_ADAPTER_INFO_BYTES];
          }
          return [VK_RESULT.SUCCESS, 0];
          } finally {
            this.creatingDevices--;
          }
        });
      }

      case VK_OP.DESTROY_DEVICE: {
        need(1);
        const devId = w(0);
        this.destroyDevice(devId);
        r.answer([VK_RESULT.SUCCESS]);
        return false;
      }

      case VK_OP.ALLOC_MEMORY: {
        need(5);
        const devId = w(0);
        const memId = w(1);
        const size = u64(w(2), w(3));
        const memType = w(4);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        if (!memId || dev.memories.has(memId) || size <= 0) {
          r.answer([VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY]);
          return false;
        }
        const alignedSize = Math.ceil(size / 4) * 4;
        if (alignedSize > dev.limits.maxBufferSize) {
          r.answer([VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY]);
          return false;
        }
        try {
          const buf = dev.device.createBuffer({
            size: alignedSize,
            usage: BUFFER_STORAGE | BUFFER_UNIFORM | BUFFER_COPY_SRC | BUFFER_COPY_DST | BUFFER_INDIRECT,
          });
          dev.memories.set(memId, { buf, size, alignedSize, memType });
          r.answer([VK_RESULT.SUCCESS]);
        } catch (err) {
          this.host.log(`vulkan allocMemory(${size}) failed: ${err}`);
          r.answer([VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY]);
        }
        return false;
      }

      case VK_OP.FREE_MEMORY: {
        need(2);
        const dev = this.devices.get(w(0));
        const memId = w(1);
        const sync = c.words >= 3 && w(2) !== 0;
        if (dev) {
          this.invalidateBgByMem(dev, memId);
          for (const rb of dev.inflightReadbacks) {
            if (rb.dstMemId === memId) rb.aborted = true;
          }
          const m = dev.memories.get(memId);
          if (m) {
            m.buf.destroy();
            dev.memories.delete(memId);
          }
        }
        if (sync) r.answer([VK_RESULT.SUCCESS]);
        return false;
      }

      case VK_OP.BUFFER_UPLOAD: {
        need(6);
        const devId = w(0);
        const memId = w(1);
        const dstOff = u64(w(2), w(3));
        const srcPtr = w(4);
        const byteLen = w(5);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        const mem = dev.memories.get(memId);
        if (!mem || byteLen > VK_MAX_UPLOAD_OP_BYTES || dstOff + byteLen > mem.alignedSize) {
          r.answer([VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY]);
          return false;
        }
        if (byteLen === 0) {
          r.answer([VK_RESULT.SUCCESS]);
          return false;
        }
        const src = this.guestBytes(srcPtr, byteLen);
        if (!src) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY]);
          return false;
        }
        // Fast path: 4-byte aligned offset and length -> direct zero-copy writeBuffer in <= 64 MiB chunks.
        if (dstOff % 4 === 0 && byteLen % 4 === 0) {
          try {
            for (let done = 0; done < byteLen; ) {
              const chunk = Math.min(byteLen - done, VK_UPLOAD_CHUNK_BYTES);
              dev.device.queue.writeBuffer(mem.buf, dstOff + done, src as unknown as BufferSource, done, chunk);
              done += chunk;
            }
            r.answer([VK_RESULT.SUCCESS]);
          } catch (err) {
            this.host.log(`vulkan bufferUpload failed: ${err}`);
            r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          }
          return false;
        }
        // Unaligned path: read-modify-write boundary 4-byte words safely without clobbering adjacent bytes.
        const alignedOff = Math.floor(dstOff / 4) * 4;
        const alignedEnd = Math.ceil((dstOff + byteLen) / 4) * 4;
        if (alignedEnd - alignedOff > Math.min(dev.limits.maxBufferSize, VK_MAX_FUSED_READBACK_BYTES)) {
          r.answer([VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY]);
          return false;
        }
        const copy = new Uint8Array(byteLen);
        copy.set(src);
        return this.runAsync(r, () => this.uploadUnaligned(dev, mem, dstOff, copy));
      }

      case VK_OP.BUFFER_READBACK: {
        need(6);
        const devId = w(0);
        const memId = w(1);
        const srcOff = u64(w(2), w(3));
        const dstPtr = w(4);
        const byteLen = w(5);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        const mem = dev.memories.get(memId);
        if (!mem || srcOff + byteLen > mem.alignedSize) {
          r.answer([VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY]);
          return false;
        }
        if (byteLen === 0) {
          r.answer([VK_RESULT.SUCCESS]);
          return false;
        }
        if (!this.guestBytes(dstPtr, byteLen)) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY]);
          return false;
        }
        return this.runAsync(r, () => this.readbackBuffer(dev, mem, srcOff, dstPtr, byteLen));
      }

      case VK_OP.CREATE_SHADER_MODULE: {
        need(4);
        const devId = w(0);
        const modId = w(1);
        const spvPtr = w(2);
        const spvBytes = w(3);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        if (!modId || spvBytes < 20 || (spvBytes & 3) !== 0) {
          r.answer([VK_RESULT.ERROR_INVALID_SHADER_NV]);
          return false;
        }
        const src = this.guestBytes(spvPtr, spvBytes);
        if (!src) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY]);
          return false;
        }
        const spvCopy = new Uint8Array(spvBytes);
        spvCopy.set(src);
        if (this.naga) {
          const v = this.naga.validate(spvCopy, dev.featuresMask);
          if (!v.ok) {
            this.host.log(`vulkan shader module ${modId} rejected: ${v.error}`);
            r.answer([VK_RESULT.ERROR_INVALID_SHADER_NV]);
            return false;
          }
          dev.shaders.set(modId, spvCopy);
          r.answer([VK_RESULT.SUCCESS]);
          return false;
        }
        return this.runAsync(r, async () => {
          const naga = await this.ensureNaga();
          if (this.closed || !this.devices.has(devId)) return [VK_RESULT.ERROR_DEVICE_LOST];
          const v = naga.validate(spvCopy, dev.featuresMask);
          if (!v.ok) {
            this.host.log(`vulkan shader module ${modId} rejected: ${v.error}`);
            return [VK_RESULT.ERROR_INVALID_SHADER_NV];
          }
          dev.shaders.set(modId, spvCopy);
          return [VK_RESULT.SUCCESS];
        });
      }

      case VK_OP.DESTROY_SHADER_MODULE: {
        need(2);
        this.devices.get(w(0))?.shaders.delete(w(1));
        return false;
      }

      case VK_OP.CREATE_COMPUTE_PIPELINE: {
        need(6);
        const devId = w(0);
        const pipeId = w(1);
        const modId = w(2);
        const pcGroupHint = w(3);
        const payloadPtr = w(4);
        const payloadBytes = w(5);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        const spv = dev.shaders.get(modId);
        if (!pipeId || !spv) {
          r.answer([VK_RESULT.ERROR_INVALID_SHADER_NV]);
          return false;
        }
        if (payloadBytes < 16) {
          r.answer([VK_RESULT.ERROR_INITIALIZATION_FAILED]);
          return false;
        }
        const payloadView = this.guestBytes(payloadPtr, payloadBytes);
        if (!payloadView) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY]);
          return false;
        }
        const payloadCopy = new Uint8Array(payloadBytes);
        payloadCopy.set(payloadView);
        return this.runAsync(r, () => this.createComputePipeline(dev, pipeId, spv, pcGroupHint, payloadCopy));
      }

      case VK_OP.DESTROY_PIPELINE: {
        need(2);
        const dev = this.devices.get(w(0));
        const pipeId = w(1);
        if (dev) {
          this.invalidateBgByPipe(dev, pipeId);
          dev.pipelines.delete(pipeId);
        }
        return false;
      }

      case VK_OP.QUEUE_SUBMIT: {
        need(4);
        const devId = w(0);
        const fenceId = w(1);
        const streamPtr = w(2);
        const streamBytes = w(3);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        if (streamBytes > VK_MAX_SUBMIT_STREAM_BYTES) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY]);
          return false;
        }
        const streamView = this.guestBytes(streamPtr, streamBytes);
        if (!streamView) {
          r.answer([VK_RESULT.ERROR_OUT_OF_HOST_MEMORY]);
          return false;
        }
        // Snapshot the command stream out of SharedArrayBuffer before two-pass parsing (prevents guest TOCTOU).
        const streamCopy = new Uint8Array(streamBytes);
        streamCopy.set(streamView);
        const rc = this.executeSubmit(dev, fenceId, streamCopy, r);
        r.answer([rc]);
        return false;
      }

      case VK_OP.WAIT_FENCES: {
        need(5);
        const devId = w(0);
        const waitAll = w(1) !== 0;
        const timeoutNs = u64(w(2), w(3));
        const count = w(4);
        need(5 + count);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        if (count === 0) {
          r.answer([VK_RESULT.SUCCESS]);
          return false;
        }
        const fenceIds: number[] = [];
        for (let i = 0; i < count; i++) fenceIds.push(w(5 + i));
        const firstError = (): number => {
          for (const id of fenceIds) {
            const f = dev.fences.get(id);
            if (f && f.error !== 0) return f.error;
          }
          return 0;
        };
        const readyReply = (): number[] => {
          const reply = [VK_RESULT.SUCCESS, 0, 0, 0, 0, 0, 0, 0];
          const lim = Math.min(fenceIds.length, 224);
          for (let i = 0; i < lim; i++) {
            const f = dev.fences.get(fenceIds[i]);
            if (!f || (f.signaled && f.error === 0)) {
              reply[1 + (i >>> 5)] |= 1 << (i & 31);
            }
          }
          return reply;
        };
        const checkReady = (): boolean => {
          if (waitAll) {
            return fenceIds.every((id) => {
              const f = dev.fences.get(id);
              return !f || (f.signaled && f.error === 0);
            });
          }
          return fenceIds.some((id) => {
            const f = dev.fences.get(id);
            return !f || (f.signaled && f.error === 0);
          });
        };
        const initErr = firstError();
        if (initErr !== 0) {
          r.answer([initErr]);
          return false;
        }
        if (checkReady()) {
          r.answer(readyReply());
          return false;
        }
        if (timeoutNs === 0) {
          r.answer([VK_RESULT.TIMEOUT]);
          return false;
        }
        const pending: Promise<void>[] = [];
        for (const id of fenceIds) {
          const f = dev.fences.get(id);
          if (f && !f.signaled && f.error === 0 && f.promise) pending.push(f.promise);
        }
        if (pending.length === 0) {
          r.answer(readyReply());
          return false;
        }
        const work = waitAll ? Promise.all(pending).then(() => VK_RESULT.SUCCESS) : Promise.race(pending).then(() => VK_RESULT.SUCCESS);
        const finalizeWait = (res: number): number[] => {
          if (dev.lost) return [VK_RESULT.ERROR_DEVICE_LOST];
          if (res !== VK_RESULT.SUCCESS) return [res];
          const err = firstError();
          if (err !== 0) return [err];
          return readyReply();
        };
        // UINT64_MAX (or > 10^15 ns ~ 11 days) treated as infinite wait.
        if (timeoutNs >= 1e15) {
          return this.runAsync(r, async () => finalizeWait(await this.raceLost(dev, work, VK_RESULT.ERROR_DEVICE_LOST)));
        }
        const ms = Math.max(1, Math.ceil(timeoutNs / 1e6));
        return this.runAsync(r, async () =>
          finalizeWait(await this.raceLost(dev, work, VK_RESULT.ERROR_DEVICE_LOST, ms, VK_RESULT.TIMEOUT)),
        );
      }

      case VK_OP.GET_FENCE_STATUS: {
        need(2);
        const dev = this.devices.get(w(0));
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        const f = dev.fences.get(w(1));
        if (f && f.error !== 0) {
          r.answer([f.error]);
          return false;
        }
        r.answer([!f || f.signaled ? VK_RESULT.SUCCESS : VK_RESULT.NOT_READY]);
        return false;
      }

      case VK_OP.RESET_FENCES: {
        need(2);
        const dev = this.devices.get(w(0));
        const count = w(1);
        need(2 + count);
        if (dev) {
          for (let i = 0; i < count; i++) {
            const id = w(2 + i);
            dev.fences.set(id, { signaled: false, error: 0, promise: null });
          }
        }
        return false;
      }

      case VK_OP.DESTROY_FENCE: {
        need(2);
        this.devices.get(w(0))?.fences.delete(w(1));
        return false;
      }

      case VK_OP.QUEUE_WAIT_IDLE:
      case VK_OP.DEVICE_WAIT_IDLE: {
        need(1);
        const devId = w(0);
        const dev = this.devices.get(devId);
        if (!dev || dev.lost) {
          r.answer([VK_RESULT.ERROR_DEVICE_LOST]);
          return false;
        }
        return this.runAsync(r, async () => {
          const waitIdle = async (): Promise<number> => {
            if (dev.pendingWork.size > 0) await Promise.all([...dev.pendingWork]);
            let idleErr = 0;
            await dev.device.queue.onSubmittedWorkDone().catch((err) => {
              if (!this.closed && !dev.lost) {
                this.host.log(`vulkan queueWaitIdle failed: ${err}`);
                idleErr = VK_RESULT.ERROR_DEVICE_LOST;
              }
            });
            if (dev.pendingWork.size > 0) await Promise.all([...dev.pendingWork]);
            return idleErr;
          };
          const idleErr = await this.raceLost(dev, waitIdle(), VK_RESULT.ERROR_DEVICE_LOST);
          if (dev.lost) return [VK_RESULT.ERROR_DEVICE_LOST];
          if (dev.pendingIdleError !== 0) {
            const err = dev.pendingIdleError;
            dev.pendingIdleError = 0;
            return [err];
          }
          return [idleErr !== 0 ? idleErr : VK_RESULT.SUCCESS];
        });
      }

      default:
        throw new RingError(`unknown vulkan op 0x${c.op.toString(16)}`);
    }
  }

  private raceLost<T>(dev: VkDeviceState, work: Promise<T>, onLost: T, timeoutMs?: number, onTimeout?: T): Promise<T> {
    if (dev.lost || this.closed) return Promise.resolve(onLost);
    return new Promise<T>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (val: T): void => {
        if (settled) return;
        settled = true;
        dev.lostWaiters.delete(wakeLost);
        if (timer !== undefined) clearTimeout(timer);
        resolve(val);
      };
      const wakeLost = (): void => done(onLost);
      dev.lostWaiters.add(wakeLost);
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => done(onTimeout as T), timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }
      work.then(done, () => done(onLost));
    });
  }

  private destroyDevice(devId: number): void {
    const dev = this.devices.get(devId);
    if (!dev) return;
    dev.lost = true;
    if (dev.poolTimer !== null) {
      clearTimeout(dev.poolTimer);
      dev.poolTimer = null;
    }
    for (const rb of dev.inflightReadbacks) {
      rb.aborted = true;
      rb.resolveDone();
    }
    dev.inflightReadbacks.clear();
    for (const wake of [...dev.lostWaiters]) wake();
    dev.lostWaiters.clear();
    dev.pendingIdleError = 0;
    for (const m of dev.memories.values()) {
      try {
        m.buf.destroy();
      } catch {
        // Ignore already-destroyed buffers during shutdown.
      }
    }
    for (const b of dev.ephemeral) {
      try {
        b.destroy();
      } catch {
        // Ignore.
      }
    }
    for (const e of dev.readbackPool) {
      try {
        e.buf.destroy();
      } catch {
        // Ignore.
      }
    }
    for (const e of dev.readbackInFlight) {
      try {
        e.buf.destroy();
      } catch {
        // Ignore.
      }
    }
    if (dev.pcBuf) {
      try {
        dev.pcBuf.destroy();
      } catch {
        // Ignore.
      }
      dev.pcBuf = null;
      dev.pcBufSize = 0;
    }
    dev.memories.clear();
    dev.ephemeral.clear();
    dev.readbackPool.length = 0;
    dev.readbackPoolBytes = 0;
    dev.readbackInFlight.clear();
    dev.readbackInFlightBytes = 0;
    dev.bgCache.clear();
    dev.bgByMem.clear();
    dev.bgByPipe.clear();
    dev.pendingWork.clear();
    dev.shaders.clear();
    dev.pipelines.clear();
    dev.fences.clear();
    try {
      dev.device.destroy();
    } catch {
      // Ignore.
    }
    this.devices.delete(devId);
  }

  private acquireReadbackBuf(dev: VkDeviceState, neededBytes: number): PooledReadbackBuf {
    const maxSingle = Math.min(dev.limits.maxBufferSize, VK_MAX_FUSED_READBACK_BYTES);
    const pooled = neededBytes <= maxSingle;
    let allocSize = neededBytes;
    if (pooled) {
      let pow2 = READBACK_POOL_MIN_BYTES;
      while (pow2 < neededBytes && pow2 < maxSingle) pow2 *= 2;
      allocSize = Math.min(Math.max(pow2, neededBytes), maxSingle);
    }
    // Cap pooled reuse at allocSize so dev.readbackInFlightBytes never exceeds the pre-scan / ICD allocEst budget.
    let bestIdx = -1;
    let bestSize = Infinity;
    for (let i = 0; i < dev.readbackPool.length; i++) {
      const e = dev.readbackPool[i];
      if (e.size >= neededBytes && e.size <= allocSize && e.size < bestSize) {
        bestIdx = i;
        bestSize = e.size;
      }
    }
    if (bestIdx >= 0) {
      const [entry] = dev.readbackPool.splice(bestIdx, 1);
      dev.readbackPoolBytes -= entry.size;
      dev.readbackInFlight.add(entry);
      dev.readbackInFlightBytes += entry.size;
      dev.rbPoolHits++;
      return entry;
    }
    const buf = dev.device.createBuffer({ size: allocSize, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
    const entry: PooledReadbackBuf = { buf, size: allocSize, pooled, lastUsedMs: performance.now() };
    dev.readbackInFlight.add(entry);
    dev.readbackInFlightBytes += entry.size;
    dev.rbPoolMisses++;
    return entry;
  }

  private releaseReadbackBuf(dev: VkDeviceState, entry: PooledReadbackBuf, forceDestroy: boolean): void {
    if (!dev.readbackInFlight.delete(entry)) return;
    dev.readbackInFlightBytes = Math.max(0, dev.readbackInFlightBytes - entry.size);
    if (forceDestroy || this.closed || dev.lost || !entry.pooled) {
      try {
        entry.buf.destroy();
      } catch {
        // Ignore.
      }
      return;
    }
    entry.lastUsedMs = performance.now();
    dev.readbackPool.push(entry);
    dev.readbackPoolBytes += entry.size;
    while (dev.readbackPool.length > READBACK_POOL_MAX_COUNT || dev.readbackPoolBytes > READBACK_POOL_MAX_TOTAL_BYTES) {
      const old = dev.readbackPool.shift()!;
      dev.readbackPoolBytes -= old.size;
      try {
        old.buf.destroy();
      } catch {
        // Ignore.
      }
    }
    this.schedulePoolEvict(dev);
  }

  private schedulePoolEvict(dev: VkDeviceState, delayMs?: number): void {
    if (dev.poolTimer !== null || this.closed || dev.lost || dev.readbackPool.length === 0) return;
    const ttl = this.host.readbackPoolIdleMs ?? READBACK_POOL_IDLE_MS;
    const wait = Math.max(1, delayMs ?? ttl);
    const t = setTimeout(() => this.evictIdlePool(dev), wait);
    (t as { unref?: () => void }).unref?.();
    dev.poolTimer = t;
  }

  private evictIdlePool(dev: VkDeviceState): void {
    dev.poolTimer = null;
    if (this.closed || dev.lost || dev.readbackPool.length === 0) return;
    const now = performance.now();
    const ttl = this.host.readbackPoolIdleMs ?? READBACK_POOL_IDLE_MS;
    let oldestRemaining = Infinity;
    let keep = 0;
    let totalBytes = 0;
    for (let i = 0; i < dev.readbackPool.length; i++) {
      const e = dev.readbackPool[i];
      const age = now - e.lastUsedMs;
      if (age >= ttl) {
        try {
          e.buf.destroy();
        } catch {
          // Ignore.
        }
      } else {
        dev.readbackPool[keep++] = e;
        totalBytes += e.size;
        const rem = ttl - age;
        if (rem < oldestRemaining) oldestRemaining = rem;
      }
    }
    dev.readbackPool.length = keep;
    dev.readbackPoolBytes = totalBytes;
    if (keep > 0 && Number.isFinite(oldestRemaining)) {
      this.schedulePoolEvict(dev, oldestRemaining);
    }
  }

  private removeBgKey(dev: VkDeviceState, key: string): void {
    const entry = dev.bgCache.get(key);
    if (!entry) return;
    dev.bgCache.delete(key);
    const pipeSet = dev.bgByPipe.get(entry.pipeId);
    if (pipeSet) {
      pipeSet.delete(key);
      if (pipeSet.size === 0) dev.bgByPipe.delete(entry.pipeId);
    }
    for (const mid of entry.memIds) {
      const memSet = dev.bgByMem.get(mid);
      if (memSet) {
        memSet.delete(key);
        if (memSet.size === 0) dev.bgByMem.delete(mid);
      }
    }
  }

  private invalidateBgByMem(dev: VkDeviceState, memId: number): void {
    const keys = dev.bgByMem.get(memId);
    if (!keys) return;
    for (const key of [...keys]) this.removeBgKey(dev, key);
  }

  private invalidateBgByPipe(dev: VkDeviceState, pipeId: number): void {
    const keys = dev.bgByPipe.get(pipeId);
    if (!keys) return;
    for (const key of [...keys]) this.removeBgKey(dev, key);
  }

  private getOrCreateBindGroup(
    dev: VkDeviceState,
    pipeId: number,
    key: string,
    memIds: number[],
    bgl: GPUBindGroupLayout,
    entries: GPUBindGroupEntry[],
  ): GPUBindGroup {
    const max = this.host.bgCacheMax ?? BG_CACHE_MAX;
    if (max > 0) {
      const hit = dev.bgCache.get(key);
      if (hit) {
        dev.bgCache.delete(key);
        dev.bgCache.set(key, hit);
        dev.bgCacheHits++;
        return hit.bg;
      }
    }
    const bg = dev.device.createBindGroup({ layout: bgl, entries });
    dev.bgCacheMisses++;
    if (max > 0) {
      while (dev.bgCache.size >= max) {
        const oldest = dev.bgCache.keys().next().value;
        if (oldest === undefined) break;
        this.removeBgKey(dev, oldest);
      }
      dev.bgCache.set(key, { bg, pipeId, memIds });
      let pipeSet = dev.bgByPipe.get(pipeId);
      if (!pipeSet) {
        pipeSet = new Set();
        dev.bgByPipe.set(pipeId, pipeSet);
      }
      pipeSet.add(key);
      for (const mid of memIds) {
        let memSet = dev.bgByMem.get(mid);
        if (!memSet) {
          memSet = new Set();
          dev.bgByMem.set(mid, memSet);
        }
        memSet.add(key);
      }
    }
    return bg;
  }

  private ensurePcBuffer(dev: VkDeviceState, neededBytes: number): GPUBuffer | null {
    const maxSize = dev.limits.maxBufferSize;
    const rawReq = Math.ceil(neededBytes / PC_SLOT_STRIDE) * PC_SLOT_STRIDE;
    if (rawReq > maxSize) return null;
    const req = Math.min(maxSize, Math.max(PC_BUF_INIT_BYTES, rawReq));
    if (dev.pcBuf && dev.pcBufSize >= req) return dev.pcBuf;
    let nextSize = Math.min(maxSize, Math.max(PC_BUF_INIT_BYTES, dev.pcBufSize || PC_BUF_INIT_BYTES));
    while (nextSize < req && nextSize < maxSize) nextSize *= 2;
    if (nextSize > maxSize) nextSize = maxSize;
    if (nextSize < req) return null;
    const nextBuf = dev.device.createBuffer({
      size: nextSize,
      usage: BUFFER_UNIFORM | BUFFER_COPY_DST,
    });
    const oldBuf = dev.pcBuf;
    dev.pcBuf = nextBuf;
    dev.pcBufSize = nextSize;
    dev.pcBufGen++;
    if (oldBuf) {
      if (dev.pendingWork.size === 0) {
        try {
          oldBuf.destroy();
        } catch {
          // Ignore.
        }
      } else {
        this.trackEphemeral(dev, oldBuf);
        void Promise.all([...dev.pendingWork]).finally(() => {
          this.releaseEphemeral(dev, [oldBuf]);
        });
      }
    }
    return nextBuf;
  }

  private trackEphemeral(dev: VkDeviceState, buf: GPUBuffer): void {
    dev.ephemeral.add(buf);
  }

  private releaseEphemeral(dev: VkDeviceState, bufs: GPUBuffer[]): void {
    for (const b of bufs) {
      dev.ephemeral.delete(b);
      try {
        b.destroy();
      } catch {
        // Ignore.
      }
    }
  }

  private async mapRead(dev: VkDeviceState, buf: GPUBuffer, size: number): Promise<boolean> {
    let mapErr: unknown;
    const ok = await this.raceLost(
      dev,
      buf.mapAsync(MAP_READ, 0, size).then(
        () => true,
        (err) => {
          mapErr = err;
          return false;
        },
      ),
      false,
    );
    if (!ok && mapErr !== undefined) throw mapErr;
    return ok;
  }

  private async uploadUnaligned(dev: VkDeviceState, mem: VkMemoryState, dstOff: number, data: Uint8Array): Promise<number[]> {
    const alignedOff = Math.floor(dstOff / 4) * 4;
    const alignedEnd = Math.ceil((dstOff + data.length) / 4) * 4;
    const windowLen = alignedEnd - alignedOff;
    const staging = dev.device.createBuffer({ size: windowLen, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
    this.trackEphemeral(dev, staging);
    try {
      const enc = dev.device.createCommandEncoder();
      enc.copyBufferToBuffer(mem.buf, alignedOff, staging, 0, windowLen);
      dev.device.queue.submit([enc.finish()]);
      if (!(await this.mapRead(dev, staging, windowLen)) || this.closed || dev.lost) {
        return [VK_RESULT.ERROR_DEVICE_LOST];
      }
      const merged = new Uint8Array(windowLen);
      merged.set(new Uint8Array(staging.getMappedRange(0, windowLen)));
      staging.unmap();
      merged.set(data, dstOff - alignedOff);
      for (let done = 0; done < windowLen; ) {
        const chunk = Math.min(windowLen - done, VK_TRANSFER_CHUNK_BYTES);
        dev.device.queue.writeBuffer(mem.buf, alignedOff + done, merged, done, chunk);
        done += chunk;
      }
      return [VK_RESULT.SUCCESS];
    } catch (err) {
      this.host.log(`vulkan uploadUnaligned failed: ${err}`);
      return [VK_RESULT.ERROR_DEVICE_LOST];
    } finally {
      this.releaseEphemeral(dev, [staging]);
    }
  }

  private async readbackBuffer(
    dev: VkDeviceState,
    mem: VkMemoryState,
    srcOff: number,
    dstPtr: number,
    byteLen: number,
  ): Promise<number[]> {
    const maxChunk = Math.floor(Math.min(dev.limits.maxBufferSize, VK_MAX_FUSED_READBACK_BYTES) / 4) * 4;
    if (maxChunk < 4) return [VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY];
    let copied = 0;
    while (copied < byteLen) {
      if (this.closed || dev.lost) return [VK_RESULT.ERROR_DEVICE_LOST];
      const curSrc = srcOff + copied;
      const alignedOff = Math.floor(curSrc / 4) * 4;
      const headPad = curSrc - alignedOff;
      const chunk = Math.min(byteLen - copied, maxChunk - headPad);
      const alignedLen = Math.ceil((headPad + chunk) / 4) * 4;
      const entry = this.acquireReadbackBuf(dev, alignedLen);
      let unmapOk = false;
      try {
        const enc = dev.device.createCommandEncoder();
        enc.copyBufferToBuffer(mem.buf, alignedOff, entry.buf, 0, alignedLen);
        dev.device.queue.submit([enc.finish()]);
        if (!(await this.mapRead(dev, entry.buf, alignedLen))) {
          return [VK_RESULT.ERROR_DEVICE_LOST];
        }
        if (this.closed || dev.lost) {
          try {
            entry.buf.unmap();
          } catch {
            // Ignore.
          }
          return [VK_RESULT.ERROR_DEVICE_LOST];
        }
        const mapped = new Uint8Array(entry.buf.getMappedRange(0, alignedLen));
        const dst = this.guestBytes(dstPtr + copied, chunk);
        if (!dst) {
          entry.buf.unmap();
          unmapOk = true;
          return [VK_RESULT.ERROR_OUT_OF_HOST_MEMORY];
        }
        dst.set(mapped.subarray(headPad, headPad + chunk));
        entry.buf.unmap();
        unmapOk = true;
      } catch (err) {
        this.host.log(`vulkan bufferReadback failed: ${err}`);
        return [VK_RESULT.ERROR_DEVICE_LOST];
      } finally {
        this.releaseReadbackBuf(dev, entry, !unmapOk);
      }
      copied += chunk;
    }
    return [VK_RESULT.SUCCESS];
  }

  private async createComputePipeline(
    dev: VkDeviceState,
    pipeId: number,
    spv: Uint8Array,
    pcGroupHint: number,
    payload: Uint8Array,
  ): Promise<number[]> {
    const dv = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const entryLen = dv.getUint32(0, true);
    const specBytes = dv.getUint32(4, true);
    const entryPadded = (entryLen + 3) & ~3;
    if (16 + entryPadded + specBytes > payload.byteLength) {
      return [VK_RESULT.ERROR_INITIALIZATION_FAILED];
    }
    const entryName = entryLen > 0 ? td.decode(payload.subarray(16, 16 + entryLen)) : 'main';
    const specSlice = payload.subarray(16 + entryPadded, 16 + entryPadded + specBytes);

    const naga = await this.ensureNaga();
    if (this.closed || dev.lost) return [VK_RESULT.ERROR_DEVICE_LOST];

    const tr = naga.toWgsl(
      spv,
      entryName,
      specSlice,
      dev.featuresMask,
      pcGroupHint,
      dev.limits.maxComputeWorkgroupSizeX,
      dev.limits.maxComputeInvocationsPerWorkgroup,
      dev.limits.maxBindGroups,
    );
    if (!tr.ok) {
      this.host.log(`vulkan pipeline ${pipeId} SPIR-V -> WGSL failed: ${tr.error}`);
      return [VK_RESULT.ERROR_INVALID_SHADER_NV];
    }

    const mod = dev.device.createShaderModule({ code: tr.wgsl });

    // Build explicit GPUBindGroupLayouts matching Naga reflection metadata.
    const bindingsByGroup = new Map<number, ShaderBindingMeta[]>();
    let maxGroup = -1;
    for (const b of tr.meta.bindings) {
      if (b.group > maxGroup) maxGroup = b.group;
      let list = bindingsByGroup.get(b.group);
      if (!list) {
        list = [];
        bindingsByGroup.set(b.group, list);
      }
      list.push(b);
    }

    const groupLayouts = new Map<number, GPUBindGroupLayout>();
    let pcLayout: GPUBindGroupLayout | null = null;
    const layoutArray: GPUBindGroupLayout[] = [];
    for (let g = 0; g <= maxGroup; g++) {
      if (tr.meta.pcGroup === g) {
        const bgl = dev.device.createBindGroupLayout({
          entries: [
            {
              binding: 0,
              visibility: SHADER_STAGE_COMPUTE,
              buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: tr.meta.pcSize },
            },
          ],
        });
        pcLayout = bgl;
        groupLayouts.set(g, bgl);
        layoutArray.push(bgl);
        continue;
      }
      const list = bindingsByGroup.get(g) ?? [];
      const bgl = dev.device.createBindGroupLayout({
        entries: list.map((b) => ({
          binding: b.binding,
          visibility: SHADER_STAGE_COMPUTE,
          buffer: {
            type:
              b.kind === 'uniform'
                ? 'uniform'
                : b.kind === 'read-only-storage'
                  ? 'read-only-storage'
                  : 'storage',
          },
        })),
      });
      groupLayouts.set(g, bgl);
      layoutArray.push(bgl);
    }

    const pipeLayout = dev.device.createPipelineLayout({ bindGroupLayouts: layoutArray });
    let pipeline: GPUComputePipeline;
    try {
      pipeline = await dev.device.createComputePipelineAsync({
        layout: pipeLayout,
        compute: { module: mod, entryPoint: entryName },
      });
    } catch (err) {
      let detail = String(err);
      if (typeof mod.getCompilationInfo === 'function') {
        try {
          const info = await mod.getCompilationInfo();
          const errs = info.messages.filter((m) => m.type === 'error');
          if (errs.length > 0) {
            detail = errs.map((e) => `${e.lineNum}:${e.linePos} ${e.message}`).join('; ');
          }
        } catch {
          // Ignore secondary diagnostics failure.
        }
      }
      this.host.log(`vulkan pipeline ${pipeId} createComputePipelineAsync failed: ${detail}`);
      return [VK_RESULT.ERROR_INVALID_SHADER_NV];
    }
    if (this.closed || dev.lost) return [VK_RESULT.ERROR_DEVICE_LOST];
    if (dev.pipelines.has(pipeId)) this.invalidateBgByPipe(dev, pipeId);
    dev.pipelines.set(pipeId, {
      id: pipeId,
      pipeline,
      meta: tr.meta,
      groupLayouts,
      bindingsByGroup,
      emptyGroups: new Map(),
      pcLayout,
      pcBg: null,
      pcBgGen: -1,
    });
    return [VK_RESULT.SUCCESS];
  }

  private getFillPipeline(dev: VkDeviceState): { pipeline: GPUComputePipeline; bgl: GPUBindGroupLayout } {
    if (dev.fillPipe) return dev.fillPipe;
    const bgl = dev.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const mod = dev.device.createShaderModule({ code: FILL_WGSL });
    const pipeline = dev.device.createComputePipeline({
      layout: dev.device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      compute: { module: mod, entryPoint: 'main' },
    });
    dev.fillPipe = { pipeline, bgl };
    return dev.fillPipe;
  }

  private getByteCopyPipeline(dev: VkDeviceState): { pipeline: GPUComputePipeline; bgl: GPUBindGroupLayout } {
    if (dev.byteCopyPipe) return dev.byteCopyPipe;
    const bgl = dev.device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: SHADER_STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const mod = dev.device.createShaderModule({ code: BYTE_COPY_WGSL });
    const pipeline = dev.device.createComputePipeline({
      layout: dev.device.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      compute: { module: mod, entryPoint: 'main' },
    });
    dev.byteCopyPipe = { pipeline, bgl };
    return dev.byteCopyPipe;
  }

  /** Decodes and executes a VK_OP.QUEUE_SUBMIT command stream synchronously onto device.queue. */
  private executeSubmit(dev: VkDeviceState, fenceId: number, streamBytes: Uint8Array, submitRing: RingReader): number {
    if ((streamBytes.byteLength & 3) !== 0) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
    const totalWords = streamBytes.byteLength >>> 2;
    const dv = new DataView(streamBytes.buffer, streamBytes.byteOffset, streamBytes.byteLength);
    const word = (i: number): number => dv.getUint32(i << 2, true);

    // Pre-scan stream to validate framing and collect push-constant slots + inline update data so all
    // queue.writeBuffer calls happen BEFORE the command encoder executes (preserving exact Vulkan command order).
    const pcShadow = new Uint8Array(PC_SLOT_STRIDE);
    const pcSnapshots: Uint8Array[] = [];
    const dispatchPcSlot = new Map<number, number>(); // command word offset -> pc slot index
    const updateChunks: Uint8Array[] = [];
    const updateOffsets = new Map<number, { offset: number; size: number }>();
    const pendingDirectUploads: { dstBuf: GPUBuffer; dstOff: number; srcPtr: number; byteLen: number }[] = [];
    let totalUpdateBytes = 0;
    let submitReadbackBytes = 0;
    let submitReadbackAllocBytes = 0;
    let submitReadbackCount = 0;
    let directUploadBytes = 0;
    let directUploadCount = 0;
    let curPipeForScan: VkPipelineState | null = null;
    let pcDirty = true;
    let lastPcSlot = -1;
    let seenGpuAction = false;
    const maxSingleRb = Math.floor(Math.min(dev.limits.maxBufferSize, VK_MAX_FUSED_READBACK_BYTES) / 4) * 4;
    const maxUpdateBytes = Math.min(VK_MAX_UPDATE_BYTES_PER_SUBMIT, dev.limits.maxBufferSize);

    for (let pos = 0; pos < totalWords; ) {
      if (pos + 2 > totalWords) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
      const op = word(pos);
      const wc = word(pos + 1);
      if (wc < 2 || pos + wc > totalWords) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
      switch (op) {
        case VK_CMD.BIND_PIPELINE:
          if (wc < 3) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          curPipeForScan = dev.pipelines.get(word(pos + 2)) ?? null;
          break;
        case VK_CMD.PUSH_CONSTANTS: {
          if (wc < 4) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          const off = word(pos + 2);
          const sz = word(pos + 3);
          const dataWords = Math.ceil(sz / 4);
          if (wc < 4 + dataWords || off + sz > PC_SLOT_STRIDE) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          pcShadow.set(streamBytes.subarray((pos + 4) << 2, ((pos + 4) << 2) + sz), off);
          pcDirty = true;
          break;
        }
        case VK_CMD.DISPATCH:
        case VK_CMD.DISPATCH_INDIRECT:
          seenGpuAction = true;
          if (curPipeForScan && curPipeForScan.meta.pcGroup !== null) {
            if (pcDirty || lastPcSlot < 0) {
              if (
                pcSnapshots.length >= VK_MAX_PC_SLOTS_PER_SUBMIT ||
                (pcSnapshots.length + 1) * PC_SLOT_STRIDE > dev.limits.maxBufferSize
              ) {
                return VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY;
              }
              const snap = new Uint8Array(PC_SLOT_STRIDE);
              snap.set(pcShadow);
              lastPcSlot = pcSnapshots.length;
              pcSnapshots.push(snap);
              pcDirty = false;
            }
            dispatchPcSlot.set(pos, lastPcSlot);
          }
          break;
        case VK_CMD.COPY_BUFFER:
        case VK_CMD.FILL_BUFFER:
          seenGpuAction = true;
          break;
        case VK_CMD.UPDATE_BUFFER: {
          seenGpuAction = true;
          if (wc < 6) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          const sz = word(pos + 5);
          const dataWords = Math.ceil(sz / 4);
          if (wc < 6 + dataWords || (sz & 3) !== 0) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          if (totalUpdateBytes + sz > maxUpdateBytes) return VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY;
          const copy = new Uint8Array(sz);
          copy.set(streamBytes.subarray((pos + 6) << 2, ((pos + 6) << 2) + sz));
          updateOffsets.set(pos, { offset: totalUpdateBytes, size: sz });
          updateChunks.push(copy);
          totalUpdateBytes += sz;
          break;
        }
        case VK_CMD.READBACK: {
          seenGpuAction = true;
          if (wc < 9) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          const srcMem = dev.memories.get(word(pos + 2));
          const dstMem = dev.memories.get(word(pos + 3));
          const srcOff = u64(word(pos + 4), word(pos + 5));
          const dstPtr = word(pos + 6);
          const byteLen = word(pos + 7);
          if (!srcMem || !dstMem || srcOff + byteLen > srcMem.alignedSize) {
            return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          }
          if (byteLen > 0) {
            if (!this.guestBytes(dstPtr, byteLen)) {
              return VK_RESULT.ERROR_OUT_OF_HOST_MEMORY;
            }
            const alignedOff = Math.floor(srcOff / 4) * 4;
            const headPad = srcOff - alignedOff;
            const alignedLen = Math.ceil((headPad + byteLen) / 4) * 4;
            let allocEst = READBACK_POOL_MIN_BYTES;
            while (allocEst < alignedLen && allocEst < maxSingleRb) allocEst *= 2;
            allocEst = Math.min(Math.max(allocEst, alignedLen), maxSingleRb);
            if (
              maxSingleRb < 4 ||
              alignedLen > maxSingleRb ||
              submitReadbackCount + 1 > VK_MAX_FUSED_READBACK_COUNT ||
              submitReadbackBytes + alignedLen > maxSingleRb ||
              dev.readbackInFlight.size + submitReadbackCount + 1 > VK_MAX_INFLIGHT_READBACK_COUNT ||
              dev.readbackInFlightBytes + submitReadbackAllocBytes + allocEst > VK_MAX_INFLIGHT_READBACK_BYTES
            ) {
              return VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY;
            }
            submitReadbackCount++;
            submitReadbackBytes += alignedLen;
            submitReadbackAllocBytes += allocEst;
          }
          break;
        }
        case VK_CMD.DIRECT_UPLOAD: {
          if (seenGpuAction || wc < 8) return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          const dstMem = dev.memories.get(word(pos + 2));
          const dstOff = u64(word(pos + 3), word(pos + 4));
          const srcPtr = word(pos + 5);
          const byteLen = word(pos + 6);
          if (!dstMem || (dstOff % 4) !== 0 || (byteLen & 3) !== 0 || dstOff + byteLen > dstMem.alignedSize) {
            return VK_RESULT.ERROR_INITIALIZATION_FAILED;
          }
          if (byteLen > 0) {
            if (!this.guestBytes(srcPtr, byteLen)) {
              return VK_RESULT.ERROR_OUT_OF_HOST_MEMORY;
            }
            if (
              directUploadCount + 1 > VK_MAX_DIRECT_UPLOAD_COUNT ||
              directUploadBytes + byteLen > VK_MAX_DIRECT_UPLOAD_BYTES
            ) {
              return VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY;
            }
            directUploadCount++;
            directUploadBytes += byteLen;
            pendingDirectUploads.push({ dstBuf: dstMem.buf, dstOff, srcPtr, byteLen });
          }
          break;
        }
        default:
          break;
      }
      pos += wc;
    }

    const tempBufs: GPUBuffer[] = [];
    const fusedReadbacks: {
      entry: PooledReadbackBuf;
      guard: InflightReadback;
      deps: Promise<void>[];
      dstMemId: number;
      dstMem: VkMemoryState;
      dstGuestPtr: number;
      byteLen: number;
      headPad: number;
      alignedLen: number;
    }[] = [];
    let submitted = false;
    const cleanupFailed = (): void => {
      this.releaseEphemeral(dev, tempBufs);
      for (const rb of fusedReadbacks) {
        rb.guard.aborted = true;
        rb.guard.resolveDone();
        dev.inflightReadbacks.delete(rb.guard);
        this.releaseReadbackBuf(dev, rb.entry, submitted);
      }
      fusedReadbacks.length = 0;
    };
    const allocTemp = (size: number, usage: number): GPUBuffer => {
      const b = dev.device.createBuffer({ size: Math.max(4, Math.ceil(size / 4) * 4), usage });
      this.trackEphemeral(dev, b);
      tempBufs.push(b);
      return b;
    };

    try {
      // Ensure persistent push-constant buffer and inline update staging buffer exist (writes deferred until pass 2 succeeds).
      let pcBuf: GPUBuffer | null = null;
      if (pcSnapshots.length > 0) {
        pcBuf = this.ensurePcBuffer(dev, pcSnapshots.length * PC_SLOT_STRIDE);
        if (!pcBuf) {
          cleanupFailed();
          return VK_RESULT.ERROR_OUT_OF_DEVICE_MEMORY;
        }
      }
      let updateBuf: GPUBuffer | null = null;
      if (totalUpdateBytes > 0) {
        updateBuf = allocTemp(totalUpdateBytes, BUFFER_COPY_SRC | BUFFER_COPY_DST);
      }

      let encoder: GPUCommandEncoder | null = null;
      const ensureEncoder = (): GPUCommandEncoder => {
        if (!encoder) encoder = dev.device.createCommandEncoder();
        return encoder;
      };
      let pass: GPUComputePassEncoder | null = null;
      const endPass = (): void => {
        if (pass) {
          pass.end();
          pass = null;
        }
      };
      const ensurePass = (): GPUComputePassEncoder => {
        if (!pass) pass = ensureEncoder().beginComputePass();
        return pass;
      };

      let boundPipe: VkPipelineState | null = null;
      const boundSets = new Map<number, Map<number, BoundDescriptorEntry>>();
      const bindPcGroup = (cp: GPUComputePassEncoder, pipe: VkPipelineState, cmdPos: number): void => {
        if (pipe.meta.pcGroup === null || !pipe.pcLayout || !pcBuf) return;
        let pcBg = pipe.pcBg;
        if (!pcBg || pipe.pcBgGen !== dev.pcBufGen) {
          pcBg = dev.device.createBindGroup({
            layout: pipe.pcLayout,
            entries: [{ binding: 0, resource: { buffer: pcBuf, offset: 0, size: pipe.meta.pcSize } }],
          });
          pipe.pcBg = pcBg;
          pipe.pcBgGen = dev.pcBufGen;
        }
        const slot = dispatchPcSlot.get(cmdPos) ?? 0;
        cp.setBindGroup(pipe.meta.pcGroup, pcBg, [slot * PC_SLOT_STRIDE]);
      };

      const prepareDispatch = (
        indirectBuf?: { buf: GPUBuffer; offset: number },
      ): { ok: true; indirect?: { buf: GPUBuffer; offset: number }; pcSlot: number | null; groups: Map<number, GPUBindGroup> } | { ok: false; rc: number } => {
        if (!boundPipe) {
          this.host.log('vulkan submit: dispatch without bound pipeline');
          return { ok: false, rc: VK_RESULT.ERROR_INITIALIZATION_FAILED };
        }
        // Identify all GPUBuffers bound as STORAGE in this dispatch (for aliasing guard).
        const storageBuffers = new Set<GPUBuffer>();
        for (const [g, metas] of boundPipe.bindingsByGroup) {
          if (boundPipe.meta.pcGroup === g) continue;
          const set = boundSets.get(g);
          for (const bm of metas) {
            if (bm.kind === 'storage') {
              const e = set?.get(bm.binding);
              const m = e ? dev.memories.get(e.memId) : undefined;
              if (m) storageBuffers.add(m.buf);
            }
          }
        }

        // Copy any uniform, read-only-storage, or indirect subrange aliasing a bound read-write storage GPUBuffer into a scratch buffer.
        const aliasScratch = new Map<string, { buf: GPUBuffer; size: number }>();
        const scratchBySlice = new Map<string, { buf: GPUBuffer; size: number }>();
        for (const [g, metas] of boundPipe.bindingsByGroup) {
          if (boundPipe.meta.pcGroup === g) continue;
          const set = boundSets.get(g);
          for (const bm of metas) {
            if (bm.kind !== 'uniform' && bm.kind !== 'read-only-storage') continue;
            const e = set?.get(bm.binding);
            const m = e ? dev.memories.get(e.memId) : undefined;
            if (!e || !m) {
              this.host.log(`vulkan submit: missing binding (${g},${bm.binding}) kind=${bm.kind} hasSet=${!!set} hasE=${!!e} memId=${e?.memId}`);
              return { ok: false, rc: VK_RESULT.ERROR_INITIALIZATION_FAILED };
            }
            if (storageBuffers.has(m.buf)) {
              const avail = Math.max(0, m.alignedSize - e.offset);
              const maxBind =
                bm.kind === 'uniform'
                  ? dev.limits.maxUniformBufferBindingSize
                  : dev.limits.maxStorageBufferBindingSize;
              const rawSz = e.size > 0 ? Math.min(Math.ceil(e.size / 4) * 4, avail) : avail;
              const copySz = Math.min(rawSz, maxBind);
              if (e.offset > m.alignedSize || copySz === 0) {
                this.host.log(`vulkan submit: bad aliased range (${g},${bm.binding}) off=${e.offset} sz=${e.size} aligned=${m.alignedSize}`);
                return { ok: false, rc: VK_RESULT.ERROR_INITIALIZATION_FAILED };
              }
              const sliceKey = `${bm.kind}:${e.memId}:${e.offset}:${copySz}`;
              let sc = scratchBySlice.get(sliceKey);
              if (!sc) {
                endPass();
                const usage = (bm.kind === 'uniform' ? BUFFER_UNIFORM : BUFFER_STORAGE) | BUFFER_COPY_DST;
                const scratch = allocTemp(copySz, usage);
                ensureEncoder().copyBufferToBuffer(m.buf, e.offset, scratch, 0, copySz);
                sc = { buf: scratch, size: copySz };
                scratchBySlice.set(sliceKey, sc);
              }
              aliasScratch.set(`${g}:${bm.binding}`, sc);
            }
          }
        }

        let effIndirect = indirectBuf;
        if (indirectBuf && storageBuffers.has(indirectBuf.buf)) {
          endPass();
          const scratch = allocTemp(12, BUFFER_INDIRECT | BUFFER_COPY_DST);
          ensureEncoder().copyBufferToBuffer(indirectBuf.buf, indirectBuf.offset, scratch, 0, 12);
          effIndirect = { buf: scratch, offset: 0 };
        }

        // Build (or retrieve cached) GPUBindGroup per group required by pipeline layout.
        const groups = new Map<number, GPUBindGroup>();
        for (const [g, bgl] of boundPipe.groupLayouts) {
          if (boundPipe.meta.pcGroup === g) continue;
          const metas = boundPipe.bindingsByGroup.get(g) ?? [];
          if (metas.length === 0) {
            let emptyBg = boundPipe.emptyGroups.get(g);
            if (!emptyBg) {
              emptyBg = dev.device.createBindGroup({ layout: bgl, entries: [] });
              boundPipe.emptyGroups.set(g, emptyBg);
            }
            groups.set(g, emptyBg);
            continue;
          }
          const set = boundSets.get(g);
          const entries: GPUBindGroupEntry[] = [];
          const memIds: number[] = [];
          let hasAlias = false;
          let key = `${boundPipe.id}|${g}|`;
          for (let i = 0; i < metas.length; i++) {
            const bm = metas[i];
            const sc = aliasScratch.get(`${g}:${bm.binding}`);
            if (sc) {
              hasAlias = true;
              entries.push({ binding: bm.binding, resource: { buffer: sc.buf, offset: 0, size: sc.size } });
              continue;
            }
            const e = set?.get(bm.binding);
            const m = e ? dev.memories.get(e.memId) : undefined;
            if (!e || !m) {
              this.host.log(`vulkan submit: missing binding (${g},${bm.binding}) kind=${bm.kind} hasSet=${!!set} hasE=${!!e} memId=${e?.memId}`);
              return { ok: false, rc: VK_RESULT.ERROR_INITIALIZATION_FAILED };
            }
            const avail = Math.max(0, m.alignedSize - e.offset);
            const sz = e.size > 0 ? Math.min(Math.ceil(e.size / 4) * 4, avail) : avail;
            if (e.offset > m.alignedSize || sz === 0) {
              this.host.log(`vulkan submit: bad range (${g},${bm.binding}) off=${e.offset} sz=${e.size} aligned=${m.alignedSize}`);
              return { ok: false, rc: VK_RESULT.ERROR_INITIALIZATION_FAILED };
            }
            if (i > 0) key += ',';
            key += `${bm.binding}:${e.memId}:${e.offset}:${sz}`;
            if (!memIds.includes(e.memId)) memIds.push(e.memId);
            entries.push({ binding: bm.binding, resource: { buffer: m.buf, offset: e.offset, size: sz } });
          }
          if (hasAlias) {
            dev.bgCacheMisses++;
            groups.set(g, dev.device.createBindGroup({ layout: bgl, entries }));
          } else {
            groups.set(g, this.getOrCreateBindGroup(dev, boundPipe.id, key, memIds, bgl, entries));
          }
        }
        return { ok: true, indirect: effIndirect, pcSlot: null, groups };
      };

      let hasCmdAfterReadback = false;
      for (let pos = 0; pos < totalWords; ) {
        if (pos + 2 > totalWords) {
          cleanupFailed();
          return VK_RESULT.ERROR_INITIALIZATION_FAILED;
        }
        const op = word(pos);
        const wc = word(pos + 1);
        if (wc < 2 || pos + wc > totalWords) {
          cleanupFailed();
          return VK_RESULT.ERROR_INITIALIZATION_FAILED;
        }
        switch (op) {
          case VK_CMD.BIND_PIPELINE: {
            if (wc < 3) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const p = dev.pipelines.get(word(pos + 2));
            if (!p) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            boundPipe = p;
            break;
          }
          case VK_CMD.BIND_DESCRIPTOR_SET: {
            if (wc < 4) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const setIndex = word(pos + 2);
            const entryCount = word(pos + 3);
            if (wc < 4 + entryCount * 7) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const map = new Map<number, BoundDescriptorEntry>();
            for (let i = 0; i < entryCount; i++) {
              const b = pos + 4 + i * 7;
              map.set(word(b), {
                binding: word(b),
                memId: word(b + 1),
                offset: u64(word(b + 2), word(b + 3)),
                size: u64(word(b + 4), word(b + 5)),
                isUniform: word(b + 6) !== 0,
              });
            }
            boundSets.set(setIndex, map);
            break;
          }
          case VK_CMD.PUSH_CONSTANTS:
            // Already snapshotted in pre-scan.
            break;
          case VK_CMD.DISPATCH: {
            if (wc < 5) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const gx = word(pos + 2);
            const gy = word(pos + 3);
            const gz = word(pos + 4);
            if (gx === 0 || gy === 0 || gz === 0) break;
            if (fusedReadbacks.length > 0) hasCmdAfterReadback = true;
            const prep = prepareDispatch();
            if (!prep.ok || !boundPipe) {
              cleanupFailed();
              return prep.ok ? VK_RESULT.ERROR_INITIALIZATION_FAILED : prep.rc;
            }
            const cp = ensurePass();
            cp.setPipeline(boundPipe.pipeline);
            for (const [g, bg] of prep.groups) cp.setBindGroup(g, bg);
            bindPcGroup(cp, boundPipe, pos);
            cp.dispatchWorkgroups(gx, gy, gz);
            break;
          }
          case VK_CMD.DISPATCH_INDIRECT: {
            if (wc < 5) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const mem = dev.memories.get(word(pos + 2));
            const off = u64(word(pos + 3), word(pos + 4));
            if (!mem || off + 12 > mem.alignedSize || (off % 4) !== 0) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            if (fusedReadbacks.length > 0) hasCmdAfterReadback = true;
            const prep = prepareDispatch({ buf: mem.buf, offset: off });
            if (!prep.ok || !boundPipe || !prep.indirect) {
              cleanupFailed();
              return prep.ok ? VK_RESULT.ERROR_INITIALIZATION_FAILED : prep.rc;
            }
            const cp = ensurePass();
            cp.setPipeline(boundPipe.pipeline);
            for (const [g, bg] of prep.groups) cp.setBindGroup(g, bg);
            bindPcGroup(cp, boundPipe, pos);
            cp.dispatchWorkgroupsIndirect(prep.indirect.buf, prep.indirect.offset);
            break;
          }
          case VK_CMD.COPY_BUFFER: {
            if (wc < 10) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const srcMem = dev.memories.get(word(pos + 2));
            const dstMem = dev.memories.get(word(pos + 3));
            const srcOff = u64(word(pos + 4), word(pos + 5));
            const dstOff = u64(word(pos + 6), word(pos + 7));
            const size = u64(word(pos + 8), word(pos + 9));
            if (!srcMem || !dstMem || srcOff + size > srcMem.alignedSize || dstOff + size > dstMem.alignedSize) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            if (size === 0) break;
            if (fusedReadbacks.length > 0) hasCmdAfterReadback = true;
            if (srcOff % 4 === 0 && dstOff % 4 === 0 && size % 4 === 0) {
              endPass();
              ensureEncoder().copyBufferToBuffer(srcMem.buf, srcOff, dstMem.buf, dstOff, size);
            } else {
              // Unaligned byte copy via built-in compute shader; slice storage bindings to stay within maxStorageBufferBindingSize.
              const pipe = this.getByteCopyPipeline(dev);
              const align = Math.max(4, dev.limits.minStorageBufferOffsetAlignment || 256);
              const srcBase = Math.floor(srcOff / align) * align;
              const srcEnd = Math.min(srcMem.alignedSize, Math.ceil((srcOff + size) / 4) * 4);
              const dstBase = Math.floor(dstOff / align) * align;
              const dstEnd = Math.min(dstMem.alignedSize, Math.ceil((dstOff + size) / 4) * 4);
              const groups = Math.min(Math.ceil(size / 64), dev.limits.maxComputeWorkgroupsPerDimension);
              const ubo = allocTemp(16, BUFFER_UNIFORM | BUFFER_COPY_DST);
              dev.device.queue.writeBuffer(
                ubo,
                0,
                new Uint32Array([(srcOff - srcBase) >>> 0, (dstOff - dstBase) >>> 0, size >>> 0, (groups * 64) >>> 0]),
              );
              const bg = dev.device.createBindGroup({
                layout: pipe.bgl,
                entries: [
                  { binding: 0, resource: { buffer: ubo } },
                  { binding: 1, resource: { buffer: srcMem.buf, offset: srcBase, size: srcEnd - srcBase } },
                  { binding: 2, resource: { buffer: dstMem.buf, offset: dstBase, size: dstEnd - dstBase } },
                ],
              });
              const cp = ensurePass();
              cp.setPipeline(pipe.pipeline);
              cp.setBindGroup(0, bg);
              cp.dispatchWorkgroups(groups, 1, 1);
            }
            break;
          }
          case VK_CMD.FILL_BUFFER: {
            if (wc < 8) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const dstMem = dev.memories.get(word(pos + 2));
            const dstOff = u64(word(pos + 3), word(pos + 4));
            const rawSize = u64(word(pos + 5), word(pos + 6));
            const fillVal = word(pos + 7);
            if (!dstMem || dstOff > dstMem.alignedSize || (dstOff % 4) !== 0) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const size = rawSize >= 0xffffffffffff ? Math.floor((dstMem.alignedSize - dstOff) / 4) * 4 : rawSize;
            if (size === 0) break;
            if (dstOff + size > dstMem.alignedSize || (size % 4) !== 0) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            if (fusedReadbacks.length > 0) hasCmdAfterReadback = true;
            if (fillVal === 0) {
              endPass();
              ensureEncoder().clearBuffer(dstMem.buf, dstOff, size);
            } else {
              const pipe = this.getFillPipeline(dev);
              const align = Math.max(4, dev.limits.minStorageBufferOffsetAlignment || 256);
              const dstBase = Math.floor(dstOff / align) * align;
              const dstEnd = Math.min(dstMem.alignedSize, dstOff + size);
              const wordCount = size >>> 2;
              const groups = Math.min(Math.ceil(wordCount / 64), dev.limits.maxComputeWorkgroupsPerDimension);
              const ubo = allocTemp(16, BUFFER_UNIFORM | BUFFER_COPY_DST);
              dev.device.queue.writeBuffer(
                ubo,
                0,
                new Uint32Array([((dstOff - dstBase) >>> 2) >>> 0, wordCount >>> 0, fillVal >>> 0, (groups * 64) >>> 0]),
              );
              const bg = dev.device.createBindGroup({
                layout: pipe.bgl,
                entries: [
                  { binding: 0, resource: { buffer: ubo } },
                  { binding: 1, resource: { buffer: dstMem.buf, offset: dstBase, size: dstEnd - dstBase } },
                ],
              });
              const cp = ensurePass();
              cp.setPipeline(pipe.pipeline);
              cp.setBindGroup(0, bg);
              cp.dispatchWorkgroups(groups, 1, 1);
            }
            break;
          }
          case VK_CMD.UPDATE_BUFFER: {
            if (wc < 6) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const dstMem = dev.memories.get(word(pos + 2));
            const dstOff = u64(word(pos + 3), word(pos + 4));
            const info = updateOffsets.get(pos);
            if (!dstMem || !info || !updateBuf || dstOff + info.size > dstMem.alignedSize || (dstOff % 4) !== 0) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            if (info.size > 0) {
              if (fusedReadbacks.length > 0) hasCmdAfterReadback = true;
              endPass();
              ensureEncoder().copyBufferToBuffer(updateBuf, info.offset, dstMem.buf, dstOff, info.size);
            }
            break;
          }
          case VK_CMD.DIRECT_UPLOAD: {
            if (encoder !== null || wc < 8) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const dstMem = dev.memories.get(word(pos + 2));
            const dstOff = u64(word(pos + 3), word(pos + 4));
            const srcPtr = word(pos + 5);
            const byteLen = word(pos + 6);
            if (!dstMem || (dstOff % 4) !== 0 || (byteLen & 3) !== 0 || dstOff + byteLen > dstMem.alignedSize) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            if (byteLen > 0 && !this.guestBytes(srcPtr, byteLen)) {
              cleanupFailed();
              return VK_RESULT.ERROR_OUT_OF_HOST_MEMORY;
            }
            // Actual queue.writeBuffer runs atomically after pass 2 finishes validating all commands.
            break;
          }
          case VK_CMD.READBACK: {
            if (wc < 9) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            const srcMemId = word(pos + 2);
            const dstMemId = word(pos + 3);
            const srcOff = u64(word(pos + 4), word(pos + 5));
            const dstGuestPtr = word(pos + 6);
            const byteLen = word(pos + 7);
            const srcMem = dev.memories.get(srcMemId);
            const dstMem = dev.memories.get(dstMemId);
            if (!srcMem || !dstMem || srcOff + byteLen > srcMem.alignedSize) {
              cleanupFailed();
              return VK_RESULT.ERROR_INITIALIZATION_FAILED;
            }
            if (byteLen === 0) break;
            if (!this.guestBytes(dstGuestPtr, byteLen)) {
              cleanupFailed();
              return VK_RESULT.ERROR_OUT_OF_HOST_MEMORY;
            }
            endPass();
            const alignedOff = Math.floor(srcOff / 4) * 4;
            const headPad = srcOff - alignedOff;
            const alignedLen = Math.ceil((headPad + byteLen) / 4) * 4;
            const entry = this.acquireReadbackBuf(dev, alignedLen);
            ensureEncoder().copyBufferToBuffer(srcMem.buf, alignedOff, entry.buf, 0, alignedLen);
            const dstStart = dstGuestPtr >>> 0;
            const dstEnd = dstStart + byteLen;
            const deps: Promise<void>[] = [];
            for (const other of dev.inflightReadbacks) {
              if (other.dstStart < dstEnd && dstStart < other.dstEnd) deps.push(other.done);
            }
            let resolveDone!: () => void;
            const done = new Promise<void>((resolve) => {
              resolveDone = resolve;
            });
            const guard: InflightReadback = { dstMemId, dstStart, dstEnd, aborted: false, done, resolveDone };
            dev.inflightReadbacks.add(guard);
            fusedReadbacks.push({ entry, guard, deps, dstMemId, dstMem, dstGuestPtr, byteLen, headPad, alignedLen });
            break;
          }
          case VK_CMD.PIPELINE_BARRIER:
            // WebGPU guarantees storage-to-storage synchronization within a compute pass and automatically tracks
            // transfer barriers when pass ends/starts; no extra pass break is needed.
            break;
          default:
            cleanupFailed();
            return VK_RESULT.ERROR_INITIALIZATION_FAILED;
        }
        pos += wc;
      }

      endPass();
      // Pass 2 validated every command cleanly: now flush all queue.writeBuffer calls before queue.submit.
      if (pcBuf) {
        if (pcSnapshots.length === 1) {
          dev.device.queue.writeBuffer(pcBuf, 0, pcSnapshots[0]);
        } else if (pcSnapshots.length > 1) {
          const total = pcSnapshots.length * PC_SLOT_STRIDE;
          const flat = new Uint8Array(total);
          for (let i = 0; i < pcSnapshots.length; i++) flat.set(pcSnapshots[i], i * PC_SLOT_STRIDE);
          dev.device.queue.writeBuffer(pcBuf, 0, flat);
        }
      }
      if (updateBuf && totalUpdateBytes > 0) {
        const flat = new Uint8Array(totalUpdateBytes);
        let off = 0;
        for (const c of updateChunks) {
          flat.set(c, off);
          off += c.length;
        }
        dev.device.queue.writeBuffer(updateBuf, 0, flat);
      }
      for (const du of pendingDirectUploads) {
        const src = this.guestBytes(du.srcPtr, du.byteLen);
        if (!src) {
          cleanupFailed();
          return VK_RESULT.ERROR_OUT_OF_HOST_MEMORY;
        }
        for (let done = 0; done < du.byteLen; ) {
          const chunk = Math.min(du.byteLen - done, VK_UPLOAD_CHUNK_BYTES);
          dev.device.queue.writeBuffer(du.dstBuf, du.dstOff + done, src as unknown as BufferSource, done, chunk);
          done += chunk;
        }
      }

      if (encoder !== null) {
        const cmdBuf = (encoder as GPUCommandEncoder).finish();
        submitted = true;
        dev.device.queue.submit([cmdBuf]);
      }

      const submitRingBase = submitRing.base;
      let submitError = 0;
      const recordError = (code: number): void => {
        if (submitError === 0) submitError = code;
      };
      const waitWorkDone = (): Promise<void> =>
        dev.device.queue.onSubmittedWorkDone().catch((err) => {
          if (!this.closed && !dev.lost) {
            this.host.log(`vulkan onSubmittedWorkDone failed: ${err}`);
            recordError(VK_RESULT.ERROR_DEVICE_LOST);
          }
        });

      let doneP: Promise<void>;
      if (fusedReadbacks.length > 0) {
        // Start all mapAsync calls immediately; serialize guest writes only across overlapping ranges via rb.deps.
        const mapOutcomes = fusedReadbacks.map((rb) =>
          rb.entry.buf.mapAsync(MAP_READ, 0, rb.alignedLen).then(
            () => ({ ok: true as const }),
            (err: unknown) => ({ ok: false as const, err }),
          ),
        );
        const rbPromises = fusedReadbacks.map(async (rb, idx) => {
          let unmapOk = false;
          try {
            const outcome = await mapOutcomes[idx];
            if (rb.deps.length > 0) await Promise.all(rb.deps);
            dev.inflightReadbacks.delete(rb.guard);
            const alive =
              !this.closed &&
              !dev.lost &&
              !rb.guard.aborted &&
              !this.droppedRings.has(submitRingBase) &&
              dev.memories.get(rb.dstMemId) === rb.dstMem;
            if (!outcome.ok) {
              if (alive) {
                this.host.log(`vulkan fused readback mapAsync failed: ${outcome.err}`);
                recordError(VK_RESULT.ERROR_DEVICE_LOST);
              }
            } else {
              try {
                if (alive) {
                  const mapped = new Uint8Array(rb.entry.buf.getMappedRange(0, rb.alignedLen));
                  const dst = this.guestBytes(rb.dstGuestPtr, rb.byteLen);
                  if (!dst) {
                    recordError(VK_RESULT.ERROR_OUT_OF_HOST_MEMORY);
                  } else {
                    dst.set(mapped.subarray(rb.headPad, rb.headPad + rb.byteLen));
                  }
                }
                rb.entry.buf.unmap();
                unmapOk = true;
              } catch (err) {
                if (alive) {
                  this.host.log(`vulkan fused readback copy failed: ${err}`);
                  recordError(VK_RESULT.ERROR_DEVICE_LOST);
                }
              }
            }
          } finally {
            dev.inflightReadbacks.delete(rb.guard);
            this.releaseReadbackBuf(dev, rb.entry, !unmapOk);
            rb.guard.resolveDone();
          }
        });
        const rbAllP = Promise.all(rbPromises).then(() => {});
        doneP = (
          hasCmdAfterReadback
            ? Promise.all([waitWorkDone(), rbAllP]).then(() => {})
            : rbAllP
        ).finally(() => {
          this.releaseEphemeral(dev, tempBufs);
        });
      } else {
        doneP = waitWorkDone().finally(() => {
          this.releaseEphemeral(dev, tempBufs);
        });
      }
      const trackedP = doneP
        .then(() => {
          if (submitError !== 0 && dev.pendingIdleError === 0) dev.pendingIdleError = submitError;
        })
        .finally(() => {
          dev.pendingWork.delete(trackedP);
        });
      dev.pendingWork.add(trackedP);
      if (fenceId !== 0) {
        const fence: VkFenceState = { signaled: false, error: 0, promise: null };
        fence.promise = trackedP.then(() => {
          if (submitError !== 0) {
            fence.error = submitError;
          } else {
            fence.signaled = true;
          }
        });
        dev.fences.set(fenceId, fence);
      }
      return VK_RESULT.SUCCESS;
    } catch (err) {
      cleanupFailed();
      this.host.log(`vulkan queueSubmit failed: ${err}`);
      return VK_RESULT.ERROR_DEVICE_LOST;
    }
  }
}
