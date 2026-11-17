#!/bin/sh
# Builds node-native.wasm, the native library of h5box's Node.js runtime: one
# WebAssembly module with Mbed TLS (and TF-PSA-Crypto) for crypto and TLS,
# Brotli and Zstandard for zlib, and nghttp2 for http2, under the exports of
# node-native/*.c. The runtime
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
# storage, no DTLS, no debug output. Brotli is Google's release, built with
# its tables computed on first use (BROTLI_STATIC_INIT_LAZY, brotli.c).
# Zstandard is Meta's release (BSD licence; the same version as Node's
# deps/zstd), its lib/ compiled as is: single-threaded, no legacy formats.
# nghttp2 is the project's release (MIT), its lib/ compiled as is, as for zstd.
# MBEDTLS_VERSION/MBEDTLS_SHA256, BROTLI_VERSION/BROTLI_SHA256,
# ZSTD_VERSION/ZSTD_SHA256 and NGHTTP2_VERSION/NGHTTP2_SHA256 select other
# releases (inside the image: run.sh env NAME=value ...); NODE_NATIVE_SRC
# (default: src/) is where sources are downloaded and built.
set -eu

mbedtls_version=${MBEDTLS_VERSION:-4.1.1}
mbedtls_sha256=${MBEDTLS_SHA256:-3359a349e23db3d5536fcee032ae7b2ecbfc08972fab643089b5cbf2a375c98c}
brotli_version=${BROTLI_VERSION:-1.2.1}
brotli_sha256=${BROTLI_SHA256:-98d35d11a78dc453aebb7d10c3748f3f73ff78c8267c0dc697b8631f67bf7e8f}
zstd_version=${ZSTD_VERSION:-1.5.7}
zstd_sha256=${ZSTD_SHA256:-eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3}
nghttp2_version=${NGHTTP2_VERSION:-1.71.0}
nghttp2_sha256=${NGHTTP2_SHA256:-c0f55121d88650e4b9227aec28cebaf664d2417ca60fe70be0f8d38829f52116}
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

start=$(date +%s)
build="$src/node-native"
prefix="$build/prefix"
rm -rf "$build"
mkdir -p "$build/mbedtls" "$build/brotli" "$build/zstd" "$build/nghttp2" "$prefix/lib"
tar -xjf "$src/mbedtls-$mbedtls_version.tar.bz2" -C "$build/mbedtls" --strip-components=1
tar -xzf "$src/brotli-$brotli_version.tar.gz" -C "$build/brotli" --strip-components=1
tar -xzf "$src/zstd-$zstd_version.tar.gz" -C "$build/zstd" --strip-components=1
tar -xJf "$src/nghttp2-$nghttp2_version.tar.xz" -C "$build/nghttp2" --strip-components=1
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

# Mbed TLS's configuration must be the one its libraries were built with.
wali-cc -O2 -Wall -Werror -I"$prefix/include" \
  -DMBEDTLS_USER_CONFIG_FILE="\"$here/tls-config.h\"" -DTF_PSA_CRYPTO_USER_CONFIG_FILE="\"$here/tls-config.h\"" \
  -I"$build/zstd/lib" -DNGHTTP2_STATICLIB -I"$build/nghttp2/lib/includes" -Wl,--strip-all -o "$out/node-native.wasm" \
  "$here/native.c" "$here/tls.c" "$here/brotli.c" "$here/zstd.c" "$here/http2.c" -L"$prefix/lib" \
  -lmbedtls -lmbedx509 -ltfpsacrypto -lbrotlienc -lbrotlidec -lbrotlicommon -lzstd -lnghttp2 \
  >"$out/link.log" 2>&1 || { cat "$out/link.log" >&2; exit 1; }
echo "node-native.wasm (Mbed TLS $mbedtls_version, Brotli $brotli_version, zstd $zstd_version, nghttp2 $nghttp2_version): $(wc -c <"$out/node-native.wasm") bytes, $(($(date +%s) - start)) s"
