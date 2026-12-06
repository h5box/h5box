// Whether and when the serial bar of a frame's document gives the keyboard back once it was answered (src/serial/page.ts
// giveWhen): by what the user did in the document since, in order. Where to the screen says (display-page.test.ts).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { giveWhen, SETTLE, type Seen } from '../../src/serial/page.ts';

const at = (type: Seen['type'], ms: number): Seen => ({ type, at: ms });
const here = { free: true, focused: true, barUp: false };

describe('serial bar: the keyboard back once answered (giveWhen)', () => {
  it('nothing done since: back, or to the bar still up under it (two requests)', () => {
    assert.equal(giveWhen([], here, 0), 'back');
    assert.equal(giveWhen([], { ...here, barUp: true }, 0), 'bar');
  });

  it('a press or a focus in the document since, or an element with the focus: never (the user put it there)', () => {
    assert.equal(giveWhen([at('press', 5)], here, 10), 'never');
    assert.equal(giveWhen([at('focusin', 5)], here, 10), 'never');
    assert.equal(giveWhen([], { ...here, free: false }, 0), 'never');
    assert.equal(giveWhen([at('press', 5)], { ...here, focused: false }, 10), 'never');
  });

  it('the document without the focus (the chooser, another window, the embedding page): once it has it again', () => {
    assert.equal(giveWhen([at('left', 0)], { ...here, focused: false }, 10), 'focus');
    assert.equal(giveWhen([], { ...here, focused: false }, 10), 'focus');
  });

  it('the focus back: SETTLE ms after, unless the press that closed the chooser comes meanwhile', () => {
    const back = [at('left', 0), at('back', 100)];
    assert.equal(giveWhen(back, here, 110), SETTLE - 10);
    assert.equal(giveWhen(back, here, 100 + SETTLE), 'back');
    assert.equal(giveWhen(back, { ...here, barUp: true }, 100 + SETTLE), 'bar');
    assert.equal(giveWhen([...back, at('press', 120)], here, 100 + SETTLE), 'never');
    // The press first, then the focus: never too.
    assert.equal(giveWhen([at('left', 0), at('press', 99), at('back', 100)], here, 100 + SETTLE), 'never');
  });

  it('left and back again: from the last time it came back', () => {
    const twice = [at('left', 0), at('back', 100), at('left', 200), at('back', 1000)];
    assert.equal(giveWhen(twice, here, 1010), SETTLE - 10);
    assert.equal(giveWhen(twice, here, 1000 + SETTLE), 'back');
    // A focus event without a blur before it (a window the document never lost): no wait.
    assert.equal(giveWhen([at('back', 1000)], here, 1000), 'back');
  });

  it('a time from the future is no later than now', () => {
    assert.equal(giveWhen([at('left', 0), at('back', 5000)], here, 1000), SETTLE);
  });
});
