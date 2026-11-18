// A box on an origin of its own (src/frame, src/api/frame.ts): the frame's
// Content-Security-Policy, the kernel link over a port that a frame hands
// over, the error of a frame or page without shared memory, and portals
// served where the frame says. The browser side is
// tests/e2e/steps/55-frame.mjs and 56-frame-isolation.mjs.

import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { openFrame } from '../../src/api/frame.ts';
import { H5Box, type PortalInfo, type PortalOptions } from '../../src/api/h5box.ts';
import { FRAME_HELLO, type FrameBoot } from '../../src/frame/protocol.ts';
import { NO_SHARED_MEMORY, noSharedMemory, sharedMemoryMissing } from '../../src/api/isolation.ts';
import { WorkerLink, isH5BoxError, serializeError, type CallMessage, type FromKernelWorker, type KernelLink } from '../../src/api/link.ts';
import { cspSource, framePolicy } from '../../src/frame/protocol.ts';
import type { ServiceEvent } from '../../src/kernel/service.ts';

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
    assert.deepEqual(directives.get('script-src'), ["'self'", 'blob:', "'unsafe-eval'", "'wasm-unsafe-eval'"]);
    for (const none of ['object-src', 'base-uri', 'form-action']) assert.deepEqual(directives.get(none), ["'none'"]);
    assert.equal(directives.size, 7);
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
    port2.postMessage({ type: 'event', event: { type: 'listen', port: 80, listening: true } } satisfies FromKernelWorker);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(events, [{ type: 'listen', port: 80, listening: true }]);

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
    await box.enablePortals();
    assert.deepEqual(asked, [[box.id, {}]]);
    assert.deepEqual(seen, [{ port: 8080, url: `http://box.example/__portal__/${box.id}/8080/` }]);
    for (const l of listeners) l({ type: 'listen', port: 3000, listening: true });
    assert.equal(seen[1].url, `http://box.example/__portal__/${box.id}/3000/`);
    // Without a host, portals are this page's: they need the service worker's URL.
    await assert.rejects(new H5Box(link).enablePortals(), { code: 'EINVAL' });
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
  }
  class FakeIframe {
    parentNode: FakeNode | null = null;
    onload: (() => void) | null = null;
    src = '';
    readonly posted: { message: unknown; origin: string; ports: MessagePort[] }[] = [];
    readonly contentWindow = { postMessage: (message: unknown, origin: string, ports: MessagePort[]) => void this.posted.push({ message, origin, ports }) };
    setAttribute(): void {}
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
    const message = (source: unknown, origin = BOX) => dispatch('message', { source, origin, data: { type: FRAME_HELLO } });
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
});
