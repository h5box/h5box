#!/bin/sh
# Builds Git (static, with zlib, and the HTTP transport with libcurl, Mbed
# TLS, nghttp2 and expat) for h5box. Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-git.sh [out-dir]
#   node tools/prepare-wasm.mjs out/git/git.wasm demo/apps/git.wasm -O
#   node tools/prepare-wasm.mjs out/git/git-remote-http.wasm demo/apps/git-remote-http.wasm -O
#
# Sources are downloaded and checked into $GIT_SRC (default: src/) and built
# there; zlib, Mbed TLS, nghttp2 and libcurl come from build-curl.sh (run
# from here, its versions and variables apply), so git speaks HTTP/2 where
# curl does (http.version picks another). out-dir (default: out/git) receives
# git.wasm (all builtins), git-remote-http.wasm (the HTTP programs, below),
# both not yet prepared (run tools/prepare-wasm.mjs on them: Git forks for
# nearly everything), git-core.tar.gz (the rest of the layout below),
# git.config (the make variables), the build logs and, in curl/, what
# build-curl.sh makes (curl.wasm, tlsproxy.wasm, ca-certificates.crt).
# GIT_RELEASE and GIT_RELEASE_SHA256, EXPAT_VERSION and EXPAT_SHA256 select
# other releases.
#
# What is left out: OpenSSL (NO_OPENSSL: Git's own SHA code; libcurl does TLS
# with Mbed TLS), Perl, Python and Tcl/Tk (git add -i is a builtin;
# send-email, svn, p4, gitk and git-gui are not there), translations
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
# For http:// and https:// (and ftp://, ftps://):
#
#   /usr/bin/git-remote-http        git-remote-http.wasm, prepared: Git's four
#                                   HTTP programs in one binary, picked by the
#                                   name it runs under (git-http.c)
#   /usr/libexec/git-core
#     git-remote-https -> /usr/bin/git-remote-http   required for https://;
#                                   http:// finds /usr/bin/git-remote-http
#                                   through PATH, but link it here as well
#     git-remote-ftp, git-remote-ftps -> /usr/bin/git-remote-http
#     git-http-fetch -> /usr/bin/git-remote-http     `git http-fetch`
#     git-http-push -> /usr/bin/git-remote-http      push over dumb HTTP
#                                   (WebDAV, the one user of expat)
#     git-http-backend -> /usr/bin/git-remote-http   the server side of smart
#                                   HTTP, run as a CGI program (optional)
#   /etc/ssl/certs/ca-certificates.crt   CA certificates (build-curl.sh's
#                                   ca-certificates.crt), libcurl's default:
#                                   https:// needs nothing else. A private
#                                   CA goes into that file, or into
#                                   http.sslCAInfo or GIT_SSL_CAINFO.
#
# git-core.tar.gz holds everything above except the binaries and the CA
# bundle: unpack it at / in a box that already has /usr/bin/git and
# /usr/bin/git-remote-http. The minimal layout is the three required links,
# git-remote-https and an empty template directory. Git runs /bin/sh, less
# and vi as the shell, pager and editor, as on Linux (BusyBox provides all
# three).
set -eu

git_version=${GIT_RELEASE:-2.56.1}
git_sha256=${GIT_RELEASE_SHA256:-f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f}
expat_version=${EXPAT_VERSION:-2.10.0}
expat_sha256=${EXPAT_SHA256:-c624ba2998fc65df1163a49641ff3f9ab73138b11641d92c86bee0fb01b1bc7f}
out=${1:-out/git}
src=${GIT_SRC:-src}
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
  echo "$3  $2" | sha256sum -c -
}
fetch "https://github.com/libexpat/libexpat/releases/download/R_$(echo "$expat_version" | tr . _)/expat-$expat_version.tar.xz" \
  "$src/expat-$expat_version.tar.xz" "$expat_sha256"
fetch "https://www.kernel.org/pub/software/scm/git/git-$git_version.tar.xz" "$src/git-$git_version.tar.xz" "$git_sha256"

start=$(date +%s)

# zlib, Mbed TLS, nghttp2 and libcurl: build-curl.sh puts their static
# libraries and headers in one private prefix (and builds curl.wasm and
# tlsproxy.wasm into out-dir/curl on the way). Expat joins them there.
deps="$src/git-$git_version-deps"
CURL_SRC="$src" CURL_PREFIX="$deps" JOBS="$jobs" "$here/build-curl.sh" "$out/curl" >"$out/curl.log" 2>&1 ||
  { tail -30 "$out/curl.log" >&2; exit 1; }
expat="$src/expat-$expat_version"
rm -rf "$expat"
tar -xJf "$expat.tar.xz" -C "$src"
(
  cd "$expat"
  CFLAGS=-O2 wali-configure ./configure --prefix="$deps" --disable-shared --enable-static \
    --without-xmlwf --without-examples --without-tests --without-docbook
  make -j"$jobs"
  make install
) >"$out/expat.log" 2>&1 || { tail -30 "$out/expat.log" >&2; exit 1; }

# Git: the Makefile without configure. config.mak.uname picks the Linux
# defaults (the build runs on Linux); the variables below adjust them for
# wali-musl and a box. Variables given on the make command line override
# assignments in config.mak.uname, an empty value turns a feature off.
# -Wno-format: wali-musl's PRIuMAX is "llu" while uintmax_t is unsigned long;
# both are 64 bits, but every file that includes git-compat-util.h warns.
# libcurl is static, so CURL_LDFLAGS names what it needs; CC_LD_DYNPATH=-L
# keeps Git from adding -Wl,-rpath (wasm-ld has none).
build="$src/git-$git_version"
rm -rf "$build"
tar -xJf "$src/git-$git_version.tar.xz" -C "$src"
cat >"$out/git.config" <<EOF
CC=wali-cc
AR=llvm-ar
CFLAGS=-O2 -Wno-format
prefix=/usr
SHELL_PATH=/bin/sh
ZLIB_PATH=$deps
CURLDIR=$deps
CURL_CONFIG=$deps/bin/curl-config
CURL_LDFLAGS=-lcurl -lnghttp2 -lmbedtls -lmbedx509 -ltfpsacrypto -lz
EXPATDIR=$deps
CC_LD_DYNPATH=-L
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

# Git's HTTP programs (git-remote-http, git-http-fetch, git-http-push,
# git-http-backend) each link most of libgit and libcurl: 2.5, 2.5, 2.9 and
# 1.2 MB. One binary holds all four for 3.2 MB (git-http.c picks the program
# by the name it runs under). This make fragment is read after Git's
# Makefile, so it sees its variables; each program's main file is compiled
# again with cmd_main() renamed.
cp "$here/git-http.c" "$build/h5box-git-http.c"
cat >"$build/h5box-git-http.mak" <<'EOF'
H5BOX_HTTP_MAINS = remote-curl http-fetch http-push http-backend
h5box-git-http.o: h5box-git-http.c GIT-CFLAGS
	$(QUIET_CC)$(CC) -o $@ -c $(ALL_CFLAGS) $<
h5box-http-%.o: %.c GIT-CFLAGS
	$(QUIET_CC)$(CC) -o $@ -c $(ALL_CFLAGS) -Dcmd_main=cmd_main_$(subst -,_,$*) $<
h5box-git-http$X: h5box-git-http.o $(H5BOX_HTTP_MAINS:%=h5box-http-%.o) http.o http-walker.o GIT-LDFLAGS $(GITLIBS)
	$(QUIET_LINK)$(CC) $(ALL_CFLAGS) -o $@ $(ALL_LDFLAGS) $(filter %.o,$^) \
		$(CURL_LIBCURL) $(EXPAT_LIBEXPAT) $(LIBS)
EOF
if ! make -C "$build" -f Makefile -f h5box-git-http.mak -j"$jobs" "$@" h5box-git-http >>"$out/build.log" 2>&1; then
  tail -40 "$out/build.log" >&2
  exit 1
fi
stage="$src/git-$git_version-stage"
rm -rf "$stage"
make -C "$build" "$@" DESTDIR="$stage" install >"$out/install.log" 2>&1 || { tail -20 "$out/install.log" >&2; exit 1; }

cp "$stage/usr/bin/git" "$out/git.wasm"
cp "$build/h5box-git-http" "$out/git-remote-http.wasm"
# The layout without the binaries. With INSTALL_SYMLINKS every dashed builtin
# is a link to git, and the HTTP programs become links to git-remote-http.
# The other programs (git-shell, git-daemon, git-imap-send,
# git-sh-i18n--envsubst, scalar) are separate executables that a box does not
# get.
http_programs="git-remote-http git-remote-https git-remote-ftp git-remote-ftps git-http-fetch git-http-push git-http-backend"
(
  cd "$stage"
  rm -rf usr/bin usr/share/man usr/share/doc usr/share/perl5 usr/share/gitweb usr/share/bash-completion
  for f in usr/libexec/git-core/*; do
    if [ -L "$f" ] || { [ -f "$f" ] && [ "$(od -An -tx1 -N4 "$f" | tr -d ' ')" = 0061736d ]; }; then
      rm -f "$f"
      case " $http_programs " in
        *" ${f##*/} "*) ln -s /usr/bin/git-remote-http "$f" ;;
        *)
          case ${f##*/} in
            git-shell | git-daemon | git-imap-send | git-sh-i18n--envsubst | scalar) ;;
            *) ln -s /usr/bin/git "$f" ;;
          esac
          ;;
      esac
    fi
  done
  for f in $http_programs; do
    [ -L "usr/libexec/git-core/$f" ] || { echo "missing in the install: $f" >&2; exit 1; }
  done
  tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - usr | gzip -9n >"$out/git-core.tar.gz"
)
echo "git $git_version (expat $expat_version, $(sed -n '1s/^# //p' "$out/curl/curl.config")): $out/git.wasm ($(wc -c <"$out/git.wasm") bytes, $(($(date +%s) - start)) s)"
