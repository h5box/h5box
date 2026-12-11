# 进程启动与 Worker 复用

agent 把 box 当执行沙箱，反复执行短命令、管道与连环 fork。本文记录进程启动各段耗时、Worker 复用（`src/kernel/workerpool.ts`）、内存池清零与回收（`src/kernel/mempool.ts`、`src/kernel/mm.ts`）、Node 宿主/盒内 Node.js 启动优化、`posix_spawn` 与管道快路径的设计取舍、跨模块约定、坑与实测数字。

## 关键结论与数字

- **为什么必须复用且静置 30 s 才回收**：复用省去新建 Worker（Node 40–42 ms、Chromium 9–18 ms）并把同 isolate 二次实例化压低一个量级（bash fork 3.04 → 0.26 ms）；更重要的是保住进程 Worker 内运行时的 JIT 预热——测试过“安静 1 s 即换新 Worker”，`ls -la | head -5` 从 18–20 ms 退化到 61–66 ms、`grep -rn 'def ' . | wc -l` 从 31–35 ms 退化到 124–134 ms（慢约 4×，只省建 Worker 没省 JIT），故定 `IDLE_MS = 30 s`。
- **宿主差异**：Node 宿主在复用前每个新进程等 Worker 加载到能处理消息约 76–78 ms（现经宿主预擦类型降至 40–42 ms），复用提速 **2–14×**；Chromium 新建 Worker 本就较快（连着 fork 时预建池来得及），收益来自免建 Worker 与实例化提速，快 **1.3–4×**。
- **测量工具**：Node 侧 `tests/compat/procstart.mjs` 与 `tests/integration/fork-bench.ts`；浏览器侧 `tests/e2e/procstart-bench.mjs`（`--agent` 测 fetch 网络下 curl/npm/git；`--reuse '<JSON>'` 覆盖 `BootOptions.workerReuse`）。`BootOptions.stats` 可开启调用与启动分段统计并经 `/proc/kstats` 读/清零（写 `reset`），但**仅页模式透传，frame 模式未接**（`src/frame/protocol.ts`、`src/frame/frame.ts` 均无 `stats`）。`procstart-bench.mjs --stats` 仍以 `hostname: 'h5stats'`（覆盖页与 frame）配 `KernelService.kstats` 取数，须临时打两处补丁重编（下文各表墙上时间均取自关闭统计的构建）：
  ```ts
  // src/kernel/worker.web.ts（new Kernel({ … }) 内）
  stats: msg.stats || msg.hostname === 'h5stats',
  // src/kernel/service.ts（KernelService 内）
  kstats(reset: boolean): unknown {
    const s = this.kernel.stats?.snapshot() ?? null;
    if (reset) this.kernel.stats?.reset();
    return s;
  }
  ```

**Worker 复用前后**（4 核 15 GB 云端容器，Node 22 / Playwright Chromium，墙上 ms，3 次中位数；表内为内存池改为“空闲时清零”之前）：

| 负载 | Node 前 | Node 后 | Chromium 页 前 | 后 | Chromium frame 前 | 后 |
| --- | --: | --: | --: | --: | --: | --: |
| 宿主连着起 `/bin/true` ×50 | 2196 | 152 | 492 | 123 | 464 | 147 |
| 宿主起 `/bin/true` ×10（每次前空闲 250 ms） | 93 | 39 | 83 | 35 | 89 | 36 |
| bash 里 `/bin/true` ×200 | 9721 | 1014 | 2748 | 1065 | 2580 | 1081 |
| 五段管道（空闲后） / 连着 ×20 | 321 / 4628 | 39 / 508 | 80 / 1365 | 30 / 459 | 66 / 1218 | 38 / 404 |
| `git status --short` ×30（400 文件） | 1837 | 397 | 869 | 412 | 781 | 366 |
| Python fork+waitpid ×20（连着 / 隔 0.2 s） | 1064 / 427 | 254 / 262 | 403 / 352 | 245 / 262 | 382 / 340 | 258 / 283 |
| `npm run test:compat` 494 条（box 侧合计） | 72 275 | 35 536 | — | — | — | — |

- **agent 间隔命令**：
  - Node 单条（每次前空闲 0.25 / 1.5 / 4 s，7 次中位数）：`cat README.md` 17.1–19.2 → 7.9–10.4 ms；`ls -la | head -5` 116–120 → 18.2–20.5 ms（旧池仅 2 个，三段管道第 3 个现建且未预热）；`git status --short` 29.1–36.4 → 13.2–14.6 ms；`grep -rn 'def ' . | wc -l` 130–147 → 31.5–34.9 ms。
  - Chromium 页 `--agent`（隔 1 s，基线 / 默认复用 / 保守 `{ shareHeld: false, pinned: 2 }`，ms）：`curl https` ×50（每连 tlsproxy fork 一次）2629 / 1814 / 2431；`git status`（100 文件）21.9 / 12.9 / 15.1；`git log -5` 19.0 / 11.2 / 10.8；`git diff --stat` 18.0 / 12.6 / 12.7；`git add && commit && reset` 86.9 / 47.3 / 78.0；`git grep | wc -l` 76.0 / 35.6 / 64.2；`npm run -s hello`（281 / 280 / 300）与 `npm test`（395 / 404 / 382）不变——耗时在盒内 Node.js 启动上，其 Worker 不复用。保守模式因内存复用少、Worker 频换，收益仅剩约 1/2–2/3。

## 启动分段

**bash 循环 `fork+exec /bin/true` 每次平均（ms）**（空闲清零优化前；“等”含参数/环境/模块描述的结构化克隆，复用后整段 0.3 ms）：

| 段 | Node 前 | Node 后 | Chromium 前 | Chromium 后 |
| --- | --: | --: | --: | --: |
| fork：等 Worker / 实例化 bash / 等父进程内存 | 33.9 / 3.04 / 2.15 | 0.32 / 0.26 / 0.51 | 1.08 / 2.82 / 1.32 | 0.31 / 0.25 / 0.57 |
| fork：到首个系统调用 / 内核 `fork` 合计 | 39.8 / 39.9 | 1.18 / 2.31 | 5.99 / 6.53 | 1.18 / 2.57 |
| 内核 `execve` / exec 等+实例化 BusyBox / 到首个调用 | 1.63 / 0.60+0.63 / 1.44 | 1.32 / 0.35+0.33 / 0.78 | 2.22 / 0.49+0.50 / 1.26 | 1.95 / 0.36+0.33 / 0.75 |

- **其余各段基线**：宿主连着起进程（复用前后）等 Worker Node 37.5→0.46 / Chromium 3.02→0.35 ms，实例化 3.44→0.47 / 3.22→0.33 ms，到首个调用 41.6→1.09 / 6.96→0.74 ms；Python fork 实例化 5.3–5.6 → 2.0–2.4 ms（exec 仍 2.5–2.8 ms，因在新 Worker 里）；`loader.load` 命中已编译模块缓存仅 0.03 ms；复用后常见映像实例化 0.25–0.5 ms（新 Worker 首次仍 3–5 ms），不再是瓶颈。
- **新建进程 Worker 到处理首条消息**：Node 40–42 ms（改前 76–78 ms，见下节），Chromium 9–18 ms，Firefox 12.3–23.2 ms，WebKit 4.3–7.6 ms（后两项为工作站数，不可与云端容器横比）。

## Node 宿主的新 Worker

Node 宿主（`src/node/platform.ts`）从源码直跑 `.ts`。此前每个新 Worker 在各自 isolate 内启动 Node 类型擦除器逐个剥离运行时模块（占新 Worker 启动大半，且无 box 单起时擦除器 Wasm 无法跨 isolate 留存，达 99–123 ms 墙上 / 223–276 ms CPU）。**口径区分**：`src/kernel/workerpool.ts` 注释里的“Node 30–40 ms”是 Worker 的 `online` 事件（开始跑 JS，约 27–34 ms，未含加载模块），到可处理首条消息才是改前 76–78 ms → 改后 40–42 ms。

- **选型与被否备选**（原型：无 box 依次单起一个 Worker，墙上 / CPU ms）：
  - **选用：宿主擦除一次，Worker 经 `registerHooks` `load` 钩子取**（41–44 / 44–47 ms）：不加依赖、不写盘、调用栈保留源码路径行列，新模块顺着相对 `import` 自动带上（现随 WASI、dlopen、ARM64 等导入共 **45 个** `.ts` 模块）。
  - **否：esbuild 打成单 JS**（36–38 / 38–40 ms）：esbuild 仅开发依赖，Node 宿主直接按 TS 源码运行，否则要提交产物并维护同步检查；模块数几乎不主导耗时。
  - **否：`NODE_COMPILE_CACHE`**（95 / 213 ms）：Node 22 **不缓存类型擦除**，几乎不省。
  - **否：擦除后写临时 `.js` 目录**（44 / 48 ms）：需可写目录、多进程并发清理且破坏堆栈路径。
- **硬约定**：`load` 钩子遇未在预擦表中的 `.ts` 直接抛错，绝不静默回退到 Worker 自行擦除；宿主首次擦除时临时拦截 Node 22 的 `ExperimentalWarning`。
- **实测**（4 核 16 GB 容器，Node 22.23，11-27，当时 23 个模块）：单 Worker 墙上/CPU 76–78 / 97–98 → **40–42 / 42–46 ms**（宿主首个含擦除 80 ms）；同时 10 个（墙上 / 每个 CPU）287–292 / 105–106 → **149–155 / 50–53 ms**；4 核满载下 1 / 10 个 162 / 389 → **69 / 192 ms**；`node-threads-20` 1111 → **952 ms**；50 线程 BroadcastChannel（[testing.md](testing.md)）2.85–3.03 / 10.7–11.6 s → **2.26–2.32 / 8.5–8.7 s**（单核 9.7–10.5 → **6.8–8.4 s**）。复用路径（`true`/管道）和受运行时自身启动主导的 `node -e 0` 不变；CLI 单命令省下的被首次擦除抵消（421 → 406 ms）。

## 盒里 Node.js 的新线程与新进程

`/usr/bin/node`（`node.jsexe`）的每个进程和 `worker_threads` 线程都在独立 Worker 从头引导 Node.js 运行时，且跑过它的 Worker 永不复用（代码缓存细节见 [architecture.md](architecture.md)“启动与代码缓存”）。

- **启动分解**（一个新线程，中位数 ms；4 核容器，Node 22.23 / 无头 Chromium 158，11-27，不含原生库）：
  - **Node 宿主**（约 95 ms 墙上 / 170 ms CPU）：运行时内 **63 ms**（`new Function` 解析 524 K 字符主程序 15 + 顶层 7 + 扫数据段 0.5 + 编译 86 个启动内置模块 780 K 字符 22.5 + Node bootstrap ~19 含 ~8 ms GC）+ 线程设置 ~10 ms + 运行时外（建 Worker ~40 CPU + V8 后台线程 ~40）。
  - **Chromium**（约 90 ms 墙上 / 130 ms CPU）：运行时内 **56 ms**（14 + 6 + 0.5 + 18.4 + ~17）+ 线程设置 ~7 ms + 运行时外（空 Worker ~20 CPU + GC/退出/复制 5 MB 源码/内核 ~55）。
  - 启动加载的内置模块数与真 Node worker 相近（86 对 91），不改 `lib/` 无法裁减；数据段扫描仅 0.5 ms，跨线程共享模块表无收益。原生库原以 3.03 M base64 字面量嵌在主程序里，每线程多耗 10–14 ms（Chromium 多 30–50 ms CPU）。
- **四项取舍与已证伪方向**：
  - **甲（已做）：原生库迁出主程序到数据段末 `h5box:native`**——线程不解析它，原型省 73 → 64 ms（Node）/ 71 → 57 ms（Chromium）。
  - **乙（已做，仅 Node 宿主）：V8 `vm.Script` `cachedData` 共享代码缓存**（`src/runtime/codecache.node.ts`，上限 `CODE_CACHE_MAX_BYTES = 16 MiB`；仅缓存运行时主程序与内置模块，绝不缓存用户代码，`node -e 0` 占 ~1.36 MB、全公共模块 ~2.66 MB，集成测试守卫 `< 4 MiB`）——单线程墙上 **88 → 46 ms**、CPU **159 → 117 ms**，`node -e 0` **83 → 46 ms**（宿主首个因回传缓存多 ~15 ms，第二个 33–46 ms），10 串行线程 965 → 506 ms，20 并发线程 928 → 729 ms，50 线程 BroadcastChannel 2358 → 1907 ms（CPU 8694 → 7005 ms）。集成全套几无变化（每测试文件独立宿主进程，缓存从空起步）。
  - **丙（做不了——浏览器暗坑）：浏览器 Worker 代码缓存**——实测 Chromium **完全不缓存 Worker 脚本代码**：Worker 自身脚本、同 HTTP 或 `blob:` URL 的 `importScripts`、module Worker 连续 8 次均 18–30 ms，持久用户目录亦然（同脚本在页面重载仅 ~0.1 ms）。
  - **丁（已做）：拆出按需绑定模块**（`src/nodejs/lazy.ts` `LAZY_MODULES`，现含 **12 个**模块：`blocklist`、`cares`、`crypto`、`http2`、`http_parser`、`js_stream`、`sqlite`、`tls`、`udp`、`wasi`、`webstorage`、`zlib`）——构建期与独占依赖分块成 CJS 放数据段前部 `h5box:module/<名>`，首用经同一 `compile` 编译（文件名 `h5box:node/<名>`；主脚本同步用到的模块在 `ctx.started()` 交回前编译，照样进 Node 宿主代码缓存）。**两条硬约束**：(1) 顶层依赖启动期全局的模块须列入 `START_MODULES`（如 `@noble/hashes/crypto` 须在 Node getter 覆盖前抓宿主 `globalThis.crypto`，否则首次读会递归拉起 `crypto` 绑定）；(2) 主程序误引 `LAZY_MODULES` 或交出共享模块改变了主程序文件集时，`tools/nodejs/build.mjs` 直接报错。实测（合入时 9 个模块、带原生库，主程序 529 K → 198 K 字符）：Node 宿主因已有代码缓存仅省 ~2–2.7 ms（exec/线程到首调用 24.5→22.6 / 27.5→24.8 ms）；**Chromium 153 每进程/线程实省约 40 ms**（`node -e 0` 144→101 ms、连跑 10 次 1378→970 ms、10 串行线程 1478→1071 ms、20 并发 1348→948 ms、50 线程 BroadcastChannel 3172→2330 ms 且浏览器总 CPU **11.26 → 8.19 s，-27%**、用 crypto+zlib 167→136 ms）——此前按新 isolate `new Function` 冷编译（21.1 → 9.3 ms）加顶层 ~2 ms 仅估省 ~13 ms，微基准低估约 3 倍，评估浏览器 Worker 启动优化不可单凭冷编译微基准否决。
  - **戊（不做）：预备空闲 Node Worker**——只藏 Node 宿主 ~40 ms 延迟、不省 CPU，且破坏 Worker 池规则。
- **剩余大头**：Node 宿主每线程仍 ~117 ms CPU（建 Worker ~40、V8 后台 ~40、运行时 ~34 含 bootstrap ~19 / GC ~8）；浏览器每 Worker 仍冷编。再压须改动 Node `lib/` 引导流程。

## `posix_spawn`：不经 fork 起子进程

`wali-musl` 的 `posix_spawn`（`system()`、`popen()`、Rust `Command` 均走它）自镜像 `sc3` 起直调 `wali.SYS_h5box_spawn`（内核 `K.spawn` 230，语义与差异见 [architecture.md](architecture.md)“posix_spawn”）：免拷贝父内存，且仅用它起子进程的程序不导入 `SYS_fork`、不过 Asyncify。

**先写脏父内存再起 200 次 `/bin/true`，每次耗时（ms）**（工作站，5 轮交替中位数；`coreutils` 2.35 MB 多合一，`toolbox` 56 KB）：

| 宿主 | `/bin/true` | 父写脏 1 MB（fork+exec → posix_spawn） | 父写脏 100 MB（fork+exec → posix_spawn） |
| --- | --- | --: | --: |
| Node | coreutils / toolbox | 9.59 → 9.27 / 1.79 → 1.21 | 41.7 → **10.2** / 36.0 → **1.02** |
| Chromium 153 | coreutils / toolbox | 4.21 → 2.48 / 1.74 → 1.19 | 22.5 → **1.42** / 22.7 → **0.61** |

- 耗时与父内存脏页量无关；去 Asyncify 收益体现在大程序非叶调用上：Node 与 Chromium 下 `rg -P` 快 **25–30%**、`fd -x` 快 **37–43%**，字面量 `rg` 持平（热路径为叶函数）。体积变化见 [third-party-programs.md](third-party-programs.md)；`dist` 增 ~3.6 KB；盒内 Node `child_process` 仍走 `K.spawn` 230，热路径不变（2 万次 `ENOENT` 4.16 → 4.32 µs）。

## 管道的同步快路径与系统调用通道

管道连起来的命令与 `/dev/zero` 的读写每次都经系统调用通道（`src/shared/channel.ts`）。v0.11 起：

- **通道 1 MiB 整块**：每线程通道 `DEFAULT_CHANNEL_BYTES` 为 1 MiB + 8 KiB（每线程多 8 KiB，约 +0.78%），单次读写载荷上限 `MAX_IO_BYTES` 是整 1 MiB；多出的 8 KiB 放通道头、租约字、编码的对齐填充与套接字的控制数据。1 MiB 的读写不再拆成两次内核调用加一次 `K.poll`。
- **字节载荷 8 字节对齐**（`src/shared/codec.ts`）：`T_BYTES`（标签 11）按所在位置补 0–7 字节对齐到 8 字节，避开 V8 拷共享内存时不对齐的慢路径；旧的不对齐标签 7 停用，一端是旧构建时立即报 `corrupt syscall message`，不会静默错位。
- **读管道直写通道**：`K.read` 读管道经 `PipeEnd.readInto()`，`Pipe.takeInto()` 把数据直接写进通道的回复区（`SyscallServer.prepareBytesReply()`，处理函数返回 `REPLY_READY`，内核再 `publishEncoded()`），不再每次分配一份再拷一遍。
- **同步快路径**：`PipeEnd` 的 `read`、`readInto`、`write` 不用等时同步返回、不建 Promise；`WaitQueue` 只有 0 或 1 个等待者时不建集合；只有一个写者在等时按它要的空间才叫醒它，逐字节读不再每读一次就叫醒一次。
- **写管道不复制**：来自阻塞系统调用（`K.write`、`K.rwf_write`）的数据在调用结束前一直在通道里，`PipeEnd.write` 带 `pinned` 直接接着读通道视图、不 `slice()`；别处来的只复制没写进去的尾部。`PIPE_BUF`（4096 B）以内的写照旧原子。
- **`/dev/zero`**：`read`、`pread` 返回复用的只读零缓冲（按需长到至多 1 MiB），不再每次分配；负长度得空缓冲。
- **`F_SETPIPE_SZ`**：root 可设到 16 MiB（`PIPE_USER_SOFT`，仍受每用户软限与 `Limits.charge` 约束），别的用户上限仍是 1 MiB（`PIPE_MAX_SIZE`）。
- **等待的善后**：写等待因 `EINTR` 或进程退出结束时清掉管道记下的写者（只清自己那条），`Waiter.finish()` 放开 `owner`，空闲管道不再拖住已退出的任务与它的通道。
- **协议版本 `CHANNEL_PROTOCOL = 2`**（改通道、编码的线格式或启动 Worker 的消息时都要升）：内核与进程 Worker 在 `StartMessage` 与 `ready` 里互带，缓存给了不同构建的一对时，Worker 不跑映像、进程以致命信号结束并说明原因，内核与池子结束那个 Worker、只记一次告警并停止预热。JS 可执行文件自带一份编码，首行是 `//h5box:jsexe <CHANNEL_PROTOCOL>`（`src/shared/jsexe.ts`，现为 2）：别的版本没开 `jsExecutables` 得 `EACCES`，开了得 `ENOEXEC` 并记内核日志；`tools/mkrootfs.mjs` 拒绝打包，发版的 `tools/release/check.sh` 也核这一行。

## Worker 复用设计、约束与坑

通道回收机制（`ST_RELEASED = 5`、`SyscallServer.release()` 写状态字并置 `CH_SIGNAL` 双步唤醒，`SyscallClient.park()` 抛 `ThreadReleased` 展开回事件循环）见源码 `src/shared/channel.ts` 与 `src/runtime/worker-main.ts`。以下为容易踩坑的跨模块约定与设计取舍：

### 什么叫可以复用

- **被杀时不在用户代码**：`SyscallServer.kill()` 换出的原状态须非 `ST_IDLE`（在系统调用、等回应或本地等待中）；未开始跑、停在 `ST_IDLE` 等 `go` 的 fork 子进程亦按保守不复用。
- **映像与已装库均无异常标签**（`WasmInfo.exceptions`：第 13 段或导入标签）：尽管 `ThreadReleased` 已走 `shared/unwind.ts` 的陷阱 `RuntimeError` 绕过 `catch_all`（[dynamic-loading.md](dynamic-loading.md)“C++ 异常”），仍保留此条件作第二道防线，防新引擎改动令清理代码跑在已回池内存上。
- **没有陷入，协议相同**：跑的代码陷入（`trap`，含读不懂内核的回复：通道照样回到 `ST_IDLE`）的 Worker 已回事件循环、不在 `park()`，`onWorkerFault()` 一律 `taint` 后结束；`ready` 带的 `CHANNEL_PROTOCOL` 与内核的不同的 Worker 同样结束（见“管道的同步快路径与系统调用通道”）。
- **未跑过 JS 可执行文件（`tainted`）**：Node 运行时会改写 Worker 全局对象，永不复用（带堆上限的 `spawnScriptThread` 本就不经池子）。**跨模块红线**：`src/nodejs/sys.ts` 自有通道不认 `ST_RELEASED`，因此 **`SyscallServer.release()` 只能在 `WorkerPool.giveBack()` 确认留下后经回调调用**，不得无条件释放。
- **池子与开关**：`giveBack()` 入池门槛为未标 `retire`、box 运行中且空闲数 `< Math.max(8, workerPool)`（`workerPool` 默认 2）；整体是否超堆滞留上限由入池后的 `unpin()`（或 `exitProcess` 末尾）清退空闲 Worker。`workerReuse` 取值顺序：`BootOptions`/`KernelOptions` → `Platform.workerReuse`（按引擎行为而非引擎名决定，当前各平台均未设）→ `true`。**注意**：`workerReuse: false` 仅关闭复用（空闲池只留新建 Worker），仍沿用改过的池子发放顺序，不能等同于复用前基线。

### 跨模块不变量与池子取舍

- **通道采样约定**：任何按 `CH_STATE` 采样的模块（`src/kernel/acct.ts` CPU 计量）必须把 `ST_RELEASED`（及未知状态）视为与 `ST_DEAD` 一样“不在运行”。
- **最长 10 ms 展开窗口与提前发放**：`futex` 本地等待按 10 ms 切片检查 `CH_SIGNAL`，故被释放的 Worker 最晚 10 ms 才完成展开发 `ready`；内核不等 `ready` 即分配给下一进程，下一进程可能因此最多等 10 ms。
- **发放顺序防倒退**：用过的 `ready`（**LIFO**，热 Worker 优先且多余的老化）> `releasing`（用过且 µs–10 ms 就绪）> 未用过的 `ready` > **最早建的** `loading` > 新建。此前全 LIFO 会拿到刚建仍在加载脚本的 Worker，导致加大池子反而无效；仅按状态不区分 `used` 时，预建冷 Worker 加载完报 `ready` 会压到队尾盖住已就绪或正在展开的热 Worker。
- **静置结算（`IDLE_MS = 30 s`）**：先 `onSettle()` 释放内存池大内存槽（`dropLarge()`），再结束全部用过的空闲 Worker，按上一轮同时在外的峰值 `peak`（钳在 `[workerPool, Math.max(8, workerPool)]`）补新建 Worker——让管道、`git` 等多 Worker 命令之后下一条命令开头就有足够预建好的 Worker；测试用 `KernelService.workerPool(true)` 立即触发。所有终止统一经 `WorkerPool.end()`，保留浏览器 100 ms 延迟。
- **在途 `exec` 竞态**：进程在 `exec` 途中被杀并释放 Worker 后，已发出的 `exec` 消息到达时 `!runtime && !script` 会被丢弃，但**其携带的 `memoryId` 仍须记入 `held`**（内存包装已进入该 Worker 堆）。
- **Worker 堆滞留共享内存（关键坑）**：
  - 空闲或仅跑短进程的 Worker **几乎不触发 GC**（实测 Node 300 次复用内单 Worker 堆里旧内存包装只增不减、最高 136 个；Chromium 实测稳态 6–8 块），单个 JS 包装即可拖死整块共享内存并占浏览器单页配额（Chromium ~120、WebKit 2 GiB 默认仅 ~23）。
  - **必须按内存 ID 去重记账，不可按每 Worker 包装数设限**：曾测每 Worker 限 4 个包装，导致每 3 次就换 Worker，Node `/bin/true` 循环提速从 **9.6× 掉到 2.5×**；按 ID 记账后，bash/管道/git 中循环的是同一批池内存，`pinned` 常驻 2–8 块。
  - **序号防乱序**：Worker 报 `ready` 时内核可能已发出下一条 `StartMessage`，须核对 `received` 序号只抹去此前记录。
  - **上限与排除项**：默认 `pinned = 16`、`pinnedBytes = 256 MiB`；超限或宿主拒绝分配内存（`MemoryPoolOptions.onRefused`）时立即结束持有的空闲 Worker，忙 Worker 标 `retire` 等归还时结束且不再计入 `pinned`（防一个长命进程反复清空池子）。`WorkerPool.inUse`（`Kernel.liveMemories()`）包含运行中进程**与内存池大内存槽**（防 >256 MiB 连续 fork 误杀复用 Worker），但**常规池内存仍计入 `pinned`**（偏保守）。
  - **`shareHeld: false` 仅作诊断开关**：阻止“仍有 Worker 堆挂着旧实例”的内存回池，Node `^40-` 一步新建内存由 **72 块暴增至 909 块**；在 WebKit 下耗尽单页 ~23 块额度且挡不住缺口 2（关复用亦在同处崩），不启用。
  - **其余按 isolate 缓存有界**：V8 按 isolate 缓存 Wasm 导入/导出包装，随模块数有界（非泄漏），正是同 Worker 复用后实例化快一个量级（bash fork 3.04 → 0.26 ms）的原因。
- **两条安全红线**（详述见 [kernel-review.md](security/kernel-review.md)，回归测试 `tests/integration/reuse.test.ts`）：
  1. **禁止借 Worker 全局跨进程泄内存（K3）**：运行时所有按模块名建的导入对象（`process.ts` `buildImports`、`dl.ts`、`wali` 表）必须无原型（`Object.create(null)`），且 `parseWasm` 拒收模块名/字段名为 `__proto__`/`constructor`/`prototype` 的导入与多内存映像（`ENOEXEC`）——此前导入 `"__proto__"."leak"` 可把已回池内存挂到 `Object.prototype` 供同 Worker 下个进程读写。
  2. **内核 `await` 之后复核内存归属（K14）**：系统调用等待期间线程算“安静”，被杀或 `exec` 后内存会立刻回池给别的进程；异步 `mmap` 醒来须复核 `task.exited || proc.mm !== mm` 否则返回 `NO_REPLY`，`fork` 在等待后须复核 `task.exited`，外部持内存方（显示/GPU/WebCodecs）必须 `Mm.hold()` 阻止回池。

## 内存池的清零

进程线性内存交付前须全零，但取用时整块清零曾占内核 `execve` 九成耗时（Node bash 循环均 4.3 MiB / 1.6 ms）。当前策略与坑：

- **两级池容量（按 `written` 字节而非总长度计）**：按 `written` 计是防 WebKit `^77-`（`rg`/`fd` 多线程）卡死的直接动因——256 MiB 线程预留块退出时实际仅写约 1 MiB，若按总长计会超 64 MiB 进不了常规池，迫使每个进程新建内存等 GC 触发卡死；改按 `written` 计后预留块一直在常规池循环，开/关 Worker 复用均 0 卡死（不依赖 Worker 复用）。
  - **常规池**：`written <= 64 MiB`（`POOL_MAX_MEMORY_BYTES`），至多 8 块、合计 128 MiB，超限先淘汰最大。
  - **大内存槽**：`64 MiB < written <= 1 GiB`，至多 **2 块**、合计 **1 GiB**（覆盖大进程连续 fork/exec），超限按 FIFO 淘汰最早入池者以留住刚退出的块；30 s 安静 `settle()` 与 `onRefused` 经 `dropLarge()` 清空。
- **空闲分片清零**：回池后经 `yieldMacrotask` 每次清 **256 KiB**（优先常规池再大内存槽），取用时挑剩余未清最少的一块当场补清（`wipedOnTake`），绝不交出半清内存。
- **只记写过区间（所有平台）**：`Mm.writtenRanges` 合并间距 `< 64 KiB` 的区间（至多 32 段），池子只清这些；`fork` 只复制 `Mm.liveRanges`（不含已 `munmap` 空洞）并清前主残留在复制外的 `Pooled.dirty`。
  - **有意安全取舍**：Wasm 无硬件页保护，野指针写到从未交出地址的字节**既不复制给子进程也不在回池时清零**——同盒后来的进程若读自己未映射野地址可能看到残留（仅限盒内）。
- **fork 复制与实例化次序（严防死锁与跨进程泄漏）**：
  - **被动数据段（所有常规程序）**：**先复制父 `liveRanges` + 清残余 `Pooled.dirty`，再 `new WebAssembly.Instance()`**。否则模块 start 函数 `__wasm_init_memory` 看到旧内容里恰为 `1`（“他线程正在初始化”）会永久自旋卡死（曾约十几轮复现一次）。
  - **主动数据段（`hasActiveData`）**：每次实例化都会覆写数据段，须先清 `Pooled.dirty`（[kernel-review.md](security/kernel-review.md) K21：防 start 跑在前主字节上；回归见 `tests/integration/reuse.test.ts`）→ 实例化 → 核对 `!task.exited` 后再复制父映像。
- **`PROT_NONE` 延后清零（`Mm.uncleared`，与 `mprotect` 交互见 [arm64-jit.md](arm64-jit.md)）**：匿名 `PROT_NONE` 映射交出时不零化，仅将落在 `written` 内的重叠记入 `Mm.uncleared`（待 `mprotect` 赋权、`mremap` 或覆写时才清；仍随 `liveRanges` 被 fork 复制、随 `written` 回池清零）；原本为零的区域在赋权前不进 `written`，使 Go ~1.15 GiB 预留堆在 fork 与回池时零开销。
- **WebKit 线程预留、`fork` 挑块与 `fit` 策略（`^40-` 教训）**：
  - `Mm.reserve(256 MiB)` 仅在 **WebKit**（`threadReserveBytes > 0`）非 WASI 进程**启动首个线程时**执行，**绝不可提前到 `exec`**——曾试过对可能开线程的映像在 `exec` 就预留再整块 fork 复制：Node 开启 256 MiB 预留跑 `^40-`（`http-cases.ts`）时 269 次大内存 fork 耗 ~40 s 复制、整步 46 → 66–71 s（RSS 9–13 GiB），改为首线程预留 + `liveRanges` 复制后 Node 复制降至 0.4 s、整步 28–33 s、RSS 1.3–1.4 GiB（三种复用配置一致）；WebKit 下该误改曾令同一步从 11.5 s 退化至 19–34 s、保守配置直接耗尽页面内存。预留部分未交出前不计入 `writtenRanges`，退出时若 `written <= 64 MiB` 照常回常规池循环。
  - **`fork` 取内存策略**（`src/kernel/mempool.ts`）：准入过滤 `size <= want`（拒绝把大块缩给子进程；不足部分由 `memory.grow` 长出，本就是零）。候选中当父进程 `want > 64 MiB` 时优先已有大块（避免撑大小内存），其次按**复制区间外残余最少**、再按**后台已清零最少**（`written - unwiped` 最小）排序——刻意把已预清好的块留给新映像（`exec`/`spawn`），勿按直觉改成“fork 也挑最干净的块”。
  - **新映像 `MemoryPool.acquire(…, fit)`**：WebKit 下（`threadReserveBytes > 0`）导入 `__wasm_thread_spawn` 的映像传 `'large'`，以及任意平台初始需求 `> 64 MiB` 时优先拿大块，其余传 `'small'` 把大块留给前者（Node 显式开启 256 MiB 预留模拟 WebKit 实测：`rg`/`fd` ×20 新建预留块 40 → 4–7、混合负载 40 → 6–8，剩下的源于退出时仍有线程在用户代码里、只能交 GC，关复用亦然）；WASI 传 `'exact'`（同样 `size <= want` 拿精确声明大小，受限时 `maxPages` 经 `stepDown()` 按档取整以利复用，长大后不再回池，非 `'exact'` 映像最后才拿 `'exact'` 还回的块）。

**取时清零 → 空闲时清零**（墙上 ms；Node 5 次中位数，Chromium 页 2 轮平均）：

| 负载 | Node 取时 | Node 空闲 | Chromium 取时 | Chromium 空闲 |
| --- | --: | --: | --: | --: |
| 宿主 `/bin/true` ×50 | 125.8 | 105.2 | 133 | 121 |
| bash `/bin/true` ×200 | 1043.6 | 701.1 | 1053 | 759 |
| 五段管道 ×20 | 400.4 | 282.2 | 478 | 303 |
| `git status --short` ×30 | 349.6 | 286.5 | 402 | 379 |
| Python fork ×20 | 205.3 | 133.2 | 282 | 141 |
| 内核 `fork` / `execve`（bash 循环均） | 2.23 / 1.27 | 1.10 / 0.58 | — | — |

## 浏览器数字、已知局限与待复验

- **Firefox / WebKit 参考数字**（工作站，`procstart-bench.mjs --modes page`，默认配置，ms，Firefox / WebKit；与前文云端容器不可横比）：新 Worker 12.3–23.2 / 4.3–7.6；宿主 `/bin/true` ×50 67.5 / 54.6（空闲 250 ms ×10 29.6 / 22.3）；bash `/bin/true` ×200 487 / 387.7；五段管道 17.8 / 13.1（×20 320.5 / 287.6）；`git status` ×30 273.8 / 196.6；Python fork ×20 67.9 / 96.1（隔 0.2 s 113.8 / 114.8）。池计数：Firefox 建 37 / 复用 1765 / `pinned` 11（100 MiB）；WebKit 建 25 / 复用 1777 / `pinned` 8（94 MiB）。
- **不做的优化**：静置补建的新 Worker 不“预实例化常用模块”——预实例化须配线性内存，反而增加 `pinned` 内存占用；静置超过 30 s 后的首条命令仍付 3–5 ms 首次实例化与 JIT 预热。
- **WebKit 已知风险（[architecture.md](architecture.md) 缺口 2、3、20 与 [testing.md](testing.md)）**：
  - Worker 复用把旧实例挂在共享内存上的时间窗从 100 ms 延长到“直到该 Worker GC”，无法根除缺口 2（工作站对照：`^77-` 默认 0/10 卡死对基线 1/10、`^40-` 默认 8/8 干净而关复用 1 崩 1 卡，故 WebKit 仍用默认复用）。
  - **缺口 20 未修**：开启 `workerReuse` 时杀一批进程后再并发起大量进程（`99-display-shell-tasks` 40 进程一步），约半数卡死在 `new WebAssembly.Memory({ shared: true })`（关复用 0/55 但起进程慢 2.6–4.4×）。
  - **分配次序红线**：启动/`fork`/`spawn` 必须**先申请线性内存、再申请系统调用通道**（见 [testing.md](testing.md)），确保 WebKit 额度见底先触发 `MemoryPool` 清空与 GC 重试而非崩页。
- **Firefox 未完成的复验（[architecture.md](architecture.md) 缺口 9）**：Worker 复用已把 bash ×200 的 `terminate()` 从 ~400 降到 0，但 Firefox 延迟拆除对照尚未执行。**可执行复验条件**：3 核工作站镜像 `h5box-playwright:1.63-all`、一次一个容器，另开两个忙循环把负载推到 5–10，同组核上轮流对默认（不设 `WORKER_REUSE`）、保守（`{"shareHeld":false,"pinned":2}`）、关掉（`false`）三种配置各跑 30 遍 `run.mjs` 自身步骤，再在默认配置下将 `src/kernel/worker.web.ts` 的 `TERMINATE_DELAY_MS` 设为 0 跑 30 遍，核对 `Target crashed` 与宿主 `dmesg` 的 `DOM Worker … segfault … libxul.so`。在证实 0 次内容进程崩溃之前，`TERMINATE_DELAY_MS`（100 ms）与 `src/api/link.ts` 的 `SHUTDOWN_GRACE_MS`（300 ms）**均不可删**（后者须在前者证实可删后再单独对照）。需要对比配置时，`tests/e2e/run.mjs` 支持 `WORKER_REUSE=<JSON>`（经 `?reuse=` 透传给演示页与 `window.boot`；自带参数的网关/frame 步骤保持默认）。
