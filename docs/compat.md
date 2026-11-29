# Shell 兼容性与系统调用画像

AI agent 的模型循环跑在 box 外面，把 box 当执行沙箱，不断发 shell 命令进来。这份文档回答两件事：

1. agent 最常发的 shell 命令，在 box 里与真实 Linux 差在哪、先补哪些命令（`tests/compat/run.mjs`，基线 `tests/compat/baseline.json`）；
2. 系统调用往返与进程启动的时间花在哪，“把最常用的系统调用放到进程自己的 Worker 里处理”值不值得做（Node 宿主 `tests/compat/profile.mjs`，
   Chromium 页面模式 `tests/compat/browser.mjs`，汇总 `tests/compat/profile.json`；内核的统计开关 `KernelOptions.stats`，页面里
   `boot({ stats: true })` 后读 `/proc/kstats`）。

**一句话**：装上 GNU 用户态与 rg、fd（`docs/userland.md`）之后，参考端有工具的 477 条里 435 条与 Ubuntu 完全一致（91%，按权重 94%；
装之前 364 条，76%）；git 全对，GNU 工具与移植的程序几乎全对，余下的是 box 里没有的工具（`pytest`、`perl`、C 编译器）、`ps` 列出的
进程本身不同和 `uname -m` 报 wasm32；内核缺口两处：`rm -rf` 删不净大目录（影响最大，已修，提交 c6636cd）和原始套接字。时间上，Node 宿主里连着起进程时等
Worker 加载原是最大的一块（命令清单墙上的 34%），Worker 复用已经做了（[process-start.md](process-start.md)）：命令清单在 box 里
合计 72 → 36 秒；Chromium 里 Worker 1–2 ms 就起来，那里往返占 32%。把进程自己的状态
（匿名映射、信号掩码与处置、几个 id）搬进 Worker 两边都值得做，预期省 8–9%。stat 结果已改定长（每次 `fstat`/`fstatat` 少约 2 µs），
等回应的自旋怎么调都不快，没有改。只读打开的普通文件已经由线程自己读（[只读文件的租约](#只读文件的租约做了)）：打开之后的
`read`、`pread`、`lseek`、`fstat`、`close` 不再进内核，读一个小文件从 5 次调用降到 1 次。

## 怎么跑

```bash
npm run test:compat                      # 全部清单，约 5 分钟；-- --only '<正则>' 只跑部分
npm run test:compat -- --save            # 存基线 tests/compat/baseline.json
npm run profile:compat                   # Node 宿主的画像，约 45 分钟；原始结果 tests/compat/out/profile.json
npm run profile:browser                  # Chromium 页面模式的画像；原始结果 tests/compat/out/browser.json
```

- 都不进 `npm test`。要 `demo/apps`（BusyBox、bash、git、curl、Python、Node 与 npm）。每次运行都与基线比较，打印哪些条目的分类变了；别的线补了 GNU 工具后重跑，看“与基线相比”一节即可。
- 参考端就是跑脚本的这台 Linux。本文的基线在云端容器（Ubuntu 24.04.5）里跑出，除镜像自带的之外用 apt 装了
  `tree rsync xxd bsdextrautils zstd sqlite3 openssh-client dnsutils gettext-base fd-find ripgrep net-tools iproute2
  iputils-ping shellcheck dos2unix`，`pip install pytest`，`fd` 链到 `fdfind`。参考端没有的工具记为 `ref-missing`，不计入通过率。
- 画像的 npm 负载要 vite 夹具（`node tools/nodejs/fetch-fixtures.mjs vite`），并在第一次运行时 `npm pack` 一遍它的 20 个包
  （要能访问 npm registry），之后只用本地文件。
- 文件：`commands.json`（清单）、`fixture.mjs`（夹具）、`lib.mjs`（两侧的环境、执行、HTTP 服务）、`run.mjs`（比对）、
  `profile.mjs`、`browser.mjs`（两种宿主的画像）、`stats.mjs`（两者共用的统计计算）、`baseline.json`（比对基线）、`profile.json`
  （本文引用的画像数字，node 与 chromium 两份汇总；原始结果在被忽略的 `tests/compat/out/`）。

## 清单从哪来

494 条，12 类，每条带权重（1 偶见，5 常见，10 几乎每次会话都有）、夹具与比较方式。清单是按对编程类 agent 行为的
了解自己写的，没有照搬任何数据集；依据：

- 公开的 agent 系统提示与工具说明：OpenAI Codex CLI 要求用 `rg`、`rg --files` 搜索，用 `sed -n 'a,bp'`、`nl -ba` 看片段；
  Claude Code 的 Bash 工具说明里的 git 提交流程（`git status`、`git diff`、`git log`、heredoc 写提交信息）与 `timeout`；
  SWE-agent、OpenHands 公开的轨迹与工具（`find`、`grep -rn`、`cat -n`、`python -m pytest`、`pip install`、`ls -la`）。
- 终端类评测任务里常见的环境探查、打包、下载、构建步骤。
- agent 默认按 GNU 用户态写命令：`grep -P`/`--include`/`--exclude-dir`、`find -printf`/`-newer`、`sed -E -i`、`date -d`、
  `stat -c`、`sort -V`、`xargs -P`、`ps aux`、`tar --exclude`、`head -c`、`ls --time-style`；也常调用 box 里可能没有的工具
  （`rg`、`jq`、`make`、`zip`、`file`、`tree`、`ssh`、`rsync`、`apt`、`sudo`、`pytest`）。

权重是估计值，用来排序，不是统计出来的频率。

## 比对方法

- **夹具**（`fixture.mjs`）：一个多语言小项目（JS、TS、Python、Shell、Makefile、CSV、JSON、日志、CRLF 文件、带空格的文件名），
  是 git 仓库：6 个提交、一个分支、一个标签、暂存与未暂存的改动、未跟踪与被忽略的文件；外加 `old/` 与 `new/` 两棵树、
  一个补丁、`tar.gz`、`zip`、`gz`。内容、权限、时间全部固定（2024-01-15 10:00 UTC 起），提交用固定日期，两边提交号相同。
- **两侧同一份**：本机生成后打成 tar 放进 box 解开；每条命令前两侧各用自己的 `rm -rf` + `cp -a` 重置工作副本，再用同一个
  脚本把目录时间设回去（BusyBox 的 `cp -a`、`tar` 不保留目录时间）。运行前比对两侧的文件清单（权限、大小、时间）。
- **环境归一**：`bash -c`，`LC_ALL=C`、`TZ=UTC`、`HOME` 为夹具里的家目录（带 `.gitconfig`）、umask 022、`TERM=dumb`、
  `PAGER=cat`，npm 关掉更新提示、审计与赞助提示；stdin 为空，stdout/stderr 是管道（agent 的情形）。网络类命令连本机起的
  HTTP 服务（含一个只有一个包的 npm registry），地址经 `$SRV` 给出，比较前替换掉。参考端另设 `PYTHONUSERBASE`、
  `RUSTUP_HOME`、`CARGO_HOME`，只为 HOME 改了以后本机按用户装的工具还能用。
- **box**：Node 宿主，演示镜像（BusyBox 为默认系统），`jsExecutables: true`，直连网络（10.0.2.2 是本机回环），统计开关开着
  （用来找内核返回的错误码）。
- **归一**（每条命令自己声明）：`sort` 行排序（目录遍历顺序因文件系统而异）、`num` 数字、`ws` 空白、`ls` 链接数与目录大小、
  `hash` 提交号、`difftime` diff 头里的时间、`host` 主机名、`pyerr` 只比回溯的最后一行；`cmp` 可放宽为只比退出码与 stdout
  （`out`）或只比退出码与有无输出（`code`，用于版本号、时间等必然不同的输出）。
- **分类**（依次判断）：参考端也没有 → `ref-missing`；box 超时 → `timeout`；归一后退出码、stdout、stderr 都相同 → `same`；
  box 报 `command not found`、Python 缺模块、Node 缺包 → `missing`；stderr 里是 ENOSYS/EOPNOTSUPP/EPROTONOSUPPORT 一类的
  文字 → `kernel`；BusyBox 式的用法报错 → `option`；内核在这条命令里答过上述错误码、进程用到没实现的导入或陷入、或清单
  的 `known` 写明查到的内核原因 → `kernel`；只有 stderr 不同 → `stderr`；其余 → `output`。
- **出处**：在 box 里对每个工具 `type -P` 再 `readlink -f`，指向 `/bin/busybox` 的算 BusyBox，其余是移植的程序或 bash 内建；
  `missing` 的条目按缺的那个程序算（`curl … | jq` 缺的是 jq）。

## 结果：命令兼容性

基线：`tests/compat/baseline.json`（每条的分类、权重、工具、出处，以及下面各表的汇总）。

### 两边的版本

| | 参考端（Ubuntu 24.04.5） | box（演示镜像） |
|---|---|---|
| 核心工具 | GNU coreutils 9.4、grep 3.11、sed 4.9、findutils 4.9、tar 1.35；awk 是 **mawk** 1.3.4（Ubuntu 默认） | GNU coreutils 9.12、grep 3.12、sed 4.10、findutils 4.11.0、tar 1.35、gawk 5.4.2；其余是 BusyBox 1.36.1 |
| shell | bash 5.2.21 | bash 5.3.20 |
| git / curl | 2.43.0 / 8.5.0（OpenSSL） | 2.56.1 / 8.23.0（mbedTLS） |
| Python / Node / npm | 3.13.18 / 22.23.4 / 10.9.9 | 3.14.10 / 26.13.1 / 11.20.0 |
| 其他 | jq 1.7、ripgrep 14.1、GNU make 4.3、gcc 13、perl、sqlite3 3.45.1 | jq 1.8.2、ripgrep 15.2.0、GNU make 4.4.1、sqlite3 3.45.0、Lua、Vim、ffmpeg |

### 各类通过率

通过率按条数，加权通过率按权重；可用率把“只有报错措辞不同”也算作通过。

这一版基线在 GNU 用户态与 rg、fd 装上之后跑出（`npm run test:compat -- --save`）。参考端没有装上文 apt 的那些包：17 条记
`ref-missing`、不计入（`tree` 3 条、`xxd`、`hexdump`、`column`、`fd`、`envsubst`、`sqlite3` 2 条、`rsync` 2 条、`zstd`、`ss`、
`ping`、`ssh -V`、`shellcheck`），另有 `dos2unix`、`netstat -tlnp` 两条因参考端没有该工具记作输出不同；`python3 -m pytest`
两边都说没有这个模块，记作报错措辞。同一口径下，把登记的程序移出 `demo/apps` 时一致的是 364 条（76%，按权重 78%），各类的
前后对比见 `docs/userland.md`。

| 类别 | 条数 | 一致 | 报错措辞 | 输出不同 | 缺命令 | 选项不支持 | 内核 | 通过率 | 加权通过率 | 加权可用率 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 看文件 | 47 | 47 | 0 | 0 | 0 | 0 | 0 | 100% | 100% | 100% |
| 搜索 | 59 | 58 | 0 | 0 | 1 | 0 | 0 | 98% | 99% | 99% |
| 文本处理 | 73 | 69 | 0 | 1 | 3 | 0 | 0 | 95% | 96% | 96% |
| 文件操作 | 40 | 39 | 1 | 0 | 0 | 0 | 0 | 98% | 99% | 100% |
| 打包压缩 | 17 | 17 | 0 | 0 | 0 | 0 | 0 | 100% | 100% | 100% |
| 进程管理 | 27 | 20 | 1 | 5 | 1 | 0 | 0 | 74% | 75% | 78% |
| git | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 100% | 100% | 100% |
| 网络 | 22 | 20 | 2 | 0 | 0 | 0 | 0 | 91% | 93% | 100% |
| 环境与系统信息 | 35 | 28 | 0 | 3 | 4 | 0 | 0 | 80% | 86% | 86% |
| Python | 36 | 28 | 1 | 2 | 5 | 0 | 0 | 78% | 80% | 85% |
| Node/npm | 33 | 29 | 0 | 1 | 3 | 0 | 0 | 88% | 94% | 94% |
| 构建工具 | 16 | 8 | 0 | 1 | 7 | 0 | 0 | 50% | 60% | 60% |
| **合计** | 477 | 435 | 5 | 13 | 24 | 0 | 0 | 91% | 94% | 95% |

### 差异来自哪里

| 出处 | 条数 | 一致 | 报错措辞 | 输出不同 | 缺命令 | 选项不支持 | 内核 | 加权通过率 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| BusyBox 小程序 | 17 | 12 | 1 | 4 | 0 | 0 | 0 | 79% |
| 移植的程序（GNU 工具、bash、git、Python、Node、curl…） | 427 | 414 | 3 | 8 | 2 | 0 | 0 | 98% |
| bash 内建 | 7 | 7 | 0 | 0 | 0 | 0 | 0 | 100% |
| box 里没有的工具 | 24 | 0 | 1 | 1 | 22 | 0 | 0 | 0% |
| /proc、/etc 等 | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 100% |

“移植的程序”缺的 2 条是 Python 的第三方包；“box 里没有的工具”里报错措辞的 1 条是 `python3 -m pytest`，输出不同的 1 条是
`command not found` 被重定向吞掉的 `pip list 2>/dev/null`（box 只有 `pip3`）。

- **移植的程序几乎都对**：git 72 条全部一致；GNU 工具、Python、Node、curl、bash 的差异只有版本措辞（curl 进度条、coreutils 9.4 对
  `cp -n` 的警告）、`ps` 列出的进程与 PID 列宽（参考端的 `pid_max` 是 32768，box 与常见的 64 位发行版一样是 4194304）和架构（见下）。
  Python 缺的是第三方包（`pytest`、`numpy`、`requests`）。
- **BusyBox 小程序**只剩 17 条（`netstat`、`lsof`、`nc`、`dos2unix`、`killall` 这类没有换成完整版的），不一致 5 条。
- **box 里没有的工具**：`pytest`、`perl`、`cc`/`gcc`/`g++`、`cmake`、`go`、`cargo`、`java`、`tsc`、`yarn`、`pnpm`、`ruff`、`black`、
  `strace`、`lscpu`、`getent`、`locale`、`getconf`、`zgrep`。
- **内核**：这次 0 条。`rm -rf` 删不净大目录已修；`ping` 的原始套接字照旧不支持，参考端这次没有 `ping`，记 `ref-missing`。

### 补什么：按工具汇总的缺口

把同一工具的未通过条目的权重加起来，越靠前越该先补（权重合计 3 及以上）。

| 工具 | 出处 | 条数 | 权重合计 | 分类 |
|---|---|--:|--:|---|
| `ps` | program | 3 | 15 | 输出不同 3 |
| `pytest` | missing | 2 | 14 | 报错措辞 1、缺命令 1 |
| `python3` | program | 3 | 10 | 缺命令 2、输出不同 1 |
| `perl` | missing | 3 | 10 | 缺命令 3 |
| `cc` | missing | 1 | 5 | 缺命令 1 |
| `curl` | program | 1 | 5 | 报错措辞 1 |
| `uname` | program | 1 | 5 | 输出不同 1 |
| `gcc` | missing | 1 | 4 | 缺命令 1 |
| `cargo` | missing | 1 | 3 | 缺命令 1 |
| `cmake` | missing | 1 | 3 | 缺命令 1 |
| `go` | missing | 1 | 3 | 缺命令 1 |
| `tsc` | missing | 1 | 3 | 缺命令 1 |
| `lsof` | busybox | 1 | 3 | 输出不同 1 |
| `netstat` | busybox | 1 | 3 | 输出不同 1 |
| `timeout` | program | 1 | 3 | 报错措辞 1 |
| `pip` | missing | 1 | 3 | 输出不同 1 |
| `apt-get` | program | 1 | 3 | 输出不同 1 |
| `dos2unix` | busybox | 1 | 3 | 输出不同 1 |

### 最值得先补的前 30 项（按权重）

| # | 权重 | 条目 | 命令 | 分类 | 出处 |
|--:|--:|---|---|---|---|
| 1 | 8 | python/pytest-m | `python3 -m pytest -q` | 报错措辞 | missing |
| 2 | 6 | process/ps-aux | `ps aux \| head -1` | 输出不同 | program |
| 3 | 6 | python/pytest | `pytest -q` | 缺命令 | missing |
| 4 | 5 | build/cc-hello | `printf '#include <stdio.h>\nint main(void){puts("hi");return 0;}\n' > ` | 缺命令 | missing |
| 5 | 5 | net/curl-I | `curl -I $SRV/` | 报错措辞 | program |
| 6 | 5 | process/ps-ef | `ps -ef \| head -1` | 输出不同 | program |
| 7 | 5 | sysinfo/uname-m | `uname -m` | 输出不同 | program |
| 8 | 4 | build/gcc-version | `gcc --version \| head -1` | 缺命令 | missing |
| 9 | 4 | process/ps-grep | `sleep 30 & ps aux \| grep -c '[s]leep 30'; kill $!` | 输出不同 | program |
| 10 | 4 | python/c-numpy | `python3 -c 'import numpy; print(numpy.arange(3).sum())'` | 缺命令 | program |
| 11 | 4 | python/c-requests | `python3 -c 'import requests; print("ok")'` | 缺命令 | program |
| 12 | 4 | text/perl-pe | `perl -pe 's/apple/APPLE/' data/unsorted.txt` | 缺命令 | missing |
| 13 | 3 | build/cargo | `cargo --version` | 缺命令 | missing |
| 14 | 3 | build/cmake | `cmake --version \| head -1` | 缺命令 | missing |
| 15 | 3 | build/go | `go version` | 缺命令 | missing |
| 16 | 3 | node/tsc | `tsc --version` | 缺命令 | missing |
| 17 | 3 | process/lsof-i | `lsof -i :3999; echo $?` | 输出不同 | busybox |
| 18 | 3 | process/netstat-tlnp | `netstat -tlnp 2>/dev/null \| head -2` | 输出不同 | busybox |
| 19 | 3 | process/timeout-kill | `timeout -s KILL 1 sleep 5; echo $?` | 报错措辞 | program |
| 20 | 3 | python/pip-list | `pip list 2>/dev/null \| head -1` | 输出不同 | missing |
| 21 | 3 | sysinfo/apt-install | `apt-get install -y --no-download --dry-run make >/dev/null 2>&1` | 输出不同 | program |
| 22 | 3 | text/dos2unix | `dos2unix data/crlf.txt 2>/dev/null; od -c data/crlf.txt \| head -2` | 输出不同 | busybox |
| 23 | 3 | text/perl-i | `perl -i -pe 's/8080/9090/' src/config.json && grep 9090 src/config.jso` | 缺命令 | missing |
| 24 | 3 | text/perl-ne | `perl -ne 'print if /ERROR/' data/log.txt \| head -2` | 缺命令 | missing |
| 25 | 2 | build/docker | `docker --version` | 输出不同 | program |
| 26 | 2 | build/gpp | `g++ --version \| head -1` | 缺命令 | missing |
| 27 | 2 | build/java | `java -version` | 缺命令 | missing |
| 28 | 2 | fileops/cp-n | `cp -n README.md LICENSE && head -1 LICENSE` | 报错措辞 | program |
| 29 | 2 | net/nc-z | `nc -z $SRVHOST $SRVPORT && echo open` | 报错措辞 | busybox |
| 30 | 2 | node/e-arch | `node -e 'console.log(process.arch)'` | 输出不同 | program |

把前 30 项与上表合起来看，建议的顺序：

1. 上一版排在前面的 GNU grep、ripgrep、jq、GNU coreutils、findutils、diffutils、patch、procps、make、tree、zip、rsync、file、
   column、envsubst、tput、xz 压缩与 `sudo` 替身都已补上（`docs/userland.md`）：选项不支持从 15 条降到 0，缺命令从 53 条降到 24。
2. **pytest**（Python 包）与 `pip` 这个名字（box 只有 `pip3`）。
3. **perl**；`getconf`、`locale`、`zgrep`、`lscpu`、`getent`、`strace` 权重小，记在 `docs/userland.md` 的“没有的”里。
4. `ps aux`/`-ef`/`ps … | grep -c` 的差异是列出的进程本身（box 里只有这棵进程树）与 PID 列宽，`apt-get`、`docker` 是有意的替身
   （说明加退出码 1），`uname -m` 见下：都不是缺口。
5. 构建工具链（`cc`/`gcc`/`g++`/`cmake`/`go`/`cargo`/`java`）不在这一波的范围里，agent 在 box 里遇到会退回别的做法。

### 内核缺口

| 条目 | 现象 | 原因 | 影响 |
|---|---|---|---|
| `fileops/rm-rf-many` | 目录里条目超过约 60 个时 `rm -rf` 失败，`Directory not empty`，留下约一半文件（100 个留 35 个，500 个留 249 个） | `src/kernel/fs/file.ts` 的目录 `readdir` 把位置记成“第几项”：边读边删时后面的项前移，下一批从删过之后的下标读起，跳过一半 | 大：`rm -rf node_modules`、删 venv、`git clean -fdx`、任何“读一批删一批”的程序。**已修**（c6636cd）：流在开头时记下名字列表，位置是其中的下标，每批只返回仍在的名字；语义与 Linux 的 tmpfs 核对过（仍在的项恰好一次，读到前被删的不返回，打开后新加的不返回，`d_off` 在删掉前面的项后仍有效，回到 0 看到当时的目录），`tests/programs/dirscan.c` 与 BusyBox 的 500 项 `rm -rf` 守着 |
| `net/ping` | `ping: can't create raw socket: Protocol not supported` | `socket(AF_INET, SOCK_RAW)` 回 EPROTONOSUPPORT | 小：agent 偶尔用 ping 探网络 |

`du` 的数字原来比 GNU 小（`st_blocks` 是字节数按 512 向上取整），现在 `st_blocks` 按 4 KiB 整页计，同 Linux 的 tmpfs、ext4
（63 893 字节记 128 块、37 字节记 8 块），清单里三条 `du` 都与参考端一致。

### 按设计就不同的

`uname -m`、`arch`、Python 的 `platform.machine()`、Node 的 `process.arch` 报 `wasm32`（参考端 `x86_64`/`x64`）。agent 据此下载预编译
二进制时会找不到合适的包，这是 box 的本性，不是缺口；文档里应提醒嵌入方在给 agent 的系统提示里说明。

## 系统调用与进程启动的画像

### 怎么量

- **统计开关**（`KernelOptions.stats`，默认关；`src/kernel/kstats.ts`、`src/shared/kstats.ts`）。关着时两侧都不多做任何事：内核只在
  开着时把 `dispatch()`、`complete()` 换成计时的包装；进程一侧只在 StartMessage 带着 `stats` 时把那一个 `SyscallClient` 的 `call`
  换掉。开着时：
  - 内核按调用号记次数、处理函数同步部分的耗时（`sync`）、从派发到应答的耗时（`wall`，含它等的东西：阻塞读、`wait4`、fork 等子进程
    实例化）、错误码；
  - 进程一侧（WALI 程序的每个线程）量整次往返（编码、敲门铃、等待、解码），累加进内核建的一块共享内存，并在发出前把发送时刻写进本
    线程的槽，内核派发时据此算**排队时间**（发出 → 被派发）；内核应答时也在槽里记下时刻，调用返回时据此算**取回**的时间
    （应答 → 返回：编码应答、叫醒、解码），于是排队 + 内核 + 取回 = 整次往返；
  - 启动各段：Worker 拿到启动消息前的等待（`*.wait`）、实例化（`*.instantiate`）、fork 父进程展开与倒带（`fork.unwind`、
    `fork.rewind`）、子进程等父进程内存（`fork.copy`）与倒回调用点（`fork.resume`）、从发出启动消息到新映像第一次系统调用
    （`*.first`）；`*` 是 start（宿主或 posix_spawn 起的）、fork、exec、thread。
  - **往返本身的代价** = Σ往返 − Σ内核 wall（只算进程一侧计时的调用）。JS 可执行文件（Node）的调用只有内核一侧的数。
- **开关自身的代价**：`bench` 程序（统计关）`getppid` 一次往返 3.2–4.2 µs、1 字节 `write` 0.8–1.1 µs，开着时各多 1–2 µs。所以每个
  负载在两个 box 上各跑一遍：墙上时间取统计关的，计数与分解取开着的。
- **宿主**：Node 22，4 核 15 GB 的云端容器；内核在 Node 主线程，每个进程/线程一个 `worker_threads`，`idleSpinMs` 为 0（内核没事做
  就睡）。Chromium 见“Chromium 页面模式”一节。
- **方法**：每个负载先预热一遍（模块已编译、缓存已热），再量 3 遍取中位数；每次前留 250 ms 空闲（agent 两条命令之间总有思考时间；
  影响见“进程启动”）。“本机”一列是同一命令在这台 Linux 上原生跑的时间，在起任何 box 之前量。两个对照：`spin`（内核没事做时先
  空转 0.5 ms 再睡，同浏览器）、`pool16`（16 个预热 Worker，默认 2 个）。

### 各负载

| 负载 | box ms | 本机 ms | 调用数 | 往返 µs/次 | 往返占墙上 | 排队 µs/次 | 内核忙 | 进程 start/fork/exec | 等 Worker 占墙上 | 可搬调用省下 |
|---|--:|--:|--:|--:|--:|--:|--:|---|--:|--:|
| 命令清单整体（470 条，net 类除外） | 61 832 | — | 282 638 | 58.0 | 23% | 23.4 | 6% | 475/419/652 | 34% | 8% |
| `git status`，1200 个文件 | 217 | 11 | 1 965 | 61.3 | 55% | 31.4 | 9% | 1/2/2，2 个线程 | 67% | 8% |
| `git log --oneline` + `git log -p -10` | 335 | 24 | 6 687 | 20.9 | 42% | 11.3 | 18% | 1/4/4 | 40% | 16% |
| `python3 -c` 导入 15 个标准库模块 | 258 | 72 | 2 637 | 23.1 | 24% | 16.2 | 9% | 1/0/1 | 1% | 14% |
| `node -e` 加载 npm 的 arborist | 559 | — | 6 451 | — | — | 30.7 | 12% | 1/0/1 | 0% | — |
| `find` 遍历 npm 的 node_modules | 220 | — | 5 765 | 19.6 | 51% | 10.3 | 14% | 1/2/2 | 39% | 7% |
| `grep -r` 搜 npm 的 node_modules | 945 | — | 35 791 | 7.6 | 29% | 5.5 | 12% | 1/2/2 | 10% | 10% |
| `npm install`，vite 模板（20 个包） | 1 777 | — | 14 113 | — | — | 17.7 | 12% | 1/4/5 | 10% | — |
| bash 里 `/bin/true` ×100 | 4 823 | 121 | 4 499 | 96.1 | 9% | 57.9 | 7% | 1/101/101 | 73% | 6% |
| bash 里 `cat` 小文件 ×100 | 5 070 | 131 | 5 269 | 90.2 | 9% | 52.9 | 6% | 1/101/101 | 66% | 6% |
| `bash -c :` ×30 | 1 673 | 51 | 2 785 | 57.9 | 10% | 39.3 | 7% | 1/31/31 | 61% | 7% |
| `python3 -c pass` ×5 | 451 | 87 | 2 384 | 34.0 | 18% | 23.4 | 7% | 1/5/5 | 24% | 10% |
| `node -e 0` ×5 | 581 | 137 | 277 | — | — | 35.9 | 3% | 1/5/5 | 12% | — |
| Python `os.getppid()` ×20000 | 146 | 24 | 20 509 | 5.3 | 75% | 1.8 | 23% | 1/0/1 | 2% | 71% |
| Python 连着 fork ×20 | 1 125 | 26 | 853 | 65.0 | 5% | 42.8 | 10% | 1/20/1 | 58% | 3% |
| Python fork ×20，每次前空闲 0.2 s | 398 | 40 | 853 | 64.6 | 14% | 46.3 | 23% | 1/20/1 | 12% | 9% |

列的意思：往返 µs/次 = (Σ往返 − Σ内核 wall) / 计时的调用数；往返占墙上 = 同一分子 / 墙上时间；内核忙 = 处理函数同步部分合计 / 墙上；
等 Worker = 各 `*.wait` 合计 / 墙上；可搬调用省下 = 下文“进程自己的状态”那些调用的 (往返 − 内核 wall) 合计 / 墙上。几个进程或线程
并行时分子可以重叠，后三列是上界。Node 的负载（`node`、`npm`）往返没有计时，记“—”。

### 每次往返多少钱

- **两边都醒着**（紧凑循环）：1–5 µs。`getppid` 是 `getids`，回一个对象，编解码比回一个数贵；排队 1.8 µs。
- **实际负载**：20–100 µs。排队时间是双峰的：命令清单里 62% 的调用排队 ≤ 5 µs（内核正醒着），33% 在 20–200 µs（内核在两次调用之间
  已经睡下，Node 下没有空转，要经事件循环叫醒它）；进程这边等过 4000 次自旋就进 `Atomics.wait`，应答时也要被叫醒。往返的大头是
  **两边各被叫醒一次**，不是编解码。
- **fork 前后的调用排得最久**：`sigprocmask` 平均排队 75 µs、`sigaction` 38 µs——bash 在 fork 前后成串地改信号掩码，正赶上内核在
  忙 fork（等子进程实例化、复制内存）。

### 次数最多的 15 种调用（命令清单整体）

| 调用 | 次数 | 往返 µs | 内核 µs | 排队 µs | 依赖内核状态？ |
|---|--:|--:|--:|--:|---|
| `mmap` | 59 774 | 46.6 | 14.4 | 22.8 | 否：本进程的匿名映射簿记（`Mm`） |
| `munmap` | 50 627 | 13.7 | 1.8 | 10.0 | 否：同上 |
| `fstatat` | 48 517 | 26.1 | 9.9 | 13.6 | 是：文件系统 |
| `read` | 17 961 | 742.8 | 727.2 | 7.0 | 是：文件、管道（常阻塞） |
| `openat` | 16 810 | 54.8 | 39.8 | 17.1 | 是：文件系统、描述符表 |
| `close` | 15 172 | 19.8 | 2.9 | 12.4 | 是：描述符表 |
| `sigaction` | 14 483 | 57.2 | 3.6 | 37.6 | 本进程的，但内核投递信号、执行默认动作时要读 |
| `sigprocmask` | 8 383 | 103.4 | 3.7 | 74.6 | 本线程的，内核投递时要读 |
| `fcntl` | 7 246 | 9.5 | 1.4 | 6.4 | 是：描述符标志、打开文件的状态 |
| `lseek` | 6 605 | 7.5 | 2.2 | 3.9 | 是：打开文件描述的偏移（fork 后父子共享） |
| `fstat` | 6 546 | 36.2 | 4.1 | 9.1 | 是 |
| `faccessat` | 5 260 | 62.5 | 16.2 | 37.5 | 是 |
| `write` | 4 401 | 46.0 | 10.5 | 28.0 | 是 |
| `getids` | 3 285 | 52.3 | 1.8 | 30.4 | 否：几个 id，在 setuid、fork、exec 时才变（`getppid` 在父进程退出时变） |
| `getdents` | 3 004 | 48.5 | 4.2 | 15.5 | 是 |

再往后是 `ioctl`（tty）、`getcwd`、`set_tid_address`、`execve`。已经在进程里答、不进内核的：`getpid`、`gettid`、`clock_gettime`、
`getrandom`、`brk`、`madvise`、`sched_yield`、`futex`、睡眠。

“进程自己的状态”一类（`mmap`、`munmap`、`mremap`、`sigaction`、`sigprocmask`、`sigaltstack`、`getids`、`uname`、`umask`、
`getcwd`、`prlimit`、`set_tid_address`、`prctl`）占命令清单全部调用的 **50%**（14.1 万 / 28.3 万），但单次便宜：它们的
(往返 − 内核) 合计 4.8 s，占墙上 **8%**。musl 的 mallocng 对大块分配直接 `mmap`/`munmap`，Python、git 每次大分配都来一对；bash
每 fork 一次要十几次 `sigprocmask`/`sigaction`。

### 多个进程同时跑

同一条 `grep -r -c 'use strict' …/@npmcli` 同时起 k 个：

| 内核 | 进程数 | 墙上 ms | 排队 µs/次 | 往返 µs/次 | 内核忙 |
|---|--:|--:|--:|--:|--:|
| 默认 | 1 | 201 | 7.2 | 9.3 | 6% |
| 默认 | 2 | 220 | 11.5 | 19.4 | 10% |
| 默认 | 4 | 517 | 21.2 | 47.1 | 27% |
| 默认 | 8 | 849 | 52.5 | 106.0 | 33% |
| 空转 0.5 ms | 1 | 156 | 4.4 | 7.3 | 7% |
| 空转 0.5 ms | 8 | 819 | 50.9 | 102.8 | 32% |

8 个进程时排队涨到 50 µs，但内核线程只忙了三分之一：排队的增长来自 4 个核上跑着 9 个以上的线程（CPU 超额，被叫醒的线程要等核），
而不是内核排满。8 倍的活用了 4.2 倍的时间，与核数相当。单个内核线程在这个规模不是瓶颈。

### 多线程同时读文件：时间花在哪

`filescan`（`tests/programs/filescan.c`）：2000 个 1 KiB 的文件，T 个线程（或进程）分着 open、fstat、读到底、close，每个文件 5 次调用，
共约 1 万次；计时从全部线程就绪开始。统计开着时每次往返拆成三段，相加就是整次往返：**排队**（发出 → 内核派发：编码请求、敲门铃、
等内核线程轮到它）、**内核**（派发 → 应答：处理函数）、**取回**（应答 → 调用返回：编码应答、叫醒等着的线程、解码）。

| 负载 | 墙上 ms | 每个文件 µs | 每次调用 µs | 排队 | 内核 | 取回 | 内核线程忙 |
|---|--:|--:|--:|--:|--:|--:|--:|
| 1 个线程 | 51.9 | 26.0 | 5.4 | 2.4 | 1.2 | 1.8 | 21% |
| 2 个线程 | 79.7 | 39.9 | 12.9 | 5.4 | 1.4 | 5.9 | 28% |
| 4 个线程 | 67.9 | 34.0 | 33.1 | 12.9 | 3.3 | 17.0 | 37% |
| 4 个线程，内核空转 0.5 ms | 67.9 | 34.0 | 29.6 | 11.7 | 2.9 | 14.9 | 39% |
| 1 / 2 / 4 个进程 | 47.5 / 61.7 / 76.2 | 23.8 / 30.9 / 38.1 | — | 2.2 / 5.8 / 12.2 | — | 1.7 / 6.2 / 15.5 | 23% / 25% / 39% |
| 本机原生（pthreads，tmpfs），1 / 2 / 4 个线程 | 3.8 / 2.2 / 1.6 | 1.9 / 1.1 / 0.8 | | | | | |

墙上时间取统计关的那次；每次调用的分解取统计开的（开着每次多约 1 µs）。进程那几行的 `read` 含起跑时在管道上等其他进程就绪，内核与
整次往返的平均因此不可比，只列排队与取回。单线程的分布：91% 的调用排队 ≤ 2 µs、79% 取回 ≤ 2 µs；4 个线程时降到 64% 与 69%，
其余拖成 50–200 µs，还有几十次 1–5 ms。

1. **线程越多越慢，时间花在排队和取回，不在内核处理**。2 个线程比 1 个慢 54%，4 个慢 31%（原生 4 个线程快 2.4 倍），与 Rust 那条线
   量的 `rg -j3` 比 `-j1` 慢一致。4 个线程时每次调用 33 µs 里内核处理只占 3 µs（10%），排队 39%，取回 51%；内核线程只忙了 37%，
   它的处理能力不是瓶颈。时间去了两处：
   - 内核线程一次处理一个请求（含编码应答约 2–4 µs），别的线程的请求在后面等，这是排队里线性增长的那部分；
   - 每个等回应的线程先自旋 4000 次再睡进 `Atomics.wait`。4 个核上同时有 4 个自旋的进程线程、内核线程、Node 主线程，内核线程
     自己抢不到核时排队变长，等的线程睡下以后又要被叫醒、再等调度——排队和取回的长尾（几十到几千微秒）就是这个。内核空转
     0.5 ms 只少 10%，因为问题不在内核睡着，而在核不够。
   多进程与多线程一样：每个进程也是自己的 Worker，经同一个内核线程。
2. **单线程每次约 3 µs 的构成**（`bench`，统计关：`getppid` 2.5 µs、1 字节 `write` 1.2 µs；统计开时多约 1 µs）：`getppid`（`getids`）
   = 排队 0.7 + 内核 0.4 + 取回 2.2 µs；`write` = 1.2 + 1.8 + 0.6 µs。往返（排队 + 取回）约占三分之二，处理约三分之一。取回里的大头
   是编解码：回一个对象的调用比回一个数贵 1.5–4 µs——`filescan` 里 `fstat` 的内核处理只要 0.6 µs，取回却要 4.6 µs（13 个字段的
   stat 对象；改定长之后约 2 µs，见“两件便宜的事”），`read` 的取回 1.1 µs。
3. **只读普通文件的 `read`/`close`/`fstat` 能不能在进程一侧完成**：当时不能，文件内容在内核 Worker 的 JS 堆里（memfs 的
   字节数组、从镜像按需读入的块、外部存储的驱动），描述符表、打开文件描述（偏移在 fork、dup 后共享）、路径解析也都在内核。
   当时的判断是做成“租约”：`openat` 仍进内核，之后的读、定位、`fstat`、`close` 在进程里答，内核在文件或描述符有变时收回；
   可行、收益明确，工程量中等偏大，排在 Worker 复用和下面两件便宜的事之后。**已做**，做法与数字见
   [只读文件的租约](#只读文件的租约做了)；与当时设想不同的两处：内容不放共享内存（随 `openat` 的应答经通道带回，留在线程
   自己的 Worker 里），`dup`、fork 不是“不发租约”而是到时收回。

### 进程启动

**一个新进程花在哪**（各段平均，ms）：

| 段 | Python 连着 fork | Python fork 前空闲 0.2 s | bash 循环里 fork+exec `/bin/true` |
|---|--:|--:|--:|
| 父：展开栈 `fork.unwind` | 0.04 | 0.05 | 0.01 |
| 内核 `fork` 调用（等子进程实例化、复制内存） | 45.4 | 14.2 | 42.3 |
| 子：等 Worker 接手 `fork.wait` | **32.7** | 2.3 | **34.4** |
| 子：实例化 `fork.instantiate` | 5.3 | 5.2 | 3.2 |
| 子：等父进程内存 `fork.copy` | 3.1 | 2.5 | 2.6 |
| 子：倒回调用点 `fork.resume` | 0.23 | 0.24 | 0.25 |
| 父：倒带 `fork.rewind` | 0.05 | 0.07 | 0.05 |
| `execve` 内核（找文件、取已编译的模块、分内存） | — | — | 2.6 |
| exec：等 + 实例化 + 到第一次调用 | — | — | 0.6 + 0.6 + 0.2 |
| **每轮合计**（box / 本机） | **56 / 1.3** | **20 / 2.0** | **48 / 1.2** |

- **大头是等 Worker**：连着起进程时，子进程拿到的 Worker 还在加载脚本（Node 里一个 Worker 从创建到 online 约 30–40 ms）。预热池只有
  2 个，取的是**最后放进去的那个**（最新建的），进程退出后 Worker 直接 `terminate()`；所以只要两次起进程之间不到约 40 ms，就要等。
  池子加到 16 个也没用（`pool16` 下 `fork.wait` 仍是 31–47 ms，因为取的还是最新的那个）；fork 之前空闲 0.2 s，`fork.wait` 就降到 2 ms。
- 命令清单整体（每条前已留 250 ms 空闲）里，各 `*.wait` 合计仍占墙上的 34%：管道、脚本、`git` 的子命令与预读线程都是连着起进程。
  `git status` 的两个预读线程各等了约 35 ms 才开始，管道里的两个子进程也是。
- **池子是热的时候**（agent 发单条命令的典型情形），宿主起 bash 到第一次系统调用 5–6 ms（等 2.2、实例化 bash 2.9、libc 初始化 0.6），
  bash 再 exec 命令 1.2–1.5 ms：

| 命令 | box ms | 本机 ms | 调用数 | 往返合计 ms（占比） | 起进程 ms（占比） |
|---|--:|--:|--:|--:|--:|
| `cat README.md` | 15.7 | 2.8 | 82 | 2.8（18%） | 7.3（46%） |
| `ls -la` | 20.5 | 3.3 | 129 | 3.7（18%） | 6.2（30%） |
| `grep -n 'def ' app/utils.py` | 18.4 | 3.0 | 143 | 3.3（18%） | 6.5（35%） |
| `git status --short` | 32.7 | 5.8 | 618 | 8.0（25%） | 7.0（21%） |
| `wc -l data/big.txt` | 21.0 | 3.4 | 147 | 3.3（16%） | 6.9（33%） |
| `python3 -c "print(1)"` | 62.9 | 22.1 | 514 | 14.4（23%） | 8.9（14%） |

  起进程 = `start.first` + `exec.first`。短命令里起进程占三到四成，往返占不到两成；剩下的是程序自己的代码在 Wasm 里跑（以及 bash 的
  初始化）。
- 实例化随模块大小：BusyBox、bash 约 3 ms，Python 约 5 ms；exec 时因模块已编译、内存从池里拿，只要 0.5–3 ms。fork 复制内存 2–3 ms。

### Chromium 页面模式

`tests/compat/browser.mjs`（`npm run profile:browser`）：Chromium 153 无头，演示页上起两个 box，一个 `boot({ stats: true })`、一个
不开；统计取每条命令前后两次读 `/proc/kstats` 的差。内核在自己的 Worker 里，没事做时先空转 0.5 ms 再睡；进程 Worker 从页面已下载
的脚本（blob:）起。量法同 Node：命令清单每条前重置夹具并空闲 250 ms，其余负载预热一遍后量 3 遍取中位数。数字是 stat 改定长之后量的
（命令清单整体约省 0.1 s，不影响比较）；Node 一列是上文的数。

**时钟**：跨源隔离的页面里 `performance.now()` 的精度是 5 µs，各 Worker 的时间原点也不同（相差 0 或 ±5 µs）。排队（进程发出 →
内核派发）与取回（内核应答 → 进程返回）跨两个 Worker 的时钟，单次误差可达 5 µs，只能看大数；整次往返（同一个 Worker 里量）与内核
处理时间（内核 Worker 里量）可靠，下表以它们为准。

| | Node | Chromium |
|---|--:|--:|
| 命令清单整体（470 条），墙上 s | 61.8 | 37.1 |
| 调用数 | 282 638 | 282 025 |
| 往返 µs/次（往返 − 内核处理） | 58.0 | 48.4 |
| 往返占墙上 | 23% | 32% |
| 排队 µs/次（Chromium 有上面说的误差） | 23.5 | 13.8 |
| 内核忙 | 6% | 10% |
| 等 Worker 占墙上 | **34%** | **5%** |
| 进程自己的状态那类调用能省下的 | 8% | 9% |

**起进程**（Python fork+waitpid 20 次，各段平均 ms）：

| 段 | Node 连着 | Node 每次前空闲 0.2 s | Chromium 连着 | Chromium 每次前空闲 0.2 s |
|---|--:|--:|--:|--:|
| 等 Worker 接手 `fork.wait` | 32.7 | 2.3 | 1.0 | 1.1 |
| 实例化 `fork.instantiate` | 5.3 | 5.2 | 5.1 | 5.3 |
| 等父进程内存 `fork.copy` | 3.1 | 2.5 | 2.6 | 2.7 |
| 发出启动消息到第一次系统调用 `fork.first` | 41.8 | 10.6 | 9.4 | 9.9 |
| 每轮合计 | 56 | 20 | 17.6 | 18.0 |

命令清单里各 `*.wait` 平均：fork 2.1 ms、exec 0.5 ms、宿主起的 1.0 ms、线程 7.3 ms（Node 45.7、0.6、2.2、64.2）。浏览器从已下载的
脚本起 Worker 只要 1–2 ms，连着起进程也几乎不用等。

**多线程**（filescan，墙上 ms；每次调用往返 µs）：

| | 1 | 2 | 4 | 8 |
|---|--:|--:|--:|--:|
| 线程，墙上 | 35.7 | 32.5 | 33.3 | 33.3 |
| 线程，每次往返 | 4.8 | 8.5 | 18.4 | 48.7 |
| 进程，墙上 | 40.9 | 23.5 | 37.3 | 46.5 |
| 内核 Worker 忙（线程） | 36% | 50% | 43% | 44% |

单次测量的离散约 ±15%（见“两件便宜的事”里各 10 轮的中位数）。线程多了不再像 Node 那样变慢，但也不变快：每次往返随线程数涨，
墙上持平，几个线程的请求排在同一个内核 Worker 上。

**结论变了的地方**：

- **Worker 复用在浏览器里收益小**。Node 里等 Worker 占命令清单墙上的 34%，是第一大块；浏览器里只占 5%，连着 fork 与空闲后 fork
  一样快。Node 的慢来自每个 Worker 加载类型擦除的 TS 模块（30–40 ms）。复用仍值得为 Node 宿主（`h5box/node`、CLI）做，但不再是
  浏览器里的第一件事。
- **浏览器里往返的份量更大**：往返占墙上 32%（Node 23%），其中进程自己的状态那类调用能省 9%。浏览器里排序变为：进程自己的状态
  （约 9%）≥ Worker 复用（约 5%）；只读文件的租约（省 `read`、`fstat`、`close` 的往返）在浏览器里也相对更值。
- **没变的**：单个内核 Worker 的处理不是主要瓶颈（命令清单里只忙 10%）；多线程读文件时它忙到四到五成，线程数再多也快不了，要
  更快只能少进内核（租约）。

## 判断：值不值得把系统调用搬到进程一侧

**值得做，但只搬“进程自己的状态”那一类，预期省下墙上时间的 5–15%（命令清单整体 Node 约 8%、Chromium 约 9%）。在 Node 宿主上它
排第二，排第一的是进程启动：连着起进程时每个新进程要等 30–45 ms 让 Worker 加载完，命令清单里这部分占墙上时间的约三分之一。浏览器里
Worker 起得快（等 Worker 只占 5%，见“Chromium 页面模式”），它排第一。**

1. **先改 Worker 的复用（不是系统调用路径；已做，0792e7a，做法与前后数字见 [process-start.md](process-start.md)）**。当时按收益排：
   - 进程退出后把 Worker 还回池子，而不是 `terminate()`：让线程从 `park()` 以异常展开回到 Worker 的事件循环（不再回到用户代码，
     DEAD 状态的保证不变）、清掉运行时状态，再收下一条启动消息。`execve` 已经是同一个 Worker 换映像，这条路是通的。
   - 池子先给最早建好的 Worker（先进先出），取用后按最近的取用速度补足；加大池子只有在这之后才有用。
   - 浏览器里已量：Worker 从已下载的脚本起，`fork.wait` 1–2 ms，连着 fork 与空闲后一样快；池子大小在浏览器里不用动。
   预期（Node 宿主）：连着 fork 从每次约 50 ms 降到约 15–20 ms（`fork-idle` 的数，其中实例化 3–5 ms、复制内存 2–3 ms、内核 fork 的
   其余部分），管道、shell 脚本、`configure`、npm 的生命周期脚本、git 的子命令与预读线程快 2–3 倍；单条命令基本不变。浏览器里约省 5%。
2. **把进程自己的状态搬进 Worker**（这一波问的事）：
   - `mmap`/`munmap`/`mremap`（匿名映射）：簿记只涉及本进程的线性内存。内核仍需要一份副本（fork 时 `Mm.clone`、`/proc/<pid>/maps`、
     增长内存后通知其他线程），可以由进程在共享内存里维护、内核在这些时刻读。要与正在改 `mm.ts`、`mempool.ts` 的那条线协调。
   - `sigprocmask`、`sigaction`、`sigaltstack`：掩码与处置放进进程与内核共享的内存（像现在的信号字），进程写、内核投递信号与执行
     默认动作时读；`sigprocmask` 解除阻塞后若有挂起的信号，再进内核取。
   - `getids`、`uname`、`umask`、`getcwd`、`prlimit`、`set_tid_address`、`prctl`：在进程里缓存，在改它们的调用（setuid、chdir、
     setrlimit、fork、exec）返回时更新；`getppid` 父进程退出会变，由内核写共享内存或不缓存。
   这些调用占命令清单全部调用的一半，但单次便宜；省下的 (往返 − 内核) 是墙上的 8%，各负载 1–16%（Python 导入 14%、`git log` 16%、
   bash 起进程的循环 6–7%、`npm install` 1%），微基准 `getppid` 71%。它们的内核处理（如 `mmap` 的 14 µs，多半是清零与增长内存）
   搬过去以后还在，省的只是往返。
3. **不搬**：文件系统、描述符、管道、tty、套接字、子进程相关的调用占往返时间的大头（`git status` 的调用里三分之二是 `fstatat`），
   它们依赖共享的内核状态；要在进程里答，就得在共享内存里维护 VFS 与描述符表的副本并处理失效，等于把内核的一部分复制进每个 Worker。
   它们的往返只能靠把往返本身变便宜：
4. **Node 宿主上让内核先空转再睡**（同浏览器的 `idleSpinMs` 0.5 ms）：排队时间减半（Python 导入 16 → 9 µs/次，`grep -r` 5.5 → 2.4，
   bash 循环 39 → 26），但墙上时间的变化在噪声以内（只有 `grep -r` 快了约 24%），代价是空闲时多烧 CPU。可做可不做，排在最后。
5. **单个内核线程的处理能力不是瓶颈，但线程间的叫醒是**：8 个进程同时 `grep -r`、4 个线程同时读文件时内核线程只忙三到四成，
   每次调用的时间却涨到 5–10 倍，涨在排队与取回（见“多线程同时读文件”）。便宜的两步已经试过：等回应的自旋怎么调都不快（不做），
   stat 结果改定长让每次 `fstat`/`fstatat` 少 1.7–2.7 µs（已做）；更大的一步是只读文件的租约（已做，见下）。核数更多的机器上值得复测。

一句话：先让 Worker 复用（省三分之一；已做，命令清单在 box 里合计 72 → 36 秒，见 [process-start.md](process-start.md)），再搬进程
自己的状态（省一成左右，还没做）；文件系统类的调用不整体搬，stat 结果已改定长，自旋不动；只读文件的租约已做。

## 两件便宜的事

据上面的分解定的两件：等回应的自旋自适应、stat 一类结果改定长。都要求同一方法的改前改后，Node 与 Chromium 各一份。

### 等回应的自旋自适应：试过，不做

现在：发出请求后先自旋 4000 次（约 28 µs）读状态字，没等到应答再 `Atomics.wait`。试的策略（只改 `SyscallClient.call` 里自旋的
次数，状态字与通道头不动）：

- **只看自己的历史**（p2）：本线程连续两次自旋都以睡下收场，之后只转 100 次；每 8 次调用照旧转满一次试探，转到了就恢复。没有全局状态。
- **按正在等的线程数 / 核数**（p5）：等着的线程计数放在门铃页没用的第 4–7 字节，等着的线程多于“核数 − 2”时只转 100 次。
- 早先一轮还试过固定 700 次、按自旋次数的滑动平均收敛、完全不转：都更慢（不转时 `getppid` 从 3 µs 涨到 11 µs）。

| 负载（中位数，ms；bench 为 ns/次） | Node 现在 | Node p2 | Node p5 | Chromium 现在 | Chromium p2 | Chromium p5 |
|---|--:|--:|--:|--:|--:|--:|
| filescan 1 个线程 | 65.2 | 54.1 | 51.7 | 38.8 | 37.3 | 41.5 |
| 2 个线程 | 69.4 | 65.4 | 65.6 | 30.8 | 29.8 | 37.1 |
| 4 个线程 | 81.3 | 86.2 | 80.3 | 28.7 | 30.4 | 34.7 |
| 8 个线程 | 88.2 | 96.1 | 96.3 | 53.3 | 49.6 | 51.9 |
| 4 个进程 | 80.7 | 83.6 | 98.6 | 29.9 | 39.9 | 38.4 |
| 8 个进程 | 97.2 | 111.8 | 123.5 | 53.0 | 48.6 | 59.4 |
| `getppid` / 1 字节 `write` | 3054 / 853 | 2992 / 966 | 2986 / 1097 | 2388 / 756 | 2524 / 914 | 3334 / 1106 |
| 连着 8 次 fork+exec | 387 | 394 | 401 | 102 | 100 | 106 |

Node 每种策略 4 轮交替、每轮 2 遍；Chromium 每种 2 轮、每轮 4 遍（各自换一份构建）。同一策略两次之间的差在 ±20% 上下。

验收要“4 个线程明显变快、其余不慢”，两种都没做到：4 个线程在两个宿主上都没快，p5 让多进程与 `write` 变慢，p2 在 Chromium 上让
4 个进程慢三成。原因：应答在自旋里到达时往返 3–5 µs，线程一旦睡下就要多付一次叫醒（几十微秒）；少转、早睡省下的那点核，抵不上
多出来的叫醒。4 个线程的长尾来自可运行的线程多于核，自旋次数治不了。Chromium 里内核有自己的 Worker，4 个线程本来就比 1 个快
（29 对 39 ms），Node 里慢是因为内核与事件循环共用主线程。所以没有提交改动，`SyscallClient` 照旧转 4000 次；状态字的含义与通道头
都没动（试验期间也一样：自旋与睡下都停在 REQUEST，资源上限按状态字采样的结果不受影响）。

### stat 结果按固定顺序回传：做了（bbf8a1b）

- 新的 kcall `fstat_fixed`（195）、`fstatat_fixed`（196）：内核把 13 个字段按 `KStat` 的顺序放进一个数字数组回来，不带字段名；WALI
  的 `stat`、`lstat`、`fstat`、`newfstatat`、`statx` 改用它们，读进一个复用的对象再写进结构体。回对象的 `fstat`、`fstatat` 留给
  JS 程序（src/nodejs）与 `posix_fadvise`。通道头与状态字不动，只是应答数据区里的编码换了。
- 为什么是数字数组：一次编码加解码，对象 1.8 µs、一块 Float64 字节 0.89 µs（每次要新建 ArrayBuffer；Chromium 里内核一侧反而多
  约 1 µs）、数字数组 0.34 µs。
- `getids` 也这样改过：`getppid` 快约 45%，但 bench 里紧接着的 1 字节 `write` 在 Chromium 稳定慢 14%（924 → 1051 ns，各 36 次；
  只改 stat 时 942 → 936），原因没查清，没有改。`getids` 本来就要随“进程自己的状态”在进程里答。

| | Node 改前 | Node 改后 | Chromium 改前 | Chromium 改后 |
|---|--:|--:|--:|--:|
| 每次 `fstat` 往返，filescan 1 个线程（µs） | 7.3 | 4.6 | 6.8 | 4.5 |
| 同上，4 个线程 | 35.4 | 21.1 | 19.0 | 12.9 |
| 每次 `fstatat` 往返，`ls -lR /usr`（µs） | 10.2 | 8.4 | 9.6 | 7.9 |
| filescan 1 / 2 / 4 / 8 个线程（ms） | 65.8 / 72.0 / 83.5 / 102.2 | 61.5 / 68.4 / 93.8 / 79.0 | 42.0 / 31.9 / 33.8 / 54.2 | 34.2 / 32.2 / 32.8 / 50.6 |
| filescan 1 / 4 / 8 个进程（ms） | 60.6 / 87.4 / 111.5 | 50.7 / 75.5 / 98.7 | 35.5 / 35.2 / 55.8 | 30.9 / 36.3 / 51.5 |
| `ls -lR /usr`，约 5200 次 `fstatat`（ms） | 253.8 | 254.6 | 145.1 | 137.9 |
| 连着 8 次 fork+exec（ms） | 455 | 460 | 111 | 108 |
| `getppid` / 1 字节 `write`（ns，代码没动） | 3744 / 1275 | 3203 / 1247 | 2885 / 986 | 2620 / 935 |

每次往返取统计开着的 box（Node 4 轮、Chromium 4 轮的平均），墙上时间取统计关的：Node 4 轮先后交替的中位数，Chromium 两边各 10 轮
（6 轮里改后的一版还带着 `getids` 的改动，不在这些负载的热路径上）。省下的在“取回”一段：Node 单线程 `fstat` 的取回 5.0 → 2.1 µs，
排队与内核处理不变。墙上时间单线程快 7–20%，多线程与多进程在噪声内或更快（Node 4 个线程那次 +12%，另两次同样编码的测量是 −2%、−4%）。

## 只读文件的租约：做了

项目所有者 2026-11-29 定：系统调用往返的延迟，先做“只读文件在进程一侧读”。

**是什么**。线程只读打开 memfs 上的普通文件（根文件系统镜像里的、tmpfs 的、卷里的）时，`openat` 的应答带一份“租约”：文件的
13 个 stat 字段、不超过 16 KiB 的文件连同它的全部内容，和线程通道末尾一个**租约字**的编号。此后这个描述符的 `read`、`readv`、`pread`、`lseek`、
`fstat`（含 `newfstatat`、`statx` 的 `AT_EMPTY_PATH`）、`posix_fadvise`、`close` 在线程自己的 Worker 里答
（`src/runtime/wali/lease.ts`），不进内核；内核一侧在 `src/kernel/lease.ts`。读一个小文件从 5 次调用（open、fstat、read、读到
EOF 的 read、close）降到 1 次。

**租约字**（`src/shared/channel.ts`）。每个线程的通道末尾 64 个 Int32：0 是没有租约；持有时是“文件偏移 + 1”，只有持有它的线程
改，而且只用 compare-and-swap 从自己上次留下的值改；−1 是线程已经关了文件、内核还没关。内核收回租约只做一件事：把这个字
原子地换成 0。换出来的旧值就是偏移（写回打开文件描述），或者说明线程已经关了它（内核随即把描述符关掉）。线程每次作答的
最后一步都看这个字：改偏移的调用 CAS 不成、不改偏移的调用发现字不是自己留下的值，就把这次的答案丢掉，照常进内核——那时
内核已经拿到了偏移。答案通过了，就等于内核在收回之前的那一刻答的。两个线程同时读一个描述符（一个持租约、一个经内核）时，
每个字节仍然只被读走一次。

**内核何时收回**（每条都有测试）：

- 有人经内核用这个描述符：进程的别的线程、线程自己发的不在 Worker 里答的调用（`sendfile`、`FIONREAD`、`dup`、加锁……）、
  fork（子进程共享偏移）、exec（新映像的运行时不认得它）、`/proc/<pid>/fd`。做法是描述符表的每个出口（`FdTable.get`、`entry`、
  `clone`、`entries`……）交出文件之前先收回。不读偏移、不共享文件的几个调用（`fstat`、`fcntl` 的 `F_GETFD`/`F_SETFD`/`F_GETFL`、
  `mmap`、`FIONREAD` 之外的 `ioctl`）走 `FdTable.held`，不收回：musl 的 `fopen(…, "re")`、Python 的 `isatty()` 之后照样在线程里读。
- 文件的内容或 stat 看得见的属性变了：写、截断、`chmod`、`chown`、`utimensat`、多一个或少一个名字、改名、被别的文件改名
  覆盖、宿主写文件、叠镜像、快照回滚（`MemFs.changed` 与几处直接的 `breakLeases`）。同一目录下别的文件怎么变都不收回。
- 有人开始用 inotify 看这个文件或它所在的目录（读和关闭从此是事件），或者给它加记录锁（关闭进程的任何一个描述符都要放掉
  它在这个文件上的记录锁，所以关闭必须立刻让内核知道；`flock` 与 OFD 锁是经描述符加的，那个描述符的租约随那次调用收回）。
  已经被看着、已经有记录锁的文件不发租约。
- 线程结束。

**关闭**。线程关一个租约里的文件只是把租约字标成“已关”（一次 CAS）。内核在下一次看的时候把描述符真的关掉：这个进程任何
线程的下一次调用被分发之前（`reapClosed`），以及描述符表被查的任何时候——别的线程再用这个号得 `EBADF`，下一次 `open` 拿到的
仍是最小的空号，fork 不会把它带给子进程，`umount` 与 `/proc/<pid>/fd` 看不到它。线程要在自己的 Worker 里睡（futex、
`nanosleep`）之前先发一个 `K.lease_sync`，免得关闭一直挂着。挂着的这一小段里，文件在内核里多开一会儿（内容留在内存里），
没有别的可见后果。

**字节怎么到程序手里**。随租约带回的内容和之后取的字节都在内核的应答里，也就是在通道里；线程直接从通道拷进程序的缓冲区，
直到它的下一次调用要把通道盖掉——那之前才把还没读的那一段另存一份（`SyscallClient.beforeCall`）。读完就关的文件因此只拷两遍
（内核的堆 → 通道 → 程序），和内核答的 `read` 一样。超过 16 KiB 的文件打开时什么内容都不带（它也许只是要被 `mmap`）：小的读
（不到 32 KiB）向内核要一个窗口（`K.lease_pread`，读的大小的 8 倍，16–32 KiB），之后的读从窗口里答；32 KiB 以上的读、读到文件
末尾的读，缺多少要多少。窗口有意开得小：内核一次只服务一个线程，等它拷很多字节的线程自旋不到头就睡下了；一个线程为它的文件留的
字节也因此有界（每个租约字至多一个窗口）。

**哪些不发租约**：不是只读打开的；外部存储（本地目录、OPFS、Blob）、procfs、设备；打开文件描述已经有别的引用（经
`/proc/self/fd` 再打开的）；线程的 64 个租约字用完；审计在等这次打开的关闭；`boot({ trace: true })`（每个调用都要看得见）与
`boot({ fileLeases: false })`。JS 可执行文件（Node.js）的 fs 不走这条路，不受影响。

**进程之间仍然不共享内存**。租约字在线程自己的通道里（内核与这一个线程之间）；内容是内核按这次打开的权限检查交给这一个线程的
副本，在它的 Worker 里（通道、或 JS 堆里的缓冲区），程序（Wasm）够不着，别的进程拿不到。

**语义的核对**。`tests/programs/lease.c` 的每条期望先在真实 Linux 上跑过（`tests/programs/native/`），再在 box 里开、关租约各跑
一遍，结果相同：单个描述符的读、定位、EOF 与错误码，描述符号的复用，跨窗口的大文件与 `readv`，100 个文件同时打开（超过租约字
数），别的描述符写、追加、截断之后读到什么，`chmod`、链接数、时间在 `fstat` 里，改名与被覆盖，`dup`、fork、exec 共享偏移，
`sendfile`，`mmap`，`flock` 与记录锁在关闭时立刻放掉，inotify 的事件一个不多一个不少，两个线程互相读对方打开的描述符，以及两个
线程同时把一个描述符读到底（每条记录恰好被读一次；200 轮里收回都落在读的半路上）。单元测试（`tests/unit/lease.test.ts`）把线程
一侧与内核一侧各自对着假的另一半测；宿主写文件、快照回滚、别的进程列描述符在 `tests/integration/lease.test.ts`；浏览器里同一个
程序是一步（`tests/e2e/steps/12-file-leases.mjs`）。

**顺带**：`openat` 不用等的时候当场答（`Vfs.openSoon`；以前总是异步，每次打开在内核的循环里多转几圈，约 2 µs）。

**数字**（Node 22，4 核 15 GB 的云端容器；`filescan`，同一个进程里起几个 box 交替跑 13–15 轮，取中位数，ms）。改之前 = 这次改动
之前的树；关 = 现在的树 `fileLeases: false`；开 = 默认。

| 负载 | 改之前 | 关 | 开 | 开 / 改之前 |
|---|--:|--:|--:|--:|
| 1 KiB × 2000 个文件，1 个线程 | 25.6 | 25.6 | 17.4 | 0.68 |
| 同上，4 个线程 | 17.9 | 15.1 | 13.5 | 0.76 |
| 同上，1 个进程 | 26.5 | 22.9 | 17.1 | 0.65 |
| 同上，4 个进程 | 17.4 | 15.7 | 11.9 | 0.68 |

| 负载（1 个线程 / 4 个线程） | 关 | 开 | 开 / 关 |
|---|--:|--:|--:|
| 16 KiB × 1000，每次读 4 KiB | 46.5 / 24.3 | 39.2 / 26.2 | 0.84 / 1.08 |
| 64 KiB × 500 | 62.0 / 31.4 | 54.9 / 27.5 | 0.89 / 0.88 |
| 1 MiB × 40 | 72.9 / 34.8 | 58.9 / 34.2 | 0.81 / 0.98 |
| 1 KiB × 1000，每个文件之后算 100 µs（墙上含这 100 ms） | 154.8 / 64.6 | 149.2 / 56.1 | 0.96 / 0.87 |

Chromium（无头，同一台机器，页面模式；`node tests/e2e/lease-bench.mjs`：页面上起两个 box，一开一关，交替 11 轮的中位数，ms）：

| 负载（1 个线程 / 4 个线程） | 关 | 开 | 开 / 关 |
|---|--:|--:|--:|
| 1 KiB × 2000 | 25.2 / 14.8 | 18.9 / 13.3 | 0.75 / 0.90 |
| 同上，1 个进程 / 4 个进程 | 22.2 / 15.6 | 15.6 / 10.2 | 0.71 / 0.65 |
| 16 KiB × 1000，每次读 4 KiB | 38.4 / 19.1 | 28.6 / 13.9 | 0.75 / 0.73 |
| 64 KiB × 500 | 56.7 / 35.8 | 44.7 / 28.4 | 0.79 / 0.79 |
| 1 MiB × 40 | 70.7 / 35.9 | 54.4 / 31.3 | 0.77 / 0.87 |
| 1 KiB × 1000，每个文件之后算 100 µs（墙上含这 100 ms） | 115.4 / 49.1 | 111.9 / 51.3 | 0.97 / 1.04 |

`bench` 的几项（系统调用往返、1 字节 `write`、tmpfs 读写、管道、fork）三棵树之间的差都在噪声里（往返 2.7 / 2.5 / 2.9 µs）：
别的调用没有变慢。单次测量的离散约 ±15%，4 个线程读大文件的几格尤其（1.08 那一格的最小值是 17.0 对 18.5）。调用数
（2000 个 1 KiB 文件）：`read` 4001 → 1，`fstat` 2001 → 1，`close` 2001 → 1，`openat` 不变。

怎么读这些数：

- **紧凑循环里每个文件 12.8 → 8.7 µs**，没有到当初估的 8 µs 以下：剩下的那一次 `openat` 本身就要 7–8 µs（进程一侧解路径、
  编码约 1.4 µs，往返约 2 µs，内核里走路径、建打开文件、编应答约 3–4 µs）。再要快，得让 `openat` 自己便宜，或者少开。
- **文件之间隔着计算时，Node 宿主上几乎不变**（最后一行）：Node 宿主的内核没活干就睡（`idleSpinMs` 为 0），叫醒一次约 45 µs，
  而一串调用里只有第一个付这笔钱——租约省掉的是串里后面那几个便宜的（各 2–4 µs），每个文件的开销 55 → 49 µs。Chromium 里内核
  先空转 0.5 ms 才睡，同一个负载每个文件的开销只有 15.4 µs，开了租约 11.9 µs（墙上被那 100 ms 的计算盖住，看着也是 0.97）。
  所以这一项对浏览器比对 Node 宿主更值——大文件那几行也是（Chromium 省两成多，Node 一到两成）；Node 宿主上“叫醒内核”仍是
  大头（上文“判断”的第 4 条）。
- **文件越大，省得越少：时间去了拷字节，租约省不掉**。每个字节拷两遍（内核的堆 → 通道，通道 → 程序），两遍读的都是本核缓存里
  没有的数据（文件内容是冷的；通道里的字节刚由内核那个核写下），这台机器上各约 0.45 µs/KiB（2 GiB/s 上下；同一块数据反复拷是
  17–45 GiB/s，`TypedArray.set` 本身不慢）。CPU 画像里读一个 64 KiB 的文件，内核编应答 29 µs、线程从通道拷出 28 µs，合起来是每个
  文件 105 µs 的一多半。要省只能少拷一遍：内核同步答得了的读，直接写进进程的线性内存（内核本来就持有它），不经通道——这对开不开
  租约的读都有用，是下一步的候选。

**没量的**：Firefox、WebKit、frame 模式里的数字（`tests/e2e/lease-bench.mjs` 认 `BROWSER=` 与 `--frame`），与真实程序的画像
（Python 导入、`grep -r`、`git`、命令清单整体）——云端容器里只有 Chromium、没有程序包（release 的附件下不到），要在工作站重跑
`npm run profile:compat` 与 `npm run profile:browser`。预期：读文件密的负载（Python 导入、`grep -r`、`rg`）进内核的调用少两到
三成，墙上时间的变化要量了才知道。

**局限**：统计（`KernelOptions.stats`、`/proc/kstats`）只数进内核的调用，在线程里答的不计；这些调用的 CPU 时间算在用户态。
`fcntl(F_SETFD)`、`isatty()` 的 `ioctl`、`mmap` 仍各是一次调用（不收回租约）。路径类的调用（`stat`、`access`、`readlink`）不受益，
它们在命令清单里比 `read` 多。外部存储上的文件不发租约。

## 局限与没做到的

- **宿主**：兼容性的结论与宿主无关（同一个内核、同一套程序）。时间量了 Node 与 Chromium 的页面模式；Firefox、WebKit 与 frame 模式
  没量（`browser.mjs` 只接了 Chromium 的页面模式），Chromium 里排队与取回的拆分受 5 µs 时钟精度所限。
- **参考端是 Ubuntu 默认的用户态**：awk 是 mawk 而不是 gawk（`gensub`、`strftime` 这类 gawk 扩展因此不在清单里），Python、Node、git
  的版本也比 box 旧；版本号、安装路径、PATH 这类必然不同的输出只比退出码。
- **权重是估计**，不是从 agent 日志统计出来的；有真实的 agent 命令日志后应据此重排。
- **没覆盖**：交互式程序（vim、`less` 翻页、REPL）、长驻的服务器（只测了起来、请求一次、停掉）、TLS 与外网、`apt`/`pip` 真正安装、
  多用户与权限（box 里只有 root）。
- **测量本身有代价**：统计开着时每次调用多 1–2 µs；表里的往返与排队含这部分，墙上时间取统计关的那个 box。Node（JS 可执行文件）
  的调用只有内核一侧的数，它的往返没有计入。
- **内核缺口**：`rm -rf` 那处已修（c6636cd，单独一个提交）；原始套接字只记录。画像的数字（“多线程同时读文件”一节除外）是修之前量的，
  修复只改目录读取，不影响那些数字。
