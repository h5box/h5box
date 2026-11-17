#!/bin/sh
# Builds GNU grep for h5box, with PCRE2 for grep -P. Runs inside the
# toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-grep.sh [out-dir]
#   node tools/prepare-wasm.mjs out/grep/grep.wasm demo/apps/grep.wasm -O
#
# out-dir (default: out/grep) receives grep.wasm (not yet prepared) and the
# logs. GREP_VERSION/GREP_SHA256 and PCRE2_VERSION/PCRE2_SHA256 select other
# releases. PCRE2 is the 8-bit library only, static, without its JIT (it
# generates machine code; there is none for WebAssembly), Unicode on.
# egrep and fgrep are scripts upstream; the image makes them (tools/userland.mjs).
set -eu

version=${GREP_VERSION:-3.12}
sha256=${GREP_SHA256:-2649b27c0e90e632eadcd757be06c6e9a4f48d941de51e7c0f83ff76408a07b9}
pcre2_version=${PCRE2_VERSION:-10.49}
pcre2_sha256=${PCRE2_SHA256:-929f0b20e62879252a15886b06c89f1edef61a363cbd5826fb041080a5e557ae}
out=${1:-out/grep}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
pcre2=$(unpack "https://github.com/PCRE2Project/pcre2/releases/download/pcre2-$pcre2_version/pcre2-$pcre2_version.tar.gz" "$pcre2_sha256")
prefix="$pcre2-wali"
configure_gnu "$pcre2" --prefix="$prefix" --disable-shared --enable-static --disable-jit \
  --enable-pcre2-8 --disable-pcre2-16 --disable-pcre2-32 --enable-unicode \
  --disable-pcre2grep-libz --disable-pcre2grep-libbz2 --disable-pcre2test-libreadline
make_gnu "$pcre2" install-libLTLIBRARIES install-nodist_includeHEADERS install-pkgconfigDATA

build=$(unpack "$mirror/grep/grep-$version.tar.xz" "$sha256")
configure_gnu "$build" --enable-perl-regexp \
  PCRE_CFLAGS="-I$prefix/include" PCRE_LIBS="-L$prefix/lib -lpcre2-8"
make_gnu "$build"
cp "$build/src/grep" "$out/grep.wasm"
echo "grep $version (PCRE2 $pcre2_version): $out/grep.wasm ($(wc -c <"$out/grep.wasm") bytes, $(($(date +%s) - start)) s)"
