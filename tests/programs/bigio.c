// File I/O rates, for the measurements of external storage (docs/architecture.md, 外部存储):
//
//   bigio write FILE MIB     writes MIB MiB in 1 MiB blocks, then fsync
//   bigio read FILE          reads the file in 1 MiB blocks
//   bigio random FILE COUNT  COUNT preads of 4 KiB at random aligned offsets
//   bigio files DIR COUNT    creates COUNT files of 100 bytes in DIR (made here), lists it, removes them
//
// Each prints one line with the amount and the rate.
#include "wali.h"

WALI(SYS_fsync) i64 sys_fsync(int fd);

static char block[1 << 20];

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(1, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

static i64 number(const char *s) {
  i64 v = 0;
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return v;
}

/** MiB/s of `bytes` in `us`. */
static i64 mibs(i64 bytes, i64 us) {
  return bytes * 1000000 / (us + 1) / (1 << 20);
}

static char *path_of(const char *dir, int i) {
  static char p[512];
  usize n = strlen(dir);
  memcpy(p, dir, n);
  p[n++] = '/';
  p[n++] = 'f';
  char digits[12];
  int d = 0;
  do {
    digits[d++] = (char)('0' + i % 10);
    i /= 10;
  } while (i);
  while (d) p[n++] = digits[--d];
  p[n] = 0;
  return p;
}

int app_main(int argc, char **argv) {
  if (argc < 3) {
    eprint("usage: bigio write FILE MIB | read FILE | random FILE COUNT | files DIR COUNT\n");
    return 2;
  }
  const char *what = argv[1];
  if (!strcmp(what, "write") && argc == 4) {
    i64 mib = number(argv[3]);
    for (usize i = 0; i < sizeof block; i++) block[i] = (char)(i * 31 + 7);
    int fd = (int)sys_open(argv[2], O_CREAT | O_WRONLY | O_TRUNC, 0644);
    CHECK(fd >= 0);
    i64 t0 = now_us();
    for (i64 i = 0; i < mib; i++) {
      block[0] = (char)i;
      CHECK(sys_write(fd, block, sizeof block) == (i64)sizeof block);
    }
    CHECK(sys_fsync(fd) == 0);
    i64 us = now_us() - t0;
    sys_close(fd);
    print("write %l MiB: %l MiB/s\n", mib, mibs(mib << 20, us));
  } else if (!strcmp(what, "read") && argc == 3) {
    int fd = (int)sys_open(argv[2], O_RDONLY, 0);
    CHECK(fd >= 0);
    i64 total = 0, r;
    i64 t0 = now_us();
    while ((r = sys_read(fd, block, sizeof block)) > 0) total += r;
    CHECK(r == 0);
    i64 us = now_us() - t0;
    sys_close(fd);
    print("read %l MiB: %l MiB/s\n", total >> 20, mibs(total, us));
  } else if (!strcmp(what, "random") && argc == 4) {
    int fd = (int)sys_open(argv[2], O_RDONLY, 0);
    CHECK(fd >= 0);
    i64 pages = sys_lseek(fd, 0, SEEK_END) / 4096;
    CHECK(pages > 0);
    i64 count = number(argv[3]);
    u64 x = 0x9e3779b97f4a7c15ull;
    i64 t0 = now_us();
    for (i64 i = 0; i < count; i++) {
      x ^= x << 13;
      x ^= x >> 7;
      x ^= x << 17;
      CHECK(sys_pread(fd, block, 4096, (i64)(x % (u64)pages) * 4096) == 4096);
    }
    i64 us = now_us() - t0;
    sys_close(fd);
    print("random 4 KiB reads: %l in %l ms, %l us each\n", count, us / 1000, us / count);
  } else if (!strcmp(what, "files") && argc == 4) {
    const char *dir = argv[2];
    int count = (int)number(argv[3]);
    CHECK(sys_mkdir(dir, 0755) == 0);
    memset(block, 'x', 100);
    i64 t0 = now_us();
    for (int i = 0; i < count; i++) {
      int fd = (int)sys_open(path_of(dir, i), O_CREAT | O_WRONLY | O_EXCL, 0644);
      CHECK(fd >= 0);
      CHECK(sys_write(fd, block, 100) == 100);
      sys_close(fd);
    }
    i64 t1 = now_us();
    int fd = (int)sys_open(dir, O_RDONLY | O_DIRECTORY, 0);
    CHECK(fd >= 0);
    int seen = 0;
    i64 n;
    while ((n = sys_getdents64(fd, block, 65536)) > 0) {
      for (i64 off = 0; off < n;) {
        struct kdirent *d = (struct kdirent *)(block + off);
        if (d->name[0] != '.') seen++;
        off += d->reclen;
      }
    }
    sys_close(fd);
    i64 t2 = now_us();
    CHECK(seen == count);
    for (int i = 0; i < count; i++) CHECK(sys_unlink(path_of(dir, i)) == 0);
    CHECK(sys_rmdir(dir) == 0);
    i64 t3 = now_us();
    print("files %d: create %l us each, list %l ms, remove %l us each\n", count, (t1 - t0) / count, (t2 - t1) / 1000,
          (t3 - t2) / count);
  } else {
    eprint("bigio: bad arguments\n");
    return 2;
  }
  return 0;
}
