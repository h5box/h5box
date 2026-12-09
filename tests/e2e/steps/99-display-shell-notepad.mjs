// The desktop's notepad (docs/desktop.md 记事本), in an empty embedding page (../embedders.mjs), in the page and in a
// frame on another origin. Its image is its own (the shared test image cache): the bundled toolbox only.
//
// A text file on the desktop: its menu's first entry, a double press opens it in a notepad (its script loaded then), one
// window a file; the text in a textarea, its line endings and encoding below; a Tab types a tab (after Escape it moves
// on); Ctrl+S saves it whole in its endings; the title marks changes not saved. Changed in the box: read again where
// nothing is unsaved, else said, and the save asks (overwrite, reload, cancel); gone: the save asks to make it again.
// Closing with changes asks (save, don't save, cancel). Find, word wrap. Not UTF-8: only shown; too large: previewed,
// its start. In the page: no room to save leaves the file as it was; how long keys and a find take in a text of 1 MiB.
// Playwright's Firefox can neither evaluate in nor send input into a cross-origin frame: there the steps check what
// box.display says and skip the rest.
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pressesReach } from '../frame-focus.mjs';

const W = 1000;
const H = 680;
/** The least size of a notepad (units): its bars whole, some text between them. */
const NOTEPAD_MIN = [360, 200];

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

/** In the document the screen is in: the desktop's icons, the notepads, the questions, the preview. */
function look() {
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
    notepads: [...root.querySelectorAll('.np')].map((n) => {
      const ta = n.querySelector('textarea');
      return {
        text: ta.value,
        at: [ta.selectionStart, ta.selectionEnd],
        readOnly: ta.readOnly,
        spell: ta.spellcheck,
        font: getComputedStyle(ta).fontFamily,
        wrap: !n.classList.contains('nowrap'),
        status: [...n.querySelectorAll('.np-status span')].map((s) => s.textContent),
        note: n.querySelector('.np-note').textContent,
        bad: n.querySelector('.np-note').classList.contains('bad'),
        find: ((i) => (n.querySelector('.np-find').hidden ? null : { value: i.value, at: [i.selectionStart, i.selectionEnd], found: n.querySelector('.np-found').textContent }))(n.querySelector('.np-find input')),
        findButtons: [...n.querySelectorAll('.np-find button')].map(middle),
        buttons: [...n.querySelectorAll('.np-bar button')].map((b) => ({ text: b.textContent, disabled: b.disabled, pressed: b.getAttribute('aria-pressed'), ...middle(b), ...(({ left, right, top, bottom }) => ({ box: [left, right, top, bottom] }))(b.getBoundingClientRect()) })),
        // What of the bars is past their ends (cut off, or wrapped over what is under them).
        spill: [...n.querySelectorAll('.np-bar, .np-find:not([hidden])')].map((e) => e.scrollWidth - e.clientWidth),
        said: `${n.querySelector('.np-bar').getAttribute('role')} ${ta.getAttribute('aria-label')}`,
        rects: Object.fromEntries(['np', 'bar', 'find', 'text', 'status'].map((k) => {
          const e = k === 'np' ? n : n.querySelector(`.np-${k}`);
          const r = e.getBoundingClientRect();
          return [k, e.hidden ? null : { top: r.top, bottom: r.bottom, left: r.left, right: r.right }];
        })),
        statusLine: ((c) => ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth', 'lineHeight'].reduce((a, k) => a + parseFloat(c[k]), 0))(getComputedStyle(n.querySelector('.np-status'))),
      };
    }),
    active: active ? `${active.localName}.${active.className}` : null,
    dialog: root.querySelector('.f-dialog:not(.fw-pre .f-dialog)')?.textContent ?? null,
    answers: [...root.querySelectorAll('.f-dialog footer button')].map((b) => ({ text: b.textContent, ...middle(b) })),
    preview: ((d) => d && { name: d.querySelector('strong').textContent, text: d.querySelector('pre')?.textContent.length ?? null, note: d.querySelector('.note').textContent })(root.querySelector('.fw-pre .f-dialog')),
    menu: [...root.querySelectorAll('.f-menu:not(.start)')].map((m) => [...m.querySelectorAll('button')].map((b) => ({ text: b.querySelector('span').textContent, ...middle(b) }))),
    buttons: [...root.querySelectorAll('.panel .tasks button')].map((b) => b.textContent),
    toast: ((t) => (t && !t.hidden ? t.textContent : null))(root.querySelector('.toast')),
    violations: window.violations ?? null,
    scripts: performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /^desktop(\.\w+)?\.js$/.test(n)),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const browser = page.context().browser();
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'shell-notepad', { programs: [], fontCache: false });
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
  const notepads = async (p) => (await windows(p)).filter((w) => w.kind === 'notepad');
  // The notepad's title as the display has it: it comes there by the page's port, windows() by the kernel's link, and
  // neither is ahead of the other, so a title is waited for, never read once after what the page shows.
  const titled = (p, title) => until(p, `the notepad titled ${title}`, async () => (await notepads(p))[0].title === title);
  const call = (p, fn, ...args) => p.evaluate(([fn, args]) => window.box.display[fn](...args), [fn, args]);
  const click = (p, at, options) => clickIn(p, at.x, at.y, options);
  const dbl = (p, at) => p.mouse.dblclick(at.x, at.y);
  const press = (p, key) => p.keyboard.press(key);
  const read = (p, file) => p.evaluate((f) => window.box.readFile(f).then((b) => [...b], () => null), file);
  const write = (p, file, data) => p.evaluate(([f, d]) => window.box.writeFile(f, typeof d === 'string' ? d : new Uint8Array(d)), [file, data]);
  const bytes = (text) => [...new TextEncoder().encode(text)];
  const icon = (s, name) => s.desk.find((i) => i.name === name);
  const answer = (s, text) => s.answers.find((a) => a.text === text);
  /** The text fills from the bar above it (the find bar when open) to the status bar, which ends where the window does. */
  const laidOut = (n, what) => {
    const { np, bar, find, text, status } = n.rects;
    const near = (a, b, of) => assert.ok(Math.abs(a - b) <= 1, `${what}: ${of} ${a} vs ${b}: ${JSON.stringify(n.rects)}`);
    near(text.top, (find ?? bar).bottom, `the text's top against the ${find ? 'find bar' : 'bar'}'s bottom`);
    near(text.bottom, status.top, "the text's bottom against the status bar's top");
    near(status.bottom, np.bottom, "the status bar's bottom against the window's");
    near(status.bottom - status.top, n.statusLine, "the status bar's height against one line's");
  };
  /**
   * boot() (with `limits`), enable(), attach() with the desktop; the files on the desktop. `opfs`: the desktop on that
   * directory of the origin private file system, the kernel's own mount; `handle`: on a handle of that directory, a
   * directory's handle mounted writable, or `readOnly` (its files there already).
   */
  const start = async (p, frame, limits, opfs = null, handle = null) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, limits, opfs, handle]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...(frame && { frame }), ...(limits && { limits }) }));
        await box.display.enable();
        await box.createDirectory('/root/Desktop', { recursive: true });
        if (opfs) await box.mount('/root/Desktop', { type: 'opfs', directory: opfs });
        if (handle) {
          const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(handle.dir);
          await box.mount('/root/Desktop', { type: 'directory', handle: dir }, { ...(handle.readOnly ? { readOnly: true } : { writable: 'always' }), git: false });
        } else {
          await box.writeFile('/root/Desktop/note.txt', 'one\r\ntwo\r\n');
          await box.writeFile('/root/Desktop/old.txt', new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]));
          await box.writeFile('/root/Desktop/nul.txt', new Uint8Array([0x61, 0, 0x62]));
          await box.writeFile('/root/Desktop/big.log', 'x\n'.repeat(800 << 10));
        }
        await box.display.attach(container, { desktop: { lang: 'en' } });
      },
      [frame ? frameUrl : null, movable, W, H, limits ?? null, opfs, handle],
    );
    const s = screenOf(p, frame);
    // Every press of the mouse into the frame waits for the frame to have the pointer there (pointerReaches()).
    if (frame && s && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
    if (s) await s.evaluate(() => {
      window.violations = [];
      document.addEventListener('securitypolicyviolation', (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
  };

  /** Opened, typed in, saved; changed elsewhere, gone; closed with changes; find, wrap; an old encoding; too large. */
  const edit = async (p, frame, label) => {
    await start(p, frame);
    const reach = !!screenOf(p, frame) && !(frame && browserName === 'firefox');
    if (!reach) {
      skip(`notepad (${label}): its window, keys, saves and questions`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
      return;
    }
    const FILE = '/root/Desktop/note.txt';
    let s = await shows(p, frame, 'the files on the desktop', (x) => icon(x, 'note.txt') && icon(x, 'big.log'));
    // (That a text opens without the file windows' script, which is asked for ahead at idle: 99-display-shell-files.mjs held().)
    assert.ok(!s.scripts.includes('desktop.notepad.js'), `no notepad before one opens: ${s.scripts}`);
    // The menu of a text: its first entry.
    await click(p, icon(s, 'note.txt'), { button: 'right' });
    s = await shows(p, frame, 'the menu of a text', (x) => x.menu.length === 1);
    assert.equal(s.menu[0][0].text, 'Open in Notepad');
    await click(p, s.menu[0][0]);
    s = await shows(p, frame, 'the notepad, read', (x) => x.notepads[0]?.text === 'one\ntwo\n');
    assert.ok(s.scripts.includes('desktop.notepad.js'), `its script: ${s.scripts}`);
    let [w] = await notepads(p);
    assert.deepEqual([w.title, w.path, w.focused, w.pid], ['note.txt - Notepad', FILE, true, 0]);
    let n = s.notepads[0];
    laidOut(n, 'the find bar closed');
    assert.deepEqual([n.status.slice(2), n.readOnly, n.spell, n.wrap, n.said, n.buttons.map((b) => b.text)], [['CRLF', 'UTF-8'], false, false, true, 'toolbar note.txt', ['Open…', 'Save', 'Save As…', 'Word wrap', 'Find']]);
    assert.match(n.font, /mono/i);
    assert.ok(s.buttons.includes('note.txt - Notepad'), `its taskbar button: ${s.buttons}`);
    s = await shows(p, frame, 'the keyboard in its text', (x) => x.active === 'textarea.np-text');
    // A double press on it again: the same window.
    await dbl(p, icon(s, 'note.txt'));
    s = await shows(p, frame, 'raised again, the keyboard in it', (x) => x.active === 'textarea.np-text');
    assert.equal((await notepads(p)).length, 1);

    // Typed in: the title marks it; a Tab types a tab; after Escape a Tab moves on.
    await press(p, 'Control+End');
    await p.keyboard.type('X');
    await press(p, 'Tab');
    s = await shows(p, frame, 'typed, the caret where it is', (x) => x.notepads[0].text === 'one\ntwo\nX\t' && x.notepads[0].status[1] === 'Ln 3, Col 3');
    await titled(p, '● note.txt - Notepad');
    await press(p, 'Escape');
    await press(p, 'Tab');
    s = await shows(p, frame, 'Tab after Escape moves on', (x) => x.active !== 'textarea.np-text');
    assert.equal(s.notepads[0].text, 'one\ntwo\nX\t');
    // Ctrl+S: saved whole, with the endings it had.
    await click(p, { x: 500, y: 300 });
    w = (await notepads(p))[0];
    await shows(p, frame, 'the keyboard in its text again', (x) => x.active === 'textarea.np-text');
    await press(p, 'Control+s');
    s = await shows(p, frame, 'saved', (x) => x.notepads[0].note === 'Saved');
    assert.deepEqual(await read(p, FILE), bytes('one\r\ntwo\r\nX\t'));
    await titled(p, 'note.txt - Notepad');

    // Changed in the box with nothing unsaved: read again.
    await write(p, FILE, 'three\n');
    s = await shows(p, frame, 'read again', (x) => x.notepads[0].text === 'three\n' && x.notepads[0].note === 'Changed elsewhere: reloaded');
    assert.deepEqual(s.notepads[0].status.slice(2), ['LF', 'UTF-8']);
    // With changes here: only said; the save asks; cancel leaves the file.
    await press(p, 'Control+Home');
    await p.keyboard.type('Y');
    await shows(p, frame, 'typed', (x) => x.notepads[0].text === 'Ythree\n');
    await write(p, FILE, 'four\n');
    s = await shows(p, frame, 'said, not read again', (x) => x.notepads[0].note === 'Changed elsewhere' && x.notepads[0].bad);
    assert.equal(s.notepads[0].text, 'Ythree\n');
    await press(p, 'Control+s');
    s = await shows(p, frame, 'asked', (x) => x.dialog);
    assert.match(s.dialog, /^“note\.txt” was changed or replaced elsewhere after it was opened\./);
    assert.deepEqual(s.answers.map((a) => a.text), ['Overwrite', 'Reload', 'Cancel']);
    await press(p, 'Escape');
    s = await shows(p, frame, 'cancelled', (x) => !x.dialog);
    assert.deepEqual(await read(p, FILE), bytes('four\n'));
    assert.equal(s.notepads[0].text, 'Ythree\n');
    // Overwrite: what is here goes in.
    await press(p, 'Control+s');
    s = await shows(p, frame, 'asked again', (x) => x.dialog);
    await click(p, answer(s, 'Overwrite'));
    s = await shows(p, frame, 'overwritten', (x) => !x.dialog && x.notepads[0].note === 'Saved');
    assert.deepEqual(await read(p, FILE), bytes('Ythree\n'));
    // Reload: what is here is dropped.
    await p.keyboard.type('Z');
    await write(p, FILE, 'five\n');
    await shows(p, frame, 'changed elsewhere', (x) => x.notepads[0].note === 'Changed elsewhere');
    await press(p, 'Control+s');
    s = await shows(p, frame, 'asked to reload', (x) => x.dialog);
    await click(p, answer(s, 'Reload'));
    s = await shows(p, frame, 'reloaded', (x) => !x.dialog && x.notepads[0].text === 'five\n');
    await titled(p, 'note.txt - Notepad');
    // Gone: saved back where it was, when asked to.
    await p.keyboard.type('W');
    await p.evaluate((f) => window.box.remove(f), FILE);
    await shows(p, frame, 'gone, said', (x) => x.notepads[0].note === '“note.txt” is no longer where it was.');
    await press(p, 'Control+s');
    s = await shows(p, frame, 'asked to make it again', (x) => x.dialog);
    assert.deepEqual(s.answers.map((a) => a.text), ['Save it there', 'Cancel']);
    await press(p, 'Enter');
    s = await shows(p, frame, 'made again', (x) => !x.dialog && x.notepads[0].note === 'Saved');
    assert.equal((await read(p, FILE)).length, 6);

    // Find: Ctrl+F, Enter the next, round the end; Escape back to the text. Word wrap off and on.
    await write(p, FILE, 'alpha beta\nBeta gamma\n');
    s = await shows(p, frame, 'read again for find', (x) => x.notepads[0].text === 'alpha beta\nBeta gamma\n');
    await press(p, 'Control+Home');
    await press(p, 'Control+f');
    s = await shows(p, frame, 'the find box', (x) => x.notepads[0].find && x.active === 'input.');
    laidOut(s.notepads[0], 'the find bar open');
    await p.keyboard.type('beta');
    // Found: selected in the text, which has the keyboard (so the selection is drawn); Enter there finds on, typing nothing.
    const FIND = 'alpha beta\nBeta gamma\n';
    const hit = (what, at, active = 'textarea.np-text') =>
      shows(p, frame, what, (x) => x.notepads[0].at[0] === at[0] && x.notepads[0].at[1] === at[1] && x.active === active && x.notepads[0].text === FIND);
    await press(p, 'Enter');
    s = await hit('the first, selected in the text with the keyboard', [6, 10]);
    await press(p, 'Enter');
    s = await hit('the next, whatever its case, no line typed', [11, 15]);
    s = await shows(p, frame, 'its line and column', (x) => x.notepads[0].status[1] === 'Ln 2, Col 1');
    await press(p, 'Enter');
    s = await hit('round the end', [6, 10]);
    await press(p, 'Shift+Enter');
    s = await hit('back round the start', [11, 15]);
    await press(p, 'F3');
    s = await hit('F3: the next', [6, 10]);
    await press(p, 'Shift+F3');
    s = await hit('Shift+F3: the one before', [11, 15]);
    await click(p, s.notepads[0].findButtons[1]);
    s = await hit('Next pressed, the keyboard left in the text', [6, 10]);
    // The caret moved: Enter is a new line again.
    await press(p, 'ArrowRight');
    await press(p, 'Enter');
    s = await shows(p, frame, 'a line typed once the caret moved', (x) => x.notepads[0].text === 'alpha beta\n\nBeta gamma\n');
    await press(p, 'Backspace');
    s = await shows(p, frame, 'the line taken back', (x) => x.notepads[0].text === FIND);
    // Ctrl+F with the bar open: back in the box, all of it selected.
    await press(p, 'Control+f');
    s = await shows(p, frame, 'the find box again, all selected', (x) => x.active === 'input.' && x.notepads[0].find.value === 'beta' && x.notepads[0].find.at.join() === '0,4');
    await press(p, 'End');
    await p.keyboard.type('x');
    await press(p, 'Enter');
    s = await shows(p, frame, 'none found, said, the keyboard left in the box', (x) => x.notepads[0].find?.found === 'Cannot find “betax”' && x.active === 'input.');
    await press(p, 'Escape');
    s = await shows(p, frame, 'the find box gone, the keyboard in the text', (x) => !x.notepads[0].find && x.active === 'textarea.np-text');
    laidOut(s.notepads[0], 'the find bar closed again');
    // As small as it goes (asked for less): the bars whole, each button on one line inside the window, the text between them.
    const sized = (await notepads(p))[0];
    await call(p, 'update', sized.id, { width: 120, height: 120 });
    const small = async (what) => {
      const x = await shows(p, frame, what, (y) => y.notepads[0].rects.np.right - y.notepads[0].rects.np.left < 600);
      const m = x.notepads[0];
      laidOut(m, what);
      assert.deepEqual(m.spill.filter((v) => v > 0), [], `${what}: nothing of the bars past their ends`);
      for (const b of m.buttons) assert.ok(b.box[0] >= m.rects.np.left && b.box[1] <= m.rects.np.right && b.box[3] <= m.rects.bar.bottom, `${what}: ${b.text} inside the bar: ${JSON.stringify([b.box, m.rects])}`);
      assert.ok(m.rects.text.bottom - m.rects.text.top >= 40, `${what}: some text in sight: ${JSON.stringify(m.rects)}`);
    };
    await small('as small as it goes');
    await press(p, 'Control+f');
    await small('as small as it goes, finding');
    await press(p, 'Escape');
    assert.deepEqual((await notepads(p)).map((w) => [w.width, w.height]), [[NOTEPAD_MIN[0], NOTEPAD_MIN[1]]], 'its least size');
    await call(p, 'update', sized.id, { width: sized.width, height: sized.height });
    await press(p, 'Control+f');
    await p.keyboard.type('gamma');
    await press(p, 'Enter');
    s = await hit('found again', [16, 21]);
    await press(p, 'Escape');
    s = await shows(p, frame, 'Escape in the text: the find box gone, the found still selected', (x) => !x.notepads[0].find && x.active === 'textarea.np-text' && x.notepads[0].at.join() === '16,21');
    await click(p, s.notepads[0].buttons[3]);
    s = await shows(p, frame, 'no wrap', (x) => !x.notepads[0].wrap && x.notepads[0].buttons[3].pressed === 'false');

    // Closing with changes: asked; cancel keeps it, Don't save closes it and leaves the file.
    await click(p, { x: 500, y: 300 });
    await p.keyboard.type('Q');
    await until(p, 'marked', async () => (await notepads(p))[0].title.startsWith('●'));
    await call(p, 'close', w.id);
    s = await shows(p, frame, 'asked as it closes', (x) => x.dialog);
    assert.deepEqual([s.dialog.startsWith('Do you want to save changes to “note.txt”?'), s.answers.map((a) => a.text)], [true, ['Save', "Don't save", 'Cancel']]);
    await press(p, 'Escape');
    await shows(p, frame, 'cancelled', (x) => !x.dialog && x.notepads.length === 1);
    assert.equal((await notepads(p)).length, 1);
    await call(p, 'close', w.id);
    s = await shows(p, frame, 'asked again', (x) => x.dialog);
    await click(p, answer(s, "Don't save"));
    await until(p, 'closed', async () => !(await notepads(p)).length);
    assert.deepEqual(await read(p, FILE), bytes('alpha beta\nBeta gamma\n'));
    // Save: saved, then closed.
    s = await state(p, frame);
    await dbl(p, icon(s, 'note.txt'));
    s = await shows(p, frame, 'opened again', (x) => x.notepads[0]?.text.startsWith('alpha') && x.active === 'textarea.np-text');
    await p.keyboard.type('S');
    [w] = await notepads(p);
    await until(p, 'marked', async () => (await notepads(p))[0].title.startsWith('●'));
    await call(p, 'close', w.id);
    s = await shows(p, frame, 'asked', (x) => x.dialog);
    await press(p, 'Enter');
    await until(p, 'saved and closed', async () => !(await notepads(p)).length);
    assert.deepEqual(await read(p, FILE), bytes('Salpha beta\nBeta gamma\n'));

    // Named a text, and none (a NUL): the menu said Notepad; said so, not opened, not downloaded.
    s = await state(p, frame);
    let downloads = 0;
    p.on('download', () => downloads++);
    await click(p, icon(s, 'nul.txt'), { button: 'right' });
    s = await shows(p, frame, 'the menu of nul.txt', (x) => x.menu.length === 1);
    assert.equal(s.menu[0][0].text, 'Open in Notepad');
    await click(p, s.menu[0][0]);
    s = await shows(p, frame, 'not a text, said', (x) => x.toast?.includes('“nul.txt” is not a text file: it was not opened.'));
    assert.deepEqual([s.notepads.length, downloads], [0, 0]);
    // Not UTF-8: only shown, and why. Too large: its start, previewed, and why.
    s = await state(p, frame);
    await dbl(p, icon(s, 'old.txt'));
    s = await shows(p, frame, 'an old encoding', (x) => x.notepads[0]?.text === 'café\n');
    assert.deepEqual([s.notepads[0].readOnly, s.notepads[0].note, s.notepads[0].status[3], s.notepads[0].buttons[1].disabled, s.notepads[0].buttons[2].disabled], [true, 'Not UTF-8: view only', 'Windows-1252', true, true]);
    await call(p, 'close', (await notepads(p))[0].id);
    await until(p, 'closed', async () => !(await notepads(p)).length);
    s = await state(p, frame);
    await dbl(p, icon(s, 'big.log'));
    s = await shows(p, frame, 'too large: previewed', (x) => x.preview?.text);
    assert.deepEqual([s.preview.text, s.preview.note, s.notepads.length], [256 << 10, 'The file is too large: only its first 256 KB can be viewed.', 0]);
    await press(p, 'Escape');
    s = await shows(p, frame, 'closed', (x) => !x.preview);
    assert.deepEqual(s.violations, [], "nothing the document's policy stopped");
  };

  /** In the page: no room to save, said in words; its folder gone; and how long keys and a find take in a text of 1 MiB. */
  const room = async (p) => {
    await start(p, false, { fsBytes: 4 << 20 });
    const FILE = '/root/Desktop/note.txt';
    let s = await shows(p, false, 'the files on the desktop', (x) => icon(x, 'note.txt'));
    await dbl(p, icon(s, 'note.txt'));
    s = await shows(p, false, 'the notepad, read', (x) => x.notepads[0]?.text === 'one\ntwo\n' && x.active === 'textarea.np-text');
    // More than there is room for, as if pasted.
    await p.evaluate(() => {
      const ta = document.querySelector('#screen > div').shadowRoot.querySelector('.np textarea');
      ta.value = 'y'.repeat(6 << 20);
      ta.dispatchEvent(new Event('input'));
    });
    await press(p, 'Control+s');
    s = await shows(p, false, 'not saved, said', (x) => x.notepads[0].bad && x.notepads[0].note.startsWith('Could not save'));
    assert.equal(s.notepads[0].note, 'Could not save: There is not enough space.');
    assert.deepEqual(await read(p, FILE), bytes('one\r\ntwo\r\n'), 'the file as it was');
    await p.evaluate(() => {
      const ta = document.querySelector('#screen > div').shadowRoot.querySelector('.np textarea');
      ta.value = 'one\ntwo\n';
      ta.dispatchEvent(new Event('input'));
    });
    await until(p, 'unmarked', async () => !(await notepads(p))[0].title.startsWith('●'));
    // Gone with its folder: said at once, not asked first whether to save it back there; saved as another (the chooser over it), as a text with no file is.
    await press(p, 'Control+End');
    await p.keyboard.type('G');
    await p.evaluate(() => window.box.remove('/root/Desktop', { recursive: true }));
    await shows(p, false, 'gone, said', (x) => x.notepads[0].note === '“note.txt” is no longer where it was.');
    await press(p, 'Control+s');
    s = await shows(p, false, 'its folder gone, said, not asked', (x) => x.dialog || (x.notepads[0].bad && x.notepads[0].note === 'Could not save: the folder it was in is gone'));
    assert.equal(s.dialog, null);
    await until(p, 'the chooser to save as', async () => (await windows(p)).some((w) => w.kind === 'picker' && w.title === 'Save As'));
    // Closed meanwhile: the chooser goes with it, nothing chosen; asked as it closes.
    await call(p, 'close', (await notepads(p))[0].id);
    s = await shows(p, false, 'asked as it closes', (x) => x.dialog);
    await click(p, answer(s, "Don't save"));
    await until(p, 'closed', async () => !(await notepads(p)).length);
    await p.evaluate(() => window.box.createDirectory('/root/Desktop'));

    // 1 MiB of lines of 63 characters: keys typed, a find to its end and round.
    const line = `${'lorem ipsum dolor sit amet '.repeat(2)}0123456789\n`;
    await write(p, '/root/Desktop/large.txt', line.repeat(Math.floor((1 << 20) / line.length)) + 'needle\n');
    s = await shows(p, false, 'its icon', (x) => icon(x, 'large.txt'));
    const t0 = performance.now();
    await dbl(p, icon(s, 'large.txt'));
    s = await shows(p, false, 'read', (x) => x.notepads[0]?.text.length > 1000000 && x.active === 'textarea.np-text', 30000);
    const opening = performance.now() - t0;
    await press(p, 'Control+End');
    const keys = await p.evaluate(async () => {
      const ta = document.querySelector('#screen > div').shadowRoot.querySelector('.np textarea');
      const before = ta.value.length;
      // Flush any pending place() rAF from focus/Control+End so the rAF brackets below capture each key's own place().
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      const frames = [];
      const works = [];
      for (let i = 0; i < 20; i++) {
        let beforePlace = 0;
        let afterPlace = 0;
        // Registered before execCommand, so FIFO rAF order runs this right before notepad's place() callback.
        requestAnimationFrame(() => {
          beforePlace = performance.now();
        });
        const t = performance.now();
        document.execCommand('insertText', false, 'k');
        const execEnd = performance.now();
        await new Promise((r) =>
          requestAnimationFrame(() => {
            afterPlace = performance.now();
            setTimeout(r);
          }),
        );
        const frameEnd = performance.now();
        frames.push(frameEnd - t);
        works.push(execEnd - t + Math.max(0, afterPlace - beforePlace));
      }
      frames.sort((a, b) => a - b);
      works.sort((a, b) => a - b);
      return {
        median: frames[10],
        most: frames.at(-1),
        workP25: works[5],
        workMedian: works[10],
        workMost: works.at(-1),
        added: ta.value.length - before,
      };
    });
    await press(p, 'Control+Home');
    await press(p, 'Control+f');
    await shows(p, false, 'the find box', (x) => x.notepads[0].find);
    await p.keyboard.type('needle');
    const f0 = performance.now();
    await press(p, 'Enter');
    s = await shows(p, false, 'found at its end', (x) => x.notepads[0].at[0] > 1000000);
    const finding = performance.now() - f0;
    console.log(`    notepad, 1 MiB: opened in ${Math.round(opening)} ms; a key ${keys.median.toFixed(1)} ms (median of 20, most ${keys.most.toFixed(1)}) to the next frame, main-thread work ${keys.workP25.toFixed(1)}/${keys.workMedian.toFixed(1)} ms (p25/median, most ${keys.workMost.toFixed(1)}); a find to the end ${Math.round(finding)} ms (with the test's round trips)`);
    assert.equal(keys.added, 20, `keys inserted in 1 MiB: ${keys.added}`);
    // Under heavy sibling-shard CPU contention, Chromium's cross-process frame pipeline wait (rAF->setTimeout) can
    // exceed 100 ms even when typing itself is fast; bound main-thread edit+place() work tightly, plus a frame ceiling.
    assert.ok(keys.workP25 < 50 && keys.workMedian < 100, `a key's main-thread work in 1 MiB: p25 ${keys.workP25.toFixed(1)} ms, median ${keys.workMedian.toFixed(1)} ms`);
    assert.ok(keys.median < 500, `a key to the next frame in 1 MiB: ${keys.median.toFixed(1)} ms`);
  };

  // Playwright's WebKit has no origin private file system in a context that is not persistent: getDirectory() fails.
  const NO_OPFS = 'no origin private file system in this browser context';
  const hasOpfs = (p) => p.evaluate(() => navigator.storage.getDirectory().then(() => true, () => false));
  /**
   * The text of file `name` in directory `dir` of the page's origin private file system, while the box may be saving
   * it. A save replaces the file whole (createWritable()), and the read of a snapshot fails if the file was replaced
   * since it was taken (NotReadableError) or is being replaced right then (NotFoundError; Chromium, 1 read in 100 of
   * a file written over and over): the snapshot is taken again, as the box does (docs/local-dir.md). A file that is
   * not there fails at its handle or its snapshot, not here.
   */
  const onDisk = (p, dir, name) =>
    p.evaluate(async ([dir, name]) => {
      const file = await (await (await navigator.storage.getDirectory()).getDirectoryHandle(dir)).getFileHandle(name);
      for (let tries = 0; ; tries++) {
        const snapshot = await file.getFile();
        try {
          return await snapshot.text();
        } catch (err) {
          if ((err.name !== 'NotReadableError' && err.name !== 'NotFoundError') || tries === 50) throw err;
        }
      }
    }, [dir, name]);

  /** On OPFS (in the page): saved through the storage's own writer; saved again without being asked (the stamp it gave). */
  const opfs = async (p) => {
    if (!(await hasOpfs(p))) return skip('notepad (page): saves on OPFS', NO_OPFS);
    const dir = `notepad-${Math.random().toString(36).slice(2)}`;
    await start(p, false, null, dir);
    const disk = () => onDisk(p, dir, 'note.txt');
    let s = await shows(p, false, 'the files on the desktop', (x) => icon(x, 'note.txt'));
    await dbl(p, icon(s, 'note.txt'));
    s = await shows(p, false, 'the notepad, read', (x) => x.notepads[0]?.text === 'one\ntwo\n' && x.active === 'textarea.np-text');
    await press(p, 'Control+End');
    await p.keyboard.type('A');
    await press(p, 'Control+s');
    s = await shows(p, false, 'saved', (x) => x.notepads[0].note === 'Saved');
    assert.equal(await disk(), 'one\r\ntwo\r\nA');
    await p.keyboard.type('B');
    await press(p, 'Control+s');
    s = await shows(p, false, 'saved again, unasked', (x) => x.notepads[0].note === 'Saved' && !x.notepads[0].bad && !x.dialog && !x.notepads[0].text.endsWith('A\n') && x.notepads[0].text.endsWith('AB'));
    assert.deepEqual([await disk(), s.dialog], ['one\r\ntwo\r\nAB', null]);
    await titled(p, 'note.txt - Notepad');
    await p.evaluate((d) => navigator.storage.getDirectory().then((r) => r.removeEntry(d, { recursive: true })).catch(() => {}), dir);
  };

  /**
   * On a directory's handle (of the origin private file system, in the page): saved without a question, the mark gone,
   * again unasked; changed in the box then: read again. Mounted read-only: shown read-only at once, and why.
   */
  const handles = async (p) => {
    if (!(await hasOpfs(p))) return skip("notepad (page): on a directory's handle", NO_OPFS);
    const dir = `notepad-handle-${Math.random().toString(36).slice(2)}`;
    // A directory of the page's origin private file system with f.txt in it (each context has its own).
    const seed = (page, text) =>
      page.evaluate(async ([d, text]) => {
        const f = await (await (await navigator.storage.getDirectory()).getDirectoryHandle(d, { create: true })).getFileHandle('f.txt', { create: true });
        const w = await f.createWritable();
        await w.write(text);
        await w.close();
      }, [dir, text]);
    await seed(p, 'one\n');
    await start(p, false, null, null, { dir });
    const FILE = '/root/Desktop/f.txt';
    const disk = () => onDisk(p, dir, 'f.txt');
    let s = await shows(p, false, 'the file on the desktop', (x) => icon(x, 'f.txt'));
    await dbl(p, icon(s, 'f.txt'));
    s = await shows(p, false, 'the notepad, read', (x) => x.notepads[0]?.text === 'one\n' && x.active === 'textarea.np-text');
    assert.equal(s.notepads[0].readOnly, false);
    await press(p, 'Control+End');
    await p.keyboard.type('A');
    await until(p, 'marked', async () => (await notepads(p))[0].title.startsWith('●'));
    await press(p, 'Control+s');
    s = await shows(p, false, 'saved, unasked', (x) => x.dialog || (x.notepads[0].note === 'Saved' && !x.notepads[0].bad));
    assert.deepEqual([s.dialog, await disk()], [null, 'one\nA']);
    await titled(p, 'f.txt - Notepad');
    await p.keyboard.type('B');
    await press(p, 'Control+s');
    s = await shows(p, false, 'saved again, unasked', (x) => x.dialog || (x.notepads[0].note === 'Saved' && x.notepads[0].text === 'one\nAB'));
    assert.deepEqual([s.dialog, await disk()], [null, 'one\nAB']);
    // A key and Ctrl+S, six times, faster than it saves: those asked for while one is under way are made after it.
    for (const c of 'CDEFGH') {
      await p.keyboard.type(c);
      await press(p, 'Control+s');
    }
    await until(p, 'the latest saved, the mark gone', async () => (await disk()) === 'one\nABCDEFGH' && (await notepads(p))[0].title === 'f.txt - Notepad');
    s = await shows(p, false, 'saved, unasked', (x) => x.dialog || x.notepads[0].note === 'Saved');
    assert.equal(s.dialog, null);
    await write(p, FILE, 'three\n');
    s = await shows(p, false, 'changed in the box: read again', (x) => x.notepads[0].text === 'three\n' && x.notepads[0].note === 'Changed elsewhere: reloaded');
    // Mounted read-only (another page, its own directory): read-only from the start, said why; its Save not to be pressed.
    p = await open();
    await seed(p, 'three\n');
    await start(p, false, null, null, { dir, readOnly: true });
    s = await shows(p, false, 'the file on the desktop', (x) => icon(x, 'f.txt'));
    await dbl(p, icon(s, 'f.txt'));
    s = await shows(p, false, 'read-only, said', (x) => x.notepads[0]?.text === 'three\n' && x.notepads[0].note === 'This location is read-only: view only');
    assert.deepEqual([s.notepads[0].readOnly, s.notepads[0].buttons[1].disabled], [true, true]);
    await p.evaluate((d) => navigator.storage.getDirectory().then((r) => r.removeEntry(d, { recursive: true })).catch(() => {}), dir);
  };

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      await step(`notepad (${label}): opened from a text's menu, one window a file; typed, Tab, saved in its endings; changed elsewhere, gone, closed with changes: asked; find, wrap; an old encoding only shown, too large previewed`, async () => {
        const p = await open();
        await edit(p, frame, label);
      });
    }
    await step("notepad (page): on a directory's handle saves unasked, again unasked, reads again what the box changes; mounted read-only: read-only at once", async () => {
      const p = await open();
      await handles(p);
    });
    await step('notepad (page): saves on OPFS, and again without being asked', async () => {
      const p = await open();
      await opfs(p);
    });
    await step('notepad (page): no room to save leaves the file as it was; keys and a find in 1 MiB', async () => {
      const p = await open();
      await room(p);
    });
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
