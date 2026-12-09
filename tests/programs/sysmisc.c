// System calls that BusyBox exposed: sendfile, UNIX datagram sockets, the
// kernel log, process 1, mounts and statfs, host names, setting the clock,
// scheduling, signalfd and the administration calls a box refuses.
#include "wali.h"

static int contains(const char *hay, const char *needle) {
  usize n = strlen(needle);
  for (; *hay; hay++)
    if (strncmp(hay, needle, n) == 0) return 1;
  return 0;
}

/** Reads a whole (small) file into a NUL-terminated static buffer. */
static char file_buf[16384];
static char *slurp(const char *path) {
  int fd = (int)sys_open(path, O_RDONLY, 0);
  CHECK(fd >= 0);
  i64 total = 0, n;
  while ((n = sys_read(fd, file_buf + total, sizeof file_buf - 1 - (usize)total)) > 0) total += n;
  file_buf[total] = 0;
  sys_close(fd);
  return file_buf;
}

static void write_file(const char *path, const char *text) {
  int fd = (int)sys_open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0);
  CHECK(sys_write(fd, text, strlen(text)) == (i64)strlen(text));
  sys_close(fd);
}

static void reap(int pid) {
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

/** Runs `fn` in a child that has dropped root; the child exits 0 if fn returns. */
static void as_user(void (*fn)(void)) {
  int pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(sys_setuid(1000) == 0);
    fn();
    exit(0);
  }
  reap(pid);
}

// --- sendfile ------------------------------------------------------------------------

static void test_sendfile(void) {
  write_file("/tmp/sf-in", "0123456789abcdef");
  int in = (int)sys_open("/tmp/sf-in", O_RDONLY, 0);
  int out = (int)sys_open("/tmp/sf-out", O_RDWR | O_CREAT | O_TRUNC, 0644);
  CHECK(in >= 0 && out >= 0);
  // Without an offset: from the file position, which moves.
  CHECK(sys_lseek(in, 4, SEEK_SET) == 4);
  CHECK(sys_sendfile(out, in, NULL, 6) == 6);
  CHECK(sys_lseek(in, 0, SEEK_CUR) == 10);
  // With an offset: from there, which moves instead of the file position.
  i64 off = 0;
  CHECK(sys_sendfile(out, in, &off, 3) == 3 && off == 3);
  CHECK(sys_lseek(in, 0, SEEK_CUR) == 10);
  // At the end of the input: 0.
  off = 16;
  CHECK(sys_sendfile(out, in, &off, 8) == 0);
  CHECK(strcmp(slurp("/tmp/sf-out"), "456789012") == 0);

  // To a pipe and to a socket.
  int p[2], sv[2];
  char buf[32];
  CHECK(sys_pipe(p) == 0);
  off = 10;
  CHECK(sys_sendfile(p[1], in, &off, 100) == 6);
  CHECK(sys_read(p[0], buf, sizeof buf) == 6 && memcmp(buf, "abcdef", 6) == 0);
  CHECK(sys_socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  off = 0;
  CHECK(sys_sendfile(sv[0], in, &off, 4) == 4);
  CHECK(sys_read(sv[1], buf, sizeof buf) == 4 && memcmp(buf, "0123", 4) == 0);

  // The input must be a regular file; an O_APPEND output is refused.
  CHECK(sys_sendfile(out, p[0], NULL, 4) == -EINVAL);
  int app = (int)sys_open("/tmp/sf-out", O_WRONLY | O_APPEND, 0);
  CHECK(sys_sendfile(app, in, NULL, 4) == -EINVAL);
  CHECK(sys_sendfile(in, out, NULL, 4) == -EBADF);
  CHECK(sys_sendfile(out, 99, NULL, 4) == -EBADF);
  sys_close(app);
  sys_close(p[0]);
  sys_close(p[1]);
  sys_close(sv[0]);
  sys_close(sv[1]);
  sys_close(in);
  sys_close(out);
  print("sendfile ok\n");
}

// --- UNIX datagram sockets ---------------------------------------------------------------

static usize unix_addr(struct ksockaddr_un *a, const char *path, int abstract) {
  memset(a, 0, sizeof *a);
  a->family = AF_UNIX;
  usize n = strlen(path);
  memcpy(a->path + (abstract ? 1 : 0), path, n);
  // An abstract name is a NUL and the name; a path ends with a NUL.
  return 2 + 1 + n;
}

static void test_unix_dgram(void) {
  struct ksockaddr_un a, from;
  usize alen = unix_addr(&a, "/tmp/dgram.sock", 0);
  sys_unlink("/tmp/dgram.sock");
  int srv = (int)sys_socket(AF_UNIX, SOCK_DGRAM, 0);
  int cli = (int)sys_socket(AF_UNIX, SOCK_DGRAM, 0);
  CHECK(srv >= 0 && cli >= 0);
  CHECK(sys_bind(srv, &a, alen) == 0);
  struct kstat st;
  CHECK(sys_stat("/tmp/dgram.sock", &st) == 0 && (st.mode & S_IFMT) == 0140000);

  // sendto / recvfrom: an unbound sender has no address.
  char buf[64];
  usize flen = sizeof from;
  CHECK(sys_sendto(cli, "one", 3, 0, &a, alen) == 3);
  CHECK(sys_recvfrom(srv, buf, sizeof buf, 0, &from, &flen) == 3 && memcmp(buf, "one", 3) == 0);
  CHECK(flen == 0);

  // A bound sender is named; datagram boundaries are kept and long ones truncated.
  struct ksockaddr_un b;
  usize blen = unix_addr(&b, "dgram-client", 1);
  CHECK(sys_bind(cli, &b, blen) == 0);
  CHECK(sys_sendto(cli, "two", 3, 0, &a, alen) == 3);
  CHECK(sys_sendto(cli, "three!", 6, 0, &a, alen) == 6);
  flen = sizeof from;
  CHECK(sys_recvfrom(srv, buf, sizeof buf, 0, &from, &flen) == 3 && memcmp(buf, "two", 3) == 0);
  CHECK(flen == blen && from.path[0] == 0 && memcmp(from.path + 1, "dgram-client", 12) == 0);
  CHECK(sys_recvfrom(srv, buf, 4, 0, NULL, NULL) == 4 && memcmp(buf, "thre", 4) == 0);

  // connect() sets the default destination; send() and write() use it.
  CHECK(sys_connect(cli, &a, alen) == 0);
  CHECK(sys_write(cli, "four", 4) == 4);
  CHECK(sys_read(srv, buf, sizeof buf) == 4 && memcmp(buf, "four", 4) == 0);

  // sendmsg / recvmsg with a gathered and a scattered buffer; reply to the abstract name.
  struct kiovec iov[2] = {{"fi", 2}, {"ve", 2}};
  struct kmsghdr msg;
  memset(&msg, 0, sizeof msg);
  msg.iov = iov;
  msg.iovlen = 2;
  CHECK(sys_sendmsg(cli, &msg, 0) == 4);
  char x[2], y[8];
  struct kiovec riov[2] = {{x, 2}, {y, 8}};
  memset(&msg, 0, sizeof msg);
  msg.name = &from;
  msg.namelen = sizeof from;
  msg.iov = riov;
  msg.iovlen = 2;
  CHECK(sys_recvmsg(srv, &msg, 0) == 4 && memcmp(x, "fi", 2) == 0 && memcmp(y, "ve", 2) == 0);
  CHECK(msg.namelen == blen);
  CHECK(sys_sendto(srv, "back", 4, 0, &from, msg.namelen) == 4);
  CHECK(sys_read(cli, buf, sizeof buf) == 4 && memcmp(buf, "back", 4) == 0);

  // Errors: nobody there, the wrong socket type, not connected.
  struct ksockaddr_un none;
  usize nlen = unix_addr(&none, "/tmp/no-such.sock", 0);
  int other = (int)sys_socket(AF_UNIX, SOCK_DGRAM, 0);
  CHECK(sys_sendto(other, "x", 1, 0, &none, nlen) == -ENOENT);
  CHECK(sys_write(other, "x", 1) == -ENOTCONN);
  int stream = (int)sys_socket(AF_UNIX, SOCK_STREAM, 0);
  struct ksockaddr_un s;
  usize slen = unix_addr(&s, "/tmp/stream.sock", 0);
  sys_unlink("/tmp/stream.sock");
  CHECK(sys_bind(stream, &s, slen) == 0 && sys_listen(stream, 1) == 0);
  CHECK(sys_sendto(other, "x", 1, 0, &s, slen) == -EPROTOTYPE);

  // A full queue: a non-blocking sender gets EAGAIN.
  int nb = (int)sys_socket(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK, 0);
  int sent = 0;
  while (sys_sendto(nb, "q", 1, 0, &a, alen) == 1) sent++;
  CHECK(sent == 256);
  CHECK(sys_sendto(nb, "q", 1, 0, &a, alen) == -EAGAIN);

  // /proc/net/unix lists the bound sockets.
  char *unix_list = slurp("/proc/net/unix");
  CHECK(contains(unix_list, " /tmp/dgram.sock\n") && contains(unix_list, " @dgram-client\n"));
  CHECK(contains(unix_list, " 00010000 0001 01 ")); // the listening stream socket

  // Once the receiver is closed, its name refuses datagrams.
  sys_close(srv);
  CHECK(sys_sendto(other, "x", 1, 0, &a, alen) == -ECONNREFUSED);

  // A datagram socket pair.
  int sv[2];
  CHECK(sys_socketpair(AF_UNIX, SOCK_DGRAM, 0, sv) == 0);
  CHECK(sys_write(sv[0], "ab", 2) == 2 && sys_write(sv[0], "c", 1) == 1);
  CHECK(sys_read(sv[1], buf, sizeof buf) == 2 && sys_read(sv[1], buf, sizeof buf) == 1);
  sys_close(sv[0]);
  sys_close(sv[1]);
  sys_close(nb);
  sys_close(stream);
  sys_close(other);
  sys_close(cli);
  print("unix datagram ok\n");
}

// --- the kernel log ---------------------------------------------------------------------

static void test_klog(void) {
  static char log[65536];
  CHECK(sys_syslog(10, NULL, 0) == 131072); // SIZE_BUFFER
  i64 n = sys_syslog(3, log, sizeof log - 1); // READ_ALL
  CHECK(n > 0);
  log[n] = 0;
  CHECK(contains(log, "<5>[") && contains(log, "Linux version"));

  // A record written to /dev/kmsg: user facility, the given level.
  int k = (int)sys_open("/dev/kmsg", O_RDWR, 0);
  CHECK(k >= 0);
  CHECK(sys_write(k, "<3>sysmisc says hello\n", 22) == 22);
  n = sys_syslog(3, log, sizeof log - 1);
  log[n] = 0;
  CHECK(contains(log, "<11>[") && contains(log, "] sysmisc says hello\n"));
  // /dev/kmsg reads one record per read, from the oldest.
  char rec[512];
  n = sys_read(k, rec, sizeof rec);
  CHECK(n > 0 && rec[n - 1] == '\n');
  rec[n] = 0;
  CHECK(contains(rec, ",0,") && contains(rec, ";Linux version"));
  CHECK(sys_read(k, rec, 4) == -EINVAL);
  CHECK(sys_lseek(k, 0, SEEK_END) == 0);
  CHECK(sys_fcntl(k, F_SETFL, O_NONBLOCK) == 0);
  // The kernel logs on its own as well (how it waits for its doorbell, soon after a box starts): what has
  // come since the seek is read first.
  i64 left;
  for (int i = 0; (left = sys_read(k, rec, sizeof rec)) > 0 && i < 16; i++) {}
  CHECK(left == -EAGAIN);
  sys_close(k);

  // SYSLOG_ACTION_CLEAR: READ_ALL starts after it (with what the kernel logged since, if anything); READ (2)
  // drains what is unread.
  CHECK(sys_syslog(5, NULL, 0) == 0);
  n = sys_syslog(3, log, sizeof log - 1);
  CHECK(n >= 0);
  log[n] = 0;
  CHECK(!contains(log, "sysmisc says hello"));
  CHECK(sys_syslog(9, NULL, 0) > 0); // SIZE_UNREAD
  while (sys_syslog(9, NULL, 0) > 0) CHECK(sys_syslog(2, log, sizeof log) > 0);
  CHECK(sys_syslog(8, NULL, 9) == -EINVAL); // CONSOLE_LEVEL out of range
  CHECK(sys_syslog(8, NULL, 4) == 0);
  CHECK(sys_syslog(99, NULL, 0) == -EINVAL);
  print("kernel log ok\n");
}

static void klog_as_user(void) {
  char buf[64];
  CHECK(sys_syslog(10, NULL, 0) > 0);
  CHECK(sys_syslog(3, buf, sizeof buf) >= 0);
  CHECK(sys_syslog(5, NULL, 0) == -EPERM);
  CHECK(sys_open("/proc/kmsg", O_RDONLY, 0) == -EACCES);
}

// --- process 1 ---------------------------------------------------------------------------

static void test_init(void) {
  CHECK(sys_kill(1, 0) == 0);
  CHECK(sys_kill(1, SIGKILL) == 0); // init ignores it
  CHECK(sys_kill(1, 0) == 0);
  char *stat = slurp("/proc/1/stat");
  CHECK(strncmp(stat, "1 (init) S 0 1 1 ", 17) == 0);
  CHECK(contains(slurp("/proc/1/cmdline"), "/sbin/init"));

  // An orphan is adopted by init.
  int p[2];
  CHECK(sys_pipe(p) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    if (sys_fork() == 0) {
      sleep_ms(100);
      int ppid = (int)sys_getppid();
      sys_write(p[1], &ppid, 4);
      exit(0);
    }
    exit(0);
  }
  reap(pid);
  int ppid = 0;
  CHECK(sys_read(p[0], &ppid, 4) == 4 && ppid == 1);
  sys_close(p[0]);
  sys_close(p[1]);
  print("init ok\n");
}

// --- mounts and statfs ----------------------------------------------------------------------

static void test_mounts(void) {
  struct kstatfs sf;
  CHECK(sys_statfs("/", &sf) == 0 && sf.type == 0x01021994 && sf.blocks > 0 && sf.bsize == 4096);
  CHECK(sys_statfs("/proc", &sf) == 0 && sf.type == 0x9fa0);
  CHECK(sys_statfs("/dev/pts", &sf) == 0 && sf.type == 0x1cd1);
  int p[2];
  CHECK(sys_pipe(p) == 0);
  CHECK(sys_fstatfs(p[0], &sf) == 0 && sf.type == 0x50495045);
  sys_close(p[0]);
  sys_close(p[1]);
  char *mounts = slurp("/proc/self/mounts");
  CHECK(contains(mounts, "/dev/root / rootfs rw") && contains(mounts, "proc /proc proc rw,nosuid,nodev,noexec"));
  CHECK(contains(slurp("/etc/mtab"), "devtmpfs /dev devtmpfs"));
  CHECK(contains(slurp("/proc/self/mountinfo"), " / / rw,relatime - rootfs /dev/root rw"));
  CHECK(contains(slurp("/proc/filesystems"), "nodev\ttmpfs\n"));

  // A tmpfs with a size, a busy unmount, then a clean one.
  sys_mkdir("/tmp/mnt", 0755);
  CHECK(sys_mount("none", "/tmp/mnt", "tmpfs", 0, "size=2m,mode=700") == 0);
  CHECK(sys_statfs("/tmp/mnt", &sf) == 0 && sf.blocks == 512 && sf.bfree == 512);
  struct kstat st;
  CHECK(sys_stat("/tmp/mnt", &st) == 0 && (st.mode & 0777) == 0700);
  CHECK(contains(slurp("/proc/mounts"), "none /tmp/mnt tmpfs rw,relatime,size=2048k,mode=700 0 0"));
  int fd = (int)sys_open("/tmp/mnt/f", O_RDWR | O_CREAT, 0644);
  CHECK(fd >= 0);
  CHECK(sys_umount2("/tmp/mnt", 0) == -EBUSY);
  CHECK(sys_rmdir("/tmp/mnt") == -EBUSY);
  sys_close(fd);
  // Remounted read-only, the filesystem refuses writes.
  CHECK(sys_mount(NULL, "/tmp/mnt", NULL, MS_REMOUNT | MS_RDONLY, NULL) == 0);
  CHECK(sys_open("/tmp/mnt/g", O_RDWR | O_CREAT, 0644) == -EROFS);
  CHECK(sys_statfs("/tmp/mnt", &sf) == 0 && (sf.flags & 1));
  CHECK(sys_umount2("/tmp/mnt", 0) == 0);
  CHECK(sys_access("/tmp/mnt/f", 0) == -ENOENT);
  CHECK(sys_umount2("/tmp/mnt", 0) == -EINVAL);

  // A read-only bind mount; the source stays writable.
  CHECK(sys_mkdir("/tmp/bsrc", 0755) == 0);
  write_file("/tmp/bsrc/file", "bound\n");
  CHECK(sys_mount("/tmp/bsrc", "/tmp/mnt", NULL, MS_BIND, NULL) == 0);
  CHECK(strcmp(slurp("/tmp/mnt/file"), "bound\n") == 0);
  CHECK(sys_mount(NULL, "/tmp/mnt", NULL, MS_REMOUNT | MS_BIND | MS_RDONLY, NULL) == 0);
  CHECK(sys_open("/tmp/mnt/new", O_RDWR | O_CREAT, 0644) == -EROFS);
  write_file("/tmp/bsrc/new", "via source\n");
  CHECK(strcmp(slurp("/tmp/mnt/new"), "via source\n") == 0);
  CHECK(contains(slurp("/proc/self/mountinfo"), " /tmp/bsrc /tmp/mnt ro,relatime - rootfs /dev/root rw"));
  CHECK(sys_umount2("/tmp/mnt", MNT_DETACH) == 0);

  // proc can be mounted again; unknown types are refused.
  CHECK(sys_mount("proc", "/tmp/mnt", "proc", 0, NULL) == 0);
  CHECK(sys_access("/tmp/mnt/self/stat", 0) == 0);
  CHECK(sys_umount2("/tmp/mnt", 0) == 0);
  CHECK(sys_mount("none", "/tmp/mnt", "nosuchfs", 0, NULL) == -ENODEV);
  CHECK(sys_mount("none", "/tmp/no/such/dir", "tmpfs", 0, NULL) == -ENOENT);
  CHECK(sys_umount2("/", 0) == -EBUSY);
  print("mounts ok\n");
}

static void mounts_as_user(void) {
  CHECK(sys_mount("none", "/tmp/mnt", "tmpfs", 0, NULL) == -EPERM);
  CHECK(sys_umount2("/proc", 0) == -EPERM);
  struct kstatfs sf;
  CHECK(sys_statfs("/", &sf) == 0);
}

// --- names and the clock ---------------------------------------------------------------------

static void test_names_and_clock(void) {
  static char uts[6 * 65], saved[6 * 65];
  CHECK(sys_uname(saved) == 0);
  CHECK(sys_sethostname("box-two", 7) == 0);
  CHECK(sys_setdomainname("example.org", 11) == 0);
  CHECK(sys_uname(uts) == 0 && strcmp(uts + 65, "box-two") == 0 && strcmp(uts + 5 * 65, "example.org") == 0);
  CHECK(strcmp(slurp("/proc/sys/kernel/hostname"), "box-two\n") == 0);
  char long_name[80];
  memset(long_name, 'x', sizeof long_name);
  CHECK(sys_sethostname(long_name, 65) == -EINVAL);
  CHECK(sys_sethostname(saved + 65, strlen(saved + 65)) == 0);
  CHECK(sys_setdomainname(saved + 5 * 65, strlen(saved + 5 * 65)) == 0);

  // A clock's readings rise from one to the next, however coarse the host's clock is (musl makes
  // DNS query ids of the nanoseconds: the two queries of a lookup must not get the same one).
  for (int clk = CLOCK_REALTIME; clk <= CLOCK_MONOTONIC; clk++) {
    struct ktimespec last, now;
    CHECK(sys_clock_gettime(clk, &last) == 0);
    for (int i = 0; i < 2000; i++) {
      CHECK(sys_clock_gettime(clk, &now) == 0);
      CHECK(now.sec > last.sec || (now.sec == last.sec && now.nsec > last.nsec));
      last = now;
    }
  }

  // The wall clock moves; the monotonic clock does not; file times follow the wall clock.
  struct ktimespec before, mono0, mono1, set, after;
  CHECK(sys_clock_gettime(CLOCK_REALTIME, &before) == 0 && sys_clock_gettime(CLOCK_MONOTONIC, &mono0) == 0);
  set.sec = before.sec + 86400 * 365;
  set.nsec = 0;
  CHECK(sys_clock_settime(CLOCK_REALTIME, &set) == 0);
  CHECK(sys_clock_gettime(CLOCK_REALTIME, &after) == 0 && sys_clock_gettime(CLOCK_MONOTONIC, &mono1) == 0);
  CHECK(after.sec >= set.sec && after.sec < set.sec + 5);
  CHECK(mono1.sec - mono0.sec < 5);
  write_file("/tmp/clock-file", "t");
  struct kstat st;
  CHECK(sys_stat("/tmp/clock-file", &st) == 0 && st.mtime_sec >= set.sec && st.mtime_sec < set.sec + 5);
  set.sec = before.sec;
  CHECK(sys_clock_settime(CLOCK_REALTIME, &set) == 0);
  CHECK(sys_clock_settime(CLOCK_MONOTONIC, &set) == -EINVAL);
  set.nsec = 1000000000;
  CHECK(sys_clock_settime(CLOCK_REALTIME, &set) == -EINVAL);
  print("names and clock ok\n");
}

// --- the kernel's clocks ---------------------------------------------------------------------

static i64 ms_of(const struct ktimespec *t) { return t->sec * 1000 + t->nsec / 1000000; }

// A process's clocks are the kernel's, in whatever worker it runs: CLOCK_MONOTONIC the uptime, CLOCK_REALTIME the
// time the kernel stamps a file with. A worker started after the host's wall clock was set reads a host clock of
// its own that much ahead (Chromium: docs/architecture.md, 浏览器差异). To a tenth of a second: /proc/uptime counts
// hundredths. A box's wall clock follows the host's (a step every half minute on a workstation): one that moved
// between the readings is read again.
static void test_kernel_clocks(void) {
  char path[32] = "/tmp/kernel-clock-";
  usize n = strlen(path);
  for (i64 pid = sys_getpid(); pid > 0; pid /= 10) path[n++] = (char)('0' + pid % 10);
  path[n] = 0;
  for (int tries = 0;; tries++) {
    struct ktimespec m0, r0, m1, r1;
    struct kstat st;
    CHECK(sys_clock_gettime(CLOCK_MONOTONIC, &m0) == 0 && sys_clock_gettime(CLOCK_REALTIME, &r0) == 0);
    const char *up = slurp("/proc/uptime");
    i64 up_ms = 0;
    for (; *up != ' '; up++)
      if (*up != '.') up_ms = up_ms * 10 + (*up - '0');
    up_ms *= 10;
    write_file(path, "t");
    CHECK(sys_stat(path, &st) == 0 && sys_unlink(path) == 0);
    CHECK(sys_clock_gettime(CLOCK_MONOTONIC, &m1) == 0 && sys_clock_gettime(CLOCK_REALTIME, &r1) == 0);
    i64 stamp = st.mtime_sec * 1000 + st.mtime_nsec / 1000000;
    int mono = up_ms >= ms_of(&m0) - 100 && up_ms <= ms_of(&m1) + 100;
    int real = stamp >= ms_of(&r0) - 100 && stamp <= ms_of(&r1) + 100;
    if (mono && real) break;
    if (tries == 2) {
      eprint("CLOCK_MONOTONIC %l ms, uptime %l ms; CLOCK_REALTIME %l ms, stamped %l ms\n", ms_of(&m0), up_ms, ms_of(&r0), stamp);
      CHECK(mono && real);
    }
  }
  print("kernel clocks ok\n");
}

static void names_as_user(void) {
  CHECK(sys_sethostname("nope", 4) == -EPERM);
  CHECK(sys_setdomainname("nope", 4) == -EPERM);
  struct ktimespec ts = {1000000000, 0};
  CHECK(sys_clock_settime(CLOCK_REALTIME, &ts) == -EPERM);
}

// --- scheduling --------------------------------------------------------------------------------

WALI(SYS_sched_setparam) i64 sys_sched_setparam(int pid, const int *param);

static void test_sched(void) {
  int prio = 0;
  CHECK(sys_sched_getscheduler(0) == SCHED_OTHER);
  CHECK(sys_sched_getparam(0, &prio) == 0 && prio == 0);
  CHECK(sys_sched_setscheduler(0, SCHED_BATCH, &prio) == 0 && sys_sched_getscheduler(0) == SCHED_BATCH);
  int pid = (int)sys_fork();
  if (pid == 0) exit(sys_sched_getscheduler(0) == SCHED_BATCH ? 0 : 1);
  reap(pid);
  prio = 1;
  CHECK(sys_sched_setscheduler(0, SCHED_OTHER, &prio) == -EINVAL);
  prio = 10;
  CHECK(sys_sched_setscheduler(0, SCHED_FIFO, &prio) == -EPERM);
  prio = 0;
  CHECK(sys_sched_setscheduler(0, SCHED_OTHER, &prio) == 0);
  CHECK(sys_sched_getscheduler(999999) == -ESRCH);
  CHECK(sys_sched_get_priority_max(SCHED_FIFO) == 99 && sys_sched_get_priority_min(SCHED_FIFO) == 1);
  CHECK(sys_sched_get_priority_max(SCHED_OTHER) == 0 && sys_sched_get_priority_max(42) == -EINVAL);
  struct ktimespec ts;
  CHECK(sys_sched_rr_get_interval(0, &ts) == 0 && ts.sec == 0 && ts.nsec > 0);

  u64 mask = 0;
  CHECK(sys_sched_getaffinity(0, sizeof mask, &mask) == 8 && (mask & 1));
  u64 one = 1, zero = 0;
  CHECK(sys_sched_setaffinity(0, sizeof one, &one) == 0);
  CHECK(sys_sched_getaffinity(0, sizeof mask, &mask) == 8 && mask == 1);
  CHECK(sys_sched_setaffinity(0, sizeof zero, &zero) == -EINVAL);
  CHECK(sys_sched_getaffinity(0, 4, &mask) == -EINVAL);

  // Process 1 (init) has no thread of its own, yet scheduling queries and root updates still reach it.
  CHECK(sys_sched_getscheduler(1) == SCHED_OTHER);
  prio = 99;
  CHECK(sys_sched_getparam(1, &prio) == 0 && prio == 0);
  ts.sec = 99;
  ts.nsec = 0;
  CHECK(sys_sched_rr_get_interval(1, &ts) == 0 && ts.sec == 0 && ts.nsec > 0);
  mask = 0;
  CHECK(sys_sched_getaffinity(1, sizeof mask, &mask) == 8 && (mask & 1));
  u64 orig1 = mask;
  CHECK(sys_sched_setaffinity(1, sizeof one, &one) == 0);
  mask = 0;
  CHECK(sys_sched_getaffinity(1, sizeof mask, &mask) == 8 && mask == 1);
  CHECK(sys_sched_setaffinity(1, sizeof orig1, &orig1) == 0);
  prio = 0;
  CHECK(sys_sched_setscheduler(1, SCHED_BATCH, &prio) == 0 && sys_sched_getscheduler(1) == SCHED_BATCH);
  CHECK(sys_sched_setparam(1, &prio) == 0);
  CHECK(sys_sched_setscheduler(1, SCHED_OTHER, &prio) == 0 && sys_sched_getscheduler(1) == SCHED_OTHER);

  // Nice values: the raw syscall returns 20 - nice; children inherit them.
  CHECK(sys_getpriority(0, 0) == 20);
  CHECK(sys_setpriority(0, 0, 5) == 0 && sys_getpriority(0, 0) == 15);
  CHECK(contains(slurp("/proc/self/stat"), " 25 5 1 0 "));
  pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(sys_getpriority(0, 0) == 15);
    CHECK(sys_setuid(1000) == 0);
    CHECK(sys_setpriority(0, 0, 3) == -EACCES);
    CHECK(sys_setpriority(0, 0, 10) == 0 && sys_getpriority(0, 0) == 10);
    CHECK(sys_setpriority(0, 1, 10) == -EPERM);
    int p1 = 99;
    CHECK(sys_sched_getscheduler(1) == SCHED_OTHER);
    CHECK(sys_sched_getparam(1, &p1) == 0 && p1 == 0);
    CHECK(sys_sched_setscheduler(1, SCHED_BATCH, &p1) == -EPERM);
    CHECK(sys_sched_setparam(1, &p1) == -EPERM);
    CHECK(sys_sched_setaffinity(1, sizeof one, &one) == -EPERM);
    exit(0);
  }
  reap(pid);
  CHECK(sys_setpriority(0, 0, 0) == 0);
  CHECK(sys_getpriority(0, 999999) == -ESRCH && sys_getpriority(7, 0) == -EINVAL);
  print("sched ok\n");
}

// --- what a box refuses ---------------------------------------------------------------------------

static void test_refused(void) {
  write_file("/tmp/swapfile", "not swap");
  CHECK(sys_reboot((int)0xfee1dead, 672274793, 0x01234567, NULL) == -EPERM);
  CHECK(sys_reboot(1, 2, 0x01234567, NULL) == -EINVAL);
  CHECK(sys_reboot((int)0xfee1dead, 672274793, 0, NULL) == 0); // CAD off
  CHECK(sys_swapon("/tmp/swapfile", 0) == -EINVAL);
  CHECK(sys_swapon("/tmp/no-swap", 0) == -ENOENT);
  CHECK(sys_swapoff("/tmp/swapfile") == -EINVAL);
  CHECK(sys_acct(NULL) == 0);
  CHECK(sys_acct("/tmp/swapfile") == -EPERM);
  CHECK(sys_pivot_root("/tmp", "/tmp") == -EINVAL);
  CHECK(sys_unshare(0) == 0);
  CHECK(sys_unshare(0x20000 /* CLONE_NEWNS */) == -EINVAL);
  CHECK(sys_setns(99, 0) == -EBADF);
  CHECK(sys_setns(0, 0) == -EINVAL);

  // Hints that succeed or fail as Linux's do.
  int fd = (int)sys_open("/tmp/swapfile", O_RDONLY, 0);
  int p[2];
  CHECK(sys_pipe(p) == 0);
  CHECK(sys_readahead(fd, 0, 4096) == 0 && sys_readahead(p[0], 0, 1) == -EINVAL);
  CHECK(sys_fadvise(fd, 0, 0, 3) == 0 && sys_fadvise(p[0], 0, 0, 3) == -ESPIPE && sys_fadvise(fd, 0, 0, 9) == -EINVAL);
  CHECK(sys_syncfs(fd) == 0 && sys_syncfs(99) == -EBADF);
  sys_close(fd);
  sys_close(p[0]);
  sys_close(p[1]);
  static u8 timex[208];
  memset(timex, 0, sizeof timex);
  CHECK(sys_adjtimex(timex) == 5 /* TIME_ERROR: not synchronised */);
  print("refused ok\n");
}

static void refused_as_user(void) {
  CHECK(sys_reboot((int)0xfee1dead, 672274793, 0x01234567, NULL) == -EPERM);
  CHECK(sys_swapon("/tmp/swapfile", 0) == -EPERM);
  CHECK(sys_acct(NULL) == -EPERM);
  CHECK(sys_unshare(0x20000) == -EPERM);
  static u8 timex[208];
  memset(timex, 0, sizeof timex);
  CHECK(sys_adjtimex(timex) == 5);
  *(u32 *)timex = 1; // ADJ_OFFSET
  CHECK(sys_adjtimex(timex) == -EPERM);
}

// --- signalfd and sigtimedwait ------------------------------------------------------------------

static void test_signalfd(void) {
  u64 mask = SIGMASK(SIGUSR1) | SIGMASK(SIGCHLD);
  CHECK(sys_rt_sigprocmask(SIG_BLOCK, &mask, NULL, 8) == 0);
  CHECK(sys_signalfd4(-1, &mask, 8, 0x40) == -EINVAL);
  int sfd = (int)sys_signalfd4(-1, &mask, 8, SFD_NONBLOCK);
  CHECK(sfd >= 0);
  struct ksignalfd_siginfo si[2];
  CHECK(sys_read(sfd, si, sizeof si) == -EAGAIN);
  CHECK(sys_read(sfd, si, 16) == -EINVAL);

  // A blocked signal is pending until the signalfd takes it; poll and epoll see it.
  struct kpollfd pfd = {sfd, POLLIN, 0};
  CHECK(sys_poll(&pfd, 1, 0) == 0);
  CHECK(sys_kill((int)sys_getpid(), SIGUSR1) == 0);
  CHECK(sys_poll(&pfd, 1, 0) == 1 && (pfd.revents & POLLIN));
  int ep = (int)sys_epoll_create1(0);
  struct kepoll_event ev = {EPOLLIN, 7}, out;
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_ADD, sfd, &ev) == 0);
  CHECK(sys_epoll_wait(ep, &out, 1, 0) == 1 && out.data == 7);
  CHECK(sys_read(sfd, si, sizeof si) == 128 && si[0].signo == SIGUSR1 && si[0].code == 0);
  CHECK(sys_epoll_wait(ep, &out, 1, 0) == 0);

  // SIGCHLD of an exiting child, although its action is to be ignored, and a blocking read.
  int pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(50);
    exit(0);
  }
  CHECK(sys_epoll_wait(ep, &out, 1, 5000) == 1);
  CHECK(sys_read(sfd, si, sizeof si[0]) == 128 && si[0].signo == SIGCHLD);
  reap(pid);
  CHECK(sys_fcntl(sfd, F_SETFL, 0) == 0);
  pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(50);
    sys_kill((int)sys_getppid(), SIGUSR1);
    exit(0);
  }
  // One record at a time: the child's SIGCHLD may be pending by now as well.
  CHECK(sys_read(sfd, si, sizeof si[0]) == 128 && si[0].signo == SIGUSR1);
  reap(pid);

  // The mask of an existing signalfd can be replaced.
  u64 usr2 = SIGMASK(SIGUSR2);
  CHECK(sys_signalfd4(sfd, &usr2, 8, 0) == sfd);
  CHECK(sys_signalfd4(ep, &usr2, 8, 0) == -EINVAL);

  // sigtimedwait: a pending signal at once, then a timeout.
  CHECK(sys_kill((int)sys_getpid(), SIGUSR1) == 0);
  u64 one = SIGMASK(SIGUSR1);
  struct ktimespec tmo = {0, 20 * 1000000};
  static u8 info[128];
  CHECK(sys_rt_sigtimedwait(&one, info, &tmo, 8) == SIGUSR1 && *(int *)info == SIGUSR1);
  CHECK(sys_rt_sigtimedwait(&one, info, &tmo, 8) == -EAGAIN);
  sys_close(ep);
  sys_close(sfd);
  CHECK(sys_rt_sigprocmask(SIG_UNBLOCK, &mask, NULL, 8) == 0);
  print("signalfd ok\n");
}

int app_main(int argc, char **argv) {
  test_kernel_clocks();
  // `sysmisc kernel-clocks`: that alone (tests/e2e/steps/10-clock.mjs, in workers started after the host set its clock).
  if (argc == 2 && strcmp(argv[1], "kernel-clocks") == 0) return 0;
  test_sendfile();
  test_unix_dgram();
  test_klog();
  as_user(klog_as_user);
  test_init();
  test_mounts();
  as_user(mounts_as_user);
  test_names_and_clock();
  as_user(names_as_user);
  test_sched();
  test_refused();
  as_user(refused_as_user);
  test_signalfd();
  print("sysmisc ok\n");
  return 0;
}
