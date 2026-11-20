# 动态装载（dlopen）：调研与原型

> 状态：第 1 步（工具链）已做：镜像 `h5box-toolchain:w12`、`h5box-toolchain-rust:w12`，见“分步计划”下的“第 1 步”与
> [toolchain.md](toolchain.md) 的“共享库”。其余是调研与原型（分支 `d0-dynamic-loading`），不在产品路径上。原型在 `prototypes/dynamic-loading/`，
> 怎样重跑见文末“重跑原型”。数字来自工作站（LLVM 23.1.4 的 `h5box-toolchain:w10`，Binaryen 132）与本机的
> Node 22.23，除特别说明外都是 Node 宿主；装载器原型没在浏览器里跑过（第 10 条的探测除外）。

## 结论

- **能做，而且不用改编译器**：LLVM 23 的 wasm-ld 能为 WALI 目标链出位置无关的侧模块（带 `dylink.0` 的
  `-shared`）；主程序不必改成 PIC，非 PIC 的可执行文件加 `--export-dynamic --growable-table` 就能把自己的符号给侧模块用。
  原型（约 1200 行 TypeScript：装载器、`dylink.0` 解析、对进程运行时的挂钩；约 230 行 C：libc 一侧）在运行着的 box 进程里装进侧模块：调用、数据、数据重定位、`GOT.mem`/`GOT.func`、
  函数指针在模块间相等、弱符号、侧模块自己的 TLS、构造函数、`DT_NEEDED` 与 `$ORIGIN`、`RTLD_GLOBAL`/`RTLD_LOCAL`、
  `dlerror`，以及线程（A 装、B 与 S 用，含只在算不做系统调用的线程）、fork（子进程看到改过的数据）、execve 都过了。
- **要动的是工具链的“默认值”，不是编译器**：WALI 的 clang 驱动默认 `-fvisibility=hidden`，镜像里的 libc 因此一个公开符号都导不出；
  wasm-ld 在 `-shared` 时默认仍把未定义符号当错误、不导出 `__wasm_call_ctors`（装载器调不到构造函数）、不导出新线程要的 TLS 设置函数，
  而且把库里每个弱定义（C++ 的内联函数、`operator new`）都做成导入。这几处都在 `wali-cc`、libc 的构建与 `prepare-wasm` 上改（见“工具链”）。
- **fork 与 setjmp 跨模块两条路都通**：(i) 侧模块也过 Asyncify、与主程序共用展开状态（Binaryen 132 的
  `asyncify-import-globals`/`asyncify-export-globals`），fork 穿过侧模块的帧成功；(ii) 侧模块不过 Asyncify，setjmp 用 WebAssembly
  异常实现，侧模块的帧在栈上时 fork 得到 `ENOSYS`。**推荐 (ii) 为默认、(i) 按包可选**：(i) 让侧模块大约大 70%、比 (ii) 慢 68–76%（第 3 条）。
- **Python**：带动态装载的 `python3.wasm` 编出来了，比现在的静态版大 4%（预处理后 19.70 MB 对 18.94 MB），解释器速度不变、启动多 4–8 ms；
  CPython 自己的 `xxlimited`、PyPI 上的 `regex`、`markupsafe` 编成侧模块后在 box 里 import、跨线程、跨 fork 都能用（第 7 条）。C 扩展常见的
  “函数指针强转成多一个参数的类型”在 WebAssembly 里会陷入（`regex` 就有），要照 CPython 在 Emscripten 上的做法加调用跳板（原型做了，见第 7 条）。
  **numpy 2.5.5** 从 sdist 交叉编成 19 个侧模块，在 box 里 import、数组运算、`linalg`、`fft`、`random` 都对（第 8 条；原型里 C++ 的 throw
  改成了 abort，libc 要打开 long double 的格式化）。把扩展静态编进解释器的退路既更大、又比侧模块慢（第 12 条）。
- **最大的产品问题不是技术**：box 里没有编译器，`pip install numpy` 只能装别人编好的 wheel。要由我们（或用户）编出本平台的
  wheel 并找地方放（平台标签、索引的地址、谁来编）——这是要拍板的事，见“要拍板的事”。

## 现状

- `python3.wasm` 全静态：88 个扩展模块编在里面，`ac_cv_func_dlopen=no`，链接时 `LINKFORSHARED=`（`tools/toolchain/build-python.sh`）。
- wali-musl 的 `dlopen`、`dlsym`、`dlclose` 是桩（`src/ldso/dlopen.c`：`"Dynamic loading not supported"`）。
- 进程运行时（`src/runtime/process.ts`）：一个线程一个 Worker、各自实例化同一个模块、共用一块内存；每个实例**有自己的函数表**
  （表定义在模块里，WebAssembly 的表不能跨线程共享）。fork 用 Asyncify 展开、内核复制内存、子进程实例化后倒带；setjmp 存一份展开
  的栈；longjmp、execve 用穿过程序帧的 JS 异常。

## 与 Emscripten/Pyodide 的 ABI 为什么不通

核对过的差别（wali-musl `243ec00` 与 Emscripten 当前 `main` 的 musl 头文件、WASI 的 `wasip1.h`）：

| | WALI（本项目） | Emscripten（Pyodide） |
| --- | --- | --- |
| `long` | 64 位（`arch/wasm32/bits/alltypes.h.in`：`_Int64 long`、`__LONG_MAX 0x7fffffffffffffffL`） | 32 位（`__LONG_MAX __LONG_MAX__`，ILP32） |
| errno 的值 | Linux 的（`EAGAIN` 11、`ENOSYS` 38） | WASI 的（`#define EAGAIN __WASI_ERRNO_AGAIN`，即 6；`ENOSYS` 52） |
| 结构体布局 | x86-64 Linux 的（`struct stat` 等含 `long` 的都随之变） | Emscripten 自己的 |
| 系统调用 | `wali.SYS_*` 导入 | `env.__syscall_*`、`wasi_snapshot_preview1.*` 与 Emscripten 的 JS 库 |
| 运行时导入 | 无 | `invoke_*`（JS 异常与 setjmp）、`emscripten_*` 等 |

所以 Pyodide 的 wheel（平台标签 `pyodide_*_wasm32`/`emscripten_*_wasm32`）在这里不能用：凡是经 C API 传 `long` 的地方
（`PyLong_AsLong`、`PyArg_ParseTuple` 的 `l`）宽度就不对，errno 与结构体也不对；按 Emscripten 的做法它们还导入 Emscripten 运行时的函数（没有逐个核对某个 wheel）。原生包得自己编。
动态链接的约定（`dylink.0`、`GOT.mem`/`GOT.func`、`__memory_base`）倒是同一份（WebAssembly tool-conventions 的 DynamicLinking.md）。

## 设计

### 侧模块与主程序

- **侧模块**（`.so`）：`-fPIC` 编、`-shared` 链，导入 `env.memory`（共享）、`env.__indirect_function_table`、`env.__stack_pointer`、
  `env.__memory_base`、`env.__table_base`，主程序与别的库的函数是 `env.*` 函数导入，数据与取地址的函数是 `GOT.mem.*`/`GOT.func.*`
  全局变量。数据段是被动段，由起始函数 `__wasm_init_memory` 在 `__memory_base` 处拷入，用内存里的一个原子标志保证全进程只做一次
  （反汇编看到的：`i32.atomic.rmw.cmpxchg` 0→1，拷完置 2 并 `memory.atomic.notify`，别的实例 `memory.atomic.wait32` 或直接跳过）。
- **主程序**：不是 PIC。`--export-dynamic` 导出它的符号（数据符号导出为装着地址的不可变全局变量），`--growable-table` 让表能长，
  libc 整份链进来（`--whole-archive`），这样扩展要的 libc 函数都在。

### 内存与表的布局

- 库的数据要的内存来自 `mmap`（匿名映射）：计入进程内存、受 rlimit 与 box/命令上限约束、fork 时被复制（第 6 条）。
- 表：每个库在表尾占一段 `[table_base, table_end)`：先是它自己的 `tableSize`（`dylink.0` 的 mem-info），再为它导出的、自己表里没有的
  函数各加一格。主程序导出的、自己表里没有的函数在第一次 dlopen 时一次性各给一格（登记表的第 0 项）。于是 `dlsym` 与 `GOT.func`
  不会在之后再长表，**每个线程按同一顺序重放就得到同样的下标**。登记表记下每项的 `table_base`、`table_end`，重放时逐项核对。
- 装载失败也可能已经长了表：登记表记“任何线程的表长过的最长值”，新库从它之后开始，别的线程重放时先补空位。

### C 一侧：libc 与运行时之间的四个导入（接口草案）

wali-musl 的 `src/ldso/{dlopen,__dlsym,dlsym,dlclose,dlerror,dlinfo}.c` 换成一个文件 `src/ldso/h5box_dl.c`
（`tools/toolchain/patches/wali-musl-dlopen.patch`，w12 起在镜像里），它只管存储、锁和构造函数，WebAssembly 的事全交给运行时。
运行时现在先给四个导入一个“不支持”的实现（`src/runtime/wali/syscalls.ts`：`dlopen()` 得 NULL，`dlerror()` 是
“<文件>: dynamic loading is not supported yet”），第 2 步换成装载器：

```c
// module "wali"
int h5box_dlopen(const char *file, int mode, const char *ld_library_path, struct h5box_dl_registry *reg);
    // >= 0: 登记表里的下标；-1：h5box_dlerror 说明原因。找文件（LD_LIBRARY_PATH、库的 RUNPATH 与 $ORIGIN、/lib、/usr/lib）、
    // 先装 DT_NEEDED、已装过的加引用计数（RTLD_GLOBAL 可升级）
int h5box_dlsym(int index, const char *name, void **out);   // index -1：主程序再加各 RTLD_GLOBAL 库（RTLD_DEFAULT）
int h5box_dlerror(char *buf, int cap);                      // 本线程最近一次的错误，读后清掉
int h5box_dlclose(int index);                               // 只减引用计数，不卸载（见第 6 条）
```

- **登记表**（补丁里的 `src/internal/h5box_dl.h`，`struct h5box_dl_registry`，布局与原型的 `loader.ts` 一致）放在 libc 的数据里、由主程序导出（`__h5box_dl_registry`）：每个库的路径、大小与
  哈希、`memory_base`、`table_base`/`table_end`、构造函数的表下标、依赖；每个线程一格（tid、`in_call`、已装到第几项、信号字的地址）。
  放在进程内存里是因为它要跟进程走：fork 复制它、execve 丢掉它、所有线程看到同一份。它是程序自己的内存，运行时读它时核对魔数、
  版本和每个下标的范围，坏了只坏这个进程。
- **构造函数在 C 里跑**：导入返回之后，libc 按登记顺序调各新库的 `__wasm_call_ctors`（经表下标的普通调用），在程序自己的调用栈上，
  所以构造函数里 fork、setjmp 与别处无异。dlopen 持一把递归锁（构造函数里可以再 dlopen）。
- `dladdr` 返回 0（musl 原来的桩留着，不经导入）、`dlinfo` 报不支持（Python、numpy 用不到；以后要可以由运行时按表下标反查）。
  libc 自己发现的错（无效的句柄）存在本线程的缓冲区里，运行时的错由 `h5box_dlerror` 取；另有导出的 `__h5box_dl_side_start`（装载器设的
  “库的第一个表格”，CPython 的调用跳板用，第 7 条）。
- 只有调了这一族的程序才链进 `h5box_dl.c`，导入也只有用到的那几个（`check-dl.py` 核对：只调 `dlopen` 与 `dlerror` 的程序只导入
  `h5box_dlopen`、`h5box_dlerror`）；`-rdynamic` 的主程序整份链入 libc，四个都有。

### 运行时一侧

原型是 `loader.ts`（装载器）与 `worker.ts`（把它装进 `ProcessRuntime`，产品里直接写进 `process.ts`）：

1. 读文件（经内核的 `openat`/`pread`），核对 `dylink.0`（必须是第一个段）、没有主动数据段、导入的是共享内存。
2. 递归装 `needed`（`RUNPATH` 里的 `$ORIGIN` 换成库所在目录）。
3. `mmap` 一段内存给它的数据，表尾给它一段。
4. 解析导入：主程序的导出 → 各 `RTLD_GLOBAL` 库 → 自己的依赖；`GOT.func` 给表下标（主程序表里已有的按函数对象找，所以与主程序里
   取的地址相等），`GOT.mem` 给地址；`setjmp` 一族接到运行时；`h5box.signal_word`/`signal_poll` 给本线程的信号字（侧模块也加循环头检查）；
   侧模块直接调的 `wali.*`（Rust 的 std 就这样取 argv）交给运行时自己的实现。弱符号缺了给 0，非弱的缺了 dlopen 失败并列出名字
   （`RTLD_NOW` 语义；`RTLD_LAZY` 当作 `RTLD_NOW`）。
5. 实例化（起始函数拷数据，全进程一次）；首次装载时调 `__wasm_apply_data_relocs`（数据里的地址，也只一次）；本线程的 TLS 块。
6. 给每个导出函数一个表格，写登记表，增加代数（`gen`），**等别的线程跟上**（下一节），返回。

### 线程

每个线程有自己的实例和表，所以别的线程必须在“可能用到新库”之前装上它。规则是：**dlopen 返回之前，其余每个线程要么已经装上，
要么正在一个导入里（系统调用中），并且会在返回程序之前装上**。

- 每次调导入前后，线程把自己的 `in_call` 置 1/0（`Atomics.store`）；从导入返回、在循环头的信号检查里，都比一下登记表的 `gen` 与自己装到
  的，落后就按登记表重放（`catchUp`），然后记下自己的 `gen`、`ack` 加一并 `notify`。
- dlopen 的线程提交后：对每个落后且不在导入里的线程，把它的**信号字**置 1（它在下一个循环头进 `signal_poll`，先追上再照常取信号；
  多出来的一次 `sig_take` 让内核把信号字设回原样），然后在 `ack` 上 `Atomics.wait`，直到都满足。超时（原型 5 秒）只记日志。
  这是 Dekker 式的握手：一方先写 `gen` 再读对方的 `in_call`，另一方先清 `in_call` 再读 `gen`，都是 `seq_cst`，不会两边都没看见。
- 之后新建的线程在实例化后、跑线程入口之前重放全部登记项，给每个有 TLS 的库新开一个块并调 `__wasm_init_tls`。
- 产品里可以把“谁在导入里”交给内核判断（通道的状态字本来就有），信号字的“戳一下”也由内核做；原型没有改内核，全在登记表里。

### fork、execve、检查点

- **fork**：子进程的内存是父进程的副本（含登记表、各库的数据与已初始化标志），所以子进程在内存复制之后（`resumeAsForkChild`）按登记表
  在同样的基址、同样的表下标重新实例化各库：起始函数看到标志已是 2，不拷数据，**改过的数据不会被冲掉**；不跑构造函数；各库的可变
  全局变量（含 `__tls_base`）取父进程那一刻的值（随 `ForkState` 带过去，同主程序的全局变量）；登记表的线程格清空，只留子进程自己。
- **execve**：新映像、新内存，登记表随之没了，运行时的装载器状态在每次 `load` 时重建。
- **检查点与回滚**（`docs/snapshots.md`）只管文件系统、不含进程状态，不受影响。但回滚（`processes: 'keep'`）、`pip` 升级都可能在进程
  装着某个 `.so` 时换掉文件：原型里别的线程、fork 的子进程按路径重读，大小或哈希对不上就以 `RuntimeFault` 结束这个进程（明确失败）。
  产品里应由内核为每个进程记住装过的库（像文件映射那样持有 inode 与编好的 `WebAssembly.Module`），新线程与子进程从内核拿，与文件
  之后怎样变无关，也省掉重读与重编。

### fork 与 setjmp 跨模块：两条路

| | (i) 侧模块过 Asyncify | (ii) 侧模块不过 Asyncify（推荐默认） |
| --- | --- | --- |
| 怎么做 | 主程序 `asyncify-export-globals`，侧模块 `asyncify-import-globals`，共用 `__asyncify_state`/`__asyncify_data`；侧模块的每个导入都可能展开（或只列主程序里会展开的导出） | 侧模块每个可从外面进入的函数（导出与表项）包一层，进出时加减 `h5box.side_depth`（每线程一个可变全局）；侧模块里的 setjmp 用 `-mexception-handling -mllvm -wasm-enable-sjlj`（同 libvpx） |
| fork 穿过侧模块的帧 | 能（实测：回调里 fork，子进程返回 7） | `side_depth > 0` 时 fork 得到 `ENOSYS`（实测）；主程序里的 setjmp 同样拒绝（写了，没有单测） |
| 侧模块里的 setjmp/longjmp | 用运行时的 setjmp（实测通过） | WebAssembly 异常（实测通过）；只能在本库内跳 |
| 体积 | SQLite 侧模块 1.12 MB → 1.90 MB（+70%） | 几乎不变（每个入口两条全局读写） |
| 速度 | 见第 3 条（SQLite：比 (ii) 慢 68–76%） | 与 Asyncify 无关；位置无关代码本身比编进主程序慢 4–13%（第 3 条） |
| 与 execve 的 JS 异常 | 无冲突（没有 catch_all） | sjlj 的降级只有 `catch $__c_longjmp`，不接 JS 异常（反汇编核对） |
| 不能做的 | 侧模块里有 C++ 异常（Binaryen 的 Asyncify 不支持从 catch 里展开） | 侧模块帧在栈上时的 fork（例如 numpy 的回调里 `subprocess`）；跨库的 longjmp |

扩展模块里真去 fork 的极少（`subprocess` 是从 Python 代码里调，那时栈上没有扩展的帧）；setjmp 主要是 libjpeg、libpng 自己的
错误处理（在库内跳）。所以默认 (ii)，个别需要的包按包改成 (i)。

### 工具链要改的

| 地方 | 改什么 | 为什么（证据） |
| --- | --- | --- |
| `wali-cc` | 加 `-shared` 模式：`-nostdlib -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--shared-memory -Wl,--max-memory=4294967296`，导出 `__wasm_call_ctors`、`__wasm_init_tls`、`__tls_size`、`__tls_align`、`__tls_base`，链入 compiler-rt，`-Bsymbolic`；`-fPIC` 时 `-fvisibility=default` | 现在的 `wali-cc -shared`：`--export-table`、`--export-memory` 与 `-shared` 不相容、找不到 `crt1-reactor.o`；其余见第 1 条 |
| wali-musl | 用 `-fvisibility=default` 编；定义 `__wali_printscan_enable_long_double`；dlopen 那组换成 `h5dl.c`；`pthread_cancel.o` 要的汇编标签与 `__init_tls.c` 里走不到的 `SYS_mmap2` 去掉或给桩（原型 `c/libc-gaps.c`） | 镜像的 libc 全是隐藏符号；默认可见性后静态程序的代码逐字节不变（去掉名字段后 `cmp` 相同）；不定义那个宏时 `%Lg`、`strtold` 一调就 abort，numpy 一 import 就撞上（第 8 条） |
| `prepare-wasm.mjs` | 主程序（导出 `__h5box_dl_registry` 的）用 `asyncify-export-globals`；侧模块（有 `dylink.0` 的）先把库自己的弱定义就地绑定，再加帧计数或 `asyncify-import-globals`；保留 `dylink.0` | Binaryen 读写 `dylink.0`（`wasm-binary.cpp` 的 `readDylink0`/`writeDylinkSection`）；弱定义见第 1 条 |
| libc++ | 再编一份位置无关的 libc++ 与 libc++abi（26 秒），或做成 `libc++.so` | 镜像的 `libc++.a` 不是 PIC：`relocation R_WASM_MEMORY_ADDR_SLEB cannot be used against symbol .L.str; recompile with -fPIC` |
| Rust | 侧模块用的目标定义（`rust/side-target.py`）、PIC 的 `unwind.c`、空的 `libc.a` | 内置目标的 cdylib 是独立的 reactor 模块，不是侧模块 |

## 各问题的结论与证据

### 1. 工具链

结论：现在的 clang/wasm-ld 与 wali-musl 能出侧模块，也能出给侧模块用的主程序，不必改编译器；要的参数与要避开的坑如下（调研时在
`build.sh` 的探测里，工作站上 `h5box-toolchain:w10`；w12 起这些探测整理成 `tools/toolchain/check-dl.py`，见“第 1 步”）。

- **链接侧模块**：驱动对 `-shared` 默认链 `crt1-reactor.o`、`--entry _initialize`（`clang -###` 的输出），要 `-nostdlib -Wl,--no-entry`。
  不加 `--unresolved-symbols=import-dynamic` 时，`-shared` 下未定义符号仍是错误（`undefined symbol: main_func`、`printf`……）。
  `--experimental-pic` 不需要（加不加都能链）。
- **可见性**：驱动给 cc1 的参数里有 `-fvisibility=hidden`（`probe/driver-shared.txt`）。不加 `-fvisibility=default` 编出的
  `libbasic-hidden.so` 只导出 2 个函数、`lib_add` 都没有。主程序同理：镜像的 libc 全是隐藏符号，`--export-dynamic` 的 dltest 只导出了
  4 个函数、2 个全局变量（批次 1）；换成默认可见性重编的 wali-musl（同一提交与补丁；对照编的一份与镜像的 `libc.a` 逐字节相同）整份
  链入后导出 1627 个函数、37 个全局变量。
- **构造函数**：不导出 `__wasm_call_ctors` 时装载器调不到它；`-Wl,--export-if-defined=__wasm_call_ctors` 后才跑。调研时记的是
  “wasm-ld 把它生成成空函数、构造函数整个被丢掉”（批次 3 的 `libbasic.so` 反汇编）；w12 上重测（LLVM 23.1.4，`check-dl.py` 的
  `noctors.so`）：不导出时 `__wasm_call_ctors` 仍在、仍调构造函数，只是没有导出。注意 `-O2` 会把只改全局变量的构造函数
  算进初值，测试的构造函数要调外部函数才测得出来。
- **线程局部变量**：侧模块自己的 TLS 可以，但 wasm-ld 只在 `__wasm_init_memory` 里给**第一个实例**设 `__tls_base`（指向数据区里的一块），
  别的实例是 0；要导出 `__wasm_init_tls`、`__tls_size`、`__tls_align`、`__tls_base`，由装载器给每个线程开块。**别的模块定义的 TLS 变量
  不能用**：`relocation R_WASM_MEMORY_ADDR_TLS_SLEB cannot be used against an undefined symbol 'main_tls'`（链接时就失败）。CPython 的
  公开 C API 不经 TLS 变量（`PyThreadState_Get()` 是函数），不受影响。导出的 TLS 符号在 `dylink.0` 的 export-info 里标 `WASM_SYM_TLS`（0x100）。
- **弱符号**：没人定义的弱函数、弱数据得到 0；主程序定义的弱引用照常解析（实测）。`dylink.0` 的 import-info 以 `env.<名字>` 记弱符号，
  不管它实际是函数导入还是 `GOT.*` 导入。
- **函数指针相等**：`GOT.func.printf`、`GOT.func.main_func` 与主程序里 `&printf`、`&main_func` 相等；`dlsym` 得到的与库里取的地址相等（实测）。
- **数据符号的地址**：`GOT.mem.main_counter` 与主程序的 `&main_counter` 相等；数据里存的地址（指向自己的字符串、导入的数据）经
  `__wasm_apply_data_relocs` 正确（实测）。
- **`-Bsymbolic` 与弱定义**：不加 `-Bsymbolic` 时，默认可见性的符号可被别的模块顶替（同 ELF），库对自己符号的引用也走 GOT；加了以后
  就地绑定（`libbasic-bsymbolic.so` 的 GOT 导入只剩主程序的）。但**弱定义**（C++ 的内联函数、libc++abi 的 `operator new`）加不加都既导入又
  导出：`lld/wasm/Writer.cpp`（23.1.4）写明“When a symbol is weakly defined in a shared library we need to allow it to be overridden by
  another module so need to both import and export the symbol”。装载器若找不到别的定义，就得把导入接回库自己的导出，而导入要在实例化之前
  给出——只能用 JS 转一手（每次调用都过 JS）。原型改在预处理时做：`prepare.mjs` 的 `bindOwnWeak` 把对这些导入的调用改指库里自己的定义、
  删掉导入（`libcxx.so` 原来解析不到 `…__init_copy_ctor_external…, _Znwj`，改后装上、静态构造与析构都跑）。代价是这些符号不能被别的模块
  顶替（ELF 上第一个定义胜出）；Python 扩展不需要。侧模块一律 `-Bsymbolic` 加这一步。
- **`long double` 等编译器运行库函数**：主程序不导出 compiler-rt（`libld.so`：`undefined symbol: __extenddftf2, __divtf3, __multf3,
  __addtf3, __subtf3`）。把镜像里的 `libclang_rt.builtins.a`（wasi-sdk 34 的，不是 PIC）链进侧模块可以（这些函数不引用数据），`long double`、
  `__int128` 结果正确（`libld-rt.so`，加 48 KB）。
- **共享内存与原子指令**：侧模块必须带 `-pthread` 编（atomics、bulk-memory）：不带时 `'atomics' feature must be used in order to use
  shared memory`；带了以后侧模块里的 `atomic_fetch_add` 与经主程序的 `pthread_mutex_*` 都正常（实测）。侧模块的内存导入声明的最大值要不小于主程序
  内存可能的最大值（取 4 GiB）。
- **PIE 主程序**：没走通（`wali-cc -pie` 撞上 `--export-table`），也不需要：非 PIE 的主程序可以。
- **C++**：镜像的 `libc++.a` 不是 PIC，链不进侧模块（见上表）。另编了位置无关的 libc++/libc++abi（`build-cxx.sh`，两套运行库共 26 秒；
  `LIBCXX_ENABLE_STATIC_ABI_LIBRARY` 已把 libc++abi 并进 `libc++.a`，再同链 `libc++abi.a` 会重复定义 `__cxa_bad_cast`）。实测两种用法都通：
  静态链进库（`libcxx.so`，`std::map`/`vector`/`string`、静态对象的构造与析构）；做成 `libc++.so`（整份 1.54 MB）由库经 `DT_NEEDED` 带上
  （`libcxx-dyn.so`，17 KB）。C++ 异常见第 10 条。

### 2. 最小装载器

原型：`dylink.ts`（解析 `dylink.0`，逐处查边界）、`loader.ts`（装载、线程、fork）、`worker.ts`（装进现有的进程 Worker，不改产品文件）、
`c/h5dl.c`（libc 一侧，w12 起是镜像的 `h5box_dl.c`）。`run.ts` 在 Node 里起 box 跑 `c/dltest.c` 的各子命令，每条 `ok`/`FAIL` 由程序自己判断。实测通过：
构造函数只跑一次、bss 由构造函数设、`lib_add`、经 `dlsym` 读写数据、三种数据重定位、`GOT.mem`/`GOT.func` 的地址相等、弱符号、
TLS 初值与写、原子操作、库里的 `printf`、`dlopen(NULL)`、`RTLD_LOCAL` 的库不进 `RTLD_DEFAULT`、再次 dlopen 同一句柄且不重跑构造函数、
缺符号与缺文件的 `dlerror`、`DT_NEEDED`（`libuse.so` 经 `$ORIGIN` 带出 `libdep.so`，只装一次）、`RTLD_GLOBAL`、跨库的 `GOT.func`。
装 1.1 MB 的 SQLite 侧模块 9–12 ms（工作站，Node，含读文件与编译）。

接口草案见“设计”的“C 一侧”。

### 3. fork 与 setjmp 跨模块

- **Binaryen 132 给动态链接用的参数**（`src/passes/Asyncify.cpp`，版本 132 的源码）：`asyncify-import-globals`（旧名 `asyncify-relocatable`，
  两者都认）让 `__asyncify_state`、`__asyncify_data` 成为 `env` 的导入；`asyncify-export-globals` 把它们导出。源码开头的注释写的是
  `import-globals`/`export-globals`（没有前缀），代码里认的是带 `asyncify-` 前缀的，以代码为准。两者不能同用。侧模块还会有自己的
  `asyncify_start_unwind` 等导出（装载器不用）。
- **(i) 的小例子**：`libsj-async.so`（`prepare.mjs side-async`）：`sj_call(cb_fork)` 回调里 fork，子进程退出码 7 经父进程的
  `waitpid` 拿到；库自己调 `fork()` 也得到子进程号；库里 10 层递归后 longjmp 回 setjmp，得 4210（`ok` 全过）。
- **(ii) 的小例子**：`libsj-eh.so`（`prepare.mjs side-plain`，sjlj 用 `tools/toolchain/ffmpeg/sjlj.c` 的同一套）：同一个回调里 fork 得到
  `-38`（`ENOSYS`），库自己 fork 得到 “Function not implemented”；库里的 longjmp 照样 4210。
- **代价**（SQLite 侧模块 `libsqlbench.so`：链接 1,206,671 字节）：

| 同一份 `sqlbench(20000)` | 预处理后体积（字节） | 一次的耗时（5 次里最好的，ms） | dlopen（ms） |
| --- | --- | --- | --- |
| 编进主程序（`benchmain.wasm`，不过 Asyncify） | 1,160,077（整个程序） | 31.6 / 31.0 | — |
| 侧模块，(ii)：帧计数 | 1,116,369 | 33.0 / 35.2 | 9.4 |
| 侧模块，(i)：Asyncify，每个导入都可能展开 | 1,901,873（+70%） | 58.2 / 59.1 | 10.9 |
| 侧模块，(i)：Asyncify，只列主程序里会展开的导出（约 340 个） | 1,878,683（+68%） | 56.9 / 59.6 | 11.8 |

两个数是第五、第六批各一遍（工作站，Node 22.23，`run.ts --bench`）。(ii) 比编进主程序慢 4–13%（位置无关代码：地址经
`__memory_base`、对 libc 的调用经导入），(i) 比 (ii) 再慢 68–76%（比编进主程序慢 84–91%）。只列会展开的导出几乎不省：SQLite 的大部分
函数经函数指针调用，间接调用本来就都要插桩。Python 层面：`regex` 模块的同一段匹配 45.4 ms（(ii)）对 61.0 ms（(i)），+34%（第 7 条）。

- **与 execve 的 JS 异常**：两条路都不冲突。(i) 没有异常指令；(ii) 的 sjlj 只有 `catch $__c_longjmp`（`probe/libsj-eh.txt`），JS 异常
  （`ExecUnwind`、`LongjmpUnwind`）直接穿过，帧计数在 longjmp 回到主程序的 setjmp 时清零（那时一定是 0，因为计数非 0 时 setjmp 被拒）。

### 4. 线程

设计见上。小程序 `dltest threads`：线程 B 先在条件变量上等、线程 S 在一个不做系统调用的循环里自旋等一个原子变量，然后线程 A
dlopen 并把 `lib_square` 的指针交给它们；B 得 49、S 得 81、A 得 9、主线程（一直在 `pthread_join` 里）得 25；之后新建的线程 D
读到库里 TLS 的初值 7、写 99，主线程的仍是 11。plain 与 Asyncify 两种侧模块都过。S 那一项证明了“戳信号字”：S 不进内核，
只能在循环头追上。

### 5. fork 之后

`dltest fork`：父进程装库、把库里的 `lib_data` 改成 1234、库里的 TLS 改成 55，fork；子进程读到 1234 与 55，`lib_add(1,2)` 得 1237，
改成 7 后读回 7，构造函数计数仍是 1（没重跑），还能再 dlopen 别的库（`libuse.so`）；父进程的仍是 1234。做法见“设计”的 fork 一段。
`dltest exec`：装库后 execve `/bin/echo` 照常。检查点不涉及进程，只有“文件被换掉”这一点有牵连（同上）。

### 6. 上限与记账

- 库的数据经 `mmap` 要来，与别的匿名映射一样计入 `Mm.usedBytes`，受 RLIMIT_AS/DATA、box 与命令的内存上限约束（检查都在 `Mm.limit`
  这一个入口）；超了 dlopen 失败、`dlerror` 写明 `no memory for its data (… errno 12)`，进程不受影响。TLS 块每线程每库一页（原型），
  同样经 `mmap`。实测（`dltest vm`，SQLite 侧模块的 `memorySize` 是 57,784 字节）：dlopen 前 VmSize/VmRSS 1300 kB，之后 1360 kB
  （正好按页取整的那段数据）；把命令的内存上限设成“dlopen 之前的用量加 16 KiB”，dlopen 失败、`dlerror` 是
  `no memory for its data (57784 bytes, errno 12)`，程序照常往下走。
- **不计入的**：编好的 `WebAssembly.Module`（引擎的代码空间）与 JS 一侧的登记，同主程序的模块一样不计。
- **dlclose 不卸载**：musl 自己的 `dlclose` 也不卸载；WebAssembly 里实例的函数仍在别的线程的表里、可能还在栈上，卸载要所有线程配合，
  得不偿失。只减引用计数，`RTLD_NODELETE` 等于默认行为。

### 7. CPython

改动（`python/build-python-dl.sh`，相对 `tools/toolchain/build-python.sh`）：

- `ac_cv_func_dlopen=yes`、`ac_cv_lib_dl_dlopen=yes`：`DYNLOADFILE=dynload_shlib.o`，`import` 能装 `.so`。
- `LINKFORSHARED=-Wl,--export-dynamic -Wl,--growable-table -Wl,--whole-archive <默认可见性的 libc> -Wl,--no-whole-archive`（w12 起就是
  `LINKFORSHARED=-rdynamic`）。CPython 的 `PyAPI_FUNC` 本来就是 `visibility("default")`，所以它自己不用改。
- `CC=wali-cc-dl`（调研时的外挂包装，w12 起是 `wali-cc` 自己；`LDSHARED='$(CC) -shared'`、`CCSHARED=-fPIC` 是 configure 对 Linux 的默认）。标准库的 88 个模块仍静态编入
  （configure 对 `wasm32` 一律 `MODULE_BUILDTYPE=static`），启动不多装任何 `.so`。
- **后缀与平台**：`EXT_SUFFIX=.cpython-314.so`、`sysconfig.get_platform()` 是 `linux-wasm32`、`SIZEOF_VOID_P` 4、`SIZEOF_LONG` 8
  （configure 的 `Misc/platform_triplet.c` 对 wasm32 Linux 给不出三元组，所以 SOABI 没有平台部分）。没有平台部分的 SOABI 不安全：
  同一台机器上不同 ABI 的扩展会互相顶替。建议给 configure 补一个三元组（例如 `wasm32-linux-muslwali`，`EXT_SUFFIX` 成
  `.cpython-314-wasm32-linux-muslwali.so`），wheel 的平台标签也要单独一个（见“要拍板的事”）。
- **给交叉编译用的 sysconfig**：构建产出 `python3-dev.tar.gz`（头文件、`config-3.14`、`_sysconfigdata_*.py`）。编扩展时在构建机上用
  同版本的原生 Python 加 `_PYTHON_SYSCONFIGDATA_NAME`/`PYTHONPATH` 指向目标的 sysconfig，再给它一个 `include/` 换成目标头文件的前缀副本
  （crossenv 的做法；`python/build-numpy.sh` 的 `target-python.sh`）：`EXT_SUFFIX`、`get_platform()`、头文件都是目标的。

- **调用跳板**（`python/trampoline.py`）：`regex` 的 `pattern_groupindex(PyObject *self)` 只有一个参数，却登记成 getter（两个参数）；
  x86 上无害，这里 `call_indirect` 比对签名失败，进程以 `null function or function signature mismatch` 结束（陷在 `getset_get`，用没去名字的
  `python3.wasm` 查到的）。CPython 对这类强转在 Emscripten 上有调用跳板（`Include/internal/pycore_emscripten_trampoline.h`，只在
  `__EMSCRIPTEN__ && PY_CALL_TRAMPOLINE` 时启用，盖住 `PyCFunction` 调用与 getter、setter）。原型改写了这个头文件的另一支：表下标在
  `__h5box_dl_side_start`（装载器设的“库的第一个表格”）之后的函数经运行时的导入 `h5box.call_side` 从 JS 调（JS 调用时少的参数补 0、多的丢掉），
  解释器自己的函数照旧直接调。改后 `regex` 全部用例通过。代价：调用库函数时多一次 JS 往返；栈上有 JS 帧，所以只适用于 (ii) 的库。

| | 静态（现在的） | 带动态装载 |
| --- | --- | --- |
| `python3.wasm` 链接产物 | 12,608,236 | 13,278,210（+5.3%：整份 libc 与导出） |
| 预处理后 | 18,938,831 | 19,697,785（+4.0%；1,595 个导出会展开，记在 `.unwind`） |
| `python3 -c pass`（同一个 box 里 3 轮各 3 次的最好，模块已编译） | 23.2 ms | 30.3–31.2 ms |
| fib(25) / json / re / sort 200k | 16.7 / 64.2 / 48.7 / 9.7 ms | 17.2 / 64.8–66.2 / 48.1–49.0 / 9.7–9.8 ms |

（工作站 Node，`run-python.ts --bench`；两份解释器同一镜像、同一源码目录编，只差动态装载的改动。）解释器本身的速度没变；启动多 4–8 ms（几批之间），
是更大的模块实例化与导出（没细分）。第十批把 libc 换成打开 long double 的那份后：13,282,038 / 19,700,697 字节（+3.7 KB），
`-c pass` 28.7 ms，其余在误差内（几批之间 `-c pass` 有 ±3 ms 的出入）。

扩展模块（`python/build-ext.sh`，`wali-cc -shared` 直接从源码编）：CPython 的 `xxlimited`（5 KB）、`regex` 2026.11.19（`_regex.c` 与
`_regex_unicode.c`，772 KB，预处理后 754 KB）、`markupsafe` 3.0.4 的 `_speedups`（5 KB），在 box 里（Node）：

- `import xxlimited`、`xxlimited.foo(2, 3)`、建 `Xxo` 对象；`regex` 的 Unicode 属性、命名组替换；`markupsafe.escape` 走 C 实现（`_speedups.__file__`）。
- 一个线程里 `import regex`，主线程和之后新建的 4 个线程都能用它；`regex` 编好的模式在 fork 的子进程里照用（子进程重放了库），`subprocess` 照常。
- 以上 plain（(ii)）与 Asyncify（(i)）两种预处理都过。

### 8. numpy

结论：**numpy 2.5.5 能从 sdist 交叉编成侧模块，在 box 里 import 并算对**，plain（(ii)）与 Asyncify（(i)）两种都过。配置是不带 BLAS（用自带的
lapack_lite）、不做 SIMD 分派；原型里有两处不能直接上线的改动：C++ 的 throw 改成 abort，libc 打开 long double 的格式化。配方是
`python/build-numpy.sh`，第五到第十批一步步走通，撞到的：

- **构建工具离线装**：构建机的 Python（镜像里编的那份）没有 `ssl`，pip 连不上 PyPI；numpy 的构建依赖（meson、meson-python、Cython、
  pyproject-metadata、packaging，版本见文末）先下载 wheel，`pip install --no-index --find-links`，装进构建机 Python 的**一份拷贝**
  （装进原件，解释器自己的 `make install` 就不再装 pip——第六批踩到）。
- **meson 在“目标解释器”里跑**：`target-python.sh` 是构建机 Python 加目标的 sysconfig 与头文件（第 7 条）。meson 本身、`PATH` 上的
  `python3` 都用它，因为 Cython 的检查与 `py.extension_module` 照 meson 所在的 Python 取头文件与 `SIZEOF_*`；包装要保留调用方的
  `PYTHONPATH`（numpy 的代码生成器靠它找 `code_generators`）。
- **用 numpy 自带的 meson**（`vendored-meson`）：SIMD 分派用到它的 `features` 模块，PyPI 上的 meson 没有。
- **交叉文件与选项**：`cpu_family = 'wasm32'`、`longdouble_format = 'IEEE_QUAD_LE'`（wasm32 的 `long double` 是 128 位 IEEE 四精度；
  交叉编译时 meson 不能跑程序去探测）、`needs_exe_wrapper = true`；`-Dblas=none -Dlapack=none -Dallow-noblas=true`、
  `-Dcpu-baseline=none -Dcpu-dispatch=none`，关掉 highway、svml、intel-sort。C++ 部分链入位置无关的 libc++。
- **C++ 异常**：numpy 有两处要：`unique.cpp`（`np.unique` 的哈希路径）与 numpy.fft（只有头文件的 pocketfft 有 19 处 throw，包装里的
  try/catch 把它们转成 Python 异常）。原型的 `numpy-noexcept.py` 把 throw 改成 abort、去掉 try/catch：出错的输入（比如长度 0 的 FFT，
  Python 一层先挡了）会让进程中止而不是抛异常。上线要么做成正经补丁（返回错误码），要么等第 5 步的 C++ 异常。
- **libc 的 long double**：第一次 import 时进程中止，输出 “Support for formatting long double values is currently disabled”：wali-musl
  不定义 `__wali_printscan_enable_long_double` 时，`printf`/`scanf` 的 `L` 与 `strtold` 一调就 abort（`include/private/printscan.h`；
  提示说“去掉这个定义”，其实要的是加上），镜像的 libc 就是这样编的。原型的 libc 加上它（当时 `build-libc.sh` 的 `libc-ld.a`；w12 起镜像的 libc 就带）：`libc.a`
  大 3.4 KB，`python3.wasm` 大 3.7 KB，原型其余用例照过（`run.ts` 只有两条按设计失败的）。

产物（numpy 的 meson setup 加 331 步 ninja，工作站 16 线程 21 秒；预处理是 `run-python.ts` 做的，单线程）：

| | 链接产物（字节） | 预处理后，(ii) | 预处理后，(i) |
| --- | --- | --- | --- |
| 19 个 `.so` 合计 | 9,421,624 | 8,234,638 | 11,859,857（比 (ii) 大 44%） |
| 其中 `_core/_multiarray_umath` | 4,479,989 | 3,821,770 | 5,449,456 |
| `linalg/_umath_linalg`（含 lapack_lite 的 C 代码） | 1,543,347 | 1,449,790 | 1,837,445 |
| `random` 的 9 个 | 2,434,741 | 2,097,386 | 3,520,653 |
| 预处理耗时合计 | — | 51 秒 | 120 秒 |

其余是 `fft` 0.47 MB、`lapack_lite` 0.29 MB 与 6 个测试用的小模块。连同 407 个 `.py`（带 `.pyc`），装好的 numpy 目录 34 MB。

在 box 里（Node）：`run-python.ts` 的 numpy 用例——`arange`/`reshape`/`sum`/`mean`、矩阵乘、`sort`、`linspace`、`random.default_rng`、
`linalg.inv`、`fft.fft`——结果都对；本机另跑了 `np.longdouble(1)/3` 的 repr（34 位有效数字）、`finfo(longdouble).eps`（1.93e-34，四精度）、
`np.unique`（含 `StringDType`，走改过的哈希路径）、`rfft`、`svd`、`einsum`，都对。

import 的时间（本机 4 核，Node 22.23，在 box 里由 Python 起子进程计时）：`python3 -c pass` 62–72 ms；`python3 -c "import numpy"` 同一个
box 里第一次 1,609 ms，之后 320 ms（第一次多的是读 8 MB 的库与引擎第一次编用到的函数，没细分）。`-X importtime`：170 个模块；
`_multiarray_umath`（dlopen 加初始化）36 ms、`_umath_linalg` 11 ms，其余是 Python 代码。

### 9. Rust 扩展

- 内置目标 `wasm32-wali-linux-musl`（nightly 2026-11-17）的目标定义里已是 `"dynamic-linking": true, "only-cdylib": true`，但
  `"relocation-model": "static"`，链接参数是程序的（`--export-memory --stack-first -z stack-size=… --max-memory=1073741824`、`crt1-reactor.o`）：
  `cdylib` 是一个独立的 reactor 模块，而且 self-contained 目录里没有 `crt1-reactor.o`，链接失败。直接加 `-C relocation-model=pic -C link-arg=-shared`
  撞上 `--export-table`、`--export-memory` 与 `-shared` 不相容。
- **能出侧模块的做法**（当时 `rust/probe.sh` 的第 4 步；w12 起是 Rust 镜像的目标 `wasm32-wali-linux-musl-side`，`tools/toolchain/rust/side-target.py`）：从内置定义导出一份 JSON，改 `relocation-model: pic`、换掉
  `pre-link-args`（`-shared --no-entry --unresolved-symbols=import-dynamic --shared-memory --max-memory=4294967296` 加上第 1 条的几个导出）、
  去掉 `pre-link-objects-fallback`；`-L` 一个空的 `libc.a`（libc 用主程序的）和 PIC 编的 `unwind.c`。用到的 nightly 开关：`-Zbuild-std`
  （本来就用）、`-Zjson-target-spec`。std 在 RUSTFLAGS 下随之编成 PIC。
- **小探测**（`rust/probe/src/lib.rs`）：`rs_add`、静态变量、`Vec` 分配（经主程序的 `malloc`）、`thread_local!`、`format!`、`println!` 在 box 里
  全过（`dltest rust`）。产物 1.31 MB（std 在里面），预处理后 0.96 MB。std 直接调 `wali.__cl_get_argc` 等，装载器把这些导入接到运行时自己的实现。
- **还要做的**（没有试）：PyO3/maturin 交叉编译要 `PYO3_CROSS_LIB_DIR` 指向目标的 sysconfig、`maturin build --target <json>`；panic 只能
  abort（PyO3 把 panic 变成 Python 异常靠 `catch_unwind`，abort 时进程直接结束）；cryptography 另要 OpenSSL（PIC，静态进扩展）。

### 10. C++ 异常

几条路（matplotlib、pandas 的部分 Cython C++ 代码、pybind11 写的扩展都要）：

1. **WebAssembly 异常（推荐）**：`-fwasm-exceptions` 编，libunwind 用 LLVM 的 `Unwind-wasm.c`，libc++abi 打开异常。实测：同一份 LLVM 23.1.4
   源码按镜像的配置加 `LIBCXX_ENABLE_EXCEPTIONS`、`LIBCXXABI_ENABLE_EXCEPTIONS`、`LIBCXXABI_USE_LLVM_UNWINDER`、`LIBUNWIND_HIDE_SYMBOLS`
   编得出（不加最后一个时 `Unwind-wasm.c` 用 `__declspec`、编不过：wasm 既不是 ELF 也不是 Mach-O）；`c/cxxexc.cpp` 在 box 里：类型匹配的
   catch、`catch (...)` 后 rethrow、异常穿过有析构函数的帧，全过（Node）。
2. **Emscripten 那样的 JS 异常**（`invoke_*` 包装经 JS 抛接）：要 LLVM 的 Emscripten 降级与一套 JS 运行时，且 Asyncify 展开不过 JS 帧。不推荐。
3. **不要异常**（现状）：`-fno-exceptions`，会 throw 的代码编不过。

与 execve、longjmp 的 JS 异常的冲突（反汇编 `probe/cxxeh.txt`、实测）：C++ 的 `catch (T)` 与 `catch (...)` 都降成 `catch $__cpp_exception`，
**不接** JS 异常；但带析构函数的帧的清理块是 `catch_all` + `rethrow`，**接**。所以 `cxxexc exec` 在 execve 时先打印了两个析构函数的输出，
然后才是新程序的 `exec done`：exec 时旧映像里的析构函数会跑（Linux 不会）。一般无害，但析构函数可能写文件、`std::thread` 的析构
在线程还可 join 时调 `std::terminate`。与 Asyncify：Binaryen 不支持从 catch 块里展开，C++ 异常的代码最好不过 Asyncify（即走 (ii)）。

一个可能的解法：`probes/catch-all.mjs`（Node）与 `probes/catch-all-browsers.mjs`（Playwright 1.63 的镜像）显示，JS 抛出的普通对象、
`Error`、JS 造的 `WebAssembly.Exception` 都被 `catch_all` 接住，而**陷阱的 `RuntimeError` 被 JS 接住、再抛出后仍穿过 `catch_all`**——
Node 22.23、Chromium 153、Firefox 155、WebKit 26.6 四者结果相同。所以 execve 与 longjmp 改用“一个陷阱造出来的错误对象”展开（原因记在
运行时自己的变量里），就不会触发 C++ 的清理块与 Rust 的展开。但按 JS-API 规范，被 JS 再抛出的值是普通 JS 值、似乎应当能被接住，
这一致的行为可能是实现上的巧合，要在第 5 步写成测试守着。另一条与引擎无关的路是 execve 不展开：新映像在新 Worker 里起，旧 Worker
停在系统调用里由内核结束（进程号不变），代价是每次 exec 换一个 Worker（池子能接住）；longjmp 仍要展开，只能靠前一条。

### 11. 安全与健壮

`dltest errors` 对下面每个文件 dlopen，全部被拒、`dlerror` 有说明，进程照常往下跑（实测）：

| 文件 | dlerror |
| --- | --- |
| 不存在 | `cannot open shared object file (errno 2)` |
| 文本文件 | `not a WebAssembly module` |
| 普通程序（无 `dylink.0`） | `not a shared library (no dylink.0 section)` |
| 截短到 1000 字节 | `invalid module: section out of bounds` |
| `dylink.0` 要 2 GiB 内存 | `asks for 2147483648 bytes of memory` |
| 代码段里每 3 个字节翻一个、共 22 个 | `invalid module: WebAssembly.Module(): expected 14 bytes, fell off end @+2412`（引擎的校验） |
| 没过 Asyncify、却调 setjmp 的库 | `uses setjmp() but did not go through Asyncify` |
| 导入没人定义的符号 | `undefined symbol: does_not_exist_anywhere` |
| 导入的签名与主程序的导出不同 | `WebAssembly.Instance(): Import #2 module="env" function="main_func": imported function does not match the expected type` |
| C++ 库没带 libc++ | `undefined symbol: …basic_string…, _Znwj …`（列前 5 个） |

装载路径上的边界：

- 只信 `WebAssembly.Module` 的校验：模块字节由引擎完整校验，装载器自己读的只有 `dylink.0` 与段头（`dylink.ts` 每个长度、LEB 都查边界，
  `memorySize` ≤ 1 GiB、`tableSize` ≤ 2^20、对齐 ≤ 2^16）；文件 ≤ 256 MiB；路径 < 256 字节；依赖 ≤ 15、嵌套 ≤ 16 层；库 ≤ 63 个、线程 ≤ 64 个。
- 资源：每个库的内存从 `mmap` 来（受上限），表的增长有 `tableSize` 的上限；编译在调 dlopen 的线程里同步做（大库会卡住这个线程，
  但不卡内核）。产品里编译结果按 inode 缓存在内核，同一个库只编一次。
- 侧模块与主程序同在一个沙箱（同一块线性内存）里，库能读写进程的一切，这与 Linux 一样，不是新的越界：边界仍是 WebAssembly 与内核。
  登记表在进程内存里，程序写坏它只会让自己的 dlopen 失败或进程结束（运行时读它时查范围）。
- 侧模块直接导入 `wali.*`：交给运行时自己的实现，与主程序的同一套检查。

### 12. 退路：把常用扩展静态编进更大的解释器

实测一个（第十批）：同一个带动态装载的解释器，经 `Modules/Setup.local` 再把 `regex` 的 C 部分静态编进去（`build-python-dl.sh` 的
`H5DL_SETUP_LOCAL`），与把它当侧模块装比：

| | 链接产物（字节） | 预处理后（字节） | `python3 -c pass` | `regex` 的同一段匹配 |
| --- | --- | --- | --- | --- |
| 带动态装载的解释器 | 13,282,038 | 19,700,697 | 28.7 ms | — |
| 同上，静态编入 `regex` | 14,011,952（+729,914） | 20,554,750（+854,053，+4.3%） | 31.3 ms | 63.3 ms |
| `regex` 作侧模块，(ii) | 766,794 | 750,747 | — | 44.4 ms |
| `regex` 作侧模块，(i) | 766,794 | 904,920 | — | 60.5 ms |

（工作站 Node，`run-python.ts --bench`，同一个 box 里轮流 3 轮取最好；`-c pass` 几批之间有 ±3 ms 的出入。）

- **不更快，反而慢**：编进主程序的代码跟着主程序过 Asyncify（预处理报告的“能展开的函数”从 17,245 个变成 17,453 个），慢得和 (i) 的
  侧模块差不多，比 (ii) 的侧模块慢 43%（是不是全因 Asyncify 没细分）。体积也多：预处理后 +854 KB，比侧模块本身还大，每个 Python 进程都带着，不 import 也一样。
- **能做到的**：单文件的 C 扩展可以（原型里 `import _regex` 是 built-in，`regex` 的用例照过）。但 makesetup 只认 `Modules/` 下的相对路径
  （绝对路径会被拼进目标文件名，第九批踩到）；子模块（`regex._regex`）不能直接做内建模块，原型是在 `sys.modules` 里挂上的，真用要改包。
- **numpy 没有静态编**：它用 meson，没有 Setup 那样的入口，要另写胶水。按 `regex` 的比例估（没实测）：解释器预处理后从 19.7 MB 涨到
  约 30 MB，numpy 的代码也要过 Asyncify。
- 其余代价：包的版本随解释器固定，升级要重编解释器；`pip install` 别的带 C 的包仍然不行。所以退路只适合极少几个人人都要的纯 C 小包，
  代替不了动态装载。

## 分步计划

估量按“一个人/一个子代理的工作日”，含测试与文档；每步都能单独合入、单独验收，前一步不依赖后一步。

| 步 | 改哪些文件 | 怎样验收 | 估量 |
| --- | --- | --- | --- |
| 1 工具链（已做，见下） | `tools/toolchain/Dockerfile`（wali-musl 以 `-fvisibility=default`、`-D__wali_printscan_enable_long_double` 编，另编一份位置无关的 libc++/libc++abi 放 `sysroot/lib/pic/`）；`patches/wali-musl-dlopen.patch`（`h5dl.c` 进 `src/ldso/`，`pthread_cancel` 与 `__init_tls` 的两处走不到的引用去掉）；`wali-cc`（`-shared` 模式、`-fPIC` 时默认可见性、侧模块链 compiler-rt、`-Bsymbolic`）；Rust 镜像加 `side-target.json`、PIC 的 `unwind.c`、空 `libc.a`；`docs/toolchain.md` 加“共享库”一节 | `build.sh` 的探测全过（`maintls` 一项按预期失败）；只改可见性时重编的 `tests/programs/musl/hello.c` 与旧镜像的去名字段后逐字节相同；`printf("%Lg")`、`strtold` 不再中止；已发布程序不必重编 | 2 天 |
| 2 运行时装载器 | `src/runtime/dl.ts`、`dylink.ts`（由原型来）；`process.ts`（`load` 后挂上、导入前后的 `in_call` 与追赶、`signal_poll`、fork 的状态、`side_depth` 拒绝、线程退出）；`wali/syscalls.ts`（四个导入）；内核记每个进程装过的库并缓存编好的模块，经 `StartMessage` 给新线程与子进程（省重读重编，文件被换掉也不受影响）；`workerpool.ts`（装过带异常标签的库的 Worker 不复用）；`tools/prepare-wasm.mjs`（主程序导出 Asyncify 状态、侧模块的两种做法） | `tests/programs/dl/`（在镜像里编、提交产物，同 `musl-hello.wasm`）与 `tests/integration/dl.test.ts` 跑原型的全部用例；浏览器步骤在 Chromium、Firefox 过，WebKit 记录；没有登记表的程序行为与开销不变（`wrap` 里只多一次判断，量 `/opt/tests/bench`） | 4–5 天 |
| 3 Python 带动态装载 | `build-python.sh`（dlopen、`LINKFORSHARED`、调用跳板 `patches/python-wali-trampoline.patch`、平台三元组补丁让 `EXT_SUFFIX` 带 `wasm32-linux-muslwali`、产出 `python3-dev.tar.gz`）；`tools/toolchain/python-cross.sh`（目标解释器的包装：sysconfig、头文件，给 setuptools、meson、maturin 用）；`tests/integration/python.test.ts` | 现有 Python 用例全过；新用例 import 提交在夹具里的 `xxlimited`、`regex`、`markupsafe`（plain 与 Asyncify 两种），线程、fork、subprocess；体积与启动时间写进本文 | 2–3 天 |
| 4 wheel 的构建与发布 | `tools/toolchain/wheels/<包>.sh`（钉版本与 sha256、从 sdist 交叉编译、侧模块预处理、打 wheel）；索引（静态的 `simple/` 目录）；镜像里 `pip.conf` 加索引地址 | 每个包在 box 里 `pip install` 后跑一小段它自己的用法（numpy 的 `np.test()` 子集等） | 纯 C 的包每个 0.5 天；numpy 2–3 天；pillow、lxml 各 1–2 天（带第三方 C 库） |
| 5 C++ 异常 | 镜像加带 WebAssembly 异常的 libc++abi、libunwind（PIC 一份）；`wali-c++` 的 `-fwasm-exceptions` 模式；execve 与 longjmp 的展开不再触发清理块（陷阱错误对象，或 exec 换 Worker，先在三种浏览器上试） | `cxxexc` 在三种浏览器里：抛接全过、exec 时不跑旧映像的析构函数；pybind11 写的小扩展 import 成功 | 3–4 天 |
| 6 Rust 扩展 | maturin/PyO3 的交叉编译配方（`side-target.json`、`PYO3_CROSS_LIB_DIR`）；panic 先 abort | pydantic-core、jiter 在 box 里 import 并跑一段验证 | 2–3 天 |

### 第 1 步：工具链（已做）

镜像 `h5box-toolchain:w12` 与 `h5box-toolchain-rust:w12`（工作站），做法写在 [toolchain.md](toolchain.md) 的“现在的镜像”“共享库”和
[toolchain-rust.md](toolchain-rust.md) 的“共享库（侧模块）”。与上表的计划不同的地方：

- `pthread_cancel` 的汇编标签没有给桩，而是把 `pthread_cancel.c` 换成 wasm32 的空文件；aio（`close()` 经 `aio_cancel()` 调它）与
  `mq_notify()` 也要它，一并换成空文件（`patches/wali-musl-whole-archive.patch`，与 dlopen 的补丁分开）。这几样普通链接本来就链不上
  （缺 `__cp_begin`），现在仍链不上（FFmpeg 的 configure 靠这一点判断没有 `pthread_cancel`）；给桩的话它们就能链进程序了。
  `__init_tls.c` 的 `SYS_mmap2` 改成 `SYS_mmap`（`src/mman/mmap.c` 的写法）。
- 登记表的头文件叫 `h5box_dl.h`、结构叫 `struct h5box_dl_registry`，布局、魔数、版本与原型相同（`loader.ts` 不用改）；
  `__h5box_dl_side_start` 也在 libc 里。`dladdr` 用 musl 原来的桩（不经导入）。
- 主程序的开关是 `wali-cc -rdynamic`（`--export-dynamic`、`--growable-table`、整份 libc）。
- 打开 long double 后，用 printf 的程序都链进 compiler-rt 的软件浮点；wasi-sdk 的 builtins 带调试信息（每个程序约 23 KB），
  镜像构建时去掉了（计划里没有）。
- Rust 的目标定义放在 rustc 的 sysroot 里（`lib/rustlib/wasm32-wali-linux-musl-side/target.json`），按名字用；这一版 rustc 要
  `-Z unstable-options` 才接受非内置的目标，镜像的环境变量带着。
- 原型 `build.sh` 的探测整理成 `tools/toolchain/check-dl.py`（只检查编出来的东西，不运行）；在 w12 上全过。
- 运行时先给四个导入一个“不支持”的实现（`src/runtime/wali/syscalls.ts`），`tests/programs/bin/musl-dl.wasm` 在
  `tests/integration/musl.test.ts` 里验证：程序能启动，`dlopen()` 得 NULL，`dlerror()` 是“libnothing.so: dynamic loading is not
  supported yet”，%Lg、`strtold` 正确。

验收：

- 只改可见性时代码逐字节相同（调研时比过）。w12 又打开了 long double、加了 dlopen 的补丁：`tests/programs/musl/hello.c` 在 w10、w12
  上各编一遍，导入导出相同，多了 17 个函数（compiler-rt 的 `__addtf3`、`__multf3` 等 14 个，libc 的 `frexpl` 等 3 个）、少了 3 个
  （中止提示、`abort`、`frexp`），`printf_core`、`pop_arg` 变大，其余函数大小相同；链接产物 49,624 → 54,866 字节，预处理后
  53,093 → 56,865。不调 dlopen 的程序没有 `h5box_dl*` 导入。
- 用 w12 编 BusyBox 1.36.1（链接产物 1,346,527 字节）、sqlite3（2,261,459）、全静态的 Python 3.14.10（12,622,284；w5 上编的是
  12,608,236），预处理后换进程序包（其余照旧），跑集成测试：集成一道 904 条过、0 条失败、跳过 2 条（与现在的程序包相同的两条：GiB 级的大文件、pip 的 wheel 夹具；工作站 `results/d1-dl-toolchain-apps-w12-70a4d82-1120-085913`）。预处理后 BusyBox 2,220,222 字节、sqlite3 3,566,447、Python 18,951,309（现在发布的是 2,243,635、3,555,670、18,938,272）。
- 原型在 w12 上重编（`build.sh`、`build-cxx.sh`、`rust/probe.sh`、Python 的三个脚本都过），原型的 `run.ts`（本机，Node）用这些产物跑：26 条过，失败的 2 条是按设计的“long double，compiler-rt 取自主程序”（主程序不导出 compiler-rt，同调研时）；`libmaintls.so` 照旧链不上，它的用例跳过。
- 已发布的程序不重编。

### 各包在哪一步之后可用

| 包 | 用到什么 | 哪一步之后 | 说明 |
| --- | --- | --- | --- |
| regex | C | 3 | 原型里已 import；一个 getter 的签名不对，要第 3 步的调用跳板 |
| markupsafe | C | 3 | 原型里已 import（`_speedups`） |
| pyyaml | C（Cython 生成）+ libyaml | 4 | libyaml 位置无关编进扩展；没试 |
| numpy | C、C++、meson；不带 BLAS 用自带的 lapack_lite | 4 | 原型里已 import 并算对（第 8 条）；要第 1 步的 long double；第 5 步之前两处 C++ 的 throw 先改 abort |
| pillow | C + libjpeg、zlib、libpng 等；libjpeg 用 setjmp | 4 | setjmp 走 (ii) 的 WebAssembly 异常；没试 |
| lxml | C（Cython 生成）+ libxml2、libxslt | 4 | 没试 |
| pandas | Cython 的 C/C++ + numpy | 4 或 5 | Cython 的 C++ 代码里 `except +` 要 C++ 异常；哪些模块用了没查 |
| matplotlib | C++（pybind11）+ freetype、qhull | 5 | pybind11 离不开异常 |
| pydantic-core、jiter | Rust（PyO3） | 6 | |
| cryptography | Rust + OpenSSL | 6 | OpenSSL 已有交叉编译的做法（`build-python.sh`） |
| scipy | C、C++、Fortran、BLAS/LAPACK | 不在计划里 | 工具链没有到 wasm32 的 Fortran 编译器；也要 BLAS |

## 要拍板的事

1. **wheel 从哪里来、放在哪里**。box 里没有编译器，`pip install numpy` 只能下载编好的 wheel。选择：(a) 我们编常用的包、发一个
   静态的索引（GitHub release 或嵌入方自己的地址），镜像的 `pip.conf` 加 `extra-index-url`；(b) 只提供配方（第 4 步的脚本），嵌入方
   自己编；(c) 只把几个包预装进镜像。建议 (a)+(b)：我们编一小组（numpy、pyyaml、regex、markupsafe、pillow），配方公开。
2. **平台标签与 `EXT_SUFFIX`**。现在是 `linux_wasm32`、`.cpython-314.so`：前者会被别的 wasm32 Linux 平台误用，后者没有平台部分。
   建议 `EXT_SUFFIX=.cpython-314-wasm32-linux-muslwali.so`，wheel 用一个独有的平台标签（例如 `linux_wasm32_wali`），pip 的平台判断
   靠打补丁的 `sysconfig.get_platform()` 给出。
3. **(i)/(ii) 的默认**：建议 (ii)（不过 Asyncify）为默认，个别包按需 (i)。
4. **libc 的默认可见性**：要重建镜像（静态程序的代码不变，只是名字段里的可见性），之后编的 Rust 镜像随之重建。
5. **execve 的展开方式**（第 5 步前定）：陷阱错误对象（依赖引擎行为，要三种浏览器都验）还是 exec 换 Worker（与引擎无关，每次 exec 多起或多取一个 Worker）。

## 风险

- **函数指针类型不符**：WebAssembly 的间接调用逐个比对签名，C 扩展里“把少一个参数的函数强转成多一个参数的指针”在 x86 上无害、在这里陷入
  （原型里 `regex` 就碰上了）。CPython 在 Emscripten 上用调用跳板挡住了最常见的几处（`PyCFunction`、getter、setter），我们照样做（第 3 步）；
  但跳板之外的地方（类型槽、库之间的回调）只能逐个包修。Pyodide 维护的补丁是可参考的线索（只看说明，不抄代码）。
- **性能**：位置无关代码经 GOT 与导入调用 libc，比静态链接慢一些（SQLite 侧模块比编进主程序慢 4–13%，第 3 条）；过 Asyncify 的再慢 68–76%。
- **每个线程每个库一份实例与 TLS**：线程多、库多（numpy 有十几个 `.so`）时内存与装载时间随之乘上去；每个新线程要重放全部库（原型里在线程起来时同步编译，
  产品里由内核下发编好的模块）。
- **跨模块的 C++**：`-Bsymbolic` 让每个库用自己的内联函数与 typeinfo 副本，跨库的 `dynamic_cast`、异常按类型捕获可能对不上（libc++ 在 wasm 上怎样比较
  type_info 没查）；每个 C++ 库带一份 libc++（约 50 KB 起）或共用 `libc++.so`。
- **浏览器**：装载器原型只在 Node（V8）里跑过（浏览器里只跑了第 10 条的 `catch_all` 探测）。Firefox、WebKit 的表增长、`WebAssembly.Module` 同步编译的大小限制（Chromium 主线程有，Worker 里没有）、
  异常与陷阱的行为都要在第 2 步的浏览器测试里核对。
- **工具链默认值随版本变**：`--unresolved-symbols=import-dynamic`、`__wasm_call_ctors` 的导出、TLS 的处理都是 LLVM 23 的现状，升级 LLVM 时要重跑
  `tools/toolchain/check-dl.py`（它的 `default` 几行记着这些默认值）。

## 没查清

- **陷阱错误对象穿过 `catch_all` 是否有规范依据**：四个引擎行为一致（第 10 条），但没找到规范里写明它的地方。
- **Asyncify 与 C++ 异常同在一个模块**：Binaryen 132 的 Asyncify 对含 `try`/`catch` 的函数能做到哪一步（只知道它不支持从 catch 块里展开），
  没有编“既 fork 又抛异常”的程序去试。
- **numpy 的测试集**：只跑了几段用法（第 8 条），没跑 numpy 自己的测试（box 里没有 pytest），也没和原生的比速度；是哪一处调用要 long double
  的格式化没查。BLAS、SIMD 分派都关着，打开它们要的工作没估。
- **libc++ 在 wasm 上比较 type_info 的方式**，因而跨库的 RTTI 与异常匹配是否成立。
- **大库在浏览器里的编译**：Node 里同步 `new WebAssembly.Module` 编 3.8 MB 的 `_multiarray_umath` 只要 3–11 ms（快得像只做了校验，
  V8 多半是函数第一次被调时才编，没核对）；Firefox、WebKit 要多久、Worker 里有没有大小限制，没量。
- **内核持有库的方案**（第 2 步）只是设计，原型是“按路径重读、核对哈希”。
- **`dlopen` 的锁与 fork**：dlopen 进行中另一个线程 fork，子进程里锁的状态（musl 的 fork 处理器是否覆盖到 `h5box_dl.c` 的锁）没有试。
- **PIE 主程序**、`dladdr`、`dl_iterate_phdr`：没做。

## 重跑原型

工作站（工具链镜像 `h5box-toolchain:w12` 起：它自己就能编侧模块与能装侧模块的主程序，原型不再另编 libc、不再用外挂的包装；
工具链的探测在 `tools/toolchain/check-dl.py`。从仓库根；括号里是 w12 上 16 个线程的用时）：

```sh
export H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:w12
SQLITE_TARBALL=/work/<路径>/sqlite-autoconf-3540100.tar.gz \
  tools/toolchain/run.sh sh prototypes/dynamic-loading/build.sh prototypes/dynamic-loading/out        # 13 秒
LLVM_SRC=/work/<路径>/llvm-project-23.1.4.src.tar.xz \
  tools/toolchain/run.sh sh prototypes/dynamic-loading/build-cxx.sh prototypes/dynamic-loading/out    # 18 秒（带异常的 libc++）
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
  tools/toolchain/run.sh sh prototypes/dynamic-loading/rust/probe.sh prototypes/dynamic-loading/out/rust   # 10 秒（crate 已下载）
PYTHON_SRC=/work/src-py tools/toolchain/run.sh sh prototypes/dynamic-loading/python/build-python-dl.sh out-py-dl   # 48 秒（构建机 Python 另 1 分钟）
PYTHON_SRC=/work/src-py tools/toolchain/run.sh sh prototypes/dynamic-loading/python/build-ext.sh out-py-dl out-ext # 2 秒
PYTHON_SRC=/work/src-py tools/toolchain/run.sh sh prototypes/dynamic-loading/python/build-numpy.sh out-numpy       # 21 秒
PYTHON_SRC=/work/src-py-rx H5DL_SETUP_LOCAL=/work/<Setup.local 与 regex 源码的目录> \
  tools/toolchain/run.sh sh prototypes/dynamic-loading/python/build-python-dl.sh out-py-regex-in      # 第 12 条，另用一份源码目录（w12 上没重跑）
node prototypes/dynamic-loading/prepare.mjs main out-py-dl/python3.wasm out-py-dl/python3.prepared.wasm -O   # 约 3 分钟
```

源码包（`PYTHON_SRC` 里放 Python、OpenSSL、SQLite、zlib 的发布包与 regex、markupsafe、numpy 的 sdist，`wheels/` 里放 numpy 的构建工具）
按脚本开头的地址与 sha256 预先下载：容器里连不上 GitHub 的时候也能编。之后在有 Node 的机器上（不需要编译器）：

```sh
node prototypes/dynamic-loading/run.ts prototypes/dynamic-loading/out [--bench] [--only <正则>]   # 第 1–6、9–11 条的用例
node prototypes/dynamic-loading/run-python.ts . [--bench] [--code '<python>']                     # 第 7、8 条
node prototypes/dynamic-loading/probes/catch-all.mjs                                              # 第 10 条：catch_all 接住什么
docker run --rm -v "$PWD:/work" -w /work <Playwright 1.63 的镜像> node prototypes/dynamic-loading/probes/catch-all-browsers.mjs  # 三种浏览器
node prototypes/dynamic-loading/probes/eh-prepare.mjs out/cxxexc.wasm /tmp/cxxexc.wasm             # 第 10 条：带异常的程序能否预处理
```

`run.ts` 在 `out/prepared/` 里预处理（SQLite 侧模块过 Asyncify 约 50 秒），然后每个用例起一个新的 box（Node 宿主，进程 Worker 是 `worker.ts`）。
原型的 TypeScript 用 `npx tsc -p prototypes/dynamic-loading` 检查（仓库的 `tsconfig.json` 不含 `prototypes/`，现有的类型检查与测试不受影响；
回归计划 `scripts/regress-plan.ts` 给 `prototypes/` 一条什么都不跑的规则，不然单元测试里“每个文件都有归属”那条不过）。

## 参考与许可

- WebAssembly tool-conventions 的 DynamicLinking.md（`dylink.0`、`GOT.*`、`__memory_base`、`__wasm_apply_data_relocs` 的约定）。
- Binaryen 132 的 `src/passes/Asyncify.cpp`、`src/wasm/wasm-binary.cpp`（Apache-2.0；只读了说明与参数，没有拷代码）。
- CPython 3.14 的 `configure.ac`、`Misc/platform_triplet.c`、`Include/internal/pycore_emscripten_trampoline.h`（读；`python/trampoline.py`
  在构建时改写这个头文件的非 Emscripten 一支，写进去的代码是自己写的）。
- LLVM 23.1.4 的 `lld/wasm/Writer.cpp`（读，弱定义的处理）；`build-cxx.sh` 在工作站上用 LLVM 的源码包编 libc++（Apache-2.0 WITH LLVM-exception）。
- Emscripten 的 musl 头文件（`bits/errno.h`、`bits/alltypes.h`）与 WASI 的 `wasip1.h`（读，用来核对 ABI 的差别）。
- 原型没有借用 Emscripten、Pyodide 的代码；它们的做法里用到的只有公开约定本身（同上）。新的第三方材料（PyPI 上声明的许可）：regex 2026.11.19
  （Apache-2.0 AND CNRI-Python）、markupsafe 3.0.4（BSD-3-Clause）、numpy 2.5.5（BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0）、
  meson 1.12.1（Apache-2.0）、meson-python 0.22.1（MIT）、Cython 3.3.1（Apache-2.0）、pyproject-metadata 0.12.1（MIT）、packaging 26.3
  （Apache-2.0 OR BSD-2-Clause），以及 wali-musl 的源码包（MIT，与镜像同一提交）、Playwright 1.63 的镜像（Apache-2.0，跑浏览器探测）：
  都只在工作站上用来试编、试跑，不进仓库与产物，`NOTICE` 未动。SQLite（公有领域）是 Python 构建本来就用的那份。
