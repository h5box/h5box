#!/bin/sh
# Builds file(1) for h5box, with its magic database. Runs inside the toolchain
# image:
#
#   tools/toolchain/run.sh tools/toolchain/build-file.sh [out-dir]
#   node tools/prepare-wasm.mjs out/file/file.wasm demo/apps/file.wasm -O
#   cp out/file/file-magic.tar.gz demo/apps/
#
# out-dir (default: out/file) receives file.wasm, file-magic.tar.gz
# (usr/share/misc/magic.mgc, compiled by a file built for the build machine
# from the same sources, as the build requires) and the logs. FILE_VERSION and
# FILE_SHA256 select another release. No seccomp, no decompressors (-z runs
# none: gzip, xz and zstd are programs here).
set -eu

version=${FILE_VERSION:-5.48}
sha256=${FILE_SHA256:-ed14656883b23a364b4057c05595d93252da9bc473d30106519519d0da141283}
out=${1:-out/file}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://astron.com/pub/file/file-$version.tar.gz" "$sha256")
native="$build-native"
rm -rf "$native"
cp -a "$build" "$native"
if ! (cd "$native" && CC=gcc CFLAGS=-O2 ./configure --disable-shared --disable-libseccomp --disable-zlib \
  --disable-bzlib --disable-xzlib --disable-zstdlib --disable-lzlib && make -j"$jobs") >"$out/build-native.log" 2>&1; then
  tail -30 "$out/build-native.log" >&2
  exit 1
fi
configure_gnu "$build" --disable-shared --disable-libseccomp --disable-zlib --disable-bzlib --disable-xzlib \
  --disable-zstdlib --disable-lzlib --datadir=/usr/share
make_gnu "$build" FILE_COMPILE="$native/src/file"
cp "$build/src/file" "$out/file.wasm"
magic=$(mktemp -d)
mkdir -p "$magic/usr/share/misc"
cp "$build/magic/magic.mgc" "$magic/usr/share/misc/magic.mgc"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$magic" -cf - usr | gzip -n9 >"$out/file-magic.tar.gz"
rm -rf "$magic" "$native"
echo "file $version: $out/file.wasm ($(wc -c <"$out/file.wasm") bytes), file-magic.tar.gz ($(wc -c <"$out/file-magic.tar.gz") bytes), $(($(date +%s) - start)) s"
