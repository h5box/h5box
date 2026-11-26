#!/bin/sh
# Shared by build-foot.sh and build-font-libs.sh. Both use the Meson archive verified
# by build-wayland.sh and install under /usr in a private root. Expects absolute paths
# src (archives), build (clean build directory), root, log and here (tools/toolchain),
# and jobs (Ninja concurrency). The setup also defines host and the Meson helpers.

freetype_version=${FREETYPE_VERSION:-2.15.0}
freetype_sha256=${FREETYPE_SHA256:-93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5}
expat_version=${EXPAT_VERSION:-2.10.0}
expat_sha256=${EXPAT_SHA256:-c624ba2998fc65df1163a49641ff3f9ab73138b11641d92c86bee0fb01b1bc7f}
fontconfig_version=${FONTCONFIG_VERSION:-2.18.4}
fontconfig_sha256=${FONTCONFIG_SHA256:-95013637eff5f81d4871dd16cd098c273264c16d0f9f0b27cc43b81b2794bee3}
meson_version=${MESON_VERSION:-1.12.1}

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

font_libs_fetch() {
  fetch "https://download.savannah.gnu.org/releases/freetype/freetype-$freetype_version.tar.xz" \
    "$src/freetype-$freetype_version.tar.xz" "$freetype_sha256"
  fetch "https://github.com/libexpat/libexpat/releases/download/R_$(echo "$expat_version" | tr . _)/expat-$expat_version.tar.xz" \
    "$src/expat-$expat_version.tar.xz" "$expat_sha256"
  fetch "https://gitlab.freedesktop.org/api/v4/projects/890/packages/generic/fontconfig/$fontconfig_version/fontconfig-$fontconfig_version.tar.xz" \
    "$src/fontconfig-$fontconfig_version.tar.xz" "$fontconfig_sha256"
}

step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "${0##*/}: failed, see $log" >&2; exit 1; }
}
unpack() { # archive dir
  mkdir -p "$build/$2"
  tar -xf "$src/$1" -C "$build/$2" --strip-components=1 --no-same-owner
}

font_libs_setup() {
  # The host's libraries are those under $root only, as in build-wayland.sh.
  host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig:$root/usr/share/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"
  cat >"$build/cross.ini" <<EOF
[binaries]
c = 'wali-cc'
cpp = 'wali-c++'
ar = 'llvm-ar'
strip = 'llvm-strip'
pkg-config = 'pkg-config'

[properties]
sys_root = '$root'
pkg_config_libdir = '$root/usr/lib/pkgconfig:$root/usr/share/pkgconfig'

[host_machine]
system = 'linux'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'
EOF
  unpack "meson-$meson_version.tar.gz" meson
}

# The release build type, at -O2: with optimization and debug given alone the type stays "debug", for which foot
# defines _DEBUG (and runs its unit tests each time it starts).
meson_lib() { # dir options...
  d="$build/$1"
  shift
  python3 "$build/meson/meson.py" setup "$d/build" "$d" --cross-file "$build/cross.ini" --prefix=/usr --libdir=lib --buildtype=release -Doptimization=2 \
    -Db_ndebug=true --default-library=static -Dprefer_static=true --wrap-mode=nodownload "$@"
}
meson_install() { # dir
  env DESTDIR="$root" python3 "$build/meson/meson.py" install -C "$build/$1/build" --no-rebuild
}

font_libs_build() {
  unpack "freetype-$freetype_version.tar.xz" freetype
  # Its rasterizers setjmp() for each glyph (and longjmp() when out of memory): with WebAssembly exceptions, whose run
  # time (ffmpeg/sjlj.c) goes into libfreetype.a as build-ffmpeg.sh does for libvpx, rather than the box's setjmp,
  # which saves the stack through Asyncify each time.
  sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
  step FreeType meson_lib freetype -Dc_args="$sjlj" -Dbrotli=disabled -Dbzip2=disabled -Dharfbuzz=disabled -Dpng=disabled \
    -Dzlib=disabled -Dtests=disabled
  step FreeType ninja -C "$build/freetype/build" -j"$jobs"
  step FreeType meson_install freetype
  # shellcheck disable=SC2086 # $sjlj is a list of words
  step FreeType wali-cc -O2 $sjlj -c "$here/ffmpeg/sjlj.c" -o "$build/sjlj.o"
  step FreeType llvm-ar rs "$root/usr/lib/libfreetype.a" "$build/sjlj.o"

  unpack "expat-$expat_version.tar.xz" expat
  # shellcheck disable=SC2086 # $host is a list of words
  step Expat $host cmake -S "$build/expat" -B "$build/expat/build" -G Ninja \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 -DCMAKE_C_COMPILER=wali-cc \
    -DCMAKE_AR="$(command -v llvm-ar)" -DCMAKE_RANLIB="$(command -v llvm-ranlib)" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE="-O2 -DNDEBUG" -DCMAKE_INSTALL_PREFIX=/usr -DCMAKE_INSTALL_LIBDIR=lib \
    -DEXPAT_SHARED_LIBS=OFF -DEXPAT_BUILD_TOOLS=OFF -DEXPAT_BUILD_EXAMPLES=OFF -DEXPAT_BUILD_TESTS=OFF -DEXPAT_BUILD_DOCS=OFF \
    -DEXPAT_BUILD_FUZZERS=OFF -DEXPAT_BUILD_PKGCONFIG=ON
  step Expat ninja -C "$build/expat/build" -j"$jobs"
  step Expat env DESTDIR="$root" cmake --install "$build/expat/build"

  unpack "fontconfig-$fontconfig_version.tar.xz" fontconfig
  # The image's fonts.conf (foot-data.mjs) names the fonts; these are only the library's defaults.
  step fontconfig meson_lib fontconfig -Ddoc=disabled -Dnls=disabled -Dtests=disabled -Dtools=enabled -Dcache-build=disabled \
    -Diconv=disabled -Dxml-backend=expat -Dfontations=disabled -Ddefault-fonts-dirs=/usr/share/fonts -Dadditional-fonts-dirs=no
  step fontconfig ninja -C "$build/fontconfig/build" -j"$jobs"
  step fontconfig meson_install fontconfig
}
