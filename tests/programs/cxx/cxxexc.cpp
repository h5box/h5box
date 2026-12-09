// SPDX-License-Identifier: Apache-2.0 OR MIT
// C++ exceptions in a box (docs/dynamic-loading.md, C++ 异常): a static program
// built with wali-c++ -fwasm-exceptions and prepared with Asyncify (it forks
// and calls setjmp). Each subcommand prints "ok <what>" or "FAIL <what>"
// lines, and "destructor: <name>" whenever a Noisy object goes; the exit
// status is 1 if any failed. build.sh builds it (tests/integration/cxx.test.ts).
//
//   cxxexc throw         typed catch, a base class, catch (...) and rethrow, through destructors, nested, bad_alloc
//   cxxexc uncaught      an exception nobody catches: std::terminate says what it was, then abort()
//   cxxexc exec PROG     execve(PROG) with destructors on the stack: none of them runs (as on Linux)
//   cxxexc exit          exit() with destructors on the stack: none runs; static destructors and atexit do
//   cxxexc thread        pthread_exit() with destructors on the thread's stack: none runs (musl does not unwind)
//   cxxexc killed        exit() while another thread waits in read() with destructors on its stack
//   cxxexc fork          fork() outside a try block, inside one, deeper down; the child throws and catches
//   cxxexc forkcatch     fork() and setjmp() in a catch block, fork() in a destructor an exception runs: refused
//   cxxexc setjmp        setjmp/longjmp of C code over C++ frames with destructors and try blocks

#include <cerrno>
#include <csetjmp>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <new>
#include <pthread.h>
#include <stdexcept>
#include <string>
#include <sys/wait.h>
#include <unistd.h>

// clib.c: C code, built without exceptions.
extern "C" {
extern std::jmp_buf c_env;
void c_jump(int depth);
int c_library(int fail);
int c_call(int (*fn)(int), int x);
}

namespace {

int failures;

void check(bool good, const std::string &what) {
  std::printf("%s %s\n", good ? "ok" : "FAIL", what.c_str());
  if (!good) failures++;
}

struct Noisy {
  const char *name;
  ~Noisy() { std::printf("destructor: %s\n", name); }
};

struct AppError : std::runtime_error {
  int code;
  AppError(const char *what, int c) : std::runtime_error(what), code(c) {}
};

char *volatile kept;

[[gnu::noinline]] void thrower(int kind) {
  Noisy n{"thrower"};
  if (kind == 1) throw AppError("app", 42);
  if (kind == 2) throw std::runtime_error("boom " + std::to_string(kind));
  if (kind == 3) throw 7;
}

int throw_cmd() {
  try {
    thrower(1);
  } catch (const AppError &e) {
    check(e.code == 42 && !std::strcmp(e.what(), "app"), "a type of the program's own");
  }
  try {
    thrower(1);
  } catch (const std::exception &e) {
    check(!std::strcmp(e.what(), "app"), "caught as its base class");
  }
  try {
    thrower(2);
  } catch (const std::runtime_error &e) {
    check(!std::strcmp(e.what(), "boom 2"), "std::runtime_error");
  }
  try {
    try {
      thrower(3);
    } catch (...) {
      std::puts("catch (...), rethrowing");
      throw;
    }
  } catch (int v) {
    check(v == 7, "catch (...) and throw; then caught as int");
  }
  int seen = 0;
  try {
    Noisy outer{"outer"};
    try {
      Noisy inner{"inner"};
      thrower(2);
    } catch (const std::logic_error &) {
      seen = -1;
    }
  } catch (const std::runtime_error &) {
    seen = 1;
  }
  check(seen == 1, "past a handler for another type, through two frames with destructors");
  try {
    // More than a process may have (wali-cc's --max-memory is 2 GiB); kept, so that the compiler cannot drop it.
    kept = new char[0xf0000000u];
    check(false, "bad_alloc");
  } catch (const std::bad_alloc &) {
    check(true, "operator new throws std::bad_alloc when there is no memory");
  }
  try {
    c_call([](int x) -> int { throw AppError("through C", x); }, 5);
  } catch (const AppError &e) {
    check(e.code == 5, "through the frame of a C function (a callback that throws)");
  }
  try {
    thrower(0);
    check(true, "no exception, no handler");
  } catch (...) {
    check(false, "no exception, no handler");
  }
  return failures;
}

int uncaught_cmd() {
  Noisy n{"main of uncaught"};
  thrower(2);
  return 0;
}

int exec_cmd(const char *prog) {
  Noisy outer{"frame that calls execve"};
  try {
    Noisy inner{"inside try"};
    execl(prog, prog, "exec done", static_cast<char *>(nullptr));
  } catch (...) {
    std::puts("FAIL catch (...) caught the exec");
  }
  std::puts("FAIL execl returned");
  return 1;
}

Noisy static_noisy{"static object"};

int exit_cmd() {
  std::atexit([] { std::puts("atexit handler"); });
  Noisy n{"frame that calls exit"};
  try {
    Noisy inner{"inside try"};
    std::fflush(stdout);
    std::exit(3);
  } catch (...) {
    std::puts("FAIL catch (...) caught the exit");
  }
  return 1;
}

void *thread_exits(void *) {
  Noisy n{"thread's frame"};
  try {
    Noisy inner{"thread's try"};
    pthread_exit(nullptr);
  } catch (...) {
    std::puts("FAIL catch (...) caught pthread_exit");
  }
  return nullptr;
}

int thread_cmd() {
  pthread_t t;
  pthread_create(&t, nullptr, thread_exits, nullptr);
  pthread_join(t, nullptr);
  check(true, "joined a thread that called pthread_exit");
  return failures;
}

int killed_pipe[2];
int ready_pipe[2];

void *thread_reads(void *) {
  Noisy n{"waiting thread's frame"};
  try {
    char c = 'r';
    std::puts("thread waits");
    std::fflush(stdout);
    if (write(ready_pipe[1], &c, 1) != 1) std::puts("FAIL write");
    if (read(killed_pipe[0], &c, 1) >= 0) std::puts("FAIL read returned");
  } catch (...) {
    std::puts("FAIL catch (...) caught the end of the process");
  }
  return nullptr;
}

int killed_cmd() {
  if (pipe(killed_pipe) != 0 || pipe(ready_pipe) != 0) return 1;
  pthread_t t;
  pthread_create(&t, nullptr, thread_reads, nullptr);
  char c;
  if (read(ready_pipe[0], &c, 1) != 1) return 1;
  usleep(50000);
  std::puts("exiting");
  std::fflush(stdout);
  _exit(0);
}

// The child prints and exits with `code`; the parent checks it.
void reap(pid_t pid, int code, const std::string &what) {
  int st = 0;
  check(pid > 0 && waitpid(pid, &st, 0) == pid && WIFEXITED(st) && WEXITSTATUS(st) == code, what);
}

[[gnu::noinline]] pid_t fork_deeper() {
  Noisy n{"frame that forks"};
  return fork();
}

int fork_cmd() {
  pid_t pid = fork();
  if (pid == 0) {
    try {
      thrower(1);
    } catch (const AppError &e) {
      std::fflush(stdout);
      _exit(e.code == 42 ? 10 : 1);
    }
    _exit(1);
  }
  reap(pid, 10, "fork() outside a try block; the child throws and catches");
  try {
    Noisy in{"try block that forks"};
    pid = fork();
    if (pid == 0) thrower(1);
    reap(pid, 11, "fork() inside a try block; the child throws to its handler");
  } catch (const AppError &e) {
    std::fflush(stdout);
    _exit(11);
  }
  try {
    pid = fork_deeper();
    if (pid == 0) thrower(2);
    reap(pid, 12, "fork() in a function a try block called");
  } catch (const std::runtime_error &e) {
    std::fflush(stdout);
    _exit(12);
  }
  try {
    thrower(1);
  } catch (const AppError &e) {
    check(e.code == 42, "the parent still throws and catches");
  }
  return failures;
}

struct ForksWhenDestroyed {
  pid_t *pid;
  int *err;
  ~ForksWhenDestroyed() {
    errno = 0;
    *pid = fork();
    if (*pid == 0) _exit(15);
    *err = errno;
  }
};

// Asyncify cannot unwind from a catch block (nor from a cleanup an exception runs): fork() and setjmp() there
// are refused, as they are with the frame of a library without Asyncify on the stack. Linux would fork.
int forkcatch_cmd() {
  try {
    thrower(1);
  } catch (const AppError &e) {
    errno = 0;
    pid_t pid = fork();
    if (pid == 0) _exit(13);
    int err = errno;
    check(pid == -1 && err == ENOSYS, "fork() in a catch block fails with ENOSYS, and the program goes on");
    std::jmp_buf env;
    check(setjmp(env) == 0, "setjmp() in a catch block returns 0 (refused: a longjmp to it would end the process)");
  }
  pid_t pid = 0;
  int err = 0;
  try {
    ForksWhenDestroyed f{&pid, &err};
    thrower(3);
  } catch (int) {
  }
  check(pid == -1 && err == ENOSYS, "fork() in a destructor an exception runs fails with ENOSYS");
  pid = fork();
  if (pid == 0) _exit(14);
  reap(pid, 14, "fork() after the catch blocks works");
  return failures;
}

[[gnu::noinline]] void cpp_frames() {
  Noisy n{"C++ frame under the longjmp"};
  try {
    c_jump(3);
  } catch (...) {
    std::puts("FAIL catch (...) caught the longjmp");
  }
}

int setjmp_cmd() {
  int r = setjmp(c_env);
  if (r == 0) {
    cpp_frames();
    std::puts("FAIL longjmp did not happen");
  }
  check(r == 7, "longjmp of C code over C++ frames with a destructor and a try block");
  int a = 0, b = 0;
  try {
    Noisy n{"try block around a C library"};
    a = c_library(0);
    b = c_library(1);
  } catch (...) {
    std::puts("FAIL catch (...)");
  }
  check(a == 1 && b == -1, "setjmp and longjmp inside a C library called from a try block");
  try {
    thrower(1);
  } catch (const AppError &e) {
    check(e.code == 42, "exceptions after the jumps");
  }
  return failures;
}

}  // namespace

int main(int argc, char **argv) {
  setvbuf(stdout, nullptr, _IOLBF, 0);
  const char *c = argc > 1 ? argv[1] : "";
  int r;
  if (!std::strcmp(c, "throw")) r = throw_cmd();
  else if (!std::strcmp(c, "uncaught")) r = uncaught_cmd();
  else if (!std::strcmp(c, "exec") && argc > 2) r = exec_cmd(argv[2]);
  else if (!std::strcmp(c, "exit")) r = exit_cmd();
  else if (!std::strcmp(c, "thread")) r = thread_cmd();
  else if (!std::strcmp(c, "killed")) r = killed_cmd();
  else if (!std::strcmp(c, "fork")) r = fork_cmd();
  else if (!std::strcmp(c, "forkcatch")) r = forkcatch_cmd();
  else if (!std::strcmp(c, "setjmp")) r = setjmp_cmd();
  else {
    std::fprintf(stderr, "usage: cxxexc throw|uncaught|exec PROG|exit|thread|killed|fork|forkcatch|setjmp\n");
    return 2;
  }
  std::printf("%s: %d failure(s)\n", c, r);
  return r ? 1 : 0;
}
