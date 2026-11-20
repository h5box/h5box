#!/bin/sh
# C++ exceptions (question 10), in the C toolchain image from the repository
# root (C++ libraries without exceptions are tests/programs/dl's now: the image
# has a position-independent libc++):
#
#   LLVM_SRC=/work/src/llvm-project-23.1.4.src.tar.xz tools/toolchain/run.sh prototypes/dynamic-loading/build-cxx.sh [out-dir]
#
# From the same LLVM sources as the image's libc++ (tools/toolchain/Dockerfile):
#   out/cxx-eh/       libc++, libc++abi and libunwind with WebAssembly exceptions (not PIC)
#   out/cxxexc.wasm   c/cxxexc.cpp with exceptions
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/out}
mkdir -p "$out/probe"
out=$(cd "$out" && pwd)
log="$out/probe/cxx.log"
: >"$log"
c="$here/c"
llvm=/opt/llvm/bin
sysroot=/opt/wali/sysroot
t=wasm32-unknown-linux-muslwali
T="--target=$t --sysroot=$sysroot"
try() {
  name=$1
  shift
  echo "-- $name: $*" >>"$log"
  if "$@" >>"$log" 2>&1; then echo "   ok      $name" | tee -a "$log"; return 0; fi
  echo "   FAILED  $name" | tee -a "$log"
  return 1
}
src=/tmp/llvm
rm -rf "$src"
mkdir -p "$src"
v=23.1.4
tar -xJf "$LLVM_SRC" -C "$src" --strip-components=1 --no-same-owner \
  "llvm-project-$v.src/runtimes" "llvm-project-$v.src/libcxx" "llvm-project-$v.src/libcxxabi" \
  "llvm-project-$v.src/libunwind" "llvm-project-$v.src/libc" "llvm-project-$v.src/cmake" \
  "llvm-project-$v.src/llvm/cmake" "llvm-project-$v.src/llvm/utils/llvm-lit" "llvm-project-$v.src/third-party"

# The image's configuration (Dockerfile, stage libcxx), with exceptions:
# libunwind's Unwind-wasm.c, libc++abi's personality and __cxa_throw.
eh="-fwasm-exceptions -mllvm -wasm-use-legacy-eh"
try libcxx-eh cmake -S "$src/runtimes" -B /tmp/b-eh -G Ninja \
  -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
  -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ \
  -DCMAKE_C_COMPILER_TARGET=$t -DCMAKE_CXX_COMPILER_TARGET=$t \
  -DCMAKE_AR=$llvm/llvm-ar -DCMAKE_RANLIB=$llvm/llvm-ranlib \
  -DCMAKE_C_FLAGS="--sysroot=$sysroot -pthread $eh" -DCMAKE_CXX_FLAGS="--sysroot=$sysroot -pthread $eh" \
  -DCMAKE_C_COMPILER_WORKS=ON -DCMAKE_CXX_COMPILER_WORKS=ON \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$out/cxx-eh" \
  -DLIBCXX_ENABLE_SHARED=OFF -DLIBCXXABI_ENABLE_SHARED=OFF \
  -DLIBCXX_ENABLE_THREADS=ON -DLIBCXX_HAS_PTHREAD_API=ON \
  -DLIBCXXABI_ENABLE_THREADS=ON -DLIBCXXABI_HAS_PTHREAD_API=ON \
  -DLIBCXX_HAS_MUSL_LIBC=ON -DLIBCXX_CXX_ABI=libcxxabi \
  -DLIBCXX_USE_COMPILER_RT=ON -DLIBCXXABI_USE_COMPILER_RT=ON \
  -DLIBCXX_ENABLE_TIME_ZONE_DATABASE=OFF -DLIBCXX_ENABLE_ABI_LINKER_SCRIPT=OFF \
  -DLIBCXX_INCLUDE_TESTS=OFF -DLIBCXX_INCLUDE_BENCHMARKS=OFF -DLIBCXXABI_INCLUDE_TESTS=OFF \
  -DLLVM_ENABLE_RUNTIMES="libcxx;libcxxabi;libunwind" \
  -DLIBCXX_ENABLE_EXCEPTIONS=ON -DLIBCXXABI_ENABLE_EXCEPTIONS=ON -DLIBCXXABI_USE_LLVM_UNWINDER=ON \
  -DLIBUNWIND_ENABLE_SHARED=OFF -DLIBUNWIND_ENABLE_THREADS=ON -DLIBUNWIND_USE_COMPILER_RT=ON -DLIBUNWIND_HIDE_SYMBOLS=ON \
  -DLIBCXXABI_ENABLE_STATIC_UNWINDER=ON -DLIBCXX_ENABLE_STATIC_ABI_LIBRARY=ON &&
  try libcxx-eh-build cmake --build /tmp/b-eh -j"${JOBS:-16}" && try libcxx-eh-install cmake --install /tmp/b-eh
ls -l "$out/cxx-eh/lib" >>"$log" 2>&1
try cxxexc.wasm $llvm/clang++ $T -O2 -pthread $eh -nostdinc++ -isystem "$out/cxx-eh/include/c++/v1" \
  -nostdlib++ -o "$out/cxxexc.wasm" "$c/cxxexc.cpp" -L"$out/cxx-eh/lib" -lc++ -lc++abi -lunwind \
  --no-wasm-opt -Wl,--shared-memory -Wl,--export-memory -Wl,--max-memory=2147483648 -Wl,--export-table \
  -Wl,--table-base=2 -Wl,-z,stack-size=1048576
try cxxexc-imports sh -c "$llvm/llvm-objdump -h '$out/cxxexc.wasm' >'$out/probe/cxxexc-sections.txt'"
rm -rf "$src" /tmp/b-eh
ls -l "$out"/cxxexc.wasm 2>&1 | tee -a "$log"
