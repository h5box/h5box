// Scalar floating point as a compiler writes it, with no libc and no system call but the last: arithmetic in
// both precisions, conversions to and from integers and between the precisions, comparisons (with NaNs among
// the operands) used by branches, by selections and as values, and multiplications fused with additions where the
// source asks for them by name. The translator has no code of its own for these
// instructions: it calls the interpreter's handlers from inside its regions (tests/unit/arm64-jit.test.ts runs
// this under the interpreter and under translated code and compares). Each part gives a number; the exit code is
// 0, or the number of the first part whose result is not the one a native build of this file printed
// (cc -DNATIVE -ffp-contract=off float.c -lm && ./a.out): nothing here depends on more than IEEE 754 arithmetic
// rounded to nearest, so any machine computes the same bits.
typedef unsigned long u64;
typedef long i64;
typedef unsigned int u32;
typedef int i32;

static u64 seed = 0x9e3779b97f4a7c15ul;
static u64 rnd(void) {
  seed ^= seed << 13;
  seed ^= seed >> 7;
  seed ^= seed << 17;
  return seed;
}
#define MIX(h, v) ((h) = ((h) ^ (u64)(v)) * 0x100000001b3ul + ((h) >> 29))
#define NOINLINE __attribute__((noinline))
#define PARTS 10

static u64 bits(double d) {
  union { double d; u64 u; } v = { d };
  return v.u;
}
static u32 bits32(float f) {
  union { float f; u32 u; } v = { f };
  return v.u;
}
/** A number between -1000 and 1000 with a fraction, exactly representable. */
static double some(void) {
  return (double)(i64)(rnd() % 2000001) / 1024.0 - 976.5;
}

// Newton's iteration for a square root: divisions, and a loop left by a comparison.
NOINLINE static double root(double x) {
  if (!(x > 0)) return 0;
  double r = x > 1 ? x / 2 : 1;
  for (int i = 0; i < 60; i++) {
    double next = (r + x / r) / 2;
    if (next == r) break;
    r = next;
  }
  return r;
}

// Horner's rule in both precisions, the single one fed from and widened back to double.
NOINLINE static double horner(const double *c, int n, double x) {
  double r = 0;
  for (int i = n - 1; i >= 0; i--) r = r * x + c[i];
  return r;
}
NOINLINE static float hornerf(const float *c, int n, float x) {
  float r = 0;
  for (int i = n - 1; i >= 0; i--) r = r * x + c[i];
  return r;
}

// Integers to numbers and back, of every width and sign, inside the range where the conversion is defined.
NOINLINE static u64 conversions(u64 a) {
  u64 h = 0;
  i64 s = (i64)a >> 12;
  u32 w = (u32)a;
  i32 sw = (i32)(a >> 20);
  double d1 = (double)s, d2 = (double)(a >> 11), d3 = (double)w, d4 = (double)sw;
  float f1 = (float)s, f2 = (float)(a >> 40), f3 = (float)w, f4 = (float)sw;
  MIX(h, bits(d1)); MIX(h, bits(d2)); MIX(h, bits(d3)); MIX(h, bits(d4));
  MIX(h, bits32(f1)); MIX(h, bits32(f2)); MIX(h, bits32(f3)); MIX(h, bits32(f4));
  MIX(h, (i64)(d1 / 3.0)); MIX(h, (u64)(d2 / 5.0)); MIX(h, (u32)(d3 / 7.0)); MIX(h, (i32)(d4 / 9.0));
  MIX(h, (i64)(f1 / 3.0f)); MIX(h, (u64)(f2 * 0.5f)); MIX(h, (u32)(f3 / 7.0f)); MIX(h, (i32)(f4 / 9.0f));
  // Truncation toward zero, of negative numbers too, and the fraction that is left.
  double q = d4 / 1024.0 + 0.5;
  MIX(h, (i64)q);
  MIX(h, bits(q - (double)(i64)q));
  MIX(h, bits((double)(float)d1));
  return h;
}

// Comparisons as values, as branches and as selections; every now and then an operand is not a number.
NOINLINE static u64 compare(double a, double b, float c, float d) {
  u64 h = 0;
  h = h * 2 + (a < b); h = h * 2 + (a <= b); h = h * 2 + (a > b); h = h * 2 + (a >= b); h = h * 2 + (a == b); h = h * 2 + (a != b);
  h = h * 2 + (c < d); h = h * 2 + (c <= d); h = h * 2 + (c > d); h = h * 2 + (c >= d); h = h * 2 + (c == d); h = h * 2 + (c != d);
  h = h * 2 + (a != a); h = h * 2 + (c != c);
  if (a < b && c < d) h += 0x10000;
  if (a > b || c >= d) h += 0x20000;
  if (a == b && !(c != d)) h += 0x40000;
  if (!(a >= b) && d > 0) h += 0x80000;
  double low = a < b ? a : b, high = a > b ? a : b;
  float lowf = c < d ? c : d;
  if (low == low) MIX(h, bits(low));
  if (high == high) MIX(h, bits(high));
  if (lowf == lowf) MIX(h, bits32(lowf));
  MIX(h, a < 0 ? -1 : a > 0 ? 1 : a == 0 ? 0 : 7);
  return h;
}

// The Mandelbrot set's iteration: the count of turns before the point leaves, a loop a comparison ends.
NOINLINE static int escape(double cr, double ci, int limit) {
  double x = 0, y = 0;
  int i = 0;
  while (i < limit) {
    double xx = x * x, yy = y * y;
    if (xx + yy > 4.0) break;
    y = 2 * x * y + ci;
    x = xx - yy + cr;
    i++;
  }
  return i;
}

// Simpson's rule on a rational function, with the step as a division by a converted integer.
NOINLINE static double simpson(double a, double b, int n) {
  double step = (b - a) / (double)n;
  double sum = 0;
  for (int i = 0; i <= n; i++) {
    double x = a + step * (double)i;
    double f = (x * x + 1.0) / (x * x * x * x + 2.0 * x + 3.0);
    sum += (i == 0 || i == n) ? f : (i & 1) ? 4 * f : 2 * f;
  }
  return sum * step / 3.0;
}

// A product of matrices, in both precisions: loops in loops over memory.
NOINLINE static void product(double *restrict out, const double *restrict a, const double *restrict b, int n) {
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) {
      double s = 0;
      for (int k = 0; k < n; k++) s += a[i * n + k] * b[k * n + j];
      out[i * n + j] = s;
    }
}
NOINLINE static void productf(float *restrict out, const float *restrict a, const float *restrict b, int n) {
  for (int i = 0; i < n; i++)
    for (int j = 0; j < n; j++) {
      float s = 0;
      for (int k = 0; k < n; k++) s += a[i * n + k] * b[k * n + j];
      out[i * n + j] = s;
    }
}

// The decimal digits of a number, as a formatting routine finds them: scaled by tens, truncated, subtracted.
NOINLINE static u64 digits(double v) {
  u64 h = 0;
  if (v < 0) {
    v = -v;
    h = 1;
  }
  int exponent = 0;
  while (v >= 10.0) {
    v /= 10.0;
    exponent++;
  }
  while (v > 0 && v < 1.0) {
    v *= 10.0;
    exponent--;
  }
  for (int i = 0; i < 15; i++) {
    int digit = (int)v;
    MIX(h, digit);
    v = (v - (double)digit) * 10.0;
  }
  MIX(h, exponent);
  return h;
}

// Bodies that pull at one another: sums of squares, a root, divisions, and state kept in memory between steps.
NOINLINE static u64 bodies(int steps) {
  double p[4][2], v[4][2];
  for (int i = 0; i < 4; i++) {
    p[i][0] = some() / 100.0;
    p[i][1] = some() / 100.0;
    v[i][0] = some() / 10000.0;
    v[i][1] = some() / 10000.0;
  }
  for (int s = 0; s < steps; s++) {
    for (int i = 0; i < 4; i++)
      for (int j = 0; j < 4; j++) {
        if (i == j) continue;
        double dx = p[j][0] - p[i][0], dy = p[j][1] - p[i][1];
        double d2 = dx * dx + dy * dy + 0.01;
        double inv = 0.001 / (d2 * root(d2));
        v[i][0] += dx * inv;
        v[i][1] += dy * inv;
      }
    for (int i = 0; i < 4; i++) {
      p[i][0] += v[i][0] * 0.01;
      p[i][1] += v[i][1] * 0.01;
    }
  }
  u64 h = 0;
  for (int i = 0; i < 4; i++) {
    MIX(h, bits(p[i][0]));
    MIX(h, bits(p[i][1]));
  }
  return h;
}

// Multiplications fused with additions (FMADD, FMSUB, FNMADD, FNMSUB), which round once: the error of a rounded
// product, exactly; sums that cancel; results among the subnormals. The native build takes them from its C library.
NOINLINE static u64 fused(int turns) {
  u64 h = 0;
  for (int i = 0; i < turns; i++) {
    double x = some() * (i % 7 == 0 ? 1e-150 : i % 11 == 0 ? 1e150 : 1.0), y = some() / 3.0, a = some() * 1024.0;
    double p = x * y;
    MIX(h, bits(__builtin_fma(x, y, -p)));
    MIX(h, bits(__builtin_fma(x, y, a)));
    MIX(h, bits(__builtin_fma(-x, y, a)));
    MIX(h, bits(-__builtin_fma(x, y, a)));
    MIX(h, bits(__builtin_fma(x, y, -a)));
    MIX(h, bits(__builtin_fma(x, y, -p * (1.0 + (double)(i % 5 - 2) * 0x1p-52))));
    MIX(h, bits(__builtin_fma(y * 1e-160, a * 1e-160, p * 1e-322)));
    float xf = (float)some(), yf = (float)(some() / 3.0), af = (float)(some() * (i % 3 == 0 ? 1024.0 : 1.0 / 1024.0));
    float pf = xf * yf;
    MIX(h, bits32(__builtin_fmaf(xf, yf, -pf)));
    MIX(h, bits32(__builtin_fmaf(xf, yf, af)));
    MIX(h, bits32(__builtin_fmaf(-xf, yf, af)));
    MIX(h, bits32(-__builtin_fmaf(xf, yf, af)));
    MIX(h, bits32(__builtin_fmaf(xf, yf, -af)));
    MIX(h, bits32(__builtin_fmaf(xf * 1e-20f, yf * 1e-20f, af * 1e-44f)));
  }
  return h;
}

static u64 results[PARTS];

static void all(void) {
  int n = 0;
  u64 h = 0;
  for (int i = 0; i < 300; i++) MIX(h, bits(root(some() + 977.0)));
  MIX(h, bits(root(2.0)));
  MIX(h, bits(root(1e300)));
  MIX(h, bits(root(1e-300)));
  results[n++] = h;

  h = 0;
  double c[8];
  float cf[8];
  for (int i = 0; i < 8; i++) {
    c[i] = some() / 64.0;
    cf[i] = (float)c[i];
  }
  for (int i = 0; i < 400; i++) {
    double x = some() / 512.0;
    MIX(h, bits(horner(c, 8, x)));
    MIX(h, bits32(hornerf(cf, 8, (float)x)));
    MIX(h, bits((double)hornerf(cf, 5, (float)x) - horner(c, 5, x)));
  }
  results[n++] = h;

  h = 0;
  for (int i = 0; i < 1500; i++) MIX(h, conversions(rnd() >> (i % 23)));
  results[n++] = h;

  h = 0;
  double zero = (double)(i64)(rnd() & 0);
  double nan = zero / zero;
  for (int i = 0; i < 2000; i++) {
    double a = some(), b = i % 5 == 0 ? a : some();
    float x = (float)some(), y = i % 7 == 0 ? x : (float)some();
    if (i % 17 == 0) a = nan;
    if (i % 19 == 0) b = nan;
    if (i % 23 == 0) x = (float)nan;
    if (i % 29 == 0) b = -zero;
    if (i % 31 == 0) a = zero;
    MIX(h, compare(a, b, x, y));
  }
  results[n++] = h;

  h = 0;
  for (int y = -12; y <= 12; y++)
    for (int x = -24; x <= 12; x++) MIX(h, escape((double)x / 12.0, (double)y / 12.0, 80));
  results[n++] = h;

  h = 0;
  for (int i = 1; i <= 12; i++) MIX(h, bits(simpson(-1.0, (double)i, 2 * i * 25)));
  results[n++] = h;

  h = 0;
  double a[36], b[36], out[36];
  float af[36], bf[36], outf[36];
  for (int i = 0; i < 36; i++) {
    a[i] = some();
    b[i] = some() / 16.0;
    af[i] = (float)a[i];
    bf[i] = (float)b[i];
  }
  for (int turn = 0; turn < 6; turn++) {
    product(out, a, b, 6);
    productf(outf, af, bf, 6);
    for (int i = 0; i < 36; i++) {
      MIX(h, bits(out[i]));
      MIX(h, bits32(outf[i]));
      a[i] = out[i] / 4096.0;
      af[i] = outf[i] / 4096.0f;
    }
  }
  results[n++] = h;

  h = 0;
  for (int i = 0; i < 300; i++) {
    double v = some() * (i % 3 == 0 ? 1e-9 : i % 3 == 1 ? 1.0 : 1e12);
    MIX(h, digits(v));
  }
  results[n++] = h;

  results[n++] = bodies(150);

  results[n++] = fused(1500);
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
#include "float.expected.h"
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
