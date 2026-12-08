//! Running translated code: the thread's table of regions, the count of arrivals that says what is worth
//! translating, and the dispatch loop that goes between translated regions and the interpreter.
//!
//! The table maps the address a region starts at to the slot of its function in the module's table of functions
//! (which the embedder fills: only it can compile). It is open-addressed, an entry being the address (low half)
//! and the slot (high half); translated code looks at an address's home slot only, and returns here when the
//! region is not there. Both tables are in the thread's block: the functions' slots are this instance's.
//!
//! A region's function may call another's (a call of the guest's: translate.rs), and so on; what comes back here
//! is the last of them to return, with pc where the run goes on. While translated code runs the flags are in
//! the block as it keeps them (cpu.rs FLAGS_*): N, Z, C and V are made of that here, for the interpreter and the
//! embedder.
//!
//! A module can come from another thread or process that runs the same image (engine.ts): the addresses of such
//! regions are entered as "pending" until the thread arrives there often enough to take the module over, which is
//! sooner than it would translate, taking over being the cheaper of the two.
//!
//! What is translated is the thread's own, but the code it was made from is the process's: any thread may change
//! it (IC IVAU after writing instructions, munmap and the like), and from then on no thread may run what was
//! translated from the old code. So a change is entered where all threads see it (cpu.rs CODE_*): a count, and
//! the ranges of the last changes. Every thread compares the count with the changes it has taken note of
//! (cpu.seen) each time it passes through the dispatch loop, and stops with EXIT_SYNC for the embedder to drop
//! the regions made from changed code. A thread inside a region goes on in it until it leaves (at the latest
//! when its budget is used up), as a processor does that has not been made to synchronise.

use crate::cpu::*;
use crate::interp;
use crate::mem::{size_now, LOW};
use core::sync::atomic::{fence, AtomicU32, Ordering::SeqCst};

pub const REGION_ENTRIES: u32 = 8192;
/// Regions the table takes: with half of it free, a search is short.
const REGION_ROOM: u32 = REGION_ENTRIES / 2;
const HEAT_SETS: u32 = 4096;
/// A region's function leaves by the side with its result's top bit flipped; otherwise the result is the budget
/// left, which lies between these (a function overdraws by less than its length).
const LEFT_MIN: i32 = -(1 << 20);
pub const LEFT_MAX: i32 = 1 << 28;

#[repr(C)]
#[derive(Clone, Copy)]
struct Entry {
    pc: u32,
    slot: u32,
}

/// Arrivals at an address. Two entries to a set: two addresses that fall into one set can both be counted; a third
/// takes the place of the one counted less, and what the other has counted is halved (what was hot once fades).
#[repr(C)]
struct Heat {
    pc: u32,
    count: u32,
}

/// A region's function: the thread's block, the budget, and how many regions are waiting for this one to return
/// (translate.rs: a call is a call).
type RegionFn = unsafe extern "C" fn(u32, i32, u32) -> i32;

/// What the table has for an address that is known to have nothing translated: leaves by the side at once.
unsafe extern "C" fn none_region(_block: u32, left: i32, _depth: u32) -> i32 {
    left ^ i32::MIN
}
/// And for an address that has a region somewhere the embedder knows of (another thread's or process's
/// translation of the same code), not in this instance's table of functions yet: back to the dispatch loop.
unsafe extern "C" fn pending_region(_block: u32, left: i32, _depth: u32) -> i32 {
    left
}

/// core_register()'s slots for those two, and what it answers.
pub const SLOT_NONE: u32 = 0;
pub const SLOT_PENDING: u32 = u32::MAX;
pub const REGISTER_FULL: u32 = 0;
pub const REGISTER_ENTERED: u32 = 1;
pub const REGISTER_KEPT: u32 = 2;
/// Arrivals at a pending address before its module is taken over: a part of what translating takes (cpu.hot), and
/// at most PENDING_MAX. Taking one over is cheap (the module is compiled already, as a rule), and not about cpu.hot.
const PENDING_SHIFT: u32 = 4;
const PENDING_MAX: u32 = 25;

#[inline(always)]
unsafe fn regions(block: u32) -> *mut Entry {
    (block + BLOCK_REGIONS) as usize as *mut Entry
}
/// The two entries of the set `pc` falls into.
#[inline(always)]
unsafe fn heat(block: u32, pc: u32) -> *mut Heat {
    ((block + BLOCK_HEAT) as usize as *mut Heat).add((((pc >> 2) & (HEAT_SETS - 1)) * 2) as usize)
}

/// Counts an arrival at `pc`; returns the count.
#[inline(always)]
unsafe fn arrive(block: u32, pc: u32) -> u32 {
    let a = &mut *heat(block, pc);
    let b = &mut *heat(block, pc).add(1);
    let h = if a.pc == pc {
        a
    } else if b.pc == pc {
        b
    } else {
        let (taken, other) = if a.count <= b.count { (a, b) } else { (b, a) };
        other.count >>= 1;
        taken.pc = pc;
        taken.count = 0;
        taken
    };
    h.count += 1;
    h.count
}

#[inline(always)]
unsafe fn shared(at: u32) -> &'static AtomicU32 {
    AtomicU32::from_ptr(at as usize as *mut u32)
}

/// mark() for all of [addr, addr + len): the embedder is about to compare that code with what a module from
/// elsewhere was made from.
pub unsafe fn mark_range(addr: u32, len: u32) {
    if len == 0 {
        return;
    }
    let last = addr.saturating_add(len - 1) >> CODE_GRANULE;
    let mut g = addr >> CODE_GRANULE;
    while g <= last {
        mark(g << CODE_GRANULE);
        g += 1;
    }
}

/// Says that code in the 64 KiB around `pc` is being read to be translated. This comes before the read: whoever
/// changes that code afterwards finds the mark and enters the change; a change entered before is in what is read.
#[inline(always)]
pub unsafe fn mark(pc: u32) {
    let word = shared(CODE_MAP + ((pc >> (CODE_GRANULE + 5)) << 2));
    let bit = 1 << ((pc >> CODE_GRANULE) & 31);
    if word.load(SeqCst) & bit == 0 {
        word.fetch_or(bit, SeqCst);
        // The mark is out before the code is read (the other side: invalidate()).
        fence(SeqCst);
    }
}

/// Whether any thread has marked code in [addr, addr + len).
unsafe fn marked(addr: u32, len: u32) -> bool {
    let last = addr.saturating_add(len - 1) >> CODE_GRANULE;
    let mut g = addr >> CODE_GRANULE;
    while g <= last {
        let word = shared(CODE_MAP + ((g >> 5) << 2)).load(SeqCst);
        if g & 31 == 0 && last - g >= 31 {
            if word != 0 {
                return true;
            }
            g += 32;
        } else {
            if (word >> (g & 31)) & 1 != 0 {
                return true;
            }
            g += 1;
        }
    }
    false
}

/// Code in [addr, addr + len) may have changed: no thread of the process may run what was translated from it
/// again. Nothing to do where no thread has translated anything; otherwise the change is entered for all of them.
pub unsafe fn invalidate(addr: u32, len: u32) {
    if len == 0 {
        return;
    }
    // What this thread wrote of the code is out before it looks for marks (the other side: mark()).
    fence(SeqCst);
    if !marked(addr, len) {
        return;
    }
    let lock = shared(CODE_LOCK);
    while lock.compare_exchange(0, 1, SeqCst, SeqCst).is_err() {}
    let epoch = shared(CODE_EPOCH);
    let n = epoch.load(SeqCst);
    let entry = (CODE_RING + (n % CODE_CHANGES) * 8) as usize as *mut u32;
    *entry = addr;
    *entry.add(1) = addr.saturating_add(len - 1);
    epoch.store(n.wrapping_add(1), SeqCst);
    lock.store(0, SeqCst);
}

/// The slot of the function of the region that starts at `pc`, or 0.
#[inline(always)]
pub unsafe fn lookup(block: u32, pc: u32) -> u32 {
    let table = regions(block);
    let mut i = (pc >> 2) & (REGION_ENTRIES - 1);
    loop {
        let e = *table.add(i as usize);
        if e.pc == pc {
            return e.slot;
        }
        if e.pc == 0 {
            return 0;
        }
        i = (i + 1) & (REGION_ENTRIES - 1);
    }
}

/// How often the dispatch loop arrived at `pc` without a region, as far as the count is still there.
pub unsafe fn heat_of(block: u32, pc: u32) -> u32 {
    let a = &*heat(block, pc);
    let b = &*heat(block, pc).add(1);
    if a.pc == pc {
        a.count
    } else if b.pc == pc {
        b.count
    } else {
        0
    }
}

/// Whether code can be at `pc`: an address of the memory from LOW up, a multiple of 4. Only such an address is
/// looked up, counted or entered in the table (whose empty entries have address 0); anything else is the
/// interpreter's, which reports what the guest gets for it.
#[inline(always)]
fn code_address(pc: u64) -> bool {
    pc.wrapping_sub(LOW) < (1 << 32) - LOW && pc & 3 == 0
}

/// How many more regions the table takes.
pub unsafe fn room(block: u32) -> u32 {
    REGION_ROOM - (*(block as usize as *const Cpu)).regions.min(REGION_ROOM)
}

/// Enters the region at `pc` with its function's slot (SLOT_NONE, SLOT_PENDING: see above); answers REGISTER_*.
/// An address that has something entered keeps it (a region, or that there is none: what the thread found out
/// itself stands until it is taken out), but that a pending one gets its region. Pending addresses take at most
/// half the room: the rest is for what the thread translates. An address where no code can be is not entered:
/// the dispatch loop never looks it up.
pub unsafe fn register(block: u32, pc: u32, slot: u32) -> u32 {
    if !code_address(pc as u64) {
        return REGISTER_KEPT;
    }
    let cpu = &mut *(block as usize as *mut Cpu);
    let pending = pending_region as *const () as usize as u32;
    let room = if slot == SLOT_PENDING { REGION_ROOM / 2 } else { REGION_ROOM };
    let slot = match slot {
        SLOT_NONE => none_region as *const () as usize as u32,
        SLOT_PENDING => pending,
        slot => slot,
    };
    // Its count has done its work: the entry is free for another address.
    let mut way = 0;
    while way < 2 {
        let h = &mut *heat(block, pc).add(way);
        if h.pc == pc {
            *h = Heat { pc: 0, count: 0 };
        }
        way += 1;
    }
    let table = regions(block);
    let mut i = (pc >> 2) & (REGION_ENTRIES - 1);
    loop {
        let e = &mut *table.add(i as usize);
        if e.pc == pc {
            if e.slot != 0 && e.slot != pending {
                return REGISTER_KEPT;
            }
            e.slot = slot;
            return REGISTER_ENTERED;
        }
        if e.pc == 0 {
            if cpu.regions >= room {
                return REGISTER_FULL;
            }
            *e = Entry { pc, slot };
            cpu.regions += 1;
            return REGISTER_ENTERED;
        }
        i = (i + 1) & (REGION_ENTRIES - 1);
    }
}

/// Takes the region at `pc` out of the table: the address has no region again, and is counted again. Its entry
/// stays, for the region the address may get later.
pub unsafe fn unregister(block: u32, pc: u32) {
    let table = regions(block);
    let mut i = (pc >> 2) & (REGION_ENTRIES - 1);
    loop {
        let e = &mut *table.add(i as usize);
        if e.pc == pc {
            e.slot = 0;
            return;
        }
        if e.pc == 0 {
            return;
        }
        i = (i + 1) & (REGION_ENTRIES - 1);
    }
}

/// Forgets every region and every count.
pub unsafe fn flush(block: u32) {
    let cpu = &mut *(block as usize as *mut Cpu);
    core::ptr::write_bytes(regions(block) as *mut u8, 0, (REGION_ENTRIES * 8) as usize);
    core::ptr::write_bytes((block + BLOCK_HEAT) as usize as *mut u8, 0, (HEAT_SETS * 16) as usize);
    cpu.regions = 0;
}

/// Runs from cpu.pc for about `budget` instructions (a region's function is not left in the middle of a block):
/// translated regions where the table has them, the interpreter up to the next branch taken elsewhere. Stops with
/// EXIT_HOT at an address that has been arrived at cpu.hot times and has no region (a part of that for a pending
/// one), for the embedder to give it one, and with EXIT_SYNC when code has changed that the thread has not taken
/// note of.
pub unsafe fn run(block: u32, budget: u32) -> u32 {
    let cpu = &mut *(block as usize as *mut Cpu);
    cpu.limit = size_now();
    let budget = budget.min(LEFT_MAX as u32) as i32;
    let mut left = budget;
    let none = none_region as *const () as usize as u32;
    let pending = pending_region as *const () as usize as u32;
    let why = loop {
        if left <= 0 {
            break EXIT_BUDGET;
        }
        if shared(CODE_EPOCH).load(SeqCst) != cpu.seen {
            break EXIT_SYNC;
        }
        let pc = cpu.pc;
        if code_address(pc) {
            let slot = lookup(block, pc as u32);
            if slot == 0 || slot == pending {
                let enough = if slot == 0 { cpu.hot } else { (cpu.hot >> PENDING_SHIFT).clamp(1, PENDING_MAX) };
                if arrive(block, pc as u32) >= enough {
                    break EXIT_HOT;
                }
            } else if slot != none {
                let function: RegionFn = core::mem::transmute(slot as usize);
                // Between regions the flags are as translated code keeps them.
                cpu.fk = FLAGS_NZCV as u32;
                cpu.fa = (cpu.nzcv >> 28) as u64;
                let mut r = function(block, left, 0);
                cpu.nzcv = flags_of(cpu.fk, cpu.fa, cpu.fb);
                let side = r <= LEFT_MIN || r > LEFT_MAX;
                if side {
                    r ^= i32::MIN;
                }
                cpu.translated += (left - r) as u64;
                left = r;
                // Left by the side, the instruction at pc is the interpreter's (if the budget has one for it).
                if !side || left <= 0 {
                    continue;
                }
            }
        }
        let (why, rest) = interp::run_for(cpu, block, left as u32, true);
        left = rest as i32;
        if why != EXIT_BUDGET {
            break why;
        }
    };
    cpu.icount += (budget - left) as u64;
    why
}
