#!/bin/sh
# Links python3.wasm again in a build-python-dl.sh tree (same PYTHON_SRC),
# against another libc (H5DL_LIBC), and reports what the interpreter exports.
# In the C toolchain image, from the repository root:
#
#   PYTHON_SRC=/work/src-py H5DL_LIBC=/work/prototypes/dynamic-loading/out/sysroot-vis \
#     tools/toolchain/run.sh prototypes/dynamic-loading/python/relink-python-dl.sh <out-dir> [extra link args]
set -eu
src=$(cd "${PYTHON_SRC:-src}" && pwd)
build="$src/python-wali"
out=$1
shift
mkdir -p "$out"
libc=${H5DL_LIBC:?}
rm -f "$build/python"
make -C "$build" python LINKFORSHARED="-Wl,--export-dynamic -Wl,--growable-table -Wl,--whole-archive $libc/libc.a -Wl,--no-whole-archive $*" \
  >"$out/relink.log" 2>&1 || { tail -30 "$out/relink.log"; exit 1; }
cp "$build/python" "$out/python3.wasm"
ls -l "$out/python3.wasm"
