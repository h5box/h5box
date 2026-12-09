// box.capturePortal() (docs/architecture.md, Portal: 截图): the options, the policy a capture needs, the marks, what
// a document's answer may be, the request through the portal service worker (to the document holding the mark, also
// once the worker was stopped), the versions that take part, and the embedder's side with a document faked.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { capturedFrom, capturePortal, captureSettings, type CaptureHost } from '../../src/api/capture.ts';
import { H5Box } from '../../src/api/h5box.ts';
import type { KernelLink } from '../../src/api/link.ts';
import { servePortals, workerCaptures } from '../../src/portal/client.ts';
import { Marks, captureError } from '../../src/portal/capture.ts';
import {
  CAPTURE_GLOBAL,
  CAPTURE_MARK,
  CAPTURE_MARKED,
  CAPTURE_MAX_BYTES,
  CAPTURE_QUERY,
  CAPTURE_REQUEST,
  POLICY,
  POLICY_QUERY,
  PORTAL_PREFIX,
  capturePolicyError,
  type CaptureReply,
  type CaptureRequest,
  type CaptureScript,
  type CaptureSettings,
} from '../../src/portal/protocol.ts';
import { startServiceWorker } from '../../src/portal/sw.ts';

/** A PNG of `w` x `h` (RGB, black). */
function png(w: number, h: number): Uint8Array<ArrayBuffer> {
  const crc = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (const b of buf) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, w);
  new DataView(ihdr.buffer).setUint32(4, h);
  ihdr.set([8, 2], 8);
  const raw = new Uint8Array(h * (1 + 3 * w));
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))];
  return Uint8Array.from(parts.flatMap((p) => [...p]));
}
const bytes = (...parts: (string | number[])[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)));
const le32 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24];

const DOWNSTREAM = "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; img-src 'self' data: blob:; worker-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'self'";
const SETTINGS: CaptureSettings = { fullPage: false, scale: 1, type: 'image/png', delayMs: null };
const MARK = 'a'.repeat(32);

describe('capturePortal(): options', () => {
  const iframe = { localName: 'iframe', contentWindow: {} };

  it('fills in the defaults: a port at 1280 x 800 from "/", PNG at scale 1, two frames, 15 s', () => {
    assert.deepEqual(captureSettings(8080, {}), { settings: SETTINGS, path: '/', width: 1280, height: 800, timeoutMs: 15_000 });
    const all = captureSettings(3000, { path: '/a?b=1', width: 300, height: 200, fullPage: true, scale: 2, type: 'image/webp', quality: 0.5, delayMs: 0, timeoutMs: 100 });
    assert.deepEqual(all, { settings: { fullPage: true, scale: 2, type: 'image/webp', quality: 0.5, delayMs: 0 }, path: '/a?b=1', width: 300, height: 200, timeoutMs: 100 });
    assert.deepEqual(captureSettings(iframe, { scale: 0.5 }).settings, { ...SETTINGS, scale: 0.5 });
  });

  it('refuses what does not fit with EINVAL, saying what', () => {
    const cases: [unknown, object, RegExp][] = [
      [0, {}, /0 is no TCP port/],
      [65536, {}, /no TCP port/],
      [80.5, {}, /no TCP port/],
      [{ localName: 'div' }, {}, /the target is an iframe or a port/],
      [null, {}, /the target is an iframe or a port/],
      [iframe, { path: '/' }, /path, width and height are for a port/],
      [iframe, { width: 10 }, /path, width and height are for a port/],
      [80, { path: 'x' }, /path "x" starts with "\/"/],
      [80, { path: '/a b' }, /without spaces or control characters/],
      [80, { path: '/a\nb' }, /without spaces or control characters/],
      [80, { width: 0 }, /width 0 is a whole number of pixels, 1 to 16384/],
      [80, { height: 16385 }, /height 16385/],
      [80, { width: 10.5 }, /width 10.5/],
      [80, { scale: 0 }, /scale 0 is above 0, at most 8/],
      [80, { scale: Number.NaN }, /scale NaN/],
      [80, { scale: 9 }, /scale 9/],
      [80, { width: 9000, scale: 2 }, /9000 x 800 at scale 2 is more than 16384 pixels a side/],
      [80, { type: 'image/svg+xml' }, /type "image\/svg\+xml" is one of image\/png, image\/jpeg, image\/webp/],
      [80, { quality: 2 }, /quality 2 is 0 to 1/],
      [80, { delayMs: -1 }, /delayMs -1/],
      [80, { delayMs: 60_001 }, /delayMs 60001/],
      [80, { timeoutMs: 0 }, /timeoutMs 0 is above 0/],
      [80, { timeoutMs: Number.POSITIVE_INFINITY }, /timeoutMs Infinity/],
      [80, { fullPage: 'yes' }, /fullPage is true or false/],
    ];
    for (const [target, options, why] of cases) {
      assert.throws(() => captureSettings(target, options), (err: Error & { code?: string }) => err.code === 'EINVAL' && why.test(err.message), `${JSON.stringify(target)} ${JSON.stringify(options)}`);
    }
  });
});

describe('capturePortal(): the policy of the portals', () => {
  it("lets a capture in when the documents may load the drawing script of their origin and data: images: the downstream policy does", () => {
    for (const csp of [DOWNSTREAM, "img-src 'self' data:", "default-src 'self' data:", "script-src 'nonce-abc'; img-src data:", "script-src 'strict-dynamic' 'nonce-x'; img-src data:", "script-src https://box.test; default-src data:", "script-src-elem 'self'; script-src 'none'; img-src data:"]) {
      assert.equal(capturePolicyError(csp), null, csp);
    }
  });

  it('says what keeps it out: the script first (script-src-elem, script-src, default-src), then the image (img-src, default-src)', () => {
    const cases: [string, string][] = [
      ["img-src 'self'", 'img-src must allow data:'],
      ["default-src 'self'", 'default-src must allow data:'],
      ["img-src 'self' blob: *", 'img-src must allow data:'],
      ["script-src 'none'; img-src data:", "script-src must allow 'self'"],
      ["script-src 'unsafe-inline' 'sha256-abc' data: blob:; img-src data:", "script-src must allow 'self'"],
      ["default-src 'none'", "default-src must allow 'self'"],
      ["script-src-elem 'none'; script-src 'self'", "script-src-elem must allow 'self'"],
    ];
    for (const [csp, why] of cases) assert.equal(capturePolicyError(csp), why, csp);
  });
});

describe('capturePortal(): a document keeps marks, each taken once', () => {
  it('takes a mark once, not after a minute, and keeps at most 16 (the oldest go)', () => {
    const clock = { now: 0 };
    const marks = new Marks(() => clock.now);
    assert.equal(marks.add(MARK), true);
    assert.equal(marks.take(MARK), true);
    assert.equal(marks.take(MARK), false);
    // Anything that is not a mark is not kept.
    for (const bad of ['A'.repeat(32), 'a'.repeat(31), 42, null, { toString: () => MARK }]) assert.equal(marks.add(bad), false, String(bad));
    marks.add(MARK);
    clock.now = 60_000;
    assert.equal(marks.take(MARK), false);
    const many = Array.from({ length: 17 }, (_, i) => i.toString(16).padStart(32, '0'));
    for (const m of many) marks.add(m);
    assert.deepEqual(many.map((m) => marks.take(m)), [false, ...Array(16).fill(true)]);
  });

  it("names a document's error by its message (EIO where it says none)", () => {
    assert.deepEqual(captureError(new Error('EACCES: no data: images')), { type: 'error', code: 'EACCES', message: 'EACCES: no data: images' });
    assert.deepEqual(captureError('boom'), { type: 'error', code: 'EIO', message: 'boom' });
  });
});

describe("capturePortal(): a document's answer is the box's word", () => {
  it("takes a picture's type and size from its own bytes, whole: another type, a forged header or a picture cut short is EIO", async () => {
    // Pictures real encoders wrote (tests/images/README.md).
    const read = (url: URL): Uint8Array<ArrayBuffer> => new Uint8Array(readFileSync(url));
    const jpeg = read(new URL('../images/jpeg-pillow-baseline.jpg', import.meta.url));
    const lossy = read(new URL('../images/webp-pillow-lossy.webp', import.meta.url));
    const lossless = read(new URL('../images/webp-pillow-lossless.webp', import.meta.url));
    const alpha = read(new URL('../images/webp-pillow-alpha.webp', import.meta.url));
    const animated = read(new URL('../images/webp-ffmpeg-anim.webp', import.meta.url));
    const oddJpeg = read(new URL('../images/jpeg-ffmpeg-lossless.jpg', import.meta.url));
    const gif = read(new URL('../images/gif-pillow-still.gif', import.meta.url));
    const size = async (b: Uint8Array<ArrayBuffer>, type: CaptureSettings['type']): Promise<[number, number]> => {
      const got = await capturedFrom({ type: 'captured', blob: new Blob([b]), missing: 0 }, type);
      return [got.width, got.height];
    };
    assert.deepEqual(await size(png(7, 3), 'image/png'), [7, 3]);
    assert.deepEqual(await size(jpeg, 'image/jpeg'), [45, 27]);
    assert.deepEqual(await size(lossy, 'image/webp'), [47, 29]);
    assert.deepEqual(await size(lossless, 'image/webp'), [47, 29]);
    assert.deepEqual(await size(alpha, 'image/webp'), [39, 25]);
    // Headers that say a size with no picture behind them (what a check of the header alone would take).
    const jpegHead = bytes([0xff, 0xd8, 0xff, 0xe0, 0, 16], 'JFIF\0', [1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, 0xc0, 0, 17, 8, 0x01, 0x2c, 0x02, 0x58, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]) as Uint8Array<ArrayBuffer>;
    const vp8xHead = bytes('RIFF', le32(30), 'WEBPVP8X', le32(10), [0x10, 0, 0, 0], [0x3f, 0x01, 0x00], [0xc7, 0x00, 0x00], [0, 0]) as Uint8Array<ArrayBuffer>;
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    const refused: [Uint8Array<ArrayBuffer>, CaptureSettings['type'], string][] = [
      [png(7, 3), 'image/jpeg', 'a PNG for a JPEG'],
      [jpeg, 'image/png', 'a JPEG for a PNG'],
      [svg, 'image/png', 'an SVG'],
      [svg, 'image/webp', 'an SVG'],
      [gif, 'image/png', 'a GIF'],
      [png(7, 3).slice(0, 20), 'image/png', 'a PNG cut in its header'],
      [png(7, 3).slice(0, png(7, 3).length - 5), 'image/png', 'a PNG cut before its end'],
      [jpeg.slice(0, jpeg.length - 2), 'image/jpeg', 'a JPEG without its end'],
      [jpegHead, 'image/jpeg', 'a JPEG header alone'],
      [vp8xHead, 'image/webp', 'a WebP header alone'],
      [lossy.slice(0, lossy.length - 7), 'image/webp', 'a WebP cut short'],
      [animated, 'image/webp', 'an animated WebP'],
      [oddJpeg, 'image/jpeg', 'a lossless JPEG'],
    ];
    for (const [b, type, what] of refused) {
      await assert.rejects(capturedFrom({ type: 'captured', blob: new Blob([b]), missing: 0 }, type), { code: 'EIO' }, what);
    }
    // A PNG whose data is not what its CRC says.
    const flipped = png(7, 3);
    flipped[flipped.length - 20] ^= 1;
    await assert.rejects(capturedFrom({ type: 'captured', blob: new Blob([flipped]), missing: 0 }, 'image/png'), { code: 'EIO' });
  });

  it('hands on an image of the type asked for only, with its size from its bytes; an error with its code; anything else is EIO', async () => {
    const got = await capturedFrom({ type: 'captured', blob: new Blob([png(4, 2)], { type: 'text/html' }), missing: 3 }, 'image/png');
    assert.deepEqual([got.blob.type, got.blob.size, got.width, got.height, got.missing], ['image/png', png(4, 2).length, 4, 2, 3]);
    await assert.rejects(capturedFrom({ type: 'error', code: 'EACCES', message: 'EACCES: its "img-src" must allow data:' }, 'image/png'), {
      code: 'EACCES',
      message: 'EACCES: capturePortal(): its "img-src" must allow data:',
    });
    await assert.rejects(capturedFrom({ type: 'error', code: 'EPERM', message: 'x'.repeat(5000) }, 'image/png'), (err: Error & { code: string }) => err.code === 'EIO' && err.message.length < 1100);
    const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/png' });
    for (const reply of [null, { type: 'captured', blob: svg, missing: 0 }, { type: 'captured', blob: 'x', missing: 0 }, { type: 'captured', blob: new Blob([png(1, 1)]), missing: -1 }, { type: 'captured', blob: new Blob([png(1, 1)]), missing: 1.5 }, { type: 'other' }]) {
      await assert.rejects(capturedFrom(reply as CaptureReply, 'image/png'), { code: 'EIO' }, JSON.stringify(reply));
    }
    const big = new Blob([new Uint8Array(CAPTURE_MAX_BYTES + 1)]);
    await assert.rejects(capturedFrom({ type: 'captured', blob: big, missing: 0 }, 'image/png'), { code: 'EFBIG' });
  });
});

describe('capturePortal(): through the portal service worker', () => {
  const ORIGIN = 'https://box.test';
  const SW = `${ORIGIN}/dist/portal.sw.js`;
  /**
   * The worker (sw.ts) with the clients it knew before it was stopped (in its cache, as it keeps them) and windows:
   * the portal documents of `docs` ({ id, portal: "<box>/<port>" }, each with its marks) and the owner's page. A
   * document answers a capture query by its marks, and draws a picture of its id.
   */
  async function worker(docs: { id: string; portal: string; marks?: string[] }[]) {
    const cache = new Map<string, Response>();
    for (const d of docs) cache.set(`${ORIGIN}${PORTAL_PREFIX}.clients/${d.id}`, Response.json({ portal: d.portal, at: Date.now() })); // wall clock: as the service worker stamps it
    const caches = {
      open: async () => ({
        keys: async () => [...cache.keys()].map((url) => ({ url })),
        match: async (key: { url: string } | string) => cache.get(typeof key === 'string' ? key : key.url)?.clone(),
        put: async (key: string, res: Response) => void cache.set(key, res),
        delete: async (key: { url: string }) => cache.delete(key.url),
      }),
    };
    const asked: string[] = [];
    const drew: { id: string; settings: CaptureSettings }[] = [];
    const windows = [
      { id: 'owner', postMessage: () => assert.fail('the owner is no document of a box') },
      ...docs.map((d) => {
        const marks = new Marks();
        for (const m of d.marks ?? []) marks.add(m);
        return {
          id: d.id,
          postMessage: (data: { type: string; mark: string }, [port]: MessagePort[]) => {
            assert.equal(data.type, CAPTURE_QUERY);
            asked.push(d.id);
            if (!marks.take(data.mark)) return port.postMessage({ type: 'not-mine' });
            port.onmessage = (ev) => {
              drew.push({ id: d.id, settings: ev.data.settings });
              ev.ports[0].postMessage({ type: 'captured', blob: new Blob([d.id]), missing: 0 } satisfies CaptureReply);
              port.close();
            };
            port.postMessage({ type: 'mine' });
          },
        };
      }),
    ];
    const listeners: ((event: unknown) => void)[] = [];
    startServiceWorker({
      location: new URL(SW),
      registration: {},
      caches,
      clients: { matchAll: async () => windows, get: async () => undefined, claim: async () => {} },
      skipWaiting: async () => {},
      addEventListener: (type: string, l: (event: unknown) => void) => type === 'message' && listeners.push(l),
    } as unknown as ServiceWorkerGlobalScope);
    /** Posts the worker `data` with a port; resolves with what comes back on it. */
    const post = (data: unknown): Promise<unknown> =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = (ev) => {
          port1.close();
          resolve(ev.data);
        };
        for (const l of listeners) l({ data, ports: [port2], waitUntil() {} });
      });
    const capture = async (box: string, port: number, mark: string) => {
      const reply = (await post({ type: CAPTURE_REQUEST, box, port, mark, settings: SETTINGS } satisfies CaptureRequest)) as CaptureReply;
      return reply.type === 'captured' ? `captured ${await reply.blob.text()}` : `${reply.code} ${reply.message}`;
    };
    return { post, capture, asked, drew };
  }

  it('says it takes capture requests, with the policy it adds', async () => {
    const w = await worker([]);
    assert.deepEqual(await w.post({ type: POLICY_QUERY }), { type: POLICY, csp: null, isolate: false, capture: true });
  });

  it("asks the documents of the box (of the port) it knew, also before it was stopped; the one holding the mark draws, once; another box's never", async () => {
    const w = await worker([
      { id: 'a', portal: 'b1/8080' },
      { id: 'b', portal: 'b1/8080', marks: [MARK] },
      { id: 'c', portal: 'b1/9090', marks: ['c'.repeat(32)] },
      { id: 'd', portal: 'b2/8080', marks: ['d'.repeat(32)] },
    ]);
    assert.equal(await w.capture('b1', 8080, MARK), 'captured b');
    assert.deepEqual([w.asked.sort(), w.drew], [['a', 'b'], [{ id: 'b', settings: SETTINGS }]]);
    // The mark is spent: nobody holds it now.
    w.asked.length = 0;
    assert.equal(await w.capture('b1', 8080, MARK), 'ENOENT no document of port 8080 of box b1 that this service worker served holds the mark (2 asked): it went away, or it is not a portal document');
    // Any port of the box (an iframe whose port the embedder does not know), never another box's document.
    assert.equal(await w.capture('b1', 0, 'c'.repeat(32)), 'captured c');
    assert.match(await w.capture('b1', 0, 'd'.repeat(32)), /^ENOENT no document of box b1 .*\(3 asked\)/);
    assert.ok(!w.asked.includes('d'), w.asked.join());
    assert.equal(await w.capture('b2', 8080, 'd'.repeat(32)), 'captured d');
  });

  it('answers a request without a box, a port or a mark with EINVAL, asking nobody', async () => {
    const w = await worker([{ id: 'a', portal: 'b1/8080', marks: [MARK] }]);
    for (const [box, port, mark] of [[7, 8080, MARK], ['b1', '8080', MARK], ['b1', 8080, 'x']] as const) {
      assert.equal(await w.capture(box as string, port as number, mark), 'EINVAL a capture request names a box, a port and a mark');
    }
    assert.deepEqual(w.asked, []);
  });
});

describe('capturePortal(): versions', () => {
  let restore = () => {};
  afterEach(() => restore());
  /** navigator.serviceWorker with a worker that answers the policy query with `said`. */
  function page(said: object) {
    const saved = ['navigator', 'location'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    restore = () => {
      for (const [name, d] of saved) {
        if (d) Object.defineProperty(globalThis, name, d);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    };
    const active = {
      state: 'activated',
      scriptURL: 'https://box.test/portal.sw.js',
      addEventListener() {},
      removeEventListener() {},
      postMessage: (data: { type: string }, [port]: MessagePort[]) => data.type === POLICY_QUERY && port.postMessage({ type: POLICY, csp: null, ...said }),
    };
    const container = { addEventListener() {}, register: async () => ({ installing: null, waiting: null, active }) };
    Object.defineProperty(globalThis, 'navigator', { value: { serviceWorker: container }, configurable: true });
    Object.defineProperty(globalThis, 'location', { value: new URL('https://box.test/'), configurable: true });
  }
  const link: KernelLink = { call: async <T>() => [8080] as T, onEvent() {}, close: async () => {} };

  it('a portal.sw.js that does not say it takes capture requests (older than h5box.js) is not asked: EOPNOTSUPP', async () => {
    page({});
    assert.equal(await servePortals(link, 'v1', 'https://box.test/portal.sw.js'), null);
    assert.equal(workerCaptures(), false);
    const box = new H5Box(link);
    await box.enablePortals({ serviceWorkerUrl: 'https://box.test/portal.sw.js' });
    await assert.rejects(box.capturePortal(8080), {
      code: 'EOPNOTSUPP',
      message: "EOPNOTSUPP: capturePortal(): the portals' service worker (or the box's frame) is older than h5box.js: it takes no capture requests",
    });
    page({ capture: true });
    await box.enablePortals({ serviceWorkerUrl: 'https://box.test/portal.sw.js' });
    assert.equal(workerCaptures(), true);
  });

  it('a box with its portals not enabled, or whose policy keeps the capture out, or a port that does not listen, is refused at once', async () => {
    const sent: unknown[] = [];
    const host: CaptureHost = { box: 'b', base: null, policy: null, supported: true, listening: async () => [8080], send: (r) => void sent.push(r) };
    await assert.rejects(capturePortal(host, 8080), { code: 'EINVAL', message: 'EINVAL: capturePortal(): portals are not enabled: call enablePortals() first' });
    const base = 'https://box.test/__portal__/b/';
    await assert.rejects(capturePortal({ ...host, base, policy: "img-src 'self'" }, 8080), {
      code: 'EACCES',
      message: "EACCES: capturePortal(): the portals' Content-Security-Policy (enablePortals({ csp })) keeps the capture out: its img-src must allow data:",
    });
    await assert.rejects(capturePortal({ ...host, base, policy: "script-src 'none'" }, 8080), { code: 'EACCES', message: /its script-src must allow 'self'/ });
    await assert.rejects(capturePortal({ ...host, base, policy: DOWNSTREAM }, 3000), { code: 'ECONNREFUSED', message: 'ECONNREFUSED: capturePortal(): nothing listens on port 3000 in the box' });
    const aborted = AbortSignal.abort(new Error('not wanted'));
    await assert.rejects(capturePortal({ ...host, base }, 8080, { signal: aborted }), { message: 'not wanted' });
    assert.deepEqual(sent, []);
    // A lite box has no portals.
    const { LiteBox } = await import('../../src/lite/box.ts');
    assert.ok(Object.getOwnPropertyNames(LiteBox.prototype).includes('capturePortal'));
  });
});

describe('capturePortal(): an iframe of this page, its document faked', () => {
  const ORIGIN = 'https://box.test';
  let restore = () => {};
  afterEach(() => restore());
  /**
   * This page's window (its message events) and an iframe's window, whose document confirms the marks posted to it
   * (unless `silent`) and answers a request (host.send) with `answer`, or never (null). `stray`: a window of another
   * origin, or another window, confirms the mark first.
   */
  function scene({ silent = false, answer = { type: 'captured', blob: new Blob([png(1280, 800)]), missing: 1 } as CaptureReply | null, stray = false } = {}) {
    const listeners = new Set<(ev: unknown) => void>();
    const saved = ['addEventListener', 'removeEventListener'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    Object.defineProperty(globalThis, 'addEventListener', { value: (type: string, l: (ev: unknown) => void) => type === 'message' && listeners.add(l), configurable: true });
    Object.defineProperty(globalThis, 'removeEventListener', { value: (_: string, l: (ev: unknown) => void) => listeners.delete(l), configurable: true });
    restore = () => {
      for (const [name, d] of saved) {
        if (d) Object.defineProperty(globalThis, name, d);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    };
    const dispatch = (ev: unknown) => setImmediate(() => [...listeners].forEach((l) => l(ev)));
    const marks: { mark: string; origin: string }[] = [];
    const win = {
      postMessage: (data: { type: string; mark: string }, origin: string) => {
        assert.equal(data.type, CAPTURE_MARK);
        marks.push({ mark: data.mark, origin });
        if (stray) {
          dispatch({ source: win, origin: 'https://elsewhere.test', data: { type: CAPTURE_MARKED, mark: data.mark } });
          dispatch({ source: {}, origin: ORIGIN, data: { type: CAPTURE_MARKED, mark: data.mark } });
        }
        if (!silent) dispatch({ source: win, origin: ORIGIN, data: { type: CAPTURE_MARKED, mark: data.mark } });
      },
    };
    const requests: CaptureRequest[] = [];
    const replies: MessagePort[] = [];
    const cancelled: unknown[] = [];
    const host: CaptureHost = {
      box: 'b1',
      base: `${ORIGIN}/__portal__/b1/`,
      policy: DOWNSTREAM,
      supported: true,
      listening: async () => [],
      send: (request, reply) => {
        requests.push(request);
        replies.push(reply);
        reply.onmessage = (ev) => cancelled.push(ev.data);
        if (answer) reply.postMessage(answer);
      },
    };
    const iframe = { localName: 'iframe', contentWindow: win, clientWidth: 600, clientHeight: 380 } as unknown as HTMLIFrameElement;
    const close = () => replies.forEach((p) => p.close());
    return { host, iframe, marks, requests, cancelled, listeners, close };
  }

  /**
   * This page's document, faked, for the iframes capturePortal() makes in it: each shows `win`, loads as soon as it
   * is in the document, and is laid out `laidOut(the width and height of its style)`.
   */
  function page(win: unknown, laidOut: { size: (asked: [number, number]) => [number, number] }) {
    const frames: { attributes: Record<string, string>; style: { cssText: string }; src: string; inPage: boolean; loaded: boolean; layoutBeforeLoad: boolean }[] = [];
    const sceneRestore = restore;
    restore = () => (sceneRestore(), delete (globalThis as { document?: unknown }).document);
    (globalThis as { document?: unknown }).document = {
      createElement: (name: string) => {
        assert.equal(name, 'iframe');
        const asked = (side: string, frame: { style: { cssText: string } }): number => Number(new RegExp(`(?:^|;)${side}:(\\d+)px`).exec(frame.style.cssText)?.[1]);
        const frame = {
          attributes: {} as Record<string, string>,
          style: { cssText: '' },
          src: '',
          inPage: false,
          loaded: false,
          layoutBeforeLoad: false,
          contentWindow: win,
          onload: null as (() => void) | null,
          setAttribute: (k: string, v: string) => void (frame.attributes[k] = v),
          remove: () => void (frame.inPage = false),
          get clientWidth() {
            if (frame.inPage && !frame.loaded) frame.layoutBeforeLoad = true;
            return laidOut.size([asked('width', frame), asked('height', frame)])[0];
          },
          get clientHeight() {
            return laidOut.size([asked('width', frame), asked('height', frame)])[1];
          },
        };
        frames.push(frame);
        return frame;
      },
      body: {
        append: (frame: { inPage: boolean; loaded: boolean; onload: (() => void) | null }) => {
          frame.inPage = true;
          setImmediate(() => {
            frame.loaded = true;
            frame.onload?.();
          });
        },
      },
    };
    return frames;
  }

  it('posts the window a mark of its own, asks through the worker once the document holds it, and hands on the picture', async () => {
    const s = scene({ stray: true });
    const got = await capturePortal(s.host, s.iframe, { scale: 1 });
    assert.deepEqual([got.blob.type, got.width, got.height, got.missing], ['image/png', 1280, 800, 1]);
    assert.equal(s.marks.length, 1);
    assert.equal(s.marks[0].origin, ORIGIN);
    assert.match(s.marks[0].mark, /^[0-9a-f]{32}$/);
    assert.deepEqual(s.requests, [{ type: CAPTURE_REQUEST, box: 'b1', port: 0, mark: s.marks[0].mark, settings: SETTINGS }]);
    // A new mark each time.
    await capturePortal(s.host, s.iframe);
    assert.notEqual(s.marks[1].mark, s.marks[0].mark);
    assert.equal(s.listeners.size, 0);
    s.close();
  });

  it('refuses an iframe that shows nothing (not displayed, or collapsed to no width or height) at once, with its size, and asks nothing', async () => {
    const s = scene();
    for (const [clientWidth, clientHeight] of [[0, 0], [0, 380], [600, 0]]) {
      await assert.rejects(capturePortal(s.host, { ...s.iframe, clientWidth, clientHeight }, { fullPage: clientWidth > 0 }), {
        code: 'EINVAL',
        message: `EINVAL: capturePortal(): the iframe shows nothing to capture: it is ${clientWidth} x ${clientHeight} CSS pixels (not displayed, or collapsed). Capture it while it is shown, or the port instead`,
      });
    }
    // One that is in no document is told so (its size is nothing as well).
    await assert.rejects(capturePortal(s.host, { ...s.iframe, contentWindow: null, clientWidth: 0, clientHeight: 0 }), { code: 'EINVAL', message: 'EINVAL: capturePortal(): the iframe is not in a document' });
    // As narrow as one pixel, it shows something: captured as it is.
    const narrow = await capturePortal(s.host, { ...s.iframe, clientWidth: 1 });
    assert.equal(narrow.missing, 1);
    assert.deepEqual([s.marks.length, s.requests.length, s.listeners.size], [1, 1, 0]);
    s.close();
  });

  it('loads a port in an invisible iframe of the size asked for, which no style of this page resizes or shows; EIO where this page does not display it; the iframe goes either way', async () => {
    const s = scene();
    const laidOut = { size: (asked: [number, number]): [number, number] => asked };
    const frames = page(s.iframe.contentWindow, laidOut);
    const host = { ...s.host, listening: async () => [8080] };
    await capturePortal(host, 8080, { path: '/a?b', width: 300, height: 200 });
    const [frame] = frames;
    assert.equal(frame.src, 'https://box.test/__portal__/b1/8080/a?b');
    assert.deepEqual(frame.attributes, { sandbox: 'allow-scripts allow-same-origin', 'aria-hidden': 'true', scrolling: 'no' });
    // Each of its styles is !important: a style sheet of this page for its iframes changes none of them.
    const styles = frame.style.cssText.split(';');
    assert.ok(styles.every((style) => style.endsWith(' !important')), frame.style.cssText);
    const want = ['position:fixed', 'left:0', 'top:0', 'width:300px', 'height:200px', 'min-width:0', 'min-height:0', 'max-width:none', 'max-height:none', 'border:0', 'margin:0', 'padding:0', 'display:block', 'visibility:visible', 'opacity:0', 'pointer-events:none'];
    assert.deepEqual(styles.map((style) => style.replace(' !important', '')).sort(), want.sort());
    assert.equal(frame.layoutBeforeLoad, true);
    assert.deepEqual([frame.inPage, s.requests.map((r) => r.port), s.listeners.size], [false, [8080], 0]);
    // A pixel apart (rounding, in a zoomed page) is the size asked for; a page that does not display the iframe is not.
    laidOut.size = ([w, h]) => [w - 1, h + 1];
    await capturePortal(host, 8080);
    laidOut.size = () => [0, 0];
    await assert.rejects(capturePortal(host, 8080), {
      code: 'EIO',
      message: 'EIO: capturePortal(): the invisible iframe the page is loaded in is 0 x 0 CSS pixels, not 1280 x 800: this page does not display it (is its <body> displayed?)',
    });
    assert.deepEqual([frames.length, frames.map((f) => f.inPage), s.requests.length, s.listeners.size], [3, [false, false, false], 2, 0]);
    s.close();
  });

  it('times out with ETIMEDOUT where the document does not confirm its mark, and asks nothing', async () => {
    const s = scene({ silent: true });
    await assert.rejects(capturePortal(s.host, s.iframe, { timeoutMs: 50 }), {
      code: 'ETIMEDOUT',
      message: /^ETIMEDOUT: capturePortal\(\): nothing within 50 ms: the document in the iframe did not answer/,
    });
    assert.deepEqual([s.requests, s.listeners.size], [[], 0]);
  });

  it('ends with the signal, telling the document, or with ETIMEDOUT while it draws', async () => {
    const s = scene({ answer: null });
    const abort = new AbortController();
    const capturing = capturePortal(s.host, s.iframe, { signal: abort.signal });
    while (!s.requests.length) await new Promise((resolve) => setImmediate(resolve));
    abort.abort(new Error('enough'));
    await assert.rejects(capturing, { message: 'enough' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(s.cancelled, [{ type: 'cancel' }]);
    await assert.rejects(capturePortal(s.host, s.iframe, { timeoutMs: 50 }), { code: 'ETIMEDOUT', message: /nothing within 50 ms: the page did not draw itself in time/ });
    s.close();
  });

  it("hands on the document's error with its code", async () => {
    const s = scene({ answer: { type: 'error', code: 'EOPNOTSUPP', message: 'EOPNOTSUPP: this browser does not encode image/webp (it gave image/png)' } });
    await assert.rejects(capturePortal(s.host, s.iframe, { type: 'image/webp' }), {
      code: 'EOPNOTSUPP',
      message: 'EOPNOTSUPP: capturePortal(): this browser does not encode image/webp (it gave image/png)',
    });
    s.close();
  });
});

describe('capture-draw: captureRgba cancellation', () => {
  it('aborts promptly while waiting for document load or fonts.ready and removes the load listener', async () => {
    const saved = ['document', 'addEventListener', 'removeEventListener'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    const loadListeners = new Set<unknown>();
    Object.defineProperty(globalThis, 'addEventListener', {
      value: (type: string, fn: unknown) => {
        if (type === 'load') loadListeners.add(fn);
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'removeEventListener', {
      value: (type: string, fn: unknown) => {
        if (type === 'load') loadListeners.delete(fn);
      },
      configurable: true,
    });
    const doc = { readyState: 'loading', fonts: { ready: new Promise<void>(() => {}) } };
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
    try {
      await import('../../src/portal/capture-draw.ts');
      const script = (globalThis as Record<symbol, CaptureScript | undefined>)[Symbol.for(CAPTURE_GLOBAL)];
      assert.ok(script?.captureRgba, 'captureRgba registered');

      // 1. Aborting while document.readyState !== 'complete' removes the load listener and rejects promptly.
      const ac1 = new AbortController();
      let settled1 = false;
      const p1 = script.captureRgba(4, 4, ac1.signal).then(
        () => ((settled1 = true), 'ok'),
        (e) => ((settled1 = true), e),
      );
      await new Promise((r) => setImmediate(r));
      assert.equal(loadListeners.size, 1, 'waiting on load listener');
      assert.equal(settled1, false);
      ac1.abort(new Error('cancelled-load'));
      await new Promise((r) => setImmediate(r));
      assert.equal(settled1, true, 'settled promptly on abort');
      assert.equal(loadListeners.size, 0, 'load listener removed on abort');
      assert.equal(((await p1) as Error).message, 'cancelled-load');

      // 2. Aborting while document.fonts.ready is pending rejects promptly.
      doc.readyState = 'complete';
      const ac2 = new AbortController();
      let settled2 = false;
      const p2 = script.captureRgba(4, 4, ac2.signal).then(
        () => ((settled2 = true), 'ok'),
        (e) => ((settled2 = true), e),
      );
      await new Promise((r) => setImmediate(r));
      assert.equal(settled2, false);
      ac2.abort(new Error('cancelled-fonts'));
      await new Promise((r) => setImmediate(r));
      assert.equal(settled2, true, 'settled promptly while waiting on fonts.ready');
      assert.equal(((await p2) as Error).message, 'cancelled-fonts');
    } finally {
      for (const [name, d] of saved) {
        if (d) Object.defineProperty(globalThis, name, d);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    }
  });

  it('aborts promptly without leaking an abort listener when cancelled after load resolves and before fonts.ready', async () => {
    const saved = ['document', 'addEventListener', 'removeEventListener'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    const loadListeners = new Set<() => void>();
    Object.defineProperty(globalThis, 'addEventListener', {
      value: (type: string, fn: () => void) => {
        if (type === 'load') loadListeners.add(fn);
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'removeEventListener', {
      value: (type: string, fn: () => void) => {
        if (type === 'load') loadListeners.delete(fn);
      },
      configurable: true,
    });
    const doc = { readyState: 'loading', fonts: { ready: new Promise<void>(() => {}) } };
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
    try {
      await import('../../src/portal/capture-draw.ts');
      const script = (globalThis as Record<symbol, CaptureScript | undefined>)[Symbol.for(CAPTURE_GLOBAL)];
      assert.ok(script?.captureRgba, 'captureRgba registered');

      const ac = new AbortController();
      let activeAbortListeners = 0;
      const origAdd = ac.signal.addEventListener.bind(ac.signal);
      const origRemove = ac.signal.removeEventListener.bind(ac.signal);
      ac.signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'abort') activeAbortListeners++;
        origAdd(type, listener, opts);
      }) as typeof ac.signal.addEventListener;
      ac.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
        if (type === 'abort') activeAbortListeners--;
        origRemove(type, listener, opts);
      }) as typeof ac.signal.removeEventListener;

      let settled = false;
      const p = script.captureRgba(4, 4, ac.signal).then(
        () => ((settled = true), 'ok'),
        (e) => ((settled = true), e),
      );
      await new Promise((r) => setImmediate(r));
      assert.equal(loadListeners.size, 1, 'waiting on load listener');
      assert.equal(activeAbortListeners, 1, 'abort listener attached for load');
      assert.equal(settled, false);

      // Resolve load and immediately abort in the same turn, before waitReady resumes into document.fonts.ready.
      const [onLoad] = loadListeners;
      onLoad();
      ac.abort(new Error('cancelled-after-load'));
      await new Promise((r) => setImmediate(r));

      assert.equal(settled, true, 'must settle promptly when aborted between load and fonts.ready');
      assert.equal(loadListeners.size, 0, 'load listener removed');
      assert.equal(activeAbortListeners, 0, 'no abort listener leaked onto fonts.ready');
      assert.equal(((await p) as Error).message, 'cancelled-after-load');
    } finally {
      for (const [name, d] of saved) {
        if (d) Object.defineProperty(globalThis, name, d);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    }
  });

  it('aborts promptly between the two frame waits in capture() without scheduling a second frame', async () => {
    const saved = ['document', 'requestAnimationFrame', 'cancelAnimationFrame'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
    const rafCbs: FrameRequestCallback[] = [];
    const cancelledRafs: number[] = [];
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: (cb: FrameRequestCallback) => rafCbs.push(cb),
      configurable: true,
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      value: (id: number) => void cancelledRafs.push(id),
      configurable: true,
    });
    const doc = { readyState: 'complete', fonts: { ready: Promise.resolve() } };
    Object.defineProperty(globalThis, 'document', { value: doc, configurable: true });
    try {
      await import('../../src/portal/capture-draw.ts');
      const script = (globalThis as Record<symbol, CaptureScript | undefined>)[Symbol.for(CAPTURE_GLOBAL)];
      assert.ok(script?.capture, 'capture registered');

      const posted: unknown[] = [];
      let closed = false;
      const reply = {
        onmessage: null as ((ev: MessageEvent) => void) | null,
        postMessage: (msg: unknown) => void posted.push(msg),
        close: () => {
          closed = true;
        },
      };
      script.capture({ fullPage: false, scale: 1, type: 'image/png', delayMs: null }, reply as unknown as MessagePort);
      await new Promise((r) => setImmediate(r));
      assert.equal(rafCbs.length, 1, 'waiting on first frame');
      assert.equal(closed, false);

      // Resolve the first frame and cancel in the same turn, before waitReady enters the second frame().
      rafCbs[0](0);
      reply.onmessage?.({ data: { type: 'cancel' } } as MessageEvent);
      await new Promise((r) => setImmediate(r));

      assert.equal(rafCbs.length, 1, 'must not schedule a second frame after abort');
      assert.equal(cancelledRafs.length, 1, 'first frame rAF cleaned up');
      assert.equal(closed, true, 'reply closed promptly on abort');
      assert.deepEqual(posted, []);
    } finally {
      for (const [name, d] of saved) {
        if (d) Object.defineProperty(globalThis, name, d);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    }
  });
});
