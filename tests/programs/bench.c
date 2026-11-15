// Micro-benchmarks: syscall round trips, small writes, pipe throughput, fork.
#include "wali.h"

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(1, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

int app_main(int argc, char **argv) {
  int n = argc > 1 ? 0 : 0;
  (void)n;
  // 1. The cheapest kernel round trip.
  int calls = 50000;
  i64 t0 = now_us();
  for (int i = 0; i < calls; i++) sys_getppid();
  i64 t1 = now_us();
  print("syscall round trip: %l ns/call (%d calls)\n", (t1 - t0) * 1000 / calls, calls);

  // 2. One-byte writes to /dev/null.
  int fd = (int)sys_open("/dev/null", O_WRONLY, 0);
  t0 = now_us();
  for (int i = 0; i < calls; i++) sys_write(fd, "x", 1);
  t1 = now_us();
  print("write(1 byte): %l ns/call\n", (t1 - t0) * 1000 / calls);

  // 3. Bulk file I/O: 32 MiB through a tmpfs file in 64 KiB chunks.
  static char chunk[65536];
  int f = (int)sys_open("/tmp/bench.dat", O_CREAT | O_RDWR | O_TRUNC, 0644);
  t0 = now_us();
  for (int i = 0; i < 512; i++) sys_write(f, chunk, sizeof chunk);
  sys_lseek(f, 0, SEEK_SET);
  i64 total = 0, r;
  while ((r = sys_read(f, chunk, sizeof chunk)) > 0) total += r;
  t1 = now_us();
  print("file write+read: %l MiB/s\n", (total * 2 / (1 << 20)) * 1000000 / (t1 - t0 + 1));
  sys_close(f);
  sys_unlink("/tmp/bench.dat");

  // 4. Pipe throughput between two processes: 16 MiB.
  int fds[2];
  sys_pipe(fds);
  t0 = now_us();
  int pid = (int)sys_fork();
  if (pid == 0) {
    sys_close(fds[0]);
    for (int i = 0; i < 256; i++) sys_write(fds[1], chunk, sizeof chunk);
    exit(0);
  }
  sys_close(fds[1]);
  total = 0;
  while ((r = sys_read(fds[0], chunk, sizeof chunk)) > 0) total += r;
  sys_wait4(pid, NULL, 0, NULL);
  t1 = now_us();
  print("pipe: %l MiB/s\n", (total / (1 << 20)) * 1000000 / (t1 - t0 + 1));

  // 5. fork + exit + wait.
  int forks = 30;
  t0 = now_us();
  for (int i = 0; i < forks; i++) {
    pid = (int)sys_fork();
    if (pid == 0) exit(0);
    sys_wait4(pid, NULL, 0, NULL);
  }
  t1 = now_us();
  print("fork+exit+wait: %l us each\n", (t1 - t0) / forks);
  return 0;
}
