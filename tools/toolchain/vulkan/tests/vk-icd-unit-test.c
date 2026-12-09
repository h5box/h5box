/*
 * Native host unit tests for h5vk_icd.c (AArch64 Vulkan ICD logic) using an in-process mock ring backend.
 * Exercises ICD state machines directly with deterministic out-of-order fence completion and delayed fused readbacks:
 *   - P0-1: in-flight appended_rbs must not be overwritten by old shadow on subsequent submit read
 *   - P0-2: waitAll=VK_FALSE bitmask handling & out-of-order completion must not advance completed state / skip FREE_MEMORY(sync=1)
 *   - P0-3: ICD propagates fence/semaphore error codes (VK_ERROR_DEVICE_LOST)
 *   - P1-1: vkUnmapMemory with in-flight fused readback preserves both GPU writes and disjoint CPU writes
 *   - P1-4: merged multi-submit timeline semaphore prev_value & synthetic fence cleanup (DESTROY_FENCE)
 *   - P1-5: DIRECT_UPLOAD source mixed with fallback_rbs still marks non-dirty subrange stale
 *   - P1-6 & Minor-4: partial invalidate/flush/map, disjoint stale ranges, no duplicate stale+mapped upload
 *
 * SPDX-License-Identifier: Apache-2.0 OR MIT
 */
#define _GNU_SOURCE
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define VK_NO_PROTOTYPES
#include <vulkan/vk_icd.h>
#include <vulkan/vulkan.h>

#include "../icd/h5vk_proto.h"

/* ---------- Mock Ring & Simulated GPU State ---------- */

#define MOCK_MAX_PTRS 16384
static const void *g_ptr_tab[MOCK_MAX_PTRS];
static uint32_t g_ptr_cnt = 0;

uint32_t h5vk_guest_ptr(const void *p) {
    if (!p || g_ptr_cnt >= MOCK_MAX_PTRS) return 0u;
    uint32_t idx = g_ptr_cnt++;
    g_ptr_tab[idx] = p;
    return 0x10000000u + idx * 4096u;
}

static void *mock_resolve(uint32_t gptr) {
    if (gptr < 0x10000000u) return NULL;
    uint32_t idx = (gptr - 0x10000000u) / 4096u;
    if (idx >= g_ptr_cnt) return NULL;
    return (void *)g_ptr_tab[idx];
}

typedef struct MockMem {
    uint32_t id;
    uint8_t *buf;
    size_t size;
    int alive;
} MockMem;

typedef struct MockPendingRb {
    uint32_t fence_id;
    uint32_t src_mem_id;
    uint32_t dst_mem_id;
    uint64_t src_off;
    uint8_t *dst_host;
    uint32_t len;
    uint8_t *snapshot; /* bytes captured at GPU execution time before mapAsync finishes */
    int done;
    int aborted;
} MockPendingRb;

typedef struct MockFence {
    uint32_t id;
    int signaled;
    int32_t error;
    int destroyed;
} MockFence;

typedef struct MockUploadRec {
    uint32_t mem_id;
    uint64_t off;
    uint32_t len;
    uint8_t first_byte;
} MockUploadRec;

typedef struct MockState {
    MockMem mems[64];
    size_t mem_cnt;
    MockPendingRb rbs[512];
    size_t rb_cnt;
    MockFence fences[512];
    size_t fence_cnt;

    /* Controls & observability */
    int hold_fused_readbacks; /* when 1, QUEUE_SUBMIT keeps fences with READBACK pending until explicitly completed */
    int hold_all_fences;      /* when 1, QUEUE_SUBMIT keeps every fence pending until explicitly completed */
    int fail_wait_idle;       /* when 1, QUEUE_WAIT_IDLE returns VK_ERROR_DEVICE_LOST */
    int32_t force_fence_error;
    int wait_idle_calls;
    int free_sync_calls;
    int free_async_calls;
    uint32_t last_free_mem_id;
    int destroy_fence_calls;
    uint32_t last_destroyed_fence_id;
    int direct_upload_cmds;
    int fused_rb_cmds;
    MockUploadRec uploads[256];
    size_t upload_cnt;
} MockState;

static MockState g_mock;

static void mock_reset(void) {
    for (size_t i = 0; i < g_mock.mem_cnt; i++) free(g_mock.mems[i].buf);
    for (size_t i = 0; i < g_mock.rb_cnt; i++) free(g_mock.rbs[i].snapshot);
    memset(&g_mock, 0, sizeof(g_mock));
    g_ptr_cnt = 0;
}

static MockMem *mock_find_mem(uint32_t id) {
    for (size_t i = 0; i < g_mock.mem_cnt; i++) {
        if (g_mock.mems[i].id == id && g_mock.mems[i].alive) return &g_mock.mems[i];
    }
    return NULL;
}

static MockFence *mock_get_fence(uint32_t id, int create) {
    for (size_t i = 0; i < g_mock.fence_cnt; i++) {
        if (g_mock.fences[i].id == id) return &g_mock.fences[i];
    }
    if (!create || g_mock.fence_cnt >= 512) return NULL;
    MockFence *f = &g_mock.fences[g_mock.fence_cnt++];
    memset(f, 0, sizeof(*f));
    f->id = id;
    return f;
}

static void mock_complete_fence(uint32_t fence_id) {
    for (size_t i = 0; i < g_mock.rb_cnt; i++) {
        MockPendingRb *rb = &g_mock.rbs[i];
        if (!rb->done && rb->fence_id == fence_id) {
            rb->done = 1;
            if (!rb->aborted && mock_find_mem(rb->dst_mem_id) && rb->dst_host && rb->snapshot) {
                memcpy(rb->dst_host, rb->snapshot, rb->len);
            }
        }
    }
    MockFence *f = mock_get_fence(fence_id, 0);
    if (f) {
        if (g_mock.force_fence_error) {
            f->error = g_mock.force_fence_error;
            f->signaled = 0;
        } else {
            f->signaled = 1;
        }
    }
}

static void mock_complete_all(void) {
    for (size_t i = 0; i < g_mock.fence_cnt; i++) {
        if (!g_mock.fences[i].signaled && !g_mock.fences[i].error) {
            mock_complete_fence(g_mock.fences[i].id);
        }
    }
    for (size_t i = 0; i < g_mock.rb_cnt; i++) {
        MockPendingRb *rb = &g_mock.rbs[i];
        if (!rb->done) {
            rb->done = 1;
            if (!rb->aborted && mock_find_mem(rb->dst_mem_id) && rb->dst_host && rb->snapshot) {
                memcpy(rb->dst_host, rb->snapshot, rb->len);
            }
        }
    }
}

static uint64_t mock_u64(uint32_t lo, uint32_t hi) {
    return ((uint64_t)hi << 32) | (uint64_t)lo;
}

int h5vk_ring_connect(void) { return 1; }

int h5vk_ring_send(uint32_t op, const uint32_t *args, uint32_t nargs) {
    if (op == H5VK_OP_FREE_MEMORY && nargs >= 2) {
        g_mock.free_async_calls++;
        g_mock.last_free_mem_id = args[1];
        MockMem *m = mock_find_mem(args[1]);
        if (m) m->alive = 0;
        for (size_t i = 0; i < g_mock.rb_cnt; i++) {
            if (g_mock.rbs[i].dst_mem_id == args[1]) g_mock.rbs[i].aborted = 1;
        }
    } else if (op == H5VK_OP_DESTROY_FENCE && nargs >= 2) {
        g_mock.destroy_fence_calls++;
        g_mock.last_destroyed_fence_id = args[1];
        MockFence *f = mock_get_fence(args[1], 0);
        if (f) f->destroyed = 1;
    } else if (op == H5VK_OP_RESET_FENCES && nargs >= 2) {
        uint32_t cnt = args[1];
        for (uint32_t i = 0; i < cnt && 2u + i < nargs; i++) {
            MockFence *f = mock_get_fence(args[2u + i], 1);
            if (f) { f->signaled = 0; f->error = 0; }
        }
    }
    return 1;
}

int h5vk_ring_call(uint32_t op, const uint32_t *args, uint32_t nargs, uint32_t out_res[8]) {
    memset(out_res, 0, 8 * sizeof(uint32_t));
    switch (op) {
        case H5VK_OP_HANDSHAKE:
            out_res[0] = (uint32_t)VK_SUCCESS;
            out_res[1] = H5VK_PROTO_VERSION;
            return 1;
        case H5VK_OP_ENUMERATE_ADAPTER: {
            H5VkAdapterInfoWire *w = (H5VkAdapterInfoWire *)mock_resolve(args[0]);
            assert(w != NULL);
            memset(w, 0, sizeof(*w));
            w->structSize = sizeof(*w);
            w->maxBufferSize = 256ull << 20;
            w->maxStorageBufferBindingSize = 256ull << 20;
            w->maxUniformBufferBindingSize = 65536;
            w->maxBindGroups = 4;
            w->minStorageBufferOffsetAlignment = 256;
            w->minUniformBufferOffsetAlignment = 256;
            snprintf(w->deviceName, sizeof(w->deviceName), "h5box (mock-icd-test)");
            snprintf(w->vendorName, sizeof(w->vendorName), "mock");
            out_res[0] = (uint32_t)VK_SUCCESS;
            out_res[1] = 1u;
            out_res[2] = (uint32_t)sizeof(*w);
            return 1;
        }
        case H5VK_OP_CREATE_DEVICE: {
            H5VkAdapterInfoWire *w = (H5VkAdapterInfoWire *)mock_resolve(args[2]);
            assert(w != NULL);
            memset(w, 0, sizeof(*w));
            w->structSize = sizeof(*w);
            w->maxBufferSize = 256ull << 20;
            w->maxStorageBufferBindingSize = 256ull << 20;
            w->maxUniformBufferBindingSize = 65536;
            w->maxBindGroups = 4;
            w->minStorageBufferOffsetAlignment = 256;
            w->minUniformBufferOffsetAlignment = 256;
            snprintf(w->deviceName, sizeof(w->deviceName), "h5box (mock-icd-test)");
            out_res[0] = (uint32_t)VK_SUCCESS;
            out_res[1] = (uint32_t)sizeof(*w);
            return 1;
        }
        case H5VK_OP_DESTROY_DEVICE:
            out_res[0] = (uint32_t)VK_SUCCESS;
            return 1;
        case H5VK_OP_ALLOC_MEMORY: {
            uint64_t sz = mock_u64(args[2], args[3]);
            uint64_t aligned = (sz + 3ull) & ~3ull;
            MockMem *m = &g_mock.mems[g_mock.mem_cnt++];
            m->id = args[1];
            m->size = (size_t)aligned;
            m->buf = (uint8_t *)calloc(1, m->size);
            m->alive = 1;
            out_res[0] = (uint32_t)VK_SUCCESS;
            return 1;
        }
        case H5VK_OP_FREE_MEMORY: {
            assert(nargs >= 3 && args[2] != 0);
            g_mock.free_sync_calls++;
            g_mock.last_free_mem_id = args[1];
            MockMem *m = mock_find_mem(args[1]);
            if (m) m->alive = 0;
            for (size_t i = 0; i < g_mock.rb_cnt; i++) {
                if (g_mock.rbs[i].dst_mem_id == args[1]) g_mock.rbs[i].aborted = 1;
            }
            out_res[0] = (uint32_t)VK_SUCCESS;
            return 1;
        }
        case H5VK_OP_BUFFER_UPLOAD: {
            MockMem *m = mock_find_mem(args[1]);
            uint64_t off = mock_u64(args[2], args[3]);
            uint8_t *src = (uint8_t *)mock_resolve(args[4]);
            uint32_t len = args[5];
            assert(m && src && off + len <= m->size);
            memcpy(m->buf + off, src, len);
            if (g_mock.upload_cnt < 256) {
                g_mock.uploads[g_mock.upload_cnt++] = (MockUploadRec){ args[1], off, len, len ? src[0] : 0 };
            }
            out_res[0] = (uint32_t)VK_SUCCESS;
            return 1;
        }
        case H5VK_OP_BUFFER_READBACK: {
            MockMem *m = mock_find_mem(args[1]);
            uint64_t off = mock_u64(args[2], args[3]);
            uint8_t *dst = (uint8_t *)mock_resolve(args[4]);
            uint32_t len = args[5];
            assert(m && dst && off + len <= m->size);
            memcpy(dst, m->buf + off, len);
            out_res[0] = (uint32_t)VK_SUCCESS;
            return 1;
        }
        case H5VK_OP_QUEUE_SUBMIT: {
            uint32_t fence_id = args[1];
            uint32_t *stream = args[3] ? (uint32_t *)mock_resolve(args[2]) : NULL;
            uint32_t total_words = args[3] / 4u;
            int has_rb = 0;
            for (uint32_t pos = 0; pos < total_words; ) {
                uint32_t cmd = stream[pos];
                uint32_t wc = stream[pos + 1];
                assert(wc >= 2 && pos + wc <= total_words);
                if (cmd == H5VK_CMD_DIRECT_UPLOAD) {
                    g_mock.direct_upload_cmds++;
                    MockMem *dst = mock_find_mem(stream[pos + 2]);
                    uint64_t dst_off = mock_u64(stream[pos + 3], stream[pos + 4]);
                    uint8_t *src = (uint8_t *)mock_resolve(stream[pos + 5]);
                    uint32_t len = stream[pos + 6];
                    assert(dst && src && dst_off + len <= dst->size);
                    memcpy(dst->buf + dst_off, src, len);
                } else if (cmd == H5VK_CMD_COPY_BUFFER) {
                    MockMem *src = mock_find_mem(stream[pos + 2]);
                    MockMem *dst = mock_find_mem(stream[pos + 3]);
                    uint64_t so = mock_u64(stream[pos + 4], stream[pos + 5]);
                    uint64_t doff = mock_u64(stream[pos + 6], stream[pos + 7]);
                    uint64_t sz = mock_u64(stream[pos + 8], stream[pos + 9]);
                    assert(src && dst && so + sz <= src->size && doff + sz <= dst->size);
                    memcpy(dst->buf + doff, src->buf + so, (size_t)sz);
                } else if (cmd == H5VK_CMD_FILL_BUFFER) {
                    MockMem *dst = mock_find_mem(stream[pos + 2]);
                    uint64_t doff = mock_u64(stream[pos + 3], stream[pos + 4]);
                    uint64_t sz = mock_u64(stream[pos + 5], stream[pos + 6]);
                    uint32_t val = stream[pos + 7];
                    assert(dst && doff + sz <= dst->size);
                    for (uint64_t k = 0; k < sz; k += 4) memcpy(dst->buf + doff + k, &val, 4);
                } else if (cmd == H5VK_CMD_READBACK) {
                    g_mock.fused_rb_cmds++;
                    has_rb = 1;
                    MockMem *src = mock_find_mem(stream[pos + 2]);
                    uint32_t dst_mem_id = stream[pos + 3];
                    uint64_t so = mock_u64(stream[pos + 4], stream[pos + 5]);
                    uint8_t *dst_host = (uint8_t *)mock_resolve(stream[pos + 6]);
                    uint32_t len = stream[pos + 7];
                    assert(src && dst_host && so + len <= src->size);
                    MockPendingRb *rb = &g_mock.rbs[g_mock.rb_cnt++];
                    memset(rb, 0, sizeof(*rb));
                    rb->fence_id = fence_id;
                    rb->src_mem_id = src->id;
                    rb->dst_mem_id = dst_mem_id;
                    rb->src_off = so;
                    rb->dst_host = dst_host;
                    rb->len = len;
                    rb->snapshot = (uint8_t *)malloc(len);
                    memcpy(rb->snapshot, src->buf + so, len);
                }
                pos += wc;
            }
            if (fence_id != 0) {
                MockFence *f = mock_get_fence(fence_id, 1);
                f->signaled = 0;
                f->error = 0;
                f->destroyed = 0;
                if (!g_mock.hold_all_fences && (!g_mock.hold_fused_readbacks || !has_rb)) {
                    mock_complete_fence(fence_id);
                }
            } else if (!g_mock.hold_fused_readbacks) {
                mock_complete_all();
            }
            out_res[0] = (uint32_t)VK_SUCCESS;
            return 1;
        }
        case H5VK_OP_GET_FENCE_STATUS: {
            MockFence *f = mock_get_fence(args[1], 0);
            if (!f || f->destroyed) {
                out_res[0] = (uint32_t)VK_SUCCESS;
            } else if (f->error) {
                out_res[0] = (uint32_t)f->error;
            } else {
                out_res[0] = (uint32_t)(f->signaled ? VK_SUCCESS : VK_NOT_READY);
            }
            return 1;
        }
        case H5VK_OP_WAIT_FENCES: {
            uint32_t wait_all = args[1];
            uint32_t cnt = args[4];
            for (uint32_t i = 0; i < cnt; i++) {
                MockFence *f = mock_get_fence(args[5u + i], 0);
                if (f && !f->destroyed && f->error) {
                    out_res[0] = (uint32_t)f->error;
                    return 1;
                }
            }
            int any_ready = 0, all_ready = 1;
            for (uint32_t i = 0; i < cnt; i++) {
                MockFence *f = mock_get_fence(args[5u + i], 0);
                int rdy = (!f || f->destroyed || f->signaled);
                if (rdy) any_ready = 1;
                else all_ready = 0;
            }
            if ((wait_all && !all_ready) || (!wait_all && !any_ready)) {
                if (mock_u64(args[2], args[3]) == 0ull) {
                    out_res[0] = (uint32_t)VK_TIMEOUT;
                    return 1;
                }
                /* For tests that wait_all on held fences, complete all pending. */
                for (uint32_t i = 0; i < cnt; i++) mock_complete_fence(args[5u + i]);
                for (uint32_t i = 0; i < cnt; i++) {
                    MockFence *f = mock_get_fence(args[5u + i], 0);
                    if (f && !f->destroyed && f->error) {
                        out_res[0] = (uint32_t)f->error;
                        return 1;
                    }
                }
            }
            out_res[0] = (uint32_t)VK_SUCCESS;
            for (uint32_t i = 0; i < cnt && i < 224u; i++) {
                MockFence *f = mock_get_fence(args[5u + i], 0);
                if (!f || f->destroyed || f->signaled) {
                    out_res[1u + (i >> 5)] |= (1u << (i & 31u));
                }
            }
            return 1;
        }
        case H5VK_OP_QUEUE_WAIT_IDLE:
        case H5VK_OP_DEVICE_WAIT_IDLE:
            g_mock.wait_idle_calls++;
            if (g_mock.fail_wait_idle) {
                out_res[0] = (uint32_t)VK_ERROR_DEVICE_LOST;
                return 1;
            }
            mock_complete_all();
            out_res[0] = (uint32_t)VK_SUCCESS;
            return 1;
        default:
            fprintf(stderr, "Unexpected mock ring op 0x%x\n", op);
            abort();
    }
}

/* Pull in the real unmodified ICD source directly. */
#include "../icd/h5vk_icd.c"

/* ---------- Helper utilities ---------- */

#define TCHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "ICD_UNIT_FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

typedef struct TestEnv {
    VkInstance inst;
    VkPhysicalDevice phys;
    VkDevice dev;
    VkQueue queue;
    VkCommandPool pool;
} TestEnv;

static TestEnv env_init(void) {
    mock_reset();
    TestEnv e = { 0 };
    VkInstanceCreateInfo ici = { .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO };
    TCHECK(h5_vkCreateInstance(&ici, NULL, &e.inst) == VK_SUCCESS, "create instance");
    uint32_t n = 1;
    TCHECK(h5_vkEnumeratePhysicalDevices(e.inst, &n, &e.phys) == VK_SUCCESS && n == 1, "enum phys");
    float prio = 1.0f;
    VkDeviceQueueCreateInfo qci = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueCount = 1, .pQueuePriorities = &prio };
    VkDeviceCreateInfo dci = { .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .queueCreateInfoCount = 1, .pQueueCreateInfos = &qci };
    TCHECK(h5_vkCreateDevice(e.phys, &dci, NULL, &e.dev) == VK_SUCCESS, "create dev");
    h5_vkGetDeviceQueue(e.dev, 0, 0, &e.queue);
    VkCommandPoolCreateInfo cpci = { .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO };
    TCHECK(h5_vkCreateCommandPool(e.dev, &cpci, NULL, &e.pool) == VK_SUCCESS, "create pool");
    return e;
}

static void env_destroy(TestEnv *e) {
    h5_vkDestroyCommandPool(e->dev, e->pool, NULL);
    h5_vkDestroyDevice(e->dev, NULL);
    h5_vkDestroyInstance(e->inst, NULL);
}

static void mk_buf(TestEnv *e, uint64_t sz, uint32_t mem_type, VkBuffer *b, VkDeviceMemory *m) {
    VkBufferCreateInfo bci = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = sz, .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT };
    TCHECK(h5_vkCreateBuffer(e->dev, &bci, NULL, b) == VK_SUCCESS, "create buf");
    VkMemoryAllocateInfo mai = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = sz, .memoryTypeIndex = mem_type };
    TCHECK(h5_vkAllocateMemory(e->dev, &mai, NULL, m) == VK_SUCCESS, "alloc mem");
    TCHECK(h5_vkBindBufferMemory(e->dev, *b, *m, 0) == VK_SUCCESS, "bind buf");
}

static VkCommandBuffer mk_cb(TestEnv *e) {
    VkCommandBufferAllocateInfo ai = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = e->pool, .commandBufferCount = 1 };
    VkCommandBuffer cb = VK_NULL_HANDLE;
    TCHECK(h5_vkAllocateCommandBuffers(e->dev, &ai, &cb) == VK_SUCCESS, "alloc cb");
    VkCommandBufferBeginInfo bi = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO };
    TCHECK(h5_vkBeginCommandBuffer(cb, &bi) == VK_SUCCESS, "begin cb");
    return cb;
}

static VkFence mk_fence(TestEnv *e) {
    VkFenceCreateInfo fci = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
    VkFence f = VK_NULL_HANDLE;
    TCHECK(h5_vkCreateFence(e->dev, &fci, NULL, &f) == VK_SUCCESS, "create fence");
    return f;
}

/* ---------- Test 1 (P0-1): in-flight appended_rbs must not be overwritten by old shadow on Submit 2 read ---------- */
static void test_p0_1_inflight_appended_rb(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bM, bDev;
    VkDeviceMemory mM, mDev;
    mk_buf(&e, 1024, 1, &bM, &mM);   /* HOST_VISIBLE */
    mk_buf(&e, 1024, 0, &bDev, &mDev); /* DEVICE_LOCAL */

    uint32_t *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM) == VK_SUCCESS, "map M");
    for (int i = 0; i < 256; i++) pM[i] = 0xDEADBEEFu;

    /* Submit 1: GPU writes 0xCAFEBABE to M[0..512) -> appended_rbs in flight (shadow STILL 0xDEADBEEF!) */
    VkCommandBuffer cb1 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb1, bM, 0, 512, 0xCAFEBABEu);
    h5_vkEndCommandBuffer(cb1);
    VkFence f1 = mk_fence(&e);
    VkSubmitInfo si1 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb1 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit 1");
    TCHECK(pM[0] == 0xDEADBEEFu, "shadow must still hold old sentinel while Submit 1 mapAsync is pending");

    /* Submit 2 (WITHOUT waiting for f1!): reads M[0..512) -> bDev[0..512).
       Must drain Submit 1's fused readback BEFORE uploading M, never overwriting GPU output with 0xDEADBEEF! */
    VkCommandBuffer cb2 = mk_cb(&e);
    VkBufferCopy cp = { 0, 0, 512 };
    h5_vkCmdCopyBuffer(cb2, bM, bDev, 1, &cp);
    h5_vkEndCommandBuffer(cb2);
    VkFence f2 = mk_fence(&e);
    VkSubmitInfo si2 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb2 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si2, f2) == VK_SUCCESS, "submit 2");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f2, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f2");

    MockMem *dev_mm = mock_find_mem(((H5DeviceMemory *)(uintptr_t)mDev)->id);
    TCHECK(dev_mm != NULL, "dev mem alive");
    uint32_t got = 0;
    memcpy(&got, dev_mm->buf, 4);
    TCHECK(got == 0xCAFEBABEu, "P0-1: Submit 2 must read Submit 1 GPU result 0xCAFEBABE, not stale shadow 0xDEADBEEF");
    TCHECK(pM[0] == 0xCAFEBABEu, "P0-1: shadow must reflect 0xCAFEBABE");

    h5_vkDestroyFence(e.dev, f1, NULL);
    h5_vkDestroyFence(e.dev, f2, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb1);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb2);
    h5_vkUnmapMemory(e.dev, mM);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    h5_vkDestroyBuffer(e.dev, bDev, NULL); h5_vkFreeMemory(e.dev, mDev, NULL);
    env_destroy(&e);
    printf("PASS icd_p0_1_inflight_appended_rb\n");
}

/* ---------- Test 2 (P0-2): out-of-order completion + waitAll=VK_FALSE + FREE_MEMORY(sync=1) ---------- */
static void test_p0_2_ooo_waitall_false_and_free_sync(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bDev1, bM1, bM2, bDev2;
    VkDeviceMemory mDev1, mM1, mM2, mDev2;
    mk_buf(&e, 1024, 0, &bDev1, &mDev1);
    mk_buf(&e, 1024, 1, &bM1, &mM1);
    mk_buf(&e, 1024, 1, &bM2, &mM2);
    mk_buf(&e, 1024, 0, &bDev2, &mDev2);

    void *pM1 = NULL, *pM2 = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM1, 0, VK_WHOLE_SIZE, 0, &pM1) == VK_SUCCESS, "map M1");
    TCHECK(h5_vkMapMemory(e.dev, mM2, 0, VK_WHOLE_SIZE, 0, &pM2) == VK_SUCCESS, "map M2");
    memset(pM2, 0x77, 1024);

    /* Submit 1 (seq=1, f1): fused readback dev1 -> M1 (held pending in mock Worker) */
    VkCommandBuffer cb1 = mk_cb(&e);
    VkBufferCopy cp1 = { 0, 0, 256 };
    h5_vkCmdCopyBuffer(cb1, bDev1, bM1, 1, &cp1);
    h5_vkEndCommandBuffer(cb1);
    VkFence f1 = mk_fence(&e);
    VkSubmitInfo si1 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb1 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit 1");

    /* Submit 2 (seq=2, f2): pure prefix DIRECT_UPLOAD M2 -> dev2 (completes immediately!) */
    VkCommandBuffer cb2 = mk_cb(&e);
    VkBufferCopy cp2 = { 0, 0, 256 };
    h5_vkCmdCopyBuffer(cb2, bM2, bDev2, 1, &cp2);
    h5_vkEndCommandBuffer(cb2);
    VkFence f2 = mk_fence(&e);
    VkSubmitInfo si2 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb2 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si2, f2) == VK_SUCCESS, "submit 2");
    TCHECK(g_mock.direct_upload_cmds >= 1, "Submit 2 should use DIRECT_UPLOAD");

    /* Wait with waitAll = VK_FALSE on [f1, f2]: only f2 is ready! */
    VkFence pair[2] = { f1, f2 };
    TCHECK(h5_vkWaitForFences(e.dev, 2, pair, VK_FALSE, UINT64_MAX) == VK_SUCCESS, "waitAll=VK_FALSE");
    TCHECK(h5_vkGetFenceStatus(e.dev, f1) == VK_NOT_READY, "P0-2a: f1 must remain NOT_READY when only f2 completed");
    TCHECK(h5_vkGetFenceStatus(e.dev, f2) == VK_SUCCESS, "P0-2a: f2 must be signaled");

    /* Now free M1 while f1's fused readback is STILL in flight (even though seq=2 f2 already finished!).
       Must send synchronous FREE_MEMORY(sync=1), NOT async FREE_MEMORY(sync=0)! */
    int sync_before = g_mock.free_sync_calls;
    int async_before = g_mock.free_async_calls;
    h5_vkDestroyBuffer(e.dev, bM1, NULL);
    h5_vkFreeMemory(e.dev, mM1, NULL);
    TCHECK(g_mock.free_sync_calls == sync_before + 1, "P0-2b: FREE_MEMORY must use sync=1 while earlier fused submit is still in flight");
    TCHECK(g_mock.free_async_calls == async_before, "P0-2b: FREE_MEMORY must NOT use async send while earlier fused submit is in flight");

    /* Complete f1 safely after free */
    mock_complete_fence(((H5Fence *)(uintptr_t)f1)->id);
    TCHECK(h5_vkGetFenceStatus(e.dev, f1) == VK_SUCCESS, "f1 completes cleanly");

    h5_vkDestroyFence(e.dev, f1, NULL);
    h5_vkDestroyFence(e.dev, f2, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb1);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb2);
    h5_vkUnmapMemory(e.dev, mM2);
    h5_vkDestroyBuffer(e.dev, bDev1, NULL); h5_vkFreeMemory(e.dev, mDev1, NULL);
    h5_vkDestroyBuffer(e.dev, bM2, NULL); h5_vkFreeMemory(e.dev, mM2, NULL);
    h5_vkDestroyBuffer(e.dev, bDev2, NULL); h5_vkFreeMemory(e.dev, mDev2, NULL);
    env_destroy(&e);
    printf("PASS icd_p0_2_ooo_waitall_false_and_free_sync\n");
}

/* ---------- Test 3 (P0-3 ICD propagation): failed fence / timeline semaphore propagates VK_ERROR_DEVICE_LOST ---------- */
static void test_p0_3_icd_error_propagation(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bM; VkDeviceMemory mM;
    mk_buf(&e, 256, 1, &bM, &mM);
    void *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, &pM) == VK_SUCCESS, "map");

    VkSemaphoreTypeCreateInfo stci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO, .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE, .initialValue = 0 };
    VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &stci };
    VkSemaphore tsem = VK_NULL_HANDLE;
    TCHECK(h5_vkCreateSemaphore(e.dev, &sci, NULL, &tsem) == VK_SUCCESS, "create tsem");

    VkCommandBuffer cb = mk_cb(&e);
    h5_vkCmdFillBuffer(cb, bM, 0, 256, 0x11111111u);
    h5_vkEndCommandBuffer(cb);
    uint64_t sval = 1;
    VkTimelineSemaphoreSubmitInfo tssi = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &sval };
    VkSubmitInfo si = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &tssi, .commandBufferCount = 1, .pCommandBuffers = &cb, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem };
    VkFence f = mk_fence(&e);
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si, f) == VK_SUCCESS, "submit");

    g_mock.force_fence_error = VK_ERROR_DEVICE_LOST;
    mock_complete_fence(((H5Fence *)(uintptr_t)f)->id);
    TCHECK(h5_vkGetFenceStatus(e.dev, f) == VK_ERROR_DEVICE_LOST, "P0-3: GetFenceStatus must propagate DEVICE_LOST");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f, VK_TRUE, UINT64_MAX) == VK_ERROR_DEVICE_LOST, "P0-3: WaitForFences must propagate DEVICE_LOST");
    uint64_t cval = 99;
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cval) == VK_ERROR_DEVICE_LOST, "P0-3: GetSemaphoreCounterValue must propagate DEVICE_LOST");

    h5_vkDestroySemaphore(e.dev, tsem, NULL);
    h5_vkDestroyFence(e.dev, f, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb);
    h5_vkUnmapMemory(e.dev, mM);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    env_destroy(&e);
    printf("PASS icd_p0_3_error_propagation\n");
}

/* ---------- Test 4 (P1-1): vkUnmapMemory with in-flight fused readback preserves disjoint CPU write ---------- */
static void test_p1_1_unmap_with_fused_pending(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bM; VkDeviceMemory mM;
    mk_buf(&e, 1024, 1, &bM, &mM);
    uint8_t *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM) == VK_SUCCESS, "map");
    memset(pM, 0x00, 1024);

    /* Submit 1 writes [0..512) with 0x55555555 (in-flight fused readback) */
    VkCommandBuffer cb = mk_cb(&e);
    h5_vkCmdFillBuffer(cb, bM, 0, 512, 0x55555555u);
    h5_vkEndCommandBuffer(cb);
    VkFence f = mk_fence(&e);
    VkSubmitInfo si = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si, f) == VK_SUCCESS, "submit");

    /* CPU writes disjoint [512..1024) = 0xAB and immediately unmaps while fused readback is pending */
    memset(pM + 512, 0xAB, 512);
    h5_vkUnmapMemory(e.dev, mM);

    MockMem *mm = mock_find_mem(((H5DeviceMemory *)(uintptr_t)mM)->id);
    TCHECK(mm != NULL, "mem alive");
    TCHECK(mm->buf[0] == 0x55 && mm->buf[511] == 0x55, "P1-1: GPU write in [0..512) must be preserved");
    TCHECK(mm->buf[512] == 0xAB && mm->buf[1023] == 0xAB, "P1-1: disjoint CPU write in [512..1024) must NOT be dropped on unmap");

    h5_vkDestroyFence(e.dev, f, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    env_destroy(&e);
    printf("PASS icd_p1_1_unmap_with_fused_pending\n");
}

/* ---------- Test 5 (P1-4): merged timeline semaphore prev_value & synthetic fence destroy ---------- */
static void test_p1_4_timeline_merged_and_synth_destroy(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bM; VkDeviceMemory mM;
    mk_buf(&e, 256, 1, &bM, &mM);
    void *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, &pM) == VK_SUCCESS, "map");

    VkSemaphoreTypeCreateInfo stci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO, .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE, .initialValue = 0 };
    VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &stci };
    VkSemaphore tsem = VK_NULL_HANDLE;
    TCHECK(h5_vkCreateSemaphore(e.dev, &sci, NULL, &tsem) == VK_SUCCESS, "create tsem");

    VkCommandBuffer cb = mk_cb(&e);
    h5_vkCmdFillBuffer(cb, bM, 0, 256, 0x33333333u);
    h5_vkEndCommandBuffer(cb);

    /* One vkQueueSubmit with TWO VkSubmitInfo signaling same timeline semaphore to 1 then 2, with VK_NULL_HANDLE fence */
    uint64_t v1 = 1, v2 = 2;
    VkTimelineSemaphoreSubmitInfo t1 = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v1 };
    VkTimelineSemaphoreSubmitInfo t2 = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v2 };
    VkSubmitInfo sis[2] = {
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t1, .commandBufferCount = 1, .pCommandBuffers = &cb, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem },
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t2, .commandBufferCount = 0, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem },
    };
    TCHECK(h5_vkQueueSubmit(e.queue, 2, sis, VK_NULL_HANDLE) == VK_SUCCESS, "merged submit");

    /* Before completion: counter must still report 0 (NOT prematurely 1!) */
    uint64_t cur = 99;
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS, "get counter pending");
    TCHECK(cur == 0, "P1-4: merged timeline semaphore must not expose intermediate value 1 before GPU completes");

    /* Complete and wait -> counter reaches 2 AND synthetic fence is destroyed via H5VK_OP_DESTROY_FENCE */
    int df_before = g_mock.destroy_fence_calls;
    mock_complete_all();
    VkSemaphoreWaitInfo swi = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO, .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &v2 };
    TCHECK(h5_vkWaitSemaphores(e.dev, &swi, UINT64_MAX) == VK_SUCCESS, "wait sem");
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS && cur == 2, "counter == 2");
    TCHECK(g_mock.destroy_fence_calls == df_before + 1, "P1-4: synthetic timeline fence must be destroyed via DESTROY_FENCE");

    h5_vkDestroySemaphore(e.dev, tsem, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb);
    h5_vkUnmapMemory(e.dev, mM);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    env_destroy(&e);
    printf("PASS icd_p1_4_timeline_merged_and_synth_destroy\n");
}

/* ---------- Test 6 (P1-5, P1-6, Minor-4): partial invalidate/flush/map, disjoint stale, no duplicate upload ---------- */
static void test_p1_5_and_p1_6_partial_ranges(void) {
    TestEnv e = env_init();

    /* A. P1-6 #2: partial vkInvalidateMappedMemoryRanges must NOT clear has_gpu_dirty for un-invalidated subrange */
    VkBuffer bM, bDev; VkDeviceMemory mM, mDev;
    mk_buf(&e, 1024, 1, &bM, &mM);
    mk_buf(&e, 1024, 0, &bDev, &mDev);
    /* GPU writes [0..1024) while M is UNMAPPED -> sets has_gpu_dirty = [0..1024) */
    VkCommandBuffer cb1 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb1, bM, 0, 1024, 0x99999999u);
    h5_vkEndCommandBuffer(cb1);
    VkFence f1 = mk_fence(&e);
    VkSubmitInfo si1 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb1 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit unmapped fill");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f1, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f1");
    H5DeviceMemory *hm = (H5DeviceMemory *)(uintptr_t)mM;
    TCHECK(hm->has_gpu_dirty == 1 && hm->gpu_dirty_lo == 0 && hm->gpu_dirty_hi == 1024, "dirty [0..1024)");

    /* Partial invalidate [0..256) only -> [256..1024) MUST remain gpu_dirty! */
    VkMappedMemoryRange inv = { .sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = mM, .offset = 0, .size = 256 };
    TCHECK(h5_vkInvalidateMappedMemoryRanges(e.dev, 1, &inv) == VK_SUCCESS, "partial invalidate");
    TCHECK(hm->has_gpu_dirty == 1 && hm->gpu_dirty_lo == 256 && hm->gpu_dirty_hi == 1024,
           "P1-6: partial invalidate must keep [256..1024) dirty");

    /* B. P1-6 #3: partial vkFlushMappedMemoryRanges must NOT make vkUnmapMemory skip unflushed writes */
    uint8_t *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM) == VK_SUCCESS, "map M");
    memset(pM, 0x11, 256);
    VkMappedMemoryRange fl = { .sType = VK_STRUCTURE_TYPE_MAPPED_MEMORY_RANGE, .memory = mM, .offset = 0, .size = 256 };
    TCHECK(h5_vkFlushMappedMemoryRanges(e.dev, 1, &fl) == VK_SUCCESS, "partial flush");
    memset(pM + 512, 0x22, 256); /* CPU writes outside flushed range */
    h5_vkUnmapMemory(e.dev, mM);
    MockMem *mm = mock_find_mem(hm->id);
    TCHECK(mm->buf[512] == 0x22 && mm->buf[767] == 0x22, "P1-6: unmap must upload CPU writes outside earlier partial flush");

    /* C. P1-6 #4a: partial vkMapMemory [0..512) must NOT upload unmapped [512..1024) from stale shadow */
    memset(mm->buf + 512, 0xEE, 256); /* fresh GPU bytes in unmapped [512..768) */
    memset(hm->shadow + 512, 0x00, 256); /* stale shadow in unmapped region */
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, 512, 0, (void **)&pM) == VK_SUCCESS, "partial map [0..512)");
    VkCommandBuffer cb2 = mk_cb(&e);
    VkBufferCopy cp_unmapped = { 512, 0, 256 };
    h5_vkCmdCopyBuffer(cb2, bM, bDev, 1, &cp_unmapped);
    h5_vkEndCommandBuffer(cb2);
    int du_before = g_mock.direct_upload_cmds;
    VkFence f2 = mk_fence(&e);
    VkSubmitInfo si2 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb2 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si2, f2) == VK_SUCCESS, "submit copy from unmapped subrange");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f2, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f2");
    TCHECK(g_mock.direct_upload_cmds == du_before, "P1-6: copy from unmapped subrange must not take DIRECT_UPLOAD");
    MockMem *dev_mm = mock_find_mem(((H5DeviceMemory *)(uintptr_t)mDev)->id);
    TCHECK(dev_mm->buf[0] == 0xEE && dev_mm->buf[255] == 0xEE, "P1-6: unmapped subrange must preserve GPU bytes 0xEE");
    h5_vkUnmapMemory(e.dev, mM);

    /* D. P1-6 #4b + Minor-4: disjoint stale ranges do not clobber middle gap, and stale+mapped read uploads ONCE */
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM) == VK_SUCCESS, "remap full");
    memset(mm->buf + 256, 0xCC, 256); /* gap [256..512) */
    memset(pM + 256, 0x00, 256);
    memset(dev_mm->buf, 0x44, 256);
    memset(dev_mm->buf + 512, 0x55, 256);
    VkCommandBuffer cb3 = mk_cb(&e);
    VkBufferCopy rbs[2] = { { 0, 0, 256 }, { 512, 512, 256 } };
    h5_vkCmdCopyBuffer(cb3, bDev, bM, 2, rbs); /* two disjoint H5_COPY_DIRECT_RB */
    h5_vkEndCommandBuffer(cb3);
    VkFence f3 = mk_fence(&e);
    VkSubmitInfo si3 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb3 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si3, f3) == VK_SUCCESS, "submit disjoint direct rb");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f3, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f3");
    TCHECK(hm->stale_len == 2 && hm->stale_ranges[0].lo == 0 && hm->stale_ranges[0].hi == 256 &&
           hm->stale_ranges[1].lo == 512 && hm->stale_ranges[1].hi == 768,
           "P1-6: disjoint stale ranges must stay separate without spanning middle gap [256..512)");
    /* Reading [0..256) from mapped+stale M via non-prefix copy (preceded by FillBuffer on bDev) should upload [0..256) and [512..768) once each (2 uploads, NOT 3) and keep gap [256..512) == 0xCC! */
    g_mock.upload_cnt = 0;
    VkCommandBuffer cb4 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb4, bDev, 768, 64, 0x12345678u);
    VkBufferCopy cp_read = { 0, 0, 256 };
    h5_vkCmdCopyBuffer(cb4, bM, bDev, 1, &cp_read);
    h5_vkEndCommandBuffer(cb4);
    VkFence f4 = mk_fence(&e);
    VkSubmitInfo si4 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb4 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si4, f4) == VK_SUCCESS, "submit stale+mapped read");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f4, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f4");
    TCHECK(g_mock.upload_cnt == 2, "Minor-4: stale+mapped read must coalesce without duplicate upload of [0..256)");
    TCHECK(mm->buf[256] == 0xCC && mm->buf[511] == 0xCC, "P1-6: middle gap [256..512) must not be clobbered");

    /* E. P1-5: DIRECT_UPLOAD on [0..256) + unmapped/fallback write on [512..768) still marks [0..256) stale! */
    h5_vkUnmapMemory(e.dev, mM);
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, 256, 0, (void **)&pM) == VK_SUCCESS, "map [0..256) only");
    memset(pM, 0x7A, 256);
    VkCommandBuffer cb5 = mk_cb(&e);
    VkBufferCopy cp_up = { 0, 0, 256 };
    h5_vkCmdCopyBuffer(cb5, bM, bDev, 1, &cp_up); /* prefix DIRECT_UPLOAD of mapped [0..256) */
    h5_vkCmdFillBuffer(cb5, bM, 512, 256, 0x88888888u); /* unmapped [512..768) -> fallback_rbs! */
    h5_vkEndCommandBuffer(cb5);
    VkFence f5 = mk_fence(&e);
    VkSubmitInfo si5 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb5 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si5, f5) == VK_SUCCESS, "submit mixed DIRECT_UPLOAD + fallback_rbs");
    TCHECK(hm->has_gpu_dirty == 1 && hm->stale_len == 1 && hm->stale_ranges[0].lo == 0 && hm->stale_ranges[0].hi == 256,
           "P1-5: DIRECT_UPLOAD range [0..256) must be marked stale even when [512..768) goes to fallback_rbs");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f5, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f5");

    h5_vkUnmapMemory(e.dev, mM);
    h5_vkDestroyFence(e.dev, f1, NULL); h5_vkDestroyFence(e.dev, f2, NULL);
    h5_vkDestroyFence(e.dev, f3, NULL); h5_vkDestroyFence(e.dev, f4, NULL); h5_vkDestroyFence(e.dev, f5, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb1); h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb2);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb3); h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb4); h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb5);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    h5_vkDestroyBuffer(e.dev, bDev, NULL); h5_vkFreeMemory(e.dev, mDev, NULL);
    env_destroy(&e);
    printf("PASS icd_p1_5_and_p1_6_partial_ranges\n");
}

/* ---------- Test 7: unfenced submit falls back to fallback_rbs and flushes on later fence ---------- */
static void test_unfenced_submit_fallback(void) {
    TestEnv e = env_init();
    VkBuffer bM; VkDeviceMemory mM;
    mk_buf(&e, 256, 1, &bM, &mM);
    uint32_t *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM) == VK_SUCCESS, "map");
    pM[0] = 0u;

    VkCommandBuffer cb1 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb1, bM, 0, 256, 0xFACE1234u);
    h5_vkEndCommandBuffer(cb1);
    VkSubmitInfo si1 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb1 };
    int rb_before = g_mock.fused_rb_cmds;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, VK_NULL_HANDLE) == VK_SUCCESS, "unfenced submit");
    TCHECK(g_mock.fused_rb_cmds == rb_before, "unfenced submit must fall back instead of emitting fused READBACK");

    /* Later fenced empty submit flushes Submit 1's fallback_rbs into shadow */
    VkFence f2 = mk_fence(&e);
    TCHECK(h5_vkQueueSubmit(e.queue, 0, NULL, f2) == VK_SUCCESS, "fenced empty submit");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f2, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f2");
    TCHECK(pM[0] == 0xFACE1234u, "unfenced fallback readback must flush on later fence wait");

    h5_vkDestroyFence(e.dev, f2, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb1);
    h5_vkUnmapMemory(e.dev, mM);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    env_destroy(&e);
    printf("PASS icd_unfenced_submit_fallback\n");
}

/* ---------- Test 8 (B73 P0-1): pipelined multi-submit timeline semaphore queue, synth_fence lifetime, error & FREE_MEMORY(sync=1) ---------- */
static void test_p0_1_pipelined_timeline_semaphore(void) {
    /* Part A: PoC 1 + PoC 2 (two pipelined submits signaling same timeline semaphore to 1 then 2; Submit 2 completes first). */
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bM1, bM2, bDev2;
    VkDeviceMemory mM1, mM2, mDev2;
    mk_buf(&e, 1024, 1, &bM1, &mM1);
    mk_buf(&e, 1024, 1, &bM2, &mM2);
    mk_buf(&e, 1024, 0, &bDev2, &mDev2);

    uint32_t *pM1 = NULL, *pM2 = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM1, 0, VK_WHOLE_SIZE, 0, (void **)&pM1) == VK_SUCCESS, "map M1");
    TCHECK(h5_vkMapMemory(e.dev, mM2, 0, VK_WHOLE_SIZE, 0, (void **)&pM2) == VK_SUCCESS, "map M2");
    for (int i = 0; i < 256; i++) { pM1[i] = 0xDEADBEEFu; pM2[i] = 0x12345678u; }

    VkSemaphoreTypeCreateInfo stci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO, .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE, .initialValue = 0 };
    VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &stci };
    VkSemaphore tsem = VK_NULL_HANDLE;
    TCHECK(h5_vkCreateSemaphore(e.dev, &sci, NULL, &tsem) == VK_SUCCESS, "create tsem");

    /* Submit 1 (seq=1, VK_NULL_HANDLE fence, signal tsem=1): slow fused readback writing 0xCAFEBABE to M1 */
    VkCommandBuffer cb1 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb1, bM1, 0, 512, 0xCAFEBABEu);
    h5_vkEndCommandBuffer(cb1);
    uint64_t v1 = 1, v2 = 2;
    VkTimelineSemaphoreSubmitInfo t1 = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v1 };
    VkSubmitInfo si1 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t1, .commandBufferCount = 1, .pCommandBuffers = &cb1, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, VK_NULL_HANDLE) == VK_SUCCESS, "submit 1");
    TCHECK(g_mock.rb_cnt == 1 && g_mock.rbs[0].done == 0, "Submit 1 fused rb must be pending");
    uint32_t sf1_id = g_mock.rbs[0].fence_id;
    TCHECK(sf1_id != 0, "Submit 1 must allocate synth_fence");

    /* Submit 2 (seq=2, VK_NULL_HANDLE fence, signal tsem=2): fast 0-submit DIRECT_UPLOAD completing immediately */
    VkCommandBuffer cb2 = mk_cb(&e);
    VkBufferCopy cp2 = { 0, 0, 256 };
    h5_vkCmdCopyBuffer(cb2, bM2, bDev2, 1, &cp2);
    h5_vkEndCommandBuffer(cb2);
    VkTimelineSemaphoreSubmitInfo t2 = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v2 };
    VkSubmitInfo si2 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t2, .commandBufferCount = 1, .pCommandBuffers = &cb2, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si2, VK_NULL_HANDLE) == VK_SUCCESS, "submit 2");
    TCHECK(g_mock.direct_upload_cmds >= 1, "Submit 2 uses DIRECT_UPLOAD");

    /* PoC 1 & 2 invariant checks BEFORE Submit 1 finishes: */
    TCHECK(g_mock.destroy_fence_calls == 0, "P0-1: Submit 2 must NOT destroy Submit 1 synth_fence while Submit 1 is still pending");
    uint32_t sf1_args[2] = { ((H5Device *)e.dev)->id, sf1_id };
    uint32_t sf1_res[8] = { 0 };
    TCHECK(h5vk_ring_call(H5VK_OP_GET_FENCE_STATUS, sf1_args, 2, sf1_res) && (VkResult)(int32_t)sf1_res[0] == VK_NOT_READY,
           "P0-1 PoC2: sf1 must remain alive & NOT_READY on Worker (never prematurely deleted -> false VK_SUCCESS)");

    uint64_t cur = 99;
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS, "get counter while Submit 1 pending");
    TCHECK(cur == 0, "P0-1: counter must remain 0 while Submit 1 is pending (even though Submit 2 already completed)");
    TCHECK(pM1[0] == 0xDEADBEEFu && g_mock.rbs[0].done == 0, "Submit 1 rb still pending");
    H5Device *hdev = (H5Device *)e.dev;
    H5DeviceMemory *hm1 = (H5DeviceMemory *)(uintptr_t)mM1;
    TCHECK(hm1->inflight_fused_count == 1 && hdev->inflight_fused_len == 1, "M1 must remain tracked in inflight_fused");

    /* Wait for tsem >= 1 first: must complete sf1 (and destroy sf1), while leaving sf2 pending if not yet done */
    VkSemaphoreWaitInfo swi1 = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO, .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &v1 };
    TCHECK(h5_vkWaitSemaphores(e.dev, &swi1, UINT64_MAX) == VK_SUCCESS, "wait tsem>=1");
    TCHECK(g_mock.rbs[0].done == 1 && pM1[0] == 0xCAFEBABEu, "P0-1: Submit 1 fused readback must have written 0xCAFEBABE before wait(1) returned");
    TCHECK(hm1->inflight_fused_count == 0 && hdev->inflight_fused_len == 0, "P0-1: inflight_fused must be fully settled with zero leak");
    TCHECK(g_mock.destroy_fence_calls == 1, "P0-1: wait(1) must destroy sf1 only, keeping sf2 until waited/queried");

    /* Wait for tsem >= 2: settles sf2 and destroys sf2 */
    VkSemaphoreWaitInfo swi2 = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO, .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &v2 };
    TCHECK(h5_vkWaitSemaphores(e.dev, &swi2, UINT64_MAX) == VK_SUCCESS, "wait tsem>=2");
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS && cur == 2, "P0-1: counter must reach 2");
    TCHECK(g_mock.destroy_fence_calls == 2, "P0-1: both synth fences must be destroyed after completion");

    h5_vkDestroySemaphore(e.dev, tsem, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb1);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb2);
    h5_vkUnmapMemory(e.dev, mM1); h5_vkUnmapMemory(e.dev, mM2);
    h5_vkDestroyBuffer(e.dev, bM1, NULL); h5_vkFreeMemory(e.dev, mM1, NULL);
    h5_vkDestroyBuffer(e.dev, bM2, NULL); h5_vkFreeMemory(e.dev, mM2, NULL);
    h5_vkDestroyBuffer(e.dev, bDev2, NULL); h5_vkFreeMemory(e.dev, mDev2, NULL);
    env_destroy(&e);

    /* Part B: Freeing M1 while Submit 1 is still pending (after Submit 2 finished and counter was queried) MUST use FREE_MEMORY(sync=1),
       AND Submit 1 mapAsync error must NOT be swallowed by Submit 2 succeeding! */
    e = env_init();
    g_mock.hold_fused_readbacks = 1;
    mk_buf(&e, 1024, 1, &bM1, &mM1);
    mk_buf(&e, 1024, 1, &bM2, &mM2);
    mk_buf(&e, 1024, 0, &bDev2, &mDev2);
    TCHECK(h5_vkMapMemory(e.dev, mM1, 0, VK_WHOLE_SIZE, 0, (void **)&pM1) == VK_SUCCESS, "map M1 B");
    TCHECK(h5_vkMapMemory(e.dev, mM2, 0, VK_WHOLE_SIZE, 0, (void **)&pM2) == VK_SUCCESS, "map M2 B");
    TCHECK(h5_vkCreateSemaphore(e.dev, &sci, NULL, &tsem) == VK_SUCCESS, "create tsem B");

    cb1 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb1, bM1, 0, 512, 0xCAFEBABEu);
    h5_vkEndCommandBuffer(cb1);
    si1.pCommandBuffers = &cb1;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, VK_NULL_HANDLE) == VK_SUCCESS, "submit 1 B");
    sf1_id = g_mock.rbs[0].fence_id;

    cb2 = mk_cb(&e);
    h5_vkCmdCopyBuffer(cb2, bM2, bDev2, 1, &cp2);
    h5_vkEndCommandBuffer(cb2);
    si2.pCommandBuffers = &cb2;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si2, VK_NULL_HANDLE) == VK_SUCCESS, "submit 2 B");

    /* Query counter (still 0), then free M1 while rb1 is still in flight -> must use sync=1 (no UAF!) */
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS && cur == 0, "counter 0 B");
    int sync_before = g_mock.free_sync_calls;
    int async_before = g_mock.free_async_calls;
    h5_vkDestroyBuffer(e.dev, bM1, NULL);
    h5_vkFreeMemory(e.dev, mM1, NULL);
    TCHECK(g_mock.free_sync_calls == sync_before + 1 && g_mock.free_async_calls == async_before,
           "P0-1 PoC2: freeing M1 while pipelined Submit 1 is in flight must send FREE_MEMORY(sync=1)");

    /* Now fail Submit 1 with VK_ERROR_DEVICE_LOST while Submit 2 succeeded -> must propagate error, never swallow! */
    g_mock.force_fence_error = VK_ERROR_DEVICE_LOST;
    mock_complete_fence(sf1_id);
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_ERROR_DEVICE_LOST,
           "P0-1: Submit 1 error must propagate via GetSemaphoreCounterValue, not be swallowed by Submit 2");
    TCHECK(h5_vkWaitSemaphores(e.dev, &swi2, UINT64_MAX) == VK_ERROR_DEVICE_LOST,
           "P0-1: Submit 1 error must propagate via WaitSemaphores(tsem>=2), not be swallowed by Submit 2");

    h5_vkDestroySemaphore(e.dev, tsem, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb1);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb2);
    h5_vkUnmapMemory(e.dev, mM2);
    h5_vkDestroyBuffer(e.dev, bM2, NULL); h5_vkFreeMemory(e.dev, mM2, NULL);
    h5_vkDestroyBuffer(e.dev, bDev2, NULL); h5_vkFreeMemory(e.dev, mDev2, NULL);
    env_destroy(&e);
    printf("PASS icd_p0_1_pipelined_timeline_semaphore\n");
}

/* ---------- Test 9 (B73 P1-1): ICD device-level in-flight fused readback bytes/count cap falls back cleanly ---------- */
static void test_p1_1_icd_inflight_rb_cap_fallback(void) {
    /* Part A: Bytes cap (128 MiB): two 33 MiB fused readbacks (allocEst = 64 MiB each = 128 MiB),
       3rd 16 B mapped write must automatically fall back to fallback_rbs instead of exceeding Worker's 128 MiB limit. */
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;
    const uint64_t sz33 = 33ull << 20;
    VkBuffer b1, b2, b3, b4;
    VkDeviceMemory m1, m2, m3, m4;
    mk_buf(&e, sz33, 1, &b1, &m1);
    mk_buf(&e, sz33, 1, &b2, &m2);
    mk_buf(&e, 256, 1, &b3, &m3);
    mk_buf(&e, 256, 1, &b4, &m4);
    uint32_t *p1 = NULL, *p2 = NULL, *p3 = NULL, *p4 = NULL;
    TCHECK(h5_vkMapMemory(e.dev, m1, 0, VK_WHOLE_SIZE, 0, (void **)&p1) == VK_SUCCESS, "map m1");
    TCHECK(h5_vkMapMemory(e.dev, m2, 0, VK_WHOLE_SIZE, 0, (void **)&p2) == VK_SUCCESS, "map m2");
    TCHECK(h5_vkMapMemory(e.dev, m3, 0, VK_WHOLE_SIZE, 0, (void **)&p3) == VK_SUCCESS, "map m3");
    TCHECK(h5_vkMapMemory(e.dev, m4, 0, VK_WHOLE_SIZE, 0, (void **)&p4) == VK_SUCCESS, "map m4");
    p3[0] = 0u;
    p4[0] = 0u;

    VkCommandBuffer cb1 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb1, b1, 0, sz33, 0x11111111u);
    h5_vkEndCommandBuffer(cb1);
    VkCommandBuffer cb2 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb2, b2, 0, sz33, 0x22222222u);
    h5_vkEndCommandBuffer(cb2);
    VkCommandBuffer cb3 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb3, b3, 0, 16, 0x33333333u);
    h5_vkEndCommandBuffer(cb3);

    VkFence f1 = mk_fence(&e), f2 = mk_fence(&e), f3 = mk_fence(&e), f4 = mk_fence(&e);
    VkSubmitInfo si1 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb1 };
    VkSubmitInfo si2 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb2 };
    VkSubmitInfo si3 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb3 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit 33MiB #1");
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si2, f2) == VK_SUCCESS, "submit 33MiB #2");
    H5Device *hdev = (H5Device *)e.dev;
    TCHECK(g_mock.fused_rb_cmds == 2, "first two 33 MiB submits should fuse");
    TCHECK(hdev->inflight_rb_count == 2 && hdev->inflight_rb_bytes == (128ull << 20),
           "P1-1: ICD must track 2 in-flight fused readbacks totaling 128 MiB allocEst");

    /* 3rd submit (16 B) would exceed 128 MiB -> must fall back (0 new fused READBACK) and still flush exact data on wait */
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si3, f3) == VK_SUCCESS, "P1-1: 3rd tiny submit must succeed via fallback");
    TCHECK(g_mock.fused_rb_cmds == 2, "P1-1: 3rd submit must fall back instead of emitting fused READBACK over 128 MiB cap");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f3, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f3");
    TCHECK(p3[0] == 0x33333333u, "P1-1: fallback submit must flush exact GPU output into shadow");

    /* Wait on f1 + f2 -> releases device budget so 4th submit resumes fused fast path */
    VkFence f12[2] = { f1, f2 };
    TCHECK(h5_vkWaitForFences(e.dev, 2, f12, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f1,f2");
    TCHECK(hdev->inflight_rb_count == 0 && hdev->inflight_rb_bytes == 0, "P1-1: budget must return to 0 after f1+f2 complete");

    VkCommandBuffer cb4 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb4, b4, 0, 16, 0x44444444u);
    h5_vkEndCommandBuffer(cb4);
    VkSubmitInfo si4 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb4 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si4, f4) == VK_SUCCESS, "submit #4 after drain");
    TCHECK(g_mock.fused_rb_cmds == 3, "P1-1: fused path must resume once in-flight budget frees up");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f4, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f4");
    TCHECK(p4[0] == 0x44444444u, "submit #4 fused result");

    h5_vkDestroyFence(e.dev, f1, NULL); h5_vkDestroyFence(e.dev, f2, NULL);
    h5_vkDestroyFence(e.dev, f3, NULL); h5_vkDestroyFence(e.dev, f4, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb1); h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb2);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb3); h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb4);
    h5_vkUnmapMemory(e.dev, m1); h5_vkUnmapMemory(e.dev, m2);
    h5_vkUnmapMemory(e.dev, m3); h5_vkUnmapMemory(e.dev, m4);
    h5_vkDestroyBuffer(e.dev, b1, NULL); h5_vkFreeMemory(e.dev, m1, NULL);
    h5_vkDestroyBuffer(e.dev, b2, NULL); h5_vkFreeMemory(e.dev, m2, NULL);
    h5_vkDestroyBuffer(e.dev, b3, NULL); h5_vkFreeMemory(e.dev, m3, NULL);
    h5_vkDestroyBuffer(e.dev, b4, NULL); h5_vkFreeMemory(e.dev, m4, NULL);
    env_destroy(&e);

    /* Part B: Count cap (64 blocks): 64 tiny fused readbacks held pending -> 65th falls back cleanly without OOM */
    e = env_init();
    g_mock.hold_fused_readbacks = 1;
    VkBuffer bC, bExtra; VkDeviceMemory mC, mExtra;
    mk_buf(&e, 4096, 1, &bC, &mC);
    mk_buf(&e, 256, 1, &bExtra, &mExtra);
    uint32_t *pC = NULL, *pExtra = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mC, 0, VK_WHOLE_SIZE, 0, (void **)&pC) == VK_SUCCESS, "map mC");
    TCHECK(h5_vkMapMemory(e.dev, mExtra, 0, VK_WHOLE_SIZE, 0, (void **)&pExtra) == VK_SUCCESS, "map mExtra");
    pExtra[0] = 0u;

    VkFence fences64[H5VK_MAX_INFLIGHT_READBACK_COUNT];
    VkCommandBuffer cbTiny = mk_cb(&e);
    h5_vkCmdFillBuffer(cbTiny, bC, 0, 16, 0xAAAA0001u);
    h5_vkEndCommandBuffer(cbTiny);
    VkSubmitInfo siTiny = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cbTiny };
    for (uint32_t i = 0; i < H5VK_MAX_INFLIGHT_READBACK_COUNT; i++) {
        fences64[i] = mk_fence(&e);
        TCHECK(h5_vkQueueSubmit(e.queue, 1, &siTiny, fences64[i]) == VK_SUCCESS, "submit within 64-block cap");
    }
    TCHECK(g_mock.fused_rb_cmds == (int)H5VK_MAX_INFLIGHT_READBACK_COUNT, "all 64 submits should fuse");

    VkCommandBuffer cb65 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb65, bExtra, 0, 16, 0xBBBB0065u);
    h5_vkEndCommandBuffer(cb65);
    VkFence f65 = mk_fence(&e);
    VkSubmitInfo si65 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb65 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si65, f65) == VK_SUCCESS, "P1-1: 65th submit must succeed via fallback");
    TCHECK(g_mock.fused_rb_cmds == (int)H5VK_MAX_INFLIGHT_READBACK_COUNT, "P1-1: 65th submit must not emit fused READBACK");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f65, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f65");
    TCHECK(pExtra[0] == 0xBBBB0065u, "P1-1: 65th fallback submit must flush shadow");

    TCHECK(h5_vkWaitForFences(e.dev, H5VK_MAX_INFLIGHT_READBACK_COUNT, fences64, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait 64");
    TCHECK(((H5Device *)e.dev)->inflight_rb_count == 0, "inflight_rb_count back to 0");
    for (uint32_t i = 0; i < H5VK_MAX_INFLIGHT_READBACK_COUNT; i++) h5_vkDestroyFence(e.dev, fences64[i], NULL);
    h5_vkDestroyFence(e.dev, f65, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cbTiny);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb65);
    h5_vkUnmapMemory(e.dev, mC); h5_vkUnmapMemory(e.dev, mExtra);
    h5_vkDestroyBuffer(e.dev, bC, NULL); h5_vkFreeMemory(e.dev, mC, NULL);
    h5_vkDestroyBuffer(e.dev, bExtra, NULL); h5_vkFreeMemory(e.dev, mExtra, NULL);
    env_destroy(&e);
    printf("PASS icd_p1_1_inflight_rb_cap_fallback\n");
}

/* ---------- Test 10 (B73 P1-2): vkWaitForFences(waitAll=VK_FALSE) with pending_count > 224 marks idx >= 224 & flushes ---------- */
static void test_p1_2_wait_fences_over_224_waitall_false(void) {
    TestEnv e = env_init();
    g_mock.hold_all_fences = 1;

    VkBuffer bOut; VkDeviceMemory mOut;
    mk_buf(&e, 256, 1, &bOut, &mOut);
    uint32_t *pOut = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mOut, 0, VK_WHOLE_SIZE, 0, (void **)&pOut) == VK_SUCCESS, "map mOut");
    pOut[0] = 0u;

    const uint32_t N = 225u;
    VkFence fences[225];
    for (uint32_t i = 0; i < N - 1u; i++) {
        fences[i] = mk_fence(&e);
        TCHECK(h5_vkQueueSubmit(e.queue, 0, NULL, fences[i]) == VK_SUCCESS, "submit empty held fence");
    }
    /* Fence 224 has a real GPU write (forces fallback or fused -> use unmapped-until-wait? Keep mapped & flush via complete_submits). */
    VkCommandBuffer cb224 = mk_cb(&e);
    h5_vkCmdFillBuffer(cb224, bOut, 0, 16, 0x22402240u);
    h5_vkEndCommandBuffer(cb224);
    fences[224] = mk_fence(&e);
    /* Force fallback_rbs by temporarily saturating or simply unmapping? Wait: unmapped write goes to fallback_rbs,
       and if we map after submit (Wait: map drains!). Instead fill bOut via un-fused by using dev->inflight_rb_count?
       Even simpler: fused readback on fence 224 puts mOut in inflight_fused; completing fence 224 must clear inflight_fused_count! */
    VkSubmitInfo si224 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb224 };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si224, fences[224]) == VK_SUCCESS, "submit fence 224");
    H5DeviceMemory *hmOut = (H5DeviceMemory *)(uintptr_t)mOut;
    TCHECK(hmOut->inflight_fused_count == 1, "fence 224 tracked in inflight_fused");

    /* Complete ONLY fence index 224 (beyond the 224-bit reply mask!) */
    mock_complete_fence(((H5Fence *)(uintptr_t)fences[224])->id);
    TCHECK(h5_vkWaitForFences(e.dev, N, fences, VK_FALSE, UINT64_MAX) == VK_SUCCESS, "waitAll=VK_FALSE for 225 fences");
    TCHECK(((H5Fence *)(uintptr_t)fences[224])->signaled == 1, "P1-2: fence[224]->signaled must be set to 1");
    TCHECK(hmOut->inflight_fused_count == 0, "P1-2: complete_submits must run for fence[224]");
    TCHECK(pOut[0] == 0x22402240u, "P1-2: fence[224] readback data visible");
    TCHECK(((H5Fence *)(uintptr_t)fences[0])->signaled == 0 && h5_vkGetFenceStatus(e.dev, fences[0]) == VK_NOT_READY,
           "P1-2: fence[0] must remain NOT_READY");

    /* Clean up remaining 224 held fences */
    TCHECK(h5_vkWaitForFences(e.dev, N, fences, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait all 225");
    for (uint32_t i = 0; i < N; i++) h5_vkDestroyFence(e.dev, fences[i], NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb224);
    h5_vkUnmapMemory(e.dev, mOut);
    h5_vkDestroyBuffer(e.dev, bOut, NULL); h5_vkFreeMemory(e.dev, mOut, NULL);
    env_destroy(&e);
    printf("PASS icd_p1_2_wait_fences_over_224_waitall_false\n");
}

/* ---------- Test 11 (B73 Minor): h5_vkUnmapMemory must not upload stale shadow if QueueWaitIdle fails ---------- */
static void test_minor_unmap_wait_idle_failure(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;
    VkBuffer bM; VkDeviceMemory mM;
    mk_buf(&e, 256, 1, &bM, &mM);
    uint32_t *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM) == VK_SUCCESS, "map");
    pM[0] = 0xDEADBEEFu;

    VkCommandBuffer cb = mk_cb(&e);
    h5_vkCmdFillBuffer(cb, bM, 0, 128, 0xCAFEBABEu);
    h5_vkEndCommandBuffer(cb);
    VkFence f = mk_fence(&e);
    VkSubmitInfo si = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si, f) == VK_SUCCESS, "submit");

    g_mock.upload_cnt = 0;
    g_mock.fail_wait_idle = 1;
    h5_vkUnmapMemory(e.dev, mM);
    TCHECK(g_mock.upload_cnt == 0, "Minor: unmap must not upload stale shadow when QueueWaitIdle fails");

    g_mock.fail_wait_idle = 0;
    h5_vkDestroyFence(e.dev, f, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    env_destroy(&e);
    printf("PASS icd_minor_unmap_wait_idle_failure\n");
}

/* ---------- Test 12 (B87 P1-1 + Minor-tsi): user_fence + timeline co-submit survives vkResetFences/vkDestroyFence reuse ---------- */
static void test_b87_p1_1_user_fence_reset_with_timeline(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bM; VkDeviceMemory mM;
    mk_buf(&e, 1024, 1, &bM, &mM);
    uint32_t *pM = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM) == VK_SUCCESS, "map M");
    pM[0] = 0xDEADBEEFu;

    VkSemaphoreTypeCreateInfo stci = {
        .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO,
        .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE,
        .initialValue = 0,
    };
    VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &stci };
    VkSemaphore tsem = VK_NULL_HANDLE;
    TCHECK(h5_vkCreateSemaphore(e.dev, &sci, NULL, &tsem) == VK_SUCCESS, "create tsem");

    VkCommandBuffer cb = mk_cb(&e);
    h5_vkCmdFillBuffer(cb, bM, 0, 256, 0xCAFEBABEu);
    h5_vkEndCommandBuffer(cb);

    VkFence f1 = mk_fence(&e);
    uint32_t orig_id = ((H5Fence *)(uintptr_t)f1)->id;

    /* PoC-A1: Submit 1 signals tsem=1 AND f1; wait f1, reset f1 BEFORE querying tsem -> tsem must still reach 1! */
    uint64_t v1 = 1;
    VkTimelineSemaphoreSubmitInfo t1 = {
        .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v1,
    };
    VkSubmitInfo si1 = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t1,
        .commandBufferCount = 1, .pCommandBuffers = &cb,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem,
    };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit 1 (f1 + tsem=1)");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f1, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f1 #1");
    TCHECK(pM[0] == 0xCAFEBABEu, "Submit 1 readback visible");
    TCHECK(h5_vkResetFences(e.dev, 1, &f1) == VK_SUCCESS, "reset f1 #1");

    int df_before = g_mock.destroy_fence_calls;
    uint64_t cur = 99;
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS, "get counter after reset #1");
    TCHECK(cur == 1, "P1-1 PoC-A1: tsem must report 1 after vkWaitForFences+vkResetFences(f1), not stuck at 0");
    TCHECK(((H5Fence *)(uintptr_t)f1)->id != orig_id, "P1-1: resetting fence still referenced by tsem must rotate fence id");
    TCHECK(g_mock.destroy_fence_calls == df_before + 1, "P1-1: detached old fence id must be destroyed once tsem consumes it");

    /* PoC-A2: Submit 2 signals tsem=2 AND f1; wait+reset f1, then reuse f1 on unrelated held Submit 2b ->
       vkWaitSemaphores(tsem>=2, timeout=0) must return VK_SUCCESS and counter must be 2! */
    uint64_t v2 = 2;
    t1.pSignalSemaphoreValues = &v2;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit 2 (f1 + tsem=2)");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f1, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f1 #2");
    TCHECK(h5_vkResetFences(e.dev, 1, &f1) == VK_SUCCESS, "reset f1 #2");

    g_mock.hold_all_fences = 1;
    TCHECK(h5_vkQueueSubmit(e.queue, 0, NULL, f1) == VK_SUCCESS, "unrelated held submit reusing f1");
    VkSemaphoreWaitInfo swi2 = {
        .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO,
        .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &v2,
    };
    TCHECK(h5_vkWaitSemaphores(e.dev, &swi2, 0ull) == VK_SUCCESS,
           "P1-1 PoC-A2: vkWaitSemaphores(tsem>=2, timeout=0) must not timeout waiting on unrelated reused f1");
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS && cur == 2,
           "P1-1 PoC-A2: tsem must report 2 while reused f1 is pending on unrelated submit");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f1, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "finish unrelated submit");
    TCHECK(h5_vkResetFences(e.dev, 1, &f1) == VK_SUCCESS, "reset f1 after unrelated submit");

    /* PoC-A3: Submit 3 signals tsem=3 AND f1; wait+reset f1, then fail unrelated Submit 3b on f1 ->
       f1 reports DEVICE_LOST, but already-completed tsem=3 must NOT be poisoned! */
    g_mock.hold_all_fences = 0;
    uint64_t v3 = 3;
    t1.pSignalSemaphoreValues = &v3;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit 3 (f1 + tsem=3)");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f1, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f1 #3");
    TCHECK(h5_vkResetFences(e.dev, 1, &f1) == VK_SUCCESS, "reset f1 #3");

    g_mock.hold_all_fences = 1;
    TCHECK(h5_vkQueueSubmit(e.queue, 0, NULL, f1) == VK_SUCCESS, "unrelated failing submit reusing f1");
    g_mock.force_fence_error = VK_ERROR_DEVICE_LOST;
    mock_complete_fence(((H5Fence *)(uintptr_t)f1)->id);
    g_mock.force_fence_error = 0;
    TCHECK(h5_vkGetFenceStatus(e.dev, f1) == VK_ERROR_DEVICE_LOST, "reused f1 itself sees unrelated submit error");
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS && cur == 3,
           "P1-1 PoC-A3: completed tsem=3 must NOT be poisoned by unrelated failed submit reusing f1");
    g_mock.hold_all_fences = 0;

    /* Fast-path check: when tsem is consumed BEFORE vkResetFences, f1 keeps its id without extra DESTROY_FENCE. */
    TCHECK(h5_vkResetFences(e.dev, 1, &f1) == VK_SUCCESS, "reset f1 before fast-path check");
    uint64_t v4 = 4;
    t1.pSignalSemaphoreValues = &v4;
    uint32_t fast_id = ((H5Fence *)(uintptr_t)f1)->id;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f1) == VK_SUCCESS, "submit 4 (fast path)");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f1, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f1 #4");
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS && cur == 4, "consume tsem=4 first");
    df_before = g_mock.destroy_fence_calls;
    TCHECK(h5_vkResetFences(e.dev, 1, &f1) == VK_SUCCESS, "reset f1 #4");
    TCHECK(((H5Fence *)(uintptr_t)f1)->id == fast_id && g_mock.destroy_fence_calls == df_before,
           "P1-1 fast path: resetting fence after tsem already consumed it reuses id without DESTROY_FENCE");

    /* Part B: vkDestroyFence before querying tsem keeps worker fence alive until tsem consumes it. */
    VkFence f2 = mk_fence(&e);
    uint64_t v5 = 5;
    t1.pSignalSemaphoreValues = &v5;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si1, f2) == VK_SUCCESS, "submit 5 (f2 + tsem=5)");
    TCHECK(h5_vkWaitForFences(e.dev, 1, &f2, VK_TRUE, UINT64_MAX) == VK_SUCCESS, "wait f2");
    df_before = g_mock.destroy_fence_calls;
    h5_vkDestroyFence(e.dev, f2, NULL);
    TCHECK(g_mock.destroy_fence_calls == df_before, "P1-1: destroying f2 while tsem still pending must defer DESTROY_FENCE");
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS && cur == 5, "tsem reaches 5 after f2 destroyed");
    TCHECK(g_mock.destroy_fence_calls == df_before + 1, "P1-1: deferred DESTROY_FENCE runs once tsem consumes entry");

    /* Part C (Minor-tsi): invalid submit with timeline semaphore but missing VkTimelineSemaphoreSubmitInfo
       must not allocate/destroy a synthetic fence or emit an untracked fused readback. */
    VkSubmitInfo si_no_tsi = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = NULL,
        .commandBufferCount = 1, .pCommandBuffers = &cb,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem,
    };
    df_before = g_mock.destroy_fence_calls;
    int rb_before = g_mock.fused_rb_cmds;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si_no_tsi, VK_NULL_HANDLE) == VK_SUCCESS, "invalid timeline submit without tsi");
    TCHECK(g_mock.destroy_fence_calls == df_before, "Minor-tsi: missing tsi must not allocate & destroy synth_fence");
    TCHECK(g_mock.fused_rb_cmds == rb_before, "Minor-tsi: missing tsi without user_fence must not emit untracked fused readback");

    h5_vkDestroySemaphore(e.dev, tsem, NULL);
    h5_vkDestroyFence(e.dev, f1, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cb);
    h5_vkUnmapMemory(e.dev, mM);
    h5_vkDestroyBuffer(e.dev, bM, NULL); h5_vkFreeMemory(e.dev, mM, NULL);
    env_destroy(&e);
    printf("PASS icd_b87_p1_1_user_fence_reset_with_timeline\n");
}

/* ---------- Test 13 (B87 P1-2): sem->pending stays sorted ascending by target_value even on out-of-order signals ---------- */
static void test_b87_p1_2_timeline_pending_sorted_by_target(void) {
    TestEnv e = env_init();
    g_mock.hold_fused_readbacks = 1;

    VkBuffer bM1, bM2;
    VkDeviceMemory mM1, mM2;
    mk_buf(&e, 1024, 1, &bM1, &mM1);
    mk_buf(&e, 1024, 1, &bM2, &mM2);
    uint32_t *pM1 = NULL, *pM2 = NULL;
    TCHECK(h5_vkMapMemory(e.dev, mM1, 0, VK_WHOLE_SIZE, 0, (void **)&pM1) == VK_SUCCESS, "map M1");
    TCHECK(h5_vkMapMemory(e.dev, mM2, 0, VK_WHOLE_SIZE, 0, (void **)&pM2) == VK_SUCCESS, "map M2");
    pM1[0] = 0xDEADBEEFu;
    pM2[0] = 0x11111111u;

    VkSemaphoreTypeCreateInfo stci = {
        .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO,
        .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE,
        .initialValue = 0,
    };
    VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &stci };
    VkSemaphore tsem = VK_NULL_HANDLE;
    TCHECK(h5_vkCreateSemaphore(e.dev, &sci, NULL, &tsem) == VK_SUCCESS, "create tsem");

    /* Out-of-order target values (PoC-B): Submit A signals 2 first, Submit B signals 1 second. */
    VkCommandBuffer cbA = mk_cb(&e);
    h5_vkCmdFillBuffer(cbA, bM2, 0, 256, 0x22222222u);
    h5_vkEndCommandBuffer(cbA);
    VkCommandBuffer cbB = mk_cb(&e);
    h5_vkCmdFillBuffer(cbB, bM1, 0, 256, 0xCAFEBABEu);
    h5_vkEndCommandBuffer(cbB);

    uint64_t v2 = 2, v1 = 1;
    VkTimelineSemaphoreSubmitInfo tA = {
        .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v2,
    };
    VkTimelineSemaphoreSubmitInfo tB = {
        .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v1,
    };
    VkSubmitInfo siA = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &tA,
        .commandBufferCount = 1, .pCommandBuffers = &cbA,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem,
    };
    VkSubmitInfo siB = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &tB,
        .commandBufferCount = 1, .pCommandBuffers = &cbB,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem,
    };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &siA, VK_NULL_HANDLE) == VK_SUCCESS, "submit A (signal 2)");
    uint32_t sfA_id = g_mock.rbs[0].fence_id;
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &siB, VK_NULL_HANDLE) == VK_SUCCESS, "submit B (signal 1)");

    H5Semaphore *hsem = (H5Semaphore *)(uintptr_t)tsem;
    TCHECK(hsem->pending_len == 2 && hsem->pending[0].target_value == 1 && hsem->pending[1].target_value == 2,
           "P1-2: sem->pending must be sorted ascending by target_value ([1, 2])");

    /* Complete Submit A (target=2) while Submit B (target=1) is still pending: counter MUST remain 0! */
    mock_complete_fence(sfA_id);
    uint64_t cur = 99;
    TCHECK(h5_vkGetSemaphoreCounterValue(e.dev, tsem, &cur) == VK_SUCCESS, "get counter while target=1 pending");
    TCHECK(cur == 0, "P1-2: completing target=2 must not advance counter past still-pending target=1");

    /* Wait for tsem >= 2: must settle target=1 first and then target=2, leaving zero stranding/leaks. */
    int df_before = g_mock.destroy_fence_calls;
    VkSemaphoreWaitInfo swi = {
        .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO,
        .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &v2,
    };
    TCHECK(h5_vkWaitSemaphores(e.dev, &swi, UINT64_MAX) == VK_SUCCESS, "wait tsem>=2");
    TCHECK(hsem->completed_val == 2 && hsem->pending_len == 0, "P1-2: both entries must be popped with zero stranded pending");
    TCHECK(pM1[0] == 0xCAFEBABEu && pM2[0] == 0x22222222u, "P1-2: both target=1 and target=2 fused readbacks must land in shadow");
    H5Device *hdev = (H5Device *)e.dev;
    H5DeviceMemory *hm1 = (H5DeviceMemory *)(uintptr_t)mM1;
    H5DeviceMemory *hm2 = (H5DeviceMemory *)(uintptr_t)mM2;
    TCHECK(hm1->inflight_fused_count == 0 && hm2->inflight_fused_count == 0 && hdev->inflight_fused_len == 0,
           "P1-2: inflight_fused tracking must drain to 0");
    TCHECK(g_mock.destroy_fence_calls == df_before + 2, "P1-2: both synth_fences must be destroyed");

    /* Also verify multi-VkSubmitInfo merge keeps sorted order when updated target_value rises past another entry:
       enqueue target=5 first, then a single vkQueueSubmit with [signal 3, signal 6] -> pending must stay [5, 6]. */
    uint64_t v5 = 5, v3 = 3, v6 = 6;
    VkTimelineSemaphoreSubmitInfo t5 = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v5 };
    VkTimelineSemaphoreSubmitInfo t3 = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v3 };
    VkTimelineSemaphoreSubmitInfo t6 = { .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO, .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &v6 };
    VkSubmitInfo si5 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t5, .commandBufferCount = 1, .pCommandBuffers = &cbA, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem };
    VkSubmitInfo si36[2] = {
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t3, .commandBufferCount = 1, .pCommandBuffers = &cbB, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem },
        { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &t6, .commandBufferCount = 0, .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem },
    };
    TCHECK(h5_vkQueueSubmit(e.queue, 1, &si5, VK_NULL_HANDLE) == VK_SUCCESS, "submit target=5");
    TCHECK(h5_vkQueueSubmit(e.queue, 2, si36, VK_NULL_HANDLE) == VK_SUCCESS, "submit merged [3 -> 6]");
    TCHECK(hsem->pending_len == 2 && hsem->pending[0].target_value == 5 && hsem->pending[1].target_value == 6,
           "P1-2: merged VkSubmitInfo raising target_value must preserve ascending order [5, 6]");
    VkSemaphoreWaitInfo swi6 = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO, .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &v6 };
    TCHECK(h5_vkWaitSemaphores(e.dev, &swi6, UINT64_MAX) == VK_SUCCESS, "wait tsem>=6");
    TCHECK(hsem->completed_val == 6 && hsem->pending_len == 0, "settled up to 6");

    h5_vkDestroySemaphore(e.dev, tsem, NULL);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cbA);
    h5_vkFreeCommandBuffers(e.dev, e.pool, 1, &cbB);
    h5_vkUnmapMemory(e.dev, mM1); h5_vkUnmapMemory(e.dev, mM2);
    h5_vkDestroyBuffer(e.dev, bM1, NULL); h5_vkFreeMemory(e.dev, mM1, NULL);
    h5_vkDestroyBuffer(e.dev, bM2, NULL); h5_vkFreeMemory(e.dev, mM2, NULL);
    env_destroy(&e);
    printf("PASS icd_b87_p1_2_timeline_pending_sorted_by_target\n");
}

int main(void) {
    test_p0_1_inflight_appended_rb();
    test_p0_2_ooo_waitall_false_and_free_sync();
    test_p0_3_icd_error_propagation();
    test_p1_1_unmap_with_fused_pending();
    test_p1_4_timeline_merged_and_synth_destroy();
    test_p1_5_and_p1_6_partial_ranges();
    test_unfenced_submit_fallback();
    test_p0_1_pipelined_timeline_semaphore();
    test_p1_1_icd_inflight_rb_cap_fallback();
    test_p1_2_wait_fences_over_224_waitall_false();
    test_minor_unmap_wait_idle_failure();
    test_b87_p1_1_user_fence_reset_with_timeline();
    test_b87_p1_2_timeline_pending_sorted_by_target();
    printf("ALL_ICD_UNIT_TESTS_PASSED\n");
    return 0;
}
