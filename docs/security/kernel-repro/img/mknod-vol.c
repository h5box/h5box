#include "wali.h"
WALI(SYS_mknod) i64 sys_mknod2(const char *path, int mode, u64 dev);
int app_main(int argc, char **argv) { print("mknod %l\n", sys_mknod2(argv[1], 0020644, 0xffffffffffffffffULL)); return 0; }
