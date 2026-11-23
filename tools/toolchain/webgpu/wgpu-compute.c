/*
 * wgpu-compute: webgpu.h's compute through h5box's libwebgpu (docs/webgpu.md), on one thread and across threads. A
 * storage buffer of N u32 is scanned in workgroups of 256 (each element becomes the sum of its block up to it) and
 * summed (atomicAdd), read back (mapAsync) and checked on the CPU. No window: it links no Wayland. Only webgpu.h's core.
 *
 *   wgpu-compute [--n N] [--threads ROUNDS] [--lose-ring]
 *
 * One thread (the default): the pipeline made with createComputePipelineAsync, dispatched with dispatchWorkgroups and
 * again with dispatchWorkgroupsIndirect, each read back and checked: "compute N direct ok", "compute N indirect ok"
 * (else "... failed AT GOT WANT", exit 1); a shader with an error, in a validation error scope: "bad-shader TYPE
 * MESSAGE", and a pipeline made of it asynchronously: "bad-pipeline STATUS"; "times async-ms MS dispatch-ms MS".
 * --threads R: R rounds of three threads. The first makes the buffers, the pipeline and the bind group and puts the data,
 * then waits until the second is done with them; the second (started once they are made) encodes the dispatch, submits
 * it, asks for work done and a map, and hands the two futures to the third; the third, which puts no command of its own,
 * waits for them (WaitAny, as long as it takes) and checks the result. Then the threads end, and the next round's are
 * new ones. "threads R ok min MS median MS max MS" (a round's time), else "threads failed ROUND ..." and exit 1.
 * --lose-ring: one round, where the second thread puts a command the worker does not know (as a broken library would:
 * the worker gives its ring up) before it asks for work done; the third's wait for it cannot end: "wait-error 3" and
 * exit 5 (6 if it ended otherwise).
 * Without an adapter: "no-adapter STATUS MESSAGE", exit 3; a wait that cannot end otherwise: "wait-error STATUS", exit 5.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <webgpu/webgpu.h>

#define BLOCK 256

static const char *scan =
    "@group(0) @binding(0) var<storage, read> src: array<u32>;\n"
    "@group(0) @binding(1) var<storage, read_write> dst: array<u32>;\n"
    "@group(0) @binding(2) var<storage, read_write> total: atomic<u32>;\n"
    "var<workgroup> part: array<u32, 256>;\n"
    "@compute @workgroup_size(256)\n"
    "fn main(@builtin(global_invocation_id) g: vec3u, @builtin(local_invocation_id) l: vec3u) {\n"
    "  let v = src[g.x];\n"
    "  part[l.x] = v;\n"
    "  workgroupBarrier();\n"
    "  for (var d = 1u; d < 256u; d = d * 2u) {\n"
    "    var add = 0u;\n"
    "    if (l.x >= d) { add = part[l.x - d]; }\n"
    "    workgroupBarrier();\n"
    "    part[l.x] = part[l.x] + add;\n"
    "    workgroupBarrier();\n"
    "  }\n"
    "  dst[g.x] = part[l.x];\n"
    "  atomicAdd(&total, v);\n"
    "}\n";

static WGPUInstance instance;
static WGPUDevice device;
static WGPUQueue queue;
static uint32_t n = 4096;

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

/* What a callback gives back. */
struct answer {
  int done;
  uint32_t status;
  void *object;
  char message[200];
};

static void keep(struct answer *a, uint32_t status, void *object, WGPUStringView m) {
  size_t len = m.data ? (m.length == WGPU_STRLEN ? strlen(m.data) : m.length) : 0;
  if (len >= sizeof a->message) len = sizeof a->message - 1;
  memcpy(a->message, m.data ? m.data : "", len);
  a->message[len] = 0;
  for (char *p = a->message; *p; p++)
    if (*p == '\n') *p = ' ';
  a->status = status;
  a->object = object;
  a->done = 1;
}

static void on_adapter(WGPURequestAdapterStatus s, WGPUAdapter a, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, a, m);
}
static void on_device(WGPURequestDeviceStatus s, WGPUDevice d, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, d, m);
}
static void on_pipeline(WGPUCreatePipelineAsyncStatus s, WGPUComputePipeline p, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, p, m);
}
static void on_pop(WGPUPopErrorScopeStatus s, WGPUErrorType type, WGPUStringView m, void *u1, void *u2) {
  (void)u2, (void)s;
  keep(u1, type, NULL, m);
}
static void on_map(WGPUMapAsyncStatus s, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, NULL, m);
}
static void on_done(WGPUQueueWorkDoneStatus s, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, NULL, m);
}
static void on_error(WGPUDevice const *d, WGPUErrorType type, WGPUStringView m, void *u1, void *u2) {
  (void)d, (void)u1, (void)u2;
  printf("uncaptured-error %d %.*s\n", (int)type, (int)(m.length == WGPU_STRLEN ? strlen(m.data) : m.length), m.data);
}

/* Waits for all of `count` futures (as long as it takes); "wait-error STATUS" and exit 5 if they never can be. */
static void wait_all(WGPUFuture *f, int count) {
  WGPUFutureWaitInfo info[4];
  for (int i = 0; i < count; i++) info[i] = (WGPUFutureWaitInfo){f[i], 0};
  while (count > 0) {
    WGPUWaitStatus s = wgpuInstanceWaitAny(instance, (size_t)count, info, UINT64_MAX);
    if (s == WGPUWaitStatus_TimedOut) continue;
    if (s != WGPUWaitStatus_Success) {
      printf("wait-error %u\n", s);
      exit(5);
    }
    /* The ones still to come (a completed one would end every wait at once). */
    int left = 0;
    for (int i = 0; i < count; i++)
      if (!info[i].completed) info[left++] = info[i];
    count = left;
  }
}

static void wait_for(WGPUFuture f) { wait_all(&f, 1); }

/* libwebgpu's ring (h5ring.h): only for --lose-ring. */
extern uint32_t *h5_begin(int op, int nargs, size_t bytes);
extern void h5_end(void);

/* What a scan needs: made by one thread, used by another. */
struct work {
  WGPUBuffer src, dst, total, readback, indirect;
  WGPUComputePipeline pipeline;
  WGPUBindGroup group;
};

static WGPUShaderModule module_of(const char *code) {
  WGPUShaderSourceWGSL wgsl = {.chain = {.sType = WGPUSType_ShaderSourceWGSL}, .code = {code, WGPU_STRLEN}};
  return wgpuDeviceCreateShaderModule(device, &(WGPUShaderModuleDescriptor){.nextInChain = &wgsl.chain});
}

static WGPUBuffer buffer(WGPUBufferUsage usage, uint64_t size) { return wgpuDeviceCreateBuffer(device, &(WGPUBufferDescriptor){.usage = usage, .size = size}); }

/* The buffers, the data, the pipeline (made asynchronously) and its bind group. */
static void make(struct work *w) {
  w->src = buffer(WGPUBufferUsage_Storage | WGPUBufferUsage_CopyDst, (uint64_t)n * 4);
  w->dst = buffer(WGPUBufferUsage_Storage | WGPUBufferUsage_CopySrc | WGPUBufferUsage_CopyDst, (uint64_t)n * 4);
  w->total = buffer(WGPUBufferUsage_Storage | WGPUBufferUsage_CopySrc | WGPUBufferUsage_CopyDst, 4);
  w->readback = buffer(WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst, (uint64_t)n * 4 + 4);
  w->indirect = buffer(WGPUBufferUsage_Indirect | WGPUBufferUsage_CopyDst, 12);
  uint32_t *data = malloc((size_t)n * 4);
  for (uint32_t i = 0; i < n; i++) data[i] = i % 13 + 1;
  wgpuQueueWriteBuffer(queue, w->src, 0, data, (size_t)n * 4);
  free(data);
  uint32_t groups[3] = {n / BLOCK, 1, 1};
  wgpuQueueWriteBuffer(queue, w->indirect, 0, groups, sizeof groups);
  WGPUShaderModule module = module_of(scan);
  struct answer made = {0};
  wait_for(wgpuDeviceCreateComputePipelineAsync(device, &(WGPUComputePipelineDescriptor){.compute = {.module = module, .entryPoint = {"main", WGPU_STRLEN}}},
                                                (WGPUCreateComputePipelineAsyncCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_pipeline, .userdata1 = &made}));
  wgpuShaderModuleRelease(module);
  if (made.status != WGPUCreatePipelineAsyncStatus_Success) {
    printf("pipeline-failed %u %s\n", made.status, made.message);
    exit(1);
  }
  w->pipeline = made.object;
  WGPUBindGroupLayout layout = wgpuComputePipelineGetBindGroupLayout(w->pipeline, 0);
  WGPUBindGroupEntry entries[] = {{.binding = 0, .buffer = w->src, .size = WGPU_WHOLE_SIZE},
                                  {.binding = 1, .buffer = w->dst, .size = WGPU_WHOLE_SIZE},
                                  {.binding = 2, .buffer = w->total, .size = WGPU_WHOLE_SIZE}};
  w->group = wgpuDeviceCreateBindGroup(device, &(WGPUBindGroupDescriptor){.layout = layout, .entryCount = 3, .entries = entries});
  wgpuBindGroupLayoutRelease(layout);
}

/* The scan encoded (outputs cleared first; dispatched directly or indirectly), its results copied to the read-back buffer, submitted. */
static void dispatch(struct work *w, int indirect) {
  WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(device, NULL);
  wgpuCommandEncoderClearBuffer(enc, w->dst, 0, WGPU_WHOLE_SIZE);
  wgpuCommandEncoderClearBuffer(enc, w->total, 0, WGPU_WHOLE_SIZE);
  WGPUComputePassEncoder pass = wgpuCommandEncoderBeginComputePass(enc, NULL);
  wgpuComputePassEncoderSetPipeline(pass, w->pipeline);
  wgpuComputePassEncoderSetBindGroup(pass, 0, w->group, 0, NULL);
  if (indirect) wgpuComputePassEncoderDispatchWorkgroupsIndirect(pass, w->indirect, 0);
  else wgpuComputePassEncoderDispatchWorkgroups(pass, n / BLOCK, 1, 1);
  wgpuComputePassEncoderEnd(pass);
  wgpuCommandEncoderCopyBufferToBuffer(enc, w->dst, 0, w->readback, 0, (uint64_t)n * 4);
  wgpuCommandEncoderCopyBufferToBuffer(enc, w->total, 0, w->readback, (uint64_t)n * 4, 4);
  WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
  wgpuQueueSubmit(queue, 1, &cb);
  wgpuCommandBufferRelease(cb);
  wgpuComputePassEncoderRelease(pass);
  wgpuCommandEncoderRelease(enc);
}

/* Whether the mapped read-back buffer has the scan and the sum: 0, or the first element that is not as it should be (+1). */
static long check(const uint32_t *got) {
  uint32_t run = 0, sum = 0;
  for (uint32_t i = 0; i < n; i++) {
    uint32_t v = i % 13 + 1;
    run = (i % BLOCK ? run : 0) + v;
    sum += v;
    if (got[i] != run) return (long)i + 1;
  }
  return got[n] == sum ? 0 : (long)n + 1;
}

static int report(const char *what, struct work *w) {
  const uint32_t *got = wgpuBufferGetConstMappedRange(w->readback, 0, WGPU_WHOLE_MAP_SIZE);
  long bad = got ? check(got) : -1;
  if (bad < 0) printf("%s failed: not mapped\n", what);
  else if (bad) printf("%s failed %ld %u\n", what, bad - 1, got[bad - 1]);
  else printf("%s ok\n", what);
  return bad == 0;
}

static void map(struct work *w) {
  struct answer m = {0};
  wait_for(wgpuBufferMapAsync(w->readback, WGPUMapMode_Read, 0, WGPU_WHOLE_MAP_SIZE, (WGPUBufferMapCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_map, .userdata1 = &m}));
  if (m.status != WGPUMapAsyncStatus_Success) printf("map-failed %u %s\n", m.status, m.message);
}

static void let_go(struct work *w) {
  wgpuBindGroupRelease(w->group);
  wgpuComputePipelineRelease(w->pipeline);
  WGPUBuffer bs[] = {w->src, w->dst, w->total, w->readback, w->indirect};
  for (int i = 0; i < 5; i++) wgpuBufferRelease(bs[i]);
}

/* --- across threads ------------------------------------------------------------------------------------------ */

static struct {
  pthread_mutex_t lock;
  pthread_cond_t changed;
  int made, used, handed;
  struct work w;
  WGPUFuture futures[2];
  struct answer done, mapped;
  int lose, ok;
} round_;

static void set(int *flag) {
  pthread_mutex_lock(&round_.lock);
  *flag = 1;
  pthread_cond_broadcast(&round_.changed);
  pthread_mutex_unlock(&round_.lock);
}

static void await(int *flag) {
  pthread_mutex_lock(&round_.lock);
  while (!*flag) pthread_cond_wait(&round_.changed, &round_.lock);
  pthread_mutex_unlock(&round_.lock);
}

/* Makes what the round needs, then waits until it was used (its ring lives on meanwhile, holding what it put). */
static void *maker(void *unused) {
  (void)unused;
  make(&round_.w);
  set(&round_.made);
  await(&round_.used);
  return NULL;
}

/* Uses what the first made: the dispatch, then the futures for the third. */
static void *user(void *unused) {
  (void)unused;
  await(&round_.made);
  if (round_.lose) {
    /* An op in the library's own range that no command has. */
    if (h5_begin(0x18ff, 0, 0)) h5_end();
    round_.futures[0] = round_.futures[1] = wgpuQueueOnSubmittedWorkDone(queue, (WGPUQueueWorkDoneCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_done, .userdata1 = &round_.done});
  } else {
    dispatch(&round_.w, 0);
    round_.futures[0] = wgpuQueueOnSubmittedWorkDone(queue, (WGPUQueueWorkDoneCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_done, .userdata1 = &round_.done});
    round_.futures[1] = wgpuBufferMapAsync(round_.w.readback, WGPUMapMode_Read, 0, WGPU_WHOLE_MAP_SIZE,
                                           (WGPUBufferMapCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_map, .userdata1 = &round_.mapped});
  }
  set(&round_.handed);
  set(&round_.used);
  return NULL;
}

/* Waits for the futures the second put, and checks: it puts no command itself. */
static void *waiter(void *unused) {
  (void)unused;
  await(&round_.handed);
  wait_all(round_.futures, round_.lose ? 1 : 2);
  if (round_.lose) {
    printf("not-lost\n");
    exit(6);
  }
  round_.ok = round_.done.status == WGPUQueueWorkDoneStatus_Success && round_.mapped.status == WGPUMapAsyncStatus_Success && report("round", &round_.w);
  return NULL;
}

static int cmp(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

static int threads(int rounds, int lose) {
  double *t = calloc((size_t)rounds, sizeof *t);
  for (int r = 0; r < rounds; r++) {
    double t0 = now_ms();
    memset(&round_, 0, sizeof round_);
    pthread_mutex_init(&round_.lock, NULL);
    pthread_cond_init(&round_.changed, NULL);
    round_.lose = lose;
    pthread_t a, b, c;
    pthread_create(&c, NULL, waiter, NULL);
    pthread_create(&a, NULL, maker, NULL);
    pthread_create(&b, NULL, user, NULL);
    pthread_join(a, NULL);
    pthread_join(b, NULL);
    pthread_join(c, NULL);
    if (!round_.ok) {
      printf("threads failed %d work-done %u map %u %s\n", r, round_.done.status, round_.mapped.status, round_.mapped.message);
      return 1;
    }
    wgpuBufferUnmap(round_.w.readback);
    let_go(&round_.w);
    t[r] = now_ms() - t0;
  }
  qsort(t, (size_t)rounds, sizeof *t, cmp);
  printf("threads %d ok min %.1f median %.1f max %.1f\n", rounds, t[0], t[rounds / 2], t[rounds - 1]);
  free(t);
  return 0;
}

static const char *names[] = {"?", "no-error", "validation", "out-of-memory", "internal", "unknown"};

int main(int argc, char **argv) {
  int rounds = 0, lose = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--n") && i + 1 < argc) n = (uint32_t)atol(argv[++i]);
    else if (!strcmp(argv[i], "--threads") && i + 1 < argc) rounds = atoi(argv[++i]);
    else if (!strcmp(argv[i], "--lose-ring")) lose = 1;
  }
  if (!n || n % BLOCK) {
    fprintf(stderr, "wgpu-compute: --n is a multiple of %d\n", BLOCK);
    return 2;
  }
  setvbuf(stdout, NULL, _IOLBF, 0);
  WGPUInstanceFeatureName timed = WGPUInstanceFeatureName_TimedWaitAny;
  instance = wgpuCreateInstance(&(WGPUInstanceDescriptor){.requiredFeatureCount = 1, .requiredFeatures = &timed});
  struct answer adapter = {0}, dev = {0};
  wait_for(wgpuInstanceRequestAdapter(instance, NULL, (WGPURequestAdapterCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_adapter, .userdata1 = &adapter}));
  if (adapter.status != WGPURequestAdapterStatus_Success) {
    printf("no-adapter %u %s\n", adapter.status, adapter.message);
    return 3;
  }
  WGPUDeviceDescriptor dd = {.uncapturedErrorCallbackInfo = {.callback = on_error}};
  wait_for(wgpuAdapterRequestDevice(adapter.object, &dd, (WGPURequestDeviceCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_device, .userdata1 = &dev}));
  if (dev.status != WGPURequestDeviceStatus_Success) {
    printf("no-device %u %s\n", dev.status, dev.message);
    return 4;
  }
  device = dev.object;
  queue = wgpuDeviceGetQueue(device);
  if (rounds || lose) return threads(lose ? 1 : rounds, lose);

  /* One thread: the pipeline made asynchronously, dispatched directly and indirectly, each checked. */
  struct work w;
  double t0 = now_ms();
  make(&w);
  double t1 = now_ms();
  int ok = 1;
  for (int indirect = 0; indirect < 2; indirect++) {
    dispatch(&w, indirect);
    map(&w);
    char what[64];
    snprintf(what, sizeof what, "compute %u %s", n, indirect ? "indirect" : "direct");
    ok &= report(what, &w);
    wgpuBufferUnmap(w.readback);
  }
  double t2 = now_ms();
  /* A shader with an error: the validation error in its scope, and a pipeline made of it asynchronously fails. */
  struct answer scope = {0}, bad = {0};
  wgpuDevicePushErrorScope(device, WGPUErrorFilter_Validation);
  WGPUShaderModule broken = module_of("@compute @workgroup_size(1) fn main() { let x: u32 = 1.5; }");
  wait_for(wgpuDevicePopErrorScope(device, (WGPUPopErrorScopeCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_pop, .userdata1 = &scope}));
  printf("bad-shader %s %.120s\n", scope.status < 6 ? names[scope.status] : "?", scope.message);
  wait_for(wgpuDeviceCreateComputePipelineAsync(device, &(WGPUComputePipelineDescriptor){.compute = {.module = broken, .entryPoint = {"main", WGPU_STRLEN}}},
                                                (WGPUCreateComputePipelineAsyncCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_pipeline, .userdata1 = &bad}));
  printf("bad-pipeline %u\n", bad.status);
  if (bad.object) wgpuComputePipelineRelease(bad.object);
  wgpuShaderModuleRelease(broken);
  printf("times async-ms %.2f dispatch-ms %.2f\n", t1 - t0, (t2 - t1) / 2);
  let_go(&w);
  return ok ? 0 : 1;
}
