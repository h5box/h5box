// The static baseline for dltest bench: the same sqlbench() linked into the program.
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
long long sqlbench(int n);
static double now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec + t.tv_nsec / 1e9;
}
int main(int argc, char **argv) {
  int n = argc > 1 ? atoi(argv[1]) : 20000, reps = argc > 2 ? atoi(argv[2]) : 3;
  for (int i = 0; i < reps; i++) {
    double a = now();
    long long r = sqlbench(n);
    printf("bench: sqlbench(%d) = %lld in %.1f ms\n", n, r, (now() - a) * 1e3);
  }
  return 0;
}
