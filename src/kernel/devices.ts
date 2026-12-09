// Character devices: /dev/null, /dev/zero, /dev/full, /dev/(u)random.

import { POLLIN, POLLOUT, SEEK_SET } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';

export const makedev = (major: number, minor: number): number => (major << 8) | minor;
export const major = (dev: number): number => (dev >>> 8) & 0xfff;
export const minor = (dev: number): number => dev & 0xff;

export const DEV_NULL = makedev(1, 3);
export const DEV_ZERO = makedev(1, 5);
export const DEV_FULL = makedev(1, 7);
export const DEV_RANDOM = makedev(1, 8);
export const DEV_URANDOM = makedev(1, 9);
export const DEV_TTY = makedev(5, 0);
export const DEV_CONSOLE = makedev(5, 1);
export const DEV_PTMX = makedev(5, 2);
export const PTS_MAJOR = 136;

const EMPTY = new Uint8Array(0);
const ZERO_MAX = 1 << 20;
let zeroBuf: Uint8Array = EMPTY;

/** Returns a shared read-only zero buffer of `len` bytes (up to ZERO_MAX without allocating per read). */
function zeros(len: number): Uint8Array {
  if (len === 0) return EMPTY;
  if (len <= zeroBuf.byteLength) return zeroBuf.subarray(0, len);
  if (len <= ZERO_MAX) {
    let cap = Math.max(65536, zeroBuf.byteLength);
    while (cap < len) cap <<= 1;
    zeroBuf = new Uint8Array(Math.min(cap, ZERO_MAX));
    return zeroBuf.subarray(0, len);
  }
  return new Uint8Array(len);
}

abstract class DeviceFile extends File {
  seek(_offset: number, whence: number): number {
    return whence === SEEK_SET ? 0 : 0;
  }
  poll(): number {
    return POLLIN | POLLOUT;
  }
}

export class NullFile extends DeviceFile {
  read(): Uint8Array {
    return EMPTY;
  }
  write(_task: unknown, data: Uint8Array): number {
    return data.byteLength;
  }
  pread(): Uint8Array {
    return EMPTY;
  }
  pwrite(data: Uint8Array): number {
    return data.byteLength;
  }
}

export class ZeroFile extends DeviceFile {
  read(_task: unknown, len: number): Uint8Array {
    return zeros(len);
  }
  write(_task: unknown, data: Uint8Array): number {
    return data.byteLength;
  }
  pread(len: number): Uint8Array {
    return zeros(len);
  }
  pwrite(data: Uint8Array): number {
    return data.byteLength;
  }
}

export class FullFile extends ZeroFile {
  write(): number {
    throw new KError(E.NOSPC);
  }
  pwrite(): number {
    throw new KError(E.NOSPC);
  }
}

export function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  // getRandomValues is limited to 65536 bytes per call.
  for (let off = 0; off < len; off += 65536) {
    crypto.getRandomValues(out.subarray(off, Math.min(len, off + 65536)));
  }
  return out;
}

export class RandomFile extends DeviceFile {
  read(_task: unknown, len: number): Uint8Array {
    return randomBytes(len);
  }
  write(_task: unknown, data: Uint8Array): number {
    return data.byteLength;
  }
}

/** A write-only sink that hands bytes to the embedder (used for stdio capture). */
export class HostSinkFile extends File {
  private readonly sink: (data: Uint8Array) => void;

  constructor(flags: number, sink: (data: Uint8Array) => void) {
    super(flags);
    this.sink = sink;
  }

  write(_task: unknown, data: Uint8Array): number {
    this.sink(data.slice());
    return data.byteLength;
  }

  poll(): number {
    return POLLOUT;
  }

  protected anonName(): string {
    return 'host-sink';
  }
}
