#!/usr/bin/env bash
# Builds the C kernels three times from one source: x86_64 and aarch64 static musl ELF, and wasm32-wasi.
# Needs zig 0.14 or later (any install; `pip install ziglang` works: ZIG="python3 -m ziglang").
set -euo pipefail
cd "$(dirname "$0")"
ZIG=${ZIG:-zig}
TARGETS=${BENCH_TARGETS:-"x86_64-linux-musl aarch64-linux-musl wasm32-wasi"}
mkdir -p out
for t in $TARGETS; do
  case "$t" in
    wasm32-wasi)
      $ZIG cc -O2 -s -target wasm32-wasi -msimd128 c/kernels.c -o out/kernels.wasm -lm
      ;;
    *)
      $ZIG cc -O2 -s -static -target "$t" c/kernels.c -o "out/kernels.$t" -lm
      ;;
  esac
done
ls -l out
