#!/bin/sh
# numpy without BLAS, cross-compiled for the dynamic-loading Python (question
# 8, best effort). In the C toolchain image, from the repository root, after
# tools/toolchain/build-python.sh (same PYTHON_SRC; its target-python.sh became
# tools/toolchain/python-cross.sh, which this does not use yet):
#
#   PYTHON_SRC=/work/src-py tools/toolchain/run.sh prototypes/dynamic-loading/python/build-numpy.sh <out-dir>
#
# How: meson with a cross file (wali-cc, and wali-c++ without -fexceptions:
# the image's libc++ has none, numpy-noexcept.py took the throws out), and for the "host"
# Python the build machine's interpreter dressed as the target one: a copy of
# its prefix whose include/ holds the target's headers, run with the target's
# sysconfig data (_PYTHON_SYSCONFIGDATA_NAME), as crossenv does. Cython and
# meson run on the build machine. out-dir gets numpy-root/ (meson install) and
# numpy.log; every step's output is in the log.
set -u
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
log="$out/numpy.log"
: >"$log"
src=$(cd "${PYTHON_SRC:-src}" && pwd)
v=3.14.10
pyver=3.14
buildpy="$src/python-$v-build"
build="$src/python-wali"
pysrc="$src/Python-$v"
step() {
  echo "== $*" | tee -a "$log"
  "$@" >>"$log" 2>&1 || { echo "   FAILED: $*" | tee -a "$log"; tail -40 "$log"; exit 1; }
}
fetch() {
  [ -f "$2" ] || curl -fsSL -o "$2" "$1"
  echo "$3  $2" | sha256sum -c --quiet -
}

# Build tools in the build machine's Python, from wheels fetched beforehand
# (WHEELS, default $PYTHON_SRC/wheels): that Python has no ssl module.
wheels=${WHEELS:-$src/wheels}
# The target Python as seen from the build machine: a copy of the build
# machine's (the tools go into the copy; pip in the original would stop the
# interpreter's own `make install` from installing pip).
fake="$out/target-python"
rm -rf "$fake"
cp -a "$buildpy" "$fake"
step "$fake/bin/python$pyver" -m ensurepip
step "$fake/bin/python$pyver" -m pip install --quiet --no-index --find-links "$wheels" meson==1.12.1 \
  meson-python==0.22.1 cython==3.3.1 pyproject-metadata==0.12.1 packaging==26.3
rm -rf "$fake/include/python$pyver"
mkdir -p "$fake/include/python$pyver"
cp -r "$pysrc"/Include/* "$fake/include/python$pyver/"
cp "$build/pyconfig.h" "$fake/include/python$pyver/"
sysdir="$build/$(cat "$build/pybuilddir.txt")"
name=$(basename "$(ls "$sysdir"/_sysconfigdata_*.py | head -1)" .py)
echo "target sysconfig: $name ($sysdir)" | tee -a "$log"
cat >"$out/target-python.sh" <<EOF
#!/bin/sh
exec env _PYTHON_HOST_PLATFORM=linux-wasm32 _PYTHON_SYSCONFIGDATA_NAME=$name PYTHONPATH=$sysdir\${PYTHONPATH:+:\$PYTHONPATH} "$fake/bin/python$pyver" "\$@"
EOF
chmod +x "$out/target-python.sh"
step "$out/target-python.sh" -c "import sysconfig; print(sysconfig.get_config_var('EXT_SUFFIX'), sysconfig.get_platform(), sysconfig.get_paths()['include'], sysconfig.get_config_var('SIZEOF_VOID_P'), sysconfig.get_config_var('SIZEOF_LONG'))"

np=2.5.5
fetch "https://files.pythonhosted.org/packages/4e/3a/8770c288c47f0b5c2a786d3c20e79f66fd245f2d42cd232d7cd5e00e83e5/numpy-$np.tar.gz" \
  "$src/numpy-$np.tar.gz" 5cddc243c75114ba845f01b1f87aca1572dbf7b6c2d88636ed3e1d2bccd7f1bf
rm -rf "$out/numpy-$np" "$out/build" "$out/numpy-root"
tar -xzf "$src/numpy-$np.tar.gz" -C "$out"
step python3 "$here/numpy-noexcept.py" "$out/numpy-$np"
# numpy's meson.build asks for -fexceptions (unique.cpp): dropped.
cat >"$out/wali-c++-noexcept" <<'EOF'
#!/bin/sh
for a in "$@"; do
  shift
  case "$a" in -fexceptions | -fcxx-exceptions) continue ;; esac
  set -- "$@" "$a"
done
exec wali-c++ "$@"
EOF
chmod +x "$out/wali-c++-noexcept"
cat >"$out/wali.ini" <<EOF
[binaries]
c = 'wali-cc'
cpp = '$out/wali-c++-noexcept'
ar = 'llvm-ar'
strip = 'llvm-strip'
python = '$out/target-python.sh'
cython = '$fake/bin/cython'

[host_machine]
system = 'linux'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'

[properties]
longdouble_format = 'IEEE_QUAD_LE'
needs_exe_wrapper = true
EOF
# meson's checks (Cython's included) look for python3 on PATH: it has to be the target's.
mkdir -p "$out/bin"
ln -sf "$out/target-python.sh" "$out/bin/python3"
ln -sf "$out/target-python.sh" "$out/bin/python"
export PATH="$out/bin:$fake/bin:$PATH"
# meson itself runs in the dressed-up interpreter too: its own checks (Cython's sanity check compiles
# against the Python meson runs in) then see the target's headers and sizes.
# numpy builds with its own copy of meson (vendored-meson: the `features` module of its SIMD dispatch).
meson() { "$out/target-python.sh" "$out/numpy-$np/vendored-meson/meson/meson.py" "$@"; }
step meson setup "$out/build" "$out/numpy-$np" --cross-file "$out/wali.ini" --prefix=/usr \
  -Dbuildtype=release -Db_ndebug=if-release -Dallow-noblas=true -Dblas=none -Dlapack=none \
  -Ddisable-optimization=true -Dcpu-baseline=none -Dcpu-dispatch=none -Ddisable-highway=true -Ddisable-svml=true \
  -Ddisable-intel-sort=true
step ninja -C "$out/build" -j"${JOBS:-16}"
step meson install -C "$out/build" --destdir "$out/numpy-root"
find "$out/numpy-root" -name '*.so' -exec ls -l {} + | tee -a "$log"
