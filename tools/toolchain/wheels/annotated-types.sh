# annotated-types: constraint markers for typing.Annotated (Gt, Le, MultipleOf, Len, ...), which
# pydantic reads. Pure Python: its wheel is taken as the project publishes it
# (tools/toolchain/wheels/build.sh says how). MIT (LICENSE).
version=0.8.0
wheel="https://files.pythonhosted.org/packages/99/91/8acff4f5e50511b911bbccb72b8628a49c68ce14148cd9f6431094859a90/annotated_types-0.8.0-py3-none-any.whl f072f4d804ea359e4eaf198b1af7a8b0943881a87f31bb764f8bf219bb9419e0"

check() {
  python3 - <<'EOF'
import importlib.metadata
from typing import Annotated, get_args
import annotated_types as at

assert importlib.metadata.version("annotated_types") == "0.8.0"
markers = get_args(Annotated[int, at.Gt(0), at.Le(2**63 - 1), at.MultipleOf(3)])[1:]
assert [type(m).__name__ for m in markers] == ["Gt", "Le", "MultipleOf"] and markers[1].le == 2**63 - 1
assert list(at.Len(2, 5)) == [at.MinLen(2), at.MaxLen(5)] and list(at.Interval(gt=1, lt=9)) == [at.Gt(1), at.Lt(9)]
print("annotated-types ok")
EOF
}
