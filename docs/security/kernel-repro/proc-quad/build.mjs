// quad.wasm: a memory, 40 000 mutable globals and 40 000 function exports (about 360 KB).
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const out = process.argv[2];
execFileSync(process.execPath, [join(import.meta.dirname, 'mkquad.mjs'), join(out, 'quad.wasm'), process.env.G ?? '40000', process.env.E ?? '40000'], { stdio: 'inherit' });
