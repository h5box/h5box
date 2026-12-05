// Handles and streams (handle_wrap.cc, stream_wrap.cc, tcp_wrap.cc,
// pipe_wrap.cc, tty_wrap.cc): descriptors watched by the event loop.
//
// A stream reads when epoll reports its descriptor readable, and writes
// right away, finishing what does not fit when it becomes writable again.
// Sockets the runtime creates are non-blocking. Inherited descriptors (stdio)
// stay as they are, since their open file description is shared: reading
// only after readiness never blocks, and writing to them blocks, as Node's
// stdout and stderr do on POSIX.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { UV_EOF } from '../uv.ts';
import { encodeString, encodingNumber } from './buffer.ts';
import { PROVIDER, RESOURCE_NAME, concat, guessHandleType } from './core.ts';
import { NATIVE_TRANSFER, type NativeTransfer } from './messaging.ts';

const READ_SIZE = 64 * 1024;
/** Largest write per call: well within the syscall channel (MAX_IO_BYTES). */
const WRITE_CHUNK = 256 * 1024;
const EAGAIN = -11;
const EINPROGRESS = -115;
const EAFNOSUPPORT = -97;

/** streamBaseState fields. */
const kReadBytesOrError = 0;
const kArrayBufferOffset = 1;
const kBytesWritten = 2;
const kLastWriteWasAsync = 3;
const kLastWriteErr = 4;

export interface StreamContext {
  rt: Runtime;
  state: Int32Array;
}

/** A libuv handle: something that keeps the loop alive while active and referenced. */
export class HandleWrap {
  protected readonly rt: Runtime;
  private refed = true;
  private active = false;
  private counted = false;
  closed = false;
  readonly provider: number;
  readonly resourceName: string;
  [key: string | symbol]: any;

  constructor(rt: Runtime, provider: number, initialized = true) {
    this.rt = rt;
    this.provider = provider;
    this.resourceName = RESOURCE_NAME[provider] ?? 'HandleWrap';
    if (initialized) this.rt.loop.trackHandle(this);
  }

  protected markInitialized(): void {
    if (!this.closed) this.rt.loop.trackHandle(this);
  }

  private syncRef(): void {
    const want = this.active && this.refed && !this.closed;
    if (want === this.counted) return;
    this.counted = want;
    if (want) this.rt.loop.ref();
    else this.rt.loop.unref();
  }

  /** Marks the handle as doing something (or not) for the loop's reference count. */
  protected setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    this.syncRef();
  }

  ref(): void {
    if (this.refed) return;
    this.refed = true;
    this.syncRef();
  }

  unref(): void {
    if (!this.refed) return;
    this.refed = false;
    this.syncRef();
  }

  hasRef(): boolean {
    return this.refed && !this.closed;
  }

  getAsyncId(): number {
    return -1;
  }

  getProviderType(): number {
    return this.provider;
  }

  /** Releases what the handle holds; subclasses close their descriptor here. */
  protected release(): void {}

  close(cb?: () => void): void {
    if (this.closed) return;
    this.closed = true;
    this.rt.loop.untrackHandle(this);
    this.release();
    this.setActive(false);
    this.rt.loop.ref();
    this.rt.loop.closed(() => {
      this.rt.loop.unref();
      if (typeof cb === 'function') cb.call(this);
    });
  }
}

interface PendingWrite {
  req: AnyObject;
  data: Uint8Array;
  sendFd: number;
}

/** A descriptor that reads and writes bytes (LibuvStreamWrap). */
export class StreamWrap extends HandleWrap {
  fd = -1;
  /** Whether the stream reads: its own state, as libuv's (lib/ keeps a `reading` property of its own on handles). */
  private wantRead = false;
  bytesRead = 0;
  bytesWritten = 0;
  readonly isStreamBase = true;
  onread: ((ab?: ArrayBuffer) => unknown) | null = null;
  protected readonly state: Int32Array;
  private queue: PendingWrite[] = [];
  private shutdownReq: AnyObject | null = null;
  private watching = 0;
  protected userBuffer: Uint8Array | null = null;

  constructor(ctx: StreamContext, provider: number, fd = -1) {
    super(ctx.rt, provider);
    this.state = ctx.state;
    this.fd = fd;
  }

  protected get isIpc(): boolean {
    return false;
  }

  get writeQueueSize(): number {
    return this.queue.reduce((n, w) => n + w.data.length, 0);
  }

  /** Watches the descriptor for what the stream waits for. */
  protected updateWatch(): void {
    if (this.closed || this.fd < 0) return;
    const events = (this.wantRead ? A.EPOLLIN : 0) | (this.queue.length > 0 ? A.EPOLLOUT : 0) | this.extraEvents();
    if (events === this.watching) return;
    this.watching = events;
    this.rt.loop.watch(this.fd, events, (revents) => this.onReady(revents));
    this.setActive(events !== 0);
  }

  /** Events a subclass waits for besides reading and writing (a connect or listen). */
  protected extraEvents(): number {
    return 0;
  }

  protected onReady(revents: number): void {
    if (revents & (A.EPOLLOUT | A.EPOLLERR | A.EPOLLHUP) && this.queue.length > 0) this.flush();
    if (revents & (A.EPOLLIN | A.EPOLLHUP | A.EPOLLERR) && this.wantRead) this.doRead();
  }

  useUserBuffer(buf: Uint8Array): void {
    this.userBuffer = buf;
  }

  readStart(): number {
    if (this.fd < 0) return -9;
    this.wantRead = true;
    this.updateWatch();
    return 0;
  }

  readStop(): number {
    this.wantRead = false;
    this.updateWatch();
    return 0;
  }

  /** Whether unread bytes are already buffered in the kernel socket (LibuvStreamWrap::HasPendingRead). */
  hasPendingRead(): boolean {
    if (this.closed || this.fd < 0) return false;
    return this.rt.sys.n(K.ioctl, this.fd, A.FIONREAD, 0) > 0;
  }

  protected finishReadError(err: number): void {
    this.state[kReadBytesOrError] = err;
    this.readStop();
    this.onread?.call(this, undefined);
  }

  protected finishReadEof(): void {
    this.state[kReadBytesOrError] = UV_EOF;
    this.readStop();
    this.onread?.call(this, undefined);
  }

  protected finishReadData(data: Uint8Array): void {
    this.bytesRead += data.length;
    this.state[kReadBytesOrError] = data.length;
    let next: unknown;
    if (this.userBuffer) {
      this.state[kArrayBufferOffset] = this.userBuffer.byteOffset;
      this.userBuffer.set(data);
      next = this.onread?.call(this, this.userBuffer.buffer as ArrayBuffer);
    } else {
      this.state[kArrayBufferOffset] = data.byteOffset;
      next = this.onread?.call(this, data.buffer as ArrayBuffer);
    }
    if (ArrayBuffer.isView(next)) {
      this.userBuffer = new Uint8Array(next.buffer, next.byteOffset, next.byteLength);
    }
  }

  protected doRead(): void {
    const r = this.rt.sys.call(K.read, this.fd, this.userBuffer ? this.userBuffer.length : READ_SIZE);
    if (r === EAGAIN) return;
    if (typeof r === 'number') {
      this.finishReadError(r);
      return;
    }
    const data = r as Uint8Array;
    if (data.length === 0) {
      this.finishReadEof();
      return;
    }
    this.finishReadData(data);
  }

  /** Writes what it can now; returns the error, how many bytes were written, what is left, and whether `sendFd` was sent. */
  private writeNow(data: Uint8Array, sendFd = -1): { err: number; done: number; rest: Uint8Array; sentHandle: boolean } {
    let done = 0;
    let sentHandle = false;
    while (done < data.length) {
      const chunk = data.subarray(done, done + WRITE_CHUNK);
      const r =
        sendFd >= 0 && !sentHandle
          ? this.rt.sys.n(K.sendto, this.fd, chunk, 0, null, { rights: [sendFd] })
          : this.rt.sys.n(K.write, this.fd, chunk);
      if (r === EAGAIN) break;
      if (r < 0) return { err: r, done, rest: data.subarray(done), sentHandle };
      if (sendFd >= 0 && !sentHandle) sentHandle = true;
      done += r;
    }
    return { err: 0, done, rest: data.subarray(done), sentHandle };
  }

  private write(callerReq: unknown, data: Uint8Array, sendHandle?: unknown): number | AnyObject {
    const state = this.state;
    const reqObj = callerReq !== null && typeof callerReq === 'object' ? (callerReq as AnyObject) : null;
    let handleFd = -1;
    if (sendHandle !== undefined && sendHandle !== null) {
      if (!this.isIpc || typeof sendHandle !== 'object') return -22 /* EINVAL */;
      const fd = (sendHandle as { fd?: unknown }).fd;
      if (typeof fd !== 'number' || fd < 0) return -9 /* EBADF */;
      handleFd = fd;
    }
    const totalLen = data.length;
    state[kBytesWritten] = totalLen;
    state[kLastWriteErr] = 0;
    let queuedFd = handleFd;
    if (this.queue.length === 0) {
      const { err, done, rest, sentHandle } = this.writeNow(data, handleFd);
      if (err) {
        this.bytesWritten += done;
        state[kLastWriteWasAsync] = 0;
        return err;
      }
      if (rest.length === 0) {
        this.bytesWritten += totalLen;
        state[kLastWriteWasAsync] = 0;
        return 0;
      }
      data = rest;
      if (sentHandle) queuedFd = -1;
    }
    if (queuedFd >= 0) {
      const dup = this.rt.sys.n(K.fcntl, queuedFd, A.F_DUPFD_CLOEXEC, 0);
      if (dup < 0) {
        state[kLastWriteWasAsync] = 0;
        return dup;
      }
      queuedFd = dup;
    }
    // As StreamBase::Write: bytesWritten accounts for both synchronously sent and queued bytes once accepted.
    this.bytesWritten += totalLen;
    const req: AnyObject = reqObj ?? new WriteWrap();
    this.queue.push({ req, data, sendFd: queuedFd });
    state[kLastWriteWasAsync] = 1;
    this.updateWatch();
    return reqObj ? 0 : req;
  }

  private flush(): void {
    while (this.queue.length > 0) {
      const w = this.queue[0];
      const { err, rest, sentHandle } = this.writeNow(w.data, w.sendFd);
      if (sentHandle && w.sendFd >= 0) {
        this.rt.sys.call(K.close, w.sendFd);
        w.sendFd = -1;
      }
      if (!err && rest.length > 0) {
        w.data = rest;
        break;
      }
      if (w.sendFd >= 0) {
        this.rt.sys.call(K.close, w.sendFd);
        w.sendFd = -1;
      }
      this.queue.shift();
      complete(this.rt, w.req, err);
    }
    if (this.queue.length === 0 && this.shutdownReq) this.finishShutdown();
    this.updateWatch();
  }

  writeBuffer(req: unknown, buf: Uint8Array, sendHandle?: unknown): number | AnyObject {
    return this.write(req, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice(), sendHandle);
  }

  writev(req: unknown, chunks: unknown[], allBuffers: boolean): number | AnyObject {
    const parts: Uint8Array[] = [];
    if (allBuffers) {
      for (const c of chunks as Uint8Array[]) parts.push(new Uint8Array(c.buffer, c.byteOffset, c.byteLength));
    } else {
      for (let i = 0; i < chunks.length; i += 2) {
        const c = chunks[i];
        parts.push(typeof c === 'string' ? encodeString(c, encodingNumber(chunks[i + 1])) : new Uint8Array((c as Uint8Array).buffer, (c as Uint8Array).byteOffset, (c as Uint8Array).byteLength));
      }
    }
    return this.write(req, concat(parts).slice());
  }

  writeUtf8String(req: unknown, s: string, sendHandle?: unknown): number | AnyObject {
    return this.write(req, encodeString(s, 1), sendHandle);
  }

  writeAsciiString(req: unknown, s: string, sendHandle?: unknown): number | AnyObject {
    return this.write(req, encodeString(s, 4), sendHandle);
  }

  writeLatin1String(req: unknown, s: string, sendHandle?: unknown): number | AnyObject {
    return this.write(req, encodeString(s, 4), sendHandle);
  }

  writeUcs2String(req: unknown, s: string, sendHandle?: unknown): number | AnyObject {
    return this.write(req, encodeString(s, 3), sendHandle);
  }

  shutdown(req: AnyObject): number {
    this.shutdownReq = req;
    if (this.queue.length === 0) this.finishShutdown();
    return 0;
  }

  private finishShutdown(): void {
    const req = this.shutdownReq!;
    this.shutdownReq = null;
    const r = this.rt.sys.n(K.shutdown, this.fd, A.SHUT_WR);
    // Pipes have no half-close: libuv reports the error, which Node ignores.
    complete(this.rt, req, r < 0 ? r : 0, this);
  }

  setBlocking(on: boolean): number {
    return this.rt.sys.n(K.ioctl, this.fd, A.FIONBIO, on ? 0 : 1);
  }

  open(fd: number): number {
    this.fd = fd;
    return 0;
  }

  protected detachForTransfer(): number {
    if (this.closed || this.fd < 0) return -1;
    if (this.watching) this.rt.loop.watch(this.fd, 0, () => {});
    this.watching = 0;
    this.wantRead = false;
    const fd = this.fd;
    this.fd = -1;
    this.closed = true;
    this.rt.loop.untrackHandle(this);
    this.setActive(false);
    return fd;
  }

  protected release(): void {
    if (this.fd >= 0) {
      if (this.watching) this.rt.loop.watch(this.fd, 0, () => {});
      this.watching = 0;
      for (const w of this.queue.splice(0)) {
        if (w.sendFd >= 0) this.rt.sys.call(K.close, w.sendFd);
        complete(this.rt, w.req, -125 /* ECANCELED */);
      }
      if (this.fd > 2) this.rt.sys.call(K.close, this.fd);
      // Whatever still writes to the handle (an http2 session) gets EBADF, not the descriptor's next owner.
      this.fd = -1;
    }
    this.wantRead = false;
  }
}

/** Calls a request's oncomplete in the next pending phase (Node keeps the request alive till then). */
function complete(rt: Runtime, req: AnyObject, status: number, ...args: unknown[]): void {
  rt.loop.defer(() => {
    if (typeof req.oncomplete === 'function') req.oncomplete(status, ...args);
    else req.writeStatus = status;
  });
}

export class WriteWrap {
  writeStatus: number | null = null;
  [key: string | symbol]: any;
}

export class ShutdownWrap {
  [key: string | symbol]: any;
}

/** A socket in the box: TCP over the kernel's network stack, or a UNIX socket. */
class SocketWrap extends StreamWrap {
  private connectReq: AnyObject | null = null;
  private listening = false;
  onconnection: ((err: number, client?: SocketWrap) => void) | null = null;
  protected readonly ctx: StreamContext;
  protected readonly family: number;

  constructor(ctx: StreamContext, provider: number, family: number) {
    super(ctx, provider);
    this.ctx = ctx;
    this.family = family;
  }

  protected ensureSocket(): number {
    if (this.fd >= 0) return 0;
    const fd = this.rt.sys.n(K.socket, this.family, A.SOCK_STREAM | A.SOCK_NONBLOCK | A.SOCK_CLOEXEC, 0);
    if (fd < 0) return fd;
    this.fd = fd;
    return 0;
  }

  protected extraEvents(): number {
    return (this.connectReq ? A.EPOLLOUT : 0) | (this.listening ? A.EPOLLIN : 0);
  }

  protected onReady(revents: number): void {
    if (this.listening) {
      this.acceptAll();
      return;
    }
    if (this.connectReq && revents & (A.EPOLLOUT | A.EPOLLERR | A.EPOLLHUP)) {
      const req = this.connectReq;
      this.connectReq = null;
      this.updateWatch();
      const err = this.rt.sys.n(K.getsockopt, this.fd, A.SOL_SOCKET, A.SO_ERROR);
      req.oncomplete?.(err > 0 ? -err : err, this, req, true, true);
      return;
    }
    super.onReady(revents);
  }

  protected bindAddress(addr: AnyObject): number {
    const err = this.ensureSocket();
    if (err) return err;
    return Math.min(0, this.rt.sys.n(K.bind, this.fd, addr));
  }

  listen(backlog = 511): number {
    const r = this.rt.sys.n(K.listen, this.fd, backlog);
    if (r < 0) return r;
    this.listening = true;
    this.updateWatch();
    return 0;
  }

  private acceptAll(): void {
    for (;;) {
      const r = this.rt.sys.call(K.accept, this.fd, A.SOCK_NONBLOCK | A.SOCK_CLOEXEC);
      if (r === EAGAIN) return;
      if (typeof r === 'number') {
        this.onconnection?.(r);
        return;
      }
      const client = this.accepted((r as { fd: number }).fd);
      this.onconnection?.(0, client);
      if (this.closed) return;
    }
  }

  protected accepted(fd: number): SocketWrap {
    void fd;
    throw new Error('abstract');
  }

  private static readonly ASYNC_CONNECT_ERRORS = new Set([
    -2 /* ENOENT */, -11 /* EAGAIN: a UNIX-domain listener's queue is full */, -13 /* EACCES */, -99 /* EADDRNOTAVAIL */,
    -101 /* ENETUNREACH */, -104 /* ECONNRESET */, -110 /* ETIMEDOUT */, -111 /* ECONNREFUSED */, -113 /* EHOSTUNREACH */,
  ]);

  protected startConnect(req: AnyObject, addr: AnyObject): number {
    const err = this.ensureSocket();
    if (err) return err;
    const r = this.rt.sys.n(K.connect, this.fd, addr);
    if (r !== 0 && r !== EINPROGRESS) {
      // As libuv's uv__stream_connect: connection failures (ENOENT, ECONNREFUSED, ...) arrive via req.oncomplete.
      if (SocketWrap.ASYNC_CONNECT_ERRORS.has(r)) {
        this.rt.loop.afterPool(() => {
          if (!this.closed) req.oncomplete?.(r, this, req, false, false);
        });
        return 0;
      }
      return r;
    }
    // Done or not, the callback comes in the poll phase, when the socket is writable, as libuv's: the
    // peer's accept and what it sends are seen in the same round (a connect done at once used to
    // report in the pending phase, before the peer had even accepted).
    this.connectReq = req;
    this.updateWatch();
    return 0;
  }

  setNoDelay(): number {
    return 0;
  }

  setKeepAlive(): number {
    return 0;
  }

  setTypeOfService(tos: number): number {
    if (this.fd < 0) return -9 /* EBADF */;
    const level = this.family === A.AF_INET6 ? A.IPPROTO_IPV6 : A.IPPROTO_IP;
    const opt = this.family === A.AF_INET6 ? A.IPV6_TCLASS : A.IP_TOS;
    return Math.min(0, this.rt.sys.n(K.setsockopt, this.fd, level, opt, tos & 0xff));
  }

  getTypeOfService(): number {
    if (this.fd < 0) return -9 /* EBADF */;
    const level = this.family === A.AF_INET6 ? A.IPPROTO_IPV6 : A.IPPROTO_IP;
    const opt = this.family === A.AF_INET6 ? A.IPV6_TCLASS : A.IP_TOS;
    return this.rt.sys.n(K.getsockopt, this.fd, level, opt);
  }

  /** As uv_tcp_close_reset: SO_LINGER with a zero time, so that closing resets the connection. */
  reset(cb?: () => void): number {
    if (this.fd >= 0) {
      const r = this.rt.sys.n(K.setsockopt, this.fd, A.SOL_SOCKET, A.SO_LINGER, { onoff: 1, linger: 0 });
      if (r < 0) return r;
    }
    this.close(cb);
    return 0;
  }

  protected detachForTransfer(): number {
    this.listening = false;
    this.connectReq = null;
    return super.detachForTransfer();
  }

  protected release(): void {
    this.listening = false;
    this.connectReq = null;
    super.release();
  }
}

export function createTcpBinding(ctx: StreamContext): Binding {
  class TCP extends SocketWrap {
    constructor(type: number, transferredFd?: number) {
      super(ctx, type === 1 ? PROVIDER.TCPSERVERWRAP : PROVIDER.TCPWRAP, A.AF_INET);
      if (typeof transferredFd === 'number' && transferredFd >= 0) this.fd = transferredFd;
    }
    [NATIVE_TRANSFER](): NativeTransfer {
      if (this.closed || this.fd < 0 || this.writeQueueSize > 0) {
        throw Object.assign(new Error('Cannot transfer TCP handle'), { code: 'ERR_WORKER_HANDLE_NOT_TRANSFERABLE' });
      }
      const fd = this.fd;
      return {
        binding: 'tcp_wrap',
        ctor: 'TCP',
        args: [this.provider === PROVIDER.TCPSERVERWRAP ? 1 : 0, fd],
        fds: [fd],
        commit: () => {
          this.detachForTransfer();
        },
      };
    }
    protected accepted(fd: number): SocketWrap {
      const client = new TCP(0);
      client.fd = fd;
      return client;
    }
    bind(address: string, port: number, flags = 0): number {
      const err = this.ensureSocket();
      if (err) return err;
      if (flags & 2 /* UV_TCP_REUSEPORT */) {
        const r = this.rt.sys.n(K.setsockopt, this.fd, A.SOL_SOCKET, A.SO_REUSEPORT, 1);
        if (r < 0) return r;
      }
      return Math.min(0, this.rt.sys.n(K.bind, this.fd, { family: A.AF_INET, addr: address, port }));
    }
    listen(backlog = 511): number {
      if (this.fd < 0) {
        const err = this.bind('0.0.0.0', 0, 0);
        if (err < 0) return err;
      }
      return super.listen(backlog);
    }
    bind6(): number {
      return EAFNOSUPPORT;
    }
    connect(req: AnyObject, address: string, port: number): number {
      return this.startConnect(req, { family: A.AF_INET, addr: address, port });
    }
    connect6(): number {
      return EAFNOSUPPORT;
    }
    // TCP's only: Node's pipes have none, and lib/ then answers address() with the pipe's path.
    getsockname(out: AnyObject): number {
      return this.name(K.getsockname, out);
    }
    getpeername(out: AnyObject): number {
      return this.name(K.getpeername, out);
    }
    private name(nr: number, out: AnyObject): number {
      if (this.fd < 0) return -9;
      const r = this.rt.sys.call(nr, this.fd);
      if (typeof r === 'number') return r;
      const a = r as { family: number; addr?: string; port?: number };
      out.address = a.addr;
      out.family = a.family === A.AF_INET6 ? 'IPv6' : 'IPv4';
      out.port = a.port;
      return 0;
    }
  }
  class TCPConnectWrap {
    [key: string | symbol]: any;
  }
  return {
    TCP,
    TCPConnectWrap,
    constants: { SOCKET: 0, SERVER: 1, UV_TCP_IPV6ONLY: 1, UV_TCP_REUSEPORT: 2 },
  };
}

/** Linux sizeof(sockaddr_un.sun_path): 108 bytes (107 + NUL for filesystem paths; 108 for abstract). */
function pipePathTooLong(path: string): boolean {
  const limit = path.length > 0 && path[0] === '\0' ? 108 : 107;
  return encodeString(path, 1).length > limit;
}

export function createPipeBinding(ctx: StreamContext): Binding {
  class Pipe extends SocketWrap {
    private readonly ipc: boolean;
    private pipeFname: string | null = null;
    private pendingFds: number[] = [];
    pendingHandle: AnyObject | null = null;

    constructor(type: number) {
      super(ctx, type === 1 ? PROVIDER.PIPESERVERWRAP : PROVIDER.PIPEWRAP, A.AF_UNIX);
      this.ipc = type === 2;
    }
    protected get isIpc(): boolean {
      return this.ipc;
    }
    protected accepted(fd: number): SocketWrap {
      const client = new Pipe(0);
      client.fd = fd;
      return client;
    }
    bind(path: string): number {
      if (pipePathTooLong(path)) return -22 /* EINVAL (UV_PIPE_NO_TRUNCATE) */;
      const r = this.bindAddress({ family: A.AF_UNIX, path });
      if (r === -2 /* ENOENT */) return -13 /* EACCES (uv_pipe_bind2) */;
      if (r === 0 && path.length > 0 && path[0] !== '\0') {
        if (path[0] === '/') {
          this.pipeFname = path;
        } else {
          const cwd = this.rt.sys.call(K.getcwd);
          this.pipeFname = typeof cwd === 'string' ? (cwd.endsWith('/') ? `${cwd}${path}` : `${cwd}/${path}`) : path;
        }
      }
      return r;
    }
    connect(req: AnyObject, path: string): number {
      if (pipePathTooLong(path)) return -22 /* EINVAL (UV_PIPE_NO_TRUNCATE) */;
      return this.startConnect(req, { family: A.AF_UNIX, path });
    }
    setPendingInstances(): void {}
    fchmod(mode: number): number {
      if (!this.pipeFname) return -22 /* EINVAL */;
      let desired = 0;
      if (mode & 1 /* UV_READABLE */) desired |= 0o444;
      if (mode & 2 /* UV_WRITABLE */) desired |= 0o222;
      if (desired === 0) return -22 /* EINVAL */;
      const st = this.rt.sys.call(K.fstatat, A.AT_FDCWD, this.pipeFname, 0) as { mode: number } | number;
      const cur = typeof st === 'object' && st !== null ? st.mode & 0o777 : 0;
      return Math.min(0, this.rt.sys.n(K.fchmodat, A.AT_FDCWD, this.pipeFname, cur | desired, 0));
    }
    private wrapReceivedFd(fd: number): AnyObject | null {
      this.rt.sys.n(K.ioctl, fd, A.FIONBIO, 1);
      const kind = guessHandleType(this.rt, fd);
      let handle: AnyObject;
      if (kind === 0 /* HANDLE_TCP */) handle = new (this.rt.binding('tcp_wrap').TCP)(0);
      else if (kind === 4 /* HANDLE_PIPE */) handle = new Pipe(0);
      else if (kind === 2 /* HANDLE_UDP */) handle = new (this.rt.binding('udp_wrap').UDP)();
      else {
        this.rt.sys.call(K.close, fd);
        return null;
      }
      const err = handle.open(fd);
      if (err < 0) {
        handle.close();
        this.rt.sys.call(K.close, fd);
        return null;
      }
      return handle;
    }
    protected doRead(): void {
      if (!this.ipc) {
        super.doRead();
        return;
      }
      const r = this.rt.sys.call(K.recvfrom, this.fd, this.userBuffer ? this.userBuffer.length : READ_SIZE, A.MSG_CMSG_CLOEXEC, 16);
      if (r === EAGAIN) return;
      if (typeof r === 'number') {
        this.finishReadError(r);
        return;
      }
      const { data, rights } = r as { data: Uint8Array; rights?: number[] };
      if (rights && rights.length > 0) {
        for (let i = 0; i < rights.length; i++) this.pendingFds.push(rights[i]);
      }
      if (data.length === 0) {
        this.finishReadEof();
        return;
      }
      if (this.pendingFds.length > 0) {
        this.pendingHandle = this.wrapReceivedFd(this.pendingFds.shift()!);
      }
      this.finishReadData(data);
    }
    protected release(): void {
      if (this.pipeFname) {
        this.rt.sys.call(K.unlinkat, A.AT_FDCWD, this.pipeFname, 0);
        this.pipeFname = null;
      }
      for (const fd of this.pendingFds.splice(0)) this.rt.sys.call(K.close, fd);
      super.release();
    }
  }
  class PipeConnectWrap {
    [key: string | symbol]: any;
  }
  return { Pipe, PipeConnectWrap, constants: { SOCKET: 0, SERVER: 1, IPC: 2, UV_READABLE: 1, UV_WRITABLE: 2 } };
}

// --- tty ---------------------------------------------------------------------------------------

interface Termios {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  line: number;
  cc: Uint8Array;
}

const BRKINT = 0o2;
const INPCK = 0o20;
const ISTRIP = 0o40;
const ICRNL = 0o400;
const IXON = 0o2000;
const OPOST = 0o1;
const CS8 = 0o60;
const ISIG = 0o1;
const ICANON = 0o2;
const ECHO = 0o10;
const IEXTEN = 0o100000;
const VTIME = 5;
const VMIN = 6;

export function createTtyBinding(ctx: StreamContext): Binding {
  const { sys } = ctx.rt;
  const isTTY = (fd: number): boolean => typeof sys.call(K.ioctl, fd, A.TCGETS, null) === 'object';
  /** The terminal's settings before the first change: setRawMode(false) restores them. */
  let original: Termios | null = null;
  class TTY extends StreamWrap {
    constructor(fd: number, errCtx?: AnyObject) {
      super(ctx, PROVIDER.TTYWRAP, fd);
      if (!isTTY(fd) && errCtx) {
        errCtx.code = 'EINVAL';
        errCtx.errno = -22;
        errCtx.syscall = 'uv_tty_init';
      }
    }
    getWindowSize(size: number[]): number {
      const r = sys.call(K.ioctl, this.fd, A.TIOCGWINSZ, null);
      if (typeof r === 'number') return r;
      const w = r as { rows: number; cols: number };
      size[0] = w.cols;
      size[1] = w.rows;
      return 0;
    }
    setRawMode(raw: boolean): number {
      const r = sys.call(K.ioctl, this.fd, A.TCGETS, null);
      if (typeof r === 'number') return r;
      const t = r as unknown as Termios;
      original ??= { ...t, cc: t.cc.slice() };
      let next: Termios;
      if (raw) {
        const cc = t.cc.slice();
        cc[VMIN] = 1;
        cc[VTIME] = 0;
        next = {
          ...t,
          iflag: t.iflag & ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON),
          oflag: t.oflag | OPOST,
          cflag: t.cflag | CS8,
          lflag: t.lflag & ~(ECHO | ICANON | IEXTEN | ISIG),
          cc,
        };
      } else {
        next = original;
      }
      return Math.min(0, sys.n(K.ioctl, this.fd, A.TCSETS, next as unknown as AnyObject));
    }
  }
  return { TTY, isTTY, UV_TTY_MODE_NORMAL: 0, UV_TTY_MODE_RAW: 1, UV_TTY_MODE_IO: 2, UV_TTY_MODE_RAW_VT: 3 };
}

export function createStreamWrapBinding(ctx: StreamContext): Binding {
  return {
    LibuvStreamWrap: StreamWrap,
    WriteWrap,
    ShutdownWrap,
    streamBaseState: ctx.state,
    kReadBytesOrError,
    kArrayBufferOffset,
    kBytesWritten,
    kLastWriteWasAsync,
    kLastWriteErr,
  };
}

// --- node tls (begin) ---
// TLSWrap (tls.ts) completes write requests the same way.
export { complete };
// --- node tls (end) ---
