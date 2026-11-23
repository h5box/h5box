// webgpu.h on the browser's WebGPU (docs/webgpu.md): what h5box's libwebgpu (tools/toolchain/webgpu) and the GPU
// worker's side of it (webgpu.ts) agree on besides the API itself (webgpu-api.ts, generated from webgpu.yml): the
// commands of their own, the events that go back, and which methods each side carries out by hand.
// tools/gen-webgpu.mjs writes the C half (tools/toolchain/webgpu/wgpu-gen.h) from this and webgpu-api.ts.
//
// A method's command (op: webgpu-api.ts) is [the object's id][ids the library gives what it makes][the future's
// id, for a method with a callback][its arguments]. Ids are the library's, from 1, one count for every object and
// future of the process. Arguments of fixed size go as words (`direct`);
// otherwise they go as a stream after the words (commands.ts's DATA_*: inline when short, else by pointer and the
// command answers once read). In both, an argument or member is, by its kind (webgpu-api.ts):
//   u32 i32 u16 f32 bool usize e.* b.* o.*   one word (a bitflag's low 32 bits; an object's id, 0 for none)
//   u64 f64                                  two words, low first
//   s n                                      a string: its length in bytes (0xffffffff: none), then the bytes, padded to 4
//   S.<struct>                               the struct's members in turn
//   P.<struct>                               a word, 1 if the pointer is there, then the struct
//   A.<kind>                                 the count, then each element
//   x p                                      nothing (a callback's info: the library's; a native pointer: the library's)
// and a struct with nextInChain ends with its chain: for each struct in it that webgpu-api.ts knows, its sType and
// its members; then 0.

/** The ring's ops of webgpu.h: methods from METHOD_OP on (webgpu-api.ts), the library's own from OWN_OP, to END_OP. */
export const METHOD_OP = 0x1000;
export const OWN_OP = 0x1800;
export const END_OP = 0x1900;
/** Whether `op` is webgpu.h's (the GPU worker's WebGPU carries it out; OpenGL ES's are below). */
export const isWebGpu = (op: number): boolean => op >= METHOD_OP && op < END_OP;

/** The library's own commands: [op, name, words]. */
export const OWN = {
  /** (instance id, version, event ring's address): the process's event ring; answers [1, the worker's version] (0: another version). */
  instance: OWN_OP,
  /** (id): the object's last reference went (the library's count): the worker forgets it. */
  release: OWN_OP + 1,
} as const;

/**
 * Whether a method's arguments (kinds) go as words: all of fixed size, but for a last array of u32 or objects (its
 * count, then its elements: setBindGroup's dynamic offsets, submit's command buffers).
 */
export const isDirect = (args: readonly string[]): boolean =>
  args.every((k, i) => /^(u32|i32|u16|f32|bool|usize|e\.|b\.|o\.|u64|f64)/.test(k) || ((k === 'A.u32' || k.startsWith('A.o.')) && i === args.length - 1));

/**
 * The most dynamic offsets setBindGroup carries (more than any layout has: WebGPU's limits allow a few). Past it the
 * library puts the count alone, and the worker hands WebGPU one offset too many: its own validation error.
 */
export const MAX_DYNAMIC_OFFSETS = 1024;

/** What the library and the worker must agree on: a library of another version gets no adapter. */
export const WEBGPU_VERSION = 1;

/** A surface's key in the display (h5box_gpu_v1.get_surface) has this bit: EGL's do not (src/gpu/session.ts routes by it). */
export const SURFACE_KEY = 0x80000000;

/** The events the worker puts into the process's event ring (ring.ts's layout, the other way). */
export const EVENT = {
  /** (future lo, hi, status, a, b) + data: a future is done (what a and b and the data are: the method's, below). */
  future: 1,
  /** (device id, error type) + message: an error no scope caught (the device's uncaptured error callback). */
  error: 2,
} as const;
/** The event ring's size (it holds a few events: the library reads it in every wait). */
export const EVENT_RING_BYTES = 64 << 10;

/**
 * The methods whose C function the library writes by hand (wgpu.c, surface.c): what they keep in the process, or
 * answer there, or the data they take. The rest are written whole by tools/gen-webgpu.mjs (their command only).
 */
export const OWN_C = new Set([
  'instance.request_adapter',
  'instance.wait_any',
  'instance.process_events',
  'instance.create_surface',
  'instance.has_WGSL_language_feature',
  'instance.get_WGSL_language_features',
  'adapter.request_device',
  'adapter.get_limits',
  'adapter.get_features',
  'adapter.has_feature',
  'adapter.get_info',
  'device.create_buffer',
  'device.create_texture',
  'device.create_query_set',
  'device.get_queue',
  'device.get_limits',
  'device.get_features',
  'device.has_feature',
  'device.get_adapter_info',
  'device.get_lost_future',
  'device.pop_error_scope',
  'device.create_render_pipeline_async',
  'device.create_compute_pipeline_async',
  'buffer.map_async',
  'buffer.get_mapped_range',
  'buffer.get_const_mapped_range',
  'buffer.read_mapped_range',
  'buffer.write_mapped_range',
  'buffer.unmap',
  'buffer.destroy',
  'buffer.get_size',
  'buffer.get_usage',
  'buffer.get_map_state',
  'queue.submit',
  'queue.write_buffer',
  'queue.write_texture',
  'queue.on_submitted_work_done',
  'shader_module.get_compilation_info',
  'surface.configure',
  'surface.unconfigure',
  'surface.get_capabilities',
  'surface.get_current_texture',
  'surface.present',
  'texture.get_width',
  'texture.get_height',
  'texture.get_depth_or_array_layers',
  'texture.get_mip_level_count',
  'texture.get_sample_count',
  'texture.get_dimension',
  'texture.get_texture_binding_view_dimension',
  'texture.get_format',
  'texture.get_usage',
  'query_set.get_type',
  'query_set.get_count',
  'render_pass_encoder.set_immediates',
  'compute_pass_encoder.set_immediates',
  'render_bundle_encoder.set_immediates',
]);

/**
 * Methods whose commands the worker reads by hand (webgpu.ts's own()): laid out by hand at both ends (wgpu.c says how:
 * data from the process's memory, a buffer's copy in it, a texture the worker gives), or as the generator lays them out
 * but carried out by the worker itself (present: a frame for the page).
 */
export const OWN_ENCODING = new Set([
  'buffer.map_async',
  'buffer.unmap',
  'queue.write_buffer',
  'queue.write_texture',
  'surface.get_current_texture',
  'surface.present',
  'render_pass_encoder.set_immediates',
  'compute_pass_encoder.set_immediates',
  'render_bundle_encoder.set_immediates',
]);

/** Ids a method's command carries for what it makes, besides the object it returns (one id): their names. */
export const MADE: Record<string, string[]> = {
  'instance.request_adapter': ['adapter'],
  'adapter.request_device': ['device', 'queue', 'lost'],
  'device.create_render_pipeline_async': ['pipeline'],
  'device.create_compute_pipeline_async': ['pipeline'],
  'surface.get_current_texture': ['texture'],
};
