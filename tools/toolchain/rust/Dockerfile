# The h5box Rust toolchain: a pinned nightly with the upstream
# wasm32-wali-linux-musl target (tier 3, no prebuilt std), on top of the C
# toolchain image, whose wali-musl, clang and wasm-ld it uses. std is built
# with the program (-Zbuild-std) and links against wali-musl; rustc's own
# rust-lld links.
#
#   docker build --build-arg BASE=h5box-toolchain:<tag> -t h5box-toolchain-rust:<tag> tools/toolchain/rust
#   cargo build --release --target wasm32-wali-linux-musl -Zbuild-std=std,panic_abort
#
# BASE is the C toolchain image this one takes wali-musl from; it must be the
# tag the C programs are built with (programs link its libc.a). See
# docs/toolchain-rust.md.

ARG BASE=h5box-toolchain:w12
FROM ${BASE}

# rustc, cargo, the host's std (build scripts, proc macros) and the std
# sources, from the dated nightly's release archives (sha256 from that day's
# channel-rust-nightly.toml). Nothing else of rustup's. Each archive's
# components are copied into the prefix, which is what its install.sh does
# (one file at a time: minutes for the std sources).
ARG RUST_DATE=2026-11-17
ARG RUSTC_SHA256=6c9d09da263adad9208d854d09640208da725be87a4eb3855fe06aa056bafe0a
ARG CARGO_SHA256=b570ac2a67964615e443e54dbd4734256f7da753db9b23f686b79f194571b0ad
ARG RUST_STD_SHA256=03563201f8176d232ee906b15dcce0614ce52edc100ccb9643d4a4efcf9a1fae
ARG RUST_SRC_SHA256=561818dcda0c40f665ddaa8a41e9c52508275569b0b63aae46e024c05a586bd2
RUN set -eux; \
    host=x86_64-unknown-linux-gnu; \
    mkdir -p /opt/rust; \
    for c in "rustc-nightly-$host $RUSTC_SHA256" "cargo-nightly-$host $CARGO_SHA256" \
             "rust-std-nightly-$host $RUST_STD_SHA256" "rust-src-nightly $RUST_SRC_SHA256"; do \
      set -- $c; \
      curl -fsSL -o "/tmp/$1.tar.xz" "https://static.rust-lang.org/dist/${RUST_DATE}/$1.tar.xz"; \
      echo "$2  /tmp/$1.tar.xz" | sha256sum -c -; \
      mkdir "/tmp/$1"; tar -xJf "/tmp/$1.tar.xz" -C "/tmp/$1" --strip-components=1 --no-same-owner; \
      for component in $(cat "/tmp/$1/components"); do cp -a "/tmp/$1/$component/." /opt/rust/; done; \
      rm -rf "/tmp/$1" "/tmp/$1.tar.xz"; \
    done; \
    rm -rf /opt/rust/manifest.in /opt/rust/share/doc /opt/rust/share/man; \
    /opt/rust/bin/rustc -V
ENV PATH=/opt/rust/bin:$PATH

# std fixes for this target (patches/rust-std-*.patch), applied to the sources
# -Zbuild-std compiles.
COPY patches/ /tmp/patches/
RUN set -eux; \
    for p in /tmp/patches/rust-std-*.patch; do patch -p1 -d /opt/rust/lib/rustlib/src/rust <"$p"; done; \
    rm -rf /tmp/patches

# What rustup would ship as the target's self-contained objects for a musl
# target, made from the image's wali-musl: crt1-command.o (the target links
# it; it calls __main_void, which rustc defines), libc.a, and libunwind.a,
# which std links on every musl target (unwind.c: wasm unwinds by itself).
#
# And a second target, wasm32-wali-linux-musl-side, for shared libraries
# (side modules that a program loads with dlopen(): cdylib crates).
# side-target.py makes it from the built-in one; rustc finds it in its
# sysroot (lib/rustlib/<target>/target.json). What it links: an empty libc.a
# (the program's libc serves the library) and the backtrace part of
# unwind.c, position-independent (panic=unwind is not supported).
COPY unwind.c side-target.py /tmp/
RUN set -eux; \
    d=/opt/rust/lib/rustlib/wasm32-wali-linux-musl/lib/self-contained; \
    mkdir -p "$d"; \
    for f in crt1-command.o libc.a; do ln -s "/opt/wali/sysroot/lib/$f" "$d/$f"; done; \
    wali-cc -O2 -c /tmp/unwind.c -o /tmp/unwind-backtrace.o; \
    wali-cc -O2 -fwasm-exceptions -mllvm -wasm-use-legacy-eh -DUNWIND_THROW -c /tmp/unwind.c -o /tmp/unwind-throw.o; \
    llvm-ar rcs "$d/libunwind.a" /tmp/unwind-backtrace.o /tmp/unwind-throw.o; \
    s=/opt/rust/lib/rustlib/wasm32-wali-linux-musl-side; \
    mkdir -p "$s/lib/self-contained"; \
    rustc -Z unstable-options --print target-spec-json --target wasm32-wali-linux-musl >/tmp/builtin.json; \
    python3 /tmp/side-target.py /tmp/builtin.json "$s/target.json" "$s/lib/self-contained"; \
    wali-cc -O2 -fPIC -c /tmp/unwind.c -o /tmp/unwind-pic.o; \
    llvm-ar rcs "$s/lib/self-contained/libunwind.a" /tmp/unwind-pic.o; \
    llvm-ar rc "$s/lib/self-contained/libc.a"; \
    rustc -Z unstable-options --print cfg --target wasm32-wali-linux-musl-side >/dev/null; \
    rm /tmp/unwind* /tmp/side-target.py /tmp/builtin.json

# Cargo's configuration for the targets, as environment variables:
# - the linker is rust-lld without --allow-undefined (wali-rust-ld), so a
#   symbol nothing defines fails the link instead of becoming an import (a
#   shared library's undefined symbols are imports anyway);
# - the link flags wali-cc uses: 2 GiB maximum memory, the function table
#   exported and starting at 2 (signal handlers are table indices; 0 and 1
#   are SIG_DFL and Linux's SIG_IGN);
# - -C strip=debuginfo overrides a profile's strip = "symbols", which would
#   drop the target_features section prepare-wasm needs;
# - -Z unstable-options: rustc takes a target that is not built in only with
#   it ("custom targets are unstable");
# - WASM_MUSL_SYSROOT: the cc crate compiles C for this target with it.
COPY wali-rust-ld /opt/wali/bin/
ENV CARGO_TARGET_WASM32_WALI_LINUX_MUSL_LINKER=wali-rust-ld \
    CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS="-C link-arg=--max-memory=2147483648 -C link-arg=--export-table -C link-arg=--table-base=2 -C strip=debuginfo" \
    CARGO_TARGET_WASM32_WALI_LINUX_MUSL_SIDE_LINKER=wali-rust-ld \
    CARGO_TARGET_WASM32_WALI_LINUX_MUSL_SIDE_RUSTFLAGS="-Z unstable-options -C strip=debuginfo" \
    WASM_MUSL_SYSROOT=/opt/wali/sysroot
