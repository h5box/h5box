# AArch64 翻译：同类项目对照与三条建议

> 2026-12-07，调研，没有改产品代码。对照的是 `task/arm64-jit` 的 fb547c0（[arm64-jit.md](arm64-jit.md) 刚改到“核心 + 区域翻译”的那一版）。
> 看了这些项目：waarm64（ARM64 → Wasm，与这里最像，文档 12-01 还在更新）、QEMU（linux-user 与在做的 Wasm 后端）、FEX、box64、
> dynarmic、v86、CheerpX，以及 V8、SpiderMonkey、JavaScriptCore 的源码。外部数字都是对方自己量的，链接在文末。
> 只挑了“越晚补越贵”的三处。凡是写“按代码推断”的，都没写夹具实测过。

## 结论

| | 这里现在 | 做得更好的 | 建议 | 与“接手”的关系 |
| --- | --- | --- | --- | --- |
| 一 | 翻译每线程一份，作废只管本线程，作废时整个清空 | waarm64、QEMU、FEX | 进程级缓存加按页的作废日志，`ISB` 回派发循环；编译挪出客户线程 | 方向同第 6 阶段，细节不同，且是正确性问题 |
| 二 | `LDAR/STLR` 当普通访存，`DMB` 是空操作；只在 x86 上测 | waarm64、QEMU | 多线程进程里映射成 Wasm 原子操作加 `atomic.fence`；加一条 ARM 宿主的测试道，兼当裁判 | “接手·3”只提了 `LDAR/STLR`，不够 |
| 三 | 语义三份（`interp.ts`、核心、翻译器）；翻译器不会的指令切断区域 | QEMU、FEX、dynarmic | NEON 之前收成一份：核心是唯一完整实现，翻译器调核心，不切区域 | 与第 5、7 阶段“浮点、v128 进翻译器”的做法不同 |

已经和做得最好的一致、不用改的，都是 waarm64 量过的取舍：

- 区域至多 64 块、一个模块至多 16 个区域（waarm64 是一模块 14–27 个区域、64 块比 16 块快 2–5%）；
- 区域之间 `return_call` 直连，寄存器放在局部变量里、只写回改过的；
- 精确指令计数加锁步对拍：box64 为同一件事专门做了 `DYNAREC_TEST` 模式；
- 翻出的字节先拷一份再编：Firefox 138 起不收以 SAB 为底的字节。

## 对照

| | 这里 | waarm64 | QEMU | FEX / box64 | v86 |
| --- | --- | --- | --- | --- | --- |
| 翻译单位 | 区域（≤64 块），≤16 个一模块 | 同左，一模块 14–27 个 | TB；Wasm 后端一 TB 一模块 | 块 / 多块 | 一页（≤3 页）一模块，`br_table` 状态机 |
| 门槛、在哪编 | 400 次到达，客户线程里同步编 | 1000–2000；单独的编译 Worker，编好发给各 vCPU | Wasm 后端：1500 次，各线程同步编 | 原生 | 20 万条；异步编 |
| 线程之间 | 各翻各的 | 一份共享缓存；每个 Worker 一张函数表与跳转缓存 | 一份共享缓存，每 vCPU 一个跳转缓存 | 共享（FEX 2506 起） | 单 CPU |
| 自改代码 | 本线程 `IC IVAU`、映射变动 → 全部忘掉 | `IC IVAU` 摘掉那一页，别的 vCPU 追日志；`ISB` 落后就退出 | 写保护加 `IC IVAU` 按范围；`ISB` 结束 TB | 写保护，页过热就退回解释（box64） | 软件 TLB 标“有代码”的页 |
| 内存序 | `LDAR/STLR` 普通访存，`DMB` 空操作 | `LDAR/STLR` → Wasm 原子；并行时 `DMB` → `atomic.fence` | ARM 客体：普通访存不加屏障，`DMB` → 屏障；Wasm 后端 → `atomic.fence` | FEX 模拟 TSO；box64 按程序开 `STRONGMEM` | — |
| 访存 | 地址即偏移，一次比较，无页权限 | 软件 TLB（16384 项），有页权限 | softmmu；Wasm 后端用 memory64 | 宿主 mprotect | 软件 TLB |
| 调用与返回 | `bl` 出区域；`ret` 查区域表 | `BL/RET` 是真的 Wasm `call/return`（深度 ≤64） | 查表跳转，无返回预测 | 影子栈，不符就重置 | 回主循环 |
| 裁判 | Unicorn 单条向量加自己的 `interp.ts` | 真机加 litmus | RISU：随机指令序列对真机 | 汇编测试，CI 跑在三代 ARM 真机上 | — |

## 一、翻译缓存改成进程级，作废跨线程、按页

**现状**：每个线程一个引擎（`src/arm64/engine.ts:61`）。`IC IVAU` 和 `munmap/mprotect/MAP_FIXED/mremap` 只作废本线程
（`runtime.ts:184`、`:449`）；一有重叠就全部忘掉（`engine.ts:142`）。一个模块的代码范围取它各区域地址的最低到最高，很宽。

**为什么是正确性问题**：在 ARM 上，一个核执行 `IC IVAU`，所有核都生效；munmap 作用于整个进程。下面两种情况，本线程会接着跑旧的翻译
（按代码推断）：

- 别的线程改了代码，比如 V8 在后台线程编译（第 9 阶段）；
- dlclose 之后同一地址又映射了别的库（第 8 阶段）。

“接手·5”提的“代码版本字，变了就全部忘掉”方向对，下面三点不同。

**别人**：

- QEMU linux-user：所有线程共用一份翻译，每个 vCPU 一个跳转缓存，作废对所有线程生效。用户态的 `IC IVAU` 自 2023 年起按范围作废，
  `CTR_EL0.DIC` 强制为 0，起因是“同一段代码映射两次”的 JIT 绕过了写保护；`ISB` 结束翻译块。
- FEX：2506 版改成线程共享，编译时间少了 25%。
- waarm64：原先也是每个 vCPU 一份，量过之后改成共享。4 个 vCPU 的 Debian、Chromium，冷的 `go build` 循环 300 秒：

  | | 每轮构建 | 速度 | 整体清空 |
  | --- | --- | --- | --- |
  | 4 份私有缓存，各 40 MiB | 143–150 s | 296 MIPS | 约 76 次 |
  | 1 份共享缓存，160 MiB | 48–81 s | 755 MIPS | 1 次 |

  两边的缓存总量不同，数字只说明量级。`IC IVAU` 只摘那一页的块并记进日志，别的 vCPU 在派发处追日志；`ISB` 发现自己落后就退出；
  `IC IALLU` 或全清开新的一代。`CTR_EL0` 的 IminLine 报 2 KiB（这里已报 4 KiB），Debian 开机的 `IC` 从 212 万条降到 12.2 万条。
- 反面例子：QEMU 的 Wasm 后端也是每线程各编一份。

**建议**：

1. 进程内存里放一个代码代号和一个“作废页”环。任一线程的 `IC IVAU`、映射变动都写页号、代号加一。各线程在 `jit::run` 的派发循环
   里比对代号，追环里的页；环溢出才全清。
2. 翻译后的 `ISB` 当出口回派发循环，这是架构规定的同步点（QEMU、waarm64 都这样做）。不必在每个循环头看代号：预算已经保证一个
   时间片内一定回到派发循环。
3. 作废按“4 KiB 页 → 区域”摘区域表项，不再整个 `forget()`。V8 只能整个回收模块（waarm64 试过逐个区域回收，不行），模块的区域全被
   摘掉后再整个丢。
4. 模块在进程级登记：一个线程编，`postMessage` 给兄弟线程实例化。V8、SpiderMonkey 都在 Worker 之间共享编好的机器码；V8 另有按字节
   去重的进程级缓存，waarm64 量到第二个 Worker 首调一个 5 MB 模块只要 3.6 ms，第一次是 22.8 ms。
5. 编译顺带挪出客户线程。现在 `sh` 循环里翻译、编译、实例化约占客体时间一成（[arm64-jit.md](arm64-jit.md)“翻译·数字”）。waarm64 量到
   的卡顿主要不在编译本身，而在 V8 的 Wasm 代码 GC（25–58 ms，各 vCPU 都在等同一份字节编完）和 JS GC（最长约 1 s）。挪到编译 Worker
   后，250 ms 以上的卡顿从每次 5–8 个降到没有。它的门槛在 1000–2000 之间最好，250、500 全输；这里是 400，值得在同样的负载上量一次。

**为什么现在做**：

- 翻出的字节现在与线程无关：状态区地址是参数，槽的基址靠导入，翻译时只用 `m.block` 挑选邻居区域。所以共享几乎不用改生成代码。
- 这个不变量一旦被优化打破（比如把状态区地址折成常数省一个参数），就回不去了。建议写成测试：同一地址在两个线程翻出的字节相同，
  且 A 线程的模块能在 B 线程实例化并跑通。
- fork 的 `copied`、快照回滚（“另外记着的”：回滚后翻译过的代码要作废，没做）都可以统一成“代号加一”。

**验收**：

- 线程 A 改写一个函数并 `__builtin___clear_cache`，线程 B 循环调用它，B 在一个时间片（65536 条）内看到新代码；
- 线程 A munmap 再在同一地址映射新代码，B 同样看到新的；
- 4 线程跑同一段热代码，编译次数与单线程相同。

## 二、多线程进程的内存序映射到 Wasm 原子操作，加一条 ARM 宿主的测试道

**现状**：`LDAR/STLR` 当普通访存，`DMB/DSB/ISB` 是空操作（`core/src/translate.rs:788`、`:813`，`core/src/interp.rs:934`、`:946`）。
独占访问与 LSE 已经是比较交换，ABA 分不出，与 QEMU、dynarmic 相同，没问题。

**问题**：

- **普通访存没有顺序**：Wasm 在共享内存上的普通访存不保证顺序。三家引擎在 ARM 宿主上都编成裸 `ldr/str`，硬件会重排。
  这里的测试只在 x86 上跑（云端、工作站），x86 的强内存序把问题盖住了；会出事的是用户的 Apple Silicon Mac 和 Android 手机。
- **只改 `LDAR/STLR` 不够**：musl 在 aarch64 上的 `a_barrier` 是 `dmb ish`，`a_store` 是“`dmb ish`; 普通写; `dmb ish`”，
  `pthread_spin_unlock` 就是 `a_store(s, 0)`。`DMB` 是空操作时，别的线程可能先看到锁放开、后看到临界区里写的数据。
  C11/C++/Rust/Go 的 release 写编成 `STLR`，同理。
- **普通读可以被提到循环外**：ECMA-262 §29.11 明文允许“hoisting non-atomic reads out of loops even if that affects termination”。
  JavaScriptCore 的 B3 会把循环里不写内存时的访存提出去；waarm64 记录 V8 14.6 合并过有竞争的读。这里有时间片兜底，客体的自旋等待
  表现为最多一个时间片的延迟，而不是卡死。
- **自异或归零切断地址依赖**：V8 的优化层把 `x ^ x`、`x - x` 折成 0，客体用 `eor x1, x0, x0` 造的地址依赖就没了。waarm64 用
  litmus MP+dmb.sy+addr 测，改之前 120 万次里有 95 次禁止的结果，改之后没有。翻译器自己若也做这种常量折叠，同样会出事。

**别人**：

- QEMU：ARM 客体的默认内存序是 0，普通访存不加屏障；`DMB/DSB` 生成 `tcg_gen_mb`，`LDAR/STLR` 加获取、释放屏障；Wasm 后端把屏障
  编成 `atomic.fence`。linux-user 在进程出现第一个线程时清空翻译，按并行模式重新生成。
- waarm64：`LDAR/STLR` 编成对齐的 Wasm 原子操作；多 vCPU 并行时 `DMB`（及 `SSBB`/`PSSBB`）编成 `atomic.fence`，V8 在 arm64 上就是
  `dmb ish`；单 vCPU 时屏障什么也不生成。自异或与自减改用“每个模块定义的可变零全局”。

**建议**：

1. 单线程进程照旧；第一次 `clone(CLONE_THREAD)` 时全部忘掉，此后按并行模式翻译。
2. 并行模式下：

   | 客体指令 | 翻译成 |
   | --- | --- |
   | `LDAR`/`LDAPR` | `atomic.load` |
   | `STLR` | `atomic.store` |
   | `DMB`/`DSB` | `atomic.fence` |

   - 不对齐的访问走现成的 `aligned()` 旁路；`LDAXR`/`STLXR` 已经是原子操作。
   - 自异或、自减用可变的零全局，翻译器自己也不做这种折叠。
   - 核心里用 `core::sync::atomic::fence(SeqCst)`（已开 `+atomics`，编出来就是 `atomic.fence`），`interp.ts` 用 `Atomics`。
3. 代价：x64 上 V8 的原子写是 `xchg`、栅栏是 `mfence`，原子读与普通读一样；ARM 上是 `ldar/stlr/dmb ish`。这些只落在加锁、放锁路径上。
4. 加一条 ARM 宿主的测试道。GitHub 自 2026-01-29 起私有库也能用 arm64 标准机（`ubuntu-24.04-arm`，2 核 8 GB，每分钟 $0.005，
   比 x64 便宜），Playwright 支持 Linux arm64；macOS arm64 机每分钟 $0.062。这条道有两个用途：
   - 内存序：跑 `threads` 夹具和几个 litmus（MP+dmb、MP+stlr/ldar、SB+dmb），断言禁止的结果为零；Node 与 Chromium 各一遍。
   - 裁判：把 `arm64-random` 的 400 个程序与单条向量在真机上原生跑一遍取期望，即 QEMU 的 RISU 思路。现在的裁判 Unicorn 基于
     QEMU 5.0.1；dynarmic 用它做随机测试时排除了 STLLR/LDLAR、独占监视器、MSR/MRS，这里也已撞到过窄于 64 位的 `LDSMIN`。
     浮点边界（“接手·4”）离开真机更没法对。

**为什么现在做**：这类错只会在用户的 ARM 设备上以偶发崩溃、数据错乱出现，事后几乎查不清。之后翻译器做寄存器缓存、访存合并、常量折叠，
每一项都得对内存序重审一遍，先把“有序访问”这一类立起来最便宜。

**验收**：上面的 litmus 在 arm64 宿主的 Node 与 Chromium 上禁止结果为零；`threads` 夹具改 16 线程、加 musl 自旋锁保护的计数，
在 arm64 宿主上不丢。

## 三、NEON 之前收成一份语义：核心是唯一完整实现，翻译器调核心，不切区域

**现状**：

- 语义写了三份：
  - `interp.ts`/`simd.ts`：JS，BigInt；也是核心不会时的兜底，`core.ts:121`；
  - 核心 `interp.rs`/`fp.rs`；
  - `translate.rs`。
- 翻译器不会的指令在 `region.rs:90` 记成“停”，区域在它前面结束；解释器执行它，再接着跑到下一个取到的分支。
- 路线第 5 阶段要把标量浮点、`dup`/`umov`/`movi` 内联进翻译器；第 7 阶段要在核心里用 Wasm SIMD 写完 Advanced SIMD，翻译器再用
  v128 写一遍。连同 `simd.ts`，几百个编码要写两到三遍。

**别人**：

- QEMU、FEX、dynarmic 都只有一份前端语义。QEMU 的复杂浮点与 NEON 是生成代码里调用的 helper（`target/arm/tcg/vec_helper.c`、
  `helper-a64.c` 等），简单的向量运算才内联；它的解释模式 TCI 解释的也是同一份 TCG 操作，不另写一份语义。
- box64 的解释器与 dynarec 各写一份，只好另做 `DYNAREC_TEST` 模式，逐条用两边执行并比较寄存器与内存，这就是两份语义的代价。

**建议**：

1. 新指令只进核心（Rust，已开 simd128）。`interp.ts`/`simd.ts` 冻结，核心覆盖全部行后连同 `core: false` 一起删掉，正合“先减后增”。
2. 翻译器对没有内联的行，经已经导入的函数表调核心的单条执行入口，区域不断开。
   - 核心的处理函数本来就是 `(cpu, insn, pc) -> pc`、直接改状态区；V 寄存器本来就在状态区里，纯 V→V 的浮点与 SIMD 运算调用前后
     不必写回或重装任何通用寄存器。
   - 碰通用寄存器的（`fmov`、`fcvtzs`、`umov`）只写回、重装它读写的那一个；碰标志的（`fcmp`）调用后把标志的表示改成“已是 NZCV”。
   - 旁路出口只留给越界与未定义的指令。
3. v128 或标量的内联只给量出来的热点行，它是核心语义的优化，由同一批向量与随机程序对拍。
4. 对拍基准换成第二条的真机加 Unicorn，不再靠 `interp.ts`。

**为什么现在做**：

- NEON 一旦写成三份，统一就等于重写；三份各有各的错，对拍只能证明它们一致，证明不了它们对。
- 区域的形状、门槛、各项数字都是在“遇到不会的指令就切”的前提下量的，越晚改，要重量的越多。
- 第 5 阶段“`awk` 浮点循环里解释器执行的指令低于 1%”这个目标，先用调用核心达到，再看哪几行值得内联。

**验收**：

- `awk` 浮点循环里解释器执行的指令低于 1%，且没有新增内联的浮点行；
- SIMD 每行只有核心一处实现；
- `interp.ts`、`simd.ts` 的行数只减不增。

## 没进三条、记着的

- 调用与返回：第 5 阶段打算让被调函数并入调用者的区域。waarm64 的做法是把 `BL/RET` 翻成真的 Wasm `call/return`（深度 ≤64，返回地址
  不符就查表），busy MIPS 多 10–11%，返回占它全部间接进入的 49%；longjmp、协程造成的不配对占宿主调用的 3.5%。两种做法都可以，量过再定。
- 访存检查：Linux arm64 与 Android 上的 V8 没有 Wasm 的 trap 处理，自己还要再查一次界。waarm64 量到这一项最多占整数负载的 27%，
  在 x86 与 macOS 上则是免费的。比较数字时注意宿主。
- 页权限：别的 Wasm 目标（v86、waarm64、QEMU 的 Wasm 后端）都用软件 TLB，所以有页权限与写监视。这里地址即偏移、没有页权限，是有意的
  取舍（[arm64-jit.md](arm64-jit.md)“地址空间”）。将来要保护页、`PROT_NONE` 时，改动集中在 `translate.rs` 的 `check()`。
- 浏览器：尾调用在 Chrome 112、Firefox 121、Safari 18.2 起都有；memory64 与 relaxed SIMD 到 Safari 27.2 都还没有。

## 来源

- waarm64：[docs/jit.md](https://github.com/gbl08ma/waarm64/blob/HEAD/docs/jit.md)（“Sharing”“Invalidation”“Emission/Atomics”“Calls”
  “Compile policy”“Memory”各节）、[docs/v8.md](https://github.com/gbl08ma/waarm64/blob/HEAD/docs/v8.md)（“Bounds checks”）
- QEMU：[multi-thread-tcg.rst](https://github.com/qemu/qemu/blob/master/docs/devel/multi-thread-tcg.rst)、
  [tb-maint.c](https://github.com/qemu/qemu/blob/master/accel/tcg/tb-maint.c)、[target/arm/helper.c](https://github.com/qemu/qemu/blob/master/target/arm/helper.c)
  （`ic_ivau_write`）、[commit 9719f125](https://gitlab.com/qemu-project/qemu/-/commit/9719f125b803f4e0fda834cd74a60dfa4ca398e2)、
  [user-internals.h](https://github.com/qemu/qemu/blob/master/linux-user/user-internals.h)（`begin_parallel_context`）、
  [tcg-op-ldst.c](https://github.com/qemu/qemu/blob/master/tcg/tcg-op-ldst.c)；Wasm 后端：qemu-devel 上的
  “wasm: Add Wasm TCG backend based on wasm64” 第 4 版（2026-01，截至 2026-12 未合入）
- FEX：[FEX-2506](https://fex-emu.com/FEX-2506/)；box64：[USAGE.md](https://github.com/ptitSeb/box64/blob/main/docs/USAGE.md)
  （`DYNAREC_TEST`、`STRONGMEM`）；dynarmic：[fuzz_with_unicorn.cpp](https://github.com/lioncash/dynarmic/blob/master/tests/A64/fuzz_with_unicorn.cpp)；
  Unicorn 的 [QEMU 版本](https://github.com/unicorn-engine/unicorn/blob/master/qemu/VERSION)
- v86：[how-it-works.md](https://github.com/copy/v86/blob/master/docs/how-it-works.md)；CheerpX：[cx-10](https://labs.leaningtech.com/blog/cx-10)
- 内存模型：[ECMA-262 §29.11](https://tc39.es/ecma262/multipage/memory-model.html#sec-shared-memory-guidelines)；JavaScriptCore 的
  `B3HoistLoopInvariantValues.cpp`；musl 的 `arch/aarch64/atomic_arch.h`、`src/internal/atomic.h`、
  `src/thread/pthread_spin_unlock.c`
- Worker 间共享模块：[Wasm Web API](https://github.com/WebAssembly/spec/blob/main/document/web-api/index.bs)（`[Serializable]`）
- 浏览器支持：[webstatus 尾调用](https://web-platform-dx.github.io/web-features-explorer/features/wasm-tail-call-optimization/)、
  [caniuse memory64](https://caniuse.com/wf-wasm-memory64)
- GitHub arm64 机：[changelog 2026-01-29](https://github.blog/changelog/2026-01-29-arm64-standard-runners-are-now-available-in-private-repositories)；
  Playwright 的[系统要求](https://playwright.dev/docs/intro)
