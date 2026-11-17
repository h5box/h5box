#!/bin/sh
# Builds envsubst from GNU gettext for h5box (gettext-runtime only). Runs
# inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-envsubst.sh [out-dir]
#   node tools/prepare-wasm.mjs out/envsubst/envsubst.wasm demo/apps/envsubst.wasm
#
# out-dir (default: out/envsubst) receives envsubst.wasm and the logs.
# GETTEXT_VERSION and GETTEXT_SHA256 select another release. No NLS, no
# libasprintf, no Java or C#.
set -eu

version=${GETTEXT_VERSION:-1.0}
sha256=${GETTEXT_SHA256:-71132a3fb71e68245b8f2ac4e9e97137d3e5c02f415636eb508ae607bc01add7}
out=${1:-out/envsubst}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/gettext/gettext-$version.tar.xz" "$sha256")
configure_gnu "$build/gettext-runtime" --disable-shared --disable-libasprintf --disable-java --disable-csharp \
  --disable-c++ --disable-acl --without-emacs --without-git --without-cvs --without-bzip2 --without-xz
make_gnu "$build/gettext-runtime/gnulib-lib"
make_gnu "$build/gettext-runtime/src" envsubst
cp "$build/gettext-runtime/src/envsubst" "$out/envsubst.wasm"
echo "envsubst (gettext $version): $out/envsubst.wasm ($(wc -c <"$out/envsubst.wasm") bytes, $(($(date +%s) - start)) s)"
