// Shell-to-application drag and drop (docs/display.md 拖放, docs/desktop.md): dragging files or folders from the
// desktop or a file window onto a Wayland program's surface (text/uri-list of real in-box paths, COPY only, no Blob
// mounting), onto a page-owned Notepad window (one text file at a time), onto an application launcher (desktop icon
// or launcher menu item opened by hovering the taskbar launcher button), and hovering a taskbar window button (~500 ms)
// to raise/restore an obscured or minimized window during both shell drags and external system drags.
// Also checks real third-party clients (foot, sdl3-demo, wl-client) when present in demo/apps.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32 } from 'node:zlib';
import { WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { PDFCRAFT, PDFCRAFT_CLI, PDFCRAFT_ENV, makeChinesePdf } from '../../integration/pdfcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pressesReach } from '../frame-focus.mjs';
import { firefoxWithGl, hasWorkerGl } from './99-display-egui.mjs';

const W = 1120;
const H = 740;
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** In the page: boot() with `image`, fixed container, program runner capturing stdout/stderr. */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  const dec = new TextDecoder();
  window.g = {
    boot: (options = {}) => {
      const frame = typeof options.frame === 'string' ? options.frame : options.frame?.url;
      return boot({ rootfs: new URL(`/${image}`, frame ?? location.href).href, ...options });
    },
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
    run(name, prog, args, env) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(prog, args, { ...(env && { env }), onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
  };
}

/** In the screen's document: desktop icons, file windows, notepads, ghost & cursor, taskbar buttons, launcher menu, frames. */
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
    app: b.dataset.app ?? null,
    selected: b.classList.contains('selected'),
    drop: b.classList.contains('drop'),
    grip: middle(b.querySelector('span')),
    ...middle(b),
  });
  const ghost = root.querySelector('.f-ghost');
  const fwin = root.querySelector('.fwin');
  const fv = fwin?.querySelector('.fv');
  return {
    desk: [...root.querySelectorAll('.desk .icon')].map(item),
    windows: [...root.querySelectorAll('.fwin')].map((w) => {
      const f = w.querySelector('.fv');
      const r = f.getBoundingClientRect();
      return {
        id: Number(w.closest('.window')?.dataset.window),
        focused: w.classList.contains('focused'),
        rows: [...w.querySelectorAll('.fv .icon')].map(item),
        cursor: getComputedStyle(f).cursor,
        empty: { x: r.right - 24, y: r.bottom - 24 },
      };
    }),
    notepads: [...root.querySelectorAll('.np')].map((n) => ({
      id: Number(n.closest('.window')?.dataset.window),
      text: n.querySelector('textarea').value,
      note: n.querySelector('.np-note').textContent,
      drop: n.classList.contains('drop'),
      ta: middle(n.querySelector('textarea')),
      ...middle(n),
    })),
    dialog: root.querySelector('.f-dialog:not(.fw-pre .f-dialog)')?.textContent ?? null,
    answers: [...root.querySelectorAll('.f-dialog footer button')].map((b) => ({ text: b.textContent, ...middle(b) })),
    canvases: [...root.querySelectorAll('.window > canvas')].map((c) => ({
      id: Number(c.parentElement.dataset.window),
      ...middle(c),
    })),
    frames: [...root.querySelectorAll('.frame')].map((f) => {
      const bar = f.querySelector('.bar');
      return { id: Number(f.dataset.window), title: f.querySelector('.title')?.textContent ?? '', bar: bar ? middle(bar) : null };
    }),
    ghost: ghost
      ? {
          text: [...ghost.querySelectorAll(':scope > b, :scope > span')].map((e) => e.textContent).join(''),
          tip: ghost.querySelector(':scope > span')?.textContent ?? '',
          noDrop: ghost.classList.contains('no-drop'),
          dropOk: ghost.classList.contains('drop-ok'),
          cursor: fv ? getComputedStyle(fv).cursor : getComputedStyle(root.querySelector('.desk')).cursor,
        }
      : null,
    deskCursor: getComputedStyle(root.querySelector('.desk')).cursor,
    panel: [...root.querySelectorAll('.panel .tasks button')].map((b) => ({
      id: Number(b.dataset.window),
      text: b.textContent,
      pressed: b.getAttribute('aria-pressed') === 'true',
      minimized: b.classList.contains('minimized'),
      hover: b.classList.contains('hover'),
      ...middle(b),
    })),
    launcher: root.querySelector('.panel .launcher')
      ? { open: root.querySelector('.panel .launcher').getAttribute('aria-expanded') === 'true', ...middle(root.querySelector('.panel .launcher')) }
      : null,
    launcherMenu: [...root.querySelectorAll('.f-menu.start [role="menuitem"]')].map((b) => ({
      text: b.textContent,
      app: b.dataset.app ?? null,
      drop: b.classList.contains('drop'),
      ...middle(b),
    })),
    violations: window.violations ?? null,
  };
}

/** In the screen's document: untrusted DragEvent hover over a taskbar button (for Firefox where CDP drag is absent). */
async function hoverExternalOnTask({ id: winId, ms: holdMs }) {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host.shadowRoot;
  const btn = root.querySelector(`.panel .tasks button[data-window="${winId}"]`);
  const r = btn.getBoundingClientRect();
  const dt = new DataTransfer();
  dt.items.add(new File(['ext'], 'ext.txt', { type: 'text/plain' }));
  const fire = (type) => btn.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
  fire('dragenter');
  for (let elapsed = 0; elapsed < holdMs; elapsed += 100) {
    fire('dragover');
    await new Promise((res) => setTimeout(res, 100));
  }
  fire('dragleave');
}

/** In the screen's document: drive synthetic external file DragEvents step-by-step (for Firefox where CDP drag is unavailable). */
function driveExternalFile({ phase, x, y, name, bytes }) {
  if (phase === 'enter') {
    const host = [...document.querySelectorAll('div')].find((d) => d.shadowRoot?.querySelector('.screen'));
    const target = host.shadowRoot.elementFromPoint(x, y) ?? host.shadowRoot.querySelector('.screen');
    const dt = new DataTransfer();
    dt.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }));
    window.__extDrag = { target, dt, x, y };
    target.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y }));
    target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y }));
    return;
  }
  const d = window.__extDrag;
  if (!d) return;
  const ev = (type) => d.target.dispatchEvent(new DragEvent(type, { dataTransfer: d.dt, bubbles: true, cancelable: true, composed: true, clientX: d.x, clientY: d.y }));
  if (phase === 'over') ev('dragover');
  else if (phase === 'leave') {
    ev('dragleave');
    delete window.__extDrag;
  } else if (phase === 'drop') {
    ev('drop');
    delete window.__extDrag;
  }
}

/** In the embedder page: sample every 64th pixel of a window screenshot (RGB triples) to detect full-window overlays like DropVeil. */
async function sampleWindowRgb(winId) {
  const png = await window.box.display.screenshot({ window: winId });
  const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
  const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0);
  const d = g.getImageData(0, 0, bitmap.width, bitmap.height).data;
  const out = [];
  for (let i = 0; i < d.length; i += 256) out.push(d[i], d[i + 1], d[i + 2]);
  bitmap.close();
  return out;
}

function rgbDiffRatio(a, b) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let changed = 0;
  const pixels = n / 3;
  for (let i = 0; i < n; i += 3) {
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) >= 15) changed++;
  }
  return changed / pixels;
}

export default async function ({ page, step: run, skip, assert, has, root, browserName }) {
  const browser = page.context().browser();
  const chromium = browserName === 'chromium';
  const hasPython = await has('/usr/bin/python3');
  const appsDir = path.join(root, 'demo/apps');
  const hasFoot = fs.existsSync(path.join(appsDir, 'foot.wasm')) && fs.existsSync(path.join(appsDir, 'foot-data.tar.gz'));
  const hasSdl = fs.existsSync(path.join(appsDir, 'sdl3-demo.wasm')) && fs.readFileSync(path.join(appsDir, 'sdl3-demo.wasm')).includes('drop complete');
  const hasWlClient = fs.existsSync(path.join(appsDir, 'wl-client.wasm'));
  const hasPdfCraft = fs.existsSync(path.join(appsDir, 'pdfcraft.wasm'));
  let extraFirefox;

  const entry = (name, exec, more = '') => ({ data: `[Desktop Entry]\nType=Application\nName=${name}\nExec=${exec}\n${more}`, mode: 0o644 });
  const { image: SHELL_IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'dnd-apps', {
    programs: [],
    fontCache: false,
    extraEntries: [
      { path: '/usr/share/applications/opener.desktop', ...entry('Opener', '/opt/tests/wlwin Opener opener 260 180 226644 /tmp/opener.log %F') },
      { path: '/usr/share/applications/single.desktop', ...entry('Single', '/opt/tests/wlwin Single single 260 180 224466 /tmp/single.log %f') },
      { path: '/usr/share/applications/term.desktop', ...entry('Term', '/opt/tests/wlwin Term term 260 180 333333 /tmp/term.log') },
      { path: '/etc/skel/Desktop/opener.desktop', type: 'symlink', target: '/usr/share/applications/opener.desktop' },
      { path: '/etc/skel/Desktop/single.desktop', type: 'symlink', target: '/usr/share/applications/single.desktop' },
      { path: '/etc/skel/Desktop/term.desktop', type: 'symlink', target: '/usr/share/applications/term.desktop' },
    ],
  });

  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-dnd-apps-'));
  const extFile = path.join(tmpDir, 'ext.txt');
  fs.writeFileSync(extFile, 'external drag\n');

  const opened = [];
  const step = async (name, fn) => {
    try {
      await run(name, fn);
    } finally {
      for (const c of opened.splice(0)) await c.close().catch(() => {});
    }
  };
  const open = async (image, useBrowser = browser, locale = 'en-US') => {
    const context = await useBrowser.newContext({ viewport: { width: W, height: H + 40 }, deviceScaleFactor: 1, locale });
    opened.push(context);
    const p = await context.newPage();
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, image);
    return p;
  };
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame) => screenOf(p, frame).evaluate(look);
  const until = async (p, what, test, ms = 20000) => {
    let last;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(15)) {
      last = await test();
      if (last) return last;
    }
    throw new Error(`timed out: ${what}`);
  };
  const shows = (p, frame, what, test, ms = 15000) =>
    until(p, what, async () => {
      const s = await state(p, frame);
      return s && test(s) ? s : null;
    }, ms).catch(async (err) => {
      throw new Error(`${err.message}: ${JSON.stringify(await state(p, frame).catch(() => null))?.slice(0, 2500)}`);
    });
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const call = (p, fn, ...args) => p.evaluate(([fn, args]) => window.box.display[fn](...args), [fn, args]);
  const read = (p, file) => p.evaluate((f) => window.box.readFile(f, 'utf-8').catch(() => ''), file);
  const out = (p, name) => p.evaluate((n) => window.g.outs[n]?.text ?? '', name);
  const untilOut = (p, name, pattern, ms = 30000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}: ${pattern}\n${name} printed:\n${await out(p, name)}`);
    });

  const bootDesktop = async (p, frame, extraInit = null, lang = 'en') => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, w, h, extraInit, lang]) => {
        const container = window.g.container(w, h);
        const frameOpt = url && (movable ? url : { url, parent: container });
        const box = (window.box = await window.g.boot(frameOpt ? { frame: frameOpt } : {}));
        await box.display.enable();
        await box.display.apps();
        await box.exec('mkdir -p /root/Desktop /root/docs/sub');
        await box.writeFile('/root/Desktop/note.txt', 'initial note');
        await box.writeFile('/root/docs/a b.txt', 'hello spaces\n');
        await box.writeFile('/root/docs/中文.txt', '中文内容\n');
        await box.writeFile('/root/docs/c.md', '# markdown');
        await box.writeFile('/root/docs/sub/in.txt', 'nested');
        await box.writeFile('/root/docs/pic.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        await box.writeFile('/root/docs/nul.txt', new Uint8Array([0x61, 0x00, 0x62]));
        if (extraInit) await new Function('box', `return (${extraInit})(box)`)(box);
        await box.display.attach(container, { desktop: { lang } });
      },
      [frame ? frameUrl : null, movable, W, H, extraInit && String(extraInit), lang],
    );
    const s = screenOf(p, frame);
    if (frame && s && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
    if (s) {
      await s.evaluate(() => {
        window.violations = [];
        document.addEventListener('securitypolicyviolation', (e) => window.violations.push(`${e.violatedDirective} ${e.blockedURI}`));
      });
    }
  };

  /** Presses `from` and moves smoothly to `to` (leaving mouse down while `whileOver` checks visual feedback, then releases or presses Esc). */
  const dragWith = async (p, frame, from, to, check, { escape = false } = {}) => {
    await p.mouse.move(from.x, from.y);
    await p.mouse.down();
    await p.mouse.move(from.x + 12, from.y + 8, { steps: 2 });
    await p.mouse.move(to.x, to.y, { steps: 6 });
    const over = check ? await shows(p, frame, 'drag feedback over target', check) : await state(p, frame);
    if (escape) await p.keyboard.press('Escape');
    await p.mouse.up();
    await shows(p, frame, 'drag ended', (x) => x.ghost === null);
    return over;
  };

  const row = (s, name) => s.windows[0].rows.find((r) => r.name === name);
  const icon = (s, name) => s.desk.find((i) => i.name === name);

  try {
    // 1. Launchers (desktop icons + launcher menu opened by hover) and Notepad drops — no demo/apps needed!
    for (const frame of [false, true]) {
      const label = frame ? 'in a frame on another origin' : 'on a page';
      await step(`shell drag to Notepad and launchers (${label})`, async () => {
        const p = await open(SHELL_IMAGE);
        await bootDesktop(p, frame);
        const reach = !!screenOf(p, frame) && !(frame && browserName === 'firefox');
        if (!reach) {
          skip(`shell drag to Notepad and launchers (${label})`, "Playwright's Firefox cannot reach into a cross-origin iframe");
          return;
        }
        const fid = await call(p, 'openFiles', '/root/docs');
        await call(p, 'update', fid, { x: 600, y: 60, width: 480, height: 340 });
        let s = await shows(p, frame, 'desktop launchers and file window ready', (x) => icon(x, 'Opener') && icon(x, 'Single') && icon(x, 'Term') && x.windows[0]?.rows.length === 6 && (x.frames.find((f) => f.id === fid)?.bar?.x ?? 0) > 750 && (x.windows[0]?.rows[0]?.grip.x ?? 0) > 600);

        // Open note.txt in Notepad, place it at (140, 390).
        await p.mouse.dblclick(icon(s, 'note.txt').x, icon(s, 'note.txt').y);
        const npWin = await until(p, 'notepad opened', async () => (await windows(p)).find((w) => w.kind === 'notepad'));
        await call(p, 'update', npWin.id, { x: 140, y: 390, width: 420, height: 260 });
        s = await shows(p, frame, 'notepad drawn', (x) => x.notepads[0]?.text === 'initial note' && (x.frames.find((f) => f.id === npWin.id)?.bar?.y ?? 0) > 350 && x.notepads[0].y > 400);

        // Drag a single text file onto Notepad -> opens it, original file stays untouched.
        await dragWith(p, frame, row(s, 'a b.txt').grip, s.notepads[0], (x) => x.notepads[0]?.drop && x.ghost?.dropOk && x.ghost.tip === 'Open in Notepad' && x.ghost.cursor === 'copy');
        s = await shows(p, frame, 'notepad opened a b.txt', (x) => x.notepads[0]?.text === 'hello spaces\n');
        assert.equal(await read(p, '/root/docs/a b.txt'), 'hello spaces\n', 'original file unchanged');

        // Drag a non-text file (pic.png), a folder (sub), and 2 files onto Notepad -> rejected (no-drop), content unchanged.
        for (const bad of ['pic.png', 'sub']) {
          await dragWith(p, frame, row(s, bad).grip, s.notepads[0], (x) => !x.notepads[0]?.drop && x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
          assert.equal((await state(p, frame)).notepads[0].text, 'hello spaces\n', `${bad} did not replace notepad`);
        }
        // Select two text files and drag onto Notepad -> rejected.
        await clickIn(p, row(s, 'a b.txt').grip.x, row(s, 'a b.txt').grip.y);
        await p.keyboard.down('Control');
        await clickIn(p, row(s, 'c.md').grip.x, row(s, 'c.md').grip.y);
        await p.keyboard.up('Control');
        s = await shows(p, frame, 'two selected', (x) => x.windows[0].rows.filter((r) => r.selected).length === 2);
        await dragWith(p, frame, row(s, 'a b.txt').grip, s.notepads[0], (x) => !x.notepads[0]?.drop && x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        assert.equal((await state(p, frame)).notepads[0].text, 'hello spaces\n', 'two files rejected by notepad');

        // Drag two files onto %F desktop launcher (Opener) -> accepted, launches with both files!
        await dragWith(p, frame, row(s, 'a b.txt').grip, icon(s, 'Opener'), (x) => icon(x, 'Opener').drop && x.ghost?.dropOk && x.ghost.tip === 'Open with Opener' && x.ghost.cursor === 'copy');
        const opWin = await until(p, 'Opener window', async () => (await windows(p)).find((w) => w.appId === 'opener'), 30000);
        await until(p, 'Opener received both files', async () => {
          const t = await read(p, '/tmp/opener.log');
          return t.includes('arg /root/docs/a b.txt') && t.includes('arg /root/docs/c.md');
        });
        await call(p, 'close', opWin.id);
        await until(p, 'Opener closed', async () => !(await windows(p)).some((w) => w.appId === 'opener'));

        // Drag two files onto %f desktop launcher (Single) -> rejected (no-drop, nothing launched, not moved to Desktop).
        await dragWith(p, frame, row(s, 'a b.txt').grip, icon(s, 'Single'), (x) => !icon(x, 'Single').drop && x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        await p.waitForTimeout(200);
        assert.equal(await read(p, '/tmp/single.log'), '', 'Single (%f) rejected two files');

        // Drag one file (pic.png — ignoring MimeType) onto %f desktop launcher (Single) -> accepted!
        s = await state(p, frame);
        await dragWith(p, frame, row(s, 'pic.png').grip, icon(s, 'Single'), (x) => icon(x, 'Single').drop && x.ghost?.dropOk && x.ghost.tip === 'Open with Single');
        const sWin = await until(p, 'Single window', async () => (await windows(p)).find((w) => w.appId === 'single'), 30000);
        await until(p, 'Single received pic.png', async () => (await read(p, '/tmp/single.log')).includes('arg /root/docs/pic.png'));
        await call(p, 'close', sWin.id);
        await until(p, 'Single closed', async () => !(await windows(p)).some((w) => w.appId === 'single'));

        // Drag one file onto launcher without %f/%F (Term) -> rejected (does NOT launch Term, does NOT move file to Desktop).
        s = await state(p, frame);
        await dragWith(p, frame, row(s, 'c.md').grip, icon(s, 'Term'), (x) => !icon(x, 'Term').drop && x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        await p.waitForTimeout(200);
        assert.equal(await read(p, '/tmp/term.log'), '', 'Term (no %f) rejected drop');
        assert.equal(await p.evaluate(() => window.box.exists('/root/Desktop/c.md')), false, 'c.md not moved to Desktop');

        // Drag a binary .txt (nul.txt) onto Notepad -> Notepad refuses to replace current text.
        await dragWith(p, frame, row(s, 'nul.txt').grip, s.notepads[0], (x) => x.notepads[0]?.drop);
        await shows(p, frame, 'notepad reported not a text file', (x) => /not a text file/i.test(x.notepads[0]?.note ?? ''));
        assert.equal((await state(p, frame)).notepads[0].text, 'hello spaces\n', 'nul.txt kept previous doc');

        // Dragging over own source folder does NOT show no-drop badge or no-drop cursor.
        s = await state(p, frame);
        await dragWith(p, frame, row(s, 'a b.txt').grip, s.windows[0].empty, (x) => x.ghost && !x.ghost.noDrop && x.ghost.cursor !== 'no-drop' && x.ghost.cursor !== 'copy', { escape: true });

        // File > 1 MiB is rejected already during ghost hover over Notepad (no-drop).
        await p.evaluate(() => window.box.writeFile('/root/docs/huge.txt', new Uint8Array((1 << 20) + 16).fill(0x61)));
        s = await shows(p, frame, 'huge.txt listed', (x) => x.windows[0]?.rows.some((r) => r.name === 'huge.txt'));
        await dragWith(p, frame, row(s, 'huge.txt').grip, s.notepads[0], (x) => !x.notepads[0]?.drop && x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        assert.equal((await state(p, frame)).notepads[0].text, 'hello spaces\n', 'huge.txt did not replace notepad');
        await p.evaluate(() => window.box.exec('rm -f /root/docs/huge.txt'));
        s = await shows(p, frame, 'huge.txt removed', (x) => !x.windows[0]?.rows.some((r) => r.name === 'huge.txt'));

        // Dirty Notepad: make a b.txt unsaved, then verify same-file drop, Cancel, Save-fails, Don't save, and already-open-elsewhere.
        await clickIn(p, s.notepads[0].ta.x, s.notepads[0].ta.y);
        await p.keyboard.type('DIRTY');
        s = await shows(p, frame, 'notepad dirty', (x) => x.notepads[0]?.text.includes('DIRTY'));
        const dirtyText = s.notepads[0].text;

        // Same file dropped on dirty Notepad -> activates without asking, keeps edits.
        await dragWith(p, frame, row(s, 'a b.txt').grip, s.notepads[0], (x) => x.notepads[0]?.drop);
        await p.waitForTimeout(150);
        s = await state(p, frame);
        assert.equal(s.dialog, null, 'same-file drop asks no question');
        assert.equal(s.notepads[0].text, dirtyText, 'same-file drop keeps dirty text');

        // Dirty answer 1: Cancel -> original dirty text kept.
        await dragWith(p, frame, row(s, 'c.md').grip, s.notepads[0], (x) => x.notepads[0]?.drop);
        s = await shows(p, frame, 'dirty drop dialog (Cancel)', (x) => x.dialog && x.answers.some((b) => /cancel/i.test(b.text)));
        const cancelBtn = s.answers.find((b) => /cancel/i.test(b.text));
        await clickIn(p, cancelBtn.x, cancelBtn.y);
        s = await shows(p, frame, 'dialog closed after Cancel', (x) => !x.dialog);
        assert.equal(s.notepads[0].text, dirtyText, 'Cancel keeps dirty text');

        // Dirty answer 2: Save, but saving fails (file replaced by a directory -> EISDIR) -> error shown, dirty text kept.
        await p.evaluate(() => window.box.exec('rm "/root/docs/a b.txt" && mkdir "/root/docs/a b.txt"'));
        s = await state(p, frame);
        await dragWith(p, frame, row(s, 'c.md').grip, s.notepads[0], (x) => x.notepads[0]?.drop);
        s = await shows(p, frame, 'dirty drop dialog (Save fails)', (x) => x.dialog && x.answers.some((b) => /^save$/i.test(b.text)));
        const saveBtn = s.answers.find((b) => /^save$/i.test(b.text));
        await clickIn(p, saveBtn.x, saveBtn.y);
        s = await shows(p, frame, 'save failed and kept dirty text', (x) => !x.dialog && /could not save/i.test(x.notepads[0]?.note ?? ''));
        assert.equal(s.notepads[0].text, dirtyText, 'Save failure keeps dirty text');
        await p.evaluate(async () => {
          await window.box.exec('rmdir "/root/docs/a b.txt"');
          await window.box.writeFile('/root/docs/a b.txt', 'hello spaces\n');
        });

        // Dirty answer 3: Don't save -> content replaced by c.md.
        s = await state(p, frame);
        await dragWith(p, frame, row(s, 'c.md').grip, s.notepads[0], (x) => x.notepads[0]?.drop);
        s = await shows(p, frame, "dirty drop dialog (Don't save)", (x) => x.dialog && x.answers.some((b) => /don't save/i.test(b.text)));
        const dontBtn = s.answers.find((b) => /don't save/i.test(b.text));
        await clickIn(p, dontBtn.x, dontBtn.y);
        s = await shows(p, frame, "replaced after Don't save", (x) => !x.dialog && x.notepads[0]?.text === '# markdown');

        // Already open in another Notepad -> raises that other Notepad without replacing the target one.
        await p.mouse.dblclick(icon(s, 'note.txt').x, icon(s, 'note.txt').y);
        const np2Win = await until(p, 'second notepad opened', async () => (await windows(p)).find((w) => w.kind === 'notepad' && w.id !== npWin.id));
        await call(p, 'update', np2Win.id, { x: 180, y: 420, width: 320, height: 200 });
        await call(p, 'update', npWin.id, { focused: true });
        await until(p, 'first notepad focused', async () => (await windows(p)).find((w) => w.id === npWin.id)?.focused === true);
        s = await shows(p, frame, 'two notepads ready', (x) => x.notepads.length === 2);
        const np1 = s.notepads.find((n) => n.id === npWin.id);
        await dragWith(p, frame, icon(s, 'note.txt').grip, np1, (x) => x.notepads.find((n) => n.id === npWin.id)?.drop);
        await until(p, 'already-open second notepad raised', async () => (await windows(p)).find((w) => w.id === np2Win.id)?.focused === true);
        assert.equal((await state(p, frame)).notepads.find((n) => n.id === npWin.id)?.text, '# markdown', 'first notepad kept c.md');
        await call(p, 'close', np2Win.id);
        s = await shows(p, frame, 'second notepad closed', (x) => x.notepads.length === 1);

        // Drag onto Launcher Menu item: hover the taskbar launcher button (~500 ms) to open menu, then drop onto Opener!
        await p.evaluate(() => window.box.exec('rm -f /tmp/opener.log'));
        s = await state(p, frame);
        const startFrom = row(s, '中文.txt').grip;
        await p.mouse.move(startFrom.x, startFrom.y);
        await p.mouse.down();
        await p.mouse.move(startFrom.x + 10, startFrom.y + 8, { steps: 2 });
        await p.mouse.move(s.launcher.x, s.launcher.y, { steps: 6 });
        s = await shows(p, frame, 'launcher menu opened by hover', (x) => x.launcher?.open && x.launcherMenu.some((m) => m.text === 'Opener'));
        const termMenu = s.launcherMenu.find((m) => m.text === 'Term');
        await p.mouse.move(termMenu.x, termMenu.y, { steps: 4 });
        await shows(p, frame, 'Term in launcher menu rejected', (x) => !x.launcherMenu.find((m) => m.text === 'Term')?.drop && x.ghost?.noDrop);
        const opMenu = s.launcherMenu.find((m) => m.text === 'Opener');
        await p.mouse.move(opMenu.x, opMenu.y, { steps: 4 });
        await shows(p, frame, 'Opener in launcher menu accepted', (x) => x.launcherMenu.find((m) => m.text === 'Opener')?.drop && x.ghost?.dropOk && x.ghost.tip === 'Open with Opener');
        await p.mouse.up();
        await shows(p, frame, 'drag ended and launcher menu closed', (x) => x.ghost === null && !x.launcher?.open);
        const opWin2 = await until(p, 'Opener launched from menu', async () => (await windows(p)).find((w) => w.appId === 'opener'), 30000);
        await until(p, 'Opener menu received 中文.txt', async () => (await read(p, '/tmp/opener.log')).includes('arg /root/docs/中文.txt'));
        await call(p, 'close', opWin2.id);

        // Trashed file in Recycle Bin cannot be dragged to Notepad or launchers (no-drop).
        s = await state(p, frame);
        await clickIn(p, row(s, 'c.md').grip.x, row(s, 'c.md').grip.y);
        await p.keyboard.press('Delete');
        await shows(p, frame, 'c.md moved to trash', (x) => !x.windows[0]?.rows.some((r) => r.name === 'c.md'));
        await call(p, 'close', fid);
        const binId = await call(p, 'openFiles', '/root/.local/share/Trash/files');
        await call(p, 'update', binId, { x: 600, y: 60, width: 480, height: 340 });
        s = await shows(p, frame, 'Recycle Bin shows trashed c.md', (x) => { const r = x.windows[0]?.rows.find((row) => row.name === 'c.md'); return !!r && r.grip.x > 600 && (x.frames.find((f) => f.id === binId)?.bar?.x ?? 0) > 750; });
        await dragWith(p, frame, row(s, 'c.md').grip, s.notepads[0], (x) => !x.notepads[0]?.drop && x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        await dragWith(p, frame, row(s, 'c.md').grip, icon(s, 'Opener'), (x) => !icon(x, 'Opener').drop && x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        assert.deepEqual((await state(p, frame)).violations, [], 'no CSP violations');
      });
    }

    // 2. Wayland clients (accepting, refusing, frame, Esc, taskbar hover-to-raise for shell & external drags)
    if (!hasPython) {
      skip('shell drag to Wayland clients and taskbar hover-to-raise', 'demo image has no python3 (demo/apps)');
    } else for (const frame of [false, true]) {
      const label = frame ? 'in a frame on another origin' : 'on a page';
      await step(`shell drag to Wayland clients and taskbar hover-to-raise (${label})`, async () => {
        const p = await open('demo/rootfs.h5img');
        await bootDesktop(p, frame, `async (box) => { await box.writeFile('/tmp/wl.py', ${JSON.stringify(WAYLAND_CLIENT_PY)}); }`);
        const reach = !!screenOf(p, frame) && !(frame && browserName === 'firefox');
        if (!reach) {
          skip(`shell drag to Wayland clients (${label})`, "Playwright's Firefox cannot reach into a cross-origin iframe");
          return;
        }
        const launchPy = async (name, args, x, y) => {
          await p.evaluate(([n, a]) => window.g.run(n, '/usr/bin/python3', ['/tmp/wl.py', n, `org.example.${n}`, '260', '160', '2255aa', ...a]), [name, args]);
          await untilOut(p, name, /^mapped$/);
          const w = await until(p, `${name} window`, async () => (await windows(p)).find((item) => item.title === name));
          await call(p, 'update', w.id, { x, y });
          return w.id;
        };
        const takerId = await launchPy('taker', ['--drop'], 140, 70);
        const refuserId = await launchPy('refuser', ['--drop-refuse'], 140, 320);
        const fid = await call(p, 'openFiles', '/root/docs');
        await call(p, 'update', fid, { x: 560, y: 70, width: 520, height: 420 });
        let s = await shows(p, frame, 'windows laid out', (x) => x.canvases.some((c) => c.id === takerId && c.x < 350 && c.y < 260) && x.canvases.some((c) => c.id === refuserId && c.x < 350 && c.y > 320) && x.windows[0]?.rows.length === 6 && (x.frames.find((f) => f.id === fid)?.bar?.x ?? 0) > 750 && (x.windows[0]?.rows[0]?.grip.x ?? 0) > 560);
        const canvasOf = (st, id) => st.canvases.find((c) => c.id === id);
        const frameOf = (st, id) => st.frames.find((f) => f.id === id);

        // A. Single file with spaces -> accepting Wayland client: exact in-box path (not /run/user/0/drop), original untouched.
        await dragWith(
          p,
          frame,
          row(s, 'a b.txt').grip,
          canvasOf(s, takerId),
          (x) => x.ghost?.dropOk && !x.ghost.noDrop && x.ghost.cursor === 'copy' && x.ghost.tip === 'Drop on taker',
        );
        await untilOut(p, 'taker', new RegExp(`^dropped /root/docs/a b\\.txt 13 ${sha('hello spaces\n')}$`));
        assert.doesNotMatch(await out(p, 'taker'), /\/run\/user\/0\/drop\//, 'real in-box path, never Blob-mounted');
        assert.equal(await read(p, '/root/docs/a b.txt'), 'hello spaces\n', 'file stays in place');

        // B. Multiple items (CJK file + folder) -> accepting Wayland client.
        await clickIn(p, row(s, '中文.txt').grip.x, row(s, '中文.txt').grip.y);
        await p.keyboard.down('Control');
        await clickIn(p, row(s, 'sub').grip.x, row(s, 'sub').grip.y);
        await p.keyboard.up('Control');
        s = await shows(p, frame, 'two items selected', (x) => x.windows[0].rows.filter((r) => r.selected).length === 2);
        await dragWith(p, frame, row(s, '中文.txt').grip, canvasOf(s, takerId), (x) => x.ghost?.dropOk && x.ghost.cursor === 'copy');
        await untilOut(p, 'taker', new RegExp(`^dropped /root/docs/中文\\.txt ${Buffer.byteLength('中文内容\n')} ${sha('中文内容\n')}$`));
        await untilOut(p, 'taker', /^dropped \/root\/docs\/sub dir 1$/);

        // C. Drop onto window frame -> no-drop, client gets drag leave and no drop.
        const beforeDrops = (await out(p, 'taker')).split('\n').filter((l) => l === 'drop').length;
        s = await state(p, frame);
        await dragWith(p, frame, row(s, 'c.md').grip, frameOf(s, takerId).bar, (x) => x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        await p.waitForTimeout(150);
        assert.equal((await out(p, 'taker')).split('\n').filter((l) => l === 'drop').length, beforeDrops, 'frame drop sends no drop');

        // D. Escape over accepting client -> drag leave, no drop, pointer re-enters.
        const beforeEsc = (await out(p, 'taker')).length;
        await dragWith(p, frame, row(s, 'c.md').grip, canvasOf(s, takerId), (x) => x.ghost?.dropOk, { escape: true });
        await until(p, 'Escape drag leave then pointer enter', async () => /^drag leave\n([\s\S]*\n)?pointer enter/m.test((await out(p, 'taker')).slice(beforeEsc)));
        assert.equal((await out(p, 'taker')).split('\n').filter((l) => l === 'drop').length, beforeDrops, 'Escape sends no drop');

        // E. Drop onto refusing Wayland client -> no-drop, client hears drag leave and no drop.
        await dragWith(p, frame, row(s, 'c.md').grip, canvasOf(s, refuserId), (x) => x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
        await untilOut(p, 'refuser', /^drag leave$/);
        assert.doesNotMatch(await out(p, 'refuser'), /^drop$/m);

        // F. Taskbar button hover-to-raise (~500 ms) during SHELL drag: minimize taker, drag onto its taskbar button, wait for restore, move up and drop!
        await call(p, 'update', takerId, { state: 'minimized' });
        s = await shows(p, frame, 'taker minimized', (x) => x.panel.find((b) => b.id === takerId)?.minimized === true);
        const taskBtn = s.panel.find((b) => b.id === takerId);
        const dragStart = row(s, 'c.md').grip;
        await p.mouse.move(dragStart.x, dragStart.y);
        await p.mouse.down();
        await p.mouse.move(dragStart.x + 10, dragStart.y + 8, { steps: 2 });
        await p.mouse.move(taskBtn.x, taskBtn.y, { steps: 6 });
        s = await shows(p, frame, 'taker restored and raised by taskbar hover', (x) => x.panel.find((b) => b.id === takerId)?.minimized === false && x.canvases.some((c) => c.id === takerId));
        await p.mouse.move(canvasOf(s, takerId).x, canvasOf(s, takerId).y, { steps: 6 });
        await shows(p, frame, 'taker accepts after raise', (x) => x.ghost?.dropOk && x.ghost.cursor === 'copy');
        await p.mouse.up();
        await shows(p, frame, 'drag ended', (x) => x.ghost === null);
        await untilOut(p, 'taker', new RegExp(`^dropped /root/docs/c\\.md 10 ${sha('# markdown')}$`));

        // G. Taskbar button hover-to-raise (~500 ms) during EXTERNAL drag!
        await call(p, 'update', takerId, { state: 'minimized' });
        s = await shows(p, frame, 'taker minimized for external hover', (x) => x.panel.find((b) => b.id === takerId)?.minimized === true);
        const extTask = s.panel.find((b) => b.id === takerId);
        if (chromium) {
          const cdp = await p.context().newCDPSession(p);
          const data = { items: [], files: [extFile], dragOperationsMask: 1 };
          await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: extTask.x, y: extTask.y, data });
          for (let i = 0; i < 7; i++) {
            await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: extTask.x, y: extTask.y, data });
            await p.waitForTimeout(100);
          }
          await cdp.send('Input.dispatchDragEvent', { type: 'dragCancel', x: extTask.x, y: extTask.y, data });
          await cdp.detach();
        } else {
          await screenOf(p, frame).evaluate(hoverExternalOnTask, { id: takerId, ms: 700 });
        }
        await shows(p, frame, 'taker raised by external drag hover on taskbar', (x) => x.panel.find((b) => b.id === takerId)?.minimized === false && x.panel.find((b) => b.id === takerId)?.pressed === true);
        assert.deepEqual((await state(p, frame)).violations, [], 'no CSP violations');
      });
    }

    // 3. Existing real Wayland clients: foot, sdl3-demo, wl-client (on a page, when present in demo/apps)
    if (hasFoot || hasSdl || hasWlClient) {
      await step('existing programs receive shell drops (foot, sdl3-demo) and non-DnD client (wl-client) ignores cleanly', async () => {
        const progs = ['busybox', ...(hasFoot ? ['foot'] : []), ...(hasSdl ? ['sdl3-demo'] : []), ...(hasWlClient ? ['wl-client'] : [])];
        const { image: APPS_IMAGE, cleanup: cleanupApps } = await linkCachedImage(root, 'dnd-real-apps', { programs: progs, appsDir });
        try {
          const p = await open(APPS_IMAGE);
          await bootDesktop(p, false);
          const fid = await call(p, 'openFiles', '/root/docs');
          await call(p, 'update', fid, { x: 560, y: 70, width: 520, height: 420 });
          let s = await shows(p, false, 'file window ready', (x) => x.windows[0]?.rows.length === 6 && (x.frames.find((f) => f.id === fid)?.bar?.x ?? 0) > 750 && (x.windows[0]?.rows[0]?.grip.x ?? 0) > 560);

          if (hasSdl) {
            await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['260', '160', '00ffff']));
            await untilOut(p, 'sdl', /^presented /);
            const sdlWin = await until(p, 'sdl3-demo window', async () => (await windows(p)).find((w) => w.title === 'sdl3-demo'));
            await call(p, 'update', sdlWin.id, { x: 140, y: 70 });
            s = await shows(p, false, 'sdl canvas placed', (x) => x.canvases.some((c) => c.id === sdlWin.id && c.x < 350 && c.y < 240));
            await dragWith(p, false, row(s, 'a b.txt').grip, s.canvases.find((c) => c.id === sdlWin.id), (x) => x.ghost?.dropOk && x.ghost.cursor === 'copy');
            await untilOut(p, 'sdl', /^drop complete$/);
            const body = Buffer.from('hello spaces\n');
            assert.match(await out(p, 'sdl'), new RegExp(`^drop file /root/docs/a b\\.txt ${body.byteLength} ${crc32(body).toString(16).padStart(8, '0')}$`, 'm'));
            await call(p, 'close', sdlWin.id);
            await untilOut(p, 'sdl', /^quit$/);
          }

          if (hasFoot) {
            await p.evaluate(() => window.g.run('foot', '/usr/bin/foot', ['--', '/bin/sh', '-c', 'IFS= read -r line; printf "%s" "$line" > /tmp/foot-drop; eval "printf \\"%s\\" $line" > /tmp/foot-eval'], { HOME: '/root', TERM: 'xterm-256color' }));
            const footWin = await until(p, 'foot window', async () => (await windows(p)).find((w) => w.appId === 'foot'), 30000);
            await call(p, 'update', footWin.id, { x: 140, y: 70, width: 380, height: 220 });
            s = await shows(p, false, 'foot canvas resized', (x) => x.canvases.some((c) => c.id === footWin.id && c.x < 400 && c.y < 240));
            const footCanvas = s.canvases.find((c) => c.id === footWin.id);
            await dragWith(p, false, row(s, 'a b.txt').grip, footCanvas, (x) => x.ghost?.dropOk && x.ghost.cursor === 'copy');
            // Focus foot and hit Enter so `read` finishes with what foot pasted into the PTY.
            await clickIn(p, footCanvas.x, footCanvas.y);
            await p.keyboard.press('Enter');
            const raw = await until(p, 'foot wrote /tmp/foot-drop', async () => {
              const text = await read(p, '/tmp/foot-drop');
              return text.length ? text : null;
            });
            const decoded = await until(p, 'foot wrote /tmp/foot-eval', async () => {
              const text = await read(p, '/tmp/foot-eval');
              return text.length ? text : null;
            });
            console.log(`  foot pasted raw=${JSON.stringify(raw)} decoded=${JSON.stringify(decoded)}`);
            assert.equal(decoded, '/root/docs/a b.txt', `foot pasted the dropped path (raw: ${JSON.stringify(raw)})`);
          }

          if (hasWlClient) {
            // wl-client.c does not handle wl_data_device DnD (device_enter/drop are stubs): drag is rejected cleanly without errors.
            await p.evaluate(() => window.g.run('wlc', '/usr/bin/wl-client', ['wl-client', 'org.example.c', '240', '140', '4488cc', '--paste']));
            await untilOut(p, 'wlc', /^mapped$/);
            const wlcWin = await until(p, 'wl-client window', async () => (await windows(p)).find((w) => w.title === 'wl-client'));
            await call(p, 'update', wlcWin.id, { x: 140, y: 340 });
            s = await shows(p, false, 'wl-client canvas placed', (x) => x.canvases.some((c) => c.id === wlcWin.id && c.x < 350 && c.y > 300));
            await dragWith(p, false, row(s, 'c.md').grip, s.canvases.find((c) => c.id === wlcWin.id), (x) => x.ghost?.noDrop && x.ghost.cursor === 'no-drop');
            await call(p, 'close', wlcWin.id);
            await untilOut(p, 'wlc', /^close$/);
          }
        } finally {
          cleanupApps();
        }
      });
    }

    // 4. PdfCraft (winit 0.30 Wayland DnD): drag a PDF from a file window AND from outside the box onto PdfCraft's window.
    if (!hasPdfCraft) {
      skip('shell and external drag of a PDF onto PdfCraft', 'demo/apps needs pdfcraft.wasm');
    } else {
      let pdfBrowser = browser;
      const gl = await hasWorkerGl(page);
      if (!gl && browserName === 'firefox') {
        extraFirefox = await firefoxWithGl();
        pdfBrowser = extraFirefox.browser;
      }
      if (!gl && browserName !== 'firefox') {
        skip('shell and external drag of a PDF onto PdfCraft', 'browser has no worker WebGL 2 for PdfCraft');
      } else {
        const { image: PDF_IMAGE, cleanup: cleanupPdf } = await linkCachedImage(root, 'dnd-pdfcraft', {
          appsDir,
          programs: [PDFCRAFT, PDFCRAFT_CLI],
        });
        const extPdfBytes = makeChinesePdf([['外部拖入', '盒外PDF验证']]);
        const extPdfPath = path.join(tmpDir, 'ext-drop.pdf');
        fs.writeFileSync(extPdfPath, extPdfBytes);
        const firstPdfBytes = Array.from(makeChinesePdf([['初始文档', '首页']]));
        const dropPdfBytes = Array.from(makeChinesePdf([['拖放文档', '盒内拖放验证']]));
        const runCtl = (p, args) => p.evaluate(([a, env]) => window.box.exec(['/usr/bin/pdfcraft', 'ctl', ...a], { env, timeoutMs: 30000 }), [args, PDFCRAFT_ENV]);
        try {
          for (const frame of [false, true]) {
            const label = frame ? 'in a frame on another origin' : 'on a page';
            await step(`shell and external drag of a PDF onto PdfCraft opens it (${label})`, async () => {
              if (frame && browserName === 'firefox') {
                skip(`PdfCraft drag (${label})`, "Playwright's Firefox cannot reach into a cross-origin iframe");
                return;
              }
              const p = await open(PDF_IMAGE, pdfBrowser, 'zh-CN');
              await bootDesktop(p, frame, null, 'zh-CN');
              await p.evaluate(
                async ([b1, b2]) => {
                  await window.box.writeFile('/root/docs/first.pdf', new Uint8Array(b1));
                  await window.box.writeFile('/root/docs/dropped doc.pdf', new Uint8Array(b2));
                },
                [firstPdfBytes, dropPdfBytes],
              );
              const pid = await call(p, 'launch', 'pdfcraft.desktop', { files: ['/root/docs/first.pdf'], env: { LANG: PDFCRAFT_ENV.LANG } });
              const pdfWin = await until(
                p,
                'PdfCraft painted first.pdf',
                async () => {
                  const w = (await windows(p)).find((x) => x.pid === pid && x.title === 'first.pdf — PDF');
                  if (!w) return null;
                  const ok = await p.evaluate(async ([id, pid]) => {
                    if (!(await window.box.exists(`/run/user/0/pdfcraft/control-${pid}.sock`))) return false;
                    const png = await window.box.display.screenshot({ window: id });
                    return (png?.length ?? 0) > 2000;
                  }, [w.id, pid]);
                  return ok ? w : null;
                },
                90000,
              );
              const fid = await call(p, 'openFiles', '/root/docs');
              await call(p, 'update', fid, { x: 640, y: 60, width: 460, height: 420 });
              let s = await shows(
                p,
                frame,
                'PdfCraft canvas and file window ready',
                (x) => { const r = x.windows[0]?.rows.find((row) => row.name === 'dropped doc.pdf'); return x.canvases.some((c) => c.id === pdfWin.id) && !!r && r.grip.x > 640 && (x.frames.find((f) => f.id === fid)?.bar?.x ?? 0) > 800; },
                30000,
              );
              // PdfCraft opens maximized across the work area; (300, 360) is squarely on its exposed canvas left of the file window.
              const pdfTarget = { x: 300, y: 360 };

              // A. Shell drag of a PDF with a space in its name onto PdfCraft's window -> opens it.
              await dragWith(p, frame, row(s, 'dropped doc.pdf').grip, pdfTarget, (x) => x.ghost?.dropOk && !x.ghost.noDrop && x.ghost.cursor === 'copy');
              await until(
                p,
                'PdfCraft window title switches to dropped doc.pdf',
                async () => (await windows(p)).find((x) => x.id === pdfWin.id)?.title === 'dropped doc.pdf — PDF',
                30000,
              );
              const st1 = await runCtl(p, ['--pid', String(pid), 'ui.state']);
              assert.equal(st1.exitCode, 0, JSON.stringify(st1));
              const state1 = JSON.parse(st1.stdout).result;
              assert.ok(state1.documents?.some((d) => String(d.path ?? d.title ?? '').includes('dropped doc.pdf')), st1.stdout);
              assert.equal(await p.evaluate(() => window.box.exists('/root/docs/dropped doc.pdf')), true, 'dropped PDF stays untouched in place');

              // B. External drag of a PDF from outside the box onto PdfCraft's window -> requires winit-0.30-wayland-dnd.patch.
              // Also verifies DropVeil lights up during external hover (placeholder HoveredFile) and clears on leave before dropping.
              const hasPdfDropPatch = fs.readFileSync(path.join(appsDir, 'pdfcraft.wasm')).includes('Failed to receive a dropped file list');
              if (hasPdfDropPatch) {
                // Wait for PdfCraft's canvas to settle after opening dropped doc.pdf before capturing the baseline.
                let baseline = await p.evaluate(sampleWindowRgb, pdfWin.id);
                await until(
                  p,
                  'PdfCraft canvas settles before external drag',
                  async () => {
                    await p.waitForTimeout(250);
                    const next = await p.evaluate(sampleWindowRgb, pdfWin.id);
                    const diff = rgbDiffRatio(baseline, next);
                    baseline = next;
                    return diff < 0.02;
                  },
                  10000,
                );
                let hoverDiff = 0;
                let leaveDiff = 1;
                if (chromium) {
                  const cdp = await p.context().newCDPSession(p);
                  const data = { items: [], files: [extPdfPath], dragOperationsMask: 1 };
                  try {
                    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: pdfTarget.x, y: pdfTarget.y, data });
                    await until(
                      p,
                      'PdfCraft DropVeil lights up during external hover',
                      async () => {
                        await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: pdfTarget.x, y: pdfTarget.y, data });
                        await p.waitForTimeout(150);
                        hoverDiff = rgbDiffRatio(baseline, await p.evaluate(sampleWindowRgb, pdfWin.id));
                        return hoverDiff >= 0.2;
                      },
                      10000,
                    );
                    // Move the drag onto the open file window (640..1100, 60..480) so page-drop.ts sends dragleave to the compositor.
                    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: 800, y: 200, data });
                    await until(
                      p,
                      'PdfCraft DropVeil clears after external drag leaves',
                      async () => {
                        await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: 800, y: 200, data });
                        await p.waitForTimeout(150);
                        leaveDiff = rgbDiffRatio(baseline, await p.evaluate(sampleWindowRgb, pdfWin.id));
                        return leaveDiff < 0.05;
                      },
                      10000,
                    );
                    for (let i = 0; i < 6; i++) {
                      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: pdfTarget.x, y: pdfTarget.y, data });
                      await p.waitForTimeout(100);
                    }
                    await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: pdfTarget.x, y: pdfTarget.y, data });
                  } finally {
                    await cdp.detach();
                  }
                } else {
                  const extArg = { x: pdfTarget.x, y: pdfTarget.y, name: 'ext-drop.pdf', bytes: Array.from(extPdfBytes) };
                  await screenOf(p, frame).evaluate(driveExternalFile, { phase: 'enter', ...extArg });
                  await until(
                    p,
                    'PdfCraft DropVeil lights up during external hover',
                    async () => {
                      await screenOf(p, frame).evaluate(driveExternalFile, { phase: 'over' });
                      await p.waitForTimeout(150);
                      hoverDiff = rgbDiffRatio(baseline, await p.evaluate(sampleWindowRgb, pdfWin.id));
                      return hoverDiff >= 0.2;
                    },
                    10000,
                  );
                  await screenOf(p, frame).evaluate(driveExternalFile, { phase: 'leave' });
                  await until(
                    p,
                    'PdfCraft DropVeil clears after external drag leaves',
                    async () => {
                      leaveDiff = rgbDiffRatio(baseline, await p.evaluate(sampleWindowRgb, pdfWin.id));
                      return leaveDiff < 0.05;
                    },
                    10000,
                  );
                  await screenOf(p, frame).evaluate(driveExternalFile, { phase: 'enter', ...extArg });
                  for (let i = 0; i < 6; i++) {
                    await screenOf(p, frame).evaluate(driveExternalFile, { phase: 'over' });
                    await p.waitForTimeout(100);
                  }
                  await screenOf(p, frame).evaluate(driveExternalFile, { phase: 'drop' });
                }
                assert.ok(hoverDiff >= 0.2, `expected DropVeil hover diff >= 0.20, got ${hoverDiff.toFixed(3)}`);
                assert.ok(leaveDiff < 0.05, `expected DropVeil clear diff < 0.05, got ${leaveDiff.toFixed(3)}`);
                console.log(`  PdfCraft DropVeil (${label}): hoverDiff=${(hoverDiff * 100).toFixed(1)}%, leaveDiff=${(leaveDiff * 100).toFixed(1)}%`);
                await until(
                  p,
                  'PdfCraft window title switches to ext-drop.pdf',
                  async () => (await windows(p)).find((x) => x.id === pdfWin.id)?.title === 'ext-drop.pdf — PDF',
                  30000,
                );
                const st2 = await runCtl(p, ['--pid', String(pid), 'ui.state']);
                assert.equal(st2.exitCode, 0, JSON.stringify(st2));
                assert.ok(JSON.parse(st2.stdout).result.documents?.some((d) => String(d.path ?? d.title ?? '').includes('ext-drop.pdf')), st2.stdout);
              } else {
                skip(`external drag of a PDF onto PdfCraft (${label})`, 'demo/apps/pdfcraft.wasm has no post-drop winit patch');
              }

              const quit = await runCtl(p, ['--pid', String(pid), 'ui.quit']);
              assert.equal(quit.exitCode, 0, JSON.stringify(quit));
              await until(p, 'PdfCraft exits cleanly', async () => !(await p.evaluate(() => window.box.processes())).some((proc) => proc.pid === pid), 30000);
              assert.deepEqual((await state(p, frame)).violations, [], 'no CSP violations');
            });
          }
        } finally {
          cleanupPdf();
        }
      }
    }
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    cleanupImage();
  }
}
