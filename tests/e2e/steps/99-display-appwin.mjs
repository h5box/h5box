// Stage 3 App Window platform capabilities acceptance (docs/browser.md):
// 1. Direct App Protocol v1 (no pywebview): version negotiation, multi-window + listWindows,
//    frameless drag region with real mouse drag, simplified menu bar with nested submenus,
//    true desktop modal confirmDialog & messageDialog (blocks owner, shield click flashes titlebar,
//    Escape/OK), desktop Open/Save/Folder file dialogs, and clipboard read/write.
// 2. File drop onto app windows: real CDP Input.dispatchDragEvent in Chromium (page + cross-site
//    frame mode) and DataTransfer drop in Firefox (plus unfocused app-window drop), verifying
//    read-only staging under /run/user/0/drop/app-<N> and exact file content readback.
// 3. Unmodified pywebview 6.2.1 Stage 3 capabilities: multi-window, menu=, frameless + easy_drag +
//    .pywebview-drag-region real drag, FilesDropped / pywebviewFullPath reading dropped box file,
//    folder file dialog, and true desktop modal confirmation dialog.
// 4. In-box pure-JS Node webview-nodejs library (Winterreisender/webview-nodejs compatible):
//    button click invokes w.bind() to write & read back a real box file, updates DOM, exits cleanly.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { fixtureDir } from '../../../tools/nodejs/fetch-fixtures.mjs';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pointerReaches, pressesReach } from '../frame-focus.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const within = (ms, what, promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: timed out after ${ms} ms`)), ms))]);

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

/** In page/frame document: inspects desktop frames, modals, shields, menu bars, dialogs, and pickers. */
function inspectAppDesktop() {
  const host = document.querySelector('#screen > div') ?? [...document.body.children].find((el) => el.shadowRoot);
  const root = host?.shadowRoot;
  if (!root) return null;
  const mid = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, top: r.top, w: r.width, h: r.height };
  };
  return {
    frames: [...root.querySelectorAll('.frame')].map((f) => ({
      window: Number(f.dataset.window),
      title: f.querySelector('.bar .title')?.textContent ?? '',
      minHidden: f.querySelector('.min')?.hidden ?? true,
      maxHidden: f.querySelector('.max')?.hidden ?? true,
      close: mid(f.querySelector('.close')),
      rect: mid(f),
    })),
    shields: [...root.querySelectorAll('.shield')].map((s) => mid(s)),
    inertCount: root.querySelectorAll('[inert]').length,
    webs: [...root.querySelectorAll('.web')].map((w) => ({
      window: Number(w.parentElement?.dataset?.window || 0),
      off: w.classList.contains('off'),
      hasIframe: !!w.querySelector('iframe'),
      rect: mid(w),
    })),
    menus: [...root.querySelectorAll('.h5-app-menubar [role="menuitem"]')].map((b) => ({
      text: b.textContent ?? '',
      disabled: b.disabled,
      expanded: b.getAttribute('aria-expanded'),
      ...mid(b),
    })),
    popupItems: [...root.querySelectorAll('.h5-app-menu-popup [role="menuitem"]')].map((b) => ({
      text: b.querySelector('span')?.textContent ?? b.textContent ?? '',
      id: b.dataset.menuId ?? null,
      disabled: b.disabled,
      ...mid(b),
    })),
    dialogs: [...root.querySelectorAll('.h5-app-dialog')].map((d) => ({
      role: d.getAttribute('role'),
      modal: d.getAttribute('aria-modal'),
      label: d.getAttribute('aria-label'),
      text: d.textContent ?? '',
      ok: mid(d.querySelector('[data-dialog-action="ok"]')),
      cancel: mid(d.querySelector('[data-dialog-action="cancel"]')),
    })),
    pickers: [...root.querySelectorAll('.fwin.pick')].map((p) => {
      const name = p.querySelector('.fp-foot input');
      const [accept, cancel] = p.querySelectorAll('.fp-buttons button');
      return {
        window: Number(name?.id.slice('fp-name-'.length) || 0),
        name: name?.value ?? '',
        rows: [...p.querySelectorAll('.fv .icon')].map((b) => ({ name: b.querySelector('span')?.textContent ?? '', ...mid(b) })),
        accept: accept ? { text: accept.textContent, disabled: accept.disabled, ...mid(accept) } : null,
        cancel: cancel ? { text: cancel.textContent, ...mid(cancel) } : null,
      };
    }),
  };
}

/** Dispatches a file drop into a target frame (Chromium: real CDP drag; Firefox: DataTransfer drop). */
async function dropFileOnFrame(p, frame, filePath, fileName, content, browserName) {
  if (browserName === 'chromium') {
    const box = await frame.locator('body').boundingBox();
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    await pointerReaches(p, frame, x, y);
    const cdp = await p.context().newCDPSession(p);
    try {
      const data = { items: [], files: [filePath], dragOperationsMask: 1 };
      await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data });
      await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data });
      await cdp.send('Input.dispatchDragEvent', { type: 'drop', x, y, data });
      return;
    } finally {
      await cdp.detach().catch(() => {});
    }
  }
  await frame.evaluate(
    ([name, body]) => {
      const dt = new DataTransfer();
      dt.items.add(new File([body], name, { type: 'text/plain' }));
      const target = document.getElementById('dropzone') || document.body;
      for (const type of ['dragenter', 'dragover', 'drop']) {
        const ev = new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 60, clientY: 60 });
        target.dispatchEvent(ev);
      }
    },
    [fileName, content],
  );
}

/** Direct App Protocol v1 test driver (zero pywebview, zero webview-nodejs). */
const DIRECT_PROTO_JS = `
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');

const pages = {
  '/w1': '<!doctype html><html><body style="margin:0;padding:16px;font-family:sans-serif"><h1 id="w1-h">Window One</h1><div id="dropzone" style="width:240px;height:120px;border:2px dashed #888">Drop Here</div></body></html>',
  '/w2': '<!doctype html><html><body style="margin:0;font-family:sans-serif"><div class="drag-bar" style="height:44px;background:#1e3a8a;color:#fff;display:flex;align-items:center;justify-content:space-between;padding:0 12px"><span id="drag-label">Drag Me</span><button id="inner-btn" type="button" style="padding:4px 8px">Inner</button></div><div id="inner-clicks">0</div><script>let n=0;document.getElementById("inner-btn").addEventListener("click",()=>{document.getElementById("inner-clicks").textContent=String(++n);});</script></body></html>',
};

const srv = http.createServer((req, res) => {
  const html = pages[req.url] || '<h1>404</h1>';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

function rawHello(payload) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection('/run/h5box/browser');
    let buf = Buffer.alloc(0);
    s.on('error', reject);
    s.on('connect', () => s.write(Buffer.from(JSON.stringify(payload) + '\\0', 'utf8')));
    s.on('data', (c) => {
      buf = Buffer.concat([buf, c]);
      const idx = buf.indexOf(0);
      if (idx >= 0) {
        const first = JSON.parse(buf.subarray(0, idx).toString('utf8'));
        const rest = buf.subarray(idx + 1);
        resolve({ s, first, rest });
      }
    });
  });
}

srv.listen(0, '127.0.0.1', async () => {
  const port = srv.address().port;
  try {
    // 1. Version negotiation rejection
    const badVer = await rawHello({ type: 'hello', mode: 'app', protocolVersion: 99, pid: process.pid });
    badVer.s.destroy();

    // 2. Valid v1 connection
    const conn = await rawHello({ type: 'hello', mode: 'app', protocolVersion: 1, pid: process.pid });
    let buf = conn.rest;
    const pending = new Map();
    let nextId = 1;
    const events = [];
    const waitEvent = (pred, timeoutMs = 20000) => new Promise((resolve, reject) => {
      const existing = events.find(pred);
      if (existing) return resolve(existing);
      const t = setTimeout(() => reject(new Error('timeout waiting event')), timeoutMs);
      const check = (ev) => {
        if (pred(ev)) { clearTimeout(t); listeners.delete(check); resolve(ev); }
      };
      listeners.add(check);
    });
    const listeners = new Set();
    const pump = () => {
      let i;
      while ((i = buf.indexOf(0)) >= 0) {
        const m = JSON.parse(buf.subarray(0, i).toString('utf8'));
        buf = buf.subarray(i + 1);
        if (typeof m.id === 'number') {
          const cb = pending.get(m.id);
          if (cb) { pending.delete(m.id); cb(m); }
        } else if (m.event) {
          events.push(m);
          for (const fn of [...listeners]) fn(m);
        }
      }
    };
    conn.s.on('data', (c) => { buf = Buffer.concat([buf, c]); pump(); });
    pump();

    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, (m) => m.error ? reject(Object.assign(new Error(m.error.message), { code: m.error.code })) : resolve(m.result));
      conn.s.write(Buffer.from(JSON.stringify({ id, method, params }) + '\\0', 'utf8'));
    });

    const w1 = await rpc('app.createWindow', {
      uid: 'w1',
      title: 'Proto Main',
      url: 'http://127.0.0.1:' + port + '/w1',
      x: 40,
      y: 60,
      width: 420,
      height: 300,
      menu: [
        {
          type: 'submenu',
          title: 'File',
          items: [
            { type: 'action', id: 'file.open', title: 'Open' },
            { type: 'separator' },
            { type: 'submenu', title: 'More', items: [{ type: 'action', id: 'more.sub', title: 'Sub Action' }] },
            { type: 'action', id: 'file.disabled', title: 'Disabled', disabled: true },
          ],
        },
      ],
    });
    const w2 = await rpc('app.createWindow', {
      uid: 'w2',
      title: 'Proto Frameless',
      url: 'http://127.0.0.1:' + port + '/w2',
      x: 500,
      y: 120,
      width: 320,
      height: 200,
      frameless: true,
      dragSelector: '.drag-bar',
    });
    const list = await rpc('app.listWindows');

    // Signal readiness to test runner via stdout
    console.log('PROTO_READY:' + JSON.stringify({
      badVer: badVer.first,
      ready: conn.first,
      w1,
      w2,
      listCount: list.windows.length,
    }));

    // Wait for menu click triggered by Playwright
    const menuEv = await waitEvent((e) => e.event === 'app.menuClicked');
    console.log('PROTO_MENU:' + JSON.stringify(menuEv.params));

    // Confirm dialog #1: test runner will click blocked owner (flash) then press Escape -> false
    const c1 = await rpc('app.confirmDialog', { uid: 'w1', title: 'Delete Item', message: 'Proceed with cancel test?' });
    console.log('PROTO_CONFIRM1:' + JSON.stringify(c1));

    // Confirm dialog #2: test runner will click OK -> true
    const c2 = await rpc('app.confirmDialog', { uid: 'w1', title: 'Apply Change', message: 'Proceed with OK test?' });
    console.log('PROTO_CONFIRM2:' + JSON.stringify(c2));

    // Message dialog (warning)
    const m1 = await rpc('app.messageDialog', { uid: 'w1', title: 'Heads Up', message: 'Disk almost full', kind: 'warning' });
    console.log('PROTO_MSG:' + JSON.stringify(m1));

    // File dialogs: save -> open -> folder
    const saveAns = await rpc('app.pickFile', { uid: 'w1', kind: 'save', currentFolder: '/root', currentName: 'proto-saved.txt' });
    if (saveAns.paths && saveAns.paths[0]) fs.writeFileSync(saveAns.paths[0], 'saved-via-proto-v1\\n');
    console.log('PROTO_SAVE:' + JSON.stringify(saveAns));

    const openAns = await rpc('app.pickFile', { uid: 'w1', kind: 'open', currentFolder: '/root' });
    console.log('PROTO_OPEN:' + JSON.stringify(openAns));

    const folderAns = await rpc('app.pickFile', { uid: 'w1', kind: 'folder', currentFolder: '/root' });
    console.log('PROTO_FOLDER:' + JSON.stringify(folderAns));

    // Clipboard write + wait for embedder check & overwrite via trigger file
    await rpc('app.writeClipboard', { text: 'proto-v1-clip' });
    console.log('PROTO_CLIP_WRITTEN:1');
    while (!fs.existsSync('/tmp/clip-ready')) await new Promise((r) => setTimeout(r, 25));
    const clipRead = await rpc('app.readClipboard');
    console.log('PROTO_CLIP_READ:' + JSON.stringify(clipRead));

    await rpc('app.closeWindow', { uid: 'w2' });
    await rpc('app.closeWindow', { uid: 'w1' });
    conn.s.end();
    srv.close();
    console.log('PROTO_DONE:1');
  } catch (err) {
    console.error('PROTO_ERR:', err);
    process.exit(1);
  }
});
`;

/** Minimal App Protocol v1 drop receiver script for Chromium (page + frame) & Firefox drop tests. */
const DROP_APP_JS = `
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');

const srv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body style="margin:0;padding:12px"><div id="dropzone" style="width:320px;height:220px;background:#eef">Drop Target</div></body></html>');
});

srv.listen(0, '127.0.0.1', () => {
  const port = srv.address().port;
  const s = net.createConnection('/run/h5box/browser');
  let buf = Buffer.alloc(0);
  let ready = false;
  let nextId = 1;
  const pending = new Map();
  let drops = 0;

  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, (m) => m.error ? reject(new Error(m.error.message)) : resolve(m.result));
    s.write(Buffer.from(JSON.stringify({ id, method, params }) + '\\0', 'utf8'));
  });

  s.on('connect', () => {
    s.write(Buffer.from(JSON.stringify({ type: 'hello', mode: 'app', protocolVersion: 1, pid: process.pid }) + '\\0', 'utf8'));
  });
  s.on('data', (c) => {
    buf = Buffer.concat([buf, c]);
    let idx;
    while ((idx = buf.indexOf(0)) >= 0) {
      const m = JSON.parse(buf.subarray(0, idx).toString('utf8'));
      buf = buf.subarray(idx + 1);
      if (!ready) {
        ready = true;
        void (async () => {
          const w1 = await rpc('app.createWindow', { uid: 'drop1', title: 'Drop Target', url: 'http://127.0.0.1:' + port + '/', x: 40, y: 60, width: 380, height: 280 });
          const w2 = await rpc('app.createWindow', { uid: 'other', title: 'Other Window', url: 'about:blank', x: 520, y: 60, width: 260, height: 180, focus: false });
          console.log('DROP_READY:' + JSON.stringify({ w1, w2 }));
        })();
        continue;
      }
      if (typeof m.id === 'number') {
        const cb = pending.get(m.id);
        if (cb) { pending.delete(m.id); cb(m); }
      } else if (m.event === 'app.filesDropped') {
        const p0 = m.params.paths[0];
        const content = fs.readFileSync(p0, 'utf8');
        let roErr = null;
        try { fs.writeFileSync(p0, 'nope'); } catch (e) { roErr = e.code || e.message; }
        drops++;
        console.log('DROP_GOT:' + JSON.stringify({ n: drops, uid: m.params.uid, path: p0, content, roErr }));
        if (drops === 1) {
          // Focus second window so drop1 becomes unfocused for the unfocused-drop check.
          void rpc('app.focus', { uid: 'other' }).then(() => console.log('DROP_UNFOCUSED_READY:1'));
        } else if (drops >= 2) {
          void rpc('app.closeWindow', { uid: 'other' }).then(() => rpc('app.closeWindow', { uid: 'drop1' })).then(() => {
            s.end();
            srv.close();
          });
        }
      }
    }
  });
});
`;

/** Unmodified pywebview 6.2.1 Stage 3 app: multi-window, menu, frameless drag, FilesDropped, dialogs. */
const PYWEBVIEW_S3_PY = `import json, os, threading
import webview
from webview.menu import Menu, MenuAction, MenuSeparator

HTML_MAIN = """<!doctype html>
<html>
<body style="margin:0;padding:12px;font-family:sans-serif">
  <h2 id="main-h">PyWebView S3 Main</h2>
  <div id="menu-status">menu:none</div>
  <div id="dropzone" style="margin-top:8px;width:300px;height:140px;border:2px dashed #475569;padding:8px">Drop File Here</div>
  <div id="drop-status">drop:none</div>
  <div id="dlg-status">dlg:none</div>
  <button id="run-confirm" type="button">Ask Confirm</button>
  <button id="run-folder" type="button">Pick Folder</button>
  <script>
    function wire() {
      document.getElementById('run-confirm').addEventListener('click', async () => {
        const ok = await window.pywebview.api.ask_confirm();
        document.getElementById('dlg-status').textContent = 'confirm:' + ok;
      });
      document.getElementById('run-folder').addEventListener('click', async () => {
        const dir = await window.pywebview.api.pick_folder();
        document.getElementById('dlg-status').textContent = 'folder:' + dir;
      });
    }
    if (window.pywebview && window.pywebview.api) wire();
    else window.addEventListener('pywebviewready', wire);
  </script>
</body>
</html>
"""

HTML_FRAMELESS = """<!doctype html>
<html>
<body style="margin:0;font-family:sans-serif;background:#0f172a;color:#fff">
  <div class="pywebview-drag-region" id="pwv-drag" style="height:48px;background:#2563eb;display:flex;align-items:center;padding:0 12px">Frameless PyWebView</div>
  <div style="padding:12px">Body drag area</div>
</body>
</html>
"""

class S3Api:
    def __init__(self):
        self.win = None

    def ask_confirm(self):
        return bool(self.win.create_confirmation_dialog('PyConfirm', 'Confirm from pywebview?'))

    def pick_folder(self):
        res = self.win.create_file_dialog(webview.FileDialog.FOLDER, directory='/root')
        return res[0] if res else 'cancel'

api = S3Api()
w1 = webview.create_window('PWV S3 Main', html=HTML_MAIN, js_api=api, x=40, y=50, width=420, height=340)
w2 = webview.create_window('PWV S3 Frameless', html=HTML_FRAMELESS, frameless=True, easy_drag=True, x=520, y=100, width=300, height=180)
api.win = w1

def on_nested_menu():
    w1.evaluate_js("document.getElementById('menu-status').textContent = 'menu:nested-ok'")

app_menu = [
    Menu('Actions', [
        MenuAction('Ping', lambda: w1.evaluate_js("document.getElementById('menu-status').textContent = 'menu:ping'")),
        MenuSeparator(),
        Menu('Sub', [MenuAction('Nested', on_nested_menu)]),
    ])
]

def on_drop(e):
    files = e.get('dataTransfer', {}).get('files', [])
    full = files[0].get('pywebviewFullPath') if files else None
    text = open(full, 'r', encoding='utf-8').read().strip() if full and os.path.isfile(full) else 'missing'
    payload = json.dumps({'path': full, 'text': text})
    w1.evaluate_js(f"document.getElementById('drop-status').textContent = {json.dumps('drop:' + text)}; window.__pwvDrop = {payload};")

def on_ready():
    w1.dom.document.events.drop += on_drop
    print('PWV_DROP_READY:1', flush=True)

w1.events.loaded += on_ready
webview.start(menu=app_menu)
`;

/** Canonical Winterreisender/webview-nodejs style example reading & writing a real box file via bind(). */
const NODE_WEBVIEW_APP_JS = `
const fs = require('node:fs');
const { Webview, SizeHint } = require('webview-nodejs');

const w = new Webview();
w.title('Node Note App');
w.size(460, 300, SizeHint.None);
w.bind('saveAndRead', async (wv, text) => {
  const target = '/tmp/node-webview-out.txt';
  await fs.promises.writeFile(target, String(text), 'utf8');
  const readBack = await fs.promises.readFile(target, 'utf8');
  await wv.writeClipboard('clip:' + readBack);
  return { path: target, text: readBack };
});
w.bind('closeApp', (wv) => {
  setTimeout(() => void wv.terminate(), 10);
  return true;
});
w.html(\`<!doctype html>
<html>
<body style="margin:0;padding:16px;font-family:sans-serif">
  <h2 id="node-h">Node Webview Example</h2>
  <button id="save-btn" type="button">Save &amp; Read Box File</button>
  <button id="quit-btn" type="button">Close</button>
  <div id="result">idle</div>
  <script>
    document.getElementById('save-btn').addEventListener('click', async () => {
      const res = await window.saveAndRead('written-by-node-webview');
      document.getElementById('result').textContent = res.path + '=' + res.text;
    });
    document.getElementById('quit-btn').addEventListener('click', async () => {
      await window.closeApp();
    });
  </script>
</body>
</html>\`);
w.show();
`;

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const nodeOk = fs.existsSync(path.join(appsDir, 'node.jsexe'));
  const pyOk = fs.existsSync(path.join(appsDir, 'python3.wasm')) && fs.existsSync(path.join(appsDir, 'python3-lib.tar.gz')) && fs.existsSync(path.join(appsDir, 'busybox.wasm'));
  const pwvFixture = fixtureDir('pywebview');

  if (!nodeOk) {
    skip('Stage 3 app windows', 'demo/apps lacks node.jsexe');
    return;
  }
  if (browserName === 'webkit') {
    skip('Stage 3 app windows', 'Stage 3 browser acceptance targets Chromium and Firefox');
    return;
  }

  const programs = pyOk ? ['busybox', 'python3', 'node'] : ['busybox', 'node'];
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'appwin', {
    appsDir,
    programs,
    fontCache: false,
  });
  const srv = await serveEmbedders(root);
  const frameUrl = `http://localhost:${srv.port}/dist/frame.html`;
  const browser = page.context().browser();
  const siteRoot = pwvFixture ? path.join(pwvFixture, 'site-packages') : null;
  const servedSite = siteRoot ? await serveHostFiles((p) => path.join(siteRoot, p)) : null;
  const siteEntries = siteRoot ? collectDir(siteRoot, '/usr/lib/python3.14/site-packages') : null;

  const tmpHostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-appdrop-'));
  const dropFile1 = path.join(tmpHostDir, 'drop-one.txt');
  const dropFile2 = path.join(tmpHostDir, 'drop-two.txt');
  const dropFilePy = path.join(tmpHostDir, 'py-drop.txt');
  fs.writeFileSync(dropFile1, 'real-drop-one-content');
  fs.writeFileSync(dropFile2, 'unfocused-drop-two-content');
  fs.writeFileSync(dropFilePy, 'pywebview-dropped-file-42');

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

  const bootEnv = async ({ useFrame = false, withPywebview = false } = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1120, height: 760 }, locale: 'en-US' });
    try {
      const p = await ctx.newPage();
      p.on('pageerror', (e) => console.log(`    [appwin pageerror] ${e}`));
      await p.goto(srv.pageAt());
      const screenOf = () => (useFrame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
      // Wait for Chromium's compositor hit-test to reach the screen document before clicking overlays (menus, modals,
      // pickers): in page mode, app windows still run in DIP OOPIFs (enablePortals isolate), so stale hit-test data
      // routes an immediate click to the underlying app iframe instead of the overlay button.
      if (browserName !== 'firefox') pressesReach(p, screenOf);
      await p.evaluate(
        async ([img, fUrl]) => {
          const { boot } = await import('/dist/h5box.js');
          document.body.style.margin = '0';
          const el = document.createElement('div');
          el.id = 'screen';
          el.style.cssText = 'position:fixed;left:0;top:0;width:1100px;height:720px;';
          document.body.append(el);
          const movable = typeof Element.prototype.moveBefore === 'function';
          const opts = fUrl
            ? { frame: movable ? fUrl : { url: fUrl, parent: el }, rootfs: new URL(`/${img}`, fUrl).href, jsExecutables: true }
            : { rootfs: `/${img}`, jsExecutables: true };
          window.box = await boot(opts);
          await window.box.enablePortals(fUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
          await window.box.display.enable();
          const attachOpts = { desktop: true };
          if (!fUrl) attachOpts.web = { links: () => true };
          await window.box.display.attach(el, attachOpts);
          window._logs = {};
          const dec = new TextDecoder();
          window._spawn = (tag, argv) => {
            const rec = (window._logs[tag] = { out: '', err: '', code: null });
            window.box
              .run(argv[0], argv.slice(1), {
                onStdout: (d) => (rec.out += dec.decode(d)),
                onStderr: (d) => (rec.err += dec.decode(d)),
              })
              .then(
                (c) => (rec.code = c),
                (e) => (rec.code = String(e)),
              );
          };
        },
        [IMAGE, useFrame ? frameUrl : null],
      );
      if (withPywebview && servedSite && siteEntries) {
        await p.evaluate(fillBox, { box: 'box', origin: servedSite.origin, ...siteEntries });
      }
      // Give the desktop screen focus once (clears .away so app window iframes receive pointer events).
      if (useFrame) await clickIn(p, 10, 10);
      else await p.mouse.click(10, 10);
      return { ctx, p, screenOf };
    } catch (err) {
      await ctx.close();
      throw err;
    }
  };

  const clickAt = async (p, useFrame, pt) => {
    if (useFrame) await clickIn(p, pt.x, pt.y);
    else await p.mouse.click(pt.x, pt.y);
  };

  const getLogLine = async (p, tag, prefix) => {
    const text = await p.evaluate((t) => window._logs[t]?.out ?? '', tag);
    const line = text.split('\n').find((l) => l.startsWith(prefix));
    return line ? line.slice(prefix.length) : null;
  };

  const waitExit = async (p, tag, what, ms = 20000) => {
    const res = await waitUntil(async () => {
      const rec = await p.evaluate((t) => window._logs[t], tag);
      return rec && rec.code !== null ? rec : null;
    }, what, ms);
    return res;
  };

  try {
    await step('App Protocol v1 direct: multi-window, frameless drag, menu bar, true modal dialogs, file dialogs, clipboard', () =>
      within(90000, 'direct protocol v1 e2e', (async () => {
        const { ctx, p, screenOf } = await bootEnv({ useFrame: false });
        try {
          await p.evaluate((code) => window.box.writeFile('/tmp/direct_proto.js', code), DIRECT_PROTO_JS);
          await p.evaluate(() => window._spawn('proto', ['/usr/bin/node', '/tmp/direct_proto.js']));

          const readyJson = await waitUntil(() => getLogLine(p, 'proto', 'PROTO_READY:'), 'PROTO_READY', 30000);
          const ready = JSON.parse(readyJson);
          assert(ready.badVer.type === 'error' && ready.badVer.code === 'UNSUPPORTED_VERSION', `badVer: ${readyJson}`);
          assert(ready.ready.type === 'ready' && ready.ready.protocolVersion === 1, `ready: ${readyJson}`);
          assert(ready.listCount === 2, `expected 2 windows in listWindows, got ${ready.listCount}`);

          // Wait for both iframes to render.
          const w2Frame = await waitUntil(
            async () => {
              for (const f of p.frames()) {
                if (f === p.mainFrame()) continue;
                const txt = await f.locator('#drag-label').textContent({ timeout: 150 }).catch(() => '');
                if (txt === 'Drag Me') return f;
              }
              return null;
            },
            'frameless w2 rendered',
            20000,
          );

          // 1. Frameless drag region: clicking inner button does NOT drag; dragging .drag-bar moves window.
          const beforeMove = (await p.evaluate(() => window.box.display.windows())).find((w) => w.id === ready.w2.displayId);
          assert(beforeMove && beforeMove.decorated === false, `w2 should be frameless: ${JSON.stringify(beforeMove)}`);
          await w2Frame.locator('#inner-btn').click();
          await waitUntil(async () => (await w2Frame.locator('#inner-clicks').textContent()) === '1', 'inner button click');

          const dragBox = await w2Frame.locator('#drag-label').boundingBox();
          const sx = Math.round(dragBox.x + dragBox.width / 2);
          const sy = Math.round(dragBox.y + dragBox.height / 2);
          if (browserName !== 'firefox') await pointerReaches(p, w2Frame, sx, sy);
          await p.mouse.move(sx, sy);
          await p.mouse.down();
          await p.mouse.move(sx + 40, sy + 25, { steps: 5 });
          await p.mouse.move(sx + 85, sy + 55, { steps: 5 });
          await p.mouse.up();

          const afterMove = await waitUntil(async () => {
            const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === ready.w2.displayId);
            return w && w.x >= beforeMove.x + 50 && w.y >= beforeMove.y + 30 ? w : null;
          }, 'frameless window dragged to new position', 10000);
          assert(afterMove.x > beforeMove.x + 50 && afterMove.y > beforeMove.y + 30, `drag delta too small: before=${JSON.stringify(beforeMove)} after=${JSON.stringify(afterMove)}`);

          // 2. Simplified menu bar: click File -> open submenu More -> click Sub Action.
          const ui1 = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.menus?.some((m) => m.text === 'File') ? d : null;
          }, 'menu bar rendered');
          const fileMenuBtn = ui1.menus.find((m) => m.text === 'File');
          await p.mouse.click(fileMenuBtn.x, fileMenuBtn.y);

          const ui2 = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.popupItems?.some((i) => i.text === 'More') ? d : null;
          }, 'File dropdown opened');
          assert(ui2.popupItems.find((i) => i.text === 'Disabled')?.disabled === true, 'Disabled menu item should be disabled');
          const moreItem = ui2.popupItems.find((i) => i.text === 'More');
          await p.mouse.move(moreItem.x, moreItem.y);
          await p.mouse.click(moreItem.x, moreItem.y);

          const ui3 = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.popupItems?.some((i) => i.id === 'more.sub') ? d : null;
          }, 'More nested submenu opened');
          const subItem = ui3.popupItems.find((i) => i.id === 'more.sub');
          await p.mouse.click(subItem.x, subItem.y);

          const menuEv = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_MENU:'), 'PROTO_MENU'));
          assert(menuEv.uid === 'w1' && menuEv.id === 'more.sub', `unexpected menu event: ${JSON.stringify(menuEv)}`);

          // 3. True desktop modal confirmDialog #1: owner blocked + shield click flashes + Escape cancels.
          const uiDlg1 = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.dialogs?.length === 1 ? d : null;
          }, 'confirmDialog #1 opened');
          assert(uiDlg1.dialogs[0].role === 'alertdialog' && uiDlg1.dialogs[0].modal === 'true', 'dialog ARIA attributes');
          assert(uiDlg1.shields.length >= 1 && uiDlg1.inertCount >= 1, `owner must be blocked with shield: ${JSON.stringify(uiDlg1)}`);
          const dlgFrame1 = uiDlg1.frames.find((f) => f.title === 'Delete Item');
          assert(dlgFrame1 && dlgFrame1.minHidden && dlgFrame1.maxHidden, `modal frame must hide min/max: ${JSON.stringify(dlgFrame1)}`);
          // Click exposed corner of blocked owner shield (outside centered modal) -> modal stays focused.
          await p.mouse.click(uiDlg1.shields[0].left + 12, uiDlg1.shields[0].top + 12);
          await new Promise((r) => setTimeout(r, 80));
          const focusedAfterShield = (await p.evaluate(() => window.box.display.windows())).find((w) => w.focused);
          assert(focusedAfterShield?.id === dlgFrame1.window, `modal must keep focus after clicking owner shield (got ${JSON.stringify(focusedAfterShield)})`);
          await p.keyboard.press('Escape');
          const c1 = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_CONFIRM1:'), 'PROTO_CONFIRM1'));
          assert(c1.ok === false, `Escape should cancel confirmDialog: ${JSON.stringify(c1)}`);

          // 4. ConfirmDialog #2: click OK -> true.
          const dlg2 = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            const dlg = d?.dialogs?.find((x) => x.label === 'Apply Change');
            return dlg?.ok && dlg.ok.w > 0 && dlg.ok.h > 0 ? dlg : null;
          }, 'confirmDialog #2 opened');
          await p.mouse.click(dlg2.ok.x, dlg2.ok.y);
          const c2 = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_CONFIRM2:'), 'PROTO_CONFIRM2'));
          assert(c2.ok === true, `OK should confirm: ${JSON.stringify(c2)}`);

          // 5. MessageDialog (warning): only OK button, no Cancel.
          const msgDlg = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            const dlg = d?.dialogs?.find((x) => x.label === 'Heads Up');
            return dlg?.ok && dlg.ok.w > 0 && dlg.ok.h > 0 ? dlg : null;
          }, 'messageDialog opened');
          assert(msgDlg.cancel === null && msgDlg.ok !== null, 'messageDialog should have OK only');
          await p.mouse.click(msgDlg.ok.x, msgDlg.ok.y);
          const m1 = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_MSG:'), 'PROTO_MSG'));
          assert(m1.ok === true, `messageDialog should resolve ok:true`);

          // 6. File dialogs: Save -> Open -> Folder.
          const savePicker = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.pickers?.[0]?.accept && !d.pickers[0].accept.disabled ? d.pickers[0] : null;
          }, 'Save picker opened');
          await p.mouse.click(savePicker.accept.x, savePicker.accept.y);
          const saveAns = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_SAVE:'), 'PROTO_SAVE'));
          assert(saveAns.paths?.[0] === '/root/proto-saved.txt', `unexpected save path: ${JSON.stringify(saveAns)}`);

          const openPicker = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.pickers?.[0]?.rows?.some((r) => r.name === 'proto-saved.txt') ? d.pickers[0] : null;
          }, 'Open picker showing proto-saved.txt');
          const row = openPicker.rows.find((r) => r.name === 'proto-saved.txt');
          await p.mouse.click(row.x, row.y);
          const openReady = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.pickers?.[0]?.accept && !d.pickers[0].accept.disabled ? d.pickers[0] : null;
          }, 'Open picker accept enabled');
          await p.mouse.click(openReady.accept.x, openReady.accept.y);
          const openAns = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_OPEN:'), 'PROTO_OPEN'));
          assert(openAns.paths?.[0] === '/root/proto-saved.txt', `unexpected open path: ${JSON.stringify(openAns)}`);

          const folderPicker = await waitUntil(async () => {
            const d = await screenOf().evaluate(inspectAppDesktop);
            return d?.pickers?.[0]?.accept && !d.pickers[0].accept.disabled ? d.pickers[0] : null;
          }, 'Folder picker opened');
          await p.mouse.click(folderPicker.accept.x, folderPicker.accept.y);
          const folderAns = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_FOLDER:'), 'PROTO_FOLDER'));
          assert(folderAns.paths?.[0] === '/root', `unexpected folder path: ${JSON.stringify(folderAns)}`);

          // 7. Clipboard round-trip with embedder Display clipboard.
          await waitUntil(() => getLogLine(p, 'proto', 'PROTO_CLIP_WRITTEN:'), 'PROTO_CLIP_WRITTEN');
          const seenClip = await p.evaluate(() => window.box.display.readClipboard());
          assert(seenClip === 'proto-v1-clip', `expected display clipboard "proto-v1-clip", got ${JSON.stringify(seenClip)}`);
          await p.evaluate(async () => {
            await window.box.display.writeClipboard('embedder-clip-99');
            await window.box.writeFile('/tmp/clip-ready', '1');
          });
          const clipRead = JSON.parse(await waitUntil(() => getLogLine(p, 'proto', 'PROTO_CLIP_READ:'), 'PROTO_CLIP_READ'));
          assert(clipRead.text === 'embedder-clip-99', `expected app clipboard "embedder-clip-99", got ${JSON.stringify(clipRead)}`);

          await waitUntil(() => getLogLine(p, 'proto', 'PROTO_DONE:'), 'PROTO_DONE');
          const { code: exitCode, err: protoErr } = await waitExit(p, 'proto', 'proto exit');
          assert(exitCode === 0, `proto driver exited with ${exitCode}: ${protoErr}`);
        } finally {
          await ctx.close();
        }
      })()),
    );

    // Step 2: File drop into app windows (page mode on Chromium & Firefox; plus cross-site frame on Chromium).
    const dropModes = browserName === 'chromium' ? [false, true] : [false];
    for (const useFrame of dropModes) {
      await step(`App window file drop (${useFrame ? 'cross-site frame' : 'page'} mode, focused & unfocused)`, () =>
        within(75000, `app window drop (${useFrame ? 'frame' : 'page'})`, (async () => {
          const { ctx, p, screenOf } = await bootEnv({ useFrame });
          try {
            await p.evaluate((code) => window.box.writeFile('/tmp/drop_app.js', code), DROP_APP_JS);
            await p.evaluate(() => window._spawn('drop', ['/usr/bin/node', '/tmp/drop_app.js']));
            await waitUntil(() => getLogLine(p, 'drop', 'DROP_READY:'), 'DROP_READY', 30000);

            const targetFrame = await waitUntil(
              async () => {
                for (const f of p.frames()) {
                  if (f === p.mainFrame() || f.url().includes('/dist/frame.html')) continue;
                  const txt = await f.locator('#dropzone').textContent({ timeout: 150 }).catch(() => '');
                  if (txt === 'Drop Target') return f;
                }
                return null;
              },
              'drop target iframe ready',
              20000,
            );

            // Focused drop inside the app iframe.
            await dropFileOnFrame(p, targetFrame, dropFile1, 'drop-one.txt', 'real-drop-one-content', browserName);
            const got1 = JSON.parse(await waitUntil(() => getLogLine(p, 'drop', 'DROP_GOT:'), 'first DROP_GOT', 20000));
            assert(got1.uid === 'drop1', `drop1 uid mismatch: ${JSON.stringify(got1)}`);
            assert(/^\/run\/user\/0\/drop\/app-\d+\/drop-one\.txt$/.test(got1.path), `unexpected drop path: ${got1.path}`);
            assert(got1.content === 'real-drop-one-content', `unexpected drop content: ${JSON.stringify(got1)}`);
            assert(Boolean(got1.roErr), 'dropped file must be mounted read-only');

            // Unfocused drop onto .web container (after second window takes focus).
            await waitUntil(() => getLogLine(p, 'drop', 'DROP_UNFOCUSED_READY:'), 'DROP_UNFOCUSED_READY');
            await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              return d?.webs?.some((w) => w.off);
            }, 'unfocused .web container rendered', 10000);
            await screenOf().evaluate(
              ([name, body]) => {
                const host = document.querySelector('#screen > div') ?? [...document.body.children].find((el) => el.shadowRoot);
                const offWeb = [...host.shadowRoot.querySelectorAll('.web')].find((w) => w.classList.contains('off'));
                if (!offWeb) throw new Error('expected unfocused .web container');
                const dt = new DataTransfer();
                dt.items.add(new File([body], name, { type: 'text/plain' }));
                const r = offWeb.getBoundingClientRect();
                for (const type of ['dragenter', 'dragover', 'drop']) {
                  offWeb.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 40, clientY: r.top + 40 }));
                }
              },
              ['drop-two.txt', 'unfocused-drop-two-content'],
            );
            const got2 = await waitUntil(async () => {
              const out = await p.evaluate(() => window._logs.drop.out);
              const lines = out.split('\n').filter((l) => l.startsWith('DROP_GOT:'));
              return lines.length >= 2 ? JSON.parse(lines[1].slice('DROP_GOT:'.length)) : null;
            }, 'second unfocused DROP_GOT', 20000);
            assert(got2.content === 'unfocused-drop-two-content', `unfocused drop content mismatch: ${JSON.stringify(got2)}`);
            assert(Boolean(got2.roErr), 'unfocused dropped file must be read-only');

            const { code, err } = await waitExit(p, 'drop', 'drop app exit');
            assert(code === 0, `drop app exited with ${code}: ${err}`);
          } finally {
            await ctx.close();
          }
        })()),
      );
    }

    if (pyOk && pwvFixture) {
      await step('pywebview Stage 3: multi-window, menu, frameless drag, FilesDropped pywebviewFullPath, dialogs', () =>
        within(120000, 'pywebview Stage 3 e2e', (async () => {
          const { ctx, p, screenOf } = await bootEnv({ useFrame: false, withPywebview: true });
          try {
            await p.evaluate((code) => window.box.writeFile('/tmp/pwv_s3.py', code), PYWEBVIEW_S3_PY);
            await p.evaluate(() => window._spawn('pwv', ['/usr/bin/python3', '/tmp/pwv_s3.py']));

            // Wait for both pywebview windows (main + frameless child).
            const mainFrame = await waitUntil(
              async () => {
                for (const f of p.frames()) {
                  if (f === p.mainFrame()) continue;
                  const txt = await f.locator('#main-h').textContent({ timeout: 150 }).catch(() => '');
                  if (txt === 'PyWebView S3 Main') return f;
                }
                return null;
              },
              'pywebview S3 main iframe ready',
              45000,
            );
            const framelessFrame = await waitUntil(
              async () => {
                for (const f of p.frames()) {
                  if (f === p.mainFrame() || f === mainFrame) continue;
                  const txt = await f.locator('#pwv-drag').textContent({ timeout: 150 }).catch(() => '');
                  if (txt === 'Frameless PyWebView') return f;
                }
                return null;
              },
              'pywebview S3 frameless iframe ready',
              30000,
            );

            // 1. Frameless + easy_drag + .pywebview-drag-region real mouse drag.
            const pwvWinsBefore = await p.evaluate(() => window.box.display.windows());
            const framelessWin = pwvWinsBefore.find((w) => w.decorated === false);
            const mainWin = pwvWinsBefore.find((w) => w.decorated !== false && w.title === 'PWV S3 Main');
            assert(framelessWin && mainWin, `expected 2 pywebview windows, got ${JSON.stringify(pwvWinsBefore)}`);
            await p.evaluate((id) => window.box.display.update(id, { focused: true }), framelessWin.id);
            await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              return d?.webs?.find((w) => w.window === framelessWin.id)?.off === false;
            }, 'pywebview frameless window focused in DOM', 10000);

            await waitUntil(
              () => framelessFrame.evaluate(() => Boolean(window.webkit?.messageHandlers?.jsBridge)).catch(() => false),
              'pywebview frameless agent attached',
              15000,
            );

            const dragRect = await framelessFrame.locator('#pwv-drag').boundingBox();
            const dx0 = Math.round(dragRect.x + dragRect.width / 2);
            const dy0 = Math.round(dragRect.y + dragRect.height / 2);
            if (browserName !== 'firefox') await pointerReaches(p, framelessFrame, dx0, dy0);
            await p.mouse.move(dx0, dy0);
            await p.mouse.down();
            await p.mouse.move(dx0 + 70, dy0 + 45, { steps: 6 });
            await p.mouse.up();
            await waitUntil(async () => {
              const cur = (await p.evaluate(() => window.box.display.windows())).find((w) => w.id === framelessWin.id);
              return cur && cur.x >= framelessWin.x + 40 && cur.y >= framelessWin.y + 25 ? cur : null;
            }, 'pywebview frameless window dragged', 10000);

            // 2. Menu click: Actions -> Sub -> Nested updates DOM from Python.
            const uiM1 = await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              return d?.menus?.find((m) => m.text === 'Actions') ? d : null;
            }, 'pywebview menu bar');
            const actBtn = uiM1.menus.find((m) => m.text === 'Actions');
            await p.mouse.click(actBtn.x, actBtn.y);
            const uiM2 = await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              return d?.popupItems?.find((i) => i.text === 'Sub') ? d : null;
            }, 'pywebview Actions menu opened');
            const subBtn = uiM2.popupItems.find((i) => i.text === 'Sub');
            await p.mouse.move(subBtn.x, subBtn.y);
            await p.mouse.click(subBtn.x, subBtn.y);
            const uiM3 = await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              return d?.popupItems?.find((i) => i.text === 'Nested') ? d : null;
            }, 'pywebview Sub submenu opened');
            const nestedBtn = uiM3.popupItems.find((i) => i.text === 'Nested');
            await p.mouse.click(nestedBtn.x, nestedBtn.y);
            await waitUntil(async () => (await mainFrame.locator('#menu-status').textContent()) === 'menu:nested-ok', 'pywebview menu callback DOM update', 15000);

            // 3. FilesDropped / pywebviewFullPath: drop file onto pywebview main window and read it in Python.
            await waitUntil(() => getLogLine(p, 'pwv', 'PWV_DROP_READY:'), 'pywebview drop listener ready', 20000);
            await p.evaluate((id) => window.box.display.update(id, { focused: true }), mainWin.id);
            await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              return d?.webs?.find((w) => w.window === mainWin.id)?.off === false;
            }, 'pywebview main window focused in DOM', 10000);
            await dropFileOnFrame(p, mainFrame, dropFilePy, 'py-drop.txt', 'pywebview-dropped-file-42', browserName);
            await waitUntil(
              async () => (await mainFrame.locator('#drop-status').textContent()) === 'drop:pywebview-dropped-file-42',
              'pywebview FilesDropped pywebviewFullPath readback',
              20000,
            );
            const pwvDrop = await mainFrame.evaluate(() => window.__pwvDrop);
            assert(/^\/run\/user\/0\/drop\/app-\d+\/py-drop\.txt$/.test(pwvDrop.path), `unexpected pywebviewFullPath: ${JSON.stringify(pwvDrop)}`);

            // 4. True desktop modal confirmation dialog from pywebview.
            await mainFrame.locator('#run-confirm').click();
            const confirmDlg = await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              const dlg = d?.dialogs?.find((x) => x.label === 'PyConfirm');
              return dlg?.ok && dlg.ok.w > 0 && dlg.ok.h > 0 ? dlg : null;
            }, 'pywebview modal confirmation dialog');
            await p.mouse.click(confirmDlg.ok.x, confirmDlg.ok.y);
            await waitUntil(async () => (await mainFrame.locator('#dlg-status').textContent()) === 'confirm:true', 'pywebview confirm result');

            // 5. Folder file dialog from pywebview.
            await mainFrame.locator('#run-folder').click();
            const folderUi = await waitUntil(async () => {
              const d = await screenOf().evaluate(inspectAppDesktop);
              return d?.pickers?.[0]?.accept && !d.pickers[0].accept.disabled ? d.pickers[0] : null;
            }, 'pywebview folder dialog');
            await p.mouse.click(folderUi.accept.x, folderUi.accept.y);
            await waitUntil(async () => (await mainFrame.locator('#dlg-status').textContent()) === 'folder:/root', 'pywebview folder result');

            // Close both windows -> Python process exits cleanly.
            await p.evaluate((ids) => Promise.all(ids.map((id) => window.box.display.close(id))), [mainWin.id, framelessWin.id]);
            const { code, err } = await waitExit(p, 'pwv', 'pywebview S3 process exit', 20000);
            assert(code === 0, `pywebview S3 exited with ${code}: ${err}`);
          } finally {
            await ctx.close();
          }
        })()),
      );
    } else {
      skip('pywebview Stage 3 e2e', 'python3 or pywebview fixture missing');
    }

    await step('Node webview-nodejs example: click button -> bind reads/writes real box file -> updates DOM -> clean exit', () =>
      within(75000, 'Node webview-nodejs example e2e', (async () => {
        const { ctx, p } = await bootEnv({ useFrame: false });
        try {
          await p.evaluate((code) => window.box.writeFile('/tmp/node_webview_app.js', code), NODE_WEBVIEW_APP_JS);
          await p.evaluate(() => window._spawn('nodewv', ['/usr/bin/node', '/tmp/node_webview_app.js']));

          const nodeFrame = await waitUntil(
            async () => {
              for (const f of p.frames()) {
                if (f === p.mainFrame()) continue;
                const txt = await f.locator('#node-h').textContent({ timeout: 150 }).catch(() => '');
                if (txt === 'Node Webview Example') return f;
              }
              return null;
            },
            'Node webview window rendered',
            30000,
          );

          await nodeFrame.locator('#save-btn').click();
          await waitUntil(
            async () => (await nodeFrame.locator('#result').textContent()) === '/tmp/node-webview-out.txt=written-by-node-webview',
            'Node webview bind DOM update',
            15000,
          );

          const fileContent = await p.evaluate(async () => new TextDecoder().decode(await window.box.readFile('/tmp/node-webview-out.txt')));
          assert(fileContent === 'written-by-node-webview', `box file mismatch: ${JSON.stringify(fileContent)}`);
          const clip = await p.evaluate(() => window.box.display.readClipboard());
          assert(clip === 'clip:written-by-node-webview', `clipboard mismatch: ${JSON.stringify(clip)}`);

          await nodeFrame.locator('#quit-btn').click();
          const { code, err } = await waitExit(p, 'nodewv', 'Node webview exit', 15000);
          assert(code === 0, `Node webview exited with ${code}: ${err}`);
          const ws = await p.evaluate(() => window.box.display.windows());
          assert(ws.length === 0, `expected 0 windows after terminate, got ${ws.length}`);
        } finally {
          await ctx.close();
        }
      })()),
    );
  } finally {
    await servedSite?.close().catch(() => {});
    await srv.close().catch(() => {});
    fs.rmSync(tmpHostDir, { recursive: true, force: true });
    cleanupImage();
  }
}
