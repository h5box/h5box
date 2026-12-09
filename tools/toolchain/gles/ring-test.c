/*
 * Tests for h5box's GLES/EGL swap backpressure in ring.c and egl.c (docs/gui.md 默认帧缓冲、浏览器出帧怪癖与 EGL 约定):
 *   - window:       h5_wait_tail inside/outside (tail, next] across 2^32 wraparound and >2 GiB gaps
 *   - ring-change:  thread exit + new thread (new ring id, eglMakeCurrent clearing has_prev_swap)
 *   - multi-surface: alternating swaps on two window surfaces, interval 1 backpressure vs interval 0,
 *                   and >2 GiB ring advance between swaps of the same surface
 *   - lost:         ring marked H5_RING_STATE_LOST before wait and mid-wait (with loseRing's XOR)
 *   - stress-wrap:  multi-surface alternating swaps crossing 2^32 (0xFFFE0000 -> wrap) and 2^31
 *
 * Includes ring.c and egl.c directly with an in-process mock /dev/gpu worker thread and stub Wayland
 * bindings so real wali-musl pthreads and WALI SYS_futex run inside the h5box kernel without needing
 * a browser WebGL worker.
 *
 * The prepared binary is committed as tests/programs/bin/gles-ring.wasm, which tests/integration/gles-ring.test.ts
 * runs: it tests ring.c and egl.c as they were when it was built, so rebuild it with any change to them or to the
 * headers they include. wali-cc runs in the toolchain image (h5box-toolchain:sc3, tools/toolchain/run.sh), from the
 * repository's root, with the $WAYLAND_SRC that build-wayland.sh and then build-gles.sh filled (Khronos's headers,
 * Wayland's, and the generated h5box-gpu-v1-client-protocol.h in gles-build/); nothing else is linked:
 *
 *   wali-cc -O2 -Wall -Wextra -Werror -DWL_EGL_PLATFORM \
 *     -I$WAYLAND_SRC/khronos -I$WAYLAND_SRC/wayland-root/usr/include -I$WAYLAND_SRC/gles-build \
 *     -Itools/toolchain/gles -o gles-ring.wasm tools/toolchain/gles/ring-test.c
 *   node tools/prepare-wasm.mjs gles-ring.wasm tests/programs/bin/gles-ring.wasm -O
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

#define EGL_EGLEXT_PROTOTYPES 1
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <wayland-client.h>
#include <wayland-egl-backend.h>

#include "h5box-gpu-v1-client-protocol.h"
#include "h5gl.h"

/* --- mock /dev/gpu worker ------------------------------------------------------------------------------- */

static uint64_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000u + (uint64_t)(ts.tv_nsec / 1000000u);
}

static void sleep_ms(uint32_t ms) {
  struct timespec ts = {(time_t)(ms / 1000u), (long)((ms % 1000u) * 1000000u)};
  nanosleep(&ts, NULL);
}

static void mock_lose_ring(volatile uint32_t *h) {
  __atomic_store_n(&h[H5_W_STATE], H5_RING_STATE_LOST, __ATOMIC_SEQ_CST);
  /* Match src/gpu/ring.ts loseRing(): XOR REPLY/TAIL/BELL with 0x40000000 and notify. */
  __atomic_fetch_xor(&h[H5_W_REPLY], 0x40000000u, __ATOMIC_SEQ_CST);
  __builtin_wasm_memory_atomic_notify((int *)&h[H5_W_REPLY], 1);
  __atomic_fetch_xor(&h[H5_W_TAIL], 0x40000000u, __ATOMIC_SEQ_CST);
  __builtin_wasm_memory_atomic_notify((int *)&h[H5_W_TAIL], 1);
  __atomic_fetch_xor(&h[H5_W_BELL], 0x40000000u, __ATOMIC_SEQ_CST);
  __builtin_wasm_memory_atomic_notify((int *)&h[H5_W_BELL], 1);
}

#define MAX_MOCK_RINGS 8

struct mock_worker {
  pthread_mutex_t mu;
  pthread_cond_t cv;
  volatile uint32_t *rings[MAX_MOCK_RINGS];
  uint32_t w_tails[MAX_MOCK_RINGS];
  int stop;
  int paused;
  uint32_t swap_delay_ms;
  uint64_t cmds_decoded;
  uint64_t swaps_decoded;
  uint32_t last_swap_surface;
  int protocol_error;
  pthread_t tid;
  int started;
};

static struct mock_worker mw = {
    .mu = PTHREAD_MUTEX_INITIALIZER,
    .cv = PTHREAD_COND_INITIALIZER,
};

static int has_any_ring(void) {
  for (int i = 0; i < MAX_MOCK_RINGS; i++)
    if (mw.rings[i]) return 1;
  return 0;
}

static void *worker_main(void *arg) {
  (void)arg;
  for (;;) {
    pthread_mutex_lock(&mw.mu);
    while (!mw.stop && (!has_any_ring() || mw.paused))
      pthread_cond_wait(&mw.cv, &mw.mu);
    if (mw.stop) {
      pthread_mutex_unlock(&mw.mu);
      return NULL;
    }
    int slot = -1;
    uint32_t head = 0, tail = 0, avail = 0;
    for (int i = 0; i < MAX_MOCK_RINGS; i++) {
      volatile uint32_t *cand = mw.rings[i];
      if (!cand) continue;
      if (__atomic_load_n(&cand[H5_W_STATE], __ATOMIC_ACQUIRE) != H5_RING_STATE_OK) {
        mw.rings[i] = NULL;
        continue;
      }
      uint32_t ch = __atomic_load_n(&cand[H5_W_HEAD], __ATOMIC_ACQUIRE);
      uint32_t ct = mw.w_tails[i];
      if (ch != ct) {
        slot = i;
        head = ch;
        tail = ct;
        avail = ch - ct;
        break;
      }
    }
    if (slot < 0) {
      pthread_mutex_unlock(&mw.mu);
      sleep_ms(1);
      continue;
    }
    volatile uint32_t *h = mw.rings[slot];
    uint32_t size = h[H5_W_SIZE];
    uint32_t *data = (uint32_t *)((char *)h + H5_RING_HEADER_BYTES);
    if ((avail & 3u) || avail > size) {
      mw.protocol_error = 1;
      mock_lose_ring(h);
      mw.rings[slot] = NULL;
      pthread_mutex_unlock(&mw.mu);
      continue;
    }
    uint32_t off = tail & (size - 1u);
    uint32_t hdr = data[off / 4u];
    uint32_t op = hdr & 0xffffu;
    uint32_t words = hdr >> 16;
    if (op == H5_RING_PAD) {
      if (size - off > avail) {
        mw.protocol_error = 2;
        mock_lose_ring(h);
        mw.rings[slot] = NULL;
      } else {
        mw.w_tails[slot] = tail + (size - off);
      }
      pthread_mutex_unlock(&mw.mu);
      continue;
    }
    if (words == 0 || words * 4u > avail || off + words * 4u > size) {
      mw.protocol_error = 3;
      mock_lose_ring(h);
      mw.rings[slot] = NULL;
      pthread_mutex_unlock(&mw.mu);
      continue;
    }
    uint32_t arg0 = words > 1 ? data[off / 4u + 1u] : 0;
    uint32_t new_tail = tail + words * 4u;
    uint32_t delay = (op == H5_OP_h5Swap) ? mw.swap_delay_ms : 0;
    mw.w_tails[slot] = new_tail;
    mw.cmds_decoded++;
    if (op == H5_OP_h5Swap) {
      mw.swaps_decoded++;
      mw.last_swap_surface = arg0;
    }
    if (op == H5_OP_h5CloseRing) {
      /* Detach before waking the closer, which frees `h` as soon as TAIL == next. */
      mw.rings[slot] = NULL;
      __atomic_store_n(&h[H5_W_TAIL], new_tail, __ATOMIC_SEQ_CST);
      __builtin_wasm_memory_atomic_notify((int *)&h[H5_W_TAIL], 1);
      pthread_mutex_unlock(&mw.mu);
      continue;
    }
    pthread_mutex_unlock(&mw.mu);

    if (delay) sleep_ms(delay);

    if (op == H5_OP_h5MakeCurrent) {
      h[H5_W_RESULT] = 0;
      __atomic_store_n(&h[H5_W_TAIL], new_tail, __ATOMIC_SEQ_CST);
      __builtin_wasm_memory_atomic_notify((int *)&h[H5_W_TAIL], 1);
      __atomic_store_n(&h[H5_W_REPLY], new_tail, __ATOMIC_SEQ_CST);
      __builtin_wasm_memory_atomic_notify((int *)&h[H5_W_REPLY], 1);
    } else if (op == H5_OP_h5Swap || (new_tail & ((size >> 3) - 1u)) == 0 || new_tail == head) {
      __atomic_store_n(&h[H5_W_TAIL], new_tail, __ATOMIC_SEQ_CST);
      __builtin_wasm_memory_atomic_notify((int *)&h[H5_W_TAIL], 1);
    }
  }
}

static void worker_start(void) {
  pthread_mutex_lock(&mw.mu);
  if (!mw.started) {
    mw.started = 1;
    if (pthread_create(&mw.tid, NULL, worker_main, NULL) != 0) {
      fprintf(stderr, "FAIL: pthread_create worker\n");
      exit(1);
    }
  }
  pthread_mutex_unlock(&mw.mu);
}

static void worker_set_paused(int paused) {
  pthread_mutex_lock(&mw.mu);
  mw.paused = paused;
  pthread_cond_broadcast(&mw.cv);
  pthread_mutex_unlock(&mw.mu);
}

static void worker_set_swap_delay(uint32_t ms) {
  pthread_mutex_lock(&mw.mu);
  mw.swap_delay_ms = ms;
  pthread_mutex_unlock(&mw.mu);
}

#define MOCK_GPU_FD 999

static int mock_open(const char *path, int flags, ...) {
  if (!strcmp(path, "/dev/gpu")) {
    worker_start();
    return MOCK_GPU_FD;
  }
  va_list ap;
  va_start(ap, flags);
  mode_t mode = (flags & O_CREAT) ? (mode_t)va_arg(ap, int) : 0;
  va_end(ap);
  return open(path, flags, mode);
}

static int mock_ioctl(int fd, int req, ...) {
  va_list ap;
  va_start(ap, req);
  unsigned long arg = va_arg(ap, unsigned long);
  va_end(ap);
  if (fd == MOCK_GPU_FD) {
    if ((uint32_t)req == (uint32_t)H5_GPU_IOC_CONNECT) return 0;
    if ((uint32_t)req == (uint32_t)H5_GPU_IOC_RING) {
      volatile uint32_t *h = (volatile uint32_t *)(uintptr_t)arg;
      pthread_mutex_lock(&mw.mu);
      int slot = -1;
      for (int i = 0; i < MAX_MOCK_RINGS; i++) {
        if (!mw.rings[i]) {
          slot = i;
          break;
        }
      }
      if (slot < 0) {
        pthread_mutex_unlock(&mw.mu);
        errno = ENOMEM;
        return -1;
      }
      mw.rings[slot] = h;
      mw.w_tails[slot] = __atomic_load_n(&h[H5_W_TAIL], __ATOMIC_ACQUIRE);
      pthread_cond_broadcast(&mw.cv);
      pthread_mutex_unlock(&mw.mu);
      return 0;
    }
    errno = EINVAL;
    return -1;
  }
  return ioctl(fd, req, arg);
}

static int mock_close(int fd) {
  if (fd == MOCK_GPU_FD) return 0;
  return close(fd);
}

/* --- include real ring.c -------------------------------------------------------------------------------- */

#define open mock_open
#define ioctl mock_ioctl
#define close mock_close
#include "ring.c"
#undef open
#undef ioctl
#undef close

/* --- stub Wayland + GL state for real egl.c ------------------------------------------------------------- */

_Thread_local struct h5_gl *h5_current;
static uint64_t mock_gl_changes_val = 1;
void h5_gl_init(struct h5_gl *gl) { memset(gl, 0, sizeof *gl); }
void h5_gl_current(struct h5_gl *gl) { (void)gl; }
void h5_gl_free(struct h5_gl *gl) { (void)gl; }
uint64_t h5_gl_changes(void) { return mock_gl_changes_val; }
GL_APICALL void GL_APIENTRY glFinish(void) {}

struct wl_interface_dummy { int x; };
const struct wl_interface wl_registry_interface = {"wl_registry", 1, 0, NULL, 0, NULL};
const struct wl_interface wl_callback_interface = {"wl_callback", 1, 0, NULL, 0, NULL};
const struct wl_interface wl_buffer_interface = {"wl_buffer", 1, 0, NULL, 0, NULL};
const struct wl_interface h5box_gpu_v1_interface = {"h5box_gpu_v1", 1, 0, NULL, 0, NULL};
const struct wl_interface h5box_gpu_surface_v1_interface = {"h5box_gpu_surface_v1", 1, 0, NULL, 0, NULL};

static int dummy_queue, dummy_gpu, dummy_gs, dummy_buf, dummy_wrapper;
static const struct wl_registry_listener *saved_reg_listener;
static void *saved_reg_data;

struct mock_cb {
  const struct wl_callback_listener *listener;
  void *data;
  int active;
};
static struct mock_cb pending_cbs[8];

struct wl_event_queue *wl_display_create_queue(struct wl_display *d) { (void)d; return (struct wl_event_queue *)&dummy_queue; }
void *wl_proxy_create_wrapper(void *p) { (void)p; return &dummy_wrapper; }
void wl_proxy_set_queue(struct wl_proxy *p, struct wl_event_queue *q) { (void)p, (void)q; }
void wl_proxy_wrapper_destroy(void *p) { (void)p; }
void wl_proxy_destroy(struct wl_proxy *p) {
  for (int i = 0; i < 8; i++)
    if ((void *)&pending_cbs[i] == (void *)p) pending_cbs[i].active = 0;
}
uint32_t wl_proxy_get_version(struct wl_proxy *p) { (void)p; return 4; }
struct wl_display *wl_proxy_get_display(struct wl_proxy *p) { return (struct wl_display *)p; }
int wl_display_flush(struct wl_display *d) { (void)d; return 0; }
int wl_display_roundtrip_queue(struct wl_display *d, struct wl_event_queue *q) {
  (void)d, (void)q;
  if (saved_reg_listener && saved_reg_listener->global)
    saved_reg_listener->global(saved_reg_data, (struct wl_registry *)&dummy_gpu, 1, h5box_gpu_v1_interface.name, 1);
  return 0;
}
int wl_display_dispatch_queue(struct wl_display *d, struct wl_event_queue *q) {
  (void)d, (void)q;
  for (int i = 0; i < 8; i++) {
    if (pending_cbs[i].active && pending_cbs[i].listener && pending_cbs[i].listener->done) {
      const struct wl_callback_listener *l = pending_cbs[i].listener;
      void *data = pending_cbs[i].data;
      pending_cbs[i].active = 0;
      l->done(data, (struct wl_callback *)&pending_cbs[i], 0);
    }
  }
  return 0;
}
int wl_proxy_add_listener(struct wl_proxy *p, void (**impl)(void), void *data) {
  if ((void *)p == (void *)&dummy_gpu) {
    saved_reg_listener = (const struct wl_registry_listener *)impl;
    saved_reg_data = data;
    return 0;
  }
  for (int i = 0; i < 8; i++) {
    if ((void *)&pending_cbs[i] == (void *)p) {
      pending_cbs[i].listener = (const struct wl_callback_listener *)impl;
      pending_cbs[i].data = data;
      return 0;
    }
  }
  return 0;
}
struct wl_proxy *wl_proxy_marshal_flags(struct wl_proxy *proxy, uint32_t opcode, const struct wl_interface *iface,
                                        uint32_t version, uint32_t flags, ...) {
  (void)proxy, (void)opcode, (void)version, (void)flags;
  if (!iface) return NULL;
  if (iface == &wl_registry_interface || iface == &h5box_gpu_v1_interface) return (struct wl_proxy *)&dummy_gpu;
  if (iface == &h5box_gpu_surface_v1_interface) return (struct wl_proxy *)&dummy_gs;
  if (iface == &wl_buffer_interface) return (struct wl_proxy *)&dummy_buf;
  if (iface == &wl_callback_interface) {
    for (int i = 0; i < 8; i++) {
      if (!pending_cbs[i].active) {
        pending_cbs[i].active = 1;
        pending_cbs[i].listener = NULL;
        pending_cbs[i].data = NULL;
        return (struct wl_proxy *)&pending_cbs[i];
      }
    }
  }
  return NULL;
}

/* --- include real egl.c --------------------------------------------------------------------------------- */

#include "egl.c"

/* --- helpers -------------------------------------------------------------------------------------------- */

static int checks, failed;

static void check(const char *name, int ok, const char *fmt, ...) {
  checks++;
  if (ok) {
    printf("ok %s\n", name);
    fflush(stdout);
    return;
  }
  failed++;
  printf("FAIL %s: ", name);
  va_list ap;
  va_start(ap, fmt);
  vprintf(fmt, ap);
  va_end(ap);
  printf("\n");
  fflush(stdout);
}

/* Wait until mock worker has drained the current thread's ring, then jump all ring positions to `pos`. */
static void jump_ring_to(uint32_t pos) {
  struct ring *r = ring;
  if (!r) return;
  pthread_mutex_lock(&mw.mu);
  int paused = mw.paused;
  pthread_mutex_unlock(&mw.mu);
  if (!paused) {
    h5_flush();
    for (int i = 0; i < 500; i++) {
      if (load(&r->h[H5_W_TAIL]) == r->next) break;
      sleep_ms(1);
    }
  }
  pthread_mutex_lock(&mw.mu);
  r->head = r->next = r->rung = r->told = r->tail = pos;
  r->ended = pos;
  __atomic_store_n(&r->h[H5_W_HEAD], pos, __ATOMIC_SEQ_CST);
  __atomic_store_n(&r->h[H5_W_TAIL], pos, __ATOMIC_SEQ_CST);
  __atomic_store_n(&r->h[H5_W_REPLY], pos, __ATOMIC_SEQ_CST);
  for (int i = 0; i < MAX_MOCK_RINGS; i++) {
    if (mw.rings[i] == r->h) mw.w_tails[i] = pos;
  }
  pthread_mutex_unlock(&mw.mu);
}

static void emit_dummy_cmd(uint32_t extra_words) {
  uint32_t *w = h5_begin(H5_OP_glFlush, (int)extra_words, 0);
  if (!w) return;
  for (uint32_t i = 0; i < extra_words; i++) w[i] = i;
  h5_end();
}

static struct {
  volatile uint32_t *h;
  uint32_t target_tail;
  uint32_t delay_ms;
  int mark_lost;
} async_op;

static void *async_tail_thread(void *arg) {
  (void)arg;
  sleep_ms(async_op.delay_ms);
  if (async_op.mark_lost) {
    mock_lose_ring(async_op.h);
  } else {
    __atomic_store_n(&async_op.h[H5_W_TAIL], async_op.target_tail, __ATOMIC_SEQ_CST);
    __builtin_wasm_memory_atomic_notify((int *)&async_op.h[H5_W_TAIL], 1);
  }
  return NULL;
}

/* --- test 1: window & 2^32 wraparound ------------------------------------------------------------------- */

static void test_window(void) {
  h5_connect();
  uint32_t *w = h5_begin(H5_OP_glFlush, 0, 0);
  check("window.init", w != NULL, "h5_begin failed");
  h5_end();
  h5_flush();
  uint64_t rid = h5_ring_id();

  /* Pause mock worker so TAIL never moves unless we move it explicitly. */
  worker_set_paused(1);

  /* 1a: pos == tail (at 0, near 2^32, at 2^31) returns immediately. */
  uint32_t exact_cases[] = {0u, 0xfffffff0u, 0x80000000u};
  for (size_t i = 0; i < sizeof exact_cases / sizeof exact_cases[0]; i++) {
    jump_ring_to(exact_cases[i]);
    uint64_t t0 = now_ms();
    int ok = h5_wait_tail(rid, exact_cases[i]);
    check("window.exact", ok == 1 && (now_ms() - t0) < 100, "case %zu ok=%d dt=%llu", i, ok, (unsigned long long)(now_ms() - t0));
  }

  /* 1b: pos inside (tail, next] straddling 2^32 MUST wait until TAIL reaches pos. */
  jump_ring_to(0xfffffe00u);
  ring->next = 0x00000100u; /* 0x300 unread bytes straddling 2^32 */
  ring->told = ring->rung = ring->next;
  __atomic_store_n(&ring->h[H5_W_HEAD], ring->next, __ATOMIC_SEQ_CST);
  async_op.h = ring->h;
  async_op.target_tail = 0x00000040u;
  async_op.delay_ms = 30;
  async_op.mark_lost = 0;
  pthread_t t;
  pthread_create(&t, NULL, async_tail_thread, NULL);
  uint64_t t0 = now_ms();
  int ok = h5_wait_tail(rid, 0x00000040u);
  uint64_t dt = now_ms() - t0;
  pthread_join(t, NULL);
  check("window.wrap-inside-waits", ok == 1 && dt >= 20, "ok=%d dt=%llu", ok, (unsigned long long)dt);

  /* 1c: pos behind tail by > 2 GiB (tail=0x80000200, next=0x80000300, pos=0x00000100).
   * Old (int32_t)(tail - pos) = (int32_t)0x80000100 < 0 -> hung forever! */
  jump_ring_to(0x80000200u);
  ring->next = 0x80000300u;
  __atomic_store_n(&ring->h[H5_W_HEAD], ring->next, __ATOMIC_SEQ_CST);
  t0 = now_ms();
  ok = h5_wait_tail(rid, 0x00000100u);
  dt = now_ms() - t0;
  check("window.behind-2gib-no-hang", ok == 1 && dt < 100, "ok=%d dt=%llu", ok, (unsigned long long)dt);

  /* 1d: pos behind tail by 2 GiB near 2^32 (tail=0xfffff200, next=0xfffff300, pos=0x7ffff100). */
  jump_ring_to(0xfffff200u);
  ring->next = 0xfffff300u;
  __atomic_store_n(&ring->h[H5_W_HEAD], ring->next, __ATOMIC_SEQ_CST);
  t0 = now_ms();
  ok = h5_wait_tail(rid, 0x7ffff100u);
  dt = now_ms() - t0;
  check("window.wrap-behind-2gib-no-hang", ok == 1 && dt < 100, "ok=%d dt=%llu", ok, (unsigned long long)dt);

  /* 1e: pos ahead of next (outside written-but-unread window: stale pos from another ring). */
  jump_ring_to(0x00001000u);
  ring->next = 0x00001200u;
  __atomic_store_n(&ring->h[H5_W_HEAD], ring->next, __ATOMIC_SEQ_CST);
  t0 = now_ms();
  ok = h5_wait_tail(rid, 0x00001400u);
  dt = now_ms() - t0;
  check("window.ahead-of-next-no-hang", ok == 1 && dt < 100, "ok=%d dt=%llu", ok, (unsigned long long)dt);

  /* Restore ring consistency and unpause worker. */
  jump_ring_to(0x00001000u);
  worker_set_paused(0);
  h5_close_ring();
}

/* --- test 2: ring change across thread exit / reuse ----------------------------------------------------- */

struct rc_shared {
  EGLDisplay dpy;
  EGLConfig cfg;
  EGLContext ctx;
  EGLSurface surf;
  uint64_t old_ring_id;
  uint32_t old_pos;
  pthread_t t1_id;
  int same_pthread_t;
};

static void *rc_thread1(void *arg) {
  struct rc_shared *st = arg;
  st->t1_id = pthread_self();
  if (!eglMakeCurrent(st->dpy, st->surf, st->surf, st->ctx)) return (void *)1;
  /* Advance ring to a large position so a fresh thread's ring (at tail=0) has tail < old_pos. */
  for (int i = 0; i < 64; i++) emit_dummy_cmd(63); /* 64 * 256 B = 16 KiB */
  if (!eglSwapBuffers(st->dpy, st->surf)) return (void *)2;
  st->old_ring_id = h5_ring_id();
  st->old_pos = h5_pos();
  /* Release context cleanly, then intentionally leave a stale prev_swap record on the surface
   * as if a thread exited without releasing or switched rings. */
  eglMakeCurrent(st->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  struct surface *s = (struct surface *)st->surf;
  s->prev_swap = st->old_pos;
  s->has_prev_swap = 1;
  s->swap_ring = st->old_ring_id;
  /* Thread exit invokes ring_gone -> h5_close_ring(). */
  return NULL;
}

static void *rc_thread2(void *arg) {
  struct rc_shared *st = arg;
  st->same_pthread_t = pthread_equal(pthread_self(), st->t1_id) ? 1 : 0;
  /* Start a brand new ring on this thread (positions start near 0, far below old_pos). */
  if (!eglMakeCurrent(st->dpy, st->surf, st->surf, st->ctx)) return (void *)1;
  struct surface *s = (struct surface *)st->surf;
  /* eglMakeCurrent binding `s` MUST clear has_prev_swap! */
  check("ring-change.makecurrent-clears", s->has_prev_swap == 0, "has_prev_swap=%d", s->has_prev_swap);

  /* Also test direct ring-id mismatch: even if a stale surface record kept old_ring_id and old_pos
   * while TAIL is paused at a lower value, h5_wait_tail / eglSwapBuffers must NOT wait! */
  uint64_t new_rid = h5_ring_id();
  check("ring-change.new-ring-id", new_rid != 0 && new_rid != st->old_ring_id, "old=%llu new=%llu",
        (unsigned long long)st->old_ring_id, (unsigned long long)new_rid);
  /* Pause worker with tail < old_pos; simulate stale prev_swap pointing to old_pos on old_ring_id. */
  worker_set_paused(1);
  s->prev_swap = st->old_pos;
  s->has_prev_swap = 1;
  s->swap_ring = st->old_ring_id;
  /* Direct h5_wait_tail with old_ring_id must return immediately without hanging. */
  uint64_t t0 = now_ms();
  int ok_wait = h5_wait_tail(st->old_ring_id, st->old_pos);
  check("ring-change.wait-old-ring-no-hang", ok_wait == 1 && (now_ms() - t0) < 100, "ok=%d dt=%llu", ok_wait,
        (unsigned long long)(now_ms() - t0));

  /* Unpause worker and run eglSwapBuffers with the stale old_ring_id still on `s`. */
  worker_set_paused(0);
  /* Pause right after swap check? No: even with worker paused, swap's wait check runs BEFORE h5_begin,
   * and h5_flush only rings bell (doesn't wait), so eglSwapBuffers completes without waiting on old_pos! */
  worker_set_paused(1);
  t0 = now_ms();
  EGLBoolean swapped = eglSwapBuffers(st->dpy, st->surf);
  uint64_t dt = now_ms() - t0;
  worker_set_paused(0);
  check("ring-change.swap-after-new-ring", swapped == EGL_TRUE && dt < 100, "swapped=%d dt=%llu err=0x%x reused_tid=%d",
        swapped, (unsigned long long)dt, eglGetError(), st->same_pthread_t);

  eglMakeCurrent(st->dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  return NULL;
}

static struct wl_egl_window make_wl_win(int *dummy_wl_disp, int w, int h) {
  struct wl_egl_window win = {
      .version = 3,
      .width = w,
      .height = h,
      .surface = (struct wl_surface *)dummy_wl_disp,
  };
  return win;
}

static void test_ring_change(void) {
  int dummy_disp = 1;
  EGLDisplay dpy = eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, &dummy_disp, NULL);
  check("ring-change.init", eglInitialize(dpy, NULL, NULL) == EGL_TRUE, "err=0x%x", eglGetError());
  EGLConfig cfg = NULL;
  EGLint n = 0;
  eglChooseConfig(dpy, NULL, &cfg, 1, &n);
  EGLint ctx_attr[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE};
  EGLContext ctx = eglCreateContext(dpy, cfg, EGL_NO_CONTEXT, ctx_attr);
  struct wl_egl_window win = make_wl_win(&dummy_disp, 320, 240);
  EGLSurface surf = eglCreateWindowSurface(dpy, cfg, (EGLNativeWindowType)&win, NULL);

  struct rc_shared st = {.dpy = dpy, .cfg = cfg, .ctx = ctx, .surf = surf};
  pthread_t t1, t2;
  void *r1 = NULL, *r2 = NULL;
  pthread_create(&t1, NULL, rc_thread1, &st);
  pthread_join(t1, &r1);
  check("ring-change.t1", r1 == NULL && st.old_pos > 4096, "r1=%p pos=%u", r1, st.old_pos);

  pthread_create(&t2, NULL, rc_thread2, &st);
  pthread_join(t2, &r2);
  check("ring-change.t2", r2 == NULL, "r2=%p", r2);

  eglDestroySurface(dpy, surf);
  eglDestroyContext(dpy, ctx);
  h5_close_ring();
}

/* --- test 3: multi-surface alternating swaps + backpressure + 2 GiB jump ------------------------------- */

static void test_multi_surface(void) {
  int dummy_disp = 2;
  EGLDisplay dpy = eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, &dummy_disp, NULL);
  check("multi.init", eglInitialize(dpy, NULL, NULL) == EGL_TRUE, "err=0x%x", eglGetError());
  EGLConfig cfg = NULL;
  EGLint n = 0;
  eglChooseConfig(dpy, NULL, &cfg, 1, &n);
  EGLint ctx_attr[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE};
  EGLContext ctx = eglCreateContext(dpy, cfg, EGL_NO_CONTEXT, ctx_attr);
  struct wl_egl_window w1 = make_wl_win(&dummy_disp, 320, 240);
  struct wl_egl_window w2 = make_wl_win(&dummy_disp, 640, 480);
  EGLSurface s1 = eglCreateWindowSurface(dpy, cfg, (EGLNativeWindowType)&w1, NULL);
  EGLSurface s2 = eglCreateWindowSurface(dpy, cfg, (EGLNativeWindowType)&w2, NULL);
  check("multi.surfaces", s1 != EGL_NO_SURFACE && s2 != EGL_NO_SURFACE, "s1=%p s2=%p", s1, s2);

  /* 3a: swap interval 1 waits for slow GPU worker to consume previous swap (at most 1 frame in flight). */
  eglMakeCurrent(dpy, s1, s1, ctx);
  eglSwapInterval(dpy, 1);
  worker_set_swap_delay(40);
  uint64_t t0 = now_ms();
  check("multi.iv1.swap1", eglSwapBuffers(dpy, s1) == EGL_TRUE, "err=0x%x", eglGetError());
  uint64_t dt1 = now_ms() - t0;
  uint64_t t1 = now_ms();
  check("multi.iv1.swap2", eglSwapBuffers(dpy, s1) == EGL_TRUE, "err=0x%x", eglGetError());
  uint64_t dt2 = now_ms() - t1;
  worker_set_swap_delay(0);
  check("multi.iv1.backpressure", dt1 < 35 && dt2 >= 25, "dt1=%llu dt2=%llu", (unsigned long long)dt1, (unsigned long long)dt2);

  /* 3b: swap interval 0 does NOT wait for slow GPU worker. */
  jump_ring_to(h5_pos()); /* drain prior swap */
  eglSwapInterval(dpy, 0);
  worker_set_swap_delay(50);
  t0 = now_ms();
  EGLBoolean a = eglSwapBuffers(dpy, s1);
  EGLBoolean b = eglSwapBuffers(dpy, s1);
  uint64_t dt0 = now_ms() - t0;
  worker_set_swap_delay(0);
  check("multi.iv0.no-wait", a == EGL_TRUE && b == EGL_TRUE && dt0 < 35, "a=%d b=%d dt=%llu", a, b, (unsigned long long)dt0);
  eglSwapInterval(dpy, 1);

  /* 3c: >2 GiB ring advance on the same surface between two swaps must NOT hang. */
  jump_ring_to(0x00001000u);
  check("multi.2gib.swap1", eglSwapBuffers(dpy, s1) == EGL_TRUE, "err=0x%x", eglGetError());
  uint32_t saved_prev = ((struct surface *)s1)->prev_swap;
  /* Simulate >2 GiB of commands processed on this ring before s1's next swap. */
  jump_ring_to(saved_prev + 0x80001000u);
  t0 = now_ms();
  EGLBoolean after_jump = eglSwapBuffers(dpy, s1);
  check("multi.2gib.swap2-no-hang", after_jump == EGL_TRUE && (now_ms() - t0) < 100, "ok=%d dt=%llu",
        after_jump, (unsigned long long)(now_ms() - t0));

  /* 3d: Alternating swaps across s1 and s2 on the same thread (eglMakeCurrent clears has_prev_swap). */
  uint64_t swaps0 = mw.swaps_decoded;
  for (int i = 0; i < 40; i++) {
    EGLSurface cur = (i & 1) ? s2 : s1;
    if (!eglMakeCurrent(dpy, cur, cur, ctx)) {
      check("multi.alt", 0, "iter %d eglMakeCurrent err=0x%x", i, eglGetError());
      goto cleanup;
    }
    if (((struct surface *)cur)->has_prev_swap != 0) {
      check("multi.alt.clear", 0, "iter %d has_prev_swap not cleared", i);
      goto cleanup;
    }
    emit_dummy_cmd(15);
    if (!eglSwapBuffers(dpy, cur)) {
      check("multi.alt.swap", 0, "iter %d eglSwapBuffers err=0x%x", i, eglGetError());
      goto cleanup;
    }
  }
  jump_ring_to(h5_pos());
  check("multi.alt.done", mw.swaps_decoded >= swaps0 + 40 && !mw.protocol_error, "swaps=%llu err=%d",
        (unsigned long long)(mw.swaps_decoded - swaps0), mw.protocol_error);

cleanup:
  eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  eglDestroySurface(dpy, s2);
  eglDestroySurface(dpy, s1);
  eglDestroyContext(dpy, ctx);
  h5_close_ring();
}

/* --- test 4: ring LOST (pre-lost & mid-wait lost) ------------------------------------------------------- */

static void test_lost(void) {
  int dummy_disp = 3;
  EGLDisplay dpy = eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, &dummy_disp, NULL);
  eglInitialize(dpy, NULL, NULL);
  EGLConfig cfg = NULL;
  EGLint n = 0;
  eglChooseConfig(dpy, NULL, &cfg, 1, &n);
  EGLint ctx_attr[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE};
  EGLContext ctx = eglCreateContext(dpy, cfg, EGL_NO_CONTEXT, ctx_attr);
  struct wl_egl_window w1 = make_wl_win(&dummy_disp, 128, 128);
  EGLSurface s1 = eglCreateWindowSurface(dpy, cfg, (EGLNativeWindowType)&w1, NULL);
  eglMakeCurrent(dpy, s1, s1, ctx);
  eglSwapBuffers(dpy, s1);
  uint64_t rid = h5_ring_id();

  /* 4a: Mid-wait LOST (worker paused so h5_wait_tail blocks in sleep_on, helper thread marks LOST). */
  worker_set_paused(1);
  emit_dummy_cmd(3);
  uint32_t target = h5_pos();
  async_op.h = ring->h;
  async_op.delay_ms = 25;
  async_op.mark_lost = 1;
  pthread_t t;
  pthread_create(&t, NULL, async_tail_thread, NULL);
  uint64_t t0 = now_ms();
  int ok_mid = h5_wait_tail(rid, target);
  uint64_t dt = now_ms() - t0;
  pthread_join(t, NULL);
  check("lost.mid-wait", ok_mid == 0 && dt >= 15 && dt < 500, "ok=%d dt=%llu", ok_mid, (unsigned long long)dt);

  /* 4b: Already LOST before h5_wait_tail and eglSwapBuffers -> returns 0 / EGL_CONTEXT_LOST immediately. */
  t0 = now_ms();
  int ok_pre = h5_wait_tail(rid, target);
  check("lost.pre-wait", ok_pre == 0 && (now_ms() - t0) < 50, "ok=%d", ok_pre);

  t0 = now_ms();
  EGLBoolean sw = eglSwapBuffers(dpy, s1);
  EGLint err = eglGetError();
  check("lost.swap-fails", sw == EGL_FALSE && err == EGL_CONTEXT_LOST && (now_ms() - t0) < 50,
        "sw=%d err=0x%x", sw, err);

  worker_set_paused(0);
  /* Release EGL state without touching lost ring. */
  current = NULL;
  current_draw = NULL;
  h5_current = NULL;
  h5_close_ring();
  free(s1);
  free(ctx);
}

/* --- test 5: multi-surface alternating swaps wraparound stress test ------------------------------------- */

static void test_stress_wrap(void) {
  int dummy_disp = 4;
  EGLDisplay dpy = eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, &dummy_disp, NULL);
  eglInitialize(dpy, NULL, NULL);
  EGLConfig cfg = NULL;
  EGLint n = 0;
  eglChooseConfig(dpy, NULL, &cfg, 1, &n);
  EGLint ctx_attr[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE};
  EGLContext ctx = eglCreateContext(dpy, cfg, EGL_NO_CONTEXT, ctx_attr);
  struct wl_egl_window w1 = make_wl_win(&dummy_disp, 640, 360);
  struct wl_egl_window w2 = make_wl_win(&dummy_disp, 320, 180);
  EGLSurface s1 = eglCreateWindowSurface(dpy, cfg, (EGLNativeWindowType)&w1, NULL);
  EGLSurface s2 = eglCreateWindowSurface(dpy, cfg, (EGLNativeWindowType)&w2, NULL);
  eglMakeCurrent(dpy, s1, s1, ctx);

  /* Start 128 KiB below 2^32 (0xFFFE0000) and pump >800 KiB of commands + alternating & consecutive swaps
   * right across 0xFFFFFFFF -> 0x00000000! */
  jump_ring_to(0xfffe0000u);
  uint64_t swaps0 = mw.swaps_decoded;
  uint64_t total_swaps = 0;
  uint64_t t0 = now_ms();
  int wrapped = 0;
  for (int i = 0; i < 200; i++) {
    EGLSurface cur = ((i / 3) & 1) ? s2 : s1;
    if (cur != current_draw) {
      if (!eglMakeCurrent(dpy, cur, cur, ctx)) {
        check("stress.wrap32.mc", 0, "iter %d err=0x%x", i, eglGetError());
        goto done;
      }
    }
    /* ~4 KiB per frame (16 commands * 256 B) */
    for (int k = 0; k < 16; k++) emit_dummy_cmd(63);
    if (!eglSwapBuffers(dpy, cur)) {
      check("stress.wrap32.swap", 0, "iter %d err=0x%x", i, eglGetError());
      goto done;
    }
    total_swaps++;
    if (h5_pos() < 0x10000000u) wrapped = 1;
  }
  uint32_t end_pos32 = h5_pos();
  uint64_t dt32 = now_ms() - t0;
  check("stress.wrap32", wrapped && end_pos32 > 0x00050000u && end_pos32 < 0x10000000u && !mw.protocol_error,
        "wrapped=%d end_pos=0x%08x err=%d dt=%llums", wrapped, end_pos32, mw.protocol_error, (unsigned long long)dt32);

  /* Also cross the signed 2^31 boundary (0x7FFE0000 -> 0x80040000+). */
  jump_ring_to(0x7ffe0000u);
  int crossed31 = 0;
  uint64_t t1 = now_ms();
  for (int i = 0; i < 100; i++) {
    EGLSurface cur = ((i / 2) & 1) ? s2 : s1;
    if (cur != current_draw && !eglMakeCurrent(dpy, cur, cur, ctx)) {
      check("stress.wrap31.mc", 0, "iter %d err=0x%x", i, eglGetError());
      goto done;
    }
    for (int k = 0; k < 16; k++) emit_dummy_cmd(63);
    if (!eglSwapBuffers(dpy, cur)) {
      check("stress.wrap31.swap", 0, "iter %d err=0x%x", i, eglGetError());
      goto done;
    }
    total_swaps++;
    if (h5_pos() >= 0x80000000u) crossed31 = 1;
  }
  jump_ring_to(h5_pos());
  uint32_t end_pos31 = h5_pos();
  uint64_t dt31 = now_ms() - t1;
  check("stress.wrap31", crossed31 && end_pos31 > 0x80020000u && mw.swaps_decoded == swaps0 + total_swaps && !mw.protocol_error,
        "crossed=%d end_pos=0x%08x swaps=%llu/%llu err=%d dt=%llums", crossed31, end_pos31,
        (unsigned long long)(mw.swaps_decoded - swaps0), (unsigned long long)total_swaps, mw.protocol_error, (unsigned long long)dt31);

done:
  eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  eglDestroySurface(dpy, s2);
  eglDestroySurface(dpy, s1);
  eglDestroyContext(dpy, ctx);
  h5_close_ring();
}

int main(int argc, char **argv) {
  const char *mode = argc > 1 ? argv[1] : "all";
  if (!strcmp(mode, "all") || !strcmp(mode, "window")) test_window();
  if (!strcmp(mode, "all") || !strcmp(mode, "ring-change")) test_ring_change();
  if (!strcmp(mode, "all") || !strcmp(mode, "multi-surface")) test_multi_surface();
  if (!strcmp(mode, "all") || !strcmp(mode, "lost")) test_lost();
  if (!strcmp(mode, "all") || !strcmp(mode, "stress-wrap")) test_stress_wrap();

  pthread_mutex_lock(&mw.mu);
  mw.stop = 1;
  pthread_cond_broadcast(&mw.cv);
  pthread_mutex_unlock(&mw.mu);
  if (mw.started) pthread_join(mw.tid, NULL);

  printf("checks %d failed %d\n", checks, failed);
  return failed ? 1 : 0;
}
