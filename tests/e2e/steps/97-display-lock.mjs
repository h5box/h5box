// Pointer lock, fullscreen and the keyboard lock (docs/display.md, 指针锁、全屏与键盘锁) and box.persistStorage(), in
// empty embedding pages (../embedders.mjs). The Python client of display-cases.ts asks for a persistent pointer lock
// (--lock) and for fullscreen at F (--fullscreen). On a page: the lock waits for a click, which locks the browser's
// pointer to the screen (unadjusted movement first), then the client hears relative motion alone; the browser letting
// go unlocks it, the next click locks again. F makes the client fullscreen and, in that key's gesture, the page:
// the browser's fullscreen with the keyboard lock (Chromium's keyboard.lock(), the others' keyboardLock option);
// leaving it in the browser takes the client out. persistStorage() answers as navigator.storage there does. In a frame
// on another origin without FrameOptions.allow: no lock, no browser fullscreen, the display's log says how to have
// them; with allow: as on a page, but Chromium locks no keyboard in a frame. Then a real program: raylib-demo's
// DisableCursor() (GLFW: the same two protocols) and ToggleFullscreen(), on an image of the step's own.
//
// What headless browsers cannot show (docs/display.md): Escape does not leave a lock or fullscreen there (the steps
// call exitPointerLock() and exitFullscreen() in the screen's document instead, as the browser does); the movement
// a real mouse reports under a lock is not the mouse's (Chromium sends each move and its way back), so relative motion
// is checked with pointermove events made in the page (the page's handling of movementX/Y). Playwright's WebKit on
// Linux has no window focus: its pointer lock fails (WrongDocumentError) and those steps are skipped there; its
// Firefox sends no input into a cross-origin iframe: the frame's input is not tried there. Chromium answers
// persist() false (headless), Firefox asks the user (no answer comes): a pending answer is allowed there alone.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** In the page: boot() (`image` the root filesystem), a fixed container, programs whose output is kept. */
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
    /** A container in an open shadow root of the page's (an embedder's widget that keeps to its own root). */
    shadowContainer(w, h) {
      const outer = document.createElement('div');
      outer.id = 'widget';
      document.body.append(outer);
      const d = document.createElement('div');
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      outer.attachShadow({ mode: 'open' }).append(d);
      return d;
    },
    run(name, path, args) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(path, args, { onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
    code: (p) => p.then(() => 'ok', (e) => `${e.code}: ${e.message}`),
  };
}

/**
 * In the document the screen is in (the page, or the frame's): records what the screen asks of the browser
 * (window.h5calls: requestPointerLock and requestFullscreen with their options, keyboard.lock and unlock), and
 * window.h5screen(): the screen's element and its shadow root's, and the lock and fullscreen as the browser has them.
 */
function spy() {
  const calls = (window.h5calls = []);
  const wrap = (obj, name, label) => {
    const f = obj?.[name];
    if (typeof f !== 'function') return;
    obj[name] = function (...args) {
      calls.push(`${label} ${JSON.stringify(args[0] ?? null)}`);
      return f.apply(this, args);
    };
  };
  wrap(Element.prototype, 'requestPointerLock', 'requestPointerLock');
  wrap(Element.prototype, 'requestFullscreen', 'requestFullscreen');
  wrap(navigator.keyboard, 'lock', 'keyboard.lock');
  wrap(navigator.keyboard, 'unlock', 'keyboard.unlock');
  // The screen's element, in the document or in an open shadow root of one of its elements; fullscreen as its own root
  // (document, or that shadow root) has it: document.fullscreenElement is the outer host there.
  window.h5screen = () => {
    const roots = [document, ...[...document.querySelectorAll('*')].map((e) => e.shadowRoot).filter(Boolean)];
    const host = roots.flatMap((r) => [...r.querySelectorAll('div')]).find((d) => d.shadowRoot?.querySelector('.screen'));
    const root = host?.shadowRoot.querySelector('.screen');
    return { host, root, locked: !!root && host.shadowRoot.pointerLockElement === root, fullscreen: !!host && host.getRootNode().fullscreenElement === host };
  };
}

/**
 * In the screen's document: Element.prototype[name] carried out `ms` later than called (still within the user's
 * activation), so that what the screen does meanwhile happens while the browser's request is under way.
 */
function late([name, ms]) {
  const f = Element.prototype[name];
  Element.prototype[name] = function (...args) {
    return new Promise((r) => setTimeout(r, ms)).then(() => f.apply(this, args));
  };
}

/** In the screen's document: pointermove events with this movement, as the browser sends them under a lock. */
function nudge(moves) {
  const { root } = window.h5screen();
  for (const [dx, dy] of moves) root.dispatchEvent(new PointerEvent('pointermove', { movementX: dx, movementY: dy, isPrimary: true, pointerType: 'mouse', bubbles: true, composed: true }));
}

/**
 * raylib reads the keys' state once a frame: a press must last one (96-display-gl-apps.mjs holds 60 ms), and so must
 * the gap before the next press of the same key. A second F right after the first one's release came in the same
 * frame as that release and was never "pressed" for raylib (its Wayland traffic: release and press 1 ms apart).
 */
const HOLD = 300;

export default async function ({ page, step, skip, assert, has, root, browserName }) {
  if (!(await has('/usr/bin/python3'))) return skip('pointer lock, fullscreen, persistStorage()', 'the demo image has no python3 (demo/apps)');
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const apps = path.join(root, 'demo/apps');
  const have = (f) => fs.existsSync(path.join(apps, f));
  // apps-g9's raylib-demo has --lock (its usage line is in the program).
  const raylib = have('busybox.wasm') && have('raylib-demo.wasm') && fs.readFileSync(path.join(apps, 'raylib-demo.wasm')).includes('[--lock]');
  const IMAGE = `demo/e2e-lock-${randomBytes(4).toString('hex')}.h5img`;
  const opened = [];
  const open = async (image = 'demo/rootfs.h5img') => {
    for (const c of opened.splice(0)) await c.close();
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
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
  /** The screen's document: the page's, or the frame's (none in Playwright's Firefox, which cannot reach a cross-origin frame). */
  const screenDoc = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) ?? null : p);
  const state = (doc) => doc.evaluate(() => {
    const { locked, fullscreen } = window.h5screen();
    return { locked, fullscreen, calls: window.h5calls.splice(0) };
  });
  const waitState = async (doc, key, want, what) => {
    for (const end = performance.now() + 10000; performance.now() < end; await new Promise((r) => setTimeout(r, 30))) {
      if ((await doc.evaluate(() => window.h5screen()))[key] === want) return;
    }
    assert.fail(`${what}: the browser's ${key} is not ${want} after 10 s`);
  };
  /** The kernel's log (the display writes there what the browser refused). */
  const dmesg = (p) => p.evaluate(async () => {
    let text = '';
    await window.box.run('/bin/busybox', ['dmesg'], { onStdout: (d) => (text += new TextDecoder().decode(d)) });
    return text;
  });
  const windowOf = async (p, title) => {
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === title);
      if (w) return w;
    }
    throw new Error(`no window ${title}`);
  };
  const stateOf = async (p, id, want) => {
    let s;
    for (const end = performance.now() + 10000; performance.now() < end; await p.waitForTimeout(30)) if ((s = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === id)?.state) === want) return;
    assert.fail(`window ${id} is ${s}, not ${want}`);
  };
  /** Boots a box (in a frame with `allow`, or none: on the page), its display on a 640 x 400 container, the spy where the screen is. */
  const start = async (p, frame, image = 'demo/rootfs.h5img', inShadow = false) => {
    await p.evaluate(
      async ([url, allow, image, client, inShadow]) => {
        const frame = url && { url, parent: window.g.container(640, 400), ...(allow ? { allow } : {}) };
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.writeFile('/tmp/wl.py', client);
        await window.box.display.enable();
        await window.box.display.attach(inShadow ? window.g.shadowContainer(640, 400) : window.g.container(640, 400), { shell: false });
      },
      [frame ? frameUrl : null, frame?.allow ?? null, image, WAYLAND_CLIENT_PY, inShadow],
    );
    const doc = screenDoc(p, frame);
    await doc?.evaluate(spy);
    return doc;
  };
  /**
   * The client's configure once the browser has the screen fullscreen: the size of the screen's element then (the
   * viewport in Chromium, the screen in Firefox: 1366 x 768 headless), with the state.
   */
  const fullConfigure = async (doc) => {
    await waitState(doc, 'fullscreen', true, 'fullscreen');
    const [w, h] = await doc.evaluate(() => [window.h5screen().root.clientWidth, window.h5screen().root.clientHeight]);
    return new RegExp(`^configure ${w} ${h} fullscreen,activated$`);
  };
  /** The browser lets the pointer or fullscreen go in the screen's document, as on Escape. */
  const letGo = (doc, what) => doc.evaluate((what) => (what === 'lock' ? document.exitPointerLock() : document.exitFullscreen()), what);
  /**
   * Fullscreen asked for and withdrawn while the browser's request is under way (requestFullscreen carried out 800 ms
   * late): F, the client fullscreen in the container, F again before the browser's answer. Then the screen is not left
   * fullscreen, the client's last configure is without it, the keyboard is let go (Chromium); F, F work as before.
   */
  const withdrawnFullscreen = async (p, doc, name) => {
    /** Waits for the client's output since now to match. */
    const since = async () => {
      const from = (await out(p, name)).length;
      return (re) => p.waitForFunction(([n, f, s]) => new RegExp(s, 'm').test(window.g.outs[n].text.slice(f)), [name, from, re.source], { timeout: 10000 }).catch(async (err) => {
        throw new Error(`${err.message}: ${re}\n${name} printed since:\n${(await out(p, name)).slice(from)}`);
      });
    };
    await doc.evaluate(late, ['requestFullscreen', 800]);
    await doc.evaluate(() => window.h5calls.splice(0));
    let next = await since();
    await p.keyboard.press('KeyF');
    await next(/^ask fullscreen\n(.*\n)*configure 640 400 fullscreen,activated$/);
    next = await since();
    await p.keyboard.press('KeyF');
    await next(/^ask normal$/);
    await p.waitForTimeout(2000);
    const { fullscreen, calls } = await state(doc);
    const configures = (await out(p, name)).match(/^configure .*$/gm);
    assert.equal(fullscreen, false, `the browser's fullscreen after the program left it (${calls.join(', ')})`);
    assert.doesNotMatch(configures.at(-1), /fullscreen/);
    if (browserName === 'chromium') assert.ok(calls.lastIndexOf('keyboard.unlock null') > calls.lastIndexOf('keyboard.lock null'), `the keyboard let go: ${calls.join(', ')}`);
    next = await since();
    await p.keyboard.press('KeyF');
    await next(await fullConfigure(doc));
    await p.keyboard.press('KeyF');
    await waitState(doc, 'fullscreen', false, 'F out, after the race');
  };
  const python = (p, name, args) => p.evaluate(([n, a]) => window.g.run(n, '/usr/bin/python3', ['/tmp/wl.py', ...a]), [name, args]);
  /** persistStorage() as the screen's document answers persisted() after it; 'pending' after 3 s (a question to the user). */
  const persist = async (p, doc) => {
    const got = await p.evaluate(() => Promise.race([window.box.persistStorage().then((v) => v, (e) => `${e.code}: ${e.message}`), new Promise((r) => setTimeout(() => r('pending'), 3000))]));
    const persisted = doc ? await doc.evaluate(() => navigator.storage.persisted()) : 'not reached';
    return { got, persisted };
  };
  const checkPersist = async (p, doc, where) => {
    const { got, persisted } = await persist(p, doc);
    console.log(`  persistStorage() ${where}: ${got} (navigator.storage.persisted() there: ${persisted})`);
    if (got === 'pending') assert.equal(browserName, 'firefox', `persistStorage() ${where} gave no answer in 3 s`);
    else if (!doc) assert.equal(typeof got, 'boolean', `persistStorage() ${where}`);
    else assert.equal(got, persisted, `persistStorage() ${where} is the browser's answer`);
  };
  const lockWorks = browserName !== 'webkit';

  try {
    if (!lockWorks) skip('pointer lock on a page and in a frame with allow', "Playwright's WebKit on Linux has no window focus: its requestPointerLock() fails (WrongDocumentError)");
    else
      await step('pointer lock on a page: a click locks the browser\'s pointer (unadjusted movement tried first), relative motion alone, the browser letting go unlocks, a click locks again', async () => {
        const p = await open();
        const doc = await start(p, null);
        await python(p, 'lk', ['lk', 'org.example.lock', '200', '100', 'ff00ff', '--lock']);
        await until(p, 'lk', /^mapped$/);
        // On the window, before a click: wanted, not locked (the browser's lock needs the user's gesture).
        await p.mouse.move(30, 20);
        await until(p, 'lk', /^pointer (enter|motion) 30\.0 20\.0$/);
        await p.waitForTimeout(200);
        assert.doesNotMatch(await out(p, 'lk'), /^locked$/m);
        await clickIn(p, 30, 20);
        await until(p, 'lk', /^locked$/);
        await waitState(doc, 'locked', true, 'after the click');
        const { calls } = await state(doc);
        assert.deepEqual(calls.slice(0, 1), ['requestPointerLock {"unadjustedMovement":true}']);
        console.log(`  requestPointerLock calls: ${calls.join(', ')}`);
        // Locked: movement is relative motion alone.
        let from = (await out(p, 'lk')).length;
        await doc.evaluate(nudge, [[7, -3], [-2, 5]]);
        await until(p, 'lk', /^relative 7\.0 -3\.0\nrelative -2\.0 5\.0$/);
        await p.mouse.move(60, 50);
        await p.waitForTimeout(200);
        const got = (await out(p, 'lk')).slice(from);
        assert.doesNotMatch(got, /^pointer (motion|leave)/m);
        console.log(`  a real mouse move under the lock (headless, not the mouse's): ${got.trim().split('\n').slice(-2).join('; ')}`);
        // The browser lets go: unlocked; the lock stays wanted (persistent), the next click locks again (Chromium
        // refuses a new lock too soon after the last one: NotAllowedError).
        await letGo(doc, 'lock');
        await until(p, 'lk', /^unlocked$/);
        await p.waitForTimeout(1500);
        from = (await out(p, 'lk')).length;
        await clickIn(p, 60, 50);
        await p.waitForFunction(([n, f]) => /^locked$/m.test(window.g.outs[n].text.slice(f)), ['lk', from], { timeout: 10000 });
        await waitState(doc, 'locked', true, 'the second click');
        // The client gone: its lock with it, the browser's let go.
        await p.evaluate(async () => window.box.display.close((await window.box.display.windows())[0].id));
        await until(p, 'lk', /^close$/);
        await waitState(doc, 'locked', false, 'the client gone');
        assert.doesNotMatch(await dmesg(p), /display: the browser did not/);
        await p.evaluate(() => window.box.shutdown());
      });

    await step('fullscreen and the keyboard lock on a page: F makes the client fullscreen and the page with it, in that key\'s gesture; the browser leaving takes the client out; F again in and out', async () => {
      const p = await open();
      const doc = await start(p, null);
      await python(p, 'fs', ['fs', 'org.example.full', '200', '100', 'ffff00', '--fullscreen']);
      await until(p, 'fs', /^mapped$/);
      const w = await windowOf(p, 'fs');
      await clickIn(p, 30, 20);
      await p.keyboard.press('KeyF');
      await until(p, 'fs', /^ask fullscreen$/);
      // The page fullscreen: the output is the screen's element then, the client configured to it with the state.
      const full = await fullConfigure(doc);
      await until(p, 'fs', full);
      await stateOf(p, w.id, 'fullscreen');
      let { calls } = await state(doc);
      assert.deepEqual(calls.filter((c) => c.startsWith('requestFullscreen')), ['requestFullscreen {"navigationUI":"hide","keyboardLock":"browser"}']);
      // Chromium locks the keyboard with keyboard.lock() (in a top-level page); the others read the option.
      assert.deepEqual(calls.filter((c) => c.startsWith('keyboard')), browserName === 'chromium' ? ['keyboard.lock null'] : []);
      // The browser leaves fullscreen (Escape): the client is configured out of it, the keyboard let go.
      await letGo(doc, 'fullscreen');
      await until(p, 'fs', /^configure 200 100 activated$/);
      await stateOf(p, w.id, 'normal');
      ({ calls } = await state(doc));
      assert.deepEqual(calls, browserName === 'chromium' ? ['keyboard.unlock null'] : []);
      // F again: in; F: the client out, and the page with it.
      const before = (await out(p, 'fs')).length;
      await p.keyboard.press('KeyF');
      await waitState(doc, 'fullscreen', true, 'F again');
      await p.waitForFunction(([f, s]) => new RegExp(s, 'm').test(window.g.outs.fs.text.slice(f)), [before, full.source], { timeout: 10000 });
      await p.keyboard.press('KeyF');
      await until(p, 'fs', /^ask normal$/);
      await waitState(doc, 'fullscreen', false, 'F out');
      await stateOf(p, w.id, 'normal');
      assert.doesNotMatch(await dmesg(p), /display: the browser did not/);
      await checkPersist(p, doc, 'on a page');
      await p.evaluate((id) => window.box.display.close(id), w.id);
      await until(p, 'fs', /^close$/);
      await p.evaluate(() => window.box.shutdown());
    });

    await step("fullscreen withdrawn while the browser's request is under way: the page leaves it at once and lets the keyboard go", async () => {
      const p = await open();
      const doc = await start(p, null);
      await python(p, 'rc', ['rc', 'org.example.race', '200', '100', 'ffff00', '--fullscreen']);
      await until(p, 'rc', /^mapped$/);
      await clickIn(p, 30, 20);
      await withdrawnFullscreen(p, doc, 'rc');
      await p.evaluate(() => window.box.shutdown());
    });

    if (lockWorks)
      await step("pointer lock withdrawn while the browser's request is under way: the browser's lock is let go once it comes", async () => {
        const p = await open();
        const doc = await start(p, null);
        await doc.evaluate(late, ['requestPointerLock', 800]);
        await doc.evaluate(() => {
          window.h5lockSeen = 0;
          document.addEventListener('pointerlockchange', () => document.pointerLockElement && window.h5lockSeen++);
        });
        await python(p, 'rl', ['rl', 'org.example.racelock', '200', '100', '00ffff', '--lock']);
        await until(p, 'rl', /^mapped$/);
        await p.mouse.move(30, 20);
        await clickIn(p, 30, 20);
        // The program goes, its lock with it, before the browser's lock comes.
        await p.evaluate(async () => window.box.display.close((await window.box.display.windows())[0].id));
        await until(p, 'rl', /^close$/);
        assert.doesNotMatch(await out(p, 'rl'), /^locked$/m);
        await p.waitForFunction(() => window.h5lockSeen > 0, null, { timeout: 10000 }).catch(() => {});
        assert.ok(await doc.evaluate(() => window.h5lockSeen > 0), "the browser's lock came after the program had gone");
        await waitState(doc, 'locked', false, "the browser's lock that came too late");
        await p.evaluate(() => window.box.shutdown());
      });

    await step('fullscreen with the container in an open shadow root of the page: the screen stays fullscreen (document.fullscreenElement is the outer host there)', async () => {
      const p = await open();
      const doc = await start(p, null, 'demo/rootfs.h5img', true);
      await python(p, 'sh', ['sh', 'org.example.shadow', '200', '100', 'ff00ff', '--fullscreen']);
      await until(p, 'sh', /^mapped$/);
      const w = await windowOf(p, 'sh');
      await clickIn(p, 30, 20);
      await p.keyboard.press('KeyF');
      await until(p, 'sh', /^ask fullscreen$/);
      const full = await fullConfigure(doc);
      await until(p, 'sh', full);
      await p.waitForTimeout(1000);
      assert.equal((await state(doc)).fullscreen, true, "the browser's fullscreen, a second on");
      await stateOf(p, w.id, 'fullscreen');
      const text = await out(p, 'sh');
      assert.doesNotMatch(text.slice(text.lastIndexOf(full.source.slice(1, -1))), /^configure (?!.*fullscreen)/m, 'no configure out of fullscreen after it');
      await letGo(doc, 'fullscreen');
      await until(p, 'sh', /^configure 200 100 activated$/);
      await p.evaluate(() => window.box.shutdown());
    });

    for (const allow of [null, ['pointer-lock', 'fullscreen']]) {
      const where = allow ? "in a frame with allow: ['pointer-lock', 'fullscreen']" : 'in a frame without allow';
      await step(`pointer lock and fullscreen ${where}`, async () => {
        const p = await open();
        const doc = await start(p, { allow });
        await python(p, 'fr', ['fr', 'org.example.frame', '200', '100', '00ffff', '--lock', '--fullscreen']);
        await until(p, 'fr', /^mapped$/);
        const w = await windowOf(p, 'fr');
        if (browserName === 'firefox') console.log("  input in the frame not tried: Playwright's Firefox sends no mouse or key events into a cross-origin iframe");
        else {
          if (lockWorks) {
            await p.mouse.move(30, 20);
            await clickIn(p, 30, 20);
            if (!allow) {
              // The frame's sandbox keeps the lock out: the client is not locked, the log says how to have it.
              await p.waitForTimeout(1000);
              assert.doesNotMatch(await out(p, 'fr'), /^locked$/m);
              assert.match(await dmesg(p), /display: the browser did not lock the pointer for a program that asked \(SecurityError: .*\): a box in a frame needs boot\(\{ frame: \{ url, allow: \['pointer-lock'\] \} \}\)/);
            } else {
              await until(p, 'fr', /^locked$/);
              await waitState(doc, 'locked', true, 'the click in the frame');
              await doc.evaluate(nudge, [[4, 6]]);
              await until(p, 'fr', /^relative 4\.0 6\.0$/);
              await letGo(doc, 'lock');
              await until(p, 'fr', /^unlocked$/);
            }
          } else await clickIn(p, 30, 20);
          await p.keyboard.press('KeyF');
          await until(p, 'fr', /^ask fullscreen$/);
          if (!allow) {
            // Fullscreen in the container only: the frame's permissions policy keeps the browser's out.
            await until(p, 'fr', /^configure 640 400 fullscreen,activated$/);
            await p.waitForTimeout(500);
            assert.equal((await state(doc)).fullscreen, false);
            assert.match(await dmesg(p), /display: the browser did not go fullscreen for a program that asked \(TypeError: .*\): a box in a frame needs boot\(\{ frame: \{ url, allow: \['fullscreen'\] \} \}\)/);
          } else {
            await until(p, 'fr', await fullConfigure(doc));
            if (browserName === 'chromium') {
              // keyboard.lock() is for top-level pages: the log says so (once).
              for (const end = performance.now() + 5000; !/did not lock the keyboard/.test(await dmesg(p)) && performance.now() < end; ) await p.waitForTimeout(100);
              assert.match(await dmesg(p), /display: the browser did not lock the keyboard for a program that asked \(InvalidStateError: .*\): Chromium locks it in a top-level page only, not in a frame/);
            }
            await letGo(doc, 'fullscreen');
            await until(p, 'fr', /^configure 200 100 activated$/);
            await withdrawnFullscreen(p, doc, 'fr');
          }
        }
        await checkPersist(p, doc, where);
        await p.evaluate((id) => window.box.display.close(id), w.id);
        await until(p, 'fr', /^close$/);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    // A real program: raylib-demo on GLFW (the image of the step's own: mkrootfs names it).
    if (!raylib) skip('raylib-demo: DisableCursor() and ToggleFullscreen()', "demo/apps has no raylib-demo.wasm with --lock (the program package apps-g9's)");
    else if (!lockWorks) skip('raylib-demo: DisableCursor() and ToggleFullscreen()', "Playwright's WebKit: no pointer lock (see above), and its workers have no WebGL 2");
    else {
      const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
      const { writeImage } = await import('../../../tools/mkimage.mjs');
      writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs: ['busybox', 'raylib-demo'] }) });
      const p = await open(IMAGE);
      const webgl = await p.evaluate(() => typeof OffscreenCanvas === 'function' && new Promise((resolve) => {
        const w = new Worker(URL.createObjectURL(new Blob(["postMessage(!!new OffscreenCanvas(1, 1).getContext('webgl2'))"], { type: 'text/javascript' })));
        w.onmessage = (e) => (resolve(e.data), w.terminate());
        w.onerror = () => resolve(false);
      }));
      if (!webgl) skip('raylib-demo: DisableCursor() and ToggleFullscreen()', `${browserName}'s workers have no WebGL 2 here (96-display-gl-apps starts an X server for Firefox; not done again here)`);
      else
        await step('raylib-demo: DisableCursor() locks the pointer (GLFW: zwp_pointer_constraints_v1) at a click, relative motion moves its ball; EnableCursor() lets the browser\'s go; ToggleFullscreen() in and out with the page', async () => {
          const doc = await start(p, null, IMAGE);
          await p.evaluate(() => window.g.run('rl', '/usr/bin/raylib-demo', ['--lock']));
          await until(p, 'rl', /^first-frame /);
          assert.match(await out(p, 'rl'), /^cursor disabled$/m);
          const w = await windowOf(p, 'raylib-demo');
          await p.mouse.move(w.x + 100, w.y + 100);
          await clickIn(p, w.x + 100, w.y + 100, { delay: HOLD });
          await waitState(doc, 'locked', true, "raylib's DisableCursor() and a click");
          // GLFW's first relative motion after a DisableCursor() from before the pointer came is from (0, 0), its
          // virtual cursor's start (docs/display.md), and the headless browser's own movement under the lock comes in
          // too: once the program has seen some and is quiet, a movement is a frame's delta of its own.
          await doc.evaluate(nudge, [[7, -3]]);
          await until(p, 'rl', /^delta /);
          for (let before = '', now = await out(p, 'rl'); now !== before; ) {
            await p.waitForTimeout(300);
            [before, now] = [now, await out(p, 'rl')];
          }
          const from = (await out(p, 'rl')).length;
          await doc.evaluate(nudge, [[5, 4]]);
          await p.waitForFunction(([n, f]) => /^delta 5 4$/m.test(window.g.outs[n].text.slice(f)), ['rl', from], { timeout: 10000 }).catch(async (err) => {
            throw new Error(`${err.message}\nrl printed after the movement:\n${(await out(p, 'rl')).slice(from)}`);
          });
          // L: EnableCursor(): GLFW destroys its lock, the page lets the browser's go.
          await p.keyboard.press('KeyL', { delay: HOLD });
          await until(p, 'rl', /^cursor enabled$/);
          await waitState(doc, 'locked', false, "raylib's EnableCursor()");
          // F: ToggleFullscreen(): GLFW's set_fullscreen, the page fullscreen in the key's gesture; F again: out.
          await p.keyboard.press('KeyF', { delay: HOLD });
          await until(p, 'rl', /^fullscreen 1$/);
          await waitState(doc, 'fullscreen', true, "raylib's ToggleFullscreen()");
          await stateOf(p, w.id, 'fullscreen');
          await p.waitForTimeout(HOLD);
          await p.keyboard.press('KeyF', { delay: HOLD });
          await until(p, 'rl', /^fullscreen 0$/);
          await waitState(doc, 'fullscreen', false, "raylib's ToggleFullscreen() again");
          await p.evaluate((id) => window.box.display.close(id), w.id);
          await until(p, 'rl', /^close$/);
          console.log(`  raylib-demo printed: ${(await out(p, 'rl')).trim().split('\n').filter((l) => !/^(key|first|delta)/.test(l)).join('; ')}`);
          await p.evaluate(() => window.box.shutdown());
        });
    }
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
