#!/bin/sh
# Builds raylib-demo (tools/toolchain/raylib/raylib-demo.c, docs/gui.md OpenGL ES → WebGL 2 桥与命令环): raylib 6.2 on its GLFW platform with
# GLFW's Wayland backend, OpenGL ES 3.0 through h5box's EGL and GLES. Runs inside the toolchain image, g5 or later,
# after build-wayland.sh and build-gles.sh with the same $WAYLAND_SRC (their root has libwayland-client, -cursor,
# -egl, libxkbcommon, libEGL and libGLESv2, and wayland-scanner).
#
#   tools/toolchain/run.sh tools/toolchain/build-raylib.sh [out-dir]
#   node tools/prepare-wasm.mjs out/raylib/raylib-demo.wasm demo/apps/raylib-demo.wasm -O
#
# GLFW's Wayland backend loads its libraries by name (dlopen): tools/toolchain/raylib/glfw-modules.c gives it the
# ones linked in instead, in posix_module.c's place (GLFW's sources are compiled here one by one, not through
# raylib's rglfw.c, which has posix_module.c). raylib is built without its audio and 3D model modules, without file
# formats (the demo loads no files: its font is raylib's own) and without the compression API: what is linked of
# raylib's src/external is GLFW and stb_image_resize2. out-dir (default: out/raylib) receives raylib-demo.wasm,
# licenses/, versions.txt (components, versions, licences, sources, sha256, sizes) and the build log.
set -eu

raylib_version=${RAYLIB_VERSION:-6.2}
raylib_sha256=${RAYLIB_SHA256:-df7a13129b1bec9e73a6962efff170beba310ee6eab8f94cd000b7316b4db5ee}
out=${1:-out/raylib}
src=${WAYLAND_SRC:-src}
here=$(cd "$(dirname "$0")" && pwd)

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
[ -f "$src/wayland-root/usr/lib/libGLESv2.a" ] && [ -x "$src/wayland-native/bin/wayland-scanner" ] ||
  { echo "no GLES in $src: run build-wayland.sh and build-gles.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
root="$src/wayland-root"
build="$src/raylib-build"
rm -rf "$build" "$out/licenses"
mkdir -p "$build/wl" "$build/o" "$out/licenses"
log="$out/build.log"
: >"$log"
start=$(date +%s)
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-raylib.sh: failed, see $log" >&2; exit 1; }
}

tarball="$src/raylib-$raylib_version.tar.gz"
if [ ! -f "$tarball" ]; then
  curl -fsSL -o "$tarball.part" "https://github.com/raysan5/raylib/archive/refs/tags/$raylib_version.tar.gz"
  mv "$tarball.part" "$tarball"
fi
echo "$raylib_sha256  $tarball" | sha256sum -c --quiet -
tar -xzf "$tarball" -C "$build" "raylib-$raylib_version/src" "raylib-$raylib_version/LICENSE"
rl="$build/raylib-$raylib_version/src"
glfw="$rl/external/glfw"
export PATH="$src/wayland-native/bin:$PATH"
host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"

# GLFW's Wayland protocols, as its CMake writes them: each a client header and its code.
for xml in "$glfw"/deps/wayland/*.xml; do
  n=$(basename "$xml" .xml)
  step protocols wayland-scanner client-header "$xml" "$build/wl/$n-client-protocol.h"
  step protocols wayland-scanner private-code "$xml" "$build/wl/$n-client-protocol-code.h"
done

# raylib: core, shapes, textures, text; no audio, models, files, compression, screenshots or GIFs.
# shellcheck disable=SC2046 # pkg-config's flags are words
common="-O2 -D_GNU_SOURCE -I$build/wl -I$rl -I$glfw/include $($host pkg-config --cflags egl wayland-client wayland-cursor wayland-egl xkbcommon)"
features="-DPLATFORM_DESKTOP_GLFW -DGRAPHICS_API_OPENGL_ES3 -D_GLFW_WAYLAND -DSUPPORT_MODULE_RMODELS=0 -DSUPPORT_MODULE_RAUDIO=0
  -DSUPPORT_COMPRESSION_API=0 -DSUPPORT_SCREEN_CAPTURE=0 -DSUPPORT_GIF_RECORDING=0 -DSUPPORT_AUTOMATION_EVENTS=0
  -DSUPPORT_FILEFORMAT_PNG=0 -DSUPPORT_FILEFORMAT_BMP=0 -DSUPPORT_FILEFORMAT_GIF=0 -DSUPPORT_FILEFORMAT_QOI=0
  -DSUPPORT_FILEFORMAT_DDS=0 -DSUPPORT_FILEFORMAT_TTF=0 -DSUPPORT_FILEFORMAT_FNT=0 -DSUPPORT_FILEFORMAT_BDF=0
  -DSUPPORT_IMAGE_EXPORT=0 -DSUPPORT_IMAGE_GENERATION=0"
objects=
for f in rcore rshapes rtextures rtext; do
  # shellcheck disable=SC2086
  step "raylib $f.c" wali-cc $common $features -c "$rl/$f.c" -o "$build/o/$f.o"
  objects="$objects $build/o/$f.o"
done
for f in init platform context monitor window input vulkan egl_context osmesa_context posix_thread posix_time posix_poll linux_joystick xkb_unicode wl_init wl_monitor wl_window; do
  # shellcheck disable=SC2086
  step "glfw $f.c" wali-cc $common -D_GLFW_WAYLAND -c "$glfw/src/$f.c" -o "$build/o/glfw-$f.o"
  objects="$objects $build/o/glfw-$f.o"
done
# shellcheck disable=SC2086
step glfw-modules wali-cc $common -Wall -Wextra -Werror -c "$here/raylib/glfw-modules.c" -o "$build/o/glfw-modules.o"
# Links with --fatal-warnings: a call to a function of another signature (wasm-ld's warning) would be a trap at run time.
# shellcheck disable=SC2046,SC2086
step raylib-demo wali-cc -O2 -Wall -Werror -Wl,--fatal-warnings -I"$rl" -o "$out/raylib-demo.wasm" "$here/raylib/raylib-demo.c" \
  $objects "$build/o/glfw-modules.o" $($host pkg-config --libs --static egl wayland-client wayland-cursor wayland-egl xkbcommon) -lm

cp "$build/raylib-$raylib_version/LICENSE" "$out/licenses/raylib.txt"
cp "$glfw/LICENSE.md" "$out/licenses/glfw.txt"
sed -n '/^This software is available under 2 licenses/,$p' "$rl/external/stb_image_resize2.h" >"$out/licenses/stb_image_resize2.txt"
{
  echo "raylib $raylib_version Zlib https://github.com/raysan5/raylib $raylib_sha256 (src: rcore, rshapes, rtextures, rtext)"
  echo "GLFW (raylib $raylib_version's src/external/glfw) Zlib https://github.com/glfw/glfw (its Wayland backend)"
  echo "stb_image_resize2 (raylib $raylib_version's src/external) MIT OR Unlicense https://github.com/nothings/stb"
  echo
  echo "$(wc -c <"$out/raylib-demo.wasm") raylib-demo.wasm"
} >"$out/versions.txt"
echo "raylib-demo: $out/raylib-demo.wasm ($(wc -c <"$out/raylib-demo.wasm") bytes), $(($(date +%s) - start)) s"
