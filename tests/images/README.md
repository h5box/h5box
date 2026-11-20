# 测试用的样图

`tests/unit/agent-images.test.ts` 等读这里的图，核对按文件头认图、读宽高、截断与动图（`src/agent/image.ts`）。
每种格式至少两个真实编码器写出的小图，都由 `make.py` 用代码现画现编（渐变、方块、斜线），不取自任何别处；
重跑 `python3 tests/images/make.py` 得到逐字节相同的文件（Pillow 12.3、ffmpeg 6.1、ImageMagick 6.9 上核对过）。

- **来源**：本仓库自己生成，图案由 `make.py` 画出；编码器只是工具，不给产物附加条件。
- **许可**：同本仓库，Apache-2.0。

| 文件 | 编码器 | 内容 |
|---|---|---|
| `png-pillow-rgba.png` | Pillow（zlib-ng） | 37x23，RGBA，右三分之一透明 |
| `png-ffmpeg-rgb.png` | ffmpeg png | 40x18，RGB（testsrc2） |
| `png-magick-gray16.png` | ImageMagick（libpng） | 29x31，16 位灰度，带 cHRM、bKGD |
| `jpeg-pillow-baseline.jpg` | Pillow（libjpeg-turbo 3.1） | 45x27，SOF0 |
| `jpeg-pillow-progressive.jpg` | Pillow（libjpeg-turbo 3.1） | 45x27，SOF2 |
| `jpeg-pillow-exif.jpg` | Pillow（libjpeg-turbo 3.1） | 43x26，SOF0，帧头前有 EXIF（APP1） |
| `jpeg-ffmpeg-mjpeg.jpg` | ffmpeg mjpeg | 32x20，SOF0 |
| `jpeg-ffmpeg-lossless.jpg` | ffmpeg ljpeg | 24x16，SOF3（无损，浏览器解不了） |
| `webp-pillow-lossy.webp` | Pillow（libwebp 1.6） | 47x29，VP8 |
| `webp-pillow-lossless.webp` | Pillow（libwebp 1.6） | 47x29，VP8L |
| `webp-pillow-alpha.webp` | Pillow（libwebp 1.6） | 39x25，VP8X + ALPH + VP8 |
| `webp-ffmpeg-anim.webp` | ffmpeg libwebp_anim | 30x16，VP8X 动图 2 帧（第 2 帧 11x9） |
| `gif-pillow-still.gif` | Pillow | 35x22，GIF87a |
| `gif-pillow-anim.gif` | Pillow | 35x22，3 帧，带 NETSCAPE2.0 循环块 |
| `gif-ffmpeg-anim.gif` | ffmpeg gif | 26x14，3 帧 |
| `gif-magick-87a.gif` | ImageMagick | 30x18，GIF87a，16 色 |
