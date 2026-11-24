#!/bin/sh
# check.sh <version>: checks the attachments in $RELEASE_OUT as someone who downloads them would: its SHA256SUMS,
# then each unpacked into a fresh check/ there (removed afterwards) and sha256sum -c of its SHA256SUMS, which must
# list every file but itself; tar members only files and directories; apps/ the same as stage.sh put there. Then
# what they say against what they hold, by components.tsv and the toolchains in the source attachment:
#   - apps/wheels/SHA256SUMS lists each wheel there, with its sha256;
#   - every file of apps/ has a row in THIRD-PARTY.md's 文件, every row of its 组件 names a LICENSES/ directory
#     that is there and not empty, a source that a row gives with its sha256 is in upstream/ with it, and the
#     licence files of the wheels' components and of the programs' new sources (up lines) are their sources' own;
#   - what the rebuilt programs' scripts and the wheels' recipes pin is in upstream/ with that sha256, the
#     patches a recipe applies are in patches/ as its commit has them, and a pure-Python wheel is its project's
#     as published (or that with build.sh's .pyc added);
#   - every crate that the list of a Rust extension or of a cargo line names and its Cargo.lock takes from
#     crates.io is in rust/crates/ with the checksum the Cargo.lock gives, in both crates.tsv, with its licence files;
#   - every h5box/ archive that the three documents name is in the source attachment, and so is the tree
#     of each commit that THIRD-PARTY.md's 构建记录 gives.
# It prints FAIL and what for each problem it finds, and fails when there is one. Needs unzip besides tar.
set -eu
[ $# -eq 1 ] || { echo "usage: check.sh <version>" >&2; exit 2; }
V=$1
here=$(cd "$(dirname "$0")" && pwd)
R=$(cd "${RELEASE_OUT:?the directory the release is made in}" && pwd)
T=$R/check
BIN=h5box-apps-$V
SRC=h5box-apps-$V-source
tab=$(printf '\t')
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

B=$T/$BIN
S=$T/$SRC
TMPD=$T/tmp
mkdir "$TMPD"
. "$here/lib.sh"
fails=$T/fails
: > "$fails"
fail() { echo "FAIL $*" | tee -a "$fails"; }

# --- apps/ and its SHA256SUMS -------------------------------------------------------------------------
(cd "$B/apps" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum) | cmp -s - "$R/work/apps.sha256" &&
  echo "apps/: as staged" || fail "apps/ differs from work/apps.sha256"
(cd "$B/apps/wheels" && sha256sum -c --quiet SHA256SUMS) || fail "apps/wheels/SHA256SUMS: a sha256 that is not its file's"
[ "$(cut -c67- "$B/apps/wheels/SHA256SUMS" | LC_ALL=C sort)" = "$(cd "$B/apps/wheels" && ls | grep -v -x SHA256SUMS | LC_ALL=C sort)" ] &&
  echo "apps/wheels/SHA256SUMS: each wheel, with its sha256" || fail "apps/wheels/SHA256SUMS does not list exactly the wheels there"

# --- THIRD-PARTY.md: a row for each file, a licence for each row ----------------------------------------
section() { sed -n "/^## $1/,/^## /p" "$B/THIRD-PARTY.md" | grep '^| ' | grep -v -e '^| ---' -e '^| 文件 |' -e '^| 组件 |'; }
section 文件 | cut -d'|' -f2 | grep -o '`[^`]*`' | tr -d '`' | LC_ALL=C sort -u > "$TMPD/rows"
(cd "$B/apps" && find . -type f | sed 's|^\./||' | LC_ALL=C sort) | LC_ALL=C comm -23 - "$TMPD/rows" > "$TMPD/norow"
while read -r f; do fail "apps/$f has no row in THIRD-PARTY.md"; done < "$TMPD/norow"
section 组件 | while read -r row; do
  l=$(echo "$row" | awk -F '|' '{ print $(NF - 1) }' | grep -o '`LICENSES/[^`]*`' | tr -d '`') || true
  if [ -z "$l" ]; then fail "a row of 组件 names no LICENSES/: $(echo "$row" | cut -c1-60)"
  elif [ -z "$(ls -A "$B/$l" 2>/dev/null)" ]; then fail "$l (组件 $(echo "$row" | cut -d'|' -f2)) is not there or empty"; fi
done
echo "THIRD-PARTY.md: $(wc -l < "$TMPD/rows") files in rows, $(section 组件 | wc -l) components"

# --- what the rebuilt programs' scripts pin --------------------------------------------------------------
rows pin | while IFS="$tab" read -r c s vars; do
  t=$(tc "$S/h5box" "$c")
  for x in $vars; do
    h=$(pin "$t/$s" "$x")
    if [ -n "$h" ] && grep -q "^$h  upstream/" "$S/SHA256SUMS"; then echo "ok $c $s $x: $(grep "^$h  upstream/" "$S/SHA256SUMS" | cut -c67-)"
    else fail "$c's $s pins $x=$h, which is no file under upstream/"; fi
  done
done

# --- the wheels: sources, licence files, patches, the pure-Python ones ---------------------------------
sources "$S/h5box" > "$TMPD/sources.tsv"
awk -F '\t' '$7 != "-" && !seen[$5]++' "$TMPD/sources.tsv" | while IFS="$tab" read -r r c v k u h comp n l f; do
  a=$S/upstream/$comp/${u##*/}
  grep -qxF "$h  upstream/$comp/${u##*/}" "$S/SHA256SUMS" || { fail "$r ($c) pins ${u##*/} $h: not upstream/$comp/ with that sha256"; continue; }
  licfiles "$a" "$f" > "$TMPD/lic"
  [ -s "$TMPD/lic" ] || fail "LICENSES/$comp/: components.tsv lists no licence file"
  while read -r m; do
    licence "$a" "$m" | cmp -s - "$B/LICENSES/$comp/$(licpath "$m" "$a")" || fail "LICENSES/$comp/$(licpath "$m" "$a") is not $m of ${u##*/}"
  done < "$TMPD/lic"
done
echo "wheels: $(awk -F '\t' '$7 != "-"' "$TMPD/sources.tsv" | cut -f5 | sort -u | wc -l) sources, $(awk -F '\t' '$7 == "-"' "$TMPD/sources.tsv" | cut -f5 | sort -u | wc -l) build tools"
rows wheel | while IFS="$tab" read -r r c x; do
  t=$(tc "$S/h5box" "$c")
  for p in $(grep -o '\$here/[A-Za-z0-9_.-]*\.patch' "$t/wheels/$r.sh" | sed 's|^\$here/||' | sort -u); do
    cmp -s "$t/wheels/$p" "$S/patches/$p" || fail "patches/$p is not $c's"
  done
  first=$(awk -F '\t' -v r="$r" '$1 == r { print; exit }' "$TMPD/sources.tsv")
  [ "$(echo "$first" | cut -f4)" = pure ] || continue
  u=$(echo "$first" | cut -f5)
  w=$B/apps/wheels/${u##*/}
  pub=$S/upstream/$(echo "$first" | cut -f7)/${u##*/}
  [ -f "$w" ] || { fail "apps/wheels/ has no ${w##*/}"; continue; }
  cmp -s "$w" "$pub" && continue
  # The published wheel with build.sh's .pyc: the same files but RECORD, and only __pycache__/*.pyc besides.
  rm -rf "$TMPD/a" "$TMPD/b" && mkdir "$TMPD/a" "$TMPD/b"
  unzip -qq "$pub" -d "$TMPD/a" && unzip -qq "$w" -d "$TMPD/b"
  if ! diff -r -x __pycache__ -x RECORD "$TMPD/a" "$TMPD/b" >/dev/null ||
    [ -n "$(cd "$TMPD/b" && find . -path '*/__pycache__/*' ! -name '*.pyc')" ]; then
    fail "apps/wheels/${w##*/} is neither ${pub##*/} nor it with .pyc added"
  fi
done

# --- the programs' sources that components.tsv's up lines name, and their licence files --------------------
rows up | while IFS="$tab" read -r comp file f; do
  a=$S/upstream/$comp/$file
  grep -q "^[0-9a-f]\{64\}  upstream/$comp/$file\$" "$S/SHA256SUMS" || { fail "upstream/$comp/$file is not there"; continue; }
  [ "$f" = - ] && continue
  licfiles "$a" "$f" | while read -r m; do
    licence "$a" "$m" | cmp -s - "$B/LICENSES/$comp/$(licpath "$m" "$file")" || fail "LICENSES/$comp/$(licpath "$m" "$file") is not $m of $file"
  done
done
echo "programs' sources: $(rows up | wc -l) up lines"

# --- the crates of the Rust code -----------------------------------------------------------------------------
rustlocks "$S/h5box" "$TMPD/sources.tsv" "$S/upstream" | while IFS="$tab" read -r r lockfile; do
  [ -f "$S/rust/$r.crates.txt" ] || { fail "rust/$r.crates.txt is not there"; continue; }
  lock "$lockfile" > "$TMPD/lock"
  n=0
  crates "$S/rust/$r.crates.txt" > "$TMPD/crates"
  while read -r c v; do
    sum=$(awk -v n="$c" -v v="$v" '$1 == n && $2 == v { print $3 }' "$TMPD/lock")
    [ -n "$sum" ] || { fail "rust/$r.crates.txt: $c $v is not in ${lockfile##*/}'s Cargo.lock"; continue; }
    [ "$sum" != - ] || continue
    n=$((n + 1))
    [ "$(sha256sum < "$S/rust/crates/$c-$v.crate" 2>/dev/null | cut -c1-64)" = "$sum" ] || fail "rust/crates/$c-$v.crate is not there or not $sum"
    [ -n "$(ls -A "$B/LICENSES/rust-crates/$c-$v" 2>/dev/null)" ] || fail "LICENSES/rust-crates/$c-$v/ is not there or empty"
    grep -q "^$c$tab$v$tab$sum$tab" "$S/rust/crates/crates.tsv" || fail "rust/crates/crates.tsv has no row of $c $v"
    awk -F '\t' -v c="$c" -v v="$v" -v r="$r" '$1 == c && $2 == v && index("," $4 ",", "," r ",")' "$B/LICENSES/rust-crates/crates.tsv" | grep -q . ||
      fail "LICENSES/rust-crates/crates.tsv has no row of $c $v linked into $r"
  done < "$TMPD/crates"
  echo "$r: $n crates from crates.io, of $(wc -l < "$TMPD/crates") in rust/$r.crates.txt"
done
# A crate without licence files has those its crate-licence lines name, with their sha256, and its row lists them.
rows crate-licence | while IFS="$tab" read -r c v x u h; do
  [ "$(sha256sum < "$B/LICENSES/rust-crates/$c-$v/$x" 2>/dev/null | cut -c1-64)" = "$h" ] ||
    fail "LICENSES/rust-crates/$c-$v/$x is not there or not $h ($u)"
  awk -F '\t' -v c="$c" -v v="$v" -v x="$x" '$1 == c && $2 == v && index(" " $5 " ", " " x " ")' "$B/LICENSES/rust-crates/crates.tsv" | grep -q . ||
    fail "LICENSES/rust-crates/crates.tsv does not list $x for $c $v"
done

# Each source that a row of THIRD-PARTY.md's 组件 gives with its sha256 is in the source attachment with it.
section 组件 | grep -o '`upstream/[^`]*`<br>`[0-9a-f]\{64\}`' | tr -d '`' | sed 's|<br>| |' | while read -r p h; do
  grep -qxF "$h  $p" "$S/SHA256SUMS" || fail "THIRD-PARTY.md gives $p $h, which the source attachment does not have"
done
# The h5box/ archives that the documents name are in the source attachment, and so is the tree of the commit
# that each row of THIRD-PARTY.md's 构建记录 gives first.
for d in "$B/THIRD-PARTY.md" "$B/README.md" "$S/README.md"; do
  grep -o 'h5box/[A-Za-z0-9_.-]*\.tar\.gz' "$d" | LC_ALL=C sort -u | while read -r f; do
    [ -f "$S/$f" ] || fail "${d#"$T/"} names $f, which the source attachment lacks"
  done
done
awk -F ' *[|] *' '/^## 构建记录/ { on = 1; next } /^## / { on = 0 }
  on && /^[|]/ && match($3, /^[0-9a-f]+/) && RLENGTH == 7 { print $2 "\t" substr($3, 1, 7) }' "$B/THIRD-PARTY.md" > "$TMPD/builds"
[ -s "$TMPD/builds" ] || fail "THIRD-PARTY.md: no row of 构建记录 names a commit"
while IFS="$tab" read -r b c; do
  [ -f "$S/h5box/toolchain-$c.tar.gz" ] || [ -f "$S/h5box/h5box-$c.tar.gz" ] ||
    fail "THIRD-PARTY.md: 构建记录 has $b at $c, and h5box/ has neither toolchain-$c.tar.gz nor h5box-$c.tar.gz"
done < "$TMPD/builds"

n=$(wc -l < "$fails")
rm -rf "$T"
[ "$n" -eq 0 ] || { echo "CHECK-FAILED: $n problems"; exit 1; }
echo CHECK-DONE
