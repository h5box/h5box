//! Advanced SIMD on whole registers, said once for the two that run it. Where WebAssembly does an instruction in a
//! few SIMD operations on the 16 bytes of its registers, it is written here as those operations, on a Lanes: the
//! handlers (simd.rs Regs) do them on the registers in the block, with the intrinsics of their names; the translator
//! (translate.rs) emits them into the region's function.
//!
//! Each row's function says first whether the encoding is defined: None where it is not (SIGILL). Then Some(true)
//! where it was done here, Some(false) where it is not one of those instructions, or where an operation of floating
//! point gave a NaN, whose bits the architecture defines (float.rs) and WebAssembly does not: the handler goes element
//! by element then, and translated code calls the handler.

use crate::decode::decode;
use crate::float::*;
use crate::interp::{bit, rd, rm, rn};
use crate::table::*;
use core::arch::wasm32::*;

macro_rules! ops {
    ($($(#[$doc:meta])* $name:ident = $codes:expr,)*) => {
        /// WebAssembly's SIMD operations, by kind; with the size of the elements (log2 of their bytes, of floating
        /// point 2 single and 3 double) they are one operation each (opcode()). Of the integers' conversions the
        /// size is that of the narrow elements.
        #[derive(Clone, Copy, PartialEq, Eq)]
        pub(crate) enum Op {
            $($(#[$doc])* $name),*
        }
        /// The opcodes after the SIMD prefix, by kind and size (0: there is none).
        const CODES: [[u16; 4]; [$(Op::$name),*].len()] = [$($codes),*];
    };
}
ops! {
    Not = [0x4d; 4],
    And = [0x4e; 4],
    AndNot = [0x4f; 4],
    Or = [0x50; 4],
    Xor = [0x51; 4],
    /// a where c has bits set, else b.
    Bitselect = [0x52; 4],
    /// Bytes of a by the bytes of b (16 and up give zero).
    Swizzle = [0x0e; 4],
    Add = [0x6e, 0x8e, 0xae, 0xce],
    Sub = [0x71, 0x91, 0xb1, 0xd1],
    Mul = [0, 0x95, 0xb5, 0xd5],
    Eq = [0x23, 0x2d, 0x37, 0xd6],
    Ne = [0x24, 0x2e, 0x38, 0xd7],
    LtS = [0x25, 0x2f, 0x39, 0xd8],
    LtU = [0x26, 0x30, 0x3a, 0],
    GtS = [0x27, 0x31, 0x3b, 0xd9],
    GtU = [0x28, 0x32, 0x3c, 0],
    LeS = [0x29, 0x33, 0x3d, 0xda],
    GeS = [0x2b, 0x35, 0x3f, 0xdb],
    GeU = [0x2c, 0x36, 0x40, 0],
    MinS = [0x76, 0x96, 0xb6, 0],
    MinU = [0x77, 0x97, 0xb7, 0],
    MaxS = [0x78, 0x98, 0xb8, 0],
    MaxU = [0x79, 0x99, 0xb9, 0],
    Abs = [0x60, 0x80, 0xa0, 0xc0],
    Neg = [0x61, 0x81, 0xa1, 0xc1],
    Shl = [0x6b, 0x8b, 0xab, 0xcb],
    ShrS = [0x6c, 0x8c, 0xac, 0xcc],
    ShrU = [0x6d, 0x8d, 0xad, 0xcd],
    AddSatS = [0x6f, 0x8f, 0, 0],
    AddSatU = [0x70, 0x90, 0, 0],
    SubSatS = [0x72, 0x92, 0, 0],
    SubSatU = [0x73, 0x93, 0, 0],
    AvgrU = [0x7b, 0x9b, 0, 0],
    Popcnt = [0x62, 0, 0, 0],
    /// The rounded high half of twice the product, saturated (SQRDMULH of halfwords).
    Q15mulr = [0, 0x82, 0, 0],
    ExtendLowS = [0x87, 0xa7, 0xc7, 0],
    ExtendHighS = [0x88, 0xa8, 0xc8, 0],
    ExtendLowU = [0x89, 0xa9, 0xc9, 0],
    ExtendHighU = [0x8a, 0xaa, 0xca, 0],
    ExtmulLowS = [0x9c, 0xbc, 0xdc, 0],
    ExtmulHighS = [0x9d, 0xbd, 0xdd, 0],
    ExtmulLowU = [0x9e, 0xbe, 0xde, 0],
    ExtmulHighU = [0x9f, 0xbf, 0xdf, 0],
    /// Adjacent elements added into one of twice the width.
    PairwiseS = [0x7c, 0x7e, 0, 0],
    PairwiseU = [0x7d, 0x7f, 0, 0],
    /// Elements of twice the width (signed) saturated to this size, of a then of b.
    NarrowS = [0x65, 0x85, 0, 0],
    NarrowU = [0x66, 0x86, 0, 0],
    FAdd = [0, 0, 0xe4, 0xf0],
    FSub = [0, 0, 0xe5, 0xf1],
    FMul = [0, 0, 0xe6, 0xf2],
    FDiv = [0, 0, 0xe7, 0xf3],
    FMin = [0, 0, 0xe8, 0xf4],
    FMax = [0, 0, 0xe9, 0xf5],
    FSqrt = [0, 0, 0xe3, 0xef],
    FAbs = [0, 0, 0xe0, 0xec],
    FNeg = [0, 0, 0xe1, 0xed],
    FCeil = [0, 0, 0x67, 0x74],
    FFloor = [0, 0, 0x68, 0x75],
    FTrunc = [0, 0, 0x69, 0x7a],
    FNearest = [0, 0, 0x6a, 0x94],
    FEq = [0, 0, 0x41, 0x47],
    FLt = [0, 0, 0x43, 0x49],
    FGt = [0, 0, 0x44, 0x4a],
    FLe = [0, 0, 0x45, 0x4b],
    FGe = [0, 0, 0x46, 0x4c],
    /// a * b + c, rounded once (relaxed SIMD where the engine fuses it: Lanes::fused()).
    Madd = [0, 0, 0x105, 0x107],
    /// To integers of the same width, saturated, a NaN zero; and back. Of 64 bits WebAssembly has only the scalar
    /// operations, one for each lane.
    TruncS = [0, 0, 0xf8, 0],
    TruncU = [0, 0, 0xf9, 0],
    ConvertS = [0, 0, 0xfa, 0],
    ConvertU = [0, 0, 0xfb, 0],
    /// Two doubles to singles (the upper half zero); the lower two singles to doubles.
    Demote = [0, 0, 0, 0x5e],
    Promote = [0, 0, 0x5f, 0],
}

/// The opcode of `op` on elements of `size`.
pub(crate) fn opcode(op: Op, size: u32) -> u32 {
    CODES[op as usize][size as usize] as u32
}

/// Where the bytes of a shuffle come from: byte i is byte ((i >> s) << t) + (i & m) + c of the operands taken as one
/// sequence, modulo `wrap` (16: of the first, 32: of both); with `gap`, 8 more where that is 8 or more (the second
/// operand's lower half, of 64-bit vectors).
#[derive(Clone, Copy)]
pub(crate) struct Bytes {
    pub s: u32,
    pub t: u32,
    pub m: u32,
    pub c: u32,
    pub gap: bool,
    pub wrap: u32,
}
impl Bytes {
    #[inline(always)]
    pub(crate) fn new(s: u32, t: u32, m: u32, c: u32, gap: bool, wrap: u32) -> Bytes {
        Bytes { s, t, m, c, gap, wrap }
    }
    /// The indices, lane by lane (a constant where the pattern is one).
    #[inline(always)]
    pub(crate) fn indices(self) -> v128 {
        let i = u8x16(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);
        let x = i8x16_add(i8x16_add(i8x16_shl(u8x16_shr(i, self.s), self.t), v128_and(i, u8x16_splat(self.m as u8))), u8x16_splat(self.c as u8));
        let x = if self.gap { i8x16_add(x, v128_and(u8x16_ge(x, u8x16_splat(8)), u8x16_splat(8))) } else { x };
        v128_and(x, u8x16_splat(self.wrap as u8 - 1))
    }
    /// The table for shuffle().
    #[inline(never)]
    pub(crate) fn table(self) -> [u8; 16] {
        unsafe { core::mem::transmute(self.indices()) }
    }
}

/// What of a result goes into the destination.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Put {
    /// All of it.
    All,
    /// The lower half, the upper zero.
    Low,
    /// The lower half into the upper half of the destination, whose lower half stays (the second-half narrowings).
    High,
    /// The lowest element of 1 << size bytes, the rest zero (the scalar forms).
    Element(u32),
}

/// Who runs this: the registers and WebAssembly's operations on them.
pub(crate) trait Lanes {
    /// A vector.
    type V: Copy;
    /// V[r].
    fn reg(&mut self, r: usize) -> Self::V;
    /// Every element of 1 << size bytes `v`.
    fn splat(&mut self, size: u32, v: u64) -> Self::V;
    /// Element `index` of 1 << size bytes of V[r] in every lane.
    fn dup(&mut self, r: usize, size: u32, index: u32) -> Self::V;
    fn un(&mut self, op: Op, size: u32, a: Self::V) -> Self::V;
    fn bin(&mut self, op: Op, size: u32, a: Self::V, b: Self::V) -> Self::V;
    /// Bitselect or Madd.
    fn tri(&mut self, op: Op, size: u32, a: Self::V, b: Self::V, c: Self::V) -> Self::V;
    /// Shl, ShrS or ShrU by 1 to one less than the elements' width.
    fn shift(&mut self, op: Op, size: u32, a: Self::V, by: u32) -> Self::V;
    /// Byte i becomes byte t[i] of a (0 to 15) or of b (16 to 31).
    fn shuffle(&mut self, a: Self::V, b: Self::V, t: [u8; 16]) -> Self::V;
    /// The same by a pattern.
    fn pattern(&mut self, a: Self::V, b: Self::V, p: Bytes) -> Self::V {
        self.shuffle(a, b, p.table())
    }
    /// FPSR.QC if x and y differ in what `lanes` keeps: a saturating operation saturated.
    fn qc(&mut self, x: Self::V, y: Self::V, lanes: Put);
    /// Whether Madd is had.
    fn fused(&self) -> bool;
    /// V[d] becomes `v` as `how` says. With `nan` (Some(double)) not if what goes in has a NaN of that precision:
    /// that is the handler's, element by element. False where it was not.
    fn put(&mut self, d: usize, v: Self::V, how: Put, nan: Option<bool>) -> bool;

    // The memory at `at` past the address of a structure's base register, which the caller has checked.
    /// 1 << size bytes (8 or 16), the rest zero.
    fn load(&mut self, at: u32, size: u32) -> Self::V;
    /// An element of 1 << size bytes in every lane.
    fn load_splat(&mut self, at: u32, size: u32) -> Self::V;
    /// `v` with lane `lane` (of 1 << size bytes) from memory.
    fn load_lane(&mut self, v: Self::V, at: u32, size: u32, lane: u32) -> Self::V;
    /// Lane `lane` of 1 << size bytes of `v` into memory; size 4 all of it.
    fn store(&mut self, v: Self::V, at: u32, size: u32, lane: u32);
}

// --- helpers --------------------------------------------------------------------------------------------------

/// All of the register (Q), or its lower half.
#[inline(always)]
fn whole(q: bool) -> Put {
    if q {
        Put::All
    } else {
        Put::Low
    }
}
/// The bytes from `from` on moved down to the bottom (what is above them does not matter).
#[inline(always)]
fn down<L: Lanes>(l: &mut L, v: L::V, from: u32) -> L::V {
    l.pattern(v, v, Bytes::new(4, 0, 15, from, false, 16))
}
/// Products; of bytes, from those of halfwords (the low byte of a product is that of the low bytes').
fn mul<L: Lanes>(l: &mut L, size: u32, a: L::V, b: L::V) -> L::V {
    if size != 0 {
        return l.bin(Op::Mul, size, a, b);
    }
    let low = l.bin(Op::Mul, 1, a, b);
    let x = l.shift(Op::ShrU, 1, a, 8);
    let y = l.shift(Op::ShrU, 1, b, 8);
    let p = l.bin(Op::Mul, 1, x, y);
    let high = l.shift(Op::Shl, 1, p, 8);
    let mask = l.splat(1, 0xff);
    l.tri(Op::Bitselect, 0, low, high, mask)
}
/// a > b, or with `ge` a >= b, signed or (`u`) not. WebAssembly compares 64-bit lanes only as signed: with the
/// signs flipped.
fn compare<L: Lanes>(l: &mut L, size: u32, u: bool, ge: bool, a: L::V, b: L::V) -> L::V {
    if u && size == 3 {
        let s = l.splat(3, 1 << 63);
        let x = l.bin(Op::Xor, 0, a, s);
        let y = l.bin(Op::Xor, 0, b, s);
        if !ge {
            return l.bin(Op::GtS, 3, x, y);
        }
        let lt = l.bin(Op::GtS, 3, y, x);
        return l.un(Op::Not, 0, lt);
    }
    let op = match (u, ge) {
        (false, false) => Op::GtS,
        (true, false) => Op::GtU,
        (false, true) => Op::GeS,
        (true, true) => Op::GeU,
    };
    l.bin(op, size, a, b)
}
/// Right by 0 to one less than the width, arithmetic (`sign`) or not.
fn shr<L: Lanes>(l: &mut L, size: u32, a: L::V, by: u32, sign: bool) -> L::V {
    if by == 0 {
        return a;
    }
    l.shift(if sign { Op::ShrS } else { Op::ShrU }, size, a, by)
}
/// Right by 1 to the element's width (WebAssembly's shifts take the amount modulo the width), rounding (adding half
/// of what goes) or not: the shift by one less, then by one, and the last bit shifted out added.
fn shr_round<L: Lanes>(l: &mut L, size: u32, a: L::V, right: u32, sign: bool, round: bool) -> L::V {
    let t = shr(l, size, a, right - 1, sign);
    let r = shr(l, size, t, 1, sign);
    if !round {
        return r;
    }
    let one = l.splat(size, 1);
    let last = l.bin(Op::And, 0, t, one);
    l.bin(Op::Add, size, r, last)
}
/// The elements of the lower half (or `high`: the upper) of 1 << size bytes, widened to twice that.
fn widen<L: Lanes>(l: &mut L, size: u32, sign: bool, high: bool, a: L::V) -> L::V {
    let op = match (sign, high) {
        (true, false) => Op::ExtendLowS,
        (true, true) => Op::ExtendHighS,
        (false, false) => Op::ExtendLowU,
        (false, true) => Op::ExtendHighU,
    };
    l.un(op, size, a)
}
/// The products of those elements, of twice the width.
fn extmul<L: Lanes>(l: &mut L, size: u32, sign: bool, high: bool, a: L::V, b: L::V) -> L::V {
    let op = match (sign, high) {
        (true, false) => Op::ExtmulLowS,
        (true, true) => Op::ExtmulHighS,
        (false, false) => Op::ExtmulLowU,
        (false, true) => Op::ExtmulHighU,
    };
    l.bin(op, size, a, b)
}
/// The low (or `high`) half of each element of 1 << size bytes (16 to 64 bits), packed into the lower 64 bits.
fn halves<L: Lanes>(l: &mut L, size: u32, high: bool, v: L::V) -> L::V {
    let h = 1 << (size - 1);
    l.pattern(v, v, Bytes::new(size - 1, size, h - 1, if high { h } else { 0 }, false, 16))
}
/// Elements of twice 1 << size bytes (size 0 or 1) saturated to that size, signed or not, from signed or unsigned
/// ones, into the lower 64 bits; FPSR.QC where that changed them (within `lanes` of the wide ones).
fn narrow_sat<L: Lanes>(l: &mut L, size: u32, sign: bool, from_signed: bool, v: L::V, lanes: Put) -> L::V {
    let r = if sign {
        l.bin(Op::NarrowS, size, v, v)
    } else if from_signed {
        l.bin(Op::NarrowU, size, v, v)
    } else {
        // (WebAssembly's narrowing takes its operands as signed.)
        let max = l.splat(size + 1, (1 << (8 << size)) - 1);
        let below = l.bin(Op::MinU, size + 1, v, max);
        halves(l, size + 1, false, below)
    };
    let back = widen(l, size, sign, false, r);
    l.qc(back, v, lanes);
    r
}
/// Of the two registers taken as one sequence (of their lower halves, without Q), the even elements and the odd.
fn pairs<L: Lanes>(l: &mut L, size: u32, q: bool, a: L::V, b: L::V) -> (L::V, L::V) {
    // Byte j of element k of the result is byte j of element 2k (2k + 1) of the sequence, where the second
    // register's bytes are 16 on, also without Q.
    let e = 1 << size;
    let even = l.pattern(a, b, Bytes::new(size, size + 1, e - 1, 0, !q, 32));
    let odd = l.pattern(a, b, Bytes::new(size, size + 1, e - 1, e, !q, 32));
    (even, odd)
}

// --- integer, three registers of one size ---------------------------------------------------------------------

/// Advanced SIMD three same, vector and scalar (simd.rs three_same()).
pub(crate) fn three_same<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let size = (w >> 22) & 3;
    let opcode = (w >> 11) & 31;
    let (n, m, d) = (rn(w), rm(w), rd(w));
    if opcode >= 24 {
        return fp_three_same(l, w);
    }
    if opcode == 3 {
        // The bitwise operations: `size` picks the operation. They have no scalar form.
        if scalar {
            return None;
        }
        let (a, b) = (l.reg(n), l.reg(m));
        let r = match (u, size) {
            (false, 0) => l.bin(Op::And, 0, a, b),
            (false, 1) => l.bin(Op::AndNot, 0, a, b),
            (false, 2) => l.bin(Op::Or, 0, a, b),
            (false, _) => {
                let nb = l.un(Op::Not, 0, b);
                l.bin(Op::Or, 0, a, nb)
            }
            (true, 0) => l.bin(Op::Xor, 0, a, b),
            // BSL, BIT, BIF: one of two operands by the bits of the third.
            (true, 1) => {
                let c = l.reg(d);
                l.tri(Op::Bitselect, 0, a, b, c)
            }
            (true, 2) => {
                let c = l.reg(d);
                l.tri(Op::Bitselect, 0, a, c, b)
            }
            (true, _) => {
                let c = l.reg(d);
                l.tri(Op::Bitselect, 0, c, a, b)
            }
        };
        return Some(l.put(d, r, whole(q), None));
    }
    if !three_same_defined(w) {
        return None;
    }
    let how = if scalar { Put::Element(size) } else { whole(q) };
    let (a, b) = (l.reg(n), l.reg(m));
    let r = match opcode {
        16 => l.bin(if u { Op::Sub } else { Op::Add }, size, a, b),
        // CMEQ; CMTST: some bit set in both.
        17 if u => l.bin(Op::Eq, size, a, b),
        17 => {
            let both = l.bin(Op::And, 0, a, b);
            let zero = l.splat(0, 0);
            l.bin(Op::Ne, size, both, zero)
        }
        // CMHI, CMGT; CMHS, CMGE.
        6 | 7 => compare(l, size, u, opcode == 7, a, b),
        12 => l.bin(if u { Op::MaxU } else { Op::MaxS }, size, a, b),
        13 => l.bin(if u { Op::MinU } else { Op::MinS }, size, a, b),
        19 if !u => mul(l, size, a, b),
        // URHADD of bytes and halfwords: WebAssembly's rounding average.
        2 if u && size < 2 => l.bin(Op::AvgrU, size, a, b),
        // SHADD, UHADD: (a & b) + (a ^ b) / 2; SRHADD, URHADD: (a | b) - (a ^ b) / 2; SHSUB, UHSUB:
        // (a ^ b) / 2 - (!a & b). Each is exact in the width of the elements.
        0 | 2 | 4 => {
            let x = l.bin(Op::Xor, 0, a, b);
            let half = shr(l, size, x, 1, !u);
            match opcode {
                0 => {
                    let and = l.bin(Op::And, 0, a, b);
                    l.bin(Op::Add, size, half, and)
                }
                2 => {
                    let or = l.bin(Op::Or, 0, a, b);
                    l.bin(Op::Sub, size, or, half)
                }
                _ => {
                    let borrow = l.bin(Op::AndNot, 0, b, a);
                    l.bin(Op::Sub, size, half, borrow)
                }
            }
        }
        // SQADD, UQADD, SQSUB, UQSUB of bytes and halfwords: WebAssembly's saturating ones, which saturated where
        // they differ from the wrapping ones.
        1 | 5 if size < 2 => {
            let (sat, wrap) = match (opcode == 1, u) {
                (true, false) => (Op::AddSatS, Op::Add),
                (true, true) => (Op::AddSatU, Op::Add),
                (false, false) => (Op::SubSatS, Op::Sub),
                (false, true) => (Op::SubSatU, Op::Sub),
            };
            let r = l.bin(sat, size, a, b);
            let plain = l.bin(wrap, size, a, b);
            l.qc(r, plain, how);
            r
        }
        // SABD, UABD; SABA, UABA: the larger less the smaller.
        14 | 15 => {
            let (max, min) = if u { (Op::MaxU, Op::MinU) } else { (Op::MaxS, Op::MinS) };
            let hi = l.bin(max, size, a, b);
            let lo = l.bin(min, size, a, b);
            let diff = l.bin(Op::Sub, size, hi, lo);
            if opcode == 15 {
                let c = l.reg(d);
                l.bin(Op::Add, size, diff, c)
            } else {
                diff
            }
        }
        // MLA, MLS.
        18 => {
            let p = mul(l, size, a, b);
            let c = l.reg(d);
            if u {
                l.bin(Op::Sub, size, c, p)
            } else {
                l.bin(Op::Add, size, p, c)
            }
        }
        // SQRDMULH of halfwords: WebAssembly's Q15 multiplication, which saturates where both are -32768.
        22 if u && size == 1 => {
            let least = l.splat(1, 0x8000);
            let x = l.bin(Op::Eq, 1, a, least);
            let y = l.bin(Op::Eq, 1, b, least);
            let both = l.bin(Op::And, 0, x, y);
            let zero = l.splat(0, 0);
            l.qc(both, zero, how);
            l.bin(Op::Q15mulr, 1, a, b)
        }
        // ADDP (23), SMAXP, UMAXP (20), SMINP, UMINP (21): over the elements of n, then m, in pairs.
        20 | 21 | 23 => {
            let (even, odd) = pairs(l, size, q, a, b);
            let op = match (opcode, u) {
                (23, _) => Op::Add,
                (20, false) => Op::MaxS,
                (20, true) => Op::MaxU,
                (_, false) => Op::MinS,
                (_, true) => Op::MinU,
            };
            l.bin(op, size, even, odd)
        }
        _ => return Some(false),
    };
    Some(l.put(d, r, how, None))
}

/// Whether an integer form of three same (but the bitwise ones) is defined.
#[inline(always)]
fn three_same_defined(w: u32) -> bool {
    let (q, u, size, opcode) = (bit(w, 30), bit(w, 29), (w >> 22) & 3, (w >> 11) & 31);
    if bit(w, 28) {
        match opcode {
            1 | 5 | 9 | 11 => true,
            6 | 7 | 8 | 10 | 16 | 17 => size == 3,
            22 => size == 1 || size == 2,
            _ => false,
        }
    } else {
        (size != 3 || q)
            && match opcode {
                0 | 2 | 4 | 12 | 13 | 14 | 15 | 18 | 20 | 21 => size != 3,
                19 => size == 0 || (!u && size != 3),
                22 => size == 1 || size == 2,
                23 => !u,
                _ => true,
            }
    }
}

// --- floating point, three registers --------------------------------------------------------------------------

// What fp_three_same() and indexed() do besides float.rs arith().
pub(crate) const F_MLA: u32 = 100;
pub(crate) const F_MLS: u32 = 101;
const F_CMEQ: u32 = 102;
const F_CMGE: u32 = 103;
const F_CMGT: u32 = 104;
const F_ACGE: u32 = 105;
const F_ACGT: u32 = 106;

/// The operation of float.rs arith() that is WebAssembly's, where it gives no NaN: FMAX and FMAXNM are the same then.
fn fop(op: u32) -> Option<Op> {
    Some(match op {
        F_ADD => Op::FAdd,
        F_SUB => Op::FSub,
        F_MUL | F_MULX => Op::FMul,
        F_DIV => Op::FDiv,
        F_MAX | F_MAXNM => Op::FMax,
        F_MIN | F_MINNM => Op::FMin,
        _ => return None,
    })
}

/// Of the floating-point forms of three same (opcodes 24 to 31), the operation (float.rs F_*, F_MLA ...), and
/// whether it is pairwise; None where undefined.
pub(crate) fn fp3(w: u32) -> Option<(u32, bool)> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let a = bit(w, 23);
    let double = bit(w, 22);
    let opcode = (w >> 11) & 31;
    let op = match (u, opcode, a) {
        (false, 24, false) => F_MAXNM,
        (false, 24, true) => F_MINNM,
        (false, 25, false) => F_MLA,
        (false, 25, true) => F_MLS,
        (false, 26, false) => F_ADD,
        (false, 26, true) => F_SUB,
        (false, 27, false) => F_MULX,
        (false, 28, false) => F_CMEQ,
        (false, 30, false) => F_MAX,
        (false, 30, true) => F_MIN,
        (false, 31, false) => F_RECPS,
        (false, 31, true) => F_RSQRTS,
        // The pairwise ones (FMAXNMP, FMINNMP, FADDP, FMAXP, FMINP) are those of opcodes 24, 26 and 30.
        (true, 24, false) => F_MAXNM,
        (true, 24, true) => F_MINNM,
        (true, 26, false) => F_ADD,
        (true, 26, true) => F_ABD,
        (true, 27, false) => F_MUL,
        (true, 28, false) => F_CMGE,
        (true, 28, true) => F_CMGT,
        (true, 29, false) => F_ACGE,
        (true, 29, true) => F_ACGT,
        (true, 30, false) => F_MAX,
        (true, 30, true) => F_MIN,
        (true, 31, false) => F_DIV,
        _ => return None,
    };
    let pairwise = u && (opcode == 24 || opcode == 30 || (opcode == 26 && !a));
    let ok = if scalar { matches!(op, F_MULX | F_CMEQ | F_RECPS | F_RSQRTS | F_CMGE | F_CMGT | F_ACGE | F_ACGT | F_ABD) } else { q || !double };
    if ok {
        Some((op, pairwise))
    } else {
        None
    }
}

fn fp_three_same<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let (op, pairwise) = fp3(w)?;
    let q = bit(w, 30);
    let double = bit(w, 22);
    let size = 2 + double as u32;
    let (n, m, d) = (rn(w), rm(w), rd(w));
    let how = if bit(w, 28) { Put::Element(size) } else { whole(q) };
    let (a, b) = (l.reg(n), l.reg(m));
    let (r, nan) = match op {
        F_CMEQ => (l.bin(Op::FEq, size, a, b), None),
        F_CMGE => (l.bin(Op::FGe, size, a, b), None),
        F_CMGT => (l.bin(Op::FGt, size, a, b), None),
        F_ACGE | F_ACGT => {
            let x = l.un(Op::FAbs, size, a);
            let y = l.un(Op::FAbs, size, b);
            (l.bin(if op == F_ACGE { Op::FGe } else { Op::FGt }, size, x, y), None)
        }
        // FMULX is FMUL but for zero times infinity, which gives a NaN here.
        _ if fop(op).is_some() => {
            let o = fop(op).unwrap_or(Op::FAdd);
            if pairwise {
                let (even, odd) = pairs(l, size, q, a, b);
                (l.bin(o, size, even, odd), Some(double))
            } else {
                (l.bin(o, size, a, b), Some(double))
            }
        }
        F_ABD => {
            let diff = l.bin(Op::FSub, size, a, b);
            (l.un(Op::FAbs, size, diff), Some(double))
        }
        // FMLA, FMLS: fused, with the first factor negated (as float.rs).
        F_MLA | F_MLS if l.fused() => {
            let x = if op == F_MLS { l.un(Op::FNeg, size, a) } else { a };
            let c = l.reg(d);
            (l.tri(Op::Madd, size, x, b, c), Some(double))
        }
        _ => return Some(false),
    };
    Some(l.put(d, r, how, nan))
}

// --- two registers --------------------------------------------------------------------------------------------

/// Advanced SIMD two-register misc, vector and scalar (simd.rs two_misc()).
pub(crate) fn two_misc<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    if let Some(p) = permutation(w) {
        return Some(rearrange(l, rd(w), &p));
    }
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let size = (w >> 22) & 3;
    let opcode = (w >> 12) & 31;
    let (n, d) = (rn(w), rd(w));
    if matches!(opcode, 12..=15 | 22..=31) {
        return fp_two_misc(l, w);
    }
    if !two_misc_defined(w) {
        return None;
    }
    let how = if scalar { Put::Element(size) } else { whole(q) };
    let a = l.reg(n);
    let r = match opcode {
        5 if size == 0 => l.un(if u { Op::Not } else { Op::Popcnt }, 0, a),
        // CMGE, CMGT, CMLE, CMEQ, CMLT with zero.
        8..=10 => {
            let zero = l.splat(0, 0);
            let op = match (opcode, u) {
                (8, true) => Op::GeS,
                (8, false) => Op::GtS,
                (9, true) => Op::LeS,
                (9, false) => Op::Eq,
                _ => Op::LtS,
            };
            l.bin(op, size, a, zero)
        }
        11 => l.un(if u { Op::Neg } else { Op::Abs }, size, a),
        // SADDLP, UADDLP, SADALP, UADALP of bytes and halfwords: WebAssembly's pairwise additions that widen.
        2 | 6 if size < 2 => {
            let p = l.un(if u { Op::PairwiseU } else { Op::PairwiseS }, size, a);
            if opcode == 6 {
                let c = l.reg(d);
                l.bin(Op::Add, size + 1, p, c)
            } else {
                p
            }
        }
        // SHLL, SHLL2.
        19 => {
            let x = widen(l, size, false, q, a);
            let r = l.shift(Op::Shl, size + 1, x, 8 << size);
            return Some(l.put(d, r, Put::All, None));
        }
        // SQXTUN, SQXTN, UQXTN to bytes and halfwords: WebAssembly's saturating narrowing.
        18 | 20 if size < 2 => {
            let lanes = if scalar { Put::Element(size + 1) } else { Put::All };
            let r = narrow_sat(l, size, opcode == 20 && !u, opcode == 18 || !u, a, lanes);
            let into = if scalar {
                Put::Element(size)
            } else if q {
                Put::High
            } else {
                Put::Low
            };
            return Some(l.put(d, r, into, None));
        }
        _ => return Some(false),
    };
    Some(l.put(d, r, how, None))
}

/// Whether an integer form of two-register misc (but the rearrangements) is defined.
#[inline(always)]
fn two_misc_defined(w: u32) -> bool {
    let (q, u, size, opcode) = (bit(w, 30), bit(w, 29), (w >> 22) & 3, (w >> 12) & 31);
    if bit(w, 28) {
        match opcode {
            3 | 7 => true,
            8 | 9 | 11 => size == 3,
            10 => size == 3 && !u,
            18 => u && size != 3,
            20 => size != 3,
            _ => false,
        }
    } else {
        (size != 3 || q)
            && match opcode {
                2 | 4 | 6 | 20 => size != 3,
                3 | 7 | 8 | 9 | 11 => true,
                5 => size == 0 || (u && size == 1),
                10 => !u,
                18 | 19 => u && size != 3,
                _ => false,
            }
    }
}

/// What the floating-point two-register forms do (float.rs's rounding modes: 0 to nearest, 1 up, 2 down, 3 toward
/// zero, 4 away from zero; FPCR's is taken as to nearest).
#[derive(Clone, Copy)]
pub(crate) enum Fp2 {
    /// FCMGT, FCMGE, FCMEQ (F_CMGT ...), FCMLE, FCMLT (Z_*) with zero.
    CmpZero(u32),
    Abs,
    Neg,
    Round(u32),
    ToInt(u32),
    FromInt,
    URecip,
    Recip(u32),
    Sqrt,
}
// FCMLE and FCMLT with zero.
pub(crate) const Z_LE: u32 = 200;
pub(crate) const Z_LT: u32 = 201;

/// Of the floating-point forms of two-register misc but the conversions between precisions (opcodes 22, 23), what it
/// is; None where undefined.
pub(crate) fn fp2(w: u32) -> Option<Fp2> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let a = bit(w, 23);
    let double = bit(w, 22);
    let opcode = (w >> 12) & 31;
    let op = match (opcode, a, u) {
        (12, true, _) => Fp2::CmpZero(if u { F_CMGE } else { F_CMGT }),
        (13, true, false) => Fp2::CmpZero(F_CMEQ),
        // FCMLE, FCMLT: zero compared with the element.
        (13, true, true) => Fp2::CmpZero(Z_LE),
        (14, true, false) => Fp2::CmpZero(Z_LT),
        (15, true, false) if !scalar => Fp2::Abs,
        (15, true, true) if !scalar => Fp2::Neg,
        (24, false, false) if !scalar => Fp2::Round(0),
        (25, false, false) if !scalar => Fp2::Round(2),
        (24, true, false) if !scalar => Fp2::Round(1),
        (25, true, false) if !scalar => Fp2::Round(3),
        (24, false, true) if !scalar => Fp2::Round(4),
        (25, _, true) if !scalar => Fp2::Round(0),
        (26, false, _) => Fp2::ToInt(0),
        (26, true, _) => Fp2::ToInt(1),
        (27, false, _) => Fp2::ToInt(2),
        (27, true, _) => Fp2::ToInt(3),
        (28, false, _) => Fp2::ToInt(4),
        (28, true, _) if !scalar && !double => Fp2::URecip,
        (29, false, _) => Fp2::FromInt,
        (29, true, _) => Fp2::Recip(if u { E_RSQRT } else { E_RECIP }),
        (31, true, false) if scalar => Fp2::Recip(E_RECPX),
        (31, true, true) if !scalar => Fp2::Sqrt,
        _ => return None,
    };
    if double && !q && !scalar {
        None
    } else {
        Some(op)
    }
}

/// The rounding to integral of mode 0 to 3.
const ROUND: [Op; 4] = [Op::FNearest, Op::FCeil, Op::FFloor, Op::FTrunc];

fn fp_two_misc<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let double = bit(w, 22);
    let opcode = (w >> 12) & 31;
    let (n, d) = (rn(w), rd(w));
    // Between precisions: FCVTN, FCVTN2, FCVTXN; FCVTL, FCVTL2.
    if (opcode == 22 || (opcode == 23 && !u && !scalar)) && !bit(w, 23) {
        if opcode == 22 && ((u && !double) || (scalar && !u)) {
            return None;
        }
        let a = l.reg(n);
        return Some(match (opcode, u, double, scalar) {
            // FCVTN of doubles: WebAssembly's demotion.
            (22, false, true, false) => {
                let r = l.un(Op::Demote, 3, a);
                l.put(d, r, if q { Put::High } else { Put::Low }, Some(false))
            }
            // FCVTL of singles: WebAssembly's promotion, of the upper half for FCVTL2.
            (23, _, true, _) => {
                let x = if q { down(l, a, 8) } else { a };
                let r = l.un(Op::Promote, 2, x);
                l.put(d, r, Put::All, Some(true))
            }
            _ => false,
        });
    }
    let op = fp2(w)?;
    let size = 2 + double as u32;
    let how = if scalar { Put::Element(size) } else { whole(q) };
    let a = l.reg(n);
    let (r, nan) = match op {
        Fp2::Abs => (l.un(Op::FAbs, size, a), None),
        Fp2::Neg => (l.un(Op::FNeg, size, a), None),
        Fp2::CmpZero(c) => {
            let zero = l.splat(size, 0);
            let op = match c {
                F_CMGE => Op::FGe,
                F_CMGT => Op::FGt,
                F_CMEQ => Op::FEq,
                Z_LE => Op::FLe,
                _ => Op::FLt,
            };
            (l.bin(op, size, a, zero), None)
        }
        Fp2::Round(mode) if mode < 4 => (l.un(ROUND[mode as usize], size, a), Some(double)),
        // FCVTNS, FCVTPS, FCVTMS, FCVTZS and the unsigned ones: rounded to integral first (a NaN stays one), then
        // WebAssembly's conversion, which saturates and gives zero for a NaN, as these do.
        Fp2::ToInt(mode) if mode < 4 => {
            let x = if mode == 3 { a } else { l.un(ROUND[mode as usize], size, a) };
            (l.un(if u { Op::TruncU } else { Op::TruncS }, size, x), None)
        }
        Fp2::FromInt => (l.un(if u { Op::ConvertU } else { Op::ConvertS }, size, a), None),
        Fp2::Sqrt => (l.un(Op::FSqrt, size, a), Some(double)),
        _ => return Some(false),
    };
    Some(l.put(d, r, how, nan))
}

// --- across, pairwise -----------------------------------------------------------------------------------------

/// SADDLV, UADDLV, ADDV, SMAXV, UMAXV, SMINV, UMINV, and FMAXNMV, FMINNMV, FMAXV, FMINV: the upper half of what is
/// left folded onto the lower until one element is.
pub(crate) fn across<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let mut size = (w >> 22) & 3;
    let opcode = (w >> 12) & 31;
    let (n, d) = (rn(w), rd(w));
    if opcode == 12 || opcode == 15 {
        // Of four singles only, in pairs and then the two results (Reduce()).
        if !u || size & 1 != 0 || !q {
            return None;
        }
        let op = if size == 0 { Op::FMax } else { Op::FMin };
        let a = l.reg(n);
        let odd = l.pattern(a, a, Bytes::new(3, 3, 3, 4, false, 16));
        let two = l.bin(op, 2, a, odd);
        let upper = down(l, two, 8);
        let r = l.bin(op, 2, two, upper);
        return Some(l.put(d, r, Put::Element(2), Some(false)));
    }
    if size == 3 || (size == 2 && !q) || !(opcode == 3 || opcode == 10 || opcode == 26 || (opcode == 27 && !u)) {
        return None;
    }
    let op = match (opcode, u) {
        (3 | 27, _) => Op::Add,
        (10, false) => Op::MaxS,
        (10, true) => Op::MaxU,
        (_, false) => Op::MinS,
        (_, true) => Op::MinU,
    };
    let mut v = l.reg(n);
    if opcode == 3 {
        // SADDLV, UADDLV: an element of twice the width, of the elements added in pairs first.
        v = if size < 2 {
            l.un(if u { Op::PairwiseU } else { Op::PairwiseS }, size, v)
        } else {
            let lo = widen(l, 2, !u, false, v);
            let hi = widen(l, 2, !u, true, v);
            l.bin(Op::Add, 3, lo, hi)
        };
        size += 1;
    }
    let mut bytes = if q { 16 } else { 8 };
    while bytes > 1 << size {
        bytes /= 2;
        let upper = down(l, v, bytes);
        v = l.bin(op, size, v, upper);
    }
    Some(l.put(d, v, Put::Element(size), None))
}

/// ADDP of the two 64-bit elements of a vector into a scalar; FADDP, FMAXP, FMINP, FMAXNMP, FMINNMP of two singles
/// or doubles.
pub(crate) fn scalar_pair<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let u = bit(w, 29);
    let size = (w >> 22) & 3;
    let opcode = (w >> 12) & 31;
    let (n, d) = (rn(w), rd(w));
    if !u {
        if size != 3 || opcode != 27 {
            return None;
        }
        let a = l.reg(n);
        let upper = down(l, a, 8);
        let r = l.bin(Op::Add, 3, a, upper);
        return Some(l.put(d, r, Put::Element(3), None));
    }
    let op = match (opcode, size >> 1) {
        (12, 0) | (15, 0) => Op::FMax,
        (12, _) | (15, _) => Op::FMin,
        (13, 0) => Op::FAdd,
        _ => return None,
    };
    let double = size & 1 != 0;
    let e = 2 + double as u32;
    let a = l.reg(n);
    let second = down(l, a, 1 << e);
    let r = l.bin(op, e, a, second);
    Some(l.put(d, r, Put::Element(e), Some(double)))
}

// --- three registers of different sizes -----------------------------------------------------------------------

/// Advanced SIMD three different, vector and scalar (simd.rs three_diff()): the long and wide additions and
/// subtractions, the narrowing high halves, the long absolute differences and multiplications.
pub(crate) fn three_diff<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let size = (w >> 22) & 3;
    let opcode = (w >> 12) & 15;
    let (n, m, d) = (rn(w), rm(w), rd(w));
    let ok = match opcode {
        9 | 11 | 13 => !u && (size == 1 || size == 2),
        14 => !u && !scalar && (size == 0 || size == 3),
        15 => false,
        _ => !scalar && size != 3,
    };
    if !ok {
        return None;
    }
    if scalar || matches!(opcode, 9 | 11 | 13 | 14) {
        return Some(false);
    }
    // The elements of a half (by `q`) widened, or multiplied into products of twice the width.
    let (a, b) = (l.reg(n), l.reg(m));
    let (sign, wide) = (!u, size + 1);
    let r = match opcode {
        0 | 2 | 5 | 7 => {
            let x = widen(l, size, sign, q, a);
            let y = widen(l, size, sign, q, b);
            match opcode {
                0 => l.bin(Op::Add, wide, x, y),
                2 => l.bin(Op::Sub, wide, x, y),
                _ => {
                    let diff = l.bin(Op::Sub, wide, x, y);
                    let abs = l.un(Op::Abs, wide, diff);
                    if opcode == 5 {
                        let c = l.reg(d);
                        l.bin(Op::Add, wide, abs, c)
                    } else {
                        abs
                    }
                }
            }
        }
        1 | 3 => {
            let y = widen(l, size, sign, q, b);
            l.bin(if opcode == 1 { Op::Add } else { Op::Sub }, wide, a, y)
        }
        8 | 10 | 12 => {
            let p = extmul(l, size, sign, q, a, b);
            if opcode == 12 {
                p
            } else {
                let c = l.reg(d);
                if opcode == 8 {
                    l.bin(Op::Add, wide, p, c)
                } else {
                    l.bin(Op::Sub, wide, c, p)
                }
            }
        }
        // ADDHN, RADDHN, SUBHN, RSUBHN: the high halves of the wide sums.
        _ => {
            let r = l.bin(if opcode == 4 { Op::Add } else { Op::Sub }, wide, a, b);
            let r = if u {
                let half = l.splat(wide, 1 << ((8 << size) - 1));
                l.bin(Op::Add, wide, r, half)
            } else {
                r
            };
            let h = halves(l, wide, true, r);
            return Some(l.put(d, h, if q { Put::High } else { Put::Low }, None));
        }
    };
    Some(l.put(d, r, Put::All, None))
}

// --- shifts by an immediate -----------------------------------------------------------------------------------

/// The shifts by an immediate, vector and scalar (simd.rs shift_imm()).
pub(crate) fn shift_imm<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let immh = (w >> 19) & 15;
    let immhb = (w >> 16) & 0x7f;
    let opcode = (w >> 11) & 31;
    let (n, d) = (rn(w), rd(w));
    if immh == 0 {
        return None;
    }
    let size = 31 - immh.leading_zeros();
    let bits = 8u32 << size;
    // By 1 to the element's width to the right, by 0 to one less than it to the left.
    let right = 2 * bits - immhb;
    let left = immhb - bits;
    if !shift_imm_defined(w) {
        return None;
    }
    let how = if scalar { Put::Element(size) } else { whole(q) };
    let a = l.reg(n);
    let r = match opcode {
        // SSHR, USHR, SSRA, USRA, SRSHR, URSHR, SRSRA, URSRA.
        0 | 2 | 4 | 6 => {
            let r = shr_round(l, size, a, right, !u, opcode >= 4);
            if opcode & 2 != 0 {
                let c = l.reg(d);
                l.bin(Op::Add, size, r, c)
            } else {
                r
            }
        }
        // SHL.
        10 if !u => {
            if left == 0 {
                a
            } else {
                l.shift(Op::Shl, size, a, left)
            }
        }
        // SRI, SLI: into the destination, whose bits the shift leaves empty stay.
        8 | 10 => {
            let ones = l.splat(3, u64::MAX);
            let (r, mask) = if opcode == 8 {
                (shr_round(l, size, a, right, false, false), shr_round(l, size, ones, right, false, false))
            } else if left == 0 {
                (a, ones)
            } else {
                (l.shift(Op::Shl, size, a, left), l.shift(Op::Shl, size, ones, left))
            };
            let c = l.reg(d);
            l.tri(Op::Bitselect, 0, r, c, mask)
        }
        // SSHLL, USHLL (and their second-half forms): widened, then shifted left.
        20 => {
            let x = widen(l, size, !u, q, a);
            let r = if left == 0 { x } else { l.shift(Op::Shl, size + 1, x, left) };
            return Some(l.put(d, r, Put::All, None));
        }
        // SHRN, RSHRN; SQSHRUN, SQRSHRUN; SQSHRN, SQRSHRN, UQSHRN, UQRSHRN: the wide elements shifted right (rounding),
        // then their low halves, or saturated (to bytes and halfwords: WebAssembly's narrowing).
        16..=19 if !scalar && ((opcode < 18 && !u) || size < 2) => {
            let wide = size + 1;
            let from_signed = if opcode < 18 { u } else { !u };
            let r = shr_round(l, wide, a, right, from_signed, opcode & 1 != 0);
            let r = if opcode < 18 && !u { halves(l, wide, false, r) } else { narrow_sat(l, size, opcode >= 18 && !u, from_signed, r, Put::All) };
            return Some(l.put(d, r, if q { Put::High } else { Put::Low }, None));
        }
        // SCVTF, UCVTF with `right` bits after the point: converted, then scaled by 2^-right, which is exact (the
        // result is at least 2^-64). FCVTZS, FCVTZU: scaled by 2^right first (exact, or infinite and so saturating).
        28 => {
            let x = l.un(if u { Op::ConvertU } else { Op::ConvertS }, size, a);
            let scale = l.splat(size, power(size, -(right as i32)));
            l.bin(Op::FMul, size, x, scale)
        }
        31 => {
            let scale = l.splat(size, power(size, right as i32));
            let x = l.bin(Op::FMul, size, a, scale);
            l.un(if u { Op::TruncU } else { Op::TruncS }, size, x)
        }
        _ => return Some(false),
    };
    Some(l.put(d, r, how, None))
}
/// Whether a shift by an immediate (immh not zero) is defined.
#[inline(always)]
fn shift_imm_defined(w: u32) -> bool {
    let (q, u, scalar, opcode) = (bit(w, 30), bit(w, 29), bit(w, 28), (w >> 11) & 31);
    let size = 31 - ((w >> 19) & 15).leading_zeros();
    // The forms of a whole vector need Q for 64-bit elements; the scalar ones of shifting are of 64 bits only.
    let plain = if scalar { size == 3 } else { q || size != 3 };
    match opcode {
        0 | 2 | 4 | 6 | 10 => plain,
        8 | 12 => u && if scalar { size == 3 || opcode == 12 } else { q || size != 3 },
        14 => scalar || q || size != 3,
        16 | 17 => size != 3 && (u || !scalar),
        18 | 19 => size != 3,
        20 => !scalar && size != 3,
        28 | 31 => size >= 2 && (scalar || q || size != 3),
        _ => false,
    }
}
/// 2^e as a single (size 2) or a double.
fn power(size: u32, e: i32) -> u64 {
    if size == 2 {
        ((127 + e) as u64) << 23
    } else {
        ((1023 + e) as u64) << 52
    }
}

// --- by element -----------------------------------------------------------------------------------------------

/// Advanced SIMD vector x indexed element, and scalar (simd.rs indexed()): one element of the second operand in
/// every lane, then on whole registers.
pub(crate) fn indexed<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let q = bit(w, 30);
    let u = bit(w, 29);
    let scalar = bit(w, 28);
    let size = (w >> 22) & 3;
    let (lo, mm, h) = ((w >> 21) & 1, (w >> 20) & 1, (w >> 11) & 1);
    let opcode = (w >> 12) & 15;
    let (n, d) = (rn(w), rd(w));
    if matches!(opcode, 1 | 5 | 9) {
        // FMLA, FMLS (U 0), FMUL, FMULX: singles or doubles.
        let double = size & 1 != 0;
        if size < 2 || (u && opcode != 9) || (double && (lo != 0 || (!q && !scalar))) {
            return None;
        }
        let index = if double { h } else { (h << 1) | lo };
        let m = ((mm << 4) | ((w >> 16) & 15)) as usize;
        let e = 2 + double as u32;
        let how = if scalar { Put::Element(e) } else { whole(q) };
        let y = l.dup(m, e, index);
        let x = l.reg(n);
        let r = match opcode {
            9 => l.bin(Op::FMul, e, x, y),
            _ if l.fused() => {
                let x = if opcode == 5 { l.un(Op::FNeg, e, x) } else { x };
                let c = l.reg(d);
                l.tri(Op::Madd, e, x, y, c)
            }
            _ => return Some(false),
        };
        return Some(l.put(d, r, how, Some(double)));
    }
    let long = matches!(opcode, 2 | 3 | 6 | 7 | 10 | 11);
    let ok = (size == 1 || size == 2)
        && match opcode {
            0 | 4 => u && !scalar,
            8 => !u && !scalar,
            2 | 6 | 10 => !scalar,
            3 | 7 | 11 | 12 | 13 => !u,
            _ => false,
        };
    if !ok {
        return None;
    }
    if scalar || !matches!(opcode, 0 | 2 | 4 | 6 | 8 | 10) {
        return Some(false);
    }
    // MUL, MLA, MLS; SMULL, UMULL, SMLAL, UMLAL, SMLSL, UMLSL.
    let (index, m) = if size == 1 { ((h << 2) | (lo << 1) | mm, ((w >> 16) & 15) as usize) } else { ((h << 1) | lo, ((w >> 16) & 31) as usize) };
    let y = l.dup(m, size, index);
    let x = l.reg(n);
    let r = if long {
        let p = extmul(l, size, !u, q, x, y);
        if opcode == 10 {
            p
        } else {
            let c = l.reg(d);
            if opcode == 2 {
                l.bin(Op::Add, size + 1, p, c)
            } else {
                l.bin(Op::Sub, size + 1, c, p)
            }
        }
    } else {
        let p = l.bin(Op::Mul, size, x, y);
        if opcode == 8 {
            p
        } else {
            let c = l.reg(d);
            if opcode == 0 {
                l.bin(Op::Add, size, p, c)
            } else {
                l.bin(Op::Sub, size, c, p)
            }
        }
    };
    Some(l.put(d, r, if long { Put::All } else { whole(q) }, None))
}

/// DUP (element) into a scalar: one element of V[n], the rest of V[d] zero.
pub(crate) fn scalar_copy<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let imm5 = (w >> 16) & 31;
    if imm5 & 15 == 0 {
        return None;
    }
    let size = imm5.trailing_zeros();
    let r = l.dup(rn(w), size, imm5 >> (size + 1));
    Some(l.put(rd(w), r, Put::Element(size), None))
}

// --- permutations and tables ----------------------------------------------------------------------------------

/// A rearrangement of bytes: V[d] becomes, byte by byte, byte `table[i]` of V[first] (0 to 15), of V[second]
/// (16 to 31), or zero (32 and on). The zero bytes are the upper half, or none.
pub(crate) struct Perm {
    pub first: usize,
    pub second: usize,
    pub table: [u8; 16],
}

/// UZP1/2, TRN1/2, ZIP1/2; EXT (bytes from the two registers taken as one sequence, from an index on); REV16, REV32,
/// REV64 (elements reversed within each container); XTN, XTN2 (the low half of each element, into the lower half of
/// the register or the upper): as rearrangements. None for any other instruction, or one undefined.
pub(crate) fn permutation(insn: u32) -> Option<Perm> {
    let q = bit(insn, 30);
    let size = (insn >> 22) & 3;
    let bytes = if q { 16 } else { 8 };
    let e = 1usize << size;
    let (n, m, d) = (rn(insn), rm(insn), rd(insn));
    let mut p = Perm { first: n, second: m, table: [32; 16] };
    // Element `k` of V[first] then V[second] taken as one sequence of `count` each, into element `i`.
    let mut put = |i: usize, k: usize, count: usize| {
        let from = if k < count { k * e } else { 16 + (k - count) * e };
        let mut j = 0;
        while j < e {
            p.table[i * e + j] = (from + j) as u8;
            j += 1;
        }
    };
    match decode(insn) {
        OP_SIMD_PERMUTE => {
            let op = (insn >> 12) & 7;
            let kind = op & 3;
            if (size == 3 && !q) || kind == 0 {
                return None;
            }
            let count = bytes >> size;
            // 0: the first of each pair or half, 1: the second.
            let part = (op >> 2) as usize;
            let mut i = 0;
            while i < count {
                let other = if i & 1 != 0 { count } else { 0 };
                put(
                    i,
                    match kind {
                        1 => 2 * i + part,
                        2 => (i & !1) + part + other,
                        _ => (i >> 1) + part * (count >> 1) + other,
                    },
                    count,
                );
                i += 1;
            }
        }
        OP_SIMD_EXT => {
            let index = ((insn >> 11) & 15) as usize;
            if index >= bytes {
                return None;
            }
            let mut i = 0;
            while i < bytes {
                let k = index + i;
                p.table[i] = if k < bytes { k } else { 16 + k - bytes } as u8;
                i += 1;
            }
        }
        OP_SIMD_2MISC => {
            let u = bit(insn, 29);
            match (insn >> 12) & 31 {
                opcode @ (0 | 1) => {
                    // REV64 (opcode 0, U 0), REV32 (opcode 0, U 1), REV16 (opcode 1).
                    let container = if opcode == 1 {
                        1
                    } else if u {
                        2
                    } else {
                        3
                    };
                    if size >= container || (opcode == 1 && u) {
                        return None;
                    }
                    let per = 1usize << (container - size);
                    let mut i = 0;
                    while i < bytes >> size {
                        put(i, i - i % per + (per - 1 - i % per), 16);
                        i += 1;
                    }
                    p.second = n;
                }
                18 if !u && size != 3 => {
                    // XTN to the lower half, the upper zero; XTN2 to the upper half, the lower kept.
                    p.first = d;
                    p.second = n;
                    let at = if q { 8 } else { 0 };
                    let mut i = 0;
                    while i < 8 {
                        p.table[i] = if q { i as u8 } else { 32 };
                        i += 1;
                    }
                    i = 0;
                    while i < 8 >> size {
                        let mut j = 0;
                        while j < e {
                            p.table[at + i * e + j] = (16 + 2 * i * e + j) as u8;
                            j += 1;
                        }
                        i += 1;
                    }
                    if !q {
                        i = 8;
                        while i < 16 {
                            p.table[i] = 32;
                            i += 1;
                        }
                    }
                }
                _ => return None,
            }
        }
        _ => return None,
    }
    Some(p)
}

/// A rearrangement into V[d].
fn rearrange<L: Lanes>(l: &mut L, d: usize, p: &Perm) -> bool {
    let (a, b) = (l.reg(p.first), l.reg(p.second));
    let r = l.shuffle(a, b, p.table.map(|x| x & 31));
    l.put(d, r, if p.table[8] >= 32 { Put::Low } else { Put::All }, None)
}

/// UZP, TRN, ZIP; EXT.
pub(crate) fn permute<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    let p = permutation(w)?;
    Some(rearrange(l, rd(w), &p))
}

/// TBL and TBX: bytes looked up in a table of one to four registers, each looked up by the indices less 16 for each
/// before it (16 and up give zero); an index outside the table gives zero, or (TBX) leaves the destination's byte.
pub(crate) fn tbl<L: Lanes>(l: &mut L, w: u32) -> bool {
    let len = ((w >> 13) & 3) + 1;
    let (n, m, d) = (rn(w), rm(w), rd(w));
    let index = l.reg(m);
    let mut r = index;
    let mut k = 0;
    while k < len {
        let t = l.reg((n + k as usize) & 31);
        let i = if k == 0 {
            index
        } else {
            let by = l.splat(0, 16 * k as u64);
            l.bin(Op::Sub, 0, index, by)
        };
        let x = l.bin(Op::Swizzle, 0, t, i);
        r = if k == 0 { x } else { l.bin(Op::Or, 0, r, x) };
        k += 1;
    }
    if bit(w, 12) {
        let old = l.reg(d);
        let past = l.splat(0, 16 * len as u64);
        let inside = l.bin(Op::LtU, 0, index, past);
        r = l.tri(Op::Bitselect, 0, r, old, inside);
    }
    l.put(d, r, whole(bit(w, 30)), None)
}

/// The rows here, for the translator: Some(true) where it was emitted.
pub(crate) fn vector<L: Lanes>(l: &mut L, w: u32) -> Option<bool> {
    match decode(w) {
        OP_SIMD_3SAME | OP_SIMD_SCALAR_3SAME => three_same(l, w),
        OP_SIMD_2MISC | OP_SIMD_SCALAR_2MISC => two_misc(l, w),
        OP_SIMD_SHIFT_IMM | OP_SIMD_SCALAR_SHIFT => shift_imm(l, w),
        OP_SIMD_3DIFF | OP_SIMD_SCALAR_3DIFF => three_diff(l, w),
        OP_SIMD_INDEXED | OP_SIMD_SCALAR_INDEXED => indexed(l, w),
        OP_SIMD_ACROSS => across(l, w),
        OP_SIMD_SCALAR_PAIR => scalar_pair(l, w),
        OP_SIMD_SCALAR_COPY => scalar_copy(l, w),
        OP_SIMD_PERMUTE | OP_SIMD_EXT => permute(l, w),
        OP_SIMD_TBL => Some(tbl(l, w)),
        _ => None,
    }
}

// --- loads and stores of structures ---------------------------------------------------------------------------

/// Bytes from up to four vectors taken as one sequence: byte i of the result is byte t[i] of it. From the first
/// two by one shuffle, then from each further one over what is there.
fn gather<L: Lanes>(l: &mut L, from: &[L::V], t: [u8; 16]) -> L::V {
    let second = from[if from.len() > 1 { 1 } else { 0 }];
    let mut r = l.shuffle(from[0], second, part(t, 0));
    let mut k = 2;
    while k < from.len() {
        let over = part(t, k as u8);
        if over != IOTA {
            r = l.shuffle(r, from[k], over);
        }
        k += 1;
    }
    r
}
const IOTA: [u8; 16] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
/// Of the bytes of t from vector k on (k = 0: the first two), where they are 16 on, the others where they are.
#[inline(never)]
fn part(t: [u8; 16], k: u8) -> [u8; 16] {
    let i = u8x16(0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);
    let v = unsafe { core::mem::transmute::<[u8; 16], v128>(t) };
    let r = if k == 0 {
        v128_and(v, u8x16_splat(31))
    } else {
        let at = i8x16_sub(v, u8x16_splat(16 * k));
        v128_bitselect(i8x16_add(at, u8x16_splat(16)), i, u8x16_lt(at, u8x16_splat(16)))
    };
    unsafe { core::mem::transmute(r) }
}
/// Where register s of a structure finds byte i in memory (LD2..LD4), or byte i of 16 bytes of memory from c on is
/// in the registers taken as one sequence (ST2..ST4): byte k is byte j of element e of register s, where k is
/// ((e * selem + s) << size) + j.
#[inline(never)]
fn interleave(load: bool, selem: u32, size: u32, s: u32, bytes: u32) -> [u8; 16] {
    let e = 1 << size;
    let mut t = [0u8; 16];
    let mut i = 0;
    while i < 16 {
        t[i as usize] = if load {
            if i < bytes {
                ((((i >> size) * selem + s) << size) + (i & (e - 1))) as u8
            } else {
                0
            }
        } else {
            let k = (s + i) >> size;
            (16 * (k % selem) + (((k / selem) << size) + (i & (e - 1)))) as u8
        };
        i += 1;
    }
    t
}

/// LD1..LD4, ST1..ST4 of multiple structures: registers in a structure, structures one after another, and the bytes
/// of all; None where undefined.
pub(crate) fn multiple(w: u32) -> Option<(u32, u32, u32)> {
    let (selem, rpt) = match (w >> 12) & 15 {
        0 => (4, 1),
        2 => (1, 4),
        4 => (3, 1),
        6 => (1, 3),
        7 => (1, 1),
        8 => (2, 1),
        10 => (1, 2),
        _ => return None,
    };
    let q = bit(w, 30);
    if (w >> 10) & 3 == 3 && !q && selem > 1 {
        return None;
    }
    Some((selem, rpt, (if q { 16 } else { 8 }) * selem * rpt))
}

/// Does LD1..LD4 or ST1..ST4 of multiple structures (multiple()): whole registers (LD1, ST1 of one to four), or
/// elements interleaved across two to four registers, by shuffles of what memory has (byte k is byte j of element e
/// of register s, where k is ((e * selem + s) << size) + j).
pub(crate) fn multi<L: Lanes>(l: &mut L, w: u32, selem: u32, rpt: u32) {
    let q = bit(w, 30);
    let size = (w >> 10) & 3;
    let load = bit(w, 22);
    let t = rd(w);
    let bytes = if q { 16 } else { 8 };
    let at = |r: u32| (t + r as usize) & 31;
    if selem == 1 {
        let mut i = 0;
        while i < rpt {
            if load {
                let v = l.load(i * bytes, 3 + q as u32);
                l.put(at(i), v, Put::All, None);
            } else {
                let v = l.reg(at(i));
                l.store(v, i * bytes, 3 + q as u32, 0);
            }
            i += 1;
        }
        return;
    }
    let total = bytes * selem;
    let chunks = (total + 15) / 16;
    // Of 16 bytes of memory, or the last 8.
    let half = |c: u32| if 16 * c + 16 <= total { 4 } else { 3 };
    let mut v = [l.splat(0, 0); 4];
    if load {
        let mut c = 0;
        while c < chunks {
            v[c as usize] = l.load(16 * c, half(c));
            c += 1;
        }
        let mut s = 0;
        while s < selem {
            let r = gather(l, &v[..chunks as usize], interleave(true, selem, size, s, bytes));
            l.put(at(s), r, whole(q), None);
            s += 1;
        }
    } else {
        let mut s = 0;
        while s < selem {
            v[s as usize] = l.reg(at(s));
            s += 1;
        }
        let mut c = 0;
        while c < chunks {
            let r = gather(l, &v[..selem as usize], interleave(false, selem, size, 16 * c, 16));
            l.store(r, 16 * c, half(c), 0);
            c += 1;
        }
    }
}

/// LD1..LD4, ST1..ST4 of a single structure, and LD1R..LD4R: registers in the structure, the size of an element,
/// the lane (None: LD1R..LD4R, into every lane), and the bytes of all; None where undefined.
pub(crate) fn single(w: u32) -> Option<(u32, u32, Option<u32>, u32)> {
    let q = bit(w, 30) as u32;
    let opcode = (w >> 13) & 7;
    let s = (w >> 12) & 1;
    let size = (w >> 10) & 3;
    let selem = (((opcode & 1) << 1) | ((w >> 21) & 1)) + 1;
    let (scale, lane) = match opcode >> 1 {
        3 => {
            if !bit(w, 22) || s != 0 {
                return None;
            }
            (size, None)
        }
        0 => (0, Some((q << 3) | (s << 2) | size)),
        1 if size & 1 == 0 => (1, Some((q << 2) | (s << 1) | (size >> 1))),
        2 if size == 0 => (2, Some((q << 1) | s)),
        2 if size == 1 && s == 0 => (3, Some(q)),
        _ => return None,
    };
    Some((selem, scale, lane, selem << scale))
}

/// Does LD1..LD4, ST1..ST4 of a single structure (single()): one element of each of one to four registers, the
/// others as they are; or LD1R..LD4R, one element into all of each register's.
pub(crate) fn one<L: Lanes>(l: &mut L, w: u32, selem: u32, scale: u32, lane: Option<u32>) {
    let t = rd(w);
    let mut k = 0;
    while k < selem {
        let r = (t + k as usize) & 31;
        let at = k << scale;
        match lane {
            None => {
                let v = l.load_splat(at, scale);
                l.put(r, v, whole(bit(w, 30)), None);
            }
            Some(i) if bit(w, 22) => {
                let old = l.reg(r);
                let v = l.load_lane(old, at, scale, i);
                l.put(r, v, Put::All, None);
            }
            Some(i) => {
                let v = l.reg(r);
                l.store(v, at, scale, i);
            }
        }
        k += 1;
    }
}
