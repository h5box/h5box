# 用 JSPI 的栈取代“一个线程一个 Worker”：可行性与收益（调研）

> 状态：调研（2026-11-29），未改产品代码。11-29 定不立项；12-07 用户拟做“同线程 box”（免跨源隔离头、去掉 just-bash 取代精简 box、只做命令行），因无 JSPI 浏览器会失去退路，**等用户想好再说**（[status.md](status.md) 路线图）。原型脚本与用法见 [prototypes/jspi-threads/](../prototypes/jspi-threads/README.md)。
> 实测口径：本文数字均测于本机（4 核 15 GB 云端容器）、Node 24.22.3（V8 13.6）与 Playwright 无头 Chromium 158，单次运行量级；Firefox、WebKit 本机未装，凡仅 V8 量过者均标明。

## 结论与取舍

**一句话**：可行，但是“多一种运行方式”，**不能取代现有每线程一 Worker 模型**。把全部进程、线程放进内核线程（每线程一条 JSPI 栈），原型（无 `demo/apps`）零改内核源码即可跑通 356/372 个集成用例（正式落地仍须改内核通道与记账），换来**不要跨源隔离**、不要进程 Worker、系统调用快 2–5×、睡着进程 3.5 MB → 0.2 MB；代价是失去并行（`cpu 4` 慢 4×）、失去 JS 可执行文件（Node.js 运行时）以及“他线程置信号字”的抢占路径。

- **保留现有模型不动**：现有模型在进程启动与系统调用上已不慢（[process-start.md](process-start.md)、[architecture.md](architecture.md)“浏览器差异”），且独有的并行、Node.js 与图形/声音共享内存正是 box 卖点；只要现有模型还在，就须长期维护双套运行时与测试，为 Worker 存在的兼容机制（Worker 池与堆驻留内存记账、`RELEASED` 协议、Firefox 100 ms 延迟 terminate、`waitAsync` 探测与辅助 Worker、各 Worker 时钟对齐、V8 `growthSeen`、WebKit 线程预留，见 [architecture.md](architecture.md) 缺口 2/9/11/13/19）一条都删不掉。
- **唯一有独立价值的形态（方案 A：同线程内核）**：面向拿不到跨源隔离的页面（不发 COOP/COEP、或 Firefox/Safari 不认 `Document-Isolation-Policy`），用同线程真内核替代 [lite.md](lite.md) 的模拟 shell，跑真的 BusyBox、bash、git、Python；不含 Node.js、显示、GPU、声音（及默认关的 `arm64`），线程不并行。
- **被否决的方案**：
  - **进程内线程用栈（进程仍为 Worker）**：仍需共享内存、丢进程内并行，且同 Worker 多线程不能 `Atomics.wait` 只能 `waitAsync`（唤醒几十 µs，比现状慢），除带 GIL 的 Python 外无受益者。
  - **N 个 Worker 各带一批线程**：与上条一样仍需共享内存、阻塞调用也只能走 `waitAsync`（唤醒几十 µs，比现状慢），且 Wasm 实例与栈不可跨线程迁移、线程钉死在创建 Worker，两边代价全占。
  - **隔离页上把小进程塞进内核线程（混合）**：同线程提速大头来自省编解码而非 JSPI（见下），代价却是饿死、记账与双路径组合测试。
  - **全程序 Asyncify 替代 JSPI**：现仅 fork/setjmp 导入处展开；扩到全部阻塞导入体积增 +25%–70%、慢 30%–76%（[gui.md](gui.md)），每次切换还按栈深展开/倒带。
- **现有模型可直接拿走的顺带发现**：(1) 热内核调用改定长返回可省编解码——`K.getids` 当前仍回 11 字段对象（`src/kernel/sys/process.ts`，往返 2.9 µs，对比 1 B `write` 仅 1.1 µs；`K.fstat_fixed` 已定长化）；(2) `tests/integration/dl.test.ts` 里线程停在 `memory.atomic.wait` 指令的用例隐含依赖别的 Worker 唤醒。

## JSPI 语义、浏览器约束与原语实测

### 规范暗坑与引擎差异

- **每次调用必挂起**（规范 2024-12 起对非 Promise 返回值同样 `PromiseResolve` 并让出一轮微任务）：实测返回数字的 `Suspending` 导入 132–155 ns vs 普通导入 5.5–5.8 ns，且期间确有别的微任务运行 → **非阻塞系统调用绝不可直接走 `Suspending`**。
- **挂起栈上禁含 JS 帧**：`promising` 与 `Suspending` 间只要夹一帧 JS 即抛 `WebAssembly.SuspendError`（返回数字亦抛）；绕法是中间 JS `await` 另一 `promising` 调用，代价是多一条栈。
- **协作式、单线程绑定**：仅在导入处换栈，无抢占、无并行；单栈算个不停会冻住内核、定时器与其他进程。
- **异常与 `shared/unwind.ts`**：导入 Promise reject 在挂起点抛入 Wasm；`unwind.ts` 的陷入错误对象在挂起栈上（同步抛、直接拒、跨任务拒）均不被 `catch_all` 接住，普通 `Error` 均被接住（实测）。
- **非跨源隔离页仍可建共享 `WebAssembly.Memory`**：非隔离页虽无全局 `SharedArrayBuffer`，但按 HTML 规范仍可建共享 `WebAssembly.Memory`（仅 `postMessage` 跨线程抛 `DataCloneError`），`buffer.constructor` 及本线程 `Atomics`/`waitAsync` 照常；Chromium 158 实测页与 Worker 均通（见下表 `uni-plain`），故现有共享内存二进制在同线程下无需改写。Firefox/WebKit 仅读源码未实测；退路是在 `src/wasm/module.ts`（第 527 行 flags 字节 `0x03 → 0x01`）改一字节为非共享导入（原子指令照常，仅 `memory.atomic.wait` 陷入），但每次 `memory.grow` 会使旧 `ArrayBuffer` 脱钩，须通查跨 `await` 持有的视图。

| 维度（2026-11-28/29 核对） | Chrome / Edge | Firefox | Safari | Node.js |
| --- | --- | --- | --- | --- |
| 默认可用 | 137（含 Android） | 153（含 Android） | 27（含 iOS 27） | 25.0；24.20 LTS（24.0–24.19/23 须 `--experimental-wasm-jspi`；22 仅旧接口） |
| 栈实现与上限 | 每条预留 984 KB（按深度提交、前后保护页、池化；可增长栈仍实验）；本机 Linux `vm.max_map_count = 65530` 下 2 万条没事（+5.96 万映射，每条 3 个），**3 万条渲染进程直接崩（`src/wasm/stacks.cc` 分配失败即 `FatalProcessOutOfMemory`，不可接住）** | 每条 1 MiB、8 条一组；**单线程上限 2 GiB（约 2000 条）**，超限报 `too many continuation stacks` | **无独立栈**：挂起时把 `promising` 到挂起点栈帧拷到堆上，恢复拷回（`EvacuatedStack.cpp`，代价随栈深涨，源码推断未实测） | 同 V8；24.22 实测 10 万条没事 |
| 挂起代价与栈深关系 | 常数（实测与深度无关） | 未量 | 随栈深增长（推断，未量） | 同 V8 |

- **上游提案边界**：JSPI 2025-04 进 Stage 4、2026-06 投票进 Stage 5（规范合并 PR 未合，Interop 2026 三家满分）。**核心栈切换提案**（`cont.new`/`resume`/`suspend`/`switch`）在 Stage 3（V8 实验标志、SpiderMonkey 部分、JSC 无，均无上线时间），且续延一次性不可复制（fork 仍须 Asyncify）、仍禁穿 JS 帧，只省微任务队列开销，不必等；shared-everything threads 在 Stage 1 无浏览器实现。

### 原语与空 Worker 实测（E1 `micro-bench.mjs`、E2 `worker-cost.mjs`，2026-11-29）

| 项 | Node 24.22（V8 13.6） | Chromium 158 页面 | Chromium 158 Worker |
| --- | --: | --: | --: |
| 普通导入 / `Suspending` 返回数字（照样挂起） | 5.5 / 155 ns | 5.7 / 135 ns | 5.8 / 132 ns |
| 挂起在已兑现 Promise / `scheduler.yield()` | 0.16 µs / — | 0.14 / 3.8 µs | 0.15 / 3.1 µs |
| 挂起到下一任务（Node `setImmediate`；浏览器 `MessageChannel`）/ 只等该任务 | 2.1 / 1.7 µs | 6.6 / 5.8 µs | 5.0 / 4.8 µs |
| 不挂起 `promising` 调用 / 仅 `await` | 0.68 / 0.06 µs | 0.42 / 0.03 µs | 0.44 / 0.04 µs |
| 并发挂着 1 万条栈：建一条 / 恢复一条 | 5.3 / 1.0 µs | 9.2 / 1.3 µs | 10.1 / 1.3 µs |
| 两条栈互相叫醒，一次切换 | 0.20 µs | 0.16 µs | 0.15 µs |
| 挂起栈 PSS（每条）：浅 / 1k 层 / 10k 层 | 4.8 / 64 / 628 KB | — | 5.0 / 65 / 629 KB |
| 1 万层深处挂起比只调用多花 | 0（26.0 vs 26.0 µs） | — | 0.1 µs（24.0 vs 23.9 µs） |
| 栈溢出 | `RangeError` 可接住 | 同 | 同 |
| 最空循环每圈：不查 / 读信号字 / 计数 / 计数 + 4 ms 切片（每 2²⁰ 圈看钟） | 0.36 / 0.68 / 0.53 / 0.53 ns | 0.36 / 0.45 / 0.46 / 0.47 ns | 0.35 / 0.42 / 0.45 / 0.48 ns |

- 递归上限与线程主栈同量级（小函数页内 1.55 万 vs 1.5 万层，Worker 7.6 万 vs 14.4 万层）。
- **对照 E2 空 Worker（Chromium 158）**：起一个到首条消息中位 **5.3 ms**（最大 9 ms；16 个共 48 ms）；堵在 `Atomics.wait` 的空 Worker 每个占 **2.7 / 2.5 / 2.5 MB**（16/64/256 个时）加一条系统线程；双 Worker 共享字换手每次都睡 **12.8 µs**，先空转 4000 次（通道做法，另有空核）**0.18 µs**。一条挂起栈比空 Worker 省 ~500× 内存、快 ~500× 创建，换手快 ~80× 睡醒、持平空转且不占核。

## 原型实测与踩出的坑

原型 `prototypes/jspi-threads/uni/uni.mjs`（879 行，零改内核源码）与 `uni/fuel.mjs` 实现机制见 [原型 README](../prototypes/jspi-threads/README.md)。

- **现有集成测试原样跑（2026-11-29，无 `demo/apps`）**：`tests/integration/*.test.ts` 现有方式跑 60/177 组全过 **372 例**（170 跳过，2m28s）；原型过 **356 例**（4m30s，多出为超时用例）。未过 16 例分四类：定义做不到 4（JS 可执行文件 3、`dl.test.ts` `memory.atomic.wait` 1［跳过免永久卡死］）、靠他线程观察 5（`limits.c` CPU 时钟、用户态被杀 2、任务管理器自转 1、`dl.test.ts` 库循环收信号 1［跳过免卡死］）、测 Worker 机制 5（stats 3、Worker 时钟校准 1、池回收 1）、原型权宜 2（16 层库重放、编译线程归属）。**除去原型两处权宜外，0 例是内核或程序语义错了**（未过项要么是同线程模型定义给不了的，要么是内核靠“别的线程”做的记账、观察、叫醒须换做法）。**已验证无碍（原最担心项）**：Asyncify fork 展开/倒带、信号处理函数 `siglongjmp`、C++ 异常跨挂起点与 `std::terminate`、execve、255 共享库与跨库异常、Worker 池复用协议。

**E3 对照负载（`uni/bench.mjs`，2026-11-29，5 遍中位数；本机并发负载噪声三四成，看倍数）**——Chromium 158（内核在专用 Worker，`uni-plain` 为同原型跑在**非跨源隔离页**）：

| 负载 | workers | uni | uni-plain |
| --- | --: | --: | --: |
| 一次系统调用往返（`getppid`）/ `write` 1 B 到 `/dev/null` | 2.89 / 1.12 µs | 0.54 / 0.53 µs | 0.62 / 0.54 µs |
| tmpfs 写再读（64 KiB）/ 双进程管道（64 KiB） | 439 / 322 MiB/s | 946 / 792 MiB/s | 882 / 663 MiB/s |
| fork + exit + wait / 宿主连起 `/bin/true` / shell fork+exec `/bin/true` | 0.98 / 1.66 / 2.38 ms | 0.50 / 1.41 / 1.81 ms | 0.66 / 1.85 / 1.93 ms |
| `seq 1 200000 \| grep 7 \| wc -l`（3 进程，~32 万次调用） | 469 ms | 231 ms | 247 ms |
| `threads`（4 线程各加 2 万次 + futex 汇合） | 4.1 ms | 2.0 ms | 1.9 ms |
| 空转 2 亿圈：1 线程（`cpu 1`）/ 4 线程（`cpu 4`） | 288 / **309** ms | 292 / **1169** ms | 301 / **1175** ms |
| 旁有计算进程时起 `/bin/true` | 0.6 ms | 1.3 ms | 1.1 ms |
| 睡着进程（`sleep 1000`，32 个时每个） | 3.5 MB + 1 系统线程 | 0.2 MB，无线程 | 0.2 MB |

- **Node 24.22 同进程对照**：往返 3.27 → 0.92 µs，`write` 1 B 1.16 → 1.02 µs，tmpfs 411 → 1503 MiB/s，管道 351 → 879 MiB/s，fork+exit+wait 1.35 → 0.85 ms，shell fork+exec 2.81 → 2.13 ms，三段管道线 538 → 350 ms，`threads` 6.2 → 3.2 ms，`cpu 4` 310 → 1153 ms。
- **读表三要点**：
  1. **快来自省编解码与 Promise，而非“省换线程”**：初版全走通道编解码时往返与 Worker 持平（Node 3.0 vs 3.3–3.6 µs），管道线反慢近一倍（0.80–0.85 s vs 0.44–0.52 s）；补上按引用直调（`UniSys.direct`）和 `PipeEnd` 同步快路（现 `src/kernel/pipe.ts` `read`/`write` 恒 `async` 返回 Promise）后，往返才降至 0.5–0.9 µs，32 万次调用中真正挂起由 32.8 万次降至 ~1000 次。
  2. 原型未做 Wasm 垫片，每次调用仍多付 ~0.13 µs 必挂起，上表 `uni` 偏保守；起进程只省 15%–50%，因 Worker 复用后大头已在实例化、拷内存与装映像（[process-start.md](process-start.md)）；进程总数仍受单页 Wasm 内存额度限制（Chromium 124 块、WebKit 虚拟地址上限，[architecture.md](architecture.md) 缺口 3）。
  3. 计算密集的管道线会因无并行反慢（上表三段管道线快一倍是因单进程算量小、往返占大头）；旁有计算进程多等 0–1 个时间片。

**时间片开销（`uni/slice-cost.mjs`，Node 24.22 同线程下 7 遍交替中位数，目标 0.25 ms 查钟 / 满 4 ms 让出）**：`cpu 1` 283 → 286 ms（+1.1%）、`wc` 16 MiB 66.8 → 69.5 ms（+4.2%）、`grep -c` 16 MiB 98.5 → 104.9 ms（+6.5%）、`sort` 2 MiB 1030 → 1098 ms（+6.5%）、`seq 1 2000000` 63.5 → 72.0 ms（+13.4%）。

- **计数定额不可为常数**：`tests/programs/growrace.c` 每圈 4096 语句，固定 65536 圈时 0.35 s 才查一次钟、80 次空转交接超 20 s；改按上次耗时折半/加倍（目标 0.25 ms）后 0.44 s（Worker 0.15 s）。**靠空转等他线程的程序必然慢**（每次交接至少等一个时间片，80 × 4 ms）。原型用文本格式改写会丢 `dylink.0` 故跳过 `.so`（正式应在 `prepare-wasm.mjs` 二进制改写）。
- **系统调用侧亦须防微任务饿死**：仅靠循环头计数不够——系统调用侧须每 **32 次**调用看一次钟，连跑满 **4 ms** 同样让出一个宏任务（对应 `prototypes/jspi-threads/uni/uni.mjs:119-124` `due()`），否则密集同步或仅经微任务衔接的系统调用循环仍会永久饿死定时器、页面消息与 `^C`。
- **原型暴露的三个架构坑**：
  1. **适配层“重放”撑不住三类写法**（一天内全撞上）：读钟重算截止（`nanosleep` 永睡不完）、吞异常转报错（`dlopen` 吞掉 PENDING 哨兵致孤儿请求并判进程死亡成僵尸）、`finally` 再调内核（`dlopen` 的 `dl_sync` 撞上未答请求）。
  2. **`src/shared/unwind.ts` 的 `reason` 是模块级单槽**：同线程下栈抛出到捕获隔微任务会被别栈覆盖，须按线程保存并在首层 JS 当场记下。
  3. **内核隐含约定“他线程本地等待返回必经运行时 JS”**：`kernel/dl.ts` 靠它同步库（漏返回路径报 `table index is out of bounds`）、内存复用靠通道状态字判安静、`kernel/acct.ts` 靠 10 ms 采样状态字计 CPU；同线程下仅在让出点可见，含义全部改变。

## 硬约束、改动面与待拍板

### 七条硬约束（前三条由模型定义决定，改不掉）

1. **无并行**：栈不可跨线程，`cpu 4` 慢 4×，管道、`make -j`、ffmpeg、git 预读线程全轮流跑。
2. **无 JS 可执行文件**：`src/nodejs/` 同步 API 与原生库依赖 `Atomics.wait`，JS 帧不可挂起；若把它留在独立 Worker 里又仍需共享内存，因此**在不隔离的页面上任何办法都跑不了** → 同线程 box 无 node、npm、Vite。
3. **单栈独占整线程**：算个不停或密集系统调用不让出宏任务（须配循环头计数与系统调用侧每 32 次/4 ms 让出）均会冻住内核、定时器、回显与 ^C，响应延迟为“计数周期 + 4 ms”；**必须拒绝执行无循环检查的二进制**（`--no-signal-poll` 或未预处理 WALI 程序，否则连 `SIGKILL` 也送不到）；程序内 `memory.atomic.wait` 指令会永久堵死整线程（普通 WALI 二进制仅内存初始化有一条单线程不真等，真遇须预处理改写成导入）。
4. **栈上 JS 帧的 4 处已知点**：信号处理函数与 Asyncify 倒带（经 `promising` 调，处理函数因此在自己的 JSPI 栈上、可以在里面等内核而不因夹在运行时 JS 帧下抛 `SuspendError`，代价是另占栈槽）；`src/runtime/dl.ts` 给库的 `signal_poll` 导入是 JS 闭包（库循环让不出）；`src/runtime/process.ts` 的 `h5box.call_side`（CPython 调原生扩展的 JS 蹦床，其下任何阻塞调用必 `SuspendError`，须改 Wasm 蹦床才能跑带原生扩展的 Python）；日后每增 JS→Wasm 回调均须审此项。
5. **引擎栈上限与失败模式**：Chromium 超 `vm.max_map_count` 渲染进程直接崩（`FatalProcessOutOfMemory`）、Firefox ~2000 条报错、Safari 每次挂起拷栈；默认 `DEFAULT_TASKS = 256`（`src/kernel/limits.ts`）须内核硬守（信号处理函数另占栈）；Safari 拷栈决定非阻塞调用绝不可走 `Suspending`。
6. **CPU 记账重写**：`src/kernel/acct.ts` 每 10 ms 采样状态字在同线程下永远看到“不在跑”（`limits.c` CPU 时钟、`RLIMIT_CPU`、`cpuMs` 全错），须改在换栈处记。
7. **禁放页面主线程**：同线程指内核 Worker 内——主线程上 Chrome 禁同步编译 >8 MB 模块（`dlopen` 同步编）、OPFS 同步句柄仅 Worker 可用、且时间片即主线程长任务。

### 正式落地改动面（核对当前源码）

1. **适配层改可挂起双驱动**：当前 WALI 进程运行时同步阻塞点为 5 处（`shared/channel.ts` 的 `call`/`sleep`/`park`、`wali/syscalls.ts` 的 futex、`dl.ts` 登记表锁；另 `src/nodejs/`、`src/gpu/ring.ts`、`src/arm64/engine.ts` 也直接用 `Atomics.wait`，`src/shared/wait-async.ts:41` 的辅助 Worker 仅用于跨 Worker 兜底、同线程不用）。须改同一源码双驱动（如生成器/async，Worker 同步驱动、同线程异步驱动；先量生成器给现有模型添的开销），现规模为 `src/runtime/wali/*.ts` **3,146 行**（不含 `structs.ts` 为 2,824 行）/ **234 处**内核调用、`src/runtime/dl.ts` **9 处**、`src/runtime/process.ts` **12 处**；WASI 运行时除薄封装 `src/runtime/wasi.ts`（**286 行 / 15 处**）外，真正的同步 preview1 实现在与 `src/nodejs/bindings/wasi.ts` 共用的 **`src/shared/wasi.ts`**（**957 行 / 43 处**，且 `src/kernel/kernel.ts:1200` 为 WASI 直接 `new SharedArrayBuffer(WASI_SHARED_BYTES)`，非隔离页无全局 `SharedArrayBuffer` 会抛错，须免 SAB 或改普通缓冲）；`src/arm64/{runtime,syscalls}.ts`（627 + 710 行 / 15 + 8 处）与 `src/runtime/worker-main.ts:51`（仅 `ARM64_DEPS` 的 1 处 `K.host_time`）随 `arm64` 列为同线程不支持项（若日后纳入须一并改写）。
2. **导入前加 Wasm 垫片**：按签名生成小 Wasm 包装先调普通 JS 导入（5–6 ns），仅需等时才调唯一 `Suspending` 导入——省去 130–155 ns 必挂起、避开 Safari 拷栈、且非阻塞路径下有 JS 帧不出错。
3. **循环头改计数与 `wait` 改写**：`tools/prepare-wasm.mjs` 的 `addSignalPoll` 加计数模式并把 `memory.atomic.wait` 改写为导入；若两模式共用一份二进制，已发程序包须重新预处理（不重编），Worker 信号送达由“下个循环头”变为“至多一计数周期”（中位 0.15–0.7 ms 主要在跨 Worker 往返，[architecture.md](architecture.md)“信号送达不做系统调用的线程”，须实测）。
4. **内核抽象双通道**：`Task.server`（`SyscallServer`，7 个方法）现被 `src/kernel/` 下 **7 个文件**触碰（`acct.ts`、`dl.ts`、`kernel.ts`、`lease.ts`、`service.ts`、`sigpoll.ts`、`sys/spawn.ts`，其中 `lease.ts:129`、`sys/spawn.ts:472`、`kernel.ts:532` 还直读 `server.channel`）。抽接口后同线程实现免 SAB、按引用传参（定字节数组拷权）、内置调度（循环头计数加系统调用侧每 32 次/4 ms 防微任务饿死让出）与换栈记账、`exitThread` 叫醒 `pthread_join` 改走 JS futex 队列而非 `Atomics.notify`、按引擎封顶任务数、旁路 `growthSeen`、Worker 池与**只读文件租约 `lease.ts`**（`src/runtime/wali/syscalls.ts:160` 本就支持 `sys.leases` 为空，且同线程无需租约），并适配 `stats`（`kernel.ts:532`）与 `K.wait_events`（`sys/spawn.ts:472`，仅 JS 可执行文件使用，免直读 `channel.hdr`）。
5. **动态装载、入口与测试**：改 `dl.ts` 的 `signal_poll` 闭包与 `h5box.call_side` Wasm 蹦床；`src/api/isolation.ts` 增 JSPI 分支、`boot()` 返回实例增新 `mode`（对照 `H5Box.mode`/`LiteBox.mode`，入参同 `fallback`）并对不支持接口（JS 可执行文件、显示、GPU、声音、`arm64`）报 `EOPNOTSUPP`；集成增同线程道、浏览器三家增非隔离页道。

### 动手前待拍板与推荐分步

- **待拍板**（对照 12-07 意向与 [status.md](status.md)）：
  1. **非隔离部署值不值得多养一套同线程内核**：现有 Worker 模型去不掉，引入 JSPI 同线程本身就是**两套**内核运行方式；12-07 用户倾向免隔离头、删 `just-bash` 精简 box、只做命令行，**待定**：去掉 `just-bash` 后无 JSPI 浏览器失去回退以及同线程命令行边界（无 Node.js/显示/GPU/声音/`arm64`、无并行、计算拖慢交互）是否接受（若再保留 `just-bash` 作无 JSPI 兜底，则是 Worker + JSPI + `just-bash` **三套**）。
  2. 循环头计数：**与 Worker 共用一份二进制**（重预处理已发包、微调 Worker 信号时机）还是**同线程另备一份包**（多一份下载与构建线）。
  3. 适配层双驱动对现有模型系统调用往返的**性能退化预算**（建议 **≤ 3%**，超则不合）。
- **分步与门禁**：**步 0** 工作站补量三家与真程序（下节）→ **步 1** `prepare-wasm` 计数与 wait 改写（现有回归全绿、上文时间片负载三家复测、信号延迟不变）→ **步 2** 适配层双驱动仅接同步驱动（回归全绿、往返不超预算）→ **步 3** 内核第二通道/调度/记账/垫片（Node 同线程集成测试除 JS 可执行文件、`arm64` 与并行断言外全过）→ **步 4** 浏览器 `boot()` 新模式与非隔离页/frame 三家 e2e → **步 5** `dl.ts`/`call_side` 与非隔离页跑通 `dl`/`cxx`/NumPy。

## 未查实与待实测

- **Firefox、WebKit 零实测**：E1/E2/E3 脚本均支持 `--browser firefox|webkit`，需在工作站补跑，重点看 JSC `suspendAtDepthUs` 随栈深曲线、Firefox 到 2 GiB 上限是否干净报错及报错点、两家“必挂起”开销（真 Safari / iOS 另论）。
- **非隔离页建共享 `WebAssembly.Memory`**：仅 Chromium 158 实测通过，Firefox/WebKit 仅查规范与源码。
- **真程序未测**：本机无 `demo/apps`，BusyBox/bash/git/Python/SQLite 对应的 117 组集成测试两边均跳过（356/372 仅覆盖内置测试程序与 toolbox）。
- **垫片与生成器仅设计未实现**：5–6 ns 是普通导入数非垫片数，生成器对现有模型的往返开销未量。
- **计数检查对现有模型的影响**：仅在同线程测过 toolbox 与空循环，未复测 [architecture.md](architecture.md)“信号送达不做系统调用的线程”里的 Lua、`sha256sum`、`gzip`、`git gc` 以及 bash 与 Worker 侧信号延迟。
- **系统界限与长稳未测**：Chromium 3 万条崩点测于 Linux `vm.max_map_count = 65530`，其他 OS 界限与 Chrome Android 未测；长跑挂起栈 GC/归还、`frame` 模式均未测。
- **核心栈切换提案**无任何浏览器给出上线时间。

## 来源

均于 2026-11-28/29 核对（标“实测”出自 E1/E2/E3 脚本；标“源码”仅读源码未运行验证）：

- **规范与兼容**：WebAssembly proposals 阶段表（https://github.com/WebAssembly/proposals/blob/main/README.md ）；JSPI 规范文本与 Overview（https://github.com/WebAssembly/js-promise-integration/blob/main/document/js-api/index.bs 、https://github.com/WebAssembly/js-promise-integration/blob/main/proposals/js-promise-integration/Overview.md ）；核心栈切换提案 Explainer（https://github.com/WebAssembly/stack-switching/blob/main/proposals/stack-switching/Explainer.md ）；HTML 规范（非隔离页共享内存）与 threads 提案；MDN browser-compat-data `webassembly/jspi.json`、Firefox 153 / Safari 27 / Node 24.20 & 25.0 发布说明、Interop 2026。
- **引擎源码核对**：V8 `src/flags/flag-definitions.h`（`wasm_stack_switching_stack_size`）、`src/wasm/stacks.cc`（保护页、分配失败即 `FatalProcessOutOfMemory`）、`src/flags/feature-flags.h`（`growable_stacks`、`wasmfx` 仍为实验特性）；Firefox release 161 `modules/libpref/init/StaticPrefList.yaml`（`javascript.options.wasm_cont_stack_size` = 1 MiB、`wasm_cont_stack_max_vmem` = 2 GiB、`wasm_js_promise_integration` = true、`wasm_stack_switching` = false）；WebKit `Source/JavaScriptCore/runtime/EvacuatedStack.cpp`（栈帧拷到堆上、恢复拷回）。
- **先例**：BrowserPod 架构文（目前仍为每进程/线程一 Worker，仅提将来可用 Promise Integration 在单 Worker 复用多线程，https://github.com/leaningtech/labs `sites/labs/src/content/blog/browserpod-deep-dive.mdx`）；Kandelo（同形内核，设计表记 JSPI 不覆盖 fork 续延，https://github.com/Automattic/kandelo ）；Emscripten（pthreads 线程即 Worker，`-sJSPI` 自 6.0.8 稳定，fiber 仍仅 Asyncify）；Pyodide JSPI 两篇（聚焦 JS 帧与线性内存栈）；CheerpJ（Java 线程在单浏览器线程上轮流）。
- **仓内相关**：[architecture.md](architecture.md)、[process-start.md](process-start.md)、[gui.md](gui.md)、[lite.md](lite.md)、[limits.md](limits.md)、[browser-capabilities.md](browser-capabilities.md)。
