/*
 * Per-thread /dev/gpu shared-memory command ring client for AArch64 Linux Vulkan ICD.
 * Uses standard Linux SYS_futex (FUTEX_WAKE_PRIVATE / FUTEX_WAIT_PRIVATE) which h5box maps directly to
 * Atomics.notify / Atomics.waitAsync in the GPU worker.
 *
 * SPDX-License-Identifier: Apache-2.0 OR MIT
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/futex.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#include "h5vk_proto.h"

#define H5VK_RING_SIZE  (512u << 10)
#define H5VK_TELL_EVERY (4u << 10)
#define H5VK_BELL_EVERY (32u << 10)
#define H5VK_SPIN       20000

struct h5vk_ring {
    volatile uint32_t *h;
    uint32_t *data;
    uint32_t size;
    uint32_t next;
    uint32_t told;
    uint32_t rung;
    uint32_t tail;
    volatile uint32_t ended;
};

static int g_gpu_fd = -1;
static int g_connect_done = 0;
static int g_connect_ok = 0;
static pthread_mutex_t g_conn_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_follow_mu = PTHREAD_MUTEX_INITIALIZER;
static struct h5vk_ring *g_last_ring = NULL;
static pthread_key_t g_ring_key;

static __thread struct h5vk_ring *t_ring = NULL;
static __thread int t_ring_failed = 0;

static inline uint32_t aload(volatile uint32_t *p) {
    return __atomic_load_n(p, __ATOMIC_ACQUIRE);
}

static inline void futex_wake(volatile uint32_t *p) {
    syscall(SYS_futex, (uint32_t *)p, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
}

static inline void futex_wait_10ms(volatile uint32_t *p, uint32_t seen) {
    struct timespec ts = { 0, 10 * 1000 * 1000 };
    syscall(SYS_futex, (uint32_t *)p, FUTEX_WAIT_PRIVATE, seen, &ts, NULL, 0);
}

static inline int ring_lost(struct h5vk_ring *r) {
    return aload(&r->h[H5_W_STATE]) != H5_RING_STATE_OK;
}

static void head_at_least(struct h5vk_ring *r, uint32_t pos) {
    uint32_t head = aload(&r->h[H5_W_HEAD]);
    while ((int32_t)(pos - head) > 0 &&
           !__atomic_compare_exchange_n(&r->h[H5_W_HEAD], &head, pos, 0, __ATOMIC_SEQ_CST, __ATOMIC_ACQUIRE)) {
    }
}

static void ring_tell(struct h5vk_ring *r) {
    r->told = r->next;
    head_at_least(r, r->next);
}

static void ring_bell(struct h5vk_ring *r) {
    ring_tell(r);
    r->rung = r->next;
    __atomic_fetch_add(&r->h[H5_W_BELL], 1u, __ATOMIC_SEQ_CST);
    futex_wake(&r->h[H5_W_BELL]);
}

static int ring_room(struct h5vk_ring *r, uint32_t bytes) {
    for (;;) {
        uint32_t tail = r->tail = aload(&r->h[H5_W_TAIL]);
        if (r->size - (r->next - tail) >= bytes) return 1;
        if (ring_lost(r)) return 0;
        ring_bell(r);
        futex_wait_10ms(&r->h[H5_W_TAIL], tail);
    }
}

/* Cross-thread ordering barrier: wait until the previous thread's ring drained up to its last ended command. */
static void ring_follow(struct h5vk_ring *r) {
    pthread_mutex_lock(&g_follow_mu);
    struct h5vk_ring *prev = g_last_ring;
    __atomic_store_n(&g_last_ring, r, __ATOMIC_RELAXED);
    if (prev && prev != r) {
        uint32_t until = __atomic_load_n(&prev->ended, __ATOMIC_ACQUIRE);
        head_at_least(prev, until);
        __atomic_fetch_add(&prev->h[H5_W_BELL], 1u, __ATOMIC_SEQ_CST);
        futex_wake(&prev->h[H5_W_BELL]);
        for (int i = 0;; i++) {
            uint32_t tail = aload(&prev->h[H5_W_TAIL]);
            if ((int32_t)(tail - until) >= 0 || ring_lost(prev)) break;
            if (i >= H5VK_SPIN) futex_wait_10ms(&prev->h[H5_W_TAIL], tail);
        }
    }
    pthread_mutex_unlock(&g_follow_mu);
}

static void ring_close_current(void) {
    struct h5vk_ring *r = t_ring;
    if (!r) return;
    t_ring = NULL;

    pthread_mutex_lock(&g_follow_mu);
    if (g_last_ring == r) g_last_ring = NULL;
    pthread_mutex_unlock(&g_follow_mu);

    if (!ring_lost(r)) {
        uint32_t off = r->next & (r->size - 1u);
        if (off + 4u > r->size) {
            if (ring_room(r, r->size - off)) {
                r->data[off / 4u] = H5_RING_PAD;
                r->next += r->size - off;
                off = 0;
            }
        }
        if (ring_room(r, 4u)) {
            r->data[off / 4u] = H5_OP_CLOSE_RING | (1u << 16);
            r->next += 4u;
            uint32_t until = r->next;
            ring_bell(r);
            for (int i = 0;; i++) {
                uint32_t tail = aload(&r->h[H5_W_TAIL]);
                if ((int32_t)(tail - until) >= 0 || ring_lost(r)) break;
                if (i >= H5VK_SPIN) futex_wait_10ms(&r->h[H5_W_TAIL], tail);
            }
        }
    }
    free((void *)r->h);
    free(r);
}

static void ring_tls_destructor(void *unused) {
    (void)unused;
    ring_close_current();
}

static void on_fork_child(void) {
    if (g_gpu_fd >= 0) close(g_gpu_fd);
    g_gpu_fd = -1;
    g_connect_done = 0;
    g_connect_ok = 0;
    g_last_ring = NULL;
    t_ring = NULL;
    t_ring_failed = 0;
    pthread_mutex_init(&g_conn_mu, NULL);
    pthread_mutex_init(&g_follow_mu, NULL);
}

int h5vk_ring_connect(void) {
    pthread_mutex_lock(&g_conn_mu);
    if (!g_connect_done) {
        g_connect_done = 1;
        int fd = open("/dev/gpu", O_RDWR | O_CLOEXEC);
        if (fd >= 0) {
            if (ioctl(fd, H5_GPU_IOC_CONNECT, (unsigned long)H5_GPU_API_WEBGPU) == 0) {
                g_gpu_fd = fd;
                g_connect_ok = 1;
                pthread_key_create(&g_ring_key, ring_tls_destructor);
                pthread_atfork(NULL, NULL, on_fork_child);
            } else {
                close(fd);
            }
        }
    }
    int ok = g_connect_ok;
    pthread_mutex_unlock(&g_conn_mu);
    return ok;
}

static struct h5vk_ring *get_ring(void) {
    if (t_ring || t_ring_failed) return t_ring;
    if (!h5vk_ring_connect()) {
        t_ring_failed = 1;
        return NULL;
    }
    struct h5vk_ring *r = (struct h5vk_ring *)calloc(1, sizeof(*r));
    void *mem = NULL;
    if (!r || posix_memalign(&mem, H5_RING_HEADER_BYTES, H5_RING_HEADER_BYTES + H5VK_RING_SIZE) != 0) {
        free(r);
        t_ring_failed = 1;
        return NULL;
    }
    uintptr_t addr = (uintptr_t)mem;
    if (addr < H5VK_GUEST_MIN_ADDR || addr >= 0x100000000ull) {
        free(mem);
        free(r);
        t_ring_failed = 1;
        return NULL;
    }
    memset(mem, 0, H5_RING_HEADER_BYTES);
    r->h = (volatile uint32_t *)mem;
    r->data = (uint32_t *)((char *)mem + H5_RING_HEADER_BYTES);
    r->size = H5VK_RING_SIZE;
    r->h[H5_W_SIZE] = H5VK_RING_SIZE;
    r->h[H5_W_MAGIC] = H5_RING_MAGIC;
    r->h[H5_W_VERSION] = H5_RING_VERSION;
    if (ioctl(g_gpu_fd, H5_GPU_IOC_RING, (unsigned long)addr) < 0) {
        free(mem);
        free(r);
        t_ring_failed = 1;
        return NULL;
    }
    t_ring = r;
    pthread_setspecific(g_ring_key, r);
    return r;
}

static uint32_t *ring_begin(struct h5vk_ring *r, uint32_t op, uint32_t nargs) {
    if (__atomic_load_n(&g_last_ring, __ATOMIC_RELAXED) != r) ring_follow(r);
    uint32_t words = 1u + nargs;
    if (words > H5_RING_MAX_WORDS || words * 4u > r->size) return NULL;
    uint32_t off = r->next & (r->size - 1u);
    if (off + words * 4u > r->size) {
        if (r->size - (r->next - r->tail) < r->size - off && !ring_room(r, r->size - off)) return NULL;
        r->data[off / 4u] = H5_RING_PAD;
        r->next += r->size - off;
        off = 0;
    }
    if (r->size - (r->next - r->tail) < words * 4u && !ring_room(r, words * 4u)) return NULL;
    r->data[off / 4u] = (op & 0xffffu) | (words << 16);
    r->next += words * 4u;
    return &r->data[off / 4u + 1u];
}

int h5vk_ring_send(uint32_t op, const uint32_t *args, uint32_t nargs) {
    struct h5vk_ring *r = get_ring();
    if (!r || ring_lost(r)) return 0;
    uint32_t *dst = ring_begin(r, op, nargs);
    if (!dst) return 0;
    if (nargs > 0) memcpy(dst, args, nargs * sizeof(uint32_t));
    __atomic_store_n(&r->ended, r->next, __ATOMIC_RELEASE);
    if (r->next - r->rung >= H5VK_BELL_EVERY) {
        ring_bell(r);
    } else if (r->next - r->told >= H5VK_TELL_EVERY) {
        ring_tell(r);
    }
    return 1;
}

int h5vk_ring_call(uint32_t op, const uint32_t *args, uint32_t nargs, uint32_t out_res[8]) {
    struct h5vk_ring *r = get_ring();
    if (!r || ring_lost(r)) return 0;
    uint32_t *dst = ring_begin(r, op, nargs);
    if (!dst) return 0;
    if (nargs > 0) memcpy(dst, args, nargs * sizeof(uint32_t));
    uint32_t expected = r->next;
    __atomic_store_n(&r->ended, expected, __ATOMIC_RELEASE);
    ring_bell(r);

    for (int i = 0;; i++) {
        uint32_t rep = aload(&r->h[H5_W_REPLY]);
        if ((int32_t)(rep - expected) >= 0) {
            if (out_res) {
                for (int k = 0; k < 8; k++) out_res[k] = r->h[H5_W_RESULT + k];
            }
            return 1;
        }
        if (ring_lost(r)) return 0;
        if (i >= H5VK_SPIN) futex_wait_10ms(&r->h[H5_W_REPLY], rep);
    }
}

uint32_t h5vk_guest_ptr(const void *p) {
    uintptr_t a = (uintptr_t)p;
    if (a < H5VK_GUEST_MIN_ADDR || a >= 0x100000000ull) return 0;
    return (uint32_t)a;
}
