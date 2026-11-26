#!/usr/bin/env bash
# Build in the existing g14 image with the already prepared delivery inputs.
set -euo pipefail
[[ $# = 4 ]] || { echo "usage: $0 CHECKOUT WORDCRAFT_BUILD_DIR NEW_OUTPUT_DIR NODE" >&2; exit 2; }
checkout=$(realpath "$1")
baseline=$(realpath "$2")
out=$(realpath -m "$3")
node=$(realpath "$4")
here=$(cd "$(dirname "$0")" && pwd)
# Each invocation owns all writable inputs. /work matches the absolute paths in the vendor config.
mkdir "$out"
mkdir "$out/craft-target"
for variant in baseline no-egui-emoji no-language-packs; do
  work="$out/$variant"
  mkdir -p "$work/src" "$work/out"
  cp -a --reflink=auto "$baseline/src/craft-wordcraft" "$work/src/"
  if [[ $variant != baseline ]]; then
    "$node" "$here/feature-inputs.mjs" "$work/src/craft-wordcraft/app" "$variant"
  fi
  docker run --rm --name "h5box-wc-size-$$-$variant" --cpuset-cpus 0-15 -e HOME=/tmp \
    -e CARGO_HOME=/work/probe/cargo-home -e WAYLAND_SRC=/work/inputs -e CRAFT_REUSE_SOURCES=1 -e JOBS=16 \
    -e BUILD_USER="$(id -u)" -e BUILD_GROUP="$(id -g)" \
    -v "$work:/work" -v "$baseline/inputs:/work/inputs:ro" -v "$checkout:/checkout:ro" \
    -v "$out/craft-target:/work/src/craft-target" -w /work h5box-toolchain-rust:g14 \
    bash -euc '
      rustc --print cfg --target wasm32-wali-linux-musl >out/rustc-cfg.txt
      rustc --print target-spec-json -Z unstable-options --target wasm32-wali-linux-musl >out/target-spec.json
      apt-get update >out/apt.log 2>&1
      apt-get install -y --no-install-recommends g++ time >>out/apt.log 2>&1
      exec setpriv --reuid "$BUILD_USER" --regid "$BUILD_GROUP" --clear-groups -- \
        /usr/bin/time -v -o out/build.time /checkout/tools/toolchain/rust/build-craft.sh \
        /checkout/tools/toolchain/rust/craft/wordcraft.env out
    '
done
declare -a jobs=()
for variant in baseline no-egui-emoji no-language-packs; do
  work="$out/$variant/out"
  for bin in wordcraft wordcraft-cli; do
    (
      mkdir -p "$work/prepared"
      if cmp -s "$work/$bin.wasm" "$baseline/out/delivery/$bin.wasm"; then
        cp "$baseline/out/delivery/prepared/$bin.wasm" "$work/prepared/$bin.wasm"
      else
        /usr/bin/time -v -o "$work/prepare-$bin.time" taskset -c 0-15 "$node" --max-old-space-size=8192 \
          "$checkout/tools/prepare-wasm.mjs" "$work/$bin.wasm" "$work/prepared/$bin.wasm"
      fi
      stat -c '%n %s' "$work/$bin.wasm" "$work/prepared/$bin.wasm"
      gzip -n -9 -c "$work/prepared/$bin.wasm" | wc -c
    ) >"$work/prepare-$bin.log" 2>&1 &
    jobs+=("$!")
  done
done
status=0
for pid in "${jobs[@]}"; do wait "$pid" || status=1; done
exit "$status"
