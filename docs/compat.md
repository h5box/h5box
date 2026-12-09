# Shell 兼容性与系统调用画像

> 入口与基线：`npm run test:compat`（`tests/compat/run.mjs`，基线 `tests/compat/baseline.json`）、`npm run profile:compat`（`tests/compat/profile.mjs`）与 `npm run profile:browser`（`tests/compat/browser.mjs`，汇总 `tests/compat/profile.json`）；均手动运行，不进 `npm test` / `npm run regress`。GNU 用户态明细见 [userland.md](userland.md)，进程启动、Worker 复用与 `posix_spawn` 见 [process-start.md](process-start.md)，Node / npm / CPython 专题兼容道见 [compat/](compat/)。

**一句话现状**：装上 GNU 用户态与 `rg`/`fd` 后，参考端有工具的 477 条里 **435 条**与 Ubuntu 24.04.5 完全一致（**91%**，按权重 **94%**；装前 364 条，76%），`git` 72/72 全对。性能上，Worker 复用（命令清单 Node 侧合计 72.3 → 35.5 s，[process-start.md](process-start.md)）、stat 定长回传与[只读文件的租约](#只读文件的租约做了)（纯开/读/关循环快约三成，Node 真实负载在噪声内）均已落地；等回应的自旋自适应试过且不快，未改；把**进程自己的状态**（匿名 `mmap`、信号掩码与处置、几个 id）搬进 Worker 仍未做，预期两边各省 8–9%。

## 命令兼容性

### 清单从哪来

- **来源与口径**：494 条（12 类）按对编程类 agent（Codex CLI、Claude Code、SWE-agent、OpenHands 及终端评测）行为的了解自编，未照搬数据集、非真实日志统计；权重（1 偶见 / 5 常见 / 10 几乎每次会话）仅为排序估计值。
- **参考端环境**：参考端即本机 Linux。本文基线在 Ubuntu 24.04.5 容器跑出，`awk` 为默认 `mawk 1.3.4`（故清单不含 `gensub`/`strftime` 等 gawk 扩展）。完整参考端另需 apt 安装 `tree rsync xxd bsdextrautils zstd sqlite3 openssh-client dnsutils gettext-base fd-find ripgrep net-tools iproute2 iputils-ping shellcheck dos2unix` 及 `pip install pytest`（并将 `fd` 链到 `fdfind`）；参考端缺的工具记 `ref-missing`，不计入通过率。
- **两处易踩坑的比对约定**：
  - BusyBox 的 `cp -a` 与 `tar` 不保留目录时间戳，每条命令重置夹具后必须补跑 `dirtimes.sh` 恢复目录时间。
  - box 侧经 `exec </dev/null` 给 `/dev/null` 作标准输入（非空管道），否则 `rg PATTERN` 会去搜标准输入。
- **依赖**：全部脚本需 `demo/apps`；`profile:compat` 的 npm 负载另需 `node tools/nodejs/fetch-fixtures.mjs vite`，且首次运行会访问 npm registry 执行 `npm pack`。

### 基线结果与缺口判断

以下来自 `tests/compat/baseline.json`（2026-11-17；该次参考端未装上述可选 apt 包，17 条记 `ref-missing` 不计，`dos2unix`/`netstat -tlnp` 因参考端缺工具记输出不同，`python3 -m pytest` 两边均缺模块记报错措辞；装 GNU 用户态前后对比见 [userland.md](userland.md)）。通过率按条数，加权通过率按权重，可用率把“仅报错措辞不同”也算作通过：

| 类别 | 条数 | 一致 | 报错措辞 | 输出不同 | 缺命令 | 选项 | 内核 | 通过率 | 加权通过率 | 加权可用率 |
| --- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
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

- **出处分布**：移植程序 414/427 一致（加权 98%；`git` 72/72 全对，余下多为版本措辞与 `ps`），BusyBox 小程序仅剩 17 条（12/17 一致，加权 79%：`netstat`/`lsof`/`nc`/`dos2unix`/`killall` 等），bash 内建 7/7、`/proc` 2/2，盒里没有的工具 24 条（缺命令 22、`python3 -m pytest` 报错措辞 1、`pip list 2>/dev/null` 重定向吞错记输出不同 1）。
- **缺口取舍**（逐工具汇总与条目权重见 `tests/compat/baseline.json`）：
  - **可补**：`pytest`、`pip` 别名（盒里只有 `pip3`）、纯 Python 包 `requests`、`perl`；小权重工具中 `getconf`/`locale`/`zgrep` 记在 [userland.md](userland.md)，`lscpu`/`getent`/`strace` 同样未带。`numpy` 等 23 个原生包现已可经 `mkrootfs --wheels` 预装（[dynamic-loading.md](dynamic-loading.md)），但 `tests/compat/lib.mjs` 默认不传 `--wheels`，基线仍计缺。
  - **非缺口 / 不在默认镜像**：`ps aux`/`-ef`/`ps | grep` 差异来自进程树本身及 PID 列宽（盒内 `pid_max = 4194304`，参考端 `32768`）；`apt-get`/`docker` 为有意替身（[userland.md](userland.md)）；默认镜像未预装 `yarn`/`pnpm`（可经 `npm`/Corepack 或替身安装运行，见 [compat/npm-pm.md](compat/npm-pm.md)）、`ruff`/`black` 及 `cc`/`gcc`/`g++`/`cmake`/`go`/`cargo`/`java`/`tsc`（盒内编译器取舍见 [status.md](status.md)）。
  - **按设计不同**：`uname -m`、`arch`、`platform.machine()`、`process.arch` 报 `wasm32`（非 `x86_64`）；agent 据此下载预编译二进制会找不到，嵌入方应在系统提示中说明（`/etc/h5box/agent.md` 已注明）。

### 内核缺口与已知语义差异

- **原始套接字不支持**：`socket(AF_INET, SOCK_RAW, …)`（及 `AF_INET6`/`AF_UNIX` 下的 `SOCK_RAW`/`SOCK_RDM`/`SOCK_SEQPACKET`）在 `src/kernel/sys/net.ts` 回 **`ESOCKTNOSUPPORT`**，`net/ping` 因此不可用（旧 `baseline.json` 生成于协议校验改动前，仍记 `EPROTONOSUPPORT`；`AF_NETLINK` 的 `SOCK_RAW` `NETLINK_ROUTE` 现已支持）。
- **零长度 `recv`/`recvmsg`（清单外，定为不改）**：流式套接字（Unix 与 TCP）读 0 字节立即返回 0（`src/kernel/net/socket.ts`）；Linux 6.18 上两种都等到有数据（设 `SO_RCVTIMEO` 时 Unix 超时回 `EAGAIN`、TCP 回 0）。`read` 读 0 字节两边都立即返回 0。
- **目录遍历约束（不可退回）**：`DirFile.readdir`（`src/kernel/fs/file.ts`）必须在首次 `readdir()`（及 `seek(0)` 清空快照后的首次读）时固定名字快照，按固定位置（`pos` 0/1 为 `.`/`..`，`pos ≥ 2` 索引 `names[pos - 2]`，`d_off = pos + 1`）推进并跳过已删项——改回按当前目录动态下标会导致 `rm -rf` 删 ≥ 60 项目录时跳过约一半文件。

## 系统调用与进程启动的画像

### 测量口径与时钟坑

- **统计开关开销**：开启 `KernelOptions.stats`（页面模式 `boot({ stats: true })` 后读 `/proc/kstats`；**frame 模式未透传 `stats`**）每次调用多 1–2 µs（`bench` 关统计 `getppid` 3.2–4.2 µs、1 B `write` 0.8–1.1 µs），故墙上时间必须取关统计的 box，计数与拆段取开统计的 box。JS 可执行文件（Node）只记内核侧，无进程侧往返计时。
- **浏览器时钟精度**：跨源隔离页 `performance.now()` 精度为 5 µs 且各 Worker 时间原点可差 0 或 ±5 µs；跨 Worker 的排队/取回单次误差可达 5 µs（只看大数），同 Worker 量的整次往返与内核处理可靠。
- **数据时效**：`tests/compat/profile.json` 量于 2026-11-17（4 核 15 GB 云端容器、Node 22 `idleSpinMs = 0` 与无头 Chromium 153 页面模式 `idleSpinMs = 0.5`，每负载预热后取 3 次中位数、每次前空 250 ms），**早于 Worker 复用、`posix_spawn` 与文件租约**（Chromium 一组量于定长 stat 后）。复用与 `posix_spawn` 后的起进程数字见 [process-start.md](process-start.md)。

### Node vs Chromium 与高频调用

命令清单整体（470 条，`net` 类除外）与 Python `fork` 20 次对照（完整 16 个负载见 `tests/compat/profile.json`）：

| 指标（复用、租约前基线） | Node | Chromium 153 |
| --- | --: | --: |
| 命令清单整体墙上 (s) / 调用数 | 61.8 / 282 638 | 37.1 / 282 025 |
| 往返 µs/次 / 占墙上 | 58.0 / 23% | 48.4 / 32% |
| 排队 µs/次（Chromium 含 5 µs 误差） | 23.5 | 13.8 |
| 内核忙 / 等 Worker 占墙上 | 6% / **34%** | 10% / **5%** |
| 进程自有状态调用可省墙上 | 8% | 9% |
| Python 20× fork：`fork.wait`（连着 / 隔 0.2 s，ms） | 32.7 / 2.3 | 1.0 / 1.1 |
| 同上：每轮合计（连着 / 隔 0.2 s，ms） | 56 / 20 | 17.6 / 18.0 |

Node 代表负载（同次运行，本机为同机原生 Linux）：

| 负载 | box / 本机 (ms) | 调用数 | 往返占墙上 | 内核忙 | 等 Worker | 可搬调用省下 |
| --- | --: | --: | --: | --: | --: | --: |
| `git status`（1200 文件） | 217 / 11 | 1 965 | 55% | 9% | 67% | 8% |
| `git log --oneline` + `-p -10` | 335 / 24 | 6 687 | 42% | 18% | 40% | 16% |
| `python3 -c` 导 15 标准库 | 258 / 72 | 2 637 | 24% | 9% | 1% | 14% |
| `grep -r` 搜 `node_modules` | 945 / — | 35 791 | 29% | 12% | 10% | 10% |
| `npm install`（vite 20 包） | 1 777 / — | 14 113 | — | 12% | 10% | — |
| Python `os.getppid()` × 20 000 | 146 / 24 | 20 509 | 75% | 23% | 2% | 71% |

- **表列口径与并行上界**：上两表“往返 µs/次”为**不含内核 wall 的传输开销** `(Σ往返 − Σ内核 wall) / rtN`（仅计进程侧计时的 WALI 调用），“往返占墙上”为同一分子 / 墙上；“内核忙” = 处理函数同步部分合计 / 墙上；“等 Worker” = 各 `*.wait` 合计 / 墙上；“可搬调用省下” = `PROCESS_LOCAL` 各调用的 `(Σ往返 − Σ内核 wall) / 墙上`。多进程/线程并行时各段分子可重叠，因此各占比列为上界、同行之和可超 100%（如 `git status` 的 `55% + 9% + 67%`）。`npm install` 因 Node 自身无往返计时记 `—`（`profile.json` 中 2% / 1% 仅计其衍生 WALI 子进程）。下文高频调用与 `filescan` 中的“往返”则是**含内核 wall 的整次往返 `rtUs`**。
- **往返大头是两边各醒一次**：紧凑循环 1–5 µs，实际负载 20–100 µs。Node `list` 排队呈双峰：**62%** ≤ 5 µs（内核醒着），**33%** 在 10–200 µs（`idleSpinMs = 0`，内核已睡须经事件循环唤醒）；进程侧转满 4000 次睡进 `Atomics.wait` 后应答也要唤醒。`fork` 前后 bash 成串 `sigprocmask`/`sigaction` 排队最久（75 / 38 µs）因内核正忙子进程实例化与内存拷贝。
- **高频调用（`list`，`profile.json` 汇总；往返为含内核 wall 的整次 `rtUs`，往返/排队以 WALI 计时数 `rtN`/`queuedN` 为分母）**：前 15 为 `mmap`（59.8k，往返 46.6 / 内核 14.4 / 排队 22.8 µs）、`munmap`（50.6k，13.7/1.8/10.0）、`fstatat`（48.5k，46.1/9.9/24.1）、`read`（18.0k，含文件/管道阻塞等待，1240/727.2/11.7）、`openat`（16.8k，74.3/39.8/23.1）、`close`（15.2k，26.1/2.9/16.3）、`sigaction`（14.5k，57.6/3.6/37.9）、`sigprocmask`（8.4k，103.4/3.7/74.6）、`fcntl`（7.2k）、`lseek`（6.6k）、`fstat`（6.5k）、`faccessat`（5.3k）、`write`（4.4k）、`getids`（3.3k）、`getdents`（3.0k）。musl mallocng 对大块分配直接 `mmap`/`munmap`、bash 每次 `fork` 触发十余次信号调用，使进程自有状态类（`PROCESS_LOCAL`）占全部调用的 **50%**（14.1 万 / 28.3 万），但单次便宜，省下 (往返 − 内核) 仅占墙上 **8%（Node）/ 9%（Chromium）**（Node 合计 4.8 s）。
- **已在进程内答的边界**（`src/runtime/wali/syscalls.ts`）：`getpid`、`gettid`、`getrandom`、`brk`、`madvise`、`sched_yield`、`futex`、睡眠、`gettimeofday`/`time`、`mprotect(…, 0)` 及**非 CPU 时钟**的 `clock_gettime`/`clock_getres`（`CLOCK_PROCESS_CPUTIME_ID`/`CLOCK_THREAD_CPUTIME_ID`、动态 CPU 时钟与非零 `mprotect` 仍进内核）。
- **为何浏览器与 Node 优先级倒置**：Worker 复用前，Node 连着起进程等 TS Worker（`online` / `fork.wait`）需 30–40 ms（冷起至可处理消息改前实为 76–78 ms，擦除缓存后 40–42 ms；且旧池 LIFO 取最新建的令预热池加大到 16 个无用，占 `list` 34%）；Chromium 新建进程 Worker 约 10–15 ms（实测 9–18 ms），连着起进程时预热池基本来得及补上，等 Worker（`fork.wait`）仅 1–2 ms（并发多线程 `thread.wait` 均值仍 7.3 ms，合计仅占 `list` 5%），往返占比反更高（32% 对 23%），因此浏览器里减少往返排第一。
- **热池下代理短命令的耗时天花板（复用前 Node 基线，每条前空闲 250 ms）**：6 条典型短命令（box / 本机 Linux：`cat README.md` 15.7 / 2.8、`ls -la` 20.5 / 3.3、`grep -n 'def ' app/utils.py` 18.4 / 3.0、`wc -l data/big.txt` 21.0 / 3.4、`git status --short` 32.7 / 5.8、`python3 -c "print(1)"` 62.9 / 22.1 ms）中，起进程（`start.first + exec.first` 6.2–8.9 ms）占 14–46%（复用后进一步下降，见 [process-start.md](process-start.md)），**系统调用往返只占 16–25%**，余下大头是程序自身 Wasm 执行与 bash 初始化——这限定了继续压往返的收益上限。

### 并发与多线程读文件：瓶颈在唤醒与抢核，不在内核算力

- **多进程 `grep -r`（Node 4 核，1 / 2 / 4 / 8 进程）**：墙上 201 / 220 / 517 / 849 ms（8 倍活用 4.2 倍时间，与核数相当），排队 7.2 → 52.5 µs，内核仅忙 33%（开 0.5 ms 空转 8 进程仍 819 ms / 50.9 µs）。
- **多线程/进程读 2000 × 1 KiB（`filescan`）**：
  - Node 4 核（改定长 stat 与租约前）：1T 51.9 ms（整次往返 5.4 µs/次 = 排队 2.4 + 内核 1.2 + 取回 1.8，内核忙 21%）→ 2T 79.7 ms（+54%）→ 4T 67.9 ms（33.1 µs/次 = 12.9 + 3.3 + 17.0，内核忙 37%；同机原生 pthreads tmpfs 3.8 / 2.2 / 1.6 ms）。多进程同趋势（1/2/4P：47.5 / 61.7 / 76.2 ms）。这与 `rg -j3` 慢于 `-j1` 同因：4 核上跑多个自旋线程 + 内核线程 + Node 主线程，抢核触发 50 µs–5 ms 长尾唤醒。
  - Chromium 153 页面模式（定长 stat 后、租约前；1/2/4/8T）：墙上 35.7 / 32.5 / 33.3 / 33.3 ms（不更慢也不变快；1/2/4/8P 为 40.9 / 23.5 / 37.3 / 46.5 ms），整次往返 `rtUs` 4.8 → 8.5 → 18.4 → 48.7 µs，内核 Worker 忙 36–50%（单次离散 ±15%）。
- **单线程每次 ~3 µs 构成**（`bench`，改定长 stat 前）：`getppid` = 0.7 排队 + 0.4 内核 + 2.2 取回，`write` = 1.2 + 1.8 + 0.6；回对象比回数字多花 1.5–4 µs 编解码（`fstat` 内核 0.6 µs、取回 4.6 µs），这是改定长 stat 的直接依据。

## 判断：值不值得把系统调用搬到进程一侧

1. **已做**：Worker 复用与 `posix_spawn`（[process-start.md](process-start.md)）、定长 stat 回传与[只读文件的租约](#只读文件的租约做了)。
2. **仍值得搬（未做）——进程自己的状态（`PROCESS_LOCAL`，预期省墙上 Node 8% / Chromium 9%）**：
   - 匿名 `mmap`/`munmap`/`mremap`：线性内存簿记放共享内存，内核在 `fork`（`Mm.clone`）、`/proc/<pid>/maps` 与内存增长同步时读；省的仅是往返，清零/增长本身（~14 µs）仍在。
   - `sigprocmask`/`sigaction`/`sigaltstack`：掩码与处置放共享内存，进程写、内核投递读；解除阻塞且有挂起信号时再进内核。
   - `getids`/`uname`/`umask`/`getcwd`/`prlimit`/`set_tid_address`/`prctl`：进程内缓存、修改调用返回时更新；`getppid` 父退出会变，须由内核写共享内存或不缓存。
3. **不整体搬**：文件系统、描述符、管道、tty、套接字、子进程（如 `git status` 2/3 是 `fstatat`）依赖共享内核状态，整体搬迁等于把 VFS 复制进各 Worker 并维护失效，只能走租约或降低单次往返成本。
4. **Node 宿主 `idleSpinMs`（未做，低优）**：0.5 ms 空转使排队减半（`python-import` 16→9、`grep -r` 5.5→2.4 µs），但墙上多数在噪声内（仅 `grep -r` 快 ~24%），且空闲烧 CPU。

## 两件便宜的事：自旋试错与定长 stat

### 等回应的自旋自适应：试过，不做

`SyscallClient.call`（`src/shared/channel.ts`）固定自旋 `SPIN_ITERATIONS = 4000`（~28 µs）再 `Atomics.wait`。以下方案在 Node（4 轮交替 × 2）与 Chromium（2 轮 × 4，离散 ±20%）实测均未达“4T 明显变快、其余不慢”，**勿重复尝试**：

- **p2（按本线程历史）**：连续两次睡下后降为 100 次、每 8 次满转探一次 → 4T 均未快，Chromium 4P 慢三成（29.9 → 39.9 ms）。
- **p5（门铃页第 4–7 字节计等待线程数 > 核数 − 2 时降为 100 次）** → 多进程与 1 B `write` 均变慢（`write` Node 853→1097、Chromium 756→1106 ns；Node 4P 80.7→98.6、8P 97.2→123.5 ms）。
- **固定 700 次 / 滑动平均 / 完全不转**：均更慢（不转时 `getppid` 3 → 11 µs）。
- **根因与状态字约束**：自旋内命中仅 3–5 µs，早睡多付几十微秒唤醒，省下的核抵不上多出来的唤醒；4T 长尾源于可运行线程多于核，调自旋治不了（Chromium 内核有独立 Worker，4T 28.7 ms 本就快于 1T 38.8 ms；Node 慢是因为内核与事件循环共主线程）。另须注意：自旋与 `Atomics.wait` 均保持通道状态字为 `ST_REQUEST`，后续改动不得另设状态字，以免影响 `src/kernel/acct.ts` 按状态字采样的 CPU 计量。

### stat 结果定长回传：做了

- **为什么用数字数组（`packStat`、`K.fstat_fixed`/`K.fstatat_fixed`）**：单次编解码耗时实测：对象 **1.8 µs**、`Float64Array` 字节块 **0.89 µs**（每次需建 ArrayBuffer，Chromium 内核侧反多 ~1 µs）、纯数字数组 **0.34 µs**。WALI 的 `stat`/`lstat`/`fstat`/`newfstatat`/`statx` 与路径 `*xattr` 走定长；回对象的 `K.fstat`/`K.fstatat` 保留给 `src/nodejs`、WASI 与 `runtime/wali/admin.ts`（`fadvise`/`readahead`/`syncfs`/`sync_file_range` 的回退路径）。
- **`getids` 为何未改（暗坑）**：同法改 `getids` 使 `getppid` 快 ~45%，但 `bench` 里紧随其后的 1 B `write` 在 Chromium 稳定慢 **14%**（924 → 1051 ns，各 36 次；只改 stat 为 942 → 936 ns），原因未查清遂撤回（且 `getids` 本就应随进程状态缓存消除）。
- **实测收益**（往返 µs 取统计开着时 Node 4 / Chromium 4 轮平均；墙上 ms 取统计关着时 Node 4 / Chromium 10 轮中位数，其中 Chromium 改后 6 轮含非热路径的 `getids` 改动）：`fstat` 往返 1T Node 7.3→4.6 / Chromium 6.8→4.5 µs（Node 取回段 5.0→2.1 µs），4T 35.4→21.1 / 19.0→12.9 µs；`fstatat`（`ls -lR /usr`）10.2→8.4 / 9.6→7.9 µs（整条命令 Node 253.8→254.6 / Chromium 145.1→137.9 ms）；`filescan` 1T 墙上快 7–20%（Node 65.8→61.5、Chromium 42.0→34.2 ms），多线程/多进程在噪声内或更快。

## 只读文件的租约：做了

线程只读打开 memfs 普通文件时，`openat` 应答可带一份租约（属性、通道末尾租约字与小文件内联字节），后续读/定位/stat/关闭在进程 Worker 内答（源码头注释见 `src/kernel/lease.ts`、`src/runtime/wali/lease.ts`）；顺带把同步 `openat` 改为 `Vfs.openSoon` 直答（省约 2 µs）。下文记跨模块不变量、取舍、实测数字与局限。

### 跨模块约定与取舍

- **租约字协议与边界取舍**（`src/shared/channel.ts` 末尾 64 个 Int32）：`0` 无租约、`pos + 1` 持有（仅持有线程 CAS 推进）、`-1` 线程已关。内核收回唯一动作是原子 `exchange` 为 0 并读回旧值写回偏移（或获知已关）；线程每次本地作答末尾 CAS / 核对租约字，不匹配即丢弃重走内核。进程内可答 `read`、`readv`、`pread`、`preadv`（及无标志 `preadv2`；向量读总长 0 字节走内核 `F_GETFL` 校验、不收回租约）、`lseek`、`fstat`（含 `newfstatat`/`statx` `AT_EMPTY_PATH`）、`fadvise`/`syncfs`/`sync_file_range`（经 `leasedStat`）、`close`；读小文件从 5 次调用降到 1 次。**为何不走共享内存零拷贝**：租约字仅存在于内核与本线程通道之间，文件内容由内核经本次打开的权限检查后随应答经通道带回，留在线程自己的 Worker 堆里，Wasm 够不着、别的进程拿不到，从而守住进程间不共享内存的沙箱边界；**不对 `dup`/fork 预判禁发**：`openat` 照常发租约，实际发生 `dup`/fork 时经 `FdTable` 出口原子收回并交还偏移即可。
- **`FdTable` 出口约束**（`src/kernel/task.ts`）：除明确不读偏移、不移交引用的调用走 `held()`（`fstat`/`fstat_fixed`、`fcntl` 的 `F_GETFD`/`F_SETFD`/`F_GETFL`、`mmap`、除 `FIONREAD` 外的 `ioctl`、`lease_pread`）与只读遍历走 `entries()`（`/proc/<pid>/fd`、`umount`、停 Portal、审计；跳过已关、不收回）外，其余一律经 `get()`/`entry()`/`has()`/`clone()` 在交出前收回租约。注意：他线程经内核走 `newfstatat`/`statx` `AT_EMPTY_PATH` 调 `get()` 会收回；`close_range(..., CLOSE_RANGE_CLOEXEC)` 对未关租约只设标志不收回。
- **`Inode` / `MemFile` 结构性防漏**：`Inode` 7 个 stat 可变字段私化、仅经 setter 修改并在改前 `leasesEnd()`；`MemFile` 长度仅经 `len`、原地改写仅经 `reserve()`，同样先 `leasesEnd()`。改动 memfs 严禁绕过这两个入口。
- **inotify、文件锁与生命周期收回**：加监视经 `leasesWatched()` 收回该 inode 及目录下全部命名文件的租约；已被监视不发租约。`recordLocks` 同存 POSIX 记录锁与 OFD 锁，故已有任一记录锁的 inode 均不发新租约（`src/kernel/sys/fs.ts`）；加锁时仅 POSIX 记录锁（`F_SETLK`/`F_SETLKW`）调 `breakLeases(inode)` 收回全 inode 租约（因关进程任一 fd 均释放 POSIX 锁），OFD 锁与 `flock` 仅经本 fd 收回本租约。此外，**线程结束或 `execve` 换映像**时内核调 `revokeLeases(task)`（`src/kernel/kernel.ts`），确保新映像运行时不认旧租约。
- **延迟关闭与 `beforeWait`**：本地 `close` 只标 `LEASE_CLOSED`，内核在进程任一线程下次调用分发前 `reapClosed()` 真关；这之前若有他方经 `FdTable.at()` 查到该号，当场按已关处理并关闭描述符（`entries()` 只读遍历则直接跳过，故 `umount` 与 `/proc/<pid>/fd` 均看不到）。线程进本地等待（`futex`、`nanosleep`、`dlopen` 等他线程）前经 `SyscallClient.beforeWait` 发 `K.lease_sync` 冲刷挂起关闭。
- **`readv` 连续性与大读边界**：租约内 `readv` 取一次起点、末尾一次 CAS，中途被收回整次作废重走内核，保证各缓冲连续无短读；回退内核且超 `MAX_IO_BYTES` 时按块循环读（同 `read`），并发经内核读同 fd 时块间可能插入他方读取（与 Linux 整次持偏移锁不同）。
- **内联阈值与窗口取舍**：≤ 16 KiB 随 `openat` 应答留在通道里直拷程序（下次调用前由 `beforeCall` 另存，读完即关仅 2 次拷贝同内核 `read`）；> 16 KiB 打开不带字节（防仅为 `mmap` 打开白拷），< 32 KiB 的读向内核取 `min(32 KiB, max(16 KiB, 8×n))` 窗口（`K.lease_pread`），≥ 32 KiB 或读至末尾直取。窗口刻意偏小：内核单线程拷冷数据约 0.45 µs/KiB，大窗口会让自旋等待线程睡下，也限制每线程驻留上限。
- **不发租约条件**：非只读、`O_PATH`、非 memfs（外部存储/procfs/设备）、`file.refs !== 1`、`inode.size > LEASE_MAX_POS (0x7ffffffe)`、64 槽用满、有 watch 或 `recordLocks.any(inode)`、审计在等关闭、`fileLeases: false` 或 `trace: true`；Node.js 与 WASI 不走此路。

### 实测数字与读法

Node 22（4 核 15 GB 云端容器，同进程交替 13–15 轮中位数；括号内为引入 `openSoon` + 租约前的树）与无头 Chromium（同机页面模式，`tests/e2e/lease-bench.mjs`，交替 11 轮中位数；波动 ±15%，单位 ms）：

| 负载 | Node 关（改前） | Node 开 | Node 开/关 | Chromium 关 | Chromium 开 | Chromium 开/关 |
| --- | --: | --: | --: | --: | --: | --: |
| 1 KiB × 2000，1 线程 | 25.6（25.6） | 17.4 | 0.68 | 25.2 | 18.9 | 0.75 |
| 1 KiB × 2000，4 线程 | 15.1（17.9） | 13.5 | 0.89（0.76 vs 改前） | 14.8 | 13.3 | 0.90 |
| 1 KiB × 2000，1 进程 | 22.9（26.5） | 17.1 | 0.75（0.65 vs 改前） | 22.2 | 15.6 | 0.71 |
| 1 KiB × 2000，4 进程 | 15.7（17.4） | 11.9 | 0.76（0.68 vs 改前） | 15.6 | 10.2 | 0.65 |
| 16 KiB × 1000（4 KiB/读），1T / 4T | 46.5 / 24.3 | 39.2 / 26.2 | 0.84 / 1.08 | 38.4 / 19.1 | 28.6 / 13.9 | 0.75 / 0.73 |
| 64 KiB × 500，1T / 4T | 62.0 / 31.4 | 54.9 / 27.5 | 0.89 / 0.88 | 56.7 / 35.8 | 44.7 / 28.4 | 0.79 / 0.79 |
| 1 MiB × 40，1T / 4T | 72.9 / 34.8 | 58.9 / 34.2 | 0.81 / 0.98 | 70.7 / 35.9 | 54.4 / 31.3 | 0.77 / 0.87 |
| 1 KiB × 1000 + 每文件算 100 µs（含 100 ms），1T / 4T | 154.8 / 64.6 | 149.2 / 56.1 | 0.96 / 0.87 | 115.4 / 49.1 | 111.9 / 51.3 | 0.97 / 1.04 |

- **无回归与调用减量**：`bench`（往返 2.7 / 2.5 / 2.9 µs）、1 B `write`、tmpfs、管道、fork 均在噪声内（16 KiB 4T 1.08 一格最小值为 17.0 对 18.5）。2000 × 1 KiB 调用数：`read` 4001→1、`fstat` 2001→1、`close` 2001→1、`openat` 不变。
- **紧凑循环下限在 `openat`**：1T 1 KiB 仅从 12.8 → 8.7 µs/文件（未进 8 µs），因剩余单次 `openat` 就要 7–8 µs（进程 1.4 + 往返 2 + 内核 3–4）。
- **带计算时浏览器收益远大于 Node**：Node `idleSpinMs = 0` 唤醒内核 ~45 µs，一串调用只首调付这笔，租约只省后面的便宜调用（55 → 49 µs/文件）；Chromium 空转 0.5 ms，单文件开销 15.4 → 11.9 µs（大文件 1T 同样 Chromium 省 21–25%、Node 省 11–19%）。
- **大文件瓶颈在两次冷拷贝**：内核堆→通道、通道→程序读的都是本核缓存未命中数据，各约 0.45 µs/KiB（~2 GiB/s，热拷贝 17–45 GiB/s；64 KiB 读 105 µs 中两遍拷贝占 57 µs）。要再快须内核同步读直接写进程线性内存（候选）。
- **真实负载不降单线程墙上时间**：Node 4 核上 Python 导入 30 模块、`grep -r` 4228 文件、`git status` 的开/关比值为 **0.85–1.18**（全在噪声内；同机 `filescan` 1T 0.65–0.75、4T 0.54–0.85）。**“快约三成”只对纯开/读/关循环成立**；真实程序两读之间有计算且路径类调用多于 `read`，租约的价值在于少进内核、减少多线程排队。

### 租约局限

- `KernelOptions.stats` / `/proc/kstats` 不计租约本地调用，也无发放/收回计数，CPU 计入用户态。
- `fcntl(F_SETFD)`、`isatty()` 的 `ioctl`、`mmap` 仍进内核（不收回租约）；路径类调用（`stat`/`access`/`readlink`）不受益且在清单里比 `read` 多；外部存储不发租约。
- 线程关闭租约文件后若一直纯计算（不发调用、不等待）且同进程无他线程进内核，内核侧 `opens > 0` 且 `leases !== null`，可从镜像重读的内容暂不释放（`MemFile.drop()` 跳过）；文件一旦被改/删即收回并当场关闭释放，`umount` 与 `/proc/<pid>/fd` 也已视为关闭。

## 局限与未覆盖

- **宿主与脚本缺口**：画像与租约压测仅覆盖 Node 与 Chromium 页面模式；Firefox、WebKit、frame 模式（`BootOptions.stats` 未接入 frame）及浏览器侧真实负载未量。另：`tests/compat/browser.mjs` 与 `tests/e2e/lease-bench.mjs` 当前仍打开 `/` 等待 `window.boot`，而演示 `/` 已改为桌面页、`window.boot` 移至 `/dev.html`，重跑前需改路径。
- **比对与数据时效**：未覆盖交互式程序（vim、`less` 翻页、REPL）、长驻服务、TLS/外网、真实 `apt`/`pip` 安装及多用户权限（盒内仅 root）；权重为估计值；`baseline.json` 与 `profile.json` 均生成于 2026-11-17，早于预编译 wheel、Worker 复用、`posix_spawn`、文件租约及 `SOCK_RAW` 返回 `ESOCKTNOSUPPORT` 的改动。
