/*
 * h5box's libwebgpu (docs/webgpu.md): webgpu.h's core on the browser's WebGPU, through the process's GPU worker
 * (src/gpu/webgpu.ts). Objects are named here (an id each, one count for objects and futures); most calls only put
 * their command in the thread's ring (wgpu-gen.h, generated from webgpu.yml); what the program asks of an object
 * (sizes, formats, limits) the library answers from what it kept. Futures are answered in the process's event ring:
 * the library reads it in wgpuInstanceWaitAny (which waits on it, with a timeout: the futex system call, no Asyncify),
 * wgpuInstanceProcessEvents, and in wgpuQueueSubmit and wgpuSurfacePresent for spontaneous callbacks.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#include "h5wgpu.h"
/* The generated half: ops, tables, encoders, the functions that only put their command. */
#include "wgpu-gen.h"

/* --- the process's state -------------------------------------------------------------------------------------- */

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static uint32_t next_id;
/* Connected: 1, or -1 with the reason; 0 before the first instance. */
static int connected;
static char why[160];
/* Bitmask of WGPUWGSLLanguageFeatureName values supported by the browser (from the instance handshake). */
static uint32_t wgsl_features_mask;

uint32_t h5w_new_id(void) { return __atomic_add_fetch(&next_id, 1, __ATOMIC_RELAXED); }
int h5w_connected(void) { return connected > 0; }
const char *h5w_why_not(void) { return why; }
const struct h5w_wl_ops *h5w_wl;

/* The event ring: the worker's answers (src/gpu/ring.ts's layout, written by the worker). */
static struct {
  volatile uint32_t *h;
  uint32_t *data;
  uint32_t size;
  uint32_t tail;
} ev;

static uint32_t load(volatile uint32_t *p) { return __atomic_load_n(p, __ATOMIC_ACQUIRE); }

/* --- the objects that keep something -------------------------------------------------------------------------- */

struct info {
  WGPUStringView strings[4]; /* vendor, architecture, device, description: each its own allocation */
  WGPUAdapterType type;
  uint32_t subgroup_min, subgroup_max;
  WGPUFeatureName *features;
  size_t nfeatures;
  WGPULimits limits;
  WGPUTextureFormat preferred;
};

struct adapter {
  struct h5w_object o;
  struct info info;
};

struct device {
  struct h5w_object o;
  struct info info;
  struct h5w_object *queue;
  uint32_t lost;
  WGPUUncapturedErrorCallbackInfo uncaptured;
  struct device *next;
};
static struct device *devices;

struct buffer {
  struct h5w_object o;
  uint64_t size;
  WGPUBufferUsage usage;
  WGPUBufferMapState state;
  WGPUMapMode mode;
  size_t map_offset, map_size;
  uint8_t *copy;
  size_t copy_size;
};

struct texture {
  struct h5w_object o;
  uint32_t width, height, depth, mips, samples;
  WGPUTextureDimension dimension;
  WGPUTextureFormat format;
  WGPUTextureUsage usage;
  WGPUTextureViewDimension binding_view;
};

struct query_set {
  struct h5w_object o;
  WGPUQueryType type;
  uint32_t count;
};

struct instance {
  struct h5w_object o;
  int timed;
};

/* The most futures a timed wgpuInstanceWaitAny waits on (wgpuGetInstanceLimits). */
#define TIMED_WAIT_ANY_MAX 64

/* --- futures ---------------------------------------------------------------------------------------------------- */

enum { F_ADAPTER, F_DEVICE, F_LOST, F_MAP, F_POP, F_WORK, F_RENDER, F_COMPUTE, F_COMPILATION };

struct future {
  uint32_t id;
  int kind;
  int done;
  WGPUCallbackMode mode;
  void (*callback)(void);
  void *ud1, *ud2;
  uint32_t status, a;
  char *message;
  size_t mlen;
  /* What it is for: the adapter, device or pipeline it makes, the buffer it maps, the device it tells of. */
  struct h5w_object *object;
  WGPUCompilationMessage *messages;
  size_t nmessages;
  struct future *next;
};
static struct future *futures;

static struct future *new_future(int kind, WGPUCallbackMode mode, void (*callback)(void), void *ud1, void *ud2) {
  struct future *f = calloc(1, sizeof *f);
  if (!f) return NULL;
  f->id = h5w_new_id();
  f->kind = kind;
  f->mode = mode;
  f->callback = callback;
  f->ud1 = ud1;
  f->ud2 = ud2;
  pthread_mutex_lock(&lock);
  f->next = futures;
  futures = f;
  pthread_mutex_unlock(&lock);
  return f;
}

static struct future *find_future(uint32_t id) {
  for (struct future *f = futures; f; f = f->next)
    if (f->id == id) return f;
  return NULL;
}

/* Takes `f` out of the table (lock held): its callback is called next, then it goes. */
static void unlink_future(struct future *f) {
  for (struct future **p = &futures; *p; p = &(*p)->next)
    if (*p == f) {
      *p = f->next;
      return;
    }
}

static void set_message(struct future *f, const char *s, size_t n) {
  free(f->message);
  f->message = malloc(n + 1);
  if (f->message) {
    memcpy(f->message, s, n);
    f->message[n] = 0;
  }
  f->mlen = f->message ? n : 0;
}

static void free_info(struct info *in) {
  for (int i = 0; i < 4; i++) free((void *)in->strings[i].data);
  free(in->features);
  memset(in, 0, sizeof *in);
}

/* Calls `f`'s callback, then lets it go (it is out of the table). */
static void deliver(struct future *f) {
  WGPUStringView m = {f->message ? f->message : "", f->mlen};
  void *u1 = f->ud1, *u2 = f->ud2;
  switch (f->kind) {
    case F_ADAPTER: {
      WGPUAdapter a = f->status == WGPURequestAdapterStatus_Success ? (WGPUAdapter)f->object : NULL;
      if (!a && f->object) h5w_release(f->object);
      if (f->callback) ((WGPURequestAdapterCallback)f->callback)((WGPURequestAdapterStatus)f->status, a, m, u1, u2);
      break;
    }
    case F_DEVICE: {
      WGPUDevice d = f->status == WGPURequestDeviceStatus_Success ? (WGPUDevice)f->object : NULL;
      if (!d && f->object) h5w_release(f->object);
      if (f->callback) ((WGPURequestDeviceCallback)f->callback)((WGPURequestDeviceStatus)f->status, d, m, u1, u2);
      break;
    }
    case F_LOST: {
      WGPUDevice d = (WGPUDevice)f->object;
      if (f->callback) ((WGPUDeviceLostCallback)f->callback)(d ? &d : NULL, (WGPUDeviceLostReason)f->status, m, u1, u2);
      break;
    }
    case F_MAP:
      if (f->callback) ((WGPUBufferMapCallback)f->callback)((WGPUMapAsyncStatus)f->status, m, u1, u2);
      h5w_release(f->object);
      break;
    case F_POP:
      if (f->callback) ((WGPUPopErrorScopeCallback)f->callback)((WGPUPopErrorScopeStatus)f->status, (WGPUErrorType)f->a, m, u1, u2);
      break;
    case F_WORK:
      if (f->callback) ((WGPUQueueWorkDoneCallback)f->callback)((WGPUQueueWorkDoneStatus)f->status, m, u1, u2);
      break;
    case F_RENDER: {
      WGPURenderPipeline p = f->status == WGPUCreatePipelineAsyncStatus_Success ? (WGPURenderPipeline)f->object : NULL;
      if (!p) h5w_release(f->object);
      if (f->callback) ((WGPUCreateRenderPipelineAsyncCallback)f->callback)((WGPUCreatePipelineAsyncStatus)f->status, p, m, u1, u2);
      break;
    }
    case F_COMPUTE: {
      WGPUComputePipeline p = f->status == WGPUCreatePipelineAsyncStatus_Success ? (WGPUComputePipeline)f->object : NULL;
      if (!p) h5w_release(f->object);
      if (f->callback) ((WGPUCreateComputePipelineAsyncCallback)f->callback)((WGPUCreatePipelineAsyncStatus)f->status, p, m, u1, u2);
      break;
    }
    case F_COMPILATION: {
      WGPUCompilationInfo info = {NULL, f->nmessages, f->messages};
      if (f->callback) ((WGPUCompilationInfoCallback)f->callback)((WGPUCompilationInfoRequestStatus)f->status, &info, u1, u2);
      for (size_t i = 0; i < f->nmessages; i++) free((void *)f->messages[i].message.data);
      free(f->messages);
      break;
    }
  }
  free(f->message);
  free(f);
}

/* --- the event ring ------------------------------------------------------------------------------------------ */

/* Reads words and strings of an event's data (webgpu.ts's Payload). */
struct rd {
  const uint32_t *w;
  size_t n, at;
  int bad;
};

static uint32_t rd_word(struct rd *r) {
  if (r->at >= r->n) {
    r->bad = 1;
    return 0;
  }
  return r->w[r->at++];
}

/* A string of the data, its own allocation (NULL with `bad` set if it does not fit). */
static char *rd_string(struct rd *r, size_t *len) {
  uint32_t n = rd_word(r);
  size_t words = ((size_t)n + 3) / 4;
  if (r->bad || words > r->n - r->at) {
    r->bad = 1;
    *len = 0;
    return NULL;
  }
  char *s = malloc((size_t)n + 1);
  if (s) {
    memcpy(s, &r->w[r->at], n);
    s[n] = 0;
  }
  r->at += words;
  *len = s ? n : 0;
  return s;
}

static void rd_info(struct rd *r, struct info *in);

/* A future's event: [future, status, a, b] + data (the message, then its method's). Lock held. */
static void future_event(const uint32_t *w, uint32_t words) {
  if (words < 4) return;
  struct future *f = find_future(w[0]);
  if (!f || f->done) return;
  struct rd r = {w + 4, words - 4, 0, 0};
  size_t n;
  char *msg = rd_string(&r, &n);
  free(f->message);
  f->message = msg;
  f->mlen = n;
  f->status = w[1];
  f->a = w[2];
  switch (f->kind) {
    case F_ADAPTER:
      if (f->status == WGPURequestAdapterStatus_Success) rd_info(&r, &((struct adapter *)f->object)->info);
      break;
    case F_DEVICE:
      if (f->status == WGPURequestDeviceStatus_Success) {
        struct device *d = (struct device *)f->object;
        rd_info(&r, &d->info);
        d->next = devices;
        devices = d;
      }
      break;
    case F_MAP: {
      struct buffer *b = (struct buffer *)f->object;
      if (b->state == WGPUBufferMapState_Pending) b->state = f->status == WGPUMapAsyncStatus_Success ? WGPUBufferMapState_Mapped : WGPUBufferMapState_Unmapped;
      break;
    }
    case F_COMPILATION: {
      uint32_t count = rd_word(&r);
      f->messages = count <= r.n ? calloc(count ? count : 1, sizeof *f->messages) : NULL;
      for (uint32_t i = 0; f->messages && i < count && !r.bad; i++) {
        WGPUCompilationMessage *m = &f->messages[i];
        size_t len;
        m->message.data = rd_string(&r, &len);
        m->message.length = len;
        m->type = (WGPUCompilationMessageType)rd_word(&r);
        uint64_t v[4];
        for (int k = 0; k < 4; k++) {
          v[k] = rd_word(&r);
          v[k] |= (uint64_t)rd_word(&r) << 32;
        }
        m->lineNum = v[0], m->linePos = v[1], m->offset = v[2], m->length = v[3];
        f->nmessages = i + 1;
      }
      break;
    }
  }
  f->done = 1;
}

/* An uncaptured error to report once the lock is let go. */
struct error {
  WGPUUncapturedErrorCallbackInfo cb;
  WGPUDevice device;
  WGPUErrorType type;
  char *message;
  size_t mlen;
};

/* Reads the events there are (lock held): futures done; the uncaptured errors into `errors` (at most `room`). */
static int read_events(struct error *errors, int room) {
  int nerr = 0;
  if (!ev.h) return 0;
  uint32_t head = load(&ev.h[H5_W_HEAD]);
  while (ev.tail != head) {
    uint32_t off = ev.tail & (ev.size - 1);
    uint32_t hw = ev.data[off / 4];
    uint32_t op = hw & 0xffff, words = hw >> 16;
    if (op == H5_RING_PAD) {
      ev.tail += ev.size - off;
      continue;
    }
    if (!words || off + words * 4 > ev.size) break; /* not the worker's: stop reading it */
    const uint32_t *w = &ev.data[off / 4 + 1];
    if (op == H5W_EVENT_future) future_event(w, words - 1);
    else if (op == H5W_EVENT_error && words >= 3 && nerr < room) {
      for (struct device *d = devices; d; d = d->next) {
        if (d->o.id != w[0] || !d->uncaptured.callback) continue;
        struct rd r = {w + 2, words - 3, 0, 0};
        struct error *e = &errors[nerr++];
        e->cb = d->uncaptured;
        e->device = (WGPUDevice)d;
        e->type = (WGPUErrorType)w[1];
        e->message = rd_string(&r, &e->mlen);
        break;
      }
    }
    ev.tail += words * 4;
  }
  __atomic_store_n(&ev.h[H5_W_TAIL], ev.tail, __ATOMIC_RELEASE);
  __builtin_wasm_memory_atomic_notify((int *)&ev.h[H5_W_TAIL], 1);
  return nerr;
}

/* Reads the events, and calls the callbacks that may be called now: spontaneous ones, and with `process_events`
 * those of wgpuInstanceProcessEvents; the uncaptured errors. */
static void pump(int process_events) {
  struct error errors[16];
  struct future *ready = NULL;
  pthread_mutex_lock(&lock);
  int nerr = read_events(errors, 16);
  for (struct future **p = &futures; *p;) {
    struct future *f = *p;
    int now = f->done && (f->mode == WGPUCallbackMode_AllowSpontaneous || (process_events && f->mode == WGPUCallbackMode_AllowProcessEvents));
    if (!now) {
      p = &f->next;
      continue;
    }
    *p = f->next;
    f->next = ready;
    ready = f;
  }
  pthread_mutex_unlock(&lock);
  for (int i = 0; i < nerr; i++) {
    struct error *e = &errors[i];
    WGPUStringView m = {e->message ? e->message : "", e->mlen};
    e->cb.callback(&e->device, e->type, m, e->cb.userdata1, e->cb.userdata2);
    free(e->message);
  }
  /* In the order they were asked for (the table is newest first, `ready` reversed it). */
  while (ready) {
    struct future *f = ready;
    ready = f->next;
    deliver(f);
  }
}

/* --- objects ---------------------------------------------------------------------------------------------- */

struct h5w_object *h5w_make(int type, size_t size) {
  struct h5w_object *o = calloc(1, size);
  if (!o) return NULL;
  o->id = h5w_new_id();
  o->refs = 1;
  o->type = (uint32_t)type;
  return o;
}

void h5w_add_ref(struct h5w_object *o) {
  if (o) __atomic_add_fetch(&o->refs, 1, __ATOMIC_RELAXED);
}


void h5w_release(struct h5w_object *o) {
  if (!o || __atomic_sub_fetch(&o->refs, 1, __ATOMIC_ACQ_REL)) return;
  if (connected > 0) {
    uint32_t *w = h5_begin(H5W_OP_release, 1, 0);
    if (w) {
      w[0] = o->id;
      h5_end();
    }
  }
  switch (o->type) {
    case H5W_T_buffer:
      free(((struct buffer *)o)->copy);
      break;
    case H5W_T_adapter:
      free_info(&((struct adapter *)o)->info);
      break;
    case H5W_T_device: {
      struct device *d = (struct device *)o;
      pthread_mutex_lock(&lock);
      for (struct device **p = &devices; *p; p = &(*p)->next)
        if (*p == d) {
          *p = d->next;
          break;
        }
      /* Its lost callback is told it is gone (webgpu.h: the device is NULL then). */
      struct future *f = find_future(d->lost);
      if (f) f->object = NULL;
      pthread_mutex_unlock(&lock);
      h5w_release(d->queue);
      free_info(&d->info);
      break;
    }
    case H5W_T_surface:
      if (h5w_wl) h5w_wl->destroy((struct h5w_surface *)o);
      break;
  }
  free(o);
}

/* --- streams --------------------------------------------------------------------------------------------- */

static _Thread_local struct h5w_buf stream;

struct h5w_buf *h5w_stream(void) {
  stream.n = 0;
  stream.failed = 0;
  return &stream;
}

static int grow(struct h5w_buf *b, size_t words) {
  if (b->n + words <= b->cap) return 1;
  size_t cap = b->cap ? b->cap : 256;
  while (cap < b->n + words) cap *= 2;
  uint32_t *w = realloc(b->w, cap * 4);
  if (!w) {
    b->failed = 1;
    return 0;
  }
  b->w = w;
  b->cap = cap;
  return 1;
}

void h5w_word(struct h5w_buf *b, uint32_t w) {
  if (grow(b, 1)) b->w[b->n++] = w;
}

static void put_bytes(struct h5w_buf *b, const void *p, size_t n) {
  size_t words = (n + 3) / 4;
  if (!grow(b, words)) return;
  if (words) b->w[b->n + words - 1] = 0;
  if (n) memcpy(&b->w[b->n], p, n);
  b->n += words;
}

static void put_string(struct h5w_buf *b, WGPUStringView s, int nullable) {
  if (!s.data) {
    h5w_word(b, nullable ? 0xffffffffu : 0);
    return;
  }
  size_t n = s.length == WGPU_STRLEN ? strlen(s.data) : s.length;
  h5w_word(b, (uint32_t)n);
  put_bytes(b, s.data, n);
}

static void put_struct(struct h5w_buf *b, int s, const void *p);

void h5w_put_value(struct h5w_buf *b, int kind, int ref, const void *p) {
  uint32_t v[2];
  switch (kind) {
    case H5W_K_U32:
    case H5W_K_I32:
    case H5W_K_F32:
    case H5W_K_BOOL:
    case H5W_K_ENUM:
      memcpy(v, p, 4);
      h5w_word(b, v[0]);
      return;
    case H5W_K_U16: {
      uint16_t u;
      memcpy(&u, p, 2);
      h5w_word(b, u);
      return;
    }
    case H5W_K_USIZE: {
      size_t z;
      memcpy(&z, p, sizeof z);
      h5w_word(b, z == SIZE_MAX ? 0xffffffffu : (uint32_t)z);
      return;
    }
    case H5W_K_U64:
    case H5W_K_F64:
      memcpy(v, p, 8);
      h5w_word(b, v[0]);
      h5w_word(b, v[1]);
      return;
    case H5W_K_FLAGS:
      memcpy(v, p, 8);
      h5w_word(b, v[0]);
      return;
    case H5W_K_OBJECT: {
      const void *o;
      memcpy(&o, p, sizeof o);
      h5w_word(b, h5w_id(o));
      return;
    }
    case H5W_K_STRING:
    case H5W_K_NSTRING: {
      WGPUStringView s;
      memcpy(&s, p, sizeof s);
      put_string(b, s, kind == H5W_K_NSTRING);
      return;
    }
    case H5W_K_STRUCT:
      put_struct(b, ref, p);
      return;
    case H5W_K_PTR:
      h5w_word(b, p ? 1 : 0);
      if (p) put_struct(b, ref, p);
      return;
    default:
      return;
  }
}

/* An element's size in an array of kind `elem`. */
static size_t stride(int elem, int ref) {
  switch (elem) {
    case H5W_K_STRUCT:
      return h5w_structs[ref].size;
    case H5W_K_U16:
      return 2;
    case H5W_K_U64:
    case H5W_K_F64:
    case H5W_K_FLAGS:
      return 8;
    case H5W_K_STRING:
    case H5W_K_NSTRING:
      return sizeof(WGPUStringView);
    default:
      return 4;
  }
}

void h5w_put_array(struct h5w_buf *b, int elem, int ref, const void *p, size_t count) {
  if (!p) count = 0;
  h5w_word(b, (uint32_t)count);
  size_t sz = stride(elem, ref);
  for (size_t i = 0; i < count; i++) {
    const char *e = (const char *)p + i * sz;
    if (elem == H5W_K_STRUCT) put_struct(b, ref, e);
    else h5w_put_value(b, elem, ref, e);
  }
}

static void put_struct(struct h5w_buf *b, int s, const void *p) {
  const char *base = p;
  for (const struct h5w_member *m = h5w_structs[s].members; m->kind != H5W_K_END; m++) {
    const char *at = base + m->offset;
    if (m->kind == H5W_K_ARRAY) {
      size_t count;
      const void *q;
      memcpy(&count, base + m->count, sizeof count);
      memcpy(&q, at, sizeof q);
      h5w_put_array(b, m->elem, m->ref, q, count);
    } else if (m->kind == H5W_K_PTR) {
      const void *q;
      memcpy(&q, at, sizeof q);
      h5w_put_value(b, H5W_K_PTR, m->ref, q);
    } else if (m->kind == H5W_K_CHAIN) {
      /* Each struct of the chain the tables know: its sType, its members; then 0. */
      const WGPUChainedStruct *c;
      memcpy(&c, at, sizeof c);
      for (; c; c = c->next) {
        for (int k = 0; k < H5W_STRUCTS; k++) {
          if (h5w_structs[k].sType != (uint32_t)c->sType) continue;
          h5w_word(b, (uint32_t)c->sType);
          put_struct(b, k, c);
          break;
        }
      }
      h5w_word(b, 0);
    } else h5w_put_value(b, m->kind, m->ref, at);
  }
}

void h5w_send(int op, int nwords, const uint32_t *words, struct h5w_buf *b) {
  if (b->failed) {
    fprintf(stderr, "libwebgpu: out of memory for a command: not carried out\n");
    return;
  }
  h5_data_cmd(op, nwords, words, b->n ? b->w : NULL, b->n * 4);
}

/* --- the instance ---------------------------------------------------------------------------------------- */

static void forked(void) {
  connected = 0;
  wgsl_features_mask = 0;
  ev.h = NULL;
  futures = NULL;
  devices = NULL;
  pthread_mutex_init(&lock, NULL);
}

/* Connects to the process's GPU worker for WebGPU (once): the event ring, the versions checked. */
static void connect_once(uint32_t instance) {
  if (connected) {
    if (connected > 0) {
      /* Another instance: the worker hears of it (the ring is the one it has). */
      uint32_t *w = h5_begin(H5W_OP_instance, 3, 0);
      if (w) {
        w[0] = instance, w[1] = H5W_VERSION, w[2] = (uint32_t)(uintptr_t)ev.h;
        h5_end();
        h5_wait();
      }
    }
    return;
  }
  pthread_atfork(NULL, NULL, forked);
  if (!h5_connect_as(H5_GPU_API_WEBGPU)) {
    snprintf(why, sizeof why, "no GPU here (/dev/gpu: %s): WebGPU needs a browser page with WebGPU in workers", strerror(errno));
    connected = -1;
    fprintf(stderr, "libwebgpu: %s\n", why);
    return;
  }
  void *mem = NULL;
  if (posix_memalign(&mem, H5_RING_HEADER_BYTES, H5_RING_HEADER_BYTES + H5W_EVENT_RING_BYTES)) {
    snprintf(why, sizeof why, "out of memory for the event ring");
    connected = -1;
    return;
  }
  memset(mem, 0, H5_RING_HEADER_BYTES);
  ev.h = mem;
  ev.data = (uint32_t *)((char *)mem + H5_RING_HEADER_BYTES);
  ev.size = H5W_EVENT_RING_BYTES;
  ev.tail = 0;
  ev.h[H5_W_SIZE] = H5W_EVENT_RING_BYTES;
  ev.h[H5_W_MAGIC] = H5_RING_MAGIC;
  ev.h[H5_W_VERSION] = H5_RING_VERSION;
  uint32_t *w = h5_begin(H5W_OP_instance, 3, 0);
  const uint32_t *answer = NULL;
  if (w) {
    w[0] = instance, w[1] = H5W_VERSION, w[2] = (uint32_t)(uintptr_t)mem;
    h5_end();
    answer = h5_wait();
  }
  if (!answer || answer[0] != 1) {
    if (answer) snprintf(why, sizeof why, "the GPU worker's WebGPU is of version %u, this libwebgpu's %u: rebuild the program", answer[1], H5W_VERSION);
    else snprintf(why, sizeof why, "the GPU worker went");
    fprintf(stderr, "libwebgpu: %s\n", why);
    connected = -1;
    return;
  }
  wgsl_features_mask = answer[2];
  connected = 1;
}

WGPU_EXPORT WGPUInstance wgpuCreateInstance(WGPUInstanceDescriptor const *descriptor) {
  int timed = 0;
  if (descriptor) {
    for (size_t i = 0; i < descriptor->requiredFeatureCount; i++) {
      WGPUInstanceFeatureName f = descriptor->requiredFeatures[i];
      if (f == WGPUInstanceFeatureName_TimedWaitAny) timed = 1;
      else return NULL; /* SPIR-V, several devices an adapter: not WebGPU's */
    }
    if (descriptor->requiredLimits && descriptor->requiredLimits->timedWaitAnyMaxCount > TIMED_WAIT_ANY_MAX) return NULL;
  }
  struct instance *in = (struct instance *)h5w_make(H5W_T_instance, sizeof *in);
  if (!in) return NULL;
  in->timed = timed;
  connect_once(in->o.id);
  return (WGPUInstance)in;
}

WGPU_EXPORT void wgpuGetInstanceFeatures(WGPUSupportedInstanceFeatures *features) {
  WGPUInstanceFeatureName *f = malloc(sizeof *f);
  if (f) *f = WGPUInstanceFeatureName_TimedWaitAny;
  features->featureCount = f ? 1 : 0;
  features->features = f;
}

WGPU_EXPORT WGPUStatus wgpuGetInstanceLimits(WGPUInstanceLimits *limits) {
  if (!limits) return WGPUStatus_Error;
  limits->timedWaitAnyMaxCount = TIMED_WAIT_ANY_MAX;
  return WGPUStatus_Success;
}

WGPU_EXPORT WGPUBool wgpuHasInstanceFeature(WGPUInstanceFeatureName feature) { return feature == WGPUInstanceFeatureName_TimedWaitAny; }

WGPU_EXPORT void wgpuSupportedInstanceFeaturesFreeMembers(WGPUSupportedInstanceFeatures f) { free((void *)f.features); }

/* The WGSL language features reported by the browser during the instance handshake. */
WGPU_EXPORT void wgpuInstanceGetWGSLLanguageFeatures(WGPUInstance instance, WGPUSupportedWGSLLanguageFeatures *features) {
  (void)instance;
  uint32_t mask = connected > 0 ? wgsl_features_mask : 0;
  size_t n = 0;
  for (uint32_t i = 1; i < 32; i++)
    if ((mask >> i) & 1u) n++;
  WGPUWGSLLanguageFeatureName *f = n ? malloc(n * sizeof *f) : NULL;
  size_t k = 0;
  for (uint32_t i = 1; f && i < 32; i++)
    if ((mask >> i) & 1u) f[k++] = (WGPUWGSLLanguageFeatureName)i;
  features->featureCount = f ? n : 0;
  features->features = f;
}

WGPU_EXPORT WGPUBool wgpuInstanceHasWGSLLanguageFeature(WGPUInstance instance, WGPUWGSLLanguageFeatureName feature) {
  (void)instance;
  uint32_t idx = (uint32_t)feature;
  return connected > 0 && idx > 0 && idx < 32 && ((wgsl_features_mask >> idx) & 1u);
}

WGPU_EXPORT void wgpuSupportedWGSLLanguageFeaturesFreeMembers(WGPUSupportedWGSLLanguageFeatures f) { free((void *)f.features); }

WGPU_EXPORT void wgpuInstanceProcessEvents(WGPUInstance instance) {
  (void)instance;
  h5_flush();
  pump(1);
}

static uint64_t now_ns(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (uint64_t)t.tv_sec * 1000000000u + (uint64_t)t.tv_nsec;
}

WGPU_EXPORT WGPUWaitStatus wgpuInstanceWaitAny(WGPUInstance instance, size_t futureCount, WGPUFutureWaitInfo *infos, uint64_t timeoutNS) {
  struct instance *in = (struct instance *)instance;
  if (timeoutNS > 0 && (!in || !in->timed || futureCount > TIMED_WAIT_ANY_MAX)) return WGPUWaitStatus_Error;
  if (!futureCount) return WGPUWaitStatus_Success;
  h5_flush();
  uint64_t end = timeoutNS > UINT64_MAX - now_ns() ? UINT64_MAX : now_ns() + timeoutNS;
  for (;;) {
    /* The bell before reading: an event after it rings it again, and the wait below does not sleep through it. */
    uint32_t bell = ev.h ? load(&ev.h[H5_W_BELL]) : 0;
    pump(0);
    struct future *ready = NULL;
    int any = 0;
    pthread_mutex_lock(&lock);
    for (size_t i = 0; i < futureCount; i++) {
      struct future *f = find_future((uint32_t)infos[i].future.id);
      /* Not there: its callback was called already (ids are never used again). */
      if (f && !f->done) continue;
      infos[i].completed = 1;
      any = 1;
      if (f) {
        unlink_future(f);
        f->next = ready;
        ready = f;
      }
    }
    pthread_mutex_unlock(&lock);
    while (ready) {
      struct future *f = ready;
      ready = f->next;
      deliver(f);
    }
    if (any) return WGPUWaitStatus_Success;
    /* The worker will answer nothing more: this thread's ring was given up, or any ring with WebGPU's commands (whichever
     * thread's: what it held after the bad command is never read), or the worker went (the event ring is lost then). */
    if (h5_lost() || (ev.h && load(&ev.h[H5_W_STATE]) != H5_RING_STATE_OK)) return WGPUWaitStatus_Error;
    uint64_t now = now_ns();
    if (!timeoutNS || now >= end || !ev.h) return WGPUWaitStatus_TimedOut;
    if (h5_spin_on(&ev.h[H5_W_BELL], bell)) continue;
    /* A signal or the bell ends the sleep: look again. */
    h5_sleep_on(&ev.h[H5_W_BELL], bell, end - now < 100000000u ? end - now : 100000000u);
  }
}

WGPU_EXPORT WGPUFuture wgpuInstanceRequestAdapter(WGPUInstance instance, WGPURequestAdapterOptions const *options, WGPURequestAdapterCallbackInfo info) {
  struct future *f = new_future(F_ADAPTER, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  struct adapter *a = (struct adapter *)h5w_make(H5W_T_adapter, sizeof *a);
  f->object = &a->o;
  pthread_mutex_lock(&lock);
  if (connected <= 0 || !a) {
    set_message(f, a ? why : "out of memory", strlen(a ? why : "out of memory"));
    f->status = WGPURequestAdapterStatus_Unavailable;
    f->done = 1;
  }
  pthread_mutex_unlock(&lock);
  if (!f->done) {
    h5w_put_instance_request_adapter(instance, a->o.id, f->id, options);
    h5_flush();
  }
  return (WGPUFuture){f->id};
}

/* --- adapters and devices ---------------------------------------------------------------------------------- */

/* What the worker said of an adapter or a device (webgpu.ts's described()). */
static void rd_info(struct rd *r, struct info *in) {
  for (int i = 0; i < 4; i++) {
    size_t n;
    in->strings[i].data = rd_string(r, &n);
    in->strings[i].length = n;
  }
  in->type = (WGPUAdapterType)rd_word(r);
  in->subgroup_min = rd_word(r);
  in->subgroup_max = rd_word(r);
  uint32_t nf = rd_word(r);
  in->features = nf <= r->n ? malloc((nf ? nf : 1) * sizeof *in->features) : NULL;
  for (uint32_t i = 0; in->features && i < nf; i++) in->features[i] = (WGPUFeatureName)rd_word(r);
  in->nfeatures = in->features ? nf : 0;
  /* The limits, in webgpu.yml's order, two words each. */
  uint32_t nl = rd_word(r);
  const struct h5w_member *m = h5w_m_limits;
  for (uint32_t i = 0; i < nl && !r->bad; i++) {
    uint64_t v = rd_word(r);
    v |= (uint64_t)rd_word(r) << 32;
    if (m->kind == H5W_K_U32) {
      uint32_t u = (uint32_t)v;
      memcpy((char *)&in->limits + m->offset, &u, 4);
      m++;
    } else if (m->kind == H5W_K_U64) {
      memcpy((char *)&in->limits + m->offset, &v, 8);
      m++;
    }
  }
  in->preferred = (WGPUTextureFormat)rd_word(r);
}

static WGPUStatus get_limits(const struct info *in, WGPULimits *limits) {
  if (!limits) return WGPUStatus_Error;
  WGPUChainedStruct *next = limits->nextInChain;
  *limits = in->limits;
  limits->nextInChain = next;
  return WGPUStatus_Success;
}

static void get_features(const struct info *in, WGPUSupportedFeatures *features) {
  WGPUFeatureName *f = malloc((in->nfeatures ? in->nfeatures : 1) * sizeof *f);
  if (f && in->nfeatures) memcpy(f, in->features, in->nfeatures * sizeof *f);
  features->featureCount = f ? in->nfeatures : 0;
  features->features = f;
}

static WGPUBool has_feature(const struct info *in, WGPUFeatureName feature) {
  for (size_t i = 0; i < in->nfeatures; i++)
    if (in->features[i] == feature) return 1;
  return 0;
}

static WGPUStringView copy_string(WGPUStringView s) {
  char *d = malloc(s.length + 1);
  if (d) {
    memcpy(d, s.data ? s.data : "", s.length);
    d[s.length] = 0;
  }
  return (WGPUStringView){d, d ? s.length : 0};
}

static WGPUStatus get_info(const struct info *in, WGPUAdapterInfo *info) {
  if (!info) return WGPUStatus_Error;
  WGPUChainedStruct *next = info->nextInChain;
  memset(info, 0, sizeof *info);
  info->nextInChain = next;
  info->vendor = copy_string(in->strings[0]);
  info->architecture = copy_string(in->strings[1]);
  info->device = copy_string(in->strings[2]);
  info->description = copy_string(in->strings[3]);
  info->backendType = WGPUBackendType_WebGPU;
  info->adapterType = in->type ? in->type : WGPUAdapterType_Unknown;
  info->subgroupMinSize = in->subgroup_min;
  info->subgroupMaxSize = in->subgroup_max;
  return WGPUStatus_Success;
}

WGPU_EXPORT WGPUStatus wgpuAdapterGetLimits(WGPUAdapter adapter, WGPULimits *limits) { return get_limits(&((struct adapter *)adapter)->info, limits); }
WGPU_EXPORT void wgpuAdapterGetFeatures(WGPUAdapter adapter, WGPUSupportedFeatures *features) { get_features(&((struct adapter *)adapter)->info, features); }
WGPU_EXPORT WGPUBool wgpuAdapterHasFeature(WGPUAdapter adapter, WGPUFeatureName feature) { return has_feature(&((struct adapter *)adapter)->info, feature); }
WGPU_EXPORT WGPUStatus wgpuAdapterGetInfo(WGPUAdapter adapter, WGPUAdapterInfo *info) { return get_info(&((struct adapter *)adapter)->info, info); }
WGPU_EXPORT WGPUStatus wgpuDeviceGetLimits(WGPUDevice device, WGPULimits *limits) { return get_limits(&((struct device *)device)->info, limits); }
WGPU_EXPORT void wgpuDeviceGetFeatures(WGPUDevice device, WGPUSupportedFeatures *features) { get_features(&((struct device *)device)->info, features); }
WGPU_EXPORT WGPUBool wgpuDeviceHasFeature(WGPUDevice device, WGPUFeatureName feature) { return has_feature(&((struct device *)device)->info, feature); }
WGPU_EXPORT WGPUStatus wgpuDeviceGetAdapterInfo(WGPUDevice device, WGPUAdapterInfo *info) { return get_info(&((struct device *)device)->info, info); }

WGPU_EXPORT void wgpuAdapterInfoFreeMembers(WGPUAdapterInfo info) {
  free((void *)info.vendor.data);
  free((void *)info.architecture.data);
  free((void *)info.device.data);
  free((void *)info.description.data);
}

WGPU_EXPORT void wgpuSupportedFeaturesFreeMembers(WGPUSupportedFeatures f) { free((void *)f.features); }

WGPU_EXPORT WGPUFuture wgpuAdapterRequestDevice(WGPUAdapter adapter, WGPUDeviceDescriptor const *descriptor, WGPURequestDeviceCallbackInfo info) {
  struct future *f = new_future(F_DEVICE, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  struct device *d = (struct device *)h5w_make(H5W_T_device, sizeof *d);
  struct h5w_object *q = h5w_make(H5W_T_queue, sizeof *q);
  WGPUDeviceLostCallbackInfo lost = descriptor ? descriptor->deviceLostCallbackInfo : (WGPUDeviceLostCallbackInfo){0};
  struct future *l = new_future(F_LOST, lost.mode, (void (*)(void))lost.callback, lost.userdata1, lost.userdata2);
  if (!d || !q || !l) {
    free(d), free(q);
    pthread_mutex_lock(&lock);
    if (l) unlink_future(l);
    set_message(f, "out of memory", 13);
    f->status = WGPURequestDeviceStatus_Error;
    f->done = 1;
    pthread_mutex_unlock(&lock);
    free(l);
    return (WGPUFuture){f->id};
  }
  d->queue = q;
  d->lost = l->id;
  l->object = &d->o;
  if (descriptor) d->uncaptured = descriptor->uncapturedErrorCallbackInfo;
  f->object = &d->o;
  h5w_put_adapter_request_device(adapter, d->o.id, q->id, l->id, f->id, descriptor);
  h5_flush();
  return (WGPUFuture){f->id};
}

WGPU_EXPORT WGPUQueue wgpuDeviceGetQueue(WGPUDevice device) {
  struct device *d = (struct device *)device;
  h5w_add_ref(d->queue);
  return (WGPUQueue)d->queue;
}

WGPU_EXPORT WGPUFuture wgpuDeviceGetLostFuture(WGPUDevice device) { return (WGPUFuture){((struct device *)device)->lost}; }

WGPU_EXPORT WGPUFuture wgpuDevicePopErrorScope(WGPUDevice device, WGPUPopErrorScopeCallbackInfo info) {
  struct future *f = new_future(F_POP, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  h5w_put_device_pop_error_scope(device, f->id);
  h5_flush();
  return (WGPUFuture){f->id};
}

WGPU_EXPORT WGPUFuture wgpuQueueOnSubmittedWorkDone(WGPUQueue queue, WGPUQueueWorkDoneCallbackInfo info) {
  struct future *f = new_future(F_WORK, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  h5w_put_queue_on_submitted_work_done(queue, f->id);
  h5_flush();
  return (WGPUFuture){f->id};
}

WGPU_EXPORT WGPUFuture wgpuDeviceCreateRenderPipelineAsync(WGPUDevice device, WGPURenderPipelineDescriptor const *descriptor, WGPUCreateRenderPipelineAsyncCallbackInfo info) {
  struct future *f = new_future(F_RENDER, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  f->object = h5w_make(H5W_T_render_pipeline, sizeof(struct h5w_object));
  h5w_put_device_create_render_pipeline_async(device, h5w_id(f->object), f->id, descriptor);
  h5_flush();
  return (WGPUFuture){f->id};
}

WGPU_EXPORT WGPUFuture wgpuDeviceCreateComputePipelineAsync(WGPUDevice device, WGPUComputePipelineDescriptor const *descriptor, WGPUCreateComputePipelineAsyncCallbackInfo info) {
  struct future *f = new_future(F_COMPUTE, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  f->object = h5w_make(H5W_T_compute_pipeline, sizeof(struct h5w_object));
  h5w_put_device_create_compute_pipeline_async(device, h5w_id(f->object), f->id, descriptor);
  h5_flush();
  return (WGPUFuture){f->id};
}

WGPU_EXPORT WGPUFuture wgpuShaderModuleGetCompilationInfo(WGPUShaderModule module, WGPUCompilationInfoCallbackInfo info) {
  struct future *f = new_future(F_COMPILATION, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  h5w_put_shader_module_get_compilation_info(module, f->id);
  h5_flush();
  return (WGPUFuture){f->id};
}

/* --- buffers, textures, query sets: what the library answers itself ------------------------------------------ */

WGPU_EXPORT WGPUBuffer wgpuDeviceCreateBuffer(WGPUDevice device, WGPUBufferDescriptor const *descriptor) {
  struct buffer *b = (struct buffer *)h5w_make(H5W_T_buffer, sizeof *b);
  if (!b || !descriptor) {
    free(b);
    return NULL;
  }
  b->size = descriptor->size;
  b->usage = descriptor->usage;
  b->state = WGPUBufferMapState_Unmapped;
  if (descriptor->mappedAtCreation && descriptor->size <= SIZE_MAX) {
    /* Mapped for writing from the start: the copy goes to the worker at unmap. */
    b->copy = calloc(1, (size_t)descriptor->size ? (size_t)descriptor->size : 1);
    b->copy_size = b->copy ? (size_t)descriptor->size : 0;
    b->state = b->copy ? WGPUBufferMapState_Mapped : WGPUBufferMapState_Unmapped;
    b->mode = WGPUMapMode_Write;
    b->map_offset = 0;
    b->map_size = b->copy_size;
  }
  h5w_put_device_create_buffer(device, b->o.id, descriptor);
  return (WGPUBuffer)b;
}

WGPU_EXPORT uint64_t wgpuBufferGetSize(WGPUBuffer buffer) { return ((struct buffer *)buffer)->size; }
WGPU_EXPORT WGPUBufferUsage wgpuBufferGetUsage(WGPUBuffer buffer) { return ((struct buffer *)buffer)->usage; }
WGPU_EXPORT WGPUBufferMapState wgpuBufferGetMapState(WGPUBuffer buffer) { return ((struct buffer *)buffer)->state; }

WGPU_EXPORT WGPUFuture wgpuBufferMapAsync(WGPUBuffer buffer, WGPUMapMode mode, size_t offset, size_t size, WGPUBufferMapCallbackInfo info) {
  struct buffer *b = (struct buffer *)buffer;
  struct future *f = new_future(F_MAP, info.mode, (void (*)(void))info.callback, info.userdata1, info.userdata2);
  if (!f) return (WGPUFuture){0};
  h5w_add_ref(&b->o);
  f->object = &b->o;
  if (size == WGPU_WHOLE_MAP_SIZE) size = offset <= b->size ? (size_t)(b->size - offset) : 0;
  const char *bad = b->state != WGPUBufferMapState_Unmapped ? "the buffer is mapped already, or being mapped"
                    : (uint64_t)offset + size > b->size ? "the range is not in the buffer"
                    : connected <= 0                    ? why
                                                        : NULL;
  if (!bad && (size > b->copy_size || (size == 0 && !b->copy))) {
    size_t want = size ? size : 1;
    uint8_t *c = realloc(b->copy, want);
    if (!c) bad = "out of memory for the buffer's copy";
    else b->copy = c, b->copy_size = want;
  }
  if (bad) {
    pthread_mutex_lock(&lock);
    set_message(f, bad, strlen(bad));
    f->status = WGPUMapAsyncStatus_Error;
    f->done = 1;
    pthread_mutex_unlock(&lock);
    return (WGPUFuture){f->id};
  }
  b->state = WGPUBufferMapState_Pending;
  b->mode = mode;
  b->map_offset = offset;
  b->map_size = size;
  uint32_t *w = h5_begin(H5W_OP_buffer_map_async, 6, 0);
  if (w) {
    w[0] = b->o.id, w[1] = f->id, w[2] = (uint32_t)mode, w[3] = (uint32_t)offset, w[4] = (uint32_t)size, w[5] = (uint32_t)(uintptr_t)b->copy;
    h5_end();
  }
  h5_flush();
  return (WGPUFuture){f->id};
}

/* The copy of [offset, offset + size) of a mapped buffer; NULL if it is not mapped there. */
static uint8_t *mapped(struct buffer *b, size_t offset, size_t size) {
  if (b->state != WGPUBufferMapState_Mapped || offset < b->map_offset) return NULL;
  size_t rel = offset - b->map_offset;
  if (size == WGPU_WHOLE_MAP_SIZE) size = rel <= b->map_size ? b->map_size - rel : 0;
  if (rel > b->map_size || size > b->map_size - rel) return NULL;
  return b->copy + rel;
}

WGPU_EXPORT void *wgpuBufferGetMappedRange(WGPUBuffer buffer, size_t offset, size_t size) {
  struct buffer *b = (struct buffer *)buffer;
  return b->mode & WGPUMapMode_Write ? mapped(b, offset, size) : NULL;
}

WGPU_EXPORT void const *wgpuBufferGetConstMappedRange(WGPUBuffer buffer, size_t offset, size_t size) { return mapped((struct buffer *)buffer, offset, size); }

WGPU_EXPORT WGPUStatus wgpuBufferReadMappedRange(WGPUBuffer buffer, size_t offset, void *data, size_t size) {
  uint8_t *p = mapped((struct buffer *)buffer, offset, size);
  if (!p) return WGPUStatus_Error;
  memcpy(data, p, size);
  return WGPUStatus_Success;
}

WGPU_EXPORT WGPUStatus wgpuBufferWriteMappedRange(WGPUBuffer buffer, size_t offset, void const *data, size_t size) {
  struct buffer *b = (struct buffer *)buffer;
  uint8_t *p = b->mode & WGPUMapMode_Write ? mapped(b, offset, size) : NULL;
  if (!p) return WGPUStatus_Error;
  memcpy(p, data, size);
  return WGPUStatus_Success;
}

WGPU_EXPORT void wgpuBufferUnmap(WGPUBuffer buffer) {
  struct buffer *b = (struct buffer *)buffer;
  /* What was written into the copy goes to the buffer; a read mapping sends nothing back. */
  int write = b->state == WGPUBufferMapState_Mapped && (b->mode & WGPUMapMode_Write);
  uint32_t words[2] = {b->o.id, (uint32_t)b->map_offset};
  if (b->state != WGPUBufferMapState_Unmapped) h5_data_cmd(H5W_OP_buffer_unmap, 2, words, write ? b->copy : NULL, write ? b->map_size : 0);
  b->state = WGPUBufferMapState_Unmapped;
}

WGPU_EXPORT void wgpuBufferDestroy(WGPUBuffer buffer) {
  struct buffer *b = (struct buffer *)buffer;
  b->state = WGPUBufferMapState_Unmapped;
  h5w_put_buffer_destroy(buffer);
}

WGPU_EXPORT WGPUTexture wgpuDeviceCreateTexture(WGPUDevice device, WGPUTextureDescriptor const *descriptor) {
  struct texture *t = (struct texture *)h5w_make(H5W_T_texture, sizeof *t);
  if (!t || !descriptor) {
    free(t);
    return NULL;
  }
  t->width = descriptor->size.width;
  t->height = descriptor->size.height;
  t->depth = descriptor->size.depthOrArrayLayers;
  t->mips = descriptor->mipLevelCount;
  t->samples = descriptor->sampleCount;
  t->dimension = descriptor->dimension ? descriptor->dimension : WGPUTextureDimension_2D;
  t->format = descriptor->format;
  t->usage = descriptor->usage;
  for (const WGPUChainedStruct *c = descriptor->nextInChain; c; c = c->next)
    if (c->sType == WGPUSType_TextureBindingViewDimension) t->binding_view = ((const WGPUTextureBindingViewDimension *)c)->textureBindingViewDimension;
  h5w_put_device_create_texture(device, t->o.id, descriptor);
  return (WGPUTexture)t;
}

WGPU_EXPORT uint32_t wgpuTextureGetWidth(WGPUTexture t) { return ((struct texture *)t)->width; }
WGPU_EXPORT uint32_t wgpuTextureGetHeight(WGPUTexture t) { return ((struct texture *)t)->height; }
WGPU_EXPORT uint32_t wgpuTextureGetDepthOrArrayLayers(WGPUTexture t) { return ((struct texture *)t)->depth; }
WGPU_EXPORT uint32_t wgpuTextureGetMipLevelCount(WGPUTexture t) { return ((struct texture *)t)->mips; }
WGPU_EXPORT uint32_t wgpuTextureGetSampleCount(WGPUTexture t) { return ((struct texture *)t)->samples; }
WGPU_EXPORT WGPUTextureDimension wgpuTextureGetDimension(WGPUTexture t) { return ((struct texture *)t)->dimension; }
WGPU_EXPORT WGPUTextureViewDimension wgpuTextureGetTextureBindingViewDimension(WGPUTexture t) { return ((struct texture *)t)->binding_view; }
WGPU_EXPORT WGPUTextureFormat wgpuTextureGetFormat(WGPUTexture t) { return ((struct texture *)t)->format; }
WGPU_EXPORT WGPUTextureUsage wgpuTextureGetUsage(WGPUTexture t) { return ((struct texture *)t)->usage; }

WGPU_EXPORT WGPUQuerySet wgpuDeviceCreateQuerySet(WGPUDevice device, WGPUQuerySetDescriptor const *descriptor) {
  struct query_set *q = (struct query_set *)h5w_make(H5W_T_query_set, sizeof *q);
  if (!q || !descriptor) {
    free(q);
    return NULL;
  }
  q->type = descriptor->type;
  q->count = descriptor->count;
  h5w_put_device_create_query_set(device, q->o.id, descriptor);
  return (WGPUQuerySet)q;
}

WGPU_EXPORT WGPUQueryType wgpuQuerySetGetType(WGPUQuerySet q) { return ((struct query_set *)q)->type; }
WGPU_EXPORT uint32_t wgpuQuerySetGetCount(WGPUQuerySet q) { return ((struct query_set *)q)->count; }

/* --- data ------------------------------------------------------------------------------------------------ */

WGPU_EXPORT void wgpuQueueWriteBuffer(WGPUQueue queue, WGPUBuffer buffer, uint64_t offset, void const *data, size_t size) {
  uint32_t words[4] = {h5w_id(queue), h5w_id(buffer), (uint32_t)offset, (uint32_t)(offset >> 32)};
  h5_data_cmd(H5W_OP_queue_write_buffer, 4, words, size ? data : NULL, size);
}

WGPU_EXPORT void wgpuQueueWriteTexture(WGPUQueue queue, WGPUTexelCopyTextureInfo const *destination, void const *data, size_t dataSize, WGPUTexelCopyBufferLayout const *layout, WGPUExtent3D const *size) {
  struct h5w_buf *b = h5w_stream();
  h5w_put_value(b, H5W_K_PTR, H5W_S_texel_copy_texture_info, destination);
  h5w_put_value(b, H5W_K_PTR, H5W_S_texel_copy_buffer_layout, layout);
  h5w_put_value(b, H5W_K_PTR, H5W_S_extent_3D, size);
  /* Short: the pixels go in the stream; else by pointer, and the command waits until they are read. */
  int inline_ = b->n * 4 + 4 + dataSize <= H5_INLINE_MAX;
  if (inline_) {
    h5w_word(b, (uint32_t)dataSize);
    put_bytes(b, data, dataSize);
  } else {
    h5w_word(b, (uint32_t)(uintptr_t)data);
    h5w_word(b, (uint32_t)dataSize);
  }
  if (b->failed) return;
  uint32_t words[2] = {h5w_id(queue), (uint32_t)inline_};
  if (inline_) h5_data_cmd(H5W_OP_queue_write_texture, 2, words, b->w, b->n * 4);
  else h5_data_ask(H5W_OP_queue_write_texture, 2, words, b->w, b->n * 4);
}

static void set_immediates(int op, const void *encoder, uint32_t offset, void const *data, size_t size) {
  uint32_t words[2] = {h5w_id(encoder), offset};
  h5_data_cmd(op, 2, words, size ? data : NULL, size);
}

WGPU_EXPORT void wgpuRenderPassEncoderSetImmediates(WGPURenderPassEncoder e, uint32_t offset, void const *data, size_t size) { set_immediates(H5W_OP_render_pass_encoder_set_immediates, e, offset, data, size); }
WGPU_EXPORT void wgpuComputePassEncoderSetImmediates(WGPUComputePassEncoder e, uint32_t offset, void const *data, size_t size) { set_immediates(H5W_OP_compute_pass_encoder_set_immediates, e, offset, data, size); }
WGPU_EXPORT void wgpuRenderBundleEncoderSetImmediates(WGPURenderBundleEncoder e, uint32_t offset, void const *data, size_t size) { set_immediates(H5W_OP_render_bundle_encoder_set_immediates, e, offset, data, size); }

WGPU_EXPORT void wgpuQueueSubmit(WGPUQueue queue, size_t count, WGPUCommandBuffer const *commands) {
  h5w_put_queue_submit(queue, count, commands);
  /* Spontaneous callbacks (a map, work done) are called here too, as Dawn's may be. */
  if (ev.h && load(&ev.h[H5_W_HEAD]) != ev.tail) pump(0);
}

/* --- surfaces (Wayland: surface.c) ------------------------------------------------------------------------- */

struct h5w_surface *h5w_surface_new(void) { return (struct h5w_surface *)h5w_make(H5W_T_surface, sizeof(struct h5w_surface)); }
uint32_t h5w_surface_key(const struct h5w_surface *s) { return H5W_SURFACE_KEY | s->o.id; }

void h5w_surface_made(WGPUInstance instance, struct h5w_surface *s, WGPUSurfaceDescriptor const *descriptor) {
  h5w_put_instance_create_surface(instance, s->o.id, descriptor);
}

WGPU_EXPORT WGPUStatus wgpuSurfaceGetCapabilities(WGPUSurface surface, WGPUAdapter adapter, WGPUSurfaceCapabilities *caps) {
  (void)surface;
  if (!adapter || !caps) return WGPUStatus_Error;
  WGPUTextureFormat preferred = ((struct adapter *)adapter)->info.preferred;
  WGPUTextureFormat other = preferred == WGPUTextureFormat_BGRA8Unorm ? WGPUTextureFormat_RGBA8Unorm : WGPUTextureFormat_BGRA8Unorm;
  if (preferred != WGPUTextureFormat_RGBA8Unorm) preferred = WGPUTextureFormat_BGRA8Unorm;
  /* The canvas takes these; an sRGB one is the frame's texture's, copied into the canvas's (webgpu.ts). */
  WGPUTextureFormat formats[] = {preferred, preferred == WGPUTextureFormat_BGRA8Unorm ? WGPUTextureFormat_BGRA8UnormSrgb : WGPUTextureFormat_RGBA8UnormSrgb, other,
                                 other == WGPUTextureFormat_BGRA8Unorm ? WGPUTextureFormat_BGRA8UnormSrgb : WGPUTextureFormat_RGBA8UnormSrgb, WGPUTextureFormat_RGBA16Float};
  WGPUPresentMode modes[] = {WGPUPresentMode_Fifo, WGPUPresentMode_Immediate};
  WGPUCompositeAlphaMode alphas[] = {WGPUCompositeAlphaMode_Opaque, WGPUCompositeAlphaMode_Premultiplied};
  WGPUTextureFormat *f = malloc(sizeof formats);
  WGPUPresentMode *m = malloc(sizeof modes);
  WGPUCompositeAlphaMode *a = malloc(sizeof alphas);
  if (!f || !m || !a) {
    free(f), free(m), free(a);
    return WGPUStatus_Error;
  }
  memcpy(f, formats, sizeof formats);
  memcpy(m, modes, sizeof modes);
  memcpy(a, alphas, sizeof alphas);
  caps->usages = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst | WGPUTextureUsage_TextureBinding | WGPUTextureUsage_StorageBinding;
  caps->formatCount = 5, caps->formats = f;
  caps->presentModeCount = 2, caps->presentModes = m;
  caps->alphaModeCount = 2, caps->alphaModes = a;
  return WGPUStatus_Success;
}

WGPU_EXPORT void wgpuSurfaceCapabilitiesFreeMembers(WGPUSurfaceCapabilities caps) {
  free((void *)caps.formats);
  free((void *)caps.presentModes);
  free((void *)caps.alphaModes);
}

WGPU_EXPORT void wgpuSurfaceConfigure(WGPUSurface surface, WGPUSurfaceConfiguration const *config) {
  struct h5w_surface *s = (struct h5w_surface *)surface;
  if (!config) return;
  s->configured = 1;
  s->format = config->format;
  s->usage = config->usage;
  s->width = config->width;
  s->height = config->height;
  s->present_mode = config->presentMode;
  h5w_put_surface_configure(surface, config);
}

WGPU_EXPORT void wgpuSurfaceUnconfigure(WGPUSurface surface) {
  ((struct h5w_surface *)surface)->configured = 0;
  h5w_put_surface_unconfigure(surface);
}

WGPU_EXPORT void wgpuSurfaceGetCurrentTexture(WGPUSurface surface, WGPUSurfaceTexture *st) {
  struct h5w_surface *s = (struct h5w_surface *)surface;
  st->texture = NULL;
  st->status = WGPUSurfaceGetCurrentTextureStatus_Error;
  if (!s->configured) return;
  struct texture *t = (struct texture *)h5w_make(H5W_T_texture, sizeof *t);
  if (!t) return;
  t->width = s->width, t->height = s->height, t->depth = 1, t->mips = 1, t->samples = 1;
  t->dimension = WGPUTextureDimension_2D;
  t->format = s->format;
  t->usage = s->usage;
  uint32_t *w = h5_begin(H5W_OP_surface_get_current_texture, 2, 0);
  if (w) {
    w[0] = s->o.id, w[1] = t->o.id;
    h5_end();
  }
  st->texture = (WGPUTexture)t;
  st->status = WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal;
}

/* The present command (surface.c calls it once the frame before was shown, with Fifo). */
static void send_present(struct h5w_surface *s) {
  h5w_put_surface_present((WGPUSurface)s);
  h5_flush();
}

WGPU_EXPORT WGPUStatus wgpuSurfacePresent(WGPUSurface surface) {
  struct h5w_surface *s = (struct h5w_surface *)surface;
  if (!s->configured || !h5w_wl) return WGPUStatus_Error;
  int ok = h5w_wl->present(s, send_present);
  if (ev.h && load(&ev.h[H5_W_HEAD]) != ev.tail) pump(0);
  return ok ? WGPUStatus_Success : WGPUStatus_Error;
}
