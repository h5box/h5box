#!/bin/sh
# Builds imgui-demo (docs/gui.md 二期): Dear ImGui 1.93.0's own example window for SDL3 and OpenGL 3
# (examples/example_sdl3_opengl3/main.cpp, as it is) with OpenGL ES 3.0 (IMGUI_IMPL_OPENGL_ES3: GLSL "#version 300 es",
# GLES3/gl3.h, no loader), on the SDL3 with OpenGL ES that build-gles.sh builds and links. Runs inside the toolchain
# image, g5 or later, after build-wayland.sh and build-gles.sh with the same $WAYLAND_SRC.
#
#   tools/toolchain/run.sh tools/toolchain/build-imgui.sh [out-dir]
#   node tools/prepare-wasm.mjs out/imgui/imgui-demo.wasm demo/apps/imgui-demo.wasm -O
#
# Like sdl3-gl-demo it goes through Asyncify (SDL's message boxes fork). out-dir (default: out/imgui) receives
# imgui-demo.wasm, licenses/, versions.txt (components, versions, licences, sources, sha256, sizes) and the build log.
set -eu

imgui_version=${IMGUI_VERSION:-1.93.0}
imgui_sha256=${IMGUI_SHA256:-f7bf6bc76e5d79d40d751096663e6c5d18daf08129dd52e7f7b09e4251c8eeee}
out=${1:-out/imgui}
src=${WAYLAND_SRC:-src}

command -v wali-c++ >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
sdl="$src/gles-build/sdl3"
[ -f "$sdl/build/libSDL3.a" ] && [ -f "$src/wayland-root/usr/lib/libGLESv2.a" ] ||
  { echo "no SDL3 with OpenGL ES in $src: run build-wayland.sh and build-gles.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
sdl="$src/gles-build/sdl3"
root="$src/wayland-root"
build="$src/imgui-build"
rm -rf "$build" "$out/licenses"
mkdir -p "$build" "$out/licenses"
log="$out/build.log"
: >"$log"
start=$(date +%s)
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-imgui.sh: failed, see $log" >&2; exit 1; }
}

tarball="$src/imgui-$imgui_version.tar.gz"
if [ ! -f "$tarball" ]; then
  curl -fsSL -o "$tarball.part" "https://github.com/ocornut/imgui/archive/refs/tags/v$imgui_version.tar.gz"
  mv "$tarball.part" "$tarball"
fi
echo "$imgui_sha256  $tarball" | sha256sum -c --quiet -
tar -xzf "$tarball" -C "$build"
ig="$build/imgui-$imgui_version"
host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"

# Links with --fatal-warnings: a call to a function of another signature (wasm-ld's warning) would be a trap at run time.
# shellcheck disable=SC2046 # pkg-config's flags are words
step imgui-demo wali-c++ -O2 -DIMGUI_IMPL_OPENGL_ES3 -Wl,--fatal-warnings -I"$ig" -I"$ig/backends" -I"$sdl/include" -I"$sdl/build/include-revision" \
  $($host pkg-config --cflags egl) -o "$out/imgui-demo.wasm" \
  "$ig/imgui.cpp" "$ig/imgui_draw.cpp" "$ig/imgui_tables.cpp" "$ig/imgui_widgets.cpp" "$ig/imgui_demo.cpp" \
  "$ig/backends/imgui_impl_sdl3.cpp" "$ig/backends/imgui_impl_opengl3.cpp" "$ig/examples/example_sdl3_opengl3/main.cpp" \
  "$sdl/build/libSDL3.a" $($host pkg-config --libs --static egl wayland-client wayland-egl wayland-cursor xkbcommon) -lm

cp "$ig/LICENSE.txt" "$out/licenses/imgui.txt"
cp "$sdl/LICENSE.txt" "$out/licenses/SDL3.txt"
{
  echo "Dear ImGui $imgui_version MIT https://github.com/ocornut/imgui $imgui_sha256 (imgui*.cpp, imstb_*.h, the SDL3 and OpenGL 3 backends, examples/example_sdl3_opengl3/main.cpp)"
  echo "SDL3 (build-gles.sh's, with OpenGL ES) Zlib https://github.com/libsdl-org/SDL"
  echo
  echo "$(wc -c <"$out/imgui-demo.wasm") imgui-demo.wasm"
} >"$out/versions.txt"
echo "imgui-demo: $out/imgui-demo.wasm ($(wc -c <"$out/imgui-demo.wasm") bytes), $(($(date +%s) - start)) s"
