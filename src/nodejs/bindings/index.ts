// internalBinding(): every binding Node's lib/ asks for, created on first use.
// A binding this runtime lacks yields an empty object, so a module that only
// destructures it still loads; using what is missing fails at that point.
// The modules of those start-up does not use are compiled then too (lazy.ts).

import * as A from '../../shared/abi.ts';
import { splitNodeOptions, type CommandLine } from '../cli.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { errmessage, errname, errorMap, uvConstants } from '../uv.ts';
import { createAsyncContextFrameBinding } from '../asynccontext.ts';
import { lazy } from '../lazy.ts';
import { createBlobBinding } from './blob.ts';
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
    (ms ??= new Messaging(rt, () => perContext, new WakeTable(rt.thread?.wake, rt.ctx.tid), rt.thread?.slot ?? 0));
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
    constants: () => nullProto(NODE_CONSTANTS),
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
    uv: () => ({ errname, getErrorMap: errorMap, getErrorMessage: errmessage, ...uvConstants() }),
    v8: () => createV8Binding(rt),
    wasi: () => lazy<typeof Wasi>('wasi').createWasiBinding(rt),
    worker: () => createWorkerBinding(rt, messaging),
    zlib: () => lazy<typeof Zlib>('zlib').createZlibBinding(rt),
    options: () => ({
      getCLIOptionsValues: () => hooks.cli.options,
      getCLIOptionsInfo: () => ({ options: new Map(), aliases: new Map() }),
      getOptionsAsFlags: () => hooks.cli.execArgv,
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
      const b: Binding = { writeReport: () => '', getReport: () => '{}' };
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
    wasm_web_api: () => ({ setImplementation() {} }),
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
    js_stream: () => ({
      JSStream: class JSStream {
        constructor() {
          throw new Error('streams over JavaScript streams (JSStream) are not supported by this runtime yet');
        }
      },
    }),
    block_list: () => ({ AF_INET: A.AF_INET, AF_INET6: A.AF_INET6, BlockList: class BlockList {}, SocketAddress: class SocketAddress {} }),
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
