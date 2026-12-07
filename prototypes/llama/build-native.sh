#!/usr/bin/env bash
# Builds native Linux x86-64 CPU reference llama.cpp on the host.
# Usage: build-native.sh <llama-src-dir> <build-dir> <out-dir>
set -euo pipefail

if [ "$#" -lt 3 ] || [ -z "$1" ] || [ -z "$2" ] || [ -z "$3" ]; then
  echo "Usage: $0 <llama-src-dir> <build-dir> <out-dir>" >&2
  exit 2
fi

SRC=$1
BUILD=$2
OUT=$3
JOBS=${JOBS:-16}

mkdir -p "$BUILD" "$OUT"

cmake -S "$SRC" -B "$BUILD" \
  -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=ON \
  -DGGML_OPENMP=OFF \
  -DGGML_WEBGPU=OFF \
  -DLLAMA_OPENSSL=OFF \
  -DLLAMA_SUBPROCESS=OFF \
  -DLLAMA_BUILD_COMMON=ON \
  -DLLAMA_BUILD_TOOLS=ON \
  -DLLAMA_BUILD_SERVER=ON \
  -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF \
  -DLLAMA_BUILD_APP=OFF \
  -DLLAMA_USE_PREBUILT_UI=OFF

cmake --build "$BUILD" -j "$JOBS" --target llama-cli llama-bench llama-perplexity llama-server

for t in llama-cli llama-bench llama-perplexity llama-server; do
  cp "$BUILD/bin/$t" "$OUT/$t"
done
ls -lh "$OUT"
