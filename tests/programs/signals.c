// Signals: handlers, masks, default actions, EINTR and SA_RESTART.
#include "wali.h"

static volatile int got;
static volatile int chld;
static volatile int usr2;

static void on_usr1(int sig) { got = sig; }
static void on_chld(int sig) { chld++; }
static void on_usr2(int sig) { usr2++; }

int app_main(int argc, char **argv) {
  int st = 0;
  char c;

  // A handler runs when the process signals itself.
  set_handler(SIGUSR1, on_usr1, 0);
  CHECK(sys_kill((int)sys_getpid(), SIGUSR1) == 0);
  CHECK(got == SIGUSR1);
  print("handler ran\n");

  // 1 is Linux's SIG_IGN but here a function: this table starts at 1, so
  // one of the handlers is at index 1, and installing 1 installs it rather
  // than ignoring the signal (sigign.c has no function there).
  CHECK((usize)on_usr1 == 1 || (usize)on_chld == 1 || (usize)on_usr2 == 1);
  got = 0;
  set_handler(SIGUSR1, (void (*)(int))1, 0);
  CHECK(sys_kill((int)sys_getpid(), SIGUSR1) == 0);
  CHECK(got + chld + usr2 > 0);
  got = chld = usr2 = 0;
  set_handler(SIGUSR1, on_usr1, 0);

  // A blocked signal stays pending until it is unblocked.
  got = 0;
  u64 set = SIGMASK(SIGUSR1), old = 0;
  CHECK(sys_rt_sigprocmask(SIG_BLOCK, &set, &old, 8) == 0);
  CHECK(sys_kill((int)sys_getpid(), SIGUSR1) == 0);
  CHECK(got == 0);
  CHECK(sys_rt_sigprocmask(SIG_SETMASK, &old, NULL, 8) == 0);
  CHECK(got == SIGUSR1);
  print("mask ok\n");

  // An ignored signal is discarded.
  set_handler(SIGUSR2, (void (*)(int))SIG_IGN, 0);
  CHECK(sys_kill((int)sys_getpid(), SIGUSR2) == 0);

  // The default action of SIGTERM terminates a child, even one that is
  // sleeping in the kernel.
  int pid = (int)sys_fork();
  CHECK(pid >= 0);
  if (pid == 0) {
    for (;;) sleep_ms(1000);
  }
  sleep_ms(30);
  CHECK(sys_kill(pid, SIGTERM) == 0);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGTERM);
  print("default action ok\n");

  // SIGKILL cannot be caught, and works on a busy (non-syscalling) process.
  pid = (int)sys_fork();
  if (pid == 0) {
    set_handler(SIGTERM, on_usr1, 0);
    volatile unsigned spin = 0;
    for (;;) spin++;
  }
  sleep_ms(30);
  CHECK(sys_kill(pid, SIGKILL) == 0);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  CHECK(WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
  print("sigkill ok\n");

  // A signal interrupts a blocking read with EINTR...
  int fds[2];
  CHECK(sys_pipe(fds) == 0);
  set_handler(SIGCHLD, on_chld, 0);
  pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(30);
    exit(0);
  }
  CHECK(sys_read(fds[0], &c, 1) == -EINTR);
  CHECK(chld == 1);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  print("eintr ok\n");

  // ...unless the handler was installed with SA_RESTART.
  set_handler(SIGCHLD, (void (*)(int))SIG_DFL, 0);
  set_handler(SIGUSR2, on_usr2, SA_RESTART);
  pid = (int)sys_fork();
  if (pid == 0) {
    sleep_ms(30);
    sys_kill((int)sys_getppid(), SIGUSR2);
    sleep_ms(30);
    sys_write(fds[1], "z", 1);
    exit(0);
  }
  CHECK(sys_read(fds[0], &c, 1) == 1);
  CHECK(c == 'z' && usr2 == 1);
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid);
  print("restart ok\n");

  // Handlers survive fork but are reset by exec; dispositions are per process.
  got = 0;
  pid = (int)sys_fork();
  if (pid == 0) {
    sys_kill((int)sys_getpid(), SIGUSR1);
    exit(got == SIGUSR1 ? 0 : 1);
  }
  CHECK(sys_wait4(pid, &st, 0, NULL) == pid && WEXITSTATUS(st) == 0);
  CHECK(got == 0);

  print("signals ok\n");
  return 0;
}
