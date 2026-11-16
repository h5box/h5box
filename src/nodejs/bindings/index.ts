// internalBinding(): every binding Node's lib/ asks for, created on first use.
// A binding this runtime lacks yields an empty object, so a module that only
// destructures it still loads; using what is missing fails at that point.

import * as A from '../../shared/abi.ts';
import type { CommandLine } from '../cli.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { errmessage, errname, errorMap, uvConstants } from '../uv.ts';
import { createBufferBinding, createEncodingBinding, createStringDecoderBinding } from './buffer.ts';
import { createCaresBinding } from './cares.ts';
import { createCryptoBinding } from './crypto.ts';
import {
  PROCESS_CONFIG,
  createAsyncWrapBinding,
  createConfigBinding,
  createCredentialsBinding,
  createErrorsBinding,
  createInspectorBinding,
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
  createWorkerBinding,
  type TickState,
} from './core.ts';
import { createFsBinding, createFsDirBinding, createFsEventBinding } from './fs.ts';
import { createHttpParserBinding } from './http_parser.ts';
import { createModuleBindings } from './modules.ts';
import { createProcessWrapBinding, createSignalWrapBinding, createSpawnSyncBinding } from './process.ts';
import { withStandIns } from './standin.ts';
import {
  createPipeBinding,
  createStreamWrapBinding,
  createTcpBinding,
  createTtyBinding,
  type StreamContext,
} from './stream.ts';
import { createUrlBinding } from './url.ts';
import { createZlibBinding } from './zlib.ts';

/** Node's constants binding, and http2's, as the build host (Linux, like the box) reports them: tools/nodejs/build.mjs. */
declare const NODE_CONSTANTS: AnyObject;
declare const NODE_HTTP2_CONSTANTS: AnyObject;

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
    async_wrap: createAsyncWrapBinding,
    buffer: createBufferBinding,
    cares_wrap: () => createCaresBinding(rt),
    config: createConfigBinding,
    constants: () => NODE_CONSTANTS,
    credentials: () => createCredentialsBinding(rt),
    crypto: () => createCryptoBinding(rt),
    encoding_binding: createEncodingBinding,
    errors: () => createErrorsBinding(rt),
    fs: () => createFsBinding(rt),
    fs_dir: () => createFsDirBinding(rt),
    fs_event_wrap: () => createFsEventBinding(rt),
    http_parser: () => createHttpParserBinding(rt),
    inspector: createInspectorBinding,
    mksnapshot: createMksnapshotBinding,
    os: () => createOsBinding(rt),
    performance: () => createPerformanceBinding(rt),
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
    url: () => createUrlBinding(rt),
    util: () => createUtilBinding(rt),
    uv: () => ({ errname, getErrorMap: errorMap, getErrorMessage: errmessage, ...uvConstants() }),
    v8: () => createV8Binding(rt),
    worker: createWorkerBinding,
    zlib: () => createZlibBinding(rt),
    options: () => ({
      getCLIOptionsValues: () => hooks.cli.options,
      getCLIOptionsInfo: () => ({ options: new Map(), aliases: new Map() }),
      getOptionsAsFlags: () => hooks.cli.execArgv,
      getEmbedderOptions: () => ({ shouldNotRegisterESMLoader: false, noGlobalSearchPaths: false, noBrowserGlobals: false, hasEmbedderPreload: false }),
      getEnvOptionsInputType: () => new Map(),
      getNamespaceOptionsInputType: () => new Map(),
      parseNodeOptionsEnvVar: (s: string) => s.split(/\s+/).filter(Boolean),
      envSettings: { kAllowedInEnvvar: 0, kDisallowedInEnvvar: 1 },
      types: { kNoOp: 0, kV8Option: 1, kBoolean: 2, kInteger: 3, kUInteger: 4, kString: 5, kHostPort: 6, kStringList: 7 },
    }),
    messaging: () => ({
      DOMException: perContext.DOMException,
      exposeLazyDOMExceptionProperty(target: AnyObject) {
        Object.defineProperty(target, 'DOMException', {
          configurable: true,
          writable: true,
          enumerable: false,
          value: perContext.DOMException,
        });
      },
      structuredClone: (value: unknown, options?: { transfer?: Transferable[] }) => rt.host.structuredClone(value, options),
      setDeserializerCreateObjectFunction() {},
      MessageChannel: class MessageChannel {
        constructor() {
          throw new Error('MessageChannel is not supported by this runtime');
        }
      },
      MessagePort: class MessagePort {},
      broadcastChannel() {
        throw new Error('BroadcastChannel is not supported by this runtime');
      },
      stopMessagePort() {},
      drainMessagePort() {},
      receiveMessageOnPort() {},
      moveMessagePortToContext() {},
    }),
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
    // V8's value serializer (v8.serialize): only its header is written; values are not supported.
    serdes: () => {
      const unsupported = (): never => {
        throw new Error('v8.serialize() and v8.deserialize() are not supported by this runtime');
      };
      return {
        Serializer: class Serializer {
          private bytes: number[] = [];
          _setTreatArrayBufferViewsAsHostObjects(): void {}
          writeHeader(): void {
            this.bytes.push(0xff, 15);
          }
          releaseBuffer(): Uint8Array {
            const out = rt.require('buffer').Buffer.from(this.bytes);
            this.bytes = [];
            return out;
          }
          writeValue = unsupported;
        },
        Deserializer: class Deserializer {
          readHeader = unsupported;
          readValue = unsupported;
        },
      };
    },
    wasm_web_api: () => ({ setImplementation() {} }),
    profiler: () => ({ setCoverageDirectory() {}, setSourceMapCacheGetter() {}, takeCoverage() {}, stopCoverage() {} }),
    diagnostics_channel: () => ({ subscribers: new Uint32Array(0), linkNativeChannel() {}, notifyChannelActive() {}, notifyChannelInactive() {} }),
    blob: () => ({
      createBlob() {
        throw new Error('Blob is not supported by this runtime');
      },
      storeDataObject() {},
      getDataObject() {},
      revokeObjectURL() {},
      concat() {},
      createBlobFromFilePath() {},
    }),
    udp_wrap: () => ({
      UDP: class UDP {
        constructor() {
          throw new Error('dgram is not supported by this runtime yet');
        }
      },
      SendWrap: class SendWrap {},
      constants: { UV_UDP_IPV6ONLY: 1, UV_UDP_REUSEADDR: 4, UV_UDP_REUSEPORT: 8 },
    }),
    // HTTP/2 is not implemented; its constants let http2 (and modules that read them) load.
    http2: () =>
      withStandIns('http2', {
        constants: NODE_HTTP2_CONSTANTS,
        settingsBuffer: new Uint32Array(16),
        optionsBuffer: new Uint32Array(16),
        sessionState: new Float64Array(16),
        streamState: new Float64Array(16),
        refreshDefaultSettings() {},
        setCallbackFunctions() {},
        nameForErrorCode: (code: number) => `NGHTTP2_ERROR_${code}`,
      }),
    tls_wrap: () => ({
      TLSWrap: class TLSWrap {
        constructor() {
          throw new Error('TLS is not supported by this runtime yet');
        }
      },
      wrap() {
        throw new Error('TLS is not supported by this runtime yet');
      },
      HAVE_SSL_TRACE: 0,
    }),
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
