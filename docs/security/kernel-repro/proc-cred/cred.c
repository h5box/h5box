// cred sleep: sleeps 3 s.   cred kill <pid>: as the caller, kill(pid, SIGKILL) then tkill/tgkill(pid, SIGKILL).
#include "wali.h"
WALI(SYS_tkill) i64 sys_tkill(int tid, int sig);
WALI(SYS_tgkill) i64 sys_tgkill(int tgid, int tid, int sig);
static int atoi_(const char *s) { int v = 0; while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0'); return v; }
int app_main(int argc, char **argv) {
  if (argv[1][0] == 's') { print("sleeper pid %d uid %d\n", (int)sys_getpid(), (int)sys_getuid()); sleep_ms(3000); print("sleeper survived\n"); return 0; }
  int pid = atoi_(argv[2]);
  print("uid %d: kill(%d, 0) = %d, kill(%d, SIGSTOP) = %d\n", (int)sys_getuid(), pid, (int)sys_kill(pid, 0), pid, (int)sys_kill(pid, SIGSTOP));
  print("uid %d: tgkill(%d, %d, SIGKILL) = %d\n", (int)sys_getuid(), pid, pid, (int)sys_tgkill(pid, pid, SIGKILL));
  return 0;
}
