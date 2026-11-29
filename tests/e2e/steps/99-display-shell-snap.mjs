// Snapping windows to the edges as the shell shows it, the keys for windows and "show desktop" (docs/desktop.md
// 贴边、切换窗口与显示桌面), in an empty embedding page (../embedders.mjs), in the page and in a frame on another origin.
// Its image is its own (the shared test image cache): the bundled toolbox and wlwin (tests/programs/wlwin.c) registered
// as an application, whose log says which keys it was given.
//
// A title bar dragged to the left edge: the preview (where the frame goes, under the window moved and over the others)
// and, let go, the window there with a frame of no border; dragged off it is back to its size under the pointer; to the
// top, maximized; two presses on a tiled one maximize it. Three windows (the program, a file window, a notepad):
// Alt+PageDown let go at once goes back to the one before, held goes on, Esc cancels, a cell pressed is chosen, the program
// hears none of these keys; the notepad to the right edge and off. Show desktop and back as they were; once a window was opened meanwhile, all down again.
// Meta+arrows. Before any file window (the image has no ~/Desktop) the windows' script comes by itself; with one window,
// a panel of one; while the panel is up the program has no keyboard (it hears Alt down, leave, enter). Many windows in a
// small screen: the panel scrolls to the cell chosen. The words in Chinese (the page) and English (the frame); at a devicePixelRatio of 1.25 the preview and the
// frame let go agree (the page's pass). Playwright's Firefox can neither evaluate in nor send input into a cross-origin frame: there the
// steps are skipped.
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pressesReach } from '../frame-focus.mjs';

const W = 1000;
const H = 680;
/** The taskbar's height (the default): the work area is W × (H − TASKBAR). */
const TASKBAR = 40;

/** In the page: boot() with `image`, from the origin the kernel is on (the frame's, in a frame), and a fixed container. */
async function setup(image) {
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

/** In the document the screen is in: the frames, the preview, the switcher, the taskbar's end. */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const rect = (e) => (({ left, top, width, height }) => ({ x: left, y: top, width, height }))(e.getBoundingClientRect());
  const snap = root.querySelector('.snap');
  const sw = root.querySelector('.switch');
  const show = root.querySelector('.taskbar button.show');
  const active = root.activeElement;
  return {
    frames: [...root.querySelectorAll('.frame')].map((f) => ({
      id: Number(f.dataset.window),
      ...rect(f),
      z: Number(f.style.zIndex),
      max: f.classList.contains('max'),
      focused: f.classList.contains('focused'),
      maxLabel: f.querySelector('button.maximize').getAttribute('aria-label'),
      radius: getComputedStyle(f.querySelector('.edge')).borderTopLeftRadius,
      shown: f.style.display !== 'none',
    })),
    snap: snap && { ...rect(snap), z: Number(snap.style.zIndex), before: Number(snap.nextElementSibling?.dataset.window), animation: `${getComputedStyle(snap).animationName} ${getComputedStyle(snap).animationDuration}`, events: getComputedStyle(snap).pointerEvents, blur: getComputedStyle(snap).backdropFilter, fading: snap.getAnimations().length > 0 },
    switcher: sw && {
      ...rect(sw),
      over: sw.scrollHeight > sw.clientHeight,
      role: sw.getAttribute('role'),
      label: sw.getAttribute('aria-label'),
      cells: [...sw.children].map((b) => ({ role: b.getAttribute('role'), text: b.textContent, selected: b.getAttribute('aria-selected') === 'true', icon: !!b.querySelector('img'), ...rect(b) })),
    },
    show: show && { label: show.getAttribute('aria-label'), title: show.title, ...rect(show), bar: rect(root.querySelector('.taskbar')) },
    desk: !!active && !!root.querySelector('.desk')?.contains(active),
    scripts: performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /^desktop(\.\w+)?\.js$/.test(n)),
    notepad: !!root.querySelector('.np textarea, textarea.np'),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-snap', {
    programs: [],
    fontCache: false,
    extraEntries: [{ path: '/usr/share/applications/term.desktop', data: '[Desktop Entry]\nType=Application\nName=Term\nExec=/opt/tests/wlwin Term term 300 200 1e1e1e /tmp/term.log\n', mode: 0o644 }],
  });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const shots = process.env.SNAP_SHOTS;
  const opened = [];
  const step = async (name, fn) => {
    try {
      await run(name, fn);
    } finally {
      for (const c of opened.splice(0)) await c.close().catch(() => {});
    }
  };
  /**
   * The layouts the screen's document gets from the display, held while `layouts.held` is set there (in the order they
   * came, the other messages not), and given on by `layouts.give()`: what arrives late in the page, made so.
   */
  const holdLayouts = () => {
    const d = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
    const layouts = (window.layouts = { held: false, queue: [], give: () => ((layouts.held = false), layouts.queue.splice(0).forEach((f) => f())) });
    Object.defineProperty(MessagePort.prototype, 'onmessage', {
      ...d,
      set(f) {
        d.set.call(this, f && ((ev) => (layouts.held && ev.data?.type === 'layout' ? layouts.queue.push(() => f(ev)) : f(ev))));
      },
    });
  };
  const open = async (scale = 1) => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale: 'en-US', ...(scale !== 1 && { deviceScaleFactor: scale }) });
    opened.push(context);
    await context.addInitScript(holdLayouts);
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
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 2500)}`);
    });
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const settled = (p, what, test) =>
    until(p, what, async () => {
      const ws = await windows(p);
      return test(ws) ? ws : null;
    }).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await windows(p))}`);
    });
  const of = (ws, id) => ws.find((w) => w.id === id);
  const call = (p, op, ...args) => p.evaluate(([op, args]) => window.box.display[op](...args), [op, args]);
  const layouts = (p, frame, what) => screenOf(p, frame).evaluate((what) => (what === 'hold' ? (window.layouts.held = true) : window.layouts.give()), what);
  const termLog = (p) => p.evaluate(() => window.box.readFile('/tmp/term.log', 'utf-8').catch(() => ''));
  const shot = async (p, name) => shots && (await p.screenshot({ path: `${shots}/${name}.png` }));

  /** boot(), enable(), attach() with the desktop in `lang`; Term's window, given the keyboard by a press on it. */
  const start = async (p, frame, lang, [w, h] = [W, H]) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, lang]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...(frame && { frame }) }));
        await box.display.enable();
        await box.display.attach(container, { desktop: { lang } });
        await box.writeFile('/root/a.txt', 'a\n');
      },
      [frame ? frameUrl : null, movable, w, h, lang],
    );
    const s = screenOf(p, frame);
    if (frame && s && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
    await until(p, 'Term', async () => await p.evaluate(() => window.box.display.launch('term.desktop').then(() => true, () => false)));
    const term = (await settled(p, "Term's window", (ws) => ws.some((w) => w.app === 'term.desktop'))).find((w) => w.app === 'term.desktop').id;
    if (s && !(frame && browserName === 'firefox')) await shows(p, frame, "Term's frame", (x) => x.frames.some((f) => f.id === term));
    return term;
  };
  const titleOf = (f) => ({ x: f.x + f.width / 2, y: f.y + 15 + (f.max ? 0 : 5) });
  const frameOf = (s, id) => s.frames.find((f) => f.id === id);

  /** A file window (drawn at once at the size it is given: wlwin keeps its own), placed. */
  const fileWindow = async (p, frame) => {
    const id = await call(p, 'openFiles', '/root');
    await call(p, 'update', id, { x: 300, y: 200, width: 360, height: 240 });
    await settled(p, 'the file window at 300, 200', (ws) => of(ws, id)?.x === 300 && of(ws, id).width === 360);
    await shows(p, frame, 'its frame', (x) => frameOf(x, id)?.shown);
    return id;
  };

  /**
   * Before any file window (the box has no ~/Desktop): the windows' script comes by itself and its keys work. One window: a
   * panel of one cell all the same. The keyboard is the panel's while it is up: Term hears Alt go down, then leave, then
   * nothing (not Ctrl+Alt+Q, not Esc) until enter (Esc: back to it; Alt let go: it, chosen).
   */
  const alone = async (p, frame, term) => {
    await shows(p, frame, 'desktop.files.js, no file window opened', (x) => x.scripts.includes('desktop.files.js'));
    await clickIn(p, ...(({ x, y }) => [x, y])(titleOf(frameOf(await state(p, frame), term))));
    for (const end of ['Escape', 'Alt']) {
      const from = (await termLog(p)).length;
      const heard = async () => (await termLog(p)).slice(from).split('\n').filter((l) => /^(key|enter|leave)\b/.test(l));
      await p.keyboard.down('Alt');
      await p.keyboard.press('PageDown');
      const s = await shows(p, frame, 'a panel of one', (x) => x.switcher);
      assert.deepEqual(s.switcher.cells.map((c) => [c.text, c.selected]), [['Term', true]]);
      await until(p, 'Term left', async () => (await heard()).includes('leave'));
      await p.keyboard.press('Control+KeyQ');
      await p.keyboard.press('KeyQ');
      if (end === 'Escape') await p.keyboard.press('Escape');
      await p.keyboard.up('Alt');
      await shows(p, frame, `${end}: no panel`, (x) => !x.switcher);
      await until(p, 'Term entered again', async () => (await heard()).includes('enter'));
      assert.deepEqual(await heard(), ['key 56 1', 'leave', 'enter'], end);
      await settled(p, 'Term with the keyboard', (ws) => of(ws, term).focused);
    }
  };

  /** Dragged to the left edge, off it, to the top; two presses on a tiled window. */
  const drags = async (p, frame) => {
    const term = await fileWindow(p, frame);
    let s = await state(p, frame);
    let at = titleOf(frameOf(s, term));
    await p.mouse.move(at.x, at.y);
    await p.mouse.down();
    await p.mouse.move(150, 300, { steps: 6 });
    await p.mouse.move(2, 300, { steps: 6 });
    const left = { x: 0, y: 0, width: W / 2, height: H - TASKBAR };
    s = await shows(p, frame, 'the preview at the left', (x) => x.snap?.width === left.width);
    assert.deepEqual((({ x, y, width, height }) => ({ x, y, width, height }))(s.snap), left);
    // Under the window moved, over the others; faded in, out of the pointer's way.
    assert.deepEqual([s.snap.z, s.snap.before, s.snap.events], [frameOf(s, term).z, term, 'none']);
    assert.match(s.snap.animation, /^h5box-snap 0\.12s$/);
    // No blur behind it: redrawn on every move while a window is dragged (frames of 33 ms at 1440 × 900 with it).
    assert.equal(s.snap.blur, 'none');
    const preview = s.snap;
    // (Pictures once faded in.)
    if (!frame && shots) await shows(p, frame, 'faded in', (x) => x.snap && !x.snap.fading).then(() => shot(p, 'snap-preview'));
    await p.mouse.up();
    await settled(p, 'tiled to the left', (ws) => of(ws, term).state === 'tiled-left');
    s = await shows(p, frame, 'the preview gone, the frame tiled', (x) => !x.snap && frameOf(x, term).max);
    const f = frameOf(s, term);
    // The frame where the preview was; no border, square corners; its button still "maximize".
    assert.deepEqual([f.x, f.y, f.width, f.height], [preview.x, preview.y, preview.width, preview.height]);
    assert.deepEqual([f.radius, f.maxLabel], ['0px', frame ? 'Maximize' : '最大化']);
    if (!frame) await shot(p, 'snap-tiled');
    // Dragged off: its size again, under the pointer.
    at = titleOf(f);
    await p.mouse.move(at.x, at.y);
    await p.mouse.down();
    await p.mouse.move(at.x + 100, at.y + 150, { steps: 6 });
    await p.mouse.move(600, 320, { steps: 4 });
    await p.mouse.up();
    let ws = await settled(p, 'normal again', (ws) => of(ws, term).state === 'normal' && of(ws, term).width === Math.round(360 / 1));
    s = await shows(p, frame, 'its frame under the pointer', (x) => ((f) => f && !f.max && f.x < 600 && f.x + f.width > 600 && f.y < 320 && f.y + 35 > 320)(frameOf(x, term)));
    // To the top: maximized.
    at = titleOf(frameOf(s, term));
    await p.mouse.move(at.x, at.y);
    await p.mouse.down();
    await p.mouse.move(500, 2, { steps: 8 });
    s = await shows(p, frame, 'the preview of the whole', (x) => x.snap?.width === W);
    assert.deepEqual([s.snap.x, s.snap.y, s.snap.height], [0, 0, H - TASKBAR]);
    await p.mouse.up();
    ws = await settled(p, 'maximized', (ws) => of(ws, term).state === 'maximized');
    s = await shows(p, frame, 'restore', (x) => !x.snap && frameOf(x, term).maxLabel === (frame ? 'Restore' : '还原'));
    // Tiled, then two presses on its title bar: maximized.
    await call(p, 'update', term, { state: 'tiled-right' });
    s = await shows(p, frame, 'tiled to the right', (x) => frameOf(x, term).x === W / 2);
    at = titleOf(frameOf(s, term));
    await p.mouse.dblclick(at.x, at.y);
    await settled(p, 'two presses: maximized', (ws) => of(ws, term).state === 'maximized');
    await call(p, 'update', term, { state: 'normal' });
    await settled(p, 'normal', (ws) => of(ws, term).state === 'normal');
    return term;
  };

  /** The panel: Alt+PageDown let go at once, held, Esc, a cell pressed; the program hears none of it. */
  const switching = async (p, frame, term, files, lang) => {
    // The desktop's own call (no public one), as a double press on a text file makes it.
    const note = await p.evaluate(() => window.box.link.call('display', 'openNotepad', '/root/a.txt', 'a.txt'));
    let ws = await settled(p, 'three windows, the notepad with the keyboard', (ws) => ws.length === 3 && of(ws, note)?.focused);
    await shows(p, frame, 'the notepad drawn', (x) => x.frames.length === 3);
    const order = (ws) => ws.map((w) => w.id);
    assert.deepEqual(order(ws), [term, files, note]);
    const focused = (ws) => ws.find((w) => w.focused)?.id;
    // At once: the one before.
    await p.keyboard.down('Alt');
    await p.keyboard.press('PageDown');
    let s = await shows(p, frame, 'the panel', (x) => x.switcher);
    assert.deepEqual([s.switcher.role, s.switcher.label], ['listbox', lang === 'zh' ? '切换窗口' : 'Switch windows']);
    assert.deepEqual(s.switcher.cells.map((c) => [c.role, c.selected, c.icon]), [['option', false, true], ['option', true, true], ['option', false, true]]);
    assert.equal(s.switcher.cells[0].text, 'a.txt');
    assert.equal(s.switcher.cells[2].text, 'Term');
    if (!frame) await shot(p, 'switch');
    await p.keyboard.up('Alt');
    ws = await settled(p, 'the file window', (ws) => focused(ws) === files);
    await shows(p, frame, 'the panel gone', (x) => !x.switcher);
    assert.deepEqual(order(ws), [term, note, files]);
    // Held: on to the third (Term), at the panel's end around to the first.
    await p.keyboard.down('Alt');
    await p.keyboard.press('PageDown');
    await p.keyboard.press('PageDown');
    s = await shows(p, frame, 'the third chosen', (x) => x.switcher?.cells[2].selected);
    await p.keyboard.press('PageDown');
    s = await shows(p, frame, 'around to the first', (x) => x.switcher?.cells[0].selected);
    await p.keyboard.press('PageUp');
    s = await shows(p, frame, 'back to the third', (x) => x.switcher?.cells[2].selected);
    await p.keyboard.up('Alt');
    ws = await settled(p, 'Term', (ws) => focused(ws) === term);
    assert.deepEqual(order(ws), [note, files, term]);
    // Esc: nothing changes, the keyboard back with Term (it hears enter: the display has had the Esc's word).
    const entered = (log) => log.split('\n').filter((l) => l === 'enter').length;
    const before = entered(await termLog(p));
    await p.keyboard.down('Alt');
    await p.keyboard.press('PageUp');
    s = await shows(p, frame, 'PageUp: the last', (x) => x.switcher?.cells[2].selected);
    await p.keyboard.press('Escape');
    await shows(p, frame, 'Esc: no panel', (x) => !x.switcher);
    await p.keyboard.up('Alt');
    await until(p, 'Term given the keyboard back', async () => entered(await termLog(p)) > before);
    ws = await windows(p);
    assert.deepEqual([order(ws), focused(ws)], [[note, files, term], term]);
    // A cell pressed: that one.
    await p.keyboard.down('Alt');
    await p.keyboard.press('PageDown');
    s = await shows(p, frame, 'the panel again', (x) => x.switcher);
    // (By its name: the panel lists the page's last layout, which may still be on its way here.)
    const cell = s.switcher.cells.find((c) => c.text === 'a.txt');
    await clickIn(p, cell.x + 20, cell.y + 20);
    ws = await settled(p, 'the notepad pressed', (ws) => focused(ws) === note).catch((err) => {
      throw new Error(`${err.message}; the panel: ${JSON.stringify(s.switcher.cells.map((c) => [c.text, c.selected]))}`);
    });
    await p.keyboard.up('Alt');
    await shows(p, frame, 'no panel', (x) => !x.switcher);
    // Twice at once, quicker than the layouts come back: the second goes back to where the first started.
    await shows(p, frame, 'the notepad on the page', (x) => frameOf(x, note)?.focused);
    await layouts(p, frame, 'hold');
    for (let i = 0; i < 2; i++) {
      await p.keyboard.down('Alt');
      await p.keyboard.press('PageDown');
      await shows(p, frame, 'a panel', (x) => x.switcher);
      await p.keyboard.up('Alt');
      await shows(p, frame, 'and gone', (x) => !x.switcher);
    }
    await layouts(p, frame, 'give');
    ws = await settled(p, 'twice at once: the notepad again', (ws) => focused(ws) === note && order(ws).at(-1) === note);
    // Term had the keyboard through all of it: it heard Alt, not PageDown (109), PageUp (104) or Esc (1).
    const log = await termLog(p);
    assert.ok(/^key 56 1$/m.test(log), `Term heard Alt: ${log}`);
    assert.ok(!/^key (109|104|1) /m.test(log), `Term heard none of the panel's keys: ${log}`);
    // The notepad (a window of the page's own, as the file window above): to the right edge and off again.
    let at = titleOf(frameOf(await state(p, frame), note));
    await p.mouse.move(at.x, at.y);
    await p.mouse.down();
    await p.mouse.move(W - 2, 300, { steps: 8 });
    s = await shows(p, frame, "the notepad's preview at the right", (x) => x.snap?.x === W / 2);
    if (!frame && shots) await shows(p, frame, 'faded in', (x) => x.snap && !x.snap.fading).then(() => shot(p, 'snap-preview-right'));
    await p.mouse.up();
    await settled(p, 'the notepad tiled to the right', (ws) => of(ws, note).state === 'tiled-right');
    s = await shows(p, frame, 'its frame there', (x) => !x.snap && frameOf(x, note)?.x === W / 2 && frameOf(x, note).max);
    at = titleOf(frameOf(s, note));
    await p.mouse.move(at.x, at.y);
    await p.mouse.down();
    await p.mouse.move(400, 300, { steps: 8 });
    await p.mouse.up();
    await settled(p, 'the notepad normal again', (ws) => of(ws, note).state === 'normal');
    await shows(p, frame, 'under the pointer', (x) => ((f) => f && !f.max && f.x < 400 && f.x + f.width > 400 && f.y < 300 && f.y + 35 > 300)(frameOf(x, note)));
    return { files, note };
  };

  /** Show desktop and back; a window opened meanwhile: all down again. */
  const showDesktop = async (p, frame, term, lang) => {
    let s = await state(p, frame);
    assert.deepEqual([s.show.label, s.show.title], lang === 'zh' ? ['显示桌面', '显示桌面'] : ['Show desktop', 'Show desktop']);
    // At the taskbar's right end, as high as it is, about 10 wide.
    assert.ok(Math.abs(s.show.x + s.show.width - (s.show.bar.x + s.show.bar.width)) < 1 && s.show.width === 10 && s.show.height >= s.show.bar.height - 1, JSON.stringify(s.show));
    const before = await windows(p);
    if (!frame) await shot(p, 'show-desktop-before');
    await clickIn(p, s.show.x + 5, s.show.y + s.show.height / 2);
    await settled(p, 'all minimized', (ws) => ws.every((w) => w.state === 'minimized'));
    s = await shows(p, frame, 'the desktop has the keyboard', (x) => x.desk);
    if (!frame) await shot(p, 'show-desktop-after');
    await clickIn(p, s.show.x + 5, s.show.y + s.show.height / 2);
    const back = await settled(p, 'back as they were', (ws) => ws.every((w) => w.state !== 'minimized') && ws.some((w) => w.focused));
    assert.deepEqual(back.map((w) => [w.id, w.focused]), before.map((w) => [w.id, w.focused]));
    // (The page acts on its last layout: as a person would, the next press once it shows them.)
    await shows(p, frame, 'shown on the page', (x) => x.frames.every((f) => f.shown) && x.frames.some((f) => f.focused));
    // Down, a window opened meanwhile: the next press puts it down too.
    await clickIn(p, s.show.x + 5, s.show.y + s.show.height / 2);
    await settled(p, 'all minimized again', (ws) => ws.every((w) => w.state === 'minimized'));
    const fresh = await call(p, 'openFiles', '/tmp');
    await settled(p, 'the new one shown', (ws) => of(ws, fresh)?.state === 'normal');
    await shows(p, frame, 'the new one on the page', (x) => frameOf(x, fresh)?.shown);
    await clickIn(p, s.show.x + 5, s.show.y + s.show.height / 2);
    await settled(p, 'down again, the new one too', (ws) => ws.every((w) => w.state === 'minimized'));
    await call(p, 'close', fresh);
    for (const w of before) await call(p, 'update', w.id, { focused: true });
    await settled(p, 'shown', (ws) => ws.every((w) => w.state !== 'minimized'));
    // Meta+D, where the browser gives it: the same.
    await call(p, 'update', term, { focused: true });
    await clickIn(p, ...(({ x, y }) => [x, y])(titleOf(frameOf(await state(p, frame), term))));
    await p.keyboard.press('Meta+KeyD');
    await settled(p, 'Meta+D: all minimized', (ws) => ws.every((w) => w.state === 'minimized'));
    await shows(p, frame, 'all minimized on the page', (x) => x.frames.every((f) => !f.shown));
    // Back, and Meta+← at once, before the layouts come (held): on Term, given the keyboard back, not on what the last
    // layout here says (none, or the first of those brought back).
    await layouts(p, frame, 'hold');
    await p.keyboard.press('Meta+KeyD');
    await p.keyboard.press('Meta+ArrowLeft');
    await layouts(p, frame, 'give');
    let ws = await settled(p, 'Meta+D: back, Term tiled to the left', (ws) => ws.every((w) => w.state !== 'minimized') && of(ws, term).focused && of(ws, term).state === 'tiled-left');
    assert.deepEqual(ws.filter((w) => w.state !== 'normal').map((w) => w.id), [term]);
    await shows(p, frame, 'Meta+ArrowLeft on the page', (x) => frameOf(x, term)?.max);
    // Meta+arrows: right, up, down (restored), down (minimized).
    for (const [key, want] of [['ArrowRight', 'tiled-right'], ['ArrowUp', 'maximized'], ['ArrowDown', 'normal'], ['ArrowDown', 'minimized']]) {
      await p.keyboard.press(`Meta+${key}`);
      await settled(p, `Meta+${key}: ${want}`, (ws) => of(ws, term).state === want);
      if (want !== 'minimized') await shows(p, frame, `Meta+${key} on the page`, (x) => frameOf(x, term)?.max === (want !== 'normal'));
    }
    // Alt+PageDown let go and Meta+← at once, before the layouts come: on the window chosen (the last layout here, the
    // panel's, has the keyboard in none).
    await shows(p, frame, 'Term minimized on the page', (x) => !frameOf(x, term)?.shown);
    await p.keyboard.down('Alt');
    await p.keyboard.press('PageDown');
    const chosen = (await shows(p, frame, 'the panel, the keyboard in no window', (x) => x.switcher && x.frames.every((f) => !f.focused))).switcher.cells.find((c) => c.selected).text;
    await layouts(p, frame, 'hold');
    await p.keyboard.up('Alt');
    await p.keyboard.press('Meta+ArrowLeft');
    await layouts(p, frame, 'give');
    ws = await settled(p, `${chosen} tiled to the left`, (ws) => ws.some((w) => w.title === chosen && w.focused && w.state === 'tiled-left'));
    assert.deepEqual(ws.filter((w) => w.state === 'tiled-left').map((w) => w.title), [chosen]);
  };

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      const lang = frame ? 'en' : 'zh';
      await step(`snap (${label}${frame ? '' : ', devicePixelRatio 1.25'}): the preview at the edge, tiled, dragged off, maximized at the top, two presses; Alt+PageDown through three windows; show desktop and back; Meta+keys`, async () => {
        // The page at 1.25: the preview and the frame let go agree to the pixel there too.
        const p = await open(frame ? 1 : 1.25);
        const term = await start(p, frame, lang);
        if (!screenOf(p, frame) || (frame && browserName === 'firefox')) {
          skip(`snap (${label}): its frames, its keys`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
          return;
        }
        await alone(p, frame, term);
        const files = await drags(p, frame);
        await switching(p, frame, term, files, lang);
        await showDesktop(p, frame, term, lang);
      });
    }
    // Many windows in a small screen: the panel scrolls, the cell chosen (PageUp: the last) in its sight.
    await step('snap (page, devicePixelRatio 1.25): the panel of many windows in a small screen', async () => {
      const p = await open(1.25);
      const term = await start(p, false, 'zh', [560, 330]);
      await alone(p, false, term);
      for (let i = 0; i < 11; i++) await call(p, 'openFiles', '/root');
      await shows(p, false, 'twelve frames', (x) => x.frames.length === 12);
      await p.keyboard.down('Alt');
      await p.keyboard.press('PageUp');
      const s = await shows(p, false, 'the panel, the last chosen', (x) => x.switcher?.cells[11].selected);
      const sw = s.switcher;
      const cell = sw.cells[11];
      assert.ok(sw.over && sw.y >= 0 && sw.y + sw.height <= 330, JSON.stringify(sw));
      assert.ok(cell.y >= sw.y && cell.y + cell.height <= sw.y + sw.height, JSON.stringify(sw));
      await shot(p, 'switch-many');
      await p.keyboard.press('Escape');
      await p.keyboard.up('Alt');
    });
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
