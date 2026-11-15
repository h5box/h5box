#!/bin/sh
# Builds Git (static, with zlib) for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-git.sh [out-dir]
#   node tools/prepare-wasm.mjs out/git/git.wasm demo/apps/git.wasm -O
#
# Sources are downloaded and checked into $GIT_SRC (default: src/) and built
# there. out-dir (default: out/git) receives git.wasm (all builtins, not yet
# prepared: run tools/prepare-wasm.mjs on it, Git forks for nearly
# everything), git-core.tar.gz (the rest of the layout below), git.config
# (the make variables) and the build logs. GIT_RELEASE and GIT_RELEASE_SHA256,
# ZLIB_VERSION and ZLIB_SHA256 select other releases.
#
# What is left out: network transports (NO_CURL, NO_EXPAT, NO_OPENSSL; local
# paths and file:// URLs work), Perl, Python and Tcl/Tk (git add -i is a
# builtin; send-email, svn, p4, gitk and git-gui are not there), translations
# (NO_GETTEXT), Rust (NO_RUST; optional until Git 3.0) and the inotify-based
# fsmonitor daemon (it needs linux/magic.h). musl's regcomp has no
# REG_STARTEND, so Git's own regex is compiled in (NO_REGEX=NeedsStartEnd).
# Threads stay on (index-pack, pack-objects, grep and checkout use them).
#
# Layout in a box (prefix /usr, what `make install` produces):
#
#   /usr/bin/git                    git.wasm, prepared. Every builtin runs in
#                                   this one binary, and Git starts its own
#                                   subcommands as "git <cmd>" through PATH.
#   /usr/libexec/git-core           the exec path (`git --exec-path`). Git
#                                   puts it first in PATH for its children.
#     git-upload-pack -> /usr/bin/git     required: clone, fetch and pull
#     git-receive-pack -> /usr/bin/git    (push) from a path or file:// URL
#     git-upload-archive -> /usr/bin/git  run these names through /bin/sh;
#                                         archive --remote runs the last one
#     git-<builtin> -> /usr/bin/git       the other dashed names (optional)
#     git-submodule, git-merge-octopus, git-sh-setup, ...  shell scripts
#                                   (optional: submodule, filter-branch,
#                                   octopus and resolve merges, mergetool;
#                                   messages with variables need
#                                   git-sh-i18n--envsubst, a separate 1.2 MB
#                                   program that is not built into git.wasm
#                                   and not shipped)
#   /usr/share/git-core/templates   copied by `git init` (optional, but
#                                   without the directory every init warns)
#   /etc/gitconfig                  system configuration (optional)
#
# git-core.tar.gz holds everything above except the binaries: unpack it at /
# in a box that already has /usr/bin/git. The minimal layout is the three
# required links and an empty template directory. Git runs /bin/sh, less and
# vi as the shell, pager and editor, as on Linux (BusyBox provides all three).
set -eu

git_version=${GIT_RELEASE:-2.56.1}
git_sha256=${GIT_RELEASE_SHA256:-f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f}
zlib_version=${ZLIB_VERSION:-1.4}
zlib_sha256=${ZLIB_SHA256:-4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c}
out=${1:-out/git}
src=${GIT_SRC:-src}
jobs=${JOBS:-$(nproc)}

command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

mkdir -p "$src" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c -
}
# zlib.net moves old releases to fossils/ (as .tar.gz only); the GitHub
# release keeps the same .tar.xz.
fetch "https://github.com/madler/zlib/releases/download/v$zlib_version/zlib-$zlib_version.tar.xz" \
  "$src/zlib-$zlib_version.tar.xz" "$zlib_sha256"
fetch "https://www.kernel.org/pub/software/scm/git/git-$git_version.tar.xz" "$src/git-$git_version.tar.xz" "$git_sha256"

start=$(date +%s)

# zlib: a static library in a private prefix.
zlib="$src/zlib-$zlib_version"
zprefix="$src/zlib-$zlib_version-wali"
rm -rf "$zlib" "$zprefix"
tar -xJf "$zlib.tar.xz" -C "$src"
(
  cd "$zlib"
  CC=wali-cc AR=llvm-ar RANLIB=llvm-ranlib CFLAGS=-O2 ./configure --static --prefix="$zprefix" >"$out/zlib.log" 2>&1
  make -j"$jobs" libz.a >>"$out/zlib.log" 2>&1
  make install >>"$out/zlib.log" 2>&1
) || { tail -30 "$out/zlib.log" >&2; exit 1; }

# Git: the Makefile without configure. config.mak.uname picks the Linux
# defaults (the build runs on Linux); the variables below adjust them for
# wali-musl and a box. Variables given on the make command line override
# assignments in config.mak.uname, an empty value turns a feature off.
# -Wno-format: wali-musl's PRIuMAX is "llu" while uintmax_t is unsigned long;
# both are 64 bits, but every file that includes git-compat-util.h warns.
build="$src/git-$git_version"
rm -rf "$build"
tar -xJf "$src/git-$git_version.tar.xz" -C "$src"
cat >"$out/git.config" <<EOF
CC=wali-cc
AR=llvm-ar
CFLAGS=-O2 -Wno-format
prefix=/usr
SHELL_PATH=/bin/sh
ZLIB_PATH=$zprefix
NO_CURL=YesPlease
NO_EXPAT=YesPlease
NO_OPENSSL=YesPlease
NO_GETTEXT=YesPlease
NO_PERL=YesPlease
NO_PYTHON=YesPlease
NO_TCLTK=YesPlease
NO_RUST=YesPlease
NO_REGEX=NeedsStartEnd
ICONV_OMITS_BOM=YesPlease
FSMONITOR_DAEMON_BACKEND=
FSMONITOR_OS_SETTINGS=
HAVE_SYNC_FILE_RANGE=
INSTALL_SYMLINKS=YesPlease
EOF
# One variable per line, passed to make as arguments.
set --
while IFS= read -r line; do set -- "$@" "$line"; done <"$out/git.config"

if ! make -C "$build" -j"$jobs" "$@" all >"$out/build.log" 2>&1; then
  tail -40 "$out/build.log" >&2
  exit 1
fi
stage="$src/git-$git_version-stage"
rm -rf "$stage"
make -C "$build" "$@" DESTDIR="$stage" install >"$out/install.log" 2>&1 || { tail -20 "$out/install.log" >&2; exit 1; }

cp "$stage/usr/bin/git" "$out/git.wasm"
# The layout without the binaries. With INSTALL_SYMLINKS every dashed builtin
# is a link to git; the other programs (git-shell, git-daemon, git-imap-send,
# git-http-backend, git-sh-i18n--envsubst, scalar) are separate executables
# that a box does not get. The links point to /usr/bin/git.
(
  cd "$stage"
  rm -rf usr/bin usr/share/man usr/share/doc usr/share/perl5 usr/share/gitweb usr/share/bash-completion
  for f in usr/libexec/git-core/*; do
    if [ -L "$f" ] || { [ -f "$f" ] && [ "$(od -An -tx1 -N4 "$f" | tr -d ' ')" = 0061736d ]; }; then
      rm -f "$f"
      case ${f##*/} in
        git-shell | git-daemon | git-http-backend | git-imap-send | git-sh-i18n--envsubst | scalar) ;;
        *) ln -s /usr/bin/git "$f" ;;
      esac
    fi
  done
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - usr | gzip -9n >"$out/git-core.tar.gz"
)
echo "git $git_version (zlib $zlib_version): $out/git.wasm ($(wc -c <"$out/git.wasm") bytes, $(($(date +%s) - start)) s)"
