#!/bin/sh
# Lets a Cargo project that uses rustix 1.1 or 0.38 (through terminal_size,
# tempfile, Wayland crates and others) build for
# wasm32-wali-linux-musl. Run it inside the Rust toolchain image, in the
# project's directory, after its Cargo.lock is made:
#
#   tools/toolchain/run.sh sh -c 'tools/toolchain/rust/patch-rustix.sh && cargo build --config .cargo/wali-rustix.toml ...'
#
# It copies the project's rustix and linux-raw-sys from the registry into
# .cargo/wali-rustix/, edits them, and writes .cargo/wali-rustix.toml, a
# [patch.crates-io] section that cargo build takes with --config. The edits:
#
# - For 1.1, linux-raw-sys has no wasm32 module, so a crate-level cfg makes
#   it empty on WALI. Rustix's build script picks the libc backend and
#   is told not to use linux-raw-sys with it (as --cfg rustix_no_linux_raw
#   would); ioctl numbers use the generic encoding, as on x86-64, whose ABI
#   WALI has; and the libc backend's statx defined STATX__RESERVED twice for
#   musl without linux-raw-sys (a bug in that combination, which no upstream
#   target uses).
# - For 0.38, the libc backend still uses linux-raw-sys's types. Give 0.4
#   a WALI module based on the x86-64 UAPI (64-bit long, 32-bit pointers)
#   and teach rustix the corresponding ioctl, epoll and syscall ABI.
# - With --wali-epoll, also correct the layout of epoll events in rustix 1.1.
# - With --vendor DIR, edit versioned copies made by cargo vendor instead
#   of copying them again. Cargo's source replacement keeps the lock sources.
set -eu

wali_epoll=false
case "${1-}" in
  --wali-epoll) wali_epoll=true; shift ;;
esac
vendor=
if [ "$#" -eq 2 ] && [ "$1" = --vendor ]; then
  vendor=$2
  shift 2
fi
if [ "$#" -ne 0 ]; then
  echo "usage: $0 [--wali-epoll] [--vendor DIR]" >&2
  exit 2
fi

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
patch_raw_04() {
  raw_src=$1/src
  raw_lib=$raw_src/lib.rs
  # The no_std aliases infer long from the pointer width on native Linux.
  sed -i \
    -e 's/^    #\[cfg(target_pointer_width = "32")\]$/    #[cfg(all(target_pointer_width = "32", not(all(target_arch = "wasm32", target_os = "linux"))))]/' \
    -e 's/^    #\[cfg(target_pointer_width = "64")\]$/    #[cfg(any(target_pointer_width = "64", all(target_arch = "wasm32", target_os = "linux")))]/' \
    "$raw_lib"
  grep -q 'any(target_pointer_width = "64", all(target_arch = "wasm32", target_os = "linux"))' "$raw_lib"

  # Share the generated x86-64 constants. Use a separate copy of the bindings
  # that contain layouts affected by WALI's narrower pointers.
  mkdir "$raw_src/wasm32_wali"
  cp "$raw_src/x86_64/general.rs" "$raw_src/x86_64/net.rs" "$raw_src/wasm32_wali/"
  patch --batch --forward --fuzz=0 -d "$1" -p1 <"$here/patches/linux-raw-sys-0.4-wali.patch"
  awk '
    /^#\[cfg\(feature = / { feature = $0 }
    /^#\[path = "x86_64\// {
      print feature
      print "#[cfg(all(target_arch = \"wasm32\", target_os = \"linux\"))]"
      if ($0 ~ /\/(general|net)\.rs"/) sub(/x86_64\//, "wasm32_wali/")
      print
      if (getline <= 0 || !/^pub mod /) exit 1
      print
    }
  ' "$raw_lib" >"$raw_src/wali-modules.inc"
  grep -q '^pub mod general;$' "$raw_src/wali-modules.inc"
  grep -q '^pub mod net;$' "$raw_src/wali-modules.inc"
  cat "$raw_src/wali-modules.inc" >>"$raw_lib"
  rm "$raw_src/wali-modules.inc"
}

[ -f Cargo.lock ] || { echo "no Cargo.lock here: run cargo generate-lockfile first" >&2; exit 1; }
if [ -n "$vendor" ]; then
  dest=$vendor
else
  cargo fetch --target wasm32-wali-linux-musl >/dev/null
  registry=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/index.crates.io-* | head -1)
  dest=.cargo/wali-rustix
  rm -rf "$dest"
  mkdir -p "$dest"
  echo '[patch.crates-io]' >.cargo/wali-rustix.toml
fi

for crate in $(awk '/^name = "(rustix|linux-raw-sys)"$/ { n = $3; getline; v = $3; gsub(/"/, "", n); gsub(/"/, "", v); print n "-" v }' Cargo.lock); do
  name=${crate%-*}
  case "$crate" in
    rustix-0.38.*|rustix-1.1.*) ;;
    rustix-*) echo "$crate: patch supports rustix 0.38 and 1.1" >&2; exit 1 ;;
  esac
  [ -n "$vendor" ] || cp -r "$registry/$crate" "$dest/"
  dir="$dest/$crate"
  case "$crate" in
    linux-raw-sys-0.4.*)
      patch_raw_04 "$dir" ;;
    linux-raw-sys-*)
      sed -i '1i #![cfg(not(all(target_arch = "wasm32", target_os = "linux")))]' "$dir/src/lib.rs" ;;
    rustix-0.38.*)
      patch --batch --forward --fuzz=0 -d "$dir" -p1 <"$here/patches/rustix-0.38-wali.patch" ;;
    rustix-1.1.*)
      sed -i 's/&& !cfg_no_linux_raw {/\&\& !cfg_no_linux_raw \&\& arch != "wasm32" {/' "$dir/build.rs"
      sed -i 's/^    target_arch = "x86_64",$/    target_arch = "x86_64",\n    target_arch = "wasm32",/' "$dir/src/ioctl/linux.rs"
      sed -i '/^    #\[cfg(target_env = "musl")\]$/{N;s/^    #\[cfg(target_env = "musl")\]\n\(    const STATX__RESERVED: u32 = linux_raw_sys\)/    #[cfg(all(linux_raw_dep, target_env = "musl"))]\n\1/}' \
        "$dir/src/backend/libc/fs/syscalls.rs"
      grep -q 'arch != "wasm32"' "$dir/build.rs" && grep -q 'target_arch = "wasm32"' "$dir/src/ioctl/linux.rs" &&
        grep -q 'all(linux_raw_dep, target_env = "musl")' "$dir/src/backend/libc/fs/syscalls.rs" ||
        { echo "$crate: an edit did not apply" >&2; exit 1; }
      if "$wali_epoll"; then
        patch --batch --forward --fuzz=0 -d "$dir" -p1 <"$here/patches/rustix-1.1-wali-epoll.patch"
      fi ;;
  esac
  if [ -n "$vendor" ]; then
    "$here/patch-craft-platform.sh" --clear-checksum "$dir"
    continue
  fi
  case "$crate" in
    rustix-0.38.*|linux-raw-sys-0.4.*)
      printf '"%s" = { package = "%s", path = "%s/%s" }\n' "$crate" "$name" "$PWD" "$dir" ;;
    *) echo "$name = { path = \"$PWD/$dir\" }" ;;
  esac >>.cargo/wali-rustix.toml
done
[ -n "$vendor" ] || cat .cargo/wali-rustix.toml
