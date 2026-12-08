// Advanced SIMD as a compiler writes it when it vectorises loops (clang -O3), with no libc and no system call but
// the last: saturating, halving and widening integer arithmetic, absolute differences, narrowing and shifts,
// comparisons and selections, counts of bits, reductions, the conversions between integers, singles, doubles and
// half precision, arithmetic of both precisions, structures of two to four elements (LD2..LD4, ST2..ST4), a
// scalar broadcast to a vector, and products by an element. tests/unit/arm64-jit.test.ts runs it under the
// interpreter and under translated code and compares. Each part gives a number; the exit code is 0, or the number
// of the first part whose result is not the one a native build of this file printed
// (cc -DNATIVE -O1 -ffp-contract=off neon.c && ./a.out): the integers are exact, and of floating point only
// operations that IEEE 754 rounds to nearest are used, on numbers, so any machine computes the same bits.
typedef unsigned long u64;
typedef long i64;
typedef unsigned int u32;
typedef int i32;
typedef unsigned short u16;
typedef short i16;
typedef unsigned char u8;
typedef signed char i8;

static u64 seed = 0x2545f4914f6cdd1dul;
static u64 rnd(void) {
  seed ^= seed << 13;
  seed ^= seed >> 7;
  seed ^= seed << 17;
  return seed;
}
#define MIX(h, v) ((h) = ((h) ^ (u64)(v)) * 0x100000001b3ul + ((h) >> 29))
#define NOINLINE __attribute__((noinline))
#define PARTS 10
#define N 1000

static u64 bits(double d) {
  union { double d; u64 u; } v = { d };
  return v.u;
}
static u32 bits32(float f) {
  union { float f; u32 u; } v = { f };
  return v.u;
}

static u8 a8[N], b8[N], c8[N], rgb[3 * N], rgba[4 * N];
static i16 a16[N], b16[N], c16[N];
static u16 u16a[N];
static i32 a32[N], b32[N], c32[N];
static u32 u32a[N];
static i64 a64[N], c64[N];
static float af[N], bf[N], cf[N], pair[2 * N], outpair[2 * N];
static double ad[N], bd[N], cd[N];
static _Float16 hf[N];

static void fill(void) {
  for (int i = 0; i < N; i++) {
    a8[i] = (u8)rnd();
    b8[i] = (u8)rnd();
    a16[i] = (i16)rnd();
    b16[i] = (i16)(rnd() >> 3);
    u16a[i] = (u16)rnd();
    a32[i] = (i32)rnd();
    b32[i] = (i32)(rnd() >> 44);
    u32a[i] = (u32)rnd() >> (i % 32);
    a64[i] = (i64)rnd();
    // Numbers with a fraction, of either sign, some large, some small.
    af[i] = (float)((i64)(rnd() % 2000001) - 1000000) / (i % 5 == 0 ? 3.0f : 1024.0f);
    bf[i] = (float)((i64)(rnd() % 20001) + 1) / 64.0f;
    ad[i] = (double)((i64)(rnd() % 2000000001) - 1000000000) / (i % 3 == 0 ? 7.0 : 65536.0);
    bd[i] = (double)((i64)(rnd() % 20001) + 1) / 1024.0;
  }
  for (int i = 0; i < 3 * N; i++) rgb[i] = (u8)rnd();
  for (int i = 0; i < 4 * N; i++) rgba[i] = (u8)rnd();
  for (int i = 0; i < 2 * N; i++) pair[i] = (float)((i64)(rnd() % 4001) - 2000) / 16.0f;
}

static u64 hash(const void *p, int bytes) {
  u64 h = 0;
  const u8 *b = p;
  for (int i = 0; i < bytes; i++) MIX(h, b[i]);
  return h;
}

// Saturating, halving and rounding arithmetic on bytes and halfwords.
NOINLINE static void saturating(int n) {
  for (int i = 0; i < n; i++) {
    int s = a8[i] + b8[i];
    c8[i] = s > 255 ? 255 : (u8)s;
  }
  for (int i = 0; i < n; i++) {
    int d = a16[i] - b16[i];
    c16[i] = d > 32767 ? 32767 : d < -32768 ? -32768 : (i16)d;
  }
  for (int i = 0; i < n; i++) b8[i] = (u8)((a8[i] + c8[i] + 1) >> 1);
  for (int i = 0; i < n; i++) u16a[i] = (u16)((u16a[i] + (u16)c16[i]) >> 1);
}

// Absolute differences summed, and a widening multiply-accumulate: reductions of vectors.
NOINLINE static u64 sums(int n) {
  u32 sad = 0;
  for (int i = 0; i < n; i++) sad += a8[i] > b8[i] ? a8[i] - b8[i] : b8[i] - a8[i];
  i64 dot = 0;
  for (int i = 0; i < n; i++) dot += (i32)a16[i] * b16[i];
  i64 wide = 0;
  for (int i = 0; i < n; i++) wide += (i64)a32[i] * b32[i];
  u32 max = 0;
  for (int i = 0; i < n; i++) max = u32a[i] > max ? u32a[i] : max;
  i32 min = 0x7fffffff;
  for (int i = 0; i < n; i++) min = a32[i] < min ? a32[i] : min;
  u16 sum16 = 0;
  for (int i = 0; i < n; i++) sum16 += u16a[i];
  return sad ^ ((u64)dot << 7) ^ ((u64)wide >> 3) ^ ((u64)max << 32) ^ (u32)min ^ ((u64)sum16 << 48);
}

// Narrowing (by a shift, saturated, truncated), widening, and shifts of every kind.
NOINLINE static void shifts(int n) {
  for (int i = 0; i < n; i++) c8[i] = (u8)(u16a[i] >> 8);
  for (int i = 0; i < n; i++) b8[i] = a16[i] < 0 ? 0 : a16[i] > 255 ? 255 : (u8)a16[i];
  for (int i = 0; i < n; i++) c16[i] = (i16)(a32[i] >> 16);
  for (int i = 0; i < n; i++) c32[i] = (i32)a16[i] << 5;
  for (int i = 0; i < n; i++) u32a[i] = (u32a[i] << 3) | ((u32)a32[i] >> 29);
  for (int i = 0; i < n; i++) c32[i] ^= a32[i] >> 7;
  for (int i = 0; i < n; i++) c64[i] = a64[i] >> (b32[i] & 63);
  for (int i = 0; i < n; i++) a64[i] = (i64)((u64)a64[i] << (a8[i] & 63)) + c64[i];
}

// Comparisons used as values and to select, minima and maxima, absolute values, multiplications.
NOINLINE static void selects(int n) {
  for (int i = 0; i < n; i++) c32[i] = a32[i] > b32[i] ? a32[i] : b32[i] * 2;
  for (int i = 0; i < n; i++) c16[i] = a16[i] < b16[i] ? a16[i] : b16[i];
  for (int i = 0; i < n; i++) c8[i] = a8[i] >= b8[i] ? 0xff : 0;
  for (int i = 0; i < n; i++) b32[i] = (a32[i] < 0 ? -a32[i] : a32[i]) >> 1;
  for (int i = 0; i < n; i++) c32[i] = (i32)((u32)c32[i] * (u32)a32[i] + (u32)b32[i]);
  for (int i = 0; i < n; i++) c16[i] = (i16)(c16[i] * a16[i] - b16[i]);
}

// Counts of bits.
NOINLINE static void counts(int n) {
  for (int i = 0; i < n; i++) c8[i] = (u8)__builtin_popcount(a8[i] ^ b8[i]);
  for (int i = 0; i < n; i++) c32[i] = __builtin_popcount(u32a[i]);
  for (int i = 0; i < n; i++) b32[i] = u32a[i] ? __builtin_clz(u32a[i]) : 32;
}

// Conversions: integers and floating point, single and double, half precision.
NOINLINE static void conversions(int n) {
  for (int i = 0; i < n; i++) cf[i] = (float)a32[i];
  for (int i = 0; i < n; i++) cd[i] = (double)a64[i];
  for (int i = 0; i < n; i++) c32[i] = (i32)af[i];
  for (int i = 0; i < n; i++) c64[i] = (i64)ad[i];
  for (int i = 0; i < n; i++) u32a[i] = (u32)bf[i];
  for (int i = 0; i < n; i++) cd[i] += (double)af[i];
  for (int i = 0; i < n; i++) cf[i] -= (float)ad[i];
  for (int i = 0; i < n; i++) hf[i] = (_Float16)(af[i] / 64.0f);
  for (int i = 0; i < n; i++) bf[i] = (float)hf[i] * (float)hf[i] + 1.0f;
}

// Arithmetic in both precisions, as elements of vectors.
NOINLINE static void arithmetic(int n) {
  for (int i = 0; i < n; i++) cf[i] = af[i] * bf[i] + cf[i];
  for (int i = 0; i < n; i++) cf[i] = cf[i] / bf[i] - af[i];
  for (int i = 0; i < n; i++) cd[i] = ad[i] * bd[i] - cd[i] / bd[i];
  for (int i = 0; i < n; i++) bf[i] = __builtin_sqrtf(bf[i]) + __builtin_fabsf(af[i]);
  for (int i = 0; i < n; i++) bd[i] = __builtin_sqrt(bd[i]) - __builtin_fabs(ad[i]);
  for (int i = 0; i < n; i++) af[i] = __builtin_fminf(af[i], cf[i]) + __builtin_fmaxf(bf[i], -cf[i]);
  for (int i = 0; i < n; i++) ad[i] = ad[i] < cd[i] ? cd[i] : -ad[i];
}

// Structures: pixels of three and four bytes (LD3, ST3, LD4, ST4), complex numbers (LD2, ST2).
NOINLINE static void structures(int n) {
  for (int i = 0; i < n; i++) c8[i] = (u8)((77 * rgb[3 * i] + 150 * rgb[3 * i + 1] + 29 * rgb[3 * i + 2]) >> 8);
  for (int i = 0; i < n; i++) {
    u8 r = rgb[3 * i], g = rgb[3 * i + 1], b = rgb[3 * i + 2];
    rgb[3 * i] = b;
    rgb[3 * i + 1] = (u8)(r + g);
    rgb[3 * i + 2] = r;
  }
  for (int i = 0; i < n; i++) {
    rgba[4 * i] = (u8)(rgba[4 * i] + rgba[4 * i + 3]);
    rgba[4 * i + 1] ^= rgba[4 * i + 2];
    rgba[4 * i + 2] = a8[i];
  }
  for (int i = 0; i < n; i++) {
    float re = pair[2 * i], im = pair[2 * i + 1];
    float wr = af[i % 16] / 1024.0f, wi = bf[i % 16] / 64.0f;
    outpair[2 * i] = re * wr - im * wi;
    outpair[2 * i + 1] = re * wi + im * wr;
  }
}

// One value for all elements (loaded once, broadcast), and products of a matrix by vectors (by element).
NOINLINE static void broadcast(float *restrict out, const float *restrict in, const float *restrict k, int n) {
  for (int i = 0; i < n; i++) out[i] = in[i] * k[0] + k[1];
}
NOINLINE static void matrix(float *restrict out, const float *restrict m, const float *restrict v, int count) {
  for (int j = 0; j < count; j++)
    for (int r = 0; r < 4; r++) {
      float s = 0;
      for (int c = 0; c < 4; c++) s = s + m[4 * c + r] * v[4 * j + c];
      out[4 * j + r] = s;
    }
}
NOINLINE static void imatrix(u32 *restrict out, const u32 *restrict m, const u32 *restrict v, int count) {
  for (int j = 0; j < count; j++)
    for (int r = 0; r < 4; r++) {
      u32 s = 0;
      for (int c = 0; c < 4; c++) s += m[4 * c + r] * v[4 * j + c];
      out[4 * j + r] = s;
    }
}

static u64 results[PARTS];

static void all(void) {
  int n = 0;
  fill();
  saturating(N);
  results[n++] = hash(c8, N) ^ hash(c16, 2 * N) ^ hash(b8, N) ^ hash(u16a, 2 * N);
  u64 h = 0;
  for (int k = 1; k <= 8; k++) MIX(h, sums(N - k));
  results[n++] = h;
  shifts(N);
  results[n++] = hash(c8, N) ^ hash(b8, N) ^ hash(c16, 2 * N) ^ hash(c32, 4 * N) ^ hash(u32a, 4 * N) ^ hash(a64, 8 * N);
  selects(N - 3);
  results[n++] = hash(c32, 4 * N) ^ hash(c16, 2 * N) ^ hash(c8, N) ^ hash(b32, 4 * N);
  counts(N);
  results[n++] = hash(c8, N) ^ hash(c32, 4 * N) ^ hash(b32, 4 * N);
  conversions(N);
  results[n++] = hash(cf, 4 * N) ^ hash(cd, 8 * N) ^ hash(c32, 4 * N) ^ hash(c64, 8 * N) ^ hash(u32a, 4 * N) ^ hash(hf, 2 * N) ^
                 hash(bf, 4 * N);
  arithmetic(N);
  results[n++] = hash(cf, 4 * N) ^ hash(cd, 8 * N) ^ hash(bf, 4 * N) ^ hash(bd, 8 * N) ^ hash(af, 4 * N) ^ hash(ad, 8 * N);
  structures(N);
  results[n++] = hash(c8, N) ^ hash(rgb, 3 * N) ^ hash(rgba, 4 * N) ^ hash(outpair, 8 * N);
  float k[2] = { 0.75f, -3.5f };
  broadcast(cf, bf, k, N);
  matrix(af, pair, cf, N / 4);
  results[n++] = hash(cf, 4 * N) ^ hash(af, 4 * N);
  for (int i = 0; i < 16; i++) b32[i] = (i32)(rnd() % 2001) - 1000;
  imatrix((u32 *)c32, (u32 *)b32, (u32 *)a32, N / 4);
  results[n++] = hash(c32, 4 * N);
}

#ifdef NATIVE
#include <stdio.h>
int main(void) {
  all();
  for (int i = 0; i < PARTS; i++) printf("  0x%016lxul,\n", results[i]);
  return 0;
}
#else
static const u64 expected[PARTS] = {
#include "neon.expected.h"
};

void _start(void) {
  all();
  long code = 0;
  for (int i = PARTS - 1; i >= 0; i--)
    if (results[i] != expected[i]) code = i + 1;
  register long x8 __asm__("x8") = 93;
  register long x0 __asm__("x0") = code;
  __asm__ volatile("svc #0" : : "r"(x8), "r"(x0));
  for (;;) {}
}
#endif
