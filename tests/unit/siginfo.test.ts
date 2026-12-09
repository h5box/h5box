// Pending signal metadata (src/kernel/siginfo.ts) and AArch64 siginfo_t frame layout (src/arm64/syscalls.ts).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CLD_EXITED,
  MAX_QUEUED_SIGNALS,
  SI_KERNEL,
  SI_QUEUE,
  SI_TKILL,
  SI_USER,
  SIGRTMIN,
  clearSigMask,
  dequeueSig,
  encodeSigInfo,
  enqueueSig,
  type SigHolder,
} from '../../src/kernel/siginfo.ts';
import { SIGINFO_BYTES, writeArm64SigInfo } from '../../src/arm64/syscalls.ts';
import { createKernel } from '../../src/node/index.ts';
import { Process, Task, rootCred } from '../../src/kernel/task.ts';
import { Mem } from '../../src/runtime/mem.ts';
import { createWaliSyscalls, type WaliHost } from '../../src/runtime/wali/syscalls.ts';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';

function holder(): SigHolder {
  return { sigpending: 0n, sigqueue: null };
}

describe('siginfo pending queue', () => {
  it('standard signals (< 32) coalesce and keep the first siginfo unless overridden by a fault', () => {
    const h = holder();
    assert.equal(enqueueSig(h, 10, { signo: 10, code: SI_USER, pid: 2, uid: 1000 }), true);
    assert.equal(enqueueSig(h, 10, { signo: 10, code: SI_TKILL, pid: 3, uid: 0 }), true);
    assert.equal(h.sigpending, 1n << 9n);
    const first = dequeueSig(h, 10);
    assert.deepEqual(first, { signo: 10, code: SI_USER, pid: 2, uid: 1000 });
    assert.equal(h.sigpending, 0n);

    // A synchronous CPU fault overrides a pending user-sent signal of the same number.
    assert.equal(enqueueSig(h, 11, { signo: 11, code: SI_USER, pid: 2, uid: 0 }), true);
    assert.equal(enqueueSig(h, 11, { signo: 11, code: 1, addr: 0x1234n }), true);
    const fault = dequeueSig(h, 11);
    assert.deepEqual(fault, { signo: 11, code: 1, addr: 0x1234n });
    assert.equal(h.sigpending, 0n);
  });

  it('real-time signals (>= 32) queue FIFO with distinct values up to MAX_QUEUED_SIGNALS', () => {
    const h = holder();
    assert.equal(enqueueSig(h, SIGRTMIN, { signo: SIGRTMIN, code: SI_TKILL, pid: 5, uid: 0 }), true);
    assert.equal(enqueueSig(h, SIGRTMIN, { signo: SIGRTMIN, code: SI_QUEUE, pid: 5, uid: 0, value: 0x11n }), true);
    assert.equal(enqueueSig(h, SIGRTMIN, { signo: SIGRTMIN, code: SI_QUEUE, pid: 5, uid: 0, value: 0x22n }), true);
    const bit = 1n << BigInt(SIGRTMIN - 1);
    assert.equal(h.sigpending, bit);

    assert.equal(dequeueSig(h, SIGRTMIN).code, SI_TKILL);
    assert.equal(h.sigpending, bit);
    assert.equal(dequeueSig(h, SIGRTMIN).value, 0x11n);
    assert.equal(h.sigpending, bit);
    assert.equal(dequeueSig(h, SIGRTMIN).value, 0x22n);
    assert.equal(h.sigpending, 0n);

    // Bounded queue rejects past MAX_QUEUED_SIGNALS.
    for (let i = 0; i < MAX_QUEUED_SIGNALS; i++) {
      assert.equal(enqueueSig(h, SIGRTMIN + 1, { signo: SIGRTMIN + 1, code: SI_QUEUE, value: BigInt(i) }), true);
    }
    assert.equal(enqueueSig(h, SIGRTMIN + 1, { signo: SIGRTMIN + 1, code: SI_QUEUE, value: 9999n }), false);
  });

  it('clearSigMask removes both pending bits and queued siginfo entries', () => {
    const h = holder();
    enqueueSig(h, 10, { signo: 10, code: SI_QUEUE, pid: 2, uid: 0, value: 7n });
    enqueueSig(h, 12, { signo: 12, code: SI_USER, pid: 2, uid: 0 });
    clearSigMask(h, 1n << 9n);
    assert.equal(h.sigpending, 1n << 11n);
    assert.equal(dequeueSig(h, 10).code, SI_KERNEL);
    assert.equal(dequeueSig(h, 12).code, SI_USER);
  });

  it('encodeSigInfo preserves optional fields without clobbering 0n addr/value', () => {
    const encFault = encodeSigInfo({ signo: 11, code: 1, addr: 0n });
    assert.equal(encFault.signo, 11);
    assert.equal(encFault.code, 1);
    assert.equal(encFault.addr, 0n);
    const encChld = encodeSigInfo({ signo: 17, code: CLD_EXITED, pid: 9, uid: 1000, status: 0 });
    assert.equal(encChld.code, CLD_EXITED);
    assert.equal(encChld.pid, 9);
    assert.equal(encChld.uid, 1000);
    assert.equal(encChld.status, 0);
  });
});

describe('writeArm64SigInfo', () => {
  it('writes _kill/_rt, _sigchld, and _sigfault layouts at Linux AArch64 offsets', () => {
    const mem = new Mem(new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }));
    const p = 256;

    writeArm64SigInfo(mem, p, { signo: 32, code: SI_TKILL, pid: 42, uid: 1000, value: 0x1122334455667788n });
    assert.equal(mem.i32at(p), 32);
    assert.equal(mem.i32at(p + 4), 0);
    assert.equal(mem.i32at(p + 8), SI_TKILL);
    assert.equal(mem.i32at(p + 16), 42);
    assert.equal(mem.u32(p + 20), 1000);
    assert.equal(mem.u64(p + 24), 0x1122334455667788n);

    writeArm64SigInfo(mem, p, { signo: 17, code: CLD_EXITED, pid: 7, uid: 500, status: 99 });
    assert.equal(mem.i32at(p), 17);
    assert.equal(mem.i32at(p + 8), CLD_EXITED);
    assert.equal(mem.i32at(p + 16), 7);
    assert.equal(mem.u32(p + 20), 500);
    assert.equal(mem.i32at(p + 24), 99);
    assert.equal(mem.u32(p + 28), 0);

    // Fault writes si_addr at offset 16 without clobbering it with si_pid/si_uid.
    writeArm64SigInfo(mem, p, { signo: 11, code: 1, pid: 99, uid: 99, addr: 0x123456789abcn });
    assert.equal(mem.i32at(p), 11);
    assert.equal(mem.i32at(p + 8), 1);
    assert.equal(mem.u64(p + 16), 0x123456789abcn);
    assert.equal(mem.u64(p + 24), 0n);
    assert.equal(SIGINFO_BYTES, 128);
  });
});

function expectErrno(fn: () => unknown, errno: number): void {
  assert.throws(fn, (err: unknown) => err instanceof KError && err.errno === errno, `expected errno ${errno}`);
}

describe('kernel signal queueing, spoofing order, siginfo passthrough, and cleanup', () => {
  function makeProc(k: ReturnType<typeof createKernel>, pid: number, extraTid?: number) {
    const proc = new Process(pid, k.vfs.rootContext(), rootCred());
    proc.parent = k.init;
    k.init.children.add(proc);
    k.procs.set(pid, proc);
    const main = new Task(pid, proc);
    proc.threads.set(pid, main);
    k.tasks.set(pid, main);
    // Catch USR1 and RT signals so sendSignal enqueues them instead of terminating.
    proc.sigactions[A.SIG.USR1] = { handler: 100, flags: A.SA_SIGINFO, mask: 0n, restorer: 0 };
    for (let s = SIGRTMIN; s < A.NSIG; s++) {
      proc.sigactions[s] = { handler: 100, flags: A.SA_SIGINFO, mask: 0n, restorer: 0 };
    }
    let worker: Task | undefined;
    if (extraTid !== undefined) {
      worker = new Task(extraTid, proc);
      proc.threads.set(extraTid, worker);
      k.tasks.set(extraTid, worker);
    }
    return { proc, main, worker };
  }

  it('rt_tgsigqueueinfo checks si_code spoofing by TID (not TGID) and checks EPERM before ESRCH', () => {
    const k = createKernel();
    try {
      const { proc, main, worker } = makeProc(k, 10, 11);
      const kill = k.handlers[K.kill];
      const tkill = k.handlers[K.tkill];

      // Same-process cross-thread SI_TKILL and SI_USER must fail with EPERM.
      expectErrno(() => tkill(main, worker!.tid, A.SIG.USR1, proc.pid, { code: SI_TKILL }), E.PERM);
      expectErrno(() => tkill(main, worker!.tid, A.SIG.USR1, proc.pid, { code: SI_USER }), E.PERM);
      // Same-thread self SI_TKILL and SI_USER succeed.
      assert.equal(tkill(main, main.tid, A.SIG.USR1, proc.pid, { code: SI_TKILL }), 0);
      assert.equal(dequeueSig(main, A.SIG.USR1).code, SI_TKILL);
      assert.equal(tkill(main, main.tid, A.SIG.USR1, proc.pid, { code: SI_USER }), 0);
      assert.equal(dequeueSig(main, A.SIG.USR1).code, SI_USER);

      // Missing target pid/tid with spoofed si_code must return EPERM before ESRCH (matching Linux).
      expectErrno(() => kill(main, 999999, A.SIG.USR1, { code: SI_USER }), E.PERM);
      expectErrno(() => kill(main, -1, A.SIG.USR1, { code: SI_TKILL }), E.PERM);
      expectErrno(() => tkill(main, 999999, A.SIG.USR1, proc.pid, { code: SI_USER }), E.PERM);
      expectErrno(() => tkill(main, 999999, A.SIG.USR1, proc.pid, { code: SI_TKILL }), E.PERM);

      // Invalid tid/tgid <= 0 still fails with EINVAL before EPERM.
      expectErrno(() => tkill(main, 0, A.SIG.USR1, proc.pid, { code: SI_USER }), E.INVAL);
      expectErrno(() => tkill(main, worker!.tid, A.SIG.USR1, 0, { code: SI_USER }), E.INVAL);

      // Non-leader thread sending SI_USER to its own TGID fails with EPERM (Linux task_pid_vnr(current) != pid).
      expectErrno(() => kill(worker!, proc.pid, A.SIG.USR1, { code: SI_USER }), E.PERM);

      // Defensive fault check: extra.fault targeting another task must fail with EPERM.
      expectErrno(() => tkill(main, worker!.tid, A.SIG.SEGV, proc.pid, { code: 1, addr: 0x1234n, fault: true }), E.PERM);
    } finally {
      k.stop();
    }
  });

  it('rt_sigqueueinfo, rt_tgsigqueueinfo, and pidfd_send_signal preserve caller si_pid/si_uid/si_errno', () => {
    const k = createKernel();
    try {
      const { proc, main } = makeProc(k, 20);
      const kill = k.handlers[K.kill];
      const tkill = k.handlers[K.tkill];
      const pidfdOpen = k.handlers[K.pidfd_open];
      const pidfdSend = k.handlers[K.pidfd_send_signal];

      // rt_sigqueueinfo with zeroed si_pid/si_uid must stay 0/0 (not overwritten with self.pid/uid).
      assert.equal(kill(main, proc.pid, A.SIG.USR1, { code: SI_QUEUE, errno: 0, pid: 0, uid: 0, value: 1n }), 0);
      assert.deepEqual(dequeueSig(proc, A.SIG.USR1), {
        signo: A.SIG.USR1,
        errno: 0,
        code: SI_QUEUE,
        pid: 0,
        uid: 0,
        value: 1n,
      });

      // rt_sigqueueinfo with custom si_pid/si_uid/si_errno preserves them verbatim.
      assert.equal(kill(main, proc.pid, A.SIG.USR1, { code: SI_QUEUE, errno: 7, pid: 12345, uid: 999, value: 0x42n }), 0);
      assert.deepEqual(dequeueSig(proc, A.SIG.USR1), {
        signo: A.SIG.USR1,
        errno: 7,
        code: SI_QUEUE,
        pid: 12345,
        uid: 999,
        value: 0x42n,
      });

      // rt_tgsigqueueinfo preserves caller si_pid/si_uid/si_errno.
      assert.equal(tkill(main, main.tid, A.SIG.USR1, proc.pid, { code: SI_QUEUE, errno: 5, pid: 7777, uid: 888, value: 0x99n }), 0);
      assert.deepEqual(dequeueSig(main, A.SIG.USR1), {
        signo: A.SIG.USR1,
        errno: 5,
        code: SI_QUEUE,
        pid: 7777,
        uid: 888,
        value: 0x99n,
      });

      // pidfd_send_signal with caller siginfo preserves si_pid/si_uid/si_errno/si_value; null fills SI_USER + sender.
      const pfd = pidfdOpen(main, proc.pid, 0) as number;
      assert.equal(
        pidfdSend(main, pfd, A.SIG.USR1, 0, { code: SI_QUEUE, errno: 11, pid: 54321, uid: 777, value: 0xabn }),
        0,
      );
      assert.deepEqual(dequeueSig(proc, A.SIG.USR1), {
        signo: A.SIG.USR1,
        errno: 11,
        code: SI_QUEUE,
        pid: 54321,
        uid: 777,
        value: 0xabn,
      });

      assert.equal(pidfdSend(main, pfd, A.SIG.USR1, 0, null), 0);
      assert.deepEqual(dequeueSig(proc, A.SIG.USR1), {
        signo: A.SIG.USR1,
        code: SI_USER,
        pid: proc.pid,
        uid: proc.cred.uid,
      });
    } finally {
      k.stop();
    }
  });

  it('WALI rt_sigqueueinfo, rt_tgsigqueueinfo, and pidfd_send_signal read and forward si_pid/si_uid/si_errno', () => {
    const mem = new Mem(new WebAssembly.Memory({ initial: 2, maximum: 2, shared: true }));
    const kcalls: unknown[][] = [];
    const host = {
      mem,
      cpuCount: 1,
      sys: {
        call: (...args: unknown[]) => {
          kcalls.push(args);
          return 0;
        },
        realtime: () => 0,
        signalPending: () => false,
        sleep: () => {},
        enterWait: () => {},
        leaveWait: () => {},
      },
      exit: () => {},
      exitThread: () => {},
      execUnwind: () => 0,
      fork: () => 0,
      setjmp: () => 0,
      longjmp: () => {},
      hasFunction: () => false,
    } as unknown as WaliHost;
    const wali = createWaliSyscalls(host);
    const p = 0x1000;
    mem.zero(p, 128);
    mem.setI32(p, A.SIG.USR1);
    mem.setI32(p + 4, 7);
    mem.setI32(p + 8, SI_QUEUE);
    mem.setI32(p + 16, 12345);
    mem.setU32(p + 20, 999);
    mem.setU32(p + 24, 0x12345678);

    assert.equal(wali.SYS_rt_sigqueueinfo(20, A.SIG.USR1, p), 0);
    assert.deepEqual(kcalls[0], [K.kill, 20, A.SIG.USR1, { errno: 7, code: SI_QUEUE, pid: 12345, uid: 999, value: 0x12345678n }]);

    kcalls.length = 0;
    assert.equal(wali.SYS_rt_tgsigqueueinfo(20, 21, A.SIG.USR1, p), 0);
    assert.deepEqual(kcalls[0], [K.tkill, 21, A.SIG.USR1, 20, { errno: 7, code: SI_QUEUE, pid: 12345, uid: 999, value: 0x12345678n }]);

    kcalls.length = 0;
    assert.equal(wali.SYS_pidfd_send_signal(3, A.SIG.USR1, p, 0), 0);
    assert.deepEqual(kcalls[0], [
      K.pidfd_send_signal,
      3,
      A.SIG.USR1,
      0,
      { errno: 7, code: SI_QUEUE, pid: 12345, uid: 999, value: 0x12345678n },
    ]);
  });

  it('RT queue exhaustion returns EAGAIN for queued sends, preserves fallback delivery for kill/tgkill, updates SigQ, and cleans up on SIG_IGN/exit', async () => {
    const k = createKernel();
    try {
      const { proc, main } = makeProc(k, 30);
      const kill = k.handlers[K.kill];
      const tkill = k.handlers[K.tkill];
      const sigaction = k.handlers[K.sigaction];
      const pidfdOpen = k.handlers[K.pidfd_open];
      const pidfdSend = k.handlers[K.pidfd_send_signal];
      const pfd = pidfdOpen(main, proc.pid, 0) as number;

      // Fill proc RT queue to MAX_QUEUED_SIGNALS with SIGRTMIN+2.
      for (let i = 0; i < MAX_QUEUED_SIGNALS; i++) {
        assert.equal(kill(main, proc.pid, SIGRTMIN + 2, { code: SI_QUEUE, value: BigInt(i) }), 0);
      }
      // Queued sends (rt_sigqueueinfo and pidfd_send_signal with info) fail with EAGAIN.
      expectErrno(() => kill(main, proc.pid, SIGRTMIN + 2, { code: SI_QUEUE, value: 9999n }), E.AGAIN);
      expectErrno(() => pidfdSend(main, pfd, SIGRTMIN + 2, 0, { code: SI_QUEUE, value: 9999n }), E.AGAIN);

      // Non-rt_sigqueueinfo paths (kill, pidfd_send_signal(NULL)) still set pending for a brand-new RT signal.
      assert.equal(kill(main, proc.pid, SIGRTMIN + 3), 0);
      assert.notEqual(proc.sigpending & (1n << BigInt(SIGRTMIN + 2)), 0n);
      assert.notEqual(proc.sigpending & (1n << BigInt(SIGRTMIN + 3 - 1)), 0n);
      assert.equal(pidfdSend(main, pfd, SIGRTMIN + 4, 0, null), 0);
      assert.notEqual(proc.sigpending & (1n << BigInt(SIGRTMIN + 4 - 1)), 0n);

      // Fill thread RT queue to MAX_QUEUED_SIGNALS; rt_tgsigqueueinfo fails with EAGAIN, while tgkill for SIGCANCEL(32) still delivers.
      for (let i = 0; i < MAX_QUEUED_SIGNALS; i++) {
        assert.equal(tkill(main, main.tid, SIGRTMIN + 2, proc.pid, { code: SI_QUEUE, value: BigInt(i) }), 0);
      }
      expectErrno(() => tkill(main, main.tid, SIGRTMIN + 2, proc.pid, { code: SI_QUEUE, value: 9999n }), E.AGAIN);
      assert.equal(tkill(main, main.tid, SIGRTMIN, proc.pid), 0);
      const cancel = dequeueSig(main, SIGRTMIN);
      assert.equal(cancel.code, SI_TKILL);
      assert.equal(cancel.pid, proc.pid);

      // /proc/<pid>/status SigQ reflects actual queued RT signal count, not just bitmap popcount.
      const status = new TextDecoder().decode(await k.readFile(`/proc/${proc.pid}/status`));
      const m = /^SigQ:\t(\d+)\/\d+$/m.exec(status);
      assert.ok(m, `SigQ line missing from /proc/${proc.pid}/status:\n${status}`);
      assert.equal(Number(m[1]), MAX_QUEUED_SIGNALS + 2 + MAX_QUEUED_SIGNALS);

      // sigaction(SIG_IGN) clears pending siginfo so subsequent send does not see stale data.
      assert.equal(kill(main, proc.pid, A.SIG.USR1, { code: SI_QUEUE, pid: 111, uid: 222, value: 0x11n }), 0);
      sigaction(main, A.SIG.USR1, { handler: A.SIG_IGN, flags: 0, restorer: 0, mask: 0n });
      assert.equal(proc.sigpending & (1n << BigInt(A.SIG.USR1 - 1)), 0n);
      sigaction(main, A.SIG.USR1, { handler: 100, flags: A.SA_SIGINFO, restorer: 0, mask: 0n });
      assert.equal(kill(main, proc.pid, A.SIG.USR1, { code: SI_QUEUE, pid: 333, uid: 444, value: 0x22n }), 0);
      const fresh = dequeueSig(proc, A.SIG.USR1);
      assert.equal(fresh.pid, 333);
      assert.equal(fresh.value, 0x22n);

      // exitProcess clears proc.sigqueue so unreaped zombie does not retain queued SigInfo entries.
      k.exitProcess(proc, A.wstatusExited(0));
      assert.equal(proc.sigqueue, null);
    } finally {
      k.stop();
    }
  });
});
