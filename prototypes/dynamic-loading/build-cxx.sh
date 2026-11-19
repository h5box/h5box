#!/bin/sh
# C++ for side modules and C++ exceptions (questions 1 and 10), in the C
# toolchain image from the repository root, after build.sh:
#
#   LLVM_SRC=/work/src/llvm-project-23.1.4.src.tar.xz tools/toolchain/run.sh prototypes/dynamic-loading/build-cxx.sh [out-dir]
#
# From the same LLVM sources as the image's libc++ (tools/toolchain/Dockerfile):
#   out/cxx-pic/      libc++.a and libc++abi.a, position-independent, no exceptions
#   out/cxx-eh/       libc++, libc++abi and libunwind with WebAssembly exceptions (not PIC)
# and with them:
#   out/lib/libcxx.so        a C++ side module with the PIC libc++ linked in
#   out/lib/libc++.so        the PIC libc++ and libc++abi as a shared library
#   out/lib/libcxx-dyn.so    the side module again, needing libc++.so instead
#   out/cxxexc.wasm          c/cxxexc.cpp with exceptions
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/out}
mkdir -p "$out/lib" "$out/probe" "$out/obj"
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

# The image's configuration (Dockerfile, stage libcxx), with the differences given.
runtimes() { # build-dir install-dir flags cmake-args...
  b=$1 i=$2 f=$3
  shift 3
  cmake -S "$src/runtimes" -B "$b" -G Ninja \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
    -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ \
    -DCMAKE_C_COMPILER_TARGET=$t -DCMAKE_CXX_COMPILER_TARGET=$t \
    -DCMAKE_AR=$llvm/llvm-ar -DCMAKE_RANLIB=$llvm/llvm-ranlib \
    -DCMAKE_C_FLAGS="--sysroot=$sysroot -pthread $f" -DCMAKE_CXX_FLAGS="--sysroot=$sysroot -pthread $f" \
    -DCMAKE_C_COMPILER_WORKS=ON -DCMAKE_CXX_COMPILER_WORKS=ON \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$i" \
    -DLIBCXX_ENABLE_SHARED=OFF -DLIBCXXABI_ENABLE_SHARED=OFF \
    -DLIBCXX_ENABLE_THREADS=ON -DLIBCXX_HAS_PTHREAD_API=ON \
    -DLIBCXXABI_ENABLE_THREADS=ON -DLIBCXXABI_HAS_PTHREAD_API=ON \
    -DLIBCXX_HAS_MUSL_LIBC=ON -DLIBCXX_CXX_ABI=libcxxabi \
    -DLIBCXX_USE_COMPILER_RT=ON -DLIBCXXABI_USE_COMPILER_RT=ON \
    -DLIBCXX_ENABLE_TIME_ZONE_DATABASE=OFF -DLIBCXX_ENABLE_ABI_LINKER_SCRIPT=OFF \
    -DLIBCXX_INCLUDE_TESTS=OFF -DLIBCXX_INCLUDE_BENCHMARKS=OFF -DLIBCXXABI_INCLUDE_TESTS=OFF "$@" &&
    cmake --build "$b" -j"${JOBS:-16}" && cmake --install "$b"
}

# 1. Position-independent, no exceptions: what C++ side modules link (numpy's C++ parts).
try libcxx-pic runtimes /tmp/b-pic "$out/cxx-pic" "-fPIC -fvisibility=default" \
  -DLLVM_ENABLE_RUNTIMES="libcxx;libcxxabi" -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
  -DLIBCXX_ENABLE_EXCEPTIONS=OFF -DLIBCXXABI_ENABLE_EXCEPTIONS=OFF -DLIBCXXABI_USE_LLVM_UNWINDER=OFF \
  -DLIBCXXABI_SILENT_TERMINATE=ON -DLIBCXX_ENABLE_STATIC_ABI_LIBRARY=ON
side() {
  $llvm/clang++ $T -shared -nostdlib -pthread -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,-Bsymbolic -Wl,--shared-memory \
    -Wl,--max-memory=4294967296 -Wl,--export-if-defined=__wasm_call_ctors -Wl,--export-if-defined=__wasm_init_tls -Wl,--export-if-defined=__tls_size -Wl,--export-if-defined=__tls_align -Wl,--export-if-defined=__tls_base "$@" "$($llvm/clang $T -print-libgcc-file-name)"
}
pic="$llvm/clang++ $T -O2 -pthread -fPIC -fvisibility=default -fno-exceptions -nostdinc++ -isystem $out/cxx-pic/include/c++/v1"
try libcxx.o $pic -c "$c/libcxx.cpp" -o "$out/obj/libcxx-pic.o"
# libc++.a has libc++abi merged in (both archives define __cxa_bad_cast). Without -Bsymbolic the weak
# definitions in the module (inline functions, operator new) became imports and stayed unresolved.
try libcxx.so side -o "$out/lib/libcxx.so" "$out/obj/libcxx-pic.o" "$out/cxx-pic/lib/libc++.a"
try libc++.so side -o "$out/lib/libc++.so" -Wl,--whole-archive "$out/cxx-pic/lib/libc++.a" -Wl,--no-whole-archive
# Where the symbols libcxx.o needs are defined, and with what visibility.
: >"$out/probe/libcxx-symbols.txt"
for s in __init_copy_ctor_external __emplace_back_slow_path _Znwj; do
  echo "== $s" >>"$out/probe/libcxx-symbols.txt"
  $llvm/llvm-objdump -t "$out/cxx-pic/lib/libc++.a" "$out/cxx-pic/lib/libc++abi.a" 2>/dev/null | grep -- "$s" >>"$out/probe/libcxx-symbols.txt"
  $llvm/llvm-objdump -t "$out/obj/libcxx-pic.o" | grep -- "$s" >>"$out/probe/libcxx-symbols.txt"
done
try libcxx-dyn.so side -o "$out/lib/libcxx-dyn.so" "$out/obj/libcxx-pic.o" "$out/lib/libc++.so" -Wl,-rpath,'$ORIGIN'

# 2. WebAssembly exceptions: libunwind's Unwind-wasm.c, libc++abi's personality and __cxa_throw.
eh="-fwasm-exceptions -mllvm -wasm-use-legacy-eh"
try libcxx-eh runtimes /tmp/b-eh "$out/cxx-eh" "$eh" \
  -DLLVM_ENABLE_RUNTIMES="libcxx;libcxxabi;libunwind" \
  -DLIBCXX_ENABLE_EXCEPTIONS=ON -DLIBCXXABI_ENABLE_EXCEPTIONS=ON -DLIBCXXABI_USE_LLVM_UNWINDER=ON \
  -DLIBUNWIND_ENABLE_SHARED=OFF -DLIBUNWIND_ENABLE_THREADS=ON -DLIBUNWIND_USE_COMPILER_RT=ON -DLIBUNWIND_HIDE_SYMBOLS=ON \
  -DLIBCXXABI_ENABLE_STATIC_UNWINDER=ON -DLIBCXX_ENABLE_STATIC_ABI_LIBRARY=ON
ls -l "$out/cxx-eh/lib" >>"$log" 2>&1
try cxxexc.wasm $llvm/clang++ $T -O2 -pthread $eh -nostdinc++ -isystem "$out/cxx-eh/include/c++/v1" \
  -nostdlib++ -o "$out/cxxexc.wasm" "$c/cxxexc.cpp" -L"$out/cxx-eh/lib" -lc++ -lc++abi -lunwind \
  --no-wasm-opt -Wl,--shared-memory -Wl,--export-memory -Wl,--max-memory=2147483648 -Wl,--export-table \
  -Wl,--table-base=2 -Wl,-z,stack-size=1048576
try cxxexc-imports sh -c "$llvm/llvm-objdump -h '$out/cxxexc.wasm' >'$out/probe/cxxexc-sections.txt'"
rm -rf "$src" /tmp/b-pic /tmp/b-eh
ls -l "$out"/lib/*c++* "$out"/lib/libcxx* "$out"/cxxexc.wasm 2>&1 | tee -a "$log"
