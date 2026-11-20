#!/bin/sh
# C extension modules as side modules for the Python with dynamic loading
# (tools/toolchain/build-python.sh), compiled straight from their sources with the
# interpreter's headers: CPython's own example module xxlimited, and two
# packages from PyPI whose C parts are self-contained (regex, markupsafe).
# In the C toolchain image, from the repository root, after build-python.sh
# (the product's way is a wheel through tools/toolchain/python-cross.sh):
#
#   PYTHON_SRC=/work/src-py tools/toolchain/run.sh prototypes/dynamic-loading/python/build-ext.sh <python-out> <out-dir>
#
# out-dir gets site-packages/ with the packages (their .py files and the
# .so side modules, not yet prepared) and ext.log.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
py=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)
src=${PYTHON_SRC:-src}
src=$(cd "$src" && pwd)
v=3.14.10
pysrc="$src/Python-$v"
build="$src/python-wali"
cc=wali-cc
ext=$(sed -n 's/^EXT_SUFFIX=[ \t]*//p' "$build/Makefile")
echo "EXT_SUFFIX=$ext" | tee "$out/ext.log"
inc="-I$pysrc/Include -I$build"
sp="$out/site-packages"
rm -rf "$sp"
mkdir -p "$sp"
fetch() { # url file sha256
  [ -f "$2" ] || curl -fsSL -o "$2" "$1"
  echo "$3  $2" | sha256sum -c --quiet -
}

# CPython's example of the limited API.
"$cc" -O2 -fPIC $inc -c "$pysrc/Modules/xxlimited.c" -o "$out/xxlimited.o"
"$cc" -shared -o "$sp/xxlimited$ext" "$out/xxlimited.o"

# regex: the module, _regex.c and _regex_unicode.c, and its Python part.
regex=2026.11.19
fetch "https://files.pythonhosted.org/packages/b8/17/ef8c46a9e7cf2304968eb260f594bbd4220fab6281e64c090cdd85884511/regex-$regex.tar.gz" \
  "$src/regex-$regex.tar.gz" 2826a006b68acfd3ed5074433caafe21d7f9d026eb82cb856724a4a893a70915
rm -rf "$out/regex-$regex"
tar -xzf "$src/regex-$regex.tar.gz" -C "$out"
r=$(dirname "$(find "$out/regex-$regex" -name _regex.c | head -1)")
pkg=$(dirname "$(find "$out/regex-$regex" -name _regex_core.py | head -1)")
echo "regex sources: ${r#$out/}, package: ${pkg#$out/}" | tee -a "$out/ext.log"
mkdir -p "$sp/regex"
cp "$pkg"/*.py "$sp/regex/"
for f in _regex _regex_unicode; do "$cc" -O2 -fPIC $inc -c "$r/$f.c" -o "$out/$f.o"; done
"$cc" -shared -o "$sp/regex/_regex$ext" "$out/_regex.o" "$out/_regex_unicode.o"
echo "regex $regex: $(wc -c <"$sp/regex/_regex$ext") bytes" | tee -a "$out/ext.log"

# markupsafe: _speedups.c.
ms=3.0.4
fetch "https://files.pythonhosted.org/packages/38/9b/e422a865e1d5d57d0e509b4e0bf1c1a70a7f6382c29a5aa428df994c8bc8/markupsafe-$ms.tar.gz" \
  "$src/markupsafe-$ms.tar.gz" 2e9ad7dd851bf45fab9f75cbff4cb493fee9979e8d8c7c9c3ee119022518edd6
rm -rf "$out/markupsafe-$ms"
tar -xzf "$src/markupsafe-$ms.tar.gz" -C "$out"
m=$(dirname "$(find "$out/markupsafe-$ms" -name _speedups.c | head -1)")
mkdir -p "$sp/markupsafe"
cp "$m"/*.py "$sp/markupsafe/"
"$cc" -O2 -fPIC $inc -c "$m/_speedups.c" -o "$out/_speedups.o"
"$cc" -shared -o "$sp/markupsafe/_speedups$ext" "$out/_speedups.o"
ls -lR "$sp" | tee -a "$out/ext.log"
