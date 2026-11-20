#!/bin/sh
# SPDX-License-Identifier: Apache-2.0 OR MIT
# Builds the extension modules of the Python cases (tests/integration/python-ext-cases.ts):
# h5ext (h5ext.c, the call sites of the call trampoline and more) and
# CPython's xxlimited (the limited API: xxlimited.abi3.so) as wheels, with
# tools/toolchain/python-cross.sh and setuptools, as any project with C
# extensions is cross-compiled for the box; h5abi (h5abi.c, built for another
# ABI on purpose) with wali-cc alone; h5pyb (h5pyb.cpp, pybind11, C++
# exceptions) with wali-c++ -fwasm-exceptions alone, pybind11's headers from
# its release on PyPI (pinned below; not in the repository, PYBIND11_TARBALL
# instead of the download). From the repository root, in two steps:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:d6x tools/toolchain/run.sh env PYTHON_DEV=out/python/python3-dev.tar.gz \
#     PYTHON_BUILD=src/python-3.14.10-build/bin/python3.14 PYTHON_TARBALL=src/Python-3.14.10.tar.xz \
#     [WHEELS=<dir with setuptools' wheel>] sh tests/programs/py/build.sh out/py c
#   sh tests/programs/py/build.sh out/py prepare        # on the host, with Node: tools/prepare-wasm.mjs
#
# PYTHON_DEV and PYTHON_BUILD come from tools/toolchain/build-python.sh (its
# out-dir and $PYTHON_SRC); PYTHON_TARBALL is the CPython release it builds
# (for Modules/xxlimited.c). setuptools comes from WHEELS, without it from PyPI.
# c writes the wheels to <out>/wheels and the linked modules to <out>;
# prepare writes them prepared to tests/programs/bin/py/plain (the default:
# no Asyncify) and tests/programs/bin/py/async (prepare-wasm --side-asyncify),
# which are committed (h5pyb only in plain/: C++ exceptions and Asyncify do
# not go together, docs/dynamic-loading.md).
set -eu
out=$1
step=$2
src=tests/programs/py
setuptools=84.2.1
pybind11=3.1.0
pybind11_url=https://files.pythonhosted.org/packages/76/f3/95b0f40b31df41dbfe6bb0857419c9442c15839cbac4796f1c26ae0b6081/pybind11-3.1.0.tar.gz
pybind11_sha256=a1cc06b524ab3edca51f8ad3895f9c4fa20b8b19283173dff4ae781449dc9639

case "$step" in
c)
  rm -rf "$out"
  mkdir -p "$out/obj"
  sh tools/toolchain/python-cross.sh "$out/cross" "$PYTHON_DEV" "$PYTHON_BUILD"
  py="$out/cross/bin/python3"
  if [ -n "${WHEELS:-}" ]; then
    "$py" -m pip install -q --no-index --find-links "$WHEELS" "setuptools==$setuptools"
  else
    "$py" -m pip install -q "setuptools==$setuptools"
  fi
  ext=$("$py" -c 'import sysconfig; print(sysconfig.get_config_var("EXT_SUFFIX"))')
  # The projects are copied: setuptools writes its build directory into them.
  mkdir "$out/obj/h5ext" "$out/obj/xxlimited"
  cp "$src/h5ext.c" "$src/setup.py" "$src/pyproject.toml" "$out/obj/h5ext/"
  cp "$src/xxlimited/setup.py" "$src/xxlimited/pyproject.toml" "$out/obj/xxlimited/"
  tar -xJf "$PYTHON_TARBALL" -C "$out/obj/xxlimited" --strip-components=2 --wildcards '*/Modules/xxlimited.c'
  for p in h5ext xxlimited; do
    "$py" -m pip wheel -q --no-build-isolation --no-deps -w "$out/wheels" "$out/obj/$p"
  done
  "$py" - "$out" "$out"/wheels/*.whl <<'EOF'
import sys, zipfile
for wheel in sys.argv[2:]:
    with zipfile.ZipFile(wheel) as z:
        tag = next(l for l in z.read(next(n for n in z.namelist() if n.endswith(".dist-info/WHEEL"))).decode().splitlines() if l.startswith("Tag:"))
        for n in z.namelist():
            if n.endswith(".so"):
                z.extract(n, sys.argv[1])
                print(f"{wheel.rsplit('/', 1)[1]}: {n} ({tag})")
EOF
  wali-cc -O2 -fPIC -c "$src/h5abi.c" -o "$out/obj/h5abi.o"
  wali-cc -shared -o "$out/h5abi$ext" "$out/obj/h5abi.o"
  tarball=${PYBIND11_TARBALL:-$out/obj/pybind11-$pybind11.tar.gz}
  [ -f "$tarball" ] || curl -fsSL -o "$tarball" "$pybind11_url"
  echo "$pybind11_sha256  $tarball" | sha256sum -c -
  tar -xzf "$tarball" -C "$out/obj"
  include=$("$py" -c 'import sysconfig; print(sysconfig.get_paths()["include"])')
  wali-c++ -O2 -fPIC -fwasm-exceptions -I"$out/obj/pybind11-$pybind11/include" -I"$include" -c "$src/h5pyb.cpp" -o "$out/obj/h5pyb.o"
  wali-c++ -fwasm-exceptions -shared -o "$out/h5pyb$ext" "$out/obj/h5pyb.o"
  ls -l "$out"/*.so "$out"/wheels
  ;;
prepare)
  bin=tests/programs/bin/py
  rm -rf "$bin"
  mkdir -p "$bin/plain" "$bin/async"
  for f in "$out"/*.so; do
    n=$(basename "$f")
    node tools/prepare-wasm.mjs "$f" "$bin/plain/$n" -O
    case "$n" in
    h5abi.* | h5pyb.*) ;;
    *) node tools/prepare-wasm.mjs "$f" "$bin/async/$n" -O --side-asyncify ;;
    esac
  done
  ;;
*)
  echo "usage: build.sh <out> c|prepare" >&2
  exit 2
  ;;
esac
