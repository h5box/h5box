// Preload that puts every kernel of this Node.js process on the same-thread
// prototype, so that the repository's own tests run against it unchanged:
//
//   NODE_OPTIONS="--import=$PWD/prototypes/jspi-threads/uni/register.mjs" node --test tests/integration/basic.test.ts
//
// UNI_FUEL=0 leaves the programs' loop-head checks as they are (no time slices: a loop that makes no
// system call then stops everything). UNI_CACHE names a directory to keep the rewritten programs in.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Kernel } from '../../../src/kernel/kernel.ts';
import { fuelize } from './fuel.mjs';
import { attachUni } from './uni.mjs';

const start = Kernel.prototype.start;
Kernel.prototype.start = function () {
  if (!this.uni) attachUni(this);
  return start.call(this);
};

const stop = Kernel.prototype.stop;
Kernel.prototype.stop = function () {
  this.uni?.detach();
  return stop.call(this);
};

if (process.env.UNI_FUEL !== '0') {
  // Programs get their time slices as the kernel compiles them (kernel/loader.ts), wherever they came from: a
  // file a test wrote, a root filesystem image. Rewritten programs are kept by the digest of what they were made
  // from, in memory and (UNI_CACHE) in a directory. Shared libraries, which the runtime compiles, stay as they are.
  const done = new Map();
  const cache = process.env.UNI_CACHE;
  if (cache) mkdirSync(cache, { recursive: true });
  const sliced = (data) => {
    const key = createHash('sha256').update(data).digest('hex');
    let out = done.get(key);
    const file = cache ? join(cache, `${key}.wasm`) : null;
    if (!out && file && existsSync(file)) out = new Uint8Array(readFileSync(file));
    if (!out) {
      try {
        out = fuelize(data);
        if (file) {
          writeFileSync(`${file}.${process.pid}`, out);
          renameSync(`${file}.${process.pid}`, file);
        }
      } catch (err) {
        process.stderr.write(`[uni] a program is left without time slices (${err.message})\n`);
        out = data;
      }
    }
    done.set(key, out);
    return out;
  };
  const compile = WebAssembly.compile;
  WebAssembly.compile = function (bytes) {
    if (bytes instanceof Uint8Array && Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 1 << 18)).includes('signal_word')) {
      bytes = sliced(bytes);
    }
    return compile.call(WebAssembly, bytes);
  };
}
