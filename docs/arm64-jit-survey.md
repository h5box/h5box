# AArch64 翻译：同类项目对照与外部依据

> 2026-12-07 调研精简版：仅保留读本仓代码推不出的外部项目实现与自测数字、JS/Wasm 引擎与架构暗坑、取舍依据及未闭环缺口。h5box 现行实现与数字以 [arm64-jit.md](arm64-jit.md) 为准，浏览器 Wasm 特性覆盖见 [browser-capabilities.md](browser-capabilities.md#l-wasm-编译选项)。外部数字出处见文末“来源”。

## 同类项目对照

| | h5box（现状，[arm64-jit.md](arm64-jit.md)） | waarm64（ARM64 → Wasm） | QEMU（linux-user / Wasm 后端） | FEX / box64 | v86 |
| --- | --- | --- | --- | --- | --- |
| 翻译单位 | 区域（≤64 块/600 条），≤16 区域/模块 | 区域（≤64 块），14–27 区域/模块 | TB；Wasm 后端 1 TB/模块 | 块 / 多块 | 1 页（≤3 页）/模块，`br_table` 状态机 |
| 门槛与编译 | 1,000 次，客户线程同步编 | 1,000–2,000；独立编译 Worker 下发各 vCPU | Wasm 后端 1,500 次，各线程同步编 | 原生 | 20 万条；异步编 |
| 线程共享 | 映像级无锁 SAB 缓存（单线程记录内核留模块，多线程按 tag 同进程共享）；每线程独立表 | 1 份共享缓存；每 Worker 独立函数表与跳转缓存 | 1 份共享缓存，每 vCPU 跳转缓存（Wasm 后端每线程各编） | 共享（FEX 2506 起） | 单 CPU |
| 自改代码 | 64 KiB 位图 + `CODE_EPOCH`/64 项环；`IC IVAU`（4 KiB 行）与 `munmap`/`MAP_FIXED`/`mremap` 记范围（`mprotect` 不触发），`ISB`/派发整模块摘除（落后 ≥64 全清） | `IC IVAU` 摘单页写日志，他核派发追日志，`ISB` 落后退出，`IC IALLU`/全清开新代 | 写保护 + `IC IVAU` 按范围（`CTR_EL0.DIC` 强制 0）；`ISB` 结束 TB | 写保护，页过热退解释（box64） | 软件 TLB 标代码页 |
| 内存序 | 不分单/多线程：`LDAR`/`STLR` → Wasm 原子，`DMB`/`DSB` → `atomic.fence`（`LDAPR` `SIGILL`；自异或/自减未防折叠） | `LDAR`/`STLR` → 原子；多 vCPU 时 `DMB`/`SSBB`/`PSSBB` → `atomic.fence`（单 vCPU 省略）；自异或/自减用可变零全局 | 普通访存无屏障，并行模式 `DMB`/`DSB` → `tcg_gen_mb`（Wasm 后端 → `atomic.fence`）、`LDAR`/`STLR` 加获取/释放屏障 | FEX 模拟 TSO；box64 按程序开 `STRONGMEM` | — |
| 访存 | 地址即偏移，单次无符号比较，无页权限 | 软件 TLB（16,384 项），有页权限 | softmmu；Wasm 后端 memory64 | 宿主 `mprotect` | 软件 TLB |
| 调用与返回 | 小被调并入区域；其余 `bl`/`blr` 与 `ret` 走真 Wasm `call`/`return`（深度 ≤64，失配或 `depth=0` 查表）+ PLT 直达 | `BL`/`RET` → 真 Wasm `call`/`return`（深度 ≤64，失配查表） | 查表跳转，无返回预测 | 影子栈，失配重置 | 回主循环 |
| 语义与裁判 | Rust 核心为唯一完整语义源（整寄存器 SIMD 经 `lanes.rs` 泛型共用，未内联行经 `called()` 调核心，热点内联作优化）；Unicorn 2.1.4 向量（7,710 条）+ 精确 FMA + 本机 C 夹具 + 1,000 随机程序锁步 | 真机 + litmus | 单份 TCG（解释器 TCI 复用）；RISU 对真机 | FEX 单份前端；box64 双份靠 `DYNAREC_TEST` 锁步，CI 跑三代 ARM 真机 | — |

## 缓存、作废与编译策略

共享缓存、跨线程范围作废、`ISB` 同步与 `HOT = 1000` 均已落地（[arm64-jit.md](arm64-jit.md#共用)、[代码变了](arm64-jit.md#代码变了)）；外部实测、引擎约束与遗留差距：

- **共享缓存收益**：waarm64 在 4 vCPU Debian / Chromium 冷 `go build` 300 s 循环中，4×40 MiB 私有缓存 **143–150 s / 296 MIPS / 全清 ~76 次**，1×160 MiB 共享缓存 **48–81 s / 755 MIPS / 1 次**（总量不同，看量级）；FEX 2506 改线程共享后编译耗时降 **25%**。
- **跨 Worker 共享机器码与 Firefox 138 坑**：V8、SpiderMonkey 均经 `[Serializable]` 在 Worker 间共享编好机器码；V8 另有按字节去重的进程级缓存，waarm64 测第二个 Worker 首调 5 MB 模块仅 **3.6 ms**（首次 **22.8 ms**）。**Firefox 138 起拒收以 `SharedArrayBuffer` 为底的视图编 `WebAssembly.Module`**，因此 `src/arm64/engine.ts` 编译前必须 `.slice()` 拷贝。
- **整模块回收与摘除约束**：**V8 只能整模块回收 Wasm 机器码**（waarm64 试过逐区域回收不行，只能逐区域摘表项、待模块内所有区域摘空后再整丢模块，此为内存回收约束）；h5box 另因同模块区域间存在直接 `call`/`return_call` 绕过区域表，命中任意区域重叠即须立刻整模块摘除（此为正确性约束）。
- **跨线程作废与同步边界**：ARM 上单核执行 `IC IVAU` 对全核生效、`munmap` 作用于整个进程，故跨线程作废是架构正确性要求而非单纯优化。`ISB` 是 ARM 架构规定的指令同步点（QEMU、waarm64 同此），翻译器只需在 `ISB` 处比对 `CODE_EPOCH`；**不必在每个循环头检查 `CODE_EPOCH`**，因预算（`SLICE = 65536`）已保证至多一个时间片回派发循环同步，避免热循环插入原子读。
- **`CTR_EL0` 规则**：QEMU linux-user 自 2023 年起强制 `CTR_EL0.DIC = 0`，因“同一代码页映射两次”的 JIT 会绕过写保护；waarm64 将 `IminLine` 报 2 KiB 使 Debian 启动 `IC` 从 **212 万条降至 12.2 万条**（h5box 报 `DIC = 0`、4 KiB 行）。
- **编译 Worker 与门槛**：waarm64 测得门槛 1,000–2,000 最优（250、500 均输），主卡顿在 V8 Wasm 代码 GC（**25–58 ms**，多 vCPU 等同份字节编完）与 JS GC（最长 **~1 s**），挪到编译 Worker 后 ≥250 ms 卡顿从 5–8 次/轮降为 0。h5box 已取 `HOT = 1000`，自身负载测后台编译 Worker 收益 `< 1%` 故放弃（[arm64-jit.md](arm64-jit.md#数字)）。
- **线程无关字节不变量**：生成字节不绑定线程（状态区地址作参数、函数表基址靠导入），**切勿为省参数把状态区地址折成常量**，否则跨线程/跨进程共享立刻失效（`tests/unit/arm64-share.test.ts` 守卫）。
- **未解项**：在途兄弟线程（进程 Worker 不回事件循环）与多线程进程（`tag != 0`）仍各自编译；热自改页无 box64 式退回解释退避；缓存无总量上限与淘汰（[arm64-jit.md](arm64-jit.md#已知限制与未解决项)）。

## 内存序、引擎重排坑与 ARM 宿主裁判

`LDAR`/`STLR` → Wasm 原子、`DMB`/`DSB` → `atomic.fence` 已落地（`LDXR`/`STXR` 等独占访存以 CAS 模拟、分不出 ABA，同 QEMU、dynarmic）。h5box **有意不做** QEMU（`begin_parallel_context`）/ waarm64 的单/多线程双模式切换，以换取字节与线程数无关可直接共享（宿主指令代价：x64 V8 原子写为 `xchg`、栅栏为 `mfence`、原子读同普通读；ARM64 为 `ldar`/`stlr`/`dmb ish`，单线程实测无损，见 [arm64-jit.md](arm64-jit.md#内存序)）。外部约束与未闭环项：

- **x86 盲区与 musl 锁**：Wasm 共享内存普通访存无序保证，三家引擎在 ARM 宿主（Apple Silicon、Android）均编成裸 `ldr`/`str`，x86 测试会掩盖 MP 等重排。musl aarch64 的 `a_barrier` 是 `dmb ish`，`a_store`（`pthread_spin_unlock`）是 `dmb ish; 普通写; dmb ish`，只翻 `LDAR`/`STLR` 不翻 `DMB` 仍会破坏锁同步。
- **循环外提与读合并**：ECMA-262 §29.11 明文允许把非原子读提到循环外（即便影响终止）；JSC B3（`B3HoistLoopInvariantValues.cpp`）会外提无写入循环的访存，waarm64 记 V8 14.6 合并过竞争读（h5box 靠 `SLICE = 65536` 兜底，最坏多等一个时间片而不死锁）。
- **自异或/自减切断地址依赖（未修）**：V8 将 `x ^ x`、`x - x` 折成 0，破坏 `eor x1, x0, x0` 造的地址依赖；waarm64 在 `MP+dmb.sy+addr` 改前 **120 万次出 95 次禁止结果**，改为经每模块可变零全局后为 0。h5box `translate.rs` 尚未防此折叠；日后做寄存器缓存、访存合并或常量折叠时，**除严禁挪动或合并有序访存（`LDAR`/`STLR`、屏障、原子）外，翻译器自身亦禁止将 `x ^ x`、`x - x` 折成 0**（即便仅涉及普通访存，因 `MP+dmb.sy+addr` 读端不含原子指令）。
- **ARM 宿主验证与真机裁判（未闭环）**：GitHub 自 2026-01-29 对私有库开放 `ubuntu-24.04-arm`（2 核 8 GB，$0.005/min，低于 x64；Playwright 支持 Linux arm64；`macos-14` $0.062/min，公开库免费）。`.github/workflows/arm64-order.yml` 已建（手动触发，UTC 限 3 次/日，跑 Node `smp order` 的 SB/MP 与 4 线程 musl 自旋锁；私有库仅 `ubuntu-24.04-arm`，公开库加 `macos-14`），但**尚未在真 ARM 宿主跑出实测结论，也未测 Chromium**。裁判仍为 Unicorn 2.1.4（基于 QEMU 5.0.1）：dynarmic 用它随机测时已排除 `STLLR`/`LDLAR`、独占监视器与 `MSR`/`MRS`，h5box 亦撞到窄于 64 位 `LDSMIN` 缺陷（[arm64-jit.md](arm64-jit.md#测试与核对)）；**尚未按 QEMU RISU 思路在 ARM 真机上原生跑 `arm64-random`（1,000 个程序）与单条向量/浮点边界**。

## 核心唯一语义源与其余外部依据

- **核心为唯一完整语义源（已落地）**：QEMU（复杂浮点/NEON 调 `vec_helper.c`/`helper-a64.c`，TCI 复用同一套 TCG）、FEX、dynarmic 均只写一份前端语义；box64 双份语义须靠 `DYNAREC_TEST` 锁步，且两份实现只能证一致、不能证对。h5box 已删去原 JS 解释器（`interp.ts`/`simd.ts`），未内联编码经函数表调核心（`interp::called()`）不断开区域，整寄存器 Advanced SIMD 经 `lanes.rs` 泛型共用一份实现；其余标量/v128 热点内联仅是核心语义的优化（由同一批向量与 1,000 随机程序锁步校验），而非另起一套语义——**新指令只进核心，仅对量出的热点行内联**（[arm64-jit.md](arm64-jit.md#取舍与跨模块约定)）。
- **区域规模与 `BL`/`RET` 收益**：waarm64 实测每模块 14–27 区域、64 块比 16 块快 **2–5%**；将 `BL`/`RET` 翻成真 Wasm `call`/`return`（深度 ≤64，失配查表）使 busy MIPS 增 **10–11%**，返回占全部间接进入 **49%**，`longjmp`/协程失配占宿主调用 **3.5%**（h5box 已兼用小被调并入与 `DEPTH_MAX = 64` 调用，见 [arm64-jit.md](arm64-jit.md#区域调用与寄存器)）。
- **Linux arm64 / Android V8 查界开销（比数坑）**：这两平台的 V8 无 Wasm trap 处理，V8 自己还要对每次 Wasm 线性内存访存再做显式查界；waarm64 量到该项最多占整数负载 **27%**，x86 与 macOS 上免费。
- **页权限改动边界**：区别于 v86 / waarm64 / QEMU Wasm 后端的软件 TLB，h5box 有意取直接偏移无页权限（[arm64-jit.md](arm64-jit.md#地址空间)）；将来若加保护页/`PROT_NONE`，并非只改 `translate.rs` 的 `check()`，须在翻译器 `translate.rs` 的 `check()`、`base_kept()` 与 `through_plt()`、解释器与取指 `mem.rs` 的 `inside()`、运行时 `cpu.ts` 的 `Cpu.check()` 以及 `syscalls.ts` 的 `mprotect` 页权限表同步补齐读/写/执行检查。

## 来源

- waarm64：[docs/jit.md](https://github.com/gbl08ma/waarm64/blob/HEAD/docs/jit.md)（Sharing / Invalidation / Emission/Atomics / Calls / Compile policy / Memory）、[docs/v8.md](https://github.com/gbl08ma/waarm64/blob/HEAD/docs/v8.md)（Bounds checks）
- QEMU：[multi-thread-tcg.rst](https://github.com/qemu/qemu/blob/master/docs/devel/multi-thread-tcg.rst)、[tb-maint.c](https://github.com/qemu/qemu/blob/master/accel/tcg/tb-maint.c)、[target/arm/helper.c](https://github.com/qemu/qemu/blob/master/target/arm/helper.c)（`ic_ivau_write`）、[commit 9719f125](https://gitlab.com/qemu-project/qemu/-/commit/9719f125b803f4e0fda834cd74a60dfa4ca398e2)、[user-internals.h](https://github.com/qemu/qemu/blob/master/linux-user/user-internals.h)（`begin_parallel_context`）、[tcg-op-ldst.c](https://github.com/qemu/qemu/blob/master/tcg/tcg-op-ldst.c)；Wasm 后端：qemu-devel “wasm: Add Wasm TCG backend based on wasm64” v4（2026-01，截至 2026-12 未合入）
- FEX / box64 / dynarmic / Unicorn / v86：[FEX-2506](https://fex-emu.com/FEX-2506/)；box64 [USAGE.md](https://github.com/ptitSeb/box64/blob/main/docs/USAGE.md)（`DYNAREC_TEST`、`STRONGMEM`）；dynarmic [fuzz_with_unicorn.cpp](https://github.com/lioncash/dynarmic/blob/master/tests/A64/fuzz_with_unicorn.cpp)；Unicorn [qemu/VERSION](https://github.com/unicorn-engine/unicorn/blob/master/qemu/VERSION)；v86 [how-it-works.md](https://github.com/copy/v86/blob/master/docs/how-it-works.md)
- 内存模型、共享模块与 CI：[ECMA-262 §29.11](https://tc39.es/ecma262/multipage/memory-model.html#sec-shared-memory-guidelines)；JSC `B3HoistLoopInvariantValues.cpp`；musl `arch/aarch64/atomic_arch.h`、`src/internal/atomic.h`、`src/thread/pthread_spin_unlock.c`；[Wasm Web API](https://github.com/WebAssembly/spec/blob/main/document/web-api/index.bs)（`[Serializable]`）；GitHub arm64 机 [changelog 2026-01-29](https://github.blog/changelog/2026-01-29-arm64-standard-runners-are-now-available-in-private-repositories)；Playwright [系统要求](https://playwright.dev/docs/intro)
