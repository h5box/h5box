#!/bin/sh
# Build libdbus (the client library only, static) for WALI into a private root, as build-font-libs.sh does for
# FreeType. rfd 0.17 loads "libdbus-1.so.3" with dlopen(); static-dl.sh answers that from this archive
# (docs/portal-chooser.md). Run inside the toolchain image.
# Usage: build-dbus.sh <src-dir> <empty-build-dir> <root-dir> <build-log>
#
# The source archive is the one dbus.freedesktop.org publishes. Its COPYING offers the Academic Free License 2.1 or
# the GNU GPL 2 or later; the programs that link it take the first (docs/third-party-programs.md).
#
# No process is started from the library: autolaunch (dbus-launch through fork and exec) is configured out, and the
# rest of what reaches fork, execv and execvp (the "unixexec:" transport, dbus-sysdeps-unix.c) goes to dbus-no-spawn.c,
# which fails them; the archive is checked below for references to any call that starts a process.
set -eu

if [ "$#" -ne 4 ]; then
  echo "usage: $0 <src-dir> <empty-build-dir> <root-dir> <build-log>" >&2
  exit 2
fi
command -v wali-cc >/dev/null && command -v wali-configure >/dev/null ||
  { echo "run this inside the toolchain image" >&2; exit 1; }

here=$(cd "$(dirname "$0")" && pwd)
dbus_version=${DBUS_VERSION:-1.14.10}
dbus_sha256=${DBUS_SHA256:-ba1f21d2bd9d339da2d4aa8780c09df32fea87998b73da24f49ab9df1e36a50f}
src=$(cd "$1" && pwd)
mkdir -p "$2" "$3"
build=$(cd "$2" && pwd)
root=$(cd "$3" && pwd)
log=$4
jobs=${JOBS:-$(nproc)}
[ -z "$(ls -A "$build")" ] ||
  { echo "$0: build directory is not empty: $build" >&2; exit 1; }

archive=$src/dbus-$dbus_version.tar.xz
if [ ! -f "$archive" ]; then
  curl -fsSL -o "$archive.part" "https://dbus.freedesktop.org/releases/dbus/dbus-$dbus_version.tar.xz"
  mv "$archive.part" "$archive"
fi
echo "$dbus_sha256  $archive" | sha256sum -c --quiet -

: >"$log"
fail() { tail -40 "$log" >&2; echo "${0##*/}: failed, see $log" >&2; exit 1; }
tar -xf "$archive" -C "$build" --strip-components=1 --no-same-owner
(
  cd "$build"
  # configure asks for expat only to build the daemon; empty flags skip its check.
  EXPAT_CFLAGS=' ' EXPAT_LIBS=' ' CPPFLAGS='-Dfork=h5box_dbus_fork -Dexecv=h5box_dbus_execv -Dexecvp=h5box_dbus_execvp' \
    wali-configure ./configure --prefix=/usr --libdir=/usr/lib --disable-shared --enable-static \
    --disable-tests --disable-xml-docs --disable-doxygen-docs --disable-ducktype-docs --disable-systemd \
    --disable-selinux --disable-apparmor --disable-libaudit --disable-inotify --disable-epoll \
    --disable-x11-autolaunch --without-x --disable-launchd --disable-user-session --disable-modular-tests
  make -C dbus -j"$jobs" libdbus-1.la
  wali-cc -O2 -c "$here/dbus-no-spawn.c" -o dbus-no-spawn.o
  llvm-ar rs dbus/.libs/libdbus-1.a dbus-no-spawn.o
  make -C dbus DESTDIR="$root" install-libLTLIBRARIES install-dbusincludeHEADERS install-nodist_dbusarchincludeHEADERS
) >>"$log" 2>&1 || fail
rm -f "$root/usr/lib/libdbus-1.la"

# Nothing in the library may reach a call that starts a process.
spawn=$(llvm-nm --undefined-only "$root/usr/lib/libdbus-1.a" 2>/dev/null | awk '$2 ~ /^(fork|vfork|execv|execvp|execve|posix_spawn|posix_spawnp|system|popen)$/ { print $2 }' | sort -u)
if [ -n "$spawn" ]; then
  echo "$0: libdbus-1.a still refers to: $spawn" | tee -a "$log" >&2
  exit 1
fi
