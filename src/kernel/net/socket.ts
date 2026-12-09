// Sockets on the box's virtual network.
//
// Inside a box there is one host: a TCP connection to the box's own
// addresses is a loopback connection between two sockets in the kernel, and
// UNIX-domain sockets work the same way. A listening TCP port can
// additionally be reached from outside the box by the embedder (that is what
// a "portal" is). With a network backend (backend.ts), TCP connections to
// other IPv4 addresses leave the box through it (outbound.ts), and the DNS
// server at 10.0.2.3 answers queries with stand-in addresses for names
// (dns.ts): a connection to one of those goes out as a connection to the name.
// UDP datagrams to other IPv4 addresses leave the box the same way, where
// the backend carries UDP (udp.ts, with UDP's IP options, multicast and
// broadcast). UNIX-domain sockets also carry descriptors and credentials (scm.ts).

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { interfaceByIndex, interfaceByName } from '../../shared/netif.ts';
import type { Audit } from '../audit.ts';
import { File } from '../fs/file.ts';
import { Pipe } from '../pipe.ts';
import type { Task } from '../task.ts';
import { WaitQueue, sleepOn } from '../wait.ts';
import {
  BOX_ADDRESS,
  DNS_ADDRESS,
  DNS_PORT,
  addressIn,
  arrivalAddress,
  bindScope,
  destKey,
  isAnyAddress,
  isLocalAddress,
  mappedIpv4,
  type BindScope,
} from './addr.ts';
import type { NetBackend, NetRecord, NetSink } from './backend.ts';
import { DnsServer, backendHost } from './dns.ts';
import { netlinkReply } from './netlink.ts';
import { Outbound } from './outbound.ts';
import { PortTable } from './ports.ts';
import { Scm, credOf, type Ancillary, type ScmHolder, type UCred } from './scm.ts';
import { UdpOptions, UdpOutside, isBroadcast, isMulticast, maxPayload } from './udp.ts';

export { BOX_ADDRESS } from './addr.ts';

export interface SockAddr {
  family: number;
  port?: number;
  addr?: string;
  path?: string;
  pid?: number;
  groups?: number;
}

const RX_CAPACITY = 256 * 1024;
/** Linux's net.core.rmem_max and wmem_max: what SO_RCVBUF and SO_SNDBUF are held to (and then doubled). */
const BUF_MAX = 212992;
/** Most datagrams queued on a socket before UNIX-domain senders wait (UDP drops instead). */
const DGRAM_QUEUE = 256;
/** Linux's net.core.somaxconn: what listen()'s backlog is held to. */
const SOMAXCONN = 4096;
const EMPTY = new Uint8Array(0);

export interface NetHost {
  /** Delivers SIGPIPE to a task that wrote to a closed connection. */
  sigpipe(task: Task): void;
  /** Called when a TCP port starts or stops listening; `pid`: the process that made it listen (0: the host, or it stops). */
  listening(port: number, on: boolean, pid: number): void;
  /** Filesystem hooks for UNIX-domain socket paths. */
  bindUnixPath(task: Task, path: string, socket: Socket): void;
  lookupUnixPath(task: Task, path: string): Socket | null;
  /** The audit record, when it is on: told who makes each connection out of the box. */
  readonly audit?: Audit | null;
}

/** The box's network: listeners and port allocation. */
export class NetStack {
  readonly host: NetHost;
  readonly tcp = new PortTable<Socket>(true);
  readonly udp = new PortTable<Socket>(false);
  readonly abstractUnix = new Map<string, Socket>();
  /** Bound AF_NETLINK port IDs (nl_pid) in use. */
  readonly netlinkPids = new Set<number>();
  /** Every socket not yet closed, for /proc/net. */
  readonly sockets = new Set<Socket>();
  private nextEphemeral = 49152;
  private nextAutobind = 1;
  private nextNetlinkPid = 0x80000001;
  /** Reaches hosts outside the box; null: only the box's own addresses are reachable. */
  readonly backend: NetBackend | null;
  /** The DNS server at 10.0.2.3, present with a backend. */
  readonly dns: DnsServer | null;
  /** Descriptors in flight over UNIX-domain sockets. */
  readonly scm = new Scm();
  /** TCP ports the kernel's own helpers listen on (fetch.ts): not announced to the embedder. */
  readonly internalPorts = new Map<number, (() => void) | null>();
  private readonly recordListeners = new Set<(record: NetRecord, sink?: NetSink) => void>();

  /** `dns`: the upstream resolver the DNS server sends other record types to (dns.ts). */
  constructor(host: NetHost, backend: NetBackend | null = null, dns: string | null = null) {
    this.host = host;
    this.backend = backend;
    this.dns = backend ? new DnsServer(backend, dns) : null;
  }

  /**
   * Hears what became of each outbound request and connection (NetRecord,
   * docs/fetch-network.md), here in the kernel: the embedder's onRequest is one
   * such listener. Returns the way to stop.
   */
  onRecord(listener: (record: NetRecord, sink?: NetSink) => void): () => void {
    this.recordListeners.add(listener);
    return () => void this.recordListeners.delete(listener);
  }

  /** A backend's record (BackendKernel.record), to every listener; `sink`: the connection it was on. */
  record(record: NetRecord, sink?: NetSink): void {
    for (const listener of this.recordListeners) {
      try {
        listener(record, sink);
      } catch {
        // A listener's failure is not the box's.
      }
    }
  }

  /**
   * A TCP port starts listening (`pid`: the process that called listen(), 0 for the host) or stops: the embedder
   * hears of it, unless a helper of the kernel's listens there.
   */
  announce(port: number, on: boolean, pid = 0): void {
    if (!this.internalPorts.has(port)) this.host.listening(port, on, pid);
    else if (on) this.internalPorts.get(port)?.();
  }

  /** The kernel is stopping: drop connections to the outside. */
  shutdown(): void {
    this.backend?.close?.();
  }

  allocPort(used: PortTable<Socket>): number {
    for (let i = 0; i < 16384; i++) {
      const port = this.nextEphemeral;
      this.nextEphemeral = port >= 65535 ? 49152 : port + 1;
      if (!used.has(port)) return port;
    }
    throw new KError(E.ADDRINUSE);
  }

  /** Allocates an unused 5-hex-digit abstract UNIX address (unix(7) autobind). */
  allocAbstractUnix(): string {
    for (let i = 0; i < 0xfffff; i++) {
      const id = this.nextAutobind;
      this.nextAutobind = id >= 0xfffff ? 1 : id + 1;
      const name = '\0' + id.toString(16).padStart(5, '0');
      if (!this.abstractUnix.has(name)) return name;
    }
    throw new KError(E.NOSPC);
  }

  /** Allocates a unique AF_NETLINK port ID, preferring `preferred` (normally the process pid). */
  allocNetlinkPid(preferred: number): number {
    const p = preferred >>> 0;
    if (p !== 0 && !this.netlinkPids.has(p)) {
      this.netlinkPids.add(p);
      return p;
    }
    for (let i = 0; i < 0x10000; i++) {
      const id = this.nextNetlinkPid >>> 0;
      this.nextNetlinkPid = id >= 0xfffffffe ? 0x80000001 : id + 1;
      if (!this.netlinkPids.has(id)) {
        this.netlinkPids.add(id);
        return id;
      }
    }
    throw new KError(E.NOMEM);
  }

  /**
   * Opens a connection from outside the box to a listening TCP port.
   * Returns the caller's end of the connection, or null if nothing listens.
   */
  connectFromHost(port: number): Socket | null {
    const from = this.allocPort(this.tcp);
    const listener = this.tcp.receiver(port, from);
    if (!listener) return null;
    const client = new Socket(this, A.AF_INET, A.SOCK_STREAM, 0, 0);
    client.local = { family: A.AF_INET, addr: '10.0.2.2', port: from };
    client.ref();
    // The host does not wait (that would hold up the page): its connection is queued past a full backlog, up to the
    // most Linux queues, as a client outside the box sends again until the program accepts.
    if (!listener.enqueue(client, { family: A.AF_INET, addr: BOX_ADDRESS, port }, SOMAXCONN)) {
      client.unref();
      return null;
    }
    return client;
  }
}

/** Per-packet IPv6 metadata carried for RFC 3542 ancillary data (IPV6_HOPLIMIT, IPV6_TCLASS). */
export interface IpMeta {
  hoplimit?: number;
  tclass?: number;
}

/** Data received and the address it came from, with what came along (UNIX domain or IPv6). */
export interface Received {
  data: Uint8Array;
  from: SockAddr | null;
  anc: Ancillary | null;
  ipMeta?: IpMeta | null;
  /** A datagram was longer than the caller asked for (MSG_TRUNC). */
  truncated?: boolean;
}

interface Datagram {
  data: Uint8Array;
  from: SockAddr | null;
  anc: Ancillary | null;
  ipMeta?: IpMeta | null;
}

/** Stream bytes [at, end) were sent with `anc`. */
interface Mark {
  at: number;
  end: number;
  anc: Ancillary;
}

export class Socket extends File implements ScmHolder {
  readonly net: NetStack;
  readonly domain: number;
  readonly type: number;
  readonly protocol: number;
  state: 'new' | 'bound' | 'listening' | 'connecting' | 'connected' | 'closed' = 'new';
  local: SockAddr | null = null;
  remote: SockAddr | null = null;

  /** Bytes received and not yet read. `rx.writers` > 0 while the peer may still send. */
  readonly rx = new Pipe(RX_CAPACITY);
  peer: Socket | null = null;
  private shutWrite = false;
  /**
   * Sends that wait for room end (sendData): after shutdown(SHUT_WR) and the host's close. A close from the box leaves
   * them waiting, as Linux, where the send holds the file.
   */
  private endSends = false;
  /**
   * Sends that wait for room at the peer. A close from the box while there are any leaves the peer's end open until the
   * last one is done (it holds the file, as on Linux): the peer reads all of it before EOF.
   */
  private sending = 0;
  private closeAfterSends = false;

  private backlog: Socket[] = [];
  private backlogLimit = 0;
  readonly acceptWait = new WaitQueue();
  /** Connections that wait for room in the queue (made by the first of them): woken by an accept, a bigger backlog, the close. */
  private roomWait: WaitQueue | null = null;

  private datagrams: Datagram[] = [];
  /** Bytes held in `datagrams`. */
  private datagramBytes = 0;
  /** The socket a connected UNIX datagram socket sends to by default. */
  private dgramPeer: Socket | null = null;
  private readonly options = new Map<number, KValue>();
  /** A UDP socket's IP options and multicast groups. */
  private udpOptions: UdpOptions | null = null;
  /** The name a UNIX-domain socket was bound to. */
  unixPath: string | null = null;
  /** The user that created it (SO_REUSEPORT groups belong to one user). */
  uid = 0;
  /** References to it held by messages in flight (scm.ts). */
  inflight = 0;
  /** The accepted end of a UNIX-domain connection: who connected (Linux's SO_PEERCRED). */
  peerCred: UCred | null = null;
  /** What stream data was sent with, by position in the stream; the positions count bytes queued in and taken from `rx`. */
  private marks: Mark[] = [];
  private rxIn = 0;
  private rxOut = 0;
  /**
   * `rxIn` when a reader last found nothing to read (a recv() that would wait, or waits; a poll() without input): all
   * that was sent up to there was read, and what came after comes in a read of its own. `lookWait` (made by whoever
   * waits for it: unix-host.ts) is woken then.
   */
  private lookedAt = -1;
  lookWait: WaitQueue | null = null;
  /** Reset the connection when closed (a connection nobody accepted). */
  private abort = false;

  /** A connection to a host outside the box (TCP through the network backend). */
  private out: Outbound | null = null;
  /** A UDP socket's datagrams to hosts outside the box, once it has sent one. */
  private outUdp: UdpOutside | null = null;
  /** bind() was called with an explicit non-any address (Linux's SOCK_BINDADDR_LOCK): AF_UNSPEC keeps it. */
  private addrLocked = false;
  /** bind() was called with an explicit non-zero port (Linux's SOCK_BINDPORT_LOCK): AF_UNSPEC keeps it. */
  private portLocked = false;
  /** Woken when an outbound connection connects, fails, closes or can take more bytes. */
  readonly changeWait = new WaitQueue();
  /** A pending error (SO_ERROR): a failed connection attempt, a reset. Reported once. */
  private soError = 0;
  /** TCP: the peer reset the connection, or closed and has been written to since: writes fail (EPIPE). */
  private pipeBroken = false;
  /** TCP: the peer reset the connection (RST): getpeername() reports ENOTCONN while buffered bytes remain readable. */
  private peerReset = false;
  /** A connect() that returned EINPROGRESS or EINTR: the next connect() reports its outcome once. */
  private connectPending = false;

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

  /** An IPv4 or IPv6 datagram socket: UDP. */
  private get udp(): UdpOptions | null {
    if (this.isStream || (this.domain !== A.AF_INET && this.domain !== A.AF_INET6)) return null;
    return (this.udpOptions ??= new UdpOptions(this.domain));
  }

  private flag(name: number): boolean {
    return !!this.options.get(A.SOL_SOCKET * 65536 + name);
  }
  get reuseAddr(): boolean {
    return this.flag(A.SO_REUSEADDR);
  }
  get reusePort(): boolean {
    return this.flag(A.SO_REUSEPORT);
  }
  /** SO_PASSCRED: received data comes with the sender's credentials. */
  get passCred(): boolean {
    return this.flag(A.SO_PASSCRED);
  }
  /** IPV6_V6ONLY: an IPv6 socket bound to :: only handles IPv6 traffic, not IPv4-mapped. */
  get v6only(): boolean {
    return this.domain === A.AF_INET6 && !!this.options.get(A.IPPROTO_IPV6 * 65536 + A.IPV6_V6ONLY);
  }
  get recvHopLimit(): boolean {
    return this.udpOptions?.recvHopLimit ?? false;
  }
  get recvTclass(): boolean {
    return this.udpOptions?.recvTclass ?? false;
  }
  /** The IPv4/IPv6 address space this socket claims on its port. */
  get bindScope(): BindScope {
    return bindScope(this.domain, this.local?.addr, this.v6only);
  }

  /** When a blocking call gives up: SO_RCVTIMEO or SO_SNDTIMEO (ms, 0 for never) from now. */
  private deadline(name: number): number {
    const ms = (this.options.get(A.SOL_SOCKET * 65536 + name) as number | undefined) ?? 0;
    return ms > 0 ? performance.now() + ms : Infinity;
  }

  /** Sleeps until woken; EAGAIN once `deadline` has passed (as Linux reports a socket timeout). */
  private async block(task: Task | null, queues: WaitQueue | WaitQueue[], deadline: number): Promise<void> {
    const left = deadline - performance.now();
    if (left <= 0 || (await sleepOn(task, queues, Number.isFinite(left) ? left : undefined))) throw new KError(E.AGAIN);
  }

  private defaultLocal(): SockAddr {
    if (this.domain === A.AF_UNIX) return { family: A.AF_UNIX, path: '' };
    if (this.domain === A.AF_NETLINK) return { family: A.AF_NETLINK, pid: 0, groups: 0 };
    return { family: this.domain, addr: this.domain === A.AF_INET6 ? '0:0:0:0:0:0:0:0' : '0.0.0.0', port: 0 };
  }

  // --- naming ------------------------------------------------------------------

  bind(task: Task, addr: SockAddr | null): void {
    if (!addr) throw new KError(E.FAULT);
    if (this.state !== 'new') throw new KError(E.INVAL);
    if (addr.family !== this.domain) throw new KError(E.AFNOSUPPORT);
    if (this.domain === A.AF_NETLINK) {
      let pid: number;
      if (addr.pid) {
        pid = addr.pid >>> 0;
        if (this.net.netlinkPids.has(pid)) throw new KError(E.ADDRINUSE);
        this.net.netlinkPids.add(pid);
      } else {
        pid = this.net.allocNetlinkPid(task.proc.pid);
      }
      this.local = { family: A.AF_NETLINK, pid, groups: (addr.groups ?? 0) >>> 0 };
    } else if (this.domain === A.AF_UNIX) {
      let path = addr.path ?? '';
      if (path.length === 0) {
        path = this.net.allocAbstractUnix();
        this.net.abstractUnix.set(path, this);
      } else if (path.startsWith('\0')) {
        if (this.net.abstractUnix.has(path)) throw new KError(E.ADDRINUSE);
        this.net.abstractUnix.set(path, this);
      } else {
        this.net.host.bindUnixPath(task, path, this);
      }
      this.unixPath = path;
      this.local = { family: A.AF_UNIX, path };
    } else {
      if (this.v6only && mappedIpv4(addr.addr)) throw new KError(E.INVAL);
      // An address the box does not have (a UDP socket may also take a multicast group's).
      if (addr.addr && !isLocalAddress(addr) && !(!this.isStream && isMulticast(addr.family, addr.addr))) throw new KError(E.ADDRNOTAVAIL);
      const table = this.isStream ? this.net.tcp : this.net.udp;
      let port = addr.port ?? 0;
      const explicitAddr = !isAnyAddress(addr.addr);
      const explicitPort = port !== 0;
      if (port === 0) port = this.net.allocPort(table);
      this.local = { family: this.domain, addr: addr.addr, port };
      try {
        table.add(port, this);
      } catch (err) {
        this.local = null;
        throw err;
      }
      this.addrLocked = explicitAddr;
      this.portLocked = explicitPort;
    }
    this.state = 'bound';
  }

  /** listen(2) by process `pid` (0: the host, a socket of its own). */
  listen(backlog: number, pid = 0): void {
    if (!this.isStream) throw new KError(E.OPNOTSUPP);
    if (this.state === 'new' && this.domain !== A.AF_UNIX) {
      // listen() on an unbound socket picks an ephemeral port.
      const port = this.net.allocPort(this.net.tcp);
      this.local = { ...this.defaultLocal(), port };
      try {
        this.net.tcp.add(port, this);
      } catch (err) {
        this.local = null;
        throw err;
      }
      this.state = 'bound';
    }
    if (this.state !== 'bound' && this.state !== 'listening') throw new KError(E.INVAL);
    // As Linux: unsigned (-1 asks for the most), held to somaxconn. A bigger one makes room for connections that wait.
    const limit = Math.min(backlog >>> 0, SOMAXCONN);
    if (limit > this.backlogLimit) this.roomWait?.wake();
    this.backlogLimit = limit;
    if (this.state !== 'listening') {
      const port = this.domain !== A.AF_UNIX ? (this.local?.port ?? 0) : 0;
      if (port) this.net.tcp.checkListen(port, this);
      const first = port !== 0 && !this.net.tcp.hasListener(port);
      this.state = 'listening';
      if (first) this.net.announce(port, true, pid);
    }
  }

  /**
   * Completes a connection from `client` to this listening socket; false when it does not listen or its queue is full:
   * as Linux, when it holds more than the backlog (`limit` unless given). `to`: the address a TCP client
   * asked for. As on Linux, both ends then name that address, not the listener's, which may be any
   * address (getpeername of the client, getsockname of the accepted socket).
   */
  enqueue(client: Socket, to: SockAddr | null = null, limit = this.backlogLimit): boolean {
    if (this.state !== 'listening' || this.backlog.length > limit) return false;
    const server = new Socket(this.net, this.domain, this.type, this.protocol, 0);
    // Like Linux, the new connection starts with the listener's options.
    for (const [k, v] of this.options) server.options.set(k, v);
    const from = client.local ?? client.defaultLocal();
    if (to) {
      const at = arrivalAddress(to);
      const port = this.local?.port;
      server.local = isAnyAddress(this.local?.addr) ? { family: this.domain, addr: addressIn(this.domain, at), port } : this.local;
      server.remote = { family: this.domain, addr: addressIn(this.domain, from.addr ?? at), port: from.port };
      client.remote = { family: client.domain, addr: addressIn(client.domain, at), port };
    } else {
      server.local = this.local;
      server.remote = from;
      client.remote = this.local;
    }
    server.connectTo(client);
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
    const deadline = this.deadline(A.SO_RCVTIMEO);
    while (this.backlog.length === 0) {
      if (this.nonblock) throw new KError(E.AGAIN);
      await this.block(task, this.acceptWait, deadline);
      if (this.state !== 'listening') throw new KError(E.INVAL);
    }
    const conn = this.backlog.shift() as Socket;
    if (this.backlog.length <= this.backlogLimit) this.roomWait?.wake();
    return conn;
  }

  async connect(task: Task, addr: SockAddr | null): Promise<void> {
    if (!addr) throw new KError(E.FAULT);
    if (!this.isStream) {
      if (addr.family === A.AF_UNSPEC) {
        // Dissolves the association (and, as Linux, the unbound address and port it chose).
        this.remote = null;
        this.dgramPeer = null;
        this.changeWait.wake();
        if (this.local && (this.domain === A.AF_INET || this.domain === A.AF_INET6)) {
          const any = this.domain === A.AF_INET6 ? '0:0:0:0:0:0:0:0' : '0.0.0.0';
          let port = this.local.port ?? 0;
          if (!this.portLocked && port) {
            this.net.udp.remove(port, this);
            port = 0;
            if (this.state === 'bound' && !this.addrLocked) this.state = 'new';
          }
          const localAddr = this.addrLocked ? this.local.addr : any;
          this.local = port || !isAnyAddress(localAddr) ? { ...this.local, addr: localAddr, port } : null;
        }
        return;
      }
      if (this.domain === A.AF_NETLINK) {
        if (addr.family !== A.AF_NETLINK) throw new KError(E.AFNOSUPPORT);
        if (!this.local) {
          this.local = { family: A.AF_NETLINK, pid: this.net.allocNetlinkPid(task.proc.pid), groups: 0 };
          if (this.state === 'new') this.state = 'bound';
        }
        this.remote = { family: A.AF_NETLINK, pid: (addr.pid ?? 0) >>> 0, groups: (addr.groups ?? 0) >>> 0 };
        return;
      }
      if (this.domain === A.AF_UNIX) {
        // The destination must exist now; it becomes the default and the peer.
        const target = this.unixTarget(task, addr);
        this.dgramPeer = target;
        this.remote = target.local ?? { family: A.AF_UNIX, path: '' };
        this.changeWait.wake();
        return;
      }
      // Other datagram sockets (AF_INET / AF_INET6) remember their default destination (and get a local address).
      let dest = addr;
      if (this.domain === A.AF_INET) {
        if (addr.family !== A.AF_INET) throw new KError(E.AFNOSUPPORT);
      } else if (addr.family === A.AF_INET) {
        if (this.v6only) throw new KError(E.AFNOSUPPORT);
        if (this.addrLocked && this.local && !mappedIpv4(this.local.addr)) throw new KError(E.AFNOSUPPORT);
        dest = { family: A.AF_INET6, addr: addressIn(A.AF_INET6, addr.addr ?? '0.0.0.0'), port: addr.port };
      } else if (addr.family === A.AF_INET6) {
        const destV4 = mappedIpv4(addr.addr) !== null;
        if (this.v6only && destV4) throw new KError(E.NETUNREACH);
        if (this.local && !isAnyAddress(this.local.addr)) {
          const localV4 = mappedIpv4(this.local.addr) !== null;
          if (localV4 && !destV4) throw new KError(E.AFNOSUPPORT);
          if (this.addrLocked && !localV4 && destV4) throw new KError(E.NETUNREACH);
        }
      } else {
        throw new KError(E.AFNOSUPPORT);
      }
      if (!this.local || !this.local.port) this.bindEphemeralUdp(dest);
      else if (isAnyAddress(this.local.addr)) {
        // As Linux: the source address of the route becomes the socket's (getsockname).
        this.local = { ...this.local, addr: this.udpSourceAddr(dest) };
      }
      this.remote = dest;
      return;
    }
    // A connect() that went on in the background (EINPROGRESS, EINTR) reports its outcome once.
    if (this.state === 'connecting') {
      if (this.nonblock) throw new KError(E.ALREADY);
      return this.waitConnected(task);
    }
    if (this.connectPending) {
      this.connectPending = false;
      if (this.state === 'connected') return;
      throw new KError(this.takeError() || E.CONNABORTED);
    }
    if (this.state === 'connected') throw new KError(E.ISCONN);
    if (this.state === 'listening') throw new KError(E.INVAL);
    if (this.domain === A.AF_UNIX) return this.connectUnix(task, addr.path ?? '');
    if (addr.family !== A.AF_INET && addr.family !== A.AF_INET6) throw new KError(E.AFNOSUPPORT);
    if (this.v6only && mappedIpv4(addr.addr)) throw new KError(E.NETUNREACH);
    if (!isLocalAddress(addr)) return this.connectOutside(task, addr);
    // The box talking to itself: as Linux, from the address it connects to.
    const source = addressIn(this.domain, arrivalAddress(addr));
    if (!this.local) this.local = { family: this.domain, addr: source, port: this.net.allocPort(this.net.tcp) };
    else if (isAnyAddress(this.local.addr)) this.local = { ...this.local, addr: source };
    const listener = this.listenerAt(addr);
    if (!listener) throw new KError(E.CONNREFUSED);
    if (listener.enqueue(this, addr)) return;
    // Its queue is full. As Linux, where the SYN goes again until there is room, the attempt goes on in the background.
    this.state = 'connecting';
    this.rx.writers = 1;
    this.connectPending = true;
    void this.connectInside(addr, listener);
    if (this.nonblock) throw new KError(E.INPROGRESS);
    return this.waitConnected(task);
  }

  /** The TCP socket in the box listening at `addr` that a connection from this one goes to. */
  private listenerAt(addr: SockAddr): Socket | undefined {
    return this.net.tcp.receiver(addr.port ?? 0, this.local?.port ?? 0, destKey(addr));
  }

  /**
   * Connects to the UNIX-domain socket listening at `path`. While its queue is full a connect() waits for room
   * (SO_SNDTIMEO: then EAGAIN), as Linux's; one that may not wait gets EAGAIN.
   */
  private async connectUnix(task: Task, path: string): Promise<void> {
    const deadline = this.deadline(A.SO_SNDTIMEO);
    let held = false;
    try {
      for (;;) {
        // Looked up again after a wait, as Linux: the name may be another socket's by then.
        const listener = path.startsWith('\0') ? this.net.abstractUnix.get(path) : this.net.host.lookupUnixPath(task, path);
        if (listener?.enqueue(this)) break;
        if (listener?.state !== 'listening') throw new KError(E.CONNREFUSED);
        if (this.nonblock) throw new KError(E.AGAIN);
        // The call holds the socket, as on Linux: another thread's close() does not end the wait.
        if (!held) this.ref();
        held = true;
        await this.block(task, (listener.roomWait ??= new WaitQueue()), deadline);
        // Another thread connected it, or made it listen, meanwhile.
        if (this.state === 'connected') throw new KError(E.ISCONN);
        if (this.state === 'listening') throw new KError(E.INVAL);
      }
      this.peer!.peerCred = credOf(task);
    } finally {
      if (held) this.unref();
    }
  }

  /**
   * A connection in the box whose listener's queue was full: made once there is room, refused once nothing listens at
   * `addr` (SO_ERROR), given up when the socket closes.
   */
  private async connectInside(addr: SockAddr, listener: Socket | undefined): Promise<void> {
    while (listener) {
      await sleepOn(null, [(listener.roomWait ??= new WaitQueue()), this.changeWait]);
      if (this.state !== 'connecting') return;
      listener = this.listenerAt(addr);
      if (listener?.enqueue(this, addr)) return this.changeWait.wake();
    }
    this.soError = E.CONNREFUSED;
    this.state = this.local?.port && this.net.tcp.holds(this.local.port, this) ? 'bound' : 'new';
    this.rx.writers = 0;
    this.rx.readWait.wake();
    this.changeWait.wake();
  }

  /** Connects to a host outside the box through the network backend. */
  private async connectOutside(task: Task, addr: SockAddr): Promise<void> {
    const backend = this.net.backend;
    // Without a backend there is no route out of the box; nor for IPv6 (the box has only IPv4).
    if (!backend || addr.family !== A.AF_INET) throw new KError(E.NETUNREACH);
    const port = addr.port ?? 0;
    if (port === 0) throw new KError(E.CONNREFUSED);
    const dest = addr.addr ?? '';
    this.local = { family: A.AF_INET, addr: BOX_ADDRESS, port: this.local?.port || this.net.allocPort(this.net.tcp) };
    this.remote = { family: A.AF_INET, addr: dest, port };
    this.soError = 0;
    const dns = this.net.dns;
    if (dns && dest === DNS_ADDRESS && port === DNS_PORT) {
      // DNS over TCP: the kernel's end of the connection is served by the DNS server.
      const server = new Socket(this.net, A.AF_INET, A.SOCK_STREAM, 0, 0);
      this.net.sockets.delete(server);
      server.local = this.remote;
      server.remote = this.local;
      server.connectTo(this);
      this.connectTo(server);
      void dns.serveStream(server.ref());
      return;
    }
    if (dest === DNS_ADDRESS) throw new KError(E.CONNREFUSED);
    const host = backendHost(dest, this.net.dns?.names);
    const out = new Outbound(this.rx, () => this.outboundChanged());
    this.out = out;
    this.state = 'connecting';
    this.net.host.audit?.connecting(task, out);
    out.start(backend, host, port);
    this.connectPending = true;
    if (this.nonblock) throw new KError(E.INPROGRESS);
    return this.waitConnected(task);
  }

  /** Waits for a connection attempt to finish (a blocking connect()). */
  private async waitConnected(task: Task): Promise<void> {
    while (this.state === 'connecting') await sleepOn(task, this.changeWait);
    this.connectPending = false;
    if (this.state !== 'connected') throw new KError(this.takeError() || E.CONNREFUSED);
  }

  /** Follows the outbound connection: the attempt's outcome, errors, room to send. */
  private outboundChanged(): void {
    const out = this.out;
    if (!out) return;
    if (out.error) {
      this.soError = out.error;
      out.error = 0;
    }
    if (this.state === 'connecting') {
      if (out.phase === 'open') {
        this.state = 'connected';
      } else if (out.phase === 'closed') {
        // Failed: the socket can try again.
        this.out = null;
        this.state = this.local?.port && this.net.tcp.holds(this.local.port, this) ? 'bound' : 'new';
        this.remote = null;
      }
    } else if (this.state === 'connected' && out.phase === 'closed' && this.soError === E.CONNRESET) {
      this.peerReset = true;
    }
    this.changeWait.wake();
  }

  private takeError(): number {
    const err = this.soError;
    this.soError = 0;
    return err;
  }

  // --- data ----------------------------------------------------------------------

  async recv(task: Task | null, len: number, flags: number): Promise<Received> {
    const dontWait = this.nonblock || (flags & A.MSG_DONTWAIT) !== 0;
    const peek = (flags & A.MSG_PEEK) !== 0;
    const deadline = this.deadline(A.SO_RCVTIMEO);
    if (!this.isStream) {
      if (this.soError && this.domain === A.AF_NETLINK) throw new KError(this.takeError());
      while (this.datagrams.length === 0) {
        // A connected UDP socket's datagram that found no one (sendDatagram) fails one call.
        if (this.soError) throw new KError(this.takeError());
        if (dontWait) throw new KError(E.AGAIN);
        await this.block(task, this.rx.readWait, deadline);
      }
      const d = peek ? this.datagrams[0] : (this.datagrams.shift() as Datagram);
      if (!peek) {
        this.datagramBytes -= d.data.byteLength;
        this.rx.writeWait.wake();
      }
      return { data: d.data.subarray(0, len), from: d.from, anc: d.anc, ipMeta: d.ipMeta, truncated: d.data.byteLength > len };
    }
    if (this.state !== 'connected' && this.state !== 'closed' && this.state !== 'connecting') {
      throw new KError(this.takeError() || E.NOTCONN);
    }
    const rx = this.rx;
    if (len === 0) return { data: EMPTY, from: null, anc: null };
    while (rx.available === 0) {
      // A reset connection reports its error once, then reads EOF.
      if (this.soError) throw new KError(this.takeError());
      if (rx.writers === 0) return { data: EMPTY, from: null, anc: null };
      this.lookedEmpty();
      if (dontWait) throw new KError(E.AGAIN);
      await this.block(task, rx.readWait, deadline);
    }
    // A read that reaches data sent with descriptors or credentials gets
    // them, and stops at the end of that data (as Linux stops after the
    // message that carried them).
    let n = Math.min(len, rx.available);
    let anc: Ancillary | null = null;
    const mark = this.marks[0];
    if (mark && mark.at < this.rxOut + n) {
      n = Math.min(n, mark.end - this.rxOut);
      anc = mark.anc;
      if (!peek) this.marks.shift();
    }
    if (peek) return { data: rx.peek(n), from: null, anc };
    const data = rx.take(n);
    this.rxOut += n;
    rx.writeWait.wake();
    this.out?.consumed(data.byteLength);
    return { data, from: null, anc };
  }

  /**
   * Sends `data`; on a UNIX-domain socket with `anc`, the descriptors and
   * credentials of SCM_RIGHTS and SCM_CREDENTIALS (scm.ts), which go back
   * to the sender unless a socket queued them.
   */
  async send(
    task: Task | null,
    data: Uint8Array,
    flags: number,
    to: SockAddr | null,
    anc: Ancillary | null = null,
    ipMeta: IpMeta | null = null,
  ): Promise<number> {
    if (!anc) return this.sendData(task, data, flags, to, null, ipMeta);
    try {
      return await this.sendData(task, data, flags, to, anc, ipMeta);
    } finally {
      if (!anc.queued) this.net.scm.drop(anc);
    }
  }

  private async sendData(
    task: Task | null,
    data: Uint8Array,
    flags: number,
    to: SockAddr | null,
    anc: Ancillary | null,
    ipMeta: IpMeta | null,
  ): Promise<number> {
    if (!this.isStream) {
      if (this.domain === A.AF_NETLINK) {
        const dest = to ?? this.remote;
        if (dest && dest.family !== A.AF_NETLINK) throw new KError(E.AFNOSUPPORT);
        if (!this.local) {
          this.local = { family: A.AF_NETLINK, pid: this.net.allocNetlinkPid(task?.proc.pid ?? 1), groups: 0 };
          if (this.state === 'new') this.state = 'bound';
        }
        // Only kernel-addressed messages (nl_pid === 0) are handled by the kernel.
        if ((dest?.pid ?? 0) !== 0) throw new KError(E.CONNREFUSED);
        if ((dest?.groups ?? 0) !== 0) return data.byteLength;
        if (this.datagrams.length >= DGRAM_QUEUE || this.datagramBytes >= RX_CAPACITY) {
          this.soError = E.NOBUFS;
          this.rx.readWait.wake();
          return data.byteLength;
        }
        const from: SockAddr = { family: A.AF_NETLINK, pid: 0, groups: 0 };
        netlinkReply(data, this.local.pid ?? 0, (pkt) => {
          if (this.datagrams.length >= DGRAM_QUEUE || this.datagramBytes + pkt.byteLength > RX_CAPACITY) {
            this.soError = E.NOBUFS;
            this.rx.readWait.wake();
            return false;
          }
          this.queueDatagram(pkt, from, null);
          return true;
        });
        return data.byteLength;
      }
      if (this.domain === A.AF_UNIX && !this.peer) return this.sendUnixDatagram(task, data, flags, to, anc);
      return this.sendDatagram(task, data, to, anc, ipMeta);
    }
    const peer = this.peer;
    const broken = (): KError => {
      if (task && !(flags & A.MSG_NOSIGNAL)) this.net.host.sigpipe(task);
      return new KError(E.PIPE);
    };
    if (this.out && (this.state === 'connected' || this.state === 'connecting')) {
      return this.sendOutside(task, this.out, data, flags, broken);
    }
    if (this.state === 'connecting') {
      // A connection in the box that waits for room at its listener (connectInside): as Linux, a send waits for it.
      if (this.nonblock || (flags & A.MSG_DONTWAIT) !== 0) throw new KError(E.AGAIN);
      const own = data.slice(); // the caller's buffer is only valid until we sleep
      const deadline = this.deadline(A.SO_SNDTIMEO);
      while (this.state === 'connecting') await this.block(task, this.changeWait, deadline);
      return this.sendData(task, own, flags, to, anc, ipMeta);
    }
    if (this.state !== 'connected' || !peer) {
      if (this.soError) throw new KError(this.takeError());
      throw this.state === 'closed' || this.shutWrite ? broken() : new KError(E.NOTCONN);
    }
    if (this.shutWrite) throw broken();
    // A connection the peer reset (SO_LINGER) says so once, then EPIPE.
    if (this.soError) throw new KError(this.takeError());
    anc = this.withCred(task, peer, anc);
    const dontWait = this.nonblock || (flags & A.MSG_DONTWAIT) !== 0;
    const deadline = this.deadline(A.SO_SNDTIMEO);
    const total = data.byteLength;
    let written = 0;
    let own: Uint8Array | null = null;
    let mark: Mark | null = null;
    try {
      for (;;) {
        const prx = peer.rx;
        if (prx.readers === 0) {
          if (written > 0) return written;
          // The peer closed. TCP finds out that nobody wants the data from the reset the peer's host
          // answers it with: the write that brings it about succeeds (Linux), the next ones fail.
          // UNIX-domain sockets fail at once, and so does TCP after a reset from the peer.
          // A zero-length TCP send transmits no segment and therefore does not elicit a reset.
          if (this.domain === A.AF_UNIX || this.pipeBroken) throw broken();
          if (total > 0) this.pipeBroken = true;
          return total;
        }
        const n = prx.put((own ?? data).subarray(written));
        if (n > 0) {
          written += n;
          mark = peer.queued(n, anc, mark);
          prx.readWait.wake();
        }
        if (written === total) return written;
        if (dontWait) {
          if (written > 0) return written;
          throw new KError(E.AGAIN);
        }
        // The caller's buffer is only valid until we sleep: keep a copy.
        if (!own) {
          own = data.slice();
          this.sending++;
        }
        try {
          await this.block(task, prx.writeWait, deadline);
        } catch (err) {
          if (written > 0) return written;
          throw err;
        }
        // What it had not queued is let go. Linux: EPIPE, with SIGPIPE on TCP but not on a UNIX-domain socket.
        if (this.endSends) {
          if (written > 0) return written;
          throw this.domain === A.AF_UNIX ? new KError(E.PIPE) : broken();
        }
      }
    } finally {
      // The last send that waited, after a close from the box: now the peer reads EOF.
      if (own && --this.sending === 0 && this.closeAfterSends) this.closeWriteSide();
    }
  }

  /** A reader found nothing to read (or the host takes it so: HostUnixConnection.idle). */
  lookedEmpty(): void {
    if (this.lookedAt === this.rxIn) return;
    this.lookedAt = this.rxIn;
    this.lookWait?.wake();
  }

  /** Whether a reader found nothing to read since the last byte queued in `rx` (lookedAt). */
  get lookedSinceSent(): boolean {
    return this.lookedAt === this.rxIn;
  }

  /** Counts `n` bytes a sender queued in `rx`, marked when they came with `anc` (`mark`: that send's so far). */
  private queued(n: number, anc: Ancillary | null, mark: Mark | null): Mark | null {
    if (anc) {
      if (!mark) {
        mark = { at: this.rxIn, end: this.rxIn, anc };
        this.marks.push(mark);
        anc.queued = true;
      }
      // Bytes that another writer slipped in between do not join it.
      if (mark.end === this.rxIn) mark.end += n;
    }
    this.rxIn += n;
    return mark;
  }

  /** Adds the sender's credentials when either end of a UNIX-domain socket asked for them (SO_PASSCRED). */
  private withCred(task: Task | null, target: Socket, anc: Ancillary | null): Ancillary | null {
    if (this.domain !== A.AF_UNIX || !task || anc?.cred || !(this.passCred || target.passCred)) return anc;
    const cred = credOf(task);
    if (!anc) return { files: [], cred, uid: 0, queued: false };
    anc.cred = cred;
    return anc;
  }

  /** Sends on a connection outside the box: as much as the backend takes, waiting for room. */
  private async sendOutside(task: Task | null, out: Outbound, data: Uint8Array, flags: number, broken: () => KError): Promise<number> {
    const dontWait = this.nonblock || (flags & A.MSG_DONTWAIT) !== 0;
    const deadline = this.deadline(A.SO_SNDTIMEO);
    const total = data.byteLength;
    let written = 0;
    let own: Uint8Array | null = null;
    for (;;) {
      if (this.shutWrite || out.phase === 'closed' || this.out !== out) {
        if (written > 0) return written;
        if (this.soError) throw new KError(this.takeError());
        if (this.shutWrite || this.out !== out || !out.orderly || this.pipeBroken) throw broken();
        // The remote host closed in order (CLOSE_WAIT): as with TCP in the box (sendData), the write that draws the
        // reset from its host succeeds and the next ones fail. A zero-length one sends nothing, so it draws nothing.
        if (total > 0) {
          this.pipeBroken = true;
          this.changeWait.wake();
        }
        return total;
      }
      if (out.phase === 'open') {
        written += out.write((own ?? data).subarray(written));
        if (written === total) return written;
      }
      if (dontWait) {
        if (written > 0) return written;
        throw new KError(E.AGAIN);
      }
      // The caller's buffer is only valid until we sleep: keep a copy.
      if (!own) own = data.slice();
      try {
        await this.block(task, this.changeWait, deadline);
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
  private async sendUnixDatagram(
    task: Task | null,
    data: Uint8Array,
    flags: number,
    to: SockAddr | null,
    anc: Ancillary | null,
  ): Promise<number> {
    const target = to ? this.unixTarget(task, to) : this.dgramPeer;
    if (!target) throw new KError(E.NOTCONN);
    if (data.byteLength > RX_CAPACITY) throw new KError(E.MSGSIZE);
    const dontWait = this.nonblock || (flags & A.MSG_DONTWAIT) !== 0;
    const deadline = this.deadline(A.SO_SNDTIMEO);
    let own: Uint8Array | null = null;
    for (;;) {
      if (target.state === 'closed') throw new KError(E.CONNREFUSED);
      if (target.datagrams.length < DGRAM_QUEUE && target.datagramBytes + data.byteLength <= RX_CAPACITY) break;
      if (dontWait) throw new KError(E.AGAIN);
      // The caller's buffer is only valid until we sleep: keep a copy.
      if (!own) own = data.slice();
      await this.block(task, target.rx.writeWait, deadline);
    }
    target.queueDatagram(own ?? data.slice(), this.local, this.withCred(task, target, anc));
    return data.byteLength;
  }

  private sendDatagram(
    task: Task | null,
    data: Uint8Array,
    to: SockAddr | null,
    anc: Ancillary | null,
    ipMeta: IpMeta | null,
  ): number {
    if (this.peer) {
      // A datagram socketpair: deliver straight to the other end.
      const peer = this.peer;
      if (peer.state === 'closed') throw new KError(E.CONNREFUSED);
      peer.queueDatagram(data.slice(), this.local, this.withCred(task, peer, anc));
      return data.byteLength;
    }
    const dest = to ?? this.remote;
    if (!dest) throw new KError(E.DESTADDRREQ);
    if (dest.family !== this.domain) throw new KError(E.AFNOSUPPORT);
    if (data.byteLength > maxPayload(this.domain)) throw new KError(E.MSGSIZE);
    if (!this.local || !this.local.port) this.bindEphemeralUdp(dest);
    const udp = this.udp!;
    const wildcard = !this.local?.addr || this.local.addr === '0.0.0.0' || /^[0:]+$/.test(this.local.addr);
    const v6Meta = (mcast: boolean): IpMeta | null => {
      if (this.domain !== A.AF_INET6) return null;
      const hoplimit = ipMeta?.hoplimit !== undefined && ipMeta.hoplimit >= 0 ? ipMeta.hoplimit : mcast ? udp.multicastHops : udp.unicastHops;
      const tclass = ipMeta?.tclass !== undefined && ipMeta.tclass >= 0 ? ipMeta.tclass : udp.tclass;
      return { hoplimit, tclass };
    };
    if (isMulticast(dest.family, dest.addr) || isBroadcast(dest.family, dest.addr)) {
      // Heard by the box's sockets on the port: those in the group, or all for broadcast.
      const broadcast = isBroadcast(dest.family, dest.addr);
      if (broadcast && !this.flag(A.SO_BROADCAST)) throw new KError(E.ACCES);
      if (!broadcast && !udp.loop) return data.byteLength;
      const from = { ...this.local!, addr: wildcard ? (this.domain === A.AF_INET6 ? '0:0:0:0:0:0:0:1' : udp.multicastSource) : this.local!.addr };
      const meta = v6Meta(true);
      for (const s of this.net.udp.all(dest.port ?? 0)) {
        if (s.domain === this.domain && (broadcast || s.udpOptions?.hears(dest.addr!, from.addr))) s.deliverDatagram(data.slice(), from, meta);
      }
      return data.byteLength;
    }
    if (!isLocalAddress(dest)) {
      const dns = this.net.dns;
      if (dns && dest.family === A.AF_INET && dest.addr === DNS_ADDRESS) {
        // The box's DNS server, which listens on port 53 only.
        if (dest.port === DNS_PORT) dns.serveDatagram(this, data, { family: A.AF_INET, addr: DNS_ADDRESS, port: DNS_PORT });
        else if (this.remote && !to) this.datagramError(this.remote, E.CONNREFUSED);
        return data.byteLength;
      }
      // Other hosts through the backend, where it carries UDP; the box has no IPv6 route.
      const backend = this.net.backend;
      if (!backend?.datagram || dest.family !== A.AF_INET) throw new KError(E.NETUNREACH);
      this.outUdp ??= new UdpOutside(backend as Required<NetBackend>, dns?.names, this);
      this.outUdp.send(dest.addr ?? '', dest.port ?? 0, data);
      return data.byteLength;
    }
    // Like real UDP, a datagram to a port nobody listens on vanishes. It comes from the address it
    // was sent to when the sender is bound to any address: the box has one host.
    if (this.v6only && mappedIpv4(dest.addr)) throw new KError(E.NETUNREACH);
    const any = dest.addr === '0.0.0.0' ? '127.0.0.1' : /^[0:]+$/.test(dest.addr ?? '') ? '0:0:0:0:0:0:0:1' : dest.addr;
    const from = wildcard ? { ...this.local!, addr: any } : this.local;
    const receiver = this.net.udp.receiver(dest.port ?? 0, this.local?.port ?? 0, destKey(dest));
    if (receiver) {
      const deliveredFrom =
        from && receiver.domain !== from.family
          ? { family: receiver.domain, addr: addressIn(receiver.domain, from.addr ?? ''), port: from.port }
          : from;
      receiver.deliverDatagram(data.slice(), deliveredFrom, v6Meta(false));
    } else if (this.remote && !to) {
      // As Linux reports the ICMP port unreachable to a connected socket: on its next call.
      this.soError = E.CONNREFUSED;
      this.rx.readWait.wake();
    }
    return data.byteLength;
  }

  private queueDatagram(data: Uint8Array, from: SockAddr | null, anc: Ancillary | null, ipMeta: IpMeta | null = null): void {
    this.datagrams.push({ data, from, anc, ipMeta });
    if (anc) anc.queued = true;
    this.datagramBytes += data.byteLength;
    this.rx.readWait.wake();
  }

  /** Concrete local address a UDP socket uses when talking to `dest`. */
  private udpSourceAddr(dest: SockAddr): string {
    if (this.domain === A.AF_INET6) {
      const v4 = dest.family === A.AF_INET ? (dest.addr ?? '0.0.0.0') : mappedIpv4(dest.addr);
      if (v4 !== null) {
        const src = isLocalAddress({ family: A.AF_INET, addr: v4 }) ? arrivalAddress({ family: A.AF_INET, addr: v4 }) : BOX_ADDRESS;
        return addressIn(A.AF_INET6, src);
      }
      return '0:0:0:0:0:0:0:1';
    }
    return isLocalAddress(dest) ? arrivalAddress(dest) : BOX_ADDRESS;
  }

  /** Gives an unbound UDP socket a port, and the address it sends from to `dest`. */
  private bindEphemeralUdp(dest: SockAddr): void {
    const port = this.net.allocPort(this.net.udp);
    const addr = this.addrLocked && this.local ? this.local.addr : this.udpSourceAddr(dest);
    this.local = { family: this.domain, addr, port };
    this.net.udp.add(port, this);
    if (this.state === 'new') this.state = 'bound';
  }

  /**
   * Queues a datagram that arrived for this socket; like real UDP, it is
   * dropped when the queue is full (by count, or once it holds more than
   * the receive buffer, as Linux counts it), and a connected socket hears
   * only from the address it is connected to.
   */
  deliverDatagram(data: Uint8Array, from: SockAddr | null, ipMeta: IpMeta | null = null): void {
    if (this.state === 'closed' || this.datagrams.length >= DGRAM_QUEUE || this.datagramBytes > RX_CAPACITY) return;
    const peer = this.remote;
    if (peer && from && (peer.port !== from.port || peer.addr !== from.addr)) return;
    this.queueDatagram(data, from, null, ipMeta);
  }

  /** Datagrams to `to` failed: as Linux treats an ICMP error, a socket connected to it reports it once. */
  datagramError(to: SockAddr, errno: number): void {
    const peer = this.remote;
    if (this.state === 'closed' || !peer || peer.port !== to.port || peer.addr !== to.addr) return;
    this.soError = errno;
    this.rx.readWait.wake();
  }

  async read(task: Task | null, len: number): Promise<Uint8Array> {
    if (len === 0) return EMPTY;
    const r = await this.recv(task, len, 0);
    // read() has no room for control data: descriptors that came along are closed.
    if (r.anc) this.net.scm.drop(r.anc);
    return r.data;
  }

  write(task: Task | null, data: Uint8Array): Promise<number> {
    return this.send(task, data, 0, null);
  }

  shutdown(how: number): void {
    if (this.isStream && this.state !== 'connected') throw new KError(E.NOTCONN);
    if (how === A.SHUT_RD || how === A.SHUT_RDWR) {
      this.rx.readers = 0;
      this.rx.writeWait.wake();
      if (this.out) {
        // Reads see EOF; what still arrives is dropped (outbound.ts).
        this.rx.writers = 0;
        this.rx.readWait.wake();
      }
    }
    if (how === A.SHUT_WR || how === A.SHUT_RDWR) {
      this.endSends = true;
      this.closeWriteSide();
    }
    this.changeWait.wake();
  }

  private closeWriteSide(): void {
    if (this.shutWrite) return;
    this.shutWrite = true;
    this.out?.endWrite();
    const peer = this.peer;
    if (peer) {
      peer.rx.writers = 0;
      peer.rx.readWait.wake();
      // A send of ours that waits for room there ends (sendData).
      if (this.endSends) peer.rx.writeWait.wake();
    }
  }

  // --- options and names -----------------------------------------------------------

  /**
   * Stores an option: a number, except SO_LINGER ({ onoff, linger }).
   * SO_REUSEADDR and SO_REUSEPORT matter to bind() and listen() (ports.ts),
   * SO_LINGER with a zero time makes close() reset the connection,
   * SO_RCVTIMEO and SO_SNDTIMEO (ms) bound blocking calls, SO_PASSCRED adds
   * the sender's credentials to what is received.
   */
  setOption(level: number, name: number, value: KValue): void {
    if (level === A.IPPROTO_IPV6 && name === A.IPV6_V6ONLY) {
      if (this.domain !== A.AF_INET6) throw new KError(E.NOPROTOOPT);
      if (this.state !== 'new') throw new KError(E.INVAL);
      this.options.set(level * 65536 + name, value ? 1 : 0);
      return;
    }
    if (this.udp?.set(level, name, value)) return;
    if (level === A.SOL_SOCKET && (name === A.SO_RCVBUF || name === A.SO_SNDBUF)) {
      // As Linux: held to the maximum, doubled for bookkeeping, and at least a minimum (the box's buffers stay as they are).
      value = Math.max(Math.min(Math.max(0, value as number), BUF_MAX) * 2, name === A.SO_RCVBUF ? 2304 : 4608);
    }
    this.options.set(level * 65536 + name, value);
  }

  getOption(level: number, name: number): KValue {
    if (level === A.IPPROTO_IPV6 && name === A.IPV6_V6ONLY) {
      if (this.domain !== A.AF_INET6) throw new KError(E.NOPROTOOPT);
      return this.v6only ? 1 : 0;
    }
    if (level === A.SOL_SOCKET) {
      switch (name) {
        case A.SO_ERROR:
          return this.takeError();
        case A.SO_TYPE:
          return this.type;
        case A.SO_PROTOCOL:
          return this.protocol;
        case A.SO_DOMAIN:
          return this.domain;
        case A.SO_ACCEPTCONN:
          return this.state === 'listening' ? 1 : 0;
        case A.SO_SNDBUF:
        case A.SO_RCVBUF:
          return this.options.get(level * 65536 + name) ?? RX_CAPACITY;
        case A.SO_LINGER:
          return this.options.get(level * 65536 + name) ?? { onoff: 0, linger: 0 };
        default:
          break;
      }
    }
    return this.udp?.get(level, name) ?? this.options.get(level * 65536 + name) ?? 0;
  }

  /** close() resets the connection instead of closing it: SO_LINGER with a zero time. */
  private get lingerReset(): boolean {
    const l = this.options.get(A.SOL_SOCKET * 65536 + A.SO_LINGER) as { onoff: number; linger: number } | undefined;
    return !!l && l.onoff !== 0 && l.linger === 0;
  }
  /** Bytes received and not yet read (rx_queue in /proc/net). */
  queuedBytes(): number {
    return this.isStream ? this.rx.available : this.datagramBytes;
  }

  localName(): SockAddr {
    return this.local ?? this.defaultLocal();
  }

  peerName(): SockAddr {
    if (!this.remote || this.peerReset) throw new KError(E.NOTCONN);
    return this.remote;
  }

  ioctl(_task: Task | null, request: number, arg: KValue): KValue {
    const req = request >>> 0;
    if (req === A.FIONREAD) return this.isStream ? this.rx.available : (this.datagrams[0]?.data.byteLength ?? 0);
    if (req === A.SIOCGIFINDEX || req === A.SIOCGIFTXQLEN) {
      const iface = typeof arg === 'string' ? interfaceByName(arg) : undefined;
      if (!iface) throw new KError(E.NODEV);
      return req === A.SIOCGIFINDEX ? iface.index : iface.txqlen;
    }
    if (req === A.SIOCGIFNAME) {
      const iface = typeof arg === 'number' ? interfaceByIndex(arg) : undefined;
      if (!iface) throw new KError(E.NODEV);
      return iface.name;
    }
    throw new KError(E.NOTTY);
  }

  poll(): number {
    let mask = 0;
    if (!this.isStream) {
      if (this.datagrams.length > 0) mask |= A.POLLIN;
      if (this.soError) mask |= A.POLLERR;
      const peer = this.dgramPeer;
      if (peer && peer.state !== 'closed' && peer.datagrams.length >= DGRAM_QUEUE) return mask;
      return mask | A.POLLOUT;
    }
    if (this.state === 'listening') return this.backlog.length > 0 ? A.POLLIN : 0;
    if (this.state === 'connecting') return this.soError ? A.POLLERR : 0;
    // A failed connection attempt: readable and writable, so that the error is noticed.
    if (this.state !== 'connected') return A.POLLOUT | A.POLLHUP | (this.soError ? A.POLLIN | A.POLLERR : 0);
    if (this.rx.available > 0) mask |= A.POLLIN;
    else this.lookedEmpty();
    if (this.rx.writers === 0) mask |= A.POLLIN | A.POLLRDHUP;
    if (this.soError) mask |= A.POLLERR;
    const out = this.out;
    if (out) {
      // As Linux reports TCP: writable once the send side is shut down or gone; hung up once both directions are, or after
      // a reset. The remote host's orderly close (CLOSE_WAIT) is no hang-up until a write has drawn the reset.
      const closed = out.phase === 'closed';
      if (closed || this.shutWrite || out.writeRoom > 0) mask |= A.POLLOUT;
      if ((closed && (!out.orderly || this.pipeBroken)) || (this.shutWrite && this.rx.writers === 0)) mask |= A.POLLHUP;
      return mask;
    }
    const peer = this.peer;
    if (!peer || peer.rx.readers === 0) mask |= A.POLLOUT | A.POLLHUP;
    else if (peer.rx.space > 0 && !this.shutWrite) mask |= A.POLLOUT;
    return mask;
  }

  pollQueues(): WaitQueue[] {
    const q = [this.rx.readWait, this.rx.writeWait, this.acceptWait, this.changeWait];
    if (this.peer) q.push(this.peer.rx.writeWait, this.peer.rx.readWait);
    if (this.dgramPeer) q.push(this.dgramPeer.rx.writeWait);
    return q;
  }

  /** The messages queued here that carry descriptors or credentials (scm.ts). */
  queuedAncillary(): Ancillary[] {
    const all = this.marks.map((m) => m.anc);
    for (const d of this.datagrams) if (d.anc) all.push(d.anc);
    return all;
  }

  /** Drops what queued messages carry; their bytes stay. */
  dropAncillary(): void {
    for (const anc of this.queuedAncillary()) this.net.scm.drop(anc);
    this.marks = [];
    for (const d of this.datagrams) d.anc = null;
  }

  unref(): void {
    super.unref();
    // Only messages in flight still refer to it: it may be in a cycle that no one can receive.
    if (this.inflight > 0 && this.refs === this.inflight) this.net.scm.collect(this.net.sockets);
  }

  protected release(): void {
    this.net.sockets.delete(this);
    const wasListening = this.state === 'listening';
    const stream = this.isStream;
    const reset = stream && this.state === 'connected' && (this.abort || this.lingerReset);
    this.state = 'closed';
    if (this.domain === A.AF_UNIX) {
      if (this.unixPath?.startsWith('\0')) this.net.abstractUnix.delete(this.unixPath);
    } else if (this.domain === A.AF_NETLINK) {
      if (this.local?.pid) this.net.netlinkPids.delete(this.local.pid);
    } else if (this.local?.port) {
      const port = this.local.port;
      const table = stream ? this.net.tcp : this.net.udp;
      if (table.remove(port, this) && wasListening && !table.hasListener(port)) this.net.announce(port, false);
    }
    // Connections nobody accepted are reset.
    for (const pending of this.backlog) {
      pending.abort = true;
      pending.release();
    }
    this.backlog = [];
    this.acceptWait.wake();
    this.roomWait?.wake();
    // Descriptors in flight to us are closed.
    this.dropAncillary();
    // Tell the peer we are gone: it reads EOF and its writes fail; after a
    // reset, it first reads ECONNRESET.
    this.rx.readers = 0;
    this.rx.writeWait.wake();
    if (reset) {
      if (this.out) this.out.reset();
      else if (this.peer) {
        this.peer.soError = E.CONNRESET;
        this.peer.pipeBroken = true;
        this.peer.peerReset = true;
      }
      this.out = null;
    }
    // A send another thread still has waiting goes on (sendData closes this side once the last one is done).
    if (!this.sending || this.endSends || reset) this.closeWriteSide();
    else this.closeAfterSends = true;
    // A connection outside the box still sends what it holds, then closes.
    this.out?.close();
    this.out = null;
    this.outUdp?.close();
    this.outUdp = null;
    this.changeWait.wake();
  }
  /**
   * Closes a socket that is not owned by any fd table (host-side use): its sends that wait end, and what it had not
   * read goes with its buffer (the box's end, which may stay open, still refers to it).
   */
  closeFromHost(): void {
    this.endSends = true;
    this.unref();
    if (this.state === 'closed') this.rx.drop();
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
