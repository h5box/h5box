// /dev/dsp (src/kernel/dsp.ts) from a program, as an OSS program uses it.
//
//   dsp probe                       open modes and every ioctl: a line each, "name value" or "name -ERRNO"
//   dsp tone RATE CH BITS HZ MS [nonblock] [frag=N]
//        plays a sine of HZ at half scale for MS ms in blocks of 4096 bytes (non-blocking: retried after EAGAIN
//        with poll), then closes; prints bytes, time, writes, EAGAINs, write() times, the last GETODELAY and
//        its average after each block (what a sample written waits before it is taken off)
//   dsp hold RATE                   plays a sine without end, after printing "holding" once 300 ms are written
//   dsp delay RATE                  writes 200 ms of silence, then GETODELAY and GETOPTR every 50 ms, 5 times
//   dsp busy N                      opens it N times for writing: how many opened, and the errno of the last try
//   dsp sync RATE                   writes 300 ms, then SNDCTL_DSP_SYNC: how long it took
//   dsp gap RATE                    300 ms of a sine, nothing for 500 ms (the device runs dry), 300 ms more
//   dsp bench N                     what a write() costs, the median ns over 15 rounds of N/15 writes: 1, 64 and 4096
//                                   bytes to /dev/null, 64 bytes to a pipe, 4096 bytes to /dev/dsp (at most 200 a round,
//                                   into a 1 MiB buffer emptied before; "-" where it does not open)
#include "wali.h"

// The OSS requests (shared/oss.ts has the same table): direction, type 'P', number, size.
#define OSS(dir, nr, size) ((int)(((u32)(dir) << 30) | ((u32)(size) << 16) | (0x50u << 8) | (nr)))
#define SNDCTL_DSP_RESET OSS(0, 0, 0)
#define SNDCTL_DSP_SYNC OSS(0, 1, 0)
#define SNDCTL_DSP_SPEED OSS(3, 2, 4)
#define SNDCTL_DSP_STEREO OSS(3, 3, 4)
#define SNDCTL_DSP_GETBLKSIZE OSS(3, 4, 4)
#define SNDCTL_DSP_SETFMT OSS(3, 5, 4)
#define SNDCTL_DSP_CHANNELS OSS(3, 6, 4)
#define SNDCTL_DSP_POST OSS(0, 8, 0)
#define SNDCTL_DSP_SETFRAGMENT OSS(3, 10, 4)
#define SNDCTL_DSP_GETFMTS OSS(2, 11, 4)
#define SNDCTL_DSP_GETOSPACE OSS(2, 12, 16)
#define SNDCTL_DSP_GETISPACE OSS(2, 13, 16)
#define SNDCTL_DSP_NONBLOCK OSS(0, 14, 0)
#define SNDCTL_DSP_GETCAPS OSS(2, 15, 4)
#define SNDCTL_DSP_GETTRIGGER OSS(2, 16, 4)
#define SNDCTL_DSP_SETTRIGGER OSS(1, 16, 4)
#define SNDCTL_DSP_GETIPTR OSS(2, 17, 12)
#define SNDCTL_DSP_GETOPTR OSS(2, 18, 12)
#define SNDCTL_DSP_SETDUPLEX OSS(0, 22, 0)
#define SNDCTL_DSP_GETODELAY OSS(2, 23, 4)
#define SOUND_PCM_READ_RATE OSS(2, 2, 4)
#define SOUND_PCM_READ_BITS OSS(2, 5, 4)
#define SOUND_PCM_READ_CHANNELS OSS(2, 6, 4)
#define AFMT_U8 0x08
#define AFMT_S16_LE 0x10
#define AFMT_S16_BE 0x20
#define PCM_ENABLE_OUTPUT 2
#define ENODEV 19
#define EBUSY 16

struct buf_info {
  int fragments, fragstotal, fragsize, bytes;
};
struct count_info {
  int bytes, blocks, ptr;
};

static const char *DEV = "/dev/dsp";

static int atoi(const char *s) {
  int neg = *s == '-', v = 0;
  if (neg) s++;
  if (s[0] == '0' && s[1] == 'x') {
    for (s += 2; *s; s++) v = v * 16 + (*s <= '9' ? *s - '0' : (*s | 32) - 'a' + 10);
    return v;
  }
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return neg ? -v : v;
}

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

static double sine(double x) {
  const double pi = 3.141592653589793;
  x -= 2 * pi * (i64)(x / (2 * pi));
  if (x > pi) x -= 2 * pi;
  double term = x, sum = x;
  for (int k = 1; k < 12; k++) {
    term *= -x * x / ((2 * k) * (2 * k + 1));
    sum += term;
  }
  return sum;
}

/** An ioctl with an int argument: the value it came back with, or -errno. */
static int ictl(int fd, int req, int v) {
  i64 r = sys_ioctl(fd, req, &v);
  return r < 0 ? (int)r : v;
}

static int open_dsp(int flags) {
  int fd = (int)sys_open(DEV, flags, 0);
  if (fd < 0) {
    eprint("dsp: %s: errno %d\n", DEV, -fd);
    exit(2);
  }
  return fd;
}

/** Sets format, channels and rate as SDL and FFmpeg do; exits if the device answers otherwise. */
static void setup(int fd, int rate, int channels, int bits, int frag) {
  int fmt = bits == 8 ? AFMT_U8 : AFMT_S16_LE;
  CHECK(ictl(fd, SNDCTL_DSP_GETFMTS, 0) & fmt);
  CHECK(ictl(fd, SNDCTL_DSP_SETFMT, fmt) == fmt);
  CHECK(ictl(fd, SNDCTL_DSP_CHANNELS, channels) == channels);
  CHECK(ictl(fd, SNDCTL_DSP_SPEED, rate) == rate);
  if (frag) ictl(fd, SNDCTL_DSP_SETFRAGMENT, frag);
}

/** Fills `buf` with `frames` frames of the sine, from frame `at`. */
static void fill(u8 *buf, i64 at, int frames, int rate, int channels, int bits, int hz) {
  for (int i = 0; i < frames; i++) {
    double s = 0.5 * sine(2 * 3.141592653589793 * hz * (double)(at + i) / rate);
    for (int c = 0; c < channels; c++) {
      if (bits == 8) *buf++ = (u8)(128 + (int)(s * 127));
      else {
        i16 v = (i16)(s * 32767);
        *buf++ = (u8)v;
        *buf++ = (u8)(v >> 8);
      }
    }
  }
}

static u8 block[4096];

static int probe(void) {
  int fd = (int)sys_open(DEV, O_RDONLY | O_NONBLOCK, 0);
  print("open-rdonly %d\n", fd < 0 ? fd : 0);
  if (fd >= 0) sys_close(fd);
  fd = (int)sys_open(DEV, O_RDWR, 0);
  print("open-rdwr %d\n", fd < 0 ? fd : 0);
  if (fd >= 0) {
    u8 b[4];
    print("read-rdwr %d\n", (int)sys_read(fd, b, 4));
    sys_close(fd);
  }
  fd = open_dsp(O_WRONLY | O_NONBLOCK);
  struct kstat st;
  CHECK(sys_fstat(fd, &st) == 0);
  print("chr %d rdev %x\n", (st.mode & S_IFMT) == S_IFCHR, (unsigned)st.rdev);
  print("defaults %d %d %d\n", ictl(fd, SOUND_PCM_READ_RATE, 0), ictl(fd, SOUND_PCM_READ_CHANNELS, 0), ictl(fd, SOUND_PCM_READ_BITS, 0));
  print("getfmts %x\n", ictl(fd, SNDCTL_DSP_GETFMTS, 0));
  print("setfmt-s16le %x\n", ictl(fd, SNDCTL_DSP_SETFMT, AFMT_S16_LE));
  print("setfmt-s16be %x\n", ictl(fd, SNDCTL_DSP_SETFMT, AFMT_S16_BE));
  print("setfmt-query %x\n", ictl(fd, SNDCTL_DSP_SETFMT, 0));
  print("channels-6 %d\n", ictl(fd, SNDCTL_DSP_CHANNELS, 6));
  print("stereo-0 %d channels %d\n", ictl(fd, SNDCTL_DSP_STEREO, 0), ictl(fd, SOUND_PCM_READ_CHANNELS, 0));
  print("stereo-1 %d\n", ictl(fd, SNDCTL_DSP_STEREO, 1));
  print("speed-3000 %d\n", ictl(fd, SNDCTL_DSP_SPEED, 3000));
  print("speed-200000 %d\n", ictl(fd, SNDCTL_DSP_SPEED, 200000));
  print("speed-44100 %d\n", ictl(fd, SNDCTL_DSP_SPEED, 44100));
  print("setfragment %d\n", ictl(fd, SNDCTL_DSP_SETFRAGMENT, 0x0004000c) >= 0);
  print("getblksize %d\n", ictl(fd, SNDCTL_DSP_GETBLKSIZE, 0));
  struct buf_info bi;
  CHECK(sys_ioctl(fd, SNDCTL_DSP_GETOSPACE, &bi) == 0);
  print("getospace %d %d %d %d\n", bi.fragments, bi.fragstotal, bi.fragsize, bi.bytes);
  print("getcaps %x\n", ictl(fd, SNDCTL_DSP_GETCAPS, 0));
  print("gettrigger %d\n", ictl(fd, SNDCTL_DSP_GETTRIGGER, 0));
  print("settrigger %d\n", (int)sys_ioctl(fd, SNDCTL_DSP_SETTRIGGER, &(int){PCM_ENABLE_OUTPUT}));
  print("getodelay %d\n", ictl(fd, SNDCTL_DSP_GETODELAY, 0));
  struct count_info ci;
  print("getoptr %d", (int)sys_ioctl(fd, SNDCTL_DSP_GETOPTR, &ci));
  print(" %d %d %d\n", ci.bytes, ci.blocks, ci.ptr);
  print("getispace %d\n", (int)sys_ioctl(fd, SNDCTL_DSP_GETISPACE, &bi));
  print("getiptr %d\n", (int)sys_ioctl(fd, SNDCTL_DSP_GETIPTR, &ci));
  print("setduplex %d\n", (int)sys_ioctl(fd, SNDCTL_DSP_SETDUPLEX, 0));
  print("post %d\n", (int)sys_ioctl(fd, SNDCTL_DSP_POST, 0));
  print("unknown %d\n", (int)sys_ioctl(fd, OSS(3, 0x40, 4), &(int){0}));
  // Fills the buffer without blocking, then it is not writable until a fragment has played.
  i64 n = 0, r;
  memset(block, 0, sizeof block);
  while ((r = sys_write(fd, block, sizeof block)) > 0) n += r;
  // At least the buffer: it plays meanwhile.
  print("filled %d eagain %d\n", n >= bi.bytes, r == -EAGAIN);
  CHECK(sys_ioctl(fd, SNDCTL_DSP_GETOSPACE, &bi) == 0);
  print("full %d\n", bi.bytes < bi.fragsize);
  struct kpollfd p = {fd, POLLOUT, 0};
  i64 t0 = now_us();
  r = sys_poll(&p, 1, 2000);
  i64 waited = now_us() - t0;
  // A fragment of 4096 bytes at 44100 Hz, 2 channels of 16 bits: 23 ms (with room for a loaded machine).
  print("poll %d revents %x waited-ms-under-2000 %d\n", (int)r, p.revents, waited < 2000000);
  print("reset %d", (int)sys_ioctl(fd, SNDCTL_DSP_RESET, 0));
  print(" odelay-after %d\n", ictl(fd, SNDCTL_DSP_GETODELAY, 0));
  print("nonblock %d\n", (int)sys_ioctl(fd, SNDCTL_DSP_NONBLOCK, 0));
  sys_close(fd);
  return 0;
}

static int tone(int rate, int channels, int bits, int hz, int ms, int nonblock, int frag) {
  int fd = open_dsp(O_WRONLY | (nonblock ? O_NONBLOCK : 0));
  setup(fd, rate, channels, bits, frag);
  int fb = channels * (bits / 8);
  i64 total = (i64)rate * ms / 1000 * fb, done = 0, frame = 0;
  i64 writes = 0, eagain = 0, us = 0, max = 0, t0 = now_us();
  int odelay = 0;
  i64 odelays = 0, blocks = 0;
  while (done < total) {
    int len = (int)(total - done < (i64)sizeof block ? total - done : (i64)sizeof block);
    len -= len % fb;
    fill(block, frame, len / fb, rate, channels, bits, hz);
    int off = 0;
    while (off < len) {
      i64 a = now_us();
      i64 r = sys_write(fd, block + off, len - off);
      i64 d = now_us() - a;
      if (r == -EAGAIN) {
        eagain++;
        struct kpollfd p = {fd, POLLOUT, 0};
        sys_poll(&p, 1, 1000);
        continue;
      }
      CHECK(r > 0);
      writes++;
      us += d;
      if (d > max) max = d;
      off += (int)r;
    }
    done += len;
    frame += len / fb;
    odelay = ictl(fd, SNDCTL_DSP_GETODELAY, 0);
    odelays += odelay;
    blocks++;
  }
  i64 elapsed = now_us() - t0;
  print("tone %l bytes in %l ms, writes %l, eagain %l, write us avg %l max %l, odelay %d avg %l\n", done, elapsed / 1000, writes, eagain,
        writes ? us / writes : 0, max, odelay, blocks ? odelays / blocks : 0);
  sys_close(fd);
  return 0;
}

static int hold(int rate) {
  int fd = open_dsp(O_WRONLY);
  setup(fd, rate, 2, 16, 0);
  i64 frame = 0, written = 0;
  int said = 0;
  for (;;) {
    fill(block, frame, sizeof block / 4, rate, 2, 16, 440);
    CHECK(sys_write(fd, block, sizeof block) == sizeof block);
    frame += sizeof block / 4;
    written += sizeof block;
    if (!said && written >= (i64)rate * 4 * 3 / 10) {
      print("holding\n");
      said = 1;
    }
  }
}

static int delay(int rate) {
  int fd = open_dsp(O_WRONLY);
  setup(fd, rate, 2, 16, 0);
  memset(block, 0, sizeof block);
  i64 bytes = (i64)rate * 4 / 5, done = 0;
  while (done < bytes) {
    i64 n = bytes - done < (i64)sizeof block ? bytes - done : (i64)sizeof block;
    CHECK(sys_write(fd, block, n) == n);
    done += n;
  }
  for (int i = 0; i < 5; i++) {
    struct count_info ci;
    CHECK(sys_ioctl(fd, SNDCTL_DSP_GETOPTR, &ci) == 0);
    print("t %d odelay %d played %d\n", i * 50, ictl(fd, SNDCTL_DSP_GETODELAY, 0), ci.bytes);
    sleep_ms(50);
  }
  sys_close(fd);
  return 0;
}

static int gap(int rate) {
  int fd = open_dsp(O_WRONLY);
  setup(fd, rate, 2, 16, 0);
  for (int part = 0; part < 2; part++) {
    i64 frames = (i64)rate * 3 / 10;
    for (i64 at = 0; at < frames; at += sizeof block / 4) {
      int n = (int)(frames - at < (i64)sizeof block / 4 ? frames - at : (i64)sizeof block / 4);
      fill(block, at, n, rate, 2, 16, 440);
      CHECK(sys_write(fd, block, n * 4) == n * 4);
    }
    if (!part) sleep_ms(500);
  }
  sys_close(fd);
  print("gap done\n");
  return 0;
}

static int busy(int n) {
  int opened = 0, last = 0;
  for (int i = 0; i < n; i++) {
    int fd = (int)sys_open(DEV, O_WRONLY, 0);
    if (fd < 0) {
      last = fd;
      break;
    }
    opened++;
  }
  print("opened %d last %d\n", opened, last);
  return 0;
}

static int sync_(int rate) {
  int fd = open_dsp(O_WRONLY);
  setup(fd, rate, 2, 16, 0);
  memset(block, 0, sizeof block);
  i64 bytes = (i64)rate * 4 * 3 / 10, done = 0;
  while (done < bytes) {
    i64 n = bytes - done < (i64)sizeof block ? bytes - done : (i64)sizeof block;
    CHECK(sys_write(fd, block, n) == n);
    done += n;
  }
  i64 t0 = now_us();
  CHECK(sys_ioctl(fd, SNDCTL_DSP_SYNC, 0) == 0);
  print("sync %l ms odelay %d\n", (now_us() - t0) / 1000, ictl(fd, SNDCTL_DSP_GETODELAY, 0));
  sys_close(fd);
  return 0;
}

static i64 now_ns(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000000000 + ts.nsec;
}

/** The median of `n` values (sorts them). */
static i64 median(i64 *v, int n) {
  for (int i = 1; i < n; i++)
    for (int j = i; j > 0 && v[j - 1] > v[j]; j--) {
      i64 t = v[j];
      v[j] = v[j - 1];
      v[j - 1] = t;
    }
  return v[n / 2];
}

enum { ROUNDS = 15 };
static u8 drained[65536];

/**
 * The median over ROUNDS rounds of the ns a write of `size` bytes to `fd` takes, `n` writes a round: timed as a whole
 * (the clock may be coarse), a pipe drained from `drain` between rounds (-1: none).
 */
static i64 write_ns(int fd, int size, int n, int drain) {
  i64 v[ROUNDS];
  for (int r = 0; r < ROUNDS; r++) {
    i64 a = now_ns();
    for (int i = 0; i < n; i++) CHECK(sys_write(fd, block, size) == size);
    v[r] = (now_ns() - a) / n;
    for (i64 left = drain < 0 ? 0 : (i64)size * n; left > 0;) left -= sys_read(drain, drained, sizeof drained);
  }
  return median(v, ROUNDS);
}

/** The same for 4096 bytes to /dev/dsp, at most 200 a round: its 1 MiB buffer is emptied (RESET) before each round. */
static i64 dsp_write_ns(int fd, int n) {
  int batch = n < 200 ? n : 200;
  i64 v[ROUNDS];
  for (int r = 0; r < ROUNDS; r++) {
    CHECK(sys_ioctl(fd, SNDCTL_DSP_RESET, 0) == 0);
    i64 a = now_ns();
    for (int i = 0; i < batch; i++) CHECK(sys_write(fd, block, sizeof block) == sizeof block);
    v[r] = (now_ns() - a) / batch;
  }
  return median(v, ROUNDS);
}

static int bench(int n) {
  int each = n / ROUNDS > 0 ? n / ROUNDS : 1;
  memset(block, 0, sizeof block);
  int null = (int)sys_open("/dev/null", O_WRONLY, 0);
  CHECK(null >= 0);
  int fds[2];
  CHECK(sys_pipe(fds) == 0);
  // A round's writes to the pipe fit in it (64 KiB).
  int piped = each < 1000 ? each : 1000;
  write_ns(null, 64, each, -1);
  i64 one = write_ns(null, 1, each, -1), small = write_ns(null, 64, each, -1), page = write_ns(null, 4096, each, -1);
  i64 pipe = write_ns(fds[1], 64, piped, fds[0]);
  print("bench /dev/null 1 B %l ns, 64 B %l ns, 4096 B %l ns; pipe 64 B %l ns", one, small, page, pipe);
  // 256 fragments of 4096 bytes. No /dev/dsp here (no sound): no number for it.
  int fd = (int)sys_open(DEV, O_WRONLY, 0);
  if (fd >= 0) {
    setup(fd, 48000, 2, 16, 0x0100000c);
    print("; /dev/dsp 4096 B %l ns\n", dsp_write_ns(fd, each));
    sys_close(fd);
  } else print("; /dev/dsp -\n");
  sys_close(null);
  return 0;
}

int app_main(int argc, char **argv) {
  const char *cmd = argc > 1 ? argv[1] : "";
  if (!strcmp(cmd, "probe")) return probe();
  if (!strcmp(cmd, "tone") && argc >= 7) {
    int nonblock = 0, frag = 0;
    for (int i = 7; i < argc; i++) {
      if (!strcmp(argv[i], "nonblock")) nonblock = 1;
      else if (argv[i][0] == 'f' && argv[i][4] == '=') frag = atoi(argv[i] + 5);
    }
    return tone(atoi(argv[2]), atoi(argv[3]), atoi(argv[4]), atoi(argv[5]), atoi(argv[6]), nonblock, frag);
  }
  if (!strcmp(cmd, "hold") && argc == 3) return hold(atoi(argv[2]));
  if (!strcmp(cmd, "delay") && argc == 3) return delay(atoi(argv[2]));
  if (!strcmp(cmd, "busy") && argc == 3) return busy(atoi(argv[2]));
  if (!strcmp(cmd, "sync") && argc == 3) return sync_(atoi(argv[2]));
  if (!strcmp(cmd, "bench") && argc == 3) return bench(atoi(argv[2]));
  if (!strcmp(cmd, "gap") && argc == 3) return gap(atoi(argv[2]));
  eprint("usage: dsp probe|tone|hold|delay|busy|sync|bench|gap ...\n");
  return 64;
}
