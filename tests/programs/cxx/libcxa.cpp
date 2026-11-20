// SPDX-License-Identifier: Apache-2.0 OR MIT
// A C++ library with exceptions (wali-c++ -fwasm-exceptions -shared): it
// throws for others to catch, catches what others throw, and makes objects
// for others to dynamic_cast (cxxdl.cpp, libcxb.cpp).

#include <cstdio>
#include <vector>
#include "cxxlib.h"

extern "C" void a_throw(int kind) {
  if (kind == 1) throw AppError("from libcxa", 42);
  if (kind == 2) throw std::runtime_error("runtime_error from libcxa");
  if (kind == 3) throw 7;
  if (kind == 4) {
    std::vector<int> v(2);
    std::printf("%d\n", v.at(static_cast<size_t>(kind)));
  }
}

extern "C" int a_catch_own(int kind) { return classify(a_throw, kind); }

extern "C" int a_catch(Thrower fn, int kind) { return classify(fn, kind); }

static int rethrown;
extern "C" void a_rethrow(Thrower fn, int kind) {
  try {
    fn(kind);
  } catch (...) {
    rethrown++;
    throw;
  }
}
extern "C" int a_rethrown() { return rethrown; }

extern "C" Shape *a_square() { return new Square; }
extern "C" int a_is_square(Shape *s) { return dynamic_cast<Square *>(s) != nullptr; }

extern "C" void a_uncaught() { a_throw(2); }
