# pyparsing: parsers built from grammar objects in Python; matplotlib's mathtext and its font
# configuration patterns parse with it. Pure Python: its wheel is taken as the project publishes it
# (tools/toolchain/wheels/build.sh says how). MIT (LICENSE).
version=3.3.3
wheel="https://files.pythonhosted.org/packages/38/bb/d215ee7c73b61497b28a5503f9f53523f294fcc936762b7caf90e0c1c2b5/pyparsing-3.3.3-py3-none-any.whl ece8c00a69cf01b45d0b1dedabb469c90d8caf996d4fda40f147627a122849a4"

# Arithmetic with precedence, parse actions and results names, and a parse error with its place.
check() {
  python3 - <<'EOF'
import operator
import pyparsing as pp

assert pp.__version__ == "3.3.3", pp.__version__
number = pp.common.number
ops = {"+": operator.add, "-": operator.sub, "*": operator.mul, "/": operator.truediv}
def fold(t):
    t = t[0]
    value = t[0]
    for op, x in zip(t[1::2], t[2::2]):
        value = ops[op](value, x)
    return value
expr = pp.infix_notation(number, [(pp.one_of("* /"), 2, pp.OpAssoc.LEFT, fold), (pp.one_of("+ -"), 2, pp.OpAssoc.LEFT, fold)])
assert expr.parse_string("2 + 3 * (4 - 1.5) / 5", parse_all=True)[0] == 3.5
assignment = pp.Word(pp.alphas)("name") + pp.Suppress("=") + pp.common.integer("value")
r = assignment.parse_string("width = 640")
assert r.name == "width" and r.value == 640 and r.as_dict() == {"name": "width", "value": 640}, r.dump()
try:
    expr.parse_string("2 + * 3", parse_all=True)
    raise AssertionError("no error")
except pp.ParseException as e:
    assert e.loc == 4 and "Expected number" in str(e), (e.loc, e)
print("pyparsing ok")
EOF
}
