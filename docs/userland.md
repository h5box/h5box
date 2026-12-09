# GNU 用户态

> 现状：默认系统为 BusyBox（350 个 applet），不认 AI 代理常写的 GNU/Debian 扩展（如 `grep -P`/`--include`、`find -printf`、`date -d`、`sort -V`、`sed -i -E`、`xargs -P`）。完整 GNU 工具与常用命令在 [`tools/userland.mjs`](../tools/userland.mjs) 登记并由 [`tools/mkrootfs.mjs`](../tools/mkrootfs.mjs) 装入镜像、首次运行按需下载；各包固定版本、上游 URL 与 sha256 见 `tools/toolchain/build-*.sh`（Rust 见 `tools/toolchain/rust/build-{ripgrep,fd}.sh`），完整许可附件与构建提交见 [third-party-programs.md](third-party-programs.md)，C/Rust 通用工具链与 `sc3` 去 Asyncify 见 [toolchain.md](toolchain.md)、[toolchain-rust.md](toolchain-rust.md)。

## 装了什么

体积为当前程序包（`apps-sc3o-photo.tgz`，字节）预处理后大小与 `gzip -n -9`；标注 `sc3` 的 9 项已在 `h5box-toolchain:sc3`（`rg`/`fd` 用 `-rust:sc3`）重编去 Asyncify，其余仍为 `h5box-toolchain:w10` 产物。“首次下载”为 `w10` 演示镜像覆盖该文件的存储块之和（含相邻共享首尾块，故小文件也占 1–2 块）。

| 程序与版本 | 许可 | 预处理后 / `gzip -n -9` | 首次下载（`w10`） |
| --- | --- | ---: | ---: |
| GNU coreutils 9.12（101 命令多调用） | GPL-3.0-or-later | 2,349,282 / 859,636 | 972,229 |
| GNU grep 3.12（含 PCRE2 10.49，BSD-3-Clause WITH PCRE2-exception） | GPL-3.0-or-later | 669,509 / 193,511 | 253,572 |
| GNU sed 4.10（`sc3`） | GPL-3.0-or-later | 294,761 / 92,448 | 282,037 |
| GNU findutils 4.11.0（`find`、`xargs`） | GPL-3.0-or-later | 564,412 / 191,830 · 143,603 / 54,447 | 278,339 · 185,040 |
| GNU awk 5.4.2 | GPL-3.0-or-later | 1,315,713 / 445,259 | 553,925 |
| GNU diffutils 3.12（`diff`、`cmp`、`diff3`、`sdiff`） | GPL-3.0-or-later | `diff` 334,580 / 123,600 等四 | 224,370 等 |
| GNU patch 2.8.1（`sc3`） | GPL-3.0-or-later | 209,888 / 84,143 | 171,417 |
| GNU tar 1.35 | GPL-3.0-or-later | 975,159 / 418,419 | 572,447 |
| GNU make 4.4.1（`sc3`） | GPL-3.0-or-later | 286,862 / 113,272 | 300,341 |
| XZ Utils 5.8.4（`sc3`） | 0BSD | 282,551 / 117,539 | 197,935 |
| Zstandard 1.5.7 | BSD-3-Clause（双许可取 BSD） | 814,216 / 233,989 | 296,432 |
| jq 1.8.2（含 Oniguruma，BSD-2-Clause） | MIT | 1,041,822 / 345,649 | 419,161 |
| procps-ng 4.0.7（`ps`、`pgrep`［`sc3`］、`free`、`uptime`） | GPL-2.0-or-later（libproc2 LGPL-2.1+） | `ps` 260,667 / 88,800；`pgrep` 309,105 / 77,090 等四 | 190,592 等 |
| file 5.48（含 `file-magic.tar.gz`） | BSD-2-Clause | 398,403 / 146,811（数据 464,345） | 219,468 + 464,345 |
| tree 2.3.2 | GPL-2.0-or-later | 130,819 / 51,890 | 99,473 |
| Info-ZIP zip 3.0（`sc3`，Debian + h5box 补丁） / unzip 6.0（Debian + iconv + h5box 补丁） | Info-ZIP（BSD 式） | 249,083 / 96,585 · 371,400 / 210,232 | 265,092 · 271,143（改版本行前） |
| less 710（链 ncurses） | GPL-3.0-or-later OR Less | 557,409 / 189,681 | 280,703 |
| ncurses 6.6（`tput`［`sc3`］+ 13 种终端 `terminfo.tar.gz`） | X11（MIT 式） | 114,956 / 47,242（数据 6,563） | 210,380 + 6,563 |
| rsync 3.5.2（自带 zlib、popt） | GPL-3.0-or-later | 1,082,825 / 472,436 | 555,180 |
| OpenSSH 10.6p2（仅客户端：`ssh`、`scp`、`ssh-keygen`） | BSD 式 | `ssh` 1,373,575 / 472,112 等三 | 653,707 等 |
| util-linux column 2.42.4（含 libsmartcols） | BSD-3-Clause（库 LGPL-2.1+） | 180,090 / 66,563 | 101,066 |
| GNU gettext envsubst 1.0 | GPL-3.0-or-later | 58,250 / 24,210 | 124,383 |
| ripgrep 15.2.0（含无 JIT PCRE2 10.49，`sc3`） | Unlicense OR MIT | 3,914,302 / 1,254,558 | 1,820,949 |
| fd 10.5.2（`sc3`） | MIT OR Apache-2.0 | 2,888,755 / 972,719 | 1,490,769 |
| IANA tzdata 2026f（`zic -b fat`，`/usr/share/zoneinfo`） | 公有领域 | `tzdata.tar.gz` 178,811（slim 114,476） | 按时区单文件 |

> 注：`pgrep` 经 `sc3` 重编后因 `numa_init` 链入 95 KB 全零 `__h5box_dl_registry` 且免 Asyncify 不跑 `memory-packing`，未压缩增 55 KB 但 `gzip -9` 反降（见 [third-party-programs.md](third-party-programs.md)）。源码出处：GNU 来自 `ftp.gnu.org`（钉哈希前经 `gnu-keyring.gpg` 验签），`tzdata`（`data.iana.org`）与 `file`（`astron.com`）经作者签名核对，`jq`/`xz`/`rsync`/`PCRE2`/`zstd` 来自 GitHub 发布页，`procps-ng` 来自 SourceForge，`Info-ZIP` 来自 SourceForge（另配 `deb.debian.org` 与 Ubuntu Launchpad 的 `debian/` 包），`less` 来自 `greenwoodsoftware.com`，`tree` 来自 `oldmanprogrammer.net`，`OpenSSH` 来自 `cdn.openbsd.org`，`util-linux` 来自 `cdn.kernel.org`，`rg`/`fd` 来自 `crates.io`；脚本钉死 sha256，同源码双编逐字节一致（`rg`/`fd` 跨两个不同源码目录亦逐字节相同）。

**没有的**：coreutils 的 `stdbuf`（需 `LD_PRELOAD` 共享库）及默认不装的 `arch`/`hostname`/`kill`/`uptime`/`chcon`/`runcon`（BusyBox 有前四个，`uptime` 由 procps 给）；findutils 的 `locate`；procps 的 `top`/`watch`（用 BusyBox）；`getconf`/`locale`（glibc 工具，musl 与 BusyBox 均无）；gzip 的 `zgrep`/`zdiff` 等脚本（BusyBox `zcat`/`gunzip` 在）；OpenSSH 服务器；perl、C 编译器。

## 构建

共用交叉框架见 `tools/toolchain/gnu.sh`（关 gnulib `sigsegv` 恢复、交叉缓存与 `signature mismatch` 门禁），预处理见各脚本开头与 [toolchain.md](toolchain.md#预处理与运行)（`node tools/prepare-wasm.mjs … -O`，数据包不预处理），当前 `h5box-toolchain:sc3` 镜像与 WALI 64 位 `long` 补丁（`findutils`、`jq`/Oniguruma、`tree`、`procps-ng`）见 [toolchain.md](toolchain.md#现在的镜像h5box-toolchainsc3) 与 [坑](toolchain.md#坑)，`posix_spawn` 机制见 [architecture.md](architecture.md#架构)。实测耗时（2 核）：`build-coreutils.sh` 约 35 秒、其余 C 包每个 5–30 秒，`coreutils.wasm` 预处理（`-O`）约 1 分钟。各包特有的取舍与坑：

- **coreutils**：以 `--enable-single-binary=symlinks` 合一；禁 `prctl`（否则多调用程序把进程名设成完整 `argv[0]` 如 `/usr/bin/sleep`，导致 `pgrep -x sleep` 找不到，而内核已按程序文件名设 `comm`）与 `vmsplice`（内核无 `vmsplice`；现行内核已补 `splice`，`build-coreutils.sh` 头注释仍沿用旧说法）；`LIBS=-lc-printscan-long-double` 现链空归档（`w12` 起 `libc.a` 全局开启 `long double` 格式化）。
- **C 标准与三参 `main`**：clang 23 默认 C23，`xz` 遇 `wali-musl` 无原型 GNU `basename` 声明须用 `-std=gnu17`，Info-ZIP 含 K&R 定义须用 `-std=gnu89`；`make` 三参 `main(argc, argv, envp)` 链不上，`patches/make-main-two-args.patch` 借其 z/OS 分支改用两参 + `environ`。
- **功能裁剪与构建机依赖**：**OpenSSH** 用 `--without-openssl`（`ssh -V` 显示 without OpenSSL），仅支持 ed25519（含 mldsa44 混合）、curve25519/sntrup761x25519/mlkem768x25519 密钥交换、chacha20-poly1305 与 aes-ctr，**无 RSA/ECDSA 密钥、无 aes-gcm、无压缩**（兼容 OpenSSH 8.5+ 默认，老服连不上）；**rsync** 用自带 zlib/popt，关 OpenSSL/xxhash/zstd/lz4/libidn2/IPv6；**column** 无独立 `--enable` 开关，脚本在 `--disable-all-programs` 后按 Makefile 手动编链 `libsmartcols`/`libtcolors`；**file**（关 `-z` 解压）与 **ncurses**（13 种终端，搜 `/usr/share/terminfo`、`/etc/terminfo`、`/lib/terminfo`，`less` 链它）均须先给构建机编同版 `file`/`tic` 生成数据包；**tzdata** 须用同版构建机 `zic -b fat`（同 Debian；默认 slim 的 32 位表为空，会令 `python-dateutil 2.9` 的 `tz.gettz()` 全退回 UTC，见 [images.md](images.md#python-包)）。
- **Info-ZIP 安全补丁与第 3 条标明**：zip 3.0 / unzip 6.0 叠加 Debian 补丁系列（`3.0-16` 17 个、`6.0-31` 34 个：修 CVE-2014-8139 至 CVE-2022-0530、zip 炸弹与 `zip -TT` 命令注入）与 Debian 宏（ISO 日期等）；因既非 Info-ZIP 也非 Debian 发布，按 Info-ZIP 许可第 3 条打 `patches/infozip-{zip,unzip}-this-is-h5box-*.patch` 在 `-v`、用法页与 `zipinfo` 页头标明由 h5box 修改并将问题反馈改为分发方（无地址），保留原作者署名与 `zip -L` 许可原文。

### unzip 与别的字符集的文件名

未置 UTF-8 标志（通用位 11）的 zip 包不标明文件名编码（中文 Windows 用 GBK，日文用 Shift_JIS，Linux/macOS 常写无标志 UTF-8）。盒内非 UTF-8 字节经 PEP 383 `surrogateescape`（`src/shared/codec.ts`）往返保真、不碰撞，但 UTF-8 解码与界面会显示为 U+FFFD。`build-infozip.sh` 叠打 ALT Linux iconv 补丁（取自 Ubuntu `6.0-31ubuntu1`）与 `patches/infozip-unzip-default-charset.patch`（链入 musl 转码表使 `unzip.wasm` 增大约 150 KB）：

- **选项与默认回退**：`-O <字符集>` 管 DOS/Windows/OS/2 包（按 version made by：FAT/HPFS/NTFS），`-I <字符集>` 管别处做的包；`zipinfo`（`unzip -Z`）、`unzip -l` 与 `UNZIP` 环境变量均生效；字符集不认或转不通则保留原字节。带 UTF-8 标志的始终按 UTF-8（给了 `-O`/`-I` 也优先标志，`-UU` 除外）；带 Unicode Path 字段（`0x7075`）照旧优先；未给字符集时合法 UTF-8 原样，否则按 **GB18030** 解，解不通原样（取代 ALT 补丁在 UTF-8 区域猜 CP866 的行为）。
- **非简体中文包必显式传参**：日文 `unzip -O shift_jis`、繁中 `unzip -O big5`、韩文 `unzip -O euc-kr`（Unix 打的用 `-I`）；不给时按 GB18030 解成乱码汉字。
- **musl 1.2.3 iconv 范围与坑**（大小写与 `-`/`_` 不计）：支持 GB18030、GBK、GB2312、BIG5（CP950/BIG5-HKSCS）、SHIFT_JIS（SJIS）、EUC-JP、ISO-2022-JP、EUC-KR（CP949）、CP437/850/866/1047/1250–1258、ISO-8859-1..16、KOI8-R/U、TIS-620、UTF-8/16；补丁额外把 musl 缺的 `CP936`/`MS936`/`WINDOWS-936` 映为 `GBK`、`CP932`/`MS932`/`WINDOWS-31J` 映为 `SHIFT_JIS`。**不认**：EUC-CN、HZ、UHC、JOHAB、ISO-2022-KR、CP852/855/857/860–865/869/874、UTF-7、MACINTOSH、VISCII 等。
- **限制与安全**：转码在 `do_string` 完成，Info-ZIP 的 `../` 与绝对路径剥离作用在转码后名字上（涵盖 GBK 与 EBCDIC `cp1047` 转出的 `../`/`/`）；短 GBK 名偶尔恰好合法 UTF-8（如单个“某”）时需显式 `-O gbk`；musl 1.2.3 对 GB18030 四字节非 BMP 字符（emoji、扩展 B 汉字）解码有误（GBK 无四字节）；只转文件名与注释，不转文件内容。
- **配套**：盒内 `zip` 对非 ASCII 名字置 UTF-8 标志（位 11，带 UT/ux、无 `0x7075`），Windows 资源管理器与 7-Zip 可认；**不改**：`busybox unzip`（无 `-O`）与 Python `zipfile`（无标志默认 CP437，3.11+ 传 `metadata_encoding='gbk'` 或 `python3 -m zipfile --metadata-encoding gbk`）。

## 交付：按需下载的程序登记表

- **合并 `/usr` 覆写与模块复用**（`tools/userland.mjs` `ON_DEMAND` → `tools/mkrootfs.mjs`）：除放进 `/usr/bin/<app>` 与加软链/脚本/数据包外，把 BusyBox 或 toolbox 在 `/bin`、`/sbin`、`/usr/sbin` 的同名软链改指 `/usr/bin/<命令>`，使绝对路径与 `PATH` 均走完整版；其余 applet 与 `busybox <applet>` 照旧走 BusyBox。加载器按 inode 缓存编译结果（`src/kernel/loader.ts`），多调用程序经不同链接只编译一次。`ON_DEMAND` 同时登记 `ffmpeg`（`ffprobe`）、桌面程序（受 `mkrootfs` `NAMED_ONLY` 过滤，见 [images.md](images.md#程序选择依赖与取舍)）与字体层；含任一支持 `ctl` 的桌面程序时，同文件 `officeCtlEntries` 放 `/usr/share/doc/h5box/office-ctl.md` 及（仅带 BusyBox/bash 时）`/usr/bin/ctl`（见 [craft-onebin.md](craft-onebin.md)）。
- **为何进镜像不拖慢启动（实测）**：镜像启动只读头和索引、文件按 256 KiB 块首读下载进 Cache API（[architecture.md](architecture.md#根文件系统镜像)）。引入 GNU 用户态与 `rg`/`fd` 时（`ff4f2aeb` 演示镜像）：条目 `5,349 → 6,190`、索引 `62,069 → 71,499 B`、镜像增 `9.6 MB`；为此 `HEAD_PROBE`（`src/shared/image-head.ts`）从 64 KiB 扩至 256 KiB，索引落在首块内仍 1 次请求（超长再补 1 次），顺带多读的紧随数据正好是启动必读的 `/bin/busybox` 开头（现行全量镜像见 [architecture.md](architecture.md#默认系统)）。Chromium 本机服实测首次 `coreutils --version` 124 ms / 取 1.00 MiB，热跑 31 ms（与 BusyBox 同档）。
- **有意替身与 `/etc/h5box/agent.md`**（`shims`、`agentNotes`）：为防 agent 习惯性执行盒内无效命令只得 `command not found`，`sudo` 剥离选项保留 `VAR=值` 直接执行（盒内一切以 root 运行）；包管理器、容器与服务管理器替身打印两行替代指引并退 1（按镜像是否含 `python3`/`node`/`sqlite3` 动态裁剪提示，不覆盖已有同名程序）。`/etc/h5box/agent.md` 由 `mkrootfs` 按实际装入的程序生成并原样拼入 agent 系统提示（单测守 `< 45`、集成测守 `< 60` 行），无 BusyBox/bash 时写明 shell 工具不可用，含 `node` 时注明须宿主开 `jsExecutables` 否则 `Permission denied`。

## 与 Debian 的不同

- **区域设置（musl）**：无多语言消息与本地化排序；字符一律按 UTF-8 解码，**C 区域亦然**（`printf 'é\n' | wc -m` 得 2，Debian C 区域得 3；`tree` 据此画 UTF-8 框线）。
- **定时器与零拷贝**：`timeout` 因 `timer_create` 返 `ENOSYS` 静默改用 `alarm()`（超时退出码仍 124）；内核已实现 `splice(2)`，仅无 `vmsplice(2)`。
- **文件系统块数**：memfs `st_blocks` 按整 4 KiB 页以 512 B 计（同 tmpfs/ext4），目录 `st_size = 4096`、`st_blocks = 8`，`du`/`ls -s`/`stat %b` 与 Linux 一致。
- **`/proc` 字段与权限（[security/kernel-review.md](security/kernel-review.md) K19）**：
  - `/proc/<pid>/status` 现输出 **18 个字段**（含 `VmPeak`/`VmHWM` 与 `SigQ`/`SigPnd`/`ShdPnd`/`SigBlk`/`SigIgn`/`SigCgt`，较 Linux ~55 项仍缺能力、命名空间、`Seccomp` 等）；`/proc/sys/kernel/pid_max` 为 `4194304`，`ps` 的 PID 列宽据此对齐。
  - `/proc/<pid>/` 下各项属进程有效 uid/gid；`environ`/`environ.wali` 为 `0400`，`fd/` 为 `0500`；`cwd`/`root`/`exe`/`fd/<n>` 仅 root 或三项 uid/gid 全匹配者可读跟（Linux ptrace 检查），否则 `EACCES`。
  - 经 `fd/<n>` 打开（无论是否带 `O_CREAT`，`src/kernel/fs/vfs.ts` `reopen`）绝不给超出本次请求的权限：有路径的按路径重开；无路径的 memfd 经 DAC 后同 inode 新开、管道按方向新开一端；`O_PATH` 只给路径；无 inode 对象（套接字、宿主捕获的 stdio）仅当请求读写不超原句柄时返原句柄，否则 `EACCES`——**刻意比 Linux 套接字 `ENXIO` 宽**，因盒内 Node 子进程标准流是套接字对，`/dev/stdout` 须照常可写（未修：管道与套接字经 fd 链接重开不查属主，见 K19）。
- **杂项**：无 utmp（`who`/`users`/`pinky` 无输出）；`uname -m` 为 `wasm32`；musl 下 `ssh` 域名解析失败报 `Try again`。

## 测试

- **用例分布与踩坑**：`tests/integration/userland-cases.ts`（38 组，期望取自 Ubuntu 24.04，在装齐工具的 Linux 上执行 `node tests/integration/userland-cases.ts` 可复核；刻意避开跨版本/跨机差异项，如 `numfmt --to=si` 的 `k`、sed 报错引号、`ps` 表头宽、`zip` 目录序、`file` 对截断 PNG 的判断）仅在 Node `tests/integration/userland.test.ts` 全跑；浏览器步骤 `tests/e2e/steps/46-userland.mjs` **不再跑 `USERLAND_CASES`**，只核对首次下载字节与 `PATH`/BusyBox 链接；`tests/e2e/steps/77-rust.mjs` 只核对 `rg`/`fd` 登记、`--version`、`PATH`/`agent.md` 与标 `browser` 的 3,000 文件多线程并行遍历（守 WebKit Worker 内存上限与共享内存增长，全量 CLI 在 `tests/integration/rust.test.ts`）。其余覆盖：`tests/unit/userland.test.ts`、`tests/integration/unzip-charset.test.ts`、`tests/e2e/steps/12-image-index.mjs`（150/300 KiB 索引分别 1/2 次请求）。
- **装 GNU 用户态前后兼容性比对**（`npm run test:compat`，口径与 `/dev/null` 标准输入见 [compat.md](compat.md#清单从哪来)；494 条中参考端缺 17 条计 `ref-missing` 不计，同树移出登记程序/数据包 vs 全在位，移出遍已含替身与 `st_blocks` 修正）：选项不支持 `15 → 0`，缺命令 `53 → 24`，输出不同 `36 → 13`（余下主要是 pytest、perl、C 编译器、`uname -m` 与 `ps aux` 进程树差异）。

| 类别 | 条数 | 一致：装前 → 装后 | 类别 | 条数 | 一致：装前 → 装后 |
| --- | --: | --- | --- | --: | --- |
| view | 47 | 36 → 47 | process | 27 | 18 → 20 |
| search | 59 | 35 → 58（余 `zgrep`） | net | 22 | 17 → 20 |
| text | 73 | 55 → 69 | sysinfo | 35 | 24 → 28 |
| fileops | 40 | 33 → 39 | build | 16 | 5 → 8 |
| archive | 17 | 12 → 17 | git、python、node | 141 | 129 → 129 |
| **合计** | **477** | **364（76.3%）→ 435（91.2%）** | **加权通过率** | — | **78.4% → 93.9%** |
