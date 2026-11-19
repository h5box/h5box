// C++ exceptions in a box (question 10), a static program built against a
// libc++abi and libunwind with WebAssembly exceptions (build-cxx.sh):
//
//   cxxexc            throw and catch: typed, catch (...), rethrow, through a destructor
//   cxxexc exec       execve() with destructors on the stack: h5box unwinds the old
//                     image with a JavaScript exception, and the cleanup handlers
//                     (catch_all) run on the way: which destructors print?

#include <cstdio>
#include <stdexcept>
#include <string>
#include <unistd.h>

struct Noisy {
  const char *name;
  ~Noisy() {
    std::printf("destructor: %s\n", name);
    std::fflush(stdout);
  }
};

[[gnu::noinline]] static void thrower(int x) {
  if (x) throw std::runtime_error("boom " + std::to_string(x));
}

int main(int argc, char **argv) {
  setvbuf(stdout, nullptr, _IOLBF, 0);
  if (argc > 1 && std::string(argv[1]) == "exec") {
    Noisy outer{"frame that calls execve"};
    try {
      Noisy inner{"inside try"};
      execl("/bin/echo", "echo", "exec done", static_cast<char *>(nullptr));
    } catch (...) {
      std::puts("catch (...) caught the exec");
    }
    std::puts("FAIL execl returned");
    return 1;
  }
  int ok = 0;
  try {
    Noisy a{"a, unwound by a C++ exception"};
    thrower(3);
  } catch (const std::exception &e) {
    std::printf("caught: %s\n", e.what());
    ok++;
  }
  try {
    try {
      thrower(4);
    } catch (...) {
      std::puts("catch (...), rethrowing");
      throw;
    }
  } catch (const std::runtime_error &e) {
    std::printf("caught again: %s\n", e.what());
    ok++;
  }
  try {
    thrower(0);
    ok++;
  } catch (...) {
  }
  std::printf("%s: %d of 3\n", ok == 3 ? "ok" : "FAIL", ok);
  return ok == 3 ? 0 : 1;
}
