#!/bin/sh
# Builds foot, the Wayland terminal, for h5box's display (docs/display.md), static, with the libraries it needs.
# Runs inside the toolchain image, g5 or later (gperf, for fontconfig), after build-wayland.sh with the same
# $WAYLAND_SRC: foot links that script's libwayland-client, -cursor and libxkbcommon, and its build runs its
# wayland-scanner and Meson.
#
#   tools/toolchain/run.sh tools/toolchain/build-wayland.sh out/wayland
#   tools/toolchain/run.sh tools/toolchain/build-foot.sh [out-dir]
#   node tools/prepare-wasm.mjs out/foot/foot.wasm demo/apps/foot.wasm -O
#   node tools/toolchain/foot-data.mjs out/foot demo/apps   # foot-data.tar.gz: fonts, fontconfig, terminfo, foot.ini
#   cp out/foot/foot.desktop out/foot/foot.svg out/foot/foot.png demo/apps/   # its desktop entry and icons (docs/desktop.md)
#
# The libraries, static, under /usr of a private root, $WAYLAND_SRC/foot-root (a copy of build-wayland.sh's, so
# that pkg-config finds all of them with one PKG_CONFIG_SYSROOT_DIR):
#
#   pixman        0.46.4 (MIT): what foot draws its cells with; no SIMD of any CPU's, no libpng.
#   FreeType      2.15.0 (FTL, the FreeType License, taken of its FTL-or-GPL-2.0 choice): glyphs; no zlib, bzip2,
#                 libpng, Brotli or HarfBuzz (gzip-compressed, colour bitmap and WOFF2 fonts are not read).
#   Expat         2.10.0 (MIT): fontconfig's configuration files.
#   fontconfig    2.18.4 (HPND-sell-variant, with MIT-style and Unicode parts: its COPYING): which font a pattern
#                 means, and its cache; no iconv, no NLS.
#   HarfBuzz      15.2.0 (MIT-Modern-Variant) and utf8proc 2.12.0 (MIT, its Unicode data under Unicode's licence):
#                 only with FOOT_SHAPING=1, for grapheme shaping (fcft) and clustering (foot); not linked by
#                 default (docs/toolchain.md says why).
#
# and, as foot's Meson subprojects (its build falls back to them): fcft 3.3.3 (MIT; no SVG glyphs, no shaping
# unless FOOT_SHAPING=1), tllist 1.1.0 (MIT), and wayland-protocols 1.45 (MIT, the one build-wayland.sh fetches).
# foot 1.28.0 (MIT) is built with IME (zwp_text_input_v3, the display's input methods), without themes,
# documentation, tests or a utmp helper;
# its terminfo (foot, foot-direct) is compiled by the image's tic. foot gets h5box's patches/foot-*.patch
# (foot-ime-done-serial.patch: a text-input done whose serial is behind is applied, as the protocol says);
# no patch is applied to the others.
#
# out-dir (default: out/foot) receives foot.wasm, fc-cache.wasm (fontconfig's, which foot-data.mjs runs in a box
# to make the font caches), terminfo/ (f/foot, f/foot-direct), foot.ini (foot's own, every option commented
# out), foot.desktop, foot.svg and foot.png (its release's desktop entry and icons, scalable and 48x48, as they are:
# mkrootfs puts them where foot's install would; foot-server.desktop and footclient.desktop are not taken, their
# programs are not built), licenses/ (each component's licence text), versions.txt (components, versions, licences, sources,
# sha256, sizes) and the build log. foot forks (the shell) and calls no setjmp; prepare-wasm puts it through
# Asyncify for the fork. Sources are downloaded and checked into $WAYLAND_SRC (default: src/); <NAME>_VERSION and
# <NAME>_SHA256 (PIXMAN, FREETYPE, EXPAT, FONTCONFIG, FCFT, TLLIST, FOOT, HARFBUZZ, UTF8PROC) select others.
set -eu

pixman_version=${PIXMAN_VERSION:-0.46.4}
pixman_sha256=${PIXMAN_SHA256:-a098c33924754ad43f981b740f6d576c70f9ed1006e12221b1845431ebce1239}
freetype_version=${FREETYPE_VERSION:-2.15.0}
freetype_sha256=${FREETYPE_SHA256:-93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5}
expat_version=${EXPAT_VERSION:-2.10.0}
expat_sha256=${EXPAT_SHA256:-c624ba2998fc65df1163a49641ff3f9ab73138b11641d92c86bee0fb01b1bc7f}
fontconfig_version=${FONTCONFIG_VERSION:-2.18.4}
fontconfig_sha256=${FONTCONFIG_SHA256:-95013637eff5f81d4871dd16cd098c273264c16d0f9f0b27cc43b81b2794bee3}
fcft_version=${FCFT_VERSION:-3.3.3}
fcft_sha256=${FCFT_SHA256:-bb298772d625e7d917373d541456f34f1957a9e22b16f17f64158b2c3816563c}
tllist_version=${TLLIST_VERSION:-1.1.0}
tllist_sha256=${TLLIST_SHA256:-a1f0ce0dc4fcb4ce59c37202a1d914c853a8bd2d7c5d57d623b15a8dd9778767}
foot_version=${FOOT_VERSION:-1.28.0}
foot_sha256=${FOOT_SHA256:-ee73c292a4b457004b38c2df178eac025ab0b849fdd9e13253c1f8b5cf110710}
harfbuzz_version=${HARFBUZZ_VERSION:-15.2.0}
harfbuzz_sha256=${HARFBUZZ_SHA256:-e2ec49090744383cdbe7df808c1cedaafba06a97be8dc4211fe546ba585f12cb}
utf8proc_version=${UTF8PROC_VERSION:-2.12.0}
utf8proc_sha256=${UTF8PROC_SHA256:-f564011d38b2888d583d510b08e69ffa15aa117155db1b9b49ef1dfe1fa25111}
protocols_version=${WAYLAND_PROTOCOLS_VERSION:-1.45}
protocols_sha256=${WAYLAND_PROTOCOLS_SHA256:-4d2b2a9e3e099d017dc8107bf1c334d27bb87d9e4aff19a0c8d856d17cd41ef0}
meson_version=${MESON_VERSION:-1.12.1}
shaping=${FOOT_SHAPING:-0}
out=${1:-out/foot}
src=${WAYLAND_SRC:-src}
jobs=$(nproc)
here=$(cd "$(dirname "$0")" && pwd)

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
command -v gperf >/dev/null || { echo "the toolchain image has no gperf: build-foot.sh needs h5box-toolchain:g5 or later" >&2; exit 1; }
[ -f "$src/wayland-root/usr/lib/libwayland-client.a" ] && [ -x "$src/wayland-native/bin/wayland-scanner" ] ||
  { echo "no Wayland client libraries in $src: run build-wayland.sh first (with the same WAYLAND_SRC)" >&2; exit 1; }

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
fetch "https://cairographics.org/releases/pixman-$pixman_version.tar.xz" "$src/pixman-$pixman_version.tar.xz" "$pixman_sha256"
fetch "https://download.savannah.gnu.org/releases/freetype/freetype-$freetype_version.tar.xz" \
  "$src/freetype-$freetype_version.tar.xz" "$freetype_sha256"
fetch "https://github.com/libexpat/libexpat/releases/download/R_$(echo "$expat_version" | tr . _)/expat-$expat_version.tar.xz" \
  "$src/expat-$expat_version.tar.xz" "$expat_sha256"
fetch "https://gitlab.freedesktop.org/api/v4/projects/890/packages/generic/fontconfig/$fontconfig_version/fontconfig-$fontconfig_version.tar.xz" \
  "$src/fontconfig-$fontconfig_version.tar.xz" "$fontconfig_sha256"
fetch "https://codeberg.org/dnkl/fcft/releases/download/$fcft_version/fcft-$fcft_version.tar.gz" "$src/fcft-$fcft_version.tar.gz" "$fcft_sha256"
fetch "https://codeberg.org/dnkl/tllist/releases/download/$tllist_version/tllist-$tllist_version.tar.gz" \
  "$src/tllist-$tllist_version.tar.gz" "$tllist_sha256"
fetch "https://codeberg.org/dnkl/foot/releases/download/$foot_version/foot-$foot_version.tar.gz" "$src/foot-$foot_version.tar.gz" "$foot_sha256"
fetch "https://gitlab.freedesktop.org/wayland/wayland-protocols/-/releases/$protocols_version/downloads/wayland-protocols-$protocols_version.tar.xz" \
  "$src/wayland-protocols-$protocols_version.tar.xz" "$protocols_sha256"
if [ "$shaping" = 1 ]; then
  fetch "https://github.com/harfbuzz/harfbuzz/releases/download/$harfbuzz_version/harfbuzz-$harfbuzz_version.tar.xz" \
    "$src/harfbuzz-$harfbuzz_version.tar.xz" "$harfbuzz_sha256"
  fetch "https://github.com/JuliaStrings/utf8proc/archive/refs/tags/v$utf8proc_version.tar.gz" \
    "$src/utf8proc-$utf8proc_version.tar.gz" "$utf8proc_sha256"
fi

start=$(date +%s)
root="$src/foot-root"
build="$src/foot-build"
rm -rf "$root" "$build"
cp -a "$src/wayland-root" "$root"
mkdir -p "$build"
log="$out/build.log"
: >"$log"
step() { # name command...
  echo "=== $1" >>"$log"
  shift
  "$@" >>"$log" 2>&1 || { tail -40 "$log" >&2; echo "build-foot.sh: failed, see $log" >&2; exit 1; }
}
unpack() { # archive dir
  mkdir -p "$build/$2"
  tar -xf "$src/$1" -C "$build/$2" --strip-components=1 --no-same-owner
}

# The host's libraries are those under $root only (as build-wayland.sh: the cross file's properties; the rest: $host).
host="env PKG_CONFIG_LIBDIR=$root/usr/lib/pkgconfig:$root/usr/share/pkgconfig PKG_CONFIG_SYSROOT_DIR=$root"
export PATH="$src/wayland-native/bin:$PATH"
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
meson="python3 $build/meson/meson.py"
# The release build type, at -O2: with optimization and debug given alone the type stays "debug", for which foot
# defines _DEBUG (and runs its unit tests each time it starts).
meson_lib() { # dir options...
  d="$build/$1"
  shift
  $meson setup "$d/build" "$d" --cross-file "$build/cross.ini" --prefix=/usr --libdir=lib --buildtype=release -Doptimization=2 \
    -Db_ndebug=true --default-library=static -Dprefer_static=true --wrap-mode=nodownload "$@"
}
meson_install() { # dir
  # shellcheck disable=SC2086 # $meson is a command and its script
  env DESTDIR="$root" $meson install -C "$build/$1/build" --no-rebuild
}

unpack "pixman-$pixman_version.tar.xz" pixman
off=
for o in loongson-mmi mmx sse2 ssse3 vmx arm-simd neon a64-neon mips-dspr2 rvv gnu-inline-asm openmp gtk libpng tests demos; do
  off="$off -D$o=disabled"
done
# shellcheck disable=SC2086 # $off is a list of words
step pixman meson_lib pixman $off -Dtimers=false
step pixman ninja -C "$build/pixman/build" -j"$jobs"
step pixman meson_install pixman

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

foot_shaping=disabled
if [ "$shaping" = 1 ]; then
  unpack "harfbuzz-$harfbuzz_version.tar.xz" harfbuzz
  off=
  for o in glib gobject cairo chafa icu graphite2 tests introspection docs benchmark utilities fontations coretext directwrite gdi wasm; do
    off="$off -D$o=disabled"
  done
  # shellcheck disable=SC2086
  step HarfBuzz meson_lib harfbuzz -Dfreetype=enabled $off
  step HarfBuzz ninja -C "$build/harfbuzz/build" -j"$jobs"
  step HarfBuzz meson_install harfbuzz

  unpack "utf8proc-$utf8proc_version.tar.gz" utf8proc
  # shellcheck disable=SC2086
  step utf8proc $host cmake -S "$build/utf8proc" -B "$build/utf8proc/build" -G Ninja \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 -DCMAKE_C_COMPILER=wali-cc \
    -DCMAKE_AR="$(command -v llvm-ar)" -DCMAKE_RANLIB="$(command -v llvm-ranlib)" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS_RELEASE="-O2 -DNDEBUG" -DCMAKE_INSTALL_PREFIX=/usr -DCMAKE_INSTALL_LIBDIR=lib \
    -DBUILD_SHARED_LIBS=OFF -DUTF8PROC_ENABLE_TESTING=OFF
  step utf8proc ninja -C "$build/utf8proc/build" -j"$jobs"
  step utf8proc env DESTDIR="$root" cmake --install "$build/utf8proc/build"
  foot_shaping=enabled
fi

# foot, with fcft, tllist and wayland-protocols as its subprojects (the directories its wraps name).
unpack "foot-$foot_version.tar.gz" foot
for p in "fcft-$fcft_version.tar.gz fcft" "tllist-$tllist_version.tar.gz tllist" "wayland-protocols-$protocols_version.tar.xz wayland-protocols"; do
  set -- $p
  mkdir -p "$build/foot/subprojects/$2"
  tar -xf "$src/$1" -C "$build/foot/subprojects/$2" --strip-components=1 --no-same-owner
done
for p in "$here"/patches/foot-*.patch; do patch -s -p1 -d "$build/foot" <"$p"; done
step foot meson_lib foot -Dwerror=false -Ddocs=disabled -Dthemes=false -Dime=true -Dtests=false -Dterminfo=enabled \
  -Dutmp-backend=none -Dgrapheme-clustering=$foot_shaping --force-fallback-for=fcft,tllist,wayland-protocols \
  -Dfcft:svg-backend=none -Dfcft:grapheme-shaping=$foot_shaping -Dfcft:run-shaping=disabled -Dfcft:docs=disabled \
  -Dfcft:examples=false -Dwayland-protocols:tests=false -Dbuild.pkg_config_path="$src/wayland-native/lib/pkgconfig"
step foot ninja -C "$build/foot/build" -j"$jobs" foot f
cp "$build/foot/build/foot" "$out/foot.wasm"
cp "$build/fontconfig/build/fc-cache/fc-cache" "$out/fc-cache.wasm"
rm -rf "$out/terminfo" "$out/licenses"
mkdir -p "$out/terminfo/f" "$out/licenses"
cp "$build/foot/build/f/foot" "$build/foot/build/f/foot-direct" "$out/terminfo/f/"
cp "$build/foot/foot.ini" "$out/foot.ini"
cp "$build/foot/foot.desktop" "$out/foot.desktop"
cp "$build/foot/icons/hicolor/scalable/apps/foot.svg" "$out/foot.svg"
cp "$build/foot/icons/hicolor/48x48/apps/foot.png" "$out/foot.png"
cp "$build/foot/LICENSE" "$out/licenses/foot.LICENSE"
cp "$build/foot/subprojects/fcft/LICENSE" "$out/licenses/fcft.LICENSE"
cp "$build/foot/subprojects/tllist/LICENSE" "$out/licenses/tllist.LICENSE"
cp "$build/pixman/COPYING" "$out/licenses/pixman.COPYING"
cp "$build/freetype/docs/FTL.TXT" "$out/licenses/freetype.FTL.TXT"
cp "$build/expat/COPYING" "$out/licenses/expat.COPYING"
cp "$build/fontconfig/COPYING" "$out/licenses/fontconfig.COPYING"
if [ "$shaping" = 1 ]; then
  cp "$build/harfbuzz/COPYING" "$out/licenses/harfbuzz.COPYING"
  cp "$build/utf8proc/LICENSE.md" "$out/licenses/utf8proc.LICENSE.md"
fi

{
  echo "foot $foot_version MIT https://codeberg.org/dnkl/foot $foot_sha256"
  echo "fcft $fcft_version MIT https://codeberg.org/dnkl/fcft $fcft_sha256"
  echo "tllist $tllist_version MIT https://codeberg.org/dnkl/tllist $tllist_sha256"
  echo "pixman $pixman_version MIT https://gitlab.freedesktop.org/pixman/pixman $pixman_sha256"
  echo "FreeType $freetype_version FTL https://freetype.org $freetype_sha256"
  echo "Expat $expat_version MIT https://github.com/libexpat/libexpat $expat_sha256"
  echo "fontconfig $fontconfig_version HPND-sell-variant AND MIT AND MIT-Modern-Variant AND Unicode-TOU https://gitlab.freedesktop.org/fontconfig/fontconfig $fontconfig_sha256"
  echo "wayland-protocols $protocols_version MIT https://gitlab.freedesktop.org/wayland/wayland-protocols $protocols_sha256"
  if [ "$shaping" = 1 ]; then
    echo "HarfBuzz $harfbuzz_version MIT-Modern-Variant https://github.com/harfbuzz/harfbuzz $harfbuzz_sha256"
    echo "utf8proc $utf8proc_version MIT AND Unicode-DFS-2016 https://github.com/JuliaStrings/utf8proc $utf8proc_sha256"
  fi
  echo
  for f in "$root"/usr/lib/libpixman-1.a "$root"/usr/lib/libfreetype.a "$root"/usr/lib/libexpat.a "$root"/usr/lib/libfontconfig.a \
    "$root"/usr/lib/libharfbuzz.a "$root"/usr/lib/libutf8proc.a "$out"/*.wasm; do
    [ -f "$f" ] && echo "$(wc -c <"$f") $(basename "$f")"
  done
} >"$out/versions.txt"
echo "foot $foot_version (shaping: $foot_shaping): $out/foot.wasm ($(wc -c <"$out/foot.wasm") bytes), $(($(date +%s) - start)) s"
