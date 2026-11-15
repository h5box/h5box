// Process management: fork, wait, pipes, exec, exit statuses.
#include "wali.h"

static int shared = 1;

static void read_all(int fd, char *buf, usize cap) {
  usize len = 0;
  i64 n;
  while (len < cap - 1 && (n = sys_read(fd, buf + len, cap - 1 - len)) > 0) len += (usize)n;
  buf[len] = 0;
}

int app_main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "child")) {
    print("child argv2=%s FOO=%s HOME=%s\n", argv[2], getenv("FOO"), getenv("HOME"));
    return 7;
  }

  int st = 0;
  char buf[256];

  // Where this program lives, so it can exec itself.
  static char self[256];
  i64 self_len = sys_readlink("/proc/self/exe", self, sizeof self - 1);
  CHECK(self_len > 0);
  self[self_len] = 0;

  // fork + exit status.
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) exit(42);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 42);
  print("fork+wait ok\n");

  // The child gets a private copy of memory and its own pid.
  int fds[2];
  CHECK(sys_pipe(fds) == 0);
  volatile int local = 5;
  int parent = (int)sys_getpid();
  pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    sys_close(fds[0]);
    shared = 99;
    local += 1;
    out_fd = fds[1];
    print("child sees shared=%d local=%d newpid=%d ppid_ok=%d", shared, local, sys_getpid() != parent,
          sys_getppid() == parent);
    exit(0);
  }
  sys_close(fds[1]);
  read_all(fds[0], buf, sizeof buf);
  sys_close(fds[0]);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid && WEXITSTATUS(st) == 0);
  CHECK(shared == 1 && local == 5);
  print("%s\n", buf);

  // fork + exec with arguments, environment and redirected stdout.
  CHECK(sys_pipe(fds) == 0);
  pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    sys_dup2(fds[1], 1);
    sys_close(fds[0]);
    sys_close(fds[1]);
    char *av[] = {"procs", "child", "arg two", NULL};
    char *ev[] = {"FOO=bar", NULL};
    sys_execve(self, av, ev);
    exit(127);
  }
  sys_close(fds[1]);
  read_all(fds[0], buf, sizeof buf);
  sys_close(fds[0]);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFEXITED(st) && WEXITSTATUS(st) == 7);
  print("exec: %s", buf);

  // exec of a missing program fails and the child carries on.
  pid = (int)sys_fork();
  if (pid == 0) {
    char *av[] = {"nope", NULL};
    i64 r = sys_execve("/bin/nope", av, environ);
    exit(r == -ENOENT ? 5 : 6);
  }
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid && WEXITSTATUS(st) == 5);

  // Close-on-exec descriptors do not survive exec; others do.
  CHECK(sys_pipe(fds) == 0);
  pid = (int)sys_fork();
  if (pid == 0) {
    sys_fcntl(fds[0], 2 /* F_SETFD */, 1 /* FD_CLOEXEC */);
    sys_dup2(fds[1], 1);
    char *av[] = {"procs", "child", "cloexec", NULL};
    sys_execve(self, av, environ);
    exit(127);
  }
  sys_close(fds[1]);
  read_all(fds[0], buf, sizeof buf);
  sys_close(fds[0]);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid && WEXITSTATUS(st) == 7);

  // wait() semantics.
  CHECK(sys_wait4(-1, &st, 0, NULL) == -ECHILD);
  pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(50);
    exit(1);
  }
  CHECK(sys_wait4(pid, &st, WNOHANG, NULL) == 0);
  CHECK(sys_wait4(-1, &st, 0, NULL) == pid);

  // Several children at once.
  int sum = 0;
  for (int i = 1; i <= 5; i++) {
    pid = (int)sys_fork();
    CHECK(pid >= 0);
    if (pid == 0) exit(i);
  }
  for (int i = 0; i < 5; i++) {
    CHECK(sys_wait4(-1, &st, 0, NULL) > 0);
    sum += WEXITSTATUS(st);
  }
  CHECK(sum == 15);

  // A grandchild: fork inside a forked child.
  pid = (int)sys_fork();
  if (pid == 0) {
    int g = (int)sys_fork();
    if (g == 0) exit(9);
    int gst = 0;
    sys_wait4(g, &gst, 0, NULL);
    exit(WEXITSTATUS(gst) + 1);
  }
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid && WEXITSTATUS(st) == 10);

  // EPIPE / SIGPIPE: writing to a pipe with no reader kills the writer.
  CHECK(sys_pipe(fds) == 0);
  sys_close(fds[0]);
  pid = (int)sys_fork();
  if (pid == 0) {
    sys_write(fds[1], "x", 1);
    exit(0);
  }
  sys_close(fds[1]);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGPIPE);

  print("procs ok\n");
  return 0;
}
