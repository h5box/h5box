// Filesystem semantics: files, directories, links, cwd, devices, /proc.
#include "wali.h"

static void list_dir(const char *path) {
  int fd = (int)sys_open(path, O_RDONLY | O_DIRECTORY, 0);
  CHECK(fd >= 0);
  char buf[512];
  i64 n;
  while ((n = sys_getdents64(fd, buf, sizeof buf)) > 0) {
    for (i64 pos = 0; pos < n;) {
      struct kdirent *d = (struct kdirent *)(buf + pos);
      print("entry %s type=%d\n", d->name, d->type);
      pos += d->reclen;
    }
  }
  CHECK(n == 0);
  sys_close(fd);
}

int app_main(int argc, char **argv) {
  struct kstat st;
  char buf[256];

  CHECK(sys_mkdir("/tmp/t", 0755) == 0);
  CHECK(sys_mkdir("/tmp/t", 0755) == -EEXIST);
  CHECK(sys_mkdir("/tmp/missing/dir", 0755) == -ENOENT);

  // Create, write, seek, read back.
  int fd = (int)sys_open("/tmp/t/a.txt", O_CREAT | O_RDWR | O_TRUNC, 0644);
  CHECK(fd >= 0);
  CHECK(sys_write(fd, "hello world\n", 12) == 12);
  CHECK(sys_lseek(fd, 0, SEEK_SET) == 0);
  CHECK(sys_read(fd, buf, sizeof buf) == 12);
  CHECK(!memcmp(buf, "hello world\n", 12));
  CHECK(sys_read(fd, buf, sizeof buf) == 0);
  CHECK(sys_fstat(fd, &st) == 0);
  CHECK(st.size == 12);
  CHECK((st.mode & S_IFMT) == S_IFREG);
  CHECK((st.mode & 0777) == 0644);
  CHECK(st.nlink == 1);

  // Positional I/O and truncation.
  CHECK(sys_pwrite(fd, "J", 1, 0) == 1);
  CHECK(sys_pread(fd, buf, 5, 0) == 5);
  CHECK(!memcmp(buf, "Jello", 5));
  CHECK(sys_ftruncate(fd, 5) == 0);
  CHECK(sys_fstat(fd, &st) == 0 && st.size == 5);
  // Growing a truncated file exposes zeros, not stale data.
  CHECK(sys_ftruncate(fd, 8) == 0);
  CHECK(sys_pread(fd, buf, 8, 0) == 8);
  CHECK(buf[5] == 0 && buf[6] == 0 && buf[7] == 0);
  CHECK(sys_ftruncate(fd, 5) == 0);

  // Sparse write past the end.
  CHECK(sys_lseek(fd, 0, SEEK_END) == 5);
  CHECK(sys_lseek(fd, 100, SEEK_SET) == 100);
  CHECK(sys_write(fd, "X", 1) == 1);
  CHECK(sys_pread(fd, buf, 1, 50) == 1 && buf[0] == 0);
  CHECK(sys_ftruncate(fd, 5) == 0);
  sys_close(fd);
  CHECK(sys_close(fd) == -EBADF);

  // O_APPEND always writes at the end.
  fd = (int)sys_open("/tmp/t/a.txt", O_WRONLY | O_APPEND, 0);
  CHECK(fd >= 0);
  CHECK(sys_write(fd, "!!", 2) == 2);
  sys_close(fd);
  CHECK(sys_stat("/tmp/t/a.txt", &st) == 0 && st.size == 7);

  // Error cases.
  CHECK(sys_open("/tmp/t/missing", O_RDONLY, 0) == -ENOENT);
  CHECK(sys_open("/tmp/t/a.txt/x", O_RDONLY, 0) == -ENOTDIR);
  CHECK(sys_open("/tmp/t", O_WRONLY, 0) == -EISDIR);
  CHECK(sys_open("/tmp/t/a.txt", O_CREAT | O_EXCL | O_WRONLY, 0644) == -EEXIST);
  CHECK(sys_read(999, buf, 1) == -EBADF);

  // rename, hard links, symlinks.
  CHECK(sys_rename("/tmp/t/a.txt", "/tmp/t/b.txt") == 0);
  CHECK(sys_stat("/tmp/t/a.txt", &st) == -ENOENT);
  CHECK(sys_link("/tmp/t/b.txt", "/tmp/t/c.txt") == 0);
  CHECK(sys_stat("/tmp/t/c.txt", &st) == 0 && st.nlink == 2);
  CHECK(sys_symlink("b.txt", "/tmp/t/link") == 0);
  CHECK(sys_readlink("/tmp/t/link", buf, sizeof buf) == 5 && !memcmp(buf, "b.txt", 5));
  CHECK(sys_lstat("/tmp/t/link", &st) == 0 && (st.mode & S_IFMT) == S_IFLNK);
  CHECK(sys_stat("/tmp/t/link", &st) == 0 && (st.mode & S_IFMT) == S_IFREG && st.size == 7);
  CHECK(sys_symlink("nowhere", "/tmp/t/dangling") == 0);
  CHECK(sys_stat("/tmp/t/dangling", &st) == -ENOENT);
  CHECK(sys_lstat("/tmp/t/dangling", &st) == 0);
  CHECK(sys_unlink("/tmp/t/dangling") == 0);

  // Working directory and relative paths.
  CHECK(sys_chdir("/tmp/t") == 0);
  CHECK(sys_getcwd(buf, sizeof buf) > 0 && !strcmp(buf, "/tmp/t"));
  CHECK(sys_stat("b.txt", &st) == 0);
  CHECK(sys_stat("../t/./b.txt", &st) == 0);
  CHECK(sys_stat("../../../../tmp/t/b.txt", &st) == 0);
  CHECK(sys_mkdir("sub", 0700) == 0);
  CHECK(sys_stat("sub", &st) == 0 && (st.mode & S_IFMT) == S_IFDIR && (st.mode & 0777) == 0700);
  list_dir(".");

  // Removal.
  CHECK(sys_rmdir("/tmp/t") == -ENOTEMPTY);
  CHECK(sys_unlink("sub") == -EISDIR);
  CHECK(sys_rmdir("b.txt") == -ENOTDIR);
  CHECK(sys_rmdir("sub") == 0);
  CHECK(sys_unlink("b.txt") == 0);
  CHECK(sys_stat("c.txt", &st) == 0 && st.nlink == 1);
  CHECK(sys_unlink("c.txt") == 0);
  CHECK(sys_unlink("link") == 0);
  CHECK(sys_chdir("/") == 0);
  CHECK(sys_rmdir("/tmp/t") == 0);
  CHECK(sys_stat("/tmp/t", &st) == -ENOENT);

  // umask applies to newly created files.
  int old = (int)sys_umask(077);
  fd = (int)sys_open("/tmp/private", O_CREAT | O_WRONLY, 0666);
  CHECK(fd >= 0);
  CHECK(sys_fstat(fd, &st) == 0 && (st.mode & 0777) == 0600);
  sys_close(fd);
  sys_umask(old);
  CHECK(sys_unlink("/tmp/private") == 0);

  // Devices.
  fd = (int)sys_open("/dev/null", O_RDWR, 0);
  CHECK(fd >= 0);
  CHECK(sys_write(fd, "discard", 7) == 7);
  CHECK(sys_read(fd, buf, 8) == 0);
  sys_close(fd);
  fd = (int)sys_open("/dev/zero", O_RDONLY, 0);
  CHECK(fd >= 0);
  memset(buf, 1, 8);
  CHECK(sys_read(fd, buf, 8) == 8);
  for (int i = 0; i < 8; i++) CHECK(buf[i] == 0);
  sys_close(fd);
  fd = (int)sys_open("/dev/urandom", O_RDONLY, 0);
  CHECK(fd >= 0);
  CHECK(sys_read(fd, buf, 16) == 16);
  sys_close(fd);

  // /proc describes the calling process.
  i64 n = sys_readlink("/proc/self/exe", buf, sizeof buf - 1);
  CHECK(n > 0);
  buf[n] = 0;
  print("exe=%s\n", buf);
  fd = (int)sys_open("/proc/self/cmdline", O_RDONLY, 0);
  CHECK(fd >= 0);
  n = sys_read(fd, buf, sizeof buf);
  CHECK(n == (i64)strlen(argv[0]) + 1 && !memcmp(buf, argv[0], (usize)n));
  sys_close(fd);
  // /dev/stdout is a link to this process's fd 1.
  fd = (int)sys_open("/dev/stdout", O_WRONLY, 0);
  CHECK(fd >= 0);
  CHECK(sys_write(fd, "via /dev/stdout\n", 16) == 16);
  sys_close(fd);

  print("fs ok\n");
  return 0;
}
