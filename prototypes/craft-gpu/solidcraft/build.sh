#!/usr/bin/env bash
# Reproduce the SolidCraft v0.57.0 WebGPU + GLES probe build in h5box-toolchain-rust:sc3.
# Run inside the container after building wayland-root (build-wayland.sh, build-gles.sh, build-webgpu.sh).
#
# Expected mounts / env:
#   REPO        path to h5box repo (default: /repo)
#   WAYLAND_SRC path holding wayland-root/ (default: /wayland-src)
#   WORK        writable working directory (default: /work)
#   JOBS        parallelism (default: nproc)
set -euo pipefail

REPO=${REPO:-/repo}
WAYLAND_SRC=${WAYLAND_SRC:-/wayland-src}
WORK=${WORK:-/work}
JOBS=${JOBS:-$(nproc)}
HERE="$REPO/tools/toolchain/rust"
PROTO="$REPO/prototypes/craft-gpu/solidcraft"

SOLIDCRAFT_REPO=https://github.com/tangency-labs/solidcraft.git
SOLIDCRAFT_TAG=v0.57.0
SOLIDCRAFT_REV=7e2995b7b28dc8bde00ff9159c191839a95634f6

export CARGO_HOME="$WORK/cargo-home"
export CARGO_TARGET_DIR="$WORK/target"
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export LC_ALL=C
export HOST_CC=${HOST_CC:-/opt/llvm/bin/clang}
export HOST_CXX=${HOST_CXX:-/opt/llvm/bin/clang++}
export CARGO_PROFILE_RELEASE_OPT_LEVEL=${CARGO_PROFILE_RELEASE_OPT_LEVEL:-z}
export CARGO_PROFILE_RELEASE_LTO=${CARGO_PROFILE_RELEASE_LTO:-fat}
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=${CARGO_PROFILE_RELEASE_CODEGEN_UNITS:-1}
export CARGO_PROFILE_RELEASE_DEBUG=${CARGO_PROFILE_RELEASE_DEBUG:-false}
export CARGO_PROFILE_RELEASE_STRIP=${CARGO_PROFILE_RELEASE_STRIP:-symbols}

mkdir -p "$WORK"/{app,out,dl}

if [[ ! -f "$WORK/app/Cargo.toml" ]]; then
  git clone --depth 1 --branch "$SOLIDCRAFT_TAG" "$SOLIDCRAFT_REPO" "$WORK/src"
  got=$(git -C "$WORK/src" rev-parse HEAD)
  if [[ "$got" != "$SOLIDCRAFT_REV" ]]; then
    echo "unexpected SolidCraft commit: $got (expected $SOLIDCRAFT_REV)" >&2
    exit 1
  fi
  tar -C "$WORK/src" --exclude=.git -cf - . | tar -C "$WORK/app" -xf -
fi

# h5box-wgpu already uses wgpu 30.0.2, matching SolidCraft v0.57.0.
rm -rf "$WORK/h5box-wgpu"
cp -a "$HERE/h5box-wgpu" "$WORK/h5box-wgpu"

cd "$WORK/app"
if [[ ! -d .cargo/wali-vendor ]]; then
  cargo fetch --locked
  mkdir -p .cargo
  cargo vendor --locked --versioned-dirs .cargo/wali-vendor >.cargo/wali-vendor.toml
  sysroot=$(rustc --print sysroot)
  std_vendor="$sysroot/lib/rustlib/src/rust/library/vendor"
  if [[ -d "$std_vendor" ]]; then
    for d in "$std_vendor"/*; do
      [[ -d "$d" ]] && cp -rn "$d" .cargo/wali-vendor/ || true
    done
  fi
fi

if [[ ! -f .cargo/.wali-patched ]]; then
  "$HERE/patch-craft-platform.sh" "$PWD" workspace
  # SolidCraft vendors winit 0.30.13 and egui 0.37.0 as path deps (no git rev, un-normalized Cargo.toml):
  # pass non-special labels so patch-craft-platform.sh only rewrites cfgs, then apply solidcraft-gpu-probe.patch.
  "$HERE/patch-craft-platform.sh" vendor/winit winit-solidcraft
  for p in vendor/egui/crates/*; do
    [[ -f "$p/Cargo.toml" ]] || continue
    name=$(sed -n '/^\[package\]/,/^\[/{/^name = /{s/^name = "\(.*\)"/\1/p;q}}' "$p/Cargo.toml")
    if [[ "$name" == "egui-winit" ]]; then
      "$HERE/patch-craft-platform.sh" "$p" egui-winit-solidcraft
    else
      "$HERE/patch-craft-platform.sh" "$p" "$name"
    fi
  done

  cfg_crates=(wgpu wgpu-core wgpu-hal wgpu-types glow glutin glutin-winit
              fontique arboard rfd sys-locale sysinfo mio tokio interprocess zbus chrono
              blocking event-listener event-listener-strategy async-lock async-channel async-broadcast
              async-executor concurrent-queue fastrand)
  for crate in .cargo/wali-vendor/*; do
    [[ -f "$crate/Cargo.toml" ]] || continue
    name=$(sed -n '/^\[package\]/,/^\[/{/^name = /{s/^name = "\(.*\)"/\1/p;q}}' "$crate/Cargo.toml")
    for entry in "${cfg_crates[@]}"; do
      if [[ "$name" == $entry ]]; then
        "$HERE/patch-craft-platform.sh" "$crate" "$name"
        break
      fi
    done
  done

  "$HERE/patch-rustix.sh" --vendor .cargo/wali-vendor
  for crate in .cargo/wali-vendor/rustix-1.1.*; do
    [[ -d "$crate" ]] || continue
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$crate" <"$HERE/patches/rustix-1.1-wali-syscall.patch"
    "$HERE/patch-craft-platform.sh" --clear-checksum "$crate"
  done
  for entry in cap-primitives-4.0.3=cap-primitives-wali-openat2.patch \
               ring-0.17.14=ring-wali.patch \
               rfd-0.17.2=rfd-0.17-no-zenity.patch \
               zbus-5.19.0=zbus-5.19-no-spawn.patch; do
    crate=".cargo/wali-vendor/${entry%%=*}"
    [[ -d "$crate" ]] || continue
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$crate" <"$HERE/patches/${entry#*=}"
    "$HERE/patch-craft-platform.sh" --clear-checksum "$crate"
  done
  for crate in .cargo/wali-vendor/libc-0.2.*; do
    [[ -d "$crate" ]] || continue
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$crate" <"$HERE/patches/libc-0.2-wali-cmsg.patch"
    "$HERE/patch-craft-platform.sh" --clear-checksum "$crate"
  done

  # zbus 4.4.0 (via keyring/secret-service) also calls async_process::Command::new.
  if [[ -d .cargo/wali-vendor/zbus-4.4.0 ]]; then
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d .cargo/wali-vendor/zbus-4.4.0 <"$PROTO/zbus-4.4-no-spawn.patch"
    "$HERE/patch-craft-platform.sh" --clear-checksum .cargo/wali-vendor/zbus-4.4.0
  fi

  # wgpu-hal/gles runs over WebGL 2 in h5box, so naga must set is_webgl=true (omitting `invariant gl_FragCoord;`).
  if [[ -d .cargo/wali-vendor/wgpu-hal-30.0.2 ]]; then
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d .cargo/wali-vendor/wgpu-hal-30.0.2 <"$PROTO/wgpu-hal-gles-is-webgl.patch"
    "$HERE/patch-craft-platform.sh" --clear-checksum .cargo/wali-vendor/wgpu-hal-30.0.2
  fi

  patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$PWD" <"$PROTO/solidcraft-gpu-probe.patch"
  touch .cargo/.wali-patched
fi

src="$WORK"
out="$WORK/out"
jobs="$JOBS"
here="$HERE"
. "$HERE/common.sh"
root="$WAYLAND_SRC/wayland-root"
notes="$WORK/static-dl.log"
: >"$notes"
. "$HERE/static-dl.sh"
static_dl "$WORK/dl" egl wayland_client wayland_egl xkbcommon
static_dl_link "$WORK/dl" -lwebgpu -lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS -C target-feature=+simd128"
export PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_ALL_STATIC=1
export PKG_CONFIG_LIBDIR="$root/usr/lib/pkgconfig"

wali-cc -O2 "$REPO/prototypes/craft-gpu/photocraft/ctl.c" -o "$out/ctl.raw.wasm"
cargo build --offline --config .cargo/wali-vendor.toml \
  -p solidcraft --bin solidcraft --target "$target" \
  -Zbuild-std=std,panic_abort --release -j "$jobs"

cp "$CARGO_TARGET_DIR/$target/release/solidcraft.wasm" "$out/solidcraft.raw.wasm"
ls -lh "$out/solidcraft.raw.wasm" "$out/ctl.raw.wasm"
