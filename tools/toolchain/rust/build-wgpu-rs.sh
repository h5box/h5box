#!/bin/sh
# Builds the Rust programs that draw or compute with wgpu 30's public API (docs/webgpu.md "Rust：wgpu") for h5box:
#
#   wgpu-rs-triangle.wasm         wgpu-rs-triangle/, wgpu's GL backend (EGL on h5box's WebGL 2)
#   wgpu-rs-triangle-webgpu.wasm  the same on h5box's WebGPU alone (h5box-wgpu/: wgpu's custom backend through
#                                 libwebgpu; no wgpu-core, naga or wgpu-hal)
#   wgpu-rs-triangle-both.wasm    WebGPU first, GL when WebGPU gives no adapter
#   wgpu-rs-compute.wasm          wgpu-rs-compute/, compute on h5box's WebGPU alone
#
# Runs inside the Rust toolchain image made on h5box-toolchain:g12 (h5box-toolchain-rust:g14), after build-wayland.sh,
# build-gles.sh and build-webgpu.sh with the same WAYLAND_SRC: it links their static libEGL, libGLESv2, libwebgpu,
# libwayland-client, libwayland-egl and libxkbcommon. PROGRAMS (default: all four) names the ones to build.
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:g14 tools/toolchain/run.sh sh -c 'tools/toolchain/build-wayland.sh out/wayland &&
#     tools/toolchain/build-gles.sh out/gles && tools/toolchain/build-webgpu.sh out/webgpu &&
#     tools/toolchain/rust/build-wgpu-rs.sh out/wgpu-rs'
#   node tools/prepare-wasm.mjs out/wgpu-rs/wgpu-rs-triangle.wasm demo/apps/wgpu-rs-triangle.wasm -O
#
# The crates are the lockfiles' (wgpu-rs-triangle/Cargo.lock, wgpu-rs-compute/Cargo.lock), from crates.io into
# $CARGO_HOME (default $WAYLAND_SRC/cargo-home); patch-rustix.sh and patch-wasm-linux.sh make them build for this
# target (their [patch.crates-io] turns those crates into path sources, so the build is not --locked; prepare.log
# shows the lockfile's difference). A program on WebGPU alone has wgpu patched with --webgpu-only, so a project is
# copied once per patch: $WAYLAND_SRC/wgpu-rs-build/<program>/, cargo's output in $WAYLAND_SRC/wgpu-rs-target/<program>/
# (incremental next time). The crates load libEGL, libwayland-client, libwayland-egl and libxkbcommon with dlopen;
# here they are linked in, and static-dl.c answers those dlopen() calls from tables of their symbols (the ones the
# libraries define and their headers declare), written here for each program's libraries. out-dir (default:
# out/wgpu-rs) receives <program>.wasm, <program>.crates.txt (the crates linked in, with their licences), build.log
# (cargo's, each program's after the other) and prepare.log (the tables' sizes, the patches, the lockfiles' difference).
set -eu

out=${1:-out/wgpu-rs}
src=${WAYLAND_SRC:-src}
jobs=${JOBS:-$(nproc)}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/common.sh"

root="$src/wayland-root"
[ -f "$root/usr/lib/libEGL.a" ] && [ -f "$root/usr/lib/libxkbcommon.a" ] && [ -f "$root/usr/lib/libwebgpu.a" ] ||
  { echo "no libEGL, libwebgpu or libxkbcommon in $root: run build-wayland.sh, build-gles.sh and build-webgpu.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }
notes="$out/prepare.log"
: >"$notes"
: >"$out/build.log"
rust_flags=$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS
cflags="-O2 -D_GNU_SOURCE -DWL_EGL_PLATFORM -DEGL_EGLEXT_PROTOTYPES -I$root/usr/include"

# table dir array archive pattern header...: for a library, the symbols its archive defines (functions and data)
# that its headers declare.
table() {
  dir=$1 array=$2 archive=$3 prefix=$4
  shift 4
  for h in "$@"; do echo "#include <$h>"; done >"$dir/$array.c"
  # shellcheck disable=SC2086 # $cflags is a list of words
  wali-cc $cflags -E "$dir/$array.c" | grep -o "\b$prefix[A-Za-z0-9_]*\b" | LC_ALL=C sort -u >"$dir/$array.declared"
  llvm-nm --defined-only --extern-only "$archive" | awk '$2 ~ /^[TDRB]$/ { print $3 }' | grep -x "$prefix[A-Za-z0-9_]*" | LC_ALL=C sort -u |
    LC_ALL=C comm -12 - "$dir/$array.declared" >"$dir/$array.symbols"
  [ -s "$dir/$array.symbols" ] || { echo "build-wgpu-rs.sh: no symbols for $array in $archive" >&2; exit 1; }
  echo "static const struct static_symbol $array[] = {"
  awk '{ printf "  {\"%s\", (void *)&%s},\n", $1, $1 }' "$dir/$array.symbols"
  echo "};"
}

# static_dl dir library...: dir/static-dl.o, the tables of the libraries (egl, wayland_client, wayland_egl,
# xkbcommon) and of the libc's functions rustix looks for with dlsym(RTLD_DEFAULT).
static_dl() {
  dir=$1
  shift
  gl=
  case " $* " in *" egl "*) gl=1 ;; esac
  {
    echo '/* Written by tools/toolchain/rust/build-wgpu-rs.sh: the libraries linked in, for static-dl.c. */'
    # With EGL: eglGetProcAddress gives OpenGL ES with Rust's widths (static-dl.c).
    [ -z "$gl" ] || for h in EGL/egl.h EGL/eglext.h GLES3/gl3.h; do echo "#include <$h>"; done
    echo '#include "static-dl.c"'
    for h in wayland-client.h wayland-egl.h xkbcommon/xkbcommon.h xkbcommon/xkbcommon-compose.h \
      sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h; do
      echo "#include <$h>"
    done
    for l in "$@"; do
      case $l in
        egl) table "$dir" egl "$root/usr/lib/libEGL.a" egl EGL/egl.h EGL/eglext.h |
          sed 's/^  {"eglGetProcAddress", (void \*)&eglGetProcAddress},$/  {"eglGetProcAddress", (void *)\&static_dl_eglGetProcAddress},/' ;;
        wayland_client) table "$dir" wayland_client "$root/usr/lib/libwayland-client.a" wl_ wayland-client.h ;;
        wayland_egl) table "$dir" wayland_egl "$root/usr/lib/libwayland-egl.a" wl_egl_ wayland-egl.h ;;
        xkbcommon) table "$dir" xkbcommon "$root/usr/lib/libxkbcommon.a" xkb_ xkbcommon/xkbcommon.h xkbcommon/xkbcommon-compose.h ;;
      esac
    done
    table "$dir" libc_default "$WASM_MUSL_SYSROOT/lib/libc.a" '\(memfd_create\|getrandom\|syncfs\|renameat2\|mlock2\|statx\|prlimit64\|setns\)' \
      sys/mman.h sys/random.h unistd.h stdio.h sys/resource.h sched.h sys/stat.h
    for l in "$@"; do
      case $l in
        egl) echo 'static const char *const egl_names[] = {"libEGL.so.1", "libEGL.so", NULL};' ;;
        wayland_client) echo 'static const char *const wayland_client_names[] = {"libwayland-client.so.0", "libwayland-client.so", NULL};' ;;
        wayland_egl) echo 'static const char *const wayland_egl_names[] = {"libwayland-egl.so.1", "libwayland-egl.so", NULL};' ;;
        xkbcommon) echo 'static const char *const xkbcommon_names[] = {"libxkbcommon.so.0", "libxkbcommon.so", NULL};' ;;
      esac
    done
    echo '#define LIBRARY(l) {l##_names, l, sizeof l / sizeof l[0]}'
    # None (a program that loads no library): one entry that is not counted.
    printf 'const struct static_library static_dl_libraries[%s] = {' "$(($# > 0 ? $# : 1))"
    sep=
    for l in "$@"; do printf '%sLIBRARY(%s)' "$sep" "$l"; sep=', '; done
    echo '};'
    echo "const size_t static_dl_count = $#;"
    echo 'const struct static_library static_dl_default = {NULL, libc_default, sizeof libc_default / sizeof libc_default[0]};'
  } >"$dir/static-dl-libraries.c"
  if [ -n "$gl" ]; then
    grep -q '"eglGetProcAddress", (void \*)&static_dl_eglGetProcAddress' "$dir/static-dl-libraries.c" ||
      { echo "build-wgpu-rs.sh: eglGetProcAddress is not static-dl.c's" >&2; exit 1; }
    # static-dl.c's shims are libGLESv2's functions with a GLintptr or GLsizeiptr argument, all of them.
    llvm-nm --defined-only --extern-only "$root/usr/lib/libGLESv2.a" | awk '$2 == "T" && $3 ~ /^gl/ { print $3 }' | LC_ALL=C sort -u >"$dir/gles.defined"
    grep -h 'GL_APIENTRY gl' "$root/usr/include/GLES2/gl2.h" "$root/usr/include/GLES2/gl2ext.h" "$root/usr/include/GLES3/gl3.h" |
      grep 'GLintptr\|GLsizeiptr' | sed 's/.*GL_APIENTRY \(gl[A-Za-z0-9]*\).*/\1/' | LC_ALL=C sort -u |
      LC_ALL=C comm -12 - "$dir/gles.defined" >"$dir/gles.wide"
    grep -o 'SHIM(gl[A-Za-z0-9]*)' "$here/static-dl.c" | sed 's/SHIM(\(.*\))/\1/' | LC_ALL=C sort -u >"$dir/gles.shimmed"
    cmp -s "$dir/gles.wide" "$dir/gles.shimmed" || {
      echo "build-wgpu-rs.sh: static-dl.c's shims are not libGLESv2's functions with a GLintptr or GLsizeiptr argument:" >&2
      diff "$dir/gles.wide" "$dir/gles.shimmed" >&2
      exit 1
    }
  fi
  # shellcheck disable=SC2086
  wali-cc $cflags -Wall -Wextra -Werror -I"$here" -c "$dir/static-dl-libraries.c" -o "$dir/static-dl.o" >>"$notes" 2>&1 ||
    { tail -20 "$notes" >&2; exit 1; }
  wc -l "$dir"/*.symbols >>"$notes"
}

# program name project patch-option cargo-features "dlopen'd libraries" "-l libraries": builds name.wasm from the
# project (wgpu-rs-triangle or wgpu-rs-compute), wgpu patched with patch-option (--webgpu-only or nothing).
program() {
  name=$1 project=$2 patch=$3 features=$4 dl=$5 libs=$6
  case " ${PROGRAMS:-wgpu-rs-triangle wgpu-rs-triangle-webgpu wgpu-rs-triangle-both wgpu-rs-compute} " in
    *" $name "*) ;;
    *) return 0 ;;
  esac
  echo "== $name" >>"$notes"
  build_dir="$src/wgpu-rs-build/$name"
  rm -rf "$build_dir"
  mkdir -p "$build_dir"
  cp -r "$here/$project" "$here/h5box-wgpu" "$build_dir/"
  proj="$build_dir/$project"
  rm -rf "$proj/target" "$proj/.cargo"
  # Outside the copy, so that a build again does not start from nothing.
  export CARGO_TARGET_DIR="$src/wgpu-rs-target/$name"
  # shellcheck disable=SC2086 # $dl is a list of words
  static_dl "$build_dir" $dl
  # libloading links -ldl; wali-musl's dlopen is in its libc, as musl's, which has an empty libdl.a for that.
  llvm-ar rc "$build_dir/libdl.a"
  link=
  for a in --wrap=dlopen --wrap=dlsym --wrap=dlclose --wrap=dlerror "$build_dir/static-dl.o" "-L$build_dir" "-L$root/usr/lib" $libs; do
    link="$link -C link-arg=$a"
  done
  export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$rust_flags$link"
  cp "$proj/Cargo.lock" "$build_dir/Cargo.lock.orig"
  # shellcheck disable=SC2086 # $patch is one word or none
  (cd "$proj" && "$here/patch-wasm-linux.sh" $patch && "$here/patch-rustix.sh") >>"$notes" 2>&1 || { tail -20 "$notes" >&2; exit 1; }
  echo "== $name" >>"$out/build.log"
  build "$proj" "$build_dir/build.log" --release --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml \
    --no-default-features --features "$features"
  cat "$build_dir/build.log" >>"$out/build.log"
  diff "$build_dir/Cargo.lock.orig" "$proj/Cargo.lock" >>"$notes" || true
  cp "$CARGO_TARGET_DIR/$target/release/$project.wasm" "$out/$name.wasm"
  crates "$proj" "$out/$name.crates.txt" --config .cargo/wali-rustix.toml --config .cargo/wali-wasm.toml \
    --no-default-features --features "$features"
  # On WebGPU alone: none of wgpu's own backends.
  if [ "$patch" = --webgpu-only ] && grep -q '^\(wgpu-core\|wgpu-hal\|naga\) ' "$out/$name.crates.txt"; then
    echo "build-wgpu-rs.sh: $name links wgpu-core, wgpu-hal or naga" >&2
    exit 1
  fi
  ls -l "$out/$name.wasm"
}

gl_libs='-lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon'
program wgpu-rs-triangle wgpu-rs-triangle '' gles 'egl wayland_client wayland_egl xkbcommon' "$gl_libs"
program wgpu-rs-triangle-webgpu wgpu-rs-triangle --webgpu-only webgpu 'wayland_client xkbcommon' '-lwebgpu -lwayland-client -lxkbcommon'
program wgpu-rs-triangle-both wgpu-rs-triangle '' 'webgpu gles' 'egl wayland_client wayland_egl xkbcommon' "-lwebgpu $gl_libs"
# libwebgpu's surfaces are on Wayland (h5box-wgpu makes them when asked): its client library, no dlopen.
program wgpu-rs-compute wgpu-rs-compute --webgpu-only '' '' '-lwebgpu -lwayland-client'
