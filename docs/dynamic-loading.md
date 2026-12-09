# 动态装载（dlopen）

> 现状：h5box 支持 WALI 程序的运行时动态装载（`src/runtime/dl.ts`、`src/kernel/dl.ts`）、C/C++/Rust 侧模块、C++ WebAssembly 异常，以及 CPython 3.14 原生扩展与 23 个预编译 wheel；单进程上限 255 个库。编译用法与参数见 [toolchain.md](toolchain.md)（“共享库（动态装载）”“C++”“Python”“C 扩展”）和 [toolchain-rust.md](toolchain-rust.md)（“共享库（侧模块）”），镜像装包与增量表见 [images.md](images.md)（“Python 包”），预编译组件与许可清单见 [third-party-programs.md](third-party-programs.md)。

## 与 Emscripten / Pyodide 的 ABI 为什么不通

核对 wali-musl `243ec00` 与 Emscripten musl / WASI `wasip1.h` 头文件：

| 维度 | WALI（本项目） | Emscripten（Pyodide） |
| --- | --- | --- |
| `long` | 64 位（`_Int64 long`） | 32 位（ILP32） |
| errno 值 | Linux 值（`EAGAIN` 11、`ENOSYS` 38） | WASI 值（6、52） |
| 结构体布局 | x86-64 Linux（含 `long` 的均随之变） | Emscripten 自有 |
| 系统调用 | `wali.SYS_*` | `env.__syscall_*`、`wasi_snapshot_preview1.*` 与 JS 库 |
| 运行时导入 | 无 | `invoke_*`（JS 异常/setjmp）、`emscripten_*` |

Pyodide / Emscripten wheel（`pyodide_*_wasm32` / `emscripten_*_wasm32`）因此不可复用：凡经 C API 传 `long`（`PyLong_AsLong`、`PyArg_ParseTuple` 的 `l`）、errno 或系统结构体均错位，原生包必须针对 `linux_wasm32_wali` 自行交叉编译。底层动态链接约定（`dylink.0`、`GOT.mem`/`GOT.func`、`__memory_base`）则同属 WebAssembly tool-conventions 的 `DynamicLinking.md`。

## 装载设计与跨模块约定

### 主程序、侧模块与函数表

- **主程序非 PIE**：`wali-cc -pie` 与 `--export-table` 冲突且无必要；非 PIE 主程序加 `-rdynamic`（`--export-dynamic --growable-table --whole-archive libc.a`）即可把符号与整份 libc 导给侧模块。侧模块为 `-fPIC -shared`，数据段是被动的，由起始函数 `__wasm_init_memory` 用原子标志（`i32.atomic.rmw.cmpxchg` 0→1→2 + `notify`/`wait32`）保证全进程仅拷贝一次。
- **跨线程一致的函数表下标**：WebAssembly 函数表不可跨线程共享，每线程各自实例化同一模块并持独立表。首次 `dlopen`（或首次 `dlsym` 取主程序未入表函数）一次性将主程序所有未入表导出函数按排序名放入表尾（登记表第 0 项），此后每库占 `[table_base, table_end)`，所有线程与 `fork` 子进程按登记表顺序重放即得相同函数指针。装载失败也可能已长表，登记表 `table_top` 记录历史最大表长，新库从其后起步、重放时补齐空位。
- **重放一次长够表**：Node 22 的 V8 中，共用同一函数表的实例越多、`Table.grow` 与 `new WebAssembly.Instance` 越慢（64 实例 0.07 / 0.12 ms，256 实例 0.19 / 0.31 ms）。`replayTo()` 经 `growFor()` 一次长到目标末尾而非逐库增长，200 库起线程从 90–111 ms 降至 68–72 ms。

### 登记表与 C / 运行时边界

libc 侧（`tools/toolchain/patches/wali-musl-dlopen.patch`）将 `dlopen` 一族换成 `src/ldso/h5box_dl.c`，经四个 `wali` 导入（`h5box_dlopen`/`dlsym`/`dlerror`/`dlclose`）委托运行时，并导出 `__h5box_dl_registry`（`struct h5box_dl_registry`，版本 1）与 `__h5box_dl_side_start`。

- **为何放在进程线性内存**：随 `fork` 复制、随 `execve` 丢弃、全线程天然共享。因属进程自有内存，运行时每次读取都核对魔数（`0x6c643568`）、版本与下标界限，程序写坏它只坏自己。
- **不改版本复用 libc 未读字段（跨模块暗约定）**：`src/runtime/dl.ts` 将 `h5box_dl.h` 中 libc 不读的字段另有他用——每项 `pad` 存内核内容 id；`hash` 低 16 位存 `RTLD_GLOBAL` 晋升名次（0 为非全局）、高 16 位存装载当下已发名次数（使后续线程与 `fork` 重放固定按装载时范围解析，不因之后别库晋升而串定义，同 ELF）；表头 `pad` 存总名次数；`ack` 作提交第 0 项的自旋/等待锁（因 `dlsym` 不持 libc 递归锁）；`threads[64]` 已废弃（线程握手移入内核，无 64 线程限制，留着不删是为不动布局、只省 1 KB）。
- **静态 256 格上限与版本兼容坑**：`H5BOX_DL_MAX_LIBS = 256`（第 0 项主程序，最多 255 库；`h5box-toolchain:d7l` 之前为 64 格 / 63 库）。选静态表而非动态扩容，是因为 95,264 B 全零在 `prepare-wasm` memory-packing 后二进制只多 2 B（初始内存 +1 页 = 64 KiB），且 `dlopen` 句柄就是表项地址、动态搬迁会令旧句柄失效；放宽上限时布局未变故不升 `H5BOX_DL_VERSION`（升版本旧运行时照样不认，新运行时反多维护两套），亦未采纳“少编 lxml 5–6 个 Cython 模块”的省槽方案（只省几格还变慢）。运行时按表头 `max_libs`（2–65536，受 16 位名次限制）定位以兼容 64 格旧程序；**反过来，256 格新 libc 程序（含新版 `python3.wasm`）放进只认 64 格的旧运行时会被当成无登记表、所有 `dlopen` 均失败**。
- **构造函数与锁**：构造函数在导入返回后由 libc 在程序自身调用栈上经表下标调用，才能正常执行 `fork`/`setjmp`；`dlopen` 持递归锁允许构造函数内再 `dlopen`。
- **与 ELF / musl 的语义差异**：
  - `RTLD_LAZY` 按 `RTLD_NOW` 解析（缺非弱符号立即报错，列前 5 个）。
  - 依赖先于主库装载，看不到主库符号（musl 会把同次 `dlopen` 的库临时一并加入全局表）。
  - **`dlclose` 只减引用计数、不卸载也不腾登记表槽位**（同 musl；跨线程表与调用栈卸载得不偿失）。同名/同内容重开复用旧项，但反复装载**不同**文件会用完 255 格。
  - `dlsym(RTLD_NEXT, …)` 报无效句柄；`dladdr` 恒返 0；`dlinfo` 报不支持。
  - `wali.*` 导入回落：wali-musl `<fenv.h>` 把 `fetestexcept` 等声明为 `wali` 导入，运行时无此系统调用时改用主程序或已装库的同名定义，避免落到返回 `-ENOSYS` 的未实现桩。

### 线程同步

规则：**`dlopen` 返回前，其余线程要么已装上新库，要么停在重入用户代码前必调 `DynamicLinker.check()` 的位置**（导入返回、跳板入口 `h5box.call_side`、信号处理函数前、循环头 `signal_poll`、新线程启动；`fork` 子进程在倒带前由 `dl.attach('fork', state.dl)` 直接 `replayTo()` 重放父进程已提交的库，不走 `check()`）。

- 内核 `dl_sync`（kcall 192）先等新编译模块 `postMessage` 到手，再按 Dekker 握手核对同进程其余线程（装载线程先 `seq_cst` 写 `gen` 再发调用，内核后读通道状态字与调用数）：在系统调用或运行时本地等待（`ST_WAITING`）的线程算过关；在用户态运行的（`ST_IDLE`）置其信号字并保留到其再发调用（`Kernel.updatePollWord` 查 `Libraries.poked()`）。
- **三处暗坑**：
  1. 堵在 `memory.atomic.wait32/64` 指令（不经 futex）的线程内核看不见也叫不醒，`prepare-wasm` 在每条非 start 函数的 wait 指令后都加信号字检查，使其醒来先追上再用（否则读到新库函数指针会表下标越界陷入）。
  2. 握手上限 `SYNC_MS = 2000 ms`，超时写内核警告后 `dlopen` 照常返回、信号字留到该线程下次调用。未过信号检查的主程序常会等满 2 秒。
  3. 浏览器无同步收消息手段，`dlopen` 时刻已在跑的线程拿不到内核下发的已编译模块，只能经 `dl_read` 各自编译一次；之后新建线程与 `fork` 子进程才经 `StartMessage.dl` 直接复用。

### 内核持有库

kcall 190–193（`dl_open`/`dl_read`/`dl_sync`/`dl_drop`，`src/kernel/dl.ts`）：

- `dl_open(fd)` 读出文件当下内容（≤ 256 MiB），按 `inode` + `mtime`/`ctime`/`modCount`/大小去重并挂到进程名下；装入后原文件被修改、删除或 `pip` 覆盖不影响已装进程（含后续线程与 `fork` 子进程），新进程另取新内容。对 memfs 的 `.so`，内核直接经 `MemFile.shareContents()` 写时复制共享缓冲、不再占双份内存（外部存储仍拷贝）；`dl_open` 在异步等待后重查去重表，避免并发冷装载重复建条目。
- 首个编好该内容的线程将 `WebAssembly.Module` 发给内核留存（与主线程不同，三家浏览器在 Worker 中同步 `new WebAssembly.Module` 均无大小限制，这是进程 Worker 同步编译大 `.so` 可行的前提，16 MB 模块耗时 22–72 ms 见 [architecture.md](architecture.md)“浏览器差异”）；每次启动可装库映像/线程/子进程时 `StartMessage.dl` 同步当前全量模块表，替换复用 Worker 里的旧缓存以防拖住已释放模块。
- 无进程持有的内容与模块按 FIFO 最多备存 **256 份、64 MiB**（`MAX_SPARE` / `MAX_SPARE_BYTES`），够跨进程复用满载的 255 库（当前 23 个 wheel 全部 92 个扩展共 45.3 MB，仍在 64 MiB 内）。
- **内存记账边界**（box / 命令上限与 rlimit 总机制见 [limits.md](limits.md)“怎么计量”）：库数据与按线程拼页分配的 TLS（线程退出时 `munmap`）经 `mmap` 计入线性内存；内核为进程持有的库字节经 `Limits.holdLibraries` 计入 box 与命令内存上限（`fork` 同计，多进程持有同内容各算一次，防反复改写新文件装库撑爆内核），但不在地址空间内，不受 `RLIMIT_AS`/`RLIMIT_DATA` 约束；引擎编出的 `WebAssembly.Module` 与空闲备存不计入进程额度。
- **Worker 复用**：`dl_open` 经 `parseWasm` 检测模块是否声明或导入异常标签；持有此类库的进程线程结束后不复用 Worker（[process-start.md](process-start.md)“什么叫可以复用”）。

### fork、execve、检查点

- **`fork`**：子进程复制线性内存后，在相同 `memory_base` 与表下标重放实例化各库：起始函数见初始化标志已为 2 不重拷数据（已改数据不被冲掉）、不重跑构造函数；各库可变全局与本线程 TLS 基址/分配区经 `ForkState.dl` 传给子进程，登记表 `ack` 锁清零。
- **并发 `dlopen` 与 `fork` 的死锁坑**：若一线程在 `dlopen`（含执行构造函数）持 libc 递归锁时另一线程 `fork`，子进程会继承由不存在线程持有的锁并永久卡死。`h5box_dl.c`（`h5box-toolchain:w13` 起）实现 `__ldso_atfork` 在 `fork` 前加锁、父放锁、子重建锁（`w12` 旧程序仍有此问题）。
- **`execve` 与快照**：`execve` 换新映像与内存，登记表与内核持有随之清空；检查点与回滚（[snapshots.md](snapshots.md)）只管文件系统，不影响已装进程。

### fork 与 setjmp 跨模块：两条路

| 维度 | (i) 侧模块过 Asyncify（`prepare-wasm --side-asyncify`） | (ii) 侧模块不过 Asyncify（默认） |
| --- | --- | --- |
| 机制 | 主程序 `asyncify-export-globals`，侧模块 `asyncify-import-globals`，共用展开状态 | 每个导出与表项入口包一层更新每线程全局 `h5box.side_depth`；库内 setjmp 用 Wasm 异常（`-wasm-enable-sjlj`） |
| 侧模块帧在栈上 `fork`/`vfork` | 正常 | 返 `ENOSYS` 并记日志 |
| 侧模块帧之上主程序 `setjmp` | 正常 | 返 0 并写 `JMP_REFUSED`（只设不跳照常，真 `longjmp` 时报错终止进程） |
| 库内 `setjmp`/`longjmp` | 走运行时 setjmp | Wasm 异常（仅限本库内跳，与 `execve` 展开不冲突：仅 `catch $__c_longjmp`） |
| 代价（SQLite 侧模块） | 1.12 → 1.90 MB（+70%），比 (ii) 慢 68–76% | 体积几乎不变；PIC + 导入比静态编入慢 4–13% |
| 硬限制 | **禁止带 C++ 异常的侧模块**（`prepare-wasm` 拒绝） | 不支持库回调内 `fork` 与跨库 `longjmp` |

- **默认选 (ii) 的理由**：扩展里真在自身帧上 `fork` 的极少（Python `subprocess` 在 Python 帧上调用），库内 `setjmp` 多用于 libjpeg/libpng/FreeType/Qhull 本库出错跳回。即使给 (i) 只列主程序 ~340 个可展开导出，SQLite 仍大 +68%、慢幅不变（间接调用全须插桩）；`regex` 匹配过 Asyncify 亦慢 34%（45.4 → 61.0 ms）。
- **容易踩的实现坑**：
  - Binaryen 132 源码注释写 `import-globals`/`export-globals`，实际代码只认带前缀的 `asyncify-import-globals`/`asyncify-export-globals`（两者不可同用）。
  - `side_depth` 包装**必须在出口恢复入口保存的原值，不能做“进 +1 / 出 -1”**：库内 Wasm 异常 `longjmp` 跳过中间包装层出口时，减一会泄漏计数，令此后所有 `fork` 永久 `ENOSYS`。主程序 `longjmp` 回到 `setjmp` 时直接清零（因 `side_depth > 0` 时 `setjmp` 已被拒）。
  - 未过 `prepare-wasm` 的库一律拒装（否则栈上有库帧时 Asyncify 会悄悄走错）。
- **为何不把常用扩展静态编进解释器（退路实测否决）**：实测将 `regex` 经 `Setup.local` 静态编进带动态装载的 `python3.wasm`，预处理后反大 **+854 KB**（超过独立侧模块的 751 KB 且每个 Python 进程都背着），且其代码被主程序 Asyncify 插桩后匹配速度 **63.3 ms**，比 (ii) 侧模块（44.4 ms）慢 **43%**；此外子模块挂名与 meson 包无统一入口，升级包要重编解释器。静态编入仅适合极个别必用纯 C 小包。

## 工具链暗坑与限制

C/C++ 与 Rust 侧模块的编译参数、库目录及 `check-dl.py` 用法见 [toolchain.md](toolchain.md)“共享库（动态装载）”“检查脚本”与 [toolchain-rust.md](toolchain-rust.md)“共享库（侧模块）”。需留意的底层坑与缺口：

- **弱定义既导又出**：LLVM 23 `wasm-ld`（`lld/wasm/Writer.cpp`）对共享库的每个弱定义（C++ 内联函数、`operator new`）即便带 `-Bsymbolic` 也会同时导入并导出，若在运行时接回自身导出须每次经 JS 中转。`prepare-wasm` 的 `bindOwnWeak` 将它们就地绑定并删导入，代价是不能被其他模块覆写（与 ELF 首定义胜出不同）。
- **跨模块 TLS 不可用**：侧模块引用其他模块定义的 TLS 变量在链接期直接报 `R_WASM_MEMORY_ADDR_TLS_SLEB cannot be used against an undefined symbol`；CPython 公开 API 走函数（`PyThreadState_Get()`）故不受影响。
- **`wali-musl-whole-archive.patch` 换空文件而非给桩**：`-rdynamic` 整份链入 `libc.a` 时，`pthread_cancel`、`aio` 与 `mq_notify` 换成空文件以保持普通链接仍链不上；若改给空桩，FFmpeg `configure` 等靠链接失败探测无 `pthread_cancel` 的脚本会误判可用。
- **`__wali_printscan_enable_long_double` 报错文案反着写**：wali-musl 未定义该宏时 `printf("%Lg")`/`strtold` 直接 `abort`（`numpy` 首次 `import` 即撞上），提示文案写“去掉这个定义”，实际需要**加上**该宏（工具链镜像已默认定义）。
- **C++ 运行库选型与带异常 `libunwind` 构建坑**：侧模块静态链 PIC 版 `libc++.a` 每库约 +50 KB 起（带异常 +250 KB 起），改经 `DT_NEEDED` 共用 `libc++.so`（整份 1.54 MB）则客户库可压至 17 KB；因 `LIBCXX_ENABLE_STATIC_ABI_LIBRARY=ON` 已将 libc++abi 并入 `libc++.a`，用 `--whole-archive` 打 `libc++.so` 时不可再同包 `libc++abi.a`（否则报重复定义 `__cxa_bad_cast`，见 `tools/toolchain/check-dl.py`）。编带异常的 `libunwind`（`Unwind-wasm.c`）须设 `LIBUNWIND_HIDE_SYMBOLS=ON`（wasm 非 ELF/Mach-O，否则走 `__declspec` 编不过），并从归档删除两个对 wasm 编出空 `.o` 的汇编文件（`UnwindRegistersRestore.S.o`/`UnwindRegistersSave.S.o`），免得 `wasm-ld` 每次链接告警。
- **Rust 目标名与 maturin 绕法**：PyO3 构建脚本用 `target-lexicon` 解析 `TARGET`，将第五段视为二进制格式，遇到 `wasm32-wali-linux-musl-side` 会直接 panic；`maturin_wheel` 复制目标定义改名为 `wasm32-wali_side-linux-musl`。maturin 拒绝 wasm32 Linux，须不传 `--target` 照构建机运行，改由 cargo `--config build.target=...`、`PYO3_CONFIG_FILE`（从目标 sysconfig 生成）和 `_PYTHON_HOST_PLATFORM` 衔接；**不可改用 `PYO3_CROSS_LIB_DIR`**——maturin 不将其视为交叉编译、仍跑宿主解释器取配置，致 `struct.calcsize("P")` 拿到宿主的 8 而非目标的 4。
- **升级工具链必验默认值**：LLVM 23 的默认隐藏可见性、`-shared` 默认 `crt1-reactor.o`、未定义符号报错、`__wasm_call_ctors` 不导出、弱定义既导又出、`-fwasm-exceptions` 旧编码与 `lib/<triplet>/eh` 搜索路径均可能随版本变动，升级 LLVM / wasi-sdk / Rust 后须重跑 `tools/toolchain/check-dl.py` 核对 `default` 行。
- **未通的路径**：Rust 主程序 `-rdynamic` 未通（libc 重复定义且缺 `__multc3`，见 [toolchain-rust.md](toolchain-rust.md#镜像构建与运行时边界)）；带 C 代码的 Rust crate 未通（`cc` crate 不认自定义目标名）。

## C++ 异常

编译与链接开关见 [toolchain.md](toolchain.md)“C++”；本节记选型理由、引擎依赖与限制：

- **旧编码 `try`/`catch`（非 `try_table`/`exnref`）**：四引擎虽均支持新旧两种编码，但 Binaryen 132 的 Asyncify 遇 `try_table` 直接中止（`Flatten.cpp:231`），`prepare-wasm` 信号检查也不认它；LLVM 23 对本目标默认出旧编码（`check-dl.py` 盯着）。不采用 Emscripten 式 JS `invoke_*` 异常，因需额外降级与运行时且 Asyncify 无法穿过 JS 帧。
- **运行时展开绕过 `catch_all`（`src/shared/unwind.ts`——依赖引擎行为）**：C++ 析构清理块编译为 `catch_all` + `rethrow`，会拦截 JS 抛出的普通对象、`Error` 与 `WebAssembly.Exception`，导致 `execve`/`longjmp`/`ThreadReleased` 误跑旧映像析构函数（如 `std::thread` 触发 `std::terminate`）或在已回收内存上执行代码。运行时改为每 Worker 造一次 Wasm `unreachable` 陷阱的 `RuntimeError`（1–6.5 µs）重复抛出承载上述展开，原因存在旁路变量里。曾评估与引擎无关的替代方案——`execve` 改在新 Worker 起新映像而不展开旧栈；否决原因：换 Worker 解决不了同线程的 `longjmp`、Worker 复用退出时的 `ThreadReleased` 与 `RuntimeFault`，仍须依赖陷阱错误对象穿过 `catch_all`。Node 22.23、Chromium 153、Firefox 155、WebKit 26.6 实测均让它穿过新旧编码的 `catch_all`（反复 100 次均 0 次触发清理；SpiderMonkey 另有回归测试 `bug2043268-copied-trap.js` 刻意守此行为），但 **WebAssembly JS-API 规范未写明此例外**，故单元测试 `unwind.test.ts` 与浏览器 `79-cxx` 每次先跑 `catchAllProbe` 验引擎，且保留“带异常标签模块禁 Worker 复用”作第二道防线（[process-start.md](process-start.md)“什么叫可以复用”）。
- **跨库抛接的两条前提**：
  1. **共享唯一标签**：各库自带 libunwind 各自导出 `__cpp_exception`，`prepare-wasm` 将侧模块的定义改写为 `env.__cpp_exception` 导入，装载器在同一线程的程序与所有库间发同一个 `WebAssembly.Tag`（主程序无则由装载器新建）。
  2. **按名比较 `type_info`**：各库各静态链一份 libc++ 且 `-Bsymbolic`，`std::runtime_error` 与内联类型各自一份 RTTI，ELF 默认按地址比（实现 1）会导致跨库 catch 失败；`-fwasm-exceptions` 改设 `_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION=2`（地址不等再 `strcmp`；不带异常的库仍为 1，跨库 `typeid` 不等）。
- **与 Linux 的差异与限制**：
  - **未捕获异常先跑析构再终止**：Wasm 仅一趟展开，析构清理跑完才出入口函数（Linux 找不到 handler 不展开；C++ 标准均允许）。运行时将异常注入各模块 `__cxa_begin_catch` 并调 `std::terminate()` 报类型与消息后以 SIGABRT（134）退出。
  - **catch / 清理块内禁 `fork` 与 `setjmp`**：Binaryen 132 的 Asyncify 能穿过 `try` 块，但从 `catch`/`catch_all` 展开时不会中止后续执行——实测 `fork` 在父进程返回 0 误入子分支后才陷入。运行时通过主程序导出的 `__cxa_get_globals_fast` 检查当前或途中的异常并拒绝（`fork` 返 `ENOSYS`、`setjmp` 记 `JMP_REFUSED`）。侧模块无此导出且被 `prepare-wasm` 禁止 `--side-asyncify`。
  - **跨库无参 `throw;` 不通**：各库 `libc++abi` 各自维护线程局部“当前异常”，在库 A 的 catch 块中调库 B 做 `throw;` 会因找不到当前异常而 `std::terminate`（未实测）。

## CPython 与预编译 wheel

### 调用跳板、ABI 陷阱与构建坑

- **调用跳板（`patches/python-wali-trampoline.patch`）**：C 扩展常把少参数函数强转成多参数指针（如 `regex` 的 `Pattern.groupindex` 缺 `closure`），x86 无害、Wasm `call_indirect` 必陷入。表下标 `>= __h5box_dl_side_start` 的函数经 `h5box.call_side` 从 JS 调（少补 0、多丢弃、无返回值当 0），解释器自身函数直调。改补丁时须**同时改 `pycore_emscripten_trampoline.h` 与 `pycore_object.h`**（后者对非 Emscripten 重定义了两个宏，只改前者会漏掉 `PyCFunction`），且 `h5box.call_side` 必须在 `tools/prepare-wasm.mjs` 的 `ASYNCIFY_IMPORTS` 中（否则 `--side-asyncify` 扩展回调 Python 再 `fork` 会 `unreachable`）。
  - **覆盖的 14 个调用点**（13 个 C 函数 / 字节码，同 CPython Emscripten，`tests/integration/python-ext-cases.ts` 逐一核对）：`cfunction_vectorcall_NOARGS` / `_O`、`cfunction_call`（`METH_VARARGS` 与 `| METH_KEYWORDS` 两分支）、`method_vectorcall_{NOARGS,O,VARARGS,VARARGS_KEYWORDS}`、`getset_get`、`getset_set`、`_PyObject_MakeTpCall`，以及字节码特化指令 `_CALL_BUILTIN_O`、`_CALL_METHOD_DESCRIPTOR_O`、`_CALL_METHOD_DESCRIPTOR_NOARGS`。
  - **未覆盖**（签名不对仍陷入）：`METH_FASTCALL`（含 `| METH_KEYWORDS`/`METH_METHOD`）、类型槽（`tp_repr`/`nb_*` 等）、模块槽、PyCapsule 跨库调用。经跳板每次调用多一次 JS 往返。
- **`long`（64 位）比 `Py_ssize_t`/`size_t`/`npy_intp`（32 位）宽**：主流 Linux 无此组合，上游把 `long` 直接塞入 32 位大小/下标或反向转回时静默丢高位。已查出并打钉死版本补丁（`--fuzz=0`）的四处：
  1. CPython `sum()` 快路径（`patches/python-sum-long-wider-than-ssize_t.patch`：`sum([2**31, 2**31])` 原得 0，曾致 `regex` 3 条测试败）。
  2. NumPy 2.5.5（`wheels/numpy-long-wider-than-intp.patch`）：`PyArray_PyIntAsIntp` 快路径、`ufunc_object.c` 一元标量快路径（先小后大如 `np.abs(5)` 后 `np.abs(2**40+7)` 原截成 int32）、`nditer_pywrap.c` 四处下标与轴。
  3. Pillow 13.0.0（`wheels/pillow-long-wider-than-ssize_t.patch`）：`src/encode.c` `setimage` 图块范围超 2³² 截断。
  4. matplotlib 3.11.2 与 pybind11 3.1.0（`matplotlib-long-wider-than-size_t.patch`：`FT2Image` 宽高乘积回绕致越界写陷入；`pybind11-long-wider-than-ssize_t.patch`：pybind11 把 C++ `long` / `unsigned long`（WALI 上含 `int64_t` / `uint64_t`）经 `PyLong_FromSsize_t` / `PyLong_FromSize_t` 截成 32 位，**后续任何接口暴露 `long` / `unsigned long`（含 `int64_t`）的 pybind11 包都须打此补丁**，contourpy 接口只用 `ssize_t`/`size_t` 故未受影响）。
  - 已核对安全边界：CPython 仅 `sum()` 两处；`numpy` `multiarray/common.c` 与 `scalarmath.c.src`、`pandas` 手写 C（与 64 位 Linux 同为转 `int`/`int32`）、`Pillow` `decode.c`（同原生转 `int`）与 `matplotlib` `load_char`/`get_kerning` 均安全；PyO3 实测亦无此问题（`core::ffi::c_long` 为 `i64`，转换均走 `try_from`；静态核对 pyo3-ffi 0.30.1 全部 1,032 个已导出函数签名全同），仅 Rust 代码手写 `as` 强转仍需逐包核查。
- **解释器与 wheel 构建暗坑**（配方与命令见 [toolchain.md](toolchain.md)“Python”“C 扩展”）：
  - `patches/python-wali-platform.patch` 补三件事：`Misc/platform_triplet.c` 给 `wasm32-linux-muslwali`（否则无平台 SOABI 易撞 ABI）；`sysconfig.get_platform()` 返 `linux-wasm32-wali`（pip 26.2.2 算出 48 个标签，仅 `linux_wasm32_wali` 与 `any`，拒收 manylinux/musllinux/emscripten/pyodide）；`platform.libc_ver()` 返 `('musl', '1.2.3')`（无 ELF 解释器供扫描，供 `test.support.linked_to_musl()` 识别）。
  - OpenSSL `linux-generic32` 默认带 `-fPIC`，在 `-rdynamic` 下会导出约 3,500 个函数（链接 +722 KB / 预处理 +1.27 MB），`build-python.sh` 必须显式 `-fvisibility=hidden`；`SYS_membarrier` 须返 `-ENOSYS`（`-rdynamic` 整份 libc 令首次 `pthread_create` 调它，否则日志报未实现导入）。
  - setuptools 会拿环境变量 `CFLAGS` 整体顶掉解释器的 `-O3 -DNDEBUG`（曾导致 Pillow/lxml 首版无优化带断言）：`build.sh` 的 `pip_wheel` 拒收 `CFLAGS`，编译标志改放 `CPPFLAGS`（纯 C++ 如 kiwisolver 需另传 `CXXFLAGS="-O2 -DNDEBUG ..."`）。
  - `pip` 26.2.2 安装本地 wheel 不核对 `RECORD` 且照装未预处理 `.so`（导入才报 `ImportError`），必须由 `tools/wheels.mjs check` 与 `mkrootfs --wheels` 把关；`linked_in` 核对静态 C 库既不导入也不导出（防漏链被解释器自带 zlib 等顶上或头文件 `FT_EXPORT`/`WEBP_EXTERN` 绕过 `-fvisibility=hidden`）；`undated` 拦构建日期保跨日可复现（如 libjpeg-turbo 须给 `-DBUILD=<固定值>`，配方用 `-DBUILD=20261120`）。
  - `build.sh` 默认在 `h5box-toolchain:d6x`（C/C++）与 `h5box-toolchain-rust:w12`（Rust）构建；构建机 Python 无 `lzma` 须配方自解 `.tar.xz`；meson 1.12 编子项目忽略 `-Dsub:c_args` 只用全局 `c_args`；matplotlib 须关 `-Db_lto=false`（LTO 把 sjlj 降级推迟到链接阶段丢失标志）。
- **分发与预编译取舍**：
  - 仓库同时支持三条分发路，**默认选 `mkrootfs --wheels` 预装进镜像**（自动连带 `wheels/` 内依赖，不发在线索引、`/etc/pip.conf` 不配索引）：按块按需取、未 `import` 零流量、启动零额外请求且版本随镜像摘要钉死，也不占盒内可写层。其余两条路实测均有明显短板：(a) 静态 PEP 503 索引（`wheels.mjs index` + `pip install --index-url`）须放行外部主机，Node 经本机 HTTP 装 numpy 并跑完 `check()` 耗时 16.3 s；(b) 镜像/盒内放 wheel 离线 `pip install`（`--no-index --find-links`）慢且双份占文件系统（装 numpy：Chromium 6.8 s / Firefox 10.7 s / WebKit 13.6 s；wheel 5.7 MB + 装好 33.1 MB、1,494 节点）。纯 Python 包（如 `python-docx`/`openpyxl`/`python-pptx`，均在盒里验证读写正常）不进程序包，按需 `pip install`。
  - **wheel 默认带 unchecked-hash `.pyc`**（含 10 个纯 Python 包 wheel，排除 `tests/`）：镜像内所有文件同时间戳，时间戳 `.pyc` 全失效；预编使镜像首次 import 快一倍多且不往可写层 / IndexedDB 写几 MB `.pyc`，代价是 wheel 与镜像大 30–40%、首次多取 10–25% 字节（详表见 [images.md](images.md)“Python 包”）。
  - **matplotlib 字体缓存随镜像生成**（`mkrootfs` 在 `--extra` 后以 `PYTHONHASHSEED=0` 跑镜像 python3 生成 `/root/.cache/matplotlib/fontlist-v3.11.0.json`）：不设种子因 set 无序破坏镜像可复现；非 `/root` HOME、设了 `MPLCONFIGDIR` 或 `XDG_CACHE_HOME`、或缓存后新增的字体不命中。

### 各包特有约束与未做包

当前 `tools/toolchain/wheels/` 共 23 个配方（13 个原生 + 10 个纯 Python 包：`python-dateutil`、`six`、`pydantic`、`annotated-types`、`typing-extensions`、`typing-inspection`、`cycler`、`fonttools`、`packaging`、`pyparsing`），全部采用默认 (ii)（无包用 `asyncify=yes`）：

| 包 | 扩展数 / 类型 | 特有约束、补丁与原生差异 |
| --- | --- | --- |
| `regex` 2026.11.19 | 1 / C | `Pattern.groupindex` 签名少参数靠跳板；需 `sum()` 补丁才全过自带 103 项测试 |
| `markupsafe` 3.0.4 | 1 / C | 无特殊限制 |
| `PyYAML` 6.0.3 | 1 / C + libyaml | 静态隐藏链 libyaml 0.2.5；须设 `PYYAML_FORCE_LIBYAML` 防失败时静默退化纯 Python |
| `numpy` 2.5.5 | 19 / C+C++ | 无 BLAS（用 `lapack_lite`）、无 SIMD、`long double` 为 128 位四精度；须用自带 `vendored-meson`；C++ 仍用 `-fno-exceptions`（`numpy-noexcept.patch`，逐处审计见表下，**仅哈希集或 pocketfft 工作区 OOM 时直接 `abort` 而非 `MemoryError`**）；Wasm 无浮点异常位（`fetestexcept` 恒 0，`np.errstate(all="raise")` 不触发）；二元 ufunc 对超 32 位 int 按 NEP 50 报 `OverflowError`；`numpy-long-wider-than-intp.patch` |
| `pandas` 3.1.1 | 45 / C+C++ | `import pandas` 单进程即装 **54 库**（含 numpy 11 库）；C++ 仍用 `-fno-exceptions`（`pandas-noexcept.patch`，滚动容器 OOM 时 `abort`）；`pandas-lazy-ctypes.patch`（无 ctypes，Windows 剪贴板与交换协议不可用）；`pandas-neri-schneider-license.patch`；编译期用 numpy wheel 抽头文件建替身包；`python-dateutil` 钉 2.9.0.post0（3.0.0/4.0.0 全平台强制依赖 `tzdata` wheel，而 2.9 直接读 `/usr/share/zoneinfo`）；因 dateutil 2.9 只读 32 位 TZif v1（slim 数据全变 UTC），`tzdata.tar.gz` 改为 `zic -b fat`（代价：`tzdata.tar.gz` 114 → 179 KB、602 文件 353 → 552 KB），**dateutil 2037 年前正确、2038 起退回全年标准时间**（标准库 `zoneinfo` 无此限）；`compression="zstd"` 需未编的 `zstandard` 包（改用标准库 `compression.zstd` 文件对象） |
| `Pillow` 13.0.0 | 6 / C + 6 C 库 | 静态隐藏链 libjpeg-turbo（无 SIMD/TurboJPEG）、libpng、FreeType 2.15.0、libwebp、OpenJPEG、zlib；libjpeg/libpng 错误走 Wasm 异常 sjlj（仅 `_imaging`/`_imagingft` 带异常标签使 Worker 不复用）；缺 lcms2、libtiff、Raqm、libimagequant、XCB、AVIF；`pillow-long-wider-than-ssize_t.patch`；**直接 `import PIL._imagingtk` 因签名不符 `SIGSEGV`**（正常须先 import 不存在的 tkinter 故碰不到） |
| `lxml` 6.1.3 | 7 / C + 3 C 库 | 用 sdist 内 Cython 3.2.9 生成的 C（不重跑 Cython 3.3.1）；静态链 libxml2 2.15.4（含较 2.14.6 更多的安全修复，代价是默认 `decompress=False` 读 `.gz` 须显式 `XMLParser(decompress=True)`，HTML 序列化更近 HTML5）+ libxslt 1.1.45 + zlib；字符集走 musl `iconv`（不带 LGPL-2.1 的 GNU libiconv，也不为此改 wali-musl 换镜像）：**仅靠文档声明或 HTML `<meta charset>` 读常见编码（含中韩）正常，日文（Shift_JIS/EUC-JP/ISO-2022-JP）读写均正常；但 musl 只把中韩编码单向转成 Unicode，`tostring(encoding=...)` 与显式指定 `XMLParser(encoding=...)` 读（libxml2 要双向转换器）对 GBK/GB2312/GB18030/Big5/EUC-KR 均报 `LookupError`**（改用 `tostring(encoding="unicode").encode("gbk")` 绕过）；UTF-32 写出为无 BOM 大端（Python `utf-32` 解不开，lxml 自读可回） |
| `kiwisolver` 1.5.1 | 1 / C++ | 启用 `-fwasm-exceptions` |
| `contourpy` 1.4.0 | 1 / C++ | 启用 `-fwasm-exceptions`（pybind11）；`threaded` 多线程可用 |
| `matplotlib` 3.11.2 | 7 / C++ + 5 库 | 启用 `-fwasm-exceptions`；FreeType/HarfBuzz/libraqm/SheenBidi/Qhull 走自有 meson 子项目，FreeType 钉 2.14.3（对齐上游测试图 `LOCAL_FREETYPE_VERSION`，与 Pillow 2.15.0 各自静态隐藏互不干扰）；FreeType 光栅化与 Qhull 出错走 Wasm 异常 sjlj；仅 `agg` 后端（`matplotlib-no-tkagg.patch` 去 `_tkagg`，无 GUI 后端）；无系统字体与中日韩字形（加字体见 [images.md](images.md)“放自己的文件”）；`matplotlib-long-wider-than-size_t.patch` + `pybind11-long-wider-than-ssize_t.patch` |
| `jiter` 0.19.0 / `pydantic-core` 2.50.5 / `rpds-py` 2026.9.1 | 各 1 / Rust | 每扩展自带一份 Rust `std`；**`panic=abort`**（原生可捕获的 `PanicException` 在盒里直接 `SIGABRT` 杀整进程并丢未刷输出，`RUST_BACKTRACE=1` 无回溯）；超 32 位 `usize` 界限（如 `max_length=2**32+1`）报 `SchemaError`；maturin 写的 CycloneDX SBOM 按宿主平台列，链接 crate 以 `<包>.crates.txt` 为准 |
| *未做*：`orjson` / `cryptography` / `pyarrow` / `scipy` | — | `orjson`：含 MPL-2.0 且 C 部分依赖 `cc` crate 不认侧模块目标；`cryptography`：缺 `cffi`/libffi（闭包需运行时生成代码）与 `cc` crate；`pyarrow`：未编；`scipy`：无 wasm32 Fortran 编译器与 BLAS，不在计划内 |

**`numpy-noexcept.patch` 逐处审计（`unique.cpp` 两处异常路径 + `pocketfft` 19 处 `throw`）**：`unique.cpp` 中 `NpyString_load` 失败已改为 `load_failed` 标志照常报 `RuntimeError`，仅哈希集分配 `bad_alloc` OOM 时 `abort`；`pocketfft` 19 处中 12 处未编进 `_pocketfft_umath.so`（`POCKETFFT_NO_VECTORS` 裁掉 `sanity_check` 6 处、`POCKETFFT_NO_MULTITHREADING` 裁掉 `multi_iter` 3 处与线程池 1 处、无 DCT/DST 裁掉 2 处），4 处零长度（`cfftp`/`rfftp`/`pocketfft_c`/`pocketfft_r`）被 `numpy.fft._raw_fft` 在 Python 层先拦报 `ValueError`，实际可达且挡不住的仅 3 处工作区 `ralloc` OOM（分配位于模板深处、不另改错误码，打印消息后 `abort`）。

单进程库数参考：`numpy` + `pandas` 54 个，加 Pillow/lxml 常用 60 个、全部扩展 76 个（除 `_imagingtk`）；`matplotlib` + `pandas` + `PIL.Image` + `lxml.etree` 63 个，再画等高线与三角剖分 66 个——均在 255 库上限内。

## 安全边界与校验上限

- **信任边界**：侧模块与主程序共用同一线性内存，与 Linux 一致不引入新越界；安全边界仍是 WebAssembly 沙箱与内核。侧模块直接导入 `wali.*` 走与主程序相同的运行时检查。
- **解析与坏文件防御**：只信任引擎 `WebAssembly.Module` 对代码段的校验，装载器仅解析首段 `dylink.0` 与模块头（`src/runtime/dylink.ts`、`src/wasm/module.ts`、`src/runtime/dl.ts`），硬上限：`file ≤ 256 MiB`、`memorySize ≤ 1 GiB`、`tableSize ≤ 2²⁰`、对齐 `≤ 2¹⁶`、`needed ≤ 15`、嵌套 `≤ 16` 层、`runPath ≤ 64`、串 `≤ 4096 B`、路径 `< 256 B`、`max_libs ≤ 65536`。`parseWasm` 拒绝多内存与原型污染名（`__proto__`/`constructor`/`prototype`），导入对象均以 `Object.create(null)` 创建。缺文件、非普通文件、坏 Wasm、非侧模块、内存/依赖超限、未预处理、未过 Asyncify 却用 `setjmp`、缺符号与签名不符均只返回 `dlerror`/`ImportError`、进程不陷入（`tests/integration/dl-cases.ts` 逐条核对）；装载器另在 `src/runtime/dl.ts` 拒绝含主动数据段、有数据却无起始函数与未导入共享内存的模块（未入 `dl-cases.ts`）。

## 测过的数字

除注明外均为 Node 22.23（工作站：AMD Ryzen 9 7900 限 16 核；本机：4 核 Xeon 2.1 GHz），浏览器数据来自工作站 Playwright（Chromium 153 / Firefox 155 / WebKit 26.6）。镜像字节增量明细见 [images.md](images.md)“Python 包”，跨浏览器基础 `dlopen` 与表增长数字见 [architecture.md](architecture.md)“浏览器差异”。

- **无登记表程序零回退**（工作站 `/opt/tests/bench`，改动前后交替各 15 遍中位数）：系统调用往返 1437 → 1386 ns，`write` 1 B 442 → 439 ns，文件读写 936 → 963 MiB/s，fork+exit+wait 762 → 716 µs（起伏内）。
- **调用与 `dlopen` 开销**（工作站 `dltest`，括号为本机）：
  - 300 万次小函数调用：主程序函数指针 2.3 ns；主程序 → 侧模块带 `side_depth` 包装 6.8–8.5 ns（去包装 2.7 ns；本机 3.5–3.6 vs 2.5 ns）；23 B `strlen`：主程序循环 5.7–6.0 ns，库内循环调 libc（经导入）带包装 6.0–6.5 ns / 去包装 6.0–6.1 ns（本机 7.3–8.2 / 9.3–9.5 / 6.4–8.1 ns）。
  - 新进程 `dlopen`（含第 0 项）：小库（3 KB）首次 4.3–6.7 ms（编译 1.5–2.2）/ 复用内核模块 2.9–3.4 ms；SQLite（1.1 MB）首次 4.2–5.8 ms（**V8 同步编译几乎仅校验：1.6–3.0 ms**，真编译延后到首调：`sqlbench(20000)` 首次 37–66 vs 之后 35–44 ms）/ 复用 2.4–3.2 ms。第 0 项首扫 ~1,600 导出约 2 ms（同 Worker 缓存后 0.5–0.7 ms）。
- **Asyncify vs 默认 vs 静态编入**（工作站 Node）：
  - SQLite `sqlbench(20000)`：静态 31.0–31.6 ms；侧模块 (ii) 33.0–35.2 ms（1.12 MB）；侧模块 (i) 58.2–59.1 ms（1.90 MB，+70%）。
  - `regex` 匹配（660 KB 文本；标准库 `re` 51.6 ms）：侧模块 (ii) 44.4–48.6 ms（751–764 KB）；侧模块 (i) 60.5–64.8 ms（905–923 KB）；静态编入 63.3 ms（`python3.wasm` +854 KB）。
  - `numpy` 19 个 `.so` 预处理合计：(ii) 8.23 MB vs (i) 11.86 MB（+44%）。
- **255 库扩展性**（`dltest lots`，工作站；`growFor` 优化后）：
  - Node 22（N = 0 / 63 / 128 / 200 / 255）：起线程并 join 2–3 / 14–18 / 41–49 / 68–72 / 109–121 ms；fork+调用+wait 3–5 / 16–20 / 37–40 / 84–86 / 109–130 ms；VmSize 约 +7.2 kB/库（255 库 +1,824 kB）；函数表无硬上限（`--growable-table`；255 个小库约占 1.3 万格）。
  - 浏览器 255 库（`78-dl` 单轮，括号为 0 库）：`dlopen` 第 1/63/200/255 个耗时 Chromium 153 为 7.40/0.65/0.88/0.97 ms、WebKit 26.6 为 11.46/0.82/1.10/1.52 ms（基本平稳），而 **Firefox 155 在 200+ 库陡增约 7 倍**（17.92/1.14/7.02/8.00 ms，整步 1,588 ms 对 Chromium 558 / WebKit 803 ms）；起线程 Chromium 29.4（5.9）/ Firefox 46.2（7.3）/ WebKit 48.5（8.5）ms；fork Chromium 48.2（18.7）/ Firefox 74.2（8.1）/ WebKit 32.7（9.5）ms。
- **C++ 异常与陷阱展开无回归**（工作站 Node，3 遍各 5 次中位数，改前 / 改后）：bash 2000 次 `return` 41.8–44.7 / 40.7–46.1 ms，Lua 20000 次 `pcall(error)` 100.5–105.8 / 96.4–99.8 ms，`python3 -c pass` 26.9–29.7 / 26.4–29.1 ms，sh 50 次 exec 181.9–186.6 / 179.5–192.1 ms。带异常 libc++ 体积明显更大（`check-dl.py` 小库 388 KB vs 不带 107 KB）。
- **Python 解释器与代表性包**（镜像预装、带 `.pyc`，新盒首次 / 再次 import）：`python3.wasm` 带动态装载较静态版预处理 +3.9%，启动多 2–3 ms、微基准速度不变（加 bz2/lzma/zstd 与 256 格登记表后约 20.73 MB，见 [toolchain.md](toolchain.md)“Python”）。

| 包 | Node 本机（首次 / 再次；不带 `.pyc` 或缓存对比） | 浏览器首次 / 再次（工作站 `46-wheels`，及首次网络请求） | 代表性实测与上游测试子集（Node 本机） |
| --- | --- | --- | --- |
| `numpy` | 0.78–0.83 / 0.25–0.35 s（不带 `.pyc` 1.64–1.94 s） | 本机 Cr 0.69 s（47 请求、5.49 MiB）；工作站不带 `.pyc` Cr 1.11/0.14、FF 1.83/0.42、WK 3.41/0.46 s | fft/linalg/longdouble 等 786 过；random/ma/lib/`_core` 等 21,810 过（余仅 ctypes / 浮点异常 / NEP 50 平台差异） |
| `pandas` | 2.67–2.73 / 1.07–1.24 s（不带 `.pyc` 6.84–7.49 s，VmSize 62.8 vs 75.1 MB） | 带 `.pyc` 首次 Cr 3.23、FF 4.82、WK 10.30 s（138 请求、14.20 MiB；不带 `.pyc` 首次 9.28/9.10/10.01 s，再次 1.38/1.53/1.91 s） | 10 组测试 52,114 过 0 败（2 模块因缺 `locale` 未收集） |
| `Pillow` | 0.26–0.32 / 0.12–0.18 s | Cr 0.26/0.06、FF 0.45/0.08、WK 0.38/0.18 s（30 请求、3.50 MiB） | 4096² 往返 1.1–1.3 s（原生 0.6 s，VmSize ~236 MiB）；87 文件 3,120 过 0 败 |
| `lxml` | 0.21–0.22 / 0.11–0.14 s | Cr 0.28/0.07、FF 0.49/0.09、WK 0.44/0.21 s（18 请求、2.61 MiB） | 10 万元素 parse 167–202 ms（原生 85）；25 模块 1,939 过 0 败 |
| `pydantic` | 0.86–0.90 / 0.34–0.39 s（不带 `.pyc` 1.60–1.68 s） | 首次含建模型 Cr 0.94、FF 1.47、WK 1.43 s（36 请求、4.69 MiB） | jiter 35 / rpds-py 132 / pydantic-core 5,811 / pydantic 18 模块 3,283 全与原生一致 |
| `matplotlib` | 3.14–3.43 / 1.67–1.85 s（无字体缓存 4.20–4.58 s） | 带字体缓存 Cr 3.33/1.57、FF 6.27/3.28、WK 3.43/1.44 s（首次 116 请求 14.42 MiB，无缓存 128 请求 17.28 MiB；首次比再次增量 Cr 2.20→1.75、FF 3.69→2.99、WK 3.62→1.99 s） | 4000×3000 存 PNG 4.8–5.2 s、VmSize ~763 MB（原生 3.4–3.6 s）；17 模块 2,669 过 0 败；`mplot3d`/seaborn 逐像素同原生 |

## 已知未解决的问题

1. **陷阱错误对象穿过 `catch_all` 缺乏规范依据**：依赖 V8/SpiderMonkey/JSC 当前实现，靠 `unwind.test.ts` 与 `79-cxx` 先行探测并保留异常模块禁 Worker 复用兜底。
2. **`numpy`/`pandas` 尚未切回 C++ 异常**：C++ 异常落地后两者仍以 `-fno-exceptions` 编译（哈希集、pocketfft 工作区及 pandas 滚动容器 OOM 时直接 `abort` 而非 `MemoryError`）；若切回 `-fwasm-exceptions`，除评估体积与耗时外，还会触发带异常标签模块禁 Worker 复用。
3. **Rust 扩展 `panic=abort`**：触发即杀整进程且无回溯；支持 `panic=unwind` 前须验证 Rust 清理块与 `unwind()` 兼容性。
4. **跨库 C++ 边界与未覆盖签名**：跨库无参 `throw;`、不带异常时的跨库 `typeid` 相等、非跳板调用点（`METH_FASTCALL`/类型槽/PyCapsule）签名不符、第三方 C/C++ 的 `long` 与 `Py_ssize_t`/`size_t` 混用，均需逐包排查（新 pybind11 包须打补丁）。
5. **`import PIL._imagingtk` 签名不符 SIGSEGV**：新旧解释器均复现，因无 tkinter 正常走不到，未定位具体调用点。
6. **多线程 × 多库乘积开销与浏览器未解差异**：每线程各实例化每库并分配 TLS；Node 22 下 255 库起线程/fork 约 110–130 ms（Python `subprocess` 每次 fork 都付），三家浏览器 255 库起线程（29–49 ms）反而显著快于 Node 22（是否新版 V8 改了表实现未核对），且浏览器仅测 255 库单点、未量随库数曲线；Firefox 200+ 库 `dlopen` 约 7 倍陡增与 Firefox/WebKit 并发已运行线程各自编译大库的代价未拆；WebKit 带 `.pyc` 首次 `import pandas` 未提速（10.01 → 10.30 s），瓶颈未细分。
7. **2 秒 `dl_sync` 超时极端窗口与并发冷装载**：宿主 >2 s 不调度某线程且该线程不经循环头/导入/wait 直接取新库函数指针调用会陷入（未复现）；未插信号检查的主程序会等满 2 s；多进程同时首次 `dlopen` 同库在首份模块回传内核前会各自编译一次。
8. **功能缺口**：`dlclose` 不卸载也不回收 255 格登记表；`PIE` 主程序、`dladdr`、`dl_iterate_phdr`、`RTLD_NEXT` 未做。
9. **`side_depth` 包装跨 CPU 开销差异未拆因**：同版 V8 在 Zen 4 多 4–6 ns、Xeon 约 1 ns。
10. **上游测试与浏览器实测盲区**：numpy（余下 `_core/tests` 等、尚未与原生比速度，且 BLAS/SIMD 关闭）、pandas（`tests/frame`/`series`/`arithmetic` 等）、Pillow（tiff/ico/psd 等）、lxml（`test_css`/`test_http_io`）、pydantic（余 55 模块与 `unwrap` panic 点）、matplotlib（余 80+ 模块及需 Ghostscript/Inkscape 的 937 条矢量比对）未跑完；`regex` 与各浏览器大库首次调用懒编译的完整耗时未单独测。
11. **上游构建漂移**：LLVM 默认值（靠 `check-dl.py` 盯）与 maturin/PyO3 目标绕法（靠 `wheels.mjs check` 拦）在升级工具链或构建工具时须复验。

## 重跑原型

原有 C/C++ 装载器、C++ 异常与 Python 原型均已并入产品测试（`tests/programs/{dl,cxx,py}/`、`tests/integration/{dl,cxx,python-ext,wheels}.test.ts`）并删除，`prototypes/dynamic-loading/` 仅余 Rust 侧模块探测（`rust/probe.sh`、`rust/probe/`）与按函数下标查名的辅助脚本（`probes/func-names.mjs`）；`scripts/regress-plan.ts` 对 `prototypes/` 配了不跑规则。工作站仓库根重跑 Rust 探测：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
  tools/toolchain/run.sh sh prototypes/dynamic-loading/rust/probe.sh prototypes/dynamic-loading/out/rust
```

参考规范与上游材料：WebAssembly tool-conventions `DynamicLinking.md`、Binaryen 132（`Asyncify.cpp`/`wasm-binary.cpp`）、LLVM 23.1.4（`lld/wasm/Writer.cpp`、`libcxx/include/typeinfo`、`libunwind/src/Unwind-wasm.c`）、CPython 3.14（`pycore_emscripten_trampoline.h`）、SpiderMonkey `bug2043268-copied-trap.js`；所有随程序包分发组件的许可与源码归属见 [third-party-programs.md](third-party-programs.md) 与 [NOTICE](../NOTICE)。
