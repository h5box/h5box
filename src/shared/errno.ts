// Linux errno values (asm-generic, identical on x86-64 / aarch64 / riscv64).

export const E = {
  PERM: 1,
  NOENT: 2,
  SRCH: 3,
  INTR: 4,
  IO: 5,
  NXIO: 6,
  TOOBIG: 7,
  NOEXEC: 8,
  BADF: 9,
  CHILD: 10,
  AGAIN: 11,
  NOMEM: 12,
  ACCES: 13,
  FAULT: 14,
  NOTBLK: 15,
  BUSY: 16,
  EXIST: 17,
  XDEV: 18,
  NODEV: 19,
  NOTDIR: 20,
  ISDIR: 21,
  INVAL: 22,
  NFILE: 23,
  MFILE: 24,
  NOTTY: 25,
  TXTBSY: 26,
  FBIG: 27,
  NOSPC: 28,
  SPIPE: 29,
  ROFS: 30,
  MLINK: 31,
  PIPE: 32,
  DOM: 33,
  RANGE: 34,
  DEADLK: 35,
  NAMETOOLONG: 36,
  NOLCK: 37,
  NOSYS: 38,
  NOTEMPTY: 39,
  LOOP: 40,
  NOMSG: 42,
  IDRM: 43,
  NODATA: 61,
  BADMSG: 74,
  OVERFLOW: 75,
  ILSEQ: 84,
  NOTSOCK: 88,
  DESTADDRREQ: 89,
  MSGSIZE: 90,
  PROTOTYPE: 91,
  NOPROTOOPT: 92,
  PROTONOSUPPORT: 93,
  SOCKTNOSUPPORT: 94,
  OPNOTSUPP: 95,
  PFNOSUPPORT: 96,
  AFNOSUPPORT: 97,
  ADDRINUSE: 98,
  ADDRNOTAVAIL: 99,
  NETDOWN: 100,
  NETUNREACH: 101,
  NETRESET: 102,
  CONNABORTED: 103,
  CONNRESET: 104,
  NOBUFS: 105,
  ISCONN: 106,
  NOTCONN: 107,
  SHUTDOWN: 108,
  TOOMANYREFS: 109,
  TIMEDOUT: 110,
  CONNREFUSED: 111,
  HOSTDOWN: 112,
  HOSTUNREACH: 113,
  ALREADY: 114,
  INPROGRESS: 115,
  STALE: 116,
  CANCELED: 125,
} as const;

const NAMES: Record<number, string> = {};
for (const [k, v] of Object.entries(E)) NAMES[v] = 'E' + k;

export function errnoName(n: number): string {
  return NAMES[Math.abs(n)] ?? `E${Math.abs(n)}`;
}

/** Thrown inside the kernel; converted to a negative errno on the syscall boundary. */
export class KError extends Error {
  readonly errno: number;
  /** EIO for want of bytes that could not be fetched (an image's, kernel/fs/image.ts): the desktop says so. */
  declare unfetched?: true;
  constructor(errno: number, detail?: string) {
    super(detail ? `${errnoName(errno)}: ${detail}` : errnoName(errno));
    this.errno = errno;
    this.name = 'KError';
  }
}

export function kerr(errno: number, detail?: string): KError {
  return new KError(errno, detail);
}

/**
 * Thrown where the kernel must ask something outside it before it can go on
 * (a directory of the user's disk that may have changed: fs/extfs.ts):
 * whoever runs the call waits for `ready` and runs it again from the start
 * (restarting()). Thrown before the call changes anything.
 */
export class Restart {
  readonly ready: Promise<unknown>;
  constructor(ready: Promise<unknown>) {
    this.ready = ready;
  }
}

/** A call that stops to ask the storage again (Restart) much more often than this is stuck. */
const MAX_RESTARTS = 64;

/**
 * The call restarting() is in the synchronous part of (its `fn`, the same
 * through its re-runs), for tests that make every check restart a call once
 * (fs/extfs.ts, injectRestarts).
 */
export let runningCall: object | null = null;

/** Runs `fn`, and runs it again each time it throws a Restart, once that is ready. */
export function restarting<T>(fn: () => T | Promise<T>, tries = 0): T | Promise<T> {
  const again = (err: unknown): Promise<T> => {
    if (!(err instanceof Restart)) return Promise.reject(err);
    if (tries >= MAX_RESTARTS) return Promise.reject(new KError(E.IO, 'the storage keeps changing'));
    return err.ready.then(
      () => restarting(fn, tries + 1),
      () => restarting(fn, tries + 1),
    );
  };
  const outer = runningCall;
  runningCall = fn;
  try {
    const r = fn();
    return r instanceof Promise ? r.catch(again) : r;
  } catch (err) {
    if (err instanceof Restart) return again(err);
    throw err;
  } finally {
    runningCall = outer;
  }
}

/**
 * One step of a call that makes several changes (a copy of the page's, posix_spawn's file actions): run again alone
 * when it throws a Restart, which a step throws before it changes anything. Left to the call's own restarting(), the
 * whole call would run again from the start, over what its earlier steps made (EEXIST, and half a copy left).
 */
export function step<T>(fn: () => T | Promise<T>): Promise<T> {
  return Promise.resolve(restarting(fn));
}
