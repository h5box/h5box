#!/bin/sh
# Builds h5box's libwebgpu (tools/toolchain/webgpu, docs/webgpu.md), static, and its examples on it. Runs inside the
# toolchain image, g12 or later (webgpu-headers' webgpu.h in the sysroot), after build-wayland.sh with the same
# $WAYLAND_SRC: it links that script's libwayland-client, runs its wayland-scanner, and installs the library into its
# root (wayland-root: libwebgpu.a, webgpu.pc), for whatever is built there next.
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g12 tools/toolchain/run.sh sh -c \
#     'tools/toolchain/build-wayland.sh out/wayland && tools/toolchain/build-webgpu.sh out/webgpu'
#   for p in wgpu-triangle wgpu-compute wgpu-windows; do node tools/prepare-wasm.mjs out/webgpu/$p.wasm demo/apps/$p.wasm -O; done
#
# The library puts each call into the thread's command ring for the process's GPU worker (ring.c of
# tools/toolchain/gles, the same ring as OpenGL ES's); wgpu-gen.h is written by tools/gen-webgpu.mjs from
# src/gpu/webgpu-api.ts (itself from webgpu.yml) and checked to be up to date by the unit tests. Surfaces are
# Wayland's, through h5box's own protocol (gles/h5box-gpu-v1.xml), in an object of their own (a program that makes
# none links no Wayland). wgpuGetProcAddress's table (procs.c) is written here from what the library defines. Every
# function webgpu.h declares is defined: a program never fails to link for want of one.
#
# out-dir (default: out/webgpu) receives the examples, wgpu-triangle.wasm (a window), wgpu-compute.wasm (compute, across
# threads too) and wgpu-windows.wasm (two windows, a thread each), licenses/, versions.txt (versions, licences, sources,
# sha256, sizes) and the build log.
set -eu

protocols_version=${WAYLAND_PROTOCOLS_VERSION:-1.45}
out=${1:-out/webgpu}
src=${WAYLAND_SRC:-src}
header=/opt/wali/sysroot/include/webgpu/webgpu.h
here=$(cd "$(dirname "$0")" && pwd)

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
[ -f "$header" ] || { echo "no $header: the toolchain image is older than h5box-toolchain:g12" >&2; exit 1; }
[ -f "$src/wayland-root/usr/lib/libwayland-client.a" ] && [ -x "$src/wayland-native/bin/wayland-scanner" ] &&
  [ -f "$src/wayland-protocols-$protocols_version.tar.xz" ] ||
  { echo "no Wayland client libraries in $src: run build-wayland.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }

mkdir -p "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
root="$src/wayland-root"
native="$src/wayland-native"
build="$src/webgpu-build"
rm -rf "$build" "$out/licenses"
mkdir -p "$build" "$out/licenses"
log="$out/build.log"
: >"$log"
start=$(date +%s)
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-webgpu.sh: failed, see $log" >&2; exit 1; }
}

host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"
export PATH="$native/bin:$PATH"

# The library.
step protocol wayland-scanner client-header "$here/gles/h5box-gpu-v1.xml" "$build/h5box-gpu-v1-client-protocol.h"
step protocol wayland-scanner private-code "$here/gles/h5box-gpu-v1.xml" "$build/h5box-gpu-v1-protocol.c"
# shellcheck disable=SC2046 # pkg-config's flags are words
cflags="-O2 -I$build -I$here/gles -I$here/webgpu $($host pkg-config --cflags wayland-client)"
# ring.c is OpenGL ES's: a program that links both libraries links one of the two copies.
for f in gles/ring webgpu/wgpu webgpu/surface; do
  # shellcheck disable=SC2086
  step "$f.c" wali-cc $cflags -Wall -Wextra -Werror -c "$here/$f.c" -o "$build/$(basename "$f").o"
done
# shellcheck disable=SC2086
step protocol wali-cc $cflags -c "$build/h5box-gpu-v1-protocol.c" -o "$build/h5box-gpu-v1-protocol.o"
# wgpuGetProcAddress: every wgpu* function the library defines, by name.
{
  echo '/* Written by tools/toolchain/build-webgpu.sh: the functions wgpuGetProcAddress gives, by name. */'
  echo '#include <string.h>'
  echo '#include <webgpu/webgpu.h>'
  echo 'static const struct { const char *name; WGPUProc f; } procs[] = {'
  llvm-nm --defined-only "$build/wgpu.o" "$build/surface.o" | awk '$2 == "T" && $3 ~ /^wgpu[A-Z]/ && $3 != "wgpuGetProcAddress" { print $3 }' | sort -u |
    awk '{ printf "  {\"%s\", (WGPUProc)%s},\n", $1, $1 }'
  echo '};'
  echo 'WGPU_EXPORT WGPUProc wgpuGetProcAddress(WGPUStringView name) {'
  echo '  size_t n = name.length == WGPU_STRLEN ? (name.data ? strlen(name.data) : 0) : name.length;'
  echo '  for (size_t i = 0; name.data && i < sizeof procs / sizeof procs[0]; i++)'
  echo '    if (strlen(procs[i].name) == n && !memcmp(procs[i].name, name.data, n)) return procs[i].f;'
  echo '  return NULL;'
  echo '}'
} >"$build/procs.c"
step procs wali-cc $cflags -Wall -Werror -c "$build/procs.c" -o "$build/procs.o"
# Every function webgpu.h declares is there.
llvm-nm --defined-only "$build/wgpu.o" "$build/surface.o" "$build/procs.o" | awk '$2 == "T" { print $3 }' | sort -u >"$build/defined.txt"
grep -o 'WGPU_EXPORT [^;]* wgpu[A-Za-z0-9_]*(' "$header" | sed 's/.* \(wgpu[A-Za-z0-9_]*\)($/\1/' | sort -u >"$build/declared.txt"
missing=$(comm -23 "$build/declared.txt" "$build/defined.txt")
[ -z "$missing" ] || { echo "build-webgpu.sh: libwebgpu lacks webgpu.h's" $missing >&2; exit 1; }
rm -f "$root/usr/lib/libwebgpu.a"
step library llvm-ar rcs "$root/usr/lib/libwebgpu.a" "$build/wgpu.o" "$build/surface.o" "$build/procs.o" "$build/ring.o" "$build/h5box-gpu-v1-protocol.o"
cat >"$root/usr/lib/pkgconfig/webgpu.pc" <<EOF
prefix=/usr
libdir=\${prefix}/lib

Name: webgpu
Description: h5box's webgpu.h (webgpu-headers' core, on the browser's WebGPU, through the GPU worker)
Version: 1.0
Requires.private: wayland-client
Libs: -L\${libdir} -lwebgpu
Cflags:
EOF

# wgpu-triangle. Linked with --fatal-warnings: a call to a function of another signature (wasm-ld's warning) would
# be a trap at run time.
tar -xf "$src/wayland-protocols-$protocols_version.tar.xz" -C "$build"
xdg="$build/wayland-protocols-$protocols_version/stable/xdg-shell/xdg-shell.xml"
step wgpu-triangle wayland-scanner client-header "$xdg" "$build/xdg-shell-client-protocol.h"
step wgpu-triangle wayland-scanner private-code "$xdg" "$build/xdg-shell-protocol.c"
# shellcheck disable=SC2046
step wgpu-triangle wali-cc -O2 -Wall -Werror -Wl,--fatal-warnings -I"$build" -o "$out/wgpu-triangle.wasm" "$here/webgpu/wgpu-triangle.c" \
  "$build/xdg-shell-protocol.c" $($host pkg-config --cflags --libs --static webgpu wayland-client)
# wgpu-compute: compute, on one thread and across three (it makes no surface: no Wayland is linked in).
# shellcheck disable=SC2046
step wgpu-compute wali-cc -O2 -Wall -Werror -Wl,--fatal-warnings -o "$out/wgpu-compute.wasm" "$here/webgpu/wgpu-compute.c" \
  $($host pkg-config --cflags --libs --static webgpu)
# wgpu-windows: two windows, a surface and a thread each.
# shellcheck disable=SC2046
step wgpu-windows wali-cc -O2 -Wall -Werror -Wl,--fatal-warnings -I"$build" -o "$out/wgpu-windows.wasm" "$here/webgpu/wgpu-windows.c" \
  "$build/xdg-shell-protocol.c" $($host pkg-config --cflags --libs --static webgpu wayland-client)

cp /opt/wali/sysroot/share/licenses/webgpu-headers/LICENSE "$out/licenses/webgpu-headers.txt"
{
  echo "webgpu-headers $(sed -n 's/^.*webgpu-headers \([0-9a-f]\{40\}\).*$/\1/p' "$here/webgpu/wgpu-gen.h" | head -1) BSD-3-Clause https://github.com/webgpu-native/webgpu-headers (webgpu.h, in the image's sysroot)"
  sha256sum "$header"
  echo
  for f in "$root/usr/lib/libwebgpu.a" "$out"/*.wasm; do echo "$(wc -c <"$f") $(basename "$f")"; done
  echo "objects: $(for o in wgpu surface procs ring h5box-gpu-v1-protocol; do printf '%s %s ' "$o" "$(wc -c <"$build/$o.o")"; done)"
} >"$out/versions.txt"
echo "libwebgpu: $out/wgpu-triangle.wasm ($(wc -c <"$out/wgpu-triangle.wasm") bytes), $(($(date +%s) - start)) s"
