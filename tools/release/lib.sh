# lib.sh: what stage.sh, finalize.sh and check.sh read, sourced by each of them: components.tsv (next to this file,
# $here) and the recipes, scripts and source packages it names. Functions, which print, and the caller's set -e stops
# on a failure; $TMPD is a scratch directory of the caller's. One more thing, for each script run alone or by
# release.sh: nothing from the environment changes the bytes. xz, gzip and tar read options from these, the order of
# sort and the names of files depend on the locale, and the modes of what is made on the umask.
unset XZ_OPT XZ_DEFAULTS GZIP TAR_OPTIONS
export LC_ALL=C
umask 022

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

# jsexe <file>: its first line, when that is the one of a JavaScript executable that this checkout's kernel runs
# (SCRIPT_MAGIC of src/shared/jsexe.ts, //h5box:jsexe <CHANNEL_PROTOCOL>); else what is wrong, and it fails. One of
# another version fails with EACCES, or ENOEXEC with jsExecutables, and tools/mkrootfs.mjs refuses it.
jsexe() {
  want=$(node --input-type=module -e 'import { pathToFileURL } from "node:url";
    process.stdout.write((await import(pathToFileURL(process.argv[1]).href)).SCRIPT_MAGIC)' "$here/../../src/shared/jsexe.ts") ||
    { echo "has no first line to check against: node (22.18 or later) cannot read src/shared/jsexe.ts"; return 1; }
  [ -f "$1" ] || { echo "is not there"; return 1; }
  got=$(head -n 1 "$1" | cut -c1-80)
  if [ "$got" = "$want" ]; then echo "$got"; else
    echo "starts with \"$got\", not \"$want\" (src/shared/jsexe.ts): this release's kernel does not run it;" \
      "take the node.jsexe that the regression of this release's tree built (stage.sh: NODE_COMMIT, NODE_SHA256)"
    return 1
  fi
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

# program_srcs: program source archives and the original licence members each supplies.
program_srcs() {
  rows up
  rows git-src | cut -f1,2,6
}

# git_archive <Cargo.lock git source>: the component archive for a pinned repository and commit.
git_archive() {
  rows git-src | awk -F '\t' -v source="$1" '
    { url = $3; sub(/[.]git$/, "", url)
      s = source; sub(/^git[+]/, "", s); sub(/[?#].*$/, "", s); sub(/[.]git$/, "", s)
      if (s == url && source ~ ("#" $4 "$")) print "upstream/" $1 "/" $2 }
  '
}

# lock <sdist or Cargo.lock>: name, version, source, checksum (a dash for an absent field).
lock() {
  case $1 in */Cargo.lock) cat "$1" ;; *) tar -xOf "$1" "$(top "$1")/Cargo.lock" ;; esac | awk '
    function out() {
      if (n != "") printf "%s\t%s\t%s\t%s\n", n, v, (s == "" ? "-" : s), (c == "" ? "-" : c)
      n = v = s = c = ""
    }
    /^\[\[/ { out(); package = ($0 == "[[package]]") }
    package && /^(name|version|source|checksum) = / {
      x = $3; gsub(/"/, "", x)
      if ($1 == "name") n = x; else if ($1 == "version") v = x; else if ($1 == "source") s = x; else c = x
    }
    END { out() }'
}

# rustprogs <sources.tsv>: the Rust programs current in this release (column 4 of crates.tsv):
# std, ripgrep and fd (from 0.1.0, before cargo lines), plus the rust wheels and cargo lines.
rustprogs() {
  { printf '%s\n' std ripgrep fd
    awk -F '\t' '$4 == "rust" { print $1 }' "$1"
    rows cargo | cut -f1
  } | LC_ALL=C sort -u
}

# rustlocks <toolchain archives> <sources.tsv> <source root>: program and its Cargo.lock or enclosing archive (a
# cargo line with a patch: that lockfile patched, in $TMPD).
rustlocks() {
  awk -F '\t' '$4 == "rust" && $7 != "-" && !seen[$1]++ { print $1 "\t" $7 "\t" $5 }' "$2" | while IFS="$(printf '\t')" read -r recipe component url; do
    printf '%s\t%s\n' "$recipe" "$3/upstream/$component/${url##*/}"
  done
  rows cargo | while IFS="$(printf '\t')" read -r name commit path patch; do
    case $path in upstream/*) f=$3/$path ;; *) f=$(tc "$1" "$commit")/$path ;; esac
    if [ -n "$patch" ] && [ "$patch" != - ]; then
      # check.sh: a source archive that an omit line moved is in archive/.
      [ -e "$f" ] || [ -z "${A:-}" ] || [ ! -e "$A/${f#"$3/"}" ] || f=$A/${f#"$3/"}
      if [ ! -e "$f" ] && [ -n "${A:-}" ]; then
        printf '%s\t%s\n' "$name" "$f"
        continue
      fi
      mkdir -p "$TMPD/lock-$name"
      patchlock "$f" "$(tc "$1" "$commit")/$patch" "$TMPD/lock-$name/Cargo.lock"
      f=$TMPD/lock-$name/Cargo.lock
    fi
    printf '%s\t%s\n' "$name" "$f"
  done
}

# patchlock <sdist or Cargo.lock> <patch> <out>: its Cargo.lock with the patch's hunks for Cargo.lock applied (a
# recipe's patch that adds dependencies before cargo fetches them changes the lockfile the build links by).
patchlock() {
  rm -rf "$TMPD/patchlock" && mkdir "$TMPD/patchlock"
  case $1 in */Cargo.lock) cp "$1" "$TMPD/patchlock/Cargo.lock" ;; *) tar -xOf "$1" "$(top "$1")/Cargo.lock" > "$TMPD/patchlock/Cargo.lock" ;; esac
  awk '
    /^diff --git / { git = 1; on = ($3 == "a/Cargo.lock") }
    !git && /^--- a\// { p = $2; sub(/\t.*/, "", p); on = (p == "a/Cargo.lock") }
    on
  ' "$2" > "$TMPD/patchlock/lock.patch"
  [ -s "$TMPD/patchlock/lock.patch" ] || { echo "$2 does not change Cargo.lock" >&2; return 1; }
  patch --batch --forward --fuzz=0 --quiet -d "$TMPD/patchlock" -p1 < "$TMPD/patchlock/lock.patch"
  mv "$TMPD/patchlock/Cargo.lock" "$3"
  rm -rf "$TMPD/patchlock"
}

# rustdeps <crates.txt> <parsed lock>: name, version, licence, source, checksum of each crate in the build.
rustdeps() {
  awk -F '\t' '
    FILENAME == ARGV[1] {
      key = $1 SUBSEP $2
      if (key in source) ambiguous[key] = 1
      source[key] = $3; checksum[key] = $4
      next
    }
    NF {
      split($0, fields, / +/); name = fields[1]; version = substr(fields[2], 2); key = name SUBSEP version
      offset = index($0, "  "); license = substr($0, offset + 2)
      # A workspace patch (e.g. cadcraft-renderer.patch) can add the h5box path crate h5box-wgpu
      # without patching the upstream Cargo.lock. Accept only that exact local crate here.
      if (!(key in source) && name == "h5box-wgpu" && version == "0.1.0" && license == "Apache-2.0 OR MIT") {
        printf "%s\t%s\t%s\t-\t-\n", name, version, license
        next
      }
      # A local workspace crate can leave the licence field empty. Its source archive
      # supplies the project licence. Registry and Git dependencies must name theirs.
      if (!(key in source) || ambiguous[key] || !offset || (license == "" && source[key] != "-")) {
        print FILENAME ": cannot resolve " $0 " in Cargo.lock" > "/dev/stderr"; bad = 1; next
      }
      if (license == "") license = "-"
      if (source[key] ~ /^git[+]/) {
        s = substr(source[key], 5); hash = s; sub(/^.*#/, "", hash); sub(/#.*/, "", s)
        # Cargo prints the Git URL and an abbreviated copy of the commit from Cargo.lock.
        prefix = "(" s "#"
        if (index($0, prefix) == 0) {
          print FILENAME ": incorrect Git source for " name " " version > "/dev/stderr"; bad = 1; next
        }
        from = substr($0, index($0, prefix) + length(prefix)); sub(/[)].*$/, "", from)
        if (length(from) < 7 || index(hash, from) != 1) {
          print FILENAME ": incorrect Git commit for " name " " version > "/dev/stderr"; bad = 1; next
        }
      }
      printf "%s\t%s\t%s\t%s\t%s\n", name, version, license, source[key], checksum[key]
    }
    END { exit bad }' "$2" "$1"
}

# crate_members <.crate> <name> <version>: its original licence and notice files relative to the archive root.
crate_members() (
  { tar -tzf "$1" | sed -n "s|^$2-$3/||p" |
      grep -i -E '^((licen[cs]e|copying|copyright|unlicense|notice)[^/]*$|licen[cs]es/[^/]+$)' || true
    rows crate-member | awk -F '\t' -v n="$2" -v v="$3" '$1 == n && $2 == v { print $3 }'
  } | LC_ALL=C sort -u
)

named_licences() {
  rows crate-licence | awk -F '\t' -v n="$1" -v v="$2" '$1 == n && $2 == v { print $3 }'
}

# omitted <LICENSES/rust-crates/crates.tsv> <dir>: what components.tsv's omit lines name, as paths under the source
# attachment: each file of <dir>/upstream/<component>/, and rust/crates/<name>-<version>.crate of each crate whose
# every program ("linked into") is an omit crates line's and whose licence is permissive (spdx): an MPL crate stays,
# and so does one without a licence file of its own (LICENSES/ cannot stand for it).
omitted() {
  for c in $(rows omit | awk -F '\t' '$1 == "upstream" { print $2 }'); do
    [ -d "$2/upstream/$c" ] || { echo "components.tsv omits upstream/$c, which $2 does not have" >&2; return 1; }
    (cd "$2" && find "upstream/$c" -type f)
  done
  rows omit | awk -F '\t' 'NR == FNR { if ($1 == "crates") o[$2] = 1; next }
    !/^#/ && NF >= 5 && $5 != "" { n = split($4, g, ","); for (i = 1; i <= n; i++) if (!(g[i] in o)) next; print $1 "-" $2 "\t" $3 }' - "$1" > "$TMPD/omit-crates"
  cut -f2 "$TMPD/omit-crates" | spdx_lines | paste - "$TMPD/omit-crates" | awk -F '\t' '$1 == 1 { print "rust/crates/" $2 ".crate" }'
}

# partname <file> <paths> <packed as>: the name of a part line's package: <packed as> when it is not -, else <file>
# without .tar.*, -<paths>.tar.gz (one directory).
partname() {
  if [ -n "${3:-}" ] && [ "$3" != - ]; then echo "$3"; else echo "${1%.tar.*}-$2.tar.gz"; fi
}

# part <package> <paths> <out>: those paths (directories or files, space-separated) under the package's top
# directory, packed the same way each time: in the order given, names sorted within each, owner 0, the time the
# package gives the first one as every member's, its modes (as finalize.sh's: u+rw,go+r,go-w); gzip -n -9 for a
# .tar.gz, xz -6 in one thread for a .tar.xz.
part() {
  rm -rf "$TMPD/part" && mkdir "$TMPD/part"
  t=$(top "$1")
  set -f
  set -- "$1" "$2" "$3" $(for p in $2; do echo "$t/$p"; done)
  set +f
  part_pkg=$1 part_out=$3
  shift 3
  tar -xpf "$part_pkg" -C "$TMPD/part" "$@"
  m=$(stat -c %Y "$TMPD/part/$1")
  rm -f "$part_out"
  case $part_out in *.tar.xz) z='xz -6 -T1 --check=crc64 -c' ;; *) z='gzip -n -9' ;; esac
  (cd "$TMPD/part" && tar --format=gnu --owner=0 --group=0 --numeric-owner --sort=name --mtime=@"$m" --mode=u+rw,go+rX,go-w -cf - "$@") |
    $z > "$part_out"
  rm -rf "$TMPD/part"
}

# guard <THIRD-PARTY.md> <LICENSES/rust-crates/crates.tsv> [<components.tsv's omit, hosted and build-only lines>]: guard.awk's two
# layers on those tables (check.sh; guard-test.sh); it prints FAIL and what for each problem. Only the components of
# guard_noted may have a licence note on their omit line.
guard_noted=linux-uapi
guard() {
  sed -n '/^## 组件/,/^## /p' "$1" | grep '^| ' | grep -v -e '^| ---' -e '^| 组件 |' > "$TMPD/guard-组件"
  sed -n '/^## 文件/,/^## /p' "$1" | grep '^| ' | grep -v -e '^| ---' -e '^| 文件 |' > "$TMPD/guard-文件"
  if [ -n "${3:-}" ]; then cp "$3" "$TMPD/guard-omit"; else
    { rows omit; rows hosted | sed 's/^/hosted	/'; rows build-only | sed 's/^/build-only	/'; } > "$TMPD/guard-omit"
  fi
  LC_ALL=C awk -F '\t' -v ok="$CRATES_OK" -v noted="$guard_noted" -f "$here/spdx.awk" -f "$here/names.awk" -f "$here/guard.awk" \
    "$TMPD/guard-omit" "$TMPD/guard-组件" "$TMPD/guard-文件" "$2"
}

# says_there <component> <THIRD-PARTY.md> <file>...: each sentence of the files (THIRD-PARTY.md's too) that says the
# source attachment has that omitted component (says.awk), as "<file>: <sentence>".
says_there() {
  says_c=$1 says_t=$2; shift 2
  LC_ALL=C awk -v c="$says_c" -f "$here/names.awk" -f "$here/says.awk" "$says_t" "$says_t" "$@"
}

# CRATES_OK: the identifiers a crate's licence expression may be of for the crate to be left out of the source
# attachment (X WITH Y never is). Each was put here after reading a licence text of that name among
# LICENSES/rust-crates/. check.sh's guard.awk adds to it for upstream components.
CRATES_OK='MIT Apache-2.0 BSD-2-Clause BSD-3-Clause Unlicense Unicode-3.0 Zlib 0BSD ISC IJG CDLA-Permissive-2.0'

# spdx <expression>: 1 when a crate's licence expression lets it be left out of the source attachment, 0 when not:
# every term of an AND, one of an OR, is in CRATES_OK (spdx.awk).
spdx() {
  echo "$1" | spdx_lines
}

# spdx_lines: spdx of each line of its input, one 1 or 0 a line.
spdx_lines() {
  awk -v lines=1 -v ok="$CRATES_OK" -f "$here/spdx.awk"
}
