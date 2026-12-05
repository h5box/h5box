// internalBinding(): every binding Node's lib/ asks for, created on first use.
// A binding this runtime lacks yields an empty object, so a module that only
// destructures it still loads; using what is missing fails at that point.
// The modules of those start-up does not use are compiled then too (lazy.ts).

import { getCLIOptionsInfo, splitNodeOptions, type CommandLine } from '../cli.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { errmessage, errname, errorMap, uvConstants } from '../uv.ts';
import { createAsyncContextFrameBinding } from '../asynccontext.ts';
import { lazy } from '../lazy.ts';
import { createBlobBinding } from './blob.ts';
import type * as BlockList from './blocklist.ts';
import { createBufferBinding, createEncodingBinding, createStringDecoderBinding } from './buffer.ts';
import type * as Cares from './cares.ts';
import type * as Crypto from './crypto.ts';
import { createDiagnosticsChannels } from './diagnostics.ts';
import {
  PROCESS_CONFIG,
  createAsyncWrapBinding,
  createConfigBinding,
  createCredentialsBinding,
  createErrorsBinding,
  createMksnapshotBinding,
  createOsBinding,
  createPerformanceBinding,
  createProcessMethodsBinding,
  createTaskQueueBinding,
  createTimersBinding,
  createTraceEventsBinding,
  createTypesBinding,
  createUtilBinding,
  createV8Binding,
  type TickState,
} from './core.ts';
import { createFsBinding, createFsDirBinding, createFsEventBinding } from './fs.ts';
import { createHistogramBinding } from './histogram.ts';
import type * as Http2 from './http2.ts';
import type * as HttpParser from './http_parser.ts';
import { createIcuBinding } from './icu.ts';
import { createInspectorBinding } from './inspector.ts';
import type * as JsStream from './js_stream.ts';
import { Messaging, WakeTable } from './messaging.ts';
import { createModuleBindings } from './modules.ts';
import { createProcessWrapBinding, createSignalWrapBinding, createSpawnSyncBinding } from './process.ts';
// --- node tls (begin) ---
import type * as Tls from './tls.ts';
// --- node tls (end) ---
import type * as Udp from './udp.ts';
import {
  createPipeBinding,
  createStreamWrapBinding,
  createTcpBinding,
  createTtyBinding,
  type StreamContext,
} from './stream.ts';
import { createIpcSerdesBinding, createSerdesBinding } from './serdes.ts';
import type * as Sqlite from './sqlite.ts';
import { createUrlBinding } from './url.ts';
import type * as Wasi from './wasi.ts';
import type * as WebStorage from './webstorage.ts';
import { createWorkerBinding } from './worker.ts';
import type * as Zlib from './zlib.ts';

/** Node's constants binding as the build host (Linux, like the box) reports it: tools/nodejs/build.mjs. */
declare const NODE_CONSTANTS: AnyObject;

function nullProto<T extends object>(o: T): T {
  if (Object.getPrototypeOf(o) !== null) Object.setPrototypeOf(o, null);
  for (const v of Object.values(o)) if (v && typeof v === 'object') nullProto(v);
  return o;
}

export interface BuiltinsHooks {
  builtinIds: string[];
  compileFunction(id: string): unknown;
  setInternalLoaders(internalBinding: unknown, require: (id: string) => any): void;
  cli: CommandLine;
}

export interface Bindings {
  (name: string): Binding | undefined;
  /** process.nextTick's queue runner (task_queue.setTickCallback). */
  tickCallback: (() => void) | null;
  ticksPending(): boolean;
  /** What the per-context scripts exported (DOMException, ...). */
  setPerContextExports(exports: AnyObject): void;
}

export function createBindings(rt: Runtime, hooks: BuiltinsHooks): Bindings {
  const cache = new Map<string, Binding>();
  let perContext: AnyObject = {};
  let ticks: TickState | null = null;
  const streams: StreamContext = { rt, state: new Int32Array(5) };
  let h2: ReturnType<typeof Http2.createHttp2Bindings> | null = null;
  const http2 = (): ReturnType<typeof Http2.createHttp2Bindings> => (h2 ??= lazy<typeof Http2>('http2').createHttp2Bindings(streams));
  let ms: Messaging | null = null;
  const messaging = (): Messaging =>
    (ms ??= new Messaging(
      rt,
      () => perContext,
      new WakeTable(rt.thread?.wake, rt.ctx.tid),
      rt.thread?.slot ?? 0,
      rt.thread?.fdLedger,
    ));
  const channels = createDiagnosticsChannels();


  const factories: Record<string, () => Binding> = {
    builtins: () => ({
      builtinIds: hooks.builtinIds,
      compileFunction: hooks.compileFunction,
      setInternalLoaders: hooks.setInternalLoaders,
      hasCachedBuiltins: () => false,
      natives: {},
      config: PROCESS_CONFIG,
      builtinCategories: { cannotBeRequired: [], canBeRequired: hooks.builtinIds },
    }),
    async_context_frame: createAsyncContextFrameBinding,
    async_wrap: () => createAsyncWrapBinding(rt),
    buffer: createBufferBinding,
    cares_wrap: () => lazy<typeof Cares>('cares').createCaresBinding(rt),
    config: createConfigBinding,
    constants: () => {
      const c = nullProto(NODE_CONSTANTS);
      if (!('internal' in c)) c.internal = Object.create(null);
      if (c.zlib) {
        c.zlib.Z_MAX_CHUNK = Infinity;
        Object.freeze(c.zlib);
      }
      return c;
    },
    credentials: () => createCredentialsBinding(rt),
    crypto: () => lazy<typeof Crypto>('crypto').createCryptoBinding(rt),
    encoding_binding: createEncodingBinding,
    errors: () => createErrorsBinding(rt),
    fs: () => createFsBinding(rt),
    fs_dir: () => createFsDirBinding(rt),
    fs_event_wrap: () => createFsEventBinding(rt),
    http_parser: () => lazy<typeof HttpParser>('http_parser').createHttpParserBinding(rt),
    inspector: createInspectorBinding,
    mksnapshot: createMksnapshotBinding,
    os: () => createOsBinding(rt),
    performance: () => Object.assign(createPerformanceBinding(rt), createHistogramBinding(rt)),
    pipe_wrap: () => createPipeBinding(streams),
    process_methods: () => createProcessMethodsBinding(rt, hooks.cli.argv, hooks.cli.execArgv),
    process_wrap: () => createProcessWrapBinding(streams),
    signal_wrap: () => createSignalWrapBinding(rt),
    spawn_sync: () => createSpawnSyncBinding(rt),
    stream_wrap: () => createStreamWrapBinding(streams),
    string_decoder: createStringDecoderBinding,
    symbols: () => rt.symbols,
    task_queue: () => {
      ticks = createTaskQueueBinding(rt);
      return ticks.binding;
    },
    tcp_wrap: () => createTcpBinding(streams),
    timers: () => createTimersBinding(rt),
    trace_events: createTraceEventsBinding,
    tty_wrap: () => createTtyBinding(streams),
    types: createTypesBinding,
    icu: () => createIcuBinding(rt),
    url: () => createUrlBinding(rt),
    util: () => createUtilBinding(rt),
    uv: () => {
      const uv: Binding = { errname, getErrorMap: errorMap, getErrorMessage: errmessage };
      for (const [k, value] of Object.entries(uvConstants())) {
        Object.defineProperty(uv, k, { value, enumerable: true, writable: false, configurable: false });
      }
      return uv;
    },
    v8: () => createV8Binding(rt),
    wasi: () => lazy<typeof Wasi>('wasi').createWasiBinding(rt),
    worker: () => createWorkerBinding(rt, messaging),
    zlib: () => lazy<typeof Zlib>('zlib').createZlibBinding(rt),
    options: () => ({
      getCLIOptionsValues: () => hooks.cli.options,
      getCLIOptionsInfo,
      getOptionsAsFlags: () => hooks.cli.allFlags,
      getEmbedderOptions: () => ({ shouldNotRegisterESMLoader: false, noGlobalSearchPaths: false, noBrowserGlobals: false, hasEmbedderPreload: false }),
      getEnvOptionsInputType: () => new Map(),
      getNamespaceOptionsInputType: () => new Map(),
      parseNodeOptionsEnvVar: splitNodeOptions,
      envSettings: { kAllowedInEnvvar: 0, kDisallowedInEnvvar: 1 },
      types: { kNoOp: 0, kV8Option: 1, kBoolean: 2, kInteger: 3, kUInteger: 4, kString: 5, kHostPort: 6, kStringList: 7 },
    }),
    messaging: () => messaging().binding(),
    report: () => {
      // Diagnostic reports are not produced; the settings are kept for the getters.
      const settings: AnyObject = { compact: false, directory: '', filename: '', signal: 'SIGUSR2', excludeEnv: false, excludeNetwork: false };
      const b: Binding = { writeReport: () => '', getReport: () => '{"libuv":[]}' };
      for (const key of Object.keys(settings)) {
        const Name = key[0].toUpperCase() + key.slice(1);
        b[`get${Name}`] = () => settings[key];
        b[`set${Name}`] = (v: unknown) => (settings[key] = v);
      }
      for (const when of ['UncaughtException', 'FatalError', 'Signal']) {
        b[`shouldReportOn${when}`] = () => false;
        b[`setReportOn${when}`] = () => {};
      }
      return b;
    },
    permission: () => ({ has: () => true }),
    sea: () => ({ isSea: () => false, isExperimentalSeaWarningNeeded: () => false, isVfsEnabled: () => false, isVfsArchiveEnabled: () => false }),
    heap_utils: () => ({}),
    serdes: () => createSerdesBinding(rt),
    ipc_serdes: () => createIpcSerdesBinding(rt),
    wasm_web_api: () => createWasmWebApiBinding(),
    profiler: () => ({ setCoverageDirectory() {}, setSourceMapCacheGetter() {}, takeCoverage() {}, stopCoverage() {} }),
    diagnostics_channel: () => channels.binding,
    sqlite: () => lazy<typeof Sqlite>('sqlite').createSqliteBinding(rt, channels),
    blob: () => createBlobBinding(rt),
    udp_wrap: () => lazy<typeof Udp>('udp').createUdpBinding(streams),
    http2: () => http2().http2,
    stream_pipe: () => http2().streamPipe,
    // --- node tls (begin) ---
    tls_wrap: () => lazy<typeof Tls>('tls').createTlsWrapBinding(streams),
    // --- node tls (end) ---
    js_stream: () => lazy<typeof JsStream>('js_stream').createJsStreamBinding(streams),
    block_list: () => lazy<typeof BlockList>('blocklist').createBlockListBinding(),
    webstorage: () => lazy<typeof WebStorage>('webstorage').createWebStorageBinding(rt),
    ...createModuleBindings(rt),
  };

  const bindings = ((name: string): Binding | undefined => {
    let b = cache.get(name);
    if (!b) {
      const make = factories[name];
      b = make ? make() : {};
      cache.set(name, b);
    }
    return b;
  }) as Bindings;
  bindings.tickCallback = null;
  Object.defineProperty(bindings, 'tickCallback', { get: () => ticks?.callback ?? null });
  bindings.ticksPending = () => ticks?.pending() ?? false;
  bindings.setPerContextExports = (exports) => {
    perContext = exports;
  };
  return bindings;
}

interface WasmStreamState {
  setURL(url: string): void;
  push(chunk: unknown): void;
  finish(): void;
  abort(err: unknown): void;
}

/**
 * Mirrors src/node_wasm_web_api.cc: wires WebAssembly.compileStreaming and
 * WebAssembly.instantiateStreaming to lib/internal/wasm_web_api.js so they
 * validate and stream the box's undici Response instead of calling the host's
 * streaming methods (which reject foreign Response instances).
 */
function createWasmWebApiBinding(): Binding {
  const wasm = WebAssembly as unknown as AnyObject;
  const compile = wasm.compile as (bytes: BufferSource) => Promise<WebAssembly.Module>;
  const instantiate = wasm.instantiate as (bytes: BufferSource, imports?: WebAssembly.Imports) => Promise<WebAssembly.WebAssemblyInstantiatedSource>;
  return {
    setImplementation(impl: (state: WasmStreamState, source: unknown) => void) {
      const stream = <T>(source: unknown, run: (bytes: Uint8Array<ArrayBuffer>) => Promise<T>): Promise<T> =>
        new Promise<T>((resolve, reject) => {
          const chunks: Uint8Array<ArrayBuffer>[] = [];
          let total = 0;
          let done = false;
          const state: WasmStreamState = {
            setURL() {},
            push(chunk: unknown) {
              if (done) return;
              let copy: Uint8Array<ArrayBuffer>;
              if (ArrayBuffer.isView(chunk)) {
                copy = new Uint8Array(chunk.byteLength);
                copy.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
              } else if (chunk instanceof ArrayBuffer) {
                copy = new Uint8Array(chunk.byteLength);
                copy.set(new Uint8Array(chunk));
              } else {
                throw Object.assign(new TypeError('chunk must be an ArrayBufferView or an ArrayBuffer'), { code: 'ERR_INVALID_ARG_TYPE' });
              }
              chunks.push(copy);
              total += copy.byteLength;
            },
            finish() {
              if (done) return;
              done = true;
              let bytes: Uint8Array<ArrayBuffer>;
              if (chunks.length === 1) {
                bytes = chunks[0];
              } else {
                bytes = new Uint8Array(total);
                let off = 0;
                for (const c of chunks) {
                  bytes.set(c, off);
                  off += c.byteLength;
                }
              }
              chunks.length = 0;
              Promise.resolve(run(bytes)).then(resolve, reject);
            },
            abort(err: unknown) {
              if (done) return;
              done = true;
              chunks.length = 0;
              reject(err);
            },
          };
          impl(state, source);
        });
      const compileStreaming = (source: unknown) => stream(source, (bytes) => compile.call(wasm, bytes));
      // V8 checks the imports before it asks for the source, which is then left unread.
      const instantiateStreaming = (source: unknown, imports?: WebAssembly.Imports) =>
        imports !== undefined && (imports === null || (typeof imports !== 'object' && typeof imports !== 'function'))
          ? Promise.reject(new TypeError('WebAssembly.instantiateStreaming(): Argument 1 must be an object'))
          : stream(source, (bytes) => (imports === undefined ? instantiate.call(wasm, bytes) : instantiate.call(wasm, bytes, imports)));
      for (const [name, fn] of [
        ['compileStreaming', compileStreaming],
        ['instantiateStreaming', instantiateStreaming],
      ] as const) {
        Object.defineProperty(fn, 'name', { value: name, configurable: true });
        Object.defineProperty(fn, 'length', { value: 1, configurable: true });
        wasm[name] = fn;
      }
    },
  };
}
