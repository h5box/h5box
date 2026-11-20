# typing-extensions: backports and new additions of the typing module, one module; pydantic,
# pydantic-core and typing-inspection need it. Pure Python: its wheel is taken as the project
# publishes it (tools/toolchain/wheels/build.sh says how). PSF-2.0 (LICENSE).
version=4.16.0
wheel="https://files.pythonhosted.org/packages/49/d3/b8441a820a491ddfc024b0b0cf0393375b75ea13866d9c66727e54c2fc80/typing_extensions-4.16.0-py3-none-any.whl 481caa481374e813c1b176ada14e97f1f67a4539ce9cfeb3f350d78d6370c2e8"

check() {
  python3 - <<'EOF'
import importlib.metadata
import typing_extensions as te

assert importlib.metadata.version("typing_extensions") == "4.16.0"
class Movie(te.TypedDict, total=False):
    title: te.Required[str]
    year: te.ReadOnly[int]

assert Movie.__required_keys__ == {"title"} and Movie.__readonly_keys__ == {"year"}
assert te.get_args(te.Annotated[int, "meta"]) == (int, "meta") and te.Literal[1, 2].__args__ == (1, 2)
missing = te.Sentinel("MISSING")
assert repr(missing) == "MISSING" and missing is not None
print("typing-extensions ok")
EOF
}
