import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, it, mock } from 'node:test';
import { H5Box } from '../../src/api/h5box.ts';
import type { KernelLink } from '../../src/api/link.ts';
import { registerBrowserTab, servePortals } from '../../src/portal/client.ts';
import {
  AGENT_ATTRIBUTE,
  AGENT_SCRIPT,
  OWNER_QUERY,
  PORTAL_CSP_MAX,
  PORTAL_ISOLATION,
  ROUTE_ATTRIBUTE,
  portalPolicyError,
  portalPolicyLeak,
  portalWorkerPolicy,
  portalWorkerUrl,
  type FetchOp,
  type FetchReply,
  type PortalNetEvent,
} from '../../src/portal/protocol.ts';
import { portalLocation, relay, shimPosition, startServiceWorker } from '../../src/portal/sw.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function streamOf(parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(encoder.encode(p));
      c.close();
    },
  });
}

async function text(stream: ReadableStream<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += decoder.decode(chunk, { stream: true });
  return out;
}

describe('portal service worker: the shim in HTML documents', () => {
  it('goes after white space, comments and the doctype', () => {
    const at = (html: string, final = false): number => shimPosition(encoder.encode(html), final);
    assert.equal(at('<!DOCTYPE html>\n<html><head>'), '<!DOCTYPE html>'.length);
    assert.equal(at('﻿  <!-- licence -->\n<!doctype html><p>'), '﻿  <!-- licence -->\n<!doctype html>'.length + 2);
    assert.equal(at('<html><body>hi</body></html>'), 0);
    assert.equal(at('<p>no doctype, short', true), 0);
    // Not decided until the start of the document is known.
    assert.equal(at('<!-- an unfinished comm'), -1);
    assert.equal(at('<!DOC'), -1);
    assert.equal(at('  '), -1);
    assert.equal(at('  ', true), 2);
  });

  it('is inserted into a streamed document, however it is split', async () => {
    const shim = encoder.encode('<script src="/sw.js"></script>');
    const parts = ['<!-- a -->', '<!DOCT', 'YPE html>', '<title>x</title>', 'rest'];
    const { body, done } = relay(streamOf(parts), shim);
    assert.equal(await text(body), '<!-- a --><!DOCTYPE html><script src="/sw.js"></script><title>x</title>rest');
    await done;
    const plain = relay(streamOf(['a', 'b']), null);
    assert.equal(await text(plain.body), 'ab');
    const short = relay(streamOf(['<!doctype html>']), shim);
    assert.equal(await text(short.body), '<!doctype html><script src="/sw.js"></script>');
  });

  it('settles when the body is cancelled, and cancels the source', async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(encoder.encode('data'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { body, done } = relay(source, null);
    const reader = body.getReader();
    await reader.read();
    await reader.cancel();
    await done;
    assert.equal(cancelled, true);
  });
});

describe('portal service worker: redirects of the server in the box', () => {
  const target = { box: 'b1', port: 8000, path: '/dir?x=1' };
  const at = (location: string): string => portalLocation(location, target, 'https://site.test');

  it('keeps a redirect to the server itself in the portal', () => {
    assert.equal(at('/dir/'), 'https://site.test/__portal__/b1/8000/dir/');
    assert.equal(at('login?next=%2F#top'), 'https://site.test/__portal__/b1/8000/login?next=%2F#top');
    assert.equal(at('http://localhost:8000/a'), 'https://site.test/__portal__/b1/8000/a');
  });

  it('leaves a redirect elsewhere alone', () => {
    assert.equal(at('https://example.com/a'), 'https://example.com/a');
    assert.equal(at('http://localhost:9000/a'), 'http://localhost:9000/a');
    assert.equal(at('http://[::1'), 'http://[::1');
  });
});

describe("portals: the embedder's Content-Security-Policy (PortalOptions.csp)", () => {
  const POLICY = "default-src 'self'; connect-src 'self' https://api.example wss://api.example; img-src 'self' data:; worker-src 'none'";

  it('takes one policy of printable ASCII, not too long; anything that could reach past its header is refused', () => {
    assert.equal(portalPolicyError(POLICY), null);
    assert.equal(portalPolicyError("script-src 'nonce-abc' 'strict-dynamic'; report-uri /csp"), null);
    assert.equal(portalPolicyError('x'.repeat(PORTAL_CSP_MAX)), null);
    const cases: [unknown, string][] = [
      // A header (or a response) of its own after it.
      ["default-src 'self'\r\nSet-Cookie: a=b", 'has "\\r" at 18: one policy, of printable ASCII without commas or double quotes'],
      ["default-src 'self'\nX: y", 'has "\\n" at 18: one policy, of printable ASCII without commas or double quotes'],
      ["img-src 'self'\u0000", 'has "\\u0000" at 14: one policy, of printable ASCII without commas or double quotes'],
      ["img-src\t'self'", 'has "\\t" at 7: one policy, of printable ASCII without commas or double quotes'],
      ["img-src 'self' https://bücher.example", 'has "ü" at 24: one policy, of printable ASCII without commas or double quotes'],
      // Two policies; a quote that would take in what follows it in the header list.
      ["img-src 'none', script-src *", 'has "," at 14: one policy, of printable ASCII without commas or double quotes'],
      ['img-src "x', 'has "\\"" at 8: one policy, of printable ASCII without commas or double quotes'],
      ['x'.repeat(PORTAL_CSP_MAX + 1), `is longer than ${PORTAL_CSP_MAX} characters`],
      ['', 'is empty'],
      ['   ', 'is empty'],
      [42, 'must be a string, not number'],
      [null, 'must be a string, not null'],
      [{ toString: () => 'img-src *' }, 'must be a string, not object'],
    ];
    for (const [csp, why] of cases) assert.equal(portalPolicyError(csp), why, JSON.stringify(csp));
  });

  it('goes into the URL of the portal service worker and comes out of it as it was; without one, none', () => {
    const script = new URL('https://box.test/dist/portal.sw.js?v=2');
    const longest = `img-src ${"'self' ".repeat(580)}`.slice(0, PORTAL_CSP_MAX);
    for (const csp of [POLICY, "script-src 'nonce-a+b/c=' 'strict-dynamic'; report-uri /r?x=1&y=%20#z", longest]) {
      const url = portalWorkerUrl(script, csp);
      assert.equal(new URL(url).pathname, '/dist/portal.sw.js');
      const back = portalWorkerPolicy(url);
      assert.equal(back.csp, csp);
      assert.equal(back.script.href, script.href);
      // Again, from a URL that has one already: replaced, not added.
      assert.equal(portalWorkerPolicy(portalWorkerUrl(new URL(url), "img-src 'none'")).csp, "img-src 'none'");
    }
    assert.equal(portalWorkerUrl(new URL(portalWorkerUrl(script, POLICY)), undefined), script.href);
    const none = portalWorkerPolicy('https://box.test/portal.sw.js');
    assert.deepEqual([none.csp, none.script.href], [null, 'https://box.test/portal.sw.js']);
  });

  it('says what lets the pages under it register a service worker of their origin (worker-src, child-src, script-src, default-src)', () => {
    const cases: [string, string | null][] = [
      [POLICY, null],
      ["worker-src blob:; default-src *", null],
      ["worker-src 'none'; worker-src 'self'", null],
      ["default-src 'none'", null],
      ["script-src 'nonce-abc' 'unsafe-eval' 'wasm-unsafe-eval' 'sha256-x='", null],
      ["child-src blob: data:; script-src 'self'", null],
      ["worker-src;", null],
      ["default-src 'self'", "default-src allows 'self'"],
      ["default-src 'self'; script-src 'self'; connect-src 'self'", "script-src allows 'self'"],
      ["child-src 'none'; default-src *", null],
      ["worker-src 'self' blob:", "worker-src allows 'self'"],
      ["WORKER-SRC https://box.test/dist/", 'worker-src allows https://box.test/dist/'],
      ["worker-src 'none' https:", 'worker-src allows https:'],
      ["script-src 'nonce-abc' 'strict-dynamic'", "script-src allows 'strict-dynamic'"],
      ["img-src 'self'; connect-src 'self'", 'it has none of worker-src, child-src, script-src, default-src'],
    ];
    for (const [csp, why] of cases) assert.equal(portalPolicyLeak(csp), why, csp);
  });

  it('enablePortals() refuses a bad one with EINVAL before anything is served, hands a good one on, and warns of one that lets the pages register a service worker', async () => {
    const link: KernelLink = { call: async <T>() => [] as T, onEvent() {}, close: async () => {} };
    const asked: unknown[] = [];
    let replaced = (_: string | null): void => {};
    const box = new H5Box(link, async (id, options, onReplaced) => {
      asked.push(options);
      replaced = onReplaced;
      return `http://box.example/__portal__/${id}/`;
    });
    const logs: string[] = [];
    box.onLog((level, message) => logs.push(`${level} ${message}`));
    await assert.rejects(box.enablePortals({ csp: "img-src 'none'\r\nX-Evil: 1" }), {
      code: 'EINVAL',
      message: 'EINVAL: enablePortals: csp has "\\r" at 14: one policy, of printable ASCII without commas or double quotes',
    });
    await assert.rejects(box.enablePortals({ csp: 7 as unknown as string }), { code: 'EINVAL' });
    assert.deepEqual([asked, box.portalUrl, logs], [[], null, []]);
    await box.enablePortals({ csp: POLICY });
    assert.deepEqual([asked, logs], [[{ csp: POLICY }], []]);
    await box.enablePortals({ csp: "default-src 'self'; script-src 'self'" });
    assert.deepEqual(logs, [
      "warn enablePortals: the csp lets the box's pages register a service worker of their origin (script-src allows 'self'): " +
        "one can register the portal service worker again with another policy, or none; add worker-src 'none' (or blob:)",
    ]);
    await box.enablePortals();
    assert.equal(logs.length, 1);
    // The host says the portals of the origin now carry another policy: the box's log has it.
    replaced("img-src 'none'");
    replaced(null);
    assert.deepEqual(logs.slice(1), [
      `warn enablePortals: the portals of this box now carry the policy "img-src 'none'", not the one it was given: a later enablePortals() on their origin gave it (one policy per origin)`,
      'warn enablePortals: the portals of this box now carry no policy, not the one it was given: a later enablePortals() on their origin gave it (one policy per origin)',
    ]);
  });

  /**
   * An origin with the portal service worker as browsers run it, faked: the one registration of scope "/", the
   * worker (sw.ts, started in a scope of its own for each worker, and again by restart(): what a browser does to a
   * stopped worker), the Cache API that outlives it, and windows, each with its navigator.serviceWorker. A script
   * at .../old.sw.js is a worker that answers nothing; at .../stuck.sw.js one that never gets past installing.
   * hold(): a worker installed from now on waits to take over until release(), as browsers let it while the
   * worker there has requests in flight.
   */
  function origin(at = 'https://box.test') {
    type Listener = (event: unknown) => void;
    const store = new Map<string, Map<string, Response>>();
    const caches = {
      open: async (name: string) => {
        const cache = store.get(name) ?? new Map<string, Response>();
        store.set(name, cache);
        const keyOf = (key: string | { url: string }) => (typeof key === 'string' ? key : key.url);
        return {
          keys: async () => [...cache.keys()].map((url) => ({ url })),
          match: async (key: string | { url: string }) => cache.get(keyOf(key))?.clone(),
          put: async (key: string, res: Response) => void cache.set(keyOf(key), res),
          delete: async (key: string | { url: string }) => cache.delete(keyOf(key)),
        };
      },
    };
    const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
    const windows: { id: string; postMessage: (data: unknown, ports?: MessagePort[]) => void }[] = [];
    interface Worker {
      scriptURL: string;
      state: string;
      listeners: Listener[];
      scope: Record<string, Listener[]>;
      addEventListener(type: string, l: Listener): void;
      removeEventListener(type: string, l: Listener): void;
      postMessage(data: unknown, ports?: MessagePort[]): void;
    }
    const registration = { installing: null as Worker | null, waiting: null as Worker | null, active: null as Worker | null };
    /** Every worker started, by its script's URL (restart() starts one again). */
    const started: string[] = [];
    const run = (url: string): Record<string, Listener[]> => {
      const scope: Record<string, Listener[]> = { install: [], activate: [], message: [], fetch: [] };
      started.push(url);
      if (/\/old\.sw\.js/.test(url)) return scope;
      startServiceWorker({
        location: new URL(url),
        registration,
        caches,
        clients: { matchAll: async () => [...windows], get: async () => undefined, claim: async () => {} },
        skipWaiting: async () => {},
        addEventListener: (type: string, l: Listener) => scope[type].push(l),
      } as unknown as ServiceWorkerGlobalScope);
      return scope;
    };
    const setState = (w: Worker, state: string) => {
      w.state = state;
      for (const l of [...w.listeners]) l({});
    };
    let holding = false;
    const held: (() => void)[] = [];
    async function lifecycle(worker: Worker): Promise<void> {
      await tick();
      const installs: Promise<unknown>[] = [];
      for (const l of worker.scope.install) l({ waitUntil: (p: Promise<unknown>) => installs.push(p) });
      await Promise.all(installs);
      if (/\/stuck\.sw\.js/.test(worker.scriptURL)) return;
      registration.installing = null;
      registration.waiting = worker;
      setState(worker, 'installed');
      if (holding) await new Promise<void>((resolve) => held.push(resolve));
      // skipWaiting(): the worker there before goes.
      const before = registration.active;
      registration.waiting = null;
      registration.active = worker;
      if (before) setState(before, 'redundant');
      setState(worker, 'activating');
      const waits: Promise<unknown>[] = [];
      for (const l of worker.scope.activate) l({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
      await Promise.all(waits);
      setState(worker, 'activated');
    }
    async function register(url: string): Promise<typeof registration> {
      await tick();
      const newest = registration.installing ?? registration.waiting ?? registration.active;
      if (newest?.scriptURL === url) return registration;
      const worker: Worker = {
        scriptURL: url,
        state: 'installing',
        listeners: [],
        scope: run(url),
        addEventListener: (_, l) => worker.listeners.push(l),
        removeEventListener: (_, l) => worker.listeners.splice(worker.listeners.indexOf(l), 1),
        postMessage: (data, ports = []) => void tick().then(() => worker.scope.message.forEach((l) => l({ data, ports, waitUntil() {} }))),
      };
      registration.installing = worker;
      void lifecycle(worker);
      return registration;
    }
    /** A window of this origin: its navigator.serviceWorker, as servePortals sees it. */
    function window() {
      const listeners: Listener[] = [];
      const id = `window-${windows.length}`;
      windows.push({ id, postMessage: (data, ports = []) => void tick().then(() => listeners.forEach((l) => l({ data, ports }))) });
      return { addEventListener: (type: string, l: Listener) => type === 'message' && listeners.push(l), register };
    }
    /** The window whose navigator.serviceWorker servePortals uses from now on. */
    function use(container: ReturnType<typeof window>): void {
      Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: container }, configurable: true });
      Object.defineProperty(globalThis, 'location', { value: new URL(`${at}/`), configurable: true });
    }
    const waits: Promise<unknown>[] = [];
    /**
     * A request as the browser hands it to the active worker: what it answers (its headers and body read), or
     * 'not handled' (the site's own, to the network). Waits for what the worker does for the request besides.
     */
    async function request(
      path: string,
      { mode = 'cors', method = 'GET', clientId = '', resultingClientId = '', referrer = '', destination = '' }: Partial<Record<'mode' | 'method' | 'clientId' | 'resultingClientId' | 'referrer' | 'destination', string>> = {},
    ): Promise<{ status: number; headers: Headers; text: string } | 'not handled'> {
      const worker = registration.active;
      assert.ok(worker, 'no active worker');
      let answer: Promise<Response> | null = null;
      const event = {
        request: { url: new URL(path, at).href, method, mode, destination, headers: new Headers(), referrer: referrer && new URL(referrer, at).href, signal: new AbortController().signal, arrayBuffer: async () => new ArrayBuffer(0) },
        clientId,
        resultingClientId,
        respondWith: (p: Promise<Response>) => void (answer = Promise.resolve(p)),
        waitUntil: (p: Promise<unknown>) => void waits.push(p),
      };
      for (const l of worker.scope.fetch) l(event);
      if (!answer) return 'not handled';
      const res: Response = await answer;
      const text = await res.text();
      await Promise.all(waits.splice(0));
      return { status: res.status, headers: res.headers, text };
    }
    /** As browsers stop an idle worker and start it again: the active one runs anew, with nothing in memory. */
    function restart(): void {
      const worker = registration.active;
      assert.ok(worker);
      worker.scope = run(worker.scriptURL);
    }
    const hold = () => void (holding = true);
    const release = async () => {
      holding = false;
      for (const go of held.splice(0)) go();
      for (let i = 0; i < 10; i++) await tick();
    };
    return { registration, started, window, use, request, restart, windows, tick, hold, release, caches };
  }

  /** A box whose server answers `headers` (a page, where the path says so), with a status; /refused fails to connect. */
  const server = (headers: [string, string][]): KernelLink => {
    const paths = new Map<number, string>();
    return {
      call: async <T>(method: string, ...args: unknown[]) => {
        if (method === 'httpOpen') {
          const path = (args[1] as { path: string }).path;
          if (path.startsWith('/refused')) throw new Error('ECONNREFUSED: nothing listens');
          paths.set(paths.size + 1, path);
          return paths.size as T;
        }
        if (method === 'httpHead') {
          const path = paths.get(args[0] as number) ?? '/';
          const status = path.startsWith('/odd') ? 999 : path.startsWith('/empty') ? 204 : 200;
          return { status, statusText: 'OK', headers } as T;
        }
        if (method === 'streamRead') return new Uint8Array(0) as T;
        return undefined as T;
      },
      onEvent() {},
      close: async () => {},
    };
  };

  let restore = () => {};
  afterEach(() => restore());
  /** The origin, with the window that owns the boxes in use. */
  function world() {
    const saved = ['navigator', 'location'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    restore = () => {
      for (const [name, d] of saved) {
        if (d) Object.defineProperty(globalThis, name, d);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    };
    const o = origin();
    const owner = o.window();
    o.use(owner);
    return { ...o, owner };
  }
  const own: [string, string][] = [['Content-Type', 'text/html'], ['Content-Security-Policy', "img-src 'self'; report-uri /r"], ['X-Other', 'y']];
  type Answer = Awaited<ReturnType<ReturnType<typeof origin>['request']>>;
  /** What the worker answered, which it must have. */
  const handled = (r: Answer): Exclude<Answer, 'not handled'> => {
    assert.notEqual(r, 'not handled');
    return r as Exclude<Answer, 'not handled'>;
  };
  const SW = 'https://box.test/dist/portal.sw.js';

  it("the worker adds it to every response it gives for a box, first, the server's headers after it as they are: by every way a request reaches a box", async () => {
    const o = world();
    assert.equal(await servePortals(server(own), 'b1', SW, POLICY), POLICY);
    const sealed = (r: Awaited<ReturnType<typeof o.request>>, what: string, server = "img-src 'self'; report-uri /r") => {
      assert.notEqual(r, 'not handled', what);
      if (r === 'not handled') return;
      assert.equal(r.headers.get('content-security-policy'), server ? `${POLICY}, ${server}` : POLICY, what);
      assert.equal(r.headers.get('cross-origin-embedder-policy'), 'require-corp', what);
    };
    const doc = handled(await o.request('/__portal__/b1/8080/app?x=1', { mode: 'navigate', resultingClientId: 'doc' }));
    sealed(doc, 'a document at the portal URL');
    // The shim goes in without the policy in its URL; the server's other headers as they were.
    assert.ok(doc.text.startsWith('<script src="/dist/portal.sw.js" data-h5box-portal="b1/8080"></script>'), JSON.stringify(doc));
    assert.deepEqual([doc.headers.get('x-other'), doc.headers.get('cache-control')], ['y', null]);
    const sub = handled(await o.request('/__portal__/b1/8080/style.css'));
    sealed(sub, 'a subresource at the portal URL');
    assert.equal(sub.headers.get('cache-control'), 'no-store');
    sealed(await o.request('/style.css', { clientId: 'doc' }), 'a request of a portal document without the prefix (by its client)');
    sealed(await o.request('/next', { mode: 'navigate', referrer: '/__portal__/b1/8080/app', resultingClientId: 'next' }), 'a navigation without the prefix (by its referrer)');
    sealed(await o.request('/__portal__/b1/8080/head', { method: 'HEAD' }), 'a HEAD request (no body)');
    sealed(await o.request('/__portal__/b1/8080/empty'), 'a 204 (no body)');
    // The worker's own errors for a box: no page of the box's origin goes out without the policy.
    sealed(await o.request('/__portal__/b1/8080/odd'), 'a status that fetch does not take (502)', '');
    sealed(await o.request('/__portal__/b1/8080/refused'), 'an error of the owner (502)', '');
    // Stopped and started again: the policy is in the worker's URL; a client known before comes back from the cache.
    o.restart();
    sealed(await o.request('/again.css', { clientId: 'doc' }), 'a request of a client known before the worker was stopped');
    sealed(await o.request('/__portal__/b1/8080/', { mode: 'navigate' }), 'a document once the worker was started again');
    // The site's own requests are not the box's: not touched.
    assert.equal(await o.request('/index.html', { mode: 'navigate' }), 'not handled');
    assert.equal(await o.request('/dist/portal.sw.js?x', { clientId: 'doc' }), 'not handled');
    // Nobody answers for the box: the worker's 502, with the policy.
    o.windows.length = 0;
    const gone = handled(await o.request('/__portal__/b1/8080/'));
    sealed(gone, 'no window owns the box (502)', '');
    assert.equal(gone.status, 502);
    assert.match(gone.text, /not running/);
  });

  it("a window that answers for a box it does not own gets the policy all the same (a window gone meanwhile in the way); the owner adds nothing to what it hands over", async () => {
    const o = world();
    await servePortals(server(own), 'b2', SW, POLICY);
    // As a page of the box can: it answers the worker for a box id of its own, with a page without any policy.
    const page = o.window();
    page.addEventListener('message', (ev: unknown) => {
      const { data, ports } = ev as MessageEvent;
      if (data?.type !== OWNER_QUERY || data.box !== 'mine') return;
      ports[0].onmessage = () =>
        ports[0].postMessage({ type: 'response', status: 200, statusText: 'OK', headers: [['Content-Type', 'text/html']], body: encoder.encode('<p>mine') } satisfies FetchReply);
      ports[0].postMessage({ type: 'owner' });
    });
    // A window that went away since the worker listed them (WebKit throws on posting to it): the others are asked.
    o.windows.unshift({ id: 'gone', postMessage: () => { throw new DOMException('The object can not be found here.', 'NotFoundError'); } });
    const r = handled(await o.request('/__portal__/mine/1/', { mode: 'navigate' }));
    assert.equal(r.headers.get('content-security-policy'), POLICY);
    assert.ok(r.text.endsWith('<p>mine'), r.text);
    // What the owner hands over for its box: the server's headers, as they are, and nothing else.
    const { port1, port2 } = new MessageChannel();
    const reply = new Promise<FetchReply>((resolve) => {
      port1.onmessage = (ev) => {
        if (ev.data?.type === 'owner') return port1.postMessage({ type: 'fetch', port: 8080, request: { method: 'GET', path: '/', headers: [], body: null } } satisfies FetchOp);
        resolve(ev.data);
      };
    });
    o.windows[1].postMessage({ type: OWNER_QUERY, box: 'b2' }, [port2]);
    const answered = await reply;
    port1.close();
    assert.deepEqual(answered.type === 'response' && answered.headers, own);
  });

  it('is one per origin, the latest call\'s; the same one again keeps the worker; boxes that asked for another hear of it', async () => {
    const o = world();
    const heard: [string, string | null][] = [];
    const hear = (box: string) => (csp: string | null) => heard.push([box, csp]);
    const csp = (r: Awaited<ReturnType<typeof o.request>>) => (r === 'not handled' ? r : r.headers.get('content-security-policy'));
    const A = "default-src 'self'; worker-src 'none'";
    const B = "default-src 'none'";
    await servePortals(server([]), 'a', SW, A, hear('a'));
    // Another box of this window (one of another window: the browser steps).
    const switching = servePortals(server([]), 'b', SW, B, hear('b'));
    // While it switches, the worker there serves with what it has.
    assert.equal(csp(await o.request('/__portal__/a/1/')), A);
    assert.equal(await switching, B);
    assert.equal(o.registration.active?.scriptURL, portalWorkerUrl(new URL(SW), B));
    assert.deepEqual([csp(await o.request('/__portal__/a/1/')), csp(await o.request('/__portal__/b/1/'))], [B, B]);
    await o.tick();
    assert.deepEqual(heard, [['a', B]]);
    // The same policy again (this box, or another): the worker stays, nobody hears anything.
    const workers = o.started.length;
    assert.equal(await servePortals(server([]), 'b', SW, B, hear('b')), B);
    assert.equal(await servePortals(server([]), 'c', SW, B, hear('c')), B);
    await o.tick();
    assert.deepEqual([o.started.length, heard.length], [workers, 1]);
    // None: the worker adds nothing from now on.
    assert.equal(await servePortals(server([['X-Y', 'z']]), 'd', SW, undefined, hear('d')), null);
    const plain = handled(await o.request('/__portal__/b/1/'));
    assert.deepEqual([plain.status, plain.headers.get('content-security-policy')], [200, null]);
    await o.tick();
    assert.deepEqual(heard.slice(1), [['a', null], ['b', null], ['c', null]]);
    assert.equal(o.registration.active?.scriptURL, SW);
  });

  it('takes effect when the worker of the new policy is installed, while the browser lets it wait: the worker there adds it, also once started again', async () => {
    const o = world();
    const csp = (r: Answer) => handled(r).headers.get('content-security-policy');
    const A = "default-src 'self'; worker-src 'none'";
    const B = "default-src 'none'";
    await servePortals(server([]), 'h', SW, A);
    o.hold();
    // Given a while to take over first (3 s), then the worker there is asked.
    mock.timers.enable({ apis: ['setTimeout'] });
    const serving = servePortals(server([]), 'h', SW, B);
    for (let i = 0; i < 20; i++) await o.tick();
    mock.timers.tick(3000);
    mock.timers.reset();
    assert.equal(await serving, B);
    assert.deepEqual([o.registration.active?.scriptURL, o.registration.waiting?.scriptURL], [portalWorkerUrl(new URL(SW), A), portalWorkerUrl(new URL(SW), B)]);
    assert.equal(csp(await o.request('/__portal__/h/1/')), B);
    o.restart();
    assert.equal(csp(await o.request('/__portal__/h/1/', { mode: 'navigate' })), B);
    // To none, the same way (what the embedder asked for).
    await o.release();
    o.hold();
    mock.timers.enable({ apis: ['setTimeout'] });
    const none = servePortals(server([]), 'h', SW, undefined);
    for (let i = 0; i < 20; i++) await o.tick();
    mock.timers.tick(3000);
    mock.timers.reset();
    assert.equal(await none, null);
    assert.equal(csp(await o.request('/__portal__/h/1/')), null);
    await o.release();
    assert.deepEqual([o.registration.active?.scriptURL, o.registration.waiting], [SW, null]);
    assert.equal(csp(await o.request('/__portal__/h/1/')), null);
  });

  it('fails when the worker does not say it adds the policy (a portal.sw.js older than this script) or does not start', async () => {
    const o = world();
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const old = servePortals(server([]), 'e', 'https://box.test/old.sw.js', POLICY);
      old.catch(() => {});
      for (let i = 0; i < 20; i++) await o.tick();
      mock.timers.tick(10_000);
      await assert.rejects(old, {
        code: 'EOPNOTSUPP',
        message: `EOPNOTSUPP: the portal service worker ${portalWorkerUrl(new URL('https://box.test/old.sw.js'), POLICY)} does not say which policy it adds: it is older than h5box.js`,
      });
      // Another origin, where no worker serves yet.
      const fresh = origin();
      fresh.use(fresh.window());
      const stuck = servePortals(server([]), 'f', 'https://box.test/stuck.sw.js', POLICY);
      stuck.catch(() => {});
      for (let i = 0; i < 20; i++) await o.tick();
      mock.timers.tick(10_000);
      await assert.rejects(stuck, { code: 'ETIMEDOUT', message: `ETIMEDOUT: the portal service worker ${portalWorkerUrl(new URL('https://box.test/stuck.sw.js'), POLICY)} did not start within 10 s` });
    } finally {
      mock.timers.reset();
    }
  });

  it("an application package's address is no box's any more, nor is a client remembered under one before", async () => {
    const o = world();
    await servePortals(server(own), 'b1', SW, POLICY);
    assert.equal(await o.request('/__portal__/b1/app/org.x/index.html', { mode: 'navigate', resultingClientId: 'pkg' }), 'not handled');
    const clients = await o.caches.open('h5box-portal-clients');
    for (const [id, portal] of [['pkg', 'b1/app/org.x'], ['doc', 'b1/8080']]) await clients.put(`https://box.test/__portal__/.clients/${id}`, Response.json({ portal, at: Date.now() })); // wall clock: as sw.ts writes it
    o.restart();
    for (let i = 0; i < 10; i++) await o.tick();
    assert.equal(await o.request('/a.js', { clientId: 'pkg' }), 'not handled');
    handled(await o.request('/a.js', { clientId: 'doc' }));
  });

  it('isolates the documents where the caller says (Document-Isolation-Policy, the worker\'s alone), in its URL with the policy; one per origin too', async () => {
    const script = new URL('https://box.test/dist/portal.sw.js?v=2');
    const both = portalWorkerPolicy(portalWorkerUrl(script, POLICY, true));
    assert.deepEqual([both.csp, both.isolate, both.script.href], [POLICY, true, script.href]);
    assert.deepEqual([portalWorkerPolicy(portalWorkerUrl(script, undefined, true)).csp, portalWorkerPolicy(portalWorkerUrl(script, undefined)).isolate], [null, false]);
    assert.equal(portalWorkerUrl(new URL(portalWorkerUrl(script, POLICY, true)), undefined), script.href);
    const o = world();
    // The server says it wants none, or another: the worker's own goes out, the server's not at all.
    const box = server([...own, ['Document-Isolation-Policy', 'none']]);
    assert.equal(await servePortals(box, 'i', SW, POLICY, undefined, true), POLICY);
    assert.equal(o.registration.active?.scriptURL, portalWorkerUrl(new URL(SW), POLICY, true));
    const isolated = (r: Answer, what: string) => {
      const { headers } = handled(r);
      assert.equal(headers.get('document-isolation-policy'), PORTAL_ISOLATION, what);
      assert.equal(headers.get('content-security-policy'), r !== 'not handled' && r.status === 502 ? POLICY : `${POLICY}, img-src 'self'; report-uri /r`, what);
    };
    isolated(await o.request('/__portal__/i/8080/', { mode: 'navigate', resultingClientId: 'idoc' }), 'a document');
    isolated(await o.request('/__portal__/i/8080/app.js'), 'a subresource');
    isolated(await o.request('/next', { mode: 'navigate', referrer: '/__portal__/i/8080/', resultingClientId: 'inext' }), 'a navigation without the prefix');
    isolated(await o.request('/__portal__/i/8080/refused'), "the worker's own error (502)");
    o.restart();
    isolated(await o.request('/__portal__/i/8080/', { mode: 'navigate' }), 'once the worker was started again');
    // The same policy without isolation (a frame of another site): another worker, which adds none.
    assert.equal(await servePortals(box, 'i', SW, POLICY), POLICY);
    assert.equal(o.registration.active?.scriptURL, portalWorkerUrl(new URL(SW), POLICY));
    const plain = handled(await o.request('/__portal__/i/8080/', { mode: 'navigate' }));
    assert.deepEqual([plain.headers.get('document-isolation-policy'), plain.headers.get('content-security-policy')], [null, `${POLICY}, img-src 'self'; report-uri /r`]);
  });

  it('the worker makes every response in one place (boxResponse), where the policy goes in: a new kind of response cannot leave it out', async () => {
    const source = await readFile(new URL('../../src/portal/sw.ts', import.meta.url), 'utf8');
    const made = source.match(/new Response\(|Response\.(json|error|redirect)\(/g);
    // The one in boxResponse, and the cache entry of a remembered client (no response to a request).
    assert.deepEqual(made, ['new Response(', 'Response.json(']);
    assert.match(source, /function boxResponse\([^]*?if \(policy\) headers\.append\('Content-Security-Policy', policy\);[^]*?return new Response\(/);
    assert.match(source, /cache\.put\(keyOf\(id\), Response\.json\(/);
  });

  it('injects portal.agent.js only for registered browser/automation tabs, relaxes CSP only for automation tabs, inherits child iframes, and streams network events', async () => {
    const o = world();
    const HASH = 'sha256-testAgentHashValue1234567890=';
    const STRICT_SERVER: [string, string][] = [
      ['Content-Type', 'text/html; charset=utf-8'],
      ['Content-Security-Policy', "default-src 'self'; script-src 'self'; worker-src 'none'"],
    ];
    const STRICT_EMBEDDER = "default-src 'self'; script-src 'self'; img-src 'self' data:; worker-src 'none'";
    assert.equal(await servePortals(server(STRICT_SERVER), 'b1', SW, STRICT_EMBEDDER, undefined, true), STRICT_EMBEDDER);

    // Unregistered .auto and .tab paths are refused (prevents a page from forging an automation tab).
    const forged = handled(await o.request('/__portal__/.auto/fake/b1/8080/', { mode: 'navigate' }));
    assert.equal(forged.status, 404);
    assert.ok(!forged.text.includes(AGENT_SCRIPT));

    // Normal portal (web window): gets neither portal.agent.js nor relaxed CSP.
    const webwin = handled(await o.request('/__portal__/b1/8080/', { mode: 'navigate', resultingClientId: 'ww1' }));
    assert.equal(webwin.status, 200);
    assert.ok(!webwin.text.includes(AGENT_SCRIPT));
    assert.equal(webwin.headers.get('content-security-policy'), `${STRICT_EMBEDDER}, default-src 'self'; script-src 'self'; worker-src 'none'`);

    // Registered user tab (.tab): gets portal.agent.js, but CSP is NOT relaxed.
    const userTab = registerBrowserTab('u1', 'b1', false, undefined, HASH);
    await userTab.ready;
    const userRes = handled(await o.request('/__portal__/.tab/u1/b1/8080/', { mode: 'navigate', resultingClientId: 'udoc' }));
    assert.equal(userRes.status, 200);
    assert.ok(userRes.text.includes(AGENT_SCRIPT));
    assert.ok(userRes.text.includes(`${ROUTE_ATTRIBUTE}=".tab/u1/b1/8080"`));
    assert.ok(userRes.text.includes(AGENT_ATTRIBUTE));
    assert.equal(userRes.headers.get('content-security-policy'), `${STRICT_EMBEDDER}, default-src 'self'; script-src 'self'; worker-src 'none'`);
    // A user tab cannot escalate itself to .auto.
    assert.equal(handled(await o.request('/__portal__/.auto/u1/b1/8080/', { mode: 'navigate' })).status, 404);
    userTab.unregister();
    await o.tick();

    // Registered automation tab (.auto): gets portal.agent.js + integrity + relaxed script-src only (other directives intact) + Network events.
    const netEvents: PortalNetEvent[] = [];
    const autoTab = registerBrowserTab('a1', 'b1', true, (ev) => netEvents.push(ev), HASH);
    await autoTab.ready;
    const autoRes = handled(await o.request('/__portal__/.auto/a1/b1/8080/', { mode: 'navigate', resultingClientId: 'adoc', destination: 'document' }));
    assert.equal(autoRes.status, 200);
    assert.ok(autoRes.text.includes(AGENT_SCRIPT));
    assert.ok(autoRes.text.includes(`integrity="${HASH}"`));
    const autoCsp = autoRes.headers.get('content-security-policy') ?? '';
    assert.ok(autoCsp.includes(`script-src 'self' 'unsafe-eval' '${HASH}'`), `got: ${autoCsp}`);
    assert.ok(autoCsp.includes("worker-src 'none'"), `worker-src must stay intact: ${autoCsp}`);
    assert.ok(autoCsp.includes("img-src 'self' data:"), `img-src must stay intact: ${autoCsp}`);

    // Same-origin child iframe inherits the automation tab (agent + relaxed CSP).
    const childRes = handled(await o.request('/child.html', { mode: 'navigate', destination: 'iframe', clientId: 'adoc', resultingClientId: 'achild' }));
    assert.equal(childRes.status, 200);
    assert.ok(childRes.text.includes(AGENT_SCRIPT));
    assert.ok((childRes.headers.get('content-security-policy') ?? '').includes("'unsafe-eval'"));

    // Subresource from automation tab emits net-req / net-res / net-done (and does not relax CSP or inject agent).
    const subRes = handled(await o.request('/api.json', { mode: 'cors', clientId: 'adoc', destination: '' }));
    assert.equal(subRes.status, 200);
    await o.tick();
    assert.ok(netEvents.some((e) => e.type === 'net-req' && e.url === 'http://localhost:8080/' && e.isNav));
    assert.ok(netEvents.some((e) => e.type === 'net-req' && e.url === 'http://localhost:8080/api.json' && !e.isNav));
    assert.ok(netEvents.some((e) => e.type === 'net-res' && e.url === 'http://localhost:8080/api.json' && e.status === 200));
    assert.ok(netEvents.some((e) => e.type === 'net-done'));

    // Synthetic local pages (/.blank and /.blocked) go through boxResponse with DIP & CSP.
    const blankRes = handled(await o.request('/__portal__/.auto/a1/b1/.blank/', { mode: 'navigate', resultingClientId: 'ablank' }));
    assert.equal(blankRes.status, 200);
    assert.equal(blankRes.headers.get('document-isolation-policy'), PORTAL_ISOLATION);
    assert.ok(blankRes.text.includes(AGENT_SCRIPT));
    const blockedRes = handled(await o.request('/__portal__/.auto/a1/b1/.blocked/?u=https%3A%2F%2Fexample.com', { mode: 'navigate', resultingClientId: 'ablocked' }));
    assert.equal(blockedRes.status, 200);
    assert.ok(blockedRes.text.includes('https://example.com'));
    assert.ok(blockedRes.text.includes(AGENT_SCRIPT));

    // portal.agent.js itself is never routed to a box.
    assert.equal(await o.request('/dist/portal.agent.js'), 'not handled');

    // After unregistering, the tab path is rejected again.
    autoTab.unregister();
    await o.tick();
    assert.equal(handled(await o.request('/__portal__/.auto/a1/b1/8080/', { mode: 'navigate' })).status, 404);
  });
});
