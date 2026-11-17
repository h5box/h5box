// /dev/webcodecs (src/kernel/webcodecs.ts) from a program, without FFmpeg.
//
//   codec query <kind 1-4> <config text>        exit 0 if supported, 3 if not, 2 without the device
//   codec video <codec> <w> <h> <frames> [config...]
//        encodes a synthetic moving picture, decodes it back, prints frames,
//        bytes, encode and decode frames per second and the PSNR
//   codec audio <codec> <rate> <channels> <seconds>
//        the same for a two-tone sine: packets, samples, speed, level
//   codec protocol <codec> [slow]  the protocol's rules and errors (slow: a codec that takes its time)
//   codec concurrent <codec> <n>   n processes, each with an encoder and a decoder at once
//   codec hold <codec> [copy]      opens sessions, prints "holding", then waits in WC_IOC_RECV
//                                  for ever (copy: inside the copy of a decoded frame)
//   codec latency <codec> <w> <h> <frames>
//        syscall latency of another process, idle and while this one encodes and decodes
//        (codec "write": while it writes the same pictures to /dev/null instead)
#include "wali.h"
#include "h5box-webcodecs.h"

#define EBADMSG 74

_Static_assert(sizeof(struct wc_config) == 32, "wc_config layout");
_Static_assert(sizeof(struct wc_buffer) == 224, "wc_buffer layout");
_Static_assert(sizeof(struct wc_status) == 288, "wc_status layout");

static int atoi(const char *s) {
  int neg = *s == '-', v = 0;
  if (neg) s++;
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return neg ? -v : v;
}

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

// --- a little text --------------------------------------------------------------------

struct text {
  char s[512];
  int n;
};
static void put(struct text *t, const char *s) {
  while (*s && t->n < (int)sizeof t->s - 1) t->s[t->n++] = *s++;
  t->s[t->n] = 0;
}
static void put_num(struct text *t, i64 v) {
  char tmp[24];
  int n = 0, neg = v < 0;
  u64 u = neg ? (u64)-v : (u64)v;
  do tmp[n++] = (char)('0' + u % 10);
  while (u /= 10);
  if (neg) put(t, "-");
  char one[2] = {0, 0};
  while (n) {
    one[0] = tmp[--n];
    put(t, one);
  }
}
/** "x.y" with one decimal. */
static void put_dec(struct text *t, double v) {
  i64 tenths = (i64)(v * 10 + (v < 0 ? -0.5 : 0.5));
  if (tenths < 0) {
    put(t, "-");
    tenths = -tenths;
  }
  put_num(t, tenths / 10);
  put(t, ".");
  put_num(t, tenths % 10);
}

// --- arithmetic without libm ------------------------------------------------------------

static double ln(double x) {
  int e = 0;
  while (x >= 2) x /= 2, e++;
  while (x < 1) x *= 2, e--;
  double t = (x - 1) / (x + 1), t2 = t * t, sum = 0, term = t;
  for (int k = 1; k < 40; k += 2, term *= t2) sum += term / k;
  return 2 * sum + e * 0.6931471805599453;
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
static double psnr(double mse) { return mse <= 0 ? 99 : 10 * ln(255.0 * 255.0 / mse) / ln(10); }

// --- the device -----------------------------------------------------------------------

static i64 configure(int fd, u32 kind, const char *text, const void *desc, u32 desc_len, u32 flags) {
  struct wc_config c;
  memset(&c, 0, sizeof c);
  c.kind = kind;
  c.flags = flags;
  c.text = WC_PTR(text);
  c.text_len = (u32)strlen(text);
  c.description = WC_PTR(desc);
  c.description_len = desc_len;
  return sys_ioctl(fd, (int)WC_IOC_CONFIGURE, &c);
}
static i64 send(int fd, struct wc_buffer *b) { return sys_ioctl(fd, (int)WC_IOC_SEND, b); }
static i64 recv(int fd, struct wc_buffer *b) { return sys_ioctl(fd, (int)WC_IOC_RECV, b); }
static i64 status(int fd, struct wc_status *s, void *desc, u32 room) {
  memset(s, 0, sizeof *s);
  s->description = WC_PTR(desc);
  s->description_size = room;
  return sys_ioctl(fd, (int)WC_IOC_STATUS, s);
}
static int open_device(void) {
  int fd = (int)sys_open(WC_DEVICE, O_RDWR, 0);
  if (fd < 0) {
    eprint("codec: %s: errno %d\n", WC_DEVICE, -fd);
    exit(2);
  }
  return fd;
}
static void wait_for(int fd, int events) {
  struct kpollfd p = {fd, (i16)events, 0};
  i64 r = sys_poll(&p, 1, 30000);
  if (r != 1) {
    struct wc_status s;
    status(fd, &s, NULL, 0);
    eprint("codec: poll %l, state %u, in %u, out %u, error %s\n", r, s.state, s.in_queue, s.out_queue, s.error);
    exit(4);
  }
}
static void fail_status(int fd, const char *what, i64 r) {
  struct wc_status s;
  status(fd, &s, NULL, 0);
  eprint("codec: %s: errno %d (%s)\n", what, (int)-r, s.error);
  exit(4);
}

// --- pictures and their planes ------------------------------------------------------------

static int tri(int v, int period) {
  v %= period;
  if (v < 0) v += period;
  return v < period / 2 ? v : period - 1 - v;
}

/** A smooth moving gradient with a bright box going across. */
static void picture(u8 *buf, int w, int h, int t) {
  int cw = (w + 1) / 2, ch = (h + 1) / 2;
  u8 *u = buf + w * h, *v = u + cw * ch;
  for (int y = 0; y < h; y++)
    for (int x = 0; x < w; x++) buf[y * w + x] = (u8)(16 + tri(x + 2 * y + 3 * t, 440));
  int bx = w > 64 ? (t * 7) % (w - 32) : 0, by = h > 64 ? (t * 5) % (h - 32) : 0;
  for (int y = by; y < by + 32 && y < h; y++)
    for (int x = bx; x < bx + 32 && x < w; x++) buf[y * w + x] = 235;
  for (int y = 0; y < ch; y++)
    for (int x = 0; x < cw; x++) {
      u[y * cw + x] = (u8)(96 + tri(x + t, 128) / 2);
      v[y * cw + x] = (u8)(96 + tri(y + 2 * t, 128) / 2);
    }
}

/** The planes of a tightly packed I420 picture at buf. */
static void i420_planes(struct wc_buffer *b, u8 *buf, int w, int h) {
  int cw = (w + 1) / 2, ch = (h + 1) / 2;
  b->nplanes = 3;
  b->planes[0] = (struct wc_plane){WC_PTR(buf), (u32)w, (u32)(w * h)};
  b->planes[1] = (struct wc_plane){WC_PTR(buf + w * h), (u32)cw, (u32)(cw * ch)};
  b->planes[2] = (struct wc_plane){WC_PTR(buf + w * h + cw * ch), (u32)cw, (u32)(cw * ch)};
}

/** Bytes a decoded picture may take in the formats this program reads: 4 per pixel. */
#define PICTURE_BYTES(w, h) ((usize)(w) * (usize)(h) * 4 + 64)

/** Where a decoded picture of format fmt goes in buf: I420, NV12, or one of the RGB formats. */
static int output_planes(struct wc_buffer *b, u32 fmt, u8 *buf, int w, int h) {
  int cw = (w + 1) / 2, ch = (h + 1) / 2;
  if (fmt == WC_FMT_I420) {
    i420_planes(b, buf, w, h);
    return 1;
  }
  if (fmt == WC_FMT_NV12) {
    b->nplanes = 2;
    b->planes[0] = (struct wc_plane){WC_PTR(buf), (u32)w, (u32)(w * h)};
    b->planes[1] = (struct wc_plane){WC_PTR(buf + w * h), (u32)(2 * cw), (u32)(2 * cw * ch)};
    return 1;
  }
  if (fmt >= WC_FMT_RGBA && fmt <= WC_FMT_BGRX) {
    b->nplanes = 1;
    b->planes[0] = (struct wc_plane){WC_PTR(buf), (u32)(4 * w), (u32)(4 * w * h)};
    return 1;
  }
  return 0;
}

/**
 * The luma of a decoded picture: its Y plane, or (a browser that hands out
 * RGB pictures) Y computed back with the picture's matrix and range.
 */
static const u8 *luma(const struct wc_buffer *b, const u8 *pic, u8 *y, int w, int h) {
  if (b->format == WC_FMT_I420 || b->format == WC_FMT_NV12) return pic;
  double kr = 0.2126, kb = 0.0722; // BT.709, and what an unspecified matrix gets
  if (b->matrix == 5 || b->matrix == 6) kr = 0.299, kb = 0.114;
  double kg = 1 - kr - kb, scale = b->range == 2 ? 1 : 219.0 / 255, off = b->range == 2 ? 0 : 16;
  int bgr = b->format == WC_FMT_BGRA || b->format == WC_FMT_BGRX;
  for (int i = 0; i < w * h; i++) {
    const u8 *p = pic + 4 * i;
    double r = p[bgr ? 2 : 0], g = p[1], bl = p[bgr ? 0 : 2];
    y[i] = (u8)(off + scale * (kr * r + kg * g + kb * bl) + 0.5);
  }
  return y;
}

/** Mean squared error of two w x h luma planes, rows `stride` apart in b. */
static double mse_y(const u8 *a, const u8 *b, int stride, int w, int h) {
  double se = 0;
  for (int y = 0; y < h; y++)
    for (int x = 0; x < w; x++) {
      int d = a[y * w + x] - b[y * stride + x];
      se += d * d;
    }
  return se / (w * h);
}

// --- video: encode, then decode ------------------------------------------------------------

#define SOURCES 8
#define FRAME_US 33333

struct packet {
  u8 *data;
  u32 size, key;
  i64 ts;
};

/** Packets kept in memory: regions of 16 MiB or more, a new one when the next packet does not fit. */
struct store {
  u8 *cur;
  u32 left;
  u32 total;
};
static void store_room(struct store *s, u32 need) {
  if (s->left >= need) return;
  u32 size = need > (16u << 20) ? need : (16u << 20);
  s->cur = alloc(size);
  s->left = size;
}
/** Where WC_IOC_RECV puts the next packet; a packet that did not fit (ENOSPC) gets a new region. */
static void store_plane(struct store *s, struct wc_buffer *b) {
  b->nplanes = 1;
  b->planes[0] = (struct wc_plane){WC_PTR(s->cur), 0, s->left};
}
static struct packet store_take(struct store *s, struct wc_buffer *b) {
  struct packet p = {s->cur, b->size, b->flags & WC_KEY, b->timestamp};
  s->cur += b->size;
  s->left -= b->size;
  s->total += b->size;
  return p;
}

struct clip {
  int w, h, n;
  u8 *src[SOURCES];
  struct store store;
  struct packet *packets;
  int npackets;
  char codec[64];
  u8 desc[512];
  u32 desc_len;
  i64 encode_us, decode_us;
  int decoded;
  double psnr;
};

/** Sources are made at the coded size, the picture size rounded up to even: some browsers refuse odd 4:2:0 frames. */
#define EVEN(n) (((n) + 1) & ~1)

static void make_sources(struct clip *c) {
  for (int i = 0; i < SOURCES; i++) {
    c->src[i] = alloc((usize)(EVEN(c->w) * EVEN(c->h) * 3 / 2 + 64));
    picture(c->src[i], EVEN(c->w), EVEN(c->h), i * 4);
  }
}

/** Encodes the clip's n frames, keeping inputs and outputs moving with poll(). */
static void encode(struct clip *c, const char *codec, const char *extra) {
  int fd = open_device();
  struct text cfg = {{0}, 0};
  put(&cfg, "codec=");
  put(&cfg, codec);
  put(&cfg, " width=");
  put_num(&cfg, c->w);
  put(&cfg, " height=");
  put_num(&cfg, c->h);
  put(&cfg, " framerate=30 bitrate=");
  put_num(&cfg, c->w * c->h >= 1920 * 1080 ? 4000000 : c->w * c->h >= 1280 * 720 ? 2000000 : 500000);
  put(&cfg, " ");
  put(&cfg, extra);
  i64 r = configure(fd, WC_VIDEO_ENCODER, cfg.s, NULL, 0, 0);
  if (r == -EOPNOTSUPP) {
    print("video %s %dx%d: not supported\n", codec, c->w, c->h);
    exit(3);
  }
  if (r) fail_status(fd, "configure encoder", r);
  int sent = 0;
  i64 t0 = now_us();
  for (;;) {
    struct wc_buffer out;
    memset(&out, 0, sizeof out);
    store_plane(&c->store, &out);
    r = recv(fd, &out);
    if (r == -ENOSPC) {
      store_room(&c->store, out.size);
      store_plane(&c->store, &out);
      r = recv(fd, &out);
    }
    if (r == 0) {
      if (out.type == WC_EOS) break;
      CHECK(out.type == WC_PACKET && c->npackets < c->n);
      c->packets[c->npackets++] = store_take(&c->store, &out);
      continue;
    }
    if (r != -EAGAIN) fail_status(fd, "receive packet", r);
    if (sent < c->n) {
      struct wc_buffer in;
      memset(&in, 0, sizeof in);
      in.timestamp = (i64)sent * FRAME_US;
      in.duration = FRAME_US;
      in.flags = sent % 60 == 0 ? WC_KEY : 0;
      in.format = WC_FMT_I420;
      i420_planes(&in, c->src[sent % SOURCES], EVEN(c->w), EVEN(c->h));
      in.width = (u32)c->w;
      in.height = (u32)c->h;
      in.coded_width = (u32)EVEN(c->w);
      in.coded_height = (u32)EVEN(c->h);
      in.quantizer = -1;
      r = send(fd, &in);
      if (r == 0) {
        // A codec that failed meanwhile says so here too (the error is asynchronous): reported, not asserted.
        if (++sent == c->n && (r = sys_ioctl(fd, WC_IOC_FLUSH, NULL)) != 0) fail_status(fd, "flush", r);
        continue;
      }
      if (r != -EAGAIN) fail_status(fd, "send frame", r);
    }
    wait_for(fd, sent < c->n ? POLLIN | POLLOUT : POLLIN);
  }
  c->encode_us = now_us() - t0;
  struct wc_status s;
  CHECK(status(fd, &s, c->desc, sizeof c->desc) == 0);
  memcpy(c->codec, s.codec, sizeof c->codec);
  c->desc_len = s.description_size;
  CHECK(c->desc_len <= sizeof c->desc);
  sys_close(fd);
}

/** Decodes the packets back, checking order and timestamps and measuring the PSNR of every 10th picture. */
static void decode(struct clip *c) {
  int fd = open_device();
  struct text cfg = {{0}, 0};
  put(&cfg, "codec=");
  put(&cfg, c->codec);
  put(&cfg, " codedWidth=");
  put_num(&cfg, c->w);
  put(&cfg, " codedHeight=");
  put_num(&cfg, c->h);
  i64 r = configure(fd, WC_VIDEO_DECODER, cfg.s, c->desc, c->desc_len, 0);
  if (r) fail_status(fd, "configure decoder", r);
  u8 *pic = alloc(PICTURE_BYTES(c->w, c->h)), *y = alloc((usize)(c->w * c->h));
  int sent = 0;
  double se = 0, measuring = 0;
  int measured = 0;
  i64 t0 = now_us();
  for (;;) {
    struct wc_buffer out;
    memset(&out, 0, sizeof out);
    i420_planes(&out, pic, c->w, c->h);
    r = recv(fd, &out);
    if (r == -ENOSPC && output_planes(&out, out.format, pic, (int)out.width, (int)out.height)) r = recv(fd, &out);
    if (r == 0) {
      if (out.type == WC_EOS) break;
      CHECK(out.type == WC_VIDEO);
      if ((int)out.width != c->w || (int)out.height != c->h) {
        eprint("codec: decoded %ux%u (format %u), expected %dx%d\n", out.width, out.height, out.format, c->w, c->h);
        exit(5);
      }
      int i = c->decoded++;
      // Pictures come out in presentation order, with the timestamps they went in with.
      CHECK(out.timestamp == (i64)i * FRAME_US);
      if (i % 10 == 0) {
        i64 m0 = now_us();
        se += mse_y(luma(&out, pic, y, c->w, c->h), c->src[i % SOURCES], EVEN(c->w), c->w, c->h);
        measured++;
        measuring += (double)(now_us() - m0);
      }
      continue;
    }
    if (r == -ENOSPC) {
      eprint("codec: decoded picture in format %u, which this program does not read\n", out.format);
      exit(5);
    }
    if (r != -EAGAIN) fail_status(fd, "receive picture", r);
    if (sent < c->npackets) {
      struct packet *p = &c->packets[sent];
      struct wc_buffer in;
      memset(&in, 0, sizeof in);
      in.timestamp = p->ts;
      in.duration = FRAME_US;
      in.flags = p->key ? WC_KEY : 0;
      in.nplanes = 1;
      in.planes[0] = (struct wc_plane){WC_PTR(p->data), 0, p->size};
      r = send(fd, &in);
      if (r == 0) {
        if (++sent == c->npackets && (r = sys_ioctl(fd, WC_IOC_FLUSH, NULL)) != 0) fail_status(fd, "flush", r);
        continue;
      }
      if (r != -EAGAIN) fail_status(fd, "send packet", r);
    }
    wait_for(fd, sent < c->npackets ? POLLIN | POLLOUT : POLLIN);
  }
  c->decode_us = now_us() - t0 - (i64)measuring;
  c->psnr = measured ? psnr(se / measured) : 0;
  sys_close(fd);
}

static void clip_init(struct clip *c, int w, int h, int n) {
  memset(c, 0, sizeof *c);
  c->w = w;
  c->h = h;
  c->n = n;
  make_sources(c);
  store_room(&c->store, 1);
  c->packets = alloc(sizeof(struct packet) * (usize)n);
}

static int video(const char *codec, int w, int h, int n, const char *extra) {
  struct clip c;
  clip_init(&c, w, h, n);
  encode(&c, codec, extra);
  decode(&c);
  struct text t = {{0}, 0};
  put(&t, "video ");
  put(&t, codec);
  put(&t, " ");
  put_num(&t, w);
  put(&t, "x");
  put_num(&t, h);
  put(&t, ": ");
  put_num(&t, c.npackets);
  put(&t, " packets, ");
  put_num(&t, c.decoded);
  put(&t, " frames, ");
  put_num(&t, c.store.total);
  put(&t, " bytes, encode ");
  put_dec(&t, c.npackets * 1e6 / (double)c.encode_us);
  put(&t, " fps, decode ");
  put_dec(&t, c.decoded * 1e6 / (double)c.decode_us);
  put(&t, " fps, psnr ");
  put_dec(&t, c.psnr);
  put(&t, " dB\n");
  print("%s", t.s);
  return c.npackets == n && c.decoded == n ? 0 : 1;
}

// --- audio ---------------------------------------------------------------------------------

static int audio(const char *codec, int rate, int channels, int seconds) {
  int chunk = rate / 50, chunks = seconds * 50;
  float *pcm = alloc((usize)(chunk * channels) * sizeof(float));
  struct store store = {NULL, 0, 0};
  store_room(&store, 1);
  struct packet *packets = alloc(sizeof(struct packet) * (usize)(chunks + 64));
  int npackets = 0;
  double in_energy = 0, out_energy = 0;
  i64 in_samples = 0, out_samples = 0;

  int enc = open_device();
  struct text cfg = {{0}, 0};
  put(&cfg, "codec=");
  put(&cfg, codec);
  put(&cfg, " sampleRate=");
  put_num(&cfg, rate);
  put(&cfg, " numberOfChannels=");
  put_num(&cfg, channels);
  put(&cfg, " bitrate=128000");
  i64 r = configure(enc, WC_AUDIO_ENCODER, cfg.s, NULL, 0, 0);
  if (r == -EOPNOTSUPP) {
    print("audio %s: not supported\n", codec);
    return 3;
  }
  if (r) fail_status(enc, "configure audio encoder", r);
  int sent = 0;
  i64 t0 = now_us();
  for (;;) {
    struct wc_buffer out;
    memset(&out, 0, sizeof out);
    store_plane(&store, &out);
    r = recv(enc, &out);
    if (r == -ENOSPC) {
      store_room(&store, out.size);
      store_plane(&store, &out);
      r = recv(enc, &out);
    }
    if (r == 0) {
      if (out.type == WC_EOS) break;
      CHECK(npackets < chunks + 64);
      packets[npackets++] = store_take(&store, &out);
      continue;
    }
    if (r != -EAGAIN) fail_status(enc, "receive audio packet", r);
    if (sent < chunks) {
      double energy = 0;
      for (int ch = 0; ch < channels; ch++)
        for (int i = 0; i < chunk; i++) {
          double t = (double)(sent * chunk + i) / rate;
          float s = (float)(0.4 * sine(2 * 3.141592653589793 * (ch ? 660 : 440) * t));
          pcm[ch * chunk + i] = s;
          energy += (double)s * s;
        }
      struct wc_buffer in;
      memset(&in, 0, sizeof in);
      in.timestamp = (i64)sent * chunk * 1000000 / rate;
      in.format = WC_FMT_F32P;
      in.sample_rate = (u32)rate;
      in.channels = (u32)channels;
      in.frames = (u32)chunk;
      in.nplanes = (u32)channels;
      for (int ch = 0; ch < channels; ch++)
        in.planes[ch] = (struct wc_plane){WC_PTR(pcm + ch * chunk), 0, (u32)chunk * 4};
      r = send(enc, &in);
      if (r == 0) {
        in_samples += chunk;
        in_energy += energy;
        if (++sent == chunks && (r = sys_ioctl(enc, WC_IOC_FLUSH, NULL)) != 0) fail_status(enc, "flush", r);
        continue;
      }
      if (r != -EAGAIN) fail_status(enc, "send audio", r);
    }
    wait_for(enc, sent < chunks ? POLLIN | POLLOUT : POLLIN);
  }
  i64 encode_us = now_us() - t0;
  struct wc_status s;
  u8 desc[512];
  CHECK(status(enc, &s, desc, sizeof desc) == 0);
  sys_close(enc);

  int dec = open_device();
  struct text dcfg = {{0}, 0};
  put(&dcfg, "codec=");
  put(&dcfg, s.codec[0] ? s.codec : codec);
  put(&dcfg, " sampleRate=");
  put_num(&dcfg, rate);
  put(&dcfg, " numberOfChannels=");
  put_num(&dcfg, channels);
  r = configure(dec, WC_AUDIO_DECODER, dcfg.s, desc, s.description_size <= sizeof desc ? s.description_size : 0, 0);
  if (r) fail_status(dec, "configure audio decoder", r);
  float *got = alloc(sizeof(float) * 8192 * (usize)channels);
  sent = 0;
  t0 = now_us();
  for (;;) {
    struct wc_buffer out;
    memset(&out, 0, sizeof out);
    r = recv(dec, &out); // describe it first: how many samples
    if (r == 0 && out.type == WC_AUDIO) {
      CHECK(out.frames <= 8192 && (int)out.channels == channels);
      out.format = WC_FMT_F32P;
      out.nplanes = out.channels;
      for (u32 ch = 0; ch < out.channels; ch++)
        out.planes[ch] = (struct wc_plane){WC_PTR(got + ch * out.frames), 0, out.frames * 4};
      CHECK(recv(dec, &out) == 0);
      for (u32 i = 0; i < out.frames * out.channels; i++) out_energy += (double)got[i] * got[i];
      out_samples += out.frames;
      continue;
    }
    if (r == 0 && out.type == WC_EOS) break;
    if (r != -EAGAIN) fail_status(dec, "receive audio", r);
    if (sent < npackets) {
      struct wc_buffer in;
      memset(&in, 0, sizeof in);
      in.timestamp = packets[sent].ts;
      in.flags = WC_KEY;
      in.nplanes = 1;
      in.planes[0] = (struct wc_plane){WC_PTR(packets[sent].data), 0, packets[sent].size};
      r = send(dec, &in);
      if (r == 0) {
        if (++sent == npackets && (r = sys_ioctl(dec, WC_IOC_FLUSH, NULL)) != 0) fail_status(dec, "flush", r);
        continue;
      }
      if (r != -EAGAIN) fail_status(dec, "send audio packet", r);
    }
    wait_for(dec, sent < npackets ? POLLIN | POLLOUT : POLLIN);
  }
  i64 decode_us = now_us() - t0;
  sys_close(dec);
  struct text t = {{0}, 0};
  put(&t, "audio ");
  put(&t, codec);
  put(&t, ": ");
  put_num(&t, npackets);
  put(&t, " packets, ");
  put_num(&t, store.total);
  put(&t, " bytes, ");
  put_num(&t, in_samples);
  put(&t, " samples in, ");
  put_num(&t, out_samples);
  put(&t, " out, encode ");
  put_dec(&t, seconds * 1e6 / (double)encode_us);
  put(&t, "x real time, decode ");
  put_dec(&t, seconds * 1e6 / (double)decode_us);
  put(&t, "x, level ");
  put_num(&t, (i64)(100 * out_energy / (in_energy > 0 ? in_energy : 1) + 0.5));
  put(&t, "%\n");
  print("%s", t.s);
  return npackets > 0 && out_samples > 0 ? 0 : 1;
}

// --- protocol -------------------------------------------------------------------------------

static int frame_in(struct wc_buffer *in, u8 *buf, int w, int h, i64 ts) {
  memset(in, 0, sizeof *in);
  in->timestamp = ts;
  in->format = WC_FMT_I420;
  in->width = (u32)w;
  in->height = (u32)h;
  in->quantizer = -1;
  in->timeout_ms = 0;
  i420_planes(in, buf, w, h);
  return 0;
}

/** Long enough for any codec here; a hang fails at its line instead. */
#define WAIT_MS 10000

static int protocol(const char *codec, int slow) {
  const int w = 64, h = 48;
  u8 *buf = alloc((usize)(w * h * 2));
  picture(buf, w, h, 1);
  int fd = open_device();
  struct wc_status s;
  struct wc_buffer b;
  CHECK(status(fd, &s, NULL, 0) == 0 && s.state == WC_STATE_NEW && s.kind == 0);
  // Not configured yet.
  memset(&b, 0, sizeof b);
  CHECK(recv(fd, &b) == -EINVAL);
  frame_in(&b, buf, w, h, 0);
  CHECK(send(fd, &b) == -EINVAL);
  CHECK(sys_ioctl(fd, WC_IOC_FLUSH, NULL) == -EINVAL);
  // Bad configurations.
  CHECK(configure(fd, 7, "codec=x", NULL, 0, 0) == -EINVAL);
  CHECK(configure(fd, WC_VIDEO_ENCODER, "codec=", NULL, 0, 0) == -EINVAL);
  CHECK(configure(fd, WC_VIDEO_ENCODER, "width=64", NULL, 0, 0) == -EINVAL);
  CHECK(configure(fd, WC_VIDEO_ENCODER, "codec=vp8 bogus=1", NULL, 0, 0) == -EINVAL);
  CHECK(configure(fd, WC_VIDEO_ENCODER, "codec=vp8 width=wide", NULL, 0, 0) == -EINVAL);
  CHECK(configure(fd, WC_VIDEO_ENCODER, "codec=no-such-codec width=64 height=48", NULL, 0, WC_CONFIG_QUERY) == -EOPNOTSUPP);
  CHECK(configure(fd, WC_VIDEO_ENCODER, "codec=no-such-codec width=64 height=48", NULL, 0, 0) == -EOPNOTSUPP);
  CHECK(status(fd, &s, NULL, 0) == 0 && s.state == WC_STATE_NEW);
  // A working encoder.
  struct text cfg = {{0}, 0};
  put(&cfg, "codec=");
  put(&cfg, codec);
  put(&cfg, " width=64 height=48 bitrate=200000 framerate=30 latencyMode=realtime");
  CHECK(configure(fd, WC_VIDEO_ENCODER, cfg.s, NULL, 0, WC_CONFIG_QUERY) == 0);
  CHECK(configure(fd, WC_VIDEO_ENCODER, cfg.s, NULL, 0, 0) == 0);
  CHECK(status(fd, &s, NULL, 0) == 0 && s.state == WC_STATE_CONFIGURED && s.kind == WC_VIDEO_ENCODER);
  CHECK(configure(fd, WC_VIDEO_DECODER, "codec=vp8", NULL, 0, 0) == -EINVAL); // a session keeps its kind
  struct kpollfd p = {fd, POLLIN | POLLOUT, 0};
  CHECK(sys_poll(&p, 1, 0) == 1 && p.revents == POLLOUT);
  // Nothing to receive: at once, after a timeout, and with O_NONBLOCK.
  memset(&b, 0, sizeof b);
  CHECK(recv(fd, &b) == -EAGAIN);
  b.timeout_ms = 30;
  i64 t0 = now_us();
  CHECK(recv(fd, &b) == -EAGAIN && now_us() - t0 >= 25000);
  int fl = (int)sys_fcntl(fd, F_GETFL, 0);
  CHECK(sys_fcntl(fd, F_SETFL, fl | O_NONBLOCK) == 0);
  b.timeout_ms = -1;
  CHECK(recv(fd, &b) == -EAGAIN);
  CHECK(sys_fcntl(fd, F_SETFL, fl) == 0);
  // Inputs the device refuses: outside the memory, too few planes, rows too short.
  frame_in(&b, buf, w, h, 0);
  b.planes[2].data = 0xfffffff0u;
  CHECK(send(fd, &b) == -EFAULT);
  frame_in(&b, buf, w, h, 0);
  b.nplanes = 2;
  CHECK(send(fd, &b) == -EINVAL);
  frame_in(&b, buf, w, h, 0);
  b.planes[0].stride = w - 1;
  CHECK(send(fd, &b) == -EINVAL);
  // Back-pressure: without receiving, sending stops by itself, once the two queues are full (8 + 8)
  // and the codec has what it works on at a time (Chromium's encodes up to five frames at once, which
  // are in neither queue: how many more than 16 go in depends on how fast they are sent).
  const i64 base = (i64)1 << 40;
  int sent = 0, refused = 0;
  // (an encoder that holds frames back, Firefox's H.264, would take them all: stop at 64)
  while (refused < 20 && sent < 64) {
    frame_in(&b, buf, w, h, base + sent * 1000 - 3000);
    if (sent == 0) b.flags = WC_KEY;
    i64 r = send(fd, &b);
    if (r == 0) {
      sent++;
      refused = 0;
      continue;
    }
    if (r != -EAGAIN) fail_status(fd, "send while full", r);
    refused++;
    p.events = POLLOUT;
    sys_poll(&p, 1, 20);
  }
  CHECK(sent >= 8 && sent < 64);
  p.events = POLLOUT;
  CHECK(sys_poll(&p, 1, 50) == 0); // full until something is received
  // Describe, refuse a short buffer, then take the first packet.
  memset(&b, 0, sizeof b);
  CHECK(recv(fd, &b) == 0 && b.type == WC_PACKET && b.size > 0);
  CHECK(b.timestamp == base - 3000 && (b.flags & WC_KEY) && (b.flags & WC_NEW_CONFIG));
  u32 size = b.size;
  u8 *pkt = alloc(size + 16);
  b.nplanes = 1;
  b.planes[0] = (struct wc_plane){WC_PTR(pkt), 0, size - 1};
  CHECK(recv(fd, &b) == -ENOSPC && b.size == size);
  b.planes[0].size = size;
  CHECK(recv(fd, &b) == 0 && b.size == size && b.timestamp == base - 3000);
  // Each packet received makes room, until there is room to send again; then drain:
  // everything that went in comes out, in order, then the marker, which stays.
  int flushed = 0;
  for (int i = 1;; i++) {
    if (!flushed) {
      p.events = POLLOUT;
      if (sys_poll(&p, 1, 0) == 1) {
        CHECK(i < sent);
        CHECK(sys_ioctl(fd, WC_IOC_FLUSH, NULL) == 0);
        flushed = 1;
        if (slow) {
          frame_in(&b, buf, w, h, 0);
          CHECK(send(fd, &b) == -EBUSY);
        }
      }
    }
    memset(&b, 0, sizeof b);
    b.timeout_ms = WAIT_MS;
    b.nplanes = 1;
    b.planes[0] = (struct wc_plane){WC_PTR(pkt), 0, size + 16};
    i64 r = recv(fd, &b);
    if (r == -ENOSPC) {
      pkt = alloc(b.size + 16);
      size = b.size;
      i--;
      continue;
    }
    CHECK(r == 0);
    if (b.type == WC_EOS) {
      CHECK(flushed && i == sent);
      break;
    }
    CHECK(b.type == WC_PACKET && b.timestamp == base + i * 1000 - 3000 && !(b.flags & WC_NEW_CONFIG));
  }
  memset(&b, 0, sizeof b);
  CHECK(recv(fd, &b) == 0 && b.type == WC_EOS);
  p.events = POLLIN;
  CHECK(sys_poll(&p, 1, 0) == 1 && (p.revents & POLLIN));
  u8 desc[256];
  CHECK(status(fd, &s, desc, sizeof desc) == 0 && s.state == WC_STATE_CONFIGURED && s.codec[0] && s.out_queue == 0);
  // A new input ends the drained state.
  frame_in(&b, buf, w, h, 5);
  b.timeout_ms = WAIT_MS;
  CHECK(send(fd, &b) == 0);
  memset(&b, 0, sizeof b);
  b.timeout_ms = WAIT_MS;
  CHECK(recv(fd, &b) == 0 && b.type == WC_PACKET && b.timestamp == 5);
  // Reset: queues emptied, and the codec starts again with a key frame.
  frame_in(&b, buf, w, h, 6);
  CHECK(send(fd, &b) == 0);
  CHECK(sys_ioctl(fd, WC_IOC_RESET, NULL) == 0);
  memset(&b, 0, sizeof b);
  b.timeout_ms = 50;
  CHECK(recv(fd, &b) == -EAGAIN);
  frame_in(&b, buf, w, h, 7);
  CHECK(send(fd, &b) == 0);
  memset(&b, 0, sizeof b);
  b.timeout_ms = WAIT_MS;
  b.nplanes = 1;
  b.planes[0] = (struct wc_plane){WC_PTR(pkt), 0, size + 16};
  CHECK(recv(fd, &b) == 0 && b.timestamp == 7 && (b.flags & WC_KEY));
  u32 key_size = b.size;
  // A decoder wants a key frame first: a delta packet is refused (EBADMSG), the session goes on.
  int dec = open_device();
  struct text dcfg = {{0}, 0};
  put(&dcfg, "codec=");
  put(&dcfg, s.codec);
  put(&dcfg, " codedWidth=64 codedHeight=48");
  CHECK(configure(dec, WC_VIDEO_DECODER, dcfg.s, desc, s.description_size <= sizeof desc ? s.description_size : 0, 0) == 0);
  memset(&b, 0, sizeof b);
  b.nplanes = 1;
  b.planes[0] = (struct wc_plane){WC_PTR(pkt), 0, key_size};
  CHECK(send(dec, &b) == -EBADMSG);
  b.flags = WC_KEY;
  b.timestamp = -42;
  b.timeout_ms = WAIT_MS;
  CHECK(send(dec, &b) == 0);
  // Decoders may hold a picture back until more input comes (AV1 in Chromium does): drain.
  CHECK(sys_ioctl(dec, WC_IOC_FLUSH, NULL) == 0);
  u8 *pic = alloc(PICTURE_BYTES(w, h)), *y = alloc((usize)(w * h));
  memset(&b, 0, sizeof b);
  b.timeout_ms = WAIT_MS;
  CHECK(recv(dec, &b) == 0 && b.type == WC_VIDEO && b.width == (u32)w && b.height == (u32)h && b.timestamp == -42);
  CHECK(b.size >= (u32)(w * h * 3 / 2));
  CHECK(output_planes(&b, b.format, pic, w, h));
  CHECK(recv(dec, &b) == 0);
  CHECK(mse_y(luma(&b, pic, y, w, h), buf, w, w, h) < 200);
  memset(&b, 0, sizeof b);
  b.timeout_ms = WAIT_MS;
  CHECK(recv(dec, &b) == 0 && b.type == WC_EOS);
  sys_close(dec);
  sys_close(fd);
  print("protocol ok\n");
  return 0;
}

// --- several at once, and being killed ---------------------------------------------------------

static int concurrent(const char *codec, int n) {
  for (int i = 0; i < n; i++) {
    i64 pid = sys_fork();
    CHECK(pid >= 0);
    if (pid == 0) {
      struct clip c;
      clip_init(&c, 64 + 16 * i, 48, 10);
      encode(&c, codec, "");
      decode(&c);
      exit(c.npackets == 10 && c.decoded == 10 && c.psnr > 25 ? 0 : 1);
    }
  }
  int ok = 0;
  for (int i = 0; i < n; i++) {
    int st = 0;
    CHECK(sys_wait4(-1, &st, 0, NULL) > 0);
    if (WIFEXITED(st) && WEXITSTATUS(st) == 0) ok++;
  }
  print("concurrent %d/%d ok\n", ok, n);
  return ok == n ? 0 : 1;
}

/**
 * Sessions with work in them, then a wait that only a signal ends: in an
 * encoder that never answers, or (copy) in the copy of a decoded picture.
 */
static int hold(const char *codec, int copy) {
  struct wc_buffer b;
  u8 *pic = alloc(64 * 48 * 2);
  picture(pic, 64, 48, 0);
  int enc = open_device(), other = open_device();
  struct text cfg = {{0}, 0};
  put(&cfg, "codec=");
  put(&cfg, codec);
  put(&cfg, " width=64 height=48");
  CHECK(configure(enc, WC_VIDEO_ENCODER, cfg.s, NULL, 0, 0) == 0);
  CHECK(configure(other, WC_VIDEO_ENCODER, cfg.s, NULL, 0, 0) == 0);
  for (int i = 0; i < 3; i++) {
    frame_in(&b, pic, 64, 48, i);
    if (!copy) b.timeout_ms = -1;
    CHECK(send(enc, &b) == 0 && send(other, &b) == 0);
  }
  int wait_fd = enc;
  if (copy) {
    // The encoder's packets into a decoder, whose pictures take long to copy.
    int dec = open_device();
    CHECK(sys_ioctl(enc, WC_IOC_FLUSH, NULL) == 0);
    u8 *pkt = alloc(65536);
    struct wc_status s;
    for (int i = 0;; i++) {
      memset(&b, 0, sizeof b);
      b.timeout_ms = -1;
      b.nplanes = 1;
      b.planes[0] = (struct wc_plane){WC_PTR(pkt), 0, 65536};
      CHECK(recv(enc, &b) == 0);
      if (b.type == WC_EOS) break;
      if (i == 0) {
        u8 desc[256];
        CHECK(status(enc, &s, desc, sizeof desc) == 0);
        struct text dcfg = {{0}, 0};
        put(&dcfg, "codec=");
        put(&dcfg, s.codec);
        CHECK(configure(dec, WC_VIDEO_DECODER, dcfg.s, desc, s.description_size, 0) == 0);
      }
      b.nplanes = 1;
      b.planes[0].size = b.size;
      b.timeout_ms = -1;
      CHECK(send(dec, &b) == 0);
    }
    CHECK(sys_ioctl(dec, WC_IOC_FLUSH, NULL) == 0);
    wait_fd = dec;
  }
  print("holding\n");
  for (;;) {
    memset(&b, 0, sizeof b);
    b.timeout_ms = -1;
    if (copy) i420_planes(&b, pic, 64, 48);
    recv(wait_fd, &b);
  }
}

// --- what the codec work costs other processes ----------------------------------------------------

struct lat {
  i64 n, max, buckets[64];
};
static void lat_add(struct lat *l, i64 us) {
  l->n++;
  if (us > l->max) l->max = us;
  int i = 0;
  while (i < 63 && (1LL << i) <= us) i++;
  l->buckets[i]++;
}
/** The upper bound (µs, a power of two) under which a fraction q of the calls returned. */
static i64 lat_q(const struct lat *l, double q) {
  i64 want = (i64)(q * l->n), seen = 0;
  for (int i = 0; i < 64; i++)
    if ((seen += l->buckets[i]) >= want) return 1LL << i;
  return l->max;
}

static int latency(const char *codec, int w, int h, int n) {
  // Memory and pictures first: growing the memory is the kernel's work too, but not the codec's.
  struct clip c;
  clip_init(&c, w, h, n);
  int pipefd[2], back[2];
  CHECK(sys_pipe(pipefd) == 0 && sys_pipe(back) == 0);
  i64 pid = sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    struct lat phases[2];
    memset(phases, 0, sizeof phases);
    sys_fcntl(pipefd[0], F_SETFL, O_NONBLOCK);
    int phase = 0;
    for (;;) {
      for (int k = 0; k < 256; k++) {
        i64 t = now_us();
        sys_getppid();
        lat_add(&phases[phase], now_us() - t);
      }
      char ch;
      if (sys_read(pipefd[0], &ch, 1) == 1) {
        if (ch == 'e') break;
        phase = 1;
      }
    }
    sys_write(back[1], phases, sizeof phases);
    exit(0);
  }
  sleep_ms(1000);
  CHECK(sys_write(pipefd[1], "b", 1) == 1);
  if (!strcmp(codec, "write")) {
    // For comparison: the same pictures through write(2) to /dev/null, twice (in and out).
    int null = (int)sys_open("/dev/null", O_RDWR, 0);
    for (int i = 0; i < 2 * n; i++) CHECK(sys_write(null, c.src[i % SOURCES], (usize)(w * h * 3 / 2)) == w * h * 3 / 2);
    sys_close(null);
  } else {
    encode(&c, codec, "latencyMode=realtime");
    decode(&c);
  }
  CHECK(sys_write(pipefd[1], "e", 1) == 1);
  struct lat phases[2];
  CHECK(sys_read(back[0], phases, sizeof phases) == sizeof phases);
  int st;
  sys_wait4((int)pid, &st, 0, NULL);
  for (int i = 0; i < 2; i++) {
    i64 over1 = 0, over10 = 0;
    for (int k = 0; k < 64; k++) {
      if ((1LL << k) > 1024) over1 += phases[i].buckets[k];
      if ((1LL << k) > 16384) over10 += phases[i].buckets[k];
    }
    print("latency %s %dx%d %s: %l calls, p50 <%l us, p99 <%l us, max %l us, %l over 1 ms, %l over 16 ms\n", codec, w, h,
          i ? "busy" : "idle", phases[i].n, lat_q(&phases[i], 0.5), lat_q(&phases[i], 0.99), phases[i].max, over1, over10);
  }
  return 0;
}

int app_main(int argc, char **argv) {
  const char *cmd = argc > 1 ? argv[1] : "";
  if (!strcmp(cmd, "query") && argc == 4) {
    int fd = open_device();
    i64 r = configure(fd, (u32)atoi(argv[2]), argv[3], NULL, 0, WC_CONFIG_QUERY);
    print("%s\n", r == 0 ? "supported" : r == -EOPNOTSUPP ? "unsupported" : "invalid");
    return r == 0 ? 0 : 3;
  }
  if (!strcmp(cmd, "video") && argc >= 6) {
    struct text extra = {{0}, 0};
    for (int i = 6; i < argc; i++) {
      put(&extra, argv[i]);
      put(&extra, " ");
    }
    return video(argv[2], atoi(argv[3]), atoi(argv[4]), atoi(argv[5]), extra.s);
  }
  if (!strcmp(cmd, "audio") && argc == 6) return audio(argv[2], atoi(argv[3]), atoi(argv[4]), atoi(argv[5]));
  if (!strcmp(cmd, "protocol") && argc >= 3) return protocol(argv[2], argc > 3 && !strcmp(argv[3], "slow"));
  if (!strcmp(cmd, "concurrent") && argc == 4) return concurrent(argv[2], atoi(argv[3]));
  if (!strcmp(cmd, "hold") && argc >= 3) return hold(argv[2], argc > 3);
  if (!strcmp(cmd, "latency") && argc == 6) return latency(argv[2], atoi(argv[3]), atoi(argv[4]), atoi(argv[5]));
  eprint("usage: codec query|video|audio|protocol|concurrent|hold|latency ...\n");
  return 64;
}
