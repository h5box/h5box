# guard.awk: check.sh's two layers for what components.tsv's omit lines leave out of the source attachment, as far
# as THIRD-PARTY.md's tables tell. awk -F '\t' -v ok="$CRATES_OK" -v noted=... -f spdx.awk -f guard.awk
# <omit lines> <rows of 组件> <rows of 文件>; it prints FAIL and what for each problem, and what it checked.
#
# A licence cell is an SPDX expression, up to the first （ ( ； ， or 。, and remarks after it; "按 X 用" in it (or
# after a component's name in 文件) says which branch X of the expression's OR is used, and X must be one. A cell
# holds under a set of identifiers when the expression (or X) does (spdx.awk), every versioned identifier of the
# remarks (outside `code`) is in the set too, and the remarks name no licence of the set's deny list.
#   Layer 1, the component itself: its every row of 组件 (those that give LICENSES/<component>/) holds under ok, the
#     permissive identifiers (lib.sh's CRATES_OK and those listed below): source-obligation-free.
#   Layer 2, what it goes into: every row of 文件 with one of those components (or the program of an omit crates
#     line) holds, with all the other components there, under ok and weak (MPL, AFL, ...: they cover their own
#     files, not the program): no GPL, LGPL or other whole-program licence, nor one not known.
# A component of 文件 is the 组件 rows whose name matches it: the names up to （ and up to 的 are the same, or one
# is the other followed by a space or 、. One that matches none fails (crates aside: crates.tsv has their licences).
# 见下文“h5box 自己的部分” as the expression is h5box's own licence (Apache-2.0, MIT; that section says which).
# Only the components of noted may have a licence note (a third column): check.sh checks those otherwise.
function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
function cut(s, sep,   i) { i = index(s, sep); return i ? substr(s, 1, i - 1) : s }
function key(n) { n = cut(cut(n, "（"), "("); gsub(/`/, "", n); return trim(cut(n, "的")) }
function prefix(p, s) { return substr(s, 1, length(p)) == p && (substr(s, length(p) + 1, 1) == " " || substr(s, length(p) + 1, 3) == "、") }
function kmatch(a, b) { return a == b || prefix(a, b) || prefix(b, a) }
function chosen(c,   x) { if (!match(c, /按 [^ ）]+ 用/)) return ""; x = substr(c, RSTART, RLENGTH); sub(/^按 /, "", x); sub(/ 用$/, "", x); return x }
function headlen(c,   i, s, n, k) {
  n = length(c); split("（ ( ； ， 。", s, " ")
  for (k in s) { i = index(c, s[k]); if (i && i - 1 < n) n = i - 1 }
  return n
}
function expr(c) { return trim(substr(c, 1, headlen(c))) }
function branch(x, e,   b, n, i, t) {
  n = split(e, b, / OR /)
  for (i = 1; i <= n; i++) { t = b[i]; gsub(/[()]/, "", t); if (trim(t) == x) return 1 }
  return 0
}
# what of the cell does not hold under the set and its deny list, or "" when it holds
function judge(c, set, deny,   e, r, t, l) {
  e = chosen(c); if (e == "") e = expr(c)
  if (e != own && !spdx(e, set)) return e
  r = substr(c, headlen(c) + 1); l = " " tolower(r) " "
  if (match(l, deny)) return trim(substr(l, RSTART, RLENGTH))
  gsub(/`[^`]*`/, "", r)
  while (match(r, /[A-Za-z][A-Za-z0-9.]*(-[A-Za-z0-9.]+)*-[0-9]+\.[0-9][A-Za-z0-9.+-]*/)) {
    t = substr(r, RSTART, RLENGTH); r = substr(r, RSTART + RLENGTH); sub(/[+.]+$/, "", t)
    if (!(t in set)) return t
  }
  return ""
}
function layer2(r, what,   k, e, j, i, x, w) {
  if ((w = judge(flic[r], OKW, strong)) != "") printf "FAIL %s goes into %s, whose licence is %s\n", what, ffiles[r], w
  k = split(fent[r], e, /, /)
  for (j = 1; j <= k; j++) {
    if (skip(e[j])) continue
    if ((x = chosen(e[j])) != "") { if ((w = judge(x, OKW, strong)) != "") printf "FAIL %s goes into %s, with %s: %s\n", what, ffiles[r], e[j], w; continue }
    for (i = 1; i <= nc; i++) if (!skip(cname[i]) && kmatch(key(e[j]), ckey[i]) && (w = judge(clic[i], OKW, strong)) != "")
      printf "FAIL %s goes into %s, with %s (组件 %s): %s\n", what, ffiles[r], e[j], cname[i], w
  }
}
function skip(e) { return e == "—" || e ~ /crate/ }
BEGIN {
  # ok: lib.sh's CRATES_OK (-v ok) and these, each put here after reading its text in LICENSES/ (LicenseRef-: one
  # that SPDX has no identifier of; 公有领域: a dedication to the public domain)
  ok = ok " LLVM-exception PCRE2-exception CC0-1.0 OFL-1.1 UFL-1.0 FTL bzip2-1.0.6 blessing curl PSF-2.0 CNRI-Python" \
    " MIT-CMU libpng-2.0 Qhull MIT-Modern-Variant MIT-open-group HPND HPND-sell-variant Unicode-TOU" \
    " X11-distribute-modifications-variant Info-ZIP SSH-OpenSSH BlueOak-1.0.0 BSL-1.0 Bitstream-Vera" \
    " LicenseRef-Arev LicenseRef-DEC LicenseRef-matplotlib 公有领域"
  # weak: what covers its own files only, not the program they go into
  weak = "MPL-2.0 AFL-2.1 Artistic-2.0 Vim"
  n = split(ok, a, " "); for (i = 1; i <= n; i++) { OK[a[i]] = 1; OKW[a[i]] = 1 }
  n = split(weak, a, " "); for (i = 1; i <= n; i++) OKW[a[i]] = 1
  n = split(noted, a, " "); for (i = 1; i <= n; i++) NOTED[a[i]] = 1
  own = "见下文“h5box 自己的部分”"
  # remarks that name one of these are not of the set, whatever else they say
  strong = "gpl|general public|affero|sleepycat|cecill|[^a-z]osl[^a-z]|eupl|sspl|[^a-z]qpl|share-?alike|by-sa"
  deny = strong "|[^a-z]mpl|mozilla public|[^a-z]afl|academic free|[^a-z]epl|eclipse public|cddl|artistic|copyleft|ms-rl|[^a-z]rpl|reciprocal"
}
FILENAME == ARGV[1] { no++; okind[no] = $1; oname[no] = $2; onote[no] = (NF >= 3); next }
FILENAME == ARGV[2] { m = split($0, f, "|"); nc++; cname[nc] = trim(f[2]); clic[nc] = trim(f[4]); cdirs[nc] = f[m - 1]; ckey[nc] = key(cname[nc]); next }
{ m = split($0, f, "|"); nf++; ffiles[nf] = trim(f[2]); fent[nf] = trim(f[4]); flic[nf] = trim(f[5]) }
END {
  # "按 X 用": X is a branch of the expression it chooses from
  for (i = 1; i <= nc; i++) if ((x = chosen(clic[i])) != "" && !branch(x, expr(clic[i]))) printf "FAIL 组件 %s: 按 %s 用, which is no branch of %s\n", cname[i], x, expr(clic[i])
  for (r = 1; r <= nf; r++) {
    if ((x = chosen(flic[r])) != "" && !branch(x, expr(flic[r]))) printf "FAIL 文件 %s: 按 %s 用, which is no branch of %s\n", ffiles[r], x, expr(flic[r])
    k = split(fent[r], e, /, /)
    for (j = 1; j <= k; j++) {
      if (skip(e[j])) continue
      hit = 0; br = 0; x = chosen(e[j])
      for (i = 1; i <= nc; i++) if (kmatch(key(e[j]), ckey[i])) { hit = 1; if (x != "" && branch(x, expr(clic[i]))) br = 1 }
      if (!hit) printf "FAIL 文件 %s: %s is the name of no row of 组件\n", ffiles[r], e[j]
      else if (x != "" && !br) printf "FAIL 文件 %s: %s, which is no branch of its 组件 licence\n", ffiles[r], e[j]
    }
  }
  for (o = 1; o <= no; o++) {
    c = oname[o]; delete mine; nm = 0
    if (okind[o] == "upstream") {
      if (onote[o] && c in NOTED) continue
      if (onote[o]) printf "FAIL omit upstream %s has a licence note, which only %s may have\n", c, noted
      what = c
    } else {
      # omit crates <program>: its component (std's is rust), else its row of 文件
      what = "the program " c " (omit crates)"; if (c == "std") c = "rust"
    }
    for (i = 1; i <= nc; i++) if (index(cdirs[i], "`LICENSES/" c "/`")) { mine[++nm] = i
      if (okind[o] == "upstream" && (w = judge(clic[i], OK, deny)) != "") printf "FAIL %s is omitted, but 组件 %s is under %s\n", c, cname[i], w
      if (okind[o] == "crates" && (w = judge(clic[i], OKW, strong)) != "") printf "FAIL %s: 组件 %s is under %s\n", what, cname[i], w
    }
    found = 0
    for (r = 1; r <= nf; r++) {
      in_ = 0
      if (nm == 0) { if (index(ffiles[r], "`" c ".wasm`")) in_ = 1 }
      else { k = split(fent[r], e, /, /); for (j = 1; j <= k; j++) if (!skip(e[j])) for (i = 1; i <= nm; i++) if (kmatch(key(e[j]), ckey[mine[i]])) in_ = 1 }
      if (in_) { found = 1; layer2(r, what) }
    }
    if (!found) printf "FAIL %s is in no row of 文件\n", what
    else printf "%s: %d rows of 组件, layers 1 and 2 checked\n", what, nm
  }
}
