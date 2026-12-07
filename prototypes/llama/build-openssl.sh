#!/usr/bin/env bash
# Builds OpenSSL 3.5.9 static libraries (libssl.a, libcrypto.a) for h5box WALI,
# matching tools/toolchain/build-python.sh, so llama.cpp's -hf / https download works.
# Runs inside h5box-toolchain:sc3 with /work writable.
set -euo pipefail

WORK=${WORK:-/work}
OPENSSL_VERSION=${OPENSSL_VERSION:-3.5.9}
OPENSSL_SHA256=${OPENSSL_SHA256:-603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a}
PREFIX=${PREFIX:-$WORK/openssl-wali}
SRC_DIR=${SRC_DIR:-$WORK/src-openssl}
JOBS=${JOBS:-16}

mkdir -p "$SRC_DIR" "$PREFIX"
TARBALL="$SRC_DIR/openssl-$OPENSSL_VERSION.tar.gz"
if [ ! -f "$TARBALL" ]; then
  curl -fsSL -o "$TARBALL.part" \
    "https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION/openssl-$OPENSSL_VERSION.tar.gz"
  mv "$TARBALL.part" "$TARBALL"
fi
echo "$OPENSSL_SHA256  $TARBALL" | sha256sum -c --quiet -

BUILD_SRC="$SRC_DIR/openssl-$OPENSSL_VERSION"
rm -rf "$BUILD_SRC"
tar -xzf "$TARBALL" -C "$SRC_DIR"

cd "$BUILD_SRC"
./Configure linux-generic32 no-asm no-shared no-dso no-engine no-async no-afalgeng no-tests no-docs \
  --prefix="$PREFIX" --libdir=lib --openssldir=/etc/ssl -O2 -fvisibility=hidden
make -j"$JOBS" build_libs
make install_dev

ls -lh "$PREFIX/lib/libssl.a" "$PREFIX/lib/libcrypto.a"
