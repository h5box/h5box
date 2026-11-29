// alarm(3000000) (about 35 days) should leave the process alone for 35 days.
#include "wali.h"
WALI(SYS_alarm) i64 sys_alarm(unsigned seconds);
static volatile int alarms;
static void on_alrm(int sig) { alarms++; }
int app_main(int argc, char **argv) {
  if (argc > 1) set_handler(SIGALRM, on_alrm, 0);
  sys_alarm(3000000);
  sleep_ms(1000);
  print("still alive after 1 s; SIGALRM delivered %d times\n", alarms);
  return 0;
}
