// SPDX-License-Identifier: Apache-2.0 OR MIT
// A second C++ library with exceptions, which needs libcxa.so: it catches
// what libcxa throws and dynamic_casts what libcxa makes.

#include "cxxlib.h"

extern "C" void a_throw(int kind);
extern "C" Shape *a_square();

extern "C" int b_catch_from_a(int kind) { return classify(a_throw, kind); }

extern "C" int b_is_square_from_a() {
  Shape *s = a_square();
  int r = dynamic_cast<Square *>(s) != nullptr && s->sides() == 4;
  delete s;
  return r;
}
