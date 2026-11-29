// After lib.ts built leak.wasm: its start function calls `scan_stale`, and it gets an active data segment
// (so that the kernel copies a fork child's image only after instantiating it).
import { execFileSync } from 'node:child_process';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
const out = process.argv[2];
const here = import.meta.dirname;
renameSync(join(out, 'leak.wasm'), join(out, 'leak0.wasm'));
execFileSync(process.execPath, [join(here, 'addstart.mjs'), join(out, 'leak0.wasm'), join(out, 'leak1.wasm'), 'scan_stale'], { stdio: 'inherit' });
execFileSync(process.execPath, [join(here, 'addactive.mjs'), join(out, 'leak1.wasm'), join(out, 'leak.wasm')], { stdio: 'inherit' });
