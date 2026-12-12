# guard.awk: check.sh's two layers for what components.tsv's omit lines leave out of the source attachment, as far
# as THIRD-PARTY.md's tables and crates.tsv tell. awk -F '\t' -v ok="$CRATES_OK" -v noted=... -f spdx.awk -f guard.awk
# <omit and hosted lines> <rows of 组件> <rows of 文件> <LICENSES/rust-crates/crates.tsv>; it prints FAIL and what
# for each problem, and what it checked.
#
# A licence cell is an SPDX expression, up to the first （ ； ， or 。, and remarks after it (a half-width ( is part
# of the expression); "按 X 用" in it (or after a component's name in 文件) says which branch X of the expression's
# OR is used, and X must be one. A cell holds under a set of identifiers when the expression (or X) is not empty and
# holds (spdx.awk), every versioned or LicenseRef- identifier of the remarks (outside `code`) is in the set too, and
# the remarks name no licence of the set's deny list.
#   Layer 1, the component itself: its every row of 组件 (those that give LICENSES/<component>/), and every hosted
#     line of it (a component whose source is in its upstream/ directory), holds under ok, the permissive
#     identifiers (lib.sh's CRATES_OK and those listed below): source-obligation-free. A hosted line marked as-is
#     (the package holds that component's files unmodified, in their source form) may hold under ok and weak instead.
#   Layer 2, what it goes into: every row of 文件 with one of those components (or the program of an omit crates
#     line) holds, with all the other components there, under ok and weak (MPL, AFL, ...: they cover their own
#     files, not the program): no GPL, LGPL or other whole-program licence, nor one not known. The program of an
#     omit crates line has every crate that crates.tsv says is linked into it hold under ok and weak too.
# A component of 文件 is an entry (", " between entries) without what is in brackets, split at 、, 与 and commas,
# each part up to 的: the part is the same as a part of the name of a 组件 row taken the same way, or the entry
# fails. What is in an entry's brackets is remarks, held as a cell's are under ok and weak. An entry about crates
# (crates.tsv lists them) is only remarks.
# 见下文“h5box 自己的部分” as the expression is h5box's own licence (Apache-2.0, MIT; that section says which).
# Only the components of noted may have a licence note (a third column), and an omit line has at most three.
function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
function cut(s, sep,   i) { i = index(s, sep); return i ? substr(s, 1, i - 1) : s }
# split <name>: what is in its （） and () into BR, the rest (without `) into OUT; brackets nest
function split_(n,   d, i, k, t, best, bt, toks) {
  OUT = ""; BR = ""; d = 0; split("（ ） ( )", toks, " ")
  while (1) {
    best = 0
    for (k = 1; k <= 4; k++) { i = index(n, toks[k]); if (i && (!best || i < best)) { best = i; bt = k } }
    if (!best) { if (d) BR = BR n; else OUT = OUT n; break }
    t = substr(n, 1, best - 1); if (d) BR = BR t; else OUT = OUT t
    n = substr(n, best + length(toks[bt]))
    if (bt % 2) { if (d) BR = BR toks[bt]; d++ } else if (d) { d--; BR = BR (d ? toks[bt] : " ") }
  }
  gsub(/`/, "", OUT)
}
function unbracket(n) { split_(n); return OUT }
function brackets(n) { split_(n); return BR }
# names <name> <array>: the parts of a name, each up to 的, into the array; their number
function names(n, a,   k, i, m, b) {
  n = unbracket(n); gsub(/、| 与 |，|,/, "\n", n)
  k = split(n, b, "\n"); m = 0
  for (i = 1; i <= k; i++) { b[i] = trim(cut(b[i], "的")); if (b[i] != "") a[++m] = b[i] }
  return m
}
function chosen(c,   x) { if (!match(c, /按 [^ ）]+ 用/)) return ""; x = substr(c, RSTART, RLENGTH); sub(/^按 /, "", x); sub(/ 用$/, "", x); return x }
function headlen(c,   i, s, n, k) {
  n = length(c); split("（ ； ， 。", s, " ")
  for (k in s) { i = index(c, s[k]); if (i && i - 1 < n) n = i - 1 }
  return n
}
function expr(c) { return trim(substr(c, 1, headlen(c))) }
function branch(x, e,   b, n, i, t) {
  n = split(e, b, / OR /)
  for (i = 1; i <= n; i++) { t = b[i]; gsub(/[()]/, "", t); if (trim(t) == x) return 1 }
  return 0
}
# remarks <text> <set> <deny>: what of remarks is not of the set, or ""
function remarks(r, set, deny,   l, t) {
  l = " " tolower(r) " "
  if (match(l, deny)) return trim(substr(l, RSTART, RLENGTH))
  gsub(/`[^`]*`/, "", r)
  while (match(r, /LicenseRef-[A-Za-z0-9.-]*[A-Za-z0-9]|[A-Za-z][A-Za-z0-9.]*(-[A-Za-z0-9.]+)*-[0-9]+\.[0-9][A-Za-z0-9.+-]*/)) {
    t = substr(r, RSTART, RLENGTH); r = substr(r, RSTART + RLENGTH); sub(/[+.]+$/, "", t)
    if (!(t in set)) return t
  }
  return ""
}
# what of the cell does not hold under the set and its deny list, or "" when it holds
function judge(c, set, deny,   e) {
  e = chosen(c); if (e == "") e = expr(c)
  if (e == "") return "no licence (the expression is empty)"
  if (e != own && !spdx(e, set)) return e
  return remarks(substr(c, headlen(c) + 1), set, deny)
}
function crates(e) { return e ~ /crate/ }
# hit <part>: the 组件 rows with that part in their names, into hits[]; their number
function hit(p,   i, j, k, a, n) {
  n = 0
  for (i = 1; i <= nc; i++) if (!crates(cname[i])) { k = names(cname[i], a); for (j = 1; j <= k; j++) if (a[j] == p) { hits[++n] = i; break } }
  return n
}
function layer2(r, what,   k, e, j, i, x, w, q, p, n, h) {
  if ((w = judge(flic[r], OKW, strong)) != "") printf "FAIL %s goes into %s, whose licence is %s\n", what, ffiles[r], w
  k = split(fent[r], e, /, /)
  for (j = 1; j <= k; j++) {
    if (e[j] == "—") continue
    if ((w = remarks(crates(e[j]) ? e[j] : brackets(e[j]), OKW, strong)) != "") printf "FAIL %s goes into %s, with %s: %s\n", what, ffiles[r], e[j], w
    if (crates(e[j])) continue
    if ((x = chosen(e[j])) != "") { if ((w = judge(x, OKW, strong)) != "") printf "FAIL %s goes into %s, with %s: %s\n", what, ffiles[r], e[j], w; continue }
    n = names(e[j], q)
    for (p = 1; p <= n; p++) { h = hit(q[p]); for (i = 1; i <= h; i++) if ((w = judge(clic[hits[i]], OKW, strong)) != "")
      printf "FAIL %s goes into %s, with %s (组件 %s): %s\n", what, ffiles[r], q[p], cname[hits[i]], w }
  }
}
BEGIN {
  # ok: lib.sh's CRATES_OK (-v ok) and these, each put here after reading its text in LICENSES/ (LicenseRef-: one
  # that SPDX has no identifier of; 公有领域: a dedication to the public domain)
  ok = ok " LLVM-exception PCRE2-exception CC0-1.0 OFL-1.1 UFL-1.0 FTL bzip2-1.0.6 blessing curl PSF-2.0 CNRI-Python" \
    " MIT-CMU libpng-2.0 Qhull MIT-Modern-Variant MIT-open-group HPND HPND-sell-variant Unicode-TOU" \
    " X11-distribute-modifications-variant Info-ZIP SSH-OpenSSH BlueOak-1.0.0 BSL-1.0 Bitstream-Vera MIT-0" \
    " LicenseRef-Arev LicenseRef-DEC LicenseRef-matplotlib 公有领域"
  # weak: what covers its own files only, not the program they go into (Ubuntu-font-1.0: a font's, as OFL is)
  weak = "MPL-2.0 AFL-2.1 Artistic-2.0 Vim Ubuntu-font-1.0"
  n = split(ok, a, " "); for (i = 1; i <= n; i++) { OK[a[i]] = 1; OKW[a[i]] = 1 }
  n = split(weak, a, " "); for (i = 1; i <= n; i++) OKW[a[i]] = 1
  n = split(noted, a, " "); for (i = 1; i <= n; i++) NOTED[a[i]] = 1
  own = "见下文“h5box 自己的部分”"
  # remarks that name one of these are not of the set, whatever else they say: strong is ok and weak's, deny ok's
  # (strong, the names of weak's licences and those like them)
  strong = "gpl|general public|affero|sleepycat|cecill|[^a-z]osl[^a-z]|eupl|sspl|[^a-z]qpl|share-?alike|by-sa|by-nc|non-?commercial"
  deny = strong "|[^a-z]mpl|mozilla public|[^a-z]afl|academic free|artistic|[^a-z]vim[^a-z]|ubuntu font|[^a-z]epl|eclipse public" \
    "|[^a-z]cpl|common public|cddl|ruby|copyleft|ms-rl|[^a-z]rpl|reciprocal"
}
FILENAME == ARGV[1] && $1 == "hosted" { nh++; hhost[nh] = $2; hname[nh] = $3; hlic[nh] = $4; hasis[nh] = ($6 == "as-is"); next }
FILENAME == ARGV[1] { no++; okind[no] = $1; oname[no] = $2; onote[no] = (NF >= 3); ocols[no] = NF; next }
FILENAME == ARGV[2] { m = split($0, f, "|"); nc++; cname[nc] = trim(f[2]); clic[nc] = trim(f[4]); cdirs[nc] = f[m - 1]; next }
FILENAME == ARGV[3] { m = split($0, f, "|"); nf++; ffiles[nf] = trim(f[2]); fent[nf] = trim(f[4]); flic[nf] = trim(f[5]); next }
!/^#/ { nk++; kname[nk] = $1 " " $2; klic[nk] = $3; kprog[nk] = "," $4 "," }
END {
  # "按 X 用": X is a branch of the expression it chooses from
  for (i = 1; i <= nc; i++) if ((x = chosen(clic[i])) != "" && !branch(x, expr(clic[i]))) printf "FAIL 组件 %s: 按 %s 用, which is no branch of %s\n", cname[i], x, expr(clic[i])
  for (r = 1; r <= nf; r++) {
    if ((x = chosen(flic[r])) != "" && !branch(x, expr(flic[r]))) printf "FAIL 文件 %s: 按 %s 用, which is no branch of %s\n", ffiles[r], x, expr(flic[r])
    k = split(fent[r], e, /, /)
    for (j = 1; j <= k; j++) {
      if (e[j] == "—" || crates(e[j])) continue
      x = chosen(e[j]); n = names(e[j], q)
      if (n == 0) printf "FAIL 文件 %s: %s names no component\n", ffiles[r], e[j]
      for (p = 1; p <= n; p++) {
        h = hit(q[p]); br = 0
        for (i = 1; i <= h; i++) if (x != "" && branch(x, expr(clic[hits[i]]))) br = 1
        if (!h) printf "FAIL 文件 %s: %s (of %s) is the name of no row of 组件\n", ffiles[r], q[p], e[j]
        else if (x != "" && !br) printf "FAIL 文件 %s: %s, which is no branch of its 组件 licence\n", ffiles[r], e[j]
      }
    }
  }
  for (o = 1; o <= no; o++) {
    c = oname[o]; delete mine; nm = 0
    if (ocols[o] > 3) printf "FAIL omit %s %s has %d columns, not 2 or 3\n", okind[o], c, ocols[o]
    if (okind[o] == "upstream") {
      if (ocols[o] == 3 && c in NOTED) continue
      if (onote[o]) printf "FAIL omit upstream %s has a licence note, which only %s may have\n", c, noted
      what = c
    } else {
      # omit crates <program>: the crates linked into it; its component (std's is rust), else its row of 文件
      what = "the program " c " (omit crates)"; nl = 0
      for (i = 1; i <= nk; i++) if (index(kprog[i], "," c ",")) { nl++; if (!spdx(klic[i], OKW)) printf "FAIL %s links the crate %s, under %s\n", what, kname[i], klic[i] }
      if (!nl) printf "FAIL %s: crates.tsv has no crate linked into it\n", what
      if (c == "std") c = "rust"
    }
    for (i = 1; i <= nc; i++) if (index(cdirs[i], "`LICENSES/" c "/`")) { mine[++nm] = i
      if (okind[o] == "upstream" && (w = judge(clic[i], OK, deny)) != "") printf "FAIL %s is omitted, but 组件 %s is under %s\n", c, cname[i], w
      if (okind[o] == "crates" && (w = judge(clic[i], OKW, strong)) != "") printf "FAIL %s: 组件 %s is under %s\n", what, cname[i], w
    }
    nhost = 0
    if (okind[o] == "upstream") for (i = 1; i <= nh; i++) if (hhost[i] == c) {
      nhost++; w = hasis[i] ? judge(hlic[i], OKW, strong) : judge(hlic[i], OK, deny)
      if (w != "") printf "FAIL %s is omitted, and so is %s, whose source is in it%s, under %s\n", c, hname[i], hasis[i] ? " (as-is)" : "", w
      for (j = 1; j <= nc; j++) if (index(cdirs[j], "`LICENSES/" hname[i] "/`")) {
        w = hasis[i] ? judge(clic[j], OKW, strong) : judge(clic[j], OK, deny)
        if (w != "") printf "FAIL %s is omitted, and so is %s, whose source is in it%s: 组件 %s is under %s\n", c, hname[i], hasis[i] ? " (as-is)" : "", cname[j], w
      }
    }
    found = 0
    for (r = 1; r <= nf; r++) {
      in_ = 0
      if (nm == 0) { if (index(ffiles[r], "`" c ".wasm`")) in_ = 1 }
      else { k = split(fent[r], e, /, /); for (j = 1; j <= k; j++) if (e[j] != "—" && !crates(e[j])) { n = names(e[j], q)
        for (p = 1; p <= n; p++) for (i = 1; i <= nm; i++) { t = names(cname[mine[i]], a); for (m = 1; m <= t; m++) if (a[m] == q[p]) in_ = 1 } } }
      if (in_) { found = 1; layer2(r, what) }
    }
    # a component that a build only runs (its name says 构建时) goes into no file
    if (!found) for (i = 1; i <= nm; i++) if (index(brackets(cname[mine[i]]), "构建时")) found = 2
    if (!found) printf "FAIL %s is in no row of 文件\n", what
    else if (found == 2) printf "%s: %d rows of 组件, %d hosted, layer 1 checked; only a build runs it\n", what, nm, nhost
    else printf "%s: %d rows of 组件, %d hosted, layers 1 and 2 checked\n", what, nm, nhost
  }
}
