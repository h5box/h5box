# packaging: versions, specifiers, markers and tags as the Python packaging standards define them;
# matplotlib compares versions with it. Pure Python: its wheel is taken as the project publishes it
# (tools/toolchain/wheels/build.sh says how; the same wheel is among the recipes' build tools).
# Apache-2.0 OR BSD-2-Clause (LICENSE, LICENSE.APACHE, LICENSE.BSD).
version=26.3
wheel="https://files.pythonhosted.org/packages/63/34/ba1c580383c9eada3711951fef0795c80b829a078d72188184bcab9dd527/packaging-26.3-py3-none-any.whl d7193f7c8e4e93f444fde0262bf90af30e16fa0ad0ad44cb553c87339b23cd1c"

# Versions and specifiers, a marker evaluated in the box, and the box's wheel tags (what its pip installs).
check() {
  python3 - <<'EOF'
import packaging
from packaging import markers, tags
from packaging.requirements import Requirement
from packaging.specifiers import SpecifierSet
from packaging.version import Version

assert packaging.__version__ == "26.3", packaging.__version__
assert Version("3.11.2") > Version("3.11.0rc2") > Version("3.10.9") and Version("2.9.0.post0").post == 0
assert [str(v) for v in SpecifierSet(">=3.10,!=3.11.1").filter(["3.9", "3.10.9", "3.11.1", "3.11.2"])] == ["3.10.9", "3.11.2"]
r = Requirement('numpy>=1.25; python_version >= "3.11" and sys_platform == "linux"')
assert r.name == "numpy" and r.marker.evaluate() and not markers.Marker('sys_platform == "win32"').evaluate()
first = next(iter(tags.sys_tags()))
assert str(first) == "cp314-cp314-linux_wasm32_wali", first
print("packaging ok")
EOF
}
