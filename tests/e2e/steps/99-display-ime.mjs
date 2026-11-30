// Input methods (docs/display.md 输入法): a program's text input (zwp_text_input_v3) on a page, in empty embedding pages
// (../embedders.mjs). The Python client of display-cases.ts enables one at each enter (--text-input) and moves its
// cursor rectangle 10 units right for each character committed. On a page: no client with text input, no textarea;
// one, a textarea in the screen at its cursor (the browser's candidate window goes there), which takes the keyboard
// with a click; a composition goes to the client as preedit and its end as text, once (a surrogate pair in it); Enter
// that ends a composition and the keys of one are not the client's; keys without one are keys, not text; the textarea
// follows the cursor; a paste and the pointer lock as before; the client gone, the textarea goes. In a frame on
// another origin, the same. Then real programs: sdl3-demo's text (SDL3 enables text input), and foot (built with IME)
// typing Chinese into bash, drawn with the CJK font layer where the program package has it.
//
// No input method runs in a headless browser. What each step drives, and whether the browser's events are its own:
// Chromium: CDP's Input.imeSetComposition and Input.insertText, the browser's own composition (trusted events);
// Firefox: Playwright's keyboard.insertText, a composition committed at once (trusted; no preedit); WebKit: insertText,
// text put in without a composition (trusted). Compositions with updates in Firefox and WebKit, both orders of a
// composition's end and its last input (Chromium's, Firefox's), and Safari's Enter after compositionend (keyCode 229)
// are events made in the page (CompositionEvent, InputEvent, KeyboardEvent; untrusted): they check the page's
// handling, not the browsers'. Real input methods (pinyin, Japanese, Korean) are for people to test (docs/display.md).
import fs from 'node:fs';
import path from 'node:path';
import { keysFor, WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { FOOT_PAD } from '../../foot-pad.mjs';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** What the screen's textarea holds while nothing is composed (src/display/page.ts). */
const PAD = ' '.repeat(16);

/** In the page: boot() (`image` the root filesystem), a fixed container, programs whose output is kept, a textarea of the page's. */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  const dec = new TextDecoder();
  window.g = {
    boot: (options = {}) => boot({ rootfs: `/${image}`, ...options }),
    outs: {},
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
    text() {
      let t = document.getElementById('text');
      if (!t) {
        t = document.createElement('textarea');
        t.id = 'text';
        t.style.cssText = 'position: fixed; left: 10px; bottom: 10px; width: 300px; height: 40px';
        document.body.append(t);
      }
      return t;
    },
    run(name, path, args, env) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(path, args, { env, onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
  };
}

/** In the screen's document: its input method's textarea as it is (none: null), and whether the screen has the keyboard there. */
function ime() {
  const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
  const shadow = host?.shadowRoot;
  const ta = shadow?.querySelector('.ime');
  const active = shadow?.activeElement;
  return {
    textarea: ta ? { left: ta.offsetLeft, top: ta.offsetTop, height: ta.offsetHeight, value: ta.value, caret: [ta.selectionStart, ta.selectionEnd], scrollLeft: ta.scrollLeft, room: ta.scrollWidth - ta.clientWidth, inputMode: ta.inputMode, enterKeyHint: ta.enterKeyHint } : null,
    focus: !active ? `none (the document's: ${document.activeElement?.tagName}, has focus: ${document.hasFocus()})` : active === ta ? 'textarea' : active.classList.contains('screen') ? 'screen' : active.tagName,
  };
}

/**
 * In the screen's document: events made in the page at the input method's textarea (untrusted), as a browser sends them.
 * `steps`: ['start'] | ['update', text, selectionStart, selectionEnd] (the composition's text and the selection in it,
 * put after what the textarea held when it started, then compositionupdate and input as composing) | ['end', data] |
 * ['input-after', data] (Firefox's input after compositionend) | ['key', code, init] (a keydown and keyup;
 * `init.keyCode` set on the event, as the constructor does not take it everywhere).
 */
function synth(steps) {
  const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
  const ta = host.shadowRoot.querySelector('.ime');
  for (const [what, a, b, c] of steps) {
    if (what === 'start') {
      ta.before = ta.value;
      ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    } else if (what === 'update') {
      ta.value = ta.before + a;
      ta.setSelectionRange(ta.before.length + b, ta.before.length + c);
      ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: a, bubbles: true }));
      ta.dispatchEvent(new InputEvent('input', { data: a, inputType: 'insertCompositionText', isComposing: true, bubbles: true }));
    } else if (what === 'end') ta.dispatchEvent(new CompositionEvent('compositionend', { data: a, bubbles: true }));
    else if (what === 'input-after') ta.dispatchEvent(new InputEvent('input', { data: a, inputType: 'insertCompositionText', isComposing: false, bubbles: true }));
    else if (what === 'key') {
      for (const type of ['keydown', 'keyup']) {
        const ev = new KeyboardEvent(type, { code: a, key: b.key, isComposing: !!b.isComposing, bubbles: true, cancelable: true, composed: true });
        if (b.keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: b.keyCode });
        ta.dispatchEvent(ev);
      }
    }
  }
}

export default async function ({ page, step, skip, assert, has, root, browserName }) {
  if (!(await has('/usr/bin/python3'))) return skip('input methods', 'the demo image has no python3 (demo/apps)');
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const apps = path.join(root, 'demo/apps');
  const have = (f) => fs.existsSync(path.join(apps, f));
  const opened = [];
  const open = async (image = 'demo/rootfs.h5img') => {
    for (const c of opened.splice(0)) await c.close();
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup, image);
    return p;
  };
  const until = (p, name, pattern, ms = 30000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  const out = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
  /** Waits for `name`'s output since `from` to match. */
  const since = (p, name, from, pattern, ms = 10000) =>
    p.waitForFunction(([n, f, s]) => new RegExp(s, 'm').test(window.g.outs[n].text.slice(f)), [name, from, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}: ${pattern}\n${name} printed since:\n${(await out(p, name)).slice(from)}`);
    });
  const screenDoc = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) ?? null : p);
  const imeWhen = async (doc, test, what) => {
    let s;
    for (const end = performance.now() + 10000; performance.now() < end; await new Promise((r) => setTimeout(r, 30))) if (test((s = await doc.evaluate(ime)))) return s;
    assert.fail(`${what}: ${JSON.stringify(s)}`);
  };
  const windowOf = async (p, title) => {
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === title);
      if (w) return w;
    }
    throw new Error(`no window ${title}`);
  };
  /** Boots a box (in a frame, or on the page), its display on a 640 x 400 container without a shell. */
  const start = async (p, frame, image = 'demo/rootfs.h5img') => {
    await p.evaluate(
      async ([url, image, client]) => {
        const frame = url && { url, parent: window.g.container(640, 400) };
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.writeFile('/tmp/wl.py', client);
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(640, 400), { shell: false });
        window.g.text();
      },
      [frame ? frameUrl : null, image, WAYLAND_CLIENT_PY],
    );
    return screenDoc(p, frame);
  };
  const python = (p, name, args) => p.evaluate(([n, a]) => window.g.run(n, '/usr/bin/python3', ['/tmp/wl.py', ...a]), [name, args]);
  const cdp = browserName === 'chromium' ? (p) => p.context().newCDPSession(p) : null;
  /** Text committed the way this browser can (see the top): a composition's end in Chromium and Firefox, text put in in WebKit. */
  const commitText = async (p, text) => {
    if (cdp) {
      const s = await cdp(p);
      await s.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      await s.send('Input.insertText', { text });
      await s.detach();
    } else await p.keyboard.insertText(text);
  };

  /**
   * The checks on the Python client in the screen's document `doc` (the page's or the frame's): its window at the
   * container's corner. `full`: all of them (on a page); else the textarea, the keyboard, a commit and the end.
   */
  const imeChecks = async (p, doc, full) => {
    // A client without text input: no textarea, before or after a click.
    await python(p, 'plain', ['plain', 'org.example.plain', '200', '100', '00ffff']);
    await until(p, 'plain', /^mapped$/);
    await clickIn(p, 30, 20);
    await until(p, 'plain', /^button 272 0$/);
    assert.deepEqual(await doc.evaluate(ime), { textarea: null, focus: 'screen' }, 'no text input, no textarea');
    await p.evaluate(async () => window.box.display.close((await window.box.display.windows())[0].id));
    await until(p, 'plain', /^close$/);
    // One with text input: its textarea at its cursor (the window at 0, 0: units are CSS pixels), the keyboard with a click.
    await python(p, 'ti', ['ti', 'org.example.ti', '300', '120', 'ffff00', '--text-input']);
    await until(p, 'ti', /^ti enter$/);
    const w = await windowOf(p, 'ti');
    let s = await imeWhen(doc, (x) => x.textarea, 'a textarea for the client');
    assert.deepEqual([s.textarea.left - w.x, s.textarea.top - w.y, s.textarea.height, s.textarea.enterKeyHint], [10, 20, 18, 'enter']);
    await clickIn(p, w.x + 100, w.y + 60);
    s = await imeWhen(doc, (x) => x.focus === 'textarea', 'the textarea has the keyboard after a click');
    // Its pads, the caret after them and in sight (the candidate window is where the caret is).
    assert.deepEqual([s.textarea.value, s.textarea.caret], [PAD, [PAD.length, PAD.length]]);
    assert.ok(s.textarea.room > 0 && s.textarea.scrollLeft >= s.textarea.room - 1, `the caret after the pads is in sight: ${JSON.stringify(s.textarea)}`);
    // Keys without a composition are keys (wl_keyboard), not text: nothing goes into the textarea (its pads alone).
    let from = (await out(p, 'ti')).length;
    await p.keyboard.press('KeyA');
    await since(p, 'ti', from, /^key 30 1\nkey 30 0$/);
    assert.doesNotMatch((await out(p, 'ti')).slice(from), /^(commit|preedit)/m);
    assert.equal((await doc.evaluate(ime)).textarea.value, PAD);
    // Committed text, once, a surrogate pair in it; the textarea follows the cursor (10 units a character).
    from = (await out(p, 'ti')).length;
    await commitText(p, '你好𠮷');
    await since(p, 'ti', from, /^commit "你好𠮷"\ndone \d+$/);
    await p.waitForTimeout(300);
    assert.equal((await out(p, 'ti')).slice(from).match(/^commit /gm).length, 1, 'one commit');
    s = await imeWhen(doc, (x) => x.textarea?.left - w.x === 40, 'the textarea at the cursor moved by three characters');
    assert.deepEqual([s.textarea.value, s.textarea.caret], [PAD, [PAD.length, PAD.length]]);
    assert.ok(s.textarea.scrollLeft >= s.textarea.room - 1, `the caret still in sight: ${JSON.stringify(s.textarea)}`);
    if (full) {
      // A composition: preedit at each update, its end the text; Enter (and any key) while composing is the input
      // method's, not the client's. Chromium's own (CDP), then one made in the page in every browser, each update in a
      // task of its own.
      const compose = async (how) => {
        from = (await out(p, 'ti')).length;
        await how();
        await since(p, 'ti', from, /^commit "你"\ndone \d+$/);
        await p.waitForTimeout(300);
        const got = (await out(p, 'ti')).slice(from);
        // Chromium's commit is its last update (the text, its caret at the end) and the end: that update first.
        assert.match(got, /^preedit "ni" 2 2\ndone \d+\npreedit "你" 0 3\ndone \d+\n(preedit "你" 3 3\ndone \d+\n)?commit "你"/m);
        assert.doesNotMatch(got, /^key 28 /m, 'Enter ending the composition is not the client\'s');
      };
      if (cdp)
        await compose(async () => {
          const c = await cdp(p);
          await c.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
          await since(p, 'ti', from, /^preedit "ni" 2 2$/);
          await c.send('Input.imeSetComposition', { text: '你', selectionStart: 0, selectionEnd: 1 });
          await since(p, 'ti', from, /^preedit "你" 0 3$/);
          await c.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code: 'Enter', windowsVirtualKeyCode: 229 });
          await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
          // The commit: Chromium's last update and the end, in one task: one commit.
          await c.send('Input.insertText', { text: '你' });
          await c.detach();
        });
      await compose(async () => {
        await doc.evaluate(synth, [['start'], ['update', 'ni', 2, 2]]);
        await since(p, 'ti', from, /^preedit "ni" 2 2$/);
        await doc.evaluate(synth, [['update', '你', 0, 1]]);
        await since(p, 'ti', from, /^preedit "你" 0 3$/);
        await doc.evaluate(synth, [['key', 'Enter', { key: 'Enter', isComposing: true }], ['end', '你']]);
      });
      let got;
      // Firefox's order (the last input after compositionend) commits once; Safari's Enter after compositionend
      // (keyCode 229) and the key that starts a composition (keyCode 229, not composing yet) are not the client's.
      from = (await out(p, 'ti')).length;
      await doc.evaluate(synth, [['key', 'KeyZ', { key: 'Process', keyCode: 229 }], ['start'], ['update', 'zhong', 5, 5], ['end', '中'], ['input-after', '中'], ['key', 'Enter', { key: 'Enter', keyCode: 229 }]]);
      await since(p, 'ti', from, /^commit "中"\ndone \d+$/);
      await p.waitForTimeout(300);
      got = (await out(p, 'ti')).slice(from);
      assert.equal(got.match(/^commit /gm).length, 1, `one commit: ${got}`);
      assert.doesNotMatch(got, /^key /m, `no key: ${got}`);
      // Updates and the end in one task (Chromium's commit is its last update and the end): each update as it comes, then
      // the text, once.
      from = (await out(p, 'ti')).length;
      await doc.evaluate(synth, [['start'], ['update', 'pin', 3, 3]]);
      await since(p, 'ti', from, /^preedit "pin" 3 3$/);
      await doc.evaluate(synth, [['update', '拼', 1, 1], ['update', '拼音', 2, 2], ['end', '拼音']]);
      await since(p, 'ti', from, /^commit "拼音"\ndone \d+$/);
      await p.waitForTimeout(300);
      got = (await out(p, 'ti')).slice(from);
      assert.match(got, /^preedit "pin" 3 3\ndone \d+\npreedit "拼" 3 3\ndone \d+\npreedit "拼音" 6 6\ndone \d+\ncommit "拼音"\ndone \d+\n/m, `each update, then the text: ${got}`);
      assert.equal(got.match(/^commit /gm).length, 1, `one commit: ${got}`);
      // A paste with the textarea focused: the system's clipboard becomes the box's, nothing goes into the textarea.
      await p.fill('#text', 'pasted while composing');
      await p.focus('#text');
      await p.keyboard.press('ControlOrMeta+A');
      await p.keyboard.press('ControlOrMeta+C');
      await clickIn(p, w.x + 100, w.y + 60);
      await imeWhen(doc, (x) => x.focus === 'textarea', 'the textarea has the keyboard again');
      from = (await out(p, 'ti')).length;
      await p.keyboard.press('ControlOrMeta+V');
      await since(p, 'ti', from, /^key 47 0$/);
      for (let i = 0; i < 100 && (await p.evaluate(() => window.box.display.readClipboard())) !== 'pasted while composing'; i++) await p.waitForTimeout(30);
      assert.equal(await p.evaluate(() => window.box.display.readClipboard()), 'pasted while composing');
      assert.equal((await doc.evaluate(ime)).textarea.value, PAD);
    }
    // The client gone: its text input with it, the textarea too; the screen keeps the keyboard.
    await p.evaluate((id) => window.box.display.close(id), w.id);
    await until(p, 'ti', /^close$/);
    await imeWhen(doc, (x) => x.textarea === null && x.focus === 'screen', 'no textarea once the client is gone');
  };

  try {
    await step('on a page: no text input, no textarea; one, its textarea at the cursor takes the keyboard; preedit and text once, no Enter or key of a composition for the client, keys as keys; the textarea follows the cursor; paste as before; gone with the client', async () => {
      const p = await open();
      const doc = await start(p, null);
      await imeChecks(p, doc, true);
      await p.evaluate(() => window.box.shutdown());
    });

    if (browserName === 'webkit') skip('the pointer lock with an input method', "Playwright's WebKit on Linux has no window focus: its requestPointerLock() fails (WrongDocumentError)");
    else
      await step('the pointer lock with an input method: a click locks, the textarea keeps the keyboard, text still goes', async () => {
        const p = await open();
        const doc = await start(p, null);
        await python(p, 'lk', ['lk', 'org.example.lock', '200', '100', 'ff00ff', '--lock', '--text-input']);
        await until(p, 'lk', /^ti enter$/);
        await clickIn(p, 30, 20);
        await until(p, 'lk', /^locked$/);
        await imeWhen(doc, (x) => x.focus === 'textarea', 'the textarea has the keyboard under the lock');
        const from = (await out(p, 'lk')).length;
        await commitText(p, '锁');
        await since(p, 'lk', from, /^commit "锁"$/);
        await p.evaluate(() => window.box.shutdown());
      });

    if (browserName === 'firefox') skip('an input method in a frame', "Playwright's Firefox sends no input into a cross-origin iframe");
    else
      await step('in a frame on another origin: the textarea in the frame\'s screen, the keyboard, text, gone with the client', async () => {
        const p = await open();
        const doc = await start(p, { url: frameUrl });
        await imeChecks(p, doc, false);
        await p.evaluate(() => window.box.shutdown());
      });

    if (!have('sdl3-demo.wasm')) skip('sdl3-demo\'s text from an input method', 'demo/apps has no sdl3-demo.wasm');
    else
      await step('sdl3-demo (SDL3 enables text input): text an input method commits is its text', async () => {
        const p = await open();
        const doc = await start(p, null);
        await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['200', '150', '00ffff']));
        await until(p, 'sdl', /^presented 200 150$/);
        const w = await windowOf(p, 'sdl3-demo');
        await clickIn(p, w.x + 50, w.y + 50);
        // SDL enables its text input once its window has the keyboard: the textarea comes then.
        await imeWhen(doc, (x) => x.focus === 'textarea', "sdl3-demo's text input: the textarea has the keyboard");
        const from = (await out(p, 'sdl')).length;
        await commitText(p, '你好');
        await since(p, 'sdl', from, /^text 你好$/);
        await p.evaluate(() => window.box.shutdown());
      });

    // foot built with IME (its text-input-v3 interface is in it: apps-g10 on), on an image of the step's own with the
    // CJK font layer where the program package has it (mkrootfs names fonts-noto-sans-sc).
    const footIme = ['busybox.wasm', 'bash.wasm', 'foot-data.tar.gz'].every(have) && have('foot.wasm') && fs.readFileSync(path.join(apps, 'foot.wasm')).includes('zwp_text_input_manager_v3');
    const cjk = have('fonts-noto-sans-sc.tar.gz');
    if (!footIme) skip('foot with an input method', 'demo/apps has no foot.wasm built with IME (the program package apps-g10), or not its data, busybox and bash');
    else
      await step(`foot with an input method${cjk ? ' and the CJK font layer' : ''}: the textarea at its cursor; composing shows at the cursor; Chinese committed into bash${cjk ? ', drawn as characters' : ''}`, async () => {
        const { image, cleanup: cleanupImage } = await linkCachedImage(root, cjk ? 'foot-cjk' : 'foot', {
          appsDir: apps,
          programs: ['busybox', 'bash', 'foot', ...(cjk ? ['fonts-noto-sans-sc'] : [])],
        });
        try {
          const p = await open(image);
          const doc = await start(p, null, image);
          await p.evaluate(() => window.g.run('foot', '/usr/bin/foot', ['bash', '--norc', '--noprofile'], { HOME: '/root', PS1: '$ ' }));
          const w = await windowOf(p, 'foot');
          const cw = (w.width - 2 * FOOT_PAD) / 80;
          const ch = (w.height - 2 * FOOT_PAD) / 24;
          /** The cells of row `r` from column `c`, `n` of them, in the window's picture (RGB), and whether any is unlike foot's background. */
          const cells = (r, c, n) =>
            p.evaluate(
              async ([id, x0, y0, w, h]) => {
                const bitmap = await createImageBitmap(new Blob([await window.box.display.screenshot({ window: id })], { type: 'image/png' }));
                const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
                g.drawImage(bitmap, 0, 0);
                const px = Array.from(g.getImageData(x0, y0, w, h).data).filter((_, i) => i % 4 !== 3);
                return { px: px.join(','), ink: px.some((v) => Math.abs(v - 0x24) > 24) };
              },
              [w.id, FOOT_PAD + c * cw, FOOT_PAD + r * ch, n * cw, ch],
            );
          for (const end = performance.now() + 30000; !(await cells(0, 0, 2)).ink; await p.waitForTimeout(50)) if (performance.now() > end) assert.fail('no prompt');
          // In the grid, within the container (640 x 400; foot's window is 720 x 432).
          await clickIn(p, w.x + 300, w.y + 200);
          await imeWhen(doc, (x) => x.focus === 'textarea', 'foot has text input: the textarea has the keyboard');
          // Its cursor rectangle: the textarea at the cursor, after the prompt ("$ "), then a cell on for each character.
          const s = await imeWhen(doc, (x) => x.textarea && x.textarea.left - w.x === FOOT_PAD + 2 * cw, 'the textarea after the prompt');
          for (const ch of 'clear; echo ') {
            const [first, second] = keysFor(ch);
            await p.keyboard.press(first.key === 'ShiftLeft' ? `Shift+${second.key}` : first.key);
          }
          const moved = await imeWhen(doc, (x) => x.textarea && x.textarea.left - w.x === FOOT_PAD + 14 * cw, 'the textarea 12 cells on');
          console.log(`  foot's cursor rectangle: the textarea at ${s.textarea.left - w.x}, ${s.textarea.top - w.y} (${s.textarea.height} high), then ${moved.textarea.left - w.x} after 12 characters; inputmode ${s.textarea.inputMode}`);
          // Composing: drawn at the cursor (row 0, after "$ clear; echo ": column 14).
          const before = await cells(0, 14, 4);
          if (cdp) {
            const c = await cdp(p);
            await c.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
            await c.detach();
          } else await doc.evaluate(synth, [['start'], ['update', 'zhong', 5, 5]]);
          let during = before;
          for (let i = 0; i < 100 && during.px === before.px; i++) {
            await p.waitForTimeout(30);
            during = await cells(0, 14, 4);
          }
          assert.notEqual(during.px, before.px, 'the preedit drawn at the cursor');
          if (cdp) {
            const c = await cdp(p);
            await c.send('Input.insertText', { text: '中文' });
            await c.detach();
          } else await doc.evaluate(synth, [['update', '中文', 2, 2], ['end', '中文']]);
          // A composition whose last update and end come in one task (as a commit does in Chromium), made in the page in
          // every browser: the update moves foot's cursor (it commits a cursor rectangle meanwhile), and the text still
          // reaches bash (tools/toolchain/patches/foot-ime-done-serial.patch).
          await doc.evaluate(synth, [['start'], ['update', 'pin', 3, 3]]);
          await p.waitForTimeout(300);
          await doc.evaluate(synth, [['update', '拼音', 2, 2], ['end', '拼音']]);
          await p.waitForTimeout(300);
          for (const ch of ' > /tmp/ime; cat /tmp/ime\n') {
            const [first, second] = keysFor(ch);
            await p.keyboard.press(first.key === 'ShiftLeft' ? `Shift+${second.key}` : first.key);
          }
          let text = null;
          for (const end = performance.now() + 30000; text !== '中文拼音\n' && performance.now() < end; await p.waitForTimeout(50)) {
            text = await p.evaluate(async () => ((await window.box.exists('/tmp/ime')) ? window.box.readFile('/tmp/ime', 'utf-8') : null));
          }
          assert.equal(text, '中文拼音\n');
          // Once the next prompt is drawn (row 1; clear ran first), cat's line is row 0: 中 in columns 0-1, 文 in 2-3, 拼音 after.
          // Without the layer no glyph is drawn for either (the same cells).
          for (const end = performance.now() + 10000; !(await cells(1, 0, 2)).ink && performance.now() < end; ) await p.waitForTimeout(30);
          await p.waitForTimeout(200);
          const [left, right] = [await cells(0, 0, 2), await cells(0, 2, 2)];
          if (cjk) assert.deepEqual([left.ink, right.ink, left.px !== right.px], [true, true, true], 'two different characters drawn');
          else assert.equal(left.px, right.px, 'no glyph for either without the layer');
          await p.evaluate((id) => window.box.display.close(id), w.id);
          await p.evaluate(() => window.box.shutdown());
        } finally {
          cleanupImage();
        }
      });
  } finally {
    for (const c of opened.splice(0)) await c.close();
    await pages.close();
  }
}
