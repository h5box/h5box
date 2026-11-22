// memfd_create(2) and its seals (fcntl F_ADD_SEALS, F_GET_SEALS): the shared-memory buffers of Wayland
// clients and toolkits are such files. Every expectation was first checked by running this program on Linux
// (tests/programs/native/README.md).
#include "wali.h"

#ifndef sys_memfd_create
WALI(SYS_memfd_create) i64 sys_memfd_create(const char *name, int flags);
#endif
#ifndef MFD_CLOEXEC
#define MFD_CLOEXEC 1
#define MFD_ALLOW_SEALING 2
#endif
#ifndef F_ADD_SEALS
#define F_ADD_SEALS 1033
#define F_GET_SEALS 1034
#define F_SEAL_SEAL 1
#define F_SEAL_SHRINK 2
#define F_SEAL_GROW 4
#define F_SEAL_WRITE 8
#endif
#ifndef F_SEAL_FUTURE_WRITE
#define F_SEAL_FUTURE_WRITE 16
#endif
#ifndef EPERM
#define EPERM 1
#define EBUSY 16
#endif
#ifndef SEEK_END
#define SEEK_END 2
#endif
#ifndef F_GETFD
#define F_GETFD 1
#define FD_CLOEXEC 1
#endif

static i64 size_of(int fd) {
  return sys_lseek(fd, 0, SEEK_END);
}

static int same(const char *a, const char *b, i64 n) {
  for (i64 i = 0; i < n; i++)
    if (a[i] != b[i]) return 0;
  return 1;
}

/** "/proc/self/fd/<fd>" into `out`. */
static void fd_path(int fd, char *out) {
  const char *s = "/proc/self/fd/";
  while (*s) *out++ = *s++;
  if (fd >= 10) *out++ = (char)('0' + fd / 10);
  *out++ = (char)('0' + fd % 10);
  *out = 0;
}

int app_main(int argc, char **argv) {
  (void)argc;
  (void)argv;
  char buf[256];
  char link[64];

  // Without MFD_ALLOW_SEALING the file is sealed against more seals; it is an ordinary file otherwise.
  int fd = (int)sys_memfd_create("plain", MFD_CLOEXEC);
  CHECK(fd >= 0);
  CHECK(sys_fcntl(fd, F_GETFD, 0) == FD_CLOEXEC);
  CHECK(sys_fcntl(fd, F_GET_SEALS, 0) == F_SEAL_SEAL);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK) == -EPERM);
  CHECK(sys_ftruncate(fd, 8192) == 0 && size_of(fd) == 8192);
  CHECK(sys_pwrite(fd, "hello", 5, 4000) == 5);
  CHECK(sys_pread(fd, buf, 5, 4000) == 5 && same(buf, "hello", 5));
  // Its name in /proc, as Linux shows it.
  fd_path(fd, link);
  i64 n = sys_readlink(link, buf, sizeof buf);
  CHECK(n == 22 && same(buf, "/memfd:plain (deleted)", 22));
  // What a shared mapping changes reaches the file.
  u8 *m = (u8 *)(usize)sys_mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK((i64)(usize)m > 0);
  CHECK(same((const char *)m + 4000, "hello", 5));
  m[100] = 'x';
  CHECK(sys_munmap(m, 8192) == 0);
  CHECK(sys_pread(fd, buf, 1, 100) == 1 && buf[0] == 'x');
  CHECK(sys_close(fd) == 0);

  // Bad flags and too long a name.
  CHECK(sys_memfd_create("x", 0x100) == -EINVAL);
  for (int i = 0; i < 250; i++) buf[i] = 'n';
  buf[250] = 0;
  CHECK(sys_memfd_create(buf, 0) == -EINVAL);
  buf[249] = 0;
  fd = (int)sys_memfd_create(buf, 0);
  CHECK(fd >= 0 && sys_close(fd) == 0);

  // Seals.
  fd = (int)sys_memfd_create("sealed", MFD_ALLOW_SEALING);
  CHECK(fd >= 0);
  CHECK(sys_fcntl(fd, F_GETFD, 0) == 0);
  CHECK(sys_fcntl(fd, F_GET_SEALS, 0) == 0);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, 0x100) == -EINVAL);
  CHECK(sys_ftruncate(fd, 4096) == 0);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_SHRINK) == 0);
  CHECK(sys_ftruncate(fd, 100) == -EPERM);
  CHECK(sys_ftruncate(fd, 8192) == 0);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_GROW) == 0);
  CHECK(sys_ftruncate(fd, 16384) == -EPERM);
  // A write across the end stops there; one from the end on fails.
  CHECK(sys_pwrite(fd, "abcd", 4, 8190) == 2);
  CHECK(sys_pwrite(fd, "abcd", 4, 8192) == -EPERM);
  CHECK(sys_pwrite(fd, "abcd", 4, 0) == 4);
  CHECK(size_of(fd) == 8192);
  // F_SEAL_WRITE waits for writable shared mappings to go.
  m = (u8 *)(usize)sys_mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK((i64)(usize)m > 0);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE) == -EBUSY);
  CHECK(sys_munmap(m, 8192) == 0);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE) == 0);
  CHECK(sys_write(fd, "x", 1) == -EPERM);
  CHECK(sys_pwrite(fd, "x", 1, 0) == -EPERM);
  CHECK(sys_mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0) == -EPERM);
  m = (u8 *)(usize)sys_mmap(NULL, 4096, PROT_READ, MAP_SHARED, fd, 0);
  CHECK((i64)(usize)m > 0 && same((const char *)m, "abcd", 4));
  CHECK(sys_munmap(m, 4096) == 0);
  // A private mapping is the process's own: writable all the same.
  m = (u8 *)(usize)sys_mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  CHECK((i64)(usize)m > 0);
  m[0] = 'z';
  CHECK(sys_munmap(m, 4096) == 0);
  CHECK(sys_pread(fd, buf, 1, 0) == 1 && buf[0] == 'a');
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_SEAL) == 0);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_FUTURE_WRITE) == -EPERM);
  CHECK(sys_fcntl(fd, F_GET_SEALS, 0) == (F_SEAL_SEAL | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE));
  CHECK(sys_close(fd) == 0);

  // F_SEAL_FUTURE_WRITE leaves the writable mappings there are, which still write back.
  fd = (int)sys_memfd_create("future", MFD_ALLOW_SEALING);
  CHECK(fd >= 0 && sys_ftruncate(fd, 4096) == 0);
  m = (u8 *)(usize)sys_mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK((i64)(usize)m > 0);
  CHECK(sys_fcntl(fd, F_ADD_SEALS, F_SEAL_FUTURE_WRITE) == 0);
  CHECK(sys_write(fd, "x", 1) == -EPERM);
  CHECK(sys_mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0) == -EPERM);
  m[7] = 'q';
  CHECK(sys_munmap(m, 4096) == 0);
  CHECK(sys_pread(fd, buf, 1, 7) == 1 && buf[0] == 'q');
  CHECK(sys_close(fd) == 0);

  // Other files have no seals.
  int pfd[2];
  CHECK(sys_pipe(pfd) == 0);
  CHECK(sys_fcntl(pfd[0], F_GET_SEALS, 0) == -EINVAL);
  CHECK(sys_fcntl(pfd[1], F_ADD_SEALS, F_SEAL_SEAL) == -EINVAL);
  print("memfd: ok\n");
  return 0;
}
