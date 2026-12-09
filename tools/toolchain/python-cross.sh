#!/bin/sh
# The box's CPython as the build machine sees it: the "target interpreter"
# that cross-compiles extension modules for it with setuptools, meson-python
# or (later) maturin (docs/dynamic-loading.md, 调用跳板、ABI 陷阱与构建坑; docs/toolchain.md,
# "Python 的 C 扩展"). In the toolchain image, after build-python.sh:
#
#   tools/toolchain/python-cross.sh <dir> out/python/python3-dev.tar.gz src/python-3.14.10-build/bin/python3.14
#   <dir>/bin/python3 -m pip install setuptools        # build tools, pure Python ones
#   <dir>/bin/python3 -m pip wheel --no-build-isolation --no-deps -w dist <project>
#
# The third argument is CPython of the same version for the build machine
# (build-python.sh keeps the one it builds Python with in $PYTHON_SRC). <dir>
# becomes a copy of its installation, in which
#
#   bin/python3, python3.<minor>, python
#       run it with the target's sysconfig data (_PYTHON_SYSCONFIGDATA_NAME,
#       from python3-dev.tar.gz, its paths moved into <dir>) and platform
#       (_PYTHON_HOST_PLATFORM): EXT_SUFFIX is
#       .cpython-314-wasm32-linux-muslwali.so, get_platform()
#       linux-wasm32-wali (the wheel tag linux_wasm32_wali), CC wali-cc,
#       LDSHARED wali-cc -shared, and include/python3.<minor> holds the
#       target's headers. setuptools, meson-python and maturin take all of
#       that from sysconfig. Put <dir>/bin first on PATH for build systems
#       that look for python3 there (meson's checks do).
#   bin/build-python3
#       the same interpreter as itself, the build machine's Python: for
#       tools with native code, or anything that must not see the target.
#   bin/pip3   pip (from ensurepip, offline), whose scripts run as build-python3:
#       use <dir>/bin/python3 -m pip for the target's view.
#
# What it builds are side modules that still have to go through
# tools/prepare-wasm.mjs, like everything a box runs.
set -eu
[ $# -eq 3 ] || { echo "usage: python-cross.sh <dir> <python3-dev.tar.gz> <build python>" >&2; exit 2; }
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
dev=$(cd "$(dirname "$2")" && pwd)/$(basename "$2")
build=$3
ver=$("$build" -c 'import sys; print("%d.%d" % sys.version_info[:2])')
base=$("$build" -c 'import sys; print(sys.base_prefix)')

rm -rf "$1"
mkdir -p "$1"
dir=$(cd "$1" && pwd)
cp -a "$base/." "$dir/"
tmp="$dir/.dev"
mkdir "$tmp"
tar -xzf "$dev" -C "$tmp"
[ -f "$tmp/include/python$ver/Python.h" ] || { echo "$2 has no headers for Python $ver" >&2; exit 1; }
data=$(cd "$tmp/lib/python$ver" && ls _sysconfigdata_*.py)
config=$(cd "$tmp/lib/python$ver" && ls -d "config-$ver"-*)
case "$config" in
*-wasm32-linux-muslwali) ;;
*) echo "$2 is not for wasm32-linux-muslwali ($config)" >&2; exit 1 ;;
esac
rm -rf "$dir/include/python$ver"
mv "$tmp/include/python$ver" "$dir/include/"
mv "$tmp/lib/python$ver/$config" "$dir/lib/python$ver/"
# The target's paths (/usr/include/python3.x, /usr/lib/python3.x/config-...) are the copy's.
mkdir "$dir/target"
sed "s|'/usr/|'$dir/|g" "$tmp/lib/python$ver/$data" >"$dir/target/$data"
rm -rf "$tmp"

rm -f "$dir/bin/python3" "$dir/bin/python" "$dir/bin"/python*-config
mv "$dir/bin/python$ver" "$dir/bin/build-python$ver"
ln -s "build-python$ver" "$dir/bin/build-python3"
for n in "python$ver" python3 python; do
  cat >"$dir/bin/$n" <<EOF
#!/bin/sh
exec env _PYTHON_HOST_PLATFORM=linux-wasm32-wali _PYTHON_SYSCONFIGDATA_NAME=${data%.py} \\
  PYTHONPATH="$dir/target\${PYTHONPATH:+:\$PYTHONPATH}" "$dir/bin/build-python$ver" "\$@"
EOF
  chmod 755 "$dir/bin/$n"
done
"$dir/bin/build-python$ver" -m ensurepip --default-pip >"$dir/ensurepip.log" 2>&1 || { cat "$dir/ensurepip.log" >&2; exit 1; }
"$dir/bin/python3" - "$dir" <<'EOF'
import sys, sysconfig
ext, cc, inc = sysconfig.get_config_var("EXT_SUFFIX"), sysconfig.get_config_var("CC"), sysconfig.get_paths()["include"]
print(f"python-cross: {sys.argv[1]}: Python {sys.version.split()[0]}, EXT_SUFFIX {ext}, "
      f"platform {sysconfig.get_platform()}, CC {cc}, include {inc}")
EOF
