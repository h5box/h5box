// Record locks (fcntl F_GETLK, F_SETLK, F_SETLKW and the F_OFD_* ones) and
// flock(2), as Linux keeps them: SQLite's unix VFS, and with it Python's
// sqlite3, the sqlite3 program and Node's node:sqlite, lock databases with
// fcntl. Every expectation was first checked by running this program on
// Linux. `locks held <fd>` is the image the exec case runs.
#include "wali.h"

WALI(SYS_flock) i64 sys_flock(int fd, int op);

#define F_GETLK 5
#define F_SETLK 6
#define F_SETLKW 7
#define F_OFD_GETLK 36
#define F_OFD_SETLK 37
#define F_OFD_SETLKW 38
#define F_RDLCK 0
#define F_WRLCK 1
#define F_UNLCK 2
#define LOCK_SH 1
#define LOCK_EX 2
#define LOCK_NB 4
#define LOCK_UN 8
#ifndef EDEADLK
#define EDEADLK 35
#endif

struct kflock {
  i16 type, whence;
  i64 start, len;
  i32 pid;
};

static const char *PATH = "/tmp/locks.test";

static i64 lk(int fd, int cmd, int type, int whence, i64 start, i64 len) {
  struct kflock l;
  memset(&l, 0, sizeof l);
  l.type = (i16)type;
  l.whence = (i16)whence;
  l.start = start;
  l.len = len;
  return sys_fcntl(fd, cmd, (usize)&l);
}

/** F_GETLK (or F_OFD_GETLK) for a lock of `type` on [start, start+len): what holds it, or type F_UNLCK. */
static struct kflock getlk(int fd, int cmd, int type, i64 start, i64 len) {
  struct kflock l;
  memset(&l, 0, sizeof l);
  l.type = (i16)type;
  l.start = start;
  l.len = len;
  CHECK(sys_fcntl(fd, cmd, (usize)&l) == 0);
  return l;
}

static int held_by(struct kflock l, int type, i64 start, i64 len, int pid) {
  return l.type == type && l.whence == SEEK_SET && l.start == start && l.len == len && l.pid == pid;
}

static int open_rw(void) {
  int fd = (int)sys_open(PATH, O_RDWR | O_CREAT, 0644);
  CHECK(fd >= 0);
  return fd;
}

static void post(int fd) { CHECK(sys_write(fd, "x", 1) == 1); }
static void await_(int fd) {
  char c;
  CHECK(sys_read(fd, &c, 1) == 1);
}

static int exited_ok(int pid) {
  int st = 0;
  return sys_wait4(pid, &st, 0, NULL) == pid && WIFEXITED(st) && WEXITSTATUS(st) == 0;
}

static i64 now_ms(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000 + ts.nsec / 1000000;
}

static volatile int signalled;
static void on_usr1(int sig) { signalled = sig; }

/** Another process sees the locks of this one, and its own conflict with them. */
static void conflicts(void) {
  int fd = open_rw();
  int me = (int)sys_getpid();
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 10) == 0);
  CHECK(lk(fd, F_SETLK, F_RDLCK, SEEK_SET, 20, 10) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    int f = open_rw();
    CHECK(lk(f, F_SETLK, F_RDLCK, SEEK_SET, 5, 1) == -EAGAIN);
    CHECK(held_by(getlk(f, F_GETLK, F_WRLCK, 0, 1), F_WRLCK, 0, 10, me));
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 0, 100), F_WRLCK, 0, 10, me));
    // Read locks share, a write lock does not.
    CHECK(getlk(f, F_GETLK, F_RDLCK, 20, 10).type == F_UNLCK);
    CHECK(held_by(getlk(f, F_GETLK, F_WRLCK, 25, 1), F_RDLCK, 20, 10, me));
    CHECK(lk(f, F_SETLK, F_RDLCK, SEEK_SET, 25, 10) == 0);
    CHECK(lk(f, F_SETLK, F_WRLCK, SEEK_SET, 10, 10) == 0);
    // A process never conflicts with itself.
    CHECK(getlk(f, F_GETLK, F_WRLCK, 10, 10).type == F_UNLCK);
    exit(0);
  }
  CHECK(exited_ok(pid));
  // The child's locks went with it.
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 0) == 0);
  sys_close(fd);
  print("conflicts ok\n");
}

/** One owner's locks replace, split and merge; upgrades and downgrades. */
static void ranges(void) {
  int fd = open_rw();
  int me = (int)sys_getpid();
  int go[2], done[2];
  CHECK(sys_pipe(go) == 0 && sys_pipe(done) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    int f = open_rw();
    // 1: [0,100) write, [40,60) unlocked.
    await_(go[0]);
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 0, 100), F_WRLCK, 0, 40, me));
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 40, 100), F_WRLCK, 60, 40, me));
    CHECK(getlk(f, F_GETLK, F_WRLCK, 40, 20).type == F_UNLCK);
    post(done[1]);
    // 2: [0,10) and [10,20) read locks merge into one.
    await_(go[0]);
    CHECK(held_by(getlk(f, F_GETLK, F_WRLCK, 0, 30), F_RDLCK, 0, 20, me));
    post(done[1]);
    // 3: the middle of a read lock became a write lock.
    await_(go[0]);
    CHECK(held_by(getlk(f, F_GETLK, F_WRLCK, 0, 100), F_RDLCK, 0, 5, me));
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 0, 100), F_WRLCK, 5, 10, me));
    CHECK(held_by(getlk(f, F_GETLK, F_WRLCK, 15, 100), F_RDLCK, 15, 5, me));
    post(done[1]);
    // 4: downgraded to read: shared again.
    await_(go[0]);
    CHECK(getlk(f, F_GETLK, F_RDLCK, 0, 100).type == F_UNLCK);
    CHECK(held_by(getlk(f, F_GETLK, F_WRLCK, 0, 100), F_RDLCK, 0, 20, me));
    post(done[1]);
    // 5: l_len 0 is up to any end; a negative l_len ends before l_start; SEEK_CUR and SEEK_END.
    await_(go[0]);
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 1000000000, 1), F_WRLCK, 1000, 0, me));
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 0, 1000), F_WRLCK, 90, 10, me));
    CHECK(getlk(f, F_GETLK, F_WRLCK, 100, 1).type == F_UNLCK);
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 100, 100), F_WRLCK, 155, 5, me));
    CHECK(held_by(getlk(f, F_GETLK, F_RDLCK, 161, 800), F_WRLCK, 190, 10, me));
    post(done[1]);
    exit(0);
  }
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 100) == 0);
  CHECK(lk(fd, F_SETLK, F_UNLCK, SEEK_SET, 40, 20) == 0);
  post(go[1]);
  await_(done[0]);
  CHECK(lk(fd, F_SETLK, F_UNLCK, SEEK_SET, 0, 0) == 0);
  CHECK(lk(fd, F_SETLK, F_RDLCK, SEEK_SET, 0, 10) == 0);
  CHECK(lk(fd, F_SETLK, F_RDLCK, SEEK_SET, 10, 10) == 0);
  post(go[1]);
  await_(done[0]);
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 5, 10) == 0);
  post(go[1]);
  await_(done[0]);
  CHECK(lk(fd, F_SETLK, F_RDLCK, SEEK_SET, 0, 20) == 0);
  post(go[1]);
  await_(done[0]);
  CHECK(lk(fd, F_SETLK, F_UNLCK, SEEK_SET, 0, 0) == 0);
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 1000, 0) == 0);
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 100, -10) == 0);
  CHECK(sys_lseek(fd, 150, SEEK_SET) == 150);
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_CUR, 5, 5) == 0);
  CHECK(sys_ftruncate(fd, 200) == 0);
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_END, -10, 10) == 0);
  post(go[1]);
  await_(done[0]);
  CHECK(exited_ok(pid));
  // What a request may not be.
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, -1, 1) == -EINVAL);
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 5, -10) == -EINVAL);
  CHECK(lk(fd, F_SETLK, F_WRLCK, 7, 0, 1) == -EINVAL);
  CHECK(lk(fd, F_SETLK, 9, SEEK_SET, 0, 1) == -EINVAL);
  struct kflock l;
  memset(&l, 0, sizeof l);
  l.type = F_UNLCK;
  CHECK(sys_fcntl(fd, F_GETLK, (usize)&l) == -EINVAL);
  int ro = (int)sys_open(PATH, O_RDONLY, 0);
  int wo = (int)sys_open(PATH, O_WRONLY, 0);
  CHECK(lk(ro, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == -EBADF);
  CHECK(lk(wo, F_SETLK, F_RDLCK, SEEK_SET, 0, 1) == -EBADF);
  CHECK(lk(ro, F_SETLK, F_RDLCK, SEEK_SET, 0, 1) == 0);
  sys_close(ro);
  sys_close(wo);
  sys_close(fd);
  print("ranges ok\n");
}

/**
 * Closing any descriptor of the file drops all the process's locks on it;
 * fork() does not pass them on; exec keeps them; a process killed by a
 * signal loses them.
 */
static void ownership(void) {
  int fd = open_rw();
  int me = (int)sys_getpid();
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    // Not the child's: they conflict with its own requests.
    CHECK(held_by(getlk(fd, F_GETLK, F_WRLCK, 0, 1), F_WRLCK, 0, 1, me));
    CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == -EAGAIN);
    exit(0);
  }
  CHECK(exited_ok(pid));
  // Another descriptor of the same file, opened separately, closes: the lock is gone.
  int other = open_rw();
  sys_close(other);
  pid = (int)sys_fork();
  if (pid == 0) {
    int f = open_rw();
    CHECK(getlk(f, F_GETLK, F_WRLCK, 0, 0).type == F_UNLCK);
    exit(0);
  }
  CHECK(exited_ok(pid));
  // A duplicate's close does the same.
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == 0);
  sys_close((int)sys_dup(fd));
  pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(getlk(fd, F_GETLK, F_WRLCK, 0, 0).type == F_UNLCK);
    exit(0);
  }
  CHECK(exited_ok(pid));

  // exec keeps the locks; death by a signal drops them.
  int ready[2];
  CHECK(sys_pipe(ready) == 0);
  pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 100, 10) == 0);
    char num[12];
    int n = 0;
    for (int v = ready[1]; v || !n; v /= 10) num[n++] = (char)('0' + v % 10);
    char arg[12];
    for (int i = 0; i < n; i++) arg[i] = num[n - 1 - i];
    arg[n] = 0;
    char *argv[] = {"locks", "held", arg, NULL};
    char *envp[] = {NULL};
    sys_execve("/proc/self/exe", argv, envp);
    exit(98);
  }
  sys_close(ready[1]);
  await_(ready[0]);
  CHECK(held_by(getlk(fd, F_GETLK, F_RDLCK, 0, 1000), F_WRLCK, 100, 10, pid));
  CHECK(sys_kill(pid, SIGKILL) == 0);
  int st = 0;
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid && WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
  CHECK(getlk(fd, F_GETLK, F_WRLCK, 0, 0).type == F_UNLCK);
  sys_close(ready[0]);
  sys_close(fd);
  print("ownership ok\n");
}

/** F_SETLKW waits for the lock, a signal interrupts it (EINTR) unless SA_RESTART, and a cycle is EDEADLK. */
static void waiting(void) {
  int fd = open_rw();
  int locked[2];
  CHECK(sys_pipe(locked) == 0);
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    int f = open_rw();
    i64 t0 = now_ms();
    CHECK(lk(f, F_SETLKW, F_WRLCK, SEEK_SET, 0, 1) == 0);
    CHECK(now_ms() - t0 >= 150);
    exit(0);
  }
  sleep_ms(250);
  CHECK(lk(fd, F_SETLK, F_UNLCK, SEEK_SET, 0, 1) == 0);
  CHECK(exited_ok(pid));

  // A handler without SA_RESTART: EINTR. With it: the wait goes on until the lock is free.
  for (int restart = 0; restart < 2; restart++) {
    CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == 0);
    pid = (int)sys_fork();
    if (pid == 0) {
      set_handler(SIGUSR1, on_usr1, restart ? SA_RESTART : 0);
      int f = open_rw();
      post(locked[1]);
      i64 r = lk(f, F_SETLKW, F_WRLCK, SEEK_SET, 0, 1);
      CHECK(signalled == SIGUSR1);
      CHECK(r == (restart ? 0 : -EINTR));
      exit(0);
    }
    await_(locked[0]);
    sleep_ms(100);
    CHECK(sys_kill(pid, SIGUSR1) == 0);
    sleep_ms(100);
    CHECK(lk(fd, F_SETLK, F_UNLCK, SEEK_SET, 0, 1) == 0);
    CHECK(exited_ok(pid));
  }

  // This process holds byte 0 and the child byte 1; the child waits for byte 0, so waiting for byte 1 is a deadlock.
  CHECK(lk(fd, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == 0);
  pid = (int)sys_fork();
  if (pid == 0) {
    int f = open_rw();
    CHECK(lk(f, F_SETLK, F_WRLCK, SEEK_SET, 1, 1) == 0);
    post(locked[1]);
    CHECK(lk(f, F_SETLKW, F_WRLCK, SEEK_SET, 0, 1) == 0);
    exit(0);
  }
  await_(locked[0]);
  sleep_ms(150);
  CHECK(lk(fd, F_SETLKW, F_WRLCK, SEEK_SET, 1, 1) == -EDEADLK);
  CHECK(lk(fd, F_SETLK, F_UNLCK, SEEK_SET, 0, 1) == 0);
  CHECK(exited_ok(pid));
  sys_close(fd);
  print("waiting ok\n");
}

/** Open file description locks: owned by the description, conflicting with the process's classic locks. */
static void ofd(void) {
  int a = open_rw();
  int b = open_rw();
  int me = (int)sys_getpid();
  CHECK(lk(a, F_OFD_SETLK, F_WRLCK, SEEK_SET, 0, 10) == 0);
  // Another description in the same process conflicts, through OFD and classic locks alike.
  CHECK(lk(b, F_OFD_SETLK, F_WRLCK, SEEK_SET, 5, 1) == -EAGAIN);
  CHECK(lk(b, F_SETLK, F_RDLCK, SEEK_SET, 5, 1) == -EAGAIN);
  CHECK(held_by(getlk(b, F_OFD_GETLK, F_RDLCK, 0, 0), F_WRLCK, 0, 10, -1));
  CHECK(held_by(getlk(b, F_GETLK, F_RDLCK, 0, 0), F_WRLCK, 0, 10, -1));
  CHECK(getlk(a, F_OFD_GETLK, F_WRLCK, 0, 0).type == F_UNLCK);
  // A classic lock of this process conflicts with an OFD lock of the same process.
  CHECK(lk(b, F_SETLK, F_WRLCK, SEEK_SET, 20, 1) == 0);
  CHECK(lk(a, F_OFD_SETLK, F_WRLCK, SEEK_SET, 20, 1) == -EAGAIN);
  CHECK(held_by(getlk(a, F_OFD_GETLK, F_WRLCK, 20, 1), F_WRLCK, 20, 1, me));
  struct kflock l;
  memset(&l, 0, sizeof l);
  l.type = F_WRLCK;
  l.pid = 1;
  CHECK(sys_fcntl(a, F_OFD_SETLK, (usize)&l) == -EINVAL);
  // Closing another descriptor drops the classic lock, not the OFD one.
  sys_close(b);
  CHECK(lk(a, F_OFD_SETLK, F_WRLCK, SEEK_SET, 20, 1) == 0);
  b = open_rw();
  CHECK(lk(b, F_OFD_SETLK, F_WRLCK, SEEK_SET, 0, 1) == -EAGAIN);
  // A forked child shares the description, and so the lock; the lock goes when the last descriptor closes.
  int pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(lk(a, F_OFD_SETLK, F_WRLCK, SEEK_SET, 0, 10) == 0);
    CHECK(lk(b, F_SETLK, F_WRLCK, SEEK_SET, 0, 1) == -EAGAIN);
    exit(0);
  }
  CHECK(exited_ok(pid));
  CHECK(lk(b, F_OFD_SETLK, F_WRLCK, SEEK_SET, 0, 1) == -EAGAIN);
  int d = (int)sys_dup(a);
  sys_close(a);
  CHECK(lk(b, F_OFD_SETLK, F_WRLCK, SEEK_SET, 0, 1) == -EAGAIN);
  sys_close(d);
  CHECK(lk(b, F_OFD_SETLK, F_WRLCK, SEEK_SET, 0, 1) == 0);
  sys_close(b);
  print("ofd ok\n");
}

/** flock(2): whole-file locks of the open file description, which fcntl's locks do not see. */
static void flocks(void) {
  int a = open_rw();
  int b = open_rw();
  CHECK(sys_flock(a, LOCK_EX) == 0);
  CHECK(sys_flock(b, LOCK_EX | LOCK_NB) == -EAGAIN);
  CHECK(sys_flock(b, LOCK_SH | LOCK_NB) == -EAGAIN);
  // fcntl's locks and flock's do not conflict.
  CHECK(lk(b, F_SETLK, F_WRLCK, SEEK_SET, 0, 0) == 0);
  CHECK(lk(b, F_OFD_SETLK, F_WRLCK, SEEK_SET, 0, 0) == -EAGAIN);
  CHECK(lk(b, F_SETLK, F_UNLCK, SEEK_SET, 0, 0) == 0);
  // Shared locks share; converting is not atomic: the old lock goes first.
  CHECK(sys_flock(a, LOCK_SH) == 0);
  CHECK(sys_flock(b, LOCK_SH | LOCK_NB) == 0);
  CHECK(sys_flock(a, LOCK_EX | LOCK_NB) == -EAGAIN);
  CHECK(sys_flock(b, LOCK_EX | LOCK_NB) == 0);
  CHECK(sys_flock(a, LOCK_SH | LOCK_NB) == -EAGAIN);
  CHECK(sys_flock(b, LOCK_UN) == 0);
  CHECK(sys_flock(a, LOCK_SH | LOCK_NB) == 0);
  CHECK(sys_flock(a, 0) == -EINVAL);
  // The description's lock: shared with a forked child, kept while any descriptor of it is open.
  CHECK(sys_flock(a, LOCK_EX) == 0);
  int locked[2];
  CHECK(sys_pipe(locked) == 0);
  int pid = (int)sys_fork();
  if (pid == 0) {
    CHECK(sys_flock(a, LOCK_EX | LOCK_NB) == 0);
    sys_close(a);
    int c = open_rw();
    i64 t0 = now_ms();
    post(locked[1]);
    CHECK(sys_flock(c, LOCK_EX) == 0);
    CHECK(now_ms() - t0 >= 150);
    exit(0);
  }
  await_(locked[0]);
  int d = (int)sys_dup(a);
  sys_close(a);
  sleep_ms(250);
  sys_close(d);
  CHECK(exited_ok(pid));
  sys_close(b);
  print("flock ok\n");
}

int app_main(int argc, char **argv) {
  if (argc == 3 && !strcmp(argv[1], "held")) {
    // The exec'd image of ownership(): says so, then waits to be killed.
    int fd = 0;
    for (const char *p = argv[2]; *p; p++) fd = fd * 10 + (*p - '0');
    post(fd);
    for (;;) sleep_ms(1000);
  }
  sys_unlink(PATH);
  conflicts();
  ranges();
  ownership();
  waiting();
  ofd();
  flocks();
  sys_unlink(PATH);
  print("locks ok\n");
  return 0;
}
