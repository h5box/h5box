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
import { clickIn } from '../frame-focus.mjs';

const W = 1100;
const H = 720;
/** Linux key codes, as wlwin prints them. */
const KEY = { Delete: 111, Control: 29, a: 30, ArrowDown: 108, b: 48 };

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
    cells: [...b.querySelectorAll('i')].map((i) => i.textContent),
    selected: b.classList.contains('selected'),
    cut: b.classList.contains('cut'),
    drop: b.classList.contains('drop'),
    current: b.getAttribute('aria-current') === 'true',
    icon: b.querySelector('img')?.src.slice(0, 40) ?? null,
    ...middle(b),
  });
  const active = root.activeElement;
  const button = (b) => ({ label: b.getAttribute('aria-label') ?? b.textContent, disabled: b.disabled, pressed: b.getAttribute('aria-pressed'), ...middle(b) });
  return {
    desk: [...root.querySelectorAll('.desk .icon')].map(item),
    windows: [...root.querySelectorAll('.fwin')].map((w) => {
      const r = w.getBoundingClientRect();
      const fv = w.querySelector('.fv');
      const view = fv.getBoundingClientRect();
      return {
        rect: [r.left, r.top, r.width, r.height],
        view: [view.left, view.top, view.width, view.height],
        scroll: [fv.scrollTop, fv.scrollHeight, fv.clientHeight],
        focused: w.classList.contains('focused'),
        layout: fv.classList.contains('details') ? 'details' : 'icons',
        rows: [...w.querySelectorAll('.fv .icon')].map(item),
        crumbs: [...w.querySelectorAll('.fw-addr button')].map((b) => ({ text: b.textContent, ...middle(b) })),
        address: w.querySelector('.fw-addr input')?.value ?? null,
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
    dialog: root.querySelector('.f-dialog:not(.fw-pre .f-dialog)')?.textContent ?? null,
    preview: (() => {
      const d = root.querySelector('.fw-pre .f-dialog');
      if (!d) return null;
      const c = d.querySelector('canvas');
      return { name: d.querySelector('strong').textContent, text: d.querySelector('pre')?.textContent ?? null, canvas: c ? [c.width, c.height] : null, image: d.querySelector('img')?.src.slice(0, 30) ?? null, note: d.querySelector('.note').textContent, body: d.querySelector('.body').textContent };
    })(),
    menu: [...root.querySelectorAll('.f-menu')].map((m) => [...m.querySelectorAll('button')].map((b) => ({ text: b.querySelector('span').textContent, hint: b.querySelector('small')?.textContent ?? null, disabled: b.disabled, checked: b.classList.contains('checked'), ...middle(b) }))),
    ghost: root.querySelector('.f-ghost')?.textContent ?? null,
    tasks: [...root.querySelectorAll('.f-task')].map((t) => ({ text: t.textContent, hidden: t.hidden, failed: t.classList.contains('failed') })),
    toast: root.querySelector('.toast:not([hidden])')?.textContent ?? null,
    panel: [...root.querySelectorAll('.panel .tasks button')].map((b) => ({ text: b.textContent, pressed: b.getAttribute('aria-pressed'), ...middle(b) })),
    pin: root.querySelector('.panel .pin') ? { label: root.querySelector('.panel .pin').getAttribute('aria-label'), ...middle(root.querySelector('.panel .pin')) } : null,
    launcher: root.querySelector('.launcher') ? middle(root.querySelector('.launcher')) : null,
    launcherMenu: [...root.querySelectorAll('.menu:not([hidden]) [role="menuitem"]')].map((b) => ({ text: b.textContent, ...middle(b) })),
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
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale: 'en-US', acceptDownloads: true });
    opened.push(context);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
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
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(30)) {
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
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 1500)}`);
    });
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const call = (p, fn, ...args) => p.evaluate(([fn, args]) => window.box.display[fn](...args), [fn, args]);
  const read = (p, file) => p.evaluate((f) => window.box.readFile(f, 'utf-8').catch(() => ''), file);
  const exists = (p, file) => p.evaluate((f) => window.box.exists(f), file);
  const focusOf = async (p) => (await windows(p)).map((w) => [w.kind ?? 'program', w.focused]);
  /** boot(), enable(), some files, attach() with the desktop: in this page, or in a frame on another origin. */
  const start = async (p, frame, options = {}) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, options]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot(frame ? { frame } : {}));
        await box.display.enable();
        // The applications read once: a new home gets the image's launchers on its desktop (then the test's own files).
        await box.display.apps();
        await box.exec('mkdir -p /root/Desktop/folder /root/docs/sub /root/empty');
        for (const [name, text] of [['a.txt', 'A'], ['b.txt', 'B'], ['c.md', '# C']]) await box.writeFile(`/root/docs/${name}`, text);
        await box.writeFile('/root/Desktop/note.txt', 'note');
        await box.display.attach(container, { desktop: { lang: 'en' }, ...options });
      },
      [frame ? frameUrl : null, movable, W, H, options],
    );
    const s = screenOf(p, frame);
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

  /** The keyboard between a program's window, a file window and the desktop; the file window as a window. */
  const keyboard = async (p, frame, label) => {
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
    let s = await shows(p, frame, 'the file window drawn', (x) => x.windows[0]?.rows.length === 4);
    assert.deepEqual(s.windows[0].rows.map((r) => r.name), ['sub', 'a.txt', 'b.txt', 'c.md'], 'directories first, then by name');
    assert.deepEqual([s.windows[0].crumbs.map((c) => c.text), s.windows[0].focused, s.windows[0].rect], [['File system', 'Home', 'docs'], true, [580, 90, 480, 420]]);
    assert.ok(s.scripts.includes('desktop.files.js'), `desktop.files.js with the first file window: ${s.scripts}`);
    assert.deepEqual(s.panel.map((b) => [b.text, b.pressed]), [['Term', 'false'], ['docs', 'true']]);

    // 1. A press on the program's window: the keys are its own, and do nothing to the file window beside it.
    await clickIn(p, 300, 220);
    await until(p, 'the program has the keyboard', async () => JSON.stringify(await focusOf(p)) === JSON.stringify([['files', false], ['program', true]]));
    await shows(p, frame, 'the screen has the keyboard', (x) => /^(div\.screen|textarea\.ime)/.test(x.active ?? ''));
    for (const key of ['Delete', 'Control+a', 'ArrowDown']) await press(p, key);
    await until(p, 'the keys in the program', async () => (await told(p)).includes(`key ${KEY.ArrowDown} 0`));
    const heard = await told(p);
    for (const k of [KEY.Delete, KEY.Control, KEY.a, KEY.ArrowDown]) assert.ok(heard.includes(`key ${k} 1`) && heard.includes(`key ${k} 0`), `the program got key ${k}: ${heard.join(' | ')}`);
    s = await state(p, frame);
    assert.deepEqual([s.windows[0].rows.filter((r) => r.selected || r.current), s.dialog, s.windows[0].focused], [[], null, false], 'nothing chosen, nothing asked in the file window');
    for (const f of ['a.txt', 'b.txt', 'c.md']) assert.ok(await exists(p, `/root/docs/${f}`));

    // 2. A press on a row of the file window: it has the keyboard (the program hears it leave), and the keys are its own.
    const lines = (await told(p)).length;
    await clickIn(p, row(s, 'a.txt').x, row(s, 'a.txt').y);
    await until(p, 'the file window has the keyboard', async () => JSON.stringify(await focusOf(p)) === JSON.stringify([['program', false], ['files', true]]));
    s = await shows(p, frame, 'the row chosen', (x) => row(x, 'a.txt').selected && x.windows[0].focused);
    assert.match(s.active, /^button\.icon/);
    await until(p, 'the program heard the keyboard leave', async () => (await told(p)).slice(lines).includes('leave'));
    const after = (await told(p)).length;
    await press(p, 'ArrowDown');
    s = await shows(p, frame, 'the next row by the arrow', (x) => row(x, 'b.txt').selected && row(x, 'b.txt').current && !row(x, 'a.txt').selected);
    await press(p, 'Control+a');
    s = await shows(p, frame, 'all chosen by Ctrl+A', (x) => x.windows[0].rows.every((r) => r.selected));
    assert.match(s.windows[0].status, /4 items.*4 selected/);
    await press(p, 'Delete');
    s = await shows(p, frame, 'Delete asks first', (x) => x.dialog);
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
    assert.deepEqual(s.desk.map((i) => i.name), ['folder', 'note.txt', 'Term'], 'the folder, then the file and the launcher by name');
    await until(p, 'the program heard the keyboard leave', async () => (await told(p)).slice(marks).includes('leave'));
    await press(p, 'ArrowDown');
    s = await shows(p, frame, "the desktop's next icon by the arrow", (x) => x.desk.find((i) => i.name === 'Term').selected);
    await press(p, 'ArrowUp');
    await press(p, 'Delete');
    s = await shows(p, frame, 'Delete on the desktop asks first', (x) => x.dialog);
    assert.match(s.dialog, /permanently delete .note\.txt./);
    await press(p, 'Escape');
    await shows(p, frame, 'Escape says no', (x) => !x.dialog);
    assert.ok(await exists(p, '/root/Desktop/note.txt'));
    assert.deepEqual((await told(p)).slice(marks).filter((l) => l.startsWith('key')), [], 'no key of these in the program');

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
    let s = await shows(p, frame, 'the file window drawn', (x) => x.windows[0]?.rows.length === 4 && x.desk.length === 3);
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
      if (effect) assert.deepEqual(effect, [true, 'copy'], 'a copy, said at the dragover');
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
    await shows(p, frame, 'the desktop again', (x) => x.desk.length >= 3);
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

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      await step(`file windows (${label}): the keyboard between a program's window, a file window and the desktop; a file window as a window`, async () => {
        const p = await open();
        await keyboard(p, frame, label);
        await p.evaluate(() => window.box.shutdown());
      });
      await step(`file windows (${label}): files and a folder dropped from the system go into the directory shown, a folder, the desktop; none with drop: false`, async () => {
        const p = await open();
        await drops(p, frame, label);
        await p.evaluate(() => window.box.shutdown());
      });
    }
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
