// Soft keyboards (docs/display.md 输入法, 手机的软键盘): what a phone's input method sends for Enter, the arrows and
// Backspace, on a page emulating a phone (Playwright's Pixel 7: touch, a phone's user agent). Its keys have no physical
// key (KeyboardEvent.code ''); Gboard and the like send Enter and Backspace as keyCode 229 too, the text's change then
// being the textarea's (beforeinput insertText "\n" or deleteContentBackward, input insertLineBreak); an input method
// may put a line break in with no key at all. Each is made with CDP (Input.dispatchKeyEvent, Input.insertText,
// Input.imeSetComposition: the browser's own events, trusted), so Chromium only. No phone is in the loop: these are the
// sequences that phones are reported to send, not a phone's.
//
// What an input method deletes before the caret is the browser's own deletion in the textarea (Android's Chromium:
// deleteSurroundingText between a keyCode 229 down and up; with nothing before the caret it deletes nothing and fires
// nothing, its InputMethodController::DeleteSurroundingText): here a keyCode 229 key whose default is the editing
// command DeleteBackward, on what the caller selected. The textarea keeps pads before its caret for it (PAD).
//
// The desktop page (demo/index.html): a Wayland client with text input (the Python client of display-cases.ts, its
// keys printed as evdev codes) gets each as a key pressed and released, and nothing in the textarea stays; text and a
// composition as before; the notepad's text (the shell's own textarea) takes them as the browser does. The developer
// view (dev.html, xterm.js): the same sequences reach bash.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';

const ENTER = 28;
const BACKSPACE = 14;
/** What the screen's textarea holds while nothing is composed (src/display/page.ts). */
const PAD = ' '.repeat(16);
const ARROWS = { ArrowUp: [38, 103], ArrowLeft: [37, 105], ArrowRight: [39, 106], ArrowDown: [40, 108] };

/** In the desktop page: the screen's input method textarea (null: none) and whether it has the keyboard. */
function imeState() {
  const shadow = document.querySelector('#screen > div')?.shadowRoot;
  const ta = shadow?.querySelector('.ime');
  if (!ta) return null;
  const r = ta.getBoundingClientRect();
  return { x: r.left, y: r.top, value: ta.value, focused: shadow.activeElement === ta, caret: [ta.selectionStart, ta.selectionEnd], scrollLeft: ta.scrollLeft, room: ta.scrollWidth - ta.clientWidth };
}

/**
 * In the desktop page: a composition over the `n` characters before the textarea's caret with the selection where it was,
 * as Android's Chromium makes of setComposingRegion (compositionstart with no data, compositionupdate with what is
 * there, nothing of the text changed), then its text set to `text` and committed (null: let go as it is). Events made
 * in the page: nothing here drives a real setComposingRegion.
 */
function recompose([text, n]) {
  const ta = document.querySelector('#screen > div').shadowRoot.querySelector('.ime');
  const v = ta.value;
  const marked = v.slice(v.length - n);
  ta.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
  ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: marked, bubbles: true }));
  if (text !== null) {
    ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: text, bubbles: true }));
    ta.value = v.slice(0, v.length - n) + text;
    ta.dispatchEvent(new InputEvent('input', { data: text, inputType: 'insertCompositionText', isComposing: true, bubbles: true }));
  }
  ta.dispatchEvent(new CompositionEvent('compositionend', { data: text ?? marked, bubbles: true }));
}

/** In a page: a beforeinput and then an input of `inputType` at the focused element (`shadow`: in the screen's shadow root), its value changed by `change` between them as the browser would. */
function inputEvents([inputType, data, shadow]) {
  const el = shadow ? document.querySelector('#screen > div').shadowRoot.activeElement : document.activeElement;
  if (el.dispatchEvent(new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true, composed: true }))) {
    if (inputType === 'deleteContentBackward') el.value = el.value.slice(0, -1);
    else el.value += data ?? '\n';
    el.dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true, composed: true }));
  }
}

export default async function ({ page, step, skip, assert, has, url, root, requested, browserName }) {
  if (browserName !== 'chromium') return skip('soft keyboards', 'CDP makes the events (Chromium) and only Chromium emulates a phone');
  // The client that prints its keys is Python's; the shell with a line editor and arithmetic, BusyBox's.
  if (!(await has('/usr/bin/python3')) || !(await has('/bin/busybox'))) return skip('soft keyboards', 'the demo image has no python3 or BusyBox (demo/apps)');
  const { devices } = createRequire(import.meta.url)('playwright');
  const browser = page.context().browser();
  const contexts = [];
  const seen = requested.length;
  const open = async () => {
    const c = await browser.newContext({ ...devices['Pixel 7'] });
    contexts.push(c);
    const p = await c.newPage();
    p.on('pageerror', (e) => console.log(`  page error: ${e}`));
    return { p, cdp: await c.newCDPSession(p) };
  };
  /** A key of a soft keyboard (no code): down and up; `vk` its keyCode, `text` what its keyDown types. */
  const softKey = async (cdp, key, vk, text) => {
    await cdp.send('Input.dispatchKeyEvent', text ? { type: 'keyDown', key, code: '', windowsVirtualKeyCode: vk, text, unmodifiedText: text } : { type: 'rawKeyDown', key, code: '', windowsVirtualKeyCode: vk });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: '', windowsVirtualKeyCode: vk });
  };
  /** Gboard's Enter: keyCode 229, the line break the input method's (beforeinput insertText "\n", input insertLineBreak). */
  const imeEnter = async (cdp) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.insertText', { text: '\n' });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 });
  };
  /** A key of the input method's (keyCode 229) whose default is the browser's editing command: its edit of the textarea, trusted. */
  const imeEdit = async (cdp, command) => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229, commands: [command] });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 });
  };
  /** The `n` characters before the screen's textarea's caret selected, as the browser does for what an input method deletes or composes over. */
  const selectBefore = (p, n) =>
    p.evaluate((n) => {
      const ta = document.querySelector('#screen > div').shadowRoot.querySelector('.ime');
      ta.setSelectionRange(ta.value.length - n, ta.value.length);
    }, n);
  /** Text an input method commits letter by letter, composing nothing: each a keyCode 229 down, the letter put in, up. */
  const letters = async (cdp, text) => {
    for (const ch of text) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 });
      await cdp.send('Input.insertText', { text: ch });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 });
    }
  };

  try {
    await step('soft keyboard, desktop page: Enter, the arrows and Backspace as a phone sends them are keys of the program', async () => {
      const { p, cdp } = await open();
      await p.goto(new URL('/?lang=en', url).href);
      await p.waitForFunction(() => document.documentElement.dataset.state === 'ready' && !document.getElementById('splash'), null, { timeout: 120_000 });
      await p.evaluate(async (client) => {
        await window.h5box.writeFile('/tmp/wl.py', client);
        window.out = '';
        const dec = new TextDecoder();
        void window.h5box.run('/usr/bin/python3', ['/tmp/wl.py', 'ti', 'org.example.ti', '300', '160', 'ffff00', '--text-input'], { onStdout: (d) => (window.out += dec.decode(d)), onStderr: (d) => (window.out += dec.decode(d)) });
      }, WAYLAND_CLIENT_PY);
      const out = () => p.evaluate(() => window.out);
      const since = async (from, pattern, what) => {
        try {
          await p.waitForFunction(([f, s]) => new RegExp(s, 'm').test(window.out.slice(f)), [from, pattern.source], { timeout: 15_000 });
        } catch {
          assert.fail(`${what}: ${pattern}; the client printed:\n${(await out()).slice(from)}`);
        }
      };
      await since(0, /^ti enter$/, 'the client has the keyboard');
      await p.waitForFunction(imeState, null, { timeout: 15_000 });
      const at = await p.evaluate(imeState);
      // A tap on the window, at the textarea (it takes no pointer): the textarea has the keyboard (a phone's keyboard comes up there).
      await p.touchscreen.tap(at.x + 4, at.y + 4);
      await p.waitForFunction(() => {
        const s = document.querySelector('#screen > div').shadowRoot;
        return s.activeElement === s.querySelector('.ime');
      });
      // The pads, the caret after them and in sight (the candidate window is where the caret is).
      const idle = await p.evaluate(imeState);
      assert.deepEqual([idle.value, idle.caret], [PAD, [PAD.length, PAD.length]]);
      assert.ok(idle.room > 0 && idle.scrollLeft >= idle.room - 1, `the caret after the pads is in sight: ${JSON.stringify(idle)}`);
      /**
       * `run`, then the client printed `codes` (evdev codes) pressed and released, in order, then `rest` (its lines of
       * text), and nothing else of keys or text; the textarea with its pads alone.
       */
      // Each sequence is checked and the textarea set right, whatever the one before did: every miss is said at the end.
      const missed = [];
      const keys = async (what, run, codes, rest = []) => {
        const from = (await out()).length;
        await run();
        const want = [...codes.map((c) => `key ${c} 1\nkey ${c} 0`), ...rest].join('\n');
        await p.waitForFunction(([f, s]) => window.out.slice(f).split('\n').filter((l) => /^(key|commit|preedit) /.test(l)).join('\n') === s, [from, want], { timeout: 3000 }).catch(() => {});
        await p.waitForTimeout(200);
        const got = (await out()).slice(from);
        const value = (await p.evaluate(imeState)).value;
        if ((got.match(/^(key|commit|preedit) .*$/gm) ?? []).join('\n') !== want || value !== PAD) missed.push(`${what}: the client printed ${JSON.stringify(got)}, the textarea holds ${JSON.stringify(value)}`);
        await p.evaluate((pad) => (document.querySelector('#screen > div').shadowRoot.querySelector('.ime').value = pad), PAD);
      };
      await keys('Enter of a soft keyboard (keyCode 13, no code)', () => softKey(cdp, 'Enter', 13, '\r'), [ENTER]);
      for (const [key, [vk, code]] of Object.entries(ARROWS)) await keys(`${key} of a soft keyboard (no code)`, () => softKey(cdp, key, vk), [code]);
      await keys('Backspace of a soft keyboard (keyCode 8, no code)', () => softKey(cdp, 'Backspace', 8), [BACKSPACE]);
      await keys("Gboard's Enter (keyCode 229, the line break the input method's)", () => imeEnter(cdp), [ENTER]);
      await keys('a line break put in with no key (insertText "\\n")', () => cdp.send('Input.insertText', { text: '\n' }), [ENTER]);
      await keys('Backspace as the input method deletes (keyCode 229, deleteContentBackward)', async () => {
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 });
        await p.evaluate(inputEvents, ['deleteContentBackward', null, true]);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Unidentified', code: '', windowsVirtualKeyCode: 229 });
      }, [BACKSPACE]);
      await keys('an Enter that inserts a paragraph (beforeinput insertParagraph)', () => p.evaluate(inputEvents, ['insertParagraph', null, true]), [ENTER]);
      // The input method's own deletions, the browser's (trusted): each character it deletes before the caret a Backspace.
      await keys("Backspace as the browser makes it of an input method's deletion (keyCode 229, its own deleteContentBackward)", () => imeEdit(cdp, 'DeleteBackward'), [BACKSPACE]);
      await keys('again, at once: the pads are back', async () => {
        await imeEdit(cdp, 'DeleteBackward');
        await imeEdit(cdp, 'DeleteBackward');
      }, [BACKSPACE, BACKSPACE]);
      await keys('a candidate that replaces three letters typed: three before the caret deleted, then the word put in', async () => {
        await selectBefore(p, 3);
        await imeEdit(cdp, 'DeleteBackward');
        await cdp.send('Input.insertText', { text: 'Python ' });
      }, [BACKSPACE, BACKSPACE, BACKSPACE], ['commit "Python "']);
      await keys('the same as one edit: the word put in over the three selected', async () => {
        await selectBefore(p, 3);
        await cdp.send('Input.insertText', { text: 'Python' });
      }, [BACKSPACE, BACKSPACE, BACKSPACE], ['commit "Python"']);
      await keys('a composition over three before the caret (selected for it: CDP), committed', async () => {
        await cdp.send('Input.imeSetComposition', { text: 'Python', selectionStart: 6, selectionEnd: 6, replacementStart: PAD.length - 3, replacementEnd: PAD.length });
        await cdp.send('Input.insertText', { text: 'Python' });
      }, [BACKSPACE, BACKSPACE, BACKSPACE], ['preedit "Python" 6 6', 'preedit "Python" 6 6', 'commit "Python"']);
      await keys("a composition over three before the caret, the selection not moved (Android's setComposingRegion), its text set and committed", () => p.evaluate(recompose, ['Python', 3]), [BACKSPACE, BACKSPACE, BACKSPACE], ['preedit "Python" 6 6', 'commit "Python"']);
      await keys('such a composition let go as it is: nothing', () => p.evaluate(recompose, [null, 3]), []);
      await keys('more deleted than there are pads: as many Backspaces as pads', async () => {
        await p.evaluate(() => document.querySelector('#screen > div').shadowRoot.querySelector('.ime').select());
        await imeEdit(cdp, 'DeleteBackward');
      }, Array(PAD.length).fill(BACKSPACE));
      assert.deepEqual(missed, [], missed.join('\n'));
      // Text as before: put in, and composed, each a commit; a word and its line break, the text then the key.
      let from = (await out()).length;
      await cdp.send('Input.insertText', { text: 'ab' });
      await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
      await cdp.send('Input.insertText', { text: '你' });
      await since(from, /^commit "ab"\ndone \d+\n(.*\n)*commit "你"\ndone \d+$/, 'text and a composition, committed');
      from = (await out()).length;
      await cdp.send('Input.insertText', { text: 'ok\n' });
      await since(from, /^commit "ok"\ndone \d+\nkey 28 1\nkey 28 0$/, 'a word with its line break');
      assert.doesNotMatch((await out()).slice(from), /^key 28 .*\n(.*\n)*key 28 1/m, 'one Enter');
      // A physical keyboard's Enter (its code) as before: pressed at keydown, released at keyup.
      from = (await out()).length;
      await p.keyboard.press('Enter');
      await since(from, /^key 28 1\nkey 28 0$/, 'a physical Enter');

      // The notepad, the shell's own textarea: the browser's; nothing of the screen's takes the keys.
      // Close the finished Wayland client window first so it cannot occlude the n.txt desktop icon on the narrow phone viewport.
      await p.evaluate(async () => {
        for (const w of await window.h5box.display.windows()) await window.h5box.display.close(w.id);
      });
      await p.waitForFunction(() => document.querySelector('#screen > div').shadowRoot.querySelectorAll('.frame').length === 0, null, { timeout: 15_000 });
      await p.evaluate(() => window.h5box.writeFile('/root/Desktop/n.txt', 'ab\n'));
      const iconAt = () => {
        const b = [...document.querySelector('#screen > div').shadowRoot.querySelectorAll('.desk .icon')].find((x) => x.textContent.includes('n.txt'));
        const r = b?.getBoundingClientRect();
        return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      };
      const ic = await (await p.waitForFunction(iconAt, null, { timeout: 15_000 })).jsonValue();
      await p.mouse.dblclick(ic.x, ic.y);
      const np = () => p.evaluate(() => {
        const s = document.querySelector('#screen > div').shadowRoot;
        const t = s.querySelector('textarea.np-text');
        return t && { value: t.value, focused: s.activeElement === t, at: t.selectionStart };
      });
      await p.waitForFunction(() => document.querySelector('#screen > div').shadowRoot.querySelector('textarea.np-text')?.value === 'ab\n', null, { timeout: 15_000 });
      await p.evaluate(() => {
        const t = document.querySelector('#screen > div').shadowRoot.querySelector('textarea.np-text');
        t.focus();
        t.setSelectionRange(1, 1);
      });
      await softKey(cdp, 'ArrowRight', 39);
      await softKey(cdp, 'Enter', 13, '\r');
      await imeEnter(cdp);
      await softKey(cdp, 'Backspace', 8);
      await softKey(cdp, 'ArrowLeft', 37);
      await cdp.send('Input.insertText', { text: 'x' });
      assert.deepEqual(await np(), { value: 'abx\n\n', focused: true, at: 3 }, 'the notepad takes a soft keyboard\'s keys as the browser does');
    });

    // The terminal of the desktop itself (foot, the shell in it): what the shell gets is what the input method meant.
    if (fs.existsSync(path.join(root, 'demo/apps/foot.wasm')))
      await step("soft keyboard, the desktop's terminal: letters typed, three of them replaced by a candidate, a deletion of the input method's and its Enter make the shell's command", async () => {
        const { p, cdp } = await open();
        await p.goto(new URL('/?lang=en', url).href);
        await p.waitForFunction(() => document.documentElement.dataset.state === 'ready' && !document.getElementById('splash'), null, { timeout: 120_000 });
        await p.evaluate(() => window.h5box.display.launch('foot.desktop'));
        // foot has the keyboard and text input enabled: the textarea at its cursor; a tap there gives it the keyboard.
        await p.waitForFunction(imeState, null, { timeout: 30_000 });
        const at = await p.evaluate(imeState);
        await p.touchscreen.tap(at.x + 4, at.y + 4);
        await p.waitForFunction(() => {
          const s = document.querySelector('#screen > div').shadowRoot;
          return s.activeElement === s.querySelector('.ime');
        });
        await letters(cdp, 'echo pyt');
        // The candidate "Python" for "pyt": the three letters deleted, the word and its space put in.
        await selectBefore(p, 3);
        await imeEdit(cdp, 'DeleteBackward');
        await cdp.send('Input.insertText', { text: 'Python ' });
        await letters(cdp, '> /tmp/ime-phone.txtx');
        await imeEdit(cdp, 'DeleteBackward');
        await imeEnter(cdp);
        const wrote = () => p.evaluate(() => window.h5box.readFile('/tmp/ime-phone.txt', 'utf-8').catch(() => null));
        for (let i = 0; i < 100 && (await wrote()) === null; i++) await p.waitForTimeout(100);
        assert.equal(await wrote(), 'Python\n', `the shell's command; /tmp has: ${JSON.stringify(await p.evaluate(async () => (await window.h5box.exec('ls /tmp')).stdout))}`);
      });
    else skip("soft keyboard, the desktop's terminal", 'the desktop has no terminal (demo/apps has no foot.wasm)');

    await step('soft keyboard, developer view: Enter, the arrows and Backspace as a phone sends them reach the shell', async () => {
      const { p, cdp } = await open();
      await p.goto(url);
      await p.waitForSelector('#status[data-state="ready"]', { timeout: 60_000 });
      const text = () => p.evaluate(() => {
        const b = window.xterm.buffer.active;
        const lines = [];
        for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
        return lines.join('\n');
      });
      const shows = async (pattern, what, ms = 20_000) => {
        try {
          await p.waitForFunction((s) => {
            const b = window.xterm.buffer.active;
            const lines = [];
            for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
            return new RegExp(s, 'm').test(lines.join('\n'));
          }, pattern.source, { timeout: ms });
        } catch {
          assert.fail(`${what}: ${pattern}; the terminal shows:\n${await text()}`);
        }
      };
      await shows(/root@h5box.*# $/, 'the prompt');
      await p.tap('#terminal');
      await p.waitForFunction(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
      // Each line is checked, and what is left of it cleared (Ctrl+U), whatever the one before did: every miss is said at the end.
      const missed = [];
      const line = async (what, typed, enter, out) => {
        await cdp.send('Input.insertText', { text: typed });
        await enter();
        try {
          await shows(new RegExp(`^${out}$`), what, 8000);
        } catch (err) {
          missed.push(err.message.split('\n')[0]);
          await p.keyboard.press('Control+U');
        }
      };
      await line('Enter of a soft keyboard (keyCode 13, no code)', 'echo m1-$((40+2))', () => softKey(cdp, 'Enter', 13, '\r'), 'm1-42');
      await line("Gboard's Enter (keyCode 229)", 'echo m2-$((40+2))', () => imeEnter(cdp), 'm2-42');
      await line('a line break put in with no key', 'echo m3-$((40+2))', () => cdp.send('Input.insertText', { text: '\n' }), 'm3-42');
      await line('an Enter that inserts a paragraph (beforeinput insertParagraph)', 'echo m4-$((40+2))', () => p.evaluate(inputEvents, ['insertParagraph', null, false]), 'm4-42');
      await line('Backspace as the input method deletes, with no key', 'echo m5-$((40+2))x', async () => {
        await p.evaluate(inputEvents, ['deleteContentBackward', null, false]);
        await softKey(cdp, 'Enter', 13, '\r');
      }, 'm5-42');
      await line('the arrows and Backspace of a soft keyboard (no code)', 'echo m6-4x2', async () => {
        await softKey(cdp, 'ArrowLeft', 37);
        await softKey(cdp, 'Backspace', 8);
        await cdp.send('Input.insertText', { text: '+' });
        await softKey(cdp, 'ArrowRight', 39);
        await softKey(cdp, 'ArrowUp', 38);
        await softKey(cdp, 'ArrowDown', 40);
        await softKey(cdp, 'Enter', 13, '\r');
      }, 'm6-4\\+2');
      assert.deepEqual(missed, [], `${missed.join('\n')}\nthe terminal shows:\n${await text()}`);
    });
  } finally {
    for (const c of contexts) await c.close();
    // Boxes of pages of its own: the run counts worker-script downloads for its page's.
    for (let i = requested.length - 1; i >= seen; i--) if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
  }
}
