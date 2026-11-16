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
  constructor(errno: number, detail?: string) {
    super(detail ? `${errnoName(errno)}: ${detail}` : errnoName(errno));
    this.errno = errno;
    this.name = 'KError';
  }
}

export function kerr(errno: number, detail?: string): KError {
  return new KError(errno, detail);
}
