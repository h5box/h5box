// Reading AArch64 executables (src/arm64/elf.ts) and the tables of the system call conversion (syscalls.ts).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { ADDRESS_LIMIT, ARG_MAX, PIE_BASE, STACK_BASE, STACK_BYTES, STACK_MAX_BYTES, argsFit, isArm64Elf, loadSegments, mainStack, parseElf } from '../../src/arm64/elf.ts';
import { convertOpenFlags, syscallName } from '../../src/arm64/syscalls.ts';
import { exitWith, tinyElf } from './arm64-machine.ts';

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`../programs/arm64/bin/${name}`, import.meta.url)));

/** The offset of the first program header of `type` in `bytes`. */
function phdr(bytes: Uint8Array, type: number): number {
  const dv = new DataView(bytes.buffer, bytes.byteOffset);
  const phoff = Number(dv.getBigUint64(32, true));
  for (let i = 0; i < dv.getUint16(56, true); i++) if (dv.getUint32(phoff + i * 56, true) === type) return phoff + i * 56;
  throw new Error(`no program header of type ${type}`);
}

describe('arm64 ELF', () => {
  it('recognises AArch64 executables by their header', () => {
    assert.equal(isArm64Elf(fixture('hello')), true);
    assert.equal(isArm64Elf(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), false);
    // The same header for another machine (x86-64 is 62), for 32 bits, and big-endian.
    for (const [at, value] of [
      [18, 62],
      [4, 1],
      [5, 2],
    ]) {
      const other = fixture('hello').slice(0, 64);
      other[at] = value;
      assert.equal(isArm64Elf(other), false, `byte ${at}`);
    }
    assert.equal(isArm64Elf(fixture('hello').slice(0, 10)), false);
  });

  it('a fixed-address executable is placed at its own addresses', () => {
    const bytes = fixture('hello');
    const image = parseElf(bytes);
    assert.equal(image.bias, 0);
    assert.equal(image.interp, null);
    assert.equal(image.phentsize, 56);
    assert.ok(image.start >= 0x10000 && image.start % 4096 === 0 && image.end % 4096 === 0);
    assert.ok(image.entry >= image.start && image.entry < image.end);
    assert.ok(image.phdr >= image.start && image.phdr < image.end, 'AT_PHDR is inside a segment');
    // The program headers are where AT_PHDR says, once the segments are in memory.
    const memory = new Uint8Array(image.end);
    loadSegments(memory, bytes, image);
    assert.deepEqual(memory.subarray(image.phdr, image.phdr + 56 * image.phnum), bytes.subarray(64, 64 + 56 * image.phnum));
    // What the file does not fill (.bss) stays zero.
    const last = image.segments[image.segments.length - 1];
    assert.ok(last.memsz > last.filesz);
    assert.ok(memory.subarray(last.vaddr + last.filesz, last.vaddr + last.memsz).every((b) => b === 0));
  });

  it('a fixed-address executable below 64 KiB is refused: that is the runtime\'s (the core\'s constants, what the threads know of the code)', () => {
    assert.throws(() => parseElf(tinyElf({ vaddr: 0x2000, code: exitWith(0) })), /below 64 KiB/);
    assert.throws(() => parseElf(tinyElf({ vaddr: 0xf000, code: exitWith(0) })), /below 64 KiB/);
    const low = parseElf(tinyElf({ vaddr: 0x10000, code: exitWith(0) }));
    assert.deepEqual([low.start, low.fixed], [0x10000, true]);
    assert.equal(parseElf(tinyElf({ vaddr: 0, code: exitWith(0), dyn: true })).fixed, false);
  });

  it('arguments and environment: at most a quarter of the stack with a pointer each, and 128 KiB a string (E2BIG past that)', () => {
    assert.equal(ARG_MAX, STACK_BYTES / 4);
    assert.ok(argsFit(['prog', 'x'.repeat(128 * 1024 - 1)], ['A=1']));
    assert.ok(!argsFit(['prog', 'x'.repeat(128 * 1024)], []));
    // n strings of 7 bytes and their NULs: 16 bytes each with the pointer.
    const n = ARG_MAX / 16;
    assert.ok(argsFit(Array(n).fill('1234567'), []));
    assert.ok(!argsFit(Array(n).fill('1234567'), ['A']));
    assert.ok(!argsFit(['é'.repeat(65536)], []), 'bytes, not characters');
  });

  it('a position-independent executable is placed past the main thread\'s stack, which starts at 64 KiB', () => {
    assert.equal(PIE_BASE, STACK_BASE + STACK_BYTES);
    assert.equal(STACK_BASE, 0x10000);
    const image = parseElf(fixture('hello-pie'));
    assert.equal(image.bias, PIE_BASE);
    assert.equal(image.start, PIE_BASE);
    assert.ok(image.entry > PIE_BASE && image.entry < image.end);
    assert.ok(image.end - PIE_BASE < 0x100000, 'a small program needs little memory');
    // Elsewhere, as a program's interpreter is put past the program: everything moves by the same amount.
    const moved = parseElf(fixture('hello-pie'), 0x200000);
    assert.equal(moved.bias, 0x200000);
    assert.deepEqual([moved.entry, moved.phdr, moved.end, moved.text[0]], [image.entry, image.phdr, image.end, image.text[0]].map((a) => a - PIE_BASE + 0x200000));
    assert.equal(parseElf(fixture('hello'), 0x200000).bias, 0, 'a fixed-address one stays where it is linked');
  });

  it('the main thread\'s stack: under the program; with what the thread keeps past it, and larger, where the program leaves room', () => {
    const own = [0x50000, 0x100000];
    // Position-independent: exactly the stack's room.
    assert.deepEqual(mainStack(PIE_BASE, own), { bytes: STACK_BYTES, at: [] });
    // Linked low (Go's programs, at 64 KiB): no room, the stack comes from the mmap area.
    assert.deepEqual(mainStack(0x10000, own), { bytes: 0, at: [] });
    // GNU ld's 4 MiB: the block and the translator's room past the stack, which takes the rest, in whole pages of the memory.
    assert.deepEqual(mainStack(0x400000, own), { bytes: 0x2a0000, at: [0x2b0000, 0x300000] });
    assert.ok(0x300000 + 0x100000 <= 0x400000);
    assert.deepEqual(mainStack(0x400000, [0x50000]), { bytes: 0x3a0000, at: [0x3b0000] }, 'without translation');
    // Not quite room for both: as for a position-independent program.
    assert.deepEqual(mainStack(STACK_BASE + STACK_BYTES + 0x150000 - 0x1000, own), { bytes: STACK_BYTES, at: [] });
    // The fixtures (zig's 16 MiB): as much stack as Linux gives.
    const hello = parseElf(fixture('hello'));
    assert.equal(hello.start, 0x1000000);
    const fixed = mainStack(hello.start, own);
    assert.equal(fixed.bytes, STACK_MAX_BYTES);
    assert.deepEqual(fixed.at, [STACK_BASE + STACK_MAX_BYTES, STACK_BASE + STACK_MAX_BYTES + 0x50000]);
  });

  it('says what is wrong with a file it cannot place', () => {
    const bytes = fixture('hello');
    assert.throws(() => parseElf(bytes.slice(0, 100)), /program headers/);
    // A segment that reaches past the end of the file.
    const cut = bytes.slice(0, 0x3000);
    assert.throws(() => parseElf(cut), /outside the file/);
    // Linked above what the address space has.
    const high = bytes.slice();
    const dv = new DataView(high.buffer);
    const load = phdr(high, 1);
    dv.setBigUint64(load + 16, BigInt(ADDRESS_LIMIT), true);
    assert.throws(() => parseElf(high), /linked above/);
    // Not an executable.
    const object = bytes.slice();
    object[16] = 1;
    assert.throws(() => parseElf(object), /not an executable/);
  });

  it('an ELF with no PF_X segment parses cleanly with an empty text range', () => {
    const elf = tinyElf({ vaddr: 0x400000, code: exitWith(0) });
    const p = phdr(elf, 1);
    const dv = new DataView(elf.buffer, elf.byteOffset);
    dv.setUint32(p + 4, 4, true); // PF_R only, no PF_X
    const image = parseElf(elf);
    assert.deepEqual(image.text, [0, 0]);
  });

  it('reports the program interpreter of a dynamically linked executable', () => {
    const bytes = fixture('hello');
    const name = new TextEncoder().encode('/lib/ld-musl-aarch64.so.1\0');
    const dynamic = new Uint8Array(bytes.length + name.length);
    dynamic.set(bytes);
    dynamic.set(name, bytes.length);
    // The PT_GNU_STACK header (not needed to load) becomes a PT_INTERP that names the string appended to the file.
    const at = phdr(dynamic, 0x6474e551);
    const dv = new DataView(dynamic.buffer);
    dv.setUint32(at, 3, true);
    dv.setBigUint64(at + 8, BigInt(bytes.length), true);
    dv.setBigUint64(at + 32, BigInt(name.length), true);
    assert.equal(parseElf(dynamic).interp, '/lib/ld-musl-aarch64.so.1');
  });
});

describe('arm64 system call tables', () => {
  it('names the calls of the generic table', () => {
    const known: [number, string][] = [
      [17, 'getcwd'], [29, 'ioctl'], [56, 'openat'], [57, 'close'], [63, 'read'], [64, 'write'], [79, 'newfstatat'], [93, 'exit'],
      [94, 'exit_group'], [98, 'futex'], [113, 'clock_gettime'], [134, 'rt_sigaction'], [139, 'rt_sigreturn'], [160, 'uname'],
      [172, 'getpid'], [214, 'brk'], [220, 'clone'], [221, 'execve'], [222, 'mmap'], [260, 'wait4'], [278, 'getrandom'], [291, 'statx'],
    ];
    for (const [nr, name] of known) assert.equal(syscallName(nr), name);
    // x86-64's numbers for open and fork mean other calls, or none, here.
    assert.equal(syscallName(2), undefined);
    assert.equal(syscallName(1000), undefined);
  });

  it('open flags: the four bits that differ are exchanged, the rest kept', () => {
    const O_DIRECTORY_ARM64 = 0o40000;
    const O_NOFOLLOW_ARM64 = 0o100000;
    const O_DIRECT_ARM64 = 0o200000;
    const O_LARGEFILE_ARM64 = 0o400000;
    assert.equal(convertOpenFlags(O_DIRECTORY_ARM64), 0o200000);
    assert.equal(convertOpenFlags(O_NOFOLLOW_ARM64), 0o400000);
    assert.equal(convertOpenFlags(O_DIRECT_ARM64), 0o40000);
    assert.equal(convertOpenFlags(O_LARGEFILE_ARM64), 0o100000);
    // O_RDWR | O_CREAT | O_CLOEXEC | O_NONBLOCK are the same on both.
    const same = 0o2 | 0o100 | 0o2000000 | 0o4000;
    assert.equal(convertOpenFlags(same), same);
    assert.equal(convertOpenFlags(same | O_DIRECTORY_ARM64 | O_NOFOLLOW_ARM64), same | 0o200000 | 0o400000);
    for (const flags of [0, 0o40000, 0o740102, 0o2000000 | 0o100000]) assert.equal(convertOpenFlags(convertOpenFlags(flags)), flags);
  });
});
