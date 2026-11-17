#!/bin/sh
# Builds jq for h5box, with its bundled Oniguruma (regular expressions:
# test, match, sub, gsub) and decNumber. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-jq.sh [out-dir]
#   node tools/prepare-wasm.mjs out/jq/jq.wasm demo/apps/jq.wasm -O
#
# out-dir (default: out/jq) receives jq.wasm and the logs. JQ_VERSION and
# JQ_SHA256 select another release (the sha256 is the one GitHub's release
# page records). patches/jq-oniguruma-pointer-width.patch: Oniguruma's
# pointer-sized integer under WALI.
set -eu

version=${JQ_VERSION:-1.8.2}
sha256=${JQ_SHA256:-71b8d6e8f5fe81f6c6d0d110e3892251f6ce76ed095abd315e26e6e1193af3af}
out=${1:-out/jq}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://github.com/jqlang/jq/releases/download/jq-$version/jq-$version.tar.gz" "$sha256")
configure_gnu "$build" --disable-shared --with-oniguruma=builtin --disable-docs --disable-valgrind
make_gnu "$build"
cp "$build/jq" "$out/jq.wasm"
echo "jq $version: $out/jq.wasm ($(wc -c <"$out/jq.wasm") bytes, $(($(date +%s) - start)) s)"
