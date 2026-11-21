# 动态装载（dlopen）：方案、证据与进度

> 状态：第 1 步（工具链，镜像 `h5box-toolchain:w12`，fork 的锁在 `w13`）、第 2 步（运行时装载器：`src/runtime/dl.ts`、
> `src/kernel/dl.ts`、`tools/prepare-wasm.mjs` 认侧模块）与第 3 步（盒里的 Python 能 import 编成共享库的 C 扩展：`build-python.sh`、
> 调用跳板与平台的补丁、`python-cross.sh`）已做，见“分步计划”下的“第 1 步”“第 2 步”“第 3 步”与 [toolchain.md](toolchain.md)
> 的“共享库”和 Python 的“C 扩展”。第 4 步的三部分也已做：regex、markupsafe、PyYAML、numpy，再是 pandas（带纯 Python 的
> python-dateutil、six），再是带第三方 C 库的 Pillow 与 lxml，从钉死的 sdist 一条命令编成盒里 pip 能装的 wheel（`tools/toolchain/wheels/`），
> `mkrootfs --wheels` 按清单把它们装进镜像，见“第 4 步”。第 5 步（C++ 异常：镜像 `h5box-toolchain:d6x`、`wali-c++ -fwasm-exceptions`，运行时的
> 展开不再触发 C++ 的清理块，跨库抛接）也已做，见“第 5 步”。第 6 步也已做：Rust（PyO3、maturin）写的 jiter、pydantic-core、rpds-py 用同一个
> 入口编成 wheel，连同纯 Python 的 pydantic 一族，见“第 6 步”。第 7 步也已做：一个进程能装的库从 63 个放宽到 255 个（libc 的登记表 256 格，
> 镜像 `h5box-toolchain:d7l`，`python3.wasm` 随之重编），旧 libc 编的程序照旧，见“第 7 步”。`prototypes/dynamic-loading/`
> 剩下 Rust 与探测脚本，跑在产品的运行时上，怎样重跑见文末“重跑原型”。调研的数字来自工作站（LLVM 23.1.4 的 `h5box-toolchain:w10`，
> Binaryen 132）与本机的 Node 22.23，除特别说明外都是 Node 宿主；第 2、3 步的数字写在各自一节。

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
- **Python**（第 3 步已做）：发布的 `python3.wasm` 带动态装载，比静态版大 3.9%（预处理后 19.69 MB 对 18.95 MB），解释器速度不变；
  自己写的夹具扩展、CPython 的 `xxlimited`、PyPI 上的 `regex`、`markupsafe` 编成侧模块后在 box 里 import、跨线程、跨 fork 都能用（第 7 条、
  “第 3 步”）。C 扩展常见的“函数指针强转成多一个或少一个参数的类型”在 WebAssembly 里会陷入（`regex` 就有），照 CPython 在 Emscripten 上
  盖住的调用点加了调用跳板；wheel 的平台标签是 `linux_wasm32_wali`。
  **numpy 2.5.5** 从 sdist 交叉编成 19 个侧模块，在 box 里 import、数组运算、`linalg`、`fft`、`random`、long double、线程、fork 都对，
  numpy 自己的测试跑过的子集全过（第 8 条、“第 4 步”；C++ 的 throw 由钉在版本上的补丁处理，Python 一层挡住了能走到它们的输入）。
  **pandas 3.1.1** 编成 45 个侧模块，两个钉在版本上的补丁（C++ 异常的容器声明、顶层的 `import ctypes`），各块原生代码在盒里都对；
  一个进程 `import pandas` 之后装 54 个库（numpy 的 11 个在内；“第 4 步”的 pandas 一段）。
  **Pillow 13.0.0** 与 **lxml 6.1.3** 连同各自的 C 库（libjpeg-turbo、libpng、FreeType、libwebp、OpenJPEG、zlib；libxml2、libxslt、zlib）编成 6 个、
  7 个侧模块，libjpeg、libpng 出错时的 longjmp 走 WebAssembly 异常（(ii)）；各自的测试子集在盒里没有失败，比原生多跳的都是缺的库与平台
  差异，代码翻出的一处 `long` 比 `Py_ssize_t` 宽由补丁处理；四个包常用的部分是 60 个库，扩展全部 import 是 66 个（numpy、pandas
  只供测试与少数功能用的扩展也逐个 import 是 76 个）。
  **一个进程的库**（第 7 步）原来至多 63 个，现在 255 个：libc 的登记表 256 格，运行时按登记表里的格数办事，旧 libc 编的程序仍是 63 个。
  把扩展静态编进解释器的退路既更大、又比侧模块慢（第 12 条）。
- **C++ 异常**（第 5 步已做）：`wali-c++ -fwasm-exceptions` 编的程序与库按类型抛接，跨库也对（各库的 type_info 按名字比，异常标签
  由装载器统一成一个）；execve、longjmp、退出时运行时用陷阱造出来的错误对象展开，C++ 的析构函数不跑（同 Linux）；pybind11 的扩展能用。
- **最大的产品问题不是技术**：box 里没有编译器，`pip install numpy` 只能装别人编好的 wheel。已定（11-21）：我们编、预装进镜像，由
  嵌入方按清单挑装哪些（`mkrootfs --wheels`）；配方公开，盒里 pip 离线装与经索引装也都能用（“第 4 步”）。

## 现状

- `python3.wasm`（`tools/toolchain/build-python.sh`）：标准库的 91 个扩展模块仍编在里面（第 3 步时 88 个，之后加了 `_bz2`、`_lzma`、
  `_zstd`），别的经 dlopen 装（`-rdynamic` 链接，第 3 步）。
- w12 起 wali-musl 的 dlopen 一族经四个导入问运行时（第 1 步），第 2 步起运行时真的装：`-rdynamic` 链、预处理过的主程序能 dlopen
  预处理过的侧模块（`tests/programs/dl/`、`tests/integration/dl.test.ts`）。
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
  函数各加一格。主程序导出的、自己表里没有的函数在第一次 dlopen（或第一次要主程序某个函数地址的 dlsym）时一次性各给一格（登记表的
  第 0 项）。于是 `dlsym` 与 `GOT.func` 不会在之后再长表，**每个线程按同一顺序重放就得到同样的下标**。登记表记下每项的 `table_base`、
  `table_end`，重放时逐项核对。
- 装载失败也可能已经长了表：登记表记“任何线程的表长过的最长值”（`table_top`），新库从它之后开始，别的线程重放时先补空位。

### C 一侧：libc 与运行时之间的四个导入

wali-musl 的 `src/ldso/{dlopen,__dlsym,dlsym,dlclose,dlerror,dlinfo}.c` 换成一个文件 `src/ldso/h5box_dl.c`
（`tools/toolchain/patches/wali-musl-dlopen.patch`，w12 起在镜像里），它只管存储、锁和构造函数，WebAssembly 的事全交给运行时
（`src/runtime/wali/syscalls.ts` 把四个导入接到 `src/runtime/dl.ts`）：

```c
// module "wali"
int h5box_dlopen(const char *file, int mode, const char *ld_library_path, struct h5box_dl_registry *reg);
    // >= 0: 登记表里的下标；-1：h5box_dlerror 说明原因。找文件（LD_LIBRARY_PATH、库的 RUNPATH 与 $ORIGIN、/lib、/usr/lib）、
    // 先装 DT_NEEDED、已装过的加引用计数（RTLD_GLOBAL 可升级）
int h5box_dlsym(int index, const char *name, void **out);   // index -1：主程序再加各 RTLD_GLOBAL 库（RTLD_DEFAULT）
int h5box_dlerror(char *buf, int cap);                      // 本线程最近一次的错误，读后清掉
int h5box_dlclose(int index);                               // 只减引用计数，不卸载（见第 6 条）
```

- **登记表**（补丁里的 `src/internal/h5box_dl.h`，`struct h5box_dl_registry`，版本 1）放在 libc 的数据里、由主程序导出（`__h5box_dl_registry`）：
  每个库的路径、大小、`memory_base`、`table_base`/`table_end`、构造函数的表下标、依赖。放在进程内存里是因为它要跟进程走：fork 复制它、
  execve 丢掉它、所有线程看到同一份。它是程序自己的内存，运行时读它时核对魔数、版本和每个下标的范围，坏了只坏这个进程。
  布局没改，运行时对 libc 不读的几个字段另有用法：每项的 `pad` 记内核给的内容 id（下文“内核持有库”），`hash` 的低 16 位记它成为
  `RTLD_GLOBAL` 的名次（0 是不是）、高 16 位记它装的时候已发出的名次数，登记表的 `pad` 记已发出多少个名次（下文“运行时一侧”的解析）；
  登记表的 `ack` 当提交第 0 项的锁（`dlsym` 不持 libc 的锁，也可能要提交它）；每线程一格的 `threads[]` 不用（线程的握手在内核里，见“线程”）。
  格数是 libc 编进去的 `H5BOX_DL_MAX_LIBS`（d7l 起 256，之前 64，第 0 项是主程序），记在登记表的 `max_libs`；运行时按它与 `max_threads`
  算出各项在哪、满没满，所以两种 libc 编的程序都照各自的格数用（第 7 步）。
- **构造函数在 C 里跑**：导入返回之后，libc 按登记顺序调各新库的 `__wasm_call_ctors`（经表下标的普通调用），在程序自己的调用栈上，
  所以构造函数里 fork、setjmp 与别处无异。dlopen 持一把递归锁（构造函数里可以再 dlopen）；w13 起 fork 也持这把锁（`__ldso_atfork`，
  见“fork、execve、检查点”）。
- `dladdr` 返回 0（musl 原来的桩留着，不经导入）、`dlinfo` 报不支持（Python、numpy 用不到；以后要可以由运行时按表下标反查）。
  `dlsym(RTLD_NEXT, …)` 被 libc 当作无效的句柄（“invalid library handle”）。libc 自己发现的错（无效的句柄）存在本线程的缓冲区里，
  运行时的错由 `h5box_dlerror` 取；另有导出的 `__h5box_dl_side_start`（装载器设的“库的第一个表格”，CPython 的调用跳板用，第 7 条；
  跳板调的运行时导入 `h5box.call_side` 已在 `process.ts`）。
- 只有调了这一族的程序才链进 `h5box_dl.c`，导入也只有用到的那几个（`check-dl.py` 核对：只调 `dlopen` 与 `dlerror` 的程序只导入
  `h5box_dlopen`、`h5box_dlerror`）；`-rdynamic` 的主程序整份链入 libc，四个都有。不是 `-rdynamic` 链的程序没有导出的登记表，
  它的 dlopen 得“dynamic loading is not set up in this program”。

### 运行时一侧

`src/runtime/dl.ts`（每个线程的实例一个 `DynamicLinker`，`process.ts` 在 `load` 之后挂上）。dlopen 一个库：

1. 找文件：名字带 `/` 的照原样（相对工作目录），否则依次在 `LD_LIBRARY_PATH`、依赖它的那个库的 `RUNPATH`（`$ORIGIN` 换成那个库所在的
   目录）、`/lib`、`/usr/lib` 里找。同一路径已装过（或同一份内容换了个路径）就加引用计数，返回原来的那项。
2. 内核调用 `dl_open(fd)`：内核取下文件此刻的内容、为这个进程持有它（计入进程的内存，超了上限 `dlerror` 是
   `no memory to hold the file (errno 12)`），给一个内容 id（下文“内核持有库”）。这个 Worker 已有这份内容编好的
   模块（`StartMessage.dl` 给的，或它自己编过的）就直接用；否则 `dl_read` 读回内容，核对 `dylink.0`（必须是第一个段）、没有主动数据段、
   导入的是共享内存、预处理过（第 11 条），同步编译（`new WebAssembly.Module`，在调 dlopen 的这个线程里，不占内核线程），再把模块
   post 给内核。
3. 递归装 `needed`（每库 ≤ 15 个、≤ 16 层）。
4. `mmap` 一段内存给它的数据（失败时 dlopen 失败，`dlerror` 写明 `errno 12`），表尾给它一段。
5. 解析导入：主程序的导出 → 它装的时候已是 `RTLD_GLOBAL` 的库（按成为 `RTLD_GLOBAL` 的先后，同 musl）→ 自己的依赖（广度优先）。
   范围在装的时候定：之后别的库被提成 `RTLD_GLOBAL` 不改已装好的库的绑定（同 ELF），之后才起的线程、当时在跑后来追上的线程、fork 的
   子进程重放它时按登记表里的名次取同一个范围，所以每个导入在各处绑到同一个定义（`tests/programs/dl` 的 scope）。依赖先于需要它的库装，
   看不到那个库的符号（musl 在同一次 dlopen 里把新库与依赖一起临时加进全局表，看得到）。`GOT.func` 给表下标（主程序表里已有的用它
   原来那格，所以与主程序里取的地址相等；哪些导出在表里、在哪一格，同一个 Worker 对同一个程序只看一次），`GOT.mem` 给地址；`setjmp` 一族接到运行时；`h5box.signal_word`/`signal_poll` 给本线程的信号字；
   `h5box.side_depth` 给本线程的帧计数；侧模块直接调的 `wali.*`（Rust 的 std 就这样取 argv）接到运行时给主程序的同一套实现。弱符号缺了给 0，
   非弱的缺了 dlopen 失败并列出前 5 个名字（`RTLD_NOW` 语义；`RTLD_LAZY` 当作 `RTLD_NOW`）。
6. 实例化（起始函数拷数据，全进程一次）；首次装载时调 `__wasm_apply_data_relocs`（数据里的地址，也只一次）；本线程的 TLS 块。
7. 给每个导出函数一个表格，写登记表（先写好整项，再加代数 `gen`），装完全部之后发 `dl_sync`（下一节），返回。

`dlopen(…, RTLD_GLOBAL)` 成功后，这个库再是它的依赖（广度优先）各发一个名次（已有的不变；装失败的不发）：新装的与已装的
（提升）一样，都在 libc 的 dlopen 锁里。`dlsym(handle)` 看这个库与它的依赖（广度优先，同 musl）；`RTLD_DEFAULT` 与 `dlopen(NULL)` 的
句柄看主程序再按名次看各 `RTLD_GLOBAL` 库，读的是登记表，所以别的线程刚做的提升也看得到；TLS 变量给本线程的地址。`dlclose` 只减计数。

### 线程

每个线程有自己的实例和表，所以别的线程必须在“可能用到新库”之前装上它。规则是：**dlopen 返回之前，其余每个线程要么已经装上，
要么在一个它离开之前一定会先装上的地方**。产品里这件事交给内核（`src/kernel/dl.ts` 的 `sync`），不在登记表里，没有线程个数的上限：

- 线程回到程序之前一定先比一下登记表的 `gen` 与自己装到的，落后就按登记表重放（`DynamicLinker.check()`）：每个导入返回时（`process.ts`
  的 `wrap`，对没有登记表的程序只多一次 null 判断）、每个信号处理函数之前、循环头的 `signal_poll`、线程起来时、fork 的子进程倒带之前。
- dlopen 的线程写好登记表后发 `dl_sync`。内核先等这个线程 post 的模块到手（它在发调用之前 post，于是之后新建的线程、fork 的子进程一定拿得到），
  再看同进程的其余线程：通道的状态字表明它在系统调用里（请求或回应还没取走）或在运行时自己做的等待里（futex、sleep：`ST_WAITING`），
  它回来时先追上，算过关；在跑的（`ST_IDLE`），内核把它的**信号字**置 1（它在下一个循环头进 `signal_poll`，先追上再照常取信号），并记下它
  此刻发过的调用数，直到它又发了一次调用（追上时的 `dl_read`、`signal_poll` 里的 `sig_take`，或任何别的调用：调用返回时它已先追上）或
  进了系统调用或等待。这是 Dekker 式的握手：dlopen 的线程先写 `gen`（`seq_cst`）再发调用，内核之后才读别的线程的状态字与调用数；
  别的线程先拿到回应（状态字变了）再读 `gen`。
- 等的时限 2 秒（`SYNC_MS`，单调时钟）：到时还没过关的线程记一行内核日志（“dlopen in <tid>: thread(s) … did not call in within 2000 ms”），
  dlopen 照常返回；那些线程的信号字一直留着（`Kernel.updatePollWord` 问 `poked()`），直到它们发调用为止，所以它们仍在下一个循环头或
  导入处先追上。会超时的只有两类：宿主一直不调度的线程，和在 `memory.atomic.wait32/64` 指令里等的线程（不经 futex，内核看不见，戳信号字
  也叫不醒）；后一种醒来时 prepare-wasm 在每条 wait 指令之后加的检查让它先追上（`tests/programs/dl` 的 spinwait）。
- 线程退出时，它为库要的 TLS 块还给进程（`munmap`）。

### 内核持有库

方案原先只写了设计，原型是按路径重读、核对哈希。产品里（`src/kernel/dl.ts`，内核调用 190–193：`dl_open`、`dl_read`、`dl_sync`、`dl_drop`）：

- `dl_open(fd)`：内核读出文件此刻的全部内容（≤ 256 MiB，要异步读的存储也行），按 inode 与 mtime、ctime、大小认“同一份内容”，
  给一个 id，记在这个进程名下。之后线程追上、fork 的子进程都按 id 读同一份内容（`dl_read`，只能读本进程持有的），文件后来被改、被删、
  被 `pip` 换掉都与它无关；新的 dlopen（别的进程，或这个进程按别的路径）会看到文件变了，拿到新内容。同一进程按同一路径再 dlopen 得到
  已装的那个（同 musl、glibc 先按名字认）。dlopen 失败时运行时 `dl_drop` 放掉没用上的内容。
- 编好的模块：调 dlopen 的线程编，post 给内核（`dl-module`），内核留第一份。每个能装库的映像起来时（start、exec、thread、fork），
  `StartMessage.dl` 带上内核所有的模块；Worker 收到后只留这些（复用的 Worker 不拖着内核已放掉的模块）。所以之后新建的线程、fork 的
  子进程、同一个库在别的进程里都不再编；只有 dlopen 那一刻已经在跑的线程要自己编一次（它们在跑的时候收不到消息：浏览器里没有同步收
  消息的办法）。
- 没有进程持有的内容与模块再留 64 份、64 MiB（先进先出），给下一个装同一份未变文件的进程。execve 与进程退出时放掉这个进程持有的。
- 一个进程持有的内容计入它的内存（`Limits.holdLibraries`，同 `memory_held` 的那部分进 `memoryOf`）：`dl_open` 先按 box 与命令的上限
  检查，超了 `ENOMEM`；fork 的子进程同样计入（fork 预留的字节含它，子进程登记时不再检查）；`dl_drop`、execve、退出时退还。几个进程持有
  同一份内容时各算一次（同复制的线性内存）；没有进程持有、留着备用的不算谁的（有自己的上限）。它不在进程的地址空间里，RLIMIT_AS/DATA
  不管它。编好的模块是引擎的，同程序自己的模块一样不计；库的数据与 TLS 块经 `mmap`，照常计入。以后可做：内容只在“dlopen 时已经在跑、
  还没追上的线程”要用（它们自己编），那之后可以只留模块、放掉字节（现在不做）。
- 带异常标签的库（标签段或标签导入：库里的 setjmp 用 WebAssembly 异常的、带 C++ 异常的）：内核在 `dl_open` 时从内容看出来，持有它的
  进程的线程结束时 Worker 不复用（同映像带异常标签时；第 5 步之后这是第二道防线，见那一节）。

### fork、execve、检查点

- **fork**：子进程的内存是父进程的副本（含登记表、各库的数据与已初始化标志），所以子进程在内存复制之后（`resumeAsForkChild`）按登记表
  在同样的基址、同样的表下标重新实例化各库（模块从 `StartMessage.dl` 来，内核为子进程持有父进程持有的内容）：起始函数看到标志已是 2，
  不拷数据，**改过的数据不会被冲掉**；不跑构造函数；各库的可变全局变量（含 `__tls_base`）与本线程的 TLS 块地址取父进程那一刻的值
  （随 `ForkState` 带过去，同主程序的全局变量）；登记表的锁（`ack`）清掉。
- **dlopen 的锁与 fork**：一个线程在 dlopen（持着 libc 的锁，比如构造函数正在跑），另一个线程 fork：w12 上子进程继承了一把被不存在的
  线程持着的递归锁，子进程再 dlopen 就永远等下去（实测：forkdl 的子进程被 5 秒的闹钟杀掉）。这把锁是 libc 里的 static，构造函数在导入
  返回之后仍持着它，运行时看不见、修不了；w13 的 `h5box_dl.c` 定义 musl 的 `__ldso_atfork`：fork 前持锁，父进程里放锁，子进程里重新
  做一把。于是 fork 时没有别的线程在 dlopen 里，子进程拿到完整的登记表。单线程的进程不经过它；w12 编的程序仍有这个问题。
- **execve**：新映像、新内存，登记表随之没了；运行时在每次 `load` 时新建装载器，内核放掉这个进程持有的库。
- **检查点与回滚**（`docs/snapshots.md`）只管文件系统、不含进程状态，不受影响；回滚（`processes: 'keep'`）换掉了文件也不影响已装的进程
  （内核持有内容）。

### fork 与 setjmp 跨模块：两条路

| | (i) 侧模块过 Asyncify（`prepare-wasm --side-asyncify`） | (ii) 侧模块不过 Asyncify（默认） |
| --- | --- | --- |
| 怎么做 | 能装库的主程序（导出 `__h5box_dl_registry` 的）预处理时 `asyncify-export-globals`，侧模块 `asyncify-import-globals`，共用 `__asyncify_state`/`__asyncify_data`；侧模块的每个导入都可能展开 | 侧模块每个可从外面进入的函数（导出与表项）包一层：进时记下 `h5box.side_depth`（每线程一个可变全局）的原值并加一，出时设回原值；侧模块里的 setjmp 用 `-mexception-handling -mllvm -wasm-enable-sjlj`（同 libvpx） |
| fork 穿过侧模块的帧 | 能（回调里 fork，子进程返回 7） | `side_depth > 0` 时 fork（与 vfork）得到 `ENOSYS`，记一行日志 |
| 主程序的 setjmp 在侧模块帧之上 | 照常 | 拒绝：setjmp 返回 0、不保存栈，记一行日志；之后对这个 `jmp_buf` 的 longjmp 让进程以说明结束（“setjmp() was refused”）。只做 setjmp、不跳回来的照常运行 |
| 侧模块里的 setjmp/longjmp | 用运行时的 setjmp | WebAssembly 异常；只能在本库内跳 |
| `side_depth` 的恢复 | 不计数 | 库内的 longjmp（WebAssembly 异常）越过一层包装时那层的出口不执行，上面一层的出口把计数设回它进来时的值，所以不会越积越多（原来“进加出减”的写法会，sjdepth 用例先失败后通过）；主程序的 longjmp（JS 异常）回到主程序的 setjmp 时计数清零（那时一定是 0：计数非 0 时 setjmp 被拒）；execve 的新映像从 0 开始 |
| 体积 | SQLite 侧模块 1.12 MB → 1.90 MB（+70%） | 几乎不变（每个入口一个局部变量、四条全局读写） |
| 速度 | 见第 3 条（SQLite：比 (ii) 慢 68–76%） | 与 Asyncify 无关；位置无关代码本身比编进主程序慢 4–13%（第 3 条）；包装的开销见“第 2 步”的性能 |
| 与 execve 的 JS 异常 | 无冲突（没有 catch_all） | sjlj 的降级只有 `catch $__c_longjmp`，不接 JS 异常（反汇编核对） |
| 不能做的 | 侧模块里有 C++ 异常（Binaryen 的 Asyncify 不支持从 catch 里展开：prepare-wasm 拒绝） | 侧模块帧在栈上时的 fork（例如 numpy 的回调里 `subprocess`）；跨库的 longjmp |

扩展模块里真去 fork 的极少（`subprocess` 是从 Python 代码里调，那时栈上没有扩展的帧）；setjmp 主要是 libjpeg、libpng 自己的
错误处理（在库内跳）。所以默认 (ii)，个别需要的包按包改成 (i)。没过预处理的库（既不计数也没过 Asyncify）dlopen 拒绝：它的帧在栈上时
fork 与 setjmp 的展开会走错。

### 工具链要改的

| 地方 | 改什么 | 为什么（证据） |
| --- | --- | --- |
| `wali-cc` | 加 `-shared` 模式：`-nostdlib -Wl,--no-entry -Wl,--unresolved-symbols=import-dynamic -Wl,--shared-memory -Wl,--max-memory=4294967296`，导出 `__wasm_call_ctors`、`__wasm_init_tls`、`__tls_size`、`__tls_align`、`__tls_base`，链入 compiler-rt，`-Bsymbolic`；`-fPIC` 时 `-fvisibility=default` | 现在的 `wali-cc -shared`：`--export-table`、`--export-memory` 与 `-shared` 不相容、找不到 `crt1-reactor.o`；其余见第 1 条 |
| wali-musl | 用 `-fvisibility=default` 编；定义 `__wali_printscan_enable_long_double`；dlopen 那组换成 `h5dl.c`；`pthread_cancel.o` 要的汇编标签与 `__init_tls.c` 里走不到的 `SYS_mmap2` 去掉或给桩（原型 `c/libc-gaps.c`） | 镜像的 libc 全是隐藏符号；默认可见性后静态程序的代码逐字节不变（去掉名字段后 `cmp` 相同）；不定义那个宏时 `%Lg`、`strtold` 一调就 abort，numpy 一 import 就撞上（第 8 条） |
| `prepare-wasm.mjs`（第 2 步已做） | 主程序（导出 `__h5box_dl_registry` 的）用 `asyncify-export-globals`；侧模块（有 `dylink.0` 的）先把库自己的弱定义就地绑定，再加帧计数或 `asyncify-import-globals`（`--side-asyncify`）；保留 `dylink.0`；wait 指令之后也查信号字 | Binaryen 读写 `dylink.0`（`wasm-binary.cpp` 的 `readDylink0`/`writeDylinkSection`）；弱定义见第 1 条 |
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

原型（第 2 步已由产品取代并删掉）：`dylink.ts`（解析 `dylink.0`，逐处查边界）、`loader.ts`（装载、线程、fork）、`worker.ts`（装进现有的进程 Worker，不改产品文件）、
`c/h5dl.c`（libc 一侧，w12 起是镜像的 `h5box_dl.c`）。`run.ts` 在 Node 里起 box 跑 `c/dltest.c` 的各子命令，每条 `ok`/`FAIL` 由程序自己判断（这些用例搬进了 `tests/programs/dl/` 与 `tests/integration/dl.test.ts`）。实测通过：
构造函数只跑一次、bss 由构造函数设、`lib_add`、经 `dlsym` 读写数据、三种数据重定位、`GOT.mem`/`GOT.func` 的地址相等、弱符号、
TLS 初值与写、原子操作、库里的 `printf`、`dlopen(NULL)`、`RTLD_LOCAL` 的库不进 `RTLD_DEFAULT`、再次 dlopen 同一句柄且不重跑构造函数、
缺符号与缺文件的 `dlerror`、`DT_NEEDED`（`libuse.so` 经 `$ORIGIN` 带出 `libdep.so`，只装一次）、`RTLD_GLOBAL`、跨库的 `GOT.func`。
装 1.1 MB 的 SQLite 侧模块 9–12 ms（工作站，Node，含读文件与编译）。

接口见“设计”的“C 一侧”；产品的做法与原型的差别见“第 2 步”。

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

产品里（第 2 步）同一个用例照过，另加：别的线程在算、在睡、在 `read` 里时 dlopen（`busy`）；66 个线程都在等时 dlopen
（`many`，超过登记表的 64 格：握手不在登记表里了）；线程在 wait 指令里等时 dlopen 只等 2 秒、它醒来后先追上再用（`spinwait`）；
线程在库的循环里时来信号（`sigloop`）。

### 5. fork 之后

`dltest fork`：父进程装库、把库里的 `lib_data` 改成 1234、库里的 TLS 改成 55，fork；子进程读到 1234 与 55，`lib_add(1,2)` 得 1237，
改成 7 后读回 7，构造函数计数仍是 1（没重跑），还能再 dlopen 别的库（`libuse.so`）；父进程的仍是 1234。做法见“设计”的 fork 一段。
`dltest exec`：装库后 execve `/bin/echo` 照常。检查点不涉及进程，只有“文件被换掉”这一点有牵连（同上）。产品里另有：孙进程用子进程
装的库；另一个线程正在 dlopen 时 fork（w13 起子进程能 dlopen，见“设计”）；库文件装上之后被改、被删、换成新文件，之后起的线程、fork 的
子进程仍用装上的那份，新进程拿到新文件（`replace`）。

### 6. 上限与记账

- 库的数据经 `mmap` 要来，与别的匿名映射一样计入 `Mm.usedBytes`，受 RLIMIT_AS/DATA、box 与命令的内存上限约束（检查都在 `Mm.limit`
  这一个入口）；超了 dlopen 失败、`dlerror` 写明 `no memory for its data (… errno 12)`，进程不受影响。TLS 块按线程从页里分（产品里同一线程的
  各库挤在一页里，不够再要一页），同样经 `mmap`，线程退出时还回去（`munmap`）；要不到时 dlopen 失败，说 `no memory for its thread-local data`。实测（`dltest vm`，SQLite 侧模块的 `memorySize` 是 57,784 字节）：dlopen 前 VmSize/VmRSS 1296 kB，之后 2434 kB
  （按页取整的那段数据，加上内核持有的 1,104,174 字节的文件，见下一条）；命令的内存上限设成“dlopen 之前的用量加文件大小加 16 KiB”时，
  dlopen 失败、`dlerror` 是 `no memory for its data (57784 bytes, errno 12)`；只加 16 KiB 时在读文件那一步就失败：
  `no memory to hold the file (errno 12)`。两种程序都照常往下走。
- 内核为进程持有的库文件内容也计入它的内存（“设计”的“内核持有库”）：反复改写文件再换个名字 dlopen 的程序，持有的内容到上限就
  `ENOMEM`，文件系统的用量不变也挡得住（`dltest refill`：每次 4 MiB，命令上限 20 MiB 时装 3 个后失败；原来装满 63 个、252 MiB 才停）。
- **不计入的**：编好的 `WebAssembly.Module`（引擎的代码空间）与 JS 一侧的登记，同主程序的模块一样不计。
- **dlclose 不卸载**：musl 自己的 `dlclose` 也不卸载；WebAssembly 里实例的函数仍在别的线程的表里、可能还在栈上，卸载要所有线程配合，
  得不偿失。只减引用计数，`RTLD_NODELETE` 等于默认行为。登记表的格子也不还：同一个文件再开得到原来那项，不同的文件一直装下去会满（第 7 步）。

### 7. CPython

调研时原型的改动（`python/build-python-dl.sh`、`trampoline.py`，第 3 步做成产品后删掉；产品的做法、与原型的差别和数字见“第 3 步”）：

- `ac_cv_func_dlopen=yes`、`ac_cv_lib_dl_dlopen=yes`：`DYNLOADFILE=dynload_shlib.o`，`import` 能装 `.so`。
- `LINKFORSHARED=-Wl,--export-dynamic -Wl,--growable-table -Wl,--whole-archive <默认可见性的 libc> -Wl,--no-whole-archive`（w12 起就是
  `LINKFORSHARED=-rdynamic`）。CPython 的 `PyAPI_FUNC` 本来就是 `visibility("default")`，所以它自己不用改。
- `CC=wali-cc-dl`（调研时的外挂包装，w12 起是 `wali-cc` 自己；`LDSHARED='$(CC) -shared'`、`CCSHARED=-fPIC` 是 configure 对 Linux 的默认）。标准库的 88 个模块仍静态编入
  （configure 对 `wasm32` 一律 `MODULE_BUILDTYPE=static`），启动不多装任何 `.so`。
- **后缀与平台**：`EXT_SUFFIX=.cpython-314.so`、`sysconfig.get_platform()` 是 `linux-wasm32`、`SIZEOF_VOID_P` 4、`SIZEOF_LONG` 8
  （configure 的 `Misc/platform_triplet.c` 对 wasm32 Linux 给不出三元组，所以 SOABI 没有平台部分）。没有平台部分的 SOABI 不安全：
  同一台机器上不同 ABI 的扩展会互相顶替。建议给 configure 补一个三元组（例如 `wasm32-linux-muslwali`，`EXT_SUFFIX` 成
  `.cpython-314-wasm32-linux-muslwali.so`），wheel 的平台标签也要单独一个（见“要拍板的事”）。第 3 步照此做了。
- **给交叉编译用的 sysconfig**：构建产出 `python3-dev.tar.gz`（头文件、`config-3.14`、`_sysconfigdata_*.py`）。编扩展时在构建机上用
  同版本的原生 Python 加 `_PYTHON_SYSCONFIGDATA_NAME`/`PYTHONPATH` 指向目标的 sysconfig，再给它一个 `include/` 换成目标头文件的前缀副本
  （crossenv 的做法；`python/build-numpy.sh` 的 `target-python.sh`）：`EXT_SUFFIX`、`get_platform()`、头文件都是目标的。第 3 步做成了
  `tools/toolchain/python-cross.sh`。

- **调用跳板**（`python/trampoline.py`）：`regex` 的 `pattern_groupindex(PyObject *self)` 只有一个参数，却登记成 getter（两个参数）；
  x86 上无害，这里 `call_indirect` 比对签名失败，进程以 `null function or function signature mismatch` 结束（陷在 `getset_get`，用没去名字的
  `python3.wasm` 查到的）。CPython 对这类强转在 Emscripten 上有调用跳板（`Include/internal/pycore_emscripten_trampoline.h`，只在
  `__EMSCRIPTEN__ && PY_CALL_TRAMPOLINE` 时启用，盖住 `PyCFunction` 调用与 getter、setter）。原型改写了这个头文件的另一支：表下标在
  `__h5box_dl_side_start`（装载器设的“库的第一个表格”）之后的函数经运行时的导入 `h5box.call_side` 从 JS 调（JS 调用时少的参数补 0、多的丢掉），
  解释器自己的函数照旧直接调。改后原型的 `regex` 用例通过。代价：调用库函数时多一次 JS 往返；栈上有 JS 帧（(i) 的库要主程序把
  `h5box.call_side` 当成可展开的导入，第 3 步补上）。原型只改对了 getter、setter：`pycore_object.h` 对非 Emscripten 又定义了一遍
  `_PyCFunction_TrampolineCall` 与 `_PyCFunctionWithKeywords_TrampolineCall`（后定义的直接调用生效），`PyCFunction` 的调用点其实没盖住；
  第 3 步的补丁两处一起改，每个调用点都有测试。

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
lapack_lite）、不做 SIMD 分派；原型里有两处不能直接上线的改动：C++ 的 throw 改成 abort，libc 打开 long double 的格式化（w12 起镜像的 libc 就带）。
下面是原型的配方（`python/build-numpy.sh`，第五到第十批一步步走通；第 4 步做成了 `tools/toolchain/wheels/numpy.sh`，原型脚本已删，
产品与原型的差别见“第 4 步”），撞到的：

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
  Python 一层先挡了）会让进程中止而不是抛异常。上线要么做成正经补丁（返回错误码），要么等第 5 步的 C++ 异常（第 4 步做成了钉在版本上的
  `numpy-noexcept.patch`，逐处的结论见“第 4 步”）。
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
- **PyO3/maturin**（第 6 步做了）：`maturin build --target <json>` 走不通（maturin 不认 wasm32 的 Linux），`PYO3_CROSS_LIB_DIR` 也不用；
  做法是 maturin 照构建机的样子跑、cargo 编目标定义的一份改了名字的副本、PyO3 读写好的 `PYO3_CONFIG_FILE`。panic 只能 abort（PyO3 把
  panic 变成 Python 异常靠 `catch_unwind`，abort 时进程直接结束）；cryptography 另要 OpenSSL 与 cffi（“各包在哪一步之后可用”）。

### 10. C++ 异常

几条路（matplotlib、pandas 的部分 Cython C++ 代码、pybind11 写的扩展都要）：

1. **WebAssembly 异常（推荐，第 5 步做了）**：`-fwasm-exceptions` 编，libunwind 用 LLVM 的 `Unwind-wasm.c`，libc++abi 打开异常。实测：同一份 LLVM 23.1.4
   源码按镜像的配置加 `LIBCXX_ENABLE_EXCEPTIONS`、`LIBCXXABI_ENABLE_EXCEPTIONS`、`LIBCXXABI_USE_LLVM_UNWINDER`、`LIBUNWIND_HIDE_SYMBOLS`
   编得出（不加最后一个时 `Unwind-wasm.c` 用 `__declspec`、编不过：wasm 既不是 ELF 也不是 Mach-O）；原型的 `cxxexc.cpp` 在 box 里：类型匹配的
   catch、`catch (...)` 后 rethrow、异常穿过有析构函数的帧，全过（Node）。
2. **Emscripten 那样的 JS 异常**（`invoke_*` 包装经 JS 抛接）：要 LLVM 的 Emscripten 降级与一套 JS 运行时，且 Asyncify 展开不过 JS 帧。不推荐。
3. **不要异常**（现状）：`-fno-exceptions`，会 throw 的代码编不过。

与 execve、longjmp 的 JS 异常的冲突（反汇编与实测）：C++ 的 `catch (T)` 与 `catch (...)` 都降成 `catch $__cpp_exception`，
**不接** JS 异常；但带析构函数的帧的清理块是 `catch_all` + `rethrow`，**接**。所以原型的 `cxxexc exec` 在 execve 时先打印了两个析构函数的输出，
然后才是新程序的 `exec done`：exec 时旧映像里的析构函数会跑（Linux 不会）。一般无害，但析构函数可能写文件、`std::thread` 的析构
在线程还可 join 时调 `std::terminate`。与 Asyncify：Binaryen 不支持从 catch 块里展开（第 5 步查清了会怎样、怎样挡）。

两条解法：JS 抛出的普通对象、`Error`、JS 造的 `WebAssembly.Exception` 都被 `catch_all` 接住，而**陷阱的 `RuntimeError` 被 JS 接住、再抛出后
仍穿过 `catch_all`**——Node 22.23、Chromium 153、Firefox 155、WebKit 26.6 四者结果相同；所以 execve 与 longjmp 改用“一个陷阱造出来的错误
对象”展开（原因记在运行时自己的变量里），就不会触发 C++ 的清理块与 Rust 的展开（(a)）。另一条与引擎无关的路是 execve 不展开：新映像
在新 Worker 里起（(b)），longjmp 仍要展开，只能靠前一条。第 5 步用 (a)，验证与理由见那一节。

### 11. 安全与健壮

`dltest errors` 对下面每个文件 dlopen，全部被拒、`dlerror` 有说明，进程照常往下跑（实测；产品里的说法，`tests/integration/dl-cases.ts`
逐条核对，三种浏览器也跑）：

| 文件 | dlerror |
| --- | --- |
| 不存在 | `cannot open shared object file: No such file or directory` |
| 目录 | `not a regular file` |
| 文本文件 | `not a WebAssembly module` |
| 普通程序（无 `dylink.0`） | `not a shared library (no dylink.0 section)` |
| 截短到 1000 字节 | `invalid module: section out of bounds` |
| `dylink.0` 要 2 GiB 内存 | `asks for 2147483648 bytes of memory` |
| 代码段里每 3 个字节翻一个、共 22 个 | `invalid module: WebAssembly.Module(): expected 14 bytes, fell off end @+2412`（引擎的校验） |
| 没过 Asyncify、却调 setjmp 的库 | `uses setjmp() but did not go through Asyncify (prepare-wasm --side-asyncify)` |
| 没过预处理的库（不计帧、没过 Asyncify） | `not prepared for h5box (tools/prepare-wasm.mjs)` |
| `dylink.0` 列了 16 个 needed | `dylink.0 lists 16 needed libraries (at most 15)` |
| 导入没人定义的符号 | `undefined symbol: does_not_exist_anywhere` |
| 导入的签名与主程序的导出不同 | `WebAssembly.Instance(): Import #2 "env" "main_func": imported function does not match the expected type`（引擎的说法，各家不同） |
| C++ 库没带 libc++ | `undefined symbol: …basic_string…, _Znwj …`（列前 5 个） |

装载路径上的边界：

- 只信 `WebAssembly.Module` 的校验：模块字节由引擎完整校验，装载器自己读的只有 `dylink.0` 与段头（`dylink.ts` 每个长度、LEB 都查边界，
  `memorySize` ≤ 1 GiB、`tableSize` ≤ 2^20、对齐 ≤ 2^16、名字 ≤ 4096 字节）；文件 ≤ 256 MiB（`file too large`）；路径 < 256 字节
  （`path too long`）；依赖 ≤ 15、嵌套 ≤ 16 层（`libraries need each other more than 16 deep`）；库 ≤ 255 个（`more than 255 libraries are loaded`；d7l 之前的 libc 编的程序 ≤ 63 个，第 7 步）。
  线程个数不受登记表限制（产品里握手在内核）。这些上限 `tests/integration/dl.test.ts` 逐个碰到。
- 资源：每个库的内存从 `mmap` 来（受上限），表的增长有 `tableSize` 的上限；编译在调 dlopen 的线程里同步做（大库会卡住这个线程，
  但不卡内核）。编好的模块由内核持有、按内容 id 发给之后的线程与进程（“设计”的“内核持有库”）。
- 侧模块与主程序同在一个沙箱（同一块线性内存）里，库能读写进程的一切，这与 Linux 一样，不是新的越界：边界仍是 WebAssembly 与内核。
  登记表在进程内存里，程序写坏它只会让自己的 dlopen 失败或进程结束（运行时读它时查范围）。
- 侧模块直接导入 `wali.*`：交给运行时自己的实现，与主程序的同一套检查。

### 12. 退路：把常用扩展静态编进更大的解释器

实测一个（第十批）：同一个带动态装载的解释器，经 `Modules/Setup.local` 再把 `regex` 的 C 部分静态编进去（原型 `build-python-dl.sh` 的
`H5DL_SETUP_LOCAL`：把一个目录里的 `Setup.local` 与源码拷进 `Modules/`；脚本随第 3 步删了，要重做就在 `build-python.sh` 的 configure 前
加这几行），与把它当侧模块装比：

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
| 2 运行时装载器（已做，见下） | `src/runtime/dl.ts`、`dylink.ts`（由原型来）；`process.ts`（`load` 后挂上、导入前后的 `in_call` 与追赶、`signal_poll`、fork 的状态、`side_depth` 拒绝、线程退出）；`wali/syscalls.ts`（四个导入）；内核记每个进程装过的库并缓存编好的模块，经 `StartMessage` 给新线程与子进程（省重读重编，文件被换掉也不受影响）；`workerpool.ts`（装过带异常标签的库的 Worker 不复用）；`tools/prepare-wasm.mjs`（主程序导出 Asyncify 状态、侧模块的两种做法） | `tests/programs/dl/`（在镜像里编、提交产物，同 `musl-hello.wasm`）与 `tests/integration/dl.test.ts` 跑原型的全部用例；浏览器步骤在 Chromium、Firefox 过，WebKit 记录；没有登记表的程序行为与开销不变（`wrap` 里只多一次判断，量 `/opt/tests/bench`） | 4–5 天 |
| 3 Python 带动态装载（已做，见下） | `build-python.sh`（dlopen、`LINKFORSHARED`、调用跳板 `patches/python-wali-trampoline.patch`、平台三元组补丁让 `EXT_SUFFIX` 带 `wasm32-linux-muslwali`、产出 `python3-dev.tar.gz`）；`tools/toolchain/python-cross.sh`（目标解释器的包装：sysconfig、头文件，给 setuptools、meson、maturin 用）；`tests/integration/python.test.ts` | 现有 Python 用例全过；新用例 import 提交在夹具里的 `xxlimited`、`regex`、`markupsafe`（plain 与 Asyncify 两种），线程、fork、subprocess；体积与启动时间写进本文 | 2–3 天 |
| 4 wheel 的构建与发布（regex、markupsafe、PyYAML、numpy、pandas、Pillow、lxml 已做，见下） | `tools/toolchain/wheels/`（每包一个配方：钉版本与 sha256、从 sdist 交叉编译、侧模块预处理、打 wheel）；`tools/wheels.mjs`（校验、重打、静态索引）；`mkrootfs --wheels` 按清单装进镜像（分发方式已定，镜像的 `pip.conf` 不加索引） | 每个包在 box 里装好后跑一小段它自己的用法（numpy 的 `np.test()` 子集等） | 纯 C 的包每个 0.5 天；numpy 2–3 天；pillow、lxml 各 1–2 天（带第三方 C 库）；pandas 见“各包在哪一步之后可用” |
| 5 C++ 异常（已做；kiwisolver、contourpy、matplotlib 已做，见下） | 镜像加带 WebAssembly 异常的 libc++abi、libunwind（PIC 一份）；`wali-c++` 的 `-fwasm-exceptions` 模式；execve 与 longjmp 的展开不再触发清理块（陷阱错误对象，或 exec 换 Worker，先在三种浏览器上试） | `cxxexc` 在三种浏览器里：抛接全过、exec 时不跑旧映像的析构函数；pybind11 写的小扩展 import 成功 | 3–4 天 |
| 6 Rust 扩展（已做，见下） | maturin/PyO3 的交叉编译配方（`side-target.json`、`PYO3_CROSS_LIB_DIR`）；panic 先 abort | pydantic-core、jiter 在 box 里 import 并跑一段验证 | 2–3 天 |
| 7 一个进程 255 个库（已做，见下） | `patches/wali-musl-dlopen.patch`（登记表 256 格）；`src/runtime/dl.ts`（格数从登记表读、重放时表一次长够）；`src/kernel/dl.ts`（留给下一个进程的库 256 份）；重编 `python3.wasm` 与 `dltest.wasm` | 200 个以上的库各调一次、线程与 fork 照用、第 256 个被拒；四个包的扩展全部 import；旧 libc 编的程序仍是 63 个 | 1 天 |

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
- 运行时先给四个导入一个“不支持”的实现（`src/runtime/wali/syscalls.ts`），`tests/programs/bin/dl/musl-dl.wasm` 在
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

### 第 2 步：运行时装载器（已做）

做法写在“设计”各节（C 一侧、运行时一侧、线程、内核持有库、fork、两条路）。与上表的计划和原型不同的地方：

- **线程的握手在内核里**（`dl_sync`），不在登记表里：用通道的状态字判断线程在不在系统调用里、用内核本来就写的信号字叫它进来、用它发过的
  调用数当回执。登记表的线程格不用了，没有 64 个线程的上限（`many` 用 66 个）。原型超时只记日志；这里 2 秒后记日志、dlopen 照常返回，
  落下的线程的信号字一直留着直到它发调用（“设计”的“线程”）。
- **wait 指令之后也查信号字**（计划里没有）：线程在 `memory.atomic.wait32` 里等（不经 futex），dlopen 等满 2 秒后返回，它醒来、读到新库的
  函数指针就调，原来会陷入（`table index is out of bounds`，`spinwait` 先这样失败）；prepare-wasm 在每条 wait 指令之后加一次信号字的检查，
  它便先追上再用。
- **内核持有库**（原型按路径重读、核对哈希）：内容与模块都在内核；编译仍在调 dlopen 的线程里（同步，浏览器里没有别的办法拿到模块），
  编好 post 给内核。登记表每项的 `pad` 记内容 id。内核持有的内容计入进程的内存（审查时补上：原先不计，程序反复改写文件再换名字
  dlopen，内核里能越积越多，内存上限挡不住）。
- **导入的查找范围按装的时候定**（审查时补上）：原先重放用的是重放那一刻各库的 mode，库被提成 `RTLD_GLOBAL` 之后才起的线程、fork 的
  子进程重放更早装的库时会把它放进查找范围，同一个导入在各线程绑到不同的定义；每线程缓存的 mode 也让别的线程做的提升在本线程的
  `dlsym(RTLD_DEFAULT)` 与之后装的库里看不到。现在名次与范围记在登记表里（每项的 `hash`、登记表的 `pad`），各处都读登记表。
- **帧计数设回原值**：原型的包装进时加一、出时减一，库内的 longjmp（WebAssembly 异常）越过一层经函数表调的函数时那层的减一不执行，
  计数越积越多，之后 fork 一律 `ENOSYS`（`sjdepth` 用原型的做法预处理时失败：`fork: Function not implemented`）。改成进时记下原值、出时设回。
- **主程序的 setjmp 被拒时**返回 0、不保存（原型抛错结束进程），对它 longjmp 时进程以说明结束；只 setjmp 不跳回的照常运行（`sjrefuse`）。
- **没预处理的库拒绝**（原型照装，它的帧在栈上时 fork 会走错）。
- **dlopen 的锁与 fork** 要改 libc：出了 `h5box-toolchain:w13`（“设计”的“fork、execve、检查点”）。
- 第 0 项按需提交：第一次 dlopen，或第一次要主程序里某个不在表里的函数的地址的 dlsym（`musl-dl` 的 `dlsym(dlopen(NULL), "printf")`）；
  dlsym 不持 libc 的锁，所以提交第 0 项在登记表的 `ack` 上加锁，并照样握手。
- `dlsym(handle)` 只看这个库与它的依赖（原型先看各 `RTLD_GLOBAL` 库，同 musl、glibc 的是现在这样）；同一份内容换个路径 dlopen 得到已装的那项。
- `h5box.call_side`（CPython 的调用跳板，第 3 步要用）已进产品：`run-python.ts` 跑在产品的运行时上要它。
- 原型的 `loader.ts`、`dylink.ts`、`worker.ts`、`prepare.mjs`、`run.ts`、`build.sh` 与搬走的 `c/` 用例删掉；`python/`、`rust/`、`probes/`、
  `build-cxx.sh`（带异常的 libc++，第 5 步）留着，`run-python.ts` 改成跑在产品的运行时上。

验收：

- 用例：`tests/programs/dl/`（一个 `-rdynamic` 主程序 `dltest.c`，33 个子命令；23 个库，C、C++、Rust、SQLite），怎样编写在
  `build.sh` 的开头（C 在 `h5box-toolchain:w13`，Rust 在 `h5box-toolchain-rust:w12`）。`tests/integration/dl.test.ts` 34 条：原型 `run.ts`
  的全部用例，另加解析次序、查找范围按装的时候定（之后起的线程、追上的线程、fork 的子进程，别的线程做的提升）、`LD_LIBRARY_PATH`、
  别的线程在算/在睡/在 `read` 里、66 个线程、在 wait 指令里等的线程、库的循环里来信号、另一个线程在 dlopen 时 fork、`side_depth` 的
  恢复与拒绝、execve、库文件被改/删/换、第 11 条的坏文件表、内存上限（数据与文件内容各自 errno 12，fork 的子进程、失败的装载、退出）、
  装载失败时数据的映射整段还回、`dl_read` 的长度、库个数、嵌套、路径长度、文件大小的上限、Worker 复用的账、内核持有库（按统计数核对
  编译与重放的次数）。单元：`dylink.test.ts` 8 条、`prepare-side.test.ts` 10 条。`musl.test.ts` 的 `musl-dl` 改成装载器在了之后的输出。
- 体积：`tests/programs/bin/dl/dltest.wasm` 链接产物 772,989 字节、预处理后 813,381（它与 `musl-dl.wasm` 不进镜像，测试自己放进盒里）；23 个库预处理后合计 2,139,982（SQLite 1,104,174、
  Rust 956,080、其余 21 个合计 79,728）；`musl-dl.wasm` 在 w13 上重编，743,789。
- 浏览器步骤 `78-dl`（装库并调用、依赖、线程、fork、fork 的拒绝、库内的 longjmp、SQLite、坏文件表，另量 Worker 里同步编大模块与表增长）
  三家全过，数字与差别在 [architecture.md](architecture.md) 的“浏览器差异”。
- 工作站整套回归（53ff5b2，`results/d2-dl-loader-53ff5b2-1120-201921`）：类型检查过；单元 569/0；集成 950/0（跳过的 2 条与 `main` 相同）；
  Chromium 305/0；Firefox 303/0；不带程序包的 Chromium 129/0；WebKit 300/1（照例的 600 个进程一步，`ENOMEM`，只作记录）。上一轮
  （3b23d6c）Firefox 的内容进程在 `12-worker-reuse` 崩过一次（缺口 9，见 [testing.md](testing.md) 的失败归类），其余各道相同。
  审查补过之后（d23e434，`results/d2-dl-loader-d23e434-1120-214550`）：类型检查过；单元 569/0；集成 955/0（跳过 2）；Chromium 305/0；
  Firefox 303/0；不带程序包的 Chromium 129/0；WebKit 299/2（600 个进程一步，与 `56-lite` 一步 `page.goto` 超时 1 次，只作记录）。
  中间的 0551e21 一轮集成有 1 条是 Python 用例自己的竞争（已修），WebKit 卡在 `73-ffmpeg-webcodecs`、没有再现（都见 testing.md）。
- `prototypes/dynamic-loading/run-python.ts` 跑在产品的运行时上（w13 重编的 Python、三个扩展与 numpy）：14 条过，numpy 在 plain 与
  `--side-asyncify` 两种预处理下都 import 并算对。

性能（Node 宿主；工作站：AMD Ryzen 9 7900、Node 22.23.5、限 16 个线程，三遍的范围；本机：4 核 Xeon 2.1 GHz、Node 22.23.4，同时有
别的负载，只作参照，调用的开销取后两遍；dlopen 的用时取自内核统计的 `dl.open`、`dl.compile`、`dl.replay` 三段）：

- **没有登记表的程序**（现在所有已发布的程序）：系统调用路径上只多 `wrap` 里一次 null 判断，内核算信号字时多问一次 `poked()`。
  `/opt/tests/bench`（工作站，改动前 03d19a6 与改动后交替各跑 15 遍，中位数，前 / 后）：系统调用往返 1437 / 1386 ns，`write` 1 字节
  442 / 439 ns，文件写读 936 / 963 MiB/s，管道 917 / 878 MiB/s，fork+exit+wait 762 / 716 µs，差别都在遍与遍的起伏之内。

| 项目（`dltest calls`，各 3,000,000 次） | 工作站 | 本机 |
| --- | --- | --- |
| 主程序里经函数指针调一个小函数 | 2.3 ns | 2.6–2.8 ns |
| 主程序 → 库，默认（带 `side_depth` 的包装） | 6.8–8.5 ns | 3.5–3.6 ns |
| 主程序 → 库，同一个库去掉包装 | 2.7 ns | 2.5 ns |
| 一次 `strlen`（23 字节）：在主程序的循环里 / 在库的循环里（库 → libc 经导入；库带包装 / 去掉包装） | 5.7–6.0 / 6.0–6.5 / 6.0–6.1 ns | 7.3–8.2 / 9.3–9.5 / 6.4–8.1 ns |

| 项目（每次 dlopen 都在一个新进程里，含第 0 项） | 工作站 | 本机 |
| --- | --- | --- |
| dlopen 小库（libbasic，3 KB）：第一次（其中编译）/ 别的进程再装（模块从内核来） | 4.3–6.7（1.5–2.2）/ 2.9–3.4 ms | 6.6–10.7（2.3–3.1）/ 4.1–6.5 ms |
| dlopen 大库（SQLite，1.1 MB）：第一次（其中编译）/ 别的进程再装 | 4.2–5.8（1.6–3.0）/ 2.4–3.2 ms | 10.1–12.7（5.5–6.0）/ 5.2–6.8 ms |
| SQLite 库里的负载 `sqlbench(20000)`：第一次 / 之后 | 37–66 / 35–44 ms | 126–149 / 49–90 ms |
| dlopen 时已在跑的线程追上一个库：自己编 + 重放 | 1.6–1.7 + 3.7–4.5 ms | 3.1–5.2 + 9.2–13 ms |
| 之后起的线程，每个重放（模块从内核来） | 1.9–2.1 ms | 4.0–5.8 ms |
| 66 个线程都在等时 dlopen 本身 / 每个线程回来时的重放 | 2.3–3.4 / 3.1–3.9 ms | 4.4–8.1 / 7.2–7.4 ms |
| 3 个线程在算、在睡、在 `read` 里时 dlopen（含叫醒在算的那个） | 6.4–6.5 ms | 10.8–11.4 ms |

- 重放的大头是第 0 项：同一个 Worker 第一次跑这个程序的线程时要把主程序的表（1,651 格）与导出（1,600 多个）走一遍（约 2 ms），
  之后按 `WebAssembly.Module` 记在 Worker 里，只剩给 1,570 个导出函数放进表的 0.5–0.7 ms；库本身每个约 1–1.5 ms（实例化与表、TLS 块）。
- V8 的同步编译几乎只做校验（1.1 MB 的 SQLite 1.6–3 ms），编译的代价到函数第一次被调时才付（SQLite 的负载第一次明显慢）。
- 包装的开销：工作站上每次从外面进库多 4–6 ns，本机约 1 ns（同一版 V8，CPU 不同；原因没查）。一来一回调很小的库函数时看得出，
  库里的循环、库调 libc 不受影响。

### 第 3 步：Python 带动态装载（已做）

发布的 `python3.wasm` 能 `import` 编成侧模块的 C 扩展；标准库的模块仍编在解释器里（那时 88 个，加了 bz2、lzma、zstd 之后 91 个），
启动时不装任何库。用法（怎样的扩展能用、
怎样交叉编译一个）写在 [toolchain.md](toolchain.md) Python 一节的“C 扩展”。

- **构建**（`tools/toolchain/build-python.sh`，镜像 `h5box-toolchain:w13`）：`ac_cv_func_dlopen=yes`、`ac_cv_lib_dl_dlopen=yes`
  （`dynload_shlib.c`），`LINKFORSHARED=-rdynamic`，另出 `python3-dev.tar.gz`（头文件、`config-3.14-wasm32-linux-muslwali/`、
  `_sysconfigdata__linux_wasm32-linux-muslwali.py`，给构建机用，不进盒里）。
- **平台**（`patches/python-wali-platform.patch`）：`Misc/platform_triplet.c` 给 wasm32 Linux 一个三元组 `wasm32-linux-muslwali`
  （与 `wali-cc --print-multiarch` 相同，configure 两者要一致），于是 SOABI 是 `cpython-314-wasm32-linux-muslwali`，
  `importlib.machinery.EXTENSION_SUFFIXES` 是 `['.cpython-314-wasm32-linux-muslwali.so', '.abi3.so', '.so']`，`sys.implementation._multiarch`
  同三元组；`sysconfig.get_platform()` 在盒里（`os.uname()` 说 `wasm32`、`_multiarch` 是这个三元组时）给 `linux-wasm32-wali`，交叉编译时
  由 `_PYTHON_HOST_PLATFORM` 给同一个值。pip 26.2.2 自带的 packaging 算出 48 个标签，平台只有 `linux_wasm32_wali` 与 `any`，
  前三个是 `cp314-cp314-linux_wasm32_wali`、`cp314-abi3-linux_wasm32_wali`、`cp314-none-linux_wasm32_wali`（manylinux、musllinux
  的判断读解释器的 ELF 头，Wasm 文件读不出，一个也不给）。setuptools 84.2.1 经 `python-cross.sh` 打出的 wheel：
  `h5ext-1.0-cp314-cp314-linux_wasm32_wali.whl`、`xxlimited-3.14.10-cp313-abi3-linux_wasm32_wali.whl`、
  `regex-2026.11.19-cp314-cp314-linux_wasm32_wali.whl`、`markupsafe-3.0.4-cp314-cp314-linux_wasm32_wali.whl`。
- **调用跳板**（`patches/python-wali-trampoline.patch`）：做成补丁而不是构建时的改写脚本：同别的 `python-*.patch` 由同一个循环打上，审的是
  diff，上游改了上下文时 `patch` 当场失败（改写脚本得自己写断言），而且要改两个文件。`pycore_emscripten_trampoline.h` 加 WALI 一支：
  四个调用宏换成 static inline 函数（参数有类型、函数指针不求值两次），函数的表下标不小于 `__h5box_dl_side_start` 时经
  `h5box.call_side` 从 JS 调（少的参数补 0、多的丢掉、没有返回值当 0），否则直接调；`pycore_object.h` 对非 Emscripten 的重复定义
  对这个目标去掉。盖住的调用点与 Emscripten 上相同，每个都有一个类型不对的函数在测（`tests/programs/py/h5ext.c`，
  `python-ext-cases.ts` 的“every call site”一组，plain 与 Asyncify 两种）：

| 调用点（CPython 3.14.10） | 调的是 | 测试里类型不对的写法与调法 |
| --- | --- | --- |
| `cfunction_vectorcall_NOARGS`（`Objects/methodobject.c`） | 模块函数，`METH_NOARGS` | `noargs` 只声明 `self`；`operator.call(h5ext.noargs)` |
| `cfunction_vectorcall_O`（同上） | 模块函数，`METH_O` | `meth_o` 声明三个参数；`operator.call(h5ext.meth_o, 1)`（缺的第三个是 NULL） |
| `cfunction_call`（同上），`METH_VARARGS` | 模块函数 | `varargs` 声明三个参数 |
| `cfunction_call`，`METH_VARARGS \| METH_KEYWORDS` | 模块函数 | `keywords` 只声明两个参数（关键字参数丢掉） |
| `method_vectorcall_NOARGS`（`Objects/descrobject.c`） | 方法 | 静态类型 `Static`、堆类型 `Heap` 的 `noargs`；`operator.call(T.noargs, o)` |
| `method_vectorcall_O`、`_VARARGS`、`_VARARGS_KEYWORDS`（同上） | 方法 | 两种类型的 `meth_o`、`varargs`、`keywords` |
| `getset_get`（同上） | getter | `value` 的 getter 少 closure（`regex` 的 `Pattern.groupindex` 就是这样） |
| `getset_set`（同上） | setter | `value` 的 setter 少 closure；`o.value = 41`、`o.value += 1` |
| `_PyObject_MakeTpCall`（`Objects/call.c`） | `tp_call` | 两种类型的 `tp_call` 少关键字参数；`o(1, k=2)` |
| `_CALL_BUILTIN_O`（`Python/bytecodes.c`，特化的指令） | 模块函数，`METH_O` | 循环里 `h5ext.meth_o(i)`，`dis.get_instructions(…, adaptive=True)` 核对特化成了 `CALL_BUILTIN_O` |
| `_CALL_METHOD_DESCRIPTOR_O`（同上） | 方法，`METH_O` | 循环里 `o.meth_o(i)`，核对 `CALL_METHOD_DESCRIPTOR_O` |
| `_CALL_METHOD_DESCRIPTOR_NOARGS`（同上） | 方法，`METH_NOARGS` | 循环里 `o.noargs()`，核对 `CALL_METHOD_DESCRIPTOR_NOARGS` |

  不在跳板里（Emscripten 上也不在）：`METH_FASTCALL`（含 `| METH_KEYWORDS`、`METH_METHOD`）、类型槽（`tp_repr`、`nb_*` 等）、模块槽、
  库之间经 PyCapsule 的调用：类型要对（夹具里 `add`、`module_counter`、PyCapsule 都是对的，照常）。
- **交叉编译**：`tools/toolchain/python-cross.sh` 是原型 `build-numpy.sh` 里 `target-python.sh` 的产品版：复制构建机的同版本 Python，
  换上目标的头文件，以目标的 sysconfig 数据（其中 `/usr/…` 的路径改成副本里的，setuptools 按 `INCLUDEPY` 找头文件）与平台运行；
  另有 `build-python3`（构建机自己的样子）给要原生代码的工具。夹具（`tests/programs/py/build.sh`）就是用它加 setuptools 编的 wheel。
- **夹具**：`tests/programs/py/` 的 `h5ext.c`（上表的写法，另有模块状态与多阶段初始化、静态与堆类型、PyCapsule（另一个库也能经它调）、
  第二个名字 `h5ext_alias`、扩展自己起线程经 `PyGILState_Ensure` 回调解释器）、`h5abi.c`（为 32 位 `long` 的 ABI 写的，导入
  `PyLong_AsLong` 的类型与解释器的导出不符）与 CPython 的 `Modules/xxlimited.c`（limited API，`xxlimited.abi3.so`）；产物
  `tests/programs/bin/py/plain/`（默认，不过 Asyncify）与 `async/`（`--side-asyncify`）。

与原型和计划不同的地方：

- **跳板盖住了全部调用点**：原型只改了 `pycore_emscripten_trampoline.h`，而 `pycore_object.h` 对非 Emscripten 又定义了
  `_PyCFunction_TrampolineCall` 与 `_PyCFunctionWithKeywords_TrampolineCall`（直接调用，后定义的生效），原型其实只盖住了 getter、setter。
- **Asyncify 的扩展经跳板**：`h5box.call_side` 加进 `tools/prepare-wasm.mjs` 的 `ASYNCIFY_IMPORTS`（原型没有）：(i) 的扩展回调 Python 再
  fork 时，展开要穿过跳板的 JS 帧，主程序的这个调用点原来不当它会展开，进程以 `unreachable` 结束；现在父子进程都照常（(ii) 照旧
  `OSError: [Errno 38] Function not implemented`）。只有导入它的程序（带动态装载的 python3）受影响。
- **OpenSSL 以 `-fvisibility=hidden` 编**：`linux-generic32` 用 `-fPIC` 编，`-rdynamic` 的解释器原来把它的约 3500 个函数都导出
  （原型多出的 0.7 MB 就是它）；隐藏后链接产物小 721,980 字节、预处理后小 1,268,941 字节。
- **`SYS_membarrier` 回 `ENOSYS`**（`src/runtime/wali/syscalls.ts`）：`-rdynamic` 链进整份 libc，musl 的 `__membarrier_init` 在第一次
  `pthread_create` 时注册，运行时原来记一行“unimplemented import”（`python.test.ts` 的“no process … unimplemented”因此不过）。
- **`sum()` 的补丁**（`patches/python-sum-long-wider-than-ssize_t.patch`，与动态装载无关，静态的解释器同样有）：快路径把
  `PyLong_AsLongAndOverflow()` 的结果放进 `Py_ssize_t`，WALI 的 `long` 64 位、`Py_ssize_t` 32 位，`sum([2**31, 2**31])` 得 0；`regex` 的
  编译器把宽度加到 `2**32 - 1`，它自带的 103 个测试因此 3 个不过。改后全过；CPython 里 `PyLong_AsLong` 一族赋给更窄变量的只有这两处。
- 原型的 `build-python-dl.sh`、`trampoline.py` 删掉；`build-ext.sh`、`build-numpy.sh`、`run-python.ts` 用产品的构建照旧能跑。
- 计划里 `regex`、`markupsafe` 也进夹具：入库的只有自己写的扩展与 CPython 的 `xxlimited`，第三方的源码与产物不入库，它们在工作站上
  编、在盒里试（下段）。

`regex` 2026.11.19 与 `markupsafe` 3.0.4（sdist 钉了 sha256，同第 7 条）在工作站上经 `python-cross.sh` 与 setuptools 编成 wheel、预处理
`.so` 后重打 wheel（产物不入库），盒里离线 `pip install`：`regex` 的 Unicode 属性、命名组、`Pattern.groupindex`（类型不对的 getter）、
`markupsafe.escape` 走 C 实现，线程里、fork 的子进程里照用；`python3 -m unittest regex.tests.test_regex` 103 个全过（本机 Node 7–8 s，
plain 与 Asyncify 两种）。

数字（工作站 Node 22.23.5，限 16 个线程；改动前是 d72c4e8 的 `build-python.sh` 在同一镜像、同一源码上编的静态解释器；同一个 box 里
三种配置轮流 3 轮取最好，同 `run-python.ts --bench`）：

| | 改动前（静态） | 带动态装载 |
| --- | --- | --- |
| `python3.wasm` 链接产物 | 12,621,964 | 13,284,397（+5.2%；OpenSSL 不隐藏时 14,006,374） |
| 预处理后 | 18,950,990 | 19,688,321（+3.9%；OpenSSL 不隐藏时 20,957,241） |
| `python3-lib.tar.gz` | 12,467,753 | 12,468,400 |
| `python3 -c pass`（模块已编译） | 21.0 ms | 23.7 ms（另一组 23.0 ms） |
| fib(25) / json / re / sort 200k | 16.7 / 65.6 / 51.5 / 9.6 ms | 17.2 / 64.8 / 51.6 / 9.8 ms |

| import（在解释器里量，含包的 Python 部分） | plain | Asyncify |
| --- | --- | --- |
| `h5ext`（8 KB）：这个 box 里第一次（含编译）/ 之后的进程（模块从内核来） | 14.9 / 6.8 ms | 11.6 / 7.8 ms |
| `regex`（`_regex` 764 KB / 923 KB）：第一次 / 之后 | 40.2 / 31.5 ms | 46.2 / 29.0 ms |
| `markupsafe._speedups`（4 KB）：第一次 / 之后 | 22.8 / 21.4 ms | 21.6 / 19.1 ms |
| `regex.findall(r"\b\w+\b", …)`（660 KB 文本；标准库 `re` 同样的活 51.6 ms） | 48.6 ms | 64.8 ms |

扩展的大小（链接产物 → plain / Asyncify）：`h5ext` 8,232 → 6,684 / 12,308，`xxlimited.abi3.so` 5,172 → 4,173 / 8,459，`regex` 的
`_regex` 779,740 → 763,754 / 922,569，`markupsafe` 的 `_speedups` 4,041 → 3,815 / 4,506。解释器的速度不变；启动多约 2–3 ms（原型时 4–8 ms），
是更大的模块与导出。`regex` 作侧模块仍比标准库的 `re` 快，过 Asyncify 慢约三分之一（第 3 条）。

已知的限制：

- 库个数：一个进程至多 255 个（第 7 步起；之前 63 个，第 11 条）；再 `import` 得 `ImportError: … more than 255 libraries are loaded`，
  解释器与已装的模块照常（`python-ext-cases.ts` 的 `pyExtMany`）。numpy 一个包就有十几个 `.so`。
- 每个线程、每个库一份实例与 TLS（“设计”的“线程”）：线程多、扩展多时内存与新线程的启动按乘积涨；扩展自己起的线程同样先重放。
- 扩展的帧在栈上时 fork：默认的 (ii) 得 `ENOSYS`（回调里的 `os.fork()`、在扩展的回调里起 `subprocess`）；要的包用 (i)。
- 跳板只盖上表的调用点；每次经跳板调扩展的函数多一次 JS 往返。别处类型不对的函数指针仍会陷入。
- `long` 比 `Py_ssize_t` 宽（见“风险”）：以为两者一样宽的扩展会静默截断，`sum()` 是 CPython 自己的一例。
- 盒里没有编译器：只有 sdist 的 C 扩展 `pip install` 不了（离线时缺构建依赖；能下到 setuptools 时
  `error: [Errno 2] No such file or directory: 'wali-cc'`）；wheel 要我们或用户先编好（第 4 步）。
- 坏文件（不是 Wasm、不是侧模块、截短、缺符号、为别的 ABI 编的）都是 `ImportError`，进程不陷入；Emscripten 后缀的 `.so` 根本不在
  后缀表里（`ModuleNotFoundError`）。内存上限下装不下的扩展是 `ImportError: … no memory to hold the file (errno 12)`（文件内容由内核持有、
  计入进程的内存；Python 自己先撞上时是 `MemoryError`）。

验收：

- `tests/integration/python-ext.test.ts` 16 条（Node）：平台与后缀；plain 与 Asyncify 各 5 组（跳板的每个调用点；模块状态、两种类型、
  PyCapsule（另一个库经它调）、同一个 `.so` 两个名字（同一个库、各自的模块状态）、扩展自己的线程；在一个线程里 import、主线程、
  当时在跑的线程与之后的线程都能用；fork 的子进程、subprocess、multiprocessing（fork）、回调里 fork；`xxlimited`）；坏文件与别的 ABI；
  库数上限；内存上限；pip 装 `linux_wasm32_wali` 的 wheel、拒绝 `linux_x86_64`、manylinux、emscripten、pyodide 的；外加没有进程陷入、
  没有未实现的系统调用。`python.test.ts` 原有的 27 条不变、全过，加一条大整数的 `sum()`。
- 浏览器：`45-python` 加一步（跳板的调用点、线程、fork 与回调里 fork；import 的用时），三家都过。`import h5ext` 在解释器里量
  （这个 box 里第一次 / 之后的进程；括号里是整个 `python3 -c` 进程）：Chromium 13.7 / 8.6 ms（55 / 55 ms），Firefox 16.7 / 34.0 ms
  （84 / 109 ms），WebKit 15.9 / 11.1 ms（54 / 59 ms）。WebKit 那一片里解释器的首次启动下载 6.15 MiB（改动前 5.82 MiB）。
- 工作站整套回归（cfcf09d，程序包 `w10/apps-d3.tgz` = `apps-w13.tgz` 换上这两个文件，`results/d3-python-dl-cfcf09d-1120-232057`）：
  类型检查过；单元 619/0；集成 1006/0（跳过的 2 条与 `main` 相同）；Chromium 317/0；Firefox 315/0；不带程序包的 Chromium 140/0；
  WebKit 311/2（照例的 600 个进程一步 `ENOMEM`，另有 `75-bigfile` 等下载事件 30 s 超时一次，与 Python 无关、没复跑，只作记录）。

### 第 4 步：wheel（regex、markupsafe、PyYAML、numpy、pandas、Pillow、lxml 已做）

一条命令从钉死版本的 sdist 出盒里 pip 直接能装的 wheel，嵌入方按清单把它们装进镜像。用法在 [toolchain.md](toolchain.md) 的“C 扩展”
与 [images.md](images.md) 的“Python 包”。

- **入口与配方**（`tools/toolchain/wheels/`）：`build.sh <包> <输出目录>` 读配方 `<包>.sh`（版本；sdist、C 库、构建工具 wheel 的地址与
  sha256；`asyncify`；`build()`；装好后在盒里跑的 `check()`）。`c` 步在 `h5box-toolchain:w13` 里：缺的源码下载、全部核对 sha256，
  `python-cross.sh` 做目标解释器、构建工具 `--no-index --no-deps` 装进去，`build()` 经 `pip wheel --no-build-isolation` 出 wheel（输出全进
  `pip-wheel.log`，wasm-ld 报 signature mismatch 即失败）；`prepare` 步在宿主上（只要 Node）重打、校验。meson 的 cross file 是模板
  `meson-cross.ini`。纯 Python 的包（python-dateutil、six 等）配方只写 `wheel="<地址> <sha256>"`：取项目在 PyPI 上发布的 wheel
  （各平台同一个，自己编只多出构建工具、产物不变），下载、核对，`c` 步在镜像里给它加上 `.pyc`（下面的 `add_pyc`，11-21 起；除多出的
  `.pyc` 与它们在 `RECORD` 里的行外与发布的逐项相同），`prepare` 步拷进输出目录、`check`。
- **重打与校验**（`tools/wheels.mjs`，zip 的读写只用 Node 自带的 zlib）：`repack` 把每个 `.so` 过 `prepare-wasm -O`（配方说 `asyncify=yes`
  时加 `--side-asyncify`），只重写这些 `.so` 与 `RECORD`，别的条目连压缩后的字节、次序、时间、属性都照抄：同一个 wheel 两次重打逐字节
  相同。`check` 查标签（有一个是盒里 pip 认的 48 个之一：`py2.py3-none-any` 展开成两个，pip 认一个就装）、`RECORD`（每个文件的
  sha256 与大小，不多不少）、每个 `.so` 是预处理过的侧模块（用运行时同一份 `dylink.0` 与导入的解析）、平台 wheel 带扩展。`index` 出
  PEP 503 的静态 `simple/`。
- **可复现**：wheel 里的时间取 sdist 的 `PKG-INFO`（`SOURCE_DATE_EPOCH`）；五个包各编两次逐字节相同（numpy 的 `__config__.py` 记着构建时
  解释器的路径：换输出目录只差这一处；pandas 换了输出目录也相同）。Pillow、lxml 各编进两个不同的输出目录也逐字节相同（`cmake_lib`
  让 C 库的 `__FILE__` 取相对路径，libxml2 的默认 catalog 是 `/etc/xml/catalog`，不记构建目录）。隔一天重编也得相同：`build.sh`
  编完核对 wheel 的每个文件里都没有构建那天的日期（`undated`：`20261120`、`2026-11-20`、`__DATE__` 的写法），有就失败。libjpeg-turbo
  的版本串默认带配置当天的日期，Pillow 的配方用 `-DBUILD=` 给定；三批合并之后 jiter、Pillow、lxml、kiwisolver、contourpy 隔一天在
  合并后的脚本上各重编一遍，与各批出的 wheel 逐字节相同（修之前 Pillow 差那一个日期）。
- **装进镜像**（`mkrootfs --wheels`，`tools/wheels.mjs` 的 `installEntries`）：照 pip 装——`site-packages`、`.data/` 的各个 scheme、
  `console_scripts` 的脚本，`.dist-info` 加 `INSTALLER`（mkrootfs）、`REQUESTED`，`RECORD` 改成装好的文件；盒里 `pip list -v` 列出它们、
  `pip install` 认得已装、`pip uninstall` 卸得干净。只认 `check` 过的 wheel，坏的打镜像时就报错。不给清单时镜像与之前逐字节相同。
  包要的别的包（`Requires-Dist`，带条件的按盒里的环境求值：`python_version`、`sys_platform`、`platform_machine` 等，`extra` 一律不成立）
  程序包的 `wheels/` 里有的一并装上（连同它们要的，不写 `REQUESTED`，同 pip 装依赖），那里也没有的才警告。
- **numpy 的配方与原型的差别**：目标解释器换成 `python-cross.sh`，在第 3 步的解释器上编；不再直接调 meson，而是经 pip 与
  meson-python（`-Csetup-args=` 给 meson 的选项，仍用 numpy 自带的 meson）；C++ 不再靠包装脚本去掉 `-fexceptions`，而是补丁把
  `unique.cpp` 的编译选项改成 `-fno-exceptions`；throw 的处理见下表；产物是 wheel 而不是 `meson install` 的目录。
- **pyyaml**：libyaml 0.2.5 的 8 个源文件以 `-fPIC -fvisibility=hidden` 编成静态库、链进 `yaml._yaml`（只导出 `PyInit__yaml`）；
  `PYYAML_FORCE_LIBYAML` 让扩展编不出时构建失败，而不是悄悄出一个纯 Python 的 wheel。
- **numpy 的缺陷，修了**（`numpy-long-wider-than-intp.patch`，单独的提交，先写的测试）：numpy 自己的 `test_big_indices` 在盒里失败。
  `PyArray_PyIntAsIntp` 对精确的 int 走的快路径把 C long 直接转成 `npy_intp`，跳过了一般路径里“long 比 intp 宽”时的范围检查——主流平台
  没有这种组合，盒里有（long 64 位、intp 32 位）：`np.empty(2**32 + 5)` 得 5 个元素、`np.arange(5)[2**32 + 1]` 得第 1 个元素、
  `np.dtype((np.int8, (2**32 + 2,)))` 的形状是 `(2,)`。快路径改走同一个检查，得 `OverflowError`；numpy 的 `check()` 核对这几种。
  同一个补丁后来又加两处（也是单独的提交、先写的测试）：一元 ufunc 对单个标量的快路径（`ufunc_object.c` 的 `try_trivial_scalar_call`，
  分派缓存里已有 intp 那一项、即这个 ufunc 对小的 Python int 调过一次之后才走）把 `PyLong_AsLongAndOverflow` 返回的 `long` 直接赋给
  `npy_intp`，`overflow` 只管超出 `long` 的：`np.abs(5)` 之后 `np.abs(2**40 + 7)` 得 `np.int32(7)`、`np.abs(2**31)` 得 `-2147483648`，
  `negative`、`square`、`sign` 同样。现在放不进 `npy_intp` 的退回主路径，按 int64 算，同第一次调用。`nditer` 的 `multi_index`、`index`、
  `iterindex` 的设置与 `nested_iters` 的 `axes`（`nditer_pywrap.c` 四处 `PyLong_AsLong` 直接进 `npy_intp`）把 2³² + 1 当成位置 1、轴 1，
  现在得 `OverflowError`（轴得它原有的 `ValueError`）。`check()` 核对四个一元 ufunc 先小后大的值与 dtype 和 nditer 的四种输入。
  不归这里的：二元 ufunc 对这样的 int（`np.add(2**40, 1)`）得 `OverflowError`，是 NEP 50 的规则（Python int 按默认整数，这里是 int32），
  报错而不是截断。
  同类写法的核对：`multiarray/common.c` 取子数组 dtype 的形状（约 422、426 行）读的是构造 dtype 时已按 intp 换算、核对过的元组，
  不会截断（经 `__setstate__` 能塞进别的元组，那在任何平台都不核对，pickle 本来就等于执行代码）；`umath/scalarmath.c.src` 的
  `IS_SAFE(NPY_LONG, …)` 让 `long` 放不进的类型不走 `PyLong_AsLongAndOverflow`。pandas 手写的 C（tokenizer、ujson、np_datetime、
  pd_datetime）里没有把 `long` 当 `npy_intp`/`Py_ssize_t` 用的地方：`PyLong_AsLong` 进 `int`、`npy_int32` 的几处（时区偏移的秒数、
  年月日时分秒）与 64 位 Linux 上的行为相同，值也都有 Python 的 datetime 限着。
- **装载器的缺陷，修了**（单独的提交，先写的测试）：wali-musl 的 `<fenv.h>` 把 `fetestexcept` 等声明成 wali 模块的导入，静态程序用 libc
  自己的定义，侧模块里却留成 `wali.fetestexcept`，运行时给的是返回 `-ENOSYS` 的桩（numpy 每次运算后都调）。现在 wali 的导入运行时
  没有实现时，用程序或已装的库里同名的定义（`tests/programs/dl/libbasic.c` 的 `lib_fenv`）。

| 包 | 版本 | wheel（字节；括号里是不带 `.pyc`） | 扩展（预处理前 → 后，字节） | 装进镜像：镜像多（字节）、条目多（同上） |
| --- | --- | --- | --- | --- |
| regex | 2026.11.19 | 353,583（264,414） | `_regex` 779,740 → 763,754 | 351,364、20（261,021、16） |
| markupsafe | 3.0.4 | 21,252（10,642） | `_speedups` 4,041 → 3,815 | 21,675、19（14,781、16） |
| PyYAML（带 libyaml 0.2.5） | 6.0.3 | 219,101（123,877） | `_yaml` 325,876 → 276,039 | 208,013、50（121,077、30） |
| numpy | 2.5.5 | 6,813,219（5,276,651） | 19 个 9,258,344 → 8,007,955 | 6,451,384、1,242（4,988,371、1,044；内容 20.8 MB） |
| pandas | 3.1.1 | 12,882,172（8,867,198） | 45 个 17,273,914 → 14,406,825 | 连同下两行 12,300,636、2,111（8,435,298、1,763；内容 39.8 MB） |
| python-dateutil（纯 Python） | 2.9.0.post0 | 368,119（229,892） | — | 见上一行 |
| six（纯 Python） | 1.17.0 | 29,525（11,050） | — | 见上一行 |

（工作站 16 线程：numpy 编 16 s、预处理 25 s；pandas 编 27 s、连预处理 57 s；regex、markupsafe、PyYAML 各几秒。镜像是演示的那份，
apps-w15 的程序，47,738,268 字节、3,441 个条目；四个一起多 5,377,663 字节、1,106 个条目；numpy 的数字是 intp 补丁之前的 wheel 量的，
wheel 只差 9 字节，补丁之后 4,988,371、1,044。numpy、pandas、python-dateutil、six 一起多 13,423,669 字节、2,807 个条目，七个一起多
13,815,649 字节、2,869 个条目。wheel 与扩展两列是后来重编的：numpy 的补丁多了两处、pandas 多带一个许可文件，wheel 各大 125、960 字节，
numpy 的扩展预处理后大 261 字节、pandas 的不变；镜像一列是重编之前量的。重编之后各编两次：pandas 逐字节相同，numpy 只差 `__config__.py`
记的输出目录。）

**numpy 的 C++ 异常**（`numpy-noexcept.patch`，`--fuzz=0`）。上游有两处用异常：`unique.cpp`（`np.unique` 的哈希路径）与 numpy.fft
（只有头文件的 pocketfft 的 19 处 throw 与包装里的 try/catch）。逐处：

| 位置 | 什么时候走到 | 在这里 |
| --- | --- | --- |
| `unique.cpp`：`NpyString_load` 失败（StringDType 的串读不出） | 串的存储坏了，正常的输入走不到 | 改成不经 throw、照旧得 `RuntimeError`（补丁里的 `load_failed`） |
| `unique.cpp`：catch `bad_alloc`（哈希集合分配失败） | 内存不够 | 没有异常可接：libc++ 分配失败即 abort，进程中止（原生是 `MemoryError`）；Python 一层挡不住 |
| pocketfft 的 4 处 `zero-length FFT requested`（`cfftp`、`rfftp`、`pocketfft_c`、`pocketfft_r`） | 变换长度 0 | `numpy.fft` 的 `_raw_fft` 对 `n < 1` 先报 `ValueError`：8 种输入（`fft([])`、`n=0`、`n=-1`、`rfft`/`irfft`/`hfft` 的 `n=0`、`fftn`/`rfftn` 的 `s` 里有 0）都得 `ValueError`、进程活着（numpy 的 `check()`）；万一走到，打印消息后 abort |
| pocketfft 的 3 处 `bad_alloc`（`arr` 的 `ralloc`；`aligned_alloc` 的两种写法，`#if 0` 那支不编） | 工作区分配失败 | wasm32 没有 SSE2、AVX、NEON，pocketfft 定义 `POCKETFFT_NO_VECTORS`，工作区走 `ralloc`（`malloc`）。失败时打印 `pocketfft: out of memory` 后 abort。输出数组 numpy 先分配，工作区约同样大小：内存只够输出不够工作区时会中止；Python 一层挡不住 |
| `sanity_check` 的 6 处（维数、步长、轴） | 只经 `c2c`/`r2c`/`c2r` 走到，形状由 numpy 的包装自己给（2 维、轴 1） | 包装里调这三个函数的分支在 `POCKETFFT_NO_VECTORS` 时不编：这些消息不在 `.so` 里 |
| `multi_iter` 的 3 处（零个线程、份额、`underrun`） | 多线程时 | numpy 定义 `POCKETFFT_NO_MULTITHREADING`，线程数恒为 1：不在 `.so` 里 |
| 线程池的 1 处 | 同上 | 那一段不编 |
| DCT、DST 的 2 处 | numpy 没有 DCT、DST | 模板没有实例化，不在 `.so` 里 |

编进 `_pocketfft_umath` 的只有零长度与 out of memory 两条消息（查过 `.so` 里的字符串）。挡不住的只有内存不够这一种，建议等第 5 步
的 C++ 异常恢复上游的 try/catch，而不是自己改成返回错误码（pocketfft 的分配在模板深处，改动大，原生也只是 `MemoryError`）。

**numpy 在盒里**（`check()`：数组、linalg、fft、random 的已知种子、long double、`np.unique`、线程、fork、multiprocessing 的 fork 池）：
numpy 自己的测试（pytest 9.2.0、hypothesis 6.155.7 离线装进盒里；镜像里装好的 numpy；本机 Node）：

- `numpy.fft`、`numpy.linalg`、`lib/tests/test_arraysetops`、`_core/tests/test_longdouble`：786 过、53 跳过、1 xfail（44 s）。
- `numpy.random`、`numpy.polynomial`、`numpy.ma`、`numpy.lib`，`_core/tests` 的 `test_umath`、`test_numeric`、`test_scalarmath`、`test_stringdtype`、
  `test_mem_overlap`、`test_dtype`、`test_multiarray`：21,810 过、9 败、567 跳过、21 xfail、6 xpass、3 个模块收集时失败（228 s）。逐条归类：
  - 平台差异，没有 ctypes（解释器不带它）：`test_dtype`、`test_multiarray`、`lib/tests/test_io` 在收集时就 `import ctypes`，`random/tests/test_direct`
    的 5 个 `test_ctypes`。
  - 平台差异，WebAssembly 没有浮点异常的状态位：`TestSpecialFloats.test_exp_exceptions`、`test_exp2` 要 `FloatingPointError`。盒里
    `np.errstate(all="raise")` 下 `np.exp(1000)` 照样是 `inf`，平时也没有 overflow、invalid、divide 的 RuntimeWarning（`fetestexcept` 恒为 0）。
  - 测试的假设：`TestLdexp.test_ldexp_overflow` 把 `np.iinfo("l").max` 当 Python int 传给 `ldexp`，以为默认整数放得下；这里 `long` 是 int64、
    默认整数 intp 是 int32，按 NEP 50 得 `OverflowError`（32 位 Linux 的 `long` 本身是 32 位，64 位的 `long` 就是 intp）。
  - 我们的缺陷，已修：`TestRavelUnravelIndex.test_big_indices`（上面的 intp 补丁；修后 `test_index_tricks` 全过）。
- 一元 ufunc 与 nditer 的补丁前后（同上，另加一个 pytest 插件在 import numpy 之后放一个空的 `ctypes` 模块，让顶层 `import ctypes` 的
  `test_ufunc` 收集得起来，用到 ctypes 的那一条跳过）：`test_ufunc` 858 过、9 跳过、7 xfail，`test_scalarmath` 357 过、7 跳过，
  `test_nep50_promotions` 441 过、2 跳过，`test_nditer` 929 过、1 跳过、1 xfail，前后相同（这几个模块都没有测到这处截断）。
- 没跑的：`_core/tests` 的其余模块（`test_datetime`、`test_regression`、`test_api` 等）、`f2py`、`typing`、`testing`、
  `matrixlib`、`ctypeslib`；567 条跳过多是 numpy 按平台条件跳的，没逐条看。

**数字**（numpy；Node 是本机的 Node 22.23，浏览器是工作站的回归一道里的 `46-wheels`，Chromium 另有本机）：

| | `import numpy` 第一次 / 之后（解释器里量） | 进程 VmSize（import 后） |
| --- | --- | --- |
| Node，盒里 pip 装（pip 装时编了 `.pyc`） | 415 / 228–248 ms | 20,810 kB（`python3` 本身 8,364 kB） |
| Node，镜像里装好（新盒，没有 `.pyc`；同一镜像再带上 `.pyc`） | 1,000–1,069 / 223–230 ms（带 `.pyc` 398–434 / 218–254 ms） | 24,850 kB |
| Chromium（工作站；括号里本机） | 盒里 pip 装（`pip install` 6.8 s，本机 10.4 s）：197 / 228 ms（326 / 244 ms）；镜像里装好：1,113 / 138 ms，整个进程 1,310 / 213 ms | 24,656 kB（镜像路第一次 27,348 kB） |
| Firefox（工作站） | pip 装（10.7 s）：502 / 310 ms；镜像里装好：1,831 / 418 ms，整个进程 2,152 / 648 ms | 同上 |
| WebKit（工作站，只作记录） | pip 装（13.6 s）：332 / 170 ms；镜像里装好：3,410 / 462 ms，整个进程 3,907 / 759 ms | 同上 |

- `import numpy` 之后进程里装了 2 个库（`_multiarray_umath` 与 `_umath_linalg` 之外的都是用到时才装：用过 `linalg`、`fft`、`random`
  后 12 个），numpy 全部 19 个也离每进程的上限（那时 63 个，第 7 步起 255 个）远。
- 镜像路取了多少（`python3 -c pass` 之后）：第一次 `import numpy` 44–45 个请求、约 5.04 MiB，之后 0（三家相同）。启动到 shell：请求 2 个
  0.91 / 0.92 MiB、第一个请求 `bytes=0-262143`，带不带 numpy 都一样（索引 77,662 字节，原来 60,993，都在第一块里）；用时（不带 / 带）
  Chromium 132 / 131 ms、Firefox 351 / 226 ms、WebKit 164 / 119 ms，本机 Chromium 137 / 145 ms：在起伏之内。
- 盒里的内存（文件系统里记的字节）：pip 路是 wheel 本身 5.68 MB 加装好的 33.1 MB、1,494 个节点（两份）；镜像路启动时 260 字节，第一次
  `import numpy` 写下 2.04 MB 的 `.pyc`（89 个节点），文件本身由镜像按块取、不记在里面。
- 上限下（`wheels.test.ts`）：文件节点上限 300 的 box 里 `pip install numpy` 2.4 s 内以 `[Errno 28] No space left on device` 退出，box 照常；
  内存上限只比 `python3` 多 4 MiB 时 `import numpy` 得 `ImportError: … no memory for its data (541560 bytes, errno 12)`，解释器照常。
- 没预处理的扩展：pip 照装，`import` 得 `ImportError: …/_regex.cpython-314-wasm32-linux-muslwali.so: not prepared for h5box
  (tools/prepare-wasm.mjs)`，进程不陷入。`RECORD` 对不上的 wheel pip 26.2.2 也照装（不核对本地 wheel 的 `RECORD`）：靠 `check` 与 mkrootfs 拦。

**三条分发的路**（已定第三条）：

| | 怎样 | 数字 |
| --- | --- | --- |
| 静态索引 | `wheels.mjs index` 出 `simple/`，放在嵌入方的地址；盒里 `pip install --index-url …`（http 要 `--trusted-host`） | Node 里经本机的 HTTP 服务装 numpy 并跑完 `check()` 16.3 s；要给盒放行那个主机 |
| 镜像里放 wheel、盒里离线装 | wheel 放进镜像或盒里，`pip install --no-index --find-links <目录>` | `pip install` numpy：Chromium 6.8 s、Firefox 10.7 s、WebKit 13.6 s；盒里两份（wheel 5.7 MB + 装好的 33.1 MB） |
| 预装进镜像 | `mkrootfs --wheels numpy,…` | 镜像多 4,988,314 字节（numpy；再加 pandas、python-dateutil、six 共多 13,423,669），按需取：只 `import numpy` 取约 5.04 MiB，`import pandas` 约 11.3 MiB；启动不变；wheel 带 `.pyc`（默认）时盒里不再写 `.pyc`，不带时第一次写下（numpy 2.04 MB） |

**pandas**（第 4 步其二，配方 `pandas.sh`）：

- **构建**：pandas 3.1.1（2026-11-04 发布，要 numpy ≥ 2.3.3；sdist sha256 `05fed3e3…b859`），构建工具同 numpy，另加 versioneer 0.29
  （`generate_version.py` 在顶层 import 它，meson 的 `project()` 一开头就跑），全部钉 sha256、离线装；用 PyPI 上的 meson 1.12.1（pandas
  不要 numpy 那份带 `features` 的 meson），`cpp_std=c++20` 用镜像里 LLVM 23 的 libc++。wasm32 上 pandas 自己选 `scalar` 的 moments，xsimd
  不编。出 45 个扩展：`_libs` 26 个、`_libs/tslibs` 16 个、`_libs/window` 2 个、Cython 的共享工具模块 `_cyutility`。编译告警 30 条：
  13 条 khash 的有符号与无符号比较、8 条 `%lld` 配 `int64_t`（WALI 上 `int64_t` 是 `long`，同为 64 位，无害）、9 条 Cython 的
  critical_section 提示；没有 signature mismatch。
- **构建时的 numpy 替身**：pandas 的 meson 在目标解释器里 `import numpy` 取头文件目录，Cython 要 `cimport numpy` 的 `.pxd`；盒里的 numpy
  在构建机上 import 不了（扩展是 WebAssembly）。配方从同一输出目录里 numpy 的 wheel 取出 `numpy/_core/include/` 与两个 `.pxd`，加一个只有
  `get_include()` 的 `__init__.py`，放在 `PYTHONPATH` 上；所以先编 numpy，头文件就是盒里那份（`long` 64 位、intp 32 位）。
- **三个补丁**（`--fuzz=0`）：

  | 补丁 | 改了什么 | 与原生的差别 |
  | --- | --- | --- |
  | `pandas-noexcept.patch` | `window/aggregations.pyx`（Cython 的 C++）自己声明用到的 `deque`、`stack`、`unordered_map` 成员与 `signbit`，不带 `except +`（Cython 的声明有，生成的代码每处一层 try/catch，`-fno-exceptions` 编不过；摸底时漏了 `signbit`，`libcpp/cmath.pxd` 的数学函数都是 `except +`）；`bisect_left` 的 `at(mid)` 换成 `[mid]`（下标本来在界内） | 滚动 max/min/nunique 的容器长不动时进程中止，原生是 `MemoryError`，同 numpy；手写的 C++（tokenizer、fast_float 的包装、moments）与 fast_float 本来就不抛不接 |
  | `pandas-lazy-ctypes.patch` | `pandas.errors`、`pandas.core.interchange.from_dataframe` 在顶层 `import ctypes`，改到用到它的地方（摸底时没看到：盒里的 python3 没有 ctypes，`import pandas` 原来就是 `ModuleNotFoundError: No module named '_ctypes'`） | 只有 Windows 的剪贴板异常与经交换协议从别的库转来的 frame 要 ctypes（盒里 `ModuleNotFoundError`）；`read_clipboard` 本来就是用到时才 import |
  | `pandas-neri-schneider-license.patch` | `pyproject.toml` 的 `license-files` 加上 `LICENSES/NERI_SCHNEIDER_LICENSE`（`np_datetime.c` 的日期换算改编自那份 MIT 代码，sdist 里有它，上游没列，wheel 里原来没有）；`check()` 核对装好的 pandas 带着它 | wheel 的 `.dist-info/licenses/` 多这一个文件、`METADATA` 多一行 `License-File`，代码不变 |

- **依赖**：python-dateutil 2.9.0.post0 与 six 1.17.0，取 PyPI 上发布的 wheel（见上面的“入口与配方”）。不用 python-dateutil 3.0.0、4.0.0
  （2026 年 10、11 月）：它们在所有平台都要 tzdata 包，pandas 要的是 ≥ 2.9.0。`mkrootfs --wheels numpy,pandas,python-dateutil,six` 不报
  缺依赖。顺带修了两处：`check` 原来要求展开的每个标签都认得，`py2.py3-none-any` 的两个 wheel 被拒；缺依赖的警告原来丢掉所有带条件的
  `Requires-Dist`，而 pandas 对 numpy 的要求就带 `python_version >= "3.14"`（单独的提交，先写的测试）。
- **时区**：pandas 3 默认用标准库的 zoneinfo，读盒里的 `/usr/share/zoneinfo`（程序包的 `tzdata.tar.gz`，用 `--programs` 挑程序时要把
  `tzdata` 写上），不需要 tzdata 包（`check()` 核对 `find_spec("tzdata") is None`、纽约 2026-03-08 那天 23 小时）。dateutil 2.9 的
  `tz.gettz()` 只读 TZif 第 1 版（32 位）那一段：zic 默认的 slim 文件里那一段是空的，它把每个时区都当成 UTC（悄悄算错）；所以
  `build-tzdata.sh` 改成 `zic -b fat`（“要拍板的事”第 6 条），每个文件再带一份到 2037 年的 32 位转换表，dateutil 到 2037 年都对（2038 年起
  它给全年标准时间），musl、标准库 zoneinfo 读的 64 位部分不变。python-dateutil 的 `check()` 核对 `tz.gettz()` 读系统的数据（纽约、柏林、
  上海、悉尼、2037 年、1990 年），pandas 的 `check()` 用 `"dateutil/Europe/Berlin"` 与 dateutil 自带的数据（2024a，`dateutil.zoneinfo`）。
- **库数**：一个进程 `import pandas` 之后装 54 个库（pandas 43 个，numpy 11 个：`import numpy` 自己的 2 个加 `random` 的 9 个），跑完
  `check()` 也是 54；`read_sas` 再加 `sas`、`byteswap`，`numpy.fft` 再加 1 个，是 57；两个包除去 numpy 只供测试的 6 个（`_multiarray_tests`、
  `_umath_tests`、`_simd` 等）一共 58 个，离 63 还有 5 个。两个包的 64 个扩展逐个 import，第 64 个（这一轮是 `pandas._libs.sas`）得
  `ImportError: … more than 63 libraries are loaded`，解释器照常（`wheels.test.ts`）。那时没有放宽上限；第 7 步之后 64 个都装得下。
- **数字**（Node 是本机，浏览器是工作站的回归一道里的 `46-wheels`；镜像里装了 numpy、pandas、python-dateutil、six；`import pandas` 在
  解释器里量；VmSize 是 import 后）：

  | | 第一次 / 之后 | 第一次取了多少 | VmSize 第一次 / 之后 |
  | --- | --- | --- | --- |
  | Node，盒里 pip 装（pip 装 numpy 等四个 34.9 s，编了 `.pyc`） | 1,618 / 1,139 ms | — | 62,595 kB |
  | Node，镜像里装好（新盒，没有 `.pyc`；两次） | 6,840–7,492 / 1,090–1,170 ms | — | 75,063 / 62,595 kB |
  | Chromium（工作站；本机） | 9,280 / 1,376 ms（6,256 / 841 ms） | 115 个请求、11.25 MiB | 74,843 / 62,683 kB |
  | Firefox（工作站） | 9,099 / 1,530 ms | 同上 | 75,375 / 62,683 kB |
  | WebKit（工作站，只作记录） | 10,013 / 1,907 ms | 同上 | 75,303 / 62,683 kB |

  镜像路第一次慢在编 `.pyc`（pip 路装的时候编过了），wheel 带上 `.pyc` 之后见下一段；盒里 pip 装、跑 `check()`、卸掉（本机 Node）51 s，
  镜像里直接跑 `check()` 8.3 s。上表是不带 `.pyc` 的 wheel 量的。
- **pandas 自带的测试**（pytest 9.2.0、hypothesis 6.155.7 离线装进盒里；镜像里装好的 pandas；本机 Node；`-m "not slow and not network
  and not db and not single_cpu"`，wheel 不带测试的数据文件，所以加 `--no-strict-data-files` 让要它们的跳过）：

  | 模块 | 过 | 败 | 跳过 | 用时 |
  | --- | --: | --: | --: | --: |
  | `tests/window`（补丁改的 aggregations） | 8,724 | 0 | 340 | 55 s |
  | `tests/groupby` | 22,631 | 0 | 871 | 200 s |
  | `tests/io/parser` | 4,842（4,832） | 0（10） | 404 | 57 s |
  | `tests/io/json` | 1,122（1,101） | 0（21） | 130 | 30 s |
  | `tests/tslibs` | 740（736） | 0（4） | 29 | 6 s |
  | `tests/libs`、`tests/reshape/merge`、`tests/tseries/offsets` | 1,134、1,404、5,194 | 0 | 9、33、377 | 4、14、23 s |
  | `tests/scalar`、`tests/indexes/datetimes`（`--continue-on-collection-errors`） | 3,698、2,625（3,646、2,552） | 0、0（52、73） | 119、179 | 16、17 s |

  括号里是合入时的结果，没括号的是修了下面前三类之后（时区数据 fat、解释器带 bz2 与 lzma、numpy 的补丁）。前三类都是：
  - 解释器没带 `_bz2`、`_lzma`：parser 的 10 条、json 的 21 条都是 bz2、xz、tar.xz 的压缩。解释器带上之后全过。
  - 盒里的 tzdata 是 slim、dateutil 2.9 读不出（上面的“时区”）：tslibs 的 4 条（`test_dateutil_tzfile_matches_zoneinfo`）、scalar 的
    52 条与 datetimes 的 71 条，都是 `dateutil/…` 或 `gettz(…)` 的时区。编成 fat 之后全过。
  - numpy 的一元 ufunc 对宽的 Python int 截断（上面“numpy 的缺陷”）：datetimes 的 `test_date_range_multiplication_overflow`、
    `test_date_range_int64_overflow_non_recoverable` 得 `FloatingPointError` 而不是 `OutOfBoundsDatetime`。修了之后过。
  - 仍在的（测试的假设）：盒里没有 `locale` 命令，`tm.get_locales()` 在收集时就 `FileNotFoundError`（scalar、datetimes 各一个模块没收集）。
- **没做的**：pyarrow（pandas 的可选依赖，C++，等第 5 步）与别的可选依赖（openpyxl、lxml 等）；`read_clipboard` 与经交换协议从别的库转来的
  frame（要 ctypes）；pandas 别的测试模块（`tests/frame`、`tests/series`、`tests/arithmetic`、`tests/io` 的其余等）。

**Pillow 与 lxml**（第 4 步其三，配方 `pillow.sh`、`lxml.sh`；带第三方 C 库）：

- **构建**：Pillow 13.0.0（2026-10-16）与 lxml 6.1.3（2026-09-02），都是 setuptools 经 `pip_wheel`。C 库由 `build.sh` 新加的 `cmake_lib`
  从钉了 sha256 的发布包编：静态、位置无关、`-fvisibility=hidden`，装进 `$work/deps`，CMake 与 pkg-config 只在那里找（工具链
  镜像自带 CMake，不必把 cmake 的 wheel 钉进 `sources`）；wheel 出来后 `linked_in` 核对每个扩展既不导入也不导出这些库的名字（漏链的
  函数 wasm-ld 会悄悄做成导入，解释器自己链着 zlib，会顶上）。Pillow 带 zlib 1.4、libjpeg-turbo 3.2.1（只编 libjpeg 的 API 库，C，
  不带 SIMD 与 TurboJPEG；API 6.2，同 PyPI 上的 wheel）、libpng 1.6.59、FreeType 2.15.0（用 zlib、libpng；不带 HarfBuzz、Brotli、
  bzip2）、libwebp 1.6.0（mux、demux、sharpyuv）、OpenJPEG 2.5.4（JPEG 2000，同 PyPI 上的 wheel；`OPJ_STATIC` 让它默认可见的 API
  隐藏，不编它的命令行程序），`-C` 关掉 libtiff、lcms2、libimagequant、Raqm、XCB、AVIF（`python3 -m PIL.features` 列着）。FreeType 的 `FT_EXPORT` 与 libwebp 的 `WEBP_EXTERN` 在头文件里自带 `visibility("default")`，
  `-fvisibility=hidden` 盖不住：前者先 include 一个把这个属性换空的小头文件，后者定义 `WEBP_EXTERN=extern`。扩展自己也以
  `-fvisibility=hidden` 编，每个 `.so` 只导出 `PyInit_*` 与装载器要的几个。lxml 带 zlib 1.4、libxml2 2.15.4、libxslt 1.1.45（含
  libexslt）；sdist 里有 Cython 3.2.9 生成好的 C（lxml 要 Cython < 3.3，`src-py` 里的是 3.3.1），不用 Cython；libxml2 2.15 默认关掉的
  Schematron 与 zlib 打开，`LIBXML_FEATURES` 同 lxml 的官方 wheel（catalog、html、iconv、regexp、schematron、xmlschema、xpath、zlib）；
  字符集用解释器里 musl 的 iconv，不带 libiconv。工作站 16 线程：Pillow 连六个库编 10–12 s，lxml 连三个库 26–30 s（`etree.c` 有 12 MB）。
- **编译选项的坑**（修了）：setuptools 84 的 `configure_system` 拿环境里的 `CFLAGS` 整个顶掉解释器的（`-O3`、`-DNDEBUG`），第一版配方
  这样传 `-fvisibility=hidden`，两个包的扩展都是不优化、带断言编的（编译命令里没有 `-O`，`.so` 里留着 CPython 头文件断言的路径）。
  改成 `CPPFLAGS`（setuptools 把它接在解释器的 CFLAGS 后面），`pip_wheel` 拒绝环境里的 `CFLAGS`。改后 Pillow 的 6 个扩展预处理后
  2,224,970 → 2,114,297 字节（还没带 OpenJPEG 时）、lxml 的 7 个 5,716,133 → 4,319,037，4096² 那一项 1.6–2.1 s → 1.3 s，两个包的 `check()` 与自带测试照过。
- **为什么是 libxml2 2.15.4 而不是 lxml 官方 Linux wheel 的 2.14.6**：2.15.4（2026-09）有 2.14 没有的修复（xmlregexp 越界读，dict、uri、
  valid 的溢出检查等），libxslt 1.1.45 修了 CVE-2025-7424、CVE-2025-11731（lxml 的 Windows wheel 也用它）。看得到的差别：2.15 的解析器
  要 `XML_PARSE_UNZIP` 才解压，lxml 的 `decompress=False` 默认不读 `.gz`（防 gzip 炸弹，要 `XMLParser(decompress=True)`）；HTML 的
  序列化更接近 HTML5。lxml 自带的测试两边结果相同（下面）。可逆：换回 2.14.6 只改配方的版本与 sha256。
- **setjmp**：Pillow 的 JPEG 编解码（`ImagingJpegDecode`/`Encode`）setjmp，libjpeg 出错时调 Pillow 的 `error_exit`，它 longjmp 回去；
  FreeType 解 PNG 彩色字形（sbix、CBDT）时 setjmp，libpng 出错时 longjmp（`png_jmpbuf` 取 `longjmp` 的地址，LLVM 的降级把它换成
  `__wasm_longjmp`），libpng 在 `png_create_*_struct` 里也 setjmp。这些库与 Pillow 的 C 都以 `-mexception-handling -mllvm -wasm-enable-sjlj
  -mllvm -wasm-use-legacy-eh` 编（同 FFmpeg 的 libvpx），`tools/toolchain/ffmpeg/sjlj.c` 编成 `libsjlj.a` 链进用到它的扩展：默认的 (ii)，
  不过 Asyncify。带异常标签段的只有 `_imaging`、`_imagingft`（装过它们的进程结束后 Worker 不复用）。`check()` 里截断的 JPEG/PNG、坏的
  哈夫曼表、扫描段的分量号、差分帧（SOF5）、PNG 的 deflate 流与头校验和、截断与搅乱的 WebP、截断的 JPEG 2000 都得 Python 异常（JPEG 的几条是 libjpeg 的
  `error_exit` 之后的“broken data stream”，与原生相同）；libpng 那条用现画的 sbix 字体（一个字形、一张 PNG），PNG 的 CRC 坏了或截断时
  FreeType 报 `broken file`；之后同一进程照常解码、画字，线程里、fork 的子进程里也照常。停止条件没有碰到，不需要 (i)。
- **`check()`**：Pillow 的缩放（6 种滤镜）、reduce、旋转、仿射、模糊、锐化、中值、均衡、11 种模式转换、量化、画图，用 Pillow 内嵌的
  Aileron 字体（BASIC 排版）画字的像素与度量，逐字节等于 x86-64 Linux 上 PyPI 的 Pillow 13.0.0（Python 3.13）；各格式往返（PNG、
  JPEG、JPEG 2000、WebP、GIF、BMP 与三种动画），无损的逐字节相同，有损的与原生同数量级（JPEG 编出的字节数也与原生相同）；
  `frombytes`/`tobytes`、与 numpy 互转（`check_needs=numpy`）；六个库的许可在 wheel 里。4096×4096 经 JPEG、PNG 到缩略图 Node 1.1–1.3 s（原生 0.6 s），VmSize 约 236 MiB（241,881 kB）。lxml 的：
  解析与序列化（XML、HTML）、命名空间、XPath（含 Python 扩展函数）、XSLT（参数、EXSLT）、iterparse、objectify、builder、SAX、
  HTML diff、C14N、DTD/XSD/RNG/Schematron 的校验与报错、`.gz` 的读写、错误的行号、外部实体不加载、线程与 fork；10 万个元素的文档
  parse 167–202 ms、iterparse 503–692 ms（原生 85、164 ms）。
- **字符集**（musl 的 iconv）：读都行（UTF-16/32、ISO-8859-x、windows-125x、KOI8-R、CP437、GBK、GB2312、GB18030、Shift_JIS、EUC-JP、
  ISO-2022-JP、Big5、EUC-KR 逐个试过）；写中文与韩文的（GBK、GB2312、GB18030、Big5、EUC-KR）不行：musl 只把它们转成 Unicode、不反过来，
  `tostring(encoding="GBK")` 与 `XMLParser(encoding="GBK")`（libxml2 要两个方向的转换器）得 `LookupError: unknown encoding`；带声明的
  文档、带 meta charset 的 HTML 照读；要写就 `tostring(encoding="unicode").encode("gbk")`（`check()` 核对这几条）。日文的读写都行；UTF-32
  写出来是不带 BOM 的大端（Python 的 `utf-32` 解不开，lxml 自己读得回）。
- **自带的测试**（盒里：pytest 9.2.0 离线装、本机 Node；原生：本机 Python 3.13 加 PyPI 上的 wheel，同样的文件）：

  | | 盒里 | 原生 |
  | --- | --- | --- |
  | Pillow：`test_image*.py`（65 个文件）、`test_file_png/apng/jpeg/jpeg2k/webp*/gif/bmp`、`test_numpy`、`test_features`、`test_core_resources`、`test_decompression_bomb`、`test_box_blur`、`test_color_lut`、`test_lib_pack`、`test_format_hsv`、`test_pickle`、`test_000_sanity`、`test_binary`（87 个文件） | 3,120 过、0 败、303 跳过、3 xfail（52 s） | 3,354 过、69 跳过、3 xfail（20 s） |
  | lxml：`lxml/tests` 除 `test_css`（要 cssselect）、`test_http_io`（起 HTTP 服务）外的 25 个模块，照 lxml 的 `test.py` 跑各模块的 `test_suite()`（含 doc 里的 doctest） | 1,939 个、0 败、44 跳过（libxml2 2.15.4） | 1,939 个、0 败、43 跳过（libxml2 2.14.6） |

  Pillow 比原生多跳的 234 条（逐条归类）：缺的库——Raqm 190 条（参数化的排版引擎的另一半；原生因字体跳的 2 条在其中）、lcms2 36
  （`ImageCms`，含 LAB 转换）、libtiff 5、XCB 2（原生没有 X 连接，也跳这 2 条）、FreeType 的 Brotli（WOFF2）1；平台差异——要 64 位的 2、
  没有看图程序（`ImageShow` 的参数集是空的）1；原生环境多装了 defusedxml 1。JPEG 2000 的 8 条“Extra image files not installed”两边
  相同。不带 OpenJPEG 的那一版（3,057 过、297 跳过）也没有失败。没有真缺陷。lxml 多跳的 1 条是 `test_external_document` 要 ctypes（平台差异）。
- **`long` 与 `Py_ssize_t`**（修了一处，`pillow-long-wider-than-ssize_t.patch`，单独的提交，先写的测试）：测试里没有失败，按“风险”里这两类
  翻了 Pillow 的 C：`src/encode.c` 的 `setimage` 把 `PyLong_AsLong` 的结果直接放进 `Py_ssize_t`，编码图块的范围到 2³² 以上时取了低 32 位，
  `(0, 0, 2**32 + 16, 16)` 成了合法的 `(0, 0, 16, 16)` 照样写出，原生是 `SystemError: tile cannot extend outside image`；改成
  `PyLong_AsSsize_t`，放不下的得同一个错误（`check()` 核对四种）。`decode.c` 的同一处转成 `int`，64 位 Linux 上一样截断，不是这个平台的
  差别；其余 `PyLong_AsLong` 进 `int`（同原生），`PyArg_ParseTuple` 没有用 `l`；FreeType 的 `FT_Pos` 是 `long`，在库内一致。函数指针签名：
  wasm-ld 没报 signature mismatch，测试里也没有陷入。lxml 是 Cython 生成的 C，没找到这两类写法。
- **python-docx、openpyxl、python-pptx**（纯 Python；PyPI 上的 wheel 钉 sha256，只在测试时离线装进盒里：python-docx 1.2.0 与
  typing_extensions 4.16.0、openpyxl 3.1.5 与 et_xmlfile 2.0.0、python-pptx 1.0.2 与 XlsxWriter 3.3.1）：在装了 numpy、Pillow、lxml 的镜像里
  各写一个文件再读回（docx 的标题、段落、表格与作者；xlsx 的 200 行、公式、样式，openpyxl 走 lxml；pptx 的标题、Pillow 画的 PNG、
  XlsxWriter 写数据的图表），都对。Node 本机（第二个进程）：python-docx import 285–299 ms、写读 71–100 ms；openpyxl import 471–514 ms、200 行写读 69–84 ms；python-pptx import 261–344 ms、写读 139–165 ms（原生
  58/31、118/18、72/36 ms）。要不要给它们写 `wheel=` 的配方放进程序包，见“要拍板的事”第 9 条。
- **数字**（Node 是本机，浏览器是工作站回归一道里的 `46-wheels`；镜像路新盒带 `.pyc`；import 在解释器里量）：

  | | wheel（字节；括号里去掉 `.pyc` 量的） | 扩展（预处理前 → 后，字节） | 镜像多（字节、条目；括号里同上） |
  | --- | --- | --- | --- |
  | Pillow 13.0.0 | 1,928,098（1,221,703） | 6 个 2,616,479 → 2,486,738 | 1,822,679、220（1,186,204、122） |
  | lxml 6.1.3 | 1,807,703（1,648,824） | 7 个 5,103,356 → 4,319,037 | 1,778,275、138（1,626,725、109） |

  | | `import PIL.Image` 第一次 / 之后 | `from lxml import etree` 第一次 / 之后 |
  | --- | --- | --- |
  | Node，镜像里装好（新盒，三四次） | 255–319 / 116–177 ms（VmSize 11,211 kB） | 206–219 / 107–138 ms（13,852 kB） |
  | Chromium（括号里整个进程；第一次取的） | 264 / 64 ms（649 / 292 ms；30 个请求、3.50 MiB），VmSize 18,134 kB | 283 / 66 ms（428 / 168 ms；18 个、2.61 MiB），14,044 kB |
  | Firefox | 450 / 84 ms（905 / 410 ms） | 494 / 89 ms（647 / 209 ms） |
  | WebKit（只作记录） | 375 / 180 ms（1,415 / 1,049 ms） | 443 / 207 ms（746 / 430 ms） |

  - 扩展的大小：Pillow 的 `_imaging` 1,365,643 → 1,302,200（libjpeg-turbo、OpenJPEG、zlib 在里面；不带 OpenJPEG 时 929,759）、`_imagingft` 839,708 → 798,438（FreeType、libpng 与 zlib 在里面）、`_webp` 382,484 → 359,692，其余三个预处理后合计 26,408；lxml 的 `etree` 3,409,269 → 2,911,727（libxml2、libxslt、libexslt、zlib）、`objectify` 455,145 → 373,243（它用到的 libxml2 另有一份，同官方 wheel 的静态链接），五个 Cython 编的 Python 模块合计 1,238,942 → 1,034,067。
  - 库数：`import PIL.Image` 装 1 个（`_imaging`），用到 `ImageFont`、WebP 是 3 个，连 `ImageMath`、`ImageMorph` 5 个；`from lxml import etree`
    2 个（`etree` 与它 import 的 `_elementpath`），加 `objectify` 3 个，七个全 import 7 个。和 numpy、pandas（54）一起：常用的部分是 60 个；
    两个包其余的五个模块装到第 63 个为止，再 import 的得 `ImportError: … more than 63 libraries are loaded`，解释器照常（`wheels.test.ts`）。
    四个包的扩展全部 import 是 66 个，超过那时的上限（“要拍板的事”第 7 条）；第 7 步之后都装得下。
  - 同样的输入编进两个不同的输出目录，两个 wheel 都逐字节相同（Pillow `fd455cd8…e526`、lxml `1955068f…e758`）。

**wheel 里的 `.pyc`（默认带）**：`build.sh` 的 `c` 步用构建机的 Python（与盒里同为 3.14.10，字节码相同）把 wheel 里的模块编成
unchecked-hash 的 `.pyc`（同 `python3-lib.tar.gz` 的标准库），放进各自的 `__pycache__`、列进 `RECORD`；`tests/` 下的不编；`PYC=no` 不加。
`wheels.mjs check` 查它们（在 `__pycache__` 里、旁边有 `.py`、3.14 的魔数、unchecked-hash）。镜像路第一次 import 不再编译、不往盒里写
`.pyc`；盒里 pip 装时照旧自己再编一遍（pip 的默认），装、卸照常。带上 `.pyc` 编两次仍逐字节相同。11-21 起纯 Python 的 wheel（取发布的
那个）也这样加，十个各编两次逐字节相同，字节数见第 5 步的 matplotlib 一段。量的（Node 是本机、新盒；“取了”是
`python3 -c pass` 之后那次 import 向镜像要的）：

| | 不带 | 带 |
| --- | --- | --- |
| numpy 的 wheel | 5,276,651 | 6,813,094（173 个 `.pyc`，解开 4,008,025 字节） |
| pandas 的 wheel | 8,867,198 | 12,881,212（297 个，10,546,867 字节） |
| 镜像多：numpy；numpy、pandas、python-dateutil、six | 4,988,371；13,423,669 | 6,451,384；18,752,020 |
| Node 镜像路第一次 / 之后 `import numpy` | 1,641–1,944 / 294–352 ms | 782–825 / 247–354 ms |
| Node 镜像路第一次 / 之后 `import pandas`（VmSize 第一次） | 6,840–7,492 / 1,090–1,170 ms（75,063 kB） | 2,672–2,733 / 1,065–1,238 ms（62,751 kB） |
| Node 盒里 `pip install` numpy；numpy、pandas 等四个 | 11.2 s；34.9 s | 10.7 s；33.1 s |
| Chromium（本机）镜像路第一次 `import numpy` | 1,225 ms，取 45 个请求、5.03 MiB | 690 ms，47 个、5.49 MiB |
| Chromium（本机）镜像路第一次 `import pandas` | 6,256 ms，114 个、11.30 MiB | 3,176 ms，136 个、14.14 MiB |
| Chromium、Firefox、WebKit（工作站，各一次）镜像路第一次 `import pandas` | 9,280、9,099、10,013 ms | 3,227、4,821、10,296 ms（138 个、14.20 MiB） |

所以默认带：镜像（定下来的分发路）里第一次 import 快一倍多（pandas 从约 7 s 到约 2.7 s；WebKit 那一次没快，慢在别处，没细分）、少十几 MB 内存，盒里不再为每个新盒写
几 MB 的 `.pyc`（浏览器里随 box 的改动存进 IndexedDB）；代价是镜像与 wheel 大三到四成、第一次 import 多取一到两成半的字节（`.pyc` 比
`.py` 大），pip 路不受影响（它照样自己编，wheel 里的 `.pyc` 被覆盖）。

**测试**：`tests/integration/wheels.test.ts`（每个包连同它要的与 `check_needs`、从同一目录装进盒里，跑 `check()`，卸干净；装进镜像的九个包；numpy、
pandas 等四个打镜像不报缺依赖；pandas 一个进程的库数与第 64 个库；numpy、pandas、Pillow、lxml 一起的库数；镜像里 import 时 wheel 带的 `.pyc` 管用、Python 不再编；经索引、`--find-links`；pip 拒绝别的平台的标签、`RECORD` 对不上时 pip
照装而 `check` 拦下；numpy 在文件数与内存上限下）、`tests/unit/wheels.test.ts`（zip、标签与标签组、`check` 的 12 种毛病与 `.pyc` 的 6 种、`installEntries`、
依赖的条件、索引）、`rootfs.test.ts`（`--wheels` 的装法与错误，程序包的 `wheels/` 不改变镜像）、浏览器步骤 `46-wheels.mjs`（numpy 的两条路；
装了 numpy 与 pandas 的镜像里 import pandas 并算一个结果；各装了 Pillow、lxml 的镜像里 import 并用）。wheel 不入库：工作站的程序包
`w10/apps-d4p.tgz`（= `apps-d4b.tgz` 加 pandas、
python-dateutil、six 的 wheel，`SHA256SUMS` 跟上；`apps-d4b.tgz` 是 = apps-w15 加 `wheels/`）带着，`w10/apps-d4p-pyc.tgz` 是它的五个编出的
wheel 换成带 `.pyc` 的，`w10/apps-d5.tgz` 再换上重编的 numpy、pandas 的 wheel（与 fat 的 `tzdata.tar.gz`、改了版本行的 `zip.wasm`、`unzip.wasm`、
带 bz2/lzma/zstd 的 `python3.wasm` 与 `python3-lib.tar.gz`），`w10/apps-d6p.tgz` 再加 Pillow、lxml 的 wheel（`SHA256SUMS` 跟上，别的文件与
`apps-d5.tgz` 的逐字节相同；`w10/apps-d6p-j2k.tgz` 是其中的 Pillow 换成带 OpenJPEG 的），`w10/apps-d6.tgz` 是三批合在一起的
（`apps-d5.tgz` 加 11 个 wheel：第 6 步的 7 个、带 OpenJPEG 的 Pillow 与 lxml、第 5 步的 kiwisolver 与 contourpy，各与那一批的程序包里的
逐字节相同；回归默认用它），没有时这些用例带原因跳过。
工作站整套回归两轮：b880068（程序包 `w10/apps-d4.tgz`，`results/d4-b880068-1121-011502`）与 intp 补丁、文档之后的 27a72c0（`w10/apps-d4b.tgz`，
`results/d4-27a72c0-1121-013116`）都是：类型检查过；单元 628/0；集成 1026/0（跳过的 2 条与 `main` 相同）；Chromium 319/0；Firefox 317/0；不带
程序包的 Chromium 140/0。WebKit 只作记录：第一轮 314/1（照例的 600 个进程一步 `ENOMEM`）；第二轮 311/4，除这一步外是已知的 `40-http`
（控制台 `kernel bug in read`，WebKit 一页的内存额度）与它带出的控制台一步，和 `45-python` 的 asyncio 用例里“5 个 0.3 s 的 sleep 并发在 1 s 内
完成”这一时限断言（纯 Python、与扩展无关；那一轮 WebKit 很慢，`46-wheels` 里第一次 import numpy 用了 10.8 s，前一轮 3.4 s），没有复跑。
pandas 之后的 d4fdcff（程序包 `w10/apps-d4p.tgz`，`results/d4p-d4fdcff-1121-023936`，694 s）：类型检查过；单元 640/0；集成 1034/0（跳过的
2 条与 `main` 相同）；Chromium 321/0；Firefox 319/0；不带程序包的 Chromium 141/0；WebKit 316/1（照例的 600 个进程一步 `ENOMEM`，只作记录）。
wheel 带 `.pyc` 之后的 9af82bc（程序包 `w10/apps-d4p-pyc.tgz`，`results/d4p-9af82bc-1121-033732`，667 s）：类型检查过；单元 642/0；集成 1035/0
（跳过的同上）；Chromium 321/0；Firefox 319/0；不带程序包的 Chromium 141/0；WebKit 316/1（同上）。
numpy 的 ufunc 与 nditer、fat 的时区数据、pandas 的许可文本、Info-ZIP 的版本行、Python 的 bz2/lzma/zstd 之后的 82909c7（程序包
`w10/apps-d5.tgz`，`results/d5-82909c7-1121-050651`，703 s）：类型检查过；单元 656/0；集成 1050/0（跳过的同上）；Chromium 322/0；
Firefox 320/0；不带程序包的 Chromium 141/0；WebKit 313/5（只作记录：照例的 600 个进程一步 `ENOMEM`；`77-rust` 的页面在 fd 的三步里崩了
（`Target crashed`）；`10-clock` 的 sysmisc 在 20 个盒子里有 1 个读到两次 `clock_gettime` 没有变大，没查清）。
Pillow 与 lxml 之后的 48b8fed（程序包 `w10/apps-d6p.tgz`，`results/d6p-48b8fed-1121-070116`，708 s）：类型检查过；单元 656/0；集成 1055/0
（跳过的同上；这一道 640 s，之前 628–631 s）；Chromium 323/0；Firefox 321/0；不带程序包的 Chromium 141/0；WebKit 313/3（只作记录：照例的
600 个进程一步，`50-signal-poll` 的页面崩了（`Target crashed`）带走两步，没复跑）。Pillow 带上 OpenJPEG 之后的 5981ee2（`w10/apps-d6p-j2k.tgz`，
`results/d6p-5981ee2-1121-073832`，708 s）：类型检查过；单元 656/0；集成 1055/0（638 s）；Chromium 323/0；Firefox 321/0；不带程序包的
Chromium 141/0；WebKit 318/1（照例的 600 个进程一步）。

没做的：Asyncify 的 wheel（七个包都用默认的 (ii)，配方的 `asyncify=yes` 没有包用到）；Pillow 的 lcms2、libtiff、Raqm 等可选的库；
把 wheel 发成索引（第一条路的脚本有了，地址没有）。

### 第 5 步：C++ 异常（已做）

C++ 能 throw、catch 了：`wali-c++ -fwasm-exceptions` 编的静态程序、能装库的主程序与侧模块，异常在一个模块里、跨模块（程序与库、库与库）
都按类型接得住，pybind11 写的扩展把 C++ 异常变成 Python 异常。不给这个开关时一切照旧（默认仍 `-fno-exceptions`，已发布的程序与
wheel 不重编）。用法在 [toolchain.md](toolchain.md) 的“C++”。

- **镜像 `h5box-toolchain:d6x`**：libc++ 那个阶段再编两份带 WebAssembly 异常的 libc++、libc++abi 与 libunwind（`Unwind-wasm.c`，
  `LIBUNWIND_HIDE_SYMBOLS`；libunwind 并进 libc++abi、libc++abi 并进 libc++，同现有的），静态一份放 `lib/eh`（`lib/wasm32-linux-muslwali/eh`
  里有链接：驱动带 `-fwasm-exceptions` 时自己先找这里），位置无关一份放 `lib/pic/eh`；libunwind 的两个汇编文件对 wasm 编出空的目标文件，
  wasm-ld 每次链接都为它们告警，从归档里删掉。头文件与现有的一份相同（构建时 `diff -r`）。没人接的异常时 libc++abi 照常说一行
  （不 `SILENT_TERMINATE`）。
- **旧的编码（try/catch）**，不用 try_table/exnref：Node 22.23、Chromium 153、Firefox 155、WebKit 26.6 两种都能跑（实测，Node 不要开关），
  但 Binaryen 132 的 Asyncify 遇到 try_table 直接中止（`Flatten.cpp:231: unexpected expr type`），prepare-wasm 的信号检查也不认它；
  侧模块的 setjmp（`-wasm-enable-sjlj`，ffmpeg 与 libvpx）用的也是旧编码。LLVM 23.1.4 对这个目标的 `-fwasm-exceptions` 默认就出旧编码
  （反汇编核对），`check-dl.py` 的一行 `default` 盯着它，升级 LLVM 后默认变了就会说。
- **`wali-c++ -fwasm-exceptions`**：不加 `-fno-exceptions`，加 `-D_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION=2`（下面的 type_info），
  `-shared` 先找 `lib/pic/eh`，可执行文件另导出 `__cpp_exception`、`__cxa_begin_catch`、`std::terminate`、`__cxa_get_globals_fast`（下面的
  “没人接”与“fork”）。不给开关时 `wali-cc` 加的参数一字不差；d6x 与 w13 的 sysroot 除了新加的 6 个库、3 个链接逐文件相同，clang、
  wasm-ld 相同，`wali-cc` 编的 `tests/programs/musl/hello.c`（54,862 字节）、一个 C++ 静态程序（48,831）、`libcxx.so`（115,164）、`libbasic.so`、
  `dltest.wasm` 两个镜像编出来逐字节相同，Python 的三个 C 夹具在 d6x 上重编、预处理后与入库的逐字节相同；`check-dl.py` 全过。
- **运行时的展开不再触发 C++ 的清理块**（“要拍板的事”第 5 条，用 (a)）。运行时从导入里抛出、穿过用户帧的有：execve（`ExecUnwind`）、
  longjmp（`LongjmpUnwind`）、进程或线程结束后被放开的线程（`ThreadReleased`：进程退出、线程退出、被信号结束、别的线程 execve 时，
  它停在系统调用里、Worker 要复用）、运行时自己的错误（`RuntimeFault`：longjmp 到没设过的 `jmp_buf`、信号处理函数不是函数等，装载器
  追不上别的线程装的库、调到没人定义的弱函数），都改由 `src/shared/unwind.ts` 抛：一个陷阱造出来的错误对象（每个 Worker 造一次），
  原因记在旁边，接的地方用 `unwound()` 取回。dlopen 的 `catch` 遇到它照抛，不当成装载失败。longjmp 之后照旧由 Asyncify 回放到 setjmp：
  只换了抛出去的对象，展开与回放不变（`musl-sjlj` 等原有的 setjmp 用例、Lua 的 `pcall`、bash，与 C 代码越过 C++ 帧的 longjmp 都过）。
- **引擎的行为**（`tests/integration/cxx-cases.ts` 的 `catchAllProbe`，单元测试与浏览器步骤 `79-cxx` 在页面和 Worker 里都跑）：C++ 的清理块
  （`catch_all` + `rethrow`）对普通对象跑 101 次，对陷阱的错误对象 0 次，同一个对象接着抛 100 次都穿过；旧编码与 try_table 的 `catch_all`
  都一样。造一个：Node 2.9–4.7 µs、Chromium 2.7–6.5、Firefox 3–5、WebKit 1 µs；抛它穿过一帧与抛普通对象一样快（0.2–1.8 µs，各家
  不同）。规范上没找到依据（“没查清”第一条），SpiderMonkey 的 jit-test `bug2043268-copied-trap.js` 专门守着“陷阱的错误对象复制到别处也
  接不住”，可见是有意为之。
- **没有变慢**（工作站，Node，同一镜像，改动前 37bc877 与改动后轮流各 3 遍、每遍 5 次的中位数，前 / 后）：bash 里 2000 次 `return`
  的函数调用（bash 的 `return` 是 longjmp）41.8–44.7 / 40.7–46.1 ms，Lua 的 20000 次 `pcall(error)`（Lua 的 `error` 是 longjmp）100.5–105.8 /
  96.4–99.8 ms，`python3 -c pass` 26.9–29.7 / 26.4–29.1 ms，sh 里 50 次 exec 181.9–186.6 / 179.5–192.1 ms。
- **没人接的异常**：WebAssembly 只有一趟展开，libc++abi 抛的时候不知道有没有人接（`_Unwind_RaiseException` 直接 `throw`），异常带着
  一路的清理块（析构函数）跑完，出了入口函数到运行时。运行时这时像 libc++abi 那样做：让它成为程序与各库的 libc++abi 的“当前异常”
  （`__cxa_begin_catch`），调 `std::terminate()`——它转给抛出方的 libc++abi 的处理函数，说一行
  `libc++abi: terminating due to uncaught exception of type std::runtime_error: boom 2` 再 `abort()`（SIGABRT，退出状态 134）。与 Linux 的不同：
  Linux 上找不到 handler 时不展开，析构函数不跑；C++ 标准两种都允许。没有这些导出的程序（不是 `wali-c++` 链的）或别的异常，
  运行时自己说一行 `terminating: a WebAssembly exception (a C++ exception?) that nothing caught`，同样 SIGABRT。
- **装载器：异常标签只有一个**。每个侧模块自带 libunwind，于是自己定义并导出一个 `__cpp_exception` 标签：库抛的异常在别的模块看来是
  外来的，只跑清理块、谁也接不住。prepare-wasm 把侧模块自己定义的这个标签改成导入（`env.__cpp_exception`，库仍导出它），装载器给一个
  线程的程序与各库同一个：程序导出的（`wali-c++ -fwasm-exceptions` 的可执行文件都导出），程序没有（C 写的主程序，比如 python3）时
  这个线程的装载器自己造一个，之后装的库都用它。异常不出线程（每个线程有自己的实例），所以每个线程一个就够。
- **type_info 怎么比**（“没查清”原来那条）：libc++ 在 ELF 上默认按地址比（`_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION` 为 1，假定每个
  类型的 RTTI 只有一份）；这里每个库各带一份 libc++、`-Bsymbolic` 就地绑定，`std::runtime_error` 的 type_info 每个库一份，内联类型的
  也是。实测：带异常的库按默认的 1 编，程序接库抛的 `AppError` 接不住，进程以 `terminating due to uncaught exception of type AppError` 结束。
  libc++ 的 `<typeinfo>` 为这种情形（注释里点名 `-Bsymbolic`）留了 2（NonUnique：地址不同再比名字），Windows、AIX 的默认就是它。
  带异常的那套库与 `wali-c++ -fwasm-exceptions` 编的代码都用 2，于是 catch 按类型、`dynamic_cast` 跨库都对。不带异常的库与代码照旧是 1
  （它们没有跨库接异常的事；`typeid` 跨库比较仍按地址）。代价是类型不同时多一次 `strcmp`。
- **fork、setjmp 与 Asyncify**：带异常的程序照常过 prepare-wasm。Binaryen 132 的 Asyncify 能穿过 try 块展开与回放：try 块外、try 块里、
  被 try 块调用的函数里 fork，子进程照常 throw 到那个 handler；C 库在 C++ 帧之上 setjmp/longjmp、C 代码的 longjmp 越过有析构函数与
  try 块的 C++ 帧（析构函数不跑，同 Linux）都对。**catch 块里（以及异常带着跑的析构函数里，那是 catch_all）展开不了**：实测 Binaryen
  在 catch 块之后加一个陷阱，展开开始后 catch 里余下的代码照跑——fork 在父进程里返回 0，父进程走进子进程那一支（`_exit(13)`），之后才
  陷入；这是悄悄走错。现在 fork 与 setjmp 先问程序的 libc++abi（`__cxa_get_globals_fast` 导出）：有已接住没结束的异常，或正在路上的异常，
  就拒绝：fork 得 `ENOSYS`，setjmp 返回 0、不保存（之后对它 longjmp 以说明结束进程），各记一行日志，同库帧在栈上时的拒绝。带 C++ 异常的
  侧模块只能用默认的 (ii)（它的帧在栈上时 fork 本来就得 `ENOSYS`）：运行时看不到库的 libc++abi，prepare-wasm 对它拒绝 `--side-asyncify`
  （单独的提交，先写的测试）。
- **Worker 复用**：带异常标签的映像与库的 Worker 照旧不复用。有了 (a)，`ThreadReleased` 也穿过 `catch_all`，这条规则已不是必需，留作
  第二道防线（引擎哪天改了而测试没覆盖到那个版本时，被放开的线程不会在别的进程用的内存上跑析构函数），代价只落在带异常的程序上。
  核对时修了一处：`parseWasm` 只认标签段，导入标签的模块（带 C++ 异常的侧模块，prepare 之后就是）不算带异常，装了它的 C 程序的 Worker
  被复用（单独的提交，先写的测试）。静态的 C++ 程序有标签段，同样不复用（`cxx.test.ts` 核对静态、能装库的 C++ 程序与装了这种库的 C 程序）。

测试（`tests/programs/cxx/`：静态的 `cxxexc`、`-rdynamic` 的 `cxxdl` 与 `libcxa.so`、`libcxb.so`（需要 libcxa），产物入库；`cxx-cases.ts`
的用例 Node 与浏览器都跑）：

| 用例 | 改动前的运行时 |
| --- | --- |
| 抛接：按类型、基类、`catch (...)` 后 rethrow、穿过有析构函数的帧与 C 的帧、`bad_alloc` | — |
| 没人接：一行说明、SIGABRT | 陷阱，SIGSEGV（139） |
| execve 时旧映像的析构函数不跑 | 跑了两个 |
| `exit()`：静态对象的析构函数与 atexit 跑，栈上的不跑；`pthread_exit()` 不跑（musl 不展开） | — |
| 进程结束时别的线程在 `read()` 里，它的析构函数不跑 | — |
| try 块外、里、更深处 fork；catch 块里与异常带着跑的析构函数里 fork、setjmp 被拒绝，之后 fork 照常 | 父进程走进子进程的分支，以 13 退出 |
| C 的 longjmp 越过 C++ 帧不跑析构函数；C 库在 try 块下 setjmp | 析构函数跑了 |
| 跨库：库抛库接、库抛程序接、程序抛（回调）库接、库 A 抛库 B 接；程序自己的类型、`std::runtime_error`、libc++ 的 `std::out_of_range`、int；库里 `catch (...)` 后 rethrow；`dynamic_cast` 三个方向；在线程里；fork 的子进程里 | 库装不上（`undefined symbol: __cpp_exception (tag)`） |
| 库抛、没人接 | 同上 |

另有：单元测试 `unwind.test.ts`（引擎的行为；`unwind()` 穿过清理块）、`prepare-side.test.ts`（标签改成导入后与外面共用）、`wasm.test.ts`
（导入标签算带异常）；Python 的夹具 `tests/programs/py/h5pyb.cpp`（pybind11 3.1.0，构建脚本下载、核对 sha256，源码不入库）：盒里 import、
C++ 的 `std::domain_error`、`std::out_of_range`、`std::runtime_error`、注册的自定义异常各成 `ValueError`、`IndexError`、`RuntimeError`、
`CustomError`，Python 的异常穿过 C++ 帧出来、或在 C++ 里接住再放行（`python-ext-cases.ts`，浏览器的 `45-python` 也跑）。

体积（链接产物 → 预处理后，字节）：`cxxexc.wasm` 300,492 → 285,738，`cxxdl.wasm` 996,191 → 989,415，`libcxa.so` 293,031 → 186,835（26 个弱定义
就地绑定），`libcxb.so` 14,915 → 10,760，`h5pyb` 638,326 → 373,114。带异常的 libc++ 比不带的大：`check-dl.py` 里同一类小库带异常
388,244、不带 107,281（预处理之前）。

**第一批真包：kiwisolver 与 contourpy**（matplotlib 要的两个 C++ 包）。配方 `wheels/kiwisolver.sh`（kiwisolver 1.5.1，setuptools 加 cppy 1.3.1
的头文件；setuptools 编 C++ 只用 `$CXX` 与 `$CXXFLAGS`，`-O2 -fwasm-exceptions` 由配方给）与 `wheels/contourpy.sh`（ContourPy 1.4.0，
meson-python 加 pybind11 3.1.0，`-Dcpp_args`、`-Dcpp_link_args` 给 `-fwasm-exceptions`；运行时要 numpy），在 d6x 上各编 13 s、22 s（16 个线程，
含下载）。wheel 194,849、359,605 字节，扩展 1,367,546 → 761,262、2,045,004 → 1,055,062 字节（预处理前 → 后）。换个输出目录各编一次：kiwisolver
逐字节相同（起初没有 `-DNDEBUG`，Python 头文件里的 assert 连同构建目录的路径编进了扩展，两次不同；配方补上了），contourpy 只差
`contourpy/util/_build_config.py` 记的构建目录（同 numpy 的 `__config__.py`）。`check()`：kiwisolver 解一个
布局、挪编辑变量，求解器抛的六种冲突各成对应的 Python 异常；contourpy 用四种算法（threaded 用两个线程）画抛物面的等高线，C++ 里的四种
检查各成 `ValueError`。本机 Node 的盒里装、跑 `check()`、卸干净：12.7 s、26.6 s（contourpy 连同 numpy）。程序包 `w10/apps-d6x.tgz` =
`apps-d5.tgz` 加这两个 wheel，`wheels/SHA256SUMS` 跟上（72,564,614 字节，sha256 `c0fef2ea…3ee5`），别的 59 个文件与 `apps-d5.tgz` 的逐字节
相同。numpy 与 pandas 改回带异常没做；matplotlib 见下。

工作站整套回归两轮，都是：类型检查过；单元 660/0；集成 1069/0（跳过的 2 条与 `main` 相同）；Chromium 336/0；Firefox 334/0；不带程序包的
Chromium 155/0；WebKit 331/1（只作记录：照例的 600 个进程一步 `ENOMEM`）。`79-cxx` 的 14 步三家都过（WebKit 也过），`45-python` 里 pybind11
那一组三家都过。7483bbd（程序包的第一版，kiwisolver 还没有 `-DNDEBUG`；`results/d6x-7483bbd-1121-071359`，713 s，集成这一道 633 s）；
补上 `-DNDEBUG`、重出程序包之后的 e8e06fb（程序包 `w10/apps-d6x.tgz`，`results/d6x-e8e06fb-1121-075059`，710 s，集成这一道 635 s；之前几轮
628–631 s；其中 kiwisolver、contourpy 的装、查、卸 10.9 s、28.6 s）。

**matplotlib**（第 5 步其二，配方 `wheels/matplotlib.sh`；它要的纯 Python 包 `cycler.sh`、`fonttools.sh`、`packaging.sh`、`pyparsing.sh`）：

- **构建**：matplotlib 3.11.2（2026-09-11，PyPI 上最新的稳定版，有 cp314 的 wheel），meson-python 0.22.1 加 pybind11 3.1.0，setuptools_scm
  9.2.2（matplotlib 要 < 10），C++ 以 `-fwasm-exceptions` 编，七个扩展：`ft2font`、`_path`、`_image`、`_c_internal_utils`、`_tri`、`_qhull`、
  `backends/_backend_agg`。3.11 的 `ft2font` 用 libraqm 排版，于是除了 FreeType 与 Qhull 还带 HarfBuzz 14.1.0、libraqm 0.10.5、SheenBidi 3.0.0：
  五个都走 matplotlib 自己的 meson 子项目（`subprojects/*.wrap` 的版本、`source_hash` 与 `packagefiles/` 的补丁，同它在 PyPI 上的 wheel），
  发布包列进配方的 `sources` 钉 sha256，配方核对每个 wrap 的 `source_hash` 与之相同后解进 `subprojects/packagecache/`（meson 从那里拷、再打
  wrap 的补丁），`--wrap-mode=nodownload`。静态、位置无关、`-fvisibility=hidden`；FreeType 的 `FT_EXPORT` 照 pillow.sh 去掉 default 可见性。
  试出来的三处：构建机的 Python 没有 lzma，meson 解不开 `.tar.xz`（所以配方自己解）；meson 1.12 编子项目只用全局的 `c_args`
  （`-Dfreetype2:c_args` 进了配置、没进编译命令，后端的 `get_external_args` 不看子项目），去可见性的头文件只好对全部 C 文件 `-include`、用
  `__has_include` 护着；FreeType 的光栅化（`ftgrays.c`）与 Qhull 的出错（`qh_errexit`）都 setjmp/longjmp，不处理时侧模块导入 `wali.setjmp`，
  于是它们的 C 照 pillow.sh 以 WebAssembly 异常编、链 `ffmpeg/sjlj.c`，LTO（matplotlib 默认开）关掉——LTO 把降级留到链接，链接时没有这些
  开关。`linked_in` 核对没有扩展导入或导出 `FT_`、`hb_`、`raqm_`、`SB`、`qh_` 与 setjmp。matplotlib 的 `src/meson.build` 用 `--version-script`
  只留 `PyInit_*`，wasm-ld 不认（meson 试过即丢）。编 18 s（16 个线程），21 条告警（SheenBidi 没用到的函数 17、Qhull 3、Agg 1），没有
  signature mismatch。
- **FreeType 用 2.14.3**：PyPI 上的 wheel 链的就是它（x86-64 上 `ft2font.__freetype_version__` 是 `2.14.3`、`__freetype_build_type__` 是
  `local`；`lib/matplotlib/__init__.py` 的 `LOCAL_FREETYPE_VERSION` 也是 2.14.3，matplotlib 的测试图按它画），所以 `check()` 能与原生逐像素比。
  与 Pillow 带的 2.15.0 不是同一版：各自静态链进自己的扩展、符号都隐藏，互不相干；matplotlib 的像素绑在它测试的那一版上，Pillow 的
  `check()` 绑在 2.15.0 上，统一成一版要改其中一边的期望值，没有好处。
- **后端**：`matplotlib-no-tkagg.patch` 不编 `_tkagg`（盒里没有 tkinter；`backend_tkagg` 照旧 `ModuleNotFoundError`），macOS 的在 Linux 上
  本来不编；GUI 后端的 `.py` 仍在 wheel 里（matplotlib 的一部分），用不了。盒里没有显示，`matplotlib.get_backend()` 是 `agg`。
- **许可**：meson 的 `license_files` 进不了 wheel，`.dist-info/LICENSE` 只有 `LICENSE/LICENSE`；PyPI 上的 wheel 把捆绑件的许可接在它后面，
  配方照做（`LICENSE/` 的其余各个、Agg 的 `copying`、FreeType 的 FTL 与 BDF/PCF 驱动的、Qhull 的 `COPYING.txt` 与 `qhull-143.patch` 的改动说明），
  78,166 字节。
- **两个缺陷，修了**（各一个提交，先有失败的那一版）。都是 `long` 比 `size_t`/`ssize_t` 宽：
  `matplotlib-long-wider-than-size_t.patch`：FT2Image 以 `unsigned long` 存宽高，缓冲区协议的 shape 是 `vector<size_t>`，clang 报 narrowing、
  `ft2font_wrapper.cpp` 编不过；压下这条告警编出来，`FT2Image(65536, 65537)` 的 `calloc` 拿到乘积的低 32 位（65,536 字节），numpy 看到截断的
  形状（`(2**32 + 3, 1)` 成 `(1, 3)`），`draw_rect_filled` 写出界后子进程以 `unreachable` 陷入（SIGILL）。现在尺寸放不进 `size_t` 与
  `Py_ssize_t`、或 `calloc` 失败都是 `MemoryError`，两个 `.cpp` 的行号不变（FreeType 的报错里带行号，与原生一字不差）。
  `pybind11-long-wider-than-ssize_t.patch`：pybind11 3.1.0 把 C++ 的 `long`、`unsigned long`（这里 `int64_t` 也是 `long`）经
  `PyLong_FromSsize_t((ssize_t) v)` 转成 Python int，超出 32 位的值丢了高位：`FT2Font.load_char(2**40)` 在盒里警告“Glyph 0 missing”、得
  `RuntimeError`，原生把 2**40 交给 Python、`chr()` 得 `ValueError`。改用 `PyLong_FromLong`、`PyLong_FromUnsignedLong`，配方给构建时装的
  头文件打上。contourpy 的接口只用 `py::ssize_t`、`size_t`（`mpl2005` 里的 `long` 不出 C++），它的 wheel 没重编。别的 `long` 的用法逐个
  看过：`load_char`、`get_kerning` 等的参数从 Python 进来经 `PyLong_AsLong`，64 位，与 x86-64 相同；字形度量（`FT_Pos`）都在 32 位以内。
  函数指针：FreeType 的流回调与 `FT_Stream_IoFunc` 同型，wasm-ld 没报 signature mismatch，测试里也没有陷入。
- **`check()`**（Node 本机，镜像路与 pip 路都过）：折线、柱状（误差线、标注）、散点（色表、透明）、直方图、`imshow` 与 colorbar、等高线
  （contourpy）与标注、三角剖分（Qhull）上的 `tripcolor`/`triplot`/`tricontour`（`_tri`）、饼图、constrained 布局的 2×2 子图（kiwisolver）、
  对数轴、图例、mathtext（DejaVu 与 STIX）、日期轴：Agg 画出的 RGBA 逐字节等于 x86-64 Linux 上 PyPI 的 matplotlib 3.11.2（Python 3.13，只用
  它自带的字体、不读本机的 matplotlibrc）；数据只用四则运算造（libm 的超越函数两边可能差一个 ulp，没试出差别，只是不依赖它）。存成 PNG
  （解出的像素相同；字节不同，Pillow 的 zlib 不同）、JPEG（经 Pillow，解出的像素相同）、SVG、PS、EPS（逐字节相同）、PDF（不压缩时只差字体
  子集名：前缀取 `hash()` 的字符集，盒里是 32 位，比时略去），都写进 `BytesIO`。pandas 的 `DataFrame.plot()`（日期索引）与 `Series.hist()`
  在另一个进程里画，与原生逐像素相同。C++ 抛的（坏的、截断的字体给 `FT2Font`，3 列的点给 `_path`，维数不对给 `_image.resample`，长度不对的
  z 给 `_tri`，2**24 宽的 `RendererAgg`，不存在的 charmap）、Qhull 经 longjmp 的（共线的点）都成 Python 异常，与原生一字不差；之后同一进程
  照常画，三个线程、fork 的子进程画出的也相同。
- **字体**：盒里没有系统字体，只有 matplotlib 自带的（DejaVu、STIX、Computer Modern 等）；中日韩的字画成方框并警告。fontTools 现造的
  字体（“中”“文”两个字形）经 `font_manager.fontManager.addfont` 与 `rcParams["font.family"]`、或放进 `~/.fonts` 让没有缓存的新进程找到，
  都画得出、不再警告，像素与原生相同（`check()`）；放进 `/usr/share/fonts/truetype/boxcjk/`（`mkrootfs --extra` 放的地方）也找得到
  （盒里试过一次）。嵌入方怎么加写在 [images.md](images.md) 的“字体”。字体缓存：第一次 `import matplotlib.pyplot`（经 `font_manager`）
  扫字体、写 `~/.cache/matplotlib/fontlist-v3.11.0.json`（设了 `MPLCONFIGDIR` 就在那里；26,961 字节），Node 里 `font_manager` 这一步第一次
  875 ms、之后 20–26 ms。**现在随镜像带上**（“要拍板的事”第 11 条）：`mkrootfs` 在所有文件（`--extra` 的在内）就位之后，用镜像自己的 python3
  在 Node 里的内核上 import 一次 `font_manager`、把它写的缓存放进镜像的 `/root/.cache/matplotlib/`（`fontCacheEntries`，`PYTHONHASHSEED=0`）。
  matplotlib 3.11.2 的 `_load_fontmanager` 只看 JSON 读得出、`_version` 等于 `FontManager.__version__`；自带字体存相对 `mpl-data` 的路径、
  别的存绝对路径，读时拼回；`findfont` 挑中的字体文件不见了才重建——所以带上的缓存在盒里原样用上，缓存之后才加的字体却不会被发现
  （缓存因此要在 `--extra` 之后做）。不定种子时两次做出的缓存不同（字体文件收在 set 里），定了逐字节相同。HOME 不是 `/root` 的进程用不上，
  照旧自己建。数字在下表与 [images.md](images.md) 的“Python 包”。
- **大图**：4000×3000（20×15 英寸、200 dpi），20 万点的折线、100 万像素的 `imshow`、2 万个散点，存 PNG（14.4 MB）：盒里 4.8–5.2 s、VmSize
  约 763 MB（wasm 的内存只增不减，即峰值）；原生 3.4–3.6 s、峰值 RSS 729 MB。
- **数字**（Node 是本机、新盒、镜像里装好；括号里是第二次）：

  | | 字节 |
  | --- | --- |
  | matplotlib 的 wheel（带 `.pyc`；不带） | 11,922,954（9,051,030；180 个 `.pyc`，解开 7,089,782 字节） |
  | 七个扩展，预处理前 → 后 | 10,544,377 → 6,577,877：`ft2font` 4,143,955 → 2,842,387（FreeType、HarfBuzz、libraqm、SheenBidi 在里面）、`_tri` 1,554,133 → 861,913、`_backend_agg` 1,216,361 → 640,131、`_image` 1,095,657 → 609,433、`_qhull` 1,030,036 → 744,953、`_path` 892,055 → 521,232、`_c_internal_utils` 612,180 → 357,828 |
  | 纯 Python 的 wheel，加 `.pyc` 后（发布的） | cycler 18,740（8,321）、fonttools 3,678,430（1,248,357）、packaging 357,873（129,956）、pyparsing 368,338（126,420）；另六个：python-dateutil 368,119（229,892）、six 29,525（11,050）、pydantic 1,429,281（494,865）、annotated-types 26,535（13,427）、typing-extensions 118,388（45,571）、typing-inspection 30,677（14,874） |
  | 镜像多（`--wheels matplotlib` 连同它要的十个；apps-d6 的程序，48,118,929 字节、3,441 个条目） | 24,826,894 字节、3,323 个条目（内容 78,192,184）；其中 numpy、Pillow、kiwisolver、contourpy、python-dateutil、six 9,177,211，四个纯 Python 包 4,061,688（不带 `.pyc` 时 1,348,370）；纯 Python 的包加 `.pyc` 之前整个是 21,996,441、2,870 个 |

  | | 新盒第一次 / 之后 |
  | --- | --- |
  | Node：`import matplotlib.pyplot`（第一次含建字体缓存约 0.85 s） | 3,056–3,154 / 1,252–1,493 ms（纯 Python 的包加 `.pyc` 之前第一次 3,755–3,970 ms，写 74 个 `.pyc`）；VmSize 52,644 kB（第一次 54,092 kB） |
  | Node：同上，镜像带字体缓存（本机同一时段、只差这个文件的两份镜像各 5 个新盒；不带的那份 4,199–4,576 / 1,908–2,110 ms） | 3,140–3,434 / 1,668–1,846 ms |
  | Node：第一次画图存 PNG（320×240） | 214–346 ms，再存一次 100–142 ms |
  | Chromium（本机，`46-wheels.mjs`，纯 Python 的包加 `.pyc` 之前） | `import matplotlib.pyplot` 4,228 / 1,306 ms，PNG 467 / 258 ms（整个进程 4,885 / 1,774 ms）；第一次取 126 个请求、16.78 MiB；启动到 shell 的请求与不带包的镜像相同（2 个、0.92 MiB） |
  | 工作站的回归一道里（各一次，几道同时跑；纯 Python 的包带 `.pyc`；第一次取 127–128 个请求、17.28 MiB） | Chromium 5,240 / 2,257 ms，PNG 620 / 441 ms；Firefox 4,560 / 2,160 ms，PNG 399 / 247 ms；WebKit（只作记录）5,068 / 1,372 ms，PNG 309 / 203 ms；启动到 shell 2 个请求、0.96 MiB，同不带包的 |
  | 同上，镜像带字体缓存（d8f 的整套回归，各一次；同样的程序包不带缓存的是 545f3f4 那一轮） | 第一次取 116 个请求、14.42 MiB（原来 128–129 个、17.28 MiB：不再读字体文件）；`import matplotlib.pyplot` Chromium 3,328 / 1,574 ms（原来 3,079 / 883），Firefox 6,268 / 3,283（5,434 / 1,749），WebKit 3,429 / 1,442（4,987 / 1,369）。这一轮机器更忙（“之后”也慢了 0.1–1.5 s），看第一次比之后多的：Chromium 2,196 → 1,754 ms，Firefox 3,685 → 2,985，WebKit 3,618 → 1,987 |

  库数（一个进程）：`import matplotlib.pyplot` 8 个（`ft2font`、`_path`、`_image`、`_c_internal_utils`、numpy 的 2 个、Pillow 的 `_imaging`、
  kiwisolver），存一张 PNG 9 个（`_backend_agg`），画等高线、三角剖分 12 个（contourpy、`_tri`、`_qhull`），`check()` 的主进程 12 个、它的
  pandas 进程 61 个。再加 pandas 61 个、`PIL.Image` 仍 61、`lxml.etree` 63 个；这之后画等高线要 64 个、三角剖分 66 个，超了现在的上限
  （`wheels.test.ts` 里前一条是用例，后一条先关着，等放宽上限的那一批合进来再开）。
- **matplotlib 自带的测试**（盒里：sdist 的 `lib/matplotlib/tests` 与基准图拷进装好的 matplotlib，pytest 9.2.0 离线装；原生：本机 Python 3.13 加
  PyPI 上的 wheel，同样的文件，只用自带字体）：`test_axes`、`test_figure`、`test_image`、`test_text`、`test_ft2font`、`test_path`、`test_triangulation`、
  `test_agg`、`test_backend_svg`、`test_backend_pdf`、`test_backend_ps`、`test_font_manager`、`test_mathtext`、`test_dates`、`test_contour`、`test_legend`、
  `test_png`，共 3,853 条。盒里（不装 pandas）2,669 过、0 败、1,184 跳过（443 s）；原生 2,687 过、1 败、1,165 跳过（117 s）。差的逐条归类：
  - 两边都跳过的 937 条图像比较要 Ghostscript、Inkscape 把 PDF、EPS、SVG 转成 PNG（两边都没装），另有 TeX、pikepdf、pytz 等同样的跳过。
  - 缺的东西：装上 pandas 的那 15 条（盒里再跑一遍，装了 pandas，都过）；Pillow 没带 AVIF（2 条）。
  - 平台差异：盒里没有 fontconfig（`fc-list`），2 条跳过。
  - 一个进程 63 个库：装了 pandas 再跑整套时，前面的测试已 import pandas，后面要 `numpy.fft`（specgram、psd）与 `_tri`/`_qhull`（`test_triangulation`
    全部）的 53 条得 `ImportError: … more than 63 libraries are loaded`；不装 pandas 时它们都过。
  - 原生那 1 条败的是 `test_get_font_names`：比的是系统字体，原生这边为了与盒里同样只用自带字体把系统字体去掉了，是对比的做法，不是缺陷。
  - 没有真缺陷（上面两个是 `check()` 先找到的）。
- **mplot3d 与 seaborn**（只试过，不进程序包）：`mpl_toolkits.mplot3d`（wheel 里的纯 Python）画曲面、线框、散点与 `bar3d`，seaborn 0.13.2（PyPI
  上的 wheel，盒里 `pip install` 2 s；不带 scipy）用一个 DataFrame 画 `scatterplot`、堆叠的 `histplot`、`boxplot`：像素都与原生相同。连 import
  的用时：3D 两张图盒里 1.7–1.8 s（原生 0.26 s），seaborn 一张 3.0–3.5 s（原生 0.55 s，61 个库）。
- **可复现**：同样的输入编进两个不同的输出目录，wheel 逐字节相同（`c73c55c0…ea62`）；`undated` 过；改了 `add_pyc` 的解释器之后重编仍相同。
- **程序包** `w10/apps-d7m.tgz` = `apps-d6.tgz` 加 matplotlib 与四个纯 Python 包的 wheel，六个已有的纯 Python 包换成带 `.pyc` 的，
  `wheels/SHA256SUMS` 跟上（96,213,029 字节，sha256 `cc719707…03cd`）；别的 64 个文件与 `apps-d6.tgz` 的逐字节相同。
- **测试**：`wheels.test.ts` 的配方表加这五个（各自 `check()` 的两条路；matplotlib 的 pip 路连同十个依赖与 pandas 装、查、卸，本机 98 s），
  `mkrootfs --wheels pandas`、`matplotlib`、`pydantic` 带上依赖，一个进程的库数（上面）；`46-wheels.mjs` 加一步。工作站整套回归（d75523c，
  程序包 `w10/apps-d7m.tgz`，`results/d7m-d75523c-1121-101120`，821 s）：类型检查过；单元 668/0；集成 1101/0（跳过 3 条：库数超 63 的那条、
  pip 的 wheel 夹具、GiB 级的大文件；这一道 740 s，同一天 `main` 的整套是 683 s）；Chromium 339/0；Firefox 337/0；不带程序包的 Chromium
  155/0；WebKit 334/1（只作记录：照例的 600 个进程一步）。前一轮（3e1f936，`results/d7m-3e1f936-1121-095753`）集成 1098/3：两条是这一批
  该跟着改的用例（pydantic 带上依赖后不再警告、一个进程 import 全部带 `.pyc` 的包超过 63 个库），改了；另一条是 `nodejs-vite` 的构建在盒里
  Rolldown panic（`parking_lot` 的 wasm 线程停靠“not supported”），不在已知偶发的清单里、与这一批无关，没复跑，下一轮过了。

### 第 6 步：Rust 扩展（jiter、pydantic-core、rpds-py 已做）

PyO3 写、maturin 构建的扩展与 C 扩展走同一个入口（`tools/toolchain/wheels/build.sh`），从钉死的 sdist 编成同样的侧模块与 wheel，
`mkrootfs --wheels` 照装。用法在 [toolchain.md](toolchain.md) 的“C 扩展”，目标在 [toolchain-rust.md](toolchain-rust.md) 的“共享库”。

- **配方**：`toolchain=rust` 的配方在 Rust 镜像里编（默认 `h5box-toolchain-rust:w12`，够用：侧模块的 libc 是解释器里的，构建机的 Python
  与 `python-cross.sh` 照常跑），`build()` 两行，调 `maturin_wheel`。maturin 1.16.0 的 wheel 与别的构建工具一样在 `sources` 里钉 sha256；
  它是 x86-64 程序，目标解释器的 pip 不认它的平台标签，所以构建工具一律改由构建机的 pip 装进去（纯 Python 的 wheel 装法不变：regex、
  PyYAML 用改后的 `build.sh` 重编，与 `apps-d5.tgz` 里的逐字节相同）。
- **目标的名字**：cargo 编 Rust 镜像的侧模块目标，std 随之从源码编（`-Zbuild-std=std,panic_abort`）。PyO3 的构建脚本用 target-lexicon
  解析 `TARGET`，`wasm32-wali-linux-musl-side` 的第五段只能是二进制格式（elf、wasm 等），解析失败即 panic；所以 `maturin_wheel` 把
  目标定义复制一份、名字换成 `wasm32-wali_side-linux-musl`（`-Zjson-target-spec`；厂商一段 `wali_side`，系统 linux、环境 musl 不变，
  `cfg` 全同），链接器与 RUSTFLAGS 照镜像给原名的那组。不用换 nightly、不改 std。
- **maturin 不认这个目标**：目标名它先用 target-lexicon 解析（`--target` 给名字或 JSON 的路径都得 “Unknown target triple”），解析得了的
  也过不了它给 Linux 的架构表（没有 wasm32：“wasm32 is not supported on linux”）。所以 maturin 照构建机的样子跑，不给 `--target`；cargo
  的目标经 `--config build.target=…` 给（maturin 只看命令行与 `CARGO_BUILD_TARGET`，不看 cargo 的配置，取产物按 cargo 的 JSON 消息）；
  平台标签取 `_PYTHON_HOST_PLATFORM`（目标解释器的包装带着，maturin 认它）：`linux_wasm32_wali`；它当作 x86-64 Linux 的 auditwheel
  跳过（`--auditwheel skip`）。
- **PyO3 的交叉配置**：`maturin_wheel` 从目标解释器的 sysconfig 写 `pyo3-config.txt` 给 `PYO3_CONFIG_FILE`：`version=3.14`、`shared=false`、
  `pointer_width=32`、`build_flags=`（空）、`ext_suffix=.cpython-314-wasm32-linux-muslwali.so`。PyO3 与 maturin 都只读它（maturin 认
  `ext_suffix`，PyO3 跳过它不认识的键）；不链 libpython 由 maturin 设的 `PYO3_BUILD_EXTENSION_MODULE` 管（rpds-py 的 PyO3 0.29 另开着
  `extension-module` 特性）。没用 `PYO3_CROSS_LIB_DIR`：maturin 不当这是交叉编译，会跑解释器取配置，`struct.calcsize("P")` 是构建机的 8。
- **crate 钉死、可离线重编**：sdist 带的 `Cargo.lock`、`--locked`；先 `cargo fetch` 两遍（各平台的 crate：maturin 的 `cargo metadata` 全要；
  `--target` 加 `-Zbuild-std`：std 的 crate），都进 `$PYTHON_SRC/cargo-home`，之后的构建 `CARGO_NET_OFFLINE=true`。三个包在
  `docker --network none` 加 `CARGO_NET_OFFLINE=true` 下照样编出（jiter 22 s、pydantic-core 78 s、rpds-py 25 s，含预处理）。路径照
  `common.sh` 换掉（构建目录 → `/build`，cargo-home → `/cargo`），扩展里只剩镜像里的 `/opt/rust/...`。
- **可复现**：同一个输出目录再编一遍（离线），三个 wheel 都逐字节相同；换个输出目录，扩展逐字节相同，wheel 只差 maturin 写进
  `.dist-info/sboms/*.cyclonedx.json` 的构建路径（`path+file:///…/build/<包>/…`，连带 `RECORD`），同 numpy 的 `__config__.py`。
- **crate 清单**：`<输出目录>/<包>.crates.txt`（`cargo tree -e normal,no-proc-macro --target <目标>`：名字、版本、许可，同 `crates.txt`）：
  jiter 22 个，pydantic-core 67 个（含 jiter 的 crate），rpds-py 9 个；许可只有 MIT、Apache-2.0、BSD-2-Clause、Zlib、Unlicense 的任选或组合
  与 Unicode-3.0（idna 用的 `icu_*` 等 15 个），没有 MPL、GPL 一类（逐个见 [third-party-programs.md](third-party-programs.md)）。wheel 里
  maturin 写的 CycloneDX 清单按它以为的平台（x86-64 Linux）列、带构建依赖，只作参考。

**`long` 64 位、指针 32 位，PyO3 对不对**（没发现截断）：

- Rust 的 `c_long`：rust-src 的 `core::ffi` 对 `all(target_arch = "wasm32", target_os = "linux")` 给 `i64`（注释“wasm32 Linux ABI uses
  64-bit long”），与 wali-musl 一致；扩展里量 `size_of::<c_long>()` 得 8。
- 签名：侧模块的每个 `env.*` 函数导入在 dlopen 时由引擎逐个比对类型（不符即 `ImportError`，不会悄悄错）。静态比对（`WebAssembly.Module.imports`
  与 `python3.wasm` 的导出，带类型）：jiter 105 个、pydantic-core 162 个、rpds-py 365 个，类型全同，`PyLong_AsLong` 是 `(i32)->(i64)`。
  pyo3-ffi 0.30.1 声明的全部函数另编一个侧模块逐个调用（零参数、走不到的分支；不入库）：声明 1,059 个，这个配置下有 977 个（其余
  属别的 Python 版本、PyPy、free-threaded、Windows），连同 std 用的 libc 共 1,039 个导入，1,032 个与解释器的导出类型全同，没有一个不同；
  没导出的 7 个：`PyCode_New`、`PyCode_NewWithPosOnlyArgs`、`PyFrame_BlockSetup`（pyo3-ffi 的旧声明，原生 3.14 也不导出，用到即装载失败），
  与 std 弱引用的 `pidfd_spawnp`、`pidfd_getpid`、`renameat2`、`__cxa_thread_atexit_impl`（缺了给 0，同 musl）。
- 转换：PyO3 按 `target_pointer_width` 选写法，这里走 32 位那一支：i8–i32 经 `PyLong_AsLong`（i64）再 `try_from`，u32、isize、usize
  经 64 位再 `try_from`，i64、u64 经 `…LongLong`，i128、u128 与大整数经 `PyLong_AsNativeBytes`：没有一处把 `long` 直接当窄类型。实测
  （自写的探测扩展，不入库）：i32、u32、i64、u64、isize、usize、i128、u128、`BigInt` 对 25 个边界值（0、±1、2³¹−1、2³¹、2³²±1、2⁶³−1、
  −2⁶³、2⁶⁴±1、2¹²⁷、2¹²⁸、±10⁴⁰ 等）进出都对，放不下的得 `OverflowError`（u128 的负数得 `ValueError`，原生同）；`#[pyclass]` 上这五种
  字段的读写同样；`len()`、下标、建 70,000 个元素的元组都对；下标 2³²+1 得 `OverflowError`（原生是 `IndexError`）。
- 三个包的 `check()` 各压一遍：jiter 的 JSON 整数（i64 与大整数）与缓存的大小（usize）；pydantic-core 的整数校验与序列化（i64、
  大整数）、界限（2³¹、2⁶³−1、2³²+1 的倍数）、长度与列表下标（usize，下标 70,000）、负的别名下标（isize）、decimal 的位数（u64，2⁶⁴+5
  得错）、时区偏移的约束（i32，2³¹ 与 2³²+3600 得错而不是取低位）；rpds-py 的大整数键（哈希是 32 位的 `Py_hash_t`）。jiter、
  pydantic-core 的 Rust 代码不直接调 `PyLong_As*`；`PyUnicode_New(len as isize)` 一类的长度在 2³¹ 以内。
- 与原生不同、属平台差异的：放不进 32 位 usize 的界限，原生照收、这里得 `SchemaError`（例如 `max_length=2**32 + 1`）；pydantic-core 的
  `check()` 两样都认，只不许取低位。

**panic**（只能 `panic=abort`）：

- 扩展里 panic：stderr 上是 `thread '<unnamed>' (<tid>) panicked at <文件>:<行>:<列>:`、消息、`note: run with RUST_BACKTRACE=1 …`，接着
  `abort()`：进程被 SIGABRT 结束（BusyBox sh 里退出码 134、打印 `Aborted`；Python 的 `subprocess` 得 `returncode -6`），同一进程的别的
  线程一起结束，`try`/`except` 接不住，stdout 里还没刷出去的丢掉。原生（PyO3 默认 unwind）是 `pyo3_runtime.PanicException`
  （`BaseException` 的子类），接得住、进程照常。扩展自己起的线程里 panic 也结束整个进程（原生是那个线程的 `join()` 得 `Err`）。
  `RUST_BACKTRACE=1` 只多一行 `stack backtrace:`（`unwind.c` 不回溯）。
- 正常使用走不到：校验失败是 `ValidationError`、JSON 不对是 `ValueError`，都是普通的错误返回；下面三个包的自带测试在盒里跑完没有一次
  中止，测试里也没有期待 `PanicException` 的用例。pydantic-core 里能 panic 的（`unwrap`、`py-clone` 特性的克隆）只在内部不变量坏了时，
  没逐处查。

**在盒里**（本机 Node；原生是本机的 CPython 3.14.6 与 PyPI 上的 wheel，同一版本的测试）：

| 测试 | 盒里 | 原生 |
| --- | --- | --- |
| jiter 自带的全部（sdist 的 `crates/jiter-python/tests`，35 个） | 35 过（5.8 s） | 35 过（1.8 s） |
| pydantic-core 自带的（pydantic 仓库 `v2.14.4` 标签的 `pydantic-core/tests`，去掉要 pytest-examples 的 `test_docstrings.py` 与 benchmarks） | 5,811 过、123 跳过、8 xfail、1 败（38.8 s） | 同（11.1 s） |
| pydantic 自带的 18 个模块（sdist 的 `tests/`：main、types、validators、json、json_schema、dataclasses、edge_cases、datetime、serialize、type_adapter、validate_call、generics、networks、types_typeddict、computed_fields、aliases、strict、root_model） | 3,283 过、138 跳过、15 xfail（35.0 s） | 同（8.4 s） |
| rpds-py 自带的全部（sdist 的 `tests/`） | 132 过（0.5 s） | 132 过（0.3 s） |

两边败的那一条是 `test_garbage_collection.py::test_exceptions_and_markers_report_python_references` 的 strict XPASS（测试标着 PyO3 freelist
的 GC 问题，这一版 PyO3 已修好），与平台无关。pydantic 的测试要 jsonschema（conftest 用它核对生成的 JSON Schema），jsonschema 经 referencing
要 rpds-py：盒里用的是这里编的 rpds-py 与 PyPI 上的 jsonschema 4.26.0、referencing 0.37.0、jsonschema-specifications 2025.9.1、attrs 26.1.0；
测试用的 pytest 9.2.0、hypothesis 6.155.7、dirty-equals、inline-snapshot、pytest-mock、pytest-timeout、pytest-benchmark、pytest-run-parallel
离线装进盒里，不进仓库与产物。没跑的：pydantic 别的 55 个模块（共 73 个）、mypy 插件、benchmarks。

**数字**：

| | wheel（字节） | 扩展（预处理前 → 后） | 装进镜像：镜像多、条目、内容 |
| --- | --- | --- | --- |
| jiter 0.19.0 | 192,446 | 663,809 → 549,098 | 196,029、15、601,284 |
| pydantic-core 2.50.5 | 1,506,693 | 5,652,491 → 4,645,293 | 连同下面四个 2,038,244、178、7,469,302 |
| pydantic 2.14.4、annotated-types 0.8.0、typing-extensions 4.16.0、typing-inspection 0.4.5（纯 Python，发布的 wheel 加 `.pyc`；括号里是发布的） | 1,429,281、26,535、118,388、30,677（494,865、13,427、45,571、14,874） | — | 见上一行（不带 `.pyc` 时量的） |
| rpds-py 2026.9.1 | 460,361 | 2,038,363 → 1,448,042 | 460,739、17、1,478,934 |

（工作站 16 线程：jiter 编 27 s、pydantic-core 编 48 s 连预处理 76 s、rpds-py 编 16 s 连预处理 30 s；每个扩展带一份 std，pydantic-core 与
jiter 是 fat LTO、rpds-py 不是。镜像是 apps-d5 的程序打的，只看差。）

- `import pydantic` 之后进程里装 1 个库（`_pydantic_core`；它链着 jiter 的 crate，不装 jiter 包）；再用 jsonschema 多 1 个（rpds）。
- Node（本机，新盒、镜像里装好，同一个 box 里三次）：`from pydantic import BaseModel` 第一次 1,469–1,648 ms，之后 285–333 ms；第一个模型
  的定义与校验第一次 280–290 ms，之后 100–125 ms（第一次用模型时 pydantic 才 import 它的 `_internal`）；VmSize 第一次 24,064 kB、之后
  21,056 kB（`python3` 本身约 8,400 kB）。PyPI 上的纯 Python wheel 不带 `.pyc`，第一次写进盒里 46 个；11-21 起 `build.sh` 给它们加上
  （`add_pyc`）：装了 pydantic 一族与 matplotlib 的镜像里新盒第一次 1,601–1,682 ms → 863–900 ms（两次，之后 338–386 ms 不变），不再写 `.pyc`；
  工作站回归一道里第一次 import 并用模型 Chromium 938 ms、Firefox 1,472 ms、WebKit 1,433 ms（取 36 个请求、4.69 MiB）。
- Chromium（本机，`46-wheels.mjs` 加的一步，镜像里装好）：`import pydantic` 并用一个模型，第一次 2,261 ms（整个进程 2,646 ms，取 33 个
  请求、4.20 MiB），之后 430 ms（584 ms）；启动到 shell 的请求与不带包的镜像相同（2 个、0.88 MiB）。工作站的回归一道里（两轮，第一次 / 之后，
  括号里是整个进程；都取 32 个请求、4.22 MiB）：Chromium 986–1,944 / 243–518 ms（1,174–2,309 / 367–714 ms）、Firefox 2,068–2,266 /
  460–518 ms（2,375–2,565 / 662–709 ms）、WebKit 5,033–5,217 / 798–807 ms（只作记录）。
- 线程（两个线程各校验一次；jiter、rpds-py 四个）、`os.fork()`、`multiprocessing` 的 fork 池、`subprocess` 之后用：各 `check()` 都过。

**测试**：`tests/integration/wheels.test.ts` 的配方表加上这七个（各自的 `check()`：盒里 pip 装与镜像里装好两条路），另加
`mkrootfs --wheels pydantic,pydantic-core,annotated-types,typing-extensions,typing-inspection` 不报缺依赖、少了 pydantic-core 与
typing-extensions 时报；浏览器步骤 `46-wheels.mjs` 加一步（上面的 Chromium 数字）。wheel 不入库：工作站的程序包 `w10/apps-d6r.tgz`
（= `apps-d5.tgz` 加这七个 wheel，`SHA256SUMS` 跟上，74,721,742 字节）带着，没有时这些用例带原因跳过。
工作站整套回归（8ca5f51，程序包 `w10/apps-d6r.tgz`）两轮。第一轮（`results/d6r-8ca5f51-1121-064833`）：类型检查过；单元 656/0；集成
1065/0（跳过的 2 条与 `main` 相同，655 s；同一天 `main` 的整套是 1051/0、628 s）；Chromium 323/0；不带程序包的 Chromium 141/0；
Firefox 314/7：第一分片的 Vim 一步 30 s 内没见到 Vim 的画面（平时 1.2–1.4 s），之后这一页在终端上打字的 6 步跟着败（终端停在 Vim 里，
后面的步骤打的字进了 Vim）；这一分片的步骤文件（含 `46-wheels` 的 pydantic 一步）在 Vim 之后、都过，Vim 一步与这一批的改动无关，
不在已知偶发的清单里，没查清。第二轮同一棵树（`results/d6r-8ca5f51-1121-072633`，710 s）全过：类型检查过；单元 656/0；集成 1065/0
（640 s）；Chromium 323/0；Firefox 321/0（Vim 一步 1,328 ms）；不带程序包的 Chromium 141/0。WebKit 两轮都是 318/1（照例的 600 个
进程一步 `ENOMEM`，只作记录）。

没做的：orjson（许可含 MPL-2.0，C 部分要另给 cc 的目标设置）、cryptography（还差 cffi、libffi 与 OpenSSL，见“各包在哪一步之后可用”）；
jsonschema 一族的配方（纯 Python，照 `six.sh` 加即可）；带 C 代码的 crate（cc crate 不认得侧模块的目标名，三个包都没有）；panic=unwind。

### 第 7 步：一个进程 255 个库（已做）

一个进程能装的库从 63 个放宽到 255 个：numpy、pandas、Pillow、lxml 一起 import 是 66 个，连两个包只供测试与少数功能用的扩展逐个 import 是
76 个（Pillow 的 `_imagingtk` 除外：它是给 `ImageTk` 的，盒里没有 tkinter），在重编的 `python3.wasm` 里都装得下。

- **做法：表仍是静态的，格数由登记表自己说**。`patches/wali-musl-dlopen.patch` 的 `H5BOX_DL_MAX_LIBS` 64 → 256（镜像
  `h5box-toolchain:d7l`），布局与版本（1）不变。登记表本来就记着 `max_libs`、`max_threads`，各项的位置是这两个数的函数（线程格在前）；运行时
  原来要求两者都是 64、否则当作没有登记表，现在读出这两个数来定位各项、判断满没满（`src/runtime/dl.ts`，`max_libs` 取 2–65536：
  `RTLD_GLOBAL` 的名次只有 16 位）。旧 libc 编的程序（64 格：`apps-d6` 与已发布程序包的 `python3.wasm`、夹具 `musl-dl.wasm`、`cxxdl.wasm`，
  专门留的 `dlcap-reg64.wasm`）在新运行时上照旧，到 63 个为止。不升登记表的版本：升了旧运行时一样不认（下一条），新运行时还得认两个版本，
  布局又没变。
- **新 libc 的程序放到旧运行时上**：旧运行时见到 256 格的登记表当作没有，每个 `dlopen` 都失败，`dlerror` 是“dynamic loading is not set up
  in this program (link it with wali-cc -rdynamic)”（`dltest lots` 先这样失败：`lots: 0 loaded; then …`）；Python 是 import 扩展时的
  `ImportError`，解释器与标准库照常。所以带新 `python3.wasm` 的程序包要配这一版起的 dist；旧程序包配新 dist 照常（63 个）。
- **为什么 256 格、静态**（数字是 `dltest lots`：装 N 个 `libbasic.so` 的副本；工作站 Node 22.23，限 16 个线程，每个 N 三轮，“之后”是
  同一批文件在新进程里、模块从内核来）：
  - 每个能装库的程序：登记表 24,608 → 95,264 字节（+70,656），都是零：链接产物大 70,658 字节（`python3.wasm` 14,180,458 → 14,251,116），
    预处理后 Binaryen 的 memory-packing 把零去掉，只大 2 字节（20,730,826 → 20,730,828）；初始内存 85 → 86 页，每个进程多 64 KiB，fork
    多复制的这 70 KB 量不出来。
  - dlopen、起线程、fork 的代价随**装了几个**涨，与格数无关（运行时只在找“已装过的同一路径”时扫已提交的项）；按需长的表要升版本、
    libc 与运行时各多一套分配与搬迁（句柄就是表项的地址），省下的 70 KB 不值。
  - 起线程、fork 的子进程都要把每个库实例化一遍（“设计”的“线程”），所以随库数线性涨，而且每个比前一个略贵：Node 22 的 V8 里用到函数表的
    实例越多、表越长，`new WebAssembly.Instance` 与 `Table.grow` 越慢（小基准：一张表 256 个实例时每次 grow 0.19 ms、实例化 0.31 ms，
    64 个时 0.07、0.12 ms）。重放原来每个库长两次表，现在先一次长够（`growFor`）；下表箭头前后是改之前、之后。三种浏览器都比 Node 22 快（下文）。

| N（libbasic.so 的副本） | 0 | 63 | 128 | 200 | 255 |
| --- | --- | --- | --- | --- | --- |
| dlopen 最后一个，“之后”（第 1 个含第 0 项：1.7–3.2 ms） | — | 0.40–0.49 ms | 0.68–0.88 ms | 0.89–1.05 ms | 0.86–0.96 ms |
| 起一个线程并 join（每次表长两次 → 一次长够） | 2–3 ms | 22–23 → 14–18 ms | 49–57 → 41–49 ms | 90–111 → 68–72 ms | 120–137 → 109–121 ms |
| fork、子进程调遍各库、退出、wait（同上） | 3–5 ms | 19–25 → 16–20 ms | 51–57 → 37–40 ms | 85–102 → 84–86 ms | 145–174 → 109–130 ms |
| 进程的 VmSize | 2,528 kB | +447 kB | +913 kB | +1,430 kB | +1,824 kB |

  每个库约 7.2 kB 的 VmSize：数据的一页与内核持有的 3.2 KB 文件（“内核持有库”）；JS 一侧每个线程每个库一份实例，不计。第一次装（要编）
  的 dlopen 第 63、200、255 个是 0.7、1.1–1.5、1.05–1.27 ms。浏览器（工作站的整套回归里的 `78-dl`，一轮）：

| 255 个库（`lots`） | dlopen 第 1、63、200、255 个 | 起线程并 join（没有库时） | fork、wait（没有库时） | 这一步 |
| --- | --- | --- | --- | --- |
| Chromium 153 | 7.40、0.65、0.88、0.97 ms | 29.4 ms（5.9） | 48.2 ms（18.7） | 558 ms |
| Firefox 155 | 17.92、1.14、7.02、8.00 ms | 46.2 ms（7.3） | 74.2 ms（8.1） | 1,588 ms |
| WebKit 26.6 | 11.46、0.82、1.10、1.52 ms | 48.5 ms（8.5） | 32.7 ms（9.5） | 803 ms |

- **线程格**（`H5BOX_DL_MAX_THREADS` 64）：libc 与运行时都不用（握手在内核里，“设计”的“线程”），第 65 个线程与前面的无异：`many` 用 66 个
  线程在等时 dlopen、都调到了新库（第 2 步起；130 个也一样，本机 `dltest many /opt/dl 130`），`lots` 里一直等着的线程追上 255 个库。
  没改：改它要动布局，只省 1 KB。
- **内核**：没有进程持有的库原来留 64 份，装了 64 个以上的进程退出后，下一个进程再装要重读重编一部分；改成 256 份（字节仍 ≤ 64 MiB，
  18 个 wheel 的 85 个扩展共 38.7 MB）：两个进程先后装同样的 255 个库，第二个一个也不编（原来又编了 383 次）。别处没有按个数卡的：
  `dl_sync` 不按线程登记，持有的内容按字节记账，函数表没有上限（`--growable-table`；255 个小库时约 1.3 万格）。
- **`dlclose` 不腾格子**（第 6 条：不卸载）：同一个文件关了再开得到原来那项，不多占；关掉 255 个之后第 256 个仍被拒（`lots`）。所以反复
  装卸**不同**的文件会把表用完，一直开着的程序（Python 不关扩展）碰不到。腾格子要先能卸载（各线程的实例与表格、可能还在栈上的帧），不做。
- **工具链镜像 `h5box-toolchain:d7l`**（id `sha256:cd2700ef9d0f…`，1.69 GB；LLVM、UAPI 有缓存时 83 秒）：sysroot 的 2,968 个文件只有
  `libc.a` 不同（带异常、位置无关的几份 libc++ 也重编了，逐字节相同）；不调 dlopen 的程序与 d6x 编的逐字节相同（`tests/programs/musl/hello.c`
  54,862 字节、sqlite3 2,261,459 字节）；`check-dl.py` 全过。Rust 镜像不重建：侧模块不带 libc（jiter、pydantic-core、rpds-py 的扩展里
  没有登记表的导出、导入，也没有它的魔数），`tests/programs/dl/` 的 22 个 C/C++ 库在 d7l 上重编与 w13 编的逐字节相同。
- **`python3.wasm`**（d7l 上、d5 的做法与源码目录，编 59 秒、预处理 191 秒）与 `apps-d6` 里的比：导入导出相同；19,506 个函数里 12,467 个
  相同，其余 6,752 个只差地址：35,835 处常量与访存偏移大 70,656（登记表之后的数据整体后移），2 处是 libc 的 63 → 255（`h5box_dl.c` 对
  句柄的检查），1 处是一个后移的地址乘 1103515245（musl 的 malloc 没有 `AT_RANDOM` 时拿地址做种子）；226 个全局变量的初值大 70,656；
  3,178 个数据段里 996 个不同，差的 8,445 个字是后移的地址，余下一处是登记表的 `max_libs` 64 → 256。`python3-lib.tar.gz`、
  `python3-dev.tar.gz` 逐字节相同，18 个 wheel 不重编。速度不变（同一个 box 轮流 3 轮取最好，`apps-d6` / d7l）：`-c pass` 28.0 / 27.4 ms，
  fib(25) 17.0 / 17.5，json 66.6 / 65.9，re 50.0 / 51.5，sort 200k 10.0 / 9.7 ms。
- **测试**：`dl.test.ts` 的 `lots`（共用用例，浏览器 `78-dl` 也跑）：255 个库各调一次、各有各的数据，一直等着的线程、新起的线程、fork 的
  子进程都调得到，第 256 个被拒、进程照常，`dlclose` 之后仍被拒；`dlcap-reg64.wasm`（d6x 编、64 格）装 64 个 `libver1.so` 的副本，到 63 个
  为止；第二个进程一个也不编。`python-ext-cases.ts` 的 `pyExtMany` 与 `wheels.test.ts` 的两条库数用例按程序包里解释器的格数断言
  （`registryEntries` 从程序的数据里读）：新解释器 255 个 h5ext 的副本之后 `ImportError`，四个包全部装得下；`apps-d6` 的解释器照旧 63 个。
  带登记表的夹具：`dltest.wasm` 在 d7l 上重编（加了 `lots`）；`musl-dl.wasm`（w13）、`cxxdl.wasm`（d6x）不重编，它们测的与格数无关，
  留着也是旧 libc 程序在新运行时上照常的证据。
- 工作站整套回归（1491cc7，程序包 `w10/apps-d7l.tgz` = `apps-d6.tgz` 换上这个 `python3.wasm`，别的 70 个文件逐字节相同；
  `results/d7l-1491cc7-1121-092127`，767 s）：类型检查过；单元 668/0；集成 1093/0（跳过的 2 条与 `main` 相同，696 s；`main` 的 1ff5ea2 是
  1090/0、683 s）；Chromium 339/0；Firefox 337/0；不带程序包的 Chromium 156/0；WebKit 334/1（照例的 600 个进程一步 `ENOMEM`，只作记录）。

### 各包在哪一步之后可用

| 包 | 用到什么 | 哪一步之后 | 说明 |
| --- | --- | --- | --- |
| regex | C | 4（已做） | 配方 `wheels/regex.sh`；一个 getter 的签名不对，靠调用跳板；自带的 103 个测试全过（要 `sum()` 的补丁，见“第 3 步”） |
| markupsafe | C | 4（已做） | 配方 `wheels/markupsafe.sh`（`_speedups`） |
| pyyaml | C（Cython 生成）+ libyaml | 4（已做） | 配方 `wheels/pyyaml.sh`：libyaml 0.2.5 位置无关、隐藏符号编进扩展；`CSafeLoader`/`CSafeDumper` 往返 |
| numpy | C、C++、meson；不带 BLAS 用自带的 lapack_lite | 4（已做） | 配方 `wheels/numpy.sh`；C++ 的 throw 由补丁处理（“第 4 步”的表），只有内存不够时中止而不是 `MemoryError`；测试子集见“第 4 步” |
| pillow | C + libjpeg、zlib、libpng 等；libjpeg 用 setjmp | 4（已做） | 配方 `wheels/pillow.sh`：libjpeg-turbo、libpng、FreeType、libwebp、OpenJPEG、zlib 静态链入，setjmp 走 (ii) 的 WebAssembly 异常；一个补丁（`long` 比 `Py_ssize_t` 宽）；没有 lcms2、libtiff、Raqm 等（“第 4 步”的 Pillow 与 lxml 一段） |
| lxml | C（Cython 生成）+ libxml2、libxslt | 4（已做） | 配方 `wheels/lxml.sh`：libxml2 2.15.4、libxslt 1.1.45、zlib 静态链入，用 sdist 生成好的 C；字符集用 musl 的 iconv，写不出中文、韩文的编码（`LookupError`）；读 `.gz` 要 `decompress=True` |
| pandas | Cython 的 C/C++ + numpy；meson-python | 4（已做） | 配方 `wheels/pandas.sh`，三个补丁（“第 4 步”的 pandas 一段）；要 python-dateutil、six（纯 Python，配方取发布的 wheel）；容器长不动时中止而不是 `MemoryError`；要 ctypes 的两处（Windows 的剪贴板、经交换协议从别的库转来的 frame）不能用；`compression="zstd"` 要 zstandard 包（没编；经 `compression.zstd` 的文件对象读写可以） |
| kiwisolver | C++（cppy）、setuptools | 5（已做） | 配方 `wheels/kiwisolver.sh`，C++ 异常；matplotlib 要它 |
| contourpy | C++（pybind11）、meson-python + numpy | 5（已做） | 配方 `wheels/contourpy.sh`，C++ 异常；matplotlib 要它 |
| matplotlib | C++（pybind11）+ FreeType、HarfBuzz、libraqm、SheenBidi、Qhull；meson-python | 5（已做） | 配方 `wheels/matplotlib.sh`，C++ 异常，C 库走它自己的 meson 子项目；两个补丁（FT2Image 的尺寸、pybind11 的 `long`）与一个不编 `_tkagg` 的；要 cycler、fonttools、packaging、pyparsing（纯 Python，配方取发布的 wheel）；中日韩的字要嵌入方加字体；自带测试与原生的结果相同（“第 5 步”） |
| jiter、pydantic-core | Rust（PyO3）、maturin | 6（已做） | 配方 `wheels/jiter.sh`、`wheels/pydantic-core.sh`；pydantic 与它要的 annotated-types、typing-extensions、typing-inspection 是纯 Python，配方取发布的 wheel；自带测试与原生的结果相同（“第 6 步”）；扩展里 panic 时整个进程中止，原生是 `PanicException` |
| rpds-py | Rust（PyO3）、maturin | 6（已做） | 配方 `wheels/rpds-py.sh`；jsonschema 经 referencing 要它（这两个与 attrs、jsonschema-specifications 是纯 Python，没做配方） |
| orjson | Rust（PyO3）+ 自带的 C（yyjson） | 6 | 没做：许可含 MPL-2.0（`MPL-2.0 AND (Apache-2.0 OR MIT)`），能不用就不用；C 部分经 cc crate 编，cc 不认得侧模块的目标名，要另给 `CC_<目标>` 等 |
| cryptography | Rust + OpenSSL + cffi | 6 | 没做。还差：cffi 的 `_cffi_backend`（C 扩展，链 libffi；libffi 没有 WALI 的移植，它的闭包要运行时生成代码，wasm 里只能像 Emscripten 那样借 JS）；cryptography 50.0.2 的 Rust 扩展经 cc crate 编 cffi 生成的 C 与 OpenSSL 的绑定（cc 同样不认这个目标名）；OpenSSL 3 编成位置无关、隐藏符号的静态库链进扩展（`build-python.sh` 有交叉编译的做法） |
| scipy | C、C++、Fortran、BLAS/LAPACK | 不在计划里 | 工具链没有到 wasm32 的 Fortran 编译器；也要 BLAS |

python-dateutil、six、cycler、fonttools、packaging、pyparsing 等不在表里：纯 Python，什么平台都能装（配方钉住版本与 sha256，加上 `.pyc`）。

## 要拍板的事

1. **wheel 从哪里来、放在哪里**（已定，11-21）：我们编、程序包带上，**预装进镜像、由嵌入方挑装哪些**（`mkrootfs --wheels`；镜像按块按需
   取，没 import 的不花流量，不必给盒多放行一个装包的主机，版本随镜像的摘要固定）；配方公开（`tools/toolchain/wheels/`）。另两条路
   （盒里 `pip install` 本地 wheel、经静态索引装）照样能用、有测试，镜像的 `pip.conf` 不加索引地址。
2. **平台标签与 `EXT_SUFFIX`**（已定，第 3 步做了）：`EXT_SUFFIX=.cpython-314-wasm32-linux-muslwali.so`，wheel 的平台标签
   `linux_wasm32_wali`（盒里打过补丁的 `sysconfig.get_platform()` 给 `linux-wasm32-wali`）。
3. **(i)/(ii) 的默认**（已定）：(ii)（不过 Asyncify）为默认，个别包按需 (i)。
4. **libc 的默认可见性**：要重建镜像（静态程序的代码不变，只是名字段里的可见性），之后编的 Rust 镜像随之重建。
5. **execve 的展开方式**（已定，第 5 步做了）：陷阱错误对象。Node 22.23 与 Chromium 153、Firefox 155、WebKit 26.6（页面与 Worker 里）
   都让它穿过每个 `catch_all`（旧编码与 try_table 都是），同一个对象反复抛也一样；造一个 1–6.5 µs、每个 Worker 一次，抛它与抛普通对象
   一样快，bash、Lua、Python、exec 的用时不变（“第 5 步”）。它还管住了 exec 换 Worker 管不住的：longjmp、进程退出时被放开的线程
   （`ThreadReleased`）、运行时自己的错误。依据是引擎的行为而不是规范（“没查清”第一条），所以写成了测试：单元测试与浏览器步骤
   `79-cxx` 先查引擎，引擎哪天改了，第一条失败的就是它。
6. **tzdata 编成 fat**（已定，改了）：`build-tzdata.sh` 原来用 zic 默认的 slim，dateutil 2.9 的 `tz.gettz()` 读它每个时区都是 UTC
   （“第 4 步”的 pandas 一段）。现在 `zic -b fat`（Debian 的做法），每个文件再带一份 32 位的转换表：2026f 在 `h5box-toolchain:w10` 上编，
   时区文件 353,326 → 552,152 字节（602 个，名字不变），`tzdata.tar.gz` 114,476 → 178,811 字节；dateutil 到 2037 年都对（2038 年起又成了
   标准时间，32 位的表到头），musl、标准库 zoneinfo 照旧（userland 的 `date` 与时区用例、Python 的用例都过）。程序包 `w10/apps-d5.tgz` 带着。
7. **一个进程 63 个库**（已定，第 7 步做了）：numpy、pandas、Pillow、lxml 的扩展全部 import 是 66 个，超过原来每进程 63 的上限（登记表
   64 格，第 0 项是主程序；常用的部分 60 个）。没走“不编 lxml 那几个 Cython 模块”的省法（只省 5–6 个、那几个模块变慢），放宽了：libc 的
   登记表 256 格（镜像 `h5box-toolchain:d7l`、重编 `python3.wasm`），运行时按登记表里的格数办事，一个进程 255 个库；旧 libc 编的程序仍是 63 个。
   matplotlib 与 pandas、`PIL.Image`、`lxml.etree` 一起是 63 个，再画等高线、三角剖分要 64、66 个（“第 5 步”的 matplotlib 一段），放宽之后装得下。
8. **中文、韩文编码的写出**（已定，11-21：先照现在）：musl 的 iconv 只把 GBK、GB18030、Big5、EUC-KR 转成 Unicode、不反过来，lxml 的 `tostring(encoding="GBK")`
   与 `XMLParser(encoding="GBK")` 得 `LookupError`（读带声明的文档照常，写可以经 Python 的编解码）。可选：照现在；带 GNU libiconv
   （LGPL-2.1，要随 release 给对应源码，规则是能不用就不用）；给 wali-musl 补这几种编码的写出方向（改 libc、换镜像）。都没做。
9. **python-docx、openpyxl、python-pptx 进不进程序包**（已定，11-21：先不放，盒里 `pip install` 在线装；程序包只带原生的包与它们
   离不了的纯 Python 依赖）：都是纯 Python（wheel 共约 1.2 MB，连 typing_extensions、et_xmlfile、XlsxWriter），
   下游要 lxml 主要就是为了它们，在盒里都试过（“第 4 步”）。
10. **纯 Python 的 wheel 要不要也带 `.pyc`**（已定，11-21：带；第 6 步量的）：现在原样取 PyPI 上发布的 wheel（不带 `.pyc`），镜像路第一次 import 时
    Python 自己编、写进盒里（pydantic 46 个）。给 pydantic 一族加上 `.pyc`（`add_pyc` 的做法，要在工具链镜像里用构建机的 Python 编，
    wheel 就不再是发布的原样）：Node 里新盒第一次 `from pydantic import BaseModel` 从 1.5–1.6 s 到 1.2 s，pydantic 的 wheel 从 494,865 字节
    到 1,429,281 字节（106 个 `.pyc`，解开 2,281,011 字节）。
11. **matplotlib 的字体缓存随镜像带上**（已定，做了；随 v0.4.0）：原来每个新盒第一次 `import matplotlib.pyplot` 扫一遍字体、写 26,961 字节的
    `~/.cache/matplotlib/fontlist-v3.11.0.json`。现在装了 matplotlib 的镜像由 `mkrootfs` 在所有文件（`--extra` 的字体在内）就位之后，用镜像
    自己的 python3 生成一份放进 `/root/.cache/matplotlib/`（`fontCacheEntries`，自己拼条目的在加完文件之后调；`PYTHONHASHSEED=0`，镜像仍可复现）。
    不改 `/etc/profile`、不设 `MPLCONFIGDIR`：HOME 不是 `/root` 的进程照旧自己建。做不出来时警告、不放缓存、镜像照打。没装 matplotlib 的镜像不变。
    数字见“第 5 步”的 matplotlib 一段与 [images.md](images.md) 的“Python 包”。
12. **`mkrootfs --wheels` 连同依赖一起装**（这一批改了，可退）：原来只装点了名的，缺的依赖只警告；现在程序包的 `wheels/` 里有的一并装上（不写
    `REQUESTED`，同 pip 装依赖），`--wheels matplotlib` 一条就装上 11 个包。退回只要还原 `wheelEntries` 的那个提交。

## 风险

- **函数指针类型不符**：WebAssembly 的间接调用逐个比对签名，C 扩展里“把少一个参数的函数强转成多一个参数的指针”在 x86 上无害、在这里陷入
  （`regex` 就碰上了）。CPython 在 Emscripten 上用调用跳板挡住了最常见的几处（`PyCFunction`、getter、setter、`tp_call`），第 3 步照样做了；
  但跳板之外的地方（类型槽、库之间的回调）只能逐个包修。Pyodide 维护的补丁是可参考的线索（只看说明，不抄代码）。
- **`long` 比 `Py_ssize_t` 宽**：WALI 的 `long` 64 位、指针与 `size_t` 32 位，别的平台没有这种组合；把 `long` 赋给 `Py_ssize_t`、以为
  两者一样宽的代码静默截断（CPython 自己的 `sum()` 就是，第 3 步）。第三方扩展里还会有，只能跑它们的测试逐个找。PyO3 本身没有这个问题
  （它的整数转换都经 `try_from`，`c_long` 是 i64，第 6 步）；Rust 扩展里自己 `as` 强转的仍要逐包看。pybind11 3.1.0 有：C++ 的 `long` 转成
  Python int 时经 `ssize_t` 截断（第 5 步的 matplotlib 一段），补丁只打在 matplotlib 的配方里；以后别的 pybind11 写的包要照样打（contourpy 的
  接口不经这条路）。
- **Rust 扩展的 panic 结束整个进程**：只能 `panic=abort`（第 6 步），原生能接住的 `PanicException` 在这里是 SIGABRT，同进程的线程、没刷出的
  输出一起丢。要 unwind 得先让 execve 与 longjmp 的展开不经 Rust 的清理代码（第 10 条，与 C++ 异常同一件事）。
- **maturin 与 PyO3 认目标的方式随版本变**：现在靠 maturin 不知道目标（照构建机跑、`build.target` 与 `_PYTHON_HOST_PLATFORM`）与目标名能让
  target-lexicon 解析（第 6 步）。升级 maturin、PyO3 时先编一遍：标签不对、扩展不是侧模块，`wheels.mjs check` 当场拦下。
- **性能**：位置无关代码经 GOT 与导入调用 libc，比静态链接慢一些（SQLite 侧模块比编进主程序慢 4–13%，第 3 条）；过 Asyncify 的再慢 68–76%。
- **每个线程每个库一份实例与 TLS**：线程多、库多（numpy 有十几个 `.so`）时内存与装载时间随之乘上去；每个新线程要重放全部库（原型里在线程起来时同步编译，
  产品里由内核下发编好的模块）。上限放到 255 个之后更显：工作站 Node 里装着 255 个小库时起一个线程约 110–120 ms、fork 约 110–130 ms，
  而且每个库比前一个略贵（Node 22 的 V8 实例化与长表都随用这张表的实例数变慢，第 7 步）；Python 的 `subprocess` 每次 fork 都付这笔。
- **跨模块的 C++**：`-Bsymbolic` 让每个库用自己的内联函数与 typeinfo 副本；带异常的那套按名字比 type_info，跨库的 `dynamic_cast`、按类型
  接异常都对（第 5 步），不带异常的仍按地址比（跨库的 `typeid` 相等会不成立）。每个 C++ 库带一份 libc++（约 50 KB 起，带异常的约 250 KB 起）
  或共用 `libc++.so`；各份 libc++abi 各有自己的“当前异常”（线程局部），在一个库的 catch 块里调另一个库的函数做 `throw;` 找不到要重抛的
  异常（`std::terminate`），没有测、没见过这样写的扩展。
- **浏览器**：dlopen 在进程的 Worker 里同步编译（`new WebAssembly.Module`），三家的 Worker 里都没有大小限制，但编大库要几十毫秒
  （16 MB 的模块 22–72 ms，各家的数字在 [architecture.md](architecture.md) 的“浏览器差异”），dlopen 时已在跑的线程还要每个各编一次；
  表长到 2^20 格 Firefox 4 ms、Chromium 45–52 ms、WebKit 117–153 ms。库多、线程多的程序（numpy）在浏览器里装的用时要到第 3、4 步实测。
- **第三方 C 库的可见性与漏链**：头文件里自带 `visibility("default")` 的库（FreeType、libwebp）`-fvisibility=hidden` 盖不住；漏链的函数
  wasm-ld 不报错、做成导入，解释器自己有的（zlib）就被顶上。配方用 `linked_in` 核对；setuptools 下环境里的 `CFLAGS` 顶掉解释器的
  `-O3`、`-DNDEBUG`（Pillow、lxml 的第一版就这样），`pip_wheel` 拒绝它。
- **工具链默认值随版本变**：`--unresolved-symbols=import-dynamic`、`__wasm_call_ctors` 的导出、TLS 的处理都是 LLVM 23 的现状，升级 LLVM 时要重跑
  `tools/toolchain/check-dl.py`（它的 `default` 几行记着这些默认值）。

## 没查清

- **陷阱错误对象穿过 `catch_all` 是否有规范依据**：四个引擎行为一致、反复抛也一样（第 5 步），SpiderMonkey 有专门守着它的测试；JS-API
  规范“创建宿主函数”一节读来是把 JS 抛出的任何值包成 JSTag 的异常（那就接得住），没找到写明陷阱例外的地方。第 5 步依赖它，单元测试与
  浏览器步骤先查引擎。
- **numpy 的测试集**：跑了一部分（“第 4 步”），没跑的列在那里；没和原生的比速度；是哪一处调用要 long double 的格式化没查。BLAS、SIMD
  分派都关着，打开它们要的工作没估。
- **大库在浏览器里的全部代价**：Worker 里同步编译没有大小限制，编的用时量了（architecture.md 的“浏览器差异”）；Node 里同步编
  3.8 MB 的 `_multiarray_umath` 只要 3–11 ms，1.1 MB 的 SQLite 1.6–3 ms，V8 是函数第一次被调时才编，各家在第一次调用时还要多付多少、
  numpy 那样十几个库在浏览器里装完要多久，没量。
- **PIE 主程序**、`dladdr`、`dl_iterate_phdr`、`RTLD_NEXT`：没做（`RTLD_NEXT` 现在得“invalid library handle”）。
- **宿主久不调度的线程**：dlopen 等别的线程至多 2 秒。到时还没进来的线程一直留着信号字，下一个循环头、导入或 wait 指令之后先追上；
  它若在这之前就从内存里读到新库的函数指针并调用（中间不经任何循环头、导入、wait），会陷入（表下标越界）。只在宿主 2 秒以上
  不调度一个线程时才可能，没有造出来过。
- **已在跑的线程每个都编一次新库**：它们收不到消息（浏览器里没有同步收消息的办法），只能从内核读回内容自己编。V8 的同步编译
  几乎只做校验（见第 2 步的数字），Firefox、WebKit 编大库时线程多的代价没量。
- **`side_depth` 包装的开销为什么随机器差这么多**：同一版 V8，工作站（Zen 4）上每次进库多 4–6 ns，本机（Xeon）约 1 ns（第 2 步的
  性能）；是导入的可变全局变量的读写、多出的一层调用还是没被内联，没拆开量。
- **几个进程同时第一次装同一个库**：模块在内核拿到之前起的进程各自编一次（之后的进程不再编）。
- **没过信号检查的主程序**：线程只在发调用时进来，dlopen 等它们可能等满 2 秒（预处理过的程序都有信号检查）。
- **`regex` 在浏览器里**：三家只量了夹具 `h5ext` 的 import；`regex`（764 KB）在浏览器里 import 与匹配的用时没量（第 3 步）。
- **别的第三方扩展里 `long` 与 `Py_ssize_t` 混用**：`regex` 靠 CPython 的 `sum()` 补丁才全过；第三方 C 代码里把 `long` 当
  `Py_ssize_t` 用的有多少，只能在第 4 步逐包跑它们的测试时找。
- **pandas 的测试集**：跑了十组（“第 4 步”的 pandas 一段），`tests/frame`、`tests/series`、`tests/arithmetic` 等没跑。
- **Pillow、lxml 的测试集**：Pillow 只跑了核心与 PNG、JPEG、WebP、GIF、BMP 的那些文件，其余格式（`test_file_tiff`、`ico`、`psd` 等）
  没跑；lxml 的 `test_css`（要 cssselect）、`test_http_io` 没跑。libjpeg-turbo 不带 SIMD 比原生慢多少没单独量（只有 4096² 那一项的总数）。
- **pydantic 的测试集与 pydantic-core 里的 panic**：pydantic 跑了 18 个模块（“第 6 步”），另 55 个没跑；pydantic-core 里能 panic 的地方
  （`unwrap`、`py-clone` 的克隆）没逐处查，只知道两个包的测试走不到。
- **装着很多库时浏览器里起线程与 fork 的用时怎么涨**：Node 22 的 V8 每个实例化与长表随用这张
  表的实例数变慢，三种浏览器装着 255 个库时起线程只要 29–49 ms（第 7 步），是不是新版 V8 改了函数表的做法没核对；浏览器里只量了 255 个
  这一个点，随库数怎么涨没量。
- **`import PIL._imagingtk`**：新旧解释器都以 SIGSEGV 结束（函数签名不符，陷在解释器里），与库数无关；Pillow 只在 `ImageTk` 里、先 import
  tkinter 之后才 import 它，盒里没有 tkinter，碰不到。哪一处调用没查。
- **matplotlib 的测试集**：跑了 17 个模块（“第 5 步”），另 80 多个没跑（`test_colors`、`test_collections`、`test_ticker`、动画、`mpl_toolkits`
  等）；937 条 PDF、EPS、SVG 的图像比较两边都没跑（要 Ghostscript、Inkscape），这几种格式只靠 `check()` 的逐字节比较。Firefox、WebKit 里画图
  的用时只有回归一道里的一次。

## 重跑原型

第 1–6、9、11 条的用例已是产品的测试（`tests/programs/dl/`，怎样编见它的 `build.sh`；`tests/integration/dl.test.ts`），第 10 条的是
`tests/programs/cxx/` 与 `tests/integration/cxx.test.ts`（第 5 步；原型的 `build-cxx.sh`、`c/cxxexc.cpp`、`c/cxxeh.cpp` 与 `probes/catch-all*.mjs`、
`eh-prepare.mjs` 已删，引擎的那项是 `cxx-cases.ts` 的 `catchAllProbe`），第 7 条的是
`tests/programs/py/` 与 `tests/integration/python-ext.test.ts`（第 3 步），第 8 条与 regex、markupsafe 的是 `tools/toolchain/wheels/` 与
`tests/integration/wheels.test.ts`（第 4 步；原型的 `python/build-ext.sh`、`build-numpy.sh`、`numpy-noexcept.py` 与跑它们的
`run-python.ts` 已删，第 3 步表里 `run-python.ts --bench` 的数字留作记录，脚本在 588ef76 及以前的提交里）。原型剩下的是 C++ 异常、Rust
与几个探测，跑在产品的运行时上。工作站（从仓库根；括号里是 16 个线程的用时）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
  tools/toolchain/run.sh sh prototypes/dynamic-loading/rust/probe.sh prototypes/dynamic-loading/out/rust   # 10 秒（crate 已下载）
```

回归计划 `scripts/regress-plan.ts` 给 `prototypes/` 一条什么都不跑的规则（不然单元测试里“每个文件都有归属”那条不过）。

## 参考与许可

- WebAssembly tool-conventions 的 DynamicLinking.md（`dylink.0`、`GOT.*`、`__memory_base`、`__wasm_apply_data_relocs` 的约定）。
- Binaryen 132 的 `src/passes/Asyncify.cpp`、`src/wasm/wasm-binary.cpp`（Apache-2.0；只读了说明与参数，没有拷代码）。
- CPython 3.14 的 `configure.ac`、`Misc/platform_triplet.c`、`Include/internal/pycore_emscripten_trampoline.h`（读；第 3 步的
  `patches/python-wali-trampoline.patch` 在这个头文件里加 WALI 一支，写进去的代码是自己写的，`Apache-2.0 OR MIT`，文件仍是 PSF 许可）。
  `tests/programs/bin/py/` 里的 `xxlimited.abi3.so` 由 CPython 3.14.10 的 `Modules/xxlimited.c`（PSF-2.0）编成，入库。
- LLVM 23.1.4 的 `lld/wasm/Writer.cpp`（读，弱定义的处理）、`libcxx/include/typeinfo`（type_info 的三种比较）、`libunwind/src/Unwind-wasm.c`
  （`__cpp_exception` 标签在哪里定义）；镜像用同一个源码包编带异常的 libc++、libc++abi、libunwind（Apache-2.0 WITH LLVM-exception，
  同镜像里已有的 libc++）。
- 第 5 步：pybind11 3.1.0（BSD-3-Clause，PyPI 上的 sdist，sha256 `a1cc06b5…9639`，`tests/programs/py/build.sh` 下载、只用头文件，不入库），
  编进入库的夹具 `tests/programs/bin/py/plain/h5pyb.*.so`；SpiderMonkey 的 jit-test `bug2043268-copied-trap.js`（读，陷阱错误对象的
  “不可接”被有意保留）；WebAssembly JS-API 规范（读）。
- Emscripten 的 musl 头文件（`bits/errno.h`、`bits/alltypes.h`）与 WASI 的 `wasip1.h`（读，用来核对 ABI 的差别）。
- 第 4 步：PyPI 上各 sdist 与 libyaml 的发布包、构建工具的 wheel（地址与 sha256 在各配方里），PEP 427（wheel 的格式与安装）、PEP 503（simple 索引）、
  PEP 376（`INSTALLER`、`REQUESTED`、`RECORD`）。编出的 wheel 不入库，随程序包发（许可见 [third-party-programs.md](third-party-programs.md)）；
  `numpy-noexcept.patch` 改的是 numpy 的文件（仍是它们的许可），补丁里自己写的部分 `Apache-2.0 OR MIT`。测试离线装的 pytest 9.2.0
  （MIT）、hypothesis 6.155.7（MPL-2.0）及其依赖只在本机的盒里用，不进仓库与产物。
- 原型没有借用 Emscripten、Pyodide 的代码；它们的做法里用到的只有公开约定本身（同上）。新的第三方材料（PyPI 上声明的许可）：regex 2026.11.19
  （Apache-2.0 AND CNRI-Python）、markupsafe 3.0.4（BSD-3-Clause）、numpy 2.5.5（BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0）、
  meson 1.12.1（Apache-2.0）、meson-python 0.22.1（MIT）、Cython 3.3.1（Apache-2.0）、pyproject-metadata 0.12.1（MIT）、packaging 26.3
  （Apache-2.0 OR BSD-2-Clause），以及 wali-musl 的源码包（MIT，与镜像同一提交）、Playwright 1.63 的镜像（Apache-2.0，跑浏览器探测）：
  都只在工作站上用来试编、试跑，不进仓库与产物，`NOTICE` 未动。SQLite（公有领域）是 Python 构建本来就用的那份。
- 第 4 步其二：pandas 3.1.1（BSD-3-Clause 与它捆绑件的许可，逐个见 [third-party-programs.md](third-party-programs.md)）、python-dateutil
  2.9.0.post0（BSD-3-Clause AND Apache-2.0）、six 1.17.0（MIT），编出与取来的 wheel 随程序包发、不入库；构建工具另加 versioneer 0.29
  （Unlicense，只在构建机上用）。两个 pandas 补丁改的是 pandas 的文件（仍是它的许可），补丁里自己写的部分 `Apache-2.0 OR MIT`。
  盒里的时区数据（IANA tzdata 2026f，公有领域）编成 fat 的那一份随程序包发（`tzdata.tar.gz`，见 third-party-programs.md）。
  `pandas-neri-schneider-license.patch` 只改 pandas 的 `pyproject.toml`（仍是 pandas 的许可），让 wheel 带上 sdist 里已有的
  `LICENSES/NERI_SCHNEIDER_LICENSE`（MIT）。数 numpy 自带测试时放进盒里的空 `ctypes` 插件只在本机的盒里用，不入库。
- 第 4 步其三（许可以各发布包里的许可文件为准，逐个见 [third-party-programs.md](third-party-programs.md)）：Pillow 13.0.0（MIT-CMU）、
  libjpeg-turbo 3.2.1（libjpeg 的 API 库按 IJG 许可；BSD-3-Clause 的 TurboJPEG 与构建系统不进 wheel）、libpng 1.6.59（libpng-2.0）、
  FreeType 2.15.0（FTL 或 GPL-2.0，按 FTL；BDF、PCF 驱动是 X11 式的许可）、libwebp 1.6.0（BSD-3-Clause 与 `PATENTS`）、OpenJPEG 2.5.4
  （BSD-2-Clause）、zlib 1.4（Zlib）、
  lxml 6.1.3（BSD-3-Clause 与 `LICENSES.txt` 列的 PSF-2.0 等）、libxml2 2.15.4（MIT）、libxslt 1.1.45（MIT），编出的 wheel 随程序包发、
  不入库；构建工具另加 pybind11 3.1.0（BSD-3-Clause，PyPI 上声明的；Pillow 的 setup.py 只用它的并行编译）。`pillow-long-wider-than-ssize_t.patch`
  改的是 Pillow 的文件（仍是它的许可），补丁里自己写的部分 `Apache-2.0 OR MIT`。只在本机的盒里试用、不进仓库与产物的：python-docx 1.2.0
  （MIT）、typing_extensions 4.16.0（PSF-2.0）、openpyxl 3.1.5（MIT）、et_xmlfile 2.0.0（MIT，另有一份 Python 的许可）、python-pptx 1.0.2
  （MIT）、XlsxWriter 3.3.1（BSD-2-Clause）；对照用的 PyPI 上 Pillow 13.0.0、lxml 6.1.3 的 x86-64 wheel 只在本机装。
- 第 6 步：jiter 0.19.0、pydantic-core 2.50.5、rpds-py 2026.9.1 的 sdist（都是 MIT；链进扩展的 crate 与各自的许可在 `<包>.crates.txt`，
  汇总见 [third-party-programs.md](third-party-programs.md)），pydantic 2.14.4（MIT）、annotated-types 0.8.0（MIT）、typing-extensions 4.16.0
  （PSF-2.0）、typing-inspection 0.4.5（MIT）的 wheel：编出与取来的 wheel 随程序包发，不入库。构建工具 maturin 1.16.0（MIT OR Apache-2.0，
  PyPI 上的 x86-64 wheel）只在构建机上用；PyO3（MIT OR Apache-2.0）与 Rust 标准库编进每个扩展。只为测试与对比用、不进仓库与产物的：
  pydantic 仓库 v2.14.4 标签的源码包（取 `pydantic-core/tests`）、jsonschema 4.26.0、referencing 0.37.0、jsonschema-specifications
  2025.9.1、attrs 26.1.0 与测试工具（dirty-equals、inline-snapshot、pytest-mock、pytest-timeout、pytest-benchmark、pytest-run-parallel 及其
  依赖），本机原生对比用的 CPython 3.14.6 与 PyPI 上的原生 wheel，两个自写的探测扩展（PyO3 的整数与 panic、pyo3-ffi 的全部函数）。
- 第 5 步其二（许可以各发布包里的许可文件为准，逐个见 [third-party-programs.md](third-party-programs.md)）：matplotlib 3.11.2（PSF 式的
  matplotlib 许可，与 `LICENSE/` 里 Agg、字体、色表等捆绑件的许可）、FreeType 2.14.3（FTL 或 GPL-2.0，按 FTL）、HarfBuzz 14.1.0（MIT，“Old MIT”）、
  libraqm 0.10.5（MIT）、SheenBidi 3.0.0（Apache-2.0）、Qhull 8.0.2（Qhull 的许可，附全文与改动说明），编出的 wheel 随程序包发、不入库；
  cycler 0.12.1（BSD-3-Clause）、fonttools 4.68.0（MIT 与 `LICENSE.external` 列的 BSD-3-Clause、Apache-2.0、MIT）、packaging 26.3（Apache-2.0 OR
  BSD-2-Clause）、pyparsing 3.3.3（MIT）的 wheel 加上 `.pyc` 随程序包发。构建工具另加 setuptools_scm 9.2.2（MIT，只在构建机上用）；pybind11
  3.1.0 的头文件编进扩展，`pybind11-long-wider-than-ssize_t.patch` 改的是它的文件（仍是 BSD-3-Clause），`matplotlib-*.patch` 改的是 matplotlib
  的文件，补丁里自己写的部分 `Apache-2.0 OR MIT`。只为测试与对比用、不进仓库与产物的：pytest 9.2.0 与 iniconfig、pluggy、pygments，本机原生
  对比用的 PyPI 上 matplotlib 3.11.2 等的 x86-64 wheel；`check()` 用 fontTools 现造的字体只写在盒里的临时目录、用完删掉，不入库、不进程序包。
