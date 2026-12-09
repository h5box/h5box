#!/usr/bin/env bash
# Cross-compiles the h5box AArch64 Vulkan ICD (libvulkan_h5box.so) and writes SHA256SUMS.
# Output defaults to demo/apps/arm64-vulkan (gitignored; never commit compiled .so binaries).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
OUT_DIR="${1:-$ROOT_DIR/demo/apps/arm64-vulkan}"
CC="${AARCH64_CC:-aarch64-linux-gnu-gcc}"

mkdir -p "$OUT_DIR"

"$CC" -shared -fPIC -O2 -Wall -Wextra -Werror \
  -std=c11 \
  -fvisibility=hidden \
  -I/usr/include \
  -Wl,--version-script="$SCRIPT_DIR/h5vk.map" \
  -Wl,-soname,libvulkan_h5box.so \
  -o "$OUT_DIR/libvulkan_h5box.so" \
  "$SCRIPT_DIR/h5vk_ring.c" \
  "$SCRIPT_DIR/h5vk_icd.c" \
  -lpthread

cp "$SCRIPT_DIR/h5box_icd.json" "$OUT_DIR/h5box_icd.json"

(cd "$OUT_DIR" && sha256sum libvulkan_h5box.so h5box_icd.json > SHA256SUMS)

RAW_BYTES=$(stat -c%s "$OUT_DIR/libvulkan_h5box.so")
GZ_BYTES=$(gzip -c -9 "$OUT_DIR/libvulkan_h5box.so" | wc -c)
echo "Built $OUT_DIR/libvulkan_h5box.so: ${RAW_BYTES} bytes raw, ${GZ_BYTES} bytes gzip -9"

# Print highest required glibc symbol version for portability verification (target <= GLIBC_2.34 / 2.17).
aarch64-linux-gnu-readelf --version-info "$OUT_DIR/libvulkan_h5box.so" 2>/dev/null \
  | grep -oE 'GLIBC_[0-9]+\.[0-9]+' | sort -uV | sed 's/^/  requires: /' || true
