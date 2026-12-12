# guard.awk: check.sh's two layers for what components.tsv's omit lines leave out of the source attachment, as far
# as THIRD-PARTY.md's tables and crates.tsv tell. awk -F '\t' -v ok="$CRATES_OK" -v noted=... -f spdx.awk
# -f names.awk -f guard.awk <omit, hosted and build-only lines> <rows of 组件> <rows of 文件>
# <LICENSES/rust-crates/crates.tsv>; it prints FAIL and what for each problem, and what it checked.
#
# A licence cell is an SPDX expression, up to the first （ ； ， or 。, and remarks after it (a half-width ( is part
# of the expression); "按 X 用" in it (or after a component's name in 文件) says which branch X of the expression's
# outermost OR is used. A cell holds under a set of identifiers when the expression is not empty and is well formed,
# it and X hold (spdx.awk), and the remarks (` is no hiding place) name no licence but these: identifiers of the set
# (versioned or LicenseRef-, in any case), and the phrases of said below; none of the set's deny list either.
#   Layer 1, the component itself: its every row of 组件 (those that give LICENSES/<component>/), and every hosted
#     line of it (a component whose source is in its upstream/ directory), holds under ok, the permissive
#     identifiers (lib.sh's CRATES_OK and those listed below): source-obligation-free. A hosted line marked as-is
#     (the package holds that component's files unmodified, in their source form) may hold under ok and weak instead.
#   Layer 2, what it goes into: every row of 文件 with one of those components (or the program of an omit crates
#     line) holds, with all the other components there, under ok and weak (MPL, AFL, ...: they cover their own
#     files, not the program): no GPL, LGPL or other whole-program licence, nor one not known. The program of an
#     omit crates line has every crate that crates.tsv says is linked into it hold under ok and weak too. A
#     build-only line's component runs only in a build, goes into no file, and so has layer 1 alone.
# A component of 文件 is an entry (", " between entries) split at 、, 与 and commas outside its brackets, each part up
# to 的: the part is the same as a part of the name of a 组件 row taken the same way, or the entry fails. What follows
# 的 in a part is in the name of a row that part names, and each thing the brackets of the entry say (split the same
# way and at ；, without 含 or 加 before it) is in the name of a row the entry names, or the entry fails; the
# brackets are remarks too. An entry of crates linked in (链接的 crate, 链接的 Rust crate: crates.tsv lists them) is
# only remarks.
# A row of 组件 whose source is not upstream/<its LICENSES directory>/ of the attachment nor 不附：<url> (h5box's own,
# under h5box/ or its repository, and crates are neither) has a hosted line of that directory.
# 见下文“h5box 自己的部分” as the expression is h5box's own licence (Apache-2.0, MIT; that section says which).
# Only the components of noted may have a licence note (a third column), and an omit line has at most three.
# A row of 组件 has 7 cells, one of 文件 5: an unescaped | in a cell fails.
# notes <name> <array>: what its brackets say, thing by thing (without `); their number (按 X 用 is none)
function notes(n, a,   k, i, m, b, t) {
  n = brackets(n); gsub(/`/, "", n); gsub(/、| 与 |，|,|；|（|）|\(|\)/, "\n", n)
  k = split(n, b, "\n"); m = 0
  for (i = 1; i <= k; i++) { t = trim(b[i]); sub(/^(含它|含其|含|加)/, "", t); t = trim(t); if (t != "" && t !~ /^按 [^ ]+ 用$/) a[++m] = t }
  return m
}
function chosen(c,   x) { if (!match(c, /按 [^ ）]+ 用/)) return ""; x = substr(c, RSTART, RLENGTH); sub(/^按 /, "", x); sub(/ 用$/, "", x); return x }
function headlen(c,   i, s, n, k) {
  n = length(c); split("（ ； ， 。", s, " ")
  for (k in s) { i = index(c, s[k]); if (i && i - 1 < n) n = i - 1 }
  return n
}
function expr(c) { return trim(substr(c, 1, headlen(c))) }
# outer <expression>: it without brackets round all of it
function outer(e,   d, i, c, n) {
  e = trim(e)
  while (substr(e, 1, 1) == "(" && substr(e, length(e)) == ")") {
    n = length(e); d = 0
    for (i = 1; i < n; i++) { c = substr(e, i, 1); if (c == "(") d++; else if (c == ")" && !--d) return e }
    e = trim(substr(e, 2, n - 2))
  }
  return e
}
# branch <X> <expression>: 1 when X is a branch of its outermost OR (or all of it)
function branch(x, e,   d, i, c, s, n) {
  e = outer(e); n = length(e); d = 0; s = 1
  for (i = 1; i <= n; i++) {
    c = substr(e, i, 1)
    if (c == "(") d++; else if (c == ")") d--
    else if (!d && substr(e, i, 4) == " OR ") { if (outer(substr(e, s, i - s)) == x) return 1; s = i + 4; i += 3 }
  }
  return outer(substr(e, s)) == x
}
# remarks <text> <set> <deny>: what of remarks is not of the set, or ""
function remarks(r, set, deny,   l, t, k, i, n, a, all) {
  gsub(/`/, "", r); l = " " tolower(r) " "
  if (match(l, deny)) return trim(substr(l, RSTART, RLENGTH))
  # paths of the package's licence texts and their names are none
  gsub(/LICENSES\/[^ ，。；（）、]*/, " ", r); gsub(/[A-Za-z0-9_.\/-]*(LICEN[CS]E|COPYING|license\.rst)[A-Za-z0-9_.-]*/, " ", r)
  t = r
  while (match(t, /[Ll][Ii][Cc][Ee][Nn][Ss][Ee][Rr][Ee][Ff]-[A-Za-z0-9.-]*[A-Za-z0-9]|[A-Za-z][A-Za-z0-9.]*(-[A-Za-z0-9.]+)*-[0-9]+\.[0-9][A-Za-z0-9.+-]*/)) {
    l = substr(t, RSTART, RLENGTH); t = substr(t, RSTART + RLENGTH); sub(/[+.]+$/, "", l)
    if (!(l in set)) return l
  }
  for (k = 1; k <= nsaid; k++) {
    n = split(SAIDAS[k], a, " "); all = 1; for (i = 1; i <= n; i++) if (a[i] != "-" && !(a[i] in set)) all = 0
    if (all) while ((i = index(r, SAID[k]))) r = substr(r, 1, i - 1) " " substr(r, i + length(SAID[k]))
  }
  if (match(tolower(r), licence)) return "a licence of no list: " trim(r)
  return ""
}
# what of the cell does not hold under the set and its deny list, or "" when it holds; X, when given, is the branch
# chosen instead of the cell's own
function judge(c, set, deny, x,   e) {
  if (x == "") x = chosen(c); e = expr(c)
  if (e == "") return "no licence (the expression is empty)"
  if (x != "" && !branch(x, e)) return "按 " x " 用, which is no branch of " e
  if (e != own && !spdx(e, set)) return e
  if (x != "" && !spdx(x, set)) return x
  return remarks(substr(c, headlen(c) + 1), set, deny)
}
function crates(e) { return e ~ /链接的( Rust)? crate/ }
function gives(i, c) { return index(cdirs[i], "`LICENSES/" c "/`") }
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
    x = chosen(e[j]); n = names(e[j], q)
    for (p = 1; p <= n; p++) { h = hit(q[p]); for (i = 1; i <= h; i++) if ((w = judge(clic[hits[i]], OKW, strong, x)) != "")
      printf "FAIL %s goes into %s, with %s (组件 %s): %s\n", what, ffiles[r], q[p], cname[hits[i]], w }
  }
}
BEGIN {
  # ok: lib.sh's CRATES_OK (-v ok) and these, each put here after reading its text in LICENSES/ (LicenseRef-: one
  # that SPDX has no identifier of; 公有领域: a dedication to the public domain; Ubuntu-font-1.0 is UFL-1.0's
  # other name, a font's licence with no term of source, as OFL)
  ok = ok " LLVM-exception PCRE2-exception CC0-1.0 OFL-1.1 UFL-1.0 Ubuntu-font-1.0 FTL bzip2-1.0.6 blessing curl" \
    " PSF-2.0 CNRI-Python MIT-CMU libpng-2.0 Qhull MIT-Modern-Variant MIT-open-group HPND HPND-sell-variant" \
    " Unicode-TOU X11-distribute-modifications-variant Info-ZIP SSH-OpenSSH BlueOak-1.0.0 BSL-1.0 Bitstream-Vera" \
    " MIT-0 LicenseRef-Arev LicenseRef-DEC LicenseRef-matplotlib 公有领域"
  # weak: what covers its own files only, not the program they go into
  weak = "MPL-2.0 AFL-2.1 Artistic-2.0 Vim"
  n = split(ok, a, " "); for (i = 1; i <= n; i++) { OK[a[i]] = 1; OKW[a[i]] = 1 }
  n = split(weak, a, " "); for (i = 1; i <= n; i++) OKW[a[i]] = 1
  n = split(noted, a, " "); for (i = 1; i <= n; i++) NOTED[a[i]] = 1
  own = "见下文“h5box 自己的部分”"
  # remarks that name one of these are not of the set, whatever else they say: strong is ok and weak's, deny ok's
  # (strong, the names of weak's licences and those like them)
  strong = "gpl|general public|affero|sleepycat|cecill|[^a-z]osl[^a-z]|eupl|sspl|[^a-z]qpl|share-?alike|by-sa|by-nc" \
    "|non-?commercial|[^a-z]fdl|专有|proprietary"
  deny = strong "|[^a-z]mpl|mozilla public|[^a-z]afl|academic free|artistic|[^a-z]vim[^a-z]|[^a-z]epl|eclipse public" \
    "|[^a-z]cpl|common public|cddl|ruby|copyleft|ms-rl|[^a-z]rpl|reciprocal"
  # what in remarks speaks of a licence; said: the phrases of remarks that do, each = the identifiers it is (all in
  # the set, or - for one that is of every set: a pointer to texts or notices that were read, or a licence read and
  # found permissive), each put here after reading what it names in LICENSES/; longer ones first
  licence = "许可|licen[cs]e|copyright|版权|条款|terms|cc[ -]by|creative commons"
  n = split("Academic Free License 2.1=AFL-2.1|Bitstream Vera 与 Arev 的字体许可=Bitstream-Vera LicenseRef-Arev" \
    "|DEC 的许可=LicenseRef-DEC|matplotlib 的许可=LicenseRef-matplotlib|CC BY 3.0=-|SCOWL 许可=-" \
    "|Copyright 2024 SWC contributors=-|列的部分另按各自的许可=-|另有许可，见“说明”=-|各自的许可在包里=-" \
    "|独立的版权与许可原文=-|许可原文=-|许可文件=-|许可说明=-|许可清单=-", a, "|")
  for (i = 1; i <= n; i++) { k = index(a[i], "="); SAID[i] = substr(a[i], 1, k - 1); SAIDAS[i] = substr(a[i], k + 1) }
  nsaid = n
}
FILENAME == ARGV[1] && $1 == "hosted" { nh++; hhost[nh] = $2; hname[nh] = $3; hlic[nh] = $4; hasis[nh] = ($7 == "as-is"); HOSTED[$3] = 1; next }
FILENAME == ARGV[1] && $1 == "build-only" { BUILD[$2] = 1; next }
FILENAME == ARGV[1] { no++; okind[no] = $1; oname[no] = $2; onote[no] = (NF >= 3); ocols[no] = NF; next }
FILENAME == ARGV[2] { m = split($0, f, "|"); nc++; cname[nc] = trim(f[2]); clic[nc] = trim(f[4]); cdirs[nc] = f[m - 1]; csrc[nc] = trim(f[6])
  cfull[nc] = cname[nc]; gsub(/`/, "", cfull[nc]); gsub(/`/, "", csrc[nc])
  cdir[nc] = match(cdirs[nc], /`LICENSES\/[^\/`]+\//) ? substr(cdirs[nc], RSTART + 10, RLENGTH - 11) : ""
  if (m != 9) printf "FAIL 组件 %s: %d cells, not 7 (a | in a cell?)\n", cname[nc], m - 2
  next }
FILENAME == ARGV[3] { m = split($0, f, "|"); nf++; ffiles[nf] = trim(f[2]); fent[nf] = trim(f[4]); flic[nf] = trim(f[5])
  if (m != 7) printf "FAIL 文件 %s: %d cells, not 5 (a | in a cell?)\n", ffiles[nf], m - 2
  next }
!/^#/ { nk++; kname[nk] = $1 " " $2; klic[nk] = $3; kprog[nk] = "," $4 "," }
END {
  # "按 X 用": X is a branch of the expression it chooses from
  for (i = 1; i <= nc; i++) if ((x = chosen(clic[i])) != "" && !branch(x, expr(clic[i]))) printf "FAIL 组件 %s: 按 %s 用, which is no branch of %s\n", cname[i], x, expr(clic[i])
  # where a component's source is
  for (i = 1; i <= nc; i++) {
    s = csrc[i]; d = cdir[i]
    if ((d != "" && index(s, "upstream/" d "/")) || s ~ /^不附：/ || s ~ /^h5box(\/| 仓库)/ || crates(cname[i]) || d in HOSTED) continue
    printf "FAIL 组件 %s: its source is neither upstream/%s/ nor 不附：<url>, and no hosted line names %s\n", cname[i], d, d
  }
  for (r = 1; r <= nf; r++) {
    if ((x = chosen(flic[r])) != "" && !branch(x, expr(flic[r]))) printf "FAIL 文件 %s: 按 %s 用, which is no branch of %s\n", ffiles[r], x, expr(flic[r])
    k = split(fent[r], e, /, /)
    for (j = 1; j <= k; j++) {
      if (e[j] == "—" || crates(e[j])) continue
      x = chosen(e[j]); n = parts(e[j], q, de); delete rows
      if (n == 0) printf "FAIL 文件 %s: %s names no component\n", ffiles[r], e[j]
      for (p = 1; p <= n; p++) {
        h = hit(q[p]); br = 0; in_ = (de[p] == "")
        for (i = 1; i <= h; i++) { rows[hits[i]] = 1; if (x != "" && branch(x, expr(clic[hits[i]]))) br = 1; if (!in_ && index(cfull[hits[i]], de[p])) in_ = 1 }
        if (!h) printf "FAIL 文件 %s: %s (of %s) is the name of no row of 组件\n", ffiles[r], q[p], e[j]
        else if (x != "" && !br) printf "FAIL 文件 %s: %s, which is no branch of its 组件 licence\n", ffiles[r], e[j]
        else if (!in_) printf "FAIL 文件 %s: %s (的 in %s) is in the name of no 组件 row of %s\n", ffiles[r], de[p], e[j], q[p]
      }
      t = notes(e[j], tn)
      for (p = 1; p <= t; p++) { in_ = 0; for (i in rows) if (index(cfull[i], tn[p])) in_ = 1
        if (!in_) printf "FAIL 文件 %s: %s (in the brackets of %s) is in the name of no 组件 row it names\n", ffiles[r], tn[p], e[j] }
    }
  }
  for (c in BUILD) { in_ = 0; for (i = 1; i <= nc; i++) if (gives(i, c)) in_ = 1; if (!in_) printf "FAIL build-only %s: no row of 组件 gives LICENSES/%s/\n", c, c }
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
    for (i = 1; i <= nc; i++) if (gives(i, c)) { mine[++nm] = i
      if (okind[o] == "upstream" && (w = judge(clic[i], OK, deny)) != "") printf "FAIL %s is omitted, but 组件 %s is under %s\n", c, cname[i], w
      if (okind[o] == "crates" && (w = judge(clic[i], OKW, strong)) != "") printf "FAIL %s: 组件 %s is under %s\n", what, cname[i], w
    }
    nhost = 0
    if (okind[o] == "upstream") for (i = 1; i <= nh; i++) if (hhost[i] == c) {
      nhost++; w = hasis[i] ? judge(hlic[i], OKW, strong) : judge(hlic[i], OK, deny)
      if (w != "") printf "FAIL %s is omitted, and so is %s, whose source is in it%s, under %s\n", c, hname[i], hasis[i] ? " (as-is)" : "", w
      for (j = 1; j <= nc; j++) if (gives(j, hname[i])) {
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
    if (found && c in BUILD) printf "FAIL %s is build-only, but goes into a row of 文件\n", what
    else if (c in BUILD) printf "%s: %d rows of 组件, %d hosted, layer 1 checked; only a build runs it\n", what, nm, nhost
    else if (!found) printf "FAIL %s is in no row of 文件\n", what
    else printf "%s: %d rows of 组件, %d hosted, layers 1 and 2 checked\n", what, nm, nhost
  }
}
