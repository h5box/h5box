// SPDX-License-Identifier: Apache-2.0 OR MIT
// long double is binary128 on wasm32: its arithmetic is compiler-rt calls
// (__multf3, __divtf3, __addtf3, ...), and so is 128-bit integer division;
// the main program does not export compiler-rt, so wali-cc -shared links it in.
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
