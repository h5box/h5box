# Python workloads for the benchmark suite. Pure standard library, deterministic; each prints
# "py-<name> <ms> <checksum>" with the milliseconds it measured itself (imports and interpreter
# start-up are measured separately by suite.sh). Sizes are chosen so that native CPython takes
# roughly 0.1-0.5 s each.
#
#   python3 bench.py [name ...]      names: nbody fannkuch json regex words sqlite bigint
import json
import os
import re
import sqlite3
import sys
import time

SMALL = os.environ.get("BENCH_SCALE") == "small"


def nbody(n=10_000 if SMALL else 100_000):
    pi = 3.14159265358979323
    sm = 4 * pi * pi
    dpy = 365.24
    bodies = [
        [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, sm],
        [4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01, 1.66007664274403694e-03 * dpy,
         7.69901118419740425e-03 * dpy, -6.90460016972063023e-05 * dpy, 9.54791938424326609e-04 * sm],
        [8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01, -2.76742510726862411e-03 * dpy,
         4.99852801234917238e-03 * dpy, 2.30417297573763929e-05 * dpy, 2.85885980666130812e-04 * sm],
        [1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01, 2.96460137564761618e-03 * dpy,
         2.37847173959480950e-03 * dpy, -2.96589568540237556e-05 * dpy, 4.36624404335156298e-05 * sm],
        [1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01, 2.68067772490389322e-03 * dpy,
         1.62824170038242295e-03 * dpy, -9.51592254519715870e-05 * dpy, 5.15138902046611451e-05 * sm],
    ]
    pairs = [(bodies[i], bodies[j]) for i in range(5) for j in range(i + 1, 5)]
    for _ in range(n):
        for b1, b2 in pairs:
            dx, dy, dz = b1[0] - b2[0], b1[1] - b2[1], b1[2] - b2[2]
            d2 = dx * dx + dy * dy + dz * dz
            mag = 0.01 / (d2 * d2 ** 0.5)
            m1, m2 = b1[6] * mag, b2[6] * mag
            b1[3] -= dx * m2; b1[4] -= dy * m2; b1[5] -= dz * m2
            b2[3] += dx * m1; b2[4] += dy * m1; b2[5] += dz * m1
        for b in bodies:
            b[0] += 0.01 * b[3]; b[1] += 0.01 * b[4]; b[2] += 0.01 * b[5]
    return round(sum(b[0] + b[1] + b[2] for b in bodies) * 1e6)


def fannkuch(n=8 if SMALL else 9):
    perm1 = list(range(n))
    count = [0] * n
    maxflips = checksum = permcount = 0
    r = n
    while True:
        while r != 1:
            count[r - 1] = r
            r -= 1
        perm = perm1[:]
        flips = 0
        k = perm[0]
        while k:
            perm[:k + 1] = perm[k::-1]
            flips += 1
            k = perm[0]
        maxflips = max(maxflips, flips)
        checksum += -flips if permcount % 2 else flips
        while True:
            if r == n:
                return checksum * 100 + maxflips
            p0 = perm1.pop(0)
            perm1.insert(r, p0)
            count[r] -= 1
            if count[r] > 0:
                break
            r += 1
        permcount += 1


def make_records(n):
    return [{"id": i, "name": "user%05d" % i, "tags": ["a", "b", str(i % 7)], "score": i * 0.5, "ok": i % 3 == 0}
            for i in range(n)]


def json_rt(n=4_000 if SMALL else 40_000):
    data = make_records(n)
    total = 0
    for _ in range(3):
        text = json.dumps(data)
        back = json.loads(text)
        total += len(text) + len(back)
    return total


def text(n):
    syl = ["ka", "lo", "mi", "tun", "re", "sa", "po", "ve", "dra", "qui", "an", "zo"]
    x = 7
    out = []
    for _ in range(n):
        x = (x * 1103515245 + 12345) & 0x7fffffff
        out.append(syl[x % 12] + syl[(x >> 8) % 12] + ("" if x & 0x10000 else syl[(x >> 16) % 12]))
    return " ".join(out)


def regex(n=30_000 if SMALL else 300_000):
    t = text(n)
    pat = re.compile(r"\b(\w*dra\w*|ka\w{2,4}|\w+zo)\b")
    found = pat.findall(t)
    subs = re.sub(r"(po|ve)", r"<\1>", t)
    return len(found) * 1000 + len(subs) % 1000


def words(n=40_000 if SMALL else 400_000):
    counts = {}
    for w in text(n).split():
        counts[w] = counts.get(w, 0) + 1
    top = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))[:10]
    return len(counts) * 1000003 + sum(c for _, c in top)


def sqlite(n=10_000 if SMALL else 100_000):
    db = sqlite3.connect(":memory:")
    db.execute("create table t (id integer primary key, k integer, v text)")
    db.executemany("insert into t (k, v) values (?, ?)", ((i * 7919 % 1000, "v%d" % i) for i in range(n)))
    db.execute("create index tk on t (k)")
    s = 0
    for k in range(0, 1000, 7):
        s += db.execute("select count(*), sum(length(v)) from t where k = ?", (k,)).fetchone()[1]
    s += db.execute("with recursive c(x) as (select 1 union all select x + 1 from c where x < 200000) select sum(x) from c").fetchone()[0]
    db.close()
    return s


def bigint(n=2_000 if SMALL else 12000):
    a, b = 0, 1
    for _ in range(n * 10):
        a, b = b, a + b
    sys.set_int_max_str_digits(0)
    return len(str(a ** 3)) + a % 1000003


BENCHES = {"nbody": nbody, "fannkuch": fannkuch, "json": json_rt, "regex": regex, "words": words, "sqlite": sqlite,
           "bigint": bigint}

if __name__ == "__main__":
    for name in sys.argv[1:] or list(BENCHES):
        t0 = time.perf_counter()
        value = BENCHES[name]()
        print("py-%s %.1f %d" % (name, (time.perf_counter() - t0) * 1000, value), flush=True)
