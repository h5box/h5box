// Review repros for kernel-side growth and stalls (devices area). Modes:
//   stress pty KIB         write KIB KiB of "aaa...\n" into a pty master, never reading either side
//   stress sem N           N x semget(IPC_PRIVATE, 32000)
//   stress epoll W         a DAG of epolls, 5 levels of W instances each, every instance holding all of the next
//                          level; then times epoll_wait(top, 0) a few times
//   stress hostcmd N KIB   N fds on /dev/hostcmd, each holding a partial CALL record of KIB KiB (no command registered)
//   stress hcbyte N        one fd on /dev/hostcmd: a CALL header of 4 MiB, then N 1-byte writes (timed)
//   stress setrl N         raise RLIMIT_NOFILE to N (helper for the others)
#include "wali.h"

WALI(SYS_setrlimit) i64 sys_setrlimit(int res, const u64 *lim);

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(1, &ts);
  return (i64)ts.sec * 1000000 + ts.nsec / 1000;
}

static int number(const char *s) {
  int v = 0;
  for (; *s >= '0' && *s <= '9'; s++) v = v * 10 + (*s - '0');
  return v;
}

static void nofile(u64 n) {
  u64 lim[2] = {n, n};
  i64 r = sys_setrlimit(7 /* RLIMIT_NOFILE */, lim);
  if (r < 0) print("setrlimit %d\n", (int)r);
}

static int pty(int kib) {
  int m = (int)sys_open("/dev/ptmx", O_RDWR | O_NOCTTY, 0);
  if (m < 0) return print("ptmx %d\n", m), 1;
  static char buf[65536];
  for (int i = 0; i < (int)sizeof buf; i++) buf[i] = (i % 64 == 63) ? '\n' : 'a';
  i64 t0 = now_us();
  for (int k = 0; k < kib / 64; k++) {
    i64 r = sys_write(m, buf, sizeof buf);
    if (r != (i64)sizeof buf) return print("write %d at %d\n", (int)r, k), 1;
  }
  print("pty: wrote %d KiB in %d ms\n", kib, (int)((now_us() - t0) / 1000));
  flush();
  // Keep the master open while the test measures.
  struct ktimespec ts = {30, 0};
  sys_nanosleep(&ts, NULL);
  return 0;
}

static int sem(int n) {
  i64 t0 = now_us();
  for (int i = 0; i < n; i++) {
    i64 id = sys_semget(IPC_PRIVATE, 32000, IPC_CREAT | 0600);
    if (id < 0) return print("semget %d at %d\n", (int)id, i), 1;
  }
  print("sem: %d sets of 32000 in %d ms\n", n, (int)((now_us() - t0) / 1000));
  flush();
  struct ktimespec ts = {30, 0};
  sys_nanosleep(&ts, NULL);
  return 0;
}

static int epoll(int w) {
  nofile(65536);
  static int lv[5][512];
  if (w > 512) w = 512;
  for (int l = 0; l < 5; l++)
    for (int i = 0; i < w; i++) {
      lv[l][i] = (int)sys_epoll_create1(0);
      if (lv[l][i] < 0) return print("epoll_create %d\n", lv[l][i]), 1;
    }
  i64 t0 = now_us();
  // Bottom up: level l holds all of level l+1 (level 0: one epoll only, the top).
  for (int l = 3; l >= 0; l--) {
    i64 t1 = now_us();
    for (int i = 0; i < (l == 0 ? 1 : w); i++)
      for (int j = 0; j < w; j++) {
        struct kepoll_event ev = {EPOLLIN, 0};
        i64 r = sys_epoll_ctl(lv[l][i], EPOLL_CTL_ADD, lv[l + 1][j], &ev);
        if (r < 0) return print("epoll_ctl %d at level %d\n", (int)r, l), 1;
      }
    print("epoll: level %d built in %d ms\n", l, (int)((now_us() - t1) / 1000));
    flush();
  }
  print("epoll: built in %d ms\n", (int)((now_us() - t0) / 1000));
  flush();
  for (int k = 0; k < 3; k++) {
    struct kepoll_event out[4];
    i64 t1 = now_us();
    i64 r = sys_epoll_wait(lv[0][0], out, 4, 0);
    print("epoll: wait %d -> %d in %d ms\n", k, (int)r, (int)((now_us() - t1) / 1000));
    flush();
  }
  return 0;
}

static int hostcmd(int n, int kib) {
  nofile(65536);
  static u8 chunk[65536];
  memset(chunk, 'x', sizeof chunk);
  i64 t0 = now_us();
  for (int i = 0; i < n; i++) {
    int fd = (int)sys_open("/dev/hostcmd", O_RDWR, 0);
    if (fd < 0) return print("open %d at %d\n", fd, i), 1;
    u32 head[2] = {1, 4u << 20};
    if (sys_write(fd, head, 8) != 8) return print("header\n"), 1;
    for (int k = 0; k < kib / 64; k++) {
      i64 r = sys_write(fd, chunk, sizeof chunk);
      if (r != (i64)sizeof chunk) return print("write %d\n", (int)r), 1;
    }
  }
  print("hostcmd: %d fds x %d KiB pending in %d ms\n", n, kib, (int)((now_us() - t0) / 1000));
  flush();
  struct ktimespec ts = {30, 0};
  sys_nanosleep(&ts, NULL);
  return 0;
}

static int hcbyte(int n) {
  int fd = (int)sys_open("/dev/hostcmd", O_RDWR, 0);
  if (fd < 0) return print("open %d\n", fd), 1;
  u32 head[2] = {1, 4u << 20};
  sys_write(fd, head, 8);
  // Fill to ~4 MiB first in big writes, then 1-byte writes, each of which copies everything held.
  static u8 chunk[65536];
  for (int k = 0; k < 63; k++) sys_write(fd, chunk, sizeof chunk);
  i64 t0 = now_us();
  for (int i = 0; i < n; i++) {
    u8 b = 'y';
    if (sys_write(fd, &b, 1) != 1) return print("byte write failed at %d\n", i), 1;
  }
  i64 us = now_us() - t0;
  print("hcbyte: %d one-byte writes (holding ~4 MiB) in %d ms: %d us each\n", n, (int)(us / 1000), (int)(us / n));
  return 0;
}

int app_main(int argc, char **argv) {
  if (argc < 3) return eprint("usage\n"), 64;
  const char *m = argv[1];
  if (!strcmp(m, "pty")) return pty(number(argv[2]));
  if (!strcmp(m, "sem")) return sem(number(argv[2]));
  if (!strcmp(m, "epoll")) return epoll(number(argv[2]));
  if (!strcmp(m, "hostcmd")) return hostcmd(number(argv[2]), number(argv[3]));
  if (!strcmp(m, "hcbyte")) return hcbyte(number(argv[2]));
  return 64;
}
