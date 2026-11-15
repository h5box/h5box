// sendfile(2): copies from a file to any writable file inside the kernel, so
// the data never travels through the process's memory.

import * as A from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';

/** MAX_RW_COUNT: the most one call transfers. */
const MAX_RW_COUNT = 0x7ffff000;
/** Bytes moved per step; the kernel stays responsive between steps. */
const CHUNK = 256 * 1024;

export function installSendfileSyscall(k: Kernel): void {
  // `offset` null: read from (and advance) the input's file position; else
  // read from `offset` and leave the position alone. Returns { n, offset }.
  k.handlers[K.sendfile] = async (task, outFd: number, inFd: number, offset: number | null, count: number) => {
    const fds = task.proc.fds;
    const input = fds.get(inFd);
    const output = fds.get(outFd);
    if (!input.readable || !output.writable) throw new KError(E.BADF);
    // Like splice_direct_to_actor(): the source must be a regular file.
    if (!input.inode || !input.inode.isRegular) throw new KError(E.INVAL);
    if (output.flags & A.O_APPEND) throw new KError(E.INVAL);
    if (offset !== null && offset < 0) throw new KError(E.INVAL);
    const total = Math.min(count >>> 0, MAX_RW_COUNT);
    let pos = offset ?? input.pos;
    let done = 0;
    try {
      while (done < total) {
        const data = input.pread(Math.min(CHUNK, total - done), pos);
        if (data.byteLength === 0) break;
        let n: number;
        try {
          n = await output.write(task, data);
        } catch (err) {
          if (done > 0) break;
          throw err;
        }
        pos += n;
        done += n;
        if (n < data.byteLength) break;
      }
    } finally {
      if (offset === null) input.pos = pos;
    }
    return { n: done, offset: pos };
  };
}
