#!/bin/sh
# Builds imgui-demo (docs/gui.md OpenGL ES → WebGL 2 桥与命令环): Dear ImGui 1.93.0's own example window for SDL3 and OpenGL 3
# (examples/example_sdl3_opengl3/main.cpp, as it is) with OpenGL ES 3.0 (IMGUI_IMPL_OPENGL_ES3: GLSL "#version 300 es",
# GLES3/gl3.h, no loader), on the SDL3 with OpenGL ES that build-gles.sh builds and links; and imgui-wgpu-demo
# (docs/webgpu.md): its example for SDL3 and WebGPU (examples/example_sdl3_wgpu/main.cpp, as it is) on h5box's
# libwebgpu, the same SDL3. Runs inside the toolchain image, g12 or later, after build-wayland.sh, build-gles.sh and
# build-webgpu.sh with the same $WAYLAND_SRC.
#
#   tools/toolchain/run.sh tools/toolchain/build-imgui.sh [out-dir]
#   for p in imgui-demo imgui-wgpu-demo; do node tools/prepare-wasm.mjs out/imgui/$p.wasm demo/apps/$p.wasm -O; done
#
# imgui_impl_wgpu takes one of three webgpu.h's: Dawn's (IMGUI_IMPL_WEBGPU_BACKEND_DAWN: the example then uses Dawn's
# C++ header), wgpu-native's (_WGPU: its wgpu.h, a logging extension) or WGVK's (_WGVK), which is webgpu-headers' core,
# as libwebgpu's: that one, with no change to a file (the renderer then calls itself "WGVK"). Like sdl3-gl-demo both go
# through Asyncify (SDL's message boxes fork). out-dir (default: out/imgui) receives the two .wasm files, licenses/,
# versions.txt (components, versions, licences, sources, sha256, sizes) and the build log.
set -eu

imgui_version=${IMGUI_VERSION:-1.93.0}
imgui_sha256=${IMGUI_SHA256:-f7bf6bc76e5d79d40d751096663e6c5d18daf08129dd52e7f7b09e4251c8eeee}
out=${1:-out/imgui}
src=${WAYLAND_SRC:-src}

command -v wali-c++ >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
sdl="$src/gles-build/sdl3"
[ -f "$sdl/build/libSDL3.a" ] && [ -f "$src/wayland-root/usr/lib/libGLESv2.a" ] && [ -f "$src/wayland-root/usr/lib/libwebgpu.a" ] ||
  { echo "no SDL3 with OpenGL ES or no libwebgpu in $src: run build-wayland.sh, build-gles.sh and build-webgpu.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }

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
# The same window on WebGPU. SDL3 links EGL all the same (it was built with OpenGL ES, SDL_VIDEO_STATIC_ANGLE).
# shellcheck disable=SC2046
step imgui-wgpu-demo wali-c++ -O2 -DIMGUI_IMPL_WEBGPU_BACKEND_WGVK -Wl,--fatal-warnings -I"$ig" -I"$ig/backends" -I"$sdl/include" \
  -I"$sdl/build/include-revision" $($host pkg-config --cflags webgpu) -o "$out/imgui-wgpu-demo.wasm" \
  "$ig/imgui.cpp" "$ig/imgui_draw.cpp" "$ig/imgui_tables.cpp" "$ig/imgui_widgets.cpp" "$ig/imgui_demo.cpp" \
  "$ig/backends/imgui_impl_sdl3.cpp" "$ig/backends/imgui_impl_wgpu.cpp" "$ig/examples/example_sdl3_wgpu/main.cpp" \
  "$sdl/build/libSDL3.a" $($host pkg-config --libs --static webgpu egl wayland-client wayland-egl wayland-cursor xkbcommon) -lm

cp "$ig/LICENSE.txt" "$out/licenses/imgui.txt"
cp "$sdl/LICENSE.txt" "$out/licenses/SDL3.txt"
{
  echo "Dear ImGui $imgui_version MIT https://github.com/ocornut/imgui $imgui_sha256 (imgui*.cpp, imstb_*.h, the SDL3, OpenGL 3 and WebGPU backends, examples/example_sdl3_opengl3/main.cpp, examples/example_sdl3_wgpu/main.cpp)"
  echo "SDL3 (build-gles.sh's, with OpenGL ES) Zlib https://github.com/libsdl-org/SDL"
  echo "libwebgpu (build-webgpu.sh's: webgpu-headers' webgpu.h) for imgui-wgpu-demo"
  echo
  for f in imgui-demo imgui-wgpu-demo; do echo "$(wc -c <"$out/$f.wasm") $f.wasm"; done
} >"$out/versions.txt"
echo "imgui-demo: $out/imgui-demo.wasm ($(wc -c <"$out/imgui-demo.wasm") bytes), imgui-wgpu-demo: $out/imgui-wgpu-demo.wasm" \
  "($(wc -c <"$out/imgui-wgpu-demo.wasm") bytes), $(($(date +%s) - start)) s"
