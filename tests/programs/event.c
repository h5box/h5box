// Event notification: eventfd, timerfd and epoll.
#include "wali.h"

static volatile int usr1;
static void on_usr1(int sig) {
  (void)sig;
  usr1++;
}

static i64 now_ms(int clock) {
  struct ktimespec ts;
  CHECK(sys_clock_gettime(clock, &ts) == 0);
  return ts.sec * 1000 + ts.nsec / 1000000;
}

static i64 put(int fd, u64 v) { return sys_write(fd, &v, 8); }

static u64 get(int fd) {
  u64 v = 0;
  CHECK(sys_read(fd, &v, 8) == 8);
  return v;
}

static void reap(int pid) {
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
}

static struct ktimespec ms_spec(i64 ms) {
  struct ktimespec t = {ms / 1000, (ms % 1000) * 1000000};
  return t;
}

static i64 spec_ms(const struct ktimespec *t) { return t->sec * 1000 + t->nsec / 1000000; }

static void set_timer(int fd, int flags, i64 value_ms, i64 interval_ms) {
  struct kitimerspec its = {ms_spec(interval_ms), ms_spec(value_ms)};
  CHECK(sys_timerfd_settime(fd, flags, &its, NULL) == 0);
}

static int ctl(int ep, int op, int fd, u32 events, u64 data) {
  struct kepoll_event ev = {events, data};
  return (int)sys_epoll_ctl(ep, op, fd, &ev);
}

static struct kepoll_event evs[8];

static int ep_wait(int ep, int timeout) { return (int)sys_epoll_wait(ep, evs, 8, timeout); }

// --- eventfd ---------------------------------------------------------------------------

static void test_eventfd(void) {
  u64 v;
  char small[4] = {0};
  CHECK(sys_eventfd2(0, 0x40) == -EINVAL);
  int efd = (int)sys_eventfd2(3, EFD_NONBLOCK | EFD_CLOEXEC);
  CHECK(efd >= 0 && sys_fcntl(efd, F_GETFD, 0) == 1);
  // Reads and writes move exactly 8 bytes.
  CHECK(sys_read(efd, small, 4) == -EINVAL);
  CHECK(sys_write(efd, small, 4) == -EINVAL);
  CHECK(get(efd) == 3);
  CHECK(sys_read(efd, &v, 8) == -EAGAIN);
  CHECK(put(efd, ~0ULL) == -EINVAL);
  CHECK(put(efd, 5) == 8 && put(efd, 7) == 8);
  CHECK(get(efd) == 12);
  // Writable below the maximum, readable when nonzero.
  struct kpollfd pfd = {efd, POLLIN | POLLOUT, 0};
  CHECK(sys_poll(&pfd, 1, 0) == 1 && pfd.revents == POLLOUT);
  CHECK(put(efd, 0xfffffffffffffffeULL) == 8);
  CHECK(put(efd, 1) == -EAGAIN);
  CHECK(sys_poll(&pfd, 1, 0) == 1 && pfd.revents == POLLIN);
  CHECK(get(efd) == 0xfffffffffffffffeULL);
  sys_close(efd);

  // EFD_SEMAPHORE: every read takes 1.
  efd = (int)sys_eventfd2(2, EFD_SEMAPHORE | EFD_NONBLOCK);
  CHECK(get(efd) == 1 && get(efd) == 1);
  CHECK(sys_read(efd, &v, 8) == -EAGAIN);
  sys_close(efd);

  // Blocking: a read waits for a write from another process...
  efd = (int)sys_eventfd(0);
  CHECK(efd >= 0 && sys_fcntl(efd, F_GETFD, 0) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(30);
    CHECK(put(efd, 9) == 8);
    exit(0);
  }
  CHECK(get(efd) == 9);
  reap(pid);
  // ...and a write that would overflow waits for a read.
  CHECK(put(efd, 0xfffffffffffffffeULL) == 8);
  pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(30);
    CHECK(get(efd) == 0xfffffffffffffffeULL);
    exit(0);
  }
  CHECK(put(efd, 1) == 8);
  CHECK(get(efd) == 1);
  reap(pid);
  sys_close(efd);
  print("eventfd ok\n");
}

// --- timerfd ---------------------------------------------------------------------------

static void test_timerfd(void) {
  u64 v;
  char small[4] = {0};
  struct kitimerspec cur, old;
  CHECK(sys_timerfd_create(12345, 0) == -EINVAL);
  CHECK(sys_timerfd_create(CLOCK_MONOTONIC, 1) == -EINVAL);
  int tfd = (int)sys_timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
  CHECK(tfd >= 0 && sys_fcntl(tfd, F_GETFD, 0) == 1);

  // Disarmed: nothing to read, a zero setting.
  CHECK(sys_read(tfd, &v, 8) == -EAGAIN);
  CHECK(sys_timerfd_gettime(tfd, &cur) == 0);
  CHECK(cur.value.sec == 0 && cur.value.nsec == 0 && cur.interval.sec == 0 && cur.interval.nsec == 0);
  CHECK(sys_read(tfd, small, 4) == -EINVAL);
  CHECK(put(tfd, 1) == -EINVAL);
  struct kitimerspec bad = {{0, 0}, {0, 1000000000}};
  CHECK(sys_timerfd_settime(tfd, 0, &bad, NULL) == -EINVAL);
  struct kitimerspec good = {{0, 0}, {1, 0}};
  CHECK(sys_timerfd_settime(tfd, 0x100, &good, NULL) == -EINVAL);
  int p[2];
  CHECK(sys_pipe(p) == 0);
  CHECK(sys_timerfd_gettime(p[0], &cur) == -EINVAL);
  CHECK(sys_timerfd_gettime(999, &cur) == -EBADF);
  sys_close(p[0]);
  sys_close(p[1]);

  // One-shot, relative.
  i64 t0 = now_ms(CLOCK_MONOTONIC);
  set_timer(tfd, 0, 150, 0);
  CHECK(sys_timerfd_gettime(tfd, &cur) == 0);
  CHECK(spec_ms(&cur.value) <= 150 && (cur.value.sec | cur.value.nsec) != 0 && spec_ms(&cur.interval) == 0);
  struct kpollfd pfd = {tfd, POLLIN | POLLOUT, 0};
  CHECK(sys_poll(&pfd, 1, 0) == 0);
  CHECK(sys_poll(&pfd, 1, 5000) == 1 && pfd.revents == POLLIN);
  CHECK(now_ms(CLOCK_MONOTONIC) - t0 >= 145);
  CHECK(get(tfd) == 1);
  CHECK(sys_read(tfd, &v, 8) == -EAGAIN);
  CHECK(sys_timerfd_gettime(tfd, &cur) == 0 && cur.value.sec == 0 && cur.value.nsec == 0);

  // A blocking read waits for the expiration (CLOCK_REALTIME this time).
  int tb = (int)sys_timerfd_create(CLOCK_REALTIME, 0);
  CHECK(tb >= 0);
  t0 = now_ms(CLOCK_MONOTONIC);
  set_timer(tb, 0, 30, 0);
  CHECK(get(tb) == 1);
  CHECK(now_ms(CLOCK_MONOTONIC) - t0 >= 25);

  // Interval: expirations add up until read.
  t0 = now_ms(CLOCK_MONOTONIC);
  set_timer(tfd, 0, 20, 20);
  sleep_ms(110);
  v = get(tfd);
  CHECK(v >= 4 && (i64)v <= (now_ms(CLOCK_MONOTONIC) - t0) / 20 + 1);
  CHECK(sys_timerfd_gettime(tfd, &cur) == 0 && spec_ms(&cur.interval) == 20);
  CHECK(cur.value.sec == 0 && cur.value.nsec <= 20000000);
  // Disarming returns the old setting and drops pending expirations.
  sleep_ms(30);
  struct kitimerspec zero = {{0, 0}, {0, 0}};
  CHECK(sys_timerfd_settime(tfd, 0, &zero, &old) == 0);
  CHECK(spec_ms(&old.interval) == 20 && old.value.sec == 0 && old.value.nsec <= 20000000);
  CHECK(sys_read(tfd, &v, 8) == -EAGAIN);

  // Absolute, on the monotonic clock, in the future.
  int ta = (int)sys_timerfd_create(CLOCK_MONOTONIC, 0);
  CHECK(ta >= 0);
  struct ktimespec now;
  CHECK(sys_clock_gettime(CLOCK_MONOTONIC, &now) == 0);
  t0 = now_ms(CLOCK_MONOTONIC);
  struct kitimerspec abs = {{0, 0}, {now.sec, now.nsec + 40000000}};
  if (abs.value.nsec >= 1000000000) abs.value.sec++, abs.value.nsec -= 1000000000;
  CHECK(sys_timerfd_settime(ta, TFD_TIMER_ABSTIME, &abs, NULL) == 0);
  CHECK(get(ta) == 1);
  CHECK(now_ms(CLOCK_MONOTONIC) - t0 >= 35);

  // Absolute on the realtime clock, 100 ms in the past, every 10 ms: the
  // missed periods are counted at once. A realtime clock that is set while
  // this runs (a box's follows its host's) moves the time the count is from:
  // the count is then taken again.
  for (int tries = 0;; tries++) {
    t0 = now_ms(CLOCK_MONOTONIC);
    i64 ahead = now_ms(CLOCK_REALTIME) - t0;
    CHECK(sys_clock_gettime(CLOCK_REALTIME, &now) == 0);
    struct kitimerspec past = {{0, 10000000}, {now.sec - 1, now.nsec + 900000000}};
    if (past.value.nsec >= 1000000000) past.value.sec++, past.value.nsec -= 1000000000;
    CHECK(sys_timerfd_settime(tb, TFD_TIMER_ABSTIME, &past, NULL) == 0);
    v = get(tb);
    i64 t1 = now_ms(CLOCK_MONOTONIC);
    i64 moved = now_ms(CLOCK_REALTIME) - t1 - ahead;
    CHECK(sys_timerfd_settime(tb, 0, &zero, NULL) == 0);
    if (moved > -10 && moved < 10) {
      CHECK(v >= 10 && (i64)v <= 12 + (t1 - t0) / 10);
      break;
    }
    CHECK(tries < 20);
  }

  sys_close(ta);
  sys_close(tb);
  sys_close(tfd);
  print("timerfd ok\n");
}

// --- epoll: arguments and errors -----------------------------------------------------------

static void test_epoll_errors(void) {
  CHECK(sizeof(struct kepoll_event) == 12);
  CHECK(sys_epoll_create(0) == -EINVAL);
  CHECK(sys_epoll_create1(1) == -EINVAL);
  int ep = (int)sys_epoll_create(1);
  CHECK(ep >= 0 && sys_fcntl(ep, F_GETFD, 0) == 0);
  int ep2 = (int)sys_epoll_create1(EPOLL_CLOEXEC);
  CHECK(ep2 >= 0 && sys_fcntl(ep2, F_GETFD, 0) == 1);
  int p[2];
  CHECK(sys_pipe(p) == 0);

  CHECK(ctl(p[0], EPOLL_CTL_ADD, p[1], EPOLLOUT, 0) == -EINVAL);
  CHECK(ctl(ep, EPOLL_CTL_ADD, ep, EPOLLIN, 0) == -EINVAL);
  CHECK(ctl(ep, EPOLL_CTL_ADD, 999, EPOLLIN, 0) == -EBADF);
  CHECK(ctl(999, EPOLL_CTL_ADD, p[0], EPOLLIN, 0) == -EBADF);
  // Regular files and directories cannot be polled.
  int f = (int)sys_open("/tmp/event-test", O_CREAT | O_RDWR | O_TRUNC, 0644);
  CHECK(f >= 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, f, EPOLLIN, 0) == -EPERM);
  sys_close(f);
  sys_unlink("/tmp/event-test");
  int d = (int)sys_open("/", O_RDONLY | O_DIRECTORY, 0);
  CHECK(d >= 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, d, EPOLLIN, 0) == -EPERM);
  sys_close(d);

  CHECK(ctl(ep, EPOLL_CTL_MOD, p[0], EPOLLIN, 0) == -ENOENT);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_DEL, p[0], NULL) == -ENOENT);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_ADD, p[0], NULL) == -EFAULT);
  CHECK(ctl(ep, EPOLL_CTL_ADD, p[0], EPOLLIN, 0) == 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, p[0], EPOLLIN, 0) == -EEXIST);
  CHECK(ctl(ep, 99, p[0], EPOLLIN, 0) == -EINVAL);

  // EPOLLEXCLUSIVE: ADD only, plain event bits only, no epoll targets;
  // an exclusive entry cannot be modified. EPOLLWAKEUP is accepted.
  CHECK(ctl(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLEXCLUSIVE, 0) == -EINVAL);
  CHECK(ctl(ep, EPOLL_CTL_ADD, p[1], EPOLLOUT | EPOLLEXCLUSIVE | EPOLLONESHOT, 0) == -EINVAL);
  CHECK(ctl(ep, EPOLL_CTL_ADD, ep2, EPOLLIN | EPOLLEXCLUSIVE, 0) == -EINVAL);
  CHECK(ctl(ep, EPOLL_CTL_ADD, p[1], EPOLLOUT | EPOLLEXCLUSIVE | EPOLLWAKEUP | EPOLLET, 7) == 0);
  CHECK(ctl(ep, EPOLL_CTL_MOD, p[1], EPOLLOUT, 7) == -EINVAL);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == EPOLLOUT && evs[0].data == 7);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_DEL, p[1], NULL) == 0);

  CHECK(sys_epoll_wait(ep, evs, 0, 0) == -EINVAL);
  CHECK(sys_epoll_wait(p[0], evs, 8, 0) == -EINVAL);
  CHECK(sys_epoll_wait(999, evs, 8, 0) == -EBADF);

  sys_close(p[0]);
  sys_close(p[1]);
  sys_close(ep2);
  sys_close(ep);
  print("epoll errors ok\n");
}

// --- epoll over pipes: level, edge, one-shot, timeouts ---------------------------------

static void test_epoll_pipes(void) {
  char buf[64];
  int p[2];
  int ep = (int)sys_epoll_create1(0);
  CHECK(ep >= 0 && sys_pipe(p) == 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, p[0], EPOLLIN, 0x1122334455667788ULL) == 0);
  CHECK(ep_wait(ep, 0) == 0);

  // Level-triggered: reported as long as there is data.
  CHECK(sys_write(p[1], "ab", 2) == 2);
  for (int i = 0; i < 2; i++) {
    CHECK(ep_wait(ep, 0) == 1);
    CHECK(evs[0].events == EPOLLIN && evs[0].data == 0x1122334455667788ULL);
  }
  CHECK(sys_read(p[0], buf, sizeof buf) == 2);
  CHECK(ep_wait(ep, 0) == 0);

  // Edge-triggered: once per new write.
  CHECK(ctl(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLET, 1) == 0);
  CHECK(sys_write(p[1], "a", 1) == 1);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].data == 1);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(sys_write(p[1], "b", 1) == 1);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].data == 1);
  CHECK(sys_read(p[0], buf, sizeof buf) == 2);
  CHECK(ep_wait(ep, 0) == 0);

  // One-shot: one report, then nothing until re-armed.
  CHECK(ctl(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLONESHOT, 2) == 0);
  CHECK(sys_write(p[1], "c", 1) == 1);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].data == 2);
  CHECK(sys_write(p[1], "d", 1) == 1);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(ctl(ep, EPOLL_CTL_MOD, p[0], EPOLLIN | EPOLLONESHOT, 3) == 0);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].data == 3);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(sys_read(p[0], buf, sizeof buf) == 2);
  CHECK(ctl(ep, EPOLL_CTL_MOD, p[0], EPOLLIN, 5) == 0);

  // The write end: EPOLLOUT while there is room.
  CHECK(ctl(ep, EPOLL_CTL_ADD, p[1], EPOLLOUT, 4) == 0);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == EPOLLOUT && evs[0].data == 4);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_DEL, p[1], NULL) == 0);

  // Timeouts: milliseconds, and a timespec for epoll_pwait2.
  i64 t0 = now_ms(CLOCK_MONOTONIC);
  CHECK(ep_wait(ep, 80) == 0);
  CHECK(now_ms(CLOCK_MONOTONIC) - t0 >= 75);
  struct ktimespec tmo = {0, 50000000};
  t0 = now_ms(CLOCK_MONOTONIC);
  CHECK(sys_epoll_pwait2(ep, evs, 8, &tmo, NULL, 8) == 0);
  CHECK(now_ms(CLOCK_MONOTONIC) - t0 >= 45);

  // No timeout: sleeps until another process writes.
  int pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(30);
    CHECK(sys_write(p[1], "e", 1) == 1);
    exit(0);
  }
  CHECK(ep_wait(ep, -1) == 1 && evs[0].events == EPOLLIN && evs[0].data == 5);
  CHECK(sys_read(p[0], buf, sizeof buf) == 1);
  reap(pid);

  // EINTR when a signal arrives; epoll_wait is never restarted.
  set_handler(SIGUSR1, on_usr1, SA_RESTART);
  pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(30);
    sys_kill((int)sys_getppid(), SIGUSR1);
    exit(0);
  }
  CHECK(ep_wait(ep, 5000) == -EINTR && usr1 == 1);
  reap(pid);
  // epoll_pwait installs its signal mask for the duration of the wait: a
  // pending signal that stays blocked does not interrupt it...
  u64 block = SIGMASK(SIGUSR1), none = 0, saved = 0, mask = 0;
  CHECK(sys_rt_sigprocmask(SIG_BLOCK, &block, &saved, 8) == 0);
  CHECK(sys_kill((int)sys_getpid(), SIGUSR1) == 0);
  CHECK(sys_epoll_pwait(ep, evs, 8, 30, &block, 8) == 0);
  CHECK(usr1 == 1);
  // ...one that the mask unblocks does, and the old mask comes back after the handler.
  CHECK(sys_epoll_pwait(ep, evs, 8, 5000, &none, 8) == -EINTR);
  CHECK(usr1 == 2);
  CHECK(sys_rt_sigprocmask(SIG_SETMASK, NULL, &mask, 8) == 0 && mask == block);
  CHECK(sys_rt_sigprocmask(SIG_SETMASK, &saved, NULL, 8) == 0);
  set_handler(SIGUSR1, (void (*)(int))SIG_DFL, 0);

  // Hang-up and error: the other end goes away.
  sys_close(p[1]);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == EPOLLHUP);
  int q[2];
  CHECK(sys_pipe(q) == 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, q[1], EPOLLOUT, 6) == 0);
  sys_close(q[0]);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_DEL, p[0], NULL) == 0);
  CHECK(ep_wait(ep, 0) == 1 && (evs[0].events & EPOLLERR) && evs[0].data == 6);
  sys_close(q[1]);
  sys_close(p[0]);
  CHECK(ep_wait(ep, 0) == 0);
  sys_close(ep);
  print("epoll pipes ok\n");
}

// --- epoll over sockets, eventfd and timerfd --------------------------------------------

static void test_epoll_sources(void) {
  char buf[64];
  int sv[2];
  int ep = (int)sys_epoll_create1(0);
  CHECK(sys_socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, sv[0], EPOLLIN | EPOLLOUT | EPOLLRDHUP, 10) == 0);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == EPOLLOUT && evs[0].data == 10);
  CHECK(sys_write(sv[1], "x", 1) == 1);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == (EPOLLIN | EPOLLOUT));
  CHECK(sys_read(sv[0], buf, sizeof buf) == 1);

  // Edge-triggered on a socket, then EPOLLRDHUP when the peer shuts down writing.
  CHECK(ctl(ep, EPOLL_CTL_MOD, sv[0], EPOLLIN | EPOLLRDHUP | EPOLLET, 11) == 0);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(sys_write(sv[1], "yz", 2) == 2);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == EPOLLIN && evs[0].data == 11);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(sys_shutdown(sv[1], SHUT_WR) == 0);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == (EPOLLIN | EPOLLRDHUP));
  CHECK(sys_read(sv[0], buf, sizeof buf) == 2);
  CHECK(sys_read(sv[0], buf, sizeof buf) == 0);
  sys_close(sv[1]);
  CHECK(ep_wait(ep, 0) == 1 && (evs[0].events & EPOLLHUP));
  sys_close(sv[0]);

  // A listening socket becomes readable when a client connects. (A UNIX
  // socket with an abstract name: the demo page would preview a TCP port.)
  struct {
    u16 family;
    char path[32];
  } addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_UNIX;
  memcpy(addr.path + 1, "h5box-event-test", 16);
  usize addrlen = 2 + 1 + 16;
  int srv = (int)sys_socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK, 0);
  CHECK(srv >= 0 && sys_bind(srv, &addr, addrlen) == 0 && sys_listen(srv, 4) == 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, srv, EPOLLIN, 20) == 0);
  CHECK(ep_wait(ep, 0) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    sys_close(srv);
    int s = (int)sys_socket(AF_UNIX, SOCK_STREAM, 0);
    sleep_ms(30);
    CHECK(sys_connect(s, &addr, addrlen) == 0);
    CHECK(sys_write(s, "hi", 2) == 2);
    exit(0);
  }
  CHECK(ep_wait(ep, -1) == 1 && evs[0].events == EPOLLIN && evs[0].data == 20);
  int c = (int)sys_accept(srv, NULL, NULL);
  CHECK(c >= 0);
  CHECK(sys_accept(srv, NULL, NULL) == -EAGAIN);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, c, EPOLLIN, 21) == 0);
  CHECK(ep_wait(ep, 5000) == 1 && evs[0].data == 21 && (evs[0].events & EPOLLIN));
  CHECK(sys_read(c, buf, sizeof buf) == 2 && !memcmp(buf, "hi", 2));
  reap(pid);
  sys_close(c);
  sys_close(srv);
  CHECK(ep_wait(ep, 0) == 0);

  // eventfd: edge-triggered, a new edge for every write.
  int efd = (int)sys_eventfd2(0, EFD_NONBLOCK);
  CHECK(ctl(ep, EPOLL_CTL_ADD, efd, EPOLLIN | EPOLLET, 30) == 0);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(put(efd, 1) == 8);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].events == EPOLLIN && evs[0].data == 30);
  CHECK(ep_wait(ep, 0) == 0);
  CHECK(put(efd, 1) == 8);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].data == 30);
  CHECK(get(efd) == 2);

  // timerfd: readable on expiry, and not after the read.
  int tfd = (int)sys_timerfd_create(CLOCK_BOOTTIME, TFD_NONBLOCK);
  CHECK(tfd >= 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, tfd, EPOLLIN, 31) == 0);
  CHECK(ep_wait(ep, 0) == 0);
  set_timer(tfd, 0, 30, 0);
  CHECK(ep_wait(ep, -1) == 1 && evs[0].events == EPOLLIN && evs[0].data == 31);
  CHECK(get(tfd) == 1);
  CHECK(ep_wait(ep, 0) == 0);

  sys_close(tfd);
  sys_close(efd);
  sys_close(ep);
  print("epoll sources ok\n");
}

// --- epoll: closing, fork, nesting ------------------------------------------------------

static void test_epoll_lifetime(void) {
  int ep = (int)sys_epoll_create1(0);
  int p[2];
  CHECK(sys_pipe(p) == 0);
  CHECK(sys_write(p[1], "z", 1) == 1);

  // An entry belongs to the open file description, not to the descriptor.
  int dupfd = (int)sys_dup(p[0]);
  CHECK(ctl(ep, EPOLL_CTL_ADD, p[0], EPOLLIN, 40) == 0);
  CHECK(sys_close(p[0]) == 0);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].data == 40);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_DEL, p[0], NULL) == -EBADF);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_DEL, dupfd, NULL) == -ENOENT);
  // Closing the last descriptor removes it.
  CHECK(sys_close(dupfd) == 0);
  CHECK(ep_wait(ep, 0) == 0);
  // The same descriptor number now names another file: a new entry.
  int q[2];
  CHECK(sys_pipe(q) == 0);
  CHECK(ctl(ep, EPOLL_CTL_ADD, q[0], EPOLLIN, 41) == 0);
  CHECK(sys_epoll_ctl(ep, EPOLL_CTL_DEL, q[0], NULL) == 0);
  sys_close(q[0]);
  sys_close(q[1]);
  sys_close(p[1]);

  // The interest list is shared with a forked child.
  int efd = (int)sys_eventfd2(0, EFD_NONBLOCK);
  int efd2 = (int)sys_eventfd2(0, EFD_NONBLOCK);
  CHECK(ctl(ep, EPOLL_CTL_ADD, efd, EPOLLIN, 50) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(ep_wait(ep, 5000) == 1 && evs[0].data == 50);
    CHECK(ctl(ep, EPOLL_CTL_ADD, efd2, EPOLLIN, 51) == 0);
    CHECK(put(efd2, 1) == 8);
    exit(0);
  }
  sleep_ms(20);
  CHECK(put(efd, 1) == 8);
  reap(pid);
  CHECK(get(efd) == 1);
  CHECK(ctl(ep, EPOLL_CTL_ADD, efd2, EPOLLIN, 52) == -EEXIST);
  CHECK(ep_wait(ep, 0) == 1 && evs[0].data == 51);
  CHECK(get(efd2) == 1);
  sys_close(efd2);
  CHECK(ep_wait(ep, 0) == 0);

  // Nesting: an epoll fd is itself pollable.
  int inner = (int)sys_epoll_create1(0);
  int outer = (int)sys_epoll_create1(0);
  CHECK(ctl(inner, EPOLL_CTL_ADD, efd, EPOLLIN, 60) == 0);
  CHECK(ctl(outer, EPOLL_CTL_ADD, inner, EPOLLIN, 61) == 0);
  CHECK(ep_wait(outer, 0) == 0);
  struct kpollfd pfd = {inner, POLLIN, 0};
  CHECK(sys_poll(&pfd, 1, 0) == 0);
  pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(30);
    CHECK(put(efd, 1) == 8);
    exit(0);
  }
  CHECK(ep_wait(outer, -1) == 1 && evs[0].events == EPOLLIN && evs[0].data == 61);
  CHECK(sys_poll(&pfd, 1, 0) == 1 && pfd.revents == POLLIN);
  CHECK(ep_wait(inner, 0) == 1 && evs[0].data == 60);
  reap(pid);
  CHECK(get(efd) == 1);
  CHECK(ep_wait(outer, 0) == 0);
  CHECK(sys_poll(&pfd, 1, 0) == 0);

  // Loops and nesting deeper than four levels are refused.
  CHECK(ctl(inner, EPOLL_CTL_ADD, outer, EPOLLIN, 0) == -ELOOP);
  int chain[6];
  for (int i = 0; i < 6; i++) CHECK((chain[i] = (int)sys_epoll_create1(0)) >= 0);
  for (int i = 1; i < 5; i++) CHECK(ctl(chain[i - 1], EPOLL_CTL_ADD, chain[i], EPOLLIN, (u64)i) == 0);
  CHECK(ctl(chain[4], EPOLL_CTL_ADD, chain[5], EPOLLIN, 5) == -ELOOP);
  CHECK(ctl(chain[5], EPOLL_CTL_ADD, chain[0], EPOLLIN, 5) == -ELOOP);
  CHECK(ctl(chain[4], EPOLL_CTL_ADD, chain[0], EPOLLIN, 5) == -ELOOP);
  for (int i = 0; i < 6; i++) sys_close(chain[i]);

  // Closing the inner instance removes it from the outer one.
  CHECK(put(efd, 1) == 8);
  CHECK(ep_wait(outer, 0) == 1 && evs[0].data == 61);
  sys_close(inner);
  CHECK(ep_wait(outer, 0) == 0);

  sys_close(outer);
  sys_close(efd);
  sys_close(ep);
  print("epoll lifetime ok\n");
}

int app_main(int argc, char **argv) {
  test_eventfd();
  test_timerfd();
  test_epoll_errors();
  test_epoll_pipes();
  test_epoll_sources();
  test_epoll_lifetime();
  print("event ok\n");
  return 0;
}
