#!/bin/sh
# Build the eframe 0.37 demo once per renderer. Run in h5box-toolchain-rust:g14 after build-wayland.sh,
# build-gles.sh and build-webgpu.sh with the same WAYLAND_SRC. The demo reads Noto Sans SC from the CJK font
# layer in the box.
#
#   egui-glow-demo.wasm       glow (EGL on h5box's WebGL 2)
#   egui-wgpu-demo.wasm       wgpu's GL backend (the same)
#   egui-webgpu-demo.wasm     h5box's WebGPU alone (h5box-wgpu, wgpu's custom backend; wgpu patched with
#                             --webgpu-only: no wgpu-core, naga or wgpu-hal)
#   egui-webgpu-gl-demo.wasm  WebGPU first, wgpu's GL backend when WebGPU gives no adapter
#
# Output (default out/egui): those, crates.txt (crates-<renderer>.txt together), per-renderer build logs and
# prepare.log. The GL ones share a project copy ($WAYLAND_SRC/egui-build/egui-demo); the one on WebGPU alone has
# its own (egui-build/webgpu/egui-demo). Cargo's output is egui-target (glow and wgpu), egui-target-webgpu-gl and
# egui-target-webgpu: one per link line. Run node tools/prepare-wasm.mjs <linked.wasm> <app.wasm> -O for each
# program before adding it to a box.
set -eu

out=${1:-out/egui}
src=${WAYLAND_SRC:-src}
jobs=${JOBS:-$(nproc)}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"

root="$src/wayland-root"
[ -f "$root/usr/lib/libEGL.a" ] && [ -f "$root/usr/lib/libxkbcommon.a" ] && [ -f "$root/usr/lib/libwebgpu.a" ] ||
  { echo "no libEGL, libwebgpu or libxkbcommon in $root: run build-wayland.sh, build-gles.sh and build-webgpu.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }
build_dir="$src/egui-build"
webgpu_dir="$build_dir/webgpu"
rm -rf "$build_dir"
mkdir -p "$build_dir/egui-demo" "$webgpu_dir/egui-demo"
for d in "$build_dir" "$webgpu_dir"; do
  cp -r "$here/egui-demo/Cargo.toml" "$here/egui-demo/Cargo.lock" "$here/egui-demo/src" "$d/egui-demo/"
  cp -r "$here/h5box-wgpu" "$d/"
done
notes="$out/prepare.log"
: >"$notes"
. "$here/static-dl.sh"
static_dl "$build_dir" egl wayland_client wayland_egl xkbcommon
static_dl "$webgpu_dir" wayland_client xkbcommon

crates='eframe egui egui-winit egui-wgpu egui_glow glutin glutin-winit glow wgpu wgpu-core wgpu-hal wgpu-types winit'
# shellcheck disable=SC2086 # $crates is a list of words
(
  cd "$build_dir/egui-demo"
  cargo fetch --locked
  "$here/patch-wasm-linux.sh" $crates
  "$here/patch-rustix.sh" --wali-epoll
  cd "$webgpu_dir/egui-demo"
  "$here/patch-wasm-linux.sh" --webgpu-only $crates
  "$here/patch-rustix.sh" --wali-epoll
) >>"$notes" 2>&1 || { tail -25 "$notes" >&2; exit 1; }

gl_libs='-lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon'
for renderer in glow wgpu webgpu-gl webgpu; do
  dir="$build_dir/egui-demo" static="$build_dir" features=$renderer libs=$gl_libs
  export CARGO_TARGET_DIR="$src/egui-target"
  case $renderer in
    webgpu-gl) features='webgpu wgpu' libs="-lwebgpu $gl_libs" CARGO_TARGET_DIR="$src/egui-target-webgpu-gl" ;;
    webgpu) dir="$webgpu_dir/egui-demo" static=$webgpu_dir libs='-lwebgpu -lwayland-client -lxkbcommon'
      CARGO_TARGET_DIR="$src/egui-target-webgpu" ;;
  esac
  # shellcheck disable=SC2086 # $libs is a list of words
  static_dl_link "$static" $libs
  set -- --no-default-features --features "$features" \
    --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml
  build "$dir" "$out/build-$renderer.log" --release "$@"
  cp "$CARGO_TARGET_DIR/$target/release/egui-demo.wasm" "$out/egui-$renderer-demo.wasm"
  crates "$dir" "$out/crates-$renderer.txt" "$@"
done
if grep -q '^\(wgpu-core\|wgpu-hal\|naga\) ' "$out/crates-webgpu.txt"; then
  echo "build-egui.sh: egui-webgpu-demo links wgpu-core, wgpu-hal or naga" >&2
  exit 1
fi
cat "$out"/crates-glow.txt "$out"/crates-wgpu.txt "$out"/crates-webgpu-gl.txt "$out"/crates-webgpu.txt |
  LC_ALL=C sort -u >"$out/crates.txt"
diff "$here/egui-demo/Cargo.lock" "$build_dir/egui-demo/Cargo.lock" >>"$notes" || true
ls -l "$out"/egui-*-demo.wasm
