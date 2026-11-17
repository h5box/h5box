#!/bin/sh
# Lets a Cargo project that uses rustix 1.1 (through terminal_size, which
# clap's wrap_help pulls in, tempfile and others) build for
# wasm32-wali-linux-musl. Run it inside the Rust toolchain image, in the
# project's directory, after its Cargo.lock is made:
#
#   tools/toolchain/run.sh sh -c 'tools/toolchain/rust/patch-rustix.sh && cargo build --config .cargo/wali-rustix.toml ...'
#
# It copies the project's rustix and linux-raw-sys from the registry into
# .cargo/wali-rustix/, edits them, and writes .cargo/wali-rustix.toml, a
# [patch.crates-io] section that cargo build takes with --config. The edits:
#
# - linux-raw-sys has modules only for real kernel architectures and does not
#   build for wasm32; rustix's Cargo.toml depends on it on every Linux. One
#   crate-level cfg makes it empty here.
# - rustix: its build script picks the libc backend for wasm32 by itself and
#   is told not to use linux-raw-sys with it (as --cfg rustix_no_linux_raw
#   would); ioctl numbers use the generic encoding, as on x86-64, whose ABI
#   WALI has; and the libc backend's statx defined STATX__RESERVED twice for
#   musl without linux-raw-sys (a bug in that combination, which no upstream
#   target uses).
#
# Only rustix 1.1: 1.0 and 0.38 use linux-raw-sys's types throughout the
# libc backend. `cargo update -p rustix` moves a 1.0 lockfile to 1.1.
set -eu

[ -f Cargo.lock ] || { echo "no Cargo.lock here: run cargo generate-lockfile first" >&2; exit 1; }
cargo fetch --target wasm32-wali-linux-musl >/dev/null
registry=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/index.crates.io-* | head -1)
dest=.cargo/wali-rustix
rm -rf "$dest"
mkdir -p "$dest"
echo '[patch.crates-io]' >.cargo/wali-rustix.toml

for crate in $(awk '/^name = "(rustix|linux-raw-sys)"$/ { n = $3; getline; v = $3; gsub(/"/, "", n); gsub(/"/, "", v); print n "-" v }' Cargo.lock); do
  name=${crate%-*}
  case "$crate" in
    rustix-1.1.*) ;;
    rustix-*) echo "$crate: only rustix 1.1 can be patched (try cargo update -p rustix)" >&2; exit 1 ;;
  esac
  cp -r "$registry/$crate" "$dest/"
  dir="$dest/$crate"
  case "$name" in
    linux-raw-sys)
      sed -i '1i #![cfg(not(all(target_arch = "wasm32", target_os = "linux")))]' "$dir/src/lib.rs" ;;
    rustix)
      sed -i 's/&& !cfg_no_linux_raw {/\&\& !cfg_no_linux_raw \&\& arch != "wasm32" {/' "$dir/build.rs"
      sed -i 's/^    target_arch = "x86_64",$/    target_arch = "x86_64",\n    target_arch = "wasm32",/' "$dir/src/ioctl/linux.rs"
      sed -i '/^    #\[cfg(target_env = "musl")\]$/{N;s/^    #\[cfg(target_env = "musl")\]\n\(    const STATX__RESERVED: u32 = linux_raw_sys\)/    #[cfg(all(linux_raw_dep, target_env = "musl"))]\n\1/}' \
        "$dir/src/backend/libc/fs/syscalls.rs"
      grep -q 'arch != "wasm32"' "$dir/build.rs" && grep -q 'target_arch = "wasm32"' "$dir/src/ioctl/linux.rs" &&
        grep -q 'all(linux_raw_dep, target_env = "musl")' "$dir/src/backend/libc/fs/syscalls.rs" ||
        { echo "$crate: an edit did not apply" >&2; exit 1; } ;;
  esac
  echo "$name = { path = \"$PWD/$dir\" }" >>.cargo/wali-rustix.toml
done
cat .cargo/wali-rustix.toml
