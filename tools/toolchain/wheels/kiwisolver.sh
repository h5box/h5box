# kiwisolver: the Cassowary constraint solver (matplotlib lays out with it): C++ on cppy's
# headers, built with setuptools. The solver reports conflicts with C++ exceptions, which its
# bindings turn into Python exceptions: built with wali-c++ -fwasm-exceptions
# (docs/dynamic-loading.md, C++ 异常). A recipe for tools/toolchain/wheels/build.sh, which
# says what each part is. BSD-3-Clause (LICENSE); cppy (build only, its headers): BSD-3-Clause.
version=1.5.1
sources="
https://files.pythonhosted.org/packages/ba/07/bd78e6a8fae171ea041ef5bba3ed21a003522fa088834b069b1909981f30/kiwisolver-1.5.1.tar.gz f1303ef2eec81262a4b708c3e858afe58d7c75ad91c1c05266eda7673369859a
https://files.pythonhosted.org/packages/ef/55/6dc6d6bb953bdfc52519a0059592c52b6e3b8ad51cf8256dffceb55b0610/setuptools-84.2.1-py3-none-any.whl ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
https://files.pythonhosted.org/packages/da/f5/54538a1f17ea753c42b0928dc2e62986d463f8c393340b9a1e602f2d4dd9/setuptools_scm-10.3.4-py3-none-any.whl 82f34c3e3084fc2b57d397200637cc13f2338004052d2fee47baa5f0e902464e
https://files.pythonhosted.org/packages/73/1d/ad4064bf12f4503bf61e65d74c93c523672776d25ee0a06aaf42ae09ef3f/vcs_versioning-2.6.0-py3-none-any.whl f8bebd1302ebc12e67ceb30fc7dd698ec969414b6fa43b30c3f14ac9b1e72c41
https://files.pythonhosted.org/packages/8b/3c/823fda3f226d84f983e48005527a6dd2dc365220ac4f098b770779d9f4a1/cppy-1.3.1-py3-none-any.whl 7ca132b6ef6187384738804bd3a453d4eab7e3274df6dcd35e5d92aae3404717
"
asyncify=no

build() {
  unpack "kiwisolver-$version.tar.gz"
  # setuptools compiles C++ with $CXX and $CXXFLAGS alone, without the interpreter's flags: no optimization, and
  # without -DNDEBUG the asserts of Python's headers (with their paths in this build directory) go into the module.
  # (All of kiwisolver is C++: nothing here is for the C compiler, whose flags pip_wheel keeps the interpreter's.)
  CXXFLAGS="-O2 -DNDEBUG -fwasm-exceptions" LDFLAGS=-fwasm-exceptions pip_wheel "kiwisolver-$version"
}

# A layout solved, an edit variable moved, and each conflict the C++ solver throws for, as the
# Python exception its bindings make of it.
check() {
  python3 - <<'EOF'
import kiwisolver as kiwi
from kiwisolver import _cext

assert _cext.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), _cext.__file__
left, width, right = kiwi.Variable("left"), kiwi.Variable("width"), kiwi.Variable("right")
s = kiwi.Solver()
c = right == left + width
for x in (c, left >= 0, width >= 10, (width == 50) | "weak", right <= 100):
    s.addConstraint(x)
s.addEditVariable(left, "strong")
s.suggestValue(left, 30)
s.updateVariables()
assert (left.value(), width.value(), right.value()) == (30, 50, 80), (left.value(), width.value(), right.value())
s.suggestValue(left, 70)
s.updateVariables()
assert (left.value(), width.value(), right.value()) == (70, 30, 100), (left.value(), width.value(), right.value())
errors = []
for f, err in (
    (lambda: s.addConstraint(c), kiwi.DuplicateConstraint),
    (lambda: s.addConstraint(width <= 5), kiwi.UnsatisfiableConstraint),
    (lambda: s.removeConstraint(left == 3), kiwi.UnknownConstraint),
    (lambda: s.addEditVariable(left, "medium"), kiwi.DuplicateEditVariable),
    (lambda: s.suggestValue(width, 1), kiwi.UnknownEditVariable),
    (lambda: s.addEditVariable(width, "required"), kiwi.BadRequiredStrength),
):
    try:
        f()
    except err:
        errors.append(err.__name__)
assert len(errors) == 6, errors
print("kiwisolver ok")
EOF
}
