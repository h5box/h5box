#!/bin/sh
# Builds the same FFmpeg and libraries as build-ffmpeg.sh for the machine
# itself (x86-64 Linux, gcc), to compare h5box's speed with: run it in the
# toolchain image as root, which installs nasm (the assembly) and g++
# (openh264, x265) first.
#
#   H5BOX_DOCKER_ARGS='-u 0' tools/toolchain/run.sh sh -c 'apt-get update -qq &&
#     apt-get install -y -qq nasm g++ >/dev/null && tools/toolchain/ffmpeg/build-native.sh out/ffmpeg-native &&
#     FFMPEG_ASM=0 tools/toolchain/ffmpeg/build-native.sh out/ffmpeg-native-noasm'   # with assembly, C only
#
# The versions and checksums are build-ffmpeg.sh's, and so are the sources
# ($FFMPEG_SRC, default src/; run build-ffmpeg.sh first, it downloads them).
# FFMPEG_GPL=1 adds x264 and x265 as there. FFMPEG_ASM=0 builds every library
# without its assembly and intrinsics as far as its build allows, and FFmpeg
# with --disable-asm: plain C, like the WebAssembly build (which has
# FFmpeg's few simd128 routines and the compiler's auto-vectorization). The
# result is out-dir/ffmpeg, static apart from the C library.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
eval "$(sed -n 's/^\([a-z0-9]*_\(version\|sha256\|commit\)\)=\(.*\)$/\1=\3/p' "$here/../build-ffmpeg.sh")"
gpl=${FFMPEG_GPL:-0}
asm=${FFMPEG_ASM:-1}
out=${1:-out/ffmpeg-native}
src=${FFMPEG_SRC:-src}
jobs=${JOBS:-$(nproc)}
mkdir -p "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
export CC=gcc CXX=g++ AR=ar RANLIB=ranlib NM=nm STRIP=strip
yes=$([ "$asm" = 1 ] && echo yes || echo no)
work="$src/native-$([ "$gpl" = 1 ] && echo gpl || echo lgpl)-asm-$yes"
prefix="$work/prefix"
rm -rf "$work"
mkdir -p "$prefix/lib/pkgconfig"
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
unpack() { mkdir "$work/$2" && tar -xf "$src/$1" -C "$work/$2" --strip-components=1; }
step() { name=$1; shift; "$@" >"$out/$name.log" 2>&1 || { tail -30 "$out/$name.log" >&2; exit 1; }; }
autoconf_lib() {
  dir=$1
  shift
  (cd "$work/$dir" && CFLAGS=-O2 ./configure --prefix="$prefix" --libdir="$prefix/lib" --disable-shared --enable-static "$@" &&
    make -j"$jobs" && make install)
}

unpack "zlib-$zlib_version.tar.xz" zlib
step zlib sh -c "cd '$work/zlib' && CFLAGS=-O2 ./configure --static --prefix='$prefix' && make -j$jobs libz.a && make install"
unpack "libogg-$ogg_version.tar.xz" libogg
step libogg autoconf_lib libogg
unpack "libvorbis-$vorbis_version.tar.xz" libvorbis
step libvorbis autoconf_lib libvorbis --disable-docs --disable-examples --disable-oggtest --with-ogg="$prefix"
unpack "opus-$opus_version.tar.gz" opus
step opus autoconf_lib opus --disable-doc --disable-extra-programs $([ "$asm" = 1 ] || echo --disable-intrinsics --disable-rtcd)
unpack "lame-$lame_version.tar.gz" lame
step lame autoconf_lib lame --disable-frontend --disable-decoder --disable-gtktest --disable-nls
unpack "libwebp-$webp_version.tar.gz" libwebp
step libwebp autoconf_lib libwebp --disable-png --disable-jpeg --disable-tiff --disable-gif --disable-gl --disable-sdl \
  --disable-wic --enable-libwebpmux --disable-libwebpdemux $([ "$asm" = 1 ] || echo --disable-sse2 --disable-sse4.1 --disable-avx2)
unpack "dav1d-$dav1d_version.tar.xz" dav1d
step dav1d sh -c "cd '$work/dav1d' && meson setup build --prefix='$prefix' --libdir=lib --buildtype=release \
  --default-library=static -Denable_asm=$([ "$asm" = 1 ] && echo true || echo false) -Denable_tools=false \
  -Denable_tests=false -Denable_examples=false && ninja -C build -j$jobs install"
unpack "openh264-$openh264_version.tar.gz" openh264
step openh264 make -C "$work/openh264" -j"$jobs" OS=linux ARCH=x86_64 USE_ASM=$([ "$asm" = 1 ] && echo Yes || echo No) \
  PREFIX="$prefix" install-static
unpack "libvpx-$libvpx_version.tar.gz" libvpx
step libvpx sh -c "cd '$work/libvpx' && mkdir native-build && cd native-build && \
  ../configure --target=$([ "$asm" = 1 ] && echo x86_64-linux-gcc || echo generic-gnu) --prefix='$prefix' \
  --enable-static --disable-shared --disable-examples --disable-tools --disable-docs --disable-unit-tests \
  --enable-vp8 --enable-vp9 --disable-vp8-decoder --disable-vp9-decoder --enable-multithread && make -j$jobs && make install"
if [ "$gpl" = 1 ]; then
  unpack "x264-$x264_commit.tar.bz2" x264
  step x264 sh -c "cd '$work/x264' && ./configure --prefix='$prefix' --enable-static --disable-cli \
    $([ "$asm" = 1 ] || echo --disable-asm) --disable-opencl --disable-lavf --disable-swscale && make -j$jobs && make install-lib-static"
  unpack "x265_$x265_version.tar.gz" x265
  step x265 sh -c "cmake -S '$work/x265/source' -B '$work/x265/build' -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX='$prefix' -DENABLE_SHARED=OFF -DENABLE_CLI=OFF -DENABLE_LIBNUMA=OFF \
    -DENABLE_ASSEMBLY=$([ "$asm" = 1 ] && echo ON || echo OFF) && cmake --build '$work/x265/build' -j$jobs && \
    cmake --install '$work/x265/build'"
fi

tar -xJf "$src/ffmpeg-$ffmpeg_version.tar.xz" -C "$work"
build="$work/ffmpeg-$ffmpeg_version"
set -- --disable-shared --enable-static --disable-debug --disable-doc --disable-ffplay \
  --pkg-config-flags=--static --disable-autodetect --enable-pthreads --enable-zlib --enable-iconv \
  --disable-indevs --enable-indev=lavfi --disable-outdevs \
  --enable-libopenh264 --enable-libvpx --enable-libopus --enable-libmp3lame --enable-libvorbis \
  --enable-libwebp --enable-libdav1d --disable-decoder=libopenh264 \
  --extra-cflags="-I$prefix/include" --extra-ldflags="-L$prefix/lib" --extra-libs=-lstdc++
[ "$gpl" = 1 ] && set -- "$@" --enable-gpl --enable-libx264 --enable-libx265
[ "$asm" = 1 ] || set -- "$@" --disable-asm
step configure sh -c 'cd "$0" && ./configure "$@"' "$build" "$@"
step build make -C "$build" -j"$jobs" ffmpeg
cp "$build/ffmpeg" "$out/ffmpeg"
echo "native FFmpeg $ffmpeg_version (asm: $yes): $out/ffmpeg"
