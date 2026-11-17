// Children that die of SIGABRT before they exec, or after: the children of
// fork(), vfork() and posix_spawn(). The parent must see each one killed by
// SIGABRT and must not be signalled itself. With `abort` as argument the
// program aborts (the posix_spawn case runs it so). Linux with glibc prints
// the same lines.
//
// wali-musl's vfork and posix_spawn fork (WALI shares no address space), and
// a child of a bare fork system call kept the parent's thread id in its
// thread structure: abort() and raise() in it signalled the parent
// (patches/wali-musl-posix-spawn-fork.patch).
//
// Built with the toolchain (see hello.c); the prepared binary is committed as
// tests/programs/bin/musl-spawn.wasm:
//
//   tools/toolchain/run.sh wali-cc -O2 -o musl-spawn.wasm tests/programs/musl/spawn.c
//   node tools/prepare-wasm.mjs musl-spawn.wasm tests/programs/bin/musl-spawn.wasm -O

#include <errno.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static volatile sig_atomic_t signalled;

static void on_abort(int sig) {
  (void)sig;
  signalled++;
}

static void report(const char *how, pid_t pid) {
  int status;
  if (pid < 0) {
    printf("%s: %s\n", how, strerror(errno));
    return;
  }
  while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
  }
  if (WIFSIGNALED(status)) printf("%s: killed by %s\n", how, WTERMSIG(status) == SIGABRT ? "SIGABRT" : strsignal(WTERMSIG(status)));
  else printf("%s: exited with %d\n", how, WEXITSTATUS(status));
}

int main(int argc, char **argv) {
  if (argc > 1 && strcmp(argv[1], "abort") == 0) abort();
  // Counts SIGABRTs that reach the parent. Each child restores the default action first: on Linux
  // a vfork child shares the parent's memory, and a handler run there would count in it.
  signal(SIGABRT, on_abort);

  pid_t pid = fork();
  if (pid == 0) signal(SIGABRT, SIG_DFL), abort();
  report("fork", pid);

  pid = vfork();
  if (pid == 0) signal(SIGABRT, SIG_DFL), abort();
  report("vfork", pid);

  char *args[] = {argv[0], "abort", NULL};
  int e = posix_spawnp(&pid, argv[0], NULL, NULL, args, environ);
  if (e) errno = e, pid = -1;
  report("posix_spawn", pid);

  char *missing[] = {"/nonexistent/program", NULL};
  e = posix_spawn(&pid, missing[0], NULL, NULL, missing, environ);
  printf("posix_spawn of a missing program: %s\n", e ? strerror(e) : "started");
  if (!e) waitpid(pid, NULL, 0);

  printf("the parent was signalled %d times\n", (int)signalled);
  return 0;
}
