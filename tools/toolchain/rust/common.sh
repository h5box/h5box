# Sourced by the build-*.sh scripts next to it: pinned downloads and building
# a crate for wasm32-wali-linux-musl. Expects $src, $out and $jobs.

command -v cargo >/dev/null && command -v wali-cc >/dev/null || {
  echo "run this inside the Rust toolchain image:" >&2
  echo "  H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust tools/toolchain/run.sh $0" >&2
  exit 1
}

target=wasm32-wali-linux-musl
mkdir -p "$src" "$out"
src=$(cd "$src" && pwd)
out=$(cd "$out" && pwd)
# Downloaded crates stay with the sources (run.sh's HOME is a fresh /tmp).
export CARGO_HOME="${CARGO_HOME:-$src/cargo-home}"
# Where the sources and the registry are does not show in the program (paths
# in panic messages), so the same inputs give the same bytes anywhere.
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS --remap-path-prefix=$src=/src --remap-path-prefix=$CARGO_HOME=/cargo"

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

# crate name version sha256: the package as published on crates.io (with the
# Cargo.lock it was released with), unpacked afresh into $src/name-version.
crate() {
  fetch "https://static.crates.io/crates/$1/$1-$2.crate" "$src/$1-$2.crate" "$3"
  rm -rf "${src:?}/$1-$2"
  tar -xzf "$src/$1-$2.crate" -C "$src"
}

# build dir log cargo-build-args...: std is built from source with the
# program (panic=abort, the target's default: see docs/toolchain-rust.md).
build() {
  dir=$1 log=$2
  shift 2
  start=$(date +%s)
  if ! (cd "$dir" && cargo build --target "$target" -Zbuild-std=std,panic_abort -j "$jobs" "$@") >"$log" 2>&1; then
    tail -40 "$log" >&2
    exit 1
  fi
  echo "built in $(($(date +%s) - start)) s"
}

# crates dir file cargo-tree-args...: the crates linked into the program, with
# their licences (for NOTICE).
crates() {
  dir=$1 file=$2
  shift 2
  (cd "$dir" && cargo tree -e normal --target "$target" --prefix none -f '{p}|{l}' "$@") |
    sed 's/ (\*)$//; s# (/[^)]*)|#|#; s/|/  /' | sort -u >"$file"
}
