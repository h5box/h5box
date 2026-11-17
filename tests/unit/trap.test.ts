import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SIG } from '../../src/shared/abi.ts';
import { trapSignal } from '../../src/kernel/kernel.ts';

describe('the signal a trap is', () => {
  // What each engine says for `unreachable` and for an integer division by zero.
  const illegal = [
    'unreachable', // V8
    'divide by zero',
    'remainder by zero',
    'integer overflow',
    'unreachable executed', // SpiderMonkey
    'integer divide by zero',
    'Unreachable code should not be executed (evaluating \'f()\')', // JavaScriptCore
    'Division by zero (evaluating \'f()\')',
    'Integer overflow',
  ];
  const fault = ['memory access out of bounds', 'index out of bounds', 'Out of bounds memory access (evaluating \'f()\')', 'null function or function signature mismatch'];

  it('is SIGILL for unreachable code and integer division, whichever engine words it', () => {
    for (const message of illegal) assert.equal(trapSignal(message), SIG.ILL, message);
  });

  it('is SIGSEGV for the rest', () => {
    for (const message of fault) assert.equal(trapSignal(message), SIG.SEGV, message);
  });
});
