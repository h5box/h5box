#!/bin/sh
# Builds GNU tar for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-tar.sh [out-dir]
#   node tools/prepare-wasm.mjs out/tar/tar.wasm demo/apps/tar.wasm -O
#
# out-dir (default: out/tar) receives tar.wasm (not yet prepared: it runs
# gzip, xz, zstd and the rest as filters) and the logs. TAR_VERSION and
# TAR_SHA256 select another release. No ACLs, extended attributes or SELinux
# contexts, no remote archives (rmt).
set -eu

version=${TAR_VERSION:-1.35}
sha256=${TAR_SHA256:-4d62ff37342ec7aed748535323930c7cf94acf71c3591882b26a7ea50f3edc16}
out=${1:-out/tar}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/tar/tar-$version.tar.xz" "$sha256")
configure_gnu "$build" --without-posix-acls --without-xattrs --without-selinux --disable-acl \
  --with-rmt=/nonexistent
make_gnu "$build"
cp "$build/src/tar" "$out/tar.wasm"
echo "tar $version: $out/tar.wasm ($(wc -c <"$out/tar.wasm") bytes, $(($(date +%s) - start)) s)"
