// Compute kernels for the benchmark suite: one source, built for x86-64, wasm32-wasip1 and aarch64
// (bench/build.sh), so every runtime runs the same program. Each kernel prints its name, a checksum
// (identical on every target; run.mjs checks it) and the milliseconds it measured itself, which leaves
// process start-up and loading out. The sizes are chosen so that native x86-64 takes roughly 0.2-1 s.
//
//   kernels <name> [scale]      name: nbody fannkuch sha256 trees mandel qsort words memops all
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include <time.h>

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static uint64_t rng_state = 0x9e3779b97f4a7c15ull;
static uint64_t rng(void) {  // xorshift64*: the same sequence everywhere
  rng_state ^= rng_state >> 12; rng_state ^= rng_state << 25; rng_state ^= rng_state >> 27;
  return rng_state * 0x2545f4914f6cdd1dull;
}

// n-body: double-precision arithmetic and sqrt.
typedef struct { double x, y, z, vx, vy, vz, m; } Body;
static uint64_t k_nbody(int scale) {
  const double PI = 3.141592653589793, SM = 4 * PI * PI, DPY = 365.24;
  Body b[5] = {
    {0, 0, 0, 0, 0, 0, SM},
    {4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01, 1.66007664274403694e-03 * DPY,
     7.69901118419740425e-03 * DPY, -6.90460016972063023e-05 * DPY, 9.54791938424326609e-04 * SM},
    {8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01, -2.76742510726862411e-03 * DPY,
     4.99852801234917238e-03 * DPY, 2.30417297573763929e-05 * DPY, 2.85885980666130812e-04 * SM},
    {1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01, 2.96460137564761618e-03 * DPY,
     2.37847173959480950e-03 * DPY, -2.96589568540237556e-05 * DPY, 4.36624404335156298e-05 * SM},
    {1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01, 2.68067772490389322e-03 * DPY,
     1.62824170038242295e-03 * DPY, -9.51592254519715870e-05 * DPY, 5.15138902046611451e-05 * SM},
  };
  for (int i = 1; i < 5; i++) { b[0].vx -= b[i].vx * b[i].m / SM; b[0].vy -= b[i].vy * b[i].m / SM; b[0].vz -= b[i].vz * b[i].m / SM; }
  long steps = 2000000L * scale;
  for (long s = 0; s < steps; s++) {
    for (int i = 0; i < 5; i++)
      for (int j = i + 1; j < 5; j++) {
        double dx = b[i].x - b[j].x, dy = b[i].y - b[j].y, dz = b[i].z - b[j].z;
        double d2 = dx * dx + dy * dy + dz * dz, mag = 0.01 / (d2 * sqrt(d2));
        b[i].vx -= dx * b[j].m * mag; b[i].vy -= dy * b[j].m * mag; b[i].vz -= dz * b[j].m * mag;
        b[j].vx += dx * b[i].m * mag; b[j].vy += dy * b[i].m * mag; b[j].vz += dz * b[i].m * mag;
      }
    for (int i = 0; i < 5; i++) { b[i].x += 0.01 * b[i].vx; b[i].y += 0.01 * b[i].vy; b[i].z += 0.01 * b[i].vz; }
  }
  double e = 0;
  for (int i = 0; i < 5; i++) {
    e += 0.5 * b[i].m * (b[i].vx * b[i].vx + b[i].vy * b[i].vy + b[i].vz * b[i].vz);
    for (int j = i + 1; j < 5; j++) {
      double dx = b[i].x - b[j].x, dy = b[i].y - b[j].y, dz = b[i].z - b[j].z;
      e -= b[i].m * b[j].m / sqrt(dx * dx + dy * dy + dz * dz);
    }
  }
  return (uint64_t)llround(e * 1e9);
}

// fannkuch-redux: small integer arrays, unpredictable branches.
static uint64_t k_fannkuch(int scale) {
  int n = 10 + (scale > 1);
  int perm[16], perm1[16], count[16], maxflips = 0, checksum = 0, permcount = 0, r = n;
  for (int i = 0; i < n; i++) perm1[i] = i;
  for (;;) {
    while (r != 1) { count[r - 1] = r; r--; }
    memcpy(perm, perm1, sizeof perm);
    int flips = 0;
    for (int k = perm[0]; k; k = perm[0]) {
      for (int i = 0, j = k; i < j; i++, j--) { int t = perm[i]; perm[i] = perm[j]; perm[j] = t; }
      flips++;
    }
    if (flips > maxflips) maxflips = flips;
    checksum += permcount % 2 ? -flips : flips;
    for (;;) {
      if (r == n) return (uint64_t)(uint32_t)checksum << 8 | maxflips;
      int p0 = perm1[0];
      for (int i = 0; i < r; i++) perm1[i] = perm1[i + 1];
      perm1[r] = p0;
      if (--count[r] > 0) break;
      r++;
    }
    permcount++;
  }
}

// SHA-256 over a buffer: 32-bit rotates and adds.
static const uint32_t K256[64] = {
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};
#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))
__attribute__((noinline)) static void sha256_block(uint32_t h[8], const uint8_t *p) {
  uint32_t w[64];
  for (int i = 0; i < 16; i++) w[i] = (uint32_t)p[4 * i] << 24 | p[4 * i + 1] << 16 | p[4 * i + 2] << 8 | p[4 * i + 3];
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = ROR(w[i - 15], 7) ^ ROR(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = ROR(w[i - 2], 17) ^ ROR(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = hh + (ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i];
    uint32_t t2 = (ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
    hh = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;
  }
  h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
}
static uint64_t k_sha256(int scale) {
  size_t len = (size_t)64 << 20;
  uint8_t *buf = malloc(len);
  for (size_t i = 0; i < len; i++) buf[i] = (uint8_t)(i * 2654435761u >> 13);
  uint32_t h[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  for (int s = 0; s < scale; s++)
    for (size_t off = 0; off < len; off += 64) sha256_block(h, buf + off);
  free(buf);
  return (uint64_t)h[0] << 32 | h[7];
}

// binary-trees: many small malloc/free calls and pointer chasing.
typedef struct Node { struct Node *l, *r; } Node;
static Node *tree(int d) {
  Node *n = malloc(sizeof *n);
  if (d > 0) { n->l = tree(d - 1); n->r = tree(d - 1); } else n->l = n->r = 0;
  return n;
}
static long check(Node *n) { return n->l ? 1 + check(n->l) + check(n->r) : 1; }
static void drop(Node *n) { if (n->l) { drop(n->l); drop(n->r); } free(n); }
static uint64_t k_trees(int scale) {
  int maxd = 16 + (scale > 1);
  uint64_t sum = 0;
  Node *longlived = tree(maxd);
  for (int d = 4; d <= maxd; d += 2) {
    int iters = 1 << (maxd - d + 4);
    for (int i = 0; i < iters; i++) { Node *t = tree(d); sum += check(t); drop(t); }
  }
  sum += check(longlived);
  drop(longlived);
  return sum;
}

// mandelbrot: tight double loop, bit output.
static uint64_t k_mandel(int scale) {
  int w = 1600 * scale, h = 1600;
  uint64_t acc = 0;
  for (int y = 0; y < h; y++) {
    double ci = 2.0 * y / h - 1.0;
    for (int x = 0; x < w; x++) {
      double cr = 2.0 * x / w - 1.5, zr = 0, zi = 0;
      int i = 0;
      for (; i < 50 && zr * zr + zi * zi <= 4.0; i++) { double t = zr * zr - zi * zi + cr; zi = 2 * zr * zi + ci; zr = t; }
      acc = acc * 31 + (i == 50);
    }
  }
  return acc;
}

// qsort: libc's sort through a comparison function pointer.
static int cmp_u32(const void *a, const void *b) {
  uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;
  return (x > y) - (x < y);
}
static uint64_t k_qsort(int scale) {
  size_t n = (size_t)3000000 * scale;
  uint32_t *v = malloc(n * 4);
  rng_state = 42;
  for (size_t i = 0; i < n; i++) v[i] = (uint32_t)rng();
  qsort(v, n, 4, cmp_u32);
  uint64_t acc = 0;
  for (size_t i = 0; i < n; i += 997) acc = acc * 1000003 + v[i];
  free(v);
  return acc;
}

// words: generate text, count words in an open-addressing hash table (strings, hashing, memcmp).
static uint64_t k_words(int scale) {
  size_t len = (size_t)24 << 20;
  char *text = malloc(len + 1);
  static const char syl[][4] = {"ka", "lo", "mi", "tun", "re", "sa", "po", "ve", "dra", "qui", "an", "zo"};
  rng_state = 7;
  size_t p = 0;
  while (p + 16 < len) {
    int ns = 1 + rng() % 3;
    for (int i = 0; i < ns; i++) { const char *s = syl[rng() % 12]; while (*s) text[p++] = *s++; }
    text[p++] = rng() % 9 ? ' ' : '\n';
  }
  text[p] = 0;
  enum { CAP = 1 << 16 };
  const char **keys = calloc(CAP, sizeof *keys);
  uint32_t *klen = calloc(CAP, 4), *cnt = calloc(CAP, 4);
  uint64_t distinct = 0;
  for (int s = 0; s < scale; s++)
    for (size_t i = 0; i < p;) {
      while (i < p && (text[i] == ' ' || text[i] == '\n')) i++;
      size_t st = i;
      uint32_t hsh = 2166136261u;
      while (i < p && text[i] != ' ' && text[i] != '\n') hsh = (hsh ^ (uint8_t)text[i++]) * 16777619u;
      uint32_t l = (uint32_t)(i - st);
      if (!l) continue;
      for (uint32_t slot = hsh & (CAP - 1);; slot = (slot + 1) & (CAP - 1)) {
        if (!keys[slot]) { keys[slot] = text + st; klen[slot] = l; cnt[slot] = 1; distinct++; break; }
        if (klen[slot] == l && !memcmp(keys[slot], text + st, l)) { cnt[slot]++; break; }
      }
    }
  uint64_t acc = distinct;
  for (int i = 0; i < CAP; i++) if (keys[i]) acc = acc * 131 + cnt[i] * (uint64_t)klen[i];
  free(keys); free(klen); free(cnt); free(text);
  return acc;
}

// memops: memcpy, memset and memmove on buffers bigger than the caches.
static uint64_t k_memops(int scale) {
  size_t len = (size_t)32 << 20;
  uint8_t *a = malloc(len), *b = malloc(len);
  memset(a, 1, len);
  uint64_t acc = 0;
  for (int r = 0; r < 20 * scale; r++) {
    memset(a + r * 64, (int)r, len / 2);
    memcpy(b, a, len);
    memmove(b + 4096, b, len - 4096);
    acc = acc * 31 + b[(r * 104729) % len] + a[len - 1 - r];
  }
  free(a); free(b);
  return acc;
}

static const struct { const char *name; uint64_t (*fn)(int); } KERNELS[] = {
  {"nbody", k_nbody}, {"fannkuch", k_fannkuch}, {"sha256", k_sha256}, {"trees", k_trees},
  {"mandel", k_mandel}, {"qsort", k_qsort}, {"words", k_words}, {"memops", k_memops},
};

int main(int argc, char **argv) {
  const char *want = argc > 1 ? argv[1] : "all";
  int scale = argc > 2 ? atoi(argv[2]) : 1;
  int ran = 0;
  for (size_t i = 0; i < sizeof KERNELS / sizeof *KERNELS; i++) {
    if (strcmp(want, "all") && strcmp(want, KERNELS[i].name)) continue;
    double t0 = now_ms();
    uint64_t sum = KERNELS[i].fn(scale);
    printf("%s %016llx %.1f\n", KERNELS[i].name, (unsigned long long)sum, now_ms() - t0);
    fflush(stdout);
    ran++;
  }
  if (!ran) { fprintf(stderr, "unknown kernel: %s\n", want); return 2; }
  return 0;
}
