#!/bin/sh
# Builds node-native.wasm, the native library of h5box's Node.js runtime: one
# WebAssembly module with Mbed TLS (and TF-PSA-Crypto) for crypto and TLS,
# Brotli and Zstandard for zlib, nghttp2 for http2 and SQLite for sqlite,
# under the exports of node-native/*.c and part of SQLite's API. The runtime
# instantiates it once in a node process (src/nodejs/bindings/native.ts).
# Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-node-native.sh [out-dir]
#   cp out/node-native/node-native.wasm demo/apps/node-native.wasmlib
#   npm run build:node                    (embeds it in demo/apps/node.jsexe)
#
# It is not a program: the file name keeps it out of /usr/bin (tests and
# tools/mkrootfs.mjs install every demo/apps/*.wasm there). Mbed TLS is the
# same pinned, checked release as curl's (build-curl.sh), built separately
# with node-native/tls-config.h: entropy comes from the runtime, no key
# storage, no DTLS, no debug output; RSA key generation uses trial division
# for small factors (one patch) and a window of 6 in modular exponentiation. Brotli is Google's release, built with
# its tables computed on first use (BROTLI_STATIC_INIT_LAZY, brotli.c).
# Zstandard is Meta's release (BSD licence; the same version as Node's
# deps/zstd), its lib/ compiled as is: single-threaded, no legacy formats.
# nghttp2 is the project's release (MIT), its lib/ compiled as is, as for zstd.
# SQLite (public domain) is the amalgamation of the release Node bundles in
# deps/sqlite, from the same source package as build-python.sh's, with
# Node's options (deps/sqlite/sqlite.gyp) and the box's (sqlite-noshm.c).
# MBEDTLS_VERSION/MBEDTLS_SHA256, BROTLI_VERSION/BROTLI_SHA256,
# ZSTD_VERSION/ZSTD_SHA256, NGHTTP2_VERSION/NGHTTP2_SHA256 and
# SQLITE_VERSION/SQLITE_YEAR/SQLITE_SHA256 select other releases (inside the
# image: run.sh env NAME=value ...); NODE_NATIVE_SRC (default: src/) is where
# sources are downloaded and built.
set -eu

mbedtls_version=${MBEDTLS_VERSION:-4.1.1}
mbedtls_sha256=${MBEDTLS_SHA256:-3359a349e23db3d5536fcee032ae7b2ecbfc08972fab643089b5cbf2a375c98c}
brotli_version=${BROTLI_VERSION:-1.2.1}
brotli_sha256=${BROTLI_SHA256:-98d35d11a78dc453aebb7d10c3748f3f73ff78c8267c0dc697b8631f67bf7e8f}
zstd_version=${ZSTD_VERSION:-1.5.7}
zstd_sha256=${ZSTD_SHA256:-eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3}
nghttp2_version=${NGHTTP2_VERSION:-1.71.0}
nghttp2_sha256=${NGHTTP2_SHA256:-c0f55121d88650e4b9227aec28cebaf664d2417ca60fe70be0f8d38829f52116}
sqlite_version=${SQLITE_VERSION:-3540100}
sqlite_year=${SQLITE_YEAR:-2026}
sqlite_sha256=${SQLITE_SHA256:-926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e}
out=${1:-out/node-native}
src=${NODE_NATIVE_SRC:-src}
jobs=${JOBS:-$(nproc)}

here=$(cd "$(dirname "$0")" && pwd)/node-native
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)

# fetch <file> <url> <sha256>: downloads once, checks every time.
fetch() {
  if [ ! -f "$src/$1" ]; then
    curl -fsSL -o "$src/$1.part" "$2"
    mv "$src/$1.part" "$src/$1"
  fi
  echo "$3  $src/$1" | sha256sum -c --quiet -
}
fetch "mbedtls-$mbedtls_version.tar.bz2" "https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-$mbedtls_version/mbedtls-$mbedtls_version.tar.bz2" "$mbedtls_sha256"
fetch "brotli-$brotli_version.tar.gz" "https://github.com/google/brotli/archive/refs/tags/v$brotli_version.tar.gz" "$brotli_sha256"
fetch "zstd-$zstd_version.tar.gz" "https://github.com/facebook/zstd/releases/download/v$zstd_version/zstd-$zstd_version.tar.gz" "$zstd_sha256"
fetch "nghttp2-$nghttp2_version.tar.xz" "https://github.com/nghttp2/nghttp2/releases/download/v$nghttp2_version/nghttp2-$nghttp2_version.tar.xz" "$nghttp2_sha256"
fetch "sqlite-autoconf-$sqlite_version.tar.gz" "https://sqlite.org/$sqlite_year/sqlite-autoconf-$sqlite_version.tar.gz" "$sqlite_sha256"

start=$(date +%s)
build="$src/node-native"
prefix="$build/prefix"
rm -rf "$build"
mkdir -p "$build/mbedtls" "$build/brotli" "$build/zstd" "$build/nghttp2" "$build/sqlite" "$prefix/lib"
tar -xjf "$src/mbedtls-$mbedtls_version.tar.bz2" -C "$build/mbedtls" --strip-components=1
# Prime search: trial division instead of the constant-time GCD (patches/mbedtls-small-factors-trial-division.patch).
patch -s -p1 -d "$build/mbedtls" <"$here/../patches/mbedtls-small-factors-trial-division.patch"
tar -xzf "$src/brotli-$brotli_version.tar.gz" -C "$build/brotli" --strip-components=1
tar -xzf "$src/zstd-$zstd_version.tar.gz" -C "$build/zstd" --strip-components=1
tar -xJf "$src/nghttp2-$nghttp2_version.tar.xz" -C "$build/nghttp2" --strip-components=1
tar -xzf "$src/sqlite-autoconf-$sqlite_version.tar.gz" -C "$build/sqlite" --strip-components=1
# cmake_wali <name> <build type> [option...]: configures, builds and installs $build/<name> for WALI into $prefix.
cmake_wali() {
  name=$1
  type=$2
  shift 2
  (
    cmake -S "$build/$name" -B "$build/$name/build" \
      -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
      -DCMAKE_C_COMPILER=wali-cc -DCMAKE_AR="$(command -v llvm-ar)" -DCMAKE_RANLIB="$(command -v llvm-ranlib)" \
      -DCMAKE_BUILD_TYPE="$type" -DCMAKE_INSTALL_PREFIX="$prefix" "$@"
    cmake --build "$build/$name/build" -j"$jobs"
    cmake --install "$build/$name/build"
  ) >"$out/$name.log" 2>&1 || { tail -30 "$out/$name.log" >&2; exit 1; }
}
cmake_wali mbedtls Release -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF \
  -DMBEDTLS_FATAL_WARNINGS=OFF -DTF_PSA_CRYPTO_FATAL_WARNINGS=OFF \
  -DMBEDTLS_USER_CONFIG_FILE="$here/tls-config.h" -DTF_PSA_CRYPTO_USER_CONFIG_FILE="$here/tls-config.h"
# -Os: 89 KB smaller than -O3, and as fast here (decoding about 200 MB/s with either).
cmake_wali brotli MinSizeRel -DBUILD_SHARED_LIBS=OFF -DBROTLI_BUILD_TOOLS=OFF -DBROTLI_DISABLE_TESTS=ON \
  -DCMAKE_C_FLAGS=-DBROTLI_STATIC_INIT=2
# zstd's own build wants threads and its programs: its sources go straight into an archive (sorted, so
# that the build is reproducible). The linker keeps what zstd.c uses: no dictionary builder. The
# compressor is built for size: -Os and ZSTD_NO_INLINE make it 115 KB instead of 353 KB (-O2), with
# the same output and about the same speed here; the decompressor (75 KB) for speed: fetch uses it.
(
  cd "$build/zstd/lib"
  for f in $(ls common/*.c compress/*.c decompress/*.c | LC_ALL=C sort); do
    case $f in compress/*) opt="-Os -DZSTD_NO_INLINE" ;; *) opt=-O2 ;; esac
    wali-cc $opt -DZSTD_DISABLE_ASM -DZSTD_LEGACY_SUPPORT=0 -c "$f" -o "$build/zstd/$(basename "$f" .c).o"
  done
  llvm-ar rcsD "$prefix/lib/libzstd.a" $(ls "$build"/zstd/*.o | LC_ALL=C sort)
) >"$out/zstd.log" 2>&1 || { tail -30 "$out/zstd.log" >&2; exit 1; }
# nghttp2's own builds probe for what this one states: a POSIX system with a monotonic clock. -Os:
# 16 KB smaller than -O2 and as fast here (DATA payloads do not go through it; requests and 32 MiB
# responses measured the same).
(
  cd "$build/nghttp2/lib"
  for f in $(ls *.c | LC_ALL=C sort); do
    wali-cc -Os -DNGHTTP2_STATICLIB -DBUILDING_NGHTTP2 -DHAVE_ARPA_INET_H -DHAVE_NETINET_IN_H -DHAVE_CLOCK_GETTIME \
      -DHAVE_DECL_CLOCK_MONOTONIC=1 -Iincludes -c "$f" -o "$build/nghttp2/$(basename "$f" .c).o"
  done
  llvm-ar rcsD "$prefix/lib/libnghttp2.a" $(ls "$build"/nghttp2/*.o | LC_ALL=C sort)
) >"$out/nghttp2.log" 2>&1 || { tail -30 "$out/nghttp2.log" >&2; exit 1; }

# SQLite: Node's options (deps/sqlite/sqlite.gyp) and the box's: one library instance per thread, no dlopen,
# no memory-mapped I/O (the library cannot map the box's files), and the unix VFS without shared memory as the
# default (../sqlite-noshm.c, which SQLITE_EXTRA_INIT registers, as for Python and the sqlite3 program). Its
# system calls go to the box's kernel.
# -Os: 589 KB smaller than -O2, and as fast here (bulk inserts, indexed lookups, a join, FTS5: docs/node-sqlite.md).
(
  cd "$build/sqlite"
  wali-cc -Os -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_ENABLE_DBSTAT_VTAB \
    -DSQLITE_ENABLE_FTS3 -DSQLITE_ENABLE_FTS3_PARENTHESIS -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_GEOPOLY \
    -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_PERCENTILE -DSQLITE_ENABLE_PREUPDATE_HOOK -DSQLITE_ENABLE_RBU \
    -DSQLITE_ENABLE_RTREE -DSQLITE_ENABLE_SESSION \
    -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_MAX_MMAP_SIZE=0 -DSQLITE_EXTRA_INIT=sq_init \
    -c sqlite3.c -o sqlite3.o
  llvm-ar rcsD "$prefix/lib/libsqlite3.a" sqlite3.o
) >"$out/sqlite.log" 2>&1 || { tail -30 "$out/sqlite.log" >&2; exit 1; }
# The part of SQLite's API that src/nodejs/bindings/sqlite.ts calls directly.
sqlite_api="aggregate_context backup_finish backup_init backup_pagecount backup_remaining backup_step bind_double
  bind_int64 bind_null bind_parameter_count bind_parameter_index bind_parameter_name busy_timeout changes64
  clear_bindings close_v2 column_blob column_bytes column_count column_database_name column_decltype column_double
  column_int64 column_name column_origin_name column_table_name column_text column_type db_filename deserialize
  errcode errmsg errstr exec expanded_sql extended_errcode finalize free get_autocommit last_insert_rowid libversion
  limit malloc64 open_v2 prepare_v3 reset result_double result_error result_int64 result_null serialize sql step
  stmt_busy stmt_readonly stmt_status total_changes64 value_blob value_bytes value_double value_int64 value_text value_type
  session_attach session_changeset session_create session_delete session_patchset"
sqlite_exports=$(for f in $sqlite_api; do printf ' -Wl,--export=sqlite3%s' "$(echo "$f" | sed 's/^session_/&/;t;s/^/_/')"; done)

# Mbed TLS's configuration must be the one its libraries were built with, SQLite's thread safety too.
wali-cc -O2 -Wall -Werror -I"$prefix/include" -DSQLITE_THREADSAFE=0 \
  -DMBEDTLS_USER_CONFIG_FILE="\"$here/tls-config.h\"" -DTF_PSA_CRYPTO_USER_CONFIG_FILE="\"$here/tls-config.h\"" \
  -I"$build/zstd/lib" -DNGHTTP2_STATICLIB -I"$build/nghttp2/lib/includes" -I"$build/sqlite" -Wl,--strip-all \
  $sqlite_exports -o "$out/node-native.wasm" \
  "$here/native.c" "$here/tls.c" "$here/brotli.c" "$here/zstd.c" "$here/http2.c" "$here/sqlite.c" \
  "$here/../sqlite-noshm.c" -L"$prefix/lib" \
  -lmbedtls -lmbedx509 -ltfpsacrypto -lbrotlienc -lbrotlidec -lbrotlicommon -lzstd -lnghttp2 -lsqlite3 \
  >"$out/link.log" 2>&1 || { cat "$out/link.log" >&2; exit 1; }
echo "node-native.wasm (Mbed TLS $mbedtls_version, Brotli $brotli_version, zstd $zstd_version, nghttp2 $nghttp2_version, SQLite $sqlite_version): $(wc -c <"$out/node-native.wasm") bytes, $(($(date +%s) - start)) s"
