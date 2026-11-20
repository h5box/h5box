// Descriptors and credentials over UNIX sockets (SCM_RIGHTS, SCM_CREDENTIALS),
// copy_file_range, socket options (SO_LINGER, SO_REUSEADDR, SO_REUSEPORT,
// SO_RCVTIMEO, SO_SNDTIMEO), the kernel's named semaphores (what the patched
// wali-musl's sem_open() uses), the write-back of shared file mappings, and
// the memory a box reports.
//
//   gaps                 all of it; prints "gaps ok"
//   gaps memory          prints the total memory sysinfo() and /proc/meminfo agree on
//   gaps reset PORT      connects to 10.0.2.2:PORT (the host, through the network
//                        backend), sends "x" and closes with SO_LINGER at zero
//   gaps map FILE [GO]   maps the first 16 bytes of FILE shared and writes "during" there (prints
//                        "map: during"); once the file GO is there (at once without it), " after"
//                        behind it; then prints what msync() and munmap() return (a mount whose
//                        changes need a grant)
#include "wali.h"

#define SO_LINGER 13
#define SO_PASSCRED 16
#define SO_RCVTIMEO 20
#define SO_SNDTIMEO 21
#define SO_REUSEPORT 15
#define SCM_RIGHTS 1
#define SCM_CREDENTIALS 2
#define MSG_CTRUNC 0x8
#define MSG_NOSIGNAL 0x4000
#define MSG_CMSG_CLOEXEC 0x40000000
#define ECONNRESET 104
#define ETOOMANYREFS 109
#define ETIMEDOUT 110
#define EOVERFLOW 75
#define RLIMIT_NOFILE 7
#define MS_SYNC 4

struct kcmsghdr {
  u32 len, pad;
  i32 level, type;
};
struct klinger {
  i32 onoff, linger;
};
struct ktimeval {
  i64 sec, usec;
};
struct ksysinfo {
  i64 uptime;
  u64 loads[3], totalram, freeram, sharedram, bufferram, totalswap, freeswap;
  u16 procs, pad;
  u32 pad2;
  u64 totalhigh, freehigh;
  u32 mem_unit;
};
struct krlimit {
  u64 cur, max;
};

WALI(SYS_getsockopt) i64 sys_getsockopt(int fd, int level, int name, void *value, u32 *len);
WALI(SYS_copy_file_range) i64 sys_copy_file_range(int in, i64 *off_in, int out, i64 *off_out, usize len, u32 flags);
WALI(SYS_sysinfo) i64 sys_sysinfo(struct ksysinfo *info);
WALI(SYS_prlimit64) i64 sys_prlimit64(int pid, int resource, const struct krlimit *new, struct krlimit *old);
WALI(SYS_msync) i64 sys_msync(void *addr, usize len, int flags);
WALI(SYS_h5box_sem_wait) i64 h5box_sem_wait(void *sem, const struct ktimespec *at, int flags);
WALI(SYS_h5box_sem_post) i64 h5box_sem_post(void *sem);
WALI(SYS_h5box_sem_getvalue) i64 h5box_sem_getvalue(void *sem);

#define CMSG_SPACE(n) (sizeof(struct kcmsghdr) + (((n) + 7) & ~7u))

static i64 now_ms(int clock) {
  struct ktimespec ts;
  CHECK(sys_clock_gettime(clock, &ts) == 0);
  return ts.sec * 1000 + ts.nsec / 1000000;
}

static void reap(int pid) {
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

// --- descriptor passing ------------------------------------------------------------------

static u8 ctl[2048];
static struct kmsghdr last;

/** sendmsg() of `len` bytes with `n` descriptors (none: no control data). */
static i64 send_fds(int sock, const char *data, usize len, const int *fds, int n) {
  struct kiovec iov = {(void *)data, len};
  struct kmsghdr m;
  memset(&m, 0, sizeof m);
  m.iov = &iov;
  m.iovlen = 1;
  if (n > 0) {
    struct kcmsghdr *c = (struct kcmsghdr *)ctl;
    memset(ctl, 0, sizeof ctl);
    c->len = sizeof *c + 4 * (u32)n;
    c->level = SOL_SOCKET;
    c->type = SCM_RIGHTS;
    memcpy(c + 1, fds, 4 * (usize)n);
    m.control = ctl;
    m.controllen = (u32)CMSG_SPACE(4 * (usize)n);
  }
  return sys_sendmsg(sock, &m, 0);
}

/** recvmsg() into `buf` with room for `room` bytes of control data; the descriptors received go to `fds`. */
static i64 recv_fds(int sock, char *buf, usize len, usize room, int *fds, int *nfds, int flags) {
  struct kiovec iov = {buf, len};
  memset(&last, 0, sizeof last);
  memset(ctl, 0xee, sizeof ctl);
  last.iov = &iov;
  last.iovlen = 1;
  last.control = room ? ctl : NULL;
  last.controllen = (u32)room;
  i64 r = sys_recvmsg(sock, &last, flags);
  *nfds = 0;
  if (r < 0) return r;
  for (u32 off = 0; off + sizeof(struct kcmsghdr) <= last.controllen;) {
    struct kcmsghdr *c = (struct kcmsghdr *)(ctl + off);
    if (c->level == SOL_SOCKET && c->type == SCM_RIGHTS) {
      int n = (int)(c->len - sizeof *c) / 4;
      memcpy(fds + *nfds, c + 1, 4 * (usize)n);
      *nfds += n;
    }
    off += (c->len + 7) & ~7u;
  }
  return r;
}

/** A pipe's read end sees EOF: every write end, wherever it was, is closed. */
static int at_eof(int rfd) {
  CHECK(sys_fcntl(rfd, F_SETFL, O_NONBLOCK) == 0);
  char c;
  return sys_read(rfd, &c, 1) == 0;
}

static void test_rights(void) {
  char buf[64];
  int fds[8], n, sv[2], p[2];

  // A pipe's write end goes over a socket pair and works on the other side.
  CHECK(sys_socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  CHECK(sys_pipe(p) == 0);
  CHECK(send_fds(sv[0], "x", 1, &p[1], 1) == 1);
  sys_close(p[1]);
  CHECK(recv_fds(sv[1], buf, sizeof buf, CMSG_SPACE(4), fds, &n, 0) == 1 && buf[0] == 'x' && n == 1);
  struct kcmsghdr *c = (struct kcmsghdr *)ctl;
  CHECK(c->len == 20 && c->level == SOL_SOCKET && c->type == SCM_RIGHTS && last.controllen == 24 && last.flags == 0);
  CHECK(fds[0] > 2 && fds[0] != p[0]);
  CHECK(sys_write(fds[0], "hello", 5) == 5);
  CHECK(sys_read(p[0], buf, sizeof buf) == 5 && !memcmp(buf, "hello", 5));
  CHECK((sys_fcntl(fds[0], F_GETFD, 0) & FD_CLOEXEC) == 0);
  sys_close(fds[0]);
  CHECK(at_eof(p[0]));
  sys_close(p[0]);

  // A read stops after data that carried descriptors; data before it comes along.
  CHECK(sys_pipe(p) == 0);
  int two[2] = {p[1], p[1]};
  CHECK(sys_write(sv[0], "pre", 3) == 3);
  CHECK(send_fds(sv[0], "ab", 2, two, 2) == 2);
  CHECK(sys_write(sv[0], "cd", 2) == 2);
  CHECK(recv_fds(sv[1], buf, sizeof buf, sizeof ctl, fds, &n, MSG_CMSG_CLOEXEC) == 5 && !memcmp(buf, "preab", 5) && n == 2);
  CHECK(sys_fcntl(fds[0], F_GETFD, 0) & FD_CLOEXEC);
  CHECK(sys_read(sv[1], buf, sizeof buf) == 2 && !memcmp(buf, "cd", 2));
  sys_close(fds[0]);
  sys_close(fds[1]);

  // Too little room: what fits is installed, the rest closed, MSG_CTRUNC.
  int three[3] = {p[1], p[1], p[1]};
  CHECK(send_fds(sv[0], "t", 1, three, 3) == 1);
  CHECK(recv_fds(sv[1], buf, sizeof buf, sizeof(struct kcmsghdr) + 4, fds, &n, 0) == 1 && n == 1 && (last.flags & MSG_CTRUNC));
  sys_close(fds[0]);
  // read() has no room at all: the descriptors are closed.
  CHECK(send_fds(sv[0], "r", 1, &p[1], 1) == 1);
  CHECK(sys_read(sv[1], buf, sizeof buf) == 1 && buf[0] == 'r');
  // Descriptors in flight to a socket that is closed are closed too.
  CHECK(send_fds(sv[0], "z", 1, &p[1], 1) == 1);
  sys_close(p[1]);
  sys_close(sv[1]);
  CHECK(at_eof(p[0]));
  sys_close(p[0]);
  sys_close(sv[0]);

  // A socket in flight on itself is collected when nothing else refers to it.
  CHECK(sys_socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  CHECK(sys_pipe(p) == 0);
  int cyc[2] = {sv[1], p[1]};
  CHECK(send_fds(sv[0], "c", 1, cyc, 2) == 1);
  sys_close(p[1]);
  sys_close(sv[0]);
  sys_close(sv[1]);
  CHECK(at_eof(p[0]));
  sys_close(p[0]);

  // Errors: a bad descriptor, too many, a socket that is not UNIX-domain.
  CHECK(sys_socketpair(AF_UNIX, SOCK_DGRAM, 0, sv) == 0);
  int bad = 999;
  CHECK(send_fds(sv[0], "e", 1, &bad, 1) == -EBADF);
  int many[254];
  for (int i = 0; i < 254; i++) many[i] = 0;
  CHECK(send_fds(sv[0], "e", 1, many, 254) == -EINVAL);
  int udp = (int)sys_socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(send_fds(udp, "e", 1, &sv[0], 1) == -EINVAL);
  sys_close(udp);

  // Datagrams carry their own descriptors.
  CHECK(sys_pipe(p) == 0);
  CHECK(send_fds(sv[0], "d1", 2, &p[1], 1) == 2);
  CHECK(send_fds(sv[0], "d2", 2, NULL, 0) == 2);
  CHECK(recv_fds(sv[1], buf, sizeof buf, sizeof ctl, fds, &n, 0) == 2 && !memcmp(buf, "d1", 2) && n == 1);
  CHECK(recv_fds(sv[1], buf, sizeof buf, sizeof ctl, fds + 1, &n, 0) == 2 && !memcmp(buf, "d2", 2) && n == 0);
  sys_close(fds[0]);
  sys_close(p[1]);
  CHECK(at_eof(p[0]));
  sys_close(p[0]);

  // SO_PASSCRED: the sender's pid, uid and gid come with what is received.
  int one = 1;
  CHECK(sys_setsockopt(sv[1], SOL_SOCKET, SO_PASSCRED, &one, 4) == 0);
  CHECK(sys_write(sv[0], "w", 1) == 1);
  CHECK(recv_fds(sv[1], buf, sizeof buf, sizeof ctl, fds, &n, 0) == 1 && n == 0);
  c = (struct kcmsghdr *)ctl;
  i32 *cred = (i32 *)(c + 1);
  CHECK(c->len == 28 && c->type == SCM_CREDENTIALS && cred[0] == (i32)sys_getpid() && cred[1] == 0 && cred[2] == 0);
  sys_close(sv[0]);
  sys_close(sv[1]);

  // Between processes: a child hands its pipe end to the parent.
  CHECK(sys_socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    int q[2];
    CHECK(sys_pipe(q) == 0);
    CHECK(sys_write(q[1], "from the child", 14) == 14);
    sys_close(q[1]);
    CHECK(send_fds(sv[1], "k", 1, &q[0], 1) == 1);
    exit(0);
  }
  CHECK(recv_fds(sv[0], buf, sizeof buf, sizeof ctl, fds, &n, 0) == 1 && n == 1);
  reap(pid);
  CHECK(sys_read(fds[0], buf, sizeof buf) == 14 && !memcmp(buf, "from the child", 14));
  sys_close(fds[0]);

  // A user other than root may have no more descriptors in flight than RLIMIT_NOFILE.
  pid = (int)sys_fork();
  if (pid == 0) {
    struct krlimit lim = {16, 16};
    CHECK(sys_prlimit64(0, RLIMIT_NOFILE, &lim, NULL) == 0);
    CHECK(sys_setuid(1000) == 0);
    int ten[10];
    for (int i = 0; i < 10; i++) ten[i] = 0;
    CHECK(send_fds(sv[1], "1", 1, ten, 10) == 1);
    CHECK(send_fds(sv[1], "2", 1, ten, 10) == -ETOOMANYREFS);
    exit(0);
  }
  reap(pid);
  CHECK(recv_fds(sv[0], buf, sizeof buf, sizeof ctl, fds, &n, 0) == 1 && n == 10);
  for (int i = 0; i < n; i++) sys_close(fds[i]);
  sys_close(sv[0]);
  sys_close(sv[1]);
  print("rights ok\n");
}

// --- copy_file_range -----------------------------------------------------------------------

static void test_copy_file_range(void) {
  char buf[64];
  int src = (int)sys_open("/tmp/cfr-src", O_RDWR | O_CREAT | O_TRUNC, 0644);
  int dst = (int)sys_open("/tmp/cfr-dst", O_RDWR | O_CREAT | O_TRUNC, 0644);
  CHECK(src >= 0 && dst >= 0);
  CHECK(sys_write(src, "0123456789abcdef", 16) == 16);
  CHECK(sys_lseek(src, 0, SEEK_SET) == 0);
  // From and to the file positions, which advance; at the end, 0.
  CHECK(sys_copy_file_range(src, NULL, dst, NULL, 100, 0) == 16);
  CHECK(sys_lseek(src, 0, SEEK_CUR) == 16 && sys_lseek(dst, 0, SEEK_CUR) == 16);
  CHECK(sys_copy_file_range(src, NULL, dst, NULL, 100, 0) == 0);
  // Given offsets advance instead, the positions stay.
  i64 in = 4, out = 0;
  CHECK(sys_copy_file_range(src, &in, dst, &out, 4, 0) == 4 && in == 8 && out == 4);
  CHECK(sys_lseek(src, 0, SEEK_CUR) == 16 && sys_lseek(dst, 0, SEEK_CUR) == 16);
  CHECK(sys_pread(dst, buf, sizeof buf, 0) == 16 && !memcmp(buf, "4567456789abcdef", 16));
  // Within one file, ranges that do not overlap.
  in = 0, out = 16;
  CHECK(sys_copy_file_range(dst, &in, dst, &out, 8, 0) == 8);
  in = 0, out = 4;
  CHECK(sys_copy_file_range(dst, &in, dst, &out, 8, 0) == -EINVAL);
  CHECK(sys_pread(dst, buf, sizeof buf, 0) == 24 && !memcmp(buf + 16, "45674567", 8));
  // Errors: flags, O_APPEND, a pipe, a directory, a descriptor open for reading only.
  CHECK(sys_copy_file_range(src, NULL, dst, NULL, 1, 1) == -EINVAL);
  int app = (int)sys_open("/tmp/cfr-dst", O_WRONLY | O_APPEND, 0);
  CHECK(sys_copy_file_range(src, &in, app, NULL, 1, 0) == -EBADF);
  sys_close(app);
  int p[2];
  CHECK(sys_pipe(p) == 0);
  in = 0;
  CHECK(sys_copy_file_range(src, &in, p[1], NULL, 1, 0) == -EINVAL);
  int dir = (int)sys_open("/tmp", O_RDONLY | O_DIRECTORY, 0);
  CHECK(sys_copy_file_range(dir, NULL, dst, NULL, 1, 0) == -EISDIR);
  int ro = (int)sys_open("/tmp/cfr-dst", O_RDONLY, 0);
  CHECK(sys_copy_file_range(src, &in, ro, NULL, 1, 0) == -EBADF);
  sys_close(ro);
  sys_close(dir);
  sys_close(p[0]);
  sys_close(p[1]);
  sys_close(src);
  sys_close(dst);
  sys_unlink("/tmp/cfr-src");
  sys_unlink("/tmp/cfr-dst");
  print("copy_file_range ok\n");
}

// --- socket options ------------------------------------------------------------------------

static void addr_of(struct ksockaddr_in *a, int port) {
  memset(a, 0, sizeof *a);
  a->family = AF_INET;
  a->port = htons((u16)port);
  a->addr[0] = 127;
  a->addr[3] = 1;
}

/** A TCP socket bound to `port`, with SO_REUSEADDR and SO_REUSEPORT as asked; returns bind's result in *err. */
static int bound(int port, int reuseaddr, int reuseport, i64 *err) {
  int s = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(s >= 0);
  CHECK(sys_setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &reuseaddr, 4) == 0);
  CHECK(sys_setsockopt(s, SOL_SOCKET, SO_REUSEPORT, &reuseport, 4) == 0);
  struct ksockaddr_in a;
  addr_of(&a, port);
  *err = sys_bind(s, &a, sizeof a);
  return s;
}

static int connect_to(int port) {
  struct ksockaddr_in a;
  addr_of(&a, port);
  int c = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(c >= 0 && sys_connect(c, &a, sizeof a) == 0);
  return c;
}

static void test_sockopts(void) {
  char buf[64];
  i64 err;

  // SO_LINGER at zero: close() resets the connection. The peer reads what
  // was sent, then ECONNRESET (once), then EOF; its writes fail.
  int l = bound(7101, 1, 0, &err);
  CHECK(err == 0 && sys_listen(l, 4) == 0);
  int c = connect_to(7101);
  int s = (int)sys_accept(l, NULL, NULL);
  CHECK(s >= 0);
  struct klinger lg = {1, 0}, got;
  CHECK(sys_setsockopt(c, SOL_SOCKET, SO_LINGER, &lg, sizeof lg) == 0);
  u32 len = sizeof got;
  CHECK(sys_getsockopt(c, SOL_SOCKET, SO_LINGER, &got, &len) == 0 && len == 8 && got.onoff == 1 && got.linger == 0);
  CHECK(sys_write(c, "x", 1) == 1);
  sys_close(c);
  CHECK(sys_read(s, buf, sizeof buf) == 1 && buf[0] == 'x');
  CHECK(sys_read(s, buf, sizeof buf) == -ECONNRESET);
  CHECK(sys_read(s, buf, sizeof buf) == 0);
  CHECK(sys_sendto(s, "y", 1, MSG_NOSIGNAL, NULL, 0) == -EPIPE);
  sys_close(s);
  // A connection nobody accepted is reset when the listener closes.
  c = connect_to(7101);
  sys_close(l);
  CHECK(sys_read(c, buf, sizeof buf) == -ECONNRESET);
  sys_close(c);

  // SO_REUSEADDR: sockets that all set it share a port while none listens,
  // and only one of them may listen.
  int a1 = bound(7102, 1, 0, &err);
  CHECK(err == 0);
  int a2 = bound(7102, 1, 0, &err);
  CHECK(err == 0);
  int a3 = bound(7102, 0, 0, &err);
  CHECK(err == -EADDRINUSE);
  CHECK(sys_listen(a1, 4) == 0);
  CHECK(sys_listen(a2, 4) == -EADDRINUSE);
  int a4 = bound(7102, 1, 0, &err);
  CHECK(err == -EADDRINUSE);
  sys_close(a1);
  sys_close(a2);
  sys_close(a3);
  sys_close(a4);

  // SO_REUSEPORT: listeners share a port and connections are spread over them.
  int r1 = bound(7103, 0, 1, &err);
  CHECK(err == 0 && sys_listen(r1, 16) == 0);
  int r2 = bound(7103, 0, 1, &err);
  CHECK(err == 0 && sys_listen(r2, 16) == 0);
  int r3 = bound(7103, 1, 0, &err);
  CHECK(err == -EADDRINUSE);
  sys_close(r3);
  int conns[8];
  for (int i = 0; i < 8; i++) conns[i] = connect_to(7103);
  int on1 = 0, on2 = 0;
  CHECK(sys_fcntl(r1, F_SETFL, O_NONBLOCK) == 0 && sys_fcntl(r2, F_SETFL, O_NONBLOCK) == 0);
  for (i64 x; (x = sys_accept(r1, NULL, NULL)) >= 0; on1++) sys_close((int)x);
  for (i64 x; (x = sys_accept(r2, NULL, NULL)) >= 0; on2++) sys_close((int)x);
  CHECK(on1 + on2 == 8 && on1 > 0 && on2 > 0);
  for (int i = 0; i < 8; i++) sys_close(conns[i]);
  sys_close(r1);
  sys_close(r2);
  // UDP sockets that set SO_REUSEPORT share a port too.
  int u1 = (int)sys_socket(AF_INET, SOCK_DGRAM, 0), u2 = (int)sys_socket(AF_INET, SOCK_DGRAM, 0);
  int on = 1;
  struct ksockaddr_in ua;
  addr_of(&ua, 7104);
  CHECK(sys_setsockopt(u1, SOL_SOCKET, SO_REUSEPORT, &on, 4) == 0 && sys_bind(u1, &ua, sizeof ua) == 0);
  CHECK(sys_bind(u2, &ua, sizeof ua) == -EADDRINUSE);
  CHECK(sys_setsockopt(u2, SOL_SOCKET, SO_REUSEPORT, &on, 4) == 0 && sys_bind(u2, &ua, sizeof ua) == 0);
  sys_close(u1);
  sys_close(u2);

  // SO_RCVTIMEO and SO_SNDTIMEO: blocking calls give up with EAGAIN.
  int sv[2];
  CHECK(sys_socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  struct ktimeval tv = {0, 50000}, tv2;
  CHECK(sys_setsockopt(sv[0], SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv) == 0);
  len = sizeof tv2;
  CHECK(sys_getsockopt(sv[0], SOL_SOCKET, SO_RCVTIMEO, &tv2, &len) == 0 && len == 16 && tv2.sec == 0 && tv2.usec == 50000);
  i64 t0 = now_ms(CLOCK_MONOTONIC);
  CHECK(sys_read(sv[0], buf, sizeof buf) == -EAGAIN);
  CHECK(now_ms(CLOCK_MONOTONIC) - t0 >= 40);
  CHECK(sys_setsockopt(sv[0], SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv) == 0);
  static char big[512 * 1024];
  i64 n = sys_write(sv[0], big, sizeof big);
  CHECK(n > 0 && n < (i64)sizeof big);
  CHECK(sys_write(sv[0], big, sizeof big) == -EAGAIN);
  tv.usec = 1000000;
  CHECK(sys_setsockopt(sv[0], SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv) == -33 /* EDOM */);
  sys_close(sv[0]);
  sys_close(sv[1]);
  print("sockopts ok\n");
}

// --- named semaphores --------------------------------------------------------------------

/** What sem_open() does: a file in /dev/shm holding a sem_t with the initial value, mapped shared. */
static void *sem_file(const char *path, i32 value) {
  int fd = (int)sys_open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  CHECK(fd >= 0);
  i32 sem[8] = {value};
  CHECK(sys_write(fd, sem, sizeof sem) == sizeof sem);
  i64 p = sys_mmap(NULL, sizeof sem, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK(p > 0);
  sys_close(fd);
  return (void *)(usize)p;
}

static void test_semaphores(void) {
  void *sem = sem_file("/dev/shm/sem.gaps", 1);
  CHECK(h5box_sem_getvalue(sem) == 1);
  CHECK(h5box_sem_wait(sem, NULL, 1) == 0);
  CHECK(h5box_sem_wait(sem, NULL, 1) == -EAGAIN);
  CHECK(h5box_sem_getvalue(sem) == 0);
  // A timed wait gives up at its (absolute, CLOCK_REALTIME) time.
  struct ktimespec at;
  CHECK(sys_clock_gettime(CLOCK_REALTIME, &at) == 0);
  at.nsec += 30000000;
  if (at.nsec >= 1000000000) at.sec++, at.nsec -= 1000000000;
  CHECK(h5box_sem_wait(sem, &at, 0) == -ETIMEDOUT);
  // A child inherits the mapping and waits; the parent's post wakes it.
  int pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(h5box_sem_wait(sem, NULL, 0) == 0);
    CHECK(h5box_sem_post(sem) == 0);
    CHECK(h5box_sem_post(sem) == 0);
    exit(0);
  }
  sleep_ms(30);
  CHECK(h5box_sem_post(sem) == 0);
  reap(pid);
  CHECK(h5box_sem_getvalue(sem) == 2);
  // The count belongs to the file: another mapping of it sees the same.
  CHECK(sys_munmap(sem, 32) == 0);
  int fd = (int)sys_open("/dev/shm/sem.gaps", O_RDWR, 0);
  sem = (void *)(usize)sys_mmap(NULL, 32, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  sys_close(fd);
  CHECK(h5box_sem_getvalue(sem) == 2);
  // Not a semaphore: an address outside a shared file mapping.
  i32 local[8] = {1};
  CHECK(h5box_sem_post(local) == -EINVAL);
  CHECK(sys_unlink("/dev/shm/sem.gaps") == 0);
  CHECK(h5box_sem_getvalue(sem) == 2);
  sys_munmap(sem, 32);
  void *max = sem_file("/dev/shm/sem.max", 0x7fffffff);
  CHECK(h5box_sem_post(max) == -EOVERFLOW);
  sys_munmap(max, 32);
  sys_unlink("/dev/shm/sem.max");
  print("semaphores ok\n");
}

// A shared file mapping is each process's own copy; msync(), munmap() and
// exit write back only the bytes that changed, so processes that change
// different parts of a file all leave their changes in it.
static void test_shared_file_mapping(void) {
  static char dots[8192];
  char buf[16];
  memset(dots, '.', sizeof dots);
  int fd = (int)sys_open("/tmp/gaps-map", O_RDWR | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0 && sys_write(fd, dots, sizeof dots) == sizeof dots);
  char *m = (char *)(usize)sys_mmap(NULL, sizeof dots, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  for (int k = 0; k < 2; k++) {
    int pid = (int)sys_fork();
    if (pid == 0) {
      memset(m + k * 4096, 'a' + k, 10);
      exit(0);
    }
    reap(pid);
  }
  CHECK(m[0] == '.' && m[4096] == '.');
  CHECK(sys_pread(fd, buf, 10, 0) == 10 && !memcmp(buf, "aaaaaaaaaa", 10));
  CHECK(sys_pread(fd, buf, 10, 4096) == 10 && !memcmp(buf, "bbbbbbbbbb", 10));
  m[100] = 'p';
  CHECK(sys_msync(m, sizeof dots, MS_SYNC) == 0);
  CHECK(sys_pread(fd, buf, 1, 100) == 1 && buf[0] == 'p');
  CHECK(sys_munmap(m, sizeof dots) == 0);
  CHECK(sys_pread(fd, buf, 10, 0) == 10 && !memcmp(buf, "aaaaaaaaaa", 10));
  // A read-only shared mapping is never written back.
  m = (char *)(usize)sys_mmap(NULL, sizeof dots, PROT_READ, MAP_SHARED, fd, 0);
  m[200] = 'r';
  CHECK(sys_munmap(m, sizeof dots) == 0);
  CHECK(sys_pread(fd, buf, 1, 200) == 1 && buf[0] == '.');
  // So another process (one that did not inherit the mapping) may not map the file shared while this one
  // has it mapped shared, either of them writable: neither would see the other's writes (ENODEV). Read-only
  // next to read-only is fine; once this process unmaps, the other may. Named semaphores are exempt.
  void *sem = sem_file("/dev/shm/sem.gaps-map", 0);
  int cmd[2], answer[2];
  CHECK(sys_pipe(cmd) == 0 && sys_pipe(answer) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    char c;
    while (sys_read(cmd[0], &c, 1) == 1 && c != 'q') {
      int sfd = c == 's' ? (int)sys_open("/dev/shm/sem.gaps-map", O_RDWR, 0) : fd;
      i64 r = sys_mmap(NULL, 32, c == 'r' ? PROT_READ : PROT_READ | PROT_WRITE, MAP_SHARED, sfd, 0);
      char a = r == -ENODEV ? 'n' : r > 0 ? 'y' : '?';
      if (r > 0) sys_munmap((void *)(usize)r, 32);
      if (sfd != fd) sys_close(sfd);
      sys_write(answer[1], &a, 1);
    }
    exit(0);
  }
  char answers[8];
  const char *plan = "wrwrws";
  for (int k = 0; k < 6; k++) {
    if (k == 0) m = (char *)(usize)sys_mmap(NULL, sizeof dots, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (k == 2) CHECK(sys_munmap(m, sizeof dots) == 0 && (m = (char *)(usize)sys_mmap(NULL, sizeof dots, PROT_READ, MAP_SHARED, fd, 0)));
    if (k == 4) CHECK(sys_munmap(m, sizeof dots) == 0);
    CHECK(sys_write(cmd[1], plan + k, 1) == 1 && sys_read(answer[0], answers + k, 1) == 1);
  }
  CHECK(sys_write(cmd[1], "q", 1) == 1);
  reap(pid);
  CHECK(!memcmp(answers, "nnnyyy", 6));
  sys_munmap(sem, 32);
  sys_unlink("/dev/shm/sem.gaps-map");
  sys_close(fd);
  sys_unlink("/tmp/gaps-map");
  print("shared mappings ok\n");
}

// --- a mapping that outlives a grant -------------------------------------------------------

/** gaps map FILE [GO]: what a grant's end (docs/local-dir.md) does to a shared mapping written before and after. */
static int map_until(const char *file, const char *go) {
  int fd = (int)sys_open(file, O_RDWR, 0);
  if (fd < 0) {
    print("map: open %d\n", fd);
    return 1;
  }
  i64 at = sys_mmap(NULL, 16, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK(at > 0);
  char *m = (char *)(usize)at;
  memcpy(m, "during", 6);
  print("map: during\n");
  while (go && sys_access(go, 0) != 0) sleep_ms(20);
  memcpy(m + 6, " after", 6);
  print("map: msync %d\n", (int)sys_msync(m, 16, MS_SYNC));
  print("map: munmap %d\n", (int)sys_munmap(m, 16));
  sys_close(fd);
  return 0;
}

// --- memory -------------------------------------------------------------------------------

static char meminfo[4096];

/** The total memory: sysinfo() and /proc/meminfo must agree. */
static u64 total_memory(void) {
  struct ksysinfo si;
  CHECK(sys_sysinfo(&si) == 0 && si.mem_unit == 1 && si.freeram <= si.totalram && si.freeram > 0);
  int fd = (int)sys_open("/proc/meminfo", O_RDONLY, 0);
  CHECK(fd >= 0);
  i64 n = sys_read(fd, meminfo, sizeof meminfo - 1);
  CHECK(n > 0);
  sys_close(fd);
  meminfo[n] = 0;
  CHECK(!strncmp(meminfo, "MemTotal:", 9));
  u64 kb = 0;
  for (char *p = meminfo + 9; *p != 'k'; p++)
    if (*p >= '0' && *p <= '9') kb = kb * 10 + (u64)(*p - '0');
  CHECK(kb * 1024 == si.totalram);
  return si.totalram;
}

// --- a reset that leaves the box ----------------------------------------------------------

static int reset_outside(int port) {
  struct ksockaddr_in a;
  addr_of(&a, port);
  a.addr[0] = 10, a.addr[1] = 0, a.addr[2] = 2, a.addr[3] = 2;
  int c = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(c >= 0 && sys_connect(c, &a, sizeof a) == 0);
  CHECK(sys_write(c, "x", 1) == 1);
  struct klinger lg = {1, 0};
  CHECK(sys_setsockopt(c, SOL_SOCKET, SO_LINGER, &lg, sizeof lg) == 0);
  sleep_ms(100);
  sys_close(c);
  print("reset sent\n");
  return 0;
}

int app_main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "memory")) {
    print("memory %l\n", (i64)total_memory());
    return 0;
  }
  if (argc > 2 && !strcmp(argv[1], "reset")) {
    int port = 0;
    for (char *p = argv[2]; *p; p++) port = port * 10 + (*p - '0');
    return reset_outside(port);
  }
  if (argc > 2 && !strcmp(argv[1], "map")) return map_until(argv[2], argc > 3 ? argv[3] : NULL);
  test_rights();
  test_copy_file_range();
  test_sockopts();
  test_semaphores();
  test_shared_file_mapping();
  total_memory();
  print("gaps ok\n");
  return 0;
}
