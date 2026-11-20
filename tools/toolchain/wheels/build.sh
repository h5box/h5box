#!/bin/sh
# Builds a wheel that the box's pip installs, from a pinned sdist; the recipe
# tools/toolchain/wheels/<package>.sh says what goes in and how (docs/toolchain.md,
# Python 的 C 扩展). From the repository root, on a machine with Docker and
# Node, after tools/toolchain/build-python.sh:
#
#   tools/toolchain/wheels/build.sh <package> <out-dir>
#   PYTHON_SRC=src-py tools/toolchain/wheels/build.sh regex out/wheels
#
# Paths are relative to the root (the container sees it as /work). It runs two
# steps, which can also run apart:
#
#   tools/toolchain/run.sh env PYTHON_SRC=src-py sh tools/toolchain/wheels/build.sh regex out/wheels c
#   sh tools/toolchain/wheels/build.sh regex out/wheels prepare      # on the host: Node
#
# c, in the toolchain image, cross-compiles. The recipe's sources are downloaded
# into $PYTHON_SRC (default src/, as for build-python.sh; wheels into its
# wheels/) unless they are there, and checked by sha256.
# tools/toolchain/python-cross.sh makes the target interpreter from PYTHON_DEV
# (default out/python/python3-dev.tar.gz) and PYTHON_BUILD (default
# $PYTHON_SRC/python-3.14.10-build/bin/python3.14; both made by build-python.sh),
# the recipe's wheels (its build tools) are installed into it offline, and the
# recipe's build() leaves one wheel in <out-dir>/build/<package>/dist, into which
# its modules' .pyc go (add_pyc below; PYC=no leaves them out). JOBS
# (default: the cores there) limits parallel compiles. Run as one command,
# H5BOX_TOOLCHAIN_IMAGE (default h5box-toolchain:w13) and H5BOX_DOCKER_ARGS go to
# run.sh, and these variables into the container.
#
# prepare writes that wheel to <out-dir>/ under the same name with every .so
# put through tools/prepare-wasm.mjs (tools/wheels.mjs repack: RECORD written
# anew, the other files as they were; --side-asyncify when the recipe says
# asyncify=yes), then checks it (tools/wheels.mjs check). The box takes it as
# it is: tools/mkrootfs.mjs installs it into an image, or pip in a box
#
#   pip install --no-index <out-dir>/<wheel>      # or --find-links <out-dir>, or an index (wheels.mjs index)
#
# A recipe is a sh file that sets
#   version    the package's version, as in the sdist's name
#   sources    lines of "<url> <sha256>": the sdist, the C libraries built into the
#              extension, the build tools' wheels (installed with --no-deps: list
#              what they need too)
#   asyncify   yes: prepare-wasm --side-asyncify (fork() and setjmp() across the
#              extension's frames, larger and slower); no: the default
# and defines
#   build()    in the image, in <out-dir>/build/<package>: leaves one wheel in $dist.
#              It has $py (the target interpreter; its bin/ is first on PATH), $src
#              (where the sources are), $work (its own directory), $dist, $jobs,
#              $here (this directory: the recipes' patches), $out (the output
#              directory, with the wheels built into it before: pandas compiles
#              against numpy's), and the helpers below: unpack, pip_wheel,
#              meson_cross.
#   check()    in the box after pip install (BusyBox sh, python3 on PATH): uses the
#              package and fails (non-zero exit, a traceback on stderr) when
#              something is wrong; its last line is "<package> ok".
#              tests/integration/wheels.test.ts runs it.
# A pure-Python package (no extension modules, the same wheel on every platform)
# is taken as its project publishes it: its recipe sets
#   wheel      "<url> <sha256>" of that wheel
# instead of sources and build(), and defines check(). build.sh then downloads it
# into $PYTHON_SRC/wheels (unless it is there), checks its sha256 and copies it to
# <out-dir>/, checked as the others (wheels.mjs check); no image, no c or prepare.
set -eu
[ $# -ge 2 ] || { echo "usage: build.sh <package> <out-dir> [c|prepare]" >&2; exit 2; }
pkg=$1
here=$(cd "$(dirname "$0")" && pwd)
recipe="$here/$pkg.sh"
[ -f "$recipe" ] || { echo "no recipe $recipe" >&2; exit 2; }
asyncify=no
wheel=
# shellcheck source=/dev/null
. "$recipe"
mkdir -p "$2"
out=$(cd "$2" && pwd)
work="$out/build/$pkg"

# get <url> <sha256> <file>: the file, downloaded unless it is there, checked by its sha256.
get() {
  if [ ! -f "$3" ]; then
    echo "build.sh $pkg: downloading $1"
    curl -fsSL -o "$3.part" "$1"
    mv "$3.part" "$3"
  fi
  echo "$2  $3" | sha256sum -c --quiet - || { echo "build.sh $pkg: $3 is not the file the recipe names" >&2; exit 1; }
}

if [ -n "$wheel" ]; then
  # A pure-Python package: its project's wheel as it is (see above).
  [ "${3:-all}" = all ] || { echo "build.sh $pkg: a wheel to take as it is, nothing to build (no c or prepare)" >&2; exit 2; }
  mkdir -p "${PYTHON_SRC:-src}/wheels"
  # shellcheck disable=SC2086 # the url and the sha256
  set -- $wheel
  f="${PYTHON_SRC:-src}/wheels/$(basename "$1")"
  get "$1" "$2" "$f"
  cp "$f" "$out/"
  exec node "$here/../../wheels.mjs" check "$out/$(basename "$f")"
fi

case "${3:-all}" in
all)
  # In the container the repository is /work: paths are relative to its root, and the
  # container gets none of this environment but what is passed on here.
  [ -f tools/toolchain/wheels/build.sh ] || { echo "build.sh: run it from the repository root" >&2; exit 2; }
  H5BOX_TOOLCHAIN_IMAGE=${H5BOX_TOOLCHAIN_IMAGE:-h5box-toolchain:w13} tools/toolchain/run.sh env ${PYTHON_SRC:+PYTHON_SRC="$PYTHON_SRC"} \
    ${PYTHON_DEV:+PYTHON_DEV="$PYTHON_DEV"} ${PYTHON_BUILD:+PYTHON_BUILD="$PYTHON_BUILD"} ${JOBS:+JOBS="$JOBS"} ${PYC:+PYC="$PYC"} \
    sh tools/toolchain/wheels/build.sh "$pkg" "$2" c
  exec sh tools/toolchain/wheels/build.sh "$pkg" "$2" prepare
  ;;
c) ;;
prepare)
  set -- "$work"/dist/*.whl
  [ $# -eq 1 ] && [ -f "$1" ] || { echo "build.sh $pkg: no single wheel in $work/dist (run the c step first)" >&2; exit 1; }
  flag=
  [ "$asyncify" = yes ] && flag=--side-asyncify
  # shellcheck disable=SC2086 # no flag, or one
  node "$here/../../wheels.mjs" repack "$1" "$out/$(basename "$1")" $flag
  exec node "$here/../../wheels.mjs" check "$out/$(basename "$1")"
  ;;
*)
  echo "usage: build.sh <package> <out-dir> [c|prepare]" >&2
  exit 2
  ;;
esac

command -v wali-cc >/dev/null || { echo "build.sh c: run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
mkdir -p "${PYTHON_SRC:-src}/wheels"
src=$(cd "${PYTHON_SRC:-src}" && pwd)
dev=${PYTHON_DEV:-out/python/python3-dev.tar.gz}
buildpy=${PYTHON_BUILD:-$src/python-3.14.10-build/bin/python3.14}
jobs=${JOBS:-$(nproc)}

# The sources, each checked by its sha256.
wheels=
echo "$sources" | while read -r url sha; do
  [ -n "$url" ] || continue
  f=$(basename "$url")
  case "$f" in *.whl) f="wheels/$f" ;; esac
  get "$url" "$sha" "$src/$f"
done
for url in $(echo "$sources" | awk '$1 ~ /\.whl$/ { print $1 }'); do wheels="$wheels $src/wheels/$(basename "$url")"; done

rm -rf "$work"
mkdir -p "$work"
dist="$work/dist"
mkdir "$dist"
sh "$here/../python-cross.sh" "$work/cross" "$dev" "$buildpy"
py="$work/cross/bin/python3"
# shellcheck disable=SC2086 # one argument per wheel
[ -z "$wheels" ] || "$py" -m pip install -q --no-index --no-deps $wheels
PATH="$work/cross/bin:$PATH"
export PATH

# Helpers for build().
# unpack <file in $src>: a tarball into $work.
unpack() {
  tar -xf "$src/$1" -C "$work"
}
# pip_wheel <unpacked sdist> [pip arguments]: its wheel into $dist, built with
# the build tools installed (no isolation, no index, no dependencies). The
# times in the wheel's zip are the sdist's (its PKG-INFO's): the same sources
# give the same wheel. Everything the build printed is in $work/pip-wheel.log;
# a wasm-ld warning of a signature mismatch there fails the build (a call
# through the wrong function type traps at run time: docs/toolchain.md, 坑).
pip_wheel() {
  project=$(cd "$1" && pwd)
  shift
  log="$work/pip-wheel.log"
  if ! SOURCE_DATE_EPOCH=$(stat -c %Y "$project/PKG-INFO") "$py" -m pip wheel -v --no-build-isolation --no-index --no-deps \
    -w "$dist" "$project" "$@" >"$log" 2>&1; then
    tail -n 40 "$log" >&2
    echo "build.sh $pkg: pip wheel failed (the whole output: $log)" >&2
    return 1
  fi
  if grep -n "signature mismatch" "$log" >&2; then
    echo "build.sh $pkg: wasm-ld warned of a signature mismatch ($log)" >&2
    return 1
  fi
  grep -c "warning:" "$log" | xargs printf "build.sh $pkg: pip wheel done, %s compiler warnings (in $log)\n"
}
# meson_cross <file>: meson's cross file for the box (meson-cross.ini, the
# target interpreter filled in), for meson-python's --cross-file.
meson_cross() {
  sed "s|@BIN@|$work/cross/bin|g" "$here/meson-cross.ini" >"$1"
}

# add_pyc <wheel>: its modules compiled by the build machine's Python (the box's
# version: the same bytecode) into unchecked-hash .pyc files, as
# python3-lib.tar.gz has the standard library's: __pycache__/<module>.cpython-3x.pyc
# next to each .py, listed in RECORD, put before the .dist-info directory; the
# other entries keep their order and times. An image with the package installed
# (mkrootfs --wheels) has them, and Python does not compile the modules on their
# first import there (an image's files all have the same time, so a timestamp
# .pyc would not do). Not the test suites' (a tests/ directory): they compile when
# they run. pip in a box compiles every module again as it installs (its default).
# The c step does it unless PYC=no (docs/dynamic-loading.md, 第 4 步, has the numbers).
add_pyc() {
  "$work/cross/bin/build-python3" -E - "$1" <<'PY'
import base64, hashlib, io, os, posixpath, py_compile, re, sys, tempfile, zipfile
wheel = sys.argv[1]
with zipfile.ZipFile(wheel) as z:
    infos = z.infolist()
    data = {i.filename: z.read(i) for i in infos}
record = next(n for n in data if re.fullmatch(r"[^/]+\.dist-info/RECORD", n))
tag = sys.implementation.cache_tag
pycs, failed = [], []
with tempfile.TemporaryDirectory() as tmp:
    for i in infos:
        n = i.filename
        if not n.endswith(".py") or re.search(r"(^|/)tests/|^[^/]+\.(data|dist-info)/", n):
            continue
        head, tail = posixpath.split(n)
        source, cached = os.path.join(tmp, "m.py"), os.path.join(tmp, "m.pyc")
        with open(source, "wb") as f:
            f.write(data[n])
        try:
            py_compile.compile(source, cached, dfile=n, doraise=True, invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)
        except py_compile.PyCompileError:
            failed.append(n)
            continue
        info = zipfile.ZipInfo(posixpath.join(head, "__pycache__", f"{tail[:-3]}.{tag}.pyc"), i.date_time)
        info.compress_type, info.external_attr = zipfile.ZIP_DEFLATED, 0o100644 << 16
        with open(cached, "rb") as f:
            pycs.append((info, f.read()))
digest = lambda b: "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(b).digest()).rstrip(b"=").decode()
lines = data[record].decode().splitlines(keepends=True)
rows = [f"{info.filename},{digest(b)},{len(b)}\n" for info, b in pycs]
own = next(k for k, l in enumerate(lines) if l.startswith(record + ","))
data[record] = "".join(lines[:own] + rows + lines[own:]).encode()
out = io.BytesIO()
with zipfile.ZipFile(out, "w") as z:
    for k, i in enumerate(infos):
        if ".dist-info/" in i.filename and not any(".dist-info/" in j.filename for j in infos[:k]):
            for info, b in pycs:
                z.writestr(info, b)
        z.writestr(i, data[i.filename])
with open(wheel, "wb") as f:
    f.write(out.getvalue())
print(f"build.sh: {len(pycs)} .pyc into {os.path.basename(wheel)} ({sum(len(b) for _, b in pycs)} bytes)"
      + (f"; not compiled: {' '.join(failed)}" if failed else ""))
PY
}

cd "$work"
start=$(date +%s)
build
set -- "$dist"/*.whl
[ $# -eq 1 ] && [ -f "$1" ] || { echo "build.sh $pkg: build() left $# files in $dist, not one wheel" >&2; exit 1; }
[ "${PYC:-yes}" = no ] || add_pyc "$1"
echo "build.sh $pkg: $(basename "$1") ($(wc -c <"$1") bytes, $(($(date +%s) - start)) s)"
