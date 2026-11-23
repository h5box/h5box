#!/bin/sh
# Builds the Wayland client stack for h5box's display (docs/display.md), static,
# and two programs on it. Runs inside the toolchain image, g2 or later (bison
# and expat for the build machine's tools):
#
#   tools/toolchain/run.sh tools/toolchain/build-wayland.sh [out-dir]
#   for p in wl-client sdl3-demo; do node tools/prepare-wasm.mjs out/wayland/$p.wasm demo/apps/$p.wasm -O; done
#
# The libraries, installed under /usr of a private root, $WAYLAND_SRC/wayland-root
# (pkg-config finds them there with PKG_CONFIG_SYSROOT_DIR):
#
#   libwayland-client, -cursor, -egl   Wayland 1.24.0 (MIT), and libwayland-server,
#                                      which nothing here uses. Without libffi:
#                                      patches/wayland-no-ffi.patch.
#   libxkbcommon                       1.13.2 (MIT and X11-style: its LICENSE): keymaps (the display sends one),
#                                      compose; no X11, no registry, no tools.
#   libSDL3                            3.4.20 (zlib): the Wayland video driver, the
#                                      software renderer and OSS audio (/dev/dsp), nothing
#                                      else (no GPU, OpenGL, Vulkan, joysticks, D-Bus, X11); a window
#                                      framebuffer in wl_shm buffers
#                                      (patches/sdl3-wayland-framebuffer.patch), no EGL
#                                      library asked for (patches/sdl3-wayland-no-egl.patch),
#                                      no dynamic API (patches/sdl3-no-dynapi.patch).
#
# wayland-scanner, from the same Wayland release, is built for the build
# machine and turns protocol descriptions into C: Wayland's own (in the
# library), SDL's (it carries its own), and xdg-shell and text-input-unstable-v3 of
# wayland-protocols 1.45 for wl-client. libxkbcommon needs a newer Meson than the image's
# (1.3.2): Meson 1.12.1 (Apache-2.0) runs from its release archive, for the
# whole script.
#
# out-dir (default: out/wayland) receives wl-client.wasm (wayland/wl-client.c:
# the display's test client on libwayland-client), sdl3-demo.wasm
# (wayland/sdl3-demo.c: an SDL3 window drawn by the software renderer),
# versions.txt (components, versions, licences, sizes) and the build log.
# wl-client neither forks nor calls setjmp; sdl3-demo links SDL's message boxes,
# which fork (zenity), so prepare-wasm puts it through Asyncify. Sources are
# downloaded and checked into $WAYLAND_SRC (default: src/) and built there. WAYLAND_VERSION,
# WAYLAND_PROTOCOLS_VERSION, XKBCOMMON_VERSION, SDL3_VERSION, MESON_VERSION with
# the matching *_SHA256 select other releases.
set -eu

wayland_version=${WAYLAND_VERSION:-1.24.0}
wayland_sha256=${WAYLAND_SHA256:-82892487a01ad67b334eca83b54317a7c86a03a89cfadacfef5211f11a5d0536}
protocols_version=${WAYLAND_PROTOCOLS_VERSION:-1.45}
protocols_sha256=${WAYLAND_PROTOCOLS_SHA256:-4d2b2a9e3e099d017dc8107bf1c334d27bb87d9e4aff19a0c8d856d17cd41ef0}
xkbcommon_version=${XKBCOMMON_VERSION:-1.13.2}
xkbcommon_sha256=${XKBCOMMON_SHA256:-acc4d5f7c3cbba5f9f8d08d8bdbeede84ecede46792f47929aa9321873385528}
sdl3_version=${SDL3_VERSION:-3.4.20}
sdl3_sha256=${SDL3_SHA256:-f3bb06f55bed9557227a700af2ea62e49497ebdf58037732a731a5fb3ef8581f}
meson_version=${MESON_VERSION:-1.12.1}
meson_sha256=${MESON_SHA256:-ab0a6ca09f8ef70c564c8241fb5a23957886a0b53fb58412b5e07eaf07dba743}
out=${1:-out/wayland}
src=${WAYLAND_SRC:-src}
jobs=$(nproc)

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
command -v bison >/dev/null && pkg-config --exists expat ||
  { echo "the toolchain image has no bison or expat: build-wayland.sh needs h5box-toolchain:g2 or later" >&2; exit 1; }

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
fetch "https://gitlab.freedesktop.org/wayland/wayland/-/releases/$wayland_version/downloads/wayland-$wayland_version.tar.xz" \
  "$src/wayland-$wayland_version.tar.xz" "$wayland_sha256"
fetch "https://gitlab.freedesktop.org/wayland/wayland-protocols/-/releases/$protocols_version/downloads/wayland-protocols-$protocols_version.tar.xz" \
  "$src/wayland-protocols-$protocols_version.tar.xz" "$protocols_sha256"
fetch "https://github.com/xkbcommon/libxkbcommon/archive/refs/tags/xkbcommon-$xkbcommon_version.tar.gz" \
  "$src/libxkbcommon-$xkbcommon_version.tar.gz" "$xkbcommon_sha256"
fetch "https://github.com/libsdl-org/SDL/releases/download/release-$sdl3_version/SDL3-$sdl3_version.tar.gz" \
  "$src/SDL3-$sdl3_version.tar.gz" "$sdl3_sha256"
fetch "https://github.com/mesonbuild/meson/releases/download/$meson_version/meson-$meson_version.tar.gz" \
  "$src/meson-$meson_version.tar.gz" "$meson_sha256"

start=$(date +%s)
root="$src/wayland-root"
native="$src/wayland-native"
build="$src/wayland-build"
rm -rf "$root" "$native" "$build"
mkdir -p "$build"
log="$out/build.log"
: >"$log"
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-wayland.sh: failed, see $log" >&2; exit 1; }
}
unpack() { # archive dir
  mkdir -p "$build/$2"
  tar -xf "$src/$1" -C "$build/$2" --strip-components=1 --no-same-owner
}

# The host's libraries are the ones under $root only (meson: the cross file's properties; the rest: $host).
host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"
export PATH="$native/bin:$PATH"
cat >"$build/cross.ini" <<EOF
[binaries]
c = 'wali-cc'
ar = 'llvm-ar'
strip = 'llvm-strip'
pkg-config = 'pkg-config'

[properties]
sys_root = '$root'
pkg_config_libdir = '$root/usr/lib/pkgconfig'

[host_machine]
system = 'linux'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'
EOF
unpack "meson-$meson_version.tar.gz" meson
meson="python3 $build/meson/meson.py"
meson_lib() { # dir options...
  d="$build/$1"
  shift
  $meson setup "$d/build" "$d" --cross-file "$build/cross.ini" --prefix=/usr --libdir=lib -Doptimization=2 -Ddebug=false \
    --default-library=static "$@"
}

# Wayland: wayland-scanner for the build machine, then the libraries.
unpack "wayland-$wayland_version.tar.xz" wayland
for p in "$here"/patches/wayland-*.patch; do patch -s -p1 -d "$build/wayland" <"$p"; done
# shellcheck disable=SC2086 # $meson is a command and its script
step wayland-scanner env CC=gcc AR=ar \
  $meson setup "$build/wayland/native" "$build/wayland" --prefix="$native" --libdir=lib \
  -Dlibraries=false -Dtests=false -Ddocumentation=false -Ddtd_validation=false
step wayland-scanner ninja -C "$build/wayland/native" -j"$jobs" install
step libwayland meson_lib wayland -Dscanner=false -Dtests=false -Ddocumentation=false -Ddtd_validation=false \
  -Dbuild.pkg_config_path="$native/lib/pkgconfig"
step libwayland env DESTDIR="$root" ninja -C "$build/wayland/build" -j"$jobs" install

# libxkbcommon: the library alone (its tests are built by default and need nothing of it here).
unpack "libxkbcommon-$xkbcommon_version.tar.gz" xkbcommon
step libxkbcommon meson_lib xkbcommon -Denable-x11=false -Denable-wayland=false -Denable-docs=false \
  -Denable-tools=false -Denable-xkbregistry=false -Denable-bash-completion=false
step libxkbcommon ninja -C "$build/xkbcommon/build" -j"$jobs" libxkbcommon.a
# shellcheck disable=SC2086
step libxkbcommon env DESTDIR="$root" $meson install -C "$build/xkbcommon/build" --no-rebuild

# SDL3: the Wayland video driver, the software renderer, and audio through OSS (/dev/dsp, docs/audio.md: SDL leaves
# OSS off on Linux by default).
unpack "SDL3-$sdl3_version.tar.gz" sdl3
for p in "$here"/patches/sdl3-*.patch; do patch -s -p1 -d "$build/sdl3" <"$p"; done
off=
for o in GPU CAMERA JOYSTICK HAPTIC HIDAPI POWER SENSOR DIALOG TRAY X11 KMSDRM OFFSCREEN OPENGL OPENGLES \
  VULKAN RENDER_GPU RENDER_VULKAN WAYLAND_SHARED WAYLAND_LIBDECOR DBUS IBUS LIBUDEV LIBURING PIPEWIRE PULSEAUDIO \
  ALSA JACK SNDIO FRIBIDI LIBTHAI ASSEMBLY DEPS_SHARED SHARED TESTS EXAMPLES TEST_LIBRARY INSTALL_DOCS; do
  off="$off -DSDL_$o=OFF"
done
# shellcheck disable=SC2086 # $host and $off are lists of words
step SDL3 $host cmake -S "$build/sdl3" -B "$build/sdl3/build" -G Ninja \
  -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 -DCMAKE_C_COMPILER=wali-cc \
  -DCMAKE_AR="$(command -v llvm-ar)" -DCMAKE_RANLIB="$(command -v llvm-ranlib)" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE="-O2 -DNDEBUG" -DCMAKE_INSTALL_PREFIX=/usr -DCMAKE_INSTALL_LIBDIR=lib \
  -DSDL_STATIC=ON -DSDL_VIDEO=ON -DSDL_RENDER=ON -DSDL_WAYLAND=ON -DSDL_AUDIO=ON -DSDL_OSS=ON $off
grep -q '^#define SDL_AUDIO_DRIVER_OSS 1' "$build/sdl3/build/include-config-release/build_config/SDL_build_config.h" ||
  { echo "build-wayland.sh: SDL found no sys/soundcard.h: no OSS audio" >&2; exit 1; }
step SDL3 ninja -C "$build/sdl3/build" -j"$jobs"
step SDL3 env DESTDIR="$root" cmake --install "$build/sdl3/build"

# The programs.
unpack "wayland-protocols-$protocols_version.tar.xz" wayland-protocols
xdg="$build/wayland-protocols/stable/xdg-shell/xdg-shell.xml"
step wl-client wayland-scanner client-header "$xdg" "$build/xdg-shell-client-protocol.h"
step wl-client wayland-scanner private-code "$xdg" "$build/xdg-shell-protocol.c"
ti="$build/wayland-protocols/unstable/text-input/text-input-unstable-v3.xml"
step wl-client wayland-scanner client-header "$ti" "$build/text-input-unstable-v3-client-protocol.h"
step wl-client wayland-scanner private-code "$ti" "$build/text-input-unstable-v3-protocol.c"
# shellcheck disable=SC2046 # pkg-config's flags are words
step wl-client wali-cc -O2 -I"$build" -o "$out/wl-client.wasm" "$here/wayland/wl-client.c" "$build/xdg-shell-protocol.c" \
  "$build/text-input-unstable-v3-protocol.c" $($host pkg-config --cflags --libs wayland-client)
# shellcheck disable=SC2046
step sdl3-demo wali-cc -O2 -o "$out/sdl3-demo.wasm" "$here/wayland/sdl3-demo.c" $($host pkg-config --cflags --libs --static sdl3)

{
  echo "wayland $wayland_version MIT https://gitlab.freedesktop.org/wayland/wayland $wayland_sha256"
  echo "wayland-protocols $protocols_version MIT https://gitlab.freedesktop.org/wayland/wayland-protocols $protocols_sha256"
  echo "libxkbcommon $xkbcommon_version MIT AND MIT-open-group AND HPND AND HPND-sell-variant AND LicenseRef-digital-equipment-corporation https://github.com/xkbcommon/libxkbcommon $xkbcommon_sha256"
  echo "SDL3 $sdl3_version Zlib https://github.com/libsdl-org/SDL $sdl3_sha256"
  echo
  for f in "$root"/usr/lib/*.a "$out"/*.wasm; do echo "$(wc -c <"$f") $(basename "$f")"; done
} >"$out/versions.txt"
echo "Wayland $wayland_version, libxkbcommon $xkbcommon_version, SDL3 $sdl3_version: $out/wl-client.wasm" \
  "($(wc -c <"$out/wl-client.wasm") bytes), $out/sdl3-demo.wasm ($(wc -c <"$out/sdl3-demo.wasm") bytes)," \
  "$(($(date +%s) - start)) s"
