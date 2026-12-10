// What the page asks for ahead of box.display.attach() (src/api/display.ts pageScreens, display-load.ts): BootOptions.preload,
// and attach() asking for what it needs together. Modules are stand-ins in a directory of files, workers a recording class.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, afterEach, before, describe, it } from 'node:test';
import { BoxDisplay, pageScreens, type DisplayInfo, type ScreenHost } from '../../src/api/display.ts';
import { preloadModules, screenModules } from '../../src/api/display-load.ts';
import type { WorkerLink } from '../../src/api/link.ts';

interface Counts {
  loaded: Record<string, number>;
  workers: FakeWorker[];
  taken: number;
  /** The slow shell.js has run; and whether it had when the screen was attached. */
  slow?: boolean;
  slowAtAttach?: boolean;
}
const counts: Counts = { loaded: {}, workers: [], taken: 0 };
(globalThis as { __preload?: Counts }).__preload = counts;

class FakeWorker {
  readonly url: string;
  terminated = false;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message?: string }) => void) | null = null;
  posted: unknown[] = [];
  listeners: Record<string, ((ev: { message?: string }) => void)[]> = {};
  constructor(url: URL | string) {
    this.url = String(url);
    counts.workers.push(this);
  }
  postMessage(data: unknown): void {
    this.posted.push(data);
  }
  addEventListener(type: string, fn: (ev: { message?: string }) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  fail(message: string): void {
    for (const fn of this.listeners.error ?? []) fn({ message });
    this.onerror?.({ message });
  }
  terminate(): void {
    this.terminated = true;
  }
}

let dir: string;
let base: URL;
const stand = (name: string, body: string): void => writeFileSync(join(dir, name), body);
const link = (): WorkerLink => ({ call: async () => null, onGpu: null }) as unknown as WorkerLink;
const created = (suffix: string): FakeWorker[] => counts.workers.filter((w) => w.url.endsWith(suffix));
const element = {} as Element;
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('what the page asks for ahead of attach()', () => {
  const real = globalThis.Worker;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'h5box-preload-'));
    mkdirSync(dir, { recursive: true });
    base = new URL(`${pathToFileURL(dir).href}/`);
    // screen.js: attachScreen() takes the painter as the real one does and keeps what it needs to detach.
    stand(
      'screen.js',
      `const c = globalThis.__preload; c.loaded['screen.js'] = (c.loaded['screen.js'] ?? 0) + 1;
       export async function attachScreen(container, call, painter, options) {
         if (options.fail) throw new Error('no screen');
         const worker = painter();
         c.taken++;
         return { info: { options }, detach: async () => {}, remove: () => worker.terminate() };
       }`,
    );
    for (const m of ['shell.js', 'desktop.js']) stand(m, `const c = globalThis.__preload; c.loaded['${m}'] = (c.loaded['${m}'] ?? 0) + 1; export default 1;`);
    (globalThis as { Worker: unknown }).Worker = FakeWorker;
  });
  afterEach(() => {
    counts.workers.length = 0;
    counts.taken = 0;
  });
  after(() => {
    (globalThis as { Worker: unknown }).Worker = real;
    rmSync(dir, { recursive: true, force: true });
  });

  it('names the modules: preload \'desktop\' the shell and the desktop; attach() the ones its options load', () => {
    assert.deepEqual(preloadModules('display'), []);
    assert.deepEqual(preloadModules(undefined), []);
    assert.deepEqual(preloadModules('desktop'), ['shell.js', 'desktop.js']);
    assert.deepEqual(screenModules({}), ['shell.js']);
    assert.deepEqual(screenModules({ desktop: true }), ['shell.js', 'desktop.js']);
    assert.deepEqual(screenModules({ shell: false }), []);
    assert.deepEqual(screenModules({ shell: false, desktop: true }), []);
  });

  it("with preload the scripts and the painter's worker are asked for at once, before attach(); attach() takes them", async () => {
    const host: ScreenHost = pageScreens(link(), base, 'desktop');
    await tick();
    assert.equal(created('display.worker.js').length, 1, 'the painter, already');
    assert.deepEqual(Object.keys(counts.loaded).sort(), ['desktop.js', 'screen.js', 'shell.js']);
    await host.attach(element, { desktop: true });
    assert.equal(created('display.worker.js').length, 1, 'no worker of its own');
    assert.equal(counts.taken, 1);
    assert.equal(created('display.worker.js')[0].terminated, false);
    // A second attach, after the first is detached, is a plain one: its own worker.
    await host.detach();
    await host.attach(element, {});
    assert.equal(created('display.worker.js').length, 2);
    host.remove();
  });

  it('without preload nothing is asked for until attach(), which asks for all it needs together', async () => {
    const host = pageScreens(link(), base);
    await tick();
    assert.equal(counts.workers.length, 0);
    await host.attach(element, {});
    assert.equal(created('display.worker.js').length, 1);
    host.remove();
  });

  it("attach() waits for the modules it asks for (the screen's own import of one still on its way is a second request in WebKit); one that does not load fails only where the screen imports it", async () => {
    const slow = mkdtempSync(join(tmpdir(), 'h5box-preload-slow-'));
    try {
      writeFileSync(
        join(slow, 'screen.js'),
        `export async function attachScreen(container, call, painter) {
           globalThis.__preload.slowAtAttach = globalThis.__preload.slow === true;
           const worker = painter();
           return { info: {}, detach: async () => {}, remove: () => worker.terminate() };
         }`,
      );
      writeFileSync(join(slow, 'shell.js'), 'await new Promise((resolve) => setTimeout(resolve, 80)); globalThis.__preload.slow = true; export default 1;');
      // No desktop.js there: the stand-in screen imports none, and the attach goes on.
      const host = pageScreens(link(), new URL(`${pathToFileURL(slow).href}/`));
      await host.attach(element, { desktop: true });
      assert.equal(counts.slowAtAttach, true, 'shell.js had loaded when the screen was attached');
      host.remove();
    } finally {
      rmSync(slow, { recursive: true, force: true });
    }
  });

  it('a preload that was not used goes with the box; one that attach() did not take is ended when that fails', async () => {
    const unused = pageScreens(link(), base, 'display');
    const [worker] = created('display.worker.js');
    assert.ok(worker && !worker.terminated);
    unused.remove();
    assert.equal(worker.terminated, true);

    const failing = pageScreens(link(), base, 'display');
    const [early] = created('display.worker.js').filter((w) => w !== worker);
    await assert.rejects(failing.attach(element, { fail: true } as never), /no screen/);
    // attachScreen() failed before it took the painter: the page ends it.
    assert.equal(early.terminated, true);
    failing.remove();
  });

  it('a painter whose script did not load says so at attach(), even if it failed before anyone listened', async () => {
    const host = pageScreens(link(), base, 'display');
    const [early] = created('display.worker.js').filter((w) => !w.terminated);
    early.fail('could not load');
    await assert.rejects(host.attach(element, {}), (err: Error & { errno?: number }) => /EIO: the display's worker \(display\.worker\.js\) did not start: could not load/.test(err.message) && err.errno === 5);
    assert.equal(early.terminated, true);
    host.remove();
  });

  it('warmGpu() pre-starts one standby GPU worker, hands it to the first GPU request, caches renderer, and terminates unused standby on detach()/remove()', async () => {
    const l = link();
    const host = pageScreens(l, base);
    assert.equal(created('gpu.worker.js').length, 0);
    host.warmGpu!();
    host.warmGpu!(); // idempotent: at most one standby
    assert.equal(created('gpu.worker.js').length, 1);
    const [standby] = created('gpu.worker.js');
    assert.deepEqual(standby.posted, [{ type: 'gpu-probe' }]);
    standby.onmessage?.({ data: { type: 'renderer', renderer: 'FakeGL' } });

    const port1 = {} as MessagePort;
    l.onGpu!(port1);
    assert.equal(created('gpu.worker.js').length, 1, 'reuses the standby worker');
    assert.deepEqual(standby.posted[1], { type: 'gpu-port', port: port1, renderer: 'FakeGL' });

    const port2 = {} as MessagePort;
    l.onGpu!(port2);
    assert.equal(created('gpu.worker.js').length, 2, 'second request starts a fresh worker');
    assert.deepEqual(created('gpu.worker.js')[1].posted, [{ type: 'gpu-port', port: port2, renderer: 'FakeGL' }]);
    host.remove();
    assert.ok(created('gpu.worker.js').every((w) => w.terminated));

    // Unused standby is terminated on detach() and remove(), and warmGpu() after remove() is a no-op.
    const host2 = pageScreens(link(), base);
    host2.warmGpu!();
    const idleDetach = created('gpu.worker.js').at(-1)!;
    assert.equal(idleDetach.terminated, false);
    await host2.detach();
    assert.equal(idleDetach.terminated, true);
    host2.warmGpu!();
    const idleRemove = created('gpu.worker.js').at(-1)!;
    assert.equal(idleRemove.terminated, false);
    host2.remove();
    assert.equal(idleRemove.terminated, true);
    const countAfterRemove = created('gpu.worker.js').length;
    host2.warmGpu!();
    assert.equal(created('gpu.worker.js').length, countAfterRemove, 'warmGpu after remove() must not leak a worker');
  });

  it('BoxDisplay.remove() during pending attach() does not schedule idle warmWorkers or warmGpu', async () => {
    let resolveAttach!: (info: DisplayInfo) => void;
    let warmWorkersCalled = 0;
    let warmGpuCalled = 0;
    const fakeLink = {
      call: async (method: string) => {
        if (method === 'warmWorkers') warmWorkersCalled++;
        return null;
      },
    } as unknown as WorkerLink;
    const fakeScreens: ScreenHost = {
      here: true,
      attach: () => new Promise((r) => (resolveAttach = r)),
      detach: async () => {},
      composite: async () => null,
      warmGpu: () => {
        warmGpuCalled++;
      },
      remove: () => {},
    };
    const display = new BoxDisplay(fakeLink, () => ({}), fakeScreens, () => null);
    const attachP = display.attach({ nodeType: 1 } as Element, { desktop: true });
    display.remove();
    resolveAttach({ width: 1280, height: 800, scale: 1, frameRate: 60, socket: '/run/wayland-0', env: {} });
    await attachP;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(warmWorkersCalled, 0);
    assert.equal(warmGpuCalled, 0);
  });
});
