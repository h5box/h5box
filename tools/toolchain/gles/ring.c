/*
 * The thread's ring (src/gpu/ring.ts has the layout): the library writes commands at its head, rings the bell,
 * and waits on futexes in the ring's header for the GPU worker (the futex system call: a wait there ends on a
 * signal, and the kernel wakes it when the worker goes, STATE then says LOST). The process gets its worker
 * through /dev/gpu (kernel/gpu.ts); a thread gives its ring when it first puts a command in.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <errno.h>
#include <fcntl.h>
#include <linux/futex.h>
#include <pthread.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#include "h5ring.h"

/* A thread's ring: 512 KiB of commands. */
#define RING_SIZE (512u << 10)
/* The bell rings by itself once this much was put in since it last rang, so the worker starts on a long frame. */
#define BELL_EVERY (32u << 10)
/* HEAD is told the worker once this much was put in since it last was (and whenever the bell rings): a store to it
 * is an atomic one, a fence, too dear for every command. */
#define TELL_EVERY (4u << 10)
/* How many times a wait looks at its word before it sleeps (the worker answers in a few microseconds when it is awake). */
#define SPIN 20000

struct ring {
  volatile uint32_t *h;
  uint32_t *data;
  uint32_t size;
  /* Where the command being written starts, and the head as written. */
  uint32_t head;
  uint32_t next;
  /* The head when the bell last rang, and as HEAD last had it. */
  uint32_t rung;
  uint32_t told;
  /* TAIL as last read: there is room up to it at least. */
  uint32_t tail;
};

_Thread_local uint64_t h5_puts;
static int gpu_fd = -1;
/* For each API (H5_GPU_API_*): connected, or why not (errno). */
static int api_ok[2], api_errno[2];
static pthread_mutex_t connecting = PTHREAD_MUTEX_INITIALIZER;
static _Thread_local struct ring *ring;
static _Thread_local int ring_failed;
static pthread_key_t ring_key;

static uint32_t load(volatile uint32_t *p) { return __atomic_load_n(p, __ATOMIC_ACQUIRE); }
static void store(volatile uint32_t *p, uint32_t v) { __atomic_store_n(p, v, __ATOMIC_RELEASE); }

static void wake(volatile uint32_t *p) {
  __builtin_wasm_memory_atomic_notify((int *)p, 1);
}

/* The futex system call, as WALI imports it: syscall() would link every system call there is (fork among them,
 * which makes prepare-wasm put the whole program through Asyncify). */
__attribute__((__import_module__("wali"), __import_name__("SYS_futex")))
long long h5_sys_futex(volatile uint32_t *uaddr, int op, uint32_t val, const struct timespec *timeout, uint32_t *uaddr2, uint32_t val3);

void h5_sleep_on(volatile uint32_t *p, uint32_t seen, uint64_t ns) {
  struct timespec t = {(time_t)(ns / 1000000000u), (long)(ns % 1000000000u)};
  h5_sys_futex(p, FUTEX_WAIT_PRIVATE, seen, &t, NULL, 0);
}

int h5_spin_on(volatile uint32_t *p, uint32_t seen) {
  for (int i = 0; i < SPIN; i++)
    if (load(p) != seen) return 1;
  return 0;
}

/* Waits while *p is `seen` (or 10 ms: the caller looks again). */
static void sleep_on(volatile uint32_t *p, uint32_t seen) { h5_sleep_on(p, seen, 10 * 1000 * 1000); }

static void ring_gone(void *unused) {
  (void)unused;
  h5_close_ring();
}

/* After fork, the child has no worker of its own yet, and its thread no ring: it asks again if it uses GL. */
static void forked(void) {
  if (gpu_fd >= 0) close(gpu_fd);
  gpu_fd = -1;
  memset(api_ok, 0, sizeof api_ok);
  memset(api_errno, 0, sizeof api_errno);
  ring = NULL;
  ring_failed = 0;
  pthread_mutex_init(&connecting, NULL);
}

int h5_connect_as(int api) {
  pthread_mutex_lock(&connecting);
  if (!api_ok[api] && !api_errno[api]) {
    /* One descriptor for both APIs: the process has one session in the kernel (kernel/gpu.ts). */
    int fd = gpu_fd >= 0 ? gpu_fd : open("/dev/gpu", O_RDWR | O_CLOEXEC);
    if (fd < 0 || ioctl(fd, H5_GPU_IOC_CONNECT, (unsigned long)api) < 0) {
      api_errno[api] = errno ? errno : ENODEV;
      if (fd >= 0 && fd != gpu_fd) close(fd);
    } else {
      if (gpu_fd < 0) {
        gpu_fd = fd;
        pthread_key_create(&ring_key, ring_gone);
        pthread_atfork(NULL, NULL, forked);
      }
      api_ok[api] = 1;
    }
  }
  int ok = api_ok[api];
  if (!ok) errno = api_errno[api];
  pthread_mutex_unlock(&connecting);
  return ok;
}

int h5_connect(void) { return h5_connect_as(H5_GPU_API_GLES); }

/* The thread's ring, made and given to the worker the first time. */
static struct ring *get_ring(void) {
  if (ring || ring_failed) return ring;
  /* Connected for either API: the ring is the same. Not after an API was refused (libwebgpu's commands then go nowhere,
   * they do not start a worker for OpenGL ES). */
  if (gpu_fd < 0 && (api_errno[H5_GPU_API_WEBGPU] || !h5_connect())) return NULL;
  struct ring *r = calloc(1, sizeof *r);
  void *mem = NULL;
  if (!r || posix_memalign(&mem, H5_RING_HEADER_BYTES, H5_RING_HEADER_BYTES + RING_SIZE)) {
    free(r);
    ring_failed = 1;
    return NULL;
  }
  memset(mem, 0, H5_RING_HEADER_BYTES);
  r->h = mem;
  r->data = (uint32_t *)((char *)mem + H5_RING_HEADER_BYTES);
  r->size = RING_SIZE;
  r->h[H5_W_SIZE] = RING_SIZE;
  r->h[H5_W_MAGIC] = H5_RING_MAGIC;
  r->h[H5_W_VERSION] = H5_RING_VERSION;
  if (ioctl(gpu_fd, H5_GPU_IOC_RING, (unsigned long)(uintptr_t)mem) < 0) {
    free(mem);
    free(r);
    ring_failed = 1;
    return NULL;
  }
  ring = r;
  pthread_setspecific(ring_key, r);
  return r;
}

static int lost(struct ring *r) { return load(&r->h[H5_W_STATE]) != H5_RING_STATE_OK; }

/* The worker may read what was put in. */
static void tell(struct ring *r) {
  r->told = r->next;
  store(&r->h[H5_W_HEAD], r->next);
}

static void bell(struct ring *r) {
  tell(r);
  r->rung = r->next;
  __atomic_fetch_add(&r->h[H5_W_BELL], 1, __ATOMIC_SEQ_CST);
  wake(&r->h[H5_W_BELL]);
}

/* Room for `bytes` at the head, waiting for the worker; 0 if the ring was lost (only waits look: what is put in
 * a lost ring is never read, and the next wait ends). */
static int room(struct ring *r, uint32_t bytes) {
  for (;;) {
    uint32_t tail = r->tail = load(&r->h[H5_W_TAIL]);
    if (r->size - (r->next - tail) >= bytes) return 1;
    if (lost(r)) return 0;
    bell(r);
    sleep_on(&r->h[H5_W_TAIL], tail);
  }
}

uint32_t *h5_begin(int op, int nargs, size_t bytes) {
  struct ring *r = ring ? ring : get_ring();
  if (!r) return NULL;
  uint32_t words = 1 + (uint32_t)nargs + (uint32_t)((bytes + 3) / 4);
  if (words > H5_RING_MAX_WORDS || words * 4 > r->size) return NULL;
  uint32_t off = r->next & (r->size - 1);
  if (off + words * 4 > r->size) {
    /* It would not fit before the end: a PAD fills the rest, and it starts at the beginning. */
    if (r->size - (r->next - r->tail) < r->size - off && !room(r, r->size - off)) return NULL;
    r->data[off / 4] = H5_RING_PAD;
    r->next += r->size - off;
    off = 0;
  }
  if (r->size - (r->next - r->tail) < words * 4 && !room(r, words * 4)) return NULL;
  r->head = r->next;
  r->data[off / 4] = (uint32_t)op | words << 16;
  r->next += words * 4;
  h5_puts++;
  return &r->data[off / 4 + 1];
}

void h5_end(void) {
  struct ring *r = ring;
  if (r->next - r->rung >= BELL_EVERY) bell(r);
  else if (r->next - r->told >= TELL_EVERY) tell(r);
}

const uint32_t *h5_wait(void) {
  struct ring *r = ring;
  if (!r) return NULL;
  uint32_t pos = r->next;
  bell(r);
  for (int i = 0; i < SPIN; i++)
    if (load(&r->h[H5_W_REPLY]) == pos) return (const uint32_t *)&r->h[H5_W_RESULT];
  for (;;) {
    uint32_t seen = load(&r->h[H5_W_REPLY]);
    if (seen == pos) return (const uint32_t *)&r->h[H5_W_RESULT];
    if (lost(r)) return NULL;
    sleep_on(&r->h[H5_W_REPLY], seen);
  }
}

int h5_flush(void) {
  struct ring *r = ring;
  if (r && r->next != r->rung) bell(r);
  return r && !lost(r);
}

int h5_lost(void) {
  struct ring *r = ring;
  return r && lost(r);
}

void h5_close_ring(void) {
  struct ring *r = ring;
  if (!r) return;
  /* The worker reads nothing more from it once it has seen this: then the memory can go. */
  if (!lost(r) && h5_begin(H5_OP_h5CloseRing, 0, 0)) {
    h5_end();
    bell(r);
    for (;;) {
      uint32_t tail = load(&r->h[H5_W_TAIL]);
      if (tail == r->next || lost(r)) break;
      sleep_on(&r->h[H5_W_TAIL], tail);
    }
  }
  ring = NULL;
  pthread_setspecific(ring_key, NULL);
  free((void *)r->h);
  free(r);
}

/* Puts a command with data (h5_data_cmd): 0 if it could not, 1 if its data went inline (or it has none), 2 if by pointer. */
static int put_data(int op, int nargs, const uint32_t *args, const void *data, size_t len) {
  int inline_ = data && len <= H5_INLINE_MAX;
  int extra = !data ? 1 : inline_ ? 2 : 3;
  uint32_t *w = h5_begin(op, nargs + extra, inline_ ? len : 0);
  if (!w) return 0;
  memcpy(w, args, (size_t)nargs * 4);
  if (!data) {
    w[nargs] = H5_DATA_NONE;
  } else if (inline_) {
    w[nargs] = H5_DATA_INLINE;
    w[nargs + 1] = (uint32_t)len;
    memcpy(&w[nargs + 2], data, len);
  } else {
    w[nargs] = H5_DATA_POINTER;
    w[nargs + 1] = (uint32_t)(uintptr_t)data;
    w[nargs + 2] = (uint32_t)len;
  }
  h5_end();
  return data && !inline_ ? 2 : 1;
}

const uint32_t *h5_data_cmd(int op, int nargs, const uint32_t *args, const void *data, size_t len) {
  return put_data(op, nargs, args, data, len) == 2 ? h5_wait() : NULL;
}

const uint32_t *h5_data_ask(int op, int nargs, const uint32_t *args, const void *data, size_t len) {
  return put_data(op, nargs, args, data, len) ? h5_wait() : NULL;
}

void h5_offset_cmd(int op, int nargs, const uint32_t *args, uintptr_t offset, size_t len) {
  uint32_t *w = h5_begin(op, nargs + 3, 0);
  if (!w) return;
  memcpy(w, args, (size_t)nargs * 4);
  w[nargs] = H5_DATA_OFFSET;
  w[nargs + 1] = (uint32_t)offset;
  w[nargs + 2] = (uint32_t)len;
  h5_end();
}
