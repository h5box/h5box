// setjmp / longjmp, including across deep call stacks and combined with fork.
#include "wali.h"

static jmp_buf env;
static jmp_buf outer;

__attribute__((noinline)) static void deep(int n) {
  volatile char pad[64];
  pad[0] = (char)n;
  if (n == 0) longjmp(env, 7);
  deep(n - 1);
  pad[1] = 0;
}

__attribute__((noinline)) static int protected_call(int fail) {
  jmp_buf local;
  volatile int stage = 1;
  if (setjmp(local) == 0) {
    stage = 2;
    if (fail) longjmp(local, 5);
    return 100;
  }
  return stage * 10;
}

int app_main(int argc, char **argv) {
  volatile int count = 0;

  int r = setjmp(env);
  if (r == 0) {
    count++;
    deep(20);
    CHECK(0);
  }
  CHECK(r == 7);
  CHECK(count == 1);
  print("longjmp returned %d\n", r);

  // longjmp(env, 0) makes setjmp return 1; a jmp_buf can be reused.
  volatile int i = 0;
  r = setjmp(env);
  if (i == 0) {
    i = 1;
    longjmp(env, 0);
  }
  CHECK(r == 1);
  r = setjmp(env);
  if (i < 4) {
    i++;
    longjmp(env, i);
  }
  CHECK(r == 4 && i == 4);

  // A jmp_buf in a frame that returns normally, used many times.
  int total = 0;
  for (int k = 0; k < 50; k++) total += protected_call(k & 1);
  CHECK(total == 25 * 100 + 25 * 20);

  // Nested: jump to an outer buffer past an inner one.
  r = setjmp(outer);
  if (r == 0) {
    if (setjmp(env) == 0) longjmp(outer, 3);
    CHECK(0);
  }
  CHECK(r == 3);

  // A forked child can jump to a buffer the parent set before the fork.
  r = setjmp(env);
  if (r == 0) {
    int pid = (int)sys_fork();
    CHECK(pid >= 0);
    if (pid == 0) longjmp(env, 11);
    int st = 0;
    CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
    CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 21);
  } else {
    CHECK(r == 11);
    exit(21);
  }

  print("jmp ok\n");
  return 0;
}
