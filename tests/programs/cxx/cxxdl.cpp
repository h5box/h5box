// SPDX-License-Identifier: Apache-2.0 OR MIT
// C++ exceptions across shared libraries (docs/dynamic-loading.md, C++ 异常):
// a program built with wali-c++ -fwasm-exceptions -rdynamic that loads
// libcxa.so and libcxb.so (which needs libcxa.so) from DIR. Each library has
// its own libc++ and its own copy of every type_info. Prints "ok"/"FAIL"
// lines; the exit status is 1 if any failed.
//
//   cxxdl cross DIR      a library throws and catches; it throws and the program catches; the program throws
//                        (a callback) and the library catches; one library throws and another catches; by
//                        type: the program's own and std::runtime_error, std::out_of_range from libc++, int;
//                        catch (...) and rethrow in a library; dynamic_cast across modules; in a thread
//   cxxdl fork DIR       the forked child of a program that loaded them throws and catches across them
//   cxxdl uncaught DIR   an exception a library throws that nobody catches: std::terminate, abort()

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <pthread.h>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include "cxxlib.h"

namespace {

int failures;

void check(bool good, const std::string &what) {
  std::printf("%s %s\n", good ? "ok" : "FAIL", what.c_str());
  if (!good) failures++;
}

void main_throw(int kind) {
  if (kind == 1) throw AppError("from the program", 42);
  if (kind == 2) throw std::runtime_error("runtime_error from the program");
  if (kind == 3) throw 7;
}

struct Lib {
  Thrower a_throw;
  int (*a_catch_own)(int);
  int (*a_catch)(Thrower, int);
  void (*a_rethrow)(Thrower, int);
  int (*a_rethrown)();
  Shape *(*a_square)();
  int (*a_is_square)(Shape *);
  void (*a_uncaught)();
  int (*b_catch_from_a)(int);
  int (*b_is_square_from_a)();
};
Lib lib;

template <typename T>
void sym(void *h, const char *name, T &out) {
  out = reinterpret_cast<T>(dlsym(h, name));
  if (!out) {
    std::printf("FAIL dlsym %s: %s\n", name, dlerror());
    std::exit(1);
  }
}

void load(const std::string &dir) {
  void *a = dlopen((dir + "/libcxa.so").c_str(), RTLD_NOW);
  void *b = a ? dlopen((dir + "/libcxb.so").c_str(), RTLD_NOW) : nullptr;
  if (!a || !b) {
    std::printf("FAIL dlopen: %s\n", dlerror());
    std::exit(1);
  }
  sym(a, "a_throw", lib.a_throw);
  sym(a, "a_catch_own", lib.a_catch_own);
  sym(a, "a_catch", lib.a_catch);
  sym(a, "a_rethrow", lib.a_rethrow);
  sym(a, "a_rethrown", lib.a_rethrown);
  sym(a, "a_square", lib.a_square);
  sym(a, "a_is_square", lib.a_is_square);
  sym(a, "a_uncaught", lib.a_uncaught);
  sym(b, "b_catch_from_a", lib.b_catch_from_a);
  sym(b, "b_is_square_from_a", lib.b_is_square_from_a);
}

int cross() {
  check(lib.a_catch_own(1) == 42 && lib.a_catch_own(2) == -1 && lib.a_catch_own(3) == 7 && lib.a_catch_own(4) == -2,
        "the library throws and catches its own");
  check(classify(lib.a_throw, 1) == 42, "the library throws, the program catches its own type (AppError)");
  check(classify(lib.a_throw, 2) == -1, "the library throws, the program catches std::runtime_error");
  check(classify(lib.a_throw, 3) == 7, "the library throws, the program catches int");
  try {
    lib.a_throw(4);
  } catch (const std::out_of_range &) {
    check(true, "the library's libc++ throws std::out_of_range, the program catches it by type");
  } catch (...) {
    check(false, "the library's libc++ throws std::out_of_range, the program catches it by type");
  }
  try {
    lib.a_throw(2);
  } catch (const std::exception &e) {
    check(!std::strcmp(e.what(), "runtime_error from libcxa"), "caught as std::exception, what() from the library");
  }
  check(lib.a_catch(main_throw, 1) == 42 && lib.a_catch(main_throw, 2) == -1 && lib.a_catch(main_throw, 3) == 7,
        "the program throws in a callback, the library catches by type");
  check(lib.b_catch_from_a(1) == 42 && lib.b_catch_from_a(2) == -1 && lib.b_catch_from_a(4) == -2,
        "one library throws, another catches by type");
  try {
    lib.a_rethrow(main_throw, 1);
  } catch (const AppError &e) {
    check(e.code == 42 && lib.a_rethrown() == 1, "the library catches (...) and rethrows what the program threw");
  }
  Shape *s = lib.a_square();
  check(dynamic_cast<Square *>(s) != nullptr && s->sides() == 4, "dynamic_cast in the program of what the library made");
  delete s;
  Square mine;
  Shape *m = &mine;
  check(lib.a_is_square(m) == 1, "dynamic_cast in the library of what the program made");
  check(lib.b_is_square_from_a() == 1, "dynamic_cast in one library of what another made");
  pthread_t t;
  int in_thread = 0;
  pthread_create(
      &t, nullptr,
      [](void *p) -> void * {
        *static_cast<int *>(p) = classify(lib.a_throw, 1) == 42 && lib.a_catch(main_throw, 2) == -1;
        return nullptr;
      },
      &in_thread);
  pthread_join(t, nullptr);
  check(in_thread == 1, "the same in a thread");
  return failures;
}

int forked() {
  pid_t pid = fork();
  if (pid == 0) {
    int good = classify(lib.a_throw, 1) == 42 && lib.a_catch(main_throw, 2) == -1 && lib.b_catch_from_a(1) == 42;
    std::fflush(stdout);
    _exit(good ? 10 : 1);
  }
  int st = 0;
  check(pid > 0 && waitpid(pid, &st, 0) == pid && WIFEXITED(st) && WEXITSTATUS(st) == 10,
        "the forked child throws and catches across the libraries");
  check(classify(lib.a_throw, 1) == 42, "so does the parent after the fork");
  return failures;
}

}  // namespace

int main(int argc, char **argv) {
  setvbuf(stdout, nullptr, _IOLBF, 0);
  if (argc < 3) {
    std::fprintf(stderr, "usage: cxxdl cross|fork|uncaught DIR\n");
    return 2;
  }
  load(argv[2]);
  const char *c = argv[1];
  int r;
  if (!std::strcmp(c, "cross")) r = cross();
  else if (!std::strcmp(c, "fork")) r = forked();
  else if (!std::strcmp(c, "uncaught")) {
    lib.a_uncaught();
    r = 1;
  } else return 2;
  std::printf("%s: %d failure(s)\n", c, r);
  return r ? 1 : 0;
}
