# 用 JSPI 的栈取代“一个线程一个 Worker”：可行性与收益（调研）

> 状态：调研（2026-11-29），没有改产品代码。项目所有者当天定不立项；**12-07 用户定入后续计划（不急）**：做第 5 节的“同线程 box”，
> 不要隔离响应头、去掉 just-bash（取代精简 box）、只做命令行，即答了第 8 节的前两件，后两件开工前再定（[status.md](status.md) 路线图）。原型与基准在
> [prototypes/jspi-threads/](../prototypes/jspi-threads/README.md)。实测：本机（4 核 15 GB 的云端容器）预装的 Node 24.22.3
> （V8 13.6）与 Playwright 的 Chromium 158（无头）；Firefox、WebKit 本机没有，凡是只在 V8 上量过的结论都标了出来，要在工作站补量的
> 列在第 9 节。数字都是单次运行的量级。背景是 11-18 的决定“‘同线程内核’先不做（等 Wasm 栈切换）”和
> [browser-capabilities.md](browser-capabilities.md) L 节的“JSPI 三家当前稳定版都有了……另议”。

## 结论与建议

**一句话**：做得成，但它是“多一种运行方式”，不是“换掉现在这种”。把全部线程放进内核线程、每个线程一条 JSPI 的栈，内核的源码一行不改就能跑
（原型：现有集成测试里现有方式下过的 372 个用例，它过 356 个）；换来的是不要共享内存、不要 Worker、系统调用快 2–5 倍、一个睡着的进程从 3.5 MB 降到 0.2 MB；
丢掉的是并行（4 个计算线程慢 4 倍）、JavaScript 可执行文件（Node.js 运行时）、和“别的线程替我置信号字”这件事（算个不停的线程要改成
自己计数才切得开）。

| 问题 | 结论 | 依据 |
| --- | --- | --- |
| JSPI 能不能当“线程” | 能当**协作式的、绑在一个 JS 线程上的**线程：挂起点只在导入处，栈换不了线程，同一时刻只有一条栈在跑 | 规范与三家实现（2.1、2.2）；本机实测（2.4） |
| 换一次栈多少钱 | V8 里 0.14–0.16 µs（已兑现的 Promise），两条栈互相叫醒 0.15–0.20 µs；建一条栈 5–10 µs，挂着的每条约 5 KB 加它用到的深度 | 2.4 |
| 对照：一个 Worker | 起一个 5 ms，空的也占约 2.5 MB 和一条系统线程；两个 Worker 经共享内存换手，睡着的 12.8 µs、都在空转的 0.18 µs | 2.5 |
| 现在的内核与程序能不能原样用 | 能。内核不改；程序二进制不改也能跑，但要切时间片得把循环头的检查从“读信号字”改成“计数”；运行时的适配层要换写法 | 第 4、7 节 |
| 能不能全部换掉 | 不能：没有并行；JavaScript 可执行文件挂不起来（挂起时栈上不能有 JS 帧，它的同步接口只能靠 `Atomics.wait`）；Firefox 一个线程约两千条栈、Safari 每次挂起要拷整条栈 | 2.1、2.2、第 6 节 |
| 最大的用处在哪 | **拿不到共享内存的页面**：现在只能回退到精简 box（模拟的 bash），换成同线程的真内核后是真的 BusyBox、bash、git、Python | 第 5 节；`uni-plain` 一列是不隔离的页面上实测的 |

**建议**（三档，按我的把握从高到低）：

1. **不把它当默认，不动现有模型**。现有模型在进程启动（Worker 复用后 fork 到首个调用 1.2 ms）和系统调用（1–2 µs）上已经不慢，
   它独有的东西（并行、Node.js 运行时、图形与声音的共享内存）正是 box 的卖点。
2. **值得立项的是“同线程 box”这一种**：页面不隔离、又有 JSPI（Chrome 137、Firefox 153、Safari 27 起）时，用它顶替精简 box；更老的浏览器
   仍回退到精简 box。它不带 Node.js 运行时、显示、GPU、声音，线程不并行。要先拍板的是第 8 节的四件事，其中第一件是“不隔离的部署
   值不值得多养一种运行方式”。
3. **隔离的页面上把小进程也放进内核线程（混合）先不做**。收益是系统调用密的命令快几成到一倍（4.3），代价是饿死、记账、两套路径的
   组合测试；而且这笔收益的大头来自省掉编解码，不用 JSPI 也能拿到一部分（4.3 第 2 条）。

顺带的两个发现与这道题的结论无关，现有模型里就能用：热的内核调用换成定长的结果（`getids` 一次 2.9 µs，其中多半是编解码一个对象）；
`dl.test.ts` 里“线程停在 wait 指令”的那种程序，今天靠的是别的 Worker 来叫醒它，这是现有模型里少数几处没有文档的隐含依赖之一。

## 1. 现在的模型花在哪

现状见 [architecture.md](architecture.md) 开头的图：内核一个 Worker，每个进程、每个线程各一个 Worker，线程把请求写进自己的通道
（`shared/channel.ts`）后 `Atomics.wait`，内核答了再叫醒它。同步阻塞的点只有五处：通道的 `call`、`sleep`、`park`，futex
（`wali/syscalls.ts` 直接在进程内存上 `Atomics.wait`），动态装载的登记表锁（`runtime/dl.ts`）。别的都是围着它们写的同步代码。

| 花在哪 | 数字 | 出处 |
| --- | --- | --- |
| 一次系统调用往返 | Chromium 1.1–1.2 µs、Firefox 1.5–1.8 µs、WebKit 1.6–1.7 µs（内核在空转时）；内核睡着后叫醒它要几十微秒，所以浏览器里内核做完事再空转 0.5 ms | architecture.md“浏览器差异” |
| 新建一个进程 Worker | Chromium 9–18 ms（带运行时的脚本）；空 Worker 5.3 ms | process-start.md；2.5 |
| 复用之后起一个进程 | fork 到首个调用 1.18 ms，内核 `fork` 2.57 ms、`execve` 1.95 ms（Chromium） | process-start.md |
| 一个 Worker 占的 | 空的约 2.5 MB、一条系统线程；带运行时与实例的见 4.3 | 2.5、4.3 |
| 为 Worker 存在的机制 | Worker 池与“堆里拖住的内存”的记账、`ready`/RELEASED 协议、晚 100 ms 才 terminate（Firefox）、`waitAsync` 的探测与辅助 Worker（WebKit）、各 Worker 的时钟对齐（Chromium）、内存增长后等别的线程看见（V8）、线程预留（WebKit） | architecture.md“浏览器差异”表与缺口 2、9、11、13、19 |

最后一行是这道题的另一半动机：这些机制每一条都是一次踩坑换来的，同线程时一条都用不上。但只要现有模型还在（它得在），它们就都得留着。

## 2. JSPI 能给什么，不能给什么

### 2.1 语义

- `new WebAssembly.Suspending(f)` 包一个导入，`WebAssembly.promising(g)` 包一个导出。经 `promising` 进来的调用跑在一条新栈上；
  它调到 `Suspending` 的导入时，这条栈挂起，`promising` 的调用方拿到 Promise，导入返回的 Promise 兑现后栈在一个微任务里恢复。
- **每次调用都挂起**，返回的不是 Promise 也一样（规范 2024-12 起对返回值做 `PromiseResolve` 再等；三家实现都如此）。本机实测：返回
  数字的 `Suspending` 导入一次 130–155 ns，普通导入 5.5–5.8 ns，其间别的微任务确实跑了。所以“不阻塞的系统调用”不能直接走
  `Suspending`，否则每次白付一次换栈、还让出一轮（见第 7 节的垫片）。
- **挂起时栈上不能有 JS 帧**：`promising` 与 `Suspending` 之间只要夹着一帧 JavaScript 就抛 `WebAssembly.SuspendError`
  （V8 的说法是 `trying to suspend JS frames`，实测；不挂起、只是返回数字也抛，因为每次都算挂起）。绕法是夹在中间的那段 JS 自己
  `await` 一个 `promising` 的调用（实测可行），代价是多一条栈。
- **协作式**：只在导入处换栈，没有抢占；一条栈算个不停，这个线程上的一切（内核、定时器、别的进程）都停着。
- **绑在一个线程上**：栈属于创建它的那个 JS 线程（实例本来也搬不走），所以“线程”之间没有并行。
- 异常：导入返回的 Promise 被拒绝时，原因在挂起处抛进 Wasm。`shared/unwind.ts` 靠“陷入的错误对象不被 `catch_all` 接住”离开
  程序的栈帧，这一点在挂起的栈上照样成立（同步抛、拒绝、过一个任务再拒绝，`catch_all` 都没接；普通 `Error` 都被接住，实测）。

### 2.2 浏览器与引擎

| | Chrome / Edge | Firefox | Safari | Node.js |
| --- | --- | --- | --- | --- |
| 默认可用 | 137（2025-05-27），Android 同 | 153（2026-07-21），Android 同 | 27（2026-09-14），iOS 27 | 25.0；24.20 LTS 起默认开（24.0–24.19、23 要 `--experimental-wasm-jspi`）；22 只有旧接口 |
| 栈怎么来 | 每条固定 984 KB 的预留（按用到的深度提交），前后各一页保护页；可增长的栈还是实验特性；用完的栈进池子 | 每条固定 1 MiB，8 条一组；**一个线程的栈合计不超过 2 GiB**（约 2000 条），超了报 `too many continuation stacks` | **没有单独的栈**：挂起时把 `promising` 到挂起点之间的栈帧拷到堆上，恢复时拷回来 | 同 V8 |
| 挂起的代价 | 常数（实测与深度无关） | 没查到数字 | 随栈深增长（按实现推断，没量） | 同 V8 |
| 本机量到的上限 | 2 万条挂起的栈没事（多了 5.96 万个内存映射，每条 3 个）；**3 万条时渲染进程崩溃**，不是能接住的错误（Linux 默认 `vm.max_map_count` 65530） | 没量 | 没量 | 24.22：10 万条没事 |

- 标准化：JSPI 2025-04 进第 4 阶段，2026-06 工作组投票进第 5 阶段，文本还没并进 JS API 规范（合并的 PR 开着）；Interop 2026 有这一项，
  三家稳定版都是满分。
- **核心的栈切换提案**（`cont.new`、`resume`、`suspend`、`switch`）在第 3 阶段：V8 是实验标志后面的原型，SpiderMonkey 做了一部分，
  JavaScriptCore 没有，没有哪家给过上线时间。它的续延是一次性的，不能复制，所以 fork 无论哪条路都还得靠 Asyncify；它也不许挂起穿过
  JS 帧。能指望它的只有“不经微任务队列、更便宜的切换”。不必等它。
- 共享一切的线程（shared-everything threads，能让实例跨线程）在第 1 阶段，没有浏览器做。

### 2.3 不隔离的页面上还剩什么

不跨源隔离的页面没有 `SharedArrayBuffer` 这个全局名字，但**照样能建共享的 `WebAssembly.Memory`**，只是不能把它发给别的线程
（HTML 规范原文就这么写；三家的源码都只在 postMessage 那里挡）。`new WebAssembly.Memory({ shared: true, … }).buffer.constructor`
拿得到构造函数，`Atomics` 的读写与 `waitAsync` 在它上面照常。所以同线程时，现在的二进制（内存是“共享的导入”）、通道、门铃在不隔离的
页面上都不用改。本机 Chromium 158 实测：不隔离的页面与它的 Worker 都建得出共享内存，`waitAsync` 与 `notify` 在本线程内照常，发给别的
线程时 `DataCloneError`；整套对照负载在这样的页面上跑通（4.3 的 `uni-plain` 一列）。

Firefox、WebKit 上要实测（第 9 节）。万一哪家不行，退路是加载时把内存改成不共享的导入（`wasm/module.ts` 改一个字节：原子指令在
不共享的内存上照常，只有 `memory.atomic.wait` 陷入），但那样内存一增长旧的 `ArrayBuffer` 就作废，内核与运行时里跨 `await` 拿着的
视图都得查一遍。

### 2.4 实测：JSPI 的原语（E1，`micro-bench.mjs`）

| | Node 24.22（V8 13.6） | Chromium 158 页面 | Chromium 158 Worker |
| --- | --: | --: | --: |
| 普通导入，一次 | 5.5 ns | 5.7 ns | 5.8 ns |
| `Suspending` 导入返回数字，一次（照样挂起） | 155 ns | 135 ns | 132 ns |
| 挂起在已兑现的 Promise | 0.16 µs | 0.14 µs | 0.15 µs |
| 挂起到下一个任务（`MessageChannel`；Node 是 `setImmediate`）/ 只等这个任务 | 2.1 / 1.7 µs | 6.6 / 5.8 µs | 5.0 / 4.8 µs |
| 挂起到 `scheduler.yield()` | — | 3.8 µs | 3.1 µs |
| 一次不挂起的 `promising` 调用（建栈、用完）/ 只是 `await` | 0.68 / 0.06 µs | 0.42 / 0.03 µs | 0.44 / 0.04 µs |
| 同时挂着 1 万条栈：建一条 / 恢复一条 | 5.3 / 1.0 µs | 9.2 / 1.3 µs | 10.1 / 1.3 µs |
| 两条栈互相叫醒，一次切换 | 0.20 µs | 0.16 µs | 0.15 µs |
| 挂着的栈每条占（进程的 PSS）：浅的 / 1000 层 / 1 万层 | 4.8 / 64 / 628 KB | — | 5.0 / 65 / 629 KB |
| 在 1 万层深处挂起一次，比只调用多花 | 0（26.0 对 26.0 µs） | — | 0.1 µs（24.0 对 23.9 µs） |
| 栈溢出 | `RangeError: Maximum call stack size exceeded`，接得住 | 同 | 同 |
| 最空的循环（每圈一次加法），每圈：不检查 / 读一个字节（现在的检查）/ 计数 | 0.36 / 0.68 / 0.53 ns | 0.36 / 0.45 / 0.46 ns | 0.35 / 0.42 / 0.45 ns |
| 按计数切 4 ms 的时间片（每 2²⁰ 圈看一次钟），每圈 | 0.53 ns | 0.47 ns | 0.48 ns |

- 递归能到多深和线程自己的栈是一个量级（这个小函数：页面里 1.55 万层对 1.5 万层；Worker 里 7.6 万层对 14.4 万层，优化过的代码帧更小）。
- 最后两行是给“时间片”定价的：最坏情形（循环体只有一次加法）下，计数与现在的读信号字是同一个价钱，切片本身量不出来。真实程序上的
  对照在 4.4。

### 2.5 实测：一个 Worker 的代价（E2，`worker-cost.mjs`，Chromium 158）

| | 数字 |
| --- | --: |
| 起一个空 Worker 到它回第一条消息 | 中位数 5.3 ms（最大 9 ms）；同时起 16 个共 48 ms |
| 阻塞在 `Atomics.wait` 里的空 Worker，每个占（16 / 64 / 256 个时） | 2.7 / 2.5 / 2.5 MB，各一条系统线程 |
| 两个 Worker 经一个共享的字换手，一次 | 每次都睡：12.8 µs；先空转 4000 次再睡（通道的做法，另有空闲的核时）：0.18 µs |

一条挂着的栈比一个空 Worker 省约 500 倍的内存、建得快约 500 倍；切换比“睡着再叫醒”快约 80 倍，和“两边都在空转”打平——而空转要占着核。

## 3. 四种换法

| | A 同线程内核 | B 进程内的线程用栈 | C N 个 Worker 各带一批线程 | 现状 |
| --- | --- | --- | --- | --- |
| 做法 | 内核与全部进程、线程在一个 Worker 里；系统调用是函数调用，阻塞时挂起 | 进程仍是 Worker，它的线程是这个 Worker 里的栈；到内核仍走通道 | 线程建在哪个 Worker 上就留在哪（实例搬不走） | 每个线程一个 Worker |
| 要共享内存吗 | 不要 | 要 | 要 | 要 |
| 并行 | 没有 | 进程之间有，进程之内没有 | 有一点，定死在建线程那一刻 | 有 |
| 阻塞的系统调用怎么等 | Promise | 不能 `Atomics.wait`（会堵住同 Worker 的别的线程），只能 `waitAsync`：叫醒要几十微秒，比现在慢 | 同 B | `Atomics.wait` |
| 省下什么 | 全部进程 Worker、通道往返、上表最后一行的全部机制（仅在这种方式下） | 多线程进程的 Worker | 一部分 Worker | — |
| 评价 | **唯一有独立价值的**：换来“不要隔离” | 为省线程的 Worker 丢掉进程内的并行，阻塞调用还变慢；Python（有 GIL）之外没有受益者 | 两头的代价都占，调度做不了迁移 | — |

B、C 不往下做。下面的原型与数字都是 A。另一个常被问到的“不用 JSPI、用 Asyncify 做同样的事”也不行：现在只有导入了 fork/setjmp 的
程序过 Asyncify，而且只在那几个导入处能展开；要在每个会阻塞的导入处展开，体积与速度的代价是本项目量过的 +25%–70%、慢 30%–76%
（[gui.md](gui.md)），每次切换还要按栈深展开、倒带。

## 4. 原型：内核不改，全部线程进内核线程

### 4.1 怎么做的（`uni/uni.mjs`，约 900 行）

- 内核向平台要进程 Worker 时，拿到的是同一线程里的 `UniWorker`：它收启动消息（`start`、`exec`、`fork`、`thread`、`go`），回
  `ready`、`started`、`instantiated`、`trap`，和真 Worker 的协议一样，所以 Worker 池、复用、`RELEASED` 都照原样走。
- 一次内核调用有两条路。**经通道**：照旧把请求编码进这个线程的通道，然后直接调内核的 `dispatch`；它返回时答案已在通道里就取走、
  不等，不在就挂起这条栈，内核 `respond`、线程被杀或来信号时恢复（原型给 `SyscallServer` 的这几个方法挂了钩子）。**按引用**（默认）：
  参数原样交给内核的处理函数，同步返回的结果原样拿回，不编码；处理函数返回 Promise（真要等，或者它本来就写成 `async`）时内核照旧
  往通道里答，线程挂起等它。进程停住（SIGSTOP）时留给内核自己的循环去取。两条路内核的源码都没有改，后一条等于把
  `dispatch`/`complete` 的同步一半在原型里重写了一遍。
- 程序的导入都是 `Suspending`，`_start`、线程入口、信号处理函数都经 `promising` 调（处理函数因此在自己的栈上，可以在里面等内核）。
- `runtime/wali` 的适配函数原样不动。它们是围着“会阻塞的调用”写的同步代码：某次内核调用还没答案时抛一个记号离开适配函数，导入等到
  答案，再把适配函数**从头重跑**，做过的调用从日志里重放。不经内核就等的三个（futex、`nanosleep`、`clock_nanosleep`）另写成异步的；
  futex 的等待队列放在 JS 里，内核叫醒 `pthread_join` 用的 `Atomics.notify` 被接了过来。
- fork 仍是 Asyncify：展开、内核复制内存、子进程在另一个 `UniWorker` 里倒带，都跑在 `promising` 的栈上。setjmp/longjmp、execve、
  线程（同一个模块的又一个实例、同一块内存、又一条栈）、动态装载都没有另写。
- 时间片（`uni/fuel.mjs`）：把预处理过的二进制里每个循环头的 `i32.atomic.load8_u(信号字)` 换成“全局计数器减一、到零就调
  `h5box.signal_poll`”；运行时在那里续上计数、取信号，这个线程连着跑满 4 ms 就让出一个任务。系统调用那一侧每 32 次调用看一次钟，
  同样 4 ms 让一次，免得只靠微任务转、定时器与页面的消息进不来。

### 4.2 能跑什么：现有集成测试原样跑

预加载 `uni/register.mjs` 把测试进程里的每个内核换到原型上，`tests/integration/*.test.ts` 一字不改（本机没有 `demo/apps`，
要 BusyBox、bash、git、Python、Node 运行时的用例两边都跳过）。

现有方式下 177 组里跑了 60 组、372 个用例全过（另 170 个跳过，两边相同）。同一批用例在原型上：

| 结果 | 个数 | 哪些 |
| --- | --: | --- |
| 通过 | **356** | 文件系统、进程（fork、exec、wait、管道）、信号（处理函数、掩码、`SA_RESTART`、杀掉死循环的子进程、送到空转的线程）、setjmp/longjmp、内存映射、线程与 futex、eventfd/timerfd/epoll、伪终端、inotify、System V IPC、文件锁、回环与出站网络（Wisp、直连、UDP）、C++ 异常（跨库、fork 之后、没人接的）、动态装载（255 个库、SQLite、库里的 setjmp）、rlimit 与 box/命令的上限、快照、镜像、外部存储、审计、宿主命令、Portal、中继、显示协议里的文件与回收站、`/dev/dsp`、`/dev/webcodecs` |
| 这条路定义上做不到 | 4 | JavaScript 可执行文件 3 个；线程停在 `memory.atomic.wait` 指令里 1 个（跳过了：它会把测试进程永远堵住） |
| 靠“线程在跑的时候被别的线程看见” | 5 | 进程的 CPU 时钟（`limits.c`）；“被杀在用户代码里”2 个；任务管理器里量“在自己的代码里转”1 个；库里的循环收信号 1 个（跳过了：同样会堵住） |
| 测的是 Worker 自己的机制 | 5 | 内核统计 3 个、进程 Worker 对内核的时钟 1 个、池子安静后的回收 1 个 |
| 原型的权宜之计 | 2 | 16 层依赖的库（重放）、“哪个线程编译了库” |

除去原型自己的两处，没有一例是内核或程序的语义错了：不过的要么是这条路给不了的，要么是内核靠“别的线程”做的事（记账、观察、叫醒）
要换做法。整套跑一遍现有方式 2 分 28 秒，原型 4 分半（多出来的是那几个等到超时的用例）。

### 4.3 数字（E3，`uni/bench.mjs`）

同一批程序、同一个内核，“每线程一个 Worker”（`workers`）对“全在内核线程”（`uni`），各自 5 遍取中位数。本机同时有别的负载，两遍之间
同一个数能差三四成，看倍数，别看个位。

**Chromium 158**（内核在页面的一个专用 Worker 里；`uni-plain` 是同一个原型放在**不跨源隔离**的页面上）：

| | workers | uni | uni-plain |
| --- | --: | --: | --: |
| 一次系统调用往返（`getppid`） | 2.89 µs | 0.54 µs | 0.62 µs |
| `write` 1 字节到 `/dev/null` | 1.12 µs | 0.53 µs | 0.54 µs |
| tmpfs 文件写再读，64 KiB 一块 | 439 MiB/s | 946 MiB/s | 882 MiB/s |
| 两个进程之间的管道，64 KiB 一块 | 322 MiB/s | 792 MiB/s | 663 MiB/s |
| fork + exit + wait | 0.98 ms | 0.50 ms | 0.66 ms |
| 宿主连着起 `/bin/true`，每个 | 1.66 ms | 1.41 ms | 1.85 ms |
| shell 里 fork + exec `/bin/true`，每个 | 2.38 ms | 1.81 ms | 1.93 ms |
| `seq 1 200000 \| grep 7 \| wc -l`（三个进程，约 32 万次内核调用） | 469 ms | 231 ms | 247 ms |
| `threads`（4 个线程各加 2 万次、futex 汇合） | 4.1 ms | 2.0 ms | 1.9 ms |
| 一个线程空转 2 亿圈（`cpu 1`） | 288 ms | 292 ms | 301 ms |
| 四个线程各转 2 亿圈（`cpu 4`） | **309 ms** | **1169 ms** | 1175 ms |
| 旁边有一个进程在算时起一个 `/bin/true` | 0.6 ms | 1.3 ms | 1.1 ms |
| 一个睡着的进程（`sleep 1000`）占的，32 个时每个 | 3.5 MB，一条系统线程 | 0.2 MB，没有线程 | 0.2 MB |

**Node 24.22**（同一个 Node 进程里先后两种）：系统调用往返 3.27 → 0.92 µs，`write` 1 字节 1.16 → 1.02 µs，文件 411 → 1503 MiB/s，管道
351 → 879 MiB/s，fork+exit+wait 1.35 → 0.85 ms，shell 里 fork+exec 2.81 → 2.13 ms，管道线 538 → 350 ms，`threads` 6.2 → 3.2 ms，
`cpu 4` 310 → 1153 ms。

这些数字要连着三句话读：

1. **省下来的不是“换线程”的钱，是编解码与 Promise 的钱。** 原型一开始照旧把每个请求编码进通道、让内核解码（这样内核真的一行不用碰），
   那时同线程的系统调用往返和现有模型一样（Node 上 3.0 µs 对 3.3–3.6 µs），管道线反而慢近一倍（0.80–0.85 s 对 0.44–0.52 s）。
   上表的 `uni` 多了两处：
   调用**按引用直接交给内核的处理函数**、不过编解码（`UniSys.direct`，照 `dispatch`/`complete` 的同步那一半写的 40 行）；管道的读写
   **能当场完成就同步返回**（现在是 `async` 函数，有数据也返回 Promise；原型从外面给 `PipeEnd` 补了这条快路，20 行）。前者把往返从
   3 µs 降到 0.5–0.9 µs，后者把 32 万次调用里要挂起的从 32.8 万次降到一千多次。
2. **所以这笔收益有一部分不用 JSPI 也拿得到**：`getppid` 慢是因为 `getids` 回一个十来个字段的对象（2.9 µs），`write` 1 字节只要 1.1 µs；
   给热的调用换成定长的结果（`fstat_fixed` 已经这样做了）在现有模型里就能省。
3. **同线程的每次调用里还有约 0.13 µs 是“必挂起”**（2.1），第 7 节的垫片能去掉它，原型没做。

`cpu 4` 那一行是并行的代价：四个核上 309 ms 的事，一个线程上是四倍。“旁边有进程在算”那一行是时间片的代价：短的交互多等零到一个
时间片。

### 4.4 时间片要多少钱（`uni/slice-cost.mjs`）

把循环头的“读信号字”换成“计数”，再加上运行时每约 0.25 ms 看一次钟、连着跑满 4 ms 让出一个任务。都在同线程方式下量（那里信号字
永远不会被置，前者就是纯粹的检查），Node 24.22，新旧交替各 7 遍取中位数，两边输出相同：

| 负载（toolbox 的程序，单进程） | 读信号字 | 计数 + 时间片 | 差 |
| --- | --: | --: | --: |
| 空循环 2 亿圈（`cpu 1`） | 283 ms | 286 ms | +1.1% |
| `wc`，16 MiB | 66.8 ms | 69.5 ms | +4.2% |
| `grep -c`，16 MiB | 98.5 ms | 104.9 ms | +6.5% |
| `sort`，2 MiB | 1030 ms | 1098 ms | +6.5% |
| `seq 1 2000000 > /dev/null` | 63.5 ms | 72.0 ms | +13.4% |

- 计数的定额不能是常数：一圈可以是一次加法，也可以是一页代码。`growrace.c` 的线程每圈 4096 条语句，定额 65536 圈时 0.35 s 才看
  一次钟，两个线程靠空转交接 80 次，20 秒的时限内跑不完；改成按上次用了多久折半或加倍（目标 0.25 ms）后是 0.44 s（现有模型 0.15 s）。
- **靠空转等另一个线程的程序在这里一定慢**：每次交接至少等对方的一个时间片。上面那 0.44 s 对 0.15 s 就是 80 次交接乘 4 ms。
- 库（`.so`）没改：原型靠文本格式改写，会丢 `dylink.0` 段，库里的循环因此让不出来（正式做在 `prepare-wasm` 里改，没有这个问题）。

### 4.5 原型暴露的事

- **重放撑不住的三种写法**，都是一天之内撞上的：读时钟再循环的（`nanosleep` 每次重跑都重算截止时间，永远睡不完）；接住异常再报告的
  （`dlopen` 把一切异常记成“装载失败”，连“还没答案”的记号也吞了，线程此后带着一个没人收的请求，下一次调用被当成进程已死、悄悄
  退出，进程成了僵尸）；收尾时再调内核的（`dlopen` 的 `finally` 里的 `dl_sync` 撞上通道里还没答的请求）。每一种都能补，但补不完。
- **“为何展开”要跟着线程走**。`shared/unwind.ts` 的原因是模块里的一个变量，每个 Worker 一份正好；同一线程里一条栈抛出到它被接住之间
  隔着微任务，别的栈会改掉它。原型改成每个线程的运行时各记一份，并且在抛出后第一层 JavaScript 里当场记下。
- **内核对线程的推断要逐条重审**。“线程在本地等待里，所以它回来时会经过运行时的某段 JS”这类约定散在各处：动态装载靠它保证别的
  线程装了库之后本线程先同步再用（原型漏了两条返回路径，表现为 `table index is out of bounds`）；内存复用靠通道的状态字判断线程
  是否“安静”；CPU 记账靠它判断线程在不在跑。同线程时线程只在让出点才被看见，这几处的含义都变了。
- **没出问题的**（原先最担心的几样）：fork 的展开与倒带跑在 `promising` 的栈上；信号处理函数里 `siglongjmp` 回到主栈的 `setjmp`；
  C++ 异常穿过挂起点、没人接的异常走到 `std::terminate`；execve；跨库的异常与 255 个库；Worker 池的复用协议原样可用。

## 5. 收益

按分量排。数字出自 4.3（Chromium 158），“原型”指带按引用直调与管道快路的那一版。

1. **不要跨源隔离**。这是别的办法给不了的：页面不发 COOP/COEP、frame 所在的浏览器不认 `Document-Isolation-Policy`（Firefox、Safari）时，
   现在只有精简 box（[lite.md](lite.md)：模拟的 bash、内存文件）。同线程的内核在不隔离的页面上跑的是同一个内核、同一批二进制：
   fork、exec、管道、信号、线程（不并行）、真的文件系统与网络栈。条件是浏览器有 JSPI；没有的仍回退到精简 box。
2. **每个进程、线程的固定开销小一个量级以上**：睡着的进程 3.5 MB 加一条系统线程 → 0.2 MB；线程不再各占一个 Worker（空的也要 2.5 MB、
   起一个 5 ms），一条栈 5 KB、10 µs。对内存紧的环境（移动端、WebKit 按页面算的共享内存额度）是实在的；进程数的上限仍由“一页约
   120 块 Wasm 内存”卡着，这一条不变。
3. **系统调用快 2–5 倍，文件与管道的吞吐 2 倍多**（0.5 µs 对 1.1–2.9 µs；946 对 439 MiB/s；792 对 322 MiB/s）。有一部分与 JSPI 无关（4.3 第 2 条）。
4. **起进程省一成半到一半的时间**，不多：fork+exit+wait 0.98 → 0.50 ms，shell 里 fork+exec 2.38 → 1.81 ms，宿主起进程 1.66 → 1.41 ms。
   Worker 复用之后剩下的时间在实例化、复制内存、装映像上，同线程也一样要做。
5. **系统调用密的管道线没有因为失去并行而变慢**，反而快一倍（469 → 231 ms）：三个进程各自的计算量小，原来的时间多半在一次次往返上。
   计算量大的管道线会反过来。
6. **在这种方式里**，第 1 节表里最后一行的机制都不需要：没有 Worker 池、没有被堆拖住的内存、没有 `waitAsync` 的探测、没有各 Worker 的
   时钟、没有共享内存增长的竞争。它们是这些年大半浏览器差异的来源。但见第 6 节第 7 条。

## 6. 代价与风险

按后果的轻重排。前三条是这条路的定义带来的，改不掉。

1. **没有并行**。栈换不了线程，这是 JSPI 的定义，不是实现的事。`cpu 4` 在四个核上 309 ms，在这里 1169 ms（4.3）。管道的各段、
   `make -j`、ffmpeg 的线程、`git` 的预读线程都只是轮流跑；靠空转互相等的线程每次交接还要多等一个时间片（4.4）。
2. **JavaScript 可执行文件进不来**。盒里的 Node.js 运行时是原生的 JS：它的同步接口（`readFileSync`、`execSync`、原生库里的系统调用）
   只能停在 `Atomics.wait` 里，JS 帧挂不起来。它留在 Worker 里就还要共享内存。所以同线程的 box 里没有 node、npm、Vite。
3. **一条栈在算，别的全停**，内核、定时器、终端回显、别的进程都算在内：
   - 不做系统调用的循环要靠循环头自己计数才让得出来（4.4）。没有检查的二进制（`--no-signal-poll`、没过预处理的第三方 WALI 程序）
     在这里一转起来就没人能停它，连 SIGKILL 都送不到——现在是内核直接结束它的 Worker。这种方式下只能拒绝执行这样的程序。
   - 让出的粒度是“计数用完的间隔 + 4 ms”，其间内核不动：别的进程的系统调用、`box.exec` 的应答、^C 都要等这么久。现在它们互不相干。
   - 程序里的 `memory.atomic.wait` 指令会把整个线程堵死（`dl.test.ts` 专测这条指令的一例就卡死了测试进程）。仓库里的二进制只有
     内存初始化函数里有一条（单线程下不会真等），真碰到就要在预处理时改写成导入。
4. **栈上的 JS 帧**。已知四处：信号处理函数与 Asyncify 倒带（原型用 `promising` 解决了）；动态装载给库的 `signal_poll` 导入是个 JS 闭包
   （库里的循环因此让不出来）；`h5box.call_side`（CPython 调扩展模块用的蹦床，在 JS 里转一道）——它下面任何一次要等的系统调用都会
   `SuspendError`，要改成 Wasm 里的蹦床才行，这是 Python 带原生扩展时的前提；以后每加一处“JS 回调进 Wasm”都得想这件事。
5. **引擎各有上限，而且失败的样子不同**：Chromium 是到了映射数上限渲染进程直接崩（本机 2 万条没事、3 万条崩），Firefox 是一个线程
   约 2000 条后报错，Safari 是每次挂起拷栈。box 默认最多 256 个任务，远在这些之下，但上限必须由内核守住（信号处理函数还要另占一条栈）。
   Safari 那条决定了不阻塞的调用不能走 `Suspending`（第 7 节）。
6. **记账要重做**。CPU 时间现在靠每 10 ms 读各线程通道的状态字（`kernel/acct.ts`）；同线程时定时器只在线程让出时才响，看到的永远是
   “不在跑”：原型里 `limits.c` 的 CPU 时钟一项、`RLIMIT_CPU` 与命令的 `cpuMs` 都因此不对。要改成在换栈处记。
7. **两种方式要一直养着**。现有模型去不掉，适配层、运行时、测试都要顾两头；第 1 节表里最后一行的那些机制一条也删不了。
8. **别放到页面主线程**。同线程指的是内核那个 Worker：主线程上 Chrome 不让同步编译 8 MB 以上的模块（dlopen 是同步编的）、OPFS 的同步
   句柄只在 Worker 里有，一个时间片就是一次长任务。

## 7. 真做的话要改什么

按从大到小排。前三项是不管做成什么样都绕不开的。

1. **适配层改成能在调用处停下的写法**（`runtime/wali/*.ts` 2293 行、214 处内核调用；`runtime/dl.ts` 9 处，`runtime/process.ts` 11 处）。
   原型的“从头重跑、重放”只是为了不动它们而用的权宜之计，一天之内就撞上三种它撑不住的写法（4.5）。正路是同一份源码两种驱动：
   每个适配函数写成生成器（或 async），Worker 里用同步的驱动（`sys.call` 照旧阻塞），同线程里用异步的驱动。要先量生成器给现有模型
   每次系统调用添的开销（估计几十纳秒，对 1–2 µs 的往返应在噪声里，没量）。
2. **导入前面加一层 Wasm 的垫片，不阻塞的调用不挂起**。程序的导入先进一个按签名生成的小 Wasm 函数：它调普通的 JS 导入（适配函数
   的同步驱动），当场有结果就直接返回；JS 一侧说“要等”时，垫片才调唯一的那个 `Suspending` 导入。这样常见路径是 5–6 ns 的普通导入
   而不是 130–155 ns 的必挂起；Safari 上不必每次拷栈；不阻塞的调用下面有 JS 帧也不出错。原型没做这一层（它的每次调用都付了必挂起
   的钱，4.3 的数字因此是保守的）。
3. **循环头的检查改成计数**（`tools/prepare-wasm.mjs` 的 `addSignalPoll` 加一种模式，运行时在 `signal_poll` 里续上）。4.4 的数字说明
   它和现在的读信号字差不多贵，所以可以两种方式共用一份二进制：Worker 里信号改为“计数用完时看通道的信号标志”，送达会从“下一个循环头”
   变成“至多一个计数周期之后”（现在的中位数 0.15–0.7 ms 主要是两次内核往返，量级不变，要实测）。已发布的程序包要重新预处理一遍，
   不用重编。不想动现有二进制的话，就是同线程专用的另一份程序包。同一步里把 `memory.atomic.wait` 指令改写成导入。
4. **内核认两种通道**。`Task.server` 现在就是 `SyscallServer`（7 个方法，内核里 6 个文件碰它）：抽成接口，同线程的实现不用
   `SharedArrayBuffer`、不过编解码（字节数组按引用交接，要定好“谁在什么时候拷”）。调度（时间片、让出）与 CPU 记账放进这一层；
   `exitThread` 里叫醒 `pthread_join` 的 `Atomics.notify` 改经 futex 的队列；任务数按引擎的上限封顶；`growthSeen`、Worker 池在这种
   方式下旁路。
5. **动态装载**：库的 `signal_poll` 导入与 `call_side` 蹦床（上一节第 4 条）。
6. **启动与公共 API**：`api/isolation.ts` 多一种判断（没有共享内存但有 JSPI），`boot()` 多一种 `mode`；这种方式下没有的接口照精简 box 的
   办法报 `EOPNOTSUPP`（JavaScript 可执行文件、显示、GPU、声音）。
7. **测试**：`uni/register.mjs` 说明把现有集成测试原样跑在另一种方式上很便宜（多一道）；浏览器要加“不隔离的页面”这一道，三家都跑。

## 8. 分步与要拍板的

**要拍板的**（都在动手之前）：

1. **不隔离的部署值不值得多养一种运行方式？** 这是全部收益的来源。不值得的话到此为止，只留这份记录。
2. **同线程 box 的边界接受吗？** 没有 Node.js 运行时（它在不隔离的页面上任何办法都跑不了）、显示、GPU、声音；线程与管道不并行；
   CPU 密的活儿慢到单核的速度并且拖慢终端响应。它替的是精简 box，不是完整的 box。
3. **循环头检查改成计数、两种方式共用一份二进制**，还是同线程另备一份程序包？前者要重新预处理并重发已发布的程序包，并改变
   Worker 里信号送达的时机；后者多一份下载与一条构建线。
4. **适配层改写的预算**：现有模型的系统调用往返不许慢多少（建议 3% 以内，超了就不合）。

**分步**（每步都能单独验收，前两步不改变任何现有行为）：

| 步 | 做什么 | 验收 |
| --- | --- | --- |
| 0 | 工作站补量（第 9 节）：Firefox、WebKit 上的 E1/E3，不隔离页面上的共享内存，真程序（BusyBox、bash、git、Python）在原型上 | 三家的表；Safari 的挂起随栈深的曲线；有没有哪家过不去 |
| 1 | `prepare-wasm` 的计数模式与 wait 指令改写；Worker 里的运行时认它 | 现有回归全绿；4.4 的负载在三家各量一遍；信号延迟不变 |
| 2 | 适配层改成两种驱动（只接同步的那种） | 现有回归全绿；`bench` 的系统调用往返不慢过预算 |
| 3 | 内核的第二种通道、调度与记账、垫片；Node 宿主上先通 | 集成测试在同线程方式下跑：除 JavaScript 可执行文件与线程并行的断言外全过 |
| 4 | 浏览器：`boot()` 的第三种方式、不隔离的页面、frame 不隔离时 | e2e 新增一道，三家；精简 box 的回退条件改为“没有 JSPI” |
| 5 | 动态装载的两处、Python 带原生扩展 | `dl`、`cxx` 两组全过；NumPy 在不隔离的页面上跑通 |

## 9. 没查实与待实测

- **Firefox、WebKit 一个数都没有**。E1、E2、E3 的脚本都认 `--browser firefox|webkit`，在工作站的 Playwright 镜像里各跑一遍。
  最要紧的三个数：JavaScriptCore 里挂起一次随栈深怎么涨（`micro-bench` 的 `suspendAtDepthUs`）；Firefox 到 2 GiB 上限时是不是干净地报错、
  报在哪一步；两家的“必挂起”各多少钱。真的 Safari 与 iOS 另说（WebKit 的 Linux 构建平台层不同）。
- **不隔离的页面上建共享的 `WebAssembly.Memory`**：Chromium 实测可以（2.3）；Firefox、WebKit 只读了源码与规范。
- **真程序**。本机没有 `demo/apps`：BusyBox、bash、git、Python、SQLite 都没在原型上跑过，集成测试里要它们的 117 组两边都跳过了。
  4.2 的通过率只说明内核自带的测试程序与 toolbox。
- **垫片与生成器**都是设计，没有实现：“不阻塞的调用 5–6 ns”是 E1 里普通导入的数字，不是垫片的；生成器给现有模型添多少没量。
- **计数对现有模型的影响**（信号延迟、解释器的分派循环）只在同线程方式下、只用 toolbox 与一个空循环量过；architecture.md 里读信号字
  那一版量过的 Lua、bash、`sha256sum`、`gzip` 都没复测。
- Chromium 的栈数上限是本机 `vm.max_map_count` 65530 时的；别的系统上的界在哪没量。Chrome Android 没测。
- 长时间运行（挂着的栈被回收、池子里的栈何时归还）没看。frame 方式没试。
- 核心栈切换提案何时可用没有任何一家给过时间。

## 来源

查看日期都是 2026-11-28/29。标“实测”的出自第 2、4 节的脚本；标“源码”的是读源码得出、没有运行验证。

1. WebAssembly proposals 的阶段表（JSPI 第 5 阶段、stack switching 第 3 阶段、shared-everything threads 第 1 阶段）：
   https://github.com/WebAssembly/proposals/blob/main/README.md
2. JSPI 的规范文本（`PromiseResolve`、`SuspendError`）与概述：
   https://github.com/WebAssembly/js-promise-integration/blob/main/document/js-api/index.bs 、
   https://github.com/WebAssembly/js-promise-integration/blob/main/proposals/js-promise-integration/Overview.md
3. 浏览器版本：MDN browser-compat-data `webassembly/jspi.json`（Chrome 137、Firefox 153、Safari 27）；Firefox 153 与 Safari 27 的发布说明；
   Node.js 24.20、25.0 的更新日志；Interop 2026。
4. V8（源码）：`src/flags/flag-definitions.h`（`wasm_stack_switching_stack_size`）、`src/wasm/stacks.cc`（保护页、分配失败即
   `FatalProcessOutOfMemory`）、`src/flags/feature-flags.h`（`growable_stacks`、`wasmfx` 是实验特性）。
5. Firefox（源码，release 分支 161）：`modules/libpref/init/StaticPrefList.yaml` 的 `javascript.options.wasm_cont_stack_size`（1 MiB）、
   `wasm_cont_stack_max_vmem`（2 GiB）、`wasm_js_promise_integration`（true）、`wasm_stack_switching`（false）。
6. WebKit（源码）：`Source/JavaScriptCore/runtime/EvacuatedStack.cpp`（把栈帧拷到堆上、恢复时拷回）。
7. 栈切换提案的说明（续延只能用一次）：https://github.com/WebAssembly/stack-switching/blob/main/proposals/stack-switching/Explainer.md
8. HTML 规范（不隔离时删掉 `SharedArrayBuffer` 全局、仍能经 `WebAssembly.Memory` 拿到构造函数、postMessage 抛 `DataCloneError`）；
   threads 提案（原子指令可用于不共享的内存，`wait` 陷入）。
9. 先例：BrowserPod 的说明（每个进程或线程一个 Worker；提到将来可用 Promise Integration 在一个 Worker 上复用多个线程）
   https://github.com/leaningtech/labs （`sites/labs/src/content/blog/browserpod-deep-dive.mdx`）；Kandelo（与本项目同形的内核，设计表里把
   JSPI 的路记为“不覆盖 fork 的续延”）https://github.com/Automattic/kandelo ；Emscripten 的 pthreads 与 Asyncify 文档（线程即 Worker；
   `-sJSPI` 自 6.0.8 不再是实验特性；fiber 仍只有 Asyncify）；Pyodide 的 JSPI 两篇（JS 帧、线性内存里的栈）；CheerpJ（Java 线程在
   一个浏览器线程上轮流）。
10. 本仓库：[architecture.md](architecture.md)（通道、信号、浏览器差异）、[process-start.md](process-start.md)（Worker 复用前后的数字）、
    [gui.md](gui.md)（三家的 JSPI 单次挂起、Asyncify 的代价）、[lite.md](lite.md)、[limits.md](limits.md)。
