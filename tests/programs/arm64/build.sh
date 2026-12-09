#!/bin/sh
# Builds the AArch64 fixtures into bin/ (committed). Needs zig, which brings clang, lld and musl for the target:
#   pip install ziglang && ZIG="python3 -m ziglang" tests/programs/arm64/build.sh
# or a zig on PATH. Built with zig 0.17.1.
set -eu
cd "$(dirname "$0")"
ZIG=${ZIG:-zig}
CC="$ZIG cc -target aarch64-linux-musl -O2 -s"
mkdir -p bin
# Static at fixed addresses (ET_EXEC), and static position-independent (ET_DYN, relocated by its own start-up code).
$CC -static -no-pie -o bin/hello hello.c
$CC -static -pie -fPIE -o bin/hello-pie hello.c
$CC -static -pie -fPIE -pthread -o bin/threads threads.c
$CC -static -pie -fPIE -pthread -o bin/smp smp.c
# No libc, integer registers only: what the translator's tests run under both engines. flow.c checks itself against
# what a native build of it computes (any C compiler for a 64-bit host).
BARE="-static -no-pie -nostdlib -ffreestanding -fno-builtin -mcpu=generic-neon-fp_armv8"
$CC $BARE -o bin/compute compute.c
$CC $BARE -o bin/siginfo siginfo.c
# bin/glibc-sig is dynamically linked against Debian Bookworm arm64 libc.so.6 (see glibc-sig.c).
${HOSTCC:-cc} -DNATIVE -O1 -o /tmp/h5box-flow flow.c && /tmp/h5box-flow > flow.expected.h && rm /tmp/h5box-flow
$CC $BARE -o bin/flow flow.c
# The same with scalar floating point, which the translator calls the interpreter's handlers for. Nothing is
# vectorised, and a multiplication is fused with an addition only where the source says so (there the native build
# calls its C library's fma): the native build has to compute the same bits.
FLOAT="-static -no-pie -nostdlib -ffreestanding -fno-builtin -ffp-contract=off -fno-vectorize -fno-slp-vectorize"
${HOSTCC:-cc} -DNATIVE -O1 -ffp-contract=off -o /tmp/h5box-float float.c -lm && /tmp/h5box-float > float.expected.h && rm /tmp/h5box-float
$CC $FLOAT -o bin/float float.c
# Advanced SIMD as the compiler vectorises loops: the same conditions, and every result checked against the native
# build's (no fused multiply-add, no NaN, no reductions of floating point, whose order the vectoriser changes).
NEON="-O3 -static -no-pie -nostdlib -ffreestanding -fno-builtin -ffp-contract=off -fno-math-errno"
${HOSTCC:-cc} -DNATIVE -O1 -ffp-contract=off -o /tmp/h5box-neon neon.c -lm && /tmp/h5box-neon > neon.expected.h && rm /tmp/h5box-neon
$CC $NEON -o bin/neon neon.c
ls -l bin
