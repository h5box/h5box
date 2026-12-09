// sendfile(2) and copy_file_range(2): copies inside the kernel, so the data
// never travels through the process's memory.

import * as A from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';
import { PipeEnd } from '../pipe.ts';
import { userSigInfo } from '../siginfo.ts';
import { sleepOn } from '../wait.ts';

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
    input.ref();
    output.ref();
    try {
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
          const data = await input.preadAsync(Math.min(CHUNK, total - done), pos);
          if (data.byteLength === 0) break;
          let n: number;
          try {
            n = await output.write(task, k.limits.fitWrite(task, output, -1, data));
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
    } finally {
      input.unref();
      output.unref();
    }
  };
}

export function installCopyFileRangeSyscall(k: Kernel): void {
  // Between two regular files, on any file systems. A null offset means the
  // file's position, which then advances; a given one leaves it alone.
  // Returns { n, offIn, offOut }.
  k.handlers[K.copy_file_range] = async (
    task,
    inFd: number,
    offIn: number | null,
    outFd: number,
    offOut: number | null,
    count: number,
    flags: number,
  ) => {
    if (flags !== 0) throw new KError(E.INVAL);
    const fds = task.proc.fds;
    const input = fds.get(inFd);
    const output = fds.get(outFd);
    input.ref();
    output.ref();
    try {
      if (!input.readable || !output.writable || output.flags & A.O_APPEND) throw new KError(E.BADF);
      const src = input.inode;
      const dst = output.inode;
      if (src?.isDir || dst?.isDir) throw new KError(E.ISDIR);
      if (!src?.isRegular || !dst?.isRegular) throw new KError(E.INVAL);
      if ((offIn !== null && offIn < 0) || (offOut !== null && offOut < 0)) throw new KError(E.INVAL);
      let inPos = offIn ?? input.pos;
      let outPos = offOut ?? output.pos;
      const total = Math.max(0, Math.min(count, MAX_RW_COUNT, src.size - inPos));
      // Within one file the two ranges must not overlap.
      if (src === dst && outPos < inPos + total && inPos < outPos + total) throw new KError(E.INVAL);
      let done = 0;
      while (done < total) {
        const data = await input.preadAsync(Math.min(CHUNK, total - done), inPos);
        if (data.byteLength === 0) break;
        let n: number;
        try {
          n = await output.pwriteAsync(k.limits.fitWrite(task, output, outPos, data), outPos);
        } catch (err) {
          if (done > 0) break;
          throw err;
        }
        inPos += n;
        outPos += n;
        done += n;
        if (n < data.byteLength) break;
      }
      if (offIn === null) input.pos = inPos;
      if (offOut === null) output.pos = outPos;
      return { n: done, offIn: inPos, offOut: outPos };
    } finally {
      input.unref();
      output.unref();
    }
  };
}

export function installSpliceSyscall(k: Kernel): void {
  // Moves bytes between a pipe and another descriptor (file or another pipe).
  // A null offset on a non-pipe uses and advances its position; a non-null
  // offset on a pipe is ESPIPE. Returns { n, offIn, offOut }. Like Linux, it
  // waits for data in an input pipe and room in an output pipe before taking
  // anything, so an interrupted or refused call leaves the input pipe as it was.
  k.handlers[K.splice] = async (
    task,
    inFd: number,
    offIn: number | null,
    outFd: number,
    offOut: number | null,
    count: number,
    flags: number,
  ) => {
    const want = Math.min(count >>> 0, MAX_RW_COUNT, CHUNK);
    if (want === 0) return { n: 0, offIn, offOut };
    if (flags & ~(A.SPLICE_F_MOVE | A.SPLICE_F_NONBLOCK | A.SPLICE_F_MORE | A.SPLICE_F_GIFT)) throw new KError(E.INVAL);
    const fds = task.proc.fds;
    const input = fds.get(inFd);
    const output = fds.get(outFd);
    input.ref();
    output.ref();
    try {
      if (!input.readable || !output.writable) throw new KError(E.BADF);
      const inPipe = input instanceof PipeEnd ? input.pipe : null;
      const outPipe = output instanceof PipeEnd ? output.pipe : null;
      if (!inPipe && !outPipe) throw new KError(E.INVAL);
      if ((inPipe && offIn !== null) || (outPipe && offOut !== null)) throw new KError(E.SPIPE);
      if (inPipe && inPipe === outPipe) throw new KError(E.INVAL);
      if (output.flags & A.O_APPEND) throw new KError(E.INVAL);
      if (input.inode?.isDir || output.inode?.isDir) throw new KError(E.INVAL);
      if ((offIn !== null && offIn < 0) || (offOut !== null && offOut < 0)) throw new KError(E.INVAL);
      let inPos = offIn ?? input.pos;
      let outPos = offOut ?? output.pos;
      const none = { n: 0, offIn: inPos, offOut: outPos };

      const nonblock = (flags & A.SPLICE_F_NONBLOCK) !== 0;
      for (;;) {
        if (inPipe && inPipe.available === 0) {
          if (inPipe.writers === 0) return none;
          if (nonblock || input.nonblock) throw new KError(E.AGAIN);
          await sleepOn(task, inPipe.readWait);
          continue;
        }
        if (outPipe) {
          if (outPipe.readers === 0) {
            k.sendSignalToTask(task, A.SIG.PIPE, userSigInfo(task, A.SIG.PIPE));
            throw new KError(E.PIPE);
          }
          if (outPipe.space === 0) {
            if (nonblock || output.nonblock) throw new KError(E.AGAIN);
            await sleepOn(task, outPipe.writeWait);
            continue;
          }
        }
        break;
      }

      let n: number;
      if (inPipe && outPipe) {
        // No await between peeking and discarding: nothing else can fill the room seen above;
        // if outPipe.put throws ENOMEM while growing, inPipe stays intact.
        n = outPipe.put(inPipe.peek(Math.min(want, outPipe.space)));
        inPipe.discard(n);
        inPipe.writeWait.wake();
        outPipe.readWait.wake();
      } else if (inPipe) {
        // Take only what the output accepts (RLIMIT_FSIZE), before the write can wait.
        const seek = offOut !== null || output.inode?.isRegular;
        const data = k.limits.fitWrite(task, output, seek ? outPos : -1, inPipe.peek(want));
        inPipe.take(data.byteLength);
        inPipe.writeWait.wake();
        n = seek ? await output.pwriteAsync(data, outPos) : await output.write(task, data);
      } else {
        const room = Math.min(want, outPipe!.space);
        const data = offIn !== null || input.inode?.isRegular ? await input.preadAsync(room, inPos) : await input.read(task, room);
        if (data.byteLength === 0) return none;
        n = await output.write(task, data);
      }

      if (!inPipe) {
        inPos += n;
        if (offIn === null && input.inode?.isRegular) input.pos = inPos;
      }
      if (!outPipe) {
        outPos += n;
        if (offOut === null && output.inode?.isRegular) output.pos = outPos;
      }
      return { n, offIn: inPos, offOut: outPos };
    } finally {
      input.unref();
      output.unref();
    }
  };
}
