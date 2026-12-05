#!/usr/bin/env node
// Runs a WASI preview1 WebAssembly command via node:wasi.
// Same script works natively (Node v22+) and inside h5box (Node v26).
//
// Usage:
//   node prototypes/go-wasm/run-wasi.mjs [--preopen <path|guest=host>]... [--argv0 <name>] [--stats] [--] <file.wasm> [args...]

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { WASI } from 'node:wasi';

const argv = process.argv.slice(2);
const preopens = {};
let stats = false;
let argv0 = null;

while (argv.length > 0) {
  const flag = argv[0];
  if (flag === '--') {
    argv.shift();
    break;
  }
  if (flag === '--preopen' || flag === '--dir') {
    argv.shift();
    const spec = argv.shift();
    if (!spec) {
      console.error(`run-wasi: missing argument for ${flag}`);
      process.exit(2);
    }
    const eq = spec.indexOf('=');
    if (eq > 0) {
      const guest = spec.slice(0, eq);
      const host = path.resolve(spec.slice(eq + 1));
      preopens[guest] = host;
    } else if (spec === '/') {
      preopens['/'] = '/';
    } else {
      const host = path.resolve(spec);
      preopens[host] = host;
    }
  } else if (flag === '--argv0') {
    argv.shift();
    argv0 = argv.shift();
    if (!argv0) {
      console.error('run-wasi: missing argument for --argv0');
      process.exit(2);
    }
  } else if (flag === '--stats') {
    argv.shift();
    stats = true;
  } else if (flag === '--help' || flag === '-h') {
    console.log(
      'usage: run-wasi.mjs [--preopen <path|guest=host>]... [--argv0 <name>] [--stats] [--] <file.wasm> [args...]',
    );
    process.exit(0);
  } else if (flag.startsWith('-')) {
    console.error(`run-wasi: unknown option ${flag}`);
    process.exit(2);
  } else {
    break;
  }
}

const wasmFile = argv.shift();
if (!wasmFile) {
  console.error('run-wasi: missing <file.wasm>');
  process.exit(2);
}

const wasmPath = path.resolve(wasmFile);
const env = {};
for (const [k, v] of Object.entries(process.env)) {
  if (typeof v === 'string') env[k] = v;
}
env.PWD = process.cwd();

const wasi = new WASI({
  version: 'preview1',
  args: [argv0 ?? wasmPath, ...argv],
  env,
  preopens,
  returnOnExit: true,
});

const bytes = fs.readFileSync(wasmPath);

const tCompile0 = performance.now();
const mod = await WebAssembly.compile(bytes);
const compileMs = performance.now() - tCompile0;

const rawImports = wasi.getImportObject();
// Node v22's C++ V8 fast-API bindings for node:wasi (fd_read, path_filestat_get, path_open)
// segfault under TurboFan on Go wasip1 modules; thin JS wrappers bypass the fast-API path.
const importObject =
  process.arch !== 'wasm32' && Number(process.versions.node.split('.')[0]) < 24
    ? {
        wasi_snapshot_preview1: Object.fromEntries(
          Object.entries(rawImports.wasi_snapshot_preview1).map(([k, fn]) => [k, (...a) => fn(...a)]),
        ),
      }
    : rawImports;

const tRun0 = performance.now();
const instance = await WebAssembly.instantiate(mod, importObject);
const exitCode = wasi.start(instance) ?? 0;
const runMs = performance.now() - tRun0;

const mem = instance.exports.memory;
const memBytes = mem instanceof WebAssembly.Memory ? mem.buffer.byteLength : 0;

if (stats) {
  process.stderr.write(
    `[run-wasi] compile_ms=${compileMs.toFixed(2)} run_ms=${runMs.toFixed(2)} mem_bytes=${memBytes} exit=${exitCode}\n`,
  );
}

process.exitCode = exitCode;
