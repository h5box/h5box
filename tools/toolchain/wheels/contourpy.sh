# ContourPy: contour lines and filled contours of a 2-D array (matplotlib draws its contours with
# it): C++ with pybind11, built with meson-python. Its checks throw C++ exceptions, which pybind11
# turns into Python exceptions: built with wali-c++ -fwasm-exceptions (docs/dynamic-loading.md,
# 第 5 步). It needs numpy at run time (the wheel from the same output directory). A recipe for
# tools/toolchain/wheels/build.sh, which says what each part is. BSD-3-Clause (LICENSE); pybind11
# (build only, its headers): BSD-3-Clause.
version=1.4.0
sources="
https://files.pythonhosted.org/packages/83/5a/a55177dd22553a277388e8a1b3220e92de91bacb28356cdc73caa240121d/contourpy-1.4.0.tar.gz 20156f5a1ac4f8ce02656e39a61e82164a3d359796dc8026f75b062783d500e1
https://files.pythonhosted.org/packages/96/62/0c1cf20fe158b0e623e78acbf5fb6de5f1410a408f65f727e4090497627b/meson_python-0.22.1-py3-none-any.whl 258fde948cf45aab5df23fcc9e17a9050ee73d4e1002fe6cf86519f61c414778
https://files.pythonhosted.org/packages/57/99/36cd25f9598eef70db97577440a70a360af505f6f01c2338a18d1556079c/meson-1.12.1-py3-none-any.whl 930bc7542cbd9f57009e182fd014eba48cf1a0180a7b9006d2d32d8f168d8b02
https://files.pythonhosted.org/packages/b9/8e/d883718e872abc214ba053f60f7e6edc2abd5ffbd1544beb01a9c92ddd3c/pyproject_metadata-0.12.1-py3-none-any.whl f7162d580a96386a8eb096da06215f981f547d1490f03055ef99e323bc2da427
https://files.pythonhosted.org/packages/63/34/ba1c580383c9eada3711951fef0795c80b829a078d72188184bcab9dd527/packaging-26.3-py3-none-any.whl d7193f7c8e4e93f444fde0262bf90af30e16fa0ad0ad44cb553c87339b23cd1c
https://files.pythonhosted.org/packages/33/fd/8762f7ee3e4e4be6d1d846cffb4916dd9bb02b2f800d3603718a0efe494c/pybind11-3.1.0-py3-none-any.whl b8488090f8acffbcb6b5d6a85571a6827a0a2981ffb75e5a0b27b87c4a6b7dd0
"
asyncify=no

build() {
  unpack "contourpy-$version.tar.gz"
  meson_cross cross.ini
  pip_wheel "contourpy-$version" -Cbuild-dir="$work/build" -Ccompile-args=-j"$jobs" \
    -Csetup-args=--cross-file="$work/cross.ini" -Csetup-args=-Dcpp_args=-fwasm-exceptions \
    -Csetup-args=-Dcpp_link_args=-fwasm-exceptions
}

# The contours of a paraboloid with each algorithm (the threaded one with two threads), and the
# checks of the C++ code, as the Python exceptions pybind11 makes of them.
check() {
  python3 - <<'EOF'
import numpy as np
import contourpy
from contourpy import _contourpy, contour_generator

assert _contourpy.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), _contourpy.__file__
x, y = np.meshgrid(np.linspace(-1, 1, 41), np.linspace(-1, 1, 41))
z = x**2 + y**2
for name, extra in (("serial", {}), ("threaded", {"thread_count": 2, "chunk_count": 4}), ("mpl2014", {}), ("mpl2005", {})):
    gen = contour_generator(x, y, z, name=name, **extra)
    lines = gen.lines(0.25)
    points = np.concatenate([np.asarray(p) for p in (lines[0] if isinstance(lines, tuple) else lines)])
    r = np.hypot(points[:, 0], points[:, 1])
    assert len(points) > 40 and abs(r - 0.5).max() < 0.01, (name, len(points), abs(r - 0.5).max())
    filled = gen.filled(0.25, 0.5)
    assert len(filled[0]) >= 1, (name, filled)
errors = []
gen = contour_generator(x, y, z, name="serial")
for f in (
    lambda: gen.multi_filled([0.5, 0.25]),
    lambda: gen.filled(0.5, 0.25),
    lambda: gen.multi_filled([0.25, float("nan")]),
    lambda: gen.multi_lines(np.zeros((2, 2))),
):
    try:
        f()
    except ValueError as e:
        errors.append(str(e))
assert errors == [
    "Levels must be increasing",
    "upper_level must be larger than lower_level",
    "Levels must not contain any NaN",
    "Levels array must be 1D not 2D",
], errors
print("contourpy ok")
EOF
}
