// SPDX-License-Identifier: Apache-2.0 OR MIT
// A constructor that takes its time (dlopen() holds its lock meanwhile): for
// a fork() in another thread while this one is in dlopen().
#include <time.h>
int slow_ready;
__attribute__((constructor)) static void slow_ctor(void) {
  struct timespec ts = {0, 300 * 1000 * 1000};
  nanosleep(&ts, 0);
  slow_ready = 1;
}
int slow_value(void) { return slow_ready ? 31 : -1; }
