# lib.sh: what stage.sh and check.sh both read, sourced by them: components.tsv (next to this file, $here)
# and the recipes, scripts and source packages it names. Functions only; they print, and the caller's
# set -e stops on a failure. $TMPD is a scratch directory of the caller's.

# rows <kind>: components.tsv's lines of that kind, without the kind.
rows() {
  grep -v '^#' "$here/components.tsv" | awk -F '\t' -v k="$1" '$1 == k { sub(/^[^\t]*\t/, ""); print }'
}

# commits: the h5box commits whose tools/toolchain/ components.tsv reads.
commits() {
  { rows wheel | cut -f2; rows pin | cut -f1; rows cargo | cut -f2; } | LC_ALL=C sort -u
}

# tc <dir> <commit>: that commit's tools/toolchain, from <dir>/toolchain-<commit>.tar.gz, unpacked once into $TMPD.
tc() {
  [ -d "$TMPD/toolchain-$2" ] || tar -xzf "$1/toolchain-$2.tar.gz" -C "$TMPD"
  echo "$TMPD/toolchain-$2/tools/toolchain"
}

# pin <file> <variable>: the sha256 that the script sets the variable to (x=<sha256>, x=${X:-<sha256>},
# ARG x=<sha256>, a .mjs's x: '<sha256>'), or that its line "<variable> <sha256>" gives (a path of a list of files).
pin() {
  v=$(printf '%s' "$2" | sed 's/[.]/\\./g')
  sed -n -e "s|^\(ARG \)\{0,1\}$v=\(\${[A-Z0-9_]*:-\)\{0,1\}\([0-9a-f]\{64\}\)}\{0,1\}\$|\3|p" \
    -e "s|^ *$v: '\([0-9a-f]\{64\}\)',\{0,1\}\$|\1|p" -e "s|^$v \([0-9a-f]\{64\}\)\$|\1|p" "$1"
}

# recipe <tools/toolchain> <recipe>: "<version> <c|rust|pure>", then "<url> <sha256>" of each source it pins
# in its order (a pure-Python package's: its wheel).
recipe() {
  (
    version='' sources='' wheel='' toolchain=c
    # shellcheck source=/dev/null
    . "$1/wheels/$2.sh"
    [ -z "$wheel" ] || toolchain=pure
    echo "$version $toolchain"
    printf '%s\n%s\n' "$sources" "$wheel" | awk 'NF == 2'
  )
}

# what <recipe> <url>: "<component>\t<name>\t<licence>\t<licence files>" of the first src line that matches.
what() {
  while IFS='	' read -r r u c n l f; do
    case $1 in $r) case $2 in $u) printf '%s\t%s\t%s\t%s\n' "$c" "$n" "$l" "$f" && return 0 ;; esac ;; esac
  done <<EOF
$(rows src)
EOF
  echo "components.tsv: no src line for $2 (recipe $1)" >&2
  return 1
}

# sources <dir of toolchain tarballs>: every source of every wheel, one line each:
# recipe, commit, version, kind (c, rust, pure), url, sha256, component (- for a build tool), name, licence,
# licence files; tab-separated.
sources() {
  rows wheel | while IFS='	' read -r r c x; do
    t=$(tc "$1" "$c")
    recipe "$t" "$r" >"$TMPD/recipe"
    read -r v k <"$TMPD/recipe"
    tail -n +2 "$TMPD/recipe" | while read -r u h; do
      w=$(what "$r" "$u")
      printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$r" "$c" "$v" "$k" "$u" "$h" "$w"
    done
  done
}

# top <archive>: a tarball's top directory.
top() {
  tar -tf "$1" | head -n 1 | cut -d/ -f1
}

# archive <file>: tar (a tarball, a crate), zip (a wheel too) or file (no archive: its own only member).
archive() {
  case $1 in
  *.tar.gz | *.tgz | *.tar.xz | *.tar.bz2 | *.crate) echo tar ;;
  *.whl | *.zip) echo zip ;;
  *) echo file ;;
  esac
}

# members <archive>: its members, a tarball's under its top directory.
members() {
  case $(archive "$1") in
  zip) unzip -Z1 "$1" ;;
  tar) tar -tf "$1" | sed -n "s|^$(top "$1")/||p" ;;
  file) basename "$1" ;;
  esac
}

# licfiles <archive> <licence files>: the files: PKG-INFO is the ones its License-File lines name, a pattern the
# members it matches (itself when none, so that taking it fails).
licfiles() {
  set -f
  for m in $2; do
    case $m in
    PKG-INFO) tar -xOf "$1" "$(top "$1")/PKG-INFO" | sed -n 's/^License-File: //p' ;;
    *'*'*)
      found=$(members "$1" | while read -r x; do case $x in $m) echo "$x" ;; esac; done)
      echo "${found:-$m}" ;;
    *) echo "$m" ;;
    esac
  done
  set +f
}

# licence <archive> <member>: one licence file's bytes (a file that is no archive: the file).
licence() {
  case $(archive "$1") in
  zip) unzip -p "$1" "$2" ;;
  tar) tar -xOf "$1" "$(top "$1")/$2" ;;
  file) [ "$2" = "$(basename "$1")" ] && cat "$1" ;;
  esac
}

# licpath <member> <archive>: where it goes under LICENSES/<component>/ (a wheel's by its name, the others' by
# its path).
licpath() {
  case $2 in *.whl) echo "${1##*/}" ;; *) echo "$1" ;; esac
}

# verof <file>: the version in a source's file name.
verof() {
  echo "$1" | sed -E 's/(-py[23][^-]*-none-any)?\.(whl|tar\.gz|tar\.xz|tgz|crate)$//; s/^.*[-_]v?([0-9])/\1/; s/^v//'
}

# lock <sdist or Cargo.lock>: "<name> <version> <checksum>" of each package of the Cargo.lock (an sdist's); the
# checksum is - for one that is not taken from a registry (the project's own).
lock() {
  case $1 in */Cargo.lock) cat "$1" ;; *) tar -xzOf "$1" "$(top "$1")/Cargo.lock" ;; esac | awk '
    function out() { if (n != "") print n, v, (s ~ /^registry/ ? c : "-"); n = v = s = c = "" }
    /^\[\[package\]\]/ { out() }
    /^(name|version|source|checksum) = / { x = $3; gsub(/"/, "", x)
      if ($1 == "name") n = x; else if ($1 == "version") v = x; else if ($1 == "source") s = x; else c = x }
    END { out() }'
}

# rustlocks <dir of toolchain tarballs> <sources.tsv> <upstream/>: "<name>\t<Cargo.lock or the sdist that has it>"
# of the Rust code whose crates the attachments carry: each Rust wheel (its sdist's) and each cargo line of
# components.tsv (that commit's tools/toolchain/<path>).
rustlocks() {
  awk -F '\t' '$4 == "rust" && $7 != "-" && !seen[$1]++ { print $1 "\t" $7 "\t" $5 }' "$2" | while IFS='	' read -r r comp u; do
    printf '%s\t%s\n' "$r" "$3/$comp/${u##*/}"
  done
  rows cargo | while IFS='	' read -r n c p; do printf '%s\t%s\n' "$n" "$(tc "$1" "$c")/$p"; done
}

# crates <crates.txt>: "<name> <version>" of each crate in a build's list (cargo tree: "<name> v<version>  <licence>").
crates() {
  awk '{ print $1, substr($2, 2) }' "$1"
}

# cratelic <.crate>: the licence files at the top of a crate, by name (as 0.1.0 chose them); nothing for a crate that
# has none (components.tsv's crate-licence lines name where the licence files of such a crate come from).
cratelic() {
  b=$(basename "$1" .crate)
  tar -tzf "$1" | sed -n "s|^$b/\([^/]*\)\$|\1|p" | grep -i -E '^(licen[cs]e|copying|copyright|unlicense|notice)' | LC_ALL=C sort
}

# omitted <LICENSES/rust-crates/crates.tsv> <dir>: what components.tsv's omit lines name, as paths under the source
# attachment: each file of <dir>/upstream/<component>/, and rust/crates/<name>-<version>.crate of each crate whose
# every program ("linked into") is an omit crates line's.
omitted() {
  for c in $(rows omit | awk -F '\t' '$1 == "upstream" { print $2 }'); do
    [ -d "$2/upstream/$c" ] || { echo "components.tsv omits upstream/$c, which $2 does not have" >&2; return 1; }
    (cd "$2" && find "upstream/$c" -type f)
  done
  rows omit | awk -F '\t' 'NR == FNR { if ($1 == "crates") o[$2] = 1; next }
    !/^#/ { n = split($4, g, ","); for (i = 1; i <= n; i++) if (!(g[i] in o)) next; print "rust/crates/" $1 "-" $2 ".crate" }' - "$1"
}

# partname <file> <directory>: the name of a part line's package: <file> without .tar.*, -<directory>.tar.gz.
partname() {
  echo "${1%.tar.*}-$2.tar.gz"
}

# part <package> <directory> <out>: <directory> under the package's top directory, packed the same way each time:
# names sorted, owner 0, the time the package gives that directory as every member's, its modes (as finalize.sh's:
# u+rw,go+r,go-w), gzip -n -9.
part() {
  rm -rf "$TMPD/part" && mkdir "$TMPD/part"
  t=$(top "$1")
  tar -xpf "$1" -C "$TMPD/part" "$t/$2"
  m=$(stat -c %Y "$TMPD/part/$t/$2")
  (cd "$TMPD/part" && tar --owner=0 --group=0 --numeric-owner --sort=name --mtime=@"$m" --mode=u+rw,go+r,go-w -cf - "$t/$2") |
    gzip -n -9 > "$3"
  rm -rf "$TMPD/part"
}

# spdx <expression>: 1 when a crate's licence expression lets it be left out of the source attachment, 0 when not:
# every term of an AND, one of an OR, is in the list below ("/" is read as AND; X WITH Y is never in it). Each
# identifier was put there after reading a licence text of that name among LICENSES/rust-crates/.
spdx() {
  echo "$1" | sed 's|/| AND |g; s/(/ ( /g; s/)/ ) /g' | awk -v ok='MIT Apache-2.0 BSD-2-Clause BSD-3-Clause Unlicense Unicode-3.0 Zlib' '
    function flat(e,   o, a, n, i, m, j, all) {
      n = split(e, o, / OR /)
      for (i = 1; i <= n; i++) { m = split(o[i], a, / AND /); all = 1; for (j = 1; j <= m; j++) if (a[j] != "1") all = 0; if (all) return 1 }
      return 0
    }
    BEGIN { split(ok, l, " "); for (i in l) yes[l[i]] = 1 }
    { e = ""
      for (i = 1; i <= NF; i++) {
        t = $i
        if (t == "WITH") { sub(/[^ ]+ $/, "", e); e = e "0 "; i++; continue }
        if (t != "AND" && t != "OR" && t != "(" && t != ")") t = (t in yes) ? 1 : 0
        e = e t " "
      }
      gsub(/  +/, " ", e)
      while (match(e, /\( [^()]*\)/)) e = substr(e, 1, RSTART - 1) flat(substr(e, RSTART + 2, RLENGTH - 4)) substr(e, RSTART + RLENGTH)
      sub(/ +$/, "", e); print flat(e) }'
}
