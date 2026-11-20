# pydantic: data validation with type annotations. Pure Python: its wheel is taken as the project
# publishes it (tools/toolchain/wheels/build.sh says how); its work is done by pydantic-core, of which
# it asks for exactly the version built here (2.50.5), and it needs annotated-types, typing-extensions
# and typing-inspection. MIT (LICENSE).
version=2.14.4
wheel="https://files.pythonhosted.org/packages/8a/8c/824a686c4ba815ddb0722f9e66272088bccd4e1ae1d2f7015375e4a4fc7f/pydantic-2.14.4-py3-none-any.whl 653a2ad9f6d8858529c77c72717d0ea991d6c6837fe683246b2f4b2bbfc3fadc"

# Models: definition, validation from Python and JSON, constraints, nested models and a
# discriminated union, serialisation and a JSON round trip, a validation error, a JSON schema,
# dataclasses, TypeAdapter and validate_call; integers at the edges of 32 and 64 bits; models defined
# and used in two threads, after multiprocessing's fork, and in a subprocess.
check() {
  python3 - <<'EOF'
import datetime, enum, json, multiprocessing, subprocess, sys, threading
from typing import Annotated, Literal, Union
import pydantic
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, field_validator, validate_call

assert pydantic.VERSION == "2.14.4" and pydantic.version.version_short() == "2.14", pydantic.VERSION

class Colour(enum.Enum):
    RED = "red"
    BLUE = "blue"

class Cat(BaseModel):
    kind: Literal["cat"] = "cat"
    lives: Annotated[int, Field(ge=0, le=9)] = 9

class Dog(BaseModel):
    kind: Literal["dog"] = "dog"
    good: bool = True

class Owner(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    name: str = Field(min_length=1, max_length=50)
    born: datetime.date
    seen: datetime.datetime
    colour: Colour = Colour.RED
    big: int = 2**63
    scores: list[float] = []
    pets: list[Annotated[Union[Cat, Dog], Field(discriminator="kind")]] = []
    tags: dict[str, set[int]] = {}

    @field_validator("name")
    @classmethod
    def title(cls, v: str) -> str:
        return v.title()

data = {"name": "  ada lovelace ", "born": "1815-12-10", "seen": "2026-11-21T08:30:00+08:00", "colour": "blue",
        "scores": ["1.5", 2], "pets": [{"kind": "dog"}, {"kind": "cat", "lives": 3}], "tags": {"a": [1, 2, 2]}}
owner = Owner.model_validate(data)
assert owner.name == "Ada Lovelace" and owner.born == datetime.date(1815, 12, 10) and owner.colour is Colour.BLUE, owner
assert owner.seen.utcoffset() == datetime.timedelta(hours=8) and owner.scores == [1.5, 2.0]
assert isinstance(owner.pets[0], Dog) and owner.pets[1].lives == 3 and owner.tags == {"a": {1, 2}}
dumped = owner.model_dump(mode="json")
assert dumped["born"] == "1815-12-10" and dumped["seen"] == "2026-11-21T08:30:00+08:00" and dumped["big"] == 2**63, dumped
again = Owner.model_validate_json(owner.model_dump_json())
assert again == owner and json.loads(owner.model_dump_json()) == dumped
try:
    Owner(name="", born="1815-13-10", seen="now", pets=[{"kind": "cow"}, {"kind": "cat", "lives": 10}])
    raise AssertionError("no error")
except ValidationError as e:
    got = [(".".join(map(str, x["loc"])), x["type"]) for x in e.errors()]
    assert got == [("name", "string_too_short"), ("born", "date_from_datetime_parsing"), ("seen", "datetime_from_date_parsing"),
                   ("pets.0", "union_tag_invalid"), ("pets.1.cat.lives", "less_than_equal")], got
schema = Owner.model_json_schema()
assert schema["properties"]["name"]["maxLength"] == 50 and "Cat" in schema["$defs"], schema

@pydantic.dataclasses.dataclass
class Point:
    x: int
    y: int = 0

assert Point(x="3").x == 3 and TypeAdapter(list[Point]).validate_python([{"x": 1}]) == [Point(1, 0)]
edges = [2**31 - 1, 2**31, -(2**31) - 1, 2**32 + 1, 2**63 - 1, -(2**63), 2**63, 2**64 + 1, -(10**40)]
numbers = TypeAdapter(list[int])
assert numbers.validate_json(json.dumps(edges)) == edges and json.loads(numbers.dump_json(edges)) == edges
assert TypeAdapter(Annotated[int, Field(lt=2**63)]).validate_python(2**63 - 1) == 2**63 - 1

@validate_call
def double(n: Annotated[int, Field(gt=0)]) -> int:
    return 2 * n

assert double("21") == 42 and double(2**62) == 2**63

def validate(i):
    class Item(BaseModel):
        n: int
        label: str = Field(pattern=r"^[a-z]+$")
    return Item.model_validate_json(json.dumps({"n": 2**40 + i, "label": "abc"})).n

seen = []
threads = [threading.Thread(target=lambda i=i: seen.append(validate(i))) for i in range(2)]
[t.start() for t in threads]; [t.join() for t in threads]
assert sorted(seen) == [2**40, 2**40 + 1], seen
with multiprocessing.get_context("fork").Pool(2) as pool:
    assert pool.map(validate, range(4)) == [2**40 + i for i in range(4)]
assert validate(7) == 2**40 + 7
out = subprocess.run([sys.executable, "-c", "import pydantic; print(pydantic.TypeAdapter(int).validate_json('18446744073709551617'))"],
                     capture_output=True, text=True)
assert out.stdout == "18446744073709551617\n", out
print(f"pydantic {pydantic.VERSION} with pydantic-core {pydantic.version.version_info().splitlines()[1].split()[-1]}")
print("pydantic ok")
EOF
}
