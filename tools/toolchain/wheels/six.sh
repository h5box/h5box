# six: Python 2 and 3 compatibility helpers, one module; python-dateutil needs it. Pure
# Python: its wheel is taken as the project publishes it (tools/toolchain/wheels/build.sh says
# how). MIT (LICENSE).
version=1.17.0
wheel="https://files.pythonhosted.org/packages/b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl 4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274"

check() {
  python3 - <<'EOF'
import six
from six.moves import configparser, urllib

assert six.PY3 and six.__version__ == "1.17.0", six.__version__
assert six.ensure_str(b"caf\xc3\xa9") == "café" and six.ensure_binary("é") == b"\xc3\xa9"
assert urllib.parse.quote("a b") == "a%20b" and configparser.ConfigParser
class Meta(type):
    tag = "meta"

class C(six.with_metaclass(Meta, object)):
    pass

assert type(C) is Meta and C.tag == "meta" and C.__mro__[1:] == (object,)
print("six ok")
EOF
}
