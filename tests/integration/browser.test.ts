// Integration tests for the in-box fake Chromium executable (`toolbox chrome`)
// and the kernel browser bridge (/run/h5box/browser, src/kernel/browser.ts).

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { displayCall } from '../../src/kernel/display.ts';
import { dropStorage } from '../../src/kernel/service.ts';
import { Kernel, createNodePlatform, installFile, run } from '../../src/node/index.ts';
import {
  APP_CAPABILITIES,
  APP_PROTOCOL_VERSION,
  type BrowserToKernel,
  type KernelToBrowser,
} from '../../src/shared/browser.ts';
import { NODE_RUNTIME, USERLAND_DIR } from './helpers.ts';

const quiet = (level: string, msg: string): unknown => level === 'error' && process.stderr.write(`${msg}\n`);

function bootWithBrowser(requestBrowser?: (port: MessagePort) => void): Kernel {
  const platform = createNodePlatform({ log: quiet });
  if (requestBrowser) platform.requestBrowser = requestBrowser;
  const kernel = new Kernel({ platform, jsExecutables: true });
  kernel.start();
  installFile(kernel, join(USERLAND_DIR, 'bin/toolbox.wasm'), '/bin/toolbox');
  kernel.writeFile('/opt/google/chrome/chrome', '#!/bin/toolbox chrome\n');
  kernel.chmodPath('/opt/google/chrome/chrome', 0o755);
  return kernel;
}

describe('browser bridge & fake Chromium', () => {
  it('prints version and rejects --remote-debugging-port cleanly', async () => {
    const kernel = bootWithBrowser();
    try {
      const ver = await run(kernel, { path: '/opt/google/chrome/chrome', argv: ['chrome', '--version'], timeoutMs: 10000 });
      assert.equal(ver.code, 0, ver.stderr);
      assert.match(ver.stdout, /^Chromium \d+\.\d+\.\d+\.\d+ h5box\n$/);

      const portErr = await run(kernel, {
        path: '/opt/google/chrome/chrome',
        argv: ['chrome', '--remote-debugging-port=9222'],
        timeoutMs: 10000,
      });
      assert.equal(portErr.code, 1);
      assert.match(portErr.stderr, /--remote-debugging-port is not supported/);
    } finally {
      kernel.stop();
    }
  });

  it('reports a clear error in headless Node when no browser page is attached', async () => {
    const kernel = bootWithBrowser();
    try {
      const r = await run(kernel, {
        path: '/opt/google/chrome/chrome',
        argv: ['chrome', '--headless', '--remote-debugging-pipe'],
        timeoutMs: 10000,
      });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /no browser page is attached/);
    } finally {
      kernel.stop();
    }
  });

  it('forwards fd 3/4 CDP frames including 400 KB messages, readFile, concurrent sessions, and clean close', async (t) => {
    if (!existsSync(NODE_RUNTIME)) return t.skip('node.jsexe not built');

    const opened: { session: number; pid: number; argv: string[] }[] = [];
    const closed: number[] = [];
    let bridgePort: MessagePort | null = null;
    const readFileReplies = new Map<number, (r: { bytes?: Uint8Array; error?: string }) => void>();
    let nextReadId = 1;

    const readBoxFile = (path: string): Promise<{ bytes?: Uint8Array; error?: string }> =>
      new Promise((resolve) => {
        const id = nextReadId++;
        readFileReplies.set(id, resolve);
        bridgePort!.postMessage({ type: 'readFile', id, path } satisfies BrowserToKernel);
      });

    const kernel = bootWithBrowser((port) => {
      bridgePort = port;
      port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as KernelToBrowser;
        if (msg.type === 'open') {
          opened.push({ session: msg.session, pid: msg.pid, argv: msg.argv });
          port.postMessage({ type: 'ready', session: msg.session } satisfies BrowserToKernel);
        } else if (msg.type === 'msg') {
          const cdp = JSON.parse(msg.data) as { id: number; method: string; params?: { big?: string } };
          if (cdp.method === 'Browser.getVersion') {
            port.postMessage({ type: 'send', session: msg.session, data: JSON.stringify({ id: cdp.id, result: { product: 'h5box-test' } }) } satisfies BrowserToKernel);
          } else if (cdp.method === 'Echo.big') {
            port.postMessage({
              type: 'send',
              session: msg.session,
              data: JSON.stringify({ id: cdp.id, result: { len: cdp.params?.big?.length ?? 0, tail: cdp.params?.big?.slice(-8) ?? '', reply: 'R'.repeat(200_000) } }),
            } satisfies BrowserToKernel);
          } else if (cdp.method === 'Browser.close') {
            port.postMessage({ type: 'send', session: msg.session, data: JSON.stringify({ id: cdp.id, result: {} }) } satisfies BrowserToKernel);
            port.postMessage({ type: 'close', session: msg.session } satisfies BrowserToKernel);
          }
        } else if (msg.type === 'close') {
          closed.push(msg.session);
        } else if (msg.type === 'file') {
          const fn = readFileReplies.get(msg.id);
          readFileReplies.delete(msg.id);
          fn?.({ bytes: msg.bytes, error: msg.error });
        }
      };
    });

    try {
      installFile(kernel, NODE_RUNTIME, '/usr/bin/node');
      kernel.writeFile('/tmp/upload.txt', 'hello from box fs\n');
      kernel.writeFile(
        '/tmp/driver.js',
        `
const { spawn } = require('child_process');
function startChrome(tag) {
  const cp = spawn('/opt/google/chrome/chrome', ['--headless', '--remote-debugging-pipe', '--unknown-test=' + tag], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  cp.stdio[4].on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\\0')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg.result); }
    }
  });
  const call = (method, params) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    cp.stdio[3].write(JSON.stringify({ id, method, params }) + '\\0');
  });
  const exited = new Promise((resolve) => cp.on('exit', (code) => resolve(code)));
  return { call, exited };
}
(async () => {
  const a = startChrome('A');
  const b = startChrome('B');
  const va = await a.call('Browser.getVersion');
  const vb = await b.call('Browser.getVersion');
  const big = 'X'.repeat(400_000) + 'TAIL1234';
  const echoA = await a.call('Echo.big', { big });
  await a.call('Browser.close');
  const codeA = await a.exited;
  // Session B stays alive after A closes.
  const vb2 = await b.call('Browser.getVersion');
  await b.call('Browser.close');
  const codeB = await b.exited;
  console.log(JSON.stringify({ va, vb, vb2, echoLen: echoA.len, echoTail: echoA.tail, replyLen: echoA.reply.length, codeA, codeB }));
})().catch((e) => { console.error(e); process.exit(1); });
`,
      );

      const r = await run(kernel, { path: '/usr/bin/node', argv: ['node', '/tmp/driver.js'], timeoutMs: 30000 });
      assert.equal(r.code, 0, r.stderr);
      const out = JSON.parse(r.stdout.trim());
      assert.deepEqual(out, {
        va: { product: 'h5box-test' },
        vb: { product: 'h5box-test' },
        vb2: { product: 'h5box-test' },
        echoLen: 400_008,
        echoTail: 'TAIL1234',
        replyLen: 200_000,
        codeA: 0,
        codeB: 0,
      });
      assert.equal(opened.length, 2);
      assert.ok(opened.some((o) => o.argv.includes('--unknown-test=A')));
      assert.ok(opened.some((o) => o.argv.includes('--unknown-test=B')));
      // The kernel posts 'close' when it reads the end of a session's socket, which can come after the process has exited.
      for (const end = performance.now() + 5000; closed.length < 2 && performance.now() < end; ) await new Promise((r) => setTimeout(r, 10));
      assert.equal(closed.length, 2);

      // Verify readFile over the bridge port.
      const file = await readBoxFile('/tmp/upload.txt');
      assert.equal(new TextDecoder().decode(file.bytes), 'hello from box fs\n');
      const missing = await readBoxFile('/tmp/does-not-exist');
      assert.ok(missing.error);
    } finally {
      kernel.stop();
    }
  });
});

describe('App Protocol v1 direct tests (without pywebview)', () => {
  it('negotiates protocolVersion, reports structured errors, mounts dropped files read-only, and bridges Display clipboard', async (t) => {
    if (!existsSync(NODE_RUNTIME)) return t.skip('node.jsexe not built');

    let bridgePort: MessagePort | null = null;
    const dropWaiters = new Map<number, (r: { dir?: string; paths?: string[]; error?: string }) => void>();
    const clipWaiters = new Map<number, (r: { text?: string | null; error?: string }) => void>();
    let nextBridgeId = 1;
    const windows = new Map<string, { uid: string; title: string; url: string; menu: unknown[]; dragRegion: unknown }>();
    const closedSessions: number[] = [];

    const kernel = bootWithBrowser((port) => {
      bridgePort = port;
      const send = (session: number, payload: unknown): void => {
        port.postMessage({ type: 'send', session, data: JSON.stringify(payload) } satisfies BrowserToKernel);
      };
      const mountDrop = (files: { path: string; blob: Blob | null }[]): Promise<{ dir?: string; paths?: string[]; error?: string }> =>
        new Promise((resolve) => {
          const id = nextBridgeId++;
          dropWaiters.set(id, resolve);
          port.postMessage({ type: 'mountDrop', id, files } satisfies BrowserToKernel);
        });
      const readClip = (): Promise<{ text?: string | null; error?: string }> =>
        new Promise((resolve) => {
          const id = nextBridgeId++;
          clipWaiters.set(id, resolve);
          port.postMessage({ type: 'readClipboard', id } satisfies BrowserToKernel);
        });
      const writeClip = (text: string): Promise<{ text?: string | null; error?: string }> =>
        new Promise((resolve) => {
          const id = nextBridgeId++;
          clipWaiters.set(id, resolve);
          port.postMessage({ type: 'writeClipboard', id, text } satisfies BrowserToKernel);
        });

      port.onmessage = async (ev: MessageEvent) => {
        const msg = ev.data as KernelToBrowser;
        if (msg.type === 'mountedDrop') {
          const fn = dropWaiters.get(msg.id);
          dropWaiters.delete(msg.id);
          fn?.({ dir: msg.dir, paths: msg.paths, error: msg.error });
          return;
        }
        if (msg.type === 'clipboard') {
          const fn = clipWaiters.get(msg.id);
          clipWaiters.delete(msg.id);
          fn?.({ text: msg.text, error: msg.error });
          return;
        }
        if (msg.type === 'close') {
          closedSessions.push(msg.session);
          return;
        }
        if (msg.type === 'open') {
          assert.equal(msg.mode, 'app');
          const ver = msg.protocolVersion === undefined ? APP_PROTOCOL_VERSION : msg.protocolVersion;
          if (ver !== APP_PROTOCOL_VERSION) {
            port.postMessage({
              type: 'error',
              session: msg.session,
              code: 'UNSUPPORTED_VERSION',
              message: `Unsupported version ${String(ver)}`,
              supportedVersions: [APP_PROTOCOL_VERSION],
            } satisfies BrowserToKernel);
            return;
          }
          port.postMessage({
            type: 'ready',
            session: msg.session,
            data: JSON.stringify({ type: 'ready', protocolVersion: APP_PROTOCOL_VERSION, capabilities: APP_CAPABILITIES }),
          } satisfies BrowserToKernel);
          return;
        }
        if (msg.type !== 'msg') return;
        const req = JSON.parse(msg.data) as { id?: number; method?: string; params?: Record<string, unknown> };
        const id = req.id;
        const params = req.params ?? {};
        if (req.method === 'app.createWindow') {
          const uid = String(params.uid || `w${windows.size + 1}`);
          if (windows.has(uid)) {
            send(msg.session, { id, error: { code: 'EEXIST', message: `duplicate ${uid}` } });
            return;
          }
          windows.set(uid, { uid, title: String(params.title || ''), url: String(params.url || 'about:blank'), menu: (params.menu as unknown[]) || [], dragRegion: params.dragRegion ?? null });
          send(msg.session, { id, result: { uid, winId: uid, displayId: windows.size, x: 0, y: 0, width: 400, height: 300 } });
        } else if (req.method === 'app.listWindows') {
          send(msg.session, { id, result: { windows: [...windows.values()] } });
        } else if (req.method === 'app.writeClipboard') {
          const r = await writeClip(String(params.text ?? ''));
          if (r.error) send(msg.session, { id, error: { code: 'NO_DISPLAY', message: r.error } });
          else send(msg.session, { id, result: { ok: true } });
        } else if (req.method === 'app.readClipboard') {
          const r = await readClip();
          if (r.error) send(msg.session, { id, error: { code: 'NO_DISPLAY', message: r.error } });
          else send(msg.session, { id, result: { text: r.text ?? null } });
        } else if (req.method === 'test.triggerDrop') {
          const mounted = await mountDrop([
            { path: 'note.txt', blob: new Blob(['dropped-bytes-v1\n'], { type: 'text/plain' }) },
            { path: 'sub', blob: null },
            { path: 'sub/inner.txt', blob: new Blob(['inner-v1'], { type: 'text/plain' }) },
          ]);
          const bad = await mountDrop([{ path: '../escape.txt', blob: new Blob(['x']) }]);
          send(msg.session, { id, result: { mounted, badError: bad.error || null } });
          if (mounted.paths) {
            send(msg.session, { event: 'app.filesDropped', params: { uid: 'w1', paths: mounted.paths, x: 12, y: 34 } });
          }
        } else if (req.method === 'app.setTitle') {
          const w = windows.get(String(params.uid));
          if (!w) send(msg.session, { id, error: { code: 'ENOENT', message: `No app window "${String(params.uid)}"` } });
          else {
            w.title = String(params.title || '');
            send(msg.session, { id, result: { ok: true } });
          }
        } else {
          send(msg.session, { id, error: { code: 'UNKNOWN_METHOD', message: `Unknown method "${String(req.method)}"` } });
        }
      };
    });

    const pageCh = new MessageChannel();
    const painterCh = new MessageChannel();
    pageCh.port1.onmessage = () => {};
    painterCh.port1.onmessage = () => {};

    try {
      installFile(kernel, NODE_RUNTIME, '/usr/bin/node');
      const drop = dropStorage(kernel);
      await displayCall(kernel, 'enable', [{ width: 800, height: 600 }], () => {}, drop);
      await displayCall(
        kernel,
        'attach',
        [{ page: pageCh.port2, painter: painterCh.port2, width: 800, height: 600, scale: 1, visible: true, shell: { title: 30, border: 5, panel: 40 }, clipboard: false, desktop: true, lang: 'en' }],
        () => {},
        drop,
      );

      kernel.writeFile(
        '/tmp/direct_proto.js',
        `
const fs = require('node:fs');
const net = require('node:net');

function connectRaw(helloRaw) {
  return new Promise((resolve, reject) => {
    const s = net.createConnection('/run/h5box/browser');
    let buf = Buffer.alloc(0);
    s.on('error', reject);
    s.on('connect', () => s.write(Buffer.from(helloRaw + '\\0', 'utf8')));
    s.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf(0);
      if (idx >= 0) {
        const first = JSON.parse(buf.subarray(0, idx).toString('utf8'));
        const rest = buf.subarray(idx + 1);
        resolve({ sock: s, first, rest });
      }
    });
  });
}

(async () => {
  // 1. Invalid hello -> INVALID_HELLO
  const badJson = await connectRaw('not-json');
  badJson.sock.destroy();

  // 2. Unsupported version -> UNSUPPORTED_VERSION + supportedVersions: [1]
  const badVer = await connectRaw(JSON.stringify({ type: 'hello', mode: 'app', protocolVersion: 99, pid: process.pid }));
  badVer.sock.destroy();

  // 3. Valid v1 handshake -> ready with protocolVersion + capabilities
  const conn = await connectRaw(JSON.stringify({ type: 'hello', mode: 'app', protocolVersion: 1, pid: process.pid }));
  let buf = conn.rest;
  const pending = new Map();
  const events = [];
  let nextId = 1;
  const pump = () => {
    let i;
    while ((i = buf.indexOf(0)) >= 0) {
      const m = JSON.parse(buf.subarray(0, i).toString('utf8'));
      buf = buf.subarray(i + 1);
      if (typeof m.id === 'number') {
        const p = pending.get(m.id);
        if (p) { pending.delete(m.id); p(m); }
      } else if (m.event) {
        events.push(m);
      }
    }
  };
  conn.sock.on('data', (c) => { buf = Buffer.concat([buf, c]); pump(); });
  pump();
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    conn.sock.write(Buffer.from(JSON.stringify({ id, method, params }) + '\\0', 'utf8'));
  });

  const w1 = await rpc('app.createWindow', { uid: 'w1', title: 'One' });
  const w2 = await rpc('app.createWindow', { uid: 'w2', title: 'Two' });
  const dup = await rpc('app.createWindow', { uid: 'w1', title: 'Dup' });
  const list = await rpc('app.listWindows');
  const missing = await rpc('app.setTitle', { uid: 'missing', title: 'X' });
  const unknown = await rpc('app.noSuchMethod', {});

  // Clipboard round-trip through real Display kernel bridge
  const wc = await rpc('app.writeClipboard', { text: 'hello-app-clip-v1' });
  const rc = await rpc('app.readClipboard');

  // Drop read-only mount + file readback + write refusal
  const dropRes = await rpc('test.triggerDrop');
  const p0 = dropRes.result.mounted.paths[0];
  const p1 = dropRes.result.mounted.paths[1];
  const text0 = fs.readFileSync(p0, 'utf8');
  const text1 = fs.readFileSync(p1 + '/inner.txt', 'utf8');
  let writeErr = null;
  try { fs.writeFileSync(p0, 'mutate'); } catch (e) { writeErr = e.code || e.message; }

  conn.sock.end();
  console.log(JSON.stringify({
    badJson: badJson.first,
    badVer: badVer.first,
    ready: conn.first,
    w1: w1.result,
    w2: w2.result,
    dup: dup.error,
    listCount: list.result.windows.length,
    missing: missing.error,
    unknown: unknown.error,
    wc: wc.result,
    rc: rc.result,
    badDropErr: dropRes.result.badError,
    p0,
    text0,
    text1,
    writeErr,
    dropEvent: events.find((e) => e.event === 'app.filesDropped'),
  }));
})().catch((e) => { console.error(e); process.exit(1); });
`,
      );

      const r = await run(kernel, { path: '/usr/bin/node', argv: ['node', '/tmp/direct_proto.js'], timeoutMs: 30000 });
      assert.equal(r.code, 0, r.stderr);
      const out = JSON.parse(r.stdout.trim());
      assert.equal(out.badJson.type, 'error');
      assert.equal(out.badJson.code, 'INVALID_HELLO');
      assert.equal(out.badVer.type, 'error');
      assert.equal(out.badVer.code, 'UNSUPPORTED_VERSION');
      assert.deepEqual(out.badVer.supportedVersions, [1]);
      assert.equal(out.ready.type, 'ready');
      assert.equal(out.ready.protocolVersion, 1);
      assert.ok(Array.isArray(out.ready.capabilities) && out.ready.capabilities.includes('fileDrop'));
      assert.equal(out.listCount, 2);
      assert.equal(out.dup.code, 'EEXIST');
      assert.equal(out.missing.code, 'ENOENT');
      assert.equal(out.unknown.code, 'UNKNOWN_METHOD');
      assert.deepEqual(out.wc, { ok: true });
      assert.deepEqual(out.rc, { text: 'hello-app-clip-v1' });
      assert.ok(out.badDropErr && /invalid path/i.test(out.badDropErr));
      assert.match(out.p0, /^\/run\/user\/0\/drop\/app-1\/note\.txt$/);
      assert.equal(out.text0, 'dropped-bytes-v1\n');
      assert.equal(out.text1, 'inner-v1');
      assert.ok(out.writeErr, 'dropped file mount must be read-only');
      assert.equal(out.dropEvent?.params?.uid, 'w1');
      assert.ok(bridgePort !== null);
      assert.ok(closedSessions.length >= 1, 'kernel notified host on client disconnect');
    } finally {
      pageCh.port1.close();
      painterCh.port1.close();
      kernel.stop();
    }
  });
});

describe('in-box pure-JS webview-nodejs library (userland/webview)', () => {
  it('resolves via CJS require and ESM import from /usr/lib/node/webview-nodejs and runs bind, html, data URL, multi-window, menu, drop, dialogs, and clipboard', async (t) => {
    if (!existsSync(NODE_RUNTIME)) return t.skip('node.jsexe not built');

    const wins = new Map<string, { uid: string; title: string; url: string; ctx: vm.Context; closed: boolean; askClose: boolean; menu: unknown[]; dragRegion: unknown }>();
    let clipText: string | null = null;
    let vetoCount = 0;

    const kernel = bootWithBrowser((port) => {
      const send = (session: number, payload: unknown): void => {
        port.postMessage({ type: 'send', session, data: JSON.stringify(payload) } satisfies BrowserToKernel);
      };
      const makeCtx = (session: number, uid: string, bindings: string[], initScripts: string[]): vm.Context => {
        const sandbox: Record<string, unknown> = { console, setTimeout, clearTimeout, Promise };
        sandbox.window = sandbox;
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
          assert.equal(msg.protocolVersion, 1);
          port.postMessage({
            type: 'ready',
            session: msg.session,
            data: JSON.stringify({ type: 'ready', protocolVersion: 1, capabilities: APP_CAPABILITIES }),
          } satisfies BrowserToKernel);
          return;
        }
        if (msg.type !== 'msg') return;
        const req = JSON.parse(msg.data) as { id?: number; method: string; params?: Record<string, unknown> };
        const p = req.params ?? {};
        const ok = (result: unknown) => {
          if (typeof req.id === 'number') send(msg.session, { id: req.id, result });
        };

        switch (req.method) {
          case 'app.createWindow': {
            const uid = String(p.uid);
            const ctx = makeCtx(
              msg.session,
              uid,
              Array.isArray(p.bindings) ? (p.bindings as string[]) : [],
              Array.isArray(p.initScripts) ? (p.initScripts as string[]) : [],
            );
            wins.set(uid, {
              uid,
              title: String(p.title || ''),
              url: String(p.url || 'about:blank'),
              ctx,
              closed: false,
              askClose: Boolean(p.askClose),
              menu: (p.menu as unknown[]) || [],
              dragRegion: p.dragRegion ?? null,
            });
            ok({ uid, winId: uid, displayId: wins.size, x: 10, y: 20, width: Number(p.width || 800), height: Number(p.height || 600) });
            queueMicrotask(() => send(msg.session, { event: 'app.loaded', params: { uid, url: String(p.url || '') } }));
            break;
          }
          case 'app.listWindows':
            ok({
              windows: [...wins.values()]
                .filter((w) => !w.closed)
                .map((w) => ({ uid: w.uid, displayId: 1, title: w.title, url: w.url, x: 10, y: 20, width: 640, height: 480, state: 'normal', hidden: false, focused: true })),
            });
            break;
          case 'app.loadUrl': {
            const w = wins.get(String(p.uid))!;
            w.url = String(p.url);
            ok({ ok: true });
            queueMicrotask(() => send(msg.session, { event: 'app.loaded', params: { uid: w.uid, url: w.url } }));
            break;
          }
          case 'app.addInitScript':
          case 'app.setTitle':
          case 'app.resize':
          case 'app.move':
          case 'app.setState':
          case 'app.setMenu':
          case 'app.setDragRegion':
          case 'app.focus':
          case 'app.hide':
          case 'app.show':
            if (req.method === 'app.setTitle') {
              const w = wins.get(String(p.uid));
              if (w) w.title = String(p.title || '');
              if (p.title === '__TRIGGER_EVENTS__') {
                setTimeout(() => {
                  send(msg.session, { event: 'app.menuClicked', params: { uid: String(p.uid), id: 'file.save' } });
                  send(msg.session, { event: 'app.filesDropped', params: { uid: String(p.uid), paths: ['/run/user/0/drop/app-1/a.txt'], x: 5, y: 6 } });
                  send(msg.session, { event: 'app.closing', params: { uid: String(p.uid) } });
                }, 10);
              }
            }
            ok({ ok: true });
            break;
          case 'app.allowClose': {
            const w = wins.get(String(p.uid));
            if (w && !p.allow) {
              vetoCount++;
              setTimeout(() => send(msg.session, { event: 'app.closing', params: { uid: w.uid } }), 10);
            } else if (w && p.allow) {
              w.closed = true;
              send(msg.session, { event: 'app.closed', params: { uid: w.uid } });
            }
            break;
          }
          case 'app.evaluateJs': {
            const w = wins.get(String(p.uid));
            if (!w) {
              ok({ value: null });
              break;
            }
            Promise.resolve()
              .then(() => vm.runInContext(String(p.script || ''), w.ctx))
              .then((val) => (p.awaitPromise ? Promise.resolve(val) : val))
              .then(
                (val) => ok({ value: val === undefined ? null : val }),
                (err) => ok({ exception: String((err as Error)?.message ?? err) }),
              );
            break;
          }
          case 'app.confirmDialog':
            ok({ ok: String(p.message || '').includes('yes') });
            break;
          case 'app.messageDialog':
            ok({ ok: true });
            break;
          case 'app.pickFile':
            ok({ paths: [p.kind === 'save' ? '/tmp/out.txt' : p.kind === 'folder' ? '/tmp' : '/tmp/in.txt'] });
            break;
          case 'app.writeClipboard':
            clipText = String(p.text ?? '');
            ok({ ok: true });
            break;
          case 'app.readClipboard':
            ok({ text: clipText });
            break;
          case 'app.closeWindow': {
            const w = wins.get(String(p.uid));
            if (w) {
              w.closed = true;
              ok({ ok: true });
              send(msg.session, { event: 'app.closed', params: { uid: w.uid } });
            } else ok({ ok: true });
            break;
          }
          default:
            ok({ ok: true });
        }
      };
    });

    try {
      installFile(kernel, NODE_RUNTIME, '/usr/bin/node');
      kernel.mkdirp('/usr/lib/node/webview-nodejs');
      for (const f of ['package.json', 'index.cjs', 'index.mjs', 'index.d.ts']) {
        kernel.writeFile(`/usr/lib/node/webview-nodejs/${f}`, readFileSync(join(USERLAND_DIR, 'webview', f)));
      }

      // 1. ESM import smoke check (matching Winterreisender/webview-nodejs named exports)
      kernel.writeFile(
        '/tmp/esm_check.mjs',
        `import { Webview, SizeHint, AppClient, AppError, PROTOCOL_VERSION } from 'webview-nodejs';
console.log(JSON.stringify({ webview: typeof Webview, fixed: SizeHint.Fixed, ver: PROTOCOL_VERSION, client: typeof AppClient, err: typeof AppError }));
`,
      );
      const esmRes = await run(kernel, { path: '/usr/bin/node', argv: ['node', '/tmp/esm_check.mjs'], timeoutMs: 20000 });
      assert.equal(esmRes.code, 0, esmRes.stderr);
      assert.deepEqual(JSON.parse(esmRes.stdout.trim()), { webview: 'function', fixed: 3, ver: 1, client: 'function', err: 'function' });

      // 2. Full CJS Webview test: html(), data URL, bind (sync + async + error), bindRaw, multi-window, events, dialogs, clipboard
      kernel.writeFile(
        '/tmp/test_webview.cjs',
        `
const fs = require('node:fs');
const http = require('node:http');
const { Webview, SizeHint } = require('webview-nodejs');

function getUrl(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

(async () => {
  const w1 = new Webview();
  w1.title('Node Main');
  w1.size(640, 480, SizeHint.Fixed);
  w1.html('<!doctype html><h1>Hello Node Webview</h1>');
  w1.setMenu([{ type: 'submenu', title: 'File', items: [{ type: 'action', id: 'file.save', title: 'Save' }] }]);
  w1.bind('add', (w, a, b) => a + b);
  w1.bind('writeNote', async (w, text) => {
    await fs.promises.writeFile('/tmp/node-note.txt', text, 'utf8');
    return await fs.promises.readFile('/tmp/node-note.txt', 'utf8');
  });
  w1.bind('failMe', () => { throw new Error('expected-boom'); });
  w1.bindRaw('rawEcho', (w, reqJson) => [0, JSON.stringify({ raw: JSON.parse(reqJson) })]);

  const seen = { menu: [], drop: [], closing: 0 };
  w1.on('menu', (id) => seen.menu.push(id));
  w1.on('drop', (ev) => seen.drop.push(ev.paths));
  w1.on('closing', (ev) => {
    seen.closing++;
    if (seen.closing === 1) ev.cancel = true;
  });

  const info1 = await w1.open();
  const servedHtml = await getUrl(info1.url);

  // Verify JS -> Node bind (sync, async file I/O, rejection, raw)
  const addRes = await w1.evalAsync('window.add(19, 23)');
  const noteRes = await w1.evalAsync('window.writeNote("saved-from-node-bind")');
  const rawRes = await w1.evalAsync('window.rawEcho("ok", 7)');
  const errRes = await w1.evalAsync('window.failMe().then(() => "no", (e) => e.message)');

  // Data URL navigation works via internal loopback HTTP server
  await w1.navigate('data:text/html,<h2>From Data URL</h2>');
  const dataHtml = await getUrl(w1._url);

  // Second concurrent window in same process
  const w2 = new Webview({ title: 'Node Child', frameless: true, easyDrag: true, width: 320, height: 240 });
  await w2.open();
  const winList = await w1.listWindows();

  // Dialogs & clipboard
  const openPaths = await w1.openFileDialog();
  const savePath = await w1.saveFileDialog();
  const folderPath = await w1.selectFolderDialog();
  const okYes = await w1.confirmDialog('Q', 'say yes');
  const okNo = await w1.confirmDialog('Q', 'say no');
  await w1.messageDialog('Info', 'hello', { kind: 'info' });
  await w1.writeClipboard('node-clip-42');
  const clip = await w1.readClipboard();

  // Close w2 explicitly, then trigger menu/drop/closing-veto-then-close on w1
  await w2.terminate();
  const closedPromise = w1.run();
  await w1.title('__TRIGGER_EVENTS__');
  await closedPromise;

  console.log(JSON.stringify({
    servedHtml,
    addRes,
    noteRes,
    noteDisk: fs.readFileSync('/tmp/node-note.txt', 'utf8'),
    rawRes,
    errRes,
    dataHtml,
    winCount: winList.length,
    openPaths,
    savePath,
    folderPath,
    okYes,
    okNo,
    clip,
    seen,
  }));
})().catch((e) => { console.error(e); process.exit(1); });
`,
      );

      const res = await run(kernel, { path: '/usr/bin/node', argv: ['node', '/tmp/test_webview.cjs'], timeoutMs: 30000 });
      assert.equal(res.code, 0, `exit ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
      const out = JSON.parse(res.stdout.trim());
      assert.match(out.servedHtml, /Hello Node Webview/);
      assert.equal(out.addRes, 42);
      assert.equal(out.noteRes, 'saved-from-node-bind');
      assert.equal(out.noteDisk, 'saved-from-node-bind');
      assert.deepEqual(out.rawRes, { raw: ['ok', 7] });
      assert.equal(out.errRes, 'expected-boom');
      assert.match(out.dataHtml, /From Data URL/);
      assert.equal(out.winCount, 2);
      assert.deepEqual(out.openPaths, ['/tmp/in.txt']);
      assert.equal(out.savePath, '/tmp/out.txt');
      assert.equal(out.folderPath, '/tmp');
      assert.equal(out.okYes, true);
      assert.equal(out.okNo, false);
      assert.equal(out.clip, 'node-clip-42');
      assert.deepEqual(out.seen.menu, ['file.save']);
      assert.deepEqual(out.seen.drop, [['/run/user/0/drop/app-1/a.txt']]);
      assert.equal(out.seen.closing, 2);
      assert.equal(vetoCount, 1);
    } finally {
      kernel.stop();
    }
  });
});

