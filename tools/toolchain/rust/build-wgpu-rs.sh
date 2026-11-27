#!/bin/sh
# Builds the Rust programs that draw or compute with wgpu 30's public API (docs/webgpu.md "Rust：wgpu") for h5box:
#
#   wgpu-rs-triangle.wasm         wgpu-rs-triangle/, wgpu's GL backend (EGL on h5box's WebGL 2)
#   wgpu-rs-triangle-webgpu.wasm  the same on h5box's WebGPU alone (h5box-wgpu/: wgpu's custom backend through
#                                 libwebgpu; no wgpu-core, naga or wgpu-hal)
#   wgpu-rs-triangle-both.wasm    WebGPU first, GL when WebGPU gives no adapter
#   wgpu-rs-compute.wasm          wgpu-rs-compute/, compute on h5box's WebGPU alone
#
# Runs inside the Rust toolchain image made on h5box-toolchain:sc1 (h5box-toolchain-rust:sc1), after build-wayland.sh,
# build-gles.sh and build-webgpu.sh with the same WAYLAND_SRC: it links their static libEGL, libGLESv2, libwebgpu,
# libwayland-client, libwayland-egl and libxkbcommon. PROGRAMS (default: all four) names the ones to build.
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc1 tools/toolchain/run.sh sh -c 'tools/toolchain/build-wayland.sh out/wayland &&
#     tools/toolchain/build-gles.sh out/gles && tools/toolchain/build-webgpu.sh out/webgpu &&
#     tools/toolchain/rust/build-wgpu-rs.sh out/wgpu-rs'
#   node tools/prepare-wasm.mjs out/wgpu-rs/wgpu-rs-triangle.wasm demo/apps/wgpu-rs-triangle.wasm -O
#
# The crates are the lockfiles' (wgpu-rs-triangle/Cargo.lock, wgpu-rs-compute/Cargo.lock), from crates.io into
# $CARGO_HOME (default $WAYLAND_SRC/cargo-home); patch-rustix.sh and patch-wasm-linux.sh make them build for this
# target (their [patch.crates-io] turns those crates into path sources, so the build is not --locked; prepare.log
# shows the lockfile's difference). A program on WebGPU alone has wgpu patched with --webgpu-only, so a project is
# copied once per patch: $WAYLAND_SRC/wgpu-rs-build/<program>/, cargo's output in $WAYLAND_SRC/wgpu-rs-target/<program>/
# (incremental next time). The crates load libEGL, libwayland-client, libwayland-egl and libxkbcommon with dlopen;
# here they are linked in, and static-dl.c answers those dlopen() calls from tables of their symbols (the ones the
# libraries define and their headers declare), written by static-dl.sh for each program's libraries. out-dir (default:
# out/wgpu-rs) receives <program>.wasm, <program>.crates.txt (the crates linked in, with their licences), build.log
# (cargo's, each program's after the other) and prepare.log (the tables' sizes, the patches, the lockfiles' difference).
set -eu

out=${1:-out/wgpu-rs}
src=${WAYLAND_SRC:-src}
jobs=${JOBS:-$(nproc)}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"

root="$src/wayland-root"
[ -f "$root/usr/lib/libEGL.a" ] && [ -f "$root/usr/lib/libxkbcommon.a" ] && [ -f "$root/usr/lib/libwebgpu.a" ] ||
  { echo "no libEGL, libwebgpu or libxkbcommon in $root: run build-wayland.sh, build-gles.sh and build-webgpu.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }
notes="$out/prepare.log"
: >"$notes"
: >"$out/build.log"
. "$here/static-dl.sh"

# program name project patch-option cargo-features "dlopen'd libraries" "-l libraries": builds name.wasm from the
# project (wgpu-rs-triangle or wgpu-rs-compute), wgpu patched with patch-option (--webgpu-only or nothing).
program() {
  name=$1 project=$2 patch=$3 features=$4 dl=$5 libs=$6
  case " ${PROGRAMS:-wgpu-rs-triangle wgpu-rs-triangle-webgpu wgpu-rs-triangle-both wgpu-rs-compute} " in
    *" $name "*) ;;
    *) return 0 ;;
  esac
  echo "== $name" >>"$notes"
  build_dir="$src/wgpu-rs-build/$name"
  rm -rf "$build_dir"
  mkdir -p "$build_dir"
  cp -r "$here/$project" "$here/h5box-wgpu" "$build_dir/"
  proj="$build_dir/$project"
  rm -rf "$proj/target" "$proj/.cargo"
  # Outside the copy, so that a build again does not start from nothing.
  export CARGO_TARGET_DIR="$src/wgpu-rs-target/$name"
  # shellcheck disable=SC2086 # $dl and $libs are lists of words
  static_dl "$build_dir" $dl
  # shellcheck disable=SC2086
  static_dl_link "$build_dir" $libs
  cp "$proj/Cargo.lock" "$build_dir/Cargo.lock.orig"
  # shellcheck disable=SC2086 # $patch is one word or none
  (cd "$proj" && "$here/patch-wasm-linux.sh" $patch && "$here/patch-rustix.sh") >>"$notes" 2>&1 || { tail -20 "$notes" >&2; exit 1; }
  echo "== $name" >>"$out/build.log"
  build "$proj" "$build_dir/build.log" --release --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml \
    --no-default-features --features "$features"
  cat "$build_dir/build.log" >>"$out/build.log"
  diff "$build_dir/Cargo.lock.orig" "$proj/Cargo.lock" >>"$notes" || true
  cp "$CARGO_TARGET_DIR/$target/release/$project.wasm" "$out/$name.wasm"
  crates "$proj" "$out/$name.crates.txt" --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml \
    --no-default-features --features "$features"
  # On WebGPU alone: none of wgpu's own backends.
  if [ "$patch" = --webgpu-only ] && grep -q '^\(wgpu-core\|wgpu-hal\|naga\) ' "$out/$name.crates.txt"; then
    echo "build-wgpu-rs.sh: $name links wgpu-core, wgpu-hal or naga" >&2
    exit 1
  fi
  ls -l "$out/$name.wasm"
}

gl_libs='-lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon'
program wgpu-rs-triangle wgpu-rs-triangle '' gles 'egl wayland_client wayland_egl xkbcommon' "$gl_libs"
program wgpu-rs-triangle-webgpu wgpu-rs-triangle --webgpu-only webgpu 'wayland_client xkbcommon' '-lwebgpu -lwayland-client -lxkbcommon'
program wgpu-rs-triangle-both wgpu-rs-triangle '' 'webgpu gles' 'egl wayland_client wayland_egl xkbcommon' "-lwebgpu $gl_libs"
# libwebgpu's surfaces are on Wayland (h5box-wgpu makes them when asked): its client library, no dlopen.
program wgpu-rs-compute wgpu-rs-compute --webgpu-only '' '' '-lwebgpu -lwayland-client'
