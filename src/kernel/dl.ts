// The libraries processes have loaded with dlopen() (docs/dynamic-loading.md;
// the loader itself runs in each process worker: runtime/dl.ts).
//
// Content: when a thread loads a library, the kernel takes the file's content
// as it is then (dl_open) and keeps it while a process has it loaded; the
// thread reads it from here (dl_read), compiles it and posts the module back
// ('dl-module'). New threads and forked children get the module with their
// StartMessage, and threads that catch up read the same content: what
// happens to the file afterwards (changed, removed, replaced by pip) does not
// reach a process that has it loaded, while a new dlopen() gets the file as
// it is then. A process's libraries go at execve() and exit. Content and
// modules that no process holds stay for a while (MAX_SPARE_*), so that the
// next process that loads the same unchanged file need not compile it: every
// image that can load libraries gets all modules the kernel has.
//
// Threads: dlopen() returns only once every other thread of the process has
// the new libraries or will load them before it runs any more of the program
// (dl_sync). A thread in a kernel call, or in a wait the runtime makes itself
// (futex), checks on its way back; any other is in the program, and the
// kernel sets its signal word so that it calls in at its next loop header
// (as for a signal); it counts once it has made a call since. No per-thread
// slot in the process's memory, so no limit on the number of threads. A
// thread that has not called within SYNC_MS (it waits with the WebAssembly
// wait instruction, or the host does not schedule it) is let be, logged, and
// keeps its signal word set until it calls.
//
// The content and the compiled modules are the kernel's and the engine's
// memory, not counted against the process (as its program's module is not);
// a library's data and thread-local blocks come from mmap() and are.

import { ST_IDLE } from '../shared/channel.ts';
import { E, KError } from '../shared/errno.ts';
import { parseWasm } from '../wasm/module.ts';
import type { Inode } from './fs/inode.ts';
import type { DlModule } from './platform.ts';
import type { Process, Task } from './task.ts';

/** The export by which a program that can load libraries shows its registry (wali-musl-dlopen.patch). */
export const DL_REGISTRY = '__h5box_dl_registry';
/** The largest library file. */
export const MAX_LIBRARY_FILE = 256 << 20;
/** How long dlopen() waits for the other threads of its process (ms). */
export const SYNC_MS = 2000;
/** Content no process holds, kept for the next one: at most this many, and bytes. */
const MAX_SPARE = 64;
const MAX_SPARE_BYTES = 64 << 20;

interface Content {
  id: number;
  bytes: Uint8Array;
  /** The file as it was when read: another file, or this one changed since, is other content. */
  inode: WeakRef<Inode>;
  mtime: number;
  ctime: number;
  /** Declares exception tags: workers that ran it are not reused (workerpool.ts). */
  exceptions: boolean;
  module: DlModule | null;
  /** Processes holding it. */
  holders: number;
  /** dl_sync calls waiting for its module. */
  waiting: (() => void)[];
}

export interface LibrariesHost {
  log(level: 'warn', message: string): void;
  /** Sets the signal word of a thread as it should be (Kernel.updatePollWord, which asks poked()). */
  settle(task: Task): void;
  /** Lets other work run: a new macrotask. */
  yieldMacrotask(): Promise<void>;
}

export class Libraries {
  private readonly host: LibrariesHost;
  private nextId = 1;
  private readonly byInode = new WeakMap<Inode, Content>();
  private readonly byId = new Map<number, Content>();
  private readonly held = new WeakMap<Process, Set<Content>>();
  /** Content nobody holds, the oldest first. */
  private spare: Content[] = [];
  /** Threads asked to call in (dl_sync): the number of calls they had made then. */
  private readonly pokes = new WeakMap<Task, number>();

  constructor(host: LibrariesHost) {
    this.host = host;
  }

  /** dl_open: holds for `proc` the content of `inode` (a regular file the caller has open). Returns [id, size]. */
  async open(proc: Process, inode: Inode): Promise<[number, number]> {
    if (!inode.isRegular) throw new KError(E.ACCES);
    const pending = inode.load();
    if (pending) await pending;
    let c = this.byInode.get(inode);
    if (!c || c.mtime !== inode.mtime || c.ctime !== inode.ctime || c.bytes.length !== inode.size) {
      const { mtime, ctime, size } = inode;
      if (size > MAX_LIBRARY_FILE) throw new KError(E.FBIG);
      const read = inode.readAsync(0, size);
      const bytes = (read instanceof Promise ? await read : read).slice();
      if (bytes.length !== size) throw new KError(E.IO);
      let exceptions = false;
      try {
        exceptions = parseWasm(bytes).exceptions;
      } catch {
        // Not a module: the loader says so.
      }
      c = { id: this.nextId++, bytes, inode: new WeakRef(inode), mtime, ctime, exceptions, module: null, holders: 0, waiting: [] };
      this.byInode.set(inode, c);
      this.byId.set(c.id, c);
    }
    this.hold(proc, c);
    return [c.id, c.bytes.length];
  }

  /** dl_read: part of content `proc` holds. */
  read(proc: Process, id: number, offset: number, len: number): Uint8Array {
    const c = this.heldBy(proc, id);
    if (offset < 0 || len < 0 || offset > c.bytes.length) throw new KError(E.INVAL);
    return c.bytes.slice(offset, offset + len);
  }

  /** dl_drop: `proc` no longer holds `id` (a dlopen() that failed). */
  drop(proc: Process, id: number): void {
    const set = this.held.get(proc);
    const c = this.byId.get(id);
    if (!set || !c || !set.delete(c)) throw new KError(E.INVAL);
    this.unhold(c);
  }

  /** A worker compiled content: the first module for it is kept. */
  received(m: DlModule): void {
    const c = this.byId.get(m.id);
    if (!c || c.module) return;
    c.module = m;
    for (const wake of c.waiting.splice(0)) wake();
  }

  /** What a new image or thread of `proc` gets (StartMessage.dl): every module the kernel has. */
  modules(): DlModule[] {
    const out: DlModule[] = [];
    for (const c of this.byId.values()) if (c.module) out.push(c.module);
    return out;
  }

  /** Whether a library `proc` holds declares exception tags (its threads' workers are not reused). */
  exceptions(proc: Process): boolean {
    const set = this.held.get(proc);
    if (set) for (const c of set) if (c.exceptions) return true;
    return false;
  }

  /** fork(): the child holds what the parent holds. */
  fork(parent: Process, child: Process): void {
    const set = this.held.get(parent);
    if (set) for (const c of set) this.hold(child, c);
  }

  /** execve() and exit: the process's libraries are gone. */
  release(proc: Process): void {
    const set = this.held.get(proc);
    if (!set) return;
    this.held.delete(proc);
    for (const c of set) this.unhold(c);
  }

  /** Whether the kernel has asked `task` to call in and it has not since (Kernel.updatePollWord). */
  poked(task: Task): boolean {
    const n = this.pokes.get(task);
    if (n === undefined) return false;
    if (n === task.calls) return true;
    this.pokes.delete(task);
    return false;
  }

  /**
   * dl_sync: the calling thread committed new libraries. Waits until the
   * kernel has the modules it compiled (`compiled`, posted before the call),
   * then until every other thread of its process is in a kernel call or a
   * wait of its own, or has made a call since (see the head of this file).
   * Returns how many threads did not within SYNC_MS.
   */
  async sync(task: Task, compiled: number[]): Promise<number> {
    const deadline = performance.now() + SYNC_MS;
    for (const id of compiled) {
      const c = this.byId.get(id);
      if (!c || c.module) continue;
      await Promise.race([new Promise<void>((resolve) => c.waiting.push(resolve)), this.until(deadline)]);
    }
    const others = [...task.proc.threads.values()].filter((t) => t !== task && !t.exited);
    const calls = new Map<Task, number>();
    for (const t of others) if (t.server?.state() === ST_IDLE) calls.set(t, t.calls);
    if (calls.size === 0) return 0;
    for (const [t, n] of calls) {
      this.pokes.set(t, n);
      this.host.settle(t);
    }
    for (let spins = 0; calls.size > 0 && performance.now() < deadline; spins++) {
      // Most threads call in within microseconds; past that, look every millisecond.
      await (spins < 64 ? this.host.yieldMacrotask() : this.until(performance.now() + 1));
      for (const [t, n] of calls) {
        if (t.exited || t.calls !== n || t.server?.state() !== ST_IDLE) calls.delete(t);
        else this.host.settle(t); // the word may have been reset meanwhile (a signal came and went)
      }
    }
    for (const t of others) if (!t.exited) this.host.settle(t);
    if (calls.size > 0) {
      const tids = [...calls.keys()].map((t) => t.tid).join(', ');
      this.host.log(
        'warn',
        `dlopen in ${task.tid}: thread(s) ${tids} did not call in within ${SYNC_MS} ms; they load the new libraries at their next call or loop`,
      );
    }
    return calls.size;
  }

  private until(at: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, at - performance.now())));
  }

  private heldBy(proc: Process, id: number): Content {
    const c = this.byId.get(id);
    if (!c || !this.held.get(proc)?.has(c)) throw new KError(E.INVAL);
    return c;
  }

  private hold(proc: Process, c: Content): void {
    let set = this.held.get(proc);
    if (!set) this.held.set(proc, (set = new Set()));
    if (set.has(c)) return;
    set.add(c);
    if (c.holders++ === 0) this.spare = this.spare.filter((s) => s !== c);
  }

  private unhold(c: Content): void {
    if (--c.holders > 0) return;
    this.spare.push(c);
    let bytes = 0;
    for (const s of this.spare) bytes += s.bytes.length;
    while (this.spare.length > MAX_SPARE || (bytes > MAX_SPARE_BYTES && this.spare.length > 0)) {
      const old = this.spare.shift()!;
      bytes -= old.bytes.length;
      this.byId.delete(old.id);
      const inode = old.inode.deref();
      if (inode && this.byInode.get(inode) === old) this.byInode.delete(inode);
    }
  }
}
