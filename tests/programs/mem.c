// Memory management: anonymous and file-backed mmap, munmap, mremap.
#include "wali.h"

static u8 *map(usize len) {
  i64 p = sys_mmap(NULL, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  CHECK(p > 0);
  return (u8 *)(usize)p;
}

int app_main(int argc, char **argv) {
  // Fresh mappings are zero-filled and writable.
  usize len = 1 << 20;
  u8 *a = map(len);
  for (usize i = 0; i < len; i += 4096) CHECK(a[i] == 0);
  memset(a, 0xab, len);
  CHECK(a[len - 1] == 0xab);

  // A recycled mapping is zero-filled again.
  CHECK(sys_munmap(a, len) == 0);
  u8 *b = map(len);
  CHECK(b == a);
  for (usize i = 0; i < len; i += 4096) CHECK(b[i] == 0);

  // mremap grows a mapping and keeps its contents.
  b[0] = 1;
  b[len - 1] = 2;
  u8 *pin = map(4096); // prevents growing in place
  i64 r = sys_mremap(b, len, 4 * len, MREMAP_MAYMOVE, NULL);
  CHECK(r > 0);
  u8 *c = (u8 *)(usize)r;
  CHECK(c[0] == 1 && c[len - 1] == 2 && c[len] == 0 && c[4 * len - 1] == 0);
  CHECK(sys_munmap(c, 4 * len) == 0);
  CHECK(sys_munmap(pin, 4096) == 0);

  // Linear memory grows on demand: 64 MiB in 4 MiB steps.
  u8 *blocks[16];
  for (int i = 0; i < 16; i++) {
    blocks[i] = map(4 << 20);
    blocks[i][0] = (u8)i;
    blocks[i][(4 << 20) - 1] = (u8)(i + 1);
  }
  for (int i = 0; i < 16; i++) {
    CHECK(blocks[i][0] == (u8)i && blocks[i][(4 << 20) - 1] == (u8)(i + 1));
    CHECK(sys_munmap(blocks[i], 4 << 20) == 0);
  }

  // File-backed private mapping sees the file's contents.
  int fd = (int)sys_open("/tmp/mapped", O_CREAT | O_RDWR | O_TRUNC, 0644);
  CHECK(fd >= 0);
  char text[] = "mapped file contents";
  CHECK(sys_write(fd, text, sizeof text) == sizeof text);
  r = sys_mmap(NULL, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
  CHECK(r > 0);
  char *m = (char *)(usize)r;
  CHECK(!strcmp(m, text));
  CHECK(m[sizeof text] == 0 && m[8191] == 0);
  m[0] = 'M'; // private: the file is not modified
  CHECK(sys_munmap(m, 8192) == 0);
  char back[8];
  CHECK(sys_pread(fd, back, 1, 0) == 1 && back[0] == 'm');

  // Shared mapping: changes reach the file when unmapped.
  r = sys_mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  CHECK(r > 0);
  m = (char *)(usize)r;
  m[0] = 'S';
  CHECK(sys_munmap(m, 4096) == 0);
  CHECK(sys_pread(fd, back, 1, 0) == 1 && back[0] == 'S');
  sys_close(fd);
  sys_unlink("/tmp/mapped");

  print("mem ok\n");
  return 0;
}
