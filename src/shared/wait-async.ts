// Atomics.waitAsync that can be relied on in every browser. Both sides of a
// syscall channel wait asynchronously somewhere: the kernel for its doorbell
// (kernel/kernel.ts), a JavaScript executable for the answer to wait_events and
// for messages from its other threads (nodejs/sys.ts, nodejs/loop.ts).
//
// WebKit's own (26.6) cannot be used for that. A wait with a timeout does not
// end unless the waiter's event loop turns for another reason, and a waiter
// that another thread wakes again and again misses a wakeup sooner or later:
// whoever waits for nothing else, as the kernel does for its doorbell, then
// waits until something else happens (docs/architecture.md, 浏览器差异).

export type WaitAsyncResult = { async: false; value: string } | { async: true; value: Promise<unknown> };
export type WaitAsync = (view: Int32Array, index: number, value: number) => WaitAsyncResult;

/** A worker's script as a blob: URL. A frame's policy allows workers from no other (src/frame). */
export const scriptUrl = (code: string): string => URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));

/** How long each of the probe's 1 ms waits may take to end. */
const SETTLE_MS = 25;
/**
 * The probe: three 1 ms waits, each started from a timer and each to end
 * within SETTLE_MS of its start. It posts -2 as it starts, then how long each
 * wait took, or -1 if the host would not wait. In WebKit something does turn
 * the event loop of a new worker now and then: a single wait with no deadline
 * ended after 40-50 ms in the first box of a page, and WebKit was trusted.
 * That happening in each of three short windows is far less likely.
 */
const PROBE = `postMessage(-2);
const a = new Int32Array(new SharedArrayBuffer(4));
const round = () => {
  const t0 = performance.now();
  const w = Atomics.waitAsync(a, 0, 0, 1);
  if (!w.async) return postMessage(-1);
  w.value.then(() => {
    const ms = performance.now() - t0;
    postMessage(ms);
    if (ms <= ${SETTLE_MS}) setTimeout(round, 20);
  });
};
setTimeout(round, 20);`;
const WAITER = 'onmessage = (e) => { const [b, o, n, i, v] = e.data; Atomics.wait(new Int32Array(b, o, n), i, v); postMessage(0); };';
/**
 * How long a probe may take once its worker runs. Starting the worker can
 * take longer, and does not count: Firefox starts a worker through the page's
 * thread, and a page that kept it busy for 2.5 s at a time held the probe's
 * worker up as long (docs/architecture.md, 浏览器差异).
 */
const PROBE_MS = 2000;
const STARTUP_MS = 10000;
/** After a failed probe, the next starts this much later; once the last has failed, the host's own is not used. */
const RETRY_MS = [2000, 10000, 30000];

interface ProbeResult {
  /** Null if the host's own worked, otherwise why not. */
  failure: string | null;
  /** When the probe's worker started, in ms after it was made. */
  up: number;
  /** How long each wait took. */
  rounds: number[];
}

function probe(): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const url = scriptUrl(PROBE);
    const t0 = performance.now();
    const worker = new Worker(url, { name: 'h5box-wait-probe' });
    let up = NaN;
    const rounds: number[] = [];
    const end = (failure: string | null): void => {
      clearTimeout(timer);
      worker.terminate();
      URL.revokeObjectURL(url);
      resolve({ failure, up, rounds });
    };
    let timer = setTimeout(() => end(`its worker had not started after ${STARTUP_MS} ms`), STARTUP_MS);
    worker.onmessage = (e: MessageEvent) => {
      const ms = e.data as number;
      if (ms === -2) {
        up = performance.now() - t0;
        clearTimeout(timer);
        timer = setTimeout(() => end(`wait ${rounds.length + 1} had not ended after ${PROBE_MS} ms`), PROBE_MS);
        return;
      }
      if (ms < 0) return end('the host would not wait');
      rounds.push(ms);
      if (ms > SETTLE_MS) end(`wait ${rounds.length} took longer than ${SETTLE_MS} ms`);
      else if (rounds.length === 3) end(null);
    };
    worker.onerror = () => end('its worker did not start');
  });
}

/**
 * Whether the host's own Atomics.waitAsync can be relied on: true once waits
 * with a timeout have ended on time in a worker that does nothing else (a
 * wait in the asking thread would not tell: a busy thread's event loop turns
 * anyway, and the wait ends then in WebKit too). A failed probe is tried again
 * later (RETRY_MS), so the promise settles with true as soon as one passes,
 * with false once the last has failed. `report` hears how each went.
 */
export function nativeWaitAsyncWorks(report: (message: string) => void = () => {}): Promise<boolean> {
  if (typeof Atomics.waitAsync !== 'function') {
    report('waitAsync: the host has none: waiting workers');
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    const attempt = (n: number): void => {
      void probe().then(({ failure, up, rounds }) => {
        const how = `probe ${n}: worker up after ${Math.round(up)} ms, waits of ${rounds.map((ms) => ms.toFixed(1)).join(', ') || 'none'} ms`;
        if (failure === null) {
          report(`waitAsync: the host's own (${how})`);
          return resolve(true);
        }
        const next = RETRY_MS[n - 1];
        if (next === undefined) {
          report(`waitAsync: waiting workers from now on (${how}: ${failure})`);
          return resolve(false);
        }
        report(`waitAsync: waiting workers for now (${how}: ${failure}); probe ${n + 1} in ${next / 1000} s`);
        setTimeout(() => attempt(n + 1), next);
      });
    };
    attempt(1);
  });
}

/**
 * Atomics.waitAsync: the host's own when `native` says it works (it may say so
 * later: nativeWaitAsyncWorks), and until then, or if it does not, made of
 * workers that wait with Atomics.wait and post when woken, one per wait in
 * progress (kept for the next).
 *
 * For browsers (a window or a worker). What it needs of the global scope it
 * takes when it is made: a JavaScript executable removes the worker's globals
 * afterwards (src/nodejs/host.ts).
 */
export function reliableWaitAsync(native: boolean | Promise<boolean>): WaitAsync {
  let trusted = native === true;
  if (typeof native !== 'boolean') void native.then((works) => (trusted = works));
  const Waiter = globalThis.Worker;
  const source = trusted ? '' : scriptUrl(WAITER);
  const idle: Worker[] = [];
  // The waiters at work. Nothing else refers to one but its own handler, and Firefox collects a Worker that
  // nothing refers to, waiting or not: its wait then never ends (the kernel never hears its doorbell again).
  const busy = new Set<Worker>();
  return (view, index, value): WaitAsyncResult => {
    if (trusted) {
      // The workers that waited before the host's own was known to work are of no more use.
      for (const waiter of idle.splice(0)) waiter.terminate();
      return Atomics.waitAsync(view, index, value);
    }
    if (Atomics.load(view, index) !== value) return { async: false, value: 'not-equal' };
    const waiter = idle.pop() ?? new Waiter(source, { name: 'h5box-waiter' });
    busy.add(waiter);
    return {
      async: true,
      value: new Promise<unknown>((resolve) => {
        waiter.onmessage = () => {
          busy.delete(waiter);
          idle.push(waiter);
          resolve('ok');
        };
        waiter.postMessage([view.buffer, view.byteOffset, view.length, index, value]);
      }),
    };
  };
}
