#include "wali.h"
WALI(SYS_mknod) i64 sys_mknod2(const char *path, int mode, u64 dev);
int app_main(int argc, char **argv) {
  i64 r1 = sys_mknod2("/root/dev-small", 0020644, ((u64)1 << 8) | 3);
  i64 r2 = sys_mknod2("/root/dev-big", 0020644, 0xffffffffffffffffULL);
  struct kstat st;
  i64 s = sys_stat("/root/dev-big", &st);
  print("mknod small %l big %l; stat %l rdev %l\n", r1, r2, s, (i64)st.rdev);
  return 0;
}
