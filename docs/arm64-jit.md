# AArch64 用户态翻译（ARM64 → Wasm）

> 现状：在盒子内直接运行 AArch64 Linux（EL0）静态与动态链接 ELF 可执行文件（`src/arm64/`），指令由编成 Wasm 的 Rust 核心（`src/arm64/core.wasm`）解释并将热代码翻译为 Wasm 模块。**默认关闭**（`boot({ arm64 })` / `createKernel({ arm64 })`）；开启即默认翻译，`{ jit: false }` 仅解释。同类项目对照见 [arm64-jit-survey.md](arm64-jit-survey.md)（其中多处“现状”为其调研时点）。

## 用法

- **开关与默认拒绝**：`boot({ arm64: true })` 开启翻译，`boot({ arm64: { jit: false } })` 仅解释（排查翻译差异时用）；关闭时 AArch64 ELF 一律报 `ENOEXEC`，不下载按需产物 `arm64.js`、`arm64.cache.js` 与 `arm64.core.wasm`。
  - **翻译缓存落盘开关**：库 API（`boot` / `createKernel` / `bootH5Box`）**默认不落盘**（绝不静默写用户目录或 IndexedDB），显式传入 `arm64: { cache: true | { maxBytes?, dir?, maxImageBytes? } }` 才开启（`memoryMaxBytes` 可另调内核映像内存 SAB 上限，默认 128 MiB）；Node 命令行（`bin/h5box.mjs`）带 `--arm64` 时默认开启宿主目录落盘，`--no-arm64-cache` 或 `H5BOX_CACHE_DIR=0` 关闭，`--arm64-cache-dir <目录>` 或 `H5BOX_CACHE_DIR` 覆盖路径。`--arm64-no-jit` 仅解释。
- **演示站与内置示例**：`/dev.html` 与桌面首页 `/` 用 `?arm64=1`（翻译）或 `?arm64=interp`（仅解释）开启，开发者视图控制台调 `window.boot()` 继承同一设置。演示镜像将 `hello`/`compute`/`threads` 原始 ELF 放 `/opt/arm64/bin/`，`/opt/arm64/<名>` 经 `/bin/toolbox env` 包装——避免未开启时 `ENOEXEC` 触发 BusyBox ash 把 ELF 当 shell 脚本解析，改为打印 `Exec format error` 与 `?arm64=1` 提示。
- **按需载入与失败语义**：内核在首次装载 AArch64 程序时拉取并编译一次 `arm64.core.wasm`（160,239 B，Node zlib gzip -9 61,755 B；模块随映像发给进程 Worker），若同时显式开启了 `arm64.cache` 则并发懒加载 `arm64.cache.js`（13,435 B，gzip -9 5,526 B；未开 `arm64` 或未开 `cache` 均零请求）；进程 Worker 首次运行它时载入 `arm64.js`（39,830 B；合入主干 `3c348c0` 初始基线为 35,922 B / gzip 15,289 B）。核心拉取失败时该次 `execve` 报 `ENOEXEC` 且**不缓存失败**，下一次执行会重试；持久化存储异常则静默降级为仅内存运行。
- **动态链接前提**：有 `PT_INTERP` 时内核一并装入解释器（如 `/lib/ld-musl-aarch64.so.1`、`/lib/ld-linux-aarch64.so.1`），之后由 `ld.so` 自行 `openat`/`mmap` 依赖库；盒内须备齐解释器与库文件（缺解释器报 `ENOENT`，非 AArch64 报 `ENOEXEC`）。

## 取舍与跨模块约定

| 决定 | 原因与取舍 |
| --- | --- |
| EL0 用户态、客户地址 = 线性内存偏移 | 无页表与软件 TLB，访存一次边界检查即可，直接复用 `Mm`、fork 复制与内存池；代价是无只读/不可执行页保护且受 2 GiB 线性内存上限约束。 |
| 执行与翻译放 Rust → Wasm 核心，JS 不留语义 | JS BigInt 解释器约 12 MIPS，Wasm 核心 60–190 MIPS；热代码、解释器与区域表往返不出 Wasm，JS 仅做编译/实例化与系统调用换算。删掉原 JS 解释器避免了双份维护与约一倍包体积；指令语义只写核心一处，未内联指令经函数表调核心（~4 ns）不断开区域。 |
| 按“区域”而非基本块成函数 | 块间转移（寄存器写回/重装与间接调用）是主要开销；沿直接分支收集基本块成单个 Wasm 函数，循环与内部直接分支留在 Wasm 局部变量内。 |
| 核心零可变静态量 | 导入进程共享内存，常量落在 `1024..0x1a00`（构建脚本硬查 `<= 32 KiB`，含 CRC32/CRC32C 查找表 2 KiB 与 AES S-box/InvS-box 512 B），可变状态全在每线程 320 KiB 状态区；线程间无共享写入，fork 子进程拿副本即跑。 |
| `lanes.rs` 泛型两份实例 | 200+ 种 Advanced SIMD 整寄存器形式对同一 `Lanes` trait 写一次，解释器（`Regs`）与翻译器（`Em`）各实例化一份——解释器与手写同速、无需双处对齐，代价是 `core.wasm` 多 ~12 KB。 |
| 显式边界检查而非 Wasm trap | Wasm trap 会丢失寄存器局部变量；在访存前显式越界检查并旁路退回解释器，再由解释器报精确 `SIGSEGV`。 |
| 仅做到 ARMv8.0 划界 | 核心补齐 ARMv8.0 全部标量浮点、Advanced SIMD 与 ARMv8.0 加密扩展（SHA-1/SHA-256 内联翻译并含 `MOV+SHA256H+SHA256H2` 融合；AES 四条指令仅走 `called()` 规范语义防 `+crypto` 二进制 `SIGILL`；64 位 `PMULL`/`PMULL2` 经 Karatsuba 加速）；`AT_HWCAP` 报 `FP | ASIMD | SHA1 | SHA2 | CRC32 | ATOMICS`（`AES` 与 `PMULL` 不上报，默认继续走更快的 NEON vpaes/软件路径），v8.0 之后扩展一律 `SIGILL`。 |
| NaN 按架构传播；FMA 运行时探测 | 标量/向量浮点遇 NaN 时走冷路径调核心按 `FPProcessNaNs` 算（`float` 夹具量不出开销）。Wasm `relaxed_madd` 规范不保证单次舍入，启动时用 `(1±2⁻²⁷)` / `(1±2⁻¹³)` 实测 f64 与 f32 均融合才开 `TRANSLATE_FMA`（~1 ns vs 核心三路径精确软件 FMA 15–23 ns）。 |
| `brk` 固定在映像末尾 | 与 WALI 程序一致，libc 自动退回 `mmap`，不改动内核 `Mm`。 |
| 解释器紧接主程序之后 | 不同于 Linux 放在 mmap 顶：两者同在内存起始段，`brk` 仍为程序末尾，mmap 区在其后，且主程序与解释器（musl 即 libc）天然共用一块翻译缓存。 |
| `PROT_NONE` 匿名映射延后清零 | Go 启动按 48 位地址空间探测 64 个高地址并反复 `mmap`/`munmap` 64 MiB + 预留 1.15 GiB，每次清零致单行 Go 启动 1.26 s，延后到 `mprotect`/覆盖/`mremap` 后降至 0.22 s。 |

**跨模块硬约定**：
- **隔离导入**：内核侧常驻仅 `loader.ts` 导入 `src/arm64/{elf,cache}.ts`；特性探测 `src/arm64/features.ts` 供 `engine.ts` 与 `persist-format.ts` 共用；浏览器侧落盘实现（`persist-format.ts`、`persist.ts`、`cache-store.web.ts`）独立打包为按需脚本 `arm64.cache.js`，由 `worker.web.ts` 经 `lazy('arm64.cache.js', 'h5boxArm64Cache')` 注入 `Platform.loadArm64Cache`（Node 宿主按需动态导入 `src/node/arm64-cache.ts`），`src/kernel/` 不 import Node 模块；`arm64.js` 通过 `Arm64Deps` 注入 `runtime/` 公共依赖，避免重复打包。
- **核心构建守卫**（`tools/arm64/build-core.mjs`）：先由 `decode.ts` 生成 `table.rs`，拒绝任何 `static mut`/`thread_local`，断言 `__data_end <= 0x8000` 且导入精确为 `env.memory` 与 `env.now`（纳秒时钟，供 `CNTVCT_EL0`）；实例化时 `core_abi()` 逐项校验布局，不匹配直接报错要求重编。`core.wasm` 依赖宿主 Wasm atomics、bulk-memory、mutable-globals、nontrapping-fp-to-int、sign-ext 与 SIMD128。
- **`mprotect` 全局生效**：为配合 `PROT_NONE` 延后清零（`Mm.uncleared`，与 `writtenRanges` 的交互见 [process-start.md](process-start.md)），`SYS_mprotect` 在 `prot !== 0` 时对**所有程序（含 Wasm）**进内核（`prot === 0` 仍在 Worker 内空返回）。因无硬件页保护，不经 `mprotect` 直接读写 `PROT_NONE` 映射（Linux 上会 `SIGSEGV`）会读到本进程残留字节。
- **Worker 池延迟消息**：`workerpool.ts` 将空闲 Worker 发来的非 `ready` 消息转交 `late`，内核据此接收线程临退出前发出的 `arm64-module`（与 `dl-module`）。
- **线程 `CLONE_PARENT_SETTID` 写入时机**：`runtime.ts` 把校验对齐后的 `ptid` 交给 `K.thread_spawn`，由 `kernel.ts` 在发消息启动新线程 Worker **之前**原子写入 `tid`——此前在 `thread_spawn` 返回后由父线程写，新线程已并发读 musl 线程表锁看到 0 被写回，多核高频建线程必崩。
- **`/dev/gpu` 与驱动 ioctl 纵深校验**：`syscalls.ts` 校验 `GPU_IOC_RING`（64 B 环头不越 `mem.size`）与 `GPU_IOC_CONNECT`（拒高 32 位非零回 `EINVAL`），`kernel/gpu.ts` 对 `abi === 'arm64'` 另加 `< 0x10000` 下界检查。**以后新增无 `_IOC_DIR` 方向位或含嵌套 64 位指针的驱动 ioctl，必须同步加入 `syscalls.ts` 与 `tests/unit/arm64-syscalls.test.ts` 全表守卫**。
- **V8 懒增长共享内存**：解释器 `inside()` 与 `runtime.ts` 报 `SIGSEGV` 前均执行 `memory.grow(0)` 重试一次，防止别的线程刚扩内存本线程尚未感知。
- **浏览器宿主约束与降级**：浏览器 `TextDecoder.decode()` 拒收 `SharedArrayBuffer` 视图（Node 接受，曾致浏览器动态链接程序解 `PT_INTERP` 全部 `ENOEXEC`），凡解 SAB 字符串须走 `shared/codec.ts` `utf8Decode()`（先拷贝）；frame 模式进程 Worker 从 `blob:` 启动无法用相对路径 `importScripts`，由内核按 `processWorkerUrl` 预算出绝对 `arm64.js` 地址（`Arm64Option.runtime`）随映像下发；引擎启动时以 `WebAssembly.validate` 探测 `return_call`，不支持尾调用的宿主退回全区域返回派发循环（慢但语义等价），共享内存不支持 `grow` 时翻译缓存退回固定 8 MiB。

## 地址空间

- **上限与拒载**：线性内存上限 **2 GiB**（`maxPages = 32768`，WALI 层指针为有符号 32 位）。ELF 任一段 `< 64 KiB` 或映像末尾 `> 2 GiB − 64 MiB`（`elf.ts`）直接 `ENOEXEC`；客户 64 位地址高 32 位非零或 `< 64 KiB` 一律 `SIGSEGV`（空指针解引用/调用均触发）。
- **64 KiB 以下保留区**：归核心与运行时专用（`1024..0x1a00` 核心常量；`0x8000` `CODE_*`；`0x8208` `PAIR_LOCK`；`0x8400` `CODE_FILES` 127 槽；`0xc000` `CODE_MAP`）。系统调用所有地址参数、iovec/`msghdr`/`execve`/`pselect6`、`/dev/webcodecs`（4 个 ioctl）的嵌套 64 位指针与 `/dev/gpu`（`GPU_IOC_RING`）环地址落在 `< 64 KiB` 或 `>= 2³²` 均回 `EFAULT`（防止 WALI 低 32 位截断覆写核心常量或锁）；`NULL` 仅在 `NULLABLE` 或 0 字节 `SIZED` 放行。
- **程序摆放与主线程栈**：
  - **PIE（静态与动态相同）**：主程序固定装在 `64 KiB + 2 MiB`（`PIE_BASE = 0x210000`），下方 2 MiB 为主线程栈，栈溢出落入 `< 64 KiB` 报 `SIGSEGV`；状态区与翻译工作区从 mmap 区分配。
  - **定址程序（`ET_EXEC`）**：按链接地址装入。链接低于 `0x210000`（如 Go 从 `64 KiB` 起）时栈从 mmap 区取（下方无保护间隙）；链接够高（GNU ld 4 MiB、zig/lld 16 MiB）时，`mainStack()` 把线程状态区（320 KiB）、翻译工作区（1 MiB）与至多 8 MiB 栈塞进程序下方空洞，避免额外扩内存（4 MiB BusyBox 进程从 7.2 降至 5.9 MiB）。但 `[0, Mm.base)`（页对齐后的 `image.end`）仍整段记为写过：未用到的低地址空洞计入进程用量、fork 复制与池回收清零。
  - **为何默认栈仅 2 MiB（非 Linux 8 MiB）**：`[0, Mm.base)` 整段参与 fork 复制与回收清零，实测 8 MiB 栈让一次 fork 慢约四分之一（且尝试过 fork 跳过 SP 以下反而更慢，因那段仍须清零）。
- **动态链接摆放**：解释器按 `main.end` 紧接主程序之后，`brk` 留主程序末尾，mmap 区在两者之后。拒绝 `ET_EXEC` 定址解释器（`ENOEXEC`：否则会压在程序上或程序下）。
- **参数与映射边界**：`argv`+`envp` 字符串加每项 8 B 指针上限 `ARG_MAX = 512 KiB`（2 MiB 栈的 1/4）、单串 `128 KiB`，`execve`/`spawn` 在销毁旧映像前查超限回 `E2BIG`。`mmap`/`mremap` 长度 `>= 4 GiB` 在换算层直接回 `ENOMEM`（2–4 GiB 亦受 2 GiB 线性内存上限拒回 `ENOMEM`，内核按页取整不能用 32 位位运算），`munmap` `>= 4 GiB` 回 `EINVAL`，`MAP_FIXED` 低于 `Mm.base` 回 `ENOMEM`。
- **内存上限计量与小限额降级**：进程 `limits.memory` 按线性内存计量，含每线程 320 KiB 状态区、主线程栈与 1 MiB 翻译工作区（仅映像缓存与内核模块 Map 不在线性内存内、不计入进程上限）；限额偏小时优先保栈，`arena` 映射失败（返回负值）时未命中缓存的热代码静默退回解释运行而不报错。
- **Go 内存占用**：Go 运行时预留 ~1.15 GiB `PROT_NONE`（页摘要 0.6 GiB + 清扫索引 0.5 GiB）：从未写过的全新 `PROT_NONE` 页不进入 `Mm.written`，因此 fork 不复制、回收不清；但复用曾写过区域的 `PROT_NONE` 仍记为 `Mm.uncleared` 且留在 `written` 中，fork 照常复制、回收照常清零（仅把清零延后到给权限时）。这部分预留仍计入 `usedBytes` 与 2 GiB 线性内存上限，留给堆约 800 MiB。突破 2 GiB 需 WALI 指针改无符号（到 4 GiB）或 memory64；稀疏大地址空间（数十 GiB）才需引入页表。

## 系统调用、线程与信号

AArch64 用 `asm-generic/unistd.h` 调用表，经 `src/arm64/syscalls.ts` 转入 WALI 层（x86-64 布局、32 位指针/size_t）。同布局调用直接按名转发；以下为不看容易踩坑的布局与语义差异（借线程状态区 60 KiB 暂存区换算）：

| 调用 | 差异与避坑要点 |
| --- | --- |
| `openat`、`fcntl(F_GETFL/F_SETFL)` | `O_DIRECTORY`/`O_NOFOLLOW`/`O_DIRECT`/`O_LARGEFILE` 四位与 x86-64 两两对调（`convertOpenFlags` 自反）。 |
| `fstat`、`newfstatat` | AArch64 `struct stat` 128 B（`mode` 在 16、`nlink` 32 位在 20）；WALI 144 B（`nlink` 64 位在 16、`mode` 在 24）。 |
| `readv`/`writev`/`preadv*`/`pwritev*` | `iovec` 16 B → 8 B，上限 1024 项；高 32 位非零回 `EFAULT`。 |
| `epoll_ctl`、`epoll_pwait*` | `epoll_event` 16 B（`data` 在 8）→ 12 B 紧凑（`data` 在 4）；单次上限 5120 项。 |
| `sendmsg`、`recvmsg` | `msghdr` 56 B → 40 B；`cmsg` 两边布局相同（`cmsg_len` 64 位、数据在 16、按 8 对齐）原地复用，收完写回三项长度/标志。 |
| `wait4`、`getrusage`、`sysinfo` | WALI 层按更大 libc 尺寸清零（272 B / 368 B），须填暂存区后仅拷 144 B / 112 B，否则踩坏客户栈。 |
| `fchown*`、`set*uid`、`set*gid` | 32 位 id 被 libc 零扩展，`-1`（不改）进来是 `2³²−1`：仅把 `2³²−1` 转 `-1`，**不可**按有符号截断（否则 `>= 2³¹` 变负，非 root 对自身 id `setuid` 得 `EPERM`）。 |
| `rt_sigaction`、`sigaltstack`、`rt_sigreturn` | `SIG_IGN` 为 `1`（WALI 为 `-2`）；`stack_t` 含 64 位 `sp`/`size`，`size < MINSIGSTKSZ(5120)` 或超出 4 GiB 回 `ENOMEM`，正在备用栈上改栈回 `EPERM`；`rt_sigreturn` 由运行时直接恢复（WALI 是空操作）。 |
| `mmap`/`munmap`/`mremap` | 改映射后（`MAP_FIXED`/解除/重映射）才通知代码作废；非匿名 `PROT_EXEC` 映射登记进 `CODE_FILES` 供共享缓存。 |
| `uname`、`rseq`、`clone3` | `uname` 改写 `machine` 为 `aarch64`；`rseq`/`clone3` 静默回 `ENOSYS` 不记日志（glibc 每线程必试）。 |

- **进程与线程（`clone`）**：无独立 `fork` 调用。`CLONE_THREAD` 新建 Worker 并分配独立状态区与核心实例，退出时 `munmap` 归还状态区与工作区；`ptid`/`ctid` 的 4 字节整字未完整落在 `[64 KiB, mem.length]` 内（起点须在 `[64 KiB, mem.length - 4]`），或 `CLONE_THREAD` 下 `CLONE_PARENT_SETTID` 的 `ptid` 未 4 字节对齐（内核走 `Atomics.store`；非线程 `fork` 直接 `setI32`，无此对齐限制），按 Linux 语义静默忽略不写。`CLONE_VM` 既不带 `CLONE_THREAD` 也不带 `CLONE_VFORK` 直接回 `ENOSYS`（进程间不共享内存，不能悄悄给副本）；`CLONE_VM|CLONE_VFORK`（vfork / `posix_spawn`）给内存副本，子进程 exec 前写入父进程不可见（glibc `posix_spawn` 报不回 exec 错误，以 127 退出）。fork 子进程清零继承来的 `CODE_LOCK`/`PAIR_LOCK` 并清空旧区域表；客户栈在线性内存里，**不需要 Asyncify**。
- **信号**：在系统调用返回与每 `SLICE = 65536` 条指令处检查 `signalPending()`。在客户栈（`SA_ONSTACK` 且未在备用栈上时压备用栈顶）建标准 `rt_sigframe`（含 FPSIMD 记录）；无 `sa_restorer` 时用状态区跳板；`SA_RESTART` 退回 `svc` 并恢复 `x0`。指令引发的 `SIGILL`/`SIGSEGV`/`SIGTRAP` 必须填 `si_code`（`ILL_ILLOPC`/`SEGV_MAPERR`/`TRAP_BRKPT`）、`si_addr`，`SIGSEGV` 还须填 `uc_mcontext.fault_address`——Go 运行时靠这两项把空指针转为可 `recover` 的 panic，缺 `si_code` 会直接当致命信号中止。

## 翻译

### 什么时候翻译

- **热点门槛 `HOT = 1000`**：从 400 调高到 1000，因为单模块翻译/编译/首次运行的固定开销在短命进程中抵不过省下的解释时间（`python3` 首跑快 20–25%）；代价是同一程序连跑第 5 次以后比 400 慢 20–25%（`python3 -S -c pass` 约慢 25 ms），且长直线循环（如 OpenSSL MD5 一圈 633 条）热前须整段解释 ~63 万条。曾试过跨进程共享到达计数（每 250 次加一、门槛 4000），10 次连跑内无收益，只是把翻译开销后移，未保留。
- **待取门槛**：映像缓存里已有的地址在区域表标 `SLOT_PENDING`，到达 `clamp(hot >> 4, 1, 25)`（默认 25）次才采用——避开只路过一次的代码白付实例化开销；实测 1 / 6 / 25 次耗时在噪声内。
- **工作区（1 MiB arena）映射时机**：主线程在开翻译时**启动即映射**（非懒分配），保证后续 `ld.so` 装库地址不随热点时机漂移，让跨进程缓存里的库翻译地址每次都能对上；其余线程仅在首次亲自翻译时懒分配。
- **编译失败静默降级**：模块遭引擎拒绝（`CompileError`）或 arena 校验异常（`RangeError`）时，该线程清空区域表并置 `cpu.hot = 0` 永久退回解释而不报错；单测靠断言“翻译后指令占比”防止翻译器缺陷被静默掩盖。

### 区域、调用与寄存器

- **区域上限与超限再收集**（`region.rs`）：沿直接分支收集至多 64 块、600 条指令、单块 250 条，不可归约回边切成区域出口；`16` 个相邻/已见区域打包进同一模块以摊薄模块开销（试过上限 600–4000，哈希仅快 0–8% 且更易撑爆 1 MiB 工作区，维持 600）。
  - 达到上限后的空块必须**正常离开**（而非旁路退出），否则派发循环不计数、超长循环尾巴永远解释（曾致 SHA-256 一圈 440 条里 190 条不翻）。
  - 超限时**再收一遍**并在已进区域表的地址处停下：避免超长循环（MD5 633 条）每次把循环头卷入、滑动切出十几个重叠区域。
  - **单次拷贝不变量**：代码生成只看定块时抄出的副本，副本同时作缓存记录的源——确保并发改代码时模块与源严格对应。
- **调用与返回**（实测 BusyBox `sh` 3.18 亿条：每 22 条就有一次调用/返回，占跨区域转移 97%，同处 `ret` 有 44% 跳往不同目标）：
  - 小且见过的被调函数（≤48 条、≤12 块、≤3 层；测过 16 明显慢，100/200 无增益）**按调用点并入**调用者区域，`ret` 仅比对 `X30` 后直通后续块（零状态区开销）。
  - 其余 `bl` 与全部 `blr` 翻为真实 Wasm `call`/`call_indirect`（最大嵌套 `DEPTH_MAX = 64`，利用宿主返回地址预测；`ret` 在 `depth > 0` 时直接返回，调用者核对预算与 `pc === next` 不符则逐层退回派发循环）。未并入调用之后的代码另起区域（并入函数内仍在本区域），在未满单批 16 区域且直接 `bl` 被调已见过或返回点已有到达计数时同批打包（试过穿过调用延伸区域，字节翻倍不提速）。`sh` 2 万圈 420 万次未并入调用（~3 ns/次）中约八成因被调函数先热落入他模块而走跨模块 `call_indirect`，要改直接 `call` 须将同一被调跨模块复制到多个模块中。
  - **经 PLT 直达**：认出标准 PLT 桩（可选 `bti c` + `adrp/ldr/add/br x17`），翻译时读 GOT 槽直达目标函数（跳过指回 PLT ±64 KiB 内的未绑定 lazy 槽），运行时比对槽值变化则退回解释，并将 PLT 桩与 GOT 槽记入源——使动态链接 `sh` 从慢三成追平静态版。
  - 放弃的优化：Wasm 无 callee-saved 寄存器，跨调用保活仍走宿主栈，因此未做 `x19–x30`/参数寄存器优化；`br` 仅占 `sh` 转移 2%、`awk` 7%，内联缓存收益低未做；`SLICE` 从 `65536` 拉到 `2²⁰` 无可测收益。
- **寄存器写穿与局部变量**：
  - 通用寄存器与惰性标志（`FK`/`FA`/`FB`，跨区域原样传递、仅在派发边界与 `nzcv` 互换）全部**写入即同步状态区**（write-through），出口/调用前/旁路零写回。原“仅出口写回”因每次访存旁路都把改过寄存器的活跃区间拉满整函数，致 V8 溢出栈占翻译执行时间 ~20%；改写穿后 `sh` 快 ~10%、`awk` 快 ~15%、Wasm 小 15%，仅极紧凑无访存循环变慢（空 `subs; b.ne` 0.72 → 1.08 ns，`float` −4%）。V 寄存器入口/调后全量加载，但在**单个基本块内延迟写回**（`vdirty` 位图，在访存旁路检查、调核心 `call()`、浮点 NaN 冷路径与基本块末统一刷回状态区），并针对 SHA-1/SHA-256 维护基本块内标量通道缓存（`Scache`：3 槽四通道 + 2 槽单通道），消除 64/80 轮循环中每 4 轮一次的 XMM 打包/拆包与百余次冗余 `v128.store` 导致的栈溢出。
  - 局部变量按首次出现动态声明：基线编译器入函数清零全部声明变量，固定声明 32 i64 + 33 v128 曾让 `md5sum` 慢 10%。
- **访存、旁路与核心调用**：
  - 单次无符号比较 `(addr − 64 KiB) > (limit − 64 KiB − 64)` 同时拦截 `< 64 KiB`、越界与高 32 位非零（`SLACK = 64 B` 覆盖最大结构向量访存）；0–64 KiB 偏移直接复用基址局部（`base_kept()`）；原子指令额外查对齐，未对齐旁路交解释器防 Wasm trap。
  - 旁路出口压成单个打包整数跳至 `sided()`（~7 B vs 旧 ~18 B，离入口超 400 万条退回旧法）；无区域用标志帮助函数的模块（python 启动占 5/6）把函数 0 缩为 `unreachable` 桩。以上将 python 启动 Wasm 从 ~38 B/条压到 ~32 B/条（并入使 `sh` Wasm 体积增约六成至 ~1,005 KB；剩余大头：写穿 14%/单次 7–10 B、访存检查 ~14 B/次、预算 6%/每块 7 B、收尾 5.6%/~120 B）。
  - 解码表 80 行中：**74 行**有内联快路径（含 `crypto_sha2`/`crypto_sha3` 全部 10 条 SHA-1/SHA-256 指令与基本块内 `MOV+SHA256H+SHA256H2` 窥孔融合），41 行在 `interp.rs` `called()` 中（其中 **37 行**有常用编码内联，`OP_FP_DP3` 仅在 `TRANSLATE_FMA` 开启时内联；**4 行** `ldstexcl_pair`/`casp`/`simd_scalar_3diff`/`crypto_aes` 全走核心调用——`lanes.rs` 对所有 `scalar` 三不同宽形式恒返回 `Some(false)`，`crypto_aes` 仅保规范语义不内联），2 行（`svc`/`brk`）在 `region.rs` 记为 `Class::Stop` 始终截断基本块；另 `IC IVAU` 属 `OP_SYS`（`Class::Plain`），在 `translate.rs` `effects()` 返回 `None` 处旁路退出交解释器执行。仍调核心的主要类别包括 CRC32（双 256 项查表加速）、AES（`AESE`/`AESD`/`AESMC`/`AESIMC`）、原子极值、非 `TPIDR_EL0` 系统寄存器、`FRINTA`/`FCVTA*`、半精度转换，以及 Wasm 缺整寄存器指令的 SIMD（按寄存器移位、32/64 位饱和、`SQDMULH`、`PMUL`/`PMULL` 经 3×32 位 Karatsuba 加速、`CLS`/`CLZ`/`RBIT`、估算与浮点 NaN 冷路径）。调用核心处理函数约 4 ns/条，但带活跃 V 寄存器时因宿主调用约定不保留向量寄存器跃升至 ~20+ ns（未内联的按寄存器移位 35–40 ns，64 位饱和/估算 50–170 ns）。
- **表满与回收**：区域表仅用半满（4096 项，待取至多 2048 项），新模块余量不足时**整表清空**再整体登记，保证模块内区域全在或全不在；摘掉模块时函数表槽按长度归还空闲表，不随作废次数无限增长。

### 共用

- **映像级无锁缓存与内存限额**（`cache.ts`、`engine.ts`、`loader.ts`）：每个可执行文件（动态程序为其与解释器对；`withInterpreter` 不再为单独的 `ld.so` 多建无用 256 KiB SAB）持有一块不在客户线性内存内的可增长 `SharedArrayBuffer`（256 KiB 起按 1 MiB 步长增至 32 MiB；不支持增长的宿主固定 8 MiB；最多 8,112 条记录，满后不再登记）。内核另维护已装载 AArch64 映像的 SAB 内存账本（默认上限 **128 MiB**，可经 `arm64: { memoryMaxBytes }` 调整），超限时按 LRU 整映像淘汰空闲缓存（正在运行的进程持有原有引用不受影响；各线程以记录字偏移作 `known` 与 `moduleOf` 的键，因此无法原地单条淘汰）。选用映像级独立 SAB 而非放进进程内存由内核搬运，使客体写不到、并发进程立即可见、exec 无拷贝、退出无回收。写入全程无锁（防 Worker 被杀持死锁）：先原子推高 `CACHE_TOP`、写记录、最后 CAS 进 `CACHE_LOG`；并发防重靠 64 槽 `CACHE_CLAIMS` + 100 ms `Atomics.wait` 超时接管（接管后须重扫日志防时间窗）。`scan()`/`forget()` 登记待取地址时检查 `core_register(..., SLOT_PENDING)` 返回值，遇 `REGISTER_FULL`（`0`）即停止继续注册 `SLOT_PENDING` 但保留 `known`，避免超过 2,048 区域的长尾缓存空转且达 `HOT = 1000` 后仍直接采用缓存模块而不重翻。
- **内容核对与多线程信任边界**：采用前先调 `core_mark()` 再逐字比对源指令，不信任登记者的代码内容。因翻译器工作在进程线性内存里，同进程其他线程可在翻译期间篡改 Wasm 字节：
  - 仅**单线程进程**（未曾 `clone` 线程）登记的记录 `RECORD_OWNER = 0`，供全盒跨进程共享且由内核留存编好模块；
  - 一旦进程创建过线程，记录带 32 位随机进程 `tag`（仅同进程兄弟线程采用、内核不留模块、至多占缓存一半）；放弃“私有内存翻译”（须拆开核心与客体共内存结构）与“内核重翻核对”（双倍耗时且内核须持核心）；
  - `engine.ts` 组装记录前校验 arena 头（区域数 `0..16`、源词数与偏移不越 `ARENA_BYTES`），遭兄弟线程篡改直接抛 `RangeError` 切回解释且不发布。
- **收录范围与库共享边界**：仅收录映像可执行段与进程登记的至多 127 个 `PROT_EXEC` 文件映射（`CODE_FILES`），每地址至多留 2 个版本，匿名 JIT 页不入缓存。同一程序多次运行因主线程 arena 预映射而库地址确定，库代码跨进程命中；**不同程序**间（如 `ls` 与 `cat`）`libc.so.6` 装在不同地址，不共享（要跨程序共享须内核按文件固定首选地址或改为地址无关翻译）。
- **编译一次（`keepArm64Module`）**：线程首次编译 `owner = 0` 记录后经 `arm64-module` 按 `CACHE_ID` 交内核留存，全量随后续进程/线程 `StartMessage` 下发（不区分本次是否用到，python 连跑十来个脚本后约 1,300 个；带别的进程已 tier-up 优化过的机器码，执行快一倍；进程 Worker 不回事件循环，无法中途接收；临退出前 Worker 被弃用时该消息可能丢失，下一进程重编即可）。模块硬编码了核心函数表槽位与 `Cpu` 布局，因此落盘缓存必须按核心摘要与宿主特性位联合失效。
- **V8 版本陷阱（Node 22 vs Chromium 158）**：Node 22（V8 12.4）对导入共享函数表的每个模块实例单独分配派发表（实测 `24 B × 表长`，2000 槽 × 500 模块即 24 MB），且每 1000 槽令实例化慢 ~14 µs（python3 基准取用 1,147 模块实例化耗 605 ms，占 17%）。Chromium 158 派发表归表所有，实例化仅 2–4 µs 且与表长无关。因浏览器为主目标，未针对 Node 22 改架构；Node 24（V8 13）派发表归表所有，预期已消除该项开销（未实测）。

### 缓存落盘

跨会话重启（浏览器刷新页 / Node 新进程）后，若仅靠内存缓存须重新翻译并越过 `HOT = 1000` 门槛。翻译缓存落盘（`src/arm64/{features,persist-format,persist,cache-store.web}.ts`、`src/node/arm64-cache.ts`）将 `owner === 0` 翻译记录流持久化，并在二次会话按需恢复与并行预编译：

- **缓存键与失效**（`persist-format.ts`）：键为 `sha256("h5box-arm64-tc:v1:" + coreSha256 + ":" + featureFlags + ":" + elfSha256 + ":" + interpSha256)`（64 位小写 hex）。其中 `coreSha256` 为 `arm64.core.wasm` 全量 SHA-256（任何核心或扩展指令改动自动失效），`featureFlags` 为 `(TAIL_CALLS ? 1 : 0) | (FMA ? 16 : 0)`，`elfSha256`/`interpSha256` 随 `Loader` 缓存每映像只算一次（静态程序 `interpSha256 = ""`；`.so` 变更依靠既有 `matches()` 源指令逐字校验自愈；若主程序与 `ld.so` 不变而某 `.so` 多次升级，受单地址至多保留 2 条记录限制，旧版失效记录会滞留在落盘前缀中、第 3 次起该地址暂不再入共享缓存，仍保证正确。当前 `AT_HWCAP` 为固定常量且不传入核心翻译器，若未来改为可配置并控制非法指令判定，须并入 `featureFlags`）。
- **二进制格式与损坏恢复（`H5A64TC` v1）**：48 B 定长头（`magic`、`version = 1`、`featureFlags`、`textLo`、`textHi`、`recordCount`、`payloadBytes`、`payloadCrc32`）加按 `CACHE_LOG` 时间顺序紧凑拼接的 `owner === 0` 记录流（多线程进程的 `tag !== 0` 记录永不落盘）。读回严格校验总长、头部字段、CRC32 与每条记录的区段/源字/Wasm 字节边界；任一不符均不污染目标 SAB，异步删除损坏条目并按空缓存继续运行。
- **双端存储驱动与限额**：
  - **浏览器**（`cache-store.web.ts` → 懒加载 `dist/arm64.cache.js`）：IndexedDB `h5box-arm64-cache-v1`（`meta` + `data` 双 store，仅存 `ArrayBuffer` 避开 WebKit 隐私模式 `Blob` 限制，`durability: 'relaxed'`，长连接带 `onversionchange`/`onclose` 重连）；默认全局上限 **64 MiB** 且不超源剩余可用配额 10%，单条超过上限直接跳过不清空既有缓存；写前核对同键 `recordCount`（并确认 `data` 存在防止孤儿 `meta`）避免并发标签页覆盖回退，单事务按 `lastUsed`（60 s 节流更新）LRU 淘汰至 80%，后台清理旧 `coreSha256` 条目；隐私模式/无 IDB/配额满静默降级。普通模式与隔离 `frame` 模式均自动归属内核源。
  - **Node**（`src/node/arm64-cache.ts`）：目录默认 `$XDG_CACHE_HOME/h5box/arm64`（回退 `~/.cache/h5box/arm64`，macOS `~/Library/Caches/h5box/arm64`，Windows `%LOCALAPPDATA%\h5box\arm64`），目录 `0o700`、文件 `<key>.tcache` `0o600`。读盘以 `O_NOFOLLOW` 先读 48 B 头并完成 `validateHeaderMatch` 校验后再扩 SAB 零拷贝 `fs.readSync` 直读（校验全过后原子发布 `CACHE_TOP`/`CACHE_LOG`，失败原地清零回滚）；写盘单条超限直接跳过，经同目录 `<key>.<pid>.<rand>.tmp` 在 `rename` 前比对已有 `recordCount` 防并发小缓存回退覆盖并原子替换；默认全局上限 **128 MiB** 按 `mtime` LRU 淘汰至 80%，同时清理超 5 分钟遗留 `.tmp` 与超 30 天陈旧 `.tcache`。
- **门槛、刷盘时机与启动前缀并行预编译**：
  - **短命令不落盘**：首次落盘须满足 `owner === 0` 记录 `>= 32` 条**或**打包字节 `>= 256 KiB`（过滤 `true`/`echo`/`--version` 等短命令）；后续增量须新增 `>= 16` 条或 `>= 128 KiB`；单映像默认截取前 **16 MiB**（保留启动热路径，且增量统计同受 `maxImageBytes` 截断不重复写盘）。
  - **异步防抖与退出刷清**：AArch64 进程退出时登记 1,000 ms 防抖后台刷盘（同键写串行化）；`box.shutdown()` / `KernelService.shutdown()` 扫描全部在跟踪映像并等待异步刷清与损坏删除完成；Node 侧 `kernel.stop()`（CLI 短命退出）对未刷盘映像执行限时同步原子写（单次至多 2 映像 / ≤ 8 MiB，写入失败不推进已保存计数也不白耗预算）。
  - **启动前缀并行预编译**（`persist.ts`）：Web 平台不支持向 IndexedDB 持久化 `WebAssembly.Module`，落盘仅存 Wasm 字节码；二次会话 `load()` 还原 SAB 后立即对启动前缀（`<= 256` 条且累计 Wasm `<= 2 MiB`）执行 `Promise.all(WebAssembly.compile)` 并行预编译（三浏览器均稳定通过），超出前缀的长尾记录不阻塞 `load()`，由内核后台每批 16 条让出宏任务慢编或由 Worker 按需采用。
- **安全边界**：只防跨盒边界（宿主配额/磁盘 DoS、路径穿越、损坏与版本错配），不做盒内按 UID/PID 拆分。因库 API 默认不落盘，启用 `rootfsSha256`/`snapshotSha256` 钉死镜像时同样不会隐式读写持久化缓存，须由嵌入方显式传 `arm64: { cache: true }`。浏览器端 IndexedDB `h5box-arm64-cache-v1` 仅作 CRC-32 防损坏校验而无密码学认证，属盒所在源上的同源存储：若同源运行了不可信 JS（如 Portal 网页、盒内 `jsExecutables` 或非 frame 模式下的不受信任脚本），其可向该库写入伪造的合法 CRC-32 条目，在后续重启的新盒中向“已钉死摘要”的 AArch64 进程注入任意 Wasm（仍受 Wasm 沙箱约束、不逃逸宿主，但打破了 `rootfsSha256`/`snapshotSha256` 的跨会话代码完整性保证）；**若依赖 `rootfsSha256`/`snapshotSha256` 抵御同源 JS 跨会话持久化篡改（如开了 Portal 或 `jsExecutables`），勿同时开启同源 IndexedDB `arm64.cache`**。

### 数字

以下除标注浏览器版本外，均测于 4 核云端容器或 12 核工作站（`AMD Ryzen 9 7900`，绑核 `0-15`）、Node 22（容器常见 20–30% 抖动）。

- **体积**：`src/arm64/core.wasm` **160,239 B（Node zlib gzip -9 61,755 B，`__data_end = 0x1a00`）**；合并主干 `3c348c0` 基线 `dist/arm64.js` 35,922 B（gzip 15,289 B），常驻增量 `kernel.worker.js` +7,303 B、`process.worker.js` +524 B、`h5box.js` +30 B、`frame.js` +14 B、`lite.js` +8 B（加密扩展一期未增加首屏及 `arm64.js` 字节）。加入翻译缓存落盘与内存上限后（相对 `a008b01e` 基线）：新增按需懒加载 `dist/arm64.cache.js` **13,435 B（gzip -9 5,526 B）**，`dist/arm64.js` +96 B（39,830 B），常驻增量 `h5box.js` +104 B（111,360 B）、`kernel.worker.js` +3,081 B（579,879 B）、`process.worker.js` +0 B（125,558 B），`h5box-dist` 整包 +15.8 KiB（2.22 MiB，守住 2.5 MiB 上限）；未开启 `arm64` 或未开启 `arm64.cache` 的普通盒零下载增量。
- **编译与传输代价**：V8 验证+基线编译 ~75 ns/B，优化编译 ~0.4 µs/B（与函数大小无关）。1,000 模块（~2.8 KB/个）随启动消息发送：Chromium 新 Worker 6–9 ms、复用 Worker 0.6–1.7 ms（Node 27 / 0.5 ms），自行编译需 62–76 ms。冷启动后台编译 Worker 实测收益 `< 1%`；二次会话读盘后对就绪字节码做启动前缀并行 `WebAssembly.compile` 可压掉 55–75% 的串行编译耗时。

**二次会话落盘缓存实测（Alpine 3.22 动态包，未插桩生产产物，3 次中位数，ms）**：

- 浏览器端测于 Chromium 153（持久化 profile、内存未压缩 `alpine.h5img`，会话 1 与会话 2 之间经 `about:blank` 整页刷新重建全部 Worker 与 IndexedDB 连接）；Node 端测于 Node 22.23.5（每次会话起全新独立 OS 子进程排除 V8 `NativeModuleCache` 残留，`kernel.stop()` 同步落盘 `.tcache`）。预热 `busybox true` 均未触发落盘（短命令门槛生效）。

| 负载 | 环境 | 关闭缓存冷启动 | 开启缓存冷启动 | 二次会话命中 | 相对冷启动降幅 | 同会话 Warm2 | 落盘条目 / 体积 |
| --- | --- | --: | --: | --: | --: | --: | --- |
| `bash` 1000 圈循环 | Chromium 153 | 139.7 | 142.8 | **100.5** | **−42.3 ms（−29.6%）** | 39.5 | 199 条 / 1,514 KiB |
| `python3 -c pass` | Chromium 153 | 227.2 | 219.7 | **164.8** | **−54.9 ms（−25.0%）** | 99.0 | 239 条 / 1,565 KiB |
| `python3` 导 `json/re/sqlite3` | Chromium 153 | 407.1 | 400.4 | **320.3** | **−80.1 ms（−20.0%）** | 189.7 | 386 条 / 2,349 KiB |
| `sqlite3` 5000 行递归查询 | Chromium 153 | 57.4 | 61.2 | **47.7** | **−13.4 ms（−22.0%）** | 12.6 | 44 条 / 560 KiB |
| `bash` 1000 圈循环 | Node 22（独立进程） | 143.5 | 141.5 | **94.6** | **−46.9 ms（−33.1%）** | 46.8 | 193 条 / 1,500 KiB |
| `python3 -c pass` | Node 22（独立进程） | 245.8 | 243.6 | **186.5** | **−57.1 ms（−23.4%）** | 129.6 | 239 条 / 1,561 KiB |
| `python3` 导 `json/re/sqlite3` | Node 22（独立进程） | 484.7 | 498.8 | **389.3** | **−109.6 ms（−22.0%）** | 306.1 | 382 条 / 2,354 KiB |
| `sqlite3` 5000 行递归查询 | Node 22（独立进程） | 56.0 | 56.6 | **41.6** | **−15.0 ms（−26.5%）** | 16.2 | 44 条 / 560 KiB |

> 说明：二次会话未追平同会话 `Warm2` 是平台与会话边界所致：① V8 动态分层编译要求函数实际执行消耗预算才触发 TurboFan 优化，`WebAssembly.compile()` 仅产 Liftoff 基线代码（`Warm2` 复用的是冷启动已跑热的 TurboFan 机器码）；② 新会话首次读 `.h5img` 动态库与预热内核 JS JIT 另占 7–35 ms。`python3` 导包（382–386 条）按启动前缀预算仅阻塞预编前 256 条，其余后台/按需编译，防止大缓存拖慢启动。

**浏览器（Chromium 158）同盒连续运行中位数（ms）**：

| 负载 | 第 1 次 | 第 2 次 | 第 3 次 | 第 4 次 | 说明 |
| --- | --: | --: | --: | --: | --- |
| 静态 BusyBox 60 进程脚本（`ls`/`md5sum`/`expr` ×20，8 样本） | 523 | 411 | 337 | — | Wasm 版 toolbox 140–200 ms；单进程拆解：fork 1.9 ms（抄 6.2 MiB）、exec 1.2 ms、系统调用 0.6–1.7 ms、**指令执行仅 0.1–1.1 ms（~8%）** |
| Alpine `python3 -S -c pass`（6 样本） | 404 | 186 | 155 | 128 | 首次翻 226 模块 / 1.15 MB（~32 B/条）；热后执行 85–100 ms、系统调用 10–16 ms、实例化 3–8 ms；原生 10–20 ms |
| Alpine `python3 -c pass`（带 `site`，6 样本） | 219 | 181 | 171 | 164 | 连跑 8 短脚本后缓存 10.3 MiB / 1,304 条 |
| Alpine `python3` `import json, re…`（6 样本） | 570 | 410 | 375 | 356 | |

- **启动拆解与 Node/Chromium 系统调用差距**：Chromium `python3 -S -c pass` 共 3,570 万条指令中仅 272 万条因未达门槛走解释（跨进程共享计数最多省 ~10 ms），其余翻译后代码因启动分支密集 ~2 ns/条（长跑稳态 ~0.85 ns/条）；首次翻译+验证+基线编译合计 ~97 ns/B；PIE 程序（如 `python3`）fork 仍照抄 2 MiB 栈与 1 MiB 工作区。同一启动的系统调用在 **Node 22 约 70 ms**（大头在 `mmap` 复用内存清零，1 MiB ~0.2 ms），而 **Chromium 158 仅 10–16 ms**（约 5 倍差），在 Node 上剖析启动勿误判为翻译或编译瓶颈。

**Node 22 新内核首次运行真实程序（Alpine 3.22 动态包，含翻译，29 条负载两种引擎输出逐字一致，ms）**：

| 负载 | 只解释 | 翻译 | 负载 | 只解释 | 翻译 |
| --- | --: | --: | --- | --: | --: |
| `python3`（json/zlib/re/decimal/大整数等） | 18,319 | 6,490 | `bash`（3 万圈算术与关联数组） | 18,655 | 1,654 |
| `python3` sqlite3 插 5 万行再查 | 4,951 | 1,429 | `xz -9` / `zstd -19` / `bzip2`（1.3 MB） | 21,648 / 14,445 / 3,877 | 2,204 / 2,067 / 562 |
| `perl`（20 万哈希 + 正则） | 1,264 | 434 | `grep -E/-P` + `sed -E` / `gawk`（20 万行） | 25,743 / 6,307 | 2,111 / 603 |
| `lua5.4`（20 万排序 + 100 万 `sin`） | 8,346 | 787 | `sqlite3`（30 万行递归） / `jq`（2 万对象） | 12,414 / 8,229 | 1,217 / 1,995 |
| Go 测试程序（goroutine/GC/定时器） | 904 | 407 | | | |

- **CPython 自测与短命令**：`python3-tests` 61 模块（~1.2 万条）翻译下 55 全过，余 6 个与解释一致（musl Latin-1 locale/`fpathconf`、2 MiB 栈深递归、`>2 GiB` 文件/`F_NOTIFY`）。同内核短命令中位数：静态/动态 BusyBox `true` 4 / 5 ms、Debian glibc `ls` 12 ms、Alpine `openssl version` 30 ms、Go 单行 ~220 ms（大头在起 Worker）。

**Node 22 稳态吞吐与微基准（翻译后）**：

| 负载 | 当前值 | 说明 |
| --- | --- | --- |
| 核心纯解释（`sh`/`md5sum`/`awk`/`compute`） | 60–190 MIPS | 翻译通常提速 3–7× |
| BusyBox `sh` 2 万圈（3.18 亿条） | ~1,250 MIPS（99.7%+ 翻译） | 动态版经 PLT 直达与静态持平；236–289 ms |
| BusyBox `awk` 浮点 20 万圈（10.5 亿条） | ~1,800 MIPS（99.98% 翻译） | 553–586 ms |
| BusyBox `md5sum` 1.1 MB（1,170 万条） | 1,000–2,000 MIPS | 紧凑循环无调用 |
| `float` 夹具 ×40（6,000 万条，47% 浮点） | ~1,200 MIPS（本机 `-O2` 31 ms 的 ~1.6×） | 写穿比旧版慢 ~4% |
| `neon` 夹具 ×40（5,100 万条，169 种形式） | 22.8 ms（解释 381 ms） | 调核心占比 0.1% |
| `openssl speed -evp`（16 KiB，默认 `OPENSSL_armcap=0x19`） | sha256 437（1 KiB 322）、sha1 954（1 KiB 552）、aes-128-gcm 172、aes-128-cbc 290 MB/s | 开启 `HWCAP_SHA1`/`SHA2` 后较标量（sha256 209、sha1 419 MB/s）提速 2.09× / 2.28×；AES/GCM 仍走 NEON vpaes，基本块延迟写回附带令 GCM 快 30%（工作站 Node 22.23 三次中位） |
| 单条内联 SIMD / 单次调用加返回（减空循环） | SIMD 1.0–1.4 ns（`ld3` 6.8 ns，半精度 `fcvtl` 调核心 51 ns） | 并入调用量不出；`bl` 2.8–4.4 ns；`blr` 4.1 ns |

## 多线程

### 内存序

- **映射**：普通访存 → Wasm 普通访存（ARM 宿主同硬件序、x86 更强）；`LDAR`/`STLR` → Wasm 原子读/写（未对齐走解释器“屏障+普通+屏障”）；`DMB`/`DSB` → `atomic.fence`（musl `a_store`/`pthread_spin_unlock` 靠 `dmb ish` + 普通写，仅改 `LDAR`/`STLR` 不够）。未映射前 `smp order` 的 SB 测试在 x86 20 万轮里出 1.8–3.3 万次禁止结果，映射后为 0。
- **不分单/多线程模式**：x86 实测单次 `STLR` 比普通写多 5–6 ns、`DMB` ~13 ns、`LDAR`/`ISB` 近 0，单线程 musl 程序极少执行（`sh`/`awk` 无可测差），换来翻出字节与线程数无关、直接跨进程共享。
- **未覆盖项与后续优化红线**：人为地址依赖（`eor x, y, y` / `sub x, y, y`）会被宿主引擎常量折叠为 0（仅 litmus 测试构造，尚未引入可变零全局）；所有测试均在 x86 宿主跑过，**消息传递（MP）等弱序重排尚未在 ARM 宿主实测**。当前翻译器尚未做访存合并、常量折叠与跨访存寄存器缓存，**以后引入任一项优化都必须逐项重审，确保有序访问（`LDAR`/`STLR`、屏障、原子）不可挪动、不可合并**。

### 原子操作

- **`LDXR`/`STXR`**：监视器记“地址 + 大小与形式 + 读出值”，`STXR` 仅在同地址同形式下用原子 CAS 比对交换（大小/形式不符直接失败不存），**分不出 ABA**（实际 musl/glibc/libstdc++ 自旋与引用计数够用）。
- **`LDXP`/`STXP`/`CASP`**：32 位对（8 B 对齐）合为单次 64 位原子读/CAS；64 位对（16 B 对齐，Wasm 无 128 位原子）在 `LDXP` 读与 `STXP`/`CASP` 交换两边均持全进程锁 `PAIR_LOCK`（`0x8208`），彼此原子且防撕裂（满足 C11 16 B 原子与无锁 Treiber 栈），但与普通 `STP` 之间非原子。未对齐的独占/对访问退化为非原子。

### 代码变了

- **语义边界（不监视写）**：仅靠 `IC IVAU` 与 `munmap`/`MAP_FIXED`/`mremap` 触发作废，**不靠页写保护监视写代码页**；违背 AArch64 规范改写指令却不刷指令缓存的客户不会触发作废（排查此类不守规矩客户的调试思路为在区域入口核对指令哈希）。
- **全进程作废协议**（`cpu.rs` `CODE_*`，`jit.rs` `mark`/`invalidate`）：
  1. 凡读代码用于翻译或采用校验（`core_mark`），须**先置 64 KiB 粒度位图 `CODE_MAP` + `atomic.fence` 再读指令**；
  2. `IC IVAU`、`munmap`、`mmap(MAP_FIXED)`、`mremap` 须在**内存变更之后**调 `invalidate()`（先 `atomic.fence` 再查位图，无翻译过的 64 KiB 块直接返回，否则持 `CODE_LOCK` 写入 64 项环 `CODE_RING` 并递增 `CODE_EPOCH`；`mprotect` 不改内容不记）；
  3. 各线程在派发循环与翻译后的 `ISB` 处比对 `CODE_EPOCH !== cpu.seen` 触发 `EXIT_SYNC`，按模块范围**整模块**摘除（模块内直接尾调用不可单摘）；落后 **≥ 64 次**（不能是 `> 64`，因写方先写 `n % 64` 槽再加 epoch，恰好落后 64 时最老槽可能正被覆写）则整表清空。
  4. 线程在翻译代码内最晚一个 `SLICE`（65,536 条）回派发循环同步，或在 `ISB` 立即同步；`CTR_EL0` 报 4 KiB 行以减少 `IC IVAU` 次数。
- **快照回滚**：快照只管根文件系统、不含进程状态（[snapshots.md](snapshots.md)），回滚杀进程不改已有进程内存；放回旧程序后装载器按 inode mtime/大小识别变更并建新映像与缓存。

## 测试与核对

- **证明链与盲区**：核心由 8,030 条 Unicorn 2.1.4 向量（含 320 条加密扩展向量：80 `crypto_aes`、80 `crypto_sha2`、160 `crypto_sha3`；FP/ASIMD 与加密扩展用 Cortex-A72 型号，其余用全功能型号含 LSE）+ FIPS 197（AES-128/192/256）与 FIPS 180-4（SHA-1/SHA-256）规范向量 + 手写 `RARE`/精确整数 FMA（单双精度各 4.5 万难舍入组）+ 本机 C 参照夹具（`compute`/`flow`/`float`/`neon`，`float` 关自动向量化与隐式融合）作证；翻译器与核心解释器锁步比对（向量、`CALLED` 区域中段同步、600+400 种子随机程序、SHA256 窥孔融合与标量缓存定向测试及夹具）。**盲区**：云端无法装 `qemu-user`，尚无全程序级 `qemu-aarch64` 对拍；未内联行两边跑同一处理函数，仅靠向量与手写用例防双边同错。
- **Unicorn 2.1.4 怪癖与向量生成约束**（`tests/programs/arm64/gen-vectors.py`）：窄于 64 位 `LDSMIN` 等误拿全 `Rs` 比较（向量仅留 64 位，窄版在 `arm64-core.test.ts` 手写）；独占监视器跨次残留（每次先执行 `CLREX`）且缓存 TB（须调 `ctl_remove_cache`）。`gen-vectors.py` 与 `tests/unit/arm64-machine.ts` 各维护一份 `initial()` 初态函数，改一侧必须同步改另一侧；每行使用独立 PRNG（增改单行不扰动他行向量）；Unicorn 仅装在临时 venv 生成向量，不入库。
- **外部包与常用命令**：
  - 第三方测试程序（Alpine / Debian / Go）不入库，用 `node tests/programs/arm64/fetch.mjs` 按 sha256 取到 `demo/apps/arm64/`（缺则跳过；上游镜像只留最新修订，失效需更新脚本版本与摘要）。
  - 改翻译器或缓存后必跑：`node --test tests/unit/arm64-*.test.ts`（含落盘格式校验 `arm64-persist-format.test.ts`，约 1 分钟；随机程序失败会打印原始指令字供单步定位）与 `tests/integration/arm64.test.ts`、`tests/integration/arm64-persist.test.ts`；浏览器步骤为 `52-arm64.mjs`、`52-arm64-cache.mjs` 与 `52-arm64-demo.mjs`。
  - **漏翻排查与机器码剖析**：用 `cpu.coreCount - cpu.coreTranslated` 检查翻译后仍在解释的指令数（偏高时在派发循环按入口/旁路来源临时计数），健康基线为 `sh`/`awk`/`gzip`/`bzip2` 0.002–0.05%、`openssl` 哈希 0.7–2%、Debian `sha256sum` 0.09%。用 V8 `--prof --print-wasm-code` 剖析翻译后机器码并按地址归类指令时，**须对进程 Worker 临时滤掉这两个参数**。
  - **新增一条指令同步清单**：`decode.ts` → 重生成向量（`gen-vectors.py > tests/unit/arm64-vectors.json`）→ 核心处理函数（`interp.rs`/`fp.rs`/`simd.rs`/`lanes.rs`）→ `interp.rs` `called()` + `translate.rs` `effects()`/`veffects()` + `arm64-jit.test.ts` `FULL`/`CALLED` + `arm64-random.test.ts` → `node tools/arm64/build-core.mjs`（若属 v8.0 后扩展，先补 `AT_HWCAP` 与 `gen-vectors.py` `judge()`）。`arm64-core.test.ts` 另守卫 `Cpu` 所有 setter 均有 getter（防止类似曾出现过的只写属性读出 `undefined`）。

## 已知限制与未解决项

- **浮点边界（`fp.rs` 偏离项）**：舍入恒为就近偶数（忽略 `FPCR` 舍入模式与 `DN`/`FZ`/`AH`）；`FPSR` 仅 `QC` 准确，其余异常标志（IOC/DZC/OFC/UFC/IXC/IDC）恒 0。若补，应限定在非默认 `FPCR`/触碰 `FPSR` 时退回解释器，不拖慢翻译路径。
- **ARMv8.0 之后扩展**：半精度算术（FEAT_FP16）、点积、RDM、FHM、FCMA、`FRINT32/64`、`FJCVTZS`、BF16、I8MM、SVE、ARMv8.3 `LDAPR` 与 ARMv8.2+ 加密扩展（SHA3/SHA512/SM3/SM4）均 `SIGILL` 并写内核日志；ARMv8.0 加密扩展全部 14 条指令（SHA-1/SHA-256/AES）与 64 位 `PMULL` 均已具备规范语义，默认 `AT_HWCAP` 仅开放 `SHA1`/`SHA2`（`AES`/`PMULL` 维持不上报，避免拖慢默认 NEON 路径）。
- **缓存与内存上限**：
  - 跨映像内存 SAB 总量限额（默认 128 MiB 整映像 LRU 淘汰空闲缓存，因各线程以记录字偏移索引 `known`/`moduleOf` 仍不做原地单条 LRU）与跨会话落盘（`arm64: { cache: true }` / CLI `--arm64` 默认开）**已实现**；
  - `jit.rs` 区域表开放寻址探测循环无 `REGION_ENTRIES` 步数上限（单进程自损填满 `BLOCK_REGIONS` 可致自身 Worker 死循环，须外部 `kill`）；
  - 跨程序不共享库翻译、多线程程序不跨进程共享翻译。
- **动态链接、系统与自改代码**：未测 Debian glibc `python3`、真实 lazy binding 与 `dlclose` 同址换库；无 vDSO（`AT_SYSINFO_EHDR`）；`/proc/self/maps` 与 `/proc/self/exe` 未按 ELF 段上报；PIE 与低定址主线程仅 2 MiB 栈，所有程序均忽略 `RLIMIT_STACK`/`PT_GNU_STACK`（CPython 深递归测试 `test_functools`/`test_exceptions` 因此 `SIGSEGV`）；`CODE_MAP` 64 KiB 粒度只增不减且频繁重编页无退避，含自带 JIT 的大客户（Node/LuaJIT）尚未实测。
- **信号缺口**：`kill`/`tkill` 等外部信号 `siginfo` 仅含信号号（无 `si_pid`/`si_uid`/`SI_USER`），不支持 `sigqueue` 值、`rt_sigreturn` 恢复 `uc_stack` 与 `ESR` 记录；glibc 信号帧未专项测。
- **浏览器与 ARM 宿主缺口**：Node 22 及 Chromium 153 / Firefox 155 / WebKit 26.6（Linux 构建）已全过 `52-arm64.mjs`（含动态链接 Alpine BusyBox）与 `52-arm64-cache.mjs`（含隔离 `frame` 模式 CSP 放行 `arm64.js`/`arm64.cache.js`/`arm64.core.wasm`、刷新整页 IDB 命中、损坏自愈与三端并行 `WebAssembly.compile`）；Firefox/WebKit 的 `relaxed_madd` 融合性、跨 Worker 传编好模块是否免重编及真 Safari 尾调用（无尾调用时可自动退回派发循环，但未在真 Safari 实测）/同步编译上限未测。ARM 宿主手动工作流已建（`.github/workflows/arm64-order.yml`，`ubuntu-24.04-arm` 及公开库 `macos-14`，每日 UTC 限 3 次），但尚未在真 ARM 宿主跑出实测结论，也尚未用真机替代 Unicorn 裁判；`arm64-jit.test.ts` 缺强制关闭 `TRANSLATE_FMA` 对照用例，`smp order` 缺 `LDAXR`/`LDAXP` 与 128 位并发读测试。
- **参考与许可**：未抄录外部代码，核心无第三方 Rust crate 依赖。控制流与支配树照 Ramsey（ICFP 2022 “Beyond Relooper”）与 Cooper–Harvey–Kennedy，双精度软件 FMA 照 Boldo–Melquiond（2008），其余思路对照见 [arm64-jit-survey.md](arm64-jit-survey.md)。入库静态夹具链接的 musl（MIT）/compiler-rt 与 `core.wasm` 链接的 Rust `core`/`compiler_builtins` 均已登记 `NOTICE`；`fetch.mjs` 取回的 GPL/LGPL 等第三方包不入库也不随 dist 发布。
