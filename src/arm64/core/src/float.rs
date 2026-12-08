//! Floating-point elements as the architecture computes them with FPCR zero: rounding to nearest, NaNs
//! propagated (FPProcessNaNs: the first signalling NaN of the operands made quiet, else the first quiet one; an
//! operation that is invalid gives the default NaN), no flushing of subnormals. The exception flags of FPSR are not
//! kept. On bits, of a double (`d`) or a single: what the scalar instructions (fp.rs) and every element of the
//! vector ones (simd.rs) do.
//!
//! A single is computed in double and rounded once to a single: for +, −, ×, ÷ and the square root that is the
//! single's correctly rounded result (a double has more than twice a single's precision and two bits more), and
//! the fused operations round to odd in double first (fp.rs fma()).

use crate::fp::fma;
use core::arch::wasm32::*;

pub(crate) const F_ADD: u32 = 0;
pub(crate) const F_SUB: u32 = 1;
pub(crate) const F_MUL: u32 = 2;
pub(crate) const F_DIV: u32 = 3;
pub(crate) const F_MAX: u32 = 4;
pub(crate) const F_MIN: u32 = 5;
pub(crate) const F_MAXNM: u32 = 6;
pub(crate) const F_MINNM: u32 = 7;
pub(crate) const F_NMUL: u32 = 8;
pub(crate) const F_MULX: u32 = 9;
pub(crate) const F_ABD: u32 = 10;
pub(crate) const F_RECPS: u32 = 11;
pub(crate) const F_RSQRTS: u32 = 12;

#[inline(always)]
pub(crate) fn sign(d: bool) -> u64 {
    if d {
        1 << 63
    } else {
        1 << 31
    }
}
#[inline(always)]
fn quiet(d: bool) -> u64 {
    if d {
        1 << 51
    } else {
        1 << 22
    }
}
#[inline(always)]
fn inf(d: bool) -> u64 {
    if d {
        0x7ff0_0000_0000_0000
    } else {
        0x7f80_0000
    }
}
#[inline(always)]
pub(crate) fn default_nan(d: bool) -> u64 {
    inf(d) | quiet(d)
}
#[inline(always)]
pub(crate) fn is_nan(x: u64, d: bool) -> bool {
    x & !sign(d) > inf(d)
}
#[inline(always)]
fn is_qnan(x: u64, d: bool) -> bool {
    is_nan(x, d) && x & quiet(d) != 0
}
#[inline(always)]
fn is_inf(x: u64, d: bool) -> bool {
    x & !sign(d) == inf(d)
}
#[inline(always)]
fn is_zero(x: u64, d: bool) -> bool {
    x & !sign(d) == 0
}

/// FPProcessNaNs (and FPProcessNaNs3, FPProcessNaN): of the operands in order, the first signalling NaN made quiet,
/// else the first quiet NaN; None if none is a NaN.
#[inline(never)]
pub(crate) fn nans(d: bool, ops: &[u64]) -> Option<u64> {
    for &x in ops {
        if is_nan(x, d) && x & quiet(d) == 0 {
            return Some(x | quiet(d));
        }
    }
    for &x in ops {
        if is_nan(x, d) {
            return Some(x);
        }
    }
    None
}

/// The value of an element that is not a NaN, as a double (a single widens exactly).
#[inline(always)]
pub(crate) fn val(x: u64, d: bool) -> f64 {
    if d {
        f64::from_bits(x)
    } else {
        f32::from_bits(x as u32) as f64
    }
}
/// A result computed in double as an element: rounded to a single for a single; a NaN (of an invalid operation)
/// the default NaN.
#[inline(always)]
pub(crate) fn bits_of(r: f64, d: bool) -> u64 {
    if r != r {
        default_nan(d)
    } else if d {
        r.to_bits()
    } else {
        (r as f32).to_bits() as u64
    }
}

/// The larger, with the positive of two zeros; the smaller, with the negative.
#[inline(always)]
fn max(x: f64, y: f64) -> f64 {
    if x > y {
        x
    } else if y > x {
        y
    } else {
        f64::from_bits(x.to_bits() & y.to_bits())
    }
}
#[inline(always)]
fn min(x: f64, y: f64) -> f64 {
    if x < y {
        x
    } else if y < x {
        y
    } else {
        f64::from_bits(x.to_bits() | y.to_bits())
    }
}

/// One of the F_ operations of two elements.
#[inline(never)]
pub(crate) fn arith(op: u32, d: bool, a: u64, b: u64) -> u64 {
    let s = sign(d);
    let (a, b) = match op {
        // FPMaxNum, FPMinNum: one quiet NaN against anything but a quiet NaN counts as the infinity that loses.
        F_MAXNM | F_MINNM => {
            let lose = inf(d) | if op == F_MAXNM { s } else { 0 };
            match (is_qnan(a, d), is_qnan(b, d)) {
                (true, false) => (lose, b),
                (false, true) => (a, lose),
                _ => (a, b),
            }
        }
        // FPRecipStepFused, FPRSqrtStepFused: of the first operand negated.
        F_RECPS | F_RSQRTS => (a ^ s, b),
        _ => (a, b),
    };
    let r = match nans(d, &[a, b]) {
        Some(n) => n,
        None => {
            let (x, y) = (val(a, d), val(b, d));
            // Infinity times zero, which FMULX, FRECPS and FRSQRTS give a number for.
            let inf_zero = (is_inf(a, d) && is_zero(b, d)) || (is_zero(a, d) && is_inf(b, d));
            let negative = (a ^ b) & s != 0;
            bits_of(
                match op {
                    F_ADD => x + y,
                    F_SUB | F_ABD => x - y,
                    F_MUL | F_NMUL => x * y,
                    F_DIV => x / y,
                    F_MAX | F_MAXNM => max(x, y),
                    F_MIN | F_MINNM => min(x, y),
                    F_MULX if inf_zero => {
                        if negative {
                            -2.0
                        } else {
                            2.0
                        }
                    }
                    F_MULX => x * y,
                    F_RECPS if inf_zero => 2.0,
                    F_RECPS => fma(x, y, 2.0, !d),
                    F_RSQRTS if inf_zero => 1.5,
                    // (3 + xy) / 2 rounded once: halving a factor that is not subnormal is exact; if both are, their
                    // product is far below what 1.5 keeps.
                    _ => {
                        if !d {
                            fma(x, y, 3.0, true) * 0.5
                        } else if x.abs() >= f64::MIN_POSITIVE * 2.0 {
                            fma(x * 0.5, y, 1.5, false)
                        } else if y.abs() >= f64::MIN_POSITIVE * 2.0 {
                            fma(x, y * 0.5, 1.5, false)
                        } else {
                            1.5
                        }
                    }
                },
                d,
            )
        }
    };
    // FNMUL negates what the multiplication gives, FABD takes its absolute value: of a NaN too.
    match op {
        F_NMUL => r ^ s,
        F_ABD => r & !s,
        _ => r,
    }
}

/// FPMulAdd: a + x·y rounded once.
#[inline(never)]
pub(crate) fn mul_add(d: bool, a: u64, x: u64, y: u64) -> u64 {
    if let Some(n) = nans(d, &[a, x, y]) {
        // A quiet NaN added to infinity times zero is the default NaN (the operation is invalid either way).
        let inf_zero = (is_inf(x, d) && is_zero(y, d)) || (is_zero(x, d) && is_inf(y, d));
        return if is_qnan(a, d) && inf_zero { default_nan(d) } else { n };
    }
    bits_of(fma(val(x, d), val(y, d), val(a, d), !d), d)
}

#[inline(never)]
pub(crate) fn sqrt(d: bool, a: u64) -> u64 {
    match nans(d, &[a]) {
        Some(n) => n,
        None => bits_of(f64x2_extract_lane::<0>(f64x2_sqrt(f64x2_splat(val(a, d)))), d),
    }
}

/// Rounds by the instruction's mode: 0 to nearest even, 1 up, 2 down, 3 toward zero, 4 to nearest away from zero.
#[inline(always)]
pub(crate) fn round_by(x: f64, mode: u32) -> f64 {
    let v = f64x2_splat(x);
    let r = match mode {
        0 => f64x2_nearest(v),
        1 => f64x2_ceil(v),
        2 => f64x2_floor(v),
        _ => f64x2_trunc(v),
    };
    let t = f64x2_extract_lane::<0>(r);
    if mode < 4 {
        return t;
    }
    // Away from zero: the truncation, or one further out when what it cut off is a half or more.
    if (x - t).abs() >= 0.5 {
        t + if x < 0.0 { -1.0 } else { 1.0 }
    } else {
        t
    }
}

/// FRINT*: to an integral value by the mode (round_by()).
#[inline(never)]
pub(crate) fn round(d: bool, a: u64, mode: u32) -> u64 {
    match nans(d, &[a]) {
        Some(n) => n,
        None => bits_of(round_by(val(a, d), mode), d),
    }
}

/// FCVT{N,P,M,Z,A}{S,U}: x × 2^fbits rounded by the mode to an integer of `bits` bits, saturated; a NaN is zero.
#[inline(never)]
pub(crate) fn to_int(d: bool, a: u64, mode: u32, unsigned: bool, bits: u32, fbits: u32) -> u64 {
    if is_nan(a, d) {
        return 0;
    }
    let r = round_by(val(a, d) * f64::from_bits(((1023 + fbits) as u64) << 52), mode);
    match (unsigned, bits) {
        (false, 64) => r as i64 as u64,
        (false, _) => r as i32 as u32 as u64,
        (true, 64) => r as u64,
        (true, _) => r as u32 as u64,
    }
}

/// SCVTF, UCVTF: an integer of `bits` bits, with `fbits` of them after the point, rounded once.
#[inline(never)]
pub(crate) fn from_int(d: bool, v: u64, signed: bool, bits: u32, fbits: u32) -> u64 {
    let v = if bits == 32 { if signed { v as u32 as i32 as i64 as u64 } else { v as u32 as u64 } } else { v };
    // Scaling by a power of two after the conversion is exact: no integer is so small that it would be subnormal.
    let down = f64::from_bits(((1023 - fbits) as u64) << 52);
    if d {
        (if signed { v as i64 as f64 } else { v as f64 } * down).to_bits()
    } else {
        ((if signed { v as i64 as f32 } else { v as f32 } as f64 * down) as f32).to_bits() as u64
    }
}

/// FPConvert between precisions: `from` and `to` are 1 for half, 2 for single, 3 for double; `odd`: rounding
/// to odd (FCVTXN). A NaN keeps its sign and the top of its payload, and is made quiet.
#[inline(never)]
pub(crate) fn convert(a: u64, from: u32, to: u32, odd: bool) -> u64 {
    // Fraction bits and exponent bits of each.
    let frac = |p: u32| [0, 10, 23, 52][p as usize];
    let exp = |p: u32| [0, 5, 8, 11][p as usize];
    let (ff, fe) = (frac(from), exp(from));
    let (tf, te) = (frac(to), exp(to));
    let negative = (a >> (ff + fe)) & 1;
    let e = (a >> ff) & ((1 << fe) - 1);
    let m = a & ((1 << ff) - 1);
    if e == (1 << fe) - 1 && m != 0 {
        // The payload below the quiet bit, at the top of 51 bits, and of the new one (FPConvertNaN).
        let p = ((m & ((1 << (ff - 1)) - 1)) << (52 - ff)) >> (52 - tf);
        return (negative << (tf + te)) | (((1 << te) - 1) << tf) | (1 << (tf - 1)) | p;
    }
    // The value, exactly, as a double.
    let x = if from == 3 {
        f64::from_bits(a)
    } else if from == 2 {
        f32::from_bits(a as u32) as f64
    } else {
        let v = if e == 0x1f {
            f64::INFINITY
        } else if e == 0 {
            m as f64 / 16777216.0
        } else {
            f64::from_bits(((e + 1008) << 52) | (m << 42))
        };
        if negative != 0 {
            -v
        } else {
            v
        }
    };
    if to == 3 {
        return x.to_bits();
    }
    if to == 2 {
        let r = x as f32;
        if !odd || r as f64 == x || r.to_bits() & 1 != 0 {
            return r.to_bits() as u64;
        }
        // To odd: the neighbour toward x, which the last bit set says is the other one.
        let b = r.to_bits();
        return (if (r as f64).abs() > x.abs() { b - 1 } else { b + 1 }) as u64;
    }
    // To half: scaled to the integer of its significand, rounded to nearest even.
    let h = (negative << 15) as u64;
    let v = x.abs();
    if v != v || v >= 65520.0 {
        return h | 0x7c00;
    }
    if v < 1.0 / 16384.0 {
        return h | f64x2_extract_lane::<0>(f64x2_nearest(f64x2_splat(v * 16777216.0))) as u64;
    }
    let e = ((v.to_bits() >> 52) as i64) - 1023;
    let q = f64x2_extract_lane::<0>(f64x2_nearest(f64x2_splat(v * f64::from_bits(((1023 + 10 - e) as u64) << 52)))) as u64;
    // A significand that rounded up to 2048 carries into the exponent by itself.
    h | ((((e + 15) as u64) << 10) + q - 1024)
}

/// RecipEstimate: of 256..511, a fixed-point number in [0.5, 1), its reciprocal in 256..511 for [1, 2).
#[inline(always)]
fn recip_estimate(a: u64) -> u64 {
    let b = (1 << 19) / (a * 2 + 1);
    (b + 1) / 2
}

/// RecipSqrtEstimate: of 128..511 for [0.25, 1), the reciprocal of its square root in 256..511 for [1, 2).
#[inline(always)]
fn rsqrt_estimate(a: u64) -> u64 {
    let a = if a < 256 { a * 2 + 1 } else { ((a >> 1) << 1) * 2 + 2 };
    let mut b = 512;
    while a * (b + 1) * (b + 1) < 1 << 28 {
        b += 1;
    }
    (b + 1) / 2
}

/// FRECPE, FRSQRTE, FRECPX.
pub(crate) const E_RECIP: u32 = 0;
pub(crate) const E_RSQRT: u32 = 1;
pub(crate) const E_RECPX: u32 = 2;

#[inline(never)]
pub(crate) fn estimate(kind: u32, d: bool, a: u64) -> u64 {
    if let Some(n) = nans(d, &[a]) {
        return n;
    }
    let s = a & sign(d);
    // As a double's fields: the exponent's, and the fraction at the top of 52 bits.
    let (mut exp, mut frac) = if d { ((a >> 52) as i64 & 0x7ff, a & ((1 << 52) - 1)) } else { ((a >> 23) as i64 & 0xff, (a & ((1 << 23) - 1)) << 29) };
    // Of each precision: the exponent's bias, and the fraction's bits.
    let (bias, fbits) = if d { (1023i64, 52) } else { (127, 23) };
    let max_exp = 2 * bias + 1;
    if kind == E_RECPX {
        let e = if exp == 0 { max_exp - 1 } else { !exp & max_exp };
        return s | ((e as u64) << fbits);
    }
    if kind == E_RECIP {
        if is_inf(a, d) {
            return s;
        }
        if is_zero(a, d) {
            return s | inf(d);
        }
        // So small that the reciprocal overflows.
        // (Below 2^-1024, which is subnormal; below 2^-128.)
        if val(a, d).abs() < if d { f64::from_bits(1 << 50) } else { f64::from_bits((1023 - 128) << 52) } {
            return s | inf(d);
        }
        if exp == 0 {
            if frac >> 51 == 0 {
                exp = -1;
                frac = (frac << 2) & ((1 << 52) - 1);
            } else {
                frac = (frac << 1) & ((1 << 52) - 1);
            }
        }
        let estimate = recip_estimate((1 << 8) | (frac >> 44));
        let mut result_exp = 2 * bias - 1 - exp;
        let mut f = (estimate & 0xff) << 44;
        if result_exp == 0 {
            f = (1 << 51) | (f >> 1);
        } else if result_exp == -1 {
            f = (1 << 50) | (f >> 2);
            result_exp = 0;
        }
        return s | ((result_exp as u64) << fbits) | (f >> (52 - fbits));
    }
    if is_zero(a, d) {
        return s | inf(d);
    }
    if s != 0 {
        return default_nan(d);
    }
    if is_inf(a, d) {
        return 0;
    }
    if exp == 0 {
        while frac >> 51 == 0 {
            frac <<= 1;
            exp -= 1;
        }
        frac = (frac << 1) & ((1 << 52) - 1);
    }
    let scaled = if exp & 1 == 0 { (1 << 8) | (frac >> 44) } else { (1 << 7) | (frac >> 45) };
    let result_exp = (3 * bias - 1 - exp) / 2;
    let estimate = rsqrt_estimate(scaled);
    ((result_exp as u64) << fbits) | ((estimate & 0xff) << (fbits - 8))
}

/// URECPE (`sqrt` false) and URSQRTE of a 32-bit element.
#[inline(never)]
pub(crate) fn unsigned_estimate(a: u64, sqrt: bool) -> u64 {
    if a >> (if sqrt { 30 } else { 31 }) == 0 {
        return 0xffff_ffff;
    }
    let top = (a >> 23) & 0x1ff;
    (if sqrt { rsqrt_estimate(top) } else { recip_estimate(top) }) << 23
}
