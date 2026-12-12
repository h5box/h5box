#!/bin/sh
# guard-test.sh <THIRD-PARTY.md> <LICENSES/rust-crates/crates.tsv> <NOTICE>: shows on these tables that check.sh's
# guard (lib.sh: guard, says_there) has none of the holes it once had (the reviews of 11-12 and 12-12). The tables as
# they are pass (no FAIL); each case below is them with one change that a guard must catch, and fails. It prints
# "ok <case>: <its first FAIL>" for each, or what went wrong and fails. $TMPD is a scratch directory of the caller's. check.sh runs it on the release's
# own tables; a case whose text the tables no longer have fails too, and is to be rewritten for them.
# With GUARD_OLD=<a directory with an older spdx.awk and guard.awk> it runs those as check.sh ran them before this
# test was there (three tables, the omit lines alone; no document but THIRD-PARTY.md and the READMEs was read, and
# for the literal upstream/<c>/ alone), and prints each case's count of FAIL lines instead.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"
: "${TMPD:?a scratch directory}"
G=$TMPD/guard-test.d
rm -rf "$G" && mkdir -p "$G"
tab=$(printf '\t')
{ rows omit; rows hosted | sed "s/^/hosted$tab/"; rows build-only | sed "s/^/build-only$tab/"; } > "$G/omit.orig"
cp "$1" "$G/doc.orig"; cp "$2" "$G/crates.orig"; cp "$3" "$G/notice.orig"

# edit <file> <old> <new> [all]: the file with its one <old> (each, with all) replaced by <new>
edit() {
  python3 - "$@" <<'EOF'
import sys, os
p, a, b = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p).read()
n = s.count(a)
if n == 0 or (n > 1 and len(sys.argv) < 5):
    sys.exit('%s has %d of: %s' % (os.path.basename(p), n, a))
open(p, 'w').write(s.replace(a, b))
EOF
}
omit() { printf '%s\n' "$1" >> "$G/omit"; }

# run <case>: the guard on the edited tables; its FAIL lines
run() {
  if [ -n "${GUARD_OLD:-}" ]; then
    grep -v -e '^hosted' -e '^build-only' "$G/omit" > "$G/omit-old" || true
    sed -n '/^## 组件/,/^## /p' "$G/doc" | grep '^| ' | grep -v -e '^| ---' -e '^| 组件 |' > "$G/c"
    sed -n '/^## 文件/,/^## /p' "$G/doc" | grep '^| ' | grep -v -e '^| ---' -e '^| 文件 |' > "$G/f"
    LC_ALL=C awk -F '\t' -v ok="$CRATES_OK" -v noted="$guard_noted" -f "$GUARD_OLD/spdx.awk" -f "$GUARD_OLD/guard.awk" \
      "$G/omit-old" "$G/c" "$G/f" | grep '^FAIL' || true
    for c in $(awk -F '\t' '$1 == "upstream" { print $2 }' "$G/omit"); do grep -v '^| ' "$G/doc" | grep -F "upstream/$c/"; done | sed 's/^/FAIL says /'
  else
    guard "$G/doc" "$G/crates" "$G/omit" | grep '^FAIL' || true
    for c in $(awk -F '\t' '$1 == "upstream" { print $2 }' "$G/omit"); do says_there "$c" "$G/doc" "$G/notice"; done | sed 's/^/FAIL says /'
  fi
}

bad=0
for c in as-is \
  expr-and-lgpl expr-paren-vim expr-bracket-only expr-empty layer2-paren \
  names-zlib-expat names-pixman-bash names-pixman-readline \
  crate-gpl crate-entry-gpl \
  notice-qhull \
  remarks-vim remarks-ruby remarks-by-nc-sa remarks-cpl remarks-licenseref uapi-four-columns \
  hosted-npm-gpl hosted-certifi-gpl hosted-certifi-not-as-is \
  omit-vim omit-ffmpeg-note anyx-mit crate-program-gpl name-unmatched \
  h1-and-of-or h1-or-in-and h1-file-and-of-or \
  h2-pixman-han-bash h2-pixman-de-bash h2-bash-not-crate h2-zlib-han-expat h2-zlib-de-expat h2-expat-not-crate \
  m1-gpl-zh m1-mpl-zh m1-licenseref-code m1-apsl-code m1-osl m1-cddl m1-eupl m1-gfdl m1-licenseref-lower m1-proprietary-zh \
  m2-npm-unhosted \
  build-only-text says-qhull-no-path pipe-in-cell expr-malformed; do
  for f in doc crates omit notice; do cp "$G/$f.orig" "$G/$f"; done
  SDL3='| SDL3 | 3.4.20 | Zlib |'
  case $c in
  as-is) ;;
  # an expression that starts with a bracket, or none (H1 of the review of 12-12)
  expr-and-lgpl) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | (Apache-2.0 OR MIT) AND LGPL-2.1-only |' ;;
  expr-paren-vim) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | (Vim) |' ;;
  expr-bracket-only) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | （Vim 许可） |' ;;
  expr-empty) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 |  |' ;;
  layer2-paren) edit "$G/doc" '| GPL-2.0-only（其中' '| (GPL-2.0-only)（其中' all; omit "upstream${tab}expat" ;;
  # names run together with 、 or 与
  names-zlib-expat) edit "$G/doc" 'nghttp2, zlib, Expat, wali-musl' 'nghttp2, zlib、Expat, wali-musl'; omit "upstream${tab}expat" ;;
  names-pixman-bash) edit "$G/doc" '| foot, fcft, tllist, pixman,' '| foot, fcft, tllist, pixman、GNU Bash,' ;;
  names-pixman-readline) edit "$G/doc" '| foot, fcft, tllist, pixman,' '| foot, fcft, tllist, pixman 与 GNU readline,' ;;
  # copyleft at the level of crates
  crate-gpl) printf 'gplcrate\t1.0.0\tGPL-3.0-only\twordcraft\tLICENSE\n' >> "$G/crates" ;;
  crate-entry-gpl) edit "$G/doc" '符号链接） | WordCraft（含它' '符号链接） | 链接的 Rust crate（含 GPL-3.0-only 的 gplcrate）, WordCraft（含它' ;;
  # NOTICE says what the source attachment holds
  notice-qhull) printf '%s\n' "The release's source attachment holds Qhull 8.0.2 unmodified (upstream/qhull/)." >> "$G/notice" ;;
  # remarks with a licence that ok lacks; a fourth column
  remarks-vim) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 Vim 许可） |' ;;
  remarks-ruby) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 Ruby 许可） |' ;;
  remarks-by-nc-sa) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（自带的图片按 CC BY-NC-SA 4.0） |' ;;
  remarks-cpl) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 CPL） |' ;;
  remarks-licenseref) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 LicenseRef-Proprietary） |' ;;
  uapi-four-columns) edit "$G/omit" "upstream${tab}linux-uapi${tab}Linux-syscall-note" "upstream${tab}linux-uapi${tab}Linux-syscall-note${tab}x" ;;
  # source hosted in another component's
  hosted-npm-gpl) edit "$G/doc" '| Artistic-2.0（它带的包各自的许可在包里） | <https://github.com/npm/cli>' '| GPL-3.0-or-later | <https://github.com/npm/cli>' ;;
  hosted-certifi-gpl) edit "$G/omit" "hosted${tab}python${tab}certifi${tab}MPL-2.0" "hosted${tab}python${tab}certifi${tab}GPL-3.0-only" ;;
  hosted-certifi-not-as-is) edit "$G/omit" "python3-lib.tar.gz${tab}as-is" 'python3-lib.tar.gz' ;;
  # the holes of the first review (11-12)
  omit-vim) omit "upstream${tab}vim" ;;
  omit-ffmpeg-note) omit "upstream${tab}ffmpeg${tab}COPYING.LGPLv2.1" ;;
  anyx-mit) omit "upstream${tab}dbus"; edit "$G/doc" '（按 AFL-2.1 用' '（按 MIT 用' all ;;
  crate-program-gpl) edit "$G/doc" '| MIT OR Apache-2.0。依赖见 `LICENSES/rust-crates/crates.tsv`' '| GPL-3.0-or-later。依赖见 `LICENSES/rust-crates/crates.tsv`' ;;
  name-unmatched) edit "$G/doc" '| h5box 自己的代码, SDL3, Wayland' '| h5box 自己的代码, SDL3, readline（GPL-3.0-or-later）, Wayland' ;;
  # the review of the guard (12-12): 按 X 用 of a bracketed expression (H1)
  h1-and-of-or) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | (Zlib OR GPL-2.0-only) AND LGPL-2.1-only（按 Zlib 用） |' ;;
  h1-or-in-and) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | LGPL-2.1-only AND (MIT OR Zlib)（按 Zlib 用） |' ;;
  h1-file-and-of-or) edit "$G/doc" 'WALI 的 wali_rt.c | MIT | foot |' 'WALI 的 wali_rt.c | (MIT OR GPL-3.0-only) AND GPL-3.0-only（按 MIT 用） | foot |' ;;
  # names in brackets, after 的, or with crate in them (H2)
  h2-pixman-han-bash) edit "$G/doc" '| foot, fcft, tllist, pixman,' '| foot, fcft, tllist, pixman（含 GNU Bash）,' ;;
  h2-pixman-de-bash) edit "$G/doc" '| foot, fcft, tllist, pixman,' '| foot, fcft, tllist, pixman 的 GNU Bash,' ;;
  h2-bash-not-crate) edit "$G/doc" '| foot, fcft, tllist, pixman,' '| foot, fcft, tllist, pixman, GNU Bash（C 程序，不是 crate）,' ;;
  h2-zlib-han-expat) edit "$G/doc" 'nghttp2, zlib, Expat, wali-musl' 'nghttp2, zlib（含 Expat）, wali-musl'; omit "upstream${tab}expat" ;;
  h2-zlib-de-expat) edit "$G/doc" 'nghttp2, zlib, Expat, wali-musl' 'nghttp2, zlib 的 Expat, wali-musl'; omit "upstream${tab}expat" ;;
  h2-expat-not-crate) edit "$G/doc" 'nghttp2, zlib, Expat, wali-musl' 'nghttp2, zlib, Expat（C 库，不是 crate）, wali-musl'; omit "upstream${tab}expat" ;;
  # remarks that name a licence the set lacks, in words, in `code` or in lower case (M1)
  m1-gpl-zh) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（部分文件按 GNU 通用公共许可证第 3 版） |' ;;
  m1-mpl-zh) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（部分文件按 Mozilla 公共许可证 2.0 版） |' ;;
  m1-licenseref-code) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 `LicenseRef-Proprietary`） |' ;;
  m1-apsl-code) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 `APSL-2.0`） |' ;;
  m1-osl) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 Open Software License） |' ;;
  m1-cddl) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 Common Development and Distribution License） |' ;;
  m1-eupl) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 European Union Public Licence） |' ;;
  m1-gfdl) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（文档按 GNU Free Documentation License） |' ;;
  m1-licenseref-lower) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分按 licenseref-proprietary） |' ;;
  m1-proprietary-zh) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib（另有部分是专有代码） |' ;;
  # a component hosted in another's source, with no hosted line (M2)
  m2-npm-unhosted) grep -v "^hosted${tab}nodejs${tab}npm${tab}" "$G/omit.orig" > "$G/omit"
    edit "$G/doc" '| Artistic-2.0（它带的包各自的许可在包里） | <https://github.com/npm/cli>' '| GPL-3.0-or-later | <https://github.com/npm/cli>' ;;
  # build-only by its name; the source attachment said to hold Qhull without the path; a | in a cell; an expression
  # out of form
  build-only-text) edit "$G/doc" '| Expat | 2.10.0 |' '| Expat（构建时） | 2.10.0 |'; edit "$G/doc" ', Expat,' ',' all; omit "upstream${tab}expat" ;;
  says-qhull-no-path) printf '%s\n' "The release's source attachment holds Qhull 8.0.2 unmodified." >> "$G/notice" ;;
  pipe-in-cell) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | Zlib|LGPL-2.1-only |' ;;
  expr-malformed) edit "$G/doc" "$SDL3" '| SDL3 | 3.4.20 | LGPL-2.1-only AND OR Zlib |' ;;
  esac 2> "$G/err" || { echo "case $c: $(cat "$G/err")"; bad=1; continue; }
  run > "$G/fails"
  n=$(wc -l < "$G/fails")
  if [ -n "${GUARD_OLD:-}" ]; then echo "$c: $n FAIL lines$(head -n 1 "$G/fails" | cut -c1-120 | sed 's/^/, /')"
  elif [ "$c" = as-is ]; then
    if [ "$n" = 0 ]; then echo "ok $c: no FAIL"; else echo "case $c: the tables as they are fail:"; cat "$G/fails"; bad=1; fi
  elif [ "$n" = 0 ]; then echo "case $c: no FAIL"; bad=1
  else echo "ok $c: $n FAIL lines, $(head -n 1 "$G/fails")"; fi
done
rm -rf "$G"
exit "$bad"
