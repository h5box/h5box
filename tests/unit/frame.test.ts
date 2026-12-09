// A box on an origin of its own (src/frame, src/api/frame.ts): the frame's
// Content-Security-Policy, the kernel link over a port that a frame hands
// over, the error of a frame or page without shared memory, and portals
// served where the frame says; what the kernel worker serves the frame's own
// page (FrameGate). The browser side is tests/e2e/steps/55-frame.mjs,
// 56-frame-isolation.mjs and 56-frame-reach.mjs.

import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { FRAME_CAPABILITIES, MISSES, SILENCE_MS, WATCH_MS, frameAttributes, openFrame, watchFrame, watchKeyboard, type FrameCapability } from '../../src/api/frame.ts';
import { H5Box, type PortalInfo, type PortalOptions } from '../../src/api/h5box.ts';
import { FRAME_HELLO, type FrameBoot, type FrameReply, type FrameRequest } from '../../src/frame/protocol.ts';
import { CAPTURE_REQUEST, type CaptureRequest } from '../../src/portal/protocol.ts';
import { NO_SHARED_MEMORY, noSharedMemory, sharedMemoryMissing } from '../../src/api/isolation.ts';
import { FRAME_CALLS, FRAME_DISPLAY_OPS, H5BoxError, LocalLink, WorkerLink, isH5BoxError, serializeError, type CallMessage, type FrameKernel, type FromKernelWorker, type KernelLink, type ToKernelWorker } from '../../src/api/link.ts';
import { cspSource, framePolicy } from '../../src/frame/protocol.ts';
import { FrameGate } from '../../src/kernel/frame-gate.ts';
import { frameSameSite, sameSiteByCookie, sameSiteByName } from '../../src/frame/site.ts';
import { KernelService, type ServiceEvent } from '../../src/kernel/service.ts';
import { Socket } from '../../src/kernel/net/socket.ts';
import { createKernel } from '../../src/node/index.ts';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';

describe('frame policy', () => {
  it('turns endpoints into source expressions: a prefix with a trailing "/", else one resource', () => {
    assert.equal(cspSource('wss://gw.example/token/'), 'wss://gw.example/token/');
    assert.equal(cspSource('ws://127.0.0.1:8080/t/?x=1#y'), 'ws://127.0.0.1:8080/t/');
    assert.equal(cspSource('https://cdn.example'), 'https://cdn.example/');
    assert.equal(cspSource('https://cdn.example:443/images/root.h5img'), 'https://cdn.example/images/root.h5img');
    // What would end a source list or a directive, or open a keyword, is percent-encoded.
    assert.equal(cspSource("http://h.example/a;b,c'd/"), 'http://h.example/a%3Bb%2Cc%27d/');
    assert.equal(cspSource('http://h.example/a b/'), 'http://h.example/a%20b/');
  });

  it('refuses what is not an http(s) or ws(s) endpoint', () => {
    for (const bad of ['data:,x', 'blob:http://h.example/1', 'javascript:alert(1)', 'file:///etc/passwd', 'http://u:p@h.example/', 'nonsense']) {
      assert.throws(() => cspSource(bad), TypeError, bad);
    }
  });

  it('allows the frame origin, the listed endpoints and nothing else to connect; workers from blob: only', () => {
    const policy = framePolicy('http://box.example/h5box/portal.sw.js', ['wss://gw.example/t/', 'https://img.example/root.h5img']);
    const directives = new Map(policy.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));
    assert.deepEqual(directives.get('connect-src'), ["'self'", 'wss://gw.example/t/', 'https://img.example/root.h5img']);
    assert.deepEqual(directives.get('worker-src'), ['blob:', 'http://box.example/h5box/portal.sw.js']);
    assert.deepEqual(directives.get('default-src'), ["'self'"]);
    // Images from the frame's origin and data: URLs (the display's cursors), which load nothing.
    assert.deepEqual(directives.get('img-src'), ["'self'", 'data:']);
    assert.deepEqual(directives.get('script-src'), ["'self'", 'blob:', "'unsafe-eval'", "'wasm-unsafe-eval'"]);
    for (const none of ['object-src', 'base-uri']) assert.deepEqual(directives.get(none), ["'none'"]);
    assert.deepEqual(directives.get('form-action'), ["'self'"]);
    assert.equal(directives.size, 8);
    assert.match(framePolicy('http://box.example/portal.sw.js', []), /; connect-src 'self';/);
    assert.throws(() => framePolicy('http://box.example/portal.sw.js', ['ftp://x.example/']), TypeError);
  });
});

describe('kernel link over a port', () => {
  /** A kernel worker's end of the port: answers calls, and can send events. */
  function fakeKernel(port: MessagePort, answer: (msg: CallMessage) => FromKernelWorker): void {
    port.onmessage = (ev: MessageEvent) => port.postMessage(answer(ev.data as CallMessage));
  }

  it('calls, results, errors and events; failures and closing reject what is pending', async () => {
    const { port1, port2 } = new MessageChannel();
    let terminated = 0;
    const link = new WorkerLink(port1 as unknown as MessagePort, null, () => {
      terminated++;
      port1.close();
    });
    const events: ServiceEvent[] = [];
    link.onEvent((e) => events.push(e));
    fakeKernel(port2 as unknown as MessagePort, (msg) =>
      msg.method === 'echo'
        ? { type: 'result', id: msg.id, result: msg.args }
        : { type: 'result', id: msg.id, error: { message: 'no such file', errno: 2 } },
    );
    port2.postMessage({ type: 'ready' } satisfies FromKernelWorker);
    await link.ready;
    assert.deepEqual(await link.call('echo', 1, 'two'), [1, 'two']);
    await assert.rejects(link.call('stat', '/nope'), { name: 'H5BoxError', code: 'ENOENT', message: 'no such file' });
    port2.postMessage({ type: 'event', event: { type: 'listen', port: 80, listening: true, pid: 5 } } satisfies FromKernelWorker);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events, [{ type: 'listen', port: 80, listening: true, pid: 5 }]);

    // The frame reports that the kernel worker failed: pending calls fail, later ones still go out.
    port2.onmessage = null;
    const pending = link.call('echo', 'lost');
    link.fail('boom');
    await assert.rejects(pending, /kernel worker failed: boom/);
    // Closing asks the kernel to stop, fails what is pending and what comes later, and ends the worker after that.
    const last = link.call('echo', 'last');
    const asked: string[] = [];
    port2.onmessage = (ev: MessageEvent) => asked.push((ev.data as CallMessage).method);
    const closed = link.close();
    await assert.rejects(last, /shut down/);
    await assert.rejects(link.call('echo', 'late'), /shut down/);
    assert.equal(terminated, 0);
    assert.equal(link.close(), closed);
    await closed;
    // The two calls made while the kernel was deaf reach it first; the late one never left.
    assert.deepEqual([asked, terminated], [['echo', 'echo', 'shutdown'], 1]);
    port2.close();
  });

  it('transfers the MessagePorts of a call, and passes a file\'s bytes however large (no RangeError)', async () => {
    const sent: { msg: CallMessage; transfer?: Transferable[] }[] = [];
    const port = { onmessage: null, postMessage: (msg: unknown, transfer?: Transferable[]) => void sent.push({ msg: msg as CallMessage, transfer }) };
    const link = new WorkerLink(port, null, () => {});
    // A directory mount in a frame hands over a port in an argument's property.
    const { port1, port2 } = new MessageChannel();
    void link.call('mount', '/mnt/p', { type: 'directory', port: port2 }, false);
    assert.deepEqual(sent[0].transfer, [port2]);
    // box.writeFile() of 128 MiB and more: the bytes are not looked through (an array cannot hold that many elements).
    const big = new Uint8Array(2 ** 27 + 1);
    const errors: unknown[] = [];
    void link.call('writeFile', '/tmp/big', big, 0o644).catch((err) => errors.push(err));
    void link.call('writeFile', '/tmp/big', big.buffer, 0o644).catch((err) => errors.push(err));
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(errors, []);
    assert.deepEqual([sent[1].transfer, sent[2].transfer], [[], []]);
    assert.equal((sent[1].msg.args[1] as Uint8Array).byteLength, 2 ** 27 + 1);
    port1.close();
    port2.close();
  });

  it('reports a kernel that could not boot', async () => {
    const { port1, port2 } = new MessageChannel();
    const link = new WorkerLink(port1 as unknown as MessagePort, null, () => port1.close());
    port2.postMessage({ type: 'boot-error', error: { message: 'cannot load kernel.worker.js' } } satisfies FromKernelWorker);
    await assert.rejects(link.ready, { code: 'EIO', message: 'cannot load kernel.worker.js' });
    await link.close();
    port2.close();
  });

  it('passes on the error of a frame without shared memory, code and all', async () => {
    // What the frame page sends when it is started without shared memory (src/frame/frame.ts).
    const sent = noSharedMemory('it is not cross-origin isolated', 'http://box.example/frame.html');
    assert.deepEqual(serializeError(sent), { message: sent.message, errno: 95 });
    assert.equal(sent.code, 'EOPNOTSUPP');
    assert.ok(sent.message.startsWith(`${NO_SHARED_MEMORY} in the frame http://box.example/frame.html: it is not cross-origin isolated. `));
    assert.match(sent.message, /"Document-Isolation-Policy: isolate-and-require-corp" \(Chromium 137 and later/);
    assert.match(sent.message, /"Cross-Origin-Opener-Policy: same-origin" and "Cross-Origin-Embedder-Policy: require-corp" \(every browser\)/);
    const { port1, port2 } = new MessageChannel();
    const link = new WorkerLink(port1 as unknown as MessagePort, null, () => port1.close());
    port2.postMessage({ type: 'boot-error', error: serializeError(sent) } satisfies FromKernelWorker);
    await assert.rejects(link.ready, (err: unknown) => isH5BoxError(err, 'EOPNOTSUPP') && err.message === sent.message);
    await link.close();
    port2.close();
  });

  it('a page without shared memory: the same code and start, its own ways out', () => {
    // Node.js is not a cross-origin isolated document.
    assert.equal(sharedMemoryMissing(), 'it is not cross-origin isolated');
    const err = noSharedMemory('it is not cross-origin isolated');
    assert.equal(err.code, 'EOPNOTSUPP');
    assert.ok(err.message.startsWith(`${NO_SHARED_MEMORY} in this page: it is not cross-origin isolated. Serve this page with "Cross-Origin-Opener-Policy`));
    assert.match(err.message, /boot\(\{ frame \}\)\) whose page is served with "Document-Isolation-Policy: isolate-and-require-corp"/);
  });

  it('a page that is not a secure context: said so, with https or localhost as the way out, not the headers', () => {
    // As a browser has it at a plain http address other than localhost, where no header isolates a page.
    const g = globalThis as { isSecureContext?: boolean };
    const had = Object.getOwnPropertyDescriptor(g, 'isSecureContext');
    Object.defineProperty(g, 'isSecureContext', { value: false, configurable: true });
    try {
      const why = sharedMemoryMissing();
      assert.equal(why, 'it is not a secure context');
      const err = noSharedMemory(why!);
      assert.equal(err.code, 'EOPNOTSUPP');
      assert.ok(err.message.startsWith(`${NO_SHARED_MEMORY} in this page: it is not a secure context. Open this page at an https address, or at localhost`), err.message);
      assert.doesNotMatch(err.message, /Cross-Origin-Opener-Policy|Document-Isolation-Policy/);
      const framed = noSharedMemory(why!, 'http://box.example/frame.html');
      const start = `${NO_SHARED_MEMORY} in the frame http://box.example/frame.html: it is not a secure context. Open the frame page and the page that embeds it at an https address`;
      assert.ok(framed.message.startsWith(start), framed.message);
    } finally {
      if (had) Object.defineProperty(g, 'isSecureContext', had);
      else delete g.isSecureContext;
    }
    // A secure context that is not isolated: the headers, as before.
    assert.equal(sharedMemoryMissing(), 'it is not cross-origin isolated');
  });
});

describe('portals of a box whose origin is elsewhere', () => {
  it('are served by the given host, with URLs it chooses; listening servers are announced', async () => {
    const listeners: ((e: ServiceEvent) => void)[] = [];
    const link: KernelLink = {
      call: async <T>(method: string) => (method === 'listeningPorts' ? [8080] : undefined) as T,
      onEvent: (l) => listeners.push(l),
      close: async () => {},
    };
    const asked: [string, PortalOptions][] = [];
    const box = new H5Box(link, async (id, options) => {
      asked.push([id, options]);
      return `http://box.example/__portal__/${id}/`;
    });
    const seen: PortalInfo[] = [];
    box.onPortal((p) => seen.push(p));
    // A server that listened before portals were enabled: the process that called listen(), as its kernel said.
    for (const l of listeners) l({ type: 'listen', port: 8080, listening: true, pid: 7 });
    assert.deepEqual(seen, []);
    await box.enablePortals();
    assert.deepEqual(asked, [[box.id, {}]]);
    assert.deepEqual(seen, [{ port: 8080, url: `http://box.example/__portal__/${box.id}/8080/`, pid: 7 }]);
    for (const l of listeners) l({ type: 'listen', port: 3000, listening: true, pid: 42 });
    assert.deepEqual(seen[1], { port: 3000, url: `http://box.example/__portal__/${box.id}/3000/`, pid: 42 });
    // Without a host, portals are this page's: they need the service worker's URL.
    await assert.rejects(new H5Box(link).enablePortals(), { code: 'EINVAL' });
    // A link that cannot stop on its own (no onFailure): the box's onFailure never calls back.
    assert.equal(typeof box.onFailure(() => assert.fail('called')), 'function');
  });

  it("are stopped through the kernel's port; a kernel older than this script refuses stopPortal() with EOPNOTSUPP", async () => {
    const listeners: ((e: ServiceEvent) => void)[] = [];
    const calls: string[] = [];
    // A kernel worker of an earlier dist/ (a frame's): it has no portService, and its listen events no pid.
    const link: KernelLink = {
      call: async <T>(method: string, ...args: unknown[]) => {
        calls.push(`${method} ${args.join(' ')}`);
        if (method === 'listeningPorts') return [] as T;
        throw new H5BoxError(`unknown kernel method ${method}`);
      },
      onEvent: (l) => listeners.push(l),
      close: async () => {},
    };
    const box = new H5Box(link, async (id) => `http://box.example/__portal__/${id}/`);
    const seen: PortalInfo[] = [];
    box.onPortal((p) => seen.push(p));
    await box.enablePortals();
    for (const l of listeners) l({ type: 'listen', port: 3000, listening: true } as ServiceEvent);
    assert.deepEqual(seen, [{ port: 3000, url: `http://box.example/__portal__/${box.id}/3000/`, pid: 0 }]);
    await assert.rejects(box.stopPortal(3000), {
      code: 'EOPNOTSUPP',
      message: "EOPNOTSUPP: box.stopPortal(): the box's kernel is older than h5box.js (a frame's dist/ of an earlier version)",
    });
    assert.deepEqual(calls, ['listeningPorts ', 'portService 3000']);
  });
});

describe('portals enabled after servers listen', () => {
  it("tells of the servers that listen, not of a port of the kernel's own helpers", async () => {
    const kernel = createKernel();
    const link = new LocalLink();
    link.attach(new KernelService(kernel, link.emit));
    const box = new H5Box(link, async (id) => `http://box.example/__portal__/${id}/`);
    const listen = (port: number): Socket => {
      const s = new Socket(kernel.net, A.AF_INET, A.SOCK_STREAM, 0, 0).ref();
      s.bind(null as never, { family: A.AF_INET, addr: '0.0.0.0', port });
      s.listen(4);
      return s;
    };
    // What the fetch network's helper does (backend-kernel.ts, reservePort): its port is no portal.
    kernel.net.internalPorts.set(3201, null);
    const sockets = [listen(3200), listen(3201)];
    try {
      const seen: number[] = [];
      box.onPortal((p) => seen.push(p.port));
      await box.enablePortals();
      assert.deepEqual(seen, [3200]);
    } finally {
      for (const s of sockets) s.closeFromHost();
      await box.shutdown();
    }
  });
});

describe('the frame in the embedding page (openFrame)', () => {
  const BOX = 'http://box.example';
  const boot: FrameBoot = { connect: [] };
  /** A node of the document (or not in it): what is appended to it. */
  class FakeNode {
    readonly children: FakeIframe[] = [];
    readonly isConnected: boolean;
    constructor(isConnected = true) {
      this.isConnected = isConnected;
    }
    append(el: FakeIframe): void {
      this.children.push(el);
      el.parentNode = this;
    }
    contains(el: unknown): boolean {
      return this.children.includes(el as FakeIframe);
    }
  }
  class FakeIframe {
    parentNode: FakeNode | null = null;
    onload: (() => void) | null = null;
    src = '';
    allow = '';
    hidden = false;
    style = { cssText: '' };
    readonly ownerDocument = {
      body: null as unknown,
      activeElement: null as unknown,
      addEventListener() {},
      removeEventListener() {},
      hasFocus: () => true,
      defaultView: { addEventListener() {}, removeEventListener() {}, focus() {} },
    };
    readonly attributes: Record<string, string> = {};
    readonly posted: { message: unknown; origin: string; ports: MessagePort[] }[] = [];
    readonly contentWindow = { postMessage: (message: unknown, origin: string, ports: MessagePort[]) => void this.posted.push({ message, origin, ports }) };
    setAttribute(name: string, value: string): void {
      this.attributes[name] = value;
    }
    get isConnected(): boolean {
      return !!this.parentNode?.isConnected;
    }
    remove(): void {
      this.parentNode?.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }
  }
  /** Just enough of a page: its document's body, the iframes made, and the window's messages. */
  function page() {
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const iframes: FakeIframe[] = [];
    const body = new FakeNode();
    const globals = {
      location: { href: 'http://app.example/' },
      document: { body, documentElement: body, createElement: () => iframes[iframes.push(new FakeIframe()) - 1] },
      addEventListener: (type: string, l: (ev: unknown) => void) => (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(l),
      removeEventListener: (type: string, l: (ev: unknown) => void) => listeners.get(type)?.delete(l),
      HTMLElement: class {},
    };
    const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    restore = () => {
      for (const [k, d] of Object.entries(saved)) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    };
    const dispatch = (type: string, ev: unknown) => {
      for (const l of [...(listeners.get(type) ?? [])]) l(ev);
    };
    /** A message to the page's window, as from `source`. */
    const message = (source: unknown, origin = BOX, hello: object = {}) => dispatch('message', { source, origin, data: { type: FRAME_HELLO, ...hello } });
    /** A securitypolicyviolation event of this page's policy (by default: its frame-src refused the frame's URL). */
    const violation = (init: Partial<SecurityPolicyViolationEvent>) =>
      dispatch('securitypolicyviolation', { disposition: 'enforce', effectiveDirective: 'frame-src', violatedDirective: 'frame-src', originalPolicy: "frame-src 'self'", ...init });
    /** How many listeners of `type` the page has. */
    const listening = (type: string) => listeners.get(type)?.size ?? 0;
    return { body, iframes, message, violation, listening };
  }
  let restore = () => {};
  afterEach(() => {
    restore();
    mock.timers.reset();
    mock.restoreAll();
  });

  it('puts the iframe where the embedder says, talks to its window only, and takes it out at shutdown', async () => {
    const { body, iframes, message } = page();
    const parent = new FakeNode();
    const opening = openFrame({ url: `${BOX}/h5box/frame.html`, parent: parent as unknown as Element }, boot);
    const [iframe] = iframes;
    assert.deepEqual([parent.children, body.children, iframe.src], [[iframe], [], `${BOX}/h5box/frame.html`]);
    // Hello from another window, or from the iframe's window on another origin, is not the frame's.
    message({ postMessage() {} });
    message(iframe.contentWindow, 'http://app.example');
    message(iframe.contentWindow);
    const { link } = await opening;
    assert.equal(iframe.posted.length, 1);
    assert.deepEqual([iframe.posted[0].origin, iframe.posted[0].ports.length, (iframe.posted[0].message as { type: string }).type], [BOX, 2, FRAME_HELLO]);
    await link.close();
    assert.deepEqual(parent.children, []);
  });

  it("allows the frame nothing but its scripts, its origin, downloads, forms and isolation unless the embedder lists more (allow); refuses what it does not know before any iframe", async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { iframes } = page();
    const parent = new FakeNode();
    void openFrame({ url: `${BOX}/frame.html`, parent: parent as unknown as Element }, boot).catch(() => {});
    assert.deepEqual([iframes[0].attributes, iframes[0].allow], [{ sandbox: 'allow-scripts allow-same-origin allow-downloads allow-forms' }, 'cross-origin-isolated']);
    void openFrame({ url: `${BOX}/frame.html`, parent: parent as unknown as Element, allow: ['fullscreen', 'pointer-lock'] }, boot).catch(() => {});
    assert.deepEqual([iframes[1].attributes, iframes[1].allow], [{ sandbox: 'allow-scripts allow-same-origin allow-downloads allow-forms allow-pointer-lock' }, 'cross-origin-isolated; fullscreen']);
    for (const bad of [['camera'], ['fullscreen', 'Fullscreen'], 'fullscreen', [1]]) {
      await assert.rejects(openFrame({ url: `${BOX}/frame.html`, parent: parent as unknown as Element, allow: bad as FrameCapability[] }, boot), {
        code: 'EINVAL',
        message: /^EINVAL: frame\.allow: /,
      });
    }
    assert.equal(iframes.length, 2);
  });

  it('maps each capability: pointer-lock to the sandbox, the others to allow, in one order whatever the order given', () => {
    assert.deepEqual(frameAttributes(), { sandbox: 'allow-scripts allow-same-origin allow-downloads allow-forms', allow: 'cross-origin-isolated' });
    assert.deepEqual(frameAttributes([]), frameAttributes());
    assert.deepEqual(frameAttributes(['clipboard-write', 'autoplay', 'screen-wake-lock', 'fullscreen', 'pointer-lock', 'fullscreen']), {
      sandbox: 'allow-scripts allow-same-origin allow-downloads allow-forms allow-pointer-lock',
      allow: 'cross-origin-isolated; fullscreen; screen-wake-lock; autoplay; clipboard-write',
    });
    // Web Serial in the frame (box.serial, docs/serial.md): the iframe's allow="serial".
    assert.deepEqual(frameAttributes(['serial', 'fullscreen']), {
      sandbox: 'allow-scripts allow-same-origin allow-downloads allow-forms',
      allow: 'cross-origin-isolated; fullscreen; serial',
    });
    assert.deepEqual(FRAME_CAPABILITIES, ['pointer-lock', 'fullscreen', 'screen-wake-lock', 'autoplay', 'clipboard-write', 'serial']);
    assert.throws(() => frameAttributes(['geolocation' as FrameCapability]), {
      code: 'EINVAL',
      message: 'EINVAL: frame.allow: unknown capability "geolocation": one of pointer-lock, fullscreen, screen-wake-lock, autoplay, clipboard-write, serial',
    });
    assert.throws(() => frameAttributes('fullscreen' as unknown as FrameCapability[]), { code: 'EINVAL', message: 'EINVAL: frame.allow: not a list of capabilities' });
    // A hole or an undefined in the list is no capability either.
    for (const bad of [[undefined], ['fullscreen', undefined], [null], [, 'fullscreen']]) {
      assert.throws(() => frameAttributes(bad as FrameCapability[]), { code: 'EINVAL', message: /^EINVAL: frame\.allow: unknown capability (undefined|null): / });
    }
  });

  it('goes into the body by default; refuses a parent outside the document; removes a frame that does not start', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { body, iframes } = page();
    void openFrame({ url: `${BOX}/frame.html` }, boot).catch(() => {});
    assert.deepEqual(body.children, [iframes[0]]);
    // Detached: an iframe there would never load, and boot() never end.
    await assert.rejects(openFrame({ url: `${BOX}/frame.html`, parent: new FakeNode(false) as unknown as ShadowRoot }, boot), {
      code: 'EINVAL',
      message: 'EINVAL: frame.parent is not in the document',
    });
    assert.equal(iframes.length, 1);
    const parent = new FakeNode();
    const opening = openFrame({ url: `${BOX}/missing.html`, parent: parent as unknown as Element }, boot);
    iframes[1].onload?.();
    mock.timers.tick(5000);
    await assert.rejects(opening, { code: 'ETIMEDOUT', message: /did not start within 5 s of loading/ });
    assert.deepEqual(parent.children, []);
  });

  /** Whether `p` has settled, once what is queued has run. */
  const settled = async (p: Promise<unknown>) => {
    let done = false;
    p.then(() => (done = true), () => (done = true));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    return done;
  };

  it('a frame that never loads (a policy refused it, in Firefox and WebKit): ETIMEDOUT 20 s after it was added, and removed', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    page();
    const parent = new FakeNode();
    const opening = openFrame({ url: `${BOX}/refused.html`, parent: parent as unknown as Element }, boot);
    mock.timers.tick(19_999);
    assert.deepEqual([await settled(opening), parent.children.length], [false, 1]);
    mock.timers.tick(1);
    await assert.rejects(opening, {
      code: 'ETIMEDOUT',
      message: `ETIMEDOUT: the frame ${BOX}/refused.html neither loaded nor started within 20 s: a policy may refuse it (this page's Content-Security-Policy frame-src, the frame's Cross-Origin-Embedder-Policy or Cross-Origin-Resource-Policy), or its address cannot be reached`,
    });
    assert.deepEqual(parent.children, []);
  });

  it("this page's policy refuses the frame: EACCES at once, naming the directive, and removed; report-only and other refusals do not count", async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { iframes, message, violation, listening } = page();
    const url = `${BOX}/h5box/frame.html`;
    const cases: [Partial<SecurityPolicyViolationEvent>, string][] = [
      [{ blockedURI: url }, `its "frame-src 'self'" must allow ${BOX}`],
      // Falling back: some browsers report the origin alone, the directive of their own, or one with its value.
      [{ blockedURI: BOX, effectiveDirective: 'frame-src', violatedDirective: 'default-src', originalPolicy: "script-src 'self'; default-src 'self' https://cdn.example" }, `its "default-src 'self' https://cdn.example" must allow ${BOX}`],
      [{ blockedURI: `${BOX}/`, effectiveDirective: '', violatedDirective: "child-src 'none'", originalPolicy: "child-src 'none'; img-src *" }, `its "child-src 'none'" must allow ${BOX}`],
    ];
    for (const [init, says] of cases) {
      const parent = new FakeNode();
      const opening = openFrame({ url, parent: parent as unknown as Element }, boot);
      violation(init);
      await assert.rejects(opening, { code: 'EACCES', message: `EACCES: this page's Content-Security-Policy refuses the frame ${url}: ${says}` });
      assert.deepEqual([parent.children, listening('securitypolicyviolation'), listening('message')], [[], 0, 0]);
    }
    // Not this frame's refusal: a report-only policy, another directive, another address. It still boots.
    const parent = new FakeNode();
    const opening = openFrame({ url, parent: parent as unknown as Element }, boot);
    violation({ blockedURI: url, disposition: 'report' });
    violation({ blockedURI: url, effectiveDirective: 'img-src', violatedDirective: 'img-src' });
    violation({ blockedURI: 'http://other.example/frame.html' });
    violation({ blockedURI: `${BOX}/elsewhere.html` });
    assert.equal(await settled(opening), false);
    message(iframes.at(-1)!.contentWindow);
    const { link } = await opening;
    assert.equal(listening('securitypolicyviolation'), 0);
    const closed = link.close();
    mock.timers.tick(300);
    await closed;
  });

  it('a frame that loads late still has 5 s from its load', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { iframes } = page();
    const parent = new FakeNode();
    const opening = openFrame({ url: `${BOX}/slow.html`, parent: parent as unknown as Element }, boot);
    mock.timers.tick(18_000);
    iframes[0].onload?.();
    mock.timers.tick(4_999);
    assert.equal(await settled(opening), false);
    mock.timers.tick(1);
    await assert.rejects(opening, { code: 'ETIMEDOUT', message: /did not start within 5 s of loading/ });
    assert.deepEqual(parent.children, []);
  });

  /** Lets messages between real MessagePorts go back and forth (setImmediate is not mocked). */
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  /**
   * A frame that has started, under a fake clock (timers and performance.now()): the frame's page answers pings
   * while `frame.answering`, the box's worker while `frame.workerAnswering` (both from the start unless `silent`),
   * and its kernel answers no call but spawn (`frame.calls` are those it got). `look()` is one look of the
   * watch, `ms` later, messages flushed.
   */
  async function started({ silent = false, hello = {} } = {}) {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 0 };
    mock.method(performance, 'now', () => clock.now);
    const { iframes, message } = page();
    const parent = new FakeNode();
    const opening = openFrame({ url: `${BOX}/frame.html`, parent: parent as unknown as Element }, boot);
    const iframe = iframes.at(-1)!;
    message(iframe.contentWindow, BOX, hello);
    const { link, portals, screens } = await opening;
    const [kernel, control] = iframe.posted[0].ports;
    // `old`: a frame.js older than h5box.js: 'none' knows nothing of the portals' csp (it serves without, and does
    // not say with what); 'owner' adds it itself, where a page of the box gets around it (it says so, not its worker).
    // `reply`: what the frame says instead, if anything.
    const frame = {
      answering: !silent,
      workerAnswering: !silent,
      pings: 0,
      workerPings: 0,
      calls: [] as string[],
      portals: [] as FrameRequest[],
      displays: [] as FrameRequest[],
      old: false as false | 'none' | 'owner',
      reply: null as Record<string, unknown> | null,
      /** persistStorage() asked of the frame: their ids (the test answers on the port). */
      persists: [] as number[],
    };
    control.onmessage = (ev: MessageEvent) => {
      const req = ev.data as FrameRequest;
      if (req.type === 'persist') frame.persists.push(req.id);
      if (req.type === 'display') {
        frame.displays.push(req);
        const info = req.op === 'attach' ? { width: 800, height: 600, scale: 1, frameRate: 10, socket: '/run/wayland-0', env: {} } : undefined;
        control.postMessage({ type: 'display', id: req.id, ...(info ? { info } : {}) } satisfies FrameReply);
      }
      if (req.type === 'portals') {
        frame.portals.push(req);
        const said = frame.old === 'none' ? {} : frame.old === 'owner' ? { csp: req.csp } : { csp: req.csp, worker: true as const };
        control.postMessage({ type: 'done', id: req.id, ...said, ...frame.reply } as FrameReply);
      }
      if (req.type !== 'ping') return;
      frame.pings++;
      if (frame.answering) control.postMessage({ type: 'pong' });
    };
    kernel.onmessage = (ev: MessageEvent) => {
      const call = ev.data as ToKernelWorker;
      if (call.type === 'ping') {
        frame.workerPings++;
        if (frame.workerAnswering) kernel.postMessage({ type: 'pong' } satisfies FromKernelWorker);
        return;
      }
      if (call.type !== 'call') return;
      frame.calls.push(call.method);
      // A process starts (and runs for good); nothing else is answered.
      if (call.method === 'spawn') kernel.postMessage({ type: 'result', id: call.id, result: 7 } satisfies FromKernelWorker);
    };
    kernel.postMessage({ type: 'ready' } satisfies FromKernelWorker);
    await link.ready;
    // What the embedder hears of it: the box's onFailure.
    const heard: string[] = [];
    const box = new H5Box(link, async (id) => `${BOX}/__portal__/${id}/`);
    box.onFailure((err) => heard.push(`${err.code} ${err.message}`));
    const look = async (ms = WATCH_MS) => {
      clock.now += ms;
      mock.timers.tick(ms);
      await flush();
    };
    await flush();
    return { link, box, portals, screens, parent, iframe, frame, heard, look, message, ports: [kernel, control] };
  }
  const gone = (why: string) => `EIO the box's frame stopped responding and was shut down (${why}); boot a new one`;

  it('a frame that lives is not taken for gone: with no call for an hour, a call its kernel never answers, a background tab and a sleep', async () => {
    const { link, frame, heard, look, ports } = await started();
    // The kernel is busy with one call for good (a command that runs for hours is fine).
    const busy = link.call('wait', 1);
    for (let i = 0; i < 3600; i++) await look();
    // A background tab: this page's timers once a minute, for an hour; then the computer sleeps for an hour.
    for (let i = 0; i < 60; i++) await look(60_000);
    await look(3_600_000);
    for (let i = 0; i < 2 * MISSES; i++) await look();
    assert.deepEqual([heard, await settled(busy), frame.calls], [[], false, ['wait']]);
    assert.ok(frame.pings > 3600 && frame.workerPings === frame.pings, `${frame.pings} ${frame.workerPings}`);
    // Calls still go out.
    void link.call('exists', '/').catch(() => {});
    await flush();
    assert.deepEqual(frame.calls, ['wait', 'exists']);
    const closed = link.close();
    mock.timers.tick(300);
    await closed;
    await assert.rejects(busy, /shut down/);
    assert.deepEqual(heard, []);
    for (const p of ports) p.close();
  });

  it('the iframe taken out of the document: a call in flight fails at the next look, later ones at once, all alike; heard of once', async () => {
    const { link, box, iframe, frame, heard, look, ports } = await started();
    const inFlight = link.call('wait', 1);
    inFlight.catch(() => {}); // looked at below
    const proc = box.run('/bin/sleep', ['100']);
    assert.equal(await proc.started, 7);
    proc.exited.catch(() => {});
    await look();
    iframe.remove();
    // Not a ping's worth of waiting: one look.
    await look();
    const why = gone('its iframe was taken out of the document');
    await assert.rejects(inFlight, (err: Error) => isH5BoxError(err, 'EIO') && `EIO ${err.message}` === why);
    // A process it ran ends with it, as far as this page can tell.
    await assert.rejects(proc.exited, (err: Error) => `EIO ${err.message}` === why);
    assert.deepEqual(heard, [why]);
    const calls = frame.calls.length;
    await assert.rejects(link.call('exists', '/'), (err: Error) => `${(err as { code?: string }).code} ${err.message}` === why);
    assert.equal(frame.calls.length, calls, 'nothing more went to the frame');
    // A listener that comes later hears of it at once; shutdown() resolves at once; nothing more is heard.
    const late: string[] = [];
    link.onFailure((err) => late.push(err.code));
    await flush();
    await link.close();
    assert.deepEqual([late, heard.length], [['EIO'], 1]);
    for (const p of ports) p.close();
  });

  it('a call made once the iframe is out of the document fails at once, without waiting for a look', async () => {
    const { link, iframe, frame, heard, ports } = await started();
    iframe.remove();
    const why = gone('its iframe was taken out of the document');
    await assert.rejects(link.call('exists', '/'), (err: Error) => `EIO ${err.message}` === why);
    assert.deepEqual([heard, frame.calls], [[why], []]);
    for (const p of ports) p.close();
  });

  it("the page's main thread held up while the worker answers, or the worker busy while the page answers: never gone", async () => {
    const { link, frame, heard, look, ports } = await started();
    // A loop or a breakpoint in a page of the box on the frame's origin, for an hour: calls go to the worker.
    frame.answering = false;
    for (let i = 0; i < 3600; i++) await look();
    // The worker in a long synchronous step (or stopped at a breakpoint) for an hour, the page answering.
    [frame.answering, frame.workerAnswering] = [true, false];
    for (let i = 0; i < 3600; i++) await look();
    // In turn, a look at a time.
    for (let i = 0; i < 600; i++) {
      [frame.answering, frame.workerAnswering] = [i % 2 === 0, i % 2 === 1];
      await look();
    }
    assert.deepEqual(heard, []);
    const closed = link.close();
    mock.timers.tick(300);
    await closed;
    for (const p of ports) p.close();
  });

  it("neither answers any more (crashed, navigated away): gone 10 s after the ping not answered, not before", async () => {
    const { link, iframe, frame, heard, look, ports } = await started();
    for (let i = 0; i < 5; i++) await look();
    [frame.answering, frame.workerAnswering] = [false, false];
    const inFlight = link.call('wait', 1);
    inFlight.catch(() => {}); // looked at below
    // The ping sent at the last look answered; the next one (one look on) is not.
    for (let i = 0; i < 1 + SILENCE_MS / WATCH_MS - 1; i++) await look();
    assert.deepEqual([heard, await settled(inFlight), iframe.isConnected], [[], false, true]);
    await look();
    const why = gone(`neither its page nor the box's worker has answered for ${SILENCE_MS / 1000} s`);
    await assert.rejects(inFlight, (err: Error) => `EIO ${err.message}` === why);
    assert.deepEqual(heard, [why]);
    // The frame is ended: its iframe goes.
    assert.equal(iframe.isConnected, false);
    await link.close();
    for (const p of ports) p.close();
  });

  it("portals: the box's csp goes to the frame, whose service worker must say it adds it; a frame older than h5box.js is not used", async () => {
    const { link, portals, frame, ports } = await started();
    const csp = "img-src 'self'; worker-src 'none'";
    const replaced: [string, string | null][] = [];
    const asking = portals('b1', { csp }, (said) => replaced.push(['b1', said]));
    await flush();
    assert.equal(await asking, `${BOX}/__portal__/b1/`);
    const refused = `EOPNOTSUPP: the frame ${BOX}/frame.html does not add the portals' csp in its service worker: it is older than h5box.js`;
    // Older frames: one that knows nothing of the csp, one that adds it itself (in the frame, not in its worker).
    for (const old of ['none', 'owner'] as const) {
      frame.old = old;
      const asked = portals(`b2-${old}`, { csp }, () => {});
      asked.catch(() => {});
      await flush();
      await assert.rejects(asked, { code: 'EOPNOTSUPP', message: refused }, old);
    }
    frame.old = false;
    // The worker's word for another policy than the one asked for is no better.
    frame.reply = { csp: "img-src 'none'" };
    const other = portals('b2-other', { csp }, () => {});
    other.catch(() => {});
    await flush();
    await assert.rejects(other, { code: 'EOPNOTSUPP', message: refused });
    // The frame's error, with its code.
    frame.reply = { error: 'ETIMEDOUT: the portal service worker did not start within 10 s', errno: 110 };
    const failed = portals('b2-failed', { csp }, () => {});
    failed.catch(() => {});
    await flush();
    await assert.rejects(failed, { code: 'ETIMEDOUT', message: 'ETIMEDOUT: the portal service worker did not start within 10 s' });
    frame.reply = null;
    // Without a policy, an older frame serves as it did.
    frame.old = 'none';
    const plain = portals('b3', {}, () => {});
    await flush();
    assert.equal(await plain, `${BOX}/__portal__/b3/`);
    assert.deepEqual(
      frame.portals.map((r) => r.type === 'portals' && [r.box, r.csp]),
      [['b1', csp], ['b2-none', csp], ['b2-owner', csp], ['b2-other', csp], ['b2-failed', csp], ['b3', undefined]],
    );
    // The frame's worker now adds another policy (a later call on its origin): the box that asked for this one hears of it.
    ports[1].postMessage({ type: 'replaced', box: 'b1', csp: null } satisfies FrameReply);
    ports[1].postMessage({ type: 'replaced', box: 'no-such-box', csp: null } satisfies FrameReply);
    await flush();
    assert.deepEqual(replaced, [['b1', null]]);
    const closed = link.close();
    mock.timers.tick(300);
    await closed;
    for (const p of ports) p.close();
  });

  it("persistStorage(): the frame's document asks the browser, its answer comes however late (Firefox asks the user); a frame older than h5box.js is not asked", async () => {
    const { link, frame, ports, look } = await started({ hello: { persist: true } });
    const asked = link.persist!();
    await flush();
    // An hour on, the user has not answered yet: still pending.
    for (let i = 0; i < 3600; i++) await look();
    assert.equal(await settled(asked), false);
    ports[1].postMessage({ type: 'persisted', id: frame.persists[0], persisted: true } satisfies FrameReply);
    await flush();
    assert.equal(await asked, true);
    const refused = assert.rejects(link.persist!(), { code: 'EOPNOTSUPP', message: 'EOPNOTSUPP: no storage manager' });
    await flush();
    ports[1].postMessage({ type: 'persisted', id: frame.persists[1], error: 'EOPNOTSUPP: no storage manager', errno: 95 } satisfies FrameReply);
    await flush();
    await refused;
    const closed = link.close();
    mock.timers.tick(300);
    await closed;
    for (const p of ports) p.close();
    restore();
    mock.timers.reset();
    mock.restoreAll();
    // A frame.js older than h5box.js does not say it takes the request.
    const old = await started();
    await assert.rejects(old.link.persist!(), { code: 'EOPNOTSUPP', message: `EOPNOTSUPP: box.persistStorage(): the frame ${BOX}/frame.html is older than h5box.js` });
    assert.deepEqual(old.frame.persists, []);
    const closing = old.link.close();
    mock.timers.tick(300);
    await closing;
    for (const p of old.ports) p.close();
  });

  it('captures: a frame whose service worker takes them gets the request with the port the document answers on; an older frame is not asked', async () => {
    const { link, portals, frame, ports } = await started();
    // A frame.js (or its portal.sw.js) older than h5box.js: it says nothing of captures.
    assert.equal(await portals('b1', {}, () => {}), `${BOX}/__portal__/b1/`);
    assert.equal(portals.capture, null);
    frame.reply = { capture: true };
    await portals('b1', {}, () => {});
    // (Read again: the assertion above has TypeScript take it for null for good.)
    const send: ((request: CaptureRequest, reply: MessagePort) => void) | null | undefined = Reflect.get(portals, 'capture');
    assert.equal(typeof send, 'function');
    const request: CaptureRequest = { type: CAPTURE_REQUEST, box: 'b1', port: 8080, mark: 'a'.repeat(32), settings: { fullPage: false, scale: 1, type: 'image/png', delayMs: null } };
    const passed = new Promise<[FrameRequest, MessagePort]>((resolve) => {
      ports[1].onmessage = (ev: MessageEvent) => resolve([ev.data, ev.ports[0]]);
    });
    const { port1, port2 } = new MessageChannel();
    send?.(request, port2);
    await flush();
    const [got, port] = await passed;
    // The request as it is, with the port: the frame's worker checks it, the document answers there.
    assert.deepEqual(got, { type: 'capture', request });
    const answered = new Promise((resolve) => (port1.onmessage = (ev) => resolve(ev.data)));
    port.postMessage({ type: 'error', code: 'ENOENT', message: 'none' });
    await flush();
    assert.deepEqual(await answered, { type: 'error', code: 'ENOENT', message: 'none' });
    port1.close();
    port.close();
    const closed = link.close();
    mock.timers.tick(300);
    await closed;
    for (const p of ports) p.close();
  });

  it('a frame that never answered a ping (a frame.js older than this script) is not taken for gone by silence; out of the document or loaded again, it is', async () => {
    const quiet = await started({ silent: true });
    for (let i = 0; i < 3600; i++) await quiet.look();
    await quiet.look(86_400_000);
    for (let i = 0; i < 100; i++) await quiet.look(60_000);
    // One ping went to each, and was never answered: none more.
    assert.deepEqual([quiet.heard, quiet.frame.pings, quiet.frame.workerPings], [[], 1, 1]);
    quiet.message(quiet.iframe.contentWindow);
    assert.deepEqual(quiet.heard, [gone('its page was loaded again')]);
    for (const p of quiet.ports) p.close();
    restore();
    mock.timers.reset();
    mock.restoreAll();
    const removed = await started({ silent: true });
    await removed.look();
    removed.iframe.remove();
    await removed.look();
    assert.deepEqual(removed.heard, [gone('its iframe was taken out of the document')]);
    for (const p of removed.ports) p.close();
  });

  it("a new page in the iframe (it said hello again: reloaded, or the iframe was moved) is gone at once; another window's hello is not", async () => {
    const { link, iframe, heard, message, ports } = await started();
    message({ postMessage() {} });
    message(iframe.contentWindow, 'http://app.example');
    assert.deepEqual(heard, []);
    message(iframe.contentWindow);
    assert.deepEqual(heard, [gone('its page was loaded again')]);
    await assert.rejects(link.call('exists', '/'), /its page was loaded again/);
    for (const p of ports) p.close();
  });

  it('old frame (no agentHandoff in FrameHello): plain attach works, handoff pause or controls rejects EOPNOTSUPP', async () => {
    const old = await started({ hello: {} });
    const container = old.parent as unknown as Element;
    await assert.rejects(old.screens.attach(container, { agent: { handoff: 'pause' } }), {
      code: 'EOPNOTSUPP',
      message: /older than h5box\.js/,
    });
    await assert.rejects(old.screens.attach(container, { agent: { controls: 'pause-only' } }), {
      code: 'EOPNOTSUPP',
      message: /older than h5box\.js/,
    });
    await assert.rejects(old.screens.attach(container, { agent: { controls: true } }), {
      code: 'EOPNOTSUPP',
      message: /older than h5box\.js/,
    });
    assert.equal(old.frame.displays.length, 0, 'older frame was not asked to attach');
    // Plain attach without new options still works on older frame.
    const info = await old.screens.attach(container, {});
    assert.equal(info.width, 800);
    assert.equal(old.frame.displays.length, 1);
    await old.screens.detach();
    const closedOld = old.link.close();
    mock.timers.tick(300);
    await closedOld;
    for (const p of old.ports) p.close();
    restore();
    mock.timers.reset();
    mock.restoreAll();

    // New frame with agentHandoff: true accepts handoff: 'pause' and controls.
    const fresh = await started({ hello: { agentHandoff: true } });
    const info2 = await fresh.screens.attach(fresh.parent as unknown as Element, { agent: { handoff: 'pause', controls: 'pause-only' } });
    assert.equal(info2.width, 800);
    assert.equal(fresh.frame.displays.length, 1);
    await fresh.screens.detach();
    const closedFresh = fresh.link.close();
    mock.timers.tick(300);
    await closedFresh;
    for (const p of fresh.ports) p.close();
  });
});

describe('watching a frame (watchFrame)', () => {
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });
  /** A watch under a fake clock (timers and performance.now()), whose pings the test answers; `lost` notes why it ended. */
  function watched() {
    mock.timers.enable({ apis: ['setTimeout'] });
    const clock = { now: 0 };
    mock.method(performance, 'now', () => clock.now);
    const state = { connected: true, pings: 0, lost: [] as string[] };
    const watch = watchFrame(
      () => state.connected,
      () => void state.pings++,
      (why) => void state.lost.push(why),
    );
    /** One look, `ms` after the last (timers that come due later run later: one look at a time). */
    const look = (ms = WATCH_MS) => {
      clock.now += ms;
      mock.timers.tick(ms);
    };
    return { state, watch, look, clock };
  }
  const silence = `neither its page nor the box's worker has answered for ${SILENCE_MS / 1000} s`;

  it('pings at once and at each look the frame owes none; an answer at any time clears what it owes', () => {
    const { state, watch, look } = watched();
    assert.equal(state.pings, 1);
    // Owed: no new ping until answered, however many looks.
    watch.answered();
    look();
    for (let i = 0; i < 5; i++) look();
    assert.deepEqual([state.pings, state.lost], [2, []]);
    watch.answered();
    look();
    assert.equal(state.pings, 3);
    // Answered at each look, it goes on for good.
    for (let i = 0; i < 10_000; i++) {
      watch.answered();
      look();
    }
    assert.deepEqual([state.pings, state.lost], [10_003, []]);
    watch.stop();
  });

  it('silence counts only once an answer came: never answered, never gone by it; answered once, then silent, gone', () => {
    const { state, watch, look } = watched();
    for (let i = 0; i < 3600; i++) look();
    look(86_400_000);
    assert.deepEqual([state.pings, state.lost], [1, []]);
    // The answer comes, then nothing more: gone SILENCE_MS after the ping that was not answered.
    watch.answered();
    look();
    for (let i = 0; i < SILENCE_MS / WATCH_MS - 1; i++) look();
    assert.deepEqual(state.lost, []);
    look();
    assert.deepEqual(state.lost, [silence]);
    look(100 * WATCH_MS);
    assert.equal(state.lost.length, 1);
  });

  it(`both: at least MISSES looks and SILENCE_MS: in front 10 s after the ping, a minute apart at the MISSES-th look`, () => {
    // Looks a second apart: the time decides (look 10).
    const front = watched();
    front.watch.answered();
    front.look();
    const sent = front.clock.now;
    for (let i = 0; i < 9; i++) front.look();
    assert.deepEqual(front.state.lost, []);
    front.look();
    assert.deepEqual([front.state.lost, front.clock.now - sent], [[silence], SILENCE_MS]);
    mock.timers.reset();
    mock.restoreAll();
    // Looks a minute apart (a background tab in Chromium): the looks decide, 3 minutes after the ping.
    const back = watched();
    back.watch.answered();
    back.look(60_000);
    const at = back.clock.now;
    for (let i = 0; i < MISSES - 1; i++) back.look(60_000);
    assert.deepEqual(back.state.lost, []);
    back.look(60_000);
    assert.deepEqual([back.state.lost, back.clock.now - at], [[silence], MISSES * 60_000]);
  });

  it('after a sleep of a day: the look that is due is one look; the answer that comes then keeps the frame', () => {
    const { state, watch, look } = watched();
    watch.answered();
    look();
    // The ping went just before the sleep; the timer comes at once when it ends, then one a second.
    look(86_400_000);
    look();
    assert.deepEqual(state.lost, []);
    watch.answered();
    for (let i = 0; i < 3600; i++) {
      look();
      watch.answered();
    }
    assert.deepEqual(state.lost, []);
    // Had nothing come after the sleep: gone at the MISSES-th look, two seconds on.
    look();
    look(86_400_000);
    for (let i = 0; i < MISSES - 2; i++) look();
    assert.deepEqual(state.lost, []);
    look();
    assert.deepEqual(state.lost, [silence]);
  });

  it('the iframe out of the document: gone at the next look, answered or not', () => {
    const { state, look } = watched();
    look(WATCH_MS - 1);
    state.connected = false;
    assert.deepEqual(state.lost, []);
    look(1);
    assert.deepEqual(state.lost, ['its iframe was taken out of the document']);
  });
});

describe('watching the keyboard in a frame (watchKeyboard)', () => {
  class FakeEl {
    isConnected = true;
    readonly name: string;
    readonly log: string[];
    constructor(name: string, log: string[]) {
      this.name = name;
      this.log = log;
    }
    focus(opts?: { preventScroll?: boolean }): void {
      this.log.push(`focus:${this.name}:${opts?.preventScroll === true}`);
    }
    blur(): void {
      this.log.push(`blur:${this.name}`);
    }
  }
  let restore = () => {};
  afterEach(() => {
    restore();
    mock.timers.reset();
    mock.restoreAll();
  });
  function setup() {
    mock.timers.enable({ apis: ['setTimeout'] });
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'HTMLElement', { value: FakeEl, configurable: true, writable: true });
    restore = () => {
      if (saved) Object.defineProperty(globalThis, 'HTMLElement', saved);
      else delete (globalThis as Record<string, unknown>).HTMLElement;
    };
    const log: string[] = [];
    const body = new FakeEl('body', log);
    const input = new FakeEl('input', log);
    const iframe = new FakeEl('iframe', log);
    const docListeners = new Map<string, Set<(ev: unknown) => void>>();
    const viewListeners = new Map<string, Set<() => void>>();
    const state = { active: input as FakeEl | null, hasFocus: true };
    const view = {
      focus: () => log.push('focus:window'),
      addEventListener: (type: string, fn: () => void) => (viewListeners.get(type) ?? viewListeners.set(type, new Set()).get(type)!).add(fn),
      removeEventListener: (type: string, fn: () => void) => viewListeners.get(type)?.delete(fn),
    };
    const doc = {
      body,
      defaultView: view,
      get activeElement() {
        return state.active;
      },
      hasFocus: () => state.hasFocus,
      addEventListener: (type: string, fn: (ev: unknown) => void) => (docListeners.get(type) ?? docListeners.set(type, new Set()).get(type)!).add(fn),
      removeEventListener: (type: string, fn: (ev: unknown) => void) => docListeners.get(type)?.delete(fn),
    };
    (iframe as unknown as { ownerDocument: unknown }).ownerDocument = doc;
    const sent: [string, number][] = [];
    const ats: (number | undefined)[] = [];
    const kb = watchKeyboard(iframe as unknown as HTMLIFrameElement, (to, seq, at) => (sent.push([to, seq]), ats.push(at)));
    const fireBlur = () => {
      for (const fn of [...(viewListeners.get('blur') ?? [])]) fn();
    };
    const fireFocusIn = (target: FakeEl, timeStamp?: number) => {
      state.active = target;
      for (const fn of [...(docListeners.get('focusin') ?? [])]) fn({ composedPath: () => [target], timeStamp });
    };
    return { kb, state, body, input, iframe, log, sent, ats, fireBlur, fireFocusIn };
  }

  it('tells the frame when the user\'s gesture that put the keyboard on an element of the page was (the event\'s time stamp; at the start, now)', () => {
    const { kb, input, ats, sent, fireFocusIn } = setup();
    assert.deepEqual([sent.splice(0), typeof ats.splice(0)[0]], [[['page', 1]], 'number']);
    fireFocusIn(input, 1234.5);
    assert.deepEqual([sent.splice(0), ats.splice(0)], [[['page', 2]], [1234.5]]);
    kb.stop();
  });

  it('asks the frame on sync blur (Chromium) and restores focus on taken', () => {
    const { kb, state, iframe, log, sent, fireBlur } = setup();
    assert.deepEqual(sent.splice(0), [['page', 1]]);
    kb.said('away', 1);
    state.active = iframe;
    fireBlur();
    assert.deepEqual(sent.splice(0), [['frame', 1]]);
    kb.said('taken', 1);
    assert.deepEqual(log, ['focus:window', 'focus:input:true']);
    kb.stop();
  });

  it('waits for Firefox activeElement to change from body to iframe after blur before asking the frame', () => {
    const { kb, state, body, iframe, log, sent, fireBlur } = setup();
    sent.splice(0);
    kb.said('away', 1);
    // Firefox: during window.blur activeElement is body while document.hasFocus() stays true.
    state.active = body;
    fireBlur();
    assert.deepEqual(sent, [], 'not asked while active is still body');
    mock.timers.tick(0);
    assert.deepEqual(sent, [], 'still waiting while body');
    state.active = iframe;
    mock.timers.tick(4);
    assert.deepEqual(sent.splice(0), [['frame', 1]]);
    kb.said('taken', 1);
    assert.deepEqual(log, ['focus:window', 'focus:input:true']);
    kb.stop();
  });

  it('early taken arriving before blur (or with no blur event at all in Firefox) restores as soon as active becomes iframe without another round trip', () => {
    const { kb, state, body, input, iframe, log, sent, fireBlur, fireFocusIn } = setup();
    sent.splice(0);
    kb.said('away', 1);
    // Case 1: taken arrives before blur while active is still input.
    kb.said('taken', 1);
    assert.deepEqual(log, [], 'does not call focus() before blur settles');
    state.active = body;
    fireBlur();
    assert.deepEqual(log, [], 'does not call focus() while active is still body');
    state.active = iframe;
    mock.timers.tick(0);
    assert.deepEqual(sent, [], 'restored directly without asking frame again');
    assert.deepEqual(log.splice(0), ['focus:window', 'focus:input:true']);
    // Case 2: blur fires first (active=body), then taken arrives while active is still body.
    fireFocusIn(input);
    assert.deepEqual(sent.splice(0), [['page', 2]]);
    state.active = body;
    fireBlur();
    kb.said('taken', 2);
    assert.deepEqual(log, []);
    state.active = iframe;
    mock.timers.tick(0);
    assert.deepEqual(sent, []);
    assert.deepEqual(log.splice(0), ['focus:window', 'focus:input:true']);
    // Case 3: Firefox after a programmatic restore moves activeElement from input to iframe with no blur event.
    fireFocusIn(input);
    assert.deepEqual(sent.splice(0), [['page', 3]]);
    kb.said('taken', 3);
    assert.deepEqual(log, []);
    mock.timers.tick(0);
    assert.deepEqual(log, [], 'still waiting while active is input');
    state.active = iframe;
    mock.timers.tick(4);
    assert.deepEqual(sent, []);
    assert.deepEqual(log.splice(0), ['focus:window', 'focus:input:true']);
    kb.stop();
  });

  it('an early taken met by the blur into the frame (Chromium) restores a task later, not in the blur event', () => {
    const { kb, state, iframe, log, sent, fireBlur } = setup();
    sent.splice(0);
    kb.said('away', 1);
    kb.said('taken', 1);
    state.active = iframe;
    fireBlur();
    assert.deepEqual(log, [], 'not in the blur event: the keys would still go to the page');
    mock.timers.tick(0);
    assert.deepEqual(sent, []);
    assert.deepEqual(log, ['focus:window', 'focus:input:true']);
    kb.stop();
  });

  it('expires an unmatched early taken so it cannot steal focus from a later user click into the frame', () => {
    let now = 1000;
    mock.method(performance, 'now', () => now);
    const { kb, state, iframe, log, sent, fireBlur } = setup();
    sent.splice(0);
    kb.said('away', 1);
    // Early taken arrives, but focus never actually leaves input.
    kb.said('taken', 1);
    now += 600;
    mock.timers.tick(0);
    // Later user clicks into iframe: must ask the frame, not restore from the expired taken.
    state.active = iframe;
    fireBlur();
    assert.deepEqual(log, []);
    assert.deepEqual(sent.splice(0), [['frame', 1]]);
    kb.stop();
  });

  it('ignores a stale taken from an earlier focus epoch so it cannot steal focus from a later click into the frame', () => {
    const { kb, state, input, iframe, log, sent, fireBlur, fireFocusIn } = setup();
    sent.splice(0);
    kb.said('away', 1);
    // Focus returns to input (seq 2); a late duplicate taken for seq 1 arrives.
    fireFocusIn(input);
    assert.deepEqual(sent.splice(0), [['page', 2]]);
    kb.said('taken', 1);
    // User later clicks into the frame: must ask frame for seq 2, not restore input.
    state.active = iframe;
    fireBlur();
    assert.deepEqual(log, []);
    assert.deepEqual(sent.splice(0), [['frame', 2]]);
    kb.stop();
  });

  it('does not poll or ask when blur leaves the window (!hasFocus), and stays compatible with older frames (no seq)', () => {
    const { kb, state, body, iframe, log, sent, fireBlur } = setup();
    sent.splice(0);
    kb.said('away');
    state.active = body;
    state.hasFocus = false;
    fireBlur();
    state.active = iframe;
    mock.timers.tick(100);
    assert.deepEqual(sent, []);
    // Older frame (no seq): taken restores when active is iframe and is ignored otherwise.
    state.hasFocus = true;
    state.active = body;
    kb.said('taken');
    assert.deepEqual(log, []);
    state.active = iframe;
    kb.said('taken');
    assert.deepEqual(log, ['focus:window', 'focus:input:true']);
    kb.stop();
  });
});

describe("the frame's page calls what the frame's side calls (FrameGate)", () => {
  const refused = (errno: number) => (err: unknown) => (err as { errno?: number }).errno === errno && /^E[A-Z]+: /.test((err as Error).message);
  /** display()'s operations that are the embedder's (kernel/display.ts displayCall). */
  const EMBEDDERS_DISPLAY = ['enable', 'windows', 'info', 'screenshot', 'capture', 'input', 'watch', 'started', 'watchApps', 'operator', 'watchOperator', 'pauseAgent', 'resumeAgent', 'setAgentActivity', 'webAnswer', 'readClipboard', 'writeClipboard'];

  it('refuses every other method of the kernel service with EACCES, before it is made', () => {
    const gate = new FrameGate();
    const methods = Object.getOwnPropertyNames(KernelService.prototype).filter((m) => m !== 'constructor' && typeof Object.getOwnPropertyDescriptor(KernelService.prototype, m)?.value === 'function');
    const others = methods.filter((m) => !(FRAME_CALLS as readonly string[]).includes(m));
    for (const m of ['open', 'read', 'close', 'writeFile', 'spawn', 'startCommand', 'auditRead', 'auditNote', 'mount', 'unmount', 'snapshot', 'restoreSnapshot', 'fetchReply', 'hostCommandWrite', 'write', 'shutdown', 'serial']) assert.ok(others.includes(m), m);
    for (const m of others) assert.throws(() => gate.check(m, []), refused(E.ACCES), m);
    assert.throws(() => gate.check('no such method', []), refused(E.ACCES));
    for (const m of FRAME_CALLS) assert.ok(methods.includes(m), `${m} is a method of the service`);
  });

  it("display(): the screen's operations; the embedder's, and those of no more, are refused", () => {
    const gate = new FrameGate();
    for (const op of FRAME_DISPLAY_OPS) gate.check('display', [op, {}]);
    // The desktop's "connect a serial device" is the frame's own (docs/serial.md): the port its document's chooser granted.
    assert.ok((FRAME_DISPLAY_OPS as readonly string[]).includes('serial'));
    for (const op of [...EMBEDDERS_DISPLAY, 'appFile', 'packageFiles', undefined, 7]) assert.throws(() => gate.check('display', [op]), refused(E.ACCES), String(op));
  });

  it('uses only the streams it opened, until it closes them', () => {
    const gate = new FrameGate();
    for (const m of ['httpHead', 'streamRead', 'streamWrite', 'streamShutdown', 'streamClose']) assert.throws(() => gate.check(m, [3]), refused(E.BADF), m);
    gate.done('httpOpen', [8080, {}], 3);
    gate.done('connectPort', [8080], 4);
    for (const id of [3, 4]) for (const m of ['httpHead', 'streamRead', 'streamWrite', 'streamShutdown', 'streamClose']) gate.check(m, [id]);
    assert.throws(() => gate.check('streamRead', [5]), refused(E.BADF), "another's stream");
    gate.done('streamClose', [3], undefined);
    assert.throws(() => gate.check('streamRead', [3]), refused(E.BADF), 'closed');
  });

  it('FrameKernel has those calls and no other (a type check)', () => {
    const kernel = null as FrameKernel | null;
    if (kernel) {
      void kernel.call('display', 'files', 'list', '/');
      // @ts-expect-error the embedder's
      void kernel.call('open', '/etc/passwd', A.O_RDONLY);
      // @ts-expect-error the embedder's
      void kernel.call('writeFile', '/tmp/x', new Uint8Array());
      // @ts-expect-error the embedder's
      void kernel.call('spawn', { path: '/bin/sh', argv: [], env: [] });
      // @ts-expect-error the embedder's display call
      void kernel.call('display', 'webAnswer', 1, null);
    }
    const link: FrameKernel = new LocalLink();
    assert.ok(link);
  });
});

describe('frame: same-site with the embedder (the portals get DIP, and a warning)', () => {
  it('tells by the names where they can: scheme, host, an address or a name of one label is a site of its own', () => {
    const cases: [string, string, boolean | null][] = [
      // The port does not count; the scheme does.
      ['http://localhost:8080', 'http://localhost:5173', true],
      ['https://box.example.com', 'https://box.example.com:8443', true],
      ['http://box.example.com', 'https://box.example.com', false],
      ['https://BOX.example.com.', 'https://box.example.com', true],
      // Addresses and single labels: the host itself.
      ['http://127.0.0.1:1', 'http://localhost:1', false],
      ['http://127.0.0.1:1', 'http://127.0.0.2:1', false],
      ['http://[::1]:1', 'http://localhost:1', false],
      ['http://a.localhost', 'http://localhost', false],
      // Differing in the last two labels: two registrable domains.
      ['https://box.example.net', 'https://app.example.com', false],
      ['https://h5box-frame.dev', 'https://example.com', false],
      // Alike at the end: only the Public Suffix List can tell (box.example.com and app.example.com are one site,
      // alice.github.io and bob.github.io two).
      ['https://box.example.com', 'https://app.example.com', null],
      ['https://alice.github.io', 'https://bob.github.io', null],
      ['https://box.example.com', 'https://example.com', null],
      ['not a url', 'https://example.com', false],
    ];
    for (const [a, b, want] of cases) {
      assert.equal(sameSiteByName(a, b), want, `${a} ${b}`);
      assert.equal(sameSiteByName(b, a), want, `${b} ${a}`);
    }
  });

  it('asks the browser (a SameSite=Strict cookie) only where the names cannot tell, and leaves no cookie behind', () => {
    let asked = 0;
    const cookie = (answer: boolean) => () => (asked++, answer);
    assert.equal(frameSameSite('http://localhost:1', 'http://localhost:2', cookie(false)), true);
    assert.equal(frameSameSite('http://localhost:1', 'http://127.0.0.1:2', cookie(true)), false);
    assert.equal(asked, 0);
    assert.equal(frameSameSite('https://box.example.com', 'https://app.example.com', cookie(true)), true);
    assert.equal(frameSameSite('https://alice.github.io', 'https://bob.github.io', cookie(false)), false);
    assert.equal(asked, 2);
    // A document whose cookies keep what is set (same-site), drop it (another site), or throw (an opaque origin).
    const jar = (keeps: boolean | 'throws') => {
      const set: string[] = [];
      const kept = new Map<string, string>();
      const doc = {
        location: { protocol: 'https:' },
        get cookie() {
          if (keeps === 'throws') throw new DOMException('no cookies', 'SecurityError');
          return [...kept].map(([k, v]) => `${k}=${v}`).join('; ');
        },
        set cookie(line: string) {
          if (keeps === 'throws') throw new DOMException('no cookies', 'SecurityError');
          set.push(line);
          const [pair] = line.split(';');
          const [k, v] = pair.split('=');
          if (/Max-Age=0/.test(line)) kept.delete(k);
          else if (keeps) kept.set(k, v);
        },
      };
      return { doc: doc as unknown as Document, set, left: () => kept.size };
    };
    const same = jar(true);
    assert.equal(sameSiteByCookie(same.doc), true);
    assert.equal(same.left(), 0);
    assert.ok(same.set.every((line) => /; SameSite=Strict; Secure$/.test(line)), same.set.join('\n'));
    assert.equal(sameSiteByCookie(jar(false).doc), false);
    assert.equal(sameSiteByCookie(jar('throws').doc), false);
  });
});
