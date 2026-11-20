# regex: a drop-in for the standard library's re, one C extension module (_regex,
# from _regex.c and _regex_unicode.c) built with setuptools; no C library of its
# own. A recipe for tools/toolchain/wheels/build.sh, which says what each part is.
# Apache-2.0 AND CNRI-Python (LICENSE.txt in the sdist).
version=2026.11.19
sources="
https://files.pythonhosted.org/packages/b8/17/ef8c46a9e7cf2304968eb260f594bbd4220fab6281e64c090cdd85884511/regex-2026.11.19.tar.gz 2826a006b68acfd3ed5074433caafe21d7f9d026eb82cb856724a4a893a70915
https://files.pythonhosted.org/packages/ef/55/6dc6d6bb953bdfc52519a0059592c52b6e3b8ad51cf8256dffceb55b0610/setuptools-84.2.1-py3-none-any.whl ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
"
asyncify=no

build() {
  unpack "regex-$version.tar.gz"
  pip_wheel "regex-$version"
}

# Its own test suite (103 tests; three of them need python-sum-long-wider-than-ssize_t.patch),
# Pattern.groupindex (a getter whose C function lacks the closure argument: the call trampoline's
# case), and the module in threads and in a fork()ed child.
check() {
  python3 - <<'EOF'
import contextlib, io, os, threading, unittest
import regex, regex._regex
from regex.tests import test_regex

assert regex._regex.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), regex._regex.__file__
p = regex.compile(r"(?P<word>\p{Greek}+)\s(?P<n>\d+)")
assert p.groupindex == {"word": 1, "n": 2}, p.groupindex
assert p.sub(r"\g<n>:\g<word>", "αβγ 42") == "42:αβγ"
assert regex.findall(r"(?i)straße", "STRASSE Straße", flags=regex.FULLCASE) == ["STRASSE", "Straße"]
seen = []
threads = [threading.Thread(target=lambda i=i: seen.append(len(regex.findall(r"\w+", "a b c " * i)))) for i in range(4)]
[t.start() for t in threads]; [t.join() for t in threads]
assert sorted(seen) == [0, 3, 6, 9], seen
pid = os.fork()
if pid == 0:
    os._exit(0 if p.match("δ 7").group("n") == "7" else 1)
assert os.waitpid(pid, 0)[1] == 0
with contextlib.redirect_stdout(io.StringIO()):  # one test prints the DEBUG flag's dump
    r = unittest.TextTestRunner(stream=io.StringIO()).run(unittest.defaultTestLoader.loadTestsFromModule(test_regex))
print(f"regex {regex.__version__}: {r.testsRun} tests, {len(r.failures)} failures, {len(r.errors)} errors")
assert r.wasSuccessful() and r.testsRun == 103, (r.failures + r.errors)[:3]
print("regex ok")
EOF
}
