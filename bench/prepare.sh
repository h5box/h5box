#!/usr/bin/env bash
# Fetches third-party runtimes and aarch64 userland that run.mjs needs, into one directory (default bench/.cache):
#   pys/      CPython 3.14.10 builds from python-build-standalone (PSF-2.0), x86_64 and aarch64 (glibc), via uv
#   a64root/  an aarch64 userland for the ARM64 JIT, unpacked directly from pinned distribution packages
#             after checking each package's SHA-256 digest (same pattern as tests/programs/arm64/fetch.mjs):
#               - Debian 13 (trixie) arm64: libc6 (LGPL-2.1+), libgcc-s1 (GPL-3.0-or-later WITH
#                 GCC-exception-3.1), bash (GPL-3.0+), coreutils (GPL-3.0+), gzip (GPL-3.0+),
#                 xz-utils / liblzma5 (0BSD / public domain; scripts GPL-2.0+), zstd / libzstd1
#                 (BSD-3-Clause OR GPL-2.0), grep (GPL-3.0+), sed (GPL-3.0+), gawk (GPL-3.0+), and
#                 their shared library dependencies: libtinfo6 (MIT/X11), libacl1 (LGPL-2.1+),
#                 libcap2 (BSD-3-Clause OR GPL-2.0), libselinux1 (public domain), libpcre2-8-0
#                 (BSD-3-Clause), libssl3t64 (Apache-2.0), zlib1g (Zlib), liblz4-1 (BSD-2-Clause),
#                 libxxhash0 (BSD-2-Clause), libgmp10 (GPL-2.0+ OR LGPL-3.0+), libmpfr6 (LGPL-3.0+),
#                 libreadline8t64 (GPL-3.0+), libsigsegv2 (GPL-2.0+).
#               - Alpine Linux v3.22 aarch64: busybox (GPL-2.0), musl (MIT).
#               - CPython 3.14.10 aarch64 (glibc), copied from pys/ and trimmed.
# Every package is checked against its digest below; if a mirror no longer has a pinned revision,
# the script aborts and reports the exact line in bench/prepare.sh whose version and digest need updating.
# Needs: uv 0.13 or later as $UV (`pip install uv`; older uv has no 3.14.10), curl, sha256sum, tar,
# and dpkg-deb or ar. wasmtime and Node 24 (for node:wasi) are only needed by run.mjs.
# Rerunning skips the steps whose output exists.
set -euo pipefail

SCRIPT=$(realpath "$0")
PY_VERSION=${PY_VERSION:-3.14.10}
PREPARE_ARCH=${BENCH_PREPARE_ARCH:-all}
D=$(realpath -m "${1:-$(dirname "$0")/.cache}")
mkdir -p "$D"

ALPINE=https://dl-cdn.alpinelinux.org/alpine/v3.22/main/aarch64
DEBIAN=https://deb.debian.org/debian/pool/main

# Pinned Alpine v3.22 aarch64 packages: "<filename> <sha256>".
ALPINE_PACKAGES=(
  "busybox-1.37.0-r21.apk 895c2730bdc4197fb3d1da33b8727bb03e9a9df898f73af72e249595930b6cd3"
  "musl-1.2.5-r13.apk     d616c430bcbe0bf452b7f6ea2669f2cad14e85644a7599f4f495115d021742ef"
)

# Pinned Debian 13 (trixie) arm64 packages: "<pool-relpath> <sha256>".
DEBIAN_PACKAGES=(
  # Runtime libraries (glibc, libgcc_s)
  "g/glibc/libc6_2.41-12+deb13u5_arm64.deb                   0966fc3da1a26cc57647c68b5736f791b6e7eb498173a7993f63b6c89b4ed4f5"
  "g/gcc-14/libgcc-s1_14.2.0-19_arm64.deb                    1108bc87879833d6d9a145f22a4a15cddb34e065b4b5f4b97bee586adbac2851"
  # Programs used by bench/suite.sh
  "b/bash/bash_5.2.37-2+b10_arm64.deb                        9e2d2b3646b250f53be79b6128d9cff5e99cc5ff4a8c84e58efab59ad9bb0ddc"
  "c/coreutils/coreutils_9.7-3_arm64.deb                     99b2531e8d16e4f2d3f239ae3cb57913ec1f43764d2d6cd5c69154cbb1e57f3e"
  "g/gzip/gzip_1.13-1+deb13u1_arm64.deb                      02f83e5b4351ab4caa54f0405a334943dcd4986fdce740072bbda7b3c844e1f6"
  "x/xz-utils/xz-utils_5.8.1-1+deb13u2_arm64.deb             d2151cc127dfc9948255ed40c271ff0683d9cf9553933a8b94cb29068ab5e715"
  "libz/libzstd/zstd_1.5.7+dfsg-1_arm64.deb                  715696637b45bf1c30230f1c97f9ffdc9af18ead053564d9349f92accccbe988"
  "g/grep/grep_3.11-4+b1_arm64.deb                           6f7257fbec0197bd54b2347861ff01e2c4e8411790b0df20242483615324fe66"
  "s/sed/sed_4.9-2+deb13u1_arm64.deb                         c654fa045de8cc722855b8db59990b703cb7299c897c6e187bf949d42df82b62"
  "g/gawk/gawk_5.2.1-2+b2_arm64.deb                          0c040f686b0dd34387c0aa69848dd9f29741043821a843b480c38a1cf5956142"
  # Shared libraries linked by the programs above
  "n/ncurses/libtinfo6_6.5+20250216-2_arm64.deb              2a747f7fff3c2347c357387a7133df997410f07ba1b1df1a1461a97bd7fbc2fc"
  "a/acl/libacl1_2.3.2-2+b1_arm64.deb                        10b2399169e42e6d8db55944116cb2ed61caab997cf700acb83de0b0668e5721"
  "libc/libcap2/libcap2_2.75-10+deb13u1+b3_arm64.deb         863aa5b9cdf6f80010b48982d4639126b09a89eeef2c0c5c7be226297c811581"
  "libs/libselinux/libselinux1_3.8.1-1_arm64.deb             fc13da4c7783b8f4361d92ef1045931f298d1b0ac78ed1a85c2232615f49fc6f"
  "p/pcre2/libpcre2-8-0_10.46-1~deb13u3_arm64.deb            1a02b7129990690ea095fd35d7ace6853742923d158019e1fb4ef27efd2c51a7"
  "o/openssl/libssl3t64_3.5.9-1~deb13u1_arm64.deb            18edc2b123e8e81efcc14ea5502454b4505285aa9d3325c22315e9304acb25ca"
  "libz/libzstd/libzstd1_1.5.7+dfsg-1_arm64.deb              924540bd59fdbfa77a0604360efdaca54411a43daf11c7e002a3c64791b67448"
  "z/zlib/zlib1g_1.3.dfsg+really1.3.1-1+deb13u1_arm64.deb    0e41b3d7ad8ad7fcd36dd4d61ca91a70018478fc4af652e044f4be770784ddff"
  "x/xz-utils/liblzma5_5.8.1-1+deb13u2_arm64.deb             88f3aa499dc30edf01b9209ab40f11e37edfbecef971f84f4721de1874ed4827"
  "l/lz4/liblz4-1_1.10.0-4_arm64.deb                         f86fa7f8112d56b74f99c4a8baade57a9962d187d7c8e319428e171b2a34d223"
  "x/xxhash/libxxhash0_0.8.3-2_arm64.deb                     66665776740ced6c5ddcb48a89a92b056d0dcb13851e1ff573d2b99b766e5c6c"
  "g/gmp/libgmp10_6.3.0+dfsg-3_arm64.deb                     a27bbc27f119161ea9702c8dd66f54131cdf0d2ca73000f50ea91ef2fdfef0fb"
  "m/mpfr4/libmpfr6_4.2.2-1_arm64.deb                        628a4ef58cc6815880f72e9d3953984a379a017e4042bc575f1fcbf3954d79ac"
  "r/readline/libreadline8t64_8.2-6_arm64.deb                f78ff432b2a627bc04f7eef0e6e2696501c9e06feca748a5b741d5e594429033"
  "libs/libsigsegv/libsigsegv2_2.14-1+b2_arm64.deb           4fd72af654e2a72c84093cc2a38c856fba9492ecd828721117867e99c2c9cd92"
)

line_of() { grep -nF -- "$1" "$SCRIPT" | head -n 1 | cut -d: -f1; }

fetch_checked() {
  local url=$1 sha=$2 rel=$3 out=$4
  local line code got
  line=$(line_of "$rel")
  code=$(curl -sSL -o "$out" -w '%{http_code}' "$url") || code=000
  if [ "$code" != 200 ]; then
    rm -f "$out"
    echo "error: $url returned HTTP $code — mirror may no longer have this revision; update bench/prepare.sh:${line} ($rel)" >&2
    exit 1
  fi
  got=$(sha256sum "$out" | awk '{print $1}')
  if [ "$got" != "$sha" ]; then
    rm -f "$out"
    echo "error: $url sha256 mismatch (got $got, expected $sha) — update bench/prepare.sh:${line} ($rel)" >&2
    exit 1
  fi
}

extract_deb() {
  local deb=$1 dir=$2
  if command -v dpkg-deb >/dev/null 2>&1; then
    dpkg-deb --fsys-tarfile "$deb" | tar -x -C "$dir" --exclude=./usr/share --exclude=./etc --exclude=./usr/include
  else
    local tmp data
    tmp=$(mktemp -d "$work/ar.XXXXXX")
    (cd "$tmp" && ar x "$deb")
    data=$(ls "$tmp"/data.tar.* | head -n 1)
    tar -xf "$data" -C "$dir" --exclude=./usr/share --exclude=./etc --exclude=./usr/include
    rm -rf "$tmp"
  fi
}

if [ "$PREPARE_ARCH" = aarch64 ]; then
  if [ ! -d "$D/pys/cpython-$PY_VERSION-linux-aarch64-gnu" ]; then
    ${UV:-uv} python install --install-dir "$D/pys" --no-bin \
      "cpython-$PY_VERSION-linux-aarch64-gnu"
  fi
elif [ ! -d "$D/pys/cpython-$PY_VERSION-linux-x86_64-gnu" ] || [ ! -d "$D/pys/cpython-$PY_VERSION-linux-aarch64-gnu" ]; then
  ${UV:-uv} python install --install-dir "$D/pys" --no-bin \
    "cpython-$PY_VERSION-linux-x86_64-gnu" "cpython-$PY_VERSION-linux-aarch64-gnu"
fi

if [ ! -f "$D/a64root/.done" ]; then
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  deb_stage="$work/debian"
  alpine_stage="$work/alpine"
  mkdir -p "$deb_stage" "$alpine_stage" "$work/pkgs"

  for entry in "${ALPINE_PACKAGES[@]}"; do
    read -r rel sha <<<"$entry"
    pkg="$work/pkgs/$(basename "$rel")"
    fetch_checked "$ALPINE/$rel" "$sha" "$rel" "$pkg"
    tar -xf "$pkg" -C "$alpine_stage" --exclude=usr/share 2>/dev/null
  done

  for entry in "${DEBIAN_PACKAGES[@]}"; do
    read -r rel sha <<<"$entry"
    pkg="$work/pkgs/$(basename "$rel")"
    fetch_checked "$DEBIAN/$rel" "$sha" "$rel" "$pkg"
    extract_deb "$pkg" "$deb_stage"
  done

  R="$D/a64root"
  rm -rf "$R" && mkdir -p "$R/a64/gnu" "$R/a64/bin" "$R/a64/lib" "$R/lib" "$R/usr/lib"
  cp -a "$deb_stage/usr/lib/aarch64-linux-gnu" "$R/usr/lib/aarch64-linux-gnu"
  ln -s /usr/lib/aarch64-linux-gnu "$R/lib/aarch64-linux-gnu"
  # Dereference intra-bin symlinks so /a64/gnu works cleanly under --mount; Debian sets up
  # /usr/bin/awk via update-alternatives rather than shipping it inside gawk's .deb.
  cp -aL "$deb_stage/usr/bin/." "$R/a64/gnu/"
  cp -aL "$deb_stage/usr/bin/gawk" "$R/a64/gnu/awk"
  cp -a "$alpine_stage/bin/busybox" "$R/a64/bin/busybox"
  cp -a "$alpine_stage/lib/ld-musl-aarch64.so.1" "$R/a64/lib/ld-musl-aarch64.so.1"
  # Both loaders as plain files at the paths the programs name (the ELF interpreter path)
  cp --remove-destination "$R/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1" "$R/lib/ld-linux-aarch64.so.1"
  cp "$R/a64/lib/ld-musl-aarch64.so.1" "$R/lib/ld-musl-aarch64.so.1"
  mkdir -p "$R/a64/py"
  cp -a "$D/pys/cpython-$PY_VERSION-linux-aarch64-gnu/." "$R/a64/py/"
  # Trim what no benchmark imports, so that the copy into the h5box file system stays small.
  for m in test idlelib tkinter turtledemo ensurepip lib2to3; do rm -rf "$R/a64/py/lib/python3.14/$m"; done
  touch "$R/.done"
fi
echo "ready: $D"
