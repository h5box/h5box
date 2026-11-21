// SPDX-License-Identifier: Apache-2.0 OR MIT
// How many libraries a program can load: dlopen() each FILE in turn until one
// fails, then call ver() of each that loaded (copies of libver1.so).
//
// Built with the libc of h5box-toolchain:d6x, whose registry has 64 entries
// (the main program's among them), as tests/programs/bin/dl/dlcap-reg64.wasm:
// what the programs built before d7l (python3.wasm up to apps-d6) get from
// the runtime of today (tests/integration/dl.test.ts). It has only what
// loading needs of a program: the registry exported and a table that grows
// (its libraries need nothing else of it), not the whole libc of -rdynamic.
// build.sh, step reg64.

#include <dlfcn.h>
#include <stdio.h>

int main(int argc, char **argv) {
  int (*ver[argc])(void);
  int n = 0;
  for (int i = 1; i < argc; i++) {
    void *h = dlopen(argv[i], RTLD_NOW);
    if (!h) {
      printf("dlcap: %d loaded; then %s\n", n, dlerror());
      break;
    }
    ver[n++] = (int (*)(void))dlsym(h, "ver");
  }
  int sum = 0;
  for (int i = 0; i < n; i++) sum += ver[i] ? ver[i]() : 1000;
  printf("dlcap: ver() of the %d adds up to %d\n", n, sum);
  return 0;
}
