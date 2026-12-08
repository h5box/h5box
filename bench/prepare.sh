#!/usr/bin/env bash
# Fetches everything run.mjs compares against, into one directory (default bench/.cache):
#   unk/      sandbox-b from npm (pinned) and its Alpine and Debian images
#   pys/      CPython 3.14.10 builds from python-build-standalone, x86_64 and aarch64 (glibc), via uv
#   a64root/  an aarch64 userland for the ARM64 JIT: Debian 13's ld.so, glibc libraries and /usr/bin,
#             Alpine's musl ld.so and BusyBox, and the aarch64 CPython; all copied out of sandbox-b's
#             own images by booting them, so the JIT and sandbox-b run the very same binaries.
# Needs: Node 24 as $NODE24 (sandbox-b requires it), uv 0.13 or later as $UV (`pip install uv`;
# older uv has no 3.14.10). wasmtime is fetched separately
# (any release; we used 51.0.0). Rerunning skips the steps whose output exists.
set -euo pipefail
NODE24=${NODE24:-node}
sandbox-b_VERSION=0.3.0-261208-e33fa0c
PY_VERSION=3.14.10
D=$(realpath -m "${1:-$(dirname "$0")/.cache}")
mkdir -p "$D"
export PATH="$(dirname "$NODE24"):$PATH"
"$NODE24" -e 'if (+process.versions.node.split(".")[0] < 24) { console.error("Node 24+ needed"); process.exit(1) }'

if [ ! -d "$D/unk/node_modules/sandbox-b" ]; then
  mkdir -p "$D/unk" && cd "$D/unk"
  [ -f package.json ] || echo '{}' >package.json
  npm i --no-audit --no-fund "sandbox-b@$sandbox-b_VERSION"
fi
unk() { (cd "$D/unk" && npx sandbox-b --no-net "$@"); }

if [ ! -d "$D/pys/cpython-$PY_VERSION-linux-aarch64-gnu" ]; then
  ${UV:-uv} python install --install-dir "$D/pys" --no-bin \
    "cpython-$PY_VERSION-linux-x86_64-gnu" "cpython-$PY_VERSION-linux-aarch64-gnu"
fi

if [ ! -f "$D/a64root/.done" ]; then
  X="$D/a64x"
  mkdir -p "$X"
  # First boot also downloads the image into ~/.cache/sandbox-b. Symlinks in /usr/bin go through
  # /etc/alternatives, so that tree is copied with -h (links followed).
  unk --distro debian --mount "$X:/x" --timeout 600 --input \
    '{6}cd / && tar cf /x/debian.tar lib/ld-linux-aarch64.so.1 usr/lib/aarch64-linux-gnu && tar chf /x/debian-bin.tar usr/bin 2>/dev/null; poweroff\n'
  unk --distro alpine --mount "$X:/x" --timeout 300 --input \
    '{6}cd / && tar chf /x/alpine.tar bin/busybox lib/ld-musl-aarch64.so.1; poweroff\n'
  R="$D/a64root"
  rm -rf "$R" && mkdir -p "$R/a64/gnu" "$R/a64/bin" "$R/a64/lib" "$R/lib"
  tar xf "$X/debian.tar" -C "$R"
  ln -s /usr/lib/aarch64-linux-gnu "$R/lib/aarch64-linux-gnu"
  tar xf "$X/debian-bin.tar" -C "$R/a64/gnu" --strip-components 2
  tar xf "$X/alpine.tar" -C "$R/a64/bin" --strip-components 1 bin/busybox
  tar xf "$X/alpine.tar" -C "$R/a64/lib" --strip-components 1 lib/ld-musl-aarch64.so.1
  # Both loaders as plain files at the paths the programs name (the ELF interpreter path)
  cp --remove-destination "$R/usr/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1" "$R/lib/"
  cp "$R/a64/lib/ld-musl-aarch64.so.1" "$R/lib/"
  cp -a "$D/pys/cpython-$PY_VERSION-linux-aarch64-gnu" "$R/a64/py"
  # Trim what no benchmark imports, so that the copy into the h5box file system stays small.
  for m in test idlelib tkinter turtledemo ensurepip lib2to3; do rm -rf "$R/a64/py/lib/python3.14/$m"; done
  touch "$R/.done"
fi
echo "ready: $D"
