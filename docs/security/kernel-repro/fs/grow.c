// grow: ways past the box's fsBytes limit.
//   grow linked <MiB>      write that many MiB into a named file (the control: ENOSPC at the limit)
//   grow unlinked <MiB>    the same into a file unlinked while open
//   grow symlinks <count> <KiB>   symlinks with targets of that many KiB
//   grow hold <ms>         sleep (to keep things alive while the host looks)
#include "wali.h"

static i64 num(const char *s) {
  i64 v = 0;
  for (; *s >= '0' && *s <= '9'; s++) v = v * 10 + (*s - '0');
  return v;
}

static char chunk[1 << 20];

int app_main(int argc, char **argv) {
  if (argc < 3) return 2;
  for (usize i = 0; i < sizeof chunk; i++) chunk[i] = (char)('a' + i % 26);
  if (!strcmp(argv[1], "linked") || !strcmp(argv[1], "unlinked")) {
    i64 fd = sys_open("/tmp/grow.bin", O_CREAT | O_RDWR | O_TRUNC, 0644);
    if (fd < 0) return print("open=%l\n", fd), 1;
    if (!strcmp(argv[1], "unlinked")) print("unlink=%l\n", sys_unlink("/tmp/grow.bin"));
    i64 want = num(argv[2]), total = 0;
    for (i64 i = 0; i < want; i++) {
      i64 n = sys_write((int)fd, chunk, sizeof chunk);
      if (n < 0) {
        print("write #%l -> %l after %l bytes\n", i, n, total);
        break;
      }
      total += n;
    }
    print("%s: wrote %l MiB (%l bytes)\n", argv[1], total >> 20, total);
    // Read back the last byte to show the data is really kept.
    char c = 0;
    i64 r = sys_pread((int)fd, &c, 1, total - 1);
    print("pread last=%l '%c'\n", r, c);
    if (argc >= 4) sleep_ms((int)num(argv[3]));
    return 0;
  }
  if (!strcmp(argv[1], "symlinks") && argc >= 4) {
    i64 count = num(argv[2]), kib = num(argv[3]);
    usize len = (usize)kib << 10;
    char *target = alloc(len + 1);
    for (usize i = 0; i < len; i++) target[i] = 'x';
    target[len] = 0;
    sys_mkdir("/tmp/links", 0755);
    i64 made = 0;
    for (i64 i = 0; i < count; i++) {
      char name[64] = "/tmp/links/l";
      int p = 12;
      i64 v = i;
      char digits[24];
      int nd = 0;
      do digits[nd++] = (char)('0' + v % 10), v /= 10; while (v);
      while (nd) name[p++] = digits[--nd];
      name[p] = 0;
      i64 r = sys_symlink(target, name);
      if (r < 0) {
        print("symlink #%l -> %l\n", i, r);
        break;
      }
      made++;
    }
    print("symlinks: made %l with %l KiB targets = %l MiB of targets\n", made, kib, (made * kib) >> 10);
    struct kstat st;
    print("lstat l0=%l size=%l\n", sys_lstat("/tmp/links/l0", &st), st.size);
    return 0;
  }
  return 2;
}
