# Shell 兼容性与系统调用画像

AI agent 的模型循环跑在 box 外面，把 box 当执行沙箱，不断发 shell 命令进来。这份文档回答两件事：

1. agent 最常发的 shell 命令，在 box 里与真实 Linux 差在哪、先补哪些命令（`tests/compat/run.mjs`，基线 `tests/compat/baseline.json`）；
2. 系统调用往返与进程启动的时间花在哪，“把最常用的系统调用放到进程自己的 Worker 里处理”值不值得做（`tests/compat/profile.mjs`，
   数字 `tests/compat/profile.json`，内核的统计开关 `KernelOptions.stats`）。

**一句话**：494 条命令里 367 条与 Ubuntu 完全一致（74%，按权重 77%）；git 全对，移植的程序（bash、Python、Node、curl）几乎全对，
差距集中在 BusyBox 的 GNU 选项（`grep --include`、`find -printf`、`date -d`、`ps aux`）和 box 里没有的工具（`rg`、`jq`、`pytest`、
`make`）；内核缺口两处：`rm -rf` 删不净大目录（影响最大，已修，提交 c6636cd）和原始套接字。时间上，连着起进程时等 Worker 加载是最大的一块（远大于系统调用往返），
应先改；把进程自己的状态（匿名映射、信号掩码与处置、几个 id）搬进 Worker 值得做，预期再省约 8%（各负载 1–16%）。

## 怎么跑

```bash
npm run test:compat                      # 全部清单，约 5 分钟；-- --only '<正则>' 只跑部分
npm run test:compat -- --save            # 存基线 tests/compat/baseline.json
npm run profile:compat                   # 画像，约 45 分钟；结果 tests/compat/out/profile.json
```

- 都不进 `npm test`。要 `demo/apps`（BusyBox、bash、git、curl、Python、Node 与 npm）。每次运行都与基线比较，打印哪些条目的分类变了；别的线补了 GNU 工具后重跑，看“与基线相比”一节即可。
- 参考端就是跑脚本的这台 Linux。本文的基线在云端容器（Ubuntu 24.04.5）里跑出，除镜像自带的之外用 apt 装了
  `tree rsync xxd bsdextrautils zstd sqlite3 openssh-client dnsutils gettext-base fd-find ripgrep net-tools iproute2
  iputils-ping shellcheck dos2unix`，`pip install pytest`，`fd` 链到 `fdfind`。参考端没有的工具记为 `ref-missing`，不计入通过率。
- 画像的 npm 负载要 vite 夹具（`node tools/nodejs/fetch-fixtures.mjs vite`），并在第一次运行时 `npm pack` 一遍它的 20 个包
  （要能访问 npm registry），之后只用本地文件。
- 文件：`commands.json`（清单）、`fixture.mjs`（夹具）、`lib.mjs`（两侧的环境、执行、HTTP 服务）、`run.mjs`（比对）、
  `profile.mjs`（画像）、`baseline.json`（比对基线）、`profile.json`（本文画像数字的那一次）。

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
| 核心工具 | GNU coreutils 9.4、grep 3.11、sed 4.9、findutils 4.9、tar 1.35；awk 是 **mawk** 1.3.4（Ubuntu 默认） | BusyBox 1.36.1（350 个小程序） |
| shell | bash 5.2.21 | bash 5.3.20 |
| git / curl | 2.43.0 / 8.5.0（OpenSSL） | 2.56.1 / 8.23.0（mbedTLS） |
| Python / Node / npm | 3.13.18 / 22.23.4 / 10.9.9 | 3.14.10 / 26.13.1 / 11.20.0 |
| 其他 | jq 1.7、ripgrep 14.1、GNU make 4.3、gcc 13、perl、sqlite3 3.45.1 | sqlite3 3.45.0、Lua、Vim、ffmpeg |

### 各类通过率

通过率按条数，加权通过率按权重；可用率把“只有报错措辞不同”也算作通过。

| 类别 | 条数 | 一致 | 报错措辞 | 输出不同 | 缺命令 | 选项不支持 | 内核 | 通过率 | 加权通过率 | 加权可用率 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 看文件 | 53 | 38 | 1 | 10 | 2 | 2 | 0 | 72% | 72% | 74% |
| 搜索 | 60 | 35 | 0 | 2 | 13 | 10 | 0 | 58% | 56% | 56% |
| 文本处理 | 76 | 58 | 0 | 5 | 13 | 0 | 0 | 76% | 78% | 78% |
| 文件操作 | 42 | 33 | 4 | 3 | 2 | 0 | 0 | 79% | 85% | 91% |
| 打包压缩 | 18 | 12 | 0 | 2 | 2 | 2 | 0 | 67% | 73% | 73% |
| 进程管理 | 28 | 19 | 1 | 5 | 2 | 1 | 0 | 68% | 67% | 70% |
| git | 72 | 72 | 0 | 0 | 0 | 0 | 0 | 100% | 100% | 100% |
| 网络 | 24 | 17 | 2 | 0 | 4 | 0 | 1 | 71% | 78% | 85% |
| 环境与系统信息 | 35 | 21 | 0 | 6 | 8 | 0 | 0 | 60% | 69% | 69% |
| Python | 36 | 28 | 0 | 2 | 6 | 0 | 0 | 78% | 80% | 80% |
| Node/npm | 33 | 29 | 0 | 1 | 3 | 0 | 0 | 88% | 94% | 94% |
| 构建工具 | 17 | 5 | 0 | 0 | 12 | 0 | 0 | 29% | 36% | 36% |
| **合计** | 494 | 367 | 8 | 36 | 67 | 15 | 1 | 74% | 77% | 78% |

### 差异来自哪里

| 出处 | 条数 | 一致 | 报错措辞 | 输出不同 | 缺命令 | 选项不支持 | 内核 | 加权通过率 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| BusyBox 小程序 | 241 | 186 | 7 | 32 | 0 | 15 | 1 | 78% |
| 移植的程序（bash、git、Python、Node、curl…） | 177 | 172 | 1 | 2 | 2 | 0 | 0 | 98% |
| bash 内建 | 7 | 7 | 0 | 0 | 0 | 0 | 0 | 100% |
| box 里没有的工具 | 67 | 0 | 0 | 2 | 65 | 0 | 0 | 0% |
| /proc、/etc 等 | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 100% |

“移植的程序”缺的 2 条是 Python 的第三方包；“box 里没有的工具”记作输出不同的 2 条，是 `command not found` 被重定向吞掉的探测（`command -v apt-get`、`pip list 2>/dev/null`）。

- **移植的程序几乎都对**：git 72 条全部一致；Python、Node、curl、bash 的差异只有版本措辞（`npm run` 列脚本、curl 进度条）和
  架构（见下）。Python 缺的是第三方包（`pytest`、`numpy`、`requests`）。
- **BusyBox 小程序**是剩下的大头：选项不认（直接报用法）和输出格式不同各占一半。
- **box 里根本没有的工具**按权重排在最前：`rg`、`jq`、`pytest`、`make`、`perl`、`sudo`、`rsync`、`zip`、`cc`/`gcc`、`file`、`column`。
- **内核**两条：`rm -rf` 删不净大目录（影响面大，已修）与 `ping` 的原始套接字。

### 补什么：按工具汇总的缺口

把同一工具的未通过条目的权重加起来，越靠前越该先补。

| 工具 | 出处 | 条数 | 权重合计 | 分类 |
|---|---|--:|--:|---|
| `rg` | missing | 11 | 66 | 缺命令 11 |
| `grep` | busybox | 8 | 51 | 选项不支持 8 |
| `jq` | missing | 11 | 49 | 缺命令 11 |
| `ls` | busybox | 6 | 25 | 输出不同 5、选项不支持 1 |
| `ps` | busybox | 4 | 19 | 输出不同 3、选项不支持 1 |
| `find` | busybox | 4 | 18 | 选项不支持 2、输出不同 2 |
| `tree` | busybox | 3 | 17 | 输出不同 3 |
| `pytest` | missing | 2 | 14 | 缺命令 2 |
| `wc` | busybox | 2 | 14 | 输出不同 2 |
| `make` | missing | 3 | 14 | 缺命令 3 |
| `diff` | busybox | 3 | 14 | 输出不同 3 |
| `du` | busybox | 3 | 14 | 输出不同 2、选项不支持 1 |
| `python3` | program | 3 | 10 | 缺命令 2、输出不同 1 |
| `date` | busybox | 3 | 10 | 输出不同 3 |
| `perl` | missing | 3 | 10 | 缺命令 3 |
| `timeout` | busybox | 2 | 9 | 输出不同 1、报错措辞 1 |
| `sudo` | missing | 2 | 8 | 缺命令 2 |
| `rsync` | missing | 2 | 7 | 缺命令 2 |
| `cat` | busybox | 1 | 6 | 报错措辞 1 |
| `tar` | busybox | 2 | 6 | 输出不同 1、选项不支持 1 |
| `apt-get` | missing | 2 | 6 | 缺命令 1、输出不同 1 |
| `unzip` | busybox | 1 | 5 | 输出不同 1 |
| `zip` | missing | 1 | 5 | 缺命令 1 |
| `cc` | missing | 1 | 5 | 缺命令 1 |
| `curl` | program | 1 | 5 | 报错措辞 1 |
| `uname` | busybox | 1 | 5 | 输出不同 1 |
| `cp` | busybox | 2 | 5 | 报错措辞 2 |
| `gcc` | missing | 1 | 4 | 缺命令 1 |
| `patch` | busybox | 1 | 4 | 输出不同 1 |
| `xargs` | busybox | 1 | 4 | 输出不同 1 |
| `column` | missing | 1 | 4 | 缺命令 1 |
| `file` | missing | 1 | 4 | 缺命令 1 |
| `xz` | busybox | 1 | 3 | 选项不支持 1 |
| `cargo` | missing | 1 | 3 | 缺命令 1 |
| `cmake` | missing | 1 | 3 | 缺命令 1 |
| `go` | missing | 1 | 3 | 缺命令 1 |
| `mkdir` | busybox | 1 | 3 | 报错措辞 1 |
| `rm` | busybox | 1 | 3 | 报错措辞 1 |
| `tsc` | missing | 1 | 3 | 缺命令 1 |
| `lsof` | busybox | 1 | 3 | 输出不同 1 |

### 最值得先补的前 30 项（按权重）

| # | 权重 | 条目 | 命令 | 分类 | 出处 |
|--:|--:|---|---|---|---|
| 1 | 10 | search/grep-rn | `grep -rn 'TODO' --exclude-dir=.git .` | 选项不支持 | busybox |
| 2 | 10 | search/rg | `rg 'TODO'` | 缺命令 | missing |
| 3 | 9 | search/grep-include | `grep -rn 'TODO' --include='*.py' .` | 选项不支持 | busybox |
| 4 | 9 | search/rg-n | `rg -n 'def ' app` | 缺命令 | missing |
| 5 | 8 | python/pytest-m | `python3 -m pytest -q` | 缺命令 | missing |
| 6 | 8 | search/grep-exclude-dir | `grep -rn 'require' --exclude-dir=node_modules --exclude-dir=.git .` | 选项不支持 | busybox |
| 7 | 8 | search/rg-files | `rg --files \| sort \| head -20` | 缺命令 | missing |
| 8 | 8 | view/wc-l | `wc -l data/*.txt` | 输出不同 | busybox |
| 9 | 7 | text/jq-length | `jq '.items \| length' data/items.json` | 缺命令 | missing |
| 10 | 6 | build/make | `make` | 缺命令 | missing |
| 11 | 6 | net/curl-json-jq | `curl -sS $SRV/json \| jq -r .name` | 缺命令 | missing |
| 12 | 6 | process/ps-aux | `ps aux \| head -1` | 输出不同 | busybox |
| 13 | 6 | process/timeout | `timeout 1 sleep 5; echo $?` | 输出不同 | busybox |
| 14 | 6 | python/pytest | `pytest -q` | 缺命令 | missing |
| 15 | 6 | search/grep-rl | `grep -rl 'require(' --include='*.js' .` | 选项不支持 | busybox |
| 16 | 6 | search/rg-glob | `rg -n 'TODO' --glob '*.py'` | 缺命令 | missing |
| 17 | 6 | search/rg-l | `rg -l 'require'` | 缺命令 | missing |
| 18 | 6 | text/jq-obj | `jq '.scripts' package.json` | 缺命令 | missing |
| 19 | 6 | text/jq-r | `jq -r '.items[].name' data/items.json \| head -3` | 缺命令 | missing |
| 20 | 6 | view/cat-missing | `cat nonexistent.txt` | 报错措辞 | busybox |
| 21 | 6 | view/ls-lh | `ls -lh data` | 输出不同 | busybox |
| 22 | 6 | view/tree | `tree` | 输出不同 | busybox |
| 23 | 6 | view/tree-L2 | `tree -L 2` | 输出不同 | busybox |
| 24 | 6 | view/wc-l-src | `wc -l app/*.py src/*.js` | 输出不同 | busybox |
| 25 | 5 | archive/unzip-l | `unzip -l ../docs.zip` | 输出不同 | busybox |
| 26 | 5 | archive/zip-r | `zip -qr out.zip src && unzip -l out.zip \| tail -1` | 缺命令 | missing |
| 27 | 5 | build/cc-hello | `printf '#include <stdio.h>\nint main(void){puts("hi");return 0;}\n' > ` | 缺命令 | missing |
| 28 | 5 | build/make-test | `make test` | 缺命令 | missing |
| 29 | 5 | net/curl-I | `curl -I $SRV/` | 报错措辞 | program |
| 30 | 5 | process/ps-ef | `ps -ef \| head -1` | 输出不同 | busybox |

把前 30 项与上表合起来看，建议的顺序：

1. **GNU grep**（`--include`、`--exclude-dir`、`-P`、`--line-number` 等长选项）——agent 搜代码的第一选择，BusyBox 版本对这些直接报用法。
2. **ripgrep 与 jq**——agent 的系统提示常直接要求用 `rg`；`curl … | jq` 是看 API 输出的固定写法。
3. **GNU coreutils**（`ls --time-style`/`-lh` 取整、`wc` 的列宽、`date -d` 的自然语言日期、`du --max-depth`、`timeout` 超时退出码
   124、`realpath --relative-to`、`stat`、`sort`）与 **GNU findutils**（`-printf`）、**GNU diff/patch**（`diff` 默认的普通格式、
   `diff -r` 的 `Only in` 与 `diff -urN` 的头、`patch --dry-run` 的措辞）、**procps**（`ps aux`/`-ef`/`-p`，`lsof` 不认参数）。
   正在另一条线上编的 coreutils 会覆盖其中一大半。
4. **pytest**（Python 包）、**make**、**perl**、**tree**（BusyBox 的 `tree` 不认任何选项，`-L 2` 被当成目录名；字符画也不按 `LC_ALL=C` 退回 ASCII）。
5. 其后：`sudo`（agent 装包前习惯加，哪怕已是 root；一个直接执行参数的替身就够）、`zip`、`rsync`、`file`、`column`、`envsubst`、
   `numfmt`、`getconf`、`locale`、`tput`、`xz` 压缩（BusyBox 的只会解压，`tar -cJf` 因此失败）、`pip`（只有 `pip3`）。
6. 构建工具链（`cc`/`gcc`/`g++`/`cmake`/`go`/`cargo`/`java`）不在这一波的范围里，agent 在 box 里遇到会退回别的做法。

### 内核缺口

| 条目 | 现象 | 原因 | 影响 |
|---|---|---|---|
| `fileops/rm-rf-many` | 目录里条目超过约 60 个时 `rm -rf` 失败，`Directory not empty`，留下约一半文件（100 个留 35 个，500 个留 249 个） | `src/kernel/fs/file.ts` 的目录 `readdir` 把位置记成“第几项”：边读边删时后面的项前移，下一批从删过之后的下标读起，跳过一半 | 大：`rm -rf node_modules`、删 venv、`git clean -fdx`、任何“读一批删一批”的程序。**已修**（c6636cd）：流在开头时记下名字列表，位置是其中的下标，每批只返回仍在的名字；语义与 Linux 的 tmpfs 核对过（仍在的项恰好一次，读到前被删的不返回，打开后新加的不返回，`d_off` 在删掉前面的项后仍有效，回到 0 看到当时的目录），`tests/programs/dirscan.c` 与 BusyBox 的 500 项 `rm -rf` 守着 |
| `net/ping` | `ping: can't create raw socket: Protocol not supported` | `socket(AF_INET, SOCK_RAW)` 回 EPROTONOSUPPORT | 小：agent 偶尔用 ping 探网络 |

另有一处不计入“内核”的差异与内核有关：`du` 的数字比 GNU 小。`du` 按 `st_blocks` 算，box 报的是字节数按 512 向上取整（63 893
字节记 125 块、37 字节记 1 块），Linux 的 tmpfs、ext4 按 4 KiB 分配（128 块、8 块）；只影响磁盘占用的估计。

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
  就睡）。浏览器没量。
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
   stat 对象），`read` 的取回 1.1 µs。
3. **只读普通文件的 `read`/`openat`/`close`/`fstat` 能不能在进程一侧完成**：现在不能，文件内容在内核 Worker 的 JS 堆里（memfs 的
   字节数组、从镜像按需读入的块、外部存储的驱动），描述符表、打开文件描述（偏移在 fork、dup 后共享）、路径解析也都在内核。
   能做的形态是“租约”：
   - `openat` 仍进内核（路径解析、权限、分配描述符）。对以只读打开、此刻没有写者的普通文件，内核把内容放进一块
     SharedArrayBuffer 交给进程；之后 `read`/`pread`/`lseek`/`fstat` 在进程里对这块内存做，`close` 在进程里记下，随下一次系统调用
     捎给内核。
   - 内核在这些时候收回租约（进程下一次用这个描述符时回到内核）：有人以写方式打开、截断、写入、改名覆盖这个文件；描述符被 `dup`
     或随 fork 继承（偏移要共享）；有 inotify 在看它（`IN_ACCESS`、`IN_CLOSE_NOWRITE` 要由内核发）。
   - 收益：`filescan` 每个文件 5 次调用省 4 次，单线程每个文件约 26 → 8 µs，多线程时排队随之变短；`rg` 每个文件约 10.7 次调用，能省
     `read`×3、`fcntl(F_SETFD)`、`close`、`fstat` 一类约 5–6 次。
   - 代价：文件内容要放进共享内存并计入内存（要与改 `mm.ts`、`mempool.ts` 的线协调），可写的 memfs 文件要在收回租约时处理好并发；
     正确性全靠收回租约的那几处，测试要覆盖 fork、dup、并发写、inotify。判断：可行、收益明确，但工程量中等偏大，排在 Worker 复用与
     “进程自己的状态”之后。在它之前有两件便宜的事：**等回应的自旋按核数收敛**（等着的线程多于空闲的核时少自旋、早睡，把核让给
     内核线程）；**stat 一类结果改用定长的二进制布局**（`fstat`/`fstatat` 每次省 2–4 µs，`fstatat` 在命令清单里排第三）。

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

## 判断：值不值得把系统调用搬到进程一侧

**值得做，但只搬“进程自己的状态”那一类，预期省下墙上时间的 5–15%（命令清单整体约 8%）；它排第二。排第一的是进程启动：连着起进程
时每个新进程要等 30–45 ms 让 Worker 加载完，命令清单里这部分占墙上时间的约三分之一，改法比搬系统调用简单，收益是它的几倍。**

1. **先改 Worker 的复用（不是系统调用路径）**。按收益排：
   - 进程退出后把 Worker 还回池子，而不是 `terminate()`：让线程从 `park()` 以异常展开回到 Worker 的事件循环（不再回到用户代码，
     DEAD 状态的保证不变）、清掉运行时状态，再收下一条启动消息。`execve` 已经是同一个 Worker 换映像，这条路是通的。
   - 池子先给最早建好的 Worker（先进先出），取用后按最近的取用速度补足；加大池子只有在这之后才有用。
   - 浏览器里量一次 Worker 从创建到能收消息要多久（Node 里 30–40 ms，含加载类型擦除后的 TS 模块；浏览器加载的是打包好的脚本，可能
     快得多），按结果定池子的大小。
   预期：连着 fork 从每次约 50 ms 降到约 15–20 ms（`fork-idle` 的数，其中实例化 3–5 ms、复制内存 2–3 ms、内核 fork 的其余部分），
   管道、shell 脚本、`configure`、npm 的生命周期脚本、git 的子命令与预读线程快 2–3 倍；单条命令（两条命令之间池子已经热了）基本不变。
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
   每次调用的时间却涨到 5–10 倍，涨在排队与取回（见“多线程同时读文件”）。便宜的两步：等回应的自旋按核数收敛，stat 一类结果改定长
   二进制；更大的一步是只读文件的租约。核数更多的机器上值得复测。

一句话：先让 Worker 复用（省三分之一），再搬进程自己的状态（省一成左右）；文件系统类的调用不整体搬，多线程时先治叫醒（自旋策略、
编解码），只读文件的租约放在其后。

## 局限与没做到的

- **只在 Node 宿主上量**。兼容性的结论与宿主无关（同一个内核、同一套程序）；时间的数字只代表 Node（内核在主线程、`idleSpinMs` 为 0、
  Worker 从类型擦除的 TS 模块加载）。浏览器里的往返与 Worker 启动没有量，改动前应在三种浏览器里各量一次 `fork-burst` 与 `git-status`。
- **参考端是 Ubuntu 默认的用户态**：awk 是 mawk 而不是 gawk（`gensub`、`strftime` 这类 gawk 扩展因此不在清单里），Python、Node、git
  的版本也比 box 旧；版本号、安装路径、PATH 这类必然不同的输出只比退出码。
- **权重是估计**，不是从 agent 日志统计出来的；有真实的 agent 命令日志后应据此重排。
- **没覆盖**：交互式程序（vim、`less` 翻页、REPL）、长驻的服务器（只测了起来、请求一次、停掉）、TLS 与外网、`apt`/`pip` 真正安装、
  多用户与权限（box 里只有 root）。
- **测量本身有代价**：统计开着时每次调用多 1–2 µs；表里的往返与排队含这部分，墙上时间取统计关的那个 box。Node（JS 可执行文件）
  的调用只有内核一侧的数，它的往返没有计入。
- **内核缺口**：`rm -rf` 那处经主会话批准已修（c6636cd，单独一个提交）；原始套接字只记录。画像的数字（“多线程同时读文件”一节除外）是修之前量的，
  修复只改目录读取，不影响那些数字。
