//! Decoding by the table of src/arm64/decode.ts (table.rs is generated from it).

use crate::table::{GROUP_OPS, GROUP_START, MASKS, VALUES};

/// "Not one of the table's".
pub const OP_NONE: u8 = 0xff;

/// The index in the table of the operation `insn` encodes, or OP_NONE.
pub fn decode(insn: u32) -> u8 {
    let g = ((insn >> 25) & 15) as usize;
    let mut i = GROUP_START[g] as usize;
    let end = GROUP_START[g + 1] as usize;
    while i < end {
        unsafe {
            let op = *GROUP_OPS.get_unchecked(i) as usize;
            if insn & *MASKS.get_unchecked(op) == *VALUES.get_unchecked(op) {
                return op as u8;
            }
        }
        i += 1;
    }
    OP_NONE
}

/// DecodeBitMasks of the Arm ARM: the mask a logical immediate (N:immr:imms) stands for in a register of `size`
/// bits, or None for a reserved encoding.
pub fn logical_immediate(n: u32, immr: u32, imms: u32, size: u32) -> Option<u64> {
    let combined = (n << 6) | (!imms & 0x3f);
    if combined == 0 {
        return None;
    }
    let len = 31 - combined.leading_zeros();
    if len < 1 {
        return None;
    }
    let esize = 1u32 << len;
    if esize > size {
        return None;
    }
    let levels = esize - 1;
    let s = imms & levels;
    let r = immr & levels;
    if s == levels {
        return None;
    }
    let emask = if esize == 64 { u64::MAX } else { (1u64 << esize) - 1 };
    let mut elem = (1u64 << (s + 1)) - 1;
    if r != 0 {
        elem = ((elem >> r) | (elem << (esize - r))) & emask;
    }
    let mut out = 0u64;
    let mut i = 0;
    while i < size {
        out |= elem << i;
        i += esize;
    }
    Some(out)
}
