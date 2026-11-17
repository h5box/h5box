// The edits that rewrite a script's awaits (awaits.ts), kept in the box's
// temporary directory by the script's text: a worker thread (each one a new
// runtime, rolldown's WebAssembly binding starts two) and a later process
// skip loading acorn and parsing. The directory is the runtime build's (its
// file's size and time), so a new runtime never reads an older one's edits.
// The files go through the kernel directly, not through lib/'s fs, which a
// program may have patched; a write is a rename, whole for a concurrent read.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import type { KStat } from '../../shared/kcalls.ts';
import type { Edit } from '../edits.ts';
import type { Sys } from '../sys.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';
import { readBytes } from './modules.ts';

/** Two 53-bit hashes of `s` (cyrb53, two seeds) and its length: the name of its edits. */
function key(s: string): string {
  const half = (seed: number): number => {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
  };
  return `${half(1).toString(36)}-${half(2).toString(36)}-${s.length.toString(36)}`;
}

export interface AwaitCache {
  get(src: string): Edit[] | null;
  set(src: string, edits: Edit[]): void;
}

export function createAwaitCache(sys: Sys, execPath: string, tmpdir: () => string): AwaitCache {
  let dir: string | null | undefined;
  /** The build's directory, made on first use; null when there is none to be had. */
  const where = (): string | null => {
    if (dir !== undefined) return dir;
    try {
      const st = sys.call(K.fstatat, A.AT_FDCWD, execPath, 0) as KStat | number;
      if (typeof st === 'number') return (dir = null);
      const d = `${tmpdir()}/h5box-awaits-${st.size.toString(36)}-${Math.trunc(st.mtime).toString(36)}`;
      const r = sys.n(K.mkdirat, A.AT_FDCWD, d, 0o700);
      return (dir = r >= 0 || r === -17 /* EEXIST */ ? d : null);
    } catch {
      return (dir = null);
    }
  };
  return {
    get(src) {
      const d = where();
      const bytes = d ? readBytes(sys, `${d}/${key(src)}`) : -1;
      if (typeof bytes === 'number') return null;
      try {
        return (JSON.parse(utf8Decode(bytes)) as [number, number, string][]).map(([start, end, text]) => ({ start, end, text }));
      } catch {
        return null;
      }
    },
    set(src, edits) {
      const d = where();
      if (!d) return;
      const name = `${d}/${key(src)}`;
      const tmp = `${name}.${Math.random().toString(36).slice(2)}`;
      const fd = sys.n(K.openat, A.AT_FDCWD, tmp, A.O_WRONLY | A.O_CREAT | A.O_EXCL | A.O_CLOEXEC, 0o600);
      if (fd < 0) return;
      const data = utf8Encode(JSON.stringify(edits.map((e) => [e.start, e.end, e.text])));
      const written = sys.n(K.write, fd, data);
      sys.call(K.close, fd);
      if (written !== data.length || sys.n(K.renameat, A.AT_FDCWD, tmp, A.AT_FDCWD, name, 0) < 0) sys.n(K.unlinkat, A.AT_FDCWD, tmp, 0);
    },
  };
}
