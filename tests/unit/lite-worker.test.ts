// A lite box's worker started by the page (src/api/lite-worker.ts), with a
// fake page: from its own origin by URL; from another origin downloaded and
// started from a blob: URL that is let go once the worker answered; and each
// way of failing with its own code. The browser side is the cross-origin steps
// of tests/e2e/steps/56-lite.mjs.

import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { afterEach, describe, it, mock } from 'node:test';
import { liteWorker } from '../../src/api/lite-worker.ts';
import type { LiteBootMessage } from '../../src/lite/protocol.ts';

const PAGE = 'http://site.example/page';
const message: LiteBootMessage = { type: 'lite-boot', reason: 'test' };

/** A worker that answers its boot message as a lite box's does, or fails as `how` says. */
class FakeWorker {
  static made: FakeWorker[] = [];
  static how: 'ready' | 'silent error' | 'script error' | 'throw' = 'ready';
  readonly url: string;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(url: string | URL) {
    if (FakeWorker.how === 'throw') throw new DOMException('refused', 'SecurityError');
    this.url = String(url);
    FakeWorker.made.push(this);
  }
  postMessage(): void {
    setTimeout(() => {
      if (FakeWorker.how === 'ready') this.onmessage?.({ data: { type: 'ready', lite: { reason: 'test', commands: [] } } });
      else this.onerror?.(FakeWorker.how === 'script error' ? { message: 'Uncaught Error: broken' } : {});
    });
  }
  terminate(): void {}
}

describe('lite box: its worker, started by the page', () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: new URL(PAGE), configurable: true });
  (globalThis as { Worker?: unknown }).Worker = FakeWorker;
  const revoked = mock.method(URL, 'revokeObjectURL');
  const fetched: string[] = [];
  let answer: () => Promise<Response> = async () => new Response('/* lite.worker.js */\n//# sourceMappingURL=lite.worker.js.map\n');
  mock.method(globalThis, 'fetch', (url: URL) => (fetched.push(String(url)), answer()));
  afterEach(() => {
    FakeWorker.made = [];
    FakeWorker.how = 'ready';
    fetched.length = 0;
    revoked.mock.resetCalls();
  });
  process.on('exit', () => saved && Object.defineProperty(globalThis, 'location', saved));

  it("starts it by URL from this page's origin, else from a blob: URL of the downloaded script, let go once it answered", async () => {
    await (await liteWorker(new URL('http://site.example/h5box/'), message)).ready;
    assert.deepEqual([FakeWorker.made[0].url, fetched], ['http://site.example/h5box/lite.worker.js', []]);
    const link = await liteWorker(new URL('https://saydo.example/box/'), message);
    const blob = FakeWorker.made[1].url;
    assert.deepEqual(fetched, ['https://saydo.example/box/lite.worker.js']);
    assert.match(blob, /^blob:/);
    // The copy keeps the script's name and an absolute source map.
    assert.match(await resolveObjectURL(blob)!.text(), /sourceMappingURL=https:\/\/saydo\.example\/box\/lite\.worker\.js\.map\n+\/\/# sourceURL=https:\/\/saydo\.example\/box\/lite\.worker\.js/);
    assert.equal(revoked.mock.callCount(), 0);
    await link.ready;
    assert.deepEqual(revoked.mock.calls.map((c) => c.arguments[0]), [blob]);
  });

  it('fails each way with a code of its own, and lets the blob: URL go', async () => {
    const across = new URL('https://saydo.example/box/');
    const code = (p: Promise<unknown>) => p.then(() => 'started', (err) => `${err.code}: ${err.message}`);
    const started = async () => (await liteWorker(across, message)).ready;
    answer = () => Promise.reject(new TypeError('Failed to fetch'));
    assert.match(await code(started()), /^ECONNREFUSED: ECONNREFUSED: cannot download https:\/\/saydo\.example\/box\/lite\.worker\.js \(Failed to fetch\)/);
    answer = async () => new Response('gone', { status: 404 });
    assert.equal(await code(started()), 'ENOENT: ENOENT: cannot download https://saydo.example/box/lite.worker.js: HTTP 404');
    answer = async () => new Response('', { status: 503 });
    assert.match(await code(started()), /^EIO: EIO: .*HTTP 503/);
    answer = async () => new Response('/* lite.worker.js */');
    // The page's policy refuses blob: workers: constructing one throws (as some browsers do), or it fails without a word (Chromium).
    for (const how of ['throw', 'silent error'] as const) {
      FakeWorker.how = how;
      assert.match(await code(started()), /^EACCES: EACCES: this page may not start a worker from a blob: URL/, how);
    }
    FakeWorker.how = 'script error';
    assert.equal(await code(started()), "EIO: the lite box's worker failed: Uncaught Error: broken");
    // Every blob: URL made was let go.
    assert.equal(revoked.mock.callCount(), 3);
    // On this page's origin a worker that does not start says so too.
    FakeWorker.how = 'silent error';
    assert.match(await code((await liteWorker(new URL('http://site.example/h5box/'), message)).ready), /^EIO: the lite box's worker did not start from http:\/\/site\.example\/h5box\/lite\.worker\.js/);
  });
});
