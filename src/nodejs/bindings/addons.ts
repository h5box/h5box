// process.dlopen: Node-API addons. A native addon (a .node file of machine
// code for a real CPU) cannot run in a box, which runs WebAssembly only; one
// built for WebAssembly can. Such an addon is a WebAssembly module that
// imports Node-API's functions (module "napi") and exports
// napi_register_wasm_v1, malloc, free and its function table: what emnapi
// builds from C/C++ (clang or Emscripten), and napi-rs from Rust. It is
// instantiated with emnapi's Node-API in JavaScript (MIT; bundled into the
// runtime's data as internal/deps/emnapi by tools/nodejs/build.mjs) and, when
// it imports WASI, node:wasi with the whole file system preopened, as a
// native addon would see it. What its init returns becomes module.exports, as
// Node's napi_module_register_by_symbol does. Machine code is refused with
// what it is and what to use instead (the image's stand-ins say, see
// src/nodejs/standins.cjs).
//
// Not done: WebAssembly threads (an addon that imports wasi.thread-spawn needs
// a worker per thread, which napi-rs's own loaders start; load it with those),
// and dlopen flags (there is no symbol namespace to share).

import type { AnyObject, Runtime } from '../runtime.ts';
import { errmessage } from '../uv.ts';
import { imageStandins, readBytes } from './modules.ts';

let loading = false;
/** Whether an addon is loading now: lib/wasi.js does not warn that WASI is experimental for it (bootstrap.ts). */
export const loadingWasmAddon = (): boolean => loading;

const isWasm = (b: Uint8Array): boolean => b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;

/** What kind of machine code a file with these first bytes is, or null for none known. */
function machineCode(b: Uint8Array): string | null {
  if (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) {
    const cpus: Record<number, string> = { 0x03: 'x86', 0x15: 'PowerPC 64', 0x16: 's390x', 0x28: 'ARM', 0x3e: 'x86-64', 0xb7: 'ARM64', 0xf3: 'RISC-V', 0x102: 'LoongArch' };
    const machine = b[18] | (b[19] << 8);
    return `an ELF shared object for ${cpus[machine] ?? `machine ${machine}`} (Linux, FreeBSD)`;
  }
  const magic = (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  if ([0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(magic)) return 'a Mach-O library (macOS)';
  if (b[0] === 0x4d && b[1] === 0x5a) return 'a DLL (Windows)';
  return null;
}

function dlopenError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_DLOPEN_FAILED' });
}

/** What the image's stand-ins say to use instead of the package `file` belongs to (empty without them). */
function advice(rt: Runtime, file: string): string {
  const pkg = /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1];
  const { shared } = imageStandins(rt.sys, rt.execPath);
  try {
    return ` ${rt.require('module').createRequire(shared)(shared).advice(pkg)}`;
  } catch {
    return '';
  }
}

/** The limits of the memory a module imports as env.memory (its import section), for creating it; null if none. */
function importedMemory(b: Uint8Array): WebAssembly.MemoryDescriptor | null {
  let at = 8;
  const leb = (): number => {
    let n = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = b[at++];
      n += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return n;
    }
  };
  const name = (): string => {
    const n = leb();
    at += n;
    return String.fromCharCode(...b.subarray(at - n, at));
  };
  const limits = (): WebAssembly.MemoryDescriptor => {
    const flags = b[at++];
    const initial = leb();
    return { initial, ...(flags & 1 ? { maximum: leb() } : {}), ...(flags & 2 ? { shared: true } : {}) };
  };
  while (at < b.length) {
    const id = b[at++];
    const size = leb();
    if (id !== 2) {
      at += size;
      continue;
    }
    for (let count = leb(); count > 0; count--) {
      const module = name();
      const field = name();
      const kind = b[at++];
      if (kind === 0) leb();
      else if (kind === 1) at++, limits();
      else if (kind === 2) {
        const memory = limits();
        if (module === 'env' && field === 'memory') return memory;
      } else if (kind === 3) at += 2;
      else if (kind === 4) at++, leb();
    }
    return null;
  }
  return null;
}

/** process.dlopen(module, filename[, flags]). */
export function dlopen(rt: Runtime, module: AnyObject, filename: string): void {
  const bytes = readBytes(rt.sys, String(filename));
  if (typeof bytes === 'number') {
    const why = errmessage(bytes);
    throw dlopenError(`${filename}: cannot open shared object file: ${why[0].toUpperCase()}${why.slice(1)}`);
  }
  if (!isWasm(bytes)) {
    const what = machineCode(bytes);
    throw dlopenError(
      what
        ? `${filename} is a native addon, ${what}: machine code for a real CPU, which a box cannot run (it runs WebAssembly only, process.arch is wasm32).${advice(rt, filename)}`
        : `${filename}: not a Node-API addon (neither WebAssembly nor a shared object)`,
    );
  }
  const wasm = new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>);
  const imports = WebAssembly.Module.imports(wasm);
  if (imports.some((i) => i.module === 'wasi' && i.name === 'thread-spawn')) {
    throw dlopenError(`${filename} uses WebAssembly threads (it imports wasi.thread-spawn), which process.dlopen in a box does not start: load it with the loader its package ships (napi-rs packages: <name>.wasi.cjs)`);
  }
  const emnapi = rt.require('internal/deps/emnapi');
  let wasi: unknown;
  if (imports.some((i) => i.module === 'wasi_snapshot_preview1')) {
    loading = true;
    try {
      const { WASI } = rt.require('wasi');
      wasi = new WASI({ version: 'preview1', args: rt.process.argv, env: rt.process.env, preopens: { '/': '/' }, returnOnExit: true });
    } finally {
      loading = false;
    }
  }
  const memory = importedMemory(bytes);
  const { napiModule } = emnapi.instantiateNapiModuleSync(wasm, {
    context: emnapi.getDefaultContext(),
    filename,
    wasi,
    overwriteImports(importObject: AnyObject) {
      if (memory) importObject.env.memory = new WebAssembly.Memory(memory);
      return importObject;
    },
  });
  if (napiModule.exports !== module.exports) module.exports = napiModule.exports;
}
