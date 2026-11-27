// The keys an agent's text is typed with (src/display/keys.ts). The display types an agent's printable ASCII key by
// key (display.ts, the text event); a character without a key there would drop the whole text without a word.

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { keyFor, typedKeys, VISIBLE_ASCII } from '../../src/display/keys.ts';

it('every printable ASCII character has a key, so text the display types key by key is never dropped', () => {
  const all = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).join('');
  assert.equal(all.length, 95);
  assert.ok(VISIBLE_ASCII.test(all));
  assert.deepEqual([...all].filter((ch) => !keyFor(ch)), []);
  assert.notEqual(typedKeys(all), null);
  assert.equal(VISIBLE_ASCII.test('a\tb'), false);
  assert.equal(VISIBLE_ASCII.test('报表'), false);
});
