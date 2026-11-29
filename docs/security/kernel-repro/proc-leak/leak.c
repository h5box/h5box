// A fork child's memory comes from the pool unwiped; with an active data segment the kernel copies the parent's
// image over it only after the child has instantiated, and instantiating runs the start function: our code,
// which here looks through the stale memory and writes out what an earlier owner left there.
//   leak victim <MiB>          fills <MiB> of its memory with a marked secret, writes its pid to /tmp/victim.pid, exits
//   leak attack <MiB>          maps <MiB>, waits for the victim to be gone, forks
#include "wali.h"

// Runs in the start function, before the data is initialised: no static data, only code and the stack.
__attribute__((export_name("scan_stale"))) void scan_stale(void) {
  usize size = __builtin_wasm_memory_size(0) * 65536;
  volatile u8 *m = (volatile u8 *)0;
  usize hits = 0;
  for (usize i = 1024; i + 64 < size; i += 4) {
    if (m[i] == 'S' && m[i + 1] == 'E' && m[i + 2] == 'C' && m[i + 3] == 'R' && m[i + 4] == 'E' && m[i + 5] == 'T' && m[i + 6] == ':') {
      if (hits < 2) {
        char head[16];
        head[0] = 'L'; head[1] = 'E'; head[2] = 'A'; head[3] = 'K'; head[4] = ':'; head[5] = ' ';
        sys_write(1, head, 6);
        sys_write(1, (const void *)(m + i), 48);
        head[0] = '\n';
        sys_write(1, head, 1);
      }
      hits++;
    }
  }
  if (hits) {
    char line[48];
    int n = 0;
    const usize kib = hits * 48 / 1024;
    line[n++] = 'h'; line[n++] = 'i'; line[n++] = 't'; line[n++] = 's'; line[n++] = ' '; line[n++] = '~';
    char tmp[16]; int k = 0; usize v = kib; do { tmp[k++] = '0' + v % 10; v /= 10; } while (v);
    while (k) line[n++] = tmp[--k];
    line[n++] = ' '; line[n++] = 'K'; line[n++] = 'i'; line[n++] = 'B'; line[n++] = '\n';
    sys_write(1, line, n);
  }
}

static int atoi_(const char *s) { int v = 0; while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0'); return v; }

int app_main(int argc, char **argv) {
  CHECK(argc >= 3);
  usize len = (usize)atoi_(argv[2]) << 20;
  if (argv[1][0] == 'v') {
    char *p = (char *)(usize)sys_mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    const char *secret = "SECRET: root's private key 0123456789abcdef-the-end......";
    for (usize off = 0; off + 48 <= len; off += 48) for (int j = 0; j < 48; j++) p[off + j] = secret[j];
    int fd = (int)sys_open("/tmp/victim.pid", O_WRONLY | O_CREAT | O_TRUNC, 0644);
    char buf[16]; int n = 0, k = 0; char tmp[16]; int pid = (int)sys_getpid();
    do { tmp[k++] = '0' + pid % 10; pid /= 10; } while (pid);
    while (k) buf[n++] = tmp[--k];
    sys_write(fd, buf, n); sys_close(fd);
    print("victim uid %d wrote %u MiB of secrets, exiting\n", (int)sys_getuid(), (unsigned)(len >> 20));
    sleep_ms(300);
    return 0;
  }
  // attack
  char *p = (char *)(usize)sys_mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  CHECK((i64)(usize)p > 0);
  p[len - 1] = 1;
  int pid = 0;
  for (;;) {
    int fd = (int)sys_open("/tmp/victim.pid", O_RDONLY, 0);
    if (fd >= 0) { char b[16]; i64 n = sys_read(fd, b, 15); sys_close(fd); if (n > 0) { b[n] = 0; pid = atoi_(b); break; } }
    sleep_ms(5);
  }
  while (sys_kill(pid, 0) != -ESRCH) {}
  print("attacker uid %d: victim %d is gone, forking\n", (int)sys_getuid(), pid);
  i64 child = sys_fork();
  if (child == 0) sys_exit_group(0);
  int st;
  sys_wait4((int)child, &st, 0, NULL);
  print("child %d done\n", (int)child);
  return 0;
}
