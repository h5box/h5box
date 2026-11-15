#!/bin/sh
# Runs a command in the toolchain image, with the current directory mounted at
# /work and files created as the calling user:
#   tools/toolchain/run.sh wali-cc -O2 -o hello.wasm hello.c
#   tools/toolchain/run.sh tools/toolchain/build-busybox.sh out/busybox
set -eu
[ $# -gt 0 ] || set -- bash
tty=
if [ -t 0 ] && [ -t 1 ]; then tty=-it; fi
# shellcheck disable=SC2086 # $tty is empty or one flag
exec docker run --rm $tty --name "h5box-run-$$" \
  -u "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PWD:/work" -w /work \
  "${H5BOX_TOOLCHAIN_IMAGE:-h5box-toolchain}" "$@"
