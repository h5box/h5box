# Go 程序在盒里上真多线程：要改哪些地方（摸底）

> 日期 12-06。基于 Go 1.27.4 源码与上游主干 0ef6ddc5（下称“主干”）。只读了源码和公开的 issue、CL，没编译 Go 工具链，没跑原型。
> 出处写成 `文件:行（版本）`：Go 的路径从 `src/` 算起，本仓库的从仓库根算起；同一格里只写文件名的，目录同前。实测数字引自 [go-wasm.md](go-wasm.md)。
> 标“推测”的没有源码或实测支撑。工作量和代码行数全是估计。

## 1. 结论

能做，而且不必先动编译器和链接器。Go 的 Wasm 后端只跑一个线程，不是 ABI 做不到：SP、g 等 8 个“寄存器”是模块自带的全局量，每个实例一份，一个线程一个实例就天然各有一份；goroutine 的栈和现场全在线性内存里，切换时整条 Wasm 调用栈都退掉，换哪个线程接着跑都行。堵住多线程的是运行时（不起线程、CPU 数写死 1、单线程锁、原子操作是普通读写）和产物形状（全是主动数据段）。这些都能绕：原子先用 `//go:wasmimport` 声明，再由我们的后处理换成真原子指令；数据段由内核在 exec 时写一次；起线程和等待直接用内核现成的 `wali.__wasm_thread_spawn`、`SYS_futex`。推荐路线：先做一份与 GOOS 无关的“线程核心”补丁，先落在 `wasip1` 上（A 路），内核补一个 WASI 人格；TypeScript 7 这类有官方 `wasip1` 构建的程序不改源码、换我们的工具链重编就能并行。Go 1.28 带上 `wasm32` 后再做 `linux/wasm32`（B 路），拿到网络、子进程、信号和 `--watch`。规模：A 路 Go 补丁约 1–1.5 千行、本仓库约 1.5–2 千行，5–8 人周（含原型）；B 路在 A 之上再 8–12 人周；之后每半年跟一次上游，A 路 3–5 人日，B 路再加 5–10 人日。上游短期内不会做（第 3 节），补丁要长期自己背。下一步：6–8 天的最小原型，`par` 在盒里开 4 线程，摘要与原生一致、比盒里单线程快 3 倍以上。最大的风险是只有协作式抢占：没有函数调用的长循环会拖住 GC 的停世界，Wasm 上做不了异步抢占。

## 2. Go 现状核对

### 2.1 编译器与汇编器

| 项 | 现状 | 出处 |
| --- | --- | --- |
| 原子指令 | 汇编器没有任何 0xFE 前缀指令（原子读写、读改写、`wait`/`notify`、`fence`）；只会写 0xFC（饱和截断、bulk memory、表）和 0xFD（SIMD） | `cmd/internal/obj/wasm/a.out.go`（全文无 atomic）、`wasmobj.go:1430-1440`（1.27.4）；主干同 |
| 运行时原子 | `internal/runtime/atomic` 的 43 个函数全是普通读写，标 `nosplit`、`noinline`；注释说有线程后再换 | `internal/runtime/atomic/atomic_wasm.go:5`（1.27.4，317 行）；主干 `atomic_wasmx.go:7` 没变 |
| `sync/atomic` | 汇编里直接跳到上面那些函数 | `sync/atomic/asm.s`（1.27.4） |
| SSA 原子内建 | 不对 Wasm 开，Wasm 上每次原子操作都是一次函数调用 | `cmd/compile/internal/ssagen/intrinsics.go:251` 起（1.27.4） |
| 调用约定 | 每个 Go 函数的 Wasm 类型都是 `(i32 PC_B) -> i32`，返回 1 表示一路退栈；参数、返回地址在线性内存的 Go 栈上；函数体是一个大 `loop` 加 `br_table`，基本块间跳转 = 设 PC_B 再回 `loop` 头 | `cmd/compile/internal/wasm/ssa.go` 文件头注释、`:210`（1.27.4） |
| 寄存器 | SP、CTXT、g、RET0–3、PAUSE 共 8 个可变全局量，模块自带 → 每个实例一份 | `cmd/internal/obj/wasm/a.out.go:552-561`、`cmd/link/internal/wasm/asm.go:383`（1.27.4） |
| 特殊入口 | 少数函数不收 PC_B、有自己的类型，名单写死在汇编器和链接器里：`_rt0_wasm_wasip1`、`wasm_export_run`（两个 i32 参数）等 | `wasmobj.go:1040-1060,1100-1101`、`asm.go:69-96`（1.27.4） |
| `//go:wasmimport` | 任意导入都能声明；参数限整数、浮点、指针等定长类型；包装函数帧为 0，不查栈 | `cmd/compile/internal/ssagen/abi.go:434-520`、`wasmobj.go:233-235,769`（1.27.4） |
| memmove | 用 `memory.copy`；运行时要求对齐的指针整字写入，免得 GC 读到半个指针；共享内存上的 `memory.copy` 是否整字拷，规范不保证（推测） | `runtime/memmove_wasm.s:21`、`runtime/stubs.go:115-123`（1.27.4） |

加原子指令的规模可参照 CL 463743：+601/−321 行（汇编器约 200 行，原子改汇编约 340 行，链接器约 50 行）。过渡做法不改编译器：43 个函数改成 `//go:wasmimport h5box_atomic <名>` 声明。导入可以由运行时用 JS 的 `Atomics.*` 实现，每次原子操作多一次跨 JS 调用（几十 ns，推测），GC 标记位全是原子或操作，GC 重的负载会明显变慢；也可以由我们的后处理把对这些导入的调用直接换成 0xFE 指令，代价与今天的普通读写函数相同。

### 2.2 运行时

| 项 | 现状 | 出处 |
| --- | --- | --- |
| 起线程 | `newosproc` 直接 throw | `runtime/os_wasm.go:113-115`（1.27.4）；主干 `os_wasmx.go:127-128` |
| CPU 数 | `getCPUCount` 返回 1；`GOMAXPROCS(n)` 在 Wasm 上把 n 钳成 1；只有 1 个 CPU 时 `sync.Mutex` 不自旋 | `os_wasm.go:17,21-23`、`debug.go:71-73`、`proc.go:7995`（1.27.4） |
| 锁 | js、wasip1 各一份单线程锁：`lock2` 只改 `l.key`，遇到已上锁就 throw；note 靠空闲钩子 | `lock_js.go:43-54`、`lock_wasip1.go:36-64,89-108`（1.27.4） |
| 多线程锁的前提 | `lock_spinbit.go` 标了 `!wasm`；它要 `m` 落在 2048 字节档、借指针低 11 位作标志，Wasm 上这段补齐被关掉 | `lock_spinbit.go:5`、`runtime2.go:736-740`（1.27.4） |
| futex | `lock_futex.go`（note、sema）只给 Linux 等；Linux 的 `futexsleep`/`futexwakeup` 各是一次 futex 调用 | `lock_futex.go:5`、`os_linux.go:66-99`（1.27.4） |
| 线程退出、让出 | `exitThread`、`osyield` 是 `UNDEF` | `sys_wasm.s:25-29`（1.27.4） |
| 其他“没线程”特判 | 不起模板线程、goexit0 不退 M、`LockOSThread` 空操作、没有 sysmon | `proc.go:2951,4556,5650,5702,6532`（1.27.4）；主干 `proc.go:2987,4603,6590` 照旧 |
| 抢占 | 只有协作式：`asyncPreempt` 是 `UNDEF`，`preemptMSupported=false` | `preempt_wasm.s:6-8`、`os_wasm.go:137-141`（1.27.4） |
| 切协程 | `gogo` 设好 SP、g 后返回 1，整条 Wasm 栈退回 `wasm_pc_f_loop`，再按 PC_F 间接调用、PC_B 定位 | `asm_wasm.s:35,500`（1.27.4）。现场全在内存，不用改 |
| 屏障 | `publicationBarrier`、`procyieldAsm` 都是空的 | `asm_wasm.s:185-189`（1.27.4） |
| 内存 | 当 sbrk 用：从 `runtime.end` 往上分，不够就 `memory.grow` | `mem_wasm.go:9-19`、`mem_sbrk.go:5,192-194`（1.27.4） |
| 轮询与计时器 | `netpollBreak` 是空函数；`netpoll` 拿着 `mtx` 调 `poll_oneoff`，一直睡到超时 | `netpoll_wasip1.go:185,187-251`（1.27.4） |
| 系统调用 | wasip1 的 `syscall` 包直接调导入，不进出系统调用态（`entersyscall`） | `syscall/fs_wasip1.go`（26 个导入，1.27.4） |

今天单线程时，停世界的只有发起者自己，问题不显。多线程后，停世界要等每个在跑的 G 走到函数入口的栈检查；没有调用的长循环有多长，停顿就有多长（与 Go 1.14 以前的原生一样）。

### 2.3 链接器

| 项 | 现状 | 出处 |
| --- | --- | --- |
| 内存 | 模块自带，`flags=0`：无上限、不共享；初始 = `runtime.end` + 1 MiB | `asm.go:367-377`（1.27.4） |
| 主干 wasm32 | 函数的逻辑 PC 排在 4 GiB 顶端；内存有上限 = `runtime.text` / 64 KiB | `asm.go:208-230,652-670`（主干） |
| 表 | 模块自带；下标 = PC_F = 0x1000 + 函数号，element 段线性填满 | `asm.go:96-118,353-365,478-496`（1.27.4） |
| 导出 | wasip1 导出 `_start`（库模式 `_initialize`）和 `memory`；不认识的 GOOS 直接报错退出 | `asm.go:417-471`（1.27.4） |
| 数据段 | 全是主动段；≥8 字节的零跳过；段数到 100000 后剩下的不再拆 | `asm.go:512-575`（1.27.4）；主干 `asm.go:851` 照旧 |
| 段数上限的来历 | 注释说段太多有的运行时拒收；V8 `src/wasm/wasm-limits.h` 的 `kV8MaxWasmDataSegments = 100'000`，wasmparser、Binaryen 同值 | `asm.go:525-526`（1.27.4）；`tsc.wasm` 恰好 100,000 段（go-wasm.md B4） |
| start 段 | 没有，也就没有 LLVM 那种一次性初始化内存的函数可借 | `asm.go`（1.27.4） |

主动段的后果：每个线程的实例化都把 `.data`、`.noptrdata` 写回初值，正在跑的程序的全局变量被冲掉。不改链接器有三种做法：①`src/wasm/module.ts` 解析时把主动段剥出来，内核 exec 时写进内存一次（推荐，约 150 行，不过 Binaryen、不受段数限制，fork 自然走“先拷映像”那条路）；②后处理改成被动段，加一个带原子标志的一次性初始化函数（约 100 行，推测）；③改链接器出被动段（要改 Go，CL 463743 走的是导入共享内存这一半）。

### 2.4 系统调用层

| 项 | 现状 | 出处 |
| --- | --- | --- |
| 端口 | js/wasm、wasip1/wasm；主干多 wasip1/wasm32；没有 linux/wasm* | `cmd/dist/build.go:1319-1321`、`internal/platform/zosarch.go:27,56-57`（主干） |
| wasip1 的能力 | 文件、时钟、随机数、`poll_oneoff`；套接字只有 `sock_accept` 等几个，`net.Dial`/`net.Listen` 是进程内假网络；没有子进程、信号、真 pid | `syscall/net_wasip1.go:17-23`（1.27.4）；go-wasm.md 第 3 条结论 |
| Linux 的做法 | 系统调用号加汇编陷入；WALI 是每个调用一个导入，没有按号分派的入口 | `syscall/asm_linux_amd64.s`（1.27.4）；`userland/include/wali.h:159-198` |
| linux/amd64 的规模（参照） | `syscall`：zerrors 1523、zsyscall 1642、zsysnum 310、ztypes 717、`syscall_linux.go` 1317、`exec_linux.go` 878 行；`runtime`：`os_linux.go` 1012、`sys_linux_amd64.s` 757、`defs_linux_amd64.go` 290、`signal_unix.go` 1474 行 | 1.27.4 |

## 3. 上游动向

| 事项 | 状态 | 出处 |
| --- | --- | --- |
| Wasm 线程 | golang/go#28631 开着，Unplanned，2021-06 起 NeedsDecision，挂着 CL 463743 | 公开 issue |
| CL 463743“runtime: add wasm atomic operations” | 2023-01-30 提，最后活动 2024-05-20，仍是 WIP。内容：汇编器加 0xFE 指令（a.out.go +77、anames.go +67、wasmobj.go +53/−8），原子改汇编（atomic_wasm.go +82/−285、atomic_wasm.s +255），链接器改为导入共享内存（asm.go +32/−22），改 wasm_exec.js | 公开 CL |
| Wasm 异步抢占 | golang/go#71134，2025-01-06 开，Unplanned；讨论倾向长远靠线程解决，不急 | 公开 issue |
| wasm32（golang/go#63131） | 主干已有 wasip1/wasm32：指针 4 字节，19 个 `*wasm32*` 文件，js/wasip1 共用部分改名 `*_wasmx*`；按半年一版，随 Go 1.28（2027-02）发（推测） | `cmd/internal/sys/arch.go:277-282`（主干） |
| GOWASM=stackswitch | 主干新增：协程切换改用栈切换提案的 `cont.new`/`suspend`/`resume`，文件里写明“单线程，不加锁”；浏览器还不支持该提案 | `internal/buildcfg/cfg.go:409,424`、`runtime/stackswitch_wasmx.go:41`（主干）；[jspi-threads.md](jspi-threads.md):83 |
| 主干仍单线程 | 原子是普通读写、`newosproc` throw、没有 sysmon、数据段是主动段 | `atomic_wasmx.go:7`、`os_wasmx.go:127-128`、`proc.go:6590`、`asm.go:851`（主干） |
| 别的路线 | wasip1 的 `wasiOnIdle`（golang/go#76775）是给 WASIp3 的，与线程无关；TinyGo 在 Wasm 上用 Asyncify 的单线程调度，没找到线程支持；没找到带 Wasm 线程的 Go 分支 | 公开仓库 |

判断：2027 年内上游不会给 Wasm 线程（推测）。原子指令（CL 463743 的思路）与 ABI 无关，有回馈的可能；起线程的约定（`wali.__wasm_thread_spawn`）是我们自己的，上游不会收（推测）。

## 4. 我们这边已有的和缺的

| 已有 | 位置 |
| --- | --- |
| 起线程：导入 `wali.__wasm_thread_spawn(fn, arg)`；内核起 Worker，在同一块共享内存上实例化同一个模块，调 `table.get(fn)(tid, arg)`；新实例先 `memory.grow(0)` | `src/runtime/wali/syscalls.ts:741`、`src/kernel/kernel.ts:1465-1480`、`src/runtime/process.ts:227-234,436-445` |
| 共享内存：模块自带的内存改成共享导入，上限取 min(自带上限或 32768, 65536) 页；导出表和可变全局；不碰代码 | `src/wasm/module.ts:14,426-456` |
| futex：JS 实现，`Atomics.wait` 每片 10 ms，可被信号打断，忽略 PRIVATE 标志 | `syscalls.ts:437-480` |
| 线程退出：`SYS_exit`；`set_tid_address` 登记的字在线程退出时清零并唤醒 | `syscalls.ts:1077,1090`、`kernel.ts:1484-1499` |
| 其余：`sched_yield`（直接返回 0）、`sched_getaffinity`、`mmap`、`epoll`、`eventfd2`、`inotify`、`rt_sigtimedwait`、`SYS_h5box_spawn` | `syscalls.ts:1145,998,986-992,1441`、`src/runtime/wali/admin.ts:364,418` |
| 多线程下内核增长内存后的栅栏（V8 懒同步大小）；WebKit 起首个线程时预留 256 MiB | `docs/architecture.md:1364`、`src/kernel/worker.web.ts:118` |
| Worker 复用；完整的 WASI preview1（给盒内 `node:wasi`，走内核调用，990 行） | [process-start.md](process-start.md):310、`src/nodejs/bindings/wasi.ts` |

| 缺口 | 现状 | 后果 |
| --- | --- | --- |
| 内核不直接跑 WASI | `src/kernel/loader.ts:138-142` 报 ENOEXEC；有 `wali` 导入的模块一律按 WALI 跑，WASI 导入全桩成 -ENOSYS（`loader.ts:127-131`、`process.ts:314-322`） | A 路要补 WASI 人格，并允许一个模块同时导入两套 |
| 线程实例化重放主动段 | 每个线程 `new WebAssembly.Instance`（`process.ts:227`）；只有 fork 处理了主动段（`kernel.ts:1285`），库遇主动段拒收（`src/runtime/dl.ts:1120`），主程序不查 | 起第二个线程时全局变量被写回初值 |
| Go 自己 `memory.grow` | Mm 只记下“程序自己长过”（`src/kernel/mm.ts:82-83,113-124`），非 FIXED 的 mmap 仍从 `end` 往上放（`mm.ts:286-293`）；信号字页就是这样映射的（`src/kernel/sigpoll.ts:57`） | 内核的页可能落进 Go 的堆（读代码推得，没实测）；Go 自己长的内存也绕过上面的栅栏 |
| 后处理读 Go 产物崩溃 | `tools/prepare-wasm.mjs:118` 开了 BulkMemory 没开 BulkMemoryOpt（go-wasm.md B4） | 一行能修；53 MB 产物过 Binaryen 的时间、内存没量 |
| 信号轮询对 Go 的代价 | 后处理在每个循环头查信号字，C 程序 0–5%（architecture.md:702-751）；Go 每次跳转都过循环头 | 可能明显高于 C（推测），要量；或改成只在函数入口查 |
| 线程入口约定 | 内核调 `fn(tid, arg)`；普通 Go 函数会把 tid 当 PC_B | Go 侧要一个专门的入口（第 5 节第 6 行） |

Go 产物要用上现成的线程，得是这个样子：导入 `wali.__wasm_thread_spawn`（内核也据此给 WebKit 预留，`kernel.ts:993-996`）；线程入口是表里一个 `(i32 tid, i32 arg)` 的函数；等待走 `wali.SYS_futex`（不用 `memory.atomic.wait`：在里面睡着的线程收不到信号，推测）；退出走 `SYS_exit`；内存从内核 mmap 拿；没有主动段（或交给内核写）；导出 `_start`。

## 5. 要改的地方总表

| # | 层 | 位置（1.27.4） | 现在 | 改成 | 谁做 | 规模 | 风险 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 原子 | `internal/runtime/atomic/atomic_wasm.go` | 43 个普通读写 | 过渡：改 `//go:wasmimport`，后处理换成 0xFE 指令；正式：汇编器加 0xFE、原子改汇编 | 改 Go＋后处理 | 过渡约 300 行 Go＋200 行 JS；正式约 600 行 | 中：漏一处就是数据竞争 |
| 2 | 屏障 | `runtime/asm_wasm.s:185` | 空 | `atomic.fence` | 改 Go | 几行 | 低；ARM 宿主上才会出错（推测） |
| 3 | memmove | `runtime/memmove_wasm.s:21` | `memory.copy` | 对齐时按 8 字节拷；或先实测引擎 | 改 Go | 约 50 行 | 中：半个指针让 GC 崩 |
| 4 | 锁与 note | `lock_wasip1.go`、`lock_spinbit.go:5`、`runtime2.go:740` | 单线程实现 | spinbit 锁＋futex 的 note/sema；`futexsleep/wakeup` 调 `wali.SYS_futex` | 改 Go | 约 150 行 | 低 |
| 5 | 起线程 | `os_wasm.go:113-115` | throw | `wali.__wasm_thread_spawn(入口的 PC_F, mp)`，tid 记进 `mp.procid` | 改 Go | 约 60 行 | 中 |
| 6 | 线程入口 | 无 | 无 | 汇编入口收 (tid, mp)：设 g=mp.g0、SP=g0 栈顶，调 `mstart`，再跑 `wasm_pc_f_loop`（同 `rt0_wasip1_wasm.s:8-16`）。不重编工具链就借 `wasm_export_run` 这个名字；正式在 cmd 里加新名字 | 改 Go | 约 30 行汇编；cmd 约 5 行 | 中：借名有无副作用要原型确认 |
| 7 | 线程退出 | `sys_wasm.s:25` | `UNDEF` | 入口处 `set_tid_address(&mp.freeWait)`，退出调 `SYS_exit`，由内核清零 | 改 Go | 约 20 行 | 低 |
| 8 | CPU 数 | `os_wasm.go:21-23`、`debug.go:71-73` | 1，且钳到 1 | `sched_getaffinity`；去钳制 | 改 Go | 约 20 行 | 低 |
| 9 | 其他特判 | `proc.go:2951,4556,5650,5702,6532` | 都当没线程 | 原型只放开必须的；正式全放开（含 sysmon） | 改 Go | 约 30 行 | 中 |
| 10 | 让出 | `sys_wasm.s:28` | `UNDEF` | 调 `sched_yield` | 改 Go | 几行 | 低 |
| 11 | 内存 | `mem_wasm.go`、`mem_sbrk.go` | 自己 `memory.grow` | 换成 mmap 型（照 Linux 的 sysReserve/sysMap），地址由内核 Mm 给 | 改 Go | 约 100 行 | 中 |
| 12 | 系统调用态 | `syscall/fs_wasip1.go` 等 | 不进出 | 会阻塞的调用（读写、`poll_oneoff`）前后 `entersyscall`/`exitsyscall` | 改 Go | 约 100 行 | 中：Wasm 上没走过这条路 |
| 13 | netpoll | `netpoll_wasip1.go:185-251` | 拿锁睡、叫不醒 | 睡前放锁；`netpollBreak` 写一个 eventfd，`poll_oneoff` 带上它 | 改 Go＋内核 | 约 100 行 | 中 |
| 14 | 抢占 | `preempt_wasm.s` | 只协作式 | 不改；评估 `GOEXPERIMENT=preemptibleloops`（`cmd/compile/internal/ssa/compile.go:490-491`） | — | 0 | 高 |
| 15 | SSA 原子内建 | `intrinsics.go:251` | 不对 Wasm 开 | 以后为速度再做 | 改 Go | 300–500 行 | 中：原子不再是调用，自旋循环反而不可抢占 |
| 16 | 数据段 | `asm.go:512-575` | 主动段 | 链接器不改：`module.ts` 剥出主动段，内核 exec 时写一次 | 内核 | 约 150 行 | 低 |
| 17 | 内存声明、表 | `asm.go:367-377,353-365` | 自带、不共享 | 不改：`module.ts` 已改成共享导入并导出表 | — | 0 | 低 |
| 18 | WASI 人格 | `loader.ts:138-142` | ENOEXEC | 把 `bindings/wasi.ts` 移进运行时，描述符与进程共用；允许 WASI 与 `wali` 混合导入；`proc_exit` 退整个进程 | 内核 | 约 1000 行 | 中 |
| 19 | 后处理 | `prepare-wasm.mjs:118` | 崩溃 | 开 BulkMemoryOpt；加“原子导入→指令”的 pass；Go 产物的信号轮询另定 | 后处理 | 约 250 行 | 中：大产物的处理时间 |
| 20 | B：端口 | `cmd/dist/build.go:1319`、`internal/platform/zosarch.go`、`asm.go:417-471` | 无 linux/wasm32 | 加端口与 `_start` 导出（要重编工具链） | 改 Go | 约 50 行 | 低 |
| 21 | B：运行时 Linux 部分 | `os_linux.go`、`signal_unix.go` 等 | clone、vdso、信号处理函数 | 起线程走 thread_spawn；不要 vdso；信号全屏蔽，由一个线程 `rt_sigtimedwait` 收下交给 Go | 改 Go | 1–2 千行 | 高 |
| 22 | B：`syscall` 包 | `syscall/z*_linux_*.go` | 按号陷入 | 用 WALI 的 clang 跑 `cgo -godefs` 生成类型；`Syscall6` 按号分派到逐个导入；exec 走 `SYS_h5box_spawn` | 改 Go | 手写 1–2 千行，生成约 4 千行 | 高 |
| 23 | B：`golang.org/x/sys/unix` | 第三方模块 | 无 wasm32 | 同样生成一份（TypeScript 7 的 `--watch` 要 inotify） | 改第三方 | 生成约 5 千行（推测） | 中 |

1–15 行是“线程核心”，A、B 两路共用；16–19 是本仓库的活；20–23 只属于 B。内核的线程、futex、退出、表导出都现成，不用改。

## 6. 两条路对比（A／B）

| 项 | A：wasip1＋线程 | B：linux/wasm32（WALI） |
| --- | --- | --- |
| 系统调用 | WASI preview1（内核新加人格）＋少量 `wali.*`（线程、futex、mmap） | 全部 `wali.SYS_*` |
| 能做的 | 并行计算、文件、时钟；没有网络、子进程、信号、`--watch` | 全部：真网络（epoll）、`os/exec`、`os/signal`、inotify |
| 指针 | Go 指针 8 字节、地址 32 位，交给内核的结构要手排 | 4 字节；WALI 是 x86-64 布局加 32 位指针，godefs 能直接生成 |
| 现成程序 | 有官方 wasip1 构建的（如 TypeScript 7）换工具链重编，不改源码 | 源码要能编 linux（多数能）；用 `x/sys/unix` 的要我们那份 |
| 工具链 | 只改发行版的 `src/`，可能不必重编工具链（1.20 起标准库从源码编，推测） | 新端口必须重编工具链 |
| 要不要等 1.28 | 不等：原型用 1.27.4；正式补丁直接做在 1.28 上，免得 `*_wasmx` 改名后重写 | 要等：只有 wasm32 的 4 字节指针对得上 WALI |
| 首版工作量 | 5–8 人周（含原型） | 在 A 之上 8–12 人周 |
| 每半年跟上游 | 3–5 人日：运行时补丁的冲突与回归 | 再加 5–10 人日：重新生成 `syscall`、`x/sys/unix`，跟进运行时 Linux 部分 |
| 能回馈上游的 | 原子指令那部分 | 几乎没有（WALI 不是标准，推测） |
| 主要风险 | 两套人格并存；WASI 本身缺的能力补不回来 | 规模大；信号模型改得深 |

推荐 A 先 B 后，共用“线程核心”。TypeScript 7 的 `go.mod`（typescript-go 关闭前的最后一版）写的是 `go 1.26`，它往上升，我们的工具链就得跟，半年一次的跟进躲不掉。若在 1.27 上做正式补丁，1.28 时要整体改一遍，多花 1–2 人周（推测）。

## 7. 最小原型方案

目标：证明真多线程。`prototypes/go-wasm/bench/par`（把 `-mb` MiB 的 SHA-256 分给 GOMAXPROCS 个 goroutine）在盒里开 4 线程，结果对、确实变快。做法：拷一份 Go 1.27.4 发行版，只改 `src/`，`GOOS=wasip1 GOARCH=wasm` 编；本仓库在分支上改。

| 天 | 做什么 | 做完的标志 |
| --- | --- | --- |
| 1 | 内核认 WASI 和混合模块；运行时给 `hello.wasm` 用到的 15 个 WASI 导入（`par` 应相同，推测；args×2、environ×2、`clock_time_get`、`fd_write`、`random_get`、`proc_exit`、只认时钟订阅的 `poll_oneoff`、`sched_yield`、`fd_close`、`fd_fdstat_get`、`fd_fdstat_set_flags`、`fd_prestat_get`、`fd_prestat_dir_name`） | `hello.wasm` 在盒里直接 exec 跑通，不经 `node` |
| 2 | `module.ts` 剥主动段、exec 时写入 | `par` 单线程摘要对，用时与经 `node:wasi` 的 14.96 s 相当 |
| 3 | 原子改 `//go:wasmimport`，运行时先用 JS `Atomics.*` 实现；`publicationBarrier` | 单线程照常 |
| 4 | spinbit 锁＋futex note、CPU 数、去钳制、`osyield`、mmap 型内存 | 单线程照常 |
| 5 | `newosproc`、入口、退出 | 起 4 个 M，`par` 摘要对 |
| 6–7 | 压测排错：GC 跨线程停世界、`alloc`/`json` 多线程、连跑 20 次；Chromium 跑一遍 | 见下 |
| 8 | 机动 | — |

先不做：sysmon；信号和信号轮询（不过后处理）；后处理的原子 pass 与 SSA 内建（JS 原子慢但对）；`netpollBreak`；`LockOSThread` 与模板线程；`entersyscall`（`par` 几乎不调阻塞调用）；`preemptibleloops`；WASI 的文件系统部分；B 路的一切。

成功标准：
- `par -mb 3072`，GOMAXPROCS=4，摘要与原生逐字相同；盒里墙钟 ≤ 5 s（盒里单线程 14.96 s，即 ≥ 3×），GOMAXPROCS=2 约 2×。
- 连跑 20 次不崩不挂；`alloc`、`json` 在 GOMAXPROCS=4 下各 10 次结果对。
- Node 宿主和 Chromium 都过。另记每起一个 M 的用时、JS 原子相对补丁前单线程的代价。

估计 6–8 天（一人）；Chromium 上碰到 V8 懒同步内存大小一类的问题，再加 2–3 天（推测）。

## 8. TypeScript 7

读的是 typescript-go 仓库关闭前的最后一版（89d5d5b，2026-08-20，7.0 前后）。此后开发转回 TypeScript 主仓库，实测用的 7.1.1-rc 的源码没对照，下表的默认值在 7.1 可能已变。

| 项 | 读到的 | 出处（typescript-go 89d5d5b） |
| --- | --- | --- |
| 解析、绑定 | 每个文件一个 goroutine，数量不限；`--singleThreaded` 改成单线程 | `internal/core/workgroup.go:20-41`、`internal/compiler/program.go:554-558`、`fileloader.go:169,338` |
| 类型检查 | 默认 4 个 checker，`--checkers` 可改，钳到 1 至 min(文件数, 256)；按文件权重分组并行 | `internal/compiler/checkerpool.go:306-313` |
| `tsc -b` | 默认 4 个 builder，`--builders` 可改 | `internal/execute/build/orchestrator.go:689-694` |
| GOMAXPROCS | 源码不设 GOMAXPROCS、不读 NumCPU，跟运行时默认（= 我们报的核数） | 全库搜索无匹配 |
| 能拿多少 | 原生 4 线程 3.63×、8 线程 4.05×（go-wasm.md T3），4 个线程拿到大头；盒里打几折没量（推测 2–3×） | go-wasm.md |
| Wasm 特判 | `GOARCH == "wasm"` 时假定文件系统大小写敏感 | `internal/vfs/osvfs/os.go:54` |
| `--watch` | wasip1 上 `ErrUnavailable` 然后死锁；Linux 版用 inotify/fanotify（经 `x/sys/unix`） | `internal/fswatch/watcher.go:41`、`inotify_linux.go`、`fanotify_linux.go` |
| 用我们的工具链编 | A 路不改源码、换工具链编 wasip1。官方产物由 `go1.27.4-1-microsoft` 编，与上游的差别没查 | go-wasm.md B4 |
| 体积 | 官方 `tsc.wasm` 53.6 MB（gzip 13.4 MB）；我们编的应相近，补丁只多几 KB（推测） | [architecture.md](architecture.md):1684 |
| 许可证 | Apache-2.0（`LICENSE`）＋`NOTICE.txt`（436 行第三方声明）；另带 Go 的 BSD 许可证和依赖（`x/sys`、`x/sync`、`x/term`、`x/text`、go-json-experiment、xxh3、go-osstat 等）的许可证。不改它的源码就不涉及“标明修改”。依赖的许可证没逐个核对；要登记进 [third-party-programs.md](third-party-programs.md) | `LICENSE`、`NOTICE.txt`、`go.mod` |

## 9. 没查清的、要原型才能知道的

1. 共享内存上的 `memory.copy` 是否整字拷对齐的 8 字节（V8、SpiderMonkey、JSC 各自）；不是就得改 memmove。
2. V8 懒同步内存大小撞上 Go 的原子操作：Go 每次跳转都过循环头（V8 的栈检查点），窗口也许很小，要压测。
3. 信号轮询在 Go 产物上的开销；是否改成只在函数入口查。
4. Binaryen 处理 53 MB Go 产物的时间和内存（崩溃前已用 7.3 s）。
5. 只改 `src/`、不重编工具链行不行（或用 `-overlay`）；借 `wasm_export_run` 这个名字有没有副作用。
6. `GOEXPERIMENT=preemptibleloops` 在 Wasm 上能不能编、慢多少；停世界的实际停顿多长。
7. 每起一个 M 的成本：53 MB 模块在新 Worker 里实例化的时间与内存。
8. `nanotime` 每次都是一次宿主调用，多个 M 自旋找活时这笔开销多大。
9. 多线程 GC 在 Wasm 上的实际收益（原生 `alloc` 靠并发 GC 快 1.58×）。
10. JS `Atomics` 过渡方案到底慢多少，值不值得跳过它直接做后处理 pass。
11. reactor 模式（`_initialize` 加导出函数，TypeScript 7 的 API 用）在多线程下怎么办。
12. Firefox、WebKit 上的表现；WebKit 的 256 MiB 预留够不够 Go 的堆增长。
13. wasm32 的内存上限接近 4 GiB，共享内存按上限预留时浏览器吃不吃得消（`module.ts` 会压到 65536 页）。
14. `x/sys/unix` 加 wasm32 的实际规模；官方构建用的 Go 分支与上游的差别。
15. 要不要让内核也认 wasi-threads 的 `wasi.thread-spawn`，好让同一产物也能在别的运行时跑。
