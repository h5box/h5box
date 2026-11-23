// The page's side of the display's browser capabilities, with a document of the test's own: the screen kept on
// (wake.ts: Screen Wake Lock while a program asks).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ScreenWake } from '../../src/display/wake.ts';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** A document whose navigator.wakeLock answers as `answer` says, and what it was asked. */
function fakeDocument(answer: () => Error | null, opts: { frame?: boolean; policy?: boolean; api?: boolean } = {}) {
  const log: string[] = [];
  let n = 0;
  const sentinels: EventTarget[] = [];
  const wakeLock = {
    async request(type: string) {
      const i = ++n;
      log.push(`request ${type} ${i}`);
      const err = answer();
      if (err) throw err;
      const s = Object.assign(new EventTarget(), {
        released: false,
        async release() {
          if (s.released) return;
          s.released = true;
          log.push(`release ${i}`);
          s.dispatchEvent(new Event('release'));
        },
      });
      sentinels.push(s);
      return s;
    },
  };
  const view: { navigator: object; top?: unknown } = { navigator: opts.api === false ? {} : { wakeLock } };
  view.top = opts.frame ? {} : view;
  const doc = { hidden: false, defaultView: view, ...(opts.policy !== undefined && { featurePolicy: { allowsFeature: (f: string) => (log.push(`allowsFeature ${f}`), opts.policy!) } }) };
  /** The browser lets the lock go (the page hidden). */
  const browserReleases = async () => {
    for (const s of sentinels) await (s as unknown as { release(): Promise<void> }).release();
  };
  return { doc: doc as unknown as Document, log, browserReleases };
}

const notAllowed = (message: string): Error => Object.assign(new Error(message), { name: 'NotAllowedError' });

describe('display on a page: the screen kept on (ScreenWake)', () => {
  it('asks for the lock while a program asks and the page is visible, lets it go when none asks, asks again once shown again', async () => {
    const { doc, log, browserReleases } = fakeDocument(() => null);
    const refused: string[] = [];
    const wake = new ScreenWake(doc, (err, blocked) => refused.push(`${err.name} ${blocked}`));
    wake.want(false);
    await tick();
    assert.deepEqual(log, [], 'nothing asked while no program asks');
    wake.want(true);
    wake.want(true);
    await tick();
    assert.deepEqual(log.splice(0), ['request screen 1'], 'once');
    wake.want(false);
    await tick();
    assert.deepEqual(log.splice(0), ['release 1']);
    // Hidden: the browser lets it go; not asked again while hidden; shown again: asked again.
    wake.want(true);
    await tick();
    (doc as unknown as { hidden: boolean }).hidden = true;
    await browserReleases();
    wake.shown();
    await tick();
    assert.deepEqual(log.splice(0), ['request screen 2', 'release 2']);
    (doc as unknown as { hidden: boolean }).hidden = false;
    wake.shown();
    await tick();
    assert.deepEqual(log.splice(0), ['request screen 3']);
    // No program asks while the request is under way: the lock that comes is let go at once.
    wake.want(false);
    await tick();
    log.splice(0);
    wake.want(true);
    wake.want(false);
    await tick();
    await tick();
    assert.deepEqual(log.splice(0), ['request screen 4', 'release 4']);
    assert.deepEqual(refused, []);
  });

  it('says what the browser refused: a permission (asked again at the next change), a frame\'s policy or no API (never again)', async () => {
    let answer: Error | null = notAllowed('Wake Lock permission request denied');
    const page = fakeDocument(() => answer);
    const refused: string[] = [];
    const wake = new ScreenWake(page.doc, (err, blocked) => refused.push(`${err.name}: ${err.message} ${blocked}`));
    wake.want(true);
    await tick();
    wake.shown();
    await tick();
    assert.deepEqual(refused.splice(0), ['NotAllowedError: Wake Lock permission request denied false', 'NotAllowedError: Wake Lock permission request denied false'], 'top level: a permission');
    answer = null;
    wake.want(false);
    wake.want(true);
    await tick();
    assert.equal(page.log.filter((l) => l.startsWith('request')).length, 3, 'asked again once a program asks again');
    // A frame: Chromium's featurePolicy says; without one, a NotAllowedError in a frame is the policy.
    for (const [opts, blocked] of [[{ frame: true, policy: false }, true], [{ frame: true, policy: true }, false], [{ frame: true }, true]] as const) {
      const f = fakeDocument(() => notAllowed('no'), opts);
      const got: boolean[] = [];
      const w = new ScreenWake(f.doc, (_err, b) => got.push(b));
      w.want(true);
      await tick();
      w.shown();
      await tick();
      assert.deepEqual(got, blocked ? [true] : [false, false], JSON.stringify(opts));
    }
    const none = fakeDocument(() => null, { api: false });
    const got: string[] = [];
    const w = new ScreenWake(none.doc, (err, b) => got.push(`${err.name} ${b}`));
    w.want(true);
    w.shown();
    assert.deepEqual(got, ['NotSupportedError true']);
  });
});
