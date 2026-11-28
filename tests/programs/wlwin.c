// A Wayland client with no library at all: one window of one colour, and a line for each thing the display tells it.
// It is what the display's tests use where the image has no third-party program (foot, Python): the keyboard and the
// pointer between a program's window and the shell's own things (the desktop, the file windows).
//
//   wlwin TITLE APP_ID WIDTH HEIGHT RRGGBB [LOG [ARG...]]
//
// Connects to $XDG_RUNTIME_DIR/$WAYLAND_DISPLAY, binds wl_compositor, wl_shm, xdg_wm_base and wl_seat, makes a toplevel
// whose wl_shm buffer (a memfd it writes) is RRGGBB all over, and says, a line each, on stdout and at the end of LOG if
// given: "arg ARG" for each ARG (what a desktop entry's %f brought), "mapped", "configure W H", "enter" and "leave" (the
// keyboard), "key K S", "pointer enter", "pointer leave", "button B S", and "close" when asked to close, where it ends.
#include "wali.h"

WALI(SYS_memfd_create) i64 sys_memfd_create(const char *name, int flags);

#define SCM_RIGHTS 1
struct kcmsghdr {
  u32 len, pad;
  i32 level, type;
};

static int sock = -1;
static int log_fd = -1;
static u32 last_id = 1;

/** A line to stdout and to the log. */
static void say(const char *fmt, ...) {
  __builtin_va_list ap;
  for (int pass = 0; pass < 2; pass++) {
    if (pass && log_fd < 0) break;
    out_fd = pass ? log_fd : 1;
    __builtin_va_start(ap, fmt);
    vprint(fmt, ap);
    __builtin_va_end(ap);
    flush();
  }
  out_fd = 1;
}

static void die(const char *what, i64 r) {
  say("failed %s %d\n", what, (int)r);
  exit(1);
}

// --- requests ----------------------------------------------------------------------------

static u8 msg[1024];
static u32 msg_len;

static void begin(void) {
  msg_len = 8;
}
static void put(u32 v) {
  memcpy(msg + msg_len, &v, 4);
  msg_len += 4;
}
static void put_string(const char *s) {
  u32 n = (u32)strlen(s) + 1;
  if (msg_len + 4 + n + 4 > sizeof msg) die("a string too long", 0);
  put(n);
  memset(msg + msg_len, 0, (n + 3) & ~3u);
  memcpy(msg + msg_len, s, n);
  msg_len += (n + 3) & ~3u;
}
/** Sends the request built since begin() to `obj` as `op`, with descriptor `fd` if not -1. */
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

// --- events ------------------------------------------------------------------------------

static u8 in[8192];
static u32 in_len;

/** The next event: its object and opcode, its arguments at *payload (`*size` bytes). Descriptors that come along are closed. */
static void next_event(u32 *obj, u32 *op, u8 **payload, u32 *size) {
  static u32 used;
  // The event handed out last is done with.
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
    struct kiovec iov = {in + in_len, sizeof in - in_len};
    struct kmsghdr m;
    u8 ctl[64];
    memset(&m, 0, sizeof m);
    m.iov = &iov;
    m.iovlen = 1;
    m.control = ctl;
    m.controllen = sizeof ctl;
    i64 r = sys_recvmsg(sock, &m, 0);
    if (r == 0) {
      say("eof\n");
      exit(2);
    }
    if (r < 0) die("recvmsg", r);
    in_len += (u32)r;
    for (u32 off = 0; off + sizeof(struct kcmsghdr) <= m.controllen;) {
      struct kcmsghdr *c = (struct kcmsghdr *)(ctl + off);
      if (c->len < sizeof *c) break;
      if (c->level == SOL_SOCKET && c->type == SCM_RIGHTS) {
        for (u32 i = 0; i + 4 <= c->len - sizeof *c; i += 4) {
          int fd;
          memcpy(&fd, (u8 *)(c + 1) + i, 4);
          sys_close(fd);
        }
      }
      off += (c->len + 7) & ~7u;
    }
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

static u32 hex(const char *s) {
  u32 v = 0;
  for (; *s; s++) v = (v << 4) | (u32)(*s <= '9' ? *s - '0' : (*s | 0x20) - 'a' + 10);
  return v;
}

int app_main(int argc, char **argv) {
  if (argc < 6) {
    eprint("usage: wlwin TITLE APP_ID WIDTH HEIGHT RRGGBB [LOG [ARG...]]\n");
    return 64;
  }
  int width = number(argv[3]);
  int height = number(argv[4]);
  u32 colour = 0xff000000u | hex(argv[5]);
  if (width < 1 || height < 1 || width > 4096 || height > 4096) return 64;
  if (argc > 6) log_fd = (int)sys_open(argv[6], O_WRONLY | O_CREAT | O_APPEND, 0644);
  for (int i = 7; i < argc; i++) say("arg %s\n", argv[i]);

  const char *dir = getenv("XDG_RUNTIME_DIR");
  const char *name = getenv("WAYLAND_DISPLAY");
  if (!dir || !name) die("no XDG_RUNTIME_DIR or WAYLAND_DISPLAY", 0);
  struct ksockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.family = AF_UNIX;
  usize n = strlen(dir), k = strlen(name);
  if (n + 1 + k >= sizeof addr.path) die("the socket's path too long", 0);
  memcpy(addr.path, dir, n);
  addr.path[n] = '/';
  memcpy(addr.path + n + 1, name, k);
  sock = (int)sys_socket(AF_UNIX, SOCK_STREAM, 0);
  if (sock < 0) die("socket", sock);
  i64 r = sys_connect(sock, &addr, sizeof addr);
  if (r < 0) die("connect", r);

  // The globals: wl_display.get_registry, then a sync whose callback says all were told.
  u32 registry = ++last_id, synced = ++last_id;
  request(1, 1, 1, registry);
  request(1, 0, 1, synced);
  u32 names[4] = {0, 0, 0, 0}, versions[4] = {0, 0, 0, 0};
  static const char *const wanted[4] = {"wl_compositor", "wl_shm", "xdg_wm_base", "wl_seat"};
  static const u32 most[4] = {4, 1, 3, 5};
  u32 obj, op, size;
  u8 *p;
  for (;;) {
    next_event(&obj, &op, &p, &size);
    if (obj == synced) break;
    if (obj == 1 && op == 0) die("the display's error", word(p, 1));
    if (obj != registry || op != 0) continue;
    u32 len = word(p, 1);
    for (int i = 0; i < 4; i++) {
      if (len == strlen(wanted[i]) + 1 && !memcmp(p + 8, wanted[i], len)) {
        names[i] = word(p, 0);
        versions[i] = word(p + 8 + ((len + 3) & ~3u), 0);
      }
    }
  }
  u32 ids[4];
  for (int i = 0; i < 4; i++) {
    if (!names[i]) die(wanted[i], 0);
    ids[i] = ++last_id;
    begin();
    put(names[i]);
    put_string(wanted[i]);
    put(versions[i] < most[i] ? versions[i] : most[i]);
    put(ids[i]);
    end(registry, 0, -1);
  }
  u32 compositor = ids[0], shm = ids[1], wm_base = ids[2], seat = ids[3];

  u32 surface = ++last_id, xdg = ++last_id, toplevel = ++last_id, keyboard = ++last_id, pointer = ++last_id;
  request(compositor, 0, 1, surface);
  request(wm_base, 2, 2, xdg, surface);
  request(xdg, 1, 1, toplevel);
  begin();
  put_string(argv[1]);
  end(toplevel, 2, -1);
  begin();
  put_string(argv[2]);
  end(toplevel, 3, -1);
  request(seat, 1, 1, keyboard);
  request(seat, 0, 1, pointer);
  request(surface, 6, 0);

  int mapped = 0;
  for (;;) {
    next_event(&obj, &op, &p, &size);
    if (obj == 1 && op == 0) {
      say("error %u %u\n", word(p, 0), word(p, 1));
      return 1;
    } else if (obj == wm_base && op == 0) {
      request(wm_base, 3, 1, word(p, 0));
    } else if (obj == toplevel && op == 0) {
      say("configure %d %d\n", (int)word(p, 0), (int)word(p, 1));
    } else if (obj == toplevel && op == 1) {
      say("close\n");
      return 0;
    } else if (obj == xdg && op == 0) {
      request(xdg, 4, 1, word(p, 0));
      if (!mapped) {
        // The buffer: a memfd of the colour, written a row at a time.
        int bytes = width * height * 4;
        int fd = (int)sys_memfd_create("wlwin", 0);
        if (fd < 0) die("memfd_create", fd);
        if ((r = sys_ftruncate(fd, bytes)) < 0) die("ftruncate", r);
        u32 *row = alloc((usize)width * 4);
        for (int x = 0; x < width; x++) row[x] = colour;
        for (int y = 0; y < height; y++) {
          if ((r = sys_pwrite(fd, row, (usize)width * 4, (i64)y * width * 4)) != width * 4) die("pwrite", r);
        }
        u32 pool = ++last_id, buffer = ++last_id;
        begin();
        put(pool);
        put((u32)bytes);
        end(shm, 0, fd);
        sys_close(fd);
        request(pool, 0, 6, buffer, 0, (u32)width, (u32)height, (u32)width * 4, 1);
        request(pool, 1, 0);
        request(surface, 1, 3, buffer, 0, 0);
        request(surface, 2, 4, 0, 0, (u32)width, (u32)height);
        mapped = 1;
      }
      request(surface, 6, 0);
      if (mapped == 1) {
        mapped = 2;
        say("mapped\n");
      }
    } else if (obj == keyboard) {
      if (op == 1) say("enter\n");
      else if (op == 2) say("leave\n");
      else if (op == 3) say("key %u %u\n", word(p, 2), word(p, 3));
    } else if (obj == pointer) {
      if (op == 0) say("pointer enter\n");
      else if (op == 1) say("pointer leave\n");
      else if (op == 3) say("button %u %u\n", word(p, 2), word(p, 3));
    }
  }
}
