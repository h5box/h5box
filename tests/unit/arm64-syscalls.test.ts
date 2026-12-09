// The system call conversions of AArch64 programs (src/arm64/syscalls.ts) on a WALI layer that only records what it
// is asked: what never reaches it.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MINSIGSTKSZ, NAMES, SS_DISABLE, createArm64Syscalls, type Arm64SyscallHost } from '../../src/arm64/syscalls.ts';
import { Mem } from '../../src/runtime/mem.ts';
import { createWaliSyscalls, type WaliImpl } from '../../src/runtime/wali/syscalls.ts';
import { E } from '../../src/shared/errno.ts';
import * as A from '../../src/shared/abi.ts';
import { MAP_ANONYMOUS, MAP_FIXED, MAP_PRIVATE, MREMAP_MAYMOVE, PROT_READ, PROT_WRITE } from '../../src/shared/abi.ts';
import { K } from '../../src/shared/kcalls.ts';
import { GPU_IOC_CONNECT, GPU_IOC_RING } from '../../src/gpu/protocol.ts';
import { SNDCTL } from '../../src/shared/oss.ts';
import { WC } from '../../src/shared/webcodecs.ts';

const NR = {
  sigaltstack: 132, read: 63, readv: 65, pselect6: 72, clock_gettime: 113, munmap: 215, mremap: 216,
  execve: 221, mmap: 222, swapon: 224, swapoff: 225, mprotect: 226, set_tid_address: 96, wait4: 260,
  clock_adjtime: 266, kill: 129, tkill: 130, tgkill: 131, rt_sigaction: 134, rt_sigtimedwait: 137,
  rt_sigqueueinfo: 138, rt_tgsigqueueinfo: 240, ioctl: 29, fcntl: 25, prctl: 167, futex: 98,
  msgctl: 187, semctl: 191, shmctl: 195, sendmsg: 211, recvmsg: 212, get_mempolicy: 236, execveat: 281,
  pidfd_open: 434, close_range: 436,
};
const wcIoc = (dir: number, nr: number, size: number): number => ((dir << 30) | (size << 16) | (0x57 << 8) | nr) >>> 0;
const WC_IOC_CONFIGURE = wcIoc(1, 1, 32);
const WC_IOC_SEND = wcIoc(1, 2, 224);
const WC_IOC_RECV = wcIoc(3, 3, 224);
const WC_IOC_STATUS = wcIoc(3, 6, 288);

/** A register's value as the runtime passes it: below 2^32 as it is, otherwise the signed 64-bit number. */
const reg = (v: bigint): number => (v >> 32n === 0n ? Number(v) : Number(BigInt.asIntN(64, v)));

function setup() {
  const mem = new Mem(new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true }));
  const calls: [string, ...number[]][] = [];
  const wali = new Proxy({} as Record<string, WaliImpl>, {
    get: (_, name: string) => (...args: number[]) => {
      calls.push([name, ...args]);
      return 0;
    },
  });
  const kcalls: unknown[][] = [];
  const changed: [number, number][] = [];
  const mapped: [number, number][] = [];
  const host = {
    mem,
    scratch: 0x40000,
    sys: { call: (...args: unknown[]) => (kcalls.push(args), { sp: 0, flags: 2, size: 0 }) },
    altStack: () => ({ sp: 0, flags: 2, size: 0 }),
    execUnwind: () => 0,
    log: () => {},
    codeChanged: (addr: number, len: number) => changed.push([addr, len]),
    codeMapped: (addr: number, len: number) => mapped.push([addr, len]),
  } as unknown as Arm64SyscallHost;
  const sys = createArm64Syscalls(host, wali);
  return { mem, calls, kcalls, changed, mapped, call: (nr: number, ...args: bigint[]) => sys(nr, [...args, 0n, 0n, 0n, 0n, 0n, 0n].slice(0, 6).map(reg)) };
}

describe('AArch64 system calls: addresses the guest cannot have', () => {
  it('an address below 64 KiB, NULL or past 2^32 is EFAULT: nothing is written over the core\'s constants and the code\'s changes', () => {
    const { calls, call } = setup();
    assert.equal(call(NR.read, 0n, 0x1000n, 16n), -E.FAULT);
    assert.equal(call(NR.read, 0n, 0xffffn, 1n), -E.FAULT);
    assert.equal(call(NR.read, 0n, 0n, 4n), -E.FAULT);
    // The WALI layer takes the low 32 bits: these would be 0x8004, where the lock of the code's changes is.
    assert.equal(call(NR.read, 0n, 0x100008004n, 4n), -E.FAULT);
    assert.equal(call(NR.read, 0n, 0xffffffff00008004n, 4n), -E.FAULT);
    assert.equal(call(NR.clock_gettime, 1n, 0x8000n), -E.FAULT);
    assert.equal(call(NR.clock_gettime, 1n, 0n), -E.FAULT);
    assert.equal(call(NR.set_tid_address, 0x8004n), -E.FAULT);
    assert.deepEqual(calls, []);
    // NULL where the call takes it (no status, no old action, a buffer of no bytes), and 64 KiB, which is the guest's.
    assert.equal(call(NR.read, 0n, 0x10000n, 16n), 0);
    assert.equal(call(NR.read, 0n, 0n, 0n), 0);
    assert.equal(call(NR.wait4, 0xffffffffffffffffn, 0n, 0n, 0n), 0);
    assert.equal(call(NR.rt_sigaction, 2n, 0x10000n, 0n, 8n), 0);
    assert.equal(call(NR.set_tid_address, 0n), 0);
    assert.deepEqual(
      calls.map((c) => c[0]),
      ['SYS_read', 'SYS_read', 'SYS_wait4', 'SYS_set_tid_address'],
    );
  });

  it('ioctl, fcntl, prctl and futex: an address where the command takes one, a number where it takes a number', () => {
    const { calls, call } = setup();
    assert.equal(call(NR.ioctl, 0n, BigInt(A.TCGETS), 0x8000n), -E.FAULT);
    assert.equal(call(NR.ioctl, 0n, BigInt(A.TIOCGPTN), 0x8000n), -E.FAULT);
    assert.equal(call(NR.ioctl, 3n, BigInt(A.SIOCGIFINDEX), 0n), -E.FAULT);
    assert.equal(call(NR.fcntl, 3n, BigInt(A.F_GETLK), 0x8000n), -E.FAULT);
    assert.equal(call(NR.prctl, BigInt(A.PR_GET_NAME), 0x8000n), -E.FAULT);
    assert.equal(call(NR.futex, 0x20000n, BigInt(A.FUTEX_WAIT), 0n, 0x8000n), -E.FAULT);
    assert.equal(call(NR.futex, 0x8000n, BigInt(A.FUTEX_WAKE), 1n), -E.FAULT);
    assert.deepEqual(calls, []);
    assert.equal(call(NR.ioctl, 0n, BigInt(A.TCFLSH), 1n), 0);
    assert.equal(call(NR.ioctl, 3n, BigInt(A.FICLONE), 4n), 0);
    assert.equal(call(NR.fcntl, 3n, BigInt(A.F_DUPFD), 10n), 0);
    assert.equal(call(NR.prctl, 1n, 9n), 0);
    assert.equal(call(NR.futex, 0x20000n, BigInt(A.FUTEX_WAKE), 1n, 0x8000n), 0);
    assert.equal(call(NR.futex, 0x20000n, BigInt(A.FUTEX_WAIT), 0n, 0n), 0);
    assert.equal(calls.length, 6);
  });

  it('so is a buffer of an iovec there, not one of no bytes', () => {
    const { mem, calls, call } = setup();
    const iov = 0x20000;
    mem.setU64(iov, 0x30000n);
    mem.setU64(iov + 8, 4n);
    mem.setU64(iov + 16, 0x9000n);
    mem.setU64(iov + 24, 4n);
    assert.equal(call(NR.readv, 0n, BigInt(iov), 2n), -E.FAULT);
    mem.setU64(iov + 24, 0n);
    assert.equal(call(NR.readv, 0n, BigInt(iov), 2n), 0);
    assert.equal(calls.length, 1);
    // sendmsg / recvmsg reject a 64-bit msg_iovlen >= 2^32 instead of truncating its low 32 bits.
    const msg = 0x20100;
    mem.zero(msg, 56);
    mem.setU64(msg + 16, BigInt(iov));
    mem.setU64(msg + 24, 0x100000001n);
    assert.equal(call(NR.sendmsg, 3n, BigInt(msg), 0n), -E.INVAL);
    assert.equal(call(NR.recvmsg, 3n, BigInt(msg), 0n), -E.INVAL);
    assert.equal(calls.length, 1);
  });

  it('an alternate signal stack smaller than a signal\'s frame, or not below 4 GiB, is ENOMEM (MINSIGSTKSZ as Linux has it); one disabled has no size', () => {
    const { mem, kcalls, call } = setup();
    const ss = 0x20000;
    const set = (flags: number, size: number | bigint, sp = 0x30000n): number => {
      mem.setU64(ss, sp);
      mem.setI32(ss + 8, flags);
      mem.setU64(ss + 16, BigInt(size));
      return call(NR.sigaltstack, BigInt(ss), 0n) as number;
    };
    assert.equal(set(0, 4096), -E.NOMEM);
    assert.equal(set(0, MINSIGSTKSZ - 1), -E.NOMEM);
    // Past 4 GiB, where the address space ends: not 4096 bytes because the high half of the size was dropped.
    assert.equal(set(0, (1n << 32n) + 4096n), -E.NOMEM);
    assert.equal(set(0, MINSIGSTKSZ, 1n << 32n), -E.NOMEM);
    assert.equal(set(0, 0x10000, 0xffff8000n), -E.NOMEM);
    assert.equal(kcalls.length, 0);
    assert.equal(set(0, MINSIGSTKSZ), 0);
    assert.equal(set(SS_DISABLE, 0), 0);
    assert.equal(kcalls.length, 2);
  });

  it('lengths of 2^63 or more (negative as signed) and addresses past 2^32 map, unmap, move and protect nothing', () => {
    const { calls, call } = setup();
    const anon = BigInt(MAP_PRIVATE | MAP_ANONYMOUS);
    const rw = BigInt(PROT_READ | PROT_WRITE);
    const p = 0x100000n;
    const high = (1n << 32n) + p;
    assert.equal(call(NR.mmap, 0n, 0xffffffff00001000n, rw, anon, -1n & 0xffffffffffffffffn, 0n), -E.NOMEM);
    assert.equal(call(NR.mremap, p, 4096n, 0xffffffff00002000n, BigInt(MREMAP_MAYMOVE)), -E.NOMEM);
    assert.equal(call(NR.munmap, p, 0xffffffff00001000n), -E.INVAL);
    assert.equal(call(NR.munmap, p, 0xffffffffffffffffn), -E.INVAL);
    assert.equal(call(NR.mmap, high, 4096n, rw, anon | BigInt(MAP_FIXED), 0xffffffffffffffffn, 0n), -E.NOMEM);
    assert.equal(call(NR.munmap, high, 4096n), -E.INVAL);
    assert.equal(call(NR.mprotect, p, (1n << 32n) + 4096n, rw), -E.NOMEM);
    assert.equal(call(NR.mprotect, high, 4096n, rw), -E.NOMEM);
    assert.equal(call(NR.mremap, high, 4096n, 4096n, 0n), -E.FAULT);
    assert.deepEqual(calls, []);
    // A hint past 2^32 is no hint.
    call(NR.mmap, high, 4096n, rw, anon, 0xffffffffffffffffn, 0n);
    assert.deepEqual((calls as [string, ...number[]][])[0].slice(0, 3), ['SYS_mmap', 0, 4096]);
  });

  it('munmap, mmap(MAP_FIXED), mremap and codeMapped expand notifications to full pages', () => {
    const mem = new Mem(new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true }));
    const changed: [number, number][] = [];
    const mapped: [number, number][] = [];
    const wali = {
      SYS_munmap: () => 0,
      SYS_mmap: (addr: number) => addr || 0x200000,
      SYS_mremap: () => 0x300000,
    } as unknown as Record<string, WaliImpl>;
    const host = {
      mem,
      scratch: 0x40000,
      sys: { call: () => 0 },
      altStack: () => ({ sp: 0, flags: 2, size: 0 }),
      log: () => {},
      codeChanged: (addr: number, len: number) => changed.push([addr, len]),
      codeMapped: (addr: number, len: number) => mapped.push([addr, len]),
    } as unknown as Arm64SyscallHost;
    const sys = createArm64Syscalls(host, wali);
    const call = (nr: number, ...args: bigint[]) => sys(nr, [...args, 0n, 0n, 0n, 0n, 0n, 0n].slice(0, 6).map(reg));

    call(NR.munmap, 0x100000n, 1n);
    call(NR.munmap, 0x100100n, 4097n);
    call(NR.mmap, 0x120000n, 1n, BigInt(A.PROT_READ | A.PROT_EXEC), BigInt(MAP_PRIVATE | MAP_FIXED), 3n, 0n);
    call(NR.mremap, 0x140000n, 100n, 5000n, BigInt(MREMAP_MAYMOVE));
    assert.deepEqual(changed, [
      [0x100000, 4096],
      [0x100000, 8192],
      [0x120000, 4096],
      [0x140000, 4096],
      [0x300000, 8192],
    ]);
    assert.deepEqual(mapped, [[0x120000, 4096]]);
  });

  it('clock_adjtime, swapon, swapoff and SysV *ctl commands reject addresses below 64 KiB or past 2^32', () => {
    const { calls, call } = setup();
    const bads = [0n, 0x8000n, 0x100008000n, 0xffffffff00008000n];
    for (const bad of bads) {
      assert.equal(call(NR.clock_adjtime, 0n, bad), -E.FAULT);
      assert.equal(call(NR.swapon, bad, 0n), -E.FAULT);
      assert.equal(call(NR.swapoff, bad), -E.FAULT);
      for (const cmd of [A.IPC_STAT, A.MSG_STAT, A.MSG_STAT_ANY, A.IPC_INFO, A.MSG_INFO, A.IPC_SET]) {
        assert.equal(call(NR.msgctl, 0n, BigInt(cmd), bad), -E.FAULT);
        assert.equal(call(NR.msgctl, 0n, BigInt(cmd | A.IPC_64), bad), -E.FAULT);
      }
      for (const cmd of [A.GETALL, A.SETALL, A.IPC_STAT, A.SEM_STAT, A.SEM_STAT_ANY, A.IPC_INFO, A.SEM_INFO, A.IPC_SET]) {
        assert.equal(call(NR.semctl, 0n, 0n, BigInt(cmd), bad), -E.FAULT);
        assert.equal(call(NR.semctl, 0n, 0n, BigInt(cmd | A.IPC_64), bad), -E.FAULT);
      }
      for (const cmd of [A.IPC_STAT, A.SHM_STAT, A.SHM_STAT_ANY, A.IPC_INFO, A.SHM_INFO, A.IPC_SET]) {
        assert.equal(call(NR.shmctl, 0n, BigInt(cmd), bad), -E.FAULT);
        assert.equal(call(NR.shmctl, 0n, BigInt(cmd | A.IPC_64), bad), -E.FAULT);
      }
    }
    assert.deepEqual(calls, []);
    // Commands that take a value or no buffer still pass through, as do valid addresses >= 64 KiB.
    assert.equal(call(NR.semctl, 0n, 0n, BigInt(A.SETVAL), 42n), 0);
    assert.equal(call(NR.semctl, 0n, 0n, BigInt(A.GETVAL), 0n), 0);
    assert.equal(call(NR.semctl, 0n, 0n, BigInt(A.IPC_RMID), 0n), 0);
    assert.equal(call(NR.msgctl, 0n, BigInt(A.IPC_RMID), 0n), 0);
    assert.equal(call(NR.shmctl, 0n, BigInt(A.IPC_RMID), 0n), 0);
    assert.equal(call(NR.clock_adjtime, 0n, 0x20000n), 0);
    assert.equal(call(NR.semctl, 0n, 0n, BigInt(A.GETALL | A.IPC_64), 0x20000n), 0);
    assert.equal(calls.length, 7);
  });

  it('execve, pselect6 and /dev/webcodecs ioctls validate nested 64-bit guest pointers', () => {
    const { mem, calls, kcalls, call } = setup();
    const path = 0x20000;
    mem.writeCstr(path, '/bin/true', 16);
    const vec = 0x20100;
    // execve: argv/envp entry below LOW or >= 2^32 is EFAULT.
    for (const bad of [0x8000n, 0x100020000n]) {
      mem.setU64(vec, bad);
      mem.setU64(vec + 8, 0n);
      assert.equal(call(NR.execve, BigInt(path), BigInt(vec), 0n), -E.FAULT);
      assert.equal(call(NR.execve, BigInt(path), 0n, BigInt(vec)), -E.FAULT);
    }
    assert.equal(kcalls.length, 0);

    // pselect6: 6th arg points to { const sigset_t *ss; size_t ss_len }.
    const sigArg = 0x20200;
    for (const bad of [0x8000n, 0x100020000n]) {
      mem.setU64(sigArg, bad);
      mem.setU64(sigArg + 8, 8n);
      assert.equal(call(NR.pselect6, 0n, 0n, 0n, 0n, 0n, BigInt(sigArg)), -E.FAULT);
    }
    assert.equal(calls.length, 0);
    // NULL *ss passes 0; valid *ss copies the 32-bit pointer into scratch.
    mem.setU64(sigArg, 0n);
    assert.equal(call(NR.pselect6, 0n, 0n, 0n, 0n, 0n, BigInt(sigArg)), 0);
    assert.equal(calls[0][6], 0);
    mem.setU64(sigArg, 0x20300n);
    assert.equal(call(NR.pselect6, 0n, 0n, 0n, 0n, 0n, BigInt(sigArg)), 0);
    assert.equal(calls[1][6], 0x40000);
    assert.equal(mem.u32(0x40000), 0x20300);
    calls.length = 0;

    // /dev/webcodecs: IOC_CONFIGURE (text at +8/+24, desc at +16/+28).
    const p = 0x21000;
    mem.zero(p, 320);
    for (const bad of [0x8000n, 0x100020000n]) {
      mem.zero(p, 32);
      mem.setU64(p + 8, bad);
      mem.setU32(p + 24, 4);
      assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_CONFIGURE), BigInt(p)), -E.FAULT);
      mem.setU64(p + 8, 0x22000n);
      mem.setU64(p + 16, bad);
      mem.setU32(p + 28, 4);
      assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_CONFIGURE), BigInt(p)), -E.FAULT);
    }
    mem.zero(p, 32);
    mem.setU64(p + 8, 0n);
    mem.setU32(p + 24, 4);
    assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_CONFIGURE), BigInt(p)), -E.FAULT);
    mem.setU64(p + 8, 0x22000n);
    mem.setU64(p + 16, 0n);
    mem.setU32(p + 28, 0);
    assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_CONFIGURE), BigInt(p)), 0);

    // IOC_SEND / IOC_RECV: nplanes at +88, planes[i].data at +96 + i*16.
    for (const req of [WC_IOC_SEND, WC_IOC_RECV]) {
      for (const bad of [0n, 0x8000n, 0x100020000n]) {
        mem.zero(p, 224);
        mem.setU32(p + 88, 1);
        mem.setU64(p + 96, bad);
        mem.setU32(p + 108, 16);
        assert.equal(call(NR.ioctl, 3n, BigInt(req), BigInt(p)), -E.FAULT);
      }
      mem.zero(p, 224);
      mem.setU32(p + 88, 0);
      assert.equal(call(NR.ioctl, 3n, BigInt(req), BigInt(p)), 0);
      mem.setU32(p + 88, 1);
      mem.setU64(p + 96, 0x22000n);
      mem.setU32(p + 108, 16);
      assert.equal(call(NR.ioctl, 3n, BigInt(req), BigInt(p)), 0);
    }

    // IOC_STATUS: description at +16, description_size at +24.
    for (const bad of [0x8000n, 0x100020000n]) {
      mem.zero(p, 288);
      mem.setU64(p + 16, bad);
      mem.setU32(p + 24, 16);
      assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_STATUS), BigInt(p)), -E.FAULT);
    }
    mem.zero(p, 288);
    mem.setU32(p + 24, 16);
    assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_STATUS), BigInt(p)), -E.FAULT);
    mem.setU32(p + 24, 0);
    assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_STATUS), BigInt(p)), 0);
    mem.setU64(p + 16, 0x22000n);
    mem.setU32(p + 24, 16);
    assert.equal(call(NR.ioctl, 3n, BigInt(WC_IOC_STATUS), BigInt(p)), 0);
    assert.equal(calls.length, 7);
  });

  it('/dev/gpu ioctls (GPU_IOC_CONNECT, GPU_IOC_RING) reject low (< 64 KiB), high (>= 2^32), and out-of-bounds ring addresses', () => {
    const { calls, call } = setup();
    // GPU_IOC_CONNECT takes an API id (0 = GLES, 1 = WebGPU); high 32 bits non-zero must not truncate to 0/1.
    assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_CONNECT), 0x100000000n), -E.INVAL);
    assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_CONNECT), 0x100000001n), -E.INVAL);
    assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_CONNECT), 0xffffffff00000000n), -E.INVAL);
    // GPU_IOC_RING takes a ring base address: NULL, < 64 KiB (core area), >= 2^32, and out-of-bounds (mem is 512 KiB = 0x80000) are EFAULT.
    for (const bad of [0n, 0x1000n, 0x8000n, 0xffc0n, 0x100008000n, 0x100020000n, 0xffffffff00008000n, 0x7ffc1n, 0x80000n, 0x100000n]) {
      assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_RING), bad), -E.FAULT, `GPU_IOC_RING 0x${bad.toString(16)}`);
    }
    assert.deepEqual(calls, []);
    // Valid API ids and valid in-bounds >= 64 KiB ring base pass through.
    assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_CONNECT), 0n), 0);
    assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_CONNECT), 1n), 0);
    assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_RING), 0x10000n), 0);
    assert.equal(call(NR.ioctl, 3n, BigInt(GPU_IOC_RING), 0x7ffc0n), 0);
    assert.equal(calls.length, 4);
  });

  it('guard: no implemented call in NAMES writes below 64 KiB with < 0x10000 or >= 2^32 pointers', () => {
    const mem = new Mem(new WebAssembly.Memory({ initial: 8, maximum: 8, shared: true }));
    const low = 0x10000;
    mem.u8.fill(0xa5, 0, low);
    const snapshot = mem.u8.slice(0, low);

    const payload = new Uint8Array(16).fill(0x42);
    const perm = { key: 1, uid: 0, gid: 0, cuid: 0, cgid: 0, mode: 0o600, seq: 1 };
    const rusage = { utime: 1, stime: 1, maxrss: 1 };
    const addr = { family: A.AF_INET, port: 80, addr: '127.0.0.1' };
    const kcall = (nr: number, ...args: unknown[]): unknown => {
      switch (nr) {
        case K.read: case K.pread: case K.syslog: return payload.subarray(0, Math.max(0, args[1] as number));
        case K.fstat_fixed: case K.fstatat_fixed: return [1, 1, A.S_IFREG | 0o644, 1, 0, 0, 0, 16, 4096, 1, 0, 0, 0, 0, 0, 0];
        case K.getdents: return (args[1] as number) === 0 ? [] : [{ ino: 1, type: 8, name: 'a' }];
        case K.readlinkat: case K.getcwd: return '/tmp/x';
        case K.statfs: case K.fstatfs: return { type: 1, bsize: 4096, blocks: 10, bfree: 5, bavail: 5, files: 10, ffree: 5, fsid: 1, namelen: 255, flags: 0 };
        case K.pipe2: case K.socketpair: return [3, 4];
        case K.epoll_wait: return (args[1] as number) <= 0 ? [] : [{ events: 1, data: 1n }];
        case K.poll: return [A.POLLIN];
        case K.wait4: return { pid: 2, status: 0, rusage };
        case K.waitid: return { pid: 2, uid: 0, code: 1, status: 0, rusage };
        case K.getrusage: return rusage;
        case K.getgroups: return [0, 1];
        case K.prctl: return 'testname';
        case K.uname: return { sysname: 'Linux', nodename: 'h', release: '6', version: '1', machine: 'x86_64', domainname: '' };
        case K.sysinfo: return { uptime: 1, totalram: 1, freeram: 1, procs: 1 };
        case K.prlimit: return { cur: 1n, max: 1n };
        case K.sigaction: return { handler: 0, flags: 0, restorer: 0, mask: 0n };
        case K.sigprocmask: case K.sigpending: case K.sched: return nr === K.sched && args[0] === 'getaffinity' ? 1n : 0;
        case K.sigaltstack: return { sp: 0, flags: SS_DISABLE, size: 0 };
        case K.getitimer: case K.setitimer: case K.timerfd_gettime: case K.timerfd_settime: return { interval: 1, value: 1 };
        case K.accept: return { fd: 5, addr };
        case K.recvfrom: return { data: payload.subarray(0, Math.max(0, args[1] as number)), addr };
        case K.getsockname: case K.getpeername: return addr;
        case K.getsockopt: return 1;
        case K.sendfile: return { n: 8, offset: 8 };
        case K.splice: case K.copy_file_range: return { n: 8, offIn: 8, offOut: 8 };
        case K.msgctl: {
          const c = args[1] as number;
          if (c === A.IPC_INFO || c === A.MSG_INFO) return { ret: 0, info: [1, 2, 3, 4, 5, 6, 7, 8] };
          if (c === A.IPC_STAT || c === A.MSG_STAT || c === A.MSG_STAT_ANY)
            return { ret: 0, ds: { perm, stime: 1, rtime: 1, ctime: 1, cbytes: 1, qnum: 1, qbytes: 1, lspid: 1, lrpid: 1 } };
          return c === A.IPC_SET || c === A.IPC_RMID ? 0 : -E.INVAL;
        }
        case K.semctl: {
          const c = args[2] as number;
          if (c === A.GETALL) return [1, 2, 3, 4];
          if (c === A.IPC_INFO || c === A.SEM_INFO) return { ret: 0, info: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] };
          if (c === A.IPC_STAT || c === A.SEM_STAT || c === A.SEM_STAT_ANY)
            return { ret: 0, ds: { perm, otime: 1, ctime: 1, nsems: 4 } };
          return c === A.IPC_SET || c === A.IPC_RMID || c === A.SETVAL || c === A.SETALL ? 0 : -E.INVAL;
        }
        case K.shmctl: {
          const c = args[1] as number;
          if (c === A.IPC_INFO || c === A.SHM_INFO) return { ret: 0, info: [1n, 2n, 3n, 4n, 5n] };
          if (c === A.IPC_STAT || c === A.SHM_STAT || c === A.SHM_STAT_ANY)
            return { ret: 0, ds: { perm, segsz: 4096, atime: 1, dtime: 1, ctime: 1, cpid: 1, lpid: 1, nattch: 1 } };
          return c === A.IPC_SET || c === A.IPC_RMID ? 0 : -E.INVAL;
        }
        case K.msgrcv: return { type: 1, data: payload };
        case K.fcntl: return { type: A.F_WRLCK, whence: A.SEEK_SET, start: 0, len: 1, pid: 1 };
        case K.ioctl: {
          const req = args[1] as number;
          if (req === A.TCGETS || req === A.TCGETS2) return { iflag: 0, oflag: 0, cflag: 0, lflag: 0, cc: new Uint8Array(19) };
          if (req === A.TIOCGWINSZ) return { rows: 24, cols: 80, xpixel: 0, ypixel: 0 };
          if (req === A.TIOCGICOUNT) return [1, 2, 3, 4];
          if (req === A.SIOCGIFNAME) return 'lo';
          if (req === SNDCTL.DSP_GETOSPACE || req === SNDCTL.DSP_GETISPACE) return { fragments: 1, fragstotal: 2, fragsize: 4096, bytes: 4096 };
          if (req === SNDCTL.DSP_GETOPTR || req === SNDCTL.DSP_GETIPTR) return { bytes: 1, blocks: 1, ptr: 1 };
          if (req === WC.STATUS) return { kind: 'video-encoder', state: 'configured', inQueue: 0, outQueue: 0, description: payload, codec: 'vp8', error: '' };
          if (req === WC.RECV) return { type: 'packet', timestamp: 1, duration: 1, size: 8, copied: true };
          return 1;
        }
        case K.getids: return { ppid: 1, uid: 0, euid: 0, suid: 0, gid: 0, egid: 0, sgid: 0, pgid: 1 };
        case K.sigtimedwait: return 2;
        default: return 0;
      }
    };
    const host = {
      mem,
      scratch: 0x40000,
      pid: 2,
      tid: 2,
      argv: ['a'],
      envFile: '/proc/self/environ',
      bootTime: 0,
      cpuCount: 1,
      sys: {
        call: kcall,
        realtime: () => 0,
        signalPending: () => false,
        sleep: () => {},
        enterWait: () => {},
        leaveWait: () => {},
      },
      exit: () => { throw new Error('exit'); },
      exitThread: () => { throw new Error('exitThread'); },
      execUnwind: () => { throw new Error('execUnwind'); },
      fork: () => 0,
      setjmp: () => 0,
      longjmp: () => { throw new Error('longjmp'); },
      hasFunction: () => false,
      clone: () => 0,
      brk: () => 0x20000,
      sigreturn: () => {},
      altStack: () => ({ sp: 0, flags: SS_DISABLE, size: 0 }),
      log: () => {},
      codeChanged: () => {},
      codeMapped: () => {},
    } as unknown as Arm64SyscallHost;
    const wali = createWaliSyscalls(host);
    const sys = createArm64Syscalls(host, wali);
    const invoke = (nr: number, args: bigint[]): void => {
      try {
        sys(nr, [...args, 0n, 0n, 0n, 0n, 0n, 0n].slice(0, 6).map(reg));
      } catch {
        // Out-of-bounds reads on synthetic args (e.g. huge count) are harmless; what matters is < 64 KiB stays intact.
      }
    };
    const checkIntact = (label: string): void => {
      for (let i = 0; i < low; i++) {
        if (mem.u8[i] !== snapshot[i]) {
          assert.fail(`${label} wrote below 64 KiB at 0x${i.toString(16)}: got 0x${mem.u8[i].toString(16)}, expected 0xa5`);
        }
      }
    };

    const skip = new Set(['exit', 'exit_group', 'rt_sigreturn', 'clone', 'execve', 'execveat', 'mmap', 'munmap', 'mremap', 'brk', 'nanosleep', 'clock_nanosleep']);
    for (const [nrStr, name] of Object.entries(NAMES)) {
      if (skip.has(name) || !wali[`SYS_${name}`]) continue;
      const nr = Number(nrStr);
      for (const bad of [0x8000n, 0x100008000n, 0xffffffff00008000n]) {
        // Put the bad pointer in every slot, and also with realistic non-zero sizes/commands.
        invoke(nr, [bad, bad, bad, bad, bad, bad]);
        checkIntact(`${name} all-bad (${bad.toString(16)})`);
        for (let slot = 0; slot < 6; slot++) {
          const args = [16n, 16n, 16n, 16n, 16n, 16n];
          args[slot] = bad;
          invoke(nr, args);
          checkIntact(`${name} slot ${slot} (${bad.toString(16)})`);
        }
        // Variant with zeroed non-pointer slots (e.g. clock_adjtime(CLOCK_REALTIME=0, bad), syslog(SYSLOG_ACTION_READ=2, bad, 16)).
        for (let slot = 0; slot < 6; slot++) {
          const args = [0n, 0n, 0n, 0n, 0n, 0n];
          args[slot] = bad;
          invoke(nr, args);
          checkIntact(`${name} zero-base slot ${slot} (${bad.toString(16)})`);
        }
      }
    }

    // Command-dispatched syscalls: sweep every pointer-taking command with < 64 KiB and >= 2^32 addresses.
    const cmdCases: [number, (bad: bigint) => bigint[]][] = [
      ...[A.IPC_STAT, A.MSG_STAT, A.MSG_STAT_ANY, A.IPC_INFO, A.MSG_INFO, A.IPC_SET].flatMap((c) => [
        [NR.msgctl, (b: bigint) => [0n, BigInt(c), b]] as [number, (bad: bigint) => bigint[]],
        [NR.msgctl, (b: bigint) => [0n, BigInt(c | A.IPC_64), b]] as [number, (bad: bigint) => bigint[]],
      ]),
      ...[A.GETALL, A.SETALL, A.IPC_STAT, A.SEM_STAT, A.SEM_STAT_ANY, A.IPC_INFO, A.SEM_INFO, A.IPC_SET].flatMap((c) => [
        [NR.semctl, (b: bigint) => [0n, 0n, BigInt(c), b]] as [number, (bad: bigint) => bigint[]],
        [NR.semctl, (b: bigint) => [0n, 0n, BigInt(c | A.IPC_64), b]] as [number, (bad: bigint) => bigint[]],
      ]),
      ...[A.IPC_STAT, A.SHM_STAT, A.SHM_STAT_ANY, A.IPC_INFO, A.SHM_INFO, A.IPC_SET].flatMap((c) => [
        [NR.shmctl, (b: bigint) => [0n, BigInt(c), b]] as [number, (bad: bigint) => bigint[]],
        [NR.shmctl, (b: bigint) => [0n, BigInt(c | A.IPC_64), b]] as [number, (bad: bigint) => bigint[]],
      ]),
      ...[A.TCGETS, A.TCGETS2, A.TIOCGWINSZ, A.TIOCGPGRP, A.TIOCGPTN, A.TIOCGICOUNT, A.SIOCGIFNAME, A.SIOCGIFINDEX,
        SNDCTL.DSP_SPEED, SNDCTL.DSP_GETOSPACE, SNDCTL.DSP_GETOPTR, WC_IOC_STATUS, WC_IOC_RECV, GPU_IOC_RING].map(
        (req) => [NR.ioctl, (b: bigint) => [0n, BigInt(req), b]] as [number, (bad: bigint) => bigint[]],
      ),
      [NR.fcntl, (b) => [0n, BigInt(A.F_GETLK), b]],
      [NR.prctl, (b) => [BigInt(A.PR_GET_NAME), b]],
      [NR.futex, (b) => [b, BigInt(A.FUTEX_WAKE), 1n]],
    ];
    for (const [nr, mk] of cmdCases) {
      for (const bad of [0x8000n, 0x100008000n]) {
        invoke(nr, mk(bad));
        checkIntact(`cmd ${NAMES[nr]} (${bad.toString(16)})`);
      }
    }
    // Also syslog READ action with buf < 64 KiB and len = 16, and /dev/webcodecs nested S_DESC < 64 KiB.
    invoke(116, [BigInt(A.SYSLOG_ACTION_READ), 0x8000n, 16n]);
    checkIntact('syslog READ');
    const wcBuf = 0x20000;
    for (const bad of [0x8000n, 0x100008000n]) {
      mem.zero(wcBuf, 288);
      mem.setU64(wcBuf + 16, bad);
      mem.setU32(wcBuf + 24, 16);
      invoke(NR.ioctl, [0n, BigInt(WC_IOC_STATUS), BigInt(wcBuf)]);
      checkIntact(`webcodecs WC_IOC_STATUS nested (${bad.toString(16)})`);
    }
    // Also get_mempolicy and rt_sigqueueinfo (implemented in converted, not wali) must never write below 64 KiB.
    for (const bad of [0x8000n, 0x100008000n, 0xffffffff00008000n]) {
      invoke(NR.get_mempolicy, [bad, 0x20000n, 64n, 0n, 0n]);
      invoke(NR.get_mempolicy, [0x20000n, bad, 64n, 0n, 0n]);
      invoke(NR.get_mempolicy, [0x20000n, bad, 64n, 0n, 4n]);
      invoke(NR.get_mempolicy, [0x20000n, 0n, 0n, bad, 2n]);
      invoke(NR.rt_sigqueueinfo, [2n, 10n, bad]);
      invoke(NR.rt_tgsigqueueinfo, [2n, 3n, 10n, bad]);
      invoke(NR.rt_sigtimedwait, [bad, 0x20000n, 0n, 8n]);
      invoke(NR.rt_sigtimedwait, [0x20000n, bad, 0n, 8n]);
      invoke(NR.rt_sigtimedwait, [0x20000n, 0n, bad, 8n]);
      checkIntact(`get_mempolicy/rt_sig* (${bad.toString(16)})`);
    }
  });

  it('close_range, get_mempolicy, rt_sigqueueinfo, execveat and pidfd_open dispatch and validate pointers', () => {
    const { mem, calls, kcalls, call } = setup();
    assert.equal(NAMES[436], 'close_range');
    assert.equal(NAMES[236], 'get_mempolicy');
    assert.equal(NAMES[138], 'rt_sigqueueinfo');
    assert.equal(NAMES[281], 'execveat');
    assert.equal(NAMES[434], 'pidfd_open');

    // close_range: forwards (first, last, flags) as 32-bit unsigned to K.close.
    kcalls.length = 0;
    call(NR.close_range, 3n, 0xffffffffn, 4n);
    assert.deepEqual(kcalls[0], [K.close, 3, 0xffffffff, 4]);

    // get_mempolicy: single-node MPOL_DEFAULT, MPOL_F_MEMS_ALLOWED, MPOL_F_NODE|MPOL_F_ADDR, errors, pointer guards.
    const modePtr = 0x20000;
    const maskPtr = 0x20010;
    mem.setI32(modePtr, 99);
    mem.setU64(maskPtr, 0xdeadbeefn);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 64n, 0n, 0n), 0);
    assert.equal(mem.i32at(modePtr), 0);
    assert.equal(mem.u64(maskPtr), 0n);

    mem.setI32(modePtr, 77);
    mem.setU64(maskPtr, 0n);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 64n, 0n, 4n /* MPOL_F_MEMS_ALLOWED */), 0);
    assert.equal(mem.i32at(modePtr), 77); // MPOL_F_MEMS_ALLOWED leaves mode untouched
    assert.equal(mem.u64(maskPtr), 1n);

    mem.setI32(modePtr, 55);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), 0n, 0n, 0x20100n, 3n /* MPOL_F_NODE|MPOL_F_ADDR */), 0);
    assert.equal(mem.i32at(modePtr), 0);

    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 64n, 0n, 1n /* MPOL_F_NODE alone */), -E.INVAL);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 64n, 0n, 8n), -E.INVAL);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 64n, 0n, 6n), -E.INVAL);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 64n, 0x20100n, 0n), -E.INVAL);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 1n, 0n, 0n), -E.INVAL);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 0x10000n, 0n, 0n), -E.INVAL);
    assert.equal(call(NR.get_mempolicy, 0x8000n, BigInt(maskPtr), 64n, 0n, 0n), -E.FAULT);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), 0x8000n, 64n, 0n, 0n), -E.FAULT);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), 0n, 0n, 0n, 2n /* MPOL_F_ADDR with NULL */), -E.FAULT);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), 0n, 0n, 0x8000n, 2n), -E.FAULT);

    // execveat: validates pathname, argv, envp and nested pointers; forwards dirfd (signed 32-bit) and flags to K.execve.
    const pathPtr = 0x20300;
    const argStr = 0x20320;
    const vec = 0x20340;
    mem.writeCstr(pathPtr, 'target', 16);
    mem.writeCstr(argStr, 'target', 16);
    mem.setU64(vec, BigInt(argStr));
    mem.setU64(vec + 8, 0n);
    kcalls.length = 0;
    call(NR.execveat, 0xffffff9cn /* zero-extended AT_FDCWD */, BigInt(pathPtr), BigInt(vec), 0n, BigInt(A.AT_SYMLINK_NOFOLLOW));
    assert.deepEqual(kcalls[0], [K.execve, 'target', ['target'], [], A.AT_FDCWD, A.AT_SYMLINK_NOFOLLOW]);
    assert.equal(call(NR.execveat, 3n, 0n, 0n, 0n, BigInt(A.AT_EMPTY_PATH)), -E.FAULT);
    assert.equal(call(NR.execveat, 3n, 0x8000n, 0n, 0n, 0n), -E.FAULT);
    mem.setU64(vec, 0x8000n);
    assert.equal(call(NR.execveat, 3n, BigInt(pathPtr), BigInt(vec), 0n, 0n), -E.FAULT);
    assert.equal(call(NR.execveat, 3n, BigInt(pathPtr), 0n, BigInt(vec), 0n), -E.FAULT);

    // pidfd_open: sign-extends 32-bit pid and forwards to wali.SYS_pidfd_open.
    calls.length = 0;
    assert.equal(call(NR.pidfd_open, 123n, BigInt(A.O_NONBLOCK)), 0);
    assert.deepEqual(calls[0].slice(0, 3), ['SYS_pidfd_open', 123, A.O_NONBLOCK]);
    assert.equal(call(NR.pidfd_open, 0xffffffffn, 0n), 0);
    assert.deepEqual(calls[1].slice(0, 3), ['SYS_pidfd_open', -1, 0]);
  });

  it('get_mempolicy rejects nodemask != NULL with maxnode == 0 and avoids partial writes before EFAULT', () => {
    const { mem, call } = setup();
    const modePtr = 0x20000;
    const maskPtr = 0x20010;
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), BigInt(maskPtr), 0n, 0n, 0n), -E.INVAL);
    assert.equal(call(NR.get_mempolicy, 0n, BigInt(maskPtr), 0n, 0n, 4n /* MPOL_F_MEMS_ALLOWED */), -E.INVAL);
    // Out-of-bounds modePtr must fail with EFAULT before modifying nodemask (no partial write).
    mem.setU64(maskPtr, 0xdeadbeefcafebaben);
    assert.equal(call(NR.get_mempolicy, 0x7fffdn, BigInt(maskPtr), 64n, 0n, 0n), -E.FAULT);
    assert.equal(mem.u64(maskPtr), 0xdeadbeefcafebaben);
    // Out-of-bounds maskPtr must fail with EFAULT before modifying modePtr.
    mem.setI32(modePtr, 1234);
    assert.equal(call(NR.get_mempolicy, BigInt(modePtr), 0x7fffcn, 64n, 0n, 0n), -E.FAULT);
    assert.equal(mem.i32at(modePtr), 1234);
  });

  it('rt_sigqueueinfo and rt_tgsigqueueinfo forward full siginfo fields and enforce 128-byte bounds', () => {
    const { mem, kcalls, call } = setup();
    const siPtr = 0x20200;
    mem.zero(siPtr, 128);
    mem.setI32(siPtr + 4, 7); // si_errno
    mem.setI32(siPtr + 8, -1); // SI_QUEUE
    mem.setI32(siPtr + 16, 12345); // si_pid
    mem.setU32(siPtr + 20, 999); // si_uid
    mem.setU64(siPtr + 24, 0x1122334455667788n); // si_value

    kcalls.length = 0;
    call(NR.rt_sigqueueinfo, 42n, 10n, BigInt(siPtr));
    assert.deepEqual(kcalls[0], [
      K.kill,
      42,
      10,
      { errno: 7, code: -1, pid: 12345, uid: 999, value: 0x1122334455667788n },
    ]);
    assert.equal(call(NR.rt_sigqueueinfo, 42n, 10n, 0n), -E.FAULT);
    assert.equal(call(NR.rt_sigqueueinfo, 42n, 10n, 0x8000n), -E.FAULT);
    assert.equal(call(NR.rt_sigqueueinfo, 42n, 10n, 0x7ffc0n), -E.FAULT); // 128-byte siginfo runs past 512 KiB

    kcalls.length = 0;
    call(NR.rt_tgsigqueueinfo, 42n, 43n, 10n, BigInt(siPtr));
    assert.deepEqual(kcalls[0], [
      K.tkill,
      43,
      10,
      42,
      { errno: 7, code: -1, pid: 12345, uid: 999, value: 0x1122334455667788n },
    ]);
    assert.equal(call(NR.rt_tgsigqueueinfo, 42n, 43n, 10n, 0n), -E.FAULT);
    assert.equal(call(NR.rt_tgsigqueueinfo, 42n, 43n, 10n, 0x8000n), -E.FAULT);
    assert.equal(call(NR.rt_tgsigqueueinfo, 42n, 43n, 10n, 0x7ffc0n), -E.FAULT);
  });

  it('kill, tkill, and tgkill sign-extend 32-bit negative pid_t and sig arguments', () => {
    const { calls, call } = setup();
    calls.length = 0;
    assert.equal(call(NR.kill, 0xffffffffn, BigInt(A.SIG.USR1)), 0);
    assert.deepEqual(calls[0].slice(0, 3), ['SYS_kill', -1, A.SIG.USR1]);
    assert.equal(call(NR.tkill, 0xffffffffn, BigInt(A.SIG.USR1)), 0);
    assert.deepEqual(calls[1].slice(0, 3), ['SYS_tkill', -1, A.SIG.USR1]);
    assert.equal(call(NR.tgkill, 0xffffffffn, 0xfffffffen, BigInt(A.SIG.USR1)), 0);
    assert.deepEqual(calls[2].slice(0, 4), ['SYS_tgkill', -1, -2, A.SIG.USR1]);
    assert.equal(call(NR.tgkill, 42n, 43n, 0xffffffffn), 0);
    assert.deepEqual(calls[3].slice(0, 4), ['SYS_tgkill', 42, 43, -1]);
  });

  it('rt_sigtimedwait validates set/ts/info bounds and refreshes linear memory views after blocking', () => {
    const memory = new WebAssembly.Memory({ initial: 8, maximum: 16 });
    const mem = new Mem(memory);
    let reply: unknown = { signo: A.SIG.USR1, errno: 3, code: -1, pid: 77, uid: 1000, value: 0x55aan };
    let growDuringWait = false;
    const host = {
      mem,
      scratch: 0x40000,
      sys: {
        call: (nr: number) => {
          if (nr === K.sigtimedwait && growDuringWait) memory.grow(1);
          return reply;
        },
      },
      altStack: () => ({ sp: 0, flags: 2, size: 0 }),
      execUnwind: () => 0,
      log: () => {},
      codeChanged: () => {},
      codeMapped: () => {},
    } as unknown as Arm64SyscallHost;
    const sys = createArm64Syscalls(host, {});
    const call = (nr: number, ...args: bigint[]) => sys(nr, [...args, 0n, 0n, 0n, 0n, 0n, 0n].slice(0, 6).map(reg));

    const setPtr = 0x20000;
    const infoPtr = 0x20100;
    const tsPtr = 0x20200;
    mem.setU64(setPtr, 1n << BigInt(A.SIG.USR1 - 1));
    mem.setI64(tsPtr, 0n);
    mem.setI64(tsPtr + 8, 1000n);

    // Invalid sigsetsize and bad timespec.
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), 0n, 0n, 4n), -E.INVAL);
    mem.setI64(tsPtr + 8, 1_000_000_000n);
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), 0n, BigInt(tsPtr), 8n), -E.INVAL);
    mem.setI64(tsPtr, -1n);
    mem.setI64(tsPtr + 8, 0n);
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), 0n, BigInt(tsPtr), 8n), -E.INVAL);

    // Upper-bound checks for set (8B), ts (16B), info (128B) near end of 512 KiB.
    assert.equal(call(NR.rt_sigtimedwait, 0x7fffcn, 0n, 0n, 8n), -E.FAULT);
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), 0n, 0x7fff8n, 8n), -E.FAULT);
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), 0x7ffc0n, 0n, 8n), -E.FAULT);

    // info == NULL succeeds; timeout (-EAGAIN) passes through.
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), 0n, 0n, 8n), A.SIG.USR1);
    reply = -E.AGAIN;
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), BigInt(infoPtr), 0n, 8n), -E.AGAIN);

    // Memory grown while blocked in K.sigtimedwait: view must be refreshed before writing siginfo_t.
    reply = { signo: A.SIG.USR1, errno: 3, code: -1, pid: 77, uid: 1000, value: 0x55aan };
    growDuringWait = true;
    assert.equal(call(NR.rt_sigtimedwait, BigInt(setPtr), BigInt(infoPtr), 0n, 8n), A.SIG.USR1);
    assert.equal(mem.i32at(infoPtr), A.SIG.USR1);
    assert.equal(mem.i32at(infoPtr + 4), 3);
    assert.equal(mem.i32at(infoPtr + 8), -1);
    assert.equal(mem.i32at(infoPtr + 16), 77);
    assert.equal(mem.u32(infoPtr + 20), 1000);
    assert.equal(mem.u64(infoPtr + 24), 0x55aan);

    // Cross-thread growth before call (without prior mem.refresh): inBounds refreshes views for high addresses.
    growDuringWait = false;
    memory.grow(1); // now 10 pages = 640 KiB, mem.size is still 576 KiB until refreshed
    const highInfo = 0x90000;
    const highView = new DataView(memory.buffer);
    highView.setInt32(highInfo + 8, -1, true);
    highView.setInt32(highInfo + 16, 88, true);
    highView.setUint32(highInfo + 20, 500, true);
    highView.setBigUint64(highInfo + 24, 0x99n, true);
    assert.equal(call(NR.rt_sigqueueinfo, 2n, BigInt(A.SIG.USR1), BigInt(highInfo)), reply);
    assert.equal(call(NR.rt_tgsigqueueinfo, 2n, 3n, BigInt(A.SIG.USR1), BigInt(highInfo)), reply);
  });
});
