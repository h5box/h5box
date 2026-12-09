//! The A64 interpreter. One handler per row of the decode table; each is given the CPU, the instruction and its
//! address, and returns where execution goes on. Semantics follow the pseudocode of the Arm ARM (C6), and are
//! checked instruction by instruction against an independent emulator's results (tests/unit/arm64-core.test.ts).
//! This is the one place that says what an instruction does: translated code either calls these handlers or
//! has its own, faster code for the same, checked against them.
//!
//! What a handler returns: the address of the next instruction, or, with STOP set, where the run stops, with
//! cpu.exit saying why. A handler that stops before completing its instruction has changed nothing.

use crate::cpu::*;
use crate::crypto;
use crate::decode::{decode, logical_immediate};
use crate::fp;
use crate::simd;
use crate::mem::*;
use crate::table::*;
use core::sync::atomic::{fence, AtomicU16, AtomicU32, AtomicU64, AtomicU8, Ordering::SeqCst};

/// Set in a handler's result: the run stops, at the address in the other bits.
const STOP: u64 = 1 << 63;

/// core_run()'s flag: stop after a branch that was taken, at its target.
pub const RUN_UNTIL_BRANCH: u32 = 1;

#[inline(always)]
pub(crate) fn sext(v: u32, bits: u32) -> i64 {
    ((v << (32 - bits)) as i32 >> (32 - bits)) as i64
}
#[inline(always)]
pub(crate) fn rd(insn: u32) -> usize {
    (insn & 31) as usize
}
#[inline(always)]
pub(crate) fn rn(insn: u32) -> usize {
    ((insn >> 5) & 31) as usize
}
#[inline(always)]
pub(crate) fn rm(insn: u32) -> usize {
    ((insn >> 16) & 31) as usize
}
#[inline(always)]
pub(crate) fn sf(insn: u32) -> bool {
    insn >> 31 != 0
}
#[inline(always)]
pub(crate) fn bit(insn: u32, at: u32) -> bool {
    (insn >> at) & 1 != 0
}

#[inline(always)]
pub(crate) fn stop(cpu: &mut Cpu, why: u32, pc: u64) -> u64 {
    cpu.exit = why;
    pc | STOP
}
/// An encoding that is unallocated: the instruction stays the next one.
#[cold]
pub(crate) fn undefined(cpu: &mut Cpu, pc: u64) -> u64 {
    stop(cpu, EXIT_UNDEFINED, pc)
}
/// An access outside the memory, which inside() found and recorded.
#[cold]
pub(crate) fn fault(cpu: &mut Cpu, pc: u64) -> u64 {
    stop(cpu, EXIT_FAULT, pc)
}

/// LSL, LSR, ASR, ROR (`ty` 0..3) of a value of 64 or 32 bits by `amount`, less than that.
#[inline(always)]
fn shift(v: u64, ty: u32, amount: u32, sf: bool) -> u64 {
    if sf {
        match ty {
            0 => v.wrapping_shl(amount),
            1 => v.wrapping_shr(amount),
            2 => (v as i64).wrapping_shr(amount) as u64,
            _ => v.rotate_right(amount),
        }
    } else {
        let w = v as u32;
        (match ty {
            0 => w.wrapping_shl(amount),
            1 => w.wrapping_shr(amount),
            2 => (w as i32).wrapping_shr(amount) as u32,
            _ => w.rotate_right(amount),
        }) as u64
    }
}

/// ExtendReg: a register's value taken as `option` says (UXTB..SXTX), shifted left.
#[inline(always)]
pub(crate) fn extend(v: u64, option: u32, sh: u32) -> u64 {
    let r = match option {
        0 => v & 0xff,
        1 => v & 0xffff,
        2 => v & 0xffff_ffff,
        4 => v as i8 as i64 as u64,
        5 => v as i16 as i64 as u64,
        6 => v as i32 as i64 as u64,
        _ => v,
    };
    r << sh
}

// --- data processing, immediate ----------------------------------------------------------------------------

#[inline(always)]
fn adr(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let imm = (sext((insn >> 5) & 0x7ffff, 19) << 2) | ((insn >> 29) & 3) as i64;
    let v = if insn >> 31 != 0 { (pc & !0xfff).wrapping_add((imm << 12) as u64) } else { pc.wrapping_add(imm as u64) };
    cpu.xw(rd(insn), v);
    pc + 4
}

/// a + b or a - b by the instruction's op bit, into Rd, with the flags if its S bit is set. `sp`: the forms whose
/// destination is SP when they do not set flags.
#[inline(always)]
fn addsub(cpu: &mut Cpu, insn: u32, a: u64, b: u64, sp: bool) {
    let sub = bit(insn, 30);
    let flags = bit(insn, 29);
    let d = rd(insn);
    let r = if sf(insn) {
        let (r, f) = adc64(a, if sub { !b } else { b }, sub as u64);
        if flags {
            cpu.nzcv = f;
        }
        r
    } else {
        let (r, f) = adc32(a as u32, if sub { !(b as u32) } else { b as u32 }, sub as u32);
        if flags {
            cpu.nzcv = f;
        }
        r as u64
    };
    if sp && !flags {
        cpu.set_xsp(d, r)
    } else {
        cpu.xw(d, r)
    }
}

#[inline(always)]
fn addsub_imm(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let mut imm = ((insn >> 10) & 0xfff) as u64;
    if bit(insn, 22) {
        imm <<= 12;
    }
    let a = cpu.reg_sp(rn(insn), sf(insn));
    addsub(cpu, insn, a, imm, true);
    pc + 4
}

fn logical_imm(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let n = (insn >> 22) & 1;
    if !sf && n != 0 {
        return undefined(cpu, pc);
    }
    let imm = match logical_immediate(n, (insn >> 16) & 63, (insn >> 10) & 63, if sf { 64 } else { 32 }) {
        Some(imm) => imm,
        None => return undefined(cpu, pc),
    };
    let a = cpu.reg(rn(insn), sf);
    let d = rd(insn);
    match (insn >> 29) & 3 {
        0 => cpu.set_reg_sp(d, sf, a & imm),
        1 => cpu.set_reg_sp(d, sf, a | imm),
        2 => cpu.set_reg_sp(d, sf, a ^ imm),
        _ => {
            let r = a & imm;
            cpu.nzcv = logic_flags(r, sf);
            cpu.set_reg(d, sf, r);
        }
    }
    pc + 4
}

#[inline(always)]
fn movewide(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let opc = (insn >> 29) & 3;
    let hw = (insn >> 21) & 3;
    if opc == 1 || (!sf && hw > 1) {
        return undefined(cpu, pc);
    }
    let pos = hw * 16;
    let imm = (((insn >> 5) & 0xffff) as u64) << pos;
    let d = rd(insn);
    match opc {
        0 => cpu.set_reg(d, sf, !imm),
        2 => cpu.set_reg(d, sf, imm),
        _ => {
            let old = cpu.reg(d, sf);
            cpu.set_reg(d, sf, (old & !(0xffffu64 << pos)) | imm)
        }
    }
    pc + 4
}

fn bitfield(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let opc = (insn >> 29) & 3;
    let size: u32 = if sf { 64 } else { 32 };
    let immr = (insn >> 16) & 63;
    let imms = (insn >> 10) & 63;
    if opc == 3 || bit(insn, 22) != sf || immr >= size || imms >= size {
        return undefined(cpu, pc);
    }
    let src = cpu.reg(rn(insn), sf);
    let d = rd(insn);
    // imms >= immr: the field src[imms:immr] goes to the bottom; otherwise src[imms:0] goes up to bit size - immr.
    let extract = imms >= immr;
    let width = if extract { imms - immr + 1 } else { imms + 1 };
    let pos = if extract { 0 } else { size - immr };
    let fmask = if width == 64 { u64::MAX } else { (1u64 << width) - 1 };
    let field = (if extract { src >> immr } else { src }) & fmask;
    let r = match opc {
        0 => {
            let up = 64 - width;
            (((field << up) as i64 >> up) as u64) << pos
        }
        2 => field << pos,
        _ => (cpu.reg(d, sf) & !(fmask << pos)) | (field << pos),
    };
    cpu.set_reg(d, sf, r);
    pc + 4
}

fn extr(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let lsb = (insn >> 10) & 63;
    if bit(insn, 22) != sf || (!sf && lsb > 31) {
        return undefined(cpu, pc);
    }
    let n = cpu.reg(rn(insn), sf);
    let m = cpu.reg(rm(insn), sf);
    let r = if lsb == 0 {
        m
    } else if sf {
        (m >> lsb) | (n << (64 - lsb))
    } else {
        (((m as u32) >> lsb) | ((n as u32) << (32 - lsb))) as u64
    };
    cpu.set_reg(rd(insn), sf, r);
    pc + 4
}

// --- branches, exceptions, system ---------------------------------------------------------------------------

#[inline(always)]
fn b(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    if insn >> 31 != 0 {
        cpu.set_xsp(30, pc + 4);
    }
    pc.wrapping_add((sext(insn & 0x3ff_ffff, 26) << 2) as u64)
}

#[inline(always)]
fn cbz(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let zero = cpu.reg(rd(insn), sf(insn)) == 0;
    if zero != bit(insn, 24) {
        pc.wrapping_add((sext((insn >> 5) & 0x7ffff, 19) << 2) as u64)
    } else {
        pc + 4
    }
}

#[inline(always)]
fn tbz(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let at = ((insn >> 31) << 5) | ((insn >> 19) & 31);
    let set = (cpu.xr(rd(insn)) >> at) & 1 != 0;
    if set == bit(insn, 24) {
        pc.wrapping_add((sext((insn >> 5) & 0x3fff, 14) << 2) as u64)
    } else {
        pc + 4
    }
}

#[inline(always)]
fn bcond(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    if cpu.cond(insn & 15) {
        pc.wrapping_add((sext((insn >> 5) & 0x7ffff, 19) << 2) as u64)
    } else {
        pc + 4
    }
}

#[inline(always)]
fn br(cpu: &mut Cpu, insn: u32, _pc: u64) -> u64 {
    // A target outside the address space has the STOP bit clear all the same: the fetch faults.
    cpu.xr(rn(insn)) & !STOP | ((cpu.xr(rn(insn)) >> 63) << 62)
}

#[inline(always)]
fn blr(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let to = br(cpu, insn, pc);
    cpu.set_xsp(30, pc + 4);
    to
}

/// DCZID_EL0: DC ZVA is allowed and zeroes 64 bytes.
const DCZID: u64 = 4;
/// CTR_EL0: 64-byte data lines; IC IVAU needed after code changes (DIC clear), with 4 KiB as its unit (IminLine 10).
const CTR: u64 = 0x8444_800a;
/// MIDR_EL1, which Linux answers for user space: a generic Armv8.0 core.
const MIDR: u64 = 0x410f_d034;

// System registers by op0:op1:CRn:CRm:op2 (bits 19..5 of the instruction).
const SR_TPIDR: u32 = 0x5e82;
const SR_TPIDRRO: u32 = 0x5e83;
const SR_FPCR: u32 = 0x5a20;
const SR_FPSR: u32 = 0x5a21;
const SR_NZCV: u32 = 0x5a10;
const SR_DCZID: u32 = 0x5807;
const SR_CTR: u32 = 0x5801;
const SR_MIDR: u32 = 0x4000;
const SR_CNTFRQ: u32 = 0x5f00;
const SR_CNTVCT: u32 = 0x5f02;

#[link(wasm_import_module = "env")]
extern "C" {
    /// The host's clock: nanoseconds since some moment of its choosing, never less than before. The one thing the
    /// core asks of its embedder besides the memory.
    fn now() -> f64;
}

fn msr(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let v = cpu.xr(rd(insn));
    match (insn >> 5) & 0x7fff {
        SR_TPIDR => cpu.tpidr = v,
        SR_FPCR => cpu.fpcr = v as u32,
        SR_FPSR => cpu.fpsr = v as u32,
        SR_NZCV => cpu.nzcv = v as u32 & 0xf000_0000,
        _ => return undefined(cpu, pc),
    }
    pc + 4
}

fn mrs(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let v = match (insn >> 5) & 0x7fff {
        SR_TPIDR => cpu.tpidr,
        SR_TPIDRRO => 0,
        SR_FPCR => cpu.fpcr as u64,
        SR_FPSR => cpu.fpsr as u64,
        SR_NZCV => cpu.nzcv as u64,
        SR_DCZID => DCZID,
        SR_CTR => CTR,
        SR_MIDR => MIDR,
        // The virtual counter is the host's clock, at the frequency CNTFRQ_EL0 says: nanoseconds.
        SR_CNTVCT => unsafe { now() as u64 },
        SR_CNTFRQ => 1_000_000_000,
        _ => return undefined(cpu, pc),
    };
    cpu.xw(rd(insn), v);
    pc + 4
}

unsafe fn sys(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    // By op1:CRn:CRm:op2.
    match (insn >> 5) & 0x3fff {
        // DC ZVA
        0x1ba1 => {
            let a = cpu.xr(rd(insn)) & !63;
            if !inside(cpu, a, 64) {
                return fault(cpu, pc);
            }
            core::ptr::write_bytes(a as usize as *mut u8, 0, 64);
        }
        // IC IVAU: the code in this line (CTR_EL0: 4 KiB) may have changed, for every thread of the process.
        0x1ba9 => {
            let a = cpu.xr(rd(insn));
            if a >> 32 == 0 {
                crate::jit::invalidate(a as u32 & !0xfff, 0x1000);
            }
        }
        // The other cache maintenance by address (DC CVAU, CVAC, CIVAC...): nothing to do.
        key if key & 0x3f80 == 0x1b80 => {}
        _ => return undefined(cpu, pc),
    }
    pc + 4
}

// --- loads and stores ---------------------------------------------------------------------------------------

/// The load or store of the single-register forms, at `a`: by size (bits 31:30) and opc (bits 23:22).
#[inline(always)]
unsafe fn ldst(cpu: &mut Cpu, insn: u32, a: u64) {
    let size = insn >> 30;
    let t = rd(insn);
    match (insn >> 22) & 3 {
        0 => store(a, size, cpu.xr(t)),
        1 => cpu.xw(t, load(a, size)),
        opc => {
            let v = match size {
                2 => rd32(a) as i32 as i64,
                1 => rd16(a) as i16 as i64,
                _ => rd8(a) as i8 as i64,
            };
            cpu.xw(t, if opc == 2 { v as u64 } else { v as u32 as u64 })
        }
    }
}

/// Whether size:opc is a prefetch (which does nothing), and whether it is unallocated.
#[inline(always)]
fn is_prefetch(insn: u32) -> bool {
    insn >> 30 == 3 && (insn >> 22) & 3 == 2
}
#[inline(always)]
fn bad_ldst(insn: u32) -> bool {
    insn >> 30 >= 2 && (insn >> 22) & 3 == 3
}

#[inline(always)]
unsafe fn ldst_imm9(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    if bad_ldst(insn) {
        return undefined(cpu, pc);
    }
    let mode = (insn >> 10) & 3; // 0 unscaled, 1 post-index, 2 unprivileged, 3 pre-index
    let n = rn(insn);
    let off = sext((insn >> 12) & 0x1ff, 9) as u64;
    if is_prefetch(insn) {
        return if mode == 0 { pc + 4 } else { undefined(cpu, pc) };
    }
    let base = cpu.xsp(n);
    let a = if mode == 1 { base } else { base.wrapping_add(off) };
    if !inside(cpu, a, 1 << (insn >> 30)) {
        return fault(cpu, pc);
    }
    ldst(cpu, insn, a);
    // A load into the base register with write-back is unpredictable; the loaded value stays.
    if mode & 1 != 0 && !((insn >> 22) & 3 != 0 && n == rd(insn) && n != 31) {
        cpu.set_xsp(n, base.wrapping_add(off));
    }
    pc + 4
}

#[inline(always)]
unsafe fn ldst_uimm(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    if bad_ldst(insn) {
        return undefined(cpu, pc);
    }
    if is_prefetch(insn) {
        return pc + 4;
    }
    let size = insn >> 30;
    let a = cpu.xsp(rn(insn)).wrapping_add((((insn >> 10) & 0xfff) as u64) << size);
    if !inside(cpu, a, 1 << size) {
        return fault(cpu, pc);
    }
    ldst(cpu, insn, a);
    pc + 4
}

#[inline(always)]
unsafe fn ldst_reg(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    if bad_ldst(insn) || !bit(insn, 14) {
        return undefined(cpu, pc);
    }
    if is_prefetch(insn) {
        return pc + 4;
    }
    let size = insn >> 30;
    let off = extend(cpu.xr(rm(insn)), (insn >> 13) & 7, if bit(insn, 12) { size } else { 0 });
    let a = cpu.xsp(rn(insn)).wrapping_add(off);
    if !inside(cpu, a, 1 << size) {
        return fault(cpu, pc);
    }
    ldst(cpu, insn, a);
    pc + 4
}

unsafe fn ldr_lit(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let opc = insn >> 30;
    if opc == 3 {
        return pc + 4; // PRFM
    }
    let a = pc.wrapping_add((sext((insn >> 5) & 0x7ffff, 19) << 2) as u64);
    if !inside(cpu, a, if opc == 1 { 8 } else { 4 }) {
        return fault(cpu, pc);
    }
    let v = match opc {
        0 => rd32(a) as u64,
        1 => rd64(a),
        _ => rd32(a) as i32 as i64 as u64,
    };
    cpu.xw(rd(insn), v);
    pc + 4
}

#[inline(always)]
unsafe fn ldstp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let opc = insn >> 30;
    let mode = (insn >> 23) & 3; // 0 no-allocate hint, 1 post-index, 2 offset, 3 pre-index
    let is_load = bit(insn, 22);
    if opc == 3 || (opc == 1 && (!is_load || mode == 0)) {
        return undefined(cpu, pc);
    }
    let scale = if opc == 2 { 3 } else { 2 };
    let off = (sext((insn >> 15) & 0x7f, 7) << scale) as u64;
    let n = rn(insn);
    let t = rd(insn);
    let t2 = ((insn >> 10) & 31) as usize;
    let bytes = 1u64 << scale;
    let base = cpu.xsp(n);
    let a = if mode == 1 { base } else { base.wrapping_add(off) };
    if !inside(cpu, a, bytes * 2) {
        return fault(cpu, pc);
    }
    if is_load {
        let (v1, v2) = match opc {
            2 => (rd64(a), rd64(a + 8)),
            1 => (rd32(a) as i32 as i64 as u64, rd32(a + 4) as i32 as i64 as u64),
            _ => (rd32(a) as u64, rd32(a + 4) as u64),
        };
        cpu.xw(t, v1);
        cpu.xw(t2, v2);
    } else if opc == 2 {
        wr64(a, cpu.xr(t));
        wr64(a + 8, cpu.xr(t2));
    } else {
        wr32(a, cpu.xr(t) as u32);
        wr32(a + 4, cpu.xr(t2) as u32);
    }
    if mode & 1 != 0 && !(is_load && (n == t || n == t2) && n != 31) {
        cpu.set_xsp(n, base.wrapping_add(off));
    }
    pc + 4
}

// Exclusive accesses. The monitor is the address and form of the access LDXR made and the value it read; STXR, at
// that address and in that form, succeeds if the memory still holds that value, compared and exchanged atomically
// (docs/arm64-jit.md, 原子操作).

#[inline(always)]
fn size_mask(size: u32) -> u64 {
    if size == 3 {
        u64::MAX
    } else {
        (1u64 << (8 << size)) - 1
    }
}

/// Replaces `expected` by `value` at `a` if it is still there; returns what was there. Atomic where the address is
/// aligned for the size.
unsafe fn compare_exchange(a: u64, size: u32, expected: u64, value: u64) -> u64 {
    let p = a as usize;
    if p & ((1 << size) - 1) != 0 {
        let old = load(a, size);
        if old == expected {
            store(a, size, value);
        }
        return old;
    }
    match size {
        0 => match AtomicU8::from_ptr(p as *mut u8).compare_exchange(expected as u8, value as u8, SeqCst, SeqCst) {
            Ok(v) | Err(v) => v as u64,
        },
        1 => match AtomicU16::from_ptr(p as *mut u16).compare_exchange(expected as u16, value as u16, SeqCst, SeqCst) {
            Ok(v) | Err(v) => v as u64,
        },
        2 => match AtomicU32::from_ptr(p as *mut u32).compare_exchange(expected as u32, value as u32, SeqCst, SeqCst) {
            Ok(v) | Err(v) => v as u64,
        },
        _ => match AtomicU64::from_ptr(p as *mut u64).compare_exchange(expected, value, SeqCst, SeqCst) {
            Ok(v) | Err(v) => v,
        },
    }
}

/// Atomic load with SeqCst ordering (acquire for LDAXR); unaligned falls back to a fenced plain load.
unsafe fn atomic_load(a: u64, size: u32) -> u64 {
    let p = a as usize;
    if p & ((1 << size) - 1) != 0 {
        fence(SeqCst);
        let v = load(a, size);
        fence(SeqCst);
        v
    } else {
        match size {
            0 => AtomicU8::from_ptr(p as *mut u8).load(SeqCst) as u64,
            1 => AtomicU16::from_ptr(p as *mut u16).load(SeqCst) as u64,
            2 => AtomicU32::from_ptr(p as *mut u32).load(SeqCst) as u64,
            _ => AtomicU64::from_ptr(p as *mut u64).load(SeqCst),
        }
    }
}

unsafe fn ldstexcl(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let size = insn >> 30;
    let t = rd(insn);
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, 1 << size) {
        return fault(cpu, pc);
    }
    if bit(insn, 22) {
        let v = if bit(insn, 15) { atomic_load(a, size) } else { load(a, size) };
        cpu.excl_addr = exclusive(a, size, false);
        cpu.excl_val = v;
        cpu.xw(t, v);
    } else {
        let ok = cpu.excl_addr == exclusive(a, size, false) && compare_exchange(a, size, cpu.excl_val, cpu.xr(t) & size_mask(size)) == cpu.excl_val;
        cpu.excl_addr = NO_EXCLUSIVE;
        cpu.xw(rm(insn), !ok as u64);
    }
    pc + 4
}

/// Replaces the pair `expected` at `a` (two words of 2^size bytes, the first at `a`) by `value` if it is still there;
/// returns what was there. Two 32-bit words are one 64-bit word to exchange; Wasm has no access of 128 bits, so two
/// 64-bit words are compared and stored under the process's lock (cpu.rs PAIR_LOCK), which every such exchange of
/// every thread takes: they are atomic against one another, which is what a program that keeps a pair this way
/// does with it (C11's 16-byte atomics: LDXP/STXP or CASP for loads too). Where the pair is not aligned for its
/// size (Linux: SIGBUS) it is compared and stored as it is.
unsafe fn pair_exchange(a: u64, size: u32, expected: (u64, u64), value: (u64, u64)) -> (u64, u64) {
    if size == 2 && a & 7 == 0 {
        let old = compare_exchange(a, 3, expected.0 | expected.1 << 32, value.0 | value.1 << 32);
        return (old & 0xffff_ffff, old >> 32);
    }
    let bytes = 1u64 << size;
    let locked = size == 3 && a & 15 == 0;
    let lock = AtomicU32::from_ptr(PAIR_LOCK as usize as *mut u32);
    if locked {
        while lock.compare_exchange_weak(0, 1, SeqCst, SeqCst).is_err() {
            core::hint::spin_loop();
        }
    }
    let old = (load(a, size), load(a + bytes, size));
    if old == expected {
        store(a, size, value.0);
        store(a + bytes, size, value.1);
    }
    if locked {
        lock.store(0, SeqCst);
    }
    old
}

unsafe fn ldstexcl_pair(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let size = 2 + ((insn >> 30) & 1);
    let bytes = 1u64 << size;
    let t = rd(insn);
    let t2 = ((insn >> 10) & 31) as usize;
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, bytes * 2) {
        return fault(cpu, pc);
    }
    if bit(insn, 22) {
        // Two 32-bit words in one atomic 64-bit load when 8-byte aligned; two 64-bit words under PAIR_LOCK when
        // 16-byte aligned (tear-free against pair_exchange, and SeqCst acquire for LDAXP).
        let (v1, v2) = if size == 2 && a & 7 == 0 {
            let v = AtomicU64::from_ptr(a as usize as *mut u64).load(SeqCst);
            (v & 0xffff_ffff, v >> 32)
        } else if size == 3 && a & 15 == 0 {
            let lock = AtomicU32::from_ptr(PAIR_LOCK as usize as *mut u32);
            while lock.compare_exchange_weak(0, 1, SeqCst, SeqCst).is_err() {
                core::hint::spin_loop();
            }
            let pair = (load(a, 3), load(a + 8, 3));
            lock.store(0, SeqCst);
            pair
        } else {
            let acq = bit(insn, 15);
            if acq {
                fence(SeqCst);
            }
            let pair = (load(a, size), load(a + bytes, size));
            if acq {
                fence(SeqCst);
            }
            pair
        };
        cpu.excl_addr = exclusive(a, size, true);
        cpu.excl_val = v1;
        cpu.excl_val2 = v2;
        cpu.xw(t, v1);
        cpu.xw(t2, v2);
    } else {
        let mask = size_mask(size);
        let seen = (cpu.excl_val, cpu.excl_val2);
        let ok = cpu.excl_addr == exclusive(a, size, true) && pair_exchange(a, size, seen, (cpu.xr(t) & mask, cpu.xr(t2) & mask)) == seen;
        cpu.excl_addr = NO_EXCLUSIVE;
        cpu.xw(rm(insn), !ok as u64);
    }
    pc + 4
}

/// CASP: the pair at [Rn] compared with Rs, Rs+1 and replaced by Rt, Rt+1 if equal; Rs, Rs+1 get what was there.
/// The registers of a pair are even and odd (an odd first one is undefined).
unsafe fn casp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let size = 2 + ((insn >> 30) & 1);
    let s = rm(insn);
    let t = rd(insn);
    if s & 1 != 0 || t & 1 != 0 {
        return undefined(cpu, pc);
    }
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, 2 << size) {
        return fault(cpu, pc);
    }
    let mask = size_mask(size);
    let old = pair_exchange(a, size, (cpu.xr(s) & mask, cpu.xr(s + 1) & mask), (cpu.xr(t) & mask, cpu.xr(t + 1) & mask));
    cpu.xw(s, old.0);
    cpu.xw(s + 1, old.1);
    pc + 4
}

/// LDAR, STLR and the LO variants. The other threads' plain accesses are the host's, in whatever order its
/// processor keeps (the guest's own, on a host of the same kind); these are atomic accesses, which the host orders
/// against all others. Where the address is not aligned for the size there is no atomic access: a plain one
/// between barriers.
unsafe fn ldstord(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let size = insn >> 30;
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, 1 << size) {
        return fault(cpu, pc);
    }
    let t = rd(insn);
    let p = a as usize;
    if p & ((1 << size) - 1) != 0 {
        fence(SeqCst);
        if bit(insn, 22) {
            cpu.xw(t, load(a, size));
        } else {
            store(a, size, cpu.xr(t));
        }
        fence(SeqCst);
    } else if bit(insn, 22) {
        let v = match size {
            0 => AtomicU8::from_ptr(p as *mut u8).load(SeqCst) as u64,
            1 => AtomicU16::from_ptr(p as *mut u16).load(SeqCst) as u64,
            2 => AtomicU32::from_ptr(p as *mut u32).load(SeqCst) as u64,
            _ => AtomicU64::from_ptr(p as *mut u64).load(SeqCst),
        };
        cpu.xw(t, v);
    } else {
        let v = cpu.xr(t);
        match size {
            0 => AtomicU8::from_ptr(p as *mut u8).store(v as u8, SeqCst),
            1 => AtomicU16::from_ptr(p as *mut u16).store(v as u16, SeqCst),
            2 => AtomicU32::from_ptr(p as *mut u32).store(v as u32, SeqCst),
            _ => AtomicU64::from_ptr(p as *mut u64).store(v, SeqCst),
        }
    }
    pc + 4
}

unsafe fn cas(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let size = insn >> 30;
    let s = rm(insn);
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, 1 << size) {
        return fault(cpu, pc);
    }
    let mask = size_mask(size);
    let old = compare_exchange(a, size, cpu.xr(s) & mask, cpu.xr(rd(insn)) & mask);
    cpu.xw(s, old);
    pc + 4
}

/// The LSE atomic memory operations: LDADD, LDCLR, LDEOR, LDSET, LDSMAX, LDSMIN, LDUMAX, LDUMIN and SWP.
unsafe fn ldst_atomic(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let size = insn >> 30;
    let o3 = bit(insn, 15);
    let opc = (insn >> 12) & 7;
    if o3 && opc != 0 {
        return undefined(cpu, pc);
    }
    let mask = size_mask(size);
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, 1 << size) {
        return fault(cpu, pc);
    }
    let v = cpu.xr(rm(insn)) & mask;
    // The operands as signed numbers of the access's width.
    let up = 64 - (8u32 << size);
    let signed = |x: u64| ((x << up) as i64) >> up;
    loop {
        let old = load(a, size);
        let next = if o3 {
            v
        } else {
            match opc {
                0 => old.wrapping_add(v) & mask,
                1 => old & !v,
                2 => old ^ v,
                3 => old | v,
                4 => {
                    if signed(old) > signed(v) {
                        old
                    } else {
                        v
                    }
                }
                5 => {
                    if signed(old) < signed(v) {
                        old
                    } else {
                        v
                    }
                }
                6 => old.max(v),
                _ => old.min(v),
            }
        };
        if compare_exchange(a, size, old, next) == old {
            cpu.xw(rd(insn), old);
            return pc + 4;
        }
    }
}

// --- data processing, register ------------------------------------------------------------------------------

#[inline(always)]
fn logical_reg(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let amount = (insn >> 10) & 63;
    if !sf && amount > 31 {
        return undefined(cpu, pc);
    }
    let mut m = shift(cpu.reg(rm(insn), sf), (insn >> 22) & 3, amount, sf);
    if bit(insn, 21) {
        m = !m;
    }
    let a = cpu.reg(rn(insn), sf);
    let opc = (insn >> 29) & 3;
    let r = match opc {
        1 => a | m,
        2 => a ^ m,
        _ => a & m,
    };
    let r = if sf { r } else { r & 0xffff_ffff };
    if opc == 3 {
        cpu.nzcv = logic_flags(r, sf);
    }
    cpu.xw(rd(insn), r);
    pc + 4
}

#[inline(always)]
fn addsub_shift(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let amount = (insn >> 10) & 63;
    let ty = (insn >> 22) & 3;
    if ty == 3 || (!sf && amount > 31) {
        return undefined(cpu, pc);
    }
    let a = cpu.reg(rn(insn), sf);
    let b = shift(cpu.reg(rm(insn), sf), ty, amount, sf);
    addsub(cpu, insn, a, b, false);
    pc + 4
}

fn addsub_ext(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sh = (insn >> 10) & 7;
    if sh > 4 {
        return undefined(cpu, pc);
    }
    let a = cpu.reg_sp(rn(insn), sf(insn));
    let b = extend(cpu.xr(rm(insn)), (insn >> 13) & 7, sh);
    addsub(cpu, insn, a, b, true);
    pc + 4
}

fn adc(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let sub = bit(insn, 30);
    let flags = bit(insn, 29);
    let a = cpu.reg(rn(insn), sf);
    let m = cpu.reg(rm(insn), sf);
    let carry = cpu.carry();
    let r = if sf {
        let (r, f) = adc64(a, if sub { !m } else { m }, carry as u64);
        if flags {
            cpu.nzcv = f;
        }
        r
    } else {
        let (r, f) = adc32(a as u32, if sub { !(m as u32) } else { m as u32 }, carry);
        if flags {
            cpu.nzcv = f;
        }
        r as u64
    };
    cpu.xw(rd(insn), r);
    pc + 4
}

#[inline(always)]
fn ccmp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    if !cpu.cond((insn >> 12) & 15) {
        cpu.nzcv = (insn & 15) << 28;
        return pc + 4;
    }
    let sf = sf(insn);
    let sub = bit(insn, 30);
    let a = cpu.reg(rn(insn), sf);
    let m = if bit(insn, 11) { ((insn >> 16) & 31) as u64 } else { cpu.reg(rm(insn), sf) };
    cpu.nzcv = if sf {
        adc64(a, if sub { !m } else { m }, sub as u64).1
    } else {
        adc32(a as u32, if sub { !(m as u32) } else { m as u32 }, sub as u32).1
    };
    pc + 4
}

#[inline(always)]
fn csel(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let v = if cpu.cond((insn >> 12) & 15) {
        cpu.reg(rn(insn), sf)
    } else {
        let mut v = cpu.reg(rm(insn), sf);
        if bit(insn, 30) {
            v = !v;
        }
        if bit(insn, 10) {
            v = v.wrapping_add(1); // CSINC: m + 1; CSNEG: !m + 1
        }
        v
    };
    cpu.set_reg(rd(insn), sf, v);
    pc + 4
}

const fn crc32_table(poly: u32) -> [u32; 256] {
    let mut t = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { (c >> 1) ^ poly } else { c >> 1 };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
}

static CRC32_IEEE: [u32; 256] = crc32_table(0xedb8_8320);
static CRC32_CASTAGNOLI: [u32; 256] = crc32_table(0x82f6_3b78);

#[inline(always)]
fn crc32_byte(crc: u32, b: u8, table: &[u32; 256]) -> u32 {
    (crc >> 8) ^ table[((crc as u8) ^ b) as usize]
}

fn crc32(mut crc: u32, value: u64, sz: u32, castagnoli: bool) -> u32 {
    let table = if castagnoli { &CRC32_CASTAGNOLI } else { &CRC32_IEEE };
    let lo = value as u32;
    crc = crc32_byte(crc, lo as u8, table);
    if sz == 0 {
        return crc;
    }
    crc = crc32_byte(crc, (lo >> 8) as u8, table);
    if sz == 1 {
        return crc;
    }
    crc = crc32_byte(crc, (lo >> 16) as u8, table);
    crc = crc32_byte(crc, (lo >> 24) as u8, table);
    if sz == 2 {
        return crc;
    }
    let hi = (value >> 32) as u32;
    crc = crc32_byte(crc, hi as u8, table);
    crc = crc32_byte(crc, (hi >> 8) as u8, table);
    crc = crc32_byte(crc, (hi >> 16) as u8, table);
    crc32_byte(crc, (hi >> 24) as u8, table)
}

fn dp2(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let a = cpu.reg(rn(insn), sf);
    let m = cpu.reg(rm(insn), sf);
    let op = (insn >> 10) & 63;
    let r = match op {
        2 => {
            if m == 0 {
                0
            } else {
                a / m
            }
        }
        3 => {
            if m == 0 {
                0
            } else if sf {
                (a as i64).wrapping_div(m as i64) as u64
            } else {
                (a as i32).wrapping_div(m as i32) as u32 as u64
            }
        }
        8..=11 => shift(a, op & 3, (m as u32) & if sf { 63 } else { 31 }, sf),
        _ => {
            // CRC32B, H, W, X and CRC32CB, H, W, X.
            let sz = op & 3;
            if op & 0x38 != 0x10 || (sz == 3) != sf {
                return undefined(cpu, pc);
            }
            crc32(a as u32, m, sz, op & 4 != 0) as u64
        }
    };
    cpu.set_reg(rd(insn), sf, r);
    pc + 4
}

fn dp1(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let v = cpu.reg(rn(insn), sf);
    let w = v as u32;
    let r = match ((insn >> 10) & 63, sf) {
        (0, true) => v.reverse_bits(),
        (0, false) => w.reverse_bits() as u64,
        // REV16: the bytes of each halfword exchanged.
        (1, true) => ((v & 0xff00_ff00_ff00_ff00) >> 8) | ((v & 0x00ff_00ff_00ff_00ff) << 8),
        (1, false) => (((w & 0xff00_ff00) >> 8) | ((w & 0x00ff_00ff) << 8)) as u64,
        // REV32 of a 64-bit register: each word's bytes reversed; in a 32-bit one this encoding is REV.
        (2, true) => (((v >> 32) as u32).swap_bytes() as u64) << 32 | w.swap_bytes() as u64,
        (2, false) => w.swap_bytes() as u64,
        (3, true) => v.swap_bytes(),
        (4, true) => v.leading_zeros() as u64,
        (4, false) => w.leading_zeros() as u64,
        // CLS: the bits after the sign bit that equal it.
        (5, true) => ((v ^ ((v as i64) >> 63) as u64).leading_zeros() - 1) as u64,
        (5, false) => ((w ^ ((w as i32) >> 31) as u32).leading_zeros() - 1) as u64,
        _ => return undefined(cpu, pc),
    };
    cpu.set_reg(rd(insn), sf, r);
    pc + 4
}

fn dp3(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = sf(insn);
    let op31 = (insn >> 21) & 7;
    let sub = bit(insn, 15);
    let n = rn(insn);
    let m = rm(insn);
    let a = ((insn >> 10) & 31) as usize;
    let d = rd(insn);
    if op31 == 0 {
        let p = cpu.reg(n, sf).wrapping_mul(cpu.reg(m, sf));
        let acc = cpu.reg(a, sf);
        cpu.set_reg(d, sf, if sub { acc.wrapping_sub(p) } else { acc.wrapping_add(p) });
        return pc + 4;
    }
    if !sf {
        return undefined(cpu, pc);
    }
    let r = match (op31, sub) {
        (1, _) | (5, _) => {
            let p = if op31 == 1 {
                ((cpu.xr(n) as i32 as i64).wrapping_mul(cpu.xr(m) as i32 as i64)) as u64
            } else {
                (cpu.xr(n) & 0xffff_ffff).wrapping_mul(cpu.xr(m) & 0xffff_ffff)
            };
            if sub {
                cpu.xr(a).wrapping_sub(p)
            } else {
                cpu.xr(a).wrapping_add(p)
            }
        }
        (2, false) => (((cpu.xr(n) as i64 as i128) * (cpu.xr(m) as i64 as i128)) >> 64) as u64,
        (6, false) => (((cpu.xr(n) as u128) * (cpu.xr(m) as u128)) >> 64) as u64,
        _ => return undefined(cpu, pc),
    };
    cpu.xw(d, r);
    pc + 4
}

// --- the loop -----------------------------------------------------------------------------------------------

/// The decode cache: the operation of the instruction last seen at each slot, by its word. An instruction decodes
/// the same wherever it is, so a slot is right whenever its word matches, whatever the guest wrote meanwhile.
#[repr(C)]
#[derive(Clone, Copy)]
struct Decoded {
    word: u32,
    /// The operation's index plus one; 0 is an empty slot.
    op: u32,
}

#[inline(always)]
unsafe fn execute(cpu: &mut Cpu, op: u8, insn: u32, pc: u64) -> u64 {
    match op {
        OP_ADR => adr(cpu, insn, pc),
        OP_ADDSUB_IMM => addsub_imm(cpu, insn, pc),
        OP_LOGICAL_IMM => logical_imm(cpu, insn, pc),
        OP_MOVEWIDE => movewide(cpu, insn, pc),
        OP_BITFIELD => bitfield(cpu, insn, pc),
        OP_EXTR => extr(cpu, insn, pc),
        OP_B => b(cpu, insn, pc),
        OP_CBZ => cbz(cpu, insn, pc),
        OP_TBZ => tbz(cpu, insn, pc),
        OP_BCOND => bcond(cpu, insn, pc),
        OP_SVC => stop(cpu, EXIT_SVC, pc + 4),
        OP_BRK => stop(cpu, EXIT_BREAK, pc),
        // NOP, YIELD, BTI and the pointer-authentication hints, which do nothing without the feature.
        OP_HINT => pc + 4,
        OP_BARRIER => {
            // DSB, DMB: the host's barrier. ISB and SB need nothing here: what is interpreted is the code as it
            // is, and the dispatch loop looks for changes before anything translated runs.
            if (insn >> 5) & 6 == 4 {
                fence(SeqCst);
            }
            pc + 4
        }
        OP_CLREX => {
            cpu.excl_addr = NO_EXCLUSIVE;
            pc + 4
        }
        OP_SYS => sys(cpu, insn, pc),
        OP_MSR => msr(cpu, insn, pc),
        OP_MRS => mrs(cpu, insn, pc),
        OP_BR | OP_RET => br(cpu, insn, pc),
        OP_BLR => blr(cpu, insn, pc),
        OP_LDSTEXCL => ldstexcl(cpu, insn, pc),
        OP_LDSTEXCL_PAIR => ldstexcl_pair(cpu, insn, pc),
        OP_LDSTORD => ldstord(cpu, insn, pc),
        OP_CAS => cas(cpu, insn, pc),
        OP_CASP => casp(cpu, insn, pc),
        OP_LDR_LIT => ldr_lit(cpu, insn, pc),
        OP_LDSTP => ldstp(cpu, insn, pc),
        OP_LDST_IMM9 => ldst_imm9(cpu, insn, pc),
        OP_LDST_ATOMIC => ldst_atomic(cpu, insn, pc),
        OP_LDST_REG => ldst_reg(cpu, insn, pc),
        OP_LDST_UIMM => ldst_uimm(cpu, insn, pc),
        OP_LOGICAL_REG => logical_reg(cpu, insn, pc),
        OP_ADDSUB_SHIFT => addsub_shift(cpu, insn, pc),
        OP_ADDSUB_EXT => addsub_ext(cpu, insn, pc),
        OP_ADC => adc(cpu, insn, pc),
        OP_CCMP => ccmp(cpu, insn, pc),
        OP_CSEL => csel(cpu, insn, pc),
        OP_DP2 => dp2(cpu, insn, pc),
        OP_DP1 => dp1(cpu, insn, pc),
        OP_DP3 => dp3(cpu, insn, pc),
        OP_LDR_LIT_FP => fp::ldr_lit_fp(cpu, insn, pc),
        OP_LDSTP_FP => fp::ldstp_fp(cpu, insn, pc),
        OP_LDST_IMM9_FP => fp::ldst_imm9_fp(cpu, insn, pc),
        OP_LDST_REG_FP => fp::ldst_reg_fp(cpu, insn, pc),
        OP_LDST_UIMM_FP => fp::ldst_uimm_fp(cpu, insn, pc),
        OP_LDST_SIMD_MULTI => simd::ldst_multi(cpu, insn, pc, false),
        OP_LDST_SIMD_MULTIP => simd::ldst_multi(cpu, insn, pc, true),
        OP_LDST_SIMD_SINGLE => simd::ldst_single(cpu, insn, pc, false),
        OP_LDST_SIMD_SINGLEP => simd::ldst_single(cpu, insn, pc, true),
        OP_FP_INT => fp::fp_int(cpu, insn, pc),
        OP_FP_FIXED => fp::fp_fixed(cpu, insn, pc),
        OP_FP_DP1 => fp::fp_dp1(cpu, insn, pc),
        OP_FP_CMP => fp::fp_cmp(cpu, insn, pc),
        OP_FP_IMM => fp::fp_imm(cpu, insn, pc),
        OP_FP_CCMP => fp::fp_ccmp(cpu, insn, pc),
        OP_FP_DP2 => fp::fp_dp2(cpu, insn, pc),
        OP_FP_CSEL => fp::fp_csel(cpu, insn, pc),
        OP_SIMD_COPY => fp::simd_copy(cpu, insn, pc),
        OP_SIMD_MODIMM => fp::simd_modimm(cpu, insn, pc),
        OP_FP_DP3 => fp::fp_dp3(cpu, insn, pc),
        OP_SIMD_SHIFT_IMM | OP_SIMD_SCALAR_SHIFT => simd::shift_imm(cpu, insn, pc),
        OP_SIMD_TBL => simd::tbl(cpu, insn, pc),
        OP_SIMD_PERMUTE | OP_SIMD_EXT => simd::permute(cpu, insn, pc),
        OP_SIMD_3SAME | OP_SIMD_SCALAR_3SAME => simd::three_same(cpu, insn, pc),
        OP_SIMD_2MISC | OP_SIMD_SCALAR_2MISC => simd::two_misc(cpu, insn, pc),
        OP_SIMD_ACROSS => simd::across(cpu, insn, pc),
        OP_SIMD_SCALAR_PAIR => simd::scalar_pair(cpu, insn, pc),
        OP_SIMD_3DIFF | OP_SIMD_SCALAR_3DIFF => simd::three_diff(cpu, insn, pc),
        OP_SIMD_INDEXED | OP_SIMD_SCALAR_INDEXED => simd::indexed(cpu, insn, pc),
        OP_SIMD_SCALAR_COPY => simd::scalar_copy(cpu, insn, pc),
        OP_CRYPTO_AES => crypto::aes(cpu, insn, pc),
        OP_CRYPTO_SHA2 => crypto::sha2(cpu, insn, pc),
        OP_CRYPTO_SHA3 => crypto::sha3(cpu, insn, pc),
        // No row of the table.
        _ => undefined(cpu, pc),
    }
}

/// What translated code calls for an instruction it has no code of its own for (translate.rs): the handler of row
/// OP, on the thread's block. 0 when the instruction is done; otherwise nothing has changed, and the instruction
/// is the interpreter's, which finds why.
unsafe extern "C" fn row<const OP: u8>(block: u32, insn: u32, pc: u32) -> u32 {
    let cpu = &mut *(block as usize as *mut Cpu);
    (execute(cpu, OP, insn, pc as u64) != pc as u64 + 4) as u32
}

/// The slot, in the table of functions, of what translated code calls for an instruction of row `op`, or 0: the
/// rows that are not all emitted there, and go on at the next instruction when they are done.
pub fn called(op: u8) -> u32 {
    macro_rules! rows {
        ($($op:ident)*) => {
            match op {
                $($op => row::<{ $op }> as *const () as usize as u32,)*
                _ => 0,
            }
        };
    }
    rows!(OP_SYS OP_MSR OP_MRS OP_LDSTEXCL_PAIR OP_CASP OP_LDST_ATOMIC OP_DP2 OP_LDST_SIMD_MULTI OP_LDST_SIMD_MULTIP OP_FP_INT OP_FP_FIXED OP_FP_DP1 OP_FP_CMP
        OP_FP_IMM OP_FP_CCMP OP_FP_DP2 OP_FP_CSEL OP_FP_DP3 OP_SIMD_COPY OP_SIMD_MODIMM OP_SIMD_SHIFT_IMM OP_SIMD_TBL OP_SIMD_PERMUTE OP_SIMD_EXT
        OP_SIMD_3SAME OP_SIMD_2MISC OP_SIMD_ACROSS OP_SIMD_SCALAR_PAIR OP_SIMD_SCALAR_2MISC OP_SIMD_SCALAR_3SAME OP_SIMD_SCALAR_SHIFT
        OP_SIMD_3DIFF OP_SIMD_SCALAR_3DIFF OP_SIMD_INDEXED OP_SIMD_SCALAR_INDEXED OP_SIMD_SCALAR_COPY OP_LDST_SIMD_SINGLE OP_LDST_SIMD_SINGLEP
        OP_CRYPTO_AES OP_CRYPTO_SHA2 OP_CRYPTO_SHA3)
}

/// Interprets from cpu.pc for at most `budget` instructions; returns why it stopped (EXIT_*), with cpu.pc at the
/// instruction to go on with: after an SVC, at one that faulted or is undefined.
pub unsafe fn run(block: u32, budget: u32, flags: u32) -> u32 {
    let cpu = &mut *(block as usize as *mut Cpu);
    cpu.limit = size_now();
    let (why, left) = run_for(cpu, block, budget, flags & RUN_UNTIL_BRANCH != 0);
    cpu.icount += (budget - left) as u64;
    why
}

/// The loop of run(): returns with what is left of the budget. `until_branch`: stop after a branch taken (with
/// EXIT_BUDGET, whatever is left).
pub unsafe fn run_for(cpu: &mut Cpu, block: u32, budget: u32, until_branch: bool) -> (u32, u32) {
    let cache = (block + BLOCK_DECODE_CACHE) as usize as *mut Decoded;
    let mut pc = cpu.pc;
    let mut left = budget;
    let why = loop {
        if left == 0 {
            break EXIT_BUDGET;
        }
        if pc & 3 != 0 || !inside(cpu, pc, 4) {
            cpu.fault = pc;
            break EXIT_FAULT;
        }
        let insn = rd32(pc);
        let slot = &mut *cache.add(((pc >> 2) as u32 & (DECODE_CACHE_ENTRIES - 1)) as usize);
        let op = if slot.word == insn && slot.op != 0 {
            (slot.op - 1) as u8
        } else {
            let op = decode(insn);
            *slot = Decoded { word: insn, op: op as u32 + 1 };
            op
        };
        let next = execute(cpu, op, insn, pc);
        if next & STOP != 0 {
            pc = next & !STOP;
            // An instruction that did not complete does not count.
            if cpu.exit == EXIT_SVC {
                left -= 1;
            }
            break cpu.exit;
        }
        left -= 1;
        let fell = next == pc + 4;
        pc = next;
        if until_branch && !fell {
            break EXIT_BUDGET;
        }
    };
    cpu.pc = pc;
    (why, left)
}
