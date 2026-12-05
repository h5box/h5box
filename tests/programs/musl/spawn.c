// Children that die of SIGABRT before they exec, or after: the children of
// fork(), vfork() and posix_spawn(). The parent must see each one killed by
// SIGABRT and must not be signalled itself. With `abort` as argument the
// program aborts (the posix_spawn case runs it so). Linux with glibc prints
// the same lines.
//
// wali-musl's vfork forks (WALI shares no address space), and a child of a
// bare fork system call kept the parent's thread id in its thread structure:
// abort() and raise() in it signalled the parent
// (patches/wali-musl-posix-spawn-fork.patch).
//
// Then what posix_spawn() gives its child, which the kernel starts without
// fork (the same patch: wali.SYS_h5box_spawn): file actions, the signal mask
// and what is ignored, POSIX_SPAWN_SETSIGMASK, SETSIGDEF, SETPGROUP, SETSID,
// the errors, posix_spawnp's PATH, system() and popen(). With `show` as
// argument the program prints what it was given (descriptors 3-9, directory,
// blocked and ignored signals, group and session) and exits with the next
// argument. The expected output, the same on Linux (run it in the foreground,
// with PATH reaching it and descriptors 3-9 closed), is spawn.expected.
//
// Built with the toolchain (see hello.c); the prepared binary is committed as
// tests/programs/bin/musl-spawn.wasm:
//
//   tools/toolchain/run.sh wali-cc -O2 -o musl-spawn.wasm tests/programs/musl/spawn.c
//   node tools/prepare-wasm.mjs musl-spawn.wasm tests/programs/bin/musl-spawn.wasm -O

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static volatile sig_atomic_t signalled;
static const char *self;

static void on_abort(int sig) {
  (void)sig;
  signalled++;
}

static void on_usr1(int sig) { (void)sig; }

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

static const struct {
  int sig;
  const char *name;
} SIGS[] = {{SIGINT, "INT"}, {SIGQUIT, "QUIT"}, {SIGUSR1, "USR1"}, {SIGUSR2, "USR2"}, {SIGTERM, "TERM"}};

// The child's side.
static int show(int argc, char **argv) {
  printf("  fds:");
  for (int fd = 3; fd < 10; fd++) {
    int flags = fcntl(fd, F_GETFD);
    if (flags >= 0) printf(" %d%s", fd, flags & FD_CLOEXEC ? "c" : "");
  }
  char cwd[256];
  printf(" cwd: %s blocked:", getcwd(cwd, sizeof cwd) ? cwd : strerror(errno));
  sigset_t mask;
  sigprocmask(SIG_BLOCK, 0, &mask);
  for (size_t i = 0; i < sizeof SIGS / sizeof SIGS[0]; i++)
    if (sigismember(&mask, SIGS[i].sig)) printf(" %s", SIGS[i].name);
  printf(" ignored:");
  for (size_t i = 0; i < sizeof SIGS / sizeof SIGS[0]; i++) {
    struct sigaction sa;
    sigaction(SIGS[i].sig, 0, &sa);
    if (sa.sa_handler == SIG_IGN) printf(" %s", SIGS[i].name);
  }
  pid_t me = getpid(), parent = getppid();
  pid_t pgid = getpgrp(), sid = getsid(0);
  printf(" group: %s session: %s\n", pgid == me ? "own" : pgid == getpgid(parent) ? "parent's" : "other",
         sid == me ? "own" : sid == getsid(parent) ? "parent's" : "other");
  return argc > 2 ? atoi(argv[2]) : 0;
}

// Starts `show` (found on PATH by posix_spawnp) with `fa` and `attr`, waits for it, says how it went; and that no
// child is left when it could not start.
static void spawn_show(const char *what, const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *attr) {
  char *args[] = {(char *)self, "show", "5", NULL};
  pid_t pid;
  printf("%s:\n", what);
  fflush(stdout);
  int e = posix_spawnp(&pid, self, fa, attr, args, environ);
  if (e) {
    printf("  %s, %s\n", strerror(e), waitpid(-1, NULL, WNOHANG) < 0 && errno == ECHILD ? "no child" : "a child!");
    return;
  }
  report("  then", pid);
}

static void spawn_path(const char *what, const char *path) {
  char *args[] = {(char *)path, NULL};
  pid_t pid;
  int e = posix_spawn(&pid, path, NULL, NULL, args, environ);
  printf("%s: %s\n", what, e ? strerror(e) : "started");
  if (!e) waitpid(pid, NULL, 0);
}

int main(int argc, char **argv) {
  self = argv[0];
  if (argc > 1 && strcmp(argv[1], "abort") == 0) abort();
  if (argc > 1 && strcmp(argv[1], "show") == 0) return show(argc, argv);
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
  signal(SIGABRT, SIG_DFL);
  if (chdir("/")) return 1;

  // File actions, in the order added, on what the child inherits (3 and 4 have FD_CLOEXEC).
  int p[2];
  if (pipe2(p, O_CLOEXEC)) return 1;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 6, "/tmp/h5box-spawn-test", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  posix_spawn_file_actions_adddup2(&fa, p[1], 7);      // a copy without FD_CLOEXEC
  posix_spawn_file_actions_adddup2(&fa, p[0], p[0]);   // onto itself: FD_CLOEXEC goes
  posix_spawn_file_actions_addclose(&fa, 9);           // not open: no error
  posix_spawn_file_actions_addchdir_np(&fa, "/tmp");
  spawn_show("file actions", &fa, NULL);
  posix_spawn_file_actions_destroy(&fa);
  close(p[0]);
  close(p[1]);

  // A failing action: its errno, and no child.
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 3, "/nonexistent/file", O_RDONLY, 0);
  spawn_show("an open that fails", &fa, NULL);
  posix_spawn_file_actions_destroy(&fa);
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, 20, 3);
  spawn_show("a dup2 of a closed descriptor", &fa, NULL);
  posix_spawn_file_actions_destroy(&fa);

  // The caller's mask and ignored signals; a handler goes back to the default.
  sigset_t block, old;
  sigemptyset(&block);
  sigaddset(&block, SIGUSR2);
  sigprocmask(SIG_BLOCK, &block, &old);
  signal(SIGINT, SIG_IGN);
  signal(SIGTERM, SIG_IGN);
  signal(SIGUSR1, on_usr1);
  spawn_show("the caller's signals", NULL, NULL);
  posix_spawnattr_t attr;
  posix_spawnattr_init(&attr);
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGQUIT);
  posix_spawnattr_setsigmask(&attr, &set);
  sigemptyset(&set);
  sigaddset(&set, SIGTERM);
  posix_spawnattr_setsigdefault(&attr, &set);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  spawn_show("SETSIGMASK and SETSIGDEF", NULL, &attr);
  posix_spawnattr_destroy(&attr);
  sigprocmask(SIG_SETMASK, &old, NULL);
  signal(SIGINT, SIG_DFL);
  signal(SIGTERM, SIG_DFL);
  signal(SIGUSR1, SIG_DFL);

  // Process group and session.
  posix_spawnattr_init(&attr);
  posix_spawnattr_setpgroup(&attr, 0);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP);
  spawn_show("SETPGROUP 0", NULL, &attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID);
  spawn_show("SETSID", NULL, &attr);
  posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETPGROUP);
  spawn_show("SETSID and SETPGROUP", NULL, &attr);
  posix_spawnattr_destroy(&attr);

  // What cannot be run.
  spawn_path("posix_spawn of a directory", "/tmp");
  int text = open("/tmp/h5box-spawn-text", O_WRONLY | O_CREAT | O_TRUNC, 0755);
  if (text < 0 || write(text, "echo not a program\n", 19) != 19) return 1;
  close(text);
  spawn_path("posix_spawn of text without #!", "/tmp/h5box-spawn-text");
  chmod("/tmp/h5box-spawn-text", 0644);
  spawn_path("posix_spawn of a file without x", "/tmp/h5box-spawn-text");
  char *nothing[] = {"h5box-no-such-program", NULL};
  e = posix_spawnp(&pid, nothing[0], NULL, NULL, nothing, environ);
  printf("posix_spawnp of a name not on PATH: %s\n", e ? strerror(e) : "started");
  unlink("/tmp/h5box-spawn-text");
  unlink("/tmp/h5box-spawn-test");

  // system() and popen() go through posix_spawn.
  int status = system("exit 3");
  printf("system: exited with %d\n", WIFEXITED(status) ? WEXITSTATUS(status) : -1);
  FILE *f = popen("echo from popen", "r");
  char line[64] = "";
  if (f && fgets(line, sizeof line, f)) printf("popen: %s", line);
  if (f) printf("pclose: %d\n", pclose(f));
  return 0;
}
