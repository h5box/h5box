# lxml: libxml2 and libxslt (with libexslt) for Python, the XML parser of python-docx, python-pptx
# and openpyxl's fast path. Seven extension modules from the C that Cython 3.2.9 generated for the
# sdist (no Cython here: lxml asks for < 3.3): lxml.etree and lxml.objectify, each with its own copy
# of libxml2, libxslt, libexslt and zlib (as lxml's own Linux wheels have them), and builder,
# _elementpath, sax, html.diff and html._difflib (Python modules compiled). The recipe builds the
# libraries from their releases (cmake_lib) and links them in, found by pkg-config; character sets
# go through musl's iconv (in the interpreter), no libiconv. libxml2 2.15 turns Schematron and
# zlib off by default: on here, as in lxml's wheels (etree.Schematron; .gz documents). A recipe for
# tools/toolchain/wheels/build.sh, which says what each part is. BSD-3-Clause (LICENSE.txt; the
# parts in LICENSES.txt: doctestcompare.py, ElementTree's code, html/_difflib.py from CPython's
# difflib: PSF-2.0; isoschematron's XSLT: MIT); libxml2: MIT (Copyright); libxslt and libexslt:
# MIT (Copyright); zlib: Zlib (LICENSE).
version=6.1.3
zlib=1.4
libxml2=2.15.4
libxslt=1.1.45
sources="
https://files.pythonhosted.org/packages/23/ad/28ecd7cb894d172f3c9c80a075eeeb2017ac62e3632cee05a5f9493547eb/lxml-6.1.3.tar.gz 45222d94ddd511536f3b2f7d9deae3b2339b4ce0f075f1ca25703b07cad9dd21
https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.xz 4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c
https://download.gnome.org/sources/libxml2/2.15/libxml2-2.15.4.tar.xz 98087fd181d9070724f3fbc65c7377db03038eb92bd882374daff44940138821
https://download.gnome.org/sources/libxslt/1.1/libxslt-1.1.45.tar.xz 9acfe68419c4d06a45c550321b3212762d92f41465062ca4ea19e632ee5d216e
https://files.pythonhosted.org/packages/ef/55/6dc6d6bb953bdfc52519a0059592c52b6e3b8ad51cf8256dffceb55b0610/setuptools-84.2.1-py3-none-any.whl ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
"
asyncify=no

build() {
  for f in "zlib-$zlib.tar.xz" "libxml2-$libxml2.tar.xz" "libxslt-$libxslt.tar.xz" "lxml-$version.tar.gz"; do
    unpack "$f"
  done
  cmake_lib "zlib-$zlib" -DZLIB_BUILD_SHARED=OFF -DZLIB_BUILD_TESTING=OFF
  # The default catalog: /etc/xml/catalog, as on Linux, not under the build's prefix.
  cmake_lib "libxml2-$libxml2" -DLIBXML2_WITH_ZLIB=ON -DLIBXML2_WITH_SCHEMATRON=ON -DLIBXML2_WITH_ICONV=ON \
    -DLIBXML2_WITH_ICU=OFF -DLIBXML2_WITH_MODULES=OFF -DLIBXML2_WITH_PYTHON=OFF -DLIBXML2_WITH_PROGRAMS=OFF \
    -DLIBXML2_WITH_TESTS=OFF -DLIBXML2_WITH_DOCS=OFF -DCMAKE_INSTALL_SYSCONFDIR=/etc
  cmake_lib "libxslt-$libxslt" -DLIBXSLT_WITH_PYTHON=OFF -DLIBXSLT_WITH_PROGRAMS=OFF -DLIBXSLT_WITH_TESTS=OFF \
    -DLIBXSLT_WITH_CRYPTO=OFF -DLIBXSLT_WITH_MODULES=OFF
  CPPFLAGS=-fvisibility=hidden pip_wheel "lxml-$version"
  linked_in '^(xml|html|xslt|exslt|xsl|xpath|inflate|deflate|crc32|adler32|compress|uncompress|zlib|zError|gz)'
}

# Each part against what lxml 6.1.3 gives on x86-64 Linux: parsing and serialising XML and HTML,
# namespaces, XPath (with a Python extension function), XSLT with parameters and EXSLT, iterparse,
# objectify, the builder, SAX, ElementPath, the HTML diff, validation (DTD, XML Schema, RELAX NG,
# Schematron), C14N, .gz documents, character sets through musl's iconv (it writes no Chinese or
# Korean ones: a LookupError), errors with their positions, external entities not loaded; in threads
# and in a fork()ed child. The line before the last: a document of 100000 elements parsed and iterparsed.
check() {
  python3 - <<'EOF'
import gzip, io, os, sys, threading, time, warnings
from lxml import builder, etree, html, objectify, sax
from lxml.html import diff as htmldiff
from xml.sax.handler import ContentHandler

def libraries():  # the extension modules loaded: a library each
    return len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")})

assert etree.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), etree.__file__
assert (etree.LXML_VERSION, etree.LIBXML_VERSION, etree.LIBXML_COMPILED_VERSION, etree.LIBXSLT_VERSION) == ((6, 1, 3, 0), (2, 15, 4), (2, 15, 4), (1, 1, 45))
want = {"catalog", "iconv", "xpath", "regexp", "html", "zlib", "schematron", "xmlschema"}
assert set(etree.LIBXML_FEATURES) == want, etree.LIBXML_FEATURES

# Parsing and serialising XML, namespaces, XPath.
doc = """<?xml version="1.0" encoding="UTF-8"?>
<lib xmlns="urn:lib" xmlns:x="urn:extra"><book id="b1" x:year="2026"><title>Ünïcødé &amp; 汉字</title><price>12.5</price></book>
<book id="b2"><title>Second</title><price>7</price><!-- c --><?pi data?></book></lib>""".encode()
root = etree.fromstring(doc, etree.XMLParser(remove_blank_text=True))
ns = {"l": "urn:lib", "x": "urn:extra"}
assert root.tag == "{urn:lib}lib" and len(root) == 2 and root[0].get("{urn:extra}year") == "2026"
assert root.xpath("sum(//l:price)", namespaces=ns) == 19.5 and root.xpath("//l:book[@x:year]/@id", namespaces=ns) == ["b1"]
assert root.xpath("string(//l:title)", namespaces=ns) == "Ünïcødé & 汉字"
assert etree.fromstring(etree.tostring(root)).xpath("count(//comment()) + count(//processing-instruction())") == 2
pretty = etree.tostring(root, pretty_print=True, xml_declaration=True, encoding="UTF-8").decode()
assert pretty.startswith("<?xml version='1.0' encoding='UTF-8'?>\n<lib xmlns=") and "\n  <book" in pretty, pretty
ext = etree.FunctionNamespace("urn:py")
ext["shout"] = lambda ctx, s: (s[0] if isinstance(s, list) else s).upper() + "!"
assert root.xpath("p:shout(string(//l:book[2]/l:title))", namespaces={**ns, "p": "urn:py"}) == "SECOND!"
assert etree.XPath("//l:price/text()", namespaces=ns)(root) == ["12.5", "7"]
assert [e.get("id") for e in root.iterfind("l:book", ns)] == ["b1", "b2"] and root.findtext("l:book/l:price", namespaces=ns) == "12.5"

# HTML: a broken page mended, then serialised; the HTML diff.
page = html.fromstring("<html><body><p class=a>One<p>Two &amp; <b>bold</b><div>Ünï</div></body></html>")
assert [p.text_content() for p in page.xpath("//p")] == ["One", "Two & bold"] and page.find(".//div").text == "Ünï"
assert html.tostring(page.find(".//p")) == b'<p class="a">One</p>' and etree.tostring(page, method="html") == (
    b'<html><body><p class="a">One</p><p>Two &amp; <b>bold</b></p><div>&#220;n&#239;</div></body></html>')
assert htmldiff.htmldiff("<p>a b c</p>", "<p>a x c</p>") == "<p>a <ins>x</ins> <del>b</del> c</p>"

# XSLT with a parameter and EXSLT; its errors.
xslt = etree.XSLT(etree.XML(b"""<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"
  xmlns:l="urn:lib" xmlns:str="http://exslt.org/strings" xmlns:math="http://exslt.org/math" extension-element-prefixes="str math">
  <xsl:param name="who" select="'nobody'"/><xsl:output method="text"/>
  <xsl:template match="/"><xsl:value-of select="$who"/>: <xsl:for-each select="//l:book"><xsl:sort select="l:price" data-type="number"/>
  <xsl:value-of select="@id"/>,</xsl:for-each> max <xsl:value-of select="math:max(//l:price)"/>
  <xsl:for-each select="str:tokenize('a-b-c', '-')">[<xsl:value-of select="."/>]</xsl:for-each></xsl:template></xsl:stylesheet>"""))
assert str(xslt(etree.ElementTree(root), who="'box'")) == "box: b2,b1, max 12.5[a][b][c]", str(xslt(etree.ElementTree(root), who="'box'"))
try:
    etree.XSLT(etree.XML(b'<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:nonsense/></xsl:stylesheet>'))
    raise AssertionError("a bad stylesheet taken")
except etree.XSLTParseError:
    pass

# iterparse, objectify, the builder, SAX, C14N.
events = [(ev, el.tag.split("}")[1]) for ev, el in etree.iterparse(io.BytesIO(doc), events=("start", "end"), tag="{urn:lib}book")]
assert events == [("start", "book"), ("end", "book"), ("start", "book"), ("end", "book")], events
o = objectify.fromstring(b"<r><n>42</n><f>1.5</f><s>hi</s><b>true</b><n>7</n></r>")
assert o.n + 1 == 43 and o.f * 2 == 3.0 and o.s == "hi" and o.b is not None and bool(o.b) and [int(n) for n in o.n] == [42, 7]
o.extra = [1, 2]
objectify.deannotate(o, cleanup_namespaces=True)
assert etree.tostring(o) == b"<r><n>42</n><f>1.5</f><s>hi</s><b>true</b><n>7</n><extra>1</extra><extra>2</extra></r>", etree.tostring(o)
E = builder.ElementMaker(namespace="urn:lib", nsmap={None: "urn:lib"})
assert etree.tostring(E.lib(E.book("t", id="b9"))) == b'<lib xmlns="urn:lib"><book id="b9">t</book></lib>'
class Counter(ContentHandler):
    def __init__(self):
        super().__init__()
        self.n = 0
    def startElementNS(self, name, qname, attrs):
        self.n += 1
counter = Counter()
sax.saxify(root, counter)
assert counter.n == 7 and sax.ElementTreeContentHandler
assert etree.tostring(etree.fromstring(b'<a b="2" a="1"><c/></a>'), method="c14n") == b'<a a="1" b="2"><c></c></a>'

# Validation: DTD, XML Schema, RELAX NG, Schematron; each gives the error with its line.
dtd = etree.DTD(io.StringIO("<!ELEMENT r (a+)><!ELEMENT a (#PCDATA)>"))
assert dtd.validate(etree.XML("<r><a>1</a></r>")) and not dtd.validate(etree.XML("<r><b/></r>"))
xsd = etree.XMLSchema(etree.XML(b"""<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="n" type="xs:integer"/></xs:schema>"""))
assert xsd.validate(etree.XML("<n>12</n>")) and not xsd.validate(etree.XML("<n>x</n>")) and "not a valid value" in str(xsd.error_log.last_error)
rng = etree.RelaxNG(etree.XML(b'<element name="n" xmlns="http://relaxng.org/ns/structure/1.0"><text/></element>'))
assert rng.validate(etree.XML("<n>t</n>")) and not rng.validate(etree.XML("<m/>"))
with warnings.catch_warnings(action="ignore", category=DeprecationWarning):  # libxml2's, not ISO Schematron
    sch = etree.Schematron(etree.XML(b"""<schema xmlns="http://www.ascc.net/xml/schematron"><pattern name="p"><rule context="n">
      <assert test=". &gt; 0">positive</assert></rule></pattern></schema>"""))
assert sch.validate(etree.XML("<n>3</n>")) and not sch.validate(etree.XML("<n>-3</n>"))

# Character sets through musl's iconv (the interpreter's): it reads them all and writes all but the
# Chinese and Korean ones, which it converts from and not to. A document in one of those reads by its
# declaration (or an HTML page by its meta charset); asked to write one, or to read with one named
# (XMLParser(encoding=...), which wants a converter both ways), lxml says LookupError, as for any
# encoding it does not know, and Python's codecs do it instead.
read_only = ("GBK", "GB18030", "Big5", "EUC-KR")
for enc, text in (("UTF-16", "Ünï 汉"), ("ISO-8859-1", "café"), ("windows-1251", "Привет"), ("Shift_JIS", "日本語"),
                  ("EUC-JP", "日本語"), ("ISO-2022-JP", "日本語"), ("GBK", "汉字测试"), ("GB18030", "汉字€"), ("Big5", "繁體"), ("EUC-KR", "한국어")):
    codec = "utf-16" if enc == "UTF-16" else enc
    t = etree.fromstring(f'<?xml version="1.0" encoding="{enc}"?><t>{text}</t>'.encode(codec))
    assert t.text == text, (enc, t.text)
    try:
        out = etree.tostring(t, encoding=enc)
        assert enc not in read_only and out.decode(codec).endswith(f"<t>{text}</t>"), (enc, out)
        assert etree.fromstring(f"<t>{text}</t>".encode(codec), etree.XMLParser(encoding=enc)).text == text, enc
    except LookupError:
        assert enc in read_only, enc
        out = f'<?xml version="1.0" encoding="{enc}"?>\n'.encode() + etree.tostring(t, encoding="unicode").encode(enc)
        assert etree.fromstring(out).text == text, (enc, out)
assert html.fromstring('<meta charset="gbk"><p>中文</p>'.encode("gbk")).find(".//p").text == "中文"

# Errors and their positions; recovering; no external entities.
try:
    etree.fromstring(b"<a>\n<b></a>")
    raise AssertionError("a broken document taken")
except etree.XMLSyntaxError as e:
    assert e.lineno == 2 and "mismatch" in e.msg, (e.lineno, e.msg)
assert etree.tostring(etree.fromstring(b"<a><b>x</a>", etree.XMLParser(recover=True))) == b"<a><b>x</b></a>"
try:
    etree.XPath("//a[")
    raise AssertionError("a broken XPath taken")
except etree.XPathSyntaxError:
    pass
with open("/tmp/lxml-check-secret", "w") as f:
    f.write("secret")
try:
    xxe = etree.tostring(etree.fromstring(b'<!DOCTYPE r [<!ENTITY e SYSTEM "file:///tmp/lxml-check-secret">]><r>&e;</r>'))
    raise AssertionError(f"an external entity: {xxe}")
except etree.XMLSyntaxError as e:
    assert "Entity 'e' not defined" in str(e), e

# .gz documents, written and read (libxml2's zlib). With libxml2 2.15 the parser decompresses only when
# asked to (decompress=True: no gzip bombs by default); with 2.14, as in lxml's own wheels, always.
etree.ElementTree(root).write("/tmp/lxml-check.xml.gz", compression=6)
with open("/tmp/lxml-check.xml.gz", "rb") as f:
    assert f.read(2) == b"\x1f\x8b"
unzip = etree.XMLParser(decompress=True)
assert etree.tostring(etree.parse("/tmp/lxml-check.xml.gz", unzip).getroot()) == etree.tostring(root)
with gzip.open("/tmp/lxml-check2.xml.gz", "wb") as f:
    f.write(doc)
assert etree.parse("/tmp/lxml-check2.xml.gz", unzip).getroot().xpath("count(//l:book)", namespaces=ns) == 2
try:
    etree.parse("/tmp/lxml-check2.xml.gz")
    raise AssertionError("decompressed unasked")
except etree.XMLSyntaxError:
    pass
for p in ("/tmp/lxml-check.xml.gz", "/tmp/lxml-check2.xml.gz", "/tmp/lxml-check-secret"):
    os.remove(p)

# In threads and in a fork()ed child.
def work(i):
    r = etree.fromstring(b"<r>" + b"".join(b"<i n='%d'>%d</i>" % (k, k * i) for k in range(200)) + b"</r>")
    return r.xpath("sum(//i)"), str(xslt(etree.ElementTree(root), who="'t%d'" % i))
expected = [work(i) for i in range(4)]
seen = {}
threads = [threading.Thread(target=lambda i=i: seen.__setitem__(i, work(i))) for i in range(4)]
[t.start() for t in threads]; [t.join() for t in threads]
assert [seen[i] for i in range(4)] == expected
pid = os.fork()
if pid == 0:
    os._exit(0 if work(3) == expected[3] else 1)
assert os.waitpid(pid, 0)[1] == 0

# A larger document: 100000 elements, parsed and iterparsed.
big = b"<r>" + b"".join(b'<e k="%d"><v>%d</v></e>' % (k, k % 97) for k in range(100000)) + b"</r>"
t0 = time.perf_counter()
assert etree.fromstring(big).xpath("count(//e)") == 100000
t1 = time.perf_counter()
total = 0
for _, el in etree.iterparse(io.BytesIO(big), tag="e"):
    total += int(el[0].text)
    el.clear(keep_tail=True)
assert total == sum(k % 97 for k in range(100000))
t2 = time.perf_counter()
print(f"lxml {etree.__version__} with libxml2 {etree.LIBXML_VERSION}, libxslt {etree.LIBXSLT_VERSION}: {libraries()} libraries; "
      f"{len(big)} bytes, 100000 elements: parse {1000 * (t1 - t0):.0f} ms, iterparse {1000 * (t2 - t1):.0f} ms")
print("lxml ok")
EOF
}
