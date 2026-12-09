#!/bin/sh
# Builds h5box's libEGL and libGLESv2 (tools/toolchain/gles, docs/gui.md OpenGL ES → WebGL 2 桥与命令环), static, and programs on them. Runs
# inside the toolchain image, g5 or later, after build-wayland.sh with the same $WAYLAND_SRC: it links that script's
# libwayland-client, -egl, -cursor and libxkbcommon, runs its wayland-scanner, and installs the two libraries into its
# root (wayland-root: headers, egl.pc, glesv2.pc), for whatever is built there next.
#
#   tools/toolchain/run.sh tools/toolchain/build-wayland.sh out/wayland
#   tools/toolchain/run.sh tools/toolchain/build-gles.sh [out-dir]
#   for p in gles2-demo gles3-check sdl3-gl-demo es2gears; do node tools/prepare-wasm.mjs out/gles/$p.wasm demo/apps/$p.wasm -O; done
#
# The libraries put each call into the thread's command ring for the process's GPU worker (src/gpu); the
# headers are Khronos's (EGL-Registry: EGL and KHR, Apache-2.0 and MIT; OpenGL-Registry: GLES2 and GLES3, MIT and Apache-2.0),
# fetched at fixed commits. h5box's own Wayland protocol (gles/h5box-gpu-v1.xml) tells the display which surfaces
# the GPU worker draws. eglGetProcAddress's table (procs.c) is written here from what the two libraries define: a
# program that does not call it does not link it (nor every GL function with it).
#
# The programs: gles2-demo (gles/gles2-demo.c: a turning, textured triangle, the frame times), gles3-check
# (gles/gles3-check.c: OpenGL ES 3.0 checked on a real WebGL, for the browser tests), sdl3-gl-demo
# (gles/sdl3-gl-demo.c, on SDL3 3.4.20 built again here with OpenGL ES and EGL linked in: SDL_VIDEO_STATIC_ANGLE,
# its renderers side by side; build-wayland.sh's SDL3, without GL, stays as it is for sdl3-demo), and es2gears
# (mesa-demos 9.0.0's, MIT, on its eglut with gles/eglut-h5box.c in place of its Wayland part, which needs
# libdecor). out-dir (default: out/gles) receives the three .wasm files, licenses/, versions.txt (components,
# versions, licences, sources, sha256, sizes) and the build log. None of them forks or calls setjmp, except what
# SDL links (message boxes fork: prepare-wasm puts sdl3-gl-demo through Asyncify, as sdl3-demo). Sources are
# downloaded and checked into $WAYLAND_SRC (default: src/).
set -eu

egl_registry=${EGL_REGISTRY_COMMIT:-00de6df1cc738a7a9e138680273363cde5345123}
gl_registry=${OPENGL_REGISTRY_COMMIT:-6af574a14089ccfee87efe230ebcdd8742859813}
protocols_version=${WAYLAND_PROTOCOLS_VERSION:-1.45}
sdl3_version=${SDL3_VERSION:-3.4.20}
demos_version=${MESA_DEMOS_VERSION:-9.0.0}
demos_sha256=${MESA_DEMOS_SHA256:-3046a3d26a7b051af7ebdd257a5f23bfeb160cad6ed952329cdff1e9f1ed496b}
out=${1:-out/gles}
src=${WAYLAND_SRC:-src}
jobs=$(nproc)
here=$(cd "$(dirname "$0")" && pwd)

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
[ -f "$src/wayland-root/usr/lib/libwayland-client.a" ] && [ -x "$src/wayland-native/bin/wayland-scanner" ] &&
  [ -f "$src/wayland-protocols-$protocols_version.tar.xz" ] && [ -f "$src/SDL3-$sdl3_version.tar.gz" ] ||
  { echo "no Wayland client libraries in $src: run build-wayland.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    mkdir -p "$(dirname "$2")"
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
root="$src/wayland-root"
native="$src/wayland-native"
build="$src/gles-build"
khr="$src/khronos"
rm -rf "$build" "$out/licenses"
mkdir -p "$build" "$out/licenses"
log="$out/build.log"
: >"$log"
start=$(date +%s)
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-gles.sh: failed, see $log" >&2; exit 1; }
}

# Khronos's headers, at the commits above: path, sha256.
egl_url="https://raw.githubusercontent.com/KhronosGroup/EGL-Registry/$egl_registry/api"
gl_url="https://raw.githubusercontent.com/KhronosGroup/OpenGL-Registry/$gl_registry/api"
while read -r file sum; do
  case $file in EGL/* | KHR/*) url=$egl_url ;; *) url=$gl_url ;; esac
  fetch "$url/$file" "$khr/$file" "$sum"
done <<EOF
EGL/egl.h a7c24c828bf2e1a4dfe6511b4f4812b948a285eb54787074015896976d4da076
EGL/eglext.h 210064270c19924a15452287a005d59a8af8b4414d22957c04b80649c1466d33
EGL/eglplatform.h 25b5391655effcf363a38fa00c3154f356a3eab3d35dc067847875513cf1e441
KHR/khrplatform.h 7b1e01aaa7ad8f6fc34b5c7bdf79ebf5189bb09e2c4d2e79fc5d350623d11e83
GLES2/gl2.h ba5e8e1755642efeb2d0f34b4cfe261cdbf6471e7763a40c7de10dff4c3c4921
GLES2/gl2ext.h 9afc725e9dda7c8b476e7337e75b22fa660ed462c169e203ec28c10e62f91f4c
GLES2/gl2platform.h f5da0747540a50be5f44aad264aae45bdf157a192c40f17487dd9a2f99c71b6c
GLES3/gl3.h a0e4880142bd059bd4d7446f257920b5020b8bbb0a86eb0149cbd1ea2fcf8cb0
GLES3/gl3platform.h a9e060dae5a2b11c5a889b679692b7089a10a7e03ebfbb6cf28217f6e322fb08
EOF
fetch "https://archive.mesa3d.org/demos/mesa-demos-$demos_version.tar.xz" "$src/mesa-demos-$demos_version.tar.xz" "$demos_sha256"

host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"
export PATH="$native/bin:$PATH"
cp -r "$khr/EGL" "$khr/KHR" "$khr/GLES2" "$khr/GLES3" "$root/usr/include/"

# The libraries.
step protocol wayland-scanner client-header "$here/gles/h5box-gpu-v1.xml" "$build/h5box-gpu-v1-client-protocol.h"
step protocol wayland-scanner private-code "$here/gles/h5box-gpu-v1.xml" "$build/h5box-gpu-v1-protocol.c"
# WALI's long has 64 bits and its pointers 32: EGL's native types are Wayland's pointers (WL_EGL_PLATFORM) for the
# library and, through egl.pc, for every client, whichever of EGL/egl.h and wayland-egl.h it includes first.
# shellcheck disable=SC2046 # pkg-config's flags are words
cflags="-O2 -DWL_EGL_PLATFORM -I$build -I$here/gles $($host pkg-config --cflags wayland-client wayland-egl)"
for f in ring gles2 egl; do
  # shellcheck disable=SC2086
  step "$f.c" wali-cc $cflags -Wall -Wextra -Werror -c "$here/gles/$f.c" -o "$build/$f.o"
done
# shellcheck disable=SC2086
step protocol wali-cc $cflags -c "$build/h5box-gpu-v1-protocol.c" -o "$build/h5box-gpu-v1-protocol.o"
# eglGetProcAddress: every gl* and egl* function the two define, by name.
{
  echo '/* Written by tools/toolchain/build-gles.sh: the functions eglGetProcAddress gives, by name. */'
  echo '#define EGL_EGLEXT_PROTOTYPES 1'
  echo '#define GL_GLEXT_PROTOTYPES 1'
  echo '#include <EGL/egl.h>'
  echo '#include <EGL/eglext.h>'
  echo '#include <GLES2/gl2.h>'
  echo '#include <GLES2/gl2ext.h>'
  echo '#include <GLES3/gl3.h>'
  echo '#include <string.h>'
  echo 'static const struct { const char *name; __eglMustCastToProperFunctionPointerType f; } procs[] = {'
  llvm-nm --defined-only "$build/gles2.o" "$build/egl.o" | awk '$2 == "T" && $3 ~ /^(gl|egl)[A-Z]/ { print $3 }' | sort -u |
    awk '{ printf "  {\"%s\", (__eglMustCastToProperFunctionPointerType)%s},\n", $1, $1 }'
  echo '};'
  echo 'EGLAPI __eglMustCastToProperFunctionPointerType EGLAPIENTRY eglGetProcAddress(const char *name) {'
  echo '  for (size_t i = 0; name && i < sizeof procs / sizeof procs[0]; i++)'
  echo '    if (!strcmp(procs[i].name, name)) return procs[i].f;'
  echo '  return NULL;'
  echo '}'
} >"$build/procs.c"
# commands.h's own GL functions are in gles2.o too (it includes them), so the table has them.
# shellcheck disable=SC2086
step procs wali-cc $cflags -c "$build/procs.c" -o "$build/procs.o"
# Every function of OpenGL ES 2.0 and 3.0 (GLES3/gl3.h declares both) is there: a program never fails to link for want of one.
llvm-nm --defined-only "$build/gles2.o" | awk '$2 == "T" { print $3 }' | sort -u >"$build/defined.txt"
grep -o 'GL_APIENTRY gl[A-Za-z0-9_]*' "$khr/GLES3/gl3.h" | cut -d' ' -f2 | sort -u >"$build/gles30.txt"
missing=$(comm -23 "$build/gles30.txt" "$build/defined.txt")
[ -z "$missing" ] || { echo "build-gles.sh: libGLESv2 lacks OpenGL ES 3.0's" $missing >&2; exit 1; }
rm -f "$root/usr/lib/libEGL.a" "$root/usr/lib/libGLESv2.a"
step libraries llvm-ar rcs "$root/usr/lib/libGLESv2.a" "$build/ring.o" "$build/gles2.o"
step libraries llvm-ar rcs "$root/usr/lib/libEGL.a" "$build/egl.o" "$build/procs.o" "$build/h5box-gpu-v1-protocol.o"
cat >"$root/usr/lib/pkgconfig/glesv2.pc" <<EOF
prefix=/usr
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: glesv2
Description: h5box's OpenGL ES 2.0 and 3.0 library (on WebGL 2, through the GPU worker)
Version: 3.0
Libs: -L\${libdir} -lGLESv2
Cflags: -I\${includedir}
EOF
cat >"$root/usr/lib/pkgconfig/egl.pc" <<EOF
prefix=/usr
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: egl
Description: h5box's EGL 1.5 (Wayland, surfaceless, pbuffers)
Version: 1.5
Requires.private: glesv2 wayland-client wayland-egl
Libs: -L\${libdir} -lEGL
Cflags: -I\${includedir} -DWL_EGL_PLATFORM
EOF

# gles2-demo. The programs link with --fatal-warnings: a call to a function of another signature (wasm-ld's warning)
# would be a trap at run time.
tar -xf "$src/wayland-protocols-$protocols_version.tar.xz" -C "$build"
xdg="$build/wayland-protocols-$protocols_version/stable/xdg-shell/xdg-shell.xml"
step gles2-demo wayland-scanner client-header "$xdg" "$build/xdg-shell-client-protocol.h"
step gles2-demo wayland-scanner private-code "$xdg" "$build/xdg-shell-protocol.c"
# shellcheck disable=SC2046
step gles2-demo wali-cc -O2 -Wall -Werror -Wl,--fatal-warnings -I"$build" -o "$out/gles2-demo.wasm" "$here/gles/gles2-demo.c" "$build/xdg-shell-protocol.c" \
  $($host pkg-config --cflags --libs --static egl wayland-client wayland-egl) -lm

# gles3-check: OpenGL ES 3.0 checked on a real WebGL, in a pbuffer (the browser tests run it).
# shellcheck disable=SC2046
step gles3-check wali-cc -O2 -Wall -Werror -Wl,--fatal-warnings -o "$out/gles3-check.wasm" "$here/gles/gles3-check.c" \
  $($host pkg-config --cflags --libs --static egl wayland-client wayland-egl)

# es2gears: mesa-demos' program and eglut, with h5box's Wayland part for eglut (xdg-shell, no libdecor).
tar -xf "$src/mesa-demos-$demos_version.tar.xz" -C "$build"
demos="$build/mesa-demos-$demos_version"
# shellcheck disable=SC2046
step es2gears wali-cc -O2 -Wl,--fatal-warnings -I"$build" -I"$demos/src/egl/eglut" -I"$demos/src/util" -o "$out/es2gears.wasm" \
  "$demos/src/egl/opengles2/es2gears.c" "$demos/src/util/matrix.c" "$demos/src/egl/eglut/eglut.c" "$here/gles/eglut-h5box.c" \
  "$build/xdg-shell-protocol.c" $($host pkg-config --cflags --libs --static egl wayland-client wayland-egl) -lm
# mesa-demos has no licence file: the notices of the three files linked in.
for f in src/egl/opengles2/es2gears.c src/egl/eglut/eglut.c src/util/matrix.c; do
  echo "== $f"
  sed -n '1,/\*\//p' "$demos/$f"
done >"$out/licenses/mesa-demos.txt"

# SDL3 again, with OpenGL ES: the Wayland video driver's EGL, the GLES2 renderer, EGL and GLES linked in. With the
# joystick subsystem (its Linux driver, which finds no devices here): programs that init SDL_INIT_GAMEPAD, as Dear
# ImGui's example does, fail to start without it. With audio through OSS, as build-wayland.sh's (docs/audio.md).
mkdir -p "$build/sdl3"
tar -xf "$src/SDL3-$sdl3_version.tar.gz" -C "$build/sdl3" --strip-components=1 --no-same-owner
for p in "$here"/patches/sdl3-*.patch; do patch -s -p1 -d "$build/sdl3" <"$p"; done
off=
for o in GPU CAMERA HAPTIC HIDAPI POWER SENSOR DIALOG TRAY X11 KMSDRM OFFSCREEN OPENGL \
  VULKAN RENDER_GPU RENDER_VULKAN WAYLAND_SHARED WAYLAND_LIBDECOR DBUS IBUS LIBUDEV LIBURING PIPEWIRE PULSEAUDIO \
  ALSA JACK SNDIO FRIBIDI LIBTHAI ASSEMBLY DEPS_SHARED SHARED TESTS EXAMPLES TEST_LIBRARY INSTALL_DOCS; do
  off="$off -DSDL_$o=OFF"
done
# shellcheck disable=SC2086 # $host and $off are lists of words
step SDL3-gl $host cmake -S "$build/sdl3" -B "$build/sdl3/build" -G Ninja \
  -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 -DCMAKE_C_COMPILER=wali-cc \
  -DCMAKE_AR="$(command -v llvm-ar)" -DCMAKE_RANLIB="$(command -v llvm-ranlib)" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE="-O2 -DNDEBUG -DWL_EGL_PLATFORM" -DCMAKE_INSTALL_PREFIX=/usr -DCMAKE_INSTALL_LIBDIR=lib \
  -DSDL_STATIC=ON -DSDL_VIDEO=ON -DSDL_RENDER=ON -DSDL_WAYLAND=ON -DSDL_OPENGLES=ON -DSDL_VIDEO_STATIC_ANGLE=ON -DSDL_AUDIO=ON -DSDL_OSS=ON $off
grep -q '^#define SDL_VIDEO_STATIC_ANGLE 1' "$build/sdl3/build/include-config-release/build_config/SDL_build_config.h" ||
  { echo "build-gles.sh: SDL's EGL is not linked in (SDL_VIDEO_STATIC_ANGLE)" >&2; exit 1; }
grep -q '^#define SDL_AUDIO_DRIVER_OSS 1' "$build/sdl3/build/include-config-release/build_config/SDL_build_config.h" ||
  { echo "build-gles.sh: SDL found no sys/soundcard.h: no OSS audio" >&2; exit 1; }
step SDL3-gl ninja -C "$build/sdl3/build" -j"$jobs"
# shellcheck disable=SC2046
step sdl3-gl-demo wali-cc -O2 -Wl,--fatal-warnings -I"$build/sdl3/include" -I"$build/sdl3/build/include-revision" -o "$out/sdl3-gl-demo.wasm" \
  "$here/gles/sdl3-gl-demo.c" "$build/sdl3/build/libSDL3.a" \
  $($host pkg-config --libs --static egl wayland-client wayland-egl wayland-cursor xkbcommon) -lm

cp "$build/sdl3/LICENSE.txt" "$out/licenses/SDL3.txt"
# Khronos's headers carry their licences in their notices.
for f in EGL/egl.h GLES2/gl2.h GLES2/gl2platform.h KHR/khrplatform.h; do
  echo "== $f"
  sed -n '1,/\*\//p' "$khr/$f"
done >"$out/licenses/khronos-headers.txt"
{
  echo "EGL-Registry $egl_registry Apache-2.0 AND MIT https://github.com/KhronosGroup/EGL-Registry (headers: EGL/*.h, KHR/khrplatform.h)"
  echo "OpenGL-Registry $gl_registry MIT AND Apache-2.0 https://github.com/KhronosGroup/OpenGL-Registry (headers: GLES2/*.h, GLES3/*.h)"
  echo "mesa-demos $demos_version MIT https://gitlab.freedesktop.org/mesa/demos $demos_sha256 (es2gears.c, eglut)"
  echo "SDL3 $sdl3_version Zlib https://github.com/libsdl-org/SDL (with OpenGL ES, for sdl3-gl-demo)"
  echo "khronos headers:"
  (cd "$khr" && sha256sum EGL/*.h KHR/*.h GLES2/*.h GLES3/*.h)
  echo
  for f in "$root/usr/lib/libEGL.a" "$root/usr/lib/libGLESv2.a" "$out"/*.wasm; do echo "$(wc -c <"$f") $(basename "$f")"; done
} >"$out/versions.txt"
echo "libEGL, libGLESv2: $out/gles2-demo.wasm ($(wc -c <"$out/gles2-demo.wasm") bytes), $out/sdl3-gl-demo.wasm" \
  "($(wc -c <"$out/sdl3-gl-demo.wasm") bytes), $out/es2gears.wasm ($(wc -c <"$out/es2gears.wasm") bytes), $(($(date +%s) - start)) s"
