# GNU 用户态

box 的默认系统是 BusyBox（350 个 applet）。AI 代理写的是 Debian 上的命令（`grep -rn --include`、`grep -P`、`find -printf`、
`date -d`、`sort -V`、`sed -i -E`、`xargs -P`、`ps aux`、`tar -cJf`、`jq`、`make`），BusyBox 的同名 applet 不认或输出不同，有的
干脆没有。这里说明 box 里的完整版工具：装了什么、怎样编、怎样交付、与 Debian 有哪些不同、怎样测。

## 装了什么

| 程序 | 版本 | 许可 | 命令 | 链接产物 | 预处理后 | gzip -9 | 首次使用下载 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| GNU coreutils | 9.12 | GPL-3.0-or-later | 101 个，一个多调用程序 | 1,779,122 | 2,349,282 | 859,144 | 972,229 |
| GNU grep（含 PCRE2 10.49，BSD-3-Clause WITH PCRE2-exception） | 3.12 | GPL-3.0-or-later | `grep`，`egrep`、`fgrep` 是脚本 | 664,382 | 669,509 | 196,191 | 253,572 |
| GNU sed | 4.10 | GPL-3.0-or-later | `sed` | 300,833 | 346,347 | 118,000 | 282,037 |
| GNU findutils | 4.11.0 | GPL-3.0-or-later | `find`、`xargs` | 487,522 / 121,851 | 564,412 / 143,603 | 193,564 / 54,646 | 278,339 / 185,040 |
| GNU awk | 5.4.2 | GPL-3.0-or-later | `gawk`、`awk` | 1,259,767 | 1,315,713 | 451,452 | 553,925 |
| GNU diffutils | 3.12 | GPL-3.0-or-later | `diff`、`cmp`、`diff3`、`sdiff` | 294,630 等四个 | 334,580 等 | 124,855 等 | 224,370 等 |
| GNU patch | 2.8.1 | GPL-3.0-or-later | `patch` | 223,728 | 286,304 | 106,316 | 171,417 |
| GNU tar | 1.35 | GPL-3.0-or-later | `tar` | 756,612 | 975,159 | 419,007 | 572,447 |
| GNU make | 4.4.1 | GPL-3.0-or-later | `make` | 299,912 | 435,395 | 155,174 | 300,341 |
| XZ Utils | 5.8.4 | 0BSD | `xz`、`unxz`、`xzcat`、`lzma`、`unlzma`、`lzcat` | 297,412 | 377,818 | 144,458 | 197,935 |
| Zstandard | 1.5.7 | BSD-3-Clause（与 GPL-2.0 双许可，按 BSD 用） | `zstd`、`unzstd`、`zstdcat` | 816,075 | 814,216 | 235,523 | 296,432 |
| jq（含 Oniguruma，BSD-2-Clause） | 1.8.2 | MIT | `jq` | 1,077,176 | 1,041,822 | 358,678 | 419,161 |
| procps-ng | 4.0.7 | GPL-2.0-or-later（libproc2 LGPL-2.1-or-later） | `ps`、`pgrep`、`pkill`、`free`、`uptime` | 284,037 等四个 | 260,667 等 | 90,201 等 | 190,592 等 |
| file（含 magic 数据库） | 5.48 | BSD-2-Clause | `file` | 318,751 | 398,403 | 148,092 | 219,468 + 464,345 |
| tree | 2.3.2 | GPL-2.0-or-later | `tree` | 137,044 | 130,819 | 52,602 | 99,473 |
| Info-ZIP zip / unzip（加 Debian 的补丁与 h5box 的版本行；unzip 另有 ALT Linux 的 iconv 补丁、h5box 的默认字符集，见下） | 3.0 / 6.0 | Info-ZIP（BSD 式） | `zip`、`unzip`、`zipinfo` | 266,319 / 383,451 | 351,833 / 371,400 | 126,636 / 210,243 | 265,092 / 271,143（改版本行之前量的） |
| less | 710 | GPL-3.0-or-later 或 less 许可（BSD-2-Clause 式） | `less` | 409,263 | 557,409 | 191,527 | 280,703 |
| ncurses（less 链它） | 6.6 | X11（MIT 式） | `tput`，terminfo 13 种终端 | 121,012 | 144,638 | 57,030 | 210,380 + 6,563 |
| rsync（自带 zlib、popt） | 3.5.2 | GPL-3.0-or-later | `rsync` | 846,252 | 1,082,825 | 470,995 | 555,180 |
| OpenSSH，只有客户端 | 10.6p2 | BSD 式 | `ssh`、`scp`、`ssh-keygen` | 1,043,746 等三个 | 1,373,575 等 | 475,083 等 | 653,707 等 |
| util-linux 的 column（含 libsmartcols） | 2.42.4 | BSD-3-Clause（库 LGPL-2.1-or-later） | `column` | 190,951 | 180,090 | 67,074 | 101,066 |
| GNU gettext 的 envsubst | 1.0 | GPL-3.0-or-later | `envsubst` | 62,532 | 58,250 | 24,378 | 124,383 |
| ripgrep（含 PCRE2 10.49，没有 JIT） | 15.2.0 | Unlicense 或 MIT | `rg` | 4,383,200 | 5,492,242 | 1,712,861 | 1,820,949 |
| fd | 10.5.2 | MIT 或 Apache-2.0 | `fd` | 3,295,464 | 4,137,395 | 1,312,709 | 1,490,769 |
| IANA tzdata（fat） | 2026f | 公有领域 | `/usr/share/zoneinfo`（`tzdata.tar.gz`） | | | 178,811（slim 时 114,476） | 按时区一个文件 |

字节数是工作站的构建（镜像 `h5box-toolchain:w10`；rg、fd 用以它为底的 `h5box-toolchain-rust:w10`，见 `docs/toolchain-rust.md`）；
“首次使用下载”是演示镜像里覆盖该文件的块按存储长度相加，含与相邻文件共用
的首尾块，所以小文件也是一两块。rg、fd 在两个源码目录各编一遍逐字节相同，crate 清单与旧底（`h5box-toolchain:w7-ffmpeg`）上编的
相同，链接产物各大 138 字节（libc 的启动代码变了），预处理后大 91、97 字节。源码：GNU 的从 ftp.gnu.org（用 `gnu-keyring.gpg` 验过签名），tzdata 与 file 验过作者的签名，
jq、xz、rsync、PCRE2、zstd 从 GitHub 发布页（sha256 与发布页记录的一致），procps-ng 从 SourceForge，less 从
greenwoodsoftware.com，tree 从 oldmanprogrammer.net，OpenSSH 从 cdn.openbsd.org，util-linux 从 kernel.org，Info-ZIP 从 SourceForge
（zip30、unzip60 是公认的那两个包）加 deb.debian.org 的 debian/ 包；脚本里固定 sha256，同样的源码两次构建逐字节相同。

没有的：coreutils 的 `stdbuf`（预加载共享库）与默认就不装的 `arch`、`hostname`、`kill`、`uptime`、`chcon`、`runcon`（BusyBox 有前四个，
`uptime` 由 procps 给）；findutils 的 `locate`；procps 的 `top`、`watch`（用的是 BusyBox 的）；`getconf`、`locale`（glibc 的程序，
musl 没有，BusyBox 也没有）；gzip 的 `zgrep`、`zdiff` 一类脚本（BusyBox 的 `zcat`、`gunzip` 在）；OpenSSH 的服务器；perl、C 编译器。

## 构建

每个包一个 `tools/toolchain/build-<名>.sh`，用法写在脚本开头，例如：

```sh
tools/toolchain/run.sh tools/toolchain/build-coreutils.sh              # 约 35 秒（2 核）；其余每个 5–30 秒
node tools/prepare-wasm.mjs out/coreutils/coreutils.wasm demo/apps/coreutils.wasm -O   # 约 1 分钟
cp out/tzdata/tzdata.tar.gz demo/apps/                                  # 数据包不预处理
```

各脚本共用 `tools/toolchain/gnu.sh`（被 source）：下载并核对 sha256、解出新的一份、按包名打 `patches/<包名>-*.patch`、以交叉编译
方式跑 configure（`--prefix=/usr --disable-nls`，并给出 configure 在 musl 上跑不了的答案：栈向下长、`malloc(0)` 非空、`strcasecmp`
可用）、make，日志进输出目录，链接时出现 wasm-ld 的 `signature mismatch` 警告就失败。版本和 sha256 可用环境变量换。要点：

- **coreutils** 是一个多调用程序（`--enable-single-binary=symlinks`），链 `libc-printscan-long-double.a`；不用 splice、vmsplice（内核
  没有）和 prctl（多调用程序会把进程名设成整个 `argv[0]`，`pgrep -x sleep` 就找不到；内核本来就按程序的文件名起名）。
- **gnulib 的 sigsegv**（grep、diff 经 c-stack 用它）见到 `__linux__` 就以为能读出错时的 CPU 现场，在 wasm32 上编不过；wasm 里栈溢出
  是陷入不是信号，`gnu.sh` 让它取“不支持恢复”的那一支。
- **`long` 比指针宽**（WALI：`long` 64 位、指针与 `size_t` 32 位）这一类问题，各一个补丁：findutils 断言 `LONG_MAX` 装得进 `size_t`
  （`xargs` 一启动就中止）；Oniguruma（jq）在 `long` 与 `long long` 里找和指针一样宽的整数，找不到就什么都编不过；tree 用 `%ld` 打印
  `size_t`（摘要行乱码）；procps 的 `ps` 用 `(long)p == -1` 认结尾的哨兵指针，永远不等（每次列完都越界）。
- **三参数的 main**：make 的 `main(argc, argv, envp)` 链接不上（同 bash），`patches/make-main-two-args.patch` 走它给 z/OS 的那条路
  （两参数、`environ`）。
- **C23**：clang 23 默认 C23，xz 遇到 wali-musl 头文件里不带原型的 GNU `basename` 声明，用 `-std=gnu17`；Info-ZIP 全是 K&R 定义，用
  `-std=gnu89`。
- **ncurses**：库与 `tput`，以及用同一份源码给构建机编的 `tic` 编出的 terminfo（`ansi dumb linux screen screen-256color tmux
  tmux-256color vt100 vt102 vt220 xterm xterm-color xterm-256color`），找 `/usr/share/terminfo`、`/etc/terminfo`、`/lib/terminfo`。
  `build-less.sh` 链它的库。
- **file**：magic 数据库要同版本的 `file` 来编，脚本先给构建机编一份；`magic.mgc` 放进 `file-magic.tar.gz`（`/usr/share/misc`）。
- **zip、unzip**：2008、2009 年的最后发布，加 Debian 的补丁系列（zip 3.0-16 的 17 个、unzip 6.0-31 的 34 个：CVE-2014-8139 到
  CVE-2022-0530、zip 炸弹、`zip -TT` 的命令注入）与 Debian 编 unzip 用的宏（`unzip -l` 的 ISO 日期等）。unzip 再加 ALT Linux 的
  iconv 补丁（`-O`、`-I`，取自 Ubuntu 6.0-31ubuntu1 的 debian/ 包，它就打在同一个 Debian 系列之上；包与补丁的 sha256 都钉在脚本里）
  和 h5box 的 `patches/infozip-unzip-default-charset.patch`（见下“unzip 与别的字符集的文件名”）。转码表是 musl 的，unzip 因此大了
  约 150 KB。这样的 unzip 既不是 Info-ZIP 的发布也不是 Debian 的，Info-ZIP 许可第 3 条要求标明：最后打的
  `patches/infozip-unzip-this-is-h5box-unzip.patch` 照 Debian 改版本行的那个补丁，把 `unzip -v` 第一行与用法页头换成
  `UnZip 6.00 of 20 April 2009, modified by h5box (Debian 6.0-31, ALT -O/-I patches). Original by Info-ZIP.`，`zipinfo` 的页头换成
  `ZipInfo 3.00 of 20 April 2009, modified by h5box (Debian 6.0-31, ALT -O/-I patches).`、下一行留着原作者的署名
  `Original by Greg Roelofs and the Info-ZIP group.`，`-v` 里 Info-ZIP 站点的两行换成“向分发这个构建的一方报告问题”（不带地址），
  编译选项一段末尾列出所带的补丁；别的输出与行为不变。zip 也不是 Info-ZIP 或 Debian 的构建（Debian 发它时不改版本行），
  `patches/infozip-zip-this-is-h5box-zip.patch` 照 unzip 的做法：`zip -v` 是 `This is Zip 3.0 (July 5th 2008), modified by h5box
  (Debian 3.0-16 patches). Original by Info-ZIP.`，经 Info-ZIP 网站报告问题、取最新源码的四行换成同样的“向分发方报告”，编译选项末尾列出
  补丁，`zip -h` 的页头同样标明；版权行与 `zip -L` 的许可原样。

### unzip 与别的字符集的文件名

zip 的文件名没有 UTF-8 标志（通用位 11）时是什么编码，包里不说：中文 Windows 打的是 GBK，日文的是 Shift_JIS，Linux、macOS 的工具
写 UTF-8（有的不置标志）。盒里的路径是 UTF-8，不合法的字节显示为 U+FFFD，不同的名字可能撞成一个。

- `-O 字符集`：DOS、Windows、OS/2 上做的包（按“version made by”的主机：FAT、HPFS、NTFS）里的名字；`-I 字符集`：别处做的。含义同
  Ubuntu、Fedora、Arch 的 unzip（同一份 ALT Linux 补丁）；`zipinfo`（`unzip -Z`）、`unzip -l` 列出的也是转过的名字；`UNZIP` 环境变量
  里的 `-O`、`-I` 同样有效（`UNZIP='-O shift_jis' unzip x.zip`）。字符集不认得或转不通时名字原样。
- 默认（这一类没给字符集时）：有 UTF-8 标志的就是 UTF-8（给了 `-O`、`-I` 也一样，`-UU` 除外）；名字本身是合法 UTF-8 的原样
  （Linux、macOS 打的包）；否则按 GB18030（GBK 的超集）解；解不通的原样，同以前。带 Unicode Path 扩展字段（0x7075）的仍用它
  （Info-ZIP 原有）。ALT 补丁按区域设置猜 `-O`（UTF-8 区域猜 CP866），盒里只有 UTF-8 区域，这个猜法换成了上面的默认。
- 别的语言环境的包要给 `-O`：日文 `unzip -O shift_jis x.zip`，繁体中文 `unzip -O big5 x.zip`，韩文 `unzip -O euc-kr x.zip`；
  Unix 上用这些编码打的包用 `-I`（`unzip -I big5 x.zip`）。不给时它们按 GB18030 解成别的汉字。
- 认的字符集（musl 1.2.3 的 iconv，大小写与 `-`、`_` 不计）：GB18030、GBK、GB2312、BIG5（CP950、BIG5-HKSCS）、SHIFT_JIS（SJIS）、
  EUC-JP、ISO-2022-JP、EUC-KR（CP949）、CP437、CP850、CP866、CP1250–CP1258、ISO-8859-1 到 -16、KOI8-R、KOI8-U、TIS-620、CP1047、
  UTF-8、UTF-16。musl 没有 CP936、CP932，补丁把它们（与 MS936、WINDOWS-936、MS932、WINDOWS-31J）当作 GBK、SHIFT_JIS。不认的：
  EUC-CN、HZ、UHC、JOHAB、ISO-2022-KR、CP852、CP855、CP857、CP860–CP865、CP869、CP874、UTF-7、MACINTOSH、VISCII 等。
- 安全检查照旧：转码在 Info-ZIP 读名字的地方（`do_string`），`../`、绝对路径的处理都在转过的名字上做（测试里有 GBK 的 `../`，
  也有 `-O cp1047` 转出来才有的 `../` 与 `/`）。
- 限制：短的 GBK 名字偶尔恰好也是合法 UTF-8（如单个“某”），这时按 UTF-8 原样，要用 `-O gbk`；GB18030 的四字节序列里 BMP 之外的
  （emoji、扩展 B 的汉字）musl 1.2.3 解得不对（GBK 没有四字节序列）；只转名字与注释，不转文件内容。
- 盒里的 `zip` 给非 ASCII 的名字置 UTF-8 标志（另带 UT、ux 扩展字段，没有 0x7075），Windows 资源管理器、7-Zip 据此认名字。
- 不改的：BusyBox 的 `unzip` applet（`busybox unzip`，没有 `-O`）；Python 的 `zipfile`（没有标志时按 CP437 解，3.11 起可给
  `metadata_encoding`：`zipfile.ZipFile(f, metadata_encoding='gbk')`，命令行 `python3 -m zipfile --metadata-encoding gbk -e x.zip 目录`）。
- **OpenSSH** 不用 OpenSSL（`ssh -V`：without OpenSSL）：密钥 ed25519（与 mldsa44 混合），密钥交换 curve25519、sntrup761x25519、
  mlkem768x25519，加密 chacha20-poly1305 与 aes-ctr；没有 RSA、ECDSA 密钥和 aes-gcm，不压缩。只连支持这些的服务器（OpenSSH 8.5 以后
  的默认都在内）。**rsync** 用自带的 zlib、popt，不要 OpenSSL、xxhash、zstd、lz4、libidn2。**column** 没有自己的 `--enable` 开关，
  `--disable-all-programs` 之后由脚本按 Makefile 的做法编、链 libsmartcols 与 libtcolors。**envsubst** 只编 gettext-runtime。
- **tzdata** 用同一发布的 `zic`（给构建机编）以 `-b fat` 编（同 Debian 的 tzdata 包：每个文件除了 musl、Python 的 zoneinfo 读的
  64 位数据，还有到 2037 年的 32 位转换表，只读这一段的程序如 python-dateutil 2.9 的 `tz.gettz()` 才对；zic 默认的 slim 里那一段是空的），
  地区同 Debian 的 tzdata 包，旧名字是硬链接，附 `zone.tab`、`zone1970.tab`、`iso3166.tab`、`tzdata.zi`。

### 工具链：`h5box-toolchain:w10`

镜像要按仓库里的 Dockerfile 重建（工作站上的标签 `h5box-toolchain:w10`，id `sha256:187715ff8e8e…`）。与 `w7-ffmpeg` 相比 `libc.a` 只变了
下面列出的目标文件；`__main_void.o` 每个程序都链，所以在新镜像上重编的程序会变几十字节，没有重编的照常可用。

- **`libc-printscan-long-double.a`**：wali-musl 的 printf、scanf、`strtold` 遇到 `long double` 就中止（为了不把软件浮点链进每个程序）；
  镜像在编 musl 的同一步把 `floatscan`、`vfprintf`、`vfwprintf`、`vfscanf`、`strtod`、`wcstod` 带 long double 再编一份，要它的程序
  链接时加 `-lc-printscan-long-double`（同 wasi-sdk）。
- **`patches/wali-musl-ldbl128.patch`**：wasm32 的 `float.h` 原来是 x86-64 的（80 位），clang 的 `long double` 在 wasm32 上是 binary128；
  musl 自己的 `frexpl` 等按错误的布局拆数（`frexpl` 一直递归）。改 52 个 `*l` 数学函数。
- **`patches/wali-musl-progname.patch`**：启动时没有设 `__progname`，`err()`、`warn()` 和 gnulib 的 `getprogname()` 打印 `(null):`。
- **`patches/wali-musl-timer-create-enosys.patch`**：`timer_create()` 的桩回答 `EINVAL`，改为没有 POSIX 定时器的 Linux 的 `ENOSYS`，
  GNU `timeout` 对它悄悄改用 `alarm()`（以前每次警告）。
- **`patches/wali-musl-posix-spawn-fork.patch`**：`posix_spawn()`、`posix_spawnp()` 不再 fork，调运行时的 `wali.SYS_h5box_spawn`，由内核一次
  起子进程（文件动作、信号、进程组与会话、RESETIDS、`posix_spawnp` 的 PATH 查找照 musl 的子进程做，失败时不留子进程；做法与导入的布局
  见 architecture.md“posix_spawn”）；只经它起子进程的程序（`system()`、`popen()`）不再导入 `SYS_fork`、不过 Asyncify。`vfork()` 仍是 fork，
  它的子进程像 `_Fork` 一样复位线程号（`__fork_child()`；原来子进程里 `abort()`、`raise()` 发给了父进程）。`tests/programs/musl/spawn.c`
  的期望是真实 Linux（glibc 2.39）的输出（`spawn.expected`）；用新补丁编之前，已入库的 `musl-spawn.wasm` 仍是 fork 的版本。
  在旧镜像上编的版本，vfork 的子进程死于非法指令、父进程收到它的 SIGABRT。

## 交付：按需下载的程序登记表

`tools/userland.mjs` 是登记表，一个程序一行：

```js
{ app: 'coreutils', commands: COREUTILS },                              // 多调用程序：每个命令一个链接
{ app: 'grep', scripts: { egrep: grepAs('-E'), fgrep: grepAs('-F') } }, // 命令是包着它的脚本（同 Debian，不警告）
{ app: 'gawk', commands: ['gawk', 'awk'] },
{ app: 'file', data: 'file-magic' },                                    // 读的文件：demo/apps/file-magic.tar.gz，解到 /
{ data: 'tzdata' },                                                     // 只有数据
```

加一个程序（例如 `bat`）：产物放进 `demo/apps/bat.wasm`，登记表加一行 `{ app: 'bat' }`（`rg`、`fd` 就是这样两行）。`tools/mkrootfs.mjs` 照常把 `demo/apps` 的每个
程序装进 `/usr/bin/<app>`，再由登记表加上命令的链接与脚本、解数据包，并把 BusyBox（或自带 toolbox）在别处放的同名链接（`/bin/ls`、
`/bin/grep`、`/usr/sbin/chroot`）改为指向 `/usr/bin/<命令>`，像合并了 `/usr` 的 Debian：绝对路径和 `PATH` 找到的都是完整版。其余
applet 照旧是 BusyBox 的，`busybox <applet>` 总是 BusyBox。产物不在的行什么也不加。

**为什么不重**：镜像只在启动时读头和索引，文件内容按 256 KiB 的块在第一次读时下载、进 Cache API，所以这些程序在镜像里，却只在第一次
运行时下载（ffmpeg 也是这样）。演示镜像（带现有的 `demo/apps`）：不带这些程序与数据时 5349 项、索引 62,069 字节，带上全部（含 rg、fd）后 6190 项、
索引 71,499 字节；镜像文件大 9.6 MB（只在用到时下载）。索引因此超过了启动时第一次读的 64 KiB：第一次读改为一整块（256 KiB，
`src/kernel/fs/image.ts` 的 `HEAD_PROBE`），索引放得下时仍是一次请求，放不下时再读一次余下的（这一读法本来就对任何大小的索引成立）；
多读的是紧跟索引的 `/bin/busybox` 的开头，启动本来就要读。Chromium（本机服务器）里第一次运行 `coreutils --version` 124 ms、从镜像
取 1.00 MiB，之后 31 ms；每次运行的开销与 BusyBox 相当。同一个文件经链接运行只编译一次（加载器按 inode 缓存模块）。

**办不到的习惯**：`sudo` 照常运行命令（box 里一切以 root 运行；`-u`、`-E` 等选项丢掉，`VAR=值` 保留）；`apt`、`apt-get`、
`apt-cache`、`aptitude`、`yum`、`dnf`、`apk`、`pacman`、`zypper`、`brew`、`snap`、`docker`、`docker-compose`、`podman`、
`systemctl`、`service` 是两行说明（这里没有什么、该用什么：已装的工具、后台运行；镜像里有 python3、node、sqlite3 时才提 pip、npm、
sqlite3）加退出码 1。它们由登记表的 `shims(apps)` 按镜像里的程序生成，每个镜像都有。

**`/etc/h5box/agent.md`**：给模型读的说明（工具接口原样放进系统提示），由 mkrootfs 按镜像里实际有的程序生成，约 30 行：这是什么、命令
怎样运行（不是终端、`TERM=dumb`、`PAGER=cat`、标准输入为空、长时间运行的程序放后台并把输出写进文件、端口的预览）、与 Linux 的不同、
装了什么（运行时与版本、完整版工具按包列出、其余是 BusyBox）。只有工具箱时写明 shell 工具在这里会失败、文件工具可用；没有 python3、
node 时不提 pip、npm；node 一项注明只在宿主开了 JS 可执行文件时可用，否则 `Permission denied`。

## 与 Debian 的不同

- 区域设置是 musl 的：没有别的语言的消息和排序规则，字符一律按 UTF-8 解码，C 区域里也是（`printf 'é\n' | wc -m` 得 2，Debian 的
  C 区域得 3；`tree` 因此画 UTF-8 的线）。
- `timeout` 用 `alarm()` 而不是 POSIX 定时器（行为相同，超时退出码 124）；内核没有 `splice`、`vmsplice`。
- 内存文件系统的 `st_blocks` 按整 4 KiB 页算（同 tmpfs、ext4），`du -h`、`ls -s`、`stat %b` 与 Linux 一致；目录大小 4096、8 块（同 ext4）。
- `/proc/<pid>/status` 只有 10 个字段（Linux 有 55 个左右：信号掩码、能力、命名空间的号等没有），`ps -o sig*` 一类的列为 0；`ps`、
  `pgrep`、`free`、`uptime` 用到的都有。`/proc/sys/kernel/pid_max` 是 4194304，`ps` 的 PID 列因此与这个值相同的机器一样宽。
- `/proc/<pid>/` 下的项属于那个进程的有效用户与组（同 Linux）；`environ`、`environ.wali` 是 0400，`fd/` 是 0500；`cwd`、`root`、`exe`
  与 `fd/<n>` 的链接只有 root 与三个 uid、三个 gid 都等于自己的进程读得了、跟得过去（Linux 的 ptrace 检查），别的 `EACCES`。经
  `fd/<n>` 打开（带不带 `O_CREAT`）拿到的绝不多于这次请求的（kernel-review.md K19）：有路径的照路径重新打开；没有路径的，
  memfd 按请求者的身份查模式后在同一个 inode 上新开一份，管道在同一根管道上按请求的方向新开一端（同 Linux 当 FIFO）；`O_PATH` 只给路径。
  其余没有 inode 的（套接字、宿主收的标准输出等）交回原来那一份，只在请求的读写不超出它本来的时候，否则 `EACCES`——Linux 对套接字
  是 `ENXIO`，这里放宽，因为 Node 起的子进程的标准流是套接字对，`/dev/stdout` 要照常能写。
- `who`、`users`、`pinky` 没有输出（没有 utmp）；`uname -m` 是 `wasm32`；ssh 的域名解析失败时说 `Try again`（musl）。

## 测试

- `tests/integration/userland-cases.ts`：代理常写的命令，按程序分组共 38 组，在同一棵小目录树上跑；期望输出取自真实 Linux：前 21 组取自
  Ubuntu 24.04 本机的 GNU 工具，长尾 17 组取自工作站上装了这些包的 `ubuntu:24.04` 容器（版本记在文件开头）。`node
  tests/integration/userland-cases.ts` 在一台装了这些工具的 Linux 上重跑并比对。挑用例时避开了版本之间、机器之间会变的输出
  （`numfmt --to=si` 的 `k`、sed 报错的引号、`ps` 表头的宽度、`zip` 的目录顺序、`file` 对截断的 PNG 的判断）。
- `tests/integration/userland.test.ts`（Node）：上面的用例；`PATH` 与 BusyBox 的同名链接都找到登记的程序；coreutils 的 `--help` 与登记
  表一致；sudo 与各个替身、`agent.md`。缺哪个程序或数据包就跳过它的用例。`tests/unit/userland.test.ts`：登记表生成的镜像项。
- 浏览器步骤 `tests/e2e/steps/46-userland.mjs`：各程序第一次运行从镜像取了多少、`PATH`，以及全部用例；`12-image-index.mjs`：浏览器
  的镜像读取对 157 KB、312 KB 的索引分别一次、两次请求。
- `tests/integration/unzip-charset.test.ts`：按字节造的 zip（GBK、Shift_JIS、Big5、EUC-KR 的名字，有无 UTF-8 标志，Unicode Path
  字段，转码前后的 `../` 与绝对路径），`unzip -l`、`zipinfo`、解出来的文件与内容；盒里的 `zip` 置 UTF-8 标志；版本行、用法页与
  `zipinfo` 的页头、`-v` 的报告一行与补丁一行，用法页、`-v`、`-hh`、`zipinfo` 里没有 Info-ZIP、Debian 的地址。没有带 `-O` 的
  unzip.wasm 时跳过。
- `tests/integration/rust.test.ts` 与浏览器步骤 `77-rust.mjs`：rg、fd 的用例（`docs/toolchain-rust.md`），并核对它们在登记表里、
  `PATH` 找到 `/usr/bin/rg`、`/usr/bin/fd`、`agent.md` 列出它们。
- 兼容性比对（`npm run test:compat`，`docs/compat.md`；494 条代理常用命令，本机 Ubuntu 24.04 与 box 各跑一遍，本机没有的工具
  记 `ref-missing` 不计，这台机器上是 17 条），同一棵树上把登记的程序与数据包移出 `demo/apps` 与全部在位各一遍（移出的那遍已有
  替身与 `st_blocks` 的修正）：

  | 类别 | 条数 | 一致：之前 → 之后 |
  | --- | --- | --- |
  | view | 47 | 36 → 47 |
  | search | 59 | 35 → 58（余下的是 `zgrep`） |
  | text | 73 | 55 → 69 |
  | fileops | 40 | 33 → 39 |
  | archive | 17 | 12 → 17 |
  | process | 27 | 18 → 20 |
  | net | 22 | 17 → 20 |
  | sysinfo | 35 | 24 → 28 |
  | build | 16 | 5 → 8 |
  | git、python、node | 141 | 129 → 129 |
  | 合计 | 477 | 364（76.3%）→ 435（91.2%）；按权重 78.4% → 93.9% |

  选项不支持 15 → 0，缺命令 53 → 24，输出不同 36 → 13。余下的主要是 pytest、perl、C 编译器、`uname -m`（wasm32）和 `ps aux` 列出的
  进程本身不同。比对框架的 box 一侧以 `/dev/null` 为标准输入（同参考端与 agent 的 shell）：给空管道时 `rg PATTERN` 去搜标准输入。
