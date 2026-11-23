// WALI adapter for /dev/dsp (kernel/dsp.ts): the OSS ioctls' arguments (an int, audio_buf_info, count_info) as the
// kernel's plain values (shared/oss.ts), and writes to a descriptor this thread knows is /dev/dsp as OSS_WRITE, which
// the kernel copies from this process's memory into the ring itself: the samples are copied once on their way. A
// thread knows it once the descriptor took an OSS ioctl there, or a write there went to /dev/dsp (the kernel says so
// in the channel's CH_DSP word): a program may set the device up on one thread and write on another (FFmpeg does).

import type { KValue } from '../../shared/codec.ts';
import { E } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { CH_DSP } from '../../shared/channel.ts';
import { OSS_WRITE, SNDCTL, type BufInfo, type CountInfo } from '../../shared/oss.ts';
import type { Mem } from '../mem.ts';

/** How each request's argument goes: none, an int in and out, an int out, audio_buf_info out, count_info out. */
type OssArg = 'none' | 'in' | 'inout' | 'out' | 'buf-info' | 'count-info';
const OSS_ARGS: ReadonlyMap<number, OssArg> = new Map<number, OssArg>([
  [SNDCTL.DSP_RESET, 'none'],
  [SNDCTL.DSP_SYNC, 'none'],
  [SNDCTL.DSP_POST, 'none'],
  [SNDCTL.DSP_NONBLOCK, 'none'],
  [SNDCTL.DSP_SETDUPLEX, 'none'],
  [SNDCTL.DSP_SPEED, 'inout'],
  [SNDCTL.DSP_STEREO, 'inout'],
  [SNDCTL.DSP_GETBLKSIZE, 'inout'],
  [SNDCTL.DSP_SETFMT, 'inout'],
  [SNDCTL.DSP_CHANNELS, 'inout'],
  [SNDCTL.DSP_SETFRAGMENT, 'inout'],
  [SNDCTL.DSP_SETTRIGGER, 'in'],
  [SNDCTL.DSP_GETFMTS, 'out'],
  [SNDCTL.DSP_GETCAPS, 'out'],
  [SNDCTL.DSP_GETTRIGGER, 'out'],
  [SNDCTL.DSP_GETODELAY, 'out'],
  [SNDCTL.PCM_READ_RATE, 'out'],
  [SNDCTL.PCM_READ_BITS, 'out'],
  [SNDCTL.PCM_READ_CHANNELS, 'out'],
  [SNDCTL.DSP_GETOSPACE, 'buf-info'],
  [SNDCTL.DSP_GETISPACE, 'buf-info'],
  [SNDCTL.DSP_GETOPTR, 'count-info'],
  [SNDCTL.DSP_GETIPTR, 'count-info'],
]);

export interface OssAdapter {
  /** The ioctl, if `req` is one of OSS's; null otherwise. */
  ioctl(fd: number, req: number, argp: number): number | null;
  /** The write: as OSS_WRITE to a descriptor known to be /dev/dsp, else as `copy` writes to any file. */
  write(fd: number, buf: number, count: number, copy: () => number): number;
}

/**
 * `hint`: the header of this thread's syscall channel, whose CH_DSP word the kernel sets in a write to /dev/dsp; null
 * where there is none to read (then only an OSS ioctl tells).
 */
export function createOssAdapter(mem: Mem, call: (nr: number, ...args: KValue[]) => KValue, hint: Int32Array | null): OssAdapter {
  /** Descriptors known to be /dev/dsp, most likely still (the kernel says ENOTTY if not). */
  const dsp = new Set<number>();
  return {
    ioctl(fd, req, argp) {
      const kind = OSS_ARGS.get(req);
      if (!kind) return null;
      argp >>>= 0;
      const r = call(K.ioctl, fd, req, kind === 'in' || kind === 'inout' ? mem.i32at(argp) : null);
      if (typeof r === 'number' && r < 0) return r;
      dsp.add(fd);
      if (kind === 'inout' || kind === 'out') mem.setI32(argp, r as number);
      else if (kind === 'buf-info') {
        const b = r as unknown as BufInfo;
        mem.setI32(argp, b.fragments);
        mem.setI32(argp + 4, b.fragstotal);
        mem.setI32(argp + 8, b.fragsize);
        mem.setI32(argp + 12, b.bytes);
      } else if (kind === 'count-info') {
        const c = r as unknown as CountInfo;
        mem.setI32(argp, c.bytes);
        mem.setI32(argp + 4, c.blocks);
        mem.setI32(argp + 8, c.ptr);
      }
      return 0;
    },
    write(fd, buf, count, copy) {
      if (dsp.has(fd)) {
        const r = call(K.ioctl, fd, OSS_WRITE, [buf, count]) as number;
        if (r !== -E.NOTTY && r !== -E.BADF) return r;
        // Another file now (closed, and the number reused): it writes as usual from now on.
        dsp.delete(fd);
      }
      if (!hint) return copy();
      hint[CH_DSP] = 0;
      const r = copy();
      if (hint[CH_DSP]) dsp.add(fd);
      return r;
    },
  };
}
