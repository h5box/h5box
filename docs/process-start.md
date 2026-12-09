# 进程启动与 Worker 复用

agent 把 box 当执行沙箱：一条接一条的短命令，每条是 bash 加一两个程序，脚本和管道连着 fork。这里量一个进程从
fork/spawn 到第一条用户指令的各段，说明 Worker 复用的设计（`src/kernel/workerpool.ts`），以及它前后的数字。

## 结论

- **连着起进程快了 2–14 倍**：Worker 在进程退出后回到池子，下一个进程直接用；复用的 Worker 里实例化也快了一个量级
  （同一个 isolate 里第二次实例化同一个模块：fork 的 3 ms → 0.25 ms）。命令清单整体（494 条）box 一侧合计 72.3 s → 35.5 s。
- **agent 隔几秒发一条的短命令也快了 2–6 倍**：用过的 Worker 留着，它里面运行时的 JS 已经被引擎优化过；换成新 Worker，系统
  调用多的命令要慢 4 倍（`grep -rn … | wc -l`：热的 31 ms，新的 124–134 ms）。所以池子安静 30 s 才回收用过的 Worker。
- **Node 宿主收益最大**（以前每个新进程等 Worker 加载 30–40 ms）；**浏览器里本来就不怎么等**（Chromium 新建 Worker
  10–15 ms，连着 fork 时池子刚好来得及），收益来自实例化变快、不再建 Worker：Chromium 快 1.3–4 倍。
- **内存池的清零挪到了空闲时间**（`mempool.ts`）：fork 的子进程拿内存不再清零（随后被父进程写过的部分覆盖，余下的旧内容清掉），
  exec/spawn 的清零在内存放回池子之后一片一片地做；只清写过的区间、fork 只复制在用的区间（`Mm.writtenRanges`、
  `Mm.liveRanges`）。Node 上 bash 里 `/bin/true` ×200
  1044 → 701 ms，内核 `fork` 2.23 → 1.10 ms、`execve` 1.27 → 0.58 ms，见“内存池的清零”。
- **盒里 Node.js 的新线程、新进程**：Node 宿主上运行时的程序与内置模块从宿主进程留的 V8 代码编译，一个线程墙上
  88 → 46 ms、CPU 159 → 117 ms，`node -e 0` 83 → 46 ms；浏览器的 Worker 没有代码缓存可用，不变。见“盒里 Node.js 的新线程与新进程”。

| 负载（墙上 ms，3 次中位数） | Node 前 | Node 后 | Chromium 页面 前 | 后 | Chromium frame 前 | 后 |
|---|--:|--:|--:|--:|--:|--:|
| 宿主连着起 `/bin/true` ×50 | 2196 | 152 | 492 | 123 | 464 | 147 |
| 宿主起 `/bin/true` ×10，每次前空闲 250 ms | 93 | 39 | 83 | 35 | 89 | 36 |
| bash 里 `/bin/true` ×200 | 9721 | 1014 | 2748 | 1065 | 2580 | 1081 |
| 一个五段管道（空闲之后） | 321 | 39 | 80 | 30 | 66 | 38 |
| 五段管道连着 ×20 | 4628 | 508 | 1365 | 459 | 1218 | 404 |
| `git status --short` ×30（400 个文件） | 1837 | 397 | 869 | 412 | 781 | 366 |
| Python 连着 fork+waitpid ×20 | 1064 | 254 | 403 | 245 | 382 | 258 |
| Python fork ×20，每次前睡 0.2 s（不含睡眠） | 427 | 262 | 352 | 262 | 340 | 283 |
| 命令清单整体（`npm run test:compat`，494 条，box 一侧合计） | 72 275 | 35 536 | — | — | — | — |

**对齐工作分支 7b151f8 之后**（fetch 网络、readdir 修复等合入后；Chromium 页面模式，墙上 ms；基线 = 7b151f8，保守 =
`workerReuse: { shareHeld: false, pinned: 2 }`）：

| 负载 | 基线 | 默认 | 保守 |
|---|--:|--:|--:|
| 宿主连着起 `/bin/true` ×50 | 478 | 112 | — |
| bash 里 `/bin/true` ×200 | 2659 | 1056 | — |
| 五段管道连着 ×20 | 1239 | 412 | — |
| `git status --short` ×30 | 769 | 376 | — |
| Python 连着 fork ×20 | 343 | 219 | — |
| fetch 网络下连着 50 次 `curl https`（每个连接 tlsproxy fork 一次），隔 1 s | 2629 | 1814 | 2431 |
| `npm run -s hello`（`echo`），隔 1 s | 281 | 280 | 300 |
| `npm test`（`node -e`），隔 1 s | 395 | 404 | 382 |
| `git status --short`（100 个文件），隔 1 s | 21.9 | 12.9 | 15.1 |
| `git log --oneline -5`，隔 1 s | 19.0 | 11.2 | 10.8 |
| `git diff --stat HEAD~1`，隔 1 s | 18.0 | 12.6 | 12.7 |
| `git add -A && git commit && git reset --soft`，隔 1 s | 86.9 | 47.3 | 78.0 |
| `git grep -n … \| wc -l`，隔 1 s | 76.0 | 35.6 | 64.2 |

npm 脚本不变：时间花在 Node 运行时（JavaScript 可执行文件，它的 Worker 不复用）自己的启动上。保守模式下内存池复用的少，新进程
多半拿新内存、Worker 也因被拖住的内存超过 2 块而常被换掉，收益约剩一半到三分之二。

**agent 式的单条命令**（Node，宿主 `bash -c '<命令>'`，每条前空闲 0.25 / 1.5 / 4 s，7 次中位数，ms）：

| 命令 | 前：0.25 s | 1.5 s | 4 s | 后：0.25 s | 1.5 s | 4 s |
|---|--:|--:|--:|--:|--:|--:|
| `cat README.md` | 19.2 | 18.9 | 17.1 | 10.4 | 7.9 | 9.9 |
| `ls -la \| head -5` | 116.1 | 118.6 | 119.8 | 19.1 | 18.2 | 20.5 |
| `git status --short` | 29.9 | 29.1 | 36.4 | 14.6 | 13.2 | 13.2 |
| `grep -rn 'def ' . \| wc -l` | 130.4 | 142.0 | 146.5 | 34.9 | 31.5 | 33.3 |

改动前管道慢，是因为一条命令要 3 个 Worker 而池子只有 2 个，第三个要现建（Node 当时 76–78 ms 才能处理消息，见“Node 宿主的新 Worker”），且新 Worker 里运行时的代码还没优化。
同一组在“安静 1 s 就把用过的 Worker 换成新的”的版本上：`ls -la | head -5` 61–66 ms，`grep -rn | wc -l` 124–134 ms——
只省了建 Worker，没有省 JIT 预热，所以定了 30 s。

## 怎么量

- Node：`node tests/compat/procstart.mjs [--only <正则>] [--reps N] [--out <文件>]`。两个 box（`tests/compat/lib.mjs` 的
  `bootBox`）：统计关的量墙上时间，统计开的（`KernelOptions.stats`）给各段。每个负载先预热一遍，再量 3 遍取中位数，每遍前
  空闲 250 ms。4 核 15 GB 的云端容器，Node 22。
- Chromium：`npm run build && node tests/e2e/procstart-bench.mjs [--stats]`，Playwright 的 Chromium，同一组负载，页面模式和
  frame 模式各一个 box，墙上时间在页面上量；还量“新建进程 Worker 到它处理完第一条消息”。`--stats` 的各段要一个临时构建：
  内核 Worker 对主机名 `h5stats` 打开统计，`KernelService` 加一个返回快照的方法（启动选项没有这个开关，没有提交）。表里的
  墙上时间来自不带统计的构建。临时改动：

  ```ts
  // src/kernel/worker.web.ts，new Kernel({ … }) 里
  stats: msg.hostname === 'h5stats',
  // src/kernel/service.ts，KernelService 里
  kstats(reset: boolean): unknown {
    const s = this.kernel.stats?.snapshot() ?? null;
    if (reset) this.kernel.stats?.reset();
    return s;
  }
  ```
- 命令清单：`npm run test:compat` 的结果文件里 box 一侧各条 `ms` 之和（夹具重置不计）。前后两次逐条的分类只有一条不同
  （`process/ps-grep` 从“输出不同”变成“一致”：ps 的输出里有没有 grep 自己，看时机）。
- 单条命令隔一会儿再发：一个临时脚本（`bootBox` 起一个 box，`box.exec` 四条命令各 7 次，每次前 `setTimeout` 空闲），没有提交。
- 池子的状态：`KernelService.workerPool()`（空闲、就绪、在外、目标、建了、复用、结束、被堆拖住的内存）。

## 一个新进程花在哪

各段是每次的平均（ms）。“等”是内核发出启动消息到 Worker 开始处理它；“实例化”是 `new WebAssembly.Instance`；“复制”是
fork 的子进程等父进程的内存；“到首个调用”是发出启动消息到新映像的第一次系统调用。

**bash 循环里 fork+exec `/bin/true`**（每轮一次 fork、一次 exec）：

| 段 | Node 前 | Node 后 | Chromium 前 | Chromium 后 |
|---|--:|--:|--:|--:|
| fork：等 Worker | 33.9 | 0.32 | 1.08 | 0.31 |
| fork：实例化 bash | 3.04 | 0.26 | 2.82 | 0.25 |
| fork：等父进程内存 | 2.15 | 0.51 | 1.32 | 0.57 |
| fork：到首个调用 | 39.8 | 1.18 | 5.99 | 1.18 |
| 内核 `fork` 调用（含以上和取内存） | 39.9 | 2.31 | 6.53 | 2.57 |
| 内核 `execve`（找文件、取已编译的模块、取内存） | 1.63 | 1.32 | 2.22 | 1.95 |
| exec：等 + 实例化 BusyBox | 0.6 + 0.63 | 0.35 + 0.33 | 0.49 + 0.50 | 0.36 + 0.33 |
| exec：到首个调用 | 1.44 | 0.78 | 1.26 | 0.75 |

**宿主起一个进程**（连着起 / 空闲 250 ms 之后）：

| 段 | Node 前 | Node 后 | Chromium 前 | Chromium 后 |
|---|--:|--:|--:|--:|
| 等 Worker（连着） | 37.5 | 0.46 | 3.02 | 0.35 |
| 实例化（连着） | 3.44 | 0.47 | 3.22 | 0.33 |
| 到首个调用（连着） | 41.6 | 1.09 | 6.96 | 0.74 |
| 等 Worker（空闲后） | 2.33 | 0.71 | 1.08 | 0.47 |
| 实例化（空闲后） | 3.05 | 0.83 | 3.10 | 0.47 |

- 新建进程 Worker 到能处理消息：Node 现在 40–42 ms（以前 76–78 ms，见下一节），Chromium 9–18 ms（打包好的脚本）。
- Python 的 fork 实例化 5.3–5.6 ms → 2.0–2.4 ms，exec 的实例化 2.5–2.8 ms 没有变（Python 只 exec 一次，在新 Worker 里）。
- 参数与环境：随启动消息结构化克隆，连同模块描述（几百个导入的名字与签名），没有单独量；“等”里包含它，复用后整段 0.3 ms。

## Node 宿主的新 Worker

一个进程 Worker 要跑的 23 个模块（`src/runtime/worker.node.ts` 与它导入的），宿主在本进程里擦除一次类型（Node 自带的
`stripTypeScriptTypes`），每个新 Worker 先跑一小段 JS：用 `registerHooks` 的 load 钩子把这些现成的 JS 交给自己的模块加载器，
再导入入口（`src/node/platform.ts`）。不在其中的 `.ts` 模块是错误，不会悄悄回到 Worker 自己擦除，所以只有这一条加载路径；
宿主从入口顺着相对路径的 `import`（静态与动态）找模块。以前每个 Worker 在自己的 isolate 里启动 Node 的类型擦除器再逐个擦除，
这占了新 Worker 的大半；模块多少几乎不要紧（同样 23 个模块，预先擦除成 `.js` 文件 44 ms，打包成一个文件 36 ms）。擦除器在
Node 22 上警告一次“实验性”，宿主擦除时拦下这一条 `ExperimentalWarning`。

量法：`node tests/compat/procstart.mjs --only new-worker`：平台的 `createProcessWorker()` 到 Worker 的第一条消息（“就绪”），
依次 10 个、各隔 50 ms 取中位数，再同时 10 个；CPU 是本进程所有线程的，按个数平均；有负载是旁边 4 个占满一个核的进程。
4 核 16 GB 的云端容器，Node 22.23，11-27。以前写的“Node 30–40 ms”是 Worker 的 `online` 事件（开始跑 JS，约 27–34 ms），
离能处理消息还差加载模块；不带 box 的进程里单起一个更贵（改前 99–123 ms、CPU 223–276 ms：擦除器的 Wasm 没有别的 isolate
留着，每次重编；改后 41–51 ms、CPU 44–54 ms）。

| 负载 | 改前 | 改后 |
|---|--:|--:|
| 一个新 Worker：墙上 / CPU（ms） | 76–78 / 97–98 | 40–42 / 42–46 |
| 同时 10 个：墙上 / 每个的 CPU（ms） | 287–292 / 105–106 | 149–155 / 50–53 |
| 有负载：一个 / 同时 10 个（墙上 ms） | 162 / 389 | 69 / 192 |
| 宿主进程里第一个（含擦除 23 个模块，墙上 ms） | — | 80 |
| JS 程序起 20 个线程（`node-threads-20`） | 1111 | 952 |
| `node -e 0` ×10（`node-10`） | 899 | 919 |
| 50 个线程的 BroadcastChannel 一例（[testing.md](testing.md)）：墙上 / CPU（s） | 2.85–3.03 / 10.7–11.6 | 2.26–2.32 / 8.5–8.7 |
| 同一例只给 1 个核（`taskset`，s） | 9.7–10.5 | 6.8–8.4 |
| 宿主连着起 `/bin/true` ×50 / ×10 隔 250 ms | 96.8 / 26.4 | 100.1 / 26.7 |
| bash 里 `/bin/true` ×200 | 945 | 939 |
| 一个五段管道 / 连着 ×20 | 39.0 / 406 | 29.5 / 439 |
| CLI 一条命令（`h5box --add busybox.wasm busybox echo hi`，7 次中位数，墙上 / CPU） | 421 / 845 | 406 / 806 |

后几行（`procstart.mjs` 的 Node 行，同一台机器，git 与 Python 两行这里没有程序）都复用 Worker，不建新的，所以不变；
`node -e 0` 也不变：要换的 Worker 在后台建，时间花在 box 里 Node 运行时自己的启动上。JS 程序的一个新线程现在约 170 ms CPU，
其中 Worker 约 45 ms，余下是 Node 运行时在新线程里启动（见下一节“盒里 Node.js 的新线程与新进程”）。CLI 一条命令只用一个 Worker，
省下的被擦除模块抵掉。

几种做法（原型，同一个 Worker 入口；不带 box 的进程里依次起一个，墙上 / CPU ms）：

| 做法 | 一个新 Worker | 发布包与源码检出 | 从源码跑测试 | 维护 |
|---|--:|---|---|---|
| 原样：每个 Worker 擦除 TS | 99–123 / 223–276 | 照常 | 照常 | — |
| 甲：打包成一个 JS 文件（esbuild） | 36–38 / 38–40 | Node 宿主按 TS 源码用、esbuild 只是开发依赖：要么把产物提交进仓库（改了运行时就要重打，不然跑旧的），要么用前多一步构建 | 要先构建 | 一个产物和它的同步检查 |
| 乙：编译缓存（`NODE_COMPILE_CACHE`） | 95 / 213 | 照常，缓存目录要可写 | 照常 | 低，但 Node 22 不缓存类型擦除，几乎不省 |
| 擦除后写到临时目录，Worker 从那里加载 | 44 / 48 | 要可写的临时目录，多个进程同时写、清理；栈里的路径成了临时目录 | 照常 | 比下一行多 |
| **宿主擦除一次，Worker 经 load 钩子取（选了这个）** | 41–44 / 44–47 | 照常：Node 自带的擦除器，不加依赖、不写盘，栈里还是源码的路径与行列 | 照常 | 约 40 行；新模块跟着 `import` 自动带上 |

## 盒里 Node.js 的新线程与新进程

盒里的 JS 程序（`/usr/bin/node`，即 `node.jsexe`）的每个进程、每个线程都在自己的 Worker 里从头启动 Node.js 运行时，跑过它的
Worker 不回池子（[architecture.md](architecture.md)“启动与代码缓存”）。4 核云端容器，Node 22.23，本机无头 Chromium 158，11-27；
本机的构建没有原生库。

**花在哪**（一个新线程，中位数 ms；运行时里各段是临时插桩量的）：

| | Node 宿主 | Chromium |
|---|--:|--:|
| 墙上 / CPU | 约 95 / 170 | 约 90 / 130 |
| 运行时里合计 | 63 | 56 |
| 解析程序（`new Function`，524 K 字符） | 15 | 14 |
| 跑程序的顶层 | 7 | 6 |
| 扫数据段 | 0.5 | 0.5 |
| 编译启动时的 86 个内置模块（780 K 字符） | 22.5 | 18.4 |
| 跑 Node 的 bootstrap（含约 8 ms GC） | 约 19 | 约 17 |
| 线程自己的设置 | 约 10 | 约 7 |
| 运行时之外 | 建 Worker 约 40 CPU，V8 后台线程约 40 | 空 Worker 约 20 CPU；GC、结束、复制 5 MB 源码、内核一侧约 55 |

- 启动时加载的内置模块与真 Node 的 worker 差不多（86 对 91），没有多余的可删，要少加载得改 lib/；扫数据段只 0.5 ms，线程之间共用
  模块表省不下什么。
- 真实构建的原生库原先是程序里 3.03 M 字符的 base64 字面量，每个线程、进程都解析它、再扫过去：运行时里多 10–14 ms，Chromium
  里每个线程多 30–50 ms CPU（工作站上的“约 170 ms”含这一块）。

**几种做法**（原型；省下的是一个线程在运行时里的时间）：

| 做法 | 省多少 | 结果 |
|---|---|---|
| 甲：原生库挪进数据段（最后一条 `h5box:native`） | Node 宿主 73 → 64 ms，Chromium 71 → 57 ms（以同样大小的随机字节量） | 做了，两种宿主都受益 |
| 乙：Node 宿主用 V8 的代码缓存（`vm.Script` 的 `cachedData`） | 63 → 34 ms | 做了，只 Node 宿主 |
| 丙：浏览器的代码缓存 | Chromium 不给 Worker 的脚本缓存代码：Worker 自己的脚本、同一 HTTP 或 blob URL 的 `importScripts`、模块 Worker，8 次都是 18–30 ms，持久的用户目录也一样（同一脚本在页面里重载后约 0.1 ms） | 做不了 |
| 丁：拆开程序，绑定第一次用到时才编译 | Node 宿主一个线程约 2.7 ms；Chromium 每个进程或线程约 40 ms | 做了，见下面“丁的改前改后” |
| 戊：预先备一个空闲的 Worker | 藏 Node 宿主约 40 ms 延迟，不省 CPU | 不做：要改 Worker 池的规则 |

乙的做法见 architecture.md“启动与代码缓存”：编译只经启动上下文的 `compile` 一条路，浏览器里是引擎的 `Function`，Node 宿主上是
`vm.Script`；宿主进程至多留 16 MiB（`CODE_CACHE_MAX_BYTES`），一个构建至多一条程序加 431 条内置模块：`node -e 0` 之后
约 1.36 MB，跑一个脚本文件再加约 0.11 MB，起一个线程再加约 0.16 MB，加载过全部公共模块约 2.66 MB（集成测试 `nodejs-codecache`
核对盒里程序自己的代码不进来、全部内置模块不到 4 MiB）。

**改前改后**（改前 = 82fea84，本机与 d11e4de 一样：没有原生库，甲在这里不起作用；每例先跑一次不计，再取中位数（最小–最大），
墙上 / CPU ms；Node 宿主的 CPU 是宿主进程所有线程的，Chromium 的是浏览器所有进程的，演示页 `?node=1`）。前四行在
`procstart.mjs` 里是 `node-10`、`node-threads-10`、`node-threads-20`、`node-broadcast-50`（只量墙上）：

| 负载 | Node 宿主 改前 | 改后 | Chromium 改前 | 改后 |
|---|--:|--:|--:|--:|
| `node -e 0`（7 次） | 83 (68–102) / 148 | 46 (41–49) / 109 | 85 (66–97) / 120 | 81 (61–96) / 130 |
| 依次起 10 个线程（5 次） | 965 (913–1033) / 1742 | 506 (492–544) / 1279 | 1043 (914–1073) / 1460 | 945 (895–982) / 1380 |
| 同时起 20 个线程（5 次） | 928 (893–957) / 3339 | 729 (696–791) / 2600 | 851 (792–927) / 2930 | 776 (751–842) / 2650 |
| BroadcastChannel，50 个线程（3 次） | 2358 (2302–2378) / 8694 | 1907 (1654–2347) / 7005 | 1986 (1808–2210) / 7230 | 1821 (1792–1824) / 6540 |
| 新的宿主进程里第一个 / 第二个 `node -e 0`（5 个进程，墙上） | 82–124 / 83–100 | 93–116 / 33–46 | — | — |
| 集成一道（`npm run test:integration`，单独跑，墙上 s） | 498 | 497 | — | — |

- Node 宿主上一个线程（依次 10 个那一例减去进程本身，÷ 10）墙上 88 → 46 ms、CPU 159 → 117 ms；`node -e 0` 墙上 83 → 46 ms。
  宿主进程里第一个 node 要把编译结果交给宿主，多约 15 ms；之后的进程、线程都从缓存编译。
- 集成一道几乎不变：每个测试文件是一个新的宿主进程，缓存从空开始；与 Node.js 相关的 38 组合计 70.2 → 66.0 s，其余
  的时间不花在起 node 上（Next.js、Vite 那几组的时间在安装与构建里）。
- Chromium 的数在波动之内：浏览器这一侧仍是引擎的 `Function`，改动只有甲，而本机的构建没有原生库。
- 剩下的大头：Node 宿主上一个线程仍约 117 ms CPU，其中建 Worker 约 40、V8 的后台线程约 40、运行时里约 34（bootstrap 约 19，
  含约 8 ms GC）；浏览器里每个 Worker 仍从头编译（运行时里约 56 ms，Chromium 不给 Worker 缓存代码）。丁已做（下面）；再往下
  要让线程少跑 Node 的 bootstrap，得改 lib/ 的启动。

**丁的改前改后**（改前 = 0f5efd8，改后 = 分支 node-lazy-bindings，合入 23ce943；两边都带原生库，同一台 4 核云端容器，宿主 Node 22.23，11-27）。

拆法：启动用不到的 9 个绑定模块（cares、crypto、http2、http_parser、sqlite、tls、udp、wasi、zlib）列在
`src/nodejs/lazy.ts` 的 `LAZY_MODULES` 表里；`tools/nodejs/build.mjs` 先单独打程序，记下它含的文件，再把表里的模块
连同只有它们用的代码（pako、@noble、Mbed TLS 的封装、原生库的加载器等）分块打成 CommonJS 模块，放进数据段最前
（`h5box:module/<名>`）；它们用到的程序自己的模块由构建交给它们（每个线程一份实例，与改前相同）。绑定第一次被要时，模块
经启动上下文的同一个 `compile` 编译，文件名 `h5box:node/<名>`（与程序一样算运行时自己的帧）。程序直接引了表里的模块，或者
交出模块后程序含的文件变了，构建就报错；集成测试 `nodejs-workers` 核对进程和线程启动时一个也不加载。模块求值时读启动时
全局的（@noble/hashes 取宿主的 Web Crypto）列在 `START_MODULES`，仍随程序求值。

- 程序 529 K → 198 K 字符；按需的模块合计 363 K（其中共享块 166 K），用到哪个才编译哪个和它要的块。
- Node 宿主有代码缓存，编译本来就省：程序从缓存编译 2.3 → 1.7 ms，缓存 273 → 225 KB；省下的主要是不跑那些模块的顶层。
  主脚本同步用到的按需模块在交回编译结果之前编译，照样进缓存（用 crypto 与 zlib 的那一行不变慢）。
- 浏览器每个 Worker 从头编译：引擎冷编译程序（新 isolate 里 `new Function`，25 次中位数）21.1 → 9.3 ms，加上顶层约 2 ms，
  估计一个线程约省 13 ms；真 Chromium 的数在下面。

分段（`procstart.mjs` 的统计，3 轮交替、每轮 5 次的平均，ms）：

| | 改前 | 改后 |
|---|--:|--:|
| 新进程从 exec 到第一个系统调用（`node-10`） | 24.5 (23.9–25.7) | 22.6 (22.4–23.4) |
| 依次起的线程到第一个系统调用（`node-threads-10`） | 27.5 (26.9–28.0) | 24.8 (23.6–25.3) |

整段（`node -e` 跑负载，宿主进程所有线程的 CPU；3 轮交替，每轮先跑一次不计再取中位数，表里是三轮中位数的中位数（最小–最大），
墙上 / CPU ms）：

| 负载 | Node 宿主 改前 | 改后 |
|---|--:|--:|
| `node -e 0`（每轮 9 次） | 79 (68–81) / 199 | 73 (64–75) / 191 |
| 依次起 10 个线程（7 次） | 748 (748–779) / 1835 | 716 (705–786) / 1824 |
| 同时起 20 个线程（7 次） | 921 (903–961) / 3357 | 911 (875–1034) / 3347 |
| BroadcastChannel，50 个线程（5 次） | 2291 (2264–2375) / 8595 | 2272 (2226–2364) / 8570 |
| `node -e` 用 crypto 与 zlib（9 次） | 90 (88–100) / 205 | 87 (83–88) / 193 |

- Node 宿主上一个线程省约 2.7 ms，进程约 2 ms，整段的数在波动之内。

真 Chromium（本机无头 Chromium 153.0.8010.12；一次性的脚本在演示页上启动盒子，经 `box.exec` 跑下列负载；改前改后两份镜像交替跑 4 轮、每轮 5 次；
中位数（最小–最大），墙上 / CPU ms，CPU 是浏览器所有进程的）：

| 负载 | 改前 | 改后 |
|---|--:|--:|
| `node -e 0` | 144 (119–186) / 190 | 101 (87–183) / 160 |
| `node -e 0` 连跑 10 次 | 1378 (1215–1596) / 1890 | 970 (882–1448) / 1400 |
| 依次起 10 个线程 | 1478 (1311–1642) / 1970 | 1071 (938–1237) / 1530 |
| 同时起 20 个线程 | 1348 (1194–1486) / 4440 | 948 (846–1028) / 3170 |
| BroadcastChannel，50 个线程（n=12） | 3172 (2866–3459) / 11260 | 2330 (2008–2461) / 8190 |
| 用到 crypto 与 zlib | 167 (135–221) / 230 | 136 (106–184) / 210 |

- Chromium 里每个 Node 进程或线程省约 40 ms（原来按引擎冷编译估的是 13 ms），远超任务书定的合入条件（两种宿主每个线程都
  省不到 3 ms 才不合），已合入。

## posix_spawn：不经 fork 起子进程（12-05）

wali-musl 的 `posix_spawn`（`system()`、`popen()`、Rust 的 `Command` 都经它）自镜像 sc3 起是一次内核调用
（`wali.SYS_h5box_spawn`，[architecture.md](architecture.md)“posix_spawn”）：不拷贝父进程的内存，只经它起子进程的程序也不再过
Asyncify。同一个 C 程序先写脏内存、再起 200 次 `/bin/true`，每次的毫秒数（工作站，两种起法交替各 5 轮取中位数；posix_spawn 一栏是
不导入 fork、不过 Asyncify 的编法；`coreutils` 的 `true` 是 2.35 MB 的多合一程序，`toolbox` 的是 56 KB）：

| 宿主 | `/bin/true` | 父进程写脏 | fork+exec | posix_spawn |
| --- | --- | ---: | ---: | ---: |
| Node | coreutils | 1 MB | 9.59 | 9.27 |
| Node | coreutils | 100 MB | 41.7 | 10.2 |
| Node | toolbox | 1 MB | 1.79 | 1.21 |
| Node | toolbox | 100 MB | 36.0 | 1.02 |
| Chromium 153 | coreutils | 1 MB | 4.21 | 2.48 |
| Chromium 153 | coreutils | 100 MB | 22.5 | 1.42 |
| Chromium 153 | toolbox | 1 MB | 1.74 | 1.19 |
| Chromium 153 | toolbox | 100 MB | 22.7 | 0.61 |

- posix_spawn 的用时与父进程写过多少内存无关；fork 每次整块拷贝父进程的线性内存（写脏 100 MB 时约 101 MB）。
- 程序本身不过 Asyncify 的好处在大程序的非叶调用上：`rg -P` 快 25–30%，`fd -x`（每个文件起一个子进程）快 37–43%，Node 与
  Chromium 都量过；字面量的 `rg` 持平（热路径在叶函数里）。体积与预处理耗时见 [third-party-programs.md](third-party-programs.md)
  “候选包 `apps-sc3a-spawn.tgz`”。dist 因此多约 3.6 KB。
- 盒里 Node 的 `child_process` 走的仍是原来的 `spawn`（230），字节与行为不变（Node 宿主上 2 万次
  找不到程序的 spawn 调用，每次的中位数 4.16 → 4.32 µs、最小值 4.06 → 3.98 µs）。

## 设计

### 线程怎样把 Worker 交回来

进程死亡时内核把它各线程通道的状态字换成 DEAD（`SyscallServer.kill()`，原有）。线程只在系统调用返回或本地等待（futex、
sleep）结束时用 CAS 回到 IDLE 才会重入用户代码，CAS 失败就停住（`park()`）。复用加了一个状态值 `ST_RELEASED = 5`（同一个字，
没有新的头部字，没有新的 kcall）：

1. 内核决定留下这个 Worker 时调 `SyscallServer.release()`：状态字换成 RELEASED 并叫醒，再置 `CH_SIGNAL` 并叫醒。
2. 停着的线程在 `park()`（`src/shared/channel.ts` 的 `SyscallClient.park`）里看到 RELEASED，抛 `ThreadReleased`。等回应的
   （`call()`：自旋时状态一不是 REQUEST 就停，睡下后醒来不是 RESPONSE 就进 `park()`）、sleep（等在 `CH_SIGNAL` 上）当场醒；
   futex 等待每 10 ms 一片、每片前看 `CH_SIGNAL`，所以最多 10 ms 后返回 `EINTR`，经 `finally` 里的 `leaveWait()` 走到 `park()`。
   按状态字采样的代码（资源上限那条线的 CPU 时间）应把 RELEASED 与 DEAD 一样算作“不在跑”。
3. 异常穿过 Wasm 栈（Wasm 代码不执行任何东西，和 longjmp、exec 的展开同一种机制），到 `worker-main.ts` 的 `runImage`：丢掉
   这个进程的 `ProcessRuntime`（现在每个 start/fork/thread 新建一个，exec 沿用）、通道和门铃的引用，发 `ready`。下一个任务
   用新的通道（`attachWorker` 每次新建），状态字从 IDLE 开始；复用的 Worker 开始新任务时照样经过 `runImage`，照样发
   `instantiated`（exec、fork）。
4. 之前已经发出的 `exec` 消息（进程在 exec 途中被杀）到达时没有运行时，丢弃（它带来的内存仍记进堆里拖着的账）。

### 什么叫可以复用

- **被杀时不在用户代码里**：`kill()` 换下来的不是 IDLE（在调用里、等回应、本地等待）。在用户代码里的线程（死循环、正在算）
  照旧 terminate，它的内存也照旧交给 GC（原有）。还没开始跑的 fork 子进程（状态 IDLE，等 `go`）同样按保守的算。
- **映像（与装过的库）里没有异常标签**（`WasmInfo.exceptions`：第 13 段，或导入的标签）：`catch_all` 能接住 JS 异常，展开途中会跑
  程序的清理代码，而它的内存可能已经回到池子。现在有 ffmpeg（libvpx 的 setjmp 编成 Wasm 异常）、`tests/programs` 的 musl-sjlj 与
  带 C++ 异常的程序和库（`wali-c++ -fwasm-exceptions`）。`ThreadReleased` 已改由陷阱造出来的错误对象带出去（`shared/unwind.ts`，
  [dynamic-loading.md](dynamic-loading.md) 的第 5 步），`catch_all` 接不住它；这一条留作第二道防线。运行时自己的代码里只有 `run()`
  和 `runImage` 两处 `catch`，都不吞这个异常（dlopen 的 `catch` 遇到它照抛）。
- **Worker 没跑过 JavaScript 可执行文件**：Node 运行时会改 Worker 的全局对象（删掉 Web API、装自己的全局），之后不能再给别的
  程序用。内核在发带 `script` 的启动消息时标记这个 Worker，它永不复用；带堆上限的 Node 线程 Worker（`spawnScriptThread`）本来
  就不经池子。Node 运行时有自己的一份通道代码（`src/nodejs/sys.ts`），不认识 RELEASED，所以 `release()` 只在池子确定留下
  Worker 之后才调（`giveBack(worker, release)` 的回调）。
- **池子还要它**：空闲不到 8 个，box 没在关，它的堆没有拖住太多内存（下一节）。
- **开关**：`KernelOptions.workerReuse` / `BootOptions.workerReuse`。`false` 与复用之前一样：每个 Worker 随线程结束（池子的
  发放顺序仍是改过的，空闲 Worker 只有新建的）。对象 `{ pinned, pinnedBytes, shareHeld }` 调下一节的界限。不给时取
  `Platform.workerReuse`（某个引擎要别的默认时由它的平台给，按行为判断、不认名字；现在都没给），再不然 `true`。

### 池子的规则

- 发放顺序：已就绪的（最近还回来的在前，其余排在后面老化）> 正在展开的（微秒级就绪，最多 10 ms）> 最早建的、还在加载
  脚本的 > 新建。原来的问题是“后进先出”取到刚建、还在加载的那个，所以加大池子没用。
- 空闲上限 8 个；还回来时满了就结束它。
- 用过的 Worker 留着（热的，见上面 agent 式的命令）。池子 `IDLE_MS = 30 s` 没有起止之后：用过的全部结束（它们的堆可能拖着
  内存），新建的补到“上一轮里同时在外的 Worker 数”，在 [`workerPool`（默认 2）, 8] 之间：管道、git 这种一次要好几个 Worker 的
  命令之后，下一条命令开头就有那么多。`KernelService.workerPool(true)` 让测试不等 30 s。
- 所有 Worker 的结束都经池子（`end()`），浏览器里照旧晚 100 ms 才 terminate（缺口 9 的对策，见下）。

### 复用的 Worker 的堆会积累什么，怎样有界

一个进程留在 Worker 堆里的东西，`ThreadReleased` 之后都不可达了（实例、导出、闭包、解码出来的字符串、启动消息带来的模块包装和
内存包装），等这个堆的下一次 GC。问题在于**空闲或只跑短进程的 Worker 几乎不 GC**：Node 上量到 300 次复用里每个 Worker 堆里
的旧内存包装只增不减（最多 136 个）；Chromium 的测量期间被拖住的内存一直是 6–8 块（没有单独数每个 Worker 的包装）。JS 对象本身占得少，但一个内存包装就让整块共享内存活着——内存池已经
放手的内存因此被拖住，浏览器里还占着每页约一百块的额度。

所以按内存的身份记账：每条启动消息带 `memoryId`（池子给每块内存一个号），Worker 用 `FinalizationRegistry` 记“堆里还没回收的
内存”和它在这个 Worker 里最后的大小，在 `ready` 里报上来（`[id, 字节][]`），连同“收到过几条带内存的启动消息”：内核记着发给它
的每一条的序号，`ready` 只抹掉这之前发出的记录——复用的 Worker 报 `ready` 时，内核可能已经把下一个进程的启动消息发出去了。
池子算“没有任何运行中的进程在用、却被某个 Worker 的堆拖住的不同内存”（`pinned`）：

- 超过 `pinned`（默认 16）块或 `pinnedBytes`（默认 256 MiB）（内核自己的内存池最多留 8 块、128 MiB）：结束持有它们的空闲 Worker，忙着
  的回来时结束（标记过的忙 Worker 不再计入，免得一个长命的进程让池子反复清空）。在 Worker 报 `ready` 时和线程交回 Worker 时
  （进程退出，它的内存从此没人用）都检查；`workerPool()` 报的 `pinned` 就是这个数，标记了的忙 Worker 另记 `retiring`。
- 宿主拒绝新建内存时：不论多少，立刻同样处理，内存池随后的重试就能拿到。内存池按所要的最大值新建被拒时调
  `MemoryPoolOptions.onRefused`，内核在那里 `unpin(true)`。WebKit 按最大值算一页的额度（2 GiB 的内存同时 23 块），被拖住的
  16 块在那里可能就是全部的余量。
- `shareHeld: false`：还可能有 Worker 堆挂着旧实例的内存不回内存池（交给 GC，`MemoryPool.stats.unsafe` 计数），新进程不会拿到
  它。WebKit 增长一块共享内存时要走所有挂在上面的实例，碰到正在被回收或拆掉的实例就崩（缺口 2 的那一处）；复用之后旧实例挂在
  旧内存上直到那个堆回收它，内存池又可能把这块内存交给新进程、新进程一增长就撞上。这个模式下内存池复用的少了、`pinned` 涨得快，
  宜与小的 `pinned`（1–2）一起用。工作站的对照（WebKit，`^40-`、`^77-`、`^70-`）：它更慢、更费内存，又没挡住缺口 2——关掉复用
  的那组也在同一处崩过。它让几乎每块内存都进不了池子（Node 上 ^40- 一步新建 909 块，默认 72 块），WebKit 一页只容得下二十来块
  共享内存，每次启动都要等垃圾回收腾地方；以前 fork 再整块复制带预留的父进程，页面内存就用尽了。所以 WebKit 上不用它，只留作
  诊断开关。
- 安静 30 s 之后用过的全部结束，降回 0。

实测 bash 循环、管道、git 里 `pinned` 在 2–8 块，从没碰到上限：同一批内存在池子里循环，各 Worker 堆里拖着的多半就是池子本来
就留着的那几块。按包装个数记（每个 Worker 最多 4 个）会让 Worker 每用三次就换一个，Node 上 `/bin/true` 循环只快 2.5 倍
（按身份记是 9.6 倍）。

其余按 isolate 缓存的（V8 的导入、导出包装）随模块数有界，这正是复用后实例化快一个量级的原因。

**一个进程不能在 Worker 的全局里留下东西给下一个**：运行时按程序给的名字建导入对象，这些对象（`process.ts` 的
`buildImports`、`dl.ts` 给库的、`wali` 调用表）都没有原型；`parseWasm` 拒绝模块名或字段名是 `__proto__`、`constructor`、
`prototype` 的导入，和不止一个内存的映像（`ENOEXEC`）。修之前导入 `"__proto__"."leak"` 当内存的程序把这块内存挂在 Worker 的
`Object.prototype` 上，内存回池后给了下一个进程，同一 Worker 里后来的程序以第二个内存导入 `env.leak` 就读写它（kernel-review.md
K3；`tests/integration/reuse.test.ts`）。程序包与测试程序里的 141 个模块没有一个因此被拒。

**内核在 `await` 之后不再碰已经不是那个进程的内存**：一个系统调用等待期间（存储慢慢读一段要映射的文件），调用的线程可能被杀、
进程可能退出或换了映像，在内核调用里的线程算“安静”，它的内存回池给了下一个进程。所以异步的 `mmap` 回来时先看
`task.exited`、`proc.mm` 是不是还是那一个，不是就什么都不写、不回答（`NO_REPLY`）。别的在等待之后用进程内存的地方都持有
它（`Mm.hold()`：显示、GPU、WebCodecs），持有着的内存不回池；fork 在等待之后看 `task.exited`（kernel-review.md K14；
`tests/integration/reuse.test.ts`）。

### 与缺口 2（WebKit）、缺口 9（Firefox）的关系

- 两处崩溃都和“Worker 被 terminate 的时机”有关：缺口 2 是共享内存增长时恰好有用过它的 Worker 被结束（多线程 git），缺口 9 是
  负载高时进程频繁起止或关 box。复用之后，干净退出的进程和线程不再 terminate Worker（bash 循环 200 轮：以前 terminate 约 400 个，
  现在 0 个），线程退出（git 的预读线程、pack 线程）也是交回池子。剩下的 terminate：被杀在用户代码里的、跑过 JS 程序的、映像
  带异常的、池子满了或拖着内存太多的、安静后回收的、关 box 时的。
- 新的可能：一个 Worker 的堆里留着已结束进程的实例，挂在它的内存上直到 GC。WebKit 增长内存时会走这些实例，回收它们的时刻
  与增长撞上就是缺口 2 的崩溃，而且窗口从“退出后 100 ms”摊长到“直到那个堆回收”。所以复用本身不会消除这个崩溃，可能还让它换个
  时机出现；对策是上面的 `shareHeld: false`（这块内存不再给新进程，也就没人增长它）或在 WebKit 里关掉复用。工作站对照之后
  两样都没用：保守配置在 WebKit 上用尽页面内存，关掉复用也在同一处崩过；WebKit 用默认复用，最近一轮整套没有出现这个崩溃。
- 缺口 9 的对策**都保留**：进程退出后 100 ms 才结束 Worker（`TERMINATE_DELAY_MS`）和有序关停（`SHUTDOWN_GRACE_MS`）。复用让
  需要它们的场合少了很多，但还有；本容器只有 Chromium，删任何一处都拿不出 Firefox 的数据（当初的结论是两棵树在同样的负载下
  轮流各跑几十遍得出的）。复验清单里写了怎样对照。

## 内存池的清零

一个进程拿到的内存必须全是零（Linux 的匿名页；`Mm` 也假定交出过的最高地址以上全是零）。以前内存池在取用时把整块清零：Node 上
bash 循环里平均每次 4.3 MiB、1.6 ms，占内核 `execve` 的九成。现在：

- **fork 的子进程不清**：父进程在用的区间（`Mm.liveRanges`：映像、映射着的、程序自己用 `memory.grow` 长出来的；unmap 掉的与
  从没交出过的不算）复制过去，这块内存上一个主人留下、复制没盖到的（`Pooled.dirty`，区间）再清掉（`Kernel.copyImage`）；
  子进程的 `Mm` 把复制过去的当作写过的（`Mm.clone`），以后交出 unmap 掉的洞时按它清零。池子只给不比所要的大的那块，再长到所要的
  大小，长出来的部分本来是零。取时挑除了复制要盖的以外清得最少的那块，清好的留给新映像。以前整块复制：带 256 MiB 预留的父进程每 fork 一次就复制约 300 MiB、把子进程那块
  全摸一遍（真占内存）；见下面 ^40- 的量法。所以先复制、后实例化：实例化会跑模块的 start 函数，被动数据段的
  `__wasm_init_memory` 看到内存里那个字是 1（“别的线程正在初始化”）就永远等下去，旧内容里恰好是 1 时子进程就卡在
  `new WebAssembly.Instance` 里（ps 用例约十几轮一次）；先复制则它看到父进程已初始化，什么也不写。只有带主动数据段的模块
  （每次实例化都写一遍）仍是先实例化、后复制（`Kernel.fork`；`reuse.test.ts` 把子进程的内存先写满 1 再 fork），实例化之前
  先把上一个主人写过的部分（`Pooled.dirty`）清零：不然 start 函数在别的进程留下的字节上跑（kernel-review.md K21）。程序包与
  测试程序里没有带主动数据段的（都是被动段），所以只有特制的映像付这笔：`reuse fork` 加一个主动段，本机负载约 10 时轮流各
  8 轮的中位数 8.3 → 9.6 ms，不带的 10.1 → 9.2 ms（噪声之内）。
- **exec/spawn 的清零在空闲时间做**：内存放回池子后，每次宏任务清 256 KiB（`later`，内核给的是 `Platform.yieldMacrotask`），
  一块清完再清下一块，系统调用与消息照常插进来。取用时还没清完的，挑剩得最少的那块，把剩下的当场清掉（`stats.wipedOnTake`）。
  从不把清了一半的交出去。
- **只清写过的区间**（所有平台）：`Mm` 记下进程可能写过的区间（`Mm.writtenRanges`：映像、交出过的——unmap 之后字节还在——、
  程序自己用 `memory.grow` 长出来的；fork 的子进程从父进程在用的区间起算），放回时交给池子（`release(…, dirty)`），池子只清
  这些。相距不到 64 KiB 的区间合成一段，最多 32 段（多了先合最近的两段）：多清、多复制几个零字节比多一次调用便宜，表也短。
  拿到的内存比映像大（复用来的）时，多出来的本来是零、交出去之前不算写过，所以 `Mm.reserve` 不用再区分“预留中”。池子的上限
  （单块 64 MiB、合计 128 MiB）也按写过的算，预留过的内存一直在池子里循环（`reuse.test.ts`：预留 128 MiB，`threads` 连跑 8 次，
  每次放回时只写过约 1 MiB，大小不变，下一个进程在里面扫一遍全是零）。预留在第一个线程启动时拿（`Kernel.spawnThread`）。
  WASI 程序不经内核写内存，拿到的正好是它声明的大小（`'exact'`），整块都在映像里，照旧整块清。
  代价：野指针写到从没交出过的地方（Linux 上那里是段错误，这里不是），这些字节既不复制给 fork 的子进程，也不清；以后拿到这块
  内存的进程（同一个 box 里的）读它从没映射过的地址时可能看到。只在盒内、只影响读野地址的程序；`reuse dirty` 因此只写交到
  它手里的（另 unmap 一半，验证交出过又还回的也清），以前一直写到内存末尾、要求下一个进程连那里也看到零（这条现在不成立）。
  没有访问权限的映射（`PROT_NONE`，[arm64-jit.md](arm64-jit.md)）交出时不清：其中可能有旧字节的（落在写过的区间里）记为
  `Mm.uncleared`，`mprotect` 给权限、`mremap`、别的映射盖上去时才清；这部分算写过、映射着就算在用，fork 照样复制（子进程给权限时
  照样清），放回池子照样清。本来是零的部分交出时不算写过，给权限时才算，所以只预留不用的地址空间（Go 的堆）fork 不复制、放回不清。
  取内存时可能开线程的映像（导入 `__wasm_thread_spawn`：rg、fd、git、python3、coreutils 等）先挑大的（`acquire(…, grows)`），
  别的先挑不大的，好把大的留给前者。Node 上 rg/fd 连跑 20 轮，新长出来的预留内存从 40 块降到 4–7 块，掺 git、python3、jq
  的混合负载从 40 降到 6–8（剩下的是退出时还有线程在用户代码里、只能交给垃圾回收的），关掉 Worker 复用也一样。
- **^40- 的教训**（盒内 curl、git 经 HTTP(S)，`http-cases.ts` 全部用例，Node，预留 256 MiB）：曾让可能开线程的映像 exec 时就拿
  预留，git 和它的子进程（git-remote-http、http-backend、upload-pack、pack-objects……）每个都带约 300 MiB，fork 又整块复制：
  269 次 fork 是大内存，复制合计约 40 s，整步 66–71 s（基线 46 s），峰值 RSS 9–13 GiB；WebKit 上这一步从 11.5 s 变成 19–34 s（默认配置 18.9–34.3 s，关掉复用 27.4–34.1 s），
  保守配置干脆用尽页面内存。改成上面的规则加“fork 只复制写过的部分”后：复制合计 0.4 s，整步 28–33 s，峰值 RSS 1.3–1.4 GiB，
  三种配置一样。
- 安全测试：`tests/integration/reuse.test.ts` 让一个进程把交到手的内存写满标记再退出，下一个进程扫一遍要全是零；隔 0、1、3、
  10、50 ms 再起，覆盖“已清完、清了一部分、还没清”三种。

| 负载（墙上 ms，5 次中位数；Chromium 页面模式两轮平均） | Node 取时清零 | 空闲时 | Chromium 取时清零 | 空闲时 |
|---|--:|--:|--:|--:|
| 宿主连着起 `/bin/true` ×50 | 125.8 | 105.2 | 133 | 121 |
| bash 里 `/bin/true` ×200 | 1043.6 | 701.1 | 1053 | 759 |
| 五段管道连着 ×20 | 400.4 | 282.2 | 478 | 303 |
| `git status --short` ×30 | 349.6 | 286.5 | 402 | 379 |
| Python 连着 fork ×20 | 205.3 | 133.2 | 282 | 141 |
| 内核 `fork` / `execve`（bash 循环里每次平均） | 2.23 / 1.27 | 1.10 / 0.58 | — | — |

## 压力测试

- `tests/integration/workers.test.ts`（Node，约 45 s）：
  - 1800 个短进程，6 种轮流：正常退出；在 sleep（本地等待）、在读管道（内核调用）、在 futex 里、在用户代码里被 SIGKILL；
    `reuse check`（新进程看不到上一个留在内存里的东西）。在用户代码里被杀的 300 个结束 Worker，其余全部复用：
    新建 303 个 Worker、复用 1499 次、结束 300 个。
  - `threads`（4 个线程）跑完 30 次，再在随机时刻杀 60 次；`sh` 里 fork 后立即 exec 300 次、exec 失败 200 次；`procs`。
  - 进程组整体被杀 20 次（同一个作业里 sleep、两个 cat、futex、用户代码里死循环的各一个）。
  - 带异常标签段的程序（musl-sjlj）的 Worker 不交回。
  - 每组之后核对：池子说在外的 Worker 数 = 有 Worker 的线程数；**在平台层数的活着的 Worker = 空闲 + 运行中**（没有泄漏）；
    空闲 ≤ 8；被堆拖住的内存 ≤ 16。安静之后（`settle()`）：在外 0、被拖住 0、空闲的全是新的。
  - 有 demo 产物时：Python 进程在 3 个线程都在 `time.sleep` 时被杀，4 个 Worker 全部交回；bash 里 200 次 `/bin/true` 加 20 个管道。
  - fork 炸弹（`tasks: 64`，BusyBox 的 sh）跑 1.5 s 后 `terminate()`，三轮：每轮之后除了上面几项，内存池里的块数、字节数
    也对得上；接着 8 段管道照常。三轮约新建 190 个 Worker、复用 170 次，被拖住的内存 13 块。
  - 回滚（`restoreSnapshot`，默认先结束所有进程）一次杀掉在睡眠、堵在管道、等子进程、连着 fork+exec、在用户代码里的
    9 个以上线程，三轮：每轮之后两个池子对得上、没有线程在跑，下一条命令用的是复用的 Worker。
  - 审计记录（`audit.ts`，挂在 `setImage` 与 `exitHooks` 上）：同一组命令（连着起进程、fork+exec、管道、exec 失败、shell
    最后 exec、整组被杀在睡眠/管道/用户代码里）在复用开、关两个 box 里各跑一遍，去掉 pid 后的 exec、exit 记录一样，每个跑过
    程序的进程恰好一条 exit（复用开时约 36 次复用）。让复用路径上的 exec 多记一条，这一例就失败。
  - 宿主命令（`hostcmd.ts`，桩进程退出时关掉 `/dev/hostcmd` 的描述符，页面一侧就中止）：复用开、关两个 box 里各连调 300 次、
    被 SIGTERM/SIGKILL/SIGINT 结束 10 次、`hang | hang` 整组被 SIGKILL 5 次；每次调用恰好到处理函数一次，被结束的都中止，
    中止原因两边一样。每次调用的耗时（中位数/平均）：Node 上宿主直接调 1.4 ms（关复用 22 ms），sh 循环里 5.3 ms（34 ms）；
    Chromium 页面与 frame 里 2.0–2.3 ms（7.1–8.3 ms），sh 循环里 3.8–4.4 ms（10–11 ms），与起一次 `/bin/true` 相当。
- `tests/e2e/steps/12-worker-reuse.mjs`（浏览器，单独一个 box）：600 个进程（同上 6 种，读用 `cat` 读一直开着的 stdin）、`threads`
  跑完 10 次和被杀 20 次、fork+exec 与 exec 失败各 100 次、进程组被杀 10 次；每 100 个和每组之后核对在外 = 线程数、空闲 ≤ 8、
  被拖住 ≤ 16，安静后 0。Chromium 里约 26 s：新建 129 个 Worker、复用 821 次、结束 124 个（在用户代码里被杀的 100 个，加被杀的
  `threads`、进程组里死循环的那些）；被拖住的内存最多 9 块、43 MiB。带与不带 demo 产物（BusyBox 的 ash / 工具箱的 sh）都过。

## 其余各段

- **实例化**：复用后 0.25–0.5 ms（BusyBox、bash），Python 2 ms；新 Worker 里的第一次仍是 3–5 ms。不再动。
- **取内存时清零**：已挪到空闲时间，见“内存池的清零”。
- **fork 复制父进程内存**：0.5–2 ms（随父进程大小），必须做。
- **exec 时找模块**：`loader.load` 0.03 ms（已编译的模块有缓存），不动。

## 各浏览器、没做的与局限

- 已合入（0792e7a）。三种浏览器都跑过（工作站，提交 7ff9a5b，与 0792e7a 的代码相同）：Chromium 252/252、Firefox 250/250
  全过；WebKit 只作记录，248 步过 238，其中 `12-worker-reuse` 的 600 个进程一步 `ENOMEM`、`^40-` 一组内存吃紧，
  `cacheWorkerScript` 一步的下载次数断言随后改成关掉复用（8b37fa5，已在 WebKit 复验）；没有页面崩溃与卡死
  （[architecture.md](architecture.md) 的“浏览器差异”与缺口 2、3）。Firefox 的 `12-worker-reuse` 另跑 3 遍全过（`pinned` 最多
  13–14，`reused` 850–858，没有 `ENOMEM`），`^4[0-6]-` 默认配置 5 遍全干净。WebKit 的 `^40-` 之后另跑 6 遍对照：默认复用
  6/6 干净、各步合计中位数 26.5 s（25.8–27.7），关掉复用 6/6、27.2 s（25.8–30.2）；整套那一遍的内存吃紧没再出现，记为偶发。下一轮整套（5cb8b92）WebKit 254 步过 253，
  只剩 600 个进程那一步 `ENOMEM`，`cacheWorkerScript` 一步与 `^40-` 一组都过了。
- Firefox、WebKit 的数字（工作站，`procstart-bench.mjs --modes page`，默认配置，ms，Firefox / WebKit）：新建 Worker 到处理完
  第一条消息 12.3–23.2 / 4.3–7.6；宿主连着起 `/bin/true` ×50 67.5 / 54.6，每次前空闲 250 ms ×10 29.6 / 22.3；bash 里
  `/bin/true` ×200 487 / 387.7；五段管道 17.8 / 13.1，连着 ×20 320.5 / 287.6；`git status --short` ×30 273.8 / 196.6；
  Python 连着 fork ×20 67.9 / 96.1，每次前睡 0.2 s 113.8 / 114.8。`pool`：Firefox 建了 37、复用 1765、`pinned` 11（100 MiB），
  WebKit 建了 25、复用 1777、8（94 MiB）。机器与上面 Chromium、Node 的表不同，不能横比；没有复用之前的对照。
- 空闲回收的 30 s 是判断：agent 两条命令之间常隔几秒到十几秒；这期间被拖住的内存受上面两道界限约束。人离开之后的第一条命令
  又从新 Worker 开始。
- 安静之后新补的 Worker 是新的，第一次实例化仍要 3–5 ms；没有做“预先实例化常用模块”（要给新 Worker 一块内存，又会被它拖住）。
- 内核仍在发出启动消息时就把 Worker 交给新进程，不等它说 `ready`：正在展开的 Worker 最多 10 ms（futex 一片）后才接手。
- `pinned` 把内存池里留着的内存也算进去（池子不报它留着哪些），所以偏保守。

## 复验清单（Firefox、WebKit）

已做的（00eb2bc、e7bce88、7ff9a5b 上）：1 的整套（默认配置）；2、5 的 `^77-`、`^40-`、`^70-` 对照（基线、默认、保守、关掉轮流；
结论见“内存池的清零”与 architecture.md 的缺口 2）；4 的页面模式数字（见“各浏览器、没做的与局限”）。还没做：3（Firefox 上把
`TERMINATE_DELAY_MS` 改成 0 的 30 遍对照），所以两道延时仍都保留。

工作站镜像 `h5box-playwright:1.63-all`，3 个核，一次一个容器，同一组核上几种配置轮流跑。配置：**默认**（`WORKER_REUSE` 不设）、
**保守**（`WORKER_REUSE='{"shareHeld":false,"pinned":2}'`）、**关掉**（`WORKER_REUSE=false`）；要和复用之前比，再加一棵基线树
（复用之前的提交）。`WORKER_REUSE` 让 `run.mjs` 以 `?reuse=<JSON>` 打开演示页：页面的 box 与步骤里 `window.boot` 起的 box 都用它；
自己带参数打开页面的步骤（网关、frame）仍是默认。测量脚本用 `--reuse '<JSON>'`。WebKit 的线程预留（256 MiB）三种配置下都在。

1. **功能**：`BROWSER=firefox|webkit npm run test:e2e` 整套，三种配置各一遍；`STEPS=12-worker` 多跑几遍。每行要 `busy` 等于
   `threads`、`idle ≤ 8`、`pinned` 不超过所配的上限，`settled`、`quiet` 两行 `pinned` 为 0；默认配置 `reused ≥ 600`，关掉时 0。
   看 `Target crashed`、`Page crashed`，宿主 `dmesg` 里 Firefox 的 `DOM Worker … segfault … libxul.so`、WebKit 的 libWPEWebKit 段错误。
2. **缺口 2（WebKit），三种配置各一组**（先 `npm run build` 一次；`W` 依次取空、`'{"shareHeld":false,"pinned":2}'`、`false`）：
   - `for i in $(seq 15); do WORKER_REUSE=$W BROWSER=webkit STEPS='^4[0-6]-' node tests/e2e/run.mjs; done`：盒内 curl、git（多线程）、
     Python、GNU 工具；数页面崩溃、卡死、预览流失败（建不出 ArrayBuffer），崩溃就看宿主日志是不是共享内存增长时走实例的那一处。
     记这一组的总用时（上一轮 12.3 s → 14.3 s 是预留内存进不了池子；现在应回到不慢于基线）。
   - `for i in $(seq 10); do WORKER_REUSE=$W BROWSER=webkit STEPS=12-worker node tests/e2e/run.mjs; done`：看 `pinned`、`ENOMEM`、
     `Out of memory`，内核日志里 `ending the process workers that keep … a new one was refused` 出现几次。
   - `BROWSER=webkit node tests/e2e/procstart-bench.mjs --modes page --reuse "${W:-true}"` 与同样带 `--agent` 的一遍：各负载用时与
     `pool` 一行。
   - 已定 WebKit 用默认配置（`kernel/worker.web.ts` 的平台不设 `workerReuse`）：00eb2bc 上的对照，^77- 默认 0/10 卡死（基线
     1/10），^40- 默认 8/8 干净，关掉复用的 8 遍里崩 1 次（缺口 2 那一处）、卡 1 次；保守配置不用（见上一节）。
3. **缺口 9（Firefox）**：另开两个忙循环让负载到 5–10，`run.mjs` 自己的步骤三种配置各 30 遍，数内容进程崩溃。然后在默认配置上把
   `kernel/worker.web.ts` 的 `TERMINATE_DELAY_MS` 改成 0 再 30 遍：仍然 0 次才能删这个延迟；有序关停（`api/link.ts` 的
   `SHUTDOWN_GRACE_MS`）只在前一项能删时再单独对照（关 box 的那一种）。
4. **数字**：`BROWSER=firefox|webkit node tests/e2e/procstart-bench.mjs --modes page`，与 `--agent`（curl https、npm、git），各配置
   一遍；看“新 Worker 到可用”的时间、各负载、`pool` 里的 `pinned`。Playwright 的 Firefox 对跨源 iframe 有限制，frame 模式只在
   Chromium 量。
5. **预留过的内存回池子（WebKit；与 Worker 复用无关）**：三棵对照——基线树 e02b5fe（没有 `WORKER_REUSE`，不设）、本分支**默认**
   （`W` 空）、本分支**关掉**（`W=false`，证明这一项不靠 Worker 复用）；每棵先 `npm run build` 一次，三者轮流跑。
   - `for i in $(seq 10); do STEP_TIMEOUT=600 WORKER_REUSE=$W BROWSER=webkit STEPS='^77-' VERBOSE=1 node tests/e2e/run.mjs; done`
     （基线去掉 `WORKER_REUSE=$W`）：rg、fd 的多线程用例，每个进程带 256 MiB 预留。基线上这种内存超过单块上限进不了池子，
     每个进程新建一块、等垃圾回收，连跑会卡死；本分支两种都应 0 次卡死、0 次 `FAIL`。记每遍总用时与 `VERBOSE` 给的各用例毫秒。
   - 同样的循环换 `STEPS='^40-'`（各 15 遍）与 `STEPS='^70-'`（各 10 遍）：比总用时。“盒内 curl/git 对 HTTP(S)”一步应不慢于
     基线（以前 fork 整块复制带预留的 git：19–34 s 对基线 11.5 s）；慢了就看是哪一步。保守配置只在要复核“它为何不用”时跑。
