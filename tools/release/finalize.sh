#!/bin/sh
# finalize.sh <version> [<date, YYYY-MM-DD; default today, UTC>]: writes each attachment's SHA256SUMS (every file but
# itself, README.md included) and packs the two attachments that stage.sh laid out into $RELEASE_OUT:
# h5box-apps-<v>.tar.xz (xz -6, one thread, CRC64: the same bytes each time with the same xz; ~27% smaller than gzip -9
# on this package; tar -xf unpacks it on Linux, macOS and Windows 11 as updated from 2023 on; Windows 10 and older
# Windows 11 need 7-Zip, Git Bash or WSL) and h5box-apps-<v>-source.tar (plain tar of
# the files as downloaded: they are compressed already). Owner 0, the date as every member's time, permissions u+rw,go+rX,go-w whatever the linked files have,
# and each hard link stored as a file of its own. Then $RELEASE_OUT/SHA256SUMS for the two.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/lib.sh"
[ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: finalize.sh <version> [YYYY-MM-DD]" >&2; exit 2; }
V=$1
D=${2:-$(date -u +%Y-%m-%d)}
case $V in '' | *[!0-9A-Za-z.-]*) echo "bad version: $V" >&2; exit 2 ;; esac
R=$(cd "${RELEASE_OUT:?the directory the release is made in}" && pwd)
S=$R/stage
BIN=h5box-apps-$V
SRC=h5box-apps-$V-source
[ -d "$S/$BIN" ] && [ -d "$S/$SRC" ] || { echo "stage.sh $V first" >&2; exit 1; }
cd "$S"
# Written outside the attachment first: a file in it would be listed itself.
for a in "$BIN" "$SRC"; do
  (cd "$a" && find . -type f ! -path ./SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum) > "$R/work/$a.sha256"
  mv "$R/work/$a.sha256" "$a/SHA256SUMS"
done
opts="--format=gnu --owner=0 --group=0 --numeric-owner --sort=name --mtime=${D}T00:00:00Z --hard-dereference --mode=u+rw,go+rX,go-w"
rm -f "$R"/h5box-apps-*.tar.gz "$R"/h5box-apps-*.tar.xz "$R"/h5box-apps-*-source.tar "$R/SHA256SUMS"
# shellcheck disable=SC2086 # $opts is a list of options
tar $opts -cf - "$BIN" | xz -6 -T1 --check=crc64 -c > "$R/$BIN.tar.xz"
# shellcheck disable=SC2086
tar $opts -cf "$R/$SRC.tar" "$SRC"
cd "$R"
sha256sum "$BIN.tar.xz" "$SRC.tar" > SHA256SUMS
ls -l "$BIN.tar.xz" "$SRC.tar"
cat SHA256SUMS
echo FINAL-DONE
