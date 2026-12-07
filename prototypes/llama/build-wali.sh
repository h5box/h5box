#!/usr/bin/env bash
# Builds llama.cpp for h5box WALI (CPU wasm-simd128 + threads + WebGPU via libwebgpu).
# Runs inside h5box-toolchain:sc3 with:
#   /repo -> h5box repo
#   /src  -> llama.cpp source tree (already patched)
#   /dawn -> dawn-headers
#   /work -> writable workspace containing /work/webgpu-lib
set -euo pipefail

REPO=${REPO:-/repo}
SRC=${SRC:-/src}
WORK=${WORK:-/work}
BUILD=${BUILD:-$WORK/build-wali}
OUT=${OUT:-$WORK/out/wali}
JOBS=${JOBS:-16}
OPENSSL_DIR=${OPENSSL_DIR:-}

mkdir -p "$BUILD" "$OUT"

WALI_CFLAGS="-O3 -msimd128"
WALI_CXXFLAGS="-O3 -msimd128 -fwasm-exceptions"
WALI_LDFLAGS="-fwasm-exceptions -Wl,--fatal-warnings -Wl,--max-memory=4294967296 -Wl,-z,stack-size=8388608"

EXTRA_CMAKE=()
if [ -n "$OPENSSL_DIR" ] && [ -f "$OPENSSL_DIR/lib/libssl.a" ]; then
  EXTRA_CMAKE+=(
    -DLLAMA_OPENSSL=ON
    -DOPENSSL_ROOT_DIR="$OPENSSL_DIR"
    -DOPENSSL_INCLUDE_DIR="$OPENSSL_DIR/include"
    -DOPENSSL_SSL_LIBRARY="$OPENSSL_DIR/lib/libssl.a"
    -DOPENSSL_CRYPTO_LIBRARY="$OPENSSL_DIR/lib/libcrypto.a"
  )
else
  EXTRA_CMAKE+=(-DLLAMA_OPENSSL=OFF)
fi

cmake -S "$SRC" -B "$BUILD" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$REPO/prototypes/llama/wali-toolchain.cmake" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_SKIP_RPATH=ON \
  -DCMAKE_BUILD_WITH_INSTALL_RPATH=ON \
  -DCMAKE_C_FLAGS="$WALI_CFLAGS" \
  -DCMAKE_CXX_FLAGS="$WALI_CXXFLAGS" \
  -DCMAKE_EXE_LINKER_FLAGS="$WALI_LDFLAGS" \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=OFF \
  -DGGML_OPENMP=OFF \
  -DGGML_LLAMAFILE=OFF \
  -DGGML_WEBGPU=ON \
  -DDawn_DIR="$WORK/webgpu-lib" \
  -DLLAMA_SUBPROCESS=OFF \
  -DLLAMA_BUILD_NUMBER=13034 \
  -DLLAMA_TOOLS_INSTALL=OFF \
  -DLLAMA_BUILD_COMMON=ON \
  -DLLAMA_BUILD_TOOLS=ON \
  -DLLAMA_BUILD_SERVER=ON \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF \
  -DLLAMA_BUILD_APP=OFF \
  -DLLAMA_USE_PREBUILT_UI=ON \
  -DLLAMA_UI_GZIP=OFF \
  "${EXTRA_CMAKE[@]}"

cmake --build "$BUILD" -j "$JOBS" --target llama-cli llama-server llama-bench llama-perplexity

# Also link the 4-in-1 combined binary (llama-cli + llama-server + llama-bench + llama-perplexity)
echo "=== Linking combined one-binary (llama.raw.wasm) ==="
# Extract link libraries for llama-cli, llama-server, llama-bench, llama-perplexity
# Order matters for static libraries: tool-impl -> server-context/llama-ui/mtmd -> llama-common -> cpp-httplib -> llama -> ggml -> backends -> libwebgpu
ONEBIN_OBJ="$BUILD/llama-onebin.o"
wali-c++ $WALI_CXXFLAGS -std=c++17 \
  -I"$SRC/include" -I"$SRC/ggml/include" -I"$SRC/common" -I"$BUILD/common" \
  -c "$REPO/prototypes/llama/llama-onebin.cpp" -o "$ONEBIN_OBJ"

OPENSSL_LIBS=""
if [ -n "$OPENSSL_DIR" ] && [ -f "$OPENSSL_DIR/lib/libssl.a" ]; then
  OPENSSL_LIBS="$OPENSSL_DIR/lib/libssl.a $OPENSSL_DIR/lib/libcrypto.a"
fi

# Collect static libs produced by the CMake build
LIBS=(
  "$BUILD/tools/cli/libllama-cli-impl.a"
  "$BUILD/tools/server/libllama-server-impl.a"
  "$BUILD/tools/server/libserver-context.a"
  "$BUILD/tools/llama-bench/libllama-bench-impl.a"
  "$BUILD/tools/perplexity/libllama-perplexity-impl.a"
  "$BUILD/ui/apps/chat/libllama-ui.a"
  "$BUILD/tools/mtmd/libmtmd.a"
  "$BUILD/common/libllama-common.a"
  "$BUILD/common/libllama-common-base.a"
  "$BUILD/vendor/cpp-httplib/libcpp-httplib.a"
  "$BUILD/src/libllama.a"
  "$BUILD/ggml/src/libggml.a"
  "$BUILD/ggml/src/ggml-webgpu/libggml-webgpu.a"
  "$BUILD/ggml/src/libggml-cpu.a"
  "$BUILD/ggml/src/libggml-base.a"
  "$WORK/webgpu-lib/libwebgpu.a"
)
# Add any extra vendor static libs if present (e.g. hash, miniaudio, etc.)
for extra in "$BUILD"/vendor/*/*.a; do
  [ -f "$extra" ] || continue
  case "$extra" in
    */libcpp-httplib.a) continue ;;
    *) LIBS+=("$extra") ;;
  esac
done

wali-c++ $WALI_CXXFLAGS $WALI_LDFLAGS \
  "$ONEBIN_OBJ" \
  "${LIBS[@]}" \
  $OPENSSL_LIBS \
  -o "$OUT/llama.raw.wasm"

for t in llama-cli llama-server llama-bench llama-perplexity; do
  cp "$BUILD/bin/$t" "$OUT/$t.raw.wasm"
done

ls -lh "$OUT"/*.raw.wasm
