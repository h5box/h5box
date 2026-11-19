# numpy 2.5.5 has C++ with exceptions in two places: numpy/_core/src/multiarray/unique.cpp
# (np.unique's hash path) and numpy.fft (the header-only pocketfft and the wrapper that turns
# its exceptions into Python ones). The toolchain's libc++ has none (question 10), so for the
# prototype the try/catch goes and every throw becomes an abort, as `new` failing does without
# exceptions. A real port either does this as a proper patch (return an error instead of
# throwing) or waits for C++ exceptions (step 5).
#
#   python3 numpy-noexcept.py <numpy source directory>

import re
import sys

root = sys.argv[1]


def edit(rel, change):
    path = f"{root}/{rel}"
    src = change(open(path).read())
    if "#include <cstdlib>" not in src:
        src = "#include <cstdlib>\n" + src
    open(path, "w").write(src)
    print(f"{path}: try/catch removed, throws are aborts")


def unique(src):
    n_throw = src.count("throw std::runtime_error(")
    src = re.sub(r'throw std::runtime_error\("Failed to load string from packed "\s*"static string."\);', "abort();", src)
    src = src.replace("    try {\n        auto type = PyArray_TYPE(arr);", "    {\n        auto type = PyArray_TYPE(arr);")
    src, n_catch = re.subn(r"\n    catch \(const std::(bad_alloc|exception) &e\) \{\n(?:        .*\n)*?    \}", "", src)
    assert n_throw == 1 and "throw " not in src and n_catch == 2 and "try {" not in src, (n_throw, n_catch)
    return src


def pocketfft(src):
    # The thread pool's `throw;` and try/catch stay: numpy builds with POCKETFFT_NO_MULTITHREADING.
    src, n = re.subn(r'throw std::(bad_alloc|runtime_error|invalid_argument)\((?:"[^"]*")?\);', "abort();", src)
    left = re.findall(r"\bthrow\b.*", src)
    assert n == 19 and left == ["throw;"], (n, left)
    return src


def pocketfft_umath(src):
    src, n = re.subn(
        r"    try \{\n(        cpp_ufunc\(args, dimensions, steps, func\);\n)    \}\n(?:    catch \(.*\) \{\n(?:        .*\n)*?    \}\n)+",
        r"    {\n\1    }\n",
        src,
    )
    assert n == 1 and "catch (" not in src and "try {" not in src, n
    return src


edit("numpy/_core/src/multiarray/unique.cpp", unique)
edit("numpy/fft/pocketfft/pocketfft_hdronly.h", pocketfft)
edit("numpy/fft/_pocketfft_umath.cpp", pocketfft_umath)
