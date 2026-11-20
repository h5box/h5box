import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { uncatchable, unwind, unwound } from '../../src/shared/unwind.ts';
import { CATCH_ALL_EXPECTED, catchAllProbe } from '../integration/cxx-cases.ts';

describe('leaving WebAssembly frames past their catch_all handlers (src/shared/unwind.ts)', () => {
  // If this fails, the engine has changed: execve(), longjmp() and released threads would run C++ cleanups.
  it("the engine lets a trap's error, thrown again from JavaScript, through every catch_all", () => {
    assert.deepEqual(catchAllProbe(), CATCH_ALL_EXPECTED);
  });

  it('unwind() goes through a C++ cleanup without running it, and unwound() gives what it was for', () => {
    // try { imp() } catch_all { cleanup(); rethrow }; 0
    const bytes = [
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 8, 2, 0x60, 0, 0, 0x60, 0, 1, 0x7f, 2, 25, 2, 3, 0x65, 0x6e, 0x76, 3, 0x69, 0x6d, 0x70, 0, 0, 3,
      0x65, 0x6e, 0x76, 7, 0x63, 0x6c, 0x65, 0x61, 0x6e, 0x75, 0x70, 0, 0, 3, 2, 1, 1, 7, 7, 1, 3, 0x72, 0x75, 0x6e, 0, 2, 10, 16, 1, 14, 0,
      0x06, 0x40, 0x10, 0, 0x19, 0x10, 1, 0x09, 0, 0x0b, 0x41, 0, 0x0b,
    ];
    let cleanups = 0;
    let why: object = {};
    const run = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)), {
      env: { imp: () => unwind(why), cleanup: () => cleanups++ },
    }).exports.run as () => number;
    for (let i = 0; i < 3; i++) {
      why = { kind: 'exec', i };
      assert.throws(run, (err: unknown) => err === uncatchable() && unwound(err) === why);
    }
    assert.equal(cleanups, 0);
    const other = new Error('not an unwind');
    assert.equal(unwound(other), other);
  });
});
