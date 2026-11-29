// kmem: kernel memory a process can make the kernel hold, outside every box limit.
//   kmem pipes <n>        n pipes of 1 MiB (F_SETPIPE_SZ), each filled
//   kmem inotify <n> <k>  n inotify instances watching /tmp/w, then k rounds of events on long names
//   kmem then sleeps <ms> (argv last) so the host can measure
#include "wali.h"

WALI(SYS_setrlimit) i64 sys_setrlimit(int resource, const u64 *rlim);

static i64 num(const char *s) {
  i64 v = 0;
  for (; *s >= '0' && *s <= '9'; s++) v = v * 10 + (*s - '0');
  return v;
}

static char chunk[1 << 20];

int app_main(int argc, char **argv) {
  if (argc < 4) return 2;
  u64 lim[2] = {4096, 4096};
  print("setrlimit(NOFILE 4096)=%l\n", sys_setrlimit(7, lim));
  i64 n = num(argv[2]);
  if (!strcmp(argv[1], "pipes")) {
    i64 made = 0, bytes = 0;
    for (i64 i = 0; i < n; i++) {
      int p[2];
      if (sys_pipe(p) < 0) break;
      i64 sz = sys_fcntl(p[1], 1031, 1 << 20);
      sys_fcntl(p[1], F_SETFL, O_NONBLOCK);
      i64 w = sys_write(p[1], chunk, sizeof chunk);
      if (w > 0) bytes += w;
      made++;
      if (i == 0) print("first pipe: size=%l wrote=%l\n", sz, w);
    }
    print("pipes: %l made, %l MiB held in them\n", made, bytes >> 20);
  } else if (!strcmp(argv[1], "inotify")) {
    i64 k = num(argv[3]);
    sys_mkdir("/tmp/w", 0755);
    char a[256], b[256];
    for (int i = 0; i < 250; i++) a[i] = 'a', b[i] = 'b';
    char pa[300] = "/tmp/w/", pb[300] = "/tmp/w/";
    memcpy(pa + 7, a, 250);
    pa[257] = 0;
    memcpy(pb + 7, b, 250);
    pb[257] = 0;
    sys_close((int)sys_open(pa, O_CREAT | O_WRONLY, 0644));
    sys_close((int)sys_open(pb, O_CREAT | O_WRONLY, 0644));
    i64 groups = 0;
    for (i64 i = 0; i < n; i++) {
      i64 fd = sys_inotify_init1(IN_NONBLOCK);
      if (fd < 0) break;
      if (sys_inotify_add_watch((int)fd, "/tmp/w", IN_ALL_EVENTS) < 0) break;
      groups++;
    }
    for (i64 r = 0; r < k; r++) {
      // Alternating names: each event differs from the last queued one.
      i64 fd = sys_open((r & 1) ? pa : pb, O_RDONLY, 0);
      sys_close((int)fd);
    }
    print("inotify: %l instances, %l open/close rounds -> up to %l events queued\n", groups, k, groups * k * 2);
    argc--;
  }
  sleep_ms((int)num(argv[argc - 1]));
  return 0;
}
