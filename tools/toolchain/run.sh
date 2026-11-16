#!/bin/sh
# Runs a command in the toolchain image, with the current directory mounted at
# /work and files created as the calling user:
#   tools/toolchain/run.sh wali-cc -O2 -o hello.wasm hello.c
#   tools/toolchain/run.sh tools/toolchain/build-busybox.sh out/busybox
# H5BOX_DOCKER_ARGS adds options to docker run, split at spaces; a --name
# there replaces the default one:
#   H5BOX_DOCKER_ARGS='--name my-build --cpuset-cpus 0-3' tools/toolchain/run.sh ...
set -eu
[ $# -gt 0 ] || set -- bash
tty=
if [ -t 0 ] && [ -t 1 ]; then tty=-it; fi
# shellcheck disable=SC2086 # $tty is empty or one flag; the extra options are split on purpose
exec docker run --rm $tty --name "h5box-run-$$" ${H5BOX_DOCKER_ARGS:-} \
  -u "$(id -u):$(id -g)" -e HOME=/tmp \
  -v "$PWD:/work" -w /work \
  "${H5BOX_TOOLCHAIN_IMAGE:-h5box-toolchain}" "$@"
