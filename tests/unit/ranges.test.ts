import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addRange, bridge, cutRange, subtract, totalBytes, within, type Range } from '../../src/kernel/ranges.ts';

const r = (addr: number, len: number): Range => ({ addr, len });

describe('byte ranges', () => {
  it('adds a range, merging with what it overlaps or touches', () => {
    let s = addRange([], 10, 5);
    s = addRange(s, 30, 5);
    assert.deepEqual(s, [r(10, 5), r(30, 5)]);
    assert.deepEqual(addRange(s, 15, 15), [r(10, 25)], 'touching both');
    assert.deepEqual(addRange(s, 0, 2), [r(0, 2), r(10, 5), r(30, 5)]);
    assert.deepEqual(addRange(s, 40, 1), [r(10, 5), r(30, 5), r(40, 1)]);
    assert.deepEqual(addRange(s, 5, 40), [r(5, 40)]);
    assert.deepEqual(addRange(s, 20, 0), s, 'empty');
    assert.deepEqual(s, [r(10, 5), r(30, 5)], 'unchanged');
  });

  it('cuts, subtracts and clips', () => {
    const s = [r(0, 10), r(20, 10)];
    assert.deepEqual(cutRange(s, 5, 20), [r(0, 5), r(25, 5)]);
    assert.deepEqual(cutRange(s, 2, 3), [r(0, 2), r(5, 5), r(20, 10)]);
    assert.deepEqual(subtract(s, [r(0, 10), r(28, 100)]), [r(20, 8)]);
    assert.deepEqual(subtract(s, []), s);
    assert.deepEqual(within(s, 5, 20), [r(5, 5), r(20, 5)]);
    assert.deepEqual(within(s, 10, 10), []);
    assert.equal(totalBytes(s), 20);
  });

  it('bridges gaps up to a size, then the shortest until few enough are left', () => {
    const s = [r(0, 1), r(3, 1), r(10, 1), r(30, 1), r(31, 1)];
    assert.deepEqual(bridge(s, 2, 10), [r(0, 4), r(10, 1), r(30, 2)]);
    assert.deepEqual(bridge(s, 0, 2), [r(0, 11), r(30, 2)], 'the gaps of 2 and 6 go before the one of 19');
    assert.deepEqual(bridge(s, 0, 1), [r(0, 32)]);
    assert.deepEqual(s, [r(0, 1), r(3, 1), r(10, 1), r(30, 1), r(31, 1)], 'unchanged');
  });
});
