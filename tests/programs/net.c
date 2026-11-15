// Sockets: TCP over the pod's loopback, UNIX socket pairs, poll, shutdown.
#include "wali.h"

static void fill_addr(struct ksockaddr_in *a, int port) {
  memset(a, 0, sizeof *a);
  a->family = AF_INET;
  a->port = htons((u16)port);
  a->addr[0] = 127;
  a->addr[3] = 1;
}

int app_main(int argc, char **argv) {
  char buf[256];
  int st = 0;

  // A connected pair of UNIX sockets is a bidirectional pipe.
  int sv[2];
  CHECK(sys_socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0);
  CHECK(sys_write(sv[0], "ping", 4) == 4);
  CHECK(sys_read(sv[1], buf, sizeof buf) == 4 && !memcmp(buf, "ping", 4));
  CHECK(sys_write(sv[1], "pong", 4) == 4);
  CHECK(sys_read(sv[0], buf, sizeof buf) == 4 && !memcmp(buf, "pong", 4));
  // Closing one end gives the other end EOF.
  sys_close(sv[1]);
  CHECK(sys_read(sv[0], buf, sizeof buf) == 0);
  sys_close(sv[0]);
  print("socketpair ok\n");

  // Nothing listens yet: connection refused.
  struct ksockaddr_in addr;
  fill_addr(&addr, 7777);
  int c = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(c >= 0);
  CHECK(sys_connect(c, &addr, sizeof addr) == -ECONNREFUSED);
  sys_close(c);

  // There is no route out of the pod.
  struct ksockaddr_in far;
  fill_addr(&far, 80);
  far.addr[0] = 93, far.addr[1] = 184, far.addr[2] = 216, far.addr[3] = 34;
  c = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(sys_connect(c, &far, sizeof far) == -ENETUNREACH);
  sys_close(c);

  // A TCP server and a client in another process.
  int srv = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(srv >= 0);
  CHECK(sys_bind(srv, &addr, sizeof addr) == 0);
  CHECK(sys_listen(srv, 8) == 0);

  // A second bind to the same port fails.
  int dup = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(sys_bind(dup, &addr, sizeof addr) == -EADDRINUSE);
  sys_close(dup);

  struct ksockaddr_in name;
  usize namelen = sizeof name;
  CHECK(sys_getsockname(srv, &name, &namelen) == 0);
  CHECK(namelen == sizeof name && name.family == AF_INET && name.port == htons(7777));

  // poll() reports the listening socket readable once a client connects.
  struct kpollfd pfd = {srv, POLLIN, 0};
  CHECK(sys_poll(&pfd, 1, 0) == 0);

  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    sys_close(srv);
    int s = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
    CHECK(sys_connect(s, &addr, sizeof addr) == 0);
    CHECK(sys_write(s, "hello server", 12) == 12);
    sys_shutdown(s, SHUT_WR);
    char reply[64];
    i64 n = sys_read(s, reply, sizeof reply);
    CHECK(n == 12 && !memcmp(reply, "HELLO SERVER", 12));
    CHECK(sys_read(s, reply, sizeof reply) == 0);
    exit(0);
  }
  CHECK(sys_poll(&pfd, 1, 5000) == 1 && (pfd.revents & POLLIN));
  struct ksockaddr_in peer;
  usize peerlen = sizeof peer;
  int conn = (int)sys_accept(srv, &peer, &peerlen);
  CHECK(conn >= 0);
  CHECK(peer.family == AF_INET && peer.addr[0] == 127);
  i64 total = 0, n;
  while ((n = sys_read(conn, buf + total, sizeof buf - (usize)total)) > 0) total += n;
  CHECK(total == 12);
  for (int i = 0; i < 12; i++)
    if (buf[i] >= 'a' && buf[i] <= 'z') buf[i] -= 32;
  CHECK(sys_write(conn, buf, 12) == 12);
  sys_close(conn);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 0);
  print("tcp ok\n");

  // A large transfer exercises flow control (more than the socket buffer).
  pid = (int)sys_fork();
  if (pid == 0) {
    int s = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
    CHECK(sys_connect(s, &addr, sizeof addr) == 0);
    static char chunk[8192];
    for (usize i = 0; i < sizeof chunk; i++) chunk[i] = (char)(i * 7);
    for (int i = 0; i < 256; i++) {
      usize off = 0;
      while (off < sizeof chunk) {
        i64 w = sys_write(s, chunk + off, sizeof chunk - off);
        CHECK(w > 0);
        off += (usize)w;
      }
    }
    exit(0);
  }
  conn = (int)sys_accept(srv, NULL, NULL);
  CHECK(conn >= 0);
  static char big[16384];
  i64 received = 0;
  u32 sum = 0;
  while ((n = sys_read(conn, big, sizeof big)) > 0) {
    for (i64 i = 0; i < n; i++) sum += (u8)big[i];
    received += n;
  }
  CHECK(received == 256 * 8192);
  u32 expect = 0;
  for (usize i = 0; i < 8192; i++) expect += (u8)(i * 7);
  CHECK(sum == expect * 256);
  sys_close(conn);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid && WEXITSTATUS(st) == 0);
  print("bulk ok\n");

  // Writing to a connection whose peer is gone: EPIPE (SIGPIPE ignored).
  set_handler(SIGPIPE, (void (*)(int))SIG_IGN, 0);
  pid = (int)sys_fork();
  if (pid == 0) {
    int s = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
    CHECK(sys_connect(s, &addr, sizeof addr) == 0);
    exit(0);
  }
  conn = (int)sys_accept(srv, NULL, NULL);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(sys_read(conn, buf, sizeof buf) == 0);
  CHECK(sys_write(conn, "x", 1) == -EPIPE);
  sys_close(conn);

  // A non-blocking accept with no pending connection.
  int nb = (int)sys_socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
  fill_addr(&addr, 7778);
  CHECK(sys_bind(nb, &addr, sizeof addr) == 0 && sys_listen(nb, 1) == 0);
  CHECK(sys_accept(nb, NULL, NULL) == -EAGAIN);
  sys_close(nb);
  sys_close(srv);

  // Once closed, the port can be bound again.
  fill_addr(&addr, 7777);
  srv = (int)sys_socket(AF_INET, SOCK_STREAM, 0);
  CHECK(sys_bind(srv, &addr, sizeof addr) == 0);
  sys_close(srv);

  print("net ok\n");
  return 0;
}
