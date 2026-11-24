// Drags into the box, pasted images and the screen kept on (docs/display.md 拖入、剪贴板、常亮), in empty embedding pages
// (../embedders.mjs). The Python client of display-cases.ts takes what is dragged onto it (--drop: the files read back
// and their sha256 printed), refuses it (--drop-refuse), reads the selection as image/png (--paste-type) and holds an
// idle inhibitor (--inhibit, I toggles it). On a page and in a frame on another origin: a drop's files reach the client
// as file:// URIs with the same bytes (a large one too, a folder); the dropEffect is copy over a client that takes it,
// none over one that refuses (the browser then drops nothing); text; drop: false leaves drags to the page; over the
// default shell's panel a drag is refused and the browser opens nothing; a pasted PNG
// is the client's to read, a PNG of the same pixels; an inhibitor makes the screen ask for a wake lock, lets it go without one,
// asks again once the page is shown again; a frame without screen-wake-lock says how to have it. Then sdl3-demo (the
// program package's that prints SDL's drop events): a drop and SDL's own inhibitor.
//
// What each browser lets a test make, and whether the events are the browser's own: Chromium: CDP's
// Input.dispatchDragEvent with files of the disk (ASCII names: a non-ASCII path gives no file in the headless shell),
// the browser's own drag (trusted; the dropEffect decides whether it drops); navigator.clipboard.write of a PNG and the
// paste key, the browser's own paste. Firefox and WebKit: drags made in the page (DragEvents with a DataTransfer of
// the page's, holding files of a file input, read from the disk, or made in memory; untrusted: they check the page's
// handling) and pastes made in the page (their headless clipboards give a paste no image). The wake lock: Chromium's
// headless shell refuses every request (a permission it does not give), Firefox and WebKit give it; its release when the
// page is hidden is made in the page (document.hidden and visibilitychange, the sentinel released as the browser does).
// Real desktop drags (files, folders, from other programs), screenshots pasted and a screen that really stays on are
// for people to test (docs/display.md).
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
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
    run(name, path, args) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(path, args, { onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
  };
}

/**
 * In the screen's document: a file input (files of the disk for the drags made here), what the drag events left as
 * their dropEffect once the screen handled them and the drops the browser fired (window.h5drag), and what the screen
 * asked of navigator.wakeLock (window.h5wake: calls, what came of them, the sentinels; window.h5wakeFake set: a
 * sentinel of the page's, for a browser that refuses every request).
 */
function spy() {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.id = 'pick';
  input.style.cssText = 'position: fixed; right: 0; bottom: 0';
  document.body.append(input);
  const drag = (window.h5drag = { effects: [], drops: 0 });
  for (const t of ['dragenter', 'dragover']) document.addEventListener(t, (e) => drag.effects.push(e.dataTransfer?.dropEffect));
  document.addEventListener('drop', () => drag.drops++);
  const wake = (window.h5wake = { calls: 0, results: [], sentinels: [] });
  if (!navigator.wakeLock) return;
  const real = navigator.wakeLock.request.bind(navigator.wakeLock);
  navigator.wakeLock.request = async (type) => {
    wake.calls++;
    let s;
    try {
      s = window.h5wakeFake
        ? Object.assign(new EventTarget(), {
            released: false,
            async release() {
              if (this.released) return;
              this.released = true;
              this.dispatchEvent(new Event('release'));
            },
          })
        : await real(type);
    } catch (err) {
      wake.results.push(err.name);
      throw err;
    }
    wake.results.push('ok');
    wake.sentinels.push(s);
    s.addEventListener('release', () => wake.results.push('released'));
    return s;
  };
}

/**
 * In the screen's document: a drag made in the page (untrusted) at (x, y) of the screen: the files of the file input
 * and `made` (in memory: [name, text]), or `text`; dragover `overs` times 100 ms apart, then drop, or dragleave if `drop`
 * is false, or nothing more if it is null.
 * The dropEffect the screen left at the last dragover, or null where a DataTransfer of the page's keeps none that is set
 * (WebKit: its dropEffect stays 'none'; only a drag of the browser's has one to set).
 */
async function madeDrag({ x, y, made = [], inputs = false, text = null, overs = 4, drop = true }) {
  const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
  const target = host.shadowRoot.elementFromPoint(x, y) ?? host.shadowRoot.querySelector('.screen');
  const dt = new DataTransfer();
  if (inputs) for (const f of document.getElementById('pick').files) dt.items.add(f);
  for (const [name, body] of made) dt.items.add(new File([body], name, { type: 'text/plain' }));
  if (text !== null) dt.setData('text/plain', text);
  const fire = (type) => target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y }));
  fire('dragenter');
  for (let i = 0; i < overs; i++) {
    fire('dragover');
    await new Promise((r) => setTimeout(r, 100));
  }
  const probe = new DataTransfer();
  probe.dropEffect = 'copy';
  const effect = probe.dropEffect === 'copy' ? dt.dropEffect : null;
  if (drop !== null) fire(drop ? 'drop' : 'dragleave');
  return effect;
}

/** In the screen's document: a paste made in the page (untrusted) at the screen, of a PNG made here; the PNG's bytes. */
async function madePaste() {
  const c = new OffscreenCanvas(5, 3);
  const g = c.getContext('2d');
  g.fillStyle = '#ff8000';
  g.fillRect(0, 0, 5, 3);
  g.fillStyle = '#0080ff';
  g.fillRect(2, 1, 2, 1);
  const png = await c.convertToBlob({ type: 'image/png' });
  const dt = new DataTransfer();
  dt.items.add(new File([png], 'image.png', { type: 'image/png' }));
  // Firefox's ClipboardEvent takes no clipboardData of the page's: the paste carries it as a property of its own.
  const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true });
  Object.defineProperty(ev, 'clipboardData', { value: dt });
  const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
  host.shadowRoot.querySelector('.screen').dispatchEvent(ev);
  return [...new Uint8Array(await png.arrayBuffer())];
}

/** In the screen's document: a PNG put on the system's clipboard (navigator.clipboard.write); its bytes. */
async function clipboardPng() {
  const c = new OffscreenCanvas(6, 4);
  const g = c.getContext('2d');
  g.fillStyle = '#00c040';
  g.fillRect(0, 0, 6, 4);
  g.fillStyle = '#c00040';
  g.fillRect(1, 1, 3, 2);
  const png = await c.convertToBlob({ type: 'image/png' });
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  return [...new Uint8Array(await png.arrayBuffer())];
}

/** In the screen's document: the page hidden or shown, as the browser does it (a hidden page's wake lock is let go). */
function visibility(hidden) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  Object.defineProperty(document, 'visibilityState', { value: hidden ? 'hidden' : 'visible', configurable: true });
  if (hidden) for (const s of window.h5wake.sentinels) void s.release();
  document.dispatchEvent(new Event('visibilitychange'));
}

const sha = (b) => createHash('sha256').update(b).digest('hex');

export default async function ({ page, step, skip, assert, has, root, browserName }) {
  if (!(await has('/usr/bin/python3'))) return skip('drags, pasted images, the screen kept on', 'the demo image has no python3 (demo/apps)');
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const apps = path.join(root, 'demo/apps');
  const sdl = fs.existsSync(path.join(apps, 'sdl3-demo.wasm')) && fs.readFileSync(path.join(apps, 'sdl3-demo.wasm')).includes('drop complete');
  const chromium = browserName === 'chromium';
  // Files of the disk for the drags: a small one with a space in its name, a large one, a folder.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-drop-'));
  const small = path.join(dir, 'a b.txt');
  fs.writeFileSync(small, 'dropped from the disk\n');
  const bigBytes = randomBytes(64 << 20);
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, bigBytes);
  const folder = path.join(dir, 'folder');
  fs.mkdirSync(path.join(folder, 'sub', 'empty'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'one.txt'), '1');
  fs.writeFileSync(path.join(folder, 'sub', 'two.txt'), '22');
  const opened = [];
  const open = async () => {
    for (const c of opened.splice(0)) await c.close();
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    if (chromium) await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup, 'demo/rootfs.h5img');
    return p;
  };
  const until = (p, name, pattern, ms = 30000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}: ${pattern}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  const out = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
  const screenDoc = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) ?? null : p);
  const dmesg = (p) => p.evaluate(async () => {
    let text = '';
    await window.box.run('/bin/busybox', ['dmesg'], { onStdout: (d) => (text += new TextDecoder().decode(d)) });
    return text;
  });
  const logged = async (p, pattern, what) => {
    for (const end = performance.now() + 10000; performance.now() < end; await p.waitForTimeout(100)) if (pattern.test(await dmesg(p))) return;
    assert.fail(`${what}: the kernel's log has no ${pattern}:\n${await dmesg(p)}`);
  };
  /** Boots a box (in a frame with `allow`, or on the page), its display on a 640 x 400 container, the spy where the screen is. */
  const start = async (p, frame, attach = {}) => {
    await p.evaluate(
      async ([url, allow, client, attach]) => {
        const frame = url && { url, parent: window.g.container(640, 400), ...(allow ? { allow } : {}) };
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL('/demo/rootfs.h5img', url).href } : {});
        await window.box.writeFile('/tmp/wl.py', client);
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(640, 400), { shell: false, ...attach });
      },
      [frame ? frameUrl : null, frame?.allow ?? null, WAYLAND_CLIENT_PY, attach],
    );
    const doc = screenDoc(p, frame);
    await doc?.evaluate(spy);
    return doc;
  };
  /** The Python client as `name`, its window at (x, y) of the output; its id. */
  const python = async (p, name, args, x = 0, y = 0) => {
    await p.evaluate(([n, a]) => window.g.run(n, '/usr/bin/python3', ['/tmp/wl.py', n, `org.example.${n}`, '200', '100', 'ff00ff', ...a]), [name, args]);
    await until(p, name, /^mapped$/);
    let w;
    for (const end = performance.now() + 10000; !(w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === name)) && performance.now() < end; ) await p.waitForTimeout(30);
    await p.evaluate(([id, x, y]) => window.box.display.update(id, { x, y }), [w.id, x, y]);
    return w.id;
  };
  /** A drag of the browser's own (Chromium: CDP) at (x, y) of the page: entered, over `overs` times 100 ms apart, dropped. */
  const cdpDrag = async (p, x, y, data, overs = 4) => {
    const cdp = await p.context().newCDPSession(p);
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data });
    for (let i = 0; i < overs; i++) {
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data });
      await p.waitForTimeout(100);
    }
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', x, y, data });
    await cdp.detach();
  };
  const files = (...paths) => ({ items: [], files: paths, dragOperationsMask: 1 });
  /** The dropped line the client printed for `name` (the URI's file in the box): its path, size, sha256. */
  const dropped = async (p, client, name) => {
    await until(p, client, new RegExp(`^dropped /run/user/0/drop/\\d+/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `), 60000);
    return (await out(p, client)).match(new RegExp(`^dropped (/run/user/0/drop/\\d+/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}) (\\S+)(?: (\\S+))?$`, 'm')).slice(1);
  };

  try {
    for (const frame of [null, {}]) {
      const where = frame ? 'in a frame on another origin' : 'on a page';
      await step(`drags ${where}: files reach the client with the same bytes (a large one, a folder), copy over a client that takes them and none over one that refuses; text`, async () => {
        const p = await open();
        const doc = await start(p, frame);
        if (!doc) return console.log("  the frame's document is out of reach (Playwright's Firefox and a cross-origin frame): drags in a frame not tried");
        await python(p, 'taker', ['--drop'], 0, 0);
        await python(p, 'refuser', ['--drop-refuse'], 300, 0);
        if (chromium) {
          // The browser's own drag of files of the disk.
          await cdpDrag(p, 30, 20, files(small, big));
          const [, size, digest] = await dropped(p, 'taker', 'a b.txt');
          assert.deepEqual([Number(size), digest], [fs.statSync(small).size, sha(fs.readFileSync(small))]);
          const t0 = performance.now();
          const [, bigSize, bigDigest] = await dropped(p, 'taker', 'big.bin');
          assert.deepEqual([Number(bigSize), bigDigest], [bigBytes.byteLength, sha(bigBytes)], 'the large file read back in the box');
          console.log(`  ${where}: the ${bigBytes.byteLength >> 20} MiB file read through in the box ${Math.round(performance.now() - t0)} ms after the small one`);
          assert.ok(await doc.evaluate(() => window.h5drag.effects.includes('copy') && window.h5drag.drops === 1), 'copy, and the browser dropped');
          // A folder: what is in it, an empty directory too.
          await cdpDrag(p, 30, 20, files(folder));
          await until(p, 'taker', /^dropped \/run\/user\/0\/drop\/\d+\/folder dir 2$/);
          const at = (await out(p, 'taker')).match(/^dropped (\/run\/user\/0\/drop\/\d+\/folder) dir/m)[1];
          assert.equal(await p.evaluate((f) => window.box.readFile(`${f}/sub/two.txt`).then((b) => new TextDecoder().decode(b)), at), '22');
          assert.equal(await p.evaluate((f) => window.box.stat(`${f}/sub/empty`).then((s) => s.type), at), 'directory');
          // Over the refuser: none, and the browser drops nothing.
          await doc.evaluate(() => {
            window.h5drag.effects.length = 0;
            window.h5drag.drops = 0;
          });
          await cdpDrag(p, 330, 20, files(small));
          await until(p, 'refuser', /^drag leave$/);
          const { effects, drops } = await doc.evaluate(() => window.h5drag);
          assert.deepEqual([effects.at(-1), drops], ['none', 0], `the refuser's dropEffect ${effects.join()}`);
          assert.doesNotMatch(await out(p, 'refuser'), /^drop$/m);
          // Text.
          await cdpDrag(p, 30, 20, { items: [{ mimeType: 'text/plain', data: 'dragged 文字' }], dragOperationsMask: 1 });
          await until(p, 'taker', /^dropped text "dragged 文字"$/);
        } else {
          // Drags made in the page: files of the file input (read from the disk), one made in memory under a CJK name.
          await doc.setInputFiles('#pick', [small, big]);
          const effect = await doc.evaluate(madeDrag, { x: 30, y: 20, inputs: true, made: [['中文 名.txt', '中文内容']] });
          if (effect === null) console.log(`  ${browserName}: a DataTransfer made in the page keeps no dropEffect: the dropEffect not read`);
          else assert.equal(effect, 'copy', 'the dropEffect once the client took it');
          const [, size, digest] = await dropped(p, 'taker', 'a b.txt');
          assert.deepEqual([Number(size), digest], [fs.statSync(small).size, sha(fs.readFileSync(small))]);
          const [, bigSize, bigDigest] = await dropped(p, 'taker', 'big.bin');
          assert.deepEqual([Number(bigSize), bigDigest], [bigBytes.byteLength, sha(bigBytes)]);
          const [, , cjk] = await dropped(p, 'taker', '中文 名.txt');
          assert.equal(cjk, sha(Buffer.from('中文内容')));
          const refused = await doc.evaluate(madeDrag, { x: 330, y: 20, made: [['x.txt', 'x']] });
          if (refused !== null) assert.equal(refused, 'none');
          await until(p, 'refuser', /^drag leave$/);
          assert.doesNotMatch(await out(p, 'refuser'), /^drop$/m);
          await doc.evaluate(madeDrag, { x: 30, y: 20, text: 'dragged 文字' });
          await until(p, 'taker', /^dropped text "dragged 文字"$/);
        }
        assert.doesNotMatch(await dmesg(p), /display: .*dropped/);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step('drop: false: drags are left to the page', async () => {
      const p = await open();
      const doc = await start(p, null, { drop: false });
      await python(p, 'ignored', ['--drop']);
      const prevented = await doc.evaluate(() => {
        const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
        const dt = new DataTransfer();
        dt.setData('text/plain', 'x');
        const ev = new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: 30, clientY: 20 });
        host.shadowRoot.querySelector('.screen').dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      assert.equal(prevented, false);
      await p.waitForTimeout(300);
      assert.doesNotMatch(await out(p, 'ignored'), /^drag enter/m);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('a drag whose end never came (no dragleave, no drop) is over once the pointer moves on the screen again', async () => {
      const p = await open();
      const doc = await start(p, null);
      await python(p, 'taker', ['--drop'], 0, 0);
      await doc.evaluate(madeDrag, { x: 30, y: 20, text: 'x', overs: 1, drop: null });
      await until(p, 'taker', /^drag enter/);
      // The browser sends no pointer event while a drag goes on: one that comes says it is over.
      await p.mouse.move(40, 25);
      await until(p, 'taker', /^drag leave\n(.*\n)*pointer enter/);
      await p.evaluate(() => window.box.shutdown());
    });

    await step("the default shell: a drag over its panel is refused, and not left to the browser to open", async () => {
      const p = await open();
      const doc = await start(p, null, { shell: true });
      await python(p, 'under', ['--drop']);
      // Made in the page, at the panel (in the screen's shadow root, beside the windows' element).
      const made = await doc.evaluate(() => {
        const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
        const panel = host.shadowRoot.querySelector('.panel');
        const r = panel.getBoundingClientRect();
        const dt = new DataTransfer();
        dt.items.add(new File(['x'], 'x.txt'));
        const fire = (type) => {
          const ev = new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: r.left + 5, clientY: r.top + 5 });
          panel.dispatchEvent(ev);
          return ev.defaultPrevented;
        };
        return { top: r.top, over: fire('dragover'), drop: fire('drop') };
      });
      assert.deepEqual([made.over, made.drop], [true, true], 'prevented over the panel');
      if (chromium) {
        // The browser's own drag of a file dropped on the panel: the page stays, nothing reaches the client.
        const url = p.url();
        await cdpDrag(p, 30, Math.round(made.top) + 10, files(small));
        await p.waitForTimeout(500);
        assert.equal(p.url(), url, 'the page did not go to the file');
      }
      assert.doesNotMatch(await out(p, 'under'), /^drag enter/m);
      await p.evaluate(() => window.box.shutdown());
    });

    for (const frame of [null, {}]) {
      const where = frame ? 'in a frame on another origin' : 'on a page';
      await step(`a pasted PNG ${where}: the client reads it as image/png, a PNG of the same pixels (byte for byte where the page made the paste)`, async () => {
        const p = await open();
        const doc = await start(p, frame);
        if (!doc) return console.log("  the frame's document is out of reach (Playwright's Firefox): not tried");
        await python(p, 'paster', ['--paste-type', 'image/png']);
        let png;
        if (chromium) {
          // The browser's own paste of what navigator.clipboard.write put on its clipboard.
          png = await p.evaluate(clipboardPng);
          await clickIn(p, 30, 20);
          await p.keyboard.press('Control+V');
        } else {
          await clickIn(p, 30, 20);
          png = await doc.evaluate(madePaste);
        }
        await until(p, 'paster', /^paste-data image\/png /);
        const [, size, digest] = (await out(p, 'paster')).match(/^paste-data image\/png (\d+) (\w+)$/m);
        // Chromium's paste gives the clipboard's image encoded again (the bytes differ, the pixels do not); the page's
        // paste gives its own file.
        if (!chromium) assert.deepEqual([Number(size), digest], [png.length, sha(Buffer.from(png))]);
        const pixels = await p.evaluate(async (bytes) => {
          const got = await window.box.readFile('/tmp/paste-data');
          const rgba = async (b) => {
            const img = await createImageBitmap(new Blob([b], { type: 'image/png' }));
            const c = new OffscreenCanvas(img.width, img.height);
            const g = c.getContext('2d');
            g.drawImage(img, 0, 0);
            return [img.width, img.height, ...g.getImageData(0, 0, img.width, img.height).data];
          };
          return { signature: [...got.subarray(0, 8)], got: await rgba(got), sent: await rgba(new Uint8Array(bytes)) };
        }, png);
        assert.deepEqual(pixels.signature, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'a PNG');
        assert.deepEqual(pixels.got, pixels.sent, 'the same size and pixels');
        console.log(`  ${where}: ${chromium ? "the browser's paste" : 'a paste made in the page'}: ${png.length} bytes put, ${size} bytes in the box, ${pixels.got[0]} x ${pixels.got[1]} pixels the same`);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step('the screen kept on, on a page: a client\'s inhibitor asks for the wake lock, none lets it go, shown again asks again', async () => {
      const p = await open();
      const doc = await start(p, null);
      const calls = () => doc.evaluate(() => ({ ...window.h5wake }));
      assert.deepEqual((await calls()).calls, 0, 'nothing asked before a program asks');
      await python(p, 'awake', ['--inhibit']);
      await until(p, 'awake', /^inhibit on$/);
      for (const end = performance.now() + 10000; (await calls()).results.length === 0 && performance.now() < end; ) await p.waitForTimeout(50);
      const first = await calls();
      console.log(`  ${browserName}'s answer to the wake lock on a page: ${first.results.join(', ')}`);
      if (first.results[0] !== 'ok') {
        // The headless shell's refusal: in the log, asked again at the next change; a sentinel of the page's from now on.
        assert.equal(chromium, true, `${browserName} refused: ${first.results}`);
        await logged(p, /display: the browser did not keep the screen on for a program that asked \(NotAllowedError: .*\): asked again when the page is shown again, or a program asks again/, 'the refusal');
        await doc.evaluate(() => (window.h5wakeFake = true));
        await clickIn(p, 30, 20);
        await p.keyboard.press('KeyI');
        await until(p, 'awake', /^inhibit off$/);
        await p.keyboard.press('KeyI');
        await until(p, 'awake', /^inhibit on\n(.*\n)*inhibit on$/);
      } else await clickIn(p, 30, 20);
      for (const end = performance.now() + 10000; (await calls()).results.at(-1) !== 'ok' && performance.now() < end; ) await p.waitForTimeout(50);
      let w = await calls();
      assert.equal(w.results.at(-1), 'ok', `held: ${w.results}`);
      // No inhibitor: let go.
      await p.keyboard.press('KeyI');
      await until(p, 'awake', /^inhibit off$/);
      for (const end = performance.now() + 10000; (await calls()).results.at(-1) !== 'released' && performance.now() < end; ) await p.waitForTimeout(50);
      w = await calls();
      assert.equal(w.results.at(-1), 'released', `let go: ${w.results}`);
      const n = w.calls;
      // Again; hidden (the browser lets it go), not asked while hidden; shown: asked again.
      await p.keyboard.press('KeyI');
      for (const end = performance.now() + 10000; (await calls()).calls === n && performance.now() < end; ) await p.waitForTimeout(50);
      await doc.evaluate(visibility, true);
      await p.waitForTimeout(300);
      w = await calls();
      assert.deepEqual([w.calls, w.results.at(-1)], [n + 1, 'released'], `hidden: ${w.results}`);
      await doc.evaluate(visibility, false);
      for (const end = performance.now() + 10000; (await calls()).calls === n + 1 && performance.now() < end; ) await p.waitForTimeout(50);
      w = await calls();
      assert.equal(w.calls, n + 2, 'asked again once shown');
      await p.evaluate(() => window.box.shutdown());
    });

    for (const allow of [null, ['screen-wake-lock']]) {
      const where = allow ? "in a frame with allow: ['screen-wake-lock']" : 'in a frame without allow';
      await step(`the screen kept on ${where}`, async () => {
        const p = await open();
        const doc = await start(p, { allow });
        await python(p, 'awake', ['--inhibit']);
        await until(p, 'awake', /^inhibit on$/);
        if (!allow) {
          await logged(p, /display: the browser did not keep the screen on for a program that asked \(NotAllowedError: .*\): a box in a frame needs boot\(\{ frame: \{ url, allow: \['screen-wake-lock'\] \} \}\)/, 'the frame\'s policy');
        } else if (doc) {
          for (const end = performance.now() + 10000; (await doc.evaluate(() => window.h5wake.results.length)) === 0 && performance.now() < end; ) await p.waitForTimeout(50);
          const results = await doc.evaluate(() => window.h5wake.results);
          console.log(`  ${browserName} ${where}: ${results.join(', ')}`);
          if (chromium) await logged(p, /display: the browser did not keep the screen on for a program that asked \(NotAllowedError: Wake Lock permission request denied\): asked again/, 'a permission, not the policy');
          else assert.equal(results[0], 'ok');
        } else console.log("  the frame's document is out of reach (Playwright's Firefox): only the log is read");
        await p.evaluate(() => window.box.shutdown());
      });
    }

    if (!sdl) skip('sdl3-demo: drops and its inhibitor', 'demo/apps has no sdl3-demo that prints its drop events (program package apps-g11)');
    else
      await step('sdl3-demo: a drop is SDL\'s drop events with the file read back; SDL keeps the screen on by default', async () => {
        const p = await open();
        const doc = await start(p, null);
        await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['160', '120', '00ffff']));
        await until(p, 'sdl', /^presented /);
        let w;
        for (const end = performance.now() + 10000; !(w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === 'sdl3-demo')) && performance.now() < end; ) await p.waitForTimeout(30);
        await p.evaluate((id) => window.box.display.update(id, { x: 0, y: 0 }), w.id);
        if (chromium) await cdpDrag(p, 40, 30, files(small));
        else {
          await doc.setInputFiles('#pick', [small]);
          await doc.evaluate(madeDrag, { x: 40, y: 30, inputs: true });
        }
        await until(p, 'sdl', /^drop complete$/);
        const body = fs.readFileSync(small);
        assert.match(await out(p, 'sdl'), new RegExp(`^drop file /run/user/0/drop/\\d+/a b\\.txt ${body.byteLength} ${crc32(body).toString(16).padStart(8, '0')}$`, 'm'));
        // Its own inhibitor (SDL_HINT_VIDEO_ALLOW_SCREENSAVER is off by default): the page asked for the wake lock.
        assert.equal((await p.evaluate(() => window.box.display.windows())).find((x) => x.id === w.id)?.inhibitsIdle, true);
        for (const end = performance.now() + 10000; (await doc.evaluate(() => window.h5wake.calls)) === 0 && performance.now() < end; ) await p.waitForTimeout(50);
        assert.ok((await doc.evaluate(() => window.h5wake.calls)) > 0, 'the wake lock asked for');
        await p.evaluate((id) => window.box.display.close(id), w.id);
        await until(p, 'sdl', /^quit$/);
        await p.evaluate(() => window.box.shutdown());
      });
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
