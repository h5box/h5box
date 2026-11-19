// long double is binary128 on wasm32: its arithmetic is compiler-rt calls
// (__multf3, __divtf3, __addtf3, __extenddftf2, __trunctfdf2, __fixtfsi ...),
// and 128-bit integers are too (__multi3, __divti3).
#include <math.h>
double ld_mix(double a, double b) {
  long double x = a, y = b;
  long double r = x * y + x / y - (long double)(int)(x - y);
  return (double)r;
}
long long i128_mix(long long a, long long b) {
  __int128 p = (__int128)a * b;
  return (long long)(p / 7 % 1000000007);
}
double ld_sqrt(double a) { return (double)sqrtl((long double)a); }
