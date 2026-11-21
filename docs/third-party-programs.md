# release 附带的程序包：组件清单

程序包随 v0.3.0 的 release 重新附带：相对 v0.1.0 的附件（0.2.0 沿用它，没有重编），换了 `unzip.wasm`、`ffmpeg.wasm`（重编）与 `node.jsexe`（按这一版的源码重新生成），别的文件逐字节相同。

v0.3.0 的 GitHub release 带两个附件：`h5box-apps-<版本>.tar.gz`（`demo/apps/` 的预编译程序，装法见 [README](../README.md)）与 `h5box-apps-<版本>-source.tar`（对应源码；v0.1.0 的两个附件仍在 v0.1.0 的 release 里）。下表由 0.3.0 附件里的 `THIRD-PARTY.md` 生成；完整的组件表（上游地址、源码包与 sha256、补丁、许可文件）和构建记录以附件为准。这些程序不入库，也不在浏览器 bundle 里（见 [NOTICE](../NOTICE)）。

| 文件 | 组件与版本 | 许可 | 构建时的提交 |
| --- | --- | --- | --- |
| `busybox.wasm` | BusyBox 1.36.1 | GPL-2.0-only | 58df833 |
| `bash.wasm` | GNU Bash 5.3 + 官方补丁 001–020 | GPL-3.0-or-later | 7651796 |
| `git.wasm` | Git 2.56.1；链 zlib | GPL-2.0-only | b5159b4 |
| `git-remote-http.wasm` | Git 2.56.1；链 curl / libcurl、Mbed TLS、nghttp2、zlib、Expat | GPL-2.0-only | b5159b4 |
| `curl.wasm` | curl / libcurl 8.23.0；链 Mbed TLS、nghttp2、zlib | curl | b5159b4 |
| `tlsproxy.wasm` | h5box 的 tlsproxy；链 Mbed TLS | Apache-2.0 | b5159b4 |
| `ca-certificates.crt` | Mozilla 的 CA 证书包 2026-11-05 | MPL-2.0 | b5159b4 |
| `python3.wasm`、`python3-lib.tar.gz` | CPython 3.14.10；链 OpenSSL、SQLite、zlib | PSF-2.0 | 1578a8d |
| `sqlite3.wasm` | SQLite 3.54.1；链 linenoise | blessing | 1578a8d |
| `node-native.wasmlib` | h5box 的原生库；链 Mbed TLS、Brotli、Zstandard、nghttp2、SQLite | Apache-2.0 | 1578a8d |
| `node.jsexe` | h5box 的 Node.js 运行时；含 Node.js 26.13.1 的 lib/ 与 acorn、minimatch、undici，emnapi、@noble、pako | Apache-2.0（所含部分 MIT 等） | 1eb313c |
| `npm.tar.gz` | npm 11.20.0 | Artistic-2.0 | 1eb313c |
| `ffmpeg.wasm` | FFmpeg 9.0.2；链 OpenH264、libvpx、Opus、libogg、libvorbis、LAME、libwebp、dav1d、zlib、LLVM 的 libc++、libc++abi | LGPL-2.1-or-later | 3582087（见下） |
| `coreutils.wasm` | GNU coreutils 9.12 | GPL-3.0-or-later | ff4f2ae |
| `grep.wasm` | GNU grep 3.12；链 PCRE2 | GPL-3.0-or-later | ff4f2ae |
| `sed.wasm` | GNU sed 4.10 | GPL-3.0-or-later | ff4f2ae |
| `find.wasm`、`xargs.wasm` | GNU findutils 4.11.0 | GPL-3.0-or-later | ff4f2ae |
| `gawk.wasm` | GNU awk 5.4.2 | GPL-3.0-or-later | ff4f2ae |
| `diff.wasm`、`cmp.wasm`、`diff3.wasm`、`sdiff.wasm` | GNU diffutils 3.12 | GPL-3.0-or-later | ff4f2ae |
| `patch.wasm` | GNU patch 2.8.1 | GPL-3.0-or-later | ff4f2ae |
| `tar.wasm` | GNU tar 1.35 | GPL-3.0-or-later | ff4f2ae |
| `make.wasm` | GNU make 4.4.1 | GPL-3.0-or-later | ff4f2ae |
| `xz.wasm` | XZ Utils 5.8.4 | 0BSD | ff4f2ae |
| `zstd.wasm` | Zstandard 1.5.7 | BSD-3-Clause OR GPL-2.0-only | ff4f2ae |
| `jq.wasm` | jq 1.8.2 | MIT AND BSD-2-Clause | ff4f2ae |
| `ps.wasm`、`pgrep.wasm`、`free.wasm`、`uptime.wasm` | procps-ng 4.0.7 | GPL-2.0-or-later | ff4f2ae |
| `file.wasm`、`file-magic.tar.gz` | file 5.48 | BSD-2-Clause | ff4f2ae |
| `tree.wasm` | tree 2.3.2 | GPL-2.0-or-later | ff4f2ae |
| `tput.wasm`、`terminfo.tar.gz` | ncurses 6.6 | X11-distribute-modifications-variant | ff4f2ae |
| `less.wasm` | less 710；链 ncurses | GPL-3.0-or-later OR Less 许可 | ff4f2ae |
| `zip.wasm` | Info-ZIP zip 3.0 + Debian 3.0-16 的补丁 | Info-ZIP | ff4f2ae |
| `unzip.wasm` | Info-ZIP unzip 6.0 + Debian 6.0-31 的补丁、ALT Linux 的 iconv 补丁（取自 Ubuntu 6.0-31ubuntu1）、h5box 的两个补丁（默认字符集、版本行） | Info-ZIP（h5box 的补丁里自有的部分 Apache-2.0 OR MIT） | 3532848 |
| `rsync.wasm` | rsync 3.5.2 | GPL-3.0-or-later | ff4f2ae |
| `ssh.wasm`、`scp.wasm`、`ssh-keygen.wasm` | OpenSSH 客户端 10.6p2 | SSH-OpenSSH | ff4f2ae |
| `column.wasm` | util-linux 的 column 2.42.4 | BSD-3-Clause | ff4f2ae |
| `envsubst.wasm` | GNU gettext 的 envsubst 1.0 | GPL-3.0-or-later | ff4f2ae |
| `tzdata.tar.gz` | IANA 时区数据库 2026f | 公有领域 | ff4f2ae |
| `rg.wasm` | ripgrep 15.2.0；链 crates.io 的 crate、PCRE2、Rust 标准库 | Unlicense OR MIT | ff4f2ae |
| `fd.wasm` | fd 10.5.2；链 crates.io 的 crate、Rust 标准库 | MIT OR Apache-2.0 | ff4f2ae |
| `lua.wasm` | Lua 5.4.6 | MIT | WALI c8a7c99 |
| `vim.wasm` | Vim 9.0；链 ncurses | Vim | WALI a77af44 |

- 每个 C 程序都静态链接 wali-musl（MIT）、compiler-rt builtins（Apache-2.0 WITH LLVM-exception）与 `wali_rt.c`（MIT）；每个 `.wasm` 都经 `tools/prepare-wasm.mjs` 预处理。`lua.wasm`、`vim.wasm` 是 WALI 项目的预编译程序（`tools/fetch-wali-apps.mjs` 取，钉了提交）。
- 相对 0.1.0 换掉的三个。`node.jsexe` 是 v0.3.0 的回归测试在 1eb313c 的树上生成并使用的那一份（`npm run build:node`；`src/nodejs` 自 0.1.0 以来改过，例如 worker_threads 里线程临结束发出的消息不再丢），同时生成的 `npm.tar.gz` 与 0.1.0 的逐字节相同。另两个在镜像 `h5box-toolchain:w10` 上重编：`unzip.wasm` 在 Debian 的补丁之上加了 ALT Linux 的 iconv 补丁（取自 Ubuntu `6.0-31ubuntu1`，Info-ZIP 许可）、h5box 的默认字符集补丁（`tools/toolchain/patches/infozip-unzip-default-charset.patch`，认 GBK 等非 UTF-8 的文件名）与标明改过的版本行的补丁（`infozip-unzip-this-is-h5box-unzip.patch`，Info-ZIP 许可第 3 条），两个 h5box 补丁里自有的部分 `Apache-2.0 OR MIT`；`ffmpeg.wasm` 带上 `ffmpeg-webcodecs.patch` 里 Vorbis 末尾样本的修复（许可不变），构建时的提交 3582087 是这次修复合入 `main` 之前的那个（合入后是 85e3625；源码附件里是 3582087 的 `tools/toolchain/`，它的 Dockerfile 与 w10 镜像一致）。`zip.wasm` 不变（只带 Debian 的补丁；随 unzip 在 w10 上再编一次，预处理后与包里的逐字节相同）。
- 还没有发布的改动（下一个带程序包的 release 更新上表与附件）：`python3.wasm`、`python3-lib.tar.gz` 带上动态装载（能 import 编成共享库的 C 扩展，[dynamic-loading.md](dynamic-loading.md) 的第 3 步）：h5box 的三个补丁 `python-wali-trampoline.patch`、`python-wali-platform.patch`、`python-sum-long-wider-than-ssize_t.patch`（h5box 的部分 `Apache-2.0 OR MIT`，文件仍是 PSF-2.0），`-rdynamic` 链入整份 wali-musl（MIT，许可不变）；在镜像 `h5box-toolchain:w13` 上重编。之后又静态链入 `bz2`、`lzma`、`compression.zstd`
  的三个库（[toolchain.md](toolchain.md) 的 Python 一节）：bzip2 1.0.8 的 libbz2（bzip2-1.0.6 许可，即源码包的 `LICENSE`：Julian Seward 的
  BSD 式许可；sourceware.org 的 `bzip2-1.0.8.tar.gz`，sha256 `ab5a0317…0c4a2269`，有维护者的签名）、XZ Utils 5.8.4 的 liblzma（0BSD，
  `COPYING.0BSD`；源码包同 `xz.wasm`）、Zstandard 1.5.7 的 libzstd（BSD-3-Clause OR GPL-2.0-only，按 BSD-3-Clause 用，`LICENSE`；源码包同
  `zstd.wasm`）。这一行于是是“CPython 3.14.10；链 OpenSSL、SQLite、zlib、bzip2、liblzma、libzstd”，源码附件要加 `bzip2-1.0.8.tar.gz`
  （xz、zstd 的源码包已在），`LICENSES/` 加 bzip2 的 `LICENSE`。
- 还没有发布的改动（续）：`tzdata.tar.gz` 改用 `zic -b fat` 编（同一份 2026f 数据，许可不变）；`unzip.wasm` 的版本行补丁改成
  ZipInfo 的页头留着原作者的署名（“Original by Greg Roelofs and the Info-ZIP group.”），`zip.wasm` 加 h5box 的
  `infozip-zip-this-is-h5box-zip.patch`（照 unzip 的做法标明是 h5box 改过的构建，Info-ZIP 许可第 3 条；补丁里自有的部分 `Apache-2.0 OR MIT`，
  文件仍是 Info-ZIP 许可），两者在 `h5box-toolchain:w10` 上重编。上表的 `zip.wasm` 一行于是是“Info-ZIP zip 3.0 + Debian 3.0-16 的补丁、
  h5box 的版本行补丁”，`unzip.wasm` 一行不变。
- 还没有发布的改动（续）：`python3.wasm` 在 `h5box-toolchain:d7l` 上重编（同一份源码与做法）：链入的 wali-musl 的登记表 256 格，一个进程能装
  255 个库（[dynamic-loading.md](dynamic-loading.md) 的第 7 步；改的是 h5box 自己的 `wali-musl-dlopen.patch`，`Apache-2.0 OR MIT`，许可不变）。
  组件与源码附件不变；这个 `python3.wasm` 要配同一版起的 dist（旧 dist 上它装不了扩展）。`python3-lib.tar.gz` 与 wheel 不变。
- 还没有发布的改动（续）：程序包加一个目录 `wheels/`（盒里 Python 的 C 扩展包，[dynamic-loading.md](dynamic-loading.md) 的第 4 步；
  不是程序，`mkrootfs --wheels` 按清单装进镜像，见 [images.md](images.md) 的“Python 包”），每个 wheel 由
  `tools/toolchain/wheels/build.sh` 从钉了 sha256 的 sdist 在 `h5box-toolchain:w13` 上编出，扩展经 `tools/prepare-wasm.mjs` 预处理，
  另有一份 `SHA256SUMS`。许可以 sdist 里的许可文件为准，逐个核对过（wheel 的 `.dist-info/licenses/` 里带着它们）：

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
  FTL；FTL 要求在文档里写明用了 FreeType（NOTICE 的一句），libjpeg 的 IJG 许可要求写明“基于 Independent JPEG Group 的工作”（同上）。
  lxml 的 `LICENSES.txt` 本来就有它官方 wheel 所带的 zlib、libxml2、libxslt、libexslt 的许可（另列了 libiconv：这个 wheel 不带它）。

  pandas 的捆绑件（sdist 的 `LICENSES/` 与 `subprojects/fast_float-8.2.10/`，wheel 的 `.dist-info/licenses/` 带着其中 `pyproject.toml`
  列出的那些）：khash（klib，MIT）、ujson（BSD-3-Clause，其中数字解码源自 TCL 的许可、ASCII 变换源自 MODP_ASCII 的 BSD-3-Clause）、
  NumPy 的 datetime 代码（BSD-3-Clause）、musl 的片段（MIT）、Bottleneck 的滚动窗口算法（BSD-2-Clause）、dateutil 的解析代码（同 python-dateutil 的 `LICENSE`）、
  packaging 的版本比较（Apache-2.0）、CPython 的片段（PSF-2.0）、pyperclip（BSD-3-Clause）、SAS 读取的 sas7bdat 与 haven（MIT）、
  StatsBase.jl（MIT）、pyupgrade（MIT）、xsimd（BSD-3-Clause；wasm32 上不编，只在 x86-64、aarch64 上用）、fast_float 8.2.10
  （Apache-2.0 OR BSL-1.0 OR MIT 任选）、`np_datetime.c` 里日期换算所改编的 Neri 与 Schneider 的算法（MIT，sdist 的
  `LICENSES/NERI_SCHNEIDER_LICENSE`；上游的 `license-files` 没列它，`pandas-neri-schneider-license.patch` 把它列进去，wheel 里带着）。

  每个扩展都以侧模块的形式链 compiler-rt builtins（Apache-2.0 WITH LLVM-exception），libc 用的是 `python3.wasm` 里的 wali-musl（MIT）。
  编出的 wheel 里的 `.pyc` 是 `build.sh` 用构建机的 CPython 3.14.10 从各包自己的 `.py` 编的，许可同那些源文件。
  源码附件要带 sdist 与 C 库的发布包（libyaml；Pillow 的 libjpeg-turbo、libpng、FreeType、libwebp、OpenJPEG、zlib；lxml 的 libxml2、libxslt；
  地址与 sha256 在各自的配方里）和 `tools/toolchain/wheels/`（Pillow 用到 `tools/toolchain/ffmpeg/sjlj.c`）；python-dateutil 与 six 是 PyPI
  上的 wheel 加上 `.pyc`（11-21 起，同编出的 wheel），源码附件带它们的 sdist（python-dateutil-2.9.0.post0.tar.gz sha256 `37dd5420…a0ad3`、six-1.17.0.tar.gz
  `ff70335d…932a81`）。kiwisolver 与 contourpy 在 `h5box-toolchain:d6x` 上以 C++ 异常编（[dynamic-loading.md](dynamic-loading.md) 的
  第 5 步）；cppy 与 pybind11 只有头文件，编进了扩展而没有单独的文件，它们的许可文本 wheel 里没带（`.dist-info/licenses/` 只有各包自己的
  `LICENSE`），附件的许可清单要列上，源码附件带它们的发布包（cppy-1.3.1-py3-none-any.whl sha256 `7ca132b6…404717`、
  pybind11-3.1.0-py3-none-any.whl `b8488090…7dd0`）。
- 还没有发布的改动（续）：`wheels/` 加 Rust（PyO3）写的扩展与 pydantic 一族（[dynamic-loading.md](dynamic-loading.md) 的第 6 步）。
  jiter、pydantic-core、rpds-py 由 `tools/toolchain/wheels/build.sh` 在 `h5box-toolchain-rust:w12` 上从钉了 sha256 的 sdist 编出（crate 按
  sdist 的 `Cargo.lock` 从 crates.io 取，Rust 标准库随之从镜像的 rust-src 编进每个扩展），其余是 PyPI 上发布的 wheel 加上 `.pyc`（11-21 起；别的条目原样）：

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
  回溯桩（h5box 自有，`Apache-2.0 OR MIT`），libc 用的是 `python3.wasm` 里的 wali-musl（MIT）。wheel 的 `.dist-info/licenses/` 带着各自的
  许可文件，`.dist-info/sboms/` 是 maturin 写的 crate 清单。源码附件要带三个 sdist（地址与 sha256 在各自的配方里）、链入的 crate 的原包（构建时
  取进 `$PYTHON_SRC/cargo-home`，同 rg、fd 的 `rust/crates/`）与四个纯 Python 包的 sdist（pydantic-2.14.4.tar.gz sha256 `7c19f1d4…414ba`、
  annotated_types-0.8.0.tar.gz `13b2beaa…64cab7`、typing_extensions-4.16.0.tar.gz `dc983d19…1a43e5`、typing_inspection-0.4.5.tar.gz
  `7f16c411…120c7`），`LICENSES/` 加这些许可与 crate 的清单。
- 还没有发布的改动（续）：`wheels/` 加 matplotlib 与它要的四个纯 Python 包（[dynamic-loading.md](dynamic-loading.md) 的第 5 步）；
  纯 Python 的 wheel（这四个与上面的 python-dateutil、six、pydantic 一族）一律是 PyPI 上发布的 wheel 加上 `build.sh` 编的 `.pyc` 与它们在
  `RECORD` 里的行，别的条目与发布的逐项相同。matplotlib 由 `build.sh` 在 `h5box-toolchain:d6x` 上从钉了 sha256 的 sdist 编出（C++ 异常），
  它的 C/C++ 库走它自己的 meson 子项目（发布包钉 sha256，补丁是 sdist 里的 `subprojects/packagefiles/`）：

  | 文件 | 组件与版本 | 许可 |
  | --- | --- | --- |
  | `matplotlib-3.11.2-cp314-cp314-linux_wasm32_wali.whl` | matplotlib 3.11.2（带 Agg 2.4、DejaVu、STIX、Computer Modern（BaKoMa）、Last Resort 等字体与色表）；h5box 的补丁 `matplotlib-no-tkagg.patch`、`matplotlib-long-wider-than-size_t.patch`，编进 pybind11 3.1.0 的头文件（打 `pybind11-long-wider-than-ssize_t.patch`）；静态链入 FreeType 2.14.3（带 BDF、PCF 驱动与自带的 gzip，不带 libpng、Brotli、bzip2）、HarfBuzz 14.1.0、libraqm 0.10.5、SheenBidi 3.0.0、Qhull 8.0.2（matplotlib 的 `qhull-143.patch`）、h5box 的 `ffmpeg/sjlj.c` 与 LLVM 的 libc++、libc++abi、libunwind（带 WebAssembly 异常、位置无关的那份） | matplotlib 的许可（PSF 式，`LICENSE/LICENSE`）与 `LICENSE/` 里捆绑件的许可（字体：DejaVu 的 Bitstream Vera 式与公有领域（`mpl-data/fonts/ttf/LICENSE_DEJAVU`）、STIX 与 Last Resort 的 OFL-1.1、Computer Modern 的 BaKoMa 许可；色表：ColorBrewer 的 Apache-2.0 式、Yorick 的 BSD 式；Solarized、Qt4 编辑器的 MIT，JSXTools 的 CC0-1.0；AMS、Courier 10 的只管测试数据，不在 wheel 里）、Agg 2.4（`extern/agg24-svn/src/copying`，留版权声明即可）；FreeType 按 FTL（`LICENSE.TXT` 让在 FTL 与 GPL-2.0 之间二选一，`docs/FTL.TXT`；BDF、PCF 驱动是 X11 式的许可）；HarfBuzz MIT（“Old MIT”，`COPYING`）；libraqm MIT（`COPYING`）；SheenBidi Apache-2.0（`LICENSE`）；Qhull 自己的许可（`COPYING.txt`：随每份拷贝附它的全文，改过的要写明谁、何时、为何改）；pybind11 BSD-3-Clause；libc++ 等 Apache-2.0 WITH LLVM-exception；h5box 的 `sjlj.c` 与补丁里自有的部分 Apache-2.0 OR MIT（补丁改的文件仍是原来的许可） |
  | `cycler-0.12.1-py3-none-any.whl` | cycler 0.12.1 | BSD-3-Clause（`LICENSE`） |
  | `fonttools-4.68.0-py3-none-any.whl` | fontTools 4.68.0（不带编译模块的那个 wheel） | MIT（`LICENSE`）；`LICENSE.external` 列的 Adobe 的字形表（BSD-3-Clause）、cu2qu（Apache-2.0）、取自 PyFilesystem2 的代码（MIT）；它提到的测试字体（OFL）不在 wheel 里 |
  | `packaging-26.3-py3-none-any.whl` | packaging 26.3 | Apache-2.0 OR BSD-2-Clause（`LICENSE`、`LICENSE.APACHE`、`LICENSE.BSD`） |
  | `pyparsing-3.3.3-py3-none-any.whl` | pyparsing 3.3.3 | MIT（`LICENSE`） |

  matplotlib 的 wheel 照它在 PyPI 上的 wheel 的做法，把捆绑件的许可接在 `LICENSE` 后面（`.dist-info/LICENSE`，METADATA 的 `License` 同）：
  sdist 的 `LICENSE/` 里的各个、Agg 的 `copying`、FreeType 的 `FTL.TXT` 与 BDF、PCF 驱动的说明、Qhull 的 `COPYING.txt`（sdist 的 `LICENSE/`
  没有它）与 `qhull-143.patch` 四处改动的说明（谁、何时、为何），并写明 FreeType 按 FTL（NOTICE 的一句同 Pillow）。源码附件要带 matplotlib 的
  sdist（sha256 `cec59631…9ea4`）、五个库的发布包（地址与 sha256 在 `matplotlib.sh` 里）、pybind11 的 wheel（`b8488090…7dd0`）与四个纯 Python
  包的 sdist（cycler-0.12.1.tar.gz `88bb128f…01eb1c`、fonttools-4.68.0.tar.gz `73294e23…4a7a5d`、packaging-26.3.tar.gz `94edc256…4aed79`、
  pyparsing-3.3.3.tar.gz `928ae7e2…397d36`），`LICENSES/` 加这些许可。
- 发新版时：按 `tools/toolchain/` 的脚本重编或沿用，更新附件里的清单与本表；GPL、LGPL、MPL 的组件必须在同一个 release 里附对应源码。

## 出附件：`tools/release/`

```sh
RELEASE_OUT=<出附件的目录> RELEASE_PREV=<上一个带程序包的 release 的 stage/> RELEASE_APPS=<这一版回归所用的程序包.tgz> \
  RELEASE_INPUTS=<node/、h5box-src/、dl/ 所在的目录> tools/release/release.sh <版本> [<日期 YYYY-MM-DD>]
```

- `release.sh` 依次跑 `stage.sh`（把两个附件摆在 `$RELEASE_OUT/stage/`：上一版没变的文件是硬链接，所以与 `RELEASE_PREV`
  在同一个文件系统；换掉的程序、回归生成的 `node.jsexe`、文档、源码附件加的文件；核对重编的程序所用的源码包与补丁在源码附件里、
  sha256 与构建脚本钉的一致）、`finalize.sh`（各附件的 `SHA256SUMS`，打包：属主 0、日期作每个成员的时间、硬链接存成文件，
  再写两个附件的 `SHA256SUMS`）、`check.sh`（照下载者那样解开、`sha256sum -c`、核对清单与 `apps/`）。不上传；要 GNU tar、gzip、
  xz、sha256sum。
- `RELEASE_INPUTS`：`node/`（这一版回归生成并用过的 `node.jsexe`、`npm.tar.gz`，在 `regress:docker` 的缓存里）、`h5box-src/`
  （重编的程序所在提交的 `git archive --prefix=toolchain-<提交>/ <提交> tools/toolchain` 与整棵树的 `h5box-<提交>.tar.gz`）、`dl/`
  （上一个源码附件里没有的上游文件）。
- 附件里的三个文档是 `tools/release/THIRD-PARTY.md.in`、`README-bin.md.in`、`README-src.md.in`（每次发版手改，`@VERSION@`、
  `@NFILES@` 由 `stage.sh` 填）；换了哪些程序、它们的提交、源码附件加什么、核对什么写在 `stage.sh` 里。现在的内容是 v0.3.0 的
  （在 v0.1.0 上换 `unzip.wasm`、`ffmpeg.wasm`、`node.jsexe`）：拿 v0.1.0 的 `stage/`、v0.3.0 回归所用的程序包与输入、日期 2026-11-20 重跑，
  两个附件与 release 上的逐字节相同。下一个带程序包的 release 要按它换的东西改 `stage.sh` 与这三个文档。
