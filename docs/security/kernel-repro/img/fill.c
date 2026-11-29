// fill <path> <MiB> [unlink]: opens <path> (O_WRONLY|O_CREAT|O_APPEND, no truncate), optionally unlinks it
// first ("unlink": the open fd is all that is left), writes <MiB> MiB of 'x', reports what was written and the
// errno of the first failed write; then fstat's st_nlink and st_size.
#include "wali.h"

static char buf[1 << 20];

static int num(const char *s) {
  int v = 0;
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return v;
}

int app_main(int argc, char **argv) {
  if (argc < 3) {
    eprint("usage: fill <path> <MiB> [unlink]\n");
    return 2;
  }
  for (usize i = 0; i < sizeof buf; i++) buf[i] = 'x';
  i64 fd = sys_open(argv[1], O_WRONLY | O_CREAT | O_APPEND, 0644);
  if (fd < 0) {
    print("open failed %l\n", fd);
    return 1;
  }
  if (argc > 3) print("unlink %l\n", sys_unlink(argv[1]));
  int mib = num(argv[2]);
  i64 total = 0, err = 0;
  for (int i = 0; i < mib; i++) {
    i64 n = sys_write((int)fd, buf, sizeof buf);
    if (n < 0) {
      err = n;
      break;
    }
    total += n;
    if (n < (i64)sizeof buf) {
      i64 m = sys_write((int)fd, buf, sizeof buf);
      err = m < 0 ? m : 0;
      break;
    }
  }
  struct kstat st;
  i64 s = sys_fstat((int)fd, &st);
  print("wrote %l bytes, err %l; fstat %l nlink %l size %l\n", total, err, s, (i64)st.nlink, st.size);
  sys_close((int)fd);
  return 0;
}
