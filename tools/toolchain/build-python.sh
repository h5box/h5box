#!/bin/sh
# Builds CPython for h5box: one python3.wasm with the standard library's
# extension modules, OpenSSL, SQLite, zlib, bzip2, liblzma (XZ Utils) and
# libzstd built in, that loads other
# extension modules as shared libraries (dlopen; docs/dynamic-loading.md),
# and its library (the standard library, compiled, and pip). Runs inside the
# toolchain image (h5box-toolchain:w13 or later: its libc has dlopen, and
# wali-cc links side modules with -shared):
#
#   tools/toolchain/run.sh tools/toolchain/build-python.sh [out-dir]
#   node tools/prepare-wasm.mjs out/python/python3.wasm demo/apps/python3.wasm -O
#   cp out/python/python3-lib.tar.gz demo/apps/
#
# Sources are downloaded and checked into $PYTHON_SRC (default: src/) and
# built there. out-dir (default: out/python) receives python3.wasm (not yet
# prepared: Python forks for subprocess), python3-lib.tar.gz (below),
# python3-dev.tar.gz (the headers, config-3.14-*/ and _sysconfigdata_*.py,
# relative to /usr: what cross-compiling an extension module needs on the
# build machine, tools/toolchain/python-cross.sh; not for the box), python.config
# (the configure arguments and which modules were built) and the build logs. PYTHON_VERSION and PYTHON_SHA256, OPENSSL_VERSION and
# OPENSSL_SHA256, SQLITE_VERSION (as in the file name, 3540100 = 3.54.1),
# SQLITE_YEAR and SQLITE_SHA256, ZLIB_VERSION and ZLIB_SHA256, BZIP2_VERSION
# and BZIP2_SHA256, XZ_VERSION and XZ_SHA256, ZSTD_VERSION and ZSTD_SHA256
# select other releases. The libc needs patches/wali-musl-ssize-max.patch (an image built
# before it gives a python3 that fails at start-up with "too many digits in
# integer").
#
# Python 3.14: the newest line with a year of bug-fix releases behind it, and
# the first whose REPL needs neither readline nor curses. CPython
# cross-compiles with a Python of the same version on the build machine: the
# script builds one first (with zlib, to install pip) and keeps it in
# $PYTHON_SRC/python-<version>-build.
#
# Layout in a box (prefix /usr; python3-lib.tar.gz holds everything below
# but the binary, relative to /usr: unpack it at /usr):
#
#   /usr/bin/python3                python3.wasm, prepared
#   /usr/bin/python3.14, python -> python3
#   /usr/bin/pip3, pip3.14, pydoc3, pydoc3.14   scripts (#!/usr/bin/python3.14)
#   /usr/lib/python3.14/            the standard library: .py sources, and
#                                   __pycache__/*.pyc compiled ahead of time
#                                   as unchecked-hash pycs (Python never
#                                   compares them with the sources, which
#                                   are only read for tracebacks)
#   /usr/lib/python3.14/lib-dynload/   empty; Python looks for it at start-up
#   /usr/lib/python3.14/site-packages/  pip; `pip install` puts packages here
#   /etc/ssl/cert.pem               OpenSSL's default CA file: a link to
#                                   /etc/ssl/certs/ca-certificates.crt
#                                   (as on Alpine), added by mkrootfs
#   /etc/pip.conf                   added by mkrootfs: no warning about root,
#                                   no check for a newer pip
#
# A tree of files rather than python314.zip: the root filesystem image loads
# a file whole on first use, so a zip is downloaded in full (8.9 MB more at
# the first start in Chromium) and read through zipimport on every start.
#
# What is built in: everything the standard library has a C module for,
# except what needs a library or a facility that a box does not have:
# ctypes (libffi; no dynamic code), tkinter and IDLE (Tk; they are left out
# of the library too, with turtle and turtledemo), curses (ncurses; the
# REPL of 3.14 reads terminal capabilities itself), readline (GNU readline
# is GPL; the REPL does its own line editing), dbm.gnu and dbm.ndbm (dbm
# uses dbm.sqlite3), uuid's C part (libuuid; the module works without it),
# and the test extension modules. None of the modules is loaded
# dynamically: a start loads no library. bz2, lzma and compression.zstd
# have their libraries built here, static, as OpenSSL, SQLite and zlib.
#
# Extension modules from elsewhere are side modules (wali-cc -fPIC, -shared;
# prepare-wasm), named <name>.cpython-314-wasm32-linux-muslwali.so (the
# platform triplet, patches/python-wali-platform.patch); wheels for them are
# tagged linux_wasm32_wali (sysconfig.get_platform() is linux-wasm32-wali).
# The interpreter is linked -rdynamic (its symbols and the whole libc
# exported, a function table that can grow), and calls a library's
# functions through the call trampoline where CPython calls them through a
# pointer of another type (patches/python-wali-trampoline.patch).
#
# TLS: OpenSSL 3.5, the long-term support release (until April 2030):
# CPython's ssl module needs OpenSSL, and hashlib uses it too. Its default
# CA file is /etc/ssl/cert.pem, its directory /etc/ssl/certs (no hashed
# links there, so only the file counts); SSL_CERT_FILE points elsewhere.
set -eu

python_version=${PYTHON_VERSION:-3.14.10}
python_sha256=${PYTHON_SHA256:-de414a57119abef52784d8993e341d53aed635fc2b05c2607d9f98a2c5b72032}
openssl_version=${OPENSSL_VERSION:-3.5.9}
openssl_sha256=${OPENSSL_SHA256:-603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a}
sqlite_version=${SQLITE_VERSION:-3540100}
sqlite_year=${SQLITE_YEAR:-2026}
sqlite_sha256=${SQLITE_SHA256:-926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e}
# The same zlib as build-curl.sh.
zlib_version=${ZLIB_VERSION:-1.4}
zlib_sha256=${ZLIB_SHA256:-4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c}
# bzip2 from sourceware.org (the tarball whose signature by its maintainer, Mark Wielaard, was checked); the
# same XZ Utils and Zstandard as build-xz.sh and build-zstd.sh.
bzip2_version=${BZIP2_VERSION:-1.0.8}
bzip2_sha256=${BZIP2_SHA256:-ab5a03176ee106d3f0fa90e381da478ddae405918153cca248e682cd0c4a2269}
xz_version=${XZ_VERSION:-5.8.4}
xz_sha256=${XZ_SHA256:-0014c7886930454fe8bd4228665b51af55eeae560ea135c9c4cd33f55b2591d9}
zstd_version=${ZSTD_VERSION:-1.5.7}
zstd_sha256=${ZSTD_SHA256:-eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3}
out=${1:-out/python}
src=${PYTHON_SRC:-src}
jobs=${JOBS:-$(nproc)}

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
pyver=${python_version%.*}

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}
fetch "https://www.python.org/ftp/python/$python_version/Python-$python_version.tar.xz" \
  "$src/Python-$python_version.tar.xz" "$python_sha256"
fetch "https://github.com/openssl/openssl/releases/download/openssl-$openssl_version/openssl-$openssl_version.tar.gz" \
  "$src/openssl-$openssl_version.tar.gz" "$openssl_sha256"
fetch "https://sqlite.org/$sqlite_year/sqlite-autoconf-$sqlite_version.tar.gz" \
  "$src/sqlite-autoconf-$sqlite_version.tar.gz" "$sqlite_sha256"
fetch "https://github.com/madler/zlib/releases/download/v$zlib_version/zlib-$zlib_version.tar.xz" \
  "$src/zlib-$zlib_version.tar.xz" "$zlib_sha256"
fetch "https://sourceware.org/pub/bzip2/bzip2-$bzip2_version.tar.gz" "$src/bzip2-$bzip2_version.tar.gz" "$bzip2_sha256"
fetch "https://github.com/tukaani-project/xz/releases/download/v$xz_version/xz-$xz_version.tar.gz" \
  "$src/xz-$xz_version.tar.gz" "$xz_sha256"
fetch "https://github.com/facebook/zstd/releases/download/v$zstd_version/zstd-$zstd_version.tar.gz" \
  "$src/zstd-$zstd_version.tar.gz" "$zstd_sha256"

start=$(date +%s)
pysrc="$src/Python-$python_version"
rm -rf "$pysrc"
tar -xJf "$pysrc.tar.xz" -C "$src"
# h5box's changes (patches/python-*.patch).
for p in "$here"/patches/python-*.patch; do patch -s -p1 -d "$pysrc" <"$p"; done
# The build date in sys.version (clang's __DATE__ and __TIME__): the
# release's, so that the same sources give the same binary.
SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-$(stat -c %Y "$pysrc/configure")}
export SOURCE_DATE_EPOCH
# Run a command with the build machine's compiler (the image's environment
# names the WALI one).
native() { env CC=gcc AR=ar RANLIB=ranlib NM=nm STRIP=strip OBJCOPY=objcopy OBJDUMP=objdump "$@"; }

# The build Python: the same version, for the build machine, with zlib (pip
# comes as a wheel). Kept between runs.
buildpy="$src/python-$python_version-build"
if [ ! -x "$buildpy/bin/python$pyver" ]; then
  rm -rf "$buildpy" "$src/python-native"
  mkdir -p "$src/python-native/zlib"
  (
    tar -xJf "$src/zlib-$zlib_version.tar.xz" -C "$src/python-native/zlib" --strip-components=1
    cd "$src/python-native/zlib"
    native CFLAGS=-O2 ./configure --static --prefix="$buildpy"
    native make -j"$jobs" libz.a
    native make install
    mkdir ../build && cd ../build
    native CPPFLAGS="-I$buildpy/include" LDFLAGS="-L$buildpy/lib" \
      "$pysrc/configure" --prefix="$buildpy" --without-ensurepip --disable-test-modules
    native make -j"$jobs"
    native make install
  ) >"$out/build-python.log" 2>&1 || { tail -30 "$out/build-python.log" >&2; exit 1; }
  rm -rf "$src/python-native"
fi

# The libraries, static, in one private prefix.
prefix="$src/python-$python_version-wali"
rm -rf "$prefix"
mkdir -p "$prefix/include" "$prefix/lib"

zlib="$src/zlib-$zlib_version"
rm -rf "$zlib"
tar -xJf "$zlib.tar.xz" -C "$src"
(
  cd "$zlib"
  CC=wali-cc AR=llvm-ar RANLIB=llvm-ranlib CFLAGS=-O2 ./configure --static --prefix="$prefix"
  make -j"$jobs" libz.a
  make install
) >"$out/zlib.log" 2>&1 || { tail -30 "$out/zlib.log" >&2; exit 1; }

# OpenSSL: the generic 32-bit Linux target without assembly. WALI's long is
# 64 bits, but linux-generic32 does its bignum arithmetic in unsigned int
# (THIRTY_TWO_BIT), which fits wasm32. No engines, no dynamic loading.
# Hidden symbols: the target compiles with -fPIC, which wali-cc takes for
# code of a shared library (default visibility), and the interpreter is
# linked -rdynamic: OpenSSL's some 3500 functions would be exported, for no
# extension module (one that wants OpenSSL brings its own), at some 0.7 MB.
openssl="$src/openssl-$openssl_version"
rm -rf "$openssl"
tar -xzf "$openssl.tar.gz" -C "$src"
(
  cd "$openssl"
  ./Configure linux-generic32 no-asm no-shared no-dso no-engine no-async no-afalgeng no-tests no-docs \
    --prefix="$prefix" --libdir=lib --openssldir=/etc/ssl -O2 -fvisibility=hidden
  make -j"$jobs" build_libs
  make install_dev
) >"$out/openssl.log" 2>&1 || { tail -30 "$out/openssl.log" >&2; exit 1; }

# SQLite: the amalgamation, thread-safe, without extension loading, and with the box's default VFS (no
# memory shared between processes: WAL only under exclusive locking, as for node:sqlite; sqlite-noshm.c).
sqlite="$src/sqlite-autoconf-$sqlite_version"
rm -rf "$sqlite"
tar -xzf "$sqlite.tar.gz" -C "$src"
(
  cd "$sqlite"
  wali-cc -O2 -DSQLITE_THREADSAFE=1 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_ENABLE_FTS5 \
    -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_EXTRA_INIT=sq_init -c sqlite3.c -o sqlite3.o
  wali-cc -O2 -DSQLITE_THREADSAFE=1 -I. -c "$here/sqlite-noshm.c" -o sqlite-noshm.o
  llvm-ar rcs "$prefix/lib/libsqlite3.a" sqlite3.o sqlite-noshm.o
  cp sqlite3.h sqlite3ext.h "$prefix/include/"
) >"$out/sqlite.log" 2>&1 || { tail -30 "$out/sqlite.log" >&2; exit 1; }

# The compression libraries of bz2, lzma and compression.zstd, static (not exported: wali-cc
# compiles code that is not -fPIC with hidden symbols). bzip2: libbz2's seven sources, as its
# Makefile compiles them.
bzip2="$src/bzip2-$bzip2_version"
rm -rf "$bzip2"
tar -xzf "$bzip2.tar.gz" -C "$src"
(
  cd "$bzip2"
  set -- blocksort huffman crctable randtable compress decompress bzlib
  for f in "$@"; do wali-cc -O2 -D_FILE_OFFSET_BITS=64 -c "$f.c" -o "$f.o"; done
  llvm-ar rcs "$prefix/lib/libbz2.a" $(printf '%s.o ' "$@")
  cp bzlib.h "$prefix/include/"
) >"$out/bzip2.log" 2>&1 || { tail -30 "$out/bzip2.log" >&2; exit 1; }
# liblzma alone (none of XZ Utils' programs), with threads (lzma's multithreaded .xz encoder). C17
# for the reason build-xz.sh gives.
xz="$src/xz-$xz_version"
rm -rf "$xz"
tar -xzf "$xz.tar.gz" -C "$src"
(
  cd "$xz"
  CFLAGS='-O2 -std=gnu17' wali-configure ./configure --prefix="$prefix" --disable-shared --enable-threads=posix \
    --disable-xz --disable-xzdec --disable-lzmadec --disable-lzmainfo --disable-lzma-links --disable-scripts \
    --disable-doc --disable-nls
  make -C src/liblzma -j"$jobs" install
) >"$out/liblzma.log" 2>&1 || { tail -30 "$out/liblzma.log" >&2; exit 1; }
# libzstd: the static library, multithreaded (compression.zstd's nb_workers), without its x86-64
# assembly.
zstd="$src/zstd-$zstd_version"
rm -rf "$zstd"
tar -xzf "$zstd.tar.gz" -C "$src"
(
  cd "$zstd/lib"
  make -j"$jobs" libzstd.a-mt CC=wali-cc AR=llvm-ar CFLAGS=-O2 ZSTD_NO_ASM=1
  cp libzstd.a "$prefix/lib/"
  cp zstd.h zstd_errors.h zdict.h "$prefix/include/"
) >"$out/zstd.log" 2>&1 || { tail -30 "$out/zstd.log" >&2; exit 1; }

# CPython. Answers for the checks configure cannot run when cross-compiling,
# and dlopen (configure cannot link against libdl when cross-compiling): the
# standard library's modules are built in all the same (wasm32 builds them
# statically), dynload_shlib.c loads the others.
# sem_getvalue() works (named semaphores are the kernel's, with the patched
# libc): without it multiprocessing's Queue.qsize() raises NotImplementedError.
#
# The C stack: Python checks its depth against the size it assumes, which
# defaults to 4 MB where wali-cc's main stack is 1 MiB; tell it 1 MiB, and
# give threads 1 MiB too (musl's default is 128 KiB). The engine's own stack
# can run out first, though: in Chromium a few hundred levels of recursion
# through C (json.loads of deeply nested input, recursive __repr__) end the
# process with SIGSEGV instead of a RecursionError (Node allows several
# times more). Plain Python recursion does not use the C stack. -O2 rather
# than CPython's -O3: smaller code, which Asyncify grows by half again.
build="$src/python-wali"
rm -rf "$build"
mkdir -p "$build"
cat >"$build/config.site" <<'EOF'
ac_cv_file__dev_ptmx=yes
ac_cv_file__dev_ptc=no
ac_cv_buggy_getaddrinfo=no
ac_cv_func_dlopen=yes
ac_cv_lib_dl_dlopen=yes
ac_cv_broken_sem_getvalue=no
EOF
set -- --prefix=/usr --with-build-python="$buildpy/bin/python$pyver" \
  --disable-shared --without-static-libpython --disable-test-modules --with-ensurepip=install \
  --without-mimalloc --without-readline --enable-ipv6 \
  --with-openssl="$prefix" --with-openssl-rpath=no
(
  cd "$build"
  CONFIG_SITE="$build/config.site" CFLAGS=-O2 \
    CPPFLAGS="-D_Py_LINKER_THREAD_STACK_SIZE=1048576 -DTHREAD_STACK_SIZE=1048576" LDFLAGS=-Wl,--strip-debug \
    ZLIB_CFLAGS="-I$prefix/include" ZLIB_LIBS="-L$prefix/lib -lz" \
    LIBSQLITE3_CFLAGS="-I$prefix/include" LIBSQLITE3_LIBS="-L$prefix/lib -lsqlite3 -lm" \
    BZIP2_CFLAGS="-I$prefix/include" BZIP2_LIBS="-L$prefix/lib -lbz2" \
    LIBLZMA_CFLAGS="-I$prefix/include" LIBLZMA_LIBS="-L$prefix/lib -llzma" \
    LIBZSTD_CFLAGS="-I$prefix/include" LIBZSTD_LIBS="-L$prefix/lib -lzstd" \
    wali-configure "$pysrc/configure" "$@"
) >"$out/configure.log" 2>&1 || { tail -30 "$out/configure.log" >&2; exit 1; }
# Extension modules need the interpreter's symbols and the libc's: Linux
# builds export them with LINKFORSHARED=-export-dynamic; wali-cc's -rdynamic
# also links the whole libc and makes the function table growable.
if ! make -C "$build" -j"$jobs" LINKFORSHARED=-rdynamic >"$out/build.log" 2>&1; then
  tail -40 "$out/build.log" >&2
  exit 1
fi
# The modules of the libraries built above are in (configure leaves out a module whose library it cannot find).
for m in _bz2 _lzma _zstd _ssl _sqlite3 zlib; do
  grep -q "PyInit_$m\b" "$build/Modules/config.c" || { echo "build-python.sh: $m is not built in (see $out/configure.log)" >&2; exit 1; }
done
cp "$build/python" "$out/python3.wasm"
{
  echo "# CPython $python_version, OpenSSL $openssl_version, SQLite $sqlite_version, zlib $zlib_version," \
    "bzip2 $bzip2_version, liblzma $xz_version, libzstd $zstd_version"
  echo "# configure $*"
  sed -n '/^The necessary bits/,$p' "$out/build.log"
} >"$out/python.config"

# The library: `make install` into a staging directory, compiled as
# unchecked-hash pycs at optimization level 0 only (ensurepip installs pip,
# so its pycs are made again), without what cannot work in a box.
stage="$build/stage"
usr="$stage/usr"
lib="$usr/lib/python$pyver"
rm -rf "$stage"
make -C "$build" install LINKFORSHARED=-rdynamic DESTDIR="$stage" COMPILEALL_OPTS="-j0 --invalidation-mode unchecked-hash" \
  >"$out/install.log" 2>&1 || { tail -30 "$out/install.log" >&2; exit 1; }
# What cross-compiling extension modules needs, aside: the headers, config-<ver>-<triplet>/ and the sysconfig data.
(cd "$usr" && tar --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -cf - include \
  lib/python$pyver/config-"$pyver"-* lib/python$pyver/_sysconfigdata_*.py) | gzip -9n >"$out/python3-dev.tar.gz"
rm -rf "$usr/include" "$usr/share" "$usr/lib/pkgconfig" "$lib"/config-"$pyver"* \
  "$lib/tkinter" "$lib/idlelib" "$lib/turtledemo" "$lib/turtle.py" "$lib/__pycache__"/turtle.*
find "$lib" -name '*.opt-[12].pyc' -delete
find "$lib/site-packages" -name __pycache__ -prune -exec rm -rf {} +
"$buildpy/bin/python$pyver" -E -m compileall -q -j0 --invalidation-mode unchecked-hash \
  -d "/usr/lib/python$pyver/site-packages" "$lib/site-packages" >>"$out/install.log"
# The binary is shipped on its own as /usr/bin/python3; the scripts run it.
rm -f "$usr/bin"/python* "$usr/bin"/idle*
ln -s python3 "$usr/bin/python$pyver"
ln -s python3 "$usr/bin/python"
for f in "$usr/bin"/*; do
  [ -L "$f" ] || sed -i "1s|^#!.*python.*|#!/usr/bin/python$pyver|" "$f"
done
tar -C "$usr" --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -cf - bin lib | gzip -9n >"$out/python3-lib.tar.gz"

echo "python $python_version: $out/python3.wasm ($(wc -c <"$out/python3.wasm") bytes)," \
  "python3-lib.tar.gz ($(wc -c <"$out/python3-lib.tar.gz") bytes)," \
  "python3-dev.tar.gz ($(wc -c <"$out/python3-dev.tar.gz") bytes), $(($(date +%s) - start)) s"
