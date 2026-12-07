// Outbound networking: TCP connections and UDP datagrams to hosts outside
// the box through the kernel's network backend, and the box's DNS server at
// 10.0.2.3.
//
//   outnet echo IP PORT                 blocking connect, names, a round trip, bulk through an echo server
//   outnet nonblock IP PORT             EINPROGRESS, poll and epoll for writability, SO_ERROR
//   outnet upload IP PORT BYTES         sends BYTES, checks the server's count and sum
//   outnet download IP PORT BYTES MS    waits MS, then reads BYTES and checks them
//   outnet stall IP PORT                writes without blocking to a server that does not read
//   outnet halfclose IP PORT            shutdown(SHUT_WR) next to an echo server: EPIPE, reads go on
//   outnet closewait IP PORT            the server answers and closes: EOF, the first write goes through, later ones EPIPE
//   outnet reset IP PORT ERRNO          the server resets the connection: ERRNO once (0: none), then EOF
//   outnet expect IP PORT ERRNO         the connection fails with ERRNO, at connect() or right after
//   outnet dns NAME A.B.C.D|standin     hand-made queries over UDP and TCP, and the PTR query back
//   outnet dnsconnect NAME PORT         resolves NAME with the box's DNS server, then echoes through it
//   outnet udp IP PORT                  UDP through an echo server: unconnected and connected, names, sizes, errors
//   outnet udpmany N PORT               one UDP socket, N destinations (u0.test ... by name), twice round
//   outnet udpexpect IP PORT ERRNO      datagrams fail with ERRNO, at once or on the next receive
//   outnet udpflood IP PORT N SIZE      N datagrams of SIZE bytes at once to a late reader
//   outnet udpbench IP PORT N           N round trips through an echo server, then datagrams per second
#include "wali.h"

WALI(SYS_getsockopt) i64 sys_getsockopt(int fd, int level, int name, void *val, usize *len);

#define SHUT_RD 0
#define SO_ERROR 4
#define MSG_NOSIGNAL 0x4000
#define POLLRDHUP 0x2000
#define ECONNRESET 104
#define EISCONN 106
#define EALREADY 114
#define EINPROGRESS 115

#define EXPECT(expr, want)                                                                        \
  do {                                                                                            \
    i64 got_ = (i64)(expr);                                                                       \
    if (got_ != (i64)(want)) {                                                                    \
      eprint("%s = %l, expected %l (%s:%d)\n", #expr, got_, (i64)(want), __FILE__, __LINE__);     \
      exit(99);                                                                                   \
    }                                                                                             \
  } while (0)

static u8 buf[256 * 1024];

static long num(const char *s) {
  long v = 0;
  while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0');
  return v;
}

static void parse_ip(const char *s, u8 out[4]) {
  for (int i = 0; i < 4; i++) {
    out[i] = (u8)num(s);
    while (*s && *s != '.') s++;
    if (*s) s++;
  }
}

static void make_addr(struct ksockaddr_in *a, const char *ip, int port) {
  memset(a, 0, sizeof *a);
  a->family = AF_INET;
  a->port = htons((u16)port);
  parse_ip(ip, a->addr);
}

/** The test pattern: byte `i` of a stream. */
static u8 pattern(u64 i) { return (u8)(i * 7 + (i >> 10)); }

static int so_error(int fd) {
  int err = -1;
  usize len = sizeof err;
  CHECK(sys_getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) == 0 && len == 4);
  return err;
}

static int tcp_socket(int flags) {
  int fd = (int)sys_socket(AF_INET, SOCK_STREAM | flags, 0);
  CHECK(fd >= 0);
  return fd;
}

static int connect_to(const char *ip, int port) {
  struct ksockaddr_in a;
  make_addr(&a, ip, port);
  int fd = tcp_socket(0);
  EXPECT(sys_connect(fd, &a, sizeof a), 0);
  return fd;
}

static void write_all(int fd, const void *p, usize n) {
  const u8 *b = p;
  while (n > 0) {
    i64 w = sys_write(fd, b, n);
    CHECK(w > 0);
    b += w;
    n -= (usize)w;
  }
}

/** Reads exactly n bytes. */
static void read_full(int fd, void *p, usize n) {
  u8 *b = p;
  while (n > 0) {
    i64 r = sys_read(fd, b, n);
    CHECK(r > 0);
    b += r;
    n -= (usize)r;
  }
}

static void wait_writable(int fd) {
  struct kpollfd p = {fd, POLLOUT, 0};
  EXPECT(sys_poll(&p, 1, 10000), 1);
}

static void test_echo(const char *ip, int port) {
  int fd = connect_to(ip, port);
  struct ksockaddr_in name;
  usize len = sizeof name;
  EXPECT(sys_getsockname(fd, &name, &len), 0);
  CHECK(len == sizeof name && name.family == AF_INET && name.port != 0);
  CHECK(name.addr[0] == 10 && name.addr[1] == 0 && name.addr[2] == 2 && name.addr[3] == 15);
  struct ksockaddr_in want, peer;
  make_addr(&want, ip, port);
  len = sizeof peer;
  EXPECT(sys_getpeername(fd, &peer, &len), 0);
  CHECK(len == sizeof peer && peer.port == want.port && !memcmp(peer.addr, want.addr, 4));
  EXPECT(so_error(fd), 0);
  // The usual options are accepted.
  int one = 1;
  EXPECT(sys_setsockopt(fd, SOL_SOCKET, 9 /* SO_KEEPALIVE */, &one, sizeof one), 0);
  EXPECT(sys_setsockopt(fd, 6 /* IPPROTO_TCP */, 1 /* TCP_NODELAY */, &one, sizeof one), 0);

  write_all(fd, "ping", 4);
  char small[4];
  read_full(fd, small, 4);
  CHECK(!memcmp(small, "ping", 4));

  // Bulk in both directions at once: write a chunk, read back as much as has come.
  u64 total = 2 * 1024 * 1024, sent = 0, got = 0;
  static u8 chunk[32768];
  while (got < total) {
    struct kpollfd p = {fd, POLLIN | (sent < total ? POLLOUT : 0), 0};
    CHECK(sys_poll(&p, 1, 10000) == 1);
    if ((p.revents & POLLOUT) && sent < total) {
      usize n = total - sent < sizeof chunk ? (usize)(total - sent) : sizeof chunk;
      for (usize i = 0; i < n; i++) chunk[i] = pattern(sent + i);
      i64 w = sys_write(fd, chunk, n);
      CHECK(w > 0);
      sent += (u64)w;
    }
    if (p.revents & POLLIN) {
      i64 r = sys_read(fd, buf, sizeof buf);
      CHECK(r > 0);
      for (i64 i = 0; i < r; i++) CHECK(buf[i] == pattern(got + (u64)i));
      got += (u64)r;
    }
  }
  EXPECT(sys_close(fd), 0);
  print("echo ok\n");
}

static void test_nonblock(const char *ip, int port) {
  struct ksockaddr_in a;
  make_addr(&a, ip, port);
  int fd = tcp_socket(SOCK_NONBLOCK);
  EXPECT(sys_connect(fd, &a, sizeof a), -EINPROGRESS);
  // Nothing to read or write while the connection is being made.
  EXPECT(sys_read(fd, buf, 1), -EAGAIN);
  i64 again = sys_connect(fd, &a, sizeof a);
  CHECK(again == -EALREADY || again == 0);
  if (again == -EALREADY) {
    wait_writable(fd);
    EXPECT(so_error(fd), 0);
    // A second connect() reports the outcome once, then EISCONN.
    EXPECT(sys_connect(fd, &a, sizeof a), 0);
  }
  EXPECT(sys_connect(fd, &a, sizeof a), -EISCONN);

  // epoll: writable at once, readable once the echo comes back.
  int ep = (int)sys_epoll_create1(0);
  CHECK(ep >= 0);
  struct kepoll_event ev = {EPOLLIN | EPOLLOUT, 7}, out[2];
  EXPECT(sys_epoll_ctl(ep, EPOLL_CTL_ADD, fd, &ev), 0);
  EXPECT(sys_epoll_wait(ep, out, 2, 5000), 1);
  CHECK(out[0].events == EPOLLOUT && out[0].data == 7);
  ev.events = EPOLLIN;
  EXPECT(sys_epoll_ctl(ep, EPOLL_CTL_MOD, fd, &ev), 0);
  EXPECT(sys_epoll_wait(ep, out, 2, 0), 0);
  EXPECT(sys_write(fd, "x", 1), 1);
  EXPECT(sys_epoll_wait(ep, out, 2, 5000), 1);
  CHECK(out[0].events == EPOLLIN);
  EXPECT(sys_read(fd, buf, sizeof buf), 1);
  EXPECT(sys_read(fd, buf, sizeof buf), -EAGAIN);

  // A second socket waited for with epoll from the start.
  int fd2 = tcp_socket(SOCK_NONBLOCK);
  ev.events = EPOLLOUT;
  ev.data = 8;
  EXPECT(sys_connect(fd2, &a, sizeof a), -EINPROGRESS);
  EXPECT(sys_epoll_ctl(ep, EPOLL_CTL_ADD, fd2, &ev), 0);
  EXPECT(sys_epoll_wait(ep, out, 2, 10000), 1);
  CHECK(out[0].data == 8 && out[0].events == EPOLLOUT);
  EXPECT(so_error(fd2), 0);
  sys_close(fd2);
  sys_close(ep);
  sys_close(fd);
  print("nonblock ok\n");
}

static void test_upload(const char *ip, int port, u64 total) {
  int fd = connect_to(ip, port);
  u64 sent = 0;
  u32 sum = 0;
  while (sent < total) {
    usize n = total - sent < sizeof buf ? (usize)(total - sent) : sizeof buf;
    for (usize i = 0; i < n; i++) {
      buf[i] = pattern(sent + i);
      sum += buf[i];
    }
    write_all(fd, buf, n);
    sent += n;
  }
  // The server answers once it has everything, and closes.
  char reply[64];
  usize len = 0;
  for (;;) {
    i64 r = sys_read(fd, reply + len, sizeof reply - 1 - len);
    CHECK(r >= 0);
    if (r == 0) break;
    len += (usize)r;
  }
  reply[len] = 0;
  print("server: %s", reply);
  // "<count> <sum>\n"
  CHECK((u64)num(reply) == total);
  const char *s = reply;
  while (*s && *s != ' ') s++;
  CHECK(*s == ' ' && (u32)num(s + 1) == sum);
  sys_close(fd);
  print("upload ok\n");
}

static void test_download(const char *ip, int port, u64 total, int delay) {
  int fd = connect_to(ip, port);
  // A slow reader: the sender has to wait, nobody buffers the rest.
  sleep_ms(delay);
  u64 got = 0;
  for (;;) {
    i64 r = sys_read(fd, buf, sizeof buf);
    CHECK(r >= 0);
    if (r == 0) break;
    for (i64 i = 0; i < r; i++) CHECK(buf[i] == pattern(got + (u64)i));
    got += (u64)r;
  }
  EXPECT(got, total);
  sys_close(fd);
  print("download ok\n");
}

static void test_stall(const char *ip, int port) {
  struct ksockaddr_in a;
  make_addr(&a, ip, port);
  int fd = tcp_socket(SOCK_NONBLOCK);
  EXPECT(sys_connect(fd, &a, sizeof a), -EINPROGRESS);
  wait_writable(fd);
  EXPECT(so_error(fd), 0);
  memset(buf, 'z', sizeof buf);
  u64 total = 0;
  int idle = 0;
  // Write until the connection stops taking bytes for a while (the network is full).
  while (total < 512ull * 1024 * 1024 && idle < 20) {
    i64 w = sys_write(fd, buf, sizeof buf);
    if (w == -EAGAIN) {
      struct kpollfd p = {fd, POLLOUT, 0};
      idle = sys_poll(&p, 1, 50) == 0 ? idle + 1 : 0;
      continue;
    }
    CHECK(w > 0);
    total += (u64)w;
  }
  print("stalled after %l bytes\n", (i64)total);
  sys_close(fd);
}

// Wisp cannot half-close, so the peer never sees this shutdown: only its local effects are checked.
static void test_halfclose(const char *ip, int port) {
  int fd = connect_to(ip, port);
  write_all(fd, "half", 4);
  EXPECT(sys_shutdown(fd, SHUT_WR), 0);
  EXPECT(sys_sendto(fd, "more", 4, MSG_NOSIGNAL, NULL, 0), -EPIPE);
  char reply[4];
  read_full(fd, reply, 4);
  CHECK(!memcmp(reply, "half", 4));
  struct kpollfd p = {fd, POLLOUT, 0};
  EXPECT(sys_poll(&p, 1, 0), 1);
  sys_close(fd);
  print("halfclose ok\n");
}

// The server closes after its answer (TCP's CLOSE_WAIT here). As on Linux, the box's next write goes through: the
// server's host answers it with a reset, and only the writes after that fail. SIGPIPE is not ignored: had the first
// write raised it, the program would have ended there.
static void test_closewait(const char *ip, int port) {
  int fd = connect_to(ip, port);
  write_all(fd, "x", 1);
  char reply[3];
  read_full(fd, reply, 3);
  CHECK(!memcmp(reply, "bye", 3));
  EXPECT(sys_read(fd, buf, sizeof buf), 0);
  struct kpollfd p = {fd, POLLIN | POLLOUT | POLLRDHUP, 0};
  EXPECT(sys_poll(&p, 1, 0), 1);
  EXPECT(p.revents, POLLIN | POLLOUT | POLLRDHUP);
  EXPECT(sys_write(fd, "y", 1), 1);
  // A real host's reset takes a round trip.
  i64 w;
  for (int tries = 0; (w = sys_sendto(fd, "y", 1, MSG_NOSIGNAL, NULL, 0)) == 1 && tries < 300; tries++) sleep_ms(10);
  EXPECT(w, -EPIPE);
  EXPECT(sys_read(fd, buf, sizeof buf), 0);
  sys_close(fd);
  print("closewait ok\n");
}

static void test_reset(const char *ip, int port, int err) {
  int fd = connect_to(ip, port);
  write_all(fd, "x", 1);
  // Whatever arrived before the reset can be read; then the error, once.
  i64 r;
  while ((r = sys_read(fd, buf, sizeof buf)) > 0) {
  }
  EXPECT(r, -err);
  if (err) EXPECT(sys_read(fd, buf, sizeof buf), 0);
  // A reset the backend reports as an orderly close (wisp-js) is one to the box: the first write goes through.
  else EXPECT(sys_sendto(fd, "y", 1, MSG_NOSIGNAL, NULL, 0), 1);
  EXPECT(sys_sendto(fd, "y", 1, MSG_NOSIGNAL, NULL, 0), -EPIPE);
  sys_close(fd);
  print("reset ok\n");
}

/** Waits for a connection that connect() accepted to fail, and checks the error. */
static void expect_failure(int fd, int err) {
  struct kpollfd p = {fd, POLLIN, 0};
  EXPECT(sys_poll(&p, 1, 10000), 1);
  CHECK(p.revents & POLLERR);
  EXPECT(so_error(fd), err);
  EXPECT(so_error(fd), 0);
}

// A backend that cannot tell when a connection is made (Wisp) lets connect()
// succeed and reports the failure right after, as an error on the socket.
static void test_expect(const char *ip, int port, int err) {
  struct ksockaddr_in a;
  make_addr(&a, ip, port);
  int fd = tcp_socket(0);
  i64 r = sys_connect(fd, &a, sizeof a);
  if (r == 0) {
    expect_failure(fd, err);
  } else {
    EXPECT(r, -err);
    // The socket can try again after a failure.
    EXPECT(sys_connect(fd, &a, sizeof a), -err);
  }
  sys_close(fd);
  fd = tcp_socket(SOCK_NONBLOCK);
  r = sys_connect(fd, &a, sizeof a);
  if (r == -EINPROGRESS) {
    struct kpollfd p = {fd, POLLOUT, 0};
    EXPECT(sys_poll(&p, 1, 10000), 1);
    int e = so_error(fd);
    if (e == 0) expect_failure(fd, err);
    else EXPECT(e, err);
  } else {
    EXPECT(r, -err);
  }
  sys_close(fd);
  print("expect ok\n");
}

// --- DNS ---------------------------------------------------------------------------------

/** Builds a query for `name` with record type `type`; returns its length. */
static usize dns_query(u8 *q, u16 id, const char *name, u16 type) {
  memset(q, 0, 12);
  q[0] = (u8)(id >> 8), q[1] = (u8)id;
  q[2] = 0x01; // RD
  q[5] = 1;    // one question
  usize n = 12;
  while (*name) {
    usize len = 0;
    while (name[len] && name[len] != '.') len++;
    q[n++] = (u8)len;
    memcpy(q + n, name, len);
    n += len;
    name += len;
    if (*name == '.') name++;
  }
  q[n++] = 0;
  q[n++] = (u8)(type >> 8), q[n++] = (u8)type;
  q[n++] = 0, q[n++] = 1; // class IN
  return n;
}

/** Checks an answer to dns_query(): id, no error, and the first record (of `type`, 0: none), which it returns. */
static const u8 *dns_check(const u8 *r, usize len, usize qlen, u16 id, int type) {
  CHECK(len >= 12);
  CHECK(r[0] == (u8)(id >> 8) && r[1] == (u8)id);
  CHECK(r[2] & 0x80); // a response
  EXPECT(r[3] & 0xf, 0);
  u16 ancount = (u16)(r[6] << 8 | r[7]);
  if (!type) {
    EXPECT(ancount, 0);
    return NULL;
  }
  CHECK(ancount >= 1);
  const u8 *a = r + qlen;                                      // the question is echoed as sent
  CHECK(a[0] == 0xc0 && a[1] == 12);                           // name: a pointer to the question
  CHECK(a[2] == 0 && a[3] == type && a[4] == 0 && a[5] == 1); // type, IN
  return a;
}

/** One query over UDP to the box's DNS server; returns the answer's length. */
static usize dns_udp(const u8 *q, usize qlen, u8 *r, usize cap) {
  struct ksockaddr_in server, from;
  make_addr(&server, "10.0.2.3", 53);
  int fd = (int)sys_socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(fd >= 0);
  EXPECT(sys_sendto(fd, q, qlen, 0, &server, sizeof server), qlen);
  struct kpollfd p = {fd, POLLIN, 0};
  EXPECT(sys_poll(&p, 1, 10000), 1);
  usize flen = sizeof from;
  i64 n = sys_recvfrom(fd, r, cap, 0, &from, &flen);
  CHECK(n > 0);
  // The answer comes from where the query went (resolvers check that).
  CHECK(flen == sizeof from && !memcmp(&from, &server, sizeof from));
  sys_close(fd);
  return (usize)n;
}

/** Resolves NAME to an IPv4 address with the box's DNS server. */
static void dns_resolve(const char *name, u8 addr[4]) {
  static u8 q[512], r[1024];
  usize qlen = dns_query(q, 0x1234, name, 1);
  usize n = dns_udp(q, qlen, r, sizeof r);
  const u8 *a = dns_check(r, n, qlen, 0x1234, 1);
  CHECK(a[10] == 0 && a[11] == 4);
  memcpy(addr, a + 12, 4);
}

/** Writes an address as "a.b.c.d" (reversed: "d.c.b.a", for in-addr.arpa) and returns the end. */
static char *put_quad(char *p, const u8 v[4], int reverse) {
  for (int k = 0; k < 4; k++) {
    u8 b = v[reverse ? 3 - k : k];
    if (b >= 100) *p++ = (char)('0' + b / 100);
    if (b >= 10) *p++ = (char)('0' + b / 10 % 10);
    *p++ = (char)('0' + b % 10);
    if (k < 3) *p++ = '.';
  }
  *p = 0;
  return p;
}

static void test_dns(const char *name, const char *ip) {
  static u8 q[512], r[1024];
  u8 got[4], want[4];
  dns_resolve(name, got);
  if (!strcmp(ip, "standin")) {
    // A stand-in address for the name, from 198.18.0.0/15 ...
    CHECK(got[0] == 198 && (got[1] == 18 || got[1] == 19));
    // ... and the PTR query for it gives the name back.
    char ptr[64];
    memcpy(put_quad(ptr, got, 1), ".in-addr.arpa", 14);
    usize qlen = dns_query(q, 0x1236, ptr, 12);
    usize n = dns_udp(q, qlen, r, sizeof r);
    const u8 *a = dns_check(r, n, qlen, 0x1236, 12);
    static u8 encoded[300];
    usize elen = dns_query(encoded, 0, name, 0) - 12 - 4; // the name as labels
    CHECK((usize)(a[10] << 8 | a[11]) == elen && !memcmp(a + 12, encoded + 12, elen));
  } else {
    parse_ip(ip, want);
    CHECK(!memcmp(got, want, 4));
  }
  // AAAA: never an address (the box has no IPv6 route).
  usize qlen = dns_query(q, 0x1235, name, 28);
  usize n = dns_udp(q, qlen, r, sizeof r);
  dns_check(r, n, qlen, 0x1235, 0);

  // TCP: each message preceded by its length; two queries on one connection.
  struct ksockaddr_in server;
  make_addr(&server, "10.0.2.3", 53);
  int fd = tcp_socket(0);
  EXPECT(sys_connect(fd, &server, sizeof server), 0);
  for (u16 id = 0x2000; id < 0x2002; id++) {
    qlen = dns_query(q + 2, id, name, 1);
    q[0] = (u8)(qlen >> 8), q[1] = (u8)qlen;
    write_all(fd, q, qlen + 2);
    u8 lenbuf[2];
    read_full(fd, lenbuf, 2);
    usize rlen = (usize)(lenbuf[0] << 8 | lenbuf[1]);
    CHECK(rlen <= sizeof r);
    read_full(fd, r, rlen);
    const u8 *a = dns_check(r, rlen, qlen, id, 1);
    CHECK(!memcmp(a + 12, got, 4));
  }
  sys_close(fd);
  print("dns ok\n");
}

static void test_dnsconnect(const char *name, int port) {
  u8 addr[4];
  dns_resolve(name, addr);
  char ip[16];
  put_quad(ip, addr, 0);
  int fd = connect_to(ip, port);
  // getpeername gives the address connected to.
  struct ksockaddr_in peer;
  usize len = sizeof peer;
  EXPECT(sys_getpeername(fd, &peer, &len), 0);
  CHECK(!memcmp(peer.addr, addr, 4));
  write_all(fd, "by name", 7);
  char reply[7];
  read_full(fd, reply, 7);
  CHECK(!memcmp(reply, "by name", 7));
  sys_close(fd);
  print("dnsconnect ok\n");
}

// --- UDP ---------------------------------------------------------------------------------

#define AF_INET6 10
#define SO_RCVTIMEO 20

struct ksockaddr_in6 {
  u16 family;
  u16 port;
  u32 flowinfo;
  u8 addr[16];
  u32 scope;
};

struct ktimeval {
  i64 sec, usec;
};

static int udp_socket(void) {
  int fd = (int)sys_socket(AF_INET, SOCK_DGRAM, 0);
  CHECK(fd >= 0);
  return fd;
}

static int is_box_address(const struct ksockaddr_in *a) {
  return a->family == AF_INET && a->addr[0] == 10 && a->addr[1] == 0 && a->addr[2] == 2 && a->addr[3] == 15;
}

/** Waits up to 10 s for a datagram and returns its length; it must come from `want`. */
static i64 udp_recv(int fd, void *b, usize cap, const struct ksockaddr_in *want) {
  struct kpollfd p = {fd, POLLIN, 0};
  EXPECT(sys_poll(&p, 1, 10000), 1);
  struct ksockaddr_in from;
  usize flen = sizeof from;
  i64 n = sys_recvfrom(fd, b, cap, 0, &from, &flen);
  CHECK(n >= 0);
  CHECK(flen == sizeof from && from.port == want->port && !memcmp(from.addr, want->addr, 4));
  return n;
}

/** Writes `v` in decimal at `p`; returns the end. */
static char *put_num(char *p, long v) {
  char digits[20];
  int n = 0;
  do digits[n++] = (char)('0' + v % 10);
  while ((v /= 10) > 0);
  while (n > 0) *p++ = digits[--n];
  *p = 0;
  return p;
}

static void test_udp(const char *ip, int port) {
  struct ksockaddr_in dest, name;
  make_addr(&dest, ip, port);
  // Unconnected: datagrams keep their boundaries (an empty one too), and the
  // replies come from where they went.
  int fd = udp_socket();
  EXPECT(sys_sendto(fd, "one", 3, 0, &dest, sizeof dest), 3);
  EXPECT(sys_sendto(fd, "two!", 4, 0, &dest, sizeof dest), 4);
  EXPECT(sys_sendto(fd, "", 0, 0, &dest, sizeof dest), 0);
  // An unbound socket that sends out of the box is bound to the box's address.
  usize len = sizeof name;
  EXPECT(sys_getsockname(fd, &name, &len), 0);
  CHECK(is_box_address(&name) && name.port != 0);
  u8 r[16];
  EXPECT(udp_recv(fd, r, sizeof r, &dest), 3);
  CHECK(!memcmp(r, "one", 3));
  EXPECT(udp_recv(fd, r, sizeof r, &dest), 4);
  CHECK(!memcmp(r, "two!", 4));
  EXPECT(udp_recv(fd, r, sizeof r, &dest), 0);
  // The largest datagram goes and comes back whole; one byte more does not go.
  for (u64 i = 0; i < 65507; i++) buf[i] = pattern(i);
  EXPECT(sys_sendto(fd, buf, 65507, 0, &dest, sizeof dest), 65507);
  EXPECT(udp_recv(fd, buf + 65536, 65536, &dest), 65507);
  CHECK(!memcmp(buf, buf + 65536, 65507));
  EXPECT(sys_sendto(fd, buf, 65508, 0, &dest, sizeof dest), -EMSGSIZE);
  // Port 0 is no destination (as Linux says).
  struct ksockaddr_in zero;
  make_addr(&zero, ip, 0);
  EXPECT(sys_sendto(fd, "x", 1, 0, &zero, sizeof zero), -EINVAL);
  sys_close(fd);

  // Connected, after binding to any address: the source address of the way
  // out becomes the socket's, until the association is dissolved.
  fd = udp_socket();
  struct ksockaddr_in any;
  make_addr(&any, "0.0.0.0", 0);
  EXPECT(sys_bind(fd, &any, sizeof any), 0);
  EXPECT(sys_connect(fd, &dest, sizeof dest), 0);
  len = sizeof name;
  EXPECT(sys_getsockname(fd, &name, &len), 0);
  CHECK(is_box_address(&name));
  struct ksockaddr_in peer;
  len = sizeof peer;
  EXPECT(sys_getpeername(fd, &peer, &len), 0);
  CHECK(peer.port == dest.port && !memcmp(peer.addr, dest.addr, 4));
  EXPECT(sys_write(fd, "conn", 4), 4);
  EXPECT(sys_read(fd, r, sizeof r), 4);
  CHECK(!memcmp(r, "conn", 4));
  struct ksockaddr_in unspec;
  memset(&unspec, 0, sizeof unspec);
  EXPECT(sys_connect(fd, &unspec, sizeof unspec), 0);
  len = sizeof name;
  EXPECT(sys_getsockname(fd, &name, &len), 0);
  CHECK(name.addr[0] == 0 && name.addr[3] == 0);
  sys_close(fd);

  // No IPv6 route out of the box.
  int fd6 = (int)sys_socket(AF_INET6, SOCK_DGRAM, 0);
  CHECK(fd6 >= 0);
  struct ksockaddr_in6 a6;
  memset(&a6, 0, sizeof a6);
  a6.family = AF_INET6;
  a6.port = htons((u16)port);
  a6.addr[0] = 0x20, a6.addr[1] = 0x01, a6.addr[2] = 0x0d, a6.addr[3] = 0xb8, a6.addr[15] = 1;
  EXPECT(sys_sendto(fd6, "x", 1, 0, &a6, sizeof a6), -ENETUNREACH);
  sys_close(fd6);
  print("udp ok\n");
}

/** One socket talks to N destinations (u0.test, u1.test, ... by name), each in turn, twice round. */
static void test_udpmany(int n, int port) {
  static u8 addrs[64][4];
  CHECK(n <= 64);
  for (int i = 0; i < n; i++) {
    char name[24] = "u";
    memcpy(put_num(name + 1, i), ".test", 6);
    dns_resolve(name, addrs[i]);
  }
  int fd = udp_socket();
  for (int round = 0; round < 2; round++) {
    for (int i = 0; i < n; i++) {
      struct ksockaddr_in d;
      make_addr(&d, "0.0.0.0", port);
      memcpy(d.addr, addrs[i], 4);
      u8 msg[3] = {'m', (u8)round, (u8)i}, r[8];
      EXPECT(sys_sendto(fd, msg, 3, 0, &d, sizeof d), 3);
      EXPECT(udp_recv(fd, r, sizeof r, &d), 3);
      CHECK(!memcmp(r, msg, 3));
    }
  }
  sys_close(fd);
  print("udpmany ok\n");
}

/**
 * Datagrams to IP PORT fail with ERR: at sendto, or (later, as an ICMP error)
 * on the next receive of a connected socket. A refusal by policy (EPERM) also
 * refuses later datagrams to the destination at once, from any socket.
 */
static void test_udpexpect(const char *ip, int port, int err) {
  struct ksockaddr_in a;
  make_addr(&a, ip, port);
  int fd = udp_socket();
  EXPECT(sys_connect(fd, &a, sizeof a), 0);
  i64 r = sys_write(fd, "x", 1);
  if (r == 1) {
    struct kpollfd p = {fd, POLLIN, 0};
    EXPECT(sys_poll(&p, 1, 10000), 1);
    u8 b[8];
    EXPECT(sys_read(fd, b, sizeof b), -err);
    // Reported once.
    EXPECT(so_error(fd), 0);
  } else {
    EXPECT(r, -err);
  }
  if (err == EPERM) EXPECT(sys_write(fd, "y", 1), -EPERM);
  sys_close(fd);
  if (err == EPERM) {
    // Unconnected: nothing is reported, but soon the destination is refused at once.
    fd = udp_socket();
    int tries = 0;
    while ((r = sys_sendto(fd, "z", 1, 0, &a, sizeof a)) == 1 && tries++ < 500) sleep_ms(10);
    EXPECT(r, -EPERM);
    sys_close(fd);
  }
  print("udpexpect ok\n");
}

/**
 * Asks the server for N datagrams of SIZE bytes at once ("flood N SIZE";
 * each starts with its index, little-endian, then the pattern), and reads
 * them only a second later: what did not fit was dropped, what is read is
 * whole, nothing waits forever, and the socket goes on working.
 */
static void test_udpflood(const char *ip, int port, int n, int size) {
  struct ksockaddr_in a;
  make_addr(&a, ip, port);
  int fd = udp_socket();
  EXPECT(sys_connect(fd, &a, sizeof a), 0);
  char req[48] = "flood ";
  char *p = put_num(req + 6, n);
  *p++ = ' ';
  p = put_num(p, size);
  EXPECT(sys_write(fd, req, (usize)(p - req)), p - req);
  sleep_ms(1000);
  struct ktimeval tv = {0, 300000};
  EXPECT(sys_setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv), 0);
  int got = 0;
  i64 bytes = 0;
  for (;;) {
    i64 r = sys_read(fd, buf, sizeof buf);
    if (r == -EAGAIN) break;
    EXPECT(r, size);
    u32 idx = (u32)buf[0] | (u32)buf[1] << 8 | (u32)buf[2] << 16 | (u32)buf[3] << 24;
    CHECK(idx < (u32)n);
    for (int i = 4; i < size; i++) CHECK(buf[i] == pattern(idx + (u64)i));
    got++;
    bytes += r;
  }
  CHECK(got >= 1 && got <= n);
  print("udpflood %d of %d (%l bytes)\n", got, n, bytes);
  // Still working.
  tv.sec = 10;
  EXPECT(sys_setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv), 0);
  EXPECT(sys_write(fd, "after", 5), 5);
  EXPECT(sys_read(fd, buf, sizeof buf), 5);
  CHECK(!memcmp(buf, "after", 5));
  sys_close(fd);
  print("udpflood ok\n");
}

static i64 now_us(void) {
  struct ktimespec ts;
  sys_clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.sec * 1000000 + ts.nsec / 1000;
}

/**
 * Measures an echo server: N round trips one after another (the mean time of
 * one), then a second of 64-byte datagrams with up to 32 in flight (how many
 * come back per second; lost ones are given up after 200 ms).
 */
static void test_udpbench(const char *ip, int port, int n) {
  struct ksockaddr_in a;
  make_addr(&a, ip, port);
  int fd = udp_socket();
  EXPECT(sys_connect(fd, &a, sizeof a), 0);
  u8 msg[64];
  memset(msg, 'b', sizeof msg);
  struct kpollfd p = {fd, POLLIN, 0};
  // The first opens the way (a stream, a lookup): not counted.
  EXPECT(sys_write(fd, msg, sizeof msg), 64);
  EXPECT(sys_poll(&p, 1, 10000), 1);
  EXPECT(sys_read(fd, buf, sizeof buf), 64);
  i64 t0 = now_us();
  for (int i = 0; i < n; i++) {
    EXPECT(sys_write(fd, msg, sizeof msg), 64);
    EXPECT(sys_poll(&p, 1, 10000), 1);
    EXPECT(sys_read(fd, buf, sizeof buf), 64);
  }
  i64 rtt = (now_us() - t0) / n;
  int inflight = 0;
  i64 back = 0;
  t0 = now_us();
  while (now_us() - t0 < 1000000) {
    while (inflight < 32) {
      EXPECT(sys_write(fd, msg, sizeof msg), 64);
      inflight++;
    }
    if (sys_poll(&p, 1, 200) != 1) {
      inflight = 0; // lost
      continue;
    }
    while (sys_recvfrom(fd, buf, sizeof buf, 0x40 /* MSG_DONTWAIT */, NULL, NULL) == 64) {
      back++;
      if (inflight > 0) inflight--;
    }
  }
  i64 rate = back * 1000000 / (now_us() - t0);
  sys_close(fd);
  print("udpbench: round trip %l us, %l datagrams/s\n", rtt, rate);
}

int app_main(int argc, char **argv) {
  if (argc < 3) {
    eprint("usage: outnet MODE ARGS...\n");
    return 2;
  }
  const char *mode = argv[1];
  int port = argc > 3 ? (int)num(argv[3]) : 0;
  if (!strcmp(mode, "echo")) test_echo(argv[2], port);
  else if (!strcmp(mode, "nonblock")) test_nonblock(argv[2], port);
  else if (!strcmp(mode, "upload") && argc > 4) test_upload(argv[2], port, (u64)num(argv[4]));
  else if (!strcmp(mode, "download") && argc > 5) test_download(argv[2], port, (u64)num(argv[4]), (int)num(argv[5]));
  else if (!strcmp(mode, "stall")) test_stall(argv[2], port);
  else if (!strcmp(mode, "halfclose")) test_halfclose(argv[2], port);
  else if (!strcmp(mode, "closewait")) test_closewait(argv[2], port);
  else if (!strcmp(mode, "reset") && argc > 4) test_reset(argv[2], port, (int)num(argv[4]));
  else if (!strcmp(mode, "expect") && argc > 4) test_expect(argv[2], port, (int)num(argv[4]));
  else if (!strcmp(mode, "dns") && argc > 3) test_dns(argv[2], argv[3]);
  else if (!strcmp(mode, "dnsconnect") && argc > 3) test_dnsconnect(argv[2], port);
  else if (!strcmp(mode, "udp")) test_udp(argv[2], port);
  else if (!strcmp(mode, "udpmany") && argc > 3) test_udpmany((int)num(argv[2]), port);
  else if (!strcmp(mode, "udpexpect") && argc > 4) test_udpexpect(argv[2], port, (int)num(argv[4]));
  else if (!strcmp(mode, "udpflood") && argc > 5) test_udpflood(argv[2], port, (int)num(argv[4]), (int)num(argv[5]));
  else if (!strcmp(mode, "udpbench") && argc > 4) test_udpbench(argv[2], port, (int)num(argv[4]));
  else {
    eprint("outnet: bad arguments\n");
    return 2;
  }
  return 0;
}
