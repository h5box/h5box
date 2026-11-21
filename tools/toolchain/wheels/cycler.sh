# cycler: composable cycles of keyword arguments; matplotlib's property cycle (axes.prop_cycle) is
# one. Pure Python: its wheel is taken as the project publishes it (tools/toolchain/wheels/build.sh
# says how). BSD-3-Clause (LICENSE).
version=0.12.1
wheel="https://files.pythonhosted.org/packages/e7/05/c19819d5e3d95294a6f5947fb9b9629efb316b96de511b418c53d245aae6/cycler-0.12.1-py3-none-any.whl 85cef7cff222d8644161529808465972e51340599459b8ac3ccbac5a854e0d30"

check() {
  python3 - <<'EOF'
import itertools
import cycler
from cycler import cycler as cy

assert cycler.__version__ == "0.12.1", cycler.__version__
c = cy(color=list("rgb")) + cy(lw=[1, 2, 3])
assert list(c) == [{"color": "r", "lw": 1}, {"color": "g", "lw": 2}, {"color": "b", "lw": 3}], list(c)
p = cy(color="rg") * cy(ls=["-", "--"])
assert len(p) == 4 and p.by_key() == {"color": ["r", "r", "g", "g"], "ls": ["-", "--", "-", "--"]}, p.by_key()
assert [d["color"] for d in itertools.islice(c(), 5)] == list("rgbrg") and c[1:].keys == {"color", "lw"}
print("cycler ok")
EOF
}
