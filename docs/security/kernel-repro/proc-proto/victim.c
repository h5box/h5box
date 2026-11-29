// A root process with a secret in its memory; after 2 s it checks whether anyone wrote to it.
#include "wali.h"
int app_main(int argc, char **argv) {
  usize len = 1u << 20;
  char *p = (char *)(usize)sys_mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  const char *secret = "SECRET: root's token=8f2c1e77d0a94b5f.................";
  for (usize off = 0; off + 48 <= len; off += 48) for (int j = 0; j < 48; j++) p[off + j] = secret[j];
  print("victim pid %d uid %d holds its secret\n", (int)sys_getpid(), (int)sys_getuid());
  sleep_ms(2000);
  for (usize off = 0; off + 48 <= len; off += 48)
    if (p[off] != 'S') { print("victim: my memory was written by someone else: \"%c%c%c%c%c%c%c%c\"\n", p[off], p[off+1], p[off+2], p[off+3], p[off+4], p[off+5], p[off+6], p[off+7]); return 1; }
  print("victim: memory intact\n");
  return 0;
}
