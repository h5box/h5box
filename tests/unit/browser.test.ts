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

  it('waits for AGENT_HELLO before capturing, retries across navigation commit, and settles null on close', async () => {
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

        // 3. Closing a tab while a capture is queued waiting for AGENT_HELLO resolves null promptly.
        const tab2 = await host.openUserTab('http://localhost:5173/slow.html');
        const cap3 = host.captureTabRgba(tab2, 2, 2);
        await tick();
        host.closeTab(tab2);
        assert.equal(await cap3, null);
      } finally {
        host.close();
        for (const p of ports) p.close();
      }
    });
  });
});
