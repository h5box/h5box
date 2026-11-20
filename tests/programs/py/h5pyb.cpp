// SPDX-License-Identifier: Apache-2.0 OR MIT
// A pybind11 module (tests/integration/python-ext-cases.ts): built with
// wali-c++ -fwasm-exceptions, as pybind11 needs. The C++ exceptions it throws
// become Python exceptions (pybind11's translation, and one registered here);
// a Python exception goes through its C++ frames and comes back out, or is
// caught in C++.

#include <pybind11/pybind11.h>
#include <pybind11/stl.h>

#include <stdexcept>
#include <string>
#include <vector>

namespace py = pybind11;

namespace {
struct Custom : std::exception {
  const char *what() const noexcept override { return "custom from C++"; }
};
}  // namespace

PYBIND11_MODULE(h5pyb, m) {
  m.def("add", [](int a, int b) { return a + b; });
  m.def("divide", [](int a, int b) {
    if (b == 0) throw std::domain_error("division by zero");
    return a / b;
  });
  m.def("at", [](const std::vector<int> &v, int i) { return v.at(static_cast<size_t>(i)); });
  m.def("fail", [](const std::string &what) { throw std::runtime_error(what); });
  py::register_exception<Custom>(m, "CustomError");
  m.def("custom", []() { throw Custom(); });
  m.def("call", [](const py::function &f) { return f(); });
  m.def("catch_in_cxx", [](const py::function &f) {
    try {
      f();
    } catch (py::error_already_set &e) {
      if (e.matches(PyExc_KeyError)) return std::string("KeyError caught in C++");
      throw;
    }
    return std::string("nothing raised");
  });
}
