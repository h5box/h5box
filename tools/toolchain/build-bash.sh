#!/bin/sh
# Builds GNU Bash for h5box: static, with its bundled readline (and termcap),
# job control, no NLS and the system malloc. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-bash.sh [out-dir]
#
# The release tarball and its official patches are downloaded and checked into
# $BASH_SRC (default: src/) and built there; out-dir (default: out/bash)
# receives bash.wasm (not yet prepared: run tools/prepare-wasm.mjs on it),
# config.h and the configure and build logs. To move to a newer release or
# patch level, change version, sha256 and the patch list below.
set -eu

version=5.3
sha256=0d5cd86965f869a26cf64f4b71be7b96f90a3ba8b3d74e27e8e9d9d5550f31ba
# Official patches (ftp.gnu.org/gnu/bash/bash-5.3-patches), applied in order.
patches="
  bash53-001 1f608434364af86b9b45c8b0ea3fb3b165fb830d27697e6cdfc7ac17dee3287f
  bash53-002 e385548a00130765ec7938a56fbdca52447ab41fabc95a25f19ade527e282001
  bash53-003 f245d9c7dc3f5a20d84b53d249334747940936f09dc97e1dcb89fc3ab37d60ed
  bash53-004 9591d245045529f32f0812f94180b9d9ce9023f5a765c039b852e5dfc99747d0
  bash53-005 cca1ef52dbbf433bc98e33269b64b2c814028efe2538be1e2c9a377da90bc99d
  bash53-006 29119addefed8eff91ae37fd51822c31780ee30d4a28376e96002706c995ff10
  bash53-007 c0976bbfffa1453c7cfdd62058f206a318568ff2d690f5d4fa048793fa3eb299
  bash53-008 097cd723cbfb8907674ac32214063a3fd85282657ec5b4e544d2c0f719653fb4
  bash53-009 eee30fe78a4b0cb2fe20e010e00308899cfc613e0774ebb3c8557a1552f24f8c
  bash53-010 cf76f1cce2ea300c18bff9f002d21f280cc931acd17c28518110b93fe6e72569
  bash53-011 0298df8f5ea2a31d3be43ed7d269c5b3c7c342dd5b570bea7f64d66dcbbe7531
  bash53-012 d71379b39bebaedaf123414414e77fb458a0a43b9ad3116594c6df7ca6754573
  bash53-013 042f9cda967e24bf4211944697441e93d06ff42b4b998629a98a1b249279f200
  bash53-014 bd4360b401d38507e358783dcad8536a99c6789f0d3a5bd0cfb8c4a34144696c
  bash53-015 55b79ceee2fc27f6767eed697e939a7eb2fe2a28c01556bd75f18d581014f46e
  bash53-016 9ea29b266b7d24cb34d0ff3f1c4631e4d527bfe2d1ef15d17cdb924bf31ef767
  bash53-017 443b927b45c1558ca72052410f8b8f6e5152b617ed707061a2781d4375b0d1c3
  bash53-018 ae715d76c50341d7d7095e9a8d2eeed1ca9546152c2ac7289206f90cf30ac697
  bash53-019 a25c581e4d0057dea3833918438a930e2e86ee4c6dc17fe15267b7f04cbc4e3d
  bash53-020 df217ed3a9122aa2286d9b67bbe348661b6a9db262b580c29150dae55d532896
"
out=${1:-out/bash}
src=${BASH_SRC:-src}
jobs=${JOBS:-$(nproc)}
mirror=${GNU_MIRROR:-https://ftp.gnu.org/gnu}

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

mkdir -p "$src/bash-$version-patches" "$out"
out=$(cd "$out" && pwd)
tarball="$src/bash-$version.tar.gz"
fetch "$mirror/bash/bash-$version.tar.gz" "$tarball" "$sha256"
build="$src/bash-$version"
rm -rf "$build"
tar -xzf "$tarball" -C "$src"
level=0
# shellcheck disable=SC2086 # the list is pairs of words
set -- $patches
while [ $# -ge 2 ]; do
  file="$src/bash-$version-patches/$1"
  fetch "$mirror/bash/bash-$version-patches/$1" "$file" "$2"
  patch -s -p0 -d "$build" <"$file"
  level=$(expr "${1##*-}" + 0)
  shift 2
done
# h5box's own changes (patches/bash-*.patch), after the official ones.
for p in "$here"/patches/bash-*.patch; do patch -s -p1 -d "$build" <"$p"; done

# configure cannot run its test programs when cross-compiling. These are the
# answers for Linux with musl, the ones a native build on such a system finds
# (bash's own guesses for a cross build are pessimistic: no named pipes, no
# working getcwd(NULL, 0), no WCONTINUED, ...). musl's ulimit() knows only
# UL_GETFSIZE, so bash asks sysconf() for the descriptor limit instead; bash
# has no use for sbrk() with the system malloc. wali-musl leaves long double
# out of printf (formatting one aborts), so the printf builtin is told that
# strtold() is broken and computes in double.
cache="
  bash_cv_dev_fd=standard
  bash_cv_dup2_broken=no
  bash_cv_fnmatch_equiv_fallback=no
  bash_cv_func_brk=no
  bash_cv_func_sbrk=no
  bash_cv_func_sigsetjmp=present
  bash_cv_func_snprintf=yes
  bash_cv_func_strchrnul_works=yes
  bash_cv_func_strcoll_broken=no
  bash_cv_func_vsnprintf=yes
  bash_cv_getcwd_malloc=yes
  bash_cv_getenv_redef=yes
  bash_cv_job_control_missing=present
  bash_cv_must_reinstall_sighandlers=no
  bash_cv_opendir_not_robust=no
  bash_cv_pgrp_pipe=no
  bash_cv_printf_a_format=yes
  bash_cv_sizeof_quad_t=8
  bash_cv_sizeof_rlim_cur=8
  bash_cv_sys_named_pipes=present
  bash_cv_strtold_broken=yes
  bash_cv_sys_siglist=no
  bash_cv_ulimit_maxfds=no
  bash_cv_under_sys_siglist=no
  bash_cv_unusable_rtsigs=no
  bash_cv_wcontinued_broken=no
  bash_cv_wcwidth_broken=no
  bash_cv_wexitstatus_offset=8
  ac_cv_c_stack_direction=-1
  ac_cv_func_chown_works=yes
  ac_cv_func_mmap_fixed_mapped=yes
  ac_cv_func_strcoll_works=yes
  ac_cv_func_working_mktime=yes
  gt_cv_func_printf_posix=yes
"

# NO_MAIN_ENV_ARG: a two-argument main() (see patches/bash-main-no-env-arg.patch).
start=$(date +%s)
# shellcheck disable=SC2086 # $cache is a list of assignments
if ! (cd "$build" && env $cache CC_FOR_BUILD=gcc CFLAGS=-O2 CPPFLAGS=-DNO_MAIN_ENV_ARG wali-configure ./configure \
  --prefix=/usr --bindir=/usr/bin \
  --enable-static-link --without-bash-malloc --disable-nls --disable-threads \
  --enable-job-control --enable-readline --enable-history --enable-progcomp \
  --without-installed-readline --without-curses) >"$out/configure.log" 2>&1; then
  tail -40 "$out/configure.log" >&2
  exit 1
fi
if ! make -C "$build" -j"$jobs" bash >"$out/build.log" 2>&1; then
  grep -E 'error|Error' "$out/build.log" | head -40 >&2
  exit 1
fi
cp "$build/bash" "$out/bash.wasm"
cp "$build/config.h" "$out/config.h"
echo "bash $version.$level: $out/bash.wasm ($(wc -c <"$out/bash.wasm") bytes, $(($(date +%s) - start)) s)"
