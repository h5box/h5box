#!/bin/sh
# Builds Info-ZIP's zip and unzip for h5box (unzip is also zipinfo by that
# name), with Debian's patches. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-infozip.sh [out-dir]
#   for p in zip unzip; do node tools/prepare-wasm.mjs out/infozip/$p.wasm demo/apps/$p.wasm -O; done
#
# out-dir (default: out/infozip) receives zip.wasm, unzip.wasm and the logs.
# zip 3.0 and unzip 6.0 are the last releases (2008, 2009); Debian's patch
# series (the debian/ tarballs of zip 3.0-16 and unzip 6.0-31, pinned here)
# fix the security holes found since (CVE-2014-8139 to CVE-2022-0530, zip
# bombs, command injection in zip -TT) and build problems, as every
# distribution ships them. Each is built with its own unix/Makefile and
# configure, as C89 (the code has K&R definitions, which C23 rejects), without
# bzip2.
#
# unzip also gets -O and -I (the charset of names in archives made on DOS,
# Windows, OS/2, and elsewhere): ALT Linux's iconv patch, which Ubuntu, Fedora
# and Arch ship, as Ubuntu's 6.0-31ubuntu1 has it on top of this same Debian
# series (its debian/ tarball pinned here, and the patch in it); then h5box's
# patches/infozip-unzip-default-charset.patch: without them a name that is not
# UTF-8 is tried as GB18030 (docs/userland.md). Last, in place of Debian's
# banner, patches/infozip-unzip-this-is-h5box-unzip.patch marks it as h5box's
# modified build, as the Info-ZIP license asks of altered versions (condition
# 3), its original authors still named. zip has Debian's patches, then
# patches/infozip-zip-this-is-h5box-zip.patch marks it the same way (Debian
# ships it with Info-ZIP's banners).
set -eu

zip_sha256=f0e8bb1f9b7eb0b01285495a2699df3a4b766784c1765a8f1aeedf63c0806369
zip_debian=3.0-16
zip_debian_sha256=fa79a0226f00f487b290489f62e1cd7f4a338df529a1e413fea4d168b8eee8f7
unzip_sha256=036d96991646d0449ed0aa952e4fbe21b476ce994abc276e49d30e686708bd37
unzip_debian=6.0-31
unzip_debian_sha256=d7dc23f5254c6711dc05f467e70236cfd50a7931001c6152904474b19f295c38
unzip_ubuntu=6.0-31ubuntu1
unzip_ubuntu_sha256=7a39f16123ec664073b997690bddd68f5e9d1c8cc36e8b2a249c3ba8b73b221c
unzip_iconv=debian/patches/unzip60-alt-iconv-utf8.patch
unzip_iconv_sha256=e76e6d6ec99cd2c839730051e841c2877a340a0de4a8fb1e4fa3d0667996a41c
out=${1:-out/infozip}
. "$(dirname "$0")/gnu.sh"

# build <name> <tarball url> <sha256> <debian version> <debian sha256> <letter>: prints the directory.
build() {
  dir=$(unpack "$2" "$3")
  deb="$src/${1}_$4.debian.tar.xz"
  fetch "https://deb.debian.org/debian/pool/main/$6/$1/${1}_$4.debian.tar.xz" "$deb" "$5" >&2
  tar -xJf "$deb" -C "$dir"
  while read -r p; do
    case $p in '' | '#'*) continue ;; esac
    patch -s -p1 -d "$dir" <"$dir/debian/patches/$p"
  done <"$dir/debian/patches/series"
  echo "$dir"
}

start=$(date +%s)
# -I. -DUNIX as unix/Makefile passes them; large files as its configure finds them on Linux (it runs a test
# program, which a cross build cannot).
cflags='-O2 -std=gnu89 -Wno-implicit-int -Wno-int-conversion -Wno-deprecated-non-prototype -I. -DUNIX -DLARGE_FILE_SUPPORT -DZIP64_SUPPORT'
z=$(build zip https://downloads.sourceforge.net/project/infozip/Zip%203.x%20%28latest%29/3.0/zip30.tar.gz \
  "$zip_sha256" "$zip_debian" "$zip_debian_sha256" z)
patch -s -p1 -d "$z" <"$here/patches/infozip-zip-this-is-h5box-zip.patch"
# Its banners name the Debian version pinned above.
grep -q "(Debian $zip_debian patches)" "$z/revision.h" && grep -q "\[patches: Debian $zip_debian, h5box\]" "$z/zip.c" ||
  { echo "infozip-zip-this-is-h5box-zip.patch does not name Debian $zip_debian" >&2; exit 1; }
(cd "$z" && sh unix/configure wali-cc "$cflags -DNO_BZIP2_SUPPORT" >"$out/configure-zip.log" 2>&1)
# flags (written by configure) holds make assignments with quoted values, as unix/Makefile reads it.
(cd "$z" && eval "make -f unix/Makefile zip $(cat flags)") >"$out/build-zip.log" 2>&1 || { tail -30 "$out/build-zip.log" >&2; exit 1; }
u=$(build unzip https://downloads.sourceforge.net/project/infozip/UnZip%206.x%20%28latest%29/UnZip%206.0/unzip60.tar.gz \
  "$unzip_sha256" "$unzip_debian" "$unzip_debian_sha256" u)
ubuntu="$src/unzip_$unzip_ubuntu.debian.tar.xz"
fetch "https://launchpad.net/ubuntu/+archive/primary/+sourcefiles/unzip/$unzip_ubuntu/unzip_$unzip_ubuntu.debian.tar.xz" \
  "$ubuntu" "$unzip_ubuntu_sha256"
tar -xJOf "$ubuntu" "$unzip_iconv" >"$u/iconv.patch"
echo "$unzip_iconv_sha256  $u/iconv.patch" | sha256sum -c --quiet -
patch -s -p1 -d "$u" <"$u/iconv.patch"
patch -s -p1 -d "$u" <"$here/patches/infozip-unzip-default-charset.patch"
patch -s -p1 -d "$u" <"$here/patches/infozip-unzip-this-is-h5box-unzip.patch"
# Its banners name the Debian and Ubuntu versions pinned above.
grep -q "(Debian $unzip_debian, ALT -O/-I patches)" "$u/unzip.c" && grep -q "(Ubuntu $unzip_ubuntu), h5box]" "$u/unzip.c" ||
  { echo "infozip-unzip-this-is-h5box-unzip.patch does not name Debian $unzip_debian and Ubuntu $unzip_ubuntu" >&2; exit 1; }
# unzip's defines are Debian's (debian/rules): ISO dates in listings, and the rest of its behaviour.
(cd "$u" && sh unix/configure wali-cc "$cflags -DACORN_FTYPE_NFS -DWILD_STOP_AT_DIR -DUNICODE_SUPPORT -DUNICODE_WCHAR \
  -DUTF8_MAYBE_NATIVE -DNO_LCHMOD -DDATE_FORMAT=DF_YMD -DIZ_HAVE_UXUIDGID -DNOMEMCPY -DNO_WORKING_ISPRINT" \
  >"$out/configure-unzip.log" 2>&1)
# An empty IZ_BZIP2 leaves a bare -L on the link line, which swallows unzip.o; and no -s, which would
# strip target_features as well (docs/toolchain.md).
(cd "$u" && eval "make -f unix/Makefile unzip $(cat flags) IZ_BZIP2=bzip2 LF2=") >"$out/build-unzip.log" 2>&1 ||
  { tail -30 "$out/build-unzip.log" >&2; exit 1; }
cp "$z/zip" "$out/zip.wasm"
cp "$u/unzip" "$out/unzip.wasm"
echo "zip 3.0 ($zip_debian) and unzip 6.0 ($unzip_debian, iconv of $unzip_ubuntu): $(cd "$out" && wc -c zip.wasm unzip.wasm | tr '\n' ' ')$(($(date +%s) - start)) s"
