# MarkupSafe: escapes text for HTML and XML (Jinja's); one small C extension module
# (markupsafe._speedups) built with setuptools, which the package falls back from to
# pure Python when it does not load: check() makes sure it did. A recipe for
# tools/toolchain/wheels/build.sh, which says what each part is. BSD-3-Clause (LICENSE.txt).
version=3.0.4
sources="
https://files.pythonhosted.org/packages/38/9b/e422a865e1d5d57d0e509b4e0bf1c1a70a7f6382c29a5aa428df994c8bc8/markupsafe-3.0.4.tar.gz 2e9ad7dd851bf45fab9f75cbff4cb493fee9979e8d8c7c9c3ee119022518edd6
https://files.pythonhosted.org/packages/ef/55/6dc6d6bb953bdfc52519a0059592c52b6e3b8ad51cf8256dffceb55b0610/setuptools-84.2.1-py3-none-any.whl ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
"
asyncify=no

build() {
  unpack "markupsafe-$version.tar.gz"
  pip_wheel "markupsafe-$version"
}

check() {
  python3 - <<'EOF'
import markupsafe
from markupsafe import _speedups, Markup, escape

assert _speedups.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), _speedups.__file__
# What escape() calls is the C one, not the fallback in markupsafe._native.
assert markupsafe._escape_inner is _speedups._escape_inner, markupsafe._escape_inner
assert str(escape('<a href="x">&\'</a>')) == "&lt;a href=&#34;x&#34;&gt;&amp;&#39;&lt;/a&gt;"
assert Markup("<b>%s</b>") % "<i>" == "<b>&lt;i&gt;</b>"
assert escape("é" * 1000 + "<") == "é" * 1000 + "&lt;"
print("markupsafe ok")
EOF
}
