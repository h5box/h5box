// Signal poll words: how a thread that makes no system calls learns that it
// has to enter the kernel.
//
// tools/prepare-wasm.mjs adds a check at every loop header of a program: an
// atomic load of the first byte of the thread's word and, only if it is
// non-zero, a call to the runtime's signal_poll import, which takes the
// signals the usual way (sig_take: handlers, default actions, stopping until
// SIGCONT). The word is in the process's own linear memory, in a page the
// kernel maps for the purpose when an image with the check starts; every
// thread of the process has its own word, whose address reaches the instance
// as an imported immutable global (StartMessage.signalWord). The kernel keeps
// each word at 1 while its thread has a deliverable signal pending or its
// process is stopped, and at 0 otherwise (Kernel.updatePollWord). The runtime
// clears its own word only while it cannot take signals, and then takes them
// at the next import, whose sig_take has the word set again.
//
// A forked child copies the parent's memory, pages included; execve gets a
// new memory (fresh or wiped by the MemoryPool) and new pages. Images
// without the check get no page and no word.
//
// The words also bring threads in after the kernel has grown their memory
// (growthSeen below).

import { MAP_ANONYMOUS, MAP_PRIVATE, PAGE_SIZE, PROT_READ, PROT_WRITE } from '../shared/abi.ts';
import { ST_IDLE } from '../shared/channel.ts';
import type { Mm } from './mm.ts';
import type { Process, Task } from './task.ts';

const WORDS_PER_PAGE = PAGE_SIZE / 4;

/** Pages holding poll words, per address space. */
const pagesOf = new WeakMap<Mm, number[]>();

/** fork(): the child's copy of the memory has the parent's pages at the same addresses. */
export function inheritPollPages(parent: Mm, child: Mm): void {
  const pages = pagesOf.get(parent);
  if (pages) pagesOf.set(child, [...pages]);
}

/**
 * Picks the word of `task` in its process's current image: the first one no
 * other thread of the process uses. Sets and returns `task.pollWord`, 0 if
 * the image has no check.
 */
export function assignPollWord(task: Task): number {
  const proc = task.proc;
  const mm = proc.mm;
  task.pollWord = 0;
  if (!mm || !proc.image?.descriptor.signalPoll) return 0;
  let pages = pagesOf.get(mm);
  if (!pages) pagesOf.set(mm, (pages = []));
  const taken = new Set<number>();
  for (const t of proc.threads.values()) if (t !== task) taken.add(t.pollWord);
  for (let i = 0; ; i++) {
    const page = Math.floor(i / WORDS_PER_PAGE);
    if (page === pages.length) {
      pages.push(mm.mmap(0, PAGE_SIZE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, null, 0));
    }
    const addr = pages[page] + (i % WORDS_PER_PAGE) * 4;
    if (!taken.has(addr)) return (task.pollWord = addr);
  }
}

/** Sets or clears the word of `task`; its next loop header sees the change. */
export function setPollWord(task: Task, on: boolean): void {
  const memory = task.proc.memory;
  if (task.pollWord && memory) Atomics.store(new Uint8Array(memory.buffer), task.pollWord, on ? 1 : 0);
}

/** How long threads with the check get to come in after a grow, and threads without it to make a call of their own. */
const POLLED_MS = 100;
const UNPOLLED_MS = 1;

/**
 * Before a system call of a process returns, every thread of the process
 * has to have seen every grow of its memory. In V8 (Chromium, Node.js) a
 * thread's instance learns of a grow made in another thread (the kernel's) at
 * its next stack check, at a loop header or function entry, or when it calls
 * out of WebAssembly; until then an atomic read-modify-write in the new part
 * traps as out of bounds (and memory.copy, seen in new threads; plain loads
 * and stores do not). A thread spinning
 * on a word that another thread has just put in memory it got from mmap()
 * crashed so (ffmpeg's threads, about once a hundred runs; docs/architecture.md,
 * 浏览器差异). A call can hand out the new part (the thread that made it
 * passes the address on), including the part a grow during another thread's
 * call left over, so any call waits while a grow has not been seen.
 *
 * A thread in a system call or a local wait has seen it: it runs the
 * runtime's JavaScript on its way back. Each other thread gets its word set
 * and comes in at its next loop header (signal_poll, whose sig_take, or any
 * call it makes first, counts). A thread that has not come in within
 * POLLED_MS is let be: it is not running (not started yet: the runtime has
 * the engine tell its new instance the size, runtime/process.ts; or not
 * scheduled), and has passed a stack check by the time it uses an address
 * anyway, unless it was descheduled right before. Threads of an image
 * without the check cannot be asked: they get UNPOLLED_MS, by which a
 * running thread has passed a stack check.
 *
 * Returns null when nothing is to be waited for (in particular, for every
 * call of a process with one thread), else a promise of when the grows made
 * so far have been seen; `settle` puts a thread's word back as it should be.
 */
export function growthSeen(proc: Process, yieldMacrotask: () => Promise<void>, settle: (t: Task) => void): Promise<void> | null {
  const mm = proc.mm;
  if (!mm || mm.grownSeen === mm.grows) return null;
  if (mm.growthFence) return mm.growthFence;
  const grows = mm.grows;
  const running = [...proc.threads.values()].filter((t) => !t.exited && t.server?.state() === ST_IDLE);
  if (running.length === 0) {
    mm.grownSeen = grows;
    return null;
  }
  const fence = async (): Promise<void> => {
    const calls = new Map(running.map((t) => [t, t.calls]));
    for (const t of running) setPollWord(t, true);
    const limit = running[0].pollWord ? POLLED_MS : UNPOLLED_MS;
    for (const t0 = performance.now(); calls.size > 0 && performance.now() - t0 < limit; ) {
      await yieldMacrotask();
      for (const [t, n] of calls) if (t.exited || t.calls !== n || t.server?.state() !== ST_IDLE) calls.delete(t);
    }
    for (const t of running) if (!t.exited) settle(t);
    mm.grownSeen = grows;
    mm.growthFence = null;
  };
  return (mm.growthFence = fence());
}
