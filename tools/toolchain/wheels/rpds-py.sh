# rpds-py: persistent data structures (HashTrieMap, HashTrieSet, List, Queue) from the rpds crate,
# which jsonschema needs (through referencing). One extension module written in Rust with PyO3, built by
# maturin (toolchain=rust: maturin_wheel in tools/toolchain/wheels/build.sh, which says what each part
# is) from the crates of the sdist's Cargo.lock. MIT (LICENSE); the crates linked into the extension
# and their licences: <out-dir>/rpds-py.crates.txt.
version=2026.9.1
toolchain=rust
sources="
https://files.pythonhosted.org/packages/42/68/3bd46b8a5e01d3c2ebdf9c5e9497912e3fe0cde02bac21a7130ca866e403/rpds_py-2026.9.1.tar.gz 4793ef7f78268b124b73fa933440f01d258bbae01de9fa53e9080c9ab0425a12
https://files.pythonhosted.org/packages/0a/dc/e77f490557cb5e045a75c3d18a7965425ac576235c970dfff4d903eb2c74/maturin-1.16.0-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.musllinux_1_1_x86_64.whl 837db2f4d93d4899c3ac393fb3cc9eebf35b6002336e5d574f4a4fb6c49fe283
"

build() {
  unpack "rpds_py-$version.tar.gz"
  maturin_wheel "rpds_py-$version"
}

# Each structure against its plain Python counterpart, keys that are integers past 32 and 64 bits
# (their hashes are Py_hash_t, 32 bits here), lengths, equality and hashing; in threads and in a
# fork()ed child.
check() {
  python3 - <<'EOF'
import os, threading
import rpds
from rpds import HashTrieMap, HashTrieSet, List, Queue

assert rpds.rpds.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), rpds.rpds.__file__
keys = [2**31 - 1, 2**31, -(2**31) - 1, 2**32 + 1, 2**63 - 1, -(2**63), 2**64 + 1, 10**30, "é", (1, "x"), None]
plain = {k: i for i, k in enumerate(keys)}
m = HashTrieMap(plain)
assert dict(m) == plain and len(m) == len(keys) and all(m[k] == plain[k] for k in keys)
m2 = m.insert(2**40, "a").remove(None).discard("absent")
assert len(m2) == len(keys) and m2[2**40] == "a" and None not in m2 and None in m
assert HashTrieMap(plain) == m and hash(HashTrieMap({1: 2})) == hash(HashTrieMap({1: 2}))
big = HashTrieSet(range(70000))
assert len(big) == 70000 and 69999 in big and 70000 not in big and big.insert(2**63) > big
assert HashTrieSet(keys) == HashTrieSet(reversed(keys)) and hash(HashTrieSet(keys)) == hash(HashTrieSet(reversed(keys)))
lst = List(range(5)).push_front(2**64)
assert list(lst) == [2**64, 0, 1, 2, 3, 4] and lst.first == 2**64 and list(lst.drop_first()) == [0, 1, 2, 3, 4]
q = Queue(1, 2).enqueue(2**33)
assert list(q) == [1, 2, 2**33] and q.peek() == 1 and list(q.dequeue()) == [2, 2**33] and len(q) == 3
seen = []
threads = [threading.Thread(target=lambda i=i: seen.append(len(HashTrieMap({j: j for j in range(i * 1000)})))) for i in range(4)]
[t.start() for t in threads]; [t.join() for t in threads]
assert sorted(seen) == [0, 1000, 2000, 3000], seen
pid = os.fork()
if pid == 0:
    os._exit(0 if m[2**63 - 1] == plain[2**63 - 1] else 1)
assert os.waitpid(pid, 0)[1] == 0
print("rpds-py ok")
EOF
}
