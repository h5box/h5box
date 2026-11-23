# The h5box C toolchain: clang and wasm-ld with the upstream WALI target
# (wasm32-unknown-linux-muslwali), the wali-musl libc as a static sysroot, and
# the compiler-rt builtins. It follows the recipe of the WALI repository
# (toolchains/wali.toml, Makefile: compiler, libc) at the versions pinned below.
# C++ (wali-c++) has libc++ and libc++abi without exceptions, and with
# WebAssembly exceptions for wali-c++ -fwasm-exceptions.
#
#   tools/toolchain/build-image.sh                  build the image
#   tools/toolchain/run.sh wali-cc -O2 -o hello.wasm hello.c
#
# See docs/toolchain.md.

# The compiler and the sources of its C++ runtime libraries go together.
ARG LLVM_VERSION=23.1.4

# --- LLVM: the official release archive, only what compiling C needs ------------
FROM ubuntu:24.04 AS llvm
ARG LLVM_VERSION
ARG LLVM_SHA256=25d814fda50d5fb0084b42be09605d8b1595d49d5e2e03a3345d7e112ff6f9f3
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils \
 && rm -rf /var/lib/apt/lists/*
RUN set -eux; \
    major="${LLVM_VERSION%%.*}"; \
    curl -fsSL -o /tmp/llvm.tar.xz \
      "https://github.com/llvm/llvm-project/releases/download/llvmorg-${LLVM_VERSION}/LLVM-${LLVM_VERSION}-Linux-X64.tar.xz"; \
    echo "${LLVM_SHA256}  /tmp/llvm.tar.xz" | sha256sum -c -; \
    mkdir -p /opt/llvm; \
    tar -xJf /tmp/llvm.tar.xz -C /opt/llvm --strip-components=1 --no-same-owner --wildcards \
      "*/bin/clang-${major}" '*/bin/clang' '*/bin/clang++' '*/bin/clang-cpp' \
      '*/bin/lld' '*/bin/wasm-ld' \
      '*/bin/llvm-ar' '*/bin/llvm-ranlib' '*/bin/llvm-nm' \
      '*/bin/llvm-objcopy' '*/bin/llvm-strip' '*/bin/llvm-objdump' \
      "*/lib/clang/${major}/include"; \
    rm /tmp/llvm.tar.xz

# --- Linux UAPI headers: a pinned kernel.org release, x86-64 ---------------------
# WALI uses the x86-64 structure layouts, so these are the x86 headers, made the
# way Alpine Linux makes its linux-headers package (make headers, keep the .h
# files) with patches/linux-uapi-*.patch applied: Alpine's two fixes for living
# next to musl, and the WALI target's long width and lack of x86 assembly.
FROM ubuntu:24.04 AS uapi
ARG LINUX_VERSION=6.18.63
ARG LINUX_SHA256=81764a545072d160748beff4d9de2e7d95aa9f16e8261110288f067a2cc61d71
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils make gcc libc6-dev patch \
 && rm -rf /var/lib/apt/lists/*
COPY patches/linux-uapi-*.patch /tmp/patches/
RUN set -eux; \
    curl -fsSL -o /tmp/linux.tar.xz \
      "https://cdn.kernel.org/pub/linux/kernel/v${LINUX_VERSION%%.*}.x/linux-${LINUX_VERSION}.tar.xz"; \
    echo "${LINUX_SHA256}  /tmp/linux.tar.xz" | sha256sum -c -; \
    mkdir /tmp/linux; \
    tar -xJf /tmp/linux.tar.xz -C /tmp/linux --strip-components=1 --no-same-owner; \
    cd /tmp/linux; \
    for p in /tmp/patches/linux-uapi-*.patch; do patch -p1 --no-backup-if-mismatch <"$p"; done; \
    make -s ARCH=x86_64 headers; \
    mkdir -p /opt/uapi; \
    cp -a usr/include /opt/uapi/; \
    find /opt/uapi/include -type f ! -name '*.h' -delete; \
    rm -rf /tmp/linux /tmp/linux.tar.xz /tmp/patches

# --- the C toolchain --------------------------------------------------------------
FROM ubuntu:24.04 AS c
# make, git and a host gcc for build systems that compile helper programs for
# the build machine (BusyBox's kconfig, for one); cmake for libraries that
# build with nothing else (Mbed TLS 4).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git make cmake gcc libc6-dev bzip2 xz-utils patch file python3 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=llvm /opt/llvm /opt/llvm
ENV PATH=/opt/wali/bin:/opt/llvm/bin:$PATH

# wali-musl: musl with every syscall as a wali.SYS_* import. Same config.mak as
# WALI's Makefile (musl_config), with two additions below; crt objects and
# libraries are also staged under lib/wasm32-linux-muslwali, where the clang
# driver looks for them. patches/ holds h5box's fixes on top of the pinned
# commit (wali-musl-dlopen.patch: dlopen() asks the h5box runtime). Stock musl
# also installs libcrypt, libutil, libxnet and libresolv as empty archives (all
# of it is in libc.a); wali-musl leaves them out, so -lcrypt or -lresolv failed.
# - -fvisibility=default: the WebAssembly driver compiles with hidden
#   visibility unless told otherwise, and a program linked to export its
#   symbols for the libraries it loads (wali-cc -rdynamic) exported none of
#   the libc's. musl marks its internal symbols hidden itself; a program
#   linked the usual way gets the same code.
# - __wali_printscan_enable_long_double: without it, wali-musl's printf, scanf
#   and strtold abort on long double (to keep the soft-float code out of
#   programs). libc-printscan-long-double.a, which held these objects built
#   with it, stays as an empty archive, so that -lc-printscan-long-double
#   (GNU coreutils' build) still links.
ARG WALI_MUSL_REPO=https://github.com/arjunr2/wali-musl
ARG WALI_MUSL_COMMIT=243ec00c3ffb910375db487d7eb24ea76d1e2c9f
COPY patches/wali-musl-*.patch /tmp/patches/
RUN set -eux; \
    git clone --quiet "${WALI_MUSL_REPO}" /tmp/wali-musl; \
    cd /tmp/wali-musl; \
    git checkout --quiet --detach "${WALI_MUSL_COMMIT}"; \
    for p in /tmp/patches/wali-musl-*.patch; do git apply "$p"; done; \
    printf '%s\n' \
      'SHARED_LIBS =' \
      'COMPILER_BIN = /opt/llvm/bin' \
      'AR = $(COMPILER_BIN)/$(CROSS_COMPILE)ar' \
      'RANLIB = $(COMPILER_BIN)/$(CROSS_COMPILE)ranlib' \
      'CC = $(COMPILER_BIN)/clang' \
      'ARCH = wasm32' \
      'CROSS_COMPILE = llvm-' \
      'prefix = /opt/wali/sysroot' \
      'bindir = /opt/wali/sysroot/bin' \
      'CFLAGS += -fvisibility=default' \
      'CPPFLAGS = -D__wali_printscan_enable_long_double' \
      > config.mak; \
    make -j"$(nproc)" install >/dev/null; \
    cd /opt/wali/sysroot/lib; \
    for l in crypt util xnet resolv c-printscan-long-double; do llvm-ar rc "lib$l.a"; done; \
    mkdir -p wasm32-linux-muslwali; \
    for f in *.o *.a; do ln -s "../$f" "wasm32-linux-muslwali/$f"; done; \
    rm -rf /tmp/wali-musl /tmp/patches

# The Linux UAPI headers (linux/, asm/, asm-generic/, mtd/, ...) join musl's.
# The one file both have is linux/futex.h: wali-musl's is a subset of the
# kernel's, with the same values.
COPY --from=uapi /opt/uapi/include/ /opt/wali/sysroot/include/

# compiler-rt builtins: WALI takes the wasm32 builtins of the wasi-sdk release
# built with the same LLVM major (wasi-sdk 34 = LLVM 23) and adds wali_rt.o
# (WALI: toolchains/rt_builtins/update.sh). wasi-sdk's carry debug info (DWARF
# with its build machine's paths), which a program that links one of them
# kept, through prepare-wasm too: with long double in printf, about 23 KB in
# every program that prints. It is stripped; the code is the same.
ARG WASI_SDK_VERSION=34
ARG WASI_SDK_RT_SHA256=eee3e634dcf71aa22b1333391623cf5c9965a637dc428a27b1a858c026c587f1
COPY wali_rt.c /tmp/wali_rt.c
RUN set -eux; \
    major="$(clang -dumpversion | cut -d. -f1)"; \
    dir="/opt/llvm/lib/clang/${major}/lib/wasm32-unknown-linux-muslwali"; \
    mkdir -p "$dir"; \
    curl -fsSL -o /tmp/rt.tar.gz \
      "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${WASI_SDK_VERSION}/libclang_rt-${WASI_SDK_VERSION}.0.tar.gz"; \
    echo "${WASI_SDK_RT_SHA256}  /tmp/rt.tar.gz" | sha256sum -c -; \
    tar -xzOf /tmp/rt.tar.gz "libclang_rt-${WASI_SDK_VERSION}.0/wasm32-unknown-wasi/libclang_rt.builtins.a" \
      > "$dir/libclang_rt.builtins.a"; \
    llvm-objcopy --strip-debug "$dir/libclang_rt.builtins.a"; \
    clang --target=wasm32-unknown-linux-muslwali --sysroot=/opt/wali/sysroot -pthread -O2 \
      -c /tmp/wali_rt.c -o /tmp/wali_rt.o; \
    llvm-ar rcs "$dir/libclang_rt.builtins.a" /tmp/wali_rt.o; \
    rm /tmp/rt.tar.gz /tmp/wali_rt.c /tmp/wali_rt.o

COPY wali-cc wali-configure /opt/wali/bin/
RUN chmod 755 /opt/wali/bin/*

# Build systems that honour the environment pick the toolchain up from here;
# Makefiles that set CC themselves need it on the command line.
ENV CC=wali-cc \
    AR=llvm-ar \
    RANLIB=llvm-ranlib \
    NM=llvm-nm \
    STRIP=llvm-strip \
    OBJCOPY=llvm-objcopy \
    OBJDUMP=llvm-objdump \
    WALI_SYSROOT=/opt/wali/sysroot
WORKDIR /work

# --- libc++ and libc++abi, from the same LLVM release's sources -----------------
# Static, threads on, exceptions off (wali-c++ passes -fno-exceptions): no
# unwinder is built, and a program with exception-handling instructions
# cannot go through Asyncify (fork, setjmp). RTTI and iostreams work.
# libc++abi is also merged into libc++.a. C++ code needs
# patches/wali-musl-cxx-pthread-t.patch in the libc.
# Built twice: for programs, and position-independent with default
# visibility (/opt/libcxx-pic) for shared libraries (wali-c++ -shared links
# it). Both have the same headers; the build checks that.
# Twice more with WebAssembly exceptions (/opt/libcxx-eh, /opt/libcxx-eh-pic;
# wali-c++ -fwasm-exceptions links them): the legacy encoding (try/catch,
# LLVM's default for this target), which Asyncify takes; LLVM's libunwind for
# WebAssembly (Unwind-wasm.c, which builds only with LIBUNWIND_HIDE_SYMBOLS),
# merged into libc++abi as that is into libc++; type_info compares the names
# where the addresses differ (_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION=2:
# each shared library has its own copy, -Bsymbolic); an uncaught exception
# says what it was before abort(). The same C++ headers again (libunwind's
# are not installed: C++ code does not include them). libunwind's assembly
# files make empty objects for WebAssembly, which wasm-ld warns about: they go.
FROM c AS libcxx
ARG LLVM_VERSION
ARG LLVM_SRC_SHA256=819ecf7351f1a66f76b2d701d8942faaf5faeb324cb90c9d5b090de142434bb2
RUN set -eux; \
    src="llvm-project-${LLVM_VERSION}.src"; \
    curl -fsSL -o /tmp/llvm-src.tar.xz \
      "https://github.com/llvm/llvm-project/releases/download/llvmorg-${LLVM_VERSION}/${src}.tar.xz"; \
    echo "${LLVM_SRC_SHA256}  /tmp/llvm-src.tar.xz" | sha256sum -c -; \
    mkdir /tmp/llvm; \
    tar -xJf /tmp/llvm-src.tar.xz -C /tmp/llvm --strip-components=1 --no-same-owner \
      "$src/runtimes" "$src/libcxx" "$src/libcxxabi" "$src/libunwind" "$src/libc" "$src/cmake" "$src/llvm/cmake" \
      "$src/llvm/utils/llvm-lit" "$src/third-party"; \
    rm /tmp/llvm-src.tar.xz; \
    t=wasm32-unknown-linux-muslwali; \
    runtimes() { \
      flags="--target=$t --sysroot=/opt/wali/sysroot -pthread${2:+ $2}"; \
      cmake -S /tmp/llvm/runtimes -B /tmp/build \
        -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
        -DCMAKE_C_COMPILER=clang -DCMAKE_CXX_COMPILER=clang++ \
        -DCMAKE_C_COMPILER_TARGET=$t -DCMAKE_CXX_COMPILER_TARGET=$t \
        -DCMAKE_AR=/opt/llvm/bin/llvm-ar -DCMAKE_RANLIB=/opt/llvm/bin/llvm-ranlib \
        -DCMAKE_C_FLAGS="$flags" -DCMAKE_CXX_FLAGS="$flags" \
        -DCMAKE_C_COMPILER_WORKS=ON -DCMAKE_CXX_COMPILER_WORKS=ON \
        -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$1" \
        -DLLVM_ENABLE_RUNTIMES="libcxx;libcxxabi" \
        -DLIBCXX_ENABLE_SHARED=OFF -DLIBCXXABI_ENABLE_SHARED=OFF \
        -DLIBCXX_ENABLE_EXCEPTIONS=OFF -DLIBCXXABI_ENABLE_EXCEPTIONS=OFF \
        -DLIBCXX_ENABLE_THREADS=ON -DLIBCXX_HAS_PTHREAD_API=ON \
        -DLIBCXXABI_ENABLE_THREADS=ON -DLIBCXXABI_HAS_PTHREAD_API=ON \
        -DLIBCXX_HAS_MUSL_LIBC=ON -DLIBCXX_CXX_ABI=libcxxabi -DLIBCXX_ENABLE_STATIC_ABI_LIBRARY=ON \
        -DLIBCXXABI_USE_LLVM_UNWINDER=OFF -DLIBCXXABI_SILENT_TERMINATE=ON \
        -DLIBCXX_USE_COMPILER_RT=ON -DLIBCXXABI_USE_COMPILER_RT=ON \
        -DLIBCXX_ENABLE_TIME_ZONE_DATABASE=OFF -DLIBCXX_ENABLE_ABI_LINKER_SCRIPT=OFF \
        -DLIBCXX_INCLUDE_TESTS=OFF -DLIBCXX_INCLUDE_BENCHMARKS=OFF -DLIBCXXABI_INCLUDE_TESTS=OFF \
        ${3:-} >/tmp/cmake.log; \
      cmake --build /tmp/build -j"$(nproc)" >/tmp/build.log; \
      cmake --install /tmp/build >/dev/null; \
      rm -rf /tmp/build; \
    }; \
    runtimes /opt/libcxx; \
    runtimes /opt/libcxx-pic "-fPIC -fvisibility=default" -DCMAKE_POSITION_INDEPENDENT_CODE=ON; \
    ehflags="-fwasm-exceptions -D_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION=2"; \
    eh="-DLLVM_ENABLE_RUNTIMES=libcxx;libcxxabi;libunwind \
      -DLIBCXX_ENABLE_EXCEPTIONS=ON -DLIBCXXABI_ENABLE_EXCEPTIONS=ON -DLIBCXXABI_SILENT_TERMINATE=OFF \
      -DLIBCXXABI_USE_LLVM_UNWINDER=ON -DLIBCXXABI_ENABLE_STATIC_UNWINDER=ON \
      -DLIBUNWIND_ENABLE_SHARED=OFF -DLIBUNWIND_ENABLE_THREADS=ON -DLIBUNWIND_USE_COMPILER_RT=ON -DLIBUNWIND_HIDE_SYMBOLS=ON"; \
    runtimes /opt/libcxx-eh "$ehflags" "$eh"; \
    runtimes /opt/libcxx-eh-pic "$ehflags -fPIC -fvisibility=default" "$eh -DCMAKE_POSITION_INDEPENDENT_CODE=ON"; \
    for a in /opt/libcxx-eh*/lib/libc++.a /opt/libcxx-eh*/lib/libc++abi.a /opt/libcxx-eh*/lib/libunwind.a; do \
      llvm-ar d "$a" UnwindRegistersRestore.S.o UnwindRegistersSave.S.o; \
    done; \
    diff -r /opt/libcxx/include /opt/libcxx-pic/include; \
    for d in libcxx-eh libcxx-eh-pic; do diff -r /opt/libcxx/include/c++ "/opt/$d/include/c++"; done; \
    rm -rf /tmp/llvm /tmp/*.log

# --- the toolchain image: C and C++ ---------------------------------------------
# meson and ninja (dav1d builds with nothing else) and pkg-config (FFmpeg's
# configure finds most libraries with it); bison (libxkbcommon's keymap
# parser) and expat's headers (wayland-scanner, built for this machine) for
# build-wayland.sh; gperf (fontconfig's table of object names) for build-foot.sh.
FROM c
RUN apt-get update \
 && apt-get install -y --no-install-recommends meson ninja-build pkgconf bison libexpat1-dev gperf \
 && rm -rf /var/lib/apt/lists/*
# The clang driver looks for C++ headers in include/c++/v1 and links -lc++
# -lc++abi from lib/wasm32-linux-muslwali, with -fwasm-exceptions from its eh
# subdirectory first; wali-c++ -shared takes them from lib/pic (lib/pic/eh).
COPY --from=libcxx /opt/libcxx/include/c++ /opt/wali/sysroot/include/c++
COPY --from=libcxx /opt/libcxx/lib/libc++.a /opt/libcxx/lib/libc++abi.a /opt/wali/sysroot/lib/
COPY --from=libcxx /opt/libcxx-pic/lib/libc++.a /opt/libcxx-pic/lib/libc++abi.a /opt/wali/sysroot/lib/pic/
RUN set -eux; \
    cd /opt/wali/sysroot/lib; \
    for l in libc++.a libc++abi.a; do ln -s "../$l" "wasm32-linux-muslwali/$l"; done; \
    ln -s wali-cc /opt/wali/bin/wali-c++
COPY --from=libcxx /opt/libcxx-eh/lib/libc++.a /opt/libcxx-eh/lib/libc++abi.a /opt/libcxx-eh/lib/libunwind.a \
     /opt/wali/sysroot/lib/eh/
COPY --from=libcxx /opt/libcxx-eh-pic/lib/libc++.a /opt/libcxx-eh-pic/lib/libc++abi.a /opt/libcxx-eh-pic/lib/libunwind.a \
     /opt/wali/sysroot/lib/pic/eh/
RUN set -eux; \
    cd /opt/wali/sysroot/lib; \
    mkdir wasm32-linux-muslwali/eh; \
    for l in libc++.a libc++abi.a libunwind.a; do ln -s "../../eh/$l" "wasm32-linux-muslwali/eh/$l"; done
ENV CXX=wali-c++
# webgpu-headers' webgpu.h (BSD-3-Clause), the API h5box's libwebgpu implements (tools/toolchain/webgpu,
# docs/webgpu.md), and its licence: #include <webgpu/webgpu.h> finds it. The last layer: the ones above keep
# their cache.
ARG WEBGPU_HEADERS_COMMIT=a1dc77409bb2b8bd80540cbf4b8db219e123e909
ARG WEBGPU_H_SHA256=0314dc40d4641dfe9638ae82071926c0a4136a4bf525c54098b58be345e9b4ed
ARG WEBGPU_HEADERS_LICENSE_SHA256=17420d366df90c474bd70ad474694956cdb7fc64be70387a49a45458c4152d22
RUN set -eux; \
    url="https://raw.githubusercontent.com/webgpu-native/webgpu-headers/$WEBGPU_HEADERS_COMMIT"; \
    h=/opt/wali/sysroot/include/webgpu/webgpu.h; \
    l=/opt/wali/sysroot/share/licenses/webgpu-headers/LICENSE; \
    mkdir -p "$(dirname "$h")" "$(dirname "$l")"; \
    curl -fsSL -o "$h" "$url/webgpu.h"; \
    curl -fsSL -o "$l" "$url/LICENSE"; \
    echo "$WEBGPU_H_SHA256  $h" | sha256sum -c -; \
    echo "$WEBGPU_HEADERS_LICENSE_SHA256  $l" | sha256sum -c -
