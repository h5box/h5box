// The async context frame: what AsyncLocalStorage's stores (and AsyncResource's)
// are kept in, and how it reaches the code that continues an asynchronous
// operation. Node keeps it in V8's continuation-preserved embedder data, which
// the engine carries from where a promise reaction is made (then, await) to
// where it runs; lib/ itself carries it through timers, immediates, nextTick,
// queueMicrotask and AsyncResource (--async-context-frame), and Node's C++
// through each AsyncWrap's callbacks. Browser engines have no such data, and
// none ships TC39's AsyncContext yet (whose Variable.run could not carry
// lib/'s set-and-restore of the frame anyway: see docs/node-async-context.md),
// so the runtime carries the frame itself:
//
//   - the async_context_frame binding reads and writes `frame`;
//   - Promise.prototype.then (which catch and finally call) runs its callbacks
//     in the frame current when it was called: Node's primordials take that
//     then; Promise.prototype.then itself is the engine's own again until a
//     frame is first set (the engine's promises are faster with their own);
//   - `await` in the program's code (and in lib/, when the runtime is built)
//     is rewritten (bindings/awaits.ts) to note the frame before it suspends
//     and set it again when it resumes, through the global AWAIT_HOOK;
//   - the event loop runs each callback in the frame of its registration
//     (loop.ts), as an AsyncWrap's callback runs in the frame it was made in;
//     a binding whose object lib/ reuses for another operation (the HTTP
//     parser), or that makes one per operation (an HTTP/2 stream), runs its
//     callbacks in the frame of the operation (withFrame).
//
// Until a frame other than none is first set, none of that changes anything:
// `then` and the loop take the plain path, and resumed awaits set none again.

import type { AnyObject } from './runtime.ts';

/** The global that rewritten awaits call: { c, r, s } (see bindings/awaits.ts). */
export const AWAIT_HOOK = '__h5box_ac';

let frame: unknown;
/** Whether a frame other than none was ever set: from then on, reactions and callbacks carry frames. */
let carrying = false;
/** The engine's Promise.prototype.then, and the one that carries frames (installAsyncContext). */
const nativeThen = Promise.prototype.then;
let carryingThen: typeof nativeThen | null = null;
const setThen = (then: typeof nativeThen): void => {
  Object.defineProperty(Promise.prototype, 'then', { value: then, writable: true, enumerable: false, configurable: true });
};
/** What a noted frame is when it is none: a rewritten await's "nothing noted" is undefined. */
const NONE = Symbol('no frame');

export function currentFrame(): unknown {
  return frame;
}

export function setFrame(f: unknown): void {
  frame = f;
  if (f === undefined || carrying) return;
  carrying = true;
  if (carryingThen && Promise.prototype.then === nativeThen) setThen(carryingThen);
}

/** fn() run in frame `f`, as MakeCallback runs an AsyncWrap's callback in the frame it noted. */
export function withFrame<R>(f: unknown, fn: () => R): R {
  if (!carrying) return fn();
  const prior = frame;
  frame = f;
  try {
    return fn();
  } finally {
    frame = prior;
  }
}

/** `fn` to be called in the frame current now (itself while no frame was ever set). */
export function inFrame<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  if (!carrying) return fn;
  const f = frame;
  return function (this: unknown, ...args: A): R {
    return withFrame(f, () => fn.apply(this, args));
  };
}

/** Before the loop runs a callback: none, which the callback's own frame (inFrame) replaces. */
export function resetFrame(): void {
  if (carrying) frame = undefined;
}

/** internalBinding('async_context_frame'). */
export function createAsyncContextFrameBinding(): AnyObject {
  return { getContinuationPreservedEmbedderData: currentFrame, setContinuationPreservedEmbedderData: setFrame };
}

/** The engine calls a reaction from its own job, with nothing of the program's after it: no frame to restore. */
const bound = (fn: unknown, f: unknown): unknown =>
  typeof fn !== 'function'
    ? fn
    : (value: unknown) => {
        frame = f;
        return (fn as (v: unknown) => unknown)(value);
      };

/** A `then` over `base` whose reactions, once frames are carried, run in the frame current when it was called. */
function carryingOver(base: typeof nativeThen): typeof nativeThen {
  const call = Function.prototype.call.bind(base) as (p: unknown, ...a: unknown[]) => Promise<unknown>;
  const then = {
    then(this: Promise<unknown>, onFulfilled?: unknown, onRejected?: unknown) {
      return carrying ? call(this, bound(onFulfilled, frame), bound(onRejected, frame)) : call(this, onFulfilled, onRejected);
    },
  }.then as typeof nativeThen;
  Object.defineProperty(then, 'toString', { value: () => 'function then() { [native code] }' });
  return then;
}

/**
 * The `then` Node's primordials take, carrying frames over `base` (bindings/core.ts: one that tracks the states of
 * lib/'s promises). The program's Promise.prototype.then is not it (nativeThenUntilCarrying).
 */
export function setPrimordialThen(base: typeof nativeThen): void {
  setThen(carryingOver(base));
}

/**
 * Installs the carrying of frames through promise reactions: Promise.prototype.then, and the hook that rewritten
 * awaits call. Before Node's primordials take their copy of `then`, so that lib/'s reactions carry frames too;
 * nativeThenUntilCarrying() once they have.
 */
export function installAsyncContext(): void {
  carryingThen = carryingOver(nativeThen);
  setThen(carryingThen);
  // A rewritten await: c() notes the frame (before it suspends), r(value, noted) sets it again and gives the
  // awaited value, s(noted) sets it (where a rejection resumed in a catch or finally block).
  const restore = (noted: unknown): void => {
    frame = noted === NONE ? undefined : noted;
  };
  Object.defineProperty(globalThis, AWAIT_HOOK, {
    value: Object.freeze({
      c: (): unknown => (frame === undefined ? NONE : frame),
      r: (value: unknown, noted: unknown): unknown => (restore(noted), value),
      s: restore,
    }),
  });
}

/** After Node's primordials took the `then` that carries frames: the program's is the engine's own, until a frame is set. */
export function nativeThenUntilCarrying(): void {
  setThen(carrying ? carryingThen! : nativeThen);
}
