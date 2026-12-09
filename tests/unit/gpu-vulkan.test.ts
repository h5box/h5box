// Unit tests for Vulkan-on-WebGPU (src/gpu/vulkan.ts, src/gpu/vulkan-ops.ts, src/gpu/naga.wasm,
// src/arm64/syscalls.ts GPU_IOC_RING guard): SPIR-V -> WGSL translation, malformed/unsupported rejection,
// protocol encode/decode, untrusted guest pointer & framing boundary enforcement, mock GPUDevice execution,
// resource cleanup on close(), and AArch64 ioctl LOW pointer guard.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createArm64Syscalls, SCRATCH_BYTES, type Arm64SyscallHost } from '../../src/arm64/syscalls.ts';
import type { ProcessMemory } from '../../src/gpu/gles.ts';
import { GPU_IOC_RING } from '../../src/gpu/protocol.ts';
import { HEADER_BYTES, loseRing, RESULT, RingReader, RingWriter, STATE, STATE_LOST, STATE_OK } from '../../src/gpu/ring.ts';
import { GpuSession } from '../../src/gpu/session.ts';
import { NagaTranslator, VulkanSession } from '../../src/gpu/vulkan.ts';
import {
  isVulkan,
  VK_ADAPTER_INFO_BYTES,
  VK_CMD,
  VK_FEAT,
  VK_GUEST_MIN_ADDR,
  VK_OP,
  VK_RESULT,
  VULKAN_PROTO_VERSION,
} from '../../src/gpu/vulkan-ops.ts';
import { E } from '../../src/shared/errno.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const nagaWasmBytes = fs.readFileSync(path.join(root, 'src/gpu/naga.wasm'));

const b64 = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'base64'));

// Compact real SPIR-V 1.5 compute shaders compiled with glslangValidator (vulkan1.2).
const SPV = {
  VECADD: b64('AwIjBwAFAQALAAgALAAAAAAAAAARAAIAAQAAAAsABgABAAAAR0xTTC5zdGQuNDUwAAAAAA4AAwAAAAAAAQAAAA8ACQAFAAAABAAAAG1haW4AAAAACwAAABQAAAAbAAAAIwAAABAABgAEAAAAEQAAAEAAAAABAAAAAQAAAAMAAwACAAAAwgEAAAUABAAEAAAAbWFpbgAAAAAFAAMACAAAAGkAAAAFAAgACwAAAGdsX0dsb2JhbEludm9jYXRpb25JRAAAAAUAAwASAAAAQwAAAAYABAASAAAAAAAAAGMAAAAFAAMAFAAAAAAAAAAFAAMAGQAAAEEAAAAGAAQAGQAAAAAAAABhAAAABQADABsAAAAAAAAABQADACEAAABCAAAABgAEACEAAAAAAAAAYgAAAAUAAwAjAAAAAAAAAEcABAALAAAACwAAABwAAABHAAQAEQAAAAYAAAAEAAAARwADABIAAAACAAAASAAEABIAAAAAAAAAGQAAAEgABQASAAAAAAAAACMAAAAAAAAARwADABQAAAAZAAAARwAEABQAAAAhAAAAAgAAAEcABAAUAAAAIgAAAAAAAABHAAQAGAAAAAYAAAAEAAAARwADABkAAAACAAAASAAEABkAAAAAAAAAGAAAAEgABQAZAAAAAAAAACMAAAAAAAAARwADABsAAAAYAAAARwAEABsAAAAhAAAAAAAAAEcABAAbAAAAIgAAAAAAAABHAAQAIAAAAAYAAAAEAAAARwADACEAAAACAAAASAAEACEAAAAAAAAAGAAAAEgABQAhAAAAAAAAACMAAAAAAAAARwADACMAAAAYAAAARwAEACMAAAAhAAAAAQAAAEcABAAjAAAAIgAAAAAAAABHAAQAKwAAAAsAAAAZAAAAEwACAAIAAAAhAAMAAwAAAAIAAAAVAAQABgAAACAAAAAAAAAAIAAEAAcAAAAHAAAABgAAABcABAAJAAAABgAAAAMAAAAgAAQACgAAAAEAAAAJAAAAOwAEAAoAAAALAAAAAQAAACsABAAGAAAADAAAAAAAAAAgAAQADQAAAAEAAAAGAAAAFgADABAAAAAgAAAAHQADABEAAAAQAAAAHgADABIAAAARAAAAIAAEABMAAAAMAAAAEgAAADsABAATAAAAFAAAAAwAAAAVAAQAFQAAACAAAAABAAAAKwAEABUAAAAWAAAAAAAAAB0AAwAYAAAAEAAAAB4AAwAZAAAAGAAAACAABAAaAAAADAAAABkAAAA7AAQAGgAAABsAAAAMAAAAIAAEAB0AAAAMAAAAEAAAAB0AAwAgAAAAEAAAAB4AAwAhAAAAIAAAACAABAAiAAAADAAAACEAAAA7AAQAIgAAACMAAAAMAAAAKwAEAAYAAAApAAAAQAAAACsABAAGAAAAKgAAAAEAAAAsAAYACQAAACsAAAApAAAAKgAAACoAAAA2AAUAAgAAAAQAAAAAAAAAAwAAAPgAAgAFAAAAOwAEAAcAAAAIAAAABwAAAEEABQANAAAADgAAAAsAAAAMAAAAPQAEAAYAAAAPAAAADgAAAD4AAwAIAAAADwAAAD0ABAAGAAAAFwAAAAgAAAA9AAQABgAAABwAAAAIAAAAQQAGAB0AAAAeAAAAGwAAABYAAAAcAAAAPQAEABAAAAAfAAAAHgAAAD0ABAAGAAAAJAAAAAgAAABBAAYAHQAAACUAAAAjAAAAFgAAACQAAAA9AAQAEAAAACYAAAAlAAAAgQAFABAAAAAnAAAAHwAAACYAAABBAAYAHQAAACgAAAAUAAAAFgAAABcAAAA+AAMAKAAAACcAAAD9AAEAOAABAA=='),
  PUSH_SPEC: b64('AwIjBwAFAQALAAgAWgAAAAAAAAARAAIAAQAAAAsABgABAAAAR0xTTC5zdGQuNDUwAAAAAA4AAwAAAAAAAQAAAA8ACgAFAAAABAAAAG1haW4AAAAACwAAABQAAAAyAAAAOwAAAE0AAAAQAAYABAAAABEAAAABAAAAAQAAAAEAAAADAAMAAgAAAMIBAAAFAAQABAAAAG1haW4AAAAABQADAAgAAABpAAAABQAIAAsAAABnbF9HbG9iYWxJbnZvY2F0aW9uSUQAAAAFAAMAEgAAAFBDAAAGAAUAEgAAAAAAAABjb3VudAAAAAYABQASAAAAAQAAAHNjYWxlAAAABQADABQAAABwYwAABQADACAAAABzAAAABQADACIAAAB0AAAABQAEACkAAABUQVBTAAAAAAUABAAtAAAAYWNjX2FycgAFAAMAMAAAAEluAAAGAAQAMAAAAAAAAAB4AAAABQADADIAAAAAAAAABQAEADkAAABQYXJhbXMAAAYABQA5AAAAAAAAAHdlaWdodHMABQADADsAAAB1Ym8ABQADAEsAAABPdXQABgAEAEsAAAAAAAAAeQAAAAUAAwBNAAAAAAAAAAUABABUAAAAQklBUwAAAABHAAQACwAAAAsAAAAcAAAARwADABIAAAACAAAASAAFABIAAAAAAAAAIwAAAAAAAABIAAUAEgAAAAEAAAAjAAAABAAAAEcABAApAAAAAQAAAAEAAABHAAQALwAAAAYAAAAEAAAARwADADAAAAACAAAASAAEADAAAAAAAAAAGAAAAEgABQAwAAAAAAAAACMAAAAAAAAARwADADIAAAAYAAAARwAEADIAAAAhAAAAAQAAAEcABAAyAAAAIgAAAAAAAABHAAQAOAAAAAYAAAAQAAAARwADADkAAAACAAAASAAFADkAAAAAAAAAIwAAAAAAAABHAAQAOwAAACEAAAAAAAAARwAEADsAAAAiAAAAAAAAAEcABABKAAAABgAAAAQAAABHAAMASwAAAAIAAABIAAQASwAAAAAAAAAZAAAASAAFAEsAAAAAAAAAIwAAAAAAAABHAAMATQAAABkAAABHAAQATQAAACEAAAACAAAARwAEAE0AAAAiAAAAAAAAAEcABABUAAAAAQAAAAIAAABHAAQAVwAAAAEAAAAAAAAARwAEAFkAAAALAAAAGQAAABMAAgACAAAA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'),
  Q4: b64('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'),
  BAD_F64: b64('AwIjBwAFAQALAAgAFwAAAAAAAAARAAIAAQAAABEAAgAKAAAACwAGAAEAAABHTFNMLnN0ZC40NTAAAAAADgADAAAAAAABAAAADwAGAAUAAAAEAAAAbWFpbgAAAAAKAAAAEAAGAAQAAAARAAAAAQAAAAEAAAABAAAAAwADAAIAAADCAQAABAAHAEdMX0FSQl9ncHVfc2hhZGVyX2ZwNjQAAAUABAAEAAAAbWFpbgAAAAAFAAMACAAAAEIAAAAGAAQACAAAAAAAAAB2AAAABQADAAoAAAAAAAAARwAEAAcAAAAGAAAACAAAAEcAAwAIAAAAAgAAAEgABQAIAAAAAAAAACMAAAAAAAAARwAEAAoAAAAhAAAAAAAAAEcABAAKAAAAIgAAAAAAAABHAAQAFgAAAAsAAAAZAAAAEwACAAIAAAAhAAMAAwAAAAIAAAAWAAMABgAAAEAAAAAdAAMABwAAAAYAAAAeAAMACAAAAAcAAAAgAAQACQAAAAwAAAAIAAAAOwAEAAkAAAAKAAAADAAAABUABAALAAAAIAAAAAEAAAArAAQACwAAAAwAAAAAAAAAIAAEAA0AAAAMAAAABgAAACsABQAGAAAAEAAAAAAAAAAAAPA/FQAEABMAAAAgAAAAAAAAABcABAAUAAAAEwAAAAMAAAArAAQAEwAAABUAAAABAAAALAAGABQAAAAWAAAAFQAAABUAAAAVAAAANgAFAAIAAAAEAAAAAAAAAAMAAAD4AAIABQAAAEEABgANAAAADgAAAAoAAAAMAAAADAAAAD0ABAAGAAAADwAAAA4AAACBAAUABgAAABEAAAAPAAAAEAAAAEEABgANAAAAEgAAAAoAAAAMAAAADAAAAD4AAwASAAAAEQAAAP0AAQA4AAEA'),
  SUBGROUP: b64('AwIjBwAFAQALAAgAKgAAAAAAAAARAAIAAQAAABEAAgA9AAAAEQACAD8AAAALAAYAAQAAAEdMU0wuc3RkLjQ1MAAAAAAOAAMAAAAAAAEAAAAPAAkABQAAAAQAAABtYWluAAAAAAsAAAAUAAAAHgAAACIAAAAQAAYABAAAABEAAABAAAAAAQAAAAEAAAADAAMAAgAAAMIBAAAEAAoAR0xfS0hSX3NoYWRlcl9zdWJncm91cF9hcml0aG1ldGljAAAABAAJAEdMX0tIUl9zaGFkZXJfc3ViZ3JvdXBfYmFzaWMAAAAABQAEAAQAAABtYWluAAAAAAUAAwAIAAAAaQAAAAUACAALAAAAZ2xfR2xvYmFsSW52b2NhdGlvbklEAAAABQADABIAAABCAAAABgAEABIAAAAAAAAAdgAAAAUAAwAUAAAAAAAAAAUABgAeAAAAZ2xfU3ViZ3JvdXBJRAAAAAUABgAiAAAAZ2xfTnVtU3ViZ3JvdXBzAEcABAALAAAACwAAABwAAABHAAQAEQAAAAYAAAAEAAAARwADABIAAAACAAAASAAFABIAAAAAAAAAIwAAAAAAAABHAAQAFAAAACEAAAAAAAAARwAEABQAAAAiAAAAAAAAAEcABAAeAAAACwAAACgAAABHAAQAIgAAAAsAAAAmAAAARwAEACkAAAALAAAAGQAAABMAAgACAAAAIQADAAMAAAACAAAAFQAEAAYAAAAgAAAAAAAAACAABAAHAAAABwAAAAYAAAAXAAQACQAAAAYAAAADAAAAIAAEAAoAAAABAAAACQAAADsABAAKAAAACwAAAAEAAAArAAQABgAAAAwAAAAAAAAAIAAEAA0AAAABAAAABgAAABYAAwAQAAAAIAAAAB0AAwARAAAAEAAAAB4AAwASAAAAEQAAACAABAATAAAADAAAABIAAAA7AAQAEwAAABQAAAAMAAAAFQAEABUAAAAgAAAAAQAAACsABAAVAAAAFgAAAAAAAAAgAAQAGQAAAAwAAAAQAAAAKwAEAAYAAAAcAAAAAwAAADsABAANAAAAHgAAAAEAAAA7AAQADQAAACIAAAABAAAAKwAEAAYAAAAnAAAAQAAAACsABAAGAAAAKAAAAAEAAAAsAAYACQAAACkAAAAnAAAAKAAAACgAAAA2AAUAAgAAAAQAAAAAAAAAAwAAAPgAAgAFAAAAOwAEAAcAAAAIAAAABwAAAEEABQANAAAADgAAAAsAAAAMAAAAPQAEAAYAAAAPAAAADgAAAD4AAwAIAAAADwAAAD0ABAAGAAAAFwAAAAgAAAA9AAQABgAAABgAAAAIAAAAQQAGABkAAAAaAAAAFAAAABYAAAAYAAAAPQAEABAAAAAbAAAAGgAAAF4BBgAQAAAAHQAAABwAAAAAAAAAGwAAAD0ABAAGAAAAHwAAAB4AAABwAAQAEAAAACAAAAAfAAAAgQAFABAAAAAhAAAAHQAAACAAAAA9AAQABgAAACMAAAAiAAAAcAAEABAAAAAkAAAAIwAAAIEABQAQAAAAJQAAACEAAAAkAAAAQQAGABkAAAAmAAAAFAAAABYAAAAXAAAAPgADACYAAAAlAAAA/QABADgAAQA='),
  FOLD512: b64('AwIjBwAFAQALAAgAJAAAAAAAAAARAAIAAQAAAAsABgABAAAAR0xTTC5zdGQuNDUwAAAAAA4AAwAAAAAAAQAAAA8ACQAFAAAABAAAAG1haW4AAAAACwAAABMAAAAXAAAAGgAAABAABgAEAAAAEQAAAAACAAABAAAAAQAAAAMAAwACAAAAwgEAAAUABAAEAAAAbWFpbgAAAAAFAAMACAAAAGkAAAAFAAgACwAAAGdsX0dsb2JhbEludm9jYXRpb25JRAAAAAUAAwARAAAAQgAAAAYABAARAAAAAAAAAHYAAAAFAAMAEwAAAAAAAAAFAAgAFwAAAGdsX0xvY2FsSW52b2NhdGlvbklEAAAAAAUACAAaAAAAZ2xfTG9jYWxJbnZvY2F0aW9uSW5kZXgARwAEAAsAAAALAAAAHAAAAEcABAAQAAAABgAAAAQAAABHAAMAEQAAAAIAAABIAAUAEQAAAAAAAAAjAAAAAAAAAEcABAATAAAAIQAAAAAAAABHAAQAEwAAACIAAAAAAAAARwAEABcAAAALAAAAGwAAAEcABAAaAAAACwAAAB0AAABHAAQAIwAAAAsAAAAZAAAAEwACAAIAAAAhAAMAAwAAAAIAAAAVAAQABgAAACAAAAAAAAAAIAAEAAcAAAAHAAAABgAAABcABAAJAAAABgAAAAMAAAAgAAQACgAAAAEAAAAJAAAAOwAEAAoAAAALAAAAAQAAACsABAAGAAAADAAAAAAAAAAgAAQADQAAAAEAAAAGAAAAHQADABAAAAAGAAAAHgADABEAAAAQAAAAIAAEABIAAAAMAAAAEQAAADsABAASAAAAEwAAAAwAAAAVAAQAFAAAACAAAAABAAAAKwAEABQAAAAVAAAAAAAAADsABAAKAAAAFwAAAAEAAAA7AAQADQAAABoAAAABAAAAKwAEAAYAAAAcAAAA6AMAACAABAAfAAAADAAAAAYAAAArAAQABgAAACEAAAAAAgAAKwAEAAYAAAAiAAAAAQAAACwABgAJAAAAIwAAACEAAAAiAAAAIgAAADYABQACAAAABAAAAAAAAAADAAAA+AACAAUAAAA7AAQABwAAAAgAAAAHAAAAQQAFAA0AAAAOAAAACwAAAAwAAAA9AAQABgAAAA8AAAAOAAAAPgADAAgAAAAPAAAAPQAEAAYAAAAWAAAACAAAAEEABQANAAAAGAAAABcAAAAMAAAAPQAEAAYAAAAZAAAAGAAAAD0ABAAGAAAAGwAAABoAAACEAAUABgAAAB0AAAAbAAAAHAAAAIAABQAGAAAAHgAAABkAAAAdAAAAQQAGAB8AAAAgAAAAEwAAABUAAAAWAAAAPgADACAAAAAeAAAA/QABADgAAQA='),
  BAD512: b64('AwIjBwAFAQALAAgALAAAAAAAAAARAAIAAQAAAAsABgABAAAAR0xTTC5zdGQuNDUwAAAAAA4AAwAAAAAAAQAAAA8ACQAFAAAABAAAAG1haW4AAAAACwAAAA0AAAASAAAAFwAAABAABgAEAAAAEQAAAAACAAABAAAAAQAAAAMAAwACAAAAwgEAAAUABAAEAAAAbWFpbgAAAAAFAAMACwAAAHMAAAAFAAgADQAAAGdsX0xvY2FsSW52b2NhdGlvbkluZGV4AAUAAwAQAAAAQgAAAAYABAAQAAAAAAAAAHYAAAAFAAMAEgAAAAAAAAAFAAgAFwAAAGdsX0dsb2JhbEludm9jYXRpb25JRAAAAEcABAANAAAACwAAAB0AAABHAAQADwAAAAYAAAAEAAAARwADABAAAAACAAAASAAFABAAAAAAAAAAIwAAAAAAAABHAAQAEgAAACEAAAAAAAAARwAEABIAAAAiAAAAAAAAAEcABAAXAAAACwAAABwAAABHAAQAKwAAAAsAAAAZAAAAEwACAAIAAAAhAAMAAwAAAAIAAAAWAAMABgAAACAAAAAVAAQABwAAACAAAAAAAAAAKwAEAAcAAAAIAAAAAAIAABwABAAJAAAABgAAAAgAAAAgAAQACgAAAAQAAAAJAAAAOwAEAAoAAAALAAAABAAAACAABAAMAAAAAQAAAAcAAAA7AAQADAAAAA0AAAABAAAAHQADAA8AAAAGAAAAHgADABAAAAAPAAAAIAAEABEAAAAMAAAAEAAAADsABAARAAAAEgAAAAwAAAAVAAQAEwAAACAAAAABAAAAKwAEABMAAAAUAAAAAAAAABcABAAVAAAABwAAAAMAAAAgAAQAFgAAAAEAAAAVAAAAOwAEABYAAAAXAAAAAQAAACsABAAHAAAAGAAAAAAAAAAgAAQAGwAAAAwAAAAGAAAAIAAEAB4AAAAEAAAABgAAACsABAAHAAAAIAAAAAIAAAArAAQABwAAACEAAAAIAQAAKwAEAAcAAAAkAAAA/wEAACsABAAHAAAAKgAAAAEAAAAsAAYAFQAAACsAAAAIAAAAKgAAACoAAAA2AAUAAgAAAAQAAAAAAAAAAwAAAPgAAgAFAAAAPQAEAAcAAAAOAAAADQAAAEEABQAMAAAAGQAAABcAAAAYAAAAPQAEAAcAAAAaAAAAGQAAAEEABgAbAAAAHAAAABIAAAAUAAAAGgAAAD0ABAAGAAAAHQAAABwAAABBAAUAHgAAAB8AAAALAAAADgAAAD4AAwAfAAAAHQAAAOAABAAgAAAAIAAAACEAAABBAAUADAAAACIAAAAXAAAAGAAAAD0ABAAHAAAAIwAAACIAAAA9AAQABwAAACUAAAANAAAAggAFAAcAAAAmAAAAJAAAACUAAABBAAUAHgAAACcAAAALAAAAJgAAAD0ABAAGAAAAKAAAACcAAABBAAYAGwAAACkAAAASAAAAFAAAACMAAAA+AAMAKQAAACgAAAD9AAEAOAABAA=='),
};

function packSpec(entries: [number, number, number, number?][]): Uint8Array {
  const out = new Uint8Array(4 + entries.length * 16);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, entries.length, true);
  let off = 4;
  for (const [id, size, lo, hi = 0] of entries) {
    dv.setUint32(off, id, true);
    dv.setUint32(off + 4, size, true);
    dv.setUint32(off + 8, lo >>> 0, true);
    dv.setUint32(off + 12, hi >>> 0, true);
    off += 16;
  }
  return out;
}

/** Minimal mock WebGPU implementation backed by real JS Uint8Array buffers for Node unit testing. */
function makeMockGpu(opts?: {
  onCreateCommandEncoder?: () => void;
  onRequestAdapter?: () => Promise<void>;
  onMapAsync?: (buf: { size: number; usage: number }) => Promise<void>;
  failPipelineAsync?: boolean;
  compilationErrors?: { type: string; lineNum: number; linePos: number; message: string }[];
}) {
  const createdBuffers: { data: Uint8Array; destroyed: boolean; size: number; usage: number }[] = [];
  const createdDevices: { destroyed: boolean }[] = [];
  const dispatches: { gx: number; gy: number; gz: number; indirect?: boolean; bgCount: number }[] = [];
  const writeBufferCalls: { dstSize: number; dstOff: number; byteLen: number }[] = [];
  const counts = {
    submits: 0,
    onSubmittedWorkDone: 0,
    createBindGroup: 0,
    getCompilationInfo: 0,
    createCommandEncoder: 0,
  };

  const limits = {
    maxBufferSize: 1024 * 1024 * 1024,
    maxStorageBufferBindingSize: 1024 * 1024 * 1024,
    maxUniformBufferBindingSize: 65536,
    maxBindGroups: 4,
    maxStorageBuffersPerShaderStage: 10,
    maxUniformBuffersPerShaderStage: 12,
    maxDynamicStorageBuffersPerPipelineLayout: 8,
    maxDynamicUniformBuffersPerPipelineLayout: 10,
    minStorageBufferOffsetAlignment: 256,
    minUniformBufferOffsetAlignment: 256,
    maxComputeWorkgroupStorageSize: 32768,
    maxComputeInvocationsPerWorkgroup: 256,
    maxComputeWorkgroupSizeX: 256,
    maxComputeWorkgroupSizeY: 256,
    maxComputeWorkgroupSizeZ: 64,
    maxComputeWorkgroupsPerDimension: 65535,
  };

  const makeBuffer = (desc: { size: number; usage: number }) => {
    const rec = { data: new Uint8Array(desc.size), destroyed: false, size: desc.size, usage: desc.usage };
    createdBuffers.push(rec);
    return {
      size: desc.size,
      usage: desc.usage,
      _rec: rec,
      mapAsync: async () => {
        if (opts?.onMapAsync) await opts.onMapAsync(rec);
      },
      getMappedRange: (off = 0, len = desc.size - off) => rec.data.buffer.slice(off, off + len),
      unmap: () => {},
      destroy: () => {
        rec.destroyed = true;
      },
    };
  };

  const adapter = {
    features: new Set(['subgroups']),
    info: { vendor: 'mock', architecture: 'sim', description: 'unit-gpu', subgroupMinSize: 4, subgroupMaxSize: 4, isFallbackAdapter: true },
    limits,
    requestDevice: async () => {
      const devRec = { destroyed: false };
      createdDevices.push(devRec);
      return {
        limits,
        lost: new Promise(() => {}),
        addEventListener: () => {},
        createBuffer: makeBuffer,
        createShaderModule: (d: { code: string }) => ({
          code: d.code,
          getCompilationInfo: async () => {
            counts.getCompilationInfo++;
            return { messages: opts?.compilationErrors ?? [] };
          },
        }),
        createBindGroupLayout: (d: unknown) => ({ d }),
        createPipelineLayout: (d: unknown) => ({ d }),
        createBindGroup: (d: unknown) => {
          counts.createBindGroup++;
          return { d };
        },
        createComputePipeline: (d: unknown) => ({ d }),
        createComputePipelineAsync: async (d: unknown) => {
          if (opts?.failPipelineAsync) throw new Error('mock pipeline compilation failed');
          return { d };
        },
        createCommandEncoder: () => {
          counts.createCommandEncoder++;
          opts?.onCreateCommandEncoder?.();
          const ops: (() => void)[] = [];
          return {
            copyBufferToBuffer: (src: ReturnType<typeof makeBuffer>, so: number, dst: ReturnType<typeof makeBuffer>, doff: number, sz: number) => {
              ops.push(() => dst._rec.data.set(src._rec.data.subarray(so, so + sz), doff));
            },
            clearBuffer: (dst: ReturnType<typeof makeBuffer>, doff = 0, sz = dst.size - doff) => {
              ops.push(() => dst._rec.data.fill(0, doff, doff + sz));
            },
            beginComputePass: () => {
              let bgCount = 0;
              return {
                setPipeline: () => {},
                setBindGroup: () => {
                  bgCount++;
                },
                dispatchWorkgroups: (gx: number, gy = 1, gz = 1) => {
                  ops.push(() => dispatches.push({ gx, gy, gz, bgCount }));
                },
                dispatchWorkgroupsIndirect: () => {
                  ops.push(() => dispatches.push({ gx: 1, gy: 1, gz: 1, indirect: true, bgCount }));
                },
                end: () => {},
              };
            },
            finish: () => ({ ops }),
          };
        },
        queue: {
          writeBuffer: (dst: ReturnType<typeof makeBuffer>, doff: number, src: ArrayBufferView | ArrayBuffer, srcOff = 0, sz?: number) => {
            const bytes = src instanceof ArrayBuffer ? new Uint8Array(src) : new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
            const slice = sz !== undefined ? bytes.subarray(srcOff, srcOff + sz) : bytes.subarray(srcOff);
            writeBufferCalls.push({ dstSize: dst.size, dstOff: doff, byteLen: slice.byteLength });
            dst._rec.data.set(slice, doff);
          },
          submit: (cmds: { ops: (() => void)[] }[]) => {
            counts.submits++;
            for (const c of cmds) for (const fn of c.ops) fn();
          },
          onSubmittedWorkDone: async () => {
            counts.onSubmittedWorkDone++;
          },
        },
        destroy: () => {
          devRec.destroyed = true;
        },
      };
    },
  };

  const gpu = {
    requestAdapter: async () => {
      if (opts?.onRequestAdapter) await opts.onRequestAdapter();
      return adapter;
    },
    wgslLanguageFeatures: new Set(['uniform_buffer_standard_layout']),
  } as unknown as GPU;

  return { gpu, createdBuffers, createdDevices, dispatches, writeBufferCalls, counts };
}

/** Harness that runs a real GpuSession + VulkanSession over a SharedArrayBuffer guest memory. */
function makeHarness(gpu: GPU | undefined, opts?: { now?: () => number; readbackPoolIdleMs?: number; bgCacheMax?: number }) {
  const sab = new SharedArrayBuffer(512 << 10);
  const u8 = new Uint8Array(sab);
  const i32 = new Int32Array(sab);
  const mem: ProcessMemory = {
    bytes: (ptr, len) => (ptr >= 0 && len >= 0 && ptr + len <= u8.byteLength ? u8.subarray(ptr, ptr + len) : null),
  };
  const ringErrors: { base: number; msg: string }[] = [];
  const logs: string[] = [];
  let vk: VulkanSession | null = null;
  let session!: GpuSession;
  const resumed: number[] = [];

  session = new GpuSession(
    {
      canvas: () => {
        throw new Error('unexpected canvas');
      },
      captured: () => {},
      ringError: (base, msg) => ringErrors.push({ base, msg }),
      log: (m) => logs.push(m),
      now: opts?.now ?? (() => performance.now()),
      vulkan: () => {
        vk = new VulkanSession(
          {
            gpu,
            loadNaga: async () => nagaWasmBytes.buffer.slice(nagaWasmBytes.byteOffset, nagaWasmBytes.byteOffset + nagaWasmBytes.byteLength),
            resume: (base) => {
              resumed.push(base);
              const ring = session.rings.get(base);
              if (ring && !ring.reader.lost) session.serve(ring);
            },
            log: (m) => logs.push(m),
            readbackPoolIdleMs: opts?.readbackPoolIdleMs,
            bgCacheMax: opts?.bgCacheMax,
          },
          mem,
        );
        return vk;
      },
    },
    mem,
  );

  // Place ring 0 at 0x10000 (64 KiB, size 32 KiB) and scratch guest data at 0x30000.
  const ringBase0 = 0x10000;
  const writer0 = new RingWriter(sab, ringBase0, 32 << 10);
  const reader0 = new RingReader(sab, ringBase0);
  const ring0 = session.addRing(reader0)!;

  const callOp = async (writer: RingWriter, ring: typeof ring0, op: number, args: number[]): Promise<number[]> => {
    const h = writer.base >>> 2;
    const prevReply = Atomics.load(i32, h + 3);
    writer.put(op, args);
    writer.ring();
    session.serve(ring);
    // Drain microtasks until async reply arrives or ring is marked LOST.
    for (let spin = 0; spin < 200; spin++) {
      if (Atomics.load(i32, h + STATE) === STATE_LOST) break;
      if (Atomics.load(i32, h + 3) !== prevReply) break;
      await new Promise((r) => setTimeout(r, 2));
    }
    const out: number[] = [];
    for (let k = 0; k < 8; k++) out.push(i32[h + RESULT + k]);
    return out;
  };

  return { sab, u8, i32, session, writer0, ring0, callOp, ringErrors, logs, resumed, getVk: () => vk };
}

describe('gpu-vulkan: NagaTranslator (src/gpu/naga.wasm)', () => {
  it('validates and translates compute SPIR-V shaders (vecadd, push+spec+ubo, q4_0 aliased + atomic sub32, subgroups, fold512)', async () => {
    const tr = await NagaTranslator.create(nagaWasmBytes);

    assert.equal(tr.validate(SPV.VECADD, VK_FEAT.SUBGROUPS).ok, true);
    const v = tr.toWgsl(SPV.VECADD, 'main', new Uint8Array(0), 0, 3, 256, 256, 4);
    assert.equal(v.ok, true);
    if (v.ok) {
      assert.deepEqual(v.meta.wg, [64, 1, 1]);
      assert.equal(v.meta.pcGroup, null);
      assert.equal(v.meta.bindings.length, 3);
      assert.deepEqual(
        v.meta.bindings.map((b) => b.kind),
        ['read-only-storage', 'read-only-storage', 'storage'],
      );
      assert.match(v.wgsl, /var<storage(?:, read)?>/);
      assert.match(v.wgsl, /var<storage, read_write>/);
    }

    // Push constants + specialization constants (local_size_x=32, TAPS=3, BIAS=2.0) + std140 uniform array
    const spec = packSpec([
      [0, 4, 32],
      [1, 4, 3],
      [2, 4, 0x40000000],
    ]);
    const ps = tr.toWgsl(SPV.PUSH_SPEC, 'main', spec, 0, 3, 256, 256, 4);
    assert.equal(ps.ok, true);
    if (ps.ok) {
      assert.deepEqual(ps.meta.wg, [32, 1, 1]);
      assert.equal(ps.meta.pcGroup, 3);
      assert.ok(ps.meta.pcSize >= 16);
      assert.match(ps.wgsl, /@group\(3\) @binding\(0\)/);
      assert.match(ps.wgsl, /_VkPcBuf/);
      assert.match(ps.wgsl, /_VkUbo_0_0/);
    }

    // Aliased q4_0 + sub-32-bit atomic CAS stores
    const q4 = tr.toWgsl(SPV.Q4, 'main', new Uint8Array(0), 0, 3, 256, 256, 4);
    assert.equal(q4.ok, true);
    if (q4.ok) {
      assert.match(q4.wgsl, /atomicCompareExchangeWeak/);
      assert.match(q4.wgsl, /unpack2x16float/);
      assert.match(q4.wgsl, /pack2x16float/);
    }

    // Subgroups: accepted with VK_FEAT.SUBGROUPS (emits enable subgroups;), rejected without it
    const sgOk = tr.toWgsl(SPV.SUBGROUP, 'main', new Uint8Array(0), VK_FEAT.SUBGROUPS, 3, 256, 256, 4);
    assert.equal(sgOk.ok, true);
    if (sgOk.ok) {
      assert.equal(sgOk.meta.usesSubgroups, true);
      assert.ok(sgOk.wgsl.startsWith('enable subgroups;\n'));
    }
    const sgNo = tr.toWgsl(SPV.SUBGROUP, 'main', new Uint8Array(0), 0, 3, 256, 256, 4);
    assert.equal(sgNo.ok, false);

    // Barrier-free local_size_x=512 folds to 256
    const f512 = tr.toWgsl(SPV.FOLD512, 'main', new Uint8Array(0), 0, 3, 256, 256, 4);
    assert.equal(f512.ok, true);
    if (f512.ok) {
      assert.deepEqual(f512.meta.wg, [256, 1, 1]);
      assert.deepEqual(f512.meta.virtWg, [512, 1, 1]);
    }

    // Barrier + workgroup shared memory local_size_x=512 coarsens lockstep to 256 (factor=2)
    const b512 = tr.toWgsl(SPV.BAD512, 'main', new Uint8Array(0), 0, 3, 256, 256, 4);
    assert.equal(b512.ok, true);
    if (b512.ok) {
      assert.deepEqual(b512.meta.wg, [256, 1, 1]);
      assert.deepEqual(b512.meta.virtWg, [512, 1, 1]);
      assert.match(b512.wgsl, /workgroupBarrier\(\)/);
    }

    // Unfoldable workgroups (factor > 8 for barrier shader, or subgroup shader over limit) are explicitly rejected
    const b512TooSmall = tr.toWgsl(SPV.BAD512, 'main', new Uint8Array(0), 0, 3, 32, 32, 4);
    assert.equal(b512TooSmall.ok, false);
    const sgOver = tr.toWgsl(SPV.SUBGROUP, 'main', new Uint8Array(0), VK_FEAT.SUBGROUPS, 3, 32, 32, 4);
    assert.equal(sgOver.ok, false);
  });

  it('rejects malformed SPIR-V and unsupported Float64 without crashing Wasm', async () => {
    const tr = await NagaTranslator.create(nagaWasmBytes);
    assert.equal(tr.validate(new Uint8Array(0), 0).ok, false);
    assert.equal(tr.validate(new Uint8Array([1, 2, 3, 4, 5]), 0).ok, false);
    assert.equal(tr.validate(new Uint8Array(24), 0).ok, false);
    assert.equal(tr.validate(SPV.BAD_F64, 0).ok, false);
    // Translator remains usable after errors.
    assert.equal(tr.validate(SPV.VECADD, 0).ok, true);
  });
});

describe('gpu-vulkan: VulkanSession protocol, bounds guards & resource cleanup', () => {
  it('returns 0 adapters cleanly when WebGPU is unavailable', async () => {
    const h = makeHarness(undefined);
    const hs = await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]);
    assert.equal(hs[0], VK_RESULT.SUCCESS);
    const en = await h.callOp(h.writer0, h.ring0, VK_OP.ENUMERATE_ADAPTER, [0x30000, VK_ADAPTER_INFO_BYTES]);
    assert.equal(en[0], VK_RESULT.SUCCESS);
    assert.equal(en[1], 0);
    const cd = await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]);
    assert.equal(cd[0], VK_RESULT.ERROR_INCOMPATIBLE_DRIVER);
    h.session.close();
  });

  it('executes full compute lifecycle and frees every GPUBuffer/GPUDevice on close()', async () => {
    const mock = makeMockGpu();
    const h = makeHarness(mock.gpu);
    assert.equal(isVulkan(VK_OP.HANDSHAKE), true);
    assert.equal(isVulkan(0x1000), false);

    // Handshake version mismatch then valid handshake
    const badVer = await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [999]);
    assert.equal(badVer[0], VK_RESULT.ERROR_INCOMPATIBLE_DRIVER);
    const hs = await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]);
    assert.equal(hs[0], VK_RESULT.SUCCESS);
    assert.equal(hs[1], VULKAN_PROTO_VERSION);

    // Enumerate adapter and check wire struct
    const en = await h.callOp(h.writer0, h.ring0, VK_OP.ENUMERATE_ADAPTER, [0x30000, VK_ADAPTER_INFO_BYTES]);
    assert.equal(en[0], VK_RESULT.SUCCESS);
    assert.equal(en[1], 1);
    assert.equal(en[2], VK_ADAPTER_INFO_BYTES);
    const infoDv = new DataView(h.sab, 0x30000, VK_ADAPTER_INFO_BYTES);
    assert.equal(infoDv.getUint32(0, true), VK_ADAPTER_INFO_BYTES);
    assert.equal(infoDv.getUint32(76, true), 256); // maxComputeWorkgroupSizeX
    const name = new TextDecoder().decode(h.u8.subarray(0x30000 + 96, 0x30000 + 160)).replace(/\0.*$/, '');
    assert.match(name, /^h5box \(WebGPU: mock unit-gpu\)$/);

    // Create device, allocate 2 buffers, upload (aligned + unaligned) & readback
    const cd = await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, VK_FEAT.SUBGROUPS, 0x30100, VK_ADAPTER_INFO_BYTES]);
    assert.equal(cd[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 512, 0, 1]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 512, 0, 0]))[0], VK_RESULT.SUCCESS);

    // Aligned upload of 16 bytes
    for (let i = 0; i < 16; i++) h.u8[0x31000 + i] = i + 1;
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_UPLOAD, [1, 10, 0, 0, 0x31000, 16]))[0], VK_RESULT.SUCCESS);
    // Unaligned upload of 5 bytes at offset 3
    h.u8.set([0xaa, 0xbb, 0xcc, 0xdd, 0xee], 0x31100);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_UPLOAD, [1, 10, 3, 0, 0x31100, 5]))[0], VK_RESULT.SUCCESS);
    // Readback 16 bytes -> verify [1,2,3, 0xaa,0xbb,0xcc,0xdd,0xee, 9..16]
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_READBACK, [1, 10, 0, 0, 0x31200, 16]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(
      Array.from(h.u8.subarray(0x31200, 0x31210)),
      [1, 2, 3, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 9, 10, 11, 12, 13, 14, 15, 16],
    );

    // Shader module + compute pipeline + queue submit (copy + dispatch + fence)
    h.u8.set(SPV.VECADD, 0x32000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_SHADER_MODULE, [1, 20, 0x32000, SPV.VECADD.length]))[0], VK_RESULT.SUCCESS);
    const payload = new Uint8Array(20);
    const pdv = new DataView(payload.buffer);
    pdv.setUint32(0, 4, true); // "main"
    payload.set(new TextEncoder().encode('main'), 16);
    h.u8.set(payload, 0x34000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_COMPUTE_PIPELINE, [1, 30, 20, 3, 0x34000, payload.length]))[0], VK_RESULT.SUCCESS);

    // Build command stream: COPY_BUFFER 10->11, BIND_PIPELINE 30, BIND_DESCRIPTOR_SET 0 (3 bindings), DISPATCH 1,1,1
    const stream = new Uint32Array([
      VK_CMD.COPY_BUFFER, 10, 10, 11, 0, 0, 0, 0, 16, 0,
      VK_CMD.BIND_PIPELINE, 3, 30,
      VK_CMD.BIND_DESCRIPTOR_SET, 4 + 3 * 7, 0, 3,
      0, 10, 0, 0, 256, 0, 0,
      1, 10, 256, 0, 256, 0, 0,
      2, 11, 0, 0, 256, 0, 0,
      VK_CMD.DISPATCH, 5, 1, 1, 1,
    ]);
    h.u8.set(new Uint8Array(stream.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 40, 0x35000, stream.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 40]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.GET_FENCE_STATUS, [1, 40]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.dispatches.length, 1);

    // Verify copyBufferToBuffer copied mem 10 -> mem 11
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_READBACK, [1, 11, 0, 0, 0x31300, 8]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x31300, 0x31308)), [1, 2, 3, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);

    // Simulate SIGKILL -> session.close() destroys EVERY GPUBuffer and GPUDevice!
    h.session.close();
    assert.deepEqual(h.getVk()!.stats(), { devices: 0, buffers: 0, ephemeral: 0, pendingRings: 0 });
    assert.ok(mock.createdDevices.every((d) => d.destroyed), 'all GPUDevices must be destroyed on close()');
    assert.ok(mock.createdBuffers.every((b) => b.destroyed), 'all GPUBuffers must be destroyed on close()');
  });

  it('rejects < 0x10000 pointers, OOB pointers, malformed SPIR-V, and isolates bad-op RingError to one ring', async () => {
    const mock = makeMockGpu();
    const h = makeHarness(mock.gpu);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 256, 0, 1]))[0], VK_RESULT.SUCCESS);

    // Guest pointer below VK_GUEST_MIN_ADDR (0x10000) and out-of-bounds must return VK_ERROR_OUT_OF_HOST_MEMORY, not crash!
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ENUMERATE_ADAPTER, [0x100, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.ERROR_OUT_OF_HOST_MEMORY);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_UPLOAD, [1, 10, 0, 0, 0x8000, 16]))[0], VK_RESULT.ERROR_OUT_OF_HOST_MEMORY);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_READBACK, [1, 10, 0, 0, 0x7ff00000, 16]))[0], VK_RESULT.ERROR_OUT_OF_HOST_MEMORY);

    // Malformed SPIR-V returns VK_ERROR_INVALID_SHADER_NV without dropping ring
    h.u8.set(new Uint8Array(24).fill(0x55), 0x32000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_SHADER_MODULE, [1, 99, 0x32000, 24]))[0], VK_RESULT.ERROR_INVALID_SHADER_NV);
    assert.equal(Atomics.load(h.i32, (h.writer0.base >>> 2) + STATE), STATE_OK);

    // Add a second ring (at 0x20000); trigger an unknown op on ring0 -> ring0 is lost, ring1 stays healthy!
    const ringBase1 = 0x20000;
    const writer1 = new RingWriter(h.sab, ringBase1, 32 << 10);
    const ring1 = h.session.addRing(new RingReader(h.sab, ringBase1))!;

    await h.callOp(h.writer0, h.ring0, 0x207f, [1, 2]);
    assert.equal(Atomics.load(h.i32, (h.writer0.base >>> 2) + STATE), STATE_LOST);
    assert.equal(h.ringErrors.length, 1);
    assert.equal(h.ringErrors[0].base, h.writer0.base);

    // Ring 1 still serves valid commands cleanly!
    assert.equal((await h.callOp(writer1, ring1, VK_OP.GET_FENCE_STATUS, [1, 123]))[0], VK_RESULT.SUCCESS);
    assert.equal(Atomics.load(h.i32, (ringBase1 >>> 2) + STATE), STATE_OK);
    h.session.close();
  });

  it('snapshots QUEUE_SUBMIT stream against shared-memory TOCTOU and rejects malformed word counts without hanging', async () => {
    let onEncoder = (): void => {};
    const mock = makeMockGpu({ onCreateCommandEncoder: () => onEncoder() });
    const h = makeHarness(mock.gpu);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 256, 0, 1]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 256, 0, 0]))[0], VK_RESULT.SUCCESS);

    const streamAddr = 0x35000;
    const validStream = new Uint32Array([VK_CMD.COPY_BUFFER, 10, 10, 11, 0, 0, 0, 0, 16, 0]);
    const sabWords = new Uint32Array(h.sab, streamAddr, 16);

    // Simulate a racing guest thread overwriting wc -> 0 between pass 1 (pre-scan) and pass 2 (encode).
    h.u8.set(new Uint8Array(validStream.buffer), streamAddr);
    let mutated = 0;
    onEncoder = () => {
      mutated++;
      sabWords[1] = 0;
    };
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 41, streamAddr, validStream.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal(mutated, 1);

    // Same TOCTOU race overwriting wc -> huge out-of-bounds word count between passes.
    h.u8.set(new Uint8Array(validStream.buffer), streamAddr);
    onEncoder = () => {
      mutated++;
      sabWords[1] = 0x7fffffff;
    };
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 42, streamAddr, validStream.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal(mutated, 2);
    onEncoder = () => {};

    // Malformed streams (wc = 0, wc = 1, wc OOB, truncated header, unaligned length) must return error without hang/throw.
    const badStreams: Uint8Array[] = [
      new Uint8Array(new Uint32Array([VK_CMD.PIPELINE_BARRIER, 0]).buffer),
      new Uint8Array(new Uint32Array([VK_CMD.PIPELINE_BARRIER, 1]).buffer),
      new Uint8Array(new Uint32Array([VK_CMD.COPY_BUFFER, 99, 10, 11]).buffer),
      new Uint8Array(new Uint32Array([VK_CMD.PIPELINE_BARRIER]).buffer),
      new Uint8Array([VK_CMD.PIPELINE_BARRIER, 0, 0, 0, 2, 0]),
    ];
    for (const bad of badStreams) {
      h.u8.set(bad, streamAddr);
      assert.equal(
        (await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 0, streamAddr, bad.byteLength]))[0],
        VK_RESULT.ERROR_INITIALIZATION_FAILED,
      );
      assert.equal(Atomics.load(h.i32, (h.writer0.base >>> 2) + STATE), STATE_OK);
    }
    h.session.close();
  });

  it('yields synchronous Vulkan commands at K18 deadline and skips reply/resume when a ring is marked lost', async () => {
    let clock = 0;
    const mock1 = makeMockGpu();
    const h1 = makeHarness(mock1.gpu, { now: () => (clock += 5) });
    assert.equal((await h1.callOp(h1.writer0, h1.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h1.callOp(h1.writer0, h1.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);

    // Queue 5 synchronous Vulkan commands and serve with a deadline that expires on the first command.
    for (let i = 0; i < 5; i++) h1.writer0.put(VK_OP.GET_FENCE_STATUS, [1, 100 + i]);
    h1.writer0.ring();
    const yieldsBefore = h1.session.yields;
    const served = h1.session.serve(h1.ring0, clock + 4);
    assert.equal(served, true);
    assert.equal(h1.session.yields, yieldsBefore + 1);
    assert.ok(h1.ring0.reader.pending() > 0, 'synchronous Vulkan flood must yield at deadline instead of draining the ring');
    h1.session.serve(h1.ring0, Infinity);
    assert.equal(h1.ring0.reader.pending(), 0);
    h1.session.close();

    // Verify runAsync() checks r.lost before answering/resuming when kernel marks ring lost mid-flight.
    let releaseAdapter!: () => void;
    const adapterGate = new Promise<void>((resolve) => {
      releaseAdapter = resolve;
    });
    const mock2 = makeMockGpu({ onRequestAdapter: () => adapterGate });
    const h2 = makeHarness(mock2.gpu);
    assert.equal((await h2.callOp(h2.writer0, h2.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);

    const hdr = h2.writer0.base >>> 2;
    const resumedBefore = h2.resumed.length;
    h2.writer0.put(VK_OP.ENUMERATE_ADAPTER, [0x30000, VK_ADAPTER_INFO_BYTES]);
    h2.writer0.ring();
    assert.equal(h2.session.serve(h2.ring0), false);
    assert.equal(h2.getVk()!.stats().pendingRings, 1);

    loseRing(h2.sab, h2.writer0.base);
    const replyAfterLose = Atomics.load(h2.i32, hdr + 3);
    h2.i32[hdr + RESULT] = 0x55aa1234;
    releaseAdapter();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(h2.getVk()!.stats().pendingRings, 0, 'pendingRings must be cleared even when ring is lost');
    assert.equal(Atomics.load(h2.i32, hdr + 3), replyAfterLose, 'must not write REPLY to a lost ring');
    assert.equal(h2.i32[hdr + RESULT], 0x55aa1234, 'must not overwrite RESULT on a lost ring');
    assert.equal(h2.resumed.length, resumedBefore, 'must not schedule resume() for a lost ring');
    h2.session.close();
  });

  it('fuses VK_CMD.READBACK into a single submit and reuses pooled MAP_READ buffers without collision', async () => {
    const mock = makeMockGpu();
    const h = makeHarness(mock.gpu, { readbackPoolIdleMs: 30 });
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 1024, 0, 1]))[0], VK_RESULT.SUCCESS);

    // Seed mem 10 with known bytes [0..63]
    for (let i = 0; i < 64; i++) h.u8[0x31000 + i] = (i * 3 + 7) & 0xff;
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_UPLOAD, [1, 10, 0, 0, 0x31000, 64]))[0], VK_RESULT.SUCCESS);

    // 1. Fused aligned + unaligned readback in a single QUEUE_SUBMIT (no extra onSubmittedWorkDone wait)
    const submitsBefore = mock.counts.submits;
    const workDoneBefore = mock.counts.onSubmittedWorkDone;
    const stream1 = new Uint32Array([VK_CMD.READBACK, 9, 10, 11, 3, 0, 0x32000, 13, 0]);
    h.u8.set(new Uint8Array(stream1.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 40, 0x35000, stream1.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 40]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.counts.submits - submitsBefore, 1, 'fused readback must execute in 1 submit');
    assert.equal(mock.counts.onSubmittedWorkDone - workDoneBefore, 0, 'tail READBACK must rely directly on mapAsync without redundant onSubmittedWorkDone');
    assert.deepEqual(Array.from(h.u8.subarray(0x32000, 0x3200d)), Array.from(h.u8.subarray(0x31003, 0x31010)));

    let cs = h.getVk()!.cacheStats();
    assert.equal(cs.rbPoolMisses, 1);
    assert.equal(cs.rbPoolHits, 0);
    assert.equal(cs.rbPoolIdle, 1);
    assert.equal(h.getVk()!.stats().ephemeral, 0);

    // 2. Subsequent fused readbacks and legacy BUFFER_READBACK reuse the pooled MAP_READ buffer
    const stream2 = new Uint32Array([VK_CMD.READBACK, 9, 10, 11, 0, 0, 0x32100, 64, 0]);
    h.u8.set(new Uint8Array(stream2.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 41, 0x35000, stream2.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 41]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x32100, 0x32140)), Array.from(h.u8.subarray(0x31000, 0x31040)));

    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_READBACK, [1, 10, 16, 0, 0x32200, 16]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x32200, 0x32210)), Array.from(h.u8.subarray(0x31010, 0x31020)));

    cs = h.getVk()!.cacheStats();
    assert.equal(cs.rbPoolMisses, 1, 'must reuse pooled MAP_READ buffer with 0 new allocations');
    assert.equal(cs.rbPoolHits, 2);
    assert.equal(cs.rbPoolIdle, 1);

    // 3. Idle eviction destroys the pooled buffer after readbackPoolIdleMs
    await new Promise((r) => setTimeout(r, 70));
    cs = h.getVk()!.cacheStats();
    assert.equal(cs.rbPoolIdle, 0, 'idle MAP_READ buffer must be evicted after timeout');
    assert.equal(cs.rbPoolBytes, 0);

    // 4. Rejects invalid guest pointer in VK_CMD.READBACK cleanly without losing ring
    const badStream = new Uint32Array([VK_CMD.READBACK, 9, 10, 11, 0, 0, 0x100, 16, 0]);
    h.u8.set(new Uint8Array(badStream.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 42, 0x35000, badStream.byteLength]))[0], VK_RESULT.ERROR_OUT_OF_HOST_MEMORY);
    assert.equal(Atomics.load(h.i32, (h.writer0.base >>> 2) + STATE), STATE_OK);

    h.session.close();
    assert.ok(mock.createdBuffers.every((b) => b.destroyed));
  });

  it('isolates concurrent multi-fence fused readbacks and aborts safely on FREE_MEMORY / loseRing / close()', async () => {
    const mapResolvers: (() => void)[] = [];
    const mock = makeMockGpu({
      onMapAsync: () =>
        new Promise<void>((resolve) => {
          mapResolvers.push(resolve);
        }),
    });
    const h = makeHarness(mock.gpu);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 512, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 512, 0, 1]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 12, 512, 0, 1]))[0], VK_RESULT.SUCCESS);

    h.u8.fill(0x11, 0x31000, 0x31020);
    h.u8.fill(0x22, 0x31020, 0x31040);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_UPLOAD, [1, 10, 0, 0, 0x31000, 64]))[0], VK_RESULT.SUCCESS);

    // Interleaved dual fences: both in-flight simultaneously must lease distinct staging slots
    const sA = new Uint32Array([VK_CMD.READBACK, 9, 10, 11, 0, 0, 0x32000, 32, 0]);
    const sB = new Uint32Array([VK_CMD.READBACK, 9, 10, 11, 32, 0, 0x32100, 32, 0]);
    h.u8.set(new Uint8Array(sA.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 50, 0x35000, sA.byteLength]))[0], VK_RESULT.SUCCESS);
    h.u8.set(new Uint8Array(sB.buffer), 0x35100);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 51, 0x35100, sB.byteLength]))[0], VK_RESULT.SUCCESS);

    assert.equal(mapResolvers.length, 2);
    assert.equal(h.getVk()!.cacheStats().rbPoolInFlight, 2);
    assert.equal(h.getVk()!.stats().ephemeral, 2);

    // Complete second submit first, then first submit -> neither overwrites the other
    mapResolvers.pop()!();
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 51]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x32100, 0x32120)), new Array(32).fill(0x22));
    mapResolvers.pop()!();
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 50]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x32000, 0x32020)), new Array(32).fill(0x11));
    assert.equal(h.getVk()!.stats().ephemeral, 0);
    assert.equal(h.getVk()!.cacheStats().rbPoolIdle, 2);

    // Abort Case A: synchronous FREE_MEMORY(sync=1) while fused readback is in flight must prevent SAB write
    h.u8.fill(0xcc, 0x32200, 0x32220);
    const sFree = new Uint32Array([VK_CMD.READBACK, 9, 10, 11, 0, 0, 0x32200, 32, 0]);
    h.u8.set(new Uint8Array(sFree.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 52, 0x35000, sFree.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.FREE_MEMORY, [1, 11, 1]))[0], VK_RESULT.SUCCESS);
    mapResolvers.pop()!();
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 52]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x32200, 0x32220)), new Array(32).fill(0xcc), 'must not write to freed memory shadow');
    assert.equal(h.getVk()!.stats().ephemeral, 0);

    // Abort Case B: loseRing() while fused readback is in flight must prevent SAB write
    h.u8.fill(0xdd, 0x32300, 0x32320);
    const sLose = new Uint32Array([VK_CMD.READBACK, 9, 10, 12, 0, 0, 0x32300, 32, 0]);
    h.u8.set(new Uint8Array(sLose.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 53, 0x35000, sLose.byteLength]))[0], VK_RESULT.SUCCESS);
    loseRing(h.sab, h.writer0.base);
    mapResolvers.pop()!();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(Array.from(h.u8.subarray(0x32300, 0x32320)), new Array(32).fill(0xdd), 'must not write after loseRing');
    assert.equal(h.getVk()!.stats().ephemeral, 0);

    // Abort Case C: close() destroys all pooled & in-flight buffers
    h.session.close();
    assert.deepEqual(h.getVk()!.stats(), { devices: 0, buffers: 0, ephemeral: 0, pendingRings: 0 });
    assert.ok(mock.createdBuffers.every((b) => b.destroyed));
  });

  it('executes prefix VK_CMD.DIRECT_UPLOAD via writeBuffer with 0 submits and enforces ordering & alignment guards', async () => {
    const mock = makeMockGpu();
    const h = makeHarness(mock.gpu);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 512, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 512, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 12, 512, 0, 1]))[0], VK_RESULT.SUCCESS);

    // Prepare guest staging payloads A (32 B) and B (32 B)
    for (let i = 0; i < 32; i++) {
      h.u8[0x31000 + i] = i + 1;
      h.u8[0x31020 + i] = 0xa0 + i;
    }

    // 1. Pure prefix DIRECT_UPLOAD submit: 0 createCommandEncoder, 0 queue.submit, 2 direct writeBuffer calls
    const encBefore = mock.counts.createCommandEncoder;
    const subBefore = mock.counts.submits;
    const wbBefore = mock.writeBufferCalls.length;
    const upStream = new Uint32Array([
      VK_CMD.DIRECT_UPLOAD, 8, 10, 0, 0, 0x31000, 32, 0,
      VK_CMD.DIRECT_UPLOAD, 8, 11, 16, 0, 0x31020, 32, 0,
    ]);
    h.u8.set(new Uint8Array(upStream.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 60, 0x35000, upStream.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 60]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.counts.createCommandEncoder - encBefore, 0, 'pure DIRECT_UPLOAD must not create a GPUCommandEncoder');
    assert.equal(mock.counts.submits - subBefore, 0, 'pure DIRECT_UPLOAD must not call queue.submit()');
    assert.equal(mock.writeBufferCalls.length - wbBefore, 2, 'must issue 2 direct queue.writeBuffer calls');

    // Read back mem 10[0..32) and mem 11[16..48) to confirm exact data landed on DEVICE_LOCAL buffers
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_READBACK, [1, 10, 0, 0, 0x32000, 32]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x32000, 0x32020)), Array.from(h.u8.subarray(0x31000, 0x31020)));
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.BUFFER_READBACK, [1, 11, 16, 0, 0x32100, 32]))[0], VK_RESULT.SUCCESS);
    assert.deepEqual(Array.from(h.u8.subarray(0x32100, 0x32120)), Array.from(h.u8.subarray(0x31020, 0x31040)));

    // 2. Mixed submit: prefix DIRECT_UPLOAD followed by COPY_BUFFER + READBACK runs writeBuffer before submit
    h.u8.fill(0x7e, 0x31100, 0x31110);
    const mixed = new Uint32Array([
      VK_CMD.DIRECT_UPLOAD, 8, 10, 64, 0, 0x31100, 16, 0,
      VK_CMD.COPY_BUFFER, 10, 10, 11, 64, 0, 64, 0, 16, 0,
      VK_CMD.READBACK, 9, 11, 12, 64, 0, 0x32200, 16, 0,
    ]);
    h.u8.set(new Uint8Array(mixed.buffer), 0x35000);
    const mixSub = mock.counts.submits;
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 61, 0x35000, mixed.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 61]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.counts.submits - mixSub, 1);
    assert.deepEqual(Array.from(h.u8.subarray(0x32200, 0x32210)), new Array(16).fill(0x7e));

    // 3. Ordering guard: DIRECT_UPLOAD after an encoder GPU action (COPY_BUFFER) must be rejected
    const outOfOrder = new Uint32Array([
      VK_CMD.COPY_BUFFER, 10, 10, 11, 0, 0, 0, 0, 16, 0,
      VK_CMD.DIRECT_UPLOAD, 8, 10, 0, 0, 0x31000, 16, 0,
    ]);
    h.u8.set(new Uint8Array(outOfOrder.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 62, 0x35000, outOfOrder.byteLength]))[0], VK_RESULT.ERROR_INITIALIZATION_FAILED);

    // 4. Alignment & pointer guards on DIRECT_UPLOAD
    const badAlignOff = new Uint32Array([VK_CMD.DIRECT_UPLOAD, 8, 10, 2, 0, 0x31000, 16, 0]);
    h.u8.set(new Uint8Array(badAlignOff.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 63, 0x35000, badAlignOff.byteLength]))[0], VK_RESULT.ERROR_INITIALIZATION_FAILED);

    const badAlignLen = new Uint32Array([VK_CMD.DIRECT_UPLOAD, 8, 10, 0, 0, 0x31000, 6, 0]);
    h.u8.set(new Uint8Array(badAlignLen.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 64, 0x35000, badAlignLen.byteLength]))[0], VK_RESULT.ERROR_INITIALIZATION_FAILED);

    const badPtr = new Uint32Array([VK_CMD.DIRECT_UPLOAD, 8, 10, 0, 0, 0x100, 16, 0]);
    h.u8.set(new Uint8Array(badPtr.buffer), 0x35000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 65, 0x35000, badPtr.byteLength]))[0], VK_RESULT.ERROR_OUT_OF_HOST_MEMORY);
    assert.equal(Atomics.load(h.i32, (h.writer0.base >>> 2) + STATE), STATE_OK);

    h.session.close();
    assert.ok(mock.createdBuffers.every((b) => b.destroyed));
  });

  it('caches GPUBindGroup with LRU eviction, invalidates on FREE_MEMORY / DESTROY_PIPELINE, and skips aliased scratch', async () => {
    const mock = makeMockGpu();
    const h = makeHarness(mock.gpu, { bgCacheMax: 2 });
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 12, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);

    h.u8.set(SPV.VECADD, 0x32000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_SHADER_MODULE, [1, 20, 0x32000, SPV.VECADD.length]))[0], VK_RESULT.SUCCESS);
    const payload = new Uint8Array(20);
    new DataView(payload.buffer).setUint32(0, 4, true);
    payload.set(new TextEncoder().encode('main'), 16);
    h.u8.set(payload, 0x34000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_COMPUTE_PIPELINE, [1, 30, 20, 3, 0x34000, payload.length]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.counts.getCompilationInfo, 0, 'successful pipeline creation must skip upfront getCompilationInfo()');

    const dispatchWith = async (fenceId: number, pipeId: number, mA: number, offA: number, mB: number, offB: number, mC: number, offC: number) => {
      const s = new Uint32Array([
        VK_CMD.BIND_PIPELINE, 3, pipeId,
        VK_CMD.BIND_DESCRIPTOR_SET, 4 + 3 * 7, 0, 3,
        0, mA, offA, 0, 256, 0, 0,
        1, mB, offB, 0, 256, 0, 0,
        2, mC, offC, 0, 256, 0, 0,
        VK_CMD.DISPATCH, 5, 1, 1, 1,
      ]);
      h.u8.set(new Uint8Array(s.buffer), 0x35000);
      assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, fenceId, 0x35000, s.byteLength]))[0], VK_RESULT.SUCCESS);
      assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, fenceId]))[0], VK_RESULT.SUCCESS);
    };

    // 1. Repeated dispatch with same bindings hits LRU cache (0 extra createBindGroup)
    await dispatchWith(70, 30, 10, 0, 10, 256, 11, 0); // key A -> miss
    await dispatchWith(71, 30, 10, 0, 10, 256, 11, 0); // key A -> hit
    await dispatchWith(72, 30, 10, 0, 10, 256, 11, 0); // key A -> hit
    assert.equal(mock.counts.createBindGroup, 1);
    assert.equal(h.getVk()!.cacheStats().bgCacheHits, 2);
    assert.equal(h.getVk()!.cacheStats().bgCacheMisses, 1);
    assert.equal(h.getVk()!.cacheStats().bgCacheSize, 1);

    // 2. LRU eviction with bgCacheMax = 2: insert B, touch A (B becomes LRU), insert C (evicts B), A still hits, B misses
    await dispatchWith(73, 30, 10, 0, 10, 512, 11, 0); // key B -> miss (cache: [A, B])
    await dispatchWith(74, 30, 10, 0, 10, 256, 11, 0); // key A -> hit  (cache: [B, A])
    await dispatchWith(75, 30, 10, 0, 10, 256, 12, 0); // key C -> miss, evicts B (cache: [A, C])
    assert.equal(h.getVk()!.cacheStats().bgCacheSize, 2);
    const bgBeforeCheck = mock.counts.createBindGroup;
    await dispatchWith(76, 30, 10, 0, 10, 256, 11, 0); // key A -> must still hit!
    assert.equal(mock.counts.createBindGroup, bgBeforeCheck);
    await dispatchWith(77, 30, 10, 0, 10, 512, 11, 0); // key B -> was evicted, must miss!
    assert.equal(mock.counts.createBindGroup, bgBeforeCheck + 1);

    // 3. FREE_MEMORY + same memId reallocation must NOT hit stale BindGroup
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.FREE_MEMORY, [1, 11, 1]))[0], VK_RESULT.SUCCESS);
    assert.equal(h.getVk()!.cacheStats().bgCacheSize, 0, 'FREE_MEMORY must evict all BindGroups referencing mem 11');
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);
    const bgBeforeReuse = mock.counts.createBindGroup;
    await dispatchWith(78, 30, 10, 0, 10, 256, 11, 0);
    assert.equal(mock.counts.createBindGroup, bgBeforeReuse + 1, 'reallocated memId must recreate BindGroup');

    // 4. DESTROY_PIPELINE + same pipeId recreation must NOT hit stale BindGroup
    h.writer0.put(VK_OP.DESTROY_PIPELINE, [1, 30]);
    h.writer0.ring();
    h.session.serve(h.ring0);
    assert.equal(h.getVk()!.cacheStats().bgCacheSize, 0, 'DESTROY_PIPELINE must evict BindGroups for that pipeline');
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_COMPUTE_PIPELINE, [1, 30, 20, 3, 0x34000, payload.length]))[0], VK_RESULT.SUCCESS);
    const bgBeforePipeReuse = mock.counts.createBindGroup;
    await dispatchWith(79, 30, 10, 0, 10, 256, 11, 0);
    assert.equal(mock.counts.createBindGroup, bgBeforePipeReuse + 1);

    // 5. Aliased binding (read-only-storage + storage on same memId 10) must bypass BindGroup cache
    const cacheSizeBeforeAlias = h.getVk()!.cacheStats().bgCacheSize;
    const bgBeforeAlias = mock.counts.createBindGroup;
    await dispatchWith(80, 30, 10, 0, 10, 256, 10, 512);
    await dispatchWith(81, 30, 10, 0, 10, 256, 10, 512);
    assert.equal(mock.counts.createBindGroup, bgBeforeAlias + 2, 'aliased scratch BindGroups must never be cached');
    assert.equal(h.getVk()!.cacheStats().bgCacheSize, cacheSizeBeforeAlias);

    h.session.close();
    assert.ok(mock.createdBuffers.every((b) => b.destroyed));
  });

  it('reuses persistent push-constant buffer & pcBg across submits, grows safely, and logs getCompilationInfo only on failure', async () => {
    const mock = makeMockGpu();
    const h = makeHarness(mock.gpu);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 10, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 11, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.ALLOC_MEMORY, [1, 12, 1024, 0, 0]))[0], VK_RESULT.SUCCESS);

    h.u8.set(SPV.PUSH_SPEC, 0x32000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_SHADER_MODULE, [1, 20, 0x32000, SPV.PUSH_SPEC.length]))[0], VK_RESULT.SUCCESS);
    const spec = packSpec([[0, 4, 32], [1, 4, 3], [2, 4, 0x40000000]]);
    const payload = new Uint8Array(20 + spec.length);
    const pdv = new DataView(payload.buffer);
    pdv.setUint32(0, 4, true);
    pdv.setUint32(4, spec.length, true);
    payload.set(new TextEncoder().encode('main'), 16);
    payload.set(spec, 20);
    h.u8.set(payload, 0x34000);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.CREATE_COMPUTE_PIPELINE, [1, 31, 20, 3, 0x34000, payload.length]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.counts.getCompilationInfo, 0);

    const makePcStream = (slots: number): Uint32Array => {
      const words: number[] = [
        VK_CMD.BIND_PIPELINE, 3, 31,
        VK_CMD.BIND_DESCRIPTOR_SET, 4 + 3 * 7, 0, 3,
        0, 10, 0, 0, 256, 0, 1,
        1, 11, 0, 0, 256, 0, 0,
        2, 12, 0, 0, 256, 0, 0,
      ];
      for (let i = 0; i < slots; i++) {
        words.push(VK_CMD.PUSH_CONSTANTS, 6, 0, 8, i + 1, 0x3f800000);
        words.push(VK_CMD.DISPATCH, 5, 1, 1, 1);
      }
      return new Uint32Array(words);
    };

    // First submit (1 slot): allocates 4096 B pcBuf + creates 4 BindGroups (group 0, empty spacer groups 1 & 2, pc group 3)
    const s1 = makePcStream(1);
    h.u8.set(new Uint8Array(s1.buffer), 0x35000);
    const bufsBefore = mock.createdBuffers.length;
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 90, 0x35000, s1.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 90]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.createdBuffers.length - bufsBefore, 1, 'allocates one persistent 4096 B pcBuf');
    assert.equal(h.getVk()!.cacheStats().pcBufBytes, 4096);
    assert.equal(mock.counts.createBindGroup, 4);

    // Second submit (2 slots <= 16): reuses pcBuf + cached group 0 + cached pcBg (0 new buffers, 0 new bind groups!)
    const s2 = makePcStream(2);
    h.u8.set(new Uint8Array(s2.buffer), 0x35000);
    const bufsBeforeS2 = mock.createdBuffers.length;
    const bgBeforeS2 = mock.counts.createBindGroup;
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 91, 0x35000, s2.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 91]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.createdBuffers.length, bufsBeforeS2, 'second submit must reuse persistent pcBuf');
    assert.equal(mock.counts.createBindGroup, bgBeforeS2, 'second submit must reuse both cached BindGroup and pcBg');

    // Third submit (20 slots = 5120 B > 4096 B): grows pcBuf to 8192 B, destroys old pcBuf, rebuilds pcBg once
    const s3 = makePcStream(20);
    h.u8.set(new Uint8Array(s3.buffer), 0x35000);
    const oldPcRec = mock.createdBuffers[mock.createdBuffers.length - 1];
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 92, 0x35000, s3.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 92]))[0], VK_RESULT.SUCCESS);
    assert.equal(h.getVk()!.cacheStats().pcBufBytes, 8192);
    assert.equal(oldPcRec.destroyed, true, 'old pcBuf must be destroyed after growth');
    assert.equal(mock.counts.createBindGroup, bgBeforeS2 + 1, 'pcBg rebuilt once for new pcBufGen');

    // Fourth submit (1 slot): reuses grown pcBuf & rebuilt pcBg with 0 new bind groups
    h.u8.set(new Uint8Array(s1.buffer), 0x35000);
    const bgBeforeS4 = mock.counts.createBindGroup;
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.QUEUE_SUBMIT, [1, 93, 0x35000, s1.byteLength]))[0], VK_RESULT.SUCCESS);
    assert.equal((await h.callOp(h.writer0, h.ring0, VK_OP.WAIT_FENCES, [1, 1, 0xffffffff, 0xffffffff, 1, 93]))[0], VK_RESULT.SUCCESS);
    assert.equal(mock.counts.createBindGroup, bgBeforeS4);

    h.session.close();
    assert.ok(mock.createdBuffers.every((b) => b.destroyed), 'close() must destroy persistent pcBuf');

    // Failure path: createComputePipelineAsync rejects -> lazily calls getCompilationInfo() and logs WGSL diagnostic
    const failMock = makeMockGpu({
      failPipelineAsync: true,
      compilationErrors: [{ type: 'error', lineNum: 7, linePos: 3, message: 'bad wgsl diagnostic' }],
    });
    const hf = makeHarness(failMock.gpu);
    assert.equal((await hf.callOp(hf.writer0, hf.ring0, VK_OP.HANDSHAKE, [VULKAN_PROTO_VERSION]))[0], VK_RESULT.SUCCESS);
    assert.equal((await hf.callOp(hf.writer0, hf.ring0, VK_OP.CREATE_DEVICE, [1, 0, 0x30000, VK_ADAPTER_INFO_BYTES]))[0], VK_RESULT.SUCCESS);
    hf.u8.set(SPV.VECADD, 0x32000);
    assert.equal((await hf.callOp(hf.writer0, hf.ring0, VK_OP.CREATE_SHADER_MODULE, [1, 20, 0x32000, SPV.VECADD.length]))[0], VK_RESULT.SUCCESS);
    const p2 = new Uint8Array(20);
    new DataView(p2.buffer).setUint32(0, 4, true);
    p2.set(new TextEncoder().encode('main'), 16);
    hf.u8.set(p2, 0x34000);
    assert.equal(
      (await hf.callOp(hf.writer0, hf.ring0, VK_OP.CREATE_COMPUTE_PIPELINE, [1, 32, 20, 3, 0x34000, p2.length]))[0],
      VK_RESULT.ERROR_INVALID_SHADER_NV,
    );
    assert.equal(failMock.counts.getCompilationInfo, 1, 'must query getCompilationInfo() lazily on pipeline creation failure');
    assert.ok(hf.logs.some((l) => l.includes('7:3 bad wgsl diagnostic')), 'must log WGSL compilation error details');
    hf.session.close();
  });
});

describe('gpu-vulkan: AArch64 GPU_IOC_RING (0x4802) ioctl LOW address guard', () => {
  it('rejects ring base < 0x10000 or >= 2^32 with -EFAULT and forwards valid addresses', () => {
    const raw = new ArrayBuffer(256 << 10);
    const dv = new DataView(raw);
    const u8 = new Uint8Array(raw);
    let forwarded: number[] | null = null;
    const host = {
      mem: {
        u8: () => u8,
        u32: (a: number) => dv.getUint32(a, true),
        i32: (a: number) => dv.getInt32(a, true),
        u16: (a: number) => dv.getUint16(a, true),
        u64: (a: number) => dv.getBigUint64(a, true),
        w8: (a: number, v: number) => { u8[a] = v; },
        w16: (a: number, v: number) => dv.setUint16(a, v, true),
        w32: (a: number, v: number) => dv.setUint32(a, v, true),
        w64: (a: number, v: bigint) => dv.setBigUint64(a, v, true),
        write: (a: number, src: Uint8Array) => u8.set(src, a),
        bytes: (a: number, n: number) => u8.subarray(a, a + n),
      },
      sys: { call: () => 0 },
      scratch: 0x1000,
      clone: () => -E.NOSYS,
      brk: () => 0,
      sigreturn: () => {},
      altStack: () => ({ sp: 0, flags: 2, size: 0 }),
      codeChanged: () => {},
      codeMapped: () => {},
    } as unknown as Arm64SyscallHost;

    const dispatch = createArm64Syscalls(host, {
      SYS_ioctl: (fd: number, req: number, arg: number) => {
        forwarded = [fd, req, arg];
        return 0;
      },
    });

    const NR_IOCTL = 29;
    assert.equal(dispatch(NR_IOCTL, [3, GPU_IOC_RING, 0, 0, 0, 0]), -E.FAULT);
    assert.equal(dispatch(NR_IOCTL, [3, GPU_IOC_RING, 0x1000, 0, 0, 0]), -E.FAULT);
    assert.equal(dispatch(NR_IOCTL, [3, GPU_IOC_RING, VK_GUEST_MIN_ADDR - 4, 0, 0, 0]), -E.FAULT);
    assert.equal(dispatch(NR_IOCTL, [3, GPU_IOC_RING, 0x100000000, 0, 0, 0]), -E.FAULT);
    assert.equal(forwarded, null);

    assert.equal(dispatch(NR_IOCTL, [3, GPU_IOC_RING, 0x20000, 0, 0, 0]), 0);
    assert.deepEqual(forwarded, [3, GPU_IOC_RING, 0x20000]);
  });
});
