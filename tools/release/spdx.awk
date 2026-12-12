# spdx.awk: spdx(<expression>, <set>) is 1 when the SPDX expression holds under the identifiers that are keys of
# <set> (an OR holds when one of its branches does, an AND when all its parts do; a / is taken as AND; X WITH Y
# holds when X does and Y is in <set> too), else 0. With -v lines=1 -v ok="<identifiers>" it prints that of each
# input line, a 1 or 0 a line (lib.sh: spdx_lines). check.sh's guard.awk uses it with its own sets.
function spdx_flat(e,   o, a, n, i, m, j, all) {
  n = split(e, o, / OR /)
  for (i = 1; i <= n; i++) { m = split(o[i], a, / AND /); all = 1; for (j = 1; j <= m; j++) if (a[j] != "1") all = 0; if (all) return 1 }
  return 0
}
function spdx(x, set,   e, i, n, t, tok) {
  gsub(/\//, " AND ", x); gsub(/\(/, " ( ", x); gsub(/\)/, " ) ", x)
  n = split(x, tok, " "); e = ""
  for (i = 1; i <= n; i++) {
    t = tok[i]
    if (t == "WITH") { i++; if (!(tok[i] in set)) { sub(/[^ ]+ $/, "", e); e = e "0 " }; continue }
    # an identifier with + (or later; SPDX's old form) is taken as itself
    if (t != "AND" && t != "OR" && t != "(" && t != ")") { sub(/\+$/, "", t); t = (t in set) ? 1 : 0 }
    e = e t " "
  }
  while (match(e, /\( [^()]*\)/)) e = substr(e, 1, RSTART - 1) spdx_flat(substr(e, RSTART + 2, RLENGTH - 4)) substr(e, RSTART + RLENGTH)
  sub(/ +$/, "", e)
  return spdx_flat(e)
}
BEGIN { if (lines) { n = split(ok, l, " "); for (i = 1; i <= n; i++) YES[l[i]] = 1 } }
lines { print spdx($0, YES) }
