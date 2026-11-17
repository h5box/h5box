#!/bin/sh
# Builds curl (static, with Mbed TLS, nghttp2 and zlib) for h5box, and
# tlsproxy, a TLS test server made with the same Mbed TLS. Runs inside the
# toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-curl.sh [out-dir]
#   node tools/prepare-wasm.mjs out/curl/curl.wasm demo/apps/curl.wasm -O
#   node tools/prepare-wasm.mjs out/curl/tlsproxy.wasm demo/apps/tlsproxy.wasm -O
#   cp out/curl/ca-certificates.crt demo/apps/
#
# Sources are downloaded and checked into $CURL_SRC (default: src/) and built
# there. out-dir (default: out/curl) receives curl.wasm (it neither forks nor
# uses setjmp: prepare-wasm only adds the signal checks), tlsproxy.wasm (it
# forks), ca-certificates.crt, the configuration (curl.config: curl -V
# and the configure arguments) and the build logs. The static libraries and
# headers stay in $CURL_PREFIX (default $CURL_SRC/curl-<version>-wali:
# libcurl, Mbed TLS, nghttp2, zlib), where build-git.sh links them into
# git-remote-http. CURL_VERSION and CURL_SHA256, MBEDTLS_VERSION and
# MBEDTLS_SHA256, NGHTTP2_VERSION and NGHTTP2_SHA256, ZLIB_VERSION and
# ZLIB_SHA256, CACERT_DATE and CACERT_SHA256 select other releases (inside
# the image: run.sh env NAME=value ...).
#
# TLS library: Mbed TLS 4.1, the long-term support branch (until March 2029).
# curl supports it as a first-class backend, it is plain portable C (no
# assembly, no perl at build time, no platform to add for wasm32), and it is
# small: tlsproxy, Mbed TLS and musl, is 0.58 MB, where OpenSSL's libcrypto
# and libssl alone take several, linked into curl and git-remote-http each.
# Mbed TLS 4 builds with CMake only; the toolchain image has it.
#
# What curl.wasm has: HTTP/1.1, HTTP/2 (nghttp2, the library only: over TLS
# by ALPN, curl's default for https://, and in clear text with
# --http2-prior-knowledge or Upgrade: h2c), HTTPS (TLS 1.2 and 1.3),
# WebSockets, zlib (--compressed), cookies, proxies, IPv6 and UNIX sockets,
# and the other protocols that need no further library (FILE, FTP(S),
# SMTP(S), IMAP(S), POP3(S), MQTT, TELNET, TFTP, DICT, GOPHER(S), RTSP). Left
# out: HTTP/3 (ngtcp2 and nghttp3 need outbound UDP for QUIC and a TLS
# library with a QUIC interface, which Mbed TLS does not have), brotli and
# zstd, libpsl, libidn2, libssh2, LDAP, NTLM (off by default in curl, and it
# would need DES, which Mbed TLS 4 dropped) and so SMB. Names are resolved
# without a resolver thread (a thread is a Web Worker in h5box).
#
# CA certificates: the Mozilla bundle as the curl project publishes it
# (https://curl.se/docs/caextract.html), pinned by date and sha256. curl and
# libcurl look for it at /etc/ssl/certs/ca-certificates.crt, where Debian,
# Ubuntu and Alpine keep theirs; a box needs that file for HTTPS (git uses
# libcurl, so it needs nothing else). --cacert, CURL_CA_BUNDLE or git's
# http.sslCAInfo point elsewhere.
#
# tlsproxy (tools/toolchain/tlsproxy.c) makes a test CA and puts TLS in front
# of a plain TCP server; the tests run it in front of BusyBox httpd.
set -eu

curl_version=${CURL_VERSION:-8.23.0}
curl_sha256=${CURL_SHA256:-8dadd7d2536a314f982ad05a651b713f426bf7d02cc2c76cffb9796f2218e6c5}
mbedtls_version=${MBEDTLS_VERSION:-4.1.1}
mbedtls_sha256=${MBEDTLS_SHA256:-3359a349e23db3d5536fcee032ae7b2ecbfc08972fab643089b5cbf2a375c98c}
nghttp2_version=${NGHTTP2_VERSION:-1.71.0}
nghttp2_sha256=${NGHTTP2_SHA256:-c0f55121d88650e4b9227aec28cebaf664d2417ca60fe70be0f8d38829f52116}
zlib_version=${ZLIB_VERSION:-1.4}
zlib_sha256=${ZLIB_SHA256:-4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c}
cacert_date=${CACERT_DATE:-2026-11-05}
cacert_sha256=${CACERT_SHA256:-427c064216761a1e72a8b30f0d954d08cb6e4435a82091fb865afd20c8497285}
out=${1:-out/curl}
src=${CURL_SRC:-src}
jobs=${JOBS:-$(nproc)}

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}
# zlib.net moves old releases to fossils/ (as .tar.gz only); the GitHub
# release keeps the same .tar.xz.
fetch "https://github.com/madler/zlib/releases/download/v$zlib_version/zlib-$zlib_version.tar.xz" \
  "$src/zlib-$zlib_version.tar.xz" "$zlib_sha256"
fetch "https://github.com/Mbed-TLS/mbedtls/releases/download/mbedtls-$mbedtls_version/mbedtls-$mbedtls_version.tar.bz2" \
  "$src/mbedtls-$mbedtls_version.tar.bz2" "$mbedtls_sha256"
fetch "https://github.com/nghttp2/nghttp2/releases/download/v$nghttp2_version/nghttp2-$nghttp2_version.tar.xz" \
  "$src/nghttp2-$nghttp2_version.tar.xz" "$nghttp2_sha256"
fetch "https://curl.se/download/curl-$curl_version.tar.xz" "$src/curl-$curl_version.tar.xz" "$curl_sha256"
fetch "https://curl.se/ca/cacert-$cacert_date.pem" "$src/cacert-$cacert_date.pem" "$cacert_sha256"

start=$(date +%s)
# Everything installs into one private prefix: headers and static libraries.
prefix=${CURL_PREFIX:-$src/curl-$curl_version-wali}
rm -rf "$prefix"

# zlib.
zlib="$src/zlib-$zlib_version"
rm -rf "$zlib"
tar -xJf "$zlib.tar.xz" -C "$src"
(
  cd "$zlib"
  CC=wali-cc AR=llvm-ar RANLIB=llvm-ranlib CFLAGS=-O2 ./configure --static --prefix="$prefix" >"$out/zlib.log" 2>&1
  make -j"$jobs" libz.a >>"$out/zlib.log" 2>&1
  make install >>"$out/zlib.log" 2>&1
) || { tail -30 "$out/zlib.log" >&2; exit 1; }

# Mbed TLS (and TF-PSA-Crypto, its cryptography, in the same release): the
# default configuration, libraries only. PSA takes its entropy from
# /dev/urandom (musl is not glibc, so Mbed TLS does not try getrandom).
mbedtls="$src/mbedtls-$mbedtls_version"
rm -rf "$mbedtls"
tar -xjf "$mbedtls.tar.bz2" -C "$src"
(
  cmake -S "$mbedtls" -B "$mbedtls/build" \
    -DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
    -DCMAKE_C_COMPILER=wali-cc -DCMAKE_AR="$(command -v llvm-ar)" -DCMAKE_RANLIB="$(command -v llvm-ranlib)" \
    -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix" \
    -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF \
    -DMBEDTLS_FATAL_WARNINGS=OFF -DTF_PSA_CRYPTO_FATAL_WARNINGS=OFF
  cmake --build "$mbedtls/build" -j"$jobs"
  cmake --install "$mbedtls/build"
) >"$out/mbedtls.log" 2>&1 || { tail -30 "$out/mbedtls.log" >&2; exit 1; }
mbedtls_libs="-lmbedtls -lmbedx509 -ltfpsacrypto"

# nghttp2, curl's HTTP/2: the library only (--enable-lib-only: no programs,
# examples or C++), so only lib/ is built and installed (the top-level make
# would also visit the test and documentation directories). It needs nothing
# but libc.
nghttp2="$src/nghttp2-$nghttp2_version"
rm -rf "$nghttp2"
tar -xJf "$nghttp2.tar.xz" -C "$src"
(
  cd "$nghttp2"
  CFLAGS=-O2 wali-configure ./configure --prefix="$prefix" --disable-shared --enable-static --enable-lib-only
  make -C lib -j"$jobs"
  make -C lib install
) >"$out/nghttp2.log" 2>&1 || { tail -30 "$out/nghttp2.log" >&2; exit 1; }

# curl. Without a resolver thread, curl would time a name lookup out with
# alarm() and siglongjmp() out of the signal handler; curl_disallow_alarm
# turns that off (musl's resolver has its own timeouts, 5 s and 2 attempts by
# default), so curl.wasm neither forks nor uses setjmp and needs no Asyncify.
build="$src/curl-$curl_version"
rm -rf "$build"
tar -xJf "$build.tar.xz" -C "$src"
# h5box's changes (patches/curl-*.patch).
for p in "$here"/patches/curl-*.patch; do patch -s -p1 -d "$build" <"$p"; done
set -- --prefix="$prefix" --disable-shared --enable-static \
  --with-mbedtls="$prefix" --with-nghttp2="$prefix" --with-zlib="$prefix" \
  --with-ca-bundle=/etc/ssl/certs/ca-certificates.crt --without-ca-path --without-ca-fallback \
  --disable-threaded-resolver --disable-ldap --disable-ldaps --disable-manual --disable-docs \
  --without-libpsl --without-brotli --without-zstd --without-libidn2 \
  --without-ngtcp2 --without-nghttp3 --without-libssh2 --without-libssh --without-librtmp
(
  cd "$build"
  CFLAGS=-O2 CPPFLAGS="-I$prefix/include" LDFLAGS="-L$prefix/lib" LIBS="$mbedtls_libs -lz" \
    curl_disallow_alarm=yes wali-configure ./configure "$@"
) >"$out/configure.log" 2>&1 || { tail -30 "$out/configure.log" >&2; exit 1; }
if ! make -C "$build" -j"$jobs" >"$out/build.log" 2>&1; then
  tail -40 "$out/build.log" >&2
  exit 1
fi
make -C "$build" install >"$out/install.log" 2>&1 || { tail -20 "$out/install.log" >&2; exit 1; }
cp "$build/src/curl" "$out/curl.wasm"
{
  echo "# curl $curl_version, Mbed TLS $mbedtls_version, nghttp2 $nghttp2_version, zlib $zlib_version, CA bundle $cacert_date"
  grep -E '^ *(Host setup|Install prefix|SSL|SSH|ZLIB|HTTP1|HTTP2|HTTP3|Protocols|Features|ca cert bundle|ca cert path|Resolver|IPv6|Unix sockets)' \
    "$out/configure.log" || true
  echo "# configure $*"
} >"$out/curl.config"

# tlsproxy, against the same libraries.
wali-cc -O2 -Wall -I"$prefix/include" -o "$out/tlsproxy.wasm" "$here/tlsproxy.c" -L"$prefix/lib" $mbedtls_libs \
  >"$out/tlsproxy.log" 2>&1 || { cat "$out/tlsproxy.log" >&2; exit 1; }

cp "$src/cacert-$cacert_date.pem" "$out/ca-certificates.crt"
echo "curl $curl_version (Mbed TLS $mbedtls_version, nghttp2 $nghttp2_version, zlib $zlib_version): $out/curl.wasm ($(wc -c <"$out/curl.wasm") bytes)," \
  "tlsproxy.wasm ($(wc -c <"$out/tlsproxy.wasm") bytes), $(($(date +%s) - start)) s"
