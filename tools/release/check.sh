#!/bin/sh
# check.sh <version>: checks the attachments in $RELEASE_OUT as someone who downloads them would: its SHA256SUMS,
# then each unpacked into a fresh check/ there (removed afterwards) and sha256sum -c of its SHA256SUMS, which must
# list every file but itself; tar members only files and directories; apps/ the same as stage.sh put there. Then
# what they say against what they hold, by components.tsv and the toolchains in the source attachment:
#   - apps/wheels/SHA256SUMS lists each wheel there, with its sha256;
#   - apps/node.jsexe's first line is the one of a JavaScript executable that this checkout's kernel runs (lib.sh: jsexe);
#   - apps/ and THIRD-PARTY.md's 文件 list the exact same files (no missing or stale rows), every row of its
#     组件 names a LICENSES/ directory that is there and not empty, a source that a row gives with its sha256 is
#     in upstream/ with it, every patch named in 组件 is in patches/, and the licence files of the wheels'
#     components and of the programs' new sources (up lines) are their sources' own;
#   - what the rebuilt programs' scripts and the wheels' recipes pin is in upstream/ with that sha256, the
#     patches a recipe applies are in patches/ as its commit has them, and a pure-Python wheel is its project's
#     as published (or that with build.sh's .pyc added);
#   - every crate that the list of a Rust extension or of a cargo line names and its Cargo.lock takes from
#     crates.io is in rust/crates/ and in both crates.tsv with its licence files, Git crates name their pinned
#     source archives in both git-crates.tsv files, neither crates.tsv, omit crates nor rust/*.crates.txt keeps
#     programs removed from the package, and every rust/crates/*.crate and LICENSES/rust-crates/*/ has a row in
#     crates.tsv;
#   - every h5box/ archive that the three documents name is in the source attachment, and so is the tree
#     of each commit that THIRD-PARTY.md's 构建记录 gives;
#   - what components.tsv's omit lines name is in archive/ (stage.sh's, with its SHA256SUMS) and not in the source
#     attachment, with its url, version and sha256 in the documents and its licence files in LICENSES/; a crate
#     only with a licence of permissive identifiers (lib.sh: spdx); every source file of the previous release
#     ($RELEASE_PREV) and of this one's inputs is in one of the two; and no file that THIRD-PARTY.md's 文件 says an
#     omitted component goes into has a copyleft licence or component, as far as the two tables tell.
#   - wordcraft.wasm, gridcraft.wasm, deckcraft.wasm, pdfcraft.wasm, cadcraft.wasm and photocraft.wasm embed
#     h5box's window icons and no upstream app icon (check-upstream-icons.py);
#   - the desktop entries and icons in apps/ (foot's and all seven desktop+CLI apps' among them) are desktop.mjs's.
# It prints FAIL and what for each problem it finds, and fails when there is one. Needs unzip, python3 and node besides tar.
set -eu
[ $# -eq 1 ] || { echo "usage: check.sh <version>" >&2; exit 2; }
V=$1
here=$(cd "$(dirname "$0")" && pwd)
R=$(cd "${RELEASE_OUT:?the directory the release is made in}" && pwd)
T=$R/check
BIN=h5box-apps-$V
SRC=h5box-apps-$V-source
tab=$(printf '\t')
PREV=$(cd "${RELEASE_PREV:?the stage/ of the previous release}" && pwd)
P=${RELEASE_PREV_VERSION:-0.10.0}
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
  present=$(cd "$T/$a" && find . -type f ! -path ./SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort)
  [ "$listed" = "$present" ] && echo "$a: every file listed" || { echo "$a: SHA256SUMS does not list exactly the files"; exit 1; }
done

B=$T/$BIN
S=$T/$SRC
TMPD=$T/tmp
mkdir "$TMPD"
: > "$TMPD/added"
. "$here/lib.sh"
fails=$T/fails
: > "$fails"
fail() { echo "FAIL $*" | tee -a "$fails"; }
# A source of the release is in the source attachment, or in archive/ when an omit line of components.tsv names it.
A=$R/archive
at() { if [ -f "$S/$1" ]; then echo "$S/$1"; else echo "$A/$1"; fi; }
cat "$S/SHA256SUMS" "$A/SHA256SUMS" > "$TMPD/sums"

# --- apps/ and its SHA256SUMS -------------------------------------------------------------------------
(cd "$B/apps" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum) | cmp -s - "$R/work/apps.sha256" &&
  echo "apps/: as staged" || fail "apps/ differs from work/apps.sha256"
(cd "$B/apps/wheels" && sha256sum -c --quiet SHA256SUMS) || fail "apps/wheels/SHA256SUMS: a sha256 that is not its file's"
[ "$(cut -c67- "$B/apps/wheels/SHA256SUMS" | LC_ALL=C sort)" = "$(cd "$B/apps/wheels" && ls | grep -v -x SHA256SUMS | LC_ALL=C sort)" ] &&
  echo "apps/wheels/SHA256SUMS: each wheel, with its sha256" || fail "apps/wheels/SHA256SUMS does not list exactly the wheels there"
if m=$(jsexe "$B/apps/node.jsexe"); then echo "apps/node.jsexe: $m"; else fail "apps/node.jsexe $m"; fi

# --- THIRD-PARTY.md: a row for each file, a licence for each row ----------------------------------------
section() { sed -n "/^## $1/,/^## /p" "$B/THIRD-PARTY.md" | grep '^| ' | grep -v -e '^| ---' -e '^| 文件 |' -e '^| 组件 |'; }
section 文件 | cut -d'|' -f2 | grep -o '`[^`]*`' | tr -d '`' | LC_ALL=C sort -u > "$TMPD/rows"
(cd "$B/apps" && find . -type f | sed 's|^\./||' | LC_ALL=C sort) > "$TMPD/apps"
LC_ALL=C comm -23 "$TMPD/apps" "$TMPD/rows" > "$TMPD/norow"
while read -r f; do fail "apps/$f has no row in THIRD-PARTY.md"; done < "$TMPD/norow"
LC_ALL=C comm -13 "$TMPD/apps" "$TMPD/rows" > "$TMPD/stale"
while read -r f; do fail "THIRD-PARTY.md lists apps/$f, which is not in apps/"; done < "$TMPD/stale"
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
    if [ -n "$h" ] && grep -q "^$h  upstream/" "$TMPD/sums"; then echo "ok $c $s $x: $(grep "^$h  upstream/" "$TMPD/sums" | cut -c67-)"
    else fail "$c's $s pins $x=$h, which is no file under upstream/"; fi
  done
done

# --- the wheels: sources, licence files, patches, the pure-Python ones ---------------------------------
sources "$S/h5box" > "$TMPD/sources.tsv"
awk -F '\t' '$7 != "-" && !seen[$5]++' "$TMPD/sources.tsv" | while IFS="$tab" read -r r c v k u h comp n l f; do
  a=$(at "upstream/$comp/${u##*/}")
  grep -qxF "$h  upstream/$comp/${u##*/}" "$TMPD/sums" || { fail "$r ($c) pins ${u##*/} $h: not upstream/$comp/ with that sha256"; continue; }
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
  pub=$(at "upstream/$(echo "$first" | cut -f7)/${u##*/}")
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

# --- the programs' sources that components.tsv names, and their licence files --------------------
program_srcs | while IFS="$tab" read -r comp file f; do
  a=$(at "upstream/$comp/$file")
  grep -q "^[0-9a-f]\{64\}  upstream/$comp/$file\$" "$TMPD/sums" || { fail "upstream/$comp/$file is not there"; continue; }
  [ "$f" = - ] && continue
  licfiles "$a" "$f" | while read -r m; do
    licence "$a" "$m" | cmp -s - "$B/LICENSES/$comp/$(licpath "$m" "$file")" || fail "LICENSES/$comp/$(licpath "$m" "$file") is not $m of $file"
  done
done
echo "programs' sources: $(program_srcs | wc -l) archives"
cmp -s "$here/../../LICENSES/wayland-protocols.txt" "$B/LICENSES/wl-clipboard-rs/wayland-protocols.txt" ||
  fail "LICENSES/wl-clipboard-rs/wayland-protocols.txt differs from the repository's notices"

# The Git snapshots are pinned separately from registry checksums. Check the package and the provenance row.
rows git-src | while IFS="$tab" read -r comp file url rev sha members; do
  p="upstream/$comp/$file"
  grep -qxF "$sha  $p" "$TMPD/sums" || fail "$p does not match the pinned snapshot $sha"
  section 组件 | grep -F "\`LICENSES/$comp/\`" | grep -F "<$url>" | grep -F "$rev" | grep -F "$sha" >/dev/null ||
    fail "组件 $comp: no row with the pinned Git source and archive hash"
done
# The notices embedded in the office font layer come from the pinned craft-fonts snapshot.
for face in carlito caladea liberation-sans liberation-serif liberation-mono; do
  tar -xOf "$B/apps/fonts-office.tar.gz" "usr/share/fonts/office/$face/OFL.txt" |
    cmp -s - "$B/LICENSES/craft-fonts/fonts/$face/OFL.txt" || fail "fonts-office.tar.gz: $face/OFL.txt differs from craft-fonts"
done

# Compare every office font, preserving its original bytes and its licence next to it.
font_source=$(rows git-src | awk -F '\t' '$1 == "craft-fonts" {print "upstream/" $1 "/" $2}')
members "$(at "$font_source")" | grep -E '^fonts/(carlito|caladea|liberation-(sans|serif|mono))/[^/]+[.]ttf$' | while read -r f; do
  tar -xOf "$B/apps/fonts-office.tar.gz" "usr/share/fonts/office/${f#fonts/}" > "$TMPD/font"
  licence "$(at "$font_source")" "$f" | cmp -s - "$TMPD/font" || fail "fonts-office.tar.gz: ${f#fonts/} differs from craft-fonts"
done
# Desktop entries, h5box SVG icons, office font aliases and patches of all seven desktop+CLI apps.
for app in wordcraft gridcraft deckcraft pdfcraft modeling cadcraft photocraft; do
  app_commit=$(rows cargo | awk -F '\t' -v a="$app" '$1 == a {print $2}')
  app_tc=$(tc "$S/h5box" "$app_commit")
  cmp -s "$app_tc/desktop/$app.desktop" "$B/apps/$app.desktop" ||
    fail "apps/$app.desktop is not $app_commit's"
  cmp -s "$app_tc/desktop/$app.svg" "$B/apps/$app.svg" ||
    fail "apps/$app.svg is not $app_commit's"
  if [ "$app" = wordcraft ]; then
    tar -xOf "$B/apps/fonts-office.tar.gz" etc/fonts/conf.d/65-office-fonts.conf |
      cmp -s - "$app_tc/fonts/65-office-fonts.conf" || fail "fonts-office.tar.gz: aliases are not $app_commit's"
  fi
  for p in "$app_tc"/rust/patches/*; do
    case ${p##*/} in *.patch) cmp -s "$p" "$S/patches/${p##*/}" || fail "patches/${p##*/} is not $app_commit's" ;; esac
  done
done
# components.tsv names no licence of the upstream app icons: all six apps below embed h5box's window icon, none of those
# (modeling has no *-256.png; its upstream icons are removed by CRAFT_REMOVE_FILES and checked by modeling-icons.test.ts).
for app in wordcraft gridcraft deckcraft pdfcraft cadcraft photocraft; do
  app_commit=$(rows cargo | awk -F '\t' -v a="$app" '$1 == a {print $2}')
  app_tc=$(tc "$S/h5box" "$app_commit")
  p=$(rows git-src | awk -F '\t' -v c="$app" '$1 == c {print "upstream/" $1 "/" $2}')
  a=$(at "$p")
  if [ ! -f "$a" ]; then
    fail "apps/$app.wasm: cannot check upstream icons ($p is not there)"
    continue
  fi
  mkdir -p "$TMPD/$app-icons"
  tar -xf "$a" -C "$TMPD/$app-icons" --strip-components=3 "$(top "$a")/assets/app-icon"
  python3 "$here/check-upstream-icons.py" "$B/apps/$app.wasm" "$TMPD/$app-icons" --expect "$app_tc/desktop/$app-256.png" >/dev/null ||
    fail "apps/$app.wasm: holds an upstream app icon or not $app-256.png (check-upstream-icons.py)"
done
# The desktop entries and icons are what tools/toolchain/desktop.mjs puts next to the programs apps/ has, byte for byte.
mkdir "$TMPD/desktop"
for w in "$B"/apps/*.wasm; do : > "$TMPD/desktop/${w##*/}"; done
node "$here/../toolchain/desktop.mjs" "$TMPD/desktop" > /dev/null
for f in foot.desktop foot.svg foot.png wordcraft.desktop wordcraft.svg gridcraft.desktop gridcraft.svg deckcraft.desktop deckcraft.svg pdfcraft.desktop pdfcraft.svg modeling.desktop modeling.svg cadcraft.desktop cadcraft.svg photocraft.desktop photocraft.svg; do
  [ -f "$TMPD/desktop/$f" ] || fail "desktop.mjs puts no $f (is its program in apps/?)"
done
for f in "$TMPD"/desktop/*; do
  case $f in *.wasm) continue ;; esac
  cmp -s "$f" "$B/apps/${f##*/}" || fail "apps/${f##*/} is not what tools/toolchain/desktop.mjs puts there"
done

# --- the crates of the Rust code -----------------------------------------------------------------------------
rustlocks "$S/h5box" "$TMPD/sources.tsv" "$S" > "$TMPD/rustlocks"
: > "$TMPD/git-crates.tsv"
while IFS="$tab" read -r r lockfile; do
  case $lockfile in "$S"/*) [ -e "$lockfile" ] || [ ! -e "$A/${lockfile#"$S/"}" ] || lockfile=$A/${lockfile#"$S/"} ;; esac
  [ -f "$lockfile" ] || { fail "Cargo.lock source for $r (${lockfile#"$S/"}) is not there"; continue; }
  [ -f "$S/rust/$r.crates.txt" ] || { fail "rust/$r.crates.txt is not there"; continue; }
  lock "$lockfile" > "$TMPD/lock"
  rustdeps "$S/rust/$r.crates.txt" "$TMPD/lock" > "$TMPD/deps" || { fail "rust/$r.crates.txt disagrees with Cargo.lock"; continue; }
  [ -s "$TMPD/deps" ] || { fail "rust/$r.crates.txt is empty"; continue; }
  n=0 g=0
  while IFS="$tab" read -r c v l source sum; do
    case $source in
    -) continue ;;
    git+*)
      p=$(git_archive "$source")
      [ -f "$(at "$p")" ] || { fail "$c $v: no source archive for $source"; continue; }
      comp=${p%/*}
      printf '%s\t%s\t%s\t%s\t%s\t%s\tLICENSES/%s/\n' "$c" "$v" "$l" "$r" "$source" "$p" "${comp#upstream/}" >> "$TMPD/git-crates.tsv"
      g=$((g + 1))
      continue ;;
    registry+*) ;;
    *) fail "unsupported Cargo.lock source $source"; continue ;;
    esac
    n=$((n + 1))
    p="rust/crates/$c-$v.crate"
    echo "$p" >> "$TMPD/added"
    a=$(at "$p")
    [ -f "$a" ] && [ "$(sha256sum < "$a" | cut -c1-64)" = "$sum" ] ||
      { fail "$p is not there or not $sum"; continue; }
    a_lic="$B/LICENSES/rust-crates/$c-$v"
    [ -n "$(ls -A "$a_lic" 2>/dev/null)" ] || fail "LICENSES/rust-crates/$c-$v/ is not there or empty"
    for x in $(crate_members "$a" "$c" "$v"); do
      licence "$a" "$x" | cmp -s - "$a_lic/$x" || fail "LICENSES/rust-crates/$c-$v/$x differs from $p"
    done
    grep -qF "$c$tab$v$tab$sum$tab" "$S/rust/crates/crates.tsv" || fail "rust/crates/crates.tsv has no row of $c $v"
    awk -F '\t' -v c="$c" -v v="$v" -v r="$r" '$1 == c && $2 == v && index("," $4 ",", "," r ",")' "$B/LICENSES/rust-crates/crates.tsv" | grep -q . ||
      fail "LICENSES/rust-crates/crates.tsv has no row of $c $v linked into $r"
  done < "$TMPD/deps"
  echo "$r: $n crates from crates.io, $g from Git, of $(wc -l < "$TMPD/deps") in rust/$r.crates.txt"
done < "$TMPD/rustlocks"
LC_ALL=C sort -u "$TMPD/git-crates.tsv" > "$TMPD/git-crates.sorted"
grep -v '^#' "$S/rust/git-crates.tsv" | cmp -s - "$TMPD/git-crates.sorted" ||
  fail "rust/git-crates.tsv differs from the Git dependencies in Cargo.lock"
cmp -s "$B/LICENSES/rust-crates/git-crates.tsv" "$S/rust/git-crates.tsv" ||
  fail "LICENSES/rust-crates/git-crates.tsv differs from the source attachment"
# A crate without licence files has those its crate-licence lines name, with their sha256, and its row lists them.
rows crate-licence | while IFS="$tab" read -r c v x u h; do
  [ "$(sha256sum < "$B/LICENSES/rust-crates/$c-$v/$x" 2>/dev/null | cut -c1-64)" = "$h" ] ||
    fail "LICENSES/rust-crates/$c-$v/$x is not there or not $h ($u)"
  awk -F '\t' -v c="$c" -v v="$v" -v x="$x" '$1 == c && $2 == v && index(" " $5 " ", " " x " ")' "$B/LICENSES/rust-crates/crates.tsv" | grep -q . ||
    fail "LICENSES/rust-crates/crates.tsv does not list $x for $c $v"
done
# Neither crates.tsv, omit crates, rust/*.crates.txt, rust/crates/*.crate nor LICENSES/rust-crates/*/ may keep
# programs or crates absent from the current release.
rustprogs "$TMPD/sources.tsv" > "$TMPD/rustprogs"
{ grep -v '^#' "$B/LICENSES/rust-crates/crates.tsv" | cut -f4; cut -f4 "$S/rust/crates/crates.tsv"; } | tr ',' '\n' | LC_ALL=C sort -u |
  LC_ALL=C comm -23 - "$TMPD/rustprogs" | while read -r p; do fail "crates.tsv lists $p, which is no current Rust program"; done
rows omit | awk -F '\t' '$1 == "crates" { print $2 }' | LC_ALL=C sort -u |
  LC_ALL=C comm -23 - "$TMPD/rustprogs" | while read -r p; do fail "components.tsv omits crates of $p, which is no current Rust program"; done
sed '/^std$/d; s/^ripgrep$/rg/' "$TMPD/rustprogs" | LC_ALL=C sort -u > "$TMPD/rustlists"
(cd "$S/rust" && find . -maxdepth 1 -name '*.crates.txt' | sed 's|^\./||; s|\.crates\.txt$||' | LC_ALL=C sort) |
  LC_ALL=C comm -23 - "$TMPD/rustlists" | while read -r p; do fail "rust/$p.crates.txt belongs to no current Rust program"; done
awk -F '\t' '!/^#/ { print $1 "-" $2 }' "$B/LICENSES/rust-crates/crates.tsv" | LC_ALL=C sort -u > "$TMPD/crates-bin"
awk -F '\t' '{ print $1 "-" $2 }' "$S/rust/crates/crates.tsv" | LC_ALL=C sort -u > "$TMPD/crates-src"
cmp -s "$TMPD/crates-bin" "$TMPD/crates-src" || fail "LICENSES/rust-crates/crates.tsv and rust/crates/crates.tsv list different crates"
(cd "$S/rust/crates" && find . -maxdepth 1 -name '*.crate' | sed 's|^\./||; s|\.crate$||' | LC_ALL=C sort) |
  LC_ALL=C comm -23 - "$TMPD/crates-src" | while read -r nv; do fail "rust/crates/$nv.crate has no row in rust/crates/crates.tsv"; done
(cd "$B/LICENSES/rust-crates" && find . -mindepth 1 -maxdepth 1 -type d | sed 's|^\./||' | LC_ALL=C sort) |
  LC_ALL=C comm -23 - "$TMPD/crates-bin" | while read -r nv; do fail "LICENSES/rust-crates/$nv/ has no row in LICENSES/rust-crates/crates.tsv"; done

# --- what components.tsv's omit lines leave out of the source attachment (archive/ has it) ---------------------
(cd "$A" && sha256sum -c --quiet SHA256SUMS) || fail "archive/SHA256SUMS: a sha256 that is not its file's"
omitted "$B/LICENSES/rust-crates/crates.tsv" "$A" > "$TMPD/omitted" || fail "archive/ lacks a directory that an omit line names"
rows part | awk -F '\t' '{ print "upstream/" $1 "/" $2 }' >> "$TMPD/omitted"
[ "$(cut -c67- "$A/SHA256SUMS" | LC_ALL=C sort)" = "$(LC_ALL=C sort "$TMPD/omitted")" ] ||
  fail "archive/SHA256SUMS does not list exactly what the omit lines name"
# An omitted component: not in the source attachment; its row of 组件 gives its url, version and the sha256 of each
# of its files (signatures aside); LICENSES/<component>/ is there.
rows omit | awk -F '\t' '$1 == "upstream" { print $2 }' | while read -r c; do
  [ ! -e "$S/upstream/$c" ] || fail "upstream/$c/ is omitted, but the source attachment has it"
  section 组件 | awk -F '|' -v l="\`LICENSES/$c/\`" 'index($(NF - 1), l)' > "$TMPD/row"
  [ "$(wc -l < "$TMPD/row")" -ge 1 ] || { fail "upstream/$c/ is omitted, and 组件 has no row with LICENSES/$c/"; continue; }
  grep -q '<https\{0,1\}://' "$TMPD/row" || fail "组件 $c: no url"
  awk -F '|' '{ v = $3; gsub(/ /, "", v); if (v == "" || v == "—") exit 1 }' "$TMPD/row" || fail "组件 $c: no version"
  ! grep -q "\`upstream/$c/" "$TMPD/row" || fail "组件 $c: names upstream/$c/, which is omitted"
  grep "  upstream/$c/" "$A/SHA256SUMS" | grep -v -e '\.asc$' -e '\.sig$' | while read -r h f; do
    grep -q "$h" "$TMPD/row" || fail "组件 $c: does not give the sha256 of $f ($h)"
  done
  [ -n "$(ls -A "$B/LICENSES/$c" 2>/dev/null)" ] || fail "LICENSES/$c/ is not there or empty"
done
# An omitted crate: not in the source attachment; rust/crates/crates.tsv gives its sha256 (archive/'s), LICENSES/ its
# licence files; its licence expression is of permissive identifiers only (lib.sh: spdx).
sed -n 's|^rust/crates/\(.*\)\.crate$|\1|p' "$TMPD/omitted" | while read -r nv; do
  [ ! -e "$S/rust/crates/$nv.crate" ] || fail "rust/crates/$nv.crate is omitted, but the source attachment has it"
  h=$(sha256sum < "$A/rust/crates/$nv.crate" 2>/dev/null | cut -c1-64)
  awk -F '\t' -v k="$nv" -v h="$h" '$1 "-" $2 == k && $3 == h' "$S/rust/crates/crates.tsv" | grep -q . ||
    fail "rust/crates/crates.tsv has no row of $nv with $h"
  [ -n "$(ls -A "$B/LICENSES/rust-crates/$nv" 2>/dev/null)" ] || fail "LICENSES/rust-crates/$nv/ is not there or empty"
  l=$(awk -F '\t' -v k="$nv" '$1 "-" $2 == k { print $3 }' "$B/LICENSES/rust-crates/crates.tsv")
  [ "$(spdx "$l")" = 1 ] || fail "rust/crates/$nv.crate is omitted, but its licence is $l"
done
# Nothing goes missing: each file of the previous release's source attachment (but patches/ and what stage.sh makes
# anew or drops by name, work/skip.list) and of its archive/, and each source this release adds (up lines, the wheels' sources, the crates)
# is in the source attachment or in archive/.
{
  (cd "$PREV/h5box-apps-$P-source" && find . \( -type f -o -type l \) ! -path './patches/*') | grep -v -x -F -f "$R/work/skip.list" | sed 's|^\./||'
  [ ! -f "$PREV/../archive/SHA256SUMS" ] || cut -c67- "$PREV/../archive/SHA256SUMS" | sed 's|^|./|' | grep -v -x -F -f "$R/work/skip.list" | sed 's|^\./||'
  { program_srcs; rows part; } | awk -F '\t' '{ print "upstream/" $1 "/" $2 }'
  awk -F '\t' '$7 != "-" { n = split($5, u, "/"); print "upstream/" $7 "/" u[n] }' "$TMPD/sources.tsv"
  cat "$TMPD/added"
} | LC_ALL=C sort -u > "$TMPD/expected"
cut -c67- "$TMPD/sums" | LC_ALL=C sort -u | LC_ALL=C comm -23 "$TMPD/expected" - > "$TMPD/lost"
while read -r f; do fail "$f is neither in the source attachment nor in archive/"; done < "$TMPD/lost"
echo "source: $(wc -l < "$TMPD/expected") files of $P's and of this release's inputs, $(wc -l < "$TMPD/omitted") of them in archive/"
# Two layers, as far as THIRD-PARTY.md's two tables tell (a component is the first word of its name; "按 <licence> 用"
# in 组件, or after a component's name in 文件, is the one used). GPL (LGPL, AGPL): the whole program and what is
# linked into it, so an omitted component goes into no file whose row of 文件 gives a GPL licence or names a component
# used under one. MPL, AFL and the like: the covered module itself, so an omitted component is under none of these
# (nor GPL), and may go into a file with one. A component of such a row that 组件 has no row of is printed, unchecked;
# so are the crates (by licence above).
gpl='GPL'
weak='MPL|AFL|Academic Free|EPL-|CDDL|EUPL'
section 组件 | awk -F '|' '{ n = $2; sub(/^ +/, "", n); sub(/[ （].*/, "", n); l = $4; if (match(l, /按 [^ ）]+ 用/)) l = substr(l, RSTART, RLENGTH); print n "\t" l }' > "$TMPD/lic"
section 文件 | awk -F '|' '{ print $4 "\t" $5 }' > "$TMPD/files"
rows omit | awk -F '\t' '$1 == "upstream" && NF == 2 { print $2 }' | while read -r c; do
  n=$(section 组件 | awk -F '|' -v l="\`LICENSES/$c/\`" 'index($(NF - 1), l) { n = $2; sub(/^ +/, "", n); sub(/[ （].*/, "", n); print n; exit }')
  awk -F '\t' -v n="$n" -v gpl="$gpl" -v weak="$weak" 'NR == FNR { lic[$1] = lic[$1] " " $2; next }
    FNR == 1 && (lic[n] ~ gpl || lic[n] ~ weak) { printf "FAIL %s is omitted, but its own licence is%s\n", n, lic[n] }
    { k = split($1, t, /, /); hit = 0
      for (i = 1; i <= k; i++) {
        x = t[i]; u[i] = ""; if (match(x, /按 [^ ）]+ 用/)) u[i] = substr(x, RSTART, RLENGTH)
        sub(/^ +/, "", x); sub(/[ （].*/, "", x); w[i] = x; if (x == n) hit = 1
      }
      if (!hit) next; found = 1
      l = $2; if (match(l, /按 [^ ）]+ 用/)) l = substr(l, RSTART, RLENGTH)
      if (l ~ gpl) printf "FAIL %s goes into a file whose licence is%s\n", n, l
      for (i = 1; i <= k; i++) if (u[i] != "") { if (u[i] ~ gpl) printf "FAIL %s goes into a file with %s: %s\n", n, w[i], u[i] }
        else if (!(w[i] in lic)) printf "unchecked: %s, with %s\n", w[i], n
        else if (lic[w[i]] ~ gpl) printf "FAIL %s goes into a file with %s:%s\n", n, w[i], lic[w[i]] }
    END { if (!found) printf "FAIL %s (upstream/%s/) is in no row of 文件\n", n, c }' c="$c" "$TMPD/lic" "$TMPD/files"
done | sort -u | tee "$TMPD/copyleft" | grep -v '^FAIL' || true
grep '^FAIL' "$TMPD/copyleft" | while read -r x m; do fail "$m"; done
# An omit line with a licence note: the note is in LICENSES/<component>/, and no file of apps/ (nor a member of its
# tarballs and wheels) is a header of the kernel's UAPI directories (linux/, asm/, asm-generic/): only what they
# define is compiled into the programs.
rows omit | awk -F '\t' '$1 == "upstream" && NF == 3 { print $2 "\t" $3 }' | while IFS="$tab" read -r c note; do
  [ -s "$B/LICENSES/$c/$note" ] || fail "LICENSES/$c/$note is not there or empty"
  (cd "$B/apps" && { find . -type f | sed 's|^\./||'
    find . -name '*.tar.gz' -o -name '*.tgz' | while read -r a; do tar -tzf "$a"; done
    find . -name '*.whl' | while read -r a; do unzip -Z1 "$a"; done; }) > "$TMPD/members"
  grep -E '(^|/)(linux|asm|asm-generic)/[^/]*\.h$' "$TMPD/members" > "$TMPD/uapi" || true
  [ ! -s "$TMPD/uapi" ] || fail "upstream/$c/ is omitted on $note, but the package holds $(head -n 1 "$TMPD/uapi")"
  echo "$c: omitted on LICENSES/$c/$note; $(wc -l < "$TMPD/members") files and members of apps/, no UAPI header among them"
done
# A part line's directory, packed again from the package in archive/, is the source attachment's; its licence files
# are LICENSES/<component>/'s; 组件 gives the package's url and sha256.
rows part | while IFS="$tab" read -r comp file h dir u f out; do
  [ "$(sha256sum < "$A/upstream/$comp/$file" 2>/dev/null | cut -c1-64)" = "$h" ] || { fail "archive/upstream/$comp/$file is not there or not $h"; continue; }
  p=upstream/$comp/$(partname "$file" "$dir" "$out")
  [ -f "$S/$p" ] || { fail "$p is not there"; continue; }
  part "$A/upstream/$comp/$file" "$dir" "$TMPD/${p##*/}"
  if cmp -s "$TMPD/${p##*/}" "$S/$p"; then echo "ok $p: $dir of $file, packed again"; else fail "$p is not $dir of $file packed again"; fi
  for m in $f; do licence "$S/$p" "$m" | cmp -s - "$B/LICENSES/$comp/$m" || fail "LICENSES/$comp/$m is not $m of $p"; done
  section 组件 | grep -F "<$u>" | grep -q "$h" || fail "组件 gives no row with $u and $h"
done

# Each source that a row of THIRD-PARTY.md's 组件 gives with its sha256 is in the source attachment with it,
# and every patch name or glob in 组件's patch column matches a file in patches/.
section 组件 | grep -o '`upstream/[^`]*`<br>`[0-9a-f]\{64\}`' | tr -d '`' | sed 's|<br>| |' | while read -r p h; do
  grep -qxF "$h  $p" "$S/SHA256SUMS" || fail "THIRD-PARTY.md gives $p $h, which the source attachment does not have"
done
section 组件 | awk -F '|' '{ print $7 }' | grep -Eo '[A-Za-z0-9_.*-]+\.patch' | LC_ALL=C sort -u | while read -r p; do
  found=0
  for m in "$S/patches"/$p; do [ -f "$m" ] && found=1 && break; done
  [ "$found" = 1 ] || fail "THIRD-PARTY.md names patches/$p, which the source attachment lacks"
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
# ...and h5box/ has nothing else: an archive there is named by a document, is the toolchain (or tree) of a commit of
# 构建记录, or is the toolchain of a commit that components.tsv reads.
{ cat "$B/THIRD-PARTY.md" "$B/README.md" "$S/README.md" | grep -o 'h5box/[A-Za-z0-9_.-]*\.tar\.gz' | sed 's|^h5box/||'
  cut -f2 "$TMPD/builds" | while read -r c; do echo "toolchain-$c.tar.gz"; echo "h5box-$c.tar.gz"; done
  for c in $(commits) $(sed -n 's/^PATCHES_COMMIT=//p' "$here/stage.sh"); do echo "toolchain-$c.tar.gz"; done
} | LC_ALL=C sort -u > "$TMPD/h5box-named"
(cd "$S/h5box" && ls) | LC_ALL=C sort | LC_ALL=C comm -23 - "$TMPD/h5box-named" | while read -r f; do
  fail "h5box/$f: no document names it, and no build of this package was made with it"
done

n=$(wc -l < "$fails")
rm -rf "$T"
[ "$n" -eq 0 ] || { echo "CHECK-FAILED: $n problems"; exit 1; }
echo CHECK-DONE
