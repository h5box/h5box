// dents: getdents64 with a large buffer on a large directory: entries lost when the answer does not fit the channel.
#include "wali.h"

int app_main(int argc, char **argv) {
  int files = 20000;
  sys_mkdir("/tmp/d", 0755);
  char name[32] = "/tmp/d/f0000000000";
  for (int i = 0; i < files; i++) {
    int v = i;
    for (int k = 17; k >= 8; k--) name[k] = (char)('0' + v % 10), v /= 10;
    sys_close((int)sys_open(name, O_CREAT | O_WRONLY, 0644));
  }
  usize big = 900 * 1024;
  char *buf = alloc(big);
  i64 fd = sys_open("/tmp/d", O_RDONLY | O_DIRECTORY, 0);
  i64 seen = 0;
  i64 first = sys_getdents64((int)fd, buf, (int)big);
  print("getdents64(900 KiB buffer) = %l\n", first);
  if (first > 0) {
    for (i64 off = 0; off < first;) {
      struct kdirent *d = (struct kdirent *)(buf + off);
      seen++;
      off += d->reclen;
    }
  }
  for (;;) {
    i64 n = sys_getdents64((int)fd, buf, 32768);
    if (n <= 0) break;
    for (i64 off = 0; off < n;) {
      struct kdirent *d = (struct kdirent *)(buf + off);
      seen++;
      off += d->reclen;
    }
  }
  print("entries seen: %l of %d (+2 for . and ..)\n", seen, files);
  return 0;
}
