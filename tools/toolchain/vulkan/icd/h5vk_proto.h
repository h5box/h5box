/*
 * Wire protocol shared between libvulkan_h5box.so (AArch64 ICD) and src/gpu/vulkan.ts (GPU worker).
 * All cross-process fields are explicit little-endian fixed-width integers (no pointer-size assumptions).
 *
 * SPDX-License-Identifier: Apache-2.0 OR MIT
 */
#ifndef H5VK_PROTO_H
#define H5VK_PROTO_H

#include <stdint.h>
#include <stddef.h>

/* /dev/gpu ioctls (src/gpu/protocol.ts). */
#define H5_GPU_IOC_CONNECT 0x4801u
#define H5_GPU_IOC_RING    0x4802u
#define H5_GPU_API_WEBGPU  1u

/* Command ring header layout (src/gpu/ring.ts). */
#define H5_RING_MAGIC        0x52473548u /* 'H5GR' */
#define H5_RING_VERSION      1u
#define H5_RING_HEADER_BYTES 64u
#define H5_RING_PAD          0u
#define H5_RING_MAX_WORDS    0xffffu
#define H5_RING_STATE_OK     0u
#define H5_RING_STATE_LOST   1u
#define H5_OP_CLOSE_RING     9u

#define H5_W_HEAD    0
#define H5_W_TAIL    1
#define H5_W_BELL    2
#define H5_W_REPLY   3
#define H5_W_SIZE    4
#define H5_W_STATE   5
#define H5_W_MAGIC   6
#define H5_W_VERSION 7
#define H5_W_RESULT  8

/* Vulkan wire protocol constants (src/gpu/vulkan-ops.ts). */
#define H5VK_PROTO_VERSION 1u
#define H5VK_GUEST_MIN_ADDR 0x10000ull

#define H5VK_OP_HANDSHAKE               0x2000u
#define H5VK_OP_ENUMERATE_ADAPTER       0x2001u
#define H5VK_OP_CREATE_DEVICE           0x2002u
#define H5VK_OP_DESTROY_DEVICE          0x2003u
#define H5VK_OP_ALLOC_MEMORY            0x2004u
#define H5VK_OP_FREE_MEMORY             0x2005u
#define H5VK_OP_BUFFER_UPLOAD           0x2006u
#define H5VK_OP_BUFFER_READBACK         0x2007u
#define H5VK_OP_CREATE_SHADER_MODULE    0x2008u
#define H5VK_OP_DESTROY_SHADER_MODULE   0x2009u
#define H5VK_OP_CREATE_COMPUTE_PIPELINE 0x200au
#define H5VK_OP_DESTROY_PIPELINE        0x200bu
#define H5VK_OP_QUEUE_SUBMIT            0x200cu
#define H5VK_OP_WAIT_FENCES             0x200du
#define H5VK_OP_GET_FENCE_STATUS        0x200eu
#define H5VK_OP_RESET_FENCES            0x200fu
#define H5VK_OP_DESTROY_FENCE           0x2010u
#define H5VK_OP_QUEUE_WAIT_IDLE         0x2011u
#define H5VK_OP_DEVICE_WAIT_IDLE        0x2012u

/* Command-stream opcodes inside H5VK_OP_QUEUE_SUBMIT payload. */
#define H5VK_CMD_BIND_PIPELINE       1u
#define H5VK_CMD_BIND_DESCRIPTOR_SET 2u
#define H5VK_CMD_PUSH_CONSTANTS      3u
#define H5VK_CMD_DISPATCH            4u
#define H5VK_CMD_DISPATCH_INDIRECT   5u
#define H5VK_CMD_COPY_BUFFER         6u
#define H5VK_CMD_FILL_BUFFER         7u
#define H5VK_CMD_UPDATE_BUFFER       8u
#define H5VK_CMD_PIPELINE_BARRIER    9u
#define H5VK_CMD_READBACK            10u
#define H5VK_CMD_DIRECT_UPLOAD       11u

/* Per-submit & device in-flight budget constants (must match src/gpu/vulkan-ops.ts & src/gpu/vulkan.ts). */
#define H5VK_MAX_FUSED_READBACK_BYTES    (64u << 20)
#define H5VK_MAX_FUSED_READBACK_COUNT    64u
#define H5VK_MAX_INFLIGHT_READBACK_BYTES (128u << 20)
#define H5VK_MAX_INFLIGHT_READBACK_COUNT 64u
#define H5VK_READBACK_POOL_MIN_BYTES     4096u
#define H5VK_MAX_DIRECT_UPLOAD_BYTES     (256u << 20)
#define H5VK_MAX_DIRECT_UPLOAD_COUNT     256u

/* Feature bits matching VK_FEAT in src/gpu/vulkan-ops.ts. */
#define H5VK_FEAT_SUBGROUPS          (1u << 0)
#define H5VK_FEAT_SHADER_F16         (1u << 1)
#define H5VK_FEAT_UNIFORM_STD_LAYOUT (1u << 2)
#define H5VK_FEAT_TIMESTAMP_QUERY    (1u << 3)
#define H5VK_FEAT_FALLBACK_ADAPTER   (1u << 4)

/* Fixed-width 192-byte adapter / device capabilities wire struct. */
typedef struct H5VkAdapterInfoWire {
    uint32_t structSize;
    uint32_t featureFlags;
    uint32_t subgroupMinSize;
    uint32_t subgroupMaxSize;
    uint64_t maxBufferSize;
    uint64_t maxStorageBufferBindingSize;
    uint64_t maxUniformBufferBindingSize;
    uint32_t maxBindGroups;
    uint32_t maxStorageBuffersPerShaderStage;
    uint32_t maxUniformBuffersPerShaderStage;
    uint32_t maxDynamicStorageBuffersPerPipelineLayout;
    uint32_t maxDynamicUniformBuffersPerPipelineLayout;
    uint32_t minStorageBufferOffsetAlignment;
    uint32_t minUniformBufferOffsetAlignment;
    uint32_t maxComputeWorkgroupStorageSize;
    uint32_t maxComputeInvocationsPerWorkgroup;
    uint32_t maxComputeWorkgroupSizeX;
    uint32_t maxComputeWorkgroupSizeY;
    uint32_t maxComputeWorkgroupSizeZ;
    uint32_t maxComputeWorkgroupsPerDimension;
    uint32_t reserved0;
    char deviceName[64];
    char vendorName[32];
} H5VkAdapterInfoWire;

_Static_assert(sizeof(H5VkAdapterInfoWire) == 192, "H5VkAdapterInfoWire must be 192 bytes");

/* Ring client interface (h5vk_ring.c). */
int h5vk_ring_connect(void);
int h5vk_ring_call(uint32_t op, const uint32_t *args, uint32_t nargs, uint32_t out_res[8]);
int h5vk_ring_send(uint32_t op, const uint32_t *args, uint32_t nargs);
uint32_t h5vk_guest_ptr(const void *p);

#endif /* H5VK_PROTO_H */
