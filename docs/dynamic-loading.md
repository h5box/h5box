# 动态装载（dlopen）：调研与原型

> 状态：调研与原型（分支 `d0-dynamic-loading`），不在产品路径上。原型在 `prototypes/dynamic-loading/`，
> 怎样重跑见文末“重跑原型”。数字来自工作站（LLVM 23.1.4 的 `h5box-toolchain:w10`，Binaryen 132）与本机的
> Node 22.23，除特别说明外都是 Node 宿主；浏览器里没有跑过原型。

## 结论

- **能做，而且不用改编译器**：LLVM 23 的 wasm-ld 能为 WALI 目标链出位置无关的侧模块（带 `dylink.0` 的
  `-shared`）；主程序不必改成 PIC，非 PIC 的可执行文件加 `--export-dynamic --growable-table` 就能把自己的符号给侧模块用。
  原型（约 900 行 TypeScript 加 150 行 C）在运行着的 box 进程里装进侧模块：调用、数据、数据重定位、`GOT.mem`/`GOT.func`、
  函数指针在模块间相等、弱符号、侧模块自己的 TLS、构造函数、`DT_NEEDED` 与 `$ORIGIN`、`RTLD_GLOBAL`/`RTLD_LOCAL`、
  `dlerror`，以及线程（A 装、B 与 S 用，含只在算不做系统调用的线程）、fork（子进程看到改过的数据）、execve 都过了。
- **要动的是工具链的“默认值”，不是编译器**：WALI 的 clang 驱动默认 `-fvisibility=hidden`，镜像里的 libc 因此一个公开符号都导不出；
  wasm-ld 在 `-shared` 时默认仍把未定义符号当错误、不导出 `__wasm_call_ctors`（构造函数被悄悄丢掉）、不导出新线程要的 TLS 设置函数。
  这几处都要在 `wali-cc`、libc 的构建上改（见“工具链”）。
- **fork 与 setjmp 跨模块两条路都通**：(i) 侧模块也过 Asyncify、与主程序共用展开状态（Binaryen 132 的
  `asyncify-import-globals`/`asyncify-export-globals`），fork 穿过侧模块的帧成功；(ii) 侧模块不过 Asyncify，setjmp 用 WebAssembly
  异常实现，侧模块的帧在栈上时 fork 得到 `ENOSYS`。**推荐 (ii) 为默认、(i) 按包可选**：(i) 让侧模块大约 70%，性能见“各问题”第 3 条。
- **Python**：带动态装载的 `python3.wasm` 编出来了，比现在的静态版大 4%（预处理后 19.70 MB 对 18.94 MB）；CPython 自己的
  `xxlimited`、PyPI 上的 `regex`、`markupsafe` 编成侧模块后能在 box 里 import（结果见第 7 条）。numpy 的交叉编译见第 8 条。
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
（`PyLong_AsLong`、`PyArg_ParseTuple` 的 `l`）宽度就不对，errno 与结构体也不对，还导入 box 里没有的 Emscripten 函数。原生包得自己编。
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

wali-musl 的 `src/ldso/{dlopen,__dlsym,dlsym,dlclose,dlerror,dladdr,dlinfo}.c` 换成一个文件（原型是 `c/h5dl.c`，做成
`patches/wali-musl-dlopen.patch`），它只管存储、锁和构造函数，WebAssembly 的事全交给运行时：

```c
// module "wali"
int h5box_dlopen(const char *file, int mode, const char *ld_library_path, struct h5dl_registry *reg);
    // >= 0: 登记表里的下标；-1：h5box_dlerror 说明原因。找文件（LD_LIBRARY_PATH、库的 RUNPATH 与 $ORIGIN、/lib、/usr/lib）、
    // 先装 DT_NEEDED、已装过的加引用计数（RTLD_GLOBAL 可升级）
int h5box_dlsym(int index, const char *name, void **out);   // index -1：主程序再加各 RTLD_GLOBAL 库（RTLD_DEFAULT）
int h5box_dlerror(char *buf, int cap);                      // 本线程最近一次的错误，读后清掉
int h5box_dlclose(int index);                               // 只减引用计数，不卸载（见第 6 条）
```

- **登记表**（`c/h5dl.h`，`struct h5dl_registry`）放在 libc 的数据里、由主程序导出（`__h5box_dl_registry`）：每个库的路径、大小与
  哈希、`memory_base`、`table_base`/`table_end`、构造函数的表下标、依赖；每个线程一格（tid、`in_call`、已装到第几项、信号字的地址）。
  放在进程内存里是因为它要跟进程走：fork 复制它、execve 丢掉它、所有线程看到同一份。它是程序自己的内存，运行时读它时核对魔数、
  版本和每个下标的范围，坏了只坏这个进程。
- **构造函数在 C 里跑**：导入返回之后，libc 按登记顺序调各新库的 `__wasm_call_ctors`（经表下标的普通调用），在程序自己的调用栈上，
  所以构造函数里 fork、setjmp 与别处无异。dlopen 持一把递归锁（构造函数里可以再 dlopen）。
- `dladdr` 返回 0、`dlinfo` 报不支持（Python、numpy 用不到；以后要可以由运行时按表下标反查）。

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
| fork 穿过侧模块的帧 | 能（实测：回调里 fork，子进程返回 7） | `side_depth > 0` 时 fork 得到 `ENOSYS`、主程序里的 setjmp 直接报错（实测） |
| 侧模块里的 setjmp/longjmp | 用运行时的 setjmp（实测通过） | WebAssembly 异常（实测通过）；只能在本库内跳 |
| 体积 | SQLite 侧模块 1.12 MB → 1.90 MB（+70%） | 几乎不变（每个入口两条全局读写） |
| 速度 | 见第 3 条 | 同静态 |
| 与 execve 的 JS 异常 | 无冲突（没有 catch_all） | sjlj 的降级只有 `catch $__c_longjmp`，不接 JS 异常（反汇编核对） |
| 不能做的 | 侧模块里有 C++ 异常（Binaryen 的 Asyncify 不支持从 catch 里展开） | 侧模块帧在栈上时的 fork（例如 numpy 的回调里 `subprocess`）；跨库的 longjmp |

扩展模块里真去 fork 的极少（`subprocess` 是从 Python 代码里调，那时栈上没有扩展的帧）；setjmp 主要是 libjpeg、libpng 自己的
错误处理（在库内跳）。所以默认 (ii)，个别需要的包按包改成 (i)。

### 工具链要改的

| 地方 | 改什么 | 为什么（证据） |
| --- | --- | --- |
| `wali-cc` | 加 `-shared` 模式：`-nostdlib -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--shared-memory -Wl,--max-memory=4294967296`，导出 `__wasm_call_ctors`、`__wasm_init_tls`、`__tls_size`、`__tls_align`、`__tls_base`，链入 compiler-rt；`-fPIC` 时 `-fvisibility=default` | 现在的 `wali-cc -shared`：`--export-table`、`--export-memory` 与 `-shared` 不相容、找不到 `crt1-reactor.o`；其余见第 1 条 |
| wali-musl | 用 `-fvisibility=default` 编；dlopen 那组换成 `h5dl.c`；`pthread_cancel.o` 要的汇编标签与 `__init_tls.c` 里走不到的 `SYS_mmap2` 去掉或给桩（原型 `c/libc-gaps.c`） | 镜像的 libc 全是隐藏符号；默认可见性后静态程序的代码逐字节不变（去掉名字段后 `cmp` 相同） |
| `prepare-wasm.mjs` | 主程序（导出 `__h5box_dl_registry` 的）用 `asyncify-export-globals`；侧模块（有 `dylink.0` 的）加帧计数或 `asyncify-import-globals`；保留 `dylink.0` | Binaryen 读写 `dylink.0`（`wasm-binary.cpp` 的 `readDylink0`/`writeDylinkSection`） |
| libc++ | 再编一份位置无关的 libc++ 与 libc++abi（26 秒），或做成 `libc++.so` | 镜像的 `libc++.a` 不是 PIC：`relocation R_WASM_MEMORY_ADDR_SLEB cannot be used against symbol .L.str; recompile with -fPIC` |
| Rust | 侧模块用的目标定义（`rust/side-target.py`）、PIC 的 `unwind.c`、空的 `libc.a` | 内置目标的 cdylib 是独立的 reactor 模块，不是侧模块 |

## 各问题的结论与证据

### 1. 工具链

结论：现在的 clang/wasm-ld 与 wali-musl 能出侧模块，也能出给侧模块用的主程序，不必改编译器；要的参数与要避开的坑如下（全部在
`build.sh` 的 `probe/probe.log` 里，工作站上 `h5box-toolchain:w10`）。

- **链接侧模块**：驱动对 `-shared` 默认链 `crt1-reactor.o`、`--entry _initialize`（`clang -###` 的输出），要 `-nostdlib -Wl,--no-entry`。
  不加 `--unresolved-symbols=import-dynamic` 时，`-shared` 下未定义符号仍是错误（`undefined symbol: main_func`、`printf`……）。
  `--experimental-pic` 不需要（加不加都能链）。
- **可见性**：驱动给 cc1 的参数里有 `-fvisibility=hidden`（`probe/driver-shared.txt`）。不加 `-fvisibility=default` 编出的
  `libbasic-hidden.so` 只导出 2 个函数、`lib_add` 都没有。主程序同理：镜像的 libc 全是隐藏符号，`--export-dynamic` 的 dltest 只导出了
  4 个函数、2 个全局变量（批次 1）；换成默认可见性重编的 wali-musl（同一提交与补丁；对照编的一份与镜像的 `libc.a` 逐字节相同）整份
  链入后导出 1627 个函数、37 个全局变量。
- **构造函数**：不导出 `__wasm_call_ctors` 时 wasm-ld 把它生成成空函数、`__attribute__((constructor))` 的函数整个被丢掉
  （批次 3 的 `libbasic.so` 反汇编）；`-Wl,--export-if-defined=__wasm_call_ctors` 后才跑。注意 `-O2` 会把只改全局变量的构造函数
  算进初值，测试的构造函数要调外部函数才测得出来。
- **线程局部变量**：侧模块自己的 TLS 可以，但 wasm-ld 只在 `__wasm_init_memory` 里给**第一个实例**设 `__tls_base`（指向数据区里的一块），
  别的实例是 0；要导出 `__wasm_init_tls`、`__tls_size`、`__tls_align`、`__tls_base`，由装载器给每个线程开块。**别的模块定义的 TLS 变量
  不能用**：`relocation R_WASM_MEMORY_ADDR_TLS_SLEB cannot be used against an undefined symbol 'main_tls'`（链接时就失败）。CPython 的
  公开 C API 不经 TLS 变量（`PyThreadState_Get()` 是函数），不受影响。导出的 TLS 符号在 `dylink.0` 的 export-info 里标 `WASM_SYM_TLS`（0x100）。
- **弱符号**：没人定义的弱函数、弱数据得到 0；主程序定义的弱引用照常解析（实测）。`dylink.0` 的 import-info 以 `env.<名字>` 记弱符号，
  不管它实际是函数导入还是 `GOT.*` 导入。
- **函数指针相等**：`GOT.func.printf`、`GOT.func.main_func` 与主程序里 `&printf`、`&main_func` 相等；`dlsym` 得到的与库里取的地址相等（实测）。
- **数据符号的地址**：`GOT.mem.main_counter` 与主程序的 `&main_counter` 相等；数据里存的地址（指向自己的字符串、导入的数据）经
  `__wasm_apply_data_relocs` 正确（实测）。`-Bsymbolic` 让库对自己导出符号的引用不走 GOT（可选，Python 扩展不需要被插入）。
- **`long double` 等编译器运行库函数**：主程序不导出 compiler-rt（`libld.so`：`undefined symbol: __extenddftf2, __divtf3, __multf3,
  __addtf3, __subtf3`）。把镜像里的 `libclang_rt.builtins.a`（wasi-sdk 34 的，不是 PIC）链进侧模块可以（这些函数不引用数据），`long double`、
  `__int128` 结果正确（`libld-rt.so`，加 48 KB）。
- **共享内存与原子指令**：侧模块必须带 `-pthread` 编（atomics、bulk-memory）：不带时 `'atomics' feature must be used in order to use
  shared memory`；带了以后侧模块里的 `atomic_fetch_add` 与经主程序的 `pthread_mutex_*` 都正常（实测）。侧模块的内存导入声明的最大值要不小于主程序
  内存可能的最大值（取 4 GiB）。
- **PIE 主程序**：没走通（`wali-cc -pie` 撞上 `--export-table`），也不需要：非 PIE 的主程序可以。
- **C++**：镜像的 `libc++.a` 不是 PIC，链不进侧模块（见上表）。另编了位置无关的 libc++/libc++abi（`build-cxx.sh`，26 秒）；见第 10 条。

### 2. 最小装载器

原型：`dylink.ts`（解析 `dylink.0`，逐处查边界）、`loader.ts`（装载、线程、fork）、`worker.ts`（装进现有的进程 Worker，不改产品文件）、
`c/h5dl.c`（libc 一侧）。`run.ts` 在 Node 里起 box 跑 `c/dltest.c` 的各子命令，每条 `ok`/`FAIL` 由程序自己判断。实测通过：
构造函数只跑一次、bss 由构造函数设、`lib_add`、经 `dlsym` 读写数据、三种数据重定位、`GOT.mem`/`GOT.func` 的地址相等、弱符号、
TLS 初值与写、原子操作、库里的 `printf`、`dlopen(NULL)`、`RTLD_LOCAL` 的库不进 `RTLD_DEFAULT`、再次 dlopen 同一句柄且不重跑构造函数、
缺符号与缺文件的 `dlerror`、`DT_NEEDED`（`libuse.so` 经 `$ORIGIN` 带出 `libdep.so`，只装一次）、`RTLD_GLOBAL`、跨库的 `GOT.func`。
装 1.1 MB 的 SQLite 侧模块约 17 ms（Node，含编译）。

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

【待补：体积与速度表】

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
  同样经 `mmap`。【待补：vm 子命令的读数】
- **不计入的**：编好的 `WebAssembly.Module`（引擎的代码空间）与 JS 一侧的登记，同主程序的模块一样不计。
- **dlclose 不卸载**：musl 自己的 `dlclose` 也不卸载；WebAssembly 里实例的函数仍在别的线程的表里、可能还在栈上，卸载要所有线程配合，
  得不偿失。只减引用计数，`RTLD_NODELETE` 等于默认行为。

### 7. CPython

改动（`python/build-python-dl.sh`，相对 `tools/toolchain/build-python.sh`）：

- `ac_cv_func_dlopen=yes`、`ac_cv_lib_dl_dlopen=yes`：`DYNLOADFILE=dynload_shlib.o`，`import` 能装 `.so`。
- `LINKFORSHARED=-Wl,--export-dynamic -Wl,--growable-table -Wl,--whole-archive <默认可见性的 libc> -Wl,--no-whole-archive`。CPython 的
  `PyAPI_FUNC` 本来就是 `visibility("default")`，所以它自己不用改。
- `CC=wali-cc-dl`（`LDSHARED='$(CC) -shared'`、`CCSHARED=-fPIC` 是 configure 对 Linux 的默认）。标准库的 88 个模块仍静态编入
  （configure 对 `wasm32` 一律 `MODULE_BUILDTYPE=static`），启动不多装任何 `.so`。
- **后缀与平台**：`EXT_SUFFIX=.cpython-314.so`、`sysconfig.get_platform()` 是 `linux-wasm32`、`SIZEOF_VOID_P` 4、`SIZEOF_LONG` 8
  （configure 的 `Misc/platform_triplet.c` 对 wasm32 Linux 给不出三元组，所以 SOABI 没有平台部分）。没有平台部分的 SOABI 不安全：
  同一台机器上不同 ABI 的扩展会互相顶替。建议给 configure 补一个三元组（例如 `wasm32-linux-muslwali`，`EXT_SUFFIX` 成
  `.cpython-314-wasm32-linux-muslwali.so`），wheel 的平台标签也要单独一个（见“要拍板的事”）。
- **给交叉编译用的 sysconfig**：构建产出 `python3-dev.tar.gz`（头文件、`config-3.14`、`_sysconfigdata_*.py`）。编扩展时在构建机上用
  同版本的原生 Python 加 `_PYTHON_SYSCONFIGDATA_NAME`/`PYTHONPATH` 指向目标的 sysconfig，再给它一个 `include/` 换成目标头文件的前缀副本
  （crossenv 的做法；`python/build-numpy.sh` 的 `target-python.sh`）：`EXT_SUFFIX`、`get_platform()`、头文件都是目标的。

体积、启动与基准【待补】。扩展模块【待补】。

### 8. numpy

【待补】

### 9. Rust 扩展

- 内置目标 `wasm32-wali-linux-musl`（nightly 2026-11-17）的目标定义里已是 `"dynamic-linking": true, "only-cdylib": true`，但
  `"relocation-model": "static"`，链接参数是程序的（`--export-memory --stack-first -z stack-size=… --max-memory=1073741824`、`crt1-reactor.o`）：
  `cdylib` 是一个独立的 reactor 模块，而且 self-contained 目录里没有 `crt1-reactor.o`，链接失败。直接加 `-C relocation-model=pic -C link-arg=-shared`
  撞上 `--export-table`、`--export-memory` 与 `-shared` 不相容。
- **能出侧模块的做法**（`rust/probe.sh` 第 4 步，`rust/side-target.py`）：从内置定义导出一份 JSON，改 `relocation-model: pic`、换掉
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

一个可能的解法（只在 V8 上看过）：`probes/catch-all.mjs` 显示，JS 抛出的普通对象、`Error`、JS 造的 `WebAssembly.Exception` 都被
`catch_all` 接住，而**陷阱的 `RuntimeError` 被 JS 接住再抛出后仍穿过 `catch_all`**（Node 22.23）。按 JS-API 规范它此时只是一个普通 JS 值、
应当能被接住，这是 V8 的实现细节；如果 Firefox、WebKit 也这样，execve 与 longjmp 改用“一个陷阱的错误对象”展开就不会触发 C++ 的清理块。
没有在 Firefox、WebKit 上试，见“没查清”。另一条与引擎无关的路是 execve 不展开：新映像在新 Worker 里起，旧 Worker 停在系统调用里由内核结束
（进程号不变），代价是每次 exec 换一个 Worker（池子能接住）。

### 11. 安全与健壮

`dltest errors` 对下面每个文件 dlopen，全部被拒、`dlerror` 有说明，进程照常往下跑（实测）：

| 文件 | dlerror |
| --- | --- |
| 不存在 | `cannot open shared object file (errno 2)` |
| 文本文件 | `not a WebAssembly module` |
| 普通程序（无 `dylink.0`） | `not a shared library (no dylink.0 section)` |
| 截短到 1000 字节 | `invalid module: section out of bounds` |
| `dylink.0` 要 2 GiB 内存 | 【待补】 |
| 代码段里翻了 22 个字节 | `invalid module: WebAssembly.Module(): section was shorter than expected size …` |
| 没过预处理、却调 setjmp 的库 | （批次 4 前）`makes system calls itself`；现在：`uses setjmp() but did not go through Asyncify` 【待核】 |
| 导入没人定义的符号 | `undefined symbol: does_not_exist_anywhere` |
| 导入的签名与主程序的导出不同 | `WebAssembly.Instance(): Import #… "env" "main_func": imported function does not match the expected type` 【待核】 |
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

【待补数字】

- 能做到的：CPython 的 `Modules/Setup.local` 能静态加单文件的扩展（像 `regex`、`markupsafe`）。
- 代价：每多一个包，所有 Python 进程的下载、编译、实例化与初始内存都变大（numpy 一个就【待补】）；包的版本随解释器固定，升级要重编解释器；
  `pip install` 别的带 C 的包仍然不行；用 meson、CMake 构建的包（numpy、pandas、scipy）没有 Setup 那样的静态入口，要逐个写构建胶水
  （Pyodide 早年即如此，后来改成动态装载）。

## 分步计划

【待补】

## 要拍板的事

【待补】

## 风险

【待补】

## 没查清

【待补】

## 重跑原型

【待补】

## 参考与许可

- WebAssembly tool-conventions 的 DynamicLinking.md（`dylink.0`、`GOT.*`、`__memory_base`、`__wasm_apply_data_relocs` 的约定）。
- Binaryen 132 的 `src/passes/Asyncify.cpp`、`src/wasm/wasm-binary.cpp`（Apache-2.0；只读了说明与参数，没有拷代码）。
- CPython 3.14 的 `configure.ac`、`Misc/platform_triplet.c`（读）。
- Emscripten 的 musl 头文件（`bits/errno.h`、`bits/alltypes.h`）与 WASI 的 `wasip1.h`（读，用来核对 ABI 的差别）。
- 原型没有借用 Emscripten、Pyodide 的代码；它们的做法里用到的只有公开约定本身（同上）。新的第三方材料：regex 2026.11.19（Apache-2.0）、
  markupsafe 3.0.4（BSD-3-Clause）、numpy 2.5.5（BSD-3-Clause）、meson 1.12.1（Apache-2.0）、meson-python 0.22.1（MIT）、Cython 3.3.1（Apache-2.0），
  都只在工作站上用来试编，不进仓库与产物。
