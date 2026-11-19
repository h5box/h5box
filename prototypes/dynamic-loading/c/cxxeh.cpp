// What C++ exceptions compile to on WebAssembly (compile only: the libc++abi
// in the image is built without exceptions). The disassembly shows which
// handlers catch only C++ exceptions (catch $__cpp_exception) and which
// catch everything (catch_all), JavaScript exceptions included: the latter
// are what conflict with the JS exception h5box's execve and longjmp use.

#include <cstdio>

struct Guard {
  const char *name;
  ~Guard() { std::puts(name); }  // a cleanup: runs while an exception passes
};

void may_throw(int x);

int catch_int(int x) {
  try {
    may_throw(x);
  } catch (int e) {  // a typed catch
    return e;
  }
  return 0;
}

int catch_any(int x) {
  try {
    may_throw(x);
  } catch (...) {  // catch (...)
    return -1;
  }
  return 0;
}

int cleanup_only(int x) {
  Guard g{"cleanup"};
  may_throw(x);  // no handler here: the destructor runs, the exception goes on
  return 1;
}

extern "C" void c_callback(void (*fn)(void));
void through_c(void) { c_callback([] { may_throw(1); }); }
