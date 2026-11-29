// mmap() of a file on storage that answers later (a Blob mount, a local directory) finishes after an await; if
// the process has exited meanwhile, its memory may already serve another process, and the late mmap writes there.
//   mmrace attack <file> <MiB>   a thread maps <MiB> of <file>; the main thread exits the process 3 ms later
//   mmrace victim                maps 48 MiB, fills it with 'V', and watches it for 3 s
#define WALI_THREADS
#include "wali.h"

static int fd;
static usize maplen;
static volatile int going;
struct targ { u32 stack_top; };
void thread_main(int tid, struct targ *a) {
  going = 1;
  sys_mmap(NULL, maplen, PROT_READ, MAP_PRIVATE, fd, 0);
  for (;;) sleep_ms(1000);
}

static int atoi_(const char *s) { int v = 0; while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0'); return v; }

int app_main(int argc, char **argv) {
  if (argv[1][0] == 'a') {
    fd = (int)sys_open(argv[2], O_RDONLY, 0);
    CHECK(fd >= 0);
    maplen = (usize)atoi_(argv[3]) << 20;
    // A child keeps the open file (and so its storage handle) after this process is gone.
    if (sys_fork() == 0) { sleep_ms(4000); sys_exit_group(0); }
    static struct targ t;
    char *stack = alloc(65536);
    t.stack_top = ((u32)(usize)stack + 65536) & ~15u;
    CHECK(wali_thread_spawn(thread_trampoline, &t) > 0);
    while (!going) {}
    int us = argc > 4 ? atoi_(argv[4]) : 1000;
    struct ktimespec a0, a1; sys_clock_gettime(CLOCK_MONOTONIC, &a0);
    for (;;) { sys_clock_gettime(CLOCK_MONOTONIC, &a1); if ((a1.sec - a0.sec) * 1000000 + (a1.nsec - a0.nsec) / 1000 >= us) break; }
    sys_exit_group(0);
  }
  usize len = 48u << 20;
  u8 *p = (u8 *)(usize)sys_mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  for (usize i = 0; i < len; i++) p[i] = 'V';
  print("victim uid %d: buffer at 0x%x..0x%x filled with 'V'\n", (int)sys_getuid(), (unsigned)(usize)p, (unsigned)((usize)p + len));
  for (int round = 0; round < 30; round++) {
    sleep_ms(100);
    for (usize i = 0; i < len; i += 4096) {
      if (p[i] != 'V') {
        char show[33];
        for (int j = 0; j < 32; j++) show[j] = p[i + j] >= 32 && p[i + j] < 127 ? p[i + j] : '.';
        show[32] = 0;
        print("victim: my memory at 0x%x changed under me: \"%s\"\n", (unsigned)((usize)p + i), show);
        return 1;
      }
    }
  }
  print("victim: memory intact\n");
  return 0;
}
