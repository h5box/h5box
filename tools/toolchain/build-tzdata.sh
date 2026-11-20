#!/bin/sh
# Builds the time zone database for h5box: /usr/share/zoneinfo as
# tzdata.tar.gz, compiled from IANA's tzdata with the zic of the same tzcode
# release (built for the build machine). Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-tzdata.sh [out-dir]
#   cp out/tzdata/tzdata.tar.gz demo/apps/
#
# out-dir (default: out/tzdata) receives tzdata.tar.gz. TZ_VERSION,
# TZDATA_SHA256 and TZCODE_SHA256 select another release. "Fat" files (zic -b
# fat, as Debian's tzdata package has them): besides the 64-bit data that musl
# and Python's zoneinfo read, each has the 32-bit table of transitions up to
# 2037 that zic's default ("slim") leaves empty and that older readers take
# alone (python-dateutil 2.9's tz.gettz() gave UTC for every zone of slim
# files; tools/toolchain/wheels/python-dateutil.sh checks it). The regions of
# Debian's tzdata package, with the backward-compatible names (as hard links)
# and the tables (zone.tab, zone1970.tab, iso3166.tab, tzdata.zi) that tools read. The
# release is signed by its maintainer (Paul Eggert); the sha256 pinned here is
# of the tarballs whose signatures were checked.
set -eu

version=${TZ_VERSION:-2026f}
tzdata_sha256=${TZDATA_SHA256:-01b4a91cec5167ed48c11e8ab78f2048cead78ce94b0cafcad0ae8c5a3044d3d}
tzcode_sha256=${TZCODE_SHA256:-5a18da01393679ef2559214dc687563f7f3d05691f6f58b7fbc0166f3e796cd6}
out=${1:-out/tzdata}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
dir="$src/tz-$version"
rm -rf "$dir"
mkdir -p "$dir"
for part in tzdata:$tzdata_sha256 tzcode:$tzcode_sha256; do
  file="$src/${part%%:*}$version.tar.gz"
  fetch "https://data.iana.org/time-zones/releases/${part%%:*}$version.tar.gz" "$file" "${part#*:}"
  tar -xzf "$file" -C "$dir"
done
make -C "$dir" CC=gcc CFLAGS=-O2 zic tzdata.zi >"$out/build.log" 2>&1
root=$(mktemp -d)
zoneinfo="$root/usr/share/zoneinfo"
mkdir -p "$zoneinfo"
(cd "$dir" && ./zic -b fat -d "$zoneinfo" africa antarctica asia australasia europe northamerica southamerica \
  etcetera backward factory)
cp "$dir/zone.tab" "$dir/zone1970.tab" "$dir/iso3166.tab" "$dir/tzdata.zi" "$zoneinfo/"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$root" -cf - usr | gzip -n9 >"$out/tzdata.tar.gz"
echo "tzdata $version: $out/tzdata.tar.gz ($(wc -c <"$out/tzdata.tar.gz") bytes, $(find "$zoneinfo" -type f | wc -l) files, $(($(date +%s) - start)) s)"
rm -rf "$root" "$dir"
