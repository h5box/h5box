#!/bin/sh
# Builds llama.cpp for h5box: one program, llama.wasm, that is llama-cli, llama-server, llama-bench and
# llama-perplexity (tools/toolchain/llama/onebin.cpp picks one by argv[0], or by its first argument), on the CPU
# (wasm-simd128, threads) and on WebGPU (ggml-webgpu on h5box's libwebgpu, tools/toolchain/webgpu). Runs inside the
# toolchain image, sc3 or later:
#
#   tools/toolchain/run.sh tools/toolchain/build-llama.sh [out-dir]
#   node tools/prepare-wasm.mjs out/llama/llama.wasm demo/apps/llama.wasm
#
# (prepare-wasm without -O, as for other programs this big: it only adds the signal checks; llama.wasm neither forks
# nor uses setjmp, so no Asyncify.) The commands are links to it (tools/userland.mjs).
#
# Sources are downloaded and checked into $LLAMA_SRC (default: src/) and built there, without the network after that:
# llama.cpp at a pinned commit (git, the commit checked) with patches/llama-wali.patch; its chat page prebuilt, as
# its releases have it (the archive llama.cpp's build would download, pinned here by sha256, so that the build does
# not); webgpu.hpp's dawn-headers (the version llama.cpp's own WASI build uses); OpenSSL, for llama-cli -hf and other
# HTTPS downloads. out-dir (default: out/llama) receives llama.wasm, licenses/, versions.txt (versions, licences,
# sources, sha256, size) and the build logs. Two builds in clean directories give the same bytes (checked:
# docs/llama.md); SOURCE_DATE_EPOCH is the llama.cpp commit's time and file names are mapped to fixed ones.
#
# Choices (docs/llama.md has the numbers):
# - LLAMA_SUBPROCESS=OFF and the patch's ggml.c guard: nothing forks, so the program needs no Asyncify.
# - LLAMA_UI_GZIP=OFF: the chat page's files plain, since the portal does not pass Accept-Encoding on.
# - 4 GiB of memory at most, an 8 MiB main stack; --fatal-warnings, as a call through a wrong signature traps.
# - libwebgpu without surfaces (no Wayland): wgpuInstanceCreateSurface returns NULL.
set -eu

llama_tag=${LLAMA_TAG:-b13034}
llama_commit=${LLAMA_COMMIT:-04a0341f21138bd25e19bc04ecfd4df38dd0866f}
ui_sha256=${LLAMA_UI_SHA256:-099e4891f610caa2801a404da0ae0e7f95af83a9c3294bc57bb59202cd290dc9}
dawn_version=${DAWN_VERSION:-v20260908.214631}
dawn_commit=${DAWN_COMMIT:-94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655}
dawn_sha256=${DAWN_SHA256:-b8fad919ef0fe396aff97d0910844884d73f4dc8ab139da59623a7fadefa9b76}
dawn_license_sha256=${DAWN_LICENSE_SHA256:-0493f897193af1796d5054659f45ec7d4c5af648fa67a99f01d30e55cc805abc}
openssl_version=${OPENSSL_VERSION:-3.5.9}
openssl_sha256=${OPENSSL_SHA256:-603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a}
out=${1:-out/llama}
src=${LLAMA_SRC:-src}
jobs=${JOBS:-$(nproc)}
header=/opt/wali/sysroot/include/webgpu/webgpu.h

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
[ -f "$header" ] || { echo "no $header: the toolchain image is older than h5box-toolchain:g12" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
rm -rf "$out/licenses"
mkdir -p "$out/licenses"
log="$out/build.log"
: >"$log"
start=$(date +%s)
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-llama.sh: failed, see $log" >&2; exit 1; }
}
fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

# llama.cpp: GitHub's archives of a tag are not promised to keep their bytes; the commit is the pin.
llama="$src/llama.cpp-$llama_tag"
rm -rf "$llama"
git init -q "$llama"
git -C "$llama" fetch -q --depth 1 https://github.com/ggml-org/llama.cpp "$llama_commit"
git -C "$llama" checkout -q --detach FETCH_HEAD
[ "$(git -C "$llama" rev-parse HEAD)" = "$llama_commit" ] || { echo "llama.cpp: not commit $llama_commit" >&2; exit 1; }
git -C "$llama" apply "$here/patches/llama-wali.patch"
SOURCE_DATE_EPOCH=$(git -C "$llama" log -1 --format=%ct)
export SOURCE_DATE_EPOCH

fetch "https://huggingface.co/buckets/ggml-org/llama-ui/resolve/$llama_tag/dist.tar.gz?download=true" \
  "$src/llama-ui-$llama_tag.tar.gz" "$ui_sha256"
mkdir -p "$llama/ui/apps/chat/dist"
tar -xzf "$src/llama-ui-$llama_tag.tar.gz" -C "$llama/ui/apps/chat/dist"

fetch "https://github.com/google/dawn/releases/download/$dawn_version/dawn-headers-$dawn_commit.tar.gz" \
  "$src/dawn-headers-$dawn_commit.tar.gz" "$dawn_sha256"
dawn="$src/dawn-headers-$dawn_commit"
rm -rf "$dawn"
mkdir -p "$dawn"
tar -xzf "$src/dawn-headers-$dawn_commit.tar.gz" -C "$dawn" --strip-components=1
[ -d "$dawn/include/webgpu_upstream" ] || { echo "dawn-headers: no include/webgpu_upstream" >&2; exit 1; }
# The archive has no licence text: Dawn's, at the same commit.
fetch "https://raw.githubusercontent.com/google/dawn/$dawn_commit/LICENSE" "$src/dawn-$dawn_commit-LICENSE" "$dawn_license_sha256"

fetch "https://github.com/openssl/openssl/releases/download/openssl-$openssl_version/openssl-$openssl_version.tar.gz" \
  "$src/openssl-$openssl_version.tar.gz" "$openssl_sha256"

# Source and build directories as fixed names in the program (assertion messages carry __FILE__).
map="-ffile-prefix-map=$src=/src -ffile-prefix-map=$here=/h5box/tools/toolchain"

# OpenSSL, static, as tools/toolchain/build-python.sh configures it. It records its build directory,
# install prefix and compiler flags in the library, so it is built at a fixed path in the container
# and installed under a fixed prefix through DESTDIR.
prefix="$src/llama-deps/usr/local"
rm -rf "$src/llama-deps"
openssl="/tmp/openssl-$openssl_version"
rm -rf "$openssl"
tar -xzf "$src/openssl-$openssl_version.tar.gz" -C /tmp
(
  cd "$openssl"
  CC=wali-cc AR=llvm-ar RANLIB=llvm-ranlib ./Configure linux-generic32 no-asm no-shared no-dso no-engine no-async \
    no-afalgeng no-tests no-docs --prefix=/usr/local --libdir=lib --openssldir=/etc/ssl -O2 -fvisibility=hidden
  make -j"$jobs" build_libs
  make install_dev DESTDIR="$src/llama-deps"
) >"$out/openssl.log" 2>&1 || { tail -30 "$out/openssl.log" >&2; exit 1; }

# libwebgpu for compute: the ring (gles/ring.c) and wgpu.c, without surface.c (Wayland).
webgpu="$src/llama-webgpu"
rm -rf "$webgpu"
mkdir -p "$webgpu"
cflags="-O2 $map -I$here/gles -I$here/webgpu"
# shellcheck disable=SC2086 # $cflags are words
step ring.c wali-cc $cflags -Wall -Wextra -Werror -c "$here/gles/ring.c" -o "$webgpu/ring.o"
# shellcheck disable=SC2086
step wgpu.c wali-cc $cflags -Wall -Wextra -Werror -c "$here/webgpu/wgpu.c" -o "$webgpu/wgpu.o"
cat >"$webgpu/surface.c" <<'EOF'
/* Written by tools/toolchain/build-llama.sh: no surfaces in llama.wasm. */
#include <stddef.h>
#include <webgpu/webgpu.h>
WGPU_EXPORT WGPUSurface wgpuInstanceCreateSurface(WGPUInstance instance, WGPUSurfaceDescriptor const *descriptor) {
  (void)instance;
  (void)descriptor;
  return NULL;
}
EOF
# shellcheck disable=SC2086
step surface.c wali-cc $cflags -Wall -Wextra -Werror -c "$webgpu/surface.c" -o "$webgpu/surface.o"
{
  echo '/* Written by tools/toolchain/build-llama.sh: the functions wgpuGetProcAddress gives, by name. */'
  echo '#include <string.h>'
  echo '#include <webgpu/webgpu.h>'
  echo 'static const struct { const char *name; WGPUProc f; } procs[] = {'
  llvm-nm --defined-only "$webgpu/wgpu.o" "$webgpu/surface.o" | awk '$2 == "T" && $3 ~ /^wgpu[A-Z]/ && $3 != "wgpuGetProcAddress" { print $3 }' | sort -u |
    awk '{ printf "  {\"%s\", (WGPUProc)%s},\n", $1, $1 }'
  echo '};'
  echo 'WGPU_EXPORT WGPUProc wgpuGetProcAddress(WGPUStringView name) {'
  echo '  size_t n = name.length == WGPU_STRLEN ? (name.data ? strlen(name.data) : 0) : name.length;'
  echo '  for (size_t i = 0; name.data && i < sizeof procs / sizeof procs[0]; i++)'
  echo '    if (strlen(procs[i].name) == n && !memcmp(procs[i].name, name.data, n)) return procs[i].f;'
  echo '  return NULL;'
  echo '}'
} >"$webgpu/procs.c"
# shellcheck disable=SC2086
step procs.c wali-cc $cflags -Wall -Werror -c "$webgpu/procs.c" -o "$webgpu/procs.o"
llvm-nm --defined-only "$webgpu/wgpu.o" "$webgpu/surface.o" "$webgpu/procs.o" | awk '$2 == "T" { print $3 }' | sort -u >"$webgpu/defined.txt"
grep -o 'WGPU_EXPORT [^;]* wgpu[A-Za-z0-9_]*(' "$header" | sed 's/.* \(wgpu[A-Za-z0-9_]*\)($/\1/' | sort -u >"$webgpu/declared.txt"
missing=$(comm -23 "$webgpu/declared.txt" "$webgpu/defined.txt")
[ -z "$missing" ] || { echo "build-llama.sh: libwebgpu lacks webgpu.h's" $missing >&2; exit 1; }
step libwebgpu.a llvm-ar rcsD "$webgpu/libwebgpu.a" "$webgpu/wgpu.o" "$webgpu/surface.o" "$webgpu/procs.o" "$webgpu/ring.o"
# ggml-webgpu finds "Dawn" (webgpu_cpp.h from dawn-headers, on the sysroot's webgpu.h) with this.
cat >"$webgpu/DawnConfig.cmake" <<EOF
add_library(dawn::webgpu_dawn INTERFACE IMPORTED)
set_target_properties(dawn::webgpu_dawn PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES "$dawn/include/webgpu_upstream"
    INTERFACE_LINK_LIBRARIES "$webgpu/libwebgpu.a"
)
EOF

# llama.cpp's libraries, and the four tools linked as they are upstream (each must link on its own).
build="$src/llama-build"
rm -rf "$build"
cxxflags="-O3 -msimd128 -fwasm-exceptions $map"
ldflags="-fwasm-exceptions -Wl,--fatal-warnings -Wl,--max-memory=4294967296 -Wl,-z,stack-size=8388608"
step cmake cmake -S "$llama" -B "$build" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$here/llama/wali.cmake" \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_SKIP_RPATH=ON \
  -DCMAKE_C_FLAGS="-O3 -msimd128 $map" \
  -DCMAKE_CXX_FLAGS="$cxxflags" \
  -DCMAKE_EXE_LINKER_FLAGS="$ldflags" \
  -DBUILD_SHARED_LIBS=OFF \
  -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_LLAMAFILE=OFF \
  -DGGML_WEBGPU=ON -DDawn_DIR="$webgpu" \
  -DLLAMA_SUBPROCESS=OFF \
  -DLLAMA_BUILD_NUMBER="${llama_tag#b}" \
  -DLLAMA_TOOLS_INSTALL=OFF -DLLAMA_BUILD_COMMON=ON -DLLAMA_BUILD_TOOLS=ON -DLLAMA_BUILD_SERVER=ON \
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_APP=OFF \
  -DLLAMA_USE_PREBUILT_UI=OFF -DLLAMA_BUILD_UI=OFF -DLLAMA_UI_GZIP=OFF \
  -DLLAMA_OPENSSL=ON -DOPENSSL_ROOT_DIR="$prefix" -DOPENSSL_INCLUDE_DIR="$prefix/include" \
  -DOPENSSL_SSL_LIBRARY="$prefix/lib/libssl.a" -DOPENSSL_CRYPTO_LIBRARY="$prefix/lib/libcrypto.a"
step build cmake --build "$build" -j "$jobs" --target llama-cli llama-server llama-bench llama-perplexity

# The one program: the tools' implementations (their main.cpp left out) and what they link, in link order.
# shellcheck disable=SC2086 # $cxxflags are words
step onebin.cpp wali-c++ $cxxflags -std=c++17 -I"$llama/include" -I"$llama/ggml/include" -I"$llama/common" \
  -I"$build/common" -c "$here/llama/onebin.cpp" -o "$build/onebin.o"
set -- "$build/tools/cli/libllama-cli-impl.a" "$build/tools/server/libllama-server-impl.a" \
  "$build/tools/server/libserver-context.a" "$build/tools/llama-bench/libllama-bench-impl.a" \
  "$build/tools/perplexity/libllama-perplexity-impl.a" "$build/ui/apps/chat/libllama-ui.a" \
  "$build/tools/mtmd/libmtmd.a" "$build/common/libllama-common.a" "$build/common/libllama-common-base.a" \
  "$build/vendor/cpp-httplib/libcpp-httplib.a" "$build/src/libllama.a" "$build/ggml/src/libggml.a" \
  "$build/ggml/src/ggml-webgpu/libggml-webgpu.a" "$build/ggml/src/libggml-cpu.a" "$build/ggml/src/libggml-base.a"
for a in "$build"/vendor/*/*.a; do
  case "$a" in */libcpp-httplib.a) ;; *) set -- "$@" "$a" ;; esac
done
# shellcheck disable=SC2086
step llama.wasm wali-c++ $cxxflags $ldflags "$build/onebin.o" "$@" "$webgpu/libwebgpu.a" \
  "$prefix/lib/libssl.a" "$prefix/lib/libcrypto.a" -o "$out/llama.wasm"

# Licences: llama.cpp (MIT; ggml and the chat page are in it, the page's own dependencies are listed in its
# package.json), what it vendors, OpenSSL, the headers (dawn-headers, webgpu-headers).
cp "$llama/LICENSE" "$out/licenses/llama.cpp.txt"
cp "$llama/licenses/LICENSE-jsonhpp" "$out/licenses/nlohmann-json.txt"
sed -n '1,/^$/p' "$llama/vendor/cpp-httplib/httplib.h" >"$out/licenses/cpp-httplib.txt"
sed -n '1,/\*\//p' "$llama/vendor/hash/xxhash/xxhash.h" >"$out/licenses/xxhash.txt"
cp "$llama/ui/apps/chat/package.json" "$out/licenses/llama-ui-package.json"
cp "$openssl/LICENSE.txt" "$out/licenses/openssl.txt"
cp "$src/dawn-$dawn_commit-LICENSE" "$out/licenses/dawn-headers.txt"
cp /opt/wali/sysroot/share/licenses/webgpu-headers/LICENSE "$out/licenses/webgpu-headers.txt"
{
  echo "llama.cpp $llama_tag $llama_commit MIT https://github.com/ggml-org/llama.cpp (patches/llama-wali.patch)"
  echo "llama-ui $llama_tag $ui_sha256 MIT https://huggingface.co/buckets/ggml-org/llama-ui (dist.tar.gz)"
  echo "dawn-headers $dawn_version $dawn_commit BSD-3-Clause https://github.com/google/dawn ($dawn_sha256)"
  echo "OpenSSL $openssl_version Apache-2.0 https://openssl-library.org/ ($openssl_sha256)"
  echo "webgpu.h $(sha256sum "$header" | cut -d' ' -f1) (the image's sysroot)"
  echo "SOURCE_DATE_EPOCH $SOURCE_DATE_EPOCH"
  echo
  echo "$(wc -c <"$out/llama.wasm") $(sha256sum "$out/llama.wasm" | cut -d' ' -f1) llama.wasm"
} >"$out/versions.txt"
echo "llama.cpp $llama_tag: $out/llama.wasm ($(wc -c <"$out/llama.wasm") bytes), $(($(date +%s) - start)) s"
