// Runs a WASI preview1 program on Node's own node:wasi, as the "plain Wasm in V8" column.
//   node tools/node-wasi.mjs <file.wasm> [args...]
// Use Node 24 or later: Node 22's node:wasi crashed (exit 139) on kernels.wasm in our runs.
import { WASI } from 'node:wasi';
import fs from 'node:fs';

const wasi = new WASI({ version: 'preview1', args: ['prog', ...process.argv.slice(3)], env: {}, returnOnExit: true });
const module = await WebAssembly.compile(fs.readFileSync(process.argv[2]));
const instance = await WebAssembly.instantiate(module, wasi.getImportObject());
process.exitCode = wasi.start(instance);
