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

import { MAP_ANONYMOUS, MAP_PRIVATE, PAGE_SIZE, PROT_READ, PROT_WRITE } from '../shared/abi.ts';
import type { Mm } from './mm.ts';
import type { Task } from './task.ts';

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
