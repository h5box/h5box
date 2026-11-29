// Wayland client for the review: one wl_shm buffer committed on K role-less surfaces, then the buffer destroyed
// (each surface keeps "the last frame": a copy of the whole buffer in the compositor), or (mode "region") one
// wl_region grown by N rectangles.
//   wlkept kept W H K
//   wlkept region N
#include "wali.h"

WALI(SYS_memfd_create) i64 sys_memfd_create(const char *name, int flags);

#define SCM_RIGHTS 1
struct kcmsghdr {
  u32 len, pad;
  i32 level, type;
};

static int sock = -1;
static u32 last_id = 1;
static u8 msg[1024];
static u32 msg_len;

static void die(const char *what, i64 r) {
  print("failed %s %d\n", what, (int)r);
  flush();
  exit(1);
}
static void begin(void) { msg_len = 8; }
static void put(u32 v) {
  memcpy(msg + msg_len, &v, 4);
  msg_len += 4;
}
static void put_string(const char *s) {
  u32 n = (u32)strlen(s) + 1;
  put(n);
  memset(msg + msg_len, 0, (n + 3) & ~3u);
  memcpy(msg + msg_len, s, n);
  msg_len += (n + 3) & ~3u;
}
static void end(u32 obj, u32 op, int fd) {
  u32 head[2] = {obj, (msg_len << 16) | op};
  memcpy(msg, head, 8);
  struct kiovec iov = {msg, msg_len};
  struct kmsghdr m;
  u8 ctl[24];
  memset(&m, 0, sizeof m);
  m.iov = &iov;
  m.iovlen = 1;
  if (fd >= 0) {
    struct kcmsghdr *c = (struct kcmsghdr *)ctl;
    memset(ctl, 0, sizeof ctl);
    c->len = sizeof *c + 4;
    c->level = SOL_SOCKET;
    c->type = SCM_RIGHTS;
    memcpy(c + 1, &fd, 4);
    m.control = ctl;
    m.controllen = sizeof ctl;
  }
  i64 r = sys_sendmsg(sock, &m, 0);
  if (r != (i64)msg_len) die("sendmsg", r);
}
static void request(u32 obj, u32 op, int n, ...) {
  __builtin_va_list ap;
  begin();
  __builtin_va_start(ap, n);
  for (int i = 0; i < n; i++) put(__builtin_va_arg(ap, u32));
  __builtin_va_end(ap);
  end(obj, op, -1);
}

static u8 in[65536];
static u32 in_len;
static void next_event(u32 *obj, u32 *op, u8 **payload, u32 *size) {
  static u32 used;
  if (used) {
    memcpy(in, in + used, in_len - used);
    in_len -= used;
    used = 0;
  }
  for (;;) {
    if (in_len >= 8) {
      u32 head[2];
      memcpy(head, in, 8);
      u32 total = head[1] >> 16;
      if (total < 8 || total > sizeof in) die("an event's size", total);
      if (in_len >= total) {
        *obj = head[0];
        *op = head[1] & 0xffff;
        *payload = in + 8;
        *size = total - 8;
        used = total;
        return;
      }
    }
    i64 r = sys_read(sock, in + in_len, sizeof in - in_len);
    if (r <= 0) die("read", r);
    in_len += (u32)r;
  }
}
static u32 word(const u8 *p, u32 i) {
  u32 v;
  memcpy(&v, p + 4 * i, 4);
  return v;
}
static int number(const char *s) {
  int v = 0;
  for (; *s >= '0' && *s <= '9'; s++) v = v * 10 + (*s - '0');
  return v;
}
/** wl_display.sync, and every event until its callback. */
static void roundtrip(void) {
  u32 cb = ++last_id, obj, op, size;
  u8 *p;
  request(1, 0, 1, cb);
  for (;;) {
    next_event(&obj, &op, &p, &size);
    if (obj == 1 && op == 0) die("the display's error", word(p, 1));
    if (obj == cb) return;
  }
}

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(1, &ts);
  return (i64)ts.sec * 1000000 + ts.nsec / 1000;
}

int app_main(int argc, char **argv) {
  if (argc < 3) return 64;
  const char *dir = getenv("XDG_RUNTIME_DIR"), *name = getenv("WAYLAND_DISPLAY");
  if (!dir || !name) die("no XDG_RUNTIME_DIR or WAYLAND_DISPLAY", 0);
  struct ksockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_UNIX;
  usize n = strlen(dir), k = strlen(name);
  memcpy(addr.path, dir, n);
  addr.path[n] = '/';
  memcpy(addr.path + n + 1, name, k);
  sock = (int)sys_socket(AF_UNIX, SOCK_STREAM, 0);
  i64 r = sys_connect(sock, &addr, sizeof addr);
  if (r < 0) die("connect", r);

  u32 registry = ++last_id, synced = ++last_id;
  request(1, 1, 1, registry);
  request(1, 0, 1, synced);
  u32 comp_name = 0, shm_name = 0, wm_name = 0, sub_name = 0, obj, op, size;
  u8 *p;
  for (;;) {
    next_event(&obj, &op, &p, &size);
    if (obj == synced) break;
    if (obj != registry || op != 0) continue;
    u32 len = word(p, 1);
    if (len == 14 && !memcmp(p + 8, "wl_compositor", 14)) comp_name = word(p, 0);
    if (len == 7 && !memcmp(p + 8, "wl_shm", 7)) shm_name = word(p, 0);
    if (len == 12 && !memcmp(p + 8, "xdg_wm_base", 12)) wm_name = word(p, 0);
    if (len == 17 && !memcmp(p + 8, "wl_subcompositor", 17)) sub_name = word(p, 0);
  }
  u32 comp = ++last_id, shm = ++last_id;
  begin(); put(comp_name); put_string("wl_compositor"); put(4); put(comp); end(registry, 0, -1);
  begin(); put(shm_name); put_string("wl_shm"); put(1); put(shm); end(registry, 0, -1);


  if (!strcmp(argv[1], "chain")) {
    // A toplevel with a 1x1 buffer, then a chain of DEPTH sub-surfaces, each the child of the one before, desync,
    // each showing the same buffer. Then it waits: the test looks at the display.
    int depth = number(argv[2]);
    u32 wm = ++last_id, subc = ++last_id;
    begin(); put(wm_name); put_string("xdg_wm_base"); put(3); put(wm); end(registry, 0, -1);
    begin(); put(sub_name); put_string("wl_subcompositor"); put(1); put(subc); end(registry, 0, -1);
    int fd = (int)sys_memfd_create("chain", 0);
    sys_ftruncate(fd, 4096);
    u32 pool = ++last_id, buffer = ++last_id;
    begin(); put(pool); put(4096u); end(shm, 0, fd);
    sys_close(fd);
    request(pool, 0, 6, buffer, 0u, 1u, 1u, 4u, 1u);
    u32 top = ++last_id, xdg = ++last_id, toplevel = ++last_id;
    request(comp, 0, 1, top);
    request(wm, 2, 2, xdg, top);
    request(xdg, 1, 1, toplevel);
    request(top, 6, 0);
    for (;;) {
      next_event(&obj, &op, &p, &size);
      if (obj == 1 && op == 0) die("the display's error", word(p, 1));
      if (obj == wm && op == 0) request(wm, 3, 1, word(p, 0));
      if (obj == xdg && op == 0) {
        request(xdg, 4, 1, word(p, 0));
        break;
      }
    }
    request(top, 1, 3, buffer, 0u, 0u);
    request(top, 6, 0);
    roundtrip();
    print("chain: mapped\n");
    flush();
    u32 parent = top;
    i64 t0 = now_us();
    for (int i = 1; i <= depth; i++) {
      u32 s = ++last_id, sub = ++last_id;
      request(comp, 0, 1, s);
      request(subc, 1, 3, sub, s, parent);
      request(sub, 5, 0);
      request(s, 1, 3, buffer, 0u, 0u);
      request(s, 6, 0);
      request(parent, 6, 0);
      parent = s;
      if (i % 1000 == 0) {
        roundtrip();
        print("chain: depth %d (%d ms)\n", i, (int)((now_us() - t0) / 1000));
        flush();
      }
    }
    roundtrip();
    print("chain: built %d deep in %d ms\n", depth, (int)((now_us() - t0) / 1000));
    flush();
    struct ktimespec ts = {30, 0};
    sys_nanosleep(&ts, NULL);
    return 0;
  }
  if (!strcmp(argv[1], "region")) {
    int count = number(argv[2]);
    u32 region = ++last_id;
    request(comp, 1, 1, region);
    i64 t0 = now_us();
    for (int i = 0; i < count; i++) request(region, 1, 4, (u32)(i & 1023), (u32)(i >> 10), 1u, 1u);
    roundtrip();
    print("region: %d rectangles in %d ms\n", count, (int)((now_us() - t0) / 1000));
    // set_input_region copies the whole region each time.
    u32 surface = ++last_id;
    request(comp, 0, 1, surface);
    t0 = now_us();
    for (int i = 0; i < 100; i++) request(surface, 5, 1, region);
    roundtrip();
    print("region: 100 set_input_region in %d ms\n", (int)((now_us() - t0) / 1000));
    flush();
    struct ktimespec ts = {30, 0};
    sys_nanosleep(&ts, NULL);
    return 0;
  }

  int w = number(argv[2]), h = number(argv[3]), count = number(argv[4]);
  int bytes = w * h * 4;
  int fd = (int)sys_memfd_create("kept", 0);
  if (fd < 0) die("memfd_create", fd);
  if ((r = sys_ftruncate(fd, bytes)) < 0) die("ftruncate", r);
  u32 pool = ++last_id, buffer = ++last_id;
  begin(); put(pool); put((u32)bytes); end(shm, 0, fd);
  sys_close(fd);
  request(pool, 0, 6, buffer, 0u, (u32)w, (u32)h, (u32)w * 4, 1u);
  for (int i = 0; i < count; i++) {
    u32 s = ++last_id;
    request(comp, 0, 1, s);
    request(s, 1, 3, buffer, 0u, 0u);
    request(s, 6, 0);
  }
  roundtrip();
  print("kept: one %dx%d buffer (%d KiB) shown on %d surfaces\n", w, h, bytes >> 10, count);
  flush();
  i64 t0 = now_us();
  request(buffer, 0, 0);
  roundtrip();
  print("kept: buffer destroyed, round trip %d ms\n", (int)((now_us() - t0) / 1000));
  flush();
  struct ktimespec ts = {30, 0};
  sys_nanosleep(&ts, NULL);
  return 0;
}
