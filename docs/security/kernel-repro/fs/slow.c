// slow: how long one path lookup can keep the kernel busy (symlink targets of ~120 KiB, expanded 40 times).
#include "wali.h"

static i64 now_ms(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000 + ts.nsec / 1000000;
}

int app_main(int argc, char **argv) {
  usize reps = 60000;
  if (argc >= 2) {
    reps = 0;
    for (const char *s = argv[1]; *s; s++) reps = reps * 10 + (usize)(*s - '0');
  }
  // Target: "a/" then "./" repeated: every expansion of `a` puts the whole target in front of what is left.
  usize len = 2 + 2 * reps;
  char *t = alloc(len + 1);
  t[0] = 'a';
  t[1] = '/';
  for (usize i = 0; i < reps; i++) t[2 + 2 * i] = '.', t[3 + 2 * i] = '/';
  t[len] = 0;
  sys_mkdir("/tmp/slow", 0755);
  sys_unlink("/tmp/slow/a");
  print("symlink(%u bytes)=%l\n", (unsigned)len, sys_symlink(t, "/tmp/slow/a"));
  struct kstat st;
  for (int i = 0; i < 3; i++) {
    i64 t0 = now_ms();
    i64 r = sys_stat("/tmp/slow/a/x", &st);
    print("stat -> %l in %l ms\n", r, now_ms() - t0);
  }
  return 0;
}
