// Grows its own linear memory with the memory.grow instruction (no mmap/brk syscall),
// touches every page, then reports and sleeps.
#include "wali.h"
int app_main(int argc, char **argv) {
  int mib = argc > 1 ? 0 : 512;
  if (argc > 1) for (const char *s = argv[1]; *s; s++) mib = mib * 10 + (*s - '0');
  usize before = __builtin_wasm_memory_size(0);
  int pages = mib * 16;
  long r = __builtin_wasm_memory_grow(0, pages);
  if (r < 0) { print("grow failed\n"); return 1; }
  volatile u8 *p = (volatile u8 *)(usize)(r * 65536);
  for (usize off = 0; off < (usize)pages * 65536; off += 4096) p[off] = 1;
  print("grew from %u to %u pages (%u MiB) without a syscall\n", (unsigned)before, (unsigned)__builtin_wasm_memory_size(0),
        (unsigned)(__builtin_wasm_memory_size(0) / 16));
  sleep_ms(1500);
  return 0;
}
