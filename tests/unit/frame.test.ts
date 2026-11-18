// A box on an origin of its own (src/frame, src/api/frame.ts): the frame's
// Content-Security-Policy, the kernel link over a port that a frame hands
// over, the error of a frame or page without shared memory, and portals
// served where the frame says. The browser side is
// tests/e2e/steps/55-frame.mjs and 56-frame-isolation.mjs.

import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { MISSES, WATCH_MS, openFrame, watchFrame } from '../../src/api/frame.ts';
import { H5Box, type PortalInfo, type PortalOptions } from '../../src/api/h5box.ts';
import { FRAME_HELLO, type FrameBoot, type FrameReply, type FrameRequest } from '../../src/frame/protocol.ts';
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
    // A link that cannot stop on its own (no onFailure): the box's onFailure never calls back.
    assert.equal(typeof box.onFailure(() => assert.fail('called')), 'function');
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

  /** Lets messages between real MessagePorts go back and forth (setImmediate is not mocked). */
  const flush = async () => {
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  };
  /**
   * A frame that has started, under a fake clock: the frame's page answers pings while `frame.answering`, and its
   * kernel answers no call (`frame.calls` are those it got). `look()` is one look of the watch, messages flushed.
   */
  async function started() {
    mock.timers.enable({ apis: ['setTimeout'] });
    const { iframes, message } = page();
    const parent = new FakeNode();
    const opening = openFrame({ url: `${BOX}/frame.html`, parent: parent as unknown as Element }, boot);
    const iframe = iframes.at(-1)!;
    message(iframe.contentWindow);
    const { link, portals } = await opening;
    const [kernel, control] = iframe.posted[0].ports;
    // `old`: a frame.js that does not know of the portals' csp (it serves without, and does not say with what).
    const frame = { answering: true, pings: 0, calls: [] as string[], portals: [] as FrameRequest[], old: false };
    control.onmessage = (ev: MessageEvent) => {
      const req = ev.data as FrameRequest;
      if (req.type === 'portals') {
        frame.portals.push(req);
        control.postMessage({ type: 'done', id: req.id, ...(frame.old ? {} : { csp: req.csp }) } satisfies FrameReply);
      }
      if (req.type !== 'ping') return;
      frame.pings++;
      if (frame.answering) control.postMessage({ type: 'pong' });
    };
    kernel.onmessage = (ev: MessageEvent) => {
      const call = ev.data as CallMessage;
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
      mock.timers.tick(ms);
      await flush();
    };
    await flush();
    return { link, box, portals, iframe, frame, heard, look, message, ports: [kernel, control] };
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
    assert.ok(frame.pings > 3600, String(frame.pings));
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

  it("the frame's page stops answering (crashed, navigated away): gone after MISSES looks unanswered, not before", async () => {
    const { link, iframe, frame, heard, look, ports } = await started();
    for (let i = 0; i < 5; i++) await look();
    frame.answering = false;
    const inFlight = link.call('wait', 1);
    inFlight.catch(() => {}); // looked at below
    // The ping sent at the last look answered; the next one is not.
    for (let i = 0; i < MISSES; i++) await look();
    assert.deepEqual([heard, await settled(inFlight), iframe.isConnected], [[], false, true]);
    await look();
    const why = gone(`its page has not answered for ${(MISSES * WATCH_MS) / 1000} s`);
    await assert.rejects(inFlight, (err: Error) => `EIO ${err.message}` === why);
    assert.deepEqual(heard, [why]);
    // The frame is ended: its iframe goes.
    assert.equal(iframe.isConnected, false);
    await link.close();
    for (const p of ports) p.close();
  });

  it("portals: the box's csp goes to the frame, which must say it serves with it; one older than h5box.js is not used", async () => {
    const { link, portals, frame, ports } = await started();
    const csp = "img-src 'self'; worker-src 'none'";
    const asking = portals('b1', { csp });
    await flush();
    assert.equal(await asking, `${BOX}/__portal__/b1/`);
    frame.old = true;
    const old = portals('b2', { csp });
    old.catch(() => {});
    await flush();
    await assert.rejects(old, { code: 'EOPNOTSUPP', message: `EOPNOTSUPP: the frame ${BOX}/frame.html does not add the portals' csp: it is older than h5box.js` });
    // Without a policy, an older frame serves as it did.
    const plain = portals('b3', {});
    await flush();
    assert.equal(await plain, `${BOX}/__portal__/b3/`);
    assert.deepEqual(frame.portals.map((r) => r.type === 'portals' && [r.box, r.csp]), [['b1', csp], ['b2', csp], ['b3', undefined]]);
    const closed = link.close();
    mock.timers.tick(300);
    await closed;
    for (const p of ports) p.close();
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
});

describe('watching a frame (watchFrame)', () => {
  afterEach(() => mock.timers.reset());
  /** A watch whose pings the test answers (answer()); `lost` notes why it ended. */
  function watched() {
    mock.timers.enable({ apis: ['setTimeout'] });
    const state = { connected: true, pings: 0, lost: [] as string[] };
    const watch = watchFrame(
      () => state.connected,
      () => void state.pings++,
      (why) => void state.lost.push(why),
    );
    return { state, watch };
  }

  it('pings at once and at each look the frame owes none; an answer at any time clears what it owes', () => {
    const { state, watch } = watched();
    assert.equal(state.pings, 1);
    // Owed: no new ping until answered, however many looks.
    for (let i = 0; i < MISSES - 1; i++) mock.timers.tick(WATCH_MS);
    assert.deepEqual([state.pings, state.lost], [1, []]);
    watch.answered();
    mock.timers.tick(WATCH_MS);
    assert.equal(state.pings, 2);
    // Answered at each look, it goes on for good.
    for (let i = 0; i < 10_000; i++) {
      watch.answered();
      mock.timers.tick(WATCH_MS);
    }
    assert.deepEqual([state.pings, state.lost], [10_002, []]);
    watch.stop();
  });

  it('counts looks, not time: one after a long sleep, or looks a minute apart, are no more than looks', () => {
    const { state, watch } = watched();
    // After a sleep of a day: one look, though the ping has been owed all that time.
    mock.timers.tick(86_400_000);
    assert.deepEqual(state.lost, []);
    // A background tab: looks a minute apart, the frame answering in between.
    for (let i = 0; i < 60; i++) {
      watch.answered();
      mock.timers.tick(60_000);
    }
    assert.deepEqual([state.lost, state.pings], [[], 61]);
    // Not answered, the ping is owed for MISSES - 1 of those looks (9 minutes), and is not gone yet.
    for (let i = 0; i < MISSES - 1; i++) mock.timers.tick(60_000);
    assert.deepEqual(state.lost, []);
    watch.stop();
    mock.timers.tick(MISSES * 60_000);
    assert.deepEqual(state.lost, []);
  });

  it('gone after MISSES looks without an answer, once; the iframe out of the document at the next look', () => {
    const { state } = watched();
    for (let i = 0; i < MISSES - 1; i++) mock.timers.tick(WATCH_MS);
    assert.deepEqual(state.lost, []);
    mock.timers.tick(WATCH_MS);
    assert.deepEqual(state.lost, [`its page has not answered for ${(MISSES * WATCH_MS) / 1000} s`]);
    mock.timers.tick(100 * WATCH_MS);
    assert.equal(state.lost.length, 1);

    mock.timers.reset();
    const other = watched();
    mock.timers.tick(WATCH_MS - 1);
    other.state.connected = false;
    assert.deepEqual(other.state.lost, []);
    mock.timers.tick(1);
    assert.deepEqual(other.state.lost, ['its iframe was taken out of the document']);
  });
});
