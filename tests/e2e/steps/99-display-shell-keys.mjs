// Where the keyboard goes as the user and the display move it among the desktop's own windows and the programs'
// (docs/desktop.md 键盘归谁, 贴边、切换窗口与显示桌面), in an empty embedding page (../embedders.mjs), in the page and in a
// frame on another origin. Its image is its own (the shared test image cache): the bundled toolbox and wlwin
// (tests/programs/wlwin.c) registered as an application, whose log says which keys it was given.
//
// The page's focus outside the screen (the embedder's body) stays there whatever the box does: windows opened, closed.
// Keys in a window of the desktop's own tell the display nothing (no keyboard message, no layout back); a press there
// tells it once. Tab onto a frame's buttons tells it nothing (they are the shell's); Enter there minimizes, and the
// keyboard follows the display to the program. The taskbar's button of the window with the keyboard minimizes it (a
// file window's as a program's), the keyboard to the one the display gives it next. A notepad, the task manager or a
// file window with the keyboard closed (close(), its frame's button): the keyboard where the display puts it next, a
// program, another file window or the desktop, never on nothing. The switcher (the page): twenty in a row, its word to
// the display late, a window that comes while it is up, a key while an input method composes, a text's selection kept.
// Playwright's Firefox can neither evaluate in nor send input into a cross-origin frame: there the frame's step is skipped.
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pressesReach } from '../frame-focus.mjs';

const W = 1000;
const H = 680;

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

/** In every document, before its scripts: how many layouts its ports were given, how many keyboard messages they sent. */
function counting() {
  const n = (window.counts = { layout: 0, keyboard: 0 });
  const d = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    ...d,
    set(f) {
      d.set.call(this, f && ((ev) => (ev.data?.type === 'layout' && n.layout++, f(ev))));
    },
  });
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (m, ...rest) {
    if (m?.type === 'keyboard') n.keyboard++;
    // The word that no window has the keyboard held back `window.lateHold` ms: the calls, another way to the display, get there first.
    if (m?.type === 'keyboard' && m.window === null && window.lateHold) return void setTimeout(() => post.call(this, m, ...rest), window.lateHold);
    return post.call(this, m, ...rest);
  };
}

/** In the document the screen is in: where its focus is, the frames' buttons, the taskbar's, the switcher, the counts. */
function look() {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const middle = (e) => {
    const r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const a = root.activeElement;
  // What has the page's focus: a kind of the desktop's own windows, the desktop, the screen's element, a frame's button, or nothing.
  const kind = !a ? 'nothing' : a.closest('.np') ? 'notepad' : a.closest('.tm') ? 'tasks' : a.closest('.fwin') ? 'files' : a.closest('.desk') ? 'desk' : a.closest('.frame') ? `frame ${a.closest('.frame').dataset.window} ${a.className}` : a.closest('.switch') ? 'switch' : a.className === 'screen' ? 'screen' : a.localName;
  const sw = root.querySelector('.switch');
  const ta = root.querySelector('.np textarea');
  return {
    focus: kind,
    counts: { ...window.counts },
    files: performance.getEntriesByType('resource').some((e) => e.name.endsWith('/desktop.files.js')),
    frames: [...root.querySelectorAll('.frame')].map((f) => ({ id: Number(f.dataset.window), shown: f.style.display !== 'none', close: middle(f.querySelector('button.close')) })),
    panel: [...root.querySelectorAll('.panel .tasks button')].map((b) => ({ pressed: b.getAttribute('aria-pressed'), ...middle(b) })),
    switcher: sw && [...sw.children].map((b) => [b.textContent, b.getAttribute('aria-selected') === 'true']),
    text: ta && { at: [ta.selectionStart, ta.selectionEnd], focused: root.activeElement === ta },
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
  const opened = [];
  const errors = [];
  const step = async (name, fn) => {
    try {
      await run(name, fn);
    } finally {
      for (const c of opened.splice(0)) await c.close().catch(() => {});
    }
  };
  const open = async () => {
    const context = await browser.newContext({ viewport: { width: W, height: H + 40 }, locale: 'en-US' });
    opened.push(context);
    await context.addInitScript(counting);
    const p = await context.newPage();
    p.on('pageerror', (e) => errors.push(String(e)));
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
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const of = (ws, id) => ws.find((w) => w.id === id);
  const focusedIn = (ws) => ws.find((w) => w.focused)?.id ?? null;
  /** Until box.display.windows() has the keyboard in window `id` (null: in none) and the screen's document has its focus on `kind`. */
  const at = (p, frame, what, id, kind) =>
    until(p, what, async () => {
      const [ws, s] = [await windows(p), await state(p, frame)];
      return focusedIn(ws) === id && s.focus === kind ? s : null;
    }).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify([await windows(p), (await state(p, frame))?.focus])}`);
    });
  const call = (p, op, ...args) => p.evaluate(([op, args]) => window.box.display[op](...args), [op, args]);
  /** The desktop's own calls (no public one), as its menus make them. */
  const own = (p, op, ...args) => p.evaluate(([op, args]) => window.box.link.call('display', op, ...args), [op, args]);
  const termKeys = async (p) => (await p.evaluate(() => window.box.readFile('/tmp/term.log', 'utf-8').catch(() => ''))).split('\n').filter((l) => /^key /.test(l)).length;
  /** A key typed now reaches Term (its log says so). */
  const termHears = async (p, what) => {
    const from = await termKeys(p);
    await p.keyboard.press('KeyZ');
    await until(p, `${what}: Term hears the key`, async () => (await termKeys(p)) > from);
  };
  const into = async (p, id) => {
    const w = of(await windows(p), id);
    await clickIn(p, w.x + w.width / 2, w.y + w.height / 2);
  };
  const place = (p, id, x, y) => call(p, 'update', id, { x, y, width: 400, height: 300 });

  /** boot(), enable(), attach() with the desktop; Term's window; a file window on /root. */
  const start = async (p, frame) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h]) => {
        const container = window.g.container(w, h);
        const frame = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot({ ...(frame && { frame }) }));
        await box.display.enable();
        await box.display.attach(container, { desktop: { lang: 'en' } });
        await box.writeFile('/root/a.txt', 'hello world\n');
      },
      [frame ? frameUrl : null, movable, W, H],
    );
    if (frame) pressesReach(p, () => screenOf(p, frame));
    await until(p, 'Term', async () => await p.evaluate(() => window.box.display.launch('term.desktop').then(() => true, () => false)));
    const term = (await until(p, "Term's window", async () => (await windows(p)).find((w) => w.app === 'term.desktop'))).id;
    await until(p, "Term's frame", async () => (await state(p, frame))?.frames.some((f) => f.id === term));
    const files = await call(p, 'openFiles', '/root');
    await call(p, 'update', files, { x: 300, y: 200, width: 360, height: 240 });
    await until(p, 'the file window drawn, its script there', async () => ((s) => s?.files && s.frames.some((f) => f.id === files && f.shown))(await state(p, frame)));
    return { term, files };
  };

  /** Keys in a window of the desktop's own, Tab onto its frame's buttons, the taskbar's button of the window with the keyboard. */
  const keys = async (p, frame, term, files) => {
    // A press in the file window (it has the keyboard already): the display told, a layout back. Ten keys: nothing told,
    // no layout. Another press: told again.
    const before = (await state(p, frame)).counts;
    await into(p, files);
    await at(p, frame, 'the file window pressed', files, 'files');
    for (let i = 0; i < 10; i++) await p.keyboard.press(i % 2 ? 'ArrowUp' : 'ArrowDown');
    await into(p, files);
    let s = await until(p, 'two presses told, their layouts back', async () => ((x) => x.counts.keyboard >= before.keyboard + 2 && x.counts.layout >= before.layout + 2 && x)(await state(p, frame)));
    assert.deepEqual([s.counts.keyboard - before.keyboard, s.counts.layout - before.layout], [2, 2], 'two presses and ten keys between: two keyboard messages, two layouts');
    // Tab onto the frame's buttons: the shell's, the display not told (its keyboard stays in the file window).
    let n = 0;
    while (!(s = await state(p, frame)).focus.startsWith(`frame ${files} minimize`)) {
      assert.ok(++n < 12, `Tab never came to the frame's minimize button: ${s.focus}`);
      await p.keyboard.press('Tab');
    }
    assert.equal(s.counts.keyboard, before.keyboard + 2, 'Tab onto the frame told nothing');
    assert.equal(focusedIn(await windows(p)), files);
    // Enter there: minimized; the keyboard to Term, and the page's with it (not left on the hidden button).
    await p.keyboard.press('Enter');
    await at(p, frame, 'minimized by its button: Term with the keyboard', term, 'screen');
    await termHears(p, 'after the frame button');
    // The taskbar: the file window's button shows it with the keyboard; pressed again, minimized, the keyboard to Term.
    s = await state(p, frame);
    await clickIn(p, s.panel[1].x, s.panel[1].y);
    await at(p, frame, 'shown from the taskbar', files, 'files');
    await clickIn(p, s.panel[1].x, s.panel[1].y);
    await until(p, 'minimized from the taskbar', async () => of(await windows(p), files).state === 'minimized');
    await at(p, frame, 'Term with the keyboard', term, 'screen');
    await termHears(p, 'after the taskbar');
    // Term's own, the same: minimized; no window left shown, the desktop has the keyboard. Again: Term back with it.
    await clickIn(p, s.panel[0].x, s.panel[0].y);
    await until(p, 'Term minimized from the taskbar', async () => of(await windows(p), term).state === 'minimized');
    await at(p, frame, 'the desktop with the keyboard', null, 'desk');
    await clickIn(p, s.panel[0].x, s.panel[0].y);
    await at(p, frame, 'Term shown from the taskbar', term, 'screen');
  };

  /** Each kind of the desktop's own windows, with the keyboard, closed both ways: the keyboard where the display puts it next. */
  const closing = async (p, frame, term, files) => {
    const opens = { notepad: () => own(p, 'openNotepad', '/root/a.txt', 'a.txt'), tasks: () => own(p, 'openTasks', 'Task Manager'), files: () => call(p, 'openFiles', '/tmp') };
    for (const kind of ['notepad', 'tasks', 'files']) {
      for (const how of ['close()', 'its button']) {
        const id = await opens[kind]();
        await place(p, id, 120, 60);
        await until(p, `the ${kind} drawn`, async () => (await state(p, frame)).frames.some((f) => f.id === id && f.shown));
        await into(p, id);
        const s = await at(p, frame, `the ${kind} pressed`, id, kind);
        if (how === 'close()') await call(p, 'close', id);
        else await clickIn(p, ...(({ x, y }) => [x, y])(s.frames.find((f) => f.id === id).close));
        await at(p, frame, `the ${kind} closed by ${how}: Term with the keyboard`, term, 'screen');
        await termHears(p, `the ${kind} closed by ${how}`);
      }
    }
    // Next, a file window; then nothing shown: the desktop.
    await call(p, 'update', files, { focused: true });
    await at(p, frame, 'the file window back', files, 'files');
    let id = await own(p, 'openNotepad', '/root/a.txt', 'a.txt');
    await into(p, id);
    await at(p, frame, 'the notepad pressed', id, 'notepad');
    await call(p, 'close', id);
    await at(p, frame, 'the notepad closed: the file window with the keyboard', files, 'files');
    for (const w of [files, term]) await call(p, 'update', w, { state: 'minimized' });
    id = await own(p, 'openNotepad', '/root/a.txt', 'a.txt');
    await into(p, id);
    await at(p, frame, 'the notepad pressed, nothing else shown', id, 'notepad');
    await call(p, 'close', id);
    await at(p, frame, 'the notepad closed: the desktop with the keyboard', null, 'desk');
  };

  /**
   * The page's focus outside the screen (a press on the embedder's page beside it: its body): what the box does takes it
   * from there in no case. A program's new window, a program going with the next a program's or a file window, a window of
   * the desktop's own opened and closed: the embedder's body has the focus still, a key there reaches nothing in the box
   * (the notepad would ask as it closed; Term would log it). A press back in the screen: the keys are the box's again.
   */
  const outside = async (p, frame, term, files) => {
    const body = () => p.evaluate(() => document.activeElement === document.body);
    const keep = async (what) => {
      await p.keyboard.press('KeyQ');
      assert.ok(await body(), `${what}: the embedder's body has the focus still`);
    };
    const launched = async () => {
      const n = (await windows(p)).length;
      await p.evaluate(() => window.box.display.launch('term.desktop'));
      return (await until(p, 'a new Term with the keyboard', async () => ((ws) => ws.length > n && ws.at(-1).app === 'term.desktop' && ws.at(-1).focused && ws.at(-1))(await windows(p)))).id;
    };
    const kill = async (id) => {
      const { pid } = of(await windows(p), id);
      await p.evaluate((pid) => window.box.kill(pid, 9), pid);
      await until(p, `window ${id} gone`, async () => !of(await windows(p), id));
    };
    await into(p, files);
    await at(p, frame, 'the file window pressed', files, 'files');
    await p.mouse.click(W / 2, H + 20);
    await until(p, "the embedder's body", body);
    // A program's new window; it goes, the file window next (the keyboard there in the display).
    const t2 = await launched();
    await keep('a new window');
    await kill(t2);
    await until(p, 'the file window with the keyboard', async () => focusedIn(await windows(p)) === files);
    await keep('a program gone, a file window next');
    // A program goes, a program next.
    await call(p, 'update', files, { state: 'minimized' });
    const t3 = await launched();
    await kill(t3);
    await until(p, 'Term with the keyboard', async () => focusedIn(await windows(p)) === term);
    await keep('a program gone, a program next');
    // A notepad opened (the keyboard there in the display) and closed.
    const note = await own(p, 'openNotepad', '/root/a.txt', 'a.txt');
    await until(p, 'the notepad with the keyboard', async () => focusedIn(await windows(p)) === note);
    await keep('a notepad opened');
    await call(p, 'close', note);
    await until(p, 'the notepad gone', async () => !of(await windows(p), note));
    await keep('a notepad closed');
    // Back in the screen: Term's keys; none of the q's before reached it.
    const w = of(await windows(p), term);
    await clickIn(p, w.x + w.width / 2, w.y + w.height / 2);
    await at(p, frame, 'Term pressed', term, 'screen');
    await termHears(p, 'back in the screen');
    const log = await p.evaluate(() => window.box.readFile('/tmp/term.log', 'utf-8'));
    assert.ok(!/^key 16 /m.test(log), `no Q reached a Term: ${log.slice(-400)}`);
    await call(p, 'update', files, { focused: true });
    await at(p, frame, 'the file window back', files, 'files');
  };

  try {
    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      await step(`keys (${label}): the embedder's page keeps its focus whatever the box does; a press tells once, keys never; Tab onto a frame's buttons; the taskbar's button of the window with the keyboard minimizes it; the keyboard where the display puts it after a window of the desktop's own closes`, async () => {
        if (frame && browserName === 'firefox') return skip(`keys (${label})`, "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)");
        const p = await open();
        const { term, files } = await start(p, frame);
        await outside(p, frame, term, files);
        await keys(p, frame, term, files);
        await closing(p, frame, term, files);
        assert.deepEqual(errors.splice(0), []);
      });
    }

    await step('keys (page): the switcher twenty times in a row, a window that comes while it is up, a key while composing, a selection kept', async () => {
      const p = await open();
      const { term, files } = await start(p, false);
      const note = await own(p, 'openNotepad', '/root/a.txt', 'a.txt');
      await place(p, note, 120, 60);
      await until(p, 'the notepad drawn', async () => (await state(p, false)).text);
      await into(p, note);
      await at(p, false, 'the notepad with the keyboard', note, 'notepad');
      const order = async () => (await windows(p)).map((w) => w.id);
      assert.deepEqual(await order(), [term, files, note]);
      // Twenty in a row, each as a person's, after the last has landed: back to the one before each time (the file window,
      // the notepad, in turn), the order of the windows with it; twenty, to where it began. (Quicker than the display's
      // answers, docs/desktop.md 切换窗口: see there.)
      for (let i = 0; i < 20; i++) {
        const want = i % 2 ? note : files;
        await p.keyboard.down('Alt');
        await p.keyboard.press('PageDown');
        await p.keyboard.up('Alt');
        await at(p, false, `switch ${i + 1}: ${want}`, want, want === note ? 'notepad' : 'files');
        assert.deepEqual(await order(), want === note ? [term, files, note] : [term, note, files]);
      }
      assert.equal((await state(p, false)).switcher, null);
      // The panel's word to the display (no window has the keyboard) later than the choice, as Firefox, loaded, has it
      // sometimes: the one chosen has the keyboard all the same, not none of them (the desktop's view the page's focus).
      await p.evaluate(() => (window.lateHold = 60));
      for (const want of [files, note]) {
        await p.keyboard.down('Alt');
        await p.keyboard.press('PageDown');
        await p.keyboard.up('Alt');
        await at(p, false, `the word late: ${want}`, want, want === note ? 'notepad' : 'files');
      }
      await p.evaluate(() => (window.lateHold = 0));
      // A selection in the text: away and back, it is there still.
      await screenOf(p, false).evaluate(() => {
        const ta = document.querySelector('#screen > div').shadowRoot.querySelector('.np textarea');
        ta.setSelectionRange(2, 7);
      });
      for (const want of [files, note]) {
        await p.keyboard.down('Alt');
        await p.keyboard.press('PageDown');
        await p.keyboard.up('Alt');
        await at(p, false, `switched to ${want}`, want, want === note ? 'notepad' : 'files');
      }
      assert.deepEqual((await state(p, false)).text, { at: [2, 7], focused: true });
      // A key while an input method composes is not the switcher's; the same key otherwise is (Esc: back).
      const composing = (isComposing) =>
        screenOf(p, false).evaluate((isComposing) => {
          const root = document.querySelector('#screen > div').shadowRoot;
          root.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', code: 'PageDown', altKey: true, isComposing, bubbles: true, composed: true, cancelable: true }));
          return !!root.querySelector('.switch');
        }, isComposing);
      assert.equal(await composing(true), false, 'composing: no panel');
      assert.equal(await composing(false), true, 'the same key not composing: the panel');
      // (Alt is held while the panel is up: Esc comes with it.)
      await p.keyboard.press('Alt+Escape');
      await at(p, false, 'Esc: the notepad again', note, 'notepad');
      // A window comes while the panel is up (a second Term): the panel as it came up, its choice made as Alt goes up.
      await p.keyboard.down('Alt');
      await p.keyboard.press('PageDown');
      let s = await until(p, 'the panel', async () => ((x) => x.switcher && x)(await state(p, false)));
      const cells = s.switcher;
      assert.deepEqual(cells.map(([, on]) => on), [false, true, false]);
      await p.evaluate(() => window.box.display.launch('term.desktop'));
      await until(p, 'a second Term', async () => (await windows(p)).length === 4);
      s = await until(p, 'the second Term in the layout', async () => ((x) => x.panel.length === 4 && x)(await state(p, false)));
      assert.deepEqual(s.switcher, cells, 'the panel as it came up');
      await p.keyboard.up('Alt');
      await at(p, false, 'Alt up: the one chosen, the file window', files, 'files');
      assert.equal((await state(p, false)).switcher, null);
      assert.deepEqual(errors.splice(0), []);
    });
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
