# release 附带的程序包：组件清单

程序包随 v0.9.0 的 release 附带（2026-12-07 01:42 发布，东八）：相对 v0.8.0 新增“演示”（`deckcraft.wasm`、`.desktop`、`.svg`）与“PDF”（`pdfcraft.wasm`、`.desktop`、`.svg`）6 个文件，去掉独立的 `wordcraft-cli.wasm`、`gridcraft-cli.wasm`，换了 14 个文件——合一的 `wordcraft.wasm`、`gridcraft.wasm`（一律由盒子画框）与 `gridcraft.desktop`，工具链 sc3 上去 Asyncify 重编的 `rg`、`fd`、`wl-paste`、`sqlite3`、`make`、`zip`、`sed`、`patch`、`tput`、`xz`、`pgrep`——与 `node.jsexe`（发版回归在 517c89a 的树上生成的那份），共 150 个文件（见“v0.9.0 相对 v0.8.0 的改动”），别的逐字节相同。v0.8.0 的（2026-12-01 18:05 发布，东八）相对 v0.7.0 换了 12 个文件——`python3.wasm`、`python3-lib.tar.gz`（工具链 sc2 上重编，补了 `platform.libc_ver()`）、`gles2-demo.wasm`（带 `--resize`）、`foot-data.tar.gz`（终端留边）、`fonts-noto-sans-sc.tar.gz`、`fonts-office.tar.gz`（这三个数据包的字体缓存按新的默认镜像时间重做）、`wordcraft.wasm`、`gridcraft.wasm`、`wordcraft.desktop`、`gridcraft.desktop`（打开／保存框经 portal 走桌面的选择框，两个程序多链 libdbus）、`wordcraft-cli.wasm`（与桌面版同一次构建；两个 WordCraft 程序导出 LaTeX 的头一行换了）、`node-native.wasmlib`（Mbed TLS 找素数的筛与窗口）——与 `node.jsexe`（发版回归在 366d3dc 的树上生成的那份），仍是 146 个文件（见“v0.8.0 相对 v0.7.0 的改动”），别的逐字节相同。v0.7.0 的（2026-11-30 04:36 发布，东八）相对 v0.6.0 换了 `wordcraft.wasm`、`wordcraft-cli.wasm`、`gridcraft.wasm`、`gridcraft-cli.wasm` 与 `wordcraft.desktop`、`wordcraft.svg`、`gridcraft.desktop`、`gridcraft.svg`（界面名“文档”“表格”、h5box 的图标；两个桌面版另带 EGL 改大小的修复）、`egui-glow-demo.wasm`（同一修复）、`foot.desktop`（换成 h5box 自己的条目）与 `node.jsexe`（发版回归在 d40ff8a 的树上生成的那份），`LICENSES/wordcraft/` 补上内嵌字体的 OFL 文本，仍是 146 个文件（见“v0.7.0 相对 v0.6.0 的改动”），别的逐字节相同。v0.6.0 的相对 v0.5.0 换了 `busybox.wasm`（显示中文）、`bash.wasm`（多打 `bash-wait-for-sigint.patch`）、`wgpu-rs-triangle.wasm`（sc1 上重编）与 `node.jsexe`（发版回归在 b349dd4 的树上生成的那份），加了 31 个文件：WordCraft、GridCraft（各两个程序、桌面条目与图标）、办公字体层 `fonts-office.tar.gz`、eframe 的四个示例（带桌面条目与图标）、wgpu 的三个新示例（其中两个带桌面条目与图标）、`wl-copy`、`wl-paste` 与 `node-amaro.js`，共 146 个文件（见“v0.6.0 相对 v0.5.0 的改动”），别的逐字节相同。v0.5.0 的相对 v0.4.0 换了 `ffmpeg.wasm`（加 OSS 输出）与 `node.jsexe`（发版回归在 070b214 的树上生成的那份），加了图形界面的 17 个程序与数据包、21 个桌面文件（见“v0.5.0 相对 v0.4.0 的改动”）。v0.4.0 的相对 v0.3.0 换了 `python3.wasm`、`python3-lib.tar.gz`、`tzdata.tar.gz`、`zip.wasm`、`unzip.wasm`（重编）与 `node.jsexe`（发版回归在 6aa95a0 的树上生成的那份），加了 `wheels/` 的 23 个 wheel，别的文件逐字节相同（v0.3.0 的相对 v0.1.0 换了 `unzip.wasm`、`ffmpeg.wasm` 与 `node.jsexe`；0.2.0 沿用 0.1.0 的，没有重编）。

v0.5.0 的 GitHub release 只带程序包；它的对应源码附件 `h5box-apps-0.5.0-source.tar` 目前不随 release 发布，留在出附件的机器上（所有者 2026-11-25 定，仍是内部版本）。v0.6.0 照此：GitHub release 带 dist 发布件与程序包，对应源码附件 `h5box-apps-0.6.0-source.tar` 没有上传，留在工作站 `w48-rel060/out-1`。v0.7.0 同样：release 带 dist 发布件、程序包与 `SHA256SUMS`，对应源码附件 `h5box-apps-0.7.0-source.tar`（1,205,053,440 字节，sha256 `f96f598a70fb267c3ad3e88a87b6ccbabc4b63edf98b25415daeb9dd8b4f7b6f`）没有上传（所有者 2026-11-30 定暂不上传），留在工作站 `w50-rel070/out-1`。v0.8.0 也一样：release 带 dist 发布件、程序包与 `SHA256SUMS`，对应源码附件 `h5box-apps-0.8.0-source.tar`（1,219,348,480 字节，sha256 `00fb0552db3f38d18ff3e29254251535f88ddd704f5ae99ce77eedcf7503fbda`）没有上传，留在工作站 `w55-rel080/out-1`。v0.9.0 也一样：对应源码附件 `h5box-apps-0.9.0-source.tar`（1,411,942,400 字节，sha256 `ab670772037565b6e551da27a9bfb654e3a1caf9b118eb690008758f4abb24fc`）没有上传，留在工作站 `w85-rel090/out-1`。v0.4.0 的 GitHub release 带两个附件：`h5box-apps-<版本>.tar.gz`（`demo/apps/` 的预编译程序，装法见 [README](../README.md)）与 `h5box-apps-<版本>-source.tar`（对应源码；v0.1.0、v0.3.0 的附件仍在各自的 release 里）。下表由 0.9.0 附件里的 `THIRD-PARTY.md` 生成（图形界面的程序见后面各节）；完整的组件表（上游地址、源码包与 sha256、补丁、许可文件）和构建记录以附件为准。这些程序不入库，也不在浏览器 bundle 里（见 [NOTICE](../NOTICE)）。

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `busybox.wasm` | BusyBox 1.36.1（打开 Unicode） | GPL-2.0-only | 875eca2 |
| `bash.wasm` | GNU Bash 5.3 + 官方补丁 001–020、h5box 的 `bash-wait-for-sigint.patch` | GPL-3.0-or-later | 4ea7cdc |
| `git.wasm` | Git 2.56.1；链 zlib | GPL-2.0-only | b5159b4 |
| `git-remote-http.wasm` | Git 2.56.1；链 curl / libcurl、Mbed TLS、nghttp2、zlib、Expat | GPL-2.0-only | b5159b4 |
| `curl.wasm` | curl / libcurl 8.23.0；链 Mbed TLS、nghttp2、zlib | curl | b5159b4 |
| `tlsproxy.wasm` | h5box 的 tlsproxy；链 Mbed TLS | Apache-2.0 | b5159b4 |
| `ca-certificates.crt` | Mozilla 的 CA 证书包 2026-11-05 | MPL-2.0 | b5159b4 |
| `python3.wasm`、`python3-lib.tar.gz` | CPython 3.14.10；链 OpenSSL、SQLite、zlib、bzip2 的 libbz2、XZ Utils 的 liblzma、Zstandard 的 libzstd | PSF-2.0 | fb83b04 |
| `sqlite3.wasm` | SQLite 3.54.1；链 linenoise | blessing | 98f684d |
| `node-native.wasmlib` | h5box 的原生库；链 Mbed TLS（带 h5box 的 `mbedtls-small-factors-trial-division.patch`）、Brotli、Zstandard、nghttp2、SQLite | Apache-2.0 | 5f9bdc8 |
| `node.jsexe` | h5box 的 Node.js 运行时；含 Node.js 26.13.1 的 lib/ 与 acorn、minimatch、undici，emnapi、@noble、pako | Apache-2.0（所含部分 MIT 等） | 517c89a |
| `node-amaro.js` | Node.js 运行时擦 TypeScript 类型的内置模块（0.6.0 起，可选，只有直接跑 `.ts` 才要）：Node.js 26.13.1 的 amaro 1.1.11（MIT），内含 swc 的 `@swc/wasm-typescript` 1.15.43（Apache-2.0）；两者的许可原文在文件头 | MIT、Apache-2.0 | 366d3dc |
| `npm.tar.gz` | npm 11.20.0 | Artistic-2.0 | 517c89a |
| `ffmpeg.wasm` | FFmpeg 9.0.2；链 OpenH264、libvpx、Opus、libogg、libvorbis、LAME、libwebp、dav1d、zlib、LLVM 的 libc++、libc++abi | LGPL-2.1-or-later | 3582087（见下） |
| `coreutils.wasm` | GNU coreutils 9.12 | GPL-3.0-or-later | ff4f2ae |
| `grep.wasm` | GNU grep 3.12；链 PCRE2 | GPL-3.0-or-later | ff4f2ae |
| `sed.wasm` | GNU sed 4.10 | GPL-3.0-or-later | 98f684d |
| `find.wasm`、`xargs.wasm` | GNU findutils 4.11.0 | GPL-3.0-or-later | ff4f2ae |
| `gawk.wasm` | GNU awk 5.4.2 | GPL-3.0-or-later | ff4f2ae |
| `diff.wasm`、`cmp.wasm`、`diff3.wasm`、`sdiff.wasm` | GNU diffutils 3.12 | GPL-3.0-or-later | ff4f2ae |
| `patch.wasm` | GNU patch 2.8.1 | GPL-3.0-or-later | 98f684d |
| `tar.wasm` | GNU tar 1.35 | GPL-3.0-or-later | ff4f2ae |
| `make.wasm` | GNU make 4.4.1 | GPL-3.0-or-later | 98f684d |
| `xz.wasm` | XZ Utils 5.8.4 | 0BSD | 98f684d |
| `zstd.wasm` | Zstandard 1.5.7 | BSD-3-Clause OR GPL-2.0-only | ff4f2ae |
| `jq.wasm` | jq 1.8.2 | MIT AND BSD-2-Clause | ff4f2ae |
| `ps.wasm`、`pgrep.wasm`、`free.wasm`、`uptime.wasm` | procps-ng 4.0.7 | GPL-2.0-or-later | ff4f2ae（`pgrep.wasm` 98f684d） |
| `file.wasm`、`file-magic.tar.gz` | file 5.48 | BSD-2-Clause | ff4f2ae |
| `tree.wasm` | tree 2.3.2 | GPL-2.0-or-later | ff4f2ae |
| `tput.wasm`、`terminfo.tar.gz` | ncurses 6.6 | X11-distribute-modifications-variant | ff4f2ae（`tput.wasm` 98f684d） |
| `less.wasm` | less 710；链 ncurses | GPL-3.0-or-later OR Less 许可 | ff4f2ae |
| `zip.wasm` | Info-ZIP zip 3.0 + Debian 3.0-16 的补丁、h5box 的版本行补丁 | Info-ZIP（h5box 的补丁里自有的部分 Apache-2.0 OR MIT） | 98f684d |
| `unzip.wasm` | Info-ZIP unzip 6.0 + Debian 6.0-31 的补丁、ALT Linux 的 iconv 补丁（取自 Ubuntu 6.0-31ubuntu1）、h5box 的两个补丁（默认字符集、版本行） | Info-ZIP（h5box 的补丁里自有的部分 Apache-2.0 OR MIT） | a8057c3 |
| `rsync.wasm` | rsync 3.5.2 | GPL-3.0-or-later | ff4f2ae |
| `ssh.wasm`、`scp.wasm`、`ssh-keygen.wasm` | OpenSSH 客户端 10.6p2 | SSH-OpenSSH | ff4f2ae |
| `column.wasm` | util-linux 的 column 2.42.4 | BSD-3-Clause | ff4f2ae |
| `envsubst.wasm` | GNU gettext 的 envsubst 1.0 | GPL-3.0-or-later | ff4f2ae |
| `tzdata.tar.gz` | IANA 时区数据库 2026f（`zic -b fat`） | 公有领域 | a8057c3 |
| `wheels/` 的 23 个 wheel 与 `SHA256SUMS` | numpy、pandas、matplotlib、Pillow、lxml、pydantic 一族等，各自捆绑的库见附件的 `THIRD-PARTY.md` | 各包各自的宽松许可（逐个列在附件里） | a8057c3、ac6362a、66c5b9f、ce20cc4 |
| `rg.wasm` | ripgrep 15.2.0；链 crates.io 的 crate、PCRE2、Rust 标准库 | Unlicense OR MIT | 98f684d |
| `fd.wasm` | fd 10.5.2；链 crates.io 的 crate、Rust 标准库 | MIT OR Apache-2.0 | 98f684d |
| `lua.wasm` | Lua 5.4.6 | MIT | WALI c8a7c99 |
| `vim.wasm` | Vim 9.0；链 ncurses | Vim | WALI a77af44 |

- 每个 C 程序都静态链接 wali-musl（MIT）、compiler-rt builtins（Apache-2.0 WITH LLVM-exception）与 `wali_rt.c`（MIT）；每个 `.wasm` 都经 `tools/prepare-wasm.mjs` 预处理。`lua.wasm`、`vim.wasm` 是 WALI 项目的预编译程序（`tools/fetch-wali-apps.mjs` 取，钉了提交）。
- v0.3.0 相对 0.1.0 换掉的三个（v0.4.0 又换的见下一节）。v0.3.0 的 `node.jsexe` 是它的回归测试在 1eb313c 的树上生成并使用的那一份（`npm run build:node`；`src/nodejs` 自 0.1.0 以来改过，例如 worker_threads 里线程临结束发出的消息不再丢），同时生成的 `npm.tar.gz` 与 0.1.0 的逐字节相同。另两个在镜像 `h5box-toolchain:w10` 上重编：`unzip.wasm` 在 Debian 的补丁之上加了 ALT Linux 的 iconv 补丁（取自 Ubuntu `6.0-31ubuntu1`，Info-ZIP 许可）、h5box 的默认字符集补丁（`tools/toolchain/patches/infozip-unzip-default-charset.patch`，认 GBK 等非 UTF-8 的文件名）与标明改过的版本行的补丁（`infozip-unzip-this-is-h5box-unzip.patch`，Info-ZIP 许可第 3 条），两个 h5box 补丁里自有的部分 `Apache-2.0 OR MIT`；`ffmpeg.wasm` 带上 `ffmpeg-webcodecs.patch` 里 Vorbis 末尾样本的修复（许可不变），构建时的提交 3582087 是这次修复合入 `main` 之前的那个（合入后是 85e3625；源码附件里是 3582087 的 `tools/toolchain/`，它的 Dockerfile 与 w10 镜像一致）。`zip.wasm` 不变（只带 Debian 的补丁；随 unzip 在 w10 上再编一次，预处理后与包里的逐字节相同）。
- 发新版时：按 `tools/toolchain/` 的脚本重编或沿用，更新附件里的清单与本表；GPL、LGPL、MPL 的组件必须在同一个 release 里附对应源码。

## v0.4.0 相对 v0.3.0 的改动

v0.4.0（2026-11-21 发布）的程序包是它的发版回归所用的那份。两个附件由 `tools/release/` 出，建在 v0.3.0 的附件之上（没变的文件
照旧），见下一节；附件里的 `THIRD-PARTY.md` 给每个新加、变了的文件与组件一行（名字、版本、许可、来源、源码附件里的路径与 sha256）与构建记录，
这里只说改了什么、在附件的哪里。相对 v0.3.0 的程序包换了五个文件、`node.jsexe` 按发版的树重新生成、加了 `wheels/`，别的逐字节相同。

- **`python3.wasm`、`python3-lib.tar.gz`**：带上动态装载（能 import 编成共享库的 C 扩展，[dynamic-loading.md](dynamic-loading.md) 的第 3 步）：
  h5box 的三个补丁 `python-wali-trampoline.patch`、`python-wali-platform.patch`、`python-sum-long-wider-than-ssize_t.patch`（h5box 的部分
  `Apache-2.0 OR MIT`，文件仍是 PSF-2.0），`-rdynamic` 链入整份 wali-musl（MIT，许可不变），libc 的登记表 256 格，一个进程能装 255 个库（第 7 步，
  h5box 自己的 `wali-musl-dlopen.patch`，`Apache-2.0 OR MIT`）；静态链入 `bz2`、`lzma`、`compression.zstd` 的三个库（[toolchain.md](toolchain.md)
  的 Python 一节）：bzip2 1.0.8 的 libbz2（bzip2-1.0.6 许可，即源码包的 `LICENSE`：Julian Seward 的 BSD 式许可；sourceware.org 的
  `bzip2-1.0.8.tar.gz`，sha256 `ab5a0317…0c4a2269`，有维护者的签名）、XZ Utils 5.8.4 的 liblzma（0BSD，`COPYING.0BSD`）、Zstandard 1.5.7 的
  libzstd（BSD-3-Clause OR GPL-2.0-only，按 BSD-3-Clause 用，`LICENSE`）。在 `h5box-toolchain:d7l`（25fccdd 的工具链）上编；`python3-lib.tar.gz`
  与之前在 w13 上编的逐字节相同。这个 `python3.wasm` 要配同一版起的 dist（旧 dist 上它装不了扩展）。附件里：上表这一行是“CPython 3.14.10；链
  OpenSSL、SQLite、zlib、bzip2、liblzma、libzstd”；源码附件加 `upstream/bzip2/bzip2-1.0.8.tar.gz`（xz、zstd 的源码包已在）与
  `h5box/toolchain-25fccdd.tar.gz`，`patches/` 换成 25fccdd 的；`LICENSES/bzip2/`。
- **`tzdata.tar.gz`、`zip.wasm`、`unzip.wasm`**：时区数据改用 `zic -b fat` 编（同一份 2026f，许可不变）；`unzip.wasm` 的版本行补丁改成 ZipInfo
  的页头留着原作者的署名（“Original by Greg Roelofs and the Info-ZIP group.”），`zip.wasm` 加 h5box 的 `infozip-zip-this-is-h5box-zip.patch`
  （照 unzip 的做法标明是 h5box 改过的构建，Info-ZIP 许可第 3 条；补丁里自有的部分 `Apache-2.0 OR MIT`，文件仍是 Info-ZIP 许可）。三个在
  `h5box-toolchain:w10` 上用 a8057c3 的脚本编。附件里：上表的 `zip.wasm` 一行是“Info-ZIP zip 3.0 + Debian 3.0-16 的补丁、h5box 的版本行补丁”；
  源码附件加 `h5box/toolchain-a8057c3.tar.gz`，v0.3.0 那份 `unzip.wasm` 的 `toolchain-3532848.tar.gz` 去掉。
- **`node.jsexe`**：发版回归在 6aa95a0 的树上生成的那份（`npm.tar.gz` 不变）；源码附件的 `h5box/h5box-6aa95a0.tar.gz` 是那棵树，v0.3.0 的
  `h5box-1eb313c.tar.gz` 去掉。
- **`wheels/`**：盒里 Python 的包（[dynamic-loading.md](dynamic-loading.md) 的第 4–6 步；不是程序，`mkrootfs --wheels` 按清单装进镜像，见
  [images.md](images.md) 的“Python 包”），23 个 wheel 与 `SHA256SUMS`。编出的由 `tools/toolchain/wheels/build.sh` 从钉了 sha256 的 sdist 编，
  扩展经 `tools/prepare-wasm.mjs` 预处理，带 `build.sh` 用构建机的 CPython 3.14.10 从各包自己的 `.py` 编的 `.pyc`（许可同那些源文件）；每个扩展都
  以侧模块的形式链 compiler-rt builtins（Apache-2.0 WITH LLVM-exception），libc 用的是 `python3.wasm` 里的 wali-musl（MIT）。纯 Python 的是项目在
  PyPI 上发布的 wheel（各平台同一个）加上 `build.sh` 编的 `.pyc` 与它们在 `RECORD` 里的行，别的条目与发布的逐项相同（`check.sh` 核对
  除了 `RECORD` 与 `__pycache__/*.pyc` 都与发布的那份相同）。许可以源码包里的许可文件为准，逐个核对过（wheel 的 `.dist-info/licenses/` 里带着它们）：

  | 文件 | 组件与版本 | 许可 |
  | --- | --- | --- |
  | `numpy-2.5.5-cp314-cp314-linux_wasm32_wali.whl` | NumPy 2.5.5（不带 BLAS：自带的 lapack_lite；pocketfft、随机数发生器等捆绑件）；h5box 的两个补丁 `numpy-noexcept.patch`、`numpy-long-wider-than-intp.patch`；静态链入 LLVM 的 libc++、libc++abi（位置无关的那份） | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0（`LICENSE.txt` 与它列出的捆绑件的许可文件）；libc++ Apache-2.0 WITH LLVM-exception |
  | `pyyaml-6.0.3-cp314-cp314-linux_wasm32_wali.whl` | PyYAML 6.0.3；静态链入 libyaml 0.2.5 | MIT（`LICENSE`）；libyaml MIT（`License`） |
  | `regex-2026.11.19-cp314-cp314-linux_wasm32_wali.whl` | regex 2026.11.19 | Apache-2.0 AND CNRI-Python（`LICENSE.txt`：源自 CPython 的 `re`，CNRI 的 Python 1.6 许可；其余 Apache-2.0） |
  | `markupsafe-3.0.4-cp314-cp314-linux_wasm32_wali.whl` | MarkupSafe 3.0.4 | BSD-3-Clause（`LICENSE.txt`） |
  | `pandas-3.1.1-cp314-cp314-linux_wasm32_wali.whl` | pandas 3.1.1 与它捆绑的部分（下一段）；h5box 的三个补丁 `pandas-noexcept.patch`、`pandas-lazy-ctypes.patch`、`pandas-neri-schneider-license.patch`；静态链入 LLVM 的 libc++、libc++abi（位置无关的那份） | BSD-3-Clause（`LICENSE`）AND 捆绑件的许可；libc++ Apache-2.0 WITH LLVM-exception |
  | `python_dateutil-2.9.0.post0-py2.py3-none-any.whl` | python-dateutil 2.9.0.post0（纯 Python，PyPI 上发布的 wheel 加上 `.pyc`，别的条目原样；带一份 IANA 时区数据 `dateutil-zoneinfo.tar.gz`，公有领域） | BSD-3-Clause AND Apache-2.0（`LICENSE`：全部代码 BSD-3-Clause，2017-12-01 之后的贡献与改授权的另按 Apache-2.0） |
  | `six-1.17.0-py2.py3-none-any.whl` | six 1.17.0（纯 Python，PyPI 上发布的 wheel 加上 `.pyc`，别的条目原样） | MIT（`LICENSE`） |
  | `pillow-13.0.0-cp314-cp314-linux_wasm32_wali.whl` | Pillow 13.0.0；h5box 的补丁 `pillow-long-wider-than-ssize_t.patch`；静态链入 h5box 的 `ffmpeg/sjlj.c`（setjmp/longjmp 的运行时，Apache-2.0 OR MIT）与 libjpeg-turbo 3.2.1（只有 libjpeg 的 API 库，不带 SIMD、TurboJPEG）、libpng 1.6.59、FreeType 2.15.0（带 BDF、PCF 驱动，不带 HarfBuzz、Brotli、bzip2）、libwebp 1.6.0（带 mux、demux、sharpyuv）、OpenJPEG 2.5.4（只有库）、zlib 1.4 | MIT-CMU（`LICENSE`）；libjpeg-turbo IJG（`LICENSE.md`、`README.ijg`；其中 BSD-3-Clause 的部分（TurboJPEG、构建系统）不在 wheel 里）；libpng libpng-2.0（`LICENSE`）；FreeType 按 FTL（`LICENSE.TXT` 让在 FTL 与 GPL-2.0 之间二选一，`docs/FTL.TXT`），BDF、PCF 驱动是 X11 式的许可（`src/bdf/README`、`src/pcf/README`）；libwebp BSD-3-Clause 与专利授权（`COPYING`、`PATENTS`）；OpenJPEG BSD-2-Clause（`LICENSE`）；zlib Zlib（`LICENSE`）；h5box 的 `sjlj.c` 与补丁里自有的部分 Apache-2.0 OR MIT（补丁改的文件仍是 Pillow 的许可） |
  | `lxml-6.1.3-cp314-cp314-linux_wasm32_wali.whl` | lxml 6.1.3（sdist 里 Cython 3.2.9 生成好的 C）；静态链入 libxml2 2.15.4、libxslt 1.1.45（含 libexslt）、zlib 1.4；字符集用盒里解释器的 musl iconv，不带 libiconv | BSD-3-Clause（`LICENSE.txt`）与 `LICENSES.txt` 列的部分（ElementTree 的代码、CPython 的 difflib：PSF-2.0 等）；libxml2 MIT（`Copyright`；`dict.c`、`list.c` 是同类许可、各自的版权声明）；libxslt、libexslt MIT（`Copyright`）；zlib Zlib |
  | `kiwisolver-1.5.1-cp314-cp314-linux_wasm32_wali.whl` | kiwisolver 1.5.1；编进 cppy 1.3.1 的头文件；静态链入 LLVM 的 libc++、libc++abi、libunwind（带 WebAssembly 异常、位置无关的那份） | BSD-3-Clause（`LICENSE`）；cppy BSD-3-Clause（它的 `LICENSE`）；libc++ 等 Apache-2.0 WITH LLVM-exception |
  | `contourpy-1.4.0-cp314-cp314-linux_wasm32_wali.whl` | ContourPy 1.4.0；编进 pybind11 3.1.0 的头文件；静态链入同上的 libc++ 等 | BSD-3-Clause（`LICENSE`）；pybind11 BSD-3-Clause（它的 `LICENSE`）；libc++ 等 Apache-2.0 WITH LLVM-exception |

  Pillow 的 wheel 照它在 PyPI 上的 wheel 的做法，把六个库的许可文件接在 `LICENSE` 后面（`.dist-info/licenses/LICENSE`），并写明 FreeType 按
  FTL；FTL 要求在文档里写明用了 FreeType（NOTICE 的一句，附件的 `THIRD-PARTY.md` 也有），libjpeg 的 IJG 许可要求写明“基于 Independent JPEG
  Group 的工作”（同上）。lxml 的 `LICENSES.txt` 带着它官方 wheel 所带的 libxml2、libxslt、libexslt 的许可全文（zlib 只写了名字与地址，另列的
  libiconv 这个 wheel 不带）；它说 ElementTree 的部分见 `doc/licenses/elementtree.txt`，附件的 `LICENSES/lxml/` 把它与 `doc/licenses/BSD.txt`
  也带上。

  pandas 的捆绑件（sdist 的 `LICENSES/` 与 `subprojects/fast_float-8.2.10/`，wheel 的 `.dist-info/licenses/` 带着其中 `pyproject.toml`
  列出的那些）：khash（klib，MIT）、ujson（BSD-3-Clause，其中数字解码源自 TCL 的许可、ASCII 变换源自 MODP_ASCII 的 BSD-3-Clause）、
  NumPy 的 datetime 代码（BSD-3-Clause）、musl 的片段（MIT）、Bottleneck 的滚动窗口算法（BSD-2-Clause）、dateutil 的解析代码（同 python-dateutil 的 `LICENSE`）、
  packaging 的版本比较（Apache-2.0）、CPython 的片段（PSF-2.0）、pyperclip（BSD-3-Clause）、SAS 读取的 sas7bdat 与 haven（MIT）、
  StatsBase.jl（MIT）、pyupgrade（MIT）、xsimd（BSD-3-Clause；wasm32 上不编，只在 x86-64、aarch64 上用）、fast_float 8.2.10
  （Apache-2.0 OR BSL-1.0 OR MIT 任选）、`np_datetime.c` 里日期换算所改编的 Neri 与 Schneider 的算法（MIT，sdist 的
  `LICENSES/NERI_SCHNEIDER_LICENSE`；上游的 `license-files` 没列它，`pandas-neri-schneider-license.patch` 把它列进去，wheel 里带着）。

  Rust（PyO3）写的 jiter、pydantic-core、rpds-py 由同一个 `build.sh` 在 `h5box-toolchain-rust:w12` 上从钉了 sha256 的 sdist 编（crate 按
  sdist 的 `Cargo.lock` 从 crates.io 取，Rust 标准库随之从镜像的 rust-src 编进每个扩展），pydantic 一族的其余四个取 PyPI 上发布的 wheel：

  | 文件 | 组件与版本 | 许可 |
  | --- | --- | --- |
  | `jiter-0.19.0-cp314-cp314-linux_wasm32_wali.whl` | jiter 0.19.0；链入 22 个 crate（`jiter.crates.txt`：PyO3 0.30.1、num-bigint、bitvec、lexical 等） | MIT（`LICENSE`）；crate 是 MIT、MIT OR Apache-2.0，zerocopy 是 BSD-2-Clause OR Apache-2.0 OR MIT |
  | `pydantic_core-2.50.5-cp314-cp314-linux_wasm32_wali.whl` | pydantic-core 2.50.5；链入 67 个 crate（`pydantic-core.crates.txt`：jiter 0.19.0、PyO3 0.30.1、regex、serde_json、speedate、url 与 idna 等） | MIT（`LICENSE`）；crate 是 MIT、MIT OR Apache-2.0，另有 Unicode-3.0（idna 用的 `icu_*`、`zerovec`、`yoke` 等 15 个）、Unlicense OR MIT（aho-corasick、memchr）、Zlib（foldhash）、BSD-2-Clause OR Apache-2.0 OR MIT（zerocopy） |
  | `rpds_py-2026.9.1-cp314-cp314-linux_wasm32_wali.whl` | rpds-py 2026.9.1；链入 9 个 crate（`rpds-py.crates.txt`：PyO3 0.29.3、rpds 1.2.1、archery、triomphe 等） | MIT（`LICENSE`；它的 `Cargo.toml` 没写许可）；crate 是 MIT、MIT OR Apache-2.0 |
  | `pydantic-2.14.4-py3-none-any.whl` | pydantic 2.14.4（纯 Python，PyPI 上发布的 wheel 加上 `.pyc`） | MIT（`LICENSE`） |
  | `annotated_types-0.8.0-py3-none-any.whl` | annotated-types 0.8.0（同上） | MIT（`LICENSE`） |
  | `typing_extensions-4.16.0-py3-none-any.whl` | typing-extensions 4.16.0（同上） | PSF-2.0（`LICENSE`：CPython 的许可全文） |
  | `typing_inspection-0.4.5-py3-none-any.whl` | typing-inspection 0.4.5（同上） | MIT（`LICENSE`） |

  三个扩展都链 Rust 标准库（MIT OR Apache-2.0；随之编进去的 std 依赖同 `rg.wasm`、`fd.wasm` 那一行）与 `tools/toolchain/rust/unwind.c` 的
  回溯桩（h5box 自有，`Apache-2.0 OR MIT`）。`.dist-info/sboms/` 是 maturin 按构建机的平台写的 crate 清单（带构建依赖），只作参考；链接的
  crate 以构建输出的 `<包>.crates.txt` 为准。

  附件里：wheel 在 `apps/wheels/`。源码附件的 `upstream/<组件>/` 是各 sdist 与链进扩展的库的源码包（Pillow、lxml 的 zlib 与 Pillow 的 libwebp
  是已有的同一份）、cppy 与 pybind11 钉的 wheel（只有头文件，编进扩展）、纯 Python 包在 PyPI 上发布的 wheel，都按配方钉的 sha256 核对；
  `rust/crates/` 加三个扩展链接的 crate 的原包（75 个新的，`rust/<包>.crates.txt` 是各自的清单，两份 `crates.tsv` 加行）；构建它们的
  `h5box/toolchain-a8057c3.tar.gz`（numpy、pandas、PyYAML、regex、MarkupSafe）、`toolchain-66c5b9f.tar.gz`（Pillow、lxml、kiwisolver、
  contourpy）、`toolchain-ac6362a.tar.gz`（Rust 的三个）、`toolchain-ce20cc4.tar.gz`（matplotlib 与十个纯 Python 包），`patches/` 是 ce20cc4 的。哪个 wheel 是在哪棵树上编的、
  为什么附的是这几个提交，见附件的“构建记录”。构建工具（meson、meson-python、Cython、setuptools、maturin 等）只在构建机上运行、不进 wheel，
  不附源码，源码附件的 `README.md` 按配方列出名字与版本。各组件的许可文件原样在 `LICENSES/<组件>/`（cppy、pybind11 的 wheel 里没带，在这里），
  crate 的在 `LICENSES/rust-crates/<名字>-<版本>/`。
- **`wheels/` 的 matplotlib 与它要的四个纯 Python 包**（[dynamic-loading.md](dynamic-loading.md) 的第 5 步）。matplotlib 由 `build.sh` 在
  `h5box-toolchain:d6x` 上从钉了 sha256 的 sdist 编出（C++ 异常），它的 C/C++ 库走它自己的 meson 子项目（发布包钉 sha256，补丁是 sdist 里的
  `subprojects/packagefiles/`）；四个纯 Python 包同上，是发布的 wheel 加 `.pyc`：

  | 文件 | 组件与版本 | 许可 |
  | --- | --- | --- |
  | `matplotlib-3.11.2-cp314-cp314-linux_wasm32_wali.whl` | matplotlib 3.11.2（带 Agg 2.4、DejaVu、STIX、Computer Modern（BaKoMa）、Last Resort 等字体与色表）；h5box 的补丁 `matplotlib-no-tkagg.patch`、`matplotlib-long-wider-than-size_t.patch`，编进 pybind11 3.1.0 的头文件（打 `pybind11-long-wider-than-ssize_t.patch`）；静态链入 FreeType 2.14.3（带 BDF、PCF 驱动与自带的 gzip，不带 libpng、Brotli、bzip2）、HarfBuzz 14.1.0、libraqm 0.10.5、SheenBidi 3.0.0、Qhull 8.0.2（matplotlib 的 `qhull-143.patch`）、h5box 的 `ffmpeg/sjlj.c` 与 LLVM 的 libc++、libc++abi、libunwind（带 WebAssembly 异常、位置无关的那份） | matplotlib 的许可（PSF 式，`LICENSE/LICENSE`）与 `LICENSE/` 里捆绑件的许可（字体：DejaVu 的 Bitstream Vera 式与公有领域（`mpl-data/fonts/ttf/LICENSE_DEJAVU`）、STIX 与 Last Resort 的 OFL-1.1、Computer Modern 的 BaKoMa 许可；色表：ColorBrewer 的 Apache-2.0 式、Yorick 的 BSD 式；Solarized、Qt4 编辑器的 MIT，JSXTools 的 CC0-1.0；AMS、Courier 10 的只管测试数据，不在 wheel 里）、Agg 2.4（`extern/agg24-svn/src/copying`，留版权声明即可）；FreeType 按 FTL（`LICENSE.TXT` 让在 FTL 与 GPL-2.0 之间二选一，`docs/FTL.TXT`；BDF、PCF 驱动是 X11 式的许可）；HarfBuzz MIT（“Old MIT”，`COPYING`）；libraqm MIT（`COPYING`）；SheenBidi Apache-2.0（`LICENSE`）；Qhull 自己的许可（`COPYING.txt`：随每份拷贝附它的全文，改过的要写明谁、何时、为何改）；pybind11 BSD-3-Clause；libc++ 等 Apache-2.0 WITH LLVM-exception；h5box 的 `sjlj.c` 与补丁里自有的部分 Apache-2.0 OR MIT（补丁改的文件仍是原来的许可） |
  | `cycler-0.12.1-py3-none-any.whl` | cycler 0.12.1 | BSD-3-Clause（`LICENSE`） |
  | `fonttools-4.68.0-py3-none-any.whl` | fontTools 4.68.0（不带编译模块的那个 wheel） | MIT（`LICENSE`）；`LICENSE.external` 列的 Adobe 的字形表（BSD-3-Clause）、cu2qu（Apache-2.0）、取自 PyFilesystem2 的代码（MIT）；它提到的测试字体（OFL）不在 wheel 里 |
  | `packaging-26.3-py3-none-any.whl` | packaging 26.3 | Apache-2.0 OR BSD-2-Clause（`LICENSE`、`LICENSE.APACHE`、`LICENSE.BSD`） |
  | `pyparsing-3.3.3-py3-none-any.whl` | pyparsing 3.3.3 | MIT（`LICENSE`） |

  matplotlib 的 wheel 照它在 PyPI 上的 wheel 的做法，把捆绑件的许可接在 `LICENSE` 后面（`.dist-info/LICENSE`，METADATA 的 `License` 同）：
  sdist 的 `LICENSE/` 里的各个、Agg 的 `copying`、FreeType 的 `FTL.TXT` 与 BDF、PCF 驱动的说明、Qhull 的 `COPYING.txt`（sdist 的 `LICENSE/`
  没有它）与 `qhull-143.patch` 四处改动的说明（谁、何时、为何），并写明 FreeType 按 FTL（NOTICE 的一句同 Pillow）。附件里：源码附件的
  `upstream/matplotlib/` 是 sdist（字体文件也在里面），`upstream/freetype/` 在 Pillow 的 2.15.0 旁边多一份 2.14.3（两版的许可文件逐字相同，
  同用 `LICENSES/freetype/`），`upstream/{harfbuzz,libraqm,sheenbidi,qhull}/` 是另四个库的发布包，pybind11 是 contourpy 那份 wheel
  （matplotlib 的配方另打 `pybind11-long-wider-than-ssize_t.patch`，THIRD-PARTY.md 记在 pybind11 那一行），四个纯 Python 包是配方钉的、PyPI 上
  发布的 wheel；构建它们的 `h5box/toolchain-ce20cc4.tar.gz`。`LICENSES/matplotlib/` 有 sdist 的 `LICENSE/` 全部、`LICENSE_DEJAVU`、字体目录里的
  `LICENSE_STIX`、PDF 核心字体的 `readme.txt` 与 Agg 的 `copying`；`LICENSES/{harfbuzz,libraqm,sheenbidi,qhull,cycler,fonttools,packaging,pyparsing}/`
  是各自源码包或 wheel 里的许可文件。附件的 `THIRD-PARTY.md` 也写明 Qhull 的四处改动与原始源码的出处（http://www.qhull.org）。
- **取舍**（可以再改，许可都是宽松的）：纯 Python 包的对应源码是配方钉的、PyPI 上发布的 wheel（`.pyc` 由它的 `.py` 编），不另钉 sdist；
  `rust/crates/` 只放链进扩展的 crate（`<包>.crates.txt` 列的），过程宏、构建脚本与别的平台的 crate 由 cargo 按同一份 `Cargo.lock` 取；
  wheel 的扩展各在构建时的树上经 `tools/wheels.mjs repack` 预处理，那几棵树不另附（仓库的历史里有）；lxml 里源自 ElementTree 的代码按
  `doc/licenses/elementtree.txt` 引用，不另给 SPDX 名。
- **copyleft**：v0.4.0 新加、重编的文件里没有按 GPL、LGPL、MPL 用的组件。FreeType 让在 FTL 与 GPL 第 2 版之间二选一，按 FTL 用；Zstandard 照旧
  按 BSD-3-Clause 用；lxml 源码包里 GPL 的 `test.py` 不在 wheel 里，它官方 wheel 才带的 libiconv（LGPL-2.1）这里没有；libpng 源码包里的示例程序
  `contrib/gregbook/`（GPL-2.0 与它自己的许可二选一）不编。matplotlib 带的 STIX、Last Resort 字体按 OFL-1.1（字体上的 copyleft：随软件原样
  分发、许可与版权声明随附即可；字体文件就是它的源码，在 matplotlib 的 sdist 里）；fontTools 的 `LICENSE.external` 说的 OFL 测试字体不在 wheel 里。
  这些组件的源码包仍都随附。

## v0.5.0 相对 v0.4.0 的改动

v0.5.0（2026-11-24 发布，UTC）的程序包就是它的发版回归所用的那份（`w10/apps-dk1b.tgz`）；下面各节按做的先后写，当时说的工作站上的包都已随 v0.5.0 发出。

图形界面一期的两个测试客户（[display.md](display.md)“真实的客户端”），在工作站的程序包 `w10/apps-g4.tgz` 里（= `apps-d7.tgz` 加这两个
文件，别的逐字节相同；`apps-g2.tgz` 里是第 3 步之二之前的那一版）。用 `tools/toolchain/build-wayland.sh` 在镜像 `h5box-toolchain:g2` 上编（[toolchain.md](toolchain.md)“Wayland 客户端栈”）：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `wl-client.wasm` | h5box 的 Wayland 测试客户端；链 Wayland 1.24.0 的 libwayland-client（h5box 的 `wayland-no-ffi.patch`）、由 wayland-protocols 1.45 的 `xdg-shell.xml` 生成的代码 | Apache-2.0 OR MIT（h5box 的部分）；Wayland 与 wayland-protocols 是 MIT | 19712fc |
| `sdl3-demo.wasm` | h5box 的 SDL3 示例；链 SDL3 3.4.20（h5box 的三个补丁：`sdl3-wayland-framebuffer.patch`、`sdl3-wayland-no-egl.patch`、`sdl3-no-dynapi.patch`）、Wayland 1.24.0 的 libwayland-client、-cursor、-egl、libxkbcommon 1.13.2 | Apache-2.0 OR MIT（h5box 的部分）；SDL3 是 Zlib；Wayland 是 MIT；libxkbcommon 是 MIT AND MIT-open-group AND HPND AND HPND-sell-variant AND DEC 的许可（它的 `LICENSE` 里软件那一部分） | 19712fc |

- 两个都静态链接 wali-musl 与 compiler-rt builtins（同上表的说明），经 `tools/prepare-wasm.mjs` 预处理（只加信号检查）。补丁里 h5box 自有的部分
  `Apache-2.0 OR MIT`，文件仍在各自的许可之下。Meson 1.12.1（Apache-2.0）只是构建工具，不进产物。
- 许可文件：Wayland 与 wayland-protocols 的 `COPYING`、libxkbcommon 的 `LICENSE`（它收集了源码树里各文件的声明，都是 MIT/X11 式的）、SDL 的
  `LICENSE.txt`（Zlib）。都是宽松许可：照下一个版本起的做法，源码附件不放它们的源码，清单给上游地址、版本与 sha256（见 toolchain.md 的表）。

图形界面一期的终端 foot（[display.md](display.md)“foot：终端”）的两个文件，在工作站的程序包 `w10/apps-g5.tgz` 里（98,349,286 字节，
sha256 `16f1abed95cbe0cbade4c188cf004ef857f107cebffeebcf24f628fdf6eff068`；= `apps-g4.tgz` 加这两个文件，别的 78 个逐字节相同）。用
`tools/toolchain/build-foot.sh`（在 `build-wayland.sh` 之后）在镜像 `h5box-toolchain:g5` 上编，`foot-data.mjs` 出数据包（[toolchain.md](toolchain.md)“foot”）；
两个都只在镜像点名 foot 时进去（mkrootfs 的 `NAMED_ONLY`），不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `foot.wasm`（3,377,916 字节，sha256 `1ff96217fce9ba593cd3155dcd833d05707cb3e19d55c66c082e5c2de313d88b`） | foot 1.28.0；静态链 fcft 3.3.3、tllist 1.1.0（只有头文件）、pixman 0.46.4、FreeType 2.15.0、fontconfig 2.18.4、Expat 2.10.0、Wayland 1.24.0 的 libwayland-client 与 -cursor（h5box 的 `wayland-no-ffi.patch`）、libxkbcommon 1.13.2，与由 wayland-protocols 1.45 生成的代码 | foot、fcft、tllist、pixman、Expat、Wayland、wayland-protocols 是 MIT；FreeType 取 FTL（它是 FTL 或 GPL-2.0 二选一）；fontconfig 是 HPND-sell-variant AND MIT AND MIT-Modern-Variant AND Unicode-TOU；libxkbcommon 同上表 | 43847bd |
| `foot-data.tar.gz`（410,083 字节，sha256 `8e275f2246b0353f7273cdff89cb4e709abd1a2b0cba31b62725fc1744f58b75`） | DejaVu Sans Mono 2.35 的常规、粗体与它的 `LICENSE`（取自程序包里 matplotlib 3.11.2 的 wheel，与 `dejavu-fonts-ttf-2.35.tar.bz2` 里的逐字节相同）；h5box 的 `fonts.conf`、`foot.ini`；foot 1.28.0 的 terminfo（镜像里的 `tic` 编的）；fontconfig 2.18.4 的 fc-cache 做的字体缓存 | DejaVu 的字体是 Bitstream Vera 与 Arev 的字体许可（宽松；DejaVu 自己的改动属公有领域），见它的 `LICENSE`；`fonts.conf`、`foot.ini` 是 h5box 的 Apache-2.0 OR MIT；terminfo 随 foot 是 MIT | 43847bd |

- `foot.wasm` 静态链接 wali-musl 与 compiler-rt builtins（同上），FreeType 里并进了 h5box 的 `ffmpeg/sjlj.c`（WebAssembly 异常的 setjmp）；经
  `tools/prepare-wasm.mjs` 预处理（为 fork 过 Asyncify，加信号检查）。foot 与这一批新加的库都没打补丁。Meson 1.12.1、gperf 3.1 只是构建工具，不进产物。
- 许可文件（`build-foot.sh` 收在输出的 `licenses/`）：foot、fcft、tllist 的 `LICENSE`，pixman、Expat、fontconfig 的 `COPYING`，FreeType 的
  `docs/FTL.TXT`；Wayland、wayland-protocols、libxkbcommon 的同上；DejaVu 的 `LICENSE` 在数据包里。FreeType 的许可要求在文档里写明用了它
  （FTL 第 3 条），NOTICE 里 foot 那一段已有那一句（“Portions of this software are copyright …”）。都是宽松许可：源码附件不放它们的源码，清单给上游地址、版本与 sha256（toolchain.md“foot”的表）。

图形界面一期收尾（[display.md](display.md)“LVGL：小部件演示”“真实的客户端”）的两个文件，在工作站的程序包 `w10/apps-g6.tgz` 里
（98,751,777 字节，sha256 `6278b5985ae78f2c6b81a4860c526c02aaf198ad93985697f06aa5d97d8e0cb1`；= `apps-g5.tgz` 加 `lvgl-demo.wasm`、换掉
`sdl3-demo.wasm`，别的 79 个逐字节相同）。在镜像 `h5box-toolchain:g5` 上编（[toolchain.md](toolchain.md)“LVGL”“Wayland 客户端栈”）；
`lvgl-demo.wasm` 只在镜像点名它时进去（mkrootfs 的 `NAMED_ONLY`），不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `lvgl-demo.wasm`（1,057,123 字节，sha256 `54b3840cd057591e5c3d68411afb91e891c26ac450e606bd7e784bd1322d43a3`） | h5box 的 LVGL 示例；静态链 LVGL 9.6.0（h5box 的 `lvgl-wayland-memfd.patch`；内置字体只有 UNSCII 16，演示自带的图片）、Wayland 1.24.0 的 libwayland-client 与 -cursor（`wayland-no-ffi.patch`）、libxkbcommon 1.13.2，与由 wayland-protocols 1.45 的 `xdg-shell.xml`、`xdg-output-unstable-v1.xml` 生成的代码 | Apache-2.0 OR MIT（h5box 的部分）；LVGL 是 MIT（UNSCII 字体是公有领域）；Wayland、wayland-protocols 是 MIT；libxkbcommon 同上表 | 524beb6（`tools/toolchain` 的树与构建时用的相同） |
| `sdl3-demo.wasm`（1,854,547 字节，sha256 `ab880a89182fcbe25bbab9b7d2408ccb9d36f9d054b7c9864f75a2b24ef13e48`；换掉 `apps-g5.tgz` 的那一份） | 同上表的 `sdl3-demo.wasm`，程序加了菜单、工具提示与 `--hidpi`；库与补丁不变 | 同上表 | 425e393 |

- `lvgl-demo.wasm` 静态链接 wali-musl 与 compiler-rt builtins（同上），经 `tools/prepare-wasm.mjs` 预处理（只加信号检查）。LVGL 的补丁里 h5box 的
  部分 `Apache-2.0 OR MIT`，文件仍在 LVGL 的 MIT 之下。
- 许可文件：LVGL 的 `LICENCE.txt`（`build-lvgl.sh` 收在输出的 `licenses/`）；Wayland、wayland-protocols、libxkbcommon 的同上。都是宽松许可：
  源码附件不放它们的源码，清单给上游地址、版本与 sha256（toolchain.md“LVGL”的表）。
- **没带的**：LVGL 内置的 Montserrat 字体与符号（字形来自 Montserrat 与 Font Awesome 5 Free，SIL OFL 1.1，LVGL 的许可说明没写这一层）。
  要带的话发版时 NOTICE 与许可文件里要加 OFL 的全文与两份字体的版权声明；带不带待项目所有者定。

图形界面二期第 1 步（[gui.md](gui.md)“二期第 1 步”，[display.md](display.md)“OpenGL ES 的窗口”）的三个程序，在工作站的程序包 `w10/apps-g7.tgz` 里
（99,450,957 字节，sha256 `e095b6fa7da96ecd925a4b1d5834f8ae34b2b02d15d64147fac02e9eb7426d59`；= `apps-g6.tgz` 加这三个文件，别的 81 个逐字节相同）。
用 `tools/toolchain/build-gles.sh`（在 `build-wayland.sh` 之后）在镜像 `h5box-toolchain:g5` 上编（[toolchain.md](toolchain.md)“OpenGL ES”）；三个都只在
镜像点名时进去（mkrootfs 的 `NAMED_ONLY`），不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `gles2-demo.wasm`（136,289 字节，sha256 `1c30d2ee6d26767e9fbdec783db51caf96713b7aa62ba4aa784d6e02d8984a82`） | h5box 的 GL 示例；静态链 h5box 的 libEGL、libGLESv2（用 Khronos 的头文件编），Wayland 1.24.0 的 libwayland-client 与 -egl（`wayland-no-ffi.patch`），由 wayland-protocols 1.45 的 `xdg-shell.xml` 与 h5box 的 `h5box-gpu-v1.xml` 生成的代码 | Apache-2.0 OR MIT（h5box 的部分）；Khronos 的头文件是 Apache-2.0 与 MIT（只有类型与常量进产物）；Wayland、wayland-protocols 是 MIT | afa063f |
| `es2gears.wasm`（121,097 字节，sha256 `a280283b4b0740d547857146b0c5823ad1fc1f44b6f710005ad2877efd6bd532`） | mesa-demos 9.0.0 的 `es2gears.c`、eglut（`eglut.c`）与 `util/matrix.c`，h5box 的 `eglut-h5box.c` 代替 eglut 的 Wayland 部分；库同上 | mesa-demos 的三个文件是 MIT（各文件开头的声明）；其余同上 | afa063f |
| `sdl3-gl-demo.wasm`（1,994,777 字节，sha256 `e5e5baa2dbd08f2789b5ec1fe2acf9e861640fdd69293835eada5d6431e6b123`） | h5box 的 SDL3 渲染器对照示例；静态链 SDL3 3.4.20（开 OpenGL ES 与 `SDL_VIDEO_STATIC_ANGLE` 再编的一份，h5box 的三个补丁同 `sdl3-demo.wasm`）、libEGL、libGLESv2、Wayland 1.24.0 的 libwayland-client、-cursor、-egl、libxkbcommon 1.13.2 | Apache-2.0 OR MIT（h5box 的部分）；SDL3 是 Zlib；其余同上两行与 `sdl3-demo.wasm` | afa063f |

- 三个都静态链接 wali-musl 与 compiler-rt builtins（同上），经 `tools/prepare-wasm.mjs` 预处理（gles2-demo、es2gears 只加信号检查；sdl3-gl-demo
  与 sdl3-demo 一样为 fork 过 Asyncify）。产物是在 afa063f 之前、从与它相同的 C 源码编出的。
- 许可文件（`build-gles.sh` 收在输出的 `licenses/`）：SDL3 的 `LICENSE.txt`，mesa-demos 三个文件开头的声明（mesa-demos 的发布包没有单独的许可
  文件），Khronos 头文件的声明；Wayland、wayland-protocols、libxkbcommon 的同上。都是宽松许可：源码附件不放它们的源码，清单给上游地址、
  版本与 sha256（toolchain.md“OpenGL ES”的表）。
- NOTICE 里已写明：mesa-demos 的三个文件与 Khronos 的头文件在“The OpenGL ES examples gles2-demo.wasm, es2gears.wasm and sdl3-gl-demo.wasm …”一段，Emscripten 的 library_webgl.js 在它前面“The GPU worker, dist/gpu.worker.js …”一段。

图形界面二期第 2 步（[gui.md](gui.md)“二期第 2 步”，[display.md](display.md)“OpenGL ES 的窗口”）的程序，在工作站的程序包 `w10/apps-g8.tgz` 里
（100,978,414 字节，sha256 `dd53ee411c38c838b0c9f2ca0047bd0c725bec50349e96718585eb45dc0050a8`；= `apps-g7.tgz` 加 3 个文件、换掉 3 个，别的
81 个逐字节相同）。在镜像 `h5box-toolchain:g5` 上编（[toolchain.md](toolchain.md)“OpenGL ES”“raylib 与 Dear ImGui”）；都只在镜像点名时进去
（mkrootfs 的 `NAMED_ONLY`），不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `raylib-demo.wasm`（814,396 字节，sha256 `60b6c2d523d04ac5f02e8911f1e91eb7017af7c307cd5925696db815e452b679`） | h5box 的 raylib 示例；静态链 raylib 6.2（rcore、rshapes、rtextures、rtext，含 rlgl、rprand）与它带的 GLFW 3.5.1（Wayland 后端；h5box 的 `glfw-modules.c` 代替 `posix_module.c`）、stb_image_resize2、由 GLFW 带的 Wayland 协议文件生成的代码，h5box 的 libEGL、libGLESv2，Wayland 1.24.0 的 libwayland-client、-cursor、-egl（`wayland-no-ffi.patch`），libxkbcommon 1.13.2 | Apache-2.0 OR MIT（h5box 的部分）；raylib、GLFW 是 Zlib（rprand 里 Xoshiro128**、SplitMix64 的部分是公有领域）；stb_image_resize2 是 MIT 或公有领域（Unlicense）；Wayland 与它的协议文件是 MIT；libxkbcommon、Khronos 的头文件同上两表 | d3e4eea |
| `imgui-demo.wasm`（3,548,628 字节，sha256 `7d2a629a44943e207972c0c9f10761ed0c371290eb7ddb15b7f1ec6d44d1c1a9`） | Dear ImGui 1.93.0 自己的 SDL3 + OpenGL3 示例（`imgui*.cpp`、`imstb_*.h`、两个后端、`examples/example_sdl3_opengl3/main.cpp` 原样；内置字体 ProggyClean、ProggyForever）；静态链 SDL3 3.4.20（带 OpenGL ES 与手柄子系统再编的一份，h5box 的三个补丁同 `sdl3-demo.wasm`）、libEGL、libGLESv2、Wayland 1.24.0 的库、libxkbcommon 1.13.2，与 LLVM 的 libc++、libc++abi | Dear ImGui 是 MIT（`imstb_*.h` 是 stb 的，MIT 或公有领域；两种字体是 MIT）；SDL3 是 Zlib；libc++ 等 Apache-2.0 WITH LLVM-exception；其余同上 | d3e4eea |
| `gles3-check.wasm`（112,284 字节，sha256 `9738e572b420b303e79da828670d579b62edf5417785fa8e68103b3379357b0d`） | h5box 的 ES 3.0 测试程序；库同 `gles2-demo.wasm` | 同 `gles2-demo.wasm` | d3e4eea |
| `gles2-demo.wasm`（139,890 字节，sha256 `f4fe0066224ddb63086a9e0ac2b43382ebfc1de434b05560fa720bb9bbedbb50`；换掉 `apps-g7.tgz` 的那一份） | 同上表；libGLESv2 补齐 ES 3.0、提速，EGL 修了旧版本表面的 damage，程序加 `--compositor` | 同上表 | d3e4eea |
| `es2gears.wasm`（122,467 字节，sha256 `a4ef776000caf239a5b17e863a94aa512ab9c7768c582f9e01b283c6784cb9a4`；换掉的） | 同上表，库重编 | 同上表 | d3e4eea |
| `sdl3-gl-demo.wasm`（2,215,599 字节，sha256 `96a81badfebcc1ad17392ccc10ddaedd72d02bf78b069278fe7d2532b7fd13c5`；换掉的） | 同上表，库重编；SDL3 带手柄子系统 | 同上表 | d3e4eea |

- 都静态链接 wali-musl 与 compiler-rt builtins（同上），经 `tools/prepare-wasm.mjs` 预处理（raylib-demo、gles3-check、gles2-demo、es2gears 只加
  信号检查；imgui-demo、sdl3-gl-demo 为 fork 过 Asyncify）。raylib、GLFW、Dear ImGui 都没打补丁。产物是在 d3e4eea 之前、从与它相同的源码编出的。
- 许可文件（`build-raylib.sh`、`build-imgui.sh` 收在输出的 `licenses/`）：raylib 的 `LICENSE`、GLFW 的 `LICENSE.md`、stb_image_resize2
  的许可段，Dear ImGui 的 `LICENSE.txt`、SDL3 的 `LICENSE.txt`；其余同上。都是宽松许可：源码附件不放它们的源码，清单给上游地址、版本与
  sha256（toolchain.md“raylib 与 Dear ImGui”的表）。没有 copyleft 的部件。
- NOTICE 里已写明：“The OpenGL ES programs raylib-demo.wasm, imgui-demo.wasm and gles3-check.wasm …”一段（接在 OpenGL ES 示例那一段后）。

浏览器能力第一批（[display.md](display.md)“指针锁、全屏与键盘锁”）换掉的一个文件，在工作站的程序包 `w10/apps-g9.tgz` 里（100,976,215 字节，
sha256 `6eaa13175dfafc99ed23567d0e8db1219b56b3ce65ca877c1e3c61a3f3a3df6b`；= `apps-g8.tgz` 换掉 `raylib-demo.wasm`，别的 86 个逐字节相同）。
在镜像 `h5box-toolchain:g5` 上编（[toolchain.md](toolchain.md)“raylib 与 Dear ImGui”），只在镜像点名时进去：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `raylib-demo.wasm`（815,375 字节，sha256 `3725a8dfc737eca19cd9f81638d4077eea2ba8c864c6eb54d4b416314ead4dfc`；换掉 `apps-g8.tgz` 的那一份） | 同上表的 `raylib-demo.wasm`，示例加了 L（`DisableCursor()`）、F（`ToggleFullscreen()`）与 `--lock`；库与部件不变（GLFW 带的 Wayland 协议文件里本来就有相对指针与指针约束两个，生成的代码这回被用上） | 同上表 | 2a32784 |

- 产物是在 2a32784 之前、从与它相同的源码编出的；预处理同上表（只加信号检查）。许可文件与 NOTICE 要加的段落同上表，不用另加。

声音（[audio.md](audio.md)，盒里的 `/dev/dsp`）重编的四个程序，在工作站的程序包 `w10/apps-au1.tgz` 里（101,038,408 字节，sha256
`abeafc8ba82a011503cf54b9b44c750e863fd2b56726115027e3b8961886ed27`；= `apps-g8.tgz` 换掉这四个文件，别的 83 个逐字节相同）。在镜像
`h5box-toolchain:g5` 上编（[toolchain.md](toolchain.md)“声音（OSS）”）；组件、版本与许可都不变，只多编进了各自已有的部分：

| 文件 | 改了什么 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `ffmpeg.wasm`（26,953,144 字节，sha256 `23f1c2a56be90b3aa3cd98a739950e9f05867d70294a8c0c1fb5fef2b4952f9a`；换掉的） | 默认（LGPL）版加 FFmpeg 自己的 `oss` 输出设备（`libavdevice/oss.c`、`oss_enc.c`）；改在 g5 上编（以前是 `w7-ffmpeg`），带上 w10 起的 libc 修正 | 不变：LGPL-2.1-or-later | de5af0a |
| `sdl3-demo.wasm`（1,958,736 字节，sha256 `2912222365f081b010327bff0678a9a92d73395a4697433cf354fa1f03f64a33`；换掉的） | SDL3 加音频子系统与 OSS（`dsp`）驱动；程序加 `--beep` | 不变 | de5af0a |
| `sdl3-gl-demo.wasm`（2,258,388 字节，sha256 `a38a9cfd88ed517bdf1d79e407c3afa3973df91aa00ebcbda200e00d7068046e`；换掉的） | SDL3 加音频子系统与 OSS 驱动 | 不变 | de5af0a |
| `imgui-demo.wasm`（3,591,025 字节，sha256 `c7110ce3a59e6b3e6f2e93a7c0cfca3e44701d86be968a722d797127f600aaaa`；换掉的） | 同上（链的是 `build-gles.sh` 的 SDL3） | 不变 | de5af0a |

- 预处理同前（ffmpeg 只加信号检查，三个 SDL 程序为 fork 过 Asyncify）。产物是在 de5af0a 之前、从与它相同的源码编出的。
- 没有新的第三方组件，许可文件与 NOTICE 不用加东西：多编进来的都是 SDL3（Zlib）与 FFmpeg（LGPL）自己的源文件。GPL 版 FFmpeg 没有重编，
  发版时要的话照同样的开关重编。
- 上面两批合起来的程序包是 `w10/apps-g9-au1.tgz`（101,040,118 字节，sha256
  `99300fc43677bbb800138dbfa9411d7fc6dcdec9992c818324be49499ba73742`；= `apps-g9.tgz` 换上这四个文件，87 个文件逐个核对过），输入法那一批合入之前的回归默认用它。

浏览器能力第二批（[display.md](display.md)“输入法”，[images.md](images.md)“字体”）换掉的三个文件与新加的一个，在工作站的程序包
`w10/apps-g10.tgz` 里（108,194,030 字节，sha256 `d244049425d4a6b62eb2ad96af5c4018a2cbbb58357444538b1d5daf0392aa38`；= `apps-g9.tgz` 换掉
`foot.wasm`、`foot-data.tar.gz`、`wl-client.wasm`，加 `fonts-noto-sans-sc.tar.gz`，别的 84 个逐字节相同）。在镜像 `h5box-toolchain:g5` 上编
（[toolchain.md](toolchain.md)“foot”“Wayland 客户端栈”“CJK 字体层”）；`fonts-noto-sans-sc.tar.gz` 与 foot 一样只在镜像点名时进去，不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `foot.wasm`（3,390,241 字节，sha256 `174398190c1f1568c2ca50962366e62a38ce2ab14f417d9b8fbf8792fa5d0a85`；换掉 `apps-g5.tgz` 起的那一份） | 同上表的 `foot.wasm`，编时打开输入法（`-Dime=true`：多链进由 wayland-protocols 1.45 的 `text-input-unstable-v3.xml` 生成的代码）；库与部件不变 | 同上表；`text-input-unstable-v3.xml` 生成的代码随该文件的声明（HPND-sell-variant 式，宽松） | 944b7f3 |
| `foot-data.tar.gz`（410,229 字节，sha256 `03d4e9d43621db46368a0c18939221a2e1e79a0cc130085524fed5f1ee74fe7d`；换掉的） | 同上表，`fonts.conf` 最后读 `conf.d`；字体、缓存、terminfo 逐字节同前 | 同上表 | 944b7f3 |
| `wl-client.wasm`（111,722 字节，sha256 `bc0e05c439262841a7e74ea04c17d1be2b1569d3008f1cdb0ec6ffdb911da9e5`；换掉 `apps-g4.tgz` 起的那一份） | 同上表的 `wl-client.wasm`，加 `--text-input`：多链进由 `text-input-unstable-v3.xml` 生成的代码 | 同上表；生成的代码同 foot 这一行 | 9abb912 |
| `fonts-noto-sans-sc.tar.gz`（7,209,006 字节，sha256 `68bec6393153fdbe87fda26dbf400ce53605dfd5beccd5110c3da46b4807dbe1`；新） | Noto Sans SC 2.004 的常规体 `NotoSansSC-Regular.otf`（noto-cjk Sans2.004 的发布附件 `18_NotoSansSC.zip`，sha256 `4d107c09ada479d3e48b6e78c83835773cbd9214bf6e12cdb7b60f8e068292ec`；字体 `faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9`）与它的 `LICENSE`；h5box 的 `65-noto-sans-sc.conf`；fontconfig 2.18.4 的 fc-cache 做的缓存 | 字体是 SIL OFL 1.1（© 2014-2021 Adobe，字体的 name 表；原样再分发，没有改动）；`65-noto-sans-sc.conf` 是 h5box 的 Apache-2.0 OR MIT | ca63746 |

- 产物是在表里的提交之前、从与它们相同的源码编出的：上传到工作站编 foot 与 wl-client 的源码包里，这两个程序用到的脚本、补丁与源文件与 980b43e 的相同
  （980b43e 的 `build-wayland.sh` 另带声音那一批给 SDL3 加的开关，wl-client 不链 SDL3）；
  `foot-data.tar.gz`、`fonts-noto-sans-sc.tar.gz` 在本机用同样的脚本与配置做的。`foot.wasm`、`wl-client.wasm` 的预处理同上表（foot 为 fork 过
  Asyncify；wl-client 只加信号检查）。字体文件原样，没有子集化或改动。
- 许可文件：OFL 1.1 的全文在数据包里（`/usr/share/fonts/noto-sans-sc/LICENSE`）；`text-input-unstable-v3.xml` 的声明随 wayland-protocols 的源码
  （同上表，源码附件不放宽松许可组件的源码，清单给地址、版本与 sha256）。OFL 要求字体随软件分发时附上版权声明与许可：数据包里有许可，版权
  声明在字体文件的 name 表里。
- 与声音那一批合起来的程序包是 `w10/apps-g10-au1.tgz`（108,260,988 字节，sha256
  `e56de5e6c26e2a763db62f8fb5019bc10144033999f6febed6d53763d5c595c4`；= `apps-g9-au1.tgz` 换上这三个文件、加字体层，88 个文件逐个核对过），
  输入法那一批合入时回归默认用它，foot 打补丁之后换成 `apps-g10b.tgz`。
- `NOTICE` 里已加：字体层一段（Noto Sans SC 与它的 OFL 1.1），foot 与 wl-client 两段各一句（由 `text-input-unstable-v3.xml` 生成的代码）。

foot 不再丢输入法提交的字（[display.md](display.md)“输入法”的 foot 一条）：重编的 `foot.wasm` 在工作站的程序包 `w10/apps-g10b.tgz` 里
（108,246,775 字节，sha256 `276978554edec3ca827f0f2356b22947b7a659295beab181213bd69956fce369`；= `apps-g10-au1.tgz` 只换 `foot.wasm`，别的 87 个
逐字节相同，逐个核对过；回归默认用它）。在镜像 `h5box-toolchain:g5` 上编（[toolchain.md](toolchain.md)“foot”）：

| 文件 | 改了什么 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `foot.wasm`（3,390,264 字节，sha256 `32db6449ced5af73aa686c89d3b61c45b25efd3233e4b4561ab62b49fbebeff8`；换掉的） | **改过的构建**：foot 1.28.0 打了 h5box 的 `patches/foot-ime-done-serial.patch`（`ime.c`：序号落后的 text-input `done` 照协议应用，只丢最后一次 `enable`、`disable` 之前的；`wayland.h` 的座位多一个字段）；库、部件与开关不变 | 不变；补丁里 h5box 写的部分是 Apache-2.0 OR MIT，文件仍是 foot 的 MIT | e254ce4（`tools/toolchain` 的树与构建时用的相同） |

- 上传到工作站的源码包是 e254ce4 的 `tools/toolchain`（`git archive`）；预处理同前（为 fork 过 Asyncify，5,139 个循环加信号检查）；`fc-cache.wasm`
  与之前逐字节相同。没有新的第三方组件、没有新的许可文件；`NOTICE` 里 foot 一段写明只有 foot 打了这个补丁。

拖入、粘贴图片与常亮（[display.md](display.md)“拖放”“剪贴板”“常亮”）：重编的 `sdl3-demo.wasm` 在工作站的程序包 `w10/apps-g11.tgz` 里
（108,262,920 字节，sha256 `7f8b71a3aa0ee6da9a82e6d21c8320677489405760c757e97fc65b9ecb56e528`；= `apps-g10b.tgz` 只换 `sdl3-demo.wasm`，别的 87 个
逐字节相同，逐个核对过）。在镜像 `h5box-toolchain:g5` 上用 `build-wayland.sh` 编（[toolchain.md](toolchain.md)“Wayland 客户端栈”）：

| 文件 | 改了什么 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `sdl3-demo.wasm`（1,961,306 字节，sha256 `3a1eaf310616352a4b0dd46f04d4db513d7baecb73872d34bd16b28d1304b874`；换掉的） | 程序打印 SDL 的拖放事件（拖来的文件读一遍报大小与 CRC-32）、Ctrl+V 先读 `image/png`、F3 切换屏保；库、补丁与开关不变 | 不变 | cf2ee03 |

- 库没变的凭据：同一次构建里把改之前的 `sdl3-demo.c` 链上新编的库、照样预处理，与 `apps-g10b.tgz` 里的 `sdl3-demo.wasm` 逐字节相同（sha256
  `2912222365f081b010327bff0678a9a92d73395a4697433cf354fa1f03f64a33`）。预处理同前（为 fork 过 Asyncify，2,971 个循环加信号检查）。没有新的第三方
  组件、没有新的许可文件。合成器的协议表多了 wayland-protocols 1.45 的 `idle-inhibit-unstable-v1.xml`（MIT，Samsung Electronics 2015），在
  `dist/display.js` 里，不在程序包里；`NOTICE` 里协议表那一段（“The display (src/display/, docs/display.md) …”）已列这份文件。

图形界面三期第 1 步（[webgpu.md](webgpu.md)）的示例，在工作站的程序包 `w10/apps-g12e.tgz` 里（108,308,688 字节，sha256
`59810af2ebc77a786590993c3a07668e36514a1a99a91e63cc773221e3eacf8f`；= `apps-g11.tgz` 加这一个文件，别的 88 个逐字节相同，逐个核对过）。用
`tools/toolchain/build-webgpu.sh`（在 `build-wayland.sh` 之后）在镜像 `h5box-toolchain:g12` 上编（[toolchain.md](toolchain.md)“WebGPU”）；只在镜像
点名时进去（mkrootfs 的 `NAMED_ONLY`），不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `wgpu-triangle.wasm`（149,444 字节，sha256 `65f73837b888e2faf7854cd3a7d9e76845f72931116a2bee5f69a9a48b9debaf`；新） | h5box 的 WebGPU 示例；静态链 h5box 的 libwebgpu（用 webgpu-headers a1dc7740 的 `webgpu.h` 编，其中由 webgpu.yml 生成的表与编码器）、Wayland 1.24.0 的 libwayland-client（`wayland-no-ffi.patch`），与由 wayland-protocols 1.45 的 `xdg-shell.xml`、h5box 的 `h5box-gpu-v1.xml` 生成的代码 | Apache-2.0 OR MIT（h5box 的部分）；webgpu-headers 是 BSD-3-Clause；Wayland、wayland-protocols 是 MIT | cf514f1 |

- 静态链接 wali-musl 与 compiler-rt builtins（同上），经 `tools/prepare-wasm.mjs` 预处理（只加信号检查，331 个循环）。产物是在 cf514f1 之前、
  从与它相同的 C 源码编出的（`tools/toolchain` 上传到工作站编，与提交后的逐个核对过相同）。
- 许可文件：webgpu-headers 的 `LICENSE`（`build-webgpu.sh` 收在输出的 `licenses/webgpu-headers.txt`）；Wayland、wayland-protocols 的同上。都是
  宽松许可：源码附件不放它们的源码，清单给上游地址、版本与 sha256（toolchain.md“WebGPU”的表）。没有 copyleft 的部件。
- NOTICE 里已写明：“The GPU worker's WebGPU part, dist/gpu.webgpu.js …”一段（webgpu-headers 的提交、许可与由 webgpu.yml 生成的两个文件）。

图形界面三期第 2 步（[webgpu.md](webgpu.md)“几个线程”“计算”“一个进程几个窗口”“现成的程序”）的程序，在工作站的程序包 `w10/apps-g13b.tgz` 里
（109,575,479 字节，sha256 `221bd03764448211aa5a24a488bc1206e549183a31e278e18d4605874bf64274`；= `apps-g12e.tgz` 加 3 个文件、换掉 7 个，别的 82 个逐字节相同，逐个核对过；先做的 `apps-g13.tgz` 只少 `wgpu-windows.wasm`，别的逐字节相同，已删）。在镜像
`h5box-toolchain:g12` 上用 `build-wayland.sh`、`build-webgpu.sh`、`build-gles.sh`、`build-raylib.sh`、`build-imgui.sh` 编（[toolchain.md](toolchain.md)
“OpenGL ES”“WebGPU”“raylib 与 Dear ImGui”）；都只在镜像点名时进去（mkrootfs 的 `NAMED_ONLY`），不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `wgpu-compute.wasm`（87,616 字节，sha256 `684bb341207f0c7da7379c9040d2b08287508b85fd20d23c360654bb28ea93d3`；新） | h5box 的 WebGPU 计算示例（也跨线程）；静态链 h5box 的 libwebgpu（同 `wgpu-triangle.wasm`），不链 Wayland | Apache-2.0 OR MIT（h5box 的部分）；webgpu-headers 是 BSD-3-Clause | 1f2a3dd |
| `wgpu-windows.wasm`（122,639 字节，sha256 `5124e8081671b906b46b8ad42cb73dc9dfa929aa18ba734c277f7e72acecc5fc`；新） | h5box 的两个窗口示例；库同 `wgpu-triangle.wasm` | 同 `wgpu-triangle.wasm` | b2ce038 |
| `imgui-wgpu-demo.wasm`（3,633,998 字节，sha256 `15f97f2ba9c23573790ff34dc64029777b7458afcec4d186573295aa33e70e32`；新） | Dear ImGui 1.93.0 自己的 SDL3 + WebGPU 示例（`imgui*.cpp`、`imstb_*.h`、`imgui_impl_sdl3`、`imgui_impl_wgpu`、`examples/example_sdl3_wgpu/main.cpp` 原样，编时定义 `IMGUI_IMPL_WEBGPU_BACKEND_WGVK`；内置字体同 `imgui-demo.wasm`）；静态链 libwebgpu、SDL3 3.4.20（同 `imgui-demo.wasm` 的那份）、libEGL、libGLESv2、Wayland 1.24.0 的库、libxkbcommon 1.13.2，与 LLVM 的 libc++、libc++abi | 同 `imgui-demo.wasm`，另有 webgpu-headers 的 BSD-3-Clause | 1f2a3dd |
| `wgpu-triangle.wasm`（150,149 字节，sha256 `b76860097712972bd0b34eb1243af4900f4c52278b30bda8104df59943b9010d`；换掉的） | 同上表，libwebgpu 重编（换线程排先后、动态偏移的上限）；程序不变 | 同上表 | 1f2a3dd |
| `gles2-demo.wasm`（140,165 字节，sha256 `223b20efb524884a531c6bc3df312afb871922e28033b3550d72d914da221817`）、`es2gears.wasm`（122,602，`ec50bda60f57d9cc2fea3330f4b59a4bd989444d85667270cae14e43e725f32c`）、`gles3-check.wasm`（112,488，`23d5a466677d463fdf62afe823cb297afd6c5810cb28305de72e9615bef704ac`）、`sdl3-gl-demo.wasm`（2,258,604，`c40c839939c9db1ceacf45df48962cfbc1e184beb8eeb46ca7c1c80d8c9492ef`）、`raylib-demo.wasm`（815,652，`be0a2660b5691d28a2ba3f9f42d4d7f74334ffb17d29fadd6e0468ed3d378618`）、`imgui-demo.wasm`（3,591,243，`08c926ffd74c1068dbcdcb3b12a326c7bc9ce902098eda97fcfec50d4e7c0eea`）；换掉的 | 同上面各表，从当前源码重编（`ring.c`、`h5ring.h` 与 libwebgpu 共用，三期改过；关环与线程间的先后见 webgpu.md）；部件、版本与开关不变 | 不变 | 1f2a3dd |

- 都静态链接 wali-musl 与 compiler-rt builtins（同上），经 `tools/prepare-wasm.mjs` 预处理（wgpu-compute、wgpu-windows、wgpu-triangle、gles2-demo、
  es2gears、gles3-check、raylib-demo 只加信号检查；imgui-wgpu-demo、imgui-demo、sdl3-gl-demo 为 fork 过 Asyncify）。产物是在表里的提交之前、从与它
  相同的 `tools/toolchain` 编出的（上传到工作站的那份与提交后的逐个核对过相同）。Dear ImGui、SDL3、raylib、GLFW 都没打新的补丁。
- 许可文件：同上面各表（`build-imgui.sh` 收 ImGui 的 `LICENSE.txt` 与 SDL3 的，`build-webgpu.sh` 收 webgpu-headers 的）。都是宽松许可：源码附件不放它们的
  源码，清单给上游地址、版本与 sha256（toolchain.md 的表）。没有 copyleft 的部件。
- NOTICE 里已写明：同一段里“wgpu-compute.wasm and wgpu-windows.wasm link the same libwebgpu. imgui-wgpu-demo.wasm contains …”几句。

图形界面三期第 3 步（[webgpu.md](webgpu.md)“Rust：wgpu”）的程序，在工作站的程序包 `w10/apps-g14.tgz` 里（111,682,163 字节，sha256 `bb3f7280da9099f2e25018a6fa1f6666eeb440977e9be27de2038534eb445816`；= `apps-g13b.tgz` 加这一个文件，别的 92 个逐字节相同，逐个核对过）。
在镜像 `h5box-toolchain-rust:g14` 上用 `build-wayland.sh`、`build-gles.sh`、`rust/build-wgpu-rs.sh` 编（[toolchain-rust.md](toolchain-rust.md)“wgpu 与 winit”）；
只在镜像点名时进去（mkrootfs 的 `NAMED_ONLY`），不进演示镜像：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `wgpu-rs-triangle.wasm`（6,620,067 字节，sha256 `29d72375a9cfb4151ece1788e257cded9a206859036d10a540c7517dc2435608`；新） | h5box 的 Rust 示例（`tools/toolchain/rust/wgpu-rs-triangle/`）；链 wgpu 30.0.2（连同 wgpu-core、wgpu-hal、wgpu-types、naga 30.0.2、glow 0.17.0）、winit 0.31.0-beta.4（winit-core、winit-common、winit-wayland）、smithay-client-toolkit 0.21.1、wayland-rs 的 crate（wayland-client 0.31.15、wayland-backend 0.3.17、wayland-protocols 0.32.13 等）、calloop 0.14.5、khronos-egl 6.0.0、xkbcommon-dl 0.4.2、rustix 1.1.6 与它们依赖的 crate（全表在 `build-wgpu-rs.sh` 输出的 `crates.txt`），Rust 的 std；静态链 h5box 的 libEGL、libGLESv2、Wayland 1.24.0 的 libwayland-client 与 -egl（`wayland-no-ffi.patch`）、libxkbcommon 1.13.2。crate 的改动只在构建时（`patch-wasm-linux.sh`、`patch-rustix.sh`：条件编译与 winit 的一处） | Apache-2.0 OR MIT（h5box 的部分）；wgpu 一系、naga、glow、khronos-egl 是 MIT OR Apache-2.0（glow 另可 Zlib）；winit 一系是 Apache-2.0；sctk、wayland-rs、calloop、xkbcommon-dl 是 MIT；rustix 是 Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT；libloading 是 ISC；其余 crate 是 MIT、Apache-2.0、Zlib、BSD-2-Clause、Unlicense 的宽松组合，unicode-ident 另有 Unicode-3.0；Rust 的 std 是 MIT OR Apache-2.0；Wayland 是 MIT，libxkbcommon 同上表；Khronos 的头文件（只在编译时）是 Apache-2.0 与 MIT | f28f030 |

- 静态链接 wali-musl 与 compiler-rt builtins（同上），经 `tools/prepare-wasm.mjs` 预处理（std 与 parking_lot 的锁经 libc 的 `syscall()`，带进 `SYS_fork`，所以过
  Asyncify，加信号检查）。crate 来自 crates.io，按 `Cargo.lock` 的 checksum；都是宽松许可：源码附件不放它们的源码，清单给 crate 的名字、版本与许可（`crates.txt`）。
- NOTICE 里已写明：“wgpu-rs-triangle.wasm (in the same package) is h5box's example of wgpu …”一段（另写了 patch-wasm-linux.sh、patch-rustix.sh 改过的 crate）。

gles3-check 的 vertex-arrays 改了判定（[gui.md](gui.md)“二期第 2 步”），在工作站的程序包 `w10/apps-flk2.tgz` 里（109,575,423 字节，sha256
`d60518845b8ed6c2977fa633358203e2b5010ec6379cbe306b2c0a7f140bffa1`；= `apps-g13b.tgz` 只换这一个文件，别的 91 个逐字节相同，逐个核对过）。在镜像
`h5box-toolchain:g12` 上用 `build-wayland.sh`、`build-gles.sh` 编；只在镜像点名时进去：

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `gles3-check.wasm`（112,703 字节，sha256 `c3b05c5b07820d1010e3ac6bd19db110d2f686fc735beb0acf4f10c645781bbf`；换掉的） | 同上表；只改了程序自己的一项，库没变：同一次构建的 `gles2-demo.wasm` 与 `apps-g13b` 的逐字节相同 | 不变 | 66c0061 |

- 预处理同上表（只加信号检查，273 个循环）。产物是在 66c0061 之前、从与它相同的 `tools/toolchain` 编出的。没有新的第三方部件、许可文件与
  NOTICE 句子。

回归默认的程序包是把上面两块合起来的 `w10/apps-g14b.tgz`（111,680,257 字节，sha256
`17425c8d48d72567663572e64425fbf2381d57c47dc190575adb407a0c43b971`）：= `apps-g14.tgz` 只把 `gles3-check.wasm` 换成 `apps-flk2.tgz` 里的那一份
（93 个文件，别的 92 个逐字节相同，逐个核对过）。

桌面第 1 步（[desktop.md](desktop.md)）的桌面条目与图标，在工作站的程序包 `w10/apps-dk1.tgz` 里（111,692,025 字节，sha256
`44ff30a5d303b1c107ad2761417f480bf7d2dd0aca0d276d0006a3b376f1a8ef`；= `apps-g14b.tgz` 加 21 个文件，别的 93 个逐字节相同，逐个核对过）。不是程序：
mkrootfs 让它们随同名的程序进镜像（[images.md](images.md)“桌面条目与图标”），没有重编任何程序。现在用的是 `w10/apps-dk1b.tgz`（111,691,847 字节，
sha256 `b43a248e07908f23ddfb72e669b2656e96c36fd8cb34e7c8db444b339c874710`）：= `apps-dk1.tgz` 只换 `foot.svg`、`foot.png` 两个文件（别的 112 个逐字节相同，
逐个核对过），由仓库的 `tools/toolchain/desktop.mjs` 在解开的 `apps-dk1` 上放出来。下表是 `apps-dk1b` 的：

| 文件 | 是什么 | 许可 | 来自 |
| --- | --- | --- | --- |
| `foot.desktop`（222 字节，sha256 `6e6cc17d67eee442cc59290a1b72ef904a71084a319b349ea520ef81a3cee3d3`） | foot 1.28.0 发布包里的 `foot.desktop`，原样 | MIT（foot 的 `LICENSE`） | `foot-1.28.0.tar.gz`（codeberg.org/dnkl/foot，sha256 `ee73c292a4b457004b38c2df178eac025ab0b849fdd9e13253c1f8b5cf110710`）；`build-foot.sh` 自 68d1d92 起放进输出目录 |
| `foot.svg`（672 字节，sha256 `24ea7b28815516acb538884f3be9c157e148f0a1739fb75fc322987ecd5691dd`）、`foot.png`（981 字节，48×48，sha256 `ba32c298f3afd3245a81b470a092979ed9579bb7b0f336aec8b31152858be0e5`） | h5box 自己画的终端图标（`tools/toolchain/desktop/foot.svg`；`foot.png` 是它按 48 像素画出来的），用 foot 的图标名：`tools/toolchain/desktop.mjs` 在程序目录里有 `foot.wasm` 时放进去 | Apache-2.0（h5box 的） | 8f3a273 |
| `es2gears`、`imgui-demo`、`imgui-wgpu-demo`、`lvgl-demo`、`raylib-demo`、`sdl3-demo`、`wgpu-rs-triangle`、`wgpu-triangle`、`wgpu-windows` 的 `.desktop` 与 `.svg`（18 个） | h5box 的最小桌面条目（`tools/toolchain/desktop/<名>.desktop`）与通用图标（`app.svg`，各一份同样的），`tools/toolchain/desktop.mjs` 放进程序包 | Apache-2.0（h5box 的） | 68d1d92 |

- foot 发布包自己的图标（`icons/hicolor` 的 `foot.svg`、`foot.png`；SVG 的元数据写明 CC BY-SA 4.0）不带：用户 11-24 决定换成自己画的。带它的只有
  `apps-dk1.tgz`，只在工作站，没有往外发过（发版、演示、给下游的镜像都没有）；`build-foot.sh` 自 8f3a273 起不再取它。集成测试 `desktop.test.ts`
  逐字节比对程序包里的这两个文件与仓库里的。foot 的另两个条目（`foot-server.desktop`、`footclient.desktop`）不带。
- 许可文件：foot 的 `LICENSE` 已在 `build-foot.sh` 的 `licenses/`（`foot.desktop` 归它）；图标是本项目的，不另要许可文件。
- 出附件（`tools/release/`）：`stage.sh` 照搬程序包的全部文件，`check.sh` 要 `apps/` 的每个文件在 `THIRD-PARTY.md` 的“文件”表里有一行、每个组件有
  `LICENSES/` 的目录：`THIRD-PARTY.md.in` 已加这 21 个文件的行（`foot.desktop` 归 foot；`foot.svg`、`foot.png` 与示例的 18 个归 h5box）。
- NOTICE 已写明（接在 foot 那一段后）：`foot.desktop` 是 MIT、原样；旁边的图标是 h5box 自己画的，foot 自己的图标不在程序包里。

## v0.6.0 相对 v0.5.0 的改动

v0.6.0（2026-11-28 发布，东八）的程序包是它的发版回归所用的那份（`w10/apps-sc1g.tgz`）加回归构建的 `node.jsexe`、`node-amaro.js`；下面各节按做的先后写，当时说的工作站上的包都已随 v0.6.0 发出。

wgpu 的自定义后端（[webgpu.md](webgpu.md)“Rust：wgpu”）的程序，在工作站的程序包
`w10/apps-wgrs.tgz` 里（= `apps-egui.tgz` 加下表的新文件、换 `wgpu-rs-triangle.wasm`）：在工作站上用 82e8dfa（程序的
源码同 8cf1947）依次跑 `build-wayland.sh`、`build-gles.sh`、`build-webgpu.sh`、`rust/build-wgpu-rs.sh`，镜像 `h5box-toolchain-rust:g14`，
`prepare-wasm.mjs -O` 预处理，`tools/toolchain/desktop.mjs` 放桌面条目；只在镜像点名时进去（`NAMED_ONLY`）。整个包 121,849,109 字节，
sha256 `db2c5f44e1f57888aba5c8d878a2633bd3c9ab3d03353645724a8eb732750f59`。同一次也重编了 egui 的两个示例，与 `apps-egui.tgz` 里的逐字节
相同；它们的 `.desktop` 与图标改成 LF 换行（`apps-egui.tgz` 里是 CRLF：那个包是在 Windows 的检出上打的；读桌面条目时去掉 `\r`，
不影响使用）。

| 文件 | 组件 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `wgpu-rs-triangle-webgpu.wasm`（2,945,412 字节；新） | h5box 的 Rust 示例（`rust/wgpu-rs-triangle/`，特性 `webgpu`）与 wgpu 的自定义后端 `rust/h5box-wgpu/`；wgpu 30.0.2 与 wgpu-types（不带 wgpu-core、naga、wgpu-hal、glow）、winit 与 Wayland 的 crate（同 wgpu-rs-triangle），Rust 的 std；静态链 libwebgpu、libwayland-client、libxkbcommon | 同上文 wgpu-rs-triangle 那一行 | 8cf1947 |
| `wgpu-rs-triangle-both.wasm`（7,250,403；新） | 同上，特性 `webgpu gles`：两条后端都有，另静态链 libEGL、libGLESv2、libwayland-egl | 同上 | 8cf1947 |
| `wgpu-rs-compute.wasm`（972,856；新） | h5box 的 Rust 计算示例（`rust/wgpu-rs-compute/`）与 h5box-wgpu；没有 winit；静态链 libwebgpu、libwayland-client | 同上 | 8cf1947 |
| `wgpu-rs-triangle.wasm`（6,640,574；重编） | 同上文那一行；源码改了取 adapter 的那段与读回失败时的退出 | 同上 | 8cf1947 |
| `wgpu-rs-triangle-webgpu.desktop`、`.svg`，`wgpu-rs-triangle-both.desktop`、`.svg` | h5box 的桌面条目与通用图标 | Apache-2.0（h5box 的） | 8cf1947 |

- crate：新的只有 h5box 自己的 h5box-wgpu 与 wgpu-rs-compute（路径依赖，Apache-2.0 OR MIT）；三个新程序的 `crates.txt` 除此之外都是
  wgpu-rs-triangle 那份的子集（逐个对过），许可同上。没有拷别人的代码（webgpu.md“自定义后端”）。
- sha256：`-webgpu` `f8ff5ca8e0144b1e98ab28103a46434d621a5242ac44873c9576ad98f49b32f7`，`-both`
  `8c3ff1086ea9a5e277ab32757fdd5777c9d134ef3b00bff0d1342f96d2cb205c`，`wgpu-rs-compute`
  `736e88401308574deeaff60d433037e224a9615ad920b3efe7a84d70235ae71f`，`wgpu-rs-triangle`
  `44962a3943dc3f8a347fee841ea217a5cb32bb0643f4a6f65d3365eeef28fd8b`。
- 已改好：`components.tsv` 的四行 `cargo`（8cf1947），`THIRD-PARTY.md.in`（文件表、桌面条目、构建表 wgpu-rs 一行改 8cf1947、生成的
  `ffi.rs`），`README-src.md.in`，NOTICE 接在 wgpu-rs-triangle 那一段后加一段。

eframe 走 h5box-wgpu 的两个示例（[webgpu.md](webgpu.md)“eframe 0.37 第 4 项”），在工作站的程序包 `w10/apps-egwg.tgz` 里
（= `apps-wgrs.tgz` 加下表的 6 个文件，别的逐字节相同）：在工作站上用 49fb317（程序的源码同 6ea9ca7）依次跑
`build-wayland.sh`、`build-gles.sh`、`build-webgpu.sh`、`rust/build-egui.sh`，镜像 `h5box-toolchain-rust:g14`，`prepare-wasm.mjs -O` 预处理，
`tools/toolchain/desktop.mjs` 放桌面条目；只在镜像点名时进去（`NAMED_ONLY`）。整个包 128,672,573 字节，sha256
`ed25a7244bc6e681d0eea72e0d34d29fa017520c277598253abccffee642f889`。同一次编出的 `egui-glow-demo.wasm`、`egui-wgpu-demo.wasm` 与包里的逐字节相同，不换。
字节数与 sha256 是预处理后的：

| 文件 | 组件 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `egui-webgpu-demo.wasm`（8,004,220 字节，sha256 `3eb09a1928aea03ee24ae34f04a453bf13ae7f9989699bc9f5f807ac02120f84`；新） | h5box 的 eframe 示例（`rust/egui-demo/`，特性 `webgpu`）与 `rust/h5box-wgpu/`；eframe、egui、egui-wgpu 0.37.0，wgpu 30.0.2 与 wgpu-types（不带 wgpu-core、naga、wgpu-hal、glow），winit 与 Wayland 的 crate，Rust 的 std；静态链 libwebgpu、libwayland-client、libxkbcommon | 同下文 `apps-egui.tgz` 的两个示例 | 6ea9ca7 |
| `egui-webgpu-gl-demo.wasm`（12,209,083，`4080a00672c4ab63887571d1b0d5d2fdf6877dc76544be786bcf6c195c2a3b11`；新） | 同上，特性 `webgpu wgpu`：另有 wgpu 的 GLES 后端（wgpu-core、wgpu-hal、naga、glow），另静态链 libEGL、libGLESv2、libwayland-egl | 同上 | 6ea9ca7 |
| `egui-webgpu-demo.desktop`、`.svg`，`egui-webgpu-gl-demo.desktop`、`.svg` | h5box 的桌面条目与通用图标 | Apache-2.0（h5box 的） | 6ea9ca7 |

- crate：两个程序的 `crates.txt` 都是已登记的 egui 两个示例与 `wgpu-rs-*` 那几份之并的子集（逐个对过），没有新的第三方 crate；h5box-wgpu 是
  h5box 的路径依赖。把 `crates-webgpu.txt`、`crates-webgpu-gl.txt` 放到 `wheels/egui-webgpu-demo.crates.txt`、`wheels/egui-webgpu-gl-demo.crates.txt`。
- 已改好：`components.tsv` 的两行 `cargo`（6ea9ca7；`Cargo.lock` 多了 h5box-wgpu 与 pollster，glow、wgpu 两行仍是 5a0deae），
  `THIRD-PARTY.md.in`（文件表、构建表加 egui-webgpu 一行、eframe 的说明），`README-src.md.in`，NOTICE 接在 eframe 那一段后加一段。

在工作站的程序包 `w10/apps-bbu.tgz` 里（= `apps-dk1b.tgz` 只换 `busybox.wasm`，别的 113 个文件逐字节相同）：

- `busybox.wasm`：BusyBox 1.36.1 重编，打开 Unicode 的三项（[toolchain.md](toolchain.md)“BusyBox”），`ls` 与交互 shell 不再把中文
  显示成 `?`。用 875eca2 的 `build-busybox.sh` 在镜像 `h5box-toolchain:g12` 上编，预处理后 2,221,519 字节，sha256
  `f10b042d7ab8ac26d4481168fe258c11fb1515ac9ddeb8ee89087d323052da3b`（v0.5.0 里的是 58df833 编的，2,243,635 字节）。许可
  （GPL-2.0-only）与源码包不变；发版时上面表里这一行的提交换成 875eca2，源码附件照旧附 BusyBox 的源码。

`bash.wasm` 换成多打一份 h5box 补丁 `patches/bash-wait-for-sigint.patch` 的（[toolchain.md](toolchain.md)“bash”：`wait_for`
换 SIGINT 处理函数时的竞争，agent 中止命令时偶尔弄死 shell）：用 4ea7cdc 的 `build-bash.sh` 在工作站的镜像 `h5box-toolchain:g12` 上编，
预处理后 2,310,850 字节，sha256 `db4ee855dcdcd228d5b11edcb3c8ac7da5fcc0261493e1c8e2bfada872f27013`，与另一台机器上同一镜像编的逐字节相同（同一镜像
不打这份补丁 2,310,766 字节）。在工作站的 `w10/apps-bsig.tgz` 里：= `apps-clip.tgz` 只换 `bash.wasm`，别的 134 个文件逐字节相同，整包
129,928,557 字节，sha256 `508fd4d2b99676d0ddc5c875798b1db00ae0eb3d11a05900ac67780189c234b2`。许可（GPL-3.0-or-later）不变；发版时上面表里
这一行写上 h5box 的补丁、提交换成 4ea7cdc，源码附件带上补丁。旧的 `bash.wasm` 下，`agent.test.ts` 里不停写的作业被中止那一例（bash）
约每 25 轮败一次（每轮 8 次中止都在命令刚起来时）。

工作站的 `w10/apps-egui.tgz` 以 `apps-bbu.tgz` 为底，保留原有 114 个文件的内容，增加两份 WASM、两份 `.desktop` 及两份通用图标。
整个新包 118,316,415 字节，sha256 `7e0f3bc2a25bc4b82b6a5525204fafd36d1cfb6167301608b9c626dc2009daad`。程序和字体层均由镜像点名装入。
原包的 egui 条目和图标来自 Windows 检出，四份文本是 CRLF。`apps-wgrs.tgz` 已从提交归档生成 LF 版本。

| 增加的程序 | 预处理后（字节） | sha256 |
| --- | ---: | --- |
| `egui-glow-demo.wasm` | 7,860,657 | `6a99a4cf49694c3206b0b97109131c8e429aeb3bda21195efabceea8f82c86a7` |
| `egui-wgpu-demo.wasm` | 11,638,048 | `5b382a65b1b2dc23a66a8cac76896c84466c8718fed3f80124cc3505bf727f17` |

两个程序按 `5a0deae` 在 `h5box-toolchain-rust:g14` 构建并预处理。出源码附件时，将该提交的 `tools/toolchain/` 随工具链归档放入 `h5box-src/`。
把 `crates-glow.txt` 和 `crates-wgpu.txt` 分别放到 `wheels/egui-glow-demo.crates.txt` 和 `wheels/egui-wgpu-demo.crates.txt`。
`components.tsv` 钉了对应的 `Cargo.lock` 与上游许可文件，其中包括 epaint 自带字体的许可。CJK 使用包里已有的 Noto Sans SC 字体层。
构建与选特性见 [Rust 工具链手册](toolchain-rust.md#eframe-与-winit-030)。

工作站的 `w10/apps-wgrs-data-control.tgz` 以 `w10/apps-wgrs.tgz` 为底，原有 127 个文件内容全同。
新增 `wl-copy.wasm`、`wl-paste.wasm`，egui 的桌面条目和图标沿用底包的 LF 文件。外层文本扫描无 CR。
内嵌的数据层有 8 个上游文本含 CR，随底包原样保留。新打包的文本从提交归档或 Linux 检出获取。
新包 122,956,582 字节，sha256 `11f068a96e7bf44c1b1c90d33b6652976677f75bbf472c32d073eac1eae526e8`。

| 程序 | 链接后（字节） | 预处理后（字节） | gzip -9（字节） | 预处理（秒，峰值 KiB） |
| --- | ---: | ---: | ---: | ---: |
| `wl-copy` | 1,405,829 | 1,598,776 | 534,605 | 33.41，309,460 |
| `wl-paste` | 1,489,638 | 1,679,383 | 559,469 | 33.94，321,120 |

按 `8ad6f03` 在 g14 构建。放进发版输入的有 `dl/wl-clipboard-rs-0.9.4.tar.gz`、`components.tsv` 指定的工具链归档，
以及 `wheels/wl-copy.crates.txt` 与 `wheels/wl-paste.crates.txt`（两者取 `out/wali-cmsg/crates.txt`）。
两程序的 crate 许可经核对为宽松许可。出附件时照规则保留许可和补丁，略去仅由宽松许可程序链接且符合规则的源码。
合并前基于 `apps-egui.tgz` 的 LF 候选包曾通过本地附件试装，94 秒，结果 `CHECK-DONE`。

合入 main 时两边的程序合在工作站的 `w10/apps-clip.tgz` 里：= `apps-egwg.tgz` 加上面这两个命令（取自
`apps-wgrs-data-control.tgz`；`wl-copy.wasm` sha256 `a001a9505bd88e61626c338cdbf71da6b5effee5caa7d8e543e9d54039abb986`，`wl-paste.wasm`
`e5be1758381812b7df5c613173362bd157dbe808a28bbd7296cd02162d69262e`），别的文件逐字节相同。整个包 129,773,026 字节，sha256
`daf7575cc3e68bef933d980f4adb98011cec6efe4bc35d7a286af5e4618b89fe`。

工作站的 `w10/apps-wordcraft.tgz` 在 `apps-clip.tgz` 上加桌面版、CLI、桌面条目、SVG 图标和办公字体层（`apps-sc1i.tgz` 起改用 h5box 自绘的 `tools/toolchain/desktop/wordcraft.svg` 与 `wordcraft-256.png`，Apache-2.0，见 GridCraft 一节后的“办公程序改名”；下表是当时的包）。
底包 135 个文件逐字节相同。新包 179,254,742 字节，sha256 `abe36a5a400241e2b899b075c5d447f578ae5c6e5089bfaf56180ed1abc730bf`。
桌面条目、图标和字体配置按提交归档生成（`w10/apps-wordcraft.tgz` 历史包曾从上游提交提取图标，新配方已全部改用本项目的图标）。解包后外层与新字体层的文本没有 CR。

| 增加的文件 | 字节 | sha256 |
| --- | ---: | --- |
| `wordcraft.wasm` | 94,875,001 | `e8ffeb3d8a6c355d4e4b5e06d368205f2f4ccf382cc6851ec0c34bf203e95632` |
| `wordcraft-cli.wasm` | 42,074,100 | `28c8b19f172c11f268d4f4dc22c8ddc1d79e2e5607cbb20dd350e7d9e1f9772c` |
| `wordcraft.desktop` | 484 | `e1431604cbe15cf6ac803c5e944176d713b8acd0a673f3744625923467a7180d` |
| `wordcraft.svg` | 961 | `9a68cb7f7d11df7e5001125d3bd7fad2f5cc4dcdb1df66006cbcfae887e61b46` |
| `fonts-office.tar.gz` | 3,714,631 | `b0e225ce0edeae2aaa67ec1e065724d3bc4efc145bfbe63248ae5aeb8fd5ea9a` |

WordCraft 0.18.1 从 `77a530b1796b7d19cfac3242502bf294751606b9` 构建，配方取 h5box 的 `654d97d`；合入 main 后源码附件的补丁取
合并提交 `dbf0d36`（`stage.sh` 的 `PATCHES_COMMIT`，它同时有 bash 与 WordCraft 的补丁），发版输入要多一份 `h5box-src/toolchain-dbf0d36.tar.gz`。
发版输入有 `dl/` 中 `components.tsv` 钉定的 Git 归档、两个程序对应的 `wheels/wordcraft*.crates.txt`、
以及 `h5box-src/{toolchain,h5box}-654d97d.tar.gz`。Git 依赖在 `rust/git-crates.tsv` 标出处，许可文件仍在程序包附件。
办公字体各带 OFL-1.1 原文。经对 `wordcraft.wasm` 逐字节核查，其随 `craft-ui-contract` 亦 100% 嵌入四套界面图标集（与下文 PDF 相同）：**Lucide 1.63.0**（168/168 个 SVG、68,915 B，**ISC**，Feather 衍生图标 **MIT**）、**Phosphor Icons v2.0.8**（256/256 个 SVG、104,960 B，**MIT**；含套件自绘补缺字形按 `MIT OR Apache-2.0`）、**IBM Carbon Icons v11.119.0**（`@carbon/icons` 11.91.0，136/136 个 SVG、60,279 B，**Apache-2.0**）与 **Tabler Icons v3.50.0**（161/161 个 SVG、79,936 B，**MIT**），四套许可全文均在 `storytold/craft-libs` 仓库的 `crates/ui-contract/icons/{lucide,phosphor,carbon,tabler}/LICENSE`（出处表见同目录 `ATTRIBUTION.md`），发版时须随 `LICENSES/` 一并附齐。详见 [Rust 构建配方](toolchain-rust.md#artcraft-应用)和[办公字体层](images.md#放自己的文件)。

本地附件试装在 `wordcraft-attachment.E40cWF/out`。试装输入在 `wordcraft-attachment.E40cWF/inputs`，日志为 `check-3.log`。
三步 209 秒，得到 `CHECK-DONE`。
校验了两份附件的摘要、许可文本、字体文件与别名、桌面条目、图标，以及 `654d97d` 的补丁。

合入 main 时两边的程序合在工作站的 `w10/apps-wcb.tgz` 里：= `apps-wordcraft.tgz` 只换 `bash.wasm`（取自
`apps-bsig.tgz`，sha256 `db4ee855dcdcd228d5b11edcb3c8ac7da5fcc0261493e1c8e2bfada872f27013`），140 个文件里别的逐字节相同；
`apps-clip.tgz` 的 135 个文件都在，多出的是上表 5 个。桌面条目与图标没有 CR。整包 180,019,064 字节，sha256
`c8b74b0ffe0a9f2a6d605a267a2d41fcb98b5bfaafd136e813f493e1ae416a26`。

wali-musl 的 `syscall()` 不再带 fork 以后（[toolchain.md](toolchain.md)“现在的镜像”），只为锁链进 `syscall()` 的 Rust 程序重编，
不再过 Asyncify：工作站的 `w10/apps-sc1.tgz` = `apps-wcb.tgz` 只换下表 10 个程序，140 个文件里别的 130 个逐字节相同，文件名、次序、
属主与时间同底包。整包 161,980,468 字节（底包 180,019,064），sha256 `95719460b0ad532a9732faff9654d36ef9e6faed82c174248109248d7c530727`。
10 个程序都用 `063ca2e` 在 `h5box-toolchain-rust:sc1` 上编（wgpu-rs 的四个用 `rust/build-wgpu-rs.sh`，eframe 的四个用 `rust/build-egui.sh`，
WordCraft 两个用 `rust/build-craft.sh rust/craft/wordcraft.env`；前缀同前），`prepare-wasm.mjs` 预处理（wgpu-rs 与 eframe 加 `-O`，WordCraft 不加），
都不导入 `wali.SYS_fork`、只加信号检查。各程序的 `crates.txt` 与之前的逐字节相同（WordCraft 的 `crates.tree` 只差构建目录），许可不变。

| 程序 | 预处理后（字节） | 之前（字节） | sha256 |
| --- | ---: | ---: | --- |
| `wgpu-rs-triangle.wasm` | 4,473,808 | 6,640,574 | `996779a9ab481f1c22e96e7a5c1c370c92fabfa2ec1b7c8cf4d747bb0109c4f3` |
| `wgpu-rs-triangle-webgpu.wasm` | 2,043,656 | 2,945,412 | `af4ddeee79633d5bc75196365fe1e96e510cfe11d2baa22ea3ce36654b2baf67` |
| `wgpu-rs-triangle-both.wasm` | 4,823,425 | 7,250,403 | `fa9f552591a262429d76080abd0bd7444c9c13d8a4e1598a81432cde896511fa` |
| `wgpu-rs-compute.wasm` | 650,799 | 972,856 | `843d3bda7a5fe7fd646f8574db04bee35f229cf9be642acedabf0df7c849e2f2` |
| `egui-glow-demo.wasm` | 5,992,028 | 7,860,657 | `aed98d568a857b209e8d659da659317472af3cc94278ab2a93bc44a7920b5f46` |
| `egui-wgpu-demo.wasm` | 8,455,798 | 11,638,048 | `6d74ad098f4d0d5ba2128e0f6b60d525be0fe144e4d648913ff5f93c7ef39626` |
| `egui-webgpu-demo.wasm` | 6,081,417 | 8,004,220 | `8b7582ea607f39c84c288bec447218292edff1656c593e045ee429478c3820d3` |
| `egui-webgpu-gl-demo.wasm` | 8,778,289 | 12,209,083 | `5240efe960df09265895db436b779f8920b29c43317c85cae96ca5a7123e4b98` |
| `wordcraft.wasm` | 58,726,667 | 94,875,001 | `7a7fcef10a622e975fc7e5f0426e5a9d738efc3cf213d18a3a7da863017108b3` |
| `wordcraft-cli.wasm` | 27,706,595 | 42,074,100 | `7e31b4cfcb35ae3dbde337581b874b7b306016d7e49cfd29d300ba109c257e55` |

- WordCraft 桌面版另关掉四处在盒里用不上的起子进程（gsettings 读主题、`fc-match`、打印的 `lp`、`xdg-mime` 设默认程序），所以也不再导入 fork；
  补丁是 craft-libs 的 `wordcraft-craft-window.patch`（现名 `craft-window-no-gsettings.patch`）、`wordcraft-craft-print.patch`（现名 `craft-print-no-spool.patch`）、`wordcraft-craft-ui-contract.patch`（现名 `craft-ui-contract-no-fc-match.patch`）与重生成的
  `wordcraft-desktop-services.patch`。
- 量过（工作站空闲，Chromium 153，细节见 webgpu.md 与 toolchain-rust.md）：WordCraft 打开 20 页文档的第一帧 2.87–2.91 → 1.80–1.91 s
  （Firefox 155 2.28–2.32 → 1.57–1.68 s），打字时进程 CPU 每帧 59–67 → 38–40 ms；wgpu-rs 三角形第一帧 gles 222–227 → 97–100 ms、
  WebGPU 62–70 → 44–49 ms；egui-glow 第一帧 429–431 → 269–299 ms。帧率跟页面的程序每帧不变。
- 程序包里仍导入 fork 的 Rust 程序（rg、fd、wl-copy、wl-paste）直接用 `Command`，照旧过 Asyncify，不重编。只经 `syscall()` 带进 fork 的
  C 程序是 `pgrep`、`xz`，按 11-17 的决定不为此重编（下次重编时随镜像带上）。
- 已改好：`components.tsv` 这 10 行 `cargo` 改成 063ca2e，`THIRD-PARTY.md.in` 构建表的 wgpu-rs、egui、egui-webgpu、wordcraft 四行与 craft-libs 的补丁，
  `README-src.md.in` 的镜像，`stage.sh` 的 `PATCHES_COMMIT` 改成 063ca2e（含全部补丁）。发版输入要多一份 `h5box-src/{toolchain,h5box}-063ca2e.tar.gz`，
  原来的 8cf1947、5a0deae、6ea9ca7、654d97d 不再需要。

缺字体提示关掉后打不了字的修复（[toolchain-rust.md](toolchain-rust.md)）：工作站的 `w10/apps-sc1f.tgz`（GridCraft 合入前回归默认用它）= `apps-sc1.tgz` 只换 `wordcraft.wasm`，
140 个文件里别的 139 个逐字节相同，文件名、次序、属主与时间同底包。整包 161,980,776 字节，sha256
`d67f58395c920bf74d0ed79bc95266267e6c406832c24afe8e1800cd952dfd32`。WordCraft 用 `9d7de04` 在 `h5box-toolchain-rust:sc1` 上编
（`rust/build-craft.sh rust/craft/wordcraft.env`，比 `063ca2e` 只多 craft-ui-contract 的第二条补丁 `wordcraft-craft-dialog-focus.patch`（现名 `craft-ui-contract-dialog-focus.patch`）），
`prepare-wasm.mjs` 不加 `-O`。`crates.txt` 不变，许可不变。CLI 预处理后与底包的逐字节相同，不换，构建行留在 `063ca2e`。

| 程序 | 预处理后（字节） | 之前（字节） | sha256 |
| --- | ---: | ---: | --- |
| `wordcraft.wasm` | 58,726,761 | 58,726,667 | `656d72267e3e541f6b144a8f4ab564aa899add82b84dd3eaad288d466e7f3bef` |

- 已改好：`components.tsv` 的 `cargo wordcraft` 一行与 `stage.sh` 的 `PATCHES_COMMIT` 改成 9d7de04，`THIRD-PARTY.md.in` craft-libs 的补丁列上新补丁。
  发版输入要多一份 `h5box-src/{toolchain,h5box}-9d7de04.tar.gz`。

### GridCraft

GridCraft 0.19.1（`296a4bf9a64a738c255877b546548a8594264092`，最新 tag 仍是 `v0.19.1`）用 `bfbf718` 在 `h5box-toolchain-rust:sc1` 上编（实编时它的号是 `d12bbdf`，改作者栏后换号，树相同）
（`rust/build-craft.sh rust/craft/gridcraft.env`，`CRAFT_FONTCONFIG=0`，没有外部翻译），`prepare-wasm.mjs` 不加 `-O`；两个程序都不导入
`wali.SYS_fork`、只加信号检查（[toolchain-rust.md](toolchain-rust.md#gridcraft)）。配方在 WordCraft 的 6 条 craft-libs 补丁之外，另有一条取依赖前的
补丁（从已钉的 `craft-libs@8fa4db64` 接入 `craft-dialogs`，锁文件只多 `craft-browse`、`craft-dialogs`，许可是 craft-libs 根清单的
`license = "MIT OR Apache-2.0"`，`LICENSE-MIT` 首行“Copyright (c) 2026 ArtCraft Team and the craft-libs contributors”）和 5 条工作区补丁。
WALI 目标的普通依赖 383 个，都是宽松许可（`self_cell` 按 Apache-2.0；`option-ext` 由 `dirs-sys-0.5-no-option-ext.patch` 去掉）。

工作站的 `w10/apps-sc1g.tgz` = `apps-sc1f.tgz` 加下表 4 个文件，底包 140 个文件逐字节相同，次序、属主与时间同底包。整包 175,044,668 字节，
sha256 `7bda21b872aa95a1e449284f9e5b0e1c1cb6d47416b0792f92046c57456bc059`。条目与图标没有 CR。门槛 1bf7458 全过后回归默认改用它
（工作站 `w11-regress/regress.sh` 的默认值，改前的脚本留在 `regress.sh.bak-apps-sc1f`）。

| 增加的文件 | 字节 | sha256 |
| --- | ---: | --- |
| `gridcraft.wasm` | 25,088,914 | `e5fc5223249b70debba51ebadf9359ee8c2e512a9c7c6e2eb1904d57bb0bf8c9` |
| `gridcraft-cli.wasm` | 10,121,063 | `57ead1337fb1f7d78e1540f193064e68e859982b0748b921e3b0d66f335c9bc8` |
| `gridcraft.desktop` | 713 | `09751d30be64e9307b4375b060fdc9d690873ab89c8228c892ea5b25d9919460` |
| `gridcraft.svg` | 1,652 | `a4c55f2f52893b319862b610c006af83da9f097a4112b5a982b8ba95f43d2850` |

- 已改好：`components.tsv` 加 GridCraft、craft-libs `8fa4db64`、storytold/egui `b9770908` 三个 Git 归档（另起组件名，许可不与 WordCraft 的两个提交混放），
  `cargo gridcraft`、`cargo gridcraft-cli` 两行（`bfbf718`），RaTeX 五个不带许可文件的 crate 的 `crate-licence`（仓库 `08cae053` 的 `LICENSE`），
  `omit crates gridcraft-cli`（照 WordCraft CLI）；`THIRD-PARTY.md.in` 的文件、组件与构建记录，`README-src.md.in`、`README-bin.md.in`，`stage.sh` 的
  `GRIDCRAFT_COMMIT` 与 `PATCHES_COMMIT=bfbf718`（含两边全部补丁），`check.sh` 照 WordCraft 核图标、条目与补丁。
- 发版输入要多：`dl/` 的三个 Git 归档（工作站 `w48-gridcraft/release-inputs/dl/`，`git archive --prefix=<名>-<提交>/ <提交> | gzip -n -6`）与
  `dl/ratex-*-0.1.14/LICENSE`，`wheels/gridcraft.crates.txt`（382 行）、`wheels/gridcraft-cli.crates.txt`（144 行），`h5box-src/{toolchain,h5box}-bfbf718.tar.gz`。
  WordCraft 那份 `dl/wordcraft-*.tar.gz` 与同法重做的不逐字节相同（解开后的 tar 在 21.8 MB 处开始不同，原因待查），
  三个新归档以同法重做为准。2026-11-28 在工作站（git 2.43.0）按 `git-src` 行逐个重做：12 个里 8 个与钉的 sha256 相同（GridCraft 的三个、
  craft-libs b436ae99、storytold-egui f5025284、storytold-winit、winprint、harfbuzz-subset），wordcraft、craft-i18n、craft-fonts、vectorcraft
  四个不同，`gzip -n -9`、git 自带的 gzip、`tar.umask=0022`、`core.autocrlf=true`、完整克隆都对不上：发版要用 WordCraft 发版输入里原来那四份。

根 `Cargo.toml` 声明 `license = "MIT OR Apache-2.0"`，不带 `docs/brand/` 商标文件；`apps-sc1i.tgz` 起桌面图标与内嵌窗口图标改用 h5box 自绘的 `tools/toolchain/desktop/gridcraft.svg` 与 `gridcraft-256.png`（Apache-2.0），上表是历史包 `apps-sc1g.tgz` 的。以下许可均引自上游 `296a4bf9a64a738c255877b546548a8594264092` 原文：

- `LICENSE-MIT` 原文：

```text
MIT License

Copyright (c) 2026 ArtCraft Team and the GridCraft contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

- `NOTICE` 顶部声明原文（下文另附 `epaint_default_fonts` 字体：`emoji-icon-font` MIT、`Hack` MIT + Bitstream Vera、`NotoEmoji` OFL-1.1、`Ubuntu-Light` UFL-1.0，以及 `crates/core/src/region.rs` 的 CLDR `Unicode-3.0`；另随 `craft-ui-contract` 带四套界面图标集：**Lucide 1.63.0**［**ISC**，Feather 衍生 **MIT**］、**Phosphor Icons v2.0.8**［**MIT**，含套件自绘补缺 `MIT OR Apache-2.0`］、**IBM Carbon Icons v11.119.0**［**Apache-2.0**］与 **Tabler Icons v3.50.0**［**MIT**］，许可全文位于 `storytold/craft-libs` 仓库 `crates/ui-contract/icons/{lucide,phosphor,carbon,tabler}/LICENSE`，出处表见同目录 `ATTRIBUTION.md`，发版时须随 `LICENSES/` 附齐；WALI 构型去掉了 `wayland-csd-adwaita-notitle`，不带 `sctk-adwaita`）：

```text
GridCraft
Copyright (c) 2026 ArtCraft Team and the GridCraft contributors.
Licensed under the MIT License or the Apache License, Version 2.0, at your option
(LICENSE-MIT, LICENSE-APACHE).

The ArtCraft name, wordmark and logos in docs/brand/ are trademarks of the ArtCraft Team. They are
not open source and are not covered by the license above; their terms are in
docs/brand/LICENSE-brand.txt.

Third-party material

This product bundles third-party material under its own licenses, listed below. The per-file
list (author, source, license) is in ATTRIBUTION.md.

GridCraft's original assets and the UI's bundled egui font inputs are listed in ATTRIBUTION.md.
Builds made with craft-fonts (CRAFT_FONTS_DIR) also embed the fonts listed there under the SIL Open
Font License 1.1.
```

- `assets/app-icon/LICENSE.txt` 原文（对应 `assets/app-icon/hicolor/scalable/apps/ai.storyteller.gridcraft.svg`；只对 `apps-sc1i.tgz` 之前的包有效，此后的产物已不含上游图标，留作记录）：

```text
GridCraft app icon (gridcraft.svg and every file derived from it in this directory:
gridcraft-1024.png, gridcraft-macos-512.png, gridcraft.icns, gridcraft.ico, hicolor/).

PLACEHOLDER artwork: original work written for this project by GridCraft contributors (simple
hand-written SVG geometry). No third-party material. Licensed like the rest of GridCraft, under
either of

  * Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
  * MIT license (https://opensource.org/licenses/MIT)

at your option.

Regenerate the derived files with packaging/icons.sh.
```

## v0.7.0 相对 v0.6.0 的改动

v0.7.0（2026-11-30 04:36 发布，东八）的程序包是它的发版回归所用的那份（`w10/apps-sc1j.tgz`，144 个文件）加那一轮回归（d40ff8a 的树）编出的 `node.jsexe`、`node-amaro.js`，共 146 个文件；`node-amaro.js` 与 v0.6.0 的逐字节相同，`npm.tar.gz` 与程序包里的相同，发版时没有重编程序。下面三段按做的先后写，当时说的工作站上的包都已随 v0.7.0 发出。

终端的桌面条目改由 h5box 出（a6a2d40 那一轮，见 [testing.md](testing.md) 的门槛表）：工作站的 `w10/apps-sc1h.tgz` = `apps-sc1g.tgz` 只换 `foot.desktop`（由那棵树的 `desktop.mjs` 对 sc1g 跑出，其余 143 个逐字节相同）；新的条目是 `tools/toolchain/desktop/foot.desktop`（h5box 自己的，Apache-2.0），名字与标题跟随桌面语言（[desktop.md](desktop.md)）。

办公程序改名（界面名“文档”“表格”、h5box 的图标、去掉社区入口、GridCraft 语言不再写死）：工作站的 `w10/apps-sc1i.tgz` = `apps-sc1h.tgz`
（175,544,548 字节，sha256 `e2a335cc06e58cdf8019a6960da2f6b1c9fb9491926e5c4db19632a1fce32c37`）换下表 8 个文件，144 个文件里别的 136 个逐字节相同。
打法与 sc1h 相同（`tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0`，`gzip -n`；同法重打 sc1h 逐字节复现），
次序、属主、权限与时间同底包。整包 175,548,945 字节，sha256 `8c60ad78e165209b223e822c135f724ab39e65004b83c785792a9c38fc063f53`。
门槛 22900ce 全过后回归默认改用它（工作站 `w11-regress/regress.sh`，改前的脚本留在 `regress.sh.bak-apps-sc1h`）。
四个程序用 `c65221e` 在 `h5box-toolchain-rust:sc1` 上编（工作站 `w48-brand/`，两份配方同前，`prepare-wasm.mjs` 不加 `-O`），
链接体积 78,189,750、33,889,540、32,764,021、12,991,118；条目与图标是 `c65221e` 的 `desktop.mjs` 对底包放出的（foot 的三个不变），没有 CR。
`crates.txt`：GridCraft 与之前逐字节相同，WordCraft 与发版输入的 `wheels/wordcraft*.crates.txt` 同一组 crate，许可不变。

| 换下的文件 | 字节（之前） | sha256（之前 → 之后） |
| --- | ---: | --- |
| `wordcraft.wasm` | 58,750,015（58,726,761） | `656d7226…` → `6c0783236d78457d5c95ad03b7bff2164cc57e904b668146b361b67c11ef2f5c` |
| `wordcraft-cli.wasm` | 27,705,366（27,706,595） | `7e31b4cf…` → `7432202f01be957bfd9ebf2176fd5fceb34263facc36360592075c0b22d33cc1` |
| `gridcraft.wasm` | 25,123,035（25,088,914） | `e5fc5223…` → `c2446af21880dd2ed55c524c38745f8a4f7f206cb5d62b6e46811fc7ac25c9da` |
| `gridcraft-cli.wasm` | 10,121,127（10,121,063） | `57ead133…` → `c6a25e2662dfb74df9ee21486a0ce7e60c7aa71bdbeaa23fdc79deb2d9a54f76` |
| `wordcraft.desktop` | 503（484） | `e1431604…` → `d7174ea6960271344bcec2399bc4058fcf9e4ec69f004ee1e9103d5eaaad2a6b` |
| `wordcraft.svg` | 747（961） | `9a68cb7f…` → `7884dba36daa114b094b9fe05d669a091cff323761d1dc7f559c66192fb24893` |
| `gridcraft.desktop` | 735（713） | `09751d30…` → `af79d23ecbe1fb6e764c75d694db54451747a77fb1a137e3c9c5f013cc0a0b59` |
| `gridcraft.svg` | 912（1,652） | `a4c55f2f…` → `6b4049ffe47eb2247e5ea2d26f83ec9b2447bf356b4347114d71cae979536b28` |

- 产物核对（预处理前后都查）：四个程序 `strings | grep -ic discord` 为 0；`getartcraft` 只在两个 WordCraft 程序各命中 1 处，是 craft-libs
  `craft-latex` 导出 LaTeX 时写进文件头的注释 `% Written by WordCraft (https://getartcraft.com/apps/wordcraft).`（写进文档的内容，不是许可或署名原文，
  照补丁的约定不动）；`check-upstream-icons.py` 对 `wordcraft.wasm`、`gridcraft.wasm` 都是“0 个上游图标、含 h5box 的 256 像素图标”；
  版权行 “ArtCraft Team and the WordCraft/GridCraft contributors” 在两个桌面版里各 3 处。
- 已改好：`components.tsv` 四行 `cargo` 改成 c65221e，`stage.sh` 的 `PATCHES_COMMIT=c65221e`（含两边的改名补丁）；`check.sh` 另用 `desktop.mjs`
  核对包里全部条目与图标。发版输入要多一份 `h5box-src/{toolchain,h5box}-c65221e.tar.gz`。wordcraft 的许可行用发版脚本的 `licfiles` 对钉住的
  归档展开，`assets/fonts/OFL-*.txt` 得 4 个（Inter、JetBrainsMono、SourceSans3、SourceSerif4）。

EGL 改大小那一帧画错的修复（[toolchain.md](toolchain.md)“OpenGL ES”的“窗口改大小”，`libEGL.a` 静态链进程序）：工作站的 `w10/apps-sc1j.tgz` =
`apps-sc1i.tgz` 只换下表 3 个程序，144 个文件里别的 141 个逐字节相同；打法同 sc1i（同法重打 sc1i 逐字节复现），文件名、次序、属主、权限与时间
同底包。整包 175,548,451 字节，sha256 `64e62d5729925cfdc795a6ecc2d586c8b8907c1a2cd10288dd19955e8771133b`。三个程序用 `cfe29cd` 在
`h5box-toolchain-rust:sc1` 上编（工作站 `w49-egl/`，16 个任务、0–15 号核）：`build-wayland.sh`、`build-gles.sh`、`build-webgpu.sh` 之后
`rust/build-egui.sh`（四个示例一起编，只换 glow 这一个）与两份 `rust/build-craft.sh`；`prepare-wasm.mjs` 预处理（egui 加 `-O`，两个办公程序不加）。
同一次编出的 `wordcraft-cli`、`gridcraft-cli` 与 egui 的另三个不换。三份 `crates.txt` 与上次的逐字节相同，许可不变；条目与图标不变。
WordCraft 另多打一条翻译补丁 `wordcraft-i18n-start-screen.patch`（首页“最近”为空时的提示跟界面语言走）。

| 换下的文件 | 字节（之前） | sha256（之前 → 之后） |
| --- | ---: | --- |
| `wordcraft.wasm` | 58,750,302（58,750,015） | `6c078323…` → `5e8d6b062262b11730fed4755586bb17ee8f4f637ac46c68934fdc8ba3509eb6` |
| `gridcraft.wasm` | 25,123,258（25,123,035） | `c2446af2…` → `ea64f3db41451fc7d994222e8c1f37d30fe1cce65f375b3a249aa473c298af8a` |
| `egui-glow-demo.wasm` | 5,992,245（5,992,028） | `aed98d56…` → `5183608e469fecc18a0ea2d262a719de61f47b919e74fdbb2e74aea393093631` |

- 编译耗时：取源码到两个程序链完 WordCraft 811 秒、GridCraft 394 秒，`build-egui.sh` 四个示例 357 秒；预处理 26、18、8 秒。链接体积
  78,190,083、32,764,290、6,734,787。
- 已改好：`components.tsv` 的 `cargo wordcraft`、`cargo gridcraft`、`cargo egui-glow-demo` 三行改成 cfe29cd（两个 CLI 与 egui 的另三个仍是原提交），
  `stage.sh` 的 `PATCHES_COMMIT=cfe29cd`（含新补丁），`THIRD-PARTY.md.in` 的 egui 一行注明 glow 版的提交。发版输入要多一份
  `h5box-src/{toolchain,h5box}-cfe29cd.tar.gz`。

源码附件 `h5box-apps-0.7.0-source.tar`（1,205,053,440 字节，sha256 `f96f598a70fb267c3ad3e88a87b6ccbabc4b63edf98b25415daeb9dd8b4f7b6f`）照常出、核对（核对脚本 106 项全过，出两遍逐字节相同），没有随 release 上传，与 `archive/` 一起留在工作站 `w50-rel070/out-1`。

## v0.8.0 相对 v0.7.0 的改动

v0.8.0（2026-12-01 18:05 发布，东八）的程序包是它的发版回归所用的那份（工作站的 `w10/apps-sc2b.tgz`，144 个文件）加那一轮回归（366d3dc 的树）编出的 `node.jsexe`、`node-amaro.js`，共 146 个文件；
`node-amaro.js` 与 v0.7.0 的逐字节相同，`npm.tar.gz` 与程序包里的相同。相对 v0.7.0 的 `apps-sc1j.tgz` 换了 12 个文件，分四批做的，下面四个小节按做的先后各记一批：做的时候各出一个“候选包”，名字照当时的留着；
文中说的“候选包”“随下一个版本”“发版时要……”都已随 v0.8.0 发出、照做了（`components.tsv`、`stage.sh` 与三个模板的对应改动见“出附件”）。先并成 `apps-sc2a.tgz`，再并成 `apps-sc2b.tgz`。

源码附件 `h5box-apps-0.8.0-source.tar`（1,219,348,480 字节，sha256 `00fb0552db3f38d18ff3e29254251535f88ddd704f5ae99ce77eedcf7503fbda`）照常出、核对（核对脚本 126 行 `ok`、没有 `FAIL`，出两遍逐字节相同），没有随 release 上传，
与 `archive/` 一起留在工作站 `w55-rel080/out-1`（“出附件”里“v0.8.0 的两个附件”一条）。

两批各换了几个文件，12-01 并成工作站的 `w10/apps-sc2a.tgz`（176,301,627 字节，sha256 `c2e739f0eed53d71fb68bf3fcfc3457b3564fe9863724095c962eb5d208a8b5a`，
144 个文件，旁边有 `.files.txt` 与 `.sha256`）：`apps-sc1j-tc.tgz` 的全部文件，再换上 `apps-sc1j-chooser.tgz` 的四个。与 `apps-sc1j.tgz` 相比正好差下面两节列的
10 个文件，别的 134 个逐字节相同。打法同前；并包之前先用同一条命令重打 `apps-sc1j.tgz`，逐字节复现（sha256 `64e62d57…771133b`）。

12-01 又有两批各换了文件（下面后两节），并成 `w10/apps-sc2b.tgz`（176,409,829 字节，sha256 `020d34b024dc5f052548c24e41d951569cacbdf84463b2733b15f386513db3b7`，144 个文件，
`.files.txt` 与 `.sha256` 在旁边）：`apps-sc2a.tgz` 换上 `apps-sc2a-crypto.tgz` 的 `node-native.wasmlib` 与 `apps-sc2a-latex.tgz` 的 `wordcraft.wasm`、`wordcraft-cli.wasm`，别的 141 个逐字节相同
（并包的脚本先核对两个候选包各自只在这几个文件上与 `apps-sc2a.tgz` 不同，同法重打 `apps-sc2a.tgz` 逐字节复现，出的包打两遍相同）。与 `apps-sc1j.tgz` 相比差 12 个文件
（`wordcraft.wasm` 两批都换过）。整套回归用它过了（`testing.md` 门槛表 5f9bdc83 一行），回归与预览站默认的包随之换成它。

### 候选包 `apps-sc1j-tc`（11-30，已随 v0.8.0 发出；终端留边、默认镜像时间、pidfd/preadv2 与 `gles2-demo --resize`）

工作站的 `w10/apps-sc1j-tc.tgz`（175,547,755 字节，sha256 `ed11dd9c96eb2adad525b691c4a24c852ba5a299801eec163a8352cf004ec93d`，`.files.txt` 同目录）= `apps-sc1j.tgz` 只换下表 6 个文件，
144 个文件里别的 138 个逐字节相同。打法同 sc1j：`tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n`，同法重打 `apps-sc1j.tgz` 逐字节复现
（sha256 `64e62d57…771133b`），文件名、次序、属主、权限与时间同底包。这是候选包：最终的包名由并包时定，本段的几件事进下一个版本。

| 换下的文件 | 字节（之前 → 之后） | sha256（之后） |
| --- | ---: | --- |
| `python3.wasm`（预处理后，`-O`） | 20,730,828 → 20,729,587 | `4071edc9c3492e3f90904275c5ea1f6061cdd916917a1f4a0bdad7a269b5545c` |
| `python3-lib.tar.gz` | 12,469,093 → 12,469,611 | `5c7a24745047799a6e7734ca4d2ac070f0956109cbd973a032d518e5594b250a` |
| `gles2-demo.wasm`（预处理后） | 140,165 → 140,937 | `78be7a969cce074878db5a671db154ac2748accf6a0e2f8126f395461bb19d7e` |
| `foot-data.tar.gz` | 410,229 → 410,300 | `57d9f7cbd83e99960e4181710945b8c341ffae6934d0391ed62da42a7cb64fb2` |
| `fonts-noto-sans-sc.tar.gz` | 7,209,006 → 7,209,012 | `bbe6aa43b382cecf52433d273dbc24bcc84837406f74cd34f07e2e516920972a` |
| `fonts-office.tar.gz` | 3,714,631 → 3,714,632 | `e36dcfc370ee8e578b9ff04e37d010315d6d23baa56a63c1261612b5310e4aab` |

- **Python**：`tools/toolchain/build-python.sh` 在 `h5box-toolchain:sc2`（[toolchain.md](toolchain.md)“现在的镜像”）上编，版本与源码包、补丁照旧（CPython 3.14.10，OpenSSL 3.5.9、SQLite 3.54.1、zlib 1.4、bzip2 1.0.8、
  XZ 5.8.4、zstd 1.5.7，sha256 同脚本），只多 `python-wali-platform.patch` 里 `libc_ver()` 的一条；链接产物 `python3.wasm` 14,251,668 字节（sha256 `454249a7…b401cb8`）；
  `python3-dev.tar.gz` 445,623 字节（`9d359b44…ad175857`）不在程序包里，只给交叉编扩展模块。许可与源码附件不变；但 wali-musl 的补丁目录多了一个文件（`wali-musl-pidfd-preadv2.patch`），
  发版输入里的 `toolchain-<提交>` 要包含它（源码附件的 wali-musl 补丁来自那个提交）。已有的 wheel（numpy、pandas、matplotlib、pydantic 一族等）不重编，
  `wheels.test.ts` 64 条全过（它们 import 的 libc 符号照旧由解释器导出）。
- **`gles2-demo`**：`build-gles.sh`（同一个 `WAYLAND_SRC`：`build-wayland.sh`、`build-foot.sh` 之后）在 sc2 上编，链接产物 150,619 字节（sha256 `56a7fb5e…6d18ec`），带 `--resize`；
  `95-display-gl` 里核对 EGL 改大小三种情形的那一步（原来在程序包上跳过）在 Chromium 里跑到并通过。同一次编出的 `es2gears`、`gles3-check`、`sdl3-gl-demo` 没换进包（没有变化的理由）。
- **三个数据包**：`foot-data.mjs`、`fonts-cjk.mjs`、`fonts-office.mjs` 用 sc2 上重编的 `fc-cache.wasm`（仍与 `9493badf…ce339412a` 逐字节相同）按新的默认镜像时间重做缓存；
  `foot.ini` 多了 `pad=6x6`（foot-data 因此多 71 字节）。两次做出的包逐字节相同，`--image` 出的 CJK 层 7,244,793 字节（sha256 `ac598f9a…90e852`）两次也相同。
- **用候选包的回归**（工作站，`regress.sh` 经 `--plan-file` 只挑相关文件，Chromium 153 与 Firefox 155；结果 `w11-regress/results/w52-c-1130-224426`、`w52-c2-1130-232639`）：单元 6 个文件 157/0；
  集成 12 个文件（rootfs、musl、python-fs、python、wheels、display、image、gaps、dl、desktop、python-ext、python-net）270 过 1 败，败的是 `python-fs.test.ts` 里我改坏的一行（把另一条 splice 断言的字符串 `"EINVAL"` 也换成了数字），改正后单跑 15/0；
  Chromium 10 个步骤文件（`95-display-gl`、`92-display-foot`、`99-display-ime`、`99-display-ime-mobile`、`45-python`、`46-wheels`、`99-display-window-fit`、`99-display-webwin`、`99-display-desktop`、`99-desktop-page`）80 过 1 败，
  Firefox 68 过 1 败，败的都是 `46-wheels` 的字体缓存文件日期还写着 0（改成取默认镜像时间），改正后两种浏览器单跑 6/0；不带程序包的一道 3/0。两种浏览器的“GL resized with no eglMakeCurrent after it”都跑到并通过。
- 整个构建在工作站 `w52-c-toolchain/`（`build-python.sh`、`build-ws.sh`、`out/` 里是各产物）；该目录的 `repo/tools/toolchain/` 现在的内容与 fb83b04 的逐文件比过，只差 `foot.ini`（检出里还是没有 `pad` 两行的；包里 `foot-data.tar.gz` 带的 `foot.ini` 与 fb83b04 的逐字节相同）；Python 编时 `PYTHON_SRC=/work/pysrc-work`（`python3-lib.tar.gz` 里写进了这个路径，不是 0.7.0 的 `/work/src-py`）；源码包是别的批里已有的（Python、OpenSSL、SQLite…的 tarball，gitlab 上 wayland 的下载慢到不能用，复制了 `w48-brand/ws` 与 `w48-rel060` 里同一份，脚本照样按 sha256 核对）。

### 候选包 `apps-sc1j-chooser.tgz`：“文档”“表格”的打开／保存框走桌面（已随 v0.8.0 发出）

工作站的 `w10/apps-sc1j-chooser.tgz` = `apps-sc1j.tgz` 只换下表 4 个文件，144 个文件里别的 140 个逐字节相同（176,302,777 字节，sha256
`0c12a3abdcb0472db286a58aa410318851fd4d65fd0fbf726172f7facc8b2ae1`；`.files.txt` 与 `.sha256` 在旁边）。打法同 sc1i、sc1j：先在 `w52-b-chooser/pkg/` 用同一条
`tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n`（默认压缩级别）重打 `apps-sc1j.tgz`，逐字节复现（sha256 `64e62d57…771133b`，
175,548,451 字节），再换文件重打；次序、属主、权限与时间同底包。最终的包名由并包时定。

| 换下的文件 | 字节（之前） | sha256（之前 → 之后） |
| --- | ---: | --- |
| `wordcraft.wasm` | 59,874,884（58,750,302） | `5e8d6b06…` → `b2259e1e8ff4041b59b403e7e72ee7af33fb5c07efccb3fa614e66d6f7e41dff` |
| `gridcraft.wasm` | 26,229,183（25,123,258） | `ea64f3db…` → `f2aa496b4478ed6b08e7650676d2cd9d9d36d6f30815ba38073b8ffbe4308073` |
| `wordcraft.desktop` | 469（503） | `d7174ea6…` → `917fb3cc72f168785d9aaf18ec6794a4d1505592e83a13c92cb294bf68a69393` |
| `gridcraft.desktop` | 705（735） | `af79d23e…` → `40bd53f45b307b89180923b69b3aae0bb2985b28ffeb940de07ced383db1d644` |

- 两个桌面条目不再设 `*_FILE_DIALOG=builtin`（`tools/toolchain/desktop/`，`desktop.mjs` 原样放）。两个 CLI 没换：它们不带选择框，改动只让它们的链接产物有无关的变化（执行器 crate 的条件改了：
  WordCraft 的 CLI 多约 380 KB、GridCraft 的多 484 字节）；重编的 CLI 在 `w52-b-chooser/out/prepared/`（`wordcraft-cli.wasm` 28,033,402、`gridcraft-cli.wasm` 10,121,579），没进包。
  （12-01 出附件预演时量的是预处理后的：这两个比随包的 `wordcraft-cli.wasm` 27,705,366、`gridcraft-cli.wasm` 10,121,127 大 328,036 与 452 字节；
  上面“约 380 KB”“484 字节”说的是链接产物，没有再核对。发版模板里写的是预处理后的差。）
- 编法：`h5box-toolchain-rust:sc1`，工作站 `w52-b-chooser/`（16 个任务、0–15 号核，经 `with-lock.mjs` 排队），`rust/build-craft.sh` 两份配方；取自本批改动的工作区（当时还没有提交号，提交是 d005a88d：
  `components.tsv` 的 `cargo` 行、`stage.sh` 的 `PATCHES_COMMIT` 与 `pin` 行 `build-dbus.sh` 的 `dbus_sha256` 已照它改好，见“出附件”；工作站 `w52-b-chooser/tree/tools/toolchain/` 现在的内容与 d005a88d 的逐文件比过，
  只差程序包那一批的文件（字体缓存脚本、`foot.ini`、Python 与 wali-musl 的补丁）与 `rust/AGENTS.md`，办公程序的配方、补丁、桌面条目与 `build-dbus.sh` 都逐字节相同）。取源码到链完 WordCraft 约 9 分钟、
  GridCraft 约 5 分钟（缓存都在）；`prepare-wasm.mjs` 不加 `-O`：WordCraft 17 秒（79,734,262 → 59,874,884）、GridCraft 10 秒（34,294,470 → 26,229,183），都只加信号检查，**不过 Asyncify**。
  之前（sc1j）的链接体积 78,190,083、32,764,290。预处理后的体积 +1.12 MB（+1.9%）、+1.11 MB（+4.4%），（推断）来自 libdbus、zbus 与 rfd 的 portal 部分。
- **第一次编出的程序有一个错**（已改，包里是改后的）：静态库前缀借了上一轮（`w48-brand/`）的，`libEGL.a` 是 EGL 改大小那一帧画错的修复之前的，`99-display-window-fit.mjs` 因此败（本机 Chromium 两遍，工作站 Chromium 与 Firefox 都败，旧包都过）；
  用同一树的 `build-wayland.sh`、`build-gles.sh` 重出前缀、再强制重链（cargo 不认静态库的内容，见 [toolchain-rust.md](toolchain-rust.md)“选择框经 portal”）后，两个程序只差 269 个字节，该步骤本机与工作站两个浏览器都过。
- 工作站回归（`regress.sh`，`H5BOX_APPS` 指候选包，Chromium 153 三片、Firefox 155 五片）：`99-display-wordcraft.mjs`、`99-display-gridcraft.mjs`、`99-display-window-fit.mjs`、`99-display-shell-portal.mjs`、`99-display-shell-picker.mjs`、
  `89-display-portal.mjs`：Chromium 25 过 0 败、Firefox 24 过 0 败（Firefox 里 frame 的几步按 Playwright 的限制跳过）；结果在 `w11-regress/results/w52-b-chooser-2-1201-012243/`。
- 导入表（`WebAssembly.Module.imports`）：WordCraft 171（之前 172）、GridCraft 166（167），进程类只有 `wali.SYS_execve` 与 `wali.SYS_wait4`（同之前），没有 `SYS_fork`。
  第一次链出来（没有 `zbus-5.19-no-spawn.patch`）两个程序都导入 `SYS_fork`，WordCraft 的 Asyncify 在本机（4 核）跑了 8 分钟以上还没完，停了（之前的小例子 66 秒），那份没用。
- `crates.txt`（`w52-b-chooser/out/<程序>/crates.txt`）与 sc1i 的相比两个程序各多两行：`rfd v0.17.2  MIT`、`pollster v0.4.0  Apache-2.0/MIT`（别的 crate、版本与许可都不变；zbus 一族原来就在清单里）。
- **libdbus 1.14.10**（C，静态，只有客户库）：源码包 `dbus-1.14.10.tar.xz`，sha256 `ba1f21d2bd9d339da2d4aa8780c09df32fea87998b73da24f49ab9df1e36a50f`（dbus.freedesktop.org，1.14 系列最后一版）。
  **许可**：源码包 `COPYING` 开头原文：“dbus is licensed to you under your choice of the Academic Free License version 2.1, or the GNU General Public License version 2 (or, at your option any later version).”
  后面附两份全文（552 行）。程序取 **Academic Free License 2.1**（宽松，不是著佐权的；要求保留版权、专利、商标与署名声明，分发时给源码）：随程序包的许可附件 `LICENSES/dbus/COPYING`
  （`components.tsv` 加了 `up dbus dbus-1.14.10.tar.xz COPYING`，`THIRD-PARTY.md.in` 的“文件”“组件”两张表加了行；程序包自己不放许可文件，这一点同原来），NOTICE 写明所取的是哪一种。
  它的 `fork`、`execv`、`execvp`（`dbus-sysdeps-unix.c` 的 `unixexec:` 与读辅助程序输出的两处，配置项关不掉）编成 `h5box_dbus_*` 三个失败桩（`tools/toolchain/dbus-no-spawn.c`，Apache-2.0 OR MIT）；
  `--disable-x11-autolaunch` 去掉 `dbus-launch`。归档里没有对这几个与 `posix_spawn`、`system`、`popen` 的未定义引用（`build-dbus.sh` 末尾查）。源码包要进 `RELEASE_INPUTS` 的 `dl/`。
- 上游名字的残留（`handover.md` 第 9 节“三处”，逐条查过：先在上游源码里找出处，再用 `grep -a -o` 数新旧四个程序：`ArtCraft` 在 WordCraft 7 → 6 处、GridCraft 6 → 5 处，`"name": "ArtCraft"` 各 1 → 0；`getartcraft` 只在 WordCraft 里 1 处，没变；第 2 条换掉之后 0 处）：
  1. 默认主题在主题列表里叫“ArtCraft”（`craft-theme` 的 `themes/artcraft.json`）：**已去掉**，`craft-theme-default-name.patch` 改成“Default”（id `craft.artcraft` 不变，存下的选择认 id）；上游的商标条件（`docs/brand/LICENSE-brand.txt`）要求改版不以 ArtCraft 称呼。
  2. `craft-latex` 导出 LaTeX 时写进文件头的 `% Written by WordCraft (https://getartcraft.com/apps/wordcraft).`（只在两个 WordCraft 程序里）：**已换**，12-01 项目所有者定，
     `craft-latex-written-by.patch` 改成 `% Written by Documents (based on the open-source project WordCraft).`（不带网址；中文界面下也是这句：它是写进 LaTeX 源文件的注释，上游本来就是固定的英文）。
     换成这一句后两个 WordCraft 程序里 `getartcraft` 都是 0 处（候选包 `apps-sc2a-latex.tgz`，见下）；GridCraft 不带 LaTeX 导出，不涉及。
  3. “ArtCraft Launcher”只出现在 Nightly 渠道的几句话里（`build_flavor.rs`、`updates_ui.rs`、`main.rs` 与 `profile_root.rs` 的 Windows 路径名）：盒里的构建没有 Nightly 渠道的入口，这些是上游自己的功能代码，**不动**。
  还在的：三处版权行 “ArtCraft Team and the WordCraft/GridCraft contributors”（上游署名原文）、“关于”里“许可”页的上游 NOTICE 原文（含 “The ArtCraft name, wordmark and logos in docs/brand/ are trademarks…”）、
  源码与语言包的 `storytold/…` 网址（“关于”的源码链接、语言包下载地址、字体归属说明）。
  **品牌许可文件**：`docs/brand/LICENSE-brand.txt`（WordCraft 与 GridCraft 各一份，内容不同；sha256 `ed4475ea…`、`d60f1608…`）是 ArtCraft 名称、字标与图形（“ArtCraft Marks”，在 `docs/brand/` 里）的商标条款，
  不是软件许可：只许在 WordCraft 官方构建里表明出自 ArtCraft 团队，改版必须去掉这些标记、不得叫 ArtCraft，可以用纯文字说明“基于 WordCraft”。核对结果：标记文件不参与编译（源码里只有 `xtask` 引用 `docs/brand/`），
  产物里没有它们（`check-upstream-icons.py` 核图标，“关于”首屏用纯文字说明基于的开源项目）；所以**程序包不带它**；它在上游源码归档里（发版附的 `upstream/wordcraft`、`upstream/gridcraft` 的归档本来就含整棵树）。当时留给项目所有者看的一点：
  “许可”页逐字带着 NOTICE 里那句指向 `docs/brand/LICENSE-brand.txt` 的话，而盒里看不到那个路径——所有者 12-01 定：不放进程序包（体积优先），随包的 `THIRD-PARTY.md` 用一句话说明
  （“说明”里“上游的名称与标识”一条：它是商标条款、不是软件许可，全文在上游源码归档的 `docs/brand/` 里）。要放时的做法是 `components.tsv` 里两个 `git-src` 行的许可文件列加 `docs/brand/LICENSE-brand.txt`。

### 候选包 `apps-sc2a-latex.tgz`：“文档”导出 LaTeX 的头一行换成本构建的名字（已随 v0.8.0 发出）

工作站的 `w10/apps-sc2a-latex.tgz` = `apps-sc2a.tgz` 只换下表 2 个文件，144 个文件里别的 142 个逐字节相同（176,409,907 字节，比 `apps-sc2a.tgz` 的 176,301,627 多 108,280；
sha256 `7872f1016a695394886a33e59a872113b5da3bd355cd60fa3e9b3a19b6624278`；`.files.txt` 与 `.sha256` 在旁边）。打法同前：先在 `w54-f-latex/pkg/` 用
`tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n` 重打 `apps-sc2a.tgz`，逐字节复现（sha256 `c2e739f0…208a8b5a`），再换文件重打；次序、属主、权限与时间同底包。

| 换下的文件 | 字节（之前 → 之后） | sha256（之前 → 之后） |
| --- | ---: | --- |
| `wordcraft.wasm` | 59,874,884 → 59,874,884 | `b2259e1e…` → `2ab68671e5dca081d828bbef8f498d6d7001577cef0db94fa8129d5d416bec20` |
| `wordcraft-cli.wasm` | 27,705,366 → 28,033,625 | `7432202f…` → `faddcfd33b07cb2e280a3ef955f1d838391c905407fa8f7ba4e10eadb15341a5` |

- **补丁**：`tools/toolchain/rust/patches/craft-latex-written-by.patch`（`craft-latex-0.1.0` 的 `src/export.rs` 一行），接在 `wordcraft.env` 的 `CRAFT_VENDOR_PATCHES`。出处与读处是在钉住的提交
  （craft-libs `b436ae99`，WordCraft `77a530b1`）的源码里查的：`craft-latex` 里这行字只有这一处，导入端不认它（当普通注释），别的 crate 不引用同一个字符串。
  上游有一条单元测试（`crates/formats/src/tests.rs` 里 `tex.starts_with("% Written by WordCraft")`）断言旧的头一行，没有改：盒里的构建不跑上游的测试，照这些补丁重编后跑上游的 `cargo test` 会败这一条。
- **编法**：`h5box-toolchain-rust:sc1`，工作站 `w54-f-latex/`，`rust/build-craft.sh rust/craft/wordcraft.env`（16 个任务、0–15 号核，经 `with-lock.mjs` 排队），取自本批改动的工作区（当时没有提交号，
  发版时 `components.tsv` 的 `cargo wordcraft`、`cargo wordcraft-cli` 两行与 `stage.sh` 的 `PATCHES_COMMIT` 要指到含这条补丁的提交）。静态库前缀用同一树的 `build-wayland.sh`、`build-gles.sh` 重出
  （17 秒与 14 秒），与 `w52-b-chooser/ws/wayland-root` 的 124 个文件逐字节相同（`cmp`）。取源码到链完约 9 分钟；`prepare-wasm.mjs` 不加 `-O`：桌面版 18 秒（79,734,262 → 59,874,884）、命令行版 7 秒
  （34,272,796 → 28,033,625），**不过 Asyncify**。
- **与上一份相差多少**：桌面版链接产物与预处理后都与上一份**字节数相同**（79,734,262；59,874,884），内容只差一处：字符串长 4 字节（64 → 68，不含换行），其后的数据地址整体后移 4 字节，
  代码里引用这些地址的常量随之变（`cmp` 约 160 万字节不同，起于第 244,023 字节；新旧的串都在同一偏移 48,455,927）；（推断）总长不变是数据段末尾的对齐空位吃掉了这 4 字节。
  命令行版比包里的（更早的提交 c65221e 编的）大 328,259 字节：比 `w52-b-chooser` 那次预处理后的 28,033,402 多 223（链接产物多 269；同一个数字也是上一批“旧前缀”与“新前缀”桌面版的差，
  （推断）那份命令行版是在旧前缀时链的，这次用的是重出的前缀）。
- **导入表**（`WebAssembly.Module.imports`）：预处理后桌面版 173、命令行版 166，与包里现有的两份相同；进程类只有 `wali.SYS_execve`、`wali.SYS_wait4`，没有 `SYS_fork`；没有 Asyncify 导出。
- **crate 清单**：`crates.txt` 与 `w52-b-chooser/out/wordcraft/crates.txt` 排序后逐行相同，**没有变**（`craft-latex` 1 行，版本与许可不变）；补丁只改源码里的一个字符串，没有新依赖。
- **GridCraft 不重编**：核实两处——钉住的提交（`296a4bf9`）的 `Cargo.lock`（49 个 `craft-*` 包）里 `craft-latex` 0 个；包里的 `gridcraft.wasm`、`gridcraft-cli.wasm` 里 `grep -a -c` 旧头一行与 `getartcraft.com/apps/wordcraft` 都是 0
  （两个 WordCraft 程序旧的各 1，新的 `getartcraft` 0）。
- 工作站回归（`regress.sh`，`H5BOX_APPS` 指候选包，Chromium 153 与 Firefox 155；结果 `w11-regress/results/f-latex-1201-050455/`）：集成 `wordcraft.test.ts` 2 过 0 败（新断言：导出的 LaTeX 第一行就是新句、没有 `getartcraft`，
  对着旧程序在本机败、对着新的命令行版本机与工作站都过）；`99-display-wordcraft.mjs`、`99-display-window-fit.mjs`、`99-display-shell-portal.mjs`、`99-display-shell-picker.mjs`、`89-display-portal.mjs`：
  Chromium 22 过 0 败（34 跳过：未给 `H5BOX_PORTAL_DEMO`）、Firefox 21 过 0 败（39 跳过：同上，加 Playwright 的 Firefox 够不到跨源 iframe）。（这一轮没有 GridCraft 的步骤，所以比 sc1j-chooser 那轮的 25／24 少。）

### 候选包 `apps-sc2a-crypto.tgz`：盒里 Node 的 WebCrypto 做“甲”（原生库的找素数；已随 v0.8.0 发出）

工作站的 `w10/apps-sc2a-crypto.tgz`（176,301,842 字节，sha256 `014142913c703baf5c05999d74069238fa5039d765a38048088ad29e2b58538a`，`.files.txt` 与 `.sha256` 在旁边）= `apps-sc2a.tgz` 只换下面这 1 个文件，
144 个文件里别的 143 个逐字节相同。打法同前：先在 `w54-e-webcrypto/pkg/` 用 `tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n` 重打 `apps-sc2a.tgz`，
逐字节复现（sha256 `c2e739f0…8a8b5a`，176,301,627 字节），再换文件重打；次序、属主、权限与时间同底包。最终的包名由并包时定。

| 换下的文件 | 字节（之前 → 之后） | sha256（之前 → 之后） |
| --- | ---: | --- |
| `node-native.wasmlib` | 2,275,615 → 2,275,722 | `4a6b9cf8…` → `092d396516979b5aeedeb1e7485664d73c390f200c91b9e02c6dce10f20dc6f7` |

- 编法：`tools/toolchain/build-node-native.sh`，镜像 `h5box-toolchain:w7-ffmpeg`（上一次编原生库用的），16 个任务、0–15 号核，经 `with-lock.mjs` 排队；配方取自本批改动的工作区（当时没有提交号），17 秒。
  先在同一镜像上去掉补丁与窗口的配置编一次，产物与随 `apps-sc2a` 的 `node-native.wasmlib` 逐字节相同（sha256 `4a6b9cf8…`），所以新旧两个库的差异只来自下面的补丁与配置；带上它们的那份编两次逐字节相同。
- 补丁与配置：`tools/toolchain/patches/mbedtls-small-factors-trial-division.patch`（约 15 行，Mbed TLS 4.1.1 的 `bignum.c`：找素数前的“小素数”筛由与 167 个奇素数之积的恒定时间 GCD 换成试除，米勒-拉宾不动），
  `tools/toolchain/node-native/tls-config.h` 里 `MBEDTLS_MPI_WINDOW_SIZE` 由 3 调到 6。补丁文件头与 [toolchain.md](toolchain.md)“Node.js 运行时的原生库”写了取舍。那个 GCD 的常数核对过就是 3 到 997 的 167 个奇素数之积（1379 位），
  所以新旧两个筛接受与拒绝的数相同，差别只在用时。
- 不变的：Mbed TLS 4.1.1（sha256 `3359a349…a375c98c`，`Apache-2.0 OR GPL-2.0-or-later`，按 Apache-2.0 用）、Brotli 1.2.1、zstd 1.5.7、nghttp2 1.71.0、SQLite 3.54.1 的版本、源码包与许可；补丁改的是 Mbed TLS 的文件，仍在它的许可下，
  h5box 自有的部分另可按 Apache-2.0。这个库里别的 h5box 的 C 文件、`wali-cc` 的选项都没动。发版时 `patches/` 里多一个文件，源码附件里 `node-native.wasmlib` 那一行指的 `toolchain-<提交>` 要换成含它的提交。
- 绑定（`src/nodejs/bindings/`：AES-KW、TurboSHAKE/KT、异步 RSA 交给宿主的 WebCrypto）不在包里：`node.jsexe` 由 `npm run build:node` 从仓库生成并内嵌这个库。
- 用候选包的回归（工作站，`regress.sh`，`H5BOX_APPS` 指候选包，计划只含 Node 与 crypto 相关的文件；结果 `w11-regress/results/e-webcrypto-1201-051015`）：typecheck 1/0；单元 37/0（`nodejs-tls`、`nodejs-http2`、`nodejs`）；
  集成 8 个文件（`nodejs`、`nodejs-tls`、`nodejs-misc`、`nodejs-http2`、`nodejs-http`、`nodejs-workers`、`nodejs-tools`、`nodejs-util`）126 过 0 败；浏览器 9 个步骤文件（`50-nodejs`、`55-node-workers`、`55-nodejs-tls`、`57-node-stack`、`58-node-http2`、
  `59-node-debugger`、`60-vite`、`61-node-sqlite`、`65-vite-react`）：Chromium 153 18 过 0 败、Firefox 155 16 过 0 败；WebKit 26.6（只跑 `50-nodejs`、`55-nodejs-tls`）10 过 0 败。其中 `55-nodejs-tls` 新加的一步量 RSA-2048，数字在
  [compat/node-misc.md](compat/node-misc.md)“C 侧问题清单”第 3 条。

## v0.9.0 相对 v0.8.0 的改动

v0.9.0（2026-12-07 01:42 发布，东八）的程序包是它的发版回归所用的那份（工作站的 `w10/apps-sc3g-deck-pdf.tgz`，148 个文件）加那一轮回归（517c89a 的树）编出的 `node.jsexe`、`node-amaro.js`，共 150 个文件；
`node.jsexe` 与 389b60b 那一轮的逐字节相同，`node-amaro.js` 与 v0.8.0 的相同，`npm.tar.gz` 与程序包里的相同。相对 v0.8.0 的 `apps-sc2b.tgz` 新增“演示”“PDF”6 个文件、去掉两个命令行版、换了 14 个文件，
分七批做的，下面七个小节按做的先后各记一批（名字照当时的留着；同一个文件后一批又换过的，以后一批为准）；文中说的“候选包”“发版时要……”都已随 v0.9.0 发出、照做了（见“出附件”）。

源码附件 `h5box-apps-0.9.0-source.tar`（1,411,942,400 字节，sha256 `ab670772037565b6e551da27a9bfb654e3a1caf9b118eb690008758f4abb24fc`）照常出、核对（核对脚本 176 行 `ok`、没有 `FAIL`，出两遍逐字节相同），没有随 release 上传，
与 `archive/` 一起留在工作站 `w85-rel090/out-1`（“出附件”里“v0.9.0 的两个附件”一条）。

### 候选包 `apps-sc2d-onebin.tgz`：办公程序合一与 Unix 套接字控制通道（已随 v0.9.0 发出）

工作站 `w10/apps-sc2d-onebin.tgz`（从 `w59-onebin/out/` 原样拷来，12-05 白天是工作站回归与预览站的默认，当晚换成下节的 `apps-sc3a-spawn.tgz`；162,337,207 字节，sha256 `718b221d9158264e8b40242b1c3cb8cf7f416dc4b2670707db95be2182ed9c28`，142 个文件，`.files.txt` 与 `.sha256` 在旁边；返工前版本 `apps-sc2c-onebin.tgz` 原样保留）= `w10/apps-sc2b.tgz`（176,409,829 字节，144 个文件）换下 `wordcraft.wasm`、`gridcraft.wasm` 并移除独立的 `wordcraft-cli.wasm`、`gridcraft-cli.wasm`，其余 140 个文件逐字节相同，整包减少 14,072,622 字节（-7.98%）。打法同前：先用 `tar -xzpf` 解开 `w10/apps-sc2b.tgz`，以 `tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n` 重打并逐字节复现原包（sha256 `020d34b024dc5f052548c24e41d951569cacbdf84463b2733b15f386513db3b7`），再替换两文件、删两 CLI 文件并连打两次 `cmp` 逐字节一致。

| 文件 | 变更 | 字节（之前 → 之后） | `gzip -6`（之前 → 之后） | sha256（之前 → 之后） |
| --- | --- | ---: | ---: | --- |
| `wordcraft.wasm` | 替换（合一） | 59,874,884 → 60,037,826 | 23,727,524 → 23,785,098 | `2ab68671…` → `5927153d6e188666140cfb1ded0bc5b0acc6f999bdc86bc6a51eb65863416869` |
| `wordcraft-cli.wasm` | 移除（改由镜像建符号链接） | 28,033,625 → — | 10,567,757 → — | `faddcfd3…` → — |
| `gridcraft.wasm` | 替换（合一） | 26,229,183 → 26,560,607 | 9,814,816 → 9,932,984 | `f2aa496b…` → `386bd571e482075ac9fff830394891e6977b29d8f7bf8e18b07f73612452bda8` |
| `gridcraft-cli.wasm` | 移除（改由镜像建符号链接） | 10,121,127 → — | 3,684,814 → — | `c6a25e26…` → — |

- **补丁与配方**：`tools/toolchain/rust/craft/wordcraft.env`、`gridcraft.env` 改为只出桌面二进制，各追加正式补丁 `tools/toolchain/rust/patches/wordcraft-one-program.patch`、`gridcraft-one-program.patch`（移除原型的 `*-onebin.env` 与 `*-onebin.patch`）。在 `main()` 最开头按 `argv[0]`（`*-cli`）与子命令分流，桌面模式常驻每进程 Unix 域套接字控制通道（`$XDG_RUNTIME_DIR/<app>/control-<pid>.sock`，缺省回退 `$XDG_CONFIG_HOME/<app>/control-<pid>.sock` 或 `~/.config/<app>/control-<pid>.sock`，目录 `0700`、套接字 `0600`），新增纯标准库 `ctl` 子命令并保留上游 `--control <port>`、`mcp` 与 GridCraft `send`（详见 [craft-onebin.md](craft-onebin.md)）。返工（`apps-sc2c-onebin` → `apps-sc2d-onebin`）修正了 `ctl` 残留套接字清理条件（仅确认 `/proc/<pid>` 不存在时删，活进程 `ECONNREFUSED` 重试后非零退出且不删）、`--control` TCP 转发补重绘、服务端/客户端超时对齐（60 s / 70 s）与读空闲超时（WordCraft 30 s、GridCraft 60 s）、坏请求统一回复后断连、回退目录去重及 WordCraft `help` 分流。
- **编法**：`h5box-toolchain-rust:sc1`，工作站 `w59-onebin/`，`rust/build-craft.sh rust/craft/{wordcraft,gridcraft}.env`（16 个任务、0–15 号核，经 `with-lock.mjs` 排队；Wayland 与 GLES 静态库前缀同树重出），release 编链耗时共 12 分 26 秒；`prepare-wasm.mjs` 不加 `-O`：WordCraft 17.9 秒（79,939,055 → 60,037,826 B，插信号检查 76,100 处循环）、GridCraft 7.1 秒（34,722,861 → 26,560,607 B，插信号检查 39,298 处循环），**均不过 Asyncify**。
- **导入表**（`WebAssembly.Module.imports` 全部导入，含函数与全局量，线性内存为导出不计入）：预处理后 `wordcraft.wasm` 173 个（函数 172、全局量 `h5box.signal_word` 1）、`gridcraft.wasm` 168 个（函数 167、全局量 `h5box.signal_word` 1），与 `apps-sc2b.tgz` 的桌面版完全相同，均无 `wali.SYS_fork`（旧文误记为 172、167，即仅计函数导入）。
- **crate 清单**：`out/wordcraft/crates.txt`、`out/gridcraft/crates.txt` 与原型一致，无任何新增外部 crate（仅工作区内将 `wordcraft-cli` / `gridcraft-cli` 链为库）；上游钉定提交与全部第三方许可不变。
- **行为与性能验证**：以 `apps-sc2b.tgz` 独立 CLI 为对照，`compare-cli.mjs`（14 项）与 `compare-gridcraft-cli.mjs`（10 项）全过；Chromium 153 交替对比 3 轮，首帧中位 WordCraft 1,268.9 → 1,282.3 ms、GridCraft 1,668.7 → 816.4 ms（快路径 642.9 → 699.1 ms），线程各 +1（静置 2s CPU 0 ms），线性内存各 +1.71 / +2.03 MiB；空闲窗口 `--control` TCP 连发 20 条中位 11.1 / 13.4 ms，8 并发 `ctl` 均 8/8 通过。
- **工作站回归**（`regress.sh`，`H5BOX_APPS` 指候选包，计划按主干以来的改动（`npm run regress -- --plan --json --since`）；结果 `w11-regress/results/w59-src-v2-3ce6680f-1205-083645/`）：`typecheck` 1/0、`unit` 71/0、`integration` 1,495/0/3、`e2e:firefox`（Firefox 155）469/0/57、`e2e-noapps:chromium` 3/0/28 全部通过，`99-display-appwin.mjs`（5/5）及 WordCraft 与 GridCraft 全部端到端步骤（含双窗口 `ctl`、8 并发与关闭按钮清理套接字）均一次通过；`e2e:chromium`（Chromium 153）530/1/2 唯一失败为与办公程序无关的既有问题 `99-display-pywebview.mjs`（`frame: window closed: timed out`，此前基线对照已证实 `apps-sc2b.tgz` 同错）。

### 候选包 `apps-sc3a-spawn.tgz`：`posix_spawn` 不经 fork，11 个程序去 Asyncify（已随 v0.9.0 发出）

工作站 `w10/apps-sc3a-spawn.tgz`（160,791,464 字节，sha256 `dc95a5e21dc09d8505c45d5e8290cb1315c9aabbb7b4a3a97144716fedced6b9`，142 个文件，`.files.txt` 与 `.sha256` 在旁边；12-05 起工作站回归与预览站默认用它）= `w10/apps-sc2d-onebin.tgz`（162,337,207 字节，142 个文件）替换下表 11 个 `.wasm` 程序，其余 131 个文件逐字节相同，整包减少 1,545,743 字节（-0.95%）。打法同前：先用 `tar -xzpf` 解开 `w10/apps-sc2d-onebin.tgz`，以 `tar --sort=name --format=gnu --owner=admin:1000 --group=admin:115 --mtime=@0 … | gzip -n` 重打并逐字节复现底包（sha256 `718b221d9158264e8b40242b1c3cb8cf7f416dc4b2670707db95be2182ed9c28`），再以 `0644` 替换这 11 个文件并连打两次 `cmp` 逐字节一致；外层文本文件扫描 0 个 CR。这 11 个程序依赖新运行时导入 `wali.SYS_h5box_spawn`（`xz`、`pgrep` 除外），须与包含 `posix_spawn` 内核/运行时改动的 `dist` 同版使用。

| 换下的文件 | 字节（之前 → 之后） | `gzip -n -9`（之前 → 之后） | sha256（之前 → 之后） |
| --- | ---: | ---: | --- |
| `rg.wasm` | 5,492,242 → 3,914,302 | 1,712,853 → 1,254,558 | `f28c37b8…` → `7b061fdd6b859a669095e01200535aa6b28b8576403dab1dec56839028149b5c` |
| `fd.wasm` | 4,137,395 → 2,888,755 | 1,312,701 → 972,719 | `e8ea77b7…` → `a4a557c4d8f37f439d4f4c5c48e0b764b3a3ab134a18a6b43d2bacdf15a43dcf` |
| `wl-paste.wasm` | 1,679,383 → 1,129,579 | 559,469 → 380,812 | `e5be1758…` → `1d9c0dce63f86381d69cf3563942a88af5b277731967f1ed74b47d3ddcb54a48` |
| `sqlite3.wasm` | 3,555,670 → 2,167,629 | 1,207,956 → 818,139 | `ae5500d2…` → `83b4b130edccdc169da7e56671059a5f2cebecdd6895e3bdd43a8f120cb98030` |
| `make.wasm` | 435,395 → 286,862 | 153,973 → 113,272 | `f42ce9f7…` → `3eeac25625523a3a96e8aa795f0d37f0a5fa0fc7ba4c11155f3cadbd52dc0c4d` |
| `zip.wasm` | 351,833 → 249,083 | 126,627 → 96,585 | `7f3d82d4…` → `435d620aa42e144e2d931bd5592266d74cd44d811a5abf09d5b215753bcc39df` |
| `sed.wasm` | 346,347 → 294,761 | 116,905 → 92,448 | `e117d719…` → `628baca5203bec25c4fdb10aac37444ae6b3b662b2b9fe3bdba82b47cd4453c3` |
| `patch.wasm` | 286,304 → 209,888 | 105,657 → 84,143 | `4b173d3a…` → `dab422828dd918303538a2f07a0ba4ed79bc9fbb2dc41622900cb137be82dc1f` |
| `tput.wasm` | 144,638 → 114,956 | 56,484 → 47,242 | `e963c026…` → `54fea52cd819a847fcbe1812562b8bf157bc9bf39ab82e309c62acb13f5424b8` |
| `xz.wasm` | 377,818 → 282,551 | 143,247 → 117,539 | `0665fa86…` → `672154ac796f8b489dbe7e452ce1065f1a447f287fbca2cd93007bbc00aa9fbb` |
| `pgrep.wasm` | 254,064 → 309,105 | 90,444 → 77,090 | `53454897…` → `94795304e7bd08ffb78a0a266f40dbcd877522dadcdf0077bae6cc19e511b11b` |
| **11 个合计** | **17,061,089 → 11,847,471（-30.56%）** | **5,586,316 → 4,054,547（-27.42%）** | — |

- **编法**：8 个 C 程序（`sqlite3`、`make`、`zip`、`sed`、`patch`、`tput`、`xz`、`pgrep`）在 `h5box-toolchain:sc3` 上用分支现有的 `tools/toolchain/build-*.sh` 构建（`build-ncurses.sh` 传 `JOBS=1` 避开上游 `curses.h` 并行生成竞态，其余 `JOBS=16`、`0-15` 核，经 `with-lock.mjs` 排队）；3 个 Rust 程序（`rg`、`fd`、`wl-paste`）在 `h5box-toolchain-rust:sc3` 上用 `tools/toolchain/rust/build-{ripgrep,fd,wl-clipboard}.sh` 构建（`RUST_SRC` 置于仓库 `.git` 之外，避免 `rg` 版本串带入仓库提交号）。全部 11 个产物均经 `node tools/prepare-wasm.mjs … -O` 处理，上游版本、源码包与许可均与底包完全相同；3 份 Rust `crates.txt` 与旧版逐行一致。同脚本带出的 `wl-copy.wasm`、`unzip.wasm`、`terminfo.tar.gz`、`ps.wasm`、`free.wasm`、`uptime.wasm` 均未换入包。
- **导入表**（`WebAssembly.Module.imports`）：全部 11 个程序均已移除 `wali.SYS_fork` 与 Asyncify 导出，`prepare-wasm --no-signal-poll` 均输出 `no fork/setjmp imports`；前 9 个（`rg`、`fd`、`wl-paste`、`sqlite3`、`make`、`zip`、`sed`、`patch`、`tput`）新增 `wali.SYS_h5box_spawn`，`xz` 与 `pgrep` 不使用 `posix_spawn`（旧版仅因 `w10` 的 `syscall()` 间接导入 `SYS_fork`）。`pgrep` 未压缩增大 55 KB（但 `CODE` 段缩小 36.8 KB、`gzip -n -9` 缩小 13.4 KB）是因 `sc3`（自 `w12`）提供 `dlopen` 后 `procps-ng` 的 `numa_init` 链入 `h5box_dl.o`（含 95,264 字节全零 `__h5box_dl_registry`），且不再过 Asyncify 时 `prepare-wasm -O` 不跑 `memory-packing` 所致。
- **验证**：盒内逐项对比 11 个程序的版本输出与 12 项功能/子进程冒烟（`rg --pre`、`rg -z`、`fd -x`、`fd -X`、`sqlite3` `.shell`/`.system`、`make` recipe 与 `$(shell …)`、`zip -T`、`sed` `e` 与 `s///e`、`patch`、`tput init`/`reset`、`xz` 压缩解压、`pgrep -l`），输出与底包逐字节一致、内核零日志；`wl-paste` 在集成 `display-data-control.test.ts` 与浏览器 `99-display-data-control.mjs` 验证通过。
- **工作站回归**（`regress.sh`，`H5BOX_APPS=../w10/apps-sc3a-spawn.tgz`，计划 `npm run regress -- --plan --json --since origin/main` 含第 1、2 段改动；结果 `w11-regress/results/w66-sc3a-1205-174549/`）：`typecheck` 1/0、`unit` 925/0、`integration` 1,566/0/3（1 组跳过；含 `rust` 17/0、`userland` 41/0、`display-data-control` 3/0、`musl` 6/0、`posix-spawn` 23/0、`nodejs-sqlite` 8/0）、`e2e:firefox`（Firefox 155.0）469/0/57 全部通过；`e2e:chromium`（Chromium 153.0.8010.12）530/1/2（`46-userland`、`77-rust`、`99-display-data-control`、`61-node-sqlite` 等全过），唯一失败为既有问题 `99-display-pywebview.mjs`（cross-site frame mode: `window closed: timed out`）。同树单跑该步骤对照：`apps-sc2d-onebin.tgz`（`w11-regress/results/w66-pyw-1205-175816/`）与 `apps-sc3a-spawn.tgz`（`w11-regress/results/w66-pyw-1205-175909/`）均为 6/1/33 同错，确认非新包引入。
- **发版时**：新包里除 `xz`、`pgrep` 外的 9 个程序导入 `wali.SYS_h5box_spawn`，要与含它的 dist 一起发：旧 dist 不认识这个导入，
  回 `ENOSYS`，这些程序起不了子进程（`make` 跑不了 recipe，`rg --pre`、`fd -x`、`sqlite3 .shell` 失败）。`components.tsv` 照文件头的说明
  给这 11 个程序的脚本补 `pin` 行（提交取合入 main 的那个），`stage.sh` 的 `PATCHES_COMMIT` 指到含 sc3 两份补丁（wali-musl 与 Rust std）的提交。

### 候选包 `apps-sc3d-frame.tgz`：表格一律由盒子画框（已随 v0.9.0 发出）

工作站 `w10/apps-sc3d-frame.tgz`（160,792,324 字节，sha256 `29644fecad5d185323bf36bc2846d98859ea2ad523ba1336ef48e255f510d35e`，`.files.txt` 与 `.sha256` 在旁边；
12-06 起工作站回归与预览站默认用过它，同日“演示”合入后换成 `apps-sc3e2-deck.tgz`）= `apps-sc3a-spawn.tgz` 换下两个文件，其余逐字节相同（先照原样重打旧包、核对 sha256 一致，再换文件重打，两次打包逐字节相同）。

| 换下的文件 | 字节（之前 → 之后） | sha256（之前 → 之后） |
| --- | ---: | --- |
| `gridcraft.wasm` | 26,560,607 → 26,560,555 | `386bd571…` → `9ec614e2cdbe3e3211b7aaa08f2c5b907a01ff6b7cc0bf2fd6559504c5a72750` |
| `gridcraft.desktop` | 705 → 673 | `40bd53f4…` → `afadcb7d5ba252e3b5fd44d598ca12934b4acb67f7ea3e432ab84f1012203b0a` |

- **编法**：GridCraft 0.19.1（钉 `296a4bf`）照 `craft/gridcraft.env` 在镜像 `h5box-toolchain-rust:sc1` 上重编，补丁多一条 `gridcraft-box-frame.patch`（`560dd10`）：
  WALI 上不自己画标题栏，窗口框一律由盒子画，不论从桌面条目还是命令行起（[toolchain-rust.md](toolchain-rust.md#gridcraft)）。`prepare-wasm.mjs` 照旧只加信号检查；
  导入 168 个（同上节按 `WebAssembly.Module.imports` 全部导入计：函数 167、全局量 `h5box.signal_word` 1）、导出 5 个，与旧的一个不差。桌面条目改成 `Exec=gridcraft %F`，不再经 `env GRIDCRAFT_SYSTEM_TITLEBAR=1`。
- **工作站回归**（`regress.sh`，`H5BOX_APPS=../w10/apps-sc3d-frame.tgz`，按改动的计划另加桌面的集成与 `99-display-desktop`、`98-agent-desktop`；
  结果 `w11-regress/results/w70-560dd10-1206-044116/`）：六道全过（[testing.md](testing.md) 门槛表 `560dd10` 一行）。
- **发版时**：`components.tsv` 里 `cargo gridcraft` 一行的提交改成含 `gridcraft-box-frame.patch` 的（`560dd10` 或之后）。

### 候选包 `apps-sc3e2-deck.tgz`：加入演示程序 DeckCraft（已随 v0.9.0 发出）

工作站 `w10/apps-sc3e2-deck.tgz`（177,477,306 字节，sha256 `c06f23d47b11a76368acf3a621ba070065b921aa2459d835aeba11599eef1fe3`，145 个文件，`.files.txt` 与 `.sha256` 在旁边；取代此前以旧构建拼出的过渡包 `apps-sc3e-deck.tgz`；12-06 “演示”合入后工作站回归与预览站默认用过它，性能优化与放映修复合入后换成 `apps-sc3e4-deck.tgz`）= `w10/apps-sc3d-frame.tgz`（160,792,324 字节，142 个文件）新增下表 3 个文件，其余 142 个文件逐字节相同，整包增加 16,684,982 字节（+10.38%）。打法照 `apps-sc3d-frame.tgz`：先用 `tar -xzpf` 解开 `w10/apps-sc3d-frame.tgz`，以 `tar --sort=name --mtime=@0 -cf - . | gzip -n -6` 重打并逐字节复现底包（sha256 `29644fecad5d185323bf36bc2846d98859ea2ad523ba1336ef48e255f510d35e`），再以 `0644` 放入这 3 个文件并连打两次 `cmp` 逐字节一致；新增文本文件 `deckcraft.desktop`、`deckcraft.svg` 扫描 0 个 CR。

| 新增文件 | 字节 | `gzip -n -9`（字节） | sha256 |
| --- | ---: | ---: | --- |
| `deckcraft.wasm` | 42,788,803 | 16,629,775 | `ccf9afda2cfebac4cb9757f343938654b6e7ccb696e2cb674ea050785cb9a3cd` |
| `deckcraft.desktop` | 680 | 371 | `81cac516363f929b5976ef3bfcb5f0fa939093690eea893a2dedf1f7d60f6fb7` |
| `deckcraft.svg` | 936 | 451 | `9b0f0f0566472bc0f4aa25a09480dca31b2b621a5eedb37cfaf46d6191e92eca` |

- **来源与钉定提交**：上游仓库 `https://github.com/storytold/slidecraft`，配方 `tools/toolchain/rust/craft/deckcraft.env` 钉住 slidecraft main@078493b2（2026-12-04，v0.20.0 之后 591 个提交，Cargo 版本号仍是 0.20.0；完整提交 `078493b2ad78c0cb0839fcd243919fdcc0859dea`，附注 nightly 标签 `v0.20.0-nightly.20261205.47458753541.1.g078493b2ad78`，上游会清掉旧的 nightly 标签，按提交号仍能取到；`v0.20.0` 标签 `99f845c6` 上尚无 `craft-i18n` 与 `craft-dialogs`）。配套 `craft-i18n.rev` 钉住 `bfed1eb8df6f6fa9afe6e1c6b4683e110fd9560d`；`Cargo.lock` 内的 5 个 git 钉（全长哈希）：
  - `storytold/craft-libs`：`82ae5969349f2f70175011e01983eea32e4ae905`
  - `storytold/egui`：`07c20531f89717e461c0f387dd1f9649553f9321`
  - `storytold/winit`：`0dfcec0eb62fda5904137a63a6dd0c3d83295f45`
  - `storytold/vectorcraft`：`6b3a6b8788ebcb420d69449199cbdf323888d27e`
  - `storytold/craft-ai-integrations`：`d94a3593adcff504eaaad9e5aee4c84fd2f07a72`
- **补丁与品牌**：本包（`apps-sc3e2-deck.tgz`）应用 6 份工作区补丁（`deckcraft-{renderer,desktop-services,fonts-h5box,brand,one-program,i18n}.patch`）、9 份 vendor 补丁（复用 6 份并新增 `deckcraft-craft-window.patch`（现已合并入 `craft-window-no-gsettings.patch`）、`deckcraft-craft-ui-contract-fonts.patch`、`winit-0.30-no-kwin-blur-0dfcec0e.patch`）与 1 份简中翻译补丁（`deckcraft-i18n-zh-hans.patch`：`deckcraft.tsv` 1,984 条、`common.tsv` 1,568 条，缺 0 条）；下一节 `apps-sc3e4-deck.tgz` 与当前仓库配方在此基础上增至 **7 份工作区补丁**、**10 份 vendor 补丁**与 1 份简中翻译补丁。桌面条目与图标（`tools/toolchain/desktop/deckcraft.{svg,desktop}`、`deckcraft-256.png`）均为自绘，不含上游图标或商标字样；对新编 `deckcraft.wasm` 手跑 `tools/release/check-upstream-icons.py --expect tools/toolchain/desktop/deckcraft-256.png` 核对 18 个上游图标 0 命中并在偏移 `0x220f3c5` 检出 `deckcraft-256.png`（5,250 字节）。“关于”窗口保留上游仓库地址、`NOTICE`、`LICENSE-MIT`、`LICENSE-APACHE`。
- **编法与导入表**：`h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5），`tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/deckcraft.env`（16 个任务、0–15 号核，经 `with-lock.mjs` 排队；Wayland 与 GLES 静态库前缀同树重出），完整构建 395 秒；`node tools/prepare-wasm.mjs`（不加 `-O`）耗时 11.58 秒、峰值 RSS 986,468 KB（58,546,668 → 42,788,803 字节，插信号检查 61,659 处循环，**未触发 Asyncify**），`gzip -6` 16,685,264 字节、`gzip -9` 16,629,775 字节、`brotli -q 11` 10,950,687 字节。链接后 169 个 `wali.*` 导入；预处理后共 171 个导入（169 个 `wali.*` + 2 个 `h5box.signal_*`），**0 个 `wali.SYS_fork`**。
- **上游 NOTICE 非 MIT/Apache 部件核查（按源码 `include_bytes!` 与 `.wasm` 字节核对）**：
  - **已进入 `deckcraft.wasm`**：
    - **Ubuntu Light**（`UFL-1.0` / `Ubuntu-font-1.0`）：经 `epaint_default_fonts 0.37.0` 与 `craft-ui-contract/src/fonts/defaults.rs` 嵌入（字节已核对命中）。
    - **Hack**（`MIT` + `Bitstream Vera`）、**egui-icons.ttf**（`MIT`，John Slegers）、**Noto Emoji**（`OFL-1.1`，经 `craft::ui::fonts::noto_emoji()` 调入）与 **Inter Regular / SemiBold** 拉丁/希腊/西里尔子集（`OFL-1.1`，`craft-ui-contract/fonts/inter/`）：经 `craft-ui-contract/build.rs` 压缩嵌入 `defaults.rs`。`OFL-1.1` 在 `tools/release/check.sh` 中计作 copyleft，发版时须照 WordCraft v0.7.0 补齐 `OFL-1.1` 全文，并附 `UFL-1.0` 与 `Bitstream Vera` 许可文本。
    - **Lucide 1.56.0**（`ISC`，`440a1e1dfb1e712505308da46bead3c28b1f1398`）与 **24 个衍生自 Feather 的图标**（`MIT`，Cole Bemis）：嵌入于 `crates/engine/src/icon_data.rs`（字节已核对命中）；另随 `craft-ui-contract` 带四套界面图标集：**Lucide 1.63.0**（**ISC**，Feather 衍生 **MIT**）、**Phosphor Icons v2.0.8**（**MIT**，含套件自绘补缺 `MIT OR Apache-2.0`）、**IBM Carbon Icons v11.119.0**（`@carbon/icons` 11.91.0，**Apache-2.0**）与 **Tabler Icons v3.50.0**（**MIT**），四套许可全文均来自 `storytold/craft-libs` 仓库 `crates/ui-contract/icons/{lucide,phosphor,carbon,tabler}/LICENSE`（出处表见同目录 `ATTRIBUTION.md`），发版时须随 `LICENSES/` 附齐。
    - **Compact ICC Profiles**（`CC0-1.0`，Clinton Ingram）：随 `craft-libs` 内建的 **Krilla 0.8.2**（`MIT OR Apache-2.0`）嵌入 4 份 ICC 配置文件（`sRGB-v4.icc`、`sRGB-v2-magic.icc`、`sGrey-v4.icc`、`sGrey-v2-magic.icc`，字节均已核对命中）。
    - **从 FilmCraft 移植的解码器**：`craft-video`（H.264/HEVC/VP9/AV1）、`craft-audio`（Opus）与 `craft-media` 解复用器（均同属上游 `MIT OR Apache-2.0`），已编入 `deckcraft.wasm`。
  - **未进入 `deckcraft.wasm`**：`craft-fonts` 完整字库（未设 `CRAFT_FONTS_DIR`，构建日志确认 `building without craft-fonts`）；`emoji-icon-font.ttf`（DeckCraft 未调用 `defaults.rs::emoji_icon_font()`，LTO 已剥离）。
- **MPL-2.0 依赖与发版源码附件要求**：因保留上游 `deckcraft-media`，静态链接了未修改的 **`symphonia 0.5.5` 全族 16 个 crate（`MPL-2.0`）**：`symphonia`、`symphonia-bundle-flac`、`symphonia-bundle-mp3`、`symphonia-codec-aac`、`symphonia-codec-adpcm`、`symphonia-codec-alac`、`symphonia-codec-pcm`、`symphonia-codec-vorbis`、`symphonia-core`、`symphonia-format-caf`、`symphonia-format-isomp4`、`symphonia-format-mkv`、`symphonia-format-ogg`、`symphonia-format-riff`、`symphonia-metadata`、`symphonia-utils-xiph`。发版更新 `tools/release/`（本分支未改）时，必须在许可与源码附件中提供 **`MPL-2.0` 全文**以及**上述 16 个 crate 的完整源码**（不可略去），并在 `components.tsv` 与 `check.sh` 中补登 `deckcraft` 及其 `check-upstream-icons.py` 核对。
- **WALI 目标实际特性下的 `cargo metadata` 许可汇总**（`wasm32-wali-linux-musl`，普通目标依赖共 **456** 个 crate，不含 `wgpu`、`aws-lc-rs`、`cpal`、`craft-update`、`webbrowser`、`fontconfig`、`freetype`、`alsa`；**静态链接的 GPL / LGPL / AGPL 单一许可 crate 为 0 个**）：
  - MIT / Apache 族（372 个）：`MIT OR Apache-2.0`（235）、`MIT`（67）、`Apache-2.0 OR MIT`（41）、`Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT`（11）、`MIT/Apache-2.0`（9）、`Apache-2.0`（7）、`Apache-2.0 AND MIT`（1）、`Apache-2.0/MIT`（1）；
  - Unicode 族（31 个）：`Unicode-3.0`（30，ICU4X 一族）、`(MIT OR Apache-2.0) AND Unicode-3.0`（1：`unicode-ident`）；
  - MPL-2.0（16 个）：上述 `symphonia 0.5.5` 全族 16 个 crate；
  - 其他宽松/复合许可（35 个）：`MIT OR Apache-2.0 OR Zlib`（6）、`BSD-3-Clause`（5）、`ISC`（3：`libloading`、`rustls-webpki`、`untrusted`）、`Unlicense OR MIT`（3：`aho-corasick`、`byteorder-lite`、`memchr`）、`BSD-2-Clause OR Apache-2.0 OR MIT`（2：`zerocopy`、`zerocopy-derive`）、`BSD-3-Clause OR Apache-2.0`（2：`moxcms`、`pxfm`）、`MIT OR Zlib OR Apache-2.0`（2：`miniz_oxide` 0.8.9/0.9.1）、`Zlib`（2：`foldhash` 0.1.5/0.2.0）、`Zlib OR Apache-2.0 OR MIT`（2：`bytemuck`、`bytemuck_derive`），以及各 1 个的 `(Apache-2.0 OR MIT) AND BSD-3-Clause`（`encoding_rs`）、`0BSD OR MIT OR Apache-2.0`（`adler2`）、`Apache-2.0 AND ISC`（`ring`）、`Apache-2.0 OR BSL-1.0`（`ryu`）、`Apache-2.0 OR ISC OR MIT`（`rustls`）、`BSD-2-Clause`（`arrayref`）、`BSD-3-Clause/MIT`（`brotli-decompressor`）、`CDLA-Permissive-2.0`（`webpki-roots`）；
  - 例外与双许可项（2 个）：`(MIT OR Apache-2.0) AND OFL-1.1 AND Ubuntu-font-1.0`（1：`epaint_default_fonts 0.37.0`，含上述内嵌字体许可）；`Apache-2.0 OR GPL-2.0-only`（1：`self_cell 1.3.0`，双许可，按 `Apache-2.0` 采用）。静态链接的 C 库另有 `libdbus 1.14.10`（`AFL-2.1`）。
- **验证**：在 `w10/apps-sc3e2-deck.tgz` 上运行类型检查、全量单元、相关集成与两浏览器端到端均全部通过：`typecheck` 0 错误、`test:unit` 1,364/0/1（279 组，含 `desktop`、`regress`、`regress-docker`、`wall-clock`）、集成 `deckcraft` / `desktop` / `rootfs` 46/0/0；工作站 `h5box-playwright:1.63-all` 上运行 `99-display-deckcraft.mjs` 与 `99-display-gridcraft.mjs`（含 `office-chooser.mjs`、窗口 `decorated`、首帧 `app.language.current === 'zh-hans'`、动态画布坐标逐键状态等待与静止 1 s 稳定检查）：Chromium 153.0.8010.12 **13/0/33 通过**（DeckCraft 选择框回退 604 / 232 / 257 ms）、Firefox 155.0 **13/0/33 通过**（回退 621 / 284 / 229 ms）；重测首帧与内存见 [toolchain-rust.md#deckcraft](toolchain-rust.md#deckcraft)（两家静止 10 秒均为 0 换帧、0 ms CPU；英文界面起始页比简中低约 8.2 MiB，简中 20 页 `.pptx` 分别降到 69.73 / 70.73 MiB）。整套门槛回归待合入阶段执行。
- **工作站回归**（`regress.sh`，`H5BOX_APPS=../w10/apps-sc3e2-deck.tgz`，按改动的计划：单元 4 个文件、集成 110 个、两个浏览器全部步骤；结果 `w11-regress/results/deck-64b1748-1206-094341/`）：
  只败已知的 `99-display-pywebview`（[testing.md](testing.md) 门槛表 `64b1748` 一行）。

### 候选包 `apps-sc3f2-pdf.tgz`：加入 PDF 程序 PdfCraft 0.23.2（已随 v0.9.0 发出）

工作站 `w10/apps-sc3f2-pdf.tgz`（200,407,214 字节，sha256 `829ff3ad66e8247504c0c48159085124bb385e2b74ceeda4238ea73895696c82`，148 个文件，`.files.txt` 与 `.sha256` 在旁边；取代此前二轮复审前的 `apps-sc3f-pdf.tgz` 与未合并 DeckCraft 的初版 `apps-sc3c2-pdf.tgz`）= `w10/apps-sc3e2-deck.tgz`（177,477,306 字节，145 个文件）新增下表 3 个文件，其余 145 个文件逐字节相同，整包增加 22,929,908 字节（+12.92%）。打法照 `apps-sc3e2-deck.tgz`：先用 `tar -xzpf` 解开 `w10/apps-sc3e2-deck.tgz`，以 `tar --sort=name --mtime=@0 -cf - . | gzip -n -6` 重打并逐字节复现底包（sha256 `c06f23d47b11a76368acf3a621ba070065b921aa2459d835aeba11599eef1fe3`），再以 `0644` 放入这 3 个文件并连打两次 `cmp` 逐字节一致；`diff -u apps-sc3e2-deck.files.txt apps-sc3f2-pdf.files.txt` 仅多出下表 3 行，`diff -u apps-sc3f-pdf.files.txt apps-sc3f2-pdf.files.txt` 仅 `pdfcraft.wasm` 不同；新增文本文件 `pdfcraft.desktop`、`pdfcraft.svg` 扫描 0 个 CR。

| 新增文件 | 字节 | `gzip -n -9`（字节） | sha256 |
| --- | ---: | ---: | --- |
| `pdfcraft.wasm` | 59,420,103 | 22,843,337 | `e7446db32d9ca2d2440217667bd5d507246b52c89f32d5c8ea71148ec70357bd` |
| `pdfcraft.desktop` | 447 | 352 | `9d2eec1ea94202d00b21da1f72630f99a77a97b6f7918683fba8a75ec8a4618e` |
| `pdfcraft.svg` | 1,049 | 470 | `9d6eaaf2bcee34835685ba0f58c25f84efdc60dd23601bbe6c44143f9f890752` |

- **来源与钉定提交**：上游仓库 `https://github.com/storytold/pdfcraft`，配方 `tools/toolchain/rust/craft/pdfcraft.env` 钉住 `v0.23.2`（提交 `1955e5635f37405e001a086eb00f06762d3296a7`，`MIT OR Apache-2.0`）。配套 `craft-i18n.rev` 钉住 `866aff71dd63d8369eb100b9c432b5af1400c22a`；`Cargo.lock` 内的 WALI 目标 git 钉（全长哈希）：
  - `storytold/craft-libs`：`9888a585552d872ec94734daf064f96a0a25c41e`（主工作区）与 `8945bdb09b36245a1d442438ce8876377ef430d0`（`vectorcraft` 传递钉定）
  - `storytold/egui`：`f5025284445ea19c35f746d96fc0b75468b3f560`
  - `storytold/winit`：`0dfcec0eb62fda5904137a63a6dd0c3d83295f45`
  - `storytold/vectorcraft`：`6b3a6b8788ebcb420d69449199cbdf323888d27e`
  - `storytold/winprint.rs`：`64e7afd4d1483512385012c340ecaaaf0f3beb7f`（经 `pdfcraft-winprint-dedup.patch` 去重）
- **补丁与品牌**：应用 1 份取依赖前补丁（`pdfcraft-winprint-dedup.patch`）、1 份简中翻译补丁（`pdfcraft-i18n-zh-hans.patch`：4,862 条、0 缺失）、9 份工作区补丁（`pdfcraft-{renderer,desktop-services,fonts-h5box,no-ocr,no-boa,rsa-sign,brand,one-program,box-frame}.patch`）、11 份通用 vendor 补丁（原有 9 份 `wordcraft-craft-dialogs`（现名 `craft-dialogs-no-zenity-probe`）、`rfd-0.17-no-zenity`、`zbus-5.19-no-spawn`、`craft-theme-default-name`、`wordcraft-craft-ui-shell`（现名 `craft-ui-shell-no-wgpu-x11`）、`wordcraft-craft-print`、`wordcraft-craft-ui-contract`、`wordcraft-craft-dialog-focus`、`wordcraft-craft-window`，加 2 份通用 WALI 门户补丁 `rfd-0.17-wali-portal`、`craft-dialogs-wali-portal`）、6 份 PdfCraft 专用 vendor 补丁（`pdfcraft-craft-ui-contract-cjk`、`pdfcraft-craft-pkcs7`、`pdfcraft-craft-font-{store,manager,catalog}`、`pdfcraft-rustix-1.1-statx`），以及 `patch-craft-platform.sh` 按 `winit@0dfcec0e` 自动选用的 `winit-0.30-no-kwin-blur-0dfcec0e.patch`（全量以 `--fuzz=0` 验证）。桌面条目与图标（`tools/toolchain/desktop/pdfcraft.{svg,desktop}`、`pdfcraft-256.png`）均为本项目自绘/编写（Apache-2.0），`CRAFT_STAGE_FILES` 替换上游 3 处嵌入图标路径；对新编 `pdfcraft.wasm` 运行 `tools/release/check-upstream-icons.py --expect tools/toolchain/desktop/pdfcraft-256.png` 核对 21 个上游图标文件 0 命中并在偏移 `0x2bd5524` 检出 `pdfcraft-256.png`（6,258 字节）。“关于”窗口保留上游仓库地址、`NOTICE`、`LICENSE-MIT`、`LICENSE-APACHE`。
- **编法、裁剪与导入表**：`h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5，`HOST_CC=/opt/llvm/bin/clang`、`HOST_CXX=/opt/llvm/bin/clang++`），`tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/pdfcraft.env`（16 个任务、0–15 号核，经 `with-lock.mjs` 排队；Wayland 与 GLES 静态库前缀同树重出），`opt-level=z`、`lto=fat`、`codegen-units=1`、`CRAFT_FONTCONFIG=0`。默认关闭文字识别（`ocrs`/`rten`）与表单脚本（`boa_engine` 一族 6 个 crate 已全部移出构建与依赖清单；表单只能静态填写，引擎走上游关闭 JS 路径并隐藏首选项，AcroForm 含自定义 Keystroke/Format 脚本的字段保持 `/V` 与 `/AP /N`，XFA 初始化脚本不跑且编辑不回写 `datasets`），在 `pdfcraft-sign` 接入纯 Rust `rsa`（`0.10.0-rc.18`）盒内 RSA 2048/3072/4096 建密钥与签名验签（私钥 DER 编码缓冲以 `Zeroizing` 包裹，`craft-pkcs7` 仅切 cfg、保留单元 `Inner::Rsa`），并在 WALI 上按门户回复码无墙钟区分 `Response(2)` 回退与 `Response(1)` 取消且跳过无用的 `zxdg_exporter_v2` 往返。`node tools/prepare-wasm.mjs`（不加 `-O`）耗时 14.8 秒（78,085,433 → 59,420,103 字节，插信号检查 83,586 处循环，**未触发 Asyncify**），GNU `gzip -n -6` 22,927,284 字节、GNU `gzip -n -9` 22,843,337 字节、`brotli -q 11` 15,188,794 字节。链接后 172 个 `wali.*` 导入；预处理后共 174 个导入（172 个 `wali.*` + 2 个 `h5box.signal_*`），**0 个 `wali.SYS_fork`/`SYS_vfork`/`SYS_clone`**（全部 38 项进程/线程/信号类导入清单见 [toolchain-rust.md#pdfcraft](toolchain-rust.md#pdfcraft)）。
- **随产物带入的非 MIT/Apache 部件核查（按源码 `include_bytes!` 与 `pdfcraft.wasm` 字节逐项核对）**：
  - **已进入 `pdfcraft.wasm`（全部字节命中）**：
    - **Inter**（`assets/fonts/Inter-{Regular,Medium,SemiBold}.ttf` 与 `craft-ui-contract/fonts/inter/Inter-SemiBold.ttf`）：**SIL OFL-1.1**，许可全文来自上游源码 `assets/fonts/OFL-Inter.txt`。
    - **JetBrains Mono**（`assets/fonts/JetBrainsMono-Regular.ttf`）：**SIL OFL-1.1**，许可全文来自上游源码 `assets/fonts/OFL-JetBrainsMono.txt`。
    - **Dancing Script**（`assets/fonts/DancingScript.ttf`，保留字体名 `"Dancing Script"`）：**SIL OFL-1.1**，许可全文来自上游源码 `assets/fonts/OFL-DancingScript.txt`。
    - **`epaint_default_fonts 0.37.0`**（来自 `storytold/egui@f5025284`）：**Ubuntu Light**（`Ubuntu-Light.ttf`，**UFL-1.0 / Ubuntu-font-1.0**，全文来自 `licenses/egui-UFL.txt` 与 crate 内 `fonts/UFL.txt`）、**Hack**（`Hack-Regular.ttf`，**MIT + Bitstream Vera**，全文来自 `licenses/egui-Hack-Regular.txt`）、**Noto Emoji**（`NotoEmoji-Regular.ttf`，**SIL OFL-1.1**，全文来自 `licenses/egui-OFL.txt`）、**egui-icons.ttf**（**MIT**，全文来自 crate 内 `fonts/egui-icons.txt`）与 **emoji-icon-font.ttf**（**MIT**，John Slegers，全文来自 `licenses/egui-emoji-icon-font-mit-license.txt`）。
    - **Foxit 标准 14 替代字体**（`hayro-interpret 0.7.0/assets/Foxit*.pfb`，14 个文件全部字节命中）：**BSD-3-Clause**，全文来自上游源码 `licenses/pdf-backend/hayro-interpret/assets/LICENSE_FOXIT`（亦在 `hayro-interpret` crate 内）。
    - **Adobe CMap 资源**（`hayro-cmap 0.1.0/assets/cmaps.brotli`，250,740 B 字节命中）：**BSD-3-Clause**，全文来自上游源码 `licenses/CMap-LICENSE.txt` 与 `licenses/pdf-backend/hayro-cmap/LICENSE.txt`。
    - **PdfCraft 自身 Lucide / Feather 图标**（`assets/icons/*.svg` 共 91 个 SVG 全部命中，其中 90 个为 Lucide/Feather）：**ISC**（Lucide）与 **MIT**（Feather 衍生，Cole Bemis），全文来自上游源码 `assets/icons/LICENSE-lucide.txt`。
    - **`craft-ui-contract` 四套界面图标集**（逐字节扫描 `pdfcraft.wasm` 确认全部 4 套 721 个 SVG / 314,090 B 均 100% 编入产物；其余三款办公程序带的是各自钉住的 `craft-ui-contract` 版本里的同一批图标集，版本与许可相同，只有“文档”核过个数，见上文各自小节）：
      - **Lucide 1.63.0**（`lucide-icons/lucide@2ca268e7`，168/168 个 SVG、68,915 B）：**ISC**（其中 Feather 衍生图标为 **MIT**，Copyright (c) 2013-present Cole Bemis），许可全文来自 `storytold/craft-libs`：`crates/ui-contract/icons/lucide/LICENSE`。
      - **Phosphor Icons v2.0.8**（`@phosphor-icons/core` 2.0.8，`phosphor-icons/core@d42782b2`，256/256 个 SVG、104,960 B）：**MIT**（Copyright (c) 2023 Phosphor Icons；目录内套件自绘补缺字形同随 `craft-libs` 为 `MIT OR Apache-2.0`，部分基于 Lucide 的字形同遵 ISC），许可全文来自 `storytold/craft-libs`：`crates/ui-contract/icons/phosphor/LICENSE`。
      - **IBM Carbon Icons v11.119.0**（`@carbon/icons` 11.91.0，`carbon-design-system/carbon@571cd549`，136/136 个 SVG、60,279 B）：**Apache-2.0**，许可全文来自 `storytold/craft-libs`：`crates/ui-contract/icons/carbon/LICENSE`（取自 `carbon-design-system/carbon` 根目录 `LICENSE`）。
      - **Tabler Icons v3.50.0**（`@tabler/icons` 3.50.0，`tabler/tabler-icons@6904efd2`，161/161 个 SVG、79,936 B）：**MIT**（Copyright (c) 2020-2026 Paweł Kuna），许可全文来自 `storytold/craft-libs`：`crates/ui-contract/icons/tabler/LICENSE`。
      - 四套版本与逐项归属记录见 `storytold/craft-libs`：`crates/ui-contract/icons/ATTRIBUTION.md`。
    - **手绘荧光笔图标**（`assets/icons/freehand-highlighter.svg`）：**CC0-1.0**，全文来自上游源码 `assets/icons/LICENSE-freehand-highlighter.txt`。
    - **ICC 色彩配置文件**：`hayro-interpret 0.7.0/assets/CGATS001Compat-v2-micro.icc`（8,464 B 字节命中，Clinton Ingram，**CC0-1.0**，全文来自 `licenses/pdf-backend/hayro-interpret/assets/CGATS_LICENSE.txt`）；另有 `craft-cms 0.1.0/profiles/{craft-coated-fogra39.icc, photocraft-coated-cmyk.icc}`（属 `storytold/craft-libs`，`MIT OR Apache-2.0`，均字节命中）。
    - **ICU4X 分词与 Unicode 数据**（`icu_segmenter_data 2.3.0` 等 32 个 `Unicode-3.0` crate）：**Unicode-3.0**，全文来自上游源码 `licenses/ICU4X-LICENSE.txt` 及各 crate 的 `LICENSE`。
    - **libdbus 1.14.10**（静态 C 库，经 `build-dbus.sh` 链入，字节核对 `dbus_bus_get` / `libdbus` 命中）：双许可 `AFL-2.1 OR GPL-2.0-or-later`，按 **AFL-2.1** 采用（全文随既有 `LICENSES/dbus/`）。
  - **未进入 `pdfcraft.wasm`（已字节核对 0 命中）**：`craft-fonts` 中日泰字库（`BIZUDPGothic`、`ShipporiMincho`、`NotoSansThai` 等，未设 `CRAFT_FONTS_DIR`）；`craft-ui-contract/fonts/inter/Inter-Regular.ttf`（仅 SemiBold 命中，常规体走 app 自带 `assets/fonts/Inter-Regular.ttf`）；`krilla` 的 `sRGB-v4`/`sRGB-v2`/`sGrey` ICC；上游全部应用图标与文档图标（`pdfcraft-document.{svg,ico}` 等 21 个文件 0 命中）；`boa_*`、`ocrs`/`rten`、`aws-lc-rs`/`aws-lc-sys`、`ring`、`wgpu`、`fontconfig`、`freetype`、`ureq`、`rustls`。
- **WALI 目标实际特性下的 `cargo metadata` / `crates.txt` 许可汇总**（`wasm32-wali-linux-musl`，普通目标依赖共 **523** 个 crate；**静态链接的 GPL / LGPL / AGPL / MPL-2.0 单一许可 crate 均为 0 个**）：
  - MIT / Apache 族（443 个）：`MIT OR Apache-2.0`（278）、`Apache-2.0 OR MIT`（77）、`MIT`（63）、`MIT/Apache-2.0`（12）、`Apache-2.0`（7）、`Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT`（4）、`Apache-2.0 AND MIT`（1）、`Apache-2.0/MIT`（1）；
  - Unicode 族（33 个）：`Unicode-3.0`（32，ICU4X / `zerovec` / `yoke` / `litemap` / `tinystr` / `fixed_decimal` 等）、`(MIT OR Apache-2.0) AND Unicode-3.0`（1：`unicode-ident 1.0.26`）；
  - 其他宽松/复合许可（45 个）：`BSD-3-Clause`（13）、`MIT OR Apache-2.0 OR Zlib`（8）、`Unlicense OR MIT`（3：`aho-corasick`、`byteorder-lite`、`memchr`）、`Zlib OR Apache-2.0 OR MIT`（3）、`Zlib`（3：`foldhash` 0.1.5/0.2.0、`zlib-rs 0.6.8`）、`BSD-3-Clause OR Apache-2.0`（3：`moxcms`、`pic-scale`、`pxfm`）、`BSD-3-Clause/MIT`（2：`brotli-decompressor` 5.0.3/6.3.2）、`MIT OR Zlib OR Apache-2.0`（2）、`BSD-2-Clause OR Apache-2.0 OR MIT`（2：`zerocopy`、`zerocopy-derive`），以及各 1 个的 `0BSD OR MIT OR Apache-2.0`（`adler2`）、`BSD-2-Clause`（`arrayref`）、`BSD-3-Clause AND MIT`（`brotli 8.0.4`）、`(Apache-2.0 OR MIT) AND BSD-3-Clause`（`encoding_rs`）、`(MIT OR Apache-2.0) AND IJG`（`jpeg-encoder 0.6.1`）、`ISC`（`libloading 0.8.9`）；
  - 例外与双许可项（2 个）：`(MIT OR Apache-2.0) AND OFL-1.1 AND Ubuntu-font-1.0`（1：`epaint_default_fonts 0.37.0`）；`Apache-2.0 OR GPL-2.0-only`（1：`self_cell 1.3.0`，双许可，按 `Apache-2.0` 采用）。静态链接的 C 库另有 `libdbus 1.14.10`（`AFL-2.1`）。
- **发版与 `tools/release/check.sh` 要求**（本分支不改 `tools/release/`）：`tools/release/check.sh`（第 324 行 `copyleft='GPL|MPL|OFL|EPL-|CDDL|EUPL'`）将 **OFL** 计作 copyleft，且 `tools/release/lib.sh` 的 `spdx()` 宽松许可白名单不含 `OFL-1.1` 与 `Ubuntu-font-1.0`。因此发版更新 `tools/release/` 时，**必须**：① 在 `LICENSES/pdfcraft/` 中随附全部内嵌 OFL-1.1 字体全文（`OFL-Inter.txt`、`OFL-JetBrainsMono.txt`、`OFL-DancingScript.txt`、`egui-OFL.txt`）以及 `UFL-1.0`（`egui-UFL.txt`）、`Hack`（`egui-Hack-Regular.txt`）、`emoji-icon-font`（MIT）、`LICENSE_FOXIT`、`CMap-LICENSE.txt`、`LICENSE-lucide.txt`、`LICENSE-freehand-highlighter.txt`、`CGATS_LICENSE.txt`、`ICU4X-LICENSE.txt` 以及 `storytold/craft-libs` 中 `crates/ui-contract/icons/{lucide,phosphor,carbon,tabler}/LICENSE` 原文（文档/表格/演示的发版许可清单亦须一并附齐这四份图标集许可原文）；② **不得**将 `pdfcraft` 列入 `components.tsv` 的 `omit upstream` 或 `omit crates`（`pdfcraft` 含 OFL-1.1 组件且 `epaint_default_fonts` 含 `OFL-1.1` 与 `Ubuntu-font-1.0`，对应上游源码与字体原文须随源码附件保留）；③ 在 `components.tsv` 与 `check.sh` 中补登 `pdfcraft` 及其 `check-upstream-icons.py --expect tools/toolchain/desktop/pdfcraft-256.png` 核对（发版清单中不含 Boa 一族与 OCR 组件）。
- **验证与工作站回归**：
  - 单元与定向集成（新包 `w10/apps-sc3f2-pdf.tgz`）：`pdfcraft.test.ts` 4/4 通过（含自定义 Keystroke/Format 脚本表单与盒内 RSA 2048 建密钥/签名/读回验签 + Node `crypto` OpenSSL 独立 CMS 验签），`desktop` + `regress` 83/83 通过；端到端 `99-display-pdfcraft.mjs` 在 Chromium 153（10/0/33，回退 471 / 244 / 227 ms）与 Firefox 155（10/0/33，回退 533 / 232 / 229 ms）均全过（含首选项子视口正/负对照隐藏 JS 与打开/另存为门户 `Response(2)`/`Response(1)` 区分）；4 并发 Chromium + 16 核满载压测 `officeChooser` **12/12** 零超时通过。
  - 工作站完整回归（`regress.sh`，`H5BOX_APPS=../w10/apps-sc3f2-pdf.tgz`，计划 `--since win/main`，总耗时 683 秒，结果目录 `w11-regress/results/w78-pdfcraft-3-935bee48-1206-213557`）：`typecheck` 1/0/0（1.3 s）、`unit` 109/0/0（7.3 s）、`integration` 1,626/0/3（1 组跳过，482 s）、`e2e:firefox` 488/0/60（3 片，419 s，PdfCraft 7/7 全过，回退 951 / 698 / 424 ms）、`e2e-noapps:chromium` 3/0/27（1.2 s）、`e2e:chromium` 547/2/3（2 片，600 s，PdfCraft 7/7 及所有办公程序全过，回退 785 / 547 / 447 ms；2 败均为 [testing.md](testing.md) 已记基线/偶发：`99-display-pywebview.mjs` cross-site frame mode `window closed: timed out` 与 `c31e25a7` 记入清单的 `99-display-browser.mjs` `browser app (frame)` `EOPNOTSUPP: window 1 is the browser`，单跑该步骤文件时 `browser app (frame)` 4,102 ms 通过）。

### 候选包 `apps-sc3e4-deck.tgz`：演示性能优化、放映修复与 GLES 背压（已随 v0.9.0 发出）

工作站 `w10/apps-sc3e4-deck.tgz`（177,018,325 字节，sha256 `da2b8544caea79b2bdf2634f8f5403065a4d0fa2e57498c448ae160482ede0f0`，145 个文件，`.files.txt` 与 `.sha256` 在旁边；没有单独作默认包，合入时与“PDF”合成 `apps-sc3g-deck-pdf.tgz`，见下一节）= `w10/apps-sc3e2-deck.tgz`（177,477,306 字节，145 个文件）仅替换下表 1 个文件，其余 144 个文件逐字节相同，整包减少 458,981 字节（−0.26%）。打法同上：先解开 `w10/apps-sc3e2-deck.tgz` 并以 `LC_ALL=C tar --sort=name --mtime=@0 -cf - . | gzip -n -6` 逐字节复现底包（sha256 `c06f23d47b11a76368acf3a621ba070065b921aa2459d835aeba11599eef1fe3`），再仅替换 `deckcraft.wasm`（权限 `644`）连打两次 `cmp` 逐字节一致。

| 换下的文件 | 字节（之前 → 之后） | `gzip -n -9`（之前 → 之后） | `brotli -q 11`（之前 → 之后） | sha256（之前 → 之后） |
| --- | ---: | ---: | ---: | --- |
| `deckcraft.wasm` | 42,788,803 → 40,670,936 | 16,629,775 → 16,173,930 | 10,950,687 → 10,742,665 | `ccf9afda…` → `361231f3be3fee6a4cb0685f52721cd01e8c2abc0972e674673cd8ade4537de1` |

- **补丁与编法**：同一上游钉定提交（slidecraft `078493b2`），在 `h5box-toolchain-rust:sc3`（16 核，0–15 号核，经 `with-lock.mjs` 排队）上重编，共应用 **7 份工作区补丁**（在 `sc3e2` 的 6 份之上新增 `deckcraft-perf.patch`）、**10 份 vendor 补丁**（`CRAFT_VENDOR_PATCHES` 9 份，新增 `deckcraft-craft-host-pool.patch`，另加 `patch-craft-platform.sh` 应用的 `winit-0.30-no-kwin-blur-0dfcec0e.patch`）与 1 份简中翻译补丁（`deckcraft-i18n-zh-hans.patch`）；均以 `patch --fuzz=0` 验证干净应用。启用 `-C target-feature=+simd128`（需 Chrome 91、Firefox 89、Safari 16.4）、`CRAFT_SKIP_BROWSER_CFG` 关闭 `vello_cpu/multithreading`、`vello_cpu`/`vello_common`/`fearless_simd` `opt-level=3`，并链接修复后的 `tools/toolchain/gles/{ring.c,egl.c}` 换帧背压。全量构建 414 秒；普通目标依赖降至 **454** 个 crate（剥离 `rayon`/`rayon-core`，静态链接的 GPL / LGPL / AGPL 单一许可 crate 仍为 0 个）；`prepare-wasm.mjs`（不加 `-O`）耗时 13.86 秒、峰值 RSS 1,032,924 KB（56,456,967 → 40,670,936 字节，插信号检查 55,132 处循环，**未触发 Asyncify**），171 个导入（169 `wali.*` + 2 `h5box.signal_*`），**0 个 `wali.SYS_fork`**；`check-upstream-icons.py` 核对 18 个上游图标 0 命中并在偏移 `0x200b2a9` 检出 `deckcraft-256.png`（5,250 字节）。
- **工作站回归**（`regress.sh`，`H5BOX_APPS=../w10/apps-sc3e4-deck.tgz`，基于 `c2aa3cf7` 与 `--since win/main` 计划：`typecheck`、`unit` 6 文件、`integration` 2 文件含 `gles-ring.test.ts`、`e2e:chromium` 46 步文件、`e2e:firefox` 46 步文件、`e2e-noapps:chromium`；结果 `w11-regress/results/w80-deck-perf2-1206-221237/`）：`typecheck` 1/0、`unit` 122/0、`integration` 6/0、`e2e:firefox` 242/0/92、`e2e-noapps:chromium` 3/0/27 全过；`e2e:chromium` 300/1/35，仅败已知的 `99-display-pywebview.mjs`（`cross-site frame mode`，见 [testing.md](testing.md)）；WebKit 26.6 仅记录跑 `99-display-deckcraft.mjs`（4/0/33 通过）。
- **发版时**：`components.tsv` 里 `deckcraft` 一行的提交指向合入本分支后的提交；既有其他 GL 程序（WordCraft、GridCraft、PdfCraft 等）待后续重编以带上 GLES 换帧背压修复。

### 候选包 `apps-sc3g-deck-pdf.tgz`：“演示”返工与“PDF”合成一个包（已随 v0.9.0 发出）

工作站 `w10/apps-sc3g-deck-pdf.tgz`（199,942,235 字节，sha256 `c413a09d5abef8a274b9ee50c09231003304b0d16f6da74bb9bcc81d4071e8e2`，148 个文件，`.files.txt` 与 `.sha256` 在旁边；“演示”返工合入后作为工作站回归与预览站默认程序包，取代 `apps-sc3f2-pdf.tgz`）= `w10/apps-sc3f2-pdf.tgz`（200,407,214 字节，148 个文件）只把 `deckcraft.wasm` 换成 `apps-sc3e4-deck.tgz` 里的那份（上一节表中“之后”一列：40,670,936 字节，sha256 `361231f3…`），其余 147 个文件逐字节相同，整包减少 464,979 字节（−0.23%）。打法：先核对两个底包的 `.sha256`，解开 `apps-sc3f2-pdf.tgz` 并以 `LC_ALL=C tar --sort=name --mtime=@0 -cf - . | gzip -n -6` 逐字节复现它，换入 `deckcraft.wasm`（保持原权限）后连打两次 `cmp` 逐字节一致；`.files.txt` 与 `apps-sc3f2-pdf` 比只差 `deckcraft.wasm` 一行，与 `apps-sc3e4-deck` 比只差“PDF”的 3 个文件。许可与发版要求照上面两节，不另增减。
- **工作站回归**：合入门槛 `office-1c3c3ae`（[testing.md](testing.md) 门槛表 `389b60b` 一行）。

## v0.9.0 之后、未发

### 候选包 `apps-sc3i5-modeling.tgz`：加入三维建模（`modeling`，基于 SolidCraft 0.57.0；取代前序 `apps-sc3i` / `apps-sc3i2` / `apps-sc3i3` / `apps-sc3i4-modeling.tgz`）

工作站 `w10/apps-sc3i5-modeling.tgz`（246,976,183 字节，sha256 `44c918ae58bf54820a9543269bdc8a69eb221461e6fceef4849b5c173491cb3f`，151 个文件，`.files.txt` 与 `.sha256` 在旁边；前序候选包 `w10/apps-sc3i-modeling.tgz`、`apps-sc3i2-modeling.tgz`、`apps-sc3i3-modeling.tgz`、`apps-sc3i4-modeling.tgz` 均原封留存未覆盖）建在主干文件拖放更新后的基准包 `w10/apps-sc3l-dnd.tgz`（148 个文件，相对 `apps-sc3g-deck-pdf.tgz` 仅更新带拖放补丁的 `pdfcraft.wasm`）之上，仅新增“三维建模”的 3 个文件（`tar --sort=name --mtime='UTC 2020-01-01' --owner=0 --group=0 --numeric-owner -cf - . | gzip -n -6` 连打两遍逐字节一致，其余 148 个文件逐字节相同）；加入三维建模后 `demo/desktop.h5img` 为 `181,068,715 B`（172.68 MiB，较 `apps-sc3g-deck-pdf.tgz` 基线 `133,543,083 B` 净增 `+47,525,632 B` / `+45.32 MiB`，其中含 `pdfcraft.wasm` 差值 `+2,936 B`）：

| 文件 | 大小（字节） | GNU `gzip -9` | SHA-256 |
| --- | ---: | ---: | --- |
| `modeling.wasm` | 133,629,847 | 46,842,862 | `187c1cbaf072b2032a030a36bcd4f94d25aca862413d20ef43839ebe6ee30ca8` |
| `modeling.desktop` | 580 | 403 | `9950b5958ca62fce22520bd459dcbdf778cb3c4b77ef33d18326712d0d41f708` |
| `modeling.svg` | 1,717 | 665 | `47b84c4ab5ed1ebe0d6a3e3e96e34c592837b6190f018d58f6bcbe9ad0df595d` |

- **上游与编法**：`tangency-labs/solidcraft` `v0.57.0`（全长提交 `7e2995b7b28dc8bde00ff9159c191839a95634f6`，`MIT OR Apache-2.0`，不开 `backend-occt`），配方 `tools/toolchain/rust/craft/modeling.env`（使用主干共用 `tools/toolchain/rust/build-craft.sh`），在未重建的既有 `h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5、`clang 23.1.4`；`libwebgpu.a` 在空 `wayland-root` 中由 `build-webgpu.sh` 从合入 `e2faeca3` 后的 `tools/toolchain/webgpu/wgpu.c`（sha256 `6fb1b0c0…`）现编，113,390 B，sha256 `d27733b891d39d5f55dd4e9b9bf37646799cd056612795edad2e61ad6db56f60`）中从干净目录执行 `CRAFT_ACTION=prepare` 并以 `--no-default-features --features raytrace-cpu,script`、`opt-level=z`、`lto=fat`、`codegen-units=1`、`+simd128` 与 `webgpu + gles`（经 `h5box-wgpu`）从零全量编译通过。共应用 **1 份取依赖前补丁**（`modeling-h5box-wgpu-dep.patch`）、**7 份工作区补丁**（`modeling-{renderer,trim,brand,one-program,box-frame,portal-fonts,i18n-zh}.patch`，摘要头、`#[path]`/`#[cfg_attr(..., path = "...")]` 及新增 `mod X;` 由 `tests/unit/modeling-patches.test.ts` 校验）与 **3 份 vendor 补丁**（`rfd-0.17-no-zenity.patch`、`rfd-0.17-wali-portal.patch`、`wgpu-hal-30-gles-is-webgl.patch`）。`node tools/prepare-wasm.mjs` 耗时 42.9 秒（168,343,279 含 `name` 节 → 133,629,847 字节，插信号检查 181,629 处循环，**未触发 Asyncify**），共 174 个导入（172 `wali.*` + 2 `h5box.signal_*`），**0 个 `wali.SYS_fork`**。
- **界面图标重画与品牌合规（`LICENSE-BRAND` 处理）**：
  - 上游 `ATTRIBUTION.md` 中归 `LicenseRef-SolidCraft-Brand` 的 497 个界面图标原稿，加上目录中存在但清单未列的 7 个图标（`flat/prefs_pen.svg`、`flat/sort_by.svg`、`model/c_group.svg`、`model/end_plate.svg`、`model/extrude_cut.svg`、`model/jog.svg`、`model/overhang_analysis.svg`），共 **504 个**（`flat` 105、`model` 385、`small` 10、`workspace` 4）全部由本项目独立原创重画（**Apache-2.0**，存放于 `tools/toolchain/rust/craft/modeling-icons/`，构建时由 `CRAFT_STAGE_FILES` 覆盖至上游 `crates/look/icons/design/svg/`），并在 `modeling-brand.patch` 中将 `ATTRIBUTION.md` 原有 497 行许可改为 `Apache-2.0`、补增 7 行 `Apache-2.0`、移除 `crates/look/Cargo.toml` 的品牌许可声明。图标校验仅保留纯 TypeScript 单元测试 `tests/unit/modeling-icons.test.ts`（含半透明仅放行 `flat/style_translucent.svg` 白名单与 `[6, 58]` 安全框）。
  - 第三方商标图标 `flat/discord.svg`、`flat/kofi.svg` 以及上游品牌包 `assets/branding`、`assets/icons/app` 在构建暂存阶段经 `CRAFT_REMOVE_FILES` 整文件删除，代码中绘制的图标与启动页/顶栏标志改为 `modeling.svg` 同款等轴角支架图形。
  - 上游原有 **60 个 `MIT OR Apache-2.0`** 界面图标保留；桌面条目 `tools/toolchain/desktop/modeling.desktop`（不认领 DXF 与旧 `.solidcraft`，含 `model/gltf+json`）与应用图标 `tools/toolchain/desktop/modeling.svg` 均为本项目自有（**Apache-2.0**），“关于”页按许可第 2 条写明“基于 SolidCraft（tangency-labs），MIT OR Apache-2.0”并内置完整第三方许可页（通过 `CRAFT_STAGE_FILES` 暂存由 `craft/gen-modeling-licenses.py` 生成的 `craft/modeling-third-party-licenses.txt` 至 `THIRD-PARTY-LICENSES.txt`，含 299 个外部 crate 逐字许可全文（附 `smartstring 1.0.1` MPL-2.0 §3.2 源码获取说明，指向源码附件 `h5box-apps-<version>-source.tar` 的 `rust/crates/`）、全部 6 份内置字体的版权声明及 OFL-1.1/Hack/MIT 逐字许可全文（含 Adwaita Mono 符号子集与 `egui-icons.ttf`），文末列出静态链接 C 库（`wali-musl`、`compiler-rt`、`libunwind`、`Wayland 1.24.0`、`libxkbcommon 1.13.2`、`libdbus 1.14.10` AFL-2.1、`libEGL`/`libGLESv2`/`libwebgpu`/`h5box-wgpu`）的名称与许可，C 库逐字许可全文随程序包附件 `h5box-apps-<version>.tar.gz` 的 `h5box-apps-<version>/LICENSES/<组件>/` 分发；572,779 B / GNU `gzip -n -9` 57,041 B）。
- **依赖 crate 与随产物带入的非 MIT/Apache 部件核查（352 个目标 crate，逐字节扫描 `modeling.wasm`）**：
  - **0 个单一许可 GPL / LGPL / AGPL crate**；唯一双许可项 `self_cell v1.3.0` 为 `Apache-2.0 OR GPL-2.0-only`（按 `Apache-2.0` 使用）。
  - **1 个 `MPL-2.0+` crate**（来自保留的 `script` / Rhai 1.27）：**`smartstring v1.0.1`**（原样未改；同 DeckCraft 的 `symphonia`，发版源码附件随 vendor 源码一并分发，内置许可页已附 MPL-2.0 全文）；另随 Rhai 带入 **1 个 `CC0-1.0` crate**：`tiny-keccak v2.0.2`（内置许可页已附 CC0-1.0 全文）。
  - 其余非纯 MIT/Apache 宽松依赖 crate：`0BSD`（`adler2`）、`BSD-2-Clause`（`arrayref`、`zerocopy*`）、`BSD-3-Clause`（`encoding_rs`、`moxcms`、`pxfm`、`tiny-skia`、`tiny-skia-path`）、`BSL-1.0`（`ryu`）、`ISC`（`libloading`）、`Unlicense`（`aho-corasick`、`byteorder*`、`memchr`、`same-file`）、`Zlib`（`bytemuck*`、`cursor-icon`、`foldhash`、`glow`、`miniz_oxide`、`raw-window-handle`、`tinyvec`、`xkeysym`、`zlib-rs`）、`Unicode-3.0`（`icu_*`、`litemap`、`potential_utf`、`tinystr`、`unicode-*`、`writeable`、`yoke*`、`zerofrom*`、`zerotrie`、`zerovec*`）。
  - **已进入 `modeling.wasm` 的字体（前 256 字节负载核实）**：
    - **IBM Plex Sans Variable**（`IBMPlexSans-Variable.ttf`，537,244 B）与 **IBM Plex Mono Regular**（`IBMPlexMono-Regular.ttf`，135,580 B）：**SIL OFL-1.1**。
    - **Liberation Sans Regular**（`LiberationSans-Regular.ttf`，410,820 B）：**SIL OFL-1.1**。
    - **Adwaita Mono 工程图符号三字形子集**（`SolidCraftDrawingSymbols.ttf`，5,492 B，U+21A7/U+2334/U+2335）：**SIL OFL-1.1**。
    - **Hack Regular**（`Hack-Regular.ttf`，309,408 B，来自上游 `vendor/egui/crates/epaint_default_fonts`）：**MIT + Bitstream Vera**；**egui-icons.ttf**（3,484 B）：**MIT**。
  - **已剥离、未进入 `modeling.wasm`（前 256 字节负载 0 命中）**：`Ubuntu-Light.ttf`（`UFL-1.0`）、`NotoEmoji-Regular.ttf`、`emoji-icon-font.ttf`、全部内置 CJK/阿拉伯语字体（盒内直读 `fonts-noto-sans-sc.tar.gz` 的 `/usr/share/fonts/noto-sans-sc`）、`bundled-render-library`（`+8.33 MiB` `gzip -9`）、`assets/branding`、`assets/icons/app`、`discord.svg`、`kofi.svg`。
- **回归验证**（`regress.sh`，`H5BOX_APPS=../w10/apps-sc3i5-modeling.tgz`）：
  - **单测全道与四道专题 E2E**（`results/w87-modeling5b-1208-030519/`，113 s，提交 `0950462f`）：`typecheck` 1/0、`unit` 1,437/0/1（含 `modeling-icons.test.ts` 4/0、`modeling-patches.test.ts` 5/0 与 `wall-clock.test.ts` 2/0）、`integration` 18/0（`modeling.test.ts` 2/0 + `desktop.test.ts` 16/0）、`e2e:chromium`（WebGPU 页面 + 同 `ViewportId` 弹出视口关后重开 + 跨源 frame）5/0、`e2e:firefox`（WebGL 2 页面 + 跨源 frame + CPU 光追）5/0、`e2e:webkit`（无 worker WebGL 2 干净退出）4/0、`e2e-noapps:chromium`（缺包跳过）3/0 全过。
  - **整套全量回归 `full`**（`results/w87-modeling5b-1208-031012/`，1,156 s，提交 `0950462f`）：`typecheck` 1/0、`unit` 1,437/0/1、`integration` 1,696/0/3（含 `modeling.test.ts` 2/0、`desktop.test.ts` 16/0、`audio.test.ts` 17/0）、`e2e:firefox` 505/0/66（含 `99-display-modeling.mjs` 2/0 与 `99-display-dnd-apps.mjs` 7/0）全过；`e2e:chromium` 566/1/3（`99-display-modeling.mjs` 2/0、`99-display-dnd-apps.mjs` 7/0 与 `99-display-browser.mjs` 10/0 全过；仅败已知的 `99-display-pywebview.mjs` `cross-site frame mode`，见 [testing.md](testing.md)）；`e2e-noapps:chromium` 254/1/34（`99-display-modeling.mjs` 缺包跳过；仅败已知偶发的 `99-display-browser.mjs` `browser tabs in the title bar (frame)`，见 [testing.md](testing.md) 偶发清单）；`e2e:webkit`（仅记录）445/6/29（`99-display-modeling.mjs` 1/0 通过，6 项失败均为已知项，步骤名与归类见任务报告）。
- **发版时**：本分支未改动 `tools/release/`；正式合入发版时，在 `tools/release/components.tsv` 与 `THIRD-PARTY.md.in` 增补 `modeling` 条目，随**程序包附件 `h5box-apps-<version>.tar.gz` 的 `h5box-apps-<version>/LICENSES/modeling/`** 附上上游 `LICENSE-MIT`、`LICENSE-APACHE`、`NOTICE`、`smartstring` 的 `MPL-2.0`、`tiny-keccak` 的 `CC0-1.0` 及上述 6 份字体的版权声明与 `OFL-1.1`/`Hack`（`MIT + Bitstream Vera`）/`emoji-icon-font`（`MIT`）许可全文，同时按项目已有做法将静态链接 C 库（`wali-musl`、`compiler-rt`/`llvm`、`libunwind`、`wayland`、`libxkbcommon`、`dbus`（`AFL-2.1`）、`webgpu-headers`）的逐字许可文件原样放进**程序包附件对应的 `h5box-apps-<version>/LICENSES/<组件>/`** 目录，并注明 504 个界面图标与 `modeling.svg` 为本项目原创（`Apache-2.0`）；**源码附件 `h5box-apps-<version>-source.tar` 的 `h5box-apps-<version>-source/rust/crates/`** 保留未修改的 `smartstring-1.0.1.crate` 原包（源码附件不含 `LICENSES/` 目录）。

### 候选包 `apps-sc3n-cad.tgz`：在三维建模默认包之上加入 CAD（CADCraft 0.21.0；取代前序 `apps-sc3j-cad` / `apps-sc3j2-cad`）

工作站 `w10/apps-sc3n-cad.tgz`（260,019,674 字节 / 247.97 MiB，sha256 `345b1516d9587ad93f67b7a43de7cab7ac299ec89af7fb572f429f9ca87eac89`，154 个文件，`.files.txt` 与 `.sha256` 在旁边；前序候选包 `apps-sc3j-cad.tgz`、`apps-sc3j2-cad.tgz` 原封留存未覆盖）以三维建模合入后的默认包 `w10/apps-sc3i5-modeling.tgz`（246,976,183 字节，151 个文件，sha256 `44c918ae…`）为底，新增下表 3 个文件（直接沿用 `out-2/` 产物，本轮未重编），其余 151 个文件逐字节相同，整包增加 **13,043,491 字节（+12.44 MiB / +5.28%）**。打法：解开 `w10/apps-sc3i5-modeling.tgz`，以 `0644` 放入这 3 个文件（文本文件 `cadcraft.desktop`、`cadcraft.svg` 扫描 0 个 CR），以 `tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='UTC 2020-01-01' -cf - . | gzip -n` 连打两次 `cmp` 逐字节一致；`diff -u apps-sc3i5-modeling.files.txt apps-sc3n-cad.files.txt` 仅多出下表 3 行。

- **演示镜像与前端包实测增量（合并主干 `02611da3` 后的同一棵树 `30e282ad`，两个程序包仅差 CAD 3 个文件，各跑一次 `npm run build`）**：
  - `demo/desktop.h5img`：底包 `apps-sc3i5-modeling.tgz` 为 **9,607 项**、原始 `677,148 KiB`、镜像 **`243,357,891 B`（232.08 MiB）**（23 个 Python 包，文件 sha256 `78d692ef…`）；换入 `apps-sc3n-cad.tgz` 后为 **9,612 项**、原始 `709,154 KiB`、镜像 **`256,529,838 B`（244.65 MiB）**（文件 sha256 `0e282772…`），**净增 +5 项、原始 +32,006 KiB（+32,774,343 B）、镜像 +13,171,947 B（+12.56 MiB / +5.41%）**。
  - `desktop.js`：`tests/unit/shell-files.test.ts` 口径（无 sourcemap 注释、Node `zlib.gzipSync({ level: 9 })`）由主干 `02611da3` 的 `28,079 B` 增至 **`28,100 B`（+21 B**，未超过既有上限 `DESKTOP_GZ = 28_150`；GNU `gzip -n -9` 为 `27,814 B`）；`dist/desktop.js`（含 sourcemap 注释）原始 `73,081 B`、Node `gzipSync -9` `28,125 B`、GNU `gzip -n -9` `27,839 B`。

| 新增文件 | 字节 | `gzip -n -9`（字节） | `brotli -q 11`（字节） | sha256 |
| --- | ---: | ---: | ---: | --- |
| `cadcraft.wasm` | 32,772,693 | 13,004,224 | 9,528,121 | `56f538b32018e7064abe81592b287dd9e6aa3711bfc3bae99ee1055d67ec1e43` |
| `cadcraft.desktop` | 499 | 355 | 281 | `efecc912765cc3e39fe8992a4ef51534da638d1f938d98b2f3e2e694b5cdcc99` |
| `cadcraft.svg` | 1,141 | 507 | 443 | `fb0a18da8f00711bd994986d483b4892ced9deda00acf26cdfb77e0a7c7c875d` |

- **来源与钉定提交**：上游仓库 `https://github.com/storytold/cadcraft`，配方 `tools/toolchain/rust/craft/cadcraft.env` 钉住 `v0.21.0`（全长提交 `8c0f7658a3cadea9c9b303bd1cc80b5108328bc6`，`MIT OR Apache-2.0`）。`Cargo.lock` 内的 WALI 目标 git 钉（全长哈希）：
  - `storytold/craft-libs`：`8fa4db64a9bb943520259ea95331a303ba788f21`
  - `storytold/egui`：`b9770908e0f304896f9658d239a7b29cf8af1564`
  - `storytold/winit`：`a517b3846ee8457d84ee4975110bfda6797c44dc`
  - `storytold/vectorcraft`：`6b3a6b8788ebcb420d69449199cbdf323888d27e`
- **补丁与品牌**：应用 8 份工作区补丁（`cadcraft-{renderer,no-extra-codecs,desktop-services,fonts-h5box,brand,one-program,box-frame,i18n-zh}.patch`）、11 份 vendor 补丁（复用 8 份 `rfd-0.17-{no-zenity,wali-portal}`、`craft-theme-default-name`、`craft-ui-shell-no-wgpu-x11`、`craft-ui-contract-{no-fc-match,dialog-focus}`、`pdfcraft-craft-ui-contract-cjk`、`craft-window-no-gsettings`，新增 2 份共用 `craft-window-no-x11`、`craft-platform-no-zbus` 与 1 份 CAD 专用 `cadcraft-craft-dwg-wali-build`），以及 `patch-craft-platform.sh` 按 `winit@a517b384` 自动应用的 `winit-0.30-no-kwin-blur.patch` 与 `winit-0.30-wayland-dnd.patch`（全量经 `--fuzz=0` 验证）。上游 `docs/brand/`（9 个品牌商标文件，受 `docs/brand/LICENSE-brand.txt` 约束）与 `assets/app-icon/`（18 个上游应用图标文件）全部不进产物；桌面条目与蓝紫配色图标（`tools/toolchain/desktop/cadcraft.{svg,desktop}`、`cadcraft-256.png`）均为本项目自绘/编写（Apache-2.0），`CRAFT_STAGE_FILES` 替换 2 处内嵌窗口图标；对 `cadcraft.wasm` 运行 `tools/release/check-upstream-icons.py --expect tools/toolchain/desktop/cadcraft-256.png` 核对 `assets/app-icon` 18 份与 `docs/brand` 9 份均 **0 命中**，并在偏移 `0x1a42ff1` 检出 `cadcraft-256.png`（7,388 字节）。“关于”弹窗内置 `NOTICE`、`LICENSE-MIT` 与 `LICENSE-APACHE` 原文及上游仓库来源说明（C 库与字体/Foxit/CMap/`acadrust` 的程序内许可页细化照三维建模口径留待下次重编一并补齐）。
- **编法、裁剪与导入表**：`h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5，`HOST_CC=/opt/llvm/bin/clang`、`HOST_CXX=/opt/llvm/bin/clang++`），`tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/cadcraft.env`（16 核、经 `with-lock.mjs` 排队，在干净 `wayland-root` 上现编并静态链 Wayland / xkbcommon / EGL / GLESv2 / `libwebgpu.a`（`113,390 B`，sha256 `d27733b891d39d5f55dd4e9b9bf37646799cd056612795edad2e61ad6db56f60`）/ libdbus），`opt-level=z`、`lto=fat`、`codegen-units=1`、`CARGO_TARGET_WASM32_WALI_LINUX_MUSL_RUSTFLAGS+=" -C target-feature=+simd128"`、`CRAFT_WEBGPU=1`、`CRAFT_FONTCONFIG=0`。双后端优先 WebGPU、无 adapter 回退 WebGL 2（两条通路均用 `Depth24PlusStencil8` 保留硬件模板裁剪）。剥离 `craft-image-codecs`（连同 IJG `jpeg-encoder` 与 `rayon`）、`craft-update`（连同 `ureq`/`rustls`/`ring`/CA 证书）、`zbus` 异步栈、`hidapi`、X11/`x11rb`、`egui_extras` 及 19 份非中英文 `.tsv`，合入 `cadcraft-cli` 与每进程 Unix 套接字 `ctl`；`node tools/prepare-wasm.mjs`（不加 `-O`）耗时 10.1 秒（43,284,245 → 32,772,693 字节，插信号检查 48,238 处循环，**未触发 Asyncify**），63,684 个函数、175 个导入（173 `wali.*` + 2 `h5box.signal_*`，子进程走 `SYS_h5box_spawn`），**0 个 `wali.SYS_fork`/`SYS_vfork`/`SYS_clone`**。
- **随产物带入的非 MIT/Apache 部件核查（逐字节扫描 `cadcraft.wasm` 核对）**：
  - **已进入 `cadcraft.wasm`（全部字节命中）**：
    - **`acadrust 0.6.6`**（crates.io，经 `craft-dwg` 调用，未启 `rayon`）：**MPL-2.0**（弱 copyleft；盒内 DWG 读写实测正常，随默认构建保留）。
    - **内置单线字库 `CADCraft Stroke`（已核对来历，无外部来源）**：位于 `crates/fonts/src/stroke.rs@8c0f7658a3cadea9c9b303bd1cc80b5108328bc6`，文件头原文为 `//! "CADCraft Stroke": an original single-stroke drafting font, designed for CADCraft on a` / `//! small grid (public domain / CC0 as part of this codebase).`（第 113 行注释 `// Original Latin diacritics, composed from our own letter bodies and marks.`）；上游改过这个文件的提交共 6 个，连同发布提交共列 7 个（`d9ab00c5` 2026-10-05 初始建仓引入 → `8005201d` 2026-10-11 补列表圆点 → `0de6ec87` 2026-10-13 补拉丁变音符号 → `06203e49` / `4072f842` 2026-10-31/11-01 代码规范整理 → `3709d688` 2026-11-28 补 U+2205 直径符 → `8c0f7658` 2026-11-28 发布 `v0.21.0`）；字形表共 152 条匹配分支，采用极简 `4×6` 整数网格双字符编码（`x∈0..=4`、`y∈a..i` 即 `-2..=6`，例如 `'A'` 仅 5 点 `"0c2i4c 1f3f"`、`'O'|'0'` 为 9 点切角矩形 `"1c0d0h1i3i4h4d3c1c"`，54 个拉丁变音字用 `concat!` 复用同表字母骨架），结构上明显区别于 Hershey（21 单位 `'R'` 偏移多段曲线表）和 LibreCAD `.lff`（9 单位浮点折线加圆弧凸度 `,A<bulge>` 表），且与上游 `ATTRIBUTION.md:8-18`、`NOTICE:18` 声明一致，确认系 CADCraft 原创，无额外第三方署名/许可要求。
    - **`epaint_default_fonts 0.37.0`**（来自 `storytold/egui@b9770908`，许可原文在 `crates/epaint_default_fonts/fonts/{UFL.txt,OFL.txt,Hack-Regular.txt,egui-icons.txt,emoji-icon-font-mit-license.txt}`）：`Ubuntu-Light.ttf`（361,676 B，**UFL-1.0 / Ubuntu-font-1.0**）、`Hack-Regular.ttf`（309,408 B，**MIT + Bitstream Vera**）、`NotoEmoji-Regular.ttf`（418,804 B，**SIL OFL-1.1**）、`egui-icons.ttf`（3,484 B，**MIT**）与 `emoji-icon-font.ttf`（324,132 B，**MIT**，另命中 `emoji-icon-font-mit-license.txt` 1,069 B）。
    - **Foxit 标准 14 替代字体**（`hayro-interpret 0.7.0/assets/Foxit*.pfb`，14/14 文件共 267,741 B 全部命中，许可 `LICENSE_FOXIT`）：**BSD-3-Clause**（Foxit Software Inc. / PDFium Authors）。
    - **Adobe CMap 资源**（`hayro-cmap 0.1.0/assets/cmaps.brotli`，250,740 B 命中，许可 `CMap-LICENSE.txt`）：**BSD-3-Clause**。
    - **ICC 色彩配置文件**：`hayro-interpret 0.7.0/assets/CGATS001Compat-v2-micro.icc`（8,464 B 命中，许可 `CGATS_LICENSE.txt`，**CC0-1.0**）与 `krilla 0.8.2/icc/{sGrey-v2-magic,sGrey-v4,sRGB-v2-magic,sRGB-v4}.icc`（4/4 文件共 2,192 B 命中，来源 `krilla@3ffdf058` / `craft-libs@8fa4db64`，许可 `icc/LICENSE`，**CC0-1.0**）。
    - **`craft-ui-contract` 四套界面图标集**（来自 `storytold/craft-libs@8fa4db64`，全部 732/732 个 SVG / 316,945 B 字节命中，许可原文在 `crates/ui-contract/icons/{lucide,phosphor,carbon,tabler}/LICENSE` 及 `ATTRIBUTION.md`）：Lucide 1.63.0（`lucide-icons/lucide@2ca268e7`，170/170，69,446 B，**ISC** / Feather 衍生 **MIT**）、Phosphor Icons v2.0.8（`phosphor-icons/core@d42782b2`，261/261，106,370 B，**MIT**）、IBM Carbon Icons v11.119.0（`carbon-design-system/carbon@571cd549`，138/138，60,677 B，**Apache-2.0**）、Tabler Icons v3.50.0（`tabler/tabler-icons@6904efd2`，163/163，80,452 B，**MIT**）。
    - **ICU4X 分词与 Unicode 数据**（32 个 `Unicode-3.0` crate）：**Unicode-3.0**。
    - **libdbus 1.14.10**（静态 C 库，字节核对 `dbus_bus_get` 5 处 / `libdbus` 7 处命中）：双许可 `AFL-2.1 OR GPL-2.0-or-later`，按 **AFL-2.1** 采用。
  - **未进入 `cadcraft.wasm`（已字节核对 0 命中）**：上游全部品牌商标文件（`docs/brand/` 9 个）与应用图标（`assets/app-icon/` 18 个）、`craft-ui-contract/fonts/inter/Inter-*.ttf`、`craft-cms/profiles/*.icc`、`craft-fonts` 字库、`jpeg-encoder`（IJG）、`craft-image-codecs`、`rayon`、`ureq`/`rustls`/`ring`、`zbus`、`hidapi`、`wgpu/vulkan`、`ash`、`x11rb`、`egui_extras`。
- **WALI 目标实际特性下的 `cargo metadata` / `crates.txt` 许可汇总**（`wasm32-wali-linux-musl` + `-C target-feature=+simd128`，普通目标依赖共 **358** 个 crate，含 `+simd128` 启用的 `simdutf8 0.1.5` `MIT OR Apache-2.0`；**静态链接的 GPL / LGPL / AGPL 单一许可 crate 为 0 个；弱 copyleft `MPL-2.0` 仅 `acadrust 0.6.6` 1 个**）：
  - MIT / Apache 族（290 个）：`MIT OR Apache-2.0`（181）、`MIT`（53）、`Apache-2.0 OR MIT`（35）、`MIT/Apache-2.0`（9）、`Apache-2.0`（4）、`Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT`（4）、`Apache-2.0/MIT`（3）、`Apache-2.0 AND MIT`（1）；
  - Unicode 族（34 个）：`Unicode-3.0`（32）、`(MIT OR Apache-2.0) AND Unicode-3.0`（2）；
  - 其他宽松/复合许可（31 个）：`MIT OR Apache-2.0 OR Zlib`（6）、`BSD-3-Clause`（4）、`Zlib OR Apache-2.0 OR MIT`（3）、`Unlicense OR MIT`（3）、`MIT OR Zlib OR Apache-2.0`（2）、`BSD-3-Clause OR Apache-2.0`（2）、`BSD-2-Clause OR Apache-2.0 OR MIT`（2），以及各 1 个的 `0BSD OR MIT OR Apache-2.0`、`BSD-2-Clause`、`BSD-3-Clause AND MIT`、`BSD-3-Clause/MIT`、`(Apache-2.0 OR MIT) AND BSD-3-Clause`、`Zlib`、`ISC`、`Apache-2.0 OR BSL-1.0`、`Unlicense/MIT`；
  - 弱 copyleft / 字体例外 / 双许可项（3 个）：`MPL-2.0`（1：`acadrust 0.6.6`）；`(MIT OR Apache-2.0) AND OFL-1.1 AND Ubuntu-font-1.0`（1：`epaint_default_fonts 0.37.0`）；`Apache-2.0 OR GPL-2.0-only`（1：`self_cell 1.3.0`，双许可，按 `Apache-2.0` 采用）。静态链接的 C 库另有 `libdbus 1.14.10`（`AFL-2.1`）。
- **发版与 `tools/release/check.sh` 要求**（本分支不改 `tools/release/`）：`acadrust 0.6.6` 为 **MPL-2.0**，`epaint_default_fonts 0.37.0` 含 **OFL-1.1** 与 **Ubuntu-font-1.0**，均被 `tools/release/check.sh` 的 `copyleft` 列表（`GPL|MPL|OFL|…`）命中。发版更新 `tools/release/` 时，**必须**：① 在 `LICENSES/cadcraft/` 中附齐 `MPL-2.0`（`acadrust`）、`epaint_default_fonts`（`OFL.txt`、`UFL.txt`、`Hack-Regular.txt`、`egui-icons.txt`、`emoji-icon-font-mit-license.txt`）、`hayro`（`LICENSE_FOXIT`、`CMap-LICENSE.txt`、`CGATS_LICENSE.txt`）、`krilla/icc/LICENSE`、`Unicode-3.0` 与 `craft-ui-contract` 4 套图标集许可原文；② **不得**将 `cadcraft` 列入 `components.tsv` 的 `omit upstream` 或 `omit crates`（需随源码附件保留上游源码、`acadrust 0.6.6` 与内嵌字体源码）；③ 在 `components.tsv` 与 `check.sh` 中补登 `cadcraft` 及 `check-upstream-icons.py --expect tools/toolchain/desktop/cadcraft-256.png` 核对。
- **工作站整套回归**（`w11-regress/regress.sh`，`H5BOX_APPS=../w10/apps-sc3n-cad.tgz`，提交 `6d181a06`，`full` 整套，总耗时 1,198 秒，结果目录 `w11-regress/results/w88-cad-6d181a06-1208-095907`）：
  - `typecheck`：1/0/0（1.8 s）；`unit`：1,437/0/1（49 s，3 路，含三维建模单测 +9 与缓存 Node 源码包 `AsyncLocalStorage` +4）；`integration`：1,700/0/3（1 组跳过，869 s，3 路，按叶子子测试计：`cadcraft.test.ts` 2/0/0、`desktop.test.ts` 17/0/0、`rootfs.test.ts` 32/0/0、`modeling.test.ts` 2/0/0）；`e2e:firefox`：509/0/65（703 s，2 片；**`99-display-cadcraft.mjs` 3/0/0**、`99-display-modeling.mjs` 2/0/0 全过）；
  - `e2e:chromium`：571/3/2（808 s，2 片；**`99-display-cadcraft.mjs` 6/0/0** 与 `99-display-modeling.mjs` 2/0/0 全部通过；3 败对表核实与单独 3 次复跑）：① `99-display-pywebview.mjs` `cross-site frame mode`（[testing.md](testing.md) 已知偶发）；② `99-display-gridcraft.mjs` `officeChooser` `page gone`（不在偶发清单，单独复跑 3 次 **3/3 全过**：8/0/33 × 3）；③ `99-display-ime-mobile.mjs` `:229`（单独复跑 3 次 3/3 必败，探针查实桌面装全后新增 `CAD` 使 Pixel 7 `412×839` 桌面达 27 枚图标、`n.txt` 移至第 3 列首格被未关的 `wl.py` 窗口 `<canvas>` 遮挡；已在 `5e710cc6` 关闭测完的 `wl.py` 窗口，修后连续复跑 **3/3 全过**：6/0/33 × 3）；
  - `e2e-noapps:chromium`：254/1/35（325 s；`99-display-cadcraft.mjs` 按预期跳过 1 步；1 败为 [testing.md](testing.md):643 已知偶发 `99-display-browser.mjs` `browser tabs in the title bar (frame)`，单独复跑 3 次 2 过 1 败）；
  - `e2e:webkit`（只作记录）：446/6/29（818 s，105 片；**`99-display-cadcraft.mjs` 1/0/0 通过**；6 败均为 [testing.md](testing.md):631-636 的既有项与已知浏览器缺口（`56-portal-isolation` 缺 `Element.moveBefore`）：`99-desktop-page`、`99-display-shell-notepad`、`12-worker-reuse`、`99-display-shell-tasks`、`89-display-portal`、`56-portal-isolation`）。

### 候选包 `apps-sc3o-photo.tgz`：在 CAD 默认包之上加入“图像编辑”（PhotoCraft 0.23.1）

工作站 `w10/apps-sc3o-photo.tgz`（276,936,395 字节 / 264.11 MiB，sha256 `770a8e7e236411e4262721df8e60b998d51c0d57e8a5406e38afff16aad3ba28`，157 个文件，`.files.txt` 与 `.sha256` 在旁边；取代旧候选包 `apps-sc3h-photo.tgz`、`apps-sc3h2-photo.tgz`、`apps-sc3m-photo.tgz`、`apps-sc3m2-photo.tgz`，底包与旧包均未改动）= `w10/apps-sc3n-cad.tgz`（260,019,674 字节 / 247.97 MiB，sha256 `345b1516d9587ad93f67b7a43de7cab7ac299ec89af7fb572f429f9ca87eac89`，154 个文件）原样保留全部 154 个文件，仅新增“图像编辑”的 3 个文件（沿用 `out-4/` 产物，本轮合并 CAD 主干未重编），整包净增 16,916,721 字节（+16.13 MiB / +6.51%）。`photocraft.desktop`（`0644`）与 `photocraft.svg`（`0644`）均扫描 0 个 CR，`photocraft.wasm` 权限 `0755`。演示镜像 `demo/desktop.h5img` 在合入含 CAD 主干后的同一份树（`40b46a23`，均不含 `node.jsexe` 与 `npm`）上同口径对比 `apps-sc3n-cad.tgz` 与 `apps-sc3o-photo.tgz`，加入 PhotoCraft 后净增 `+17,101,859` 字节（`+16.31 MiB` / `+17.10 MB`，`+6.67%`，`256,529,838 → 273,631,697` 字节，`244.65 → 260.96 MiB`，原始 `709,154 → 752,014 KiB`，`9,612 → 9,617` 项，文件 sha256 `0e282772… → fec04f46…`）；前端 `desktop.js`（`tests/unit/shell-files.test.ts` 口径，Node `zlib.gzipSync({ level: 9 })`）由 CAD 主干 `34bfb824` 的 `28,100 B` 增至 `28,367 B`（`+267 B`，上限 `DESKTOP_GZ = 28_450`；`demo/dist/desktop.js` 原始 `73,751 B`、Node `gzipSync -9` `28,392 B`）。

| 新增文件 | 字节 | `gzip -n -9`（字节） | sha256 |
| --- | ---: | ---: | --- |
| `photocraft.wasm` | 43,886,831 | 16,861,253 | `cb7075092ee45315e34b1e8b28f0512665d669952e502d7de681e63044829f7b` |
| `photocraft.desktop` | 920 | 507 | `1572d25f8b88b512b134d2368f52aea5821e62ffd644a36db3961995b8e7ab00` |
| `photocraft.svg` | 1,135 | 516 | `d2a36c37574a00de9d46f29c689237df042aa54d8028164b75e485790451a2f9` |

- **来源与钉定提交**：上游仓库 `https://github.com/storytold/photocraft`，配方 `tools/toolchain/rust/craft/photocraft.env` 钉住 `v0.23.1`（提交 `45066c48292e92229ada3459a83453439514c83d`，`MIT OR Apache-2.0`）。配套 `craft-i18n.rev` 钉住 `e02939ef009218e81c44e8ec001fbb7603461de4`（`MIT OR Apache-2.0`）；`Cargo.lock` 内的 git 钉（全长哈希）：
  - `storytold/craft-libs`：`6e03f65bf45181db77ba6229716e6624db9eb25b`、`b8f7d93b00dfb8f172938f3d2d796ae62dcfe123`、`081078bb1b44aeedfa5bef3d4f13d978dc77510a`
  - `storytold/egui`：`6d518fc799681571963842f95b55a6b68431b15a`
  - `storytold/winit`：`a517b3846ee8457d84ee4975110bfda6797c44dc`
  - `storytold/winprint.rs`：`64e7afd4d1483512385012c340ecaaaf0f3beb7f` 与 `bc06a7c48b768eb27a828c7986f6d2868b245ee0`（仅 Windows 目标，WALI 未链接）
- **补丁与品牌**（wasm 构建提交 `d6575e52`，含 `9a2b2c1b`，本轮合并 CAD 主干未重编，分支 `task/photocraft`；合入后更新为主干提交）：应用 1 份取依赖前补丁（`photocraft-h5box-wgpu-dep.patch`）、1 份简中翻译补丁（`photocraft-i18n-zh-hans.patch`：`2523/2523`、0 缺失）、10 份工作区补丁（`photocraft-{renderer,cgroup-wali,cameraraw-webgl2,desktop-services,fonts-h5box,size,brand,box-frame,one-program,memory}.patch`）、1 份版本化 vendor 补丁（`craft-print-no-spool-6e03f65b.patch`）与 5 份通用 vendor 补丁（`rfd-0.17-no-zenity`、`rfd-0.17-wali-portal`、`zbus-5.19-no-spawn`、`wgpu-hal-30-wali-fence-wait`、`pdfcraft-rustix-1.1-statx`），并由 `patch-craft-platform.sh` 自动打上 `winit-0.30-no-kwin-blur.patch` 与 `winit-0.30-wayland-dnd.patch`，全量通过 `patch --fuzz=0`。桌面条目与图标（`tools/toolchain/desktop/photocraft.{svg,desktop}`、`photocraft-256.png`）均为本项目自绘/编写（Apache-2.0），`CRAFT_STAGE_FILES` 替换内置应用图标；`tools/release/check-upstream-icons.py --expect tools/toolchain/desktop/photocraft-256.png` 核对 `assets/app-icon/`（14 个文件）与 `docs/brand/`（9 个文件）均 **0 命中**，并在偏移 `0x2846941` 检出 `photocraft-256.png`（9,992 字节，sha256 `37714f70aac41b1bea8db2561711d35fdd9f1cdc68cfd8f548538665f91d6d1e`）。桌面条目仅认领外壳预览不了的 27 项扩展名（17 种专业图片与工程文件，加 10 种真能解出传感器像素的相机 RAW；25 个 MIME；不认领 PNG/JPEG/GIF/WebP/SVG/BMP/ICO/AVIF 与未启用的 HEIF）。“关于”窗口保留上游许可与声明文本，移除 Discord/官网/GitHub 外链。
- **编法、裁剪与导入表**：`h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5、clang 23.1.4），主干统一后的 `tools/toolchain/rust/build-craft.sh tools/toolchain/rust/craft/photocraft.env`（`CRAFT_WEBGPU=1`、`CRAFT_CFG_CRATES+=(sysinfo)`，`opt-level=z`、`lto=fat`、`codegen-units=1`、`CRAFT_FONTCONFIG=0`；全新 `wayland-root` 现编 `libwebgpu.a` 113,390 B，sha256 `d27733b891d39d5f55dd4e9b9bf37646799cd056612795edad2e61ad6db56f60`；16 核、经 `with-lock.mjs` 排队）。合入 `photocraft-cli` 与每进程 Unix 套接字控制口，关闭 `parley/complex-scripts`（消除 3.63 MiB `icu_segmenter_data`）及联网/更新/打印/数位板/MCP，**保留** `arboard`（`wayland-data-control`）与 `wl-clipboard-rs` 系统图片剪贴板。`node tools/prepare-wasm.mjs`（不加 `-O`）耗时 13.1 秒（56,922,630 → 43,886,831 字节，62,034 处循环插信号检查，**未触发 Asyncify**），GNU `gzip -n -6` 16,913,948 字节、GNU `gzip -n -9` 16,861,253 字节、`brotli -11` 12,770,007 字节。预处理后共 176 个导入（174 `wali.*` + 2 `h5box.signal_*`），**0 个 `wali.SYS_fork`/`SYS_vfork`/`SYS_clone`/`SYS_h5box_spawn`**。仅在镜像点名 `photocraft`（或 `photocraft-cli`，建符号链接）时进镜像，并随 `WANTS` 带上 `fonts-noto-sans-sc.tar.gz` 与 `fonts-office.tar.gz`（做法与实测见 [toolchain-rust.md](toolchain-rust.md#photocraft)）。
- **随产物带入的非 MIT/Apache 部件核查（按源码 `include_bytes!`、`build.rs` 与 `photocraft.wasm` 字节逐项核对）**：
  - **已进入 `photocraft.wasm`（全部字节命中）**：
    - **Inter 4.001**（`assets/fonts/Inter-{Regular,Medium,SemiBold}.ttf`）：**SIL OFL-1.1**，许可全文来自上游 `assets/fonts/OFL-Inter.txt`。
    - **JetBrains Mono 2.305**（`assets/fonts/JetBrainsMono-Regular.ttf`）：**SIL OFL-1.1**，许可全文来自上游 `assets/fonts/OFL-JetBrainsMono.txt`。
    - **`epaint_default_fonts 0.37.0`**（来自 `storytold/egui@6d518fc7`；**重要**：该 crate 是 `photocraft-ui-egui` 的 **`build-dependency`**，`crates/ui-egui/build.rs` 的 `deflate_egui_fonts()` 在编译期把其全部 5 套字体以 raw deflate 压进 `OUT_DIR/egui_fonts/*.ttf.deflate` 再经 `include_bytes!` 编入产物，因此它**不出现在普通目标依赖 `crates.txt` 中，但其全部 5 份 `.ttf.deflate` 均已在 `photocraft.wasm` 中逐字节命中**）：
      - **Ubuntu Light**（`Ubuntu-Light.ttf.deflate`，171,451 B `@0x278a1e4`）：**UFL-1.0 / Ubuntu-font-1.0**，全文来自 `epaint_default_fonts-0.37.0/fonts/UFL.txt`；
      - **Hack**（`Hack-Regular.ttf.deflate`，147,692 B `@0x27b3f9f`）：**MIT + Bitstream Vera**，全文来自 `epaint_default_fonts-0.37.0/fonts/Hack-Regular.txt`；
      - **Noto Emoji**（`NotoEmoji-Regular.ttf.deflate`，294,479 B `@0x2742395`）：**SIL OFL-1.1**，全文来自 `epaint_default_fonts-0.37.0/fonts/OFL.txt`；
      - **emoji-icon-font**（`emoji-icon-font.ttf.deflate`，164,439 B `@0x271a13e`）：**MIT**（John Slegers），全文来自 `epaint_default_fonts-0.37.0/fonts/emoji-icon-font-mit-license.txt`；
      - **egui-icons**（`egui-icons.ttf.deflate`，1,908 B `@0x27199ca`）：**MIT**（John Slegers），全文来自 `epaint_default_fonts-0.37.0/fonts/egui-icons.txt`。
    - **Foxit 标准 14 替代字体**（`hayro-interpret 0.7.0/assets/Foxit*.pfb`，14/14 全部字节命中）：**BSD-3-Clause**，全文来自 `hayro-interpret-0.7.0/assets/LICENSE_FOXIT`。
    - **Adobe CMap 资源**（`hayro-cmap 0.1.1/assets/cmaps.brotli`，250,740 B 字节命中）：**BSD-3-Clause**，全文来自 `hayro-cmap-0.1.1/assets/LICENSE.txt`。
    - **ICC 色彩配置文件**：`hayro-interpret 0.7.0/assets/CGATS001Compat-v2-micro.icc`（8,464 B 字节命中，Clinton Ingram，**CC0-1.0**，`hayro-interpret-0.7.0/assets/CGATS_LICENSE.txt`）；另有 `crates/cms/profiles/photocraft-coated-cmyk.icc`（**CC0-1.0**，字节命中）。
    - **PhotoCraft 自身图标集**（`assets/icons/*.svg` 共 185/185 全部字节命中）：Lucide（117 项 + 10 项衍生）为 **ISC**，其中 Feather 衍生 29 项同时含 **MIT**（Cole Bemis），全文来自 `assets/icons/LICENSE-lucide.txt`；`lasso-magnetic.svg`（Lil' Seal / Noun Project 改编）为 **CC BY 3.0**（`assets/icons/LICENSE-noun-magnetic-lasso.txt`）；`symmetry-{vertical,horizontal,dual,diagonal}.svg` 为 `MIT OR Apache-2.0`（`assets/icons/LICENSE-symmetry-axes.txt`）；其余原创 SVG 为 `MIT OR Apache-2.0`。
    - **SCOWL 英文拼写词表**（`assets/dict/en_US-scowl-50.txt.gz`，219,066 B 字节命中，SCOWL 2020.12.07 size 50）：**SCOWL 许可**（宽松，须保留声明，`assets/dict/LICENSE-SCOWL.txt`）。
    - **`libfacedetection` 人脸检测网络权重**（`crates/algo/data/libfacedetection.bin`，106,643 B 字节命中，Shiqi Yu）：**BSD-3-Clause**（`crates/algo/data/LICENSE-libfacedetection.txt`）。
    - **Solarized Dark 配色表**（`crates/ui-egui/src/theme.rs`，Ethan Schoonover）：**MIT**（`crates/ui-egui/src/LICENSE-solarized.txt`）；**X11 `rgb.txt` 颜色表**（`crates/codecs/src/codecs/xpm/x11_colors.rs`，X.Org）：**MIT**。
    - **ICU4X 与 Unicode 数据**（29 个 `Unicode-3.0` crate + 2 个 `(MIT OR Apache-2.0) AND Unicode-3.0` crate；注：`icu_segmenter_data` 已因关闭 `parley/complex-scripts` 在链接图归零 `0 B`，其余 `icu_casemap_data`/`icu_normalizer_data`/`icu_properties_data`/`icu_locale_fallback_data` 仍随产物链入）：**Unicode-3.0**（全文来自 `icu_provider-2.3.1/LICENSE`）。
    - **libdbus 1.14.10**（静态 C 库，经 `build-dbus.sh` 链入）：双许可 `AFL-2.1 OR GPL-2.0-or-later`，按 **AFL-2.1** 采用（全文随既有 `LICENSES/dbus/`）。
    - 其余静态 C 库（`libwebgpu`、`libEGL`、`libGLESv2`、`libwayland-client`/`-egl`/`-cursor`、`libxkbcommon`、`wali-musl`、`compiler-rt builtins`、`unwind.c`、`h5box-wgpu`）许可同上文各节。
  - **未进入 `photocraft.wasm`（已字节核对 0 命中）**：**`craft-libs` 的 `craft-ui-contract` 图标集**（PhotoCraft 不依赖 `craft-ui-contract`，Lucide/Phosphor/Carbon/Tabler 四套图标集 0 命中）；`craft-fonts` 日文字库（`BIZUDPGothic`、`ShipporiMincho`、`BIZUDMincho`，未设 `CRAFT_FONTS_DIR`）；上游全部应用图标 `assets/app-icon/`（14 个文件 0 命中）与商标 `docs/brand/`（9 个文件 0 命中）；`sctk-adwaita`、`craft-update`、`ureq`、`rustls`、`ring`、`rmcp`、`tokio`、`schemars`、`photocraft-ipp`、`plist`、`open`、`photocraft-tablet`、`fontconfig`、`freetype`。
- **WALI 目标实际特性下的 `cargo metadata` / `crates.txt` 许可汇总**（`wasm32-wali-linux-musl`，普通目标依赖共 **442** 个 crate；**静态链接的 GPL / LGPL / AGPL / MPL-2.0 单一许可 crate 均为 0 个**）：
  - MIT / Apache 族（368 个）：`MIT OR Apache-2.0`（202）、`MIT`（71）、`Apache-2.0 OR MIT`（56）、`MIT/Apache-2.0`（17）、`Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT`（13）、`Apache-2.0/MIT`（4）、`Apache-2.0`（4）、`Apache-2.0 AND MIT`（1：`dpi 0.1.2`）；
  - Unicode 族（31 个）：`Unicode-3.0`（29：ICU4X 2.3.x / `zerovec` / `yoke` / `litemap` / `tinystr` / `fixed_decimal` / `potential_utf` / `writeable` / `zerofrom` / `zerotrie` 等）、`(MIT OR Apache-2.0) AND Unicode-3.0`（2：`unicode-ident 1.0.26`、`unicode-normalization 0.1.26`）；
  - 其他宽松/复合许可（42 个）：`MIT OR Apache-2.0 OR Zlib`（10）、`BSD-3-Clause`（7：`alloc-no-stdlib`、`alloc-stdlib`、`exr`、`lebe`、`subtle`、`tiny-skia`、`tiny-skia-path`）、`Zlib`（4：`foldhash` 0.1.5/0.2.0、`slotmap 1.1.1`、`zlib-rs 0.6.8`）、`Zlib OR Apache-2.0 OR MIT`（3：`bytemuck`、`bytemuck_derive`、`tinyvec`）、`BSD-3-Clause OR Apache-2.0`（3：`moxcms`、`pic-scale`、`pxfm`）、`Unlicense OR MIT`（2：`byteorder-lite`、`memchr`）、`MIT OR Zlib OR Apache-2.0`（2：`miniz_oxide` 0.8.9/0.9.1）、`BSD-2-Clause OR Apache-2.0 OR MIT`（2：`zerocopy`、`zerocopy-derive`），以及各 1 个的 `0BSD OR MIT OR Apache-2.0`（`adler2 2.0.1`）、`BSD-2-Clause`（`arrayref 0.3.9`）、`CC0-1.0 OR Apache-2.0 OR Apache-2.0 WITH LLVM-exception`（`blake3 1.8.7`）、`BSD-3-Clause AND MIT`（`brotli 8.0.4`）、`BSD-3-Clause/MIT`（`brotli-decompressor 5.0.3`）、`CC0-1.0 OR MIT-0 OR Apache-2.0`（`constant_time_eq 0.4.2`）、`(Apache-2.0 OR MIT) AND BSD-3-Clause`（`encoding_rs 0.8.42`）、`(MIT OR Apache-2.0) AND IJG`（`jpeg-encoder 0.6.1`）、`ISC`（`libloading 0.8.9`）；
  - 双许可项（1 个）：`Apache-2.0 OR GPL-2.0-only`（1：`self_cell 1.3.0`，按 `Apache-2.0` 采用）；
  - 另含随构建脚本编入字体的 `build-dependency`：`epaint_default_fonts 0.37.0`（`(MIT OR Apache-2.0) AND OFL-1.1 AND Ubuntu-font-1.0`），以及静态 C 库 `libdbus 1.14.10`（按 `AFL-2.1` 采用）。
- **发版与 `tools/release/check.sh` 要求（本分支不改 `tools/release/`）**：与 PdfCraft 相同，`check.sh` 将 `OFL` 计作 copyleft 且 `spdx()` 不含 `OFL-1.1`/`Ubuntu-font-1.0`，故**不得**将 `photocraft` 列入 `omit upstream` 或 `omit crates`；须保留上游 `photocraft`、`craft-i18n`、`storytold/egui@6d518fc7`（含作为 `build-dependency` 的 `epaint_default_fonts 0.37.0`）、`craft-libs`、`winit` 及全部 442 个 crate 源码包，在 `components.tsv` 与 `check.sh` 中补登 `photocraft` 与 `check-upstream-icons.py --expect tools/toolchain/desktop/photocraft-256.png`（检查 `assets/app-icon/` 与 `docs/brand/`），并在 **`LICENSES/photocraft/`** 中随附以下 21 份文件（`libdbus` 许可另随既有 `LICENSES/dbus/`）：
  - `LICENSE-MIT`、`LICENSE-APACHE`、`NOTICE`、`ATTRIBUTION.md`（均取自 `storytold/photocraft` 根）；
  - `OFL-Inter.txt`（`assets/fonts/OFL-Inter.txt`）、`OFL-JetBrainsMono.txt`（`assets/fonts/OFL-JetBrainsMono.txt`）；
  - `egui-UFL.txt`（`epaint_default_fonts-0.37.0/fonts/UFL.txt`）、`egui-Hack-Regular.txt`（`fonts/Hack-Regular.txt`）、`egui-OFL.txt`（`fonts/OFL.txt`）、`egui-emoji-icon-font-mit-license.txt`（`fonts/emoji-icon-font-mit-license.txt`）、`egui-icons.txt`（`fonts/egui-icons.txt`）；
  - `LICENSE_FOXIT`（`hayro-interpret-0.7.0/assets/LICENSE_FOXIT`）、`CGATS_LICENSE.txt`（`hayro-interpret-0.7.0/assets/CGATS_LICENSE.txt`）、`CMap-LICENSE.txt`（`hayro-cmap-0.1.1/assets/LICENSE.txt`）；
  - `LICENSE-lucide.txt`（`assets/icons/LICENSE-lucide.txt`）、`LICENSE-noun-magnetic-lasso.txt`（`assets/icons/LICENSE-noun-magnetic-lasso.txt`）、`LICENSE-symmetry-axes.txt`（`assets/icons/LICENSE-symmetry-axes.txt`）；
  - `LICENSE-SCOWL.txt`（`assets/dict/LICENSE-SCOWL.txt`）、`LICENSE-libfacedetection.txt`（`crates/algo/data/LICENSE-libfacedetection.txt`）、`LICENSE-solarized.txt`（`crates/ui-egui/src/LICENSE-solarized.txt`）、`ICU4X-LICENSE.txt`（`icu_provider-2.3.1/LICENSE`）。
- **工作站回归**：
  - **合并含 CAD 主干后按计划回归（第六轮，`w11-regress/regress.sh`，`H5BOX_APPS=../w10/apps-sc3o-photo.tgz`，提交 `566b0dd0`，`--plan-file`，849 s，`w86-photocraft-r6-1208-134739`，`desktop rootfs` 12,308 项 / `274,250 KiB`）**：`typecheck` **1/0**（1.3 s）、`unit` **387/0**（11 文件，9.0 s；本地完整单元道 **1,434/0/1**，35.7 s，含 `shell-files.test.ts` 实测 `28,367 B ≤ 28,450`）、`integration` **1,702/0**（117 文件，508 s；其中 `desktop` 18/0、`rootfs` 32/0、`photocraft` 1/0、`cadcraft` 2/0、`modeling` 2/0 全部通过）、`e2e:firefox` **512/0 全过**（489 s，3 分片；`99-display-photocraft.mjs` 4/0、`99-display-cadcraft.mjs` 3/0、`99-display-modeling.mjs` 2/0）、`e2e-noapps:chromium` **3/0 全过**（6 文件，1.2 s）、`e2e:chromium` **577/1**（783 s，2 分片；`99-display-photocraft.mjs` 4/0、`99-display-ime-mobile.mjs` 3/0（改由 `openNotepad` 直开，28/28 满格桌面通过）、`99-display-cadcraft.mjs` 6/0、`99-display-modeling.mjs` 2/0；唯一失败为 [testing.md](testing.md) 已知偶发 `99-display-pywebview.mjs` `cross-site frame mode`）。
  - **前序整套回归（第五轮，同份 `photocraft.wasm`，`H5BOX_APPS=../w10/apps-sc3m2-photo.tgz`，提交 `302b0c16`，`full`，1,182 s，`w86-photocraft-r5-final-1208-102446`，`desktop rootfs` 12,303 项 / `261,366 KiB`）**：`typecheck` **1/0**（1.7 s）、`unit` **1,438/0**（50 s）、`integration` **1,699/0**（773 s）、`e2e:firefox` **510/0 全过**（750 s，2 分片）、`e2e-noapps:chromium` **255/0 全过**（303 s）、`e2e:chromium` **569/2**（828 s，2 分片；除已知 `99-display-pywebview.mjs` 外仅 `99-display-ime-mobile.mjs` 布局耦合——`8e5bc6c6` 修复后受影响回归 `w86-photocraft-r5-ime-1208-113525` 56 s 全绿）、`e2e:webkit`（仅记录）**445/7**（723 s，`99-display-photocraft.mjs` 无 GPU 干净退出 2.2 s 通过、`99-display-modeling.mjs` 通过且 `99-display-shell-files.mjs` 无回归，7 败均为既有基线与已知浏览器缺口/偶发，含缺 `Element.moveBefore` 的 `56-portal-isolation.mjs`、`12-worker-reuse.mjs` 与 WebKit 偶发 `91-display-shell.mjs`）。

## 出附件：`tools/release/`

程序包以及要在盒内使用的桌面条目、图标、fontconfig 配置和脚本，都从 WSL 检出或提交归档生成。
在 Windows 上导出时用 `git -c core.autocrlf=false archive`，核对的是提交中的 LF 字节。
解开程序包后在 WSL 用 `grep -Ic $'\r'` 检查文本，数据层也要解开检查。
原样带上的上游归档另记。当前 npm、Python 数据层里有上游自带的 Windows 脚本和 pip 的 `RECORD` 带 CR。

```sh
RELEASE_OUT=<出附件的目录> RELEASE_PREV=<上一个带程序包的 release 的 stage/> RELEASE_APPS=<这一版回归所用的程序包.tgz> \
  RELEASE_INPUTS=<node/、h5box-src/、dl/、wheels/ 所在的目录> tools/release/release.sh <版本> [<日期 YYYY-MM-DD>]
```

- `release.sh` 依次跑 `stage.sh`（把两个附件摆在 `$RELEASE_OUT/stage/`：上一版没变的文件是硬链接，所以与 `RELEASE_PREV` 在同一个文件系统；
  程序包里与上一版不同的文件、回归生成的 `node.jsexe`、`components.tsv` 列的 wheel 的源码包与许可文件、Rust 扩展链接的 crate、构建它们的
  `tools/toolchain/`、文档）、`finalize.sh`（各附件的 `SHA256SUMS`，打包：属主 0、日期作每个成员的时间、硬链接存成文件，再写两个附件的
  `SHA256SUMS`）、`check.sh`（照下载者那样解开、`sha256sum -c`、核对清单与 `apps/`；再核对：`apps/wheels/SHA256SUMS` 与 wheel 对得上，`apps/`
  与 `THIRD-PARTY.md` 的“文件”表双向一致（不含缺漏或已移除文件的旧行），“组件”的每一行指得到不空的 `LICENSES/` 且补丁列提到的每个 `.patch`
  名字或通配在 `patches/` 里找得到文件，wheel 的各组件的许可文件与源码包里的逐字节相同，
  重编的程序的脚本与 wheel 的配方钉的源码包在 `upstream/` 里、sha256 对，配方打的补丁与 `patches/` 里的相同，纯 Python 的 wheel 是发布的那份
  或它加 `.pyc`，Rust 扩展与 `cargo` 程序链接的每个 crate 在 `rust/crates/` 里、sha256 是 `Cargo.lock` 的、两份 `crates.tsv` 有行、许可文件在，
  两份 `crates.tsv`／`omit crates`／`rust/*.crates.txt` 不残留已移除的 Rust 程序，且每个 `rust/crates/*.crate` 与 `LICENSES/rust-crates/*/`
  都在 `crates.tsv` 里有行；有问题逐条打印
  `FAIL` 并失败）。不上传；要 GNU tar、gzip、xz、sha256sum、unzip、patch，`check.sh` 另要 python3 与 node。
- `RELEASE_INPUTS`：`node/`（这一版回归生成并用过的 `node.jsexe`、`node-amaro.js`、`npm.tar.gz`，在 `regress:docker` 的缓存里）、`h5box-src/`（`components.tsv`
  与 `stage.sh` 提到的每个提交的 `git archive --format=tar.gz --prefix=toolchain-<提交>/ <提交> tools/toolchain`，与 `node.jsexe` 那棵树的
  `git archive --format=tar.gz --prefix=h5box-<提交>/ <提交>`）、`dl/`（上一个源码附件里没有的上游文件，用原来的文件名：源码包、配方钉的 wheel、
  crate；按钉的 sha256 下载即可）、`wheels/`（Rust 扩展的 `<包>.crates.txt`，`build.sh` 写在 wheel 旁边的）。
- 每次发版手改的：
  - 叠到新的上一版时：`stage.sh`、`check.sh` 里 `RELEASE_PREV_VERSION` 的默认值与 `release.sh` 头上的说明改成上一版本号，`RELEASE_PREV` 给上一版的 `stage/`（与它旁边的 `archive/` 一起用，都只读、同一个文件系统）；输入从上一版的 `inputs/` 复制后照 `RELEASE_INPUTS` 增减；`stage.sh` 的 `DROPPED` 重列（上一版附件里被替换或不再用的整树归档与旧 crate 清单，至少含上一版的 `h5box-<旧 NODE_COMMIT>.tar.gz`）。
  - 随本版变更改的：`components.tsv`（wheel 与构建它的提交；配方钉的每个源码是什么组件、许可、许可文件；重编的程序的脚本钉了哪些源码）、`stage.sh`
    （`node.jsexe` 的提交与 sha256、`patches/` 取哪个提交、`DROPPED`、别的按名字加的文件）与三个文档 `THIRD-PARTY.md.in`、`README-bin.md.in`、
    `README-src.md.in`（`@VERSION@`、`@NFILES@`、`@NWHEELS@` 与 wheel 的“文件”“组件”、源码对应、构建工具几张表的行由 `stage.sh` 填）。再加一个 wheel：
    `components.tsv` 加一行 `wheel`、它新的源码各一行 `src`（构建工具写 `-`）；是新的提交编的就在 `THIRD-PARTY.md.in` 的构建记录加一行
    “wheels <提交>”、`h5box-src/` 加那个提交的 toolchain；`dl/` 放新的源码包（Rust 的另放 `wheels/<包>.crates.txt` 与新的 crate）。再加一个程序：
    它的脚本钉的源码一行 `pin`（提交、脚本、变量；`.mjs` 的 `x: '<sha256>'` 与文件清单的 `<路径> <sha256>` 也认），上一版附件里没有的源码各一行
    `up`（组件、文件名、许可文件：`stage.sh` 放进 `upstream/<组件>/` 与 `LICENSES/<组件>/`，`check.sh` 逐字节核对）或 `git-src`（Git 快照），Rust 程序一行 `cargo`
    （名字、提交、`Cargo.lock` 的路径；`wheels/<名字>.crates.txt` 是构建输出的链接清单），包里没有许可文件的 crate 要有 `crate-licence` 行（从它仓库里
    `.cargo_vcs_info.json` 所记的那个提交取的许可文件与 sha256，放在 `dl/<crate>-<版本>/`；没点名的照旧让 `stage.sh` 失败）；`THIRD-PARTY.md.in` 加“文件”“组件”“构建记录”的行
    （`check.sh` 也核对“组件”里写的每个 `upstream/` 路径与 sha256 在源码附件里）。
- 现在的内容是 v0.9.0 的，叠在 v0.8.0 上、程序包 `w10/apps-sc3g-deck-pdf.tgz`（版本号是 `release.sh` 的参数，脚本与模板里不写）：在 v0.8.0 的 `stage/` 与它旁边的 `archive/` 上
  （`RELEASE_PREV_VERSION` 默认 0.8.0，`RELEASE_PREV` 给 `w55-rel080/out-1/stage`；上一版 `omit` 行略去的源码仍在它的 `archive/`，`stage.sh` 硬链接进来再按 `omit` 行移进这一版的 `archive/`）。
  相对 `apps-sc2b.tgz`（144 个文件），`apps-sc3g-deck-pdf.tgz`（148 个文件）新增“演示”（`deckcraft.{wasm,desktop,svg}`）与“PDF”（`pdfcraft.{wasm,desktop,svg}`）6 个文件，移除独立的 `wordcraft-cli.wasm`、`gridcraft-cli.wasm` 2 个文件，换下 14 个文件（`apps-sc2d-onebin` 的 `wordcraft.wasm`、`apps-sc3a-spawn`
  在 `sc3` 上去 Asyncify 重编的 11 个程序、`apps-sc3d-frame` 的 `gridcraft.wasm` 与 `gridcraft.desktop`），加上回归生成的 `node.jsexe`、`node-amaro.js` 合计 150 个文件。
  `components.tsv` 与三个模板已改到：`05a16fb`（合一的 `wordcraft.wasm` 与 `build-dbus.sh` 的 `pin` 行）、`98f684d`（`sc3` 上重编的 11 个程序的 13 条 `pin` 行与 `cargo wl-paste`）、
  `560dd10`（合一且一律由盒子画框的 `gridcraft.wasm` 与 `build-dbus.sh` 的 `pin` 行）、`8a28436`（“PDF”`pdfcraft.wasm` 与 3 条 `pin` 行、`cargo pdfcraft`、`pdfcraft-winprint-dedup.patch`）与 `389b60b`（“演示”`deckcraft.wasm` 与 3 条 `pin` 行、`cargo deckcraft`）；
  新增 9 条 `git-src`（`deckcraft`、`pdfcraft`、2 份 `craft-i18n-*`、3 份 `craft-libs-*`、`storytold-egui-07c20531`、`storytold-winit-0dfcec0e`）与 20 条 `crate-licence`（含 `symphonia*-0.5.5` 16 个 crate 的 `MPL-2.0` 全文）；
  “演示”静态链接的 `symphonia 0.5.5` 全族 16 个 `MPL-2.0` crate 与“PDF”含内嵌 `OFL-1.1` / `UFL-1.0` 字体，两者均**不**列进 `omit`，全部源码留在源码附件、全部许可原文附齐进 `LICENSES/`（`LICENSES/pdfcraft/` 29 个文件、`LICENSES/deckcraft/` 5 个文件、5 份 `craft-libs*` 各自含 4 套 `craft-ui-contract` 图标集许可）；去掉 `wordcraft-cli`、`gridcraft-cli` 的 `cargo` 与 `omit crates` 行。
  `stage.sh` 新增 `DECKCRAFT_COMMIT=389b60b`、`PDFCRAFT_COMMIT=8a28436` 及对应的整树归档循环与模板占位符替换，`PATCHES_COMMIT=389b60b`（共 125 个补丁，不改既有 Craft 共用补丁名），
  `DROPPED` 去掉 v0.8.0 的三棵整树归档（`h5box-366d3dc`、`h5box-85545e2`、`h5box-d005a88`）与四份旧的办公程序 crate 清单；`lib.sh` 新增 `rustprogs` 统一算出当前 Rust 程序集合，
  `stage.sh` 经 `keep_progs` 剔除不在集合中的旧程序列值，并自动清掉因此孤立的 `rust/crates/*.crate`（记入 `skip.list`）与 `LICENSES/rust-crates/*/`。
  `NODE_COMMIT=517c89a`、`NODE_SHA256=fdb06f9f…`（8,298,942 字节）：预演时钉的是 389b60b（`1d13b10` 之后没有再改 `NODE_INPUTS` 的提交，缓存 `e5f1f0d017a3b21c-8adf19cb5fc0c0ad`）；
  12-07 版本号的提交 517c89a 改了 `package-lock.json`，在它上面跑的整套就是 v0.9.0 的发版回归（`results/rel090-517c89a3-1207-005827`），`node.jsexe` 随缓存键重编了一份
  （`cache/programs/e5f1f0d017a3b21c-370646504b2c9b3b/`），与 389b60b 的逐字节相同；`NODE_COMMIT` 重钉到 517c89a（c5355b9），`NODE_SHA256` 不变，输入里加上 `h5box-517c89a.tar.gz`。`check.sh` 除第一段新增的四类通用检查外，已将办公程序专项检查（桌面条目、h5box SVG 图标、各提交 `rust/patches/*.patch` 整目录逐字节比对、`check-upstream-icons.py` 窗口图标与 `desktop.mjs` 名单）统一扩展到全部四款办公程序（`wordcraft`、`gridcraft`、`deckcraft`、`pdfcraft`）。
  已发版本所用脚本与目录：v0.9.0 由 `c5355b9`（`w85-rel090/out-1`，2026-12-06，两遍逐字节相同），v0.8.0 由 `918ea52`（`w55-rel080/out-1`，2026-12-01，两遍逐字节相同），v0.7.0 由 `c59c531`（`w50-rel070/out-1`，2026-11-29，两遍逐字节相同），
  v0.6.0 由 `099a60e`（`w48-rel060/out-1`，2026-11-27，两遍逐字节相同），v0.5.0 由 `ab224a2`、v0.4.0 由 `0b24a77`（两遍逐字节相同）、v0.3.0 由 `ebf2525`（拿 v0.1.0 的 `stage/` 重跑与 release 上的逐字节相同）。
- **v0.8.0 的两个附件**由 918ea52 的这几个脚本出（标签打在它之后只动文档的提交上），在工作站 `w55-rel080/out-1`（日期 2026-12-01，UTC；`run.sh` 照 0.7.0 的：`RELEASE_PREV` 是 `w50-rel070/out-1/stage`，
  程序包 `w10/apps-sc2b.tgz`，输入 `w55-rel080/inputs`——从预演的那一份来，`h5box-034b91a` 换成 `h5box-366d3dc`，`node/` 三件与发版回归缓存里的逐字节相同）：出两遍，189 与 182 秒，`check.sh` 没有 `FAIL`
  （126 行 `ok`），两个附件、`SHA256SUMS` 与 `archive/SHA256SUMS` 逐字节相同，第二遍的输出删了。程序包附件 180,800,744 字节（sha256 `8d04219e62e1fed549b75504b7acde1c59b86b8122fd74c8c2cbb34b54b35979`，
  1,678 个文件成员），源码附件 1,219,348,480 字节（sha256 `00fb0552db3f38d18ff3e29254251535f88ddd704f5ae99ce77eedcf7503fbda`，778 个文件成员），`archive/` 175 个文件加 `SHA256SUMS`。
  `apps/` 146 个文件：`apps-sc2b.tgz` 的 144 个逐字节相同，加发版回归的 `node.jsexe`、`node-amaro.js`（`npm.tar.gz` 三处相同）。出附件前后 `w50-rel070/` 的文件名与大小的摘要、两个附件的 sha256 都没有变。
  照 README 的装法核过：918ea52 的 `git archive` 上用 README 里那条 `tar` 命令解正式的程序包，`demo/apps` 146 个文件；`npm ci`（85 个包，4 秒）与 `npm run build`（合计 27 秒）成功，
  演示镜像 9520 项（带 numpy、pandas）、桌面镜像 6217 项。记录在 `w55-rel080/record/`。
  发布：12-01 18:05（东八），标签 v0.8.0 在 10ce817（918ea52 之后只多一个文档提交，程序包没有再出）；GitHub 上三个附件（dist 发布件 3,993,187 字节、程序包、`SHA256SUMS` 5,836 字节）的字节数与摘要同本机的一致，
  正文与 `record/release-notes-0.8.0.md` 逐字节相同（经过写在 `record/release.txt` 末尾）。发布后 `w55-rel080/` 只留 `dist/`、`inputs/`、`out-1/`、`record/`（`run.sh` 与 release 的 `SHA256SUMS` 收进了 `record/`；
  照 README 核对用的树、脚本那棵树的归档与上传用的副本删了）。
- **v0.9.0 的两个附件**由 c5355b9 的这几个脚本出（标签打在它之后只动文档的提交上），在工作站 `w85-rel090/out-1`（日期 2026-12-06，UTC；`run.sh` 照预演的：`RELEASE_PREV` 是 `w55-rel080/out-1/stage`，
  程序包 `w10/apps-sc3g-deck-pdf.tgz`，输入 `w85-rel090/inputs`——从第二段预演的那一份硬链接来，加 `h5box-517c89a.tar.gz`，`node/` 三件与发版回归缓存里的逐字节相同）：出两遍，309 与 295 秒
  （stage 103 / 89、finalize 27 / 27、check 179 / 179 秒），`check.sh` 没有 `FAIL`（176 行 `ok`），两个附件、`SHA256SUMS` 与 `archive/` 全部文件逐字节相同，第二遍的输出删了。
  程序包附件 204,544,882 字节（sha256 `309963051d5a188e1b79c7ee63c077491d9dc6031edfe2253a6247efff27bc34`，2,034 个文件成员），源码附件 1,411,942,400 字节
  （sha256 `ab670772037565b6e551da27a9bfb654e3a1caf9b118eb690008758f4abb24fc`，951 个文件成员：比预演多 `h5box-517c89a` 一棵树），`archive/` 173 个文件加 `SHA256SUMS`（`2d81b363…`，与预演相同）。
  `apps/` 150 个文件：`apps-sc3g-deck-pdf.tgz` 的 148 个逐字节相同，加发版回归的 `node.jsexe`、`node-amaro.js`。出附件前后 `w55-rel080/` 的文件名与大小的摘要、两个附件的 sha256 都没有变。
  照 README 的装法核过：c5355b9 的 `git archive` 上用 README 里那条 `tar` 命令解正式的程序包，`demo/apps` 150 个文件；`npm ci`（85 个包，7 秒）与 `npm run build`（合计 29 秒）成功，
  演示镜像 9554 项（带 numpy、pandas）、桌面镜像 6263 项。记录在 `w85-rel090/record/`。
  发布：12-07 01:42（东八），标签 v0.9.0 在 c086812（c5355b9 之后只多一个文档提交，程序包没有再出）；GitHub 上三个附件（dist 发布件 2,160,926 字节、程序包、`SHA256SUMS` 7,038 字节）的字节数与摘要同本机的一致，
  正文与 `record/release-notes-0.9.0.md` 逐字节相同（经过写在 `record/release.txt` 末尾）。发布后 `w85-rel090/` 只留 `inputs/`、`out-1/`、`record/`（`run.sh` 与 release 的 `SHA256SUMS` 收进了 `record/`；
  照 README 核对用的树、脚本那棵树的归档与上传用的副本删了）。下一个版本从 `RELEASE_PREV=w85-rel090/out-1/stage`、`RELEASE_PREV_VERSION=0.9.0` 起，`inputs/` 从这一份硬链接过去再增改。
- 预演 0.9.0（第二段，`w72-rel-prep/`，12-07 00:30–00:41，程序包 `apps-sc3g-deck-pdf.tgz`）：两遍逐字节相同（299 / 292 s，176 行 `ok`、0 `FAIL`），程序包 204,544,612 B（`fc27ed8e…`）、
  源码 1,400,340,480 B（`4c220e87…`，950 个文件成员）。输入在第一段上加 `node/` 三件、`h5box-{8a28436,389b60b}` 与 `toolchain-{8a28436,389b60b}`、两份 crate 清单、9 个 Git 快照、120 个 `.crate` 与 20 份许可原文。
  相对 0.8.0：程序包新增 358 个、去掉 2 个、变了 19 个文件成员，源码附件新增 177 个、去掉 5 个、变了 6 个；`archive/` 比 0.8.0 少 2 个（`idna-1.1.0`、`libc-0.2.189` 被“演示”“PDF”链接，移回源码附件）。
  `check.sh` 新增的“演示”“PDF”检查都在改坏的临时副本上触发了对应的 `FAIL`。
- 预演 0.9.0（第一段，2026-12-06，叠在 0.8.0 上，程序包 `apps-sc3d-frame.tgz`）：两遍逐字节相同（173 / 166 s，146 行 `ok`、0 `FAIL`），程序包 165,255,190 B（`6ed1cc78…`）、源码 1,212,928,000 B（`9187f6db…`）、`archive/` 175 个文件；第二段已取代 `out-1/`。
  第一段 `inputs/` 由 `w55-rel080/inputs/` 复制后增改：`node/` 换为回归缓存 `7cbb94c58c9656e9-103b9acff33a0d0f` 三件，`h5box-src/` 去掉 `h5box-{366d3dc,85545e2,d005a88}.tar.gz` 并新增 `toolchain-{05a16fb,98f684d,560dd10}.tar.gz` 与 `h5box-{05a16fb,560dd10}.tar.gz`，`wheels/` 去掉 `{wordcraft,gridcraft}-cli.crates.txt` 并换成合一后的 `wordcraft.crates.txt`（476 行）与 `gridcraft.crates.txt`（385 行）。
- 预演 0.8.0（已发，工作站 `w53-r-release/`，2026-12-01，叠在 0.7.0 上）：先后用 `apps-sc2a.tgz` 与 `apps-sc2b.tgz` 各预演两遍（176–178 s），第一轮 `pin` 检查拦下 `build-foot.sh` 拆出 `font-libs.sh` 后的 3 处缺漏，
  补齐后两轮均零 `FAIL`、两遍逐字节相同（`apps-sc2b` 预演程序包 180,799,244 B、源码 1,219,348,480 B，`w50-rel070/` 不变）。
- 预演 0.7.0（已发，工作站 `w50-rel070/`，2026-11-29，叠在 0.6.0 上，程序包 `apps-sc1j.tgz`）：三步一次过（227 s），程序包 179,895,574 B、源码 1,205,022,720 B、`archive/` 175 个文件，两遍逐字节相同。
- 预演 0.6.0（已发，工作站 `w48-rel-dry-1/`，2026-11-28，叠在 0.5.0 上，程序包 `apps-sc1g.tgz`）：补齐 `archive/` 沿用、GridCraft `Cargo.lock` 与文档提交引用后三步 215 s 过，程序包 179,844,985 B、源码 1,244,733,440 B。
- 试做 0.5.0（已发，工作站，2026-11-24，叠在 0.4.0 上，程序包 `apps-dk1b.tgz`）：三步 59 s 过（只出了一遍），程序包 114,578,993 B（`apps/` 115 个）、源码 1,102,172,160 B，新加的 `up`/`cargo`/sha256 检查均经负例验证。
- 试做与发版 0.4.0（已发，工作站，2026-11-21，叠在 0.3.0 上，程序包 `apps-d7.tgz`）：试做 56–59 s、两遍逐字节相同（程序包 98,992,937 B、源码 833,515,520 B）；发版后新增 `@NODE_COMMIT@` 替换与文档 `h5box/`／构建记录提交核对。
- **源码附件只略去只进宽松许可程序的组件的源码**（项目所有者 2026-11-21 定、2026-11-24 定范围；v0.4.0 及以前的附件不动）——
  `tools/release` 做了，下一个带程序包的版本起用。
  - 做法：`components.tsv` 的 `omit upstream <组件>`（`upstream/<组件>/` 整个目录，上一版沿用的也算）与 `omit crates <程序>`（只被这些程序链接的
    crate，按 `LICENSES/rust-crates/crates.tsv` 的“linked into”）是唯一标“不附”的地方（`omit upstream` 带第四列许可说明文件的只有内核源码，见下面“三件”）；`stage.sh` 把它们移进 `$RELEASE_OUT/archive/`（同样的
    路径，带 `SHA256SUMS`；留在出附件的机器上，不随 release 发），“组件”一行写“不附”并给上游地址与 sha256，源码附件 `README.md` 的“不附的
    源码”列出它们（`OMITTED`）。构建脚本（`h5box/`）与补丁（`patches/`）照旧全放。`check.sh` 加了：不附的不在源码附件里；“组件”那一行有地址、
    版本、`archive/` 里每个文件（签名除外）的 sha256，`LICENSES/<组件>/` 不空；crate 在 `rust/crates/crates.tsv` 有行、sha256 与存档的相同；
    上一版源码附件（`patches/` 与 `work/skip.list` 除外）与这一版输入的每个源码文件不在源码附件就在 `archive/`（所以要 `RELEASE_PREV`）；
    “文件”表里含不附组件的每一行，许可列与同行各组件在“组件”表的许可列都没有 GPL、MPL、OFL 一类（按名字第一个词对；“组件”表里没有的打印
    `unchecked`）；不附的 crate 的许可表达式只用 `lib.sh` 的 `spdx` 宽松表（MIT、Apache-2.0、BSD-2-Clause、BSD-3-Clause、Unlicense、
    Unicode-3.0，各对着 `LICENSES/rust-crates/` 里一份该许可的原文认过；`/` 按 AND，`WITH` 一律不算）。同一文件里第二类组件的条款怎么读，
    机械核不了，靠下面的归类。
  - 归类（2026-11-24 试做的源码附件 1,101,709,357 字节，逐项；MB 是 10^6 字节）：一个组件只有在它进的每个发出去的文件里都没有 copyleft 的
    部件、自己的许可文件读下来是宽松的、没有分发时给源码的条款时才略去；同一文件里有第二类组件（许可要逐条读的）时，只认 NOTICE 与
    `THIRD-PARTY.md` 写明的那一支（FreeType 按 FTL、Zstandard 按 BSD-3-Clause、Mbed TLS 在 node-native 里按 Apache-2.0），别的算拿不准、照旧附。
    略去 129.5 MB：29 个组件 109.6 MB（Pillow 47.1、numpy 20.9、mesa-demos 14.8、contourpy 13.3、file 2.7、libjpeg-turbo 2.5、OpenJPEG 2.2、
    libpng 1.1、tzdata、Lua、linenoise、ripgrep、fd，与 kiwisolver、cppy、PyYAML、libyaml、MarkupSafe、jiter、pydantic-core、rpds-py 和九个纯
    Python 包），只被 ripgrep、fd、jiter、pydantic-core、rpds-py 链接的 146 个 crate 19.9 MB。许可按 `LICENSES/<组件>/` 的文本认作：MIT-CMU
    （Pillow）、IJG 加 BSD-3-Clause 加 Zlib（libjpeg-turbo）、libpng-2.0、BSD-2-Clause（OpenJPEG、file、linenoise）、BSD-3-Clause 与它的
    捆绑件的 BSD、MIT、Zlib、0BSD、Apache-2.0 OR BSD-3-Clause、NCSA、公有领域（numpy）、三个文件开头的 MIT（mesa-demos）、公有领域
    （tzdata）、MIT（Lua 等）、Unlicense OR MIT（ripgrep）、MIT OR Apache-2.0（fd）。
  - 拿不准而照旧附的（单列，合计 299.4 MB：组件 285.4、crate 14.0）：与 libxkbcommon（许可里有 DEC、HPND 的自由文本）同在一个程序里的 LVGL 111.5、raylib 53.0、
    SDL3 15.7、Rust 标准库 7.0、Dear ImGui 2.2、foot、fcft、tllist、pixman 2.6、Wayland、wayland-protocols、Khronos 头文件、webgpu-headers 1.1、
    wgpu-rs-triangle 与 std 的 119 个 crate 14.0；与 CPython 同在 `python3.wasm` 的 OpenSSL 53.3、SQLite 3.3、XZ Utils 2.8、bzip2 0.8；与
    Node.js 同在 `node.jsexe` 的 Brotli 0.6；与 matplotlib、Qhull 同在的 HarfBuzz 19.5、SheenBidi 2.6、libraqm 0.3、pybind11 0.3；与 lxml 同在的
    libxml2 3.2、libxslt 1.5；自己的许可文件不是单一的宽松许可文本的 OpenSSH 2.4（多段自由文本）、fontTools 1.2（`LICENSE.external` 列着 OFL
    的字体）、regex 0.4（CNRI-Python）、typing-extensions（PSF-2.0）。略去的 129.5 加这 299.4 是 429.0 MB，比上限 431.2 MB 少的 2.2 MB 对不上
    上次逐项的表（那张表不在仓库里）。
  - 发版前一直没下结论的三件（2026-11-24 查，工作站的 15 个工具链镜像 `docker run --rm` 只读）：每个镜像的
    `libclang_rt.builtins.a` 都是 wasi-sdk 34 的 `libclang_rt-34.0.tar.gz`（Dockerfile 自 91c071d 起钉的 sha256 `eee3e634…`）里的那份，库里的
    版本串是 `23.1.0-wasi-sdk (… llvm-project 895aa2c…)`；wasi-sdk-34 的 `src/llvm-project` 子模块正是 895aa2c，它在 llvmorg-23.1.0
    （ea7d852）之前 28 个提交，这 28 个提交没有动 `compiler-rt/`；附着的 23.1.4 与 23.1.0 的 `compiler-rt/lib/builtins` 有一个文件
    （`clear_cache.c`）不同。所以源码附件加了 LLVM 23.1.0 发布包（179,140,728 字节，sha256 与 GitHub 发布页给的 `ab1f0e3e…` 相同）里的
    `compiler-rt/` 目录：`components.tsv` 的 `part` 行，`stage.sh` 按 sha256 认过 `dl/` 里的发布包后用 `lib.sh` 的 `part` 原样抽出、打包成
    `upstream/llvm/llvm-project-23.1.0.src-compiler-rt.tar.gz`（5,077 个成员，按名字排序、属主 0、时间取发布包里这个目录的、`gzip -n -9`；
    4,503,411 字节，`296de024…`，工作站与本机各抽一次逐字节相同），整包放进 `archive/`，`check.sh` 从它再抽一次比对；23.1.4 的整包照旧附
    （libc++ 用它）。各镜像 `linux/version.h` 都是 6.18.63，Dockerfile 自 ab92ce9 起钉 `linux-6.18.63.tar.xz`（`81764a54…`）；内核源码不附
    （`omit upstream linux-uapi Linux-syscall-note`，经 `up` 行进 `archive/`，`pin 8f3a273 Dockerfile LINUX_SHA256` 核对出处，`patches/` 里两个
    `linux-uapi-*.patch` 照旧附）：进程序的只是这些头文件定义的常量、结构体与宏，试做的程序包里 `apps/` 的文件与其中各 tar 包、wheel 的成员共
    11,004 个，其中没有 `linux/`、`asm/`、`asm-generic/` 下的头文件（只有 numpy、lxml 自己的 33 个 `.h`；`check.sh` 每次照此核）。依据是程序包的
    `LICENSES/linux-uapi/Linux-syscall-note`：说明里写着用来“to mark user space API (uapi) header files so they can be included into non GPL
    compliant user space application code”，正文写着“NOTE! This copyright does *not* cover user programs that use kernel services by normal
    system calls - this is merely considered normal use of the kernel, and does *not* fall under the heading of "derived work".”。头文件：g12 起镜像里的
    `webgpu/webgpu.h` 与它的 `LICENSE` 和附着的逐字节相同；Khronos 的头文件不在镜像里，`build-gles.sh` 编时按钉的 sha256 取，与附着的是同一批
    sha256；wali-musl 243ec00 打上 8f3a273 的补丁后，`include/` 与 `arch/{generic,wasm32}/bits` 的 220 个头文件与各镜像 sysroot 里的逐字节相同，只有 `linux/futex.h`（Dockerfile 写明由 UAPI 的那份盖掉）与 w5、w7-ffmpeg（及同一 ID 的 latest、rust:w7-ffmpeg）的 `bits/float.h` 不同，这几个镜像建于 ff4f2ae 加 `wali-musl-ldbl128.patch` 之前，按它们构建记录里的提交（58df833、7651796、b5159b4）的补丁打出来的 `bits/float.h` 与镜像里的相同（w5 的 `bits/alltypes.h` 也不同，是生成的，没有比）；UAPI 头文件由 `make headers` 生成，不能与源码包逐字节比，比的是版本。
  - 试做（工作站，2026-11-25，`RELEASE_INPUTS` 是上一次的输入加上面两个上游包）：三步都过（97、89 s），两遍逐字节相同。程序包附件
    114,575,303 字节（`f157a317…`），`apps/` 115 个文件与上一次试做的逐字节相同；源码附件 976,977,920 字节（`2953dd0a…`），335 个文件；
    `archive/` 183 个文件 464,056,014 字节（略去的 129,530,110、内核源码 155,385,176、LLVM 23.1.0 整包 179,140,728）。新加的检查各在一份
    改坏的副本上看它失败过（`omit upstream zlib`；存档里换掉一个 wheel；删掉存档里一个文件；`omit crates std` 与 `wgpu-rs-triangle`，
    MPL-2.0 的 `fortanix-sgx-abi` 被拦下；`part` 打包的时间改掉一秒；许可说明换成不存在的文件；程序包里放一个 `include/linux/types.h`）。
- 发版当天要人工做的：
  1. 发版的树跑完整套回归（`npm run regress -- full`，程序包就是 `RELEASE_APPS` 那份）之后，把它生成的 `node.jsexe`、`node-amaro.js`、`npm.tar.gz`（`regress:docker`
     缓存的 `programs/<键>/`）放进 `node/`；`stage.sh` 的 `NODE_COMMIT` 改成那棵树的提交、`NODE_SHA256` 改成那份 `node.jsexe` 的 sha256，
     `h5box-src/` 放那棵树的 `h5box-<提交>.tar.gz`；`tools/toolchain` 在 `PATCHES_COMMIT`（现在 389b60b）之后又改过补丁的话，改成最后编进程序包的那个提交。
  2. `RELEASE_APPS` 换成发版回归所用的程序包；它与试做的那份比多了、换了 wheel 或程序时，照上一条改 `components.tsv`、三个文档与输入。
  3. 定日期：`release.sh` 的第二个参数给发版当天（UTC），它是两个附件里每个成员的时间；同样的输入与日期再出一遍，两个附件逐字节相同。
  4. `check.sh` 打出 `CHECK-DONE`（它要 `RELEASE_PREV`：上一版源码附件的每个文件不在这一版里就要在 `archive/`）；release 的 `SHA256SUMS`
     是 `pack:dist` 的那份后接传上去的附件各一行。目前仍是内部版本：源码附件照常出、核对，但不传 release，留在出附件的机器上
     （所有者 2026-11-25 定），它的 sha256 记在同一目录。`$RELEASE_OUT/archive/`（不附的源码与它的 `SHA256SUMS`）留在出附件的机器上，不上传。
     `README-bin.md.in` 把“这一版是内部版本，源码附件没有随 release 上传”写死在模板里：公开发布（源码附件随 release 上传）之前要把这句改回去。
  5. 写发版说明的当天重跑 `npm audit`，照当天的结果写“依赖审计”一条（公告库随时在变）。
  6. 发布之后：本页上面的表按新附件的 `THIRD-PARTY.md` 更新，“相对上一版的改动”一节改写成已发布的说明。
