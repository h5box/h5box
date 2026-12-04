// Integration tests for the h5box pywebview backend (userland/pywebview/*) and
// the generic desktop web-app runner (/usr/bin/h5box-webapp in userland/toolbox.c).
// Runs unmodified pywebview 6.2.1 (fetched via tools/nodejs/fetch-fixtures.mjs pywebview)
// inside the real h5box CPython kernel against a mock Page Host backed by node:vm.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { Kernel, createNodePlatform, installFile, mountImage, run } from '../../src/node/index.ts';
import type { BrowserToKernel, KernelToBrowser } from '../../src/shared/browser.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { APPS_DIR, USERLAND_DIR, hasApp, rootfsImage } from './helpers.ts';

const quiet = (level: string, msg: string): unknown => level === 'error' && process.stderr.write(`${msg}\n`);
const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };

function copyHostDirToKernel(kernel: Kernel, hostDir: string, guestDir: string): void {
  kernel.mkdirp(guestDir);
  for (const ent of readdirSync(hostDir, { withFileTypes: true })) {
    const h = join(hostDir, ent.name);
    const g = `${guestDir}/${ent.name}`;
    if (ent.isDirectory()) {
      copyHostDirToKernel(kernel, h, g);
    } else if (ent.isFile()) {
      kernel.writeFile(g, readFileSync(h));
    }
  }
}

describe('h5box-webapp (generic desktop web-app runner)', () => {
  it('starts a backend, waits for its local port, opens an app window, and stops the backend when closed', async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const opens: { session: number; mode?: string; protocolVersion?: unknown; pid: number; pids?: number[]; appId?: string }[] = [];
    let bridgePort: MessagePort | null = null;
    let activeSession = 0;

    const platform = createNodePlatform({ log: quiet });
    platform.requestBrowser = (port) => {
      bridgePort = port;
      port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as KernelToBrowser;
        if (msg.type === 'open') {
          opens.push({ session: msg.session, mode: msg.mode, protocolVersion: msg.protocolVersion, pid: msg.pid, pids: msg.pids, appId: msg.appId });
          activeSession = msg.session;
          port.postMessage({ type: 'ready', session: msg.session } satisfies BrowserToKernel);
        } else if (msg.type === 'msg') {
          const req = JSON.parse(msg.data) as { id?: number; method: string; params?: Record<string, unknown> };
          calls.push({ method: req.method, params: req.params ?? {} });
          if (req.method === 'app.createWindow' && typeof req.id === 'number') {
            port.postMessage({
              type: 'send',
              session: msg.session,
              data: JSON.stringify({ id: req.id, result: { winId: 'w1', displayId: 1, x: 0, y: 0, width: 640, height: 480 } }),
            } satisfies BrowserToKernel);
          }
        }
      };
    };

    const kernel = new Kernel({ platform });
    kernel.start();
    try {
      installFile(kernel, join(USERLAND_DIR, 'bin/toolbox.wasm'), '/bin/toolbox');
      kernel.symlink('/bin/toolbox', '/bin/sh');
      kernel.symlink('/bin/toolbox', '/bin/httpd');
      kernel.symlink('/bin/toolbox', '/bin/sleep');
      kernel.symlink('/bin/toolbox', '/usr/bin/h5box-webapp');
      kernel.writeFile('/srv/app/index.html', '<h1>hello webapp</h1>\n');

      // Delay httpd startup by 150ms to verify h5box-webapp polls until TCP port is accepting.
      const proc = await kernel.spawn({
        path: '/usr/bin/h5box-webapp',
        argv: [
          'h5box-webapp',
          '--url',
          'http://127.0.0.1:18765/',
          '--title',
          'Demo WebApp',
          '--width',
          '640',
          '--height',
          '480',
          '--app-id',
          'demo-webapp',
          '--',
          '/bin/sh',
          '-c',
          'sleep 0.15; exec /bin/httpd -p 18765 /srv/app',
        ],
        env: ENV,
      });

      // Wait for app.createWindow to arrive.
      const deadline = performance.now() + 10000;
      while (!calls.some((c) => c.method === 'app.createWindow') && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const createCall = calls.find((c) => c.method === 'app.createWindow');
      assert.ok(createCall, 'h5box-webapp should open app window once port is listening');
      assert.equal(opens[0]?.mode, 'app');
      assert.equal(opens[0]?.protocolVersion, 1);
      assert.equal(opens[0]?.appId, 'demo-webapp');
      assert.ok(opens[0]?.pids?.includes(proc.pid));
      assert.equal(createCall.params.url, 'http://127.0.0.1:18765/');
      assert.equal(createCall.params.title, 'Demo WebApp');
      assert.equal(createCall.params.width, 640);
      assert.equal(createCall.params.height, 480);

      // Verify httpd is genuinely serving before window close.
      const fetchCheck = await run(kernel, {
        path: '/bin/toolbox',
        argv: ['curl', 'http://127.0.0.1:18765/index.html'],
        env: ENV,
        timeoutMs: 5000,
      });
      assert.equal(fetchCheck.code, 0, fetchCheck.stderr);
      assert.match(fetchCheck.stdout, /hello webapp/);

      // Close the app window -> h5box-webapp must terminate the backend process group and exit 0.
      bridgePort!.postMessage({
        type: 'send',
        session: activeSession,
        data: JSON.stringify({ event: 'app.closed', params: { uid: 'main' } }),
      } satisfies BrowserToKernel);

      const exitStatus = await kernel.waitExit(proc);
      assert.equal(exitStatus, 0);

      // Backend port should no longer accept connections after window close.
      const afterClose = await run(kernel, {
        path: '/bin/toolbox',
        argv: ['curl', 'http://127.0.0.1:18765/index.html'],
        env: ENV,
        timeoutMs: 5000,
      });
      assert.notEqual(afterClose.code, 0, 'httpd backend should be stopped when window closes');
    } finally {
      kernel.stop();
    }
  });

  it('exits promptly with an error when the backend exits before the port is ready', async () => {
    const platform = createNodePlatform({ log: quiet });
    const kernel = new Kernel({ platform });
    kernel.start();
    try {
      installFile(kernel, join(USERLAND_DIR, 'bin/toolbox.wasm'), '/bin/toolbox');
      kernel.symlink('/bin/toolbox', '/bin/false');
      kernel.symlink('/bin/toolbox', '/usr/bin/h5box-webapp');

      const t0 = performance.now();
      const r = await run(kernel, {
        path: '/usr/bin/h5box-webapp',
        argv: ['h5box-webapp', '--url', 'http://127.0.0.1:18766/', '--timeout', '15', '--', '/bin/false'],
        env: ENV,
        timeoutMs: 10000,
      });
      const elapsed = performance.now() - t0;
      assert.equal(r.code, 1);
      assert.match(r.stderr, /backend exited/);
      assert.ok(elapsed < 5000, `should fail promptly without waiting full timeout (took ${elapsed} ms)`);
    } finally {
      kernel.stop();
    }
  });
});

const pyReady = hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));
const pywebviewDir = fixtureDir('pywebview');

describe(
  'unmodified pywebview 6.2.1 with h5box backend',
  { skip: (!pyReady && 'needs python3 and python3-lib.tar.gz in demo/apps') || (!pywebviewDir && 'needs pywebview fixture (node tools/nodejs/fetch-fixtures.mjs pywebview)') },
  () => {
    it('auto-selects h5box via _h5box_pywebview.pth and runs full pywebview lifecycle, js_api, expose, evaluate_js, events, and dialogs', async () => {
      interface MockWin {
        uid: string;
        title: string;
        url: string;
        x: number;
        y: number;
        width: number;
        height: number;
        state: string;
        hidden: boolean;
        focused: boolean;
        ctx: vm.Context;
        closed: boolean;
      }

      const wins = new Map<string, MockWin>();
      const rpcLog: { method: string; params: Record<string, unknown> }[] = [];
      let closeAttempts = 0;
      let fileDialogSeq = 0;

      const platform = createNodePlatform({ log: quiet });
      platform.requestBrowser = (port) => {
        const send = (session: number, payload: unknown): void => {
          port.postMessage({ type: 'send', session, data: JSON.stringify(payload) } satisfies BrowserToKernel);
        };

        const createVm = (session: number, uid: string, bindings: string[], initScripts: string[]): vm.Context => {
          const listeners = new Map<string, ((ev: unknown) => void)[]>();
          const doc = {
            title: '',
            cookie: 'a=1; b=2',
            documentElement: {},
            head: { appendChild() {} },
            body: {},
            createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
            addEventListener(type: string, fn: (ev: unknown) => void) {
              const list = listeners.get(type) ?? [];
              list.push(fn);
              listeners.set(type, list);
            },
            dispatchEvent(ev: { type: string }) {
              for (const fn of listeners.get(ev.type) ?? []) fn(ev);
              return true;
            },
          };
          class EventTargetStub {}
          class EventStub {
            type: string;
            constructor(type: string) {
              this.type = type;
            }
          }
          class WindowStub extends EventTargetStub {}
          class NodeStub extends EventTargetStub {}
          class ElementStub extends NodeStub {}
          class HTMLElementStub extends ElementStub {}
          const sandbox: Record<string, unknown> = {
            console,
            setTimeout,
            clearTimeout,
            document: doc,
            navigator: { userAgent: 'h5box-test' },
            location: { href: 'http://localhost/' },
            EventTarget: EventTargetStub,
            Event: EventStub,
            Window: WindowStub,
            Node: NodeStub,
            Element: ElementStub,
            HTMLElement: HTMLElementStub,
            CustomEvent: class CustomEvent extends EventStub {
              detail: unknown;
              constructor(type: string, init?: { detail?: unknown }) {
                super(type);
                this.detail = init?.detail;
              }
            },
            addEventListener(type: string, fn: (ev: unknown) => void) {
              const list = listeners.get(type) ?? [];
              list.push(fn);
              listeners.set(type, list);
            },
            dispatchEvent(ev: { type: string }) {
              for (const fn of listeners.get(ev.type) ?? []) fn(ev);
              return true;
            },
          };
          sandbox.window = sandbox;
          sandbox.self = sandbox;
          sandbox.globalThis = sandbox;
          for (const b of bindings) {
            sandbox[b] = (payload: string) => {
              send(session, { event: 'app.bindingCalled', params: { uid, name: b, payload: String(payload) } });
            };
          }
          const ctx = vm.createContext(sandbox);
          for (const src of initScripts) vm.runInContext(src, ctx);
          return ctx;
        };

        port.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as KernelToBrowser;
          if (msg.type === 'open') {
            assert.equal(msg.mode, 'app');
            port.postMessage({ type: 'ready', session: msg.session } satisfies BrowserToKernel);
            return;
          }
          if (msg.type !== 'msg') return;
          const req = JSON.parse(msg.data) as { id?: number; method: string; params?: Record<string, unknown> };
          const params = req.params ?? {};
          rpcLog.push({ method: req.method, params });
          const reply = (result: unknown) => {
            if (typeof req.id === 'number') send(msg.session, { id: req.id, result });
          };

          switch (req.method) {
            case 'app.getScreens':
              reply({ screens: [{ x: 0, y: 0, width: 1280, height: 800, scale: 1 }] });
              break;
            case 'app.createWindow': {
              const uid = String(params.uid);
              const ctx = createVm(
                msg.session,
                uid,
                Array.isArray(params.bindings) ? (params.bindings as string[]) : [],
                Array.isArray(params.initScripts) ? (params.initScripts as string[]) : [],
              );
              const w: MockWin = {
                uid,
                title: String(params.title ?? ''),
                url: String(params.url ?? 'about:blank'),
                x: typeof params.x === 'number' ? params.x : 40,
                y: typeof params.y === 'number' ? params.y : 50,
                width: Number(params.width ?? 800),
                height: Number(params.height ?? 600),
                state: params.fullscreen ? 'fullscreen' : params.maximized ? 'maximized' : params.minimized ? 'minimized' : 'normal',
                hidden: Boolean(params.hidden),
                focused: params.focus !== false && !params.hidden && !params.minimized,
                ctx,
                closed: false,
              };
              wins.set(uid, w);
              reply({ winId: uid, displayId: wins.size, x: w.x, y: w.y, width: w.width, height: w.height });
              queueMicrotask(() => {
                send(msg.session, { event: 'app.loaded', params: { uid, url: w.url } });
              });
              break;
            }
            case 'app.loadUrl': {
              const w = wins.get(String(params.uid))!;
              w.url = String(params.url);
              w.ctx = createVm(msg.session, w.uid, ['__h5boxPywebviewBridge'], [
                '(function(){window.webkit={messageHandlers:{jsBridge:{postMessage:function(m){window.__h5boxPywebviewBridge(typeof m==="string"?m:JSON.stringify(m));}}}};})();',
              ]);
              reply({ ok: true });
              queueMicrotask(() => {
                send(msg.session, { event: 'app.loaded', params: { uid: w.uid, url: w.url } });
              });
              break;
            }
            case 'app.evaluateJs': {
              const w = wins.get(String(params.uid));
              if (!w) {
                reply({ value: null });
                break;
              }
              try {
                const value = vm.runInContext(String(params.script ?? ''), w.ctx);
                reply({ value: value === undefined ? null : value });
              } catch (err) {
                reply({ exception: String((err as Error)?.message ?? err) });
              }
              break;
            }
            case 'app.setTitle': {
              const w = wins.get(String(params.uid))!;
              w.title = String(params.title ?? '');
              reply({ ok: true });
              break;
            }
            case 'app.resize': {
              const w = wins.get(String(params.uid))!;
              w.width = Number(params.width);
              w.height = Number(params.height);
              reply({ ok: true });
              send(msg.session, { event: 'app.resized', params: { uid: w.uid, width: w.width, height: w.height } });
              break;
            }
            case 'app.move': {
              const w = wins.get(String(params.uid))!;
              w.x = Number(params.x);
              w.y = Number(params.y);
              reply({ ok: true });
              send(msg.session, { event: 'app.moved', params: { uid: w.uid, x: w.x, y: w.y } });
              break;
            }
            case 'app.setState': {
              const w = wins.get(String(params.uid))!;
              w.state = String(params.state);
              reply({ ok: true });
              send(msg.session, { event: 'app.stateChanged', params: { uid: w.uid, state: w.state } });
              break;
            }
            case 'app.hide': {
              const w = wins.get(String(params.uid))!;
              w.hidden = true;
              reply({ ok: true });
              break;
            }
            case 'app.show': {
              const w = wins.get(String(params.uid))!;
              w.hidden = false;
              reply({ ok: true });
              break;
            }
            case 'app.focus': {
              const w = wins.get(String(params.uid))!;
              w.focused = true;
              reply({ ok: true });
              send(msg.session, { event: 'app.focused', params: { uid: w.uid } });
              break;
            }
            case 'app.getBounds': {
              const w = wins.get(String(params.uid))!;
              reply({ x: w.x, y: w.y, width: w.width, height: w.height, state: w.state, hidden: w.hidden, focused: w.focused, url: w.url });
              break;
            }
            case 'app.getActiveWindow': {
              const active = [...wins.values()].find((x) => !x.closed && x.focused);
              reply({ uid: active?.uid ?? null });
              break;
            }
            case 'app.pickFile': {
              fileDialogSeq++;
              if (fileDialogSeq === 1) reply({ paths: ['/root/a.txt', '/root/b.txt'] });
              else if (fileDialogSeq === 2) reply({ paths: ['/root/saved.txt'] });
              else if (fileDialogSeq === 3) reply({ paths: ['/root'] });
              else reply({ cancel: true });
              break;
            }
            case 'app.confirmDialog': {
              // Also use confirmDialog as a trigger to test app.closing cancellation then approval.
              reply({ ok: String(params.message ?? '').includes('yes') });
              break;
            }
            case 'app.allowClose': {
              const w = wins.get(String(params.uid));
              if (w && params.allow) {
                w.closed = true;
                send(msg.session, { event: 'app.closed', params: { uid: w.uid } });
              } else if (w && closeAttempts === 1) {
                // Trigger a second user close attempt now that the first was vetoed.
                closeAttempts++;
                setTimeout(() => send(msg.session, { event: 'app.closing', params: { uid: w.uid } }), 20);
              }
              break;
            }
            case 'app.closeWindow': {
              const w = wins.get(String(params.uid));
              if (w && !w.closed) {
                // Route a special trigger uid to simulate user clicking the X button (app.closing).
                if (params.force) {
                  w.closed = true;
                  reply({ ok: true });
                  send(msg.session, { event: 'app.closed', params: { uid: w.uid } });
                }
              } else {
                reply({ ok: true });
              }
              break;
            }
            default:
              reply({ ok: true });
          }

          // When the test sets title to '__TRIGGER_USER_CLOSE__', simulate user clicking X on the window.
          if (req.method === 'app.setTitle' && params.title === '__TRIGGER_USER_CLOSE__') {
            closeAttempts = 1;
            setTimeout(() => send(msg.session, { event: 'app.closing', params: { uid: String(params.uid) } }), 20);
          }
        };
      };

      const kernel = new Kernel({ platform });
      kernel.start();
      try {
        await mountImage(kernel, await rootfsImage(true));
        copyHostDirToKernel(kernel, join(pywebviewDir!, 'site-packages'), '/opt/pywebview-site');

        // Also create a local HTML page + asset to verify BottleServer (http_server=True) and _HtmlStoreServer.
        kernel.writeFile('/tmp/local_app/index.html', '<!doctype html><h1>Local Bottle Page</h1>');
        kernel.writeFile('/tmp/local_app/asset.txt', 'static-asset-ok');

        kernel.writeFile(
          '/tmp/test_pywebview.py',
          `import json, os, sys, threading, time, urllib.request
import webview
from webview.errors import JavascriptException

# 1. Verify _h5box_pywebview.pth registered 'h5box' in webview.guilib.GUI_TYPES
assert 'h5box' in sys.modules['webview.guilib'].GUI_TYPES

class Nested:
    def double(self, n):
        return n * 2

class Api:
    def __init__(self):
        self.nested = Nested()
        self.count = 0

    def inc(self, delta):
        self.count += delta
        with open('/tmp/pywebview-count.txt', 'w') as f:
            f.write(str(self.count))
        return self.count

    def boom(self):
        raise RuntimeError('api-failure')

def extra_fn(name):
    return f'hi {name}'

events_seen = []
closing_calls = [0]
results = {}

api = Api()
win = webview.create_window(
    'Init Title',
    html='<!doctype html><h1>Inline HTML</h1>',
    js_api=api,
    width=500,
    height=360,
    x=30,
    y=40,
)
win.expose(extra_fn)

def on_before_load():
    # Calling an RPC inside synchronous before_load must not deadlock _read_loop.
    events_seen.append('before_load')
    win.set_title('From BeforeLoad')

def on_loaded():
    events_seen.append('loaded')

def on_resized(w, h):
    events_seen.append(('resized', w, h))

def on_moved(x, y):
    events_seen.append(('moved', x, y))

def on_minimized():
    events_seen.append('minimized')

def on_maximized():
    events_seen.append('maximized')

def on_restored():
    events_seen.append('restored')

def on_closing():
    closing_calls[0] += 1
    events_seen.append(('closing', closing_calls[0]))
    if closing_calls[0] == 1:
        # First attempt: veto close (and verify RPC inside closing handler does not deadlock)
        win.set_title('Vetoed Once')
        return False
    return True

def on_closed():
    events_seen.append('closed')

win.events.before_load += on_before_load
win.events.loaded += on_loaded
win.events.resized += on_resized
win.events.moved += on_moved
win.events.minimized += on_minimized
win.events.maximized += on_maximized
win.events.restored += on_restored
win.events.closing += on_closing
win.events.closed += on_closed

def driver(w):
    assert w.events.loaded.wait(15), 'initial loaded timeout'
    results['renderer'] = webview.renderer
    results['screens'] = [(s.width, s.height) for s in webview.screens]
    results['active_uid'] = webview.active_window().uid if webview.active_window() else None

    # Fetch the served inline HTML from _HtmlStoreServer to verify real loopback HTTP delivery.
    cur_url = w.get_current_url()
    results['html_url'] = cur_url
    with urllib.request.urlopen(cur_url, timeout=5) as resp:
        results['html_body'] = resp.read().decode('utf-8')

    # evaluate_js: value, object, JavascriptException, and Promise callback.
    results['eval_sum'] = w.evaluate_js('21 + 21')
    results['eval_obj'] = w.evaluate_js('({ok: true, list: [1, 2, 3]})')
    try:
        w.evaluate_js('throw new TypeError("js-boom")')
        results['eval_exc'] = 'did-not-throw'
    except JavascriptException as exc:
        results['eval_exc'] = str(exc.args[0].get('name')) + ':' + str(exc.args[0].get('message'))

    # js_api + nested object + expose + rejection through real upstream api.js!
    async_done = threading.Event()
    async_box = {}
    def on_async(res):
        async_box['val'] = res
        async_done.set()

    w.evaluate_js('''
      (async () => {
        const c1 = await window.pywebview.api.inc(3);
        const c2 = await window.pywebview.api.inc(4);
        const dbl = await window.pywebview.api.nested.double(9);
        const hi = await window.pywebview.api.extra_fn("h5box");
        let errMsg = "";
        try { await window.pywebview.api.boom(); } catch (e) { errMsg = e.message; }
        return { c1, c2, dbl, hi, errMsg };
      })()
    ''', callback=on_async)
    assert async_done.wait(15), 'async pywebview.api callback timeout'
    results['api_roundtrip'] = async_box['val']

    # Late expose() after page load.
    def late_fn(x):
        return x + 100
    w.expose(late_fn)
    late_done = threading.Event()
    late_box = {}
    w.evaluate_js('window.pywebview.api.late_fn(23)', callback=lambda v: (late_box.setdefault('v', v), late_done.set()))
    assert late_done.wait(10), 'late expose timeout'
    results['late_expose'] = late_box['v']

    # Window geometry & state controls.
    w.set_title('Renamed')
    w.resize(620, 440)
    w.move(80, 90)
    results['size'] = (w.width, w.height)
    results['pos'] = (w.x, w.y)
    w.minimize()
    w.restore()
    w.maximize()
    w.restore()
    w.toggle_fullscreen()
    w.toggle_fullscreen()
    w.hide()
    w.show()

    # load_html with base_uri serving static asset from /tmp/local_app.
    w.load_html('<h1>Page Two</h1>', base_uri='file:///tmp/local_app/index.html')
    assert w.events.loaded.wait(15), 'load_html loaded timeout'
    asset_url = w.get_current_url() + 'asset.txt'
    with urllib.request.urlopen(asset_url, timeout=5) as resp:
        results['asset'] = resp.read().decode('utf-8')

    # File dialogs (open multiple, save, folder, cancel) & confirmation dialog.
    results['dlg_open'] = w.create_file_dialog(webview.FileDialog.OPEN, directory='/root', allow_multiple=True, file_types=('Text (*.txt;*.md)',))
    results['dlg_save'] = w.create_file_dialog(webview.FileDialog.SAVE, directory='/root', save_filename='out.txt')
    results['dlg_folder'] = w.create_file_dialog(webview.FileDialog.FOLDER, directory='/root')
    results['dlg_cancel'] = w.create_file_dialog(webview.FileDialog.OPEN)
    results['confirm_yes'] = w.create_confirmation_dialog('Q', 'say yes')
    results['confirm_no'] = w.create_confirmation_dialog('Q', 'say no')

    # Trigger simulated user window close: first vetoed by on_closing, second allowed.
    w.set_title('__TRIGGER_USER_CLOSE__')

webview.start(driver, win)
# Wait briefly for async event threads to finish appending.
time.sleep(0.1)
results['events'] = events_seen
results['count_file'] = open('/tmp/pywebview-count.txt').read()
print('RESULT_JSON:' + json.dumps(results))
`,
        );

        const r = await run(kernel, {
          path: '/usr/bin/python3',
          argv: ['python3', '/tmp/test_pywebview.py'],
          env: { ...ENV, PYTHONPATH: '/opt/pywebview-site' },
          cwd: '/root',
          timeoutMs: 60000,
        });
        assert.equal(r.code, 0, `exit ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
        const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT_JSON:'));
        assert.ok(line, `missing RESULT_JSON in stdout:\n${r.stdout}`);
        const res = JSON.parse(line.slice('RESULT_JSON:'.length));

        assert.equal(res.renderer, 'h5box');
        assert.deepEqual(res.screens, [[1280, 800]]);
        assert.equal(res.active_uid, 'master');
        assert.match(res.html_body, /Inline HTML/);
        assert.equal(res.eval_sum, 42);
        assert.deepEqual(res.eval_obj, { ok: true, list: [1, 2, 3] });
        assert.equal(res.eval_exc, 'TypeError:js-boom');
        assert.deepEqual(res.api_roundtrip, { c1: 3, c2: 7, dbl: 18, hi: 'hi h5box', errMsg: 'api-failure' });
        assert.equal(res.late_expose, 123);
        assert.deepEqual(res.size, [620, 440]);
        assert.deepEqual(res.pos, [80, 90]);
        assert.equal(res.asset, 'static-asset-ok');
        assert.deepEqual(res.dlg_open, ['/root/a.txt', '/root/b.txt']);
        assert.deepEqual(res.dlg_save, ['/root/saved.txt']);
        assert.deepEqual(res.dlg_folder, ['/root']);
        assert.equal(res.dlg_cancel, null);
        assert.equal(res.confirm_yes, true);
        assert.equal(res.confirm_no, false);
        assert.equal(res.count_file, '7');

        // Verify all key lifecycle events fired, including closing veto + allow + closed.
        assert.ok(res.events.includes('before_load'));
        assert.ok(res.events.includes('loaded'));
        assert.ok(res.events.some((e: unknown) => Array.isArray(e) && e[0] === 'resized' && e[1] === 620 && e[2] === 440));
        assert.ok(res.events.some((e: unknown) => Array.isArray(e) && e[0] === 'moved' && e[1] === 80 && e[2] === 90));
        assert.ok(res.events.includes('minimized'));
        assert.ok(res.events.includes('maximized'));
        assert.ok(res.events.includes('restored'));
        assert.ok(res.events.some((e: unknown) => Array.isArray(e) && e[0] === 'closing' && e[1] === 1));
        assert.ok(res.events.some((e: unknown) => Array.isArray(e) && e[0] === 'closing' && e[1] === 2));
        assert.ok(res.events.includes('closed'));

        // Verify pickFile RPC received expected kind, multiple, currentFolder, currentName, filters.
        const picks = rpcLog.filter((c) => c.method === 'app.pickFile');
        assert.equal(picks.length, 4);
        assert.equal(picks[0].params.kind, 'open');
        assert.equal(picks[0].params.multiple, true);
        assert.equal(picks[0].params.currentFolder, '/root');
        assert.deepEqual(picks[0].params.filters, [{ name: 'Text', patterns: ['*.txt', '*.md'], mimes: [] }]);
        assert.equal(picks[1].params.kind, 'save');
        assert.equal(picks[1].params.currentName, 'out.txt');
        assert.equal(picks[2].params.kind, 'folder');

        // Verify BottleServer local-file serving (http_server=True) also works end-to-end.
        kernel.writeFile(
          '/tmp/test_bottle.py',
          `import urllib.request, webview
win = webview.create_window('Bottle', url='/tmp/local_app/index.html')
body = []
def go(w):
    assert w.events.loaded.wait(15)
    with urllib.request.urlopen(w.get_current_url(), timeout=5) as resp:
        body.append(resp.read().decode('utf-8'))
    w.destroy()
webview.start(go, win, http_server=True, gui='h5box')
print('BOTTLE_BODY:' + body[0])
`,
        );
        const r2 = await run(kernel, {
          path: '/usr/bin/python3',
          argv: ['python3', '/tmp/test_bottle.py'],
          env: { ...ENV, PYTHONPATH: '/opt/pywebview-site' },
          cwd: '/root',
          timeoutMs: 60000,
        });
        assert.equal(r2.code, 0, `exit ${r2.code}\nstdout:\n${r2.stdout}\nstderr:\n${r2.stderr}`);
        assert.match(r2.stdout, /BOTTLE_BODY:<!doctype html><h1>Local Bottle Page<\/h1>/);
      } finally {
        kernel.stop();
      }
    });

    it('supports Stage 3 capabilities: protocolVersion 1, multi-window lifecycle, menu tree & callbacks, frameless/dragRegion, FilesDropped pywebviewFullPath, and messageDialog', async () => {
      const created: Record<string, Record<string, unknown>> = {};
      const moveCalls: Record<string, unknown>[] = [];
      const messageDialogs: Record<string, unknown>[] = [];
      const openVersions: unknown[] = [];
      const wins = new Map<string, { uid: string; ctx: vm.Context; closed: boolean }>();

      const platform = createNodePlatform({ log: quiet });
      platform.requestBrowser = (port) => {
        const send = (session: number, payload: unknown): void => {
          port.postMessage({ type: 'send', session, data: JSON.stringify(payload) } satisfies BrowserToKernel);
        };
        const makeCtx = (session: number, uid: string, bindings: string[], initScripts: string[]): vm.Context => {
          const listeners = new Map<string, ((ev: unknown) => void)[]>();
          class EventTargetStub {}
          class EventStub {
            type: string;
            constructor(type: string) {
              this.type = type;
            }
          }
          class WindowStub extends EventTargetStub {}
          class NodeStub extends EventTargetStub {}
          class DocumentStub extends NodeStub {}
          class ElementStub extends NodeStub {}
          class HTMLElementStub extends ElementStub {}
          const docEl = Object.assign(new HTMLElementStub(), {
            nodeType: 1,
            tagName: 'HTML',
            children: [],
            ondrop: null as unknown,
            onclick: null as unknown,
            addEventListener(type: string, fn: (ev: unknown) => void) {
              const list = listeners.get(type) ?? [];
              list.push(fn);
              listeners.set(type, list);
            },
            removeEventListener() {},
            dispatchEvent(ev: { type: string }) {
              for (const fn of listeners.get(ev.type) ?? []) fn(ev);
              return true;
            },
          });
          const doc = Object.assign(new DocumentStub(), {
            title: '',
            cookie: '',
            ondrop: null as unknown,
            onclick: null as unknown,
            documentElement: docEl,
            head: { appendChild() {} },
            body: docEl,
            createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
            querySelector: () => docEl,
            querySelectorAll: () => [docEl],
            addEventListener: docEl.addEventListener,
            removeEventListener: docEl.removeEventListener,
            dispatchEvent: docEl.dispatchEvent,
          });
          const sandbox: Record<string, unknown> = {
            console,
            setTimeout,
            clearTimeout,
            document: doc,
            navigator: { userAgent: 'h5box-test' },
            location: { href: 'http://localhost/' },
            EventTarget: EventTargetStub,
            Event: EventStub,
            Window: WindowStub,
            Node: NodeStub,
            Element: ElementStub,
            HTMLElement: HTMLElementStub,
            CustomEvent: class CustomEvent extends EventStub {
              detail: unknown;
              constructor(type: string, init?: { detail?: unknown }) {
                super(type);
                this.detail = init?.detail;
              }
            },
            addEventListener: docEl.addEventListener,
            dispatchEvent: docEl.dispatchEvent,
          };
          sandbox.window = sandbox;
          sandbox.self = sandbox;
          sandbox.globalThis = sandbox;
          for (const b of bindings) {
            sandbox[b] = (payload: string) => {
              send(session, { event: 'app.bindingCalled', params: { uid, name: b, payload: String(payload) } });
            };
          }
          const ctx = vm.createContext(sandbox);
          for (const src of initScripts) vm.runInContext(src, ctx);
          return ctx;
        };

        port.onmessage = (ev: MessageEvent) => {
          const msg = ev.data as KernelToBrowser;
          if (msg.type === 'open') {
            openVersions.push(msg.protocolVersion);
            port.postMessage({
              type: 'ready',
              session: msg.session,
              data: JSON.stringify({ type: 'ready', protocolVersion: 1, capabilities: ['multiWindow', 'frameless', 'dragRegion', 'menu', 'fileDrop', 'messageDialog'] }),
            } satisfies BrowserToKernel);
            return;
          }
          if (msg.type !== 'msg') return;
          const req = JSON.parse(msg.data) as { id?: number; method: string; params?: Record<string, unknown> };
          const p = req.params ?? {};
          const reply = (result: unknown) => {
            if (typeof req.id === 'number') send(msg.session, { id: req.id, result });
          };
          switch (req.method) {
            case 'app.createWindow': {
              const uid = String(p.uid);
              created[uid] = p;
              const ctx = makeCtx(
                msg.session,
                uid,
                Array.isArray(p.bindings) ? (p.bindings as string[]) : [],
                Array.isArray(p.initScripts) ? (p.initScripts as string[]) : [],
              );
              wins.set(uid, { uid, ctx, closed: false });
              reply({ uid, winId: uid, displayId: wins.size, x: 20, y: 30, width: Number(p.width || 400), height: Number(p.height || 300) });
              queueMicrotask(() => send(msg.session, { event: 'app.loaded', params: { uid, url: String(p.url || '') } }));
              break;
            }
            case 'app.evaluateJs': {
              const w = wins.get(String(p.uid));
              if (!w) {
                reply({ value: null });
                break;
              }
              try {
                const value = vm.runInContext(String(p.script ?? ''), w.ctx);
                reply({ value: value === undefined ? null : value });
              } catch (err) {
                reply({ exception: String((err as Error)?.message ?? err) });
              }
              break;
            }
            case 'app.move':
              moveCalls.push(p);
              reply({ ok: true });
              break;
            case 'app.messageDialog':
              messageDialogs.push(p);
              reply({ ok: true });
              break;
            case 'app.setTitle': {
              const uid = String(p.uid);
              if (p.title === '__TRIGGER_STAGE3__') {
                // 1. Trigger a nested menu click (m2 = Sub -> Deep Action)
                const menu = created[uid]?.menu as { items?: { type: string; id?: string; items?: { id?: string }[] }[] }[] | undefined;
                const deepId = menu?.[0]?.items?.find((it) => it.type === 'submenu')?.items?.[0]?.id;
                if (deepId) send(msg.session, { event: 'app.menuClicked', params: { uid, id: deepId } });
                // 2. Simulate customize.js firing pywebviewMoveWindow -> backend must ignore it (no app.move)
                send(msg.session, {
                  event: 'app.bindingCalled',
                  params: { uid, name: '__h5boxPywebviewBridge', payload: JSON.stringify({ funcName: 'pywebviewMoveWindow', params: [999, 888], id: 'move' }) },
                });
                // 3. Simulate window.alert() -> backend must route to app.messageDialog
                send(msg.session, {
                  event: 'app.bindingCalled',
                  params: { uid, name: '__h5boxPywebviewBridge', payload: JSON.stringify({ funcName: '_pywebviewAlert', params: 'hello alert', id: 'alert' }) },
                });
                // 4. Simulate capture-ordered file drop: app.filesDropped followed immediately by pywebviewEventHandler drop
                send(msg.session, {
                  event: 'app.filesDropped',
                  params: { uid, paths: ['/tmp/dropped_sample.txt'], x: 50, y: 60 },
                });
                send(msg.session, {
                  event: 'app.bindingCalled',
                  params: {
                    uid,
                    name: '__h5boxPywebviewBridge',
                    payload: JSON.stringify({
                      funcName: 'pywebviewEventHandler',
                      params: {
                        nodeId: 'document',
                        event: { type: 'drop', dataTransfer: { files: [{ name: 'dropped_sample.txt' }] } },
                      },
                      id: 'ev1',
                    }),
                  },
                });
              }
              reply({ ok: true });
              break;
            }
            case 'app.closeWindow': {
              const w = wins.get(String(p.uid));
              if (w) {
                w.closed = true;
                reply({ ok: true });
                send(msg.session, { event: 'app.closed', params: { uid: w.uid } });
              } else reply({ ok: true });
              break;
            }
            default:
              reply({ ok: true });
          }
        };
      };

      const kernel = new Kernel({ platform });
      kernel.start();
      try {
        await mountImage(kernel, await rootfsImage(true));
        copyHostDirToKernel(kernel, join(pywebviewDir!, 'site-packages'), '/opt/pywebview-site');
        kernel.writeFile('/tmp/dropped_sample.txt', 'dropped-content-pywebview-s3');

        kernel.writeFile(
          '/tmp/test_pywebview_s3.py',
          `import json, threading, time
import webview
from webview.menu import Menu, MenuAction, MenuSeparator

webview.settings['DRAG_REGION_SELECTOR'] = '.custom-titlebar'
webview.settings['DRAG_REGION_DIRECT_TARGET_ONLY'] = True

menu_hits = []
drop_box = {}
drop_ev = threading.Event()
menu_ev = threading.Event()

def on_deep_action():
    menu_hits.append('deep-clicked')
    menu_ev.set()

app_menu = [
    Menu('File', [
        MenuAction('Open', lambda: menu_hits.append('open')),
        MenuSeparator(),
        Menu('More', [MenuAction('Deep Action', on_deep_action)]),
    ])
]

w_main = webview.create_window(
    'Main Frameless',
    html='<div class="custom-titlebar">Drag</div>',
    frameless=True,
    easy_drag=True,
    width=420,
    height=300,
)
w_child = webview.create_window('Second Window', html='<h1>Child</h1>', width=300, height=200)

def on_drop(e):
    files = e.get('dataTransfer', {}).get('files', [])
    full = files[0].get('pywebviewFullPath') if files else None
    drop_box['path'] = full
    drop_box['content'] = open(full).read() if full else None
    drop_ev.set()

def driver(w1, w2):
    assert w1.events.loaded.wait(15), 'w1 loaded timeout'
    assert w2.events.loaded.wait(15), 'w2 loaded timeout'
    # Register a DOM drop listener directly on document (increments _dnd_state['num_listeners'])
    w1.dom.document.events.drop += on_drop
    # Create a third window dynamically after start()
    w3 = webview.create_window('Dynamic Third', html='<h1>Dynamic</h1>', width=260, height=180)
    assert w3.events.loaded.wait(15), 'w3 loaded timeout'

    w1.set_title('__TRIGGER_STAGE3__')
    assert menu_ev.wait(10), 'menu callback timeout'
    assert drop_ev.wait(10), 'drop handler timeout'

    # Close master FIRST to verify loop stays alive while child windows remain open
    w1.destroy()
    time.sleep(0.05)
    assert not w2.events.closed.is_set() and not w3.events.closed.is_set()
    w2.destroy()
    w3.destroy()

webview.start(driver, (w_main, w_child), menu=app_menu, gui='h5box')
print('S3_JSON:' + json.dumps({'menu_hits': menu_hits, 'drop': drop_box}))
`,
        );

        const r = await run(kernel, {
          path: '/usr/bin/python3',
          argv: ['python3', '/tmp/test_pywebview_s3.py'],
          env: { ...ENV, PYTHONPATH: '/opt/pywebview-site' },
          cwd: '/root',
          timeoutMs: 60000,
        });
        assert.equal(r.code, 0, `exit ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
        const line = r.stdout.split('\n').find((l) => l.startsWith('S3_JSON:'));
        assert.ok(line, `missing S3_JSON:\n${r.stdout}`);
        const out = JSON.parse(line.slice('S3_JSON:'.length));

        assert.deepEqual(openVersions, [1]);
        assert.equal(Object.keys(created).length, 3, 'opened master + initial child + dynamic child');
        assert.equal(created.master.frameless, true);
        assert.equal(created.master.easyDrag, true);
        assert.equal(created.master.dragSelector, '.custom-titlebar');
        assert.equal(created.master.dragDirectOnly, true);
        assert.ok(Array.isArray(created.master.menu) && created.master.menu.length === 1);
        assert.equal(moveCalls.length, 0, 'customize.js pywebviewMoveWindow must be ignored');
        assert.equal(messageDialogs.length, 1, '_pywebviewAlert routed to app.messageDialog');
        assert.equal(messageDialogs[0].message, 'hello alert');
        assert.deepEqual(out.menu_hits, ['deep-clicked']);
        assert.deepEqual(out.drop, { path: '/tmp/dropped_sample.txt', content: 'dropped-content-pywebview-s3' });
      } finally {
        kernel.stop();
      }
    });
  },
);

