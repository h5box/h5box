// How a thread made by thread_create ended, as its descriptor reads it
// (kernel/sys/spawn.ts; the Node.js runtime's worker_threads).

/** It exited, or thread_kill ended it. */
export const THREAD_ENDED = 1;
/** Its worker failed. */
export const THREAD_CRASHED = 2;
/** It reached its heap limit. */
export const THREAD_OUT_OF_MEMORY = 3;
