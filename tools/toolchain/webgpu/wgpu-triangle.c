/*
 * wgpu-triangle: a window drawn with webgpu.h through h5box's libwebgpu (docs/webgpu.md): an orange triangle over a
 * blue background, from a vertex buffer, coloured by a uniform in a bind group, with a WGSL shader. Only webgpu.h's
 * core and a Wayland surface (WGPUSurfaceSourceWaylandSurface): what a program for another implementation of
 * webgpu.h would do. For the display's tests and for measuring:
 *
 *   wgpu-triangle [--frames N] [--size WxH] [--immediate] [--bench N] [--lose-ring]
 *
 * Prints a line for each thing that happens: "adapter VENDOR | ARCHITECTURE | DESCRIPTION", "request-ms ADAPTER
 * DEVICE" (requestAdapter and requestDevice, each to its callback), "error-scope TYPE MESSAGE" (a buffer of usages
 * that do not go together, in a validation scope: the error the browser's WebGPU gave), "first-frame MS" (from start
 * to the first present), "configure W H", and after N frames (default: until closed) "pixel center R G B A" and
 * "pixel corner R G B A" (the last frame read back: mapAsync), "frames N mean MS median MS p95 MS" (between
 * presents), "submit-to-shown median MS p95 MS" (from a frame's submit to its frame callback: on the page), then
 * destroys the device ("device-lost REASON") and exits 0; "close" and exit 0 when the window is closed. Before
 * drawing, "wait-timeout STATUS STATUS MS": wgpuInstanceWaitAny on the device's lost future with no time and with
 * 50 ms (WGPUWaitStatus: 2 is TimedOut). --bench N first times N setBindGroup + draw pairs put into the ring and
 * carried out, N writeBuffer calls, and round trips (the ring's: requestAdapter for Vulkan, answered by the worker;
 * onSubmittedWorkDone with nothing submitted): "bench N draw-put NS draw-end-to-end NS write-put NS round-trip US p90
 * US work-done US p90 US". Without an adapter (no GPU worker, no WebGPU in the browser) it prints "no-adapter STATUS
 * MESSAGE" and exits 3; "wait-error STATUS" and exit 5 when a wait cannot end (the GPU worker went). For a test,
 * --lose-ring puts a command the worker does not know (as a broken library would), so that the worker gives the
 * ring up, then waits for work done: "wait-error 3" and exit 5 (6 if the wait ended otherwise).
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <wayland-client.h>
#include <webgpu/webgpu.h>

#include "xdg-shell-client-protocol.h"

static struct wl_compositor *compositor;
static struct xdg_wm_base *wm;
static int width = 320, height = 240;
static int configured, closed, resized;

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static void ping(void *data, struct xdg_wm_base *b, uint32_t serial) {
  (void)data;
  xdg_wm_base_pong(b, serial);
}
static const struct xdg_wm_base_listener wm_listener = {ping};

static void global(void *data, struct wl_registry *r, uint32_t name, const char *iface, uint32_t version) {
  (void)data, (void)version;
  if (!strcmp(iface, wl_compositor_interface.name)) compositor = wl_registry_bind(r, name, &wl_compositor_interface, 4);
  else if (!strcmp(iface, xdg_wm_base_interface.name)) {
    wm = wl_registry_bind(r, name, &xdg_wm_base_interface, 1);
    xdg_wm_base_add_listener(wm, &wm_listener, NULL);
  }
}
static void global_remove(void *d, struct wl_registry *r, uint32_t name) { (void)d, (void)r, (void)name; }
static const struct wl_registry_listener registry_listener = {global, global_remove};

static void xs_configure(void *d, struct xdg_surface *s, uint32_t serial) {
  (void)d;
  xdg_surface_ack_configure(s, serial);
  configured = 1;
}
static const struct xdg_surface_listener xs_listener = {xs_configure};

static void top_configure(void *d, struct xdg_toplevel *t, int32_t w, int32_t h, struct wl_array *states) {
  (void)d, (void)t, (void)states;
  if (w > 0 && h > 0 && (w != width || h != height)) {
    width = w;
    height = h;
    resized = 1;
  }
}
static void top_close(void *d, struct xdg_toplevel *t) {
  (void)d, (void)t;
  closed = 1;
}
static const struct xdg_toplevel_listener top_listener = {top_configure, top_close};

/* The frame callback of each frame (its number in `data`): from its submit to when it is on the page. */
static double *submitted, *latency;
static long nframes, nlat;
static void shown(void *data, struct wl_callback *cb, uint32_t time) {
  (void)time;
  long i = (long)(intptr_t)data;
  if (latency && i < nframes) latency[nlat++] = now_ms() - submitted[i];
  wl_callback_destroy(cb);
}
static const struct wl_callback_listener shown_listener = {shown};

static const char *shader =
    "struct Out { @builtin(position) pos: vec4f, @location(0) color: vec3f };\n"
    "@group(0) @binding(0) var<uniform> tint: vec4f;\n"
    "@vertex fn vs(@location(0) pos: vec2f, @location(1) color: vec3f) -> Out {\n"
    "  return Out(vec4f(pos, 0.0, 1.0), color);\n"
    "}\n"
    "@fragment fn fs(v: Out) -> @location(0) vec4f { return vec4f(v.color, 1.0) * tint; }\n";

/* What a callback gives back. */
struct answer {
  int done;
  uint32_t status;
  void *object;
  char message[256];
};

static void keep(struct answer *a, uint32_t status, void *object, WGPUStringView m) {
  a->done = 1;
  a->status = status;
  a->object = object;
  size_t n = m.data ? (m.length == WGPU_STRLEN ? strlen(m.data) : m.length) : 0;
  if (n >= sizeof a->message) n = sizeof a->message - 1;
  memcpy(a->message, m.data ? m.data : "", n);
  a->message[n] = 0;
  for (char *p = a->message; *p; p++)
    if (*p == '\n') *p = ' ';
}

static void on_adapter(WGPURequestAdapterStatus s, WGPUAdapter a, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, a, m);
}
static void on_device(WGPURequestDeviceStatus s, WGPUDevice d, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, d, m);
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
static void on_lost(WGPUDevice const *d, WGPUDeviceLostReason reason, WGPUStringView m, void *u1, void *u2) {
  (void)d, (void)u2;
  keep(u1, reason, NULL, m);
}
static void on_error(WGPUDevice const *d, WGPUErrorType type, WGPUStringView m, void *u1, void *u2) {
  (void)d, (void)u1, (void)u2;
  printf("uncaptured-error %d %.*s\n", (int)type, (int)(m.length == WGPU_STRLEN ? strlen(m.data) : m.length), m.data);
}

static WGPUInstance instance;

/* libwebgpu's ring (h5ring.h): only for --lose-ring. */
extern uint32_t *h5_begin(int op, int nargs, size_t bytes);
extern void h5_end(void);

/* Waits for `f` (as long as it takes); "wait-error STATUS" and exit 5 if it never can be (the GPU worker went). */
static void wait_for(WGPUFuture f) {
  WGPUFutureWaitInfo info = {f, 0};
  WGPUWaitStatus s;
  while ((s = wgpuInstanceWaitAny(instance, 1, &info, UINT64_MAX)) == WGPUWaitStatus_TimedOut);
  if (s != WGPUWaitStatus_Success) {
    printf("wait-error %u\n", s);
    exit(5);
  }
}

static int cmp(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

static const char *names[] = {"?", "no-error", "validation", "out-of-memory", "internal", "unknown"};

int main(int argc, char **argv) {
  double start = now_ms();
  long frames = 0, bench = 0;
  int immediate = 0, lose = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--frames") && i + 1 < argc) frames = atol(argv[++i]);
    else if (!strcmp(argv[i], "--size") && i + 1 < argc) sscanf(argv[++i], "%dx%d", &width, &height);
    else if (!strcmp(argv[i], "--bench") && i + 1 < argc) bench = atol(argv[++i]);
    else if (!strcmp(argv[i], "--immediate")) immediate = 1;
    else if (!strcmp(argv[i], "--lose-ring")) lose = 1;
  }
  setvbuf(stdout, NULL, _IOLBF, 0);

  struct wl_display *display = wl_display_connect(NULL);
  if (!display) {
    fprintf(stderr, "wgpu-triangle: no Wayland display\n");
    return 1;
  }
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);
  if (!compositor || !wm) {
    fprintf(stderr, "wgpu-triangle: the display has no wl_compositor or xdg_wm_base\n");
    return 1;
  }
  struct wl_surface *surface = wl_compositor_create_surface(compositor);
  struct xdg_surface *xs = xdg_wm_base_get_xdg_surface(wm, surface);
  xdg_surface_add_listener(xs, &xs_listener, NULL);
  struct xdg_toplevel *top = xdg_surface_get_toplevel(xs);
  xdg_toplevel_add_listener(top, &top_listener, NULL);
  xdg_toplevel_set_title(top, "wgpu-triangle");
  xdg_toplevel_set_app_id(top, "wgpu-triangle");
  wl_surface_commit(surface);
  while (!configured)
    if (wl_display_dispatch(display) < 0) return 1;

  WGPUInstanceFeatureName timed = WGPUInstanceFeatureName_TimedWaitAny;
  instance = wgpuCreateInstance(&(WGPUInstanceDescriptor){.requiredFeatureCount = 1, .requiredFeatures = &timed});
  if (!instance) {
    fprintf(stderr, "wgpu-triangle: no instance\n");
    return 1;
  }
  WGPUSurfaceSourceWaylandSurface source = {.chain = {.sType = WGPUSType_SurfaceSourceWaylandSurface}, .display = display, .surface = surface};
  WGPUSurface wsurface = wgpuInstanceCreateSurface(instance, &(WGPUSurfaceDescriptor){.nextInChain = &source.chain});

  struct answer adapter = {0}, device = {0}, lost = {0};
  double t0 = now_ms();
  wait_for(wgpuInstanceRequestAdapter(instance, &(WGPURequestAdapterOptions){.compatibleSurface = wsurface},
                                      (WGPURequestAdapterCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_adapter, .userdata1 = &adapter}));
  if (adapter.status != WGPURequestAdapterStatus_Success) {
    printf("no-adapter %u %s\n", adapter.status, adapter.message);
    return 3;
  }
  double t1 = now_ms();
  WGPUAdapterInfo info = {0};
  wgpuAdapterGetInfo(adapter.object, &info);
  printf("adapter %.*s | %.*s | %.*s\n", (int)info.vendor.length, info.vendor.data, (int)info.architecture.length, info.architecture.data,
         (int)info.description.length, info.description.data);
  wgpuAdapterInfoFreeMembers(info);
  WGPUDeviceDescriptor dd = {
      .deviceLostCallbackInfo = {.mode = WGPUCallbackMode_AllowProcessEvents, .callback = on_lost, .userdata1 = &lost},
      .uncapturedErrorCallbackInfo = {.callback = on_error},
  };
  wait_for(wgpuAdapterRequestDevice(adapter.object, &dd, (WGPURequestDeviceCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_device, .userdata1 = &device}));
  if (device.status != WGPURequestDeviceStatus_Success) {
    printf("no-device %u %s\n", device.status, device.message);
    return 4;
  }
  WGPUDevice dev = device.object;
  printf("request-ms %.2f %.2f\n", t1 - t0, now_ms() - t1);
  WGPUQueue queue = wgpuDeviceGetQueue(dev);

  /* Timed waits for what does not happen (the device lost): at once (0), and after 50 ms. */
  WGPUFutureWaitInfo never = {wgpuDeviceGetLostFuture(dev), 0};
  WGPUWaitStatus w0 = wgpuInstanceWaitAny(instance, 1, &never, 0);
  double tw = now_ms();
  WGPUWaitStatus w50 = wgpuInstanceWaitAny(instance, 1, &never, 50000000u);
  printf("wait-timeout %u %u %.1f\n", w0, w50, now_ms() - tw);
  if (lose) {
    /* An op in the library's own range that no command has. */
    if (h5_begin(0x18ff, 0, 0)) h5_end();
    struct answer w = {0};
    wait_for(wgpuQueueOnSubmittedWorkDone(queue, (WGPUQueueWorkDoneCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_done, .userdata1 = &w}));
    printf("not-lost\n");
    return 6;
  }

  /* An error, as the browser's WebGPU reports it: a buffer of usages that do not go together. */
  struct answer scope = {0};
  wgpuDevicePushErrorScope(dev, WGPUErrorFilter_Validation);
  WGPUBuffer bad = wgpuDeviceCreateBuffer(dev, &(WGPUBufferDescriptor){.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_Storage, .size = 16});
  wait_for(wgpuDevicePopErrorScope(dev, (WGPUPopErrorScopeCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_pop, .userdata1 = &scope}));
  printf("error-scope %s %.120s\n", scope.status < 6 ? names[scope.status] : "?", scope.message);
  wgpuBufferRelease(bad);

  WGPUSurfaceCapabilities caps = {0};
  wgpuSurfaceGetCapabilities(wsurface, adapter.object, &caps);
  WGPUTextureFormat format = caps.formats[0];
  wgpuSurfaceCapabilitiesFreeMembers(caps);
  WGPUSurfaceConfiguration config = {
      .device = dev,
      .format = format,
      .usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc,
      .width = (uint32_t)width,
      .height = (uint32_t)height,
      .alphaMode = WGPUCompositeAlphaMode_Opaque,
      .presentMode = immediate ? WGPUPresentMode_Immediate : WGPUPresentMode_Fifo,
  };
  wgpuSurfaceConfigure(wsurface, &config);

  WGPUShaderSourceWGSL wgsl = {.chain = {.sType = WGPUSType_ShaderSourceWGSL}, .code = {shader, WGPU_STRLEN}};
  WGPUShaderModule module = wgpuDeviceCreateShaderModule(dev, &(WGPUShaderModuleDescriptor){.nextInChain = &wgsl.chain});
  /* The triangle: position, colour (orange). */
  static const float vertices[] = {-0.5f, -0.5f, 1.0f, 0.5f, 0.0f, 0.5f, -0.5f, 1.0f, 0.5f, 0.0f, 0.0f, 0.5f, 1.0f, 0.5f, 0.0f};
  WGPUBuffer vb = wgpuDeviceCreateBuffer(dev, &(WGPUBufferDescriptor){.usage = WGPUBufferUsage_Vertex | WGPUBufferUsage_CopyDst, .size = sizeof vertices});
  wgpuQueueWriteBuffer(queue, vb, 0, vertices, sizeof vertices);
  static const float white[4] = {1, 1, 1, 1};
  WGPUBuffer ub = wgpuDeviceCreateBuffer(dev, &(WGPUBufferDescriptor){.usage = WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst, .size = 256});
  wgpuQueueWriteBuffer(queue, ub, 0, white, sizeof white);
  WGPUVertexAttribute attrs[] = {{.format = WGPUVertexFormat_Float32x2, .offset = 0, .shaderLocation = 0}, {.format = WGPUVertexFormat_Float32x3, .offset = 8, .shaderLocation = 1}};
  WGPUVertexBufferLayout layout = {.stepMode = WGPUVertexStepMode_Vertex, .arrayStride = 20, .attributeCount = 2, .attributes = attrs};
  WGPUColorTargetState target = {.format = format, .writeMask = WGPUColorWriteMask_All};
  WGPUFragmentState fragment = {.module = module, .entryPoint = {"fs", WGPU_STRLEN}, .targetCount = 1, .targets = &target};
  WGPURenderPipeline pipeline = wgpuDeviceCreateRenderPipeline(dev, &(WGPURenderPipelineDescriptor){
      .vertex = {.module = module, .entryPoint = {"vs", WGPU_STRLEN}, .bufferCount = 1, .buffers = &layout},
      .primitive = {.topology = WGPUPrimitiveTopology_TriangleList},
      .multisample = {.count = 1, .mask = 0xffffffffu},
      .fragment = &fragment,
  });
  WGPUBindGroupLayout bgl = wgpuRenderPipelineGetBindGroupLayout(pipeline, 0);
  WGPUBindGroupEntry entry = {.binding = 0, .buffer = ub, .offset = 0, .size = 16};
  WGPUBindGroup group = wgpuDeviceCreateBindGroup(dev, &(WGPUBindGroupDescriptor){.layout = bgl, .entryCount = 1, .entries = &entry});

  if (bench > 0) {
    /* N setBindGroup + draw pairs into an offscreen pass: put into the ring, then carried out (work done). */
    WGPUTexture off = wgpuDeviceCreateTexture(dev, &(WGPUTextureDescriptor){.usage = WGPUTextureUsage_RenderAttachment, .dimension = WGPUTextureDimension_2D,
                                                                            .size = {64, 64, 1}, .format = format, .mipLevelCount = 1, .sampleCount = 1});
    WGPUTextureView offv = wgpuTextureCreateView(off, NULL);
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassColorAttachment ca = {.view = offv, .depthSlice = WGPU_DEPTH_SLICE_UNDEFINED, .loadOp = WGPULoadOp_Clear, .storeOp = WGPUStoreOp_Store};
    WGPURenderPassEncoder pass = wgpuCommandEncoderBeginRenderPass(enc, &(WGPURenderPassDescriptor){.colorAttachmentCount = 1, .colorAttachments = &ca});
    wgpuRenderPassEncoderSetPipeline(pass, pipeline);
    wgpuRenderPassEncoderSetVertexBuffer(pass, 0, vb, 0, WGPU_WHOLE_SIZE);
    double b0 = now_ms();
    for (long i = 0; i < bench; i++) {
      wgpuRenderPassEncoderSetBindGroup(pass, 0, group, 0, NULL);
      wgpuRenderPassEncoderDraw(pass, 3, 1, 0, 0);
    }
    double b1 = now_ms();
    wgpuRenderPassEncoderEnd(pass);
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    struct answer work = {0};
    wait_for(wgpuQueueOnSubmittedWorkDone(queue, (WGPUQueueWorkDoneCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_done, .userdata1 = &work}));
    double b2 = now_ms();
    wgpuCommandBufferRelease(cb);
    wgpuRenderPassEncoderRelease(pass);
    wgpuCommandEncoderRelease(enc);
    for (long i = 0; i < bench; i++) wgpuQueueWriteBuffer(queue, ub, 0, white, sizeof white);
    double b3 = now_ms();
    /* Round trips, 201 of each in a row: the ring alone (requestAdapter for a backend the browser has not: the worker
     * answers it at once, through the event ring), and work done with nothing new submitted (the browser's promise too). */
    double *rt = calloc(2 * 201, sizeof *rt), *wd = rt + 201;
    for (int i = 0; i < 201; i++) {
      double r0 = now_ms();
      struct answer a = {0};
      wait_for(wgpuInstanceRequestAdapter(instance, &(WGPURequestAdapterOptions){.backendType = WGPUBackendType_Vulkan},
                                          (WGPURequestAdapterCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_adapter, .userdata1 = &a}));
      rt[i] = now_ms() - r0;
    }
    for (int i = 0; i < 201; i++) {
      double r0 = now_ms();
      struct answer w = {0};
      wait_for(wgpuQueueOnSubmittedWorkDone(queue, (WGPUQueueWorkDoneCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_done, .userdata1 = &w}));
      wd[i] = now_ms() - r0;
    }
    qsort(rt, 201, sizeof *rt, cmp);
    qsort(wd, 201, sizeof *wd, cmp);
    printf("bench %ld draw-put %.1f ns draw-end-to-end %.1f ns write-put %.1f ns round-trip %.1f us p90 %.1f us work-done %.1f us p90 %.1f us\n", bench,
           (b1 - b0) * 1e6 / (2 * bench), (b2 - b0) * 1e6 / (2 * bench), (b3 - b2) * 1e6 / bench, rt[100] * 1e3, rt[180] * 1e3, wd[100] * 1e3, wd[180] * 1e3);
    free(rt);
    wgpuTextureViewRelease(offv);
    wgpuTextureRelease(off);
  }

  double *times = frames > 0 ? calloc((size_t)frames, sizeof *times) : NULL;
  nframes = frames;
  submitted = frames > 0 ? calloc((size_t)frames, sizeof *submitted) : NULL;
  latency = frames > 0 ? calloc((size_t)frames, sizeof *latency) : NULL;
  double last = 0;
  long done = 0;
  for (;;) {
    /* What came on the connection, without waiting for it (the frames are paced by present). */
    while (wl_display_prepare_read(display) != 0) wl_display_dispatch_pending(display);
    wl_display_flush(display);
    struct pollfd pfd = {wl_display_get_fd(display), POLLIN, 0};
    if (poll(&pfd, 1, 0) > 0) wl_display_read_events(display);
    else wl_display_cancel_read(display);
    if (wl_display_dispatch_pending(display) < 0) return 1;
    wgpuInstanceProcessEvents(instance);
    if (closed) {
      printf("close\n");
      return 0;
    }
    if (resized) {
      resized = 0;
      config.width = (uint32_t)width;
      config.height = (uint32_t)height;
      wgpuSurfaceConfigure(wsurface, &config);
      printf("configure %d %d\n", width, height);
    }
    WGPUSurfaceTexture st;
    wgpuSurfaceGetCurrentTexture(wsurface, &st);
    if (st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal && st.status != WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal) {
      fprintf(stderr, "wgpu-triangle: no texture to draw into (%d)\n", st.status);
      return 1;
    }
    WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(dev, NULL);
    WGPURenderPassColorAttachment ca = {.view = view, .depthSlice = WGPU_DEPTH_SLICE_UNDEFINED, .loadOp = WGPULoadOp_Clear, .storeOp = WGPUStoreOp_Store,
                                        .clearValue = {0.0, 0.25, 0.5, 1.0}};
    WGPURenderPassEncoder pass = wgpuCommandEncoderBeginRenderPass(enc, &(WGPURenderPassDescriptor){.colorAttachmentCount = 1, .colorAttachments = &ca});
    wgpuRenderPassEncoderSetPipeline(pass, pipeline);
    wgpuRenderPassEncoderSetBindGroup(pass, 0, group, 0, NULL);
    wgpuRenderPassEncoderSetVertexBuffer(pass, 0, vb, 0, WGPU_WHOLE_SIZE);
    wgpuRenderPassEncoderDraw(pass, 3, 1, 0, 0);
    wgpuRenderPassEncoderEnd(pass);
    int last_frame = frames > 0 && done + 1 >= frames;
    WGPUBuffer readback = NULL;
    uint32_t row = ((uint32_t)width * 4 + 255) & ~255u;
    if (last_frame) {
      /* The last frame read back, from the surface's texture. */
      readback = wgpuDeviceCreateBuffer(dev, &(WGPUBufferDescriptor){.usage = WGPUBufferUsage_CopyDst | WGPUBufferUsage_MapRead, .size = (uint64_t)row * (uint32_t)height});
      wgpuCommandEncoderCopyTextureToBuffer(enc, &(WGPUTexelCopyTextureInfo){.texture = st.texture, .aspect = WGPUTextureAspect_All},
                                            &(WGPUTexelCopyBufferInfo){.layout = {.bytesPerRow = row, .rowsPerImage = (uint32_t)height}, .buffer = readback},
                                            &(WGPUExtent3D){(uint32_t)width, (uint32_t)height, 1});
    }
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    struct wl_callback *frame = wl_surface_frame(surface);
    wl_callback_add_listener(frame, &shown_listener, (void *)(intptr_t)done);
    if (submitted && done < frames) submitted[done] = now_ms();
    wgpuQueueSubmit(queue, 1, &cb);
    wgpuSurfacePresent(wsurface);
    wgpuCommandBufferRelease(cb);
    wgpuRenderPassEncoderRelease(pass);
    wgpuCommandEncoderRelease(enc);
    wgpuTextureViewRelease(view);
    wgpuTextureRelease(st.texture);
    double t = now_ms();
    if (done == 0) printf("first-frame %.1f\n", t - start);
    if (times && done > 0 && done <= frames) times[done - 1] = t - last;
    last = t;
    done++;
    if (readback) {
      struct answer map = {0};
      wait_for(wgpuBufferMapAsync(readback, WGPUMapMode_Read, 0, WGPU_WHOLE_MAP_SIZE, (WGPUBufferMapCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_map, .userdata1 = &map}));
      const uint8_t *px = wgpuBufferGetConstMappedRange(readback, 0, WGPU_WHOLE_MAP_SIZE);
      if (map.status != WGPUMapAsyncStatus_Success || !px) {
        printf("map-failed %u %s\n", map.status, map.message);
        return 1;
      }
      /* RGBA whichever way the format has it. */
      int bgra = format == WGPUTextureFormat_BGRA8Unorm || format == WGPUTextureFormat_BGRA8UnormSrgb;
      const uint8_t *c = px + (size_t)(height / 2) * row + (size_t)(width / 2) * 4, *k = px + 4 * row + 4 * 4;
      printf("pixel center %d %d %d %d\n", c[bgra ? 2 : 0], c[1], c[bgra ? 0 : 2], c[3]);
      printf("pixel corner %d %d %d %d\n", k[bgra ? 2 : 0], k[1], k[bgra ? 0 : 2], k[3]);
      wgpuBufferUnmap(readback);
      wgpuBufferRelease(readback);
      long n = frames - 1 > 0 ? frames - 1 : 1;
      qsort(times, (size_t)n, sizeof *times, cmp);
      double sum = 0;
      for (long i = 0; i < n; i++) sum += times[i];
      printf("frames %ld mean %.2f median %.2f p95 %.2f\n", frames, sum / n, times[n / 2], times[(long)(n * 0.95)]);
      if (nlat > 0) {
        qsort(latency, (size_t)nlat, sizeof *latency, cmp);
        printf("submit-to-shown median %.2f p95 %.2f\n", latency[nlat / 2], latency[(long)(nlat * 0.95)]);
      }
      /* The device goes: its lost callback says so (as the browser's WebGPU does). */
      wgpuDeviceDestroy(dev);
      for (double end = now_ms() + 5000; !lost.done && now_ms() < end;) {
        wgpuInstanceProcessEvents(instance);
        struct timespec ms = {0, 1000000};
        nanosleep(&ms, NULL);
      }
      printf("device-lost %s\n", lost.done ? (lost.status == WGPUDeviceLostReason_Destroyed ? "destroyed" : "other") : "none");
      return 0;
    }
  }
}
