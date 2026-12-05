#!/bin/sh
# Builds the upstream wl-copy and wl-paste with the Rust Wayland backend.
# Run inside h5box-toolchain-rust:sc3:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc3 tools/toolchain/run.sh \
#     tools/toolchain/rust/build-wl-clipboard.sh [out-dir]
#   for app in wl-copy wl-paste; do
#     node tools/prepare-wasm.mjs "out/wl-clipboard/$app.wasm" "demo/apps/$app.wasm" -O
#   done
#
# The output includes the two linked programs (on sc3 wl-paste uses
# posix_spawn / wali.SYS_h5box_spawn and does not import SYS_fork, so
# prepare-wasm only adds the signal poll, no Asyncify; wl-copy calls
# libc::fork directly and still goes through Asyncify), crates.txt and the
# build logs.
set -eu

version=0.9.4
rev=f74da839b368e6a7c6d2f63acfe48d3d42474001
sha256=3b5baeb5924b461c8ce46e6e8d615a80f294e251c10241079d1a167a98723dfa
src=${RUST_SRC:-src}
out=${1:-out/wl-clipboard}
jobs=${JOBS:-$(nproc)}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"

archive="$src/wl-clipboard-rs-$version.tar.gz"
fetch "https://codeload.github.com/YaLTeR/wl-clipboard-rs/tar.gz/$rev" "$archive" "$sha256"
work="$src/wl-clipboard-rs-$rev"
rm -rf "$work"
tar -xzf "$archive" -C "$src"
# Use the same rustix and libc versions as the egui examples. Earlier libc
# leaves out the statx constants when rustix uses its WALI libc backend.
cp "$here/wl-clipboard/Cargo.lock" "$work/Cargo.lock"
export CARGO_TARGET_DIR="$src/wl-clipboard-target"

(
  cd "$work"
  cargo fetch --locked --target "$target"
  "$here/patch-rustix.sh"
  # The Rust Wayland backend passes ancillary messages through libc.
  cp -r "$CARGO_HOME"/registry/src/index.crates.io-*/libc-0.2.191 .cargo/wali-libc
  patch --batch --forward --fuzz=0 -d .cargo/wali-libc -p1 <"$here/patches/libc-0.2-wali-cmsg.patch"
  printf 'libc = { path = "%s/.cargo/wali-libc" }\n' "$PWD" >>.cargo/wali-rustix.toml
) >"$out/prepare.log" 2>&1 || { tail -40 "$out/prepare.log" >&2; exit 1; }

set -- --config .cargo/wali-rustix.toml -p wl-clipboard-rs-tools --no-default-features
build "$work" "$out/build.log" --release "$@" --bin wl-copy --bin wl-paste
crates "$work" "$out/crates.txt" "$@"
for app in wl-copy wl-paste; do
  cp "$CARGO_TARGET_DIR/$target/release/$app.wasm" "$out/$app.wasm"
done
