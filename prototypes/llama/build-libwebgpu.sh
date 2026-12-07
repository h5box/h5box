#!/bin/sh
# Builds a compute-only libwebgpu.a (no Wayland surface needed for llama.cpp) from h5box's
# tools/toolchain/webgpu/wgpu.c and tools/toolchain/gles/ring.c, plus a DawnConfig.cmake
# exposing dawn-headers' include/webgpu_upstream and libwebgpu.a as dawn::webgpu_dawn.
# Runs inside h5box-toolchain:sc3 with /repo mounted to h5box and /dawn to dawn-headers.
set -eu

REPO=${REPO:-/repo}
DAWN=${DAWN:-/dawn}
OUT=${1:-/work/webgpu-lib}
HEADER=/opt/wali/sysroot/include/webgpu/webgpu.h

mkdir -p "$OUT"
BUILD="$OUT/build"
rm -rf "$BUILD"
mkdir -p "$BUILD"

CFLAGS="-O2 -I$REPO/tools/toolchain/gles -I$REPO/tools/toolchain/webgpu"

wali-cc $CFLAGS -Wall -Wextra -Werror -c "$REPO/tools/toolchain/gles/ring.c" -o "$BUILD/ring.o"
wali-cc $CFLAGS -Wall -Wextra -Werror -c "$REPO/tools/toolchain/webgpu/wgpu.c" -o "$BUILD/wgpu.o"

# Stub wgpuInstanceCreateSurface so every webgpu.h symbol is satisfied without linking Wayland.
cat >"$BUILD/surface-stub.c" <<'EOF'
#include <stddef.h>
#include <webgpu/webgpu.h>
WGPU_EXPORT WGPUSurface wgpuInstanceCreateSurface(WGPUInstance instance, WGPUSurfaceDescriptor const *descriptor) {
  (void)instance;
  (void)descriptor;
  return NULL;
}
EOF
wali-cc $CFLAGS -Wall -Wextra -Werror -c "$BUILD/surface-stub.c" -o "$BUILD/surface-stub.o"

# Generate wgpuGetProcAddress table from all defined wgpu* symbols
{
  echo '#include <string.h>'
  echo '#include <webgpu/webgpu.h>'
  echo 'static const struct { const char *name; WGPUProc f; } procs[] = {'
  llvm-nm --defined-only "$BUILD/wgpu.o" "$BUILD/surface-stub.o" | awk '$2 == "T" && $3 ~ /^wgpu[A-Z]/ && $3 != "wgpuGetProcAddress" { print $3 }' | sort -u |
    awk '{ printf "  {\"%s\", (WGPUProc)%s},\n", $1, $1 }'
  echo '};'
  echo 'WGPU_EXPORT WGPUProc wgpuGetProcAddress(WGPUStringView name) {'
  echo '  size_t n = name.length == WGPU_STRLEN ? (name.data ? strlen(name.data) : 0) : name.length;'
  echo '  for (size_t i = 0; name.data && i < sizeof procs / sizeof procs[0]; i++)'
  echo '    if (strlen(procs[i].name) == n && !memcmp(procs[i].name, name.data, n)) return procs[i].f;'
  echo '  return NULL;'
  echo '}'
} >"$BUILD/procs.c"
wali-cc $CFLAGS -Wall -Werror -c "$BUILD/procs.c" -o "$BUILD/procs.o"

# Verify every symbol declared in webgpu.h is defined
llvm-nm --defined-only "$BUILD/wgpu.o" "$BUILD/surface-stub.o" "$BUILD/procs.o" | awk '$2 == "T" { print $3 }' | sort -u >"$BUILD/defined.txt"
grep -o 'WGPU_EXPORT [^;]* wgpu[A-Za-z0-9_]*(' "$HEADER" | sed 's/.* \(wgpu[A-Za-z0-9_]*\)($/\1/' | sort -u >"$BUILD/declared.txt"
missing=$(comm -23 "$BUILD/declared.txt" "$BUILD/defined.txt")
if [ -n "$missing" ]; then
  echo "build-libwebgpu.sh: missing symbols: $missing" >&2
  exit 1
fi

rm -f "$OUT/libwebgpu.a"
llvm-ar rcs "$OUT/libwebgpu.a" "$BUILD/wgpu.o" "$BUILD/surface-stub.o" "$BUILD/procs.o" "$BUILD/ring.o"

cat >"$OUT/DawnConfig.cmake" <<EOF
add_library(dawn::webgpu_dawn INTERFACE IMPORTED)
set_target_properties(dawn::webgpu_dawn PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES "$DAWN/include/webgpu_upstream"
    INTERFACE_LINK_LIBRARIES "$OUT/libwebgpu.a"
)
EOF

echo "Built $OUT/libwebgpu.a ($(wc -c <"$OUT/libwebgpu.a") bytes) and $OUT/DawnConfig.cmake"
