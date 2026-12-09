//! The translator: regions of A64 code into WebAssembly functions (docs/arm64-jit.md, 翻译).
//!
//! A region (region.rs) becomes one function
//!
//!   f(block: i32, left: i32, depth: i32) -> i32
//!
//! `block` is the thread's block, where the guest's registers are; `left` the instructions the run may still
//! execute; `depth` how many regions are waiting for this one to return. While the function runs, the registers
//! the region uses are locals: a general register where it is needed (flow()), the V registers (v128) all of them,
//! loaded where the function is entered and after a call. Whatever is set goes to the block as well, there and
//! then (set_reg_sp(), vput(), set_kind()): the block has every register and the flags wherever the function is
//! left or calls another, and the locals are not needed there. The address to go on at is left in the
//! block's pc. Its control flow is the region's own: loops are loops, and a branch inside the region is a branch
//! inside the function. The result is what is left of the budget, exactly (it may be below zero by less than a
//! region's length).
//!
//! Not every instruction has code of its own here. For the others the function calls the interpreter's handler
//! of the instruction's row (interp.rs called(), through the table of functions, which is this instance's as
//! well as the regions'), which works on the block: what it reads is there, and the registers it writes are
//! taken from there after it (effects(), veffects()). So what an instruction does is said once,
//! in the interpreter; the code here for the instructions that run most is that again, faster, and the same
//! vectors and programs check both. Of Advanced SIMD what WebAssembly does on whole registers is said once in
//! lanes.rs, which the interpreter runs and this emits (Em is a Lanes).
//!
//! A call (BL, BLR) is one of three things. Where the region followed it (region.rs), the procedure's blocks are
//! the function's, and its RET, if X30 is still the address after the call, is a branch to what comes after the
//! call. Otherwise the procedure's region is called (called()): the registers come from the block after it, and
//! when the function called returns with pc at the address after the call, this one goes on
//! there; with pc anywhere else, or nothing left of the budget, it returns in turn, and so do those waiting for
//! it, down to the dispatch loop. A RET in a function that was called (depth is not 0) is a return for that
//! reason, whatever X30 is: nothing is assumed of how the guest uses its calls, and the host's own call and
//! return are what makes them cheap. And where no region may wait any longer (DEPTH_MAX), a call is a way out
//! like the others.
//!
//! A function is left
//!   * to another region: by a tail call, of the function itself when the target is in the same module (which
//!     holds the regions found together), else of what the thread's table of regions has at the target's home slot
//!     (jit.rs); with nothing there it returns, and the dispatch loop goes on;
//!   * by the side, before an instruction that cannot be completed here (an access the bounds check refuses, a
//!     handler that did not complete): the result then has its top bit flipped, and the interpreter runs that
//!     instruction;
//!   * when the budget is used up, at a loop's header or where a function is entered.
//!
//! The flags are not computed where an instruction sets them. What is kept is the operation and its operands
//! (FK, FA, FB): a condition then is one comparison of the operands (`cmp x0, x1; b.lt` is `x0 < x1`), and N, Z, C
//! and V are only worked out where the operation that set them is not known when the code is emitted (a helper
//! function of the module does it). They are in the block the same way (cpu.rs FLAGS_*); the dispatch loop makes
//! N, Z, C and V of them for everything else (jit.rs).

use crate::cpu::*;
use crate::decode::{decode, logical_immediate};
use crate::fp::{fp_immediate, modimm, Modimm};
use crate::interp;
use crate::lanes::{self, opcode, Bytes, Lanes, Op, Put};
use crate::jit;
use crate::mem::size_now;
use crate::region::*;
use crate::table::*;
use crate::wasm::*;
use core::mem::offset_of;

/// How the flags are kept (FK): not known here (it is in the local), as N, Z, C, V in FA, or as the operands of
/// the subtraction, addition or logical operation that set them (FA and FB; a 32-bit one uses their low halves).
/// Between regions they are in the block the same way (cpu.rs FLAGS_*).
const K_DYN: u8 = FLAGS_DYN;
const K_NZCV: u8 = FLAGS_NZCV;
const K_SUB64: u8 = FLAGS_SUB64;
const K_SUB32: u8 = FLAGS_SUB32;
const K_ADD64: u8 = FLAGS_ADD64;
const K_ADD32: u8 = FLAGS_ADD32;
const K_LOGIC64: u8 = FLAGS_LOGIC64;
const K_LOGIC32: u8 = FLAGS_LOGIC32;
/// A block's out_kind before it is emitted, or when it was cut short: no edge leaves it.
const K_NOT_EMITTED: u8 = 0xff;

// Locals: the parameters (the last is how many regions are waiting for this one to return), then these, then one
// per general register used.
const L_BLOCK: u32 = 0;
const L_LEFT: u32 = 1;
const L_DEPTH: u32 = 2;
/// Where to go on, how (EL_*), and the instructions of the block done.
const L_EPC: u32 = 3;
const L_EL: u32 = 4;
const L_EN: u32 = 5;
const L_FK: u32 = 6;
const L_FA: u32 = 7;
const L_FB: u32 = 8;
const L_TA: u32 = 9;
const L_TB: u32 = 10;
const L_TC: u32 = 11;
const L_TD: u32 = 12;
/// The highest address less LOW that an access may have.
const L_LIM: u32 = 13;
const L_T32: u32 = 14;
/// Two doubles, then two singles: the operands of an operation in floating point, or its result.
const L_DA: u32 = 15;
const L_DB: u32 = 16;
const L_SA: u32 = 17;
const L_SB: u32 = 18;
const FIXED: [u8; 16] = [I64, I32, I32, I32, I64, I64, I64, I64, I64, I64, I64, I32, F64, F64, F32, F32];
const FIRST_X: u32 = 19;
/// Locals beyond the fixed ones at most: the general registers' (i64), the V registers' and one all zero (v128),
/// lanes.rs temporaries (v128), and crypto scalar cache + scratch temporaries (i32).
const SC_NONE: u8 = 0xff;
const SV_SLOTS: usize = 3;
const SE_SLOTS: usize = 2;
const SC_SCRATCH: usize = SV_SLOTS * 4 + SE_SLOTS;
const CTEMPS: usize = SC_SCRATCH + 9;
const MAX_LOCALS: usize = 32 + 33 + VTEMPS + CTEMPS;
/// The flags among the registers, where a set of them is a bit each.
const FLAGS_BIT: u64 = 1 << 32;

/// How a function is left: to what the table of regions has at the address; by the side; as a RET (to the region
/// that called this one, if one did); from EL_LINK on, to another region of the module.
const EL_TABLE: i32 = 0;
const EL_SIDE: i32 = 1;
const EL_RET: i32 = 2;
const EL_LINK: i32 = 3;

/// Regions waiting for one another's return at most: a call beyond that is a way out like any other.
const DEPTH_MAX: i32 = 64;
/// Places in a function where registers come from the block, at most: after a call, one a block.
const MAX_SPLICES: usize = MAX_BLOCKS;

/// No program has anything below this (mem.rs): an access there is left to the interpreter, which faults.
/// Translated code keeps address - LOW and gives LOW back as the access's offset.
const LOW: u32 = crate::mem::LOW as u32;
/// The last bytes of the memory are left to the interpreter too: one comparison then covers every access size.
const SLACK: u32 = 64;

/// Regions in one module at most, and the other regions of the module one region may link to.
pub const MAX_REGIONS: usize = 16;
const MAX_LINKS: usize = 12;
const MAX_LABELS: usize = 240;
/// Instructions in a region, unless the caller asks for fewer.
const REGION_INSNS: u32 = 600;

/// translate()'s flags: the engine has tail calls; only the region asked for (no others found from its exits);
/// every call is followed into the procedure called if that is small, whether the dispatch loop has seen the
/// procedure or not (region.rs FOLLOW_ALL: for tests); none is; fused multiply-add is the engine's (F_FMA).
pub const F_TAIL_CALLS: u32 = 1;
pub const F_SINGLE: u32 = 2;
pub const F_FOLLOW_ALL: u32 = 4;
pub const F_FOLLOW_NONE: u32 = 8;
/// The engine's relaxed multiply-add rounds once, for doubles and for singles (engine.ts fusedMadd()).
pub const F_FMA: u32 = 16;

// The arena translate() works in: what it tells the caller, the copy of the instructions the module is made from
// (region.rs), a function being put together, the module.
const ARENA_SOURCE: u32 = 0x1000;
const SOURCE_BYTES: u32 = 0x10000;
const ARENA_FUNCTION: u32 = ARENA_SOURCE + SOURCE_BYTES;
const FUNCTION_BYTES: u32 = 0x30000;
const ARENA_MODULE: u32 = ARENA_FUNCTION + FUNCTION_BYTES;
/// Room before the functions' bodies for the sections that precede them.
const HEADER_ROOM: u32 = 256;
pub const ARENA_MIN: u32 = ARENA_MODULE + HEADER_ROOM + 0x40000;

const M32: i64 = 0xffff_ffff;

#[derive(Clone, Copy, PartialEq)]
enum Label {
    Exit,
    Side,
    Loop(u8),
    Follow(u8),
    If,
}

/// The rows of the decode table a region may run through: those the translator has code of its own for (for some
/// encoding at least), and those whose handler in the interpreter it calls (interp.rs called()).
pub fn has(op: u8) -> bool {
    interp::called(op) != 0
        || matches!(
        op,
        OP_ADR
            | OP_ADDSUB_IMM
            | OP_LOGICAL_IMM
            | OP_MOVEWIDE
            | OP_BITFIELD
            | OP_EXTR
            | OP_HINT
            | OP_BARRIER
            | OP_CLREX
            | OP_SYS
            | OP_MSR
            | OP_MRS
            | OP_LDSTEXCL
            | OP_LDSTORD
            | OP_CAS
            | OP_LDR_LIT
            | OP_LDSTP
            | OP_LDST_IMM9
            | OP_LDST_ATOMIC
            | OP_LDST_REG
            | OP_LDST_UIMM
            | OP_LOGICAL_REG
            | OP_ADDSUB_SHIFT
            | OP_ADDSUB_EXT
            | OP_ADC
            | OP_CCMP
            | OP_CSEL
            | OP_DP2
            | OP_DP1
            | OP_DP3
            | OP_LDR_LIT_FP
            | OP_LDSTP_FP
            | OP_LDST_IMM9_FP
            | OP_LDST_REG_FP
            | OP_LDST_UIMM_FP
        )
}

/// What the handler of an instruction that is called (interp.rs called()) does to what a region keeps in locals:
/// the general registers it writes (a bit each; 31 is SP), and FLAGS_*. The registers it reads are in the block
/// already (set_reg_sp()). None: the instruction is not called (it is undefined, or its row is not one of those).
const FLAGS_READ: u8 = 1;
const FLAGS_WRITE: u8 = 2;
fn effects(w: u32) -> Option<(u32, u8)> {
    let d = w & 31;
    let n = (w >> 5) & 31;
    let m = (w >> 16) & 31;
    // A general register by its number where 31 is the zero register, and where it is SP.
    let x = |r: u32| if r == 31 { 0 } else { 1u32 << r };
    let sp = |r: u32| 1u32 << r;
    Some(match decode(w) {
        // IC IVAU is the interpreter's: the dispatch loop then takes note of the change before anything
        // translated runs again, whether an ISB follows or not.
        OP_SYS if (w >> 5) & 0x3fff == 0x1ba9 => return None,
        // DC ZVA and TPIDR_EL0 are emitted; of the rest, NZCV is the flags.
        OP_SYS => (0, 0),
        OP_MSR => (0, if (w >> 5) & 0x7fff == 0x5a10 { FLAGS_WRITE } else { 0 }),
        OP_MRS => (x(d), if (w >> 5) & 0x7fff == 0x5a10 { FLAGS_READ } else { 0 }),
        // LDXP: Rt and Rt2 from [Rn]. STXP: the status into Rs.
        OP_LDSTEXCL_PAIR => (if bit(w, 22) { x(d) | x((w >> 10) & 31) } else { x(m) }, 0),
        // CASP: what was at [Rn] into Rs and Rs+1 (an odd Rs is undefined: nothing).
        OP_CASP => (if m & 1 == 0 { x(m) | x(m + 1) } else { 0 }, 0),
        // The minima and maxima: what was at [Rn] into Rt.
        OP_LDST_ATOMIC => (x(d), 0),
        // CRC32
        OP_DP2 => (x(d), 0),
        OP_LDST_SIMD_MULTI | OP_LDST_SIMD_SINGLE => (0, 0),
        OP_LDST_SIMD_MULTIP | OP_LDST_SIMD_SINGLEP => (sp(n), 0),
        // FMOV from a scalar and FCVT* write a general register; FMOV to a scalar, SCVTF and UCVTF read one.
        OP_FP_INT => match (w >> 16) & 7 {
            2 | 3 | 7 => (0, 0),
            _ => (x(d), 0),
        },
        // And between a scalar and a fixed-point number: FCVTZS and FCVTZU write, SCVTF and UCVTF read.
        OP_FP_FIXED => match (w >> 16) & 31 {
            2 | 3 => (0, 0),
            _ => (x(d), 0),
        },
        // Between the FP/SIMD registers: no general register, nor the flags.
        OP_FP_DP1 | OP_FP_IMM | OP_FP_DP2 | OP_FP_DP3 | OP_SIMD_MODIMM | OP_SIMD_SHIFT_IMM | OP_SIMD_TBL | OP_SIMD_PERMUTE | OP_SIMD_EXT | OP_SIMD_3SAME
        | OP_SIMD_2MISC | OP_SIMD_ACROSS | OP_SIMD_SCALAR_PAIR | OP_SIMD_SCALAR_2MISC | OP_SIMD_SCALAR_3SAME | OP_SIMD_SCALAR_SHIFT | OP_SIMD_3DIFF
        | OP_SIMD_SCALAR_3DIFF | OP_SIMD_INDEXED | OP_SIMD_SCALAR_INDEXED | OP_SIMD_SCALAR_COPY
        | OP_CRYPTO_AES | OP_CRYPTO_SHA2 | OP_CRYPTO_SHA3 => (0, 0),
        OP_FP_CMP => (0, FLAGS_WRITE),
        OP_FP_CCMP => (0, FLAGS_READ | FLAGS_WRITE),
        OP_FP_CSEL => (0, FLAGS_READ),
        // SMOV and UMOV write a general register; DUP and INS of one read it; the forms between elements neither.
        OP_SIMD_COPY => match (bit(w, 29), (w >> 11) & 15) {
            (false, 5) | (false, 7) => (x(d), 0),
            _ => (0, 0),
        },
        _ => return None,
    })
}

/// The V registers the handler of an instruction that is called may write (a bit each), as far as the fields Rd
/// (and the registers of LD1) name them: they are loaded into their locals after the call. What it reads is in the
/// block already (vput()).
fn veffects(w: u32) -> u32 {
    let one = |r: u32| 1u32 << (r & 31);
    let d = w & 31;
    match decode(w) {
        // The registers of LD1..LD4 (the stores write none), wrapping around.
        OP_LDST_SIMD_MULTI | OP_LDST_SIMD_MULTIP | OP_LDST_SIMD_SINGLE | OP_LDST_SIMD_SINGLEP if bit(w, 22) => {
            one(d) | one(d + 1) | one(d + 2) | one(d + 3)
        }
        // To a scalar (Rd) from a general register.
        OP_FP_INT if matches!((w >> 16) & 7, 2 | 3 | 7) => one(d),
        OP_FP_FIXED if matches!((w >> 16) & 31, 2 | 3) => one(d),
        // Those that write a general register or the flags.
        OP_FP_INT | OP_FP_FIXED | OP_FP_CMP | OP_FP_CCMP | OP_LDST_SIMD_MULTI | OP_LDST_SIMD_MULTIP | OP_LDST_SIMD_SINGLE | OP_LDST_SIMD_SINGLEP => 0,
        OP_SIMD_COPY if !bit(w, 29) && matches!((w >> 11) & 15, 5 | 7) => 0,
        OP_FP_DP3 | OP_SIMD_TBL | OP_FP_DP1 | OP_FP_IMM | OP_FP_DP2 | OP_FP_CSEL | OP_SIMD_COPY | OP_SIMD_MODIMM | OP_SIMD_SHIFT_IMM
        | OP_SIMD_PERMUTE | OP_SIMD_EXT | OP_SIMD_3SAME | OP_SIMD_2MISC | OP_SIMD_ACROSS | OP_SIMD_SCALAR_PAIR | OP_SIMD_SCALAR_2MISC
        | OP_SIMD_SCALAR_3SAME | OP_SIMD_SCALAR_SHIFT | OP_SIMD_3DIFF | OP_SIMD_SCALAR_3DIFF | OP_SIMD_INDEXED | OP_SIMD_SCALAR_INDEXED
        | OP_SIMD_SCALAR_COPY | OP_CRYPTO_AES | OP_CRYPTO_SHA2 | OP_CRYPTO_SHA3 => one(d),
        _ => 0,
    }
}

/// What the functions of a module share while it is put together.
struct Module {
    /// The thread's block: its table of regions and its heat say which targets are worth a region here.
    block: u32,
    /// The addresses the module's regions start at; function 1 + i is region i's (function 0 is the flags' helper).
    entries: [u32; MAX_REGIONS],
    n: usize,
    tail_calls: bool,
    single: bool,
    fma: bool,
    limit: u32,
    /// Whether a region calls function 0: a module none of whose regions does has a stub there.
    helper: bool,
}

/// Intra-block scalar i32 lane cache for SHA-1 / SHA-256 state registers: avoids packing/unpacking
/// v128 locals between consecutive SHA rounds within the same basic block.
#[derive(Clone, Copy)]
struct Scache {
    /// V-register cached as 4 i32 lanes in clocal(k*4 .. k*4+4), or SC_NONE.
    sv: [u8; SV_SLOTS],
    /// V-register cached as [lane0, 0, 0, 0] in clocal(SV_SLOTS*4 + k), or SC_NONE.
    se: [u8; SE_SLOTS],
    sv_next: u8,
    se_next: u8,
}

impl Scache {
    const EMPTY: Self = Self { sv: [SC_NONE; SV_SLOTS], se: [SC_NONE; SE_SLOTS], sv_next: 0, se_next: 0 };
}

struct Em<'a> {
    c: Buf,
    r: &'a mut Region,
    m: &'a mut Module,
    cpu: &'a mut Cpu,
    /// The local of each general register (0: none yet), and the next local to give out.
    xl: [u8; 32],
    nlocals: u32,
    /// The local of each V register, and (32) of a vector that is all zero (0: none yet); and the type of each local
    /// from FIRST_X on, in the order they were given out.
    vl: [u8; 33],
    types: [u8; MAX_LOCALS],
    /// The V registers the region reads or writes: all of them are in locals from where the function is entered
    /// to every way out, and are loaded again after a call.
    vt: u32,
    /// Whether the region accesses memory.
    mem: bool,
    /// The block being emitted; and for each block, the registers (a bit each; FLAGS_BIT is the flags) it reads
    /// before it has set them, those it sets, and whether it ends in a call of another region.
    cur: usize,
    buse: [u64; MAX_BLOCKS],
    bdef: [u64; MAX_BLOCKS],
    bcall: [bool; MAX_BLOCKS],
    /// From those, once the body is there (flow()): what has to be in the locals where each block starts.
    needed: [u64; MAX_BLOCKS],
    /// What is known of the flags where code is being emitted (K_*).
    kind: u8,
    /// The instruction being emitted, and its index in its block.
    pc: u32,
    index: u32,
    /// The region's address, and whether a way out by the side leaves through the code after the body (sided()).
    entry: u32,
    sides: bool,
    /// What addr() pushes (TA, or a register's local), and what an access adds to it besides its own offset.
    via: u32,
    disp: u32,
    /// The entry block has nothing translated: there is no region.
    empty: bool,
    labels: [Label; MAX_LABELS],
    depth: usize,
    /// The regions of the module this one tail-calls directly, by their index.
    links: [u8; MAX_LINKS],
    nlinks: usize,
    /// Where in the body registers and flags come from the block after a call, for the block named to start with:
    /// which ones is only known when the whole body is there, so the code is put in afterwards.
    splices: [(u32, u8); MAX_SPLICES],
    nsplices: usize,
    fail: bool,
    /// The instruction lanes.rs is emitting; its results' locals, the next to give out, and the one whose value is
    /// on the stack (0: none).
    word: u32,
    vtemp: [u8; VTEMPS],
    vnext: usize,
    vtop: u8,
    /// The constants lanes.rs splats (the size of their elements, the value).
    consts: [(u8, u64); VCONSTS],
    nconsts: usize,
    /// Scalar i32 temporaries for inlined SHA-1 / SHA-256 rounds and scalar lane cache.
    ctemp: [u8; CTEMPS],
    /// V registers modified in the current basic block whose locals have not yet been written back to the block.
    vdirty: u32,
    /// Intra-block scalar i32 lane cache for SHA-1 / SHA-256 state registers.
    sc: Scache,
}

/// Where V[r] is in the block.
#[inline(always)]
fn vat(r: usize) -> u32 {
    (offset_of!(Cpu, v) + 16 * r) as u32
}
#[inline(always)]
fn sext(v: u32, bits: u32) -> i64 {
    ((v << (32 - bits)) as i32 >> (32 - bits)) as i64
}
#[inline(always)]
fn bit(w: u32, at: u32) -> bool {
    (w >> at) & 1 != 0
}

impl<'a> Em<'a> {
    // --- bytes ----------------------------------------------------------------------------------------------

    #[inline(never)]
    fn op(&mut self, b: u8) {
        self.c.byte(b)
    }
    #[inline(never)]
    fn get(&mut self, l: u32) {
        self.c.byte(LOCAL_GET);
        self.c.uleb(l)
    }
    #[inline(never)]
    fn set(&mut self, l: u32) {
        self.c.byte(LOCAL_SET);
        self.c.uleb(l)
    }
    #[inline(never)]
    fn tee(&mut self, l: u32) {
        self.c.byte(LOCAL_TEE);
        self.c.uleb(l)
    }
    #[inline(never)]
    fn i32c(&mut self, v: i32) {
        self.c.byte(I32_CONST);
        self.c.sleb(v as i64)
    }
    #[inline(never)]
    fn i64c(&mut self, v: i64) {
        self.c.byte(I64_CONST);
        self.c.sleb(v)
    }
    /// A constant of the width `sf` says.
    #[inline(never)]
    fn konst(&mut self, v: u64, sf: bool) {
        if sf {
            self.i64c(v as i64)
        } else {
            self.i32c(v as u32 as i32)
        }
    }
    /// A load or store instruction, with its alignment and offset.
    #[inline(never)]
    fn access_op(&mut self, opcode: u8, align: u32, offset: u32) {
        self.c.byte(opcode);
        self.c.uleb(align);
        self.c.uleb(offset)
    }
    /// An arithmetic operation of the width `sf` says.
    #[inline(never)]
    fn ar(&mut self, op: u8, sf: bool) {
        self.c.byte(ar(op, sf))
    }

    // --- registers ------------------------------------------------------------------------------------------

    /// The block being emitted reads, sets, what `bit` stands for.
    #[inline(never)]
    fn reads(&mut self, bit: u64) {
        if self.bdef[self.cur] & bit == 0 {
            self.buse[self.cur] |= bit
        }
    }
    #[inline(never)]
    fn sets(&mut self, bit: u64) {
        self.bdef[self.cur] |= bit
    }

    #[inline(never)]
    fn new_local(&mut self, ty: u8) -> u8 {
        let l = self.nlocals;
        self.types[(l - FIRST_X) as usize] = ty;
        self.nlocals += 1;
        l as u8
    }
    #[inline(never)]
    fn xlocal(&mut self, r: usize) -> u32 {
        if self.xl[r] == 0 {
            self.xl[r] = self.new_local(I64);
        }
        self.xl[r] as u32
    }
    /// Pushes X[r] (31: SP), or with `sf` false its low half as an i32.
    #[inline(never)]
    fn reg_sp(&mut self, r: usize, sf: bool) {
        self.reads(1 << r);
        let l = self.xlocal(r);
        self.get(l);
        if !sf {
            self.op(I32_WRAP_I64)
        }
    }
    /// As reg_sp(), with register 31 reading as zero.
    #[inline(never)]
    fn reg(&mut self, r: usize, sf: bool) {
        if r == 31 {
            self.konst(0, sf)
        } else {
            self.reg_sp(r, sf)
        }
    }
    /// Pops a value of the width `sf` says into X[r] (31: SP); a 32-bit one is zero-extended. It goes to the block
    /// as well: a way out then has nothing to store, and the local is not needed past its last read (with the
    /// locals stored on every way out instead, each was needed up to every place the function may be left by the
    /// side, and the host spilled them: a store each time a register is set is cheaper).
    #[inline(never)]
    fn set_reg_sp(&mut self, r: usize, sf: bool) {
        if !sf {
            self.op(I64_EXTEND_I32_U)
        }
        self.sets(1 << r);
        let l = self.xlocal(r);
        self.set(l);
        self.get(L_BLOCK);
        self.get(l);
        self.access_op(I64_STORE, 3, 8 * r as u32);
    }
    /// As set_reg_sp(), with register 31 discarding the value.
    #[inline(never)]
    fn set_reg(&mut self, r: usize, sf: bool) {
        if r == 31 {
            self.op(DROP)
        } else {
            self.set_reg_sp(r, sf)
        }
    }

    // --- labels and exits -----------------------------------------------------------------------------------

    #[inline(never)]
    fn push(&mut self, l: Label) {
        if self.depth < MAX_LABELS {
            self.labels[self.depth] = l;
            self.depth += 1;
        } else {
            self.fail = true;
        }
    }
    fn pop(&mut self) {
        self.depth -= 1;
    }
    /// The branch depth of the innermost label `l`.
    #[inline(never)]
    fn depth_of(&mut self, l: Label) -> u32 {
        let mut i = self.depth;
        while i > 0 {
            i -= 1;
            if self.labels[i] == l {
                return (self.depth - 1 - i) as u32;
            }
        }
        self.fail = true;
        0
    }
    #[inline(never)]
    fn br_exit(&mut self) {
        self.op(BR);
        let d = self.depth_of(Label::Exit);
        self.c.uleb(d)
    }

    /// Leaves by the side, at the instruction at `pc`, with `done` instructions of the block completed that the
    /// budget has not been charged for. Both are one number to the code after the body (sided()): where the
    /// instruction is from the region's address, in instructions, and `done` in the low 8 bits. There are a few
    /// dozen of these in a region, one at each access to memory, and they are taken only when it faults.
    #[inline(never)]
    fn side_exit(&mut self, pc: u32, done: u32) {
        if self.side_number(pc, done) {
            self.op(BR);
            let depth = self.depth_of(Label::Side);
            self.c.uleb(depth);
            return;
        }
        self.i64c(pc as i64);
        self.set(L_EPC);
        self.i32c(EL_SIDE);
        self.set(L_EL);
        if done != 0 {
            self.i32c(done as i32);
            self.set(L_EN);
        }
        self.br_exit()
    }

    /// Pushes the number of a way out by the side (side_exit()), if it has one.
    #[inline(never)]
    fn side_number(&mut self, pc: u32, done: u32) -> bool {
        let d = pc.wrapping_sub(self.entry) as i32 >> 2;
        if done >= 256 || !(-(1 << 22)..1 << 22).contains(&d) {
            return false;
        }
        self.i32c(d << 8 | done as i32);
        self.sides = true;
        true
    }
    /// Out by the side, at the instruction at `pc` with `done` of the block completed, if the condition `cond`
    /// pushes holds: the way out's number under the condition, and one br_if.
    fn side_if(&mut self, pc: u32, done: u32, cond: impl FnOnce(&mut Self)) {
        self.flush_v();
        if self.side_number(pc, done) {
            cond(self);
            self.op(BR_IF);
            let depth = self.depth_of(Label::Side);
            self.c.uleb(depth);
            self.op(DROP);
        } else {
            cond(self);
            self.op(IF);
            self.op(VOID);
            self.push(Label::If);
            self.side_exit(pc, done);
            self.op(END);
            self.pop();
        }
    }

    /// The index in the module of a region that starts at `target`: one that is there, or, if the target looks
    /// worth it (there is no region for it yet, and the dispatch loop has seen it or it is `sure` to be come to),
    /// one added now.
    fn region_at(&mut self, target: u32, sure: bool) -> Option<usize> {
        let m = &mut *self.m;
        let mut k = 0;
        while k < m.n {
            if m.entries[k] == target {
                return Some(k);
            }
            k += 1;
        }
        if m.single || m.n >= MAX_REGIONS {
            return None;
        }
        unsafe {
            if (!sure && jit::heat_of(m.block, target) == 0) || jit::lookup(m.block, target) != 0 {
                return None;
            }
        }
        m.entries[m.n] = target;
        m.n += 1;
        Some(m.n - 1)
    }

    /// Leaves to the region at the constant address `target`. `sure`: the region there is made with this one,
    /// seen or not.
    fn exit_to(&mut self, target: u32, sure: bool) {
        let mut el = EL_TABLE;
        if let Some(k) = self.region_at(target, sure) {
            if self.m.tail_calls {
                let mut i = 0;
                while i < self.nlinks && self.links[i] != k as u8 {
                    i += 1;
                }
                if i == self.nlinks && i < MAX_LINKS {
                    self.links[i] = k as u8;
                    self.nlinks += 1;
                }
                if i < self.nlinks {
                    el = EL_LINK + i as i32;
                }
            }
        }
        self.i64c(target as i64);
        self.set(L_EPC);
        if el != EL_TABLE {
            self.i32c(el);
            self.set(L_EL);
        }
        self.br_exit()
    }

    /// Charges the budget for `n` instructions.
    #[inline(never)]
    fn spend(&mut self, n: u32) {
        if n != 0 {
            self.get(L_LEFT);
            self.i32c(n as i32);
            self.op(SUB);
            self.set(L_LEFT);
        }
    }

    // --- flags ----------------------------------------------------------------------------------------------

    /// The flags are now kept as `k`, with FA (and FB) as they are set: into the locals, and the block (as
    /// set_reg_sp() does for a register). Only what `k` uses goes to the block.
    #[inline(never)]
    fn set_kind(&mut self, k: u8) {
        self.i32c(k as i32);
        self.set(L_FK);
        self.kind = k;
        self.sets(FLAGS_BIT);
        self.get(L_BLOCK);
        self.i32c(k as i32);
        self.access_op(I32_STORE, 2, offset_of!(Cpu, fk) as u32);
        self.get(L_BLOCK);
        self.get(L_FA);
        self.access_op(I64_STORE, 3, offset_of!(Cpu, fa) as u32);
        if matches!(k, K_SUB64 | K_SUB32 | K_ADD64 | K_ADD32) {
            self.get(L_BLOCK);
            self.get(L_FB);
            self.access_op(I64_STORE, 3, offset_of!(Cpu, fb) as u32);
        }
    }
    /// Pushes a flag operand, at the width `sf` says.
    #[inline(never)]
    fn flag_operand(&mut self, l: u32, sf: bool) {
        self.get(l);
        if !sf {
            self.op(I32_WRAP_I64)
        }
    }

    /// With a, then b, on the stack (of `sf` width): a + b or a - b; with `flags`, they become the flags' operands.
    fn addsub(&mut self, sf: bool, sub: bool, flags: bool) {
        if flags {
            if !sf {
                self.op(I64_EXTEND_I32_U)
            }
            self.set(L_FB);
            if !sf {
                self.op(I64_EXTEND_I32_U)
            }
            self.set(L_FA);
            self.set_kind(match (sub, sf) {
                (true, true) => K_SUB64,
                (true, false) => K_SUB32,
                (false, true) => K_ADD64,
                (false, false) => K_ADD32,
            });
            self.flag_operand(L_FA, sf);
            self.flag_operand(L_FB, sf);
        }
        self.ar(if sub { SUB } else { ADD }, sf)
    }

    /// With the result of a logical operation on the stack (of `sf` width), which stays: it becomes the flags' operand.
    fn logic_flags(&mut self, sf: bool) {
        if sf {
            self.tee(L_FA)
        } else {
            self.op(I64_EXTEND_I32_U);
            self.tee(L_FA);
            self.op(I32_WRAP_I64)
        }
        self.set_kind(if sf { K_LOGIC64 } else { K_LOGIC32 })
    }

    /// N, Z, C and V into FA, from whatever the flags are kept as.
    fn materialise(&mut self) {
        self.reads(FLAGS_BIT);
        if self.kind == K_NZCV {
            return;
        }
        if self.kind == K_DYN {
            self.get(L_FK)
        } else {
            self.i32c(self.kind as i32)
        }
        self.get(L_FA);
        self.get(L_FB);
        self.op(CALL);
        self.c.uleb(0);
        self.m.helper = true;
        self.op(I64_EXTEND_I32_U);
        self.set(L_FA);
        self.i32c(K_NZCV as i32);
        self.set(L_FK);
        self.kind = K_NZCV;
    }

    /// Pushes the flags' two operands and compares them: `op`, or its inverse.
    fn compare(&mut self, sf: bool, op: u8, inv: bool) {
        self.flag_operand(L_FA, sf);
        self.flag_operand(L_FB, sf);
        self.op(cmp(if inv { inverse(op) } else { op }, sf))
    }

    /// Pushes whether condition `c` holds: 1 or 0.
    fn cond(&mut self, c: u32) {
        let base = c >> 1;
        if base == 7 {
            return self.i32c(1);
        }
        self.reads(FLAGS_BIT);
        if self.kind == K_DYN {
            self.materialise();
        }
        let inv = c & 1 != 0;
        let sf = matches!(self.kind, K_SUB64 | K_ADD64 | K_LOGIC64);
        match self.kind {
            K_SUB64 | K_SUB32 => match base {
                0 => return self.compare(sf, EQ, inv),
                1 => return self.compare(sf, GE_U, inv),
                2 => {
                    self.flag_operand(L_FA, sf);
                    self.flag_operand(L_FB, sf);
                    self.ar(SUB, sf);
                    self.konst(0, sf);
                    return self.op(cmp(if inv { GE_S } else { LT_S }, sf));
                }
                4 => return self.compare(sf, GT_U, inv),
                5 => return self.compare(sf, GE_S, inv),
                6 => return self.compare(sf, GT_S, inv),
                _ => {}
            },
            K_ADD64 | K_ADD32 => match base {
                0 | 2 => {
                    self.flag_operand(L_FA, sf);
                    self.flag_operand(L_FB, sf);
                    self.ar(ADD, sf);
                    if base == 0 {
                        self.op(cmp(EQZ, sf));
                        if inv {
                            self.op(EQZ)
                        }
                    } else {
                        self.konst(0, sf);
                        self.op(cmp(if inv { GE_S } else { LT_S }, sf));
                    }
                    return;
                }
                1 => {
                    // The carry: the sum is below an operand.
                    self.flag_operand(L_FA, sf);
                    self.flag_operand(L_FB, sf);
                    self.ar(ADD, sf);
                    self.flag_operand(L_FA, sf);
                    return self.op(cmp(if inv { GE_U } else { LT_U }, sf));
                }
                _ => {}
            },
            K_LOGIC64 | K_LOGIC32 => {
                // C and V are clear: only N and Z of the result decide.
                let (op, always) = match base {
                    0 => (EQ, 0),
                    1 | 3 | 4 => (0, 1),
                    2 => (LT_S, 0),
                    5 => (GE_S, 0),
                    _ => (GT_S, 0),
                };
                if always != 0 {
                    // CS, VS and HI never hold; their inverses always.
                    return self.i32c(inv as i32);
                }
                self.flag_operand(L_FA, sf);
                self.konst(0, sf);
                return self.op(cmp(if inv { inverse(op) } else { op }, sf));
            }
            _ => {}
        }
        // From the bits: N 8, Z 4, C 2, V 1.
        self.materialise();
        self.get(L_FA);
        self.op(I32_WRAP_I64);
        match base {
            0 | 1 | 2 | 3 => {
                let shift = [2, 1, 3, 0][base as usize];
                if shift != 0 {
                    self.i32c(shift);
                    self.op(SHR_U);
                }
                self.i32c(1);
                self.op(AND);
            }
            4 => {
                self.i32c(6);
                self.op(AND);
                self.i32c(2);
                self.op(EQ);
            }
            _ => {
                // N == V, and for GT also Z clear: (N ^ V) | Z is zero.
                self.tee(L_T32);
                self.i32c(3);
                self.op(SHR_U);
                self.get(L_T32);
                self.op(XOR);
                self.i32c(1);
                self.op(AND);
                if base == 6 {
                    self.get(L_T32);
                    self.i32c(4);
                    self.op(AND);
                    self.op(OR);
                }
                self.op(EQZ);
            }
        }
        if inv {
            self.op(EQZ)
        }
    }

    // --- memory ---------------------------------------------------------------------------------------------

    /// Out by the side unless an access at the address less LOW that `address` pushes is inside the memory; the
    /// address goes into TA, and the access's offset is LOW (addr()).
    fn check(&mut self, address: impl FnOnce(&mut Self)) {
        self.mem = true;
        self.side_if(self.pc, self.index, |e| {
            address(e);
            e.tee(L_TA);
            e.get(L_LIM);
            e.op(cmp(GT_U, true));
        });
        self.via = L_TA;
        self.disp = LOW;
    }
    /// Pushes the checked address, for an access whose offset is `disp` more than what it adds itself.
    #[inline(never)]
    fn addr(&mut self) {
        self.get(self.via);
        self.op(I32_WRAP_I64)
    }
    /// Out by the side as well unless the checked address is a multiple of the access's size: an atomic access
    /// traps otherwise, and the interpreter has what the guest gets then. After check() (TA) only.
    #[inline(never)]
    fn aligned(&mut self, size: u32) {
        if size == 0 {
            return;
        }
        self.side_if(self.pc, self.index, |e| {
            e.addr();
            e.i32c((1 << size) - 1);
            e.op(AND);
        });
    }
    /// The atomic instruction `group` (RMW_*) on 1 << size bytes at the address on the stack, with 64-bit operands.
    #[inline(never)]
    fn atomic(&mut self, group: u8, size: u32) {
        self.op(ATOMIC);
        self.op(group + [4, 5, 6, 1][size as usize]);
        self.c.uleb(size);
        self.c.uleb(LOW)
    }
    /// Pushes what the exclusive monitor holds for an access of this size at the checked address (cpu.rs exclusive()).
    #[inline(never)]
    fn marked(&mut self, size: u32) {
        self.get(L_TA);
        self.i64c(exclusive(LOW as u64, size, false) as i64);
        self.ar(ADD, true)
    }
    /// X[n] (31: SP) + offset, less LOW, checked (into TA).
    #[inline(never)]
    fn base_offset(&mut self, n: usize, offset: i64) {
        self.check(|e| {
            e.reg_sp(n, true);
            e.i64c(offset - LOW as i64);
            e.ar(ADD, true);
        })
    }
    /// As base_offset(), for accesses that X[n] is not set before the last of: with an offset in 0..=LOW, X[n]'s
    /// own local is what addr() pushes, and the offset the access's (`disp`). It is below 4 GiB then: the check
    /// has X[n] + offset - LOW in 0..=LIM, so X[n] is at least LOW - offset, at least 0, and at most X[n] + offset.
    #[inline(never)]
    fn base_kept(&mut self, n: usize, offset: i64) {
        if !(0..=LOW as i64).contains(&offset) {
            return self.base_offset(n, offset);
        }
        self.mem = true;
        self.side_if(self.pc, self.index, |e| {
            e.reg_sp(n, true);
            e.i64c(offset - LOW as i64);
            e.ar(ADD, true);
            e.get(L_LIM);
            e.op(cmp(GT_U, true));
        });
        self.via = self.xlocal(n);
        self.disp = offset as u32;
    }
    /// X[n] += offset: the write-back of an indexed access.
    #[inline(never)]
    fn write_back(&mut self, n: usize, offset: i64) {
        self.reg_sp(n, true);
        self.i64c(offset);
        self.ar(ADD, true);
        self.set_reg_sp(n, true)
    }
    /// X[m] as the register-offset forms extend it (UXTW, LSL, SXTW, SXTX), shifted.
    fn offset_register(&mut self, m: usize, option: u32, shift: u32) {
        self.reg(m, true);
        match option {
            2 => {
                self.i64c(M32);
                self.ar(AND, true)
            }
            6 => self.op(I64_EXTEND32_S),
            _ => {}
        }
        if shift != 0 {
            self.i64c(shift as i64);
            self.ar(SHL, true)
        }
    }

    /// The load or store of a single-register form, at the checked address.
    fn access(&mut self, w: u32) {
        let size = w >> 30;
        let t = (w & 31) as usize;
        self.addr();
        match (w >> 22) & 3 {
            0 => {
                self.reg(t, true);
                self.access_op(STORES[size as usize], size, self.disp)
            }
            1 => {
                self.access_op(LOADS[size as usize], size, self.disp);
                self.set_reg(t, true)
            }
            2 => {
                self.access_op([I64_LOAD8_S, I64_LOAD16_S, I64_LOAD32_S, I64_LOAD32_S][size as usize], size, self.disp);
                self.set_reg(t, true)
            }
            _ => {
                self.access_op([I32_LOAD8_S, I32_LOAD16_S, I32_LOAD16_S, I32_LOAD16_S][size as usize], size, self.disp);
                self.set_reg(t, false)
            }
        }
    }

    /// V[t] from, or to, 1 << scale bytes at the checked address plus `at`; a load makes the rest of it zero.
    fn v_access(&mut self, t: usize, load: bool, scale: u32, at: u32) {
        let align = scale.min(4);
        let at = self.disp + at;
        self.addr();
        if load {
            match scale {
                0 | 1 => {
                    self.vzero();
                    self.simd_access(V128_LOAD8_LANE + scale, align, at);
                    self.c.byte(0)
                }
                2 => self.simd_access(V128_LOAD32_ZERO, align, at),
                3 => self.simd_access(V128_LOAD64_ZERO, align, at),
                _ => self.simd_access(V128_LOAD, align, at),
            }
            self.vput(t)
        } else {
            let l = self.vlocal(t);
            self.get(l);
            if scale == 4 {
                self.simd_access(V128_STORE, align, at)
            } else {
                self.simd_access(V128_STORE8_LANE + scale, align, at);
                self.c.byte(0)
            }
        }
    }

    // --- instructions ---------------------------------------------------------------------------------------

    /// With a value of `sf` width on the stack: shifted by a constant (LSL, LSR, ASR, ROR).
    #[inline(never)]
    fn shift_const(&mut self, ty: u32, amount: u32, sf: bool) {
        if amount != 0 {
            self.konst(amount as u64, sf);
            self.ar([SHL, SHR_U, SHR_S, ROTR][ty as usize], sf)
        }
    }

    /// With x on the stack (of `sf` width): the groups of `shift` bits that `mask` selects exchanged with their neighbours.
    fn swap(&mut self, sf: bool, mask: u64, shift: u32) {
        let t = if sf { L_TA } else { L_T32 };
        self.set(t);
        self.get(t);
        self.konst(shift as u64, sf);
        self.ar(SHR_U, sf);
        self.konst(mask, sf);
        self.ar(AND, sf);
        self.get(t);
        self.konst(mask, sf);
        self.ar(AND, sf);
        self.konst(shift as u64, sf);
        self.ar(SHL, sf);
        self.ar(OR, sf)
    }

    /// Emits the instruction `w` (not one that ends a block). False, with nothing emitted that matters, if this
    /// encoding is not translated.
    fn insn(&mut self, w: u32) -> bool {
        let d = (w & 31) as usize;
        let n = ((w >> 5) & 31) as usize;
        let m = ((w >> 16) & 31) as usize;
        let sf = w >> 31 != 0;
        let size: u32 = if sf { 64 } else { 32 };
        match decode(w) {
            OP_HINT => {}
            OP_BARRIER => match (w >> 5) & 7 {
                // DSB, DMB: what this thread wrote before is seen by the others before what it does next. Plain
                // accesses are the host's, in whatever order its processor keeps; the fence is its barrier.
                4 | 5 => {
                    self.op(ATOMIC);
                    self.op(FENCE[0]);
                    self.op(FENCE[1])
                }
                // ISB: from here on the thread runs the code as it is now. If code has changed that this thread
                // has not taken note of, the dispatch loop does that first (jit.rs).
                6 => self.side_if(self.pc, self.index, |e| {
                    e.i32c(0);
                    e.op(ATOMIC);
                    e.access_op(ATOMIC_LOAD, 2, CODE_EPOCH);
                    e.get(L_BLOCK);
                    e.access_op(I32_LOAD, 2, offset_of!(Cpu, seen) as u32);
                    e.op(NE);
                }),
                _ => {}
            },
            OP_CLREX => {
                self.get(L_BLOCK);
                self.i64c(NO_EXCLUSIVE as i64);
                self.access_op(I64_STORE, 3, offset_of!(Cpu, excl_addr) as u32)
            }
            OP_SYS => {
                // DC ZVA only: 64 bytes of zeros where the address lies (memset and calloc clear with it).
                if (w >> 5) & 0x3fff != 0x1ba1 {
                    return false;
                }
                self.check(|e| {
                    e.reg(d, true);
                    e.i64c(!63);
                    e.ar(AND, true);
                    e.i64c(LOW as i64);
                    e.ar(SUB, true);
                });
                let mut i = 0;
                while i < 8 {
                    self.addr();
                    self.i64c(0);
                    self.access_op(I64_STORE, 3, LOW + 8 * i);
                    i += 1;
                }
            }
            OP_LDSTORD => {
                // LDAR, STLR and the LO variants: atomic accesses, which the host orders against all others (its
                // own acquire and release where it has them). Not aligned, they are the interpreter's.
                let size = w >> 30;
                self.base_offset(n, 0);
                self.aligned(size);
                self.addr();
                if bit(w, 22) {
                    self.atomic(ATOMIC_LOAD, size);
                    self.set_reg(d, true)
                } else {
                    self.reg(d, true);
                    self.atomic(ATOMIC_STORE, size)
                }
            }
            OP_LDSTEXCL => {
                let size = w >> 30;
                let monitor = offset_of!(Cpu, excl_addr) as u32;
                let read = offset_of!(Cpu, excl_val) as u32;
                self.base_offset(n, 0);
                if bit(w, 22) {
                    // LDXR / LDAXR: the monitor is the address, the access's form, and what was read there.
                    // LDAXR (bit 15 = 1) emits an atomic load for acquire ordering; unaligned falls back to the interpreter.
                    let acq = bit(w, 15);
                    if acq {
                        self.aligned(size);
                    }
                    self.get(L_BLOCK);
                    self.marked(size);
                    self.access_op(I64_STORE, 3, monitor);
                    self.get(L_BLOCK);
                    self.addr();
                    if acq {
                        self.atomic(ATOMIC_LOAD, size);
                    } else {
                        self.access_op(LOADS[size as usize], size, LOW);
                    }
                    self.tee(L_TB);
                    self.access_op(I64_STORE, 3, read);
                    self.get(L_TB);
                    self.set_reg(d, true)
                } else {
                    // STXR: if the monitor has this address and form, the value replaces what LDXR read, if that
                    // is still there (compared and exchanged in one step). X[s] is 0 if it did.
                    self.aligned(size);
                    self.get(L_BLOCK);
                    self.access_op(I64_LOAD, 3, monitor);
                    self.marked(size);
                    self.op(cmp(EQ, true));
                    self.op(IF);
                    self.op(I32);
                    self.addr();
                    self.get(L_BLOCK);
                    self.access_op(I64_LOAD, 3, read);
                    self.tee(L_TB);
                    self.reg(d, true);
                    self.atomic(RMW_CMPXCHG, size);
                    self.get(L_TB);
                    self.op(cmp(NE, true));
                    self.op(ELSE);
                    self.i32c(1);
                    self.op(END);
                    self.get(L_BLOCK);
                    self.i64c(NO_EXCLUSIVE as i64);
                    self.access_op(I64_STORE, 3, monitor);
                    self.set_reg(m, false)
                }
            }
            OP_CAS => {
                // X[s] is compared with what is there, which it becomes; X[t] takes its place if they were equal.
                let size = w >> 30;
                self.base_offset(n, 0);
                self.aligned(size);
                self.addr();
                self.reg(m, true);
                self.reg(d, true);
                self.atomic(RMW_CMPXCHG, size);
                self.set_reg(m, true)
            }
            OP_LDST_ATOMIC => {
                // LDADD, LDCLR, LDEOR, LDSET and SWP; the minima and maxima are the interpreter's.
                let size = w >> 30;
                let swap = bit(w, 15);
                let opc = (w >> 12) & 7;
                if opc > if swap { 0 } else { 3 } {
                    return false;
                }
                self.base_offset(n, 0);
                self.aligned(size);
                self.addr();
                self.reg(m, true);
                if !swap && opc == 1 {
                    self.i64c(-1);
                    self.ar(XOR, true);
                }
                self.atomic(if swap { RMW_XCHG } else { [RMW_ADD, RMW_AND, RMW_XOR, RMW_OR][opc as usize] }, size);
                self.set_reg(d, true)
            }
            OP_MRS | OP_MSR => {
                // TPIDR_EL0 only: the thread pointer, which every access to a thread-local variable starts from.
                if (w >> 5) & 0x7fff != 0x5e82 {
                    return false;
                }
                let at = offset_of!(Cpu, tpidr) as u32;
                self.get(L_BLOCK);
                if decode(w) == OP_MRS {
                    self.access_op(I64_LOAD, 3, at);
                    self.set_reg(d, true)
                } else {
                    self.reg(d, true);
                    self.access_op(I64_STORE, 3, at)
                }
            }
            OP_ADR => {
                let imm = (sext((w >> 5) & 0x7ffff, 19) << 2) | ((w >> 29) & 3) as i64;
                let pc = self.pc as i64;
                self.i64c(if sf { (pc & !0xfff) + (imm << 12) } else { pc + imm });
                self.set_reg(d, true)
            }
            OP_ADDSUB_IMM => {
                let flags = bit(w, 29);
                let mut imm = ((w >> 10) & 0xfff) as u64;
                if bit(w, 22) {
                    imm <<= 12;
                }
                self.reg_sp(n, sf);
                self.konst(imm, sf);
                self.addsub(sf, bit(w, 30), flags);
                if flags {
                    self.set_reg(d, sf)
                } else {
                    self.set_reg_sp(d, sf)
                }
            }
            OP_ADDSUB_SHIFT => {
                let amount = (w >> 10) & 63;
                let ty = (w >> 22) & 3;
                if ty == 3 || (!sf && amount > 31) {
                    return false;
                }
                self.reg(n, sf);
                self.reg(m, sf);
                self.shift_const(ty, amount, sf);
                self.addsub(sf, bit(w, 30), bit(w, 29));
                self.set_reg(d, sf)
            }
            OP_ADDSUB_EXT => {
                let sh = (w >> 10) & 7;
                if sh > 4 {
                    return false;
                }
                let flags = bit(w, 29);
                self.reg_sp(n, sf);
                self.reg(m, sf);
                match ((w >> 13) & 7, sf) {
                    (0, _) => {
                        self.konst(0xff, sf);
                        self.ar(AND, sf)
                    }
                    (1, _) => {
                        self.konst(0xffff, sf);
                        self.ar(AND, sf)
                    }
                    (2, true) => {
                        self.i64c(M32);
                        self.ar(AND, true)
                    }
                    (4, _) => self.op(if sf { I64_EXTEND8_S } else { I32_EXTEND8_S }),
                    (5, _) => self.op(if sf { I64_EXTEND16_S } else { I32_EXTEND16_S }),
                    (6, true) => self.op(I64_EXTEND32_S),
                    _ => {}
                }
                self.shift_const(0, sh, sf);
                self.addsub(sf, bit(w, 30), flags);
                if flags {
                    self.set_reg(d, sf)
                } else {
                    self.set_reg_sp(d, sf)
                }
            }
            OP_LOGICAL_IMM => {
                let nn = (w >> 22) & 1;
                if !sf && nn != 0 {
                    return false;
                }
                let Some(imm) = logical_immediate(nn, (w >> 16) & 63, (w >> 10) & 63, size) else { return false };
                let opc = (w >> 29) & 3;
                if opc == 1 && n == 31 {
                    // MOV of a bitmask immediate.
                    self.konst(imm, sf);
                } else {
                    self.reg(n, sf);
                    self.konst(imm, sf);
                    self.ar([AND, OR, XOR, AND][opc as usize], sf);
                }
                if opc == 3 {
                    self.logic_flags(sf);
                    self.set_reg(d, sf)
                } else {
                    self.set_reg_sp(d, sf)
                }
            }
            OP_LOGICAL_REG => {
                let amount = (w >> 10) & 63;
                if !sf && amount > 31 {
                    return false;
                }
                let opc = (w >> 29) & 3;
                // MOV and MVN are ORR and ORN with the zero register.
                let plain = opc == 1 && n == 31;
                if !plain {
                    self.reg(n, sf);
                }
                self.reg(m, sf);
                self.shift_const((w >> 22) & 3, amount, sf);
                if bit(w, 21) {
                    self.konst(u64::MAX, sf);
                    self.ar(XOR, sf);
                }
                if !plain {
                    self.ar([AND, OR, XOR, AND][opc as usize], sf);
                }
                if opc == 3 {
                    self.logic_flags(sf);
                }
                self.set_reg(d, sf)
            }
            OP_MOVEWIDE => {
                let opc = (w >> 29) & 3;
                let hw = (w >> 21) & 3;
                if opc == 1 || (!sf && hw > 1) {
                    return false;
                }
                let pos = hw * 16;
                let imm = (((w >> 5) & 0xffff) as u64) << pos;
                match opc {
                    0 => self.konst(!imm, sf),
                    2 => self.konst(imm, sf),
                    _ => {
                        self.reg(d, sf);
                        self.konst(!(0xffffu64 << pos), sf);
                        self.ar(AND, sf);
                        self.konst(imm, sf);
                        self.ar(OR, sf)
                    }
                }
                self.set_reg(d, sf)
            }
            OP_BITFIELD => {
                let opc = (w >> 29) & 3;
                let immr = (w >> 16) & 63;
                let imms = (w >> 10) & 63;
                if opc == 3 || bit(w, 22) != sf || immr >= size || imms >= size {
                    return false;
                }
                // imms >= immr: the field src[imms:immr] goes to the bottom; otherwise src[imms:0] goes up to bit size - immr.
                let extract = imms >= immr;
                let width = if extract { imms - immr + 1 } else { imms + 1 };
                let pos = if extract { 0 } else { size - immr };
                if opc == 1 {
                    // BFM: the field replaces `width` bits of the destination at `pos`.
                    let field = if width == 64 { u64::MAX } else { (1u64 << width) - 1 };
                    self.reg(d, sf);
                    self.konst(!(field << pos), sf);
                    self.ar(AND, sf);
                    self.reg(n, sf);
                    if extract {
                        self.shift_const(1, immr, sf);
                    }
                    self.konst(field, sf);
                    self.ar(AND, sf);
                    self.shift_const(0, pos, sf);
                    self.ar(OR, sf);
                } else {
                    // The field's top bit to the register's top (which drops what is above it), then down again with its
                    // sign or with zeros, so that its low bit is at `pos` (which drops what was below it).
                    self.reg(n, sf);
                    self.shift_const(0, size - 1 - imms, sf);
                    self.shift_const(if opc == 0 { 2 } else { 1 }, size - width - pos, sf);
                }
                self.set_reg(d, sf)
            }
            OP_EXTR => {
                let lsb = (w >> 10) & 63;
                if bit(w, 22) != sf || (!sf && lsb > 31) {
                    return false;
                }
                self.reg(m, sf);
                if n == m {
                    self.shift_const(3, lsb, sf);
                } else if lsb != 0 {
                    self.shift_const(1, lsb, sf);
                    self.reg(n, sf);
                    self.shift_const(0, size - lsb, sf);
                    self.ar(OR, sf);
                }
                self.set_reg(d, sf)
            }
            OP_ADC => {
                let sub = bit(w, 30);
                if !bit(w, 29) {
                    self.reg(n, sf);
                    self.reg(m, sf);
                    if sub {
                        self.konst(u64::MAX, sf);
                        self.ar(XOR, sf);
                    }
                    self.ar(ADD, sf);
                    self.cond(2);
                    if sf {
                        self.op(I64_EXTEND_I32_U);
                    }
                    self.ar(ADD, sf);
                    self.set_reg(d, sf);
                    return true;
                }
                // ADCS, SBCS: the flags worked out here. The carry in is read before they change.
                self.cond(2);
                self.set(L_T32);
                self.reg(n, sf);
                if !sf {
                    self.op(I64_EXTEND_I32_U);
                }
                self.set(L_TA);
                self.reg(m, sf);
                if sub {
                    self.konst(u64::MAX, sf);
                    self.ar(XOR, sf);
                }
                if !sf {
                    self.op(I64_EXTEND_I32_U);
                }
                self.set(L_TB);
                self.get(L_TA);
                self.get(L_TB);
                self.ar(ADD, true);
                if sf {
                    // TC = a + b, TD = TC + carry; the carry out is that of either addition.
                    self.tee(L_TC);
                    self.get(L_T32);
                    self.op(I64_EXTEND_I32_U);
                    self.ar(ADD, true);
                    self.set(L_TD);
                    self.get(L_TC);
                    self.get(L_TA);
                    self.op(cmp(LT_U, true));
                    self.get(L_TD);
                    self.get(L_TC);
                    self.op(cmp(LT_U, true));
                    self.op(OR);
                } else {
                    // In 64 bits the sum of the 32-bit operands is exact: bit 32 is the carry out.
                    self.get(L_T32);
                    self.op(I64_EXTEND_I32_U);
                    self.ar(ADD, true);
                    self.tee(L_TC);
                    self.i64c(M32);
                    self.ar(AND, true);
                    self.set(L_TD);
                    self.get(L_TC);
                    self.i64c(32);
                    self.ar(SHR_U, true);
                    self.op(I32_WRAP_I64);
                }
                // C on the stack; then N, Z and V of the result in TD.
                self.i32c(1);
                self.op(SHL);
                let top = (size - 1) as i64;
                self.get(L_TD);
                self.i64c(top);
                self.ar(SHR_U, true);
                self.op(I32_WRAP_I64);
                self.i32c(3);
                self.op(SHL);
                self.op(OR);
                self.get(L_TD);
                self.op(cmp(EQZ, true));
                self.i32c(2);
                self.op(SHL);
                self.op(OR);
                self.get(L_TA);
                self.get(L_TD);
                self.ar(XOR, true);
                self.get(L_TB);
                self.get(L_TD);
                self.ar(XOR, true);
                self.ar(AND, true);
                self.i64c(top);
                self.ar(SHR_U, true);
                self.op(I32_WRAP_I64);
                self.i32c(1);
                self.op(AND);
                self.op(OR);
                self.op(I64_EXTEND_I32_U);
                self.set(L_FA);
                self.set_kind(K_NZCV);
                self.get(L_TD);
                self.set_reg(d, true)
            }
            OP_CCMP => {
                // The comparison's flags if the condition holds, else the instruction's four bits.
                self.cond((w >> 12) & 15);
                self.op(IF);
                self.op(I32);
                self.i32c(match (bit(w, 30), sf) {
                    (true, true) => K_SUB64,
                    (true, false) => K_SUB32,
                    (false, true) => K_ADD64,
                    (false, false) => K_ADD32,
                } as i32);
                self.reg(n, true);
                if bit(w, 11) {
                    self.i64c(m as i64)
                } else {
                    self.reg(m, true)
                }
                self.op(CALL);
                self.c.uleb(0);
                self.m.helper = true;
                self.op(ELSE);
                self.i32c((w & 15) as i32);
                self.op(END);
                self.op(I64_EXTEND_I32_U);
                self.set(L_FA);
                self.set_kind(K_NZCV)
            }
            OP_CSEL => {
                let c = (w >> 12) & 15;
                let inv = bit(w, 30);
                let inc = bit(w, 10);
                if n == 31 && m == 31 && inc && !inv && c < 14 {
                    // CSET: whether the opposite condition holds.
                    self.cond(c ^ 1);
                    if sf {
                        self.op(I64_EXTEND_I32_U);
                    }
                } else {
                    self.reg(n, sf);
                    self.reg(m, sf);
                    if inv {
                        self.konst(u64::MAX, sf);
                        self.ar(XOR, sf);
                    }
                    if inc {
                        self.konst(1, sf);
                        self.ar(ADD, sf);
                    }
                    self.cond(c);
                    self.op(SELECT);
                }
                self.set_reg(d, sf)
            }
            OP_DP2 => {
                let op = (w >> 10) & 63;
                if (8..=11).contains(&op) {
                    // LSLV, LSRV, ASRV, RORV: the amount is taken modulo the register's size, as WebAssembly takes it.
                    self.reg(n, sf);
                    self.reg(m, sf);
                    self.ar([SHL, SHR_U, SHR_S, ROTR][(op - 8) as usize], sf);
                    self.set_reg(d, sf);
                    return true;
                }
                if op != 2 && op != 3 {
                    return false;
                }
                // UDIV, SDIV, in 64 bits (a 32-bit operand extended): a division by zero gives zero, and the one
                // quotient that overflows wraps.
                let signed = op == 3;
                let widen = if signed { I64_EXTEND_I32_S } else { I64_EXTEND_I32_U };
                self.reg(n, sf);
                if !sf {
                    self.op(widen);
                }
                self.set(L_TA);
                self.reg(m, sf);
                if !sf {
                    self.op(widen);
                }
                self.set(L_TB);
                if signed && sf {
                    self.get(L_TB);
                    self.i64c(-1);
                    self.op(cmp(EQ, true));
                    self.op(IF);
                    self.op(I64);
                    self.i64c(0);
                    self.get(L_TA);
                    self.ar(SUB, true);
                    self.op(ELSE);
                }
                self.i64c(0);
                self.get(L_TA);
                self.get(L_TB);
                self.get(L_TB);
                self.op(cmp(EQZ, true));
                self.op(I64_EXTEND_I32_U);
                self.ar(OR, true);
                self.ar(if signed { DIV_S } else { DIV_U }, true);
                self.get(L_TB);
                self.op(cmp(EQZ, true));
                self.op(SELECT);
                if signed && sf {
                    self.op(END);
                }
                if !sf {
                    self.op(I32_WRAP_I64);
                }
                self.set_reg(d, sf)
            }
            OP_DP1 => {
                let op = (w >> 10) & 63;
                if op > 5 || (op == 3 && !sf) {
                    return false;
                }
                self.reg(n, sf);
                let bytes = if sf { 0x00ff_00ff_00ff_00ff } else { 0x00ff_00ff };
                match op {
                    4 => self.ar(CLZ, sf),
                    5 => {
                        // CLS: the bits after the sign bit that equal it.
                        self.reg(n, sf);
                        self.konst((size - 1) as u64, sf);
                        self.ar(SHR_S, sf);
                        self.ar(XOR, sf);
                        self.ar(CLZ, sf);
                        self.konst(1, sf);
                        self.ar(SUB, sf)
                    }
                    1 => self.swap(sf, bytes, 8),
                    2 if sf => {
                        self.swap(true, bytes, 8);
                        self.swap(true, 0x0000_ffff_0000_ffff, 16)
                    }
                    _ => {
                        // REV, and RBIT: the bytes reversed, then for RBIT the bits of each byte.
                        self.swap(sf, bytes, 8);
                        if sf {
                            self.swap(true, 0x0000_ffff_0000_ffff, 16);
                        }
                        self.konst((size / 2) as u64, sf);
                        self.ar(ROTR, sf);
                        if op == 0 {
                            self.swap(sf, 0x0f0f_0f0f_0f0f_0f0f, 4);
                            self.swap(sf, 0x3333_3333_3333_3333, 2);
                            self.swap(sf, 0x5555_5555_5555_5555, 1);
                        }
                    }
                }
                self.set_reg(d, sf)
            }
            OP_DP3 => {
                let op31 = (w >> 21) & 7;
                let sub = bit(w, 15);
                let a = ((w >> 10) & 31) as usize;
                if op31 == 0 {
                    // MADD, MSUB (MUL and MNEG with the zero register).
                    if a != 31 || sub {
                        self.reg(a, sf);
                    }
                    self.reg(n, sf);
                    self.reg(m, sf);
                    self.ar(MUL, sf);
                    if a != 31 || sub {
                        self.ar(if sub { SUB } else { ADD }, sf);
                    }
                    self.set_reg(d, sf);
                    return true;
                }
                if !sf {
                    return false;
                }
                match (op31, sub) {
                    (1, _) | (5, _) => {
                        // SMADDL, SMSUBL, UMADDL, UMSUBL: the product of the low halves, extended.
                        let widen = if op31 == 1 { I64_EXTEND_I32_S } else { I64_EXTEND_I32_U };
                        self.reg(a, true);
                        self.reg(n, false);
                        self.op(widen);
                        self.reg(m, false);
                        self.op(widen);
                        self.ar(MUL, true);
                        self.ar(if sub { SUB } else { ADD }, true);
                    }
                    (2, false) | (6, false) => self.mulh(n, m, op31 == 2),
                    _ => return false,
                }
                self.set_reg(d, true)
            }
            OP_LDST_UIMM | OP_LDST_IMM9 | OP_LDST_REG => return self.ldst(w),
            OP_LDR_LIT => {
                let opc = w >> 30;
                if opc == 3 {
                    return true; // PRFM
                }
                let a = (self.pc as i64).wrapping_add(sext((w >> 5) & 0x7ffff, 19) << 2);
                self.check(|e| e.i64c(a - LOW as i64));
                self.addr();
                self.access_op([I64_LOAD32_U, I64_LOAD, I64_LOAD32_S][opc as usize], if opc == 1 { 3 } else { 2 }, LOW);
                self.set_reg(d, true)
            }
            OP_LDSTP => {
                let opc = w >> 30;
                let mode = (w >> 23) & 3;
                let load = bit(w, 22);
                let t2 = ((w >> 10) & 31) as usize;
                if opc == 3 || (opc == 1 && (!load || mode == 0)) {
                    return false;
                }
                // Not the loads whose result is not defined: into the base with write-back, into one register twice.
                if load && ((mode & 1 != 0 && (n == d || n == t2) && n != 31) || d == t2) {
                    return false;
                }
                let scale = if opc == 2 { 3 } else { 2 };
                let off = sext((w >> 15) & 0x7f, 7) << scale;
                // The first of a pair loaded into the base is set before the second access.
                if load && d == n {
                    self.base_offset(n, if mode == 1 { 0 } else { off })
                } else {
                    self.base_kept(n, if mode == 1 { 0 } else { off })
                }
                let mut i = 0;
                while i < 2 {
                    let r = if i == 0 { d } else { t2 };
                    let at = self.disp + (i << scale);
                    self.addr();
                    if load {
                        self.access_op([I64_LOAD32_U, I64_LOAD32_S, I64_LOAD][opc as usize], scale, at);
                        self.set_reg(r, true);
                    } else {
                        self.reg(r, true);
                        self.access_op(if opc == 2 { I64_STORE } else { I64_STORE32 }, scale, at);
                    }
                    i += 1;
                }
                if mode & 1 != 0 {
                    self.write_back(n, off);
                }
            }
            OP_LDST_UIMM_FP | OP_LDST_IMM9_FP | OP_LDST_REG_FP => return self.ldst_fp(w),
            OP_FP_DP1 | OP_FP_DP2 | OP_FP_DP3 | OP_FP_CMP | OP_FP_CCMP | OP_FP_CSEL | OP_FP_IMM | OP_FP_INT | OP_FP_FIXED => return self.fp(w),
            OP_SIMD_COPY => return self.simd_copy(w),
            OP_SIMD_3SAME | OP_SIMD_SCALAR_3SAME | OP_SIMD_2MISC | OP_SIMD_SCALAR_2MISC | OP_SIMD_SHIFT_IMM | OP_SIMD_SCALAR_SHIFT
            | OP_SIMD_3DIFF | OP_SIMD_SCALAR_3DIFF | OP_SIMD_INDEXED | OP_SIMD_SCALAR_INDEXED | OP_SIMD_ACROSS | OP_SIMD_SCALAR_PAIR
            | OP_SIMD_SCALAR_COPY | OP_SIMD_PERMUTE | OP_SIMD_EXT | OP_SIMD_TBL => {
                // lanes.rs: what is not done on whole registers there is called.
                self.lanes_at(w);
                return lanes::vector(self, w) == Some(true);
            }
            OP_CRYPTO_SHA2 => return self.crypto_sha2(w),
            OP_CRYPTO_SHA3 => return self.crypto_sha3(w),
            OP_LDST_SIMD_MULTI | OP_LDST_SIMD_MULTIP | OP_LDST_SIMD_SINGLE | OP_LDST_SIMD_SINGLEP => return self.structures(w),
            // MOVI, MVNI, ORR, BIC and FMOV (vector, immediate): fp.rs modimm() has the constant.
            OP_SIMD_MODIMM => {
                let (imm, with) = match modimm(w) {
                    None => return false,
                    Some(Modimm::Set([lo, hi])) => {
                        if lo | hi == 0 {
                            self.vzero()
                        } else {
                            self.v128(lo, hi)
                        }
                        self.vput(d);
                        return true;
                    }
                    Some(Modimm::Orr(imm)) => (imm, V128_OR),
                    Some(Modimm::Bic(imm)) => (imm, V128_ANDNOT),
                };
                let l = self.vlocal(d);
                self.get(l);
                self.v128(imm, imm);
                self.simd(with);
                if !bit(w, 30) {
                    self.i64c(0);
                    self.simd(REPLACE_LANE[3]);
                    self.c.byte(1)
                }
                self.vput(d)
            }
            OP_LDR_LIT_FP => {
                let opc = w >> 30;
                if opc == 3 {
                    return false;
                }
                let a = (self.pc as i64).wrapping_add(sext((w >> 5) & 0x7ffff, 19) << 2);
                self.check(|e| e.i64c(a - LOW as i64));
                self.v_access(d, true, 2 + opc, 0)
            }
            OP_LDSTP_FP => {
                let opc = w >> 30;
                if opc == 3 {
                    return false;
                }
                let scale = 2 + opc;
                let mode = (w >> 23) & 3;
                let off = sext((w >> 15) & 0x7f, 7) << scale;
                self.base_kept(n, if mode == 1 { 0 } else { off });
                self.v_access(d, bit(w, 22), scale, 0);
                self.v_access(((w >> 10) & 31) as usize, bit(w, 22), scale, 1 << scale);
                if mode & 1 != 0 {
                    self.write_back(n, off);
                }
            }
            _ => return false,
        }
        true
    }

    /// The high half of the product of X[n] and X[m], which WebAssembly has no instruction for: from the four
    /// products of their halves.
    fn mulh(&mut self, n: usize, m: usize, signed: bool) {
        let hi = |e: &mut Self, l: u32| {
            e.get(l);
            e.i64c(32);
            e.ar(SHR_U, true)
        };
        let lo = |e: &mut Self, l: u32| {
            e.get(l);
            e.i64c(M32);
            e.ar(AND, true)
        };
        self.reg(n, true);
        self.set(L_TA);
        self.reg(m, true);
        self.set(L_TB);
        // TC = hi(a) lo(b) + (lo(a) lo(b) >> 32)
        hi(self, L_TA);
        lo(self, L_TB);
        self.ar(MUL, true);
        lo(self, L_TA);
        lo(self, L_TB);
        self.ar(MUL, true);
        self.i64c(32);
        self.ar(SHR_U, true);
        self.ar(ADD, true);
        self.set(L_TC);
        // TD = lo(a) hi(b) + lo(TC)
        lo(self, L_TA);
        hi(self, L_TB);
        self.ar(MUL, true);
        lo(self, L_TC);
        self.ar(ADD, true);
        self.set(L_TD);
        // hi(a) hi(b) + hi(TC) + hi(TD)
        hi(self, L_TA);
        hi(self, L_TB);
        self.ar(MUL, true);
        hi(self, L_TC);
        self.ar(ADD, true);
        hi(self, L_TD);
        self.ar(ADD, true);
        if signed {
            // A negative operand counted 2^64 times the other too much.
            let mut i = 0;
            while i < 2 {
                self.get(if i == 0 { L_TA } else { L_TB });
                self.i64c(63);
                self.ar(SHR_S, true);
                self.get(if i == 0 { L_TB } else { L_TA });
                self.ar(AND, true);
                self.ar(SUB, true);
                i += 1;
            }
        }
    }

    /// The address of the single-register forms (unsigned offset, 9-bit offset with or without write-back,
    /// register offset), checked, and what is to be added to the base afterwards.
    fn ldst_address(&mut self, w: u32, scale: u32) -> Option<i64> {
        let n = ((w >> 5) & 31) as usize;
        match decode(w) {
            OP_LDST_UIMM | OP_LDST_UIMM_FP => {
                self.base_kept(n, (((w >> 10) & 0xfff) as i64) << scale);
                None
            }
            OP_LDST_IMM9 | OP_LDST_IMM9_FP => {
                let mode = (w >> 10) & 3;
                let off = sext((w >> 12) & 0x1ff, 9);
                self.base_kept(n, if mode == 1 { 0 } else { off });
                if mode & 1 != 0 {
                    Some(off)
                } else {
                    None
                }
            }
            _ => {
                self.check(|e| {
                    e.reg_sp(n, true);
                    e.offset_register(((w >> 16) & 31) as usize, (w >> 13) & 7, if bit(w, 12) { scale } else { 0 });
                    e.ar(ADD, true);
                    e.i64c(LOW as i64);
                    e.ar(SUB, true);
                });
                None
            }
        }
    }

    fn ldst(&mut self, w: u32) -> bool {
        let size = w >> 30;
        let opc = (w >> 22) & 3;
        let op = decode(w);
        let n = ((w >> 5) & 31) as usize;
        let indexed = op == OP_LDST_IMM9 && (w >> 10) & 1 != 0;
        if op == OP_LDST_REG && !bit(w, 14) {
            return false;
        }
        if size == 3 && opc == 2 {
            // PRFM, which does nothing; of the 9-bit forms only the plain one is allocated.
            return op != OP_LDST_IMM9 || (w >> 10) & 3 == 0;
        }
        // Not the encodings that are not allocated, nor a load into its own base with write-back.
        if (size >= 2 && opc == 3) || (indexed && opc != 0 && n == (w & 31) as usize && n != 31) {
            return false;
        }
        let after = self.ldst_address(w, size);
        self.access(w);
        if let Some(off) = after {
            self.write_back(n, off);
        }
        true
    }

    fn ldst_fp(&mut self, w: u32) -> bool {
        let size = w >> 30;
        let scale = if bit(w, 23) {
            if size != 0 {
                return false;
            }
            4
        } else {
            size
        };
        let op = decode(w);
        if (op == OP_LDST_REG_FP && !bit(w, 14)) || (op == OP_LDST_IMM9_FP && (w >> 10) & 3 == 2) {
            return false;
        }
        let after = self.ldst_address(w, scale);
        self.v_access((w & 31) as usize, bit(w, 22), scale, 0);
        if let Some(off) = after {
            self.write_back(((w >> 5) & 31) as usize, off);
        }
        true
    }

    // --- the V registers, and scalar floating point -----------------------------------------------------------
    // fp.rs again, for the rows that run most.

    /// The local V[r] is in, noting that the region has it in a local, without touching the scalar cache.
    #[inline(never)]
    fn vlocal_raw(&mut self, r: usize) -> u32 {
        self.vt |= 1 << r;
        if self.vl[r] == 0 {
            self.vl[r] = self.new_local(V128);
        }
        self.vl[r] as u32
    }
    /// The local V[r] is in, materialising any scalar-cached lanes first.
    #[inline(never)]
    fn vlocal(&mut self, r: usize) -> u32 {
        self.scache_materialize(r);
        self.vlocal_raw(r)
    }
    /// Pops a vector into V[r]: its local, deferring the write-back to the block until flush_v().
    #[inline(never)]
    fn vput(&mut self, r: usize) {
        self.scache_drop(r);
        let l = self.vlocal_raw(r);
        self.set(l);
        self.vdirty |= 1 << r;
    }
    fn scache_find_sv(&self, r: usize) -> Option<usize> {
        let mut k = 0;
        while k < SV_SLOTS {
            if self.sc.sv[k] == r as u8 {
                return Some(k);
            }
            k += 1;
        }
        None
    }
    fn scache_find_se(&self, r: usize) -> Option<usize> {
        let mut k = 0;
        while k < SE_SLOTS {
            if self.sc.se[k] == r as u8 {
                return Some(k);
            }
            k += 1;
        }
        None
    }
    fn scache_drop(&mut self, r: usize) {
        if let Some(k) = self.scache_find_sv(r) {
            self.sc.sv[k] = SC_NONE;
        }
        if let Some(k) = self.scache_find_se(r) {
            self.sc.se[k] = SC_NONE;
        }
    }
    /// Packs a scalar-cached V[r] back into its v128 local (net stack 0) and marks it dirty.
    #[inline(never)]
    fn scache_materialize(&mut self, r: usize) {
        if let Some(k) = self.scache_find_sv(r) {
            self.sc.sv[k] = SC_NONE;
            let l0 = self.clocal(k * 4);
            self.get(l0);
            self.simd(SPLAT[2]);
            let mut j = 1;
            while j < 4 {
                let lj = self.clocal(k * 4 + j);
                self.get(lj);
                self.simd(REPLACE_LANE[2]);
                self.c.byte(j as u8);
                j += 1;
            }
            let l = self.vlocal_raw(r);
            self.set(l);
            self.vdirty |= 1 << r;
        } else if let Some(k) = self.scache_find_se(r) {
            self.sc.se[k] = SC_NONE;
            self.vzero();
            let l0 = self.clocal(SV_SLOTS * 4 + k);
            self.get(l0);
            self.simd(REPLACE_LANE[2]);
            self.c.byte(0);
            let l = self.vlocal_raw(r);
            self.set(l);
            self.vdirty |= 1 << r;
        }
    }
    /// Flushes all scalar-cached and deferred dirty V registers to the thread's block.
    #[inline(never)]
    fn flush_v(&mut self) {
        let mut k = 0;
        while k < SV_SLOTS {
            let r = self.sc.sv[k];
            if r != SC_NONE {
                self.scache_materialize(r as usize);
            }
            k += 1;
        }
        let mut k = 0;
        while k < SE_SLOTS {
            let r = self.sc.se[k];
            if r != SC_NONE {
                self.scache_materialize(r as usize);
            }
            k += 1;
        }
        let mut dirty = self.vdirty;
        self.vdirty = 0;
        while dirty != 0 {
            let r = dirty.trailing_zeros() as usize;
            dirty &= !(1 << r);
            self.get(L_BLOCK);
            self.get(self.vl[r] as u32);
            self.simd_access(V128_STORE, 4, vat(r));
        }
    }
    /// Allocates (or reuses) a 4-lane scalar cache slot for V[r], evicting an unpinned slot if full.
    #[inline(never)]
    fn scache_alloc_sv(&mut self, r: usize, pin0: usize, pin1: usize) -> usize {
        if let Some(k) = self.scache_find_sv(r) {
            return k;
        }
        if let Some(k) = self.scache_find_se(r) {
            self.sc.se[k] = SC_NONE;
        }
        let mut k = 0;
        while k < SV_SLOTS {
            if self.sc.sv[k] == SC_NONE {
                self.sc.sv[k] = r as u8;
                return k;
            }
            k += 1;
        }
        let mut tries = 0;
        let mut k = self.sc.sv_next as usize;
        while tries < SV_SLOTS {
            let cur = self.sc.sv[k] as usize;
            if cur != pin0 && cur != pin1 {
                self.sc.sv_next = ((k + 1) % SV_SLOTS) as u8;
                self.scache_materialize(cur);
                self.sc.sv[k] = r as u8;
                return k;
            }
            k = (k + 1) % SV_SLOTS;
            tries += 1;
        }
        self.scache_materialize(self.sc.sv[0] as usize);
        self.sc.sv[0] = r as u8;
        0
    }
    /// Allocates (or reuses) a 1-lane zero-extended scalar cache slot for V[r].
    #[inline(never)]
    fn scache_alloc_se(&mut self, r: usize) -> usize {
        if let Some(k) = self.scache_find_se(r) {
            return k;
        }
        if let Some(k) = self.scache_find_sv(r) {
            self.sc.sv[k] = SC_NONE;
        }
        let mut k = 0;
        while k < SE_SLOTS {
            if self.sc.se[k] == SC_NONE {
                self.sc.se[k] = r as u8;
                return k;
            }
            k += 1;
        }
        let k = self.sc.se_next as usize;
        self.sc.se_next = ((k + 1) % SE_SLOTS) as u8;
        self.scache_materialize(self.sc.se[k] as usize);
        self.sc.se[k] = r as u8;
        k
    }
    /// Reads the four i32 lanes of V[r] into `dst[0..4]` without mutating cache ownership.
    #[inline(never)]
    fn scache_read4(&mut self, r: usize, dst: [u32; 4]) {
        if let Some(k) = self.scache_find_sv(r) {
            let mut j = 0;
            while j < 4 {
                let l = self.clocal(k * 4 + j);
                self.get(l);
                self.set(dst[j]);
                j += 1;
            }
        } else if let Some(k) = self.scache_find_se(r) {
            let l0 = self.clocal(SV_SLOTS * 4 + k);
            self.get(l0);
            self.set(dst[0]);
            let mut j = 1;
            while j < 4 {
                self.i32c(0);
                self.set(dst[j]);
                j += 1;
            }
        } else {
            let lv = self.vlocal_raw(r);
            let mut j = 0;
            while j < 4 {
                self.get(lv);
                self.simd(EXTRACT_LANE_U[2]);
                self.c.byte(j as u8);
                self.set(dst[j]);
                j += 1;
            }
        }
    }
    /// Pushes lane 0 (u32) of V[r] onto the Wasm stack without mutating cache ownership.
    #[inline(never)]
    fn scache_read0(&mut self, r: usize) {
        if let Some(k) = self.scache_find_sv(r) {
            let l0 = self.clocal(k * 4);
            self.get(l0);
        } else if let Some(k) = self.scache_find_se(r) {
            let l0 = self.clocal(SV_SLOTS * 4 + k);
            self.get(l0);
        } else {
            let lv = self.vlocal_raw(r);
            self.get(lv);
            self.simd(EXTRACT_LANE_U[2]);
            self.c.byte(0);
        }
    }
    /// Pushes a vector that is all zero (a local never set), for what is to be put into a V register.
    #[inline(never)]
    fn vzero(&mut self) {
        if self.vl[32] == 0 {
            self.vl[32] = self.new_local(V128);
        }
        self.get(self.vl[32] as u32)
    }
    #[inline(never)]
    fn simd(&mut self, op: u32) {
        self.op(PREFIX_FD);
        self.c.uleb(op)
    }
    #[inline(never)]
    fn simd_access(&mut self, op: u32, align: u32, offset: u32) {
        self.simd(op);
        self.c.uleb(align);
        self.c.uleb(offset)
    }
    #[inline(never)]
    fn simd_shuffle(&mut self, t: [u8; 16]) {
        self.simd(I8X16_SHUFFLE);
        let mut i = 0;
        while i < 16 {
            self.c.byte(t[i]);
            i += 1;
        }
    }
    #[inline(never)]
    fn vtemp_local(&mut self, i: usize) -> u32 {
        if self.vtemp[i] == 0 {
            self.vtemp[i] = self.new_local(V128);
        }
        self.vtemp[i] as u32
    }
    #[inline(never)]
    fn clocal(&mut self, i: usize) -> u32 {
        if self.ctemp[i] == 0 {
            self.ctemp[i] = self.new_local(I32);
        }
        self.ctemp[i] as u32
    }
    /// Pushes sigma1(v) = rotr(v,17) ^ rotr(v,19) ^ (v>>10) on each i32x4 lane of v128 local `vt`.
    #[inline(never)]
    fn emit_sha256_sigma1(&mut self, vt: u32) {
        self.get(vt);
        self.i32c(17);
        self.simd(I32X4_SHR_U);
        self.get(vt);
        self.i32c(15);
        self.simd(I32X4_SHL);
        self.simd(V128_XOR);
        self.get(vt);
        self.i32c(19);
        self.simd(I32X4_SHR_U);
        self.simd(V128_XOR);
        self.get(vt);
        self.i32c(13);
        self.simd(I32X4_SHL);
        self.simd(V128_XOR);
        self.get(vt);
        self.i32c(10);
        self.simd(I32X4_SHR_U);
        self.simd(V128_XOR);
    }
    /// Emits four SHA-256 rounds reading X from V[x_reg], Y from V[y_reg], W from V[w_reg],
    /// optionally saving old X to `save_x_to`, and writing updated X to `out_x` and/or updated Y to `out_y`.
    fn emit_sha256_rounds(
        &mut self,
        x_reg: usize,
        y_reg: usize,
        w_reg: usize,
        out_x: Option<usize>,
        out_y: Option<usize>,
        save_x_to: Option<usize>,
    ) {
        let lw = self.vlocal(w_reg);
        let mut s = [0u32; 8];
        let mut i = 0;
        while i < 8 {
            s[i] = self.clocal(SC_SCRATCH + i);
            i += 1;
        }
        let lt1 = self.clocal(SC_SCRATCH + 8);
        self.scache_read4(x_reg, [s[0], s[1], s[2], s[3]]);
        self.scache_read4(y_reg, [s[4], s[5], s[6], s[7]]);
        if let Some(t) = save_x_to {
            let kt = self.scache_alloc_sv(t, x_reg, y_reg);
            let mut j = 0;
            while j < 4 {
                let lj = self.clocal(kt * 4 + j);
                self.get(s[j]);
                self.set(lj);
                j += 1;
            }
        }
        let mut round = 0;
        while round < 4 {
            let [la, lb, lc, ld, le, lf, lg, lh] = s;
            // t1 = h + (rotr(e,6)^rotr(e,11)^rotr(e,25)) + (((f^g)&e)^g) + W[round]
            self.get(lh);
            self.get(le);
            self.i32c(6);
            self.op(ROTR);
            self.get(le);
            self.i32c(11);
            self.op(ROTR);
            self.op(XOR);
            self.get(le);
            self.i32c(25);
            self.op(ROTR);
            self.op(XOR);
            self.op(ADD);
            self.get(lf);
            self.get(lg);
            self.op(XOR);
            self.get(le);
            self.op(AND);
            self.get(lg);
            self.op(XOR);
            self.op(ADD);
            self.get(lw);
            self.simd(EXTRACT_LANE_U[2]);
            self.c.byte(round as u8);
            self.op(ADD);
            self.set(lt1);
            if round < 3 || out_y.is_some() {
                // new_e = d + t1 (overwrites dead ld)
                self.get(ld);
                self.get(lt1);
                self.op(ADD);
                self.set(ld);
            }
            if round < 3 || out_x.is_some() {
                // new_a = t1 + (rotr(a,2)^rotr(a,13)^rotr(a,22)) + ((a&b)|((a|b)&c)) (overwrites dead lh)
                self.get(lt1);
                self.get(la);
                self.i32c(2);
                self.op(ROTR);
                self.get(la);
                self.i32c(13);
                self.op(ROTR);
                self.op(XOR);
                self.get(la);
                self.i32c(22);
                self.op(ROTR);
                self.op(XOR);
                self.op(ADD);
                self.get(la);
                self.get(lb);
                self.op(AND);
                self.get(la);
                self.get(lb);
                self.op(OR);
                self.get(lc);
                self.op(AND);
                self.op(OR);
                self.op(ADD);
                self.set(lh);
            }
            s = [lh, la, lb, lc, ld, le, lf, lg];
            round += 1;
        }
        if let Some(dx) = out_x {
            let kx = self.scache_alloc_sv(dx, out_y.unwrap_or(usize::MAX), save_x_to.unwrap_or(usize::MAX));
            let mut j = 0;
            while j < 4 {
                let lj = self.clocal(kx * 4 + j);
                self.get(s[j]);
                self.set(lj);
                j += 1;
            }
        }
        if let Some(dy) = out_y {
            let ky = self.scache_alloc_sv(dy, out_x.unwrap_or(usize::MAX), save_x_to.unwrap_or(usize::MAX));
            let mut j = 0;
            while j < 4 {
                let lj = self.clocal(ky * 4 + j);
                self.get(s[4 + j]);
                self.set(lj);
                j += 1;
            }
        }
    }
    /// Peephole fusion for `mov Vt.16b, Va.16b; sha256h Qa, Qb, Vw; sha256h2 Qb, Qt, Vw` within one basic block:
    /// runs the 4 SHA-256 rounds once instead of twice when registers do not alias in a way that alters sequential semantics.
    fn sha256_fused(&mut self, w0: u32, w1: u32, w2: u32) -> bool {
        // w0 must be `orr Vt.16b, Va.16b, Va.16b` (mov Vt.16b, Va.16b).
        if w0 & 0xffe0_fc00 != 0x4ea0_1c00 {
            return false;
        }
        let a0 = ((w0 >> 5) & 31) as usize;
        if a0 != ((w0 >> 16) & 31) as usize {
            return false;
        }
        if decode(w1) != OP_CRYPTO_SHA3 || ((w1 >> 12) & 7) != 4 {
            return false;
        }
        if decode(w2) != OP_CRYPTO_SHA3 || ((w2 >> 12) & 7) != 5 {
            return false;
        }
        let t = (w0 & 31) as usize;
        let a = (w1 & 31) as usize;
        let b = ((w1 >> 5) & 31) as usize;
        let w = ((w1 >> 16) & 31) as usize;
        let d2 = (w2 & 31) as usize;
        let n2 = ((w2 >> 5) & 31) as usize;
        let m2 = ((w2 >> 16) & 31) as usize;
        if a0 != a || d2 != b || n2 != t || m2 != w {
            return false;
        }
        if t == a || t == b || t == w || a == b || a == w {
            return false;
        }
        self.emit_sha256_rounds(a, b, w, Some(a), Some(b), Some(t));
        true
    }
    /// Inlined SHA1H, SHA1SU1 and SHA256SU0 (row crypto_sha2).
    fn crypto_sha2(&mut self, w: u32) -> bool {
        let op = (w >> 12) & 3;
        let d = (w & 31) as usize;
        let n = ((w >> 5) & 31) as usize;
        match op {
            0 => {
                // SHA1H Sd, Sn: [rotr(Vn[0], 2), 0, 0, 0], kept in the 1-lane scalar cache.
                let tmp = self.clocal(SC_SCRATCH);
                self.scache_read0(n);
                self.i32c(2);
                self.op(ROTR);
                self.set(tmp);
                let k = self.scache_alloc_se(d);
                let lk = self.clocal(SV_SLOTS * 4 + k);
                self.get(tmp);
                self.set(lk);
            }
            1 => {
                // SHA1SU1 Vd.4S, Vn.4S
                let ld = self.vlocal(d);
                let ln = self.vlocal(n);
                let vt0 = self.vtemp_local(0);
                let vt1 = self.vtemp_local(1);
                self.get(ld);
                self.get(ln);
                self.vzero();
                self.simd_shuffle([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
                self.simd(V128_XOR);
                self.tee(vt0);
                self.i32c(1);
                self.simd(I32X4_SHL);
                self.get(vt0);
                self.i32c(31);
                self.simd(I32X4_SHR_U);
                self.simd(V128_OR);
                self.tee(vt0);
                // Lane 3 ^= rotl32(lane 0, 1) without leaving SIMD registers.
                self.vzero();
                self.get(vt0);
                self.simd_shuffle([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 16, 17, 18, 19]);
                self.tee(vt1);
                self.i32c(1);
                self.simd(I32X4_SHL);
                self.get(vt1);
                self.i32c(31);
                self.simd(I32X4_SHR_U);
                self.simd(V128_OR);
                self.simd(V128_XOR);
                self.vput(d);
            }
            2 => {
                // SHA256SU0 Vd.4S, Vn.4S
                let ld = self.vlocal(d);
                let ln = self.vlocal(n);
                let vt0 = self.vtemp_local(0);
                self.get(ld);
                self.get(ld);
                self.get(ln);
                self.simd_shuffle([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
                self.tee(vt0);
                self.i32c(7);
                self.simd(I32X4_SHR_U);
                self.get(vt0);
                self.i32c(25);
                self.simd(I32X4_SHL);
                self.simd(V128_XOR);
                self.get(vt0);
                self.i32c(18);
                self.simd(I32X4_SHR_U);
                self.simd(V128_XOR);
                self.get(vt0);
                self.i32c(14);
                self.simd(I32X4_SHL);
                self.simd(V128_XOR);
                self.get(vt0);
                self.i32c(3);
                self.simd(I32X4_SHR_U);
                self.simd(V128_XOR);
                self.simd(I32X4_ADD);
                self.vput(d);
            }
            _ => return false,
        }
        true
    }
    /// Inlined SHA1C/P/M, SHA1SU0, SHA256H/H2 and SHA256SU1 (row crypto_sha3).
    fn crypto_sha3(&mut self, w: u32) -> bool {
        let op = (w >> 12) & 7;
        let d = (w & 31) as usize;
        let n = ((w >> 5) & 31) as usize;
        let m = ((w >> 16) & 31) as usize;
        match op {
            0..=2 => {
                // SHA1C, SHA1P, SHA1M: 4 rounds in i32 locals, keeping V[d] in the scalar lane cache.
                let lm_v = self.vlocal(m);
                let mut s = [0u32; 5];
                let mut i = 0;
                while i < 5 {
                    s[i] = self.clocal(SC_SCRATCH + i);
                    i += 1;
                }
                self.scache_read4(d, [s[0], s[1], s[2], s[3]]);
                self.scache_read0(n);
                self.set(s[4]);
                let mut round = 0;
                while round < 4 {
                    let [la, lb, lc, ld, le] = s;
                    self.get(la);
                    self.i32c(5);
                    self.op(ROTL);
                    match op {
                        0 => {
                            // Choose: ((c ^ d) & b) ^ d
                            self.get(lc);
                            self.get(ld);
                            self.op(XOR);
                            self.get(lb);
                            self.op(AND);
                            self.get(ld);
                            self.op(XOR);
                        }
                        1 => {
                            // Parity: b ^ c ^ d
                            self.get(lb);
                            self.get(lc);
                            self.op(XOR);
                            self.get(ld);
                            self.op(XOR);
                        }
                        _ => {
                            // Majority: (b & c) | ((b | c) & d)
                            self.get(lb);
                            self.get(lc);
                            self.op(AND);
                            self.get(lb);
                            self.get(lc);
                            self.op(OR);
                            self.get(ld);
                            self.op(AND);
                            self.op(OR);
                        }
                    }
                    self.op(ADD);
                    self.get(le);
                    self.op(ADD);
                    self.get(lm_v);
                    self.simd(EXTRACT_LANE_U[2]);
                    self.c.byte(round as u8);
                    self.op(ADD);
                    self.set(le);
                    self.get(lb);
                    self.i32c(2);
                    self.op(ROTR);
                    self.set(lb);
                    s = [le, la, lb, lc, ld];
                    round += 1;
                }
                let k = self.scache_alloc_sv(d, usize::MAX, usize::MAX);
                let mut j = 0;
                while j < 4 {
                    let lj = self.clocal(k * 4 + j);
                    self.get(s[j]);
                    self.set(lj);
                    j += 1;
                }
            }
            3 => {
                // SHA1SU0 Vd.4S, Vn.4S, Vm.4S
                let ld = self.vlocal(d);
                let ln = self.vlocal(n);
                let lm = self.vlocal(m);
                self.get(ld);
                self.get(ln);
                self.simd_shuffle([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
                self.get(ld);
                self.simd(V128_XOR);
                self.get(lm);
                self.simd(V128_XOR);
                self.vput(d);
            }
            4 => self.emit_sha256_rounds(d, n, m, Some(d), None, None),
            5 => self.emit_sha256_rounds(n, d, m, None, Some(d), None),
            6 => {
                // SHA256SU1 Vd.4S, Vn.4S, Vm.4S
                let ld = self.vlocal(d);
                let ln = self.vlocal(n);
                let lm = self.vlocal(m);
                let vt0 = self.vtemp_local(0);
                let vt1 = self.vtemp_local(1);
                // base = Vd + [Vn[1], Vn[2], Vn[3], Vm[0]]
                self.get(ld);
                self.get(ln);
                self.get(lm);
                self.simd_shuffle([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
                self.simd(I32X4_ADD);
                self.set(vt0);
                // vt1 = [Vm[2], Vm[3], 0, 0] -> sigma1(vt1) = [s1(Vm[2]), s1(Vm[3]), 0, 0]
                self.get(lm);
                self.vzero();
                self.simd_shuffle([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
                self.set(vt1);
                // vt0 = [r0, r1, base[2], base[3]]
                self.get(vt0);
                self.emit_sha256_sigma1(vt1);
                self.simd(I32X4_ADD);
                self.tee(vt0);
                // vt1 = [0, 0, r0, r1] -> sigma1(vt1) = [0, 0, s1(r0), s1(r1)]
                self.vzero();
                self.get(vt0);
                self.simd_shuffle([0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23]);
                self.set(vt1);
                self.emit_sha256_sigma1(vt1);
                self.simd(I32X4_ADD);
                self.vput(d);
            }
            _ => return false,
        }
        true
    }
    /// Pushes the scalar in V[r]: a double, or a single.
    #[inline(never)]
    fn fget(&mut self, r: usize, double: bool) {
        let l = self.vlocal(r);
        self.get(l);
        self.simd(if double { F64X2_EXTRACT_LANE } else { F32X4_EXTRACT_LANE });
        self.c.byte(0)
    }
    /// Pushes a vector of these halves.
    #[inline(never)]
    fn v128(&mut self, lo: u64, hi: u64) {
        self.simd(V128_CONST);
        let mut i = 0;
        while i < 16 {
            self.c.byte(((if i < 8 { lo } else { hi }) >> (8 * (i & 7))) as u8);
            i += 1;
        }
    }
    /// fp.rs simd_copy(): DUP, INS, SMOV and UMOV, with the lanes of WebAssembly's vectors.
    fn simd_copy(&mut self, w: u32) -> bool {
        let q = bit(w, 30);
        let imm5 = (w >> 16) & 31;
        let imm4 = (w >> 11) & 15;
        let d = (w & 31) as usize;
        let n = ((w >> 5) & 31) as usize;
        if imm5 & 15 == 0 {
            return false;
        }
        let size = imm5.trailing_zeros();
        let index = imm5 >> (size + 1);
        let s = size as usize;
        if bit(w, 29) {
            // INS (element): one element of V[n] into one of V[d].
            if !q {
                return false;
            }
            let l = self.vlocal(d);
            self.get(l);
            let m = self.vlocal(n);
            self.get(m);
            self.simd(EXTRACT_LANE_U[s]);
            self.c.byte((imm4 >> size) as u8);
            self.simd(REPLACE_LANE[s]);
            self.c.byte(index as u8);
            self.vput(d);
            return true;
        }
        match imm4 {
            // DUP of an element: its bytes into every element, and zero bytes (from the zero vector) past 8 if not Q.
            0 if !(size == 3 && !q) => {
                let m = self.vlocal(n);
                self.get(m);
                self.vzero();
                self.simd(I8X16_SHUFFLE);
                let mut i = 0;
                while i < 16 {
                    self.c.byte(if q || i < 8 { ((index << size) + (i & ((1 << size) - 1))) as u8 } else { 16 });
                    i += 1;
                }
                self.vput(d)
            }
            // DUP of a general register.
            1 if !(size == 3 && !q) => {
                self.reg(n, size == 3);
                self.simd(SPLAT[s]);
                if !q {
                    self.i64c(0);
                    self.simd(REPLACE_LANE[3]);
                    self.c.byte(1)
                }
                self.vput(d)
            }
            // INS of a general register.
            3 if q => {
                let l = self.vlocal(d);
                self.get(l);
                self.reg(n, size == 3);
                self.simd(REPLACE_LANE[s]);
                self.c.byte(index as u8);
                self.vput(d)
            }
            // SMOV: to W (8, 16 bits) or X (8, 16, 32 bits).
            5 if size <= (if q { 2 } else { 1 }) => {
                let m = self.vlocal(n);
                self.get(m);
                self.simd(EXTRACT_LANE_S[s]);
                self.c.byte(index as u8);
                if q {
                    self.op(I64_EXTEND_I32_S)
                }
                self.set_reg(d, q)
            }
            // UMOV: to W (8, 16, 32 bits) or X (64 bits).
            7 if q == (size == 3) => {
                let m = self.vlocal(n);
                self.get(m);
                self.simd(EXTRACT_LANE_U[s]);
                self.c.byte(index as u8);
                self.set_reg(d, q)
            }
            _ => return false,
        }
        true
    }
    /// With a vector on the stack: its upper half zero.
    #[inline(never)]
    fn upper_zero(&mut self) {
        self.i64c(0);
        self.simd(REPLACE_LANE[3]);
        self.c.byte(1)
    }
    // --- lanes.rs, emitted ----------------------------------------------------------------------------------

    /// Pushes the operands of an operation. The result of the one before is on the stack still (result()): where it
    /// is the first operand it need not be pushed again, else it goes.
    fn operands(&mut self, args: &[Ev]) {
        let mut i = 0;
        if self.vtop != 0 {
            if args[0] == Ev(TEMP | self.vtop as u32) {
                i = 1
            } else {
                self.op(DROP)
            }
            self.vtop = 0;
        }
        while i < args.len() {
            let Ev(e) = args[i];
            match e & !0xff {
                0 => {
                    let l = self.vlocal(e as usize);
                    self.get(l)
                }
                TEMP => self.get(e & 0xff),
                _ => match self.consts[(e & 0xff) as usize] {
                    (_, 0) => self.vzero(),
                    (3, v) => {
                        self.i64c(v as i64);
                        self.simd(SPLAT[3])
                    }
                    (size, v) => {
                        self.i32c(v as i32);
                        self.simd(SPLAT[size as usize])
                    }
                },
            }
            i += 1;
        }
    }
    /// Before what is not an operation on vectors: the result on the stack goes (it is in its local).
    fn settle(&mut self) {
        if self.vtop != 0 {
            self.op(DROP);
            self.vtop = 0;
        }
    }
    /// The result of the operation just emitted: into a local of the instruction's own (it may be used again), and
    /// on the stack for the next operation.
    fn result(&mut self) -> Ev {
        if self.vnext == VTEMPS {
            self.fail = true;
            self.vnext = 0;
        }
        if self.vtemp[self.vnext] == 0 {
            self.vtemp[self.vnext] = self.new_local(V128);
        }
        let t = self.vtemp[self.vnext];
        self.vnext += 1;
        self.tee(t as u32);
        self.vtop = t;
        Ev(TEMP | t as u32)
    }
    /// With a vector on the stack: only the lanes `how` keeps, the rest zero.
    fn keep(&mut self, how: Put) {
        match how {
            Put::All => {}
            Put::Element(s) if s < 3 => {
                self.v128((1 << (8 << s)) - 1, 0);
                self.simd(V128_AND)
            }
            _ => self.upper_zero(),
        }
    }
    /// V[d] becomes `v` as `how` says.
    fn place(&mut self, d: usize, v: Ev, how: Put) {
        if how == Put::High {
            self.operands(&[Ev(d as u32), v]);
            self.simd(EXTRACT_LANE_U[3]);
            self.c.byte(0);
            self.simd(REPLACE_LANE[3]);
            self.c.byte(1);
        } else {
            self.operands(&[v]);
            self.keep(how);
        }
        self.vput(d)
    }
    /// The conversions between doubles and 64-bit integers: WebAssembly's scalar ones, lane by lane.
    fn lanes64(&mut self, op: Op, a: Ev) -> Ev {
        let to_int = matches!(op, Op::TruncS | Op::TruncU);
        let unsigned = matches!(op, Op::TruncU | Op::ConvertU) as u8;
        let mut lane = 0;
        while lane < 2 {
            self.operands(&[a]);
            self.simd(if to_int { F64X2_EXTRACT_LANE } else { EXTRACT_LANE_S[3] });
            self.c.byte(lane);
            if to_int {
                self.op(PREFIX_FC);
                self.c.uleb((TRUNC_SAT + 6 + unsigned) as u32)
            } else {
                self.op(F32_CONVERT_I32_S + 7 + unsigned)
            }
            if lane == 0 {
                self.simd(if to_int { SPLAT[3] } else { F64X2_SPLAT })
            } else {
                self.simd(if to_int { REPLACE_LANE[3] } else { F64X2_REPLACE_LANE });
                self.c.byte(1)
            }
            lane += 1;
        }
        self.result()
    }
    /// lanes.rs is to emit instruction `w`.
    fn lanes_at(&mut self, w: u32) {
        self.word = w;
        self.vnext = 0;
        self.vtop = 0;
        self.nconsts = 0;
    }
    /// LD1..LD4 and ST1..ST4 (lanes.rs multi(), one()): one check of the base for all of it, which is at most 64
    /// bytes (SLACK).
    fn structures(&mut self, w: u32) -> bool {
        let op = decode(w);
        let (n, m) = (((w >> 5) & 31) as usize, ((w >> 16) & 31) as usize);
        let multi = matches!(op, OP_LDST_SIMD_MULTI | OP_LDST_SIMD_MULTIP);
        let (shape, single) = (lanes::multiple(w), lanes::single(w));
        let total = match (multi, shape, single) {
            (true, Some((_, _, total)), _) | (false, _, Some((_, _, _, total))) => total,
            _ => return false,
        };
        self.base_kept(n, 0);
        self.lanes_at(w);
        match (shape, single) {
            (Some((selem, rpt, _)), _) if multi => lanes::multi(self, w, selem, rpt),
            (_, Some((selem, scale, lane, _))) => lanes::one(self, w, selem, scale, lane),
            _ => {}
        }
        if matches!(op, OP_LDST_SIMD_MULTIP | OP_LDST_SIMD_SINGLEP) {
            if m == 31 {
                self.write_back(n, total as i64)
            } else {
                self.reg_sp(n, true);
                self.reg(m, true);
                self.ar(ADD, true);
                self.set_reg_sp(n, true)
            }
        }
        true
    }
    /// Pushes the low or (`half` 1) the high 64 bits of V[r].
    #[inline(never)]
    fn vhalf(&mut self, r: usize, half: u8) {
        let l = self.vlocal(r);
        self.get(l);
        self.simd(EXTRACT_LANE_U[3]);
        self.c.byte(half)
    }
    /// Pushes the bits of a double, or of a single.
    #[inline(never)]
    fn fbits(&mut self, bits: u64, double: bool) {
        self.op(if double { F64_CONST } else { F32_CONST });
        let mut i = 0;
        while i < if double { 8 } else { 4 } {
            self.c.byte((bits >> (8 * i)) as u8);
            i += 1;
        }
    }
    /// With a vector that is all zero (vzero()) and then 64 bits on the stack: V[d] becomes them, and the rest of it zero.
    #[inline(never)]
    fn vset_low(&mut self, d: usize) {
        self.simd(REPLACE_LANE[3]);
        self.c.byte(0);
        self.vput(d)
    }
    /// With a vector that is all zero and then a scalar on the stack: V[d] becomes it, and the rest of it zero. With
    /// `w`, a NaN is not taken: which NaN the architecture gives (float.rs) WebAssembly leaves open, so then the
    /// handler of instruction `w` does it again, and V[d] is what it leaves in the block.
    #[inline(never)]
    fn fset(&mut self, d: usize, double: bool, w: Option<u32>) {
        let replace = if double { F64X2_REPLACE_LANE } else { F32X4_REPLACE_LANE };
        let Some(w) = w else {
            self.simd(replace);
            self.c.byte(0);
            return self.vput(d);
        };
        let t = if double { L_DA } else { L_SA };
        self.set(t);
        self.op(DROP);
        self.flush_v();
        self.get(t);
        self.get(t);
        self.op(fl(F_NE, double));
        self.op(IF);
        self.op(VOID);
        self.push(Label::If);
        self.get(L_BLOCK);
        self.i32c(w as i32);
        self.i32c(self.pc as i32);
        self.i32c(interp::called(decode(w)) as i32);
        self.op(CALL_INDIRECT);
        self.c.uleb(0);
        self.c.uleb(0);
        self.op(DROP);
        let l = self.vlocal(d);
        self.get(L_BLOCK);
        self.simd_access(V128_LOAD, 4, vat(d));
        self.set(l);
        self.op(ELSE);
        self.vzero();
        self.get(t);
        self.simd(replace);
        self.c.byte(0);
        self.vput(d);
        self.op(END);
        self.pop()
    }
    /// Pushes what FCMP makes of V[n] and V[m] (or zero) as N, Z, C and V (fp.rs compare()).
    fn fcompare(&mut self, n: usize, m: Option<usize>, double: bool) {
        let (a, b) = if double { (L_DA, L_DB) } else { (L_SA, L_SB) };
        self.fget(n, double);
        self.set(a);
        match m {
            Some(m) => self.fget(m, double),
            None => self.fbits(0, double),
        }
        self.set(b);
        // Equal 0110, else less 1000, else greater 0010, else unordered 0011.
        for v in [6, 8, 2, 3] {
            self.i64c(v)
        }
        for op in [F_GT, F_LT, F_EQ] {
            self.get(a);
            self.get(b);
            self.op(fl(op, double));
            self.op(SELECT)
        }
    }

    /// The scalar floating point that has code of its own here: fp.rs fp_dp1(), fp_dp2(), fp_cmp(), fp_ccmp(),
    /// fp_csel(), fp_imm(), fp_int() and fp_fixed(), but for FRINTA and FCVTA (and what those find undefined), and
    /// fp_dp3() where the engine has a fused multiply-add.
    fn fp(&mut self, w: u32) -> bool {
        let ty = (w >> 22) & 3;
        let double = ty == 1;
        let d = (w & 31) as usize;
        let n = ((w >> 5) & 31) as usize;
        let m = ((w >> 16) & 31) as usize;
        let op = decode(w);
        if op == OP_FP_INT {
            return self.fp_int(w);
        }
        if ty > 1 {
            return false;
        }
        match op {
            OP_FP_DP2 => {
                let op = (w >> 12) & 15;
                if op > 8 {
                    return false;
                }
                self.vzero();
                self.fget(n, double);
                self.fget(m, double);
                // The maximum of two zeros is the positive one, the minimum the negative one, as float.rs has it.
                // FMAXNM and FMINNM are FMAX and FMIN where no operand is a NaN, and the result is then not one.
                self.op(fl([F_MUL, F_DIV, F_ADD, F_SUB, F_MAX, F_MIN, F_MAX, F_MIN, F_MUL][op as usize], double));
                if op == 8 {
                    self.op(fl(F_NEG, double))
                }
                self.fset(d, double, Some(w))
            }
            OP_FP_DP1 => match (w >> 15) & 63 {
                // FMOV, FABS and FNEG work on the bits.
                op @ 0..=2 => {
                    let sign: u64 = if double { 1 << 63 } else { 1 << 31 };
                    self.vzero();
                    self.vhalf(n, 0);
                    if !double {
                        self.i64c(M32);
                        self.ar(AND, true)
                    }
                    if op != 0 {
                        self.i64c(if op == 1 { sign - 1 } else { sign } as i64);
                        self.ar(if op == 1 { AND } else { XOR }, true)
                    }
                    self.vset_low(d)
                }
                // FSQRT; FRINTN, P, M, Z; FRINTX and I, which round by FPCR (taken as to nearest).
                op @ (3 | 8..=11 | 14 | 15) => {
                    self.vzero();
                    self.fget(n, double);
                    self.op(fl([F_SQRT, F_NEAREST, F_CEIL, F_FLOOR, F_TRUNC, F_NEAREST][if op == 3 { 0 } else { (op as usize - 7).min(5) }], double));
                    self.fset(d, double, Some(w))
                }
                // FCVT to single, and to double, from the other.
                4 if double => {
                    self.vzero();
                    self.fget(n, true);
                    self.op(F32_DEMOTE_F64);
                    self.fset(d, false, Some(w))
                }
                5 if !double => {
                    self.vzero();
                    self.fget(n, false);
                    self.op(F64_PROMOTE_F32);
                    self.fset(d, true, Some(w))
                }
                _ => return false,
            },
            OP_FP_CMP => {
                self.fcompare(n, if bit(w, 3) { None } else { Some(m) }, double);
                self.set(L_FA);
                self.set_kind(K_NZCV)
            }
            OP_FP_CCMP => {
                self.cond((w >> 12) & 15);
                self.set(L_T32);
                self.fcompare(n, Some(m), double);
                self.i64c((w & 15) as i64);
                self.get(L_T32);
                self.op(SELECT);
                self.set(L_FA);
                self.set_kind(K_NZCV)
            }
            OP_FP_CSEL => {
                self.vzero();
                self.vhalf(n, 0);
                self.vhalf(m, 0);
                self.cond((w >> 12) & 15);
                self.op(SELECT);
                if !double {
                    self.i64c(M32);
                    self.ar(AND, true)
                }
                self.vset_low(d)
            }
            // FMADD a + xy, FMSUB a - xy, FNMADD -a - xy, FNMSUB -a + xy, rounded once: in lane 0 of the whole registers,
            // where the engine's relaxed multiply-add is fused (F_FMA).
            OP_FP_DP3 if self.m.fma => {
                let negate_a = bit(w, 21);
                let a = ((w >> 10) & 31) as usize;
                let neg = if double { F64X2_NEG } else { F32X4_NEG };
                self.vzero();
                let l = self.vlocal(n);
                self.get(l);
                if negate_a != bit(w, 15) {
                    self.simd(neg)
                }
                let l = self.vlocal(m);
                self.get(l);
                let l = self.vlocal(a);
                self.get(l);
                if negate_a {
                    self.simd(neg)
                }
                self.simd(if double { F64X2_RELAXED_MADD } else { F32X4_RELAXED_MADD });
                self.simd(if double { F64X2_EXTRACT_LANE } else { F32X4_EXTRACT_LANE });
                self.c.byte(0);
                self.fset(d, double, Some(w))
            }
            // SCVTF and UCVTF from a fixed-point number, FCVTZS and FCVTZU to one (fp.rs fp_fixed()): scaled by a power of
            // two, which is exact, so each conversion rounds once.
            OP_FP_FIXED => {
                let sf = w >> 31 != 0;
                let fbits = 64 - ((w >> 10) & 63);
                if !sf && fbits > 32 {
                    return false;
                }
                let unsigned = (w >> 16) & 1 != 0;
                match (w >> 16) & 31 {
                    2 | 3 => {
                        self.vzero();
                        self.reg(n, sf);
                        self.op(F32_CONVERT_I32_S + if double { 5 } else { 0 } + if sf { 2 } else { 0 } + unsigned as u8);
                        if !double {
                            self.op(F64_PROMOTE_F32)
                        }
                        self.fbits(((1023 - fbits) as u64) << 52, true);
                        self.op(F_MUL);
                        if !double {
                            self.op(F32_DEMOTE_F64)
                        }
                        self.fset(d, double, None)
                    }
                    0x18 | 0x19 => {
                        self.fget(n, double);
                        if !double {
                            self.op(F64_PROMOTE_F32)
                        }
                        self.fbits(((1023 + fbits) as u64) << 52, true);
                        self.op(F_MUL);
                        self.op(PREFIX_FC);
                        self.c.uleb((TRUNC_SAT + 2 + unsigned as u8 + if sf { 4 } else { 0 }) as u32);
                        self.set_reg(d, sf)
                    }
                    _ => return false,
                }
            }
            OP_FP_IMM => {
                let v = fp_immediate((w >> 13) & 0xff);
                self.vzero();
                self.i64c(if double { v.to_bits() as i64 } else { (v as f32).to_bits() as i64 });
                self.vset_low(d)
            }
            _ => return false,
        }
        true
    }

    /// fp.rs fp_int(): FMOV between general and FP/SIMD registers; SCVTF, UCVTF; FCVTNS, PS, MS, ZS and the
    /// unsigned ones (FCVTAS and AU are called).
    fn fp_int(&mut self, w: u32) -> bool {
        let sf = w >> 31 != 0;
        let ty = (w >> 22) & 3;
        let rmode = (w >> 19) & 3;
        let opcode = (w >> 16) & 7;
        let d = (w & 31) as usize;
        let n = ((w >> 5) & 31) as usize;
        if opcode >= 6 {
            let to_fp = opcode == 7;
            // Of the upper half of a vector (which keeps the lower), of a single, of a double.
            let half = match (rmode, ty, sf) {
                (1, 2, true) => 1,
                (0, 0, false) | (0, 1, true) => 0,
                _ => return false,
            };
            if to_fp {
                let l = self.vlocal(d);
                if half == 1 {
                    self.get(l)
                } else {
                    self.vzero()
                }
                self.reg(n, sf);
                if !sf {
                    self.op(I64_EXTEND_I32_U)
                }
                self.simd(REPLACE_LANE[3]);
                self.c.byte(half);
                self.vput(d)
            } else {
                self.vhalf(n, half);
                if !sf {
                    self.i64c(M32);
                    self.ar(AND, true)
                }
                self.set_reg(d, true)
            }
            return true;
        }
        if ty > 1 {
            return false;
        }
        let double = ty == 1;
        let unsigned = opcode & 1 != 0;
        match opcode {
            // SCVTF, UCVTF: rounded once, from the integer to the type.
            2 | 3 if rmode == 0 => {
                self.vzero();
                self.reg(n, sf);
                self.op(F32_CONVERT_I32_S + if double { 5 } else { 0 } + if sf { 2 } else { 0 } + unsigned as u8);
                self.fset(d, double, None)
            }
            // FCVTNS, PS, MS, ZS and their unsigned forms, by rmode. The conversions saturate, and give zero for a
            // NaN: as the instruction does.
            0 | 1 => {
                self.fget(n, double);
                if !double {
                    self.op(F64_PROMOTE_F32)
                }
                if rmode < 3 {
                    self.op([F_NEAREST, F_CEIL, F_FLOOR][rmode as usize])
                }
                self.op(PREFIX_FC);
                self.c.uleb((TRUNC_SAT + 2 + unsigned as u8 + if sf { 4 } else { 0 }) as u32);
                self.set_reg(d, sf)
            }
            _ => return false,
        }
        true
    }

    /// Emits the instruction `w` as a call of its row's handler in the interpreter, which works on the block:
    /// what it reads is there (but N, Z, C and V, which the flags are made into first), what it writes is taken
    /// from there afterwards. A handler that does not complete has changed nothing: out by the side then, and the
    /// interpreter finds why. False, with nothing emitted, if the instruction is not one that is called.
    fn call(&mut self, w: u32) -> bool {
        let slot = interp::called(decode(w));
        let Some((writes, flags)) = effects(w) else { return false };
        if slot == 0 {
            return false;
        }
        self.flush_v();
        if flags & FLAGS_READ != 0 {
            self.materialise();
            self.get(L_BLOCK);
            self.get(L_FA);
            self.op(I32_WRAP_I64);
            self.i32c(28);
            self.op(SHL);
            self.access_op(I32_STORE, 2, offset_of!(Cpu, nzcv) as u32);
        }
        self.side_if(self.pc, self.index, |e| {
            e.get(L_BLOCK);
            e.i32c(w as i32);
            e.i32c(e.pc as i32);
            e.i32c(slot as i32);
            e.op(CALL_INDIRECT);
            e.c.uleb(0);
            e.c.uleb(0);
        });
        let mut r = 0;
        while r < 32 {
            if writes & (1 << r) != 0 {
                self.sets(1 << r);
                let l = self.xlocal(r);
                self.get(L_BLOCK);
                self.access_op(I64_LOAD, 3, 8 * r as u32);
                self.set(l);
            }
            r += 1;
        }
        let vwrites = veffects(w);
        let mut r = 0;
        while r < 32 {
            if vwrites & (1 << r) != 0 {
                let l = self.vlocal(r);
                self.get(L_BLOCK);
                self.simd_access(V128_LOAD, 4, vat(r));
                self.set(l);
            }
            r += 1;
        }
        if flags & FLAGS_WRITE != 0 {
            self.get(L_BLOCK);
            self.access_op(I32_LOAD, 2, offset_of!(Cpu, nzcv) as u32);
            self.i32c(28);
            self.op(SHR_U);
            self.op(I64_EXTEND_I32_U);
            self.set(L_FA);
            self.set_kind(K_NZCV);
        }
        true
    }

    /// The call that ends block `x`, to the procedure at `target` or (None) at the address in EPC, as a call of the
    /// procedure's region: when that returns with pc after the call, the function goes on there: in the region's
    /// own block, inside a procedure it followed; otherwise in the region of what comes after the call, which is
    /// one of its own (so that what a function is made of is not in the next one again). The registers
    /// and flags are in the block for the region called, and are taken from there afterwards. With no region for
    /// the procedure, or anything else than a return to after the call, this function returns as well: all the
    /// guest's state is in the block then, and whoever called it looks at pc in turn, down to the dispatch loop.
    fn called(&mut self, x: usize, target: Option<u32>) {
        let next = self.r.b[x].target[1];
        self.bcall[x] = true;
        // Regions wait for one another only so deep: beyond that the procedure's region takes this one's place.
        self.get(L_DEPTH);
        self.i32c(DEPTH_MAX);
        self.op(GE_U);
        self.op(IF);
        self.op(VOID);
        self.push(Label::If);
        match target {
            Some(t) => self.exit_to(t, false),
            None => self.br_exit(),
        }
        self.op(END);
        self.pop();
        // Where the run goes on if the region called does nothing (the budget is used up): not after the call.
        self.get(L_BLOCK);
        match target {
            Some(t) => self.i64c(t as i64),
            None => self.get(L_EPC),
        }
        self.access_op(I64_STORE, 3, offset_of!(Cpu, pc) as u32);
        // What comes after the call is worth a region with this one if the procedure is one the thread has come
        // to: the call is then likely to be made, and to come back.
        let known = match target {
            Some(t) => unsafe { jit::heat_of(self.m.block, t) != 0 || jit::lookup(self.m.block, t) != 0 },
            None => false,
        };
        match target.and_then(|t| self.region_at(t, false)) {
            Some(k) => {
                self.get(L_BLOCK);
                self.get(L_LEFT);
                self.get(L_DEPTH);
                self.i32c(1);
                self.op(ADD);
                self.op(CALL);
                self.c.uleb(1 + k as u32);
            }
            None => {
                // What the table of regions has at the procedure's home slot, if it is the procedure's and a function.
                self.get(L_BLOCK);
                match target {
                    Some(t) => self.access_op(I64_LOAD, 3, BLOCK_REGIONS + (((t >> 2) & (jit::REGION_ENTRIES - 1)) << 3)),
                    None => {
                        self.home();
                        self.access_op(I64_LOAD, 3, BLOCK_REGIONS)
                    }
                }
                self.tee(L_TA);
                self.i64c(M32);
                self.ar(AND, true);
                match target {
                    Some(t) => self.i64c(t as i64),
                    None => self.get(L_EPC),
                }
                self.op(cmp(EQ, true));
                self.get(L_TA);
                self.i64c(M32);
                self.op(cmp(GT_U, true));
                self.op(AND);
                self.op(EQZ);
                self.op(IF);
                self.op(VOID);
                self.get(L_LEFT);
                self.op(RETURN);
                self.op(END);
                self.get(L_BLOCK);
                self.get(L_LEFT);
                self.get(L_DEPTH);
                self.i32c(1);
                self.op(ADD);
                self.get(L_TA);
                self.i64c(32);
                self.ar(SHR_U, true);
                self.op(I32_WRAP_I64);
                self.op(CALL_INDIRECT);
                self.c.uleb(0);
                self.c.uleb(0);
            }
        }
        // Not back after the call, or with nothing left to go on with (left by the side included: the top bit).
        self.tee(L_LEFT);
        self.i32c(1);
        self.op(SUB);
        self.i32c(jit::LEFT_MAX - 1);
        self.op(GT_U);
        self.get(L_BLOCK);
        self.access_op(I64_LOAD, 3, offset_of!(Cpu, pc) as u32);
        self.i64c(next as i64);
        self.op(cmp(NE, true));
        self.op(OR);
        self.op(IF);
        self.op(VOID);
        self.get(L_LEFT);
        self.op(RETURN);
        self.op(END);
        if self.r.b[x].succ[1] == NONE {
            // What comes after the call is a region of its own, which takes this one's place.
            return self.exit_to(next, known);
        }
        self.splice(self.r.b[x].succ[1] as usize);
        self.kind = K_DYN;
        self.r.b[x].out_kind = K_DYN;
        self.edge(x, 1)
    }

    /// A call through the PLT entry at `entry`, to the procedure `to` its GOT slot `slot` held when the region was
    /// made (region.rs plt()): while it still does, X16 and X17 are what the entry's `n` instructions set them to;
    /// once it holds another, the run leaves the region at the entry.
    fn through_plt(&mut self, slot: u32, to: u32, entry: u32, n: u32) {
        self.side_if(entry, 0, |e| {
            e.i32c(slot as i32);
            e.access_op(I64_LOAD, 3, 0);
            e.i64c(to as i64);
            e.op(cmp(NE, true));
        });
        self.i64c(slot as i64);
        self.set_reg(16, true);
        self.i64c(to as i64);
        self.set_reg(17, true);
        self.spend(n);
    }

    /// With the block's address on the stack: plus where the home slot of the address in EPC is in the table of regions.
    fn home(&mut self) {
        self.get(L_EPC);
        self.op(I32_WRAP_I64);
        self.i32c(1);
        self.op(SHL);
        self.i32c(((jit::REGION_ENTRIES - 1) << 3) as i32);
        self.op(AND);
        self.op(ADD);
    }

    /// The code that goes here is put in when the function is whole (function()).
    fn splice(&mut self, block: usize) {
        if self.nsplices < MAX_SPLICES {
            self.splices[self.nsplices] = (self.c.len as u32, block as u8);
            self.nsplices += 1;
        } else {
            self.fail = true;
        }
    }

    // --- the region's control flow --------------------------------------------------------------------------

    /// What is known of the flags where block `x` starts: what every edge into it that has been emitted agrees
    /// on. A loop's header is entered from code not emitted yet.
    fn kind_into(&self, x: usize) -> u8 {
        // Nor is it known how the region before left them.
        if self.r.b[x].header || x == 0 {
            return K_DYN;
        }
        let mut kind = K_NOT_EMITTED;
        let mut k = 0;
        while k < self.r.reach {
            let p = &self.r.b[self.r.order[k] as usize];
            if (p.succ[0] == x as u8 || p.succ[1] == x as u8) && p.out_kind != K_NOT_EMITTED {
                if kind == K_NOT_EMITTED {
                    kind = p.out_kind;
                } else if kind != p.out_kind {
                    return K_DYN;
                }
            }
            k += 1;
        }
        if kind == K_NOT_EMITTED {
            K_DYN
        } else {
            kind
        }
    }

    /// Block `x` and everything it dominates (Ramsey's doTree): inside a loop if branches come back to it, and
    /// inside one block for each node it dominates where paths merge, which follow in reverse postorder so that
    /// the branches to them go forward.
    fn tree(&mut self, x: usize) {
        let header = self.r.b[x].header;
        if header {
            self.op(LOOP);
            self.op(VOID);
            self.push(Label::Loop(x as u8));
        }
        let mut k = self.r.reach;
        while k > 0 {
            k -= 1;
            let y = self.r.order[k] as usize;
            if y != x && self.r.b[y].idom == x as u8 && self.r.b[y].merge {
                self.op(BLOCK);
                self.op(VOID);
                self.push(Label::Follow(y as u8));
            }
        }
        self.node(x);
        let mut k = 0;
        while k < self.r.reach {
            let y = self.r.order[k] as usize;
            if y != x && self.r.b[y].idom == x as u8 && self.r.b[y].merge {
                self.op(END);
                self.pop();
                self.tree(y);
            }
            k += 1;
        }
        if header {
            self.op(END);
            self.pop();
        }
    }

    /// The branch depth of the edge from `x` to `t` if it is a plain branch: back to a loop's header, or forward to
    /// a node where paths merge. Otherwise `t` is emitted where the edge is.
    fn plain_edge(&mut self, x: usize, t: usize) -> Option<u32> {
        if self.r.b[t].rpo <= self.r.b[x].rpo {
            Some(self.depth_of(Label::Loop(t as u8)))
        } else if self.r.b[t].merge {
            Some(self.depth_of(Label::Follow(t as u8)))
        } else {
            None
        }
    }

    /// Goes on from `x` by its edge `e`.
    fn edge(&mut self, x: usize, e: usize) {
        self.cur = x;
        let t = self.r.b[x].succ[e];
        if t == NONE {
            return self.exit_to(self.r.b[x].target[e], false);
        }
        match self.plain_edge(x, t as usize) {
            Some(d) => {
                self.op(BR);
                self.c.uleb(d)
            }
            None => self.tree(t as usize),
        }
    }

    /// The instructions of block `x` and how it ends.
    fn node(&mut self, x: usize) {
        let b = self.r.b[x];
        self.cur = x;
        self.kind = self.kind_into(x);
        if b.header {
            // Where the budget is looked at inside the function: once around every loop.
            self.get(L_LEFT);
            self.i32c(0);
            self.op(LE_S);
            self.op(IF);
            self.op(VOID);
            self.push(Label::If);
            self.i64c(b.start as i64);
            self.set(L_EPC);
            self.br_exit();
            self.op(END);
            self.pop();
        }
        let plain = if matches!(b.term, Term::Fall | Term::Stop) { b.count } else { b.count - 1 };
        let mut i = 0;
        while i < plain {
            self.pc = b.start + 4 * i;
            self.index = i;
            let at = (self.c.len, self.kind, self.buse[x], self.bdef[x], self.vt, self.vdirty, self.sc);
            // From the copy the region was found in (region.rs), not from the memory again.
            let w = unsafe { *((b.words + 4 * i) as usize as *const u32) };
            if i + 2 < plain {
                let w1 = unsafe { *((b.words + 4 * (i + 1)) as usize as *const u32) };
                let w2 = unsafe { *((b.words + 4 * (i + 2)) as usize as *const u32) };
                if self.sha256_fused(w, w1, w2) {
                    i += 3;
                    continue;
                }
            }
            let done = self.insn(w) || {
                // No code of its own for this encoding: the interpreter's handler, if it is one that is called.
                // With nothing left of the attempt: not what it emitted, nor what it noted of the block.
                (self.c.len, self.kind, self.buse[x], self.bdef[x], self.vt, self.vdirty, self.sc) = at;
                self.call(w)
            };
            if !done {
                // Neither: the block ends here, and nothing leaves it but this.
                (self.c.len, self.kind, self.buse[x], self.bdef[x], self.vt, self.vdirty, self.sc) = at;
                self.flush_v();
                if x == 0 && i == 0 {
                    self.empty = true;
                }
                return self.side_exit(self.pc, i);
            }
            i += 1;
        }
        self.flush_v();
        self.pc = b.start + 4 * plain;
        self.index = plain;
        // How the flags are kept where the block's edges leave it (kind_into() of its successors reads this). A
        // terminator that reads the flags sets it again once it has.
        self.r.b[x].out_kind = self.kind;
        let w = b.insn;
        let next = (self.pc as u64 + 4) as i64;
        match b.term {
            Term::Fall => {
                self.spend(b.count);
                self.edge(x, 1)
            }
            Term::Stop => {
                self.spend(b.count);
                if x == 0 && b.count == 0 {
                    self.empty = true;
                }
                self.side_exit(b.target[1], 0)
            }
            Term::Jump => {
                self.spend(b.count);
                self.edge(x, 0)
            }
            Term::Call => {
                self.i64c(next);
                self.set_reg(30, true);
                self.spend(b.count);
                if b.plt != 0 {
                    self.through_plt(b.plt, b.target[0], crate::region::classify(w, self.pc).1, b.plt_insns as u32);
                }
                if b.succ[0] != NONE {
                    // Followed: the procedure's blocks for this call are the region's.
                    self.edge(x, 0)
                } else {
                    self.called(x, Some(b.target[0]))
                }
            }
            Term::Return => {
                self.spend(b.count);
                if b.succ[0] != NONE {
                    // Back after the call the region followed, if that is where X30 says.
                    self.reg(30, true);
                    self.i64c(b.target[0] as i64);
                    self.op(cmp(EQ, true));
                    match self.plain_edge(x, b.succ[0] as usize) {
                        Some(d) => {
                            self.op(BR_IF);
                            self.c.uleb(d)
                        }
                        None => {
                            self.op(IF);
                            self.op(VOID);
                            self.push(Label::If);
                            self.edge(x, 0);
                            self.op(END);
                            self.pop();
                        }
                    }
                    self.cur = x;
                }
                // Anywhere else, like any RET.
                self.reg(30, true);
                self.set(L_EPC);
                self.i32c(EL_RET);
                self.set(L_EL);
                self.br_exit()
            }
            Term::Indirect => {
                // The target is read before BLR sets the link register (blr x30).
                self.reg(((w >> 5) & 31) as usize, true);
                self.set(L_EPC);
                self.spend(b.count);
                match decode(w) {
                    OP_BLR => {
                        self.i64c(next);
                        self.set_reg(30, true);
                        return self.called(x, None);
                    }
                    // In a procedure the region followed a call into: the procedure jumped to comes back after that call.
                    OP_BR if b.ctx != 0 => return self.called(x, None),
                    OP_RET => {
                        self.i32c(EL_RET);
                        self.set(L_EL);
                    }
                    _ => {}
                }
                self.br_exit()
            }
            Term::Cond => {
                self.spend(b.count);
                let t = (w & 31) as usize;
                match decode(w) {
                    OP_BCOND => self.cond(w & 15),
                    OP_CBZ => {
                        let sf = w >> 31 != 0;
                        self.reg(t, sf);
                        if !bit(w, 24) {
                            self.op(cmp(EQZ, sf))
                        } else if sf {
                            self.i64c(0);
                            self.op(cmp(NE, true))
                        }
                    }
                    _ => {
                        self.reg(t, true);
                        self.i64c(1i64 << (((w >> 31) << 5) | ((w >> 19) & 31)));
                        self.ar(AND, true);
                        if bit(w, 24) {
                            self.i64c(0);
                            self.op(cmp(NE, true))
                        } else {
                            self.op(cmp(EQZ, true))
                        }
                    }
                }
                // Working the condition out may have changed how the flags are kept (materialise()): what the
                // successors start from is how they are kept now.
                self.r.b[x].out_kind = self.kind;
                let taken = b.succ[0];
                let plain = if taken == NONE { None } else { self.plain_edge(x, taken as usize) };
                match plain {
                    Some(d) => {
                        self.op(BR_IF);
                        self.c.uleb(d)
                    }
                    None => {
                        // Every way on from the taken side ends in a branch: what follows the `if` is the other side.
                        self.op(IF);
                        self.op(VOID);
                        self.push(Label::If);
                        self.edge(x, 0);
                        self.op(END);
                        self.pop();
                    }
                }
                self.edge(x, 1)
            }
        }
    }

    // --- the function ---------------------------------------------------------------------------------------

    /// What comes first: the locals, and the look at the budget.
    fn prologue(&mut self) {
        // The fixed ones, then those given out, in runs of one type.
        let n = (self.nlocals - FIRST_X) as usize;
        let mut runs = 0;
        let mut i = 0;
        while i < n {
            runs += (i == 0 || self.types[i] != self.types[i - 1]) as u32;
            i += 1;
        }
        self.c.uleb(FIXED.len() as u32 + runs);
        i = 0;
        while i < FIXED.len() {
            self.c.uleb(1);
            self.op(FIXED[i]);
            i += 1;
        }
        i = 0;
        while i < n {
            let mut k = i + 1;
            while k < n && self.types[k] == self.types[i] {
                k += 1;
            }
            self.c.uleb((k - i) as u32);
            self.op(self.types[i]);
            i = k;
        }
        self.get(L_LEFT);
        self.i32c(0);
        self.op(LE_S);
        self.op(IF);
        self.op(VOID);
        self.get(L_LEFT);
        self.op(RETURN);
        self.op(END);
    }

    /// What `set` stands for (a bit a register; FLAGS_BIT the flags) from the block into the locals.
    fn sync_in(&mut self, set: u64) {
        let mut r = 0;
        while r < 32 {
            if set & (1 << r) != 0 {
                self.get(L_BLOCK);
                self.access_op(I64_LOAD, 3, 8 * r);
                self.set(self.xl[r as usize] as u32);
            }
            r += 1;
        }
        if set & FLAGS_BIT != 0 {
            self.get(L_BLOCK);
            self.access_op(I32_LOAD, 2, offset_of!(Cpu, fk) as u32);
            self.set(L_FK);
            self.get(L_BLOCK);
            self.access_op(I64_LOAD, 3, offset_of!(Cpu, fa) as u32);
            self.set(L_FA);
            self.get(L_BLOCK);
            self.access_op(I64_LOAD, 3, offset_of!(Cpu, fb) as u32);
            self.set(L_FB);
        }
        let mut r = 0;
        while r < 32 {
            if self.vt & (1 << r) != 0 {
                self.get(L_BLOCK);
                self.simd_access(V128_LOAD, 4, vat(r));
                self.set(self.vl[r as usize] as u32);
            }
            r += 1;
        }
    }

    /// Which registers and flags come from the block where, from what each block reads and sets.
    ///
    /// A register, and the flags, are in a local from where they are first needed, and go to the block wherever
    /// they are set (set_reg_sp(), vput(), set_kind()): the block has them at every way out, and nothing is
    /// stored there. An entry or a call's return loads what is needed from there on (`needed`): read before it
    /// is set, on some path. That a local is right wherever it is read follows: it is needed there, so needed on
    /// every path back to where it was set or loaded.
    fn flow(&mut self) {
        let reach = self.r.reach;
        loop {
            let mut again = false;
            let mut k = reach;
            while k > 0 {
                k -= 1;
                let x = self.r.order[k] as usize;
                // Past a call of another region nothing is needed here: what is, the call's return loads.
                let mut after = 0;
                let mut e = 0;
                while e < 2 && !self.bcall[x] {
                    let s = self.r.b[x].succ[e];
                    if s != NONE {
                        after |= self.needed[s as usize];
                    }
                    e += 1;
                }
                let needed = self.buse[x] | (after & !self.bdef[x]);
                if needed != self.needed[x] {
                    self.needed[x] = needed;
                    again = true;
                }
            }
            if !again {
                break;
            }
        }
    }

    /// The highest address an access may have, for the region that has any: from the size of the memory as the
    /// dispatch loop last saw it (it may have grown since: an access past it goes by the side, and the interpreter
    /// looks again). From memory.size, the host worked the number out again in every loop.
    fn limit(&mut self) {
        if self.mem {
            self.get(L_BLOCK);
            self.access_op(I64_LOAD, 3, offset_of!(Cpu, limit) as u32);
            self.i64c((LOW + SLACK) as i64);
            self.ar(SUB, true);
            self.set(L_LIM);
        }
    }

    /// Where the ways out by the side come to (side_exit()), with their number on the stack: pc from it, the
    /// budget less what was done of the block, and back to the dispatch loop with the budget's top bit flipped.
    fn sided(&mut self) {
        if !self.sides {
            self.op(UNREACHABLE);
            return;
        }
        self.set(L_EN);
        self.get(L_BLOCK);
        self.get(L_EN);
        self.i32c(6);
        self.op(SHR_S);
        self.i32c(-4);
        self.op(AND);
        self.i32c(self.entry as i32);
        self.op(ADD);
        self.op(I64_EXTEND_I32_U);
        self.access_op(I64_STORE, 3, offset_of!(Cpu, pc) as u32);
        self.get(L_LEFT);
        self.get(L_EN);
        self.i32c(255);
        self.op(AND);
        self.op(SUB);
        self.i32c(i32::MIN);
        self.op(XOR);
        self.op(RETURN);
    }

    /// What every exit comes to: pc, the budget, and then on by EL. The registers and flags are in the block
    /// already, wherever the function is left.
    fn epilogue(&mut self) {
        self.get(L_BLOCK);
        self.get(L_EPC);
        self.access_op(I64_STORE, 3, offset_of!(Cpu, pc) as u32);
        self.get(L_LEFT);
        self.get(L_EN);
        self.op(SUB);
        self.set(L_LEFT);
        // A block for each way on; the innermost is a RET's, which comes to the table's when no region is waiting.
        let cases = EL_LINK as u32 + self.nlinks as u32;
        let mut i = 0;
        while i < cases {
            self.op(BLOCK);
            self.op(VOID);
            i += 1;
        }
        self.get(L_EL);
        self.op(BR_TABLE);
        self.c.uleb(cases - 1);
        self.c.uleb(1);
        self.c.uleb(2);
        self.c.uleb(0);
        let mut i = EL_LINK as u32;
        while i < cases {
            self.c.uleb(i);
            i += 1;
        }
        self.op(END);
        // EL_RET: back to the region that called this one, which looks at pc (called()).
        self.get(L_DEPTH);
        self.op(IF);
        self.op(VOID);
        self.get(L_LEFT);
        self.op(RETURN);
        self.op(END);
        self.op(END);
        // EL_TABLE
        if self.m.tail_calls {
            // The region whose home slot in the table the address has, if it is the one for this address.
            self.get(L_BLOCK);
            self.home();
            self.access_op(I64_LOAD, 3, BLOCK_REGIONS);
            self.tee(L_TA);
            self.i64c(M32);
            self.ar(AND, true);
            self.get(L_EPC);
            self.op(cmp(EQ, true));
            // And it has a function: an empty entry is all zeros, which address 0 (a null pointer called) equals.
            self.get(L_TA);
            self.i64c(M32);
            self.op(cmp(GT_U, true));
            self.op(AND);
            self.op(IF);
            self.op(VOID);
            self.get(L_BLOCK);
            self.get(L_LEFT);
            self.get(L_DEPTH);
            self.get(L_TA);
            self.i64c(32);
            self.ar(SHR_U, true);
            self.op(I32_WRAP_I64);
            self.op(RETURN_CALL_INDIRECT);
            self.c.uleb(0);
            self.c.uleb(0);
            self.op(END);
        }
        self.get(L_LEFT);
        self.op(RETURN);
        self.op(END);
        // EL_SIDE
        self.get(L_LEFT);
        self.i32c(i32::MIN);
        self.op(XOR);
        self.op(RETURN);
        let mut i = 0;
        while i < self.nlinks {
            self.op(END);
            self.get(L_BLOCK);
            self.get(L_LEFT);
            self.get(L_DEPTH);
            self.op(RETURN_CALL);
            self.c.uleb(1 + self.links[i] as u32);
            i += 1;
        }
    }
}

/// The function of region `k` of the module, appended to `out`: the region's code, or, with nothing to translate
/// at its entry, a function that leaves by the side at once. Returns the addresses the code lies between (0, 0
/// for the latter).
unsafe fn function(m: &mut Module, cpu: &mut Cpu, r: &mut Region, k: usize, at: u32, out: &mut Buf) -> (u32, u32) {
    let entry = m.entries[k];
    let limit = m.limit;
    let mut e = Em {
        c: Buf::new(at, FUNCTION_BYTES),
        r,
        m,
        cpu,
        xl: [0; 32],
        nlocals: FIRST_X,
        vl: [0; 33],
        types: [0; MAX_LOCALS],
        vt: 0,
        mem: false,
        cur: 0,
        buse: [0; MAX_BLOCKS],
        bdef: [0; MAX_BLOCKS],
        bcall: [false; MAX_BLOCKS],
        needed: [0; MAX_BLOCKS],
        kind: K_NZCV,
        pc: entry,
        index: 0,
        entry,
        sides: false,
        via: L_TA,
        disp: LOW,
        empty: false,
        labels: [Label::Exit; MAX_LABELS],
        depth: 0,
        links: [0; MAX_LINKS],
        nlinks: 0,
        splices: [(0, 0); MAX_SPLICES],
        nsplices: 0,
        fail: false,
        word: 0,
        vtemp: [0; VTEMPS],
        vnext: 0,
        vtop: 0,
        consts: [(0, 0); VCONSTS],
        nconsts: 0,
        ctemp: [0; CTEMPS],
        vdirty: 0,
        sc: Scache::EMPTY,
    };
    let mut found = e.r.discover(e.cpu, entry, limit);
    if found {
        e.r.analyse();
        let mut i = 0;
        while i < e.r.n {
            e.r.b[i].out_kind = K_NOT_EMITTED;
            i += 1;
        }
        // The body first: what it uses decides what comes before and after it.
        e.op(BLOCK);
        e.op(VOID);
        e.push(Label::Exit);
        e.op(BLOCK);
        e.op(I32);
        e.push(Label::Side);
        e.tree(0);
        e.op(UNREACHABLE);
        e.op(END);
        e.pop();
        e.sided();
        e.op(END);
        found = !e.empty && !e.fail;
    }
    if !found {
        // The budget as it came, with its top bit flipped: left by the side, with nothing done.
        let mut code = [0u8; 16];
        let mut c = Buf::new(code.as_mut_ptr() as u32, 16);
        c.uleb(0);
        c.byte(LOCAL_GET);
        c.byte(1);
        c.byte(I32_CONST);
        c.sleb(i32::MIN as i64);
        c.byte(XOR);
        c.byte(END);
        out.uleb(c.len as u32);
        out.copy(c.ptr(), c.len);
        return (0, 0);
    }
    // What goes around the body and into it, now that it is known what each block reads and sets: the parts
    // follow the body in the buffer, and are put together in the function's order.
    e.flow();
    let body = e.c.len;
    e.prologue();
    e.sync_in(e.needed[0]);
    e.limit();
    let leaving = e.c.len;
    e.epilogue();
    e.op(END);
    let end = e.c.len;
    let mut spans = [(0usize, 0usize); MAX_SPLICES];
    let mut i = 0;
    while i < e.nsplices {
        let from = e.c.len;
        e.sync_in(e.needed[e.splices[i].1 as usize]);
        spans[i] = (from, e.c.len);
        i += 1;
    }
    if e.c.full || e.fail {
        out.full = true;
        return (0, 0);
    }
    let part = |out: &mut Buf, from: usize, to: usize| out.copy(e.c.ptr().add(from), to - from);
    out.uleb(e.c.len as u32);
    part(out, body, leaving);
    let mut at = 0;
    let mut i = 0;
    while i < e.nsplices {
        let place = e.splices[i].0 as usize;
        part(out, at, place);
        at = place;
        part(out, spans[i].0, spans[i].1);
        i += 1;
    }
    part(out, at, body);
    part(out, leaving, end);
    e.r.bounds()
}

/// What lanes.rs computes with, as emitted: a V register (its number: its local), a result (TEMP and a local of
/// the instruction's), or a constant (CONST and its place in Em::consts), pushed where it is used.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Ev(u32);
const TEMP: u32 = 0x100;
const CONST: u32 = 0x200;
/// Locals for the results within one instruction (lanes.rs), and its constants.
const VTEMPS: usize = 24;
const VCONSTS: usize = 8;

/// lanes.rs's operations, emitted: into the region's function, for the instruction at pc.
impl Lanes for Em<'_> {
    type V = Ev;
    #[inline(never)]
    fn reg(&mut self, r: usize) -> Ev {
        self.vlocal(r);
        Ev(r as u32)
    }
    #[inline(never)]
    fn splat(&mut self, size: u32, v: u64) -> Ev {
        if self.nconsts == VCONSTS {
            self.fail = true;
            self.nconsts = 0;
        }
        let k = self.nconsts;
        self.consts[k] = (size as u8, if size == 3 { v } else { v & ((1 << (8 << size)) - 1) });
        self.nconsts += 1;
        Ev(CONST | k as u32)
    }
    #[inline(never)]
    fn dup(&mut self, r: usize, size: u32, index: u32) -> Ev {
        let a = Lanes::reg(self, r);
        self.shuffle(a, a, Bytes::new(4, 0, (1 << size) - 1, index << size, false, 16).table())
    }
    #[inline(never)]
    fn un(&mut self, op: Op, size: u32, a: Ev) -> Ev {
        if size == 3 && matches!(op, Op::TruncS | Op::TruncU | Op::ConvertS | Op::ConvertU) {
            return self.lanes64(op, a);
        }
        self.operands(&[a]);
        self.simd(opcode(op, size));
        self.result()
    }
    #[inline(never)]
    fn bin(&mut self, op: Op, size: u32, a: Ev, b: Ev) -> Ev {
        self.operands(&[a, b]);
        self.simd(opcode(op, size));
        self.result()
    }
    #[inline(never)]
    fn tri(&mut self, op: Op, size: u32, a: Ev, b: Ev, c: Ev) -> Ev {
        self.operands(&[a, b, c]);
        self.simd(opcode(op, size));
        self.result()
    }
    #[inline(never)]
    fn shift(&mut self, op: Op, size: u32, a: Ev, by: u32) -> Ev {
        self.operands(&[a]);
        self.i32c(by as i32);
        self.simd(opcode(op, size));
        self.result()
    }
    #[inline(never)]
    fn shuffle(&mut self, a: Ev, b: Ev, t: [u8; 16]) -> Ev {
        self.operands(&[a, b]);
        self.simd(I8X16_SHUFFLE);
        let mut i = 0;
        while i < 16 {
            self.c.byte(t[i]);
            i += 1;
        }
        self.result()
    }
    #[inline(never)]
    fn qc(&mut self, x: Ev, y: Ev, lanes: Put) {
        self.operands(&[x, y]);
        self.simd(V128_XOR);
        self.keep(lanes);
        self.simd(V128_ANY_TRUE);
        self.op(IF);
        self.op(VOID);
        self.push(Label::If);
        self.get(L_BLOCK);
        self.get(L_BLOCK);
        self.access_op(I32_LOAD, 2, offset_of!(Cpu, fpsr) as u32);
        self.i32c(1 << 27);
        self.op(OR);
        self.access_op(I32_STORE, 2, offset_of!(Cpu, fpsr) as u32);
        self.op(END);
        self.pop()
    }
    #[inline(never)]
    fn fused(&self) -> bool {
        self.m.fma
    }
    /// With `nan`: where what goes in has a NaN, the handler does the instruction again (as fset()).
    #[inline(never)]
    fn load(&mut self, at: u32, size: u32) -> Ev {
        self.settle();
        self.addr();
        self.simd_access(if size == 4 { V128_LOAD } else { V128_LOAD64_ZERO }, 0, self.disp + at);
        self.result()
    }
    #[inline(never)]
    fn load_splat(&mut self, at: u32, size: u32) -> Ev {
        self.settle();
        self.addr();
        self.simd_access(V128_LOAD8_SPLAT + size, 0, self.disp + at);
        self.result()
    }
    #[inline(never)]
    fn load_lane(&mut self, v: Ev, at: u32, size: u32, lane: u32) -> Ev {
        self.settle();
        self.addr();
        self.operands(&[v]);
        self.simd_access(V128_LOAD8_LANE + size, 0, self.disp + at);
        self.c.byte(lane as u8);
        self.result()
    }
    #[inline(never)]
    fn store(&mut self, v: Ev, at: u32, size: u32, lane: u32) {
        self.settle();
        self.addr();
        self.operands(&[v]);
        if size == 4 {
            self.simd_access(V128_STORE, 0, self.disp + at)
        } else {
            self.simd_access(V128_STORE8_LANE + size, 0, self.disp + at);
            self.c.byte(lane as u8)
        }
    }
    #[inline(never)]
    fn put(&mut self, d: usize, v: Ev, how: Put, nan: Option<bool>) -> bool {
        let Some(double) = nan else {
            self.place(d, v, how);
            return true;
        };
        self.settle();
        self.flush_v();
        self.operands(&[v, v]);
        self.simd(if double { F64X2_NE } else { F32X4_NE });
        self.keep(how);
        self.simd(V128_ANY_TRUE);
        self.op(IF);
        self.op(VOID);
        self.push(Label::If);
        self.get(L_BLOCK);
        self.i32c(self.word as i32);
        self.i32c(self.pc as i32);
        self.i32c(interp::called(decode(self.word)) as i32);
        self.op(CALL_INDIRECT);
        self.c.uleb(0);
        self.c.uleb(0);
        self.op(DROP);
        let l = self.vlocal(d);
        self.get(L_BLOCK);
        self.simd_access(V128_LOAD, 4, vat(d));
        self.set(l);
        self.op(ELSE);
        self.place(d, v, how);
        self.op(END);
        self.pop();
        true
    }
}

/// The module's function 0: N, Z, C and V (bits 3..0) from the flags as they are kept (K_*, FA, FB).
fn helper(out: &mut Buf) {
    let mut code = [0u8; 512];
    let mut c = Buf::new(code.as_mut_ptr() as u32, 512);
    // Locals after the parameters (k, a, b): the result of 64 bits (3); of 32 bits, the operands (4, 5) and the result (6).
    c.uleb(2);
    c.uleb(1);
    c.byte(I64);
    c.uleb(3);
    c.byte(I32);
    let mut i = 0;
    while i < 7 {
        c.byte(BLOCK);
        c.byte(VOID);
        i += 1;
    }
    c.byte(LOCAL_GET);
    c.byte(0);
    c.byte(BR_TABLE);
    c.uleb(8);
    for label in [0u8, 0, 1, 2, 3, 4, 5, 6, 0] {
        c.byte(label);
    }
    let get = |c: &mut Buf, l: u8| {
        c.byte(LOCAL_GET);
        c.byte(l)
    };
    let set = |c: &mut Buf, l: u8| {
        c.byte(LOCAL_SET);
        c.byte(l)
    };
    // Pushes `bit` shifted to its place, and ORs it into what is there unless it is the first.
    let place = |c: &mut Buf, shift: u8, first: bool| {
        if shift != 0 {
            c.byte(I32_CONST);
            c.byte(shift);
            c.byte(SHL);
        }
        if !first {
            c.byte(OR);
        }
    };
    // As N, Z, C, V already.
    c.byte(END);
    get(&mut c, 1);
    c.byte(I32_WRAP_I64);
    c.byte(RETURN);
    // Subtraction and addition, in 64 and in 32 bits.
    for kind in [K_SUB64, K_SUB32, K_ADD64, K_ADD32] {
        let sf = kind == K_SUB64 || kind == K_ADD64;
        let sub = kind == K_SUB64 || kind == K_SUB32;
        let (a, b, r) = if sf { (1, 2, 3) } else { (4, 5, 6) };
        c.byte(END);
        if !sf {
            get(&mut c, 1);
            c.byte(I32_WRAP_I64);
            set(&mut c, 4);
            get(&mut c, 2);
            c.byte(I32_WRAP_I64);
            set(&mut c, 5);
        }
        get(&mut c, a);
        get(&mut c, b);
        c.byte(ar(if sub { SUB } else { ADD }, sf));
        set(&mut c, r);
        // N
        get(&mut c, r);
        c.byte(if sf { I64_CONST } else { I32_CONST });
        c.byte(0);
        c.byte(cmp(LT_S, sf));
        place(&mut c, 3, true);
        // Z
        get(&mut c, r);
        c.byte(cmp(EQZ, sf));
        place(&mut c, 2, false);
        // C: no borrow; the sum wrapped.
        if sub {
            get(&mut c, a);
            get(&mut c, b);
            c.byte(cmp(GE_U, sf));
        } else {
            get(&mut c, r);
            get(&mut c, a);
            c.byte(cmp(LT_U, sf));
        }
        place(&mut c, 1, false);
        // V: the operands' signs differ (subtraction) or agree (addition), and the result's is not a's.
        get(&mut c, a);
        get(&mut c, if sub { b } else { r });
        c.byte(ar(XOR, sf));
        get(&mut c, if sub { a } else { b });
        get(&mut c, r);
        c.byte(ar(XOR, sf));
        c.byte(ar(AND, sf));
        c.byte(if sf { I64_CONST } else { I32_CONST });
        c.byte(0);
        c.byte(cmp(LT_S, sf));
        place(&mut c, 0, false);
        c.byte(RETURN);
    }
    // The logical operations: N and Z of the result, in 64 and in 32 bits.
    for sf in [true, false] {
        c.byte(END);
        get(&mut c, 1);
        if !sf {
            c.byte(I32_WRAP_I64);
            set(&mut c, 4);
            get(&mut c, 4);
        }
        c.byte(if sf { I64_CONST } else { I32_CONST });
        c.byte(0);
        c.byte(cmp(LT_S, sf));
        place(&mut c, 3, true);
        get(&mut c, if sf { 1 } else { 4 });
        c.byte(cmp(EQZ, sf));
        place(&mut c, 2, false);
        if sf {
            c.byte(RETURN);
        }
    }
    c.byte(END);
    out.uleb(c.len as u32);
    out.copy(c.ptr(), c.len);
}

/// A section: its id, its length, its bytes.
fn section(h: &mut Buf, id: u8, payload: &[u8]) {
    h.byte(id);
    h.uleb(payload.len() as u32);
    for b in payload {
        h.byte(*b);
    }
}

/// The sections that come before the code, for a module of `n` regions whose bodies take `bodies` bytes.
fn header(h: &mut Buf, n: usize, bodies: u32) {
    for b in *b"\0asm\x01\0\0\0" {
        h.byte(b);
    }
    // Types: 0 a region's function (block, left, depth) -> left, and a row's handler in the interpreter (block,
    // instruction, its address) -> whether it was not completed; 1 the flags' helper (kind, a, b) -> NZCV.
    section(h, 1, &[2, 0x60, 3, I32, I32, I32, 1, I32, 0x60, 3, I32, I64, I64, 1, I32]);
    // Imports: env.memory (shared, up to 65536 pages), env.table (of functions), env.base (where in the table
    // the module's regions go).
    section(h, 2, b"\x03\x03env\x06memory\x02\x03\x00\x80\x80\x04\x03env\x05table\x01\x70\x00\x00\x03env\x04base\x03\x7f\x00");
    // Functions: the helper, then the regions. Elements: the regions' functions into the table at `base`.
    let mut list = [0u8; MAX_REGIONS + 8];
    list[0] = 1 + n as u8;
    list[1] = 1;
    section(h, 3, &list[..2 + n]);
    list[..6].copy_from_slice(&[1, 0, 0x23, 0, END, n as u8]);
    let mut i = 0;
    while i < n {
        list[6 + i] = 1 + i as u8;
        i += 1;
    }
    section(h, 9, &list[..6 + n]);
    h.byte(10);
    h.uleb(1 + bodies);
    h.byte(1 + n as u8);
}

/// Translates the region at `pc` of the thread whose block is at `block`, and the regions its exits lead to that
/// look worth it, into one module, in the `bytes` of memory at `arena`. Returns the module's length, or 0 if there
/// is nothing to translate at `pc`. At `arena`, as 32-bit numbers: the module's offset from `arena`; the number of
/// regions; where the instructions it was made from are, from `arena`, and how many words that takes (runs of an
/// address, a count and so many instructions: the module is right for any memory that has these there); then for
/// each region its address and the addresses its code lies between (both 0: no region there).
pub unsafe fn translate(block: u32, pc: u32, arena: u32, bytes: u32, limit: u32, flags: u32) -> u32 {
    if bytes < ARENA_MIN {
        return 0;
    }
    let cpu = &mut *(block as usize as *mut Cpu);
    cpu.limit = size_now();
    let mut m = Module {
        block,
        entries: [0; MAX_REGIONS],
        n: 1,
        tail_calls: flags & F_TAIL_CALLS != 0,
        single: flags & F_SINGLE != 0,
        fma: flags & F_FMA != 0,
        limit: if limit == 0 { REGION_INSNS } else { limit },
        helper: false,
    };
    m.entries[0] = pc;
    let start = arena + ARENA_MODULE + HEADER_ROOM;
    let mut out = Buf::new(start, bytes - ARENA_MODULE - HEADER_ROOM);
    helper(&mut out);
    let helper_bytes = out.len;
    let follow = if flags & F_FOLLOW_NONE != 0 {
        FOLLOW_NONE
    } else if flags & F_FOLLOW_ALL != 0 {
        FOLLOW_ALL
    } else {
        FOLLOW_SEEN
    };
    let mut region = Region::new(block, follow, arena + ARENA_SOURCE, SOURCE_BYTES);
    let told = arena as usize as *mut u32;
    let mut k = 0;
    while k < m.n {
        let source = region.source;
        let (lo, hi) = function(&mut m, cpu, &mut region, k, arena + ARENA_FUNCTION, &mut out);
        if k == 0 && lo == hi {
            return 0;
        }
        if lo == hi {
            // Nothing of what was read there is in the module.
            region.source = source;
        }
        *told.add(4 + 3 * k) = m.entries[k];
        *told.add(5 + 3 * k) = lo;
        *told.add(6 + 3 * k) = hi;
        k += 1;
    }
    if out.full {
        return 0;
    }
    if !m.helper {
        // No region calls it: a body that is only `unreachable` in its place.
        let stub = [3u8, 0, UNREACHABLE, END];
        let at = start as usize as *mut u8;
        core::ptr::copy(at.add(helper_bytes), at.add(stub.len()), out.len - helper_bytes);
        core::ptr::copy_nonoverlapping(stub.as_ptr(), at, stub.len());
        out.len -= helper_bytes - stub.len();
    }
    let mut before = [0u8; HEADER_ROOM as usize];
    let mut h = Buf::new(before.as_mut_ptr() as u32, HEADER_ROOM);
    header(&mut h, m.n, out.len as u32);
    core::ptr::copy_nonoverlapping(h.ptr(), (start as usize - h.len) as *mut u8, h.len);
    *told = ARENA_MODULE + HEADER_ROOM - h.len as u32;
    *told.add(1) = m.n as u32;
    *told.add(2) = ARENA_SOURCE;
    *told.add(3) = (region.source - arena - ARENA_SOURCE) >> 2;
    (h.len + out.len) as u32
}
