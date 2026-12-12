#!/bin/sh
# stage.sh <version>: lays out the two attachments of h5box <version> under $RELEASE_OUT/stage, from the previous
# release's ($RELEASE_PREV, read only), the program package $RELEASE_APPS and the inputs $RELEASE_INPUTS
# (release.sh says what each variable is):
#   h5box-apps-<v>/         apps/ (the package's, node.jsexe and node-amaro.js the regression's), LICENSES/,
#                           THIRD-PARTY.md, README.md
#   h5box-apps-<v>-source/  upstream/<component>/, h5box/, patches/, rust/, README.md
# What the previous release has unchanged is a hard link (to the file its stage/ links to), never a copy, and
# nothing here writes to it, nor to a path that is such a link: permissions are left to tar (finalize.sh). Added:
# the package's files that differ from the previous one's; what components.tsv names (the wheels' sources from
# their recipes, the programs' new sources, the toolchains of the commits it names) with the licence files it
# lists; the crates that the Rust code links, with theirs; what this script names. The documents are
# THIRD-PARTY.md.in, README-bin.md.in and README-src.md.in next to this script, with the version, the numbers of
# files and the wheels' rows filled in. It writes work/apps.sha256 and work/source.sha256; check.sh checks the
# attachments. Light: links, small copies, sha256sum.
#
# As it is, it stages the release after 0.10.0 on 0.10.0 (its stage/, and the archive/ next to it), with the package
# apps-sc3r-office.tgz (0.10.0's) and node.jsexe, node-amaro.js of NODE_COMMIT's regression. The version number is the
# argument.
set -eu
[ $# -eq 1 ] || { echo "usage: stage.sh <version>" >&2; exit 2; }
V=$1
case $V in '' | *[!0-9A-Za-z.-]*) echo "bad version: $V" >&2; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd)
: "${RELEASE_OUT:?the directory to make the release in}" "${RELEASE_PREV:?the stage/ of the previous release}"
: "${RELEASE_APPS:?the program package (.tgz)}" "${RELEASE_INPUTS:?node/, h5box-src/, dl/ and wheels/}"
mkdir -p "$RELEASE_OUT"
R=$(cd "$RELEASE_OUT" && pwd)
PREV=$(cd "$RELEASE_PREV" && pwd)
IN=$(cd "$RELEASE_INPUTS" && pwd)
APPS=$(cd "$(dirname "$RELEASE_APPS")" && pwd)/$(basename "$RELEASE_APPS")
P=${RELEASE_PREV_VERSION:-0.10.0}
OLD_BIN=$PREV/h5box-apps-$P
OLD_SRC=$PREV/h5box-apps-$P-source
OLD_ARC=$(cd "$PREV/.." && pwd)/archive
W=$R/work
BIN=$R/stage/h5box-apps-$V
SRC=$R/stage/h5box-apps-$V-source
H=$IN/h5box-src
# The tree node.jsexe was built from (the whole repository, h5box-src/h5box-<commit>.tar.gz), and its sha256: those of
# the release regression's of this tree, whose package is RELEASE_APPS. Set again when a later commit changes what
# tools/nodejs/build.mjs reads (src/nodejs, the lock file, the build script) and the regression is run on that one.
# 918b68691ce33ff559a6c5149609e41828e142e2 is main with v0.11's first batch: CHANNEL_PROTOCOL 2, so the first line is
# //h5box:jsexe 2 (lib.sh: jsexe), and 70b7e694 the last commit changing what the build reads. NODE_SHA256 is the
# node.jsexe that scripts/regress-docker.ts built from that tree and its full regression ran with (program package
# apps-sc3r-office.tgz, cache key 5d275560f3092d8d).
NODE_COMMIT=918b68691ce33ff559a6c5149609e41828e142e2
NODE_SHA256=cf55fc2fd38a0c1d10e5fd0ad0af7a792610b35cb99eb6d7aafc4cfa5b2be3c5
# patches/ of the source attachment: this commit's tools/toolchain/patches, rust/patches and wheels/*.patch.
PATCHES_COMMIT=3e957b7
tab=$(printf '\t')
# what packs the attachments, as README-src.md.in says
PACK_TOOLS="$(tar --version | head -n 1) 与 $(xz --version | head -n 1)"
mkdir -p "$W"
cd "$W"
rm -rf "$R/stage" tmp && mkdir -p "$BIN/apps" "$SRC" tmp/apps
TMPD=$W/tmp
. "$here/lib.sh"
WORDCRAFT_COMMIT=$(rows cargo | awk -F '\t' '$1 == "wordcraft" {print $2}')
GRIDCRAFT_COMMIT=$(rows cargo | awk -F '\t' '$1 == "gridcraft" {print $2}')
DECKCRAFT_COMMIT=$(rows cargo | awk -F '\t' '$1 == "deckcraft" {print $2}')
PDFCRAFT_COMMIT=$(rows cargo | awk -F '\t' '$1 == "pdfcraft" {print $2}')
MODELING_COMMIT=$(rows cargo | awk -F '\t' '$1 == "modeling" {print $2}')
CADCRAFT_COMMIT=$(rows cargo | awk -F '\t' '$1 == "cadcraft" {print $2}')
PHOTOCRAFT_COMMIT=$(rows cargo | awk -F '\t' '$1 == "photocraft" {print $2}')

# --- binary: apps/ ---------------------------------------------------------------------------------
tar -xzf "$APPS" -C tmp/apps
(cd tmp/apps && find . -type f | sed 's|^\./||' | LC_ALL=C sort) | while read -r f; do
  mkdir -p "$(dirname "$BIN/apps/$f")"
  if cmp -s "tmp/apps/$f" "$OLD_BIN/apps/$f"; then ln "$OLD_BIN/apps/$f" "$BIN/apps/$f"; else mv "tmp/apps/$f" "$BIN/apps/$f"; echo "apps/$f: from ${APPS##*/}, not in $P's"; fi
done
# node.jsexe, node-amaro.js and npm.tar.gz are not taken from the package: the regression builds them from the tree
# (tools/nodejs/build.mjs). node/ has those that the regression of NODE_COMMIT's tree built and ran
# (scripts/regress-docker.ts keeps them in its cache); NODE_SHA256 is that node.jsexe's.
[ "$(sha256sum < "$IN/node/node.jsexe" | cut -c1-64)" = "$NODE_SHA256" ] || { echo "node/node.jsexe is not $NODE_SHA256" >&2; exit 1; }
m=$(jsexe "$IN/node/node.jsexe") || { echo "node/node.jsexe $m" >&2; exit 1; }
[ -f "$IN/node/node-amaro.js" ] || { echo "node/ has no node-amaro.js" >&2; exit 1; }
for f in node.jsexe node-amaro.js; do
  rm -f "$BIN/apps/$f"
  cp -p "$IN/node/$f" "$BIN/apps/$f"
done
cmp -s "$IN/node/npm.tar.gz" "$BIN/apps/npm.tar.gz" || { echo "node/npm.tar.gz differs from the package's" >&2; exit 1; }
echo "apps/node.jsexe, node-amaro.js: built from $NODE_COMMIT's tree (the regression's), not $P's; npm.tar.gz the same as the package's"
(cd "$BIN/apps" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum) > apps.sha256
nfiles=$(wc -l < apps.sha256)

# --- what components.tsv names: the wheels and their sources ----------------------------------------
sources "$H" > sources.tsv
# wheels.tsv: recipe, commit, version, kind, the wheel's file name, what else is linked in.
rows wheel | while IFS="$tab" read -r r c x; do
  v=$(awk -F '\t' -v r="$r" '$1 == r { print $3; exit }' sources.tsv)
  k=$(awk -F '\t' -v r="$r" '$1 == r { print $4; exit }' sources.tsv)
  set -- "$BIN/apps/wheels/$(echo "$r" | tr - _)-$v-"*.whl
  [ $# -eq 1 ] && [ -f "$1" ] || { echo "apps/wheels/ has no wheel of $r $v" >&2; exit 1; }
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$r" "$c" "$v" "$k" "${1##*/}" "$x"
done > wheels.tsv
nwheels=$(wc -l < wheels.tsv)
[ "$nwheels" -eq "$(find "$BIN/apps/wheels" -name '*.whl' | wc -l)" ] || { echo "apps/wheels/ has wheels that components.tsv does not name" >&2; exit 1; }

# --- source: the previous release's, linked, but for patches/, what is made anew and h5box/ ----------------
# h5box/ is made anew below (what the documents name); a part line's package goes to archive/ (from dl/).
{ printf '%s\n' ./README.md ./SHA256SUMS ./rust/crates/crates.tsv ./rust/git-crates.tsv
  (cd "$OLD_SRC" && find ./h5box \( -type f -o -type l \))
  rows part | awk -F '\t' '{ print "./upstream/" $1 "/" $2 }'
} > skip.list
(cd "$OLD_SRC" && find . \( -type f -o -type l \) ! -path './patches/*') | grep -v -x -F -f skip.list | LC_ALL=C sort |
  while read -r p; do
    mkdir -p "$SRC/${p%/*}"
    ln "$(readlink -f "$OLD_SRC/$p")" "$SRC/$p"
  done
# What the previous release left out of its source attachment (its archive/, next to its stage/) is the previous
# source too: linked in the same way, so that the omit lines below move it to this release's archive/ again. The
# packages of part lines stay out: archive/ below gets them from dl/.
if [ -f "$OLD_ARC/SHA256SUMS" ]; then
  rows part | awk -F '\t' '{ print "upstream/" $1 "/" $2 }' > part.list
  cut -c67- "$OLD_ARC/SHA256SUMS" | grep -v -x -F -f part.list | while read -r p; do
    [ ! -e "$SRC/$p" ] || { echo "$p is both in $P's source attachment and in its archive/" >&2; exit 1; }
    mkdir -p "$SRC/${p%/*}"
    ln "$(readlink -f "$OLD_ARC/$p")" "$SRC/$p"
  done
fi
cp -al "$OLD_BIN/LICENSES" "$BIN/LICENSES"
rm -f "$BIN/LICENSES/rust-crates/crates.tsv" "$BIN/LICENSES/rust-crates/git-crates.tsv"

# The wheels' sources but the build tools, each with its licence files; what the previous release has is its own.
# A component's licence files are its first source's; check.sh fails when another version's differ. new.tsv:
# component, file, sha256, url, name, licence, recipe of each that THIRD-PARTY.md.in gives no row with its sha256
# (zlib and libwebp have one); for the documents.
awk -F '\t' '$7 != "-" && !seen[$5]++' sources.tsv | while IFS="$tab" read -r r c v k u h comp n l f; do
  file=${u##*/}
  if [ ! -e "$SRC/upstream/$comp/$file" ]; then
    mkdir -p "$SRC/upstream/$comp"
    ln "$IN/dl/$file" "$SRC/upstream/$comp/$file"
    echo "upstream/$comp/$file: new" >&2
  fi
  if [ ! -e "$BIN/LICENSES/$comp" ]; then
    licfiles "$SRC/upstream/$comp/$file" "$f" | while read -r m; do
      to=$BIN/LICENSES/$comp/$(licpath "$m" "$file")
      mkdir -p "$(dirname "$to")"
      licence "$SRC/upstream/$comp/$file" "$m" > "$to"
    done
    echo "LICENSES/$comp/: new" >&2
  fi
  grep -qF "$h" "$here/THIRD-PARTY.md.in" ||
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$comp" "$file" "$h" "$u" "$n" "$l" "$r"
done > new.tsv
# The programs' sources that the previous release lacks (components.tsv's up lines; the pin lines check them),
# with their licence files. A licence file already there is a link to the previous release's: left as it is.
program_srcs | while IFS="$tab" read -r comp file f; do
  if [ ! -e "$SRC/upstream/$comp/$file" ]; then
    mkdir -p "$SRC/upstream/$comp"
    ln "$IN/dl/$file" "$SRC/upstream/$comp/$file"
    echo "upstream/$comp/$file: new" >&2
  fi
  [ "$f" = - ] && continue
  licfiles "$SRC/upstream/$comp/$file" "$f" | while read -r m; do
    to=$BIN/LICENSES/$comp/$(licpath "$m" "$file")
    [ ! -e "$to" ] || continue
    mkdir -p "$(dirname "$to")"
    licence "$SRC/upstream/$comp/$file" "$m" > "$to"
  done
done
# The Rust clipboard clients embed protocol bindings with notices separate from the crates' top-level licences.
cp --remove-destination "$here/../../LICENSES/wayland-protocols.txt" "$BIN/LICENSES/wl-clipboard-rs/"
# Some paths of an upstream package (components.tsv's part lines); the package goes to archive/ below.
rows part | while IFS="$tab" read -r comp file h dir u f out; do
  [ "$(sha256sum < "$IN/dl/$file" | cut -c1-64)" = "$h" ] || { echo "dl/$file is not $h ($u)" >&2; exit 1; }
  mkdir -p "$SRC/upstream/$comp"
  part "$IN/dl/$file" "$dir" "$SRC/upstream/$comp/$(partname "$file" "$dir" "$out")"
  echo "upstream/$comp/$(partname "$file" "$dir" "$out"): $dir of $file" >&2
  for m in $f; do
    to=$BIN/LICENSES/$comp/$m
    [ -e "$to" ] || { mkdir -p "$(dirname "$to")" && licence "$IN/dl/$file" "$m" > "$to"; }
  done
done
mkdir "$SRC/patches"
t=$(tc "$H" "$PATCHES_COMMIT")
for p in "$t"/patches/*.patch "$t"/rust/patches/*.patch "$t"/wheels/*.patch; do
  if cmp -s "$p" "$OLD_SRC/patches/${p##*/}"; then ln "$(readlink -f "$OLD_SRC/patches/${p##*/}")" "$SRC/patches/"; else cp "$p" "$SRC/patches/"; fi
done

# --- the crates of the Rust code (as rg's and fd's: rust/crates/, crates.tsv twice) -------------------
# The registry packages keep the usual .crate, checksum and licence rows. Git packages name their exact pinned source
# and its licence directory separately: a crates.io crate and a Git fork can have the same name and version.
: > crates-new.tsv
: > git-crates.tsv
rustlocks "$H" sources.tsv "$SRC" > rustlocks.tsv
while IFS="$tab" read -r r lockfile; do
  if [ -e "$SRC/rust/$r.crates.txt" ]; then
    cmp -s "$IN/wheels/$r.crates.txt" "$SRC/rust/$r.crates.txt" || { echo "wheels/$r.crates.txt differs from $P's" >&2; exit 1; }
  else
    cp "$IN/wheels/$r.crates.txt" "$SRC/rust/$r.crates.txt"
  fi
  lock "$lockfile" > "$TMPD/lock"
  rustdeps "$SRC/rust/$r.crates.txt" "$TMPD/lock" > "$TMPD/deps"
  [ -s "$TMPD/deps" ] || { echo "rust/$r.crates.txt is empty" >&2; exit 1; }
  while IFS="$tab" read -r n v lic source sum; do
    case $source in
    -) continue ;; # Workspace crates share the app's source package and licence.
    git+*)
      p=$(git_archive "$source")
      [ -f "$SRC/$p" ] || { echo "$n $v: no source archive for $source" >&2; exit 1; }
      comp=${p%/*}
      printf '%s\t%s\t%s\t%s\t%s\t%s\tLICENSES/%s/\n' "$n" "$v" "$lic" "$r" "$source" "$p" "${comp#upstream/}" >> git-crates.tsv
      continue ;;
    registry+*) ;;
    *) echo "unsupported Cargo.lock source $source" >&2; exit 1 ;;
    esac
    a="$SRC/rust/crates/$n-$v.crate"
    [ -e "$a" ] || ln "$IN/dl/$n-$v.crate" "$a"
    members=$(crate_members "$a" "$n" "$v")
    named=$(named_licences "$n" "$v")
    files=$(printf '%s\n%s\n' "$members" "$named" | grep -v '^$' | LC_ALL=C sort -u | paste -sd ' ' -)
    [ -n "$files" ] || { echo "$n-$v.crate has no licence file" >&2; exit 1; }
    for x in $members; do
      to="$BIN/LICENSES/rust-crates/$n-$v/$x"
      [ -e "$to" ] || { mkdir -p "$(dirname "$to")"; licence "$a" "$x" > "$to"; }
    done
    if [ -n "$named" ]; then
      rows crate-licence | awk -F '\t' -v n="$n" -v v="$v" '$1 == n && $2 == v { print $3 "\t" $5 }' | while IFS="$tab" read -r x h; do
        to="$BIN/LICENSES/rust-crates/$n-$v/$x"
        [ "$(sha256sum < "$IN/dl/$n-$v/$x" | cut -c1-64)" = "$h" ] || { echo "dl/$n-$v/$x is not $h" >&2; exit 1; }
        [ -e "$to" ] || { mkdir -p "$(dirname "$to")"; cp "$IN/dl/$n-$v/$x" "$to"; }
      done
    fi
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$n" "$v" "$lic" "$r" "$files" "$sum" >> crates-new.tsv
  done < "$TMPD/deps"
done < rustlocks.tsv
{
  printf '# name\tversion\tlicence (Cargo.toml)\tused by\tCargo.lock source\tsource archive\tlicence files under\n'
  LC_ALL=C sort -u git-crates.tsv
} > "$SRC/rust/git-crates.tsv"
cp "$SRC/rust/git-crates.tsv" "$BIN/LICENSES/rust-crates/git-crates.tsv"
# Keep only current Rust programs (lib.sh: rustprogs) in column 4 of the previous release's crates.tsv before
# merging; rows left with no program are dropped.
rustprogs sources.tsv > rustprogs.list
keep_progs() { # <the column of what links it> <file of current program names>
  awk -F '\t' -v k="$1" 'BEGIN { OFS = FS } NR == FNR { keep[$0] = 1; next } {
      m = split($k, a, ","); out = ""
      for (i = 1; i <= m; i++) if (a[i] in keep) out = (out == "" ? a[i] : out "," a[i])
      if (out == "") next
      $k = out; print
    }' "$2" -
}
# Rows of the same crate are one, with what links it joined.
merge() { # <the column of what links it>
  awk -F '\t' -v k="$1" 'BEGIN { OFS = FS } {
      key = $1 FS $2
      if (!(key in row)) { row[key] = $0; next }
      m = split(row[key], a, FS); if (index("," a[k] ",", "," $k ",") == 0) a[k] = a[k] "," $k
      if (m == 5) {
        count = split($5, files, " ")
        for (i = 1; i <= count; i++) if (index(" " a[5] " ", " " files[i] " ") == 0) a[5] = a[5] " " files[i]
      }
      s = a[1]; for (i = 2; i <= m; i++) s = s OFS a[i]; row[key] = s
    } END { for (key in row) print row[key] }' | LC_ALL=C sort -t "$tab" -k1,1 -k2,2
}
{
  grep '^#' "$OLD_BIN/LICENSES/rust-crates/crates.tsv"
  { grep -v '^#' "$OLD_BIN/LICENSES/rust-crates/crates.tsv" | keep_progs 4 rustprogs.list; cut -f1-5 crates-new.tsv; } | merge 4
} > "$BIN/LICENSES/rust-crates/crates.tsv"
{ keep_progs 4 rustprogs.list < "$OLD_SRC/rust/crates/crates.tsv"; awk -F '\t' 'BEGIN { OFS = FS } { print $1, $2, $6, $4 }' crates-new.tsv; } | merge 4 > "$SRC/rust/crates/crates.tsv"
# Drop any crate archive or licence directory carried from the previous release whose crate is no longer linked.
awk -F '\t' '!/^#/ { print $1 "-" $2 }' "$BIN/LICENSES/rust-crates/crates.tsv" | LC_ALL=C sort -u > crates.list
(cd "$SRC/rust/crates" && find . -maxdepth 1 -name '*.crate' | sed 's|^\./||; s|\.crate$||' | LC_ALL=C sort) |
  LC_ALL=C comm -23 - crates.list | while read -r nv; do
    rm -f "$SRC/rust/crates/$nv.crate"
    echo "./rust/crates/$nv.crate" >> skip.list
  done
(cd "$BIN/LICENSES/rust-crates" && find . -mindepth 1 -maxdepth 1 -type d | sed 's|^\./||' | LC_ALL=C sort) |
  LC_ALL=C comm -23 - crates.list | while read -r nv; do
    rm -rf "$BIN/LICENSES/rust-crates/$nv"
  done

# --- what components.tsv's omit lines name: out of the source attachment, into archive/ (not released) ----------
# omitted.list: each file's path under the source attachment; archive/ has them at the same paths, and its SHA256SUMS.
rm -rf "$R/archive" && mkdir "$R/archive"
omitted "$BIN/LICENSES/rust-crates/crates.tsv" "$SRC" > omitted.list
LC_ALL=C sort -o omitted.list omitted.list
while read -r p; do
  [ -f "$SRC/$p" ] || { echo "components.tsv omits $p, which the source attachment does not have" >&2; exit 1; }
  mkdir -p "$R/archive/${p%/*}" && mv "$SRC/$p" "$R/archive/$p"
done < omitted.list
find "$SRC/upstream" -type d -empty -delete
rows part | while IFS="$tab" read -r comp file x; do
  mkdir -p "$R/archive/upstream/$comp" && ln "$IN/dl/$file" "$R/archive/upstream/$comp/$file" && echo "upstream/$comp/$file"
done >> omitted.list
LC_ALL=C sort -o omitted.list omitted.list
(cd "$R/archive" && xargs -d '\n' sha256sum < "$W/omitted.list") > "$R/archive/SHA256SUMS"
# OMITTED (the source attachment's README.md): what that is.
{
  printf -- '- `upstream/` 下的 %s 个组件：%s\n' "$(rows omit | awk -F '\t' '$1 == "upstream" && NF == 2' | wc -l)" "$(rows omit | awk -F '\t' '$1 == "upstream" && NF == 2 { printf "%s%s", s, $2; s = "、" }')"
  printf -- '- `rust/crates/` 里只由 %s 链接、许可宽松（`tools/release/lib.sh` 的 `spdx()`）的 %s 个 crate\n' "$(rows omit | awk -F '\t' '$1 == "crates" { printf "%s%s", s, $2; s = "、" }')" "$(grep -c '^rust/crates/' omitted.list)"
} > OMITTED.md

# --- documents: the wheels' rows ----------------------------------------------------------------------
# WHEEL_FILES (THIRD-PARTY.md, 文件), WHEEL_COMPONENTS (组件), WHEEL_SOURCES and WHEEL_TOOLS (the source
# attachment's README.md), from wheels.tsv, sources.tsv and new.tsv.
while IFS="$tab" read -r r c v k f x; do
  first=$(awk -F '\t' -v r="$r" '$1 == r && $7 != "-" { print; exit }' sources.tsv)
  name=$(echo "$first" | cut -f8)
  lic=$(echo "$first" | cut -f9)
  case $k in
  pure)
    if [ "$(sha256sum < "$BIN/apps/wheels/$f" | cut -c1-64)" = "$(echo "$first" | cut -f6)" ]; then how='纯 Python：PyPI 上发布的 wheel 原样'
    else how='纯 Python：PyPI 上发布的 wheel 加上 build.sh 编的 `.pyc`'; fi ;;
  rust) how='Rust（PyO3）写的扩展，编成侧模块' ;;
  *) how='扩展编成侧模块' ;;
  esac
  parts=$(awk -F '\t' -v r="$r" '$1 == r && $7 != "-" && !seen[$8]++ { printf "%s%s", sep, $8; sep = ", " }' sources.tsv)
  [ "$x" = - ] || parts="$parts, $x"
  printf '| `wheels/%s` | Python 包 %s（%s） | %s | %s | wheels %s |\n' "$f" "$name" "$how" "$parts" "$lic" "$c" >&3
  dirs=$(awk -F '\t' -v r="$r" '$1 == r && $7 != "-" && !seen[$7]++ { printf "%s%s", sep, $7; sep = "、" }' sources.tsv)
  [ "$k" != rust ] || dirs="$dirs、以及 \`rust/crates/\`（\`rust/$r.crates.txt\`）"
  printf '| `wheels/%s` | %s | `h5box/toolchain-%s.tar.gz` |\n' "$f" "$dirs" "$c" >&4
  tools=$(awk -F '\t' -v r="$r" '$1 == r && $7 == "-" { n = split($5, p, "/"); split(p[n], w, "-"); printf "%s%s %s", sep, w[1], w[2]; sep = "、" }' sources.tsv)
  [ -z "$tools" ] || printf '| %s | %s |\n' "$r" "$tools" >&5
done < wheels.tsv 3> WHEEL_FILES.md 4> WHEEL_SOURCES.md 5> WHEEL_TOOLS.md
# A component's patches are the <component>-*.patch that the recipes pinning its source apply (matplotlib's
# applies pybind11's).
while IFS="$tab" read -r comp file h u n l r; do
  p=$(awk -F '\t' -v u="$u" '$5 == u { print $1 "\t" $2 }' sources.tsv | sort -u | while IFS="$tab" read -r rr cc; do
    grep -o "\\\$here/$comp-[A-Za-z0-9_.-]*\\.patch" "$(tc "$H" "$cc")/wheels/$rr.sh" | sed 's|^\$here/||' | while read -r x; do
      if [ "$rr" = "$comp" ]; then echo "\`$x\`"; else echo "\`$x\`（$rr 的配方打）"; fi
    done
  done | awk '!seen[$0]++ { printf "%s%s", sep, $0; sep = "<br>" }')
  if grep -qx "upstream/$comp/$file" omitted.list; then where="不附：<$u><br>\`$h\`"; else where="\`upstream/$comp/$file\`<br>\`$h\`"; fi
  printf '| %s | %s | %s | <%s> | %s | %s | `LICENSES/%s/` |\n' "$n" "$(verof "$file")" "$l" "$u" "$where" "${p:-—}" "$comp"
done < new.tsv > WHEEL_COMPONENTS.md
rust=$({ awk -F '\t' '$4 == "rust" { print $1 }' wheels.tsv; rows cargo | cut -f1; } | awk '{ printf "%s%s", sep, $1; sep = "、" }')
[ -z "$rust" ] || printf '| %s 链接的 crate | 见 rust/crates/crates.tsv | 各 crate 各自许可（宽松许可为主，deckcraft 另含 MPL-2.0 的 symphonia 族 16 个 crate，modeling 另含 MPL-2.0+ 的 smartstring 1.0.1 与 CC0-1.0 的 tiny-keccak 2.0.2，cadcraft 另含 MPL-2.0 的 acadrust 0.6.6，见 LICENSES/rust-crates/crates.tsv） | <https://crates.io/> | 宽松许可的不附：<https://static.crates.io/crates/>，名字、版本与 sha256 见 `rust/crates/crates.tsv`；MPL-2.0 等别的许可的在 rust/crates/*.crate（各自链接的见 `rust/<名字>.crates.txt`） | — | `LICENSES/rust-crates/` |\n' "$rust" >> WHEEL_COMPONENTS.md
for d in THIRD-PARTY README-bin README-src; do
  sed -e "s/@VERSION@/$V/g" -e "s/@NFILES@/$nfiles/g" -e "s/@NWHEELS@/$nwheels/g" -e "s/@NODE_COMMIT@/$NODE_COMMIT/g" -e "s/@PATCHES_COMMIT@/$PATCHES_COMMIT/g" -e "s/@WORDCRAFT_COMMIT@/$WORDCRAFT_COMMIT/g" -e "s/@GRIDCRAFT_COMMIT@/$GRIDCRAFT_COMMIT/g" -e "s/@DECKCRAFT_COMMIT@/$DECKCRAFT_COMMIT/g" -e "s/@PDFCRAFT_COMMIT@/$PDFCRAFT_COMMIT/g" -e "s/@MODELING_COMMIT@/$MODELING_COMMIT/g" -e "s/@CADCRAFT_COMMIT@/$CADCRAFT_COMMIT/g" -e "s/@PHOTOCRAFT_COMMIT@/$PHOTOCRAFT_COMMIT/g" -e "s/@PACK_TOOLS@/$PACK_TOOLS/g" "$here/$d.md.in" |
    awk '/^@[A-Z_]+@$/ { f = substr($0, 2, length($0) - 2) ".md"; while ((getline l < f) > 0) print l; close(f); next } { print }' > "$d.md"
  ! grep -n '@[A-Z_]*@' "$d.md" || { echo "$d.md: placeholder left" >&2; exit 1; }
done
# h5box/: the archives the documents name, the toolchain (or tree) of each commit of THIRD-PARTY.md's 构建记录, and
# the toolchains components.tsv reads; from the previous release's, else from h5box-src/. h5box's own code that no
# program of this package was built with (an older toolchain, the whole tree of a program under a permissive licence)
# is not carried: the h5box repository has every commit.
{ cat THIRD-PARTY.md README-bin.md README-src.md | grep -o 'h5box/[A-Za-z0-9_.-]*\.tar\.gz' | sed 's|^h5box/||'
  awk -F ' *[|] *' '/^## 构建记录/ { on = 1; next } /^## / { on = 0 }
    on && /^[|]/ && match($3, /^[0-9a-f]+/) && RLENGTH == 7 { print substr($3, 1, 7) }' THIRD-PARTY.md | while read -r c; do
    grep -q "h5box/h5box-$c\.tar\.gz" THIRD-PARTY.md README-src.md || echo "toolchain-$c.tar.gz"
  done
  for c in $(commits) "$PATCHES_COMMIT"; do echo "toolchain-$c.tar.gz"; done
} | LC_ALL=C sort -u > h5box.list
mkdir -p "$SRC/h5box"
while read -r f; do
  if [ -e "$OLD_SRC/h5box/$f" ]; then ln "$(readlink -f "$OLD_SRC/h5box/$f")" "$SRC/h5box/$f"
  elif [ -e "$H/$f" ]; then ln "$H/$f" "$SRC/h5box/$f"
  else echo "h5box/$f: neither in $P's source attachment nor in h5box-src/" >&2; exit 1; fi
done < h5box.list
(cd "$OLD_SRC/h5box" && ls) | LC_ALL=C sort | LC_ALL=C comm -23 - h5box.list | sed "s/^/h5box\/: not carried from $P's: /" >&2
cp THIRD-PARTY.md "$BIN/THIRD-PARTY.md"
cp README-bin.md "$BIN/README.md"
cp README-src.md "$SRC/README.md"
(cd "$SRC" && find . -type f ! -path ./SHA256SUMS ! -path ./README.md | sed 's|^\./||' | LC_ALL=C sort | xargs -d '\n' sha256sum) > source.sha256
rm -rf tmp
echo "apps: $nfiles files ($nwheels wheels); source: $(wc -l < source.sha256) files, $(du -sh "$SRC" | cut -f1) (hard links)"
echo STAGE-DONE
