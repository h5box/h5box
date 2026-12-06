// WASI's clockid (wasi_types.h): `import * as CLOCK`, a module of constants as errno.ts says.

export const REALTIME = 0, MONOTONIC = 1, PROCESS_CPUTIME_ID = 2, THREAD_CPUTIME_ID = 3;
