// In-box pywebview & desktop web-app packaging acceptance (docs/browser.md, Stage 2):
// - Unmodified pywebview 6.2.1 example (counter + js_api reading/writing box files + desktop modal
//   file chooser Save/Open + dynamic title/resize + screenshot compositing), installed as a
//   SingleMainWindow=true .desktop icon on the desktop:
//     * Double-click desktop icon -> starts Python backend, waits until local HTTP is ready,
//       opens a chromeless desktop window (no address bar, no tabs, kind === 'web', pid > 0,
//       app === 'counter.desktop', taskbar icon).
//     * Interact inside the real browser iframe: click Increment -> window.pywebview.api.increment()
//       updates DOM and writes ~/counter-state.txt inside the box.
//     * Trigger Save/Open file dialogs -> desktop modal File Chooser (.fwin.pick) opens over the
//       app window; accepting writes/reads the chosen box file and returns the path to Python.
//     * Rename & resize via pywebview API + box.display.screenshot() composites the app DOM.
//     * Minimize and click desktop icon again -> SingleMainWindow raises existing window without
//       spawning a second backend process.
//     * Close window -> closing/closed events fire and the Python backend exits cleanly.
// - Cross-site frame mode: same pywebview desktop app flow across the isolated frame origin.
// - Generic desktop web-app runner (h5box-webapp): .desktop icon launches httpd, waits for port
//   readiness, opens chromeless window, re-clicking raises existing window, closing stops httpd.
// - Security gate: page mode without web.links refuses opening app windows with EACCES.

import fs from 'node:fs';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { fixtureDir } from '../../../tools/nodejs/fetch-fixtures.mjs';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pressesReach } from '../frame-focus.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const within = (ms, what, promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: timed out after ${ms} ms`)), ms))]);

const COUNTER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1e40af"/><text x="32" y="42" text-anchor="middle" font-family="sans-serif" font-size="30" font-weight="bold" fill="#fff">42</text></svg>\n`;

const NOTE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0f766e"/><text x="32" y="42" text-anchor="middle" font-family="sans-serif" font-size="28" font-weight="bold" fill="#fff">W</text></svg>\n`;

/**
 * Unmodified pywebview desktop example — zero h5box-specific code.
 * Runs identically on Linux/macOS/Windows via `pip install pywebview && python3 app.py`.
 */
const COUNTER_APP_PY = `import os
import webview

STATE_FILE = os.path.expanduser('~/counter-state.txt')
HOME_DIR = os.path.expanduser('~')

HTML = """<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Counter App</title>
<style>
  html, body { margin: 0; padding: 0; font-family: system-ui, sans-serif; background: #f8fafc; color: #0f172a; }
  header { background: #1e40af; color: #fff; padding: 14px 18px; font-weight: 700; font-size: 16px; }
  main { padding: 16px 18px; }
  #count { font-size: 28px; font-weight: 700; margin: 0 0 12px; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  button { padding: 7px 12px; border: 0; border-radius: 6px; background: #2563eb; color: #fff; cursor: pointer; font-size: 13px; }
  #status { font-size: 13px; color: #334155; }
</style>
</head>
<body>
  <header>pywebview Counter</header>
  <main>
    <div id="count">Count: 0</div>
    <div class="row">
      <button id="inc">Increment</button>
      <button id="save">Save Note</button>
      <button id="open">Open Note</button>
      <button id="rename">Rename &amp; Resize</button>
    </div>
    <div id="status">waiting for pywebview...</div>
  </main>
  <script>
    function setStatus(s) { document.getElementById('status').textContent = s; }
    function ready() {
      setStatus('ready');
      document.getElementById('inc').addEventListener('click', async () => {
        const res = await window.pywebview.api.increment();
        document.getElementById('count').textContent = 'Count: ' + res.count;
        setStatus('wrote:' + res.path);
      });
      document.getElementById('save').addEventListener('click', async () => {
        const res = await window.pywebview.api.save_note();
        setStatus(res.saved ? 'saved:' + res.saved : 'save-cancelled');
      });
      document.getElementById('open').addEventListener('click', async () => {
        const res = await window.pywebview.api.open_note();
        setStatus(res.content !== null ? 'loaded:' + res.content.trim() : 'open-cancelled');
      });
      document.getElementById('rename').addEventListener('click', async () => {
        const res = await window.pywebview.api.rename_and_resize();
        setStatus('resized:' + res.title);
      });
    }
    if (window.pywebview && window.pywebview.api) ready();
    else window.addEventListener('pywebviewready', ready);
  </script>
</body>
</html>
"""

class CounterApi:
    def __init__(self):
        self.count = 0
        self._window = None

    def increment(self):
        self.count += 1
        with open(STATE_FILE, 'w', encoding='utf-8') as f:
            f.write(f'{self.count}\\n')
        return {'count': self.count, 'path': STATE_FILE}

    def save_note(self):
        chosen = self._window.create_file_dialog(
            webview.FileDialog.SAVE,
            directory=HOME_DIR,
            save_filename='counter-note.txt',
            file_types=('Text files (*.txt)',),
        )
        if not chosen:
            return {'saved': None}
        target = chosen[0] if isinstance(chosen, (list, tuple)) else chosen
        with open(target, 'w', encoding='utf-8') as f:
            f.write(f'count={self.count}\\n')
        return {'saved': target}

    def open_note(self):
        chosen = self._window.create_file_dialog(
            webview.FileDialog.OPEN,
            directory=HOME_DIR,
            file_types=('Text files (*.txt)',),
        )
        if not chosen:
            return {'path': None, 'content': None}
        target = chosen[0] if isinstance(chosen, (list, tuple)) else chosen
        with open(target, 'r', encoding='utf-8') as f:
            return {'path': target, 'content': f.read()}

    def rename_and_resize(self):
        title = f'Counter App ({self.count})'
        self._window.set_title(title)
        self._window.resize(560, 420)
        return {'title': title}

if __name__ == '__main__':
    api = CounterApi()
    win = webview.create_window('Counter App', html=HTML, js_api=api, width=520, height=380)
    api._window = win
    webview.start()
`;

const COUNTER_DESKTOP = `[Desktop Entry]
Type=Application
Name=Counter App
Comment=Unmodified pywebview counter example
Exec=python3 /opt/counter-app/app.py
Icon=counter
SingleMainWindow=true
`;

const WEBAPP_DESKTOP = `[Desktop Entry]
Type=Application
Name=Static Note
Comment=Generic h5box-webapp example
Exec=h5box-webapp --url http://127.0.0.1:18881/ --title "Static Note" --width 520 --height 360 -- /bin/toolbox httpd -p 18881 /srv/note
Icon=note
SingleMainWindow=true
`;

function collectDir(rootDir, destPrefix) {
  const files = [];
  const links = [];
  for (const e of fs.readdirSync(rootDir, { recursive: true, withFileTypes: true })) {
    const rel = path.relative(rootDir, path.join(e.parentPath, e.name));
    if (e.isSymbolicLink()) links.push({ path: `${destPrefix}/${rel}`, target: fs.readlinkSync(path.join(rootDir, rel)) });
    else if (e.isFile()) {
      files.push({ path: `${destPrefix}/${rel}`, url: urlPath(`/${rel}`), mode: fs.statSync(path.join(rootDir, rel)).mode & 0o777 });
    }
  }
  return { files, links };
}

/** In page/frame document: inspects desktop icons, app windows, frames, taskbar, and file pickers. */
function inspectDesktop() {
  const host = document.querySelector('#screen > div') ?? [...document.body.children].find((el) => el.shadowRoot);
  const root = host?.shadowRoot;
  if (!root) return null;
  const mid = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height };
  };
  return {
    icons: [...root.querySelectorAll('.desk .icon')].map((b) => ({
      name: b.querySelector('span')?.textContent ?? b.textContent ?? '',
      starting: b.classList.contains('starting'),
      ...mid(b),
    })),
    tasks: [...root.querySelectorAll('.panel .tasks button')].map((b) => ({
      text: b.textContent ?? '',
      hasIcon: !!b.querySelector('img'),
      pressed: b.getAttribute('aria-pressed'),
      ...mid(b),
    })),
    browserChrome: !!root.querySelector('.br, .bw-bar, .bw-tabs'),
    webIframes: [...root.querySelectorAll('.web > iframe')].map((f) => ({ src: f.src, title: f.title, ...mid(f) })),
    frames: [...root.querySelectorAll('.frame')].map((f) => ({
      window: Number(f.dataset.window),
      title: f.querySelector('.bar .title')?.textContent ?? '',
      close: mid(f.querySelector('.close')),
      rect: mid(f),
    })),
    pickers: [...root.querySelectorAll('.fwin.pick')].map((p) => {
      const name = p.querySelector('.fp-foot input');
      const [accept, cancel] = p.querySelectorAll('.fp-buttons button');
      const acceptBox = mid(accept);
      const cancelBox = mid(cancel);
      return {
        window: Number(name?.id.slice('fp-name-'.length) || 0),
        name: name?.value ?? '',
        rows: [...p.querySelectorAll('.fv .icon')].map((b) => ({ name: b.querySelector('span')?.textContent ?? '', ...mid(b) })),
        accept: acceptBox ? { text: accept.textContent, disabled: accept.disabled, ...acceptBox } : null,
        cancel: cancelBox ? { text: cancel.textContent, ...cancelBox } : null,
      };
    }),
    scripts: performance
      .getEntriesByType('resource')
      .map((e) => e.name.split('/').pop().split('?')[0])
      .filter((n) => /^(browser\.host|webwin|desktop\.browser)\.js$/.test(n)),
  };
}

/** Samples blue-header pixels inside `rect` of a PNG screenshot. */
async function sampleBlueHeader(p, pngBytes, rect) {
  return p.evaluate(
    async ([arr, r]) => {
      const bmp = await createImageBitmap(new Blob([new Uint8Array(arr)], { type: 'image/png' }));
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const x0 = Math.max(0, Math.floor(r.x));
      const y0 = Math.max(0, Math.floor(r.y));
      const x1 = Math.min(c.width, Math.floor(r.x + r.width));
      const y1 = Math.min(c.height, Math.floor(r.y + r.height));
      const data = ctx.getImageData(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)).data;
      let blue = 0;
      for (let i = 0; i < data.length; i += 16) {
        const R = data[i], G = data[i + 1], B = data[i + 2];
        // #1e40af header -> R~30, G~64, B~175
        if (B > 130 && R < 80 && G < 105) blue++;
      }
      return { width: c.width, height: c.height, blue };
    },
    [[...pngBytes], rect],
  );
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const pyOk = fs.existsSync(path.join(appsDir, 'python3.wasm')) && fs.existsSync(path.join(appsDir, 'python3-lib.tar.gz')) && fs.existsSync(path.join(appsDir, 'busybox.wasm'));
  const pwvFixture = fixtureDir('pywebview');
  if (!pyOk) {
    skip('pywebview desktop apps', 'demo/apps lacks python3.wasm, python3-lib.tar.gz, or busybox.wasm');
    return;
  }
  if (!pwvFixture) {
    skip('pywebview desktop apps', 'pywebview fixture missing (run: node tools/nodejs/fetch-fixtures.mjs pywebview)');
    return;
  }
  if (browserName === 'webkit') {
    skip('pywebview desktop apps', 'Stage 2 browser acceptance targets Chromium (and Firefox page mode)');
    return;
  }

  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'pywebview', {
    appsDir,
    programs: ['busybox', 'python3'],
    fontCache: false,
  });
  const srv = await serveEmbedders(root);
  const frameUrl = `http://localhost:${srv.port}/dist/frame.html`;
  const browser = page.context().browser();
  const siteRoot = path.join(pwvFixture, 'site-packages');
  const servedSite = await serveHostFiles((p) => path.join(siteRoot, p));
  const siteEntries = collectDir(siteRoot, '/usr/lib/python3.14/site-packages');

  const bootEnv = async ({ useFrame = false, allowLinks = true } = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1120, height: 760 }, locale: 'en-US' });
    try {
      const p = await ctx.newPage();
      p.on('pageerror', (e) => console.log(`    [pywebview pageerror] ${e}`));
      await p.goto(srv.pageAt());
      const screenOf = () => (useFrame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
      if (useFrame && browserName !== 'firefox') pressesReach(p, screenOf);
      await p.evaluate(
        async ([img, fUrl, links]) => {
          const { boot } = await import('/dist/h5box.js');
          document.body.style.margin = '0';
          const el = document.createElement('div');
          el.id = 'screen';
          el.style.cssText = 'position:fixed;left:0;top:0;width:1100px;height:720px;';
          document.body.append(el);
          const movable = typeof Element.prototype.moveBefore === 'function';
          const opts = fUrl
            ? { frame: movable ? fUrl : { url: fUrl, parent: el }, rootfs: new URL(`/${img}`, fUrl).href }
            : { rootfs: `/${img}` };
          window.box = await boot(opts);
          await window.box.enablePortals(fUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
          await window.box.display.enable();
          const attachOpts = { desktop: true };
          if (!fUrl && links) attachOpts.web = { links: () => true };
          await window.box.display.attach(el, attachOpts);
        },
        [IMAGE, useFrame ? frameUrl : null, allowLinks],
      );
      await p.evaluate(fillBox, { box: 'box', origin: servedSite.origin, ...siteEntries });
      // Install unmodified pywebview app + desktop entry + h5box-webapp static app.
      await p.evaluate(
        async ([appPy, counterDesktop, counterSvg, webappDesktop, noteSvg]) => {
          const b = window.box;
          await b.writeFile('/opt/counter-app/app.py', appPy, { mode: 0o755 });
          await b.writeFile('/usr/share/applications/counter.desktop', counterDesktop);
          await b.writeFile('/usr/share/applications/static-note.desktop', webappDesktop);
          await b.writeFile('/usr/share/icons/hicolor/scalable/apps/counter.svg', counterSvg);
          await b.writeFile('/usr/share/icons/hicolor/scalable/apps/note.svg', noteSvg);
          await b.createDirectory('/root/Desktop', { recursive: true });
          await b.symlink('/usr/share/applications/counter.desktop', '/root/Desktop/counter.desktop');
          await b.symlink('/usr/share/applications/static-note.desktop', '/root/Desktop/static-note.desktop');
          await b.writeFile(
            '/srv/note/index.html',
            '<!doctype html><html><head><meta charset="utf-8"><title>Static Note</title></head><body><h1 id="note-h1">Hello from h5box-webapp</h1></body></html>\n',
          );
        },
        [COUNTER_APP_PY, COUNTER_DESKTOP, COUNTER_SVG, WEBAPP_DESKTOP, NOTE_SVG],
      );
      return { ctx, p, screenOf };
    } catch (err) {
      await ctx.close();
      throw err;
    }
  };

  const waitUntil = async (fn, what, ms = 30000) => {
    const end = performance.now() + ms;
    let last;
    while (performance.now() < end) {
      last = await fn();
      if (last) return last;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error(`${what}: timed out (last=${JSON.stringify(last)?.slice(0, 600)})`);
  };

  const findAppFrame = (p) =>
    p.frames().find((f) => f !== p.mainFrame() && f.url().includes('__h5box_html__'));

  const clickAt = async (p, useFrame, pt) => {
    if (useFrame) await clickIn(p, pt.x, pt.y);
    else await p.mouse.click(pt.x, pt.y);
  };

  const dblClickAt = async (p, useFrame, pt) => {
    if (useFrame) {
      await clickIn(p, pt.x, pt.y);
      await p.waitForTimeout(40);
      await clickIn(p, pt.x, pt.y);
    } else {
      await p.mouse.dblclick(pt.x, pt.y);
    }
  };

  const runCounterAcceptance = async ({ useFrame, label }) => {
    const { ctx, p, screenOf } = await bootEnv({ useFrame, allowLinks: true });
    try {
      // Wait for desktop icon "Counter App" to appear; browser.host.js must not be loaded yet.
      const before = await waitUntil(
        async () => {
          const s = await screenOf().evaluate(inspectDesktop);
          return s?.icons.some((i) => i.name === 'Counter App') ? s : null;
        },
        `${label}: Counter App desktop icon`,
      );
      assert(!before.scripts.includes('browser.host.js'), `${label}: browser.host.js should stay lazy before opening app`);
      const icon = before.icons.find((i) => i.name === 'Counter App');

      // 1. Launch from desktop icon (double-click).
      await dblClickAt(p, useFrame, icon);

      // Wait for chromeless pywebview window to appear with correct app attribution and pid.
      const win = await waitUntil(
        async () => {
          const ws = await p.evaluate(() => window.box.display.windows());
          return ws.find((w) => w.app === 'counter.desktop') ?? null;
        },
        `${label}: counter.desktop window open`,
        45000,
      );
      assert(win.kind === 'web', `${label}: expected kind=web, got ${win.kind}`);
      assert(win.pid > 0, `${label}: expected pid > 0, got ${win.pid}`);
      assert(win.title === 'Counter App', `${label}: expected title "Counter App", got ${win.title}`);

      const openedUi = await waitUntil(
        async () => {
          const s = await screenOf().evaluate(inspectDesktop);
          return s?.tasks.some((t) => t.text.includes('Counter App') && t.hasIcon) ? s : null;
        },
        `${label}: taskbar shows Counter App with icon`,
        10000,
      );
      assert(!openedUi.browserChrome, `${label}: app window must have no browser address bar or tabs`);

      // Wait for window.pywebview to finish injecting inside the app iframe.
      const appFrame = await waitUntil(() => findAppFrame(p), `${label}: pywebview iframe`, 30000);
      await waitUntil(
        async () => {
          const txt = await appFrame.locator('#status').textContent().catch(() => '');
          return txt === 'ready' ? txt : null;
        },
        `${label}: pywebviewready status`,
        30000,
      );

      // 2. Click Increment twice -> js_api writes ~/counter-state.txt in the box.
      await appFrame.locator('#inc').click();
      await waitUntil(async () => (await appFrame.locator('#count').textContent()) === 'Count: 1', `${label}: Count 1`);
      await appFrame.locator('#inc').click();
      await waitUntil(async () => (await appFrame.locator('#count').textContent()) === 'Count: 2', `${label}: Count 2`);
      const stateFile = await p.evaluate(() => window.box.readFile('/root/counter-state.txt', 'utf-8'));
      assert(stateFile.trim() === '2', `${label}: expected /root/counter-state.txt == "2", got ${JSON.stringify(stateFile)}`);

      // 3. Trigger Save Note -> desktop modal file chooser opens -> accept saves /root/counter-note.txt.
      await appFrame.locator('#save').click();
      const savePicker = await waitUntil(
        async () => {
          const s = await screenOf().evaluate(inspectDesktop);
          return s?.pickers.find((pk) => pk.name === 'counter-note.txt') ?? null;
        },
        `${label}: Save file chooser`,
        20000,
      );
      assert(savePicker.accept && !savePicker.accept.disabled, `${label}: Save accept button enabled`);
      await clickAt(p, useFrame, savePicker.accept);
      await waitUntil(
        async () => {
          const txt = await appFrame.locator('#status').textContent().catch(() => '');
          return txt === 'saved:/root/counter-note.txt' ? txt : null;
        },
        `${label}: saved note status`,
        20000,
      );
      const savedNote = await p.evaluate(() => window.box.readFile('/root/counter-note.txt', 'utf-8'));
      assert(savedNote.trim() === 'count=2', `${label}: expected counter-note.txt == "count=2", got ${JSON.stringify(savedNote)}`);

      // 4. Trigger Open Note -> desktop modal file chooser -> select counter-note.txt -> read back.
      await appFrame.locator('#open').click();
      const openPicker = await waitUntil(
        async () => {
          const s = await screenOf().evaluate(inspectDesktop);
          const pk = s?.pickers[0];
          return pk && pk.rows.some((r) => r.name === 'counter-note.txt') ? pk : null;
        },
        `${label}: Open file chooser listing counter-note.txt`,
        20000,
      );
      const row = openPicker.rows.find((r) => r.name === 'counter-note.txt');
      await clickAt(p, useFrame, row);
      const openReady = await waitUntil(
        async () => {
          const s = await screenOf().evaluate(inspectDesktop);
          const pk = s?.pickers[0];
          return pk?.accept && !pk.accept.disabled ? pk : null;
        },
        `${label}: Open accept enabled after selecting row`,
        10000,
      );
      await clickAt(p, useFrame, openReady.accept);
      await waitUntil(
        async () => {
          const txt = await appFrame.locator('#status').textContent().catch(() => '');
          return txt === 'loaded:count=2' ? txt : null;
        },
        `${label}: loaded note status`,
        20000,
      );

      // 5. Rename & Resize + desktop screenshot compositing check.
      await appFrame.locator('#rename').click();
      await waitUntil(
        async () => {
          const ws = await p.evaluate(() => window.box.display.windows());
          const w = ws.find((x) => x.id === win.id);
          return w && w.title === 'Counter App (2)' && w.width === 560 && w.height === 420 ? w : null;
        },
        `${label}: title & size updated via pywebview`,
        15000,
      );
      if (browserName === 'chromium') {
        const curWin = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === win.id);
        const pngArr = await p.evaluate(async () => Array.from(await window.box.display.screenshot()));
        const sample = await sampleBlueHeader(p, pngArr, { x: curWin.x + 10, y: curWin.y + 4, width: curWin.width - 20, height: 36 });
        assert(sample.blue > 20, `${label}: screenshot should composite pywebview blue header (got blue=${sample.blue})`);
      }

      // 6. SingleMainWindow: minimize then double-click desktop icon again -> raises existing window, still 1 backend process.
      const countPyProcs = () =>
        p.evaluate(async () => {
          const list = await window.box.processes();
          return list.filter((pr) => pr.argv.some((a) => a.includes('/opt/counter-app/app.py'))).length;
        });
      assert((await countPyProcs()) === 1, `${label}: expected exactly 1 python backend process`);
      await p.evaluate((id) => window.box.display.update(id, { state: 'minimized' }), win.id);
      await waitUntil(
        async () => {
          const state = await p.evaluate(async (id) => (await window.box.display.windows()).find((x) => x.id === id)?.state, win.id);
          if (state !== 'minimized') return false;
          const s = await screenOf().evaluate(inspectDesktop);
          const f = s?.frames.find((x) => x.window === win.id);
          return !f?.rect;
        },
        `${label}: minimized`,
        10000,
      );
      const deskNow = await screenOf().evaluate(inspectDesktop);
      await dblClickAt(p, useFrame, deskNow.icons.find((i) => i.name === 'Counter App'));
      await waitUntil(
        async () => {
          const w = await p.evaluate(async (id) => (await window.box.display.windows()).find((x) => x.id === id), win.id);
          return w && w.state === 'normal' && w.focused ? w : null;
        },
        `${label}: SingleMainWindow raised existing window`,
        10000,
      );
      assert((await countPyProcs()) === 1, `${label}: re-clicking desktop icon must not spawn a second backend process`);

      // 7. Close window via title-bar X button -> window disappears and Python backend stops cleanly.
      // Wait for the screen document to apply the un-minimized layout (in cross-site frame mode,
      // ToPage layout arrives asynchronously after box.display.windows() already reports normal).
      const frameUi = await waitUntil(
        async () => {
          const s = await screenOf().evaluate(inspectDesktop);
          const f = s?.frames.find((x) => x.window === win.id);
          return f?.close ? f : null;
        },
        `${label}: window close button`,
        10000,
      );
      await clickAt(p, useFrame, frameUi.close);
      await waitUntil(
        async () => !(await p.evaluate(async (id) => (await window.box.display.windows()).some((x) => x.id === id), win.id)),
        `${label}: window closed`,
        15000,
      );
      await waitUntil(async () => (await countPyProcs()) === 0, `${label}: python backend exited after closing last window`, 15000);
    } finally {
      await ctx.close();
    }
  };

  try {
    await step(`pywebview desktop app end-to-end (page mode, ${browserName})`, () =>
      within(120000, 'pywebview page mode', runCounterAcceptance({ useFrame: false, label: 'page' })),
    );

    if (browserName === 'chromium') {
      await step('pywebview desktop app end-to-end (cross-site frame mode)', () =>
        within(120000, 'pywebview frame mode', runCounterAcceptance({ useFrame: true, label: 'frame' })),
      );
    }

    await step(`h5box-webapp generic desktop web-app lifecycle (${browserName})`, () =>
      within(90000, 'h5box-webapp', (async () => {
        const { ctx, p, screenOf } = await bootEnv({ useFrame: false, allowLinks: true });
        try {
          const before = await waitUntil(
            async () => {
              const s = await screenOf().evaluate(inspectDesktop);
              return s?.icons.some((i) => i.name === 'Static Note') ? s : null;
            },
            'Static Note desktop icon',
          );
          await dblClickAt(p, false, before.icons.find((i) => i.name === 'Static Note'));

          const win = await waitUntil(
            async () => (await p.evaluate(() => window.box.display.windows())).find((w) => w.app === 'static-note.desktop') ?? null,
            'static-note.desktop window open',
            30000,
          );
          assert(win.kind === 'web' && win.title === 'Static Note', `unexpected window: ${JSON.stringify(win)}`);

          const noteFrame = await waitUntil(
            async () => {
              for (const f of p.frames()) {
                if (f === p.mainFrame() || f.url().includes('/dist/frame.html')) continue;
                const txt = await f.locator('#note-h1').textContent({ timeout: 200 }).catch(() => '');
                if (txt === 'Hello from h5box-webapp') return f;
              }
              return null;
            },
            'static-note heading rendered',
            25000,
          );
          assert(noteFrame, 'static-note iframe rendered');

          const countHttpd = () =>
            p.evaluate(async () => (await window.box.processes()).filter((pr) => pr.argv.includes('18881')).length);
          assert((await countHttpd()) >= 1, 'httpd backend should be running');

          // Minimize & re-click icon -> raises existing window without spawning second httpd.
          await p.evaluate((id) => window.box.display.update(id, { state: 'minimized' }), win.id);
          await waitUntil(
            async () => {
              const state = await p.evaluate(async (id) => (await window.box.display.windows()).find((x) => x.id === id)?.state, win.id);
              if (state !== 'minimized') return false;
              const s = await screenOf().evaluate(inspectDesktop);
              const f = s?.frames.find((x) => x.window === win.id);
              return !f?.rect;
            },
            'static-note minimized',
          );
          const countBefore = await countHttpd();
          const desk = await screenOf().evaluate(inspectDesktop);
          await dblClickAt(p, false, desk.icons.find((i) => i.name === 'Static Note'));
          await waitUntil(
            async () => {
              const w = await p.evaluate(async (id) => (await window.box.display.windows()).find((x) => x.id === id), win.id);
              return w && w.state === 'normal' && w.focused ? w : null;
            },
            'static-note raised',
          );
          assert((await countHttpd()) === countBefore, 're-clicking Static Note must not spawn duplicate backend');

          // Close window -> h5box-webapp stops httpd process group and exits.
          const frameUi = await waitUntil(
            async () => {
              const s = await screenOf().evaluate(inspectDesktop);
              const f = s?.frames.find((x) => x.window === win.id);
              return f?.close ? f : null;
            },
            'static-note close button',
          );
          await clickAt(p, false, frameUi.close);
          await waitUntil(
            async () => !(await p.evaluate(async (id) => (await window.box.display.windows()).some((x) => x.id === id), win.id)),
            'static-note closed',
          );
          await waitUntil(async () => (await countHttpd()) === 0, 'httpd stopped after closing Static Note', 15000);
        } finally {
          await ctx.close();
        }
      })()),
    );

    await step('page mode without web.links refuses pywebview & h5box-webapp with EACCES', () =>
      within(60000, 'web.links gate', (async () => {
        const { ctx, p } = await bootEnv({ useFrame: false, allowLinks: false });
        try {
          const r1 = await p.evaluate(() =>
            window.box.exec(['python3', '/opt/counter-app/app.py'], { timeout: 20000 }),
          );
          assert(r1.exitCode !== 0, `pywebview without web.links should fail, got exitCode=${r1.exitCode}`);
          assert(/EACCES|not allowed/i.test(r1.stderr + r1.stdout), `expected EACCES error, got: ${r1.stderr}`);
          const r2 = await p.evaluate(() =>
            window.box.exec(['h5box-webapp', '--url', 'http://127.0.0.1:18882/', '--', '/bin/toolbox', 'httpd', '-p', '18882', '/srv/note'], { timeout: 20000 }),
          );
          assert(r2.exitCode !== 0, `h5box-webapp without web.links should fail, got exitCode=${r2.exitCode}`);
          assert(/EACCES|not allowed/i.test(r2.stderr + r2.stdout), `expected EACCES error, got: ${r2.stderr}`);
          const ws = await p.evaluate(() => window.box.display.windows());
          assert(ws.length === 0, `no window should have opened (got ${ws.length})`);
        } finally {
          await ctx.close();
        }
      })()),
    );
  } finally {
    await servedSite.close().catch(() => {});
    await srv.close().catch(() => {});
    cleanupImage();
  }
}
