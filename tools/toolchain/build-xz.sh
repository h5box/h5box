#!/bin/sh
# Builds XZ Utils' xz for h5box: one program that is also unxz, xzcat, lzma,
# unlzma and lzcat by the name it is started as. Runs inside the toolchain
# image:
#
#   tools/toolchain/run.sh tools/toolchain/build-xz.sh [out-dir]
#   node tools/prepare-wasm.mjs out/xz/xz.wasm demo/apps/xz.wasm -O
#
# out-dir (default: out/xz) receives xz.wasm and the logs. XZ_VERSION and
# XZ_SHA256 select another release (the sha256 is the one GitHub's release
# page records). Static liblzma, threads (xz -T), no NLS; the xzgrep family of
# scripts, xzdec and lzmainfo are left out. C17: wali-musl's <string.h>
# declares GNU basename() without a prototype, which C23 reads as taking no
# arguments, against <libgen.h>.
set -eu

version=${XZ_VERSION:-5.8.4}
sha256=${XZ_SHA256:-0014c7886930454fe8bd4228665b51af55eeae560ea135c9c4cd33f55b2591d9}
out=${1:-out/xz}
CFLAGS='-O2 -std=gnu17'
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://github.com/tukaani-project/xz/releases/download/v$version/xz-$version.tar.gz" "$sha256")
configure_gnu "$build" --disable-shared --enable-threads=posix --disable-scripts --disable-xzdec \
  --disable-lzmadec --disable-lzmainfo --disable-doc
make_gnu "$build"
cp "$build/src/xz/xz" "$out/xz.wasm"
echo "xz $version: $out/xz.wasm ($(wc -c <"$out/xz.wasm") bytes, $(($(date +%s) - start)) s)"
