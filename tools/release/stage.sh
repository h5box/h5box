#!/bin/sh
# stage.sh <version>: lays out the two attachments of h5box <version> under $RELEASE_OUT/stage, from the previous
# release's ($RELEASE_PREV, read only) and the program package $RELEASE_APPS (release.sh says what each variable
# is):
#   h5box-apps-<v>/         apps/ (the package's, node.jsexe and npm.tar.gz the regression's), LICENSES/ (the
#                           previous release's), THIRD-PARTY.md, README.md
#   h5box-apps-<v>-source/  upstream/<component>/, h5box/, patches/, rust/, README.md
# What the previous release has unchanged is a hard link (to the file its stage/ links to), never a copy, and
# nothing here writes to it: permissions are left to tar (finalize.sh). The documents are THIRD-PARTY.md.in,
# README-bin.md.in and README-src.md.in next to this script with the version and the number of programs filled
# in. Then it checks that the source attachment has what the rebuilt programs were built from (the sha256 their
# build scripts pin) and writes work/source.sha256 and work/apps.sha256. Light: links, small copies, sha256sum.
#
# As it is, it stages 0.3.0 on 0.1.0: unzip.wasm and ffmpeg.wasm rebuilt, node.jsexe the regression's. A release
# that rebuilds other programs changes the commits below, the files it adds to the source attachment and the
# checks of what they were built from.
set -eu
[ $# -eq 1 ] || { echo "usage: stage.sh <version>" >&2; exit 2; }
V=$1
case $V in '' | *[!0-9A-Za-z.-]*) echo "bad version: $V" >&2; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
: "${RELEASE_OUT:?the directory to make the release in}" "${RELEASE_PREV:?the previous release's stage/}"
: "${RELEASE_APPS:?the program package (.tgz)}" "${RELEASE_INPUTS:?node/, h5box-src/ and dl/}"
mkdir -p "$RELEASE_OUT"
R=$(cd "$RELEASE_OUT" && pwd)
PREV=$(cd "$RELEASE_PREV" && pwd)
IN=$(cd "$RELEASE_INPUTS" && pwd)
APPS=$(cd "$(dirname "$RELEASE_APPS")" && pwd)/$(basename "$RELEASE_APPS")
P=${RELEASE_PREV_VERSION:-0.1.0}
OLD_BIN=$PREV/h5box-apps-$P
OLD_SRC=$PREV/h5box-apps-$P-source
W=$R/work
BIN=$R/stage/h5box-apps-$V
SRC=$R/stage/h5box-apps-$V-source
# The commits that unzip.wasm and ffmpeg.wasm were built at (their tools/toolchain/ in h5box-src/, made with
# git archive --prefix=toolchain-<commit>/ <commit> tools/toolchain); patches/ is that of PATCHES_COMMIT.
UNZIP_COMMIT=3532848
FFMPEG_COMMIT=3582087
PATCHES_COMMIT=$UNZIP_COMMIT
# The tree node.jsexe was built from (the whole repository, h5box-src/h5box-<commit>.tar.gz), and its sha256.
NODE_COMMIT=1eb313c
NODE_SHA256=719cf5f89c98d82ccf7ac411263343ef3bab16b15b0cf09002be1d6a4efd6090
# The previous release's toolchain of the ffmpeg it shipped: no program in this package was built from it.
DROPPED=./h5box/toolchain-5dc04dd.tar.gz
mkdir -p "$W"
cd "$W"
rm -rf "$R/stage" tmp && mkdir -p "$BIN/apps" "$SRC" tmp

# --- binary: apps/, LICENSES/ ------------------------------------------------------------------
tar -xzf "$APPS" -C tmp
for f in tmp/*; do
  n=${f##*/}
  if cmp -s "$f" "$OLD_BIN/apps/$n"; then ln "$OLD_BIN/apps/$n" "$BIN/apps/$n"; else mv "$f" "$BIN/apps/$n"; echo "apps/$n: from ${APPS##*/}, not in $P's"; fi
done
# node.jsexe and npm.tar.gz are not taken from the package: the regression builds them from the tree (tools/nodejs/
# build.mjs). node/ has the two that the regression of NODE_COMMIT's tree built and ran (scripts/regress-docker.ts
# keeps them in its cache); NODE_SHA256 is that node.jsexe's.
[ "$(sha256sum < "$IN/node/node.jsexe" | cut -c1-64)" = "$NODE_SHA256" ] || { echo "node/node.jsexe is not $NODE_SHA256" >&2; exit 1; }
rm -f "$BIN/apps/node.jsexe"
cp -p "$IN/node/node.jsexe" "$BIN/apps/node.jsexe"
cmp -s "$IN/node/npm.tar.gz" "$BIN/apps/npm.tar.gz" || { echo "node/npm.tar.gz differs from the package's" >&2; exit 1; }
echo "apps/node.jsexe: built from $NODE_COMMIT's tree (the regression's), not $P's; npm.tar.gz the same as $P's"
rm -rf tmp && mkdir tmp
cp -al "$OLD_BIN/LICENSES" "$BIN/LICENSES"
(cd "$BIN/apps" && sha256sum -- * ) > apps.sha256
nfiles=$(wc -l < apps.sha256)

# --- documents ---------------------------------------------------------------------------------
for d in THIRD-PARTY README-bin README-src; do
  sed -e "s/@VERSION@/$V/g" -e "s/@NFILES@/$nfiles/g" "$here/$d.md.in" > "$d.md"
  ! grep -n '@[A-Z]*@' "$d.md" || { echo "$d.md: placeholder left" >&2; exit 1; }
done
cp THIRD-PARTY.md "$BIN/THIRD-PARTY.md"
cp README-bin.md "$BIN/README.md"
cp README-src.md "$SRC/README.md"

# --- source: the previous release's, linked, but for patches/ and the dropped toolchain; the rebuilds' additions --
(cd "$OLD_SRC" && find . \( -type f -o -type l \) ! -name SHA256SUMS ! -name README.md ! -path './patches/*' ! -path "$DROPPED") |
  LC_ALL=C sort | while read -r p; do
    mkdir -p "$SRC/${p%/*}"
    ln "$(readlink -f "$OLD_SRC/$p")" "$SRC/$p"
  done
ln "$IN/dl/unzip_6.0-31ubuntu1.debian.tar.xz" "$SRC/upstream/unzip/"
ln "$IN/h5box-src/toolchain-$UNZIP_COMMIT.tar.gz" "$IN/h5box-src/toolchain-$FFMPEG_COMMIT.tar.gz" "$IN/h5box-src/h5box-$NODE_COMMIT.tar.gz" "$SRC/h5box/"
for c in "$UNZIP_COMMIT" "$FFMPEG_COMMIT" "$PATCHES_COMMIT"; do [ -d "tmp/toolchain-$c" ] || tar -xzf "$IN/h5box-src/toolchain-$c.tar.gz" -C tmp; done
mkdir "$SRC/patches"
cp "tmp/toolchain-$PATCHES_COMMIT"/tools/toolchain/patches/*.patch "tmp/toolchain-$PATCHES_COMMIT"/tools/toolchain/rust/patches/*.patch "$SRC/patches/"
(cd "$SRC" && find . -type f ! -name SHA256SUMS ! -name README.md | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum) > source.sha256

# --- what the rebuilt programs were built from ---------------------------------------------------
bad=0
has() { # <sha256> <path under the source attachment>: that file is there with that sha256
  if [ -n "$1" ] && grep -qxF "$1  $2" source.sha256; then echo "ok $2"; else echo "MISSING $2 ($1)"; bad=1; fi
}
pin() { sed -n "s/^$2=\${[A-Z0-9_]*:-\([0-9a-f]\{64\}\)}\$/\1/p; s/^$2=\([0-9a-f]\{64\}\)\$/\1/p" "$1"; }
# unzip.wasm (and zip.wasm, built with it): build-infozip.sh of UNZIP_COMMIT.
s=tmp/toolchain-$UNZIP_COMMIT/tools/toolchain
has "$(pin "$s/build-infozip.sh" zip_sha256)" upstream/zip/zip30.tar.gz
has "$(pin "$s/build-infozip.sh" zip_debian_sha256)" upstream/zip/zip_3.0-16.debian.tar.xz
has "$(pin "$s/build-infozip.sh" unzip_sha256)" upstream/unzip/unzip60.tar.gz
has "$(pin "$s/build-infozip.sh" unzip_debian_sha256)" upstream/unzip/unzip_6.0-31.debian.tar.xz
has "$(pin "$s/build-infozip.sh" unzip_ubuntu_sha256)" upstream/unzip/unzip_6.0-31ubuntu1.debian.tar.xz
iconv=$(sed -n 's/^unzip_iconv=//p' "$s/build-infozip.sh")
got=$(tar -xJOf "$SRC/upstream/unzip/unzip_6.0-31ubuntu1.debian.tar.xz" "$iconv" | sha256sum | cut -c1-64)
[ "$got" = "$(pin "$s/build-infozip.sh" unzip_iconv_sha256)" ] && echo "ok $iconv in the Ubuntu package" || { echo "MISMATCH $iconv: $got"; bad=1; }
for p in "$s"/patches/infozip-*.patch; do
  cmp -s "$p" "$SRC/patches/${p##*/}" && echo "ok patches/${p##*/} = $UNZIP_COMMIT's" || { echo "DIFFERS patches/${p##*/} from $UNZIP_COMMIT's"; bad=1; }
done
# ffmpeg.wasm: build-ffmpeg.sh of FFMPEG_COMMIT (x264 and x265 are for the GPL build only), and the libc++ source of its image.
s=tmp/toolchain-$FFMPEG_COMMIT/tools/toolchain
for v in ffmpeg openh264 libvpx opus ogg vorbis lame webp dav1d zlib; do
  h=$(pin "$s/build-ffmpeg.sh" "${v}_sha256")
  p=$(grep "^$h  upstream/" source.sha256 | cut -c67-) || true
  if [ -n "$h" ] && [ -n "$p" ]; then echo "ok $p ($v)"; else echo "MISSING $v ($h)"; bad=1; fi
done
h=$(sed -n 's/^ARG LLVM_SRC_SHA256=//p' "$s/Dockerfile")
has "$h" upstream/llvm/llvm-project-23.1.4.src.tar.xz
for p in "$s"/patches/ffmpeg-*.patch; do
  cmp -s "$p" "$SRC/patches/${p##*/}" && echo "ok patches/${p##*/} = $FFMPEG_COMMIT's" || echo "note: patches/${p##*/} differs from $FFMPEG_COMMIT's (h5box/toolchain-$FFMPEG_COMMIT.tar.gz has the one built)"
done
# The image both were built in (h5box-toolchain:w10) is ff4f2ae's: the same Dockerfile, wali-cc and wali-musl patches.
tar -xzf "$SRC/h5box/toolchain-ff4f2ae.tar.gz" -C tmp
for f in Dockerfile wali-cc wali-configure $(cd tmp/toolchain-ff4f2ae/tools/toolchain && ls patches/wali-musl-*.patch patches/linux-uapi-*.patch); do
  cmp -s "tmp/toolchain-ff4f2ae/tools/toolchain/$f" "$s/$f" || { echo "DIFFERS $f: $FFMPEG_COMMIT and ff4f2ae (the image's)"; bad=1; }
done
echo "image inputs: $FFMPEG_COMMIT = ff4f2ae"
rm -rf tmp
[ $bad = 0 ] || { echo "STAGE-FAILED"; exit 1; }
echo "apps: $nfiles files; source: $(wc -l < source.sha256) files, $(du -sh "$SRC" | cut -f1) (hard links)"
echo STAGE-DONE
