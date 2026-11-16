// Socket syscalls.

import * as A from '../../shared/abi.ts';
import { MAX_IO_BYTES } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';
import { Socket, createSocketPair, type SockAddr } from '../net/socket.ts';
import type { Task } from '../task.ts';

const TYPE_MASK = 0xf;

export function installNetSyscalls(k: Kernel): void {
  const h = k.handlers;

  const sock = (task: Task, fd: number): Socket => {
    const f = task.proc.fds.get(fd);
    if (!(f instanceof Socket)) throw new KError(E.NOTSOCK);
    return f;
  };

  const checkDomain = (domain: number, type: number): void => {
    if (domain !== A.AF_INET && domain !== A.AF_INET6 && domain !== A.AF_UNIX) throw new KError(E.AFNOSUPPORT);
    if (type !== A.SOCK_STREAM && type !== A.SOCK_DGRAM) throw new KError(E.PROTONOSUPPORT);
  };

  h[K.socket] = (task, domain: number, type: number, protocol: number) => {
    const kind = type & TYPE_MASK;
    checkDomain(domain, kind);
    const s = new Socket(k.net, domain, kind, protocol, type & A.SOCK_NONBLOCK);
    return task.proc.fds.alloc(s, (type & A.SOCK_CLOEXEC) !== 0);
  };

  h[K.socketpair] = (task, domain: number, type: number, _protocol: number) => {
    const kind = type & TYPE_MASK;
    if (domain !== A.AF_UNIX) throw new KError(E.OPNOTSUPP);
    checkDomain(domain, kind);
    const [a, b] = createSocketPair(k.net, domain, kind, type & A.SOCK_NONBLOCK);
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
    sock(task, fd).listen(backlog);
    return 0;
  };

  h[K.accept] = async (task, fd: number, flags: number) => {
    const conn = await sock(task, fd).accept(task);
    if (flags & A.SOCK_NONBLOCK) conn.flags |= A.O_NONBLOCK;
    const newfd = task.proc.fds.alloc(conn, (flags & A.SOCK_CLOEXEC) !== 0);
    return { fd: newfd, addr: conn.remote as unknown as KValue };
  };

  h[K.connect] = async (task, fd: number, addr: SockAddr | null) => {
    await sock(task, fd).connect(task, addr);
    return 0;
  };

  h[K.sendto] = (task, fd: number, data: Uint8Array, flags: number, addr: SockAddr | null) => {
    return sock(task, fd).send(task, data, flags, addr);
  };

  h[K.recvfrom] = async (task, fd: number, len: number, flags: number) => {
    const r = await sock(task, fd).recv(task, Math.min(len >>> 0, MAX_IO_BYTES), flags);
    return { data: r.data, addr: r.from as unknown as KValue };
  };

  h[K.shutdown] = (task, fd: number, how: number) => {
    sock(task, fd).shutdown(how);
    return 0;
  };

  h[K.setsockopt] = (task, fd: number, level: number, name: number, value: number) => {
    sock(task, fd).setOption(level, name, value);
    return 0;
  };

  h[K.getsockopt] = (task, fd: number, level: number, name: number) => {
    return sock(task, fd).getOption(level, name);
  };

  h[K.getsockname] = (task, fd: number) => sock(task, fd).localName() as unknown as KValue;

  h[K.getpeername] = (task, fd: number) => sock(task, fd).peerName() as unknown as KValue;
}
