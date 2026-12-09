/*
 * h5box Vulkan 1.1/1.2 Compute + Headless ICD (libvulkan_h5box.so) for AArch64 Linux.
 * Discovered by standard Vulkan Loader (libvulkan1) via /usr/share/vulkan/icd.d/h5box_icd.json.
 * Translates Vulkan compute commands over /dev/gpu shared-memory ring to h5box's GPU worker (src/gpu/vulkan.ts).
 *
 * SPDX-License-Identifier: Apache-2.0 OR MIT
 */
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>

#define VK_NO_PROTOTYPES
#include <vulkan/vk_icd.h>
#include <vulkan/vulkan.h>

#include "h5vk_proto.h"

#define H5VK_EXPORT __attribute__((visibility("default")))
#define H5VK_API_VERSION VK_MAKE_API_VERSION(0, 1, 2, 0)
#define H5VK_DRIVER_VERSION VK_MAKE_VERSION(0, 1, 0)
#define H5VK_MAX_SETS 4u
#define H5VK_MAX_PC_BYTES 256u

static uint32_t g_next_id = 1;
static inline uint32_t next_id(void) {
    uint32_t id = __atomic_fetch_add(&g_next_id, 1u, __ATOMIC_RELAXED);
    return id ? id : __atomic_fetch_add(&g_next_id, 1u, __ATOMIC_RELAXED);
}

static inline uint32_t lo32(uint64_t v) { return (uint32_t)(v & 0xffffffffull); }
static inline uint32_t hi32(uint64_t v) { return (uint32_t)(v >> 32); }
static inline uint64_t align_up64(uint64_t v, uint64_t a) { return (v + a - 1ull) & ~(a - 1ull); }

/* Supported instance extensions (core in 1.1/1.2, kept for loaders & vulkaninfo). */
static const VkExtensionProperties g_instance_exts[] = {
    { VK_KHR_GET_PHYSICAL_DEVICE_PROPERTIES_2_EXTENSION_NAME, VK_KHR_GET_PHYSICAL_DEVICE_PROPERTIES_2_SPEC_VERSION },
    { VK_KHR_DEVICE_GROUP_CREATION_EXTENSION_NAME, VK_KHR_DEVICE_GROUP_CREATION_SPEC_VERSION },
    { VK_KHR_EXTERNAL_MEMORY_CAPABILITIES_EXTENSION_NAME, VK_KHR_EXTERNAL_MEMORY_CAPABILITIES_SPEC_VERSION },
    { VK_KHR_EXTERNAL_SEMAPHORE_CAPABILITIES_EXTENSION_NAME, VK_KHR_EXTERNAL_SEMAPHORE_CAPABILITIES_SPEC_VERSION },
};

/* Supported compute/headless device extensions. */
static const VkExtensionProperties g_device_exts[] = {
    { VK_KHR_16BIT_STORAGE_EXTENSION_NAME, VK_KHR_16BIT_STORAGE_SPEC_VERSION },
    { VK_KHR_8BIT_STORAGE_EXTENSION_NAME, VK_KHR_8BIT_STORAGE_SPEC_VERSION },
    { VK_KHR_STORAGE_BUFFER_STORAGE_CLASS_EXTENSION_NAME, VK_KHR_STORAGE_BUFFER_STORAGE_CLASS_SPEC_VERSION },
    { VK_KHR_SHADER_FLOAT16_INT8_EXTENSION_NAME, VK_KHR_SHADER_FLOAT16_INT8_SPEC_VERSION },
    { VK_KHR_MAINTENANCE1_EXTENSION_NAME, VK_KHR_MAINTENANCE1_SPEC_VERSION },
    { VK_KHR_MAINTENANCE2_EXTENSION_NAME, VK_KHR_MAINTENANCE2_SPEC_VERSION },
    { VK_KHR_MAINTENANCE3_EXTENSION_NAME, VK_KHR_MAINTENANCE3_SPEC_VERSION },
    { VK_KHR_DRIVER_PROPERTIES_EXTENSION_NAME, VK_KHR_DRIVER_PROPERTIES_SPEC_VERSION },
    { VK_KHR_TIMELINE_SEMAPHORE_EXTENSION_NAME, VK_KHR_TIMELINE_SEMAPHORE_SPEC_VERSION },
    { VK_EXT_SCALAR_BLOCK_LAYOUT_EXTENSION_NAME, VK_EXT_SCALAR_BLOCK_LAYOUT_SPEC_VERSION },
    { VK_EXT_HOST_QUERY_RESET_EXTENSION_NAME, VK_EXT_HOST_QUERY_RESET_SPEC_VERSION },
};

/* Forward declarations of object structs. */
typedef struct H5Instance H5Instance;
typedef struct H5PhysicalDevice H5PhysicalDevice;
typedef struct H5Device H5Device;
typedef struct H5Queue H5Queue;
typedef struct H5DeviceMemory H5DeviceMemory;
typedef struct H5Buffer H5Buffer;
typedef struct H5BufferView H5BufferView;
typedef struct H5ShaderModule H5ShaderModule;
typedef struct H5DescriptorSetLayout H5DescriptorSetLayout;
typedef struct H5PipelineLayout H5PipelineLayout;
typedef struct H5DescriptorPool H5DescriptorPool;
typedef struct H5DescriptorSet H5DescriptorSet;
typedef struct H5PipelineCache H5PipelineCache;
typedef struct H5Pipeline H5Pipeline;
typedef struct H5CommandPool H5CommandPool;
typedef struct H5CommandBuffer H5CommandBuffer;
typedef struct H5Fence H5Fence;
typedef struct H5Semaphore H5Semaphore;
typedef struct H5Event H5Event;
typedef struct H5QueryPool H5QueryPool;

struct H5PhysicalDevice {
    VK_LOADER_DATA loader_data;
    H5Instance *inst;
    H5VkAdapterInfoWire info;
};

struct H5Instance {
    VK_LOADER_DATA loader_data;
    uint32_t api_version;
    int probed;
    int has_phys;
    H5PhysicalDevice phys;
};

struct H5Queue {
    VK_LOADER_DATA loader_data;
    H5Device *dev;
    uint32_t family;
    uint32_t index;
};

typedef struct H5PendingReadback {
    H5DeviceMemory *mem;
    uint64_t offset;
    uint64_t size;
    uint64_t submit_seq;
    int has_sync;
} H5PendingReadback;

typedef struct H5InflightFused {
    H5DeviceMemory *mem;
    uint64_t submit_seq;
} H5InflightFused;

typedef struct H5InflightRbSubmit {
    uint64_t submit_seq;
    uint32_t count;
    uint64_t alloc_bytes;
} H5InflightRbSubmit;

typedef struct H5MemInterval {
    uint64_t lo;
    uint64_t hi;
} H5MemInterval;

typedef struct H5SynthFence {
    uint32_t id;
    uint32_t refs;
} H5SynthFence;

typedef struct H5SemPending {
    uint64_t target_value;
    uint32_t fence_id;
    H5SynthFence *synth_fence;
    uint64_t gpu_seq;
} H5SemPending;

struct H5Device {
    VK_LOADER_DATA loader_data;
    H5PhysicalDevice *phys;
    uint32_t id;
    H5VkAdapterInfoWire info;
    H5Queue queue;
    pthread_mutex_t mu;
    uint64_t submit_seq;
    uint64_t idle_gen;
    H5PendingReadback *readbacks;
    size_t readbacks_len;
    size_t readbacks_cap;
    H5InflightFused *inflight_fused;
    size_t inflight_fused_len;
    size_t inflight_fused_cap;
    H5InflightRbSubmit *inflight_rb_submits;
    size_t inflight_rb_submits_len;
    size_t inflight_rb_submits_cap;
    uint32_t inflight_rb_count;
    uint64_t inflight_rb_bytes;
    uint32_t inflight_rb_oom_count;
    uint64_t inflight_rb_oom_bytes;
    int lost;
};

struct H5DeviceMemory {
    H5Device *dev;
    uint32_t id;
    uint32_t mem_type;
    uint64_t size;
    uint64_t aligned_size;
    uint8_t *shadow; /* mmap'd guest shadow memory for mem_type == 1 (HOST_VISIBLE | HOST_COHERENT) */
    int mapped;
    uint64_t map_off;
    uint64_t map_size;
    int has_gpu_dirty;
    uint64_t gpu_dirty_lo;
    uint64_t gpu_dirty_hi;
    uint32_t inflight_fused_count; /* exact count of in-flight fused readback submits targeting shadow */
    uint64_t fused_sticky_gen;     /* non-zero == dev->idle_gen if OOM forced conservative sync */
    H5MemInterval *stale_ranges;   /* exact disjoint intervals where shadow is newer than GPU mem->buf */
    size_t stale_len;
    size_t stale_cap;
    int freed;
};

struct H5Buffer {
    H5Device *dev;
    uint64_t size;
    VkBufferUsageFlags usage;
    H5DeviceMemory *mem;
    uint64_t mem_offset;
};

struct H5BufferView {
    H5Buffer *buf;
    VkFormat format;
    uint64_t offset;
    uint64_t range;
};

struct H5ShaderModule {
    H5Device *dev;
    uint32_t id;
};

typedef struct H5SetBindingLayout {
    uint32_t binding;
    VkDescriptorType type;
    uint32_t count;
    int is_dynamic;
} H5SetBindingLayout;

struct H5DescriptorSetLayout {
    uint32_t binding_count;
    H5SetBindingLayout *bindings;
    uint32_t dyn_count;
    uint32_t *dyn_bindings; /* binding indices sorted ascending (Vulkan dynamic offset order) */
};

struct H5PipelineLayout {
    uint32_t set_count;
    H5DescriptorSetLayout *sets[H5VK_MAX_SETS];
    uint32_t pc_size;
};

typedef struct H5DescEntry {
    uint32_t binding;
    VkDescriptorType type;
    H5Buffer *buf;
    uint64_t offset;
    uint64_t range;
} H5DescEntry;

struct H5DescriptorSet {
    H5DescriptorPool *pool;
    uint32_t entry_count;
    H5DescEntry *entries;
    uint32_t dyn_count;
    uint32_t *dyn_bindings;
};

struct H5DescriptorPool {
    H5Device *dev;
    H5DescriptorSet **sets;
    size_t sets_len;
    size_t sets_cap;
};

struct H5PipelineCache {
    uint32_t magic;
};

struct H5Pipeline {
    H5Device *dev;
    uint32_t id;
    uint32_t pc_group;
};

typedef struct H5MemRangeRef {
    H5DeviceMemory *mem;
    uint64_t offset;
    uint64_t size;
    size_t word_pos;
    int copy_idx;
} H5MemRangeRef;

typedef struct H5CopyRec {
    size_t word_pos;
    H5DeviceMemory *src;
    H5DeviceMemory *dst;
    uint64_t src_off;
    uint64_t dst_off;
    uint64_t size;
    int read_idx;
    int write_idx;
} H5CopyRec;

struct H5CommandPool {
    H5Device *dev;
    uint32_t queue_family;
};

struct H5CommandBuffer {
    VK_LOADER_DATA loader_data;
    H5Device *dev;
    H5CommandPool *pool;
    int recording;
    uint32_t *words;
    size_t len;
    size_t cap;
    H5MemRangeRef *reads;
    size_t reads_len;
    size_t reads_cap;
    H5MemRangeRef *writes;
    size_t writes_len;
    size_t writes_cap;
    H5CopyRec *copies;
    size_t copies_len;
    size_t copies_cap;
    /* Recording-time bound descriptor snapshot for tracking HOST_VISIBLE storage/uniform touches. */
    H5DescEntry *bound_entries[H5VK_MAX_SETS];
    uint32_t bound_counts[H5VK_MAX_SETS];
    uint32_t *bound_dyn_offsets[H5VK_MAX_SETS];
    uint32_t bound_dyn_counts[H5VK_MAX_SETS];
    uint32_t *bound_dyn_bindings[H5VK_MAX_SETS];
};

struct H5Fence {
    H5Device *dev;
    uint32_t id;
    H5SynthFence *ref; /* shared refcounted fence ID when co-submitted with timeline semaphore(s) */
    int signaled;
    int submitted;
    uint64_t submit_seq;
};

struct H5Semaphore {
    H5Device *dev;
    VkSemaphoreType type;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    uint64_t value;
    uint64_t completed_val;
    H5SemPending *pending;
    size_t pending_len;
    size_t pending_cap;
    uint64_t gpu_seq;
};

struct H5Event {
    int signaled;
};

struct H5QueryPool {
    VkQueryType type;
    uint32_t count;
    uint64_t *values;
};

/* ---------- Dynamic buffer helpers ---------- */

static int cmd_reserve(H5CommandBuffer *cb, size_t extra) {
    if (cb->len + extra <= cb->cap) return 1;
    size_t ncap = cb->cap ? cb->cap * 2 : 256;
    while (ncap < cb->len + extra) ncap *= 2;
    uint32_t *nw = (uint32_t *)realloc(cb->words, ncap * sizeof(uint32_t));
    if (!nw) return 0;
    cb->words = nw;
    cb->cap = ncap;
    return 1;
}

static int cmd_push_ref(H5MemRangeRef **arr, size_t *len, size_t *cap, H5DeviceMemory *mem,
                        uint64_t off, uint64_t sz, size_t word_pos, int copy_idx) {
    if (!mem || mem->mem_type != 1 || sz == 0) return -1;
    if (*len == *cap) {
        size_t nc = *cap ? *cap * 2 : 16;
        H5MemRangeRef *na = (H5MemRangeRef *)realloc(*arr, nc * sizeof(H5MemRangeRef));
        if (!na) return -1;
        *arr = na;
        *cap = nc;
    }
    int idx = (int)(*len);
    (*arr)[(*len)++] = (H5MemRangeRef){ mem, off, sz, word_pos, copy_idx };
    return idx;
}

static int cmd_push_copy(H5CommandBuffer *cb, H5CopyRec rec) {
    if (cb->copies_len == cb->copies_cap) {
        size_t nc = cb->copies_cap ? cb->copies_cap * 2 : 16;
        H5CopyRec *na = (H5CopyRec *)realloc(cb->copies, nc * sizeof(H5CopyRec));
        if (!na) return -1;
        cb->copies = na;
        cb->copies_cap = nc;
    }
    int idx = (int)cb->copies_len;
    cb->copies[cb->copies_len++] = rec;
    return idx;
}

static void cmd_clear_bound(H5CommandBuffer *cb) {
    for (uint32_t s = 0; s < H5VK_MAX_SETS; s++) {
        free(cb->bound_entries[s]);
        free(cb->bound_dyn_offsets[s]);
        free(cb->bound_dyn_bindings[s]);
        cb->bound_entries[s] = NULL;
        cb->bound_counts[s] = 0;
        cb->bound_dyn_offsets[s] = NULL;
        cb->bound_dyn_counts[s] = 0;
        cb->bound_dyn_bindings[s] = NULL;
    }
}

static void cmd_reset_data(H5CommandBuffer *cb) {
    cb->len = 0;
    cb->reads_len = 0;
    cb->writes_len = 0;
    cb->copies_len = 0;
    cmd_clear_bound(cb);
}

/* ---------- Coherent memory upload / readback helpers ---------- */

static int range_in_map(const H5DeviceMemory *m, uint64_t off, uint64_t sz) {
    if (!m || !m->mapped || sz == 0) return 0;
    if (off > m->aligned_size || sz > m->aligned_size - off) return 0;
    uint64_t map_end = (m->map_off <= m->aligned_size && m->map_size <= m->aligned_size - m->map_off)
        ? (m->map_off + m->map_size)
        : m->aligned_size;
    return off >= m->map_off && (off + sz) <= map_end;
}

static uint64_t rb_max_single(const H5Device *dev) {
    uint64_t lim = (dev && dev->info.maxBufferSize > 0ull)
        ? dev->info.maxBufferSize
        : (uint64_t)H5VK_MAX_FUSED_READBACK_BYTES;
    return lim < (uint64_t)H5VK_MAX_FUSED_READBACK_BYTES ? lim : (uint64_t)H5VK_MAX_FUSED_READBACK_BYTES;
}

static uint64_t rb_alloc_est(uint64_t aligned_len, uint64_t max_single) {
    uint64_t est = (uint64_t)H5VK_READBACK_POOL_MIN_BYTES;
    while (est < aligned_len && est < max_single) est <<= 1;
    if (est < aligned_len) est = aligned_len;
    if (est > max_single) est = max_single;
    return est;
}

static int mem_has_inflight_fused_locked(const H5Device *dev, const H5DeviceMemory *m) {
    if (!dev || !m) return 0;
    return m->inflight_fused_count > 0u || (m->fused_sticky_gen != 0u && m->fused_sticky_gen == dev->idle_gen);
}

static void add_inflight_fused_locked(H5Device *dev, H5DeviceMemory *m, uint64_t seq) {
    if (!dev || !m) return;
    for (size_t i = 0; i < dev->inflight_fused_len; i++) {
        if (dev->inflight_fused[i].mem == m && dev->inflight_fused[i].submit_seq == seq) return;
    }
    if (dev->inflight_fused_len == dev->inflight_fused_cap) {
        size_t nc = dev->inflight_fused_cap ? dev->inflight_fused_cap * 2 : 16;
        H5InflightFused *na = (H5InflightFused *)realloc(dev->inflight_fused, nc * sizeof(*na));
        if (!na) {
            m->fused_sticky_gen = dev->idle_gen;
            return;
        }
        dev->inflight_fused = na;
        dev->inflight_fused_cap = nc;
    }
    dev->inflight_fused[dev->inflight_fused_len++] = (H5InflightFused){ m, seq };
    m->inflight_fused_count++;
}

static void synth_fence_ref(H5Device *dev, H5SynthFence *sf) {
    if (!sf) return;
    if (dev) {
        pthread_mutex_lock(&dev->mu);
        sf->refs++;
        pthread_mutex_unlock(&dev->mu);
    } else {
        sf->refs++;
    }
}

static void release_synth_fence(H5Device *dev, H5SynthFence *sf) {
    if (!sf) return;
    uint32_t id = 0;
    if (dev) {
        pthread_mutex_lock(&dev->mu);
        if (sf->refs > 0) sf->refs--;
        if (sf->refs == 0) id = sf->id;
        pthread_mutex_unlock(&dev->mu);
    } else if (sf->refs <= 1) {
        id = sf->id;
    } else {
        sf->refs--;
    }
    if (id != 0) {
        if (dev) {
            uint32_t args[2] = { dev->id, id };
            h5vk_ring_send(H5VK_OP_DESTROY_FENCE, args, 2);
        }
        free(sf);
    }
}

static VkResult upload_mem_range(H5Device *dev, H5DeviceMemory *mem, uint64_t offset, uint64_t size) {
    if (!mem || mem->mem_type != 1 || !mem->shadow || size == 0) return VK_SUCCESS;
    if (offset >= mem->aligned_size) return VK_SUCCESS;
    if (size > mem->aligned_size - offset) size = mem->aligned_size - offset;
    if (size == 0) return VK_SUCCESS;

    /* Preserve exact unaligned bounds so Worker RMW never clobbers adjacent GPU bytes; aligned ranges use zero-copy fast path. */
    uint64_t max_chunk = ((offset & 3ull) == 0 && (size & 3ull) == 0) ? (uint64_t)H5VK_MAX_DIRECT_UPLOAD_BYTES : (16ull << 20);
    uint64_t done = 0;
    while (done < size) {
        uint64_t chunk = size - done;
        if (chunk > max_chunk) chunk = max_chunk;
        uint32_t src_ptr = h5vk_guest_ptr(mem->shadow + offset + done);
        if (!src_ptr) return VK_ERROR_OUT_OF_HOST_MEMORY;
        uint32_t args[6] = {
            dev->id, mem->id,
            lo32(offset + done), hi32(offset + done),
            src_ptr, (uint32_t)chunk
        };
        uint32_t res[8] = { 0 };
        if (!h5vk_ring_call(H5VK_OP_BUFFER_UPLOAD, args, 6, res)) {
            dev->lost = 1;
            return VK_ERROR_DEVICE_LOST;
        }
        if ((int32_t)res[0] != VK_SUCCESS) return (VkResult)(int32_t)res[0];
        done += chunk;
    }
    return VK_SUCCESS;
}

static VkResult readback_mem_range(H5Device *dev, H5DeviceMemory *mem, uint64_t offset, uint64_t size) {
    if (!mem || mem->mem_type != 1 || !mem->shadow || size == 0) return VK_SUCCESS;
    if (offset >= mem->aligned_size) return VK_SUCCESS;
    if (size > mem->aligned_size - offset) size = mem->aligned_size - offset;

    uint64_t done = 0;
    while (done < size) {
        uint64_t cur = offset + done;
        uint64_t head_pad = cur & 3ull;
        uint64_t max_chunk = (uint64_t)H5VK_MAX_FUSED_READBACK_BYTES - head_pad;
        uint64_t chunk = size - done;
        if (chunk > max_chunk) chunk = max_chunk;
        uint32_t dst_ptr = h5vk_guest_ptr(mem->shadow + cur);
        if (!dst_ptr) return VK_ERROR_OUT_OF_HOST_MEMORY;
        uint32_t args[6] = {
            dev->id, mem->id,
            lo32(cur), hi32(cur),
            dst_ptr, (uint32_t)chunk
        };
        uint32_t res[8] = { 0 };
        if (!h5vk_ring_call(H5VK_OP_BUFFER_READBACK, args, 6, res)) {
            dev->lost = 1;
            return VK_ERROR_DEVICE_LOST;
        }
        if ((int32_t)res[0] != VK_SUCCESS) return (VkResult)(int32_t)res[0];
        done += chunk;
    }
    return VK_SUCCESS;
}

static int cmp_interval(const void *a, const void *b) {
    const H5MemInterval *x = (const H5MemInterval *)a;
    const H5MemInterval *y = (const H5MemInterval *)b;
    if (x->lo != y->lo) return x->lo < y->lo ? -1 : 1;
    if (x->hi != y->hi) return x->hi < y->hi ? -1 : 1;
    return 0;
}

static void mark_gpu_buf_stale(H5DeviceMemory *mem, uint64_t off, uint64_t sz) {
    if (!mem || mem->mem_type != 1 || sz == 0 || off >= mem->aligned_size) return;
    if (sz > mem->aligned_size - off) sz = mem->aligned_size - off;
    uint64_t end = off + sz;
    if (end <= off) return;

    if (mem->stale_len == mem->stale_cap) {
        size_t nc = mem->stale_cap ? mem->stale_cap * 2 : 4;
        H5MemInterval *na = (H5MemInterval *)realloc(mem->stale_ranges, nc * sizeof(*na));
        if (!na) {
            if (mem->stale_len > 0) {
                if (off < mem->stale_ranges[0].lo) mem->stale_ranges[0].lo = off;
                if (end > mem->stale_ranges[mem->stale_len - 1].hi) mem->stale_ranges[mem->stale_len - 1].hi = end;
            }
            return;
        }
        mem->stale_ranges = na;
        mem->stale_cap = nc;
    }
    mem->stale_ranges[mem->stale_len++] = (H5MemInterval){ off, end };
    if (mem->stale_len > 1) {
        qsort(mem->stale_ranges, mem->stale_len, sizeof(H5MemInterval), cmp_interval);
        size_t out = 0;
        for (size_t i = 0; i < mem->stale_len; i++) {
            if (out > 0 && mem->stale_ranges[i].lo <= mem->stale_ranges[out - 1].hi) {
                if (mem->stale_ranges[i].hi > mem->stale_ranges[out - 1].hi) {
                    mem->stale_ranges[out - 1].hi = mem->stale_ranges[i].hi;
                }
            } else {
                mem->stale_ranges[out++] = mem->stale_ranges[i];
            }
        }
        mem->stale_len = out;
    }
}

static void clear_gpu_buf_stale_range(H5DeviceMemory *mem, uint64_t off, uint64_t sz) {
    if (!mem || mem->stale_len == 0 || sz == 0 || off >= mem->aligned_size) return;
    if (sz > mem->aligned_size - off) sz = mem->aligned_size - off;
    uint64_t end = off + sz;
    size_t out = 0;
    for (size_t i = 0; i < mem->stale_len; i++) {
        uint64_t lo = mem->stale_ranges[i].lo;
        uint64_t hi = mem->stale_ranges[i].hi;
        if (end <= lo || off >= hi) {
            mem->stale_ranges[out++] = (H5MemInterval){ lo, hi };
        } else if (off <= lo && end >= hi) {
            /* Fully covered: drop interval. */
        } else if (off <= lo) {
            mem->stale_ranges[out++] = (H5MemInterval){ end, hi };
        } else if (end >= hi) {
            mem->stale_ranges[out++] = (H5MemInterval){ lo, off };
        } else {
            /* Strictly interior: split [lo, off) and [end, hi). */
            mem->stale_ranges[out++] = (H5MemInterval){ lo, off };
            if (mem->stale_len + 1 <= mem->stale_cap) {
                memmove(&mem->stale_ranges[i + 2], &mem->stale_ranges[i + 1], (mem->stale_len - i - 1) * sizeof(H5MemInterval));
                mem->stale_ranges[i + 1] = (H5MemInterval){ end, hi };
                mem->stale_len++;
            } else {
                size_t nc = mem->stale_cap ? mem->stale_cap * 2 : 4;
                H5MemInterval *na = (H5MemInterval *)realloc(mem->stale_ranges, nc * sizeof(*na));
                if (na) {
                    mem->stale_ranges = na;
                    mem->stale_cap = nc;
                    memmove(&mem->stale_ranges[i + 2], &mem->stale_ranges[i + 1], (mem->stale_len - i - 1) * sizeof(H5MemInterval));
                    mem->stale_ranges[i + 1] = (H5MemInterval){ end, hi };
                    mem->stale_len++;
                } else {
                    /* OOM fallback: keep whole original interval conservatively. */
                    mem->stale_ranges[out - 1] = (H5MemInterval){ lo, hi };
                }
            }
        }
    }
    mem->stale_len = out;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkQueueWaitIdle(VkQueue queue);

static VkResult sync_stale_gpu_buf(H5Device *dev, H5DeviceMemory *mem) {
    if (!dev || !mem || mem->stale_len == 0) return VK_SUCCESS;
    pthread_mutex_lock(&dev->mu);
    int wait_fused = mem_has_inflight_fused_locked(dev, mem);
    int dirty = mem->has_gpu_dirty;
    pthread_mutex_unlock(&dev->mu);
    if (wait_fused || dirty) {
        VkResult wrc = h5_vkQueueWaitIdle((VkQueue)&dev->queue);
        if (wrc != VK_SUCCESS) return wrc;
        if (mem->has_gpu_dirty) {
            VkResult rrc = readback_mem_range(dev, mem, mem->gpu_dirty_lo, mem->gpu_dirty_hi - mem->gpu_dirty_lo);
            if (rrc != VK_SUCCESS) return rrc;
            mem->has_gpu_dirty = 0;
            mem->gpu_dirty_lo = 0;
            mem->gpu_dirty_hi = 0;
        }
    }
    for (size_t i = 0; i < mem->stale_len; i++) {
        uint64_t lo = mem->stale_ranges[i].lo;
        uint64_t hi = mem->stale_ranges[i].hi;
        if (hi > lo) {
            VkResult rc = upload_mem_range(dev, mem, lo, hi - lo);
            if (rc != VK_SUCCESS) return rc;
        }
    }
    mem->stale_len = 0;
    return VK_SUCCESS;
}

static void mark_gpu_dirty(H5DeviceMemory *mem, uint64_t off, uint64_t sz) {
    if (!mem || mem->mem_type != 1 || sz == 0 || off >= mem->aligned_size) return;
    if (sz > mem->aligned_size - off) sz = mem->aligned_size - off;
    uint64_t end = off + sz;
    if (!mem->has_gpu_dirty) {
        mem->has_gpu_dirty = 1;
        mem->gpu_dirty_lo = off;
        mem->gpu_dirty_hi = end;
    } else {
        if (off < mem->gpu_dirty_lo) mem->gpu_dirty_lo = off;
        if (end > mem->gpu_dirty_hi) mem->gpu_dirty_hi = end;
    }
}

static int overlaps_gpu_dirty(const H5DeviceMemory *mem, uint64_t off, uint64_t sz) {
    if (!mem || !mem->has_gpu_dirty || sz == 0 || off >= mem->aligned_size) return 0;
    if (sz > mem->aligned_size - off) sz = mem->aligned_size - off;
    return off < mem->gpu_dirty_hi && (off + sz) > mem->gpu_dirty_lo;
}

/* Marks exact submit `seq` (or all submits <= `seq` when `all_up_to != 0`) completed and flushes due fallback readbacks. */
static VkResult complete_submits(H5Device *dev, uint64_t seq, int all_up_to) {
    pthread_mutex_lock(&dev->mu);
    size_t fkeep = 0;
    for (size_t i = 0; i < dev->inflight_fused_len; i++) {
        H5InflightFused item = dev->inflight_fused[i];
        if (!item.mem || item.mem->freed) continue;
        int done = all_up_to ? (item.submit_seq <= seq) : (item.submit_seq == seq);
        if (done) {
            if (item.mem->inflight_fused_count > 0u) item.mem->inflight_fused_count--;
        } else {
            dev->inflight_fused[fkeep++] = item;
        }
    }
    dev->inflight_fused_len = fkeep;

    size_t rkeep = 0;
    uint32_t rb_cnt = 0;
    uint64_t rb_bytes = 0;
    for (size_t i = 0; i < dev->inflight_rb_submits_len; i++) {
        H5InflightRbSubmit item = dev->inflight_rb_submits[i];
        int done = all_up_to ? (item.submit_seq <= seq) : (item.submit_seq == seq);
        if (!done) {
            dev->inflight_rb_submits[rkeep++] = item;
            rb_cnt += item.count;
            rb_bytes += item.alloc_bytes;
        }
    }
    dev->inflight_rb_submits_len = rkeep;
    if (all_up_to && seq >= dev->submit_seq) {
        dev->inflight_rb_oom_count = 0u;
        dev->inflight_rb_oom_bytes = 0ull;
    }
    dev->inflight_rb_count = rb_cnt + dev->inflight_rb_oom_count;
    dev->inflight_rb_bytes = rb_bytes + dev->inflight_rb_oom_bytes;

    if (dev->readbacks_len == 0) {
        pthread_mutex_unlock(&dev->mu);
        return VK_SUCCESS;
    }

    /* Extract completed items whose memory is currently mapped (unmapped memories keep gpu_dirty until vkMapMemory). */
    H5PendingReadback *todo = NULL;
    size_t todo_len = 0;
    size_t keep = 0;
    for (size_t i = 0; i < dev->readbacks_len; i++) {
        H5PendingReadback item = dev->readbacks[i];
        if (!item.mem || item.mem->freed) continue;
        int done = all_up_to
            ? (item.submit_seq <= seq)
            : (item.submit_seq == seq || (!item.has_sync && item.submit_seq <= seq));
        if (done) {
            if (item.mem->mapped) {
                H5PendingReadback *nt = (H5PendingReadback *)realloc(todo, (todo_len + 1) * sizeof(*todo));
                if (nt) {
                    todo = nt;
                    todo[todo_len++] = item;
                }
            } else {
                /* Still unmapped: keep dirty bounds on mem so vkMapMemory/vkInvalidate will pull it. */
                mark_gpu_dirty(item.mem, item.offset, item.size);
            }
        } else {
            dev->readbacks[keep++] = item;
        }
    }
    dev->readbacks_len = keep;
    pthread_mutex_unlock(&dev->mu);

    VkResult rc = VK_SUCCESS;
    for (size_t i = 0; i < todo_len; i++) {
        VkResult r = readback_mem_range(dev, todo[i].mem, todo[i].offset, todo[i].size);
        if (r != VK_SUCCESS && rc == VK_SUCCESS) rc = r;
        pthread_mutex_lock(&dev->mu);
        /* Clear gpu_dirty if no newer pending submit or later todo entry still targets this memory. */
        int still_pending = 0;
        for (size_t j = i + 1; j < todo_len; j++) {
            if (todo[j].mem == todo[i].mem) {
                still_pending = 1;
                break;
            }
        }
        for (size_t j = 0; !still_pending && j < dev->readbacks_len; j++) {
            if (dev->readbacks[j].mem == todo[i].mem) {
                still_pending = 1;
                break;
            }
        }
        if (!still_pending) {
            todo[i].mem->has_gpu_dirty = 0;
            todo[i].mem->gpu_dirty_lo = 0;
            todo[i].mem->gpu_dirty_hi = 0;
        }
        pthread_mutex_unlock(&dev->mu);
    }
    free(todo);
    return rc;
}

/* ---------- Instance & PhysicalDevice ---------- */

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEnumerateInstanceVersion(uint32_t *pApiVersion) {
    if (!pApiVersion) return VK_ERROR_OUT_OF_HOST_MEMORY;
    *pApiVersion = H5VK_API_VERSION;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEnumerateInstanceExtensionProperties(
    const char *pLayerName, uint32_t *pPropertyCount, VkExtensionProperties *pProperties) {
    if (pLayerName) return VK_ERROR_LAYER_NOT_PRESENT;
    uint32_t total = (uint32_t)(sizeof(g_instance_exts) / sizeof(g_instance_exts[0]));
    if (!pProperties) {
        *pPropertyCount = total;
        return VK_SUCCESS;
    }
    uint32_t n = *pPropertyCount < total ? *pPropertyCount : total;
    if (n > 0) memcpy(pProperties, g_instance_exts, n * sizeof(VkExtensionProperties));
    *pPropertyCount = n;
    return n < total ? VK_INCOMPLETE : VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEnumerateInstanceLayerProperties(
    uint32_t *pPropertyCount, VkLayerProperties *pProperties) {
    (void)pProperties;
    *pPropertyCount = 0;
    return VK_SUCCESS;
}

static int has_instance_ext(const char *name) {
    size_t total = sizeof(g_instance_exts) / sizeof(g_instance_exts[0]);
    for (size_t i = 0; i < total; i++) {
        if (strcmp(g_instance_exts[i].extensionName, name) == 0) return 1;
    }
    return 0;
}

static int has_device_ext(const char *name) {
    size_t total = sizeof(g_device_exts) / sizeof(g_device_exts[0]);
    for (size_t i = 0; i < total; i++) {
        if (strcmp(g_device_exts[i].extensionName, name) == 0) return 1;
    }
    return 0;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateInstance(
    const VkInstanceCreateInfo *pCreateInfo, const VkAllocationCallbacks *pAllocator, VkInstance *pInstance) {
    (void)pAllocator;
    if (!pCreateInfo || !pInstance) return VK_ERROR_INITIALIZATION_FAILED;
    for (uint32_t i = 0; i < pCreateInfo->enabledExtensionCount; i++) {
        if (!has_instance_ext(pCreateInfo->ppEnabledExtensionNames[i])) {
            return VK_ERROR_EXTENSION_NOT_PRESENT;
        }
    }
    H5Instance *inst = (H5Instance *)calloc(1, sizeof(*inst));
    if (!inst) return VK_ERROR_OUT_OF_HOST_MEMORY;
    set_loader_magic_value(inst);
    inst->api_version = (pCreateInfo->pApplicationInfo && pCreateInfo->pApplicationInfo->apiVersion)
        ? pCreateInfo->pApplicationInfo->apiVersion
        : VK_API_VERSION_1_0;
    *pInstance = (VkInstance)inst;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyInstance(VkInstance instance, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    free((H5Instance *)instance);
}

static void probe_physical_device(H5Instance *inst) {
    if (inst->probed) return;
    inst->probed = 1;
    inst->has_phys = 0;
    if (!h5vk_ring_connect()) return;

    uint32_t hs_args[1] = { H5VK_PROTO_VERSION };
    uint32_t hs_res[8] = { 0 };
    if (!h5vk_ring_call(H5VK_OP_HANDSHAKE, hs_args, 1, hs_res)) return;
    if ((int32_t)hs_res[0] != VK_SUCCESS) return;

    H5VkAdapterInfoWire *wire = (H5VkAdapterInfoWire *)calloc(1, sizeof(*wire));
    if (!wire) return;
    uint32_t out_ptr = h5vk_guest_ptr(wire);
    if (!out_ptr) {
        free(wire);
        return;
    }
    uint32_t en_args[2] = { out_ptr, (uint32_t)sizeof(*wire) };
    uint32_t en_res[8] = { 0 };
    if (h5vk_ring_call(H5VK_OP_ENUMERATE_ADAPTER, en_args, 2, en_res) &&
        (int32_t)en_res[0] == VK_SUCCESS && en_res[1] == 1u && en_res[2] >= sizeof(*wire)) {
        set_loader_magic_value(&inst->phys);
        inst->phys.inst = inst;
        inst->phys.info = *wire;
        inst->has_phys = 1;
    }
    free(wire);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEnumeratePhysicalDevices(
    VkInstance instance, uint32_t *pPhysicalDeviceCount, VkPhysicalDevice *pPhysicalDevices) {
    H5Instance *inst = (H5Instance *)instance;
    if (!inst || !pPhysicalDeviceCount) return VK_ERROR_INITIALIZATION_FAILED;
    probe_physical_device(inst);
    uint32_t count = inst->has_phys ? 1u : 0u;
    if (!pPhysicalDevices) {
        *pPhysicalDeviceCount = count;
        return VK_SUCCESS;
    }
    if (count == 0) {
        *pPhysicalDeviceCount = 0;
        return VK_SUCCESS;
    }
    if (*pPhysicalDeviceCount == 0) return VK_INCOMPLETE;
    pPhysicalDevices[0] = (VkPhysicalDevice)&inst->phys;
    *pPhysicalDeviceCount = 1u;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEnumeratePhysicalDeviceGroups(
    VkInstance instance, uint32_t *pPhysicalDeviceGroupCount, VkPhysicalDeviceGroupProperties *pPhysicalDeviceGroupProperties) {
    H5Instance *inst = (H5Instance *)instance;
    if (!inst || !pPhysicalDeviceGroupCount) return VK_ERROR_INITIALIZATION_FAILED;
    probe_physical_device(inst);
    uint32_t count = inst->has_phys ? 1u : 0u;
    if (!pPhysicalDeviceGroupProperties) {
        *pPhysicalDeviceGroupCount = count;
        return VK_SUCCESS;
    }
    if (count == 0) {
        *pPhysicalDeviceGroupCount = 0;
        return VK_SUCCESS;
    }
    if (*pPhysicalDeviceGroupCount == 0) return VK_INCOMPLETE;
    VkPhysicalDeviceGroupProperties *g = &pPhysicalDeviceGroupProperties[0];
    g->sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_GROUP_PROPERTIES;
    g->physicalDeviceCount = 1;
    g->physicalDevices[0] = (VkPhysicalDevice)&inst->phys;
    g->subsetAllocation = VK_FALSE;
    *pPhysicalDeviceGroupCount = 1;
    return VK_SUCCESS;
}

static uint32_t vendor_id_from_name(const char *v) {
    if (!v) return 0x1AE0u;
    if (strstr(v, "google") || strstr(v, "Google")) return 0x1AE0u;
    if (strstr(v, "nvidia") || strstr(v, "NVIDIA")) return 0x10DEu;
    if (strstr(v, "amd") || strstr(v, "AMD")) return 0x1002u;
    if (strstr(v, "intel") || strstr(v, "Intel")) return 0x8086u;
    if (strstr(v, "apple") || strstr(v, "Apple")) return 0x106Bu;
    if (strstr(v, "arm") || strstr(v, "ARM")) return 0x13B5u;
    return 0x1AE0u;
}

static void fill_phys_properties(const H5VkAdapterInfoWire *w, VkPhysicalDeviceProperties *p) {
    memset(p, 0, sizeof(*p));
    p->apiVersion = H5VK_API_VERSION;
    p->driverVersion = H5VK_DRIVER_VERSION;
    p->vendorID = vendor_id_from_name(w->vendorName);
    p->deviceID = 0x4835u; /* 'H5' */
    p->deviceType = (w->featureFlags & H5VK_FEAT_FALLBACK_ADAPTER)
        ? VK_PHYSICAL_DEVICE_TYPE_CPU
        : VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU;
    snprintf(p->deviceName, sizeof(p->deviceName), "%s", w->deviceName[0] ? w->deviceName : "h5box (WebGPU)");
    /* Deterministic pipelineCacheUUID */
    const uint8_t uuid[16] = { 'h','5','b','o','x','-','v','k','-','w','e','b','g','p','u',1 };
    memcpy(p->pipelineCacheUUID, uuid, 16);

    VkPhysicalDeviceLimits *l = &p->limits;
    l->maxImageDimension1D = 4096;
    l->maxImageDimension2D = 4096;
    l->maxImageDimension3D = 256;
    l->maxImageDimensionCube = 4096;
    l->maxImageArrayLayers = 256;
    l->maxTexelBufferElements = 65536;
    l->maxUniformBufferRange = (uint32_t)(w->maxUniformBufferBindingSize > 0xffffffffull ? 0xffffffffu : w->maxUniformBufferBindingSize);
    l->maxStorageBufferRange = (uint32_t)(w->maxStorageBufferBindingSize > 0xffffffffull ? 0xffffffffu : w->maxStorageBufferBindingSize);
    l->maxPushConstantsSize = H5VK_MAX_PC_BYTES;
    l->maxMemoryAllocationCount = 4096;
    l->maxSamplerAllocationCount = 4000;
    l->bufferImageGranularity = 1;
    l->sparseAddressSpaceSize = 0;
    l->maxBoundDescriptorSets = w->maxBindGroups ? w->maxBindGroups : 4u;
    l->maxPerStageDescriptorSamplers = 16;
    l->maxPerStageDescriptorUniformBuffers = w->maxUniformBuffersPerShaderStage ? w->maxUniformBuffersPerShaderStage : 12u;
    l->maxPerStageDescriptorStorageBuffers = w->maxStorageBuffersPerShaderStage ? w->maxStorageBuffersPerShaderStage : 8u;
    l->maxPerStageDescriptorSampledImages = 16;
    l->maxPerStageDescriptorStorageImages = 4;
    l->maxPerStageDescriptorInputAttachments = 4;
    l->maxPerStageResources = l->maxPerStageDescriptorUniformBuffers + l->maxPerStageDescriptorStorageBuffers + 32u;
    l->maxDescriptorSetSamplers = 64;
    l->maxDescriptorSetUniformBuffers = l->maxPerStageDescriptorUniformBuffers;
    l->maxDescriptorSetUniformBuffersDynamic = w->maxDynamicUniformBuffersPerPipelineLayout ? w->maxDynamicUniformBuffersPerPipelineLayout : 8u;
    l->maxDescriptorSetStorageBuffers = l->maxPerStageDescriptorStorageBuffers;
    l->maxDescriptorSetStorageBuffersDynamic = w->maxDynamicStorageBuffersPerPipelineLayout ? w->maxDynamicStorageBuffersPerPipelineLayout : 4u;
    l->maxDescriptorSetSampledImages = 64;
    l->maxDescriptorSetStorageImages = 16;
    l->maxDescriptorSetInputAttachments = 4;
    l->maxComputeSharedMemorySize = w->maxComputeWorkgroupStorageSize ? w->maxComputeWorkgroupStorageSize : 16384u;
    l->maxComputeWorkGroupCount[0] = w->maxComputeWorkgroupsPerDimension ? w->maxComputeWorkgroupsPerDimension : 65535u;
    l->maxComputeWorkGroupCount[1] = l->maxComputeWorkGroupCount[0];
    l->maxComputeWorkGroupCount[2] = l->maxComputeWorkGroupCount[0];
    l->maxComputeWorkGroupInvocations = w->maxComputeInvocationsPerWorkgroup ? w->maxComputeInvocationsPerWorkgroup : 256u;
    l->maxComputeWorkGroupSize[0] = w->maxComputeWorkgroupSizeX ? w->maxComputeWorkgroupSizeX : 256u;
    l->maxComputeWorkGroupSize[1] = w->maxComputeWorkgroupSizeY ? w->maxComputeWorkgroupSizeY : 256u;
    l->maxComputeWorkGroupSize[2] = w->maxComputeWorkgroupSizeZ ? w->maxComputeWorkgroupSizeZ : 64u;
    l->minMemoryMapAlignment = 64;
    l->minTexelBufferOffsetAlignment = 256;
    l->minUniformBufferOffsetAlignment = w->minUniformBufferOffsetAlignment ? w->minUniformBufferOffsetAlignment : 256u;
    l->minStorageBufferOffsetAlignment = w->minStorageBufferOffsetAlignment ? w->minStorageBufferOffsetAlignment : 256u;
    l->optimalBufferCopyOffsetAlignment = 4;
    l->optimalBufferCopyRowPitchAlignment = 256;
    l->nonCoherentAtomSize = 64;
    l->timestampPeriod = 1.0f;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceProperties(
    VkPhysicalDevice physicalDevice, VkPhysicalDeviceProperties *pProperties) {
    H5PhysicalDevice *pd = (H5PhysicalDevice *)physicalDevice;
    if (!pd || !pProperties) return;
    fill_phys_properties(&pd->info, pProperties);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceProperties2(
    VkPhysicalDevice physicalDevice, VkPhysicalDeviceProperties2 *pProperties) {
    H5PhysicalDevice *pd = (H5PhysicalDevice *)physicalDevice;
    if (!pd || !pProperties) return;
    fill_phys_properties(&pd->info, &pProperties->properties);
    const H5VkAdapterInfoWire *w = &pd->info;
    int has_sg = (w->featureFlags & H5VK_FEAT_SUBGROUPS) != 0;
    uint32_t sg_size = w->subgroupMinSize ? w->subgroupMinSize : 4u;
    VkSubgroupFeatureFlags sg_ops = has_sg
        ? (VK_SUBGROUP_FEATURE_BASIC_BIT | VK_SUBGROUP_FEATURE_VOTE_BIT | VK_SUBGROUP_FEATURE_ARITHMETIC_BIT |
           VK_SUBGROUP_FEATURE_BALLOT_BIT | VK_SUBGROUP_FEATURE_SHUFFLE_BIT | VK_SUBGROUP_FEATURE_SHUFFLE_RELATIVE_BIT |
           VK_SUBGROUP_FEATURE_CLUSTERED_BIT | VK_SUBGROUP_FEATURE_QUAD_BIT)
        : 0u;

    for (VkBaseOutStructure *next = (VkBaseOutStructure *)pProperties->pNext; next; next = next->pNext) {
        switch (next->sType) {
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SUBGROUP_PROPERTIES: {
                VkPhysicalDeviceSubgroupProperties *sp = (VkPhysicalDeviceSubgroupProperties *)next;
                sp->subgroupSize = sg_size;
                sp->supportedStages = has_sg ? VK_SHADER_STAGE_COMPUTE_BIT : 0u;
                sp->supportedOperations = sg_ops;
                sp->quadOperationsInAllStages = VK_FALSE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DRIVER_PROPERTIES: {
                VkPhysicalDeviceDriverProperties *dp = (VkPhysicalDeviceDriverProperties *)next;
                dp->driverID = VK_DRIVER_ID_GOOGLE_SWIFTSHADER;
                snprintf(dp->driverName, sizeof(dp->driverName), "h5box-webgpu");
                snprintf(dp->driverInfo, sizeof(dp->driverInfo), "h5box Vulkan 1.2 Compute ICD on WebGPU");
                dp->conformanceVersion = (VkConformanceVersion){ 1, 2, 0, 0 };
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_MAINTENANCE_3_PROPERTIES: {
                VkPhysicalDeviceMaintenance3Properties *m3 = (VkPhysicalDeviceMaintenance3Properties *)next;
                m3->maxPerSetDescriptors = 1024;
                m3->maxMemoryAllocationSize = w->maxBufferSize ? w->maxBufferSize : (256ull << 20);
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES: {
                VkPhysicalDeviceIDProperties *idp = (VkPhysicalDeviceIDProperties *)next;
                memset(idp->deviceUUID, 0, VK_UUID_SIZE);
                memset(idp->driverUUID, 0, VK_UUID_SIZE);
                memcpy(idp->deviceUUID, "h5box-webgpu-dev", 16);
                memcpy(idp->driverUUID, "h5box-vulkan-icd", 16);
                idp->deviceLUIDValid = VK_FALSE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_TIMELINE_SEMAPHORE_PROPERTIES: {
                VkPhysicalDeviceTimelineSemaphoreProperties *tp = (VkPhysicalDeviceTimelineSemaphoreProperties *)next;
                tp->maxTimelineSemaphoreValueDifference = UINT64_MAX;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_PROPERTIES: {
                VkPhysicalDeviceVulkan11Properties *v11 = (VkPhysicalDeviceVulkan11Properties *)next;
                memcpy(v11->deviceUUID, "h5box-webgpu-dev", 16);
                memcpy(v11->driverUUID, "h5box-vulkan-icd", 16);
                v11->deviceLUIDValid = VK_FALSE;
                v11->subgroupSize = sg_size;
                v11->subgroupSupportedStages = has_sg ? VK_SHADER_STAGE_COMPUTE_BIT : 0u;
                v11->subgroupSupportedOperations = sg_ops;
                v11->subgroupQuadOperationsInAllStages = VK_FALSE;
                v11->maxPerSetDescriptors = 1024;
                v11->maxMemoryAllocationSize = w->maxBufferSize ? w->maxBufferSize : (256ull << 20);
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_PROPERTIES: {
                VkPhysicalDeviceVulkan12Properties *v12 = (VkPhysicalDeviceVulkan12Properties *)next;
                v12->driverID = VK_DRIVER_ID_GOOGLE_SWIFTSHADER;
                snprintf(v12->driverName, sizeof(v12->driverName), "h5box-webgpu");
                snprintf(v12->driverInfo, sizeof(v12->driverInfo), "h5box Vulkan 1.2 Compute ICD on WebGPU");
                v12->conformanceVersion = (VkConformanceVersion){ 1, 2, 0, 0 };
                v12->maxTimelineSemaphoreValueDifference = UINT64_MAX;
                v12->denormBehaviorIndependence = VK_SHADER_FLOAT_CONTROLS_INDEPENDENCE_NONE;
                v12->roundingModeIndependence = VK_SHADER_FLOAT_CONTROLS_INDEPENDENCE_NONE;
                break;
            }
            default:
                break;
        }
    }
}

static void fill_phys_features(const H5VkAdapterInfoWire *w, VkPhysicalDeviceFeatures *f) {
    (void)w;
    memset(f, 0, sizeof(*f));
    f->robustBufferAccess = VK_TRUE;
    f->shaderInt16 = VK_TRUE; /* Lowered cleanly by gpu.naga.wasm */
    f->shaderInt64 = VK_FALSE;
    f->shaderFloat64 = VK_FALSE;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceFeatures(
    VkPhysicalDevice physicalDevice, VkPhysicalDeviceFeatures *pFeatures) {
    H5PhysicalDevice *pd = (H5PhysicalDevice *)physicalDevice;
    if (!pd || !pFeatures) return;
    fill_phys_features(&pd->info, pFeatures);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceFeatures2(
    VkPhysicalDevice physicalDevice, VkPhysicalDeviceFeatures2 *pFeatures) {
    H5PhysicalDevice *pd = (H5PhysicalDevice *)physicalDevice;
    if (!pd || !pFeatures) return;
    fill_phys_features(&pd->info, &pFeatures->features);
    VkBool32 has_f16 = (pd->info.featureFlags & H5VK_FEAT_SHADER_F16) ? VK_TRUE : VK_FALSE;

    for (VkBaseOutStructure *next = (VkBaseOutStructure *)pFeatures->pNext; next; next = next->pNext) {
        switch (next->sType) {
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_16BIT_STORAGE_FEATURES: {
                VkPhysicalDevice16BitStorageFeatures *s16 = (VkPhysicalDevice16BitStorageFeatures *)next;
                s16->storageBuffer16BitAccess = VK_TRUE;
                s16->uniformAndStorageBuffer16BitAccess = VK_TRUE;
                s16->storagePushConstant16 = VK_FALSE;
                s16->storageInputOutput16 = VK_FALSE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_8BIT_STORAGE_FEATURES: {
                VkPhysicalDevice8BitStorageFeatures *s8 = (VkPhysicalDevice8BitStorageFeatures *)next;
                s8->storageBuffer8BitAccess = VK_TRUE;
                s8->uniformAndStorageBuffer8BitAccess = VK_TRUE;
                s8->storagePushConstant8 = VK_FALSE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SHADER_FLOAT16_INT8_FEATURES: {
                VkPhysicalDeviceShaderFloat16Int8Features *f16 = (VkPhysicalDeviceShaderFloat16Int8Features *)next;
                f16->shaderFloat16 = has_f16;
                f16->shaderInt8 = VK_TRUE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_TIMELINE_SEMAPHORE_FEATURES: {
                VkPhysicalDeviceTimelineSemaphoreFeatures *tf = (VkPhysicalDeviceTimelineSemaphoreFeatures *)next;
                tf->timelineSemaphore = VK_TRUE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SCALAR_BLOCK_LAYOUT_FEATURES: {
                VkPhysicalDeviceScalarBlockLayoutFeatures *sb = (VkPhysicalDeviceScalarBlockLayoutFeatures *)next;
                sb->scalarBlockLayout = VK_TRUE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_HOST_QUERY_RESET_FEATURES: {
                VkPhysicalDeviceHostQueryResetFeatures *hq = (VkPhysicalDeviceHostQueryResetFeatures *)next;
                hq->hostQueryReset = VK_TRUE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_1_FEATURES: {
                VkPhysicalDeviceVulkan11Features *v11 = (VkPhysicalDeviceVulkan11Features *)next;
                memset(&v11->storageBuffer16BitAccess, 0, sizeof(*v11) - offsetof(VkPhysicalDeviceVulkan11Features, storageBuffer16BitAccess));
                v11->storageBuffer16BitAccess = VK_TRUE;
                v11->uniformAndStorageBuffer16BitAccess = VK_TRUE;
                break;
            }
            case VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES: {
                VkPhysicalDeviceVulkan12Features *v12 = (VkPhysicalDeviceVulkan12Features *)next;
                memset(&v12->samplerMirrorClampToEdge, 0, sizeof(*v12) - offsetof(VkPhysicalDeviceVulkan12Features, samplerMirrorClampToEdge));
                v12->storageBuffer8BitAccess = VK_TRUE;
                v12->uniformAndStorageBuffer8BitAccess = VK_TRUE;
                v12->shaderFloat16 = has_f16;
                v12->shaderInt8 = VK_TRUE;
                v12->scalarBlockLayout = VK_TRUE;
                v12->hostQueryReset = VK_TRUE;
                v12->timelineSemaphore = VK_TRUE;
                break;
            }
            default:
                break;
        }
    }
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceQueueFamilyProperties(
    VkPhysicalDevice physicalDevice, uint32_t *pQueueFamilyPropertyCount, VkQueueFamilyProperties *pQueueFamilyProperties) {
    (void)physicalDevice;
    if (!pQueueFamilyPropertyCount) return;
    if (!pQueueFamilyProperties) {
        *pQueueFamilyPropertyCount = 1;
        return;
    }
    if (*pQueueFamilyPropertyCount >= 1) {
        pQueueFamilyProperties[0].queueFlags = VK_QUEUE_COMPUTE_BIT | VK_QUEUE_TRANSFER_BIT;
        pQueueFamilyProperties[0].queueCount = 1;
        pQueueFamilyProperties[0].timestampValidBits = 0;
        pQueueFamilyProperties[0].minImageTransferGranularity = (VkExtent3D){ 1, 1, 1 };
        *pQueueFamilyPropertyCount = 1;
    }
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceQueueFamilyProperties2(
    VkPhysicalDevice physicalDevice, uint32_t *pQueueFamilyPropertyCount, VkQueueFamilyProperties2 *pQueueFamilyProperties) {
    (void)physicalDevice;
    if (!pQueueFamilyPropertyCount) return;
    if (!pQueueFamilyProperties) {
        *pQueueFamilyPropertyCount = 1;
        return;
    }
    if (*pQueueFamilyPropertyCount >= 1) {
        pQueueFamilyProperties[0].sType = VK_STRUCTURE_TYPE_QUEUE_FAMILY_PROPERTIES_2;
        pQueueFamilyProperties[0].queueFamilyProperties.queueFlags = VK_QUEUE_COMPUTE_BIT | VK_QUEUE_TRANSFER_BIT;
        pQueueFamilyProperties[0].queueFamilyProperties.queueCount = 1;
        pQueueFamilyProperties[0].queueFamilyProperties.timestampValidBits = 0;
        pQueueFamilyProperties[0].queueFamilyProperties.minImageTransferGranularity = (VkExtent3D){ 1, 1, 1 };
        *pQueueFamilyPropertyCount = 1;
    }
}

static void fill_mem_properties(const H5VkAdapterInfoWire *w, VkPhysicalDeviceMemoryProperties *mp) {
    memset(mp, 0, sizeof(*mp));
    uint64_t max_buf = w->maxBufferSize ? w->maxBufferSize : (256ull << 20);
    /* Single allocation stays honestly capped by Maintenance3.maxMemoryAllocationSize = max_buf;
       the DEVICE_LOCAL heap represents aggregate capacity across multiple GPUBuffers. */
    uint64_t dev_cap = max_buf < (1024ull << 20) ? (1024ull << 20) : max_buf;
    uint64_t host_cap = max_buf < (512ull << 20) ? max_buf : (512ull << 20);
    mp->memoryHeapCount = 2;
    mp->memoryHeaps[0].size = dev_cap;
    mp->memoryHeaps[0].flags = VK_MEMORY_HEAP_DEVICE_LOCAL_BIT;
    mp->memoryHeaps[1].size = host_cap;
    mp->memoryHeaps[1].flags = 0;

    mp->memoryTypeCount = 2;
    mp->memoryTypes[0].propertyFlags = VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT;
    mp->memoryTypes[0].heapIndex = 0;
    mp->memoryTypes[1].propertyFlags = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
    mp->memoryTypes[1].heapIndex = 1;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceMemoryProperties(
    VkPhysicalDevice physicalDevice, VkPhysicalDeviceMemoryProperties *pMemoryProperties) {
    H5PhysicalDevice *pd = (H5PhysicalDevice *)physicalDevice;
    if (!pd || !pMemoryProperties) return;
    fill_mem_properties(&pd->info, pMemoryProperties);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceMemoryProperties2(
    VkPhysicalDevice physicalDevice, VkPhysicalDeviceMemoryProperties2 *pMemoryProperties) {
    H5PhysicalDevice *pd = (H5PhysicalDevice *)physicalDevice;
    if (!pd || !pMemoryProperties) return;
    fill_mem_properties(&pd->info, &pMemoryProperties->memoryProperties);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEnumerateDeviceExtensionProperties(
    VkPhysicalDevice physicalDevice, const char *pLayerName, uint32_t *pPropertyCount, VkExtensionProperties *pProperties) {
    (void)physicalDevice;
    if (pLayerName) return VK_ERROR_LAYER_NOT_PRESENT;
    uint32_t total = (uint32_t)(sizeof(g_device_exts) / sizeof(g_device_exts[0]));
    if (!pProperties) {
        *pPropertyCount = total;
        return VK_SUCCESS;
    }
    uint32_t n = *pPropertyCount < total ? *pPropertyCount : total;
    if (n > 0) memcpy(pProperties, g_device_exts, n * sizeof(VkExtensionProperties));
    *pPropertyCount = n;
    return n < total ? VK_INCOMPLETE : VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEnumerateDeviceLayerProperties(
    VkPhysicalDevice physicalDevice, uint32_t *pPropertyCount, VkLayerProperties *pProperties) {
    (void)physicalDevice;
    (void)pProperties;
    *pPropertyCount = 0;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceFormatProperties(
    VkPhysicalDevice physicalDevice, VkFormat format, VkFormatProperties *pFormatProperties) {
    (void)physicalDevice;
    (void)format;
    if (!pFormatProperties) return;
    memset(pFormatProperties, 0, sizeof(*pFormatProperties));
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceFormatProperties2(
    VkPhysicalDevice physicalDevice, VkFormat format, VkFormatProperties2 *pFormatProperties) {
    if (!pFormatProperties) return;
    h5_vkGetPhysicalDeviceFormatProperties(physicalDevice, format, &pFormatProperties->formatProperties);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkGetPhysicalDeviceImageFormatProperties(
    VkPhysicalDevice physicalDevice, VkFormat format, VkImageType type, VkImageTiling tiling,
    VkImageUsageFlags usage, VkImageCreateFlags flags, VkImageFormatProperties *pImageFormatProperties) {
    (void)physicalDevice; (void)format; (void)type; (void)tiling; (void)usage; (void)flags;
    if (pImageFormatProperties) memset(pImageFormatProperties, 0, sizeof(*pImageFormatProperties));
    return VK_ERROR_FORMAT_NOT_SUPPORTED;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkGetPhysicalDeviceImageFormatProperties2(
    VkPhysicalDevice physicalDevice, const VkPhysicalDeviceImageFormatInfo2 *pImageFormatInfo,
    VkImageFormatProperties2 *pImageFormatProperties) {
    (void)physicalDevice; (void)pImageFormatInfo;
    if (pImageFormatProperties) memset(&pImageFormatProperties->imageFormatProperties, 0, sizeof(VkImageFormatProperties));
    return VK_ERROR_FORMAT_NOT_SUPPORTED;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceSparseImageFormatProperties(
    VkPhysicalDevice physicalDevice, VkFormat format, VkImageType type, VkSampleCountFlagBits samples,
    VkImageUsageFlags usage, VkImageTiling tiling, uint32_t *pPropertyCount, VkSparseImageFormatProperties *pProperties) {
    (void)physicalDevice; (void)format; (void)type; (void)samples; (void)usage; (void)tiling; (void)pProperties;
    if (pPropertyCount) *pPropertyCount = 0;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetPhysicalDeviceSparseImageFormatProperties2(
    VkPhysicalDevice physicalDevice, const VkPhysicalDeviceSparseImageFormatInfo2 *pFormatInfo,
    uint32_t *pPropertyCount, VkSparseImageFormatProperties2 *pProperties) {
    (void)physicalDevice; (void)pFormatInfo; (void)pProperties;
    if (pPropertyCount) *pPropertyCount = 0;
}

/* ---------- Device & Queue ---------- */

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateDevice(
    VkPhysicalDevice physicalDevice, const VkDeviceCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkDevice *pDevice) {
    (void)pAllocator;
    H5PhysicalDevice *pd = (H5PhysicalDevice *)physicalDevice;
    if (!pd || !pCreateInfo || !pDevice) return VK_ERROR_INITIALIZATION_FAILED;

    for (uint32_t i = 0; i < pCreateInfo->enabledExtensionCount; i++) {
        if (!has_device_ext(pCreateInfo->ppEnabledExtensionNames[i])) {
            return VK_ERROR_EXTENSION_NOT_PRESENT;
        }
    }

    /* Validate explicitly requested features: reject unsupported features honestly. */
    uint32_t req_feats = (pd->info.featureFlags & H5VK_FEAT_SUBGROUPS) ? H5VK_FEAT_SUBGROUPS : 0u;
    int has_f16 = (pd->info.featureFlags & H5VK_FEAT_SHADER_F16) != 0;

    if (pCreateInfo->pEnabledFeatures) {
        const VkPhysicalDeviceFeatures *f = pCreateInfo->pEnabledFeatures;
        if (f->shaderFloat64 || f->shaderInt64) return VK_ERROR_FEATURE_NOT_PRESENT;
    }
    for (const VkBaseInStructure *next = (const VkBaseInStructure *)pCreateInfo->pNext; next; next = next->pNext) {
        if (next->sType == VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_FEATURES_2) {
            const VkPhysicalDeviceFeatures *f = &((const VkPhysicalDeviceFeatures2 *)next)->features;
            if (f->shaderFloat64 || f->shaderInt64) return VK_ERROR_FEATURE_NOT_PRESENT;
        } else if (next->sType == VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_SHADER_FLOAT16_INT8_FEATURES) {
            const VkPhysicalDeviceShaderFloat16Int8Features *f16 = (const VkPhysicalDeviceShaderFloat16Int8Features *)next;
            if (f16->shaderFloat16) {
                if (!has_f16) return VK_ERROR_FEATURE_NOT_PRESENT;
                req_feats |= H5VK_FEAT_SHADER_F16;
            }
        } else if (next->sType == VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES) {
            const VkPhysicalDeviceVulkan12Features *v12 = (const VkPhysicalDeviceVulkan12Features *)next;
            if (v12->shaderFloat16) {
                if (!has_f16) return VK_ERROR_FEATURE_NOT_PRESENT;
                req_feats |= H5VK_FEAT_SHADER_F16;
            }
            if (v12->bufferDeviceAddress) return VK_ERROR_FEATURE_NOT_PRESENT;
        }
    }

    H5Device *dev = (H5Device *)calloc(1, sizeof(*dev));
    if (!dev) return VK_ERROR_OUT_OF_HOST_MEMORY;
    set_loader_magic_value(dev);
    dev->phys = pd;
    dev->id = next_id();
    dev->idle_gen = 1u;
    pthread_mutex_init(&dev->mu, NULL);
    set_loader_magic_value(&dev->queue);
    dev->queue.dev = dev;
    dev->queue.family = 0;
    dev->queue.index = 0;

    H5VkAdapterInfoWire *wire = (H5VkAdapterInfoWire *)calloc(1, sizeof(*wire));
    if (!wire) {
        free(dev);
        return VK_ERROR_OUT_OF_HOST_MEMORY;
    }
    uint32_t out_ptr = h5vk_guest_ptr(wire);
    if (!out_ptr) {
        free(wire);
        free(dev);
        return VK_ERROR_OUT_OF_HOST_MEMORY;
    }

    uint32_t args[4] = { dev->id, req_feats, out_ptr, (uint32_t)sizeof(*wire) };
    uint32_t res[8] = { 0 };
    if (!h5vk_ring_call(H5VK_OP_CREATE_DEVICE, args, 4, res)) {
        free(wire);
        free(dev);
        return VK_ERROR_DEVICE_LOST;
    }
    VkResult rc = (VkResult)(int32_t)res[0];
    if (rc != VK_SUCCESS) {
        free(wire);
        free(dev);
        return rc;
    }
    dev->info = res[1] >= sizeof(*wire) ? *wire : pd->info;
    free(wire);
    *pDevice = (VkDevice)dev;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyDevice(VkDevice device, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev) return;
    uint32_t args[1] = { dev->id };
    uint32_t res[8] = { 0 };
    h5vk_ring_call(H5VK_OP_DESTROY_DEVICE, args, 1, res);
    free(dev->readbacks);
    free(dev->inflight_fused);
    free(dev->inflight_rb_submits);
    pthread_mutex_destroy(&dev->mu);
    free(dev);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetDeviceQueue(
    VkDevice device, uint32_t queueFamilyIndex, uint32_t queueIndex, VkQueue *pQueue) {
    (void)queueFamilyIndex; (void)queueIndex;
    H5Device *dev = (H5Device *)device;
    if (dev && pQueue) *pQueue = (VkQueue)&dev->queue;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetDeviceQueue2(
    VkDevice device, const VkDeviceQueueInfo2 *pQueueInfo, VkQueue *pQueue) {
    if (!pQueueInfo) return;
    h5_vkGetDeviceQueue(device, pQueueInfo->queueFamilyIndex, pQueueInfo->queueIndex, pQueue);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkQueueWaitIdle(VkQueue queue) {
    H5Queue *q = (H5Queue *)queue;
    if (!q || !q->dev) return VK_ERROR_DEVICE_LOST;
    H5Device *dev = q->dev;
    pthread_mutex_lock(&dev->mu);
    uint64_t wait_seq = dev->submit_seq;
    pthread_mutex_unlock(&dev->mu);
    uint32_t args[1] = { dev->id };
    uint32_t res[8] = { 0 };
    if (!h5vk_ring_call(H5VK_OP_QUEUE_WAIT_IDLE, args, 1, res)) return VK_ERROR_DEVICE_LOST;
    VkResult rc = (VkResult)(int32_t)res[0];
    if (rc != VK_SUCCESS) return rc;
    pthread_mutex_lock(&dev->mu);
    dev->idle_gen++;
    pthread_mutex_unlock(&dev->mu);
    return complete_submits(dev, wait_seq, 1);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkDeviceWaitIdle(VkDevice device) {
    H5Device *dev = (H5Device *)device;
    if (!dev) return VK_ERROR_DEVICE_LOST;
    return h5_vkQueueWaitIdle((VkQueue)&dev->queue);
}

/* ---------- Memory & Buffers ---------- */

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkAllocateMemory(
    VkDevice device, const VkMemoryAllocateInfo *pAllocateInfo,
    const VkAllocationCallbacks *pAllocator, VkDeviceMemory *pMemory) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pAllocateInfo || !pMemory) return VK_ERROR_OUT_OF_DEVICE_MEMORY;
    if (pAllocateInfo->memoryTypeIndex > 1 || pAllocateInfo->allocationSize == 0) {
        return VK_ERROR_OUT_OF_DEVICE_MEMORY;
    }
    uint64_t size = pAllocateInfo->allocationSize;
    uint64_t aligned = align_up64(size, 4ull);
    H5DeviceMemory *mem = (H5DeviceMemory *)calloc(1, sizeof(*mem));
    if (!mem) return VK_ERROR_OUT_OF_HOST_MEMORY;
    mem->dev = dev;
    mem->id = next_id();
    mem->mem_type = pAllocateInfo->memoryTypeIndex;
    mem->size = size;
    mem->aligned_size = aligned;

    if (mem->mem_type == 1) {
        size_t map_len = (size_t)align_up64(aligned, 4096ull);
        void *p = mmap(NULL, map_len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (p == MAP_FAILED || !h5vk_guest_ptr(p)) {
            if (p != MAP_FAILED) munmap(p, map_len);
            free(mem);
            return VK_ERROR_OUT_OF_HOST_MEMORY;
        }
        mem->shadow = (uint8_t *)p;
    }

    uint32_t args[5] = { dev->id, mem->id, lo32(size), hi32(size), mem->mem_type };
    uint32_t res[8] = { 0 };
    if (!h5vk_ring_call(H5VK_OP_ALLOC_MEMORY, args, 5, res) || (int32_t)res[0] != VK_SUCCESS) {
        VkResult rc = (int32_t)res[0] ? (VkResult)(int32_t)res[0] : VK_ERROR_OUT_OF_DEVICE_MEMORY;
        if (mem->shadow) munmap(mem->shadow, (size_t)align_up64(aligned, 4096ull));
        free(mem);
        return rc;
    }

    *pMemory = (VkDeviceMemory)(uintptr_t)mem;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkFreeMemory(
    VkDevice device, VkDeviceMemory memory, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    H5DeviceMemory *mem = (H5DeviceMemory *)(uintptr_t)memory;
    if (!dev || !mem) return;
    pthread_mutex_lock(&dev->mu);
    mem->freed = 1;
    int need_sync = (mem->mem_type == 1 && mem_has_inflight_fused_locked(dev, mem));
    for (size_t i = 0; i < dev->inflight_fused_len; i++) {
        if (dev->inflight_fused[i].mem == mem) dev->inflight_fused[i].mem = NULL;
    }
    for (size_t i = 0; i < dev->readbacks_len; i++) {
        if (dev->readbacks[i].mem == mem) dev->readbacks[i].mem = NULL;
    }
    pthread_mutex_unlock(&dev->mu);

    if (need_sync) {
        uint32_t args[3] = { dev->id, mem->id, 1u };
        uint32_t res[8] = { 0 };
        h5vk_ring_call(H5VK_OP_FREE_MEMORY, args, 3, res);
    } else {
        uint32_t args[2] = { dev->id, mem->id };
        h5vk_ring_send(H5VK_OP_FREE_MEMORY, args, 2);
    }
    free(mem->stale_ranges);
    if (mem->shadow) munmap(mem->shadow, (size_t)align_up64(mem->aligned_size, 4096ull));
    free(mem);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkMapMemory(
    VkDevice device, VkDeviceMemory memory, VkDeviceSize offset, VkDeviceSize size,
    VkMemoryMapFlags flags, void **ppData) {
    (void)flags;
    H5Device *dev = (H5Device *)device;
    H5DeviceMemory *mem = (H5DeviceMemory *)(uintptr_t)memory;
    if (!dev || !mem || !ppData) return VK_ERROR_MEMORY_MAP_FAILED;
    if (mem->mem_type != 1 || !mem->shadow || offset > mem->size) return VK_ERROR_MEMORY_MAP_FAILED;
    uint64_t eff_size = (size == VK_WHOLE_SIZE) ? (mem->size - offset) : size;
    if (eff_size > mem->size - offset) return VK_ERROR_MEMORY_MAP_FAILED;

    /* If a fused readback into shadow is still in flight, finish it before returning the host pointer. */
    pthread_mutex_lock(&dev->mu);
    int wait_fused = mem_has_inflight_fused_locked(dev, mem);
    pthread_mutex_unlock(&dev->mu);
    if (wait_fused) {
        if (h5_vkQueueWaitIdle((VkQueue)&dev->queue) != VK_SUCCESS) return VK_ERROR_MEMORY_MAP_FAILED;
    }

    /* If GPU previously wrote to this memory while unmapped, ensure shadow reflects GPU bytes. */
    if (mem->has_gpu_dirty) {
        VkResult r = readback_mem_range(dev, mem, mem->gpu_dirty_lo, mem->gpu_dirty_hi - mem->gpu_dirty_lo);
        if (r != VK_SUCCESS) return VK_ERROR_MEMORY_MAP_FAILED;
        mem->has_gpu_dirty = 0;
        mem->gpu_dirty_lo = 0;
        mem->gpu_dirty_hi = 0;
    }

    mem->mapped = 1;
    mem->map_off = offset;
    mem->map_size = eff_size;
    *ppData = mem->shadow + offset;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkUnmapMemory(VkDevice device, VkDeviceMemory memory) {
    H5Device *dev = (H5Device *)device;
    H5DeviceMemory *mem = (H5DeviceMemory *)(uintptr_t)memory;
    if (!dev || !mem || !mem->mapped) return;
    pthread_mutex_lock(&dev->mu);
    int need_wait = mem_has_inflight_fused_locked(dev, mem) || mem->has_gpu_dirty;
    pthread_mutex_unlock(&dev->mu);
    VkResult wait_rc = VK_SUCCESS;
    if (need_wait) {
        /* Drain pending GPU writes into shadow first so uploading mapped range preserves both GPU and disjoint CPU writes. */
        wait_rc = h5_vkQueueWaitIdle((VkQueue)&dev->queue);
        if (wait_rc == VK_SUCCESS && mem->has_gpu_dirty) {
            if (readback_mem_range(dev, mem, mem->gpu_dirty_lo, mem->gpu_dirty_hi - mem->gpu_dirty_lo) == VK_SUCCESS) {
                mem->has_gpu_dirty = 0;
                mem->gpu_dirty_lo = 0;
                mem->gpu_dirty_hi = 0;
            }
        }
    }
    if (wait_rc == VK_SUCCESS && !mem->has_gpu_dirty && mem->map_size > 0) {
        if (upload_mem_range(dev, mem, mem->map_off, mem->map_size) == VK_SUCCESS) {
            clear_gpu_buf_stale_range(mem, mem->map_off, mem->map_size);
        }
    }
    mem->mapped = 0;
    mem->map_off = 0;
    mem->map_size = 0;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkFlushMappedMemoryRanges(
    VkDevice device, uint32_t memoryRangeCount, const VkMappedMemoryRange *pMemoryRanges) {
    H5Device *dev = (H5Device *)device;
    if (!dev) return VK_ERROR_DEVICE_LOST;
    for (uint32_t i = 0; i < memoryRangeCount; i++) {
        H5DeviceMemory *mem = (H5DeviceMemory *)(uintptr_t)pMemoryRanges[i].memory;
        if (!mem || mem->mem_type != 1) continue;
        uint64_t off = pMemoryRanges[i].offset;
        if (off >= mem->size) continue;
        uint64_t sz = (pMemoryRanges[i].size == VK_WHOLE_SIZE) ? (mem->size - off) : pMemoryRanges[i].size;
        if (sz > mem->size - off) sz = mem->size - off;
        if (sz == 0) continue;
        pthread_mutex_lock(&dev->mu);
        int wait_fused = mem_has_inflight_fused_locked(dev, mem);
        pthread_mutex_unlock(&dev->mu);
        if (wait_fused) {
            VkResult wrc = h5_vkQueueWaitIdle((VkQueue)&dev->queue);
            if (wrc != VK_SUCCESS) return wrc;
        }
        VkResult rc = upload_mem_range(dev, mem, off, sz);
        if (rc != VK_SUCCESS) return rc;
        clear_gpu_buf_stale_range(mem, off, sz);
    }
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkInvalidateMappedMemoryRanges(
    VkDevice device, uint32_t memoryRangeCount, const VkMappedMemoryRange *pMemoryRanges) {
    H5Device *dev = (H5Device *)device;
    if (!dev) return VK_ERROR_DEVICE_LOST;
    for (uint32_t i = 0; i < memoryRangeCount; i++) {
        H5DeviceMemory *mem = (H5DeviceMemory *)(uintptr_t)pMemoryRanges[i].memory;
        if (!mem || mem->mem_type != 1) continue;
        uint64_t off = pMemoryRanges[i].offset;
        if (off >= mem->size) continue;
        uint64_t sz = (pMemoryRanges[i].size == VK_WHOLE_SIZE) ? (mem->size - off) : pMemoryRanges[i].size;
        if (sz > mem->size - off) sz = mem->size - off;
        if (sz == 0) continue;
        pthread_mutex_lock(&dev->mu);
        int wait_fused = mem_has_inflight_fused_locked(dev, mem);
        pthread_mutex_unlock(&dev->mu);
        if (wait_fused) {
            VkResult wrc = h5_vkQueueWaitIdle((VkQueue)&dev->queue);
            if (wrc != VK_SUCCESS) return wrc;
        }
        if (mem->has_gpu_dirty) {
            VkResult rc = readback_mem_range(dev, mem, off, sz);
            if (rc != VK_SUCCESS) return rc;
            uint64_t end = off + sz;
            if (off <= mem->gpu_dirty_lo && end >= mem->gpu_dirty_hi) {
                mem->has_gpu_dirty = 0;
                mem->gpu_dirty_lo = 0;
                mem->gpu_dirty_hi = 0;
            } else if (off <= mem->gpu_dirty_lo && end > mem->gpu_dirty_lo) {
                mem->gpu_dirty_lo = end;
            } else if (off < mem->gpu_dirty_hi && end >= mem->gpu_dirty_hi) {
                mem->gpu_dirty_hi = off;
            }
        }
    }
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetDeviceMemoryCommitment(
    VkDevice device, VkDeviceMemory memory, VkDeviceSize *pCommittedMemoryInBytes) {
    (void)device;
    H5DeviceMemory *mem = (H5DeviceMemory *)(uintptr_t)memory;
    if (pCommittedMemoryInBytes) *pCommittedMemoryInBytes = mem ? mem->aligned_size : 0;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateBuffer(
    VkDevice device, const VkBufferCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkBuffer *pBuffer) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pCreateInfo || !pBuffer) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5Buffer *buf = (H5Buffer *)calloc(1, sizeof(*buf));
    if (!buf) return VK_ERROR_OUT_OF_HOST_MEMORY;
    buf->dev = dev;
    buf->size = pCreateInfo->size;
    buf->usage = pCreateInfo->usage;
    *pBuffer = (VkBuffer)(uintptr_t)buf;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyBuffer(
    VkDevice device, VkBuffer buffer, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    free((H5Buffer *)(uintptr_t)buffer);
}

static void fill_buf_reqs(H5Device *dev, H5Buffer *buf, VkMemoryRequirements *req) {
    uint64_t align = dev->info.minStorageBufferOffsetAlignment;
    if (dev->info.minUniformBufferOffsetAlignment > align) align = dev->info.minUniformBufferOffsetAlignment;
    if (align < 256) align = 256;
    req->size = align_up64(buf->size ? buf->size : 4ull, 4ull);
    req->alignment = align;
    req->memoryTypeBits = 0x3u; /* Both DEVICE_LOCAL (0) and HOST_VISIBLE|COHERENT (1) */
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetBufferMemoryRequirements(
    VkDevice device, VkBuffer buffer, VkMemoryRequirements *pMemoryRequirements) {
    H5Device *dev = (H5Device *)device;
    H5Buffer *buf = (H5Buffer *)(uintptr_t)buffer;
    if (!dev || !buf || !pMemoryRequirements) return;
    fill_buf_reqs(dev, buf, pMemoryRequirements);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetBufferMemoryRequirements2(
    VkDevice device, const VkBufferMemoryRequirementsInfo2 *pInfo, VkMemoryRequirements2 *pMemoryRequirements) {
    if (!pInfo || !pMemoryRequirements) return;
    h5_vkGetBufferMemoryRequirements(device, pInfo->buffer, &pMemoryRequirements->memoryRequirements);
    for (VkBaseOutStructure *next = (VkBaseOutStructure *)pMemoryRequirements->pNext; next; next = next->pNext) {
        if (next->sType == VK_STRUCTURE_TYPE_MEMORY_DEDICATED_REQUIREMENTS) {
            VkMemoryDedicatedRequirements *dr = (VkMemoryDedicatedRequirements *)next;
            dr->prefersDedicatedAllocation = VK_FALSE;
            dr->requiresDedicatedAllocation = VK_FALSE;
        }
    }
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkBindBufferMemory(
    VkDevice device, VkBuffer buffer, VkDeviceMemory memory, VkDeviceSize memoryOffset) {
    (void)device;
    H5Buffer *buf = (H5Buffer *)(uintptr_t)buffer;
    H5DeviceMemory *mem = (H5DeviceMemory *)(uintptr_t)memory;
    if (!buf || !mem || memoryOffset > mem->aligned_size || buf->size > mem->aligned_size - memoryOffset) {
        return VK_ERROR_OUT_OF_DEVICE_MEMORY;
    }
    buf->mem = mem;
    buf->mem_offset = memoryOffset;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkBindBufferMemory2(
    VkDevice device, uint32_t bindInfoCount, const VkBindBufferMemoryInfo *pBindInfos) {
    for (uint32_t i = 0; i < bindInfoCount; i++) {
        VkResult rc = h5_vkBindBufferMemory(device, pBindInfos[i].buffer, pBindInfos[i].memory, pBindInfos[i].memoryOffset);
        if (rc != VK_SUCCESS) return rc;
    }
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateBufferView(
    VkDevice device, const VkBufferViewCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkBufferView *pView) {
    (void)device; (void)pAllocator;
    if (!pCreateInfo || !pView) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5BufferView *v = (H5BufferView *)calloc(1, sizeof(*v));
    if (!v) return VK_ERROR_OUT_OF_HOST_MEMORY;
    v->buf = (H5Buffer *)(uintptr_t)pCreateInfo->buffer;
    v->format = pCreateInfo->format;
    v->offset = pCreateInfo->offset;
    v->range = pCreateInfo->range;
    *pView = (VkBufferView)(uintptr_t)v;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyBufferView(
    VkDevice device, VkBufferView bufferView, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    free((H5BufferView *)(uintptr_t)bufferView);
}

/* ---------- Shaders, Descriptors & Compute Pipelines ---------- */

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateShaderModule(
    VkDevice device, const VkShaderModuleCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkShaderModule *pShaderModule) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pCreateInfo || !pShaderModule || !pCreateInfo->pCode || pCreateInfo->codeSize < 20) {
        return VK_ERROR_INVALID_SHADER_NV;
    }
    uint32_t spv_ptr = h5vk_guest_ptr(pCreateInfo->pCode);
    if (!spv_ptr) return VK_ERROR_OUT_OF_HOST_MEMORY;

    H5ShaderModule *mod = (H5ShaderModule *)calloc(1, sizeof(*mod));
    if (!mod) return VK_ERROR_OUT_OF_HOST_MEMORY;
    mod->dev = dev;
    mod->id = next_id();

    uint32_t args[4] = { dev->id, mod->id, spv_ptr, (uint32_t)pCreateInfo->codeSize };
    uint32_t res[8] = { 0 };
    if (!h5vk_ring_call(H5VK_OP_CREATE_SHADER_MODULE, args, 4, res)) {
        free(mod);
        return VK_ERROR_DEVICE_LOST;
    }
    VkResult rc = (VkResult)(int32_t)res[0];
    if (rc != VK_SUCCESS) {
        free(mod);
        return rc;
    }
    *pShaderModule = (VkShaderModule)(uintptr_t)mod;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyShaderModule(
    VkDevice device, VkShaderModule shaderModule, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    H5ShaderModule *mod = (H5ShaderModule *)(uintptr_t)shaderModule;
    if (!dev || !mod) return;
    uint32_t args[2] = { dev->id, mod->id };
    h5vk_ring_send(H5VK_OP_DESTROY_SHADER_MODULE, args, 2);
    free(mod);
}

static int cmp_u32(const void *a, const void *b) {
    uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
    return (x > y) - (x < y);
}

static int cmp_binding(const void *a, const void *b) {
    uint32_t x = ((const H5SetBindingLayout *)a)->binding;
    uint32_t y = ((const H5SetBindingLayout *)b)->binding;
    return (x > y) - (x < y);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateDescriptorSetLayout(
    VkDevice device, const VkDescriptorSetLayoutCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkDescriptorSetLayout *pSetLayout) {
    (void)device; (void)pAllocator;
    if (!pCreateInfo || !pSetLayout) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5DescriptorSetLayout *l = (H5DescriptorSetLayout *)calloc(1, sizeof(*l));
    if (!l) return VK_ERROR_OUT_OF_HOST_MEMORY;
    l->binding_count = pCreateInfo->bindingCount;
    if (l->binding_count > 0) {
        l->bindings = (H5SetBindingLayout *)calloc(l->binding_count, sizeof(H5SetBindingLayout));
        uint32_t *dyns = (uint32_t *)calloc(l->binding_count, sizeof(uint32_t));
        if (!l->bindings || !dyns) {
            free(l->bindings);
            free(dyns);
            free(l);
            return VK_ERROR_OUT_OF_HOST_MEMORY;
        }
        uint32_t dc = 0;
        for (uint32_t i = 0; i < l->binding_count; i++) {
            const VkDescriptorSetLayoutBinding *b = &pCreateInfo->pBindings[i];
            int is_dyn = (b->descriptorType == VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER_DYNAMIC ||
                          b->descriptorType == VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC);
            l->bindings[i] = (H5SetBindingLayout){ b->binding, b->descriptorType, b->descriptorCount, is_dyn };
            if (is_dyn) dyns[dc++] = b->binding;
        }
        qsort(l->bindings, l->binding_count, sizeof(H5SetBindingLayout), cmp_binding);
        if (dc > 0) {
            qsort(dyns, dc, sizeof(uint32_t), cmp_u32);
            l->dyn_bindings = dyns;
            l->dyn_count = dc;
        } else {
            free(dyns);
        }
    }
    *pSetLayout = (VkDescriptorSetLayout)(uintptr_t)l;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyDescriptorSetLayout(
    VkDevice device, VkDescriptorSetLayout descriptorSetLayout, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    H5DescriptorSetLayout *l = (H5DescriptorSetLayout *)(uintptr_t)descriptorSetLayout;
    if (!l) return;
    free(l->bindings);
    free(l->dyn_bindings);
    free(l);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkGetDescriptorSetLayoutSupport(
    VkDevice device, const VkDescriptorSetLayoutCreateInfo *pCreateInfo, VkDescriptorSetLayoutSupport *pSupport) {
    (void)device; (void)pCreateInfo;
    if (pSupport) pSupport->supported = VK_TRUE;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreatePipelineLayout(
    VkDevice device, const VkPipelineLayoutCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkPipelineLayout *pPipelineLayout) {
    (void)device; (void)pAllocator;
    if (!pCreateInfo || !pPipelineLayout) return VK_ERROR_OUT_OF_HOST_MEMORY;
    if (pCreateInfo->setLayoutCount > H5VK_MAX_SETS) return VK_ERROR_INITIALIZATION_FAILED;
    H5PipelineLayout *pl = (H5PipelineLayout *)calloc(1, sizeof(*pl));
    if (!pl) return VK_ERROR_OUT_OF_HOST_MEMORY;
    pl->set_count = pCreateInfo->setLayoutCount;
    for (uint32_t i = 0; i < pl->set_count; i++) {
        pl->sets[i] = (H5DescriptorSetLayout *)(uintptr_t)pCreateInfo->pSetLayouts[i];
    }
    for (uint32_t i = 0; i < pCreateInfo->pushConstantRangeCount; i++) {
        uint32_t end = pCreateInfo->pPushConstantRanges[i].offset + pCreateInfo->pPushConstantRanges[i].size;
        if (end > pl->pc_size) pl->pc_size = end;
    }
    *pPipelineLayout = (VkPipelineLayout)(uintptr_t)pl;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyPipelineLayout(
    VkDevice device, VkPipelineLayout pipelineLayout, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    free((H5PipelineLayout *)(uintptr_t)pipelineLayout);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateDescriptorPool(
    VkDevice device, const VkDescriptorPoolCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkDescriptorPool *pDescriptorPool) {
    (void)pCreateInfo; (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pDescriptorPool) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5DescriptorPool *pool = (H5DescriptorPool *)calloc(1, sizeof(*pool));
    if (!pool) return VK_ERROR_OUT_OF_HOST_MEMORY;
    pool->dev = dev;
    *pDescriptorPool = (VkDescriptorPool)(uintptr_t)pool;
    return VK_SUCCESS;
}

static void free_descriptor_set(H5DescriptorSet *ds) {
    if (!ds) return;
    free(ds->entries);
    free(ds->dyn_bindings);
    free(ds);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkResetDescriptorPool(
    VkDevice device, VkDescriptorPool descriptorPool, VkDescriptorPoolResetFlags flags) {
    (void)device; (void)flags;
    H5DescriptorPool *pool = (H5DescriptorPool *)(uintptr_t)descriptorPool;
    if (!pool) return VK_SUCCESS;
    for (size_t i = 0; i < pool->sets_len; i++) free_descriptor_set(pool->sets[i]);
    pool->sets_len = 0;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyDescriptorPool(
    VkDevice device, VkDescriptorPool descriptorPool, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    H5DescriptorPool *pool = (H5DescriptorPool *)(uintptr_t)descriptorPool;
    if (!pool) return;
    h5_vkResetDescriptorPool(device, descriptorPool, 0);
    free(pool->sets);
    free(pool);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkAllocateDescriptorSets(
    VkDevice device, const VkDescriptorSetAllocateInfo *pAllocateInfo, VkDescriptorSet *pDescriptorSets) {
    (void)device;
    if (!pAllocateInfo || !pDescriptorSets) return VK_ERROR_OUT_OF_POOL_MEMORY;
    H5DescriptorPool *pool = (H5DescriptorPool *)(uintptr_t)pAllocateInfo->descriptorPool;
    for (uint32_t i = 0; i < pAllocateInfo->descriptorSetCount; i++) {
        H5DescriptorSetLayout *l = (H5DescriptorSetLayout *)(uintptr_t)pAllocateInfo->pSetLayouts[i];
        H5DescriptorSet *ds = (H5DescriptorSet *)calloc(1, sizeof(*ds));
        if (!ds) return VK_ERROR_OUT_OF_HOST_MEMORY;
        ds->pool = pool;
        if (l && l->binding_count > 0) {
            ds->entry_count = l->binding_count;
            ds->entries = (H5DescEntry *)calloc(ds->entry_count, sizeof(H5DescEntry));
            if (!ds->entries) {
                free(ds);
                return VK_ERROR_OUT_OF_HOST_MEMORY;
            }
            for (uint32_t j = 0; j < ds->entry_count; j++) {
                ds->entries[j].binding = l->bindings[j].binding;
                ds->entries[j].type = l->bindings[j].type;
            }
        }
        if (l && l->dyn_count > 0) {
            ds->dyn_count = l->dyn_count;
            ds->dyn_bindings = (uint32_t *)malloc(ds->dyn_count * sizeof(uint32_t));
            if (ds->dyn_bindings) memcpy(ds->dyn_bindings, l->dyn_bindings, ds->dyn_count * sizeof(uint32_t));
        }
        if (pool) {
            if (pool->sets_len == pool->sets_cap) {
                size_t nc = pool->sets_cap ? pool->sets_cap * 2 : 16;
                H5DescriptorSet **ns = (H5DescriptorSet **)realloc(pool->sets, nc * sizeof(*ns));
                if (!ns) {
                    free_descriptor_set(ds);
                    return VK_ERROR_OUT_OF_HOST_MEMORY;
                }
                pool->sets = ns;
                pool->sets_cap = nc;
            }
            pool->sets[pool->sets_len++] = ds;
        }
        pDescriptorSets[i] = (VkDescriptorSet)(uintptr_t)ds;
    }
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkFreeDescriptorSets(
    VkDevice device, VkDescriptorPool descriptorPool, uint32_t descriptorSetCount, const VkDescriptorSet *pDescriptorSets) {
    (void)device;
    H5DescriptorPool *pool = (H5DescriptorPool *)(uintptr_t)descriptorPool;
    for (uint32_t i = 0; i < descriptorSetCount; i++) {
        H5DescriptorSet *ds = (H5DescriptorSet *)(uintptr_t)pDescriptorSets[i];
        if (!ds) continue;
        if (pool) {
            for (size_t j = 0; j < pool->sets_len; j++) {
                if (pool->sets[j] == ds) {
                    pool->sets[j] = pool->sets[--pool->sets_len];
                    break;
                }
            }
        }
        free_descriptor_set(ds);
    }
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkUpdateDescriptorSets(
    VkDevice device, uint32_t descriptorWriteCount, const VkWriteDescriptorSet *pDescriptorWrites,
    uint32_t descriptorCopyCount, const VkCopyDescriptorSet *pDescriptorCopies) {
    (void)device;
    for (uint32_t i = 0; i < descriptorWriteCount; i++) {
        const VkWriteDescriptorSet *w = &pDescriptorWrites[i];
        H5DescriptorSet *ds = (H5DescriptorSet *)(uintptr_t)w->dstSet;
        if (!ds || w->descriptorCount == 0) continue;
        uint32_t start = ds->entry_count;
        for (uint32_t e = 0; e < ds->entry_count; e++) {
            if (ds->entries[e].binding == w->dstBinding) {
                start = e;
                break;
            }
        }
        if (start >= ds->entry_count) continue;
        /* Per Vulkan spec §14.2.4, descriptorCount exceeding the binding's array count spills
         * sequentially into subsequent consecutive bindings in ascending binding order. */
        for (uint32_t k = 0; k < w->descriptorCount && (start + k) < ds->entry_count; k++) {
            H5DescEntry *ent = &ds->entries[start + k];
            ent->type = w->descriptorType;
            if (w->pBufferInfo) {
                ent->buf = (H5Buffer *)(uintptr_t)w->pBufferInfo[k].buffer;
                ent->offset = w->pBufferInfo[k].offset;
                ent->range = w->pBufferInfo[k].range;
            } else if (w->pTexelBufferView) {
                H5BufferView *bv = (H5BufferView *)(uintptr_t)w->pTexelBufferView[k];
                if (bv) {
                    ent->buf = bv->buf;
                    ent->offset = bv->offset;
                    ent->range = bv->range;
                } else {
                    ent->buf = NULL;
                    ent->offset = 0;
                    ent->range = 0;
                }
            }
        }
    }
    for (uint32_t i = 0; i < descriptorCopyCount; i++) {
        const VkCopyDescriptorSet *cp = &pDescriptorCopies[i];
        H5DescriptorSet *src = (H5DescriptorSet *)(uintptr_t)cp->srcSet;
        H5DescriptorSet *dst = (H5DescriptorSet *)(uintptr_t)cp->dstSet;
        if (!src || !dst || cp->descriptorCount == 0) continue;
        uint32_t si = src->entry_count, di = dst->entry_count;
        for (uint32_t e = 0; e < src->entry_count; e++)
            if (src->entries[e].binding == cp->srcBinding) { si = e; break; }
        for (uint32_t e = 0; e < dst->entry_count; e++)
            if (dst->entries[e].binding == cp->dstBinding) { di = e; break; }
        for (uint32_t k = 0; k < cp->descriptorCount && (si + k) < src->entry_count && (di + k) < dst->entry_count; k++) {
            H5DescEntry *se = &src->entries[si + k];
            H5DescEntry *de = &dst->entries[di + k];
            de->type = se->type;
            de->buf = se->buf;
            de->offset = se->offset;
            de->range = se->range;
        }
    }
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreatePipelineCache(
    VkDevice device, const VkPipelineCacheCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkPipelineCache *pPipelineCache) {
    (void)device; (void)pCreateInfo; (void)pAllocator;
    H5PipelineCache *pc = (H5PipelineCache *)calloc(1, sizeof(*pc));
    if (!pc) return VK_ERROR_OUT_OF_HOST_MEMORY;
    pc->magic = 0x48355043u;
    *pPipelineCache = (VkPipelineCache)(uintptr_t)pc;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyPipelineCache(
    VkDevice device, VkPipelineCache pipelineCache, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    free((H5PipelineCache *)(uintptr_t)pipelineCache);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkGetPipelineCacheData(
    VkDevice device, VkPipelineCache pipelineCache, size_t *pDataSize, void *pData) {
    (void)device; (void)pipelineCache; (void)pData;
    if (pDataSize) *pDataSize = 0;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkMergePipelineCaches(
    VkDevice device, VkPipelineCache dstCache, uint32_t srcCacheCount, const VkPipelineCache *pSrcCaches) {
    (void)device; (void)dstCache; (void)srcCacheCount; (void)pSrcCaches;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateComputePipelines(
    VkDevice device, VkPipelineCache pipelineCache, uint32_t createInfoCount,
    const VkComputePipelineCreateInfo *pCreateInfos, const VkAllocationCallbacks *pAllocator, VkPipeline *pPipelines) {
    (void)pipelineCache; (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pCreateInfos || !pPipelines) return VK_ERROR_INITIALIZATION_FAILED;

    VkResult overall = VK_SUCCESS;
    for (uint32_t i = 0; i < createInfoCount; i++) {
        pPipelines[i] = VK_NULL_HANDLE;
        const VkComputePipelineCreateInfo *ci = &pCreateInfos[i];
        H5ShaderModule *mod = (H5ShaderModule *)(uintptr_t)ci->stage.module;
        H5PipelineLayout *pl = (H5PipelineLayout *)(uintptr_t)ci->layout;
        if (!mod || ci->stage.stage != VK_SHADER_STAGE_COMPUTE_BIT) {
            overall = VK_ERROR_INVALID_SHADER_NV;
            continue;
        }
        const char *entry = ci->stage.pName ? ci->stage.pName : "main";
        uint32_t entry_len = (uint32_t)strlen(entry);
        uint32_t entry_pad = (entry_len + 3u) & ~3u;

        /* Pack VkSpecializationInfo into [count: u32, (id: u32, size: u32, lo: u32, hi: u32)*count]. */
        const VkSpecializationInfo *si = ci->stage.pSpecializationInfo;
        uint32_t spec_count = (si && si->mapEntryCount > 0 && si->pMapEntries && si->pData) ? si->mapEntryCount : 0u;
        uint32_t spec_bytes = spec_count ? (4u + spec_count * 16u) : 0u;

        uint32_t payload_bytes = 16u + entry_pad + spec_bytes;
        uint8_t *payload = (uint8_t *)calloc(1, payload_bytes);
        if (!payload) return VK_ERROR_OUT_OF_HOST_MEMORY;

        uint32_t hdr[4] = { entry_len, spec_bytes, 0u, pl ? pl->pc_size : 0u };
        memcpy(payload, hdr, 16u);
        memcpy(payload + 16u, entry, entry_len);
        if (spec_count > 0) {
            uint8_t *sp = payload + 16u + entry_pad;
            memcpy(sp, &spec_count, 4u);
            for (uint32_t k = 0; k < spec_count; k++) {
                const VkSpecializationMapEntry *e = &si->pMapEntries[k];
                uint64_t val = 0;
                uint32_t sz = (uint32_t)(e->size > 8 ? 8 : e->size);
                if (e->offset + sz <= si->dataSize) {
                    memcpy(&val, (const uint8_t *)si->pData + e->offset, sz);
                }
                uint32_t rec[4] = { e->constantID, sz, lo32(val), hi32(val) };
                memcpy(sp + 4u + k * 16u, rec, 16u);
            }
        }

        uint32_t max_groups = dev->info.maxBindGroups ? dev->info.maxBindGroups : H5VK_MAX_SETS;
        uint32_t pc_group_hint = max_groups > 0 ? max_groups - 1u : 3u;

        H5Pipeline *pipe = (H5Pipeline *)calloc(1, sizeof(*pipe));
        if (!pipe) {
            free(payload);
            return VK_ERROR_OUT_OF_HOST_MEMORY;
        }
        pipe->dev = dev;
        pipe->id = next_id();
        pipe->pc_group = pc_group_hint;

        uint32_t payload_ptr = h5vk_guest_ptr(payload);
        uint32_t args[6] = { dev->id, pipe->id, mod->id, pc_group_hint, payload_ptr, payload_bytes };
        uint32_t res[8] = { 0 };
        int ok = payload_ptr && h5vk_ring_call(H5VK_OP_CREATE_COMPUTE_PIPELINE, args, 6, res);
        free(payload);
        if (!ok) {
            free(pipe);
            return VK_ERROR_DEVICE_LOST;
        }
        VkResult rc = (VkResult)(int32_t)res[0];
        if (rc != VK_SUCCESS) {
            free(pipe);
            overall = rc;
            continue;
        }
        pPipelines[i] = (VkPipeline)(uintptr_t)pipe;
    }
    return overall;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyPipeline(
    VkDevice device, VkPipeline pipeline, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    H5Pipeline *pipe = (H5Pipeline *)(uintptr_t)pipeline;
    if (!dev || !pipe) return;
    uint32_t args[2] = { dev->id, pipe->id };
    h5vk_ring_send(H5VK_OP_DESTROY_PIPELINE, args, 2);
    free(pipe);
}

/* ---------- Command Pools & Command Buffers ---------- */

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateCommandPool(
    VkDevice device, const VkCommandPoolCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkCommandPool *pCommandPool) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pCreateInfo || !pCommandPool) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5CommandPool *pool = (H5CommandPool *)calloc(1, sizeof(*pool));
    if (!pool) return VK_ERROR_OUT_OF_HOST_MEMORY;
    pool->dev = dev;
    pool->queue_family = pCreateInfo->queueFamilyIndex;
    *pCommandPool = (VkCommandPool)(uintptr_t)pool;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyCommandPool(
    VkDevice device, VkCommandPool commandPool, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    free((H5CommandPool *)(uintptr_t)commandPool);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkResetCommandPool(
    VkDevice device, VkCommandPool commandPool, VkCommandPoolResetFlags flags) {
    (void)device; (void)commandPool; (void)flags;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkAllocateCommandBuffers(
    VkDevice device, const VkCommandBufferAllocateInfo *pAllocateInfo, VkCommandBuffer *pCommandBuffers) {
    H5Device *dev = (H5Device *)device;
    if (!dev || !pAllocateInfo || !pCommandBuffers) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5CommandPool *pool = (H5CommandPool *)(uintptr_t)pAllocateInfo->commandPool;
    for (uint32_t i = 0; i < pAllocateInfo->commandBufferCount; i++) {
        H5CommandBuffer *cb = (H5CommandBuffer *)calloc(1, sizeof(*cb));
        if (!cb) return VK_ERROR_OUT_OF_HOST_MEMORY;
        set_loader_magic_value(cb);
        cb->dev = dev;
        cb->pool = pool;
        pCommandBuffers[i] = (VkCommandBuffer)cb;
    }
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkFreeCommandBuffers(
    VkDevice device, VkCommandPool commandPool, uint32_t commandBufferCount, const VkCommandBuffer *pCommandBuffers) {
    (void)device; (void)commandPool;
    for (uint32_t i = 0; i < commandBufferCount; i++) {
        H5CommandBuffer *cb = (H5CommandBuffer *)pCommandBuffers[i];
        if (!cb) continue;
        cmd_clear_bound(cb);
        free(cb->words);
        free(cb->reads);
        free(cb->writes);
        free(cb->copies);
        free(cb);
    }
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkBeginCommandBuffer(
    VkCommandBuffer commandBuffer, const VkCommandBufferBeginInfo *pBeginInfo) {
    (void)pBeginInfo;
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    if (!cb) return VK_ERROR_OUT_OF_HOST_MEMORY;
    cmd_reset_data(cb);
    cb->recording = 1;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkEndCommandBuffer(VkCommandBuffer commandBuffer) {
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    if (!cb) return VK_ERROR_OUT_OF_HOST_MEMORY;
    cb->recording = 0;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkResetCommandBuffer(
    VkCommandBuffer commandBuffer, VkCommandBufferResetFlags flags) {
    (void)flags;
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    if (!cb) return VK_SUCCESS;
    cmd_reset_data(cb);
    cb->recording = 0;
    return VK_SUCCESS;
}

/* ---------- Command Recording ---------- */

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdBindPipeline(
    VkCommandBuffer commandBuffer, VkPipelineBindPoint pipelineBindPoint, VkPipeline pipeline) {
    if (pipelineBindPoint != VK_PIPELINE_BIND_POINT_COMPUTE) return;
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    H5Pipeline *pipe = (H5Pipeline *)(uintptr_t)pipeline;
    if (!cb || !pipe || !cmd_reserve(cb, 3)) return;
    cb->words[cb->len++] = H5VK_CMD_BIND_PIPELINE;
    cb->words[cb->len++] = 3u;
    cb->words[cb->len++] = pipe->id;
}

static uint32_t lookup_dyn_offset(
    const uint32_t *dyn_bindings, uint32_t dyn_count,
    const uint32_t *dyn_offsets, uint32_t dyn_off_count, uint32_t binding) {
    for (uint32_t i = 0; i < dyn_count && i < dyn_off_count; i++) {
        if (dyn_bindings[i] == binding) return dyn_offsets[i];
    }
    return 0;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdBindDescriptorSets(
    VkCommandBuffer commandBuffer, VkPipelineBindPoint pipelineBindPoint, VkPipelineLayout layout,
    uint32_t firstSet, uint32_t descriptorSetCount, const VkDescriptorSet *pDescriptorSets,
    uint32_t dynamicOffsetCount, const uint32_t *pDynamicOffsets) {
    (void)layout;
    if (pipelineBindPoint != VK_PIPELINE_BIND_POINT_COMPUTE) return;
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    if (!cb) return;

    uint32_t dyn_cursor = 0;
    for (uint32_t s = 0; s < descriptorSetCount; s++) {
        uint32_t set_idx = firstSet + s;
        H5DescriptorSet *ds = (H5DescriptorSet *)(uintptr_t)pDescriptorSets[s];
        if (!ds || set_idx >= H5VK_MAX_SETS) continue;

        uint32_t set_dyn_avail = (dyn_cursor < dynamicOffsetCount) ? (dynamicOffsetCount - dyn_cursor) : 0u;
        uint32_t set_dyn_use = ds->dyn_count < set_dyn_avail ? ds->dyn_count : set_dyn_avail;
        const uint32_t *set_dyn_ptr = (set_dyn_use > 0 && pDynamicOffsets) ? (pDynamicOffsets + dyn_cursor) : NULL;
        dyn_cursor += ds->dyn_count;

        /* Count bound entries with valid bound buffer memory. */
        uint32_t valid_count = 0;
        for (uint32_t e = 0; e < ds->entry_count; e++) {
            if (ds->entries[e].buf && ds->entries[e].buf->mem) valid_count++;
        }

        uint32_t wc = 4u + valid_count * 7u;
        if (!cmd_reserve(cb, wc)) return;
        cb->words[cb->len++] = H5VK_CMD_BIND_DESCRIPTOR_SET;
        cb->words[cb->len++] = wc;
        cb->words[cb->len++] = set_idx;
        cb->words[cb->len++] = valid_count;

        /* Save bound snapshot for dispatch-time HOST_VISIBLE tracking. */
        free(cb->bound_entries[set_idx]);
        free(cb->bound_dyn_offsets[set_idx]);
        free(cb->bound_dyn_bindings[set_idx]);
        cb->bound_entries[set_idx] = ds->entry_count ? (H5DescEntry *)malloc(ds->entry_count * sizeof(H5DescEntry)) : NULL;
        cb->bound_counts[set_idx] = cb->bound_entries[set_idx] ? ds->entry_count : 0;
        if (cb->bound_entries[set_idx]) memcpy(cb->bound_entries[set_idx], ds->entries, ds->entry_count * sizeof(H5DescEntry));
        cb->bound_dyn_offsets[set_idx] = set_dyn_use ? (uint32_t *)malloc(set_dyn_use * sizeof(uint32_t)) : NULL;
        cb->bound_dyn_counts[set_idx] = cb->bound_dyn_offsets[set_idx] ? set_dyn_use : 0;
        if (cb->bound_dyn_offsets[set_idx]) memcpy(cb->bound_dyn_offsets[set_idx], set_dyn_ptr, set_dyn_use * sizeof(uint32_t));
        cb->bound_dyn_bindings[set_idx] = ds->dyn_count ? (uint32_t *)malloc(ds->dyn_count * sizeof(uint32_t)) : NULL;
        if (cb->bound_dyn_bindings[set_idx]) memcpy(cb->bound_dyn_bindings[set_idx], ds->dyn_bindings, ds->dyn_count * sizeof(uint32_t));

        for (uint32_t e = 0; e < ds->entry_count; e++) {
            const H5DescEntry *ent = &ds->entries[e];
            if (!ent->buf || !ent->buf->mem) continue;
            int is_dyn = (ent->type == VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER_DYNAMIC ||
                          ent->type == VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC);
            uint32_t dyn_off = is_dyn ? lookup_dyn_offset(ds->dyn_bindings, ds->dyn_count, set_dyn_ptr, set_dyn_use, ent->binding) : 0u;
            uint64_t eff_off = ent->buf->mem_offset + ent->offset + dyn_off;
            uint64_t eff_sz = (ent->range == VK_WHOLE_SIZE)
                ? (ent->buf->size > ent->offset + dyn_off ? ent->buf->size - (ent->offset + dyn_off) : 0ull)
                : ent->range;
            if (eff_off + eff_sz > ent->buf->mem->aligned_size && eff_off < ent->buf->mem->aligned_size) {
                eff_sz = ent->buf->mem->aligned_size - eff_off;
            }
            uint32_t is_uniform = (ent->type == VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER ||
                                   ent->type == VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER_DYNAMIC) ? 1u : 0u;
            cb->words[cb->len++] = ent->binding;
            cb->words[cb->len++] = ent->buf->mem->id;
            cb->words[cb->len++] = lo32(eff_off);
            cb->words[cb->len++] = hi32(eff_off);
            cb->words[cb->len++] = lo32(eff_sz);
            cb->words[cb->len++] = hi32(eff_sz);
            cb->words[cb->len++] = is_uniform;
        }
    }
}

static void record_dispatch_mem_touches(H5CommandBuffer *cb, size_t word_pos) {
    for (uint32_t s = 0; s < H5VK_MAX_SETS; s++) {
        for (uint32_t e = 0; e < cb->bound_counts[s]; e++) {
            const H5DescEntry *ent = &cb->bound_entries[s][e];
            if (!ent->buf || !ent->buf->mem || ent->buf->mem->mem_type != 1) continue;
            int is_dyn = (ent->type == VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER_DYNAMIC ||
                          ent->type == VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC);
            uint32_t dyn_off = is_dyn
                ? lookup_dyn_offset(cb->bound_dyn_bindings[s], cb->bound_dyn_counts[s],
                                    cb->bound_dyn_offsets[s], cb->bound_dyn_counts[s], ent->binding)
                : 0u;
            uint64_t eff_off = ent->buf->mem_offset + ent->offset + dyn_off;
            uint64_t eff_sz = (ent->range == VK_WHOLE_SIZE)
                ? (ent->buf->size > ent->offset + dyn_off ? ent->buf->size - (ent->offset + dyn_off) : 0ull)
                : ent->range;
            if (eff_sz == 0) continue;
            cmd_push_ref(&cb->reads, &cb->reads_len, &cb->reads_cap, ent->buf->mem, eff_off, eff_sz, word_pos, -1);
            if (ent->type == VK_DESCRIPTOR_TYPE_STORAGE_BUFFER ||
                ent->type == VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC) {
                cmd_push_ref(&cb->writes, &cb->writes_len, &cb->writes_cap, ent->buf->mem, eff_off, eff_sz, word_pos, -1);
            }
        }
    }
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdPushConstants(
    VkCommandBuffer commandBuffer, VkPipelineLayout layout, VkShaderStageFlags stageFlags,
    uint32_t offset, uint32_t size, const void *pValues) {
    (void)layout; (void)stageFlags;
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    if (!cb || !pValues || size == 0 || offset + size > H5VK_MAX_PC_BYTES) return;
    uint32_t data_words = (size + 3u) / 4u;
    uint32_t wc = 4u + data_words;
    if (!cmd_reserve(cb, wc)) return;
    cb->words[cb->len++] = H5VK_CMD_PUSH_CONSTANTS;
    cb->words[cb->len++] = wc;
    cb->words[cb->len++] = offset;
    cb->words[cb->len++] = size;
    cb->words[cb->len + data_words - 1u] = 0;
    memcpy(&cb->words[cb->len], pValues, size);
    cb->len += data_words;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdDispatch(
    VkCommandBuffer commandBuffer, uint32_t groupCountX, uint32_t groupCountY, uint32_t groupCountZ) {
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    if (!cb || !cmd_reserve(cb, 5)) return;
    record_dispatch_mem_touches(cb, cb->len);
    cb->words[cb->len++] = H5VK_CMD_DISPATCH;
    cb->words[cb->len++] = 5u;
    cb->words[cb->len++] = groupCountX;
    cb->words[cb->len++] = groupCountY;
    cb->words[cb->len++] = groupCountZ;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdDispatchIndirect(
    VkCommandBuffer commandBuffer, VkBuffer buffer, VkDeviceSize offset) {
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    H5Buffer *buf = (H5Buffer *)(uintptr_t)buffer;
    if (!cb || !buf || !buf->mem || !cmd_reserve(cb, 5)) return;
    size_t wpos = cb->len;
    record_dispatch_mem_touches(cb, wpos);
    uint64_t eff_off = buf->mem_offset + offset;
    cmd_push_ref(&cb->reads, &cb->reads_len, &cb->reads_cap, buf->mem, eff_off, 12ull, wpos, -1);
    cb->words[cb->len++] = H5VK_CMD_DISPATCH_INDIRECT;
    cb->words[cb->len++] = 5u;
    cb->words[cb->len++] = buf->mem->id;
    cb->words[cb->len++] = lo32(eff_off);
    cb->words[cb->len++] = hi32(eff_off);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdCopyBuffer(
    VkCommandBuffer commandBuffer, VkBuffer srcBuffer, VkBuffer dstBuffer,
    uint32_t regionCount, const VkBufferCopy *pRegions) {
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    H5Buffer *src = (H5Buffer *)(uintptr_t)srcBuffer;
    H5Buffer *dst = (H5Buffer *)(uintptr_t)dstBuffer;
    if (!cb || !src || !dst || !src->mem || !dst->mem || !pRegions) return;
    for (uint32_t i = 0; i < regionCount; i++) {
        uint64_t so = src->mem_offset + pRegions[i].srcOffset;
        uint64_t doff = dst->mem_offset + pRegions[i].dstOffset;
        uint64_t sz = pRegions[i].size;
        if (sz == 0) continue;
        if (!cmd_reserve(cb, 10)) return;
        size_t wpos = cb->len;
        int cidx = (int)cb->copies_len;
        int ridx = cmd_push_ref(&cb->reads, &cb->reads_len, &cb->reads_cap, src->mem, so, sz, wpos, cidx);
        int widx = cmd_push_ref(&cb->writes, &cb->writes_len, &cb->writes_cap, dst->mem, doff, sz, wpos, cidx);
        cmd_push_copy(cb, (H5CopyRec){ wpos, src->mem, dst->mem, so, doff, sz, ridx, widx });
        cb->words[cb->len++] = H5VK_CMD_COPY_BUFFER;
        cb->words[cb->len++] = 10u;
        cb->words[cb->len++] = src->mem->id;
        cb->words[cb->len++] = dst->mem->id;
        cb->words[cb->len++] = lo32(so);
        cb->words[cb->len++] = hi32(so);
        cb->words[cb->len++] = lo32(doff);
        cb->words[cb->len++] = hi32(doff);
        cb->words[cb->len++] = lo32(sz);
        cb->words[cb->len++] = hi32(sz);
    }
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdFillBuffer(
    VkCommandBuffer commandBuffer, VkBuffer dstBuffer, VkDeviceSize dstOffset, VkDeviceSize size, uint32_t data) {
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    H5Buffer *dst = (H5Buffer *)(uintptr_t)dstBuffer;
    if (!cb || !dst || !dst->mem || !cmd_reserve(cb, 8)) return;
    uint64_t doff = dst->mem_offset + dstOffset;
    uint64_t eff_sz = (size == VK_WHOLE_SIZE) ? ((dst->size - dstOffset) & ~3ull) : size;
    cmd_push_ref(&cb->writes, &cb->writes_len, &cb->writes_cap, dst->mem, doff, eff_sz, cb->len, -1);
    cb->words[cb->len++] = H5VK_CMD_FILL_BUFFER;
    cb->words[cb->len++] = 8u;
    cb->words[cb->len++] = dst->mem->id;
    cb->words[cb->len++] = lo32(doff);
    cb->words[cb->len++] = hi32(doff);
    cb->words[cb->len++] = lo32(eff_sz);
    cb->words[cb->len++] = hi32(eff_sz);
    cb->words[cb->len++] = data;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdUpdateBuffer(
    VkCommandBuffer commandBuffer, VkBuffer dstBuffer, VkDeviceSize dstOffset, VkDeviceSize dataSize, const void *pData) {
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    H5Buffer *dst = (H5Buffer *)(uintptr_t)dstBuffer;
    if (!cb || !dst || !dst->mem || !pData || dataSize == 0 || (dataSize & 3ull) != 0) return;
    uint64_t doff = dst->mem_offset + dstOffset;
    uint32_t data_words = (uint32_t)(dataSize / 4ull);
    uint32_t wc = 6u + data_words;
    if (!cmd_reserve(cb, wc)) return;
    cmd_push_ref(&cb->writes, &cb->writes_len, &cb->writes_cap, dst->mem, doff, dataSize, cb->len, -1);
    cb->words[cb->len++] = H5VK_CMD_UPDATE_BUFFER;
    cb->words[cb->len++] = wc;
    cb->words[cb->len++] = dst->mem->id;
    cb->words[cb->len++] = lo32(doff);
    cb->words[cb->len++] = hi32(doff);
    cb->words[cb->len++] = (uint32_t)dataSize;
    memcpy(&cb->words[cb->len], pData, (size_t)dataSize);
    cb->len += data_words;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdPipelineBarrier(
    VkCommandBuffer commandBuffer, VkPipelineStageFlags srcStageMask, VkPipelineStageFlags dstStageMask,
    VkDependencyFlags dependencyFlags, uint32_t memoryBarrierCount, const VkMemoryBarrier *pMemoryBarriers,
    uint32_t bufferMemoryBarrierCount, const VkBufferMemoryBarrier *pBufferMemoryBarriers,
    uint32_t imageMemoryBarrierCount, const VkImageMemoryBarrier *pImageMemoryBarriers) {
    (void)srcStageMask; (void)dstStageMask; (void)dependencyFlags;
    (void)memoryBarrierCount; (void)pMemoryBarriers;
    (void)bufferMemoryBarrierCount; (void)pBufferMemoryBarriers;
    (void)imageMemoryBarrierCount; (void)pImageMemoryBarriers;
    H5CommandBuffer *cb = (H5CommandBuffer *)commandBuffer;
    if (!cb || !cmd_reserve(cb, 2)) return;
    cb->words[cb->len++] = H5VK_CMD_PIPELINE_BARRIER;
    cb->words[cb->len++] = 2u;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdSetEvent(
    VkCommandBuffer commandBuffer, VkEvent event, VkPipelineStageFlags stageMask) {
    (void)commandBuffer; (void)stageMask;
    H5Event *ev = (H5Event *)(uintptr_t)event;
    if (ev) ev->signaled = 1;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdResetEvent(
    VkCommandBuffer commandBuffer, VkEvent event, VkPipelineStageFlags stageMask) {
    (void)commandBuffer; (void)stageMask;
    H5Event *ev = (H5Event *)(uintptr_t)event;
    if (ev) ev->signaled = 0;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdWaitEvents(
    VkCommandBuffer commandBuffer, uint32_t eventCount, const VkEvent *pEvents,
    VkPipelineStageFlags srcStageMask, VkPipelineStageFlags dstStageMask,
    uint32_t memoryBarrierCount, const VkMemoryBarrier *pMemoryBarriers,
    uint32_t bufferMemoryBarrierCount, const VkBufferMemoryBarrier *pBufferMemoryBarriers,
    uint32_t imageMemoryBarrierCount, const VkImageMemoryBarrier *pImageMemoryBarriers) {
    (void)eventCount; (void)pEvents;
    h5_vkCmdPipelineBarrier(commandBuffer, srcStageMask, dstStageMask, 0,
        memoryBarrierCount, pMemoryBarriers, bufferMemoryBarrierCount, pBufferMemoryBarriers,
        imageMemoryBarrierCount, pImageMemoryBarriers);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdResetQueryPool(
    VkCommandBuffer commandBuffer, VkQueryPool queryPool, uint32_t firstQuery, uint32_t queryCount) {
    (void)commandBuffer;
    H5QueryPool *qp = (H5QueryPool *)(uintptr_t)queryPool;
    if (qp && qp->values && firstQuery + queryCount <= qp->count) {
        memset(&qp->values[firstQuery], 0, queryCount * sizeof(uint64_t));
    }
}

static VKAPI_ATTR void VKAPI_CALL h5_vkCmdWriteTimestamp(
    VkCommandBuffer commandBuffer, VkPipelineStageFlagBits pipelineStage, VkQueryPool queryPool, uint32_t query) {
    (void)commandBuffer; (void)pipelineStage;
    H5QueryPool *qp = (H5QueryPool *)(uintptr_t)queryPool;
    if (qp && qp->values && query < qp->count) {
        struct timespec ts;
        clock_gettime(CLOCK_MONOTONIC, &ts);
        qp->values[query] = (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
    }
}

/* ---------- Queue Submit, Fences, Semaphores, Events, Queries ---------- */

typedef struct H5FlatRange {
    H5DeviceMemory *mem;
    uint64_t lo;
    uint64_t hi;
} H5FlatRange;

static int cmp_flat_range(const void *a, const void *b) {
    const H5FlatRange *x = (const H5FlatRange *)a;
    const H5FlatRange *y = (const H5FlatRange *)b;
    uintptr_t mx = (uintptr_t)x->mem, my = (uintptr_t)y->mem;
    if (mx != my) return mx < my ? -1 : 1;
    if (x->lo != y->lo) return x->lo < y->lo ? -1 : 1;
    if (x->hi != y->hi) return x->hi < y->hi ? -1 : 1;
    return 0;
}

static size_t merge_flat_ranges(H5FlatRange *arr, size_t len) {
    if (len <= 1) return len;
    qsort(arr, len, sizeof(H5FlatRange), cmp_flat_range);
    size_t out = 0;
    for (size_t i = 0; i < len; i++) {
        if (out > 0 && arr[out - 1].mem == arr[i].mem && arr[i].lo <= arr[out - 1].hi) {
            if (arr[i].hi > arr[out - 1].hi) arr[out - 1].hi = arr[i].hi;
        } else {
            arr[out++] = arr[i];
        }
    }
    return out;
}

static int push_flat_range(H5FlatRange **arr, size_t *len, size_t *cap, H5DeviceMemory *mem, uint64_t lo, uint64_t hi) {
    if (!mem || hi <= lo) return 1;
    if (*len == *cap) {
        size_t nc = *cap ? *cap * 2 : 16;
        H5FlatRange *na = (H5FlatRange *)realloc(*arr, nc * sizeof(*na));
        if (!na) return 0;
        *arr = na;
        *cap = nc;
    }
    (*arr)[(*len)++] = (H5FlatRange){ mem, lo, hi };
    return 1;
}

static void mark_direct_upload_stale(H5DeviceMemory *mem, uint64_t off, uint64_t sz) {
    if (!mem || sz == 0 || off >= mem->aligned_size) return;
    if (sz > mem->aligned_size - off) sz = mem->aligned_size - off;
    uint64_t end = off + sz;
    if (!mem->has_gpu_dirty || end <= mem->gpu_dirty_lo || off >= mem->gpu_dirty_hi) {
        mark_gpu_buf_stale(mem, off, sz);
        return;
    }
    if (off < mem->gpu_dirty_lo) mark_gpu_buf_stale(mem, off, mem->gpu_dirty_lo - off);
    if (end > mem->gpu_dirty_hi) mark_gpu_buf_stale(mem, mem->gpu_dirty_hi, end - mem->gpu_dirty_hi);
}

enum {
    H5_COPY_NORMAL = 0,
    H5_COPY_DIRECT_RB = 1,
    H5_COPY_DIRECT_UPLOAD = 2,
};

typedef struct H5FlatCopy {
    size_t cb_idx;
    size_t local_copy_idx;
    size_t global_pos;
    H5CopyRec rec;
    uint8_t mode;
    uint32_t dst_ptr;
    uint32_t src_ptr;
    uint64_t aligned_rb_len;
    uint64_t alloc_rb_bytes;
} H5FlatCopy;

typedef struct H5FlatTouch {
    H5DeviceMemory *mem;
    uint64_t offset;
    uint64_t size;
    size_t global_pos;
    int flat_copy_idx;
    int handled;
} H5FlatTouch;

typedef struct H5AppendedRb {
    H5DeviceMemory *mem;
    uint64_t offset;
    uint64_t size;
    uint32_t dst_ptr;
} H5AppendedRb;

static const VkTimelineSemaphoreSubmitInfo *find_timeline_info(const void *pNext) {
    for (const VkBaseInStructure *n = (const VkBaseInStructure *)pNext; n; n = n->pNext) {
        if (n->sType == VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO) {
            return (const VkTimelineSemaphoreSubmitInfo *)n;
        }
    }
    return NULL;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkQueueSubmit(
    VkQueue queue, uint32_t submitCount, const VkSubmitInfo *pSubmits, VkFence fence) {
    H5Queue *q = (H5Queue *)queue;
    if (!q || !q->dev) return VK_ERROR_DEVICE_LOST;
    H5Device *dev = q->dev;
    H5Fence *user_fence = (H5Fence *)(uintptr_t)fence;

    /* Collect all submitted command buffers and totals in submission order. */
    size_t cb_count = 0;
    size_t total_words = 0, total_copies = 0, total_reads = 0, total_writes = 0;
    int has_timeline_signal = 0;
    for (uint32_t s = 0; s < submitCount; s++) {
        for (uint32_t c = 0; c < pSubmits[s].commandBufferCount; c++) {
            H5CommandBuffer *cb = (H5CommandBuffer *)pSubmits[s].pCommandBuffers[c];
            if (!cb) continue;
            cb_count++;
            total_words += cb->len;
            total_copies += cb->copies_len;
            total_reads += cb->reads_len;
            total_writes += cb->writes_len;
        }
        const VkTimelineSemaphoreSubmitInfo *tsi = find_timeline_info(pSubmits[s].pNext);
        for (uint32_t k = 0; k < pSubmits[s].signalSemaphoreCount; k++) {
            H5Semaphore *sem = (H5Semaphore *)(uintptr_t)pSubmits[s].pSignalSemaphores[k];
            if (sem && sem->type == VK_SEMAPHORE_TYPE_TIMELINE && tsi && k < tsi->signalSemaphoreValueCount) {
                has_timeline_signal = 1;
            }
        }
    }

    uint32_t fence_id = user_fence ? user_fence->id : 0u;
    H5SynthFence *owned_synth = NULL;
    H5SynthFence *shared_sf = NULL;
    if (has_timeline_signal) {
        if (user_fence) {
            if (!user_fence->ref) {
                H5SynthFence *uf = (H5SynthFence *)calloc(1, sizeof(*uf));
                if (!uf) return VK_ERROR_OUT_OF_HOST_MEMORY;
                uf->id = user_fence->id;
                uf->refs = 1u;
                user_fence->ref = uf;
            }
            shared_sf = user_fence->ref;
        } else {
            owned_synth = (H5SynthFence *)calloc(1, sizeof(*owned_synth));
            if (!owned_synth) return VK_ERROR_OUT_OF_HOST_MEMORY;
            owned_synth->id = next_id();
            owned_synth->refs = 1u;
            fence_id = owned_synth->id;
            shared_sf = owned_synth;
        }
    }
    /* Only fuse readbacks when this submit has a fence or timeline semaphore so completion is tracked exactly. */
    int can_fuse_rb = (fence_id != 0u);

    H5CommandBuffer **cbs = cb_count ? (H5CommandBuffer **)malloc(cb_count * sizeof(*cbs)) : NULL;
    size_t *cb_copy_base = cb_count ? (size_t *)malloc(cb_count * sizeof(*cb_copy_base)) : NULL;
    H5FlatCopy *flat_copies = total_copies ? (H5FlatCopy *)calloc(total_copies, sizeof(*flat_copies)) : NULL;
    H5FlatTouch *flat_reads = total_reads ? (H5FlatTouch *)calloc(total_reads, sizeof(*flat_reads)) : NULL;
    H5FlatRange *upload_ranges = NULL;
    size_t upload_len = 0, upload_cap = 0;
    H5FlatTouch *flat_writes = total_writes ? (H5FlatTouch *)calloc(total_writes, sizeof(*flat_writes)) : NULL;
    H5FlatRange *gen_ranges = total_writes ? (H5FlatRange *)malloc(total_writes * sizeof(*gen_ranges)) : NULL;
    H5AppendedRb *appended_rbs = total_writes ? (H5AppendedRb *)malloc(total_writes * sizeof(*appended_rbs)) : NULL;
    H5FlatRange *fallback_rbs = total_writes ? (H5FlatRange *)malloc(total_writes * sizeof(*fallback_rbs)) : NULL;
    uint32_t *combined = NULL;
    VkResult rc = VK_SUCCESS;

    if ((cb_count && (!cbs || !cb_copy_base)) ||
        (total_copies && !flat_copies) ||
        (total_reads && !flat_reads) ||
        (total_writes && (!flat_writes || !gen_ranges || !appended_rbs || !fallback_rbs))) {
        rc = VK_ERROR_OUT_OF_HOST_MEMORY;
        goto cleanup;
    }

    size_t cbi = 0, gword = 0, fci = 0, fri = 0, fwi = 0;
    for (uint32_t s = 0; s < submitCount; s++) {
        for (uint32_t c = 0; c < pSubmits[s].commandBufferCount; c++) {
            H5CommandBuffer *cb = (H5CommandBuffer *)pSubmits[s].pCommandBuffers[c];
            if (!cb) continue;
            cbs[cbi] = cb;
            cb_copy_base[cbi] = fci;
            for (size_t i = 0; i < cb->copies_len; i++) {
                flat_copies[fci + i] = (H5FlatCopy){ cbi, i, gword + cb->copies[i].word_pos, cb->copies[i], H5_COPY_NORMAL, 0u, 0u, 0ull, 0ull };
            }
            for (size_t i = 0; i < cb->reads_len; i++) {
                H5MemRangeRef ref = cb->reads[i];
                int fc = ref.copy_idx >= 0 ? (int)(fci + (size_t)ref.copy_idx) : -1;
                flat_reads[fri++] = (H5FlatTouch){ ref.mem, ref.offset, ref.size, gword + ref.word_pos, fc, 0 };
            }
            for (size_t i = 0; i < cb->writes_len; i++) {
                H5MemRangeRef ref = cb->writes[i];
                int fc = ref.copy_idx >= 0 ? (int)(fci + (size_t)ref.copy_idx) : -1;
                flat_writes[fwi++] = (H5FlatTouch){ ref.mem, ref.offset, ref.size, gword + ref.word_pos, fc, 0 };
            }
            fci += cb->copies_len;
            gword += cb->len;
            cbi++;
        }
    }

    /* 0. Prefix direct upload: promote aligned prefix CopyBuffer(mapped HOST_VISIBLE -> DEVICE_LOCAL)
          to H5VK_CMD_DIRECT_UPLOAD so the Worker calls queue.writeBuffer directly without a GPU copy or submit. */
    uint64_t du_bytes = 0;
    uint32_t du_count = 0;
    int in_prefix = 1;
    for (size_t i = 0; i < cb_count && in_prefix; i++) {
        H5CommandBuffer *cb = cbs[i];
        size_t base_c = cb_copy_base[i];
        size_t ci = 0;
        for (size_t pos = 0; pos < cb->len && in_prefix; ) {
            uint32_t op = cb->words[pos];
            uint32_t wc = cb->words[pos + 1];
            if (op == H5VK_CMD_BIND_PIPELINE || op == H5VK_CMD_BIND_DESCRIPTOR_SET ||
                op == H5VK_CMD_PUSH_CONSTANTS || op == H5VK_CMD_PIPELINE_BARRIER) {
                pos += wc;
                continue;
            }
            if (op == H5VK_CMD_COPY_BUFFER && ci < cb->copies_len && pos == cb->copies[ci].word_pos) {
                H5FlatCopy *fc = &flat_copies[base_c + ci];
                H5CopyRec *r = &fc->rec;
                ci++;
                int src_fused = 0;
                if (r->src) {
                    pthread_mutex_lock(&dev->mu);
                    src_fused = mem_has_inflight_fused_locked(dev, r->src);
                    pthread_mutex_unlock(&dev->mu);
                }
                if (r->src && r->src->mem_type == 1 && !r->src->freed && r->src->shadow &&
                    range_in_map(r->src, r->src_off, r->size) &&
                    !r->src->has_gpu_dirty && !src_fused &&
                    r->dst && r->dst->mem_type == 0 && !r->dst->freed &&
                    (r->dst_off & 3ull) == 0 && (r->size & 3ull) == 0 &&
                    r->size > 0 && r->size <= 0xffffffffull &&
                    r->src_off <= r->src->aligned_size && r->size <= r->src->aligned_size - r->src_off &&
                    r->dst_off <= r->dst->aligned_size && r->size <= r->dst->aligned_size - r->dst_off &&
                    du_count < H5VK_MAX_DIRECT_UPLOAD_COUNT &&
                    r->size <= (uint64_t)H5VK_MAX_DIRECT_UPLOAD_BYTES - du_bytes) {
                    uint32_t sptr = h5vk_guest_ptr(r->src->shadow + r->src_off);
                    if (sptr) {
                        fc->mode = H5_COPY_DIRECT_UPLOAD;
                        fc->src_ptr = sptr;
                        du_count++;
                        du_bytes += r->size;
                        for (size_t rd = 0; rd < total_reads; rd++) {
                            if (flat_reads[rd].flat_copy_idx == (int)(base_c + ci - 1)) {
                                flat_reads[rd].handled = 1;
                                break;
                            }
                        }
                        pos += wc;
                        continue;
                    }
                }
                in_prefix = 0;
                break;
            }
            in_prefix = 0;
            break;
        }
    }

    /* 1. Direct tail readback elision: replace CopyBuffer(src -> mapped HOST_VISIBLE dst) with H5VK_CMD_READBACK. */
    uint64_t max_single_rb = rb_max_single(dev);
    uint64_t fused_budget = max_single_rb;
    uint64_t fused_alloc_bytes = 0ull;
    uint32_t fused_count = 0u;
    pthread_mutex_lock(&dev->mu);
    uint32_t dev_inflight_rb_cnt = dev->inflight_rb_count;
    uint64_t dev_inflight_rb_bytes = dev->inflight_rb_bytes;
    pthread_mutex_unlock(&dev->mu);
    for (size_t k = 0; can_fuse_rb && k < total_copies; k++) {
        if (flat_copies[k].mode != H5_COPY_NORMAL) continue;
        if (fused_count >= H5VK_MAX_FUSED_READBACK_COUNT ||
            dev_inflight_rb_cnt + fused_count >= H5VK_MAX_INFLIGHT_READBACK_COUNT) break;
        H5CopyRec *r = &flat_copies[k].rec;
        if (!r->dst || r->dst->mem_type != 1 || r->dst->freed || !r->dst->shadow) continue;
        if (!r->src || r->src == r->dst || r->src->freed) continue;
        if (r->size == 0 || r->size > 0xffffffffull) continue;
        if (r->src_off > r->src->aligned_size || r->size > r->src->aligned_size - r->src_off) continue;
        if (r->dst_off > r->dst->aligned_size || r->size > r->dst->aligned_size - r->dst_off) continue;
        if (!range_in_map(r->dst, r->dst_off, r->size)) continue;
        uint64_t aligned_len = align_up64((r->src_off & 3ull) + r->size, 4ull);
        if (aligned_len > fused_budget) continue;
        uint64_t alloc_est = rb_alloc_est(aligned_len, max_single_rb);
        if (dev_inflight_rb_bytes + fused_alloc_bytes > (uint64_t)H5VK_MAX_INFLIGHT_READBACK_BYTES ||
            alloc_est > (uint64_t)H5VK_MAX_INFLIGHT_READBACK_BYTES - (dev_inflight_rb_bytes + fused_alloc_bytes)) continue;
        if (r->dst->has_gpu_dirty) continue;
        uint32_t dptr = h5vk_guest_ptr(r->dst->shadow + r->dst_off);
        if (!dptr) continue;

        int conflict = 0;
        for (size_t w = 0; w < total_writes; w++) {
            if (flat_writes[w].mem == r->dst && flat_writes[w].flat_copy_idx < 0) {
                conflict = 1;
                break;
            }
        }
        if (conflict) continue;
        for (size_t j = 0; j < total_copies; j++) {
            if (j == k || flat_copies[j].rec.dst != r->dst) continue;
            uint64_t a0 = r->dst_off, a1 = r->dst_off + r->size;
            uint64_t b0 = flat_copies[j].rec.dst_off, b1 = b0 + flat_copies[j].rec.size;
            if (a0 < b1 && b0 < a1) {
                conflict = 1;
                break;
            }
        }
        if (conflict) continue;
        for (size_t rd = 0; rd < total_reads; rd++) {
            if (!flat_reads[rd].handled && flat_reads[rd].mem == r->dst && flat_reads[rd].global_pos > flat_copies[k].global_pos) {
                conflict = 1;
                break;
            }
        }
        if (conflict) continue;

        flat_copies[k].mode = H5_COPY_DIRECT_RB;
        flat_copies[k].dst_ptr = dptr;
        flat_copies[k].aligned_rb_len = aligned_len;
        flat_copies[k].alloc_rb_bytes = alloc_est;
        for (size_t w = 0; w < total_writes; w++) {
            if (flat_writes[w].flat_copy_idx == (int)k) {
                flat_writes[w].handled = 1;
                break;
            }
        }
        fused_budget -= aligned_len;
        fused_alloc_bytes += alloc_est;
        fused_count++;
    }

    /* Keep direct-elided and general writes on the same memory unified: if a memory still has any non-elided write,
       revert any direct-elided copy on that same memory so all its writes flow through the general fused path. */
    for (size_t k = 0; k < total_copies; k++) {
        if (flat_copies[k].mode != H5_COPY_DIRECT_RB) continue;
        H5DeviceMemory *dst = flat_copies[k].rec.dst;
        int has_other_write = 0;
        for (size_t w = 0; w < total_writes; w++) {
            if (flat_writes[w].mem == dst && !flat_writes[w].handled) {
                has_other_write = 1;
                break;
            }
        }
        if (has_other_write) {
            flat_copies[k].mode = H5_COPY_NORMAL;
            flat_copies[k].dst_ptr = 0u;
            fused_budget += flat_copies[k].aligned_rb_len;
            flat_copies[k].aligned_rb_len = 0ull;
            fused_alloc_bytes -= flat_copies[k].alloc_rb_bytes;
            flat_copies[k].alloc_rb_bytes = 0ull;
            if (fused_count > 0u) fused_count--;
            for (size_t w = 0; w < total_writes; w++) {
                if (flat_writes[w].flat_copy_idx == (int)k) flat_writes[w].handled = 0;
            }
        }
    }

    /* 2. Drain any in-flight fused readbacks on memories read (or stale-written) by this submit so old shadow
          can never overwrite an earlier GPU output, then sync stale GPU ranges and upload mapped reads. */
    int need_wait_fused = 0;
    pthread_mutex_lock(&dev->mu);
    for (size_t rd = 0; rd < total_reads && !need_wait_fused; rd++) {
        if (flat_reads[rd].handled) continue;
        if (mem_has_inflight_fused_locked(dev, flat_reads[rd].mem)) need_wait_fused = 1;
    }
    for (size_t w = 0; w < total_writes && !need_wait_fused; w++) {
        if (flat_writes[w].handled) continue;
        H5DeviceMemory *m = flat_writes[w].mem;
        if (m && m->stale_len > 0 && mem_has_inflight_fused_locked(dev, m)) need_wait_fused = 1;
    }
    pthread_mutex_unlock(&dev->mu);
    if (need_wait_fused) {
        rc = h5_vkQueueWaitIdle((VkQueue)&dev->queue);
        if (rc != VK_SUCCESS) goto cleanup;
    }

    for (size_t w = 0; w < total_writes; w++) {
        if (flat_writes[w].handled) continue;
        if (flat_writes[w].mem->stale_len > 0) {
            rc = sync_stale_gpu_buf(dev, flat_writes[w].mem);
            if (rc != VK_SUCCESS) goto cleanup;
        }
    }
    for (size_t rd = 0; rd < total_reads; rd++) {
        H5FlatTouch *t = &flat_reads[rd];
        if (t->handled) continue;
        H5DeviceMemory *m = t->mem;
        if (m->stale_len > 0) {
            if (m->has_gpu_dirty || !m->mapped) {
                rc = sync_stale_gpu_buf(dev, m);
                if (rc != VK_SUCCESS) goto cleanup;
            } else {
                /* Coalesce exact stale intervals with mapped reads below to avoid duplicate uploads. */
                for (size_t si = 0; si < m->stale_len; si++) {
                    if (!push_flat_range(&upload_ranges, &upload_len, &upload_cap, m, m->stale_ranges[si].lo, m->stale_ranges[si].hi)) {
                        rc = VK_ERROR_OUT_OF_HOST_MEMORY;
                        goto cleanup;
                    }
                }
            }
        }
        if (m->mapped && t->offset < m->aligned_size) {
            uint64_t hi = (t->size > m->aligned_size - t->offset) ? m->aligned_size : (t->offset + t->size);
            uint64_t map_end = (m->map_off <= m->aligned_size && m->map_size <= m->aligned_size - m->map_off)
                ? (m->map_off + m->map_size)
                : m->aligned_size;
            uint64_t lo = t->offset > m->map_off ? t->offset : m->map_off;
            if (hi > map_end) hi = map_end;
            if (hi > lo && !overlaps_gpu_dirty(m, lo, hi - lo)) {
                if (!push_flat_range(&upload_ranges, &upload_len, &upload_cap, m, lo, hi)) {
                    rc = VK_ERROR_OUT_OF_HOST_MEMORY;
                    goto cleanup;
                }
            }
        }
    }
    upload_len = merge_flat_ranges(upload_ranges, upload_len);
    for (size_t i = 0; i < upload_len; i++) {
        rc = upload_mem_range(dev, upload_ranges[i].mem, upload_ranges[i].lo, upload_ranges[i].hi - upload_ranges[i].lo);
        if (rc != VK_SUCCESS) goto cleanup;
        clear_gpu_buf_stale_range(upload_ranges[i].mem, upload_ranges[i].lo, upload_ranges[i].hi - upload_ranges[i].lo);
    }

    /* 3. Coalesce remaining mapped HOST_VISIBLE writes into trailing fused H5VK_CMD_READBACK commands (within budget). */
    pthread_mutex_lock(&dev->mu);
    dev_inflight_rb_cnt = dev->inflight_rb_count;
    dev_inflight_rb_bytes = dev->inflight_rb_bytes;
    pthread_mutex_unlock(&dev->mu);
    size_t gen_len = 0, appended_len = 0, fallback_len = 0;
    for (size_t w = 0; w < total_writes; w++) {
        if (flat_writes[w].handled) continue;
        H5DeviceMemory *mem = flat_writes[w].mem;
        if (!mem || mem->freed) continue;
        uint64_t lo = flat_writes[w].offset;
        if (lo >= mem->aligned_size) continue;
        uint64_t hi = (flat_writes[w].size > mem->aligned_size - lo) ? mem->aligned_size : (lo + flat_writes[w].size);
        if (hi <= lo) continue;
        if (can_fuse_rb && range_in_map(mem, lo, hi - lo)) {
            gen_ranges[gen_len++] = (H5FlatRange){ mem, lo, hi };
        } else {
            fallback_rbs[fallback_len++] = (H5FlatRange){ mem, lo, hi };
        }
    }
    gen_len = merge_flat_ranges(gen_ranges, gen_len);
    for (size_t i = 0; i < gen_len; i++) {
        H5DeviceMemory *mem = gen_ranges[i].mem;
        uint64_t lo = gen_ranges[i].lo;
        uint64_t sz = gen_ranges[i].hi - lo;
        uint64_t aligned_len = align_up64((lo & 3ull) + sz, 4ull);
        uint64_t alloc_est = (aligned_len <= fused_budget) ? rb_alloc_est(aligned_len, max_single_rb) : 0ull;
        int fits_dev = (dev_inflight_rb_cnt + fused_count < H5VK_MAX_INFLIGHT_READBACK_COUNT) &&
                       (dev_inflight_rb_bytes + fused_alloc_bytes <= (uint64_t)H5VK_MAX_INFLIGHT_READBACK_BYTES) &&
                       (alloc_est <= (uint64_t)H5VK_MAX_INFLIGHT_READBACK_BYTES - (dev_inflight_rb_bytes + fused_alloc_bytes));
        uint32_t dptr = (fused_count < H5VK_MAX_FUSED_READBACK_COUNT && fits_dev &&
                         sz > 0 && sz <= 0xffffffffull &&
                         aligned_len <= fused_budget && mem->shadow)
            ? h5vk_guest_ptr(mem->shadow + lo)
            : 0u;
        if (dptr) {
            appended_rbs[appended_len++] = (H5AppendedRb){ mem, lo, sz, dptr };
            fused_budget -= aligned_len;
            fused_alloc_bytes += alloc_est;
            fused_count++;
        } else {
            fallback_rbs[fallback_len++] = gen_ranges[i];
        }
    }
    if (fallback_len > 0) {
        int fb_wait = 0;
        pthread_mutex_lock(&dev->mu);
        for (size_t i = 0; i < fallback_len && !fb_wait; i++) {
            if (mem_has_inflight_fused_locked(dev, fallback_rbs[i].mem)) fb_wait = 1;
        }
        pthread_mutex_unlock(&dev->mu);
        if (fb_wait) {
            rc = h5_vkQueueWaitIdle((VkQueue)&dev->queue);
            if (rc != VK_SUCCESS) goto cleanup;
        }
    }

    /* 4. Emit flattened command stream with in-place direct readback substitutions and trailing fused readbacks. */
    size_t max_words = total_words + appended_len * 9u;
    combined = max_words ? (uint32_t *)malloc(max_words * sizeof(uint32_t)) : NULL;
    if (max_words && !combined) {
        rc = VK_ERROR_OUT_OF_HOST_MEMORY;
        goto cleanup;
    }

    size_t out_len = 0;
    for (size_t i = 0; i < cb_count; i++) {
        H5CommandBuffer *cb = cbs[i];
        size_t base_c = cb_copy_base[i];
        size_t ci = 0;
        for (size_t pos = 0; pos < cb->len; ) {
            uint32_t wc = cb->words[pos + 1];
            if (ci < cb->copies_len && pos == cb->copies[ci].word_pos) {
                H5FlatCopy *fc = &flat_copies[base_c + ci];
                ci++;
                if (fc->mode == H5_COPY_DIRECT_UPLOAD) {
                    combined[out_len++] = H5VK_CMD_DIRECT_UPLOAD;
                    combined[out_len++] = 8u;
                    combined[out_len++] = fc->rec.dst->id;
                    combined[out_len++] = lo32(fc->rec.dst_off);
                    combined[out_len++] = hi32(fc->rec.dst_off);
                    combined[out_len++] = fc->src_ptr;
                    combined[out_len++] = (uint32_t)fc->rec.size;
                    combined[out_len++] = 0u;
                    pos += wc;
                    continue;
                }
                if (fc->mode == H5_COPY_DIRECT_RB) {
                    combined[out_len++] = H5VK_CMD_READBACK;
                    combined[out_len++] = 9u;
                    combined[out_len++] = fc->rec.src->id;
                    combined[out_len++] = fc->rec.dst->id;
                    combined[out_len++] = lo32(fc->rec.src_off);
                    combined[out_len++] = hi32(fc->rec.src_off);
                    combined[out_len++] = fc->dst_ptr;
                    combined[out_len++] = (uint32_t)fc->rec.size;
                    combined[out_len++] = 0u;
                    pos += wc;
                    continue;
                }
            }
            memcpy(combined + out_len, cb->words + pos, wc * sizeof(uint32_t));
            out_len += wc;
            pos += wc;
        }
    }
    for (size_t i = 0; i < appended_len; i++) {
        H5AppendedRb *rb = &appended_rbs[i];
        combined[out_len++] = H5VK_CMD_READBACK;
        combined[out_len++] = 9u;
        combined[out_len++] = rb->mem->id;
        combined[out_len++] = rb->mem->id;
        combined[out_len++] = lo32(rb->offset);
        combined[out_len++] = hi32(rb->offset);
        combined[out_len++] = rb->dst_ptr;
        combined[out_len++] = (uint32_t)rb->size;
        combined[out_len++] = 0u;
    }

    uint64_t seq = 0;
    pthread_mutex_lock(&dev->mu);
    seq = ++dev->submit_seq;
    pthread_mutex_unlock(&dev->mu);

    uint32_t stream_ptr = out_len ? h5vk_guest_ptr(combined) : (uint32_t)H5VK_GUEST_MIN_ADDR;
    uint32_t args[4] = { dev->id, fence_id, stream_ptr, (uint32_t)(out_len * sizeof(uint32_t)) };
    uint32_t res[8] = { 0 };
    int ok = h5vk_ring_call(H5VK_OP_QUEUE_SUBMIT, args, 4, res);
    if (!ok) {
        rc = VK_ERROR_DEVICE_LOST;
        goto cleanup;
    }
    rc = (VkResult)(int32_t)res[0];
    if (rc != VK_SUCCESS) goto cleanup;

    /* Record fused & fallback readback tracking and lazy-stale direct-upload sources after submit succeeded. */
    pthread_mutex_lock(&dev->mu);
    for (size_t i = 0; i < fallback_len; i++) {
        H5FlatRange fr = fallback_rbs[i];
        mark_gpu_dirty(fr.mem, fr.lo, fr.hi - fr.lo);
        if (dev->readbacks_len == dev->readbacks_cap) {
            size_t nc = dev->readbacks_cap ? dev->readbacks_cap * 2 : 32;
            H5PendingReadback *nr = (H5PendingReadback *)realloc(dev->readbacks, nc * sizeof(*nr));
            if (nr) {
                dev->readbacks = nr;
                dev->readbacks_cap = nc;
            }
        }
        if (dev->readbacks_len < dev->readbacks_cap) {
            dev->readbacks[dev->readbacks_len++] = (H5PendingReadback){ fr.mem, fr.lo, fr.hi - fr.lo, seq, fence_id != 0u };
        }
    }
    for (size_t k = 0; k < total_copies; k++) {
        if (flat_copies[k].mode == H5_COPY_DIRECT_UPLOAD) {
            H5CopyRec *r = &flat_copies[k].rec;
            int covered = 0;
            for (size_t u = 0; u < upload_len; u++) {
                if (upload_ranges[u].mem == r->src &&
                    upload_ranges[u].lo <= r->src_off &&
                    upload_ranges[u].hi >= r->src_off + r->size) {
                    covered = 1;
                    break;
                }
            }
            if (!covered) {
                mark_direct_upload_stale(r->src, r->src_off, r->size);
            }
        } else if (flat_copies[k].mode == H5_COPY_DIRECT_RB) {
            H5CopyRec *r = &flat_copies[k].rec;
            add_inflight_fused_locked(dev, r->dst, seq);
            mark_gpu_buf_stale(r->dst, r->dst_off, r->size);
        }
    }
    for (size_t i = 0; i < appended_len; i++) {
        add_inflight_fused_locked(dev, appended_rbs[i].mem, seq);
    }
    if (fused_count > 0u) {
        if (dev->inflight_rb_submits_len == dev->inflight_rb_submits_cap) {
            size_t nc = dev->inflight_rb_submits_cap ? dev->inflight_rb_submits_cap * 2 : 16;
            H5InflightRbSubmit *na = (H5InflightRbSubmit *)realloc(dev->inflight_rb_submits, nc * sizeof(*na));
            if (na) {
                dev->inflight_rb_submits = na;
                dev->inflight_rb_submits_cap = nc;
            }
        }
        if (dev->inflight_rb_submits_len < dev->inflight_rb_submits_cap) {
            dev->inflight_rb_submits[dev->inflight_rb_submits_len++] = (H5InflightRbSubmit){ seq, fused_count, fused_alloc_bytes };
        } else {
            dev->inflight_rb_oom_count += fused_count;
            dev->inflight_rb_oom_bytes += fused_alloc_bytes;
        }
        dev->inflight_rb_count += fused_count;
        dev->inflight_rb_bytes += fused_alloc_bytes;
    }
    pthread_mutex_unlock(&dev->mu);

    if (user_fence) {
        user_fence->signaled = 0;
        user_fence->submitted = 1;
        user_fence->submit_seq = seq;
    }

    /* Update signaled semaphores (binary & timeline). */
    for (uint32_t s = 0; s < submitCount; s++) {
        const VkTimelineSemaphoreSubmitInfo *tsi = find_timeline_info(pSubmits[s].pNext);
        for (uint32_t k = 0; k < pSubmits[s].signalSemaphoreCount; k++) {
            H5Semaphore *sem = (H5Semaphore *)(uintptr_t)pSubmits[s].pSignalSemaphores[k];
            if (!sem) continue;
            int need_oom_drain = 0;
            uint64_t oom_val = 0;
            pthread_mutex_lock(&sem->mu);
            if (sem->type == VK_SEMAPHORE_TYPE_TIMELINE && tsi && k < tsi->signalSemaphoreValueCount) {
                uint64_t val = tsi->pSignalSemaphoreValues[k];
                if (val > sem->value) sem->value = val;
                if (fence_id != 0u) {
                    /* Keep sem->pending sorted ascending by (target_value, gpu_seq);
                       merge multiple VkSubmitInfo entries within the same vkQueueSubmit (same gpu_seq). */
                    size_t found = sem->pending_len;
                    for (size_t pi = 0; pi < sem->pending_len; pi++) {
                        if (sem->pending[pi].gpu_seq == seq) {
                            found = pi;
                            break;
                        }
                    }
                    if (found < sem->pending_len) {
                        if (val > sem->pending[found].target_value) {
                            sem->pending[found].target_value = val;
                            while (found + 1 < sem->pending_len &&
                                   (sem->pending[found].target_value > sem->pending[found + 1].target_value ||
                                    (sem->pending[found].target_value == sem->pending[found + 1].target_value &&
                                     sem->pending[found].gpu_seq > sem->pending[found + 1].gpu_seq))) {
                                H5SemPending tmp = sem->pending[found];
                                sem->pending[found] = sem->pending[found + 1];
                                sem->pending[found + 1] = tmp;
                                found++;
                            }
                        }
                    } else {
                        if (sem->pending_len == sem->pending_cap) {
                            size_t nc = sem->pending_cap ? sem->pending_cap * 2 : 4;
                            H5SemPending *np = (H5SemPending *)realloc(sem->pending, nc * sizeof(*np));
                            if (np) {
                                sem->pending = np;
                                sem->pending_cap = nc;
                            }
                        }
                        if (sem->pending_len < sem->pending_cap) {
                            if (shared_sf) synth_fence_ref(dev, shared_sf);
                            size_t ins = sem->pending_len;
                            while (ins > 0 &&
                                   (sem->pending[ins - 1].target_value > val ||
                                    (sem->pending[ins - 1].target_value == val && sem->pending[ins - 1].gpu_seq > seq))) {
                                ins--;
                            }
                            if (ins < sem->pending_len) {
                                memmove(&sem->pending[ins + 1], &sem->pending[ins],
                                        (sem->pending_len - ins) * sizeof(sem->pending[0]));
                            }
                            sem->pending[ins] = (H5SemPending){ val, fence_id, shared_sf, seq };
                            sem->pending_len++;
                        } else {
                            need_oom_drain = 1;
                            oom_val = val;
                        }
                    }
                } else if (val > sem->completed_val) {
                    sem->completed_val = val;
                }
                sem->gpu_seq = seq;
            } else {
                sem->value = 1;
                sem->completed_val = 1;
                sem->gpu_seq = seq;
            }
            pthread_cond_broadcast(&sem->cv);
            pthread_mutex_unlock(&sem->mu);
            if (need_oom_drain) {
                if (h5_vkQueueWaitIdle((VkQueue)&dev->queue) == VK_SUCCESS) {
                    pthread_mutex_lock(&sem->mu);
                    if (oom_val > sem->completed_val) sem->completed_val = oom_val;
                    pthread_cond_broadcast(&sem->cv);
                    pthread_mutex_unlock(&sem->mu);
                }
            }
        }
    }
    if (owned_synth) {
        release_synth_fence(dev, owned_synth);
        owned_synth = NULL;
    }

cleanup:
    free(owned_synth);
    free(combined);
    free(fallback_rbs);
    free(appended_rbs);
    free(gen_ranges);
    free(flat_writes);
    free(upload_ranges);
    free(flat_reads);
    free(flat_copies);
    free(cb_copy_base);
    free(cbs);
    return rc;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateFence(
    VkDevice device, const VkFenceCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkFence *pFence) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pCreateInfo || !pFence) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5Fence *f = (H5Fence *)calloc(1, sizeof(*f));
    if (!f) return VK_ERROR_OUT_OF_HOST_MEMORY;
    f->dev = dev;
    f->id = next_id();
    f->signaled = (pCreateInfo->flags & VK_FENCE_CREATE_SIGNALED_BIT) ? 1 : 0;
    *pFence = (VkFence)(uintptr_t)f;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyFence(
    VkDevice device, VkFence fence, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    H5Fence *f = (H5Fence *)(uintptr_t)fence;
    if (!dev || !f) return;
    if (f->ref) {
        release_synth_fence(dev, f->ref);
    } else {
        uint32_t args[2] = { dev->id, f->id };
        h5vk_ring_send(H5VK_OP_DESTROY_FENCE, args, 2);
    }
    free(f);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkResetFences(
    VkDevice device, uint32_t fenceCount, const VkFence *pFences) {
    H5Device *dev = (H5Device *)device;
    if (!dev || fenceCount == 0) return VK_SUCCESS;
    uint32_t stack_args[18];
    uint32_t *args = (fenceCount <= 16) ? stack_args : (uint32_t *)malloc((2u + fenceCount) * sizeof(uint32_t));
    if (!args) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5SynthFence *stack_rel[16];
    H5SynthFence **to_rel = (fenceCount <= 16) ? stack_rel : (H5SynthFence **)malloc(fenceCount * sizeof(*to_rel));
    if (!to_rel) {
        if (args != stack_args) free(args);
        return VK_ERROR_OUT_OF_HOST_MEMORY;
    }
    uint32_t send_cnt = 0;
    uint32_t rel_cnt = 0;
    for (uint32_t i = 0; i < fenceCount; i++) {
        H5Fence *f = (H5Fence *)(uintptr_t)pFences[i];
        if (!f) continue;
        f->signaled = 0;
        f->submitted = 0;
        if (f->ref) {
            int detached = 0;
            pthread_mutex_lock(&dev->mu);
            if (f->ref->refs > 1u) {
                to_rel[rel_cnt++] = f->ref;
                f->ref = NULL;
                f->id = next_id();
                detached = 1;
            }
            pthread_mutex_unlock(&dev->mu);
            if (detached) continue;
        }
        args[2u + send_cnt++] = f->id;
    }
    if (send_cnt > 0u) {
        args[0] = dev->id;
        args[1] = send_cnt;
        h5vk_ring_send(H5VK_OP_RESET_FENCES, args, 2u + send_cnt);
    }
    for (uint32_t i = 0; i < rel_cnt; i++) {
        release_synth_fence(dev, to_rel[i]);
    }
    if (to_rel != stack_rel) free(to_rel);
    if (args != stack_args) free(args);
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkGetFenceStatus(VkDevice device, VkFence fence) {
    H5Device *dev = (H5Device *)device;
    H5Fence *f = (H5Fence *)(uintptr_t)fence;
    if (!dev || !f) return VK_ERROR_DEVICE_LOST;
    if (f->signaled) return VK_SUCCESS;
    if (!f->submitted) return VK_NOT_READY;
    uint32_t args[2] = { dev->id, f->id };
    uint32_t res[8] = { 0 };
    if (!h5vk_ring_call(H5VK_OP_GET_FENCE_STATUS, args, 2, res)) return VK_ERROR_DEVICE_LOST;
    VkResult rc = (VkResult)(int32_t)res[0];
    if (rc == VK_SUCCESS) {
        f->signaled = 1;
        VkResult rrc = complete_submits(dev, f->submit_seq, 0);
        if (rrc != VK_SUCCESS) return rrc;
    }
    return rc;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkWaitForFences(
    VkDevice device, uint32_t fenceCount, const VkFence *pFences, VkBool32 waitAll, uint64_t timeout) {
    H5Device *dev = (H5Device *)device;
    if (!dev) return VK_ERROR_DEVICE_LOST;
    if (fenceCount == 0) return VK_SUCCESS;

    /* Fast path: check already-signaled fences. */
    int any_sig = 0, all_sig = 1;
    uint32_t pending_count = 0;
    for (uint32_t i = 0; i < fenceCount; i++) {
        H5Fence *f = (H5Fence *)(uintptr_t)pFences[i];
        if (!f || f->signaled) {
            any_sig = 1;
        } else {
            all_sig = 0;
            if (f->submitted) pending_count++;
        }
    }
    if ((waitAll && all_sig) || (!waitAll && any_sig)) return VK_SUCCESS;
    if (pending_count == 0) return VK_TIMEOUT;

    uint32_t stack_args[24];
    H5Fence *stack_pending[16];
    uint32_t *args = (pending_count <= 16) ? stack_args : (uint32_t *)malloc((5u + pending_count) * sizeof(uint32_t));
    H5Fence **pending_fences = (pending_count <= 16) ? stack_pending : (H5Fence **)malloc(pending_count * sizeof(*pending_fences));
    if (!args || !pending_fences) {
        if (args && args != stack_args) free(args);
        if (pending_fences && pending_fences != stack_pending) free(pending_fences);
        return VK_ERROR_OUT_OF_HOST_MEMORY;
    }
    args[0] = dev->id;
    args[1] = waitAll ? 1u : 0u;
    args[2] = lo32(timeout);
    args[3] = hi32(timeout);
    args[4] = pending_count;
    uint32_t k = 0;
    for (uint32_t i = 0; i < fenceCount; i++) {
        H5Fence *f = (H5Fence *)(uintptr_t)pFences[i];
        if (f && !f->signaled && f->submitted) {
            pending_fences[k] = f;
            args[5u + k] = f->id;
            k++;
        }
    }
    uint32_t res[8] = { 0 };
    int ok = h5vk_ring_call(H5VK_OP_WAIT_FENCES, args, 5u + pending_count, res);
    if (args != stack_args) free(args);
    if (!ok) {
        if (pending_fences != stack_pending) free(pending_fences);
        return VK_ERROR_DEVICE_LOST;
    }

    VkResult rc = (VkResult)(int32_t)res[0];
    if (rc == VK_SUCCESS) {
        VkResult flush_rc = VK_SUCCESS;
        for (uint32_t i = 0; i < pending_count; i++) {
            int ready = 0;
            if (waitAll) {
                ready = 1;
            } else if (i < 224u) {
                ready = ((res[1u + (i >> 5)] & (1u << (i & 31u))) != 0u);
            } else {
                /* Reply bitmask covers indices 0..223; poll status explicitly for fences beyond index 223. */
                uint32_t sargs[2] = { dev->id, pending_fences[i]->id };
                uint32_t sres[8] = { 0 };
                if (!h5vk_ring_call(H5VK_OP_GET_FENCE_STATUS, sargs, 2, sres)) {
                    if (flush_rc == VK_SUCCESS) flush_rc = VK_ERROR_DEVICE_LOST;
                } else {
                    VkResult src = (VkResult)(int32_t)sres[0];
                    if (src == VK_SUCCESS) ready = 1;
                    else if (src != VK_NOT_READY && flush_rc == VK_SUCCESS) flush_rc = src;
                }
            }
            if (ready) {
                pending_fences[i]->signaled = 1;
                VkResult rrc = complete_submits(dev, pending_fences[i]->submit_seq, 0);
                if (rrc != VK_SUCCESS && flush_rc == VK_SUCCESS) flush_rc = rrc;
            }
        }
        if (flush_rc != VK_SUCCESS) rc = flush_rc;
    }
    if (pending_fences != stack_pending) free(pending_fences);
    return rc;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateSemaphore(
    VkDevice device, const VkSemaphoreCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkSemaphore *pSemaphore) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    if (!dev || !pCreateInfo || !pSemaphore) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5Semaphore *sem = (H5Semaphore *)calloc(1, sizeof(*sem));
    if (!sem) return VK_ERROR_OUT_OF_HOST_MEMORY;
    sem->dev = dev;
    sem->type = VK_SEMAPHORE_TYPE_BINARY;
    pthread_mutex_init(&sem->mu, NULL);
    pthread_cond_init(&sem->cv, NULL);
    for (const VkBaseInStructure *n = (const VkBaseInStructure *)pCreateInfo->pNext; n; n = n->pNext) {
        if (n->sType == VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO) {
            const VkSemaphoreTypeCreateInfo *ti = (const VkSemaphoreTypeCreateInfo *)n;
            sem->type = ti->semaphoreType;
            sem->value = ti->initialValue;
            sem->completed_val = ti->initialValue;
        }
    }
    *pSemaphore = (VkSemaphore)(uintptr_t)sem;
    return VK_SUCCESS;
}

static uint64_t h5_monotonic_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroySemaphore(
    VkDevice device, VkSemaphore semaphore, const VkAllocationCallbacks *pAllocator) {
    (void)pAllocator;
    H5Device *dev = (H5Device *)device;
    H5Semaphore *sem = (H5Semaphore *)(uintptr_t)semaphore;
    if (!sem) return;
    H5Device *d = dev ? dev : sem->dev;
    for (size_t i = 0; i < sem->pending_len; i++) {
        if (sem->pending[i].synth_fence) release_synth_fence(d, sem->pending[i].synth_fence);
    }
    free(sem->pending);
    pthread_cond_destroy(&sem->cv);
    pthread_mutex_destroy(&sem->mu);
    free(sem);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkGetSemaphoreCounterValue(
    VkDevice device, VkSemaphore semaphore, uint64_t *pValue) {
    H5Device *dev = (H5Device *)device;
    H5Semaphore *sem = (H5Semaphore *)(uintptr_t)semaphore;
    if (!dev || !sem || !pValue) return VK_ERROR_DEVICE_LOST;
    for (;;) {
        pthread_mutex_lock(&sem->mu);
        if (sem->pending_len == 0) {
            *pValue = sem->completed_val;
            pthread_mutex_unlock(&sem->mu);
            return VK_SUCCESS;
        }
        H5SemPending head = sem->pending[0];
        if (head.synth_fence) synth_fence_ref(dev, head.synth_fence);
        uint64_t cur_completed = sem->completed_val;
        pthread_mutex_unlock(&sem->mu);

        uint32_t args[2] = { dev->id, head.fence_id };
        uint32_t res[8] = { 0 };
        if (!h5vk_ring_call(H5VK_OP_GET_FENCE_STATUS, args, 2, res)) {
            if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
            return VK_ERROR_DEVICE_LOST;
        }
        VkResult frc = (VkResult)(int32_t)res[0];
        if (frc == VK_NOT_READY) {
            if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
            *pValue = cur_completed;
            return VK_SUCCESS;
        }
        if (frc != VK_SUCCESS) {
            if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
            return frc;
        }
        VkResult rrc = complete_submits(dev, head.gpu_seq, 0);
        if (rrc != VK_SUCCESS) {
            if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
            return rrc;
        }
        H5SynthFence *popped_sf = NULL;
        pthread_mutex_lock(&sem->mu);
        if (sem->pending_len > 0 &&
            sem->pending[0].gpu_seq == head.gpu_seq &&
            sem->pending[0].fence_id == head.fence_id) {
            if (sem->pending[0].target_value > sem->completed_val) {
                sem->completed_val = sem->pending[0].target_value;
            }
            popped_sf = sem->pending[0].synth_fence;
            sem->pending_len--;
            if (sem->pending_len > 0) {
                memmove(&sem->pending[0], &sem->pending[1], sem->pending_len * sizeof(sem->pending[0]));
            }
            pthread_cond_broadcast(&sem->cv);
        }
        pthread_mutex_unlock(&sem->mu);
        if (popped_sf) release_synth_fence(dev, popped_sf);
        if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
    }
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkWaitSemaphores(
    VkDevice device, const VkSemaphoreWaitInfo *pWaitInfo, uint64_t timeout) {
    H5Device *dev = (H5Device *)device;
    if (!dev || !pWaitInfo) return VK_ERROR_DEVICE_LOST;
    int finite = (timeout != UINT64_MAX && timeout != 0ull);
    uint64_t start_ns = finite ? h5_monotonic_ns() : 0ull;
    for (uint32_t i = 0; i < pWaitInfo->semaphoreCount; i++) {
        H5Semaphore *sem = (H5Semaphore *)(uintptr_t)pWaitInfo->pSemaphores[i];
        uint64_t target = pWaitInfo->pValues[i];
        if (!sem) continue;
        for (;;) {
            pthread_mutex_lock(&sem->mu);
            if (sem->completed_val >= target) {
                pthread_mutex_unlock(&sem->mu);
                break;
            }
            if (sem->value < target || sem->pending_len == 0) {
                pthread_mutex_unlock(&sem->mu);
                return VK_TIMEOUT;
            }
            H5SemPending head = sem->pending[0];
            if (head.synth_fence) synth_fence_ref(dev, head.synth_fence);
            pthread_mutex_unlock(&sem->mu);

            uint64_t rem = timeout;
            if (finite) {
                uint64_t elapsed = h5_monotonic_ns() - start_ns;
                rem = (elapsed < timeout) ? (timeout - elapsed) : 0ull;
            }
            uint32_t args[6] = { dev->id, 1u, lo32(rem), hi32(rem), 1u, head.fence_id };
            uint32_t res[8] = { 0 };
            if (!h5vk_ring_call(H5VK_OP_WAIT_FENCES, args, 6, res)) {
                if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
                return VK_ERROR_DEVICE_LOST;
            }
            VkResult rc = (VkResult)(int32_t)res[0];
            if (rc != VK_SUCCESS) {
                if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
                return rc;
            }
            VkResult rrc = complete_submits(dev, head.gpu_seq, 0);
            if (rrc != VK_SUCCESS) {
                if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
                return rrc;
            }
            H5SynthFence *popped_sf = NULL;
            pthread_mutex_lock(&sem->mu);
            if (sem->pending_len > 0 &&
                sem->pending[0].gpu_seq == head.gpu_seq &&
                sem->pending[0].fence_id == head.fence_id) {
                if (sem->pending[0].target_value > sem->completed_val) {
                    sem->completed_val = sem->pending[0].target_value;
                }
                popped_sf = sem->pending[0].synth_fence;
                sem->pending_len--;
                if (sem->pending_len > 0) {
                    memmove(&sem->pending[0], &sem->pending[1], sem->pending_len * sizeof(sem->pending[0]));
                }
                pthread_cond_broadcast(&sem->cv);
            }
            pthread_mutex_unlock(&sem->mu);
            if (popped_sf) release_synth_fence(dev, popped_sf);
            if (head.synth_fence) release_synth_fence(dev, head.synth_fence);
        }
    }
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkSignalSemaphore(
    VkDevice device, const VkSemaphoreSignalInfo *pSignalInfo) {
    (void)device;
    if (!pSignalInfo) return VK_ERROR_INITIALIZATION_FAILED;
    H5Semaphore *sem = (H5Semaphore *)(uintptr_t)pSignalInfo->semaphore;
    if (!sem) return VK_ERROR_INITIALIZATION_FAILED;
    pthread_mutex_lock(&sem->mu);
    if (pSignalInfo->value > sem->value) sem->value = pSignalInfo->value;
    if (pSignalInfo->value > sem->completed_val) sem->completed_val = pSignalInfo->value;
    pthread_cond_broadcast(&sem->cv);
    pthread_mutex_unlock(&sem->mu);
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateEvent(
    VkDevice device, const VkEventCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkEvent *pEvent) {
    (void)device; (void)pCreateInfo; (void)pAllocator;
    H5Event *ev = (H5Event *)calloc(1, sizeof(*ev));
    if (!ev) return VK_ERROR_OUT_OF_HOST_MEMORY;
    *pEvent = (VkEvent)(uintptr_t)ev;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyEvent(
    VkDevice device, VkEvent event, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    free((H5Event *)(uintptr_t)event);
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkGetEventStatus(VkDevice device, VkEvent event) {
    (void)device;
    H5Event *ev = (H5Event *)(uintptr_t)event;
    return (ev && ev->signaled) ? VK_EVENT_SET : VK_EVENT_RESET;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkSetEvent(VkDevice device, VkEvent event) {
    (void)device;
    H5Event *ev = (H5Event *)(uintptr_t)event;
    if (ev) ev->signaled = 1;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkResetEvent(VkDevice device, VkEvent event) {
    (void)device;
    H5Event *ev = (H5Event *)(uintptr_t)event;
    if (ev) ev->signaled = 0;
    return VK_SUCCESS;
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkCreateQueryPool(
    VkDevice device, const VkQueryPoolCreateInfo *pCreateInfo,
    const VkAllocationCallbacks *pAllocator, VkQueryPool *pQueryPool) {
    (void)device; (void)pAllocator;
    if (!pCreateInfo || !pQueryPool) return VK_ERROR_OUT_OF_HOST_MEMORY;
    H5QueryPool *qp = (H5QueryPool *)calloc(1, sizeof(*qp));
    if (!qp) return VK_ERROR_OUT_OF_HOST_MEMORY;
    qp->type = pCreateInfo->queryType;
    qp->count = pCreateInfo->queryCount;
    qp->values = qp->count ? (uint64_t *)calloc(qp->count, sizeof(uint64_t)) : NULL;
    *pQueryPool = (VkQueryPool)(uintptr_t)qp;
    return VK_SUCCESS;
}

static VKAPI_ATTR void VKAPI_CALL h5_vkDestroyQueryPool(
    VkDevice device, VkQueryPool queryPool, const VkAllocationCallbacks *pAllocator) {
    (void)device; (void)pAllocator;
    H5QueryPool *qp = (H5QueryPool *)(uintptr_t)queryPool;
    if (!qp) return;
    free(qp->values);
    free(qp);
}

static VKAPI_ATTR void VKAPI_CALL h5_vkResetQueryPool(
    VkDevice device, VkQueryPool queryPool, uint32_t firstQuery, uint32_t queryCount) {
    (void)device;
    H5QueryPool *qp = (H5QueryPool *)(uintptr_t)queryPool;
    if (qp && qp->values && firstQuery + queryCount <= qp->count) {
        memset(&qp->values[firstQuery], 0, queryCount * sizeof(uint64_t));
    }
}

static VKAPI_ATTR VkResult VKAPI_CALL h5_vkGetQueryPoolResults(
    VkDevice device, VkQueryPool queryPool, uint32_t firstQuery, uint32_t queryCount,
    size_t dataSize, void *pData, VkDeviceSize stride, VkQueryResultFlags flags) {
    (void)device;
    H5QueryPool *qp = (H5QueryPool *)(uintptr_t)queryPool;
    if (!qp || !pData) return VK_ERROR_INITIALIZATION_FAILED;
    int is64 = (flags & VK_QUERY_RESULT_64_BIT) != 0;
    int with_avail = (flags & VK_QUERY_RESULT_WITH_AVAILABILITY_BIT) != 0;
    uint8_t *dst = (uint8_t *)pData;
    for (uint32_t i = 0; i < queryCount; i++) {
        uint64_t v = (firstQuery + i < qp->count && qp->values) ? qp->values[firstQuery + i] : 0;
        size_t off = (size_t)i * (size_t)(stride ? stride : (is64 ? 8 : 4));
        if (off + (is64 ? 8 : 4) > dataSize) break;
        if (is64) {
            memcpy(dst + off, &v, 8);
            if (with_avail && off + 16 <= dataSize) {
                uint64_t one = 1;
                memcpy(dst + off + 8, &one, 8);
            }
        } else {
            uint32_t v32 = (uint32_t)v;
            memcpy(dst + off, &v32, 4);
            if (with_avail && off + 8 <= dataSize) {
                uint32_t one = 1;
                memcpy(dst + off + 4, &one, 4);
            }
        }
    }
    return VK_SUCCESS;
}

/* ---------- Proc Addr Lookup & ICD Loader Negotiation ---------- */

static PFN_vkVoidFunction lookup_device_proc(const char *name) {
#define DEF(fn) if (strcmp(name, #fn) == 0) return (PFN_vkVoidFunction)h5_##fn
#define ALIAS(alias, fn) if (strcmp(name, #alias) == 0) return (PFN_vkVoidFunction)h5_##fn
    DEF(vkDestroyDevice);
    DEF(vkGetDeviceQueue);
    DEF(vkGetDeviceQueue2);
    DEF(vkQueueWaitIdle);
    DEF(vkDeviceWaitIdle);
    DEF(vkQueueSubmit);
    DEF(vkAllocateMemory);
    DEF(vkFreeMemory);
    DEF(vkMapMemory);
    DEF(vkUnmapMemory);
    DEF(vkFlushMappedMemoryRanges);
    DEF(vkInvalidateMappedMemoryRanges);
    DEF(vkGetDeviceMemoryCommitment);
    DEF(vkCreateBuffer);
    DEF(vkDestroyBuffer);
    DEF(vkGetBufferMemoryRequirements);
    DEF(vkGetBufferMemoryRequirements2);
    ALIAS(vkGetBufferMemoryRequirements2KHR, vkGetBufferMemoryRequirements2);
    DEF(vkBindBufferMemory);
    DEF(vkBindBufferMemory2);
    ALIAS(vkBindBufferMemory2KHR, vkBindBufferMemory2);
    DEF(vkCreateBufferView);
    DEF(vkDestroyBufferView);
    DEF(vkCreateShaderModule);
    DEF(vkDestroyShaderModule);
    DEF(vkCreateDescriptorSetLayout);
    DEF(vkDestroyDescriptorSetLayout);
    DEF(vkGetDescriptorSetLayoutSupport);
    ALIAS(vkGetDescriptorSetLayoutSupportKHR, vkGetDescriptorSetLayoutSupport);
    DEF(vkCreatePipelineLayout);
    DEF(vkDestroyPipelineLayout);
    DEF(vkCreateDescriptorPool);
    DEF(vkDestroyDescriptorPool);
    DEF(vkResetDescriptorPool);
    DEF(vkAllocateDescriptorSets);
    DEF(vkFreeDescriptorSets);
    DEF(vkUpdateDescriptorSets);
    DEF(vkCreatePipelineCache);
    DEF(vkDestroyPipelineCache);
    DEF(vkGetPipelineCacheData);
    DEF(vkMergePipelineCaches);
    DEF(vkCreateComputePipelines);
    DEF(vkDestroyPipeline);
    DEF(vkCreateCommandPool);
    DEF(vkDestroyCommandPool);
    DEF(vkResetCommandPool);
    DEF(vkAllocateCommandBuffers);
    DEF(vkFreeCommandBuffers);
    DEF(vkBeginCommandBuffer);
    DEF(vkEndCommandBuffer);
    DEF(vkResetCommandBuffer);
    DEF(vkCmdBindPipeline);
    DEF(vkCmdBindDescriptorSets);
    DEF(vkCmdPushConstants);
    DEF(vkCmdDispatch);
    DEF(vkCmdDispatchIndirect);
    DEF(vkCmdCopyBuffer);
    DEF(vkCmdFillBuffer);
    DEF(vkCmdUpdateBuffer);
    DEF(vkCmdPipelineBarrier);
    DEF(vkCmdSetEvent);
    DEF(vkCmdResetEvent);
    DEF(vkCmdWaitEvents);
    DEF(vkCmdResetQueryPool);
    DEF(vkCmdWriteTimestamp);
    DEF(vkCreateFence);
    DEF(vkDestroyFence);
    DEF(vkResetFences);
    DEF(vkGetFenceStatus);
    DEF(vkWaitForFences);
    DEF(vkCreateSemaphore);
    DEF(vkDestroySemaphore);
    DEF(vkGetSemaphoreCounterValue);
    ALIAS(vkGetSemaphoreCounterValueKHR, vkGetSemaphoreCounterValue);
    DEF(vkWaitSemaphores);
    ALIAS(vkWaitSemaphoresKHR, vkWaitSemaphores);
    DEF(vkSignalSemaphore);
    ALIAS(vkSignalSemaphoreKHR, vkSignalSemaphore);
    DEF(vkCreateEvent);
    DEF(vkDestroyEvent);
    DEF(vkGetEventStatus);
    DEF(vkSetEvent);
    DEF(vkResetEvent);
    DEF(vkCreateQueryPool);
    DEF(vkDestroyQueryPool);
    DEF(vkResetQueryPool);
    ALIAS(vkResetQueryPoolEXT, vkResetQueryPool);
    DEF(vkGetQueryPoolResults);
#undef DEF
#undef ALIAS
    return NULL;
}

static VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL h5_vkGetDeviceProcAddr(VkDevice device, const char *pName) {
    if (!device || !pName) return NULL;
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)h5_vkGetDeviceProcAddr;
    return lookup_device_proc(pName);
}

static PFN_vkVoidFunction lookup_physdev_proc(const char *name) {
#define DEF(fn) if (strcmp(name, #fn) == 0) return (PFN_vkVoidFunction)h5_##fn
#define ALIAS(alias, fn) if (strcmp(name, #alias) == 0) return (PFN_vkVoidFunction)h5_##fn
    DEF(vkGetPhysicalDeviceProperties);
    DEF(vkGetPhysicalDeviceProperties2);
    ALIAS(vkGetPhysicalDeviceProperties2KHR, vkGetPhysicalDeviceProperties2);
    DEF(vkGetPhysicalDeviceFeatures);
    DEF(vkGetPhysicalDeviceFeatures2);
    ALIAS(vkGetPhysicalDeviceFeatures2KHR, vkGetPhysicalDeviceFeatures2);
    DEF(vkGetPhysicalDeviceQueueFamilyProperties);
    DEF(vkGetPhysicalDeviceQueueFamilyProperties2);
    ALIAS(vkGetPhysicalDeviceQueueFamilyProperties2KHR, vkGetPhysicalDeviceQueueFamilyProperties2);
    DEF(vkGetPhysicalDeviceMemoryProperties);
    DEF(vkGetPhysicalDeviceMemoryProperties2);
    ALIAS(vkGetPhysicalDeviceMemoryProperties2KHR, vkGetPhysicalDeviceMemoryProperties2);
    DEF(vkEnumerateDeviceExtensionProperties);
    DEF(vkEnumerateDeviceLayerProperties);
    DEF(vkGetPhysicalDeviceFormatProperties);
    DEF(vkGetPhysicalDeviceFormatProperties2);
    ALIAS(vkGetPhysicalDeviceFormatProperties2KHR, vkGetPhysicalDeviceFormatProperties2);
    DEF(vkGetPhysicalDeviceImageFormatProperties);
    DEF(vkGetPhysicalDeviceImageFormatProperties2);
    ALIAS(vkGetPhysicalDeviceImageFormatProperties2KHR, vkGetPhysicalDeviceImageFormatProperties2);
    DEF(vkGetPhysicalDeviceSparseImageFormatProperties);
    DEF(vkGetPhysicalDeviceSparseImageFormatProperties2);
    ALIAS(vkGetPhysicalDeviceSparseImageFormatProperties2KHR, vkGetPhysicalDeviceSparseImageFormatProperties2);
    DEF(vkCreateDevice);
#undef DEF
#undef ALIAS
    return NULL;
}

H5VK_EXPORT VKAPI_ATTR VkResult VKAPI_CALL vk_icdNegotiateLoaderICDInterfaceVersion(uint32_t *pSupportedVersion) {
    if (!pSupportedVersion) return VK_ERROR_INITIALIZATION_FAILED;
    if (*pSupportedVersion > 7u) *pSupportedVersion = 7u;
    return VK_SUCCESS;
}

H5VK_EXPORT VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vk_icdGetPhysicalDeviceProcAddr(VkInstance instance, const char *pName) {
    (void)instance;
    if (!pName) return NULL;
    return lookup_physdev_proc(pName);
}

H5VK_EXPORT VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vk_icdGetInstanceProcAddr(VkInstance instance, const char *pName) {
    if (!pName) return NULL;
    if (strcmp(pName, "vk_icdNegotiateLoaderICDInterfaceVersion") == 0)
        return (PFN_vkVoidFunction)vk_icdNegotiateLoaderICDInterfaceVersion;
    if (strcmp(pName, "vk_icdGetPhysicalDeviceProcAddr") == 0)
        return (PFN_vkVoidFunction)vk_icdGetPhysicalDeviceProcAddr;
    if (strcmp(pName, "vk_icdGetInstanceProcAddr") == 0 || strcmp(pName, "vkGetInstanceProcAddr") == 0)
        return (PFN_vkVoidFunction)vk_icdGetInstanceProcAddr;

    /* Global functions (valid with instance == NULL). */
    if (strcmp(pName, "vkEnumerateInstanceVersion") == 0) return (PFN_vkVoidFunction)h5_vkEnumerateInstanceVersion;
    if (strcmp(pName, "vkEnumerateInstanceExtensionProperties") == 0) return (PFN_vkVoidFunction)h5_vkEnumerateInstanceExtensionProperties;
    if (strcmp(pName, "vkEnumerateInstanceLayerProperties") == 0) return (PFN_vkVoidFunction)h5_vkEnumerateInstanceLayerProperties;
    if (strcmp(pName, "vkCreateInstance") == 0) return (PFN_vkVoidFunction)h5_vkCreateInstance;
    if (!instance) return NULL;

    /* Instance functions. */
    if (strcmp(pName, "vkDestroyInstance") == 0) return (PFN_vkVoidFunction)h5_vkDestroyInstance;
    if (strcmp(pName, "vkEnumeratePhysicalDevices") == 0) return (PFN_vkVoidFunction)h5_vkEnumeratePhysicalDevices;
    if (strcmp(pName, "vkEnumeratePhysicalDeviceGroups") == 0 ||
        strcmp(pName, "vkEnumeratePhysicalDeviceGroupsKHR") == 0)
        return (PFN_vkVoidFunction)h5_vkEnumeratePhysicalDeviceGroups;

    PFN_vkVoidFunction pf = lookup_physdev_proc(pName);
    if (pf) return pf;
    if (strcmp(pName, "vkGetDeviceProcAddr") == 0) return (PFN_vkVoidFunction)h5_vkGetDeviceProcAddr;
    return lookup_device_proc(pName);
}
