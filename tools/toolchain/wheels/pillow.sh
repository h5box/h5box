# Pillow, the Python Imaging Library's fork: six extension modules built with setuptools.
# PIL._imaging (the core and the codecs, with libjpeg-turbo and zlib), _imagingft (FreeType,
# with libpng and zlib: TrueType, OpenType, WOFF and colour fonts), _webp (libwebp with its mux,
# demux and sharpyuv), _imagingmath, _imagingmorph and _imagingtk (Tk photo images; the box has no
# tkinter); _imaging has OpenJPEG too (JPEG 2000). The recipe builds those C libraries from their
# releases (cmake_lib) and links them in; libtiff, Little CMS, libimagequant, libavif, Raqm (HarfBuzz,
# FriBiDi) and XCB are left out, as python3 -m PIL.features says. libjpeg calls Pillow's error handler, which longjmp()s back
# to the codec's setjmp(), and libpng does the same in FreeType: they and the code around them are
# compiled for WebAssembly exceptions (-wasm-enable-sjlj, run time tools/toolchain/ffmpeg/sjlj.c),
# which unwind within the module, so it needs no Asyncify. FreeType marks its API visible and
# libwebp too: ft-hidden.h and WEBP_EXTERN keep them inside. pillow-long-wider-than-ssize_t.patch
# makes an encoder's tile extent too wide for Py_ssize_t an error where its low 32 bits were taken
# (long is 64 bits here, Py_ssize_t 32). A recipe for
# tools/toolchain/wheels/build.sh, which says what each part is. MIT-CMU (LICENSE); libjpeg-turbo:
# IJG AND BSD-3-Clause (LICENSE.md, README.ijg; the libjpeg API library under the IJG License);
# libpng: libpng-2.0 (LICENSE); FreeType: FTL (LICENSE.TXT: the FreeType License or GPL-2.0, taken
# under the former, docs/FTL.TXT); libwebp: BSD-3-Clause (COPYING; PATENTS); OpenJPEG: BSD-2-Clause
# (LICENSE); zlib: Zlib (LICENSE).
version=13.0.0
zlib=1.4
jpeg=3.2.1
png=1.6.59
freetype=2.15.0
webp=1.6.0
openjpeg=2.5.4
sources="
https://files.pythonhosted.org/packages/ce/a4/9cc30690a394a8305e8be4c9036aa16d0dfddadd09079860b582f562496d/pillow-13.0.0.tar.gz cdcd1ba258178f7356d74170c9a81ba4eab6a5d55748bc402a5a2a6fe6be3510
https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.xz 4f11c512053d7bab8d9e9b89bde3575add3e4c50a383b42ef6cb837035fc5a7c
https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.2.1/libjpeg-turbo-3.2.1.tar.gz c27ad72a68da151177929aa969ae773a2da5ac2af9ce946079314fdac8cece7f
https://download.sourceforge.net/libpng/libpng-1.6.59.tar.xz d80dd2a38a37f803cb9b6ac7b14bd6e74ddc3b654780a8380bdf93523fdb4389
https://download.savannah.gnu.org/releases/freetype/freetype-2.15.0.tar.xz 93cd47eb719c325107f2d3cf087d06299e944c3b48a40b55537302304dea1dd5
https://storage.googleapis.com/downloads.webmproject.org/releases/webp/libwebp-1.6.0.tar.gz e4ab7009bf0629fd11982d4c2aa83964cf244cffba7347ecd39019a9e38c4564
https://github.com/uclouvain/openjpeg/archive/refs/tags/v2.5.4.tar.gz a695fbe19c0165f295a8531b1e4e855cd94d0875d2f88ec4b61080677e27188a
https://files.pythonhosted.org/packages/ef/55/6dc6d6bb953bdfc52519a0059592c52b6e3b8ad51cf8256dffceb55b0610/setuptools-84.2.1-py3-none-any.whl ca140b45d5325a9478f880e351484f62fef15f336462e449ca0c03c873d589c2
https://files.pythonhosted.org/packages/33/fd/8762f7ee3e4e4be6d1d846cffb4916dd9bb02b2f800d3603718a0efe494c/pybind11-3.1.0-py3-none-any.whl b8488090f8acffbcb6b5d6a85571a6827a0a2981ffb75e5a0b27b87c4a6b7dd0
"
asyncify=no
check_needs=numpy

build() {
  sjlj="-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh"
  for f in "zlib-$zlib.tar.xz" "libjpeg-turbo-$jpeg.tar.gz" "libpng-$png.tar.xz" "freetype-$freetype.tar.xz" \
    "libwebp-$webp.tar.gz" "v$openjpeg.tar.gz" "pillow-$version.tar.gz"; do
    unpack "$f"
  done
  patch -p1 --fuzz=0 -d "pillow-$version" <"$here/pillow-long-wider-than-ssize_t.patch"
  LIB_CFLAGS=$sjlj
  cmake_lib "zlib-$zlib" -DZLIB_BUILD_SHARED=OFF -DZLIB_BUILD_TESTING=OFF
  # The libjpeg API (6.2, as Pillow's wheels have it) in C: no SIMD, no TurboJPEG, no programs. Its
  # version string has a build date, by default the day it is configured: BUILD gives it one.
  cmake_lib "libjpeg-turbo-$jpeg" -DENABLE_SHARED=OFF -DWITH_SIMD=OFF -DWITH_TURBOJPEG=OFF -DWITH_TOOLS=OFF -DWITH_TESTS=OFF \
    -DBUILD=20261120
  cmake_lib "libpng-$png" -DPNG_SHARED=OFF -DPNG_TESTS=OFF -DPNG_TOOLS=OFF -DPNG_HARDWARE_OPTIMIZATIONS=OFF
  # FT_EXPORT gives FreeType's API default visibility whatever -fvisibility says: put first (the
  # header has no includes of its own and a guard), this takes the attribute away.
  printf '%s\n' "#include \"$work/freetype-$freetype/include/freetype/config/public-macros.h\"" \
    '#undef FT_PUBLIC_FUNCTION_ATTRIBUTE' '#define FT_PUBLIC_FUNCTION_ATTRIBUTE' >ft-hidden.h
  LIB_CFLAGS="$sjlj -include $work/ft-hidden.h"
  cmake_lib "freetype-$freetype" -DFT_REQUIRE_ZLIB=ON -DFT_REQUIRE_PNG=ON -DFT_DISABLE_BZIP2=ON -DFT_DISABLE_HARFBUZZ=ON \
    -DFT_DISABLE_BROTLI=ON
  LIB_CFLAGS="$sjlj -DWEBP_EXTERN=extern"
  cmake_lib "libwebp-$webp" -DWEBP_ENABLE_SIMD=OFF -DWEBP_BUILD_ANIM_UTILS=OFF -DWEBP_BUILD_CWEBP=OFF -DWEBP_BUILD_DWEBP=OFF \
    -DWEBP_BUILD_GIF2WEBP=OFF -DWEBP_BUILD_IMG2WEBP=OFF -DWEBP_BUILD_VWEBP=OFF -DWEBP_BUILD_WEBPINFO=OFF \
    -DWEBP_BUILD_WEBPMUX=OFF -DWEBP_BUILD_EXTRAS=OFF
  # OPJ_STATIC: OPJ_API hidden (its default is visible).
  LIB_CFLAGS="$sjlj -DOPJ_STATIC"
  cmake_lib "openjpeg-$openjpeg" -DBUILD_CODEC=OFF -DBUILD_STATIC_LIBS=ON
  # setjmp()'s and longjmp()'s run time, for the modules whose code calls them.
  wali-cc -O2 -fPIC -fvisibility=hidden $sjlj -c "$here/../ffmpeg/sjlj.c" -o deps/sjlj.o
  llvm-ar rcs deps/lib/libsjlj.a deps/sjlj.o
  # The libraries' licenses go into the wheel after Pillow's own, in its LICENSE (as in Pillow's
  # wheels on PyPI): FreeType's says which of its two applies here (the FTL), and its BDF and PCF
  # drivers' READMEs hold their X11-style licenses.
  for f in "zlib-$zlib/LICENSE" "libjpeg-turbo-$jpeg/LICENSE.md" "libjpeg-turbo-$jpeg/README.ijg" "libpng-$png/LICENSE" \
    "freetype-$freetype/LICENSE.TXT" "freetype-$freetype/docs/FTL.TXT" "freetype-$freetype/src/bdf/README" \
    "freetype-$freetype/src/pcf/README" "libwebp-$webp/COPYING" "libwebp-$webp/PATENTS" "openjpeg-$openjpeg/LICENSE"; do
    printf '\n\n----\n%s (%s, linked into the extension modules)\n----\n\n' "${f%%/*}" "${f#*/}"
    cat "$f"
  done >>"pillow-$version/LICENSE"
  printf '\nThis wheel takes FreeType under the FreeType License (FTL) above.\n' >>"pillow-$version/LICENSE"
  # Pillow finds the libraries through pkg-config (cmake_lib's), nowhere else; the static ones need
  # what they need named too (wasm-ld takes archives in any order).
  CPPFLAGS="-fvisibility=hidden $sjlj" LDFLAGS="-L$work/deps/lib -lsjlj -lpng16 -lz -lsharpyuv" \
    pip_wheel "pillow-$version" -C platform-guessing=disable -C parallel="$jobs" \
    -C zlib=enable -C jpeg=enable -C freetype=enable -C webp=enable -C tiff=disable -C lcms=disable \
    -C jpeg2000=enable -C imagequant=disable -C raqm=disable -C xcb=disable -C avif=disable
  linked_in '^(inflate|deflate|crc32|adler32|compress|uncompress|zlib|zError|gz|jpeg_|jinit_|png_|FT_|FTC_|ft_|WebP|SharpYuv|opj_|_?setjmp$|longjmp$|__wasm_(setjmp|longjmp))'
}

# Each format's round trip (PNG, JPEG, WebP, GIF, BMP; animations), resizing with each filter and
# the other geometry, filters, conversions between modes, drawing, text with FreeType (and a colour
# glyph that libpng decodes), frombytes and tobytes, numpy arrays both ways: the same pixels as
# Pillow 13.0.0 gives on x86-64 Linux, or near enough for the lossy codecs; an encoder's tile too
# large an error, as there. Broken files are Python exceptions, among them the JPEG and PNG errors
# that libjpeg and libpng longjmp() out of, and the process goes on decoding. A 4096x4096 picture
# (its time and memory on the line before the last), threads and a fork()ed child.
check() {
  python3 - <<'EOF'
import hashlib, importlib.metadata, io, os, struct, sys, threading, time, zlib
import numpy as np
from PIL import Image, ImageDraw, ImageFile, ImageFilter, ImageFont, ImageOps, ImageSequence, features
from PIL import _imaging, _imagingft, _webp

def libraries():  # the extension modules loaded: a library each
    return len({f for m in list(sys.modules.values()) if (f := getattr(m, "__file__", None) or "").endswith(".so")})

def digest(im):  # what an image holds, in 16 hex digits
    return hashlib.sha256(f"{im.mode} {im.size} ".encode() + im.tobytes()).hexdigest()[:16]

def saved(im, fmt, **kw):
    b = io.BytesIO()
    im.save(b, fmt, **kw)
    return b.getvalue()

def opened(data):
    im = Image.open(io.BytesIO(data))
    im.load()
    return im

def diff(a, b):  # the mean absolute difference of two images' values
    return float(np.abs(np.asarray(a, dtype=np.int16) - np.asarray(b, dtype=np.int16)).mean())

assert _imaging.__file__.endswith(".cpython-314-wasm32-linux-muslwali.so"), _imaging.__file__
# What is built in, and what is not.
want = {"freetype2": "2.15.0", "webp": "1.6.0", "jpg": "6.2", "zlib": "1.4", "libjpeg_turbo": "3.2.1", "jpg_2000": "2.5.4"}
assert {f: features.version(f) for f in want} == want, {f: features.version(f) for f in want}
off = ["littlecms2", "tkinter", "avif", "libtiff", "raqm", "fribidi", "harfbuzz", "libimagequant", "xcb"]
assert not any(features.check(f) for f in off), [f for f in off if features.check(f)]

# A picture to work on: gradients and shapes.
base = Image.merge("RGB", [Image.linear_gradient("L").resize((320, 240)), Image.radial_gradient("L").resize((320, 240)),
                          Image.linear_gradient("L").rotate(90).resize((320, 240))])
draw = ImageDraw.Draw(base)
draw.ellipse((40, 30, 200, 150), fill=(250, 200, 0), outline=(0, 0, 0), width=3)
draw.polygon([(220, 40), (300, 120), (180, 200)], fill=(20, 160, 90))
draw.line([(0, 239), (319, 0)], fill=(255, 255, 255), width=5)
draw.rounded_rectangle((10, 170, 150, 230), radius=12, fill=(200, 30, 60))
draw.arc((160, 150, 310, 235), 20, 300, fill=(0, 0, 255), width=4)
got = {"draw": digest(base)}
# Resizing with each filter, reducing, the other geometry, filters, conversions between modes.
for f in ("NEAREST", "BOX", "BILINEAR", "HAMMING", "BICUBIC", "LANCZOS"):
    got[f"resize {f}"] = digest(base.resize((123, 77), getattr(Image.Resampling, f)))
got["reduce"] = digest(base.reduce(3))
got["rotate"] = digest(base.rotate(33, Image.Resampling.BICUBIC, expand=True))
got["transform"] = digest(base.transform((200, 200), Image.Transform.AFFINE, (1, 0.3, -20, 0.2, 1, 10), Image.Resampling.BILINEAR))
got["blur"] = digest(base.filter(ImageFilter.GaussianBlur(3)))
got["unsharp"] = digest(base.filter(ImageFilter.UnsharpMask(2, 150, 3)))
got["median"] = digest(base.filter(ImageFilter.MedianFilter(5)))
got["equalize"] = digest(ImageOps.equalize(base))
for mode in ("L", "1", "LA", "RGBA", "CMYK", "YCbCr", "I", "F", "I;16", "HSV", "P"):  # LAB needs Little CMS
    got[f"convert {mode}"] = digest(base.convert(mode))
got["quantize"] = digest(base.quantize(32, method=Image.Quantize.MEDIANCUT))
# Text with FreeType: the font that Pillow embeds (Aileron), basic layout (no Raqm here).
font = ImageFont.load_default(size=28).font_variant(layout_engine=ImageFont.Layout.BASIC)
assert isinstance(font, ImageFont.FreeTypeFont) and font.getname() == ("Aileron", "Regular"), font.getname()
text = Image.new("L", (260, 50))
ImageDraw.Draw(text).text((6, 4), "Pillow, été 2026!", font=font, fill=255, stroke_width=1, stroke_fill=128)
got["text"] = (font.getbbox("Pillow, été 2026!"), font.getlength("Pillow"), digest(text))
# What Pillow 13.0.0 gives on x86-64 Linux (its wheel on PyPI, Python 3.13).
native = {
    "draw": "e5f7f15b6562d8c9", "resize NEAREST": "0f04c3e4554934bf", "resize BOX": "c97c3f9d70a53be0",
    "resize BILINEAR": "4f48083ffee2379a", "resize HAMMING": "19edee9a033c5ec5", "resize BICUBIC": "25cef017d140e41b",
    "resize LANCZOS": "57ba766d480e77f9", "reduce": "d60a30b6f21c472f", "rotate": "3750a967c690fdc9",
    "transform": "5f240f931e0471ed", "blur": "90504aa10f5b7bf0", "unsharp": "2f6502d296f833a2", "median": "e8a92c2dc618a5ba",
    "equalize": "10a9df199b990082", "convert L": "62a49f612a5d4638", "convert 1": "fe6d6861a7717523",
    "convert LA": "8cf4fe1567288751", "convert RGBA": "b75e3a6c4dee1d77", "convert CMYK": "240e6f29753defc4",
    "convert YCbCr": "de927f95b0351fde", "convert I": "cce8e7fc830b2657", "convert F": "2f50667c604480a9",
    "convert I;16": "7c1b19ab508e823a", "convert HSV": "732cc07f33c7bd6d",
    "convert P": "3c1736c0b7798d88", "quantize": "950e63f9a6c258e1", "text": ((0, 8, 203, 31), 76.0, "e4e3fb108435a9bb"),
}
assert got == native, {k: v for k, v in got.items() if native.get(k) != v}

# Round trips: the lossless formats give the same pixels back, the lossy ones nearly.
rgba = base.convert("RGBA")
rgba.putalpha(Image.linear_gradient("L").resize((320, 240)))
pal = base.convert("P", palette=Image.Palette.ADAPTIVE, colors=64)
for fmt, ims in (("PNG", (base, rgba, pal, base.convert("L"), base.convert("1"), base.convert("I;16"), base.convert("LA"))),
                 ("JPEG2000", (base, rgba, base.convert("L"), base.convert("I;16"))),
                 ("BMP", (base, pal, base.convert("L"), base.convert("1"))), ("GIF", (pal, base.convert("L"))), ("WEBP", (base, rgba))):
    for im in ims:
        back = opened(saved(im, fmt, **({"lossless": True, "exact": True} if fmt == "WEBP" else {})))
        same = im.mode if im.mode in ("I;16", "LA", "RGBA") else "RGB"
        assert back.size == im.size and back.convert(same).tobytes() == im.convert(same).tobytes(), (fmt, im.mode, back.mode)
# (The limits: half again what the wheel on x86-64 Linux gives.)
for kw, limit in (({"quality": 90}, 4.7), ({"quality": 75, "progressive": True}, 6.2), ({"quality": 95, "subsampling": 0, "optimize": True}, 1.5)):
    back = opened(saved(base, "JPEG", **kw))
    assert back.mode == "RGB" and back.size == base.size and diff(back, base) < limit, (kw, diff(back, base))
for mode in ("L", "CMYK"):
    back = opened(saved(base.convert(mode), "JPEG", quality=90))
    assert back.mode == mode and diff(back, base.convert(mode)) < 1, (mode, diff(back, base.convert(mode)))
small = Image.open(io.BytesIO(saved(base, "JPEG")))
small.draft("RGB", (80, 60))
assert small.size == (80, 60) and diff(small.convert("RGB"), base.resize((80, 60), Image.Resampling.BOX)) < 2.6  # libjpeg's scaling
lossy = opened(saved(base, "WEBP", quality=80))
assert lossy.mode == "RGB" and diff(lossy, base) < 4.7, diff(lossy, base)
frames = [base.rotate(a).convert("P", palette=Image.Palette.ADAPTIVE, colors=32) for a in (0, 10, 20)]
for fmt, kw in (("GIF", {"loop": 0}), ("WEBP", {"lossless": True}), ("PNG", {})):
    anim = Image.open(io.BytesIO(saved(frames[0], fmt, save_all=True, append_images=frames[1:], duration=[100, 200, 300], **kw)))
    seen = [(f.convert("RGB").tobytes() == g.convert("RGB").tobytes(), f.info.get("duration")) for f, g in zip(ImageSequence.Iterator(anim), frames)]
    assert anim.n_frames == 3 and seen == [(True, 100), (True, 200), (True, 300)], (fmt, seen)

# Bytes and numpy arrays, both ways.
assert Image.frombytes("RGB", base.size, base.tobytes()).tobytes() == base.tobytes()
bgr = Image.frombytes("RGB", base.size, base.tobytes("raw", "BGR"), "raw", "BGR")
assert bgr.tobytes() == base.tobytes() and Image.frombuffer("L", (4, 2), bytes(range(8)), "raw", "L", 0, 1).getpixel((3, 1)) == 7
a = np.asarray(base)
assert a.shape == (240, 320, 3) and a.dtype == np.uint8 and a[100, 50].tolist() == list(base.getpixel((50, 100)))
assert Image.fromarray(a).tobytes() == base.tobytes() and Image.fromarray(a[:, ::-1]).tobytes() == ImageOps.mirror(base).tobytes()
for mode, dtype in (("L", np.uint8), ("I;16", np.uint16), ("I", np.int32), ("F", np.float32), ("1", np.bool_), ("RGBA", np.uint8)):
    im = base.convert(mode)
    arr = np.asarray(im)
    assert arr.dtype == dtype and arr.shape[:2] == (240, 320), (mode, arr.dtype, arr.shape)
    assert Image.fromarray(arr).convert(mode).tobytes() == im.tobytes(), mode
assert Image.fromarray(np.linspace(0, 1, 12, dtype=np.float64).reshape(3, 4).astype(np.float32)).mode == "F"
# An encoder's tile that reaches past 2**31 is an error, as on x86-64 Linux; long being wider than
# Py_ssize_t here, its low 32 bits must not make another, valid tile
# (pillow-long-wider-than-ssize_t.patch).
for box in ((0, 0, 2**32 + 16, 16), (2**32, 0, 16, 16), (0, 0, 16, 2**32 + 16), (0, 0, 2**31 + 16, 16)):
    try:
        ImageFile._save(Image.new("L", (16, 16)), io.BytesIO(), [ImageFile._Tile("raw", box, 0, ("L", 0, 1))])
        raise AssertionError(f"a tile {box} saved")
    except SystemError as e:
        assert str(e) == "tile cannot extend outside image", e

# Broken files: Python exceptions, the process going on. The JPEG ones go through libjpeg's error
# handler and longjmp(); a colour glyph whose PNG is broken through libpng's, in FreeType.
png, jpeg, webp, j2k = saved(base, "PNG"), saved(base, "JPEG", quality=90), saved(base, "WEBP"), saved(base, "JPEG2000")
def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
def patched(data, at, value):
    return data[:at] + value + data[at + len(value):]
i = png.index(b"IDAT")
n = struct.unpack(">I", png[i - 4:i])[0]
idat = png[i + 4:i + 4 + n]
broken = {
    "png truncated": png[: len(png) // 2],
    "png header checksum": patched(png, png.index(b"IHDR") + 17, b"\0\0\0\0"),
    "png deflate stream": png[: i - 4] + chunk(b"IDAT", idat[:2] + bytes(b ^ 0x5A for b in idat[2:200]) + idat[200:]) + png[i + 8 + n:],
    "jpeg truncated": jpeg[: len(jpeg) * 2 // 3],
    "jpeg huffman table": patched(jpeg, jpeg.index(b"\xff\xc4") + 5, b"\xff" * 16),
    "jpeg scan component": patched(jpeg, jpeg.index(b"\xff\xda") + 5, b"\x63"),
    "jpeg differential frame": patched(jpeg, jpeg.index(b"\xff\xc0") + 1, b"\xc5"),
    "webp truncated": webp[: len(webp) // 2],
    "webp scrambled": webp[:40] + bytes(b ^ 0x55 for b in webp[40:]),
    "jpeg 2000 truncated": j2k[: len(j2k) // 2],
}
errors = {}
for name, data in broken.items():
    try:
        opened(data)
        errors[name] = None
    except (OSError, SyntaxError) as e:
        errors[name] = str(e).split(" (")[0].split(" <")[0]
assert errors == {
    "png truncated": "image file is truncated", "png header checksum": "cannot identify image file", "png deflate stream": "broken data stream when reading image file",
    "jpeg truncated": "image file is truncated", "jpeg huffman table": "broken data stream when reading image file",
    "jpeg scan component": "broken data stream when reading image file", "jpeg differential frame": "broken data stream when reading image file",
    "webp truncated": "could not create decoder object", "webp scrambled": "failed to read next frame",
    "jpeg 2000 truncated": "broken data stream when reading image file"}, errors

def sbix_font(png):  # a TrueType font with one glyph, "A", whose only image is a PNG (an sbix strike)
    tables = {
        b"head": struct.pack(">IIIIHHQQhhhhHHhhh", 0x10000, 0x10000, 0, 0x5F0F3CF5, 11, 16, 0, 0, 0, 0, 16, 16, 0, 8, 2, 0, 0),
        b"hhea": struct.pack(">IhhhHhhhhhh4hhH", 0x10000, 16, 0, 0, 16, 0, 0, 16, 1, 0, 0, 0, 0, 0, 0, 0, 2),
        b"maxp": struct.pack(">IH", 0x5000, 2), b"hmtx": struct.pack(">HhHh", 16, 0, 16, 0),
        b"cmap": struct.pack(">HHHHI", 0, 1, 3, 1, 12) + struct.pack(">7H", 4, 32, 0, 4, 4, 1, 0) + struct.pack(">5H", 0x41, 0xFFFF, 0, 0x41, 0xFFFF)
                 + struct.pack(">hhHH", 1 - 0x41, 1, 0, 0),
        b"loca": bytes(6), b"glyf": b"", b"post": struct.pack(">I", 0x30000) + bytes(28),
    }
    glyph = struct.pack(">hh4s", 0, 0, b"png ") + png
    tables[b"sbix"] = struct.pack(">HHII", 1, 1, 1, 12) + struct.pack(">HH3I", 16, 72, 16, 16, 16 + len(glyph)) + glyph
    tags, body = sorted(tables), b""
    out = struct.pack(">IHHHH", 0x10000, len(tags), 128, 3, len(tags) * 16 - 128)
    for t in tags:
        out += struct.pack(">4sIII", t, 0, 12 + 16 * len(tags) + len(body), len(tables[t]))
        body += tables[t] + bytes(-len(tables[t]) % 4)
    return out + body
def colour_glyph(png):
    canvas = Image.new("RGBA", (24, 24), "white")
    ImageDraw.Draw(canvas).text((4, 4), "A", font=ImageFont.truetype(io.BytesIO(sbix_font(png)), 16), embedded_color=True)
    return canvas.getpixel((6, 6)), canvas.getpixel((12, 12))
square = Image.new("RGBA", (16, 16), (255, 0, 0, 255))
ImageDraw.Draw(square).rectangle((4, 4, 11, 11), fill=(0, 0, 255, 255))
glyph = saved(square, "PNG")
assert colour_glyph(glyph) == ((255, 0, 0, 255), (0, 0, 255, 255)), colour_glyph(glyph)
c = glyph.index(b"IDAT")
for bad in (patched(glyph, c + 6, bytes([glyph[c + 6] ^ 0xFF])), glyph[: len(glyph) // 2]):
    try:
        colour_glyph(bad)
        raise AssertionError("a broken PNG glyph drawn")
    except OSError as e:
        assert str(e) == "broken file", e
# And the same process decodes after all that.
assert opened(png).tobytes() == base.tobytes() and diff(opened(jpeg), base) < 4.7 and colour_glyph(glyph)[1] == (0, 0, 255, 255)

# The licenses of the libraries linked in, with Pillow's.
text = next(f for f in importlib.metadata.files("pillow") if f.name == "LICENSE" and ".dist-info/licenses" in str(f)).read_text()
for lib in ("zlib-1.4", "libjpeg-turbo-3.2.1", "libpng-1.6.59", "freetype-2.15.0", "libwebp-1.6.0", "openjpeg-2.5.4"):
    assert f"\n{lib} (" in text, lib
assert "Independent JPEG Group" in text and "The FreeType Project LICENSE" in text and "Additional IP Rights Grant" in text

# In threads and in a fork()ed child.
def work(i):
    im = opened(saved(base.rotate(i * 7), "JPEG", quality=85)).resize((160, 120), Image.Resampling.LANCZOS)
    ImageDraw.Draw(im).text((4, 4), str(i), font=font, fill=(255, 255, 255))
    return digest(opened(saved(im, "WEBP", lossless=True)))
expected = [work(i) for i in range(4)]
seen = {}
threads = [threading.Thread(target=lambda i=i: seen.__setitem__(i, work(i))) for i in range(4)]
[t.start() for t in threads]; [t.join() for t in threads]
assert [seen[i] for i in range(4)] == expected
pid = os.fork()
if pid == 0:
    os._exit(0 if work(3) == expected[3] and colour_glyph(glyph)[1] == (0, 0, 255, 255) else 1)
assert os.waitpid(pid, 0)[1] == 0

# A large picture: 4096x4096, through JPEG and PNG and down to a thumbnail.
def vm(): return {k: int(v.split()[0]) for k, v in (l.split(":", 1) for l in open("/proc/self/status")) if k in ("VmSize", "VmRSS")}
t0 = time.perf_counter()
big = Image.radial_gradient("L").resize((4096, 4096), Image.Resampling.BILINEAR).convert("RGB")
ImageDraw.Draw(big).ellipse((500, 500, 3500, 3500), outline=(255, 0, 0), width=40)
jbig = saved(big, "JPEG", quality=85)
pbig = saved(big, "PNG", compress_level=1)
back = opened(jbig)
thumb = opened(pbig)
thumb.thumbnail((512, 512), Image.Resampling.LANCZOS)
assert back.size == (4096, 4096) and thumb.size == (512, 512) and thumb.getpixel((256, 256))[0] < 10, thumb.getpixel((256, 256))
ms = (time.perf_counter() - t0) * 1000
print(f"pillow {Image.__version__}: {libraries()} libraries; 4096x4096 through JPEG ({len(jbig)} bytes) and PNG ({len(pbig)} bytes) "
      f"and to a thumbnail in {ms:.0f} ms, VmSize {vm()['VmSize']} kB, VmRSS {vm()['VmRSS']} kB")
print("pillow ok")
EOF
}
