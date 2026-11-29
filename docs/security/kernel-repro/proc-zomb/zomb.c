// zomb <n> <KiB>: forks n children that exec "zomb x" with a <KiB> environment string and exit at once;
// never waits for them. zomb x: exits.
#include "wali.h"
static int atoi_(const char *s) { int v = 0; while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0'); return v; }
int app_main(int argc, char **argv) {
  if (argv[1][0] == 'x') return 0;
  int n = atoi_(argv[1]);
  usize kib = (usize)atoi_(argv[2]);
  // Strings of at most 100 KiB each (MAX_ARG_STRLEN is 128 KiB on Linux).
  static char *envp[64];
  int ns = 0;
  for (usize left = kib; left > 0 && ns < 63; ns++) {
    usize k = left > 100 ? 100 : left;
    char *s = alloc(k * 1024 + 8);
    s[0] = 'A' + ns; s[1] = '=';
    for (usize i = 2; i < k * 1024; i++) s[i] = 'x';
    s[k * 1024] = 0;
    envp[ns] = s;
    left -= k;
  }
  envp[ns] = NULL;
  char *cargv[] = {"zomb", "x", NULL};
  int made = 0;
  for (int i = 0; i < n; i++) {
    i64 pid = sys_fork();
    if (pid == 0) { sys_execve("/bin/zomb", cargv, envp); sys_exit_group(1); }
    if (pid < 0) { print("fork %d failed: %d\n", i, (int)pid); break; }
    made++;
  }
  print("made %d children, waited for none\n", made);
  sleep_ms(1500);
  return 0;
}
