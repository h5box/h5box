// slow2: open(O_CREAT) through symlinks: each level resolves its target with a fresh budget of 40 links.
#include "wali.h"

static i64 now_ms(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000 + ts.nsec / 1000000;
}

static char *put(char *p, const char *s) {
  while (*s) *p++ = *s++;
  return p;
}

static char *putnum(char *p, int v) {
  char d[12];
  int n = 0;
  do d[n++] = (char)('0' + v % 10), v /= 10; while (v);
  while (n) *p++ = d[--n];
  return p;
}

int app_main(int argc, char **argv) {
  usize reps = 0;
  for (const char *s = argv[1]; *s; s++) reps = reps * 10 + (usize)(*s - '0');
  int chain = 38;
  sys_mkdir("/tmp/n", 0755);
  char *t = alloc(2 * reps + 64);
  char name[64];
  // c1 .. c38: each expands to the next one, then the dots; the last to "." and the dots.
  for (int i = 1; i <= chain; i++) {
    char *p = t;
    if (i < chain) p = putnum(put(p, "c"), i + 1);
    else p = put(p, ".");
    for (usize k = 0; k < reps; k++) p = put(p, "/.");
    *p = 0;
    *putnum(put(name, "/tmp/n/c"), i) = 0;
    sys_unlink(name);
    i64 r = sys_symlink(t, name);
    if (r < 0) return print("symlink c%d=%l\n", i, r), 1;
  }
  // L0 .. L40: each names the next through c1.
  for (int j = 0; j <= 41; j++) {
    char *p = putnum(put(t, "c1/L"), j + 1);
    *p = 0;
    *putnum(put(name, "/tmp/n/L"), j) = 0;
    sys_unlink(name);
    sys_symlink(t, name);
  }
  i64 t0 = now_ms();
  struct kstat st;
  i64 r = sys_stat("/tmp/n/c1", &st);
  print("stat(c1) -> %l in %l ms\n", r, now_ms() - t0);
  t0 = now_ms();
  r = sys_open("/tmp/n/L0", O_CREAT | O_WRONLY, 0644);
  print("open(L0, O_CREAT) -> %l in %l ms\n", r, now_ms() - t0);
  return 0;
}
