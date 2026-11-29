// After lib.ts built startspin.wasm: startspin2.wasm, whose start function also calls `maybe_spin`.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
const out = process.argv[2];
const here = import.meta.dirname;
execFileSync(process.execPath, [join(here, 'addstart.mjs'), join(out, 'startspin.wasm'), join(out, 'startspin2.wasm')], { stdio: 'inherit' });
