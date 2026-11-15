#!/bin/sh
# Builds the toolchain image (tag: $H5BOX_TOOLCHAIN_IMAGE, default
# h5box-toolchain). Extra arguments go to docker build, for example
#   tools/toolchain/build-image.sh --build-arg LLVM_VERSION=23.1.5 --build-arg LLVM_SHA256=...
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec docker build -t "${H5BOX_TOOLCHAIN_IMAGE:-h5box-toolchain}" "$@" "$here"
