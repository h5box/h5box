// The desktop's own files (docs/desktop.md 文件窗口): the file windows and the desktop's icons, which are one view, in
// an empty embedding page (../embedders.mjs), in the page and in a frame on another origin. Its image is its own (the
// shared test image cache): the bundled toolbox, and wlwin (tests/programs/wlwin.c), a Wayland client without a library
// that writes what the display tells it to a file: the program whose window stands for any program's here.
//
// The keyboard: a press on a program's window gives it the keys (Delete, Ctrl+A, the arrows do nothing to a file window
// beside it); a press in a file window gives that the keys (the program hears the keyboard leave and gets none); a press
// on the desktop gives it to the desktop (no window has it). A file window is a window: moved by its title bar,
// maximized, minimized, back by its taskbar button, and the keys are its own again. No policy of the frame's is
// violated. Files and a folder dragged from the system go into the directory a file window shows, into a folder under
// the pointer, onto the desktop; never over a name that is there.
//
// What each browser lets a test make: Chromium, the browser's own drag of files of the disk (CDP's
// Input.dispatchDragEvent; ASCII names, as its headless shell gives no file for others), folders too; Firefox and
// WebKit, drags made in the page (DragEvents with a DataTransfer of files made in memory: no folders). Playwright's
// Firefox can neither evaluate in nor send input into a cross-origin frame: there the steps check what box.display says
// and skip the rest, with the reason.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, lateKeyboard, pressesReach } from '../frame-focus.mjs';

const W = 1100;
const H = 720;
/** Linux key codes, as wlwin prints them. */
const KEY = { Delete: 111, Control: 29, a: 30, ArrowDown: 108, b: 48 };
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** The files of the image's /opt/big: more than a listing gives. */
const BIG = 10050;

/**
 * In the page: boot() with `image`, from the origin the kernel is on (the frame's, in a frame), and a fixed container.
 */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.g = {
    boot: (options = {}) => {
      const frame = typeof options.frame === 'string' ? options.frame : options.frame?.url;
      return boot({ rootfs: new URL(`/${image}`, frame ?? location.href).href, ...options });
    },
    container(w, h) {
      let d = document.getElementById('screen');
      if (!d) {
        d = document.createElement('div');
        d.id = 'screen';
        document.body.append(d);
      }
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      return d;
    },
  };
}

/** In the document the screen is in: what the desktop and its file windows show. */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const middle = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const item = (b) => ({
    name: b.querySelector('span')?.textContent ?? '',
    // What a pointer on it says.
    title: b.title,
    cells: [...b.querySelectorAll('i')].map((i) => i.textContent),
    selected: b.classList.contains('selected'),
    // As what reads the page aloud is told: its role, and whether it is chosen.
    said: `${b.getAttribute('role')} ${b.getAttribute('aria-selected')}`,
    cut: b.classList.contains('cut'),
    drop: b.classList.contains('drop'),
    current: b.getAttribute('aria-current') === 'true',
    // Where it is taken hold of to be dragged: its name.
    grip: middle(b.querySelector('span')),
    rect: (({ left, top, width, height }) => [left, top, width, height])(b.getBoundingClientRect()),
    nameRight: b.querySelector('span')?.getBoundingClientRect().right ?? null,
    // Its name shown (not while it is being changed, under the box it is changed in).
    shown: getComputedStyle(b.querySelector('span')).visibility !== 'hidden',
    icon: (b.querySelector('img')?.src ?? '').split('').reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7),
    ...middle(b),
  });
  const active = root.activeElement;
  const button = (b) => ({ label: b.getAttribute('aria-label') ?? b.textContent, disabled: b.disabled, pressed: b.getAttribute('aria-pressed'), glyph: !!b.querySelector('svg'), ...middle(b) });
  return {
    desk: [...root.querySelectorAll('.desk .icon')].map(item),
    deskSaid: ((d) => `${d.getAttribute('role')} ${d.getAttribute('aria-multiselectable')} ${d.getAttribute('aria-label')}`)(root.querySelector('.desk')),
    deskRect: (({ left, top, width, height }) => [left, top, width, height])(root.querySelector('.desk').getBoundingClientRect()),
    // The pointer over the desktop's first icon (progress while an operation waits for its script).
    deskCursor: getComputedStyle(root.querySelector('.desk .icon') ?? root.querySelector('.desk')).cursor,
    windows: [...root.querySelectorAll('.fwin')].map((w) => {
      const r = w.getBoundingClientRect();
      const fv = w.querySelector('.fv');
      const view = fv.getBoundingClientRect();
      return {
        rect: [r.left, r.top, r.width, r.height],
        view: [view.left, view.top, view.width, view.height],
        scroll: [fv.scrollTop, fv.scrollHeight, fv.clientHeight],
        focused: w.classList.contains('focused'),
        shown: w.checkVisibility(),
        layout: fv.classList.contains('details') ? 'details' : 'icons',
        said: `${fv.getAttribute('role')} ${fv.getAttribute('aria-multiselectable')} ${fv.getAttribute('aria-label')}`,
        rows: [...w.querySelectorAll('.fv .icon')].map(item),
        groups: [...w.querySelectorAll('.fv-group')].map((g) => g.textContent),
        meters: [...w.querySelectorAll('.fv .icon [role="meter"]')].map((m) => [m.closest('.icon').querySelector('span').textContent, Number(m.getAttribute('aria-valuenow'))]),
        crumbs: [...w.querySelectorAll('.fw-addr button')].map((b) => ({ text: b.textContent, ...middle(b) })),
        address: w.querySelector('.fw-addr input')?.value ?? null,
        // All of what is typed there chosen (to type over).
        addressChosen: ((i) => !!i && i.selectionStart === 0 && i.selectionEnd === i.value.length)(w.querySelector('.fw-addr input')),
        addr: middle(w.querySelector('.fw-addr')),
        search: middle(w.querySelector('.fw-search')),
        buttons: [...w.querySelectorAll('.fw-nav .fw-b, .fw-cmd .fw-b, .fw-status .fw-b')].map(button),
        heads: [...w.querySelectorAll('.fw-head button')].map((b) => ({ text: b.textContent, sort: b.getAttribute('aria-sort'), ...middle(b) })),
        side: [...w.querySelectorAll('.fw-side button')].map((b) => ({ name: b.textContent, on: b.classList.contains('on'), drop: b.classList.contains('drop'), ...middle(b) })),
        status: w.querySelector('.fw-status').textContent,
        note: w.querySelector('.fv-note:not([hidden])')?.textContent ?? null,
        rename: w.querySelector('.fv-rename')?.value ?? null,
      };
    }),
    active: active ? `${active.localName}.${active.className}` : null,
    rename: root.querySelector('.desk .fv-rename')?.value ?? null,
    // The box a name is changed in (on the desktop or in a window): what it holds, how far that goes past its edges, its size.
    edit: ((t) => t && { value: t.value, over: [t.scrollWidth - t.clientWidth, t.scrollHeight - t.clientHeight], size: [t.clientWidth, t.clientHeight] })(root.querySelector('.fv-rename')),
    dialog: root.querySelector('.f-dialog:not(.fw-pre .f-dialog)')?.textContent ?? null,
    answers: [...root.querySelectorAll('.f-dialog footer button')].map((b) => ({ text: b.textContent, ...middle(b) })),
    props: (() => {
      const d = root.querySelector('.fw-props .f-dialog');
      if (!d) return null;
      const dts = [...d.querySelectorAll('dt')];
      // Modal: said so, and the keyboard in it (in this document: not gone out of a frame).
      const modal = d.getAttribute('aria-modal') === 'true' && d.contains(root.activeElement) && document.hasFocus();
      return { title: d.getAttribute('aria-label'), rows: dts.map((t) => [t.textContent, t.nextElementSibling.textContent]), meter: !!d.querySelector('[role="meter"]'), close: middle(d.querySelector('header button')), n: root.querySelectorAll('.fw-props').length, modal };
    })(),
    // The notepads (docs/desktop.md 记事本): what their text holds.
    notepads: [...root.querySelectorAll('.np')].map((n) => n.querySelector('textarea').value),
    preview: (() => {
      const d = root.querySelector('.fw-pre:not(.fw-props) .f-dialog');
      if (!d) return null;
      const c = d.querySelector('canvas');
      // Its parts one under the other inside it, the picture inside its part (to the half pixel).
      const [dr, hr, br, pr] = [d, d.querySelector('header'), d.querySelector('.body'), d.querySelector('canvas, img')].map((e) => e?.getBoundingClientRect());
      const within = (a, o) => a.left >= o.left - 0.5 && a.right <= o.right + 0.5 && a.top >= o.top - 0.5 && a.bottom <= o.bottom + 0.5;
      return {
        name: d.querySelector('strong').textContent, text: d.querySelector('pre')?.textContent ?? null, canvas: c ? [c.width, c.height] : null, image: d.querySelector('img')?.src.slice(0, 30) ?? null,
        note: d.querySelector('.note').textContent, body: d.querySelector('.body').textContent, said: d.querySelector('.body.said')?.textContent ?? null,
        fits: within(hr, dr) && within(br, dr) && br.top >= hr.bottom - 0.5 && (!pr || within(pr, br)) && within(dr, root.querySelector('.f-layer').getBoundingClientRect()),
        size: [Math.round(dr.width), Math.round(dr.height)],
      };
    })(),
    menu: [...root.querySelectorAll('.f-menu:not(.start)')].map((m) => [...m.querySelectorAll('button')].map((b) => ({ text: b.querySelector('span').textContent, hint: b.querySelector('small')?.textContent ?? null, disabled: b.disabled, checked: b.classList.contains('checked'), ...middle(b) }))),
    // What is said beside a drag: how many, and where it goes.
    ghost: ((g) => g && [...g.querySelectorAll(':scope > b, :scope > span')].map((e) => e.textContent).join(''))(root.querySelector('.f-ghost')),
    // What is dragged, as it is drawn: its rect, how see-through, its name, the rect of its count.
    drag: ((g) => {
      const c = g?.firstElementChild;
      if (!c) return null;
      const b = g.querySelector(':scope > b');
      const box = (e) => (({ left, top, right, bottom }) => [left, top, right, bottom])(e.getBoundingClientRect());
      // Nothing of it for a screen reader or the keyboard: hidden, inert, and the item's role, tab stop and title not copied.
      const kept = [c, ...c.querySelectorAll('*')].flatMap((e) => ['role', 'tabindex', 'title'].filter((a) => e.hasAttribute(a)));
      return { rect: box(c), opacity: Number(getComputedStyle(c).opacity), ground: [getComputedStyle(c).backgroundColor, getComputedStyle(c).borderTopColor, getComputedStyle(c).outlineStyle], name: c.querySelector('span')?.textContent ?? null, count: b?.textContent ? { text: b.textContent, rect: box(b) } : null, hidden: g.getAttribute('aria-hidden'), inert: g.inert, kept };
    })(root.querySelector('.f-ghost')),
    tasks: [...root.querySelectorAll('.f-task:not(.toast)')].map((t) => ({ text: t.textContent, hidden: t.hidden, failed: t.classList.contains('failed'), close: middle(t.querySelector('.x')) })),
    toast: root.querySelector('.toast:not([hidden])')?.textContent ?? null,
    // Whether a word of the toast or of a card is cut short where it shows (an ellipsis, or text beyond its box).
    clipped: [...root.querySelectorAll('.f-task:not([hidden]) :is(strong, small)')].filter((e) => e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 1).map((e) => e.textContent),
    toastAt: root.querySelector('.toast:not([hidden])') ? middle(root.querySelector('.toast:not([hidden])')) : null,
    panel: [...root.querySelectorAll('.panel .tasks button')].map((b) => ({ text: b.textContent, pressed: b.getAttribute('aria-pressed'), icon: (b.querySelector('img')?.src ?? '').split('').reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7), ...middle(b) })),
    // The taskbar's own buttons beside the windows' (the launcher, the failed operations' tray): nothing pinned there.
    own: [...root.querySelectorAll('.panel > button')].map((b) => b.className),
    tray: (() => {
      const t = root.querySelector('.panel .f-tray');
      return t && !t.hidden ? { label: t.getAttribute('aria-label'), open: t.getAttribute('aria-expanded') === 'true', ...middle(t) } : null;
    })(),
    launcher: root.querySelector('.launcher') ? middle(root.querySelector('.launcher')) : null,
    launcherMenu: [...root.querySelectorAll('.f-menu.start [role="menuitem"]')].map((b) => ({ text: b.textContent, ...middle(b) })),
    frames: [...root.querySelectorAll('.frame')].map((f) => ({ window: Number(f.dataset.window), rect: (({ left, top, width, height }) => [left, top, width, height])(f.getBoundingClientRect()), ...Object.fromEntries([...f.querySelectorAll('button')].map((b) => [b.className, middle(b)])) })),
    violations: window.violations ?? null,
    scripts: performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /^(desktop|desktop\.files|webwin)\.js$/.test(n)),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const entry = (name, exec, more = '') => ({ data: `[Desktop Entry]\nType=Application\nName=${name}\nExec=${exec}\n${more}`, mode: 0o644 });
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-files', {
    programs: [],
    fontCache: false,
    extraEntries: [
      { path: '/usr/share/applications/term.desktop', ...entry('Term', '/opt/tests/wlwin Term term 400 300 1e1e1e /tmp/term.log') },
      { path: '/etc/skel/Desktop/term.desktop', type: 'symlink', target: '/usr/share/applications/term.desktop' },
      // What opens a file by its type: an application out of the menus, and one in them; each writes the files it was started with.
      { path: '/usr/share/applications/words.desktop', ...entry('Words', '/opt/tests/wlwin Words words 300 200 224466 /tmp/words.log %f', `MimeType=${DOCX};\nNoDisplay=true\n`) },
      { path: '/usr/share/applications/sheets.desktop', ...entry('Sheets', '/opt/tests/wlwin Sheets sheets 300 200 226644 /tmp/sheets.log %f', `MimeType=${XLSX};application/vnd.ms-excel;\n`) },
      // A directory of more files than a listing gives (LIST_MAX, 10 000).
      ...Array.from({ length: BIG }, (_, i) => ({ path: `/opt/big/f${String(i).padStart(5, '0')}.txt`, data: '', mode: 0o644 })),
    ],
  });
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
  /** `timers`: the page's timers are the test's to run on (Playwright's clock, where it has one), for what takes seconds to happen. */
  let clock = null;
  const open = async (timers = false, deviceScaleFactor = 1) => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, deviceScaleFactor, locale: 'en-US', acceptDownloads: true });
    opened.push(context);
    clock = timers && context.clock ? context.clock : null;
    await clock?.install();
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    // The browser's file dialogs are the test's from the start: Playwright turns that on when the first listener comes,
    // and a press sent right after a waitForEvent('filechooser') can be ahead of it (the dialog then opens for no one).
    p.on('filechooser', () => {});
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  /** The document the screen is in: the page, or its frame on another origin (none where Playwright cannot reach it). */
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame) => screenOf(p, frame).evaluate(look);
  /** `test`'s first truthy answer (of the page's state, where it is asked for), within `ms`. */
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
      // The small things first: what is asked, said, open; then the windows and the desktop.
      const { desk, windows, frames, panel, ...rest } = (await state(p, frame).catch(() => null)) ?? {};
      throw new Error(`${err.message}: ${JSON.stringify({ ...rest, windows, desk })?.slice(0, 2500)}`);
    });
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const call = (p, fn, ...args) => p.evaluate(([fn, args]) => window.box.display[fn](...args), [fn, args]);
  const read = (p, file) => p.evaluate((f) => window.box.readFile(f, 'utf-8').catch(() => ''), file);
  const exists = (p, file) => p.evaluate((f) => window.box.exists(f), file);
  const focusOf = async (p) => (await windows(p)).map((w) => [w.kind ?? 'program', w.focused]);
  /** boot(), enable(), some files, attach() with the desktop: in this page, or in a frame on another origin. */
  /** `before` (a function for the page, given the box) makes more files before the desktop is there. */
  const start = async (p, frame, options = {}, before = null, boxOptions = {}) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, options, before, boxOptions]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...boxOptions, ...(frame && { frame }) }));
        await box.display.enable();
        // The applications read once: a new home gets the image's launchers on its desktop (then the test's own files).
        await box.display.apps();
        await box.exec('mkdir -p /root/Desktop/folder /root/docs/sub /root/empty');
        for (const [name, text] of [['a.txt', 'A'], ['b.txt', 'B'], ['c.md', '# C']]) await box.writeFile(`/root/docs/${name}`, text);
        await box.writeFile('/root/Desktop/note.txt', 'note');
        if (before) await new Function('box', `return (${before})(box)`)(box);
        await box.display.attach(container, { desktop: { lang: 'en' }, ...options });
      },
      [frame ? frameUrl : null, movable, W, H, options, before && String(before), boxOptions],
    );
    const s = screenOf(p, frame);
    // Every press of the mouse into the frame waits for the frame to have the pointer there (pointerReaches()).
    if (frame && s && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
    // What the frame's policy stops, if anything (Playwright's Firefox cannot be asked in a frame on another origin).
    if (s) await s.evaluate(() => {
      window.violations = [];
      document.addEventListener('securitypolicyviolation', (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
  };
  /** wlwin as a program started by hand: its window, placed at (140, 70); what it was told is in /tmp/term.log. */
  const program = async (p) => {
    await p.evaluate(() => {
      window.term = window.box.run('/opt/tests/wlwin', ['Term', 'term', '400', '300', '1e1e1e', '/tmp/term.log']);
    });
    const w = await until(p, "the program's window", async () => (await windows(p)).find((x) => x.appId === 'term'), 30000);
    await call(p, 'update', w.id, { x: 140, y: 70 });
    return w.id;
  };
  const told = async (p) => (await read(p, '/tmp/term.log')).trim().split('\n');
  const row = (s, name, w = 0) => s.windows[w].rows.find((r) => r.name === name);
  const press = async (p, key) => p.keyboard.press(key);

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
  const layouts = (p, frame, what) => screenOf(p, frame).evaluate((what) => (what === 'hold' ? (window.layouts.held = true) : window.layouts.give()), what);

  /** The keyboard between a program's window, a file window and the desktop; the file window as a window. */
  const keyboard = async (p, frame, label) => {
    await p.context().addInitScript(holdLayouts);
    await p.evaluate(holdLayouts);
    await start(p, frame);
    const reach = !!screenOf(p, frame) && !(frame && browserName === 'firefox');
    const term = await program(p);
    const fid = await call(p, 'openFiles', '/root/docs');
    await call(p, 'update', fid, { x: 580, y: 90, width: 480, height: 420 });
    // The file window: in the stack with the program's, on top with the keyboard; what box.display says of it.
    const w = (await windows(p)).find((x) => x.id === fid);
    assert.deepEqual([w.kind, w.path, w.pid, w.appId, w.app, w.focused, w.x, w.y, w.width, w.height], ['files', '/root/docs', 0, '', undefined, true, 580, 90, 480, 420]);
    await until(p, 'its title', async () => (await windows(p)).find((x) => x.id === fid).title === 'docs');
    if (!reach) {
      skip(`file windows (${label}): the keyboard, its view and its frame by the mouse`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
      await call(p, 'update', term, { focused: true });
      assert.deepEqual(await focusOf(p), [['files', false], ['program', true]]);
      await call(p, 'close', fid);
      assert.deepEqual((await windows(p)).map((x) => x.kind ?? 'program'), ['program']);
      await call(p, 'close', term);
      return;
    }
    let s = await shows(p, frame, 'the file window drawn', (x) => x.windows[0]?.rows.length === 4 && x.windows[0].rect[0] === 580 && x.windows[0].rect[2] === 480);
    assert.deepEqual(s.windows[0].rows.map((r) => r.name), ['sub', 'a.txt', 'b.txt', 'c.md'], 'directories first, then by name');
    assert.deepEqual([s.windows[0].crumbs.map((c) => c.text), s.windows[0].focused, s.windows[0].rect], [['This PC', 'File system', 'Home', 'docs'], true, [580, 90, 480, 420]]);
    assert.ok(s.scripts.includes('desktop.files.js'), `desktop.files.js with the first file window: ${s.scripts}`);
    assert.deepEqual(s.panel.map((b) => [b.text, b.pressed]), [['Term', 'false'], ['docs', 'true']]);

    // 1. A press on the program's window: the keys are its own, and do nothing to the file window beside it. The display's
    // layout that says so comes to the page after the keys have gone (held here: in a frame it came ~40 ms after the
    // press, after the keys had reached the program; read once before it, the file window still had the keyboard).
    await layouts(p, frame, 'hold');
    await clickIn(p, 300, 220);
    await until(p, 'the program has the keyboard', async () => JSON.stringify(await focusOf(p)) === JSON.stringify([['files', false], ['program', true]]));
    await shows(p, frame, 'the screen has the keyboard', (x) => /^(div\.screen|textarea\.ime)/.test(x.active ?? ''));
    for (const key of ['Delete', 'Control+a', 'ArrowDown']) await press(p, key);
    await until(p, 'the keys in the program', async () => (await told(p)).includes(`key ${KEY.ArrowDown} 0`));
    const heard = await told(p);
    for (const k of [KEY.Delete, KEY.Control, KEY.a, KEY.ArrowDown]) assert.ok(heard.includes(`key ${k} 1`) && heard.includes(`key ${k} 0`), `the program got key ${k}: ${heard.join(' | ')}`);
    await layouts(p, frame, 'give');
    s = await shows(p, frame, 'the file window no longer has the keyboard', (x) => !x.windows[0].focused);
    assert.deepEqual([s.windows[0].rows.filter((r) => r.selected || r.current), s.dialog], [[], null], 'nothing chosen, nothing asked in the file window');
    for (const f of ['a.txt', 'b.txt', 'c.md']) assert.ok(await exists(p, `/root/docs/${f}`));

    // 2. A press on a row of the file window: it has the keyboard (the program hears it leave), and the keys are its own.
    const lines = (await told(p)).length;
    await clickIn(p, row(s, 'a.txt').x, row(s, 'a.txt').y);
    await until(p, 'the file window has the keyboard', async () => JSON.stringify(await focusOf(p)) === JSON.stringify([['program', false], ['files', true]]));
    s = await shows(p, frame, 'the row chosen', (x) => row(x, 'a.txt').selected && x.windows[0].focused);
    assert.match(s.active, /^button\.icon/);
    // What reads the page aloud is told a list of options, the chosen one chosen (found in review: buttons without a role).
    assert.deepEqual([s.windows[0].said, row(s, 'a.txt').said, row(s, 'b.txt').said, s.deskSaid, s.desk[0].said], ['listbox true docs', 'option true', 'option false', 'listbox true Desktop', 'option false']);
    await until(p, 'the program heard the keyboard leave', async () => (await told(p)).slice(lines).includes('leave'));
    const after = (await told(p)).length;
    await press(p, 'ArrowDown');
    s = await shows(p, frame, 'the next row by the arrow', (x) => row(x, 'b.txt').selected && row(x, 'b.txt').current && !row(x, 'a.txt').selected);
    await press(p, 'Control+a');
    s = await shows(p, frame, 'all chosen by Ctrl+A', (x) => x.windows[0].rows.every((r) => r.selected));
    assert.match(s.windows[0].status, /4 items.*4 selected/);
    await press(p, 'Shift+Delete');
    s = await shows(p, frame, 'Shift+Delete asks first', (x) => x.dialog);
    assert.match(s.dialog, /permanently delete these 4 items/);
    await press(p, 'Escape');
    s = await shows(p, frame, 'Escape says no', (x) => !x.dialog);
    assert.match(s.active, /^button\.icon/, 'the keyboard back in the view');
    for (const f of ['a.txt', 'b.txt', 'c.md', 'sub']) assert.ok(await exists(p, `/root/docs/${f}`), `${f} is still there`);
    assert.deepEqual((await told(p)).slice(after).filter((l) => l.startsWith('key')), [], 'no key of these in the program');
    // The press and the keys in the file window are the user's (an agent's input waits after them).
    assert.equal((await p.evaluate(() => window.box.display.operator())).who, 'user');

    // 3. Back to the program by a press on it: the keys are its own again, the file window keeps what was chosen.
    await clickIn(p, 300, 220);
    await until(p, 'the program has the keyboard again', async () => (await told(p)).slice(after).includes('enter'));
    await press(p, 'b');
    await until(p, 'the key in the program', async () => (await told(p)).includes(`key ${KEY.b} 0`));
    s = await shows(p, frame, 'the file window no longer has the keyboard', (x) => !x.windows[0].focused);
    assert.equal(s.windows[0].rows.filter((r) => r.selected).length, 4, 'what was chosen stays chosen');

    // 4. A press on the desktop's icon: the desktop has the keyboard, no window has; its keys are the desktop's.
    const marks = (await told(p)).length;
    const note = s.desk.find((i) => i.name === 'note.txt');
    await clickIn(p, note.x, note.y);
    await until(p, 'no window has the keyboard', async () => (await focusOf(p)).every(([, f]) => !f));
    s = await shows(p, frame, "the desktop's icon chosen", (x) => x.desk.find((i) => i.name === 'note.txt').selected);
    assert.deepEqual(s.desk.map((i) => i.name), ['This PC', 'Recycle Bin', 'Browser', 'folder', 'note.txt', 'Term'], 'the system icons, the folder, then the file and the launcher by name');
    await until(p, 'the program heard the keyboard leave', async () => (await told(p)).slice(marks).includes('leave'));
    await press(p, 'ArrowDown');
    s = await shows(p, frame, "the desktop's next icon by the arrow", (x) => x.desk.find((i) => i.name === 'Term').selected);
    await press(p, 'ArrowUp');
    await press(p, 'Shift+Delete');
    s = await shows(p, frame, 'Shift+Delete on the desktop asks first', (x) => x.dialog);
    assert.match(s.dialog, /permanently delete .note\.txt./);
    await press(p, 'Escape');
    await shows(p, frame, 'Escape says no', (x) => !x.dialog);
    assert.ok(await exists(p, '/root/Desktop/note.txt'));
    assert.deepEqual((await told(p)).slice(marks).filter((l) => l.startsWith('key')), [], 'no key of these in the program');

    // A press on the desktop and one in the file window before the display has answered the first (both within one task
    // of the page's): the last one counts, the display has the keyboard in the file window.
    s = await state(p, frame);
    await clickIn(p, row(s, 'c.md').x, row(s, 'c.md').y);
    await until(p, 'the file window has the keyboard', async () => (await windows(p)).find((x) => x.id === fid).focused);
    s = await shows(p, frame, 'no preview: a press long after another is no double press', (x) => !x.preview && row(x, 'c.md').selected);
    await screenOf(p, frame).evaluate(() => {
      window.addEventListener('pointermove', (e) => (window.mouseId = e.pointerId), { capture: true, once: true });
    });
    await p.mouse.move(row(s, 'c.md').x + 3, row(s, 'c.md').y + 2);
    await screenOf(p, frame).evaluate(
      (points) => {
        const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
        for (const [x, y] of points) {
          const at = root.elementFromPoint(x, y);
          for (const type of ['pointerdown', 'pointerup']) at.dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true, cancelable: true, clientX: x, clientY: y, pointerId: window.mouseId, isPrimary: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0 }));
        }
      },
      [[note.x, note.y], [row(s, 'b.txt').x, row(s, 'b.txt').y]],
    );
    s = await shows(p, frame, 'the row of the last press chosen', (x) => row(x, 'b.txt').selected && x.desk.find((i) => i.name === 'note.txt').selected);
    await until(p, 'the last press counts: the file window has the keyboard', async () => (await windows(p)).find((x) => x.id === fid).focused, 5000);
    // (Another icon: a second press on the same one so soon would open it.)
    await clickIn(p, s.desk.find((i) => i.name === 'folder').x, s.desk.find((i) => i.name === 'folder').y);
    await until(p, 'no window has the keyboard', async () => (await focusOf(p)).every(([, f]) => !f));
    // The display gives the file window the keyboard (a program's window closed, update()) and the user presses on the
    // desktop before the page has heard of it: the press counts, the keys are the desktop's. Its layout held, the page
    // still has the desktop with the keyboard as the press comes (a press it did not tell, so had F2 rename in the window).
    await shows(p, frame, 'the page has heard that no window has it', (x) => !x.windows[0].focused);
    await layouts(p, frame, 'hold');
    await call(p, 'update', fid, { focused: true });
    await until(p, 'the display gave the file window the keyboard', async () => (await windows(p)).find((x) => x.id === fid).focused);
    await clickIn(p, note.x, note.y);
    await until(p, 'the press counts: no window has the keyboard', async () => (await focusOf(p)).every(([, f]) => !f));
    await layouts(p, frame, 'give');
    await press(p, 'F2');
    s = await shows(p, frame, 'its name to change, on the desktop', (x) => x.rename === 'note.txt' && !x.windows[0].focused);
    await press(p, 'Escape');
    await shows(p, frame, 'Escape: its name as it was', (x) => x.rename === null);

    // 5. The file window as a window: its title bar drags it (and raises it, with the keyboard), a double press maximizes,
    // its buttons restore and minimize it, its taskbar button brings it back, with the keyboard in its view.
    const settled = () => screenOf(p, frame).evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await settled();
    await p.mouse.move(700, 75);
    await p.mouse.down();
    await p.mouse.move(660, 105, { steps: 5 });
    await p.mouse.up();
    const moved = await until(p, 'dragged by its title bar', async () => {
      const x = (await windows(p)).find((y) => y.id === fid);
      return x.x === 540 && x;
    });
    assert.deepEqual([moved.y, moved.focused, (await windows(p)).at(-1).id], [120, true, fid]);
    s = await shows(p, frame, 'the keyboard in its view once the buttons are up', (x) => x.windows[0].focused && /^(button\.icon|div\.fv)/.test(x.active ?? ''));
    await p.mouse.dblclick(700, 105);
    await until(p, 'maximized by a double press', async () => (await windows(p)).find((x) => x.id === fid).state === 'maximized');
    s = await shows(p, frame, 'drawn maximized', (x) => x.windows[0].rect[2] === W);
    const buttons = () => shows(p, frame, 'its frame', (x) => x.frames.find((f) => f.window === fid && f.maximize?.x > 0)).then((x) => x.frames.find((f) => f.window === fid));
    await settled();
    await p.mouse.click((await buttons()).maximize.x, (await buttons()).maximize.y);
    await until(p, 'restored by its button', async () => (await windows(p)).find((x) => x.id === fid).state === 'normal');
    await settled();
    await p.mouse.click((await buttons()).minimize.x, (await buttons()).minimize.y);
    await until(p, 'minimized', async () => (await windows(p)).find((x) => x.id === fid).state === 'minimized');
    // The keyboard went to the window left on top (the program's): not into the view that is hidden.
    await until(p, 'the program has the keyboard', async () => (await windows(p)).find((x) => x.id === term).focused);
    s = await state(p, frame);
    const button = s.panel.find((b) => b.text === 'docs');
    await clickIn(p, button.x, button.y);
    await until(p, 'back by its taskbar button', async () => (await windows(p)).find((x) => x.id === fid).state === 'normal' && (await windows(p)).find((x) => x.id === fid).focused);
    s = await shows(p, frame, 'the keyboard in its view again', (x) => x.windows[0].focused && /^(button\.icon|div\.fv)/.test(x.active ?? ''));
    await press(p, 'Home');
    s = await shows(p, frame, 'a key in its view', (x) => row(x, 'sub').selected && x.windows[0].rows.filter((r) => r.selected).length === 1);
    // Enter goes into the directory; Backspace goes back; the display knows where it is.
    await press(p, 'Enter');
    s = await shows(p, frame, 'into the directory, the keyboard still in the view', (x) => x.windows[0].crumbs.at(-1).text === 'sub' && x.windows[0].note === 'This folder is empty.' && /^div\.fv/.test(x.active ?? ''));
    await until(p, 'the display has its directory', async () => (await windows(p)).find((x) => x.id === fid).path === '/root/docs/sub');
    assert.equal((await windows(p)).find((x) => x.id === fid).title, 'sub');
    await press(p, 'Backspace');
    await shows(p, frame, 'back', (x) => x.windows[0].crumbs.at(-1).text === 'docs' && x.windows[0].rows.length === 4);
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
    // Closed by its frame's button: gone from the stack; the program has the keyboard.
    await settled();
    await p.mouse.click((await buttons()).close.x, (await buttons()).close.y);
    await until(p, 'closed', async () => (await windows(p)).length === 1);
    await shows(p, frame, 'off the page', (x) => x.windows.length === 0);
    await call(p, 'close', term);
  };

  /** Files and a folder dragged from the system: into the directory shown, a folder under the pointer, the desktop. */
  const drops = async (p, frame, label) => {
    await start(p, frame);
    const reach = !!screenOf(p, frame) && !(frame && browserName === 'firefox');
    if (!reach) return skip(`file windows (${label}): drops from the system`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
    const fid = await call(p, 'openFiles', '/root/docs');
    await call(p, 'update', fid, { x: 420, y: 90, width: 640, height: 480 });
    // (Drawn where it was put: what is pressed and dropped on below goes by where its parts are.)
    let s = await shows(p, frame, 'the file window drawn', (x) => x.windows[0]?.rows.length === 4 && x.desk.length === 6 && x.windows[0].rect[0] === 420 && x.windows[0].rect[2] === 640);
    const real = browserName === 'chromium';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-shell-drop-'));
    fs.mkdirSync(path.join(dir, 'album', 'deep', 'empty'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'album', 'one.txt'), 'one');
    fs.writeFileSync(path.join(dir, 'album', 'deep', 'big.bin'), Buffer.alloc((1 << 20) + 9, 5));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'dropped');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new');
    const cdp = real ? await p.context().newCDPSession(p) : null;
    /**
     * A drag of `names` (of `dir`) dropped at (x, y): the browser's own where the test can make one, else events made in
     * the page with files made in memory (no folders). The dropEffect the page left at the last dragover, where it can be read.
     */
    const drop = async (x, y, names) => {
      if (cdp) {
        const data = { items: [], files: names.map((n) => path.join(dir, n)), dragOperationsMask: 1 };
        for (const type of ['dragEnter', 'dragOver', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x, y, data });
        return null;
      }
      const list = names.filter((n) => fs.statSync(path.join(dir, n)).isFile()).map((n) => ({ name: n, text: fs.readFileSync(path.join(dir, n), 'latin1') }));
      return screenOf(p, frame).evaluate(
        ([x, y, list]) => {
          const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
          const dt = new DataTransfer();
          for (const f of list) dt.items.add(new File([Uint8Array.from(f.text, (c) => c.charCodeAt(0))], f.name));
          const at = root.elementFromPoint(x, y);
          let effect = null;
          for (const type of ['dragenter', 'dragover', 'drop']) {
            const ev = new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y });
            at.dispatchEvent(ev);
            if (type === 'dragover') effect = [ev.defaultPrevented, dt.dropEffect];
          }
          return effect;
        },
        [x, y, list],
      );
    };
    const names = async (d) => (await p.evaluate((d) => window.box.readDirectory(d).then((list) => list.map((e) => e.name)), d)).sort();
    try {
      // 1. On the window's empty part: into the directory it shows; the name that is there becomes "a (2).txt".
      const [vx, vy, vw, vh] = s.windows[0].view;
      const effect = await drop(vx + vw / 2, vy + vh - 40, ['album', 'a.txt', 'new.txt']);
      // (WebKit lets a page set the effect only of a drag of the browser's own: one made in the page keeps "none".)
      if (effect) assert.deepEqual(effect, [true, browserName === 'webkit' ? 'none' : 'copy'], 'taken, as a copy, said at the dragover');
      const want = real ? ['a (2).txt', 'a.txt', 'album', 'b.txt', 'c.md', 'new.txt', 'sub'] : ['a (2).txt', 'a.txt', 'b.txt', 'c.md', 'new.txt', 'sub'];
      await until(p, 'the dropped files in the directory', async () => JSON.stringify(await names('/root/docs')) === JSON.stringify(want), 20000);
      assert.deepEqual([await read(p, '/root/docs/a.txt'), await read(p, '/root/docs/a (2).txt'), await read(p, '/root/docs/new.txt')], ['A', 'dropped', 'new']);
      if (real) {
        // The folder with all it holds: its files' bytes, its empty directory.
        await until(p, 'the folder whole', async () => (await exists(p, '/root/docs/album/deep/empty')) && (await p.evaluate(() => window.box.stat('/root/docs/album/deep/big.bin').then((st) => st.size, () => 0))) === (1 << 20) + 9, 20000);
        assert.equal(await read(p, '/root/docs/album/one.txt'), 'one');
        const big = await p.evaluate(() => window.box.readFile('/root/docs/album/deep/big.bin').then((b) => b.every((v) => v === 5)));
        assert.ok(big, 'the bytes of the large file');
      } else skip(`file windows (${label}): a folder dropped from the system`, `${browserName}: a test makes no drag of a folder there (only Chromium's own drag of the disk's files has entries)`);
      // What came is shown at once (the kernel says the directory changed), and chosen.
      s = await shows(p, frame, 'the dropped files listed and chosen', (x) => row(x, 'new.txt')?.selected && row(x, 'a (2).txt')?.selected && !row(x, 'a.txt').selected);
      // 2. On a folder's row: into that folder.
      await drop(row(s, 'sub').x, row(s, 'sub').y, ['new.txt']);
      await until(p, 'into the folder under the pointer', async () => JSON.stringify(await names('/root/docs/sub')) === JSON.stringify(['new.txt']));
      // 3. On the desktop's empty part: into ~/Desktop, and its icon comes; on a folder's icon: into it.
      await drop(300, 560, ['new.txt']);
      await until(p, 'onto the desktop', async () => (await names('/root/Desktop')).includes('new.txt'));
      s = await shows(p, frame, 'its icon on the desktop', (x) => x.desk.some((i) => i.name === 'new.txt'));
      const folder = s.desk.find((i) => i.name === 'folder');
      await drop(folder.x, folder.y, ['a.txt']);
      await until(p, "into the desktop's folder", async () => JSON.stringify(await names('/root/Desktop/folder')) === JSON.stringify(['a.txt']));
      // 4. On the window's bars and the taskbar: nothing is dropped, and nothing is left for the browser to open.
      if (!real) {
        const [wx, wy] = s.windows[0].rect;
        assert.deepEqual(await drop(wx + 300, wy + 55, ['new.txt']), [true, 'none'], "on the window's bar: not taken, not the browser's");
      }
      assert.deepEqual((await state(p, frame)).violations, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    // 5. drop: false: every drag is the embedding page's; the desktop and the file windows take none.
    await p.evaluate(() => window.box.display.detach());
    await p.evaluate(([w, h]) => window.box.display.attach(window.g.container(w, h), { desktop: { lang: 'en' }, drop: false }), [W, H]);
    await shows(p, frame, 'the desktop again', (x) => x.desk.length >= 4);
    const left = await screenOf(p, frame).evaluate(() => {
      const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'not-taken.txt'));
      return ['dragenter', 'dragover', 'drop'].map((type) => {
        const ev = new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: 300, clientY: 560 });
        root.elementFromPoint(300, 560).dispatchEvent(ev);
        return ev.defaultPrevented;
      });
    });
    assert.deepEqual(left, [false, false, false], 'drop: false: left to the page');
    await p.waitForTimeout(300);
    assert.ok(!(await exists(p, '/root/Desktop/not-taken.txt')));
  };

  const UNREACHABLE = "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)";
  const reachable = (p, frame) => !!screenOf(p, frame) && !(frame && browserName === 'firefox');
  // Playwright's WebKit has no origin private file system in a context that is not persistent: getDirectory() fails.
  const NO_OPFS = 'no origin private file system in this browser context';
  const hasOpfs = (p) => p.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false));
  const click = (p, o, options) => clickIn(p, o.x, o.y, options);
  const dbl = (p, o) => p.mouse.dblclick(o.x, o.y);
  /** A press with a key held (Control, Shift). */
  const clickWith = async (p, key, o) => {
    await p.keyboard.down(key);
    await p.mouse.click(o.x, o.y);
    await p.keyboard.up(key);
  };
  const cmd = (s, label, w = 0) => s.windows[w].buttons.find((b) => b.label === label);
  const entryOf = (s, text) => s.menu.flat().find((m) => m.text === text);
  /** The box a name is changed in holds all of it (a pixel of rounding). */
  const fits = (x) => x.edit && x.edit.over[0] <= 1 && x.edit.over[1] <= 1;
  const rowsOf = (s, w = 0) => s.windows[w].rows.map((r) => r.name);
  const dirNames = (p, d) => p.evaluate((d) => window.box.readDirectory(d).then((list) => list.map((e) => e.name).sort()), d);
  /** An empty place of the view of window `w`: near its bottom. */
  const blank = (s, w = 0) => ({ x: s.windows[w].view[0] + s.windows[w].view[2] / 2, y: s.windows[w].view[1] + s.windows[w].view[3] - 24 });
  /** A download the page starts by `act`: its name and its bytes as text. */
  const downloaded = async (p, act) => {
    const [d] = await Promise.all([p.waitForEvent('download'), act()]);
    return [d.suggestedFilename(), fs.readFileSync(await d.path(), 'latin1')];
  };

  /** The file window's own commands: its bars, its menus, its keys; what it previews; a file opened by its type. */
  const commands = async (p, frame, label) => {
    // How many icons the desktop had when the file windows' script was asked for (loaded once it is drawn, docs/desktop.md 数字).
    let drawn = null;
    await p.context().route(/\/desktop\.files\.js(\?[^/]*)?$/, async (route) => {
      drawn ??= ((x) => x?.desk.length ?? 0)(await state(p, frame).catch(() => null));
      await route.continue().catch(() => {});
    });
    // On the desktop from the start: a picture larger than the screen, one too large to decode (by what its file says:
    // 9000 by 9000; the file is its header alone), and a file named as a text that is none.
    await start(p, frame, {}, async (box) => {
      const c = new OffscreenCanvas(3000, 2000);
      const g = c.getContext('2d');
      g.fillStyle = '#36c';
      g.fillRect(0, 0, 3000, 2000);
      await box.writeFile('/root/Desktop/wide.png', new Uint8Array(await (await c.convertToBlob()).arrayBuffer()));
      const head = new Uint8Array(40);
      head.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x23, 0x28, 0, 0, 0x23, 0x28, 8, 2, 0, 0, 0]);
      await box.writeFile('/root/Desktop/huge.png', head);
      await box.writeFile('/root/Desktop/elf.txt', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]));
      // A link to a file of more than 64 MiB (found in review: the listing's size is the link's own, a few bytes).
      await box.writeFile('/tmp/big.raw', new Uint8Array(65 << 20));
      await box.symlink('/tmp/big.raw', '/root/Desktop/link.png');
    });
    if (!reachable(p, frame)) return skip(`file windows (${label}): the commands of a file window`, UNREACHABLE);
    await p.evaluate(async () => {
      const box = window.box;
      await box.writeFile('/root/docs/.secret', 'hidden');
      await box.writeFile('/root/docs/big.log', 'x'.repeat(5000));
      await box.writeFile('/root/docs/blob.bin', new Uint8Array([0, 1, 2, 3]));
      await box.writeFile('/root/docs/notes', 'plain words');
      await box.writeFile('/root/docs/r.docx', 'docx');
      await box.writeFile('/root/docs/t.xlsx', 'xlsx!');
      const c = new OffscreenCanvas(40, 30);
      const g = c.getContext('2d');
      g.fillStyle = '#c33';
      g.fillRect(0, 0, 40, 30);
      await box.writeFile('/root/docs/pic.png', new Uint8Array(await (await c.convertToBlob()).arrayBuffer()));
      await box.writeFile('/root/docs/pic.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="red"/></svg>');
    });
    // 0. Before there is any file window, from the desktop: what the desktop shows of a file comes with the windows'
    // module, its styles too (found in review: the picture lay over a frame of 400 by 40). A picture larger than the
    // screen is decoded no larger than it is shown; one too large to decode is only said to be; a file named as a text
    // that is none is said so, neither opened nor downloaded unasked.
    const icon = (x, name) => x.desk.find((i) => i.name === name);
    let s = await shows(p, frame, 'the files on the desktop', (x) => ['wide.png', 'huge.png', 'elf.txt', 'link.png'].every((n) => icon(x, n)));
    await until(p, "the file windows' script asked for", async () => drawn !== null);
    assert.equal(drawn, s.desk.length, 'not before the desktop was drawn');
    await dbl(p, icon(s, 'wide.png'));
    s = await shows(p, frame, 'the picture, from the desktop', (x) => x.preview?.canvas);
    assert.deepEqual([s.preview.name, s.preview.note, s.preview.fits, s.windows.length], ['wide.png', '3000 × 2000', true, 0], JSON.stringify(s.preview));
    assert.ok(s.preview.canvas[0] < 3000 && s.preview.canvas[0] >= s.preview.size[0] - 2 && Math.abs(s.preview.canvas[0] / s.preview.canvas[1] - 1.5) < 0.01, `drawn as large as it is shown, in its proportions: ${s.preview.canvas}`);
    assert.ok(s.preview.size[0] > 600 && s.preview.size[1] > 400, `its frame is as large as the picture in it: ${s.preview.size}`);
    await press(p, 'Escape');
    s = await shows(p, frame, 'closed', (x) => !x.preview);
    await dbl(p, icon(s, 'huge.png'));
    s = await shows(p, frame, 'too large a picture is said to be', (x) => x.preview?.said);
    assert.deepEqual([s.preview.said, s.preview.note, s.preview.canvas, s.preview.fits], ['This picture is too large to show here: it can be downloaded.', '9000 × 9000', null, true]);
    await press(p, 'Escape');
    s = await shows(p, frame, 'closed', (x) => !x.preview);
    await dbl(p, icon(s, 'link.png'));
    s = await shows(p, frame, 'too large a file behind a link is said to be', (x) => x.preview?.said);
    assert.deepEqual([s.preview.said, s.preview.canvas], ['This picture is too large to show here: it can be downloaded.', null]);
    await press(p, 'Escape');
    s = await shows(p, frame, 'closed', (x) => !x.preview);
    let downloads = 0;
    const counting = () => downloads++;
    p.on('download', counting);
    await dbl(p, icon(s, 'elf.txt'));
    s = await shows(p, frame, 'no text, whatever its name: said', (x) => x.toast === '“elf.txt” is not a text file: it was not opened.');
    p.off('download', counting);
    assert.equal(downloads, 0, 'not downloaded');

    const fid = await call(p, 'openFiles', '/root/docs');
    await call(p, 'update', fid, { x: 240, y: 50, width: 830, height: 600 });
    const ALL = ['sub', 'a.txt', 'b.txt', 'big.log', 'blob.bin', 'c.md', 'notes', 'pic.png', 'pic.svg', 'r.docx', 't.xlsx'];
    s = await shows(p, frame, 'the file window drawn', (x) => x.windows[0]?.rows.length === ALL.length && x.windows[0].rect[2] === 830);
    assert.deepEqual(rowsOf(s), ALL, 'directories first, then by name; none whose name starts with a dot');
    assert.deepEqual(ALL.map((n) => row(s, n).cells[1]), ['File folder', 'Text document', 'Text document', 'Text document', 'BIN file', 'Text document', 'File', 'Picture', 'Picture', 'Document', 'Spreadsheet']);
    assert.deepEqual(['sub', 'a.txt', 'big.log', 'blob.bin', 'notes'].map((n) => row(s, n).cells[2]), ['', '1 B', '4.9 KB', '4 B', '11 B']);
    assert.match(row(s, 'a.txt').cells[0], /\d/, 'when it was changed');
    assert.deepEqual([s.windows[0].layout, s.windows[0].status, s.windows[0].heads.map((h) => [h.text, h.sort])], ['details', '11 items', [['Name', 'ascending'], ['Date modified', 'none'], ['Type', 'none'], ['Size', 'none']]]);
    assert.deepEqual(s.windows[0].side.map((b) => [b.name, b.on]), [['Home', true], ['Desktop', false], ['Recycle Bin', false], ['This PC', false], ['File system', false]]);
    const off = (x) => Object.fromEntries(x.windows[0].buttons.map((b) => [b.label, b.disabled]));
    assert.deepEqual(off(s), { Back: true, Forward: true, Up: false, Refresh: false, New: false, Cut: true, Copy: true, Paste: true, Rename: true, Delete: true, Sort: false, View: false, 'Upload files': false, Download: true, Details: false, Icons: false }, 'with nothing chosen');
    // Backspace in a window just opened, which has nowhere to go back to: up; again: back to where it was.
    await press(p, 'Backspace');
    await shows(p, frame, 'up, with nowhere to go back to', (x) => x.windows[0].crumbs.at(-1).text === 'Home' && row(x, 'docs'));
    await press(p, 'Backspace');
    s = await shows(p, frame, 'back by the same key', (x) => x.windows[0].crumbs.at(-1).text === 'docs' && row(x, 'c.md') && !cmd(x, 'Forward').disabled);

    // 1. A new folder by the bar's menu: made by a free name, which is then typed over; by Ctrl+Shift+N, Escape keeps the name it got.
    await click(p, cmd(s, 'New'));
    s = await shows(p, frame, 'the menu of New', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.hint]), [['New folder', 'Ctrl+Shift+N'], ['New text document', null]]);
    await click(p, entryOf(s, 'New folder'));
    await shows(p, frame, 'the new folder, its name to type', (x) => x.windows[0].rename === 'New folder' && fits(x) && /^textarea\.fv-rename/.test(x.active ?? ''));
    await p.keyboard.type('proj');
    await press(p, 'Enter');
    s = await shows(p, frame, 'the folder by the name typed, chosen, with the keyboard', (x) => row(x, 'proj')?.selected && x.windows[0].rename === null && /^button\.icon/.test(x.active ?? ''));
    assert.deepEqual([await exists(p, '/root/docs/proj'), await exists(p, '/root/docs/New folder')], [true, false]);
    await press(p, 'Control+Shift+N');
    await shows(p, frame, 'another, by the keys', (x) => x.windows[0].rename === 'New folder');
    await press(p, 'Escape');
    s = await shows(p, frame, 'Escape leaves the name it got', (x) => x.windows[0].rename === null && row(x, 'New folder')?.selected);
    assert.ok(await exists(p, '/root/docs/New folder'));

    // 2. F2 renames in place, the name without its extension to type over; a name that is taken is refused, and said.
    await click(p, row(s, 'a.txt'));
    await press(p, 'F2');
    await shows(p, frame, 'its name to change', (x) => x.windows[0].rename === 'a.txt');
    await p.keyboard.type('b');
    await shows(p, frame, 'typed over the name, not the extension', (x) => x.windows[0].rename === 'b.txt');
    await press(p, 'Enter');
    s = await shows(p, frame, 'told that the name is taken', (x) => /already an item with that name/.test(x.toast ?? '') && /^button\.icon/.test(x.active ?? ''));
    assert.deepEqual([await read(p, '/root/docs/a.txt'), await read(p, '/root/docs/b.txt')], ['A', 'B'], 'nothing renamed, nothing replaced');
    // A press on what was said puts it away, the keyboard where it was.
    await click(p, s.toastAt);
    s = await shows(p, frame, 'put away by a press', (x) => !x.toast && /^button\.icon/.test(x.active ?? ''));
    await click(p, cmd(s, 'Rename'));
    await shows(p, frame, 'again, by the button', (x) => x.windows[0].rename === 'a.txt');
    await p.keyboard.type('alpha');
    await press(p, 'Enter');
    s = await shows(p, frame, 'renamed, still chosen', (x) => row(x, 'alpha.txt')?.selected && !row(x, 'a.txt'));
    assert.equal(await read(p, '/root/docs/alpha.txt'), 'A');
    await press(p, 'F2');
    await shows(p, frame, 'its name to change', (x) => x.windows[0].rename === 'alpha.txt');
    await p.keyboard.type('zzz');
    await press(p, 'Escape');
    s = await shows(p, frame, 'Escape changes nothing', (x) => x.windows[0].rename === null && row(x, 'alpha.txt')?.selected);
    assert.ok(!(await exists(p, '/root/docs/zzz.txt')));
    assert.deepEqual([off(s).Cut, off(s).Copy, off(s).Rename, off(s).Delete, off(s).Download, off(s).Paste], [false, false, false, false, false, true], 'with a file chosen');

    // 3. Copy and paste in the same directory: a copy beside it, "alpha (2).txt", chosen; cut shows faded, Escape takes it back.
    await click(p, cmd(s, 'Copy'));
    s = await shows(p, frame, 'something to paste', (x) => !cmd(x, 'Paste').disabled);
    await click(p, cmd(s, 'Paste'));
    s = await shows(p, frame, 'the copy beside it, chosen', (x) => row(x, 'alpha (2).txt')?.selected && !row(x, 'alpha.txt').selected);
    await press(p, 'Control+v');
    s = await shows(p, frame, 'another by the keys', (x) => row(x, 'alpha (3).txt')?.selected);
    assert.deepEqual([await read(p, '/root/docs/alpha (2).txt'), await read(p, '/root/docs/alpha (3).txt'), await read(p, '/root/docs/alpha.txt')], ['A', 'A', 'A']);
    await press(p, 'Control+x');
    s = await shows(p, frame, 'what is cut is faded', (x) => row(x, 'alpha (3).txt').cut);
    await press(p, 'Escape');
    s = await shows(p, frame, 'Escape takes the cut back', (x) => !row(x, 'alpha (3).txt').cut && cmd(x, 'Paste').disabled);

    // A folder pasted into itself: refused, and the card says what was wrong.
    await click(p, row(s, 'proj'));
    await press(p, 'Control+c');
    await press(p, 'Enter');
    s = await shows(p, frame, 'in the folder', (x) => x.windows[0].crumbs.at(-1).text === 'proj' && x.windows[0].note === 'This folder is empty.');
    await press(p, 'Control+v');
    s = await shows(p, frame, 'the card of what failed', (x) => x.tasks.some((t) => t.failed && !t.hidden));
    assert.match(s.tasks[0].text, /^Could not copy to proj.*subfolder of the source folder.*EINVAL/);
    await click(p, s.tasks[0].close);
    await shows(p, frame, 'put away', (x) => x.tasks.length === 0);
    assert.deepEqual(await dirNames(p, '/root/docs/proj'), []);
    await press(p, 'Backspace');
    s = await shows(p, frame, 'back', (x) => x.windows[0].crumbs.at(-1).text === 'docs' && row(x, 'alpha (3).txt'));

    // 4. Shift+Delete (Shift with the command too) asks first, of one and of several; Enter says yes.
    await click(p, row(s, 'alpha (2).txt'));
    await clickWith(p, 'Control', row(s, 'alpha (3).txt'));
    s = await shows(p, frame, 'two chosen', (x) => x.windows[0].rows.filter((r) => r.selected).length === 2);
    assert.match(s.windows[0].status, /2 selected\s+2 B/);
    await press(p, 'Shift+Delete');
    s = await shows(p, frame, 'asked of both', (x) => x.dialog);
    assert.match(s.dialog, /permanently delete these 2 items/);
    assert.deepEqual(s.answers.map((a) => a.text), ['Delete', 'Cancel']);
    await press(p, 'Enter');
    s = await shows(p, frame, 'both gone', (x) => !x.dialog && !row(x, 'alpha (2).txt') && !row(x, 'alpha (3).txt'));
    await click(p, row(s, 'New folder'));
    s = await shows(p, frame, 'the folder chosen', (x) => row(x, 'New folder').selected);
    await clickWith(p, 'Shift', cmd(s, 'Delete'));
    s = await shows(p, frame, 'asked of the folder', (x) => x.dialog);
    assert.match(s.dialog, /permanently delete .New folder./);
    await click(p, s.answers[0]);
    s = await shows(p, frame, 'the folder gone', (x) => !x.dialog && !row(x, 'New folder'));
    assert.deepEqual(await dirNames(p, '/root/docs'), ['.secret', 'alpha.txt', 'b.txt', 'big.log', 'blob.bin', 'c.md', 'notes', 'pic.png', 'pic.svg', 'proj', 'r.docx', 'sub', 't.xlsx']);

    // 5. The menu on a file, a folder, the view: by the other button and by the keys; Download hands the file to the browser.
    await click(p, row(s, 'b.txt'), { button: 'right' });
    s = await shows(p, frame, 'the menu of a file', (x) => x.menu.length === 1 && row(x, 'b.txt').selected);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.hint, m.disabled]), [['Open in Notepad', null, false], ['Cut', 'Ctrl+X', false], ['Copy', 'Ctrl+C', false], ['Rename', 'F2', false], ['Delete', 'Delete', false], ['Download', null, false], ['Properties', 'Alt+Enter', false]]);
    assert.deepEqual(await downloaded(p, () => click(p, entryOf(s, 'Download'))), ['b.txt', 'B']);
    await click(p, row(s, 'sub'), { button: 'right' });
    s = await shows(p, frame, 'the menu of a folder', (x) => x.menu.length === 1 && row(x, 'sub').selected);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.disabled]), [['Open', false], ['Open in new window', false], ['Cut', false], ['Copy', false], ['Rename', false], ['Delete', false], ['Download', true], ['Properties', false]]);
    await press(p, 'Escape');
    s = await shows(p, frame, 'Escape closes it, the keyboard back on the row', (x) => x.menu.length === 0 && /^button\.icon/.test(x.active ?? ''));
    await click(p, row(s, 'r.docx'), { button: 'right' });
    s = await shows(p, frame, 'the menu of a file an application opens', (x) => x.menu.length === 1);
    assert.equal(s.menu[0][0].text, 'Open with Words');
    await press(p, 'Escape');
    await shows(p, frame, 'closed', (x) => x.menu.length === 0);
    // By the keys: Shift+F10 on what is chosen; the arrows and Enter in it.
    await click(p, row(s, 'c.md'));
    await press(p, 'Shift+F10');
    await shows(p, frame, 'the menu by the keys', (x) => x.menu.length === 1 && /^div\.f-menu/.test(x.active ?? ''));
    for (const k of ['ArrowDown', 'ArrowDown', 'Enter']) await press(p, k);
    s = await shows(p, frame, 'Cut, chosen by the arrows and Enter', (x) => x.menu.length === 0 && row(x, 'c.md').cut && /^button\.icon/.test(x.active ?? ''));
    await press(p, 'Escape');
    // On the view itself: what it shows and how, and what goes into the directory.
    await click(p, blank(s), { button: 'right' });
    s = await shows(p, frame, 'the menu of the view', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.hint, m.disabled]), [['Undo Rename', 'Ctrl+Z', false], ['View', null, false], ['Sort', null, false], ['Refresh', 'F5', false], ['Paste', 'Ctrl+V', true], ['New folder', 'Ctrl+Shift+N', false], ['New text document', null, false], ['Upload files…', null, false], ['Open in new window', null, false]]);
    assert.equal(s.windows[0].rows.filter((r) => r.selected).length, 0, 'a press on no item chooses none');
    await p.mouse.move(entryOf(s, 'Sort').x, entryOf(s, 'Sort').y);
    s = await shows(p, frame, 'the menu beside it', (x) => x.menu.length === 2);
    assert.deepEqual(s.menu[1].map((m) => [m.text, m.checked]), [['Name', true], ['Date modified', false], ['Type', false], ['Size', false], ['Ascending', true], ['Descending', false]]);
    await click(p, s.menu[1].find((m) => m.text === 'Size'));
    s = await shows(p, frame, 'by size, the largest first', (x) => x.menu.length === 0 && x.windows[0].heads.find((h) => h.text === 'Size').sort === 'descending');
    assert.deepEqual(rowsOf(s).slice(0, 4), ['proj', 'sub', 'big.log', 'pic.png'], 'directories stay first, by name');

    // 6. The columns' names sort: again the other way round; another column, its own first way.
    await click(p, s.windows[0].heads.find((h) => h.text === 'Size'));
    s = await shows(p, frame, 'the smallest first', (x) => x.windows[0].heads.find((h) => h.text === 'Size').sort === 'ascending');
    assert.deepEqual(rowsOf(s).slice(0, 4), ['proj', 'sub', 'alpha.txt', 'b.txt'], 'those of one size by name');
    await click(p, s.windows[0].heads.find((h) => h.text === 'Type'));
    s = await shows(p, frame, 'by type', (x) => x.windows[0].heads.find((h) => h.text === 'Type').sort === 'ascending' && x.windows[0].heads.find((h) => h.text === 'Size').sort === 'none');
    await click(p, s.windows[0].heads.find((h) => h.text === 'Name'));
    s = await shows(p, frame, 'by name again', (x) => x.windows[0].heads.find((h) => h.text === 'Name').sort === 'ascending' && rowsOf(x)[2] === 'alpha.txt');

    // 7. Upload: the browser's own dialog; what it gives goes into the directory, never over a name that is there.
    const [chooser] = await Promise.all([p.waitForEvent('filechooser'), click(p, cmd(s, 'Upload files'))]);
    await chooser.setFiles([
      { name: 'up.txt', mimeType: 'text/plain', buffer: Buffer.from('uploaded') },
      { name: 'c.md', mimeType: 'text/markdown', buffer: Buffer.from('again') },
    ]);
    await until(p, 'the uploaded files', async () => (await read(p, '/root/docs/up.txt')) === 'uploaded' && (await read(p, '/root/docs/c (2).md')) === 'again');
    assert.equal(await read(p, '/root/docs/c.md'), '# C', 'nothing written over');
    s = await shows(p, frame, 'listed', (x) => row(x, 'up.txt') && row(x, 'c (2).md'));

    // A band drawn from a row's blank part (beyond its name) chooses the rows it touches; a press on the name drags the row.
    {
      const [from, to] = [row(s, 'big.log'), row(s, 'c.md')];
      await p.mouse.move(from.x + 150, from.y - 4);
      await p.mouse.down();
      await p.mouse.move(from.x + 210, to.y + 4, { steps: 5 });
      s = await shows(p, frame, 'the rows the band touches', (x) => x.windows[0].rows.filter((r) => r.selected).length === 4 && x.ghost === null);
      assert.deepEqual(s.windows[0].rows.filter((r) => r.selected).map((r) => r.name), ['big.log', 'blob.bin', 'c (2).md', 'c.md']);
      await p.mouse.up();
      await p.mouse.move(s.windows[0].view[0] + 60, from.y);
      await p.mouse.down();
      await p.mouse.move(s.windows[0].view[0] + 90, from.y + 40, { steps: 4 });
      s = await shows(p, frame, 'dragged by its name: the four chosen', (x) => x.ghost !== null);
      assert.match(s.ghost, /^4/);
      await press(p, 'Escape');
      await p.mouse.up();
      s = await shows(p, frame, 'let go', (x) => x.ghost === null);
    }

    // 8. Icons and details: the same items, the same things chosen, laid out the other way.
    await click(p, row(s, 'up.txt'));
    const bottom = s.windows[0].view[1] + s.windows[0].view[3];
    await click(p, cmd(s, 'Icons'));
    s = await shows(p, frame, 'as icons', (x) => x.windows[0].layout === 'icons' && cmd(x, 'Icons').pressed === 'true' && x.windows[0].rows[0].y === x.windows[0].rows[1].y);
    assert.ok(row(s, 'up.txt').selected && row(s, 'up.txt').cells.length === 0, 'chosen still; no cells');
    assert.equal(s.windows[0].view[1] + s.windows[0].view[3], bottom, 'the view fills the window to the same line (and from where the columns were named)');
    await press(p, 'ArrowLeft');
    s = await shows(p, frame, 'the arrows go across', (x) => row(x, 't.xlsx').selected && x.windows[0].rows.filter((r) => r.selected).length === 1);
    await press(p, 'ArrowRight');
    s = await shows(p, frame, 'and back', (x) => row(x, 'up.txt').selected && row(x, 'up.txt').current);
    await press(p, 'ArrowUp');
    s = await shows(p, frame, 'up a row: the one above it', (x) => x.windows[0].rows.find((r) => r.selected).x === row(x, 'up.txt').x && x.windows[0].rows.find((r) => r.selected).y < row(x, 'up.txt').y);
    await press(p, 'End');
    s = await shows(p, frame, 'End: the last', (x) => row(x, 'up.txt').selected);
    await click(p, cmd(s, 'View'));
    s = await shows(p, frame, 'the menu of View', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.hint, m.checked]), [['Details', null, false], ['Icons', null, true], ['Hidden items', 'Ctrl+H', false]]);
    await click(p, entryOf(s, 'Details'));
    s = await shows(p, frame, 'as details again', (x) => x.windows[0].layout === 'details' && cmd(x, 'Details').pressed === 'true');

    // 9. Hidden items: by the keys.
    await press(p, 'Control+h');
    s = await shows(p, frame, 'the name that starts with a dot', (x) => row(x, '.secret'));
    await press(p, 'Control+h');
    s = await shows(p, frame, 'hidden again', (x) => !row(x, '.secret'));

    // 10. The search narrows what is shown to the names that have it; Escape clears it, the keyboard back in the view.
    await press(p, 'Control+f');
    await shows(p, frame, 'the keyboard in the search', (x) => /^input\.fw-search/.test(x.active ?? ''));
    await p.keyboard.type('PIC');
    s = await shows(p, frame, 'only the names that have it', (x) => x.windows[0].rows.length === 2);
    assert.deepEqual([rowsOf(s), s.windows[0].status], [['pic.png', 'pic.svg'], '2 items']);
    await p.keyboard.type('zz');
    s = await shows(p, frame, 'none has it', (x) => x.windows[0].rows.length === 0);
    assert.equal(s.windows[0].note, 'No items match your search.');
    await press(p, 'Escape');
    s = await shows(p, frame, 'all again, the keyboard in the view', (x) => x.windows[0].rows.length === 14 && /^(button\.icon|div\.fv)/.test(x.active ?? ''));

    // 11. The address: typed (a directory; a file: its directory, the file chosen; none such: said), each name on the way a
    // button; back, forward and up by the keys and by the buttons; the places at the side.
    await press(p, 'Control+l');
    await shows(p, frame, 'the address to type', (x) => x.windows[0].address === '/root/docs' && /^input\./.test(x.active ?? ''));
    await p.keyboard.type('/root/Desktop/');
    await press(p, 'Enter');
    s = await shows(p, frame, 'there', (x) => x.windows[0].crumbs.at(-1).text === 'Desktop' && x.windows[0].rows.length === 7 && x.windows[0].address === null);
    assert.deepEqual([rowsOf(s), s.windows[0].side.find((b) => b.on).name, off(s).Back, off(s).Forward], [['folder', 'elf.txt', 'huge.png', 'link.png', 'note.txt', 'Term', 'wide.png'], 'Desktop', false, true]);
    await until(p, 'the display has its directory', async () => (await windows(p)).find((x) => x.id === fid).path === '/root/Desktop');
    await press(p, 'Alt+d');
    await shows(p, frame, 'the address to type', (x) => x.windows[0].address === '/root/Desktop');
    await p.keyboard.type('/root/docs/c.md');
    await press(p, 'Enter');
    s = await shows(p, frame, "a file's address: its directory, the file chosen", (x) => x.windows[0].crumbs.at(-1).text === 'docs' && row(x, 'c.md')?.selected);
    await press(p, 'F4');
    await shows(p, frame, 'the address to type', (x) => x.windows[0].address === '/root/docs');
    await p.keyboard.type('/root/nowhere');
    await press(p, 'Enter');
    // In words, the window where it was, what was typed there again and chosen, to change.
    s = await shows(p, frame, 'no such directory: said, and it stays', (x) => x.toast === 'Cannot find “/root/nowhere”.' && x.windows[0].address === '/root/nowhere' && x.windows[0].addressChosen && /^input\./.test(x.active ?? ''));
    await press(p, 'Escape');
    await shows(p, frame, 'where it was', (x) => x.windows[0].crumbs.at(-1)?.text === 'docs');
    await press(p, 'Alt+ArrowLeft');
    await shows(p, frame, 'back', (x) => x.windows[0].crumbs.at(-1).text === 'Desktop' && !cmd(x, 'Forward').disabled);
    await press(p, 'Alt+ArrowRight');
    s = await shows(p, frame, 'forward', (x) => x.windows[0].crumbs.at(-1).text === 'docs' && cmd(x, 'Forward').disabled);
    await press(p, 'Alt+ArrowUp');
    s = await shows(p, frame, 'up', (x) => x.windows[0].crumbs.at(-1).text === 'Home' && row(x, 'docs'));
    assert.deepEqual(rowsOf(s), ['Desktop', 'docs', 'empty', 'demo.sh', 'README.txt'], "the home directory, with what the image's has");
    await click(p, cmd(s, 'Back'));
    s = await shows(p, frame, 'back by the button', (x) => x.windows[0].crumbs.at(-1).text === 'docs');
    await click(p, s.windows[0].crumbs[1]);
    s = await shows(p, frame, "the address's first directory: the file system's root, This PC above it", (x) => x.windows[0].crumbs.length === 2 && row(x, 'root') && !cmd(x, 'Up').disabled);
    assert.equal(s.windows[0].side.find((b) => b.on).name, 'File system');
    await click(p, s.windows[0].side.find((b) => b.name === 'Home'));
    s = await shows(p, frame, 'home by its place', (x) => x.windows[0].crumbs.at(-1).text === 'Home' && row(x, 'docs'));
    await dbl(p, row(s, 'docs'));
    s = await shows(p, frame, 'into a folder by a double press', (x) => x.windows[0].crumbs.at(-1).text === 'docs' && row(x, 'c.md'));

    // 12. What no application opens is shown by the desktop itself: a text in the notepad (its own step:
    // 99-display-shell-notepad.mjs), a picture (drawn from its bytes), an SVG (as an image of its own text); a file whose
    // name says nothing, by what it starts with; anything else is downloaded.
    const notepadGoes = async () => {
      for (const w of (await windows(p)).filter((x) => x.kind === 'notepad')) await call(p, 'close', w.id);
      return shows(p, frame, 'the notepad closed', (x) => !x.notepads.length);
    };
    // The words of where the keyboard is (the double press's, the file window's id) late, after the call that opens the
    // notepad (Firefox, loaded, has it so at times): the notepad has the keyboard all the same, the file window not raised.
    await screenOf(p, frame).evaluate(lateKeyboard, [60, true]);
    await dbl(p, row(s, 'c.md'));
    s = await shows(p, frame, 'the text, in the notepad', (x) => x.notepads[0] === '# C');
    assert.equal(s.active, 'textarea.np-text');
    await screenOf(p, frame).evaluate(lateKeyboard, [0, true]);
    s = await notepadGoes();
    await click(p, row(s, 'pic.png'));
    await press(p, 'Enter');
    s = await shows(p, frame, 'the picture', (x) => x.preview?.canvas);
    assert.deepEqual([s.preview.name, s.preview.canvas, s.preview.note, s.preview.fits], ['pic.png', [40, 30], '40 × 30', true]);
    await press(p, 'Escape');
    s = await shows(p, frame, 'closed', (x) => !x.preview);
    await dbl(p, row(s, 'pic.svg'));
    s = await shows(p, frame, 'the SVG as an image', (x) => x.preview?.image);
    assert.match(s.preview.image, /^data:image\/svg\+xml;base64,/);
    await press(p, 'Escape');
    s = await shows(p, frame, 'closed', (x) => !x.preview);
    await dbl(p, row(s, 'notes'));
    s = await shows(p, frame, 'a file that starts as a text', (x) => x.notepads[0] === 'plain words');
    s = await notepadGoes();
    assert.deepEqual(await downloaded(p, () => dbl(p, row(s, 'blob.bin'))), ['blob.bin', '\x00\x01\x02\x03'], 'what it cannot show is downloaded');
    // Two presses on a file with a press elsewhere between them are no double press, however soon (found in review).
    await click(p, row(s, 'c.md'));
    await click(p, { x: 150, y: 400 });
    await click(p, row(s, 'c.md'));
    // A notepad these would have opened would be asked for ahead of the one a double press on another text opens now,
    // through the same calls in turn: by then it would be listed. Then a double press opens it, as the same press would
    // have (after a press on another file, which keeps the last press on c.md from making a double press with the first of these).
    await dbl(p, row(s, 'b.txt'));
    s = await shows(p, frame, 'the other text, in the notepad', (x) => x.notepads[0] === 'B');
    assert.deepEqual((await windows(p)).filter((x) => x.kind === 'notepad').map((x) => x.path), ['/root/docs/b.txt'], 'c.md chosen, not opened');
    s = await notepadGoes();
    await dbl(p, row(s, 'c.md'));
    s = await shows(p, frame, 'a double press opens it', (x) => x.notepads[0] === '# C');
    s = await notepadGoes();

    // 13. A file whose type an application is registered for opens in it: started with the file (its entry's %f).
    await dbl(p, row(s, 'r.docx'));
    const words = await until(p, "the application's window", async () => (await windows(p)).find((x) => x.appId === 'words'), 30000);
    await until(p, 'it was given the file', async () => (await read(p, '/tmp/words.log')).split('\n').includes('arg /root/docs/r.docx'));
    await call(p, 'close', words.id);
    await until(p, 'closed', async () => !(await windows(p)).some((x) => x.appId === 'words'));
    await click(p, row(s, 't.xlsx'));
    await press(p, 'Enter');
    const sheets = await until(p, 'another by Enter', async () => (await windows(p)).find((x) => x.appId === 'sheets'), 30000);
    await until(p, 'it was given the file', async () => (await read(p, '/tmp/sheets.log')).split('\n').includes('arg /root/docs/t.xlsx'));
    await call(p, 'close', sheets.id);
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
  };

  /**
   * Renaming in place (docs/desktop.md 文件窗口), in the words and at the device pixels given: the box holds the whole name,
   * its label not shown under it; it grows as it is typed into (an icon's down, by lines; a row's to the right); Enter gives
   * the name and the label back. On the desktop, in a window's icons and its details (a folder, a file).
   */
  const renames = async (p, frame, label, lang) => {
    const zh = lang === 'zh';
    const [folder, file, file2] = zh ? ['新建文件夹', '新建文本文档.txt', '新建文本文档 (2).txt'] : ['New folder', 'New Text Document.txt', 'New Text Document (2).txt'];
    await start(p, frame, { desktop: { lang } }, `async (box) => {
      await box.exec('mkdir -p "/root/docs/${folder}"');
      for (const f of ['/root/Desktop/${file}', '/root/docs/${file}', '/root/docs/${file2}']) await box.writeFile(f, '');
    }`);
    if (!reachable(p, frame)) return skip(`file windows (${label}): renaming in place`, UNREACHABLE);
    const fid = await call(p, 'openFiles', '/root/docs');
    await call(p, 'update', fid, { x: 300, y: 40, width: 760, height: 560 });
    // Where it was put: update() is in output pixels, the screen's document in CSS pixels (units), so 760 / the display's
    // scale wide. Playwright's deviceScaleFactor does not reach a frame on another origin: there the scale is 1
    // (99-display-window-scale.mjs has a frame at each scale).
    const units = Math.round(760 / (await p.evaluate(() => window.box.display.info())).scale);
    await shows(p, frame, 'the window where it was put', (x) => x.windows[0]?.rect[2] === units);
    const icon = (x, name) => x.desk.find((i) => i.name === name);
    const MORE = '一二三四五六七八九十百千';
    const once = async (where, find, name, down) => {
      let s = await shows(p, frame, `${where}: ${name} shown`, (x) => find(x, name));
      await click(p, find(s, name));
      await press(p, 'F2');
      s = await shows(p, frame, `${where}: ${name} to change`, (x) => x.edit?.value === name);
      assert.ok(fits(s), `${where}: all of ${name} in the box: ${JSON.stringify(s.edit)}`);
      assert.equal(find(s, name).shown, false, `${where}: its label not shown under the box`);
      // After what was chosen of it (the name without its extension): more than the box had room for; into a row's, pasted
      // in two lines (one, with a space).
      await press(p, 'ArrowRight');
      if (down) await p.keyboard.type(MORE);
      else await p.keyboard.insertText(`${MORE.slice(0, 6)}\n${MORE.slice(6)}`);
      const more = down ? MORE : `${MORE.slice(0, 6)} ${MORE.slice(6)}`;
      const dot = name.lastIndexOf('.');
      const to = dot > 0 ? `${name.slice(0, dot)}${more}${name.slice(dot)}` : `${name}${more}`;
      const t = await shows(p, frame, `${where}: typed into`, (x) => x.edit?.value === to);
      assert.ok(fits(t), `${where}: all of ${to} in the box: ${JSON.stringify(t.edit)}`);
      assert.ok(t.edit.size[down ? 1 : 0] > s.edit.size[down ? 1 : 0], `${where}: it grew ${down ? 'down' : 'to the right'}: ${s.edit.size} to ${t.edit.size}`);
      await press(p, 'Enter');
      await shows(p, frame, `${where}: renamed, its label back`, (x) => !x.edit && find(x, to)?.shown && !find(x, name));
    };
    // An input method's Enter and Esc are its own: while it composes, and Safari's Enter that ends it (keyCode 229, no
    // longer composing). Chromium: a composition of the browser's (CDP); elsewhere, the keys made in the page with isComposing.
    const d = await shows(p, frame, 'the desktop: the file', (x) => icon(x, file));
    await click(p, icon(d, file));
    await press(p, 'F2');
    await shows(p, frame, 'the desktop: to change', (x) => x.edit?.value === file);
    const cdp = browserName === 'chromium' ? await p.context().newCDPSession(p) : null;
    const imeKey = async (key, keyCode, composing) => {
      if (!cdp) return screenOf(p, frame).evaluate(([key, composing]) => {
        const t = document.querySelector('#screen > div')?.shadowRoot?.activeElement ?? document.body.lastElementChild.shadowRoot.activeElement;
        t.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, isComposing: composing, bubbles: true, cancelable: true, composed: true }));
      }, [key, composing]);
      if (composing) await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key, windowsVirtualKeyCode: keyCode });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: keyCode });
      if (composing) await cdp.send('Input.insertText', { text: '' });
    };
    for (const [key, keyCode, composing] of [['Enter', 13, true], ['Escape', 27, true], ...(cdp ? [['Enter', 229, false]] : [])]) {
      await imeKey(key, keyCode, composing);
      assert.ok((await state(p, frame)).edit, `the desktop: ${key} (${composing ? 'composing' : `keyCode ${keyCode}`}) left the box open`);
    }
    await cdp?.detach();
    await press(p, 'Escape');
    await shows(p, frame, 'the desktop: not renamed', (x) => !x.edit && icon(x, file)?.shown);
    assert.ok(await exists(p, `/root/Desktop/${file}`), 'the desktop: the file as it was');
    await once('the desktop', icon, file, true);
    await once('the details', row, folder, false);
    await once('the details', row, file, false);
    const s = await shows(p, frame, 'the window', (x) => x.windows[0]?.layout === 'details');
    await click(p, cmd(s, zh ? '图标' : 'Icons'));
    await shows(p, frame, 'as icons', (x) => x.windows[0].layout === 'icons');
    await once("the window's icons", row, file2, true);
    // This PC by its name in the desktop's language (any case), typed into the address.
    await press(p, 'Control+l');
    await shows(p, frame, 'the address to type', (x) => x.windows[0].address === '/root/docs');
    await p.keyboard.insertText(zh ? '此电脑' : 'THIS pc');
    await press(p, 'Enter');
    await until(p, 'This PC by its name', async () => (await windows(p)).find((w) => w.id === fid)?.path === '');
  };

  /** The desktop and a file window are one view: the same items, presses and keys, one clipboard, drags between them, both as the files are now. */
  const unity = async (p, frame, label) => {
    await start(p, frame);
    if (!reachable(p, frame)) return skip(`file windows (${label}): the desktop and a file window as one`, UNREACHABLE);
    // Storage of the embedder's, read-only: a place on the desktop and at the windows' side, another file system.
    await p.evaluate(() => window.box.mount('/mnt/usb', { type: 'files', files: [{ path: 'readme.txt', blob: new Blob(['ro']) }, { path: 'pics/p.txt', blob: new Blob(['p']) }] }));
    const fid = await call(p, 'openFiles', '/root/Desktop');
    await call(p, 'update', fid, { x: 420, y: 60, width: 660, height: 520 });
    const DESK = { x: 250, y: 540 };
    const icon = (x, name) => x.desk.find((i) => i.name === name);
    let s = await shows(p, frame, 'the desktop and a window on its directory, where it was put', (x) => x.windows[0]?.rows.length === 3 && x.desk.length === 7 && x.windows[0].side.length === 6 && x.windows[0].rect[0] === 420 && x.windows[0].rect[2] === 660);

    // 1. The same items: what ~/Desktop has, the launcher as its application, each by the same picture; the mount is a place of both.
    assert.deepEqual(s.desk.map((i) => i.name), ['This PC', 'Recycle Bin', 'Browser', 'usb', 'folder', 'note.txt', 'Term'], 'the system icons, the storage the embedder mounted, then what ~/Desktop has');
    assert.deepEqual(rowsOf(s), ['folder', 'note.txt', 'Term'], 'the window on ~/Desktop shows the same');
    for (const n of rowsOf(s)) assert.equal(row(s, n).icon, icon(s, n).icon, `${n}: the same picture in both`);
    assert.deepEqual(s.windows[0].side.map((b) => [b.name, b.on]), [['Home', false], ['Desktop', true], ['Recycle Bin', false], ['This PC', false], ['File system', false], ['usb', false]]);
    assert.equal(row(s, 'Term').cells[1], 'Shortcut');
    // Down each column from the top left, as a desktop's icons are (7 icons wrap the 7th to column 2 on a 640 px desktop).
    assert.ok(s.desk.every((i, k) => k === 0 || (i.x === s.desk[k - 1].x && i.y > s.desk[k - 1].y) || (i.x > s.desk[k - 1].x && i.y === s.desk[0].y)), 'column by column, from the top');

    // 2. The same presses: a double press on the launcher starts its program, from the window as from the desktop.
    for (const [where, at] of [['the window', row(s, 'Term')], ['the desktop', icon(s, 'Term')]]) {
      await dbl(p, at);
      const t = await until(p, `the program started from ${where}`, async () => (await windows(p)).find((x) => x.appId === 'term'), 30000);
      await call(p, 'close', t.id);
      await until(p, 'closed', async () => !(await windows(p)).some((x) => x.appId === 'term'));
    }

    // 3. The same keys: F2 on the desktop renames in place; the window shows the new name as it is given.
    await click(p, icon(s, 'note.txt'));
    await press(p, 'F2');
    await shows(p, frame, 'its name to change, on the desktop', (x) => x.rename === 'note.txt' && fits(x) && /^textarea\.fv-rename/.test(x.active ?? ''));
    await p.keyboard.type('memo');
    await press(p, 'Enter');
    s = await shows(p, frame, 'renamed, in both', (x) => icon(x, 'memo.txt')?.selected && row(x, 'memo.txt') && !row(x, 'note.txt') && /^button\.icon/.test(x.active ?? ''));
    assert.equal(await read(p, '/root/Desktop/memo.txt'), 'note');

    // 4. One clipboard: cut in a window, pasted on the desktop; copied on the desktop, pasted in the window (by the keys,
    // the bar's button, the menu); never over a name that is there.
    await click(p, s.windows[0].side.find((b) => b.name === 'Home'));
    s = await shows(p, frame, 'the home directory', (x) => row(x, 'docs'));
    await dbl(p, row(s, 'docs'));
    s = await shows(p, frame, 'its documents', (x) => x.windows[0].crumbs.at(-1).text === 'docs' && row(x, 'a.txt'));
    await click(p, row(s, 'a.txt'));
    await press(p, 'Control+x');
    s = await shows(p, frame, 'cut: faded', (x) => row(x, 'a.txt').cut);
    await click(p, DESK);
    await until(p, 'the desktop has the keyboard', async () => (await focusOf(p)).every(([, f]) => !f));
    await press(p, 'Control+v');
    s = await shows(p, frame, 'on the desktop, chosen; gone from the window', (x) => icon(x, 'a.txt')?.selected && !row(x, 'a.txt'));
    assert.deepEqual([await read(p, '/root/Desktop/a.txt'), await exists(p, '/root/docs/a.txt')], ['A', false]);
    assert.ok(cmd(s, 'Paste').disabled, 'what was cut is pasted once');
    await click(p, icon(s, 'memo.txt'));
    await press(p, 'Control+c');
    s = await shows(p, frame, "the window's Paste", (x) => !cmd(x, 'Paste').disabled);
    await click(p, blank(s));
    await until(p, 'the window has the keyboard', async () => (await windows(p)).find((x) => x.id === fid).focused);
    await press(p, 'Control+v');
    s = await shows(p, frame, 'copied into the window, chosen', (x) => row(x, 'memo.txt')?.selected);
    await click(p, cmd(s, 'Paste'));
    s = await shows(p, frame, 'again: beside it', (x) => row(x, 'memo (2).txt')?.selected);
    await click(p, DESK, { button: 'right' });
    s = await shows(p, frame, "the desktop's menu", (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.disabled]), [['Undo Move', false], ['Sort by', false], ['Refresh', false], ['Paste', false], ['New folder', false], ['New text document', false], ['Upload files…', false], ['Open in File Explorer', false]]);
    await click(p, entryOf(s, 'Paste'));
    s = await shows(p, frame, 'on the desktop: beside the one copied', (x) => icon(x, 'memo (2).txt')?.selected && x.menu.length === 0);
    assert.deepEqual(await dirNames(p, '/root/Desktop'), ['a.txt', 'folder', 'memo (2).txt', 'memo.txt', 'term.desktop']);
    assert.deepEqual(await dirNames(p, '/root/docs'), ['b.txt', 'c.md', 'memo (2).txt', 'memo.txt', 'sub']);

    // 5. Dragged between them: a move on one file system (said beside the pointer), a copy with Ctrl; Escape takes it
    // back; onto a folder, a place, a name of the address; never into itself.
    /** Presses on `from` and moves to `to` (`key` held on the way): what the page shows with the drag there. */
    /** `says`: what is said beside the pointer once it is there (the file system of where it goes may be asked first). */
    const dragTo = async (from, to, says, key) => {
      await p.mouse.move(from.x, from.y);
      await p.mouse.down();
      if (key) await p.keyboard.down(key);
      await p.mouse.move(from.x + 10, from.y + 8, { steps: 2 });
      await p.mouse.move(to.x, to.y, { steps: 6 });
      return shows(p, frame, `the drag says "${says}"`, (x) => x.ghost === says);
    };
    const letGo = async (key) => {
      await p.mouse.up();
      if (key) await p.keyboard.up(key);
      await shows(p, frame, 'let go', (x) => x.ghost === null);
    };
    s = await dragTo(row(s, 'b.txt').grip, DESK, 'Move to Desktop');
    await letGo();
    s = await shows(p, frame, 'moved to the desktop, chosen there', (x) => icon(x, 'b.txt')?.selected && !row(x, 'b.txt'));
    assert.deepEqual([await read(p, '/root/Desktop/b.txt'), await exists(p, '/root/docs/b.txt')], ['B', false]);
    s = await dragTo(icon(s, 'b.txt'), row(s, 'sub'), 'Move to sub');
    assert.equal(row(s, 'sub').drop, true, 'the folder under the pointer takes it, and shows it');
    await letGo();
    await until(p, 'into the folder of the window', async () => (await read(p, '/root/docs/sub/b.txt')) === 'B' && !(await exists(p, '/root/Desktop/b.txt')));
    s = await shows(p, frame, 'off the desktop', (x) => !icon(x, 'b.txt'));
    s = await dragTo(row(s, 'c.md').grip, DESK, 'Copy to Desktop', 'Control');
    await letGo('Control');
    s = await shows(p, frame, 'a copy on the desktop, the file where it was', (x) => icon(x, 'c.md')?.selected && row(x, 'c.md'));
    s = await dragTo(row(s, 'c.md').grip, DESK, 'Move to Desktop');
    await press(p, 'Escape');
    s = await shows(p, frame, 'Escape ends the drag', (x) => x.ghost === null);
    await p.mouse.up();
    await p.waitForTimeout(200);
    assert.deepEqual([await exists(p, '/root/docs/c.md'), (await dirNames(p, '/root/Desktop')).filter((n) => n.startsWith('c'))], [true, ['c.md']], 'nothing moved');
    // Two chosen go together (how many is on what is dragged); onto a place at the side.
    await click(p, row(s, 'memo.txt'));
    await clickWith(p, 'Control', row(s, 'memo (2).txt'));
    s = await shows(p, frame, 'two chosen', (x) => x.windows[0].rows.filter((r) => r.selected).length === 2);
    const home = s.windows[0].side.find((b) => b.name === 'Home');
    s = await dragTo(row(s, 'memo.txt').grip, home, '2Move to Home');
    assert.equal(s.windows[0].side.find((b) => b.name === 'Home').drop, true);
    await letGo();
    await until(p, 'both in the home directory', async () => (await exists(p, '/root/memo.txt')) && (await exists(p, '/root/memo (2).txt')) && !(await exists(p, '/root/docs/memo.txt')));
    s = await shows(p, frame, 'gone from the window', (x) => !row(x, 'memo.txt') && !row(x, 'memo (2).txt'));
    // Onto a name of the address: into that directory.
    s = await dragTo(row(s, 'c.md').grip, s.windows[0].crumbs[1], 'Move to File system');
    await letGo();
    await until(p, 'in the root directory', async () => (await read(p, '/c.md')) === '# C' && !(await exists(p, '/root/docs/c.md')));
    // A folder does not go into itself; what is where it would go has nowhere to go.
    s = await dragTo(icon(s, 'folder'), { x: icon(s, 'folder').x + 4, y: icon(s, 'folder').y + 30 }, '');
    await letGo();
    // Onto the desktop's blank, where it is: put there (docs/desktop.md 桌面图标的位置), away from where the others are dropped.
    s = await dragTo(icon(s, 'folder'), { x: 250, y: 300 }, '');
    await letGo();
    assert.ok(await exists(p, '/root/Desktop/folder'));
    s = await shows(p, frame, 'the folder where it was let go', (x) => Math.abs(icon(x, 'folder').x - 245) < 50 && Math.abs(icon(x, 'folder').y - 300) < 50);

    // 6. From another file system a drag copies (said so); into storage that is read-only nothing goes, and the card says why.
    await click(p, s.windows[0].side.find((b) => b.name === 'usb'));
    s = await shows(p, frame, "the embedder's storage", (x) => x.windows[0].crumbs.at(-1).text === 'usb' && row(x, 'readme.txt') && x.windows[0].side.find((b) => b.on).name === 'usb');
    assert.deepEqual(rowsOf(s), ['pics', 'readme.txt']);
    s = await dragTo(row(s, 'readme.txt').grip, DESK, 'Copy to Desktop');
    await letGo();
    s = await shows(p, frame, 'copied to the desktop', (x) => icon(x, 'readme.txt')?.selected && row(x, 'readme.txt'));
    assert.equal(await read(p, '/root/Desktop/readme.txt'), 'ro');
    await click(p, icon(s, 'memo.txt'));
    await press(p, 'Control+c');
    await click(p, blank(s));
    await until(p, 'the window has the keyboard', async () => (await windows(p)).find((x) => x.id === fid).focused);
    await press(p, 'Control+v');
    s = await shows(p, frame, 'the card of what failed', (x) => x.tasks.some((t) => t.failed && !t.hidden));
    assert.match(s.tasks[0].text, /^Could not copy to usb.*read-only.*EROFS/);
    assert.deepEqual(s.clipped, [], 'the card all in sight');
    assert.deepEqual(rowsOf(s), ['pics', 'readme.txt'], 'nothing came');
    // More of them: the newest four are in sight. After a while they are kept behind the taskbar's button, which shows
    // them again (found in review: they stayed, and filled the corner).
    for (let n = 2; n <= 6; n++) {
      await press(p, 'Control+v');
      await shows(p, frame, `${n} failed`, (x) => x.tasks.length === n && x.tasks.every((t) => t.failed));
    }
    s = await state(p, frame);
    // The taskbar's button counts them from the start (found in review: 0 while the cards were in sight).
    assert.deepEqual([s.tasks.map((t) => t.hidden), s.tray?.label, s.tray?.open], [[true, true, false, false, false, false], 'File operations that failed: 6', false]);
    if (clock) {
      await clock.fastForward(8100);
      s = await shows(p, frame, 'kept: out of sight, behind the button', (x) => x.tray && x.tasks.every((t) => t.hidden));
      assert.deepEqual([s.tray.label, s.tray.open], ['File operations that failed: 6', false]);
      await click(p, s.tray);
      s = await shows(p, frame, 'shown again, the newest four', (x) => x.tray.open && x.tasks.filter((t) => !t.hidden).length === 4);
      await click(p, s.tasks.at(-1).close);
      s = await shows(p, frame, 'one put away by its button', (x) => x.tasks.length === 5 && x.tray.label.endsWith(': 5'));
      await click(p, s.tray);
      s = await shows(p, frame, 'out of sight again', (x) => !x.tray.open && x.tasks.every((t) => t.hidden));
      await click(p, s.tray);
      s = await shows(p, frame, 'and back', (x) => x.tray.open);
    }
    for (let n = s.tasks.length; n > 0; n--) {
      await click(p, s.tasks.findLast((t) => !t.hidden).close);
      s = await shows(p, frame, `${n - 1} left`, (x) => x.tasks.length === n - 1);
    }
    assert.equal(s.tray, null, 'none kept: no button');
    // Cut where nothing can be removed, pasted on the desktop (found in review: copied, then failed, the clipboard emptied
    // as it began): a copy, said to be one; what was cut is cut until it is done.
    await click(p, row(s, 'readme.txt'));
    await press(p, 'Control+x');
    s = await shows(p, frame, 'cut: faded', (x) => row(x, 'readme.txt').cut);
    await click(p, DESK);
    await until(p, 'the desktop has the keyboard', async () => (await focusOf(p)).every(([, f]) => !f));
    await press(p, 'Control+v');
    s = await shows(p, frame, 'copied to the desktop, and said to be left where it was', (x) => icon(x, 'readme (2).txt')?.selected && x.toast && !row(x, 'readme.txt').cut);
    // All of it in sight (found in review: cut short before "and is still where it was").
    assert.deepEqual([s.toast, s.clipped], ['“readme.txt” is in a read-only location and cannot be moved away: it was copied here, and is still where it was.', []]);
    assert.deepEqual([rowsOf(s), s.tasks.filter((t) => t.failed), cmd(s, 'Paste').disabled], [['pics', 'readme.txt'], [], true], 'still there, nothing failed, pasted once');
    await click(p, s.toastAt);
    s = await shows(p, frame, 'the word put away', (x) => !x.toast);

    // 7. Both show the files as they are now: what a program in the box makes, writes and removes comes and goes by itself.
    await click(p, s.windows[0].side.find((b) => b.name === 'Desktop'));
    s = await shows(p, frame, 'the window on ~/Desktop again', (x) => x.windows[0].crumbs.at(-1).text === 'Desktop' && row(x, 'memo.txt'));
    // The same items; each in its own order: the window by its column (by name, folders first), the desktop by where they
    // are (down each column, then the next: one was put elsewhere on it, above), which is the order they are read in.
    const kinds = await p.evaluate(() => window.box.readDirectory('/root/Desktop'));
    const folders = new Set(kinds.filter((e) => e.type === 'directory').map((e) => e.name));
    const byName = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
    assert.deepEqual([...rowsOf(s)].sort(), s.desk.filter((i) => !['usb', 'Recycle Bin', 'This PC', 'Browser'].includes(i.name)).map((i) => i.name).sort(), 'the same items');
    assert.deepEqual(rowsOf(s), [...rowsOf(s)].sort((a, b) => folders.has(b) - folders.has(a) || byName.compare(a, b)), 'the window: by name, folders first');
    assert.deepEqual(s.desk.map((i) => i.name), [...s.desk].sort((a, b) => Math.round(a.x) - Math.round(b.x) || a.y - b.y).map((i) => i.name), 'the desktop: by where they are');
    await p.evaluate(() => window.box.exec('mkdir -p /root/Desktop/made /root/Desktop/up/mid/low && touch /root/Desktop/made.log'));
    s = await shows(p, frame, 'what a program made, in both', (x) => icon(x, 'made') && icon(x, 'made.log') && row(x, 'made') && row(x, 'made.log') && row(x, 'up'), 5000);
    assert.equal(row(s, 'made.log').cells[2], '0 B');
    await p.evaluate(() => window.box.writeFile('/root/Desktop/made.log', 'longer now'));
    s = await shows(p, frame, 'its size as it is written', (x) => row(x, 'made.log')?.cells[2] === '10 B', 5000);
    await p.evaluate(() => window.box.exec('rm -r /root/Desktop/made /root/Desktop/made.log'));
    s = await shows(p, frame, 'gone from both', (x) => !icon(x, 'made') && !icon(x, 'made.log') && !row(x, 'made') && !row(x, 'made.log'), 5000);
    // The directory a window shows goes: the window shows the one above it.
    await dbl(p, row(s, 'folder'));
    await shows(p, frame, 'in the folder', (x) => x.windows[0].crumbs.at(-1).text === 'folder');
    await p.evaluate(() => window.box.remove('/root/Desktop/folder', { recursive: true }));
    s = await shows(p, frame, 'its directory removed: the one above', (x) => x.windows[0].crumbs.at(-1).text === 'Desktop' && !row(x, 'folder') && !icon(x, 'folder'), 5000);
    await until(p, 'the display has it', async () => (await windows(p)).find((x) => x.id === fid).path === '/root/Desktop');
    // A directory above the one it shows is renamed (found in review: the window stayed on the path that led nowhere):
    // it shows the nearest directory above that is still there, and says so.
    for (const [name, holds] of [['up', 'mid'], ['mid', 'low'], ['low', null]]) {
      await dbl(p, row(s, name));
      s = await shows(p, frame, `in ${name}`, (x) => x.windows[0].crumbs.at(-1).text === name && (holds === null || row(x, holds)));
    }
    await p.evaluate(() => window.box.exec('mv /root/Desktop/up/mid /root/Desktop/up/renamed'));
    s = await shows(p, frame, 'the nearest directory above that is there', (x) => x.windows[0].crumbs.at(-1).text === 'up' && row(x, 'renamed') && x.toast, 5000);
    assert.equal(s.toast, '“low” is no longer where it was: this is “up”, above it.');
    await click(p, s.toastAt);
    await click(p, s.windows[0].side.find((b) => b.name === 'Desktop'));
    s = await shows(p, frame, 'the window on ~/Desktop again', (x) => x.windows[0].crumbs.at(-1).text === 'Desktop' && row(x, 'up') && !x.toast);
    // The storage unmounted: its place goes from both.
    await p.evaluate(() => window.box.unmount('/mnt/usb'));
    s = await shows(p, frame, 'the place gone', (x) => !icon(x, 'usb') && !x.windows[0].side.some((b) => b.name === 'usb'), 5000);

    // 8. No file explorer of its own on the taskbar or in the launcher (the file windows open from the desktop: This PC,
    // a folder; and by openFiles()): the launcher's menu is the task manager, browser, "connect a serial device" where the
    // browser has Web Serial (docs/serial.md), then the applications.
    assert.deepEqual(s.own, ['launcher', 'f-tray', 'show'], 'nothing pinned on the taskbar (show desktop at its end)');
    await click(p, s.launcher);
    s = await shows(p, frame, "the launcher's menu", (x) => x.launcherMenu.length > 0);
    const serial = (await screenOf(p, frame).evaluate(() => 'serial' in navigator)) ? ['Connect a serial device…'] : [];
    assert.deepEqual(s.launcherMenu.map((m) => m.text), ['Task Manager', 'Browser', ...serial, 'Sheets', 'Term'], 'the task manager, browser, the serial entry, then the applications in the menus');
    await p.keyboard.press('Escape');
    await shows(p, frame, "the launcher's menu closed", (x) => x.launcherMenu.length === 0);
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
  };

  /**
   * What is dragged goes under the pointer, held where it was pressed (as the file managers of Windows and macOS do): the
   * item as it is drawn, see-through, its size; a row of details by its picture and name only; several, by the one under
   * the pointer with their count at its top right. SHOTS=<dir>: each such drag drawn there, as a picture.
   */
  const ghosts = async (p, frame, label) => {
    await start(p, frame);
    if (!reachable(p, frame)) return skip(`file windows (${label}): what is dragged`, UNREACHABLE);
    const fid = await call(p, 'openFiles', '/root/docs');
    await call(p, 'update', fid, { x: 420, y: 60, width: 660, height: 520 });
    const icon = (x, name) => x.desk.find((i) => i.name === name);
    let s = await shows(p, frame, 'the desktop and a window on docs', (x) => icon(x, 'note.txt') && x.windows[0]?.rect[0] === 420 && row(x, 'a.txt'));
    /** Presses `item` at (dx, dy) of its top left, drags it on by (mx, my): what is dragged must be held at that point. */
    const held = async (item, dx, dy, mx, my, shot) => {
      const [x0, y0] = [item.rect[0] + dx, item.rect[1] + dy];
      await p.mouse.move(x0, y0);
      await p.mouse.down();
      await p.mouse.move(x0 + 10, y0 + 8, { steps: 2 });
      await p.mouse.move(x0 + mx, y0 + my, { steps: 4 });
      const d = (await shows(p, frame, `${item.name} dragged`, (x) => x.drag)).drag;
      const off = [d.rect[0] - (x0 + mx), d.rect[1] - (y0 + my)];
      assert.ok(Math.abs(off[0] + dx) <= 1 && Math.abs(off[1] + dy) <= 1, `${item.name}: held at (${dx}, ${dy}) of it, as pressed; it is at ${off.map((v) => -v)}`);
      assert.deepEqual([d.hidden, d.inert, d.kept], ['true', true, []], `${item.name}: what is dragged is nothing to a screen reader or the keyboard`);
      assert.deepEqual(d.ground, ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)', 'none'], `${item.name}: what is dragged is its picture and name, without the ground and edge of one chosen or the ring of the one the keyboard is at`);
      // Its count and what is said below it as well (the frame is at the page's top left).
      if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, `ghost-${label}-${shot}.png`), clip: { x: d.rect[0] - 16, y: d.rect[1] - 16, width: Math.max(d.rect[2] - d.rect[0], 220) + 32, height: d.rect[3] - d.rect[1] + 60 } });
      // Let go where it was: nothing to do.
      await p.mouse.move(x0, y0, { steps: 4 });
      await p.mouse.up();
      await shows(p, frame, 'let go', (x) => x.drag === null);
      return d;
    };

    // An icon of the desktop: its size, its name, see-through.
    let d = await held(icon(s, 'note.txt'), 20, 14, 220, 160, 'desktop');
    const n = icon(s, 'note.txt');
    assert.ok(Math.abs(d.rect[2] - d.rect[0] - n.rect[2]) <= 1 && Math.abs(d.rect[3] - d.rect[1] - n.rect[3]) <= 1, `the size of the icon: ${d.rect}, ${n.rect}`);
    assert.equal(d.name, 'note.txt');
    assert.ok(d.opacity >= 0.5 && d.opacity < 1, `see-through: ${d.opacity}`);
    assert.equal(d.count, null, 'one: no count');

    // A row of details, by its name: its picture and name only, the pointer on it or just beyond.
    const a = row(s, 'a.txt');
    d = await held(a, a.grip.x - a.rect[0] + 6, 9, -260, 180, 'details');
    assert.equal(d.name, 'a.txt');
    assert.ok(d.rect[2] - d.rect[0] < a.rect[2] / 2 && Math.abs(d.rect[2] - d.rect[0] - (a.nameRight - a.rect[0])) <= 24, `the picture and the name of the row: ${d.rect}, ${a.rect}`);

    // Two chosen: the one under the pointer, their count at its top right.
    await click(p, a);
    await clickWith(p, 'Control', row(s, 'c.md'));
    s = await shows(p, frame, 'two chosen', (x) => x.windows[0].rows.filter((r) => r.selected).length === 2);
    const c = row(s, 'c.md');
    d = await held(c, 14, 12, -300, 120, 'two');
    assert.equal(d.name, 'c.md', 'the one under the pointer');
    assert.equal(d.count?.text, '2');
    const [r, k] = [d.rect, d.count.rect];
    assert.ok(k[0] > r[0] + (r[2] - r[0]) / 2 && Math.abs(k[2] - r[2]) <= 12 && Math.abs(k[1] - r[1]) <= 12, `the count at the top right: ${k}, ${r}`);

    // As icons: the same.
    await click(p, cmd(s, 'Icons'));
    s = await shows(p, frame, 'as icons', (x) => x.windows[0].layout === 'icons' && x.windows[0].rows[0].y === x.windows[0].rows[1].y);
    const b = row(s, 'b.txt');
    d = await held(b, 30, 50, -320, 60, 'icons');
    assert.ok(Math.abs(d.rect[2] - d.rect[0] - b.rect[2]) <= 1 && Math.abs(d.rect[3] - d.rect[1] - b.rect[3]) <= 1, `the size of the icon: ${d.rect}, ${b.rect}`);
    assert.equal(d.name, 'b.txt');
    assert.deepEqual([await dirNames(p, '/root/docs'), await dirNames(p, '/root/Desktop')], [['a.txt', 'b.txt', 'c.md', 'sub'], ['folder', 'note.txt', 'term.desktop']], 'each let go where it was: nothing moved');

    // The pointer's capture lost on the way (taken by the page), and the window dragged from closed on the way: the drag ends there.
    const screen = screenOf(p, frame);
    await screen.evaluate(() => {
      const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
      root.addEventListener('gotpointercapture', (e) => (window.captured = { el: e.composedPath()[0], id: e.pointerId }), true);
    });
    const away = async (item, what, how) => {
      await p.mouse.move(item.x, item.y);
      await p.mouse.down();
      await p.mouse.move(item.x + 40, item.y + 30, { steps: 4 });
      await shows(p, frame, `${item.name} dragged`, (x) => x.drag);
      await how();
      // The browser tells of a capture lost as the pointer next moves.
      await p.mouse.move(item.x + 60, item.y + 40, { steps: 2 });
      await shows(p, frame, `${what}: nothing dragged any more`, (x) => x.drag === null && x.ghost === null);
      // Let go over the desktop: nothing moved.
      await p.mouse.move(200, 400, { steps: 2 });
      await p.mouse.up();
    };
    s = await state(p, frame);
    await away(row(s, 'a.txt'), 'the capture lost', () => screen.evaluate(() => window.captured.el.releasePointerCapture(window.captured.id)));
    await away(row(s, 'b.txt'), 'its window closed', () => call(p, 'close', fid));
    assert.deepEqual([await dirNames(p, '/root/docs'), await dirNames(p, '/root/Desktop')], [['a.txt', 'b.txt', 'c.md', 'sub'], ['folder', 'note.txt', 'term.desktop']], 'nothing moved');
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
  };

  /** More than there is room for: the desktop's last tile; a directory of ten thousand, of which only what is in sight is in the page. */
  /**
   * The file windows' script, which the operations' engine comes with (desktop.files.js): one that failed is asked for
   * again by the next operation, its failure said in the desktop's words (not when it was only asked for ahead); while
   * an operation waits for it the pointer says so. What was replaced after it was listed is not put into the trash; a
   * Ctrl+Z while a question is open undoes nothing, then or later.
   */
  const late = async (p, frame, label) => {
    const asked = [];
    let failed = 0;
    let letGo = null;
    await p.context().route(/\/desktop\.files\.js(\?[^/]*)?$/, async (route) => {
      const n = asked.push(route.request().url());
      if (n <= 2) return route.abort('failed');
      if (n === 3) await new Promise((r) => (letGo = r));
      return route.continue();
    });
    p.on('requestfailed', (r) => /\/desktop\.files\.js/.test(r.url()) && failed++);
    await start(p, frame, {}, async (box) => {
      for (const n of ['w.txt', 'x.txt', 'y.txt', 'z.txt']) await box.writeFile(`/root/Desktop/${n}`, n);
    });
    if (!reachable(p, frame)) return skip(`file windows (${label}): the file windows' script failed, then late`, UNREACHABLE);
    const icon = (x, name) => x.desk.find((i) => i.name === name);
    const settled = () => screenOf(p, frame).evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    let s = await shows(p, frame, 'the desktop', (x) => icon(x, 'z.txt'));
    const normal = s.deskCursor;
    assert.notEqual(normal, 'progress');
    // 1. Asked for ahead once the desktop is drawn; that it failed is not said, nor does the pointer wait for it.
    await until(p, 'the first request failed', async () => failed === 1);
    await settled();
    s = await state(p, frame);
    assert.deepEqual([s.toast, s.deskCursor, asked.length], [null, normal, 1]);
    // 2. Chosen, nothing asked for; Delete: asked for again (the browser keeps the address that failed as failed), failed
    // again: said so, nothing gone.
    await click(p, icon(s, 'x.txt'));
    await settled();
    assert.equal(asked.length, 1);
    await press(p, 'Delete');
    s = await shows(p, frame, 'said that it was not loaded', (x) => x.toast);
    assert.deepEqual([s.toast, asked.length, s.deskCursor, await exists(p, '/root/Desktop/x.txt')], ['The file operations could not be loaded. Try again.', 2, normal, true]);
    // 3. Delete again: asked for a third time, late; the pointer says that it waits. Meanwhile x.txt is replaced by another.
    await press(p, 'Delete');
    await until(p, 'the third request', async () => letGo);
    s = await shows(p, frame, 'the pointer waits', (x) => x.deskCursor === 'progress');
    await p.evaluate(() => window.box.exec('mv /root/Desktop/x.txt /root/x-old.txt && echo -n other > /root/Desktop/x.txt'));
    letGo();
    s = await shows(p, frame, 'not put into the trash: said why', (x) => x.tasks.some((t) => t.failed && !t.hidden));
    assert.match(s.tasks.find((t) => t.failed).text, /^Could not move to the Recycle BinIt was replaced by another item after it was listed: it was left alone\. \(ESTALE: /);
    assert.deepEqual([s.deskCursor, await read(p, '/root/Desktop/x.txt'), asked.length], [normal, 'other', 3]);
    // 4. Into the trash (a step), then a question: Ctrl+Z while it is open undoes nothing, nor once it is answered.
    s = await shows(p, frame, 'y.txt', (x) => icon(x, 'y.txt'));
    await click(p, icon(s, 'y.txt'));
    await press(p, 'Delete');
    s = await shows(p, frame, 'y.txt in the trash', (x) => !icon(x, 'y.txt'));
    await click(p, icon(s, 'z.txt'));
    await press(p, 'Shift+Delete');
    await shows(p, frame, 'asked', (x) => x.dialog);
    await press(p, 'Control+z');
    await settled();
    assert.ok((await state(p, frame)).dialog, 'still asked');
    await press(p, 'Escape');
    await p.evaluate(() => window.box.writeFile('/root/Desktop/q.txt', 'q'));
    s = await shows(p, frame, 'a file made after it', (x) => icon(x, 'q.txt') && !x.dialog);
    assert.deepEqual([!!icon(s, 'y.txt'), !!icon(s, 'z.txt')], [false, true], 'y.txt still in the trash, z.txt where it was');
    // Asked for now: that step is undone.
    await press(p, 'Control+z');
    await shows(p, frame, 'y.txt back', (x) => icon(x, 'y.txt'));
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
  };

  /**
   * What answers at once does not wait for the file windows' script (desktop.files.js), held here all along: a new
   * folder made and its name to change (Ctrl+Shift+N), a text opened in the notepad (Enter). Once it comes, nothing is
   * done twice.
   */
  const held = async (p, frame, label) => {
    let letGo = null;
    const asked = [];
    const comes = new Promise((r) => (letGo = r));
    await p.context().route(/\/desktop\.files\.js(\?[^/]*)?$/, async (route) => {
      asked.push(route.request().url());
      await comes;
      return route.continue();
    });
    await start(p, frame);
    if (!reachable(p, frame)) return skip(`file windows (${label}): a new folder and a text opened while the file windows' script is held`, UNREACHABLE);
    const icon = (x, name) => x.desk.find((i) => i.name === name);
    let s = await shows(p, frame, 'the desktop', (x) => icon(x, 'note.txt'));
    const normal = s.deskCursor;
    // Asked for ahead (PRELOAD_MS), and held from here on.
    await until(p, 'the script asked for ahead (held)', async () => asked.length === 1);
    const [l, t, w, h] = s.deskRect;
    await click(p, { x: l + w - 30, y: t + h - 30 });
    await press(p, 'Control+Shift+N');
    s = await shows(p, frame, 'the folder made, its name to change', (x) => x.rename === 'New folder' && icon(x, 'New folder'));
    assert.equal(s.deskCursor, normal, 'the pointer does not wait');
    await press(p, 'Escape');
    await click(p, icon(s, 'note.txt'));
    await press(p, 'Enter');
    s = await shows(p, frame, 'the text in the notepad', (x) => x.notepads.length === 1 && x.notepads[0] === 'note');
    assert.equal(asked.length, 1, 'still held');
    letGo();
    await until(p, 'the script there', () => screenOf(p, frame).evaluate(() => performance.getEntriesByType('resource').some((e) => /\/desktop\.files\.js/.test(e.name))));
    await screenOf(p, frame).evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    s = await state(p, frame);
    assert.deepEqual(
      [(await dirNames(p, '/root/Desktop')).filter((n) => n.startsWith('New')), (await windows(p)).filter((x) => x.kind === 'notepad').length, s.notepads.length, s.violations],
      [['New folder'], 1, 1, []],
      'done once',
    );
  };

  const large = async (p, frame, label) => {
    await start(p, frame);
    if (!reachable(p, frame)) return skip(`file windows (${label}): the desktop full, a directory of ten thousand`, UNREACHABLE);
    // 1. The desktop has room for so many icons (its size by the cells'): the rest are behind its last tile, which opens a window on them.
    const MANY = 300;
    await p.evaluate((n) => Promise.all(Array.from({ length: n }, (_, i) => window.box.writeFile(`/root/Desktop/n${String(i).padStart(3, '0')}.txt`, ''))), MANY);
    let s = await shows(p, frame, 'the desktop full', (x) => / more$/.test(x.desk.at(-1)?.name ?? '') && x.desk.some((i) => i.name === 'n000.txt'), 30000);
    const [, , dw, dh] = s.deskRect;
    const room = Math.floor((dw - 20 + 4) / (90 + 4)) * Math.floor((dh - 20 + 4) / (94 + 4));
    // In ~/Desktop: those, a folder, a file, a launcher; on the desktop, This PC, the Recycle Bin, and the Browser too.
    const all = MANY + 3;
    assert.deepEqual([s.desk.length, s.desk[0].name, s.desk.at(-1).name], [room, 'This PC', `${all + 3 - (room - 1)} more`]);
    assert.ok(s.desk[0].x === s.desk[1].x && s.desk[0].y < s.desk[1].y && s.desk.at(-1).x > s.desk[0].x, 'column by column');
    assert.ok(s.desk.every((i) => i.x > 0 && i.x < dw && i.y > 0 && i.y < dh), 'every icon within the desktop');
    // The most rows the page has at any one time in a file window, from now on.
    await screenOf(p, frame).evaluate(() => {
      const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
      window.mostRows = 0;
      new MutationObserver(() => (window.mostRows = Math.max(window.mostRows, root.querySelectorAll('.fwin .fv .icon').length))).observe(root, { subtree: true, childList: true });
    });
    const mostRows = () => screenOf(p, frame).evaluate(() => window.mostRows);
    await dbl(p, s.desk.at(-1));
    const more = await until(p, 'a window on ~/Desktop by the last tile', async () => (await windows(p)).find((x) => x.kind === 'files' && x.path === '/root/Desktop'));
    s = await shows(p, frame, 'all of them there', (x) => x.windows[0]?.status === `${all} items`);
    // Its listing was there already (the desktop's own): drawn for the window's size from the first.
    assert.ok((await mostRows()) < 40, `only the rows in sight are ever in the page: ${await mostRows()}`);
    await call(p, 'close', more.id);
    await shows(p, frame, 'closed', (x) => x.windows.length === 0);

    // 2. A directory of more than a listing gives: the first ten thousand, and said so; a few tens of rows in the page
    // wherever it is scrolled to; the keys go through all of it.
    const t0 = performance.now();
    const fid = await call(p, 'openFiles', '/opt/big');
    s = await shows(p, frame, 'the rows of a directory of ten thousand', (x) => x.windows[0]?.rows.length > 0 && /^10000 items/.test(x.windows[0].status), 60000);
    const shown = performance.now() - t0;
    console.log(`    ${label}: a directory of ${BIG} files: its rows ${Math.round(shown)} ms after openFiles(), ${s.windows[0].rows.length} of them in the page`);
    await call(p, 'update', fid, { x: 300, y: 60, width: 760, height: 560 });
    s = await shows(p, frame, 'placed', (x) => x.windows[0].rect[2] === 760);
    assert.match(s.windows[0].status, /^10000 items\s+Only the first 10000 items are shown\.$/);
    assert.ok(s.windows[0].rows.length < 40 && s.windows[0].scroll[1] >= 10000 * 30, `rows in the page: ${s.windows[0].rows.length}; the height of all: ${s.windows[0].scroll[1]}`);
    await click(p, row(s, s.windows[0].rows[1].name));
    await press(p, 'End');
    s = await shows(p, frame, 'End: the last, scrolled to', (x) => x.windows[0].rows.at(-1).selected && x.windows[0].scroll[0] + x.windows[0].scroll[2] >= x.windows[0].scroll[1] - 1 && /^button\.icon/.test(x.active ?? ''));
    assert.ok(s.windows[0].rows.length < 40, `rows in the page at the end: ${s.windows[0].rows.length}`);
    const last = s.windows[0].rows.at(-1).name;
    await press(p, 'PageUp');
    s = await shows(p, frame, 'a page up', (x) => x.windows[0].rows.some((r) => r.selected && r.name !== last) && x.windows[0].scroll[0] < x.windows[0].scroll[1] - x.windows[0].scroll[2]);
    await press(p, 'Home');
    s = await shows(p, frame, 'Home: the first', (x) => x.windows[0].rows[0].selected && x.windows[0].scroll[0] === 0);
    // Typed letters go to the first name that starts so, wherever it is.
    await p.keyboard.type('f05');
    s = await shows(p, frame, 'by the letters typed', (x) => x.windows[0].rows.some((r) => r.selected && r.name.startsWith('f05')) && x.windows[0].scroll[0] > 1000);
    await press(p, 'Control+a');
    s = await shows(p, frame, 'all chosen', (x) => /10000 selected/.test(x.windows[0].status));
    // The wheel: wherever it stops, the rows there are in the page.
    await p.mouse.move(s.windows[0].view[0] + 200, s.windows[0].view[1] + 200);
    await p.mouse.wheel(0, 90000);
    s = await shows(p, frame, 'scrolled by the wheel, the rows there drawn', (x) => x.windows[0].scroll[0] > 80000 && x.windows[0].rows.some((r) => r.y > x.windows[0].view[1] + 100 && r.y < x.windows[0].view[1] + x.windows[0].view[3]));
    assert.ok(s.windows[0].rows.length < 40, `rows in the page after the wheel: ${s.windows[0].rows.length}`);
    // Scrolled through from end to end, a step a frame: how long the frames are (printed, not judged: the machine's load is in it).
    const sweep = await screenOf(p, frame).evaluate(async () => {
      const fv = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.fwin .fv');
      const frames = [];
      const next = () => new Promise((r) => requestAnimationFrame(r));
      fv.scrollTop = 0;
      let t = await next();
      for (let i = 1; i <= 40; i++) {
        fv.scrollTop = ((fv.scrollHeight - fv.clientHeight) * i) / 40;
        const now = await next();
        frames.push(now - t);
        t = now;
      }
      frames.sort((a, b) => a - b);
      return { median: frames[20], worst: frames.at(-1), rows: fv.querySelectorAll('.icon').length };
    });
    console.log(`    ${label}: 10 000 rows scrolled through in 40 frames: median ${sweep.median.toFixed(1)} ms a frame, the longest ${sweep.worst.toFixed(1)} ms, ${sweep.rows} rows in the page at the end`);
    // Another window on it gets the listing there is: the rows in sight, no more, from the first.
    const again = await call(p, 'openFiles', '/opt/big');
    await shows(p, frame, 'a second window on it', (x) => x.windows.length === 2 && x.windows[1].rows.length > 0);
    assert.ok((await mostRows()) < 80, `the rows of two windows at most: ${await mostRows()}`);
    await call(p, 'close', again);
    s = await shows(p, frame, 'closed', (x) => x.windows.length === 1);
    // As icons: the same, by rows of several.
    await click(p, cmd(s, 'Icons'));
    s = await shows(p, frame, 'as icons', (x) => x.windows[0].layout === 'icons' && x.windows[0].rows.length > 0);
    assert.ok(s.windows[0].rows.length < 120 && (await mostRows()) < 160, `icons in the page: ${s.windows[0].rows.length}, at most ${await mostRows()}`);
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
  };

  /** The Recycle Bin: Delete puts in it unasked, Ctrl+Z puts back; its window, its icon, restore, cut out, empty; elsewhere asked. */
  const bin = async (p, frame, label) => {
    const T = '/root/.local/share/Trash';
    await start(p, frame);
    if (!reachable(p, frame)) {
      skip(`file windows (${label}): the Recycle Bin`, UNREACHABLE);
      // What box.display says: a window on it before it is there, not made for it.
      const id = await call(p, 'openFiles', `${T}/files`);
      assert.deepEqual([(await windows(p)).find((w) => w.id === id).path, await exists(p, T)], [`${T}/files`, false]);
      return;
    }
    // The other file system of part 7 is the origin private one: where there is none, that part is left out.
    const opfs = await hasOpfs(p);
    await p.evaluate(async (opfs) => {
      await window.box.writeFile('/root/docs/d.txt', 'D');
      if (!opfs) return;
      await window.box.mount('/mnt/o', { type: 'opfs', directory: `trash-${Math.random()}` });
      await window.box.writeFile('/mnt/o/far.txt', 'F');
    }, opfs);
    const fid = await call(p, 'openFiles', '/root/docs');
    await call(p, 'update', fid, { x: 300, y: 40, width: 780, height: 500 });
    const icon = (x) => x.desk.find((i) => i.name === 'Recycle Bin');
    let s = await shows(p, frame, 'the window where it was put, and the icon', (x) => x.windows[0]?.rows.length === 5 && x.windows[0].rect.join() === '300,40,780,500' && icon(x));
    const empty = icon(s).icon;
    assert.deepEqual(s.desk.slice(0, 2).map((i) => i.name), ['This PC', 'Recycle Bin'], 'the system icons first');
    assert.equal(await exists(p, T), false, 'not made to show its icon');

    // 1. Delete: into the trash, nothing asked; the icon full; Ctrl+Z puts it back, the icon empty again.
    await click(p, row(s, 'a.txt'));
    await press(p, 'Delete');
    s = await shows(p, frame, 'gone, unasked, the icon full', (x) => !row(x, 'a.txt') && icon(x).icon !== empty);
    assert.equal(s.dialog, null);
    assert.deepEqual([await read(p, `${T}/files/a.txt`), /^\[Trash Info\]\nPath=\/root\/docs\/a\.txt\n/.test(await read(p, `${T}/info/a.txt.trashinfo`))], ['A', true]);
    await click(p, blank(s), { button: 'right' });
    s = await shows(p, frame, 'the menu of the view', (x) => x.menu.length === 1);
    assert.deepEqual([s.menu[0][0].text, s.menu[0][0].hint], ['Undo Delete', 'Ctrl+Z']);
    await press(p, 'Escape');
    await press(p, 'Control+z');
    s = await shows(p, frame, 'back, the icon empty', (x) => row(x, 'a.txt') && icon(x).icon === empty);
    assert.equal(await read(p, '/root/docs/a.txt'), 'A');
    // An undo of what is no longer that thing (renamed, then replaced by another of the name): said in the desktop's words,
    // the kernel's own (with its path) on a line below, apart in what is read too (found in review: "…undone.ESTALE: …").
    await click(p, row(s, 'b.txt'));
    await press(p, 'F2');
    await shows(p, frame, 'renaming', (x) => x.windows[0].rename === 'b.txt');
    await p.keyboard.type('e');
    await press(p, 'Enter');
    s = await shows(p, frame, 'renamed', (x) => row(x, 'e.txt'));
    await p.evaluate(() => window.box.exec('rm /root/docs/e.txt && echo -n B > /root/docs/e.txt'));
    await press(p, 'Control+z');
    s = await shows(p, frame, 'said why not', (x) => x.toast);
    assert.match(s.toast, /^What is there is no longer that item: it cannot be undone\.\nESTALE: .*\/root\/docs\/e\.txt/);
    await p.evaluate(() => window.box.exec('mv /root/docs/e.txt /root/docs/b.txt'));
    s = await shows(p, frame, 'b.txt again', (x) => row(x, 'b.txt'));

    // 2. Several by the command (no Shift: unasked), one dragged onto the desktop's icon.
    await click(p, row(s, 'a.txt'));
    await clickWith(p, 'Control', row(s, 'sub'));
    await click(p, cmd(s, 'Delete'));
    s = await shows(p, frame, 'both in the trash', (x) => !row(x, 'a.txt') && !row(x, 'sub') && !x.dialog);
    const from = row(s, 'c.md');
    await p.mouse.move(from.grip.x, from.grip.y);
    await p.mouse.down();
    await p.mouse.move(from.grip.x + 20, from.grip.y + 10, { steps: 3 });
    await p.mouse.move(icon(s).x, icon(s).y, { steps: 5 });
    s = await shows(p, frame, 'over the icon: it takes it', (x) => icon(x).drop && /Move to Recycle Bin/.test(x.ghost ?? ''));
    // With Shift it is for good (asked first when let go): said so over the icon.
    await p.keyboard.down('Shift');
    await shows(p, frame, 'with Shift: for good', (x) => icon(x).drop && /Delete permanently/.test(x.ghost ?? ''));
    await p.keyboard.up('Shift');
    s = await shows(p, frame, 'without Shift again', (x) => /Move to Recycle Bin/.test(x.ghost ?? ''));
    await p.mouse.up();
    s = await shows(p, frame, 'dropped: in the trash, unasked', (x) => !row(x, 'c.md') && !x.dialog);
    assert.equal(await read(p, `${T}/files/c.md`), '# C');
    // A file from the system dropped on it: not taken (nothing goes into the trash but by a delete). Whether a place takes
    // a drop is decided as each event is handled (page-drop.ts, shell dropZone): over it, it is not lit; dropped, nothing
    // goes anywhere (what the trash shows below is still three).
    const sysDrag = (types) => screenOf(p, frame).evaluate(([x, y, types]) => {
      const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'sys.txt'));
      for (const type of types) root.elementFromPoint(x, y).dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y }));
    }, [icon(s).x, icon(s).y, types]);
    await sysDrag(['dragenter', 'dragover']);
    s = await state(p, frame);
    assert.equal(icon(s).drop, false, 'not lit');
    await sysDrag(['drop']);
    assert.deepEqual([await exists(p, `${T}/files/sys.txt`), await exists(p, '/root/Desktop/sys.txt')], [false, false]);

    // 3. Its window: by the icon; its columns, its commands, its address; the newest gone first.
    await dbl(p, icon(s));
    const bid = (await until(p, 'a window on the trash', async () => (await windows(p)).find((w) => w.kind === 'files' && w.path === `${T}/files`))).id;
    await call(p, 'update', bid, { x: 200, y: 120, width: 820, height: 420 });
    // Where it was put before its rows are pressed, and its taskbar button named: each comes in a layout of the screen's
    // own (after update() answered; after the window told the display its title), not with its rows.
    s = await shows(p, frame, 'the trash shown where it was put, its button named', (x) => x.windows.some((w) => w.rows.length === 3 && w.crumbs.length === 1 && w.rect.join() === '200,120,820,420') && x.panel.some((t) => t.text === 'Recycle Bin'));
    let b = s.windows.findIndex((w) => w.crumbs.length === 1);
    const bw = () => b;
    assert.equal((await windows(p)).find((w) => w.id === bid).title, 'Recycle Bin');
    assert.deepEqual(s.windows[b].crumbs.map((c) => c.text), ['Recycle Bin']);
    assert.deepEqual(s.windows[b].heads.map((h) => [h.text, h.sort]), [['Name', 'none'], ['Original location', 'none'], ['Date deleted', 'descending'], ['Type', 'none'], ['Size', 'none']]);
    assert.deepEqual(s.windows[b].buttons.filter((x) => ['Restore', 'Delete', 'Empty Recycle Bin', 'Cut', 'Sort', 'View', 'New', 'Paste', 'Upload files'].includes(x.label)).map((x) => x.label), ['Restore', 'Delete', 'Empty Recycle Bin', 'Cut', 'Sort', 'View']);
    assert.deepEqual(s.windows[b].rows.map((r) => [r.name, r.cells[0], r.cells[2], r.cells[3]]).sort(), [['a.txt', '/root/docs', 'Text document', '1 B'], ['c.md', '/root/docs', 'Text document', '3 B'], ['sub', '/root/docs', 'File folder', '']]);
    assert.ok(s.windows[b].rows.every((r) => /\d/.test(r.cells[1])), 'a date deleted');
    assert.equal(s.windows[b].side.find((x) => x.on)?.name, 'Recycle Bin');
    // Each command has its picture (a narrow window shows only those); its taskbar button has the bin's.
    assert.deepEqual(s.windows[b].buttons.filter((x) => !x.glyph).map((x) => x.label), []);
    assert.equal(s.panel.find((x) => x.text === 'Recycle Bin')?.icon, icon(s).icon);
    // Nothing in it opens, is renamed, or is made there.
    await click(p, row(s, 'sub', bw()));
    await press(p, 'Enter');
    await press(p, 'F2');
    await press(p, 'Control+Shift+N');
    // Keys are handled in order, and those three end where they begin: once Ctrl+A that comes after them is seen, they are done.
    await press(p, 'Control+a');
    s = await shows(p, frame, 'the keys before Ctrl+A handled', (x) => x.windows[b].rows.every((r) => r.selected));
    assert.deepEqual([s.windows[b].crumbs.length, s.windows[b].rename, s.windows[b].rows.length, (await windows(p)).length], [1, null, 3, 2]);

    // 4. Restored where it was: a name taken there becomes "name (2)", and said.
    await p.evaluate(() => window.box.writeFile('/root/docs/a.txt', 'new'));
    await click(p, row(s, 'a.txt', bw()));
    await click(p, cmd(s, 'Restore', bw()));
    s = await shows(p, frame, 'restored as another name, said', (x) => !row(x, 'a.txt', b) && /restored as “a \(2\)\.txt”/.test(x.toast ?? ''));
    assert.deepEqual([await read(p, '/root/docs/a (2).txt'), await read(p, '/root/docs/a.txt'), await exists(p, `${T}/info/a.txt.trashinfo`)], ['A', 'new', false]);

    // 5. Cut out of it, pasted on the desktop: by the name it had.
    await click(p, row(s, 'c.md', bw()));
    await press(p, 'Control+x');
    await click(p, { x: 100, y: 600 });
    await press(p, 'Control+v');
    s = await shows(p, frame, 'on the desktop', (x) => x.desk.some((i) => i.name === 'c.md') && !row(x, 'c.md', b));
    assert.equal(await read(p, '/root/Desktop/c.md'), '# C');

    // 6. In it, Delete is for good: asked. Emptied: asked, how many.
    await click(p, row(s, 'sub', bw()));
    await press(p, 'Delete');
    s = await shows(p, frame, 'asked', (x) => x.dialog);
    assert.match(s.dialog, /permanently delete .sub.\?It is in the Recycle Bin: deleting is for good\./);
    await press(p, 'Escape');
    await click(p, icon(s), { button: 'right' });
    s = await shows(p, frame, "the icon's menu", (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.disabled]), [['Open', false], ['Empty Recycle Bin', false], ['Properties', false]]);
    await click(p, entryOf(s, 'Empty Recycle Bin'));
    s = await shows(p, frame, 'asked how many', (x) => x.dialog);
    assert.match(s.dialog, /permanently delete the item in the Recycle Bin\?/);
    await press(p, 'Enter');
    s = await shows(p, frame, 'empty', (x) => x.windows[b].note === 'The Recycle Bin is empty.' && icon(x).icon === empty);
    assert.deepEqual([await dirNames(p, `${T}/files`), await dirNames(p, `${T}/info`)], [[], []]);
    await click(p, icon(s), { button: 'right' });
    s = await shows(p, frame, "the icon's menu, empty", (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.disabled]), [['Open', false], ['Empty Recycle Bin', true], ['Properties', false]]);
    await press(p, 'Escape');
    await call(p, 'close', bid);

    // 7. Elsewhere (another file system): asked, saying why, and for good.
    if (opfs) {
      await call(p, 'openFiles', '/mnt/o').then((id) => call(p, 'update', id, { x: 200, y: 120, width: 700, height: 400 }));
      // Drawn where it was put (its row is pressed where the state says it is), and chosen before Delete goes to it.
      const far = (x) => x.windows.findIndex((w) => w.rect.join() === '200,120,700,400' && w.rows.some((r) => r.name === 'far.txt'));
      s = await shows(p, frame, 'the other file system', (x) => far(x) >= 0);
      await click(p, row(s, 'far.txt', far(s)));
      s = await shows(p, frame, 'far.txt chosen', (x) => far(x) >= 0 && row(x, 'far.txt', far(x)).selected);
      await press(p, 'Delete');
      s = await shows(p, frame, 'asked why', (x) => x.dialog);
      assert.match(s.dialog, /permanently delete .far\.txt.\?This location does not go through the Recycle Bin/);
      await press(p, 'Enter');
      await until(p, 'gone for good', async () => !(await exists(p, '/mnt/o/far.txt')));
      assert.deepEqual(await dirNames(p, `${T}/files`), []);
    } else skip(`file windows (${label}): the Recycle Bin: elsewhere asked`, NO_OPFS);

    // 8. A thousand at once (the page's calls, one after another): how long until they are in the trash.
    {
      await p.evaluate(async () => {
        await window.box.createDirectory('/root/many');
        await Promise.all(Array.from({ length: 1000 }, (_, i) => window.box.writeFile(`/root/many/f${i}`, '')));
      });
      const mid = await call(p, 'openFiles', '/root/many');
      s = await shows(p, frame, 'a thousand', (x) => x.windows.some((w) => w.status.startsWith('1000 items')));
      b = s.windows.findIndex((w) => w.status.startsWith('1000 items'));
      await click(p, row(s, s.windows[b].rows[0].name, b));
      await press(p, 'Control+a');
      const t0 = performance.now();
      await press(p, 'Delete');
      await until(p, 'all in the trash', async () => (await dirNames(p, '/root/many')).length === 0, 60000);
      console.log(`    ${label}: 1000 items into the trash in ${Math.round(performance.now() - t0)} ms`);
      await call(p, 'close', mid);
    }
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
  };


  /**
   * This PC and the properties (docs/desktop.md 此电脑与属性): its icon first on the desktop, not renamed, deleted or
   * dropped on; its window: the folders and the places, each with what it is stored on and its room (read again while in
   * sight), nothing made there, up from the root to it; the properties of a file, a folder, several, a place, the trash.
   */
  const computer = async (p, frame, label) => {
    // One of its places throughout (its tile, its room, its menus, its properties) is a mount of the origin private file system.
    if (!(await hasOpfs(p))) return skip(`file windows (${label}): This PC and properties`, NO_OPFS);
    await start(p, frame, {}, null, { limits: { fsBytes: 64 << 20 } });
    if (!reachable(p, frame)) {
      skip(`file windows (${label}): This PC and properties`, UNREACHABLE);
      const id = await call(p, 'openFiles', '');
      await until(p, 'its title', async () => (await windows(p)).find((w) => w.id === id)?.title === 'This PC');
      assert.equal((await windows(p)).find((w) => w.id === id).path, '');
      return;
    }
    await p.evaluate(async () => {
      await window.box.mount('/mnt/o', { type: 'opfs', directory: `pc-${Math.random()}` });
      await window.box.mount('/mnt/given', { type: 'files', files: [{ path: 'g.txt', blob: new Blob(['given']) }] });
      await window.box.exec('ln -s /root/docs/a.txt /root/docs/link && ln -s /root/docs/sub /root/dlink');
    });
    const icon = (x, name) => x.desk.find((i) => i.name === name);
    let s = await shows(p, frame, 'the system icons', (x) => icon(x, 'This PC') && icon(x, 'given'));
    assert.deepEqual(s.desk.slice(0, 2).map((i) => i.name), ['This PC', 'Recycle Bin'], 'This PC first, then the Recycle Bin');

    // 1. Its icon: not renamed, not deleted, nothing dropped on it.
    await click(p, icon(s, 'This PC'));
    for (const key of ['F2', 'Delete', 'Shift+Delete']) await press(p, key);
    s = await state(p, frame);
    assert.deepEqual([s.rename, s.dialog, icon(s, 'This PC').selected], [null, null, true], 'no rename, nothing asked');
    const note = icon(s, 'note.txt');
    await p.mouse.move(note.grip.x, note.grip.y);
    await p.mouse.down();
    await p.mouse.move(note.grip.x + 20, note.grip.y + 10, { steps: 3 });
    const pcIcon = icon(s, 'This PC');
    await p.mouse.move(pcIcon.x, pcIcon.y, { steps: 5 });
    s = await shows(p, frame, 'over This PC', (x) => x.ghost !== null);
    assert.equal(icon(s, 'This PC').drop, false, 'no drop on it');
    assert.doesNotMatch(s.ghost, /This PC/);
    await p.keyboard.press('Escape');
    await p.mouse.up();
    await click(p, icon(s, 'This PC'), { button: 'right' });
    s = await shows(p, frame, 'its menu', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => [m.text, m.hint]), [['Open', null], ['Properties', 'Alt+Enter']]);
    await press(p, 'Escape');

    // 2. Opened: a window on This PC, its folders and places as tiles, each with its room where the storage says it.
    await dbl(p, icon(s, 'This PC'));
    const id = await until(p, 'its window', async () => (await windows(p)).find((w) => w.kind === 'files' && w.path === ''));
    await call(p, 'update', id.id, { x: 260, y: 30, width: 820, height: 560 });
    s = await shows(p, frame, 'This PC', (x) => x.windows[0]?.rows.length === 5 && x.windows[0].rect[2] === 820 && x.windows[0].meters.length >= 2);
    const w = s.windows[0];
    assert.deepEqual([(await windows(p)).find((x) => x.id === id.id).title, w.crumbs.map((c) => c.text), w.layout, w.groups], ['This PC', ['This PC'], 'icons', ['Folders', 'Locations']]);
    assert.deepEqual(w.rows.map((r) => r.name), ['Home', 'Desktop', 'File system', 'o', 'given']);
    assert.equal(row(s, 'File system').cells[0], 'In memory: gone when the page reloads');
    assert.match(row(s, 'File system').cells[1], /^[\d.]+ MB free of 64 MB$/, "the box's limit is its room");
    assert.equal(row(s, 'o').cells[0], 'Browser storage (OPFS): kept when the page reloads');
    assert.match(row(s, 'o').cells[1], /^\S+ \S+ free of \S+ \S+ \(shared by the whole site\)$/, "the site's quota, said to be");
    // Files given read-only: their size, no bar; the marks before what it is stored on (a line cut short keeps them), all of it on hover.
    assert.deepEqual([row(s, 'given').cells, s.windows[0].meters.map(([n]) => n)], [['Read-only · Read-only files', 'Size 5 B'], ['File system', 'o']]);
    assert.equal(row(s, 'given').title, 'given\nRead-only · Read-only files\nSize 5 B');
    assert.deepEqual(row(s, 'Home').cells, ['File folder'], 'a folder: no room of its own');
    assert.equal(w.side.find((b) => b.on)?.name, 'This PC');
    assert.deepEqual(['Properties', 'Sort', 'View', 'New', 'Paste', 'Upload files', 'Delete'].map((l) => cmd(s, l)?.label ?? null), ['Properties', 'Sort', 'View', null, null, null, null]);
    assert.deepEqual([cmd(s, 'Up').disabled, row(s, 'Home').drop], [true, false]);

    // 3. Nothing is made, pasted, renamed or deleted here, by no key (a real file on the clipboard); the menu of its blank
    // has none of that. Files from the system are not taken on its blank (the pointer says so), but on a place's tile.
    const top = await dirNames(p, '/');
    await click(p, icon(s, 'note.txt'));
    await press(p, 'Control+c');
    await click(p, row(s, 'Home'));
    for (const key of ['F2', 'Delete', 'Shift+Delete', 'Control+x']) await press(p, key);
    await click(p, blank(s));
    for (const key of ['Control+v', 'Control+Shift+n', 'Control+Shift+N']) await press(p, key);
    await click(p, blank(s), { button: 'right' });
    s = await shows(p, frame, 'the menu of its blank', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => m.text).slice(1), ['View', 'Sort', 'Refresh']);
    await press(p, 'Escape');
    assert.deepEqual(await dirNames(p, '/'), top, 'nothing made in the root (nor anywhere it would go)');
    s = await state(p, frame);
    assert.deepEqual([s.windows[0].rows.length, s.windows[0].rename, s.dialog, s.tasks.length, s.toast], [5, null, null, 0, null], 'nothing made, pasted, asked or said');
    // Where a drag of files from the system would go (what is lit as it is over it; the pointer says 'copy' there, 'none' elsewhere).
    const lit = (at) =>
      screenOf(p, frame).evaluate(([x, y]) => {
        const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
        const target = root.elementFromPoint(x, y);
        const data = new DataTransfer();
        data.items.add(new File(['x'], 'x.txt'));
        for (const type of ['dragenter', 'dragover']) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: data }));
        const on = root.querySelector('.drop');
        target.dispatchEvent(new DragEvent('dragleave', { bubbles: true, composed: true, clientX: x, clientY: y, dataTransfer: data }));
        return on ? (on.querySelector('span')?.textContent ?? on.className) : null;
      }, [at.x, at.y]);
    assert.deepEqual([await lit(blank(s)), await lit(row(s, 'File system'))], [null, 'File system'], "not on This PC's blank; on a place, as at the side");
    // Several of its places: how many, all in This PC, nothing counted.
    await click(p, row(s, 'Home'));
    await press(p, 'Control+a');
    await press(p, 'Alt+Enter');
    s = await shows(p, frame, 'the properties of its places', (x) => x.props);
    assert.deepEqual([s.props.title, s.props.rows], ['Properties of 5 items', [['Items', '5'], ['Location', 'All in “This PC”']]]);
    await press(p, 'Escape');
    await click(p, row(s, 'o'), { button: 'right' });
    s = await shows(p, frame, 'the menu of a place', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => m.text), ['Open', 'Open in new window', 'Properties']);
    await press(p, 'Escape');

    // 4. Mounted, unmounted: there at once, gone at once.
    await p.evaluate(() => window.box.mount('/mnt/more', { type: 'files', files: [{ path: 'm', blob: new Blob(['m']) }] }));
    s = await shows(p, frame, 'a new place', (x) => row(x, 'more'), 5000);
    await p.evaluate(() => window.box.unmount('/mnt/more'));
    s = await shows(p, frame, 'gone again', (x) => !row(x, 'more'), 5000);

    // 5. The details: name, kind, free space, total size; the search by name; the keyboard into a place and back up.
    await click(p, cmd(s, 'View'));
    s = await shows(p, frame, 'the view menu', (x) => x.menu.length === 1);
    await click(p, entryOf(s, 'Details'));
    s = await shows(p, frame, 'the details', (x) => x.windows[0].layout === 'details');
    assert.deepEqual(s.windows[0].heads.map((h) => h.text), ['Name', 'Kind', 'Free space', 'Total size']);
    // Read-only: no free space, as its tile says none; its size as the total. A folder: no room of its own.
    assert.deepEqual([row(s, 'given').cells, row(s, 'Home').cells], [['Read-only · Read-only files', '', '5 B'], ['File folder', '', '']]);
    await click(p, s.windows[0].search);
    await p.keyboard.type('file');
    s = await shows(p, frame, 'searched', (x) => x.windows[0].rows.length === 1);
    assert.equal(s.windows[0].rows[0].name, 'File system');
    await press(p, 'Enter');
    await press(p, 'ArrowDown');
    await press(p, 'Enter');
    s = await shows(p, frame, 'into the root by the keyboard', (x) => x.windows[0].crumbs.length === 2 && row(x, 'root'));
    assert.equal((await windows(p)).find((x) => x.id === id.id).path, '/');
    await press(p, 'Alt+ArrowUp');
    s = await shows(p, frame, 'up from the root: This PC, as it was left (details)', (x) => x.windows[0].crumbs.length === 1 && row(x, 'Home') && x.windows[0].layout === 'details');
    await call(p, 'close', id.id);

    // 6. Properties: a file (Alt+Enter), a link, a folder counted, several, one at a time; Escape closes them.
    const fid = await call(p, 'openFiles', '/root/docs');
    await call(p, 'update', fid, { x: 260, y: 30, width: 820, height: 560 });
    s = await shows(p, frame, 'docs', (x) => x.windows.length === 1 && row(x, 'a.txt') && x.windows[0].rect[2] === 820);
    await click(p, row(s, 'a.txt'));
    await press(p, 'Alt+Enter');
    s = await shows(p, frame, "a file's properties", (x) => x.props?.rows.length >= 5);
    const rows = (x) => Object.fromEntries(x.props.rows);
    assert.equal(s.props.title, '“a.txt” Properties');
    assert.deepEqual([rows(s).Type, rows(s).Location, rows(s).Size, rows(s).Permissions], ['Text document', '/root/docs', '1 B (1 byte)', 'rw-r--r-- (0644)']);
    assert.match(rows(s).Modified, /\d{4}/);
    await press(p, 'Escape');
    s = await shows(p, frame, 'closed, the keyboard back', (x) => !x.props && /^button\.icon/.test(x.active ?? ''));
    // Modal: Tab and Shift+Tab go round in it, not to the windows behind or out of the frame; a press beside it closes it, the keyboard back on the file.
    await press(p, 'Alt+Enter');
    s = await shows(p, frame, 'again', (x) => x.props?.modal);
    for (const key of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) {
      await press(p, key);
      assert.ok((await state(p, frame)).props.modal, `${key}: the keyboard still in the properties`);
    }
    await click(p, { x: 120, y: 650 });
    s = await shows(p, frame, 'closed by a press beside it, the keyboard back', (x) => !x.props && /^button\.icon/.test(x.active ?? '') && row(x, 'a.txt').selected);
    await click(p, row(s, 'link'), { button: 'right' });
    s = await shows(p, frame, 'the menu of a file', (x) => x.menu.length === 1);
    assert.deepEqual([s.menu[0].at(-1).text, s.menu[0].at(-1).hint], ['Properties', 'Alt+Enter']);
    await click(p, entryOf(s, 'Properties'));
    s = await shows(p, frame, "a link's", (x) => x.props && rows(x)['Points to']);
    assert.deepEqual([rows(s).Type, rows(s)['Points to'], rows(s).Target], ['Link', '/root/docs/a.txt', 'File']);
    // Another while it is open: in its place (one at a time).
    await click(p, s.props.close);
    await click(p, cmd(s, 'Up'));
    s = await shows(p, frame, 'home', (x) => x.windows[0].crumbs.at(-1).text === 'Home' && row(x, 'docs'));
    await click(p, row(s, 'docs'));
    await press(p, 'Alt+Enter');
    s = await shows(p, frame, "a folder's, counted", (x) => x.props && /^\d+ B/.test(rows(x).Size ?? '') && !/Counting/.test(rows(x).Size));
    // a.txt, b.txt, c.md and the link (its own 16 bytes); sub.
    assert.deepEqual([rows(s).Contains, rows(s).Size], ['4 files, 1 folder', '21 B (21 bytes)']);
    await press(p, 'Escape');
    await click(p, row(s, 'docs'));
    await clickWith(p, 'Control', row(s, 'empty'));
    await press(p, 'Alt+Enter');
    s = await shows(p, frame, 'of two', (x) => x.props && !/Counting/.test(rows(x).Size ?? 'Counting'));
    assert.deepEqual([s.props.title, rows(s).Items, rows(s).Location, s.props.n], ['Properties of 2 items', '2', 'All in “Home”', 1]);
    await press(p, 'Escape');
    // A link to a folder: a link, as one to a file is; what it points to on its own line.
    await click(p, row(s, 'dlink'));
    await press(p, 'Alt+Enter');
    s = await shows(p, frame, "a link to a folder's", (x) => x.props && rows(x)['Points to']);
    assert.deepEqual([rows(s).Type, rows(s)['Points to'], rows(s).Target], ['Link', '/root/docs/sub', 'Folder']);
    await press(p, 'Escape');

    // 7. A place's (in the side bar, by its menu): what it is stored on, where it is mounted, its room; the trash's: how many.
    const side = (x, name) => x.windows[0].side.find((b) => b.name === name);
    await click(p, side(s, 'given'), { button: 'right' });
    s = await shows(p, frame, 'the menu of a place at the side', (x) => x.menu.length === 1);
    assert.deepEqual(s.menu[0].map((m) => m.text), ['Open', 'Open in new window', 'Properties']);
    await click(p, entryOf(s, 'Properties'));
    s = await shows(p, frame, "a place's", (x) => x.props && rows(x).Capacity);
    assert.deepEqual([rows(s).Kind, rows(s)['Mounted at'], rows(s).Capacity, s.props.meter], ['Read-only · Read-only files', '/mnt/given', 'Size 5 B', false]);
    await press(p, 'Escape');
    await click(p, side(s, 'o'), { button: 'right' });
    s = await shows(p, frame, 'the menu of the browser storage', (x) => x.menu.length === 1);
    await click(p, entryOf(s, 'Properties'));
    s = await shows(p, frame, "the browser storage's", (x) => x.props?.meter);
    assert.match(rows(s).Capacity, /free of .* \(shared by the whole site\)$/);
    await press(p, 'Escape');
    await click(p, icon(s, 'Recycle Bin'), { button: 'right' });
    s = await shows(p, frame, 'the menu of the bin', (x) => x.menu.length === 1);
    await click(p, entryOf(s, 'Properties'));
    s = await shows(p, frame, "the bin's", (x) => x.props && /item/.test(rows(x).Items ?? ''));
    assert.equal(rows(s).Items, '0 items');
    await press(p, 'Escape');
    await call(p, 'close', fid);

    // 8. The room read again while This PC is in sight (at most every 5 s), not while it is minimized.
    if (clock) {
      const pc = await call(p, 'openFiles', '');
      await call(p, 'update', pc, { x: 260, y: 30, width: 820, height: 560 });
      s = await shows(p, frame, 'This PC again', (x) => x.windows.length === 1 && row(x, 'File system'));
      const free = (x) => row(x, 'File system').cells.join(' ');
      const before = free(s);
      // Minimized first, then the page's clock moves only as the test moves it (no read comes due by itself), and the root fills.
      await call(p, 'update', pc, { state: 'minimized' });
      await shows(p, frame, 'minimized', (x) => !x.windows[0].shown);
      await clock.pauseAt((await p.evaluate(() => Date.now())) + 1000); // wall clock: the page's own, faked: where it stops
      await p.evaluate(() => window.box.writeFile('/root/fill', new Uint8Array(16 << 20)));
      await clock.runFor(12000);
      // What a read those 12 s made would have brought by now: the kernel answered a call made after it.
      await p.evaluate(() => window.box.exec('true'));
      assert.equal(free(await state(p, frame)), before, 'not read again while minimized');
      // Back in sight: read at once (its last read was long ago), not when the next 5 s of a timer kept all along come due.
      // The clock moves once the window is shown again: the timer of that read is set as the layout comes, and before it
      // the stopped clock would move for nothing.
      await call(p, 'update', pc, { state: 'normal' });
      await shows(p, frame, 'in sight again', (x) => x.windows[0].shown);
      await clock.runFor(100);
      s = await shows(p, frame, 'read again once in sight', (x) => free(x) !== before);
      await p.evaluate(() => window.box.exec('rm /root/fill'));
      const after = free(s);
      await clock.runFor(3500);
      assert.equal(free(await state(p, frame)), after, 'not before 5 s');
      await clock.runFor(2000);
      await shows(p, frame, 'again after 5 s', (x) => free(x) !== after);
      await call(p, 'close', pc);
    }
    // 9. The home directory on a volume: a place of its own too, by the folder's name (the folder, the side bar, the desktop as they were).
    if (!frame) {
      await p.evaluate(async () => {
        const { indexedDbVolumeStore } = await import('/dist/h5box.js');
        await window.box.mount('/root', { type: 'volume', store: indexedDbVolumeStore(`pc-home-${Math.random()}`), key: 'home', size: 32 << 20 });
      });
      const hid = await call(p, 'openFiles', '');
      await call(p, 'update', hid, { x: 260, y: 30, width: 820, height: 560 });
      s = await shows(p, frame, 'the home directory among the places', (x) => x.windows[0]?.rect[2] === 820 && x.windows[0].rows.filter((r) => r.name === 'Home').length === 2);
      const homes = s.windows[0].rows.filter((r) => r.name === 'Home');
      assert.deepEqual([homes[0].cells, homes[1].cells[0], homes[1].cells.length], [['File folder'], 'Volume: kept when the page reloads', 2]);
      assert.match(homes[1].cells[1], / free of 32 MB$/);
      assert.deepEqual([s.windows[0].side.filter((b) => b.name === 'Home').length, s.desk.filter((i) => i.name === 'Home' || i.name === 'root').length], [1, 0]);
      await dbl(p, homes[1]);
      await until(p, 'into it', async () => (await windows(p)).find((w) => w.id === hid)?.path === '/root');
      await call(p, 'close', hid);
      await p.evaluate(() => window.box.unmount('/root'));
    }
    assert.deepEqual((await state(p, frame)).violations, [], "nothing the document's policy stopped");
  };

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      await step(`file windows (${label}): the keyboard between a program's window, a file window and the desktop; a file window as a window`, async () => {
        const p = await open();
        await keyboard(p, frame, label);
        // Shut down with a desktop and what it showed (the boxes of the steps after this one go with their pages).
        await p.evaluate(() => window.box.shutdown());
      });
      await step(`file windows (${label}): files and a folder dropped from the system go into the directory shown, a folder, the desktop; none with drop: false`, async () => {
        const p = await open();
        await drops(p, frame, label);
      });
      await step(`file windows (${label}): the commands of a file window (new, rename, clipboard, delete, menus, sorting, layouts, search, address, previews), a file opened by its type`, async () => {
        const p = await open();
        await commands(p, frame, label);
      });
      // The frame's document is at 1 all the same: Playwright's deviceScaleFactor is the top page's alone.
      await step(`file windows (${label}): renaming in place, ${frame ? 'in English (the frame at 1)' : 'in Chinese at 1.25'} device pixels a pixel: the box holds the whole name, over its label`, async () => {
        await renames(await open(false, frame ? 1.5 : 1.25), frame, label, frame ? 'en' : 'zh');
      });
      await step(`file windows (${label}): the desktop and a file window are one (items, keys, one clipboard, drags between them, both live), no file explorer on the taskbar or in the launcher`, async () => {
        const p = await open(true);
        await unity(p, frame, label);
      });
      await step(`file windows (${label}): what is dragged goes under the pointer, held where it was pressed (icons, details, several)`, async () => {
        const p = await open();
        await ghosts(p, frame, label);
      });
      await step(`file windows (${label}): the Recycle Bin (Delete unasked into it, Ctrl+Z, its icon and window, restore, cut out, empty; elsewhere asked)`, async () => {
        const p = await open();
        await bin(p, frame, label);
      });
      await step(`file windows (${label}): This PC (its icon, its window of places and their room, read again while in sight) and properties`, async () => {
        const p = await open(true);
        await computer(p, frame, label);
      });
      await step(`file windows (${label}): the file windows' script not loaded is asked for again by the next operation; one late shows the wait`, async () => {
        const p = await open();
        await late(p, frame, label);
      });
      await step(`file windows (${label}): a new folder and a text opened while the file windows' script is held: at once, and once`, async () => {
        const p = await open();
        await held(p, frame, label);
      });
      await step(`file windows (${label}): the desktop full (its last tile), a directory of ten thousand (only the rows in sight in the page)`, async () => {
        const p = await open();
        await large(p, frame, label);
      });
    }
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
