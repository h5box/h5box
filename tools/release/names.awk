# names.awk: how guard.awk and says.awk take a name of THIRD-PARTY.md's tables apart (awk -f names.awk -f ...).
function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
# split <name>: what is in its （） and () into BR (、 between brackets), the rest (without `) into OUT
function split_(n,   d, i, k, t, best, bt, toks) {
  OUT = ""; BR = ""; d = 0; split("（ ） ( )", toks, " ")
  while (1) {
    best = 0
    for (k = 1; k <= 4; k++) { i = index(n, toks[k]); if (i && (!best || i < best)) { best = i; bt = k } }
    if (!best) { if (d) BR = BR n; else OUT = OUT n; break }
    t = substr(n, 1, best - 1); if (d) BR = BR t; else OUT = OUT t
    n = substr(n, best + length(toks[bt]))
    if (bt % 2) { if (d) BR = BR toks[bt]; d++ } else if (d) { d--; BR = BR (d ? toks[bt] : "、") }
  }
  gsub(/`/, "", OUT)
}
function unbracket(n) { split_(n); return OUT }
function brackets(n) { split_(n); return BR }
# parts <name> <base> <rest>: the parts of a name, each up to 的 into base, what follows 的 into rest; their number
function parts(n, a, d,   k, i, j, m, b, t) {
  n = unbracket(n); gsub(/、| 与 |，|,/, "\n", n)
  k = split(n, b, "\n"); m = 0
  for (i = 1; i <= k; i++) {
    j = index(b[i], "的"); t = trim(j ? substr(b[i], 1, j - 1) : b[i])
    if (t != "") { a[++m] = t; d[m] = j ? trim(substr(b[i], j + length("的"))) : "" }
  }
  return m
}
function names(n, a,   d) { return parts(n, a, d) }
