//! Scalar floating point, the FP/SIMD register forms of the loads and stores, and the Advanced SIMD copies and
//! immediates: what programs that do no arithmetic in vectors still execute all the time (a variadic function's
//! prologue saves q0..q7; memset fills from a vector register). The rest of Advanced SIMD is in simd.rs.
//!
//! The arithmetic of an element is float.rs: NaNs propagate as the architecture has it, the rounding mode is to
//! nearest, and the exception flags of FPSR are not set (docs/arm64-jit.md lists the departures).

use crate::cpu::*;
use crate::float::*;
use crate::interp::{bit, extend, fault, rd, rm, rn, sext, undefined};
use crate::mem::*;
use core::arch::wasm32::*;

// --- registers ----------------------------------------------------------------------------------------------

#[inline(always)]
pub(crate) fn vget(cpu: &Cpu, r: usize) -> [u64; 2] {
    unsafe { *cpu.v.get_unchecked(r & 31) }
}
#[inline(always)]
pub(crate) fn vset(cpu: &mut Cpu, r: usize, lo: u64, hi: u64) {
    unsafe { *cpu.v.get_unchecked_mut(r & 31) = [lo, hi] }
}
#[inline(always)]
pub(crate) fn get_d(cpu: &Cpu, r: usize) -> f64 {
    f64::from_bits(vget(cpu, r)[0])
}
#[inline(always)]
pub(crate) fn get_s(cpu: &Cpu, r: usize) -> f32 {
    f32::from_bits(vget(cpu, r)[0] as u32)
}

/// Element `i` of 1 << size bytes of V[r], unsigned.
#[inline(always)]
pub(crate) unsafe fn get_e(cpu: &Cpu, r: usize, size: u32, i: u32) -> u64 {
    let p = (cpu.v.as_ptr() as *const u8).add((r & 31) * 16 + ((i as usize) << size));
    match size {
        0 => *p as u64,
        1 => (p as *const u16).read_unaligned() as u64,
        2 => (p as *const u32).read_unaligned() as u64,
        _ => (p as *const u64).read_unaligned(),
    }
}
#[inline(always)]
pub(crate) unsafe fn set_e(cpu: &mut Cpu, r: usize, size: u32, i: u32, v: u64) {
    let p = (cpu.v.as_mut_ptr() as *mut u8).add((r & 31) * 16 + ((i as usize) << size));
    match size {
        0 => *p = v as u8,
        1 => (p as *mut u16).write_unaligned(v as u16),
        2 => (p as *mut u32).write_unaligned(v as u32),
        _ => (p as *mut u64).write_unaligned(v),
    }
}

/// `v`, of `bits` bits, repeated through 64.
#[inline(always)]
fn rep(v: u64, bits: u32) -> u64 {
    let mut out = 0;
    let mut i = 0;
    while i < 64 {
        out |= v << i;
        i += bits;
    }
    out
}

// --- loads and stores ---------------------------------------------------------------------------------------

/// log2 of the bytes a single-register form accesses, or None for an unallocated size:opc.
#[inline(always)]
fn fp_scale(insn: u32) -> Option<u32> {
    let size = insn >> 30;
    if bit(insn, 23) {
        if size == 0 {
            Some(4)
        } else {
            None
        }
    } else {
        Some(size)
    }
}

/// V[r] from 1 << scale bytes at `a`; the rest of the register becomes zero.
#[inline(always)]
unsafe fn load_v(cpu: &mut Cpu, r: usize, a: u64, scale: u32) {
    let (lo, hi) = match scale {
        0 => (rd8(a) as u64, 0),
        1 => (rd16(a) as u64, 0),
        2 => (rd32(a) as u64, 0),
        3 => (rd64(a), 0),
        _ => (rd64(a), rd64(a + 8)),
    };
    vset(cpu, r, lo, hi)
}

#[inline(always)]
unsafe fn store_v(cpu: &Cpu, r: usize, a: u64, scale: u32) {
    let [lo, hi] = vget(cpu, r);
    match scale {
        0 => wr8(a, lo as u8),
        1 => wr16(a, lo as u16),
        2 => wr32(a, lo as u32),
        3 => wr64(a, lo),
        _ => {
            wr64(a, lo);
            wr64(a + 8, hi)
        }
    }
}

#[inline(always)]
unsafe fn ldst_v(cpu: &mut Cpu, insn: u32, a: u64, scale: u32) {
    if bit(insn, 22) {
        load_v(cpu, rd(insn), a, scale)
    } else {
        store_v(cpu, rd(insn), a, scale)
    }
}

#[inline(always)]
pub unsafe fn ldst_imm9_fp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let mode = (insn >> 10) & 3; // 0 unscaled, 1 post-index, 3 pre-index
    let scale = match fp_scale(insn) {
        Some(scale) if mode != 2 => scale,
        _ => return undefined(cpu, pc),
    };
    let n = rn(insn);
    let off = sext((insn >> 12) & 0x1ff, 9) as u64;
    let base = cpu.xsp(n);
    let a = if mode == 1 { base } else { base.wrapping_add(off) };
    if !inside(cpu, a, 1 << scale) {
        return fault(cpu, pc);
    }
    ldst_v(cpu, insn, a, scale);
    if mode & 1 != 0 {
        cpu.set_xsp(n, base.wrapping_add(off));
    }
    pc + 4
}

#[inline(always)]
pub unsafe fn ldst_uimm_fp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let scale = match fp_scale(insn) {
        Some(scale) => scale,
        None => return undefined(cpu, pc),
    };
    let a = cpu.xsp(rn(insn)).wrapping_add((((insn >> 10) & 0xfff) as u64) << scale);
    if !inside(cpu, a, 1 << scale) {
        return fault(cpu, pc);
    }
    ldst_v(cpu, insn, a, scale);
    pc + 4
}

pub unsafe fn ldst_reg_fp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let scale = match fp_scale(insn) {
        Some(scale) if bit(insn, 14) => scale,
        _ => return undefined(cpu, pc),
    };
    let off = extend(cpu.xr(rm(insn)), (insn >> 13) & 7, if bit(insn, 12) { scale } else { 0 });
    let a = cpu.xsp(rn(insn)).wrapping_add(off);
    if !inside(cpu, a, 1 << scale) {
        return fault(cpu, pc);
    }
    ldst_v(cpu, insn, a, scale);
    pc + 4
}

pub unsafe fn ldr_lit_fp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let opc = insn >> 30;
    if opc == 3 {
        return undefined(cpu, pc);
    }
    let a = pc.wrapping_add((sext((insn >> 5) & 0x7ffff, 19) << 2) as u64);
    if !inside(cpu, a, 4 << opc) {
        return fault(cpu, pc);
    }
    load_v(cpu, rd(insn), a, 2 + opc);
    pc + 4
}

#[inline(always)]
pub unsafe fn ldstp_fp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let opc = insn >> 30;
    if opc == 3 {
        return undefined(cpu, pc);
    }
    let scale = 2 + opc;
    let bytes = 1u64 << scale;
    let mode = (insn >> 23) & 3; // 0 no-allocate hint, 1 post-index, 2 offset, 3 pre-index
    let off = (sext((insn >> 15) & 0x7f, 7) << scale) as u64;
    let n = rn(insn);
    let t = rd(insn);
    let t2 = ((insn >> 10) & 31) as usize;
    let base = cpu.xsp(n);
    let a = if mode == 1 { base } else { base.wrapping_add(off) };
    if !inside(cpu, a, bytes * 2) {
        return fault(cpu, pc);
    }
    if bit(insn, 22) {
        load_v(cpu, t, a, scale);
        load_v(cpu, t2, a + bytes, scale);
    } else {
        store_v(cpu, t, a, scale);
        store_v(cpu, t2, a + bytes, scale);
    }
    if mode & 1 != 0 {
        cpu.set_xsp(n, base.wrapping_add(off));
    }
    pc + 4
}

// --- scalar floating point ----------------------------------------------------------------------------------

/// The element of the instruction's type in V[r]: 0 single, 1 double, 3 half; and V[d] set to one (the rest of
/// the register zero).
#[inline(always)]
fn get_t(cpu: &Cpu, r: usize, double: bool) -> u64 {
    let v = vget(cpu, r)[0];
    if double {
        v
    } else {
        v & 0xffff_ffff
    }
}
#[inline(always)]
fn set_t(cpu: &mut Cpu, d: usize, v: u64) {
    vset(cpu, d, v, 0)
}

pub fn fp_int(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = insn >> 31 != 0;
    let ty = (insn >> 22) & 3;
    let rmode = (insn >> 19) & 3;
    let opcode = (insn >> 16) & 7;
    let n = rn(insn);
    let d = rd(insn);
    if opcode >= 6 {
        // FMOV between a general register and the bits of a scalar, or the upper half of a vector.
        let to_fp = opcode == 7;
        if rmode == 1 && ty == 2 && sf {
            if to_fp {
                let lo = vget(cpu, d)[0];
                vset(cpu, d, lo, cpu.xr(n))
            } else {
                cpu.xw(d, vget(cpu, n)[1])
            }
        } else if rmode == 0 && ty == 0 && !sf {
            if to_fp {
                vset(cpu, d, cpu.xr(n) & 0xffff_ffff, 0)
            } else {
                cpu.xw(d, vget(cpu, n)[0] & 0xffff_ffff)
            }
        } else if rmode == 0 && ty == 1 && sf {
            if to_fp {
                vset(cpu, d, cpu.xr(n), 0)
            } else {
                cpu.xw(d, vget(cpu, n)[0])
            }
        } else {
            return undefined(cpu, pc);
        }
        return pc + 4;
    }
    if ty > 1 {
        return undefined(cpu, pc);
    }
    let double = ty == 1;
    let bits = if sf { 64 } else { 32 };
    if opcode == 2 || opcode == 3 {
        // SCVTF, UCVTF.
        if rmode != 0 {
            return undefined(cpu, pc);
        }
        let v = from_int(double, cpu.reg(n, sf), opcode == 2, bits, 0);
        set_t(cpu, d, v);
        return pc + 4;
    }
    // FCVTN, P, M, Z by rmode (opcodes 0 and 1); FCVTA (4 and 5).
    let mode = if opcode < 2 {
        rmode
    } else if rmode == 0 {
        4
    } else {
        return undefined(cpu, pc);
    };
    let v = to_int(double, get_t(cpu, n, double), mode, opcode & 1 != 0, bits, 0);
    cpu.set_reg(d, sf, v);
    pc + 4
}

/// SCVTF and UCVTF from a fixed-point number, FCVTZS and FCVTZU to one: an integer whose low `fbits` bits are
/// after the point.
pub fn fp_fixed(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let sf = insn >> 31 != 0;
    let ty = (insn >> 22) & 3;
    let fbits = 64 - ((insn >> 10) & 63);
    if ty > 1 || (!sf && fbits > 32) {
        return undefined(cpu, pc);
    }
    let double = ty == 1;
    let n = rn(insn);
    let d = rd(insn);
    let bits = if sf { 64 } else { 32 };
    match (insn >> 16) & 31 {
        op @ (2 | 3) => {
            let v = from_int(double, cpu.reg(n, sf), op == 2, bits, fbits);
            set_t(cpu, d, v)
        }
        op @ (0x18 | 0x19) => {
            let v = to_int(double, get_t(cpu, n, double), 3, op & 1 != 0, bits, fbits);
            cpu.set_reg(d, sf, v)
        }
        _ => return undefined(cpu, pc),
    }
    pc + 4
}

/// The precision of a type field, as float.rs convert() numbers them: single 2, double 3, half 1.
#[inline(always)]
fn precision(ty: u32) -> u32 {
    [2, 3, 0, 1][ty as usize & 3]
}

pub fn fp_dp1(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let ty = (insn >> 22) & 3;
    let opcode = (insn >> 15) & 63;
    let n = rn(insn);
    let d = rd(insn);
    // FCVT between any two of half, single and double precision (opcode 4 to single, 5 to double, 7 to half).
    if matches!(opcode, 4 | 5 | 7) && ty != 2 && opcode != ty + 4 {
        let from = precision(ty);
        let to = precision(opcode - 4);
        let v = convert(vget(cpu, n)[0] & (u64::MAX >> (64 - (8u32 << from))), from, to, false);
        set_t(cpu, d, v);
        return pc + 4;
    }
    if ty > 1 {
        return undefined(cpu, pc);
    }
    let double = ty == 1;
    let a = get_t(cpu, n, double);
    let v = match opcode {
        // FMOV, FABS and FNEG work on the bits (a NaN keeps its payload).
        0 => a,
        1 => a & !sign(double),
        2 => a ^ sign(double),
        3 => sqrt(double, a),
        // FRINTN, P, M, Z, A, then X and I, which round by FPCR (taken as to nearest).
        8..=12 | 14 | 15 => round(double, a, if opcode <= 12 { opcode - 8 } else { 0 }),
        _ => return undefined(cpu, pc),
    };
    set_t(cpu, d, v);
    pc + 4
}

/// The flags of a comparison: less 1000, equal 0110, greater 0010, unordered 0011.
#[inline(always)]
fn compare(a: f64, b: f64) -> u32 {
    (if a != a || b != b {
        3
    } else if a == b {
        6
    } else if a < b {
        8
    } else {
        2
    }) << 28
}

/// The scalar in V[r] of the instruction's type, as a double (a single widens exactly).
#[inline(always)]
fn get_f(cpu: &Cpu, r: usize, double: bool) -> f64 {
    if double {
        get_d(cpu, r)
    } else {
        get_s(cpu, r) as f64
    }
}

pub fn fp_cmp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let ty = (insn >> 22) & 3;
    if ty > 1 {
        return undefined(cpu, pc);
    }
    let a = get_f(cpu, rn(insn), ty == 1);
    let b = if bit(insn, 3) { 0.0 } else { get_f(cpu, rm(insn), ty == 1) };
    cpu.nzcv = compare(a, b);
    pc + 4
}

pub fn fp_ccmp(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let ty = (insn >> 22) & 3;
    if ty > 1 {
        return undefined(cpu, pc);
    }
    cpu.nzcv = if cpu.cond((insn >> 12) & 15) {
        compare(get_f(cpu, rn(insn), ty == 1), get_f(cpu, rm(insn), ty == 1))
    } else {
        (insn & 15) << 28
    };
    pc + 4
}

/// VFPExpandImm: the constant an 8-bit immediate stands for (a single has it exactly too).
#[inline(always)]
pub(crate) fn fp_immediate(imm8: u32) -> f64 {
    let exp = ((((imm8 >> 6) & 1) ^ 1) << 2) | ((imm8 >> 4) & 3);
    let v = ((16 + (imm8 & 15)) << exp) as f64 / 128.0;
    if imm8 & 0x80 != 0 {
        -v
    } else {
        v
    }
}

pub fn fp_imm(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let ty = (insn >> 22) & 3;
    if ty > 1 {
        return undefined(cpu, pc);
    }
    let v = fp_immediate((insn >> 13) & 0xff);
    set_t(cpu, rd(insn), if ty == 1 { v.to_bits() } else { (v as f32).to_bits() as u64 });
    pc + 4
}

/// FMUL, FDIV, FADD, FSUB, FMAX, FMIN, FMAXNM, FMINNM and FNMUL: WebAssembly's operation on the scalars where it
/// gives a number (then no operand was a NaN, and the two agree; FMAXNM and FMINNM are FMAX and FMIN there), else
/// float.rs arith().
pub fn fp_dp2(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let ty = (insn >> 22) & 3;
    let op = (insn >> 12) & 15;
    if ty > 1 || op > 8 {
        return undefined(cpu, pc);
    }
    let double = ty == 1;
    let (a, b) = (get_t(cpu, rn(insn), double), get_t(cpu, rm(insn), double));
    let quick = if double {
        let (x, y) = (f64x2_splat(f64::from_bits(a)), f64x2_splat(f64::from_bits(b)));
        let r = match op {
            0 | 8 => f64x2_mul(x, y),
            1 => f64x2_div(x, y),
            2 => f64x2_add(x, y),
            3 => f64x2_sub(x, y),
            4 | 6 => f64x2_max(x, y),
            _ => f64x2_min(x, y),
        };
        f64x2_extract_lane::<0>(if op == 8 { f64x2_neg(r) } else { r }).to_bits()
    } else {
        let (x, y) = (f32x4_splat(f32::from_bits(a as u32)), f32x4_splat(f32::from_bits(b as u32)));
        let r = match op {
            0 | 8 => f32x4_mul(x, y),
            1 => f32x4_div(x, y),
            2 => f32x4_add(x, y),
            3 => f32x4_sub(x, y),
            4 | 6 => f32x4_max(x, y),
            _ => f32x4_min(x, y),
        };
        f32x4_extract_lane::<0>(if op == 8 { f32x4_neg(r) } else { r }).to_bits() as u64
    };
    let v = if is_nan(quick, double) { arith([F_MUL, F_DIV, F_ADD, F_SUB, F_MAX, F_MIN, F_MAXNM, F_MINNM, F_NMUL][op as usize], double, a, b) } else { quick };
    set_t(cpu, rd(insn), v);
    pc + 4
}

pub fn fp_csel(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let ty = (insn >> 22) & 3;
    if ty > 1 {
        return undefined(cpu, pc);
    }
    let from = if cpu.cond((insn >> 12) & 15) { rn(insn) } else { rm(insn) };
    let bits = vget(cpu, from)[0];
    vset(cpu, rd(insn), if ty == 1 { bits } else { bits & 0xffff_ffff }, 0);
    pc + 4
}

/// a + b exactly: the sum rounded to nearest, and what that lost (Knuth's TwoSum).
#[inline(always)]
fn two_sum(a: f64, b: f64) -> (f64, f64) {
    let s = a + b;
    let t = s - a;
    (s, (a - (s - t)) + (b - t))
}

/// a × b exactly: the product rounded to nearest, and what that lost (Dekker's product, with Veltkamp's
/// splitting of each factor into halves whose products are exact). Not for factors near the ends of the range.
#[inline(always)]
fn two_product(a: f64, b: f64) -> (f64, f64) {
    let split = |v: f64| {
        let c = v * 134217729.0;
        let high = c - (c - v);
        (high, v - high)
    };
    let p = a * b;
    let (ah, al) = split(a);
    let (bh, bl) = split(b);
    (p, ((ah * bh - p) + ah * bl + al * bh) + al * bl)
}

/// a + b rounded to odd: where the sum is not exact, the one of its two neighbours whose last bit is set. A
/// number rounded so can be rounded again, to nearest and to fewer bits, and is then as if rounded once.
#[inline(always)]
fn add_odd(a: f64, b: f64) -> f64 {
    let (s, lost) = two_sum(a, b);
    if lost == 0.0 || s.to_bits() & 1 != 0 {
        return s;
    }
    // The other neighbour is toward the exact sum: away from zero if what was lost has the sum's sign.
    let away = (lost.to_bits() ^ s.to_bits()) >> 63 == 0;
    f64::from_bits(if away { s.to_bits() + 1 } else { s.to_bits() - 1 })
}

/// x × y + a rounded once, to nearest: to a double, or (`single`: the operands are singles, and the result is
/// yet to be converted to one) to a double that the conversion to a single rounds as if once.
///
/// WebAssembly has no fused multiply-add, and the two operations it has round twice. Three ways here:
///   * of singles the product is exact in a double; the sum is rounded to odd, and the conversion does the rest;
///   * of doubles away from the ends of the range, the product and the sum are taken exactly as pairs of
///     doubles (the transformations above), and what the two lost is added rounded to odd before the last
///     addition rounds to nearest (Boldo and Melquiond, "Emulation of a FMA and correctly rounded sums: proved
///     algorithms using rounding to odd", 2008);
///   * otherwise with integers: the product in full (106 bits), the addend aligned to it in 128 with whatever
///     falls off its end kept as one set bit, which is all rounding needs to know of it.
pub(crate) fn fma(x: f64, y: f64, a: f64, single: bool) -> f64 {
    let field = |v: f64| ((v.to_bits() >> 52) & 0x7ff) as u32;
    let (fx, fy, fa) = (field(x), field(y), field(a));
    let finite = fx != 0x7ff && fy != 0x7ff && fa != 0x7ff;
    if single {
        return if finite { add_odd(x * y, a) } else { x * y + a };
    }
    // Exponents within 900 of zero for the factors, within 800 for the product and the addend: nothing below
    // overflows, and nothing lost is too small to be a double.
    if fx.wrapping_sub(123) <= 1800 && fy.wrapping_sub(123) <= 1800 && fa.wrapping_sub(223) <= 1600 && (fx + fy).wrapping_sub(1023 + 223) <= 1600 {
        let (product, product_lost) = two_product(x, y);
        let (sum, sum_lost) = two_sum(a, product);
        return sum + add_odd(sum_lost, product_lost);
    }
    // The product is exact when a factor is zero, an infinity or not a number: the addition rounds alone.
    if fx == 0x7ff || fy == 0x7ff || x == 0.0 || y == 0.0 {
        return x * y + a;
    }
    if fa == 0x7ff {
        return a;
    }
    // Nothing is added: the multiplication rounds alone (and a result of zero keeps the product's sign).
    if a == 0.0 {
        return x * y;
    }
    // A finite number that is not zero as mantissa × 2^exponent.
    let split = |v: f64| -> (u64, i32) {
        let bits = v.to_bits();
        let exp = ((bits >> 52) & 0x7ff) as i32;
        let frac = bits & ((1 << 52) - 1);
        if exp == 0 {
            (frac, -1074)
        } else {
            (frac | (1 << 52), exp - 1075)
        }
    };
    let (mx, ex) = split(x);
    let (my, ey) = split(y);
    let (ma, ea) = split(a);
    let product_negative = (x.to_bits() ^ y.to_bits()) >> 63 != 0;
    let addend_negative = a.to_bits() >> 63 != 0;
    // Both with their top bit at 126: a carry has room, and below the product are at least 21 zero bits.
    let p = mx as u128 * my as u128;
    let up = p.leading_zeros() - 1;
    let (p, ep) = (p << up, ex + ey - up as i32);
    let s = ma as u128;
    let up = s.leading_zeros() - 1;
    let (s, es) = (s << up, ea - up as i32);
    let (big, eb, big_negative, small, apart, small_negative) =
        if ep >= es { (p, ep, product_negative, s, (ep - es) as u32, addend_negative) } else { (s, es, addend_negative, p, (es - ep) as u32, product_negative) };
    // The smaller one at the larger one's exponent; bits that fall off leave the last one set. They only do when
    // the two are more than 20 bits apart, and then the sum's top bit stays far above where it is rounded.
    let small = if apart == 0 {
        small
    } else if apart < 128 {
        (small >> apart) | (small << (128 - apart) != 0) as u128
    } else {
        1
    };
    let (sum, negative) = if big_negative == small_negative {
        (big + small, big_negative)
    } else if big >= small {
        (big - small, big_negative)
    } else {
        (small - big, small_negative)
    };
    if sum == 0 {
        return 0.0;
    }
    // The exponent of the sum's top bit, and of the last bit the result keeps: by the precision, or the least a
    // subnormal has.
    let top = eb + 127 - sum.leading_zeros() as i32;
    let (precision, least) = (52, -1074);
    let last = if top - precision > least { top - precision } else { least };
    let drop = last - eb;
    let mut q = if drop <= 0 {
        (sum << -drop) as u64
    } else if drop >= 128 {
        0
    } else {
        (sum >> drop) as u64
    };
    // To nearest, a tie to even. More than 128 bits dropped: all of the sum is below half of the last bit.
    if drop == 128 {
        q += (sum > 1 << 127) as u64;
    } else if drop > 0 && drop < 128 {
        let rest = sum & ((1u128 << drop) - 1);
        let half = 1u128 << (drop - 1);
        q += (rest > half || (rest == half && q & 1 != 0)) as u64;
    }
    // The bits: the exponent's field (0 for a subnormal) and the mantissa, whose top bit, where it has one, adds
    // the 1 that the field of a normal number is more; a mantissa that rounded up to the next power of two carries
    // into the field by itself.
    let bits = (((last - least) as u64) << 52) + q;
    let magnitude = if bits >> 52 >= 0x7ff { f64::INFINITY } else { f64::from_bits(bits) };
    if negative {
        -magnitude
    } else {
        magnitude
    }
}

/// FMADD a + xy, FMSUB a - xy, FNMADD -a - xy, FNMSUB -a + xy: fused, rounded once. The operands are negated
/// before anything else (a NaN among them too).
pub fn fp_dp3(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let ty = (insn >> 22) & 3;
    if ty > 1 {
        return undefined(cpu, pc);
    }
    let double = ty == 1;
    let s = sign(double);
    let negate_a = bit(insn, 21);
    let x = get_t(cpu, rn(insn), double) ^ if negate_a != bit(insn, 15) { s } else { 0 };
    let y = get_t(cpu, rm(insn), double);
    let a = get_t(cpu, ((insn >> 10) & 31) as usize, double) ^ if negate_a { s } else { 0 };
    let v = mul_add(double, a, x, y);
    set_t(cpu, rd(insn), v);
    pc + 4
}

// --- Advanced SIMD: copies and immediates -------------------------------------------------------------------

/// V[d] becomes `count` elements of 1 << size bytes, all `v`; the rest of the register becomes zero.
#[inline(always)]
fn fill(cpu: &mut Cpu, d: usize, size: u32, count: u32, v: u64) {
    let bits = 8u32 << size;
    let all = if bits == 64 { v } else { rep(v & ((1u64 << bits) - 1), bits) };
    vset(cpu, d, all, if count << size == 16 { all } else { 0 })
}

pub unsafe fn simd_copy(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let q = bit(insn, 30);
    let imm5 = (insn >> 16) & 31;
    let imm4 = (insn >> 11) & 15;
    let n = rn(insn);
    let d = rd(insn);
    if imm5 & 15 == 0 {
        return undefined(cpu, pc);
    }
    let size = imm5.trailing_zeros();
    let index = imm5 >> (size + 1);
    let count = (if q { 16 } else { 8 }) >> size;
    if bit(insn, 29) {
        // INS (element): one element of V[n] into one of V[d].
        if !q {
            return undefined(cpu, pc);
        }
        let v = get_e(cpu, n, size, imm4 >> size);
        set_e(cpu, d, size, index, v);
        return pc + 4;
    }
    match imm4 {
        // DUP of an element, and of a general register.
        0 if !(size == 3 && !q) => {
            let v = get_e(cpu, n, size, index);
            fill(cpu, d, size, count, v)
        }
        1 if !(size == 3 && !q) => fill(cpu, d, size, count, cpu.xr(n)),
        // INS of a general register.
        3 if q => set_e(cpu, d, size, index, cpu.xr(n)),
        // SMOV: to W (8, 16 bits) or X (8, 16, 32 bits).
        5 if size <= (if q { 2 } else { 1 }) => {
            let up = 64 - (8 << size);
            let v = (((get_e(cpu, n, size, index) << up) as i64) >> up) as u64;
            cpu.set_reg(d, q, v)
        }
        // UMOV: to W (8, 16, 32 bits) or X (64 bits).
        7 if q == (size == 3) => {
            let v = get_e(cpu, n, size, index);
            cpu.xw(d, v)
        }
        _ => return undefined(cpu, pc),
    }
    pc + 4
}

/// What MOVI, MVNI, ORR, BIC and FMOV (vector, immediate) do to V[d]: make it these halves; or OR, or clear, the
/// constant into each half of it (the upper half becomes zero for the forms of 64 bits). None: undefined.
pub(crate) enum Modimm {
    Set([u64; 2]),
    Orr(u64),
    Bic(u64),
}
pub(crate) fn modimm(insn: u32) -> Option<Modimm> {
    let q = bit(insn, 30);
    let op = bit(insn, 29);
    let cmode = (insn >> 12) & 15;
    let imm8 = ((((insn >> 16) & 7) << 5) | ((insn >> 5) & 31)) as u64;
    let imm = if cmode < 8 {
        rep(imm8 << (8 * (cmode >> 1)), 32)
    } else if cmode < 12 {
        rep(imm8 << (8 * ((cmode >> 1) & 1)), 16)
    } else if cmode < 14 {
        rep(if cmode & 1 != 0 { (imm8 << 16) | 0xffff } else { (imm8 << 8) | 0xff }, 32)
    } else if cmode == 14 && !op {
        rep(imm8, 8)
    } else if cmode == 14 {
        let mut out = 0;
        let mut i = 0;
        while i < 8 {
            if (imm8 >> i) & 1 != 0 {
                out |= 0xffu64 << (8 * i);
            }
            i += 1;
        }
        out
    } else {
        // FMOV of a single (op 0) or double (op 1) constant into every element.
        let f = fp_immediate(imm8 as u32);
        let imm = if op {
            if !q {
                return None;
            }
            f.to_bits()
        } else {
            rep((f as f32).to_bits() as u64, 32)
        };
        return Some(Modimm::Set([imm, if q { imm } else { 0 }]));
    };
    if cmode < 12 && cmode & 1 != 0 {
        return Some(if op { Modimm::Bic(imm) } else { Modimm::Orr(imm) });
    }
    // MVNI
    let v = if op && cmode != 14 { !imm } else { imm };
    Some(Modimm::Set([v, if q { v } else { 0 }]))
}

pub fn simd_modimm(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let d = rd(insn);
    let [a, b] = vget(cpu, d);
    let [lo, hi] = match modimm(insn) {
        None => return undefined(cpu, pc),
        Some(Modimm::Set(v)) => v,
        Some(Modimm::Orr(imm)) => [a | imm, b | imm],
        Some(Modimm::Bic(imm)) => [a & !imm, b & !imm],
    };
    vset(cpu, d, lo, if bit(insn, 30) { hi } else { 0 });
    pc + 4
}
