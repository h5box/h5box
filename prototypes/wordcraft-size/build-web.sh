#!/usr/bin/env bash
# Rebuild wordcraft-web for comparison with the h5box desktop port and upstream release.
# Run on x86_64 Linux with curl, GNU tar, sha256sum, git, and the host C/C++ toolchain.
# Usage: build-web.sh <output-dir> [--prepare-only|--named-only|--size-profile|--v0.18.1]
set -euo pipefail
mode=${2:-}
usage() { printf 'usage: %s <output-dir> [--prepare-only|--named-only|--size-profile|--v0.18.1]\n' "$0" >&2; exit 2; }
[[ $# -ge 1 && $# -le 2 ]] || usage
case "$mode" in ''|--prepare-only|--named-only|--size-profile|--v0.18.1) ;; *) usage ;; esac
[[ $(uname -sm) == 'Linux x86_64' ]] ||
  { echo 'this toolchain is pinned for x86_64 Linux' >&2; exit 2; }

mkdir -p "$1"
work=$(realpath "$1")
dl=$work/dl
out=$work/rebuilt
toolchain=$work/toolchain
app=$work/wordcraft
translations=$work/craft-i18n
target_dir=$work/target
if [[ $mode == --size-profile ]]; then
  out=$work/rebuilt-size
  target_dir=$work/target-size
elif [[ $mode == --v0.18.1 ]]; then
  out=$work/rebuilt-v0.18.1
  toolchain=$work/toolchain-1.99.1
  app=$work/wordcraft-v0.18.1
  translations=$work/craft-i18n-v0.18.1
  target_dir=$work/target-v0.18.1
fi
mkdir -p "$dl" "$out" "$toolchain"
work_revision=77a530b1796b7d19cfac3242502bf294751606b9
work_sha=3b5c705ac5e6ed53e2426bb0577f9e695d383b8133085b66dbf105d6e95c58e4
font_revision=b076417b5880bd4154bd22f00695b1d28c6bea83
i18n_revision=e56d26244bbac099bfd42e23fb12f78a4be418a7
i18n_sha=5f02e8f1380ab5a6ced4b61c04509d9cccfcdfe5805edcb16b23992d90769814
build_date=2026-11-25
rust_version=1.100.0
rust_date=2026-11-12
if [[ $mode == --v0.18.1 ]]; then
  work_revision=079f478bd85df7bcc567e3bafa7d7219096f9c3c
  work_sha=3195de51df8e03a491ac356c936bc04c813011b9590805d274d501a2f30b8e7d
  i18n_revision=1e515422afdda2f317af430c1f9d68a5f83935b4
  i18n_sha=f80b9e41011f55963cb3cdb06f0e613996b0593a8f6236cd7d09a52f8b10a2e6
  build_date=2026-11-11
  rust_version=1.99.1
  rust_date=2026-10-15
fi
bindgen_version=0.2.129
binaryen_version=123
target=wasm32-unknown-unknown

fetch() {
  local file=$1 sha=$2 url=$3
  if [[ ! -f $dl/$file ]]; then
    curl -fLsS --retry 3 "$url" -o "$dl/$file.tmp"
    mv "$dl/$file.tmp" "$dl/$file"
  fi
  printf '%s  %s\n' "$sha" "$dl/$file" | sha256sum --check --quiet
  printf '%s\t%s\t%s\n' "$file" "$sha" "$url" >> "$out/inputs.tsv"
}
unpack() {
  local archive=$1 dest=$2
  [[ ! -d $dest ]] || return 0
  local staging
  staging=$(mktemp -d "$work/extract.XXXXXX")
  tar --strip-components=1 -xf "$dl/$archive" -C "$staging"
  mv "$staging" "$dest"
}

install_rust() {
  local component=$1 triple=$2 sha=$3
  local archive component_dir
  archive="$component-$rust_version-$triple.tar.xz"
  fetch "$archive" "$sha" "https://static.rust-lang.org/dist/$rust_date/$archive"
  if [[ ! -f $toolchain/$component-$triple.installed ]]; then
    component_dir=$work/packages/$component-$rust_version-$triple
    mkdir -p "$work/packages"
    unpack "$archive" "$component_dir"
    bash "$component_dir/install.sh" --prefix="$toolchain" --disable-ldconfig
    touch "$toolchain/$component-$triple.installed"
  fi
}
: > "$out/inputs.tsv"
if [[ $rust_version == 1.99.1 ]]; then
  install_rust rustc x86_64-unknown-linux-gnu 2ff05ff9c08a90861e7f6e4065b40a8b87463b4576186fd613871c3e37f2091f
  install_rust cargo x86_64-unknown-linux-gnu 53f3521949404d595efb06a55c12c5658d4ed1c75566f33d3d514eaebe70bd8a
  install_rust rust-std x86_64-unknown-linux-gnu 109b074225bf5b9ea3820890876bfdf4ed161adbfaf94b2b4b5984c85ee5d958
  install_rust rust-std "$target" 5f628f857dd00a8aa3fcac2e275665d2782066a5795274ed124c5b560f46423c
else
  install_rust rustc x86_64-unknown-linux-gnu f1d0b1dec81dab6f523cd098507763487b0d4bd7fd2c87582f154128719be03b
  install_rust cargo x86_64-unknown-linux-gnu 7e29ce07d7c6e92d1826870575ba27d57fff6cb3e754aa57d99099cb88fab35d
  install_rust rust-std x86_64-unknown-linux-gnu 4591b6486594ded52ecd6135db95bf9355bbd3ca7a380888b141528bbcf9a5d4
  install_rust rust-std "$target" 19b7954d650fc0d22767eceb76b8e03d07ce0d6a9f4234f33c32a17ee8d6d7b9
fi

bindgen_archive=wasm-bindgen-$bindgen_version-x86_64-unknown-linux-musl.tar.gz
fetch "$bindgen_archive" 82d12bb940e2d4e72e0d5605387fc1b8ca179044e012b620f0ce4e7440e8320e \
  "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/$bindgen_version/$bindgen_archive"
unpack "$bindgen_archive" "$work/wasm-bindgen"
binaryen_archive=binaryen-version_$binaryen_version-x86_64-linux.tar.gz
fetch "$binaryen_archive" e959f2170af4c20c552e9de3a0253704d6a9d2766e8fdb88e4d6ac4bae9388fe \
  "https://github.com/WebAssembly/binaryen/releases/download/version_$binaryen_version/$binaryen_archive"
unpack "$binaryen_archive" "$work/binaryen"

fetch_project() {
  local name=$1 rev=$2 sha=$3 dest=$4
  local archive=$name-$rev.tar.gz
  fetch "$archive" "$sha" "https://codeload.github.com/storytold/$name/tar.gz/$rev"
  unpack "$archive" "$dest"
}
fetch_project wordcraft "$work_revision" "$work_sha" "$app"
fetch_project craft-fonts "$font_revision" 35eadfeb7e4217a933f24b73a3d190b90fed81e6c933266f092c161746c0a9eb "$work/craft-fonts"
fetch_project craft-i18n "$i18n_revision" "$i18n_sha" "$translations"

export PATH="$toolchain/bin:$work/wasm-bindgen:$work/binaryen/bin:$PATH"
export CARGO_HOME="$work/cargo-home" CARGO_TARGET_DIR="$target_dir"
export CARGO_NET_GIT_FETCH_WITH_CLI=true CARGO_INCREMENTAL=0
export WORDCRAFT_BUILD_SHA="$work_revision" WORDCRAFT_BUILD_DATE="$build_date"
export CRAFT_FONTS_DIR="$work/craft-fonts" CRAFT_FONTS_REQUIRED=1
export CRAFT_I18N_DIR="$translations" CRAFT_I18N_REQUIRED=1
if [[ $mode == --v0.18.1 ]]; then
  # The release job exports the version in addition to the Cargo workspace version.
  export WORDCRAFT_VERSION=0.18.1
fi
if [[ $mode == --size-profile ]]; then
  export CARGO_PROFILE_RELEASE_OPT_LEVEL=z CARGO_PROFILE_RELEASE_LTO=fat CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
fi

cd "$app"
test "$(cat craft-i18n.rev)" = "$i18n_revision"
grep -q "craft-fonts-ref: $font_revision" .github/workflows/release.yml
grep -q 'data-wasm-opt="z" data-weak-refs' apps/wordcraft-web/index.html
{
  rustc --version --verbose
  cargo --version
  wasm-bindgen --version
  wasm-opt --version
  sha256sum Cargo.lock
  if [[ $mode == --size-profile ]]; then
    printf 'Cargo release override: opt-level=%s lto=%s codegen-units=%s\n' \
      "$CARGO_PROFILE_RELEASE_OPT_LEVEL" "$CARGO_PROFILE_RELEASE_LTO" "$CARGO_PROFILE_RELEASE_CODEGEN_UNITS"
  fi
} > "$out/toolchain.txt"
[[ $mode != --prepare-only ]] || exit 0

# Match the workspace release profile. Keep the linker's name section for the code measurements.
if [[ $mode != --named-only ]]; then
  time cargo build --locked --release --target "$target" --package wordcraft-web --bin wordcraft-web \
    --jobs "${JOBS:-$(nproc)}" 2>&1 | tee "$out/cargo.log"
  cp "$CARGO_TARGET_DIR/$target/release/wordcraft-web.wasm" "$out/cargo.wasm"
  cargo tree --locked --target "$target" -p wordcraft-web -e normal --prefix none \
    -f '{p}  {l}' > "$out/crates.tree"
  cargo metadata --locked --filter-platform "$target" --format-version 1 > "$out/cargo-metadata.json"
fi

# Trunk 0.21.14 invokes these steps with --target=web, --weak-refs, --no-typescript and -Oz.
# Keep mangled names for attribution. The bindgen options can change the result, so also strip
# the name section from the same diagnostic module to get an exact pair.
if [[ $mode != --named-only ]]; then
  mkdir -p "$out/bindgen-release"
  time wasm-bindgen --target=web --weak-refs --no-typescript --out-dir "$out/bindgen-release" \
    --out-name wordcraft-web "$out/cargo.wasm"
  time wasm-opt -Oz "$out/bindgen-release/wordcraft-web_bg.wasm" -o "$out/wasm-opt-release.wasm"
fi
test -s "$out/cargo.wasm"
mkdir -p "$out/bindgen-named"
time wasm-bindgen --target=web --weak-refs --no-typescript --keep-debug --no-demangle --out-dir "$out/bindgen-named" \
  --out-name wordcraft-web "$out/cargo.wasm"
time wasm-opt -Oz -g "$out/bindgen-named/wordcraft-web_bg.wasm" -o "$out/wasm-opt-named.wasm"
LD_LIBRARY_PATH="$toolchain/lib" "$toolchain/lib/rustlib/x86_64-unknown-linux-gnu/bin/rust-objcopy" \
  --remove-section=name "$out/wasm-opt-named.wasm" "$out/wasm-opt-named-stripped.wasm"

(cd "$out" && sha256sum cargo.wasm bindgen-{release,named}/wordcraft-web_bg.wasm \
  wasm-opt-{release,named,named-stripped}.wasm > SHA256SUMS)
