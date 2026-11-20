// The dylink.0 parser (src/runtime/dylink.ts): what a shared library says
// about itself, and that a broken section fails with a message, never by
// reading past its end.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DylinkError, MAX_LIB_MEMORY, MAX_LIB_TABLE, parseDylink, parseDylinkSection } from '../../src/runtime/dylink.ts';

const leb = (n: number): number[] => {
  const out: number[] = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
};
const str = (s: string): number[] => {
  const b = [...new TextEncoder().encode(s)];
  return [...leb(b.length), ...b];
};
const sub = (type: number, body: number[]): number[] => [type, ...leb(body.length), ...body];
const memInfo = (mem: number, memAlign: number, table: number, tableAlign: number): number[] =>
  sub(1, [...leb(mem), ...leb(memAlign), ...leb(table), ...leb(tableAlign)]);
/** A module whose first section is dylink.0 with these subsections, then `rest`. */
const module = (subsections: number[], rest: number[] = []): Uint8Array => {
  const payload = [...str('dylink.0'), ...subsections];
  return new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(payload.length), ...payload, ...rest]);
};
const fails = (bytes: Uint8Array, message: RegExp): void => {
  assert.throws(() => parseDylink(bytes), (e: unknown) => e instanceof DylinkError && message.test(e.message));
};

describe('dylink.0', () => {
  it('reads memory and table needs, needed libraries, run path, TLS exports and weak imports', () => {
    const d = parseDylink(
      module([
        ...memInfo(57784, 4, 12, 0),
        ...sub(2, [...leb(2), ...str('libdep.so'), ...str('libc++.so')]),
        ...sub(3, [...leb(2), ...str('lib_tls'), ...leb(0x100), ...str('lib_data'), ...leb(0)]),
        ...sub(4, [...leb(2), ...str('env'), ...str('nobody'), ...leb(1), ...str('GOT.mem'), ...str('main_counter'), ...leb(0)]),
        ...sub(5, [...leb(1), ...str('$ORIGIN')]),
        ...sub(99, [1, 2, 3]), // unknown: skipped
      ]),
    );
    assert.equal(d.memorySize, 57784);
    assert.equal(d.memoryAlign, 4);
    assert.equal(d.tableSize, 12);
    assert.equal(d.tableAlign, 0);
    assert.deepEqual(d.needed, ['libdep.so', 'libc++.so']);
    assert.deepEqual(d.runPath, ['$ORIGIN']);
    assert.deepEqual([...d.tlsExports], ['lib_tls']);
    assert.deepEqual([...d.weakImports], ['env.nobody']);
  });

  it('reads the section content as WebAssembly.Module.customSections gives it', () => {
    const d = parseDylinkSection(new Uint8Array(memInfo(16, 2, 3, 1)));
    assert.deepEqual([d.memorySize, d.memoryAlign, d.tableSize, d.tableAlign], [16, 2, 3, 1]);
  });

  it('an empty dylink.0 asks for nothing', () => {
    const d = parseDylink(module([]));
    assert.deepEqual([d.memorySize, d.tableSize, d.needed.length], [0, 0, 0]);
  });

  it('refuses what is not a shared library', () => {
    fails(new TextEncoder().encode('this is not a library\n'), /not a WebAssembly module/);
    fails(new Uint8Array([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0]), /unsupported WebAssembly version/);
    // A program: its first section is the type section.
    fails(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 1, 0]), /no dylink\.0 section/);
    // A custom section of another name first.
    const other = [...str('name'), 0];
    fails(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(other.length), ...other]), /no dylink\.0 section/);
    fails(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), /no dylink\.0 section/);
  });

  it('checks every length against the section end', () => {
    const whole = module([...memInfo(16, 2, 3, 1), ...sub(2, [...leb(1), ...str('libdep.so')])]);
    // Cut anywhere inside the section: the section length is then past the end of the file.
    for (let n = 9; n < whole.length; n++) fails(whole.subarray(0, n), /truncated|no dylink\.0/);
    // A subsection longer than the section.
    const payload = [...str('dylink.0'), 2, 50, 1];
    fails(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, ...leb(payload.length), ...payload]), /subsection out of bounds/);
    // A string longer than its subsection.
    fails(module(sub(2, [1, 40, 0x61])), /string out of bounds/);
    // A count with nothing after it.
    fails(module(sub(3, [5])), /truncated/);
  });

  it('refuses a LEB128 longer than 32 bits', () => {
    fails(module(sub(1, [0x80, 0x80, 0x80, 0x80, 0x80, 0x01, 0, 0, 0])), /bad LEB128/);
    fails(module(sub(1, [0xff, 0xff, 0xff, 0xff, 0x1f, 0, 0, 0])), /bad LEB128/);
    // The largest 32-bit value is fine (and then too much memory).
    fails(module(sub(1, [0xff, 0xff, 0xff, 0xff, 0x0f, 0, 0, 0])), /asks for 4294967295 bytes/);
  });

  it('refuses names that are not UTF-8', () => {
    fails(module(sub(2, [1, 2, 0xc3, 0x28])), /not UTF-8/);
  });

  it('bounds what a library may ask for', () => {
    parseDylink(module(memInfo(MAX_LIB_MEMORY, 16, MAX_LIB_TABLE, 16)));
    fails(module(memInfo(2 ** 31, 0, 0, 0)), /asks for 2147483648 bytes of memory/);
    fails(module(memInfo(0, 0, MAX_LIB_TABLE + 1, 0)), /table slots/);
    fails(module(memInfo(0, 17, 0, 0)), /alignment out of range/);
    fails(module(memInfo(0, 0, 0, 40)), /alignment out of range/);
    const many = Array.from({ length: 16 }, (_, i) => str(`lib${i}.so`)).flat();
    fails(module(sub(2, [16, ...many])), /16 needed libraries \(at most 15\)/);
  });
});
