// Can a program with C++ exceptions (WebAssembly exception handling) be
// prepared? The signal poll alone, and Asyncify forced on it (what a program
// that also forks would need). Question 10.
//
//   node prototypes/dynamic-loading/probes/eh-prepare.mjs <cxxexc.wasm> <out.wasm>

import fs from 'node:fs';
import { prepareWasm } from '../../../tools/prepare-wasm.mjs';

const [inp, out] = process.argv.slice(2);
const bytes = new Uint8Array(fs.readFileSync(inp));
for (const opts of [{ optimize: false }, { force: true, optimize: false }]) {
  try {
    const r = prepareWasm(bytes, opts);
    console.log(`${JSON.stringify(opts)}: ok: ${r.reason} (${bytes.length} -> ${r.bytes.length} bytes)`);
    if (!opts.force) fs.writeFileSync(out, r.bytes);
  } catch (err) {
    console.log(`${JSON.stringify(opts)}: FAILED: ${String(err?.message ?? err).split('\n')[0]}`);
  }
}
