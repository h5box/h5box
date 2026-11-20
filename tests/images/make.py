#!/usr/bin/env python3
# Makes the sample images in this directory (README.md says what each is):
# small pictures written by real encoders, so that the tests read what those
# encoders really write. Run by hand from anywhere: python3 tests/images/make.py
# Needs Pillow (12.3 was used), ffmpeg (6.1) and ImageMagick (6.9).

import os
import subprocess
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))


def out(name: str) -> str:
    return os.path.join(HERE, name)


def picture(w: int, h: int, mode: str = 'RGB', frame: int = 0) -> Image.Image:
    """A gradient with a box and a line on it; with alpha, the right third is see-through."""
    im = Image.new(mode, (w, h))
    px = im.load()
    for y in range(h):
        for x in range(w):
            c = ((x * 255) // max(1, w - 1), (y * 255) // max(1, h - 1), (frame * 80) % 256)
            px[x, y] = c + ((0 if x > 2 * w // 3 else 255),) if mode == 'RGBA' else c
    d = ImageDraw.Draw(im)
    d.rectangle([w // 4 + frame, h // 4, w // 2 + frame, h // 2], fill=(255, 255, 255, 255) if mode == 'RGBA' else (255, 255, 255))
    d.line([0, h - 1, w - 1, 0], fill=(0, 0, 0, 255) if mode == 'RGBA' else (0, 0, 0))
    return im


def run(*cmd: str) -> None:
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


# Pillow 12.3: its own PNG and GIF encoders (zlib-ng 2.3), libjpeg-turbo 3.1, libwebp 1.6.
picture(37, 23, 'RGBA').save(out('png-pillow-rgba.png'))
picture(45, 27).save(out('jpeg-pillow-baseline.jpg'), quality=90)
picture(45, 27).save(out('jpeg-pillow-progressive.jpg'), quality=90, progressive=True)
exif = Image.Exif()
exif[0x0112] = 1  # Orientation: as stored
exif[0x010F] = 'h5box test'  # Make
picture(43, 26).save(out('jpeg-pillow-exif.jpg'), quality=85, exif=exif.tobytes())
picture(47, 29).save(out('webp-pillow-lossy.webp'), quality=80)
picture(47, 29).save(out('webp-pillow-lossless.webp'), lossless=True)
picture(39, 25, 'RGBA').save(out('webp-pillow-alpha.webp'), quality=80)
picture(35, 22).convert('P', palette=Image.Palette.ADAPTIVE).save(out('gif-pillow-still.gif'))
frames = [picture(35, 22, frame=i).convert('P', palette=Image.Palette.ADAPTIVE) for i in range(3)]
frames[0].save(out('gif-pillow-anim.gif'), save_all=True, append_images=frames[1:], duration=200, loop=0)

# ffmpeg 6.1: its PNG, MJPEG, lossless JPEG (SOF3), GIF and libwebp (animated) encoders.
ff = ('ffmpeg', '-y', '-hide_banner', '-fflags', '+bitexact', '-f', 'lavfi')
run(*ff, '-i', 'testsrc2=size=40x18:rate=1', '-frames:v', '1', '-flags', '+bitexact', '-c:v', 'png', out('png-ffmpeg-rgb.png'))
run(*ff, '-i', 'testsrc2=size=32x20:rate=1', '-frames:v', '1', '-flags', '+bitexact', '-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p', out('jpeg-ffmpeg-mjpeg.jpg'))
run(*ff, '-i', 'testsrc2=size=24x16:rate=1', '-frames:v', '1', '-flags', '+bitexact', '-c:v', 'ljpeg', '-pix_fmt', 'bgr24', out('jpeg-ffmpeg-lossless.jpg'))
run(*ff, '-i', 'testsrc2=size=26x14:rate=5', '-frames:v', '3', '-flags', '+bitexact', '-c:v', 'gif', out('gif-ffmpeg-anim.gif'))
run(*ff, '-i', 'testsrc2=size=30x16:rate=5', '-frames:v', '3', '-flags', '+bitexact', '-c:v', 'libwebp_anim', '-loop', '0', out('webp-ffmpeg-anim.webp'))

# ImageMagick 6.9: 16-bit grey PNG (libpng), GIF87a.
run('convert', '-size', '29x31', 'gradient:white-black', '-depth', '16', '-define', 'png:exclude-chunk=tEXt,zTXt,iTXt,tIME', out('png-magick-gray16.png'))
run('convert', '-size', '30x18', 'gradient:red-blue', '+dither', '-colors', '16', f'GIF87:{out("gif-magick-87a.gif")}')
