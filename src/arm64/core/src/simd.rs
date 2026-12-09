//! Advanced SIMD as ARMv8.0 has it, beyond the copies and immediates of fp.rs: the integer and floating-point
//! arithmetic on vectors and their scalar forms, by element, the permutations and table lookups, and the loads and
//! stores of structures. The extensions after ARMv8.0 (half-precision arithmetic, the dot products, ...) are
//! undefined instructions (SIGILL), as on a processor without them; AT_HWCAP does not offer them.
//!
//! Which encodings are defined, and what WebAssembly does on whole registers, is lanes.rs's: a handler asks it first
//! (on_whole!), with Regs, which does its operations on the 16 bytes of the registers in the block. What is left
//! here goes element by element, on elements widened to 128 bits, which no sum or product of two elements
//! overflows: the instructions WebAssembly has no operation for, and those of floating point where its
//! operations gave a NaN, whose bits the architecture defines and WebAssembly does not.

use crate::cpu::*;
use crate::float::*;
use crate::fp::{get_e, set_e, vget, vset};
use crate::interp::{bit, fault, rd, rm, rn, undefined};
use crate::lanes::{self, Bytes, Fp2, Lanes, Op, Put, F_MLA, F_MLS};
use crate::mem::*;
use core::arch::wasm32::*;

/// FPSR.QC: a saturating instruction saturated.
const QC: u32 = 1 << 27;

/// The 16 bytes of V[r].
#[inline(always)]
unsafe fn vq(cpu: &Cpu, r: usize) -> v128 {
    v128_load(cpu.v.as_ptr().add(r & 31) as *const v128)
}

/// Element `i` of 1 << size bytes of V[r], unsigned (fp.rs get_e(), not inlined: the loops here are the slow ones).
#[inline(never)]
unsafe fn ge(cpu: &Cpu, r: usize, size: u32, i: u32) -> u64 {
    get_e(cpu, r, size, i)
}
/// Sets V[d] to `count` elements (their low bits); the rest of the register becomes zero.
#[inline(never)]
unsafe fn set_elements(cpu: &mut Cpu, d: usize, size: u32, count: u32, e: &[u64; 16]) {
    let mut bytes = [0u8; 16];
    let mut k = 0;
    while k < (count << size) as usize {
        bytes[k] = (e[k >> size] >> (8 * (k & ((1 << size) - 1)))) as u8;
        k += 1;
    }
    v128_store(cpu.v.as_mut_ptr().add(d & 31) as *mut v128, v128_load(bytes.as_ptr() as *const v128))
}
/// Sets the elements of a narrowing instruction, 64 bits of them: in the lower half of V[d] (the upper becomes
/// zero), or with `q` (its second-half form) in the upper half (the lower stays).
#[inline(never)]
unsafe fn set_narrow(cpu: &mut Cpu, d: usize, size: u32, q: bool, e: &[u64; 16]) {
    let count = 8 >> size;
    if !q {
        return set_elements(cpu, d, size, count, e);
    }
    let mut i = 0;
    while i < count {
        set_e(cpu, d, size, count + i, e[i as usize]);
        i += 1;
    }
}

/// An element of `bits` bits as a signed number.
#[inline(always)]
fn signed(v: u64, bits: u32) -> i64 {
    ((v << (64 - bits)) as i64) >> (64 - bits)
}
/// Element `i` of 1 << size bytes of V[r], widened as signed or not.
#[inline(never)]
unsafe fn el(cpu: &Cpu, r: usize, size: u32, i: u32, sign: bool) -> i128 {
    let v = ge(cpu, r, size, i);
    if sign {
        signed(v, 8 << size) as i128
    } else {
        v as i128
    }
}

/// `v` saturated to an element of `bits` bits, signed or not; FPSR.QC is set if it had to be.
#[inline(never)]
fn sat(cpu: &mut Cpu, v: i128, bits: u32, sign: bool) -> u64 {
    // (Shifts of 64 bits: WebAssembly has none of 128, and one by a variable amount is a call.)
    let (lo, hi) = if sign {
        let hi = (i64::MAX >> (64 - bits)) as i128;
        (-hi - 1, hi)
    } else {
        (0, (u64::MAX >> (64 - bits)) as i128)
    };
    let r = if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        return v as u64;
    };
    cpu.fpsr |= QC;
    r as u64
}

/// `x` shifted left by `by`, or right if that is negative (rounding: adding half of what goes), and saturated to
/// `bits` bits (`saturate`: Some, signed or not) or not (the caller keeps the low bits).
#[inline(never)]
fn shift(cpu: &mut Cpu, x: i128, by: i32, bits: u32, round: bool, saturate: Option<bool>) -> u64 {
    let r = if by >= 0 {
        if by as u32 >= bits {
            // All of the element shifted out of it: zero, or saturated (but zero stays zero).
            if saturate.is_none() || x == 0 {
                return 0;
            }
            x.signum() << 100
        } else {
            x << by
        }
    } else {
        // Past 66 bits nothing of an element of 64 is left, nor of half of what was shifted out.
        let s = if -by > 66 { 66 } else { -by as u32 };
        (x + if round { 1i128 << (s - 1) } else { 0 }) >> s
    };
    match saturate {
        Some(sign) => sat(cpu, r, bits, sign),
        None => r as u64,
    }
}

/// Carry-less (polynomial) product of two 32-bit values via 4-bit spaced u64 multiplies:
/// each masked factor has at most 8 set bits 4 apart, so column sums are <= 8 < 16 and never carry into the next lane.
#[inline(always)]
fn clmul32(a: u32, b: u32) -> u64 {
    let a = a as u64;
    let b = b as u64;
    let a0 = a & 0x1111_1111;
    let a1 = a & 0x2222_2222;
    let a2 = a & 0x4444_4444;
    let a3 = a & 0x8888_8888;
    let b0 = b & 0x1111_1111;
    let b1 = b & 0x2222_2222;
    let b2 = b & 0x4444_4444;
    let b3 = b & 0x8888_8888;
    let r0 = a0.wrapping_mul(b0) ^ a1.wrapping_mul(b3) ^ a2.wrapping_mul(b2) ^ a3.wrapping_mul(b1);
    let r1 = a0.wrapping_mul(b1) ^ a1.wrapping_mul(b0) ^ a2.wrapping_mul(b3) ^ a3.wrapping_mul(b2);
    let r2 = a0.wrapping_mul(b2) ^ a1.wrapping_mul(b1) ^ a2.wrapping_mul(b0) ^ a3.wrapping_mul(b3);
    let r3 = a0.wrapping_mul(b3) ^ a1.wrapping_mul(b2) ^ a2.wrapping_mul(b1) ^ a3.wrapping_mul(b0);
    (r0 & 0x1111_1111_1111_1111)
        | (r1 & 0x2222_2222_2222_2222)
        | (r2 & 0x4444_4444_4444_4444)
        | (r3 & 0x8888_8888_8888_8888)
}

/// Polynomial multiplication (carry-less) of two 64-bit elements (3 x 32-bit Karatsuba), returning (lo, hi).
#[inline(never)]
fn clmul(a: u64, b: u64) -> (u64, u64) {
    let al = a as u32;
    let ah = (a >> 32) as u32;
    let bl = b as u32;
    let bh = (b >> 32) as u32;
    let lo = clmul32(al, bl);
    let hi = clmul32(ah, bh);
    let mid = clmul32(al ^ ah, bl ^ bh) ^ lo ^ hi;
    (lo ^ (mid << 32), hi ^ (mid >> 32))
}

// --- lanes.rs on the registers in the block -----------------------------------------------------------------

/// One of four functions by the size of the elements.
macro_rules! by_size {
    ($size:expr, $f8:ident, $f16:ident, $f32:ident, $f64:ident, $($arg:expr),*) => {
        match $size {
            0 => $f8($($arg),*),
            1 => $f16($($arg),*),
            2 => $f32($($arg),*),
            _ => $f64($($arg),*),
        }
    };
}
/// Of a single (size 2) or a double.
macro_rules! by_float {
    ($size:expr, $f32:ident, $f64:ident, $($arg:expr),*) => {
        if $size == 2 {
            $f32($($arg),*)
        } else {
            $f64($($arg),*)
        }
    };
}

/// A function of each 64-bit lane: WebAssembly's conversions between doubles and 64-bit integers are scalar.
#[inline(always)]
fn lanes64(a: v128, f: impl Fn(u64) -> u64) -> v128 {
    u64x2(f(u64x2_extract_lane::<0>(a)), f(u64x2_extract_lane::<1>(a)))
}
/// The elements of the lower half (or `high`: the upper) of a vector of 1 << size bytes, widened to twice that.
#[inline(never)]
fn widen(v: v128, size: u32, sign: bool, high: bool) -> v128 {
    match (size, sign, high) {
        (0, true, false) => i16x8_extend_low_i8x16(v),
        (0, true, true) => i16x8_extend_high_i8x16(v),
        (0, false, false) => u16x8_extend_low_u8x16(v),
        (0, false, true) => u16x8_extend_high_u8x16(v),
        (1, true, false) => i32x4_extend_low_i16x8(v),
        (1, true, true) => i32x4_extend_high_i16x8(v),
        (1, false, false) => u32x4_extend_low_u16x8(v),
        (1, false, true) => u32x4_extend_high_u16x8(v),
        (_, true, false) => i64x2_extend_low_i32x4(v),
        (_, true, true) => i64x2_extend_high_i32x4(v),
        (_, false, false) => u64x2_extend_low_u32x4(v),
        (_, false, true) => u64x2_extend_high_u32x4(v),
    }
}
/// The products of those elements of two vectors, of twice the width.
#[inline(never)]
fn extmul(a: v128, b: v128, size: u32, sign: bool, high: bool) -> v128 {
    match (size, sign, high) {
        (0, true, false) => i16x8_extmul_low_i8x16(a, b),
        (0, true, true) => i16x8_extmul_high_i8x16(a, b),
        (0, false, false) => u16x8_extmul_low_u8x16(a, b),
        (0, false, true) => u16x8_extmul_high_u8x16(a, b),
        (1, true, false) => i32x4_extmul_low_i16x8(a, b),
        (1, true, true) => i32x4_extmul_high_i16x8(a, b),
        (1, false, false) => u32x4_extmul_low_u16x8(a, b),
        (1, false, true) => u32x4_extmul_high_u16x8(a, b),
        (_, true, false) => i64x2_extmul_low_i32x4(a, b),
        (_, true, true) => i64x2_extmul_high_i32x4(a, b),
        (_, false, false) => u64x2_extmul_low_u32x4(a, b),
        (_, false, true) => u64x2_extmul_high_u32x4(a, b),
    }
}
/// Bytes of `a` (indices 0 to 15) and of `b` (16 to 31) by a vector of indices.
#[inline(always)]
fn shuffle(a: v128, b: v128, t: v128) -> v128 {
    v128_or(i8x16_swizzle(a, t), i8x16_swizzle(b, i8x16_sub(t, i8x16_splat(16))))
}
/// The lanes `how` keeps, as a mask.
#[inline(always)]
fn kept(how: Put) -> v128 {
    match how {
        Put::All => u64x2_splat(u64::MAX),
        Put::Element(s) if s < 3 => u64x2((1 << (8 << s)) - 1, 0),
        _ => u64x2(u64::MAX, 0),
    }
}

/// The registers in the block, for lanes.rs: its operations are the intrinsics of their names. Its memory is at
/// the address of a structure's base (checked).
pub(crate) struct Regs<'a>(pub &'a mut Cpu, pub u64);

impl Lanes for Regs<'_> {
    type V = v128;
    #[inline(always)]
    fn reg(&mut self, r: usize) -> v128 {
        unsafe { vq(self.0, r) }
    }
    #[inline(always)]
    fn splat(&mut self, size: u32, v: u64) -> v128 {
        match size {
            0 => u8x16_splat(v as u8),
            1 => u16x8_splat(v as u16),
            2 => u32x4_splat(v as u32),
            _ => u64x2_splat(v),
        }
    }
    #[inline(always)]
    fn dup(&mut self, r: usize, size: u32, index: u32) -> v128 {
        let v = unsafe { ge(self.0, r, size, index) };
        self.splat(size, v)
    }
    #[inline(always)]
    fn un(&mut self, op: Op, size: u32, a: v128) -> v128 {
        match op {
            Op::Not => v128_not(a),
            Op::Abs => by_size!(size, i8x16_abs, i16x8_abs, i32x4_abs, i64x2_abs, a),
            Op::Neg => by_size!(size, i8x16_neg, i16x8_neg, i32x4_neg, i64x2_neg, a),
            Op::Popcnt => i8x16_popcnt(a),
            Op::ExtendLowS => widen(a, size, true, false),
            Op::ExtendHighS => widen(a, size, true, true),
            Op::ExtendLowU => widen(a, size, false, false),
            Op::ExtendHighU => widen(a, size, false, true),
            Op::PairwiseS if size == 0 => i16x8_extadd_pairwise_i8x16(a),
            Op::PairwiseS => i32x4_extadd_pairwise_i16x8(a),
            Op::PairwiseU if size == 0 => u16x8_extadd_pairwise_u8x16(a),
            Op::PairwiseU => u32x4_extadd_pairwise_u16x8(a),
            Op::FAbs => by_float!(size, f32x4_abs, f64x2_abs, a),
            Op::FNeg => by_float!(size, f32x4_neg, f64x2_neg, a),
            Op::FSqrt => by_float!(size, f32x4_sqrt, f64x2_sqrt, a),
            Op::FCeil => by_float!(size, f32x4_ceil, f64x2_ceil, a),
            Op::FFloor => by_float!(size, f32x4_floor, f64x2_floor, a),
            Op::FTrunc => by_float!(size, f32x4_trunc, f64x2_trunc, a),
            Op::FNearest => by_float!(size, f32x4_nearest, f64x2_nearest, a),
            // Rust's conversions saturate and give zero for a NaN, as WebAssembly's.
            Op::TruncS if size == 2 => i32x4_trunc_sat_f32x4(a),
            Op::TruncS => lanes64(a, |x| f64::from_bits(x) as i64 as u64),
            Op::TruncU if size == 2 => u32x4_trunc_sat_f32x4(a),
            Op::TruncU => lanes64(a, |x| f64::from_bits(x) as u64),
            Op::ConvertS if size == 2 => f32x4_convert_i32x4(a),
            Op::ConvertS => lanes64(a, |x| (x as i64 as f64).to_bits()),
            Op::ConvertU if size == 2 => f32x4_convert_u32x4(a),
            Op::ConvertU => lanes64(a, |x| (x as f64).to_bits()),
            Op::Demote => f32x4_demote_f64x2_zero(a),
            Op::Promote => f64x2_promote_low_f32x4(a),
            _ => unreachable(),
        }
    }
    #[inline(always)]
    fn bin(&mut self, op: Op, size: u32, a: v128, b: v128) -> v128 {
        match op {
            Op::And => v128_and(a, b),
            Op::AndNot => v128_andnot(a, b),
            Op::Or => v128_or(a, b),
            Op::Xor => v128_xor(a, b),
            Op::Swizzle => i8x16_swizzle(a, b),
            Op::Add => by_size!(size, i8x16_add, i16x8_add, i32x4_add, i64x2_add, a, b),
            Op::Sub => by_size!(size, i8x16_sub, i16x8_sub, i32x4_sub, i64x2_sub, a, b),
            // (Of bytes there is none: lanes.rs makes them of halfwords.)
            Op::Mul => by_size!(size, i16x8_mul, i16x8_mul, i32x4_mul, i64x2_mul, a, b),
            Op::Eq => by_size!(size, i8x16_eq, i16x8_eq, i32x4_eq, i64x2_eq, a, b),
            Op::Ne => by_size!(size, i8x16_ne, i16x8_ne, i32x4_ne, i64x2_ne, a, b),
            Op::LtS => by_size!(size, i8x16_lt, i16x8_lt, i32x4_lt, i64x2_lt, a, b),
            Op::GtS => by_size!(size, i8x16_gt, i16x8_gt, i32x4_gt, i64x2_gt, a, b),
            Op::LeS => by_size!(size, i8x16_le, i16x8_le, i32x4_le, i64x2_le, a, b),
            Op::GeS => by_size!(size, i8x16_ge, i16x8_ge, i32x4_ge, i64x2_ge, a, b),
            // Unsigned, of 8 to 32 bits (lanes.rs flips the signs of 64).
            Op::LtU => by_size!(size, u8x16_lt, u16x8_lt, u32x4_lt, u32x4_lt, a, b),
            Op::GtU => by_size!(size, u8x16_gt, u16x8_gt, u32x4_gt, u32x4_gt, a, b),
            Op::GeU => by_size!(size, u8x16_ge, u16x8_ge, u32x4_ge, u32x4_ge, a, b),
            Op::MinS => by_size!(size, i8x16_min, i16x8_min, i32x4_min, i32x4_min, a, b),
            Op::MinU => by_size!(size, u8x16_min, u16x8_min, u32x4_min, u32x4_min, a, b),
            Op::MaxS => by_size!(size, i8x16_max, i16x8_max, i32x4_max, i32x4_max, a, b),
            Op::MaxU => by_size!(size, u8x16_max, u16x8_max, u32x4_max, u32x4_max, a, b),
            Op::AddSatS if size == 0 => i8x16_add_sat(a, b),
            Op::AddSatS => i16x8_add_sat(a, b),
            Op::AddSatU if size == 0 => u8x16_add_sat(a, b),
            Op::AddSatU => u16x8_add_sat(a, b),
            Op::SubSatS if size == 0 => i8x16_sub_sat(a, b),
            Op::SubSatS => i16x8_sub_sat(a, b),
            Op::SubSatU if size == 0 => u8x16_sub_sat(a, b),
            Op::SubSatU => u16x8_sub_sat(a, b),
            Op::AvgrU if size == 0 => u8x16_avgr(a, b),
            Op::AvgrU => u16x8_avgr(a, b),
            Op::Q15mulr => i16x8_q15mulr_sat(a, b),
            Op::ExtmulLowS => extmul(a, b, size, true, false),
            Op::ExtmulHighS => extmul(a, b, size, true, true),
            Op::ExtmulLowU => extmul(a, b, size, false, false),
            Op::ExtmulHighU => extmul(a, b, size, false, true),
            Op::NarrowS if size == 0 => i8x16_narrow_i16x8(a, b),
            Op::NarrowS => i16x8_narrow_i32x4(a, b),
            Op::NarrowU if size == 0 => u8x16_narrow_i16x8(a, b),
            Op::NarrowU => u16x8_narrow_i32x4(a, b),
            Op::FAdd => by_float!(size, f32x4_add, f64x2_add, a, b),
            Op::FSub => by_float!(size, f32x4_sub, f64x2_sub, a, b),
            Op::FMul => by_float!(size, f32x4_mul, f64x2_mul, a, b),
            Op::FDiv => by_float!(size, f32x4_div, f64x2_div, a, b),
            Op::FMin => by_float!(size, f32x4_min, f64x2_min, a, b),
            Op::FMax => by_float!(size, f32x4_max, f64x2_max, a, b),
            Op::FEq => by_float!(size, f32x4_eq, f64x2_eq, a, b),
            Op::FLt => by_float!(size, f32x4_lt, f64x2_lt, a, b),
            Op::FGt => by_float!(size, f32x4_gt, f64x2_gt, a, b),
            Op::FLe => by_float!(size, f32x4_le, f64x2_le, a, b),
            Op::FGe => by_float!(size, f32x4_ge, f64x2_ge, a, b),
            _ => unreachable(),
        }
    }
    #[inline(always)]
    fn tri(&mut self, op: Op, _: u32, a: v128, b: v128, c: v128) -> v128 {
        // Never Madd: fused() is false here.
        match op {
            Op::Bitselect => v128_bitselect(a, b, c),
            _ => unreachable(),
        }
    }
    #[inline(always)]
    fn shift(&mut self, op: Op, size: u32, a: v128, by: u32) -> v128 {
        match op {
            Op::Shl => by_size!(size, i8x16_shl, i16x8_shl, i32x4_shl, i64x2_shl, a, by),
            Op::ShrS => by_size!(size, i8x16_shr, i16x8_shr, i32x4_shr, i64x2_shr, a, by),
            _ => by_size!(size, u8x16_shr, u16x8_shr, u32x4_shr, u64x2_shr, a, by),
        }
    }
    #[inline(always)]
    fn shuffle(&mut self, a: v128, b: v128, t: [u8; 16]) -> v128 {
        shuffle(a, b, unsafe { v128_load(t.as_ptr() as *const v128) })
    }
    #[inline(always)]
    fn pattern(&mut self, a: v128, b: v128, p: Bytes) -> v128 {
        shuffle(a, b, p.indices())
    }
    #[inline(always)]
    fn qc(&mut self, x: v128, y: v128, lanes: Put) {
        if v128_any_true(v128_and(v128_xor(x, y), kept(lanes))) {
            self.0.fpsr |= QC;
        }
    }
    #[inline(always)]
    fn fused(&self) -> bool {
        false
    }
    #[inline(always)]
    fn put(&mut self, d: usize, v: v128, how: Put, nan: Option<bool>) -> bool {
        if let Some(double) = nan {
            let ne = if double { f64x2_ne(v, v) } else { f32x4_ne(v, v) };
            if v128_any_true(v128_and(ne, kept(how))) {
                return false;
            }
        }
        unsafe {
            let r = match how {
                Put::All => v,
                Put::High => i64x2_shuffle::<0, 2>(vq(self.0, d), v),
                _ => v128_and(v, kept(how)),
            };
            v128_store(self.0.v.as_mut_ptr().add(d & 31) as *mut v128, r)
        }
        true
    }
    #[inline(always)]
    fn load(&mut self, at: u32, size: u32) -> v128 {
        let a = self.1 + at as u64;
        unsafe {
            if size == 4 {
                v128_load(a as usize as *const v128)
            } else {
                u64x2(rd64(a), 0)
            }
        }
    }
    #[inline(always)]
    fn load_splat(&mut self, at: u32, size: u32) -> v128 {
        let v = unsafe { load(self.1 + at as u64, size) };
        self.splat(size, v)
    }
    #[inline(always)]
    fn load_lane(&mut self, v: v128, at: u32, size: u32, lane: u32) -> v128 {
        let mut b: [u8; 16] = unsafe { core::mem::transmute(v) };
        unsafe { core::ptr::copy_nonoverlapping((self.1 + at as u64) as usize as *const u8, b.as_mut_ptr().add((lane << size) as usize), 1 << size) };
        unsafe { core::mem::transmute(b) }
    }
    #[inline(always)]
    fn store(&mut self, v: v128, at: u32, size: u32, lane: u32) {
        let b: [u8; 16] = unsafe { core::mem::transmute(v) };
        unsafe { core::ptr::copy_nonoverlapping(b.as_ptr().add((lane << size) as usize), (self.1 + at as u64) as usize as *mut u8, 1 << size) };
    }
}

/// What lanes.rs makes of the instruction first: undefined, or done on whole registers.
macro_rules! on_whole {
    ($f:ident, $cpu:expr, $insn:expr, $pc:expr) => {
        match lanes::$f(&mut Regs($cpu, 0), $insn) {
            None => return undefined($cpu, $pc),
            Some(true) => return $pc + 4,
            Some(false) => {}
        }
    };
}

// --- integer, three registers of one size -------------------------------------------------------------------

/// The three-register forms of one element size, vector and scalar (Advanced SIMD three same). Element by element:
/// the saturating additions and subtractions of 32 and 64 bits, the shifts by a register (rounding, saturating),
/// PMUL, SQDMULH and SQRDMULH; the floating point (opcodes 24 and up) is fp_three_same().
pub unsafe fn three_same(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(three_same, cpu, insn, pc);
    let q = bit(insn, 30);
    let u = bit(insn, 29);
    let scalar = bit(insn, 28);
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 11) & 31;
    let (n, m, d) = (rn(insn), rm(insn), rd(insn));
    if opcode >= 24 {
        return fp_three_same(cpu, insn, pc);
    }
    let bits = 8u32 << size;
    let count = if scalar { 1 } else { (if q { 16 } else { 8 }) >> size };
    let sign = !u || opcode == 22;
    let mut out = [0u64; 16];
    let mut i = 0;
    while i < count {
        let x = el(cpu, n, size, i, sign);
        let y = el(cpu, m, size, i, sign);
        out[i as usize] = match opcode {
            // SQADD, UQADD; SQSUB, UQSUB.
            1 => sat(cpu, x + y, bits, sign),
            5 => sat(cpu, x - y, bits, sign),
            // SSHL, USHL; SQSHL, UQSHL; SRSHL, URSHL; SQRSHL, UQRSHL: by the signed low byte of the other element.
            8..=11 => {
                let by = ge(cpu, m, size, i) as u8 as i8 as i32;
                shift(cpu, x, by, bits, opcode >= 10, if opcode & 1 != 0 { Some(sign) } else { None })
            }
            // PMUL: the low byte of the polynomial product.
            19 => clmul32(x as u32, y as u32),
            // SQDMULH, SQRDMULH: the high half of twice the product.
            _ => sat(cpu, (2 * x * y + if u { 1 << (bits - 1) } else { 0 }) >> bits, bits, true),
        };
        i += 1;
    }
    set_elements(cpu, d, size, count, &out);
    pc + 4
}

// --- floating point, by element -----------------------------------------------------------------------------

/// Of two elements (and the destination's, for the multiply-adds).
#[inline(never)]
fn fp_element(op: u32, double: bool, x: u64, y: u64, acc: u64) -> u64 {
    match op {
        F_MLA => mul_add(double, acc, x, y),
        F_MLS => mul_add(double, acc, x ^ sign(double), y),
        _ => arith(op, double, x, y),
    }
}

/// The floating-point three-register forms, vector and scalar (opcodes 24 to 31 of Advanced SIMD three same), element
/// by element: where an operation gave a NaN, the multiply-adds, FRECPS and FRSQRTS.
unsafe fn fp_three_same(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let Some((op, pairwise)) = lanes::fp3(insn) else { return undefined(cpu, pc) };
    let q = bit(insn, 30);
    let scalar = bit(insn, 28);
    let double = bit(insn, 22);
    let (n, m, d) = (rn(insn), rm(insn), rd(insn));
    let size = 2 + double as u32;
    let count = if scalar { 1 } else { (if q { 16 } else { 8 }) >> size };
    let mut out = [0u64; 16];
    let mut i = 0;
    while i < count {
        out[i as usize] = if pairwise {
            let at = |k: u32| if k < count { ge(cpu, n, size, k) } else { ge(cpu, m, size, k - count) };
            arith(op, double, at(2 * i), at(2 * i + 1))
        } else {
            fp_element(op, double, ge(cpu, n, size, i), ge(cpu, m, size, i), ge(cpu, d, size, i))
        };
        i += 1;
    }
    set_elements(cpu, d, size, count, &out);
    pc + 4
}

// --- two registers ------------------------------------------------------------------------------------------

/// The two-register forms, vector and scalar (Advanced SIMD two-register misc, and its scalar form), element by
/// element: RBIT, CLS, CLZ, SUQADD, USQADD, SQABS, SQNEG, the pairwise additions of words that widen, the saturating
/// narrowing of doublewords; the floating point is fp_two_misc().
pub unsafe fn two_misc(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(two_misc, cpu, insn, pc);
    let q = bit(insn, 30);
    let u = bit(insn, 29);
    let scalar = bit(insn, 28);
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 31;
    let (n, d) = (rn(insn), rd(insn));
    if matches!(opcode, 12..=15 | 22..=31) {
        return fp_two_misc(cpu, insn, pc);
    }
    let mut out = [0u64; 16];
    if opcode == 5 {
        // RBIT, of bytes.
        let mut i = 0;
        while i < if q { 16 } else { 8 } {
            out[i as usize] = (ge(cpu, n, 0, i) as u8).reverse_bits() as u64;
            i += 1;
        }
        set_elements(cpu, d, 0, if q { 16 } else { 8 }, &out);
        return pc + 4;
    }
    let bits = 8u32 << size;
    let count = if scalar { 1 } else { (if q { 16 } else { 8 }) >> size };
    match opcode {
        // SADDLP, UADDLP (2): adjacent elements added into one of twice the width; SADALP, UADALP (6) add that to
        // the destination.
        2 | 6 => {
            let mut i = 0;
            while i < count / 2 {
                let acc = if opcode == 6 { ge(cpu, d, size + 1, i) } else { 0 };
                out[i as usize] = acc.wrapping_add((el(cpu, n, size, 2 * i, !u) + el(cpu, n, size, 2 * i + 1, !u)) as u64);
                i += 1;
            }
            set_elements(cpu, d, size + 1, count / 2, &out);
        }
        // SQXTUN (18), SQXTN, UQXTN (20): elements of twice the width, saturated to the narrow ones.
        18 | 20 => {
            let count = if scalar { 1 } else { 8 >> size };
            let mut i = 0;
            while i < count {
                let x = el(cpu, n, size + 1, i, opcode == 18 || !u);
                out[i as usize] = sat(cpu, x, bits, opcode == 20 && !u);
                i += 1;
            }
            if scalar {
                set_elements(cpu, d, size, 1, &out)
            } else {
                set_narrow(cpu, d, size, q, &out)
            }
        }
        _ => {
            let mut i = 0;
            while i < count {
                let x = el(cpu, n, size, i, true);
                out[i as usize] = match opcode {
                    // SUQADD: an unsigned element added to the signed destination; USQADD: a signed one to the
                    // unsigned destination.
                    3 => sat(cpu, el(cpu, d, size, i, !u) + el(cpu, n, size, i, u), bits, !u),
                    // CLS, CLZ.
                    4 if u => (ge(cpu, n, size, i).leading_zeros() - (64 - bits)) as u64,
                    4 => ((if x < 0 { !x } else { x }) as u64).leading_zeros() as u64 - (64 - bits) as u64 - 1,
                    // SQABS, SQNEG.
                    _ if u => sat(cpu, -x, bits, true),
                    _ => sat(cpu, x.abs(), bits, true),
                };
                i += 1;
            }
            set_elements(cpu, d, size, count, &out);
        }
    }
    pc + 4
}

/// The floating-point two-register forms (fp of two_misc()), element by element: the conversions between precisions
/// but FCVTN and FCVTL of doubles and singles, and those where WebAssembly gave a NaN; FRINTA, FCVTAS, FCVTAU and
/// the estimates.
unsafe fn fp_two_misc(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let q = bit(insn, 30);
    let u = bit(insn, 29);
    let scalar = bit(insn, 28);
    let double = bit(insn, 22);
    let opcode = (insn >> 12) & 31;
    let (n, d) = (rn(insn), rd(insn));
    let mut out = [0u64; 16];
    // Between precisions: FCVTN, FCVTN2 (single to half, double to single), FCVTXN (double to single rounding to
    // odd), FCVTL, FCVTL2 (half to single, single to double).
    if (opcode == 22 || (opcode == 23 && !u && !scalar)) && !bit(insn, 23) {
        // Of the precisions (float.rs convert()), which are also the log2 of their bytes.
        let (wide, narrow) = if double { (3, 2) } else { (2, 1) };
        if opcode == 22 {
            let count = if scalar { 1 } else { 8 >> narrow };
            let mut i = 0;
            while i < count {
                out[i as usize] = convert(ge(cpu, n, wide, i), wide, narrow, u);
                i += 1;
            }
            if scalar {
                set_elements(cpu, d, narrow, 1, &out)
            } else {
                set_narrow(cpu, d, narrow, q, &out)
            }
        } else {
            let count = 8 >> narrow;
            let mut i = 0;
            while i < count {
                out[i as usize] = convert(ge(cpu, n, narrow, if q { count + i } else { i }), narrow, wide, false);
                i += 1;
            }
            set_elements(cpu, d, wide, count, &out);
        }
        return pc + 4;
    }
    let Some(op) = lanes::fp2(insn) else { return undefined(cpu, pc) };
    let size = 2 + double as u32;
    let bits = 8 << size;
    let count = if scalar { 1 } else { (if q { 16 } else { 8 }) >> size };
    let mut i = 0;
    while i < count {
        let x = ge(cpu, n, size, i);
        out[i as usize] = match op {
            Fp2::Round(mode) => round(double, x, mode),
            Fp2::ToInt(mode) => to_int(double, x, mode, u, bits, 0),
            Fp2::URecip => unsigned_estimate(x, u),
            Fp2::Recip(kind) => estimate(kind, double, x),
            // FSQRT (the rest are lanes.rs's).
            _ => sqrt(double, x),
        };
        i += 1;
    }
    set_elements(cpu, d, size, count, &out);
    pc + 4
}

// --- across, pairwise ---------------------------------------------------------------------------------------

/// SADDLV, UADDLV, ADDV, SMAXV, UMAXV, SMINV, UMINV, and FMAXNMV, FMINNMV, FMAXV, FMINV: one element from all of a
/// vector's. Element by element where WebAssembly's operations gave a NaN: of four singles, in pairs and then the
/// two results (Reduce()).
pub unsafe fn across(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(across, cpu, insn, pc);
    let op = match ((insn >> 12) & 31, (insn >> 23) & 1) {
        (12, 0) => F_MAXNM,
        (12, _) => F_MINNM,
        (_, 0) => F_MAX,
        _ => F_MIN,
    };
    let n = rn(insn);
    let e = |i: u32| ge(cpu, n, 2, i);
    let mut out = [0u64; 16];
    out[0] = arith(op, false, arith(op, false, e(0), e(1)), arith(op, false, e(2), e(3)));
    set_elements(cpu, rd(insn), 2, 1, &out);
    pc + 4
}

/// ADDP of the two 64-bit elements of a vector into a scalar; FADDP, FMAXP, FMINP, FMAXNMP, FMINNMP of two singles
/// or doubles. Element by element where WebAssembly's operations gave a NaN.
pub unsafe fn scalar_pair(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(scalar_pair, cpu, insn, pc);
    let size = (insn >> 22) & 3;
    let op = match ((insn >> 12) & 31, size >> 1) {
        (12, 0) => F_MAXNM,
        (12, _) => F_MINNM,
        (13, _) => F_ADD,
        (_, 0) => F_MAX,
        _ => F_MIN,
    };
    let double = size & 1 != 0;
    let e = 2 + double as u32;
    let n = rn(insn);
    let mut out = [0u64; 16];
    out[0] = arith(op, double, ge(cpu, n, e, 0), ge(cpu, n, e, 1));
    set_elements(cpu, rd(insn), e, 1, &out);
    pc + 4
}

// --- three registers of different sizes ---------------------------------------------------------------------

/// The three-register forms that widen or narrow, vector and scalar (Advanced SIMD three different), element by
/// element: the saturating doubling multiplications (accumulating) and PMULL.
pub unsafe fn three_diff(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    if (insn >> 12) & 15 == 14 && (insn >> 22) & 3 == 3 && !bit(insn, 29) && !bit(insn, 28) {
        // PMULL, PMULL2 of 64 bits: one 128-bit product.
        let half = bit(insn, 30) as usize;
        let (lo, hi) = clmul(vget(cpu, rn(insn))[half], vget(cpu, rm(insn))[half]);
        vset(cpu, rd(insn), lo, hi);
        return pc + 4;
    }
    on_whole!(three_diff, cpu, insn, pc);
    let q = bit(insn, 30);
    let scalar = bit(insn, 28);
    let size = (insn >> 22) & 3;
    let opcode = (insn >> 12) & 15;
    let (n, m, d) = (rn(insn), rm(insn), rd(insn));
    // SQDMLAL, SQDMLSL, SQDMULL (vector and scalar), and PMULL of bytes.
    let bits = 8u32 << size;
    let half = if scalar { 1 } else { 8 >> size };
    let base = if q && !scalar { half } else { 0 };
    let mut out = [0u64; 16];
    let mut i = 0;
    while i < half {
        let x = el(cpu, n, size, base + i, opcode != 14);
        let y = el(cpu, m, size, base + i, opcode != 14);
        out[i as usize] = if opcode == 14 {
            clmul32(x as u32, y as u32)
        } else {
            // Twice the product saturated, then the sum saturated.
            let p = sat(cpu, 2 * x * y, 2 * bits, true) as i64 as i128;
            let acc = el(cpu, d, size + 1, i, true);
            match opcode {
                9 => sat(cpu, acc + p, 2 * bits, true),
                11 => sat(cpu, acc - p, 2 * bits, true),
                _ => p as u64,
            }
        };
        i += 1;
    }
    set_elements(cpu, d, size + 1, half, &out);
    pc + 4
}

// --- shifts by an immediate ---------------------------------------------------------------------------------

/// The shifts by an immediate, vector and scalar, element by element: the saturating ones (left; right and
/// narrowing, but those of vectors of bytes and halfwords) and the narrowing ones of scalars.
pub unsafe fn shift_imm(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(shift_imm, cpu, insn, pc);
    let q = bit(insn, 30);
    let u = bit(insn, 29);
    let scalar = bit(insn, 28);
    let immh = (insn >> 19) & 15;
    let immhb = (insn >> 16) & 0x7f;
    let opcode = (insn >> 11) & 31;
    let (n, d) = (rn(insn), rd(insn));
    let size = 31 - immh.leading_zeros();
    let bits = 8u32 << size;
    let mut out = [0u64; 16];
    if matches!(opcode, 16..=19) {
        // SHRN, RSHRN; SQSHRUN, SQRSHRUN (signed to unsigned); SQSHRN, SQRSHRN, UQSHRN, UQRSHRN: elements of twice
        // the width shifted right, narrowed.
        let right = 2 * bits - immhb;
        let count = if scalar { 1 } else { 8 >> size };
        let source_signed = if opcode < 18 { u } else { !u };
        let saturate = if opcode < 18 { if u { Some(false) } else { None } } else { Some(!u) };
        let mut i = 0;
        while i < count {
            let x = el(cpu, n, size + 1, i, source_signed);
            out[i as usize] = shift(cpu, x, -(right as i32), bits, opcode & 1 != 0, saturate);
            i += 1;
        }
        if scalar {
            set_elements(cpu, d, size, 1, &out)
        } else {
            set_narrow(cpu, d, size, q, &out)
        }
        return pc + 4;
    }
    // SQSHLU (12: signed to unsigned), SQSHL, UQSHL (14).
    let left = immhb - bits;
    let count = if scalar { 1 } else { (if q { 16 } else { 8 }) >> size };
    let mut i = 0;
    while i < count {
        let x = el(cpu, n, size, i, !u || opcode == 12);
        out[i as usize] = shift(cpu, x, left as i32, bits, false, Some(opcode == 14 && !u));
        i += 1;
    }
    set_elements(cpu, d, size, count, &out);
    pc + 4
}

// --- by element ---------------------------------------------------------------------------------------------

/// The forms with one element of the second operand for all of the first's, vector and scalar (Advanced SIMD
/// vector x indexed element, and scalar), element by element: FMUL, FMULX where WebAssembly gave a NaN, FMLA and
/// FMLS; the saturating doubling multiplications (long, accumulating), SQDMULH, SQRDMULH.
pub unsafe fn indexed(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(indexed, cpu, insn, pc);
    let q = bit(insn, 30);
    let u = bit(insn, 29);
    let scalar = bit(insn, 28);
    let size = (insn >> 22) & 3;
    let (l, mm, h) = ((insn >> 21) & 1, (insn >> 20) & 1, (insn >> 11) & 1);
    let opcode = (insn >> 12) & 15;
    let (n, d) = (rn(insn), rd(insn));
    let mut out = [0u64; 16];
    if matches!(opcode, 1 | 5 | 9) {
        let double = size & 1 != 0;
        let index = if double { h } else { (h << 1) | l };
        let m = ((mm << 4) | ((insn >> 16) & 15)) as usize;
        let e = 2 + double as u32;
        let y = ge(cpu, m, e, index);
        let op = match opcode {
            1 => F_MLA,
            5 => F_MLS,
            _ if u => F_MULX,
            _ => F_MUL,
        };
        let count = if scalar { 1 } else { (if q { 16 } else { 8 }) >> e };
        let mut i = 0;
        while i < count {
            out[i as usize] = fp_element(op, double, ge(cpu, n, e, i), y, ge(cpu, d, e, i));
            i += 1;
        }
        set_elements(cpu, d, e, count, &out);
        return pc + 4;
    }
    let (index, m) = if size == 1 { ((h << 2) | (l << 1) | mm, ((insn >> 16) & 15) as usize) } else { ((h << 1) | l, ((insn >> 16) & 31) as usize) };
    let bits = 8u32 << size;
    let y = el(cpu, m, size, index, true);
    if matches!(opcode, 3 | 7 | 11) {
        // SQDMLAL, SQDMLSL, SQDMULL.
        let half = if scalar { 1 } else { 8 >> size };
        let base = if q && !scalar { half } else { 0 };
        let mut i = 0;
        while i < half {
            let p = sat(cpu, 2 * el(cpu, n, size, base + i, true) * y, 2 * bits, true) as i64 as i128;
            let acc = el(cpu, d, size + 1, i, true);
            out[i as usize] = match opcode {
                3 => sat(cpu, acc + p, 2 * bits, true),
                7 => sat(cpu, acc - p, 2 * bits, true),
                _ => p as u64,
            };
            i += 1;
        }
        set_elements(cpu, d, size + 1, half, &out);
        return pc + 4;
    }
    // SQDMULH, SQRDMULH.
    let count = if scalar { 1 } else { (if q { 16 } else { 8 }) >> size };
    let mut i = 0;
    while i < count {
        let x = el(cpu, n, size, i, true);
        out[i as usize] = sat(cpu, (2 * x * y + if opcode == 13 { 1 << (bits - 1) } else { 0 }) >> bits, bits, true);
        i += 1;
    }
    set_elements(cpu, d, size, count, &out);
    pc + 4
}

/// DUP (element) into a scalar: one element of V[n], the rest of V[d] zero.
pub unsafe fn scalar_copy(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(scalar_copy, cpu, insn, pc);
    pc + 4
}

// --- loads and stores of structures -------------------------------------------------------------------------

/// X[n] += what the post-indexed forms add: the bytes accessed, or X[m].
#[inline(never)]
fn post_index(cpu: &mut Cpu, insn: u32, total: u32) {
    let (n, m) = (rn(insn), rm(insn));
    let by = if m == 31 { total as u64 } else { cpu.xsp(m) };
    cpu.set_xsp(n, cpu.xsp(n).wrapping_add(by));
}

/// LD1..LD4 and ST1..ST4 of multiple structures (lanes.rs multi()); `post`: the forms that then add to the base.
pub unsafe fn ldst_multi(cpu: &mut Cpu, insn: u32, pc: u64, post: bool) -> u64 {
    let Some((selem, rpt, total)) = lanes::multiple(insn) else { return undefined(cpu, pc) };
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, total as u64) {
        return fault(cpu, pc);
    }
    lanes::multi(&mut Regs(cpu, a), insn, selem, rpt);
    if post {
        post_index(cpu, insn, total);
    }
    pc + 4
}

/// LD1..LD4 and ST1..ST4 of a single structure, LD1R..LD4R (lanes.rs one()).
pub unsafe fn ldst_single(cpu: &mut Cpu, insn: u32, pc: u64, post: bool) -> u64 {
    let Some((selem, scale, lane, total)) = lanes::single(insn) else { return undefined(cpu, pc) };
    let a = cpu.xsp(rn(insn));
    if !inside(cpu, a, total as u64) {
        return fault(cpu, pc);
    }
    lanes::one(&mut Regs(cpu, a), insn, selem, scale, lane);
    if post {
        post_index(cpu, insn, total);
    }
    pc + 4
}

// --- permutations and tables --------------------------------------------------------------------------------

/// UZP, TRN, ZIP; EXT (lanes.rs).
pub unsafe fn permute(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    on_whole!(permute, cpu, insn, pc);
    pc + 4
}

/// TBL and TBX (lanes.rs).
pub fn tbl(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    lanes::tbl(&mut Regs(cpu, 0), insn);
    pc + 4
}
