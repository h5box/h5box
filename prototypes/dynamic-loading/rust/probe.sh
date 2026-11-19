#!/bin/sh
# Question 9: can the Rust target produce a position-independent cdylib (a
# side module, what PyO3/maturin extensions are)? Runs in the Rust toolchain
# image from the repository root:
#
#   H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w10 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
#     tools/toolchain/run.sh prototypes/dynamic-loading/rust/probe.sh [out-dir]
#
# Writes out-dir/rust.log (every attempt with its output) and the artefacts.
set -u
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/../out/rust}
mkdir -p "$out"
out=$(cd "$out" && pwd)
log="$out/rust.log"
: >"$log"
t=wasm32-wali-linux-musl
try() {
  name=$1
  shift
  echo "-- $name: $*" >>"$log"
  if "$@" >>"$log" 2>&1; then echo "   ok      $name" | tee -a "$log"; return 0; fi
  echo "   FAILED  $name" | tee -a "$log"
  return 1
}
try rustc-version rustc -vV
try target-spec sh -c "rustc -Z unstable-options --print target-spec-json --target $t >'$out/target-spec.json'"
grep -E '"(dynamic-linking|only-cdylib|position-independent-executables|relocation-model|crt-static-default|crt-static-respected|crt-static-allows-dylibs|tls-model|linker-flavor|panic-strategy)"' \
  "$out/target-spec.json" | tee -a "$log"

proj="$out/probe"
rm -rf "$proj"
cp -r "$here/probe" "$proj"
cd "$proj"
base="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS"

# 1. As the target is: what does a cdylib become?
try cdylib-default cargo build --release --target $t -Zbuild-std=std,panic_abort
ls -l target/$t/release/ >>"$log" 2>&1
cp target/$t/release/*.wasm "$out/cdylib-default.wasm" 2>/dev/null

# 2. Position-independent code everywhere (std included) and a shared link.
rm -rf target
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="$base -C relocation-model=pic -C link-arg=-shared -C link-arg=--experimental-pic"
try cdylib-pic-shared cargo build --release --target $t -Zbuild-std=std,panic_abort
cp target/$t/release/*.wasm "$out/cdylib-pic.wasm" 2>/dev/null

# 3. A target definition that allows dynamic linking (a copy of the built-in
#    one with dynamic-linking and the PIC relocation model).
rm -rf target
python3 - "$out/target-spec.json" "$proj/$t-dyn.json" <<'EOF'
import json, sys
spec = json.load(open(sys.argv[1]))
spec.pop("is-builtin", None)
spec["dynamic-linking"] = True
spec["relocation-model"] = "pic"
spec["crt-static-default"] = False
spec["crt-static-allows-dylibs"] = True
spec["only-cdylib"] = True
json.dump(spec, open(sys.argv[2], "w"), indent=2)
EOF
export RUST_TARGET_PATH="$proj"
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_DYN_RUSTFLAGS="$base -C link-arg=-shared -C link-arg=--experimental-pic"
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_DYN_LINKER="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_LINKER"
try cdylib-dyn-target cargo build --release --target "$proj/$t-dyn.json" -Zbuild-std=std,panic_abort -Zjson-target-spec
ls -l target/$t-dyn/release/ >>"$log" 2>&1
cp target/$t-dyn/release/*.wasm "$out/cdylib-dyn.wasm" 2>/dev/null

# 4. A side module: a target definition without the program's link arguments
#    (memory export, stack first, crt1-reactor.o), PIC, linked -shared; the
#    libc is the main program's (an empty libc.a satisfies -lc), libunwind
#    (unwind.c, PIC) goes into the module.
rm -rf target
side="$out/side-libs"
mkdir -p "$side"
wali-cc -O2 -fPIC -c /work/tools/toolchain/rust/unwind.c -o "$side/unwind.o"
llvm-ar rcs "$side/libunwind.a" "$side/unwind.o"
llvm-ar rc "$side/libc.a"
python3 "$here/side-target.py" "$out/target-spec.json" "$proj/$t-side.json"
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_SIDE_RUSTFLAGS="-L native=$side -C strip=debuginfo"
export CARGO_TARGET_WASM32_WALI_LINUX_MUSL_SIDE_LINKER="$CARGO_TARGET_WASM32_WALI_LINUX_MUSL_LINKER"
try cdylib-side cargo build --release --target "$proj/$t-side.json" -Zbuild-std=std,panic_abort -Zjson-target-spec
ls -l target/$t-side/release/ >>"$log" 2>&1
cp target/$t-side/release/dlprobe.wasm "$out/librsprobe.so" 2>/dev/null && llvm-objdump -h "$out/librsprobe.so" >>"$log" 2>&1
ls -l "$out" | tee -a "$log"
