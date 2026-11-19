// Names of functions by index in a module that still has its name section
// (the linker's output, before prepare-wasm), to read a trap's stack:
//   node prototypes/dynamic-loading/probes/func-names.mjs <in.wasm> <index>...
// prepare-wasm adds imports (h5box.signal_poll), which shifts the indices of
// the defined functions: give both numbers a try.

import fs from 'node:fs';
import binaryen from 'binaryen';

const [file, ...indices] = process.argv.slice(2);
const mod = binaryen.readBinary(new Uint8Array(fs.readFileSync(file)));
const n = mod.getNumFunctions();
for (const i of indices.map(Number)) {
  for (const d of [0, -1, -2]) {
    const k = i + d;
    if (k >= 0 && k < n) console.log(`${i}${d ? ` (${d})` : ''}: ${binaryen.getFunctionInfo(mod.getFunctionByIndex(k)).name}`);
  }
}
mod.dispose();
