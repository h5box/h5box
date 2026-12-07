#!/usr/bin/env bash
# Build the native binaries from an ArtCraft workspace pinned by a recipe under craft/.
# Run in the Rust toolchain image after build-wayland.sh and build-gles.sh.
# For an example recipe see craft/wordcraft.env. Paths in recipes are relative to that file.
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "usage: $0 recipe.env [out-dir]" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
config=$(realpath "$1")
app=$(basename "$config" .env)
out=${2:-out/$app}
src=${CRAFT_SRC:-src}
jobs=${JOBS:-$(nproc)}
wayland_src=$(realpath -m "${WAYLAND_SRC:-src}")

CRAFT_PACKAGES=()
CRAFT_BINS=()
CRAFT_CARGO_ARGS=()
CRAFT_PREFETCH_PATCHES=()
CRAFT_I18N_PATCHES=()
CRAFT_STAGE_FILES=()
CRAFT_REMOVE_FILES=()
CRAFT_WORKSPACE_PATCHES=()
CRAFT_VENDOR_PATCHES=()
CRAFT_CFG_CRATES=('craft-*' eframe egui egui-winit egui_extras egui_glow egui-wgpu
                  glow glutin glutin-winit winit fontique arboard rfd sys-locale
                  # zbus (craft-dialogs saves through the portal with it) waits and spawns tasks in these: with the
                  # web's conditions they panic on wasm32 (docs/portal-chooser.md, section 2).
                  blocking event-listener event-listener-strategy async-lock async-channel async-broadcast
                  async-executor concurrent-queue fastrand)
CRAFT_SKIP_BROWSER_CFG=()
CRAFT_FONT_FILES=()
CRAFT_FONTCONFIG=1
CRAFT_WEBGPU=0
CRAFT_I18N_REPO=https://github.com/storytold/craft-i18n
CRAFT_FONTS_REPO=https://github.com/storytold/craft-fonts
CRAFT_LOCALES=(zh-hans)
. "$config"
: "${CRAFT_REPO:?set CRAFT_REPO in $config}" "${CRAFT_REV:?set CRAFT_REV in $config}"
if [[ $CRAFT_WEBGPU == 1 ]]; then
  CRAFT_CFG_CRATES+=(wgpu wgpu-core wgpu-hal wgpu-types)
fi
[[ ${#CRAFT_PACKAGES[@]} -gt 0 && ${#CRAFT_BINS[@]} -gt 0 ]] ||
  { echo "$config must select at least one package and binary" >&2; exit 1; }

. "$here/common.sh"
build_dir="$src/craft-$app"
work="$build_dir/app"
vendor=.cargo/wali-vendor
vendor_config=.cargo/wali-vendor.toml
notes="$out/prepare.log"
root="$build_dir/root"
export CARGO_TARGET_DIR="$src/craft-target/$app"
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export LC_ALL=C
export HOST_CC=${HOST_CC:-/usr/bin/gcc} HOST_CXX=${HOST_CXX:-/usr/bin/g++}
export CFLAGS_wasm32_wali_linux_musl="${CFLAGS_wasm32_wali_linux_musl:-} -ffile-prefix-map=$src=/src"
export CXXFLAGS_wasm32_wali_linux_musl="${CXXFLAGS_wasm32_wali_linux_musl:-} -ffile-prefix-map=$src=/src"
export PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_ALL_STATIC=1
export PKG_CONFIG_LIBDIR="$root/usr/lib/pkgconfig"
export CRAFT_I18N_DIR="$build_dir/i18n" CRAFT_FONTS_DIR="$build_dir/fonts"
export CRAFT_I18N_REQUIRED=1
# Build scripts can also run for host dependencies. The staged input has only UI translations.
export CRAFT_PROOF_LOCALES_ONLY=1

# Each input lives in its own Git cache. Extract only tracked files with LF line endings.
stage_git() { # url commit archive-destination [paths...]
  local url=$1 rev=$2 dest=$3 key git_dir
  shift 3
  [[ "$rev" =~ ^[[:xdigit:]]{40}$ ]] || { echo "expected a full commit for $url: $rev" >&2; return 1; }
  key=$(printf '%s' "$url" | sha256sum | cut -f1 -d' ')
  git_dir="$src/craft-git/$key"
  if [[ ! -d "$git_dir" ]]; then
    git init --quiet --bare "$git_dir"
  fi
  if ! git -C "$git_dir" cat-file -e "$rev^{commit}" 2>/dev/null; then
    git -C "$git_dir" fetch --quiet --depth 1 "$url" "$rev"
  fi
  mkdir -p "$dest"
  git -c core.autocrlf=false -C "$git_dir" archive "$rev" "$@" | tar -x -C "$dest"
}

vendor_git_assets() { # crate directory and list of Git paths it needs
  local dest=$1 crate=$2 pin url
  shift 2
  pin=$(awk -v name="$crate" '
    /^\[\[package\]\]$/ { package = "" }
    /^name = / { package = $3; gsub(/"/, "", package) }
    package == name && /^source = "git\+/ { gsub(/"/, "", $3); print $3 }
  ' "$out/upstream.Cargo.lock")
  if [[ "$pin" != git+*\#* ]]; then
    echo "missing Git source for $crate in Cargo.lock" >&2
    return 1
  fi
  url=${pin#git+}
  stage_git "${url%%[?#]*}" "${pin##*#}" "$dest" "$@"
}

apply_craft_patch() {
  patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$1" <"$(dirname "$config")/$2"
}

prepare_sources() {
  rm -rf "$work" "$CRAFT_I18N_DIR" "$CRAFT_FONTS_DIR"
  stage_git "$CRAFT_REPO" "$CRAFT_REV" "$work"
  cd "$work"
  local i18n_rev='' locale entry crate name path
  if [[ -f craft-i18n.rev ]]; then
    i18n_rev=$(tr -d '[:space:]' <craft-i18n.rev)
    local locales=()
    for locale in "${CRAFT_LOCALES[@]}"; do locales+=("locales/$locale"); done
    stage_git "$CRAFT_I18N_REPO" "$i18n_rev" "$CRAFT_I18N_DIR" "${locales[@]}" LICENSE-APACHE LICENSE-MIT
    for path in "${CRAFT_I18N_PATCHES[@]}"; do apply_craft_patch "$CRAFT_I18N_DIR" "$path"; done
  else
    unset CRAFT_I18N_DIR CRAFT_I18N_REQUIRED
  fi
  if (( ${#CRAFT_FONT_FILES[@]} )); then
    stage_git "$CRAFT_FONTS_REPO" "${CRAFT_FONTS_REV:?set CRAFT_FONTS_REV in $config}" "$CRAFT_FONTS_DIR" "${CRAFT_FONT_FILES[@]}"
    if declare -F craft_stage_fonts >/dev/null; then
      craft_stage_fonts
    fi
  fi
  if [[ $CRAFT_WEBGPU == 1 ]]; then
    rm -rf "$build_dir/h5box-wgpu"
    cp -a "$here/h5box-wgpu" "$build_dir/h5box-wgpu"
  fi
  for path in "${CRAFT_PREFETCH_PATCHES[@]}"; do apply_craft_patch "$work" "$path"; done

  # Cargo normalizes both registry and Git manifests, including inherited workspace fields.
  cargo fetch --locked
  mkdir -p .cargo
  cargo vendor --locked --offline --versioned-dirs "$PWD/$vendor" >"$vendor_config"
  cp Cargo.lock "$out/upstream.Cargo.lock"
  # Cargo vendor omits unused source patches. Drop their inline entries so
  # Cargo does not look for a Git package that it deliberately did not copy.
  local unused
  unused=$(awk '/^\[\[patch\.unused\]\]$/ { if (getline && /^name = "/) {gsub(/"/, "", $3); print $3} }' Cargo.lock)
  awk -v unused="$unused" '
    BEGIN { for (i = split(unused, names, "\n"); i > 0; i--) skip[names[i]] = 1 }
    /^\[/ { patches = ($0 == "[patch.crates-io]") }
    patches && ($1 in skip) && $2 == "=" && $3 == "{" { next }
    { print }
  ' Cargo.toml >Cargo.toml.tmp
  mv Cargo.toml.tmp Cargo.toml
  # -Zbuild-std resolves the pinned sysroot crates through the same source table.
  # The Rust image already carries their exact sources; keep the app's copies
  # when versions overlap, so WALI's libc patch applies to both graphs.
  local rust_vendor
  rust_vendor="$(rustc --print sysroot)/lib/rustlib/src/rust/library/vendor"
  for crate in "$rust_vendor"/*; do
    [[ -f "$crate/.cargo-checksum.json" ]] || { echo "no vendored std sources in $rust_vendor" >&2; return 1; }
    [[ -d "$vendor/${crate##*/}" ]] || cp -r "$crate" "$vendor/"
  done
  "$here/patch-craft-platform.sh" "$PWD" workspace "${CRAFT_SKIP_BROWSER_CFG[@]}"
  for crate in "$vendor"/*; do
    # Select by package name, independently of the version suffix (including pre-release versions).
    name=$(sed -n '/^\[package\]/,/^\[/{/^name = /{s/^name = "\(.*\)"/\1/p;q}}' "$crate/Cargo.toml")
    for entry in "${CRAFT_CFG_CRATES[@]}"; do
      if [[ "$name" == $entry ]]; then
        "$here/patch-craft-platform.sh" "$crate" "$name"
        break
      fi
    done
  done
  "$here/patch-rustix.sh" --vendor "$vendor"
  for crate in "$vendor"/harfbuzz-subset-sys-*; do
    [[ -d "$crate" ]] || continue
    vendor_git_assets "$crate/upstream" harfbuzz-subset-sys src COPYING
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$crate" <"$here/patches/harfbuzz-subset-vendor.patch"
    "$here/patch-craft-platform.sh" --clear-checksum "$crate"
  done
  for entry in cap-primitives-4.0.3=cap-primitives-wali-openat2.patch \
               craft-proof-0.1.0=craft-proof-no-language-data.patch \
               dirs-sys-0.5.0=dirs-sys-0.5-no-option-ext.patch \
               ring-0.17.14=ring-wali.patch; do
    crate="$vendor/${entry%%=*}"
    [[ -d "$crate" ]] || continue
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$crate" <"$here/patches/${entry#*=}"
    "$here/patch-craft-platform.sh" --clear-checksum "$crate"
  done
  for crate in "$vendor"/rustix-1.1.*; do
    [[ -d "$crate" ]] || continue
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$crate" <"$here/patches/rustix-1.1-wali-syscall.patch"
    "$here/patch-craft-platform.sh" --clear-checksum "$crate"
  done
  for crate in "$vendor"/libc-0.2.*; do
    [[ -d "$crate" ]] || continue
    patch --batch --forward --fuzz=0 --no-backup-if-mismatch -p1 -d "$crate" <"$here/patches/libc-0.2-wali-cmsg.patch"
    "$here/patch-craft-platform.sh" --clear-checksum "$crate"
  done
  for path in "${CRAFT_WORKSPACE_PATCHES[@]}"; do apply_craft_patch "$work" "$path"; done
  for entry in "${CRAFT_STAGE_FILES[@]}"; do
    local from="$(dirname "$config")/${entry%%=*}" to="$work/${entry#*=}"
    if [[ -d "$from" ]]; then
      mkdir -p "$to"
      cp -a "$from/." "$to/"
    else
      cp "$from" "$to"
    fi
    printf 'staged %s -> %s\n' "${entry%%=*}" "${entry#*=}"
  done
  for path in "${CRAFT_REMOVE_FILES[@]}"; do
    rm -rf "${work:?}/$path"
    printf 'removed %s\n' "$path"
  done
  for entry in "${CRAFT_VENDOR_PATCHES[@]}"; do
    crate="$vendor/${entry%%=*}"
    apply_craft_patch "$crate" "${entry#*=}"
    "$here/patch-craft-platform.sh" --clear-checksum "$crate"
  done
  printf '%s %s\n' "$CRAFT_REPO" "$CRAFT_REV"
  if [[ -n "$i18n_rev" ]]; then printf '%s %s\n' "$CRAFT_I18N_REPO" "$i18n_rev"; fi
  if (( ${#CRAFT_FONT_FILES[@]} )); then printf '%s %s\n' "$CRAFT_FONTS_REPO" "$CRAFT_FONTS_REV"; fi
}

# The first pass can stage sources without compiling. Subsequent check/build steps reuse that tree.
if [[ ${CRAFT_REUSE_SOURCES:-0} != 1 ]]; then
  (
    set -E
    trap 'tail -40 "$notes" >&3' ERR
    prepare_sources
  ) 3>&2 >"$notes" 2>&1
  # Cargo treats vendored sources as immutable, so restaging patches invalidates its cache.
  rm -rf "$CARGO_TARGET_DIR"
fi
if [[ ! -f "$work/craft-i18n.rev" ]]; then unset CRAFT_I18N_DIR CRAFT_I18N_REQUIRED; fi
if (( ! ${#CRAFT_FONT_FILES[@]} )); then unset CRAFT_FONTS_DIR; fi
action=${CRAFT_ACTION:-build}
[[ "$action" == prepare || "$action" == check || "$action" == build ]] || { echo "unexpected CRAFT_ACTION=$action" >&2; exit 2; }

go=(--offline --config "$vendor_config" "${CRAFT_CARGO_ARGS[@]}")
for package in "${CRAFT_PACKAGES[@]}"; do go+=(-p "$package"); done
bins=()
for bin in "${CRAFT_BINS[@]}"; do bins+=(--bin "$bin"); done
(
  cd "$work"
  cargo tree "${go[@]}" --target "$target" -e normal --prefix none -f '{p}|{l}' >"$out/crates.tree"
  sed 's/ (\*)$//;s# (/[^)]*)|#|#;s/|/  /' "$out/crates.tree" | sort -u >"$out/crates.txt"
  cargo metadata --offline --locked --config "$vendor_config" "${CRAFT_CARGO_ARGS[@]}" --format-version 1 \
    --filter-platform "$target" >"$out/cargo-metadata.json"
  ! grep -q '^aws-lc-rs ' "$out/crates.txt" || { echo "aws-lc-rs selected for $target" >&2; exit 1; }
  cp Cargo.lock "$out/Cargo.lock"
)
[[ "$action" == prepare ]] && exit 0

[[ -f "$wayland_src/wayland-root/usr/lib/libEGL.a" && -f "$wayland_src/wayland-root/usr/lib/libxkbcommon.a" ]] ||
  { echo "run build-wayland.sh and build-gles.sh with WAYLAND_SRC=$wayland_src first" >&2; exit 1; }
if [[ $CRAFT_WEBGPU == 1 && ! -f "$wayland_src/wayland-root/usr/lib/libwebgpu.a" ]]; then
  echo "run build-webgpu.sh with WAYLAND_SRC=$wayland_src first" >&2
  exit 1
fi
command -v "$HOST_CC" >/dev/null && command -v "$HOST_CXX" >/dev/null ||
  { echo "install host gcc and g++ in the build container or set HOST_CC and HOST_CXX" >&2; exit 1; }
if [[ $CRAFT_FONTCONFIG == 1 ]]; then
  if [[ ! -f "$root/usr/lib/libfontconfig.a" || ( $CRAFT_WEBGPU == 1 && ! -f "$root/usr/lib/libwebgpu.a" ) ]]; then
    rm -rf "$root" "$build_dir/font-libs"
    cp -a "$wayland_src/wayland-root" "$root"
    JOBS="$jobs" "$here/../build-font-libs.sh" "$wayland_src" "$build_dir/font-libs" "$root" "$out/font-libs.log"
  fi
elif [[ ! -f "$root/usr/lib/libEGL.a" || -f "$root/usr/lib/libfontconfig.a" || ( $CRAFT_WEBGPU == 1 && ! -f "$root/usr/lib/libwebgpu.a" ) ]]; then
  rm -rf "$root" "$build_dir/font-libs"
  cp -a "$wayland_src/wayland-root" "$root"
fi
if [[ ! -f "$root/usr/lib/libdbus-1.a" ]]; then
  rm -rf "$build_dir/dbus"
  JOBS="$jobs" "$here/../build-dbus.sh" "$wayland_src" "$build_dir/dbus" "$root" "$out/dbus.log"
fi
. "$here/static-dl.sh"
webgpu_libs=()
if [[ $CRAFT_WEBGPU == 1 ]]; then
  webgpu_libs=(-lwebgpu)
fi
if [[ $CRAFT_FONTCONFIG == 1 ]]; then
  static_dl "$build_dir" egl wayland_client wayland_egl xkbcommon fontconfig dbus
  static_dl_link "$build_dir" "${webgpu_libs[@]}" -lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon -lfontconfig -lfreetype -lexpat -ldbus-1
else
  static_dl "$build_dir" egl wayland_client wayland_egl xkbcommon dbus
  static_dl_link "$build_dir" "${webgpu_libs[@]}" -lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon -ldbus-1
fi

(
  cd "$work"
  {
    rustc -Vv
    cargo -V
    "$HOST_CXX" --version
  } >"$out/toolchain.txt"
  if ! cargo "$action" --locked "${go[@]}" "${bins[@]}" --target "$target" -Zbuild-std=std,panic_abort \
      --release --keep-going -j "$jobs" >"$out/$action.log" 2>&1; then
    tail -60 "$out/$action.log" >&2
    exit 1
  fi
)
if [[ "$action" == build ]]; then
  for bin in "${CRAFT_BINS[@]}"; do
    cp "$CARGO_TARGET_DIR/$target/release/$bin.wasm" "$out/$bin.wasm"
  done
  (cd "$out" && sha256sum ./*.wasm >wasm.sha256)
fi
