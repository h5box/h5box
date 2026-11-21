# fontTools: reads, writes and subsets fonts; matplotlib subsets the fonts it embeds in PDF and
# PostScript with it. Its wheel without compiled modules (fonttools publishes one beside the
# platform ones, whose Cython modules only speed up cu2qu and a few others): taken as the project
# publishes it (tools/toolchain/wheels/build.sh says how). MIT (LICENSE), with Adobe's glyph lists
# (BSD-3-Clause), cu2qu (Apache-2.0) and code from PyFilesystem2 (MIT): LICENSE.external.
version=4.68.0
wheel="https://files.pythonhosted.org/packages/35/74/4ea331ecc65ba05a58b1e4e8ccd604c8a15565f876dfbf93fc2a2ea2e22b/fonttools-4.68.0-py3-none-any.whl d76f8fdcb6936f5e1045a0c9dd721a4bf11112e60d1e243bfa1d39f06a8b3104"

# A TrueType font built, saved, read back, subset and written as WOFF; no compiled modules.
check() {
  python3 - <<'EOF'
import io, os
import fontTools
from fontTools import subset
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

assert fontTools.version == "4.68.0", fontTools.version
root = os.path.dirname(fontTools.__file__)
assert not [f for _, _, files in os.walk(root) for f in files if f.endswith(".so")]

def square(size):
    pen = TTGlyphPen(None)
    pen.moveTo((100, 0)); pen.lineTo((100, size)); pen.lineTo((size, size)); pen.lineTo((size, 0)); pen.closePath()
    return pen.glyph()

names = [".notdef", "A", "B", "C"]
fb = FontBuilder(1000, isTTF=True)
fb.setupGlyphOrder(names)
fb.setupCharacterMap({ord(c): c for c in "ABC"})
fb.setupGlyf({n: square(300 + 100 * i) for i, n in enumerate(names)})
fb.setupHorizontalMetrics({n: (600 + 10 * i, 100) for i, n in enumerate(names)})
fb.setupHorizontalHeader(ascent=800, descent=-200)
fb.setupNameTable({"familyName": "Box", "styleName": "Regular"})
fb.setupOS2(); fb.setupPost()
data = io.BytesIO()
fb.save(data)
font = TTFont(io.BytesIO(data.getvalue()))
assert font.getBestCmap() == {65: "A", 66: "B", 67: "C"} and font["hmtx"]["B"] == (620, 100)
assert font["name"].getDebugName(1) == "Box" and font["glyf"]["C"].xMax == 600
sub = subset.Subsetter(subset.Options())
sub.populate(text="B")
sub.subset(font)
assert font.getGlyphOrder() == [".notdef", "B"], font.getGlyphOrder()
font.flavor = "woff"
woff = io.BytesIO()
font.save(woff)
back = TTFont(io.BytesIO(woff.getvalue()))
assert back.flavor == "woff" and back.getBestCmap() == {66: "B"} and back["glyf"]["B"].xMax == 500
print("fonttools ok")
EOF
}
