// Vulkan-on-WebGPU wire protocol constants shared between the GPU worker (vulkan.ts, session.ts) and the
// AArch64 Vulkan ICD (tools/toolchain/vulkan/icd/h5vk_proto.h). All fields are fixed-width little-endian u32/u64.

/** Ring command op range reserved for Vulkan (0x2000..0x207f Compute/Headless, 0x2080..0x20ff Phase 2 Graphics/WSI). */
export const VK_OP_BASE = 0x2000;
export const VK_OP_END = 0x2100;

/** Whether ring command `op` belongs to the Vulkan session. */
export const isVulkan = (op: number): boolean => op >= VK_OP_BASE && op < VK_OP_END;

export const VULKAN_PROTO_VERSION = 1;

/** Ring command opcodes (must stay in sync with tools/toolchain/vulkan/icd/h5vk_proto.h). */
export const VK_OP = {
  HANDSHAKE: 0x2000,
  ENUMERATE_ADAPTER: 0x2001,
  CREATE_DEVICE: 0x2002,
  DESTROY_DEVICE: 0x2003,
  ALLOC_MEMORY: 0x2004,
  FREE_MEMORY: 0x2005,
  BUFFER_UPLOAD: 0x2006,
  BUFFER_READBACK: 0x2007,
  CREATE_SHADER_MODULE: 0x2008,
  DESTROY_SHADER_MODULE: 0x2009,
  CREATE_COMPUTE_PIPELINE: 0x200a,
  DESTROY_PIPELINE: 0x200b,
  QUEUE_SUBMIT: 0x200c,
  WAIT_FENCES: 0x200d,
  GET_FENCE_STATUS: 0x200e,
  RESET_FENCES: 0x200f,
  DESTROY_FENCE: 0x2010,
  QUEUE_WAIT_IDLE: 0x2011,
  DEVICE_WAIT_IDLE: 0x2012,
} as const;

/** Command-stream opcodes inside VK_OP.QUEUE_SUBMIT payload. */
export const VK_CMD = {
  BIND_PIPELINE: 1,
  BIND_DESCRIPTOR_SET: 2,
  PUSH_CONSTANTS: 3,
  DISPATCH: 4,
  DISPATCH_INDIRECT: 5,
  COPY_BUFFER: 6,
  FILL_BUFFER: 7,
  UPDATE_BUFFER: 8,
  PIPELINE_BARRIER: 9,
  READBACK: 10,
  DIRECT_UPLOAD: 11,
} as const;

/** Vulkan VkResult codes returned across the ring. */
export const VK_RESULT = {
  SUCCESS: 0,
  NOT_READY: 1,
  TIMEOUT: 2,
  ERROR_OUT_OF_HOST_MEMORY: -1,
  ERROR_OUT_OF_DEVICE_MEMORY: -2,
  ERROR_INITIALIZATION_FAILED: -3,
  ERROR_DEVICE_LOST: -4,
  ERROR_MEMORY_MAP_FAILED: -5,
  ERROR_EXTENSION_NOT_PRESENT: -7,
  ERROR_FEATURE_NOT_PRESENT: -8,
  ERROR_INCOMPATIBLE_DRIVER: -9,
  ERROR_TOO_MANY_OBJECTS: -10,
  ERROR_INVALID_SHADER_NV: -1000012000,
} as const;

/** Host feature capability bits exchanged in VkAdapterInfoWire.featureFlags and naga-wasm flags. */
export const VK_FEAT = {
  SUBGROUPS: 1 << 0,
  SHADER_F16: 1 << 1,
  UNIFORM_STD_LAYOUT: 1 << 2,
  TIMESTAMP_QUERY: 1 << 3,
  FALLBACK_ADAPTER: 1 << 4,
} as const;

/** Fixed byte size of the adapter/device info wire struct written by ENUMERATE_ADAPTER and CREATE_DEVICE. */
export const VK_ADAPTER_INFO_BYTES = 192;

/** Maximum chunk size for single buffer upload / readback staging transfer (16 MiB). */
export const VK_TRANSFER_CHUNK_BYTES = 16 << 20;

/** Maximum single/total fused readback size kept in the MAP_READ staging pool (64 MiB). */
export const VK_MAX_FUSED_READBACK_BYTES = 64 << 20;

/** Maximum number of VK_CMD.READBACK commands allowed in a single QUEUE_SUBMIT. */
export const VK_MAX_FUSED_READBACK_COUNT = 64;

/** Maximum concurrent in-flight pooled readback bytes / count per device. */
export const VK_MAX_INFLIGHT_READBACK_BYTES = 128 << 20;
export const VK_MAX_INFLIGHT_READBACK_COUNT = 64;

/** Maximum single queue.writeBuffer chunk size for direct & buffer uploads (64 MiB). */
export const VK_UPLOAD_CHUNK_BYTES = 64 << 20;

/** Maximum total VK_CMD.DIRECT_UPLOAD bytes / count allowed in a single QUEUE_SUBMIT (256 MiB / 256). */
export const VK_MAX_DIRECT_UPLOAD_BYTES = 256 << 20;
export const VK_MAX_DIRECT_UPLOAD_COUNT = 256;

/** Maximum byte length of a single VK_OP.BUFFER_UPLOAD ring command (256 MiB). */
export const VK_MAX_UPLOAD_OP_BYTES = 256 << 20;

/** Maximum command-stream byte length in a single VK_OP.QUEUE_SUBMIT (16 MiB). */
export const VK_MAX_SUBMIT_STREAM_BYTES = 16 << 20;

/** Maximum inline VK_CMD.UPDATE_BUFFER total bytes per QUEUE_SUBMIT (16 MiB). */
export const VK_MAX_UPDATE_BYTES_PER_SUBMIT = 16 << 20;

/** Maximum distinct 256-byte push-constant slots per QUEUE_SUBMIT (16384 -> 4 MiB). */
export const VK_MAX_PC_SLOTS_PER_SUBMIT = 16384;

/** Maximum simultaneous logical VkDevice instances per VulkanSession. */
export const VK_MAX_DEVICES = 8;

/** Minimum valid guest address for AArch64 processes (matches src/arm64/syscalls.ts LOW). */
export const VK_GUEST_MIN_ADDR = 0x10000;
