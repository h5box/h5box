#!/bin/sh
# Builds ripgrep (rg) for h5box, with PCRE2 for rg -P. Runs inside the Rust
# toolchain image (tools/toolchain/rust/Dockerfile):
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust tools/toolchain/run.sh tools/toolchain/rust/build-ripgrep.sh [out-dir]
#   node tools/prepare-wasm.mjs out/ripgrep/rg.wasm demo/apps/rg.wasm -O
#
# The crates.io package (with the Cargo.lock it was released with) and PCRE2
# are downloaded and checked into $RUST_SRC (default: src/) and built there;
# the registry's crates go to $CARGO_HOME (default $RUST_SRC/cargo-home).
# out-dir (default: out/ripgrep) receives rg.wasm (on sc3 it starts children
# for --pre and -z through posix_spawn / wali.SYS_h5box_spawn and does not
# import SYS_fork, so prepare-wasm only adds the signal poll, no Asyncify),
# crates.txt (the crates linked into it, with their licences) and the build
# logs. RIPGREP_VERSION and RIPGREP_SHA256, PCRE2_VERSION and PCRE2_SHA256
# select other releases.
#
# The profile is release-lto, the one ripgrep builds its release binaries
# with (fat LTO, one codegen unit, panic=abort).
#
# PCRE2: pcre2-sys compiles its bundled copy with the JIT, which has no wasm
# backend, and has no switch to turn it off. So PCRE2 is built here (static,
# 8-bit code units only, no JIT) and pcre2-sys finds it through pkg-config.
set -eu

version=${RIPGREP_VERSION:-15.2.0}
sha256=${RIPGREP_SHA256:-a30750b6d0743bfdd2656ebbaf4555aa278c43144b84bc389bcbfa399485ec71}
pcre2_version=${PCRE2_VERSION:-10.49}
pcre2_sha256=${PCRE2_SHA256:-53c156e1ba416a20da8e65395daa132da0d80e76910424caca3fcdae7831d384}
out=${1:-out/ripgrep}
src=${RUST_SRC:-src}
jobs=${JOBS:-$(nproc)}
. "$(dirname "$0")/common.sh"

# PCRE2, the library only.
fetch "https://github.com/PCRE2Project/pcre2/releases/download/pcre2-$pcre2_version/pcre2-$pcre2_version.tar.bz2" \
  "$src/pcre2-$pcre2_version.tar.bz2" "$pcre2_sha256"
pcre2="$src/pcre2-$pcre2_version"
prefix="$pcre2-wali"
rm -rf "$pcre2" "$prefix"
tar -xjf "$pcre2.tar.bz2" -C "$src"
(
  cd "$pcre2"
  CFLAGS=-O2 wali-configure ./configure --prefix="$prefix" --disable-shared --enable-static --disable-jit \
    --enable-pcre2-8 --disable-pcre2-16 --disable-pcre2-32
  make -j"$jobs" libpcre2-8.la
  make install-libLTLIBRARIES install-nodist_includeHEADERS install-pkgconfigDATA
) >"$out/pcre2.log" 2>&1 || { tail -40 "$out/pcre2.log" >&2; exit 1; }

crate ripgrep "$version" "$sha256"
export PCRE2_SYS_STATIC=0 PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_ALL_STATIC=1 PKG_CONFIG_PATH="$prefix/lib/pkgconfig"
build "$src/ripgrep-$version" "$out/build.log" --locked --profile release-lto --features pcre2
cp "$src/ripgrep-$version/target/$target/release-lto/rg.wasm" "$out/rg.wasm"
crates "$src/ripgrep-$version" "$out/crates.txt" --features pcre2
# The build script's output: build/<crate>-<hash>/output, or run/stdout in
# cargo's newer build directory layout.
grep -rqs --include=output --include=stdout 'link-lib=static=pcre2-8' "$src/ripgrep-$version/target/$target/release-lto/build" ||
  { echo "pcre2-sys did not take the PCRE2 built here" >&2; exit 1; }
echo "PCRE2 $pcre2_version (no JIT)" >>"$out/crates.txt"
ls -l "$out/rg.wasm"
