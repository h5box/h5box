#!/bin/sh
# Builds wgpu-rs-triangle (wgpu-rs-triangle/: wgpu 30's public API, winit 0.31's Wayland backend; docs/webgpu.md
# "Rust") for h5box. Runs inside the Rust toolchain image made on h5box-toolchain:g12 (h5box-toolchain-rust:g14), after
# build-wayland.sh and build-gles.sh with the same WAYLAND_SRC: it links their static libEGL, libGLESv2,
# libwayland-client, libwayland-egl and libxkbcommon.
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:g14 tools/toolchain/run.sh sh -c 'tools/toolchain/build-wayland.sh out/wayland &&
#     tools/toolchain/build-gles.sh out/gles && tools/toolchain/rust/build-wgpu-rs.sh out/wgpu-rs'
#   node tools/prepare-wasm.mjs out/wgpu-rs/wgpu-rs-triangle.wasm demo/apps/wgpu-rs-triangle.wasm -O
#
# The crates are the lockfile's (wgpu-rs-triangle/Cargo.lock), from crates.io into $CARGO_HOME (default
# $WAYLAND_SRC/cargo-home); patch-rustix.sh and patch-wasm-linux.sh make them build for this target (their
# [patch.crates-io] turns those crates into path sources, so the build is not --locked; prepare.log shows the
# lockfile's difference). The crates load libEGL, libwayland-client, libwayland-egl and libxkbcommon with dlopen;
# here they are linked in, and static-dl.c answers those dlopen() calls from tables of their symbols (the ones the
# libraries define and their headers declare), written here. out-dir (default: out/wgpu-rs) receives
# wgpu-rs-triangle.wasm, crates.txt (the crates linked in, with their licences), build.log (cargo's)
# and prepare.log (the tables' sizes, the patches, the lockfile's difference).
set -eu

out=${1:-out/wgpu-rs}
src=${WAYLAND_SRC:-src}
jobs=${JOBS:-$(nproc)}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"

root="$src/wayland-root"
[ -f "$root/usr/lib/libEGL.a" ] && [ -f "$root/usr/lib/libxkbcommon.a" ] ||
  { echo "no libEGL or libxkbcommon in $root: run build-wayland.sh and build-gles.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }
build_dir="$src/wgpu-rs-build"
rm -rf "$build_dir"
mkdir -p "$build_dir"
cp -r "$here/wgpu-rs-triangle" "$build_dir/"
dir="$build_dir/wgpu-rs-triangle"
rm -rf "$dir/target" "$dir/.cargo"
# Outside the copy, so that a build again does not start from nothing.
export CARGO_TARGET_DIR="$src/wgpu-rs-target"
notes="$out/prepare.log"
: >"$notes"

# The tables: for each library, the symbols its archive defines (functions and data) that its headers declare.
cflags="-O2 -D_GNU_SOURCE -DWL_EGL_PLATFORM -DEGL_EGLEXT_PROTOTYPES -I$root/usr/include"
table() { # array archive pattern header...
  array=$1 archive=$2 prefix=$3
  shift 3
  for h in "$@"; do echo "#include <$h>"; done >"$build_dir/$array.c"
  # shellcheck disable=SC2086 # $cflags is a list of words
  wali-cc $cflags -E "$build_dir/$array.c" | grep -o "\b$prefix[A-Za-z0-9_]*\b" | LC_ALL=C sort -u >"$build_dir/$array.declared"
  llvm-nm --defined-only --extern-only "$archive" | awk '$2 ~ /^[TDRB]$/ { print $3 }' | grep -x "$prefix[A-Za-z0-9_]*" | LC_ALL=C sort -u |
    LC_ALL=C comm -12 - "$build_dir/$array.declared" >"$build_dir/$array.symbols"
  [ -s "$build_dir/$array.symbols" ] || { echo "build-wgpu-rs.sh: no symbols for $array in $archive" >&2; exit 1; }
  echo "static const struct static_symbol $array[] = {"
  awk '{ printf "  {\"%s\", (void *)&%s},\n", $1, $1 }' "$build_dir/$array.symbols"
  echo "};"
}
{
  echo '/* Written by tools/toolchain/rust/build-wgpu-rs.sh: the libraries linked in, for static-dl.c. */'
  for h in EGL/egl.h EGL/eglext.h GLES3/gl3.h; do echo "#include <$h>"; done
  echo '#include "static-dl.c"'
  for h in wayland-client.h wayland-egl.h xkbcommon/xkbcommon.h xkbcommon/xkbcommon-compose.h \
    sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h; do
    echo "#include <$h>"
  done
  # eglGetProcAddress gives OpenGL ES with Rust's widths (static-dl.c).
  table egl "$root/usr/lib/libEGL.a" egl EGL/egl.h EGL/eglext.h |
    sed 's/^  {"eglGetProcAddress", (void \*)&eglGetProcAddress},$/  {"eglGetProcAddress", (void *)\&static_dl_eglGetProcAddress},/'
  table wayland_client "$root/usr/lib/libwayland-client.a" wl_ wayland-client.h
  table wayland_egl "$root/usr/lib/libwayland-egl.a" wl_egl_ wayland-egl.h
  table xkbcommon "$root/usr/lib/libxkbcommon.a" xkb_ xkbcommon/xkbcommon.h xkbcommon/xkbcommon-compose.h
  # dlsym(RTLD_DEFAULT): the libc's functions rustix looks for before it makes the system call itself.
  table libc_default "$WASM_MUSL_SYSROOT/lib/libc.a" '\(memfd_create\|getrandom\|syncfs\|renameat2\|mlock2\|statx\|prlimit64\|setns\)' \
    sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h
  echo 'static const char *const egl_names[] = {"libEGL.so.1", "libEGL.so", NULL};'
  echo 'static const char *const wayland_client_names[] = {"libwayland-client.so.0", "libwayland-client.so", NULL};'
  echo 'static const char *const wayland_egl_names[] = {"libwayland-egl.so.1", "libwayland-egl.so", NULL};'
  echo 'static const char *const xkbcommon_names[] = {"libxkbcommon.so.0", "libxkbcommon.so", NULL};'
  echo '#define LIBRARY(l) {l##_names, l, sizeof l / sizeof l[0]}'
  echo 'const struct static_library static_dl_libraries[] = {LIBRARY(egl), LIBRARY(wayland_client), LIBRARY(wayland_egl), LIBRARY(xkbcommon)};'
  echo 'const size_t static_dl_count = sizeof static_dl_libraries / sizeof static_dl_libraries[0];'
  echo 'const struct static_library static_dl_default = {NULL, libc_default, sizeof libc_default / sizeof libc_default[0]};'
} >"$build_dir/static-dl-libraries.c"
grep -q '"eglGetProcAddress", (void \*)&static_dl_eglGetProcAddress' "$build_dir/static-dl-libraries.c" ||
  { echo "build-wgpu-rs.sh: eglGetProcAddress is not static-dl.c's" >&2; exit 1; }
# static-dl.c's shims are libGLESv2's functions with a GLintptr or GLsizeiptr argument, all of them.
llvm-nm --defined-only --extern-only "$root/usr/lib/libGLESv2.a" | awk '$2 == "T" && $3 ~ /^gl/ { print $3 }' | LC_ALL=C sort -u >"$build_dir/gles.defined"
grep -h 'GL_APIENTRY gl' "$root/usr/include/GLES2/gl2.h" "$root/usr/include/GLES2/gl2ext.h" "$root/usr/include/GLES3/gl3.h" |
  grep 'GLintptr\|GLsizeiptr' | sed 's/.*GL_APIENTRY \(gl[A-Za-z0-9]*\).*/\1/' | LC_ALL=C sort -u |
  LC_ALL=C comm -12 - "$build_dir/gles.defined" >"$build_dir/gles.wide"
grep -o 'SHIM(gl[A-Za-z0-9]*)' "$here/static-dl.c" | sed 's/SHIM(\(.*\))/\1/' | LC_ALL=C sort -u >"$build_dir/gles.shimmed"
cmp -s "$build_dir/gles.wide" "$build_dir/gles.shimmed" || {
  echo "build-wgpu-rs.sh: static-dl.c's shims are not libGLESv2's functions with a GLintptr or GLsizeiptr argument:" >&2
  diff "$build_dir/gles.wide" "$build_dir/gles.shimmed" >&2
  exit 1
}
# shellcheck disable=SC2086
wali-cc $cflags -Wall -Wextra -Werror -I"$here" -c "$build_dir/static-dl-libraries.c" -o "$build_dir/static-dl.o" >>"$notes" 2>&1 ||
  { tail -20 "$notes" >&2; exit 1; }
wc -l "$build_dir"/*.symbols >>"$notes"

# libloading links -ldl; wali-musl's dlopen is in its libc, as musl's, which has an empty libdl.a for that.
llvm-ar rc "$build_dir/libdl.a"
link=
for a in --wrap=dlopen --wrap=dlsym --wrap=dlclose --wrap=dlerror "$build_dir/static-dl.o" "-L$build_dir" "-L$root/usr/lib" \
  -lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon; do
  link="$link -C link-arg=$a"
done
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS$link"

cp "$dir/Cargo.lock" "$build_dir/Cargo.lock.orig"
(cd "$dir" && "$here/patch-wasm-linux.sh" && "$here/patch-rustix.sh") >>"$notes" 2>&1 || { tail -20 "$notes" >&2; exit 1; }
build "$dir" "$out/build.log" --release --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml
diff "$build_dir/Cargo.lock.orig" "$dir/Cargo.lock" >>"$notes" || true
cp "$CARGO_TARGET_DIR/$target/release/wgpu-rs-triangle.wasm" "$out/"
crates "$dir" "$out/crates.txt" --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml
ls -l "$out/wgpu-rs-triangle.wasm"
