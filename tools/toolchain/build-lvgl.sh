#!/bin/sh
# Builds lvgl-demo, LVGL's widgets demo on its own Wayland driver, for h5box's display (docs/display.md), static.
# Runs inside the toolchain image, g2 or later, after build-wayland.sh with the same $WAYLAND_SRC: it links that
# script's libwayland-client, -cursor and libxkbcommon, and runs its wayland-scanner on the wayland-protocols release it
# fetched.
#
#   tools/toolchain/run.sh tools/toolchain/build-wayland.sh out/wayland
#   tools/toolchain/run.sh tools/toolchain/build-lvgl.sh [out-dir]
#   node tools/prepare-wasm.mjs out/lvgl/lvgl-demo.wasm demo/apps/lvgl-demo.wasm -O
#
# LVGL 9.6.0 (MIT) with tools/toolchain/lvgl/lv_conf.h: software rendering into wl_shm buffers (its SHM backend),
# xdg-shell windows, the keyboard through libxkbcommon, the pointer and its wheel; the C library's malloc, string and
# printf functions (not LVGL's own: TLSF and its printf are not built in); the widgets the demo uses and no others; no
# image decoder, file system, vector graphics or third-party library of LVGL's. Fonts are LVGL's built-in bitmap fonts:
# by default UNSCII 16 (public domain) alone; with LVGL_FONTS=montserrat, Montserrat 12 to 24 with LVGL's symbols (the
# glyphs are Montserrat's and Font Awesome 5 Free's, both under the SIL Open Font License 1.1, which LVGL's notice
# does not say). One patch: patches/lvgl-wayland-memfd.patch (the box's C library has no shm_open, by design).
#
# The program is tools/toolchain/lvgl/lvgl-demo.c (h5box's). Protocol code for xdg-shell and xdg-output comes from
# wayland-protocols 1.45 (MIT). out-dir (default: out/lvgl) receives lvgl-demo.wasm, licenses/ (LVGL's LICENCE.txt),
# versions.txt (components, versions, licences, sources, sha256, sizes) and the build log. lvgl-demo neither forks nor
# calls setjmp: prepare-wasm only adds the signal checks. Sources are downloaded and checked into $WAYLAND_SRC (default:
# src/); LVGL_VERSION and LVGL_SHA256 select another release.
set -eu

lvgl_version=${LVGL_VERSION:-9.6.0}
lvgl_sha256=${LVGL_SHA256:-b20ee3acc1bba13c62d854f9ebd62e4c51e0b443b1e0225892e86442defa84df}
protocols_version=${WAYLAND_PROTOCOLS_VERSION:-1.45}
fonts=${LVGL_FONTS:-unscii}
out=${1:-out/lvgl}
src=${WAYLAND_SRC:-src}
jobs=$(nproc)
here=$(cd "$(dirname "$0")" && pwd)

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
[ -f "$src/wayland-root/usr/lib/libwayland-client.a" ] && [ -x "$src/wayland-native/bin/wayland-scanner" ] &&
  [ -f "$src/wayland-protocols-$protocols_version.tar.xz" ] ||
  { echo "no Wayland client libraries in $src: run build-wayland.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }
case $fonts in
  unscii) font_flags= ;;
  montserrat) font_flags=-DH5BOX_LVGL_MONTSERRAT ;;
  *) echo "LVGL_FONTS is unscii or montserrat, not $fonts" >&2; exit 1 ;;
esac

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
fetch "https://github.com/lvgl/lvgl/archive/refs/tags/v$lvgl_version.tar.gz" "$src/lvgl-$lvgl_version.tar.gz" "$lvgl_sha256"

start=$(date +%s)
build="$src/lvgl-build"
rm -rf "$build"
mkdir -p "$build/lvgl" "$build/protocols" "$build/obj"
log="$out/build.log"
: >"$log"
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-lvgl.sh: failed, see $log" >&2; exit 1; }
}
root="$src/wayland-root"
host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"
scanner="$src/wayland-native/bin/wayland-scanner"

# LVGL's sources, the demos and the library alone (the archive also has its documentation, tests and examples).
tar -xzf "$src/lvgl-$lvgl_version.tar.gz" -C "$build/lvgl" --strip-components=1 --no-same-owner \
  "lvgl-$lvgl_version/src" "lvgl-$lvgl_version/include" "lvgl-$lvgl_version/demos" "lvgl-$lvgl_version/lvgl.h" \
  "lvgl-$lvgl_version/lvgl_private.h" "lvgl-$lvgl_version/lv_version.h" "lvgl-$lvgl_version/LICENCE.txt"
for p in "$here"/patches/lvgl-*.patch; do patch -s -p1 -d "$build/lvgl" <"$p"; done

# The protocol code LVGL's Wayland driver includes by these names (its CMake files make them so).
tar -xJf "$src/wayland-protocols-$protocols_version.tar.xz" -C "$build/protocols" --strip-components=1 --no-same-owner
xdg="$build/protocols/stable/xdg-shell/xdg-shell.xml"
xdg_output="$build/protocols/unstable/xdg-output/xdg-output-unstable-v1.xml"
step protocols "$scanner" client-header "$xdg" "$build/wayland_xdg_shell.h"
step protocols "$scanner" private-code "$xdg" "$build/wayland_xdg_shell.c"
step protocols "$scanner" client-header "$xdg_output" "$build/wayland_xdg_output.h"
step protocols "$scanner" private-code "$xdg_output" "$build/wayland_xdg_output.c"

# Every source of the library and the widgets demo: what lv_conf.h leaves out compiles to nothing.
# shellcheck disable=SC2046 # pkg-config's flags are words
cflags="-O2 -D_GNU_SOURCE -DLV_CONF_INCLUDE_SIMPLE $font_flags -I$here/lvgl -I$build/lvgl -I$build $($host pkg-config --cflags wayland-client wayland-cursor xkbcommon)"
(cd "$build/lvgl" && find src demos/lv_demos.c demos/widgets -name '*.c' | LC_ALL=C sort) >"$build/sources"
compile() { # list of sources, relative to $build/lvgl
  # shellcheck disable=SC2086 # $cflags is a list of words
  xargs -P "$jobs" -I{} sh -c 'mkdir -p "$(dirname "$2/{}")" && wali-cc $1 -c "$3/{}" -o "$2/{}.o"' sh "$cflags" "$build/obj" "$build/lvgl" <"$1"
}
step LVGL compile "$build/sources"
step LVGL sh -c "cd '$build/obj' && find . -name '*.o' | LC_ALL=C sort | xargs llvm-ar rcs '$build/liblvgl.a'"

# The program.
# shellcheck disable=SC2086,SC2046
step lvgl-demo wali-cc $cflags -o "$out/lvgl-demo.wasm" "$here/lvgl/lvgl-demo.c" "$build/wayland_xdg_shell.c" "$build/wayland_xdg_output.c" \
  "$build/liblvgl.a" $($host pkg-config --libs --static wayland-client wayland-cursor xkbcommon)
rm -rf "$out/licenses"
mkdir -p "$out/licenses"
cp "$build/lvgl/LICENCE.txt" "$out/licenses/lvgl.LICENCE.txt"

{
  echo "LVGL $lvgl_version MIT https://github.com/lvgl/lvgl $lvgl_sha256 (fonts: $fonts)"
  echo "wayland-protocols $protocols_version MIT https://gitlab.freedesktop.org/wayland/wayland-protocols"
  echo
  for f in "$build/liblvgl.a" "$out/lvgl-demo.wasm"; do echo "$(wc -c <"$f") $(basename "$f")"; done
} >"$out/versions.txt"
echo "LVGL $lvgl_version (fonts: $fonts): $out/lvgl-demo.wasm ($(wc -c <"$out/lvgl-demo.wasm") bytes), $(($(date +%s) - start)) s"
