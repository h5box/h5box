#!/bin/sh
# Builds portal-demo for the box: libdbus 1.14.10 (the client library only) with wali-cc, linked into the program
# and answered to rfd's dlopen("libdbus-1.so.3") by static-dl.c; the wasm32 conditions of rfd and of zbus's executor
# crates made to leave Linux out (patch-wasm-linux.sh) and rustix's epoll layout (patch-rustix.sh), as the egui and
# wgpu builds do. Runs inside the Rust toolchain image, from the repository's root:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:sc1 tools/toolchain/run.sh prototypes/portal-chooser/build-box.sh out
#   node tools/prepare-wasm.mjs out/portal-demo.wasm out/portal-demo.prepared.wasm -O
#
# out (default out/portal-demo) receives portal-demo.wasm, the build's notes and its work directory (sources,
# crates). Nothing here goes into the repository.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
rust=$(cd "$here/../../tools/toolchain/rust" && pwd)
mkdir -p "${1:-out/portal-demo}"
out=$(cd "${1:-out/portal-demo}" && pwd)
work=$out/work
root=$work/root
notes=$out/notes.txt
jobs=${JOBS:-4}
mkdir -p "$work" "$root/usr/lib" "$root/usr/include/dbus-1.0/dbus"
: >"$notes"
export CARGO_HOME=$work/cargo-home

# libdbus: configure wants expat for the daemon only; empty flags skip its pkg-config check.
version=1.14.10
sha256=ba1f21d2bd9d339da2d4aa8780c09df32fea87998b73da24f49ab9df1e36a50f
tarball=$work/dbus-$version.tar.xz
[ -f "$tarball" ] || curl -fsSL -o "$tarball" "https://dbus.freedesktop.org/releases/dbus/dbus-$version.tar.xz"
echo "$sha256  $tarball" | sha256sum -c --quiet -
if [ ! -f "$root/usr/lib/libdbus-1.a" ]; then
  rm -rf "$work/dbus-$version"
  tar -xJf "$tarball" -C "$work"
  (
    cd "$work/dbus-$version"
    EXPAT_CFLAGS=' ' EXPAT_LIBS=' ' wali-configure ./configure --prefix=/usr --disable-shared --enable-static \
      --disable-tests --disable-xml-docs --disable-doxygen-docs --disable-ducktype-docs --disable-systemd \
      --disable-selinux --disable-apparmor --disable-libaudit --disable-inotify --disable-epoll \
      --disable-x11-autolaunch --without-x --disable-launchd --disable-user-session --disable-modular-tests
    make -C dbus -j"$jobs" libdbus-1.la
  ) >>"$notes" 2>&1 || { tail -30 "$notes" >&2; exit 1; }
  cp "$work/dbus-$version/dbus/.libs/libdbus-1.a" "$root/usr/lib/"
  # The headers dbus/Makefile.am installs (dbusinclude_HEADERS, nodist_dbusarchinclude_HEADERS).
  for h in dbus dbus-address dbus-bus dbus-connection dbus-errors dbus-macros dbus-memory dbus-message dbus-misc \
    dbus-pending-call dbus-protocol dbus-server dbus-shared dbus-signature dbus-syntax dbus-threads dbus-types dbus-arch-deps; do
    cp "$work/dbus-$version/dbus/$h.h" "$root/usr/include/dbus-1.0/dbus/"
  done
fi

# The static-dl table: libdbus's functions, and the libc's ones rustix looks up (as static-dl.sh writes it).
here_saved=$here
here=$rust
. "$rust/static-dl.sh"
here=$here_saved
sd_cflags="$cflags -I$root/usr/include/dbus-1.0"
{
  echo '#include "static-dl.c"'
  for h in dbus/dbus.h sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h; do echo "#include <$h>"; done
  table "$work" dbus "$root/usr/lib/libdbus-1.a" dbus_ dbus/dbus.h
  table "$work" libc_default "$WASM_MUSL_SYSROOT/lib/libc.a" '\(memfd_create\|getrandom\|syncfs\|renameat2\|mlock2\|statx\|prlimit64\|setns\)' \
    sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h
  echo 'static const char *const dbus_names[] = {"libdbus-1.so.3", "libdbus-1.so", NULL};'
  echo 'const struct static_library static_dl_libraries[1] = {{dbus_names, dbus, sizeof dbus / sizeof dbus[0]}};'
  echo 'const size_t static_dl_count = 1;'
  echo 'const struct static_library static_dl_default = {NULL, libc_default, sizeof libc_default / sizeof libc_default[0]};'
} >"$work/static-dl-libraries.c"
# shellcheck disable=SC2086
wali-cc $sd_cflags -Wall -Wextra -Werror -Wno-deprecated-declarations -I"$rust" -c "$work/static-dl-libraries.c" -o "$work/static-dl.o" >>"$notes" 2>&1 ||
  { tail -20 "$notes" >&2; exit 1; }
echo "libdbus functions in the table: $(wc -l <"$work/dbus.symbols")" >>"$notes"
static_dl_link "$work" -ldbus-1

# The program: a copy of demo/ (its lock is made here), rfd's and rustix's edits, then cargo.
rm -rf "$work/demo"
mkdir -p "$work/demo"
cp -r "$here/demo/Cargo.toml" "$here/demo/src" "$work/demo/"
cd "$work/demo"
{
  cargo generate-lockfile
  # The crates whose wasm32 conditions mean a web page (rfd's web backend; blocking's thread pool, the blocking waits
  # of event-listener, async-lock and the channels, which zbus's blocking API needs; fastrand's seed).
  "$rust/patch-wasm-linux.sh" rfd blocking event-listener event-listener-strategy async-lock async-channel async-broadcast \
    async-executor concurrent-queue fastrand
  "$rust/patch-rustix.sh"
  CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS --remap-path-prefix=$work=/work" \
    cargo build --release --target wasm32-wali-linux-musl -Zbuild-std=std,panic_abort -j"$jobs" \
    --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml
} >>"$notes" 2>&1 || { tail -40 "$notes" >&2; exit 1; }
cp target/wasm32-wali-linux-musl/release/portal-demo.wasm "$out/portal-demo.wasm"
cp Cargo.lock "$out/Cargo.lock"
echo "portal-demo: $out/portal-demo.wasm ($(wc -c <"$out/portal-demo.wasm") bytes)"
