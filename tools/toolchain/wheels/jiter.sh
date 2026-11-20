# jiter: a fast JSON parser, pydantic-core's (which links its crate, not this package). One
# extension module written in Rust with PyO3, built by maturin (toolchain=rust: maturin_wheel in
# tools/toolchain/wheels/build.sh, which says what each part is) from the sdist's workspace
# (crates/jiter-python) and the crates of its Cargo.lock. MIT (LICENSE); the crates linked into the
# extension and their licences: <out-dir>/jiter.crates.txt.
version=0.19.0
toolchain=rust
sources="
https://files.pythonhosted.org/packages/67/de/8dfd06a2153d8ab6a83a8ca8f8ae3ff860ce2fe324ee6a5d05294b621c2a/jiter-0.19.0.tar.gz ba3064f8be276d7cfb83c2fb85c858be533da2c2f80f9b048c3781b45a57a195
https://files.pythonhosted.org/packages/0a/dc/e77f490557cb5e045a75c3d18a7965425ac576235c970dfff4d903eb2c74/maturin-1.16.0-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.musllinux_1_1_x86_64.whl 837db2f4d93d4899c3ac393fb3cc9eebf35b6002336e5d574f4a4fb6c49fe283
"

build() {
  unpack "jiter-$version.tar.gz"
  maturin_wheel "jiter-$version"
}

# Against the standard library's json: integers at the edges of 32 and 64 bits and past them (PyO3's
# conversions where C's long is 64 bits and pointers 32), floats in the three modes, strings with the
# cache on and off, partial input, duplicate keys, errors with their position; in threads, in a
# fork()ed child and in a subprocess.
check() {
  python3 - <<'EOF'
import json, math, os, subprocess, sys, threading
from decimal import Decimal
import jiter

assert jiter.jiter.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), jiter.jiter.__file__
edges = [2**31 - 1, 2**31, -(2**31), -(2**31) - 1, 2**32 + 1, 2**63 - 1, -(2**63), 2**63, -(2**63) - 1, 2**64 + 1, 10**30, -(10**40)]
for n in edges:
    got = jiter.from_json(str(n).encode())
    assert type(got) is int and got == n, (n, got)
doc = {"ints": edges, "nested": {"é": ["ü\n多行", None, True, False], "": [[], {}]}, "floats": [1.5, -0.0, 1e308, 5e-324, 0.1],
       "big": list(range(100000)), "text": "x" * 70000 + "\U0001f600"}
text = json.dumps(doc, ensure_ascii=False).encode()
for cache in (True, False, "keys", "none"):
    assert jiter.from_json(text, cache_mode=cache) == json.loads(text), cache
assert jiter.cache_usage() > 0
jiter.cache_clear()
assert jiter.cache_usage() == 0
assert math.isnan(jiter.from_json(b"NaN")) and jiter.from_json(b"[Infinity, -Infinity]") == [math.inf, -math.inf]
assert jiter.from_json(b"1.10", float_mode="decimal") == Decimal("1.10")
lossless = jiter.from_json(b"[1.000000000000000000001]", float_mode="lossless-float")[0]
assert bytes(lossless) == b"1.000000000000000000001" and float(lossless) == 1.0
assert jiter.from_json(b'{"a": [1, 2, "ab', partial_mode="trailing-strings") == {"a": [1, 2, "ab"]}
assert jiter.from_json(b'{"a": [1, 2, "ab', partial_mode=True) == {"a": [1, 2]}
for bad, message in ((b'{"a": 1, "a": 2}', "Detected duplicate key"), (b"[1, 2,\n  ]", "line 2 column 3"), (b"NaN", "expected value")):
    try:
        jiter.from_json(bad, catch_duplicate_keys=True, allow_inf_nan=False)
        raise AssertionError(f"no error for {bad!r}")
    except ValueError as e:
        assert message in str(e), e
seen = []
threads = [threading.Thread(target=lambda i=i: seen.append(len(jiter.from_json(json.dumps(list(range(i * 1000))).encode())))) for i in range(4)]
[t.start() for t in threads]; [t.join() for t in threads]
assert sorted(seen) == [0, 1000, 2000, 3000], seen
pid = os.fork()
if pid == 0:
    os._exit(0 if jiter.from_json(b"[9223372036854775808]") == [2**63] else 1)
assert os.waitpid(pid, 0)[1] == 0
out = subprocess.run([sys.executable, "-c", "import jiter; print(jiter.from_json(b'[-9223372036854775809]'))"], capture_output=True, text=True)
assert out.stdout == "[-9223372036854775809]\n", out
print(f"jiter {jiter.__version__}: {len(text)} bytes as json.loads gives them")
print("jiter ok")
EOF
}
