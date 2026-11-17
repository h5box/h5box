#!/bin/sh
# Builds GNU coreutils for h5box as one multi-call program (coreutils.wasm
# is ls, cp, sort, date, ... by the name it is started as, like BusyBox).
# Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-coreutils.sh [out-dir]
#   node tools/prepare-wasm.mjs out/coreutils/coreutils.wasm demo/apps/coreutils.wasm -O
#
# out-dir (default: out/coreutils) receives coreutils.wasm (not yet prepared:
# some programs fork), coreutils.list (the programs in it, one per line) and
# the logs. COREUTILS_VERSION and COREUTILS_SHA256 select another release.
#
# Static, no NLS, no ACLs or extended attributes, no SELinux, no libcap, no
# OpenSSL (the hash programs use gnulib's code), no GMP (factor and expr use
# the bundled mini-gmp). Left out: stdbuf (it preloads a shared library) and
# what coreutils leaves out by default (arch, hostname, kill, uptime, chcon,
# runcon: BusyBox has the first four). printf, seq, sort -g, numfmt and od
# format and parse long double, which wali-musl only does with
# libc-printscan-long-double.a (see the Dockerfile). The kernel has neither
# splice nor vmsplice: told so, cat and yes copy with read and write instead of
# trying them first on every pipe. No prctl: the multi-call program would name
# the process after its whole argv[0] (/usr/bin/sleep, where Debian's sleep is
# "sleep", which pgrep -x and ps -o comm look for); the kernel already names it
# after the program's file name.
set -eu

version=${COREUTILS_VERSION:-9.12}
sha256=${COREUTILS_SHA256:-a480198559733e9b3da999e90543ac6f888a2caa544d8d664c5a1f17e528e210}
out=${1:-out/coreutils}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "$mirror/coreutils/coreutils-$version.tar.xz" "$sha256")
configure_gnu "$build" LIBS=-lc-printscan-long-double ac_cv_func_vmsplice=no ac_cv_func_prctl=no \
  --enable-single-binary=symlinks --enable-no-install-program=stdbuf \
  --disable-acl --disable-xattr --disable-libcap --disable-libsmack --without-selinux \
  --without-openssl --without-libgmp
make_gnu "$build"
cp "$build/src/coreutils" "$out/coreutils.wasm"
# The programs, as configure chose them, by the names they are installed as
# (install is "ginstall" inside, as in `coreutils --help`).
sed -n 's/^single_binary_progs = //p' "$build/Makefile" | tr ' ' '\n' | sed -e '/^$/d' -e 's/^ginstall$/install/' | sort >"$out/coreutils.list"
echo "coreutils $version: $out/coreutils.wasm ($(wc -c <"$out/coreutils.wasm") bytes, $(wc -l <"$out/coreutils.list") programs, $(($(date +%s) - start)) s)"
