// Unit tests for shared in-box browser helpers: Chrome argument parsing,
// box URL classification, and automation-tab CSP relaxation.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AGENT_ATTACH, AGENT_HELLO, type AgentHelloMessage, type HostToAgent } from '../../src/browser/agent-protocol.ts';
import { createBrowserHost } from '../../src/browser/host.ts';
import {
  APP_CAPABILITIES,
  APP_PROTOCOL_VERSION,
  classifyBrowserUrl,
  parseChromeArgs,
  relaxAutomationCsp,
} from '../../src/shared/browser.ts';

describe('browser: Chrome argument parsing', () => {
  it('parses Playwright flags, viewport, user-data-dir, headless, positional URLs, and logs unknown flags', () => {
    const parsed = parseChromeArgs([
      '--disable-field-trial-config',
      '--disable-background-networking',
      '--no-first-run',
      '--headless=new',
      '--window-size=1280,720',
      '--user-data-dir=/tmp/pw-profile',
      '--remote-debugging-pipe',
      '--custom-weird-flag=42',
      'about:blank',
    ]);
    assert.deepEqual(parsed, {
      headless: true,
      pipe: true,
      port: null,
      windowWidth: 1280,
      windowHeight: 720,
      userDataDir: '/tmp/pw-profile',
      urls: ['about:blank'],
      unknown: ['--custom-weird-flag=42'],
    });
  });

  it('distinguishes headed vs headless and parses --remote-debugging-port', () => {
    const headed = parseChromeArgs(['--remote-debugging-pipe', '--headless=false']);
    assert.equal(headed.headless, false);
    assert.equal(headed.pipe, true);
    const port = parseChromeArgs(['--remote-debugging-port=9222']);
    assert.equal(port.port, 9222);
    assert.equal(port.pipe, false);
  });
});

describe('browser: URL classification', () => {
  it('allows only about:blank and plain HTTP loopback URLs; blocks external and non-HTTP URLs', () => {
    assert.deepEqual(classifyBrowserUrl(''), { kind: 'blank' });
    assert.deepEqual(classifyBrowserUrl('about:blank'), { kind: 'blank' });
    assert.deepEqual(classifyBrowserUrl('http://localhost:5173/app?a=1#h'), {
      kind: 'box',
      url: 'http://localhost:5173/app?a=1#h',
      host: 'localhost',
      port: 5173,
      path: '/app?a=1#h',
    });
    assert.deepEqual(classifyBrowserUrl('http://127.0.0.1:8080'), {
      kind: 'box',
      url: 'http://127.0.0.1:8080/',
      host: '127.0.0.1',
      port: 8080,
      path: '/',
    });
    assert.deepEqual(classifyBrowserUrl('http://[::1]:3000/x'), {
      kind: 'box',
      url: 'http://[::1]:3000/x',
      host: '[::1]',
      port: 3000,
      path: '/x',
    });
    assert.equal(classifyBrowserUrl('http://localhost').kind, 'box');
    assert.equal(classifyBrowserUrl('https://localhost:5173/').kind, 'blocked');
    assert.equal(classifyBrowserUrl('http://example.com/').kind, 'blocked');
    assert.equal(classifyBrowserUrl('https://example.com/').kind, 'blocked');
    assert.equal(classifyBrowserUrl('file:///etc/passwd').kind, 'blocked');
    assert.equal(classifyBrowserUrl('not a url').kind, 'blocked');
  });
});

describe('browser: automation-tab CSP relaxation', () => {
  const HASH = 'sha256-AbCdEf123456=';

  it('adds unsafe-eval and the page-agent hash to script-src only when present, leaving other directives untouched', () => {
    const csp = "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; worker-src 'none'";
    assert.equal(
      relaxAutomationCsp(csp, HASH),
      `default-src 'self'; script-src 'self' 'unsafe-eval' '${HASH}'; connect-src 'self'; img-src 'self' data:; worker-src 'none'`,
    );
  });

  it('falls back to default-src when script-src is absent, drops none, and handles script-src-elem and multiple policies', () => {
    assert.equal(
      relaxAutomationCsp("default-src 'self'; worker-src 'none'", HASH),
      `default-src 'self' 'unsafe-eval' '${HASH}'; worker-src 'none'`,
    );
    assert.equal(
      relaxAutomationCsp("script-src 'none'; img-src 'none'", HASH),
      `script-src 'unsafe-eval' '${HASH}'; img-src 'none'`,
    );
    assert.equal(
      relaxAutomationCsp("default-src 'none'; script-src-elem 'self'", HASH),
      `default-src 'unsafe-eval' '${HASH}'; script-src-elem 'self' '${HASH}'`,
    );
    assert.equal(relaxAutomationCsp("img-src 'self'", HASH), "img-src 'self'");
    // Comma-separated policies relaxed independently; existing tokens not duplicated.
    assert.equal(
      relaxAutomationCsp(`script-src 'self' 'unsafe-eval', default-src 'self'`, HASH),
      `script-src 'self' 'unsafe-eval' '${HASH}', default-src 'self' 'unsafe-eval' '${HASH}'`,
    );
  });
});

describe('browser: App Protocol v1 constants', () => {
  it('exposes protocol version 1 and the complete Stage 3 capability set', () => {
    assert.equal(APP_PROTOCOL_VERSION, 1);
    for (const cap of [
      'multiWindow',
      'frameless',
      'dragRegion',
      'menu',
      'fileDrop',
      'fileDialog',
      'messageDialog',
      'confirmDialog',
      'clipboard',
    ] as const) {
      assert.ok(APP_CAPABILITIES.includes(cap), `missing capability ${cap}`);
    }
  });
});

describe('browser host: captureTabRgba readiness and navigation retry (host.ts)', () => {
  const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

  function withFakeHostDom<T>(run: (ctx: {
    win: EventTarget;
    iframes: Array<{ src: string; contentWindow: object; isConnected: boolean }>;
    stage: { append(el: unknown): void };
  }) => Promise<T>): Promise<T> {
    const saved = new Map<string, PropertyDescriptor | undefined>();
    const setGlobal = (name: string, value: unknown) => {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    };
    const win = new EventTarget();
    const iframes: Array<{ src: string; contentWindow: object; isConnected: boolean }> = [];
    const stage = {
      append(el: { isConnected?: boolean }) {
        el.isConnected = true;
      },
    };
    const doc = {
      createElement(tag: string) {
        const attrs = new Map<string, string>();
        const el = {
          tag,
          style: {} as Record<string, string>,
          referrerPolicy: '',
          tabIndex: 0,
          isConnected: false,
          contentWindow: {},
          setAttribute(k: string, v: string) {
            attrs.set(k, v);
          },
          getAttribute(k: string) {
            return k === 'src' ? el.src : (attrs.get(k) ?? null);
          },
          remove() {
            el.isConnected = false;
          },
          src: '',
        };
        if (tag === 'iframe') iframes.push(el);
        return el;
      },
      body: { append() {} },
    };
    setGlobal('window', win);
    setGlobal('location', { origin: 'http://box.test' });
    setGlobal('document', doc);
    setGlobal('navigator', { serviceWorker: {} });
    return run({ win, iframes, stage }).finally(() => {
      for (const [name, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, name, desc);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    });
  }

  it('waits for AGENT_HELLO before capturing, retries across navigation commit, and settles null on close', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    await withFakeHostDom(async ({ win, iframes, stage }) => {
      const host = createBrowserHost({
        boxId: () => 'b1',
        inFrame: false,
        canOpenLinks: () => ({ ok: true }),
        allowLink: async () => ({ allowed: true }),
        openBrowserWindow: async () => 1,
      });
      const ports: MessagePort[] = [];
      const connectAgent = (tabId: string, iframe: { contentWindow: object }, url: string, onMsg: (msg: HostToAgent, port: MessagePort) => void) => {
        const ch = new MessageChannel();
        ports.push(ch.port1, ch.port2);
        ch.port1.onmessage = (ev: MessageEvent) => onMsg(ev.data as HostToAgent, ch.port1);
        const hello: AgentHelloMessage = { type: AGENT_HELLO, tabId, url, title: 'Green', loaderId: 'L1' };
        win.dispatchEvent(Object.assign(new Event('message'), { origin: 'http://box.test', source: iframe.contentWindow, data: hello, ports: [ch.port2] }));
        return ch.port1;
      };
      try {
        host.attachUi({ stage: stage as unknown as HTMLElement, sync() {}, setWindowTitle() {} });
        const tabId = await host.openUserTab('http://localhost:5173/green.html');
        const iframe = iframes[0];

        // 1. Capture called before AGENT_HELLO waits instead of immediately returning null.
        let earlySettled = false;
        const cap1 = host.captureActiveTabRgba(2, 2).then((v) => ((earlySettled = true), v));
        await tick();
        assert.equal(earlySettled, false, 'waits while page agent has not connected yet');

        const px1 = new Uint8Array(2 * 2 * 4).fill(0x22);
        const seen1: string[] = [];
        let gotSecond!: () => void;
        const secondArrived = new Promise<void>((r) => (gotSecond = r));
        connectAgent(tabId, iframe, 'http://localhost:5173/green.html', (msg, port) => {
          seen1.push(msg.type);
          if (msg.type === 'captureRgba') {
            const n = seen1.filter((x) => x === 'captureRgba').length;
            if (n === 1) port.postMessage({ type: 'captureRgba-res', id: msg.id, rgba: px1, width: 2, height: 2 });
            else if (n === 2) gotSecond();
          }
        });
        const got1 = await cap1;
        assert.deepEqual(got1, { rgba: px1, width: 2, height: 2 });
        assert.deepEqual(seen1, [AGENT_ATTACH, 'captureRgba']);

        // 2. Capture in flight when a new document commits (AGENT_HELLO) retries on the new port.
        const cap2 = host.captureActiveTabRgba(2, 2);
        await secondArrived;
        const px2 = new Uint8Array(2 * 2 * 4).fill(0x44);
        connectAgent(tabId, iframe, 'http://localhost:5173/green2.html', (msg, port) => {
          if (msg.type === 'captureRgba') port.postMessage({ type: 'captureRgba-res', id: msg.id, rgba: px2, width: 2, height: 2 });
        });
        const got2 = await cap2;
        assert.deepEqual(got2, { rgba: px2, width: 2, height: 2 });

        // 3. Closing a tab while a capture is queued waiting for AGENT_HELLO resolves null immediately (not via timeout).
        const tab2 = await host.openUserTab('http://localhost:5173/slow.html');
        let closeSettled = false;
        let closeVal: unknown = 'pending';
        const cap3 = host.captureTabRgba(tab2, 2, 2).then((v) => ((closeSettled = true), (closeVal = v)));
        await tick();
        assert.equal(closeSettled, false, 'still queued before closeTab');
        host.closeTab(tab2);
        await tick();
        assert.equal(closeSettled, true, 'must settle promptly on closeTab without waiting for timeout');
        assert.equal(closeVal, null);
        await cap3;
      } finally {
        host.close();
        for (const p of ports) p.close();
      }
    });
  });

  it('enforces custom timeoutMs, sends captureRgba-cancel on timeout/abort, retries on unloading error, and settles on crashOrigin', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    let fakeNow = 1000;
    const origNow = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => fakeNow, configurable: true, writable: true });
    try {
      await withFakeHostDom(async ({ win, iframes, stage }) => {
        const host = createBrowserHost({
          boxId: () => 'b1',
          inFrame: false,
          canOpenLinks: () => ({ ok: true }),
          allowLink: async () => ({ allowed: true }),
          openBrowserWindow: async () => 1,
        });
        const ports: MessagePort[] = [];
        const connectAgent = (tabId: string, iframe: { contentWindow: object }, url: string, onMsg: (msg: HostToAgent, port: MessagePort) => void) => {
          const ch = new MessageChannel();
          ports.push(ch.port1, ch.port2);
          ch.port1.onmessage = (ev: MessageEvent) => onMsg(ev.data as HostToAgent, ch.port1);
          const hello: AgentHelloMessage = { type: AGENT_HELLO, tabId, url, title: 'Page', loaderId: 'L1' };
          win.dispatchEvent(Object.assign(new Event('message'), { origin: 'http://box.test', source: iframe.contentWindow, data: hello, ports: [ch.port2] }));
          return ch.port1;
        };
        try {
          host.attachUi({ stage: stage as unknown as HTMLElement, sync() {}, setWindowTitle() {} });
          const tab1 = await host.openUserTab('http://localhost:5173/a.html');
          const iframe1 = iframes[0];
          const seen: HostToAgent[] = [];
          let frameId1 = '';
          const port1 = connectAgent(tab1, iframe1, 'http://localhost:5173/a.html', (msg) => {
            if ((msg as { type: string }).type === AGENT_ATTACH) {
              frameId1 = (msg as unknown as { frameId: string }).frameId;
              return;
            }
            seen.push(msg);
          });
          await tick();

          // 1. Non-positive timeoutMs returns null immediately without messaging the agent.
          assert.equal(await host.captureTabRgba(tab1, 2, 2, 0), null);
          assert.equal(seen.filter((m) => m.type === 'captureRgba').length, 0);

          // 2. Custom timeoutMs settles right on budget and sends captureRgba-cancel to the page agent.
          let timedOut = false;
          let timedVal: unknown = 'pending';
          const capTimeout = host.captureTabRgba(tab1, 2, 2, 2500).then((v) => ((timedOut = true), (timedVal = v)));
          await tick();
          const req1 = seen.find((m) => m.type === 'captureRgba');
          assert.ok(req1 && req1.type === 'captureRgba');
          t.mock.timers.tick(2499);
          await tick();
          assert.equal(timedOut, false, 'must not time out before budget');
          t.mock.timers.tick(1);
          await tick();
          assert.equal(timedOut, true, 'settles at custom timeoutMs');
          assert.equal(timedVal, null);
          await capTimeout;
          assert.ok(seen.some((m) => m.type === 'captureRgba-cancel' && m.id === req1.id), 'sends captureRgba-cancel on timeout');

          // 3. External AbortSignal settles promptly and sends captureRgba-cancel.
          const ac = new AbortController();
          let aborted = false;
          let abortVal: unknown = 'pending';
          const capAbort = host.captureTabRgba(tab1, 2, 2, 10_000, ac.signal).then((v) => ((aborted = true), (abortVal = v)));
          await tick();
          const req2 = seen.filter((m) => m.type === 'captureRgba').at(-1);
          assert.ok(req2 && req2.type === 'captureRgba');
          ac.abort();
          await tick();
          assert.equal(aborted, true, 'settles promptly on AbortSignal');
          assert.equal(abortVal, null);
          await capAbort;
          assert.ok(seen.some((m) => m.type === 'captureRgba-cancel' && m.id === req2.id), 'sends captureRgba-cancel on abort');

          // 4. Error reply while unloading queues for the next document instead of failing early.
          let unloadSettled = false;
          const capUnload = host.captureTabRgba(tab1, 2, 2, 10_000).then((v) => ((unloadSettled = true), v));
          await tick();
          const req3 = seen.filter((m) => m.type === 'captureRgba').at(-1);
          assert.ok(req3 && req3.type === 'captureRgba');
          port1.postMessage({ type: 'unloading', frameId: frameId1 });
          port1.postMessage({ type: 'captureRgba-res', id: req3.id, error: 'document unloading' });
          await tick();
          assert.equal(unloadSettled, false, 'keeps capture queued while unloading');
          const px = new Uint8Array(2 * 2 * 4).fill(0x77);
          connectAgent(tab1, iframe1, 'http://localhost:5173/b.html', (msg, port) => {
            if (msg.type === 'captureRgba') port.postMessage({ type: 'captureRgba-res', id: msg.id, rgba: px, width: 2, height: 2 });
          });
          assert.deepEqual(await capUnload, { rgba: px, width: 2, height: 2 });

          // 5. crashOrigin settles queued captures immediately (not via timeout).
          const tab2 = await host.openUserTab('http://localhost:5173/never.html');
          let crashSettled = false;
          let crashVal: unknown = 'pending';
          const capCrash = host.captureTabRgba(tab2, 2, 2, 10_000).then((v) => ((crashSettled = true), (crashVal = v)));
          await tick();
          assert.equal(crashSettled, false);
          // First heartbeat sends ping; after HEARTBEAT_TIMEOUT_MS (4500 ms), next heartbeat triggers crashOrigin().
          t.mock.timers.tick(1500);
          fakeNow += 4500;
          t.mock.timers.tick(1500);
          await tick();
          assert.equal(crashSettled, true, 'must settle promptly on crashOrigin without waiting for capture timeout');
          assert.equal(crashVal, null);
          await capCrash;
        } finally {
          host.close();
          for (const p of ports) p.close();
        }
      });
    } finally {
      Object.defineProperty(performance, 'now', { value: origNow, configurable: true, writable: true });
    }
  });

  it('chrome <url> from a shell opens the page in a tab that outlives the command; the same page again is shown and reloaded', async () => {
    await withFakeHostDom(async ({ iframes, stage }) => {
      let windows = 0;
      const host = createBrowserHost({
        boxId: () => 'b1',
        inFrame: false,
        canOpenLinks: () => ({ ok: true }),
        allowLink: async () => ({ allowed: true }),
        openBrowserWindow: async () => (++windows, 1),
      });
      const ch = new MessageChannel();
      const said: Array<{ type: string; session: number }> = [];
      let heard = (): void => {};
      ch.port2.onmessage = (ev: MessageEvent) => {
        said.push(ev.data);
        heard();
      };
      const chrome = async (session: number, argv: string[]): Promise<void> => {
        const closed = new Promise<void>((r) => (heard = () => said.at(-1)?.type === 'close' && r()));
        ch.port2.postMessage({ type: 'open', session, pid: 40 + session, argv });
        await closed;
      };
      try {
        host.attachKernelPort(ch.port1);
        host.attachUi({ stage: stage as unknown as HTMLElement, sync() {}, setWindowTitle() {} });

        await chrome(1, ['http://localhost:8000']);
        assert.deepEqual(said, [{ type: 'ready', session: 1 }, { type: 'close', session: 1 }], 'the command ends once the page is open');
        assert.equal(windows, 1);
        const first = host.tabsSnapshot();
        assert.equal(first.tabs.length, 1);
        assert.equal(first.tabs[0].auto, false, 'a tab of the window, not of an automation session');
        assert.equal(first.activeTabId, first.tabs[0].tabId);
        const page = iframes[0];
        const src = page.src;

        const other = await host.openUserTab('http://localhost:9000/');
        assert.equal(host.tabsSnapshot().activeTabId, other);
        page.src = 'about:blank';
        await chrome(2, ['http://localhost:8000/']);
        const again = host.tabsSnapshot();
        assert.equal(again.tabs.length, 2, 'not opened twice');
        assert.equal(again.activeTabId, first.tabs[0].tabId, 'shown');
        assert.equal(page.src, src, 'reloaded');
        assert.equal(windows, 2, 'the window raised');
      } finally {
        host.close();
        ch.port1.close();
        ch.port2.close();
      }
    });
  });

  it('flushes final pending app drag position when appDragEnd arrives while updateWindow is in flight', async () => {
    await withFakeHostDom(async ({ win, iframes, stage }) => {
      const updates: Array<{ id: number; change: Record<string, unknown>; resolve: () => void }> = [];
      let createdTabId = '';
      const host = createBrowserHost({
        boxId: () => 'b1',
        inFrame: false,
        canOpenLinks: () => ({ ok: true }),
        allowLink: async () => ({ allowed: true }),
        openBrowserWindow: async () => 1,
        openAppWindow: async (opts) => {
          createdTabId = String(opts.hostTab);
          setImmediate(() => {
            host.attachAppWindow(createdTabId, 42, stage as unknown as HTMLElement, { setTitle() {}, close() {} });
          });
          return 42;
        },
        updateWindow: (id, change) =>
          new Promise<void>((resolve) => {
            updates.push({ id, change, resolve });
          }),
        displayInfo: async () => ({ width: 1100, height: 720, scale: 1 }),
      });
      const kch = new MessageChannel();
      const ports: MessagePort[] = [kch.port1, kch.port2];
      const kernelMsgs: Array<{ type: string; data?: string }> = [];
      kch.port1.onmessage = (ev: MessageEvent) => kernelMsgs.push(ev.data as { type: string; data?: string });
      host.attachKernelPort(kch.port2);
      try {
        kch.port1.postMessage({ type: 'open', session: 1, pid: 10, pids: [10], mode: 'app', protocolVersion: 1, argv: [] });
        await tick();
        kch.port1.postMessage({
          type: 'msg',
          session: 1,
          data: JSON.stringify({
            id: 1,
            method: 'app.createWindow',
            params: { uid: 'w1', x: 100, y: 80, width: 300, height: 180, frameless: true },
          }),
        });
        for (let i = 0; i < 20 && !kernelMsgs.some((m) => m.type === 'send' && m.data?.includes('"id":1')); i++) await tick();
        assert.ok(createdTabId, 'expected app window hostTab');

        const ach = new MessageChannel();
        ports.push(ach.port1, ach.port2);
        const hello: AgentHelloMessage = { type: AGENT_HELLO, tabId: createdTabId, url: 'about:blank', title: '', loaderId: 'L1' };
        win.dispatchEvent(Object.assign(new Event('message'), { origin: 'http://box.test', source: iframes[0].contentWindow, data: hello, ports: [ach.port2] }));
        await tick();

        // Start drag and issue an initial move that stays in flight while the final move + appDragEnd arrive.
        ach.port1.postMessage({ type: 'appDragStart', screenX: 150, screenY: 100 });
        ach.port1.postMessage({ type: 'appDragMove', dx: 20, dy: 10 });
        await tick();
        assert.equal(updates.length, 1);
        assert.deepEqual(updates[0].change, { x: 120, y: 90 });

        ach.port1.postMessage({ type: 'appDragMove', dx: 70, dy: 45 });
        ach.port1.postMessage({ type: 'appDragEnd' });
        await tick();
        assert.equal(updates.length, 1, 'second update waits for first in-flight updateWindow');

        // Completing the first update must still flush the queued final drag position.
        updates[0].resolve();
        await tick();
        assert.equal(updates.length, 2, 'final pending drag position must not be dropped on appDragEnd');
        assert.deepEqual(updates[1].change, { x: 170, y: 125 });

        // Once the final update settles, drag state is cleared and stray moves are ignored.
        updates[1].resolve();
        await tick();
        ach.port1.postMessage({ type: 'appDragMove', dx: 200, dy: 200 });
        await tick();
        assert.equal(updates.length, 2, 'moves after ended drag must be ignored');
      } finally {
        host.close();
        for (const p of ports) p.close();
      }
    });
  });
});
