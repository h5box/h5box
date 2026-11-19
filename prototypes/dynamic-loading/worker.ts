// Process worker for the prototype (Node): the product's worker with the
// loader (loader.ts) installed into the process runtime. Nothing of the
// product changes; run.ts boots a kernel whose process workers start here.
//
// What is added to ProcessRuntime, and where the product would put it:
//   buildImports   the wali.h5box_dl* imports          (wali/syscalls.ts)
//   load           attach: register the thread, replay the registry (process.ts load)
//   wrap           in_call around every import, catch up on the way out
//   signalPoll     catch up at a loop header when another thread loaded something
//   fork / setjmp  refuse while a library without Asyncify has frames on the stack
//   captureForkState / resumeAsForkChild   the libraries' globals and TLS bases
//   resumeAtSetjmp side_depth back to 0
//   exitThread     free the thread's registry slot

import { ProcessRuntime } from '../../src/runtime/process.ts';
import { E } from '../../src/shared/errno.ts';
import { VAL_I32 } from '../../src/wasm/module.ts';
import { Linker, type ForkDl, type Rt } from './loader.ts';

const P = ProcessRuntime.prototype as any;
const DL = Symbol('dl');
const linker = (rt: any): Linker => (rt[DL] ??= new Linker(rt as Rt));

const origBuildImports = P.buildImports;
P.buildImports = function (this: any, msg: any) {
  const imports = origBuildImports.call(this, msg);
  const wali = imports.wali;
  if (wali) {
    const dl = linker(this);
    const add = (name: string, impl: (...a: number[]) => number): void => {
      if (name in wali) wali[name] = this.wrap(name, impl, [VAL_I32]);
    };
    add('h5box_dlopen', (file, mode, search, reg) => dl.dlopen(file >>> 0, mode, search >>> 0, reg >>> 0));
    add('h5box_dlsym', (index, name, out) => dl.dlsym(index, name >>> 0, out >>> 0));
    add('h5box_dlerror', (buf, cap) => dl.dlerror(buf >>> 0, cap));
    add('h5box_dlclose', (index) => dl.dlclose(index));
  }
  // CPython's call trampoline (python/build-python-dl.sh): a library function called with the
  // argument count of its pointer type, which may not be its own (a getter written with one
  // parameter). From JavaScript a missing argument is 0 and an extra one is dropped.
  if (imports.h5box && 'call_side' in imports.h5box) {
    imports.h5box.call_side = (f: number, a: number, b: number, c: number): unknown => {
      const fn = this.table?.get(f >>> 0) as ((...x: number[]) => unknown) | null;
      if (!fn) throw new Error(`call_side: no function at table slot ${f >>> 0}`);
      return fn(a, b, c);
    };
  }
  return imports;
};

const origLoad = P.load;
P.load = function (this: any, msg: any) {
  this[DL] = new Linker(this as Rt); // a new image: nothing loaded
  origLoad.call(this, msg);
  if (msg.type !== 'fork') linker(this).attach(msg.type === 'thread' ? 'thread' : 'start');
};

const origWrap = P.wrap;
P.wrap = function (this: any, name: string, impl: any, results: number[]) {
  const f = origWrap.call(this, name, impl, results);
  const rt = this;
  return function (...args: unknown[]): unknown {
    const dl: Linker | undefined = rt[DL];
    if (!dl || !dl.reg) return f(...args);
    dl.enterCall();
    let r;
    try {
      r = f(...args);
    } catch (err) {
      dl.leaveCallQuietly();
      throw err;
    }
    if (!rt.unwinding) dl.leaveCall();
    else dl.leaveCallQuietly();
    return r;
  };
};

const origSignalPoll = P.signalPoll;
P.signalPoll = function (this: any) {
  const dl: Linker | undefined = this[DL];
  if (dl && dl.reg && this.started) dl.catchUp();
  return origSignalPoll.call(this);
};

const origFork = P.fork;
P.fork = function (this: any) {
  const dl: Linker | undefined = this[DL];
  const st = this.asy?.get_state();
  if (dl && st === 0 && dl.sideDepth.value > 0) {
    this.warnOnce('dl-fork', 'fork() with frames of a library that did not go through Asyncify on the stack: ENOSYS');
    return -E.NOSYS;
  }
  return origFork.call(this);
};

const origSetjmp = P.setjmp;
P.setjmp = function (this: any, env: number, saveMask: boolean) {
  const dl: Linker | undefined = this[DL];
  if (dl && this.asy?.get_state() === 0 && dl.sideDepth.value > 0) {
    throw new Error('setjmp() with frames of a library that did not go through Asyncify on the stack');
  }
  return origSetjmp.call(this, env, saveMask);
};

const origCapture = P.captureForkState;
P.captureForkState = function (this: any) {
  const state = origCapture.call(this);
  state.dl = this[DL]?.capture();
  return state;
};

const origResume = P.resumeAsForkChild;
P.resumeAsForkChild = function (this: any, state: any) {
  const dl = linker(this);
  if (state.dl) dl.attach('fork', state.dl as ForkDl);
  return origResume.call(this, state);
};

const origResumeAtSetjmp = P.resumeAtSetjmp;
P.resumeAtSetjmp = function (this: any, jump: unknown) {
  const dl: Linker | undefined = this[DL];
  if (dl) dl.sideDepth.value = 0;
  return origResumeAtSetjmp.call(this, jump);
};

const origExitThread = P.exitThread;
P.exitThread = function (this: any, code: number) {
  this[DL]?.detach();
  return origExitThread.call(this, code);
};

await import('../../src/runtime/worker.node.ts');
