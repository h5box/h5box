#!/bin/sh
# Builds the sqlite3 program (SQLite's command-line shell) for h5box: static,
# from the same SQLite release as Python's and the Node.js runtime's (the
# amalgamation and shell.c of the autoconf package), with line editing
# (linenoise). Runs inside the toolchain image:
#
#   tools/toolchain/run.sh tools/toolchain/build-sqlite3.sh [out-dir]
#   node tools/prepare-wasm.mjs out/sqlite3/sqlite3.wasm demo/apps/sqlite3.wasm -O
#
# Sources are downloaded and checked into $SQLITE3_SRC (default: src/) and
# built there; out-dir (default: out/sqlite3) receives sqlite3.wasm (not yet
# prepared; on sc3 .system and .shell go through posix_spawn /
# wali.SYS_h5box_spawn without SYS_fork, so prepare-wasm only adds the signal
# poll, no Asyncify) and the build log. SQLITE_VERSION (as
# in the file name, 3540100 = 3.54.1), SQLITE_YEAR and SQLITE_SHA256 select
# another release, LINENOISE_COMMIT and the LINENOISE_*_SHA256 another
# linenoise.
#
# Options: what distributions build their sqlite3 with (Debian's list, less
# the ones that need what a box has not) and what the shell's own commands
# use (.dbinfo, .expert, .scanstats, the sqlite_dbpage and bytecode tables),
# plus the box's: the default VFS without shared memory (sqlite-noshm.c: WAL
# only under exclusive locking, as for Python and node:sqlite), no
# memory-mapped I/O (a mapping is a copy that the process's own writes would
# not reach), no extensions (.load: no dlopen), one thread. Not built in:
# zlib (.archive, zipfile(), sqlar), Tcl.
#
# Line editing: linenoise (BSD-2-Clause), one C file that needs only
# termios: history (~/.sqlite_history), cursor keys, and completion of
# table and column names with Tab. GNU readline is GPL and wants curses.
set -eu

sqlite_version=${SQLITE_VERSION:-3540100}
sqlite_year=${SQLITE_YEAR:-2026}
sqlite_sha256=${SQLITE_SHA256:-926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e}
# github.com/antirez/linenoise; its files are fetched one by one and checked.
linenoise_commit=${LINENOISE_COMMIT:-a473823d74b93eab2ba83480df16ed37617493f2}
linenoise_c_sha256=${LINENOISE_C_SHA256:-4bc28faf2a46ccaea11d07aa056e21aa2e9a748b4dc6962346a3f658593103a8}
linenoise_h_sha256=${LINENOISE_H_SHA256:-5f94c6295e3b62e0f8b4b62b0a2f351433d0b6b21029607aec0c9abbc60acff7}
linenoise_license_sha256=${LINENOISE_LICENSE_SHA256:-efe1692aa5b869edaa0ac88f95eb0276c1125304ffc636a299db3ebbab47f62b}
out=${1:-out/sqlite3}
src=${SQLITE3_SRC:-src}

here=$(cd "$(dirname "$0")" && pwd)
command -v wali-cc >/dev/null || { echo "run this inside the toolchain image (tools/toolchain/run.sh)" >&2; exit 1; }

fetch() { # url file sha256
  if [ ! -f "$2" ]; then
    curl -fsSL -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
  echo "$3  $2" | sha256sum -c --quiet -
}

mkdir -p "$src/linenoise-$linenoise_commit" "$out"
out=$(cd "$out" && pwd)
src=$(cd "$src" && pwd)
fetch "https://sqlite.org/$sqlite_year/sqlite-autoconf-$sqlite_version.tar.gz" \
  "$src/sqlite-autoconf-$sqlite_version.tar.gz" "$sqlite_sha256"
linenoise="$src/linenoise-$linenoise_commit"
for f in "linenoise.c $linenoise_c_sha256" "linenoise.h $linenoise_h_sha256" "LICENSE $linenoise_license_sha256"; do
  set -- $f
  fetch "https://raw.githubusercontent.com/antirez/linenoise/$linenoise_commit/$1" "$linenoise/$1" "$2"
done

start=$(date +%s)
build="$src/sqlite3-shell"
rm -rf "$build"
mkdir -p "$build"
tar -xzf "$src/sqlite-autoconf-$sqlite_version.tar.gz" -C "$build" --strip-components=1
(
  cd "$build"
  wali-cc -O2 -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_MAX_MMAP_SIZE=0 \
    -DSQLITE_EXTRA_INIT=sq_init -DHAVE_LINENOISE=1 -DHAVE_USLEEP=1 \
    -DSQLITE_SECURE_DELETE -DSQLITE_ENABLE_COLUMN_METADATA -DSQLITE_ENABLE_DBSTAT_VTAB -DSQLITE_ENABLE_FTS3 \
    -DSQLITE_ENABLE_FTS3_PARENTHESIS -DSQLITE_ENABLE_FTS4 -DSQLITE_ENABLE_FTS5 -DSQLITE_ENABLE_RTREE \
    -DSQLITE_ENABLE_GEOPOLY -DSQLITE_ENABLE_MATH_FUNCTIONS -DSQLITE_ENABLE_PERCENTILE -DSQLITE_SOUNDEX \
    -DSQLITE_ENABLE_UPDATE_DELETE_LIMIT -DSQLITE_LIKE_DOESNT_MATCH_BLOBS -DSQLITE_USE_URI=1 \
    -DSQLITE_ENABLE_PREUPDATE_HOOK -DSQLITE_ENABLE_SESSION -DSQLITE_ENABLE_STMTVTAB -DSQLITE_ENABLE_DBPAGE_VTAB \
    -DSQLITE_ENABLE_BYTECODE_VTAB -DSQLITE_ENABLE_EXPLAIN_COMMENTS -DSQLITE_ENABLE_UNKNOWN_SQL_FUNCTION \
    -DSQLITE_ENABLE_OFFSET_SQL_FUNC -I. -I"$linenoise" -Wl,--strip-debug -o "$out/sqlite3.wasm" \
    shell.c sqlite3.c "$here/sqlite-noshm.c" "$linenoise/linenoise.c"
) >"$out/build.log" 2>&1 || { tail -30 "$out/build.log" >&2; exit 1; }

echo "sqlite3 (SQLite $sqlite_version, linenoise ${linenoise_commit%"${linenoise_commit#???????}"}): $out/sqlite3.wasm" \
  "($(wc -c <"$out/sqlite3.wasm") bytes), $(($(date +%s) - start)) s"
