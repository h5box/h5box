# typing-inspection: runtime inspection of type annotations, which pydantic uses; it needs
# typing-extensions. Pure Python: its wheel is taken as the project publishes it
# (tools/toolchain/wheels/build.sh says how). MIT (LICENSE).
version=0.4.5
wheel="https://files.pythonhosted.org/packages/de/0c/ea2544850a7c135e15033a5c7a8e7211136184b7ae63e2239d557c2b3019/typing_inspection-0.4.5-py3-none-any.whl bc210535442b39e1bf2805e0c7a17dfd6a4ace760c84c7f7d16245d23a6b1c39"

check() {
  python3 - <<'EOF'
import importlib.metadata
from typing import Annotated, ClassVar, Final, Literal
from typing_inspection import introspection, typing_objects

assert importlib.metadata.version("typing_inspection") == "0.4.5"
info = introspection.inspect_annotation(Final[Annotated[int, "meta"]], annotation_source=introspection.AnnotationSource.CLASS)
assert info.type is int and info.qualifiers == {"final"} and info.metadata == ["meta"], info
assert typing_objects.is_classvar(ClassVar) and typing_objects.is_literal(Literal) and not typing_objects.is_final(int)
print("typing-inspection ok")
EOF
}
