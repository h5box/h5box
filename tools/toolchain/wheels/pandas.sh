# pandas: 45 extension modules (Cython's C and C++; its hand-written C and C++: the CSV
# tokenizer, ujson, the datetime code; the bundled fast_float) built by meson-python against the
# box's numpy, whose wheel is built before into the same output directory (build.sh numpy
# <out-dir> first). Only window/aggregations.pyx needs C++ exceptions: pandas-noexcept.patch
# says what that changes; pandas-lazy-ctypes.patch lets a Python without ctypes (the box's) import
# pandas. In the box it needs numpy and python-dateutil (with six), not the
# tzdata package: the box has /usr/share/zoneinfo. A recipe for tools/toolchain/wheels/build.sh,
# which says what each part is. BSD-3-Clause (LICENSE); the bundled parts under the licenses in
# LICENSES/ and subprojects/fast_float-8.2.10/ (docs/third-party-programs.md lists them), which the
# wheel has in its .dist-info/licenses/ (pandas-neri-schneider-license.patch adds the one upstream's
# license-files leaves out).
version=3.1.1
numpy_version=2.5.5
sources="
https://files.pythonhosted.org/packages/17/ca/24c6bc92aca3d366146358e47f1d374c0e1a50763ef226fc71eff20a63fb/pandas-3.1.1.tar.gz 05fed3e3b7c99b226f160e29d7d6cb7ef39638c758cbfe42b3f24ba34f04b859
https://files.pythonhosted.org/packages/96/62/0c1cf20fe158b0e623e78acbf5fb6de5f1410a408f65f727e4090497627b/meson_python-0.22.1-py3-none-any.whl 258fde948cf45aab5df23fcc9e17a9050ee73d4e1002fe6cf86519f61c414778
https://files.pythonhosted.org/packages/57/99/36cd25f9598eef70db97577440a70a360af505f6f01c2338a18d1556079c/meson-1.12.1-py3-none-any.whl 930bc7542cbd9f57009e182fd014eba48cf1a0180a7b9006d2d32d8f168d8b02
https://files.pythonhosted.org/packages/9d/55/088578d75bc8dbcbc535af04b1d596ff227ca756dd74f9d3c1c526f955d0/cython-3.3.1-py3-none-any.whl 61abc7feedd20dac6c4ff7ab3a30e17136a067b242ab9253e2b4a6d9a72c2b61
https://files.pythonhosted.org/packages/b9/8e/d883718e872abc214ba053f60f7e6edc2abd5ffbd1544beb01a9c92ddd3c/pyproject_metadata-0.12.1-py3-none-any.whl f7162d580a96386a8eb096da06215f981f547d1490f03055ef99e323bc2da427
https://files.pythonhosted.org/packages/63/34/ba1c580383c9eada3711951fef0795c80b829a078d72188184bcab9dd527/packaging-26.3-py3-none-any.whl d7193f7c8e4e93f444fde0262bf90af30e16fa0ad0ad44cb553c87339b23cd1c
https://files.pythonhosted.org/packages/b0/79/f0f1ca286b78f6f33c521a36b5cbd5bd697c0d66217d8856f443aeb9dd77/versioneer-0.29-py3-none-any.whl 0f1a137bb5d6811e96a79bb0486798aeae9b9c6efc24b389659cebb0ee396cb9
"
asyncify=no

build() {
  # meson asks `import numpy` for its headers (pandas/meson.build), and Cython cimports its .pxd
  # files: the box's numpy, which cannot be imported here (its extension modules are WebAssembly).
  # A stand-in package has those files from its wheel and get_include(), nothing else.
  set -- "$out/numpy-$numpy_version-"*.whl
  [ -f "$1" ] || { echo "build.sh pandas: no numpy-$numpy_version wheel in $out (build.sh numpy first)" >&2; return 1; }
  "$py" - "$1" numpy-stand-in <<'PY'
import os, sys, zipfile
wheel, to = sys.argv[1:]
keep = ("numpy/__init__.pxd", "numpy/__init__.cython-30.pxd")
with zipfile.ZipFile(wheel) as z:
    z.extractall(to, [n for n in z.namelist() if n.startswith("numpy/_core/include/") or n in keep])
with open(os.path.join(to, "numpy", "__init__.py"), "w") as f:
    f.write("# numpy's headers and .pxd files for building pandas (tools/toolchain/wheels/pandas.sh)\n"
            "import os\n\n\ndef get_include():\n    return os.path.join(os.path.dirname(__file__), '_core', 'include')\n")
PY
  unpack "pandas-$version.tar.gz"
  patch -p1 --fuzz=0 -d "pandas-$version" <"$here/pandas-noexcept.patch"
  patch -p1 --fuzz=0 -d "pandas-$version" <"$here/pandas-lazy-ctypes.patch"
  patch -p1 --fuzz=0 -d "pandas-$version" <"$here/pandas-neri-schneider-license.patch"
  meson_cross cross.ini
  export PYTHONPATH="$work/numpy-stand-in"
  pip_wheel "pandas-$version" -Cbuild-dir="$work/build" -Ccompile-args=-j"$jobs" \
    -Csetup-args=--cross-file="$work/cross.ini"
}

# Each part of its native code, against what plain Python (or pandas on x86-64 Linux) gives:
# Series and DataFrame, groupby, rolling and expanding (the patched aggregations, with windows of
# any bounds), merge and join, read_csv and to_csv (the C tokenizer; bz2, xz and zstd files),
# to_json and read_json, timestamps, time zones from the system's data, offsets, periods, sorting,
# hash tables and hashing, missing values, the license files; in threads and in a fork()ed child.
# The line before the last says how
# many libraries the process has loaded (at most 63: docs/dynamic-loading.md).
check() {
  python3 - <<'EOF'
import importlib.metadata, importlib.util, io, math, os, sys, threading, zoneinfo
from datetime import datetime, timedelta

def libraries():  # the extension modules loaded: a library each
    return len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")})

import numpy as np
import pandas as pd
after_import = libraries()
import dateutil.zoneinfo
from pandas._libs.window import aggregations
from pandas.api.indexers import BaseIndexer

assert aggregations.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), aggregations.__file__
rng = np.random.default_rng(2026)

# Series and DataFrame: arithmetic, int64 past 32 bits, alignment, describe.
keys = list("abcab") * 40
df = pd.DataFrame({"k": keys, "x": np.arange(200, dtype=np.int64) * 2**33, "y": np.linspace(0, 1, 200)})
assert df.shape == (200, 3) and df["x"].sum() == sum(range(200)) * 2**33 and df["x"].dtype == np.int64
assert (df["y"] * 2 + 1).iloc[-1] == 3.0 and np.isclose(df.describe().loc["mean", "y"], 0.5)
s = pd.Series([1, 2, 3], index=["a", "b", "c"]) + pd.Series([10, 20], index=["b", "c"])
assert s.isna().tolist() == [True, False, False] and s["c"] == 23

# groupby: sum, mean, size, cumsum, rank, nunique, transform, agg.
g = df.groupby("k")
assert g["x"].sum().to_dict() == {k: sum(i for i, kk in enumerate(keys) if kk == k) * 2**33 for k in "abc"}
assert g.size().to_dict() == {"a": 80, "b": 80, "c": 40}
assert g["y"].mean()["c"] == np.mean([df["y"][i] for i, kk in enumerate(keys) if kk == "c"])
assert g["x"].cumsum().iloc[5] == (0 + 3 + 5) * 2**33 and g["x"].rank().iloc[5] == 3.0
assert (g["y"].transform("max") == df["k"].map(g["y"].max())).all()
agg = df.groupby("k").agg(lo=("y", "min"), hi=("y", "max"), n=("x", "nunique"))
assert agg.loc["b", "n"] == 80 and agg.loc["a", "lo"] == 0.0
assert np.isclose(g["y"].std()["a"], np.std([df["y"][i] for i, kk in enumerate(keys) if kk == "a"], ddof=1))

# rolling and expanding (window/aggregations.pyx: the patched deque, stack, unordered_map and signbit).
v = rng.standard_normal(500)
v[rng.choice(500, 40, replace=False)] = np.nan
r = pd.Series(v).rolling(7, min_periods=3)
def ref(f, w=7, minp=3):
    out = []
    for i in range(len(v)):
        win = [x for x in v[max(0, i - w + 1):i + 1] if not math.isnan(x)]
        out.append(f(win) if len(win) >= minp else math.nan)
    return np.array(out)
assert np.allclose(r.sum(), ref(sum), equal_nan=True) and np.allclose(r.mean(), ref(lambda w: sum(w) / len(w)), equal_nan=True)
assert np.allclose(r.max(), ref(max), equal_nan=True) and np.allclose(r.min(), ref(min), equal_nan=True)
assert np.allclose(r.median(), ref(np.median), equal_nan=True) and np.allclose(r.std(), ref(lambda w: np.std(w, ddof=1)), equal_nan=True)
assert np.allclose(r.var(), ref(lambda w: np.var(w, ddof=1)), equal_nan=True)
assert np.allclose(r.quantile(0.25), ref(lambda w: np.quantile(w, 0.25)), equal_nan=True)
negative = pd.Series(-np.arange(1.0, 9.0)).rolling(3).sum()
assert negative.tolist()[2:] == [-6.0, -9.0, -12.0, -15.0, -18.0, -21.0], negative
rounded = np.round(v * 2) / 2
assert np.allclose(pd.Series(rounded).rolling(9, min_periods=1).nunique(),
                   [len({x for x in rounded[max(0, i - 8):i + 1] if not math.isnan(x)}) for i in range(500)])
e = pd.Series(v).expanding(min_periods=2)
assert np.allclose(e.max(), ref(max, w=500, minp=2), equal_nan=True) and np.allclose(e.sum(), ref(sum, w=500, minp=2), equal_nan=True)
assert np.allclose(pd.Series(v).ewm(alpha=0.5, ignore_na=True).mean().iloc[-1],
                   pd.Series(v).dropna().ewm(alpha=0.5).mean().iloc[-1])
# Windows of any bounds (ends not decreasing, starts in any order): rolling max and min take the
# stack of dominating windows and bisect the deque of candidates.
class Windows(BaseIndexer):
    def get_window_bounds(self, num_values, min_periods, center, closed, step):
        return self.start, self.end
end = np.arange(1, 501, dtype=np.int64)
start = np.maximum(0, end - rng.integers(1, 40, 500)).astype(np.int64)
windows = Windows(start=start, end=end)
mx = pd.Series(v).rolling(windows, min_periods=1).max().to_numpy()
mn = pd.Series(v).rolling(windows, min_periods=1).min().to_numpy()
def over(f, i):
    w = [x for x in v[start[i]:end[i]] if not math.isnan(x)]
    return f(w) if w else math.nan
assert np.allclose(mx, [over(max, i) for i in range(500)], equal_nan=True)
assert np.allclose(mn, [over(min, i) for i in range(500)], equal_nan=True)
t = pd.Series(np.arange(10.0), index=pd.Timestamp("2026-11-21") + pd.to_timedelta([0, 1, 2, 5, 6, 7, 20, 21, 22, 40], unit="s"))
assert t.rolling("3s").max().tolist() == [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] and t.rolling("3s").count().tolist() == [1, 2, 3, 1, 2, 3, 1, 2, 3, 1]

# merge, join, merge_asof, concat.
left = pd.DataFrame({"key": ["a", "b", "c", "d", "b"], "lv": [1, 2, 3, 4, 5]})
right = pd.DataFrame({"key": ["b", "c", "e", "b"], "rv": [10, 20, 30, 40]})
inner = left.merge(right, on="key").sort_values(["lv", "rv"])
assert inner[["lv", "rv"]].values.tolist() == [[2, 10], [2, 40], [3, 20], [5, 10], [5, 40]]
outer = left.merge(right, on="key", how="outer")
assert len(outer) == 8 and outer["rv"].isna().sum() == 2 and outer["lv"].isna().sum() == 1
assert left.set_index("key").join(right.groupby("key").sum(), how="left")["rv"].fillna(0).tolist() == [0, 50, 20, 0, 50]
trades = pd.DataFrame({"t": pd.to_datetime(["2026-11-21 09:30:01", "2026-11-21 09:30:05"]), "price": [10.0, 11.0]})
quotes = pd.DataFrame({"t": pd.to_datetime(["2026-11-21 09:30:00", "2026-11-21 09:30:03", "2026-11-21 09:30:06"]), "bid": [9.5, 9.8, 10.9]})
assert pd.merge_asof(trades, quotes, on="t")["bid"].tolist() == [9.5, 9.8]
assert pd.concat([left, left]).reset_index(drop=True).shape == (10, 2)

# read_csv and to_csv (the C tokenizer, fast_float, the writers).
text = 'id,name,when,amount,flag\n1,"Smith, J",2026-11-21 08:00,"1,234.5",true\n2,Müller,2026-11-22 09:30,-0.0,false\n3,,2026-11-23 00:00,1.5e300,\n4,"say ""hi""",NaT,9007199254740993,true\n'
c = pd.read_csv(io.StringIO(text), engine="c", thousands=",", parse_dates=["when"])
assert c["name"].tolist()[:2] == ["Smith, J", "Müller"] and pd.isna(c["name"][2]) and c["name"][3] == 'say "hi"'
assert c["amount"].tolist()[0] == 1234.5 and math.copysign(1, c["amount"][1]) == -1 and c["amount"][2] == 1.5e300
assert c["when"][1] == pd.Timestamp("2026-11-22 09:30") and pd.isna(c["when"][3]) and c["flag"].tolist()[:2] == [True, False]
assert pd.read_csv(io.StringIO("big\n9223372036854775807\n-9223372036854775808\n"))["big"].tolist() == [2**63 - 1, -2**63]
assert pd.read_csv(io.StringIO("u\n18446744073709551615\n1\n"))["u"].dtype == np.uint64
big = pd.DataFrame({"i": np.arange(20000, dtype=np.int64) * 3**25, "f": rng.standard_normal(20000), "s": [f"row {i}" for i in range(20000)]})
big.to_csv("/tmp/pandas-check.csv", index=False)
back = pd.read_csv("/tmp/pandas-check.csv")
pd.testing.assert_frame_equal(back, big)
assert sum(len(chunk) for chunk in pd.read_csv("/tmp/pandas-check.csv", chunksize=3000)) == 20000
os.remove("/tmp/pandas-check.csv")
# Compressed: .bz2 and .xz by the name (the interpreter's bz2 and lzma); zstd through the standard library's
# compression.zstd as a file object (pandas' own compression="zstd" wants the zstandard package, which is not here).
from compression import zstd
small = big.head(1000)
for ext, magic in (("bz2", b"BZh"), ("xz", b"\xfd7zXZ\x00")):
    small.to_csv(f"/tmp/pandas-check.csv.{ext}", index=False)
    assert open(f"/tmp/pandas-check.csv.{ext}", "rb").read(len(magic)) == magic, ext
    pd.testing.assert_frame_equal(pd.read_csv(f"/tmp/pandas-check.csv.{ext}"), small)
    os.remove(f"/tmp/pandas-check.csv.{ext}")
with zstd.open("/tmp/pandas-check.csv.zst", "wt") as f:
    small.to_csv(f, index=False)
with zstd.open("/tmp/pandas-check.csv.zst") as f:
    pd.testing.assert_frame_equal(pd.read_csv(f), small)
os.remove("/tmp/pandas-check.csv.zst")

# to_json and read_json (the bundled ujson).
j = pd.DataFrame({"a": [1, 2**53 + 1, None], "b": ["x", "é", None], "c": [0.1, 1e-300, -2.5], "d": pd.to_datetime(["2026-11-21", None, "1970-01-01"])})
for orient in ("split", "records", "columns", "table"):
    back = pd.read_json(io.StringIO(j.to_json(orient=orient, date_format="iso")), orient=orient)
    assert back["c"].tolist() == [0.1, 1e-300, -2.5] and back["b"][1] == "é", (orient, back)
    assert pd.to_datetime(back["d"]).dt.tz_localize(None).tolist()[::2] == [pd.Timestamp("2026-11-21"), pd.Timestamp("1970-01-01")], (orient, back)
assert pd.Series([2**63 - 1]).to_json(orient="values") == "[9223372036854775807]"
assert pd.read_json(io.StringIO('[{"x": 9223372036854775807, "y": 1.7976931348623157e308}]'))["x"][0] == 2**63 - 1

# Time series and time zones (tslibs): the box's /usr/share/zoneinfo, no tzdata package.
assert importlib.util.find_spec("tzdata") is None and os.path.exists("/usr/share/zoneinfo/America/New_York")
ts = pd.Timestamp("2026-11-21 12:34:56.789123456")
assert ts.value == int((datetime(2026, 11, 21, 12, 34, 56) - datetime(1970, 1, 1)).total_seconds()) * 10**9 + 789123456
ny = pd.date_range("2026-03-07 12:00", periods=3, freq="D", tz="America/New_York")
assert isinstance(ny.tz, zoneinfo.ZoneInfo) and [d.utcoffset() for d in ny] == [timedelta(hours=-5), timedelta(hours=-4), timedelta(hours=-4)]
assert ny.tz_convert("Asia/Shanghai")[0].hour == 1 and (ny[1] - ny[0]) == pd.Timedelta(hours=23)
assert pd.Timestamp("2026-11-01 01:30").tz_localize("America/New_York", ambiguous=True).utcoffset() == timedelta(hours=-4)
# A dateutil time zone: "dateutil/..." (tz.gettz() on the system's data), and from the data in its wheel.
for zone in ("dateutil/Europe/Berlin", dateutil.zoneinfo.get_zonefile_instance().get("Europe/Berlin")):
    berlin = pd.date_range("2026-03-28", periods=3, freq="D", tz=zone)
    assert [d.utcoffset() for d in berlin] == [timedelta(hours=1), timedelta(hours=1), timedelta(hours=2)], berlin
assert pd.Timestamp("2026-01-31") + pd.offsets.MonthEnd() == pd.Timestamp("2026-02-28")
assert pd.Timestamp("2026-11-20") + pd.offsets.BDay(2) == pd.Timestamp("2026-11-24")
assert len(pd.bdate_range("2026-11-01", "2026-11-30")) == 21 and pd.Period("2026Q4").start_time == pd.Timestamp("2026-10-01")
assert pd.Timedelta("1 days 02:03:04.5").total_seconds() == 93784.5 and pd.Timedelta(2**40, unit="us") == timedelta(microseconds=2**40)
dates = pd.to_datetime(["21/11/2026 13:45", "01/02/2026 00:00"], format="%d/%m/%Y %H:%M")
assert dates[1] == pd.Timestamp("2026-02-01") and pd.to_datetime("Nov 21 2026 8pm") == pd.Timestamp("2026-11-21 20:00")
assert dates.strftime("%Y%m%d %H%M").tolist() == ["20261121 1345", "20260201 0000"]
hourly = pd.Series(np.arange(72.0), index=pd.date_range("2026-11-20", periods=72, freq="h", tz="Asia/Shanghai"))
assert hourly.resample("D").sum().tolist() == [sum(range(24)), sum(range(24, 48)), sum(range(48, 72))]
assert pd.period_range("2026-01", "2026-12", freq="M").days_in_month.tolist() == [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
assert pd.Series(pd.date_range("2026-11-21", periods=3, freq="D")).dt.day_name().tolist() == ["Saturday", "Sunday", "Monday"]

# Sorting, hash tables, hashing.
words = pd.Series(rng.choice(["pear", "fig", "kiwi", "plum", None], 1000))
counts = words.value_counts()
assert counts.to_dict() == {w: int((words == w).sum()) for w in ("pear", "fig", "kiwi", "plum")} and counts.is_monotonic_decreasing
codes, uniques = pd.factorize(words)
assert len(uniques) == 4 and (codes == -1).sum() == words.isna().sum() and (uniques.take(codes[codes >= 0]) == words.dropna().to_numpy()).all()
assert words.duplicated().sum() == 995 and set(words.drop_duplicates().dropna()) == {"pear", "fig", "kiwi", "plum"}
nums = pd.Series(rng.integers(-2**40, 2**40, 10000))
srt = nums.sort_values(kind="mergesort")
assert srt.is_monotonic_increasing and srt.tolist() == sorted(nums.tolist()) and nums.nlargest(3).tolist() == sorted(nums.tolist())[-3:][::-1]
assert nums.isin(nums.iloc[:10]).sum() >= 10 and pd.Index(nums).get_loc(nums.iloc[1234]) is not None
frame = pd.DataFrame({"a": [2, 1, 2, 1], "b": [1, 2, 0, 3]}).sort_values(["a", "b"], ascending=[True, False])
assert frame.index.tolist() == [3, 1, 0, 2]
# The values pandas gives on x86-64 Linux (SipHash with its fixed key, and its mix for integers).
assert pd.util.hash_pandas_object(pd.Series(["a", "b", "a"]), index=False).tolist() == [13950350942979735504, 12688059582079114975, 13950350942979735504]
assert pd.util.hash_pandas_object(pd.Series([1, 2**40, -3]), index=False).tolist() == [6238072747940578789, 48217637115032568, 1526906040764138447]
assert pd.util.hash_array(np.array(["é", "x"], dtype=object)).tolist() == [16908809132758853863, 7869353157402288317]
mi = pd.MultiIndex.from_product([["x", "y"], [1, 2]])
assert pd.Series(range(4), index=mi).loc[("y", 1)] == 2 and pd.Series(range(4), index=mi).unstack().shape == (2, 2)

# Missing values: NaN, None, NaT, pd.NA and the nullable types.
m = pd.DataFrame({"a": [1.0, None, 3.0, None], "b": pd.array([1, None, 3, 4], dtype="Int64"), "c": ["x", None, "z", "w"]})
assert m.isna().sum().tolist() == [2, 1, 1] and m.dropna().index.tolist() == [0, 2]
assert m["a"].fillna(0).tolist() == [1, 0, 3, 0] and m["a"].ffill().tolist() == [1, 1, 3, 3] and m["a"].interpolate().tolist() == [1, 2, 3, 3]
assert m["b"].sum() == 8 and pd.isna(m["b"][1] + 1) and (m["b"] * 2).tolist()[2] == 6 and m["b"].mean() == 8 / 3
assert pd.NA | True is True and (pd.Series([True, None], dtype="boolean") & False).tolist() == [False, False]
assert pd.Series([pd.NaT, pd.Timestamp("2026-11-21")]).isna().tolist() == [True, False]

# The licenses of pandas and of the code it bundles, installed with it: the Neri-Schneider one that
# np_datetime.c's date conversion is adapted from too (pandas-neri-schneider-license.patch).
licenses = {p.name for p in importlib.metadata.files("pandas") if ".dist-info/licenses/" in str(p) and p.locate().is_file()}
assert {"LICENSE", "NERI_SCHNEIDER_LICENSE", "NUMPY_LICENSE", "MUSL_LICENSE", "LICENSE-MIT"} <= licenses, sorted(licenses)

# In threads and in a fork()ed child.
def work(i):
    f = pd.DataFrame({"k": [j % 3 for j in range(300)], "v": np.arange(300.0) * i})
    return f.groupby("k")["v"].sum().tolist(), float(f["v"].rolling(5).mean().iloc[-1])
expected = [work(i) for i in range(4)]
seen = {}
threads = [threading.Thread(target=lambda i=i: seen.__setitem__(i, work(i))) for i in range(4)]
[t_.start() for t_ in threads]; [t_.join() for t_ in threads]
assert [seen[i] for i in range(4)] == expected
pid = os.fork()
if pid == 0:
    os._exit(0 if work(3) == expected[3] else 1)
assert os.waitpid(pid, 0)[1] == 0

print(f"pandas {pd.__version__}: {after_import} libraries after import pandas, {libraries()} after the check")
print("pandas ok")
EOF
}
