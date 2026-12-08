//! A region: the code a translated function covers. It is found from one address by following the direct
//! branches: basic blocks, the edges between them, and what the emitter needs to turn the graph into
//! WebAssembly's structured control flow (reverse postorder, dominators, loop headers, merge nodes; Ramsey,
//! "Beyond Relooper", 2022). The graph is made reducible by cutting an edge that enters a loop other than at its
//! header: such an edge leaves the region (the function), like any branch to code outside it.
//!
//! A call (BL) ends the region's way too (what comes after it is another region, which the procedure's return
//! leads to: translate.rs), unless the procedure called is small: then the region goes on into it, with blocks of
//! its own for this call (the same procedure called from two places is there twice), and where the procedure
//! returns, to the address the call left in X30, the region goes on after the call. Nothing is assumed of the
//! procedure: its RET compares X30 with that address, and leaves the region like any RET if it is another.
//!
//! What a block is made of is copied from the memory when the block is laid out, and the emitter works from the
//! copy, not from the memory again; the copy is told to the caller with the module. So the module is a translation
//! of exactly those words at those addresses, whatever another thread did to the memory meanwhile, and whoever
//! has the same words there can use it (engine.ts: the threads and processes that run one image share what they
//! translate). The pass before, which finds where blocks start, reads the memory too: what it reads decides only
//! the region's shape.

use crate::cpu::Cpu;
use crate::decode::{decode, OP_NONE};
use crate::mem::{inside, rd32};
use crate::table::*;

pub const MAX_BLOCKS: usize = 64;
/// Calls followed in one region at most; how deep one inside another; and what a procedure may be made of to be
/// followed into, with the calls followed from it: instructions, blocks.
pub const MAX_FRAMES: usize = 24;
const FOLLOW_DEPTH: u8 = 3;
const FOLLOW_INSNS: u32 = 48;
const FOLLOW_BLOCKS: usize = 12;
/// Which calls are followed: none; those of procedures the dispatch loop has seen (jit.rs: arrived at, or with a
/// region); all (for tests, which do not run anything often).
pub const FOLLOW_NONE: u8 = 0;
pub const FOLLOW_SEEN: u8 = 1;
pub const FOLLOW_ALL: u8 = 2;
/// Instructions in one block at most (its count is a byte's worth and a bit).
pub const MAX_BLOCK_INSNS: u32 = 250;
pub const NONE: u8 = 0xff;

/// How a block ends.
#[derive(Clone, Copy, PartialEq)]
pub enum Term {
    /// At the next block's first instruction, or at the length limit: on to succ[1]. A block with no instruction
    /// (past the limit, or past the room for the copy) leaves the region at its start, where the dispatch loop
    /// goes on and counts an arrival as at any other address.
    Fall,
    /// Before an instruction that is not translated: the interpreter runs it.
    Stop,
    /// B: to succ[0].
    Jump,
    /// BL: to target[0]. That is succ[0] if the call is followed; if not, the procedure is not the region's, and
    /// succ[1] is what comes after the call, where that is the region's. A BL to a PLT entry (plt) is a call to
    /// the procedure the entry goes to: target[0] is that, and `plt` the GOT slot it was read from.
    Call,
    /// B.cond, CBZ, CBNZ, TBZ, TBNZ: succ[0] if taken, else succ[1].
    Cond,
    /// BR, BLR, RET: out of the region; succ[1] is what comes after a BLR, where that is the region's. A BR in a
    /// procedure the region followed a call into jumps to another procedure in its place (a PLT entry, a tail call):
    /// target[1] and succ[1] are then what comes after that call, where the other procedure's RET goes.
    Indirect,
    /// RET of a procedure the region followed a call into: to succ[0], after the call, if X30 is target[0]; else
    /// out of the region.
    Return,
}

#[derive(Clone, Copy)]
pub struct Block {
    pub start: u32,
    /// The followed call the block is of (1 + its index in the region's frames), or 0: the region's own.
    pub ctx: u8,
    /// For a block that ends in a followed call: that call, as `ctx` has it.
    pub callee: u8,
    /// Instructions translated here; a branch that ends the block is one of them.
    pub count: u32,
    /// Where the copy of those instructions is.
    pub words: u32,
    pub term: Term,
    /// The branch that ends it (Jump, Call, Cond, Indirect).
    pub insn: u32,
    /// For a call through a PLT entry: the GOT slot the entry reads (0: a call to where the BL says), and how many
    /// instructions the entry is.
    pub plt: u32,
    pub plt_insns: u8,
    /// The blocks it goes on to (NONE: that way leaves the region) and their addresses: [taken, not taken].
    pub succ: [u8; 2],
    pub target: [u32; 2],
    /// Its place in reverse postorder (NONE: not reachable from the entry), and its immediate dominator.
    pub rpo: u8,
    pub idom: u8,
    /// Reached by a branch back (it is where a loop starts), by two or more forward edges.
    pub header: bool,
    pub merge: bool,
    /// What the emitter knows of the flags' representation where the block ends (translate.rs).
    pub out_kind: u8,
}

const EMPTY: Block = Block { start: 0, ctx: 0, callee: 0, count: 0, words: 0, term: Term::Stop, insn: 0, plt: 0, plt_insns: 0, succ: [NONE; 2], target: [0; 2], rpo: NONE, idom: NONE, header: false, merge: false, out_kind: 0 };

/// A call the region follows.
#[derive(Clone, Copy)]
pub struct Frame {
    /// Where the BL is, and the block it is in (as Block.ctx has it).
    pub site: u32,
    pub parent: u8,
    pub target: u32,
    /// Calls followed around this one.
    pub depth: u8,
}

pub struct Region {
    pub b: [Block; MAX_BLOCKS],
    pub n: usize,
    pub frames: [Frame; MAX_FRAMES],
    pub nframes: usize,
    /// The thread's block, and which calls to follow (FOLLOW_*).
    block: u32,
    follow: u8,
    /// The leaders whose instructions have been looked at, a bit each.
    scanned: u64,
    /// Whether a branch to an address the table of regions has leaves the region there (discover()).
    known: bool,
    /// The reachable blocks in reverse postorder.
    pub order: [u8; MAX_BLOCKS],
    pub reach: usize,
    /// Where the copy of the instructions goes, up to `source_end`: for each block that has any, its address, their
    /// number, and the words. The regions of a module follow one another there.
    pub source: u32,
    pub source_end: u32,
}

/// What an instruction is to the shape of a region.
#[derive(Clone, Copy, PartialEq)]
pub enum Class {
    Plain,
    Jump,
    Call,
    Cond,
    Indirect,
    Stop,
}

/// RET with no register named: to X30. And BLR, whatever its register.
const RET_X30: u32 = 0xd65f_03c0;
const BRANCH_REGISTER: u32 = 0xffff_fc1f;
const BLR: u32 = 0xd63f_0000;
const BR: u32 = 0xd61f_0000;
/// What a PLT entry is made of (after a BTI C or not): ADRP X16, page; LDR X17, [X16, #o]; ADD X16, X16, #o; BR X17.
const BTI_C: u32 = 0xd503_245f;
const PLT_ADRP: (u32, u32) = (0x9f00_001f, 0x9000_0010);
const PLT_LDR: (u32, u32) = (0xffc0_03ff, 0xf940_0211);
const PLT_ADD: (u32, u32) = (0xffc0_03ff, 0x9100_0210);
const PLT_BR: u32 = 0xd61f_0220;

#[inline(always)]
fn sext(v: u32, bits: u32) -> i32 {
    (v << (32 - bits)) as i32 >> (32 - bits)
}

/// The class of `insn` at `pc`, and where its direct branch goes.
pub fn classify(insn: u32, pc: u32) -> (Class, u32) {
    let to = |words: i32| pc.wrapping_add((words << 2) as u32);
    match decode(insn) {
        OP_B => (if insn >> 31 != 0 { Class::Call } else { Class::Jump }, to(sext(insn & 0x3ff_ffff, 26))),
        OP_CBZ | OP_BCOND => (Class::Cond, to(sext((insn >> 5) & 0x7ffff, 19))),
        OP_TBZ => (Class::Cond, to(sext((insn >> 5) & 0x3fff, 14))),
        OP_BR | OP_BLR | OP_RET => (Class::Indirect, 0),
        OP_NONE => (Class::Stop, 0),
        op => (if crate::translate::has(op) { Class::Plain } else { Class::Stop }, 0),
    }
}

/// The instruction at `pc`, if there is one, for the translator: the process then knows that code there has been
/// read to be translated, before it is read (jit.rs: a change to it from then on is told to every thread).
#[inline(always)]
pub unsafe fn fetch(cpu: &mut Cpu, pc: u32) -> Option<u32> {
    if pc & 3 == 0 && inside(cpu, pc as u64, 4) {
        crate::jit::mark(pc);
        Some(rd32(pc as u64))
    } else {
        None
    }
}

/// The procedure the PLT entry at `pc` goes to, the GOT slot the entry reads that from, and how many instructions
/// the entry is. None if there is no such entry at `pc`, or if the slot does not hold a procedure yet: before a
/// lazy binding it points into the PLT itself (its first entry), which is not followed.
pub unsafe fn plt(cpu: &mut Cpu, pc: u32) -> Option<(u32, u32, u32)> {
    let mut at = pc;
    let mut adrp = fetch(cpu, at)?;
    if adrp == BTI_C {
        at = at.wrapping_add(4);
        adrp = fetch(cpu, at)?;
    }
    if adrp & PLT_ADRP.0 != PLT_ADRP.1 {
        return None;
    }
    let ldr = fetch(cpu, at.wrapping_add(4))?;
    let add = fetch(cpu, at.wrapping_add(8))?;
    let off = (ldr >> 10 & 0xfff) * 8;
    if ldr & PLT_LDR.0 != PLT_LDR.1 || add & PLT_ADD.0 != PLT_ADD.1 || add >> 10 & 0xfff != off || fetch(cpu, at.wrapping_add(12))? != PLT_BR {
        return None;
    }
    // As ADRP has it, in 64 bits: a page past 4 GiB (or below 0) is no slot of the memory, whatever its low 32 bits.
    let page = sext((adrp >> 3 & 0x1f_fffc) | (adrp >> 29 & 3), 21) as i64;
    let slot = (at & !0xfff) as i64 + (page << 12) + off as i64;
    if slot < 0 || slot > u32::MAX as i64 {
        return None;
    }
    let slot = slot as u32;
    if !inside(cpu, slot as u64, 8) {
        return None;
    }
    let to = crate::mem::rd64(slot as u64);
    if to > u32::MAX as u64 || to & 3 != 0 || (to as u32).wrapping_sub(pc).wrapping_add(0x10000) < 0x20000 {
        return None;
    }
    Some((to as u32, slot, (at - pc) / 4 + 4))
}

impl Region {
    pub fn new(block: u32, follow: u8, source: u32, bytes: u32) -> Region {
        Region {
            b: [EMPTY; MAX_BLOCKS],
            n: 0,
            frames: [Frame { site: 0, parent: 0, target: 0, depth: 0 }; MAX_FRAMES],
            nframes: 0,
            block,
            follow,
            scanned: 0,
            known: false,
            order: [0; MAX_BLOCKS],
            reach: 0,
            source,
            source_end: source + bytes,
        }
    }

    fn find(&self, pc: u32, ctx: u8) -> u8 {
        let mut i = 0;
        while i < self.n {
            if self.b[i].start == pc && self.b[i].ctx == ctx {
                return i as u8;
            }
            i += 1;
        }
        NONE
    }

    /// The followed call whose BL is at `site` in a block of `ctx` and goes to `target`, as Block.ctx has it, or 0.
    fn frame_of(&self, site: u32, ctx: u8, target: u32) -> u8 {
        let mut k = 0;
        while k < self.nframes {
            let f = &self.frames[k];
            if f.site == site && f.parent == ctx && f.target == target {
                return k as u8 + 1;
            }
            k += 1;
        }
        0
    }

    /// Looks at the leaders from `first` on that are of the call `floor` or of one followed from it (0: of the
    /// region), and at those found from them: the branches' targets, what follows a conditional branch, the
    /// procedures of calls that are followed. `total` counts the instructions; no leader is added once there are
    /// `limit` of them or `cap` leaders. For a call (`floor` above 0) that is a failure, and the answer is false:
    /// a procedure is followed whole or not at all.
    unsafe fn leaders(&mut self, cpu: &mut Cpu, first: usize, floor: u8, limit: u32, cap: usize, total: &mut u32) -> bool {
        let whole = floor != 0;
        let mut i = first;
        while i < self.n {
            if self.b[i].ctx < floor || self.scanned & (1u64 << i) != 0 {
                i += 1;
                continue;
            }
            self.scanned |= 1u64 << i;
            let ctx = self.b[i].ctx;
            let mut pc = self.b[i].start;
            let mut count = 0;
            i += 1;
            loop {
                let Some(insn) = fetch(cpu, pc) else { break };
                let (class, target) = classify(insn, pc);
                if class == Class::Stop {
                    break;
                }
                *total += 1;
                count += 1;
                if whole && *total > limit {
                    return false;
                }
                let room = *total < limit;
                let next = pc.wrapping_add(4);
                match class {
                    Class::Plain => {}
                    Class::Jump => {
                        if !self.lead(target, ctx, room, cap) && whole {
                            return false;
                        }
                        break;
                    }
                    Class::Cond => {
                        let taken = self.lead(target, ctx, room, cap);
                        if !(self.lead(next, ctx, room, cap) && taken) && whole {
                            return false;
                        }
                        break;
                    }
                    Class::Call => {
                        let target = plt(cpu, target).map_or(target, |(to, _, _)| to);
                        if !self.call(cpu, pc, target, ctx, limit, cap, total) && whole {
                            return false;
                        }
                        break;
                    }
                    _ => {
                        // Inside a procedure that is followed, what comes after a call through a register too.
                        if whole && insn & BRANCH_REGISTER == BLR && !self.lead(next, ctx, room, cap) {
                            return false;
                        }
                        break;
                    }
                }
                pc = next;
                if count >= MAX_BLOCK_INSNS || *total >= limit {
                    if !self.lead(pc, ctx, room, cap) && whole {
                        return false;
                    }
                    break;
                }
                if self.find(pc, ctx) != NONE {
                    break;
                }
            }
        }
        true
    }

    /// A BL at `site`, in a block of `ctx`, to `target`. It is followed if the procedure is one to follow
    /// (FOLLOW_*) and all that is found from its entry is small enough: then the call has a frame, the
    /// procedure's leaders are there, and so is what comes after the call, where its RET goes. If it is not, what
    /// comes after the call is a region of its own (translate.rs called()), but inside a procedure that is itself
    /// followed, which has to be in the region whole: there it is a leader too (false if there is no room).
    unsafe fn call(&mut self, cpu: &mut Cpu, site: u32, target: u32, ctx: u8, limit: u32, cap: usize, total: &mut u32) -> bool {
        if ctx != 0 && !self.lead(site.wrapping_add(4), ctx, *total < limit, cap) {
            return false;
        }
        let depth = if ctx == 0 { 0 } else { self.frames[ctx as usize - 1].depth + 1 };
        // Once for a call, from however many leaders it is come to.
        if self.follow == FOLLOW_NONE || self.nframes >= MAX_FRAMES || depth >= FOLLOW_DEPTH || self.frame_of(site, ctx, target) != 0 {
            return true;
        }
        if self.follow == FOLLOW_SEEN && crate::jit::heat_of(self.block, target) == 0 && crate::jit::lookup(self.block, target) == 0 {
            return true;
        }
        let before = (self.n, self.nframes, self.scanned, *total);
        if !self.lead(site.wrapping_add(4), ctx, *total < limit, cap) {
            return true;
        }
        let first = self.n;
        self.frames[self.nframes] = Frame { site, parent: ctx, target, depth };
        self.nframes += 1;
        let k = self.nframes as u8;
        let cap = cap.min(first + FOLLOW_BLOCKS);
        let limit = limit.min(*total + FOLLOW_INSNS);
        if !(self.lead(target, k, true, cap) && self.leaders(cpu, first, k, limit, cap, total)) {
            (self.n, self.nframes, self.scanned, *total) = before;
        }
        true
    }

    /// Finds the blocks reachable from `entry` by direct branches and by the calls that are followed, up to
    /// MAX_BLOCKS and about `limit` instructions. False if there is nothing to translate at `entry`.
    pub unsafe fn discover(&mut self, cpu: &mut Cpu, entry: u32, limit: u32) -> bool {
        self.n = 1;
        self.nframes = 0;
        self.scanned = 0;
        self.b[0] = EMPTY;
        self.b[0].start = entry;
        self.known = false;
        let mut total = 0;
        self.leaders(cpu, 0, 0, limit, MAX_BLOCKS, &mut total);
        if total >= limit || self.n >= MAX_BLOCKS {
            // More is reached than a region holds, so it is cut somewhere. Rather than only at the limit, at the
            // addresses the table of regions has (a region, one of the cache to take over, or nothing to translate):
            // the dispatch loop goes on from there as it would, and what is reached from them is not translated
            // again. Cut only at the limit, a loop longer than it is cut at a new place by every region entered in
            // the loop, and each new place is interpreted for cpu.hot arrivals before it has a region.
            self.n = 1;
            self.nframes = 0;
            self.scanned = 0;
            self.known = true;
            total = 0;
            self.leaders(cpu, 0, 0, limit, MAX_BLOCKS, &mut total);
        }
        // The blocks: each from its leader to the first branch or the next leader.
        let mut i = 0;
        let mut left = limit;
        while i < self.n {
            let start = self.b[i].start;
            let ctx = self.b[i].ctx;
            let mut pc = start;
            let mut count = 0;
            let mut term = Term::Stop;
            let mut word = 0;
            let mut target = [0u32; 2];
            let mut callee = 0;
            let mut through = 0;
            let mut entry = (0, 0);
            let words = self.source + 8;
            let mut full = false;
            // A block past the limit translates nothing: what branches to it leaves the region there.
            while left > 0 {
                let Some(insn) = fetch(cpu, pc) else { break };
                let (class, to) = classify(insn, pc);
                let copy = words + 4 * count;
                if class == Class::Stop {
                    break;
                }
                if copy + 4 > self.source_end {
                    full = true;
                    break;
                }
                // This reading is the one that counts: the block is what the copy says.
                *(copy as usize as *mut u32) = insn;
                count += 1;
                left -= 1;
                let next = pc.wrapping_add(4);
                if class != Class::Plain {
                    word = insn;
                    target = [to, next];
                    term = match class {
                        Class::Jump => Term::Jump,
                        Class::Call => {
                            // Through a PLT entry: to the procedure it goes to, if there is room to copy the entry
                            // and its slot as well (a module from elsewhere is used where both are the same).
                            if copy + 4 + 4 * (2 + 5 + 2 + 2) <= self.source_end {
                                if let Some((proc, slot, n)) = plt(cpu, to) {
                                    entry = (to, n);
                                    through = slot;
                                    target[0] = proc;
                                }
                            }
                            // Followed, if this is still the call that was found here.
                            callee = self.frame_of(pc, ctx, target[0]);
                            Term::Call
                        }
                        Class::Cond => Term::Cond,
                        _ if ctx != 0 && insn == RET_X30 => {
                            target = [self.frames[ctx as usize - 1].site.wrapping_add(4), next];
                            Term::Return
                        }
                        _ if ctx != 0 && insn & BRANCH_REGISTER == BR => {
                            target = [0, self.frames[ctx as usize - 1].site.wrapping_add(4)];
                            Term::Indirect
                        }
                        _ => Term::Indirect,
                    };
                    break;
                }
                pc = next;
                if count >= MAX_BLOCK_INSNS || left == 0 || self.find(pc, ctx) != NONE {
                    term = Term::Fall;
                    target = [0, pc];
                    break;
                }
            }
            if term == Term::Stop {
                target = [0, pc];
                // Out of room, not at an instruction the interpreter has to run: the region ends here, and the
                // dispatch loop goes on (the interpreter, by the side, would go on to the next branch it takes, and
                // what comes after the limit of a long loop's region would never be translated). At the entry
                // there is nothing to translate.
                if (left == 0 || full) && i != 0 {
                    term = Term::Fall;
                }
            }
            if count > 0 {
                *(self.source as usize as *mut u32) = start;
                *((self.source + 4) as usize as *mut u32) = count;
                self.source = words + 4 * count;
            }
            if through != 0 {
                self.copy(entry.0, entry.1);
                self.copy(through, 2);
            }
            let b = &mut self.b[i];
            b.plt = through;
            b.plt_insns = entry.1 as u8;
            b.count = count;
            b.words = words;
            b.term = term;
            b.insn = word;
            b.target = target;
            b.callee = callee;
            i += 1;
        }
        let mut i = 0;
        while i < self.n {
            let b = self.b[i];
            let succ = match b.term {
                Term::Fall if b.count == 0 => [NONE, NONE],
                Term::Fall => [NONE, self.find(b.target[1], b.ctx)],
                Term::Jump => [self.find(b.target[0], b.ctx), NONE],
                Term::Cond => [self.find(b.target[0], b.ctx), self.find(b.target[1], b.ctx)],
                // A call that is followed goes on in the procedure, which comes back here by its RET; any other
                // comes back after the call itself.
                Term::Call if b.callee != 0 => [self.find(b.target[0], b.callee), NONE],
                Term::Call => [NONE, self.find(b.target[1], b.ctx)],
                Term::Indirect if b.insn & BRANCH_REGISTER == BLR => [NONE, self.find(b.target[1], b.ctx)],
                Term::Indirect if b.ctx != 0 && b.insn & BRANCH_REGISTER == BR => [NONE, self.find(b.target[1], self.frames[b.ctx as usize - 1].parent)],
                Term::Return => [self.find(b.target[0], self.frames[b.ctx as usize - 1].parent), NONE],
                _ => [NONE, NONE],
            };
            self.b[i].succ = succ;
            i += 1;
        }
        self.b[0].count > 0
    }

    /// Copies `n` words at `addr` to the source, as a run of their own.
    unsafe fn copy(&mut self, addr: u32, n: u32) {
        let s = self.source as usize as *mut u32;
        *s = addr;
        *s.add(1) = n;
        core::ptr::copy_nonoverlapping(addr as usize as *const u32, s.add(2), n as usize);
        self.source += 4 * (2 + n);
    }

    /// Makes `pc` a leader of `ctx`, if there is room for one more; whether it is one.
    fn lead(&mut self, pc: u32, ctx: u8, room: bool, cap: usize) -> bool {
        if self.find(pc, ctx) != NONE {
            return true;
        }
        if !room || self.n >= cap || (self.known && ctx == 0 && unsafe { crate::jit::lookup(self.block, pc) } != 0) {
            return false;
        }
        self.b[self.n] = EMPTY;
        self.b[self.n].start = pc;
        self.b[self.n].ctx = ctx;
        self.n += 1;
        true
    }

    /// The order, the dominators, and which blocks start loops or merge paths. An edge that goes back to a
    /// block that does not dominate its source is cut first (the graph would not be reducible with it).
    pub fn analyse(&mut self) {
        loop {
            self.number();
            self.dominators();
            if !self.cut_irreducible() {
                break;
            }
        }
        let mut i = 0;
        while i < self.n {
            self.b[i].header = false;
            self.b[i].merge = false;
            i += 1;
        }
        let mut forward = [0u8; MAX_BLOCKS];
        let mut k = 0;
        while k < self.reach {
            let p = self.order[k] as usize;
            let mut e = 0;
            while e < 2 {
                let s = self.b[p].succ[e];
                if s != NONE {
                    let s = s as usize;
                    if self.b[s].rpo <= self.b[p].rpo {
                        self.b[s].header = true;
                    } else {
                        forward[s] += 1;
                        self.b[s].merge = forward[s] >= 2;
                    }
                }
                e += 1;
            }
            k += 1;
        }
    }

    /// Reverse postorder of a depth-first walk from the entry (the way not taken is walked last, so it comes first).
    fn number(&mut self) {
        let mut i = 0;
        while i < self.n {
            self.b[i].rpo = NONE;
            self.b[i].idom = NONE;
            i += 1;
        }
        let mut stack = [(0u8, 0u8); MAX_BLOCKS];
        let mut post = [0u8; MAX_BLOCKS];
        let mut seen = 1u64;
        let mut sp = 1;
        let mut np = 0;
        while sp > 0 {
            let (x, e) = stack[sp - 1];
            if e < 2 {
                stack[sp - 1].1 = e + 1;
                let s = self.b[x as usize].succ[e as usize];
                if s != NONE && seen & (1u64 << s) == 0 {
                    seen |= 1u64 << s;
                    stack[sp] = (s, 0);
                    sp += 1;
                }
            } else {
                post[np] = x;
                np += 1;
                sp -= 1;
            }
        }
        self.reach = np;
        let mut k = 0;
        while k < np {
            let x = post[np - 1 - k];
            self.order[k] = x;
            self.b[x as usize].rpo = k as u8;
            k += 1;
        }
    }

    /// Cooper, Harvey and Kennedy's iteration.
    fn dominators(&mut self) {
        self.b[0].idom = 0;
        loop {
            let mut changed = false;
            let mut k = 1;
            while k < self.reach {
                let x = self.order[k];
                let mut new = NONE;
                let mut j = 0;
                while j < self.reach {
                    let p = self.order[j];
                    let b = &self.b[p as usize];
                    if (b.succ[0] == x || b.succ[1] == x) && b.idom != NONE {
                        new = if new == NONE { p } else { self.intersect(p, new) };
                    }
                    j += 1;
                }
                if self.b[x as usize].idom != new {
                    self.b[x as usize].idom = new;
                    changed = true;
                }
                k += 1;
            }
            if !changed {
                return;
            }
        }
    }

    fn intersect(&self, mut a: u8, mut b: u8) -> u8 {
        while a != b {
            while self.b[a as usize].rpo > self.b[b as usize].rpo {
                a = self.b[a as usize].idom;
            }
            while self.b[b as usize].rpo > self.b[a as usize].rpo {
                b = self.b[b as usize].idom;
            }
        }
        a
    }

    pub fn dominates(&self, a: u8, mut x: u8) -> bool {
        loop {
            if x == a {
                return true;
            }
            if x == 0 || x == NONE {
                return false;
            }
            x = self.b[x as usize].idom;
        }
    }

    fn cut_irreducible(&mut self) -> bool {
        let mut k = 0;
        while k < self.reach {
            let p = self.order[k];
            let mut e = 0;
            while e < 2 {
                let s = self.b[p as usize].succ[e];
                if s != NONE && self.b[s as usize].rpo <= self.b[p as usize].rpo && !self.dominates(s, p) {
                    self.b[p as usize].succ[e] = NONE;
                    return true;
                }
                e += 1;
            }
            k += 1;
        }
        false
    }

    /// The addresses its translated instructions, and the PLT entries its calls go through, lie between.
    pub fn bounds(&self) -> (u32, u32) {
        let mut lo = u32::MAX;
        let mut hi = 0;
        let mut k = 0;
        while k < self.reach {
            let b = &self.b[self.order[k] as usize];
            if b.count > 0 {
                lo = lo.min(b.start);
                hi = hi.max(b.start + 4 * b.count);
            }
            // A call through a PLT entry depends on the entry's instructions too: a change there is one to the region.
            if b.plt != 0 {
                let entry = classify(b.insn, b.start + 4 * (b.count - 1)).1;
                lo = lo.min(entry);
                hi = hi.max(entry + 4 * b.plt_insns as u32);
            }
            k += 1;
        }
        (lo, hi)
    }
}
