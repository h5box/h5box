#!/bin/sh
# Builds FFmpeg for h5box: ffmpeg.wasm, one static program that is ffprobe
# too when started under that name (ffmpeg/multicall.c; the two would be
# 26 MB each), with the external libraries below. Runs inside the toolchain
# image:
#
#   tools/toolchain/run.sh tools/toolchain/build-ffmpeg.sh [out-dir]
#   node tools/prepare-wasm.mjs out/ffmpeg/ffmpeg.wasm demo/apps/ffmpeg.wasm
#
# In a box: /usr/bin/ffmpeg, and /usr/bin/ffprobe a link to it (mkrootfs
# makes it). It neither forks nor calls setjmp (libvpx's setjmp is lowered to
# WebAssembly exceptions, see ffmpeg/sjlj.c), so prepare-wasm only adds the
# signal checks.
#
# Two variants:
#
#   default        LGPL 2.1 or later: FFmpeg without --enable-gpl and
#                  --enable-nonfree, with openh264 (H.264 encoding), libvpx
#                  (VP8/VP9 encoding), Opus, LAME (MP3 encoding), libvorbis
#                  and libogg, libwebp, dav1d (AV1 decoding) and zlib.
#   FFMPEG_GPL=1   GPL 2 or later: the same plus x264 and x265 (H.264 and
#                  HEVC encoding), with --enable-gpl.
#
# FFmpeg decodes H.264, HEVC, VP8, VP9, MPEG-4, MP3, AAC, Opus, Vorbis, FLAC
# and most else itself; the libraries add encoders (and dav1d a faster AV1
# decoder than FFmpeg's own, which needs a hardware accelerator). libvpx is
# built without its decoders for that reason. Not included: AV1 encoding
# (libaom, SVT-AV1: see docs/toolchain.md), https:// input (a TLS library
# would make it LGPL 3: pipe curl's output into ffmpeg instead), devices
# other than lavfi and the oss output (the box's /dev/dsp: -f oss /dev/dsp plays
# sound, docs/audio.md; no camera, no recording), ffplay (no display).
#
# Sources are downloaded and checked into $FFMPEG_SRC (default: src/) and
# built there; the libraries install into a private prefix,
# $FFMPEG_SRC/ffmpeg-<version>-wali (-gpl for the GPL variant). out-dir
# (default: out/ffmpeg, out/ffmpeg-gpl) receives ffmpeg.wasm, ffmpeg.config
# (versions, licence, configure arguments) and the logs.
# <NAME>_VERSION and <NAME>_SHA256 select other releases (FFMPEG, OPENH264,
# LIBVPX, OPUS, OGG, VORBIS, LAME, WEBP, DAV1D, ZLIB, X265; X264_COMMIT and
# X264_SHA256).
#
# Both variants also have the *_webcodecs decoders and encoders
# (patches/ffmpeg-webcodecs.patch): the browser's codecs through the kernel's
# /dev/webcodecs, asked for by name (-c:v vp9_webcodecs).
#
# Hooks for further changes:
#   patches/ffmpeg-*.patch     applied to FFmpeg in file-name order (-p1),
#                              before configure; a patch may add files
#                              (new sources, their Makefile lines)
#   FFMPEG_CONFIGURE_ARGS      appended to FFmpeg's configure arguments
# FFMPEG_SIMD=0 builds without WebAssembly SIMD (for comparison), and
# FFMPEG_MAX_MEMORY sets the program's memory limit in bytes.
set -eu

ffmpeg_version=${FFMPEG_VERSION:-9.0.2}
ffmpeg_sha256=${FFMPEG_SHA256:-8c3850283eb25fa026482078a04051e0be17347b09ef81a0849bec15a96e002e}
openh264_version=${OPENH264_VERSION:-2.7.0}
openh264_sha256=${OPENH264_SHA256:-5178775c8b440073e70920e97d195efff721c0e56d0a78cc82c919e95d54924d}
libvpx_version=${LIBVPX_VERSION:-1.17.0}
libvpx_sha256=${LIBVPX_SHA256:-1020f184046187baa2985dbde38e0691f49c44088bca7a1842b0236c6081dc0a}
opus_version=${OPUS_VERSION:-1.6.1}
opus_sha256=${OPUS_SHA256:-6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1}
ogg_version=${OGG_VERSION:-1.3.6}
ogg_sha256=${OGG_SHA256:-5c8253428e181840cd20d41f3ca16557a9cc04bad4a3d04cce84808677fa1061}
vorbis_version=${VORBIS_VERSION:-1.3.7}
vorbis_sha256=${VORBIS_SHA256:-b33cc4934322bcbf6efcbacf49e3ca01aadbea4114ec9589d1b1e9d20f72954b}
lame_version=${LAME_VERSION:-4.0}
lame_sha256=${LAME_SHA256:-3df5124d5ad3a98312ffd7ba6a9b36230e4f8a3e66d3ce0f425e336c32d216eb}
webp_version=${WEBP_VERSION:-1.6.0}
webp_sha256=${WEBP_SHA256:-e4ab7009bf0629fd11982d4c2aa83964cf244cffba7347ecd39019a9e38c4564}
dav1d_version=${DAV1D_VERSION:-1.5.4}
dav1d_sha256=${DAV1D_SHA256:-686616b7c69eb88d44459391ab25cac13b6647a3b288835c5784e71c1514a5c5}
# The same zlib as build-curl.sh.
zlib_version=${ZLIB_VERSION:-1.4}
zlib_sha256=${ZLIB_SHA256:-4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c}
# GPL variant only. x264 has no releases: a commit of its stable branch.
x264_commit=${X264_COMMIT:-b35605ace3ddf7c1a5d67a2eb553f034aef41d55}
x264_sha256=${X264_SHA256:-6eeb82934e69fd51e043bd8c5b0d152839638d1ce7aa4eea65a3fedcf83ff224}
x265_version=${X265_VERSION:-4.2}
x265_sha256=${X265_SHA256:-40b1ea0453e0309f0eba934e0ddf533f8f6295966679e8894e8f1c1c8d5e1210}

gpl=${FFMPEG_GPL:-0}
simd=${FFMPEG_SIMD:-1}
variant=$([ "$gpl" = 1 ] && echo gpl || echo lgpl)
out=${1:-out/ffmpeg$([ "$gpl" = 1 ] && echo -gpl || true)}
src=${FFMPEG_SRC:-src}
jobs=${JOBS:-$(nproc)}

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-c++ >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}
fetch "https://ffmpeg.org/releases/ffmpeg-$ffmpeg_version.tar.xz" "$src/ffmpeg-$ffmpeg_version.tar.xz" "$ffmpeg_sha256"
fetch "https://github.com/cisco/openh264/archive/refs/tags/v$openh264_version.tar.gz" \
  "$src/openh264-$openh264_version.tar.gz" "$openh264_sha256"
fetch "https://github.com/webmproject/libvpx/archive/refs/tags/v$libvpx_version.tar.gz" \
  "$src/libvpx-$libvpx_version.tar.gz" "$libvpx_sha256"
fetch "https://downloads.xiph.org/releases/opus/opus-$opus_version.tar.gz" "$src/opus-$opus_version.tar.gz" "$opus_sha256"
fetch "https://downloads.xiph.org/releases/ogg/libogg-$ogg_version.tar.xz" "$src/libogg-$ogg_version.tar.xz" "$ogg_sha256"
fetch "https://downloads.xiph.org/releases/vorbis/libvorbis-$vorbis_version.tar.xz" \
  "$src/libvorbis-$vorbis_version.tar.xz" "$vorbis_sha256"
fetch "https://downloads.sourceforge.net/project/lame/lame/$lame_version/lame-$lame_version.tar.gz" \
  "$src/lame-$lame_version.tar.gz" "$lame_sha256"
fetch "https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-$webp_version.tar.gz" \
  "$src/libwebp-$webp_version.tar.gz" "$webp_sha256"
fetch "https://downloads.videolan.org/pub/videolan/dav1d/$dav1d_version/dav1d-$dav1d_version.tar.xz" \
  "$src/dav1d-$dav1d_version.tar.xz" "$dav1d_sha256"
fetch "https://github.com/madler/zlib/releases/download/v$zlib_version/zlib-$zlib_version.tar.xz" \
  "$src/zlib-$zlib_version.tar.xz" "$zlib_sha256"
if [ "$gpl" = 1 ]; then
  fetch "https://code.videolan.org/videolan/x264/-/archive/$x264_commit/x264-$x264_commit.tar.bz2" \
    "$src/x264-$x264_commit.tar.bz2" "$x264_sha256"
  fetch "https://download.videolan.org/pub/videolan/x265/x265_$x265_version.tar.gz" \
    "$src/x265_$x265_version.tar.gz" "$x265_sha256"
fi

start=$(date +%s)
# WebAssembly SIMD (simd128, which every engine h5box runs on has; not
# relaxed-simd, which Firefox and WebKit lack) for FFmpeg's own simd128
# code and for the compiler's auto-vectorization everywhere.
cflags=$([ "$simd" = 1 ] && echo -msimd128 || true)
prefix="$src/ffmpeg-$ffmpeg_version-wali$([ "$gpl" = 1 ] && echo -gpl || true)"
rm -rf "$prefix"
mkdir -p "$prefix/lib/pkgconfig" "$prefix/include"
# Only the prefix's .pc files: nothing of the build machine's.
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
unpack() { # archive dir: a fresh copy of the sources in $src/dir
  rm -rf "${src:?}/$2"
  mkdir "$src/$2"
  tar -xf "$src/$1" -C "$src/$2" --strip-components=1
}
step() { # name command...: runs the command with its output in out/name.log
  name=$1
  shift
  "$@" >"$out/$name.log" 2>&1 || { tail -40 "$out/$name.log" >&2; echo "$name failed (see $out/$name.log)" >&2; exit 1; }
}
autoconf_lib() { # dir configure-args...: an autoconf library, static, into the prefix
  dir=$1
  shift
  (
    cd "$src/$dir"
    CFLAGS="-O2 $cflags" CPPFLAGS="-I$prefix/include" LDFLAGS="-L$prefix/lib" \
      wali-configure ./configure --prefix="$prefix" --libdir="$prefix/lib" --disable-shared --enable-static "$@"
    make -j"$jobs"
    make install
  )
}

# zlib.
unpack "zlib-$zlib_version.tar.xz" zlib
step zlib sh -c "cd '$src/zlib' && CFLAGS='-O2 $cflags' ./configure --static --prefix='$prefix' && make -j$jobs libz.a && make install"

# libogg, libvorbis, Opus, LAME: autoconf. Opus keeps its default float
# build without the optional neural-network features (DRED, deep PLC,
# OSCE: several MB of model weights). LAME only as the library.
unpack "libogg-$ogg_version.tar.xz" libogg
step libogg autoconf_lib libogg
unpack "libvorbis-$vorbis_version.tar.xz" libvorbis
step libvorbis autoconf_lib libvorbis --disable-docs --disable-examples --disable-oggtest --with-ogg="$prefix"
unpack "opus-$opus_version.tar.gz" opus
step opus autoconf_lib opus --disable-doc --disable-extra-programs --disable-stack-protector
unpack "lame-$lame_version.tar.gz" lame
step lame autoconf_lib lame --disable-frontend --disable-decoder --disable-gtktest --disable-nls

# libwebp, with libwebpmux (animated WebP) and libsharpyuv; no image
# libraries for its tools.
unpack "libwebp-$webp_version.tar.gz" libwebp
step libwebp autoconf_lib libwebp --disable-png --disable-jpeg --disable-tiff --disable-gif --disable-gl --disable-sdl \
  --disable-wic --enable-libwebpmux --disable-libwebpdemux

# dav1d: meson, both bit depths, no assembly (none for wasm), no tools.
unpack "dav1d-$dav1d_version.tar.xz" dav1d
cat >"$src/dav1d/cross.ini" <<EOF
[binaries]
c = 'wali-cc'
ar = 'llvm-ar'
strip = 'llvm-strip'

[built-in options]
c_args = [$([ "$simd" = 1 ] && echo "'-msimd128'" || true)]

[host_machine]
system = 'linux'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'
EOF
step dav1d sh -c "cd '$src/dav1d' && meson setup build --cross-file cross.ini --prefix='$prefix' --libdir=lib \
  --buildtype=release --default-library=static -Denable_asm=false -Denable_tools=false -Denable_tests=false \
  -Denable_examples=false && ninja -C build -j$jobs install"

# openh264 (C++): its own Makefile, no assembly, no stack protector; the
# .pc file names libc++ instead of libstdc++.
unpack "openh264-$openh264_version.tar.gz" openh264
step openh264 make -C "$src/openh264" -j"$jobs" OS=linux ARCH=wasm32 USE_ASM=No USE_STACK_PROTECTOR=No \
  CC=wali-cc CXX=wali-c++ AR=llvm-ar CFLAGS_OPT="-O3 $cflags" STATIC_LDFLAGS="-lc++ -lpthread -lm" \
  PREFIX="$prefix" install-static

# libvpx: the VP8 and VP9 encoders (FFmpeg decodes both itself), threads, no
# assembly (generic-gnu). setjmp/longjmp become WebAssembly exceptions, and
# libvpx.a carries their run-time functions (ffmpeg/sjlj.c).
unpack "libvpx-$libvpx_version.tar.gz" libvpx
sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
step libvpx sh -c "cd '$src/libvpx' && mkdir wali-build && cd wali-build && \
  CROSS= ../configure --target=generic-gnu --prefix='$prefix' --libdir='$prefix/lib' --enable-static --disable-shared \
  --disable-examples --disable-tools --disable-docs --disable-unit-tests --disable-install-bins \
  --enable-vp8 --enable-vp9 --disable-vp8-decoder --disable-vp9-decoder --enable-multithread \
  --extra-cflags='$cflags $sjlj' --extra-cxxflags='$cflags $sjlj' && \
  make -j$jobs && make install && \
  wali-cc -O2 $sjlj -c '$here/ffmpeg/sjlj.c' -o sjlj.o && llvm-ar rs '$prefix/lib/libvpx.a' sjlj.o"

if [ "$gpl" = 1 ]; then
  # x264: 8 and 10 bits, the library only, no assembly.
  unpack "x264-$x264_commit.tar.bz2" x264
  step x264 sh -c "cd '$src/x264' && ./configure --host=wasm32-unknown-linux-musl --prefix='$prefix' --enable-static \
    --disable-cli --disable-asm --disable-opencl --disable-lavf --disable-swscale --disable-ffms --disable-gpac \
    --disable-lsmash --extra-cflags='$cflags' && make -j$jobs && make install-lib-static"
  # x265 (C++): 8 bits, CMake, no assembly; the .pc file names libc++.
  unpack "x265_$x265_version.tar.gz" x265
  step x265 sh -c "cmake -S '$src/x265/source' -B '$src/x265/build' -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
    -DCMAKE_C_COMPILER=wali-cc -DCMAKE_CXX_COMPILER=wali-c++ -DCMAKE_AR=\$(command -v llvm-ar) \
    -DCMAKE_RANLIB=\$(command -v llvm-ranlib) -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX='$prefix' \
    -DCMAKE_C_FLAGS='$cflags' -DCMAKE_CXX_FLAGS='$cflags' -DENABLE_SHARED=OFF -DENABLE_CLI=OFF \
    -DENABLE_ASSEMBLY=OFF -DENABLE_LIBNUMA=OFF && cmake --build '$src/x265/build' -j$jobs && cmake --install '$src/x265/build'"
  sed -i 's/-lstdc++/-lc++/g; s/-lgcc_s//g; s/-lgcc//g' "$prefix/lib/pkgconfig/x265.pc"
fi

# FFmpeg. startup.o gives threads larger stacks (see the file).
build="$src/ffmpeg-$ffmpeg_version"
rm -rf "$build"
tar -xJf "$build.tar.xz" -C "$src"
for p in "$here"/patches/ffmpeg-*.patch; do [ -f "$p" ] && patch -s -p1 -d "$build" <"$p"; done
wali-cc -O2 -c "$here/ffmpeg/startup.c" -o "$prefix/lib/startup.o"
max_memory=${FFMPEG_MAX_MEMORY:-2147483648}
set -- --prefix="$prefix" --enable-cross-compile --target-os=linux --arch=wasm \
  --cc=wali-cc --cxx=wali-c++ --ar=llvm-ar --ranlib=llvm-ranlib --nm=llvm-nm --strip=llvm-strip \
  --pkg-config=pkg-config --pkg-config-flags=--static \
  --disable-shared --enable-static --disable-debug --disable-doc --disable-ffplay \
  --disable-autodetect --enable-pthreads --enable-zlib --enable-iconv \
  --disable-indevs --enable-indev=lavfi --disable-outdevs --enable-outdev=oss \
  --enable-libopenh264 --enable-libvpx --enable-libopus --enable-libmp3lame --enable-libvorbis \
  --enable-libwebp --enable-libdav1d --disable-decoder=libopenh264 --enable-webcodecs
[ "$gpl" = 1 ] && set -- "$@" --enable-gpl --enable-libx264 --enable-libx265
[ "$simd" = 1 ] || set -- "$@" --disable-simd128
# --enable-webcodecs (patches/ffmpeg-webcodecs.patch) includes h5box's own header for /dev/webcodecs.
set -- "$@" --extra-cflags="-I$prefix/include -I$here/../../userland/include $cflags" \
  --extra-ldflags="-L$prefix/lib $prefix/lib/startup.o -Wl,--max-memory=$max_memory" \
  ${FFMPEG_CONFIGURE_ARGS:-}
step configure sh -c 'cd "$0" && ./configure "$@"' "$build" "$@"
grep -q '^#define CONFIG_OSS_OUTDEV 1' "$build/config_components.h" ||
  { echo "build-ffmpeg.sh: configure found no sys/soundcard.h: no oss output" >&2; exit 1; }
step build make -C "$build" -j"$jobs"
# One program for both (ffmpeg/multicall.c): ffprobe is a link to ffmpeg.
step multicall make -C "$build" -f Makefile -f "$here/ffmpeg/multicall.mk" MULTICALL_C="$here/ffmpeg/multicall.c" \
  ffmpeg-multicall
cp "$build/ffmpeg-multicall" "$out/ffmpeg.wasm"
{
  echo "# FFmpeg $ffmpeg_version ($variant), $(date -u +%Y-%m-%d)"
  echo "# zlib $zlib_version, libogg $ogg_version, libvorbis $vorbis_version, Opus $opus_version, LAME $lame_version,"
  echo "# libwebp $webp_version, dav1d $dav1d_version, openh264 $openh264_version, libvpx $libvpx_version$([ "$gpl" = 1 ] && echo ", x264 $x264_commit, x265 $x265_version" || true)"
  grep '^License' "$out/configure.log" || true
  sed -n '/^External libraries:/,/^$/p' "$out/configure.log"
  echo "# configure $*"
} >"$out/ffmpeg.config"
echo "FFmpeg $ffmpeg_version ($variant): $out/ffmpeg.wasm ($(wc -c <"$out/ffmpeg.wasm") bytes; separately" \
  "$(wc -c <"$build/ffmpeg") and $(wc -c <"$build/ffprobe")), $(($(date +%s) - start)) s"
