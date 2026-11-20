# release 附带的程序包：组件清单

程序包仍是 v0.1.0 那个 release 的附件：0.2.0 没有重编任何程序，也不重复附带（进程序包的源码自 0.1.0 起没有改动）。

v0.1.0 的 GitHub release 带两个附件：`h5box-apps-<版本>.tar.gz`（`demo/apps/` 的预编译程序，装法见 [README](../README.md)）与 `h5box-apps-<版本>-source.tar`（对应源码）。下表由 0.1.0 附件里的 `THIRD-PARTY.md` 生成；完整的组件表（上游地址、源码包与 sha256、补丁、许可文件）和构建记录以附件为准。这些程序不入库，也不在浏览器 bundle 里（见 [NOTICE](../NOTICE)）。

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
| `node.jsexe` | h5box 的 Node.js 运行时；含 Node.js 26.13.1 的 lib/ 与 acorn、minimatch、undici，emnapi、@noble、pako | Apache-2.0（所含部分 MIT 等） | a182912 |
| `npm.tar.gz` | npm 11.20.0 | Artistic-2.0 | a182912 |
| `ffmpeg.wasm` | FFmpeg 9.0.2；链 OpenH264、libvpx、Opus、libogg、libvorbis、LAME、libwebp、dav1d、zlib、LLVM 的 libc++、libc++abi | LGPL-2.1-or-later | 5dc04dd |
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
| `zip.wasm` | Info-ZIP zip 3.0 | Info-ZIP | ff4f2ae |
| `unzip.wasm` | Info-ZIP unzip 6.0 | Info-ZIP | ff4f2ae |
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
- 还没有发布的改动（下一个带程序包的 release 更新上表与附件）：`unzip.wasm` 加了 ALT Linux 的 iconv 补丁（取自 Ubuntu `6.0-31ubuntu1`，Info-ZIP 许可）与 h5box 的默认字符集补丁（`tools/toolchain/patches/infozip-unzip-default-charset.patch`，h5box 的部分 `Apache-2.0 OR MIT`），认 GBK 等非 UTF-8 的文件名；`ffmpeg.wasm` 带上 `ffmpeg-webcodecs.patch` 里 Vorbis 末尾样本的修复（许可不变）。两个都在镜像 `h5box-toolchain:w10` 上重编。
- 发新版时：按 `tools/toolchain/` 的脚本重编或沿用，更新附件里的清单与本表；GPL、LGPL、MPL 的组件必须在同一个 release 里附对应源码。
