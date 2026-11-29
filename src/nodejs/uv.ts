// libuv's error codes and messages (uv-common.c), as Node.js reports them:
// on Linux a UV_E* code is the negated errno.

import { E } from '../shared/errno.ts';

const MESSAGES: Record<string, string> = {
  E2BIG: 'argument list too long',
  EACCES: 'permission denied',
  EADDRINUSE: 'address already in use',
  EADDRNOTAVAIL: 'address not available',
  EAFNOSUPPORT: 'address family not supported',
  EAGAIN: 'resource temporarily unavailable',
  EALREADY: 'connection already in progress',
  EBADF: 'bad file descriptor',
  EBUSY: 'resource busy or locked',
  ECANCELED: 'operation canceled',
  ECHILD: 'no child processes',
  ECONNABORTED: 'software caused connection abort',
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset by peer',
  EDESTADDRREQ: 'destination address required',
  EEXIST: 'file already exists',
  EFAULT: 'bad address in system call argument',
  EFBIG: 'file too large',
  EHOSTUNREACH: 'host is unreachable',
  EINTR: 'interrupted system call',
  EINVAL: 'invalid argument',
  EIO: 'i/o error',
  EISCONN: 'socket is already connected',
  EISDIR: 'illegal operation on a directory',
  ELOOP: 'too many symbolic links encountered',
  EMFILE: 'too many open files',
  EMLINK: 'too many links',
  EMSGSIZE: 'message too long',
  ENAMETOOLONG: 'name too long',
  ENETDOWN: 'network is down',
  ENETUNREACH: 'network is unreachable',
  ENFILE: 'file table overflow',
  ENOBUFS: 'no buffer space available',
  ENODEV: 'no such device',
  ENOENT: 'no such file or directory',
  ENOMEM: 'not enough memory',
  ENOSPC: 'no space left on device',
  ENOSYS: 'function not implemented',
  ENOTCONN: 'socket is not connected',
  ENOTDIR: 'not a directory',
  ENOTEMPTY: 'directory not empty',
  ENOTSOCK: 'socket operation on non-socket',
  ENOTSUP: 'operation not supported on socket',
  ENOTTY: 'inappropriate ioctl for device',
  ENXIO: 'no such device or address',
  EOVERFLOW: 'value too large for defined data type',
  EPERM: 'operation not permitted',
  EPIPE: 'broken pipe',
  EPROTO: 'protocol error',
  EPROTONOSUPPORT: 'protocol not supported',
  EPROTOTYPE: 'protocol wrong type for socket',
  ERANGE: 'result too large',
  EROFS: 'read-only file system',
  ESHUTDOWN: 'cannot send after transport endpoint shutdown',
  ESPIPE: 'invalid seek',
  ESRCH: 'no such process',
  ETIMEDOUT: 'connection timed out',
  ETXTBSY: 'text file is busy',
  EXDEV: 'cross-device link not permitted',
  EOF: 'end of file',
  UNKNOWN: 'unknown error',
  ECHARSET: 'invalid Unicode character',
  EFTYPE: 'inappropriate file type or format',
  EAI_ADDRFAMILY: 'address family not supported',
  EAI_AGAIN: 'temporary failure',
  EAI_BADFLAGS: 'bad ai_flags value',
  EAI_BADHINTS: 'invalid value for hints',
  EAI_CANCELED: 'request canceled',
  EAI_FAIL: 'permanent failure',
  EAI_FAMILY: 'ai_family not supported',
  EAI_MEMORY: 'out of memory',
  EAI_NODATA: 'no address',
  EAI_NONAME: 'unknown node or service',
  EAI_OVERFLOW: 'argument buffer overflow',
  EAI_PROTOCOL: 'resolved protocol is unknown',
  EAI_SERVICE: 'service not available for socket type',
  EAI_SOCKTYPE: 'socket type not supported',
};

/** libuv's own codes, beyond errno. */
export const UV_EOF = -4095;
export const UV_UNKNOWN = -4094;
export const UV_EAI_AGAIN = -3001;
export const UV_EAI_FAIL = -3004;
export const UV_EAI_NODATA = -3007;
export const UV_EAI_NONAME = -3008;
export const UV_ENOTSUP = -95;

const NAMES = new Map<number, string>();
for (const [name, errno] of Object.entries(E)) NAMES.set(-errno, `E${name}`);
NAMES.set(UV_ENOTSUP, 'ENOTSUP');
NAMES.set(UV_EOF, 'EOF');
NAMES.set(UV_UNKNOWN, 'UNKNOWN');
NAMES.set(-4080, 'ECHARSET');
NAMES.set(-4028, 'EFTYPE');
NAMES.set(-3000, 'EAI_ADDRFAMILY');
NAMES.set(UV_EAI_AGAIN, 'EAI_AGAIN');
NAMES.set(-3002, 'EAI_BADFLAGS');
NAMES.set(-3003, 'EAI_CANCELED');
NAMES.set(UV_EAI_FAIL, 'EAI_FAIL');
NAMES.set(-3005, 'EAI_FAMILY');
NAMES.set(-3006, 'EAI_MEMORY');
NAMES.set(UV_EAI_NODATA, 'EAI_NODATA');
NAMES.set(UV_EAI_NONAME, 'EAI_NONAME');
NAMES.set(-3009, 'EAI_OVERFLOW');
NAMES.set(-3010, 'EAI_SERVICE');
NAMES.set(-3011, 'EAI_SOCKTYPE');
NAMES.set(-3013, 'EAI_BADHINTS');
NAMES.set(-3014, 'EAI_PROTOCOL');

export function errname(code: number): string {
  return NAMES.get(code) ?? `Unknown system error ${code}`;
}

export function errmessage(code: number): string {
  const name = errname(code);
  return MESSAGES[name] ?? name;
}

/** Every code: [name, message] (uv.getErrorMap()). */
export function errorMap(): Map<number, [string, string]> {
  const map = new Map<number, [string, string]>();
  for (const [code, name] of NAMES) map.set(code, [name, MESSAGES[name] ?? 'unknown error']);
  return map;
}

/** The UV_* constants of the uv binding. */
export function uvConstants(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [code, name] of NAMES) out[`UV_${name}`] = code;
  return out;
}
