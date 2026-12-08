// Integer work with no libc and no system call but the last: the translator's tests run it under the interpreter
// and under translated blocks and compare (tests/unit/arm64-jit.test.ts). It checks its own results: the exit
// code is 0, or the number of the check that failed.
typedef unsigned long u64;
typedef unsigned int u32;
typedef unsigned char u8;

static u32 seed = 12345;
static u32 rnd(void) {
  seed = seed * 1103515245u + 12345u;
  return seed >> 8;
}

static int table[512];
static u8 sieve[10000];
static signed char text[256];

static void sort(int *a, int n) {
  for (int i = 1; i < n; i++) {
    int v = a[i], j = i - 1;
    while (j >= 0 && a[j] > v) {
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = v;
  }
}

static u32 crc32(const u8 *p, u64 n) {
  u32 c = 0xffffffffu;
  while (n--) {
    c ^= *p++;
    for (int k = 0; k < 8; k++) c = (c >> 1) ^ (0xedb88320u & -(c & 1));
  }
  return ~c;
}

__attribute__((noinline)) static long fib(long n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }

static u64 collatz(u64 n) {
  u64 steps = 0;
  while (n != 1) {
    n = n & 1 ? 3 * n + 1 : n >> 1;
    steps++;
  }
  return steps;
}

static long checks(void) {
  for (int i = 0; i < 512; i++) table[i] = (int)(rnd() % 100000) - 50000;
  sort(table, 512);
  for (int i = 1; i < 512; i++)
    if (table[i - 1] > table[i]) return 1;

  if (crc32((const u8 *)"123456789", 9) != 0xcbf43926u) return 2;

  int primes = 0;
  for (int i = 2; i < 10000; i++) {
    if (sieve[i]) continue;
    primes++;
    for (int j = i * 2; j < 10000; j += i) sieve[j] = 1;
  }
  if (primes != 1229) return 3;

  if (fib(20) != 6765) return 4;
  if (collatz(27) != 111) return 5;

  // Bytes, halfwords and sign extension through memory.
  for (int i = 0; i < 256; i++) text[i] = (signed char)(i * 7);
  long sum = 0;
  for (int i = 0; i < 256; i++) sum += text[i] * (i & 1 ? -1 : 3);
  short *h = (short *)text;
  for (int i = 0; i < 128; i++) sum ^= (long)h[i] << (i & 15);
  if (sum != -384) return 6;

  // 64-bit multiply, shifts and conditional selects.
  u64 x = 0x9e3779b97f4a7c15ul, acc = 0;
  for (int i = 0; i < 1000; i++) {
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    acc += x * 0x2545f4914f6cdd1dul;
    acc = acc > x ? acc - (x >> 3) : acc + (x << 1);
  }
  if (acc != 0x12efbbb53626f408ul) return 7;
  return 0;
}

void _start(void) {
  register long x0 __asm__("x0") = checks();
  register long x8 __asm__("x8") = 93;
  __asm__ volatile("svc #0" : : "r"(x0), "r"(x8));
  for (;;) {
  }
}
