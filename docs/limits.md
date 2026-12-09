# 资源上限与用量

> 现状：提供三层上限——进程 `rlimit`（`getrlimit`/`setrlimit`/`prlimit`）、box 上限（`boot({ limits })`：`memoryBytes`/`processes`/`tasks`/`fsBytes`/`fsFiles`）与命令组上限（`box.exec`/`box.run`/`startCommand`：`memoryBytes`/`tasks`/`cpuMs`），以及 `box.usage()`、`box.onLimit()` 与根镜像内容缓存 `imageCacheBytes`。完整类型、默认值与校验以源码为准：[`src/kernel/limits.ts`](../src/kernel/limits.ts)、[`src/kernel/acct.ts`](../src/kernel/acct.ts)、[`src/kernel/mm.ts`](../src/kernel/mm.ts)、[`src/kernel/fs/memfs.ts`](../src/kernel/fs/memfs.ts)、[`src/kernel/meminfo.ts`](../src/kernel/meminfo.ts)、[`src/node/index.ts`](../src/node/index.ts)、[`src/node/platform.ts`](../src/node/platform.ts)。与快照、持久卷、动态库、WASI、本地目录授予和 agent 层的衔接分见 [snapshots.md](snapshots.md)“记账”、[volumes.md](volumes.md)“语义、配额回收与信任”、[dynamic-loading.md](dynamic-loading.md)“内核持有库”、[wasi.md](wasi.md)、[local-dir.md](local-dir.md)“写要授予：只有被授予的那条命令能改”、[agent.md](agent.md) 与 [agent-remote.md](agent-remote.md)。本文只记设计取舍、跨模块约定、与 Linux 差异、暗坑、实测数字与未解决限制。

**默认不设内存或文件系统上限，只限 96 个进程与 256 个任务**（挡 fork 炸弹）；**跑不可信负载必须同时设 `memoryBytes`**（建议值见下）。内存到顶**不做 OOM killer**，只让分配失败（行为可预期，由嵌入方凭 `onLimit`/`usage()` 决定是否 `terminate()`）；仅命令 CPU 到顶会向全组发 `SIGKILL`。

## 怎么计量

### CPU 时间：采样

内核无法抢占线程 Worker，也问不到它跑了多久，故采用类似无 `VIRT_CPU_ACCOUNTING` Linux 的 10 ms 节拍采样（`TICK_MS`，`acct.ts`），只读各线程通道状态字（`src/shared/channel.ts`）：系统调用往返热路径零计时，全线程睡在内核时停节拍（`complete()` 仅一个布尔判），按任务而非 Worker 记账。

- **跨模块约定**：通道状态字中仅 `IDLE`（且 `t.started`）计用户时间，内核未接手且进程未停（`!t.inSyscall && !t.proc.stopped`）的 `REQUEST` 与未取走的 `RESPONSE` 计系统时间；`ST_WAITING`（futex/`nanosleep` 本地睡眠）不计 CPU 时间，但仍保持采样节拍不停止（线程可自行唤醒，不经内核 `complete()`）；`ST_RELEASED`（Worker 复用）与任何未知状态必须视为“不在运行”。
- **精度与偏差**：
  - 单次采样误差 ≤ 1 节拍；内核忙或后台页定时器被浏览器拉长至 ~1 s 时按实际间隔记，单次封顶 2 s（`MAX_CHARGE_MS`，防页面冻结时线程停住却继续记账）。
  - **记墙钟而非真核时**：线程可运行即计，不论宿主是否给核；线程数超核数时会多算，高负载下 `ITIMER_VIRTUAL`/`ITIMER_PROF` 按真 CPU 看比 Linux 早到。排队等内核的时间计作系统时间（高负载偏多）。
  - Worker 启动就绪前不计，从开始实例化报 `started` 起计（含 start 函数），短命令与 Linux 同量级（`limits rusage` 自旋 300 ms：box 310–316 ms，Linux 292–294 ms）。
  - 读 `getrusage(SELF/THREAD)` 与 `CLOCK_{PROCESS,THREAD}_CPUTIME_ID` 时补加距上一节拍时间保证单调不减，故 CPU 时钟须进内核（不在 vDSO）。
- **`RLIMIT_CPU` 与 `ITIMER_VIRTUAL`/`ITIMER_PROF` 暗坑**：
  - `RLIMIT_CPU` 计进程全部线程（含已退出线程），到软限发 `SIGXCPU` 且软限 +1 s，到硬限发 `SIGKILL`；`ulimit -t 1` 同设软硬故 bash/ash 见 `Killed`（137），`ulimit -St 1` 才见 152（已在真实 Linux 核对）；软限设为 0（硬限 > 0）在下一节拍发 `SIGXCPU`（刚设完读回仍为 0），软硬同为 0 则先命中硬限发 `SIGKILL`。
  - `ITIMER_VIRTUAL`/`PROF` 设定时补加距上节拍时间防早到（仅并发他线程可早不足一节拍）；周期从上次到期点推算防漂移（25 ms 周期每 CPU 秒 39–40 次，Linux 39），迟到超一周期跳过不补发；短于 10 ms 周期每节拍至多一次。
  - **无循环头信号检查的二进制**（`--no-signal-poll` 或未过 `prepare-wasm`）：默认终止动作（`SIGXCPU`/`SIGKILL`）由内核直接结束 Worker 照常生效；装了 `SIGXCPU` handler 须等下次进内核才跑，硬限 `SIGKILL` 仍有效。
- **节拍开销实测**（Node 内核线程量 `tick` 本身，1 自旋线程 + 其余阻塞 `read`，97 次/s）：1 / 32 / 128 / 256 线程每次 27 / 22 / 42 / 87 µs，即内核线程每秒占 2.6 / 2.2 / 4.1 / 8.4 ms（**0.3%–0.8%**）。

### 内存、缓存与内核缓冲

- **线性内存只增不缩**：Wasm 线性内存无法收缩，`munmap` 空洞仍算进程持有（`Mm.usedBytes`，优先复用），故 `RLIMIT_AS`/`DATA` 查的是历史高水位。检查统一卡在增长入口（`Mm.limit`）、新映像、原生库 `K.memory_held`（215）与 `dl_open`；并发 `fork` 先预留字节防一起越顶。
- **JS 可执行文件（Node.js）的原生库与堆盲区**：
  - 原生库（`node-native.wasmlib`）首用自建线性内存并经 `K.memory_held`（215）报总量，与线性内存同等受 `RLIMIT_AS`/`DATA`、box 与命令上限约束（首用 Brotli 约 2.5 MiB）。
  - **JS 堆不在内核计量内**：
    - **Node 宿主**：进程 Worker 受 V8 老生代上限 `memoryLimitMb`（默认 2048 MiB）约束，超限 `SIGKILL`（仅当 box 设了 `limits.memoryBytes` 时同时记作 box `memory` 命中与事件）。**三条坑**：① 仅未显式传 `memoryLimitMb` 时才取 `min(2048, ceil(limits.memoryBytes / 1 MiB))`（显式值优先；`withFloor` 保底 16 MiB 防 V8 无法建 isolate 拖崩宿主）；② 命令组 `memoryBytes` 尚未换算到堆上限（shell 里 `exec node` 沿用既有 Worker）；③ 宿主命令行或 `NODE_OPTIONS` 带 `--max-old-space-size=`/`--max-heap-size=`（含 `_` 写法，命令行优先）会**静默覆盖**每个 Worker 的 `resourceLimits`（Node 22.23 实测带 `=8192` 时，要 64 MiB 的 Worker 实得 8240 MiB，不带为 112 MiB，且 `worker.resourceLimits` 仍报请求值），`createNodePlatform` 只能经 `log` 警告一次，因 Worker 的 `execArgv` 不收 V8 标志，没法替嵌入方改回（`v8.setFlagsFromString` 设的连警告也看不到）——要上限生效就别给宿主此标志。
    - **浏览器**：Chromium 153 跨源隔离页实测 Worker 内既无 `performance.memory` 也无 `measureUserAgentSpecificMemory`，页面 `performance.memory` 粗到整 10,000,000；`measureUserAgentSpecificMemory()` 异步触发 GC、几秒一次不适合作执行上限；Firefox/WebKit 无此接口。失控 JS 脚本仍可撑崩标签页（超时与 `cpuMs` 仍有效）。
- **WASI 内存分档封顶与取舍**：WASI 自行 `memory.grow`，内核不可见。`exec`/`spawn` 时先按映像声明与硬 `RLIMIT_AS` 按页取整得 `max`（不经 `stepDown`，不低于初始页）；仅当 box/命令组此刻剩余额度小于 `max` 时，才对剩余额度向下取四档（`stepDown`：2ⁿ 的 1/1.25/1.5/1.75 倍，少给不足剩余 1/4，便于相邻额度复用池内存）封顶 `maximum`（剩余充足时直接用 `max`）。分配时一律按声明初始页精确分配、长过的不回池（wasi-libc 不用超出初始页的既有页）；`usage()`/`/proc` 计实际缓冲大小（多线程共用只计一次）。**取舍与坑**：封顶只在 `exec`/`spawn` 时刻算、事后不收紧，多 WASI 先后/并发启动再各自增长或被他进程挤占均可**超出 box/组上限**（不在 `exec` 预留整个封顶额度，以免未长到的部分白占额度大幅减少并发数）；软 `RLIMIT_AS` 与软/硬 `RLIMIT_DATA` 不封顶。
- **dlopen 库与五类内核缓冲**：
  - `dlopen` 持有库计入 box/命令 `memoryBytes` 但不受 `RLIMIT_AS`/`DATA` 管（memfs `.so` COW 共享，详见 [dynamic-loading.md](dynamic-loading.md)“内核持有库”）。
  - 五类内核缓冲经 `Limits.charge`/`tryCharge` 计入 `memoryBytes`（`usage()` 可见），注意归属与失败语义差异：
    1. **管道**：底层缓冲按需增长计入 box 与建管命令组（超限 `ENOMEM`）；每用户逻辑容量按 `uid` 计（**对 root 同样生效**，异于 Linux）：软限 16 MiB（已用达限后新管降为 4 KiB；`F_SETPIPE_SZ` 只要扩容后总量将超 16 MiB 即 `EPERM`）、硬限 64 MiB（达限新管 `EMFILE`）。
    2. **pty**：计入 box 与命令组；输入队列（4 KiB）`check = false` **只计账不报 `ENOMEM`**，从端输出（64 KiB）超限 `ENOMEM`，回显超限静默丢弃。
    3. **fetch 请求体**：**仅计入 box、不归命令组**；单请求与跨连接总量均限 128 MiB，超硬限或 box 内存上限均回 413。
    4. **inotify**：计入 box 与命令组；每用户 128 实例（`EMFILE`），每实例 8192 监控项（`ENOSPC`）/ 16384 事件；加监控项超内存上限 `ENOMEM`，事件入队超内存上限丢弃并写 `IN_Q_OVERFLOW`。
    5. **SysV 信号量**：计入 box 与命令组；系统限 32000 个 / 1024 组（`ENOSPC`），每个 16 B 超内存上限 `ENOMEM`。
- **根镜像内容缓存（`imageCacheBytes`）与浏览器内存实测**：未改动根镜像文件内容不计 `fsBytes`，另受 `imageCacheBytes`（默认 64 MiB，`0` 用完即放，`Infinity` 不限；不涵卷本身，见 [volumes.md](volumes.md)“语义、配额回收与信任”）约束并按 LRU 淘汰空闲文件（打开/映射/租约/加载中不放）；未改动且空闲的镜像可执行文件在载入编译或命中编译缓存时（除 `Infinity`）即放掉 memfs 副本，再次执行直命中编译缓存。`/proc/meminfo` 报 `MemTotal = min(memory, limits.memoryBytes)`、`Cached` 为根镜像驻留缓存、`MemAvailable = max(0, total - boxMemory)`、`MemFree = max(0, MemAvailable - Cached)`；`sysinfo(2)` 仅报其中 `totalram` 与 `freeram`。
  - **实测基线**（桌面页 `?lang=zh`，`demo/desktop.h5img` 含 Python 3.14 及 23 wheel，镜像缓存收紧前，3 次中位数，`tests/e2e/memory-bench.mjs`；括号为 `measureUserAgentSpecificMemory()` 触发 GC 后）：
    - 空闲：Cr 渲染进程 RSS 239.6（198.1）/ PSS 142.1 MiB，FF 200.0 MiB；
    - 首次 `python3 -c pass`（本体 19.77 MiB）：Cr 395.7（289.0）MiB（435 ms；次次 307.9 / 290.6 MiB、44 ms），FF 336.3 MiB（339 / 31 ms）；
    - 双常驻进程：2× sleep Python 盒内 15.3 MiB（单 7.6），Cr 309.0（305.2）/ FF 351.9 MiB；2× `python3 -i` 盒内 23.0 MiB（单 11.5），Cr 347.3（327.2）/ FF 392.3 MiB；
    - `import numpy`（读入 27.9 MiB，2 `.so` 4.9 MiB）：Cr 390.1（357.0）MiB（444 ms），FF 574.6 MiB（397 ms）；2× 后 sleep 盒内 40.8 MiB，Cr 406.2（400.1）/ FF 511.5 MiB；
    - `import pandas`（读入 54.6 MiB，54 `.so` 20.5 MiB）：Cr 535.7（499.6）MiB（1403 ms），FF 657.2 MiB（1601 ms）；10 万行 groupby：Cr 542.3（533.6）/ FF 691.3 MiB；
    - **收紧效果**：读遍 `/usr/lib/python3.14`（7,395 文件 / 175.5 MiB）并安静 40 s 后，无上限 Cr 890.2 → 732.4 / FF 946.6 → 736.4 MiB；设 64 MiB 上限并去可执行/`.so` 重复后，Cr 降至 740.5 → **591.3 MiB（−141 MiB）**、FF 降至 **594.9 MiB（−141.5 MiB）**，`Cached` 封顶 63.9 MiB。

### 任务数、文件字节与节点数

- **任务与僵尸**：每线程与未回收僵尸各占 1 任务（同 Linux cgroup pids）；僵尸退出即释放 `argv`/`env`/映像引用，回收后归还名额；并发 fork/clone/spawn 入口预占名额与内存防竞态超额。`usage().box.processes` 含 pid 1（init）与僵尸，但进程上限比较时不算 init（减 1）。
- **`fsBytes` 与 `fsFiles` 边界**：根 memfs、`/dev`、tmpfs、持久卷与 `memfd_create` 共用 box 额度（嵌入方 `box.writeFile`/`installFile` 同计；外部存储 OPFS/宿主目录/页面目录不计）。
  - **下层与卷**：基础镜像与导出快照层不计节点（空盒启动约 50 个，演示镜像 ~9500 个不计），文件首次改动整份 copy-up 计入 `fsBytes`；持久卷的全部节点（含层中挂回的）计入 `fsFiles`，`fsBytes` 仅计卷在内存中的部分，写顶时先淘汰已落盘空闲卷文件再 `ENOSPC`，读卷文件不受 `fsBytes` 拦截（超出部分由别的可回收文件让出或暂超）；卷的 `df` 报卷自身容量与全部内容（见 [volumes.md](volumes.md)“语义、配额回收与信任”）。
  - **已删仍开文件继续计费（K9 已修）**：解除最后一个名字（含 `unlink`/`rename` 覆盖、卸载 `MemFs.release`）后仍有打开引用（含 `O_PATH`、共享映射）的文件及 `memfd`，其字节与节点均继续计费并受写入/截短约束，直到最后引用关闭才归还。硬链接不增节点（到顶仍可 `link`）。
  - **检查点与写满**：检查点独占的旧内容与已删节点留在 `fsBytes`/`fsFiles`（`snapshotBytes`/`snapshotFiles`），防“建→打点→删→再建”绕过，回滚与放掉时重扫结算不因额度失败；导出层期间临时持有的字节与节点只在导出结束时结算（详见 [snapshots.md](snapshots.md)“记账”）。tmpfs `size=` 与 box `fsBytes` 取小者生效，写满先短写再 `ENOSPC`（同 Linux tmpfs），`df`/`df -i` 与额度一致。

## 进程的 rlimit：与 Linux 的差异

全部 rlimit 以 `tests/programs/limits.c` 原生编译在真实 Linux 6.18 与 box 双向对拍（有意差异在源码标 `BOX_OR_LINUX`；容器 root 无 `CAP_SYS_RESOURCE`，特权抬高硬限按内核 `kernel/sys.c` `do_prlimit` 核对）。与 Linux 的差异及非直观约束：

- `RLIMIT_DATA` 同 `RLIMIT_AS` 计入全部映射（含只读与 `MAP_SHARED`），因为盒内每份映射都是进程内存里的私有副本；`RLIMIT_AS` 计进程持有的高水位（含 `munmap` 空洞）而非活跃映射。
- `execve` 不因 `RLIMIT_AS` 拒绝新映像（硬 `RLIMIT_AS` 仍经 `capPages` 封顶新内存 `maximum`，不低于初始页；仅查 box 与命令内存上限，失败 `ENOMEM` 且原映像无损）；`setuid` 后超 `RLIMIT_NPROC` 的下次 `execve` 不做 `PF_NPROC_EXCEEDED`。
- `fork` 需在进程自身内存存一份 Asyncify 展开栈，内存上限已满时返回 `ENOMEM`。
- `RLIMIT_STACK`、`RLIMIT_CORE` 及 `MEMLOCK`/`SIGPENDING`/`MSGQUEUE`/`NICE`/`RTPRIO`/`RSS`/`LOCKS`/`RTTIME` 仅照存照报不生效：栈由链接与 `pthread_attr` 定；box 永不写 core，`WCOREDUMP` 恒为 0（shell 不打 `(core dumped)`）；实时信号排队用固定上限 1024（`src/kernel/siginfo.ts`），不看 `RLIMIT_SIGPENDING`。
- root（`uid` 或 `euid` 为 0）不受 `RLIMIT_NPROC` 管，但**仍受 box 进程/任务上限约束**；`RLIMIT_NOFILE` 硬限超 `fs.nr_open`（1,048,576）连 root 也 `EPERM`；`RLIMIT_NPROC`（实际生效）与 `RLIMIT_SIGPENDING`（仅存报）默认跟随 box 任务上限（默认 256）。

## box 与命令上限：默认值依据、约束与安全边界

- **为什么默认 96 进程 / 256 任务**：
  - Chromium 单页仅约 120 块共享内存，超限后 `fork` 干等 2 s 再 `ENOMEM` 且内核停顿数百 ms；96 进程在其下，立即 `EAGAIN`。
  - Firefox 每源至多 512 Worker（`dom.workers.maxPerDomain`），超限排队不启动会令 `fork` 永久挂死；256 任务加内核、空闲池（至多 8）与辅助 Worker 仍在其下（**未在 Firefox 实测到 256 任务**）。
  - 线程不另建线性内存故留足余地；4 核实测峰值（`usage()` 每 30 ms 采）：2 并行 ffmpeg（mpeg4 `-threads 0`）45 任务 / 4 进程（16 核约 80 任务），Python `ThreadPoolExecutor(32)` 33 任务（默认 9），`xargs -P 8` 16 作业 19 进程，Node 3 worker + 4 子进程 8 任务。
  - Node 宿主无共享内存块数限制，96 个 bash（各约 20 MiB + 1 Worker）可涨至 ~2.7 GiB，故务必另配 `memoryBytes`。

| 场景（建议值） | `memoryBytes` | `fsBytes` | 命令 `limits` |
| --- | --- | --- | --- |
| 页面内 agent 沙箱（单标签页） | 1–2 GiB | 256–512 MiB | `cpuMs` 60000–300000，`memoryBytes` 512 MiB–1 GiB |
| 服务器 Node 宿主（每用户一 box） | 1 GiB（并发数 × 它 ≤ 机器内存一半） | 512 MiB | 同上 |
| 构建、测试类长任务 | ≥ 2 GiB | ≥ 1 GiB | `cpuMs` 按任务定，`tasks` 不必设 |

- **命令组与事件约定**：
  - 宿主起的进程及全部后代（含父退被 init 收养）属同一组，命令组 `cpuMs` 计全组成员（含已退出成员），命令正常结束后残留后台进程仍在组内受限；`box.terminate(pid)` 循环向组、后代与进程组发信号至清空（带走信号间隙新生进程）。
  - `box.startCommand`/`endCommand` 为常驻 shell 的每条命令开负数 ID 新组，CPU 到顶只杀命令组、保留 shell；**纯 shell 内建（如不派生外部进程的死循环）留在 shell 自身进程里、不在命令组内，须靠超时管**。
  - `limitsHit` 的 `scope: 'box'` 取命令期间 box 计数增量，**并发运行的他命令触顶也会算进来**；`kernel.spawn` 建新组时仅 WASI 按 `opts.limits.memoryBytes` 封顶，非 WASI 首映像只查 box 内存（后续增长/fork 才查组限）。`SpawnOptions.rlimits` 供内核辅助进程（如 `tlsproxy` 硬限 `RLIMIT_AS = 32 MiB` 省 WebKit 共享内存额度）。
  - `onLimit` 首次命中立即发，之后同上限（box 或同组）每秒至多一次（防 fork 炸弹刷屏）；进程自身 rlimit 不发事件。agent 层命中上限时由 `limitNote`（[`src/agent/toolkit.ts`](../src/agent/toolkit.ts)）附结果说明；远程 `limits`“只收不放”见 [agent-remote.md](agent-remote.md)“两端约定与取舍”。
- **安全边界与未解决的已知绕过**：当前上限管得住常规 WALI/WASI 分配、上述五类内核缓冲、僵尸进程与已删仍开文件（K9 已修）。**仍未收齐**（最终兜底仍是浏览器或 Node 宿主上限）：
  1. 恶意 WALI 程序直接用 `memory.grow` 指令长内存绕过 box/命令内存上限（[kernel-review.md](security/kernel-review.md) K7）；
  2. 其余未计入内存上限的内核与显示对象：K8 剩余项（合成器保留拷贝、`/dev/hostcmd`、符号链接目标、本地目录上已删仍开着的文件［每文件内存留至多 64 MiB、个数不限］，以及页面侧画师 `ImageData` 与 `wl_region`），另有未列入 K8 清单的 SysV 消息队列；
  3. 多 WASI 程序在额度空时先后/并发起再各自增长可超 box/命令内存上限；
  4. 浏览器无法计量或限制 JS 可执行文件（Node.js）的堆；Node 宿主命令组 `memoryBytes` 未换算到 Worker 堆上限，且宿主 `--max-old-space-size` 会覆盖 `resourceLimits`；
  5. Firefox 256 任务上限未实测到顶。

## 开销与实测数字

测试入口：`tests/unit/limits.test.ts`、`tests/unit/security-sec-fsbytes.test.ts`、`tests/programs/limits.c`、`tests/integration/limits.test.ts`、`tests/integration/security-sec-kmem.test.ts`、`tests/integration/security-sec-fsbytes.test.ts`、`tests/e2e/steps/85-limits.mjs`（纯 rlimit 已只留在 Node 集成，e2e 保留失控与主线程/内核响应检查）。

**不设上限与设上限开销**（本机 4 核空闲容器，相对引入上限前的基线提交交替取中位数，括号为最小–最大；`/opt/tests/bench` 每轮 3 次，`git status --porcelain` 在 1000 文件仓库连跑 30 次；设限为 1 GiB / 256 任务 / 512 MiB 文件，Cr 为第二 box）：

| 项 | 引入上限前 | 不设上限 | 设了上限 |
| --- | --- | --- | --- |
| Node 22（5 轮）：系统调用往返（ns） / `write` 1 B（ns） | 3788（3425–4562）/ 1565 | 3788（3390–4250）/ 1476 | 4087（3859–4480）/ 1382 |
| Node：fork+exit+wait（µs） / `git status` ×30（ms） | 47971 / 4616（4309–4951） | 49823 / 4752（4277–5000） | 48842 / 4665（4280–5077） |
| Chromium 153（3 轮）：系统调用往返（ns） / fork+exit+wait（µs） | 3528（2421–3680）/ 9264 | 3351（3213–3850）/ 9680 | 2950（2488–2995）/ 9514 |
| Chromium：`git status` ×30（ms） | 2042（1965–2080） | 2086（2063–2132） | 1922（1899–1968） |

差别全在轮间波动内（`git status` 中位数 +2–3%、范围重叠）。

**失控场景与响应延迟**（Chromium 153 `85-limits.mjs`，第二 box 限 64 任务 / 512 MiB / 32 MiB，每 20 ms 调 `usage()`；首行为纯 rlimit 移出 e2e 前的同轮实测）：

| 场景 | 结果 | 主线程最长停顿 / 长任务 / 最慢 `usage()` |
| --- | --- | --- |
| `limits.c` 全部 rlimit（已移至 Node 集成） | 过；自旋 300 ms 计 313 ms，子 295 ms；CPU 硬限 1 s 时 1002 ms 杀 | 10 ms / 0 / 5 ms |
| 映射到 box 512 MiB / Python 到命令 128 MiB | 511 MiB 后 `ENOMEM`（fork 同）/ `MemoryError`（码 1） | 8 ms / 0 / 10 ms；6 ms / 0 / 154 ms |
| 命令 CPU 1 s 自旋 / `ulimit -St 1` 与 1 s `yes` | 1008 ms `SIGKILL` / 152 + `limitsHit` cpu（共 2.1 s） | 6 ms / 0 / 7 ms；6 ms / 0 / 4 ms |
| `dd` 写满 32 MiB / bash fork 炸弹 5 s（限 64） | `ENOSPC`、`df` 余 0 / ≤ 64 任务，`terminate()` 535 ms 清空 | 4 ms / 0 / 6 ms；11 ms / 0 / 30 ms |

Node 集成实测（`tests/integration/limits.test.ts`）：`limits.c` 自旋 300 ms 计 310–366 ms（随前段负载），子进程 295–310 ms；bash fork 炸弹限 64 时 `usage()` 最慢 4 ms、`terminate()` 543 ms；`ulimit -St 1` 与 `-t 1` 跑 `yes` 共 2.2 s。

**fork 炸弹与默认值对照**（8 s，bash `:(){ :|:& };:`）：

| 宿主 | 上限 | 至多 | 主线程最长停顿 / 最慢 `usage()` / `terminate()` | 内存（RSS） |
| --- | --- | --- | --- | --- |
| Chromium | 默认 96 进程 / 256 任务 | 96 进程（358 次 `EAGAIN`） | 10 ms / 32 ms / 0.54 s | 468 → 1410 MiB |
| Chromium | 仅 128 任务 / 仅 256 任务 | 123 / 123（撞 ~120 共享内存块，fork 等 2 s 再 `ENOMEM`） | 16 ms / 147 ms / 1.5 s；21 ms / 677 ms / 1.1 s | 466 → 1524；459 → 1538 MiB |
| Node | 默认 / 仅 128 任务 | 96 进程 / 128 任务 | — / 9 ms / 0.55 s；— / 16 ms / 0.56 s | 340 → 2720；613 → 3394 MiB |
