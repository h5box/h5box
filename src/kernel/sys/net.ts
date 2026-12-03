// Socket syscalls.

import * as A from '../../shared/abi.ts';
import { BROWSER_SOCKET } from '../../shared/browser.ts';
import { MAX_IO_BYTES } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';
import { NO_CRED, type UCred } from '../net/scm.ts';
import { Socket, createSocketPair, type SockAddr } from '../net/socket.ts';
import type { Task } from '../task.ts';

const TYPE_MASK = 0xf;

/** The control data of sendmsg(). */
interface Control {
  rights?: number[];
  cred?: UCred;
  hoplimit?: number;
  tclass?: number;
  v6Invalid?: boolean;
}

export function installNetSyscalls(k: Kernel): void {
  const h = k.handlers;

  const sock = (task: Task, fd: number): Socket => {
    const f = task.proc.fds.get(fd);
    if (!(f instanceof Socket)) throw new KError(E.NOTSOCK);
    return f;
  };

  const checkDomainAndProtocol = (domain: number, type: number, protocol: number): number => {
    if (domain === A.AF_NETLINK) {
      if (type !== A.SOCK_RAW && type !== A.SOCK_DGRAM) {
        if (type === A.SOCK_STREAM || type === A.SOCK_RDM || type === A.SOCK_SEQPACKET) throw new KError(E.SOCKTNOSUPPORT);
        throw new KError(E.INVAL);
      }
      if (protocol !== A.NETLINK_ROUTE) throw new KError(E.PROTONOSUPPORT);
      return protocol;
    }
    if (domain !== A.AF_INET && domain !== A.AF_INET6 && domain !== A.AF_UNIX) throw new KError(E.AFNOSUPPORT);
    if (type !== A.SOCK_STREAM && type !== A.SOCK_DGRAM) {
      if (type === A.SOCK_RAW || type === A.SOCK_RDM || type === A.SOCK_SEQPACKET) throw new KError(E.SOCKTNOSUPPORT);
      throw new KError(E.INVAL);
    }
    if (domain === A.AF_UNIX) {
      if (protocol !== 0 && protocol !== A.AF_UNIX) throw new KError(E.PROTONOSUPPORT);
      return 0;
    }
    const want = type === A.SOCK_STREAM ? A.IPPROTO_TCP : A.IPPROTO_UDP;
    if (protocol !== 0 && protocol !== want) throw new KError(E.PROTONOSUPPORT);
    return want;
  };

  h[K.socket] = (task, domain: number, type: number, protocol: number) => {
    const kind = type & TYPE_MASK;
    const proto = checkDomainAndProtocol(domain, kind, protocol);
    const s = new Socket(k.net, domain, kind, proto, type & A.SOCK_NONBLOCK);
    s.uid = task.proc.cred.euid;
    return task.proc.fds.alloc(s, (type & A.SOCK_CLOEXEC) !== 0);
  };

  h[K.socketpair] = (task, domain: number, type: number, protocol: number) => {
    const kind = type & TYPE_MASK;
    if (domain !== A.AF_UNIX) throw new KError(E.OPNOTSUPP);
    checkDomainAndProtocol(domain, kind, protocol);
    const [a, b] = createSocketPair(k.net, domain, kind, type & A.SOCK_NONBLOCK);
    a.uid = b.uid = task.proc.cred.euid;
    const cloexec = (type & A.SOCK_CLOEXEC) !== 0;
    const fds = task.proc.fds;
    const fa = fds.alloc(a, cloexec);
    return [fa, fds.alloc(b, cloexec)];
  };

  h[K.bind] = (task, fd: number, addr: SockAddr | null) => {
    sock(task, fd).bind(task, addr);
    return 0;
  };

  h[K.listen] = (task, fd: number, backlog: number) => {
    const s = sock(task, fd);
    const was = s.state;
    s.listen(backlog, task.proc.pid);
    const port = s.local?.port ?? 0;
    if (k.audit && was !== 'listening' && s.domain !== A.AF_UNIX && !k.net.internalPorts.has(port)) k.audit.listen(task, port);
    return 0;
  };

  h[K.accept] = async (task, fd: number, flags: number) => {
    const conn = await sock(task, fd).accept(task);
    if (flags & A.SOCK_NONBLOCK) conn.flags |= A.O_NONBLOCK;
    const newfd = task.proc.fds.alloc(conn, (flags & A.SOCK_CLOEXEC) !== 0);
    return { fd: newfd, addr: conn.remote as unknown as KValue };
  };

  h[K.connect] = async (task, fd: number, addr: SockAddr | null) => {
    if (addr?.family === A.AF_UNIX && addr.path === BROWSER_SOCKET) k.ensureBrowserBridge();
    await sock(task, fd).connect(task, addr);
    return 0;
  };

  // sendto, and sendmsg with `control`: UNIX-domain descriptors/credentials
  // (SCM_RIGHTS, SCM_CREDENTIALS) and IPv6 RFC 3542 hoplimit/tclass.
  h[K.sendto] = (task, fd: number, data: Uint8Array, flags: number, addr: SockAddr | null, control: Control | null = null) => {
    const s = sock(task, fd);
    if (!control) return s.send(task, data, flags, addr);
    const hasUnix = (control.rights !== undefined && control.rights.length > 0) || control.cred != null;
    if (hasUnix && s.domain !== A.AF_UNIX) throw new KError(E.INVAL);
    const anc = hasUnix ? k.net.scm.attach(task, control.rights ?? [], control.cred ?? null) : null;
    if (s.domain === A.AF_INET6 && control.v6Invalid) throw new KError(E.INVAL);
    const ipMeta =
      s.domain === A.AF_INET6 && (control.hoplimit !== undefined || control.tclass !== undefined)
        ? { hoplimit: control.hoplimit, tclass: control.tclass }
        : null;
    return s.send(task, data, flags, addr, anc, ipMeta);
  };

  // recvfrom, and recvmsg with room for `maxFds` descriptors (-1: no control
  // buffer). Descriptors that came along are installed, the rest closed
  // (`ctrunc`); `cred` is there when the socket has SO_PASSCRED; `hoplimit`
  // and `tclass` are there when IPV6_RECVHOPLIMIT / IPV6_RECVTCLASS are set.
  h[K.recvfrom] = async (task, fd: number, len: number, flags: number, maxFds = -1) => {
    const s = sock(task, fd);
    const r = await s.recv(task, Math.min(len >>> 0, MAX_IO_BYTES), flags);
    const out: { [key: string]: KValue } = { data: r.data, addr: r.from as unknown as KValue };
    if (r.truncated) out.truncated = true;
    if (r.anc && r.anc.files.length > 0) {
      const cloexec = (flags & A.MSG_CMSG_CLOEXEC) !== 0;
      const got = k.net.scm.deliver(r.anc, task.proc.fds, maxFds, cloexec, (flags & A.MSG_PEEK) !== 0);
      out.rights = got.fds;
      if (got.truncated) out.ctrunc = true;
    }
    if (s.passCred) out.cred = { ...(r.anc?.cred ?? NO_CRED) };
    if (s.recvHopLimit) out.hoplimit = r.ipMeta?.hoplimit ?? 64;
    if (s.recvTclass) out.tclass = r.ipMeta?.tclass ?? 0;
    return out;
  };

  h[K.shutdown] = (task, fd: number, how: number) => {
    sock(task, fd).shutdown(how);
    return 0;
  };

  h[K.setsockopt] = (task, fd: number, level: number, name: number, value: KValue) => {
    sock(task, fd).setOption(level, name, value);
    return 0;
  };

  h[K.getsockopt] = (task, fd: number, level: number, name: number) => {
    return sock(task, fd).getOption(level, name);
  };

  h[K.getsockname] = (task, fd: number) => sock(task, fd).localName() as unknown as KValue;

  h[K.getpeername] = (task, fd: number) => sock(task, fd).peerName() as unknown as KValue;
}
