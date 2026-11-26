#!/bin/sh
# Lets a Cargo project that uses wgpu (its gles backend, or a custom one) and winit's Wayland backend build for
# wasm32-wali-linux-musl. Run it inside the Rust toolchain image, in the project's directory, after its Cargo.lock
# is made, before patch-rustix.sh (calloop, polling, sctk and wayland-backend use rustix 1.1):
#
#   tools/toolchain/run.sh sh -c 'tools/toolchain/rust/patch-wasm-linux.sh && tools/toolchain/rust/patch-rustix.sh &&
#     cargo build --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml ...'
#
# These crates take every wasm32 target for a web page: target_arch = "wasm32" and target_family = "wasm" select
# web-sys, wasm-bindgen, WebGL and the browser's WebGPU (wgpu, wgpu-hal, glow), winit's web backend, and leave out
# the dependencies of their Linux code (wgpu-core, khronos-egl, the Wayland crates). On WALI a wasm32 program is a
# Linux program. The script copies the crates named on the command line (default: wgpu's and winit's, those the
# lockfile has) from the registry into .cargo/wali-wasm/ and makes each such condition in their Cargo.toml, build
# scripts and sources leave Linux out (all(target_arch = "wasm32", not(target_os = "linux"))), and writes
# .cargo/wali-wasm.toml, a [patch.crates-io] section that cargo build takes with --config. wgpu then builds as on
# Linux: its types are Send and Sync (WALI has threads), the gles backend goes through EGL, which wgpu-hal loads
# with dlopen (as it does libwayland-client and libwayland-egl; winit, libxkbcommon).
#
# With --webgpu-only first (a program on h5box-wgpu alone, wgpu's custom backend), wgpu itself keeps taking this
# target for a web page's, so that it leaves wgpu-core, wgpu-hal and naga out: its build script only counts the
# target among those whose wgpu types are Send and Sync (send_sync), as on Linux. wgpu-types is edited as above.
#
# One edit besides: winit asks rustix for its thread module (only for gettid()), and winit-wayland for that and
# the system module, which rustix's libc backend does not build here (they use linux-raw-sys, which patch-rustix.sh
# empties on this target); winit's main-thread check asks for the thread id with syscall() instead (wali-musl has
# no gettid()).
set -eu

webgpu_only=
[ "${1:-}" = --webgpu-only ] && { webgpu_only=1; shift; }
[ -f Cargo.lock ] || { echo "no Cargo.lock here: run cargo generate-lockfile first" >&2; exit 1; }
[ $# -gt 0 ] || set -- wgpu wgpu-core wgpu-hal wgpu-types glow winit winit-core winit-common winit-wayland
# Every platform's crates: for this target, before the edits, cargo would not fetch the Linux ones (wgpu-core,
# wgpu-hal, the Wayland crates, rustix for patch-rustix.sh after this).
cargo fetch >/dev/null
registry=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/index.crates.io-* | head -1)
dest=.cargo/wali-wasm
rm -rf "$dest"
mkdir -p "$dest"
echo '[patch.crates-io]' >.cargo/wali-wasm.toml

awk -v want=" $* " '/^name = / { n = $3; getline; v = $3; gsub(/"/, "", n); gsub(/"/, "", v); if (index(want, " " n " ")) print n, v }' Cargo.lock |
  while read -r name version; do
    dir="$dest/$name-$version"
    cp -r "$registry/$name-$version" "$dest/"
    if [ "$name" = wgpu ] && [ -n "$webgpu_only" ]; then
      sed -i 's/^        send_sync: { any($/        send_sync: { any(target_os = "linux",/' "$dir/build.rs"
      grep -q 'send_sync: { any(target_os = "linux",$' "$dir/build.rs" || { echo "$name-$version: the send_sync edit did not apply" >&2; exit 1; }
      echo "$name = { path = \"$PWD/$dir\" }" >>.cargo/wali-wasm.toml
      continue
    fi
    find "$dir" \( -name '*.rs' -o -name Cargo.toml \) -exec sed -i -E \
      -e 's/target_arch *= *"wasm32"/all(target_arch = "wasm32", not(target_os = "linux"))/g' \
      -e 's/target_family *= *"wasm"/all(target_family = "wasm", not(target_os = "linux"))/g' {} +
    case "$name" in
      winit)
        sed -i '/^\[target\..*\.dependencies\.rustix\]$/,/^$/{/^    "thread",$/d}' "$dir/Cargo.toml"
        sed -i 's/^    rustix::thread::gettid() == rustix::process::getpid()$/    unsafe { libc::syscall(libc::SYS_gettid) == libc::getpid().into() }/' \
          "$dir/src/platform_impl/linux/mod.rs"
        grep -q 'libc::syscall(libc::SYS_gettid) == libc::getpid().into()' "$dir/src/platform_impl/linux/mod.rs" ||
          { echo "$name-$version: an edit did not apply" >&2; exit 1; } ;;
      winit-wayland)
        sed -i '/^\[dependencies\.rustix\]$/,/^$/{/^    "system",$/d;/^    "thread",$/d}' "$dir/Cargo.toml" ;;
    esac
    if [ "$name" = winit ] || [ "$name" = winit-wayland ]; then
      ! sed -n '/dependencies\.rustix\]$/,/^$/p' "$dir/Cargo.toml" | grep -q '"thread"\|"system"' ||
        { echo "$name-$version: rustix's thread or system module still asked for" >&2; exit 1; }
    fi
    echo "$name = { path = \"$PWD/$dir\" }" >>.cargo/wali-wasm.toml
  done
cat .cargo/wali-wasm.toml
