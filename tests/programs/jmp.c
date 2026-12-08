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

// Writes over the stack below the caller, as the next call at that depth does.
__attribute__((noinline)) static void clobber(void) {
  volatile char pad[1024];
  for (int k = 0; k < (int)sizeof pad; k++) pad[k] = (char)k;
}

static i64 map_page(void) {
  return sys_mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
}

// Saves the global buffer by value, uses it for a jump of its own, restores
// it and jumps through it: bash does this with its top-level buffer around
// every nested evaluation. The restored copy must lead back to the setjmp()
// that filled it, not to the last setjmp() on that buffer.
__attribute__((noinline)) static void nested_eval(void) {
  jmp_buf saved;
  memcpy(saved, env, sizeof env);
  volatile int inner = 0;
  int r = setjmp(env);
  if (r == 0) longjmp(env, 1);
  inner = r;
  memcpy(env, saved, sizeof env);
  longjmp(env, 30 + inner);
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

  // The same, with other calls writing over that jmp_buf in between, as BusyBox ash does with the one it fills
  // for every builtin: the runtime keeps one saved stack for it, not one per call (they took memory and made
  // every setjmp() slower, so a shell loop slowed down with the square of its length).
  i64 before = map_page();
  total = 0;
  for (int k = 0; k < 2000; k++) {
    total += protected_call(k & 1);
    clobber();
  }
  CHECK(total == 1000 * 100 + 1000 * 20);
  i64 grown = map_page() - before;
  CHECK(before > 0 && grown > -3 * 65536 && grown < 3 * 65536);

  // Nested: jump to an outer buffer past an inner one.
  r = setjmp(outer);
  if (r == 0) {
    if (setjmp(env) == 0) longjmp(outer, 3);
    CHECK(0);
  }
  CHECK(r == 3);

  // A jmp_buf copied away and back keeps pointing at its own setjmp().
  for (int k = 0; k < 3; k++) {
    r = setjmp(env);
    if (r == 0) {
      nested_eval();
      CHECK(0);
    }
    CHECK(r == 31);
  }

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
