// The same-thread prototype: every process and thread of a box runs in the
// kernel's own thread, each on a stack of its own that JSPI suspends where the
// thread would have blocked. No process worker is made.
//
// The kernel's source is not changed. Its platform hands out UniWorker objects
// where it asks for process workers; each runs the process runtime
// (src/runtime) in this thread:
//
//   - a kernel call goes to the kernel at once, one of two ways. By reference
//     (the default): the arguments are handed to the kernel's handler as they
//     are and what it returns is taken as it is, nothing encoded (UniSys.direct,
//     the synchronous half of Kernel.dispatch and Kernel.complete written out
//     here). Through the channel (UNI_DIRECT=0, and whatever the first way
//     leaves): the request is written into the thread's channel as ever and
//     Kernel.dispatch called. Either way, an answer that is there when the
//     kernel returns is taken without waiting; otherwise the stack is suspended
//     until the kernel answers (SyscallServer.respond, which this file hooks),
//     the thread dies, or a signal arrives;
//   - the imports of a program are WebAssembly.Suspending functions, its entry
//     points (_start, a thread's function, a signal handler) are called through
//     WebAssembly.promising;
//   - the adapters of src/runtime/wali are synchronous code written around a
//     blocking call. They stay as they are: when a kernel call of theirs has no
//     answer yet, the call leaves the adapter (as the runtime's own unwinds
//     leave a program), the import waits for the answer, and the adapter runs
//     again from its start, with the answers of the calls it has made so far
//     replayed from a log (UniSys). The few that wait without the kernel
//     (futex, nanosleep) are written anew, asynchronous;
//   - a thread that computes is cut into slices by a counter at its loop heads
//     (fuel.mjs), one that makes calls by a look at the clock every so many.
//
// A prototype, to see what works and what it costs: it reaches into the
// kernel's and the runtime's private members, gives the kernel's pipes a way to
// answer at once (patchPipes), and what it leaves out is listed in README.md.

import * as A from '../../../src/shared/abi.ts';
import { BoxRealtime, CH_NR, CH_REQ_LEN, CH_SIGNAL, CH_STATE, ST_IDLE, ST_REQUEST, ST_RESPONSE, ST_WAITING, ThreadReleased, hostNow } from '../../../src/shared/channel.ts';
import { Decoder, Encoder } from '../../../src/shared/codec.ts';
import { E, restarting } from '../../../src/shared/errno.ts';
import { K } from '../../../src/shared/kcalls.ts';
import { uncatchable, unwind, unwound } from '../../../src/shared/unwind.ts';
import { NO_REPLY } from '../../../src/kernel/kernel.ts';
import { PipeEnd } from '../../../src/kernel/pipe.ts';
import { ProcessRuntime, RuntimeFault } from '../../../src/runtime/process.ts';
import { RESTARTABLE } from '../../../src/runtime/wali/syscalls.ts';
import * as S from '../../../src/runtime/wali/structs.ts';
import { SIGNAL_POLL_IMPORT, SIGNAL_POLL_MODULE, VAL_I64 } from '../../../src/wasm/module.ts';

/**
 * Why a kernel call that has no answer yet leaves the adapter that made it. It leaves as the runtime's own
 * unwinds do (shared/unwind.ts): code on the way that catches errors to report them (dlopen()) lets those pass.
 */
const PENDING = Symbol('pending');

function pend() {
  return unwind(PENDING);
}

const DEBUG = !!globalThis.process?.env?.UNI_DEBUG;

const ASYNCIFY_NORMAL = 0;
const ASYNCIFY_UNWINDING = 1;

/** How long stacks run, in ms, before the tasks of the event loop (timers, messages) are let in. */
const SLICE_MS = 4;
/** How often, in ms, a thread that computes should look at the clock (fuel.mjs). */
const POLL_MS = 0.25;

/** A copy of a decoded value whose byte arrays are views into the channel, which the next request overwrites. */
function keep(v) {
  if (v instanceof Uint8Array) return v.slice();
  if (Array.isArray(v)) return v.map(keep);
  if (v !== null && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = keep(v[k]);
    return out;
  }
  return v;
}

/** What the threads of one kernel share in this thread. */
export class UniHost {
  constructor(kernel) {
    this.kernel = kernel;
    /** Threads waiting in futex(): { memory, addr, sys, woken }. */
    this.futexes = new Set();
    this.sliceStart = performance.now();
    this.sinceCheck = 0;
    this.stats = { calls: 0, direct: 0, pended: 0, replays: 0, turns: 0, images: 0, stacks: 0, polls: 0 };
    /** Calls go to the kernel's handlers by reference where they can (UniSys.direct); UNI_DIRECT=0: all through the channel's encoding. */
    this.byReference = globalThis.process?.env?.UNI_DIRECT !== '0';
    /** Loop turns a thread first runs before its loops ask whether its slice is over (images prepared with fuel.mjs). */
    this.fuel = 1 << 12;
    // The kernel wakes pthread_join() with Atomics.notify on the process's memory (exitThread): nobody waits there now.
    const host = this;
    const notify = Atomics.notify;
    if (!Atomics.notify.uni) {
      const hosts = new Set();
      Atomics.notify = function (ta, index, count) {
        for (const h of hosts) if (h.futexes.size > 0) h.wakeBuffer(ta.buffer, ta.byteOffset + index * ta.BYTES_PER_ELEMENT, count ?? Infinity);
        return notify.call(Atomics, ta, index, count);
      };
      Atomics.notify.uni = hosts;
    }
    Atomics.notify.uni.add(host);
  }

  detach() {
    Atomics.notify.uni?.delete(this);
  }

  /** Has the kernel's own loop look at the channels (a call that could not be dispatched from here). */
  ring() {
    const db = this.kernel.doorbell;
    Atomics.add(db, 0, 1);
    Atomics.notify(db, 0);
  }

  /** Whether the stacks have run for a slice without a task of the event loop: looked at every 32nd call. */
  due() {
    if (++this.sinceCheck < 32) return false;
    this.sinceCheck = 0;
    return performance.now() - this.sliceStart > SLICE_MS;
  }

  /** Lets the tasks of the event loop in. */
  async turn() {
    this.stats.turns++;
    await this.kernel.platform.yieldMacrotask();
    this.sliceStart = performance.now();
  }

  wake(memory, addr, count) {
    let n = 0;
    for (const w of this.futexes) {
      if (n >= count) break;
      if (w.memory !== memory || w.addr !== addr || w.woken) continue;
      w.woken = true;
      this.futexes.delete(w);
      w.sys.wake();
      n++;
    }
    return n;
  }

  wakeBuffer(buffer, addr, count) {
    for (const w of this.futexes) {
      if (w.memory.buffer === buffer) return this.wake(w.memory, addr, count);
    }
    return 0;
  }
}

/** The kernel calls of one thread: what SyscallClient is in a process worker. */
class UniSys {
  constructor(host, rt, task) {
    this.host = host;
    this.rt = rt;
    this.task = task;
    const channel = task.server.channel;
    this.hdr = channel.hdr;
    this.enc = new Encoder(channel.data);
    this.dec = new Decoder(channel.data);
    this.realtime = new BoxRealtime(host.kernel.doorbellSab, hostNow);
    /** The answers of the calls the import in progress has made, and how many of them its present run has taken. */
    this.log = [];
    this.cursor = 0;
    /** What yields the value of the call that threw PENDING. */
    this.resume = null;
    this.leaving = false;
    this.waker = null;
    this.timer = undefined;
    // The kernel's side of the channel tells this side: an answer, the thread's death, a signal.
    const server = task.server;
    const sys = this;
    for (const name of ['respond', 'kill', 'release']) {
      const orig = server[name].bind(server);
      server[name] = (...args) => {
        const r = orig(...args);
        sys.wake();
        return r;
      };
    }
    const setSignalPending = server.setSignalPending.bind(server);
    server.setSignalPending = (pending) => {
      setSignalPending(pending);
      if (pending) sys.wake();
    };
  }

  signalPending() {
    return Atomics.load(this.hdr, CH_SIGNAL) !== 0;
  }

  /** The thread's process is gone (or its worker serves another): leave the program's frames. */
  released() {
    const why = new ThreadReleased();
    this.rt.reason = why;
    return unwind(why);
  }

  enterWait() {
    if (Atomics.compareExchange(this.hdr, CH_STATE, ST_IDLE, ST_WAITING) !== ST_IDLE) this.released();
  }

  leaveWait() {
    if (Atomics.compareExchange(this.hdr, CH_STATE, ST_WAITING, ST_IDLE) !== ST_WAITING) this.released();
  }

  /** Suspends until wake(), or `ms` have passed. */
  park(ms) {
    return new Promise((resolve) => {
      this.waker = resolve;
      if (ms !== undefined && ms !== Infinity) this.timer = setTimeout(() => this.wake(), Math.min(ms, 0x7fffffff));
    });
  }

  wake() {
    const w = this.waker;
    if (!w) return;
    this.waker = null;
    clearTimeout(this.timer);
    this.timer = undefined;
    w();
  }

  /** A new import begins: nothing to replay. */
  begin() {
    this.log.length = 0;
    this.cursor = 0;
  }

  /**
   * A call handed to the kernel's handler as it is, arguments and result by reference: what a channel made for one
   * thread would do, with no SharedArrayBuffer and nothing encoded. As Kernel.dispatch and Kernel.complete do it,
   * for the call that is answered at once; any other goes on through the channel (the kernel answers there).
   * The value, PENDING, or undefined when the call has to go the usual way.
   */
  direct(nr, args) {
    const k = this.host.kernel;
    const t = this.task;
    const proc = t.proc;
    if (k.trace || t.inSyscall || t.exited || proc.stopped) return undefined;
    const handler = k.handlers[nr];
    if (!handler) return undefined;
    if (Atomics.compareExchange(this.hdr, CH_STATE, ST_IDLE, ST_REQUEST) !== ST_IDLE) this.released();
    this.host.stats.calls++;
    t.inSyscall = true;
    t.calls++;
    t.call = nr;
    let result;
    try {
      result = restarting(() => handler(t, ...args));
    } catch (err) {
      result = k.errorToErrno(err, nr);
    }
    if (result instanceof Promise) {
      result.then(
        (v) => k.complete(t, v, nr),
        (err) => k.complete(t, k.errorToErrno(err, nr), nr),
      );
      return PENDING;
    }
    const mm = proc.mm;
    if (t.exited || proc.state !== 'running' || result === NO_REPLY || proc.stopped || (mm && mm.grownSeen !== mm.grows)) {
      k.complete(t, result, nr);
      return this.collect();
    }
    t.inSyscall = false;
    k.acct.wake();
    if (Atomics.compareExchange(this.hdr, CH_STATE, ST_REQUEST, ST_IDLE) !== ST_REQUEST) this.released();
    this.host.stats.direct++;
    return result;
  }

  /** Sends a request and has the kernel dispatch it; its answer, or PENDING. */
  request(nr, args) {
    const log = this.log;
    if (log.length > 0) log[log.length - 1] = keep(log[log.length - 1]);
    if (this.host.byReference) {
      const v = this.direct(nr, args);
      if (v !== undefined) return v;
    }
    const hdr = this.hdr;
    const enc = this.enc.reset();
    enc.value(args);
    hdr[CH_NR] = nr;
    hdr[CH_REQ_LEN] = enc.pos;
    if (Atomics.compareExchange(hdr, CH_STATE, ST_IDLE, ST_REQUEST) !== ST_IDLE) this.released();
    this.host.stats.calls++;
    const t = this.task;
    if (!t.inSyscall && !t.exited && !t.proc.stopped) this.host.kernel.dispatch(t);
    else this.host.ring();
    return this.collect();
  }

  /** The answer to the request in the channel, or PENDING. */
  collect() {
    const state = Atomics.load(this.hdr, CH_STATE);
    if (state === ST_RESPONSE) {
      const v = this.dec.reset().value();
      if (Atomics.compareExchange(this.hdr, CH_STATE, ST_RESPONSE, ST_IDLE) !== ST_RESPONSE) this.released();
      return v;
    }
    if (state === ST_REQUEST) return PENDING;
    return this.released();
  }

  /** The answer once it is there. */
  async arrive() {
    for (;;) {
      const v = this.collect();
      if (v !== PENDING) return v;
      await this.park();
    }
  }

  /** A kernel call from an adapter: synchronous, or PENDING is thrown and the adapter runs again later. */
  call(nr, ...args) {
    if (this.cursor < this.log.length) return this.log[this.cursor++];
    // The adapter is on its way out to wait (a finally of its own): what it calls now, it calls again when it has run to its end.
    if (this.leaving) return 0;
    const v = this.request(nr, args);
    if (v === PENDING) {
      this.host.stats.pended++;
      this.leaving = true;
      this.resume = () => this.arrive();
      if (DEBUG) console.error(`[uni] ${this.rt.tid} call ${nr} waits`, new Error().stack.split('\n').slice(2, 7).join(' <'));
      pend();
    }
    this.log.push(v);
    this.cursor++;
    return v;
  }

  /** A kernel call from asynchronous code of the runtime. */
  async callAsync(nr, ...args) {
    let v = this.request(nr, args);
    if (v === PENDING) {
      this.host.stats.pended++;
      v = await this.arrive();
    }
    return v;
  }

  /** Sleeps up to `ms`, less if a signal arrives: whether one did. */
  async sleepAsync(ms) {
    if (this.signalPending()) return true;
    this.enterWait();
    try {
      await this.park(ms);
    } finally {
      this.leaveWait();
    }
    return this.signalPending();
  }

  /** SyscallClient.sleep, for adapters that call it: none of those this prototype runs as they are. */
  sleep() {
    throw new RuntimeFault('a synchronous sleep on the kernel thread');
  }
}

/** The runtime of one thread on the kernel's thread. */
class UniRuntime extends ProcessRuntime {
  constructor(post, cpuCount, host) {
    super(post, cpuCount);
    this.uni = host;
    /** Why the trap error (shared/unwind.ts) is on its way through this thread's frames. */
    this.reason = null;
  }

  /** Notes why `e` was thrown, if it is the trap error, where it first reaches JavaScript: another stack may throw it before a later look. */
  thrown(e) {
    if (e === uncatchable()) this.reason = unwound(e);
    return e;
  }

  /** `f()`, a synchronous part of the runtime that may leave by unwind(). */
  guard(f) {
    try {
      return f();
    } catch (e) {
      throw this.thrown(e);
    }
  }

  loadUni(msg, task) {
    if (msg.type !== 'exec' || !this.sys) this.sys = new UniSys(this.uni, this, task);
    // Nothing can suspend while the instance is made: a set signal word would have the start function's loops call signal_poll.
    const word = msg.signalWord ?? 0;
    let muted = false;
    if (word) {
      const u8 = new Uint8Array(msg.memory.buffer);
      if (Atomics.load(u8, word) !== 0) {
        Atomics.store(u8, word, 0);
        muted = true;
      }
    }
    this.fuelGlobal = null;
    this.guard(() => this.load({ ...msg, channel: undefined, doorbell: undefined, stats: undefined }));
    const fuel = this.exports.__h5box_fuel;
    if (fuel instanceof WebAssembly.Global) {
      this.fuelGlobal = fuel;
      this.allowance = this.uni.fuel;
      this.polledAt = performance.now();
      fuel.value = this.allowance;
    }
    if (muted) this.pollMuted = true;
    this.uni.stats.images++;
  }

  buildImports(msg) {
    const imports = super.buildImports(msg);
    const poll = imports[SIGNAL_POLL_MODULE];
    if (poll && SIGNAL_POLL_IMPORT in poll) poll[SIGNAL_POLL_IMPORT] = new WebAssembly.Suspending(() => this.signalPollUni());
    return imports;
  }

  /** ProcessRuntime.wrap, with the import able to suspend. */
  wrap(name, impl, results) {
    const rt = this;
    const host = this.uni;
    const hasResult = results.length > 0;
    const wantBig = results[0] === VAL_I64;
    const restartable = RESTARTABLE.has(name);
    const special = SPECIAL[name];
    const out = (r) => {
      if (!hasResult) return undefined;
      if (typeof r !== 'number' || r !== r) r = -E.NOSYS;
      return wantBig ? BigInt(Math.trunc(r)) : r | 0;
    };
    /** One run of the adapter: its result, or PENDING. */
    const attempt = (args) => {
      rt.sys.leaving = false;
      try {
        return impl.apply(null, args);
      } catch (e) {
        if (e === uncatchable() && unwound(e) === PENDING) return PENDING;
        if (DEBUG) console.error(`[uni] ${rt.tid} ${name}: threw`, e === uncatchable() ? unwound(e) : e);
        throw rt.thrown(e);
      }
    };
    /** The rest of the import once it has to wait: for an answer (`r` is PENDING), or for signal handlers. */
    const finish = async (args, r) => {
      const sys = rt.sys;
      for (;;) {
        if (special) {
          r = await special(rt, ...args);
        } else {
          while (r === PENDING) {
            if (DEBUG) console.error(`[uni] ${rt.tid} ${name}: waits (call ${sys.log.length + 1} of this import)`);
            const v = await sys.resume();
            sys.log.push(v);
            host.stats.replays++;
            rt.mem.refresh();
            sys.cursor = 0;
            r = attempt(args);
            if (DEBUG) console.error(`[uni] ${rt.tid} ${name}: ran again ->`, r === PENDING ? 'waits again' : r);
          }
        }
        if (rt.unwinding) break;
        if (sys.signalPending() || rt.pollMuted) {
          const restart = await rt.deliverSignalsUni();
          if (r === -E.INTR && restart && restartable) {
            rt.mem.refresh();
            sys.begin();
            r = special ? PENDING : attempt(args);
            continue;
          }
        }
        break;
      }
      // Back to the program: with what other threads loaded meanwhile (dl.ts).
      if (rt.dl !== null && !rt.unwinding) rt.guard(() => rt.dl.check());
      if (host.due()) await host.turn();
      return out(r);
    };
    return new WebAssembly.Suspending(function (...args) {
      rt.mem.refresh();
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (typeof a === 'bigint') args[i] = Number(a);
      }
      const sys = rt.sys;
      sys.begin();
      if (special) return finish(args, PENDING);
      const r = attempt(args);
      if (r === PENDING) return finish(args, r);
      if (rt.unwinding) return out(r);
      if (sys.signalPending() || rt.pollMuted) return finish(args, r);
      if (rt.dl !== null) rt.guard(() => rt.dl.check());
      if (host.due()) return host.turn().then(() => out(r));
      return out(r);
    });
  }

  /** ProcessRuntime.deliverSignals, with the handlers on stacks of their own: they may wait in the kernel. */
  async deliverSignalsUni() {
    this.pollMuted = false;
    let ran = false;
    let restart = true;
    for (;;) {
      const r = await this.sys.callAsync(K.sig_take);
      if (typeof r === 'number' || r === null || typeof r !== 'object') break;
      const s = r;
      ran = true;
      if (!s.restart) restart = false;
      this.dl?.check();
      const fn = this.table ? this.table.get(s.handler) : null;
      if (!fn) this.guard(() => { throw new RuntimeFault(`signal ${s.signo}: handler ${s.handler} is not a function`); });
      if (this.sigScratch === 0) this.sigScratch = this.guard(() => this.mmap(4096));
      const info = this.sigScratch;
      this.mem.refresh();
      this.mem.zero(info, 1024);
      this.mem.setI32(info, s.signo);
      this.signalDepth++;
      this.uni.stats.stacks++;
      await WebAssembly.promising(fn)(s.signo, info, info + 256);
      this.signalDepth--;
      if (this.asy && this.asy.get_state() !== ASYNCIFY_NORMAL) {
        throw new RuntimeFault('a signal handler tried to suspend the stack (fork/setjmp)');
      }
      await this.sys.callAsync(K.sig_done, s.oldMask);
      this.mem.refresh();
    }
    return ran && restart;
  }

  /**
   * The signal_poll import: a loop header found the thread's signal word set, or (images prepared with fuel.mjs)
   * its count of iterations run out. Signals are taken as ProcessRuntime.signalPoll takes them; a thread whose
   * slice is over lets the event loop's tasks and the other stacks in.
   */
  signalPollUni() {
    this.mem.refresh();
    const host = this.uni;
    host.stats.polls++;
    const fuel = this.fuelGlobal;
    if (fuel) {
      // A count of loop turns is a poor clock (a turn can be one addition or a page of code): the allowance follows
      // what the last one took, so that the clock is looked at every POLL_MS or so.
      const now = performance.now();
      const took = now - this.polledAt;
      this.polledAt = now;
      if (took > 2 * POLL_MS) this.allowance = Math.max(64, this.allowance >> 1);
      else if (took < POLL_MS / 2) this.allowance = Math.min(1 << 22, this.allowance << 1);
      fuel.value = this.allowance;
    }
    if (!(this.started && !(this.asy && this.asy.get_state() !== ASYNCIFY_NORMAL))) {
      if (this.signalWord) Atomics.store(this.mem.u8, this.signalWord, 0);
      this.pollMuted = true;
      return undefined;
    }
    const pending = this.sys.signalPending() || (this.signalWord !== 0 && Atomics.load(this.mem.u8, this.signalWord) !== 0);
    const over = fuel !== null && performance.now() - host.sliceStart > SLICE_MS;
    if (!pending && !over) return undefined;
    return this.pollSlow(pending, over);
  }

  async pollSlow(pending, over) {
    if (over) {
      // Not in the program's code while others run: the kernel may then take the thread for quiet (channel.ts).
      this.sys.enterWait();
      try {
        await this.uni.turn();
      } finally {
        this.sys.leaveWait();
      }
      // Back from a wait: the kernel counts on this thread taking what others loaded meanwhile (kernel/dl.ts).
      this.guard(() => this.dl?.check());
    }
    if (pending || this.sys.signalPending() || (this.signalWord !== 0 && Atomics.load(this.mem.u8, this.signalWord) !== 0)) {
      this.dl?.check();
      await this.deliverSignalsUni();
    }
  }

  /** ProcessRuntime.run, with the entry on a stack of its own. */
  async runUni() {
    for (;;) {
      try {
        const entry = this.entry;
        this.uni.stats.stacks++;
        if (entry.kind === 'start') {
          await WebAssembly.promising(this.exports._start)();
        } else {
          const fn = this.table ? this.table.get(entry.fn) : null;
          if (!fn) throw new RuntimeFault(`thread entry ${entry.fn} is not a function`);
          await WebAssembly.promising(fn)(this.tid, entry.arg);
        }
      } catch (thrown) {
        const err = thrown === uncatchable() ? this.reason : thrown;
        // LongjmpUnwind and ExecUnwind are the runtime's own classes: told by their shape.
        if (err && typeof err.id === 'number' && typeof err.value === 'number') {
          this.guard(() => this.resumeAtSetjmp(err));
          continue;
        }
        if (err && err.kind === 'exec') return 'exec';
        if (err instanceof WebAssembly.Exception) await this.uncaughtUni(err);
        throw thrown;
      }
      const asy = this.asy;
      if (asy && asy.get_state() === ASYNCIFY_UNWINDING) {
        asy.stop_unwind();
        this.unwinding = false;
        const pending = this.pending;
        this.pending = null;
        if (!pending) throw new RuntimeFault('asyncify unwound without a pending operation');
        if (pending.kind === 'fork') {
          this.resumeValue = await this.sys.callAsync(K.fork, this.captureForkState());
        } else {
          this.guard(() => this.saveJmp(pending.env, pending.saveMask));
          this.resumeValue = 0;
        }
        this.mem.refresh();
        asy.start_rewind(this.asyData);
        continue;
      }
      return 'done';
    }
  }

  /** ProcessRuntime.uncaught: std::terminate() says what was thrown and aborts, on a stack of its own (it writes). */
  async uncaughtUni(e) {
    const abis = [this.exports, ...(this.dl?.libraryExports() ?? [])].filter((ex) => typeof ex.__cxa_begin_catch === 'function');
    const tag = abis.map((ex) => ex.__cpp_exception).find((t) => t instanceof WebAssembly.Tag && e.is(t));
    const terminate = abis.find((ex) => typeof ex._ZSt9terminatev === 'function')?._ZSt9terminatev;
    if (tag && terminate) {
      const thrown = e.getArg(tag, 0);
      for (const ex of abis) ex.__cxa_begin_catch(thrown);
      this.uni.stats.stacks++;
      await WebAssembly.promising(terminate)();
    }
    await this.sys.callAsync(K.write, 2, new TextEncoder().encode('terminating: a WebAssembly exception (a C++ exception?) that nothing caught\n'));
    await this.sys.callAsync(K.kill, this.pid, A.SIG.ABRT);
    throw new RuntimeFault('abort() returned');
  }
}

// --- the adapters that wait without the kernel ---------------------------------

const monotonic = (rt) => hostNow() - rt.bootTime;

async function sleepUntil(rt, deadline) {
  for (;;) {
    const left = deadline - monotonic(rt);
    if (left <= 0) return 0;
    if (await rt.sys.sleepAsync(left)) return Math.max(0, deadline - monotonic(rt));
  }
}

async function clockNow(rt, clk) {
  switch (clk) {
    case A.CLOCK_REALTIME:
    case A.CLOCK_REALTIME_COARSE:
      return rt.sys.realtime.now();
    case A.CLOCK_MONOTONIC:
    case A.CLOCK_MONOTONIC_RAW:
    case A.CLOCK_MONOTONIC_COARSE:
    case A.CLOCK_BOOTTIME:
      return monotonic(rt);
    case A.CLOCK_PROCESS_CPUTIME_ID:
    case A.CLOCK_THREAD_CPUTIME_ID: {
      const r = await rt.sys.callAsync(K.getrusage, clk === A.CLOCK_THREAD_CPUTIME_ID ? A.RUSAGE_THREAD : A.RUSAGE_SELF);
      return typeof r === 'number' ? 0 : r.utime + r.stime;
    }
    default:
      return null;
  }
}

const SPECIAL = {
  async SYS_nanosleep(rt, req, rem) {
    const mem = rt.mem;
    const ms = S.readTimespec(mem, req >>> 0);
    if (ms < 0) return -E.INVAL;
    const left = await sleepUntil(rt, monotonic(rt) + ms);
    if (left > 0 || rt.sys.signalPending()) {
      mem.refresh();
      if (rem >>> 0 !== 0) S.writeTimespec(mem, rem >>> 0, left);
      return -E.INTR;
    }
    return 0;
  },

  async SYS_clock_nanosleep(rt, clk, flags, req, rem) {
    const mem = rt.mem;
    const base = await clockNow(rt, clk);
    if (base === null) return -E.INVAL;
    const ms = S.readTimespec(mem, req >>> 0);
    const deadline = flags & A.TIMER_ABSTIME ? monotonic(rt) + (ms - base) : monotonic(rt) + ms;
    const left = await sleepUntil(rt, deadline);
    if (left > 0 || rt.sys.signalPending()) {
      mem.refresh();
      if (rem >>> 0 !== 0 && !(flags & A.TIMER_ABSTIME)) S.writeTimespec(mem, rem >>> 0, left);
      return -E.INTR;
    }
    return 0;
  },

  /** futex(): the waiters are stacks of this thread, kept here; nobody sleeps in Atomics.wait. */
  async SYS_futex(rt, uaddr, op, val, timeout, _uaddr2, val3) {
    const mem = rt.mem;
    const sys = rt.sys;
    const host = rt.uni;
    uaddr >>>= 0;
    const cmd = op & ~(A.FUTEX_PRIVATE | A.FUTEX_CLOCK_REALTIME);
    const index = uaddr >>> 2;
    switch (cmd) {
      case A.FUTEX_WAIT:
      case A.FUTEX_WAIT_BITSET: {
        let deadline = Infinity;
        if (timeout >>> 0 !== 0) {
          const ms = S.readTimespec(mem, timeout >>> 0);
          if (cmd === A.FUTEX_WAIT) deadline = monotonic(rt) + ms;
          else deadline = op & A.FUTEX_CLOCK_REALTIME ? monotonic(rt) + (ms - sys.realtime.now()) : ms;
        }
        if (sys.signalPending()) return -E.INTR;
        if (deadline - monotonic(rt) <= 0) return -E.TIMEDOUT;
        if (Atomics.load(mem.i32, index) !== val | 0) return -E.AGAIN;
        const waiter = { memory: mem.memory, addr: uaddr, sys, woken: false };
        host.futexes.add(waiter);
        sys.enterWait();
        try {
          for (;;) {
            const left = deadline - monotonic(rt);
            if (left <= 0) return -E.TIMEDOUT;
            await sys.park(left);
            if (waiter.woken) return 0;
            if (Atomics.load(sys.hdr, CH_STATE) !== ST_WAITING) return 0;
            if (sys.signalPending()) return -E.INTR;
          }
        } finally {
          host.futexes.delete(waiter);
          sys.leaveWait();
        }
      }
      case A.FUTEX_WAKE:
      case A.FUTEX_WAKE_BITSET:
        return host.wake(mem.memory, uaddr, val >>> 0 > 0x7fffffff ? Infinity : val);
      case A.FUTEX_REQUEUE:
      case A.FUTEX_CMP_REQUEUE:
        if (cmd === A.FUTEX_CMP_REQUEUE && mem.i32[index] !== val3) return -E.AGAIN;
        return host.wake(mem.memory, uaddr, Infinity);
      default:
        return -E.NOSYS;
    }
  },
};

/** What the kernel takes for a process worker: runs its threads' images in this thread, one after another. */
export class UniWorker {
  constructor(host) {
    this.host = host;
    this.onmessage = null;
    this.onerror = null;
    this.queue = [];
    this.running = false;
    this.terminated = false;
    this.rt = null;
    this.go = null;
    this.received = 0;
    queueMicrotask(() => this.post({ type: 'ready', held: [], received: 0 }));
  }

  post(message) {
    if (!this.terminated) this.onmessage?.(message);
  }

  postMessage(message) {
    if (message.type === 'go') {
      const go = this.go;
      this.go = null;
      go?.();
      return;
    }
    if (message.type === 'relay') return;
    this.queue.push(message);
    if (!this.running) queueMicrotask(() => void this.pump());
  }

  terminate() {
    this.terminated = true;
    this.go?.();
    this.rt?.sys?.wake();
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0 && !this.terminated) await this.runImage(this.queue.shift());
    } finally {
      this.running = false;
    }
  }

  async runImage(msg) {
    if (msg.memoryId !== undefined) this.received++;
    if (msg.type === 'exec' && !this.rt) return;
    if (msg.script !== undefined) {
      this.post({ type: 'trap', message: 'a JavaScript executable cannot run on the kernel thread: its code blocks in Atomics.wait' });
      return;
    }
    if (msg.type !== 'exec' || !this.rt) this.rt = new UniRuntime((m) => this.post(m), this.host.kernel.platform.cpuCount, this.host);
    const rt = this.rt;
    try {
      const task = this.host.kernel.tasks.get(msg.tid);
      if (!task) return;
      rt.loadUni(msg, task);
      this.post({ type: msg.type === 'exec' || msg.type === 'fork' ? 'instantiated' : 'started' });
      if (msg.type === 'fork') {
        await new Promise((resolve) => (this.go = resolve));
        if (this.terminated) return;
        rt.guard(() => rt.resumeAsForkChild(msg.forkState));
      }
      const outcome = await rt.runUni();
      if (outcome === 'done') {
        // The entry point returned without calling exit.
        if (msg.type === 'thread') rt.guard(() => rt.exitThread(0));
        else rt.guard(() => rt.exit(0));
      }
      // 'exec': the next message carries the new image.
    } catch (thrown) {
      const err = thrown === uncatchable() ? rt.reason : thrown;
      if (!(err instanceof ThreadReleased)) {
        if (globalThis.process?.env?.UNI_DEBUG) console.error('[uni] trap', msg.type, msg.tid, 'thrown:', thrown, 'reason:', rt.reason, 'global:', unwound(thrown));
        this.post({ type: 'trap', message: String(err?.message ?? err), stack: err?.stack });
        return;
      }
      // The process is gone: if the kernel keeps this worker for another, say it is free.
      this.rt = null;
      this.go = null;
      if (!this.terminated) this.post({ type: 'ready', held: [], received: this.received });
    }
  }
}

/**
 * The kernel writes whatever may block as an async function: a pipe's read and write return a promise also when
 * the bytes or the room are there. A thread on a worker of its own waits for the kernel either way; here every
 * promise is a suspension and some turns of the microtask queue. With UNI_PIPES unset or 1, a read or write of a
 * pipe that can be done at once is (the first turn of PipeEnd's own loops, nothing else).
 */
let pipesPatched = false;
function patchPipes() {
  if (pipesPatched || globalThis.process?.env?.UNI_PIPES === '0') return;
  pipesPatched = true;
  const { read, write } = PipeEnd.prototype;
  PipeEnd.prototype.read = function (task, len) {
    const pipe = this.pipe;
    if (this.canRead && len > 0 && pipe.available > 0) {
      const data = pipe.take(len);
      pipe.writeWait.wake();
      return data;
    }
    return read.call(this, task, len);
  };
  PipeEnd.prototype.write = function (task, data) {
    const pipe = this.pipe;
    const total = data.byteLength;
    if (this.canWrite && total > 0 && pipe.readers > 0 && pipe.space >= total) {
      pipe.put(data);
      pipe.readWait.wake();
      return total;
    }
    return write.call(this, task, data);
  };
}

/** Has `kernel` (not started yet, or with no process yet) run its processes in this thread. */
export function attachUni(kernel) {
  patchPipes();
  const host = new UniHost(kernel);
  kernel.platform.createProcessWorker = () => new UniWorker(host);
  kernel.uni = host;
  return host;
}
