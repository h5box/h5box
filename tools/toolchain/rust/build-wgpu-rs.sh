#!/bin/sh
# Builds wgpu-rs-triangle (wgpu-rs-triangle/: wgpu 30's public API, winit 0.31's Wayland backend; docs/webgpu.md
# "Rust") for h5box. Runs inside the Rust toolchain image made on h5box-toolchain:g12 (h5box-toolchain-rust:g14), after
# build-wayland.sh and build-gles.sh with the same WAYLAND_SRC: it links their static libEGL, libGLESv2,
# libwayland-client, libwayland-egl and libxkbcommon.
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:g14 tools/toolchain/run.sh sh -c 'tools/toolchain/build-wayland.sh out/wayland &&
#     tools/toolchain/build-gles.sh out/gles && tools/toolchain/rust/build-wgpu-rs.sh out/wgpu-rs'
#   node tools/prepare-wasm.mjs out/wgpu-rs/wgpu-rs-triangle.wasm demo/apps/wgpu-rs-triangle.wasm -O
#
# The crates are the lockfile's (wgpu-rs-triangle/Cargo.lock), from crates.io into $CARGO_HOME (default
# $WAYLAND_SRC/cargo-home); patch-rustix.sh and patch-wasm-linux.sh make them build for this target (their
# [patch.crates-io] turns those crates into path sources, so the build is not --locked; prepare.log shows the
# lockfile's difference). The crates load libEGL, libwayland-client, libwayland-egl and libxkbcommon with dlopen;
# here they are linked in, and static-dl.c answers those dlopen() calls from tables of their symbols (the ones the
# libraries define and their headers declare), written here. out-dir (default: out/wgpu-rs) receives
# wgpu-rs-triangle.wasm, crates.txt (the crates linked in, with their licences), build.log (cargo's)
# and prepare.log (the tables' sizes, the patches, the lockfile's difference).
set -eu

out=${1:-out/wgpu-rs}
src=${WAYLAND_SRC:-src}
jobs=${JOBS:-$(nproc)}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"

root="$src/wayland-root"
[ -f "$root/usr/lib/libEGL.a" ] && [ -f "$root/usr/lib/libxkbcommon.a" ] ||
  { echo "no libEGL or libxkbcommon in $root: run build-wayland.sh and build-gles.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }
build_dir="$src/wgpu-rs-build"
rm -rf "$build_dir"
mkdir -p "$build_dir"
cp -r "$here/wgpu-rs-triangle" "$build_dir/"
dir="$build_dir/wgpu-rs-triangle"
rm -rf "$dir/target" "$dir/.cargo"
# Outside the copy, so that a build again does not start from nothing.
export CARGO_TARGET_DIR="$src/wgpu-rs-target"
notes="$out/prepare.log"
: >"$notes"

. "$here/static-dl.sh"

cp "$dir/Cargo.lock" "$build_dir/Cargo.lock.orig"
(cd "$dir" && "$here/patch-wasm-linux.sh" && "$here/patch-rustix.sh") >>"$notes" 2>&1 || { tail -20 "$notes" >&2; exit 1; }
build "$dir" "$out/build.log" --release --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml
diff "$build_dir/Cargo.lock.orig" "$dir/Cargo.lock" >>"$notes" || true
cp "$CARGO_TARGET_DIR/$target/release/wgpu-rs-triangle.wasm" "$out/"
crates "$dir" "$out/crates.txt" --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml
ls -l "$out/wgpu-rs-triangle.wasm"
