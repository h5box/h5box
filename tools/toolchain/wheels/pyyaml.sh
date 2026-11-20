# PyYAML with its C extension yaml._yaml: Cython bindings to libyaml (yaml.CLoader,
# CSafeLoader, CDumper, ...), which this recipe builds from its own release and links
# into the extension, so the wheel needs no libyaml in the box. Without the extension
# PyYAML falls back to pure Python (yaml.__with_libyaml__ is False): PYYAML_FORCE_LIBYAML
# makes the build fail instead. A recipe for tools/toolchain/wheels/build.sh, which says
# what each part is. PyYAML: MIT (LICENSE); libyaml: MIT (License).
version=6.0.3
libyaml=0.2.5
sources="
https://files.pythonhosted.org/packages/05/8e/961c0007c59b8dd7729d542c61a4d537767a59645b82a0b521206e1e25c2/pyyaml-6.0.3.tar.gz d76623373421df22fb4cf8817020cbb7ef15c725b9d5e45f17e189bfc384190f
https://github.com/yaml/libyaml/releases/download/0.2.5/yaml-0.2.5.tar.gz c642ae9b75fee120b2d96c712538bd2cf283228d2337df2cf2988e3c02678ef4
https://files.pythonhosted.org/packages/ef/55/6dc6d6bb953bdfc52519a0059592c52b6e3b8ad51cf8256dffceb55b0610/setuptools-84.2.1-py3-none-any.whl ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
https://files.pythonhosted.org/packages/9d/55/088578d75bc8dbcbc535af04b1d596ff227ca756dd74f9d3c1c526f955d0/cython-3.3.1-py3-none-any.whl 61abc7feedd20dac6c4ff7ab3a30e17136a067b242ab9253e2b4a6d9a72c2b61
"
asyncify=no

build() {
  # libyaml as a static library of position-independent code (its eight sources; the
  # version macros are what its configure would write into config.h). Its functions are
  # hidden: linked into the extension, not exported by it.
  unpack "yaml-$libyaml.tar.gz"
  mkdir -p libyaml/include libyaml/lib
  for f in api dumper emitter loader parser reader scanner writer; do
    wali-cc -O2 -fPIC -fvisibility=hidden -DYAML_VERSION_MAJOR=0 -DYAML_VERSION_MINOR=2 -DYAML_VERSION_PATCH=5 \
      -DYAML_VERSION_STRING="\"$libyaml\"" -I"yaml-$libyaml/include" -c "yaml-$libyaml/src/$f.c" -o "libyaml/$f.o"
  done
  llvm-ar rcs libyaml/lib/libyaml.a libyaml/*.o
  cp "yaml-$libyaml/include/yaml.h" libyaml/include/
  # PyYAML's setup.py takes the paths through its build backend's pyyaml_build_config.
  unpack "pyyaml-$version.tar.gz"
  PYYAML_FORCE_CYTHON=1 PYYAML_FORCE_LIBYAML=1 pip_wheel "pyyaml-$version" \
    -C pyyaml_build_config="{\"include_dirs\": [\"$work/libyaml/include\"], \"library_dirs\": [\"$work/libyaml/lib\"]}"
}

# The C loader and dumper: a round trip, what they read and write against the pure-Python
# ones, an error with its position, and the bound libyaml's version.
check() {
  python3 - <<'EOF'
import yaml
from yaml import _yaml

assert _yaml.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), _yaml.__file__
assert yaml.__with_libyaml__ and _yaml.get_version_string() == "0.2.5", _yaml.get_version_string()
doc = {"name": "h5box", "list": [1, 2.5, None, True, "2026-11-21"], "nested": {"é": "ü\n多行", "b": [{"c": 1}] * 3},
       "big": list(range(2000)), "float": float("inf"), "long": 2**40}
text = yaml.dump(doc, Dumper=yaml.CSafeDumper, allow_unicode=True, sort_keys=True)
assert text == yaml.dump(doc, Dumper=yaml.SafeDumper, allow_unicode=True, sort_keys=True)
assert yaml.load(text, Loader=yaml.CSafeLoader) == doc == yaml.load(text, Loader=yaml.SafeLoader)
assert list(yaml.load_all("a: 1\n---\n- x\n", Loader=yaml.CLoader)) == [{"a": 1}, ["x"]]
try:
    yaml.load("a: [1, 2\nb: 3\n", Loader=yaml.CSafeLoader)
    raise AssertionError("no error")
except yaml.MarkedYAMLError as e:
    assert e.problem_mark.line == 1, e
print(f"pyyaml {yaml.__version__} with libyaml {_yaml.get_version_string()}: {len(text)} bytes round trip")
print("pyyaml ok")
EOF
}
