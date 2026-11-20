# pydantic-core: pydantic's validation and serialisation, one extension module written in Rust with
# PyO3 (pydantic_core._pydantic_core; it links jiter's crate for JSON), built by maturin
# (toolchain=rust: maturin_wheel in tools/toolchain/wheels/build.sh, which says what each part is)
# from the crates of the sdist's Cargo.lock. In the box it needs typing-extensions. pydantic asks for
# exactly this version. MIT (LICENSE); the crates linked into the extension and their licences:
# <out-dir>/pydantic-core.crates.txt.
version=2.50.5
toolchain=rust
sources="
https://files.pythonhosted.org/packages/fb/63/0ceb815a7762576027ce388544c573d440574f95afb1302a2496b96db548/pydantic_core-2.50.5.tar.gz 1e740886083ff95530d694e6a3f09ed914bcf92a496d16acd307c6c3484fc36d
https://files.pythonhosted.org/packages/0a/dc/e77f490557cb5e045a75c3d18a7965425ac576235c970dfff4d903eb2c74/maturin-1.16.0-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.musllinux_1_1_x86_64.whl 837db2f4d93d4899c3ac393fb3cc9eebf35b6002336e5d574f4a4fb6c49fe283
"

build() {
  unpack "pydantic_core-$version.tar.gz"
  maturin_wheel "pydantic_core-$version"
}

# Integers at the edges of 32 and 64 bits and past them, through each kind of integer PyO3 converts
# here (C's long is 64 bits, pointers and Py_ssize_t 32): int validation and serialisation (i64, then
# big integers), its bounds, lengths and list indexes (usize), negative alias indexes (isize), a
# decimal's digit limits (u64), time-zone offsets (i32); a bound too wide for its Rust type is an
# error, never its low bits. Then JSON both ways, dates and times, a validation error's details;
# in threads, in a fork()ed child and in a subprocess.
check() {
  python3 - <<'EOF'
import datetime, decimal, json, os, subprocess, sys, threading
import pydantic_core
from pydantic_core import SchemaError, SchemaSerializer, SchemaValidator, TzInfo, ValidationError, core_schema as cs

assert pydantic_core._pydantic_core.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), pydantic_core._pydantic_core.__file__
edges = [2**31 - 1, 2**31, -(2**31), -(2**31) - 1, 2**32 + 1, 2**63 - 1, -(2**63), 2**63, -(2**63) - 1, 2**64 + 1, 10**30, -(10**40)]
ints = SchemaValidator(cs.int_schema())
out = SchemaSerializer(cs.int_schema())
for n in edges:
    assert ints.validate_python(n) == n and ints.validate_json(str(n)) == n and ints.validate_strings(str(n)) == n, n
    assert out.to_python(n) == n and out.to_json(n) == str(n).encode(), n
assert pydantic_core.to_json(edges) == json.dumps(edges, separators=(",", ":")).encode()
assert pydantic_core.from_json(json.dumps(edges)) == edges

def fails(validator, value, kind):
    try:
        validator.validate_python(value)
    except ValidationError as e:
        assert e.errors()[0]["type"] == kind, e.errors()
        return e.errors()[0]
    raise AssertionError(f"{value!r} passed")

bounded = SchemaValidator(cs.int_schema(gt=2**31, le=2**63 - 1, multiple_of=2**32 + 1))
assert bounded.validate_python((2**32 + 1) * 3) == (2**32 + 1) * 3
fails(bounded, 2**32 + 2, "multiple_of")
fails(SchemaValidator(cs.int_schema(gt=2**31)), 2**31, "greater_than")
fails(SchemaValidator(cs.int_schema(le=2**63 - 1)), 2**63, "less_than_equal")
# Lengths and indexes are usize here: 32 bits.
assert SchemaValidator(cs.str_schema(max_length=2**31 - 1)).validate_python("abc") == "abc"
fails(SchemaValidator(cs.str_schema(max_length=3)), "abcd", "string_too_long")
try:  # a bound that does not fit in 32 bits: an error (or no limit), not 1
    wide = SchemaValidator(cs.list_schema(cs.int_schema(), max_length=2**32 + 1))
    assert wide.validate_python([1, 2, 3]) == [1, 2, 3]
except SchemaError:
    pass
error = fails(SchemaValidator(cs.list_schema(cs.int_schema())), list(range(70000)) + ["x"], "int_parsing")
assert error["loc"] == (70000,), error
alias = SchemaValidator(cs.typed_dict_schema({"x": cs.typed_dict_field(cs.int_schema(), validation_alias=["a", -1])}))
assert alias.validate_python({"a": [1, 2, 2**40]}) == {"x": 2**40}
# A decimal's digit limits are u64.
digits = SchemaValidator(cs.decimal_schema(max_digits=2**63, decimal_places=2))
assert digits.validate_python("1.25") == decimal.Decimal("1.25")
fails(digits, "1.255", "decimal_max_places")
try:
    SchemaValidator(cs.decimal_schema(max_digits=2**64 + 5))
    raise AssertionError("max_digits past 64 bits")
except (SchemaError, OverflowError):
    pass
# Time-zone offsets are i32: one past 32 bits is an error, not its low bits.
assert TzInfo(3600).utcoffset(None) == datetime.timedelta(hours=1)
for bad in (2**31, 2**32 + 3600):
    try:
        SchemaValidator(cs.datetime_schema(tz_constraint=bad))
        raise AssertionError(f"tz_constraint={bad}")
    except SchemaError as e:
        assert "OverflowError" in str(e), e
when = SchemaValidator(cs.datetime_schema(tz_constraint=3600)).validate_python("2026-11-21T08:30:00+01:00")
assert when.utcoffset() == datetime.timedelta(hours=1) and when.year == 2026
fails(SchemaValidator(cs.datetime_schema(tz_constraint=3600)), "2026-11-21T08:30:00+02:00", "timezone_offset")
span = SchemaValidator(cs.timedelta_schema()).validate_python("P999999999DT1S")
assert span == datetime.timedelta(days=999999999, seconds=1)
model = SchemaValidator(cs.typed_dict_schema({
    "name": cs.typed_dict_field(cs.str_schema(min_length=1)),
    "tags": cs.typed_dict_field(cs.list_schema(cs.str_schema())),
    "when": cs.typed_dict_field(cs.date_schema()),
    "ratio": cs.typed_dict_field(cs.float_schema(allow_inf_nan=False)),
}))
value = model.validate_json('{"name": "é多", "tags": ["a", "b"], "when": "2026-11-21", "ratio": 0.5}')
assert value == {"name": "é多", "tags": ["a", "b"], "when": datetime.date(2026, 11, 21), "ratio": 0.5}, value
try:
    model.validate_python({"name": "", "tags": "x", "when": "2026-13-01", "ratio": float("inf")})
    raise AssertionError("no error")
except ValidationError as e:
    assert e.error_count() == 4 and [x["loc"][0] for x in e.errors()] == ["name", "tags", "when", "ratio"], e.errors()
seen = []
threads = [threading.Thread(target=lambda i=i: seen.append(ints.validate_json(str(2**62 + i)))) for i in range(2)]
[t.start() for t in threads]; [t.join() for t in threads]
assert sorted(seen) == [2**62, 2**62 + 1], seen
pid = os.fork()
if pid == 0:
    os._exit(0 if ints.validate_python(2**63) == 2**63 else 1)
assert os.waitpid(pid, 0)[1] == 0
out = subprocess.run([sys.executable, "-c", "import pydantic_core; print(pydantic_core.from_json('[18446744073709551617]'))"], capture_output=True, text=True)
assert out.stdout == "[18446744073709551617]\n", out
print(f"pydantic-core {pydantic_core.__version__}: {len(edges)} edge integers both ways")
print("pydantic-core ok")
EOF
}
