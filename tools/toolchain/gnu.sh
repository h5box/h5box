# Shared by the build scripts of the GNU userland (build-coreutils.sh,
# build-grep.sh, ...): sourced after the script has set its version and
# sha256, never run. Inside the toolchain image it sets
#
#   out    the output directory: the script's first argument, default out/<name>
#   src    where sources are downloaded and built: $USERLAND_SRC, default src/
#   jobs   $JOBS, default nproc
#
# and defines fetch, unpack, configure_gnu and make_gnu. Tarballs are checked
# against the sha256 the calling script pins; GNU_MIRROR replaces
# https://ftp.gnu.org/gnu (the GNU releases are also signed: dl.sh-style
# checks with gnu-keyring.gpg were done once when the hashes were pinned).

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
jobs=${JOBS:-$(nproc)}
mirror=${GNU_MIRROR:-https://ftp.gnu.org/gnu}
src=${USERLAND_SRC:-src}
mkdir -p "$src" "$out"
src=$(cd "$src" && pwd)
out=$(cd "$out" && pwd)

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

# unpack <url> <sha256>: downloads the tarball into $src, unpacks a fresh
# copy of it there and applies h5box's patches/<package>-*.patch to it;
# prints the directory it unpacked to (the tarball's name).
unpack() {
  file="$src/${1##*/}"
  fetch "$1" "$file" "$2" >&2
  dir="$src/$(basename "$file" | sed -E 's/\.(tar\.(gz|xz|bz2)|tgz)$//')"
  rm -rf "$dir"
  tar -xf "$file" -C "$src"
  for p in "$here/patches/$(basename "$dir" | sed -E 's/-[0-9][^-]*$//')"-*.patch; do
    if [ -f "$p" ]; then patch -s -p1 -d "$dir" <"$p"; fi
  done
  echo "$dir"
}

# configure_gnu <dir> [args]: an autoconf configure as a cross build for
# h5box, installed under /usr, without NLS; the log goes to $out.
# gnulib's sigsegv module (under c-stack: grep, diff) takes __linux__ to mean
# a CPU whose fault context it can read and fails to compile on wasm32; there
# a stack overflow is a trap, never a signal, so it gets the code of systems
# without recovery (c_stack_action reports ENOTSUP, as documented).
configure_gnu() {
  d=$1
  shift
  find "$d" -name sigsegv.in.h -path '*lib/*' | while read -r h; do
    sed -i '0,/^#ifdef __cplusplus$/s||#ifdef __wasm__ /* h5box: tools/toolchain/gnu.sh */\n# undef HAVE_SIGSEGV_RECOVERY\n# undef HAVE_STACK_OVERFLOW_RECOVERY\n#endif\n\n&|' "$h"
  done
  # What configure cannot find out when cross-compiling, as it is with musl: the C stack (in linear
  # memory) grows down, malloc(0) and realloc(p, 0) return pointers, strcasecmp works.
  if ! (cd "$d" && CFLAGS="${CFLAGS:--O2}" ac_cv_c_stack_direction=-1 \
    sv_cv_stack_direction=-1 sv_cv_stack_direction_msg='grows down' \
    ac_cv_func_malloc_0_nonnull=yes ac_cv_func_realloc_0_nonnull=yes gl_cv_func_strcasecmp_works=yes \
    wali-configure ./configure --prefix=/usr --disable-nls "$@") \
    >"$out/configure-${d##*/}.log" 2>&1; then
    tail -40 "$out/configure-${d##*/}.log" >&2
    exit 1
  fi
}

# make_gnu <dir> [targets]: make, with the log in $out.
make_gnu() {
  d=$1
  shift
  if ! make -C "$d" -j"$jobs" "$@" >"$out/build-${d##*/}.log" 2>&1; then
    grep -E 'error|Error' "$out/build-${d##*/}.log" | head -40 >&2
    exit 1
  fi
  # wasm-ld links a stub that traps when two signatures meet (docs/toolchain.md).
  if grep -n 'signature mismatch' "$out/build-${d##*/}.log" >&2; then exit 1; fi
}
