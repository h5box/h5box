// The desktop's file chooser (docs/desktop.md 选择框), in an empty embedding page (../embedders.mjs), in the page and in
// a frame on another origin. Its image is its own (the shared test image cache): the bundled toolbox, and wlwin
// (tests/programs/wlwin.c), the Wayland client without a library that stands for a program's window.
//
// The notepad's Open… and Save As…: the chooser over the notepad (modal: in its middle, the notepad takes no key and no
// press, a press on it flashes the chooser; the two minimized and shown again together, either way), into folders, a file chosen, its text shown; a new name saved, the filter's
// extension given to a name with none, asked before one is replaced; cancelled by Escape, Cancel and the frame's close.
// box.display.pick(): a folder (files dimmed, not chosen), several files, a filter changed, a path typed, a folder that
// cannot be written, its owner closed, no desktop, options refused naming the part. Over a program's window: the program
// gets no press and no key; minimized and shown again together; it gone, nothing chosen. By the keyboard alone, the
// desktop's word that no window has the keyboard to the display late. Playwright's Firefox can neither evaluate in
// nor send input into a cross-origin frame: there the steps check what box.display says and skip the rest.
// With SHOTS=<directory>: pictures of the chooser in Chinese and English (open, the question to replace, a folder, over the notepad).
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, lateKeyboard, pressesReach } from '../frame-focus.mjs';

const W = 1100;
const H = 720;
const SHOTS = process.env.SHOTS || '';

/** In the page: boot() with `image`, from the origin the kernel is on (the frame's, in a frame), and a fixed container. */
export async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.g = {
    boot: (options = {}) => {
      const frame = typeof options.frame === 'string' ? options.frame : options.frame?.url;
      return boot({ rootfs: new URL(`/${image}`, frame ?? location.href).href, ...options });
    },
    container(w, h) {
      const d = document.createElement('div');
      d.id = 'screen';
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      document.body.append(d);
      return d;
    },
  };
}

/** In the document the screen is in: the desktop's icons, the choosers, the notepads, the frames, the questions. */
export function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const middle = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const active = root.activeElement;
  return {
    desk: [...root.querySelectorAll('.desk .icon')].map((b) => ({ name: b.querySelector('span')?.textContent ?? '', ...middle(b) })),
    pickers: [...root.querySelectorAll('.fwin.pick')].map((p) => {
      const name = p.querySelector('.fp-foot input');
      const types = p.querySelector('.fp-foot select');
      const [accept, cancel] = p.querySelectorAll('.fp-buttons button');
      const r = p.getBoundingClientRect();
      return {
        window: Number(name.id.slice('fp-name-'.length)),
        role: p.getAttribute('role'),
        modal: p.getAttribute('aria-modal'),
        label: p.getAttribute('aria-label'),
        rect: [r.left, r.top, r.width, r.height],
        address: [...p.querySelectorAll('.fw-addr button')].map((b) => b.textContent),
        rows: [...p.querySelectorAll('.fv .icon')].map((b) => ({ name: b.querySelector('span').textContent, selected: b.getAttribute('aria-selected') === 'true', disabled: b.getAttribute('aria-disabled') === 'true', ...middle(b) })),
        side: [...p.querySelectorAll('.fw-side button')].map((b) => b.textContent),
        commands: [...p.querySelectorAll('.fw-cmd button')].map((b) => b.textContent || b.getAttribute('aria-label')),
        make: p.querySelector('.fw-cmd .fw-b.wide') && middle(p.querySelector('.fw-cmd .fw-b.wide')),
        label2: p.querySelector('.fp-foot label').textContent,
        name: name.value,
        nameAt: [name.selectionStart, name.selectionEnd],
        nameAt2: middle(name),
        types: types.hidden ? null : { value: types.value, options: [...types.options].map((o) => o.textContent) },
        note: p.querySelector('.fp-note').textContent,
        accept: { text: accept.textContent, disabled: accept.disabled, title: accept.title, ...middle(accept) },
        cancel: { text: cancel.textContent, title: cancel.title, ...middle(cancel) },
        drops: p.querySelectorAll('[data-drop]').length,
      };
    }),
    notepads: [...root.querySelectorAll('.np')].map((n) => ({
      text: n.querySelector('textarea').value,
      note: n.querySelector('.np-note').textContent,
      inert: n.closest('.window')?.inert === true,
      buttons: [...n.querySelectorAll('.np-bar button')].map((b) => ({ text: b.textContent, ...middle(b) })),
      text_at: middle(n.querySelector('textarea')),
    })),
    shields: [...root.querySelectorAll('.shield')].filter((s) => s.style.display !== 'none').length,
    frames: [...root.querySelectorAll('.frame')].map((f) => ({
      window: Number(f.dataset.window),
      rect: (({ left, top, width, height }) => [left, top, width, height])(f.getBoundingClientRect()),
      flash: f.querySelector('.bar').classList.contains('flash'),
      min: f.querySelector('.minimize').getClientRects().length > 0,
      max: f.querySelector('.maximize').getClientRects().length > 0,
      at: { min: middle(f.querySelector('.minimize')), max: middle(f.querySelector('.maximize')) },
      close: middle(f.querySelector('.close')),
      bar: middle(f.querySelector('.bar .title')),
    })),
    panel: [...root.querySelectorAll('.panel .tasks button')].map((b) => ({ text: b.textContent, pressed: b.getAttribute('aria-pressed'), ...middle(b) })),
    active: active ? `${active.localName}.${active.className}` : null,
    dialog: root.querySelector('.f-dialog')?.textContent ?? null,
    answers: [...root.querySelectorAll('.f-dialog footer button')].map((b) => ({ text: b.textContent, ...middle(b) })),
    violations: window.violations ?? null,
    scripts: performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /^desktop(\.\w+)?\.js$/.test(n)),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-picker', { programs: [], fontCache: false });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const step = async (name, fn) => {
    try {
      await run(name, fn);
    } finally {
      for (const c of opened.splice(0)) await c.close().catch(() => {});
    }
  };
  const open = async (locale = 'en-US') => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale });
    opened.push(context);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame) => screenOf(p, frame).evaluate(look);
  const until = async (p, what, test, ms = 15000) => {
    let last;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(8)) {
      last = await test();
      if (last) return last;
    }
    throw new Error(`timed out: ${what}`);
  };
  const shows = (p, frame, what, test, ms) =>
    until(p, what, async () => {
      const s = await state(p, frame);
      return s && test(s) ? s : null;
    }, ms).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 3000)}`);
    });
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  /**
   * The owner's own minimize, maximize and close while chooser `w` is over it: each brings the chooser forward and
   * flashes its title bar (as a press on the owner does), and the owner stays as it was.
   */
  const ownerButtons = async (p, frame, owner, w) => {
    const was = (await windows(p)).find((x) => x.id === owner);
    for (const b of ['min', 'max', 'close']) {
      await screenOf(p, frame).evaluate((id) => {
        const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
        host.shadowRoot.querySelector(`.frame[data-window="${id}"] .bar`).classList.remove('flash');
      }, w);
      const f = (await state(p, frame)).frames.find((x) => x.window === owner);
      await click(p, b === 'close' ? f.close : f.at[b]);
      await shows(p, frame, `the chooser flashes (the owner's ${b})`, (x) => x.frames.find((y) => y.window === w)?.flash);
      const now = (await windows(p)).find((x) => x.id === owner);
      assert.deepEqual(now && [now.state, now.x, now.y, now.width, now.height], [was.state, was.x, was.y, was.width, was.height], `the owner as it was after its ${b}`);
      assert.equal((await choosers(p))[0]?.focused, true, `the chooser there, with the keyboard, after the owner's ${b}`);
    }
  };
  /**
   * Chooser `w` and its owner minimized and shown again together, either way (the embedder's update(); the owner's
   * taskbar button where `panel` is given); hidden, the chooser has not the keyboard. Ends shown, the chooser with it.
   */
  const minimizedTogether = async (p, owner, w, panel) => {
    const states = async () => {
      const l = await windows(p);
      return [owner, w].map((id) => l.find((x) => x.id === id)).map((x) => [x.state, x.focused]);
    };
    const both = (what, want) => until(p, what, async () => (await states()).every((x, i) => want[i].every((v, j) => x[j] === v))).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await states())}`);
    });
    await call(p, 'update', owner, { state: 'minimized' });
    await both('both minimized with the owner, the chooser without the keyboard', [['minimized', false], ['minimized', false]]);
    await call(p, 'update', owner, { state: 'normal' });
    await both('both shown again with the owner', [['normal'], ['normal']]);
    await call(p, 'update', w, { state: 'minimized' });
    await both('both minimized with the chooser', [['minimized', false], ['minimized', false]]);
    if (panel) await click(p, panel);
    else await call(p, 'update', w, { state: 'normal' });
    if (!panel) await call(p, 'update', owner, { focused: true });
    await both('both shown again, the chooser with the keyboard', [['normal', false], ['normal', true]]);
  };
  const call = (p, fn, ...args) => p.evaluate(([fn, args]) => window.box.display[fn](...args), [fn, args]);
  const click = (p, at, options) => clickIn(p, at.x, at.y, options);
  const dbl = (p, at) => p.mouse.dblclick(at.x, at.y);
  const ctrlClick = async (p, at) => {
    await p.keyboard.down('Control');
    await click(p, at);
    await p.keyboard.up('Control');
  };
  const press = (p, key) => p.keyboard.press(key);
  const read = (p, file) => p.evaluate((f) => window.box.readFile(f).then((b) => new TextDecoder().decode(b), () => null), file);
  /** A row of the chooser, while there is one (another going away is not it). */
  const row = (x, name) => (x.pickers.length === 1 ? x.pickers[0].rows.find((r) => r.name === name) : undefined);
  const icon = (s, name) => s.desk.find((i) => i.name === name);
  const answer = (s, text) => s.answers.find((a) => a.text === text);
  /** box.display.pick(options) under way: its answer (or its failure's message) in window.picked once it comes. */
  const ask = async (p, frame, options) => {
    await until(p, 'no chooser before another is asked for', async () => (await windows(p)).every((w) => w.kind !== 'picker'));
    // Nor on the page: the last one's element goes with the layout after.
    if (reachable(p, frame)) await until(p, 'no chooser on the page', async () => !(await state(p, frame))?.pickers.length);
    await p.evaluate((o) => {
      window.picked = undefined;
      window.box.display.pick(o).then(
        (a) => (window.picked = a),
        (e) => (window.picked = { error: e.message }),
      );
    }, options);
  };
  const picked = (p, what, frame = false) =>
    until(p, what, () => p.evaluate(() => window.picked)).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 3000)}`);
    });
  /** A picture (SHOTS) once what fades in has (the page's steps only). */
  const shot = async (p, name) => {
    if (!SHOTS) return;
    await until(p, 'still', () => p.evaluate(() => (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.getAnimations().every((a) => a.playState !== 'running')));
    await p.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };

  /** boot(), enable(), attach() with the desktop (in `lang`); the files the steps choose among. */
  const start = async (p, frame, lang = 'en') => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, lang]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...(frame && { frame }) }));
        await box.display.enable();
        for (const d of ['/root/Desktop', '/root/Documents/sub']) await box.createDirectory(d, { recursive: true });
        await box.writeFile('/root/Desktop/note.txt', 'one\n');
        await box.writeFile('/root/Documents/a.txt', 'A\n');
        await box.writeFile('/root/Documents/c.bin', new Uint8Array([0, 1, 2]));
        await box.writeFile('/root/Documents/pic.PNG', new Uint8Array([0x89]));
        await box.writeFile('/root/Documents/sub/b.md', 'B\n');
        await box.mount('/mnt/ro', { type: 'files', files: [{ path: 'r.txt', blob: new Blob(['r']) }] });
        await box.display.attach(container, { desktop: { lang } });
      },
      [frame ? frameUrl : null, movable, W, H, lang],
    );
    const s = screenOf(p, frame);
    // Every press of the mouse into the frame waits for the frame to have the pointer there (pointerReaches()).
    if (frame && s && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
    if (s) await s.evaluate(() => {
      window.violations = [];
      document.addEventListener('securitypolicyviolation', (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
  };
  const reachable = (p, frame) => !!screenOf(p, frame) && !(frame && browserName === 'firefox');
  const UNREACHABLE = "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)";
  /** The notepad on ~/Desktop/note.txt, by a double press: its window's id. */
  const notepad = async (p, frame) => {
    const s = await shows(p, frame, 'the files and the mount on the desktop', (x) => icon(x, 'note.txt') && icon(x, 'ro'));
    await dbl(p, icon(s, 'note.txt'));
    await shows(p, frame, 'the notepad, read', (x) => x.notepads[0]?.text === 'one\n');
    return (await windows(p)).find((w) => w.kind === 'notepad').id;
  };
  const choosers = async (p) => (await windows(p)).filter((w) => w.kind === 'picker');

  /** The notepad's Open… and Save As…, the chooser modal over it; the three ways to cancel. */
  const overNotepad = async (p, frame, label) => {
    await start(p, frame);
    if (!reachable(p, frame)) return skip(`file chooser (${label}): over the notepad`, UNREACHABLE);
    const np = await notepad(p, frame);
    // The notepad's window once the display has that title of it: the title comes there by the page's port, windows() by
    // the kernel's link, and neither is ahead of the other (Firefox, loaded: the old title read right after the new text showed).
    const titled = (title) =>
      until(p, `the notepad titled ${title}`, async () => {
        const w = (await windows(p)).find((x) => x.id === np);
        return w.title === title && w;
      });
    await call(p, 'update', np, { x: 100, y: 40, width: 900, height: 600 });
    let s = await shows(p, frame, 'the notepad with its new buttons', (x) => x.notepads[0].buttons.length === 5);
    assert.deepEqual(s.notepads[0].buttons.map((b) => b.text), ['Open…', 'Save', 'Save As…', 'Word wrap', 'Find']);

    // Ctrl+O: the chooser, modal over the notepad, in its middle; the notepad takes nothing; no taskbar button of its own.
    await click(p, s.notepads[0].text_at);
    await press(p, 'Control+o');
    s = await shows(p, frame, 'the chooser over the notepad', (x) => x.pickers[0]?.rows.some((r) => r.name === 'note.txt'));
    let [w] = await choosers(p);
    const owner = (await windows(p)).find((x) => x.id === np);
    assert.deepEqual([w.title, w.focused, owner.focused, w.pid], ['Open', true, false, 0]);
    assert.ok(Math.abs(w.x + w.width / 2 - (owner.x + owner.width / 2)) <= 1 && Math.abs(w.y + w.height / 2 - (owner.y + owner.height / 2)) <= 1, `in the middle of its owner: ${JSON.stringify([w, owner])}`);
    let c = s.pickers[0];
    assert.deepEqual([c.role, c.modal, c.label, c.label2, c.accept.text, c.cancel.text, c.drops], ['dialog', 'true', 'Open', 'File name:', 'Open', 'Cancel', 0]);
    assert.deepEqual(c.types, { value: '0', options: ['Text files', 'All files'] });
    assert.ok(!c.side.includes('Recycle Bin') && c.side.includes('This PC'), `its places: ${c.side}`);
    assert.ok(!c.commands.includes('New folder'), 'no new folder where it opens');
    const f = s.frames.find((x) => x.window === w.id);
    assert.deepEqual([f.min, f.max], [false, false], 'no minimize, no maximize');
    assert.deepEqual(s.panel.map((b) => b.text), ['note.txt - Notepad'], 'no taskbar button of its own');
    assert.deepEqual([s.notepads[0].inert, s.shields], [true, 1]);
    assert.ok(s.scripts.includes('desktop.files.js'), `its script: ${s.scripts}`);
    if (!frame) await shot(p, 'en-over-notepad');

    // A press on the notepad, and on its taskbar button: the chooser forward, its title bar flashing; no key reaches the notepad.
    await p.mouse.click(owner.x + 30, owner.y + owner.height - 30);
    s = await shows(p, frame, 'the chooser flashes', (x) => x.frames.find((y) => y.window === w.id).flash);
    await p.keyboard.type('q');
    await click(p, s.panel[0]);
    w = (await choosers(p))[0];
    assert.equal(w.focused, true);
    assert.equal((await state(p, frame)).notepads[0].text, 'one\n');
    await ownerButtons(p, frame, np, w.id);
    await minimizedTogether(p, np, w.id, (await state(p, frame)).panel[0]);
    await shows(p, frame, 'the keyboard in the chooser again, on the page', (x) => x.active?.startsWith('div.fv'));

    // Into ~/Documents by a path typed in the name; a folder by a double press; a file chosen and opened.
    await click(p, c.nameAt2);
    await p.keyboard.type('/root/Documents');
    await press(p, 'Enter');
    s = await shows(p, frame, 'in ~/Documents, text files listed', (x) => x.pickers[0].address.at(-1) === 'Documents' && row(x, 'a.txt'));
    assert.deepEqual(s.pickers[0].rows.map((r) => r.name), ['sub', 'a.txt'], 'the filter leaves out what is no text');
    await dbl(p, row(s, 'sub'));
    s = await shows(p, frame, 'in sub', (x) => row(x, 'b.md'));
    await click(p, row(s, 'b.md'));
    s = await shows(p, frame, 'b.md chosen, named', (x) => x.pickers[0].name === 'b.md' && !x.pickers[0].accept.disabled);
    await click(p, s.pickers[0].accept);
    s = await shows(p, frame, 'its text shown, the chooser gone', (x) => !x.pickers.length && x.notepads[0].text === 'B\n');
    let pad = await titled('b.md - Notepad');
    assert.deepEqual([pad.path, pad.focused, s.notepads[0].inert, s.shields], ['/root/Documents/sub/b.md', true, false, 0]);
    await shows(p, frame, 'the keyboard back in its text', (x) => x.active === 'textarea.np-text');

    // Save As…: the name chosen up to its extension; a new one typed over it; this window on that file from then on.
    await press(p, 'Control+Home');
    await p.keyboard.type('Z');
    await press(p, 'Control+Shift+s');
    s = await shows(p, frame, 'the chooser to save', (x) => x.pickers[0]?.name === 'b.md' && x.active === 'input.' && x.pickers[0].address.length);
    c = s.pickers[0];
    assert.deepEqual([c.label, c.accept.text, c.nameAt, c.types.value, c.address.at(-1), c.commands.includes('New folder')], ['Save As', 'Save', [0, 1], '0', 'sub', true]);
    await p.keyboard.type('copy');
    await press(p, 'Enter');
    s = await shows(p, frame, 'saved as copy.md', (x) => !x.pickers.length && x.notepads[0].note === 'Saved');
    assert.equal(await read(p, '/root/Documents/sub/copy.md'), 'ZB\n');
    pad = await titled('copy.md - Notepad');
    assert.equal(pad.path, '/root/Documents/sub/copy.md');
    // A name with no extension: the text filter's first (.txt).
    await press(p, 'Control+Shift+s');
    s = await shows(p, frame, 'the chooser to save again', (x) => x.pickers[0]?.name === 'copy.md' && x.active === 'input.' && x.pickers[0].address.length);
    await press(p, 'Control+a');
    await p.keyboard.type('plain');
    await press(p, 'Enter');
    await titled('plain.txt - Notepad');
    s = await shows(p, frame, 'saved as plain.txt', (x) => !x.pickers.length && x.notepads[0].note === 'Saved');
    assert.equal(await read(p, '/root/Documents/sub/plain.txt'), 'ZB\n');
    // One that is there: asked first; Replace.
    await press(p, 'Control+Shift+s');
    s = await shows(p, frame, 'the chooser to save once more', (x) => x.pickers[0]?.name === 'plain.txt' && x.active === 'input.' && x.pickers[0].address.length);
    await press(p, 'Control+a');
    await p.keyboard.type('b.md');
    await press(p, 'Enter');
    s = await shows(p, frame, 'asked to replace', (x) => x.dialog);
    assert.match(s.dialog, /“b\.md” already exists\. Do you want to replace it\?/);
    if (!frame) await shot(p, 'en-replace');
    await click(p, answer(s, 'Replace'));
    await titled('b.md - Notepad');
    s = await shows(p, frame, 'replaced', (x) => !x.pickers.length && x.notepads[0].note === 'Saved');
    assert.equal(await read(p, '/root/Documents/sub/b.md'), 'ZB\n');

    // Cancelled: Escape, the Cancel button, the frame's close; each time the notepad has the keyboard again.
    const cancels = [async () => press(p, 'Escape'), async (x) => click(p, x.pickers[0].cancel), async (x) => click(p, x.frames.find((y) => y.window === x.pickerId).close)];
    for (const [i, how] of cancels.entries()) {
      await press(p, 'Control+o');
      s = await shows(p, frame, `the chooser (${i})`, (x) => x.pickers[0]?.rows.length > 0);
      s.pickerId = (await choosers(p))[0].id;
      await how(s);
      s = await shows(p, frame, `cancelled (${i})`, (x) => !x.pickers.length && x.active === 'textarea.np-text');
      assert.equal((await windows(p)).find((x) => x.id === np).focused, true);
    }
    if (frame) assert.deepEqual((await state(p, frame)).violations, []);
  };

  /** box.display.pick() from the embedder: each kind, the filters, a path typed, a folder not written to, its owner gone; refusals. */
  const embedder = async (p, frame, label) => {
    await start(p, frame);
    // Refused, naming what is wrong.
    const refused = async (options) => {
      await ask(p, frame, options);
      return (await picked(p, 'refused')).error;
    };
    assert.match(await refused({ kind: 'any' }), /^EINVAL.*kind/);
    assert.match(await refused({ kind: 'open', title: 'x'.repeat(1025) }), /^EINVAL.*title is longer than 1024 bytes/);
    assert.match(await refused({ kind: 'open', filters: Array.from({ length: 257 }, () => ({ name: 'f', patterns: ['*'] })) }), /^EINVAL.*filters has more than 256/);
    assert.match(await refused({ kind: 'open', filters: [{ name: 'f', patterns: [7] }] }), /^EINVAL.*filters\[0\]\.patterns\[0\] is not a string/);
    assert.match(await refused({ kind: 'open', window: 9999 }), /^ENOENT/);
    assert.equal((await choosers(p)).length, 0);
    // Its owner closed: nothing chosen.
    const fid = await call(p, 'openFiles', '/root');
    await ask(p, frame, { kind: 'open', window: fid });
    await until(p, 'a chooser over the file window', async () => (await choosers(p)).length === 1);
    // One modal window over a window at most.
    assert.match(await p.evaluate((id) => window.box.display.pick({ kind: 'open', window: id }).then(() => '', (e) => e.message), fid), /^EBUSY/);
    assert.equal((await choosers(p)).length, 1);
    await call(p, 'close', fid);
    assert.deepEqual(await picked(p, 'cancelled with its owner'), { cancel: true });
    assert.equal((await choosers(p)).length, 0);
    if (!reachable(p, frame)) {
      // Gone with the page.
      await ask(p, frame, { kind: 'folder' });
      await until(p, 'a chooser', async () => (await choosers(p)).length === 1);
      await call(p, 'detach');
      assert.deepEqual(await picked(p, 'cancelled by detach'), { cancel: true });
      return skip(`file chooser (${label}): its rows, keys and buttons`, UNREACHABLE);
    }

    // A folder: files listed dimmed and not chosen; one chosen; none chosen: where it is.
    await ask(p, frame, { kind: 'folder', currentFolder: '/root/Documents', title: 'Pick <b>a</b> folder' });
    let s = await shows(p, frame, 'the folder chooser', (x) => row(x, 'a.txt'));
    let c = s.pickers[0];
    assert.deepEqual([c.label, c.label2, c.accept.text, c.types, c.commands.includes('New folder')], ['Pick <b>a</b> folder', 'Folder:', 'Select Folder', null, true]);
    assert.deepEqual(c.rows.map((r) => [r.name, r.disabled]), [['sub', false], ['a.txt', true], ['c.bin', true], ['pic.PNG', true]]);
    if (!frame) await shot(p, 'en-folder');
    await click(p, row(s, 'a.txt'));
    await ctrlClick(p, row(s, 'sub'));
    s = await shows(p, frame, 'sub chosen', (x) => row(x, 'sub')?.selected && x.pickers[0].name === 'sub');
    assert.equal(row(s, 'a.txt').selected, false);
    await click(p, s.pickers[0].accept);
    assert.deepEqual(await picked(p, 'the folder'), { paths: ['/root/Documents/sub'] });
    // A word too long for its button: cut short there, whole where the pointer is on it; a short one has no hint.
    const LONG = 'Select this folder and everything in it for the project';
    await ask(p, frame, { kind: 'folder', currentFolder: '/root/Documents/sub', acceptLabel: LONG });
    s = await shows(p, frame, 'the folder chooser in sub', (x) => row(x, 'b.md'));
    await p.mouse.move(s.pickers[0].accept.x, s.pickers[0].accept.y);
    await shows(p, frame, 'the long word whole where the pointer is', (x) => x.pickers[0].accept.title === LONG);
    await p.mouse.move(s.pickers[0].cancel.x, s.pickers[0].cancel.y);
    await p.mouse.move(s.pickers[0].cancel.x + 1, s.pickers[0].cancel.y);
    assert.equal((await state(p, frame)).pickers[0].cancel.title, '', 'no hint on a word that is whole');
    await click(p, s.pickers[0].accept);
    assert.deepEqual(await picked(p, 'where it is'), { paths: ['/root/Documents/sub'] });

    // Several files, Ctrl; the filters: globs not minding case, types; the one chosen last in the answer.
    const filters = [{ name: 'Text', patterns: ['*.TXT', '[ab].md'] }, { name: 'Pictures', patterns: [], mimes: ['image/png', 'x-unknown/none'] }, { name: 'Odd', patterns: [''], mimes: ['x-unknown/none'] }];
    await ask(p, frame, { kind: 'open', multiple: true, currentFolder: '/root/Documents', filters });
    s = await shows(p, frame, 'the text filter', (x) => row(x, 'a.txt'));
    assert.deepEqual(s.pickers[0].rows.map((r) => r.name), ['sub', 'a.txt']);
    if (!frame) await shot(p, 'en-open');
    const types = async (value) => {
      await screenOf(p, frame).evaluate((v) => {
        const sel = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.fp-foot select');
        sel.value = v;
        sel.dispatchEvent(new Event('change'));
      }, value);
    };
    await types('1');
    s = await shows(p, frame, 'the pictures filter', (x) => row(x, 'pic.PNG') && !row(x, 'a.txt'));
    await types('2');
    s = await shows(p, frame, 'a filter of nothing usable: all', (x) => row(x, 'c.bin') && row(x, 'a.txt') && row(x, 'pic.PNG'));
    await click(p, row(s, 'a.txt'));
    await ctrlClick(p, row(s, 'c.bin'));
    s = await shows(p, frame, 'two chosen', (x) => x.pickers[0].rows.filter((r) => r.selected).length === 2);
    assert.equal(s.pickers[0].name, '"a.txt" "c.bin"');
    await click(p, s.pickers[0].accept);
    assert.deepEqual(await picked(p, 'two files'), { paths: ['/root/Documents/a.txt', '/root/Documents/c.bin'], filter: 2 });
    // One at most where it is not asked for several.
    await ask(p, frame, { kind: 'open', currentFolder: '/root/Documents' });
    s = await shows(p, frame, 'one at most', (x) => row(x, 'c.bin'));
    await click(p, row(s, 'a.txt'));
    s = await shows(p, frame, 'a.txt chosen', (x) => row(x, 'a.txt')?.selected);
    await ctrlClick(p, row(s, 'c.bin'));
    s = await shows(p, frame, 'still one chosen', (x) => row(x, 'c.bin')?.selected && !row(x, 'a.txt')?.selected);
    // A path typed: the file it names.
    await click(p, s.pickers[0].nameAt2);
    await press(p, 'Control+a');
    await p.keyboard.type('sub/b.md');
    await press(p, 'Enter');
    assert.deepEqual(await picked(p, 'a path typed', frame), { paths: ['/root/Documents/sub/b.md'] });
    // A name that is nowhere: said, and it stays.
    await ask(p, frame, { kind: 'open', currentFolder: '/root/Documents' });
    s = await shows(p, frame, 'to open again', (x) => row(x, 'a.txt'));
    await click(p, s.pickers[0].nameAt2);
    await p.keyboard.type('nothing.txt');
    await press(p, 'Enter');
    s = await shows(p, frame, 'not found, said', (x) => x.pickers[0]?.note === '“nothing.txt” was not found: check the file name.');
    await press(p, 'Escape');
    assert.deepEqual(await picked(p, 'cancelled'), { cancel: true });

    // Saving where nothing can be written: said, it stays; a bad name said; a good one elsewhere answered, with the filter's extension.
    await ask(p, frame, { kind: 'save', currentFolder: '/mnt/ro', currentName: 'out', filters: [{ name: 'Markdown', patterns: ['*.md'] }] });
    s = await shows(p, frame, 'the save chooser in /mnt/ro', (x) => x.pickers[0]?.address.at(-1) === 'ro');
    await press(p, 'Enter');
    s = await shows(p, frame, 'not writable, said', (x) => x.pickers[0]?.note.startsWith('This folder cannot be saved to'));
    await press(p, 'Control+a');
    await p.keyboard.type('..');
    await press(p, 'Enter');
    s = await shows(p, frame, 'a bad name, said', (x) => x.pickers[0]?.note === '“.” and “..” cannot be file names.');
    await press(p, 'Control+a');
    await p.keyboard.type('/root/Documents/out');
    await press(p, 'Enter');
    assert.deepEqual(await picked(p, 'saved elsewhere'), { paths: ['/root/Documents/out.md'], filter: 0 });
    assert.equal(await read(p, '/root/Documents/out.md'), null, 'the chooser makes no file');

    // Gone with the page.
    await ask(p, frame, { kind: 'folder' });
    await until(p, 'a chooser', async () => (await choosers(p)).length === 1);
    await call(p, 'detach');
    assert.deepEqual(await picked(p, 'cancelled by detach'), { cancel: true });
    assert.match(await refused({ kind: 'open' }), /^EOPNOTSUPP/);
  };

  /** Over a program's window (wlwin): the program gets no press and no key while it is there; the program gone, nothing chosen. */
  const overProgram = async (p, frame, label) => {
    await start(p, frame);
    await p.evaluate(() => {
      window.term = window.box.run('/opt/tests/wlwin', ['Term', 'term', '900', '600', '1e1e1e', '/tmp/term.log']);
    });
    const term = (await until(p, "the program's window", async () => (await windows(p)).find((x) => x.appId === 'term'), 30000)).id;
    await call(p, 'update', term, { x: 150, y: 40 });
    await until(p, 'the program where it was put', async () => (await windows(p)).find((x) => x.id === term).x === 150);
    const log = async () => (await read(p, '/tmp/term.log')).trim().split('\n');
    await ask(p, frame, { kind: 'open', window: term });
    const w = await until(p, 'the chooser over the program', async () => (await choosers(p))[0]);
    const owner = (await windows(p)).find((x) => x.id === term);
    assert.ok(Math.abs(w.x + w.width / 2 - (owner.x + owner.width / 2)) <= 1, `in the middle of its owner: ${JSON.stringify([w, owner])}`);
    assert.deepEqual([w.focused, owner.focused], [true, false]);
    if (reachable(p, frame)) {
      await shows(p, frame, 'the chooser drawn', (x) => x.pickers.length === 1);
      const before = (await log()).length;
      // A press on the program's window, past the chooser: it does not get it; the chooser comes forward.
      await p.mouse.click(owner.x + 20, owner.y + owner.height - 20);
      const s = await shows(p, frame, 'the chooser flashes', (x) => x.frames.find((y) => y.window === w.id)?.flash);
      await p.keyboard.type('k');
      assert.equal((await choosers(p))[0].focused, true);
      const since = (await log()).slice(before);
      assert.ok(!since.some((l) => /^(button|key|enter)/.test(l)), `the program heard nothing of it: ${since}`);
      assert.equal(s.shields, 0, 'no shield over a program: the display gives it nothing');
      await ownerButtons(p, frame, term, w.id);
    } else skip(`file chooser (${label}): presses on the program`, UNREACHABLE);
    await minimizedTogether(p, term, w.id);
    // The program gone: nothing chosen.
    await call(p, 'close', term);
    assert.deepEqual(await picked(p, 'cancelled with the program'), { cancel: true });
    assert.equal((await choosers(p)).length, 0);
  };

  /** All of it by the keyboard: Tab through every control; open a file in a folder; save as a new name. */
  const keyboard = async (p) => {
    await start(p, false);
    // The double press's word late, after the call that opens the notepad (Firefox, loaded, has it so at times): the
    // notepad has the keyboard all the same, not taken from it by the word.
    await p.evaluate(lateKeyboard, [60, false]);
    await notepad(p, false);
    await press(p, 'Control+o');
    let s = await shows(p, false, 'the chooser, the keyboard in its list', (x) => x.pickers[0]?.rows.length && x.active?.startsWith('div.fv'));
    // Tab goes round every control of it and stays in it.
    const seen = new Set();
    for (let i = 0; i < 24; i++) {
      await press(p, 'Tab');
      seen.add((await state(p, false)).active);
    }
    for (const want of ['input.', 'select.', 'button.f-btn primary', 'button.f-btn', 'button.fw-b']) assert.ok([...seen].some((a) => a?.startsWith(want)), `Tab reaches ${want}: ${[...seen]}`);
    assert.ok(![...seen].some((a) => a === 'textarea.np-text'), `Tab stays out of the notepad: ${[...seen]}`);
    await press(p, 'Escape');
    await shows(p, false, 'cancelled', (x) => !x.pickers.length);
    await p.evaluate(() => window.box.writeFile('/root/Desktop/zz/k.txt', 'K\n').catch(async () => {
      await window.box.createDirectory('/root/Desktop/zz');
      await window.box.writeFile('/root/Desktop/zz/k.txt', 'K\n');
    }));
    await press(p, 'Control+o');
    s = await shows(p, false, 'the chooser on the desktop', (x) => row(x, 'zz') && x.active?.startsWith('div.fv'));
    await press(p, 'ArrowDown');
    s = await shows(p, false, 'the folder chosen', (x) => row(x, 'zz').selected);
    await press(p, 'Enter');
    s = await shows(p, false, 'in zz', (x) => row(x, 'k.txt'));
    await press(p, 'ArrowDown');
    await shows(p, false, 'k.txt chosen', (x) => row(x, 'k.txt')?.selected);
    await press(p, 'Enter');
    s = await shows(p, false, 'opened', (x) => !x.pickers.length && x.notepads[0].text === 'K\n');
    await press(p, 'Control+Shift+s');
    await shows(p, false, 'to save, in the name', (x) => x.pickers[0]?.name === 'k.txt' && x.active === 'input.');
    await p.keyboard.type('m');
    await press(p, 'Enter');
    await shows(p, false, 'saved', (x) => !x.pickers.length && x.notepads[0].note === 'Saved');
    assert.equal(await read(p, '/root/Desktop/zz/m.txt'), 'K\n');
  };

  /** Pictures of it (SHOTS): Chinese. */
  const zh = async (p) => {
    const frame = false;
    await start(p, frame, 'zh-CN');
    const np = await notepad(p, false);
    await call(p, 'update', np, { x: 200, y: 80, width: 700, height: 540 });
    await press(p, 'Control+o');
    await shows(p, false, '打开', (x) => x.pickers[0]?.rows.length && x.pickers[0].accept.text === '打开');
    await shot(p, 'zh-over-notepad');
    await press(p, 'Escape');
    await shows(p, false, '回到记事本', (x) => !x.pickers.length && x.active === 'textarea.np-text');
    await press(p, 'Control+Shift+s');
    await shows(p, false, '另存为', (x) => x.pickers[0]?.name === 'note.txt' && x.active === 'input.');
    await press(p, 'Enter');
    await shows(p, false, '问替换', (x) => x.dialog);
    await shot(p, 'zh-replace');
    await press(p, 'Escape');
    await shows(p, false, '回到另存为', (x) => !x.dialog);
    await press(p, 'Escape');
    await ask(p, frame, { kind: 'folder', currentFolder: '/root/Documents' });
    await shows(p, false, '选择文件夹', (x) => row(x, 'a.txt'));
    await shot(p, 'zh-folder');
    await press(p, 'Escape');
    await ask(p, frame, { kind: 'open', currentFolder: '/root/Documents' });
    await shows(p, false, '打开', (x) => row(x, 'a.txt'));
    await shot(p, 'zh-open');
  };

  /**
   * The file windows' script not there yet when the chooser opens (a slow network, a page kept busy, so not loaded ahead):
   * the notepad under the chooser is inert and the browser takes the keyboard from it; it waits in the screen, and is
   * the chooser's once its content is there.
   */
  const scriptLate = async (p) => {
    let come;
    const held = new Promise((r) => (come = r));
    await p.route('**/desktop.files.js', async (route) => {
      await held;
      await route.continue();
    });
    await start(p, false);
    await notepad(p, false);
    await press(p, 'Control+o');
    await shows(p, false, 'the notepad under the chooser, the keyboard no longer in it', (x) => x.notepads[0]?.inert && x.active !== 'textarea.np-text');
    come();
    await shows(p, false, 'the chooser, the keyboard in its list', (x) => x.pickers[0]?.rows.length && x.active?.startsWith('div.fv'));
    await press(p, 'Escape');
    await shows(p, false, 'cancelled, the keyboard in the notepad again', (x) => !x.pickers.length && x.active === 'textarea.np-text');
  };

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      await step(`file chooser (${label}): the notepad's Open… and Save As…, modal over it; Escape, Cancel, close`, async () => overNotepad(await open(), frame, label));
      await step(`file chooser (${label}): box.display.pick(): folders, several files, filters, a path typed, a folder not written to, its owner gone, refused`, async () => embedder(await open(), frame, label));
      await step(`file chooser (${label}): modal over a program's window`, async () => overProgram(await open(), frame, label));
    }
    await step('file chooser (page): by the keyboard alone', async () => keyboard(await open()));
    await step("file chooser (page): its script late, the keyboard is the chooser's all the same", async () => scriptLate(await open()));
    if (SHOTS) await step('file chooser (page): pictures in Chinese', async () => zh(await open('zh-CN')));
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
