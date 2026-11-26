#!/bin/sh
# Build the same static font libraries as build-foot.sh without building a terminal.
# Run inside the toolchain image after build-wayland.sh, with its source archive directory.
# Install under /usr in a private root, which may already have Wayland and rendering libraries.
# Usage: build-font-libs.sh <src-dir> <empty-build-dir> <root-dir> <build-log>
set -eu

if [ "$#" -ne 4 ]; then
  echo "usage: $0 <src-dir> <empty-build-dir> <root-dir> <build-log>" >&2
  exit 2
fi
command -v wali-cc >/dev/null && command -v gperf >/dev/null ||
  { echo "run this inside h5box-toolchain:g5 or later (gperf is needed)" >&2; exit 1; }

here=$(cd "$(dirname "$0")" && pwd)
. "$here/font-libs.sh"
src=$(cd "$1" && pwd)
mkdir -p "$2" "$3"
build=$(cd "$2" && pwd)
root=$(cd "$3" && pwd)
log=$4
jobs=${JOBS:-$(nproc)}

[ -f "$src/meson-$meson_version.tar.gz" ] ||
  { echo "$0: no Meson archive in $src, run build-wayland.sh first" >&2; exit 1; }
[ -z "$(ls -A "$build")" ] ||
  { echo "$0: build directory is not empty: $build" >&2; exit 1; }

: >"$log"
font_libs_fetch
font_libs_setup
font_libs_build
