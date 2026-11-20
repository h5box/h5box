#!/bin/sh
# Question 9: a Rust cdylib as a side module (what PyO3/maturin extensions
# are), with the Rust image's side-module target (h5box-toolchain-rust:w12 and
# later: wasm32-wali-linux-musl-side, docs/toolchain-rust.md). Runs in the Rust
# toolchain image from the repository root:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
#     tools/toolchain/run.sh prototypes/dynamic-loading/rust/probe.sh [out-dir]
#
# Writes out-dir/librsprobe.so (not yet prepared) and out-dir/rust.log.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/../out/rust}
mkdir -p "$out"
out=$(cd "$out" && pwd)
log="$out/rust.log"
t=wasm32-wali-linux-musl-side
proj="$out/probe"
rm -rf "$proj"
cp -r "$here/probe" "$proj"
cd "$proj" || exit 1
if cargo build --release --target $t -Zbuild-std=std,panic_abort >"$log" 2>&1; then
  cp target/$t/release/dlprobe.wasm "$out/librsprobe.so"
  echo "   ok      librsprobe.so"
else
  tail -20 "$log"
  echo "   FAILED  librsprobe.so"
  exit 1
fi
ls -l "$out/librsprobe.so"
