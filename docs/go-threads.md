# Go 程序在盒里上真多线程：要改哪些地方（摸底）

> 12-06 只读摸底，基于 Go 1.27.4 源码、上游主干 `0ef6ddc5`（下称“主干”）及公开 issue/CL；未编译 Go 工具链、未跑原型，工作量为 12-06 估计，标“推测”者无源码或实测支撑。文内 Go 路径从 `src/` 算起，本仓路径从仓根算起；实测数字引自 [go-wasm.md](go-wasm.md)。此后内核已落地 WASI preview1 与 `wasi-threads` 直跑（[wasi.md](wasi.md)），Go 多线程原型暂缓。

## 结论与路线取舍

**可行且不必先改 Go 编译器与链接器**：Go Wasm 后端单线程不是 ABI 做不到——`SP`/`CTXT`/`g`/`RET0–3`/`PAUSE` 8 个“寄存器”是模块自带可变全局量（每线程一实例天然各有一份），goroutine 栈与现场全在线性内存，切协程（`gogo`）整条 Wasm 栈退回 `wasm_pc_f_loop` 后按 `PC_F`/`PC_B` 重入，可跨线程迁移。真正堵住多线程的是运行时（单线程锁/CPU 钳 1/不起线程/普通读写原子）与链接器输出全主动数据段，均可绕开：原子操作先走 `//go:wasmimport` 再由后处理换成 `0xFE` 指令，主动数据段由内核 `exec` 写一次，线程与等待复用内核现有 `wali.__wasm_thread_spawn` / `SYS_futex`。**最大风险是仅有协作式抢占**：Wasm 无异步抢占，无函数调用的长循环会拖住多线程 GC 停世界（同 Go 1.14 前原生）。

**推荐路线（先 A 后 B，共用 GOOS 无关的“线程核心”）**：

| 维度 | A：`wasip1` + 线程 | B：`linux/wasm32`（WALI） |
| --- | --- | --- |
| 系统调用与能力 | WASI preview1 + 少量 `wali.*`（线程、futex、mmap 等）；支持并行计算/文件/时钟，无真网络、`os/exec`、信号、`--watch` | 全部 `wali.SYS_*`；完整网络（epoll）、`os/exec`、`os/signal`、inotify（`--watch`） |
| 指针与现成程序 | Go 指针 8 字节 / 地址 32 位，传内核结构须手排；有官方 `wasip1` 构建者（如 TS 7）不改源码重编即并行 | 4 字节指针直接对齐 WALI（x86-64 布局 + 32 位指针，可用 WALI clang 跑 `cgo -godefs` 生成）；用 `golang.org/x/sys/unix` 者须配自备版 |
| 工具链与 1.28 节奏 | 原型改 Go 1.27.4 `src/` 可能免重编工具链（Go 1.20 起标准库从源码编，推测）；正式补丁等 Go 1.28 免 `*_wasmx` 改名返工（省 1–2 人周，推测） | 须等 1.28 `wasm32` 且必须重编工具链 |
| 规模与半年维护（12-06 估） | 首版 5–8 人周（Go 1–1.5 K 行 + 本仓 1.5–2 K 行，原含已落地的 ~1 K 行 WASI 人格）；每半年跟上游 3–5 人日 | 在 A 之上再 8–12 人周；每半年再加 5–10 人日（重生成 `syscall`/`golang.org/x/sys/unix` 并跟运行时） |
| 回馈上游与主风险 | 仅原子指令有望回馈（与 ABI 无关，`wali.__wasm_thread_spawn` 属本仓约定，推测）；两套人格并存且 WASI 能力缺口补不回 | 几乎无法回馈（WALI 非标准，推测）；规模大、信号模型改动深 |

**上游动向（补丁须长期自维）**：
- `golang/go#28631`（Wasm 线程，2021-06 起 NeedsDecision/Unplanned，挂 WIP CL 463743，最后活动 2024-05-20，+601/−321 行：汇编器 ~200 行 `cmd/internal/obj/wasm/{a.out.go,anames.go,wasmobj.go}` 加 `0xFE` 指令、原子改汇编 ~340 行 `internal/runtime/atomic/{atomic_wasm.go,atomic_wasm.s}`、链接器 ~50 行 `cmd/link/internal/wasm/asm.go` 改为导入共享内存，**未改主动数据段**）、`#71134`（异步抢占，Unplanned）；主干 `0ef6ddc5` 仍全单线程。预计 2027 年内上游不出 Wasm 线程（推测）。
- `golang/go#63131`：主干已有 `wasip1/wasm32`（4 字节指针，19 个 `*wasm32*` 文件，共用部分改名 `*_wasmx*`，逻辑 PC 排在 4 GiB 顶端、内存上限 = `runtime.text / 64 KiB`；按半年一版预计随 Go 1.28 / 2027-02 发，推测）。TS 7 末版 `go.mod` 已标 `go 1.26`，半年一次跟进躲不掉。
- 其余路线不解此题：`GOWASM=stackswitch` 主干写明“单线程无锁”且浏览器未实现（[jspi-threads.md](jspi-threads.md)）；`#76775` `wasiOnIdle` 为 WASIp3；TinyGo 用单线程 Asyncify；未见公开多线程 Go-Wasm 分支。

## 关键约束与本仓缺口

**Go 侧不直观约束**：
- **调用约定与循环头轮询冲突**：普通 Go 函数签名为 `(i32 PC_B) -> i32`，函数体是大 `loop + br_table`（基本块跳转回 `loop` 头），表下标 `PC_F = 0x1000 + 函数号`。① 内核调线程入口 `fn(tid, arg)` 会被普通 Go 函数把 `tid` 误当 `PC_B`，必须用专用汇编入口（特殊签名名单写死在 `cmd/internal/obj/wasm/wasmobj.go:1040-1060,1100-1101` 与 `cmd/link/internal/wasm/asm.go:69-96`，原型免重编工具链可试借 `wasm_export_run(i32, i32)`）；同理 B 路不能让 WALI 按 C ABI 异步回调 Go 信号处理函数；② 每次跳转都过循环头，现有循环头信号轮询（C 为 0–5%，[architecture.md](architecture.md#信号送达不做系统调用的线程)）对 Go 的开销可能明显更高（推测），须实测或改仅函数入口查。
- **原子、`nosplit` 与 `//go:wasmimport` 约束**：汇编器无 `0xFE` 指令，SSA 原子内建未对 Wasm 开，43 个 `internal/runtime/atomic` 函数（`sync/atomic` 直接跳转至此，均标 `nosplit`/`noinline`）全是普通读写。`//go:wasmimport` 参数仅限整数/浮点/指针等定长类型（A/B 路写系统调用包装不可直接传切片/结构体），且包装帧为 0 不查栈，故可安全替代 `nosplit` 运行时原子函数。过渡期若由运行时用 JS `Atomics.*` 实现，每次 GC 标记位原子或都跨 JS（几十 ns，推测，GC 重负载会明显变慢）；由后处理换成 `0xFE` 则与今天持平。未来若开 SSA 原子内建（300–500 行），自旋循环不再有函数调用，反而失去协作抢占点。
- **锁对齐、`memmove` 与屏障**：`runtime/lock_spinbit.go` 标 `!wasm`，依赖 `m` 2048 字节对齐以借指针低 11 位作标志（`runtime/runtime2.go:736-740` 在 Wasm 关掉）；`runtime/memmove_wasm.s:21` 用 `memory.copy`，规范不保证共享内存上对齐 8 字节整字不撕裂（推测，并发 GC 可能读到半个指针）；`runtime/asm_wasm.s:185-189` 中 `publicationBarrier`（ARM 宿主会出错，推测）与 `procyieldAsm` 均为空实现。
- **放开核数后的自旋与让核暗坑**：单核时 `sync.Mutex`（`runtime/proc.go:7995`）关闭自旋；去掉 1 核钳制后 `sync.Mutex` 与 spinbit 锁会立刻开启自旋，而 Go 侧 `procyieldAsm` 为空且本仓 `wali.SYS_sched_yield`（`src/runtime/wali/syscalls.ts`）与 WASI `sched_yield`（`src/shared/wasi.ts`）当前均直接返回 0（空操作），高竞争下既无 CPU pause 也不真让核。

**本仓现状与剩余缺口**（内核已有线程、futex、`set_tid_address`/`SYS_exit`、`sched_getaffinity`、`epoll`/`eventfd2`/`inotify`、`rt_sigtimedwait`、`SYS_h5box_spawn`、共享内存与表导出、Worker 复用及 WASI preview1 / `wasi-threads` 直跑，见 [wasi.md](wasi.md)、[process-start.md](process-start.md)）：
- **仍不支持 `wali` + WASI 混合导入与 `abi === 'wasi'` 耦合点**：`src/kernel/loader.ts` 对含任何 `wali` 导入的模块强制走 `abi = 'wali'`，`src/runtime/process.ts` 使 `wasi`/`wali` 导入互斥并将未匹配导入落成 `-ENOSYS`。A 路放开混合导入或评估改走 `wasi-threads` 时，须同步处理其余 `abi === 'wasi'` 耦合点：`src/kernel/kernel.ts` 的 `setImage` 仅对 `abi === 'wasi'` 创建 `wasiShared`（预打开目录位图与每 fd 权限共享缓冲）；`src/runtime/process.ts` 的 `callEntry` 按 `abi === 'wasi'` 分派 `wasi_thread_start` 或 `table.get(fn)`；`src/kernel/kernel.ts` 的 `allocMemory` / `spawnThread` 对 `abi === 'wasi'` 用 `'exact'` 池档位（长大不回池）并跳过 WebKit 256 MiB 首线程预留，非 WASI 映像则由 `mayReserve` 按是否导入 `__wasm_thread_spawn` 决定是否进 `'large'` 池档位。
- **主动数据段阻断多线程**：Go 链接器全出主动段且无 `start` 段（`tsc.wasm` 恰达 100,000 段上限，[go-wasm.md](go-wasm.md) B4）。当前 `src/kernel/sys/process.ts` 对带 `hasActiveData` 的 WASI 模块直接拒收 `thread_spawn`（`-EOPNOTSUPP`），WALI 线程实例化则会静默重放主动段覆写全局变量（仅 `fork` 与 `src/runtime/dl.ts` 处理/拒收）。三方案中推荐① `src/wasm/module.ts` 剥出主动段、内核 `exec` 写一次（约 150 行，不过 Binaryen、不受段数限制、自然兼容 fork 拷映像），优于②后处理改被动段加原子一次性初始化（约 100 行，推测）与③改 Go 链接器出被动段（CL 463743 仅做了导入共享内存这一半，未改主动段）。
- **Go 自行 `memory.grow` 的双重冲突**：Go 链接器初始内存为 `runtime.end + 1 MiB`（`cmd/link/internal/wasm/asm.go:367-377`），运行时按 `sbrk` 从 `runtime.end` 向上分配并自调 `memory.grow`（`runtime/mem_wasm.go:9-19`、`runtime/mem_sbrk.go:5,192-194`）。而 `src/kernel/mm.ts` 的 `noteOwnGrowth()` 只把自增长区间记入 `written`/`grown`、**不推进 `Mm.end`**，非 `MAP_FIXED` 的 `mmap`（含 `src/kernel/sigpoll.ts` 信号字页）仍从 `Mm.end` 起分，Go 堆长过初始内存即相撞（读代码推得，未实测）；且自增长绕过内核 `growthSeen` 栅栏，在 V8 下已实测致他线程原子操作与 `memory.copy` 越界 trap（[wasi.md](wasi.md)“已知问题与限制”）。故 Go 须改为经内核 `mmap` 分配（`Mm` 已支持 `PROT_NONE` 延后清零，[process-start.md](process-start.md)），并同步核对上条中 `abi === 'wasi'` 的 `'exact'` 分配与 WebKit 预留策略。
- **等待与后处理**：线程等待应走 `wali.SYS_futex`（10 ms 切片 `Atomics.wait`，可被信号打断），不直接用 `memory.atomic.wait`（睡着收不到信号，推测）；`tools/prepare-wasm.mjs:118` 缺 `F.BulkMemoryOpt` 致读 Go 产物崩溃（[go-wasm.md](go-wasm.md) B4）。

## 改动清单与最小原型门槛

| 归属 | 改动项 | Go 1.27.4 / 本仓位置 | 做法与规模（12-06 估） | 主要风险 |
| --- | --- | --- | --- | --- |
| 共用核心 | 原子、屏障、`memmove` | `internal/runtime/atomic/atomic_wasm.go`、`runtime/asm_wasm.s:185-189`、`runtime/memmove_wasm.s:21` | 43 函数过渡改 `//go:wasmimport` + 后处理换 `0xFE`（~300 Go + 200 JS；正式按 CL 463743 整体改 ~600 行：汇编器 ~200 + 原子改汇编 ~340 + 链接器 ~50）；`publicationBarrier`→`atomic.fence`；`memmove` 对齐按 8 字节拷或先实测（~50 行） | 中：漏原子即数据竞争；撕裂指针崩 GC |
| 共用核心 | 锁与 futex | `runtime/lock_wasip1.go`、`runtime/lock_spinbit.go:5`、`runtime/runtime2.go:736-740` | 恢复 `m` 2048 B 对齐，启用 spinbit + `wali.SYS_futex` note/sema（~150 行） | 低 |
| 共用核心 | 线程起停、核数与特判 | `runtime/os_wasm.go:17,21-23,113-115`、`runtime/sys_wasm.s:25-29`、`runtime/rt0_wasip1_wasm.s:8-16`、`runtime/debug.go:71-73`、`runtime/proc.go:2951,4556,5650,5702,6532`（主干 `2987,4603,6590`） | `newosproc` 调 `wali.__wasm_thread_spawn(PC_F, mp)`（~60）；照 `runtime/rt0_wasip1_wasm.s:8-16` 写专用汇编入口设 `g=mp.g0`/`SP` 调 `mstart` + `wasm_pc_f_loop`（~30 汇编，正式 cmd +5）；线程入口登记 `set_tid_address(&mp.freeWait)`，退出调 `SYS_exit` 由内核清零唤醒（~20）；`sched_getaffinity` 去 1 核钳制（~20）；`osyield`→`sched_yield`（本仓 WALI/WASI 均直返 0 且 `procyieldAsm` 为空）；放开 `runtime/proc.go` 模板线程/M 退出/`LockOSThread`/sysmon（~30） | 中：借名 `wasm_export_run` 副作用待验；高竞争自旋无真让核 |
| 共用核心 | 内存、阻塞调用与 netpoll | `runtime/mem_wasm.go`、`runtime/mem_sbrk.go`、`syscall/fs_wasip1.go`、`runtime/netpoll_wasip1.go:185-251` | 改 Linux `mmap` 型内存（~100）；阻塞调用前后加 `entersyscall`/`exitsyscall`（~100）；`netpoll` 睡前放锁，`netpollBreak` 写 eventfd 给 `poll_oneoff`（~100） | 中：Wasm 未走过 `entersyscall` 路径 |
| 共用核心 | 抢占与 SSA 内建 | `runtime/preempt_wasm.s`、`cmd/compile/internal/ssagen/intrinsics.go:251`、`cmd/compile/internal/ssa/compile.go:490-491` | 不改抢占，评估 `GOEXPERIMENT=preemptibleloops`；SSA 原子内建（300–500 行）以后再做 | 高：无调用长循环拖 STW；内建削弱自旋抢占 |
| 本仓 | 混合导入、主动段与后处理 | `src/kernel/loader.ts`、`src/kernel/kernel.ts`、`src/runtime/process.ts`、`src/wasm/module.ts`、`tools/prepare-wasm.mjs:118` | WASI 直跑已就绪，余下放开 `wali` + WASI 混合导入并核对 `abi === 'wasi'` 耦合点（`wasiShared`/`callEntry`/内存策略）；`src/wasm/module.ts` 剥主动段、exec 写一次（~150 行）；`tools/prepare-wasm.mjs` 开 `BulkMemoryOpt` + 原子导入 pass（~250 行）并定 Go 信号轮询策略 | 中：53 MB 产物后处理耗时与内存 |
| 仅 B 路 | `linux/wasm32` 端口与系统调用 | `cmd/dist/build.go`（主干 `:1319-1321`）、`internal/platform/zosarch.go`（主干 `:27,56-57`）、`cmd/link/internal/wasm/asm.go:417-471`、`runtime/os_linux.go`、`runtime/signal_unix.go`、`syscall/`、`golang.org/x/sys/unix` | 注册端口与 `_start`（~50，重编工具链）；运行时走 `thread_spawn`、去 vdso、**信号全屏蔽**后由单线程 `rt_sigtimedwait` 同步收下交给 Go（发信号走 `kill`/`tkill`/`tgkill`；不屏蔽则 WALI 按 C ABI 回调撞上 Go 调用约定，1–2 K 行）；因 WALI 每个调用单独导入、无 Linux 按号陷入入口（`userland/include/wali.h`），须用 WALI clang 跑 `cgo -godefs` 生成类型（~4 K）并手写 `Syscall6` 按号分派到逐个导入、exec 走 `SYS_h5box_spawn`（手写 1–2 K）；`golang.org/x/sys/unix` 生成 ~5 K（推测，供 TS 7 `--watch` inotify） | 高：规模大、信号模型改动深 |

- **最小原型门槛**（12-06 估 6–8 人天，Chromium 遇 V8 同步问题再加 2–3 天，推测；WASI 直跑现已就绪）：拷 Go 1.27.4 只改 `src/`，用 JS `Atomics.*` 过渡，暂不做后处理 pass、信号/轮询、sysmon、`netpollBreak`、`entersyscall`、`LockOSThread`、`preemptibleloops`（**注意**：不做循环头信号轮询时，即使 Go 改走内核 `mmap`，`src/kernel/sigpoll.ts` 的 `growthSeen` 也仅干等 `UNPOLLED_MS = 1 ms`，[wasi.md](wasi.md)“已知问题与限制”实测 1 ms 达 11%、5 ms 仍有 1%–2% 失败，原型压测须留意此窗口）。验收：`prototypes/go-wasm/bench/par -mb 3072`（`GOMAXPROCS=4`）在 Node 与 Chromium 摘要与原生逐字一致、墙钟 ≤ 5 s（单线程 14.96 s，[go-wasm.md](go-wasm.md) B3，≥ 3×；2 线程约 2×），连跑 20 次及 `alloc`/`json` 4 线程各 10 次无错；另记每 M 启动开销与 JS 原子相对单线程代价。

## TypeScript 7 源码核对

基于 `typescript-go` 关仓前末版 `89d5d5b`（2026-08-20，7.0 前后；与实测 7.1.1-rc 默认值可能已变；路径从该仓根算起；体积、实测倍率与缺口见 [go-wasm.md](go-wasm.md)）：
- **并行度**：解析/绑定每文件一 goroutine（`internal/core/workgroup.go`、`--singleThreaded` 关）；类型检查默认 4 checker（`internal/compiler/checkerpool.go`，`--checkers` 钳到 `1..min(文件数, 256)`）；`tsc -b` 默认 4 builder（`internal/execute/build/orchestrator.go`，`--builders`）；源码不设 `GOMAXPROCS`、不读 `NumCPU`，自动跟运行时核数（原生 4 核 3.63× 接近 8 核 4.05×，盒里估 2–3×，推测）。
- **平台特判与许可**：`GOARCH == "wasm"` 假定文件系统大小写敏感（`internal/vfs/osvfs/os.go:54`）；`--watch` 在 Linux 走 `inotify`/`fanotify` 经 `golang.org/x/sys/unix`（须 B 路）。许可为 Apache-2.0 + `NOTICE.txt`（436 行第三方声明）+ Go BSD 及未逐个核对的依赖；A 路不改 TS 源码不触发“标明修改”，合入须记 [third-party-programs.md](third-party-programs.md)。

## 尚未查清（须原型实测）

1. V8 / SpiderMonkey / JSC 上共享内存 `memory.copy` 是否对对齐 8 字节整字不撕裂（决定是否改 `memmove`）。
2. Go 每次跳转都过循环头（V8 栈检查点），无循环头信号轮询（`growthSeen` 仅干等 `UNPOLLED_MS = 1 ms`）下 V8 内存增长懒同步窗口是否足够小、或仍会在压测下撞上原子操作（自 `memory.grow` 已在 [wasi.md](wasi.md)“已知问题与限制”证实会 trap）。
3. 循环头信号轮询在 Go `loop + br_table` 上的实际开销，以及是否改仅函数入口查。
4. Binaryen 处理 53 MB `tsc.wasm` 的耗时与内存（崩溃前已用 7.3 s）。
5. Go 1.27.4 只改 `src/`（或 `-overlay`）免重编工具链是否可行；借 `wasm_export_run` 有无副作用。
6. `GOEXPERIMENT=preemptibleloops` 在 Wasm 能否编、慢多少；多线程 GC STW 实际停顿多长。
7. 每起一个 M 实例化 53 MB 模块的时间与内存，以及多 M 自旋找活时 `nanotime` 宿主调用开销。
8. 多线程并发 GC 在 Wasm 上的实际收益（原生 `alloc` 快 1.58×）；JS `Atomics.*` 过渡到底慢多少、是否值得跳过直接做后处理 pass。
9. Reactor 模式（`_initialize` + 导出函数，TS 7 API 用，内核当前亦拒无 `_start` 模块）在多线程下如何处理。
10. Firefox / WebKit 表现；WebKit 256 MiB 预留（注意当前 `abi === 'wasi'` 跳过预留，非 WASI 须导入 `__wasm_thread_spawn` 才进 `'large'` 池档位）是否够 Go 堆增长；`wasm32` 接近 4 GiB 上限（`src/wasm/module.ts` 封顶 65536 页，WebKit 按 `maximum` 计额度，[architecture.md](architecture.md) 缺口 3）浏览器是否吃得消。
11. `golang.org/x/sys/unix` 加 `wasm32` 的实际规模；官方 `go1.27.4-1-microsoft` 与上游的差别。
12. 内核现已支持 `wasi-threads`（`wasi.thread-spawn` / `wasi_thread_start`，[wasi.md](wasi.md)），A 路起线程是否改走它以兼顾其他运行时互通（须同步解决主动数据段拒收及 `mayReserve` 仅认 `__wasm_thread_spawn` 等 `abi === 'wasi'` 耦合点）。
