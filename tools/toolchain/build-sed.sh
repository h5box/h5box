#!/bin/sh
# Builds GNU sed for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-sed.sh [out-dir]
#   node tools/prepare-wasm.mjs out/sed/sed.wasm demo/apps/sed.wasm -O
#
# out-dir (default: out/sed) receives sed.wasm (not yet prepared) and the
# logs. SED_VERSION and SED_SHA256 select another release. No ACLs (sed -i
# keeps the file's mode, owner and group), no SELinux.
set -eu

version=${SED_VERSION:-4.10}
sha256=${SED_SHA256:-b8e72182b2ec96a3574e2998c47b7aaa64cc20ce000d8e9ac313cc07cecf28c7}
out=${1:-out/sed}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/sed/sed-$version.tar.xz" "$sha256")
configure_gnu "$build" --disable-acl --without-selinux
make_gnu "$build"
cp "$build/sed/sed" "$out/sed.wasm"
echo "sed $version: $out/sed.wasm ($(wc -c <"$out/sed.wasm") bytes, $(($(date +%s) - start)) s)"
