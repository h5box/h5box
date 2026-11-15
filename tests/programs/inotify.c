// inotify: a watched directory, a watched file, rm_watch, oneshot, the mask
// flags, blocking reads and poll, FIONREAD and queue overflow.
#include "wali.h"

#define DIR "/tmp/inotify-test"
#define MAX_QUEUED_EVENTS 16384 // /proc/sys/fs/inotify/max_queued_events

static char buf[65536] __attribute__((aligned(8)));

struct ev {
  int wd;
  u32 mask, cookie;
  char name[32];
};
static struct ev evs[64];
static int nev;

static void parse(i64 len) {
  for (i64 off = 0; off < len;) {
    struct inotify_event *e = (struct inotify_event *)(buf + off);
    if (nev < 64) {
      struct ev *v = &evs[nev];
      v->wd = e->wd;
      v->mask = e->mask;
      v->cookie = e->cookie;
      v->name[0] = 0;
      if (e->len) memcpy(v->name, e->name, e->len < sizeof v->name ? e->len : sizeof v->name - 1);
    }
    nev++;
    off += (i64)sizeof *e + e->len;
  }
}

// Reads every queued event from a non-blocking inotify fd.
static void drain(int fd) {
  nev = 0;
  for (;;) {
    i64 n = sys_read(fd, buf, sizeof buf);
    if (n == -EAGAIN) return;
    CHECK(n > 0);
    parse(n);
  }
}

static void dump(void) {
  for (int i = 0; i < nev && i < 64; i++)
    eprint("  event %d: wd=%d mask=%x cookie=%u name=\"%s\"\n", i, evs[i].wd, evs[i].mask, evs[i].cookie, evs[i].name);
}

#define EVENT(i, w, m, n)                                                                       \
  do {                                                                                         \
    if (!((i) < nev && evs[i].wd == (w) && evs[i].mask == (u32)(m) && !strcmp(evs[i].name, n))) { \
      dump();                                                                                  \
      eprint("wanted event %d: %s \"%s\"\n", (i), #m, n);                                     \
      CHECK(0);                                                                                \
    }                                                                                          \
  } while (0)
#define COUNT(k)         \
  do {                   \
    if (nev != (k)) {    \
      dump();            \
      CHECK(nev == (k)); \
    }                    \
  } while (0)

static int touch(const char *path) {
  int fd = (int)sys_open(path, O_CREAT | O_WRONLY, 0644);
  CHECK(fd >= 0);
  return fd;
}

int app_main(int argc, char **argv) {
  // Leftovers from an earlier run.
  const char *names[] = {DIR "/a", DIR "/b", DIR "/f", DIR "/g", DIR "/o", DIR "/l", DIR "/x",
                         DIR "/y", DIR "/late", DIR "/late2", NULL};
  for (int i = 0; names[i]; i++) sys_unlink(names[i]);
  sys_rmdir(DIR "/sub");
  sys_rmdir(DIR);
  CHECK(sys_mkdir(DIR, 0755) == 0);

  // --- creating instances and watches ------------------------------------------------
  CHECK(sys_inotify_init1(1) == -EINVAL);
  int fd = (int)sys_inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
  CHECK(fd >= 0);
  CHECK(sys_fcntl(fd, F_GETFD, 0) == FD_CLOEXEC);
  CHECK(sys_fcntl(fd, F_GETFL, 0) & O_NONBLOCK);
  CHECK(sys_read(fd, buf, sizeof buf) == -EAGAIN);
  CHECK(sys_inotify_add_watch(0, DIR, IN_ALL_EVENTS) == -EINVAL); // not an inotify fd
  CHECK(sys_inotify_add_watch(fd, DIR, 0) == -EINVAL);
  CHECK(sys_inotify_add_watch(fd, DIR "/missing", IN_ALL_EVENTS) == -ENOENT);
  int wd = (int)sys_inotify_add_watch(fd, DIR, IN_ALL_EVENTS);
  CHECK(wd > 0);
  CHECK(sys_inotify_add_watch(fd, DIR, IN_ALL_EVENTS | IN_ONLYDIR) == wd);

  // --- events in a watched directory ---------------------------------------------------
  int f = touch(DIR "/a");
  CHECK(sys_write(f, "hello", 5) == 5);
  CHECK(sys_write(f, "world", 5) == 5); // the same event again: merged
  sys_close(f);
  CHECK(sys_chmod(DIR "/a", 0600) == 0);
  CHECK(sys_rename(DIR "/a", DIR "/b") == 0);
  f = (int)sys_open(DIR "/b", O_RDONLY, 0);
  CHECK(f >= 0);
  char tmp[16];
  CHECK(sys_read(f, tmp, sizeof tmp) == 10);
  sys_close(f);
  CHECK(sys_mkdir(DIR "/sub", 0755) == 0);
  CHECK(sys_unlink(DIR "/b") == 0);
  CHECK(sys_rmdir(DIR "/sub") == 0);

  int avail = 0;
  CHECK(sys_ioctl(fd, FIONREAD, &avail) == 0 && avail > 0);
  CHECK(sys_read(fd, buf, 8) == -EINVAL); // too small for the next event
  i64 got = sys_read(fd, buf, sizeof buf);
  CHECK(got == avail);
  // Names are NUL-padded to a multiple of the record header.
  struct inotify_event *first = (struct inotify_event *)buf;
  CHECK(first->len == 16 && first->name[0] == 'a');
  for (int i = 1; i < 16; i++) CHECK(first->name[i] == 0);
  nev = 0;
  parse(got);
  EVENT(0, wd, IN_CREATE, "a");
  EVENT(1, wd, IN_OPEN, "a");
  EVENT(2, wd, IN_MODIFY, "a");
  EVENT(3, wd, IN_CLOSE_WRITE, "a");
  EVENT(4, wd, IN_ATTRIB, "a");
  EVENT(5, wd, IN_MOVED_FROM, "a");
  EVENT(6, wd, IN_MOVED_TO, "b");
  CHECK(evs[5].cookie != 0 && evs[5].cookie == evs[6].cookie);
  EVENT(7, wd, IN_OPEN, "b");
  EVENT(8, wd, IN_ACCESS, "b");
  EVENT(9, wd, IN_CLOSE_NOWRITE, "b");
  EVENT(10, wd, IN_CREATE | IN_ISDIR, "sub");
  EVENT(11, wd, IN_DELETE, "b");
  EVENT(12, wd, IN_DELETE | IN_ISDIR, "sub");
  COUNT(13);
  CHECK(sys_read(fd, buf, sizeof buf) == -EAGAIN);
  print("directory events ok\n");

  // --- inotify_rm_watch ------------------------------------------------------------------
  CHECK(sys_inotify_rm_watch(fd, wd) == 0);
  drain(fd);
  EVENT(0, wd, IN_IGNORED, "");
  COUNT(1);
  CHECK(sys_inotify_rm_watch(fd, wd) == -EINVAL);
  print("rm_watch ok\n");

  // --- a watch on a single file ------------------------------------------------------------
  f = touch(DIR "/f");
  int fd2 = (int)sys_inotify_init1(IN_NONBLOCK);
  CHECK(fd2 >= 0);
  CHECK(sys_inotify_add_watch(fd2, DIR "/f", IN_ALL_EVENTS | IN_ONLYDIR) == -ENOTDIR);
  int fw = (int)sys_inotify_add_watch(fd2, DIR "/f",
                                      IN_MODIFY | IN_ATTRIB | IN_CLOSE_WRITE | IN_MOVE_SELF | IN_DELETE_SELF);
  CHECK(fw > 0);
  CHECK(sys_write(f, "x", 1) == 1);
  sys_close(f);
  CHECK(sys_rename(DIR "/f", DIR "/g") == 0);
  CHECK(sys_unlink(DIR "/g") == 0);
  drain(fd2);
  EVENT(0, fw, IN_MODIFY, "");
  EVENT(1, fw, IN_CLOSE_WRITE, "");
  EVENT(2, fw, IN_MOVE_SELF, "");
  EVENT(3, fw, IN_ATTRIB, ""); // the link count
  EVENT(4, fw, IN_DELETE_SELF, "");
  EVENT(5, fw, IN_IGNORED, "");
  COUNT(6);
  sys_close(fd2);
  print("file watch ok\n");

  // --- IN_ONESHOT -------------------------------------------------------------------------
  f = touch(DIR "/o");
  int ow = (int)sys_inotify_add_watch(fd, DIR "/o", IN_MODIFY | IN_ATTRIB | IN_ONESHOT);
  CHECK(ow > 0);
  CHECK(sys_write(f, "1", 1) == 1);
  CHECK(sys_fchmod(f, 0600) == 0);
  drain(fd);
  EVENT(0, ow, IN_MODIFY, "");
  EVENT(1, ow, IN_IGNORED, "");
  COUNT(2);
  CHECK(sys_inotify_rm_watch(fd, ow) == -EINVAL);
  print("oneshot ok\n");

  // --- IN_MASK_ADD, IN_MASK_CREATE, IN_DONT_FOLLOW, IN_EXCL_UNLINK ------------------------------
  int w1 = (int)sys_inotify_add_watch(fd, DIR "/o", IN_MODIFY);
  CHECK(w1 > 0 && w1 != ow);
  CHECK(sys_inotify_add_watch(fd, DIR "/o", IN_ATTRIB | IN_MASK_CREATE) == -EEXIST);
  CHECK(sys_inotify_add_watch(fd, DIR "/o", IN_ATTRIB | IN_MASK_ADD | IN_MASK_CREATE) == -EINVAL);
  CHECK(sys_inotify_add_watch(fd, DIR "/o", IN_ATTRIB | IN_MASK_ADD) == w1);
  CHECK(sys_write(f, "2", 1) == 1);
  CHECK(sys_fchmod(f, 0644) == 0);
  drain(fd);
  EVENT(0, w1, IN_MODIFY, "");
  EVENT(1, w1, IN_ATTRIB, "");
  COUNT(2);
  CHECK(sys_inotify_add_watch(fd, DIR "/o", IN_ATTRIB) == w1); // replaces the mask
  CHECK(sys_write(f, "3", 1) == 1);
  CHECK(sys_fchmod(f, 0600) == 0);
  drain(fd);
  EVENT(0, w1, IN_ATTRIB, "");
  COUNT(1);
  sys_close(f);
  drain(fd);
  CHECK(sys_symlink("o", DIR "/l") == 0);
  int wl = (int)sys_inotify_add_watch(fd, DIR "/l", IN_ATTRIB | IN_DONT_FOLLOW);
  CHECK(wl > 0 && wl != w1); // the link itself
  CHECK(sys_inotify_add_watch(fd, DIR "/l", IN_ATTRIB) == w1); // followed to "o"
  CHECK(sys_inotify_add_watch(fd, DIR, IN_DELETE | IN_EXCL_UNLINK) > 0);
  print("mask flags ok\n");

  // --- blocking read and poll --------------------------------------------------------------
  int fd3 = (int)sys_inotify_init1(0);
  CHECK(fd3 >= 0);
  int w3 = (int)sys_inotify_add_watch(fd3, DIR, IN_CREATE);
  CHECK(w3 > 0);
  struct kpollfd p = {fd3, POLLIN, 0};
  CHECK(sys_poll(&p, 1, 0) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    sleep_ms(100);
    sys_close(touch(DIR "/late"));
    exit(0);
  }
  got = sys_read(fd3, buf, sizeof buf); // blocks until the child creates the file
  nev = 0;
  parse(got);
  EVENT(0, w3, IN_CREATE, "late");
  COUNT(1);
  int status;
  CHECK(sys_wait4(pid, &status, 0, NULL) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);
  pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    sleep_ms(100);
    sys_close(touch(DIR "/late2"));
    exit(0);
  }
  CHECK(sys_poll(&p, 1, 5000) == 1 && (p.revents & POLLIN));
  got = sys_read(fd3, buf, sizeof buf);
  nev = 0;
  parse(got);
  EVENT(0, w3, IN_CREATE, "late2");
  CHECK(sys_wait4(pid, &status, 0, NULL) == pid);
  sys_close(fd3);
  print("blocking read ok\n");

  // --- overflow -------------------------------------------------------------------------------
  int fd4 = (int)sys_inotify_init1(IN_NONBLOCK);
  CHECK(fd4 >= 0);
  int x = touch(DIR "/x"), y = touch(DIR "/y");
  int w4 = (int)sys_inotify_add_watch(fd4, DIR, IN_MODIFY);
  CHECK(w4 > 0);
  // Alternate between two files so that no two consecutive events merge.
  for (int i = 0; i < MAX_QUEUED_EVENTS + 10; i++) CHECK(sys_write(i & 1 ? y : x, "z", 1) == 1);
  int total = 0, last_wd = 0;
  u32 last_mask = 0;
  for (;;) {
    i64 n = sys_read(fd4, buf, sizeof buf);
    if (n == -EAGAIN) break;
    CHECK(n > 0);
    for (i64 off = 0; off < n;) {
      struct inotify_event *e = (struct inotify_event *)(buf + off);
      total++;
      last_wd = e->wd;
      last_mask = e->mask;
      off += (i64)sizeof *e + e->len;
    }
  }
  CHECK(total == MAX_QUEUED_EVENTS + 1 && last_wd == -1 && last_mask == IN_Q_OVERFLOW);
  sys_close(x);
  sys_close(y);
  sys_close(fd4);
  print("overflow ok\n");

  for (int i = 0; names[i]; i++) sys_unlink(names[i]);
  CHECK(sys_rmdir(DIR) == 0);
  sys_close(fd);
  print("inotify ok\n");
  return 0;
}
