#include "wali.h"
static char t[6001];
int app_main(int argc, char **argv) {
  for (int i = 0; i < 6000; i++) t[i] = (i % 100 == 99) ? '/' : 'a';
  t[6000] = 0;
  print("symlink %l\n", sys_symlink(t, "/root/longlink"));
  return 0;
}
