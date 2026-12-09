# 资源上限与用量

box 用来执行别人写的命令（例如 AI agent 写的），这些命令可能失控：fork 炸弹、死循环、把内存或磁盘写满。嵌入方可以给整个 box 和单条命令设上限；超了的时候行为与 Linux 一致，内核和页面照常应答；用量随时可查，上限起作用时有事件。

| 层 | 怎么设 | 管什么 | 到顶时 |
|---|---|---|---|
| 进程的 rlimit | 程序自己（`setrlimit`、`prlimit`、shell 的 `ulimit`），子进程继承 | CPU 时间、内存、文件大小、描述符数、同一用户的任务数 | 同 Linux：`SIGXCPU`/`SIGKILL`、`ENOMEM`、`SIGXFSZ`+`EFBIG`、`EMFILE`、`EAGAIN` |
| box | `boot({ limits })`、`bootH5Box({ limits })` | 全部进程的内存、进程数、进程与线程总数、内存文件系统里的文件字节与节点数 | 分配 `ENOMEM`，fork 与建线程 `EAGAIN`（内存不够时 `ENOMEM`），写与建文件 `ENOSPC` |
| 命令 | `box.exec(…, { limits })`、`box.run(…, { limits })`、agent 工具的 `limits` | 这条命令起的整个进程树（含父进程已不在的）的内存、任务数、CPU 时间 | 内存与任务数同上返回错误；CPU 到顶时树上的进程全部被 `SIGKILL` |

不设就和以前一样，只有一个例外：box 默认最多 96 个进程、256 个任务（进程加线程），挡住 fork 炸弹。

## 怎么计量

### CPU 时间：采样（`src/kernel/acct.ts`）

进程的每个线程跑在一个 Worker 里，内核既不能抢占它，也问不到它跑了多久。内核随时看得到的是线程的系统调用通道的状态字（`src/shared/channel.ts`）：

| 状态 | 线程在做什么 | 计作 |
|---|---|---|
| `IDLE` | 跑自己的代码（含 WALI 适配层） | 用户时间 |
| `REQUEST`，内核还没接手 | 等内核（内核在忙别的） | 系统时间 |
| `RESPONSE` | 结果已写好，线程还没取走 | 系统时间 |
| `REQUEST`，内核已接手 | 在内核里睡（读管道、`wait`、等网络） | 不计 |
| `WAITING` | 自己睡（futex、`nanosleep`） | 不计 |
| 其他（`DEAD`，以及将来新增的值，如 Worker 复用的“已释放”） | 不在跑 | 不计 |

于是内核像不带 `VIRT_CPU_ACCOUNTING` 的 Linux 那样按时钟节拍计：只要还可能有线程在跑，每 10 ms 一次（`TICK_MS`，也是 `times()` 和 `/proc/<pid>/stat` 的单位）读一遍各线程的状态字，把距上一次实际过去的时间记给正在跑的线程。所有线程都睡在内核里时节拍停下，内核回应下一个调用或起新线程时再开始（`complete()` 里一个布尔判断）；`tests/integration/limits.test.ts` 核对了这一点。系统调用的往返路径上没有任何新增的计时。账按任务（每个线程的通道）记，不按 Worker：Worker 复用之后同一个 Worker 先后承载的进程各算各的。

节拍的开销（Node，内核线程上量 `tick` 本身，一个自旋的进程让节拍一直走，其余线程阻塞在 `read` 里）：每秒 97 次；1 个线程时每次 27 µs，32 个 22 µs，128 个 42 µs，256 个 87 µs，即内核线程每秒多花 2.6、2.2、4.1、8.4 ms（0.3%–0.8%）。

精度与偏差：

- 每次采样的误差不超过一个节拍；断断续续跑的线程按比例统计，平均是对的。节拍迟到（内核在做一件长的事，或页面在后台、浏览器把 Worker 的定时器拉长到 1 秒左右）时按实际间隔记，单次最多记 2 秒（页面被冻结时线程也停了，不该记）。
- 记的是墙钟：线程在跑就记，不管宿主给没给它一个核。线程数多于核数时会多算（Linux 只记真正在 CPU 上的时间）。
- 内核忙着处理别的进程时，排队等它的调用记作系统时间；Linux 里这段等待不算 CPU。所以负载高时系统时间偏多。
- 线程的 Worker 启动就绪之前不计（Worker 开始实例化映像时报告 `started`，之后即计，含 start 函数），所以小命令的时间与 Linux 同量级：`limits rusage` 里自旋 300 ms，box 报 310–316 ms，Linux 292–294 ms。
- `getrusage(RUSAGE_SELF/THREAD)`、`clock_gettime(CLOCK_PROCESS_CPUTIME_ID/CLOCK_THREAD_CPUTIME_ID)` 读的时候，调用者此刻显然在跑，所以把距上一节拍的时间加到它的用户时间里，读数单调不减。CPU 时钟因此要进一次内核（Linux 的这两个时钟也不在 vDSO 里）。

所有地方用同一套数：`getrusage`（含 `RUSAGE_CHILDREN`）、`times()`、`wait4`/`waitid` 的 `rusage`、CPU 时钟、`/proc/<pid>/stat` 的 utime/stime/cutime/cstime、`/proc/stat` 的 cpu 行、`box.usage()`。子进程的时间在父进程 `wait` 回收它时并入父进程的 children 时间（同 Linux）。

**RLIMIT_CPU 的执行**也在节拍里：进程（全部线程，含已退出的）的 CPU 时间到软上限时发 `SIGXCPU`，并把软上限加 1 秒（`getrlimit` 看得到，同 Linux 的 `check_process_timers`），所以忽略或捕获它的进程每秒再收到一次；到硬上限时 `SIGKILL`。`ulimit -t 1` 同时设软硬上限，所以 bash 和 ash 里看到的是 `Killed`（137）；`ulimit -St 1` 才是 `CPU time limit exceeded`（152）——这两点在真实 Linux 上核对过。

**`ITIMER_VIRTUAL`、`ITIMER_PROF`**（`setitimer`，`sys/signal.ts`）也在节拍里：进程（全部线程，含已退出的）的用户时间、用户加系统时间到期时给进程发 `SIGVTALRM`、`SIGPROF`；fork 的子进程没有，execve 之后还在，同 Linux。精度就是上面采样的精度：

- 到期只在节拍上发现，晚到最多一个节拍（10 ms）；节拍迟到（内核忙、页面在后台被拉长到 1 秒左右）就晚到那么多，单次最多记 2 秒。设得比 10 ms 短的周期每个节拍最多一次。
- 不早到：设定时把距上一节拍的时间算作已用（下一节拍会把这段记给调用者；Linux 在 `set_cpu_itimer` 里为同一原因多加一个节拍）。只在别的线程同时在跑时，它们设定前的那一段仍可能让到期早不到一个节拍。
- 周期从上一次到期点往后推（同 Linux 的 `check_cpu_itimer`），不累积节拍的误差：25 ms 的周期每 CPU 秒 39–40 次（Linux 39）；节拍迟到超过一个周期时跳过错过的那些，不补发。
- 记的是墙钟（见上）：宿主没给线程核的时间也算，所以负载高时，按真正用掉的 CPU 看，到期比 Linux 早。
- `tests/programs/itimer.c`（`sigpoll.test.ts`、`syscalls.test.ts`）核对不早到、周期与参数校验（`tv_sec` 为负、`tv_usec` 不在 [0, 999999] 时 `EINVAL`，什么也不设）。

**没有循环头检查的二进制**（`--no-signal-poll` 构建的，或别处编的）：默认动作（终止）由内核直接执行，结束 Worker，所以 `SIGXCPU`、`SIGKILL` 照样结束它；装了 `SIGXCPU` handler 的，handler 要等它下一次进内核才运行，在那之前到硬上限的 `SIGKILL` 仍然有效。有检查的二进制（`tools/prepare-wasm.mjs` 默认加）在下一个循环头就进 handler。

### 内存：进程持有的线性内存（`Mm.usedBytes`）

一个进程持有的内存是它的映像（初始内存）加上交出过的最高地址（`src/kernel/mm.ts`）。WebAssembly 的线性内存只能增长，unmap 的页仍在进程手里（会被优先再分出去），所以照实计入。

**JS 可执行文件**（Node.js 运行时）没有内核持有的线性内存。它的原生库（`node-native.wasmlib`，TLS、crypto、Brotli、zstd、http2、sqlite）第一次用到时自己建一块线性内存，自己在里面映射：这块内存经 kcall `memory_held`（215）报给内核——实例化时报一次，之后每次增长之前报一次新的总量——内核把它算作这个进程的内存，与线性内存同样受 RLIMIT_AS/DATA、box 与命令的内存上限约束，超了就拒绝（原生库的映射得到 `ENOMEM`，`limitsHit` 里是 memory）。例如 Node 里第一次用 Brotli 后进程计约 2.5 MiB。JS 堆不在计量之内：

- Node 宿主：每个进程 Worker 本来就有 V8 堆上限（`memoryLimitMb`，默认 2048 MiB，到顶时进程被 `SIGKILL` 并在终端写明 out of memory）。box 设了 `memoryBytes` 时，这个上限取两者中较小的（`src/node/index.ts` 的 `createKernel`），超了算作 box 内存上限起作用（`limitsHit`、事件）。命令组的内存上限还没换算到堆上限：Worker 在 fork 或 spawn 时就从池里取定了，shell 里 `exec node` 换不了 Worker；等 Worker 复用的改动合入后在 exec 选 Worker 的地方接上。宿主进程带 `--max-old-space-size`（命令行或 `NODE_OPTIONS`）时，这个 V8 标志盖过每个 Worker 的 `resourceLimits`：要 64 MiB 的 Worker 得到 8240 MiB（`--max-old-space-size=8192`，Node 22.23；不带时 112 MiB），`memoryLimitMb` 与 box 的内存上限都管不住 JS 进程的堆。起 box 时（`createNodePlatform`，`memoryLimitMb` 不为 0）平台查 `process.execArgv` 与 `NODE_OPTIONS` 里的 `--max-old-space-size=`、`--max-heap-size=`（`_` 的写法同；两处都有时命令行的算数），有就经 `log` 警告一次（默认写到 stderr：`[h5box warn] the host's --max-old-space-size=8192 (NODE_OPTIONS or the command line) sets the heap of every process worker: …`）。看不到的：运行中 `v8.setFlagsFromString` 设的；Worker 的 `resourceLimits` 属性照样报请求的值，从它看不出被盖过。Worker 的 `execArgv` 不收 V8 标志，所以只能提示，没法替嵌入方改回；要 box 的上限生效就别给宿主这个标志。
- Chromium：进程的 Worker 里没有 `performance.memory`，也没有 `measureUserAgentSpecificMemory`（Chromium 153，跨源隔离的演示页里实测）；页面上的 `performance.memory` 有，但即使跨源隔离读数也是粗粒度的（读到整 10000000）。所以 Worker 报不了自己的堆，读一次的开销也就无从谈起。只能由页面用 `measureUserAgentSpecificMemory()` 统计（异步、要等垃圾回收，几秒一次，不适合执行上限），留作后续。
- Firefox、WebKit：没有这类接口。失控的 Node 脚本仍能把标签页的内存撑到浏览器自己的上限（标签页崩溃）；超时和 CPU 上限对它照常有效。

**dlopen 装的库**：内核为进程持有的库文件内容（[dynamic-loading.md](dynamic-loading.md) 的“内核持有库”）也算作它的内存，受 box 与命令的内存上限约束（`dl_open` 时检查，超了 dlopen 失败、`errno 12`；fork 的子进程同样计入，`dl_drop`、execve、退出时退还），但不在地址空间里，RLIMIT_AS/DATA 不管它；库的数据与 TLS 块经 `mmap`，照常计入线性内存。对 memfs 里的 `.so`，内核持有库与 `MemFile` 写时复制共享同一缓冲，不再留两份。

**镜像文件内容缓存与 `Cached`**（`src/kernel/fs/memfs.ts`、`src/kernel/loader.ts`）：根文件系统里来自镜像、读入内存且未改动的文件内容不计入 `fsBytes`，另受 `imageCacheBytes`（`boot({ imageCacheBytes })`、`createKernel`/`bootH5Box` 透传）约束：默认 **64 MiB**，`0` 为关闭（用完即放），`Infinity` 为不设上限。合计超过上限时按最近使用释放空闲文件（与卷共用 `MemFs.reclaim`），下次使用再从镜像读回；改过的、打开着的、经 `MAP_SHARED` 映射的、持有租约的（`lease.ts`）或正在载入的都不放。可执行文件编译完后（除非设为 `Infinity`）优先释放 memfs 副本，再次执行直接命中编译缓存不重读。`/proc/meminfo` 的 `Cached` 报根文件系统当前驻留内存的未改动镜像文件字节数（同 Linux 页缓存），`MemAvailable` 为总量减进程内存（可回收缓存仍算可用），`MemFree` 为 `max(0, MemAvailable - Cached)`。

浏览器渲染进程实测（桌面页 `?lang=zh`，`demo/desktop.h5img` 含 Python 3.14 及 numpy、pandas 等 23 个 wheel，镜像缓存收紧前基线，每场景 3 次中位数，`tests/e2e/memory-bench.mjs`；括号内为 `measureUserAgentSpecificMemory()` 触发 GC 后）：

- 空闲：Chromium 渲染进程 RSS 239.6（198.1）MiB、PSS 142.1 MiB，Firefox 200.0 MiB；
- 首次 `python3 -c pass`：Chromium 395.7（289.0）MiB（435 ms；次次 307.9 / 290.6 MiB、44 ms），Firefox 336.3 MiB（339 ms；次次 31 ms）；`/usr/bin/python3` 本体 20.7 MB（19.77 MiB）；
- 两个常驻进程：2 个 sleep Python 盒内 `box.usage()` 15.3 MiB（单进程 7.6 MiB），Chromium 309.0（305.2）MiB、Firefox 351.9 MiB；2 个 `python3 -i` 盒内 23.0 MiB（单进程 11.5 MiB），Chromium 347.3（327.2）MiB、Firefox 392.3 MiB；
- `import numpy`（累计读入文件 27.9 MiB，其中 2 个 `.so` 共 4.9 MiB）：Chromium 390.1（357.0）MiB（444 ms），Firefox 574.6 MiB（397 ms）；2 个 `import numpy` 后 sleep 盒内 40.8 MiB（单进程 20.4 MiB），Chromium 406.2（400.1）MiB、Firefox 511.5 MiB；
- `import pandas`（累计读入 54.6 MiB，其中 54 个 `.so` 共 20.5 MiB）：Chromium 535.7（499.6）MiB（1403 ms），Firefox 657.2 MiB（1601 ms）；10 万行 groupby：Chromium 542.3（533.6）MiB、Firefox 691.3 MiB；
- 读遍 `/usr/lib/python3.14`（7,395 个文件共 175.5 MiB）并安静 40 s 后：无上限时 Chromium 890.2 → 732.4 MiB、Firefox 946.6 → 736.4 MiB；设 64 MiB 上限并去除可执行文件与 `.so` 重复副本后，Chromium 降至 740.5 → 591.3 MiB（`-141 MiB`）、Firefox 安静后降至 594.9 MiB（`-141.5 MiB`），`Cached` 封顶在 63.9 MiB。

RLIMIT_AS、RLIMIT_DATA（不含库文件的内容）、box 与命令的内存上限、`/proc/<pid>/status` 的 VmSize/VmRSS（VmPeak/VmHWM 含 execve 之前的映像）、`statm`、`stat` 的 vsize/rss、`ru_maxrss`、`/proc/meminfo` 与 `sysinfo` 的已用量、`box.usage()` 都是这一个数。检查放在线性内存增长的唯一入口（`Mm` 的 `limit` 钩子：`mmap`、`mremap`）、新映像（spawn、execve、fork）与另两处（`memory_held`、`dl_open`）上；并发的 fork 先预留字节，不会一起越过上限。内核替程序持有的五类缓冲同样经 `Limits.charge` 计入 box 与所属命令组的 `memoryBytes`（并在 `usage()` 反映）：管道底层缓冲（按需分配，每用户软限 16 MiB、硬限 64 MiB）、pty 输入队列（4 KiB）与输出/回显缓冲（64 KiB）、fetch 网络跨连接请求体缓冲（总量上限 128 MiB，超限回 413）、inotify 监控项与事件队列（每用户上限 128 实例，内存到顶写 `IN_Q_OVERFLOW`）、SysV 信号量（系统总量上限 32000 个、1024 组，超限 `ENOSPC`，内存到顶 `ENOMEM`）。

### 任务数

进程的每个线程与未回收的僵尸进程均算一个任务（同 Linux 的 threads-max、cgroup 的 pids；僵尸退出时即释放 `argv`/`env`/映像引用，回收后归还名额）。fork、clone（线程）、posix_spawn、宿主的 spawn 在开始时就占一个名额（含要用的内存），失败或建成时放开，所以一次大量并发的 fork 也不会越过上限。

### 文件字节（`src/kernel/fs/memfs.ts`）

内存文件系统（根文件系统、`/dev`、tmpfs 挂载）里文件内容的字节数，各文件系统共用 box 的一个额度：

- 镜像里的文件是下层，读进来但没改动的内容不计入此额度（另受 `imageCacheBytes` 缓存上限约束，见上节“内存”）；第一次修改时整份计入（相当于 copy-up）。
- 持久卷（[volumes.md](volumes.md)）只计在内存里的部分：读进来的、写了的（落没落盘都算）；只在存放处的层里的不计。
  到顶时先让卷放掉已落盘、此后没改、没打开着的文件在内存里的那份（最久没用的先放，再用时从层里读），还不够才 `ENOSPC`；
  读进来的不受上限拦（超出的由别的文件让出）。卷的大小（`size`）另按它的全部内容计。
- 删除最后一个名字时归还（以前删了也不减）；卸载的 tmpfs 归还它的全部。
- 嵌入方自己写进去的（`box.writeFile`、`installFile`）同样计入。
- 外部存储（OPFS、宿主目录、页面的文件）不在额度内，由浏览器或宿主管。
- tmpfs 的 `size=` 现在真正生效（以前只是 `df` 上的数）。
- 写不下时先写能写的部分（短写），下一次写 `ENOSPC`，同 Linux 的 tmpfs。
- `statfs`/`df`：大小是 tmpfs 大小与 box 额度中较小的，可用是两者剩余中较小的。所以 `df` 报的数与上限相符：写满后 `df -k /tmp` 是 `size 16384 used 16384 avail 0`（16 MiB 的额度）。
  卷的那一行是卷自己的大小与全部内容，与额度无关。

### 节点数（`fsFiles`，`src/kernel/fs/memfs.ts`）

内存文件系统里的节点（文件、目录、符号链接、设备节点、FIFO、套接字）个数，各文件系统共用 box 的一个额度，记法照文件字节：

- 计的是 box 建的：每个内存文件系统的根（同 Linux 的 tmpfs，新挂上就用掉 1 个），内核启动时建的目录与文件、`/dev` 的节点，
  程序建的（`open(O_CREAT)`、`mkdir`、`mknod`、`mkfifo`、`symlink`），嵌入方写进去的（`box.writeFile`、`installFile`）。
  镜像里的节点是下层，不计（演示镜像约 9500 个；从导出的层启动的 box，层里的同样不计）。启动后约 50 个。
- 一个节点不管有几个名字（硬链接）只算一个；`link` 不要新节点，到顶时照样成功。
- 检查只在建节点的入口（`MemDir` 的 `create`、`mkdir`、`mknod`、`symlink`，先看名字在不在，在就 `EEXIST`）：到顶时 `ENOSPC`
  （Linux 的 inode 用尽也是它；GNU 工具报 `No space left on device`），`onLimit` 的 `kind` 是 `files`。
- 删除最后一个名字时归还（打开着的也一样，同文件字节）；`rmdir`、被 `rename` 盖掉的同样；卸载的 tmpfs 归还它的全部。
- 外部存储（OPFS、宿主目录、页面的目录）不在额度内。
- `statfs`/`df -i`：设了 `fsFiles` 时节点总数是它，剩余是它减去已用（各挂载点相同，因为共用一个额度）；没设时同以前
  （1048576 与 524288）。
- 检查点（[snapshots.md](snapshots.md)）：同文件字节，检查点独占的节点（建检查点之后删掉的）照样计着，直到放掉那个检查点；
  回滚、放掉时扫一遍树与所有检查点重新数（同 `fsBytes`，不因额度失败）。`usage().box.snapshotFiles` 是其中检查点独占的部分。
  理由同字节：检查点持有的节点仍占内存，不计的话“建、打检查点、删、再建”就能绕过上限。导出层期间临时持有的只在导出结束时结算。

## 进程的 rlimit

都在本容器的真实 Linux（6.18）上用同一份程序核对过：`tests/programs/limits.c` 用 `tests/programs/native/wali.h` 原生编译（见 `tests/programs/native/README.md`），在 Linux 上通过，再在 box 里通过；有意的差别在代码里用 `BOX_OR_LINUX` 标出。

| 资源 | 默认（软/硬） | 行为 |
|---|---|---|
| `RLIMIT_CPU` | 无限 | 见上：软限 `SIGXCPU` 且软限 +1 秒，硬限 `SIGKILL`；设为 0 立即 `SIGXCPU`（读回仍是 0）；设得比已用的少同样立即触发 |
| `RLIMIT_FSIZE` | 无限 | 只管普通文件：跨过上限的写被截短、不发信号；在上限处或之后写 `SIGXFSZ` + `EFBIG`（写 0 字节不算）；`truncate`/`ftruncate`/`fallocate` 超过 `SIGXFSZ` + `EFBIG`；`O_APPEND` 从文件尾算；`sendfile`、`copy_file_range` 同样截短；管道、设备不受影响；忽略 `SIGXFSZ` 时只得到 `EFBIG`，默认动作结束进程 |
| `RLIMIT_DATA` | 无限 | `mmap`、`mremap` 使进程内存超过它时 `ENOMEM` |
| `RLIMIT_AS` | 无限 | 同上；可以设得比已用的少，之后的映射都失败 |
| `RLIMIT_NOFILE` | 1024 / 4096 | `open`、`pipe`、`dup`、`socket` 等 `EMFILE`；`dup2(fd, n)` 中 n 越界 `EBADF`；`F_DUPFD` 的下限越界 `EINVAL`；调低到已打开的描述符之下也允许，已打开的照常可用；硬上限超过 1048576（`fs.nr_open`）连 root 也 `EPERM` |
| `RLIMIT_NPROC` | 256 / 256（box 的任务上限） | 按真实 uid 计同一用户的任务（线程算，僵尸也算，直到被回收）；fork、建线程 `EAGAIN`；root（uid 或 euid 为 0）不受限，同 Linux（INIT_USER 或有 `CAP_SYS_ADMIN`/`CAP_SYS_RESOURCE`）；不受限的 root 仍受 box 的任务上限约束 |
| `RLIMIT_STACK` | 8 MiB / 无限 | 照存照报，不改变实际的栈（映像链接时定，线程由 `pthread_attr` 定） |
| `RLIMIT_CORE` | 0 / 无限 | 照存照报；box 从不写 core 文件，所以等待状态里的 core 标志（`WCOREDUMP`）永不置位，shell 不再显示 “(core dumped)”——与 Linux 在默认的 0 下相同 |
| 其他（MEMLOCK、SIGPENDING、MSGQUEUE、NICE、RTPRIO、RSS、LOCKS、RTTIME） | 同 Linux 的常见默认 | 照存照报，不起作用 |

规则：资源号 ≥ 16 `EINVAL`；软限大于硬限 `EINVAL`；非 root 只能降低硬限、在硬限内调软限，抬高硬限 `EPERM`（root 可以，因为 box 里 root 有全部能力；本容器的 root 没有 `CAP_SYS_RESOURCE`，所以这一条依据的是内核源码 `kernel/sys.c` 的 `do_prlimit`）；对别的进程用 `prlimit`（读也算）要求对方的三个 uid、三个 gid 都等于调用者的真实 uid、gid，否则 `EPERM`（root 例外），没有这个进程 `ESRCH`。fork 继承，execve 保留，宿主新起的进程用默认值。`/proc/<pid>/limits` 按 Linux 的格式列出。

与 Linux 的差别：

- `RLIMIT_DATA` 在 Linux 里只计私有可写映射；box 里每个映射（只读的、`MAP_SHARED` 的）都是进程自己内存里的私有副本，所以都计入，同 `RLIMIT_AS`。
- `RLIMIT_AS` 比的是进程持有的内存（unmap 的洞也算，见上），Linux 比的是映射了的地址空间。
- execve 的新映像不检查 `RLIMIT_AS`（Linux 在映射段时失败）；box 与命令的内存上限照常检查，失败时 execve 返回 `ENOMEM`，原映像不受影响。
- setuid 之后超过 `RLIMIT_NPROC` 的进程，下一次 execve 在 Linux 里会 `EAGAIN`（`PF_NPROC_EXCEEDED`），box 不做。
- fork 时进程要在自己的内存里存一份展开的调用栈（Asyncify）：内存上限已到时 fork 返回 `ENOMEM`（以前是进程崩溃）。

## box 的上限

**跑不可信的负载时请同时设内存上限。** 这道上限现在管得住照常向内核要内存的程序、WASI 程序，以及内核替程序持有的管道、pty、fetch 请求体、inotify、SysV 信号量缓冲与僵尸进程；存心的 WALI 程序仍能通过 `memory.grow` 指令直接长内存、解除链接后仍开着的文件及少数其余内核对象绕过它（[内核安全审查](security/kernel-review.md) K7–K9）。彻底收齐之前，最后的兜底仍是浏览器或 Node 宿主对 Worker 的内存上限。默认只限进程和任务数，fork 炸弹的内存（每个 fork 出的 bash 约 20 MiB）在 Chromium 里由浏览器自己的共享内存块数兜底，在 Node 宿主里没有兜底（96 个进程约 2.7 GiB）。建议值：

| 场景 | `memoryBytes` | `fsBytes` | 命令的 `limits` |
|---|---|---|---|
| 页面里的 agent 沙箱（一个标签页） | 1–2 GiB | 256–512 MiB | `cpuMs` 60000–300000，`memoryBytes` 512 MiB–1 GiB |
| 服务器上的 Node 宿主，每个用户一个 box | 1 GiB（并发的 box 数 × 它不超过机器内存的一半） | 512 MiB | 同上 |
| 构建、测试类的长任务 | 2 GiB 以上 | 1 GiB 以上 | `cpuMs` 按任务定，`tasks` 不必设 |

```ts
const box = await boot({ rootfs, limits: { memoryBytes: 1 << 30, tasks: 128, fsBytes: 256 << 20 } });
```

| 选项 | 默认 | 到顶时 |
|---|---|---|
| `memoryBytes` | 无 | 分配（`mmap`、`mremap`）`ENOMEM`；fork、spawn、execve 要的新内存不够时 `ENOMEM`；管道写入、pty 从端输出、SysV 信号量创建 `ENOMEM`，fetch 请求体回 413，inotify 事件写 `IN_Q_OVERFLOW`；WASI 程序的 `memory.grow` 得 -1（见下）。`/proc/meminfo`、`sysinfo`、`free` 报的总量取它与 `memory` 选项中较小的，程序据此调整 |
| `processes` | 96；`Infinity` 不限 | fork、spawn `EAGAIN`，root 也一样（含未回收的僵尸进程，线程不算） |
| `tasks` | 256；`Infinity` 不限 | fork、clone、spawn `EAGAIN`，root 也一样（含未回收的僵尸进程，同 Linux 的 threads-max / cgroup pids） |
| `fsBytes` | 无 | 写 `ENOSPC`（卷先放掉已落盘的内容），`df` 相符。检查点独占的字节（之后改过、删掉的文件的旧内容）也算，见 [snapshots.md](snapshots.md)“记账”；卷只算在内存里的 |
| `fsFiles` | 无 | 建文件、目录、链接、设备节点 `ENOSPC`，`df -i` 相符；镜像的节点不算，检查点独占的算（上面“节点数”） |

**WASI 程序**没有 mmap，用 `memory.grow` 指令自己长内存，内核看不见每一次长。所以 exec（含 spawn）时它的内存的最大值按 box 与所在组
（命令）此刻剩下的额度封顶（同硬的 `RLIMIT_AS`）：剩下的页数往下取到两个 2 的幂之间的四档之一（2ⁿ 的 1、1.25、1.5、1.75 倍），少给的不到
剩下的四分之一，额度相差不多的下一个程序要的是同一个最大值，就从池子里拿前一个用过的那块。剩下的额度不小于它能长到的最大值时（声明的或硬的
`RLIMIT_AS` 定的；含不设上限）不封顶。封不封顶，给它的内存都正好是程序声明的初始大小：池子不给它更大的，
程序长过的那块用完不回池子（下一个程序用不上那些页：wasi-libc 的 malloc 只用声明的初始内存里的堆与 `memory.grow` 新给的页），没长过的照常回池；
用量（`usage()`、`/proc` 的 VmRSS）按线性内存的实际大小计，线程共用的一块只计一次。封顶按的是每个程序自己 exec 那一刻剩下的额度，事后不再收紧：
之后别的进程用掉的那部分它仍能长进去，几个 WASI 程序在额度还空着时先后起来、再一起长，box 或组的总用量就可能超出上限。
这是定下的取舍：exec 时把封顶的额度预留给程序能守住上限，但程序没长到的那部分也占着，box 里能起的程序会变少。软的 `RLIMIT_AS`、
`RLIMIT_DATA` 不封顶（程序长内存时内核不在场，查不了）。

**不杀进程。** 内存到顶时不做 OOM killer，只让分配失败：行为可预期（程序自己报 `MemoryError`、`Cannot allocate memory`），而杀掉“最大的”进程的启发式在 Linux 上也常常出人意料。嵌入方收到事件，可用 `box.usage()` 看谁占得多，自己决定是否 `box.terminate()`。

**默认 96 个进程、256 个任务**的理由（以到顶时干净地 `EAGAIN`、不卡不崩为准）：

- 每个任务是一个 Worker，有自己的 JS 堆（V8 约几 MiB）；每个进程还有一块线性内存（fork 出的 bash 约 20 MiB）。
- Chromium 一页约 120 块共享内存：进程再多时 fork 要等 2 秒再 `ENOMEM`，内核在那时停顿上百毫秒。进程上限 96 低于它，多出的 fork 立即 `EAGAIN`。
- 线程不要新内存，给更多余地。真实负载在本机 4 核上的峰值（`box.usage()` 每 30 ms 采一次）：两个并行的 ffmpeg（mpeg4，`-threads 0`）45 个任务、4 个进程；Python `ThreadPoolExecutor(32)` 33 个任务，默认的 `ThreadPoolExecutor()`（min(32, 核数+4)）9 个；`xargs -P 8` 起 16 个 sh+awk 作业 19 个进程；Node 起 3 个 worker_threads 和 4 个子进程 8 个任务。ffmpeg 的线程随核数增长（帧线程、滤镜线程各约一核一个），16 核上两个约 80 个任务，256 仍有余地。
- Firefox 每个源最多同时 512 个 Worker（`dom.workers.maxPerDomain`），超过的排队不启动，fork 会永远等下去；256 个任务加上内核、进程 Worker 的空闲池（至多 8 个）和辅助 Worker 仍在其下（由专用 Worker 建内存的做法已撤回，54cd2f1；Firefox 上没有实测到 256 个任务）。
- `RLIMIT_NPROC`、`RLIMIT_SIGPENDING` 默认报任务上限 256。

**内核自己起的辅助进程**（如出站网络的 tlsproxy）：`kernel.spawn({ …, rlimits: { [RLIMIT_AS]: { cur, max } } })` 在起进程时就设好 rlimit，子进程继承；也可以用 `limits`（整组的上限）。

## 命令的上限

```ts
const r = await box.exec('make -j4', { timeoutMs: 600_000, limits: { memoryBytes: 512 << 20, tasks: 32, cpuMs: 120_000 } });
r.limitsHit; // [{ kind: 'memory', scope: 'command', limit: 536870912, count: 3 }]
```

- 宿主启动的每个进程（`box.run`、`box.exec`）是一个**组**的第一个进程，它的后代都在这个组里，父进程不在了、被 init 收养的也在（像 cgroup）。组的 id 就是这个进程的 pid。
- `limits`：`memoryBytes`（组内进程持有的内存之和）、`tasks`（组内进程与线程数）、`cpuMs`（组的 CPU 时间，已退出的成员也算）。
- 到顶时：内存 `ENOMEM`、任务 `EAGAIN`，同 box 级；CPU 到顶时内核对组内每个进程发 `SIGKILL`（一次，在节拍里），结果里 `signal: 'SIGKILL'`。
- box 的上限照样适用：两者都检查，哪个先到哪个起作用。
- 结果的 `limitsHit` 列出起了作用的上限：命令自己的（`scope: 'command'`），以及它运行期间 box 的上限拒绝过的（`scope: 'box'`，按 box 的计数在这段时间里的增量，所以同时运行的别的命令碰到的也会算进来——那时 box 确实满了）。`box.run` 的 `ExitStatus.limitsHit` 同样，只在有内容时出现。
- 命令正常结束后，留在后台的进程仍在组里、仍受组的上限约束。
- `box.terminate(pid)` 在内核里一次性给整个组、它的后代和进程组发信号，再查一次，直到一个不剩：fork 炸弹在两次信号之间新生的进程也会被下一次带走。

**shell 里的命令**：`box.startCommand(shellPid, limits, writable?)` 之后，这个 shell 起的进程进入一个新的组（id 为负数），直到 `box.endCommand(shellPid)`，后者返回 `{ limitsHit, writeBackErrors? }`。`writable` 是写要授予的挂载的授予，给这个组和这期间的 shell 自己，`endCommand` 收回、写回之后才返回（[local-dir.md](local-dir.md) 的“写要授予”；`box.exec`、`box.run` 的 `writable` 给的是它们的组，到根进程退出）。agent 的 shell 会话每条命令都这样做，所以 CPU 上限只杀这条命令起的进程，shell 本身和它的状态（目录、变量）保留。在 shell 自身里执行的部分（内建命令、只用内建命令的循环）不在命令的组里，由超时管。

**给模型的说明**（`src/agent/`）：`AgentToolkit(box, { limits })` 把上限加在 bash 工具的每条命令和每个后台任务上；工具结果在输出之后写明起作用的上限，例如：

- `The command was killed: it used more CPU time than its limit of 0.5 s.`（`is_error: true`）
- `The command reached its memory limit of 64 MiB: memory allocations failed with ENOMEM (3 times).`
- `The command reached its limit of 8 processes and threads: starting more failed with EAGAIN.`
- `The box's file system limit of 256 MiB was reached: writes failed with ENOSPC (no space left on device).`
- `The box's file system limit of 100000 files and directories was reached: creating more failed with ENOSPC (no space left on device).`

OpenAI 的 shell 工具把同样的话作为 `[note: …]` 附在 stderr 后面；`limitNote(hit)` 可单独使用。

**远程工具集**（agent 在服务器上、box 在页面里，[agent-remote.md](agent-remote.md)）：服务器一侧 `RemoteToolkit` 的 `limits` 选项和 `exec`、`shell.run`、`openShell`、`jobs.start` 的 `limits` 经协议的可选字段 `limits` 传到页面；页面取它与自己 `AgentToolkit` 的 `limits` 中逐项较小的，所以服务器只能收紧。`limitsHit` 随结果回到服务器，说明由服务器一侧的适配层写。

## 用量与事件

```ts
const u = await box.usage();
// u.processes: [{ pid, comm, memoryBytes, userMs, systemMs, threads, group }]
// u.groups:    [{ id, pids, memoryBytes, tasks, cpuMs, limits, hits }]
// u.box:       { memoryBytes, tasks, processes, fsBytes, snapshotBytes, fsFiles, snapshotFiles, limits, hits }
//              （snapshotBytes、snapshotFiles：fsBytes、fsFiles 里检查点独占的）
const off = box.onLimit((e) => console.log(e)); // { kind, scope, limit, count, group, pid }
```

- `u.box.processes` 含 1 号进程（init）与未回收的僵尸进程，进程数的上限不算 init（`limits.ts` 的 `liveProcesses`）：与上限比较时减 1；`u.box.tasks` 与 `group.tasks` 同理含未回收的僵尸进程。`u.box.memoryBytes` 与 `group.memoryBytes` 包含经 `Limits.charge` 计入的内核缓冲。
- 事件在某个上限第一次起作用时立即发出，之后同一个上限（box 的，或同一个组的）每秒至多一次，`count` 是累计次数；fork 炸弹不会淹没页面。
- 进程自己的 rlimit 不发事件（那是程序的事）。
- 在 box 里：`/proc/<pid>/stat`、`status`、`statm`、`limits`，`/proc/stat`、`/proc/meminfo`、`df`。

## 开销

不设上限的 box 没有可见的开销：系统调用往返路径上只多了 `complete()` 里一个布尔判断（节拍是否在走）；采样只在有线程可能在跑时进行，每 10 ms 对每个线程读一个原子字；内存与任务的检查只在增长、fork、spawn 时，且没有上限时直接返回。

本机 4 核容器（同时没有别的负载），基线是上一个提交，交替运行取中位数（括号里是最小–最大）。`/opt/tests/bench` 每轮 3 次；`git status --porcelain` 在 1000 个文件、一次提交的仓库里连跑 30 次。“设了上限”是 box 的三项上限都设（内存 1 GiB、任务 256、文件 512 MiB；Chromium 里是页面上新起的第二个 box）。

| | 基线 | 本改动 | 本改动，设了上限 |
|---|---|---|---|
| Node 22，5 轮：系统调用往返（ns） | 3788（3425–4562） | 3788（3390–4250） | 4087（3859–4480） |
| Node：`write` 1 字节（ns） | 1565 | 1476 | 1382 |
| Node：fork+exit+wait（µs） | 47971 | 49823 | 48842 |
| Node：`git status` ×30（ms） | 4616（4309–4951） | 4752（4277–5000） | 4665（4280–5077） |
| Chromium 153，3 轮：系统调用往返（ns） | 3528（2421–3680） | 3351（3213–3850） | 2950（2488–2995） |
| Chromium：fork+exit+wait（µs） | 9264 | 9680 | 9514 |
| Chromium：`git status` ×30（ms） | 2042（1965–2080） | 2086（2063–2132） | 1922（1899–1968） |

差别都在轮与轮之间的波动之内（`git status` 的中位数 +2–3%，范围重叠）。

## 测试与数字

- `tests/programs/limits.c`：每一项 rlimit 一段，期望来自真实 Linux（同一文件原生编译后在 Linux 上通过）；另有只在点名时运行的 `forks`、`maps`、`fill`、`spin`，给 box 与命令的上限用。
- `tests/integration/limits.test.ts`（Node）：rlimit 全部通过；`/proc/self/limits` 的默认值；ash 与 bash 的 `ulimit`（`-St`/`-t` 分别 152/137，`ulimit -f` 截短到 1024 字节后 153，与 Linux 上的 bash 相同）；box 的任务上限、fork 炸弹、内存上限与 meminfo、文件上限与 `df`、`dd`，节点数上限（`touch`、`mkdir`、`ln -s`、`mkfifo` 到顶、硬链接、`df -i`、外部存储不计、检查点独占的节点）；命令的 CPU（含父进程已退出的后台进程）、内存、任务上限与 `usage()`、`/proc/<pid>/stat` 一致；Python 分配到 `MemoryError`；agent 工具结果里的说明。
- `tests/e2e/steps/85-limits.mjs`（Chromium）：同样的失控场景在页面里的第二个 box 中运行（任务 64、内存 512 MiB、文件 32 MiB），同时记录页面主线程的最长停顿（MessageChannel 计时）、长任务数和内核调用（每 20 ms 一次 `usage()`）最慢的一次。

Chromium 153 里的一次运行：

| 场景 | 结果 | 主线程最长停顿 | 长任务 | 内核调用最慢 |
|---|---|---|---|---|
| `limits.c` 全部 rlimit | 通过；自旋 300 ms 计 313 ms，子进程 295 ms；CPU 硬限 1 s 时 1002 ms 被杀 | 10 ms | 0 | 5 ms |
| 映射直到 box 的 512 MiB 上限 | 511 MiB 后 `ENOMEM`，fork `ENOMEM` | 8 ms | 0 | 10 ms |
| 命令 CPU 上限 1 s 的自旋 | 1008 ms 后 `SIGKILL` | 6 ms | 0 | 7 ms |
| `ulimit -St 1; yes > /dev/null` 与 CPU 上限 1 s 的 `yes` | 152；`limitsHit` cpu，两次共 2.1 s | 6 ms | 0 | 4 ms |
| `dd` 写满 32 MiB | `No space left on device`，`df` 的可用为 0 | 4 ms | 0 | 6 ms |
| bash 的 fork 炸弹 5 秒（上限 64） | 至多 64 个任务；`terminate()` 535 ms 清空 | 11 ms | 0 | 30 ms |
| Python 分配到 128 MiB 的命令上限 | `MemoryError`，退出码 1 | 6 ms | 0 | 154 ms |

fork 炸弹与默认值（8 秒，bash 的 `:(){ :|:& };:`）：

| 宿主 | 上限 | 至多 | 主线程最长停顿 | 内核调用最慢 | `terminate()` | 内存 |
|---|---|---|---|---|---|---|
| Chromium | 默认：96 个进程、256 个任务 | 96 个进程（358 次 `EAGAIN`） | 10 ms | 32 ms | 0.54 s | 浏览器各进程 RSS 468 → 1410 MiB |
| Chromium | 只有任务数 128 | 123 | 16 ms | 147 ms | 1.5 s | 466 → 1524 MiB |
| Chromium | 只有任务数 256 | 123（先碰到一页约 120 块共享内存，fork 等 2 秒后 `ENOMEM`） | 21 ms | 677 ms | 1.1 s | 459 → 1538 MiB |
| Node | 默认 | 96 个进程 | — | 9 ms | 0.55 s | 进程 RSS 340 → 2720 MiB |
| Node | 只有任务数 128 | 128 | — | 16 ms | 0.56 s | 613 → 3394 MiB |

Node 没有共享内存块数的限制，96 个 bash 各带约 20 MiB 的内存和一个 Worker：在意宿主内存的嵌入方应同时设 `memoryBytes`。

在 Node 里测的（`tests/integration/limits.test.ts`）：`limits.c` 自旋 300 ms 计 310–366 ms（随前面几段的负载），子进程 295–310 ms；bash 的 fork 炸弹在上限 64 时 `usage()` 最慢 4 ms，`terminate()` 543 ms；`ulimit -St 1`、`ulimit -t 1` 各一次 `yes` 共 2.2 s。
