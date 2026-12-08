// Control flow of every shape, with no libc and no system call but the last: what the translator turns into
// WebAssembly's structured control flow (tests/unit/arm64-jit.test.ts runs it under the interpreter and under
// translated code and compares). Loops entered in the middle, switches, gotos, recursion, calls through
// pointers, blocks and functions longer than a region takes, and the flags used in every way a compiler uses
// them. Each part gives a number; the exit code is 0, or the number of the first part whose result is not the
// one a native build of this file printed (cc -DNATIVE flow.c && ./a.out).
typedef unsigned long u64;
typedef long i64;
typedef unsigned int u32;
typedef unsigned short u16;
typedef unsigned char u8;

static u64 seed = 0x243f6a8885a308d3ul;
static u64 rnd(void) {
  seed ^= seed << 13;
  seed ^= seed >> 7;
  seed ^= seed << 17;
  return seed;
}
#define MIX(h, v) ((h) = ((h) ^ (u64)(v)) * 0x100000001b3ul + ((h) >> 29))
#define NOINLINE __attribute__((noinline))

// A loop with two entries (the graph is not reducible), and one left from three places.
NOINLINE static u64 two_entries(u64 n) {
  u64 h = n, i = 0;
  if (n & 1) goto middle;
top:
  h += i * 3;
  if (h & 0x40) goto out;
middle:
  h ^= h >> 3;
  i++;
  if (i > 40) return h + 1;
  if (i < 30 + (n & 7)) goto top;
out:
  return h;
}

// Duff's device: a switch into the body of a loop.
NOINLINE static u64 duff(u8 *to, const u8 *from, int count) {
  u64 h = 0;
  int n = (count + 7) / 8;
  if (count <= 0) return 0;
  switch (count % 8) {
    case 0: do { *to++ = *from++; h += 1;
    case 7:      *to++ = *from++; h += 2;
    case 6:      *to++ = *from++; h += 3;
    case 5:      *to++ = *from++; h += 5;
    case 4:      *to++ = *from++; h += 7;
    case 3:      *to++ = *from++; h += 11;
    case 2:      *to++ = *from++; h += 13;
    case 1:      *to++ = *from++; h += 17;
            } while (--n > 0);
  }
  return h;
}

// Loops in loops, with breaks and continues that leave one, two and three of them.
NOINLINE static u64 nested(int a, int b, int c) {
  u64 h = 0;
  for (int i = 0; i < a; i++) {
    for (int j = 0; j < b; j++) {
      if ((i ^ j) == 5) continue;
      for (int k = 0; k < c; k++) {
        h += (u64)(i * 31 + j * 7 + k);
        if ((h & 0xff) == 0x33) break;
        if ((h & 0x3ff) == 0x155) goto next_i;
        if ((h & 0xffff) == 0x1234) goto done;
        if (k & 1) continue;
        h ^= h << 5;
      }
      h = h * 3 + 1;
    }
  next_i:
    h ^= (u64)i << 40;
  }
done:
  return h;
}

// A machine of states that go to one another by goto: merges everywhere.
NOINLINE static u64 machine(const u8 *in, int n) {
  u64 h = 0;
  int i = 0;
s0:
  if (i >= n) goto end;
  if (in[i] < 64) { h += 1; i++; goto s1; }
  if (in[i] < 128) { h += 2; i++; goto s2; }
  i++;
  goto s3;
s1:
  if (i >= n) goto end;
  if (in[i] & 1) { h ^= h << 3; i++; goto s0; }
  h += in[i];
  i++;
  goto s2;
s2:
  if (i >= n) goto end;
  if (in[i] & 2) { h = h * 5 + 3; i++; goto s3; }
  if (in[i] & 4) { i++; goto s1; }
  i++;
  goto s0;
s3:
  if (i >= n) goto end;
  h += (u64)in[i] << (i & 15);
  i++;
  if (h & 8) goto s0;
  if (h & 16) goto s1;
  goto s2;
end:
  return h + (u64)i;
}

// Recursion: on itself, on each other, and deep.
NOINLINE static u64 ackermann(u64 m, u64 n) {
  if (m == 0) return n + 1;
  if (n == 0) return ackermann(m - 1, 1);
  return ackermann(m - 1, ackermann(m, n - 1));
}
static int odd(u32 n);
NOINLINE static int even(u32 n) { return n == 0 ? 1 : odd(n - 1); }
NOINLINE static int odd(u32 n) { return n == 0 ? 0 : even(n - 1); }
NOINLINE static u64 depth(u64 n, u64 acc) {
  volatile u64 pad[4];
  pad[n & 3] = acc;
  if (n == 0) return acc;
  return depth(n - 1, acc * 31 + pad[n & 3]) + 1;
}

// Calls through pointers, and a switch dense enough for a table of addresses.
static u64 f_add(u64 a, u64 b) { return a + b; }
static u64 f_sub(u64 a, u64 b) { return a - b; }
static u64 f_mul(u64 a, u64 b) { return a * b; }
static u64 f_xor(u64 a, u64 b) { return a ^ (b << 7); }
static u64 f_rot(u64 a, u64 b) { return (a << (b & 63)) | (a >> ((64 - b) & 63)); }
static u64 (*volatile const ops[5])(u64, u64) = {f_add, f_sub, f_mul, f_xor, f_rot};
NOINLINE static u64 dispatch(int n) {
  u64 h = 1;
  for (int i = 0; i < n; i++) {
    u64 r = rnd();
    h = ops[r % 5](h, r >> 8);
    switch ((r >> 3) & 15) {
      case 0: h += 3; break;
      case 1: h ^= 0x55; break;
      case 2: h <<= 1; break;
      case 3: h >>= 1; break;
      case 4: h = ~h; break;
      case 5: h += h >> 9; break;
      case 6: h -= 77; break;
      case 7: h *= 9; break;
      case 8: h |= 1; break;
      case 9: h &= ~(u64)0x100; break;
      case 10: h = -h; break;
      case 11: h += r; break;
      default: h ^= r >> 20;
    }
  }
  return h;
}

// One block of several hundred instructions, without a branch in it.
#define STEP(k) a += b ^ (c >> ((k) % 13 + 1)); b = b * 5 + a + (k); c ^= (a << ((k) % 11 + 1)) + (b >> 3);
#define STEP8(k) STEP(k) STEP(k + 1) STEP(k + 2) STEP(k + 3) STEP(k + 4) STEP(k + 5) STEP(k + 6) STEP(k + 7)
#define STEP64(k) STEP8(k) STEP8(k + 8) STEP8(k + 16) STEP8(k + 24) STEP8(k + 32) STEP8(k + 40) STEP8(k + 48) STEP8(k + 56)
NOINLINE static u64 straight(u64 a, u64 b, u64 c) {
  STEP64(0) STEP64(64) STEP64(128)
  return a ^ b ^ c;
}

// One function of more blocks than a region takes: a long chain of tests, each with its own way on.
#define ARM(k) if ((v & 0x7f) == (k)) { h += (k) * 3 + 1; v >>= 1; } else if ((v & 0x1f) == ((k) & 0x1f)) { h ^= v + (k); v += (k); } else { h = h * 3 + (k); }
#define ARM8(k) ARM(k) ARM(k + 1) ARM(k + 2) ARM(k + 3) ARM(k + 4) ARM(k + 5) ARM(k + 6) ARM(k + 7)
NOINLINE static u64 wide(u64 v, int turns) {
  u64 h = 0;
  for (int t = 0; t < turns; t++) {
    ARM8(0) ARM8(8) ARM8(16) ARM8(24) ARM8(32) ARM8(40) ARM8(48) ARM8(56)
    v = v * 6364136223846793005ul + 1442695040888963407ul;
  }
  return h;
}

// The flags as compilers use them: conditions joined (ccmp), values chosen (csel, cset), carries taken on
// (adcs, sbcs, umulh), overflow asked after (b.vs), bits tested (tbz), in 32 and in 64 bits.
NOINLINE static u64 flags(u64 x, u64 y, u32 p, u32 q) {
  u64 h = 0;
  if (x > 5 && y < 100 && p != q) h += 1;
  if ((i64)x < (i64)y || (int)p >= (int)q) h += 2;
  if (x == y || (p > q && q != 7)) h += 4;
  h += (x < y) + 3 * ((i64)x <= (i64)y) + 5 * (p >= q) + 7 * ((int)p > (int)q);
  h = h * 31 + ((int)p < 0 ? -(u64)p : p);
  h = h * 31 + (x > y ? x - y : y - x);
  unsigned __int128 w = (unsigned __int128)x * y + ((unsigned __int128)p << 64) + q;
  w += (unsigned __int128)h << 3;
  w -= ((unsigned __int128)y << 64) | x;
  MIX(h, (u64)w);
  MIX(h, (u64)(w >> 64));
  __int128 s = (__int128)(i64)x * (i64)y;
  MIX(h, (u64)(s >> 64));
  i64 sum;
  int ov = 0;
  if (__builtin_add_overflow((i64)x, (i64)y, &sum)) ov += 1;
  if (__builtin_sub_overflow((int)p, (int)q, (int *)&sum)) ov += 2;
  if (__builtin_mul_overflow(x, y, (u64 *)&sum)) ov += 4;
  MIX(h, ov);
  if (x & (1ul << 37)) h += 9;
  if (!(p & (1u << 11))) h += 11;
  if ((x & y) == 0) h += 13;
  if ((int)(p & q) < 0) h += 17;
  u64 ones = 0;
  for (u64 v = x; v; v &= v - 1) ones++;
  MIX(h, (u64)__builtin_clzl(x | 1) + (u64)__builtin_ctzl(y | (1ul << 63)) + ones);
  MIX(h, __builtin_bswap64(x) ^ __builtin_bswap32(p));
  MIX(h, y ? x / y : 0);
  MIX(h, y ? x % y : 0);
  MIX(h, q ? (i64)(int)p / (int)(q | 1) : 0);
  MIX(h, (u64)((i64)x >> (p & 63)) ^ (y << (q & 63)) ^ ((x >> (q & 31)) | (x << ((32 - q) & 31))));
  return h;
}

// Memory by every size and extension, through moving pointers.
static u8 bytes[1024];
static u64 words[64];
NOINLINE static u64 memory(void) {
  u64 h = 0;
  for (int i = 0; i < 1024; i++) bytes[i] = (u8)rnd();
  // Not aligned: the loads are of every size at every offset.
  typedef struct __attribute__((packed)) { short v; } s16u;
  typedef struct __attribute__((packed)) { int v; } s32u;
  typedef struct __attribute__((packed)) { u16 v; } u16u;
  typedef struct __attribute__((packed)) { u64 v; } u64u;
  signed char *sc = (signed char *)bytes;
  s16u *sh = (s16u *)(bytes + 1);
  s32u *si = (s32u *)(bytes + 2);
  u16u *uh = (u16u *)(bytes + 3);
  for (int i = 0; i < 200; i++) {
    h += (u64)(i64)sc[i] + (u64)(i64)sh[i].v * 3 + (u64)(i64)si[i].v * 5 + uh[i].v * 7;
    MIX(h, ((u64u *)(bytes + i * 3 + 5))->v);
  }
  u64 *w = words;
  for (int i = 0; i < 64; i++) *w++ = h + (u64)i;
  for (int i = 63; i > 0; i--) words[i] ^= *--w >> 1;
  for (int i = 0; i < 62; i += 2) {
    words[i] += words[i + 1];
    words[i + 1] -= words[i + 2];
  }
  for (int i = 0; i < 64; i++) MIX(h, words[i]);
  struct { u8 a; u16 b; u32 c; u64 d; u8 e[13]; } r1, r2;
  for (int i = 0; i < (int)sizeof r1; i++) ((u8 *)&r1)[i] = bytes[i + 100];
  r2 = r1;
  r2.b += r1.a;
  r2.d ^= r1.c;
  MIX(h, r2.a);
  MIX(h, r2.b);
  MIX(h, r2.c);
  MIX(h, r2.d);
  for (int i = 0; i < 13; i++) MIX(h, r2.e[i]);
  return h;
}

static u8 buffers[2][256];
static u64 results[16];
static void all(void) {
  int n = 0;
  u64 h = 0;
  for (u64 i = 0; i < 200; i++) MIX(h, two_entries(i * 2654435761u));
  results[n++] = h;
  h = 0;
  for (int i = 0; i < 256; i++) buffers[0][i] = (u8)rnd();
  for (int c = 0; c < 70; c++) {
    MIX(h, duff(buffers[1], buffers[0] + c, c));
    MIX(h, buffers[1][c / 2]);
  }
  results[n++] = h;
  results[n++] = nested(40, 30, 20) ^ nested(7, 300, 3) ^ nested(300, 2, 9);
  h = 0;
  for (int i = 0; i < 40; i++) MIX(h, machine(buffers[0] + i, 200));
  results[n++] = h;
  results[n++] = ackermann(2, 300) + ackermann(3, 5) * 1000;
  results[n++] = (u64)even(1001) + 2 * (u64)odd(777) + 4 * (u64)even(4000) + depth(3000, 7);
  results[n++] = dispatch(20000);
  h = 0;
  for (int i = 0; i < 300; i++) {
    u64 a = rnd(), b = rnd();
    MIX(h, straight(a, b, h));
  }
  results[n++] = h;
  results[n++] = wide(rnd(), 400) ^ wide(12345, 100);
  h = 0;
  for (int i = 0; i < 3000; i++) {
    u64 x = rnd(), y = rnd();
    if (i % 7 == 0) y = x;
    if (i % 11 == 0) x >>= 40;
    if (i % 13 == 0) y = 0;
    u32 p = (u32)rnd(), q = (u32)(rnd() >> (i % 33));
    MIX(h, flags(x, y, p, q));
  }
  results[n++] = h;
  results[n++] = memory();
}

#ifdef NATIVE
#include <stdio.h>
int main(void) {
  all();
  for (int i = 0; i < 11; i++) printf("  0x%016lxul,\n", results[i]);
  return 0;
}
#else
static const u64 expected[11] = {
#include "flow.expected.h"
};

void _start(void) {
  all();
  long code = 0;
  for (int i = 10; i >= 0; i--)
    if (results[i] != expected[i]) code = i + 1;
  register long x8 __asm__("x8") = 93;
  register long x0 __asm__("x0") = code;
  __asm__ volatile("svc #0" : : "r"(x8), "r"(x0));
  for (;;) {}
}
#endif
