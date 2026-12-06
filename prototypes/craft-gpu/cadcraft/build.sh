#!/usr/bin/env bash
# Reproduce the CADCraft 0.21.0 WebGPU + GLES probe build in h5box-toolchain-rust:sc3.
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
PROTO="$REPO/prototypes/craft-gpu/cadcraft"

CADCRAFT_REPO=https://github.com/storytold/cadcraft.git
CADCRAFT_REV=8c0f7658a3cadea9c9b303bd1cc80b5108328bc6

export CARGO_HOME="$WORK/cargo-home"
export CARGO_TARGET_DIR="$WORK/target"
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export LC_ALL=C
export HOST_CC=${HOST_CC:-/opt/llvm/bin/clang}
export HOST_CXX=${HOST_CXX:-/opt/llvm/bin/clang++}
export CARGO_PROFILE_RELEASE_OPT_LEVEL=${CARGO_PROFILE_RELEASE_OPT_LEVEL:-z}
export CARGO_PROFILE_RELEASE_LTO=${CARGO_PROFILE_RELEASE_LTO:-fat}
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=${CARGO_PROFILE_RELEASE_CODEGEN_UNITS:-1}

mkdir -p "$WORK"/{app,out,dl}

if [[ ! -f "$WORK/app/Cargo.toml" ]]; then
  git init --quiet --bare "$WORK/src.git"
  git -C "$WORK/src.git" fetch --quiet --depth 1 "$CADCRAFT_REPO" "$CADCRAFT_REV"
  git -c core.autocrlf=false -C "$WORK/src.git" archive "$CADCRAFT_REV" | tar -x -C "$WORK/app"
fi

# Local copy of h5box-wgpu aligned to CADCraft's locked wgpu 30.0.1.
rm -rf "$WORK/h5box-wgpu"
cp -a "$HERE/h5box-wgpu" "$WORK/h5box-wgpu"
sed -i 's/wgpu = { version = "30.0.2"/wgpu = { version = "30.0.1"/' "$WORK/h5box-wgpu/Cargo.toml"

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
  sed -i '/^\[patch\.crates-io\]/,$d' Cargo.toml
fi

if [[ ! -f .cargo/.wali-patched ]]; then
  "$HERE/patch-craft-platform.sh" "$PWD" workspace
  cfg_crates=('craft-*' eframe egui egui-winit egui_extras egui_glow egui-wgpu
              glow glutin glutin-winit winit wgpu wgpu-core wgpu-hal wgpu-types
              fontique arboard rfd sys-locale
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
  for entry in dirs-sys-0.5.0=dirs-sys-0.5-no-option-ext.patch \
               ring-0.17.14=ring-wali.patch \
               rfd-0.17.2=rfd-0.17-no-zenity.patch \
               zbus-5.19.0=zbus-5.19-no-spawn.patch \
               craft-theme-0.1.0=craft-theme-default-name.patch \
               craft-ui-shell-0.1.0=wordcraft-craft-ui-shell.patch \
               craft-ui-contract-0.1.0=wordcraft-craft-ui-contract.patch \
               craft-ui-contract-0.1.0=wordcraft-craft-dialog-focus.patch \
               craft-window-0.1.0=wordcraft-craft-window.patch; do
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

  # craft-dwg build.rs checks arch == "wasm32" without os != "linux".
  if [[ -f .cargo/wali-vendor/craft-dwg-0.1.0/build.rs ]]; then
    sed -i 's/if arch == "wasm32" ||/if (arch == "wasm32" \&\& os != "linux") ||/' .cargo/wali-vendor/craft-dwg-0.1.0/build.rs
    "$HERE/patch-craft-platform.sh" --clear-checksum .cargo/wali-vendor/craft-dwg-0.1.0
  fi

  patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$PWD" <"$PROTO/cadcraft-gpu-probe.patch"
  touch .cargo/.wali-patched
fi

src="$WORK"
out="$WORK/out"
jobs="$JOBS"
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
  -p cadcraft --bin cadcraft --target "$target" \
  -Zbuild-std=std,panic_abort --release -j "$jobs"

cp "$CARGO_TARGET_DIR/$target/release/cadcraft.wasm" "$out/cadcraft.raw.wasm"
ls -lh "$out/cadcraft.raw.wasm" "$out/ctl.raw.wasm"
