//! The core of the AArch64 translator: what runs the guest's instructions, compiled to WebAssembly
//! (docs/arm64-jit.md). An instance belongs to one thread of a process. It imports the process's linear memory,
//! which is also the guest's address space, and keeps nothing of its own there but constants (at 1024, below
//! anything a program maps): all it changes is in the thread's block, whose address every call is given. So the
//! instances of a process's threads share nothing they write, and a forked child goes on from its copy.
#![no_std]

mod cpu;
mod crypto;
mod decode;
mod float;
mod fp;
mod interp;
mod jit;
mod lanes;
mod mem;
mod region;
mod simd;
#[allow(dead_code)]
mod table;
mod translate;
mod wasm;

use core::mem::{offset_of, size_of};
use cpu::Cpu;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// Runs the guest of the thread whose block is at `block`, from its pc, for at most `budget` instructions;
/// `flags`: RUN_UNTIL_BRANCH. Returns why it stopped (cpu.rs EXIT_*). With cpu.hot set, translated regions run
/// where the thread has them (jit.rs): the budget may then be overdrawn by less than a region's length.
#[no_mangle]
pub unsafe extern "C" fn core_run(block: u32, budget: u32, flags: u32) -> u32 {
    if (*(block as usize as *const Cpu)).hot != 0 && flags & interp::RUN_UNTIL_BRANCH == 0 {
        jit::run(block, budget)
    } else {
        interp::run(block, budget, flags)
    }
}

/// Translates the region at `pc`, and those its exits lead to, into a module, in the `bytes` of memory at `arena`
/// (translate.rs says what is left there). `limit`: instructions in a region at most (0: the default); `flags`:
/// translate::F_*. Returns the module's length, or 0.
#[no_mangle]
pub unsafe extern "C" fn core_translate(block: u32, pc: u32, arena: u32, bytes: u32, limit: u32, flags: u32) -> u32 {
    translate::translate(block, pc, arena, bytes, limit, flags)
}

/// Enters a region into the thread's table: the address it starts at, and the slot of its function in the table of
/// functions (0: nothing is translated there; all ones: pending, a module from elsewhere has it and this instance
/// not yet). Answers 1: entered; 2: the address keeps what it had (a region, or none); 0: the table is full
/// (core_room() says beforehand; pending addresses may take half of it).
#[no_mangle]
pub unsafe extern "C" fn core_register(block: u32, pc: u32, slot: u32) -> u32 {
    jit::register(block, pc, slot)
}

/// Code in [addr, addr + len) is about to be read for the sake of translated code (the embedder: before it
/// compares the code with what a module from elsewhere was made from): a change to it from now on is entered for
/// every thread, as for code this instance translates.
#[no_mangle]
pub unsafe extern "C" fn core_mark(addr: u32, len: u32) {
    jit::mark_range(addr, len)
}

/// How many more regions the thread's table takes: what a module brings is entered together, after a
/// core_flush() if there is not room for all of it.
#[no_mangle]
pub unsafe extern "C" fn core_room(block: u32) -> u32 {
    jit::room(block)
}

/// Forgets every region of the thread and what is known of where its code is hot.
#[no_mangle]
pub unsafe extern "C" fn core_flush(block: u32) {
    jit::flush(block)
}

/// Takes the region at `pc` out of the thread's table (the embedder: its code changed).
#[no_mangle]
pub unsafe extern "C" fn core_unregister(block: u32, pc: u32) {
    jit::unregister(block, pc)
}

/// Code in [addr, addr + len) may have changed (the embedder: munmap and the like): entered for every thread of
/// the process that has translated something, this one included (its next core_run() stops with EXIT_SYNC).
#[no_mangle]
pub unsafe extern "C" fn core_invalidate(addr: u32, len: u32) {
    jit::invalidate(addr, len)
}

/// The row of the decode table `insn` belongs to, or -1 (for tests).
#[no_mangle]
pub extern "C" fn core_decode(insn: u32) -> i32 {
    match decode::decode(insn) {
        decode::OP_NONE => -1,
        op => op as i32,
    }
}

/// The layout this build was made with, by index, for the embedder to compare with its own (cpu.ts).
#[no_mangle]
pub extern "C" fn core_abi(index: u32) -> u32 {
    (match index {
        0 => table::OP_COUNT,
        1 => offset_of!(Cpu, pc),
        2 => offset_of!(Cpu, nzcv),
        3 => offset_of!(Cpu, tpidr),
        4 => offset_of!(Cpu, fpcr),
        5 => offset_of!(Cpu, fpsr),
        6 => offset_of!(Cpu, excl_addr),
        7 => offset_of!(Cpu, excl_val),
        8 => offset_of!(Cpu, excl_val2),
        9 => offset_of!(Cpu, fault),
        10 => offset_of!(Cpu, v),
        11 => offset_of!(Cpu, icount),
        12 => offset_of!(Cpu, translated),
        13 => offset_of!(Cpu, hot),
        14 => size_of::<Cpu>(),
        15 => cpu::BLOCK_CORE_STACK_TOP as usize,
        16 => cpu::BLOCK_DECODE_CACHE as usize,
        17 => cpu::BLOCK_REGIONS as usize,
        18 => cpu::BLOCK_HEAT as usize,
        19 => cpu::BLOCK_BYTES as usize,
        20 => translate::ARENA_MIN as usize,
        21 => offset_of!(Cpu, seen),
        22 => cpu::CODE_EPOCH as usize,
        23 => cpu::CODE_RING as usize,
        24 => cpu::CODE_CHANGES as usize,
        25 => cpu::PAIR_LOCK as usize,
        _ => usize::MAX,
    }) as u32
}
