// SIG_IGN spelled the Linux way. Linux's SIG_IGN is 1; WALI's is -2 because
// 1 can be a function-table index. Code that uses Linux's value (Rust's libc
// crate does on wasm32-wali-linux-musl, and std ignores SIGPIPE with it at
// startup) means "ignore" when there is no function at index 1. This program
// takes no function's address, so its table has none (signals.c checks the
// other case: a handler at index 1 still runs).
#include "wali.h"

int app_main(int argc, char **argv) {
  struct ksigaction sa, old;
  memset(&sa, 0, sizeof sa);
  sa.handler = 1;
  CHECK(sys_rt_sigaction(SIGPIPE, &sa, NULL, 8) == 0);

  // A write to a pipe nobody reads fails with EPIPE instead of killing.
  int fds[2];
  CHECK(sys_pipe(fds) == 0);
  CHECK(sys_close(fds[0]) == 0);
  CHECK(sys_write(fds[1], "x", 1) == -EPIPE);

  // SIGPIPE sent with kill is discarded too.
  CHECK(sys_kill((int)sys_getpid(), SIGPIPE) == 0);

  // The disposition reads back as WALI's SIG_IGN.
  memset(&old, 0, sizeof old);
  CHECK(sys_rt_sigaction(SIGPIPE, NULL, &old, 8) == 0);
  CHECK(old.handler == (u32)SIG_IGN);

  print("sigign ok\n");
  return 0;
}
