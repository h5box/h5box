// WALI adapters for system administration, the kernel log, scheduling,
// System V IPC, signalfd and sendfile: memory layouts in, kernel calls out.
// See src/kernel/sys/admin.ts, mount.ts, ipc.ts, sendfile.ts and signalfd.ts.

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { utf8Decode } from '../../shared/codec.ts';
import { E } from '../../shared/errno.ts';
import { K, unpackStat, type KStat } from '../../shared/kcalls.ts';
import type { Mem } from '../mem.ts';
import * as S from './structs.ts';
import type { WaliImpl } from './syscalls.ts';

/** What these adapters borrow from the main syscall table. */
export interface AdminContext {
  mem: Mem;
  call: (nr: number, ...args: KValue[]) => KValue;
  n: (nr: number, ...args: KValue[]) => number;
  /** CLOCK_REALTIME in ms. */
  now: () => number;
  euid: () => number;
  /** fstat() of a descriptor as the thread itself knows it (the fields of packStat), if it reads the file without the kernel (lease.ts). */
  leasedStat(fd: number): number[] | null;
}

// Layouts (x86-64 with 32-bit pointers and size_t, as wali-musl defines them).
const SIZEOF_IPC_PERM = 48;
const SIZEOF_MSQID_DS = 120;
const SIZEOF_SEMID_DS = 88;
const SIZEOF_SHMID_DS = 112;
const SIZEOF_SEMBUF = 6;
const SIZEOF_TIMEX = 208;
const SIZEOF_SIGINFO = 128;
/** SEMOPM: more operations than this fail with E2BIG in the kernel. */
const SEMOPM = 500;
/** MSGMAX: longer messages fail with EINVAL in the kernel. */
const MSGMAX = 8192;
const STA_UNSYNC = 0x40;
const TIME_ERROR = 5;

interface IpcPermValue {
  key: number;
  uid: number;
  gid: number;
  cuid: number;
  cgid: number;
  mode: number;
  seq: number;
}

export function createAdminSyscalls(ctx: AdminContext): Record<string, WaliImpl> {
  const { mem, call, n } = ctx;
  const str = (ptr: number): string => mem.cstr(ptr >>> 0);
  const optStr = (ptr: number): string | null => (ptr >>> 0 === 0 ? null : str(ptr));
  /** Up to `len` bytes (not necessarily NUL-terminated), stopping at a NUL. */
  const strN = (ptr: number, len: number): string => {
    const bytes = mem.bytes(ptr >>> 0, Math.max(0, Math.min(len, 65)));
    const nul = bytes.indexOf(0);
    return utf8Decode(nul >= 0 ? bytes.subarray(0, nul) : bytes);
  };
  const validTimespec = (p: number): boolean => {
    const nsec = mem.i64n(p + 8);
    return mem.i64n(p) >= 0 && nsec >= 0 && nsec < 1e9;
  };

  // --- System V IPC structures ---------------------------------------------------------

  const writePerm = (p: number, perm: IpcPermValue): void => {
    mem.zero(p, SIZEOF_IPC_PERM);
    mem.setI32(p, perm.key);
    mem.setU32(p + 4, perm.uid);
    mem.setU32(p + 8, perm.gid);
    mem.setU32(p + 12, perm.cuid);
    mem.setU32(p + 16, perm.cgid);
    mem.setU32(p + 20, perm.mode);
    mem.setI32(p + 24, perm.seq);
  };

  /** IPC_SET input: owner, group and mode from the perm block (plus msg_qbytes). */
  const readSet = (p: number, qbytesAt = 0): KValue => {
    const v: Record<string, number> = { uid: mem.u32(p + 4), gid: mem.u32(p + 8), mode: mem.u32(p + 20) };
    if (qbytesAt) v.qbytes = Number(mem.u64(p + qbytesAt));
    return v;
  };

  /** Runs a *ctl call whose result is a number or { ret, ds | info }, writing what it returns at `buf`. */
  const ctl = (r: KValue, buf: number, writeDs: (ds: Record<string, any>) => void, writeInfo: (info: (number | bigint)[]) => void): number => {
    if (typeof r === 'number') return r;
    const res = r as { ret: number; ds?: Record<string, any>; info?: (number | bigint)[] };
    if (res.ds) writeDs(res.ds);
    if (res.info) writeInfo(res.info);
    return res.ret;
  };

  const msgctl = (id: number, cmd: number, buf: number): number => {
    buf >>>= 0;
    cmd &= ~A.IPC_64;
    const needsBuf = cmd !== A.IPC_RMID;
    if (needsBuf && buf === 0) return -E.FAULT;
    const set = cmd === A.IPC_SET ? readSet(buf, 88) : null;
    return ctl(
      call(K.msgctl, id, cmd, set),
      buf,
      (ds) => {
        mem.zero(buf, SIZEOF_MSQID_DS);
        writePerm(buf, ds.perm);
        mem.setI64(buf + 48, ds.stime);
        mem.setI64(buf + 56, ds.rtime);
        mem.setI64(buf + 64, ds.ctime);
        mem.setU64(buf + 72, ds.cbytes);
        mem.setU64(buf + 80, ds.qnum);
        mem.setU64(buf + 88, ds.qbytes);
        mem.setI32(buf + 96, ds.lspid);
        mem.setI32(buf + 100, ds.lrpid);
      },
      (info) => {
        // struct msginfo: seven ints and an unsigned short.
        for (let i = 0; i < 7; i++) mem.setI32(buf + i * 4, Number(info[i]));
        mem.setU16(buf + 28, Number(info[7]));
      },
    );
  };

  const semctl = (id: number, num: number, cmd: number, arg: number): number => {
    cmd &= ~A.IPC_64;
    const p = arg >>> 0;
    switch (cmd) {
      case A.SETVAL:
        return n(K.semctl, id, num, cmd, arg | 0);
      case A.GETALL:
      case A.SETALL: {
        if (p === 0) return -E.FAULT;
        if (cmd === A.GETALL) {
          const r = call(K.semctl, id, num, cmd, null);
          if (typeof r === 'number') return r;
          (r as number[]).forEach((v, i) => mem.setU16(p + i * 2, v));
          return 0;
        }
        const st = call(K.semctl, id, 0, A.IPC_STAT, null);
        if (typeof st === 'number') return st;
        const nsems = (st as { ds: { nsems: number } }).ds.nsems;
        const vals: number[] = [];
        for (let i = 0; i < nsems; i++) vals.push(mem.u16(p + i * 2));
        return n(K.semctl, id, num, cmd, vals);
      }
      case A.IPC_STAT:
      case A.SEM_STAT:
      case A.SEM_STAT_ANY:
      case A.IPC_INFO:
      case A.SEM_INFO:
      case A.IPC_SET:
        if (p === 0) return -E.FAULT;
        break;
      default:
        return n(K.semctl, id, num, cmd, null);
    }
    return ctl(
      call(K.semctl, id, num, cmd, cmd === A.IPC_SET ? readSet(p) : null),
      p,
      (ds) => {
        mem.zero(p, SIZEOF_SEMID_DS);
        writePerm(p, ds.perm);
        mem.setI64(p + 48, ds.otime);
        mem.setI64(p + 56, ds.ctime);
        mem.setU64(p + 64, ds.nsems);
      },
      (info) => info.forEach((v, i) => mem.setI32(p + i * 4, Number(v))),
    );
  };

  const shmctl = (id: number, cmd: number, buf: number): number => {
    buf >>>= 0;
    cmd &= ~A.IPC_64;
    const needsBuf = cmd === A.IPC_STAT || cmd === A.SHM_STAT || cmd === A.SHM_STAT_ANY || cmd === A.IPC_SET ||
      cmd === A.IPC_INFO || cmd === A.SHM_INFO;
    if (needsBuf && buf === 0) return -E.FAULT;
    const set = cmd === A.IPC_SET ? readSet(buf) : null;
    return ctl(
      call(K.shmctl, id, cmd, set),
      buf,
      (ds) => {
        mem.zero(buf, SIZEOF_SHMID_DS);
        writePerm(buf, ds.perm);
        mem.setU32(buf + 48, ds.segsz);
        mem.setI64(buf + 56, ds.atime);
        mem.setI64(buf + 64, ds.dtime);
        mem.setI64(buf + 72, ds.ctime);
        mem.setI32(buf + 80, ds.cpid);
        mem.setI32(buf + 84, ds.lpid);
        mem.setU64(buf + 88, ds.nattch);
      },
      (info) => {
        if (cmd === A.IPC_INFO) {
          // struct shminfo: five unsigned longs and four unused ones.
          mem.zero(buf, 72);
          info.forEach((v, i) => mem.setU64(buf + i * 8, v));
        } else {
          // struct shm_info: an int, then five unsigned longs.
          mem.zero(buf, 48);
          mem.setI32(buf, Number(info[0]));
          for (let i = 1; i < info.length; i++) mem.setU64(buf + i * 8, info[i]);
        }
      },
    );
  };

  const semop = (id: number, sops: number, nsops: number, tmo: number): number => {
    sops >>>= 0;
    tmo >>>= 0;
    if (nsops >>> 0 > SEMOPM) return -E.TOOBIG;
    if (tmo !== 0 && !validTimespec(tmo)) return -E.INVAL;
    const ops: KValue[] = [];
    for (let i = 0; i < nsops; i++) {
      const p = sops + i * SIZEOF_SEMBUF;
      ops.push({ num: mem.u16(p), op: mem.i16(p + 2), flg: mem.i16(p + 4) });
    }
    return n(K.semop, id, ops, tmo === 0 ? -1 : S.readTimespec(mem, tmo));
  };

  // --- scheduling --------------------------------------------------------------------------

  const priorityLimit = (policy: number, max: boolean): number => {
    if (policy === A.SCHED_FIFO || policy === A.SCHED_RR) return max ? 99 : 1;
    if (policy === A.SCHED_OTHER || policy === A.SCHED_BATCH || policy === A.SCHED_IDLE || policy === A.SCHED_DEADLINE) return 0;
    return -E.INVAL;
  };

  /** A cpu_set_t of `size` bytes as a 64-bit mask (CPUs beyond 64 do not exist here). */
  const readCpuMask = (p: number, size: number): bigint => {
    let mask = 0n;
    for (let i = Math.min(size, 8) - 1; i >= 0; i--) mask = (mask << 8n) | BigInt(mem.u8[p + i]);
    return mask;
  };

  // --- time ----------------------------------------------------------------------------------

  const clockSettime = (clk: number, ts: number): number => {
    ts >>>= 0;
    if (ts === 0) return -E.FAULT;
    if (!validTimespec(ts)) return -E.INVAL;
    return n(K.clock_settime, clk, S.readTimespec(mem, ts));
  };

  /** adjtimex(): reading works for everyone; the clock is never disciplined, so changes are refused. */
  const adjtimex = (buf: number): number => {
    const p = buf >>> 0;
    if (p === 0) return -E.FAULT;
    if (mem.u32(p) !== 0) return -E.PERM;
    mem.zero(p, SIZEOF_TIMEX);
    mem.setI64(p + 24, 16000000); // maxerror (us)
    mem.setI64(p + 32, 16000000); // esterror (us)
    mem.setI32(p + 40, STA_UNSYNC);
    mem.setI64(p + 48, 2); // constant
    mem.setI64(p + 56, 1); // precision (us)
    mem.setI64(p + 64, 32768000); // tolerance
    S.writeTimeval(mem, p + 72, ctx.now());
    mem.setI64(p + 88, 10000); // tick (us)
    return TIME_ERROR;
  };

  // --- files -----------------------------------------------------------------------------------

  /** EBADF unless `fd` is open; returns its stat (or a negative errno). */
  const fdStat = (fd: number): KStat | number => {
    const known = ctx.leasedStat(fd);
    if (known !== null) return unpackStat(known, {} as KStat);
    const r = call(K.fstat, fd);
    return typeof r === 'number' ? r : (r as unknown as KStat);
  };

  const fadvise = (fd: number, _offset: number, len: number, advice: number): number => {
    const st = fdStat(fd);
    if (typeof st === 'number') return st;
    if ((st.mode & A.S_IFMT) === A.S_IFIFO) return -E.SPIPE;
    if (advice < 0 || advice > 5 || len < 0) return -E.INVAL;
    return 0;
  };

  const impl: Record<string, WaliImpl> = {
    // --- files ---
    SYS_sendfile: (out, inFd, offPtr, count) => {
      const p = offPtr >>> 0;
      const r = call(K.sendfile, out, inFd, p ? mem.i64n(p) : null, count >>> 0);
      if (typeof r === 'number') return r;
      const res = r as { n: number; offset: number };
      if (p) mem.setI64(p, res.offset);
      return res.n;
    },
    SYS_readahead: (fd) => {
      const fl = n(K.fcntl, fd, A.F_GETFL, 0);
      if (fl < 0) return fl;
      if ((fl & A.O_ACCMODE) === A.O_WRONLY) return -E.BADF;
      const st = fdStat(fd);
      if (typeof st === 'number') return st;
      return (st.mode & A.S_IFMT) === A.S_IFREG ? 0 : -E.INVAL;
    },
    SYS_fadvise: fadvise,
    SYS_fadvise64: fadvise,
    SYS_syncfs: (fd) => {
      const st = fdStat(fd);
      return typeof st === 'number' ? st : 0;
    },
    SYS_sync_file_range: (fd, offset, nbytes, flags) => {
      const st = fdStat(fd);
      if (typeof st === 'number') return st;
      if (flags & ~7 || offset < 0 || nbytes < 0) return -E.INVAL;
      const fmt = st.mode & A.S_IFMT;
      return fmt === A.S_IFREG || fmt === A.S_IFDIR || fmt === A.S_IFBLK || fmt === A.S_IFLNK ? 0 : -E.SPIPE;
    },

    // --- mounts ---
    SYS_mount: (source, target, fstype, flags, data) =>
      n(K.mount, optStr(source), str(target), optStr(fstype), flags >>> 0, optStr(data)),
    SYS_umount2: (target, flags) => n(K.umount, str(target), flags),

    // --- names, the clock, the kernel log ---
    SYS_sethostname: (name, len) => n(K.sethostname, strN(name, len), len),
    SYS_setdomainname: (name, len) => n(K.setdomainname, strN(name, len), len),
    SYS_clock_settime: clockSettime,
    SYS_settimeofday: (tv, _tz) => {
      const p = tv >>> 0;
      if (p === 0) return ctx.euid() === 0 ? 0 : -E.PERM;
      const usec = mem.i64n(p + 8);
      if (mem.i64n(p) < 0 || usec < 0 || usec >= 1e6) return -E.INVAL;
      return n(K.clock_settime, A.CLOCK_REALTIME, S.readTimeval(mem, p));
    },
    SYS_adjtimex: adjtimex,
    SYS_clock_adjtime: (clk, buf) => (clk === A.CLOCK_REALTIME ? adjtimex(buf) : -E.INVAL),
    SYS_syslog: (type, buf, len) => {
      if (type === A.SYSLOG_ACTION_READ || type === A.SYSLOG_ACTION_READ_ALL || type === A.SYSLOG_ACTION_READ_CLEAR) {
        if (buf >>> 0 === 0) return -E.INVAL;
        const r = call(K.syslog, type, len);
        if (typeof r === 'number') return r;
        const data = r as Uint8Array;
        mem.u8.set(data, buf >>> 0);
        return data.byteLength;
      }
      return n(K.syslog, type, len);
    },

    // --- scheduling ---
    SYS_sched_getscheduler: (pid) => n(K.sched, 'getscheduler', pid, null, null),
    SYS_sched_setscheduler: (pid, policy, param) =>
      param >>> 0 === 0 ? -E.INVAL : n(K.sched, 'setscheduler', pid, policy, mem.i32at(param >>> 0)),
    SYS_sched_getparam: (pid, param) => {
      if (param >>> 0 === 0) return -E.INVAL;
      const r = n(K.sched, 'getparam', pid, null, null);
      if (r < 0) return r;
      mem.setI32(param >>> 0, r);
      return 0;
    },
    SYS_sched_setparam: (pid, param) =>
      param >>> 0 === 0 ? -E.INVAL : n(K.sched, 'setparam', pid, mem.i32at(param >>> 0), null),
    SYS_sched_get_priority_max: (policy) => priorityLimit(policy, true),
    SYS_sched_get_priority_min: (policy) => priorityLimit(policy, false),
    SYS_sched_rr_get_interval: (pid, ts) => {
      const r = n(K.sched, 'rr_interval', pid, null, null);
      if (r < 0) return r;
      S.writeTimespec(mem, ts >>> 0, r);
      return 0;
    },
    SYS_getpriority: (which, who) => n(K.priority, 'get', which, who, 0),
    SYS_setpriority: (which, who, prio) => n(K.priority, 'set', which, who, prio),
    SYS_sched_getaffinity: (pid, size, maskPtr) => {
      size >>>= 0;
      if (size < 8 || size % 8) return -E.INVAL;
      const r = call(K.sched, 'getaffinity', pid, null, null);
      if (typeof r === 'number') return r;
      const p = maskPtr >>> 0;
      mem.zero(p, 8);
      mem.setU64(p, r as bigint);
      return 8;
    },
    SYS_sched_setaffinity: (pid, size, maskPtr) =>
      n(K.sched, 'setaffinity', pid, readCpuMask(maskPtr >>> 0, size >>> 0), null),

    // --- refused administration ---
    SYS_reboot: (magic1, magic2, cmd) => n(K.reboot, magic1 >>> 0, magic2, cmd >>> 0),
    SYS_swapon: (path, flags) => n(K.swapon, str(path), flags),
    SYS_swapoff: (path) => n(K.swapoff, str(path)),
    SYS_acct: (path) => n(K.acct, optStr(path)),
    SYS_pivot_root: (newRoot, putOld) => n(K.pivot_root, str(newRoot), str(putOld)),
    SYS_unshare: (flags) => n(K.unshare, flags >>> 0),
    SYS_setns: (fd, nstype) => n(K.setns, fd, nstype),

    // --- System V IPC ---
    SYS_msgget: (key, flags) => n(K.msgget, key, flags),
    SYS_msgsnd: (id, msgp, size, flags) => {
      const p = msgp >>> 0;
      const len = Math.min(size >>> 0, MSGMAX + 1);
      return n(K.msgsnd, id, mem.i64n(p), mem.bytes(p + 8, len), flags);
    },
    SYS_msgrcv: (id, msgp, size, type, flags) => {
      const r = call(K.msgrcv, id, size >>> 0, type, flags);
      if (typeof r === 'number') return r;
      const m = r as { type: number; data: Uint8Array };
      const p = msgp >>> 0;
      mem.setI64(p, m.type);
      mem.u8.set(m.data, p + 8);
      return m.data.byteLength;
    },
    SYS_msgctl: msgctl,
    SYS_semget: (key, nsems, flags) => n(K.semget, key, nsems, flags),
    SYS_semop: (id, sops, nsops) => semop(id, sops, nsops, 0),
    SYS_semtimedop: semop,
    SYS_semctl: semctl,
    SYS_shmget: (key, size, flags) => n(K.shmget, key, size >>> 0, flags),
    SYS_shmat: (id, _addr, flags) => n(K.shmat, id, flags),
    SYS_shmdt: () => n(K.shmdt),
    SYS_shmctl: shmctl,

    // --- signalfd, sigtimedwait ---
    SYS_signalfd: (fd, mask, size) => impl.SYS_signalfd4(fd, mask, size, 0),
    SYS_signalfd4: (fd, mask, size, flags) => {
      if (size >>> 0 !== 8) return -E.INVAL;
      return n(K.signalfd, fd, mem.u64(mask >>> 0), flags);
    },
    SYS_rt_sigtimedwait: (set, info, ts, size) => {
      if (size >>> 0 !== 8) return -E.INVAL;
      const tp = ts >>> 0;
      if (tp !== 0 && !validTimespec(tp)) return -E.INVAL;
      const r = call(K.sigtimedwait, mem.u64(set >>> 0), tp === 0 ? -1 : S.readTimespec(mem, tp));
      if (typeof r === 'number') {
        if (r < 0) return r;
        const ip = info >>> 0;
        if (ip !== 0) {
          mem.zero(ip, SIZEOF_SIGINFO);
          mem.setI32(ip, r);
        }
        return r;
      }
      const s = r as unknown as {
        signo: number;
        errno?: number;
        code?: number;
        pid?: number;
        uid?: number;
        status?: number;
        value?: bigint;
        addr?: bigint;
      };
      const ip = info >>> 0;
      if (ip !== 0) {
        mem.zero(ip, SIZEOF_SIGINFO);
        mem.setI32(ip, s.signo);
        mem.setI32(ip + 4, s.errno ?? 0);
        mem.setI32(ip + 8, s.code ?? 0);
        if (s.addr !== undefined) {
          mem.setU32(ip + 16, Number(BigInt.asUintN(32, s.addr)));
        } else {
          mem.setI32(ip + 16, s.pid ?? 0);
          mem.setU32(ip + 20, s.uid ?? 0);
          if (s.status !== undefined) mem.setI32(ip + 24, s.status);
          else if (s.value !== undefined) mem.setU32(ip + 24, Number(BigInt.asUintN(32, s.value)));
        }
      }
      return s.signo;
    },
  };
  return impl;
}
