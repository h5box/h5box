// Atomics.waitAsync that can be relied on in every browser. Both sides of a
// syscall channel wait asynchronously somewhere: the kernel for its doorbell
// (kernel/kernel.ts), a JavaScript executable for the answer to wait_events and
// for messages from its other threads (nodejs/sys.ts, nodejs/loop.ts).
//
// WebKit's own (26.6) cannot be used for that. A wait with a timeout does not
// end unless the waiter's event loop turns for another reason, and a wakeup
// that arrives while a wait is being set up is lost: whoever waits for nothing
// else, as the kernel does for its doorbell, then waits for good
// (docs/architecture.md, 浏览器差异).

export type WaitAsyncResult = { async: false; value: string } | { async: true; value: Promise<unknown> };
export type WaitAsync = (view: Int32Array, index: number, value: number) => WaitAsyncResult;

/** A worker's script as a blob: URL. A frame's policy allows workers from no other (src/frame). */
const scriptUrl = (code: string): string => URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));

const PROBE = 'const w = Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); w.async ? w.value.then(() => postMessage(0)) : postMessage(0);';
const WAITER = 'onmessage = (e) => { const [b, o, n, i, v] = e.data; Atomics.wait(new Int32Array(b, o, n), i, v); postMessage(0); };';
/** How long the probe's 1 ms wait may take to end (the worker has to start first). */
const PROBE_MS = 2000;

/**
 * Whether the host's own Atomics.waitAsync can be relied on: true once a wait
 * with a timeout has ended in a worker that does nothing else, false when it
 * has not in two seconds. A wait in the asking thread would not tell: a busy
 * thread's event loop turns anyway, and the wait ends then in WebKit too.
 */
export function nativeWaitAsyncWorks(): Promise<boolean> {
  if (typeof Atomics.waitAsync !== 'function') return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const url = scriptUrl(PROBE);
    const worker = new Worker(url, { name: 'h5box-wait-probe' });
    const end = (works: boolean): void => {
      clearTimeout(timer);
      worker.terminate();
      URL.revokeObjectURL(url);
      resolve(works);
    };
    const timer = setTimeout(() => end(false), PROBE_MS);
    worker.onmessage = () => end(true);
    worker.onerror = () => end(false);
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
  return (view, index, value): WaitAsyncResult => {
    if (trusted) {
      // The workers that waited before the host's own was known to work are of no more use.
      for (const waiter of idle.splice(0)) waiter.terminate();
      return Atomics.waitAsync(view, index, value);
    }
    if (Atomics.load(view, index) !== value) return { async: false, value: 'not-equal' };
    const waiter = idle.pop() ?? new Waiter(source, { name: 'h5box-waiter' });
    return {
      async: true,
      value: new Promise<unknown>((resolve) => {
        waiter.onmessage = () => {
          idle.push(waiter);
          resolve('ok');
        };
        waiter.postMessage([view.buffer, view.byteOffset, view.length, index, value]);
      }),
    };
  };
}
