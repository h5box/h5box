#!/bin/sh
# Builds rsync for h5box: local copies, and remote ones over ssh (it runs the
# ssh program). Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-rsync.sh [out-dir]
#   node tools/prepare-wasm.mjs out/rsync/rsync.wasm demo/apps/rsync.wasm -O
#
# out-dir (default: out/rsync) receives rsync.wasm and the logs. RSYNC_VERSION
# and RSYNC_SHA256 select another release (the sha256 is the one GitHub's
# release page records). Its bundled zlib and popt; no
# OpenSSL (MD5 and MD4 are rsync's own), xxhash, zstd or lz4; no ACLs or
# extended attributes.
set -eu

version=${RSYNC_VERSION:-3.5.2}
sha256=${RSYNC_SHA256:-a10d591825251e070f74c98df3daad195def4ed81b4a2de16169026aea33f6c8}
out=${1:-out/rsync}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://github.com/RsyncProject/rsync/releases/download/v$version/rsync-$version.tar.gz" "$sha256")
configure_gnu "$build" --disable-openssl --disable-xxhash --disable-zstd --disable-lz4 --disable-md2man \
  --disable-acl-support --disable-xattr-support --disable-idn --with-included-zlib --with-included-popt --disable-ipv6
make_gnu "$build" rsync
cp "$build/rsync" "$out/rsync.wasm"
echo "rsync $version: $out/rsync.wasm ($(wc -c <"$out/rsync.wasm") bytes, $(($(date +%s) - start)) s)"
