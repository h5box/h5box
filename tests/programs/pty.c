// Pseudo-terminals: /dev/ptmx and /dev/pts, the line discipline seen from the
// master, a shell on the slave (echo, editing, ^C, SIGWINCH) and hangup.
#include "wali.h"

static volatile int winched;
static void on_winch(int sig) { winched++; }

// Waits for SIGWINCH, then reports the window size (run as a shell job).
static int winch_job(void) {
  set_handler(SIGWINCH, on_winch, 0);
  print("winch ready\n");
  for (int i = 0; i < 1000 && !winched; i++) sleep_ms(10);
  struct kwinsize ws;
  CHECK(sys_ioctl(0, TIOCGWINSZ, &ws) == 0);
  print("winch %dx%d\n", ws.rows, ws.cols);
  return winched ? 0 : 1;
}

static char *put_num(char *dst, int v) {
  char tmp[12];
  int n = 0;
  do tmp[n++] = (char)('0' + v % 10), v /= 10;
  while (v);
  while (n) *dst++ = tmp[--n];
  *dst = 0;
  return dst;
}

static void put(int fd, const char *s) { CHECK(sys_write(fd, s, strlen(s)) == (i64)strlen(s)); }

// readlink("/proc/self/fd/<fd>") is `want` (what ttyname() relies on).
static int fd_link_is(int fd, const char *want) {
  char path[32] = "/proc/self/fd/", target[64];
  put_num(path + strlen(path), fd);
  i64 n = sys_readlink(path, target, sizeof target - 1);
  if (n < 0) return 0;
  target[n] = 0;
  return !strcmp(target, want);
}

// /dev/pts lists terminal number `n`.
static int pts_lists(int n) {
  char want[12];
  put_num(want, n);
  int dir = (int)sys_open("/dev/pts", O_RDONLY | O_DIRECTORY, 0);
  CHECK(dir >= 0);
  static char ents[4096];
  int found = 0;
  i64 len;
  while ((len = sys_getdents64(dir, ents, sizeof ents)) > 0) {
    for (i64 off = 0; off < len;) {
      struct kdirent *d = (struct kdirent *)(ents + off);
      if (!strcmp(d->name, want)) found = 1;
      off += d->reclen;
    }
  }
  sys_close(dir);
  return found;
}

static i64 now_ms(void) {
  struct ktimespec ts;
  sys_clock_gettime(1, &ts);
  return ts.sec * 1000 + ts.nsec / 1000000;
}

// --- a tiny expect over the master -------------------------------------------------

static char seen[65536];
static usize seen_len, seen_pos;

static int expect(int m, const char *want) {
  usize wl = strlen(want);
  i64 deadline = now_ms() + 20000;
  for (;;) {
    for (usize i = seen_pos; i + wl <= seen_len; i++) {
      if (!memcmp(seen + i, want, wl)) {
        seen_pos = i + wl;
        return 1;
      }
    }
    if (now_ms() > deadline) break;
    if (seen_len == sizeof seen) {
      usize keep = seen_len - seen_pos;
      memcpy(seen, seen + seen_pos, keep);
      seen_len = keep;
      seen_pos = 0;
    }
    struct kpollfd p = {m, POLLIN, 0};
    if (sys_poll(&p, 1, 100) <= 0) continue;
    i64 n = sys_read(m, seen + seen_len, sizeof seen - seen_len);
    if (n <= 0) break;
    seen_len += (usize)n;
  }
  eprint("pty: expected \"%s\"; the master read:\n", want);
  sys_write(2, seen + seen_pos, seen_len - seen_pos);
  eprint("\n");
  return 0;
}

int app_main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "winch")) return winch_job();
  if (argc > 1 && !strcmp(argv[1], "hang")) {
    print("hang ready\n");
    sleep_ms(20000);
    return 0;
  }

  static char self[256];
  i64 self_len = sys_readlink("/proc/self/exe", self, sizeof self - 1);
  CHECK(self_len > 0);
  self[self_len] = 0;

  char buf[256];
  struct kpollfd p;
  struct kstat st1, st2;
  struct ktermios tio;
  struct kwinsize ws;

  // --- a pair: the slave is locked until unlockpt() ----------------------------------
  int m = (int)sys_open("/dev/ptmx", O_RDWR | O_NOCTTY, 0);
  CHECK(m >= 0);
  int n = -1, lock = -1;
  CHECK(sys_ioctl(m, TIOCGPTN, &n) == 0 && n >= 0);
  char name[32] = "/dev/pts/";
  put_num(name + strlen(name), n);
  CHECK(sys_ioctl(m, TIOCGPTLCK, &lock) == 0 && lock == 1);
  CHECK(sys_open(name, O_RDWR | O_NOCTTY, 0) == -EIO);
  lock = 0;
  CHECK(sys_ioctl(m, TIOCSPTLCK, &lock) == 0);
  CHECK(sys_ioctl(m, TIOCGPTLCK, &lock) == 0 && lock == 0);
  CHECK(pts_lists(n));
  CHECK(fd_link_is(m, "/dev/ptmx"));
  CHECK(sys_ioctl(m, TCGETS, &tio) == 0); // isatty(master)
  // No slave opened yet: nothing to read, and no hangup either.
  p = (struct kpollfd){m, POLLIN, 0};
  CHECK(sys_poll(&p, 1, 0) == 0);

  int s = (int)sys_open(name, O_RDWR | O_NOCTTY, 0);
  CHECK(s >= 0);
  CHECK(fd_link_is(s, name));
  CHECK(sys_fstat(s, &st1) == 0 && sys_stat(name, &st2) == 0);
  CHECK(st1.dev == st2.dev && st1.ino == st2.ino);
  CHECK((st1.mode & S_IFMT) == S_IFCHR && st1.rdev == (136u << 8 | (u32)n));
  print("master and slave ok\n");

  // --- data: slave output is post-processed, master input is typed ----------------------
  CHECK(sys_write(s, "out\n", 4) == 4);
  int avail = 0;
  CHECK(sys_ioctl(m, FIONREAD, &avail) == 0 && avail == 5);
  CHECK(sys_read(m, buf, sizeof buf) == 5 && !memcmp(buf, "out\r\n", 5));
  put(m, "ab");
  p = (struct kpollfd){s, POLLIN, 0};
  CHECK(sys_poll(&p, 1, 0) == 0); // canonical mode: no complete line yet
  put(m, "c\r");
  CHECK(sys_poll(&p, 1, 0) == 1 && (p.revents & POLLIN));
  CHECK(sys_read(s, buf, sizeof buf) == 4 && !memcmp(buf, "abc\n", 4));
  CHECK(sys_read(m, buf, sizeof buf) == 5 && !memcmp(buf, "abc\r\n", 5)); // the echo
  CHECK(sys_fcntl(m, F_SETFL, O_NONBLOCK) == 0);
  CHECK(sys_read(m, buf, sizeof buf) == -EAGAIN);
  CHECK(sys_fcntl(m, F_SETFL, 0) == 0);
  // Flow control: writers on the slave wait while the master holds 64 KiB unread.
  static char chunk[4096];
  memset(chunk, 'x', sizeof chunk);
  CHECK(sys_fcntl(s, F_SETFL, O_NONBLOCK) == 0);
  i64 queued = 0, r;
  while ((r = sys_write(s, chunk, sizeof chunk)) > 0) queued += r;
  CHECK(r == -EAGAIN && queued >= 65536);
  p = (struct kpollfd){s, POLLOUT, 0};
  CHECK(sys_poll(&p, 1, 0) == 0);
  while (queued > 0) {
    r = sys_read(m, chunk, sizeof chunk);
    CHECK(r > 0);
    queued -= r;
  }
  CHECK(queued == 0 && sys_poll(&p, 1, 0) == 1 && (p.revents & POLLOUT));
  CHECK(sys_fcntl(s, F_SETFL, 0) == 0);
  // A blocking writer sleeps until the master reads.
  int writer = (int)sys_fork();
  CHECK(writer >= 0);
  if (writer == 0) {
    sys_close(m);
    for (int i = 0; i < 32; i++)
      if (sys_write(s, chunk, sizeof chunk) != sizeof chunk) exit(1);
    exit(0);
  }
  for (queued = 32 * sizeof chunk; queued > 0; queued -= r) CHECK((r = sys_read(m, chunk, sizeof chunk)) > 0);
  int status = 0;
  CHECK(sys_wait4(writer, &status, 0, NULL) == writer && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  print("data flow ok\n");

  // --- settings and window size are the slave's, from either end -------------------------
  CHECK(sys_ioctl(m, TCGETS, &tio) == 0 && (tio.lflag & ECHO) && (tio.lflag & ICANON));
  tio.lflag &= ~(u32)ECHO;
  CHECK(sys_ioctl(m, TCSETS, &tio) == 0);
  CHECK(sys_ioctl(s, TCGETS, &tio) == 0 && !(tio.lflag & ECHO));
  tio.lflag |= ECHO;
  CHECK(sys_ioctl(s, TCSETS, &tio) == 0);
  CHECK(sys_ioctl(s, TIOCGWINSZ, &ws) == 0 && ws.rows == 0 && ws.cols == 0);
  ws.rows = 30;
  ws.cols = 100;
  CHECK(sys_ioctl(m, TIOCSWINSZ, &ws) == 0);
  memset(&ws, 0, sizeof ws);
  CHECK(sys_ioctl(s, TIOCGWINSZ, &ws) == 0 && ws.rows == 30 && ws.cols == 100);
  ws.rows = 31;
  CHECK(sys_ioctl(s, TIOCSWINSZ, &ws) == 0);
  CHECK(sys_ioctl(m, TIOCGWINSZ, &ws) == 0 && ws.rows == 31 && ws.cols == 100);
  print("termios and window size ok\n");

  // --- TIOCGPTPEER, then the last slave closing --------------------------------------------
  int peer = (int)sys_ioctl(m, TIOCGPTPEER, (void *)(usize)(O_RDWR | O_NOCTTY));
  CHECK(peer >= 0 && fd_link_is(peer, name));
  sys_close(peer);
  sys_close(s);
  p = (struct kpollfd){m, POLLIN, 0};
  CHECK(sys_poll(&p, 1, 0) == 1 && (p.revents & POLLHUP));
  CHECK(sys_read(m, buf, sizeof buf) == -EIO);
  print("slave close ok\n");

  // --- a shell on the slave, as forkpty() + login_tty() set it up ----------------------------
  s = (int)sys_open(name, O_RDWR | O_NOCTTY, 0);
  CHECK(s >= 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    sys_close(m);
    if (sys_setsid() < 0 || sys_ioctl(s, TIOCSCTTY, NULL) != 0) exit(98);
    sys_dup2(s, 0);
    sys_dup2(s, 1);
    sys_dup2(s, 2);
    sys_close(s);
    // The toolbox's shell, whatever /bin/sh is: it reads the terminal in
    // canonical mode, which the checks below exercise (ash edits lines itself).
    char *av[] = {"sh", NULL};
    sys_execve("/bin/toolbox", av, environ);
    exit(127);
  }
  sys_close(s);

  CHECK(expect(m, "# "));
  put(m, "echo hello pty\r");
  CHECK(expect(m, "echo hello pty\r\nhello pty\r\n"));
  print("command output ok\n");

  CHECK(expect(m, "# "));
  // "echx", erase, "o ed", ^U kills the line, then the command that runs.
  put(m, "echx\x7fo ed\x15" "echo edited\r");
  CHECK(expect(m, "echx\b \bo ed"));
  CHECK(expect(m, "\r\nedited\r\n"));
  print("canonical editing ok\n");

  CHECK(expect(m, "# "));
  put(m, self);
  put(m, " hang\r");
  CHECK(expect(m, "hang ready\r\n"));
  put(m, "\x03");
  CHECK(expect(m, "^C"));
  CHECK(expect(m, "# "));
  put(m, "echo status=$?\r");
  CHECK(expect(m, "status=130\r\n"));
  print("^C ok\n");

  CHECK(expect(m, "# "));
  put(m, self);
  put(m, " winch\r");
  CHECK(expect(m, "winch ready\r\n"));
  ws.rows = 40;
  ws.cols = 120;
  CHECK(sys_ioctl(m, TIOCSWINSZ, &ws) == 0);
  CHECK(expect(m, "winch 40x120\r\n"));
  print("SIGWINCH ok\n");

  // Closing the master hangs up the slave: the session leader gets SIGHUP.
  CHECK(expect(m, "# "));
  sys_close(m);
  status = 0;
  CHECK(sys_wait4(pid, &status, 0, NULL) == pid);
  CHECK(WIFSIGNALED(status) && WTERMSIG(status) == SIGHUP);
  CHECK(sys_stat(name, &st2) == -ENOENT);
  print("hangup ok\n");

  // --- a slave that outlives its master --------------------------------------------------
  m = (int)sys_open("/dev/ptmx", O_RDWR | O_NOCTTY, 0);
  CHECK(m >= 0);
  int again = -1;
  CHECK(sys_ioctl(m, TIOCGPTN, &again) == 0 && again == n); // the number was freed
  lock = 0;
  CHECK(sys_ioctl(m, TIOCSPTLCK, &lock) == 0);
  s = (int)sys_open(name, O_RDWR | O_NOCTTY, 0);
  CHECK(s >= 0);
  put(m, "lost\r");
  sys_close(m);
  CHECK(!pts_lists(n));
  CHECK(sys_read(s, buf, sizeof buf) == 0);
  CHECK(sys_write(s, "x", 1) == -EIO);
  CHECK(sys_ioctl(s, TCGETS, &tio) == -EIO);
  p = (struct kpollfd){s, POLLIN, 0};
  CHECK(sys_poll(&p, 1, 0) == 1 && (p.revents & POLLHUP));
  sys_close(s);
  print("hung-up slave ok\n");

  print("pty ok\n");
  return 0;
}
