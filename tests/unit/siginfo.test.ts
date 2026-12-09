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
import { Mem } from '../../src/runtime/mem.ts';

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
