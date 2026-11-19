# numpy 2.5.5 builds one C++ file with exceptions: numpy/_core/src/multiarray/unique.cpp
# (np.unique's hash path), which turns C++ exceptions into Python ones. The
# toolchain's libc++ has none (question 10), so for the prototype the try/catch
# goes and the one throw becomes an abort, as `new` failing does without
# exceptions. A real port either does this as a proper patch (return an error
# instead of throwing) or waits for C++ exceptions (step 5).
#
#   python3 numpy-noexcept.py <numpy source directory>

import re
import sys

path = f"{sys.argv[1]}/numpy/_core/src/multiarray/unique.cpp"
src = open(path).read()
n_throw = src.count("throw std::runtime_error(")
src = re.sub(r'throw std::runtime_error\("Failed to load string from packed "\s*"static string."\);', "abort();", src)
src = src.replace("    try {\n        auto type = PyArray_TYPE(arr);", "    {\n        auto type = PyArray_TYPE(arr);")
src, n_catch = re.subn(r"\n    catch \(const std::(bad_alloc|exception) &e\) \{\n(?:        .*\n)*?    \}", "", src)
assert n_throw == 1 and "throw " not in src and n_catch == 2 and "try {" not in src, (n_throw, n_catch)
if "#include <cstdlib>" not in src:
    src = "#include <cstdlib>\n" + src
open(path, "w").write(src)
print(f"{path}: try/catch removed, the throw is an abort")
