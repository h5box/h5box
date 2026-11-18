import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { H5Box } from '../../src/api/h5box.ts';
import type { KernelLink } from '../../src/api/link.ts';
import { servePortals } from '../../src/portal/client.ts';
import { OWNER_QUERY, PORTAL_CSP_MAX, portalPolicyError, type FetchOp, type FetchReply } from '../../src/portal/protocol.ts';
import { portalLocation, relay, shimPosition } from '../../src/portal/sw.ts';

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
  const SAYDO = "default-src 'self'; connect-src 'self' https://api.saydo.example wss://api.saydo.example; img-src 'self' data:; worker-src 'none'";

  it('takes one policy of printable ASCII, not too long; anything that could reach past its header is refused', () => {
    assert.equal(portalPolicyError(SAYDO), null);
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

  it('enablePortals() refuses a bad one with EINVAL before anything is served, and hands a good one on', async () => {
    const link: KernelLink = { call: async <T>() => [] as T, onEvent() {}, close: async () => {} };
    const asked: unknown[] = [];
    const box = new H5Box(link, async (id, options) => (asked.push(options), `http://box.example/__portal__/${id}/`));
    await assert.rejects(box.enablePortals({ csp: "img-src 'none'\r\nX-Evil: 1" }), {
      code: 'EINVAL',
      message: 'EINVAL: enablePortals: csp has "\\r" at 14: one policy, of printable ASCII without commas or double quotes',
    });
    await assert.rejects(box.enablePortals({ csp: 7 as unknown as string }), { code: 'EINVAL' });
    assert.deepEqual([asked, box.portalUrl], [[], null]);
    await box.enablePortals({ csp: SAYDO });
    assert.deepEqual(asked, [{ csp: SAYDO }]);
  });

  /** The service worker's side of this page, faked: the registration, and the messages it sends to this window. */
  let restore = () => {};
  afterEach(() => restore());
  function serviceWorker() {
    const listeners: ((ev: MessageEvent) => void)[] = [];
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const serviceWorker = { register: async () => ({}), ready: Promise.resolve(), addEventListener: (_: string, l: (ev: MessageEvent) => void) => listeners.push(l) };
    Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker }, configurable: true });
    restore = () => {
      if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    };
    /** As the worker does for a request to box `box`: asks every window who owns it, then has the owner fetch `path`. */
    const fetch = async (box: string, path: string): Promise<FetchReply | 'no owner'> => {
      const { port1, port2 } = new MessageChannel();
      const owner = new Promise<boolean>((resolve) => {
        port1.onmessage = (ev) => resolve(ev.data?.type === 'owner');
        setTimeout(() => resolve(false), 200);
      });
      for (const l of listeners) l({ data: { type: OWNER_QUERY, box }, ports: [port2] } as unknown as MessageEvent);
      if (!(await owner)) {
        port1.close();
        return 'no owner';
      }
      const reply = new Promise<FetchReply>((resolve) => (port1.onmessage = (ev) => resolve(ev.data)));
      port1.postMessage({ type: 'fetch', port: 8080, request: { method: 'GET', path, headers: [], body: null } } satisfies FetchOp);
      const r = await reply;
      port1.close();
      return r;
    };
    return { fetch, listeners };
  }
  /** A box whose server answers every request with `headers`, and a body of a few bytes. */
  const server = (headers: [string, string][]): KernelLink => ({
    call: async <T>(method: string) => {
      if (method === 'httpOpen') return 1 as T;
      if (method === 'httpHead') return { status: 200, statusText: 'OK', headers } as T;
      if (method === 'streamRead') return new Uint8Array(0) as T;
      return undefined as T;
    },
    onEvent() {},
    close: async () => {},
  });
  const headersOf = (r: FetchReply | 'no owner') => (r === 'no owner' || r.type !== 'response' ? r : r.headers);

  it("goes first in every response the owner hands over, the server's headers after it as they are; boxes apart; nothing kept elsewhere", async () => {
    const sw = serviceWorker();
    const own: [string, string][] = [['Content-Type', 'text/html'], ['Content-Security-Policy', "img-src 'self'; report-uri /r"], ['X-Other', 'y']];
    await servePortals(server(own), 'with', '/portal.sw.js', SAYDO);
    await servePortals(server(own), 'without', '/portal.sw.js');
    for (let i = 0; i < 2; i++) {
      // Each request finds the owner afresh, as a worker that was stopped and started again does: the policy comes with the response.
      assert.deepEqual(headersOf(await sw.fetch('with', '/')), [['Content-Security-Policy', SAYDO], ...own]);
      assert.deepEqual(headersOf(await sw.fetch('without', '/')), own);
    }
    assert.equal(await sw.fetch('elsewhere', '/'), 'no owner');
    // Served again: one answer per box, with what the latest call says.
    await servePortals(server(own), 'with', '/portal.sw.js', "default-src 'none'");
    await servePortals(server(own), 'without', '/portal.sw.js', "img-src 'none'");
    assert.equal(sw.listeners.length, 2);
    assert.deepEqual(headersOf(await sw.fetch('with', '/x')), [['Content-Security-Policy', "default-src 'none'"], ...own]);
    assert.deepEqual(headersOf(await sw.fetch('without', '/x')), [['Content-Security-Policy', "img-src 'none'"], ...own]);
  });
});
