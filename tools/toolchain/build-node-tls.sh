#!/bin/sh
# Builds node-tls.wasm, the cryptography and TLS library of h5box's Node.js
# runtime: Mbed TLS (with TF-PSA-Crypto) and node-tls.c, a WebAssembly
# module that the runtime instantiates inside a node process
# (src/nodejs/bindings/mbedtls.ts). Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-node-tls.sh [out-dir]
#   cp out/node-tls/node-tls.wasm demo/apps/node-tls.wasmlib
#   npm run build:node                    (embeds it in demo/apps/node.jsexe)
#
# It is not a program: the file name keeps it out of /usr/bin (tests and
# tools/mkrootfs.mjs install every demo/apps/*.wasm there). The source is
# the same pinned, checked Mbed TLS release as curl's (build-curl.sh), built
# separately with node-tls-config.h: entropy comes from the runtime, no key
# storage, no DTLS, no debug output. MBEDTLS_VERSION and MBEDTLS_SHA256
# select another release (inside the image: run.sh env NAME=value ...);
# NODE_TLS_SRC (default: src/) is where sources are downloaded and built.
set -eu

mbedtls_version=${MBEDTLS_VERSION:-4.1.1}
mbedtls_sha256=${MBEDTLS_SHA256:-3359a349e23db3d5536fcee032ae7b2ecbfc08972fab643089b5cbf2a375c98c}
out=${1:-out/node-tls}
src=${NODE_TLS_SRC:-src}
jobs=${JOBS:-$(nproc)}

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)

tarball="$src/mbedtls-$mbedtls_version.tar.bz2"
if [ ! -f "$tarball" ]; then
  curl -fsSL -o "$tarball.part" "https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-$mbedtls_version/mbedtls-$mbedtls_version.tar.bz2"
  mv "$tarball.part" "$tarball"
fi
echo "$mbedtls_sha256  $tarball" | sha256sum -c --quiet -

start=$(date +%s)
build="$src/mbedtls-$mbedtls_version-node"
prefix="$build/prefix"
rm -rf "$build"
mkdir -p "$build"
tar -xjf "$tarball" -C "$build" --strip-components=1
(
  cmake -S "$build" -B "$build/build" \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
    -DCMAKE_C_COMPILER=wali-cc -DCMAKE_AR="$(command -v llvm-ar)" -DCMAKE_RANLIB="$(command -v llvm-ranlib)" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF \
    -DMBEDTLS_FATAL_WARNINGS=OFF -DTF_PSA_CRYPTO_FATAL_WARNINGS=OFF \
    -DMBEDTLS_USER_CONFIG_FILE="$here/node-tls-config.h" \
    -DTF_PSA_CRYPTO_USER_CONFIG_FILE="$here/node-tls-config.h"
  cmake --build "$build/build" -j"$jobs"
  cmake --install "$build/build"
) >"$out/mbedtls.log" 2>&1 || { tail -30 "$out/mbedtls.log" >&2; exit 1; }

# The configuration must be the one the libraries were built with.
wali-cc -O2 -Wall -Werror -I"$prefix/include" \
  -DMBEDTLS_USER_CONFIG_FILE="\"$here/node-tls-config.h\"" -DTF_PSA_CRYPTO_USER_CONFIG_FILE="\"$here/node-tls-config.h\"" \
  -Wl,--strip-all -o "$out/node-tls.wasm" "$here/node-tls.c" \
  -L"$prefix/lib" -lmbedtls -lmbedx509 -ltfpsacrypto >"$out/link.log" 2>&1 || { cat "$out/link.log" >&2; exit 1; }
echo "node-tls.wasm (Mbed TLS $mbedtls_version): $(wc -c <"$out/node-tls.wasm") bytes, $(($(date +%s) - start)) s"
