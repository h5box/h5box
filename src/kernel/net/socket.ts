// Sockets on the box's virtual network.
//
// Inside a box there is one host: every TCP connection is a loopback
// connection between two sockets in the kernel, and UNIX-domain sockets work
// the same way. A listening TCP port can additionally be reached from
// outside the box by the embedder (that is what a "portal" is).

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { File } from '../fs/file.ts';
import { Pipe } from '../pipe.ts';
import type { Task } from '../task.ts';
import { WaitQueue, sleepOn } from '../wait.ts';

export interface SockAddr {
  family: number;
  port?: number;
  addr?: string;
  path?: string;
}

const RX_CAPACITY = 256 * 1024;
/** Most datagrams queued on a socket before UNIX-domain senders wait (UDP drops instead). */
const DGRAM_QUEUE = 256;
const EMPTY = new Uint8Array(0);
export const BOX_ADDRESS = '10.0.2.15';

function isLocalAddress(a: SockAddr): boolean {
  if (a.family === A.AF_INET) {
    const addr = a.addr ?? '';
    return addr.startsWith('127.') || addr === '0.0.0.0' || addr === BOX_ADDRESS;
  }
  if (a.family === A.AF_INET6) {
    const addr = a.addr ?? '';
    return addr === '0:0:0:0:0:0:0:1' || addr === '0:0:0:0:0:0:0:0' || addr === '0:0:0:0:0:ffff:7f00:1';
  }
  return false;
}

export interface NetHost {
  /** Delivers SIGPIPE to a task that wrote to a closed connection. */
  sigpipe(task: Task): void;
  /** Called when a TCP port starts or stops listening. */
  listening(port: number, on: boolean): void;
  /** Filesystem hooks for UNIX-domain socket paths. */
  bindUnixPath(task: Task, path: string, socket: Socket): void;
  lookupUnixPath(task: Task, path: string): Socket | null;
}

/** The box's network: listeners and port allocation. */
export class NetStack {
  readonly host: NetHost;
  readonly tcp = new Map<number, Socket>();
  readonly udp = new Map<number, Socket>();
  readonly abstractUnix = new Map<string, Socket>();
  /** Every socket not yet closed, for /proc/net. */
  readonly sockets = new Set<Socket>();
  private nextEphemeral = 49152;

  constructor(host: NetHost) {
    this.host = host;
  }

  allocPort(used: Map<number, Socket>): number {
    for (let i = 0; i < 16384; i++) {
      const port = this.nextEphemeral;
      this.nextEphemeral = port >= 65535 ? 49152 : port + 1;
      if (!used.has(port)) return port;
    }
    throw new KError(E.ADDRINUSE);
  }

  /**
   * Opens a connection from outside the box to a listening TCP port.
   * Returns the caller's end of the connection, or null if nothing listens.
   */
  connectFromHost(port: number): Socket | null {
    const listener = this.tcp.get(port);
    if (!listener || listener.state !== 'listening') return null;
    const client = new Socket(this, A.AF_INET, A.SOCK_STREAM, 0, 0);
    client.local = { family: A.AF_INET, addr: '10.0.2.2', port: this.allocPort(this.tcp) };
    client.ref();
    if (!listener.enqueue(client)) {
      client.unref();
      return null;
    }
    return client;
  }
}

export class Socket extends File {
  readonly net: NetStack;
  readonly domain: number;
  readonly type: number;
  readonly protocol: number;
  state: 'new' | 'bound' | 'listening' | 'connected' | 'closed' = 'new';
  local: SockAddr | null = null;
  remote: SockAddr | null = null;

  /** Bytes received and not yet read. `rx.writers` > 0 while the peer may still send. */
  readonly rx = new Pipe(RX_CAPACITY);
  peer: Socket | null = null;
  private shutWrite = false;

  private backlog: Socket[] = [];
  private backlogLimit = 0;
  readonly acceptWait = new WaitQueue();

  private datagrams: { data: Uint8Array; from: SockAddr | null }[] = [];
  /** Bytes held in `datagrams`. */
  private datagramBytes = 0;
  /** The socket a connected UNIX datagram socket sends to by default. */
  private dgramPeer: Socket | null = null;
  private readonly options = new Map<number, number>();
  /** The name a UNIX-domain socket was bound to. */
  unixPath: string | null = null;

  constructor(net: NetStack, domain: number, type: number, protocol: number, flags: number) {
    super(A.O_RDWR | (flags & A.O_NONBLOCK));
    this.net = net;
    this.domain = domain;
    this.type = type;
    this.protocol = protocol;
    this.rx.readers = 1;
    net.sockets.add(this);
  }

  protected anonMode(): number {
    return A.S_IFSOCK | 0o777;
  }

  private get isStream(): boolean {
    return this.type === A.SOCK_STREAM;
  }

  private defaultLocal(): SockAddr {
    if (this.domain === A.AF_UNIX) return { family: A.AF_UNIX, path: '' };
    return { family: this.domain, addr: this.domain === A.AF_INET6 ? '0:0:0:0:0:0:0:0' : '0.0.0.0', port: 0 };
  }

  // --- naming ------------------------------------------------------------------

  bind(task: Task, addr: SockAddr | null): void {
    if (!addr) throw new KError(E.FAULT);
    if (this.state !== 'new') throw new KError(E.INVAL);
    if (addr.family !== this.domain) throw new KError(E.AFNOSUPPORT);
    if (this.domain === A.AF_UNIX) {
      const path = addr.path ?? '';
      if (path.startsWith('\0')) {
        if (this.net.abstractUnix.has(path)) throw new KError(E.ADDRINUSE);
        this.net.abstractUnix.set(path, this);
      } else if (path.length > 0) {
        this.net.host.bindUnixPath(task, path, this);
      }
      this.unixPath = path;
      this.local = { family: A.AF_UNIX, path };
    } else {
      const table = this.isStream ? this.net.tcp : this.net.udp;
      let port = addr.port ?? 0;
      if (port === 0) port = this.net.allocPort(table);
      else if (table.has(port)) throw new KError(E.ADDRINUSE);
      table.set(port, this);
      this.local = { family: this.domain, addr: addr.addr, port };
    }
    this.state = 'bound';
  }

  listen(backlog: number): void {
    if (!this.isStream) throw new KError(E.OPNOTSUPP);
    if (this.state === 'new' && this.domain !== A.AF_UNIX) {
      // listen() on an unbound socket picks an ephemeral port.
      const port = this.net.allocPort(this.net.tcp);
      this.net.tcp.set(port, this);
      this.local = { ...this.defaultLocal(), port };
      this.state = 'bound';
    }
    if (this.state !== 'bound' && this.state !== 'listening') throw new KError(E.INVAL);
    this.backlogLimit = Math.max(1, Math.min(backlog || 1, 4096));
    if (this.state !== 'listening') {
      this.state = 'listening';
      if (this.domain !== A.AF_UNIX && this.local?.port) this.net.host.listening(this.local.port, true);
    }
  }

  /** Completes a connection from `client` to this listening socket. */
  enqueue(client: Socket): boolean {
    if (this.state !== 'listening' || this.backlog.length >= this.backlogLimit) return false;
    const server = new Socket(this.net, this.domain, this.type, this.protocol, 0);
    server.local = this.local;
    server.remote = client.local ?? client.defaultLocal();
    server.connectTo(client);
    client.remote = this.local;
    client.connectTo(server);
    this.backlog.push(server);
    this.acceptWait.wake();
    return true;
  }

  /** @internal Marks this socket as connected to `peer`. */
  connectTo(peer: Socket): void {
    this.peer = peer;
    this.state = 'connected';
    this.rx.writers = 1;
  }

  async accept(task: Task | null): Promise<Socket> {
    if (this.state !== 'listening') throw new KError(E.INVAL);
    while (this.backlog.length === 0) {
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.acceptWait);
      if (this.state !== 'listening') throw new KError(E.INVAL);
    }
    return this.backlog.shift() as Socket;
  }

  connect(task: Task, addr: SockAddr | null): void {
    if (!addr) throw new KError(E.FAULT);
    if (!this.isStream) {
      if (addr.family === A.AF_UNSPEC) {
        // Dissolves the association.
        this.remote = null;
        this.dgramPeer = null;
        return;
      }
      if (this.domain === A.AF_UNIX) {
        // The destination must exist now; it becomes the default and the peer.
        const target = this.unixTarget(task, addr);
        this.dgramPeer = target;
        this.remote = target.local ?? { family: A.AF_UNIX, path: '' };
        return;
      }
      // Other datagram sockets just remember their default destination.
      this.remote = addr;
      return;
    }
    if (this.state === 'connected') throw new KError(E.ISCONN);
    if (this.state === 'listening') throw new KError(E.INVAL);
    let listener: Socket | null | undefined;
    if (this.domain === A.AF_UNIX) {
      const path = addr.path ?? '';
      listener = path.startsWith('\0') ? this.net.abstractUnix.get(path) : this.net.host.lookupUnixPath(task, path);
    } else {
      if (addr.family !== A.AF_INET && addr.family !== A.AF_INET6) throw new KError(E.AFNOSUPPORT);
      // Only the box itself is reachable: there is no route to other hosts.
      if (!isLocalAddress(addr)) throw new KError(E.NETUNREACH);
      listener = this.net.tcp.get(addr.port ?? 0);
      if (!this.local) {
        this.local = { family: this.domain, addr: '127.0.0.1', port: this.net.allocPort(this.net.tcp) };
      }
    }
    if (!listener || !listener.enqueue(this)) throw new KError(E.CONNREFUSED);
  }

  // --- data ----------------------------------------------------------------------

  async recv(task: Task | null, len: number, flags: number): Promise<{ data: Uint8Array; from: SockAddr | null }> {
    const dontWait = this.nonblock || (flags & A.MSG_DONTWAIT) !== 0;
    if (!this.isStream) {
      while (this.datagrams.length === 0) {
        if (dontWait) throw new KError(E.AGAIN);
        await sleepOn(task, this.rx.readWait);
      }
      const d = flags & A.MSG_PEEK ? this.datagrams[0] : (this.datagrams.shift() as (typeof this.datagrams)[0]);
      if (!(flags & A.MSG_PEEK)) {
        this.datagramBytes -= d.data.byteLength;
        this.rx.writeWait.wake();
      }
      return { data: d.data.subarray(0, len), from: d.from };
    }
    if (this.state !== 'connected' && this.state !== 'closed') throw new KError(E.NOTCONN);
    const rx = this.rx;
    if (len === 0) return { data: EMPTY, from: null };
    while (rx.available === 0) {
      if (rx.writers === 0) return { data: EMPTY, from: null };
      if (dontWait) throw new KError(E.AGAIN);
      await sleepOn(task, rx.readWait);
    }
    const data = flags & A.MSG_PEEK ? rx.peek(len) : rx.take(len);
    if (!(flags & A.MSG_PEEK)) rx.writeWait.wake();
    return { data, from: null };
  }

  async send(task: Task | null, data: Uint8Array, flags: number, to: SockAddr | null): Promise<number> {
    if (!this.isStream) {
      if (this.domain === A.AF_UNIX && !this.peer) return this.sendUnixDatagram(task, data, flags, to);
      return this.sendDatagram(data, to);
    }
    const peer = this.peer;
    const broken = (): KError => {
      if (task && !(flags & A.MSG_NOSIGNAL)) this.net.host.sigpipe(task);
      return new KError(E.PIPE);
    };
    if (this.state !== 'connected' || !peer) throw this.state === 'closed' || this.shutWrite ? broken() : new KError(E.NOTCONN);
    if (this.shutWrite) throw broken();
    const dontWait = this.nonblock || (flags & A.MSG_DONTWAIT) !== 0;
    const total = data.byteLength;
    let written = 0;
    let own: Uint8Array | null = null;
    for (;;) {
      const prx = peer.rx;
      if (prx.readers === 0) {
        if (written > 0) return written;
        throw broken();
      }
      const n = prx.put((own ?? data).subarray(written));
      if (n > 0) {
        written += n;
        prx.readWait.wake();
      }
      if (written === total) return written;
      if (dontWait) {
        if (written > 0) return written;
        throw new KError(E.AGAIN);
      }
      // The caller's buffer is only valid until we sleep: keep a copy.
      if (!own) own = data.slice();
      try {
        await sleepOn(task, prx.writeWait);
      } catch (err) {
        if (written > 0) return written;
        throw err;
      }
    }
  }

  /** The bound UNIX datagram socket an address names. */
  private unixTarget(task: Task | null, addr: SockAddr): Socket {
    if (addr.family !== A.AF_UNIX) throw new KError(E.INVAL);
    const path = addr.path ?? '';
    if (path === '') throw new KError(E.INVAL);
    let target: Socket | null | undefined;
    if (path.startsWith('\0')) target = this.net.abstractUnix.get(path);
    else if (task) target = this.net.host.lookupUnixPath(task, path);
    if (!target || target.state === 'closed') throw new KError(E.CONNREFUSED);
    if (target.type !== this.type) throw new KError(E.PROTOTYPE);
    return target;
  }

  /** Queues a datagram on another UNIX-domain socket; waits while its queue is full. */
  private async sendUnixDatagram(task: Task | null, data: Uint8Array, flags: number, to: SockAddr | null): Promise<number> {
    const target = to ? this.unixTarget(task, to) : this.dgramPeer;
    if (!target) throw new KError(E.NOTCONN);
    if (data.byteLength > RX_CAPACITY) throw new KError(E.MSGSIZE);
    const dontWait = this.nonblock || (flags & A.MSG_DONTWAIT) !== 0;
    let own: Uint8Array | null = null;
    for (;;) {
      if (target.state === 'closed') throw new KError(E.CONNREFUSED);
      if (target.datagrams.length < DGRAM_QUEUE && target.datagramBytes + data.byteLength <= RX_CAPACITY) break;
      if (dontWait) throw new KError(E.AGAIN);
      // The caller's buffer is only valid until we sleep: keep a copy.
      if (!own) own = data.slice();
      await sleepOn(task, target.rx.writeWait);
    }
    const copy = own ?? data.slice();
    target.datagrams.push({ data: copy, from: this.local });
    target.datagramBytes += copy.byteLength;
    target.rx.readWait.wake();
    return copy.byteLength;
  }

  private sendDatagram(data: Uint8Array, to: SockAddr | null): number {
    if (this.peer) {
      // A datagram socketpair: deliver straight to the other end.
      const peer = this.peer;
      if (peer.state === 'closed') throw new KError(E.CONNREFUSED);
      peer.datagrams.push({ data: data.slice(), from: this.local });
      peer.datagramBytes += data.byteLength;
      peer.rx.readWait.wake();
      return data.byteLength;
    }
    const dest = to ?? this.remote;
    if (!dest) throw new KError(E.DESTADDRREQ);
    if (!this.local) {
      const port = this.net.allocPort(this.net.udp);
      this.net.udp.set(port, this);
      this.local = { family: this.domain, addr: '127.0.0.1', port };
      if (this.state === 'new') this.state = 'bound';
    }
    if (!isLocalAddress(dest)) throw new KError(E.NETUNREACH);
    const target = this.net.udp.get(dest.port ?? 0);
    // Like real UDP, a datagram to a port nobody listens on vanishes.
    if (target && target.datagrams.length < 256) {
      target.datagrams.push({ data: data.slice(), from: this.local });
      target.datagramBytes += data.byteLength;
      target.rx.readWait.wake();
    }
    return data.byteLength;
  }

  read(task: Task | null, len: number): Promise<Uint8Array> {
    return this.recv(task, len, 0).then((r) => r.data);
  }

  write(task: Task | null, data: Uint8Array): Promise<number> {
    return this.send(task, data, 0, null);
  }

  shutdown(how: number): void {
    if (this.isStream && this.state !== 'connected') throw new KError(E.NOTCONN);
    if (how === A.SHUT_RD || how === A.SHUT_RDWR) {
      this.rx.readers = 0;
      this.rx.writeWait.wake();
    }
    if (how === A.SHUT_WR || how === A.SHUT_RDWR) this.closeWriteSide();
  }

  private closeWriteSide(): void {
    if (this.shutWrite) return;
    this.shutWrite = true;
    const peer = this.peer;
    if (peer) {
      peer.rx.writers = 0;
      peer.rx.readWait.wake();
    }
  }

  // --- options and names -----------------------------------------------------------

  setOption(level: number, name: number, value: number): void {
    this.options.set(level * 65536 + name, value);
  }

  getOption(level: number, name: number): number {
    if (level === A.SOL_SOCKET) {
      switch (name) {
        case A.SO_ERROR:
          return 0;
        case A.SO_TYPE:
          return this.type;
        case A.SO_DOMAIN:
          return this.domain;
        case A.SO_ACCEPTCONN:
          return this.state === 'listening' ? 1 : 0;
        case A.SO_SNDBUF:
        case A.SO_RCVBUF:
          return RX_CAPACITY;
        default:
          break;
      }
    }
    return this.options.get(level * 65536 + name) ?? 0;
  }

  /** Bytes received and not yet read (rx_queue in /proc/net). */
  queuedBytes(): number {
    return this.isStream ? this.rx.available : this.datagramBytes;
  }

  localName(): SockAddr {
    return this.local ?? this.defaultLocal();
  }

  peerName(): SockAddr {
    if (!this.remote) throw new KError(E.NOTCONN);
    return this.remote;
  }

  ioctl(_task: Task | null, request: number): KValue {
    if (request >>> 0 === A.FIONREAD) return this.isStream ? this.rx.available : (this.datagrams[0]?.data.byteLength ?? 0);
    throw new KError(E.NOTTY);
  }

  poll(): number {
    let mask = 0;
    if (!this.isStream) {
      if (this.datagrams.length > 0) mask |= A.POLLIN;
      const peer = this.dgramPeer;
      if (peer && peer.state !== 'closed' && peer.datagrams.length >= DGRAM_QUEUE) return mask;
      return mask | A.POLLOUT;
    }
    if (this.state === 'listening') return this.backlog.length > 0 ? A.POLLIN : 0;
    if (this.state !== 'connected') return A.POLLOUT | A.POLLHUP;
    if (this.rx.available > 0) mask |= A.POLLIN;
    if (this.rx.writers === 0) mask |= A.POLLIN | A.POLLRDHUP;
    const peer = this.peer;
    if (!peer || peer.rx.readers === 0) mask |= A.POLLOUT | A.POLLHUP;
    else if (peer.rx.space > 0 && !this.shutWrite) mask |= A.POLLOUT;
    return mask;
  }

  pollQueues(): WaitQueue[] {
    const q = [this.rx.readWait, this.rx.writeWait, this.acceptWait];
    if (this.peer) q.push(this.peer.rx.writeWait, this.peer.rx.readWait);
    if (this.dgramPeer) q.push(this.dgramPeer.rx.writeWait);
    return q;
  }

  protected release(): void {
    this.net.sockets.delete(this);
    const wasListening = this.state === 'listening';
    const stream = this.isStream;
    this.state = 'closed';
    if (this.domain === A.AF_UNIX) {
      if (this.unixPath?.startsWith('\0')) this.net.abstractUnix.delete(this.unixPath);
    } else if (this.local?.port) {
      const table = stream ? this.net.tcp : this.net.udp;
      if (table.get(this.local.port) === this) {
        table.delete(this.local.port);
        if (wasListening) this.net.host.listening(this.local.port, false);
      }
    }
    // Connections nobody accepted are reset.
    for (const pending of this.backlog) pending.release();
    this.backlog = [];
    this.acceptWait.wake();
    // Tell the peer we are gone: it reads EOF and its writes fail.
    this.rx.readers = 0;
    this.rx.writeWait.wake();
    this.closeWriteSide();
  }

  /** Closes a socket that is not owned by any fd table (host-side use). */
  closeFromHost(): void {
    this.unref();
  }

  describe(): string {
    return `socket:[${this.stat().ino}]`;
  }
}

/** Creates a connected pair (socketpair(2)). */
export function createSocketPair(net: NetStack, domain: number, type: number, flags: number): [Socket, Socket] {
  const a = new Socket(net, domain, type, 0, flags);
  const b = new Socket(net, domain, type, 0, flags);
  const name: SockAddr = { family: domain, path: '' };
  a.local = b.remote = name;
  b.local = a.remote = name;
  a.connectTo(b);
  b.connectTo(a);
  return [a, b];
}
