#!/bin/sh
# Build the eframe 0.37 demo separately for glow and wgpu/GLES. Run in h5box-toolchain-rust:g14
# after build-wayland.sh and build-gles.sh with the same WAYLAND_SRC. The demo reads Noto Sans
# SC from the CJK font layer in the box.
#
# Output (default out/egui): egui-glow-demo.wasm, egui-wgpu-demo.wasm, crates.txt, per-renderer
# build logs and prepare.log. Run node tools/prepare-wasm.mjs <linked.wasm> <app.wasm> -O for
# each program before adding it to a box.
set -eu

out=${1:-out/egui}
src=${WAYLAND_SRC:-src}
jobs=${JOBS:-$(nproc)}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"

root="$src/wayland-root"
[ -f "$root/usr/lib/libEGL.a" ] && [ -f "$root/usr/lib/libxkbcommon.a" ] ||
  { echo "no libEGL or libxkbcommon in $root: run build-wayland.sh and build-gles.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }
build_dir="$src/egui-build"
dir="$build_dir/egui-demo"
rm -rf "$build_dir"
mkdir -p "$dir"
cp -r "$here/egui-demo/Cargo.toml" "$here/egui-demo/Cargo.lock" "$here/egui-demo/src" "$dir/"
export CARGO_TARGET_DIR="$src/egui-target"
notes="$out/prepare.log"
: >"$notes"
. "$here/static-dl.sh"
static_dl "$build_dir" egl wayland_client wayland_egl xkbcommon
static_dl_link "$build_dir" -lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon

(
  cd "$dir"
  cargo fetch --locked
  "$here/patch-wasm-linux.sh" eframe egui egui-winit egui-wgpu egui_glow \
    glutin glutin-winit glow wgpu wgpu-core wgpu-hal wgpu-types winit
  "$here/patch-rustix.sh" --wali-epoll
) >>"$notes" 2>&1 || { tail -25 "$notes" >&2; exit 1; }

for renderer in glow wgpu; do
  set -- --no-default-features --features "$renderer" \
    --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml
  build "$dir" "$out/build-$renderer.log" --release "$@"
  cp "$CARGO_TARGET_DIR/$target/release/egui-demo.wasm" "$out/egui-$renderer-demo.wasm"
  crates "$dir" "$out/crates-$renderer.txt" "$@"
done
cat "$out/crates-glow.txt" "$out/crates-wgpu.txt" | LC_ALL=C sort -u >"$out/crates.txt"
diff "$here/egui-demo/Cargo.lock" "$dir/Cargo.lock" >>"$notes" || true
ls -l "$out"/egui-*-demo.wasm
