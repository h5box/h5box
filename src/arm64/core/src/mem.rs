//! The guest's memory: the linear memory itself, at the guest's addresses.

use crate::cpu::Cpu;
use core::arch::wasm32::{memory_grow, memory_size};

#[inline(always)]
pub unsafe fn rd8(a: u64) -> u8 {
    *(a as usize as *const u8)
}
#[inline(always)]
pub unsafe fn rd16(a: u64) -> u16 {
    (a as usize as *const u16).read_unaligned()
}
#[inline(always)]
pub unsafe fn rd32(a: u64) -> u32 {
    (a as usize as *const u32).read_unaligned()
}
#[inline(always)]
pub unsafe fn rd64(a: u64) -> u64 {
    (a as usize as *const u64).read_unaligned()
}
#[inline(always)]
pub unsafe fn wr8(a: u64, v: u8) {
    *(a as usize as *mut u8) = v
}
#[inline(always)]
pub unsafe fn wr16(a: u64, v: u16) {
    (a as usize as *mut u16).write_unaligned(v)
}
#[inline(always)]
pub unsafe fn wr32(a: u64, v: u32) {
    (a as usize as *mut u32).write_unaligned(v)
}
#[inline(always)]
pub unsafe fn wr64(a: u64, v: u64) {
    (a as usize as *mut u64).write_unaligned(v)
}

/// Reads 1 << size bytes at `a`, zero-extended.
#[inline(always)]
pub unsafe fn load(a: u64, size: u32) -> u64 {
    match size {
        0 => rd8(a) as u64,
        1 => rd16(a) as u64,
        2 => rd32(a) as u64,
        _ => rd64(a),
    }
}

#[inline(always)]
pub unsafe fn store(a: u64, size: u32, v: u64) {
    match size {
        0 => wr8(a, v as u8),
        1 => wr16(a, v as u16),
        2 => wr32(a, v as u32),
        _ => wr64(a, v),
    }
}

/// The memory's size in bytes now.
#[inline(always)]
pub fn size_now() -> u64 {
    (memory_size(0) as u64) << 16
}

/// The lowest address a program has anything at (elf.ts PIE_BASE; Linux's mmap_min_addr): below it are the core's
/// own constants, and an access there is a fault, as one through a null pointer is.
pub const LOW: u64 = 0x10000;

/// Whether [a, a + bytes) is inside the guest's memory: the linear memory from LOW up. An address with bits above
/// the memory's size is outside. When it is not, cpu.fault says where.
#[inline(always)]
pub fn inside(cpu: &mut Cpu, a: u64, bytes: u64) -> bool {
    a.wrapping_sub(LOW) <= cpu.limit - LOW - bytes || grown(cpu, a, bytes)
}

/// The same, after asking again how large the memory is: another thread may have grown it, and this one is told
/// lazily unless it asks with a grow of its own (by nothing).
#[cold]
#[inline(never)]
fn grown(cpu: &mut Cpu, a: u64, bytes: u64) -> bool {
    memory_grow(0, 0);
    cpu.limit = size_now();
    if a.wrapping_sub(LOW) <= cpu.limit - LOW - bytes {
        return true;
    }
    cpu.fault = a;
    false
}
