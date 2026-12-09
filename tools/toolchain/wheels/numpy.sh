# numpy without BLAS: 19 extension modules (C and C++) built by meson-python with
# numpy's own copy of meson (vendored-meson: its SIMD dispatch needs meson's
# `features` module, which PyPI's meson does not have). Linear algebra uses the
# bundled lapack_lite; no SIMD (the box has none to dispatch to). Its C++ is built
# without exceptions (numpy-noexcept.patch says what that changes and
# docs/dynamic-loading.md, CPython 与预编译 wheel, lists each place); numpy-long-wider-than-intp.patch
# makes a Python int too wide for intp an error (a unary ufunc on one: the int64 loop)
# where its low 32 bits were taken. A recipe for
# tools/toolchain/wheels/build.sh, which says what each part is.
# BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 (LICENSE.txt and the files
# it names; the bundled parts: lapack_lite, pocketfft, the PCG and SFC
# generators, ...).
version=2.5.5
sources="
https://files.pythonhosted.org/packages/4e/3a/8770c288c47f0b5c2a786d3c20e79f66fd245f2d42cd232d7cd5e00e83e5/numpy-2.5.5.tar.gz 5cddc243c75114ba845f01b1f87aca1572dbf7b6c2d88636ed3e1d2bccd7f1bf
https://files.pythonhosted.org/packages/96/62/0c1cf20fe158b0e623e78acbf5fb6de5f1410a408f65f727e4090497627b/meson_python-0.22.1-py3-none-any.whl 258fde948cf45aab5df23fcc9e17a9050ee73d4e1002fe6cf86519f61c414778
https://files.pythonhosted.org/packages/57/99/36cd25f9598eef70db97577440a70a360af505f6f01c2338a18d1556079c/meson-1.12.1-py3-none-any.whl 930bc7542cbd9f57009e182fd014eba48cf1a0180a7b9006d2d32d8f168d8b02
https://files.pythonhosted.org/packages/9d/55/088578d75bc8dbcbc535af04b1d596ff227ca756dd74f9d3c1c526f955d0/cython-3.3.1-py3-none-any.whl 61abc7feedd20dac6c4ff7ab3a30e17136a067b242ab9253e2b4a6d9a72c2b61
https://files.pythonhosted.org/packages/b9/8e/d883718e872abc214ba053f60f7e6edc2abd5ffbd1544beb01a9c92ddd3c/pyproject_metadata-0.12.1-py3-none-any.whl f7162d580a96386a8eb096da06215f981f547d1490f03055ef99e323bc2da427
https://files.pythonhosted.org/packages/63/34/ba1c580383c9eada3711951fef0795c80b829a078d72188184bcab9dd527/packaging-26.3-py3-none-any.whl d7193f7c8e4e93f444fde0262bf90af30e16fa0ad0ad44cb553c87339b23cd1c
"
asyncify=no

build() {
  unpack "numpy-$version.tar.gz"
  patch -p1 --fuzz=0 -d "numpy-$version" <"$here/numpy-noexcept.patch"
  patch -p1 --fuzz=0 -d "numpy-$version" <"$here/numpy-long-wider-than-intp.patch"
  meson_cross cross.ini
  # meson's options: no BLAS or LAPACK (lapack_lite instead), no CPU features to
  # build for or dispatch to.
  pip_wheel "numpy-$version" -Cbuild-dir="$work/build" -Ccompile-args=-j"$jobs" \
    -Csetup-args=--cross-file="$work/cross.ini" \
    -Csetup-args=-Dallow-noblas=true -Csetup-args=-Dblas=none -Csetup-args=-Dlapack=none \
    -Csetup-args=-Ddisable-optimization=true -Csetup-args=-Dcpu-baseline=none -Csetup-args=-Dcpu-dispatch=none \
    -Csetup-args=-Ddisable-highway=true -Csetup-args=-Ddisable-svml=true -Csetup-args=-Ddisable-intel-sort=true
}

# Arrays, linalg, fft, random, long double (IEEE quad here), np.unique's hash path, in
# threads, in a fork()ed child and in multiprocessing's workers; and the inputs that
# would reach pocketfft's former throws are Python exceptions, the process going on.
check() {
  python3 - <<'EOF'
import multiprocessing, os, threading
import numpy as np
from numpy._core import _multiarray_umath

def work(i):
    m = np.arange(1.0, 10.0).reshape(3, 3) + np.eye(3) * i
    return round(float(np.linalg.det(m)), 6), round(float(np.abs(np.fft.fft(m.ravel())).sum()), 6)

assert _multiarray_umath.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), _multiarray_umath.__file__
a = np.arange(12, dtype=np.float64).reshape(3, 4)
assert a.sum() == 66 and a.mean() == 5.5 and (a @ a.T).tolist()[1] == [38, 126, 214]
assert np.sort(np.array([3, 1, 2]))[::-1].tolist() == [3, 2, 1] and np.linspace(0, 1, 5)[1] == 0.25
m = np.array([[4.0, 7.0], [2.0, 6.0]])
assert np.allclose(m @ np.linalg.inv(m), np.eye(2)) and np.isclose(np.linalg.det(m), 10.0)
assert np.allclose(np.linalg.solve(m, [1.0, 2.0]), [-0.8, 0.6])
s = np.linalg.svd(np.arange(6.0).reshape(2, 3), compute_uv=False)
assert np.allclose(s, [7.34846923, 1.0]), s
assert np.allclose(sorted(np.linalg.eigvals(np.array([[2.0, 0.0], [0.0, 3.0]]))), [2, 3])
x = np.sin(2 * np.pi * 5 * np.arange(64) / 64)
f = np.fft.fft(x)
assert np.argmax(np.abs(f[:32])) == 5 and np.allclose(np.fft.ifft(f).real, x)
assert np.allclose(np.fft.irfft(np.fft.rfft(x), 64), x) and np.allclose(np.fft.ifft(np.fft.fft(np.ones(97))), 1)
assert np.allclose(np.fft.ifft2(np.fft.fft2(a)).real, a)
np.random.seed(0)
assert np.random.rand() == 0.5488135039273248
assert np.random.default_rng(12345).random() == 0.22733602246716966
assert abs(np.random.default_rng(1).standard_normal(100000).mean()) < 0.02
third = np.longdouble(1) / 3
assert np.finfo(np.longdouble).nmant == 112 and third * 3 == 1 and np.longdouble(str(third)) == third
assert np.unique(np.array([3, 1, 3, 2, 1])).tolist() == [1, 2, 3]
assert np.unique(np.array(["b", "a", "b", "é"], dtype=np.dtypes.StringDType())).tolist() == ["a", "b", "é"]
u = np.unique(np.array([2.5, np.nan, 2.5, np.nan]))
assert len(u) == 2 and u[0] == 2.5 and np.isnan(u[1]), u
refused = 0
for call in (lambda: np.fft.fft([]), lambda: np.fft.fft(x, n=0), lambda: np.fft.ifft(x, n=-1), lambda: np.fft.rfft(x, n=0),
             lambda: np.fft.irfft(x, n=0), lambda: np.fft.hfft(x, n=0), lambda: np.fft.fftn(np.ones((2, 2)), s=(0, 2), axes=(0, 1)),
             lambda: np.fft.rfftn(np.ones((2, 2)), s=(2, 0), axes=(0, 1))):
    try:
        call()
    except ValueError:
        refused += 1
assert refused == 8, refused
# A Python int wider than intp (32 bits here, long 64): an error, not its low 32 bits
# (numpy-long-wider-than-intp.patch).
for cut in (lambda: np.empty(2**32 + 5, dtype=np.int8), lambda: np.arange(5)[2**32 + 1],
            lambda: np.dtype((np.int8, (2**32 + 2,))), lambda: np.unravel_index(1, (2**32 - 1, 2**31 + 1))):
    try:
        r = cut()
    except (OverflowError, ValueError, IndexError):
        continue
    raise AssertionError(f"cut to 32 bits: {r!r}")
# The same for a unary ufunc on such an int once it has taken a small one (its fast path for one
# scalar): the int64 loop, as on the first call.
for f, small, wide, want in ((np.abs, 5, -(2**40 + 7), 2**40 + 7), (np.negative, 5, 2**40 + 7, -(2**40 + 7)),
                             (np.square, 5, 2**31 + 3, (2**31 + 3) ** 2), (np.sign, -5, 2**40, 1)):
    f(small)
    r = f(wide)
    assert r == want and r.dtype == np.int64, f"{f.__name__}({wide}) after {f.__name__}({small}): {r!r}"
assert np.abs(2**31) == 2**31 and np.abs(2**63 - 1) == 2**63 - 1, (np.abs(2**31), np.abs(2**63 - 1))
# And nditer's multi_index, index, iterindex and nested_iters' axes: an error, not another valid position.
it = np.nditer(np.arange(6).reshape(2, 3), flags=["multi_index", "c_index"])
for cut in (lambda: setattr(it, "multi_index", (0, 2**32 + 1)), lambda: setattr(it, "index", 2**32 + 1),
            lambda: setattr(it, "iterindex", 2**32 + 1), lambda: np.nested_iters(np.ones((2, 3)), [[2**32 + 1], [0]])):
    try:
        cut()
    except (OverflowError, ValueError):
        continue
    raise AssertionError(f"cut to 32 bits: at {it.multi_index}")
it.multi_index = (1, 2)
assert (it.index, it.iterindex) == (5, 5) and it.value == 5
seen = []
threads = [threading.Thread(target=lambda i=i: seen.append(work(i))) for i in range(4)]
[t.start() for t in threads]; [t.join() for t in threads]
expected = [work(i) for i in range(4)]
assert sorted(seen) == sorted(expected), (seen, expected)
pid = os.fork()
if pid == 0:
    os._exit(0 if work(2) == expected[2] else 1)
assert os.waitpid(pid, 0)[1] == 0
with multiprocessing.get_context("fork").Pool(2) as pool:
    assert pool.map(work, range(4)) == expected
print(f"numpy {np.__version__}: det, fft {expected[1]}, long double eps {np.finfo(np.longdouble).eps}")
print("numpy ok")
EOF
}
