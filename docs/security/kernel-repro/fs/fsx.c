// fsx: raw filesystem syscalls for the review (one per subcommand), results printed as numbers.
#include "wali.h"

WALI(SYS_setgid) i64 sys_setgid(int gid);
WALI(SYS_setreuid) i64 sys_setreuid(int r, int e);
WALI(SYS_geteuid) i64 sys_geteuid(void);
WALI(SYS_chown) i64 sys_chown(const char *path, int uid, int gid);
WALI(SYS_truncate) i64 sys_truncate(const char *path, i64 len);
WALI(SYS_mknod) i64 sys_mknod(const char *path, int mode, int dev);
WALI(SYS_fallocate) i64 sys_fallocate(int fd, int mode, i64 off, i64 len);
WALI(SYS_openat) i64 sys_openat(int dirfd, const char *path, int flags, int mode);
WALI(SYS_linkat) i64 sys_linkat(int olddir, const char *old, int newdir, const char *newp, int flags);
WALI(SYS_renameat2) i64 sys_renameat2(int olddir, const char *old, int newdir, const char *newp, int flags);
WALI(SYS_faccessat) i64 sys_faccessat(int dirfd, const char *path, int mode, int flags);
WALI(SYS_faccessat2) i64 sys_faccessat2(int dirfd, const char *path, int mode, int flags);
WALI(SYS_setxattr) i64 sys_setxattr(const char *path, const char *name, const void *value, usize size, int flags);
WALI(SYS_getxattr) i64 sys_getxattr(const char *path, const char *name, void *value, usize size);
WALI(SYS_listxattr) i64 sys_listxattr(const char *path, char *list, usize size);
WALI(SYS_memfd_create) i64 sys_memfd_create(const char *name, unsigned flags);
WALI(SYS_copy_file_range) i64 sys_copy_file_range(int in, i64 *offin, int out, i64 *offout, usize len, unsigned flags);
WALI(SYS_fchown) i64 sys_fchown(int fd, int uid, int gid);
WALI(SYS_lchown) i64 sys_lchown(const char *path, int uid, int gid);
WALI(SYS_setgroups) i64 sys_setgroups(usize n, const u32 *list);

static i64 num(const char *s) {
  i64 v = 0;
  int neg = 0;
  if (*s == '-') neg = 1, s++;
  int base = 10;
  if (s[0] == '0' && s[1] == 'x') base = 16, s += 2;
  else if (s[0] == '0' && s[1]) base = 8, s++;
  for (; *s; s++) {
    int d = *s >= '0' && *s <= '9' ? *s - '0' : *s >= 'a' && *s <= 'f' ? *s - 'a' + 10 : -1;
    if (d < 0 || d >= base) break;
    v = v * base + d;
  }
  return neg ? -v : v;
}

static int run(int argc, char **argv) {
  if (argc < 1) return 2;
  const char *c = argv[0];
  if (!strcmp(c, "asuser") && argc >= 3) {
    // asuser <uid> <gid> <subcommand...>
    i64 g = sys_setgid((int)num(argv[2]));
    i64 u = sys_setuid((int)num(argv[1]));
    print("setgid=%l setuid=%l euid=%l\n", g, u, sys_geteuid());
    return run(argc - 3, argv + 3);
  }
  if (!strcmp(c, "remount") && argc >= 2) {
    u64 flags = MS_REMOUNT | (argc >= 3 && !strcmp(argv[2], "ro") ? MS_RDONLY : 0);
    print("remount(%s)=%l\n", argv[1], sys_mount(NULL, argv[1], NULL, flags, NULL));
    return 0;
  }
  if (!strcmp(c, "bind") && argc >= 3) {
    u64 flags = MS_BIND | (argc >= 4 && !strcmp(argv[3], "ro") ? MS_RDONLY : 0);
    print("bind(%s,%s)=%l\n", argv[1], argv[2], sys_mount(argv[1], argv[2], NULL, flags, NULL));
    return 0;
  }
  if (!strcmp(c, "mount") && argc >= 3) {
    print("mount(%s,%s)=%l\n", argv[1], argv[2], sys_mount("none", argv[2], argv[1], 0, argc >= 4 ? argv[3] : NULL));
    return 0;
  }
  if (!strcmp(c, "umount") && argc >= 2) {
    print("umount(%s)=%l\n", argv[1], sys_umount2(argv[1], argc >= 3 ? (int)num(argv[2]) : 0));
    return 0;
  }
  if (!strcmp(c, "rename") && argc >= 3) {
    print("rename(%s,%s)=%l\n", argv[1], argv[2], sys_rename(argv[1], argv[2]));
    return 0;
  }
  if (!strcmp(c, "renameat2") && argc >= 4) {
    print("renameat2(%s,%s,%s)=%l\n", argv[1], argv[2], argv[3], sys_renameat2(AT_FDCWD, argv[1], AT_FDCWD, argv[2], (int)num(argv[3])));
    return 0;
  }
  if (!strcmp(c, "mkdir") && argc >= 2) {
    print("mkdir(%s)=%l\n", argv[1], sys_mkdir(argv[1], argc >= 3 ? (int)num(argv[2]) : 0755));
    return 0;
  }
  if (!strcmp(c, "rmdir") && argc >= 2) {
    print("rmdir(%s)=%l\n", argv[1], sys_rmdir(argv[1]));
    return 0;
  }
  if (!strcmp(c, "unlink") && argc >= 2) {
    print("unlink(%s)=%l\n", argv[1], sys_unlink(argv[1]));
    return 0;
  }
  if (!strcmp(c, "link") && argc >= 3) {
    print("link(%s,%s)=%l\n", argv[1], argv[2], sys_link(argv[1], argv[2]));
    return 0;
  }
  if (!strcmp(c, "linkat") && argc >= 4) {
    print("linkat(%s,%s,%s)=%l\n", argv[1], argv[2], argv[3], sys_linkat(AT_FDCWD, argv[1], AT_FDCWD, argv[2], (int)num(argv[3])));
    return 0;
  }
  if (!strcmp(c, "symlink") && argc >= 3) {
    print("symlink(%s,%s)=%l\n", argv[1], argv[2], sys_symlink(argv[1], argv[2]));
    return 0;
  }
  if (!strcmp(c, "chmod") && argc >= 3) {
    print("chmod(%s,%o)=%l\n", argv[1], (unsigned)num(argv[2]), sys_chmod(argv[1], (int)num(argv[2])));
    return 0;
  }
  if (!strcmp(c, "chown") && argc >= 4) {
    print("chown(%s)=%l\n", argv[1], sys_chown(argv[1], (int)num(argv[2]), (int)num(argv[3])));
    return 0;
  }
  if (!strcmp(c, "truncate") && argc >= 3) {
    print("truncate(%s,%l)=%l\n", argv[1], num(argv[2]), sys_truncate(argv[1], num(argv[2])));
    return 0;
  }
  if (!strcmp(c, "mknod") && argc >= 3) {
    print("mknod(%s,%o)=%l\n", argv[1], (unsigned)num(argv[2]), sys_mknod(argv[1], (int)num(argv[2]), argc >= 4 ? (int)num(argv[3]) : 0));
    return 0;
  }
  if (!strcmp(c, "access") && argc >= 3) {
    print("access(%s,%l)=%l\n", argv[1], num(argv[2]), sys_access(argv[1], (int)num(argv[2])));
    return 0;
  }
  if (!strcmp(c, "faccessat") && argc >= 4) {
    print("faccessat(%s,%l,%l)=%l\n", argv[1], num(argv[2]), num(argv[3]), sys_faccessat2(AT_FDCWD, argv[1], (int)num(argv[2]), (int)num(argv[3])));
    return 0;
  }
  if (!strcmp(c, "stat") && argc >= 2) {
    struct kstat st;
    i64 r = sys_lstat(argv[1], &st);
    if (r < 0) print("lstat(%s)=%l\n", argv[1], r);
    else print("lstat(%s) mode=%o uid=%u gid=%u size=%l nlink=%l ino=%l\n", argv[1], st.mode, st.uid, st.gid, st.size, (i64)st.nlink, (i64)st.ino);
    return 0;
  }
  if (!strcmp(c, "open") && argc >= 3) {
    // open <path> <flags> [mode]: just open and report
    print("open(%s,%o)=%l\n", argv[1], (unsigned)num(argv[2]), sys_open(argv[1], (int)num(argv[2]), argc >= 4 ? (int)num(argv[3]) : 0644));
    return 0;
  }
  if (!strcmp(c, "cat") && argc >= 2) {
    i64 fd = sys_open(argv[1], O_RDONLY, 0);
    if (fd < 0) {
      print("open(%s)=%l\n", argv[1], fd);
      return 0;
    }
    static char buf[65536];
    i64 n = sys_read((int)fd, buf, sizeof buf - 1);
    if (n < 0) print("read(%s)=%l\n", argv[1], n);
    else {
      buf[n] = 0;
      print("read(%s)=%l [%s]\n", argv[1], n, buf);
    }
    sys_close((int)fd);
    return 0;
  }
  if (!strcmp(c, "write") && argc >= 3) {
    // write <path> <text> [flags]: O_CREAT|O_WRONLY|O_TRUNC by default
    int flags = argc >= 4 ? (int)num(argv[3]) : (O_CREAT | O_WRONLY | O_TRUNC);
    i64 fd = sys_open(argv[1], flags, 0644);
    if (fd < 0) {
      print("open(%s,%o)=%l\n", argv[1], (unsigned)flags, fd);
      return 0;
    }
    i64 n = sys_write((int)fd, argv[2], strlen(argv[2]));
    i64 cl = sys_close((int)fd);
    print("write(%s)=%l close=%l\n", argv[1], n, cl);
    return 0;
  }
  if (!strcmp(c, "pwrite") && argc >= 4) {
    // pwrite <path> <offset> <text>
    i64 fd = sys_open(argv[1], O_CREAT | O_WRONLY, 0644);
    if (fd < 0) {
      print("open(%s)=%l\n", argv[1], fd);
      return 0;
    }
    i64 n = sys_pwrite((int)fd, argv[3], strlen(argv[3]), num(argv[2]));
    print("pwrite(%s,%l)=%l close=%l\n", argv[1], num(argv[2]), n, sys_close((int)fd));
    return 0;
  }
  if (!strcmp(c, "ftruncate") && argc >= 3) {
    i64 fd = sys_open(argv[1], O_CREAT | O_WRONLY, 0644);
    if (fd < 0) {
      print("open(%s)=%l\n", argv[1], fd);
      return 0;
    }
    print("ftruncate(%s,%l)=%l close=%l\n", argv[1], num(argv[2]), sys_ftruncate((int)fd, num(argv[2])), sys_close((int)fd));
    return 0;
  }
  if (!strcmp(c, "fallocate") && argc >= 4) {
    i64 fd = sys_open(argv[1], O_CREAT | O_WRONLY, 0644);
    if (fd < 0) {
      print("open(%s)=%l\n", argv[1], fd);
      return 0;
    }
    print("fallocate(%s,%l,%l)=%l close=%l\n", argv[1], num(argv[2]), num(argv[3]), sys_fallocate((int)fd, 0, num(argv[2]), num(argv[3])), sys_close((int)fd));
    return 0;
  }
  if (!strcmp(c, "setxattr") && argc >= 4) {
    print("setxattr(%s,%s)=%l\n", argv[1], argv[2], sys_setxattr(argv[1], argv[2], argv[3], strlen(argv[3]), 0));
    return 0;
  }
  if (!strcmp(c, "sleep") && argc >= 2) {
    sleep_ms((int)num(argv[1]));
    return 0;
  }
  if (!strcmp(c, "seq")) {
    // seq <sub...> ; <sub...> ; ...  runs several subcommands in one process
    int start = 1;
    for (int i = 1; i <= argc; i++) {
      if (i == argc || !strcmp(argv[i], ";")) {
        if (i > start) run(i - start, argv + start);
        start = i + 1;
      }
    }
    return 0;
  }
  print("unknown: %s\n", c);
  return 2;
}

int app_main(int argc, char **argv) {
  return run(argc - 1, argv + 1);
}
