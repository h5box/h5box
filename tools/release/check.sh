#!/bin/sh
# check.sh <version>: checks the attachments in $RELEASE_OUT as someone who downloads them would: its SHA256SUMS,
# then each unpacked into a fresh check/ there (removed afterwards) and sha256sum -c of its SHA256SUMS, which must
# list every file but itself; tar members only files and directories; apps/ the same as stage.sh put there.
set -eu
[ $# -eq 1 ] || { echo "usage: check.sh <version>" >&2; exit 2; }
V=$1
R=$(cd "${RELEASE_OUT:?the directory the release is made in}" && pwd)
T=$R/check
BIN=h5box-apps-$V
SRC=h5box-apps-$V-source
cd "$R"
sha256sum -c SHA256SUMS
rm -rf "$T" && mkdir "$T"
for a in "$BIN.tar.gz" "$SRC.tar"; do
  echo "$a: $(wc -c < "$a") bytes, members: $(tar -tvf "$a" | cut -c1 | sort | uniq -c | tr -s ' \n' ' ')"
  tar -xf "$a" -C "$T"
done
for a in "$BIN" "$SRC"; do
  (cd "$T/$a" && sha256sum -c --quiet SHA256SUMS && echo "$a: sha256sum -c of $(wc -l < SHA256SUMS) files OK")
  listed=$(cut -c67- "$T/$a/SHA256SUMS" | LC_ALL=C sort)
  present=$(cd "$T/$a" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort)
  [ "$listed" = "$present" ] && echo "$a: every file listed" || { echo "$a: SHA256SUMS does not list exactly the files"; exit 1; }
done
(cd "$T/$BIN/apps" && sha256sum -- *) | cmp -s - work/apps.sha256 && echo "apps/: as staged" || { echo "apps/ differs from work/apps.sha256"; exit 1; }
rm -rf "$T"
echo CHECK-DONE
