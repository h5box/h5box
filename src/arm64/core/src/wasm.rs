//! Bytes of WebAssembly: a buffer the translator emits into, and the opcodes it uses.

/// A buffer of a fixed size. Writing past its end is not an error where it happens: the bytes are dropped and
/// `full` says so, which whoever emits looks at once, at the end.
pub struct Buf {
    base: *mut u8,
    pub len: usize,
    cap: usize,
    pub full: bool,
}

impl Buf {
    pub fn new(base: u32, cap: u32) -> Buf {
        Buf { base: base as usize as *mut u8, len: 0, cap: cap as usize, full: false }
    }

    pub fn ptr(&self) -> *const u8 {
        self.base
    }

    #[inline(never)]
    pub fn byte(&mut self, b: u8) {
        if self.len < self.cap {
            unsafe { *self.base.add(self.len) = b };
            self.len += 1;
        } else {
            self.full = true;
        }
    }

    #[inline(never)]
    pub fn uleb(&mut self, mut v: u32) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                self.byte(b);
                return;
            }
            self.byte(b | 0x80);
        }
    }

    #[inline(never)]
    pub fn sleb(&mut self, mut v: i64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if (v == 0 && b & 0x40 == 0) || (v == -1 && b & 0x40 != 0) {
                self.byte(b);
                return;
            }
            self.byte(b | 0x80);
        }
    }

    /// Appends `n` bytes from `from` (not from this buffer's own unwritten part).
    pub fn copy(&mut self, from: *const u8, n: usize) {
        if self.len + n > self.cap {
            self.full = true;
            return;
        }
        unsafe { core::ptr::copy(from, self.base.add(self.len), n) };
        self.len += n;
    }
}

pub const I32: u8 = 0x7f;
pub const I64: u8 = 0x7e;
pub const VOID: u8 = 0x40;

pub const UNREACHABLE: u8 = 0x00;
pub const BLOCK: u8 = 0x02;
pub const LOOP: u8 = 0x03;
pub const IF: u8 = 0x04;
pub const ELSE: u8 = 0x05;
pub const END: u8 = 0x0b;
pub const BR: u8 = 0x0c;
pub const BR_IF: u8 = 0x0d;
pub const BR_TABLE: u8 = 0x0e;
pub const RETURN: u8 = 0x0f;
pub const CALL: u8 = 0x10;
pub const CALL_INDIRECT: u8 = 0x11;
pub const RETURN_CALL: u8 = 0x12;
pub const RETURN_CALL_INDIRECT: u8 = 0x13;
pub const DROP: u8 = 0x1a;
pub const SELECT: u8 = 0x1b;
pub const LOCAL_GET: u8 = 0x20;
pub const LOCAL_SET: u8 = 0x21;
pub const LOCAL_TEE: u8 = 0x22;
pub const I32_LOAD: u8 = 0x28;
pub const I64_LOAD: u8 = 0x29;
pub const I32_LOAD8_S: u8 = 0x2c;
pub const I32_LOAD16_S: u8 = 0x2e;
pub const I64_LOAD8_S: u8 = 0x30;
pub const I64_LOAD8_U: u8 = 0x31;
pub const I64_LOAD16_S: u8 = 0x32;
pub const I64_LOAD16_U: u8 = 0x33;
pub const I64_LOAD32_S: u8 = 0x34;
pub const I64_LOAD32_U: u8 = 0x35;
pub const I32_STORE: u8 = 0x36;
pub const I64_STORE: u8 = 0x37;
pub const I64_STORE8: u8 = 0x3c;
pub const I64_STORE16: u8 = 0x3d;
pub const I64_STORE32: u8 = 0x3e;
pub const I32_CONST: u8 = 0x41;
pub const I64_CONST: u8 = 0x42;

// Comparisons and arithmetic are named by their i32 opcode; the i64 one is that plus a constant (cmp(), ar()).
pub const EQZ: u8 = 0x45;
pub const EQ: u8 = 0x46;
pub const NE: u8 = 0x47;
pub const LT_S: u8 = 0x48;
pub const LT_U: u8 = 0x49;
pub const GT_S: u8 = 0x4a;
pub const GT_U: u8 = 0x4b;
pub const LE_S: u8 = 0x4c;
pub const LE_U: u8 = 0x4d;
pub const GE_S: u8 = 0x4e;
pub const GE_U: u8 = 0x4f;
pub const CLZ: u8 = 0x67;
pub const ADD: u8 = 0x6a;
pub const SUB: u8 = 0x6b;
pub const MUL: u8 = 0x6c;
pub const DIV_S: u8 = 0x6d;
pub const DIV_U: u8 = 0x6e;
pub const AND: u8 = 0x71;
pub const OR: u8 = 0x72;
pub const XOR: u8 = 0x73;
pub const SHL: u8 = 0x74;
pub const SHR_S: u8 = 0x75;
pub const SHR_U: u8 = 0x76;
pub const ROTL: u8 = 0x77;
pub const ROTR: u8 = 0x78;

pub const I32_WRAP_I64: u8 = 0xa7;
pub const I64_EXTEND_I32_S: u8 = 0xac;
pub const I64_EXTEND_I32_U: u8 = 0xad;
pub const I32_EXTEND8_S: u8 = 0xc0;
pub const I32_EXTEND16_S: u8 = 0xc1;
pub const I64_EXTEND8_S: u8 = 0xc2;
pub const I64_EXTEND16_S: u8 = 0xc3;
pub const I64_EXTEND32_S: u8 = 0xc4;

/// The prefix of the atomic instructions, and those that access the memory, named by the opcode of their form
/// for a whole i32 (Em::atomic() gives the one for 64-bit operands and the access's size): the load, the store,
/// and those that read, modify and write.
pub const ATOMIC: u8 = 0xfe;
/// atomic.fence, after the prefix: orders every access before it against every access after it.
pub const FENCE: [u8; 2] = [0x03, 0x00];
pub const ATOMIC_LOAD: u8 = 0x10;
pub const ATOMIC_STORE: u8 = 0x17;
pub const RMW_ADD: u8 = 0x1e;
pub const RMW_AND: u8 = 0x2c;
pub const RMW_OR: u8 = 0x33;
pub const RMW_XOR: u8 = 0x3a;
pub const RMW_XCHG: u8 = 0x41;
pub const RMW_CMPXCHG: u8 = 0x48;

pub const F32: u8 = 0x7d;
pub const F64: u8 = 0x7c;
pub const F32_CONST: u8 = 0x43;
pub const F64_CONST: u8 = 0x44;
// Floating point is named by the opcode for doubles; that for singles is less a constant (fl()).
pub const F_EQ: u8 = 0x61;
pub const F_NE: u8 = 0x62;
pub const F_LT: u8 = 0x63;
pub const F_GT: u8 = 0x64;
pub const F_NEG: u8 = 0x9a;
pub const F_CEIL: u8 = 0x9b;
pub const F_FLOOR: u8 = 0x9c;
pub const F_TRUNC: u8 = 0x9d;
pub const F_NEAREST: u8 = 0x9e;
pub const F_SQRT: u8 = 0x9f;
pub const F_ADD: u8 = 0xa0;
pub const F_SUB: u8 = 0xa1;
pub const F_MUL: u8 = 0xa2;
pub const F_DIV: u8 = 0xa3;
pub const F_MIN: u8 = 0xa4;
pub const F_MAX: u8 = 0xa5;
/// From an integer (i32 signed, unsigned, then i64 signed, unsigned) to a single; to a double those plus 5.
pub const F32_CONVERT_I32_S: u8 = 0xb2;
pub const F32_DEMOTE_F64: u8 = 0xb6;
pub const F64_PROMOTE_F32: u8 = 0xbb;
/// The prefix of the conversions to an integer that saturate, and the first of them (i32 from a single, signed),
/// followed by from a single unsigned, from a double signed, unsigned, then the same to an i64.
pub const PREFIX_FC: u8 = 0xfc;
pub const TRUNC_SAT: u8 = 0x00;

pub const V128: u8 = 0x7b;
/// The prefix of SIMD, and what follows it (as a number).
pub const PREFIX_FD: u8 = 0xfd;
pub const V128_LOAD: u32 = 0x00;
pub const V128_STORE: u32 = 0x0b;
/// An element of 1 << size bytes from memory into every lane (8 bits, then 16, 32, 64).
pub const V128_LOAD8_SPLAT: u32 = 0x07;
pub const F32X4_EXTRACT_LANE: u32 = 0x1f;
pub const F32X4_REPLACE_LANE: u32 = 0x20;
pub const F64X2_EXTRACT_LANE: u32 = 0x21;
pub const F64X2_REPLACE_LANE: u32 = 0x22;
pub const V128_CONST: u32 = 0x0c;
pub const I8X16_SHUFFLE: u32 = 0x0d;
pub const F64X2_SPLAT: u32 = 0x14;
pub const F32X4_NE: u32 = 0x42;
pub const F64X2_NE: u32 = 0x48;
pub const V128_ANY_TRUE: u32 = 0x53;
/// A lane of 1 << size bytes: into all of a vector (i8x16.splat, then i16x8, i32x4, i64x2); out of one, signed
/// (8 and 16 bits; i32x4 and i64x2 have one form) and unsigned; into one.
pub const SPLAT: [u32; 4] = [0x0f, 0x10, 0x11, 0x12];
pub const EXTRACT_LANE_S: [u32; 4] = [0x15, 0x18, 0x1b, 0x1d];
pub const EXTRACT_LANE_U: [u32; 4] = [0x16, 0x19, 0x1b, 0x1d];
pub const REPLACE_LANE: [u32; 4] = [0x17, 0x1a, 0x1c, 0x1e];
pub const V128_AND: u32 = 0x4e;
pub const V128_ANDNOT: u32 = 0x4f;
pub const V128_OR: u32 = 0x50;
pub const V128_XOR: u32 = 0x51;
pub const I32X4_SHL: u32 = 0xab;
pub const I32X4_SHR_U: u32 = 0xad;
pub const I32X4_ADD: u32 = 0xae;
pub const F32X4_NEG: u32 = 0xe1;
pub const F64X2_NEG: u32 = 0xed;
/// Relaxed SIMD: a * b + c in each lane, rounded once or twice as the engine has it.
pub const F32X4_RELAXED_MADD: u32 = 0x105;
pub const F64X2_RELAXED_MADD: u32 = 0x107;
/// A lane of 1 << size bytes from memory into a vector, or from it to memory (8 bits, then 16, 32, 64).
pub const V128_LOAD8_LANE: u32 = 0x54;
pub const V128_STORE8_LANE: u32 = 0x58;
/// 32 or 64 bits from memory, the rest of the vector zero.
pub const V128_LOAD32_ZERO: u32 = 0x5c;
pub const V128_LOAD64_ZERO: u32 = 0x5d;

/// The floating-point operation `op` (named by its opcode for doubles) for doubles, or else singles.
#[inline(always)]
pub fn fl(op: u8, double: bool) -> u8 {
    if double {
        op
    } else if op <= F_GT {
        op - 6
    } else {
        op - 14
    }
}

/// The loads (zero-extending) and stores of 1 << size bytes with a 64-bit value.
pub const LOADS: [u8; 4] = [I64_LOAD8_U, I64_LOAD16_U, I64_LOAD32_U, I64_LOAD];
pub const STORES: [u8; 4] = [I64_STORE8, I64_STORE16, I64_STORE32, I64_STORE];

/// The comparison `op` (named by its i32 opcode) for 64-bit operands if `sf`.
#[inline(always)]
pub fn cmp(op: u8, sf: bool) -> u8 {
    if sf {
        op + 0x0b
    } else {
        op
    }
}

/// The arithmetic operation `op` (named by its i32 opcode) for 64-bit operands if `sf`.
#[inline(always)]
pub fn ar(op: u8, sf: bool) -> u8 {
    if sf {
        op + 0x12
    } else {
        op
    }
}

/// The comparison that holds when `op` does not.
pub fn inverse(op: u8) -> u8 {
    match op {
        EQ => NE,
        NE => EQ,
        LT_S => GE_S,
        GE_S => LT_S,
        LT_U => GE_U,
        GE_U => LT_U,
        GT_S => LE_S,
        LE_S => GT_S,
        GT_U => LE_U,
        _ => GT_U,
    }
}
