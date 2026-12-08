//! The state of one guest thread, as it lies in the thread's block of the process's memory. The TypeScript side
//! reads and writes the same bytes (src/arm64/cpu.ts): the offsets there and here are one layout, which
//! core_abi() lets a test compare.

/// Why core_run() returned (cpu.ts has the same numbers).
pub const EXIT_BUDGET: u32 = 0;
pub const EXIT_SVC: u32 = 1;
pub const EXIT_UNDEFINED: u32 = 2;
pub const EXIT_BREAK: u32 = 3;
pub const EXIT_FAULT: u32 = 4;
/// From the dispatch loop of translated code (jit.rs): pc is at an address worth translating, which the embedder does.
pub const EXIT_HOT: u32 = 6;
/// From the dispatch loop as well: code changed somewhere in the process (jit.rs), and the embedder drops what
/// this thread has translated of it before the run goes on.
pub const EXIT_SYNC: u32 = 7;

/// "No address" of the exclusive monitor.
pub const NO_EXCLUSIVE: u64 = u64::MAX;

/// What the monitor holds for an exclusive access at `a` (an address inside the memory, so below 2^32): the
/// address, and above it the form of the access: its size, and 4 more for a pair. An exclusive store succeeds only
/// at the address and in the form of the load that marked it: what was read is then compared at the store's size.
#[inline(always)]
pub const fn exclusive(a: u64, size: u32, pair: bool) -> u64 {
    a + (((size + 4 * pair as u32) as u64) << 32)
}

#[repr(C)]
pub struct Cpu {
    /// X0..X30 and, at index 31, SP.
    pub x: [u64; 32],
    pub pc: u64,
    /// N, Z, C, V in bits 31..28, as in PSTATE.
    pub nzcv: u32,
    /// Why the instruction that stopped the run stopped it (one of EXIT_*).
    pub exit: u32,
    pub tpidr: u64,
    pub fpcr: u32,
    pub fpsr: u32,
    /// The exclusive monitor: what LDXR marked (exclusive(); NO_EXCLUSIVE: nothing) and what was read there.
    pub excl_addr: u64,
    pub excl_val: u64,
    pub excl_val2: u64,
    /// The address of the access that faulted.
    pub fault: u64,
    /// V0..V31, low half first.
    pub v: [[u64; 2]; 32],
    /// Instructions completed, ever.
    pub icount: u64,
    /// The size of the memory in bytes, as last seen.
    pub limit: u64,
    /// Instructions that translated code completed, ever.
    pub translated: u64,
    /// Arrivals at an address before it is worth translating; 0: nothing is translated, everything interpreted.
    pub hot: u32,
    /// Entries in the table of regions.
    pub regions: u32,
    /// The changes of the process's code this thread has taken note of (CODE_EPOCH when it last dropped what it
    /// had translated of changed code).
    pub seen: u32,
    /// The flags as translated code keeps them between its regions (FLAGS_*; with the operands in fa and fb):
    /// nzcv is right wherever anything else runs (jit.rs brings one to the other).
    pub fk: u32,
    pub fa: u64,
    pub fb: u64,
}

/// How translated code keeps the flags (translate.rs): not known where the code is emitted (it is in a local); as
/// N, Z, C, V in bits 3..0 of the first operand; or as the operands of the subtraction, addition or logical
/// operation that set them (a 32-bit one uses their low halves).
pub const FLAGS_DYN: u8 = 0;
pub const FLAGS_NZCV: u8 = 1;
pub const FLAGS_SUB64: u8 = 2;
pub const FLAGS_SUB32: u8 = 3;
pub const FLAGS_ADD64: u8 = 4;
pub const FLAGS_ADD32: u8 = 5;
pub const FLAGS_LOGIC64: u8 = 6;
pub const FLAGS_LOGIC32: u8 = 7;

/// N, Z, C, V (bits 31..28) of flags kept as `kind` with operands `a` and `b`: what the helper of a module of
/// translated code works out (translate.rs helper()), for the dispatch loop.
pub fn flags_of(kind: u32, a: u64, b: u64) -> u32 {
    match kind as u8 {
        FLAGS_SUB64 => adc64(a, !b, 1).1,
        FLAGS_SUB32 => adc32(a as u32, !(b as u32), 1).1,
        FLAGS_ADD64 => adc64(a, b, 0).1,
        FLAGS_ADD32 => adc32(a as u32, b as u32, 0).1,
        FLAGS_LOGIC64 => logic_flags(a, true),
        FLAGS_LOGIC32 => logic_flags(a & 0xffff_ffff, false),
        _ => (a as u32) << 28,
    }
}

// What the threads of a process share about its code, at fixed addresses below LOW (mem.rs), above the core's
// constants (the build checks that they end below): there is one of it per process, a forked child has its copy,
// and no program can reach it.
/// How many times code was said to have changed, ever (u32, atomic).
pub const CODE_EPOCH: u32 = 0x8000;
/// Held (1) while a change is entered.
pub const CODE_LOCK: u32 = 0x8004;
/// The last CODE_CHANGES changes, as [from, to) pairs of addresses; change number n is at n % CODE_CHANGES.
pub const CODE_RING: u32 = 0x8008;
pub const CODE_CHANGES: u32 = 64;
/// Held (1) while a pair of 64-bit words is compared and stored (interp.rs pair_exchange()): Wasm has no atomic
/// access of 128 bits.
pub const PAIR_LOCK: u32 = 0x8208;
// From 0x8400: where the process mapped files for execution, which only the runtime uses (cpu.ts CODE_FILES).
/// One bit per 64 KiB of the address space: some thread has read code there to translate it.
pub const CODE_MAP: u32 = 0xc000;
pub const CODE_GRANULE: u32 = 16;

/// Offsets in the thread's block besides the CPU state at 0 (cpu.ts has the same).
pub const BLOCK_CORE_STACK_TOP: u32 = 0x20000;
pub const BLOCK_DECODE_CACHE: u32 = 0x20000;
pub const DECODE_CACHE_ENTRIES: u32 = 8192;
/// The table of translated regions and the count of arrivals (jit.rs).
pub const BLOCK_REGIONS: u32 = 0x30000;
pub const BLOCK_HEAT: u32 = 0x40000;
pub const BLOCK_BYTES: u32 = 0x50000;

impl Cpu {
    /// X[i], with register 31 reading as zero.
    #[inline(always)]
    pub fn xr(&self, i: usize) -> u64 {
        if i == 31 {
            0
        } else {
            unsafe { *self.x.get_unchecked(i & 31) }
        }
    }

    /// Sets X[i]; register 31 is discarded.
    #[inline(always)]
    pub fn xw(&mut self, i: usize, v: u64) {
        if i != 31 {
            unsafe { *self.x.get_unchecked_mut(i & 31) = v }
        }
    }

    /// X[i] with register 31 meaning SP.
    #[inline(always)]
    pub fn xsp(&self, i: usize) -> u64 {
        unsafe { *self.x.get_unchecked(i & 31) }
    }

    #[inline(always)]
    pub fn set_xsp(&mut self, i: usize, v: u64) {
        unsafe { *self.x.get_unchecked_mut(i & 31) = v }
    }

    /// X[i] or W[i] (zero-extended), by `sf`; register 31 reads as zero.
    #[inline(always)]
    pub fn reg(&self, i: usize, sf: bool) -> u64 {
        let v = self.xr(i);
        if sf {
            v
        } else {
            v & 0xffff_ffff
        }
    }

    /// Sets X[i], or W[i] from the low 32 bits of `v` (the upper half becomes zero).
    #[inline(always)]
    pub fn set_reg(&mut self, i: usize, sf: bool, v: u64) {
        self.xw(i, if sf { v } else { v & 0xffff_ffff })
    }

    #[inline(always)]
    pub fn reg_sp(&self, i: usize, sf: bool) -> u64 {
        let v = self.xsp(i);
        if sf {
            v
        } else {
            v & 0xffff_ffff
        }
    }

    #[inline(always)]
    pub fn set_reg_sp(&mut self, i: usize, sf: bool, v: u64) {
        self.set_xsp(i, if sf { v } else { v & 0xffff_ffff })
    }

    /// The flags as four bits: N 8, Z 4, C 2, V 1.
    #[inline(always)]
    pub fn flags(&self) -> u32 {
        self.nzcv >> 28
    }

    #[inline(always)]
    pub fn carry(&self) -> u32 {
        (self.nzcv >> 29) & 1
    }

    /// Whether condition `cond` (the four bits of the encoding) holds.
    #[inline(always)]
    pub fn cond(&self, cond: u32) -> bool {
        (unsafe { *COND.get_unchecked((cond & 15) as usize) } >> self.flags()) & 1 != 0
    }
}

const fn holds(cond: u32, f: u32) -> bool {
    let n = f & 8 != 0;
    let z = f & 4 != 0;
    let c = f & 2 != 0;
    let v = f & 1 != 0;
    let r = match cond >> 1 {
        0 => z,
        1 => c,
        2 => n,
        3 => v,
        4 => c && !z,
        5 => n == v,
        6 => n == v && !z,
        _ => return true,
    };
    if cond & 1 != 0 {
        !r
    } else {
        r
    }
}

/// For each condition, the sixteen values of the flags at which it holds, as a bit each.
static COND: [u16; 16] = {
    let mut table = [0u16; 16];
    let mut cond = 0;
    while cond < 16 {
        let mut f = 0;
        while f < 16 {
            if holds(cond, f) {
                table[cond as usize] |= 1 << f;
            }
            f += 1;
        }
        cond += 1;
    }
    table
};

/// The flags of a + b + carry in 64 bits, with the sum.
#[inline(always)]
pub fn adc64(a: u64, b: u64, carry: u64) -> (u64, u32) {
    let (s, c1) = a.overflowing_add(b);
    let (r, c2) = s.overflowing_add(carry);
    let v = (!(a ^ b) & (a ^ r)) >> 63;
    (r, ((r >> 63) as u32) << 31 | ((r == 0) as u32) << 30 | ((c1 | c2) as u32) << 29 | (v as u32) << 28)
}

#[inline(always)]
pub fn adc32(a: u32, b: u32, carry: u32) -> (u32, u32) {
    let (s, c1) = a.overflowing_add(b);
    let (r, c2) = s.overflowing_add(carry);
    let v = (!(a ^ b) & (a ^ r)) >> 31;
    (r, (r >> 31) << 31 | ((r == 0) as u32) << 30 | ((c1 | c2) as u32) << 29 | v << 28)
}

/// N and Z of a result of 64 or 32 bits, with C and V clear (the logical operations).
#[inline(always)]
pub fn logic_flags(r: u64, sf: bool) -> u32 {
    let n = if sf { (r >> 63) as u32 } else { (r >> 31) as u32 & 1 };
    n << 31 | ((r == 0) as u32) << 30
}
