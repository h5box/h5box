#!/bin/sh
# Builds h5box's libGLESv2.so.2 and libEGL.so.1 (tools/toolchain/gles, docs/gui.md 二期) as AArch64 Linux shared
# libraries, plus AArch64 dynamically-linked test fixtures (gles2-demo, gles3-check). Runs on any ordinary Linux
# host without the sc3 toolchain image: fetches Khronos headers and an Alpine musl (default) or Debian 12 glibc
# AArch64 sysroot, all checked by SHA-256.
#
#   tools/toolchain/build-gles-arm64.sh [--libc musl|glibc] [out-dir]
#
# Requirements on the host:
#   - curl, tar, sha256sum, wayland-scanner, nm/readelf (binutils or llvm)
#   - --libc musl:  clang + ld.lld (lld)
#   - --libc glibc: aarch64-linux-gnu-gcc (or CC=clang with ld.lld) + ar (binutils)
#
# Shared-library layout (process-wide single /dev/gpu connection and per-thread ring):
#   - libGLESv2.so.2 (SONAME libGLESv2.so.2) owns ring.o + gles2.o, exports all OpenGL ES 2.0/3.0 symbols (gl*)
#     and only the 13 internal h5_* glue symbols needed by libEGL.so.1.
#   - libEGL.so.1    (SONAME libEGL.so.1) owns egl.o + procs.o + h5box-gpu-v1-protocol.o, links libGLESv2.so.2
#     (DT_NEEDED) and libwayland-client.so.0, exports only egl* symbols.
#   - No static copy of ring.o exists in libEGL.so.1; dlopen("libEGL.so.1") pulls in libGLESv2.so.2 and
#     eglGetProcAddress resolves every gl* and egl* function through the single ring/state instance.
#
# h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
set -eu

libc=musl
out=
while [ $# -gt 0 ]; do
  case "$1" in
    --libc)
      [ $# -ge 2 ] || { echo "build-gles-arm64.sh: --libc requires musl or glibc" >&2; exit 2; }
      libc=$2
      shift 2
      ;;
    --libc=*)
      libc=${1#*=}
      shift
      ;;
    -h|--help)
      sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "build-gles-arm64.sh: unknown option: $1" >&2
      exit 2
      ;;
    *)
      [ -z "$out" ] || { echo "build-gles-arm64.sh: unexpected argument: $1" >&2; exit 2; }
      out=$1
      shift
      ;;
  esac
done

case "$libc" in
  musl|glibc) ;;
  *) echo "build-gles-arm64.sh: unsupported --libc '$libc' (expected musl or glibc)" >&2; exit 2 ;;
esac

here=$(cd "$(dirname "$0")" && pwd)
out=${out:-out/gles-arm64-$libc}
src=${ARM64_GLES_SRC:-${TMPDIR:-/tmp}/h5box-gles-arm64-src}

egl_registry=${EGL_REGISTRY_COMMIT:-00de6df1cc738a7a9e138680273363cde5345123}
gl_registry=${OPENGL_REGISTRY_COMMIT:-6af574a14089ccfee87efe230ebcdd8742859813}
alpine_url="https://dl-cdn.alpinelinux.org/alpine/v3.22/main/aarch64"
debian_url="https://deb.debian.org/debian/pool/main"

command -v wayland-scanner >/dev/null || { echo "build-gles-arm64.sh: wayland-scanner not found (install libwayland-bin)" >&2; exit 1; }
command -v curl >/dev/null || { echo "build-gles-arm64.sh: curl not found" >&2; exit 1; }
if command -v aarch64-linux-gnu-nm >/dev/null; then
  NM=aarch64-linux-gnu-nm
elif command -v llvm-nm >/dev/null; then
  NM=llvm-nm
else
  NM=nm
fi
if command -v aarch64-linux-gnu-readelf >/dev/null; then
  READELF=aarch64-linux-gnu-readelf
elif command -v llvm-readelf >/dev/null; then
  READELF=llvm-readelf
else
  READELF=readelf
fi

if [ "$libc" = "musl" ]; then
  command -v clang >/dev/null || { echo "build-gles-arm64.sh: clang not found for --libc musl" >&2; exit 1; }
  command -v ld.lld >/dev/null || { echo "build-gles-arm64.sh: ld.lld not found for --libc musl (install lld)" >&2; exit 1; }
else
  command -v aarch64-linux-gnu-gcc >/dev/null || { echo "build-gles-arm64.sh: aarch64-linux-gnu-gcc not found for --libc glibc" >&2; exit 1; }
  command -v ar >/dev/null || { echo "build-gles-arm64.sh: ar not found for unpacking .deb" >&2; exit 1; }
fi

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    mkdir -p "$(dirname "$2")"
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

unpack_deb() { # deb dest
  _tmp="$build/deb-unpack"
  rm -rf "$_tmp"
  mkdir -p "$_tmp" "$2"
  (cd "$_tmp" && ar x "$1")
  for _d in "$_tmp"/data.tar.*; do
    [ -f "$_d" ] && tar -xf "$_d" -C "$2"
  done
  rm -rf "$_tmp"
}

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
build="$out/.build"
sysroot="$build/sysroot"
khr="$src/khronos"
rm -rf "$build" "$out/lib" "$out/bin" "$out/licenses"
mkdir -p "$build" "$sysroot" "$out/lib/pkgconfig" "$out/bin" "$out/licenses"
log="$out/build.log"
: >"$log"
start=$(date +%s)

step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-gles-arm64.sh: failed, see $log" >&2; exit 1; }
}

# Khronos headers at the exact commits and SHA-256 digests of build-gles.sh.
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

# Target AArch64 sysroot (Alpine v3.22 musl or Debian 12 bookworm glibc).
if [ "$libc" = "musl" ]; then
  while read -r pkg sum; do
    fetch "$alpine_url/$pkg" "$src/alpine/$pkg" "$sum"
    tar -xzf "$src/alpine/$pkg" -C "$sysroot" 2>/dev/null || tar -xf "$src/alpine/$pkg" -C "$sysroot"
  done <<EOF
musl-1.2.5-r13.apk d616c430bcbe0bf452b7f6ea2669f2cad14e85644a7599f4f495115d021742ef
musl-dev-1.2.5-r13.apk 9d100736f645f15c01da723c9bafd8a843ae847ef4334aa4c0f53405dcfa4dff
linux-headers-6.14.2-r0.apk 08bc7264055d4ceca249e21f47875ccd7ae2dc7eaf49e235a83b1059e06d9089
wayland-libs-client-1.23.1-r3.apk 9481b11de37951462cf26a8309e410346455f67b17f7f2d48f0d2326c522ebee
wayland-libs-egl-1.23.1-r3.apk dad019588a636c5e7a632db8f62e8d5a2c760da91eef8b75b08ab3842c276875
wayland-dev-1.23.1-r3.apk 4b22b29fe001b51d0524467fbecd0610ebefe00e1902da2170834d29c40f1d32
wayland-protocols-1.44-r0.apk c8099f09f838f313e521c49089b44d2fabc31f65faee5bc39fd3ed45f7a9bb7e
libffi-3.8.2-r0.apk e29da42c85b8c3cbc4dfd08c9926b23c2e7ee98a84be6724b50b22208da3109a
EOF
  rm -f "$sysroot"/.PKGINFO "$sysroot"/.SIGN.* "$sysroot"/.trigger "$sysroot"/.post-* "$sysroot"/.pre-*
  xdg_xml="$sysroot/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml"
  cc_compile() {
    clang --target=aarch64-alpine-linux-musl --sysroot="$sysroot" -isystem "$sysroot/usr/include" "$@"
  }
  cc_link_so() {
    clang --target=aarch64-alpine-linux-musl --sysroot="$sysroot" -fuse-ld=lld -nostdlib \
      -shared -Wl,-z,defs -Wl,--no-undefined \
      "$sysroot/usr/lib/crti.o" "$@" -L"$sysroot/lib" -L"$sysroot/usr/lib" -lc "$sysroot/usr/lib/crtn.o"
  }
  cc_link_bin() {
    clang --target=aarch64-alpine-linux-musl --sysroot="$sysroot" -fuse-ld=lld -nostdlib \
      -pie -Wl,--dynamic-linker=/lib/ld-musl-aarch64.so.1 -Wl,-rpath-link,"$sysroot/usr/lib:$sysroot/lib" \
      "$sysroot/usr/lib/Scrt1.o" "$sysroot/usr/lib/crti.o" "$@" -L"$sysroot/lib" -L"$sysroot/usr/lib" -lc "$sysroot/usr/lib/crtn.o"
  }
else
  while read -r rel sum; do
    base=$(basename "$rel")
    fetch "$debian_url/$rel" "$src/debian/$base" "$sum"
    unpack_deb "$src/debian/$base" "$sysroot"
  done <<EOF
g/glibc/libc6_2.36-9+deb12u14_arm64.deb 01f4330719fd4f65580e16ea5a0527f372fca750e8f588d26deaf09f2d3b1cf4
g/glibc/libc6-dev_2.36-9+deb12u14_arm64.deb 8bc395bf2ee9939f1a6ae395f974cffdcf541d98f99adfe89ce7e4bef36d159e
l/linux/linux-libc-dev_6.1.176-1_arm64.deb eeca5ec13bed7206f8171fab9a48e84119dcc20cc79557f104628447a524ad10
w/wayland/libwayland-client0_1.21.0-1_arm64.deb ae390cc04c2eb1de90b9a6373505b22c730ada5e72daa50c507b7f99c12faf06
w/wayland/libwayland-egl1_1.21.0-1_arm64.deb c08124a4d9af24f058b45c88867a84697882e755ea94965795d152fe26fe57c9
w/wayland/libwayland-dev_1.21.0-1_arm64.deb 932405c58195d299495230792e374ad304adadf3d3ffdc07eda3466b756adc33
w/wayland/libwayland-egl-backend-dev_1.21.0-1_arm64.deb 0974da94059371e67e93d61398853c9967d0cc34cd7745b6d47d3aa47b88815d
w/wayland-protocols/wayland-protocols_1.31-1_all.deb 562996db023320a80dad09a7aeb074186d9f3ec80d36f672e24596813bb4a580
libf/libffi/libffi8_3.4.4-1_arm64.deb 80b5c36177dc0e29d531c7eddbed3cc7355cb490e49f8cfa5959572d161f27b3
EOF
  # Debian's /usr/lib/aarch64-linux-gnu/libc.so script references /lib/aarch64-linux-gnu/... (resolved inside --sysroot).
  xdg_xml="$sysroot/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml"
  cc_compile() {
    aarch64-linux-gnu-gcc --sysroot="$sysroot" -isystem "$sysroot/usr/include/aarch64-linux-gnu" -isystem "$sysroot/usr/include" "$@"
  }
  cc_link_so() {
    aarch64-linux-gnu-gcc --sysroot="$sysroot" -shared -Wl,-z,defs -Wl,--no-undefined \
      -L"$sysroot/usr/lib/aarch64-linux-gnu" -L"$sysroot/lib/aarch64-linux-gnu" "$@" -lpthread
  }
  cc_link_bin() {
    aarch64-linux-gnu-gcc --sysroot="$sysroot" -fPIE -pie \
      -Wl,--dynamic-linker=/lib/ld-linux-aarch64.so.1 \
      -Wl,-rpath-link,"$sysroot/usr/lib/aarch64-linux-gnu:$sysroot/lib/aarch64-linux-gnu" \
      -L"$sysroot/usr/lib/aarch64-linux-gnu" -L"$sysroot/lib/aarch64-linux-gnu" "$@"
  }
fi

# Generate Wayland protocol sources.
step protocol wayland-scanner client-header "$here/gles/h5box-gpu-v1.xml" "$build/h5box-gpu-v1-client-protocol.h"
step protocol wayland-scanner private-code "$here/gles/h5box-gpu-v1.xml" "$build/h5box-gpu-v1-protocol.c"

cc_compile_lib() {
  cc_compile -O2 -fPIC -mno-outline-atomics -fvisibility=hidden \
    -DH5_SHARED -DWL_EGL_PLATFORM \
    '-DGL_APICALL=__attribute__((visibility("default")))' \
    '-DEGLAPI=__attribute__((visibility("default")))' \
    -I"$khr" -I"$build" -I"$here/gles" "$@"
}

for f in ring gles2 egl; do
  step "$f.c" cc_compile_lib -Wall -Wextra -Werror -c "$here/gles/$f.c" -o "$build/$f.o"
done
step protocol cc_compile_lib -c "$build/h5box-gpu-v1-protocol.c" -o "$build/h5box-gpu-v1-protocol.o"

# eglGetProcAddress table: every gl* and egl* function defined by gles2.o and egl.o (plus eglGetProcAddress itself).
{
  echo '/* Written by tools/toolchain/build-gles-arm64.sh: the functions eglGetProcAddress gives, by name. */'
  echo '#define EGL_EGLEXT_PROTOTYPES 1'
  echo '#define GL_GLEXT_PROTOTYPES 1'
  echo '#include <EGL/egl.h>'
  echo '#include <EGL/eglext.h>'
  echo '#include <GLES2/gl2.h>'
  echo '#include <GLES2/gl2ext.h>'
  echo '#include <GLES3/gl3.h>'
  echo '#include <string.h>'
  echo 'static const struct { const char *name; __eglMustCastToProperFunctionPointerType f; } procs[] = {'
  {
    $NM --defined-only "$build/gles2.o" "$build/egl.o" | awk '$2 == "T" && $3 ~ /^(gl|egl)[A-Z]/ { print $3 }'
    echo 'eglGetProcAddress'
  } | sort -u | awk '{ printf "  {\"%s\", (__eglMustCastToProperFunctionPointerType)%s},\n", $1, $1 }'
  echo '};'
  echo 'EGLAPI __eglMustCastToProperFunctionPointerType EGLAPIENTRY eglGetProcAddress(const char *name) {'
  echo '  for (size_t i = 0; name && i < sizeof procs / sizeof procs[0]; i++)'
  echo '    if (!strcmp(procs[i].name, name)) return procs[i].f;'
  echo '  return NULL;'
  echo '}'
} >"$build/procs.c"
step procs cc_compile_lib -Wall -Wextra -Werror -c "$build/procs.c" -o "$build/procs.o"

# Linker version scripts: expose public GLES/EGL APIs + only the 13 internal ring/state glue symbols for libEGL.so.1.
cat >"$build/libGLESv2.map" <<'EOF'
{
  global:
    gl*;
    h5_connect;
    h5_begin;
    h5_end;
    h5_wait;
    h5_flush;
    h5_ring_id;
    h5_pos;
    h5_wait_tail;
    h5_current;
    h5_gl_init;
    h5_gl_current;
    h5_gl_free;
    h5_gl_changes;
  local:
    *;
};
EOF
cat >"$build/libEGL.map" <<'EOF'
{
  global:
    egl*;
  local:
    *;
};
EOF

step libGLESv2.so.2 cc_link_so -Wl,-soname,libGLESv2.so.2 -Wl,--version-script,"$build/libGLESv2.map" \
  "$build/ring.o" "$build/gles2.o" -o "$out/lib/libGLESv2.so.2"
ln -sf libGLESv2.so.2 "$out/lib/libGLESv2.so"

step libEGL.so.1 cc_link_so -Wl,-soname,libEGL.so.1 -Wl,--version-script,"$build/libEGL.map" \
  "$build/egl.o" "$build/procs.o" "$build/h5box-gpu-v1-protocol.o" \
  -L"$out/lib" -Wl,--no-as-needed -lGLESv2 -lwayland-client -o "$out/lib/libEGL.so.1"
ln -sf libEGL.so.1 "$out/lib/libEGL.so"

# Verify exported symbol tables and shared-library dependencies.
$NM -D --defined-only "$out/lib/libGLESv2.so.2" | awk '$2 == "T" { sub(/@.*/, "", $3); print $3 }' | sort -u >"$build/gles-exported.txt"
grep -o 'GL_APIENTRY gl[A-Za-z0-9_]*' "$khr/GLES3/gl3.h" | cut -d' ' -f2 | sort -u >"$build/gles30.txt"
missing=$(comm -23 "$build/gles30.txt" "$build/gles-exported.txt")
[ -z "$missing" ] || { echo "build-gles-arm64.sh: libGLESv2.so.2 lacks OpenGL ES 3.0's:" $missing >&2; exit 1; }

# Verify no hidden internal symbols leaked from libGLESv2.so.2.
leaked_gles=$($NM -D --defined-only "$out/lib/libGLESv2.so.2" | awk '
  { sub(/@.*/, "", $3); if ($3 !~ /^gl[A-Z]/ && $3 !~ /^h5_(connect|begin|end|wait|flush|ring_id|pos|wait_tail|current|gl_init|gl_current|gl_free|gl_changes)$/ && $3 !~ /^_/) print $3 }')
[ -z "$leaked_gles" ] || { echo "build-gles-arm64.sh: unexpected exports in libGLESv2.so.2:" $leaked_gles >&2; exit 1; }

# Verify libEGL.so.1 exports all EGL 1.5 entrypoints, has NO duplicate ring/gl definitions, and depends on libGLESv2.so.2.
$NM -D --defined-only "$out/lib/libEGL.so.1" | awk '$2 == "T" { sub(/@.*/, "", $3); print $3 }' | sort -u >"$build/egl-exported.txt"
grep -o 'EGLAPIENTRY egl[A-Za-z0-9_]*' "$khr/EGL/egl.h" | cut -d' ' -f2 | sort -u >"$build/egl15.txt"
missing_egl=$(comm -23 "$build/egl15.txt" "$build/egl-exported.txt")
[ -z "$missing_egl" ] || { echo "build-gles-arm64.sh: libEGL.so.1 lacks EGL 1.5's:" $missing_egl >&2; exit 1; }
leaked_egl=$($NM -D --defined-only "$out/lib/libEGL.so.1" | awk '{ sub(/@.*/, "", $3); if ($3 !~ /^egl[A-Z]/ && $3 !~ /^_/) print $3 }')
[ -z "$leaked_egl" ] || { echo "build-gles-arm64.sh: unexpected exports in libEGL.so.1:" $leaked_egl >&2; exit 1; }
$READELF -d "$out/lib/libEGL.so.1" | grep -q 'SONAME.*\[libEGL\.so\.1\]' || { echo "build-gles-arm64.sh: bad SONAME on libEGL.so.1" >&2; exit 1; }
$READELF -d "$out/lib/libEGL.so.1" | grep -q 'NEEDED.*\[libGLESv2\.so\.2\]' || { echo "build-gles-arm64.sh: libEGL.so.1 missing DT_NEEDED libGLESv2.so.2" >&2; exit 1; }
$READELF -d "$out/lib/libGLESv2.so.2" | grep -q 'SONAME.*\[libGLESv2\.so\.2\]' || { echo "build-gles-arm64.sh: bad SONAME on libGLESv2.so.2" >&2; exit 1; }

# Self-check dynamically-linked AArch64 fixtures: gles2-demo and gles3-check (not committed to git).
step xdg-shell wayland-scanner client-header "$xdg_xml" "$build/xdg-shell-client-protocol.h"
step xdg-shell wayland-scanner private-code "$xdg_xml" "$build/xdg-shell-protocol.c"

bin_cflags="-O2 -fPIE -mno-outline-atomics -I$khr -I$build"
# shellcheck disable=SC2086
step gles2-demo cc_compile $bin_cflags -Wall -Werror -c "$here/gles/gles2-demo.c" -o "$build/gles2-demo.o"
# shellcheck disable=SC2086
step gles2-demo cc_compile $bin_cflags -c "$build/xdg-shell-protocol.c" -o "$build/xdg-shell-protocol.o"
step gles2-demo cc_link_bin "$build/gles2-demo.o" "$build/xdg-shell-protocol.o" \
  -L"$out/lib" -lEGL -lGLESv2 -lwayland-client -lwayland-egl -lm -o "$out/bin/gles2-demo"

# shellcheck disable=SC2086
step gles3-check cc_compile $bin_cflags -Wall -Werror -c "$here/gles/gles3-check.c" -o "$build/gles3-check.o"
step gles3-check cc_link_bin "$build/gles3-check.o" \
  -L"$out/lib" -lEGL -lGLESv2 -o "$out/bin/gles3-check"

# pkg-config files.
cat >"$out/lib/pkgconfig/glesv2.pc" <<'EOF'
prefix=/usr
libdir=${prefix}/lib
includedir=${prefix}/include

Name: glesv2
Description: h5box's OpenGL ES 2.0 and 3.0 library (on WebGL 2, through the GPU worker)
Version: 3.0
Libs: -L${libdir} -lGLESv2
Cflags: -I${includedir}
EOF
cat >"$out/lib/pkgconfig/egl.pc" <<'EOF'
prefix=/usr
libdir=${prefix}/lib
includedir=${prefix}/include

Name: egl
Description: h5box's EGL 1.5 (Wayland, surfaceless, pbuffers)
Version: 1.5
Requires.private: glesv2 wayland-client wayland-egl
Libs: -L${libdir} -lEGL
Cflags: -I${includedir} -DWL_EGL_PLATFORM
EOF

for f in EGL/egl.h GLES2/gl2.h GLES2/gl2platform.h KHR/khrplatform.h; do
  echo "== $f"
  sed -n '1,/\*\//p' "$khr/$f"
done >"$out/licenses/khronos-headers.txt"

(
  cd "$out"
  sha256sum lib/libGLESv2.so.2 lib/libEGL.so.1 bin/gles2-demo bin/gles3-check >SHA256SUMS
)

{
  echo "target: aarch64-linux-$libc"
  echo "EGL-Registry $egl_registry Apache-2.0 AND MIT https://github.com/KhronosGroup/EGL-Registry"
  echo "OpenGL-Registry $gl_registry MIT AND Apache-2.0 https://github.com/KhronosGroup/OpenGL-Registry"
  echo "gles exports: $(wc -l <"$build/gles-exported.txt") (GLES 3.0 required: $(wc -l <"$build/gles30.txt"))"
  echo "egl exports: $(wc -l <"$build/egl-exported.txt") (EGL 1.5 required: $(wc -l <"$build/egl15.txt"))"
  echo
  for f in "$out/lib/libGLESv2.so.2" "$out/lib/libEGL.so.1" "$out/bin/gles2-demo" "$out/bin/gles3-check"; do
    echo "$(wc -c <"$f") $(basename "$f")"
  done
} >"$out/versions.txt"

rm -rf "$build"
echo "arm64-$libc: libGLESv2.so.2 ($(wc -c <"$out/lib/libGLESv2.so.2") B), libEGL.so.1 ($(wc -c <"$out/lib/libEGL.so.1") B)," \
  "gles2-demo ($(wc -c <"$out/bin/gles2-demo") B), gles3-check ($(wc -c <"$out/bin/gles3-check") B), $(($(date +%s) - start)) s"
