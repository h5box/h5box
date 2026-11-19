// A C++ side module (no exceptions): libc++ containers and strings, new and
// delete, a static object with a constructor and a destructor. Probes how
// libc++ gets into a side module (statically, or from a shared libc++).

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
