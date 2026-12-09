# Matplotlib: plots drawn by the Agg rasterizer and written as PNG, JPEG (through Pillow), SVG, PDF
# and PS. Seven extension modules, C++ with pybind11, built with meson-python: pybind11 needs C++
# exceptions (wali-c++ -fwasm-exceptions, docs/dynamic-loading.md, C++ 异常). ft2font has FreeType,
# HarfBuzz, libraqm and SheenBidi linked in (text, its shaping and bidirectional layout), _qhull
# Qhull (Delaunay triangulation): matplotlib's own meson subprojects (subprojects/*.wrap: the
# versions and patches of its wheels on PyPI), from the releases below put in meson's package cache,
# no download (--wrap-mode=nodownload); static, position-independent, hidden. FreeType is 2.14.3,
# the one matplotlib's tests expect (LOCAL_FREETYPE_VERSION): the same pixels as its wheels draw.
# No GUI backend: matplotlib-no-tkagg.patch leaves out _tkagg (the box has no Tk); the macOS one is
# never built on Linux. A long is 64 bits here, a size_t 32: matplotlib-long-wider-than-size_t.patch
# and pybind11-long-wider-than-ssize_t.patch. A recipe for tools/toolchain/wheels/build.sh, which says
# what each part is. Matplotlib's license (PSF-based; LICENSE/LICENSE) and the bundled code's and
# fonts' (LICENSE/*: Agg, DejaVu, STIX, ...); FreeType: FTL (LICENSE.TXT: the FreeType License or
# GPL-2.0, taken under the former, docs/FTL.TXT); HarfBuzz: MIT ("Old MIT", COPYING); libraqm: MIT
# (COPYING); SheenBidi: Apache-2.0 (LICENSE); Qhull: its own (COPYING.txt). All of them go into the
# wheel's license.
version=3.11.2
freetype=2.14.3
qhull=8.0.2
sources="
https://files.pythonhosted.org/packages/e7/c8/9aa712a0afb882649424dd8de8ad9aa6235e796e84c6052e8f6dc1598d0d/matplotlib-3.11.2.tar.gz cec596316640f2b394b8f0daa0ea61a8eae82d017b620b9f202befb972a59ea4
https://download.savannah.gnu.org/releases/freetype/freetype-2.14.3.tar.xz 36bc4f1cc413335368ee656c42afca65c5a3987e8768cc28cf11ba775e785a5f
https://github.com/harfbuzz/harfbuzz/releases/download/14.1.0/harfbuzz-14.1.0.tar.xz ee0eb3a1da2c5a28147f12dff55f6c7d60aeeeb29ac7ef334eabe84c8476c105
https://github.com/HOST-Oman/libraqm/archive/v0.10.5/libraqm-0.10.5.tar.gz 7f3dd21b4b3bd28a36f2c911d31d91a9d69341697713923ef1aac65d56ebcafd
https://github.com/Tehreer/SheenBidi/archive/refs/tags/v3.0.0/sheenbidi-3.0.0.tar.gz 86c56014034739ba39a24c23eb00323b0bf6f737354f665786015fca842af786
https://github.com/qhull/qhull/archive/v8.0.2/qhull-8.0.2.tar.gz 8774e9a12c70b0180b95d6b0b563c5aa4bea8d5960c15e18ae3b6d2521d64f8b
https://files.pythonhosted.org/packages/96/62/0c1cf20fe158b0e623e78acbf5fb6de5f1410a408f65f727e4090497627b/meson_python-0.22.1-py3-none-any.whl 258fde948cf45aab5df23fcc9e17a9050ee73d4e1002fe6cf86519f61c414778
https://files.pythonhosted.org/packages/57/99/36cd25f9598eef70db97577440a70a360af505f6f01c2338a18d1556079c/meson-1.12.1-py3-none-any.whl 930bc7542cbd9f57009e182fd014eba48cf1a0180a7b9006d2d32d8f168d8b02
https://files.pythonhosted.org/packages/b9/8e/d883718e872abc214ba053f60f7e6edc2abd5ffbd1544beb01a9c92ddd3c/pyproject_metadata-0.12.1-py3-none-any.whl f7162d580a96386a8eb096da06215f981f547d1490f03055ef99e323bc2da427
https://files.pythonhosted.org/packages/63/34/ba1c580383c9eada3711951fef0795c80b829a078d72188184bcab9dd527/packaging-26.3-py3-none-any.whl d7193f7c8e4e93f444fde0262bf90af30e16fa0ad0ad44cb553c87339b23cd1c
https://files.pythonhosted.org/packages/33/fd/8762f7ee3e4e4be6d1d846cffb4916dd9bb02b2f800d3603718a0efe494c/pybind11-3.1.0-py3-none-any.whl b8488090f8acffbcb6b5d6a85571a6827a0a2981ffb75e5a0b27b87c4a6b7dd0
https://files.pythonhosted.org/packages/3d/ea/ac2bf868899d0d2e82ef72d350d97a846110c709bacf2d968431576ca915/setuptools_scm-9.2.2-py3-none-any.whl 30e8f84d2ab1ba7cb0e653429b179395d0c33775d54807fc5f1dd6671801aef7
https://files.pythonhosted.org/packages/ef/55/6dc6d6bb953bdfc52519a0059592c52b6e3b8ad51cf8256dffceb55b0610/setuptools-84.2.1-py3-none-any.whl ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
"
asyncify=no

build() {
  unpack "matplotlib-$version.tar.gz"
  patch -p1 --fuzz=0 -d "matplotlib-$version" <"$here/matplotlib-no-tkagg.patch"
  patch -p1 --fuzz=0 -d "matplotlib-$version" <"$here/matplotlib-long-wider-than-size_t.patch"
  # pybind11's headers as the build tools installed them: a C++ long into Python whole.
  patch -p1 --fuzz=0 -d "$("$work/cross/bin/build-python3" -c 'import os, pybind11; print(os.path.dirname(os.path.dirname(pybind11.__file__)))')" \
    <"$here/pybind11-long-wider-than-ssize_t.patch"
  # Each wrap's release (among the sources: the file its source_url names, with its source_hash),
  # unpacked into meson's package cache, from which meson copies it and applies the wrap's patches.
  # (Unpacked here: the build machine's Python, which runs meson, has no lzma for the .tar.xz.)
  cache="matplotlib-$version/subprojects/packagecache"
  mkdir -p "$cache"
  for w in "matplotlib-$version"/subprojects/*.wrap; do
    f=$(sed -n 's|^source_url = .*/||p' "$w")
    echo "$(sed -n 's/^source_hash = //p' "$w")  $src/$f" | sha256sum -c --quiet - || { echo "build.sh $pkg: $w wants $f, which is not among the sources" >&2; return 1; }
    tar -xf "$src/$f" -C "$cache"
    [ -d "$cache/$(sed -n 's/^directory = //p' "$w")" ] || { echo "build.sh $pkg: $f has no directory $w names" >&2; return 1; }
  done
  # The wheel's license file (.dist-info/LICENSE, and METADATA's License) is LICENSE/LICENSE alone:
  # pyproject's license file; meson's license_files do not reach a wheel. The licenses of what it
  # bundles follow it there, as in matplotlib's wheels on PyPI: LICENSE/'s others (FreeType,
  # HarfBuzz, libraqm, SheenBidi, the fonts, ...) and Agg's; FreeType's FTL and its BDF and PCF
  # drivers' (as pillow.sh takes them); and Qhull's, which asks for its text with every copy and a
  # word on who changed it, when and why (matplotlib's qhull-143.patch).
  lic="matplotlib-$version/LICENSE/LICENSE"
  for f in "matplotlib-$version"/LICENSE/LICENSE_* "matplotlib-$version/extern/agg24-svn/src/copying"; do
    printf '\n\n----\n%s\n----\n\n' "${f#*/}"
    cat "$f"
  done >>"$lic"
  for f in docs/FTL.TXT src/bdf/README src/pcf/README; do
    printf '\n\n----\nfreetype-%s/%s (linked into matplotlib.ft2font)\n----\n\n' "$freetype" "$f"
    tar -xOf "$src/freetype-$freetype.tar.xz" "freetype-$freetype/$f"
  done >>"$lic"
  {
    printf '\nThis wheel takes FreeType under the FreeType License (FTL) above.\n'
    printf '\n\n----\nqhull-%s/COPYING.txt (built into matplotlib._qhull)\n----\n\n' "$qhull"
    tar -xOf "$src/qhull-$qhull.tar.gz" "qhull-$qhull/COPYING.txt"
    printf '\nQhull %s is built with the changes of matplotlib %s'"'"'s subprojects/packagefiles/qhull-143.patch:\n' "$qhull" "$version"
    awk '/^From: /{by=$0; sub(/ <.*/,"",by); sub(/^From: /,"",by)} /^Date: /{d=substr($0,7)}
      /^Subject: /{s=substr($0,10); sub(/^\[PATCH [0-9\/]*\] /,"",s); while ((getline n) > 0 && n ~ /^ /) s=s n
        printf "  %s (%s, %s)\n", s, by, d}' "matplotlib-$version/subprojects/packagefiles/qhull-143.patch"
    printf 'The original source code may be obtained from http://www.qhull.org.\n'
  } >>"$lic"
  # FT_EXPORT gives FreeType's API default visibility whatever -fvisibility says (pillow.sh does
  # the same): put first, this takes the attribute away. In every C file (meson 1.12 compiles a
  # subproject with the global c_args only): the header is there once meson has unpacked FreeType,
  # which is before FreeType or anything using it compiles.
  h="$work/matplotlib-$version/subprojects/freetype-$freetype/include/freetype/config/public-macros.h"
  printf '%s\n' "#if __has_include(\"$h\")" "#include \"$h\"" '#undef FT_PUBLIC_FUNCTION_ATTRIBUTE' \
    '#define FT_PUBLIC_FUNCTION_ATTRIBUTE' '#endif' >ft-hidden.h
  # FreeType's smooth rasterizer and Qhull's errors setjmp() and longjmp(): their C is compiled for
  # WebAssembly exceptions, with setjmp()'s run time linked in (as pillow.sh does). LTO (matplotlib's
  # default) is off: it would leave that lowering to the link, which is not given these flags.
  sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
  mkdir -p deps
  wali-cc -O2 -fPIC -fvisibility=hidden $sjlj -c "$here/../ffmpeg/sjlj.c" -o deps/sjlj.o
  llvm-ar rcs deps/libsjlj.a deps/sjlj.o
  meson_cross cross.ini
  pip_wheel "matplotlib-$version" -Cbuild-dir="$work/build" -Ccompile-args=-j"$jobs" \
    -Csetup-args=--cross-file="$work/cross.ini" -Csetup-args=--wrap-mode=nodownload -Csetup-args=-Db_lto=false \
    -Csetup-args="-Dc_args=-fvisibility=hidden -include $work/ft-hidden.h $sjlj" \
    -Csetup-args="-Dcpp_args=-fvisibility=hidden -fwasm-exceptions" \
    -Csetup-args="-Dcpp_link_args=-fwasm-exceptions -L$work/deps -lsjlj"
  linked_in '^(FT_|FTC_|ft_|af_|tt_|hb_|_hb_|raqm_|SB|qh_|qhull_|_?setjmp$|longjmp$|__wasm_(setjmp|longjmp))'
}

# Lines, bars, scatter, histograms, imshow, contours (contourpy), triangulations (Qhull, _tri), a pie,
# constrained subplots (kiwisolver), log axes, a legend, mathtext and a date axis: the same pixels as
# matplotlib 3.11.2 draws on x86-64 Linux (its wheel on PyPI, with only the fonts it bundles), and
# the same PNG, JPEG (Pillow), SVG, PDF and PS, into BytesIO. pandas' DataFrame.plot() and
# Series.hist() (in a process of their own: with pandas a process has more libraries). Text in a font
# from elsewhere: added by font_manager.fontManager.addfont, or found in a fonts directory. The C++
# exceptions pybind11 makes Python exceptions of (a broken font for FT2Font, bad arrays for _path,
# _image and _tri, too large an image), Qhull's errors that longjmp(), and the process goes on
# drawing, in threads and in a fork()ed child too. A large figure (its time and memory on the line
# before the last).
check_needs=pandas
check() {
  python3 - <<'EOF'
import datetime, hashlib, importlib.metadata, importlib.util, io, json, os, re, shutil, subprocess, sys, tempfile, threading, time, warnings
import numpy as np
import matplotlib
matplotlib.rcParams["svg.hashsalt"] = "h5box"  # the SVG's ids, else random
import matplotlib.pyplot as plt
from matplotlib import _path, _image, _tri, dates as mdates, font_manager, ft2font
from matplotlib.backends import _backend_agg
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.figure import Figure
from matplotlib.path import Path
from matplotlib.transforms import Affine2D
from matplotlib.tri import Triangulation
from PIL import Image

NATIVE = sys.argv[1:] == ["--native"]  # what x86-64 Linux gives, for the table below

def libraries():  # the extension modules loaded: a library each
    return len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")})

def digest(b):
    return hashlib.sha256(b).hexdigest()[:16]

def pixels(fig):
    fig.canvas.draw()
    return bytes(fig.canvas.buffer_rgba())

def saved(fig, fmt, **kw):
    b = io.BytesIO()
    fig.savefig(b, format=fmt, **kw)
    return b.getvalue()

def small():
    return plt.subplots(figsize=(4, 3), dpi=80)

def figure(**kw):  # without pyplot: for threads
    fig = Figure(**kw)
    FigureCanvasAgg(fig)
    return fig

if not NATIVE:
    assert matplotlib.__version__ == "3.11.2" and ft2font.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), ft2font.__file__
    # No display: Agg. No Tk (no tkinter, no _tkagg).
    assert matplotlib.get_backend() == "agg" and plt.get_backend() == "agg", matplotlib.get_backend()
    assert importlib.util.find_spec("matplotlib.backends._tkagg") is None
    try:
        import matplotlib.backends.backend_tkagg
        raise AssertionError("TkAgg imported")
    except ImportError:
        pass
got = {"freetype": [ft2font.__freetype_version__, ft2font.__freetype_build_type__]}

# The plots, each drawn by Agg; their data has no transcendental functions (libm may differ).
x = np.linspace(0, 4, 81)
figs = {}
fig, ax = small()
ax.plot(x, x * (4 - x), "o-", markevery=8, label="x(4 - x)")
ax.plot(x, (x - 2) ** 3 / 4, "--", lw=2, label="(x - 2)³ / 4")
ax.set_title("Lines")
ax.grid(True)
ax.legend(loc="lower right")
figs["line"] = fig
fig, ax = small()
bars = ax.bar(["a", "b", "c", "d"], [3, 7, 2, 5], color=["C0", "C1", "C2", "C3"], yerr=[0.5, 1, 0.25, 0.75], capsize=4)
ax.bar_label(bars, fmt="%.1f")
ax.set_ylabel("count")
figs["bar"] = fig
fig, ax = small()
k = np.arange(200)
ax.scatter((k * 37 % 101) / 101, (k * 53 % 103) / 103, s=5 + k % 40, c=k, cmap="viridis", alpha=0.7, edgecolors="k", linewidths=0.3)
figs["scatter"] = fig
fig, ax = small()
data = ((np.arange(2000) * 7919) % 1009) / 1009 + ((np.arange(2000) * 104729) % 997) / 997
ax.hist(data, bins=25, histtype="stepfilled", alpha=0.6)
ax.hist(data, bins=25, histtype="step", cumulative=-1, density=True, color="k")
figs["hist"] = fig
yy, xx = np.mgrid[-1:1:60j, -1.5:1.5:90j]
z = xx**2 - yy**2 + 0.5 * xx * yy
fig, ax = small()
fig.colorbar(ax.imshow(z, cmap="RdBu_r", origin="lower", extent=(-1.5, 1.5, -1, 1), interpolation="bilinear"), ax=ax)
figs["imshow"] = fig
fig, ax = small()
ax.contourf(xx, yy, z, levels=10, cmap="plasma")
ax.clabel(ax.contour(xx, yy, z, levels=[-0.5, 0, 0.5], colors="k"), fmt="%.1f")
figs["contour"] = fig
px = np.array([(i * 37 % 41) / 41 for i in range(60)])
py = np.array([(i * 23 % 43) / 43 for i in range(60)])
tri = Triangulation(px, py)  # Qhull's Delaunay triangulation
fig, ax = small()
ax.tripcolor(tri, px * py, shading="gouraud", cmap="cividis")
ax.triplot(tri, "k-", lw=0.4)
ax.tricontour(tri, px - py, levels=5, colors="w")
figs["tri"] = fig
got["triangles"] = [len(tri.triangles), int(tri.triangles.sum())]
fig, ax = small()
ax.pie([35, 25, 20, 20], labels=["one", "two", "three", "four"], autopct="%1.0f%%", explode=[0.05, 0, 0, 0], startangle=90)
figs["pie"] = fig
fig, axs = plt.subplots(2, 2, figsize=(5, 4), dpi=80, layout="constrained", sharex=True)
for i, a in enumerate(axs.flat):
    a.plot(x, x ** (i + 1), color=f"C{i}")
    a.set_title(f"x^{i + 1}")
fig.suptitle("Subplots, constrained")
figs["subplots"] = fig
fig, ax = small()
ax.semilogy(x, 10 ** x, label="10^x")
ax.loglog([1, 10, 100, 1000], [1, 3, 9, 27], "s-", label="power")
ax.legend(title="log", fancybox=True, shadow=True)
figs["log"] = fig
fig, ax = small()
ax.text(0.05, 0.6, r"$\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}$", fontsize=16)
ax.text(0.05, 0.25, r"$\alpha_i^2 + \sum_{k=1}^{n} \mathcal{F}_k \leq \hat{\beta}$", fontsize=14, math_fontfamily="stix")
ax.set_axis_off()
figs["mathtext"] = fig
fig, ax = small()
days = [datetime.datetime(2026, 1, 1) + datetime.timedelta(hours=7 * i) for i in range(300)]
ax.plot(days, (np.arange(300) % 50) ** 1.5, lw=1)
ax.xaxis.set_major_formatter(mdates.ConciseDateFormatter(ax.xaxis.get_major_locator()))
figs["dates"] = fig
for name, f in figs.items():
    got[name] = digest(pixels(f))
# The formats, into BytesIO. PNG and JPEG (Pillow) decoded; SVG, PDF and PS without dates, and PDF
# uncompressed (zlib's output may differ). A PDF's font subsets are named after hash() of the
# characters, which is 32 bits here (64 there): the names aside.
fig = figs["subplots"]
png = Image.open(io.BytesIO(saved(fig, "png")))
got["png"] = [png.format, list(png.size), png.mode, digest(png.tobytes())]
jpeg = Image.open(io.BytesIO(saved(fig, "jpeg", pil_kwargs={"quality": 90})))
got["jpeg"] = [jpeg.format, list(jpeg.size), digest(jpeg.tobytes())]
got["svg"] = digest(saved(fig, "svg", metadata={"Date": None}))
with matplotlib.rc_context({"pdf.compression": 0}):
    got["pdf"] = digest(re.sub(rb"/[A-Z]{6}\+", b"/SUBSET+", saved(fig, "pdf", metadata={"CreationDate": None, "ModDate": None})))
os.environ["SOURCE_DATE_EPOCH"] = "0"
got["ps"] = digest(saved(fig, "ps"))
got["eps"] = digest(saved(figs["bar"], "eps"))
plt.close("all")

# pandas' plotting, in a process of its own (pandas and numpy are 54 libraries).
code = """import hashlib, sys
import numpy as np, pandas as pd
import matplotlib
import matplotlib.pyplot as plt
df = pd.DataFrame({"a": [1, 3, 2, 5, 4], "b": [2, 2, 4, 1, 3]}, index=pd.date_range("2026-01-01", periods=5, freq="D"))
fig1, ax = plt.subplots(figsize=(4, 3), dpi=80)
df.plot(ax=ax, title="DataFrame.plot", marker="o")
fig2, ax = plt.subplots(figsize=(4, 3), dpi=80)
pd.Series(((np.arange(500) * 7919) % 1009) / 1009.0).hist(ax=ax, bins=20)
out = []
for f in (fig1, fig2):
    f.canvas.draw()
    out.append(hashlib.sha256(bytes(f.canvas.buffer_rgba())).hexdigest()[:16])
print(*out, len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")}))"""
r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True)
assert r.returncode == 0 and r.stderr == "", r
got["pandas plot"], got["pandas hist"], pandas_libraries = r.stdout.split()

# A font from elsewhere, for text DejaVu has no glyphs for: CJK. fontTools makes one (its "中" a box,
# "文" a bar) and a file of it outside matplotlib.
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
def shape(*points):
    pen = TTGlyphPen(None)
    pen.moveTo(points[0])
    for p in points[1:]:
        pen.lineTo(p)
    pen.closePath()
    return pen.glyph()
fb = FontBuilder(1000, isTTF=True)
fb.setupGlyphOrder([".notdef", "zhong", "wen"])
fb.setupCharacterMap({ord("中"): "zhong", ord("文"): "wen"})
fb.setupGlyf({".notdef": shape((0, 0), (0, 1), (1, 0)), "zhong": shape((100, -100), (100, 800), (900, 800), (900, -100)),
              "wen": shape((100, 300), (100, 500), (900, 500), (900, 300))})
fb.setupHorizontalMetrics({".notdef": (1000, 0), "zhong": (1000, 100), "wen": (1000, 100)})
fb.setupHorizontalHeader(ascent=880, descent=-120)
fb.setupNameTable({"familyName": "Box CJK", "styleName": "Regular"})
fb.setupOS2()
fb.setupPost()
fonts = tempfile.mkdtemp()
os.makedirs(f"{fonts}/.fonts")
fb.save(f"{fonts}/.fonts/BoxCJK.ttf")
def cjk():
    fig = figure(figsize=(2, 1), dpi=50)
    fig.text(0.1, 0.3, "中文 ok", fontsize=20)
    return digest(pixels(fig))
with warnings.catch_warnings(record=True) as seen:
    warnings.simplefilter("always")
    got["cjk missing"] = cjk()
assert sorted({str(w.message) for w in seen}) == ["Glyph 20013 (\\N{CJK UNIFIED IDEOGRAPH-4E2D}) missing from font(s) DejaVu Sans.",
                                                  "Glyph 25991 (\\N{CJK UNIFIED IDEOGRAPH-6587}) missing from font(s) DejaVu Sans."], [str(w.message) for w in seen]
font_manager.fontManager.addfont(f"{fonts}/.fonts/BoxCJK.ttf")
with warnings.catch_warnings(), matplotlib.rc_context({"font.family": ["Box CJK", "DejaVu Sans"]}):
    warnings.simplefilter("error")
    got["cjk added"] = cjk()
# The same font found in a fonts directory (~/.fonts here; an image's /usr/share/fonts, mkrootfs --extra,
# is looked in alike) by a process with no font cache yet.
code = """import hashlib, warnings
import matplotlib
from matplotlib.backends.backend_agg import FigureCanvasAgg
from matplotlib.figure import Figure
warnings.simplefilter("error")
matplotlib.rcParams["font.family"] = ["Box CJK", "DejaVu Sans"]
fig = Figure(figsize=(2, 1), dpi=50)
FigureCanvasAgg(fig)
fig.text(0.1, 0.3, "中文 ok", fontsize=20)
fig.canvas.draw()
print(hashlib.sha256(bytes(fig.canvas.buffer_rgba())).hexdigest()[:16])"""
r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, env=dict(os.environ, HOME=fonts, MPLCONFIGDIR=f"{fonts}/mpl", XDG_DATA_HOME=fonts))
assert r.returncode == 0 and r.stderr == "" and r.stdout.strip() == got["cjk added"], r
shutil.rmtree(fonts)
assert got["cjk added"] != got["cjk missing"]

# Errors in C++ (pybind11), FreeType's, and Qhull's (longjmp()), as Python exceptions.
errors = {}
def trial(name, f):
    try:
        f()
        errors[name] = None
    except Exception as e:
        errors[name] = f"{type(e).__name__}: {e}"
dejavu = font_manager.findfont("DejaVu Sans")
trial("FT2Font junk", lambda: ft2font.FT2Font(io.BytesIO(b"not a font at all" * 10)))
trial("FT2Font truncated", lambda: ft2font.FT2Font(io.BytesIO(open(dejavu, "rb").read()[:5000])))
trial("qhull collinear", lambda: Triangulation([0, 1, 2, 3], [0, 1, 2, 3]))
trial("path 3 columns", lambda: _path.points_in_path(np.zeros((3, 3)), 1.0, Path([[0, 0], [1, 0], [1, 1]]), Affine2D()))
trial("path clip box", lambda: _path.clip_path_to_rect(Path([[0, 0], [1, 1]]), np.zeros((3, 3)), True))
trial("image dims", lambda: _image.resample(np.zeros((4, 4)), np.zeros((3, 3, 3)), Affine2D()))
trial("tri z", lambda: _tri.TriContourGenerator(Triangulation([0, 1, 0], [0, 0, 1]).get_cpp_triangulation(), np.zeros(2)))
trial("agg size", lambda: _backend_agg.RendererAgg(2**24, 10, 72))
font = ft2font.FT2Font(dejavu)
trial("charmap", lambda: font.select_charmap(12345))
# A long past 32 bits from C++ to Python whole (pybind11-long-wider-than-ssize_t.patch): here as there,
# FT2Font warns of the glyph 2**40 that it has not, which chr() refuses.
trial("char 2**40", lambda: font.load_char(2**40))
got["errors"] = errors
if not NATIVE:
    # An FT2Image too large for the box's memory (matplotlib-long-wider-than-size_t.patch): MemoryError,
    # where width * height past 32 bits gave a buffer of its low bits. (x86-64 Linux allocates these.)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", matplotlib.MatplotlibDeprecationWarning)
        for w, h in ((65536, 65537), (2**32 + 3, 1), (1, 2**33 + 7), (2**31, 1)):
            try:
                ft2font.FT2Image(w, h)
                raise AssertionError(f"FT2Image({w}, {h}) made")
            except MemoryError:
                pass
        im = ft2font.FT2Image(10, 5)
        im.draw_rect_filled(2, 1, 4, 3)
        assert np.asarray(im).shape == (5, 10) and int(np.asarray(im).sum()) == 9 * 255

# And the same process draws on, as do threads and a fork()ed child.
def draw(i):
    fig = figure(figsize=(3, 2), dpi=60)
    ax = fig.add_subplot()
    ax.plot(x, x * (i + 1), label=f"{i}")
    ax.legend()
    tri_ = Triangulation(px, py)
    ax.triplot(tri_, lw=0.3)
    return digest(pixels(fig))
expected = [draw(i) for i in range(3)]
got["again"] = expected[2]
seen = {}
threads = [threading.Thread(target=lambda i=i: seen.__setitem__(i, draw(i))) for i in range(3)]
[t.start() for t in threads]; [t.join() for t in threads]
assert [seen[i] for i in range(3)] == expected, (seen, expected)
pid = os.fork()
if pid == 0:
    os._exit(0 if draw(1) == expected[1] else 1)
assert os.waitpid(pid, 0)[1] == 0

if NATIVE:
    print(json.dumps(got, sort_keys=True))
    sys.exit()
# The licenses of what is bundled, after matplotlib's.
text = importlib.metadata.distribution("matplotlib").read_text("LICENSE")
for part in ("License agreement for matplotlib", "LICENSE/LICENSE_FREETYPE", "LICENSE/LICENSE_HARFBUZZ", "LICENSE/LICENSE_LIBRAQM",
             "LICENSE/LICENSE_SHEENBIDI", "LICENSE/LICENSE_STIX", "extern/agg24-svn/src/copying", "The FreeType Project LICENSE",
             "This wheel takes FreeType under the FreeType License (FTL)", "Qhull, Copyright (c) 1993-2020", "qhull-143.patch"):
    assert part in text, part
# What matplotlib 3.11.2 gives on x86-64 Linux (its wheel on PyPI, Python 3.13, the fonts it bundles).
native = {"again": "0e24ca94cb537f19", "bar": "88607de636aeb447", "cjk added": "af82e0d16dbbe52b",
    "cjk missing": "0f9ff9421a3a87bd", "contour": "f89c09ae6a649eaa", "dates": "0e1b858eb8188282",
    "eps": "2d951f05e9ea69fc", "freetype": ["2.14.3", "local"], "hist": "691d2c51a76f09e0",
    "imshow": "f5b92284848d774c", "jpeg": ["JPEG", [400, 320], "b227f58aa91aa5a7"],
    "line": "bb07c1f63bf8dcc3", "log": "cd1a9eaa1e336146", "mathtext": "87f3c2dcd735591a",
    "pandas hist": "9e30c911186d6dd6", "pandas plot": "87e2227a0118ce8c", "pdf": "985dd8835740b977",
    "pie": "3747a8952929e4f2", "png": ["PNG", [400, 320], "RGBA", "d08b7c97f9fea4c7"],
    "ps": "f522aaa66f0eb0e2", "scatter": "5c6298f2ac3b6e71", "subplots": "2524b8366dc13b89",
    "svg": "cf2d49dabfaa9de5", "tri": "34dbee586857ba35", "triangles": [109, 9721],
    "errors": {
        "FT2Font junk": "RuntimeError: FT_Open_Face (ft2font.cpp line 200) failed with error 0x03: broken file",
        "FT2Font truncated": "RuntimeError: FT_Open_Face (ft2font.cpp line 200) failed with error 0x55: invalid stream operation",
        "agg size": "ValueError: Image size of 16777216x10 pixels is too large. It must be less than 2^23 in each direction.",
        "char 2**40": "ValueError: chr() arg not in range(0x110000)",
        "charmap": "RuntimeError: FT_Select_Charmap (ft2font.cpp line 280) failed with error 0x06: invalid argument",
        "image dims": "ValueError: Input (2D) and output (3D) arrays have different dimensionalities",
        "path 3 columns": "ValueError: points must have shape (N, 2), got (3, 3)",
        "path clip box": "ValueError: Invalid bounding box",
        "qhull collinear": "RuntimeError: Error in qhull Delaunay triangulation calculation: singular input data (exitcode=2); use python verbose option (-v) to see original qhull error.",
        "tri z": "ValueError: z must be a 1D array with the same length as the x and y arrays",
    },
}
assert got == native, {k: (v, native.get(k)) for k, v in got.items() if native.get(k) != v}

# A large figure: 4000x3000 pixels, 200,000 points, an image of a million, 20,000 markers, to PNG.
def vm(): return {k: int(v.split()[0]) for k, v in (l.split(":", 1) for l in open("/proc/self/status")) if k in ("VmSize", "VmRSS")}
t0 = time.perf_counter()
fig = figure(figsize=(20, 15), dpi=200)
ax = fig.add_subplot()
n = np.arange(200000)
ax.plot(n / 200000, (n % 1000) / 1000 * (n / 200000), lw=0.2)
ax.imshow(((np.arange(10**6) * 7919) % 1009).reshape(1000, 1000), extent=(0, 1, 0, 1), alpha=0.5, aspect="auto")
ax.scatter((n[:20000] * 37 % 1009) / 1009, (n[:20000] * 53 % 1013) / 1013, s=4)
big = saved(fig, "png")
assert Image.open(io.BytesIO(big)).size == (4000, 3000)
ms = (time.perf_counter() - t0) * 1000
print(f"matplotlib {matplotlib.__version__}: {libraries()} libraries ({pandas_libraries} with pandas); 4000x3000 with 200,000 points, "
      f"an image and 20,000 markers to PNG ({len(big)} bytes) in {ms:.0f} ms, VmSize {vm()['VmSize']} kB, VmRSS {vm()['VmRSS']} kB")
print("matplotlib ok")
EOF
}
