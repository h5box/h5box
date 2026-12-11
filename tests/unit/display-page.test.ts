// The page's side of the display's browser capabilities, with a document of the test's own: the screen kept on
// (wake.ts: Screen Wake Lock while a program asks), drags onto the screen (page-drop.ts).

import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { attachScreen, ScreenKeyboard, withinGesture } from '../../src/display/page.ts';
import type { BrowserHostApi } from '../../src/browser/host.ts';
import { createWebWindows, type WebHost } from '../../src/display/webwin.ts';
import { CAPTURE_MARK, CAPTURE_MARKED, CAPTURE_REQUEST, type CaptureMark, type CaptureRequest } from '../../src/portal/protocol.ts';
import { HOVER_RAISE_MS, listenDrops } from '../../src/display/page-drop.ts';
import type { FromPage, ScreenInit, ScreenWindow, ToPage } from '../../src/display/screen.ts';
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

/** A file system entry as webkitGetAsEntry() gives one: a file, or a directory of entries (`fail`: its reader fails). */
type FakeEntry = { name: string; isFile: boolean; isDirectory: boolean; file?(ok: (f: File) => void): void; createReader?(): { readEntries(ok: (e: FakeEntry[]) => void, bad: (e: Error) => void): void } };
const fileEntry = (f: File): FakeEntry => ({ name: f.name, isFile: true, isDirectory: false, file: (ok) => ok(f) });
function dirEntry(name: string, children: FakeEntry[], fail = false): FakeEntry {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader() {
      // Two batches, then none, as readEntries gives them.
      const batches = [children.slice(0, 1), children.slice(1), []];
      return { readEntries: (ok, bad) => (fail ? bad(Object.assign(new Error('gone'), { name: 'NotFoundError' })) : ok(batches.shift() ?? [])) };
    },
  };
}

/** A drag event of the page's: its DataTransfer of `types`, files and their entries, text; where it is. */
function dragEvent(type: string, data: { types: string[]; files?: File[]; entries?: (FakeEntry | null)[]; text?: string }, x = 10, y = 20) {
  const dataTransfer = {
    types: data.types,
    files: data.files ?? [],
    items: (data.files ?? []).map((_, i) => ({ kind: 'file', webkitGetAsEntry: () => data.entries?.[i] ?? null })),
    dropEffect: 'unset',
    getData: (t: string) => (t === 'text/plain' ? (data.text ?? '') : ''),
  };
  return Object.assign(new Event(type, { cancelable: true }), { dataTransfer, clientX: x, clientY: y });
}

describe('display on a page: drags onto the screen (listenDrops)', () => {
  function screen() {
    const root = new EventTarget() as unknown as HTMLElement;
    // The shadow root the screen is in (the shell's panel is there, beside the screen's element).
    const around = new EventTarget();
    const sent: FromPage[] = [];
    const drops = listenDrops(root, around, (ev) => ({ x: ev.clientX * 2, y: ev.clientY * 2 }), (m) => sent.push(m));
    const fire = (ev: Event) => (root.dispatchEvent(ev), ev);
    const fireAround = (ev: Event) => (around.dispatchEvent(ev), ev);
    return { drops, sent, fire, fireAround };
  }
  const FILES = { types: ['Files'] };

  it('tells the display where a drag of files or text is, once a place; its dropEffect is the display\'s answer; leaves once out of every element', () => {
    const s = screen();
    const { drops, sent, fire } = s;
    const enter = fire(dragEvent('dragenter', FILES));
    assert.equal(enter.defaultPrevented, true);
    assert.equal((enter as unknown as { dataTransfer: DataTransfer }).dataTransfer.dropEffect, 'none', 'none until the program takes it');
    drops.effect = 'copy';
    const over = fire(dragEvent('dragover', FILES));
    assert.equal((over as unknown as { dataTransfer: DataTransfer }).dataTransfer.dropEffect, 'copy');
    fire(dragEvent('dragover', FILES, 11, 20));
    // Into a canvas of the screen and out of the one before: still over the screen.
    fire(dragEvent('dragenter', FILES, 11, 20));
    fire(dragEvent('dragleave', FILES, 11, 20));
    assert.deepEqual(sent.splice(0), [{ type: 'drag', x: 20, y: 40, files: true }, { type: 'drag', x: 22, y: 40, files: true }]);
    fire(dragEvent('dragleave', FILES));
    assert.deepEqual(sent.splice(0), [{ type: 'dragleave' }]);
    assert.equal(drops.effect, 'none');
    fire(dragEvent('dragenter', { types: ['text/plain', 'text/html'] }));
    assert.deepEqual(sent.splice(0), [{ type: 'drag', x: 20, y: 40, files: false }]);
    // Neither files nor text: the page's.
    const other = fire(dragEvent('dragover', { types: ['text/html'] }));
    assert.equal(other.defaultPrevented, false);
    // Over the shell's panel (beside the screen's element): refused, not the browser's to open, the display not told.
    const { fireAround } = s;
    for (const type of ['dragenter', 'dragover', 'drop']) {
      const ev = fireAround(dragEvent(type, FILES)) as unknown as { defaultPrevented: boolean; dataTransfer: DataTransfer };
      assert.deepEqual([ev.defaultPrevented, ev.dataTransfer.dropEffect], [true, 'none'], type);
    }
    assert.equal(fireAround(dragEvent('dragover', { types: ['text/html'] })).defaultPrevented, false);
    assert.deepEqual(sent.splice(0), []);
    drops.off();
    fire(dragEvent('dragenter', FILES));
    assert.deepEqual(sent.splice(0), [], 'nothing once off');
  });

  it('a drag whose end never came is over once the pointer is back on the page; one that was dropped is not (its files are being read)', async () => {
    const { drops, sent, fire } = screen();
    fire(dragEvent('dragenter', FILES));
    drops.effect = 'copy';
    sent.splice(0);
    drops.ended();
    assert.deepEqual(sent.splice(0), [{ type: 'dragleave' }]);
    assert.equal(drops.effect, 'none');
    drops.ended();
    assert.deepEqual(sent.splice(0), [], 'once');
    fire(dragEvent('dragenter', FILES));
    fire(dragEvent('drop', { types: ['Files'], files: [new File([], 'dir')], entries: [dirEntry('dir', [])] }));
    sent.splice(0);
    drops.ended();
    assert.deepEqual(sent.splice(0), [], 'dropped: nothing to end');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(sent.splice(0)[0]?.type, 'drop');
  });

  it("drops files under unique names, a folder with what is in it (an empty directory too), or the text; a folder that cannot be read says so", async () => {
    const { sent, fire } = screen();
    const a = new File(['a'], 'a.txt');
    const a2 = new File(['A'], 'a.txt');
    const x = new File(['x'], 'x.txt');
    const folder = new File([], 'dir');
    const drop = fire(dragEvent('drop', { types: ['Files'], files: [a, folder, a2], entries: [fileEntry(a), dirEntry('dir', [fileEntry(x), dirEntry('e', [])]), null] }, 5, 6));
    assert.equal(drop.defaultPrevented, true, 'never the browser\'s to open');
    await new Promise((r) => setTimeout(r, 10));
    const m = sent.splice(0)[0] as Extract<FromPage, { type: 'drop' }>;
    assert.deepEqual([m.x, m.y, m.text, m.error], [10, 12, null, undefined]);
    assert.deepEqual(m.files.map((f) => [f.path, f.blob === null ? null : (f.blob as File).name]), [['a.txt', 'a.txt'], ['dir', null], ['dir/x.txt', 'x.txt'], ['dir/e', null], ['a (2).txt', 'a.txt']]);
    assert.equal(m.files[4].blob, a2);
    fire(dragEvent('drop', { types: ['text/plain'], text: 'dropped words' }));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sent.splice(0), [{ type: 'drop', x: 20, y: 40, files: [], text: 'dropped words' }]);
    fire(dragEvent('drop', { types: ['Files'], files: [folder], entries: [dirEntry('dir', [], true)] }));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sent.splice(0), [{ type: 'drop', x: 20, y: 40, files: [], text: null, error: 'NotFoundError: gone' }]);
  });

  it("over the desktop's own views the drag is not the display's: files go to the element that takes them (a copy, said at the dragover), nothing else is taken; the display hears it leave, and again when it comes back", () => {
    const root = new EventTarget() as unknown as HTMLElement;
    const sent: FromPage[] = [];
    // What the desktop says of an event: by where it is (x): 100 on, its own; 200 on, a directory of it takes files.
    const zone = { name: 'zone' } as unknown as HTMLElement;
    const log: string[] = [];
    const shell = {
      dropAt: (ev: Event) => ((ev as unknown as { clientX: number }).clientX >= 100 ? { zone: (ev as unknown as { clientX: number }).clientX >= 200 ? zone : null } : null),
      dropOver: (z: HTMLElement | null) => log.push(`over ${z ? 'zone' : 'none'}`),
      dropInto: (z: HTMLElement, data: DataTransfer) => log.push(`into ${z === zone ? 'zone' : '?'} ${data.files.length}`),
    };
    const drops = listenDrops(root, new EventTarget(), (ev) => ({ x: ev.clientX, y: ev.clientY }), (m) => sent.push(m), shell);
    const fire = (type: string, data: Parameters<typeof dragEvent>[1], x: number) => {
      const ev = dragEvent(type, data, x, 5);
      root.dispatchEvent(ev);
      return [ev.defaultPrevented, (ev as unknown as { dataTransfer: DataTransfer }).dataTransfer.dropEffect];
    };
    const FILES = { types: ['Files'], files: [new File(['x'], 'x.txt')] };
    // Over a program's window: the display's, as ever.
    drops.effect = 'copy';
    assert.deepEqual(fire('dragenter', FILES, 10), [true, 'none']);
    assert.deepEqual(sent.splice(0), [{ type: 'drag', x: 10, y: 5, files: true }]);
    // Onto the desktop's own, where nothing takes it: not the display's any more, nor the browser's.
    assert.deepEqual(fire('dragover', FILES, 150), [true, 'none']);
    assert.deepEqual(sent.splice(0), [{ type: 'dragleave' }]);
    // Onto a directory of it: a copy, at once.
    assert.deepEqual(fire('dragover', FILES, 250), [true, 'copy']);
    assert.deepEqual(fire('dragover', FILES, 260), [true, 'copy']);
    assert.deepEqual(sent.splice(0), [], 'the display hears nothing of it there');
    // Text is not taken there.
    assert.deepEqual(fire('dragover', { types: ['text/plain'], text: 't' }, 250), [true, 'none']);
    // Back over a program's window: the display's again.
    assert.deepEqual(fire('dragover', FILES, 20), [true, 'none']);
    assert.deepEqual(sent.splice(0), [{ type: 'drag', x: 20, y: 5, files: true }]);
    assert.deepEqual(log.splice(0), ['over none', 'over none', 'over zone', 'over zone', 'over none', 'over none']);
    // Dropped on the directory: the desktop's, with the event's data; the display is told it left, not of a drop.
    assert.deepEqual(fire('drop', FILES, 250)[0], true);
    assert.deepEqual([log.splice(0), sent.splice(0)], [['over none', 'into zone 1'], [{ type: 'dragleave' }]]);
    // Dropped on the desktop's own where nothing takes it, or text on a directory: nothing, and not the browser's.
    assert.deepEqual(fire('drop', FILES, 150)[0], true);
    assert.deepEqual(fire('drop', { types: ['text/plain'], text: 't' }, 250)[0], true);
    assert.deepEqual([log.splice(0), sent.splice(0)], [['over none', 'over none'], []]);
    // Left while over the desktop's own: no mark stays.
    fire('dragenter', FILES, 250);
    root.dispatchEvent(dragEvent('dragleave', FILES, 250, 5));
    assert.deepEqual([log.splice(0), sent.splice(0)], [['over zone', 'over none'], []]);
    drops.off();
  });

  it('hovering a taskbar button for HOVER_RAISE_MS during an external drag raises that window; leaving or dropping cancels it', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = new EventTarget() as unknown as HTMLElement;
    const around = new EventTarget();
    const raised: number[] = [];
    const drops = listenDrops(root, around, (ev) => ({ x: ev.clientX, y: ev.clientY }), () => {}, undefined, (id) => raised.push(id));
    const tasks = { classList: { contains: (c: string) => c === 'tasks' } };
    const makeBtn = (id: number) => {
      const child = {};
      const btn = { localName: 'button', dataset: { window: String(id) }, parentElement: tasks, contains: (n: unknown) => n === btn || n === child };
      return { btn, child };
    };
    const b7 = makeBtn(7);
    const b9 = makeBtn(9);
    const overBtn = (type: string, path: unknown[], relatedTarget: unknown = null) => {
      const ev = dragEvent(type, FILES);
      Object.defineProperty(ev, 'composedPath', { value: () => path });
      Object.defineProperty(ev, 'relatedTarget', { value: relatedTarget });
      around.dispatchEvent(ev);
      return ev;
    };
    // Hover over button 7: not raised before HOVER_RAISE_MS; moving onto its child does not cancel.
    const e1 = overBtn('dragenter', [b7.btn]);
    assert.equal(e1.defaultPrevented, true);
    t.mock.timers.tick(HOVER_RAISE_MS - 50);
    assert.deepEqual(raised, []);
    overBtn('dragleave', [b7.btn], b7.child);
    overBtn('dragover', [b7.child, b7.btn]);
    t.mock.timers.tick(50);
    assert.deepEqual(raised, [7]);
    // Further dragover on the same button does not raise repeatedly.
    overBtn('dragover', [b7.btn]);
    t.mock.timers.tick(HOVER_RAISE_MS * 2);
    assert.deepEqual(raised, [7]);
    // Switch to button 9, then leave before HOVER_RAISE_MS: cancelled.
    overBtn('dragover', [b9.btn]);
    t.mock.timers.tick(HOVER_RAISE_MS - 100);
    overBtn('dragleave', [b9.btn], null);
    t.mock.timers.tick(200);
    assert.deepEqual(raised, [7]);
    // Hover button 9 and move onto screen before timeout: cancelled.
    overBtn('dragover', [b9.btn]);
    t.mock.timers.tick(HOVER_RAISE_MS - 100);
    root.dispatchEvent(dragEvent('dragenter', FILES));
    t.mock.timers.tick(200);
    assert.deepEqual(raised, [7]);
    // Firefox shadow-DOM quirk: dragenter on child then dragleave with relatedTarget=null does NOT reset the timer.
    overBtn('dragenter', [b9.btn]);
    t.mock.timers.tick(HOVER_RAISE_MS - 100);
    overBtn('dragenter', [b9.child, b9.btn]);
    overBtn('dragleave', [b9.btn], null);
    t.mock.timers.tick(100);
    assert.deepEqual(raised, [7, 9], 'child dragleave with null relatedTarget did not reset hover raise timer');
    // Leaving the button itself (depth back to 1) with relatedTarget=null cancels a pending raise.
    overBtn('dragenter', [b7.btn]);
    t.mock.timers.tick(HOVER_RAISE_MS - 100);
    overBtn('dragleave', [b7.btn], null);
    t.mock.timers.tick(200);
    assert.deepEqual(raised, [7, 9], 'outer dragleave with null relatedTarget cancels raise');
    // Drop cancels pending raise.
    overBtn('dragover', [b7.btn]);
    t.mock.timers.tick(HOVER_RAISE_MS - 50);
    overBtn('drop', [b7.btn]);
    t.mock.timers.tick(200);
    assert.deepEqual(raised, [7, 9]);
    drops.off();
  });
});

describe('display on a page: frame keyboard handoff (ScreenKeyboard)', () => {
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  function setup(initialFocus = false) {
    mock.timers.enable({ apis: ['setTimeout'] });
    const state = { hasFocus: initialFocus, awayLog: [] as boolean[], retakes: 0 };
    const sent: [string, number | undefined][] = [];
    const kb = new ScreenKeyboard(
      () => state.hasFocus,
      (on) => state.awayLog.push(on),
      () => {
        state.retakes++;
        kb.take(() => {
          state.hasFocus = true;
        });
      },
      (is, seq) => sent.push([is, seq]),
    );
    kb.init(!initialFocus);
    state.awayLog.length = 0;
    return { kb, state, sent };
  }

  it('ignores a delayed keyboardTo(page) that arrives after a user click into the screen (does not falsely reply taken)', () => {
    const { kb, state, sent } = setup(true);
    // Embedder took focus: blur reached frame first, MessagePort to('page', 1) is delayed.
    state.hasFocus = false;
    kb.blurred();
    // User clicks into the screen: pointerdown jumps ahead of to('page', 1).
    kb.take(() => {
      state.hasFocus = true;
    });
    assert.equal(kb.away, false);
    // Delayed to('page', 1) arrives while screen already has focus: replies away (so embedder arms) but stays not-away.
    kb.to('page', 1);
    assert.equal(kb.away, false);
    assert.deepEqual(sent.splice(0), [['away', 1]]);
    // Embedder's to('frame', 1) from the click arrives: must NOT reply taken.
    kb.to('frame', 1);
    assert.equal(kb.away, false);
    assert.deepEqual(sent, []);
    // Later embedder takes focus normally and a web window steals it: DOES reply taken with seq 2.
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 2);
    assert.equal(kb.away, true);
    assert.deepEqual(sent.splice(0), [['away', 2]]);
    kb.to('frame', 2);
    assert.deepEqual(sent.splice(0), [['taken', 2]]);
    kb.stop();
  });

  it('re-takes focus if pointerdown ran ahead of an already-queued blur IPC (stale hasFocus === true)', () => {
    const { kb, state, sent } = setup(true);
    // Embedder focused its textarea; frame has not processed blur or to('page', 1) yet.
    // User clicks into screen: hasFocus is still stale true, so DOM focus() is a no-op.
    kb.take(() => {});
    // Queued blur and delayed to('page', 1) now drain before the 0 ms timer.
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 1);
    assert.deepEqual(sent.splice(0), [['away', 1]]);
    // Next task: ScreenKeyboard sees !hasFocus() and re-takes focus cleanly.
    mock.timers.tick(0);
    assert.deepEqual([state.retakes, state.hasFocus, kb.away], [1, true, false]);
    // Matching to('frame', 1) from the re-focus must NOT reply taken.
    kb.to('frame', 1);
    assert.deepEqual(sent, []);
    kb.stop();
  });

  it('does not steal focus back when a real blur happens after a click in an already-focused frame', () => {
    const { kb, state } = setup(true);
    kb.take(() => {});
    // Next tick: document still has focus, so no re-take.
    mock.timers.tick(0);
    assert.equal(state.retakes, 0);
    // Later user clicks embedder: blur is real and must not trigger a re-take.
    state.hasFocus = false;
    kb.blurred();
    mock.timers.tick(10);
    assert.deepEqual([state.retakes, state.hasFocus], [0, false]);
    kb.stop();
  });

  it('still catches webwin focus theft after clicking inside an already-focused frame and moving to embedder', () => {
    const { kb, state, sent } = setup(true);
    // Clicking inside an already-focused frame (e.g. foot -> webwin) does not expect a to('frame') from embedder.
    kb.take(() => {});
    mock.timers.tick(0);
    // User clicks embedder while focus was in a webwin (so frame window does not fire a second blur, only to('page')).
    state.hasFocus = false;
    kb.to('page', 3);
    assert.equal(kb.away, true);
    assert.deepEqual(sent.splice(0), [['away', 3]]);
    // Another webwin steals focus: must reply taken with seq 3.
    kb.to('frame', 3);
    assert.deepEqual(sent.splice(0), [['taken', 3]]);
    assert.equal(kb.giveBack(), true);
    assert.deepEqual(sent.splice(0), [['taken', 3]]);
    kb.stop();
  });

  it('a real blur ahead of the 0 ms re-take (the user went to the embedder): the next page is away, its frame taken', () => {
    const { kb, state, sent } = setup(false);
    state.hasFocus = true;
    // A press on a shell button: its focusin, then the take; the embedder's 'frame' for it.
    kb.entered();
    kb.take(() => {});
    kb.to('frame', 4);
    // The user goes to the embedder's input before the re-take's task runs: it takes the focus back.
    state.hasFocus = false;
    kb.blurred();
    mock.timers.tick(0);
    assert.deepEqual([state.retakes, state.hasFocus], [1, true]);
    // The input's 'page' after the 'frame' since the press: away, and a page of the box's that takes it is taken.
    kb.to('page', 5);
    assert.deepEqual([kb.away, sent.splice(0)], [true, [['away', 5]]]);
    kb.to('frame', 5);
    assert.deepEqual(sent.splice(0), [['taken', 5]]);
    kb.stop();
  });

  it('a page after the frame since the press: the re-take still to come is dropped', () => {
    const { kb, state, sent } = setup(false);
    state.hasFocus = true;
    kb.entered();
    kb.take(() => {});
    kb.to('frame', 4);
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 5);
    assert.deepEqual([kb.away, sent.splice(0)], [true, [['away', 5]]]);
    mock.timers.tick(0);
    assert.equal(state.retakes, 0);
    kb.to('frame', 5);
    assert.deepEqual(sent.splice(0), [['taken', 5]]);
    kb.stop();
  });

  it('handles a shell button click (entered) ahead of a delayed to(page) without replying taken', () => {
    const { kb, state, sent } = setup(true);
    state.hasFocus = false;
    kb.blurred();
    // User clicks a shell button inside the frame before to('page', 1) arrives.
    state.hasFocus = true;
    kb.entered();
    kb.to('page', 1);
    assert.equal(kb.away, false);
    assert.deepEqual(sent.splice(0), [['away', 1]]);
    kb.to('frame', 1);
    assert.deepEqual(sent, []);
    kb.stop();
  });

  it('transitions to away=true on trailing window.blur when to(page) arrived ahead of blur', () => {
    const { kb, state, sent } = setup(false);
    // Initial click into frame from unfocused state (embedder never sent to('frame')).
    kb.take(() => {
      state.hasFocus = true;
    });
    assert.equal(kb.away, false);
    // Later user moves to embedder: to('page', 4) beats window.blur while hasFocus is still stale true.
    kb.to('page', 4);
    assert.equal(kb.away, false);
    assert.deepEqual(sent.splice(0), [['away', 4]]);
    // Trailing window.blur drops focus: deferred 'page' now takes effect so webwin theft is caught.
    state.hasFocus = false;
    kb.blurred();
    assert.equal(kb.away, true);
    kb.to('frame', 4);
    assert.deepEqual(sent.splice(0), [['taken', 4]]);
    kb.stop();
  });

  it("the keyboard comes from the embedder's page to the frame's own element (the serial bar) stays there: not taken, still away", () => {
    const { kb, state, sent } = setup(false);
    kb.to('page', 1);
    assert.deepEqual(sent.splice(0), [['away', 1]]);
    // The bar took it (its focus(), or Shift+Tab back into the frame): the embedder's word of it comes after.
    state.hasFocus = true;
    kb.outside(true);
    kb.to('frame', 1);
    assert.deepEqual(sent, []);
    // Still away: web windows' pages may not take it from the bar.
    assert.equal(kb.away, true);
    // The bar answered: the embedder's element again, then a page of the box's takes it: taken, as before.
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 2);
    assert.deepEqual(sent.splice(0), [['away', 2]]);
    state.hasFocus = true;
    kb.to('frame', 2);
    assert.deepEqual(sent.splice(0), [['taken', 2]]);
    kb.stop();
  });

  it("the frame's own elements give the keyboard back where it was before they had it: the screen, or the embedder's page if the user went there meanwhile", () => {
    const { kb, state, sent } = setup(true);
    kb.entered();
    // From the screen: the bar takes it, gives it back.
    kb.outside(true);
    assert.equal(kb.away, true);
    assert.equal(kb.back(), 'screen');
    // From the embedder's page (its #ask): back there.
    kb.entered();
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 1);
    state.hasFocus = true;
    kb.outside(true);
    kb.to('frame', 1);
    assert.equal(kb.back(), 'page');
    // From the screen, the user leaves the browser's window and comes back to the bar: the screen still.
    kb.entered();
    kb.outside(true);
    state.hasFocus = false;
    kb.blurred();
    state.hasFocus = true;
    kb.outside(true);
    assert.equal(kb.back(), 'screen');
    // The bar comes while the user is in another window, the keyboard last in the screen: they come back to the bar.
    kb.entered();
    state.hasFocus = false;
    kb.blurred();
    kb.outside(true);
    state.hasFocus = true;
    kb.outside(true);
    assert.equal(kb.back(), 'screen');
    // From the screen, the user goes to the embedder's page and back to the bar: the page.
    kb.entered();
    kb.outside(true);
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 2);
    state.hasFocus = true;
    kb.outside(true);
    kb.to('frame', 2);
    assert.equal(kb.back(), 'page');
    // From the page, the user presses the screen and then the bar's button: the screen.
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 3);
    state.hasFocus = true;
    kb.outside(true);
    kb.to('frame', 3);
    kb.entered();
    kb.outside(true);
    assert.equal(kb.back(), 'screen');
    // Two bars, one over the other, from the screen: the one under has it after the first, then back to the screen.
    kb.entered();
    kb.outside(true);
    kb.outside(true);
    kb.outside(true);
    assert.equal(kb.back(), 'screen');
    // The bar from the embedder's page, then a web window's page in the screen takes it: not the bar's, taken as before.
    state.hasFocus = false;
    kb.blurred();
    sent.length = 0;
    kb.to('page', 4);
    state.hasFocus = true;
    kb.outside(true);
    kb.inner();
    kb.to('frame', 4);
    assert.deepEqual(sent, [['away', 4], ['taken', 4]]);
    kb.stop();
  });
});

// The words come in the order they were sent, not the order the user acted in: the screen's press may be handled long
// after it was made (its document busy), the embedder's word of a later click before or after it. Both sides' clocks
// are performance.now() of their own document: the embedder's is 60 ms ahead of the screen's here (F = E - 60).
describe('display on a page: frame keyboard handoff by the user\'s order (ScreenKeyboard, clocks)', () => {
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  function setup() {
    mock.timers.enable({ apis: ['setTimeout'] });
    const state = { hasFocus: true, now: 0, retakes: 0 };
    const sent: [string, number | undefined][] = [];
    const kb = new ScreenKeyboard(
      () => state.hasFocus,
      () => {},
      () => {
        state.retakes++;
        kb.take(() => {
          state.hasFocus = true;
        });
      },
      (is, seq) => sent.push([is, seq]),
      () => state.now,
    );
    kb.init(false);
    /** A word the embedder sent at `sent` (its clock; so the screen's now less AHEAD, give or take the delay) of a gesture at `at`. */
    const word = (where: 'page' | 'frame', seq: number, at: number | undefined, sentAt = at ?? 0) => kb.to(where, seq, { ...(at === undefined ? {} : { at }), now: sentAt });
    /** The word's own delay: it comes at screen time `state.now`, `sent` (embedder clock) is when it was sent. */
    const settle = () => {
      // One word that came at once, from which the clocks are known.
      state.now = 10;
      word('page', 1, 70);
      sent.splice(0);
    };
    return { kb, state, sent, word, settle };
  }

  it('the user pressed the screen, then went to the embedder\'s input while the screen\'s document was busy: the re-take is dropped', () => {
    const { kb, state, sent, word, settle } = setup();
    settle();
    // The press at 100 (screen clock) is handled at 500; the click into the input at 190 (embedder clock, 130 here) came to the page at once.
    state.now = 500;
    kb.pressed(100);
    kb.take(() => {});
    state.hasFocus = false;
    kb.blurred();
    word('page', 2, 190, 191);
    assert.deepEqual([kb.away, sent.splice(0)], [true, [['away', 2]]]);
    mock.timers.tick(0);
    assert.deepEqual([state.retakes, state.hasFocus], [0, false]);
    kb.stop();
  });

  it('the same, the re-take ahead of the word: the keyboard is the embedder\'s once the word comes, and what then enters the frame is taken', () => {
    const { kb, state, sent, word, settle } = setup();
    settle();
    state.now = 500;
    kb.pressed(100);
    kb.take(() => {});
    state.hasFocus = false;
    kb.blurred();
    mock.timers.tick(0);
    assert.deepEqual([state.retakes, state.hasFocus, kb.away], [1, true, false]);
    word('page', 2, 190, 191);
    assert.deepEqual([kb.away, sent.splice(0)], [true, [['away', 2]]]);
    // The re-take's focus reaches the embedder as the keyboard entering the frame: the screen did not take it since.
    kb.to('frame', 2, { now: 192 });
    assert.deepEqual(sent.splice(0), [['taken', 2]]);
    kb.stop();
  });

  it('the click into the input before the press (its word late): the screen\'s press is the last, the re-take is made and kept', () => {
    const { kb, state, sent, word, settle } = setup();
    settle();
    // The click at 150 (embedder clock: 90 here), the press at 120 (screen clock), handled at once; the word of the click comes after.
    state.now = 130;
    kb.pressed(120);
    kb.take(() => {});
    state.hasFocus = false;
    kb.blurred();
    word('page', 2, 150, 151);
    assert.deepEqual(sent.splice(0), [['away', 2]]);
    mock.timers.tick(0);
    assert.deepEqual([state.retakes, state.hasFocus, kb.away], [1, true, false]);
    kb.to('frame', 2, { now: 152 });
    assert.deepEqual(sent, []);
    kb.stop();
  });

  it("the same click's word late after the serial bar took the keyboard from the screen: not where the user went, the bar gives it back to the screen", () => {
    const { kb, state, sent, word, settle } = setup();
    settle();
    // The click at 150 (embedder clock: 90 here), the press at 120 (screen clock): the screen takes it, then the bar.
    state.now = 130;
    kb.pressed(120);
    kb.take(() => {});
    kb.outside(true);
    // The word of the click, from before the press, comes now (the screen is answering 'away' for it, pagePending).
    word('page', 2, 150, 151);
    assert.deepEqual(sent.splice(0), [['away', 2]]);
    assert.equal(kb.back(), 'screen');
    kb.stop();
  });

  it('words that were late are no later than they were sent: the clocks come from the least delay', () => {
    const { kb, state, sent, word, settle } = setup();
    settle();
    // The press at 100 is handled at 500, where the words of 190 and (the user back on the screen's page again and out of it) 400 come together.
    state.now = 500;
    kb.pressed(100);
    kb.take(() => {});
    state.hasFocus = false;
    kb.blurred();
    word('page', 2, 190, 191);
    word('page', 3, 400, 401);
    sent.splice(0);
    mock.timers.tick(0);
    assert.equal(state.retakes, 0);
    // Then the user presses the screen again (at 600): after both, the screen's.
    kb.pressed(600);
    state.now = 601;
    kb.take(() => {
      state.hasFocus = true;
    });
    assert.deepEqual([kb.away, state.hasFocus], [false, true]);
    kb.to('frame', 3, { now: 402 });
    assert.deepEqual(sent, []);
    kb.stop();
  });

  it('a word of an embedder that sends no clock: the words\' order decides, as before', () => {
    const { kb, state, sent } = setup();
    state.now = 500;
    kb.pressed(100);
    kb.take(() => {});
    state.hasFocus = false;
    kb.blurred();
    kb.to('page', 2);
    assert.deepEqual(sent.splice(0), [['away', 2]]);
    mock.timers.tick(0);
    assert.deepEqual([state.retakes, state.hasFocus], [1, true]);
    kb.to('frame', 2);
    assert.deepEqual(sent, []);
    kb.stop();
  });

  it('a word with its time but no earlier word to set the clocks by comes with its own: the one gesture it tells of', () => {
    const { kb, state, sent, word } = setup();
    // No settle(): the first word is this one, which came 300 late (sent at 191, here at 500): the user's gesture is no later than it came.
    state.now = 500;
    kb.pressed(100);
    kb.take(() => {});
    state.hasFocus = false;
    kb.blurred();
    word('page', 2, 190, 191);
    // 190 + (500 - 191) = 499 > 100: after the press, as late as it can be taken to be.
    assert.deepEqual(sent.splice(0), [['away', 2]]);
    mock.timers.tick(0);
    assert.equal(state.retakes, 0);
    kb.stop();
  });

  it('a press time that is from the future, or before the document: no later than now, and not before the last', () => {
    const { kb, state, sent, word, settle } = setup();
    settle();
    state.now = 200;
    kb.pressed(1e12);
    kb.pressed(50);
    kb.take(() => {});
    state.hasFocus = false;
    kb.blurred();
    // The word of 190 (130 here) is before the press at 200 (not 1e12, nor 50): not left.
    word('page', 2, 190, 191);
    sent.splice(0);
    mock.timers.tick(0);
    assert.equal(state.retakes, 1);
    kb.stop();
  });
});

describe('display on a page: gesture window for fullscreen and pointer lock (withinGesture)', () => {
  it('follows navigator.userActivation up to 5 s for presses on the screen, and falls back to 1 s without it', () => {
    // With navigator.userActivation: honors isActive up to 5 s (all three browsers keep transient activation for 5 s).
    assert.equal(withinGesture(1000, 1100, { isActive: true }), true);
    assert.equal(withinGesture(1000, 2500, { isActive: true }), true);
    assert.equal(withinGesture(1000, 5800, { isActive: true }), true);
    assert.equal(withinGesture(1000, 6000, { isActive: true }), false);
    assert.equal(withinGesture(1000, 1100, { isActive: false }), false);
    // A press elsewhere on the page (never on the screen) must not grant even if document activation is active.
    assert.equal(withinGesture(-Infinity, 1100, { isActive: true }), false);
    // Without navigator.userActivation: keeps the 1 s GESTURE_MS fallback.
    assert.equal(withinGesture(1000, 1999, undefined), true);
    assert.equal(withinGesture(1000, 2000, undefined), false);
    assert.equal(withinGesture(1000, 1999, null), true);
    assert.equal(withinGesture(1000, 2000, null), false);
  });

  it('refuses immediate fullscreen once focus moved elsewhere on the page after a screen press, and grants on the next screen press', async () => {
    await onFakeScreen(undefined, async (t) => {
      // 1. User presses on the screen -> screen has focus and records pressed timestamp.
      t.press();
      assert.equal(t.focus.active, t.root, 'screen took focus on press');

      // 2. User moves focus elsewhere on the page (e.g. embedder input), renewing page userActivation.isActive.
      t.focus.active = null;
      t.activation.isActive = true;

      // 3. Within 5 s, program requests fullscreen -> MUST NOT grant while focus is outside the screen.
      await t.send({ type: 'fullscreen', on: true });
      assert.deepEqual(t.fs, [], 'must not requestFullscreen while screen is unfocused even if userActivation.isActive is true');

      // 4. User presses the screen again -> pending fullscreen request is granted in that press.
      t.press();
      await tick();
      assert.equal(t.fs.length, 1, 'next press on the screen grants the pending fullscreen request');

      // 5. Leaving fullscreen and requesting again while screen stays focused grants immediately.
      await t.send({ type: 'fullscreen', on: false });
      assert.equal(t.focus.fullscreen, null);
      t.press();
      await t.send({ type: 'fullscreen', on: true });
      assert.equal(t.fs.length, 2, 'focused screen within transient activation grants immediately');
    });
  });

  it('in a frame, refuses fullscreen once the embedder said the user went to its page after a screen press, and grants on the next screen press', async () => {
    const told: [string, number | undefined][] = [];
    await onFakeScreen((is, seq) => told.push([is, seq]), async (t) => {
      t.press();
      t.screen.keyboardTo('frame', 1);
      await new Promise((r) => setTimeout(r, 5));
      // The user goes to an input of the embedder's page: the frame's document loses the focus, its shadow root still
      // has the screen as its active element.
      t.blurWindow();
      t.screen.keyboardTo('page', 2);
      assert.deepEqual(told, [['away', 2]]);
      assert.equal(t.focus.active, t.root);

      await t.send({ type: 'fullscreen', on: true });
      assert.deepEqual(t.fs, [], "no fullscreen after the embedder's 'page', within the press's activation");

      t.press();
      await tick();
      assert.equal(t.fs.length, 1, 'the next press on the screen grants it');
    });
  });
});

/**
 * attachScreen({ shell: false, clipboard: false, drop: false }) on a minimal document (in a frame, with `embedder`) for
 * `run`, the globals put back after: `focus` is where the keyboard is (the shadow root's active element, the document's
 * focus) and the fullscreen element, `fs` what requestFullscreen was asked.
 */
async function onFakeScreen(
  embedder: ((is: 'away' | 'taken', seq?: number) => void) | undefined,
  run: (t: {
    screen: Awaited<ReturnType<typeof attachScreen>>;
    root: EventTarget;
    press(): void;
    send(msg: ToPage): Promise<void>;
    blurWindow(): void;
    activation: { isActive: boolean };
    focus: { active: unknown; doc: boolean; fullscreen: unknown };
    fs: unknown[];
  }) => Promise<void>,
): Promise<void> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (name: string, value: unknown) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  const fs: unknown[] = [];
  const focus = { active: null as unknown, doc: true, fullscreen: null as unknown };
  const view = Object.assign(new EventTarget(), { focus() {}, navigator: {} });
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    fullscreenEnabled: true,
    activeElement: null as unknown,
    body: null as unknown,
    defaultView: view,
    hasFocus: () => focus.doc,
    exitPointerLock() {},
    exitFullscreen: async () => {
      focus.fullscreen = null;
    },
    createElement() {
      const el = Object.assign(new EventTarget(), {
        className: '',
        tabIndex: 0,
        clientWidth: 800,
        clientHeight: 600,
        isConnected: true,
        ownerDocument: doc,
        style: {},
        classList: { toggle() {} },
        shadowRoot: null as unknown,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
        getRootNode: () => doc,
        setPointerCapture() {},
        append() {},
        remove() {},
        blur() {
          if (focus.active === el) focus.active = null;
        },
        focus() {
          focus.active = el;
          focus.doc = true;
        },
        attachShadow() {
          const shadow = Object.assign(new EventTarget(), {
            host: el,
            adoptedStyleSheets: [] as unknown[],
            pointerLockElement: null,
            append() {},
          });
          Object.defineProperty(shadow, 'activeElement', { get: () => focus.active, configurable: true });
          el.shadowRoot = shadow;
          return shadow;
        },
        async requestFullscreen(opts?: unknown) {
          fs.push(opts ?? null);
          focus.fullscreen = el;
        },
      });
      return el;
    },
  });
  Object.defineProperty(doc, 'fullscreenElement', { get: () => focus.fullscreen, configurable: true });
  const activation = { isActive: true };
  setGlobal('document', doc);
  setGlobal('navigator', { userActivation: activation });
  setGlobal('devicePixelRatio', 1);
  setGlobal('CSSStyleSheet', class { replaceSync() {} });
  setGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  setGlobal('matchMedia', () => new EventTarget());
  setGlobal('HTMLButtonElement', class {});
  setGlobal('HTMLIFrameElement', class {});
  setGlobal('HTMLElement', class {});

  const ports: { page: MessagePort | null; painter: MessagePort | null } = { page: null, painter: null };
  const container = { append() {} } as unknown as Element;
  const worker = {
    onmessage: null as ((ev: MessageEvent) => void) | null,
    onerror: null as ((ev: Event) => void) | null,
    postMessage(msg: { type: string; port?: MessagePort }) {
      if (msg.type === 'start' && msg.port) ports.painter = msg.port;
      queueMicrotask(() => worker.onmessage?.({ data: { type: 'ready' } } as MessageEvent));
    },
    terminate() {},
  } as unknown as Worker;

  let screen: Awaited<ReturnType<typeof attachScreen>> | null = null;
  try {
    screen = await attachScreen(
      container,
      async (op, arg) => {
        if (op === 'attach') ports.page = (arg as ScreenInit).page;
        return { width: 800, height: 600, scale: 1 };
      },
      () => worker,
      { shell: false, clipboard: false, drop: false },
      embedder,
    );
    assert.ok(ports.page, 'attach gave the display port');
    const root = (screen as unknown as { root: EventTarget }).root;
    await run({
      screen,
      root,
      press: () => {
        const ev = Object.assign(new Event('pointerdown', { cancelable: true }), {
          isPrimary: true,
          pointerId: 1,
          button: 0,
          buttons: 1,
          clientX: 100,
          clientY: 100,
        });
        root.dispatchEvent(ev);
      },
      send: async (msg) => {
        ports.page!.postMessage(msg);
        await new Promise((r) => setTimeout(r, 15));
      },
      blurWindow: () => {
        focus.doc = false;
        view.dispatchEvent(new Event('blur'));
      },
      activation,
      focus,
      fs,
    });
  } finally {
    screen?.remove();
    ports.page?.close();
    ports.painter?.close();
    for (const [name, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, name, desc);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

describe('web windows: capture readiness and cancellation (webwin.ts)', () => {
  function setupWebWin(opts: { away?: boolean; focused?: () => boolean; userActivation?: { isActive: boolean }; hostTab?: string; browserHost?: () => Promise<BrowserHostApi> } = {}) {
    const saved = new Map<string, PropertyDescriptor | undefined>();
    const setGlobal = (name: string, value: unknown) => {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    };
    setGlobal('CSSStyleSheet', class { replaceSync() {} });
    setGlobal('Element', class {});
    const rgbaOut = new Uint8Array(4 * 4 * 4).fill(0x42);
    let bitmapsClosed = 0;
    setGlobal('createImageBitmap', async () => ({ width: 4, height: 4, close: () => void bitmapsClosed++ }));

    const marks: CaptureMark[] = [];
    const requests: { req: CaptureRequest; port: MessagePort }[] = [];
    const worker = {
      postMessage(req: CaptureRequest, transfer?: Transferable[]) {
        requests.push({ req, port: transfer?.[0] as MessagePort });
      },
    };
    const msgListeners = new Set<EventListenerOrEventListenerObject>();
    const rawView = new EventTarget();
    const origAdd = rawView.addEventListener.bind(rawView);
    const origRemove = rawView.removeEventListener.bind(rawView);
    const view = Object.assign(rawView, {
      location: { origin: 'http://box.test' },
      navigator: { serviceWorker: { controller: worker }, ...(opts.userActivation ? { userActivation: opts.userActivation } : {}) },
      addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
        if (type === 'message' && listener) msgListeners.add(listener);
        return origAdd(type, listener, options);
      },
      removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
        if (type === 'message' && listener) msgListeners.delete(listener);
        return origRemove(type, listener, options);
      },
    });
    const iframes: Array<EventTarget & { style: Record<string, string>; src: string; contentWindow: { postMessage(m: CaptureMark, origin: string): void }; remove(): void }> = [];
    const makeEl = (tag: string) => {
      const el = Object.assign(new EventTarget(), {
        tag,
        className: '',
        style: {} as Record<string, string>,
        parentNode: null as unknown,
        classList: { toggle() {}, contains: () => false },
        contains: () => false,
        append(child: { parentNode?: unknown }) {
          child.parentNode = el;
        },
        remove() {
          el.parentNode = null;
        },
        focus() {},
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
        ...(tag === 'iframe'
          ? {
              src: '',
              referrerPolicy: '',
              tabIndex: 0,
              title: '',
              contentDocument: null,
              contentWindow: {
                postMessage(m: CaptureMark) {
                  marks.push(m);
                },
              },
            }
          : {}),
        ...(tag === 'canvas'
          ? {
              width: 0,
              height: 0,
              getContext: () => ({
                drawImage() {},
                getImageData: () => ({ data: new Uint8ClampedArray(rgbaOut) }),
              }),
            }
          : {}),
      });
      if (tag === 'iframe') iframes.push(el as unknown as (typeof iframes)[number]);
      return el;
    };
    const doc = {
      baseURI: 'http://box.test/',
      defaultView: view,
      hasFocus: () => true,
      createElement: makeEl,
    };
    const screen = Object.assign(new EventTarget(), { ownerDocument: doc });
    const shadow = Object.assign(new EventTarget(), { host: {}, activeElement: null as unknown });
    const box = makeEl('div');
    const sent: FromPage[] = [];
    let focusScreenCalls = 0;
    const host: WebHost = {
      screen: screen as unknown as HTMLElement,
      shadow: shadow as unknown as ShadowRoot,
      box: () => box as unknown as HTMLElement,
      call: async () => undefined,
      send: (m) => sent.push(m),
      leave: () => {},
      where: () => ({ x: 0, y: 0 }),
      scale: () => 1,
      focused: opts.focused ?? (() => true),
      focusScreen: () => {
        focusScreenCalls++;
        shadow.activeElement = screen;
      },
      away: () => opts.away === true,
      giveBack: () => {},
      pressing: () => false,
      relayout: () => {},
      ...(opts.browserHost ? { browserHost: opts.browserHost } : {}),
    };
    const webwin = createWebWindows(host);
    const win: ScreenWindow = {
      id: 2,
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      hidden: false,
      frame: null,
      surfaces: [],
      web: { app: 'red.desktop', url: 'http://box.test/__portal__/b1/8080/red.html', ...(opts.hostTab ? { hostTab: opts.hostTab } : {}) },
      info: { id: 2, pid: 0, title: 'Red', appId: '', kind: 'web', x: 0, y: 0, width: 100, height: 100, state: 'normal', focused: false, decorated: true, resizable: true },
    };
    webwin.layout([win]);
    const cleanup = () => {
      webwin.remove();
      for (const r of requests) r.port.close();
      for (const [name, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, name, desc);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    };
    return {
      webwin,
      win,
      view,
      doc,
      shadow,
      sent,
      getFocusScreenCalls: () => focusScreenCalls,
      iframes,
      marks,
      requests,
      rgbaOut,
      makeEl,
      messageListenerCount: () => msgListeners.size,
      getBitmapsClosed: () => bitmapsClosed,
      cleanup,
    };
  }

  it('waits for an initially hidden loading iframe to finish load before posting CAPTURE_MARK and captures RGBA', async () => {
    const s = setupWebWin({ away: true });
    try {
      const [iframe] = s.iframes;
      assert.equal(iframe.style.display, 'none', 'hidden while loading away');
      const capturing = s.webwin.capture(2, 4, 4);
      await tick();
      assert.equal(s.marks.length, 0, 'does not send CAPTURE_MARK before load finishes');
      iframe.dispatchEvent(new Event('load'));
      await tick();
      assert.equal(iframe.style.display, '', 'made visible on load before capture');
      assert.equal(s.marks.length, 1);
      assert.equal(s.marks[0].type, CAPTURE_MARK);
      // Document confirms its mark.
      s.view.dispatchEvent(Object.assign(new Event('message'), { source: iframe.contentWindow, data: { type: CAPTURE_MARKED, mark: s.marks[0].mark } }));
      await tick();
      assert.equal(s.requests.length, 1);
      assert.equal(s.requests[0].req.type, CAPTURE_REQUEST);
      s.requests[0].port.postMessage({ type: 'captured', blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), missing: 0 });
      const got = await capturing;
      assert.deepEqual(got, s.rgbaOut);
      assert.equal(s.getBitmapsClosed(), 1);
    } finally {
      s.cleanup();
    }
  });

  it('resolves null promptly when the web window closes while capture is waiting for load', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const s = setupWebWin({ away: true });
    try {
      let settled = false;
      let got: unknown = 'pending';
      const capturing = s.webwin.capture(2, 4, 4).then((v) => ((settled = true), (got = v)));
      await tick();
      assert.equal(settled, false, 'still waiting for load before close');
      s.webwin.layout([]);
      await tick();
      assert.equal(settled, true, 'must settle promptly on window close without waiting for timeout');
      assert.equal(got, null);
      await capturing;
      assert.deepEqual(s.marks, []);
    } finally {
      s.cleanup();
    }
  });

  it('sends cancel on the capture reply port when CAPTURE_REQUEST times out', async (t) => {
    const s = setupWebWin();
    const origNow = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => 1000, configurable: true, writable: true });
    try {
      const [iframe] = s.iframes;
      iframe.dispatchEvent(new Event('load'));
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let settled = false;
      const capturing = s.webwin.capture(2, 4, 4).then((v) => ((settled = true), v));
      await tick();
      s.view.dispatchEvent(Object.assign(new Event('message'), { source: iframe.contentWindow, data: { type: CAPTURE_MARKED, mark: s.marks[0].mark } }));
      await tick();
      assert.equal(s.requests.length, 1);
      const seen: unknown[] = [];
      s.requests[0].port.onmessage = (ev: MessageEvent) => seen.push(ev.data);
      t.mock.timers.tick(9_999);
      await tick();
      assert.equal(settled, false, 'still waiting before timeout');
      t.mock.timers.tick(1);
      assert.equal(await capturing, null);
      await tick();
      assert.deepEqual(seen, [{ type: 'cancel' }]);
    } finally {
      Object.defineProperty(performance, 'now', { value: origNow, configurable: true, writable: true });
      s.cleanup();
    }
  });

  it('aborts in-flight CAPTURE_MARK and CAPTURE_REQUEST promptly on close, crashAll, and remove', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const origNow = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => 1000, configurable: true, writable: true });
    try {
      for (const mode of ['layout', 'crashAll', 'remove'] as const) {
        const teardown = (s: ReturnType<typeof setupWebWin>) => {
          if (mode === 'layout') s.webwin.layout([]);
          else if (mode === 'crashAll') s.webwin.crashAll();
          else s.webwin.remove();
        };

        // Stage 1: in-flight CAPTURE_MARK.
        const s1 = setupWebWin();
        try {
          s1.iframes[0].dispatchEvent(new Event('load'));
          let settled = false;
          let got: unknown = 'pending';
          const cap = s1.webwin.capture(2, 4, 4).then((v) => ((settled = true), (got = v)));
          await tick();
          assert.equal(s1.marks.length, 1, `${mode}: mark sent`);
          assert.equal(s1.messageListenerCount(), 1, `${mode}: message listener active`);
          assert.equal(settled, false);
          teardown(s1);
          await tick();
          assert.equal(settled, true, `${mode}: CAPTURE_MARK settles promptly`);
          assert.equal(got, null);
          assert.equal(s1.messageListenerCount(), 0, `${mode}: message listener removed`);
          await cap;
        } finally {
          s1.cleanup();
        }

        // Stage 2: in-flight CAPTURE_REQUEST.
        const s2 = setupWebWin();
        try {
          const [iframe] = s2.iframes;
          iframe.dispatchEvent(new Event('load'));
          let settled = false;
          let got: unknown = 'pending';
          const cap = s2.webwin.capture(2, 4, 4).then((v) => ((settled = true), (got = v)));
          await tick();
          s2.view.dispatchEvent(Object.assign(new Event('message'), { source: iframe.contentWindow, data: { type: CAPTURE_MARKED, mark: s2.marks[0].mark } }));
          await tick();
          assert.equal(s2.requests.length, 1, `${mode}: CAPTURE_REQUEST sent`);
          const seen: unknown[] = [];
          s2.requests[0].port.onmessage = (ev: MessageEvent) => seen.push(ev.data);
          assert.equal(settled, false);
          teardown(s2);
          await tick();
          assert.equal(settled, true, `${mode}: CAPTURE_REQUEST settles promptly`);
          assert.equal(got, null);
          assert.deepEqual(seen, [{ type: 'cancel' }], `${mode}: cancel posted to capture reply port`);
          await cap;
        } finally {
          s2.cleanup();
        }
      }
    } finally {
      Object.defineProperty(performance, 'now', { value: origNow, configurable: true, writable: true });
    }
  });

  it('shares a single timeout budget between initial load and host.captureTabRgba for hostTab windows', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let fakeNow = 1000;
    const origNow = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => fakeNow, configurable: true, writable: true });
    try {
      // Case A: load exhausts the full 10 s budget -> returns null immediately without calling captureTabRgba.
      const callsA: Array<{ tabId: string; w: number; h: number; timeoutMs?: number; signal?: AbortSignal }> = [];
      let appFrameA: EventTarget | null = null;
      const sA = setupWebWin({
        hostTab: 'app-tab-1',
        browserHost: async () =>
          ({
            attachAppWindow: (_tabId: string, _id: number, el: { append(c: unknown): void }) => {
              const f = sA.makeEl('iframe');
              el.append(f);
              appFrameA = f;
              return f as unknown as HTMLIFrameElement;
            },
            syncAppWindow() {},
            detachAppWindow() {},
            captureTabRgba: async (tabId: string, w: number, h: number, timeoutMs?: number, signal?: AbortSignal) => {
              callsA.push({ tabId, w, h, timeoutMs, signal });
              return { rgba: sA.rgbaOut, width: w, height: h };
            },
          }) as unknown as BrowserHostApi,
      });
      try {
        await tick();
        assert.ok(appFrameA, 'app iframe attached');
        let settled = false;
        let got: unknown = 'pending';
        const cap = sA.webwin.capture(2, 4, 4).then((v) => ((settled = true), (got = v)));
        await tick();
        assert.equal(settled, false);
        fakeNow += 10_000;
        t.mock.timers.tick(10_000);
        await tick();
        assert.equal(settled, true, 'returns null once load budget is exhausted');
        assert.equal(got, null);
        assert.equal(callsA.length, 0, 'must not start a second timeout inside host.captureTabRgba');
        await cap;
      } finally {
        sA.cleanup();
      }

      // Case B: load finishes after 3.5 s -> passes remaining 6.5 s budget and AbortSignal to captureTabRgba.
      const callsB: Array<{ tabId: string; w: number; h: number; timeoutMs?: number; signal?: AbortSignal }> = [];
      let appFrameB: EventTarget | null = null;
      let resolveHostCap!: (v: { rgba: Uint8Array; width: number; height: number } | null) => void;
      const sB = setupWebWin({
        hostTab: 'app-tab-2',
        browserHost: async () =>
          ({
            attachAppWindow: (_tabId: string, _id: number, el: { append(c: unknown): void }) => {
              const f = sB.makeEl('iframe');
              el.append(f);
              appFrameB = f;
              return f as unknown as HTMLIFrameElement;
            },
            syncAppWindow() {},
            detachAppWindow() {},
            captureTabRgba: (tabId: string, w: number, h: number, timeoutMs?: number, signal?: AbortSignal) => {
              callsB.push({ tabId, w, h, timeoutMs, signal });
              return new Promise((r) => {
                resolveHostCap = r;
                signal?.addEventListener('abort', () => r(null), { once: true });
              });
            },
          }) as unknown as BrowserHostApi,
      });
      try {
        await tick();
        assert.ok(appFrameB);
        let settled = false;
        let got: unknown = 'pending';
        const cap = sB.webwin.capture(2, 4, 4).then((v) => ((settled = true), (got = v)));
        await tick();
        fakeNow += 3500;
        (appFrameB as EventTarget).dispatchEvent(new Event('load'));
        await tick();
        assert.equal(callsB.length, 1);
        assert.equal(callsB[0].tabId, 'app-tab-2');
        assert.equal(callsB[0].timeoutMs, 6500, 'passes remaining budget to host.captureTabRgba');
        assert.equal(callsB[0].signal?.aborted, false);
        // Closing the window aborts the signal forwarded to host.captureTabRgba.
        sB.webwin.layout([]);
        await tick();
        assert.equal(callsB[0].signal?.aborted, true, 'aborts forwarded signal on window close');
        assert.equal(settled, true);
        assert.equal(got, null);
        resolveHostCap(null);
        await cap;
      } finally {
        sB.cleanup();
      }
    } finally {
      Object.defineProperty(performance, 'now', { value: origNow, configurable: true, writable: true });
    }
  });

  it('suppresses programmatic focus blur (0/20 self-pause), reclaims unfocused iframe blur without pausing, and pauses on user click into focused iframe', async () => {
    const s = setupWebWin();
    try {
      const [iframe] = s.iframes;
      iframe.dispatchEvent(new Event('load'));
      // Wire iframe.focus() to behave like a real browser: sets shadow.activeElement and dispatches window.blur.
      (iframe as unknown as { focus(): void }).focus = () => {
        (s.shadow as { activeElement: unknown }).activeElement = iframe;
        s.view.dispatchEvent(new Event('blur'));
      };
      // 1) Programmatic focus via layout() -> keyboard(): 0/20 self-pauses.
      for (let i = 0; i < 20; i++) {
        (s.shadow as { activeElement: unknown }).activeElement = null;
        s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: false } }]);
        s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: true } }]);
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.deepEqual(s.sent.filter((m) => m.type === 'input'), [], 'programmatic focus must send 0 user input events');

      // 2) Background unfocused webwin steals focus (window.blur): back() reclaims focus, 0 user input events sent.
      s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: false } }]);
      await new Promise((r) => setTimeout(r, 5));
      const beforeReclaim = s.getFocusScreenCalls();
      (s.shadow as { activeElement: unknown }).activeElement = iframe;
      s.view.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 10));
      assert.ok(s.getFocusScreenCalls() > beforeReclaim, 'background focus theft reclaimed via focusScreen()');
      assert.deepEqual(s.sent.filter((m) => m.type === 'input'), [], 'background focus theft must send 0 user input events');

      // 3) User clicks into already-focused webwin iframe (non-programmatic window.blur): sends 1 fromUser([]).
      s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: true } }]);
      await new Promise((r) => setTimeout(r, 10));
      // Simulate user clicking into the focused iframe (progUntil already consumed by programmatic blur).
      (s.shadow as { activeElement: unknown }).activeElement = iframe;
      s.view.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(s.sent.filter((m) => m.type === 'input'), [{ type: 'input', events: [] }]);
    } finally {
      s.cleanup();
    }
  });

  it('suppresses cross-process async programmatic blur and ignores focused webwin page autofocus without user click', async () => {
    // 1) Cross-process async blur (arrives in a later macrotask after el.focus()): 0 self-pause.
    const s1 = setupWebWin();
    try {
      const [iframe] = s1.iframes;
      iframe.dispatchEvent(new Event('load'));
      (iframe as unknown as { focus(): void }).focus = () => {
        setTimeout(() => {
          (s1.shadow as { activeElement: unknown }).activeElement = iframe;
          s1.view.dispatchEvent(new Event('blur'));
        }, 15);
      };
      s1.webwin.layout([{ ...s1.win, info: { ...s1.win.info, focused: true } }]);
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(s1.sent.filter((m) => m.type === 'input'), [], 'async programmatic blur must not self-pause');
    } finally {
      s1.cleanup();
    }

    // 2) Focus on a desktop element (!focused, !away, !inWeb): focused webwin page autofocus during load or without userActivation must not self-pause.
    const ua = { isActive: true };
    const s2 = setupWebWin({ focused: () => false, userActivation: ua });
    try {
      const [iframe] = s2.iframes;
      s2.webwin.layout([{ ...s2.win, info: { ...s2.win.info, focused: true } }]);
      // While loading (even if transient userActivation is still active from an earlier click): <input autofocus> triggers blur -> ignored.
      (s2.shadow as { activeElement: unknown }).activeElement = iframe;
      s2.view.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(s2.sent.filter((m) => m.type === 'input'), [], 'loading webwin autofocus must not self-pause');

      // After load completes, script el.focus() with no user activation (isActive === false) -> ignored.
      iframe.dispatchEvent(new Event('load'));
      ua.isActive = false;
      (s2.shadow as { activeElement: unknown }).activeElement = iframe;
      s2.view.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(s2.sent.filter((m) => m.type === 'input'), [], 'post-load script focus without userActivation must not self-pause');

      // Real user click into the loaded focused webwin (userActivation.isActive === true) -> pauses once.
      ua.isActive = true;
      (s2.shadow as { activeElement: unknown }).activeElement = iframe;
      s2.view.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(s2.sent.filter((m) => m.type === 'input'), [{ type: 'input', events: [] }]);
    } finally {
      s2.cleanup();
    }
  });

  it('two programmatic focus() calls in a row whose blurs both come late: neither is taken for the user', async () => {
    const s = setupWebWin();
    try {
      const [iframe] = s.iframes;
      iframe.dispatchEvent(new Event('load'));
      // Each focus() blurs this window a task later (another process's frame); the second focus() before the first blur.
      (iframe as unknown as { focus(): void }).focus = () => {
        setTimeout(() => {
          (s.shadow as { activeElement: unknown }).activeElement = iframe;
          s.view.dispatchEvent(new Event('blur'));
        }, 15);
      };
      s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: true } }]);
      await new Promise((r) => setTimeout(r, 5));
      (s.shadow as { activeElement: unknown }).activeElement = null;
      s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: false } }]);
      s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: true } }]);
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(s.sent.filter((m) => m.type === 'input'), [], 'the second late blur is ours too');
    } finally {
      s.cleanup();
    }
  });

  it("a press in a page it reaches is the user's, whatever the focus does; that page's focus() alone is not", async () => {
    const ua = { isActive: true };
    const s = setupWebWin({ userActivation: ua });
    try {
      const [iframe] = s.iframes;
      const heard = new Map<string, (ev: { isTrusted: boolean }) => void>();
      // A page of this origin (its document reached): what it hears in it, the capture listeners on its window.
      Object.assign(iframe, {
        contentDocument: { hasFocus: () => false, documentElement: { inert: false } },
        contentWindow: { postMessage() {}, addEventListener: (type: string, f: (ev: { isTrusted: boolean }) => void) => heard.set(type, f) },
      });
      iframe.dispatchEvent(new Event('load'));
      s.webwin.layout([{ ...s.win, info: { ...s.win.info, focused: true } }]);
      await new Promise((r) => setTimeout(r, 120));
      // The page's own script moves the keyboard (the user pressed the embedder's page a moment ago: still active).
      (s.shadow as { activeElement: unknown }).activeElement = iframe;
      s.view.dispatchEvent(new Event('blur'));
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(s.sent.filter((m) => m.type === 'input'), [], "the page's focus() is not the user's");
      // A press in it (Firefox: no blur, nor focus, when the page had the keyboard before): told at once; a made-up one is not.
      heard.get('pointerdown')!({ isTrusted: false });
      assert.deepEqual(s.sent.filter((m) => m.type === 'input'), []);
      heard.get('pointerdown')!({ isTrusted: true });
      assert.deepEqual(s.sent.filter((m) => m.type === 'input'), [{ type: 'input', events: [] }]);
    } finally {
      s.cleanup();
    }
  });
});

describe('display on a page: synchronous PNG encoding (page.ts)', () => {
  it('encodes single-window PNG via toDataURL without calling canvas.toBlob', async () => {
    await onFakeScreen(undefined, async (t) => {
      const samplePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const sampleUrl = `data:image/png;base64,${Buffer.from(samplePng).toString('base64')}`;
      let toBlobCalls = 0;
      let toDataUrlCalls = 0;
      const origCreate = document.createElement;
      (document as unknown as { createElement: (tag: string) => unknown }).createElement = (tag: string) => {
        if (tag !== 'canvas') return origCreate.call(document, tag);
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
            drawImage() {},
          }),
          toBlob() {
            toBlobCalls++;
            throw new Error('must not call canvas.toBlob');
          },
          toDataURL(type?: string) {
            assert.equal(type, 'image/png');
            toDataUrlCalls++;
            return sampleUrl;
          },
        };
      };
      // Stub webwin on the Screen instance to return valid 2x2 straight RGBA pixels.
      const scr = t.screen as unknown as { windows: ScreenWindow[]; webwin: { capture(): Promise<Uint8Array>; remove(): void } };
      scr.windows = [
        {
          id: 5,
          x: 0,
          y: 0,
          width: 2,
          height: 2,
          hidden: false,
          frame: null,
          surfaces: [],
          web: { app: 'web.desktop', url: 'http://box.test/__portal__/b1/8080/' },
          info: { id: 5, pid: 0, title: 'Web', appId: '', kind: 'web', x: 0, y: 0, width: 2, height: 2, state: 'normal', focused: true, decorated: true, resizable: true },
        },
      ];
      scr.webwin = { capture: async () => new Uint8Array(2 * 2 * 4).fill(0xff), remove() {} };
      const got = await t.screen.captureWindow(scr.windows[0].info);
      assert.deepEqual(got, { png: samplePng, width: 2, height: 2 });
      assert.deepEqual([toBlobCalls, toDataUrlCalls], [0, 1]);
    });
  });
});
