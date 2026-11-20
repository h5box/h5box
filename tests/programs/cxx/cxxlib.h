// SPDX-License-Identifier: Apache-2.0 OR MIT
// Types that cxxdl.cpp and its libraries (libcxa.cpp, libcxb.cpp) share. All
// inline: each module has its own copy of their type_info, as every library
// has its own libc++ (wali-c++ -shared links it in, -Bsymbolic).

#include <stdexcept>
#include <string>

struct AppError : std::runtime_error {
  int code;
  AppError(const std::string &what, int c) : std::runtime_error(what), code(c) {}
};

struct Shape {
  virtual ~Shape() = default;
  virtual int sides() const = 0;
};

struct Square : Shape {
  int sides() const override { return 4; }
};

// What a_throw() and the program's thrower throw: 1 AppError (code 42), 2
// std::runtime_error, 3 int (7), 4 std::out_of_range (from libc++'s
// std::vector::at), anything else nothing.
using Thrower = void (*)(int);

// What a_catch() and b_catch_from_a() return: the code of an AppError, -1 for
// another std::runtime_error, -2 for another std::exception, the int, 0 if
// nothing came.
inline int classify(Thrower fn, int kind) {
  try {
    fn(kind);
  } catch (const AppError &e) {
    return e.code;
  } catch (const std::runtime_error &) {
    return -1;
  } catch (const std::exception &) {
    return -2;
  } catch (int v) {
    return v;
  }
  return 0;
}
