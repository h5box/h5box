// SPDX-License-Identifier: Apache-2.0 OR MIT
// A C++ library (no exceptions): libc++ containers and strings, new and
// delete, a static object with a constructor and a destructor. build.sh links
// it with the toolchain's position-independent libc++ (libcxx.so), and without
// (libcxx-imports.so: its libc++ symbols are then imports nobody defines).

#include <cstdio>
#include <map>
#include <string>
#include <vector>

namespace {
struct Registry {
  std::map<std::string, int> m;
  Registry() { m["ctor"] = 1; }
  ~Registry() { std::fprintf(stderr, "libcxx: static destructor\n"); }
};
Registry registry;
}  // namespace

extern "C" int cxx_words(const char *text) {
  std::vector<std::string> words;
  std::string cur;
  for (const char *p = text; *p; ++p) {
    if (*p == ' ') {
      if (!cur.empty()) words.push_back(cur);
      cur.clear();
    } else {
      cur += *p;
    }
  }
  if (!cur.empty()) words.push_back(cur);
  for (auto &w : words) registry.m[w]++;
  return static_cast<int>(words.size()) * 100 + static_cast<int>(registry.m.size());
}
