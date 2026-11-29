// Regular files opened to read: what read, pread, readv, lseek, fstat and close answer while the file's bytes,
// its attributes and its descriptor change under them. A box answers these calls in the thread's own worker
// for as long as it may (kernel/lease.ts), so every case here is one where it has to stop, or to have stopped.
// Every expectation was first checked by running this program on Linux (tests/programs/native/README.md).
//
//   lease                 all the cases; prints "lease: ok"
//   lease exec-child ...  what the exec case runs in the new image
//   lease hold PATH       opens PATH, reads 2 bytes, prints "held FD", then obeys the letters on its standard input:
//                         r reads 4 bytes ("r:N:BYTES"), s prints the size fstat gives ("s:SIZE"), c closes ("c:RESULT"),
//                         q quits. For tests that change the file from outside (tests/integration/lease.test.ts).
#define WALI_THREADS
#include "wali.h"

#ifndef sys_readv
WALI(SYS_readv) i64 sys_readv(int fd, const struct kiovec *iov, int cnt);
#endif
#ifndef sys_newfstatat
WALI(SYS_newfstatat) i64 sys_newfstatat(int dirfd, const char *path, struct kstat *st, int flags);
#endif
#ifndef sys_flock
WALI(SYS_flock) i64 sys_flock(int fd, int op);
#endif
#ifndef AT_EMPTY_PATH
#define AT_EMPTY_PATH 0x1000
#endif
#ifndef LOCK_SH
#define LOCK_SH 1
#define LOCK_EX 2
#define LOCK_NB 4
#endif
#ifndef F_SETLK
#define F_GETLK 5
#define F_SETLK 6
#endif
#ifndef F_WRLCK
#define F_RDLCK 0
#define F_WRLCK 1
#define F_UNLCK 2
#endif
#ifndef FIONREAD
#define FIONREAD 0x541b
#endif
#ifndef SEEK_DATA
#define SEEK_DATA 3
#endif
#ifndef ENXIO
#define ENXIO 6
#endif
#ifndef O_APPEND
#define O_APPEND 02000
#endif

struct kflock64 {
  i16 type, whence;
  i32 pad;
  i64 start, len;
  i32 pid, pad2;
};

#define DIR "/tmp/lease-test"
#define BIG (700 * 1024)

static u8 big[BIG];
static u8 got[BIG];

/** Byte `i` of the big file. */
static u8 pattern(usize i) {
  return (u8)((i * 7 + (i >> 9) * 13 + 3) % 251);
}

static void put(const char *path, const void *data, usize len) {
  int fd = (int)sys_open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
  CHECK(fd >= 0);
  for (usize done = 0; done < len;) {
    i64 n = sys_write(fd, (const char *)data + done, len - done);
    CHECK(n > 0);
    done += (usize)n;
  }
  CHECK(sys_close(fd) == 0);
}

static void puts_(const char *path, const char *text) {
  put(path, text, strlen(text));
}

static i64 size_by_fstat(int fd) {
  struct kstat st;
  CHECK(sys_fstat(fd, &st) == 0);
  return st.size;
}

static i64 nlink_of(int fd) {
  struct kstat st;
  CHECK(sys_fstat(fd, &st) == 0);
  return (i64)st.nlink;
}

static int wait_status(int pid) {
  int status = 0;
  CHECK(sys_wait4(pid, &status, 0, NULL) == pid);
  CHECK(WIFEXITED(status));
  return WEXITSTATUS(status);
}

// --- one descriptor ------------------------------------------------------------------------------

static void basics(void) {
  char buf[64];
  struct kstat st;
  puts_(DIR "/s", "hello world\n");
  int fd = (int)sys_open(DIR "/s", O_RDONLY, 0);
  CHECK(fd >= 0);
  CHECK(sys_fstat(fd, &st) == 0 && st.size == 12 && (st.mode & 0170000) == 0100000 && (st.mode & 0777) == 0644 && st.nlink == 1);
  CHECK(sys_newfstatat(fd, "", &st, AT_EMPTY_PATH) == 0 && st.size == 12);
  CHECK(sys_read(fd, buf, 0) == 0);
  CHECK(sys_read(fd, buf, 5) == 5 && memcmp(buf, "hello", 5) == 0);
  CHECK(sys_lseek(fd, 0, SEEK_CUR) == 5);
  CHECK(sys_fcntl(fd, F_GETFL, 0) >= 0 && sys_fcntl(fd, F_GETFD, 0) == 0);
  int avail = -1;
  CHECK(sys_ioctl(fd, FIONREAD, &avail) == 0 && avail == 7);
  CHECK(sys_read(fd, buf, sizeof buf) == 7 && memcmp(buf, " world\n", 7) == 0);
  CHECK(sys_read(fd, buf, sizeof buf) == 0);
  CHECK(sys_lseek(fd, 0, SEEK_CUR) == 12);
  CHECK(sys_pread(fd, buf, 5, 6) == 5 && memcmp(buf, "world", 5) == 0);
  CHECK(sys_pread(fd, buf, 5, 12) == 0 && sys_pread(fd, buf, 5, 1000) == 0);
  CHECK(sys_pread(fd, buf, 5, -1) == -EINVAL);
  CHECK(sys_lseek(fd, 0, SEEK_CUR) == 12);
  CHECK(sys_lseek(fd, 0, SEEK_SET) == 0);
  CHECK(sys_lseek(fd, -3, SEEK_END) == 9 && sys_read(fd, buf, sizeof buf) == 3 && memcmp(buf, "ld\n", 3) == 0);
  CHECK(sys_lseek(fd, -1, SEEK_SET) == -EINVAL && sys_lseek(fd, -13, SEEK_END) == -EINVAL);
  CHECK(sys_lseek(fd, 0, 77) == -EINVAL);
  CHECK(sys_lseek(fd, 0, SEEK_CUR) == 12);
  CHECK(sys_lseek(fd, 4, SEEK_DATA) == 4 && sys_lseek(fd, 12, SEEK_DATA) == -ENXIO);
  CHECK(sys_read(fd, buf, 2) == 2 && memcmp(buf, "o ", 2) == 0);
  CHECK(sys_lseek(fd, 100, SEEK_SET) == 100 && sys_read(fd, buf, 4) == 0 && sys_lseek(fd, 0, SEEK_CUR) == 100);
  // Past what a 32-bit offset holds, and back.
  CHECK(sys_lseek(fd, 0x123456789ll, SEEK_SET) == 0x123456789ll && sys_read(fd, buf, 4) == 0);
  CHECK(sys_lseek(fd, -0x123456788ll, SEEK_CUR) == 1 && sys_read(fd, buf, 4) == 4 && memcmp(buf, "ello", 4) == 0);
  // Writing through a descriptor opened to read.
  CHECK(sys_write(fd, "x", 1) == -EBADF);
  CHECK(sys_close(fd) == 0);
  CHECK(sys_close(fd) == -EBADF);
  CHECK(sys_read(fd, buf, 1) == -EBADF && sys_lseek(fd, 0, SEEK_CUR) == -EBADF && sys_fstat(fd, &st) == -EBADF);
  CHECK(sys_pread(fd, buf, 1, 0) == -EBADF);

  // An empty file.
  puts_(DIR "/empty", "");
  fd = (int)sys_open(DIR "/empty", O_RDONLY, 0);
  CHECK(fd >= 0 && size_by_fstat(fd) == 0 && sys_read(fd, buf, 8) == 0 && sys_lseek(fd, 0, SEEK_END) == 0);
  CHECK(sys_close(fd) == 0);

  // O_APPEND and O_NONBLOCK mean nothing to a reader.
  fd = (int)sys_open(DIR "/s", O_RDONLY | O_APPEND | O_NONBLOCK | O_CLOEXEC, 0);
  CHECK(fd >= 0 && sys_fcntl(fd, F_GETFD, 0) == 1);
  CHECK(sys_read(fd, buf, 5) == 5 && memcmp(buf, "hello", 5) == 0 && sys_close(fd) == 0);
}

/** The lowest free descriptor is the one given out, whoever closed it and however. */
static void numbers(void) {
  char c;
  int a = (int)sys_open(DIR "/s", O_RDONLY, 0);
  CHECK(a >= 0 && sys_close(a) == 0);
  for (int i = 0; i < 200; i++) {
    int fd = (int)sys_open(DIR "/s", O_RDONLY, 0);
    CHECK(fd == a);
    CHECK(sys_read(fd, &c, 1) == 1 && c == 'h');
    CHECK(sys_close(fd) == 0);
  }
  int b = (int)sys_open(DIR "/s", O_RDONLY, 0);
  int d = (int)sys_open(DIR "/s", O_RDONLY, 0);
  CHECK(b == a && d == a + 1);
  CHECK(sys_close(b) == 0);
  CHECK(sys_dup(d) == a);
  CHECK(sys_close(a) == 0 && sys_close(d) == 0);
  // A closed number is free for a pipe and for dup2, and a pipe's end is no file read without the kernel.
  b = (int)sys_open(DIR "/s", O_RDONLY, 0);
  CHECK(b == a && sys_close(b) == 0);
  int p[2];
  CHECK(sys_pipe(p) == 0 && p[0] == a && p[1] == a + 1);
  CHECK(sys_write(p[1], "q", 1) == 1 && sys_read(p[0], &c, 1) == 1 && c == 'q');
  CHECK(sys_close(p[0]) == 0 && sys_close(p[1]) == 0);
  b = (int)sys_open(DIR "/s", O_RDONLY, 0);
  d = (int)sys_open(DIR "/empty", O_RDONLY, 0);
  CHECK(b == a && d == a + 1);
  CHECK(sys_read(b, &c, 1) == 1 && c == 'h');
  // dup2 over a descriptor being read: it is the other file from then on.
  CHECK(sys_dup2(d, b) == b);
  CHECK(sys_read(b, &c, 1) == 0 && size_by_fstat(b) == 0);
  CHECK(sys_close(b) == 0 && sys_close(d) == 0);
}

// --- many bytes ---------------------------------------------------------------------------------

static void bytes(void) {
  for (usize i = 0; i < BIG; i++) big[i] = pattern(i);
  put(DIR "/big", big, BIG);
  int fd = (int)sys_open(DIR "/big", O_RDONLY, 0);
  CHECK(fd >= 0 && size_by_fstat(fd) == BIG);
  // Small reads to the end.
  usize at = 0;
  for (;;) {
    i64 n = sys_read(fd, got, 1000);
    CHECK(n >= 0);
    if (n == 0) break;
    CHECK(n == 1000 || at + (usize)n == BIG);
    CHECK(memcmp(got, big + at, (usize)n) == 0);
    at += (usize)n;
  }
  CHECK(at == BIG && sys_lseek(fd, 0, SEEK_CUR) == BIG);
  // One read of it all, and one that asks for more than there is.
  CHECK(sys_lseek(fd, 0, SEEK_SET) == 0);
  CHECK(sys_read(fd, got, BIG) == BIG && memcmp(got, big, BIG) == 0);
  CHECK(sys_lseek(fd, 100, SEEK_SET) == 100);
  memset(got, 0, BIG);
  CHECK(sys_read(fd, got, BIG) == BIG - 100 && memcmp(got, big + 100, BIG - 100) == 0);
  // Here and there.
  static const usize spots[] = {0, 1, 65535, 65536, 65537, 262143, 262144, 400000, BIG - 4096, BIG - 1};
  for (usize i = 0; i < sizeof spots / sizeof *spots; i++) {
    usize want = spots[i] + 5000 > BIG ? BIG - spots[i] : 5000;
    CHECK(sys_pread(fd, got, 5000, (i64)spots[i]) == (i64)want && memcmp(got, big + spots[i], want) == 0);
  }
  CHECK(sys_pread(fd, got, 300000, 350000) == 300000 && memcmp(got, big + 350000, 300000) == 0);
  // Backwards, a block at a time.
  for (usize off = BIG; off >= 70000; off -= 70000) {
    CHECK(sys_lseek(fd, (i64)(off - 70000), SEEK_SET) == (i64)(off - 70000));
    CHECK(sys_read(fd, got, 3000) == 3000 && memcmp(got, big + off - 70000, 3000) == 0);
  }
  // readv across the end of what came with the open, and up to the end of the file.
  CHECK(sys_lseek(fd, 65000, SEEK_SET) == 65000);
  struct kiovec v[3] = {{got, 600}, {got + 1000, 0}, {got + 2000, 1200}};
  CHECK(sys_readv(fd, v, 3) == 1800 && memcmp(got, big + 65000, 600) == 0 && memcmp(got + 2000, big + 65600, 1200) == 0);
  CHECK(sys_lseek(fd, -700, SEEK_END) == BIG - 700);
  CHECK(sys_readv(fd, v, 3) == 700 && memcmp(got, big + BIG - 700, 600) == 0 && memcmp(got + 2000, big + BIG - 100, 100) == 0);
  CHECK(sys_readv(fd, v, 3) == 0);
  CHECK(sys_close(fd) == 0);

  // More files open at once than a thread has lease words, each read in turn.
  enum { MANY = 100 };
  static int fds[MANY];
  for (int i = 0; i < MANY; i++) {
    fds[i] = (int)sys_open(i % 2 ? DIR "/big" : DIR "/s", O_RDONLY, 0);
    CHECK(fds[i] >= 0);
  }
  for (int round = 0; round < 3; round++) {
    for (int i = 0; i < MANY; i++) {
      if (i % 2) {
        usize off = (usize)round * 3000;
        CHECK(sys_read(fds[i], got, 3000) == 3000 && memcmp(got, big + off, 3000) == 0);
      } else {
        CHECK(sys_read(fds[i], got, 4) == 4 && memcmp(got, &"hello world\n"[round * 4], 4) == 0);
      }
    }
  }
  for (int i = 0; i < MANY; i++) CHECK(sys_close(fds[i]) == 0);
}

// --- the file changes ------------------------------------------------------------------------------

static void changes(void) {
  char buf[64];
  struct kstat st;
  puts_(DIR "/c", "0123456789");
  int r = (int)sys_open(DIR "/c", O_RDONLY, 0);
  int w = (int)sys_open(DIR "/c", O_WRONLY, 0);
  CHECK(r >= 0 && w >= 0);
  CHECK(sys_read(r, buf, 4) == 4 && memcmp(buf, "0123", 4) == 0);
  // Bytes written under the reader are the ones it reads next.
  CHECK(sys_pwrite(w, "XY", 2, 4) == 2);
  CHECK(sys_read(r, buf, 2) == 2 && memcmp(buf, "XY", 2) == 0);
  CHECK(sys_pread(r, buf, 10, 0) == 10 && memcmp(buf, "0123XY6789", 10) == 0);
  // The end moves away from a reader that was at it.
  CHECK(sys_read(r, buf, sizeof buf) == 4 && sys_read(r, buf, sizeof buf) == 0);
  CHECK(sys_lseek(w, 0, SEEK_END) == 10 && sys_write(w, "tail", 4) == 4);
  CHECK(size_by_fstat(r) == 14);
  CHECK(sys_read(r, buf, sizeof buf) == 4 && memcmp(buf, "tail", 4) == 0);
  CHECK(sys_lseek(r, 0, SEEK_END) == 14);
  // And comes back before it.
  CHECK(sys_lseek(r, 6, SEEK_SET) == 6);
  CHECK(sys_ftruncate(w, 3) == 0);
  CHECK(sys_read(r, buf, sizeof buf) == 0 && size_by_fstat(r) == 3 && sys_lseek(r, 0, SEEK_END) == 3);
  CHECK(sys_pread(r, buf, 10, 0) == 3 && memcmp(buf, "012", 3) == 0);
  CHECK(sys_close(w) == 0);
  // Opened to write and truncated by another open.
  CHECK(sys_lseek(r, 1, SEEK_SET) == 1);
  w = (int)sys_open(DIR "/c", O_WRONLY | O_TRUNC, 0);
  CHECK(w >= 0 && size_by_fstat(r) == 0 && sys_read(r, buf, 4) == 0);
  CHECK(sys_write(w, "abcdef", 6) == 6);
  CHECK(sys_read(r, buf, 4) == 4 && memcmp(buf, "bcde", 4) == 0);
  CHECK(sys_close(w) == 0);

  // What stat says of it: the mode, the links, the times.
  CHECK(sys_fstat(r, &st) == 0 && (st.mode & 0777) == 0644);
  CHECK(sys_chmod(DIR "/c", 0600) == 0);
  CHECK(sys_fstat(r, &st) == 0 && (st.mode & 0777) == 0600);
  CHECK(sys_fchmod(r, 0640) == 0);
  CHECK(sys_fstat(r, &st) == 0 && (st.mode & 0777) == 0640);
  CHECK(sys_link(DIR "/c", DIR "/c2") == 0 && nlink_of(r) == 2);
  CHECK(sys_unlink(DIR "/c2") == 0 && nlink_of(r) == 1);
  struct ktimespec times[2] = {{1000, 0}, {2000, 0}};
  CHECK(sys_utimensat(AT_FDCWD, DIR "/c", times, 0) == 0);
  CHECK(sys_fstat(r, &st) == 0 && st.atime_sec == 1000 && st.mtime_sec == 2000);
  // Its name moves; another file takes its name; its last name goes: the open file is the same file throughout.
  CHECK(sys_rename(DIR "/c", DIR "/c3") == 0);
  CHECK(sys_read(r, buf, 1) == 1 && buf[0] == 'f' && nlink_of(r) == 1);
  puts_(DIR "/other", "OTHER");
  CHECK(sys_rename(DIR "/other", DIR "/c3") == 0);
  CHECK(nlink_of(r) == 0 && size_by_fstat(r) == 6);
  CHECK(sys_pread(r, buf, 6, 0) == 6 && memcmp(buf, "abcdef", 6) == 0);
  int n = (int)sys_open(DIR "/c3", O_RDONLY, 0);
  CHECK(n >= 0 && sys_read(n, buf, sizeof buf) == 5 && memcmp(buf, "OTHER", 5) == 0);
  CHECK(sys_unlink(DIR "/c3") == 0);
  CHECK(nlink_of(n) == 0 && sys_pread(n, buf, 5, 0) == 5 && memcmp(buf, "OTHER", 5) == 0);
  CHECK(sys_close(n) == 0 && sys_close(r) == 0);

  // A file replaced while it is being read, over and over: each reader sees one file, whole.
  for (int i = 0; i < 300; i++) {
    char one[32], two[32];
    memset(one, 'a' + i % 26, sizeof one);
    memset(two, 'A' + i % 26, sizeof two);
    put(DIR "/gen", one, sizeof one);
    r = (int)sys_open(DIR "/gen", O_RDONLY, 0);
    CHECK(r >= 0 && sys_read(r, buf, 10) == 10);
    put(DIR "/gen.new", two, sizeof two);
    CHECK(sys_rename(DIR "/gen.new", DIR "/gen") == 0);
    CHECK(sys_read(r, buf + 10, 22) == 22 && memcmp(buf, one, 32) == 0 && sys_read(r, buf, 1) == 0);
    CHECK(sys_close(r) == 0);
    r = (int)sys_open(DIR "/gen", O_RDONLY, 0);
    CHECK(r >= 0 && sys_read(r, buf, 32) == 32 && memcmp(buf, two, 32) == 0 && sys_close(r) == 0);
  }
}

// --- the descriptor is shared ----------------------------------------------------------------------

static void shared(void) {
  char buf[64];
  puts_(DIR "/d", "0123456789");
  // dup: one offset.
  int r = (int)sys_open(DIR "/d", O_RDONLY, 0);
  CHECK(r >= 0 && sys_read(r, buf, 3) == 3);
  int d = (int)sys_dup(r);
  CHECK(d >= 0 && sys_read(d, buf, 2) == 2 && memcmp(buf, "34", 2) == 0);
  CHECK(sys_read(r, buf, 1) == 1 && buf[0] == '5');
  CHECK(sys_lseek(d, 0, SEEK_SET) == 0 && sys_read(r, buf, 1) == 1 && buf[0] == '0');
  CHECK(sys_close(r) == 0 && sys_read(d, buf, 1) == 1 && buf[0] == '1' && sys_close(d) == 0);

  // fork: one offset, two tables.
  r = (int)sys_open(DIR "/d", O_RDONLY, 0);
  CHECK(r >= 0 && sys_read(r, buf, 2) == 2);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    if (sys_read(r, buf, 3) != 3 || memcmp(buf, "234", 3) != 0) exit(1);
    if (sys_close(r) != 0) exit(2);
    exit(0);
  }
  CHECK(wait_status(pid) == 0);
  CHECK(sys_read(r, buf, 1) == 1 && buf[0] == '5');
  CHECK(sys_close(r) == 0);

  // A descriptor closed before the fork is not the child's, and its number is free there.
  r = (int)sys_open(DIR "/d", O_RDONLY, 0);
  CHECK(r >= 0 && sys_read(r, buf, 1) == 1 && sys_close(r) == 0);
  pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    if (sys_read(r, buf, 1) != -EBADF) exit(1);
    if (sys_open(DIR "/d", O_RDONLY, 0) != r) exit(2);
    exit(0);
  }
  CHECK(wait_status(pid) == 0);

  // sendfile from it moves its offset.
  r = (int)sys_open(DIR "/d", O_RDONLY, 0);
  int out = (int)sys_open(DIR "/out", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  CHECK(r >= 0 && out >= 0 && sys_read(r, buf, 3) == 3);
  CHECK(sys_sendfile(out, r, NULL, 4) == 4);
  CHECK(sys_read(r, buf, 1) == 1 && buf[0] == '7');
  CHECK(sys_close(out) == 0 && sys_close(r) == 0);
  out = (int)sys_open(DIR "/out", O_RDONLY, 0);
  CHECK(out >= 0 && sys_read(out, buf, sizeof buf) == 4 && memcmp(buf, "3456", 4) == 0 && sys_close(out) == 0);

  // A mapping of it leaves the offset alone, and outlives the descriptor.
  r = (int)sys_open(DIR "/d", O_RDONLY, 0);
  CHECK(r >= 0 && sys_read(r, buf, 2) == 2);
  char *m = (char *)(usize)sys_mmap(NULL, 4096, PROT_READ, MAP_PRIVATE, r, 0);
  CHECK((i64)(usize)m > 0 && memcmp(m, "0123456789", 10) == 0);
  CHECK(sys_lseek(r, 0, SEEK_CUR) == 2 && sys_read(r, buf, 1) == 1 && buf[0] == '2');
  CHECK(sys_close(r) == 0 && memcmp(m, "0123456789", 10) == 0 && sys_munmap(m, 4096) == 0);

  // execve: the offset goes with the descriptor; one marked close-on-exec is closed.
  r = (int)sys_open(DIR "/d", O_RDONLY, 0);
  int ce = (int)sys_open(DIR "/d", O_RDONLY | O_CLOEXEC, 0);
  int gone = (int)sys_open(DIR "/d", O_RDONLY, 0);
  CHECK(r >= 0 && ce >= 0 && gone >= 0 && sys_read(r, buf, 3) == 3 && sys_read(ce, buf, 1) == 1 && sys_close(gone) == 0);
  pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    // (The descriptors' numbers as single characters: they are small.)
    char a[2] = {(char)('0' + r), 0}, b[2] = {(char)('0' + ce), 0}, c[2] = {(char)('0' + gone), 0};
    char *argv[] = {"lease", "exec-child", a, b, c, NULL};
    char *envp[] = {NULL};
    // (Whatever name this program was started by: its own image again.)
    sys_execve("/proc/self/exe", argv, envp);
    exit(9);
  }
  CHECK(wait_status(pid) == 0);
  // (The child read on from where this process was: the offset is the open file's.)
  CHECK(sys_read(r, buf, 1) == 1 && buf[0] == '5');
  CHECK(sys_close(r) == 0 && sys_close(ce) == 0);
}

/** In the image execve() started: `r` reads on from offset 3, `ce` and `gone` are closed. */
static int exec_child(int r, int ce, int gone) {
  char buf[8];
  if (sys_read(r, buf, 2) != 2 || memcmp(buf, "34", 2) != 0) return 1;
  if (sys_read(ce, buf, 1) != -EBADF) return 2;
  if (sys_read(gone, buf, 1) != -EBADF) return 3;
  if (sys_open(DIR "/d", O_RDONLY, 0) != (ce < gone ? ce : gone)) return 4;
  return 0;
}

// --- locks and watches -----------------------------------------------------------------------------

static i64 setlk(int fd, int cmd, int type) {
  struct kflock64 lk;
  memset(&lk, 0, sizeof lk);
  lk.type = (i16)type;
  i64 r = sys_fcntl(fd, cmd, (long)(usize)&lk);
  return r < 0 ? r : (cmd == F_GETLK ? lk.type : 0);
}

static void locks(void) {
  char buf[8];
  puts_(DIR "/l", "locked");
  // flock through a descriptor that is being read: closing it lets go at once.
  int a = (int)sys_open(DIR "/l", O_RDONLY, 0);
  int b = (int)sys_open(DIR "/l", O_RDONLY, 0);
  CHECK(a >= 0 && b >= 0 && sys_read(a, buf, 2) == 2);
  CHECK(sys_flock(a, LOCK_SH) == 0);
  CHECK(sys_flock(b, LOCK_EX | LOCK_NB) == -EAGAIN);
  CHECK(sys_read(a, buf, 2) == 2 && memcmp(buf, "ck", 2) == 0);
  CHECK(sys_close(a) == 0);
  CHECK(sys_flock(b, LOCK_EX | LOCK_NB) == 0);
  CHECK(sys_close(b) == 0);

  // A record lock taken while another descriptor of the file is being read: closing that one drops the lock,
  // as closing any descriptor of the file does, and at once.
  int r = (int)sys_open(DIR "/l", O_RDONLY, 0);
  int w = (int)sys_open(DIR "/l", O_RDWR, 0);
  CHECK(r >= 0 && w >= 0 && sys_read(r, buf, 3) == 3);
  CHECK(setlk(w, F_SETLK, F_WRLCK) == 0);
  int ask[2], tell[2];
  CHECK(sys_pipe(ask) == 0 && sys_pipe(tell) == 0);
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    char c;
    int mine = (int)sys_open(DIR "/l", O_RDWR, 0);
    for (int i = 0; i < 2; i++) {
      if (sys_read(ask[0], &c, 1) != 1) exit(1);
      c = (char)('0' + setlk(mine, F_GETLK, F_WRLCK));
      if (sys_write(tell[1], &c, 1) != 1) exit(2);
    }
    exit(0);
  }
  char c;
  CHECK(sys_write(ask[1], "?", 1) == 1 && sys_read(tell[0], &c, 1) == 1 && c == '0' + F_WRLCK);
  CHECK(sys_read(r, buf, 1) == 1 && buf[0] == 'k' && sys_close(r) == 0);
  CHECK(sys_write(ask[1], "?", 1) == 1 && sys_read(tell[0], &c, 1) == 1 && c == '0' + F_UNLCK);
  CHECK(wait_status(pid) == 0);
  CHECK(sys_close(w) == 0 && sys_close(ask[0]) == 0 && sys_close(ask[1]) == 0 && sys_close(tell[0]) == 0 && sys_close(tell[1]) == 0);
}

struct kinotify_event {
  i32 wd;
  u32 mask, cookie, len;
};

/** The masks of the events waiting on `in`, in order, as one number of their low bytes; 0 when none wait. */
static u32 events(int in) {
  char queued[1024];
  i64 n = sys_read(in, queued, sizeof queued);
  if (n == -EAGAIN) return 0;
  CHECK(n > 0);
  u32 all = 0;
  for (i64 p = 0; p < n;) {
    struct kinotify_event *e = (struct kinotify_event *)(queued + p);
    all = (all << 8) | (e->mask & 0xff);
    p += (i64)sizeof *e + e->len;
  }
  return all;
}

static void watches(void) {
  char buf[8];
  puts_(DIR "/w", "watched");
  int in = (int)sys_inotify_init1(IN_NONBLOCK);
  CHECK(in >= 0);
  // Opened, read and closed before anyone watches: nothing of that is heard afterwards.
  int early = (int)sys_open(DIR "/w", O_RDONLY, 0);
  CHECK(early >= 0 && sys_read(early, buf, 1) == 1 && sys_close(early) == 0);
  // Open before the watch, read and closed after: both are events.
  int r = (int)sys_open(DIR "/w", O_RDONLY, 0);
  CHECK(r >= 0 && sys_read(r, buf, 2) == 2);
  int wd = (int)sys_inotify_add_watch(in, DIR "/w", IN_ACCESS | IN_OPEN | IN_CLOSE_NOWRITE);
  CHECK(wd >= 0 && events(in) == 0);
  CHECK(sys_read(r, buf, 2) == 2 && memcmp(buf, "tc", 2) == 0);
  CHECK(events(in) == IN_ACCESS);
  CHECK(sys_close(r) == 0);
  CHECK(events(in) == IN_CLOSE_NOWRITE);
  r = (int)sys_open(DIR "/w", O_RDONLY, 0);
  CHECK(r >= 0 && sys_read(r, buf, 1) == 1 && sys_close(r) == 0);
  CHECK(events(in) == ((IN_OPEN << 16) | (IN_ACCESS << 8) | IN_CLOSE_NOWRITE));
  CHECK(sys_inotify_rm_watch(in, wd) == 0 && events(in) == 0x00);
  // (IN_IGNORED has no low byte: one event, mask 0x8000.)

  // The same through a watch on the directory.
  puts_(DIR "/sub-w", "x");
  CHECK(sys_mkdir(DIR "/sub", 0755) == 0 && sys_rename(DIR "/sub-w", DIR "/sub/w") == 0);
  early = (int)sys_open(DIR "/sub/w", O_RDONLY, 0);
  CHECK(early >= 0 && sys_read(early, buf, 1) == 1 && sys_close(early) == 0);
  r = (int)sys_open(DIR "/sub/w", O_RDONLY, 0);
  CHECK(r >= 0);
  wd = (int)sys_inotify_add_watch(in, DIR "/sub", IN_ACCESS | IN_OPEN | IN_CLOSE_NOWRITE);
  CHECK(wd >= 0 && events(in) == 0);
  CHECK(sys_read(r, buf, 1) == 1 && sys_close(r) == 0);
  CHECK(events(in) == ((IN_ACCESS << 8) | IN_CLOSE_NOWRITE));
  CHECK(sys_close(in) == 0);
  CHECK(sys_unlink(DIR "/sub/w") == 0 && sys_rmdir(DIR "/sub") == 0);
}

// --- two threads -----------------------------------------------------------------------------------

struct thread_args {
  u32 stack_top;
  /** Futex words: the step the two threads are at. */
  int step;
  int fd;
  int failed;
  /** What the thread does: the steps of threads(), or the other reader of races(). */
  int racer;
};

static void step_to(struct thread_args *a, int step) {
  __atomic_store_n(&a->step, step, __ATOMIC_SEQ_CST);
  sys_futex(&a->step, FUTEX_WAKE, 8, NULL, NULL, 0);
}

static void step_wait(struct thread_args *a, int step) {
  for (int now; (now = __atomic_load_n(&a->step, __ATOMIC_SEQ_CST)) < step;) sys_futex(&a->step, FUTEX_WAIT, now, NULL, NULL, 0);
}

#define T_CHECK(cond) \
  do {                \
    if (!(cond)) {    \
      a->failed = __LINE__; \
      step_to(a, 100); \
      sys_exit(1);    \
    }                 \
  } while (0)

#define RECORDS 4000
#define ROUNDS 200
/** How many times each record of the file was read, by either thread. */
static u8 seen[RECORDS];

/** Reads 4-byte records from `fd` to the end, counting each in `seen`; false if a read was neither a record nor the end. */
static int read_records(int fd) {
  for (;;) {
    u32 rec = 0xffffffffu;
    i64 n = sys_read(fd, &rec, 4);
    if (n == 0) return 1;
    if (n != 4 || rec >= RECORDS) return 0;
    __atomic_fetch_add(&seen[rec], 1, __ATOMIC_SEQ_CST);
  }
}

/** races(): in round r (steps 2r+1 to 2r+2), reads the main thread's descriptor along with it, after a pause that differs. */
static void race_reader(struct thread_args *a) {
  for (int r = 0; r < ROUNDS; r++) {
    step_wait(a, 2 * r + 1);
    for (volatile int spin = 0; spin < (r * 37) % 3000; spin++) {
    }
    if (!read_records(a->fd)) a->failed = r + 1;
    step_to(a, 2 * r + 2);
  }
  sys_exit(0);
}

void thread_main(int tid, struct thread_args *a) {
  (void)tid;
  char buf[8];
  if (a->racer) race_reader(a);
  // 1: reads on a descriptor the main thread opened and read from.
  step_wait(a, 1);
  T_CHECK(sys_read(a->fd, buf, 3) == 3 && memcmp(buf, "234", 3) == 0);
  step_to(a, 2);
  // 3: opens one itself, reads; the main thread reads on and closes it.
  step_wait(a, 3);
  a->fd = (int)sys_open(DIR "/d", O_RDONLY, 0);
  T_CHECK(a->fd >= 0 && sys_read(a->fd, buf, 2) == 2 && memcmp(buf, "01", 2) == 0);
  step_to(a, 4);
  step_wait(a, 5);
  T_CHECK(sys_read(a->fd, buf, 1) == -EBADF && sys_lseek(a->fd, 0, SEEK_CUR) == -EBADF && sys_close(a->fd) == -EBADF);
  // Opens and closes one: the main thread's next open gets that number.
  a->fd = (int)sys_open(DIR "/d", O_RDONLY, 0);
  T_CHECK(a->fd >= 0 && sys_read(a->fd, buf, 1) == 1 && sys_close(a->fd) == 0);
  step_to(a, 6);
  // 7: the number is the main thread's file now, which this thread reads without having opened it.
  step_wait(a, 7);
  T_CHECK(sys_pread(a->fd, buf, 5, 0) == 5 && memcmp(buf, "hello", 5) == 0);
  step_to(a, 8);
  sys_exit(0);
}

static char thread_stack[256 * 1024];

static void threads(void) {
  char buf[8];
  static struct thread_args a;
  a.stack_top = ((u32)(usize)thread_stack + sizeof thread_stack) & ~15u;
  a.fd = (int)sys_open(DIR "/d", O_RDONLY, 0);
  CHECK(a.fd >= 0 && sys_read(a.fd, buf, 2) == 2);
  CHECK(wali_thread_spawn(thread_trampoline, &a) > 0);
  step_to(&a, 1);
  step_wait(&a, 2);
  CHECK(a.failed == 0);
  CHECK(sys_read(a.fd, buf, 1) == 1 && buf[0] == '5' && sys_close(a.fd) == 0);
  step_to(&a, 3);
  step_wait(&a, 4);
  CHECK(a.failed == 0);
  CHECK(sys_read(a.fd, buf, 2) == 2 && memcmp(buf, "23", 2) == 0 && sys_close(a.fd) == 0);
  int was = a.fd;
  step_to(&a, 5);
  step_wait(&a, 6);
  CHECK(a.failed == 0 && a.fd == was);
  int mine = (int)sys_open(DIR "/s", O_RDONLY, 0);
  CHECK(mine == was && sys_read(mine, buf, 1) == 1 && buf[0] == 'h');
  step_to(&a, 7);
  step_wait(&a, 8);
  CHECK(a.failed == 0);
  CHECK(sys_read(mine, buf, 1) == 1 && buf[0] == 'e' && sys_close(mine) == 0);
}

static char racer_stack[256 * 1024];

/**
 * Two threads read one descriptor to the end at the same time, the one that opened it and another: every record
 * of the file is read once, by one of them (read() takes the offset and moves it in one step, whoever reads).
 */
static void races(void) {
  static u32 records[RECORDS];
  for (u32 i = 0; i < RECORDS; i++) records[i] = i;
  put(DIR "/records", records, sizeof records);
  static struct thread_args a;
  a.stack_top = ((u32)(usize)racer_stack + sizeof racer_stack) & ~15u;
  a.racer = 1;
  CHECK(wali_thread_spawn(thread_trampoline, &a) > 0);
  for (int r = 0; r < ROUNDS; r++) {
    memset(seen, 0, sizeof seen);
    int fd = (int)sys_open(DIR "/records", O_RDONLY, 0);
    CHECK(fd >= 0);
    __atomic_store_n(&a.fd, fd, __ATOMIC_SEQ_CST);
    step_to(&a, 2 * r + 1);
    CHECK(read_records(fd));
    step_wait(&a, 2 * r + 2);
    CHECK(a.failed == 0);
    for (int i = 0; i < RECORDS; i++) CHECK(seen[i] == 1);
    CHECK(sys_lseek(fd, 0, SEEK_CUR) == RECORDS * 4 && sys_close(fd) == 0);
  }
}

static int hold(const char *path) {
  char buf[8], cmd;
  int fd = (int)sys_open(path, O_RDONLY, 0);
  CHECK(fd >= 0 && sys_read(fd, buf, 2) == 2);
  print("held %d\n", fd);
  flush();
  while (sys_read(0, &cmd, 1) == 1 && cmd != 'q') {
    if (cmd == 'r') {
      i64 n = sys_read(fd, buf, 4);
      buf[n > 0 ? n : 0] = 0;
      print("r:%d:%s\n", (int)n, buf);
    } else if (cmd == 's') {
      struct kstat st;
      i64 r = sys_fstat(fd, &st);
      print("s:%d\n", (int)(r < 0 ? r : st.size));
    } else if (cmd == 'c') {
      print("c:%d\n", (int)sys_close(fd));
    }
    flush();
  }
  return 0;
}

int app_main(int argc, char **argv) {
  if (argc >= 3 && strcmp(argv[1], "hold") == 0) return hold(argv[2]);
  if (argc >= 5 && strcmp(argv[1], "exec-child") == 0) return exec_child(argv[2][0] - '0', argv[3][0] - '0', argv[4][0] - '0');
  sys_mkdir(DIR, 0755);
  basics();
  numbers();
  bytes();
  changes();
  shared();
  locks();
  watches();
  threads();
  races();
  print("lease: ok\n");
  return 0;
}
