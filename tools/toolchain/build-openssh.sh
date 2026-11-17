#!/bin/sh
# Builds the OpenSSH client programs for h5box: ssh, scp and ssh-keygen.
# Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-openssh.sh [out-dir]
#   for p in ssh scp ssh-keygen; do node tools/prepare-wasm.mjs out/openssh/$p.wasm demo/apps/$p.wasm -O; done
#
# out-dir (default: out/openssh) receives the three programs and the logs.
# OPENSSH_VERSION and OPENSSH_SHA256 select another release. Without OpenSSL
# (ssh -Q): ed25519 keys (and the mldsa44 hybrid), curve25519, sntrup761 and
# mlkem768 key exchange, chacha20-poly1305 and aes-ctr from its bundled code;
# no RSA or ECDSA keys, no aes-gcm. No zlib (no compression), no PAM, no
# Kerberos, no security keys. No server: a box has no sshd.
set -eu

version=${OPENSSH_VERSION:-10.6p2}
sha256=${OPENSSH_SHA256:-9ae44872090cf2f06b3cf9ff147e7f16f309671340763ed2f99248398ae29d5b}
out=${1:-out/openssh}
. "$(dirname "$0")/gnu.sh"

start=$(date +%s)
build=$(unpack "https://cdn.openbsd.org/pub/OpenBSD/OpenSSH/portable/openssh-$version.tar.gz" "$sha256")
configure_gnu "$build" --without-openssl --without-zlib --without-pam --without-kerberos5 --without-libedit \
  --disable-security-key --without-security-key-builtin --disable-pkcs11 --disable-lastlog --disable-utmp \
  --disable-utmpx --disable-wtmp --disable-wtmpx --sysconfdir=/etc/ssh --with-privsep-path=/var/empty \
  --disable-strip
make_gnu "$build" ssh scp ssh-keygen
for p in ssh scp ssh-keygen; do cp "$build/$p" "$out/$p.wasm"; done
echo "openssh $version: $(cd "$out" && wc -c ssh.wasm scp.wasm ssh-keygen.wasm | tr '\n' ' ')$(($(date +%s) - start)) s"
