#!/bin/sh
# Builds GNU find and xargs (findutils) for h5box. Runs inside the toolchain
# image:
#
#   tools/toolchain/run.sh tools/toolchain/build-findutils.sh [out-dir]
#   node tools/prepare-wasm.mjs out/findutils/find.wasm demo/apps/find.wasm -O
#   node tools/prepare-wasm.mjs out/findutils/xargs.wasm demo/apps/xargs.wasm -O
#
# out-dir (default: out/findutils) receives find.wasm and xargs.wasm (not yet
# prepared: both fork) and the logs. FINDUTILS_VERSION and FINDUTILS_SHA256
# select another release. locate and updatedb are left out (no database is
# kept up to date in a box). No NLS, no SELinux.
set -eu

version=${FINDUTILS_VERSION:-4.11.0}
sha256=${FINDUTILS_SHA256:-bfd19cb06cc71f3352d567e90284d8cdac02ac89774bbeadf0b533b0c11432fd}
out=${1:-out/findutils}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/findutils/findutils-$version.tar.xz" "$sha256")
configure_gnu "$build" --without-selinux
make_gnu "$build"
cp "$build/find/find" "$out/find.wasm"
cp "$build/xargs/xargs" "$out/xargs.wasm"
echo "findutils $version: find.wasm $(wc -c <"$out/find.wasm") bytes, xargs.wasm $(wc -c <"$out/xargs.wasm") bytes, $(($(date +%s) - start)) s"
