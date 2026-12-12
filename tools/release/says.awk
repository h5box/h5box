# says.awk: awk -v c=<component> -f names.awk -f says.awk <THIRD-PARTY.md> <document>...: each sentence (out of a
# table) of the documents that says the source attachment has that omitted component, as "<file>: <sentence>": one
# that names upstream/<c>/, or one that says the attachment holds, has or carries something (or that it is in the
# attachment), names the component (a part of the name of a 组件 row of LICENSES/<c>/), and says not that it does not.
function flush(   n, i, s, a, k, hit) {
  if (para == "") return
  gsub(/。/, "。\n", para); gsub(/\. /, ".\n", para)
  n = split(para, a, "\n")
  for (i = 1; i <= n; i++) {
    s = trim(a[i]); hit = index(s, "upstream/" c "/")
    if (!hit && s ~ hold && s !~ not) for (k in NAME) if (match(" " s " ", "[^A-Za-z0-9_-]" k "[^A-Za-z0-9_-]")) hit = 1
    if (hit) print FILENAME ": " substr(s, 1, 160)
  }
  para = ""
}
BEGIN {
  hold = "source attachment (holds|has|contains|carries|includes|keeps)|(is|are) (kept )?in the (release's )?source attachment" \
    "|源码附件(里|中)?(有|含|附|带)|(在|进)源码附件"
  not = "does not|doesn't|not hold|不附|不含|没有|不在|left out|leaves? out|略去|omit"
}
FNR == 1 && NR > 1 { flush() }
NR == FNR { if (/^\| / && index($0, "`LICENSES/" c "/`")) { split($0, f, "|"); m = names(f[2], b)
  for (i = 1; i <= m; i++) { gsub(/[.+*?()\[\]^$|\\{}]/, "\\\\&", b[i]); NAME[b[i]] = 1 } }; next }
/^\| / || /^$/ { flush(); next }
{ para = para (para == "" ? "" : " ") $0 }
END { flush() }
