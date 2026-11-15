// Arguments, environment, stdout/stderr and exit status.
#include "wali.h"

int app_main(int argc, char **argv) {
  print("hello from linuxkit\n");
  print("argc=%d\n", argc);
  for (int i = 0; i < argc; i++) print("argv[%d]=%s\n", i, argv[i]);
  print("HOME=%s\n", getenv("HOME"));
  print("GREETING=%s\n", getenv("GREETING"));
  print("pid>1=%d ppid=%d\n", sys_getpid() > 1, (int)sys_getppid());
  eprint("this goes to stderr\n");
  if (argc > 1 && !strcmp(argv[1], "fail")) return 3;
  if (argc > 1 && !strcmp(argv[1], "trap")) __builtin_trap();
  if (argc > 1 && !strcmp(argv[1], "segv")) *(volatile int *)0xfffffff0u = 1;
  return 0;
}
