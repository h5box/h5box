// pidfd_open, pidfd_send_signal, waitid(P_PIDFD) and preadv2, pwritev2, as a program of the libc meets them: the
// pidfd calls through syscall() (musl has no function for them), the others from libc. It prints what each call
// returns, and Linux (glibc, a tmpfs for the directory in argv[1], default /tmp) prints the same lines:
//
//   cc -O2 -o pidfd tests/programs/musl/pidfd.c && ./pidfd /dev/shm
//
// Built with the toolchain (see hello.c); the prepared binary is committed as tests/programs/bin/musl-pidfd.wasm:
//
//   tools/toolchain/run.sh wali-cc -O2 -o musl-pidfd.wasm tests/programs/musl/pidfd.c
//   node tools/prepare-wasm.mjs musl-pidfd.wasm tests/programs/bin/musl-pidfd.wasm -O

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/mman.h>
#include <sys/select.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef P_PIDFD
#define P_PIDFD 3
#endif
#ifndef RWF_NOAPPEND
#define RWF_NOAPPEND 0x20
#endif

static int pidfd_open(int pid, unsigned flags) { return syscall(SYS_pidfd_open, pid, flags); }
static int pidfd_send_signal(int fd, int sig, unsigned flags) { return syscall(SYS_pidfd_send_signal, fd, sig, NULL, flags); }
static int pidfd_send_info(int fd, int sig, int code, unsigned flags) {
  siginfo_t si;
  memset(&si, 0, sizeof si);
  si.si_signo = sig;
  si.si_code = code;
  return syscall(SYS_pidfd_send_signal, fd, sig, &si, flags);
}

static const char *err(int e) {
  switch (e) {
    case 0: return "ok";
    case EPERM: return "EPERM";
    case ESRCH: return "ESRCH";
    case EINTR: return "EINTR";
    case EBADF: return "EBADF";
    case ECHILD: return "ECHILD";
    case EAGAIN: return "EAGAIN";
    case EINVAL: return "EINVAL";
    case ESPIPE: return "ESPIPE";
    case ENOSYS: return "ENOSYS";
    case EOPNOTSUPP: return "EOPNOTSUPP";
    default: return "?";
  }
}

#define SHOW(label, expr) do { errno = 0; long r_ = (long)(expr); int e_ = errno; \
  if (r_ < 0) printf("%s: -1 %s\n", label, err(e_)); else printf("%s: %ld\n", label, r_); } while (0)

static int wait_status(const char *label, int idtype, int id, int options) {
  siginfo_t si;
  memset(&si, 0, sizeof si);
  errno = 0;
  int r = waitid(idtype, id, &si, options);
  if (r < 0) { printf("%s: -1 %s\n", label, err(errno)); return -1; }
  printf("%s: %s code=%d status=%d\n", label, si.si_pid ? "child" : "none", si.si_code, si.si_status);
  return 0;
}

static int poll_now(int fd, int ms) {
  struct pollfd p = {fd, POLLIN, 0};
  int r = poll(&p, 1, ms);
  return r < 0 ? -1 : p.revents;
}

/* A child that waits until `gate` is closed by the parent (its read end sees EOF), then exits with `code`. */
static int child_gated(int gate[2], int code) {
  pid_t c = fork();
  if (c == 0) {
    close(gate[1]);
    char b;
    while (read(gate[0], &b, 1) > 0) {}
    _exit(code);
  }
  return c;
}

static void pidfds(void) {
  SHOW("open pid 0", pidfd_open(0, 0));
  SHOW("open pid -1", pidfd_open(-1, 0));
  SHOW("open missing pid", pidfd_open(999999, 0));
  SHOW("open flags 1", pidfd_open(getpid(), 1));

  int self = pidfd_open(getpid(), 0);
  printf("self cloexec: %d\n", fcntl(self, F_GETFD) & FD_CLOEXEC);
  printf("self accmode: %d nonblock: %d\n", fcntl(self, F_GETFL) & O_ACCMODE, !!(fcntl(self, F_GETFL) & O_NONBLOCK));
  char link[64], target[64];
  snprintf(link, sizeof link, "/proc/self/fd/%d", self);
  ssize_t n = readlink(link, target, sizeof target - 1);
  target[n > 0 ? n : 0] = 0;
  printf("self link: %s\n", target);
  char b[4];
  SHOW("self read", read(self, b, 4));
  SHOW("self lseek", lseek(self, 0, SEEK_SET));
  SHOW("self poll", poll_now(self, 0));
  wait_status("waitid self", P_PIDFD, self, WEXITED | WNOHANG);
  SHOW("self signal 0", pidfd_send_signal(self, 0, 0));
  SHOW("self signal 0 thread", pidfd_send_signal(self, 0, 1));
  SHOW("self signal flags 8", pidfd_send_signal(self, 0, 8));
  SHOW("self signal flags 3", pidfd_send_signal(self, 0, 3));
  SHOW("self info code 1", pidfd_send_info(self, 0, 1, 0));
  SHOW("self info code -1", pidfd_send_info(self, 0, -1, 0));
  SHOW("self info code -6", pidfd_send_info(self, 0, -6, 0));
  SHOW("self info code 1 process group", pidfd_send_info(self, 0, 1, 4));
  SHOW("self signal -1", pidfd_send_signal(self, -1, 0));
  SHOW("self signal 65", pidfd_send_signal(self, 65, 0));
  SHOW("signal bad fd", pidfd_send_signal(-1, 0, 0));
  int pd = open("/proc/self", O_RDONLY | O_DIRECTORY);
  SHOW("signal a /proc dir", pidfd_send_signal(pd, 0, 0));
  wait_status("waitid a /proc dir", P_PIDFD, pd, WEXITED | WNOHANG);
  close(pd);
  int pp[2];
  pipe(pp);
  SHOW("signal a pipe", pidfd_send_signal(pp[0], 0, 0));
  wait_status("waitid a pipe", P_PIDFD, pp[0], WEXITED | WNOHANG);
  wait_status("waitid fd -1", P_PIDFD, -1, WEXITED | WNOHANG);
  wait_status("waitid fd 999", P_PIDFD, 999, WEXITED | WNOHANG);
  int d = dup(self);
  printf("dup cloexec: %d\n", fcntl(d, F_GETFD) & FD_CLOEXEC);
  close(d);
  close(pp[0]);
  close(pp[1]);
  close(self);
}

static void lifecycle(void) {
  int gate[2];
  pipe(gate);
  pid_t c = child_gated(gate, 7);
  close(gate[0]);
  int pf = pidfd_open(c, 0);
  SHOW("child poll running", poll_now(pf, 0));
  wait_status("child waitid running", P_PIDFD, pf, WEXITED | WNOHANG);
  SHOW("child signal 0", pidfd_send_signal(pf, 0, 0));
  SHOW("child info code 1", pidfd_send_info(pf, 0, 1, 0));
  SHOW("child info code -1", pidfd_send_info(pf, 0, -1, 0));
  SHOW("child process group, not its leader", pidfd_send_signal(pf, 0, 4));
  setpgid(c, c);
  SHOW("child process group, its leader", pidfd_send_signal(pf, 0, 4));
  SHOW("child process group, info code 1", pidfd_send_info(pf, 0, 1, 4));
  int ep = epoll_create1(0);
  struct epoll_event ev = {EPOLLIN, {.fd = pf}};
  SHOW("epoll add", epoll_ctl(ep, EPOLL_CTL_ADD, pf, &ev));
  struct epoll_event out;
  SHOW("epoll before exit", epoll_wait(ep, &out, 1, 0));
  fd_set rs;
  FD_ZERO(&rs);
  FD_SET(pf, &rs);
  struct timeval tv = {0, 0};
  SHOW("select before exit", select(pf + 1, &rs, NULL, NULL, &tv));
  close(gate[1]);
  SHOW("child poll after exit", poll_now(pf, 5000));
  SHOW("epoll after exit", epoll_wait(ep, &out, 1, 5000));
  FD_ZERO(&rs);
  FD_SET(pf, &rs);
  SHOW("select after exit", select(pf + 1, &rs, NULL, NULL, NULL));
  SHOW("signal a zombie", pidfd_send_signal(pf, 0, 0));
  wait_status("waitid WNOWAIT", P_PIDFD, pf, WEXITED | WNOWAIT);
  wait_status("waitid reap", P_PIDFD, pf, WEXITED);
  SHOW("poll after reap", poll_now(pf, 0));
  wait_status("waitid again", P_PIDFD, pf, WEXITED);
  SHOW("signal after reap", pidfd_send_signal(pf, 0, 0));
  SHOW("wait4 after reap", waitpid(c, NULL, WNOHANG));
  close(ep);
  close(pf);

  // Killed through the descriptor.
  c = fork();
  if (c == 0) {
    pause();
    _exit(0);
  }
  pf = pidfd_open(c, 0);
  SHOW("signal SIGTERM", pidfd_send_signal(pf, SIGTERM, 0));
  wait_status("waitid killed", P_PIDFD, pf, WEXITED);
  close(pf);

  // O_NONBLOCK: waitid does not wait.
  pipe(gate);
  c = child_gated(gate, 3);
  close(gate[0]);
  pf = pidfd_open(c, O_NONBLOCK);
  printf("nonblock flag: %d\n", !!(fcntl(pf, F_GETFL) & O_NONBLOCK));
  wait_status("waitid nonblock running", P_PIDFD, pf, WEXITED);
  close(gate[1]);
  poll_now(pf, 5000);
  wait_status("waitid nonblock exited", P_PIDFD, pf, WEXITED);
  close(pf);

  // A process that is not a child cannot be waited for, but can be watched.
  int sync[2], pidpipe[2];
  pipe(sync);
  pipe(pidpipe);
  c = fork();
  if (c == 0) {
    pid_t g = fork();
    if (g == 0) {
      char x;
      close(sync[1]);
      while (read(sync[0], &x, 1) > 0) {}
      _exit(0);
    }
    write(pidpipe[1], &g, sizeof g);
    close(sync[1]);
    waitpid(g, NULL, 0);
    _exit(0);
  }
  pid_t g;
  read(pidpipe[0], &g, sizeof g);
  int gf = pidfd_open(g, 0);
  wait_status("waitid grandchild", P_PIDFD, gf, WEXITED | WNOHANG);
  SHOW("grandchild poll running", poll_now(gf, 0));
  close(sync[1]);
  SHOW("grandchild poll exited", poll_now(gf, 5000));
  waitpid(c, NULL, 0);
  close(gf);

  // The descriptor is the parent's, and its child's too after fork: the child watches the process the parent made.
  pipe(gate);
  c = child_gated(gate, 0);
  close(gate[0]);
  pf = pidfd_open(c, 0);
  pid_t w = fork();
  if (w == 0) _exit(poll_now(pf, 5000) == POLLIN ? 0 : 1);
  usleep(100000);
  close(gate[1]);
  int st;
  waitpid(w, &st, 0);
  printf("forked watcher: %d\n", WIFEXITED(st) ? WEXITSTATUS(st) : -1);
  wait_status("waitid in the parent", P_PIDFD, pf, WEXITED);
  close(pf);
}

static int rw_file(const char *dir, int oflags, const char *content) {
  char path[256];
  snprintf(path, sizeof path, "%s/pidfd-rwf.tmp", dir);
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC | oflags, 0600);
  write(fd, content, strlen(content));
  lseek(fd, 2, SEEK_SET);
  return fd;
}

static void rwf(const char *label, int fd, int write_, long off, int flags) {
  char buf[4] = "wxyz";
  struct iovec v = {buf, 4};
  errno = 0;
  ssize_t r = write_ ? pwritev2(fd, &v, 1, off, flags) : preadv2(fd, &v, 1, off, flags);
  int e = errno;
  struct stat st;
  memset(&st, 0, sizeof st);
  fstat(fd, &st);
  off_t pos = lseek(fd, 0, SEEK_CUR);
  if (r < 0) printf("%s: -1 %s pos=%ld size=%ld\n", label, err(e), (long)pos, (long)st.st_size);
  else printf("%s: %ld pos=%ld size=%ld\n", label, (long)r, (long)pos, (long)st.st_size);
}

static void rwflags(const char *dir) {
  static const int flags[] = {0, RWF_HIPRI, RWF_DSYNC, RWF_SYNC, RWF_NOWAIT, RWF_APPEND, RWF_NOAPPEND, 0x200, RWF_NOWAIT | RWF_APPEND, RWF_APPEND | RWF_NOAPPEND, RWF_NOWAIT | RWF_APPEND | RWF_NOAPPEND};
  char label[64];
  for (int w = 0; w < 2; w++)
    for (unsigned i = 0; i < sizeof flags / sizeof flags[0]; i++) {
      int fd = rw_file(dir, 0, "0123456789");
      snprintf(label, sizeof label, "%s -1 flags 0x%x", w ? "pwritev2" : "preadv2", flags[i]);
      rwf(label, fd, w, -1, flags[i]);
      close(fd);
    }
  int fd = rw_file(dir, 0, "0123456789");
  rwf("preadv2 at 3", fd, 0, 3, 0);
  rwf("pwritev2 at 3", fd, 1, 3, 0);
  close(fd);
  fd = rw_file(dir, O_APPEND, "0123456789");
  rwf("pwritev2 at 3 on O_APPEND", fd, 1, 3, 0);
  close(fd);
  fd = rw_file(dir, O_APPEND, "0123456789");
  rwf("pwritev2 at 3 on O_APPEND with NOAPPEND", fd, 1, 3, RWF_NOAPPEND);
  close(fd);
  fd = rw_file(dir, 0, "0123456789");
  rwf("pwritev2 at 3 with APPEND", fd, 1, 3, RWF_APPEND);
  close(fd);
  fd = rw_file(dir, 0, "0123456789");
  rwf("preadv2 at -2", fd, 0, -2, 0);
  rwf("pwritev2 at -2", fd, 1, -2, 0);
  close(fd);
  fd = rw_file(dir, O_RDONLY, "0123456789");
  close(fd);
  char path[256];
  snprintf(path, sizeof path, "%s/pidfd-rwf.tmp", dir);
  fd = open(path, O_RDONLY);
  rwf("pwritev2 on O_RDONLY", fd, 1, -1, 0);
  close(fd);
  fd = open(path, O_WRONLY);
  rwf("preadv2 on O_WRONLY", fd, 0, -1, 0);
  close(fd);
  rwf("preadv2 on a bad fd", 999, 0, -1, 0);
  unlink(path);

  // A pipe has no offset: -1 only; RWF_NOWAIT works there and a read with nothing to read says EAGAIN.
  int p[2];
  pipe(p);
  write(p[1], "abcdef", 6);
  rwf("pipe preadv2 -1", p[0], 0, -1, 0);
  rwf("pipe preadv2 at 0", p[0], 0, 0, 0);
  rwf("pipe preadv2 NOWAIT with data", p[0], 0, -1, RWF_NOWAIT);
  rwf("pipe preadv2 NOWAIT empty", p[0], 0, -1, RWF_NOWAIT);
  rwf("pipe pwritev2 -1", p[1], 1, -1, 0);
  rwf("pipe pwritev2 at 5", p[1], 1, 5, 0);
  rwf("pipe pwritev2 APPEND", p[1], 1, -1, RWF_APPEND);
  close(p[0]);
  close(p[1]);

  // The file's own offset moves with an offset of -1, and a short iovec list reads in order.
  fd = rw_file(dir, 0, "0123456789");
  char a[3], b2[3];
  struct iovec v[2] = {{a, 3}, {b2, 3}};
  ssize_t r = preadv2(fd, v, 2, -1, 0);
  printf("preadv2 two vectors: %ld %.3s %.3s pos=%ld\n", (long)r, a, b2, (long)lseek(fd, 0, SEEK_CUR));
  r = preadv2(fd, v, 2, 0, 0);
  printf("preadv2 at 0: %ld %.3s %.3s pos=%ld\n", (long)r, a, b2, (long)lseek(fd, 0, SEEK_CUR));
  close(fd);
  snprintf(path, sizeof path, "%s/pidfd-rwf.tmp", dir);
  unlink(path);
}

static void memfds(void) {
  static const char *names[] = {"no seal", "F_SEAL_GROW", "F_SEAL_WRITE"};
  static const int seals[] = {0, 4, 8};
  char b[4] = "wxyz";
  struct iovec v = {b, 4};
  for (int i = 0; i < 3; i++) {
    int fd = memfd_create("t", 2);
    write(fd, "0123456789", 10);
    if (seals[i]) fcntl(fd, 1033, seals[i]);
    lseek(fd, 2, SEEK_SET);
    char label[96];
    static const int fl[] = {0, RWF_APPEND, RWF_NOAPPEND};
    for (int j = 0; j < 3; j++) {
      for (int at = -1; at <= 5; at += 6) {
        errno = 0;
        ssize_t r = pwritev2(fd, &v, 1, at, fl[j]);
        int e = errno;
        struct stat st;
        fstat(fd, &st);
        snprintf(label, sizeof label, "memfd %s at %d flags 0x%x", names[i], at, fl[j]);
        if (r < 0) printf("%s: -1 %s size=%ld pos=%ld\n", label, err(e), (long)st.st_size, (long)lseek(fd, 0, SEEK_CUR));
        else printf("%s: %ld size=%ld pos=%ld\n", label, (long)r, (long)st.st_size, (long)lseek(fd, 0, SEEK_CUR));
        lseek(fd, 2, SEEK_SET);
      }
    }
    close(fd);
  }
  int fd = memfd_create("t", 0);
  write(fd, "0123456789", 10);
  fcntl(fd, F_SETFL, O_APPEND);
  lseek(fd, 2, SEEK_SET);
  rwf("memfd O_APPEND at 3", fd, 1, 3, 0);
  rwf("memfd O_APPEND at 3 NOAPPEND", fd, 1, 3, RWF_NOAPPEND);
  rwf("memfd O_APPEND at -1 NOAPPEND", fd, 1, -1, RWF_NOAPPEND);
  rwf("memfd O_APPEND at -1", fd, 1, -1, 0);
  close(fd);
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  const char *dir = argc > 1 ? argv[1] : "/tmp";
  pidfds();
  lifecycle();
  rwflags(dir);
  memfds();
  puts("pidfd ok");
  return 0;
}
