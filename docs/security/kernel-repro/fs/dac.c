// dac: what a uid-1000 process can do to root's files and processes.
#include "wali.h"

WALI(SYS_setgid) i64 sys_setgid(int gid);
WALI(SYS_geteuid) i64 sys_geteuid(void);
WALI(SYS_memfd_create) i64 sys_memfd_create(const char *name, unsigned flags);
WALI(SYS_setgroups) i64 sys_setgroups(usize n, const u32 *list);
WALI(SYS_chown) i64 sys_chown(const char *path, int uid, int gid);

static void itoa(i64 v, char *out) {
  char tmp[24];
  int n = 0;
  do tmp[n++] = (char)('0' + v % 10), v /= 10; while (v);
  int p = 0;
  while (n) out[p++] = tmp[--n];
  out[p] = 0;
}

static void path3(char *out, const char *a, i64 pid, const char *b, i64 fd) {
  char num[24];
  usize p = 0;
  for (const char *s = a; *s; s++) out[p++] = *s;
  itoa(pid, num);
  for (const char *s = num; *s; s++) out[p++] = *s;
  for (const char *s = b; *s; s++) out[p++] = *s;
  if (fd >= 0) {
    itoa(fd, num);
    for (const char *s = num; *s; s++) out[p++] = *s;
  }
  out[p] = 0;
}

static void try_read(const char *what, const char *path, int flags) {
  i64 fd = sys_open(path, flags, 0);
  if (fd < 0) {
    print("  %s: open(%s)=%l\n", what, path, fd);
    return;
  }
  char buf[256];
  i64 n = sys_read((int)fd, buf, sizeof buf - 1);
  if (n < 0) n = 0;
  for (i64 i = 0; i < n; i++) if (buf[i] == 0) buf[i] = ' ';
  buf[n] = 0;
  print("  %s: open(%s)=ok read=%l [%s]\n", what, path, n, buf);
  if (flags != O_RDONLY) {
    i64 w = sys_write((int)fd, "INJECTED-BY-UID-1000\n", 21);
    print("  %s: write=%l\n", what, w);
  }
  sys_close((int)fd);
}

int app_main(int argc, char **argv) {
  // --- root sets things up ---
  int pfd[2];
  sys_pipe(pfd);
  sys_write(pfd[1], "ROOT PIPE SECRET\n", 17);
  i64 mfd = sys_memfd_create("rootsecret", 0);
  sys_write((int)mfd, "ROOT MEMFD SECRET\n", 18);
  sys_mkdir("/root/private", 0700);
  i64 sfd = sys_open("/root/private/secret.txt", O_CREAT | O_RDWR | O_TRUNC, 0600);
  sys_write((int)sfd, "ROOT FILE IN 0700 DIR\n", 22);
  // /tmp is sticky (1777): a file of root's there, world-writable or not.
  i64 t = sys_open("/tmp/root-owned.txt", O_CREAT | O_WRONLY | O_TRUNC, 0644);
  sys_write((int)t, "root's\n", 7);
  sys_close((int)t);
  t = sys_open("/tmp/root-0666.txt", O_CREAT | O_WRONLY | O_TRUNC, 0666);
  sys_chmod("/tmp/root-0666.txt", 0666);
  sys_close((int)t);
  // A setgid directory of group 50.
  sys_mkdir("/tmp/sgid", 0777);
  sys_chown("/tmp/sgid", 0, 50);
  sys_chmod("/tmp/sgid", 02777);
  i64 parent = sys_getpid();
  print("root pid=%l pipe-read-fd=%d pipe-write-fd=%d memfd=%l secretfd=%l\n", parent, pfd[0], pfd[1], mfd, sfd);

  i64 child = sys_fork();
  if (child == 0) {
    u32 none = 0;
    sys_setgroups(0, &none);
    sys_setgid(1000);
    i64 r = sys_setuid(1000);
    print("child: setuid=%l euid=%l\n", r, sys_geteuid());
    char p[128];
    path3(p, "/proc/", parent, "/environ", -1);
    try_read("environ of root's process", p, O_RDONLY);
    path3(p, "/proc/", parent, "/fd/", pfd[0]);
    try_read("root's pipe (read end)", p, O_RDONLY);
    path3(p, "/proc/", parent, "/fd/", pfd[1]);
    try_read("root's pipe (write end)", p, O_WRONLY);
    path3(p, "/proc/", parent, "/fd/", mfd);
    try_read("root's memfd", p, O_RDONLY);
    path3(p, "/proc/", parent, "/fd/", sfd);
    try_read("root's file in a 0700 dir via fd link", p, O_RDONLY);
    try_read("same file by path", "/root/private/secret.txt", O_RDONLY);
    path3(p, "/proc/", parent, "/fd/", sfd);
    try_read("root's 0600 file via fd link, O_RDWR", p, O_RDWR);
    try_read("root's 0600 file via fd link, O_RDWR|O_CREAT", p, O_RDWR | O_CREAT);
    path3(p, "/proc/", parent, "/cwd", -1);
    char lb[128];
    i64 ln = sys_readlink(p, lb, sizeof lb - 1);
    if (ln >= 0) lb[ln] = 0;
    print("  readlink %s = %l [%s]\n", p, ln, ln >= 0 ? lb : "");
    // Sticky /tmp.
    print("  unlink root's file in sticky /tmp = %l\n", sys_unlink("/tmp/root-owned.txt"));
    print("  rename over root's file in sticky /tmp = %l\n",
          (sys_close((int)sys_open("/tmp/mine.txt", O_CREAT | O_WRONLY, 0644)), sys_rename("/tmp/mine.txt", "/tmp/root-0666.txt")));
    // utimensat with explicit times on a file it may write but does not own.
    sys_close((int)sys_open("/tmp/root-0666b.txt", O_CREAT | O_WRONLY, 0666));
    struct ktimespec ts[2] = {{1000, 0}, {1000, 0}};
    print("  utimensat(explicit) on root's 0666 file = %l\n", sys_utimensat(AT_FDCWD, "/tmp/root-0666.txt", ts, 0));
    // A file made in a setgid directory of group 50.
    sys_close((int)sys_open("/tmp/sgid/f", O_CREAT | O_WRONLY, 0644));
    sys_mkdir("/tmp/sgid/d", 0755);
    struct kstat st;
    sys_lstat("/tmp/sgid/f", &st);
    print("  file in setgid dir: gid=%u (Linux: 50)\n", st.gid);
    sys_lstat("/tmp/sgid/d", &st);
    print("  dir in setgid dir: gid=%u mode=%o (Linux: 50, 2755)\n", st.gid, st.mode & 07777);
    sys_exit_group(0);
  }
  int status = 0;
  sys_wait4((int)child, &status, 0, NULL);
  char buf[64];
  i64 n = sys_read(pfd[0], buf, sizeof buf - 1);
  if (n < 0) n = 0;
  buf[n] = 0;
  print("root reads its pipe after the child: [%s]\n", buf);
  struct kstat st;
  print("root: /tmp/root-owned.txt lstat=%l\n", sys_lstat("/tmp/root-owned.txt", &st));
  char sb2[128];
  i64 m = sys_pread((int)sfd, sb2, sizeof sb2 - 1, 0);
  if (m < 0) m = 0;
  sb2[m] = 0;
  print("root's 0600 file now: [%s]\n", sb2);
  return 0;
}
