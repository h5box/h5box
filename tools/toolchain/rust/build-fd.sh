#!/bin/sh
# Builds fd for h5box. Runs inside the Rust toolchain image
# (tools/toolchain/rust/Dockerfile):
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust tools/toolchain/run.sh tools/toolchain/rust/build-fd.sh [out-dir]
#   node tools/prepare-wasm.mjs out/fd/fd.wasm demo/apps/fd.wasm -O
#
# The crates.io package (fd-find, with the Cargo.lock it was released with)
# is downloaded and checked into $RUST_SRC (default: src/) and built there;
# the registry's crates go to $CARGO_HOME (default $RUST_SRC/cargo-home).
# out-dir (default: out/fd) receives fd.wasm (on sc3 it starts children for
# -x and -X through posix_spawn / wali.SYS_h5box_spawn and does not import
# SYS_fork, so prepare-wasm only adds the signal poll, no Asyncify),
# crates.txt (the crates linked into it, with their licences) and the build
# log. FD_VERSION and FD_SHA256 select another release. The profile is fd's
# release profile (LTO, one codegen unit).
#
# One change: clap's wrap_help feature is dropped. It measures the terminal
# with terminal_size, which needs rustix, and rustix (with linux-raw-sys)
# does not build for wasm32 Linux (docs/toolchain-rust.md). Without it, help
# text is wrapped at clap's fixed width instead of the terminal's. Only
# terminal_size leaves the lockfile; build.log shows the difference.
set -eu

version=${FD_VERSION:-10.5.2}
sha256=${FD_SHA256:-f7e6acb754467c87dddb589ea068a0b07249da8b99231fec1c329419c9cfc72e}
out=${1:-out/fd}
src=${RUST_SRC:-src}
jobs=${JOBS:-$(nproc)}
. "$(dirname "$0")/common.sh"

crate fd-find "$version" "$sha256"
dir="$src/fd-find-$version"
grep -q '^    "wrap_help",$' "$dir/Cargo.toml" || { echo "fd's Cargo.toml has no wrap_help line to drop" >&2; exit 1; }
sed -i '/^    "wrap_help",$/d' "$dir/Cargo.toml"
cp "$dir/Cargo.lock" "$dir/Cargo.lock.orig"
build "$dir" "$out/build.log" --release
diff "$dir/Cargo.lock.orig" "$dir/Cargo.lock" >>"$out/build.log" || true
cp "$dir/target/$target/release/fd.wasm" "$out/fd.wasm"
crates "$dir" "$out/crates.txt"
ls -l "$out/fd.wasm"
