# C 工具链运行手册

用真正的 libc（musl）把 C 程序编译成 h5box 能跑的 WALI 二进制。工具链全部在 Docker 镜像里，
宿主只需要 Docker；预处理（Asyncify 和循环头的信号检查）和运行在有 Node 的 h5box 仓库里做。
Rust 程序的工具链建在这个镜像之上，见 [toolchain-rust.md](toolchain-rust.md)；GNU 用户态等按需下载的程序怎样交付、
与 Debian 有哪些不同，见 [userland.md](userland.md)。盒子里面编 C（npm 的 `@yowasp/clang` 跑在盒里的 node 上，
探索过、没接进构建）的结论、数字与要工作站导出的 sysroot 清单见 [inbox-cc.md](inbox-cc.md)。

## 组成

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| 目标三元组 | `wasm32-unknown-linux-muslwali` | LLVM 上游（≥ 21）；`long` 64 位、指针 32 位，结构体布局同 x86-64 |
| clang / wasm-ld | LLVM 23.1.4 | 官方发布包 `LLVM-23.1.4-Linux-X64.tar.xz`（校验 sha256），只解出编 C 要用的部分 |
| libc | wali-musl `243ec00` + `tools/toolchain/patches/wali-musl-*.patch` | 与 WALI 仓库 `wali.toml`、`Makefile` 的做法相同；w12 起以默认可见性编、打开 long double 的格式化 |
| compiler-rt builtins | wasi-sdk 34 的 wasm32 builtins + `wali_rt.o`（库里的版本串 `23.1.0-wasi-sdk`，llvm-project 895aa2c 编的；它的 `compiler-rt/` 与 llvmorg-23.1.0 的相同） | 同 WALI 的 `toolchains/rt_builtins/update.sh`；w12 起去掉调试信息 |
| Linux UAPI 头文件 | Linux 6.18.63（longterm）x86 + `patches/linux-uapi-*.patch` | kernel.org 发布包（校验 sha256），`make headers`，同 Alpine 的 linux-headers |
| libc++、libc++abi | LLVM 23.1.4 的 `runtimes`（不带异常）；w12 起另有一份位置无关的（`lib/pic`，给共享库）；d6x 起另有带 WebAssembly 异常的两份（`lib/eh`、`lib/pic/eh`，连同 libunwind） | 同版本的源码包 `llvm-project-23.1.4.src.tar.xz`（校验 sha256），只解出要用的目录 |

版本与 WALI 仓库（2026-10 的 `0aed9c2`，`toolchains/wali.toml`）推荐的一致。镜像约 1.5 GB，从零构建约
4 分钟（大头是下载 2 GB 的 LLVM 发布包），之后改脚本只重建最后几层，几秒钟。镜像里还有构建系统要的宿主工具：
make、cmake（Mbed TLS 4 只能用它构建）、gcc（编构建机上跑的辅助程序）、python3、git，以及 meson、ninja（dav1d 只能用
它们构建）和 pkg-config（FFmpeg 的 configure 靠它找库）；g2 起还有 bison 与 expat 的头文件（`build-wayland.sh`：libxkbcommon 的键表
解析器、编给构建机的 wayland-scanner）；g5 起还有 gperf（`build-foot.sh`：fontconfig 的对象名表）。

### C++

`wali-c++`（`wali-cc` 的链接，按调用名选 clang++）编译和链接 C++，用镜像里的 libc++ 与 libc++abi：静态、带线程、RTTI 和
iostream，默认**不带异常**（`-fno-exceptions`，会 throw 的代码编不过，而不是运行时出错；已发布的程序与 wheel 都这样编），
要异常时加 `-fwasm-exceptions`（下文）。libc++ 是镜像里单独一个阶段从 LLVM 同版本的源码包编出来的
（`runtimes` 目录，CMake，约 1 分钟，另下载 180 MB），libc++abi 并进了 `libc++.a`。C++ 还要 musl 的一个补丁：
`patches/wali-musl-cxx-pthread-t.patch`（见“坑”）。

**C++ 异常**（d6x 起）：编译与链接都加 `-fwasm-exceptions`，C++ 异常就是 WebAssembly 异常
（[dynamic-loading.md](dynamic-loading.md) 的“第 5 步”），用旧的编码 try/catch（LLVM 23 对这个目标的默认，Binaryen 132 的
Asyncify 只认它，`check-dl.py` 的一行 `default` 盯着）。`wali-c++` 这时不加 `-fno-exceptions`，加
`-D_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION=2`（type_info 地址不同时比名字：每个共享库各带一份 libc++，`-Bsymbolic`）；链接的是
带异常的那套 libc++、libc++abi、libunwind（静态的在 `lib/eh`，驱动带这个开关时自己先找 `lib/wasm32-linux-muslwali/eh`；`-shared` 用
`lib/pic/eh`）；可执行文件另导出 `__cpp_exception`、`__cxa_begin_catch`、
`std::terminate`、`__cxa_get_globals_fast`，运行时用它们报告没人接的异常、拒绝 catch 块里的 fork 与 setjmp。不给这个开关时与以前
逐字节相同。

```sh
wali-c++ -O2 -fwasm-exceptions -o prog.wasm prog.cpp                                  # 静态程序
wali-c++ -O2 -fPIC -fwasm-exceptions -c ext.cpp && wali-c++ -fwasm-exceptions -shared -o libext.so ext.o
```

`wali-c++` 只认 `-fwasm-exceptions`：只给 `-fexceptions` 时它照旧加 `-fno-exceptions`（在调用方的参数之前）、链不带异常的库；
clang 这时怎样编没有试，要异常就给 `-fwasm-exceptions`。带异常的程序照常过 prepare-wasm；
它在侧模块里把库自己定义的 `__cpp_exception` 标签改成导入，装载器给同一线程的所有模块同一个（见“共享库”）；带异常的库不能
`--side-asyncify`（prepare-wasm 拒绝：Asyncify 从 catch 块里展开不了）。

加 C++ 的这一轮（工作站上的标签 `h5box-toolchain:w7-ffmpeg`）没有改变编 C 的结果：新旧镜像里 `libc.a`、clang、builtins 逐字节
相同，sysroot 里只有 `bits/alltypes.h` 的 C++ 分支不同；`wali-cc` 新加的 `-fno-builtin-lrint…`（见“坑”）只改变调用这几个
函数的程序，它们以前链接出的是会陷入的桩。所以已有程序不必重编。

### 现在的镜像：`h5box-toolchain:sc3`

工作站上的标签是 `h5box-toolchain:sc3`（id `sha256:81c2b765023d…`，1,697,271,311 字节）。比 sc2 只改了一个补丁 `patches/wali-musl-posix-spawn-fork.patch`：
`posix_spawn()` / `posix_spawnp()` 改为直接调运行时的 `wali.SYS_h5box_spawn` 导入，由内核一次完成文件动作、信号屏蔽与处置、进程组与会话、`PATH` 查找并起子进程，不再走 fork（[architecture.md](architecture.md)“posix_spawn”）；`system()`、`popen()` 随之不再带进 `wali.SYS_fork`，只经它们起子进程的程序在 `prepare-wasm` 时不再过 Asyncify。`vfork()` 与 `_Fork()` 里的 `__fork_child()` 照旧。
Rust 镜像同步出 `h5box-toolchain-rust:sc3`（以它为底并打 `rust-std-wali-spawn.patch`，见 [toolchain-rust.md](toolchain-rust.md)）。

**构建与核对**：`H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:sc3 tools/toolchain/build-image.sh --cpuset-cpus 0-15`（LLVM、UAPI 阶段命中缓存，重编 wali-musl 与四份 libc++）。
与 sc2 比 `/opt` 下全部 3,332 项（普通文件与符号链接）的 sha256，**只有 `wali/sysroot/lib/libc.a` 不同**（1,613,274 → 1,610,906 字节，sha256 `ad7463d0…` → `6747f8cb…`）；四份 libc++/libc++abi/libunwind 均逐字节相同。宿主 `dpkg` 清单只有 `libexpat1` / `libexpat1-dev` 随 Ubuntu 安全更新从 `2.6.1-2ubuntu0.7` 升至 `2.6.1-2ubuntu0.8`。
`llvm-nm libc.a` 核对：引用 `__syscall_SYS_fork` 的目标文件只剩 `_Fork.o`、`vfork.o`，`posix_spawn.o` 引用 `__h5box_spawn`。
新旧镜像以同名输出各编一遍 `tests/programs/musl/hello.c`，产物逐字节相同（54,866 字节，sha256 `e619b494…`）；在 sc3 上编 `tests/programs/musl/spawn.c` 并经 `prepare-wasm -O`，与分支上的 `tests/programs/bin/musl-spawn.wasm` 逐字节相同（59,280 字节，sha256 `d2d479fe…`）；在 `h5box-toolchain-rust:sc3` 上跑 `tools/toolchain/check-dl.py` 全项通过（13 项 `ok`、7 项 `default ... unchanged`）。
程序包里只因起子进程才导入 fork 的 11 个程序在 sc3 上重编（候选包 `apps-sc3a-spawn.tgz`，[第三方清单](third-party-programs.md)）；仍导入 fork 的
27 个不因换镜像去 Asyncify：直接调 `fork()`/`vfork()` 的 24 个（python3、git、vim、bash、BusyBox、coreutils、ssh、wl-copy 等）、另有
`sigsetjmp` 的 `less`、留着 `vfork` 退路的 SDL3 两个示例。

### `h5box-toolchain:sc2`

工作站上的标签是 `h5box-toolchain:sc2`（id `sha256:a8e417c0ce46…`，1,697,261,663 字节）。比 sc1 多一个补丁 `patches/wali-musl-pidfd-preadv2.patch`：
`syscall()` 的表里有了 `pidfd_open`、`pidfd_send_signal`（musl 1.2.3 没有这两个的函数，程序经 `syscall(SYS_pidfd_open, …)` 去调，CPython 的
`os.pidfd_open`、`signal.pidfd_send_signal` 就是这样，原来表里没有，得 `ENOSYS`，根本到不了内核）；libc 里多了 `preadv2`、`pwritev2`（照 `preadv`
的写法，第六个参数是标志），`<sys/uio.h>` 在 `_GNU_SOURCE` 下声明它们与 `RWF_HIPRI`、`RWF_DSYNC`、`RWF_SYNC`、`RWF_NOWAIT`、`RWF_APPEND`。
`waitid(P_PIDFD, …)` 原来就直接进内核（`P_PIDFD` 在 musl 的 `<sys/wait.h>` 里有）。内核一侧见 [compat/python-fs.md](compat/python-fs.md) 第六节 3。
Rust 的镜像这一批不重出（推断：它的 sysroot 的 libc 只多了这几个函数，没有 Rust 程序要用）。

**构建**：`tools/toolchain/build-image.sh`（`--cpuset-cpus 0-15`）一次出，LLVM、UAPI 两阶段命中缓存，wali-musl 与两份 libc++ 重编。起先用过拼的办法
（11-30 夜里工作站到 Ubuntu 软件源 `archive.ubuntu.com` 一度连不上，最后一阶段的 `apt-get` 过不去：`docker build --target c`，再 `FROM sc1` 只 `COPY` 新的
`libc.a` 与 `include/sys/uio.h`），Python、`gles2-demo`、字体缓存的工具是在那个拼出的镜像里编的；软件源通了以后整个重建，`/opt/wali` 下 2,992 个文件
（含符号链接）与拼的逐个按 sha256 比相同（`/opt/llvm` 的文件清单摘要也相同），`sc2` 标签现在指向整建的那个。与 sc1 比：只有 `libc.a` 与
`include/sys/uio.h` 不同。新旧镜像各编一遍 `tests/programs/musl/hello.c`：都是 54,866 字节，42 个导入、6 个导出相同，段大小逐段相同，只有代码段里有几个字节
不同（`syscall()` 的分发多了两个 `case`）。

### `h5box-toolchain:sc1`

工作站上的标签是 `h5box-toolchain:sc1`（id `sha256:fa4b3ad585fd…`，1.7 GB）。同一个 Dockerfile，只换了 wali-musl 的补丁：
`patches/wali-musl-syscall-var.patch` 并了原来的 `-sched`、`-silent` 两个，再让 `syscall()` 不带 fork（下文“坑”）。核对过：
`/opt` 下的 2,976 个普通文件与 g12 只有 `libc.a` 不同；`llvm-nm` 看，g12 的 `syscall.o`、`__syscall_cp.o` 引用 `__syscall_SYS_fork`，
sc1 的不再引用，`_Fork.o`、`posix_spawn.o`、`vfork.o` 照旧。Rust 镜像 `h5box-toolchain-rust:sc1` 以它为底（toolchain-rust.md）。
已发布的 C 程序不为此重编（11-17 定的，libc 的修复随下次重编带上）：程序包里只经 `syscall()` 带进 fork 的 C 程序是 `pgrep`、`xz`，
下次重编就不再过 Asyncify。

### `h5box-toolchain:g12`

工作站上的标签是 `h5box-toolchain:g12`（id `sha256:58818d244449…`，1.7 GB）。它在 g5（下一节）上只加了最后一层：webgpu-headers 的 `webgpu.h`
（提交 `a1dc7740…e123e909`，sha256 `0314dc40…45e9b4ed`）放进 sysroot 的 `include/webgpu/`，它的 `LICENSE`（BSD-3-Clause，sha256 `17420d36…4c152d22`）
放进 `share/licenses/webgpu-headers/`，都按 Dockerfile 里的 sha256 核对；给 `build-webgpu.sh`（下文“WebGPU”）。前面各阶段都命中 g5 那次的缓存，
整个构建 3 秒。只给 libwebgpu 与链它的程序用；别的程序照旧在 g5 上编，产物不变。核对过：`/opt` 下 g5 的 3,302 个普通文件（`find -type f`）按 sha256
逐个相同，g12 只多这两个；`dpkg` 的清单相同；镜像大 340,047 字节（这一层 303 kB）。

### `h5box-toolchain:g5`

工作站上的标签是 `h5box-toolchain:g5`（id `sha256:8d70da0ba1f6…`，1.7 GB）。它在 g2（下一节）上只改了最后一层：apt 多装 gperf 3.1（fontconfig
用它生成对象名的哈希表，给 `build-foot.sh`，下文“foot”）。前面各阶段都命中 g2 那次的 BuildKit 缓存，整个构建约 20 秒（apt 那层 14 秒）。
核对过：两个镜像 `/opt` 下的 3,330 个文件（工具链、sysroot 等）按 sha256 逐个相同，`dpkg` 的清单只多了 gperf 3.1-1build1；同一份 `build-wayland.sh`
在 g5 上编出的 `wl-client.wasm`、`sdl3-demo.wasm`（链接产物）与 g4 那次在 g2 上编的逐字节相同。已发布的程序、wheel 与两个测试客户不重编；Rust 镜像仍是
`h5box-toolchain-rust:w12`。

### `h5box-toolchain:g2`

工作站上的标签是 `h5box-toolchain:g2`（id `sha256:53575915b44d…`，1.7 GB）。它在 d7l（下一节）上只改了最后一层：apt 多装 bison
与 libexpat1-dev（随之装上 m4），给 `build-wayland.sh`（下文“Wayland 客户端栈”）。`/opt` 下的 sysroot、LLVM 与 wali 的工具共 3,302 个文件
与 d7l 的逐个 sha256 相同；同一个 C 程序在两个镜像里编出的 `.wasm` 只差名字段里的模块名（输出文件名）。已发布的程序与 wheel 不重编；
Rust 镜像仍是 `h5box-toolchain-rust:w12`。这次构建时 BuildKit 的缓存没有命中，各阶段从头编了一遍。

### `h5box-toolchain:d7l`

工作站上的标签是 `h5box-toolchain:d7l`（id `sha256:cd2700ef9d0f…`，1.69 GB）。它在 d6x（下一节）上只改了 `patches/wali-musl-dlopen.patch` 一处：
登记表 `__h5box_dl_registry` 从 64 格到 256 格（`H5BOX_DL_MAX_LIBS`），一个进程能装 255 个库（[dynamic-loading.md](dynamic-loading.md) 的
“第 7 步”；运行时按登记表里记的格数办事，旧镜像编的程序仍是 63 个）。登记表 95,264 字节、都是零，`-rdynamic` 的程序链接产物大 70,658 字节，
预处理后几乎不变（memory-packing 去掉零）。sysroot 的 2,968 个文件只有 `libc.a` 与 d6x 的不同（带异常、位置无关的几份 libc++ 随之重编，
逐字节相同）；不调 dlopen 的程序两个镜像编出来逐字节相同（`tests/programs/musl/hello.c`、sqlite3）；`check-dl.py` 全过。LLVM、UAPI 有缓存时
构建 83 秒。在它上面编的：`python3.wasm`（Python 一节）、`tests/programs/dl/dltest.wasm`；侧模块不带 libc，在哪个镜像上编都一样
（`tests/programs/dl/` 的库重编逐字节相同），已发布的程序、wheel 与 Rust 镜像（`h5box-toolchain-rust:w12`）不重编不重建。

### `h5box-toolchain:d6x`

工作站上的标签是 `h5box-toolchain:d6x`（id `sha256:19914380edf2…`，1.69 GB）。它在 w13（下一节）上只加了 C++ 异常（上文“C++”，
[dynamic-loading.md](dynamic-loading.md) 的“第 5 步”）：libc++ 那个阶段多编两份带 WebAssembly 异常的 libc++、libc++abi、libunwind（静态的
`lib/eh`，驱动找的 `lib/wasm32-linux-muslwali/eh` 里放链接；位置无关的 `lib/pic/eh`），`wali-cc` 认 `-fwasm-exceptions`。sysroot 里原有的
2,978 项与 w13 逐文件相同（多出的 9 项是这两份库与链接），clang、wasm-ld 相同；不给 `-fwasm-exceptions` 时编出来的与 w13 逐字节相同
（`tests/programs/musl/hello.c`、一个 C++ 静态程序、`libcxx.so`、`libbasic.so`、`dltest.wasm`、Python 的三个 C 夹具）；`check-dl.py` 全过。
LLVM、UAPI、wali-musl 几个阶段有缓存时构建 67 秒（libc++ 那个阶段四份共 65 秒）。已发布的程序与 wheel 不重编；Rust 镜像仍是
`h5box-toolchain-rust:w12`。

### `h5box-toolchain:w13`

工作站上的标签是 `h5box-toolchain:w13`（id `sha256:86f34273e8c3…`，1.69 GB）。它在 w12（下一节）上只改了
`patches/wali-musl-dlopen.patch` 一处：`h5box_dl.c` 定义 `__ldso_atfork`，`fork()` 前后持有 dlopen 的锁、子进程里重新做一把
（[dynamic-loading.md](dynamic-loading.md) 的“fork、execve、检查点”）。w12 编的程序在别的线程正在 dlopen 时 fork，子进程再 dlopen
会卡在锁上；不调 dlopen 的程序两个镜像编出来相同。用 w13 编的：`tests/programs/dl/` 与 `tests/programs/musl/dl.c`。
Rust 镜像仍是 `h5box-toolchain-rust:w12`（侧模块不链 libc，用不着这处改动）。构建只重做 wali-musl 及其后的阶段（16 个线程约 5 分钟）。

### `h5box-toolchain:w12`

工作站上的标签是 `h5box-toolchain:w12`（id `sha256:483b2e10aad9…`，1.69 GB），Rust 的是 `h5box-toolchain-rust:w12`（id `sha256:dbc809069147…`，2.59 GB；见
[toolchain-rust.md](toolchain-rust.md)）。与 w10 相比，为动态装载（[dynamic-loading.md](dynamic-loading.md) 的第 1 步）改了这些：

- **libc 以默认可见性编**（`config.mak` 的 `CFLAGS += -fvisibility=default`）：WebAssembly 的驱动默认 `-fvisibility=hidden`，
  w10 的 `libc.a` 一个公开符号都导不出。musl 的内部符号自己标了 hidden，普通链接的程序不受影响。
- **打开 long double 的格式化**（`CPPFLAGS = -D__wali_printscan_enable_long_double`）：printf、scanf 的 `L` 与 `strtold` 不再中止
  （numpy 一 import 就撞上）。代价是用 printf 一族的程序都链进 binary128 的软件浮点：`tests/programs/musl/hello.c` 多了 17 个函数
  （14 个是 compiler-rt 的，如 `__addtf3`、`__multf3`；3 个是 libc 的 `frexpl` 等）、少了 3 个（中止提示、`abort`、`frexp`），
  `printf_core`、`pop_arg` 变大，导入导出不变；链接产物 49,624 → 54,866 字节，预处理后 53,093 → 56,865（+7%）。
  `libc-printscan-long-double.a` 留作空库，`-lc-printscan-long-double`（coreutils 的构建）照样能链。
- **compiler-rt 去掉调试信息**：wasi-sdk 的 builtins 带 DWARF（它构建机上的路径），链进哪个函数就带上哪段，prepare-wasm 也留着；
  上一条之后每个用 printf 的程序多约 23 KB，所以构建时 `llvm-objcopy --strip-debug`，代码不变。链进 builtins 的程序
  `target_features` 多一个 `+extended-const`（wasi-sdk 编 builtins 时的默认特性；w10 上链 builtins 的程序也有）。
- `patches/wali-musl-dlopen.patch`：`dlopen`、`dlsym`、`dlclose`、`dlerror`、`dlinfo` 经四个导入 `wali.h5box_dl*` 问运行时（见下文
  “共享库”）；运行时还不能装，一律答“不支持”。只有用到它们的程序才有这些导入，而且只有用到的那几个。
- `patches/wali-musl-whole-archive.patch`：整份链入 libc（`-rdynamic`）时撞上的、普通链接本来就链不上的部分：`pthread_cancel`、
  aio、`mq_notify` 换成空文件（调它们的程序照旧链不上），`__init_tls.c` 走不到的 `SYS_mmap2` 改成 `SYS_mmap`。
- 另编一份**位置无关的 libc++、libc++abi**（`sysroot/lib/pic/`，默认可见性），给共享库用；构建时核对两份的头文件相同。
- `wali-cc`：`-shared`、`-fPIC` 时默认可见性、`-rdynamic`（见“共享库”）。

`libc.a`、普通的 `libc++.a`、`libc++abi.a` 与 w10 的比：`libc.a` 1,537,990 → 1,552,080 字节；`libc++.a`、`libc++abi.a` 逐字节相同。
已发布的程序不在 w12 上重编（各程序一节记着它在哪个镜像上编）；用 w12 编 BusyBox、sqlite3 和（全静态的）Python 并跑与它们相关的
集成测试，结果见 [dynamic-loading.md](dynamic-loading.md) 的第 1 步。

### `h5box-toolchain:w10`

`h5box-toolchain:w10`（id `sha256:187715ff8e8e…`）留着：回归的集成一道用它，在它上编的程序按原样重编时也用它。与 `w7-ffmpeg` 相比 libc 有
四处修正，另加一个可选的库（细节见 [userland.md](userland.md) 的“工具链”）：

- `patches/wali-musl-ldbl128.patch`：wasm32 的 `long double` 是 binary128，`float.h` 与 52 个 `*l` 数学函数原来按 x86-64 的
  80 位处理（`frexpl` 一直递归）。
- `patches/wali-musl-progname.patch`：启动时设 `__progname`，`err()`、`warn()`、gnulib 的 `getprogname()` 不再打印 `(null):`。
- `patches/wali-musl-timer-create-enosys.patch`：`timer_create()` 回 `ENOSYS`（原来 `EINVAL`），GNU `timeout` 据此改用 `alarm()`。
- `patches/wali-musl-posix-spawn-fork.patch`（扩充）：`posix_spawn()`、`vfork()` 的子进程复位线程号（见“坑”）。
- `libc-printscan-long-double.a`（可选）：带 long double 的 printf、scanf、`strtold`（wali-musl 的遇到 long double 就中止），
  要它的程序链接时加 `-lc-printscan-long-double`（同 wasi-sdk；coreutils 用它）。

`__main_void.o` 每个程序都链，所以在 w10 上重编的程序会差几十字节，没重编的照常可用。已发布的 BusyBox、bash、git、curl
按项目所有者的决定暂不在 w10 上重编，libc 的修正随它们下次因别的原因重编时带上；Python 与 sqlite3 在 `w5` 上编，FFmpeg 与
Node 的原生库在 `w7-ffmpeg` 上编（见各自一节）；GNU 用户态在 w10 上编（见“GNU 用户态与常用工具”），Rust 的镜像
`h5box-toolchain-rust:w10` 以它为底（[toolchain-rust.md](toolchain-rust.md)）。

### Linux UAPI 头文件

`linux/*.h`、`asm/*.h`、`asm-generic/*.h`、`mtd/*.h`、`scsi/*.h`、`sound/*.h` 等内核用户态头文件装在 sysroot 的
`include/` 里，和 musl 的放在一起（只有 `linux/futex.h` 两边都有，内核的是 wali-musl 那份的超集，值相同）。
WALI 用 x86-64 的结构体布局，所以取 x86 的 `asm/`。镜像里单独一个阶段从内核发布包做出来：打补丁、
`make ARCH=x86_64 headers`、只留 `.h`（Alpine 的做法，不需要 rsync），约 25 秒，另下载 150 MB。两个补丁：

- `linux-uapi-musl.patch`：Alpine 给 linux-headers 打的两个补丁。`linux/kernel.h` 不再引入与 musl
  `<sys/sysinfo.h>` 冲突的 `struct sysinfo`；`linux/if_tunnel.h` 不再引入与 `<net/if.h>`、`<netinet/in.h>`
  冲突的 `linux/if.h`、`linux/in6.h`。
- `linux-uapi-wali.patch`：WALI 目标不定义 `__x86_64__`（也不定义 `__i386__`，所以其余 x86 头文件都走 64 位
  分支），但 `long` 是 64 位，`asm/bitsperlong.h` 据此给出 `__BITS_PER_LONG` 64；`asm/swab.h` 的 x86 内联
  汇编在 wasm 上不编，改用 `<linux/swab.h>` 的 C 实现。

和在 Alpine 上一样，同时用 libc 与内核头文件时先包含 libc 的（`<netinet/in.h>` 在 `<linux/in.h>` 之前），
libc 头文件会告诉内核头文件哪些结构已经定义过。升级：改 `Dockerfile` 的 `LINUX_VERSION` 与 `LINUX_SHA256`。

## 构建镜像

```sh
tools/toolchain/build-image.sh          # docker build -t h5box-toolchain tools/toolchain
```

与别的任务共用一台机器时限定核数：`H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:w12 tools/toolchain/build-image.sh --cpuset-cpus 0-15`（BuildKit 也认
`--cpuset-cpus`，`RUN` 里的 `nproc` 随之是 16）。w12 在 LLVM、UAPI 两个阶段有缓存时：编 wali-musl 的阶段 51 秒、两份 libc++ 44 秒、
最后一层（apt 装 meson 等）160 秒；只改 `wali-cc` 或补丁时一两分钟。Rust 镜像在其上 42 秒。

升级版本：改 `Dockerfile` 里的 `ARG`（`LLVM_VERSION` 与 `LLVM_SHA256` 要一起改，`WALI_MUSL_COMMIT`，
`WASI_SDK_VERSION` 与其 sha256），或用 `--build-arg` 覆盖。wasi-sdk 的 LLVM 大版本要和 LLVM 一致。
工作站上按阶段打标签（`h5box-toolchain:w5`、`w7-ffmpeg`、`w10`、`w12`、`w13`、`d6x`、`d7l`、`g2`、`g5`），旧标签留着，以便按原样重编已发布的程序（各程序一节
记着它是在哪个镜像、哪个源码目录下编的）。

## 编译

`tools/toolchain/run.sh` 把当前目录挂到容器的 `/work`，以调用者的 uid 运行命令。镜像里：

- `wali-cc`：clang 包装，带目标、sysroot、`-pthread` 和 h5box 需要的链接参数（见下表）。像 `cc` 一样用。
- `wali-c++`：同上，编 C++（见上一节）。
- `wali-configure`：`wali-configure ./configure [参数]`，以交叉编译方式跑 autoconf 脚本。
- 环境变量已设好 `CC=wali-cc CXX=wali-c++ AR=llvm-ar RANLIB=llvm-ranlib NM=llvm-nm STRIP=llvm-strip`。
- `H5BOX_DOCKER_ARGS` 给 `run.sh` 追加 docker 参数（按空格拆开），例如 `--name 名字 --cpuset-cpus 0-3`；
  `H5BOX_TOOLCHAIN_IMAGE` 换镜像标签。

```sh
tools/toolchain/run.sh wali-cc -O2 -o hello.wasm hello.c
tools/toolchain/run.sh sh -c 'wali-configure ./configure --disable-nls && make -j"$(nproc)"'
tools/toolchain/run.sh make CC=wali-cc AR=llvm-ar     # Makefile 自己写死 CC 时
```

链接参数（`wali-cc` 只在生成可执行文件时加）：

| 参数 | 原因 |
| --- | --- |
| `-pthread`（含 `--shared-memory`、atomics、bulk-memory） | 内核把内存改成共享导入；fork、线程都依赖它 |
| `--max-memory=2147483648`、`--export-memory` | 内存上限从这里取；同 `build-programs.mjs` 和 WALI |
| `--export-table`、`--table-base=2` | 信号 handler 是表索引，0、1 留给 `SIG_DFL`、`SIG_IGN` |
| `-z stack-size=1048576` | 主栈 1 MiB（wasm-ld 默认 64 KiB），调用方再传一个会覆盖 |
| `--undefined=__walirt_wasm_memory_size` | 带上 `wali_rt.o` 的两个导出，兼容 WALI 的参考运行时；h5box 不用 |
| `--no-wasm-opt` | PATH 上有 wasm-opt 时 clang 会自动跑它；交给 prepare-wasm 统一处理 |

## 预处理与运行

`tools/prepare-wasm.mjs` 对一个二进制做两件事：会 fork、vfork 或 setjmp 的程序（几乎所有用 libc 的程序）过
Asyncify（`-O` 随后再优化一遍）；所有程序在每个循环头加一次信号检查，让不做系统调用的循环也能收到信号（handler、
^Z、定时器；原理和代价见 `docs/architecture.md` 的“信号送达不做系统调用的线程”），`--no-signal-poll` 不加。

```sh
node tools/prepare-wasm.mjs hello.wasm hello.prepared.wasm -O
node bin/h5box.mjs --add hello.prepared.wasm hello.prepared   # 装到 /usr/bin 后运行
```

两件事各只做一次，并以二进制里的痕迹为准（`asyncify_*` 导出、`h5box.signal_poll` 导入）：再跑只补上缺的那一步，
没缺的原样输出（`already prepared`）。所以加检查之前预处理过的二进制可以原地升级，不必从未预处理的原件重做；
信号检查加在 Asyncify 之后，与 Asyncify 是先前还是这次做的无关。升级 `demo/apps` 里的全部程序，约 25 秒：

```sh
for f in demo/apps/*.wasm; do node tools/prepare-wasm.mjs "$f" "$f"; done
npm run build   # 重新生成 demo/rootfs.h5img
```

预处理经过 Binaryen 一读一写，会去掉名字段（name section）等调试信息：curl、sqlite3 这类原先没过 Binaryen 的
二进制因此反而变小。检查的代码体积约每个循环 24 字节，见 `docs/architecture.md`。

放进 `demo/apps/`（不入库）的程序，`npm run build` 时会装进演示页的 `/usr/bin`。

`tests/programs/musl/hello.c`（printf、malloc、fcntl、pthreads、setjmp、fork）就是这样编译的，预处理后的
产物提交为 `tests/programs/bin/musl-hello.wasm`，测试不依赖工具链。

## 共享库（动态装载）

w12 起镜像能编侧模块（程序用 `dlopen()` 装的 `.so`）和能装侧模块的主程序，做法与 Linux 上一样；w13 起 fork 与 dlopen
同时发生也不出事（见上）；d7l 起一个进程能装 255 个库（之前的镜像编的程序 63 个）。box 里的装载器是 `src/runtime/dl.ts`
（[dynamic-loading.md](dynamic-loading.md) 的第 2 步）。

```sh
wali-cc -O2 -fPIC -c ext.c && wali-cc -shared -o libext.so ext.o               # C 的侧模块
wali-c++ -O2 -fPIC -c ext.cpp && wali-c++ -shared -o libext.so ext.o           # C++：链入 lib/pic 的 libc++
wali-cc -shared -o libuse.so use.o libext.so -Wl,-rpath,'$ORIGIN'              # 依赖另一个库（dylink.0 记 needed 与 run path）
wali-cc -O2 -fvisibility=default -rdynamic -o main.wasm main.c                 # 能装侧模块的主程序
node tools/prepare-wasm.mjs libext.so libext.so -O                             # 侧模块也要预处理（box 拒绝没预处理的）
node tools/prepare-wasm.mjs main.wasm main.wasm -O                             # 主程序照常（导出 Asyncify 的状态）
```

怎样跑：预处理过的主程序与库放进 box（库放在 `/lib`、`/usr/lib`、`LD_LIBRARY_PATH` 里的目录，或按路径 dlopen），像普通程序一样
运行。预处理对侧模块（第一个段是 `dylink.0`）做的：保留 `dylink.0`；库自己的弱定义就地绑定；默认给每个导出与表项包一层、
记下库的帧数（`h5box.side_depth`，栈上有库的帧时 fork 得 `ENOSYS`），库里的 setjmp 要用下面说的 WebAssembly 异常；
`--side-asyncify` 改让库过 Asyncify、与主程序共用状态（fork、setjmp 能穿过它，库大约大 70%、慢 68–76%），按包选用；
信号检查照加。一套完整的例子（C、C++、Rust 的库，在镜像里怎样编、怎样预处理）是 `tests/programs/dl/build.sh`，
`tests/integration/dl.test.ts` 跑它们。

| 写法 | `wali-cc` 加的 | 为什么 |
| --- | --- | --- |
| `-fPIC`（编译） | `-fvisibility=default`（调用方自己的 `-fvisibility` 在后，优先） | 驱动默认隐藏，库什么也导不出 |
| `-shared`（链接） | `-fPIC -fvisibility=default -pthread -nostdlib`，`--no-entry`、`--unresolved-symbols=import-dynamic`、`-Bsymbolic`、`--shared-memory`、`--max-memory=4294967296`，`--export-if-defined` 五个（`__wasm_call_ctors`、`__wasm_init_tls`、`__tls_size`、`__tls_align`、`__tls_base`），最后链 compiler-rt；C++ 再链 `lib/pic` 的 `libc++.a`、`libc++abi.a`（有 `-nostdlib++` 时不链）；去掉 `-lc` | 侧模块共用主程序的内存、函数表与 libc（导入它们），没有入口（驱动默认链 `crt1-reactor.o`、`--entry _initialize`）；`-shared` 下未定义符号默认仍是错误；内存导入的上限要不小于主程序可能长到的；不导出 `__wasm_call_ctors` 装载器就调不到构造函数，新线程要 TLS 的设置函数；主程序不导出 compiler-rt（`long double`、`__int128`） |
| `-rdynamic`（链接可执行文件） | `--export-dynamic`、`--growable-table`，整份 `libc.a`（`--whole-archive`） | 侧模块要的 libc 函数都在、都导出；函数表能长出侧模块的格子 |
| `-fwasm-exceptions`（C++） | 编译：`-D_LIBCPP_TYPEINFO_COMPARISON_IMPLEMENTATION=2`，不加 `-fno-exceptions`；`-shared` 先找 `lib/pic/eh`；可执行文件导出 `__cpp_exception`、`__cxa_begin_catch`、`_ZSt9terminatev`、`__cxa_get_globals_fast` | 见上文“C++”；库自己的 `__cpp_exception` 由 prepare-wasm 改成导入，装载器给同一线程的程序与各库同一个标签（否则谁也接不住别人抛的） |

要注意的：

- 主程序自己的代码要默认可见性才导出（`-fvisibility=default`，或在声明上加 `visibility("default")`：CPython 的 `PyAPI_FUNC` 就是）。
  `-rdynamic` 只管链接。
- 用 `-fPIC` 编的静态库也是默认可见性（同 Linux）：普通链接的程序不导出它们，`-rdynamic` 的主程序全部导出。OpenSSL 的
  `linux-generic32` 配置就用 `-fPIC` 编：原型的带动态装载的 `python3.wasm` 因此多导出约 3500 个函数、大 0.7 MB；`build-python.sh`
  给 OpenSSL 加了 `-fvisibility=hidden`（链接产物小 721,980 字节，预处理后小 1,268,941 字节）。不想导出的库都这样编。
- `-rdynamic` 链入整份 libc：程序自己定义了 libc 也有的函数（自带的 `malloc` 之类）会重复定义。导出的 libc 约 1600 个函数，
  `__h5box_dl_registry`（已装的库的登记表，运行时靠这个导出找到它）也在其中。
- 侧模块不能用别的模块定义的 TLS 变量（`R_WASM_MEMORY_ADDR_TLS_SLEB cannot be used against an undefined symbol`，链接时就失败）。
- wasm-ld 对共享库里的每个弱定义（C++ 的内联函数、`operator new`）既导入又导出，`-Bsymbolic` 也一样；prepare-wasm 把它们接回库自己的
  定义（这些符号因此不能被别的模块顶替）。
- setjmp：侧模块默认不过 Asyncify，库里的 setjmp/longjmp 用 WebAssembly 异常（`-mexception-handling -mllvm -wasm-enable-sjlj
  -mllvm -wasm-use-legacy-eh`，再链 `tools/toolchain/ffmpeg/sjlj.c`，同 libvpx）。
- Rust 的侧模块用目标 `wasm32-wali-linux-musl-side`（[toolchain-rust.md](toolchain-rust.md)）。

### 检查脚本

`tools/toolchain/check-dl.py` 编一个能装侧模块的主程序、C、C++、Rust 的侧模块和几个普通程序，逐项检查编出来的是什么（不运行它们）：
libc 整份导出、函数表能长、只有用 dlopen 的程序才有那几个导入、`pthread_cancel` 与 aio 照旧链不上、long double 不再中止且不带
compiler-rt 的调试信息、侧模块的 `dylink.0`、导入导出、构造函数、TLS、弱符号、`-Bsymbolic`、依赖与 `$ORIGIN`、long double 与
`__int128`、WebAssembly 异常的 setjmp、C++（静态链入与 `libc++.so` 两种）、带 C++ 异常的程序与侧模块（旧编码、程序的导出、库自己的
异常标签），以及每个侧模块的导入都能由主程序（和它依赖的库）的
导出满足。在 Rust 镜像里跑，Rust 的一项也跑（std 要编；工作站 16 个线程、crate 已下载时整个脚本 13 秒）：

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain-rust:w12 H5BOX_DOCKER_ARGS='-e CARGO_HOME=/work/.cargo-home' \
  tools/toolchain/run.sh python3 tools/toolchain/check-dl.py out/check-dl
```

每项一行 `ok` 或 `FAIL`（带原因），有失败时退出码 1；命令与输出都在 `out/check-dl/check.log`。`default` 开头的几行是工具链
绕开或依赖的 LLVM 默认值（驱动默认隐藏可见性、`-shared` 默认链 `crt1-reactor.o`、未定义符号默认是错误、默认不导出
`__wasm_call_ctors`、弱定义既导入又导出；带 `-fwasm-exceptions` 时驱动先找 `lib/<三元组>/eh`、出旧编码），现在都是 `unchanged`；**升级 LLVM、wasi-sdk 或 Rust 后重跑**，哪行变成 `CHANGED`
就回头看对应的绕法还要不要，`FAIL` 则是编出来的东西不对了。程序在 box 里怎样跑由测试管：`tests/programs/dl/` 的程序与库在
`tests/integration/dl.test.ts` 里，`tests/programs/bin/dl/musl-dl.wasm`（`tests/programs/musl/dl.c`）在 `tests/integration/musl.test.ts` 里验证
libc 一侧（按线程的错误、`dlopen(NULL)`、long double 的格式化）。

## BusyBox

```sh
tools/toolchain/run.sh tools/toolchain/build-busybox.sh out/busybox   # 下载、校验、配置、编译，约 10 秒
node tools/prepare-wasm.mjs out/busybox/busybox.wasm demo/apps/busybox.wasm -O   # 约 40 秒
node bin/h5box.mjs --add demo/apps/busybox.wasm busybox sh -c 'ls -l / | wc -l'
```

默认 1.36.1（busybox.net 标为 stable 的最新版），`BUSYBOX_VERSION`、`BUSYBOX_SHA256` 可换版本。配置是
`defconfig` 关掉 58 个选项：3 个保证单个静态可执行文件；`tc` 编不过（Linux 6.8 从 UAPI 头文件里删了 CBQ，
BusyBox 1.36.1 的 tc 还在用）；其余操作的是 box 里没有的东西：initramfs、块设备与 loop 设备、热插拔事件、
闪存、I2C、看门狗、帧缓冲、虚拟控制台、网卡及其链路层；最后一个是 `FEATURE_WGET_OPENSSL`：wget 访问 https
时先找 `openssl` 程序，找不到再退回自带的 TLS，而这个回退要 vfork 的父子共享内存（我们的 vfork 是
fork），关掉后直接用自带的 TLS（不校验证书）。有了 UAPI 头文件以后，`init`、`setpriv`、
`ifconfig`、`ip`（及 `ipaddr` 等 6 个）、`mke2fs`/`mkfs.ext2`、`mkdosfs`/`mkfs.vfat` 也编进来了。
另外打开 Unicode 的三项：`LAST_SUPPORTED_WCHAR=0`（BusyBox 按到 U+2FFFF 处理）、`UNICODE_WIDE_WCHARS`、
`UNICODE_COMBINING_WCHARS`。defconfig 把 U+02FF 以后的字符当不可打印、宽字符与组合字符也不用：`ls` 把
`论文五.docx` 显示成 `???.docx`，交互 shell 里打的中文、Tab 补全出的中文名也是 `?`（与 `LANG` 无关）。
`vi` 不认 UTF-8（中文显示成 `.`），这几项管不到它。
输出目录里有 `applets.txt`（350 个）和 `busybox.config`。编译产物约 1.35 MB，预处理后约 2.22 MB（镜像 g12）。

在 box 里验证过的（`tests/integration/busybox.test.ts`）：交互式 ash（行编辑、历史、补全、作业控制）、管道与脚本、`tar`、`awk`、`sed`、
`find`、`vi`、`wget`、`httpd`、`df`、`pstree`、`dmesg`、`logger` 配合 `syslogd`、`mount`、`ipcs`、`chrt`、`top`，以及在伪终端上运行的 `script`。
编进来了但还不能用的：`logread` 和 `syslogd -C`（要共享内存）；`ip` 系列里列接口与地址的 `ip link`、`ip addr` 之外的（netlink 只答这两种查询）、
`ifconfig`、`init`；要设备的 `hwclock`、`lspci`、`fdisk`；要 ICMP 的 `ping`。

## bash

```sh
tools/toolchain/run.sh tools/toolchain/build-bash.sh out/bash   # 下载、校验、打补丁、配置、编译，约 16 秒
node tools/prepare-wasm.mjs out/bash/bash.wasm demo/apps/bash.wasm -O   # 约 40 秒（不加 -O 约 17 秒）
node bin/h5box.mjs --add demo/apps/bash.wasm bash
```

GNU Bash 5.3 加官方补丁 bash53-001…020（即 5.3.20），发布包和每个补丁都校验 sha256，版本和补丁列表写在
脚本里。配置：静态链接、自带的 readline（和 termcap，镜像里没有 ncurses）、作业控制、无 NLS、系统 malloc
（`--without-bash-malloc`）。交叉编译时 configure 跑不了测试程序，脚本按 Linux + musl 的实际情况给出
`bash_cv_*` 等缓存变量（bash 自己的猜测偏保守：没有命名管道、`getcwd(NULL, 0)` 不分配内存、
WCONTINUED 不可用……）；`mksignames` 等辅助程序用镜像里的 gcc 编（信号编号同 x86-64）。输出目录里有
`config.h`、`configure.log`、`build.log`。编译产物约 1.36 MB，预处理后约 1.94 MB。

三处需要改：

- **三参数 `main`**。wasm 上 C 启动代码调用两参数的 `main`（clang 改名为 `__main_argc_argv`），bash 的
  `main(argc, argv, env)` 链接不上。bash 本来有 `NO_MAIN_ENV_ARG` 开关（改从 `environ` 取），但只在两个系统上
  声明对应变量，`patches/bash-main-no-env-arg.patch` 补上，脚本编译时加 `-DNO_MAIN_ENV_ARG`。
- **`long double` 的 printf**。wali-musl 的 printf 不支持 `long double`（格式化时 abort），脚本给
  `bash_cv_strtold_broken=yes`，printf 内建命令改用 `double`。
- **`wait_for` 换 SIGINT 处理函数时的竞争**。没有作业控制时（agent 的会话），bash 等前台命令前先装上
  `wait_sigint_handler`，再把换下来的记进 `old_sigint_handler`；SIGINT 恰在两步之间到，处理函数找不到原来的，装上非交互
  shell 的那个（正在 `.` 一个文件）再给自己发一次，bash 就死于 SIGINT。box 在系统调用返回时递送信号，窗口是一次调用等内核的
  时间：命令刚起来就中止时约 200 次碰上一次（3×800 次 11 次，打补丁后 0 次）。`patches/bash-wait-for-sigint.patch` 在换的
  这两步期间挡住 SIGINT。

在 box 里验证过的（`tests/integration/bash.test.ts`，Node 与 Chromium）：`-c` 与 `#!/usr/bin/bash` 脚本、管道、
重定向、here-doc 与 here-string、命令与进程替换（`/dev/fd`）、数组与关联数组、`[[ ]]`、算术、函数、子 shell、
trap（EXIT、INT、ERR）、`set -euo pipefail`、`source`、`read`、`printf`、`time`、`ulimit`、`wait`、`exec`、
花括号展开、通配与 extglob/globstar、`$RANDOM`、`/etc/profile` 与 `~/.bashrc`；终端上的提示符、readline
编辑与历史（含 `^R`）、命令与文件名补全、作业控制（`&`、`jobs`、`fg`、`^Z`、`bg`、`kill %1`）、`^C`、
窗口大小变化。与原生的差别：`time` 的 user 时间是近似值；`printf` 内建命令用 double（上面第二条）。

## curl 与 TLS

```sh
tools/toolchain/run.sh tools/toolchain/build-curl.sh out/curl   # 下载、校验，编 zlib、Mbed TLS、nghttp2、curl、tlsproxy
node tools/prepare-wasm.mjs out/curl/curl.wasm demo/apps/curl.wasm   # 不 fork 也不用 setjmp：只加信号检查
cp out/curl/ca-certificates.crt demo/apps/
node tools/prepare-wasm.mjs out/curl/tlsproxy.wasm demo/apps/tlsproxy.wasm -O   # 约 20 秒
```

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| curl | 8.23.0 | curl.se 发布包，校验 sha256；`patches/curl-*.patch` |
| Mbed TLS | 4.1.1（LTS 分支，支持到 2029-03） | GitHub 发布包（含 TF-PSA-Crypto），校验 sha256 |
| nghttp2 | 1.71.0（2026-11-02，GitHub 上最新的稳定发布；MIT） | GitHub 发布包 `nghttp2-1.71.0.tar.xz`，sha256 `c0f55121…29f52116`（同发布页的 `checksums.txt`）；只编库（`--enable-lib-only`） |
| zlib | 1.4 | GitHub 发布包，校验 sha256 |
| CA 证书 | Mozilla 证书包 `cacert-2026-11-05.pem` | curl 项目发布（curl.se/ca），按日期和 sha256 固定 |

版本和 sha256 都在脚本开头，可用环境变量换（`CURL_VERSION`/`CURL_SHA256`、`MBEDTLS_*`、`NGHTTP2_*`、`ZLIB_*`、`CACERT_*`）。

**为什么是 Mbed TLS**：curl 正式支持的后端；纯 C、没有汇编，构建时不要 perl，也不用为 wasm32 另配平台；
小：整个 tlsproxy（Mbed TLS 加 musl）0.58 MB，curl.wasm 1.44 MB（加 HTTP/2 前），而 OpenSSL 的 libcrypto 和 libssl 单独就有几 MB，
要链进 curl 和 git-remote-http 各一份。4.1 是长期支持分支，比 3.6（2027-03 停止维护）
活得长。代价：Mbed TLS 4 只能用 CMake 构建，所以镜像加了 cmake；4.x 去掉了 TLS 1.2 的 RSA 密钥交换和有限域 DH
（真实服务器都用 ECDHE，不受影响）。PSA 的熵取自 `/dev/urandom`（musl 不是 glibc，Mbed TLS 不走 `syscall(SYS_getrandom)`）。

curl 的配置：静态、Mbed TLS、nghttp2、zlib，HTTP/1.1、HTTP/2、HTTPS（TLS 1.2 与 1.3）、WebSocket、Cookie、代理、IPv6、
UNIX 套接字，以及不需要别的库的协议（FILE、FTP(S)、SMTP(S)、IMAP(S)、POP3(S)、MQTT、TELNET、TFTP、DICT、GOPHER、RTSP）。
不含 HTTP/3（见下）、brotli、zstd、libpsl、libidn2、libssh2、LDAP。`out/curl/curl.config` 记下了 `curl -V` 的协议与特性和
configure 参数（这一版是 `HTTP2: enabled (nghttp2)`，Features 里有 `HTTP2`）。

- **HTTP/2**：nghttp2 只编库（`--enable-lib-only`，不要它的程序、示例和 C++），只构建、安装它的 `lib/` 目录，装进同一个前缀，
  curl 用 `--with-nghttp2` 静态链接；git 的 `CURL_LDFLAGS` 跟着加 `-lnghttp2`，`git-remote-http` 就经同一个 libcurl 说 HTTP/2。
  curl 带 nghttp2 时 https:// 默认 `CURL_HTTP_VERSION_2TLS`：TLS 握手经 ALPN 提出 `h2` 和 `http/1.1`，服务器选哪个就说哪个（Mbed
  TLS 的 ALPN 由 curl 设置，不用改）；`--http1.1` 退回，明文的 `--http2-prior-knowledge` 直接说 h2c，明文的 `--http2` 先发
  `Upgrade: h2c`，服务器不升级就留在 HTTP/1.1。git 的 `http.version`（`HTTP/1.1`、`HTTP/2`）照常起作用。体积：curl.wasm
  1,441,690 → 1,621,056 字节（预处理后 1,331,526 → 1,495,206，gzip 后 525 KB → 588 KB），git-remote-http.wasm 2,988,106 →
  3,167,045（预处理后 4,679,237 → 4,946,731，gzip 后 1.65 MB → 1.74 MB）；git.wasm、tlsproxy.wasm 不链 nghttp2，逐字节不变。
  nghttp2 编译时只有一条警告：`nghttp2_map.c` 的调试打印用 `PRIu64` 打 `uint64_t`（WALI 上两者都是 64 位，同 git 的 `-Wno-format`）。
- **为什么不做 HTTP/3**：curl 的 HTTP/3 要 ngtcp2 与 nghttp3（QUIC 与 HTTP/3 的库，好编），但 QUIC 走 UDP，box 现在没有出站 UDP
  （Wisp 有 UDP 流；出站 UDP 在另一路里做，网关默认关）；ngtcp2 还要 TLS 库的 QUIC 接口（OpenSSL 3.5 起的 QUIC TLS API、
  quictls、BoringSSL、wolfSSL、GnuTLS），Mbed TLS 没有，要换 TLS 后端（OpenSSL 会让 curl 与 git-remote-http 各大几 MB）。
  而且 curl 对 https:// 默认不用 HTTP/3（要 `--http3` 或服务器的 Alt-Svc 加 `--alt-svc`），git 不会用它。要做时：出站 UDP
  （内核与网关）、curl 改用 OpenSSL 3.5 并加 ngtcp2、nghttp3，以及能测它的 QUIC 服务器（跑测试的 Node 22 没有，要另找）。

- **CA 证书**：curl 和 libcurl 默认读 `/etc/ssl/certs/ca-certificates.crt`（Debian、Ubuntu、Alpine 的位置），不读
  证书目录。box 里要 HTTPS 就把 `out/curl/ca-certificates.crt` 装到这里；`--cacert`、`CURL_CA_BUNDLE` 或 git 的
  `http.sslCAInfo`、`GIT_SSL_CAINFO` 指向别的文件。
- **不用解析线程**：`--disable-threaded-resolver`，线程在 h5box 里是一个 Web Worker，每次查名字都起一个太贵。
  curl 本会用 `alarm()` 加 `siglongjmp()` 给同步解析计时，`curl_disallow_alarm=yes` 关掉了它：musl 的解析器
  自己有超时（默认 5 秒、2 次），而且这样 curl.wasm 不含 setjmp，不必过 Asyncify（否则 1.44 MB 变 2.17 MB，
  预处理 50 秒）。
- **`long` 比 `size_t` 宽**：curl 8.23 在 `curl_setup.h` 里断言 `long` 不比 `size_t` 宽，因为 `curlx_sltouz()`
  直接把非负的 `long` 转成 `size_t`。WALI 上 `long` 64 位、`size_t` 32 位；`patches/curl-long-wider-than-size_t.patch`
  去掉断言，在这个函数里检查范围。

`tlsproxy`（`tools/toolchain/tlsproxy.c`，用同一份 Mbed TLS 编）是测试用的 TLS 服务器，照 Mbed TLS 的
`programs/ssl/ssl_fork_server.c` 写：`tlsproxy ca DIR 名字...` 生成测试 CA（`ca.crt`）和它签的服务器证书与密钥
（ECDSA P-256，名字进 subjectAltName）；`tlsproxy serve DIR [地址:]端口 主机:端口` 在端口上接受 TLS 连接，解密后
转给后面的明文 TCP 服务器（BusyBox httpd），每个连接 fork 一个子进程。不以 TLS 握手开头的连接原样转发：演示页的
Portal 会用明文 HTTP 预览每个监听端口，这样预览到的是页面而不是 502。

在 box 里验证过的（`tests/integration/curl.test.ts`，Node 与 Chromium）：GET、HEAD、Range、gzip 解码、错误码，
请求头与响应头、Cookie，表单、JSON 与 multipart 的 POST，重定向（跟随、计数、上限、POST 变 GET、HTTP 跳 HTTPS），
16 MiB 的下载与上传（校验 SHA-256），HTTPS 上的同样操作；证书校验：对的 CA 成功，错的 CA、错的主机名、
系统证书包里没有的 CA 都失败（退出码 60），`-k` 放行，TLS 1.2 与 1.3 都能握手。服务器是盒内的 BusyBox httpd
（CGI 脚本见 `tests/integration/http-fixture.sh`）和它前面的 tlsproxy。

HTTP/2 在 box 里验证过的（`tests/integration/outnet-h2.test.ts`，直连后端与经 Wisp 网关；浏览器步骤
`tests/e2e/steps/43-curl-h2.mjs`；curl 不带 nghttp2 时按 `curl -V` 的 Features 自己跳过）。服务器在盒外、测试进程里，是原生
Node 的 http2（即 nghttp2，`tests/integration/h2-cases.ts`）：TLS 上带 ALPN（`allowHTTP1`）、明文的 h2c、明文 HTTP/1.1 带升级（Node
不实现 `Upgrade: h2c`，测试里的垫片回 101，把升级的请求作为流 1 的 HEADERS 交给 Node 的 http2 服务器，字段用不进动态表的字面量）。
curl：https:// 默认协商 h2（`%{http_version}` 是 `2`，服务器看到的也是 2.0），`--http1.1` 退回，`--http2` 对只会 HTTP/1.1 的
BusyBox httpd（不理 Upgrade）和不带 ALPN 的 tlsproxy 都留在 1.1；`--http2-prior-knowledge` 与 `--http2` 的升级都得到 h2c；
`--parallel` 的 6 个请求在一条连接上（服务器给连接编号）同时在途（服务器等 6 个都到了才回答）；32 MiB 的下载与上传
（SHA-256）；慢的接收方：停读 3 秒，服务器那一路的写等了 1 秒以上（窗口用尽），数据完好；服务器在响应中途发
`RST_STREAM(INTERNAL_ERROR)` 时退出码 92（`HTTP/2 stream 1 reset by server (error 0x2 INTERNAL_ERROR)`），回答前发
`REFUSED_STREAM` 时 curl 自动重发，响应中途发 `GOAWAY(ENHANCE_YOUR_CALM)` 时退出码 18（`-v` 里 `received GOAWAY, error=11`；
错误信息随 curl 先发现什么而变，有时是写失败），不带错误的 GOAWAY 之后下一个请求换新连接；trailers（`-D` 里有）、
`--compressed`。git 见下一节。对真实站点（`tests/e2e/demo-smoke.mjs` 的 `http2()`，工作站经网关，三种浏览器）：`curl -sI`
github.com、www.google.com、curl.se 都是 `HTTP/2 200`，`git clone --depth 1` 的 trace 里是 HTTP/2。

数字（工作站，一个核；`h2-cases.ts` 的 `h2Bench`，一次 curl 运行从宿主看的耗时，含 shell 与 curl 的启动；浏览器是
`43-curl-h2.mjs` 四遍的中位数，经 Wisp 网关；Node 宿主一遍）：

| | 20 个小请求：HTTP/1.1 依次 / HTTP/2 `--parallel` | 32 MiB 经 TLS：HTTP/1.1 / HTTP/2 | 32 MiB 明文：HTTP/1.1 / h2c |
| --- | --- | --- | --- |
| Node 宿主，直连后端 | 247 / 169 ms | 1.93 / 2.24 s | 0.39 / 0.59 s |
| Node 宿主，经 Wisp | 224 / 160 ms | 2.05 / 2.13 s | 0.41 / 0.76 s |
| Chromium 153 | 122 / 98 ms | 2.46 / 2.53 s | 0.99 / 1.26 s |
| Firefox 155 | 147 / 94 ms | 2.90 / 2.91 s | 1.28 / 1.62 s |
| WebKit 26.6 | 199 / 121 ms | 2.60 / 2.68 s | 0.46 / 0.84 s |

测试服务器在本机，往返几乎为零，20 个小请求只省 20–40%；对真实站点（HTTP/1.1 下每个请求约 180 ms），同样 20 个请求（github.com 的
favicon）HTTP/1.1 依次 3.67–3.75 秒，HTTP/2 一条连接并发 0.95–0.98 秒（三种浏览器各一遍）。大文件经 TLS 两种协议在误差
之内（约 13 MiB/s，Mbed TLS 在 Wasm 里解密占大头）；明文时 h2c 比 HTTP/1.1 慢 1.3–1.9 倍，是分帧、窗口更新还是 curl 的
HTTP/2 缓冲多的拷贝没细查。

### Node.js 运行时的原生库

```sh
tools/toolchain/run.sh tools/toolchain/build-node-native.sh out/node-native   # Mbed TLS、Brotli、zstd、nghttp2 与 SQLite
cp out/node-native/node-native.wasm demo/apps/node-native.wasmlib              # 不是程序：不叫 .wasm，免得装进 /usr/bin
npm run build:node                                                             # 以 base64 嵌进 demo/apps/node.jsexe
```

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| Mbed TLS | 4.1.1 | 与 curl 同一个发布包（含 TF-PSA-Crypto），sha256 `3359a349…a375c98c`；这里多打一个补丁（找素数的筛，见下） |
| Brotli | 1.2.1（2026-10，与 Node v26 自带的同版本） | GitHub 的 `v1.2.1` 源码包，sha256 `98d35d11…bf7e8f` |
| Zstandard | 1.5.7（与 Node v26 的 `deps/zstd` 同版本；BSD 与 GPLv2 双许可，按 BSD 用） | GitHub 发布页的 `zstd-1.5.7.tar.gz`，sha256 `eb33e51f…ee09e6fa3` |
| nghttp2 | 1.71.0（2026-11-02 的最新稳定版；Node v26 自带 1.70.0；MIT） | GitHub 发布页的 `nghttp2-1.71.0.tar.xz`，sha256 `c0f55121…29f52116`（与 curl、git 的构建同一个包） |
| SQLite | 3.54.1（与 Node v26 的 `deps/sqlite` 同版本；公有领域） | sqlite.org 的 `sqlite-autoconf-3540100.tar.gz`，sha256 `926ef8d3…87f4f6d64e`（与 Python、sqlite3 同一个包） |

版本和完整的 sha256 在脚本开头，`MBEDTLS_VERSION`/`MBEDTLS_SHA256`、`BROTLI_VERSION`/`BROTLI_SHA256`、`ZSTD_VERSION`/`ZSTD_SHA256`、`NGHTTP2_VERSION`/`NGHTTP2_SHA256`、`SQLITE_VERSION`/`SQLITE_SHA256` 可换。
`tools/toolchain/node-native/` 里是导出层：`native.c`（musl 的启动、`native_alloc`/`native_free`）、`tls.c`（`nt_*`：PSA 密钥与运算、
RSA 的 PSS 与裸运算、证书链与私钥、记录走内存缓冲的 TLS 连接、会话的保存与恢复、服务器的票据）、`brotli.c`（`br_*`：解码器与编码器的流）、
`zstd.c`（`zs_*`：压缩与解压的上下文、参数、字典、承诺大小、错误名）、`http2.c`（`h2_*`：nghttp2 的会话、提交各种帧、设置与状态；nghttp2 的回调经导入 `h2cb_*` 回到运行时）。Mbed TLS 与 Brotli 用 CMake 构建，zstd 的 `lib/`（common、
compress、decompress，按名字排序）直接用 wali-cc 编进归档（它自己的构建要线程和程序；没有旧格式，链接只留下用到的部分，没有字典训练器），
都静态链接。Mbed TLS 的配置是 `tls-config.h`：熵由运行时提供（`MBEDTLS_PSA_DRIVER_GET_ENTROPY`，来自宿主的
`crypto.getRandomValues`）、不存密钥文件、去掉 DTLS 和调试输出、允许生成 512 位 RSA 密钥（同 OpenSSL）、GCM 用大表
（WebAssembly 没有无进位乘法，GHASH 快约一倍）。Brotli 用 `-Os`（MinSizeRel，比 Release 的 `-O3` 小 89 KB，解压速度一样）和
`BROTLI_STATIC_INIT_LAZY`：编码器约 290 KB 的静态字典索引在第一个编码器创建时由 `brotli.c` 叫 Brotli 算出来，不编进库里。
zstd 的压缩部分用 `-Os -DZSTD_NO_INLINE`（115 KB；`-O2` 时 353 KB，输出相同，这里速度测不出差别），解压部分用 `-O2`（75 KB）。
nghttp2 的 `lib/` 也直接编进归档（它的构建探测的东西由命令行给出：POSIX、单调钟），用 `-Os`：比 `-O2` 小 16 KB，盒内的小请求与 32 MiB 响应测不出差别（DATA 的正文不经过它）。

加 SQLite 之前的产物 1,126,318 字节（Mbed TLS 部分 393 KB，Brotli 解码器 164 KB、编码器 275 KB，zstd 解码器 75 KB、编码器 115 KB，nghttp2 与胶水 104 KB），sha256
`64b751e7…4c5b8786`。加上 SQLite 3.54.1（`node-native/sqlite.c` 是它的回调与导出，`sq_*`；默认 VFS 来自与 Python、sqlite3
共用的 `sqlite-noshm.c`；`-Os`）之后 2,275,615 字节（gzip -9 919,524），sha256 `4a6b9cf8…`，仍在 `h5box-toolchain:w7-ffmpeg`
上编；SQLite 的版本、编译选项与数字见 [node-sqlite.md](node-sqlite.md)。同样的输入两次构建逐字节相同；不经
prepare-wasm（它不是进程，不 fork、不收信号）。运行时怎样实例化它、它的系统调用由谁实现，见 `docs/architecture.md` 的
“原生库、Brotli 与 Zstandard”。

RSA 密钥生成：Mbed TLS 4.1.1 的 `mbedtls_mpi_gen_prime` 对每个候选数先做一次与“997 以内 167 个奇素数之积”的恒定时间 GCD，是 RSA 生成慢的主因
（2048 位约 700 次，callgrind 里 77% 的指令在 `gcd_modinv_odd`）。`patches/mbedtls-small-factors-trial-division.patch`（约 15 行，`build-node-native.sh` 在解开源码后用 `patch -p1` 打）
把这一步换成逐个素数试除，只改“要不要做米勒-拉宾”，米勒-拉宾照旧判定；`tls-config.h` 再把 `MBEDTLS_MPI_WINDOW_SIZE` 由 3 调到 6。数字（Node 宿主里的盒，RSA-2048 生成一个）、
对正确性的核对与取舍（试除的用时随候选数变，对同机的计时侧信道比恒定时间的 GCD 弱）见 [compat/node-misc.md](compat/node-misc.md)“C 侧问题清单”第 3 条。Mbed TLS 的版本、sha256 与许可不变；
Brotli、zstd、nghttp2、SQLite 与 `native.c` 等都没动。12-01 在 `h5box-toolchain:w7-ffmpeg`（上一次编这个库用的镜像）上重编：先去掉补丁与窗口的配置编一次，
产物与随 `apps-sc2a` 的 `node-native.wasmlib` 逐字节相同（2,275,615 字节，sha256 `4a6b9cf8…`），所以新库与旧库的差异只来自这两处；带上它们的产物 2,275,722 字节（sha256 `092d3965…`，同样的输入编两次逐字节相同，17 秒）。

## git

`tools/toolchain/build-git.sh` 编译 git 和 HTTP 传输（libcurl、Mbed TLS、nghttp2、expat 2.10.0；zlib、Mbed TLS、nghttp2
和 libcurl 由它调用的 `build-curl.sh` 编），用法和盒内布局写在脚本开头：

```sh
tools/toolchain/run.sh tools/toolchain/build-git.sh out/git   # 连同 build-curl.sh 约 25 秒（一个核约 90 秒）
node tools/prepare-wasm.mjs out/git/git.wasm demo/apps/git.wasm -O   # 约 2 分钟
node tools/prepare-wasm.mjs out/git/git-remote-http.wasm demo/apps/git-remote-http.wasm -O   # 约 1.7 分钟
```

本地操作全部可用（`tests/integration/git.test.ts`、`git-cases.ts`）：提交、分支、三种合并、`rebase`、`stash`、`blame`、从路径和 `file://` 克隆、
本地仓库之间的 `fetch`/`pull`/`push`、`gc`。它要 BusyBox 作 `/bin/sh`（toolbox 自带的简易 shell 不展开 `"$@"`），以及 `/usr/libexec/git-core`
下指向 git 的链接（[architecture.md](architecture.md)“默认系统”）。没有依赖 Perl、Python、Tcl 的命令。`ssh://` 与 `user@host:` 的仓库由 git 起镜像里的 `ssh`（OpenSSH 客户端，密钥见 [userland.md](userland.md)），
只能经网关或 Node 直连出网，fetch 网络不行；这条路没有自动测试。Chromium 里对一个
1000 个文件的仓库：`add` 约 0.3–0.7 秒，一次 `commit` 约 0.15–0.2 秒，`status` 约 0.1 秒，`gc` 约 1 秒。

git 的 HTTP 部分是四个独立程序：`git-remote-http`（clone、fetch、push 走 http:// 与 https:// 时 git 启动的
远程助手）、`git-http-fetch`、`git-http-push`（经 WebDAV 推送到哑 HTTP 服务器，expat 只给它用）和服务器端的
`git-http-backend`（CGI）。各自链进大半个 libgit 和 libcurl，分开是 2.5、2.5、2.9、1.2 MB；脚本把它们链成一个
`git-remote-http.wasm`（3.17 MB，预处理后 4.95 MB；HTTP/2 占约 0.18 MB），按启动它的名字选程序（`tools/toolchain/git-http.c`，同
BusyBox）。做法不改 git 源码：各程序的主文件重编一次，`cmd_main` 改名，读在 git 的 Makefile 之后的一段 make
规则负责链接。box 里装成 `/usr/bin/git-remote-http`，其余名字是 `/usr/libexec/git-core` 里指向它的链接
（`git-remote-https` 是 https:// 必需的）；证书用 `/etc/ssl/certs/ca-certificates.crt`。

在 box 里验证过的（`tests/integration/git-http.test.ts`，Node 与 Chromium）：经 `git http-backend` 的智能协议和
哑协议 clone，智能协议的 push、fetch、pull，哑协议看到推送（服务器的 post-update 钩子跑
`git update-server-info`），https:// 上的 clone、push、哑协议 clone；错的 CA、错的主机名时失败；把测试 CA
加进系统证书包后不配置也能 clone。在 box 里（Node）的耗时：经 tlsproxy 的 HTTPS 下载 16 MiB 0.4 秒（HTTP 0.16 秒），
一次 HTTPS 请求 0.18 秒；智能协议 clone 小仓库 1.1 秒（https 1.15 秒），哑协议 0.4 秒；推 3 MiB 1.6 秒。

BusyBox httpd 不支持分块传输的请求体，也不把 PUT 的请求体交给 CGI。git 推送的数据超过 `http.postBuffer`
（默认 1 MiB）时用分块上传，经 BusyBox httpd 会失败（`send-pack: unexpected disconnect while reading sideband
packet`）；调大 `http.postBuffer` 或换服务器即可。`http-cases.ts` 里推的都是小提交。

HTTP/2（`tests/integration/outnet-h2.test.ts`、浏览器步骤 `43-curl-h2.mjs`）：git 经盒外 Node 的 http2 服务器连到上面那套
仓库（服务器把 `/h2/` 以外的路径转给盒外服务器那个 box 里的 BusyBox httpd 与 `git http-backend`，请求体收齐后带长度转发）。
clone、push、fetch 都走 HTTP/2（`GIT_TRACE_CURL` 里是 `Recv header: HTTP/2 200`、`POST …/git-receive-pack HTTP/2`），
`-c http.version=HTTP/1.1` 退回 1.1；推 3 MiB（超过 `http.postBuffer`）时 git 不给长度：HTTP/2 下请求体是 DATA 帧直到
END_STREAM，HTTP/1.1 下是分块，服务器记下两种到达方式，两次推送都成功（因为转发前收齐了请求体）。

### 对外部服务器测试

用例只认 URL 和 CA 文件。盒内默认起 BusyBox httpd（18080）和 tlsproxy（18443，证书给 `box.test`，`wrong.test`
指向同一地址、不在证书里，写在 `/etc/hosts`）。等 box 能连外网后，在一台 Linux 服务器上：

```sh
WWW=/srv/h5box sh tests/integration/http-fixture.sh            # 要 BusyBox（或 coreutils）和 git
busybox httpd -f -p 8080 -h /srv/h5box &                        # 任何能跑 /cgi-bin/ 下 CGI 的服务器都行
tlsproxy ca /srv/ca h5box-test.example.org && tlsproxy serve /srv/ca 8443 127.0.0.1:8080 &   # 本机编的 tlsproxy，或 stunnel 等
```

然后 `H5BOX_NET_HTTP=http://服务器:8080 H5BOX_NET_HTTPS=https://h5box-test.example.org:8443
H5BOX_NET_WRONG_NAME=https://服务器IP:8443 H5BOX_NET_CA=/srv/ca/ca.crt npm test`（浏览器测试同样读这些变量）。
用例不依赖服务器上之前推送过什么；测试内核要能连外网（`helpers.ts` 的 `boot({ kernel })` 传网络选项）。

## Python

```sh
tools/toolchain/run.sh tools/toolchain/build-python.sh out/python   # 约 50 秒；第一次另要约 1 分钟编构建机用的 Python
node tools/prepare-wasm.mjs out/python/python3.wasm demo/apps/python3.wasm -O   # 约 5–6 分钟（工作站 16 个线程 3 分钟）
cp out/python/python3-lib.tar.gz demo/apps/
```

另出 `out/python/python3-dev.tar.gz`（头文件、`config-3.14-wasm32-linux-muslwali/`、`_sysconfigdata_*.py`，相对 `/usr`）：给构建机
交叉编译 C 扩展用（下面的“C 扩展”），不进盒里的镜像。

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| CPython | 3.14.10 | python.org 发布包，校验 sha256（与发布方 sigstore 记录的摘要一致）；`patches/python-*.patch` |
| OpenSSL | 3.5.9（长期支持版，到 2030-04） | GitHub 发布包，校验 sha256 |
| SQLite | 3.54.1 | sqlite.org 的 autoconf 包（只用其中的 amalgamation），校验 sha256 |
| zlib | 1.4 | 同 `build-curl.sh` |
| bzip2（libbz2） | 1.0.8 | sourceware.org 的发布包，校验 sha256（核对过维护者 Mark Wielaard 的签名）；`bz2` 模块 |
| XZ Utils 的 liblzma | 5.8.4 | 同 `build-xz.sh`（只编库，带线程）；`lzma` 模块 |
| Zstandard 的 libzstd | 1.5.7 | 同 `build-zstd.sh`（多线程的静态库，不用 x86-64 的汇编）；`compression.zstd` 模块 |
| pip | 26.2.2 | CPython 自带的 wheel（`ensurepip`） |

版本和 sha256 在脚本开头，可用环境变量换。需要镜像里有 `patches/wali-musl-ssize-max.patch`（见“坑”）：旧镜像编出的
python3 一启动就报 `too many digits in integer`。

**为什么是 3.14**：已有一年的 bug 修复版；它的 REPL（`_pyrepl`）自己读终端能力、自己做行编辑，只要 `termios`，不要
readline（GPL）也不要 curses。CPython 交叉编译要一个同版本的构建机 Python，脚本先用镜像里的 gcc 编一个（带 zlib，装 pip
要解 wheel），留在 `src/python-<版本>-build` 下次复用。

**为什么是 OpenSSL**：`ssl` 模块只认 OpenSSL 的 API（curl 用的 Mbed TLS 不行）；`hashlib` 也走它（另有 CPython 自带的
HACL* 实现）。`linux-generic32`、无汇编、无引擎、无动态加载。默认 CA 文件是 `/etc/ssl/cert.pem`，mkrootfs 把它链接到
`/etc/ssl/certs/ca-certificates.crt`（同 Alpine）；`SSL_CERT_FILE`、`cafile=` 指向别的文件。

**SQLite**：合并源码，线程安全，FTS5 与数学函数，不能加载扩展。默认 VFS 是没有共享内存的 `unix-noshm`
（`tools/toolchain/sqlite-noshm.c`，`-DSQLITE_EXTRA_INIT=sq_init` 链进来，与 `node:sqlite`、`sqlite3` 程序同一个文件）：
box 里进程之间不共享内存，要 WAL 时保持回滚日志，独占锁模式下 WAL 可用，已是 WAL 的库自动独占（`docs/node-sqlite.md`
的“WAL”）。原来是带共享内存的 unix VFS：跨进程用 WAL 时，后提交的一方覆盖先提交的，事务静默丢失。

**怎样编出来的**：带动态装载的产物（还没有发布，见 [third-party-programs.md](third-party-programs.md)）在 `h5box-toolchain:w13` 上编出，
源码目录 `/work/src-py`，预处理后的 `python3.wasm` 19,688,321 字节（sha256 `a9d7931c…737ab1fae`），`python3-lib.tar.gz`
12,468,400 字节（`48c95017…c75ac5f`）；加了 bz2、lzma、zstd 之后（同一镜像、同一目录）链接产物 13,284,397 → 14,180,458 字节，
预处理后 20,730,826 字节（多 5.3%，sha256 `d736a15b…5efeec2c`），`python3-lib.tar.gz` 12,469,093 字节（`2c4874c0…14d55d02b`，只差
sysconfig 数据）；`python3-dev.tar.gz` 只差 sysconfig 数据与 `config-3.14-*/` 里的模块清单，头文件不变，编好的 wheel 不用重编（五个包的
`check()` 在新解释器上都过）。一个进程能装 255 个库的那份（登记表 256 格，[dynamic-loading.md](dynamic-loading.md) 的“第 7 步”）在
`h5box-toolchain:d7l` 上、同一目录编出：预处理后 20,730,828 字节（sha256 `13fd62bf…ff35d1b3`），与上一份只差登记表之后的数据地址（后移
70,656 字节）与 libc 里的格数；`python3-lib.tar.gz`、`python3-dev.tar.gz` 逐字节相同，wheel 不用重编。
之前发布的静态产物在 `h5box-toolchain:w5` 上编出，源码目录是 `/work/src-w5`（`PYTHON_SRC`；这个路径写进了
库里的 sysconfig 数据，换个目录 `python3-lib.tar.gz` 就差这几处）。在同一镜像、同一目录上用改动前的脚本原样重编，预处理后的
`python3.wasm`（sha256 `93e70aba…0d72923`）与 `python3-lib.tar.gz`（`a1e87b3b…4a9249c`）都逐字节相同；只加 SQLite 这一处改动，
两次构建相同：`python3.wasm` 预处理后 18,938,272 字节（多 4,676 字节），sha256 `93ca1637…0c6c0a24e`，`python3-lib.tar.gz` 不变。

**编进去的模块**：wasm32 上 CPython 把标准库的扩展模块全部静态编入（91 个），启动时不装任何库；别的扩展模块经 dlopen 装
（`ac_cv_func_dlopen=yes`，`LINKFORSHARED=-rdynamic`：导出解释器与整份 libc 的符号、函数表能长；见下面的“C 扩展”）。OpenSSL 以
`-fvisibility=hidden` 编，不导出；bzip2、liblzma、libzstd 不是 `-fPIC` 编的，符号本来就隐藏。链接时去掉调试信息（CPython 默认带 `-g`，否则 35.8 MB）。
`bz2`、`lzma`、`compression.zstd` 连同 `tarfile` 的 `.tar.bz2`/`.tar.xz`/`.tar.zst`、`zipfile` 的 BZIP2/LZMA/ZSTANDARD、`shutil` 的对应归档
都能用（`python-cases.ts`；与盒里的 `xz`、`zstd`、BusyBox 的 `bzip2` 互通）；`compression.zstd` 的多线程压缩（`nb_workers`）也行。
脚本编完核对这三个模块与 `_ssl`、`_sqlite3`、`zlib` 确实编进去了（configure 找不到库时会悄悄不编）。
没有的：ctypes（libffi，且不能动态生成代码）、tkinter 和 IDLE
（连同 turtle、turtledemo 从库里删掉）、curses、readline、`dbm.gnu`/`dbm.ndbm`（`dbm` 默认用 `dbm.sqlite3`）、uuid 的
C 部分、测试用的扩展模块和 `test` 包。`out/python/python.config` 记着清单。

**库的布局**：`/usr/lib/python3.14` 下的文件树：`.py` 源码和 `__pycache__` 里预编译的 pyc。pyc 是 unchecked-hash 形式：
镜像里所有文件的时间都是 `SOURCE_DATE_EPOCH`，按时间戳校验的 pyc 会全部失效、每次启动重编并往可写层写；unchecked-hash
的 pyc 不看源码，源码只在打 traceback 时才读（才下载）。不用 `python314.zip`：在 Chromium 里实测（本地服务器），
文件树首次 `python3 -c pass` 下载 5.84 MiB（4 个请求，主要是解释器本身）、986 ms，再 import json、asyncio、ssl、
sqlite3、subprocess 再下 2.53 MiB；zip 首次就要下 14.47 MiB（镜像整文件读取，zip 自身 8.9 MiB），1584 ms，而且之后每次
启动都更慢（zipimport 读目录、解压：207 → 362 ms）。库 39 MiB、2020 个文件，打成 `python3-lib.tar.gz` 12.5 MB；
演示镜像因此从 9.4 MB 涨到约 27.7 MB，索引仍在第一次读的 64 KiB 里（31 KiB）。

**体积与速度**：链接产物 14.18 MB，预处理（`-O`）后 20.73 MB（约 5–6 分钟，工作站 16 线程 3 分 15 秒）；动态装载让它比静态时大 3.9%、
启动多约 2–3 ms，解释器的速度不变（[dynamic-loading.md](dynamic-loading.md) 的“第 3 步”）；bz2、lzma、zstd 的三个库再大 5.3%（1.04 MB），
启动不变：Node 里新盒第一次 `python3 -c pass` 432–469 ms、之后中位数 61–75 ms，加之前 411–480 ms、65–70 ms（各三轮、每轮 10 次）。
下表是静态时量的：在 box 里（Node 与 Chromium）
比同一台机器上同样配置（gcc -O3，无 PGO）的原生 CPython 3.14.10 慢 2–4 倍，sha256 慢约 5.5 倍（OpenSSL 无汇编）：

| 微基准 | 原生 | box（Node） | box（Chromium） |
| --- | --- | --- | --- |
| fib(25) | 7.7 ms | 21.5 ms | 27.6 ms |
| nbody | 77 ms | 203 ms | 222 ms |
| dict/str | 11.5 ms | 39 ms | 38 ms |
| json | 8.2 ms | 34 ms | 27 ms |
| regex | 48 ms | 115 ms | 118 ms |
| sha256 4 MiB | 3.1 ms | 17 ms | 18 ms |
| sort 200k | 42 ms | 102 ms | 85 ms |

Asyncify 本身约占 30–60%（未预处理的二进制在 Node 里 fib 21 ms、nbody 160 ms）。启动：Node 里 `python3 -c pass`
约 0.5 秒；Chromium 首次约 1.2 秒（含下载），之后约 0.25 秒；REPL 出提示符约 0.7 秒。

**C 栈**：Python 按它以为的 C 栈大小检查递归深度，默认 4 MB，而 `wali-cc` 的主栈只有 1 MiB，所以脚本告诉它 1 MiB，线程也
给 1 MiB（musl 默认 128 KiB）。但引擎自己的栈可能先用完：经 C 的深递归（深层嵌套的 `json.loads`、递归的 `__repr__`）在
Chromium 里几百层就以 SIGSEGV 结束进程（Node 能多几倍），而不是抛 RecursionError。纯 Python 的递归不占 C 栈，不受影响。

**pip**：`pip`、`pip3`、`pip3.14`、`python3 -m pip`。程序包里只有 `pip3`、`pip3.14`（`python` 指向 `python3` 也在包里），
模型习惯写的 `pip` 由 mkrootfs 加（`/usr/bin/pip -> pip3`，不必重编程序包）。`/etc/pip.conf`（mkrootfs 写入）关掉以 root 运行的警告和对新版 pip 的检查。盒内连 PyPI
走出站网络；TLS 按系统证书包校验，私有 CA 用 `--cert` 或 `SSL_CERT_FILE`。`python3 -m venv` 可用（`--without-pip` 最快；
带 pip 时 ensurepip 在子进程里装）。

**multiprocessing**：`fork`、`forkserver`（3.14 在 Linux 上的默认）、`spawn` 三种方式的 `Process`、`Pool`、`Queue`、
`JoinableQueue`、`Lock`、`Semaphore`、`Event`、`Condition`、`Pipe`、`Manager` 都能用。锁和队列建在命名信号量上，box 里的
进程不共享内存，信号量由内核保管（`patches/wali-musl-process-shared.patch`，见 `docs/architecture.md` 的“进程之间”）；
`forkserver` 经 UNIX 套接字传文件描述符（`SCM_RIGHTS`）。脚本告诉 configure `sem_getvalue` 可用，`Queue.qsize()` 才不抛
`NotImplementedError`。不能用的：`Value`、`Array`（要 ctypes，而且要共享内存），`shared_memory`（`shm_open` 得到
`ENOSYS`），`Barrier`（状态在共享内存里，各进程各有一份，`wait` 超时）。旧镜像编出的 python3 的锁跨进程不起作用，
`fork` 和 `forkserver` 的 `Pool` 会卡住：改了补丁要重建镜像，再重编 Python。

### C 扩展

解释器能 `import` 编成侧模块的 C 扩展（[dynamic-loading.md](dynamic-loading.md) 的“第 3 步”）：`<名字>.cpython-314-wasm32-linux-muslwali.so`
（或 limited API 的 `<名字>.abi3.so`），过了 `tools/prepare-wasm.mjs`，放在 `sys.path` 上（`site-packages` 或 `PYTHONPATH`）。
`sysconfig.get_platform()` 是 `linux-wasm32-wali`，pip 认的 wheel 平台只有 `linux_wasm32_wali` 和 `any`：
`cp314-cp314-linux_wasm32_wali`、`cp3x-abi3-linux_wasm32_wali` 的 wheel 能 `pip install`；`linux_x86_64`、`manylinux_*`、
`musllinux_*`、`emscripten_*`、`pyodide_*` 的 wheel pip 拒绝（`… is not a supported wheel on this platform.`）。Pyodide 的 wheel
本来也不能用（`long` 的宽度、errno、结构体都不同，见 dynamic-loading.md）。

能用的扩展：

- 照 CPython C API 写的 C 扩展：单阶段或多阶段初始化、模块状态、静态或堆类型、PyCapsule、limited API、自己起线程并经
  `PyGILState_Ensure` 回调解释器（`tests/programs/py/h5ext.c` 逐样都有）。线程、`os.fork()`、`subprocess`、`multiprocessing` 照常。
- 函数类型与 CPython 调它的指针类型不符（getter 少 closure、`METH_NOARGS` 只声明一个参数、`METH_VARARGS | METH_KEYWORDS`
  的函数少一个参数、`tp_call` 少参数）：x86 上无害，WebAssembly 里会陷入；调用跳板盖住的调用点上照常（清单见 dynamic-loading.md
  的“第 3 步”），跳板之外的（类型槽、库之间的回调）仍会陷入，只能逐包改。
- Rust 写的扩展（PyO3，经 maturin 构建；第 6 步）：编成同样的侧模块，配方见下；panic 只能 abort（扩展里 panic 时整个进程以 SIGABRT
  结束，原生是能接住的 `PanicException`）。
- 要 C++ 异常的（pybind11 写的扩展、会 throw 的 C++）在 `h5box-toolchain:d6x` 上编、编译与链接都加 `-fwasm-exceptions`（见“C++”；setuptools
  经 `CXXFLAGS`、`LDFLAGS`，meson 经 `-Dcpp_args`、`-Dcpp_link_args`：`wheels/kiwisolver.sh`、`wheels/contourpy.sh`、`wheels/matplotlib.sh`），只能用默认的
  (ii)：带 C++ 异常的侧模块过不了 `--side-asyncify`。numpy、pandas 的 wheel 仍不带异常（补丁照旧）。pybind11 3.1.0 把 C++ 的 `long` 转成
  Python int 时经 `ssize_t`，这里截成 32 位：`wheels/pybind11-long-wider-than-ssize_t.patch` 给构建时装的头文件打上（matplotlib 用；
  contourpy 的接口只用 `py::ssize_t`、`size_t`，没打）。
- 不能用或要改的：要 ctypes 的（解释器不带它；在顶层 `import ctypes` 的包连 import 都不行，pandas 是改成用到时才 import）；
  以为 `long` 与 `Py_ssize_t` 一样宽的代码（这里 `long` 64 位、`Py_ssize_t` 与指针 32 位，CPython 自己的 `sum()` 就栽过：`patches/python-sum-long-wider-than-ssize_t.patch`）；扩展的帧在栈上时
  fork（回调里的 `os.fork()`）默认得 `OSError: [Errno 38] Function not implemented`，要的包用 `--side-asyncify` 预处理。

**PyPI 上的包：一条命令出 wheel**（[dynamic-loading.md](dynamic-loading.md) 的“第 4 步”）。`tools/toolchain/wheels/` 每个包一个配方
（`regex.sh`、`markupsafe.sh`、`pyyaml.sh`、`numpy.sh`、`pandas.sh`、`pillow.sh`、`lxml.sh`，C++ 的 `kiwisolver.sh`、`contourpy.sh`、`matplotlib.sh`，
Rust 写的 `jiter.sh`、`pydantic-core.sh`、`rpds-py.sh`：版本、sdist、第三方 C 库与构建工具的地址和 sha256、预处理的方式、`build()` 怎样编、
`check()` 装好后在盒里跑什么；纯 Python 的 `python-dateutil.sh`、`six.sh`、`pydantic.sh`、`annotated-types.sh`、`typing-extensions.sh`、
`typing-inspection.sh`、`cycler.sh`、`fonttools.sh`、`packaging.sh`、`pyparsing.sh` 只钉 PyPI 上发布的 wheel 与它的 sha256，`build.sh` 给它加上
`.pyc`），入口是 `build.sh`（在有 Docker 与 Node 的机器上、仓库根、`build-python.sh` 之后）：

```sh
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh numpy out/wheels   # 工作站 16 线程：编 16 s、预处理 25 s
# out/wheels/numpy-2.5.5-cp314-cp314-linux_wasm32_wali.whl：.so 已预处理、RECORD 对得上
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh pandas out/wheels  # 要 out/wheels 里已有 numpy 的 wheel；编 27 s、连预处理 57 s
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh python-dateutil out/wheels   # 纯 Python：下载、核对，镜像里加 .pyc，check
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh six out/wheels
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh pillow out/wheels  # 六个 C 库连同 Pillow：编 10–12 s
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh lxml out/wheels    # libxml2、libxslt、zlib 连同 lxml：编 26–30 s
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh pydantic-core out/wheels     # Rust：在 Rust 镜像里编 48 s、连预处理 76 s
PYTHON_SRC=src-py tools/toolchain/wheels/build.sh matplotlib out/wheels        # C++ 与五个 C/C++ 库（meson 子项目）：编 18 s
# out/wheels/pydantic-core.crates.txt：链进扩展的 crate 与许可
```

- 两步：`c` 在工具链镜像里交叉编译（源码与构建工具的 wheel 缺了才下载，都核对 sha256；`python-cross.sh` 做目标解释器，构建工具
  离线装进去；`pip wheel` 的全部输出留在 `<输出目录>/build/<包>/pip-wheel.log`，有 wasm-ld 的 signature mismatch 即失败；再用构建机的
  Python 把模块编成 unchecked-hash 的 `.pyc` 放进 wheel，`tests/` 下的除外，`PYC=no` 不放：装进镜像后第一次 import 不用再编），`prepare`
  在宿主上（只要 Node）把每个 `.so` 过 `prepare-wasm -O`、重写 `RECORD`、校验。两步可以分开跑：
  `tools/toolchain/run.sh env PYTHON_SRC=src-py sh tools/toolchain/wheels/build.sh numpy out/wheels c`，再 `sh … numpy out/wheels prepare`。
- 环境变量：`PYC`（`no` 时 wheel 里不放 `.pyc`）、`PYTHON_SRC`（源码与构建机的 Python，同 `build-python.sh`，默认 `src`）、`PYTHON_DEV`（默认
  `out/python/python3-dev.tar.gz`）、`PYTHON_BUILD`、`JOBS`、`H5BOX_TOOLCHAIN_IMAGE`（默认 `h5box-toolchain:d6x`，Rust 的配方
  `h5box-toolchain-rust:w12`）、`H5BOX_DOCKER_ARGS`、`CARGO_NET_OFFLINE`（`true`：Rust 的配方连 crate 也不下载，全用 `$PYTHON_SRC/cargo-home`
  里的；同 `H5BOX_DOCKER_ARGS=--network none` 一起就是离线重编）。
- Rust 的配方（`toolchain=rust`，`build()` 调 `maturin_wheel`）：maturin 照构建机的样子跑，cargo 编 Rust 镜像的侧模块目标（目标定义的一份副本，
  名字是 PyO3 的构建脚本解析得了的 `wasm32-wali_side-linux-musl`），std 随之编（`panic=abort`），PyO3 与 maturin 的解释器配置是从目标的
  sysconfig 写的 `pyo3-config.txt`，平台标签是目标解释器的；crate 按 sdist 的 `Cargo.lock`（`--locked`）先取进 `$PYTHON_SRC/cargo-home`，
  构建本身不上网；链进扩展的 crate 与许可写进 `<输出目录>/<包>.crates.txt`。为什么这样、各处的证据见 dynamic-loading.md 的“第 6 步”。
- 同一份源码、同一个输出目录编两次，wheel 逐字节相同（zip 里的时间取 sdist 的 `PKG-INFO`；numpy 的 `__config__.py` 记着构建时
  解释器的路径，Rust 的包 maturin 写的 `.dist-info/sboms/` 记着构建目录，换输出目录只差这一处）。
- 加一个包：照抄最像的配方。纯 setuptools 的（regex、markupsafe）`build()` 两行；带 C 库的照 pyyaml（库以 `-fPIC -fvisibility=hidden`
  编成静态库、链进扩展，不导出）；meson-python 的照 numpy（`meson_cross` 写出 `meson-cross.ini`，`-Csetup-args=` 给 meson 的选项）；
  编译时要 numpy 的头文件的照 pandas（`$out` 里 numpy 的 wheel 做成只有 `get_include()` 的替身，放在 `PYTHONPATH` 上）；C 库是 meson 子项目
  （`subprojects/*.wrap`）的照 matplotlib（发布包列进 `sources`，核对与 wrap 的 `source_hash` 相同后解进 `subprojects/packagecache/`，
  `--wrap-mode=nodownload`；构建机的 Python 没有 lzma，`.tar.xz` 由配方解开；meson 1.12 编子项目只用全局的 `c_args`，`-Dsub:c_args` 不起作用）；PyO3、maturin
  的照 jiter（`toolchain=rust`，`sources` 里带 maturin 的 wheel，`build()` 两行）；纯 Python 的照 six（`wheel=`）。要改上游源码就做成钉在
  版本上的补丁（`patch --fuzz=0`，上游一变当场失败）。
- 用 CMake 编的 C 库照 pillow、lxml：`cmake_lib <源码目录> [选项]` 编成静态、位置无关、`-fvisibility=hidden` 的库装进
  `$work/deps`（`$LIB_CFLAGS` 另加编译选项），CMake 与 pkg-config 只在那里找依赖（镜像自带 CMake，不必钉 cmake 的 wheel）；
  `linked_in <正则>` 在 wheel 出来后核对没有扩展导入或导出这些库的名字（漏链的函数 wasm-ld 悄悄做成导入，解释器自己链着
  zlib 等，会顶上）。头文件里自带 `visibility("default")` 的库（FreeType 的 `FT_EXPORT`、libwebp 的 `WEBP_EXTERN`）
  `-fvisibility=hidden` 盖不住，见 pillow.sh 的做法。给 setuptools 的编译选项放 `CPPFLAGS`：它们接在解释器的 CFLAGS（`-O3`、
  `-DNDEBUG`）后面，环境里的 `CFLAGS` 会整个顶掉那些（`pip_wheel` 拒绝它）。
- 库里有 setjmp/longjmp 的（libjpeg、libpng 的错误处理）照 pillow：库与扩展都以 `-mexception-handling -mllvm -wasm-enable-sjlj
  -mllvm -wasm-use-legacy-eh` 编，运行时 `ffmpeg/sjlj.c` 编成 `libsjlj.a` 链上，走默认的 (ii)、不过 Asyncify，只能在本库内跳
  （[dynamic-loading.md](dynamic-loading.md) 的“两条路”）。
- `check()` 要包本身与它的依赖之外的包（pillow 的 numpy）时，配方写 `check_needs`，测试连同它们一起装。

`tools/wheels.mjs`（只要 Node）：

```sh
node tools/wheels.mjs check out/wheels/*.whl          # 发布前：每个能不能被盒里的 pip 装、扩展能不能被装上
node tools/wheels.mjs repack in.whl out.whl [--side-asyncify]   # 每个 .so 过 prepare-wasm，重写 RECORD，别的条目原样
node tools/wheels.mjs index site out/wheels/*.whl [--url <放 wheel 的地址>]   # PEP 503 的静态 simple/ 索引
```

`check` 查：名字与 `WHEEL` 里的标签一致、其中有盒里 pip 认的（上面那些；`py2.py3-none-any` 这样的标签组有一个认得就装）、`RECORD` 列了每个文件且 sha256 与大小都对、每个 `.pyc` 是 3.14 的 unchecked-hash、在 `__pycache__` 里且旁边有 `.py`、每个 `.so` 是过了
`prepare-wasm` 的侧模块（带信号检查）、没有为别的解释器编的 `.so`、平台 wheel 至少有一个扩展（PyYAML 编不出扩展时会悄悄退回
纯 Python）。没预处理的扩展 pip 照装，`import` 时得 `ImportError: …/_regex.cpython-314-wasm32-linux-muslwali.so: not prepared for
h5box (tools/prepare-wasm.mjs)`，进程不陷入；`RECORD` 对不上的 wheel pip 26.2.2 也照装（它不核对本地 wheel 的 `RECORD`）：所以发布
与打镜像前都过 `check`（`mkrootfs --wheels` 自己就查）。

**放进盒里**：嵌入方按清单把包装进镜像（[images.md](images.md) 的“Python 包”：`node tools/mkrootfs.mjs box.h5img --apps <程序包>
--wheels numpy,pyyaml`，从程序包的 `wheels/` 取，像 pip 那样装进 `site-packages`，盒里 `pip list` 看得见、`pip uninstall` 卸得掉）；
也可以在盒里 `pip install --no-index <wheel>`、`--no-index --find-links <目录>`，或 `--index-url` 指向 `wheels.mjs index` 出的索引。
镜像的 `/etc/pip.conf` 不带索引地址。

**自己的扩展**：一个 setuptools 项目（`setup.py` 里 `Extension("名字", ["名字.c"])`）在镜像里这样编（`tests/programs/py/build.sh`
就是这样编夹具的），再在宿主上预处理：

```sh
tools/toolchain/run.sh sh -c '
  set -e
  tools/toolchain/python-cross.sh out/cross out/python/python3-dev.tar.gz src/python-3.14.10-build/bin/python3.14
  out/cross/bin/python3 -m pip install setuptools==84.2.1      # 或先下好 wheel、核对 sha256，--no-index --find-links
  out/cross/bin/python3 -m pip wheel --no-build-isolation --no-deps -w out/wheels <项目目录或 sdist>'
node tools/wheels.mjs repack out/wheels/<名字>-1.0-cp314-cp314-linux_wasm32_wali.whl out/<同名>.whl   # 预处理、重写 RECORD
```

box 里没有编译器：`pip install` 只有 sdist 的 C 扩展包会失败，离线时在装构建依赖那一步（`Failed to build … when
installing build dependencies`），能下到 setuptools 时在编译那一步（`error: [Errno 2] No such file or directory: 'wali-cc'`）。

在 box 里验证过的（`tests/integration/python.test.ts`，Node；Chromium 跑其中大部分）：`-c`、脚本、stdin、退出码、标准库
（json、re、hashlib、zlib、struct、datetime、decimal、unicodedata、大整数、浮点，与原生输出逐字相同）、文件操作、sqlite3
与 FTS5、traceback（引用标准库源码）、subprocess（BusyBox 程序、管道、超时、`os.system`、fork）、`os.waitid`、线程与
ThreadPoolExecutor、multiprocessing（`fork` 与 `forkserver` 的 `Pool`、`Queue`、`Lock`、`Event`、管道、`socket.send_fds`）、asyncio（子进程、UNIX 套接字上的流、信号）、signal（alarm、itimer、`time.sleep()` 与 `input()` 里的
KeyboardInterrupt）、套接字（socketpair、UNIX、UDP、select/poll/epoll）、venv；终端上的 REPL（提示符、多行、历史、行编辑、
`^C`、`^D`）；`python3 -m http.server` 经 Portal 访问；urllib、http.client、ssl、asyncio 对盒内和盒外（直连与 Wisp 两种
后端）的 HTTP/HTTPS 服务器，含证书校验失败的情形；pip 从 HTTPS 索引装 wheel、导入、卸载；大于 2^31 的整数求和。C 扩展在
`tests/integration/python-ext.test.ts`（Chromium、Firefox 跑其中的跳板、线程与 fork）：跳板的每个调用点、线程、fork、subprocess、
multiprocessing、坏文件与别的 ABI 的扩展得 `ImportError`、库数与内存上限、pip 的平台标签。PyPI 上的包在 `tests/integration/wheels.test.ts`
（各自的 `check()`；装进镜像、经索引、`--find-links`；上限下装 numpy；pandas 一个进程的库数，四个包一起的库数，matplotlib 与 pandas、Pillow、lxml 一起的库数）与浏览器步骤 `46-wheels.mjs`。

## sqlite3

```sh
tools/toolchain/run.sh tools/toolchain/build-sqlite3.sh out/sqlite3   # 约 12 秒
node tools/prepare-wasm.mjs out/sqlite3/sqlite3.wasm demo/apps/sqlite3.wasm -O   # 约 45 秒
```

| 部件 | 版本 | 来源 |
| --- | --- | --- |
| SQLite | 3.54.1 | 与 Python、Node 原生库同一个 autoconf 包（`shell.c` 与 amalgamation），sha256 `926ef8d3…87f4f6d64e` |
| linenoise | `a473823`（github.com/antirez/linenoise；BSD-2-Clause） | 该提交的 `linenoise.c`、`linenoise.h`、`LICENSE` 三个文件，各自校验 sha256 |

原来的 `sqlite3.wasm` 是 WALI 项目预编译的（SQLite 3.45.0，`fetch-wali-apps.mjs` 取来），不是这条工具链编的。现在自己编：与
Python、`node:sqlite` 同一个 SQLite、同一个默认 VFS（`sqlite-noshm.c`：没有共享内存，WAL 只在独占锁下，见
`docs/node-sqlite.md` 的“WAL”），`fetch-wali-apps.mjs` 不再取它。编译选项是发行版常开的那组（Debian 的：FTS3/FTS4/FTS5、
RTREE、`SECURE_DELETE`、列元数据、`dbstat`、`UPDATE/DELETE … LIMIT`、`soundex()`、`LIKE` 不匹配 blob、URI 文件名、SESSION
与 PREUPDATE_HOOK、`sqlite_stmt`），加 GEOPOLY、数学函数、`percentile()`，以及命令行自己用的 `sqlite_dbpage`、`bytecode()`、
`EXPLAIN` 注释、`.expert` 要的未知函数、`sqlite_offset()`；box 的：单线程、不能加载扩展（`.load`）、没有内存映射 I/O
（`SQLITE_MAX_MMAP_SIZE=0`：映射是进程自己的副本，自己的写入到不了它）。没编进来：zlib（`.archive`、`zipfile()`、sqlar）、Tcl。

**行编辑**：linenoise，一个只要 termios 的 C 文件：上下键翻历史（`~/.sqlite_history`）、行内编辑、Tab 补全表名与列名；没有
`^R` 搜索（GNU readline 是 GPL，还要 curses）。终端上 3.54 的默认输出是带框的表格（`.mode`），提示符带库名与颜色。

产物 2,248,768 字节，预处理（`.system`、`.shell` 要 fork，所以带 Asyncify）后 3,555,670 字节（gzip -9 1,207,969；WALI 那个
2,028,065、gzip 747,759），sha256 `ae5500d2…8c297d5e8168`；与 Python 同一个镜像 `h5box-toolchain:w5`，两次构建逐字节相同（在 `h5box-toolchain:sc3` 上重编后不再导入 `wali.SYS_fork`、不过 Asyncify：链接 2,259,481、预处理后 2,167,629 字节、gzip -9 818,139，预处理约 0.9 秒，见 [第三方清单](third-party-programs.md)“候选包 `apps-sc3a-spawn.tgz`”）。
WALI 那个在一个参数里有几条 SELECT 时只打印第一个结果集（`sqlite3 x.db 'SELECT 1; SELECT 2'` 只有 `1`），新编的没有这个问题。
验证：`tests/compat` 里用到 sqlite3 的命令与参考机一致；`bigfile` 的 SQLite 用例（回滚日志与独占锁下的 WAL）；`node:sqlite`、
Python 与它三方同写一个库（`sqlite-cases.ts`）；Chromium 的“real program: SQLite”步骤；终端上的历史与补全。

## FFmpeg

```sh
tools/toolchain/run.sh tools/toolchain/build-ffmpeg.sh out/ffmpeg                # 默认（LGPL）版，9 核约 1 分钟
tools/toolchain/run.sh env FFMPEG_GPL=1 tools/toolchain/build-ffmpeg.sh          # GPL 版，到 out/ffmpeg-gpl，约 2 分钟
node tools/prepare-wasm.mjs out/ffmpeg/ffmpeg.wasm demo/apps/ffmpeg.wasm         # 不 fork、不用 h5box 的 setjmp：只加信号检查，约 12 秒
```

产物是**一个**程序：`ffmpeg.wasm` 以 `ffprobe` 的名字启动时就是 ffprobe（`tools/toolchain/ffmpeg/multicall.c`、`multicall.mk`，
同 BusyBox）。两个程序各自链进 FFmpeg 的全部库，分开是 26.3 MB 加 26.1 MB，合起来 26.4 MB。镜像里 `/usr/bin/ffmpeg`，
`/usr/bin/ffprobe` 是指向它的链接（mkrootfs 建）。没有 ffplay（要 SDL 和显示）。做法不改 FFmpeg 源码：FFmpeg 自己的构建完成
后，`multicall.mk` 把定义或用到 `main`、`program_name`、`program_birth_year`、`show_help_default` 的三个文件以各自的前缀
重编一次，其余目标文件两个工具共用，`multicall.c` 按 `argv[0]` 分派。

| 部件 | 版本 | 许可 | 默认版 | GPL 版 | 来源 |
| --- | --- | --- | --- | --- | --- |
| FFmpeg | 9.0.2（2026-09-18，最新稳定版） | 默认版 LGPL-2.1-or-later；GPL 版 GPL-2.0-or-later | ✓ | ✓ | ffmpeg.org 发布包 |
| openh264 | 2.7.0 | BSD-2-Clause | ✓ | ✓ | GitHub 的 tag 源码包 |
| libvpx | 1.17.0 | BSD-3-Clause（另有 PATENTS） | ✓ | ✓ | GitHub 的 tag 源码包 |
| Opus | 1.6.1 | BSD-3-Clause | ✓ | ✓ | downloads.xiph.org |
| libogg / libvorbis | 1.3.6 / 1.3.7 | BSD-3-Clause | ✓ | ✓ | downloads.xiph.org |
| LAME | 4.0（2026-07） | LGPL-2.0-or-later | ✓ | ✓ | SourceForge |
| libwebp（含 libwebpmux、libsharpyuv） | 1.6.0 | BSD-3-Clause（另有 PATENTS） | ✓ | ✓ | downloads.webmproject.org |
| dav1d | 1.5.4 | BSD-2-Clause | ✓ | ✓ | downloads.videolan.org |
| zlib | 1.4（同 `build-curl.sh`） | Zlib | ✓ | ✓ | GitHub 发布包 |
| x264 | stable 分支 `b35605ac`（2025-06；x264 不发版） | GPL-2.0-or-later | | ✓ | code.videolan.org 的提交快照 |
| x265 | 4.2 | GPL-2.0-or-later | | ✓ | download.videolan.org |
| libc++、libc++abi | LLVM 23.1.4 | Apache-2.0 WITH LLVM-exception | ✓ | ✓ | 工具链镜像（openh264、x265 是 C++） |
| wali-musl | `243ec00` | MIT | ✓ | ✓ | 工具链镜像 |

每个包的 sha256 写在脚本开头，`<名字>_VERSION`、`<名字>_SHA256` 可换（x264 是 `X264_COMMIT`）。configure 印出的许可：默认版
“LGPL version 2.1 or later”，GPL 版“GPL version 2 or later”。没开 `--enable-version3`（没有哪个库要求它）和 `--enable-nonfree`。
openh264 的代码许可是 BSD；H.264 的专利许可是另一回事，openh264.org 写明 Cisco 承担专利许可费的只是 Cisco 自己发布的二进制，
这里是从源码编的。`out/ffmpeg/ffmpeg.config` 记下版本、configure 印出的许可与外部库、configure 参数。

**两个版本里有什么**：FFmpeg 自己解码 H.264、HEVC、VP8、VP9、MPEG-4、MPEG-2、AAC、MP3、Opus、Vorbis、FLAC 等几乎所有常见格式，
编码 MPEG-4、MJPEG、AAC、FLAC、FFV1、PNG、GIF 等；外部库补的主要是编码：H.264（默认版 openh264，只有 Constrained Baseline，
GPL 版另有 x264 的 High/High 10）、VP8/VP9（libvpx，不编它的解码器）、Opus、MP3、Vorbis、WebP（静态与动图），以及 dav1d
的 AV1 解码（FFmpeg 自己的 AV1 解码器要硬件加速）；GPL 版另有 HEVC 编码（x265，8 位）。两个版本都带浏览器编解码器的
`*_webcodecs`（见下面 `ffmpeg-webcodecs.patch`），浏览器有什么就能用什么，AV1 编码也由它补上。没有的：软件的 AV1 编码（见下）、
`https://` 输入（见下）、lavfi 与 `oss` 输出以外的输入输出设备（box 里没有摄像头，声音只能放：`-f oss /dev/dsp`，见下文“声音”）。

**AV1 编码**：试编了 libaom 3.15.3（BSD-2-Clause，另有 AOM 的专利许可）的编码器：静态库 3.8 MB（只要实时模式）到 6.2 MB
（全部模式），9 核 15 秒左右编完；它也在出错时 longjmp，用 libvpx 的办法即可。没有加进默认版：程序会再大 10% 以上，而 AV1
编码在没有 wasm 汇编的 C 代码上即使用实时档也慢（VP9 实时档的速度见 `docs/architecture.md` 的速度表），浏览器的 WebCodecs
那条路（Chromium 自带 AV1 编码）更合适。SVT-AV1 的快路径是 x86 汇编、rav1e 是 Rust，没有试。没有 AV1 编码器，集成测试就
合成不出 AV1 输入，dav1d 的证据来自 fate-suite 的样本（见 architecture.md）。

**https://**：要链一个 TLS 库。FFmpeg 9.0.2 的 configure 把 Mbed TLS 列在要 `--enable-version3`（LGPLv3/GPLv3）的库里，
OpenSSL（≥ 3.0）不在任何受限的清单里（以 configure 的 `EXTERNAL_LIBRARY_*_LIST` 为准），GnuTLS 是 LGPL。三者都没编进来：
默认版的许可由用户定，加 TLS 库的取舍留给用户（OpenSSL 的编法 `build-python.sh` 里有）。现在的用法是
`curl -sL https://… | ffmpeg -i - …`（容器格式要能从管道读，MP4 要 moov 在前）；`http://` 直接可用，含 Range 定位。

**怎样编的**：

- 默认 `-msimd128`（FFmpeg 自带的 wasm SIMD 例程目前只有 HEVC 的 IDCT 和 SAO，其余是编译器的自动向量化），不用
  relaxed-simd（Firefox 146 起才有，Safari 要 27.3，还是测试版）；`FFMPEG_SIMD=0` 编不带 SIMD 的对照版。线程用 pthreads。
- C++ 的 openh264、x265 用镜像里的 `wali-c++`（见“C++”）；dav1d 用 meson（交叉文件由脚本写出）；x265 用 CMake；其余是
  autoconf 或自己的 configure/Makefile，都静态、不带汇编（没有 wasm 的）。
- libvpx 每帧 `setjmp()`、出错时 `longjmp()`。它用 WebAssembly 的异常编译，`ffmpeg/sjlj.c` 是这套做法的运行时，见“坑”；
  所以 ffmpeg 不导入 `wali.setjmp`，不必过 Asyncify（否则大半个程序都要插桩，慢 30–60%）。
- `ffmpeg/startup.c` 链进程序：线程默认栈 1 MiB（musl 是 128 KiB，wasm 没有保护页，溢出会悄悄改坏别的内存）。它原来还在启动时
  把内存一次增长 256 MiB（`FFMPEG_RESERVE_MIB`），躲开引擎的一个缺口；内核修好之后第九波去掉了，WebKit 里改由内核在进程起第一个
  线程时让内存在映射末尾之后留 256 MiB（`docs/architecture.md` 的“FFmpeg”与缺口 2）。
- `patches/ffmpeg-*.patch` 按文件名顺序打到 FFmpeg 上（`-p1`，可以加新文件），`FFMPEG_CONFIGURE_ARGS` 追加 configure 参数。
  现在两个：`ffmpeg-configure-pthread-cancel.patch`（见“坑”）与 `ffmpeg-webcodecs.patch`。
- `ffmpeg-webcodecs.patch`：浏览器 WebCodecs 的编解码器（`h264`、`hevc`、`vp8`、`vp9`、`av1` 的 `*_webcodecs` 解码器与
  编码器，`aac`、`opus` 的解码器与编码器，`mp3`、`flac`、`vorbis` 的解码器），经内核的 `/dev/webcodecs`。新文件
  `libavcodec/webcodecs.{h,c}`（打开会话、错误、codec 字符串、格式对照）、`webcodecsdec.c`、`webcodecsenc.c`，改
  `configure`（外部库 `webcodecs`，`--enable-webcodecs`，要 `h5box-webcodecs.h`）、`allcodecs.c`、`Makefile`。两个版本都开
  （脚本把 `userland/include` 加进头文件路径），它们不是默认的编解码器，要按名字选（`-c:v vp9_webcodecs`）；设计见
  `docs/architecture.md` 的“FFmpeg”。补丁在 FFmpeg 的许可之下（LGPL-2.1-or-later），不改变两个版本的许可。
- 同样的源码两次构建逐字节相同，前提是源码目录同名：FFmpeg 把 configure 的命令行（连同 `--prefix` 里的路径）记在程序里，在
  `ffsrc` 下编出的大小相同、校验和不同。发布的两个版本都在 `FFMPEG_SRC=src-ff` 下、用镜像 `h5box-toolchain:w7-ffmpeg` 编（去掉
  预增长那次，按原样重编的一份与此前线上的 sha256 相同）。构建树里的 `ffmpeg`、`ffprobe` 被 llvm-strip 去掉了
  `target_features`，Binaryen 在 prepare-wasm 里断言失败（`has || !hasBulkMemory()`），给 FATE 预处理要拿没剥离的
  `ffmpeg_g`、`ffprobe_g`。

**体积**（字节；gzip 是 `-9`，镜像里按 256 KiB 分块的 deflate 与之相近）：

| | 链接产物 | 预处理后 | gzip（预处理后） |
| --- | --- | --- | --- |
| 默认版 | 26,382,752 | 26,943,035 | 9,225,609 |
| GPL 版 | 30,143,691 | 30,733,166 | 10,282,595 |

预处理（只加信号检查，默认版 51,857 个循环）多 2.1%，约 12 秒。`*_webcodecs` 编解码器让程序大了约 24 KB。能砍的见 `docs/architecture.md` 的“FFmpeg”。

**FFmpeg 自己的测试（FATE）**：`tools/toolchain/ffmpeg/fate.mjs` 是 FATE 的 target-exec，每个被测程序在一个新 box 里跑（用法写在
文件开头；要 make、工具链和 Node，工作站上把镜像里的 make 与 h5box-node 的 node 放进同一个容器）。结果见 `docs/architecture.md`。

**测原生的对照**：`tools/toolchain/ffmpeg/build-native.sh` 用同样的版本和源码编原生 FFmpeg（带汇编与不带汇编），
`tests/e2e/ffmpeg-bench.mjs` 在原生、Node 宿主和浏览器里跑同样的命令。

## Wayland 客户端栈：libwayland、libxkbcommon、SDL3

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g2 tools/toolchain/run.sh tools/toolchain/build-wayland.sh out/wayland   # 16 个线程约 20 秒
for p in wl-client sdl3-demo; do node tools/prepare-wasm.mjs out/wayland/$p.wasm demo/apps/$p.wasm -O; done
```

给显示（[display.md](display.md)）用的客户端库，静态，装在 `$WAYLAND_SRC/wayland-root` 的 `/usr` 下（pkg-config 用
`PKG_CONFIG_SYSROOT_DIR` 找它们；路径按盒里的 `/usr` 编进库里，例如光标主题的目录），再编两个程序：`wl-client.wasm`
（`tools/toolchain/wayland/wl-client.c`，只用 libwayland-client 的测试客户端）与 `sdl3-demo.wasm`（`wayland/sdl3-demo.c`，SDL3 的软件渲染
示例）。两个程序都不 fork、不用 setjmp，预处理只加信号检查。要 g2 镜像（bison 与 expat 的头文件，见上）。

| 部件 | 版本 | 许可 | 来源 |
| --- | --- | --- | --- |
| Wayland（libwayland-client、-cursor、-egl，另有不用的 -server；wayland-scanner 编给构建机） | 1.24.0 | MIT | gitlab.freedesktop.org 的发布包，sha256 `82892487…1a5d0536` |
| wayland-protocols（只取 `xdg-shell.xml` 与 `text-input-unstable-v3.xml`，给 wl-client 生成代码） | 1.45 | MIT（`text-input-unstable-v3.xml` 是它自己的 HPND-sell-variant 式声明） | 同上，sha256 `4d2b2a9e…7cd41ef0`（与合成器手写接口表依据的是同一版） |
| libxkbcommon（不带 X11、注册表、工具） | 1.13.2 | MIT AND MIT-open-group AND HPND AND HPND-sell-variant AND DEC 的许可（`LICENSE` 的软件部分） | GitHub 的 tag 源码包（1.8 起不再有 xkbcommon.org 的发布包），sha256 `acc4d5f7…73385528` |
| SDL3（Wayland 视频驱动、软件渲染器，别的子系统都关） | 3.4.20 | Zlib | GitHub 的发布包，sha256 `f3bb06f5…3ef8581f` |
| Meson（构建工具，不进产物） | 1.12.1 | Apache-2.0 | GitHub 的发布包，sha256 `ab0a6ca0…07dba743`；libxkbcommon 1.13 要 Meson ≥ 1.4，镜像里的是 1.3.2 |

每个包的 sha256 写在脚本开头，`WAYLAND_VERSION`、`WAYLAND_PROTOCOLS_VERSION`、`XKBCOMMON_VERSION`、`SDL3_VERSION`、`MESON_VERSION` 与
对应的 `*_SHA256` 可换。`out/wayland/versions.txt` 记下各部件的版本、许可、来源、sha256 与各个库和程序的字节数。

**怎样编的**：

- **wayland-scanner** 先用构建机的 gcc 编（Meson 的本机构建，只要 expat），再编库时由交叉构建经 `build.pkg_config_path` 找到它；
  SDL 的 CMake 在 `PATH` 上找它，给 SDL 自带的协议生成代码。
- **libwayland 不用 libffi**（`patches/wayland-no-ffi.patch`）：libwayland 经 libffi 调监听函数与实现，这个目标上没有 libffi 的移植。
  Wayland 消息的参数都是 32 位整数或指针，wasm32 上都是一个 i32，所以 n 个参数的监听函数就当 n + 2 个字（数据与目标对象在前）的
  函数调，按参数个数（最多 `WL_CLOSURE_MAX_ARGS` 即 20）分支；静态断言把它限定在 32 位指针上。与 libffi 一样，监听函数必须按消息的
  参数声明：WebAssembly 的间接调用核对确切的类型，参数个数不对会陷入（“function signature mismatch”），x86 上却能糊过去。Meson 里的
  `dependency('libffi')` 改成空。
- **libxkbcommon** 只编库（`libxkbcommon.a`；它的测试默认要编，用不着），默认的 XKB 数据目录与 locale 目录是盒里的
  `/usr/share/X11/xkb`、`/usr/share/X11/locale`（盒里现在没有：键表都由合成器给，按名字编键表的 `xkb_keymap_new_from_names` 会失败，
  组合键表找不到时它在 stderr 报一行 “couldn't find a Compose file”，没有死键组合）。
- **SDL3** 用 CMake（Ninja），`SDL_WAYLAND_SHARED` 关（直接链接，不 dlopen），音频只开 OSS（见下文“声音”），关掉 GPU、OpenGL/ES、Vulkan、摄像头、手柄、触感、
  HIDAPI、传感器、电源、对话框、托盘、X11、KMSDRM、offscreen、libdecor、D-Bus、IBus、udev、io_uring 与别的声音后端。三个补丁：
  `sdl3-wayland-framebuffer.patch`：SDL 的 Wayland 驱动没有窗口帧缓冲，没有 GL/Vulkan 时软件渲染器与 `SDL_GetWindowSurface` 都报
  “Window framebuffer support not available”；补的帧缓冲在两块 XRGB8888 的 `wl_shm` 缓冲里：SDL 画在自己的内存里，每次更新拷进合成器
  已经放回的那一块、以更新的矩形为损伤区附上并提交（两块都在合成器手里时等一个往返）。`sdl3-wayland-no-egl.patch`：只在开 OpenGL（ES）时
  才向 pkg-config 要 `egl`（SDL 自带 EGL 的头文件，库用不着）。`sdl3-no-dynapi.patch`：关掉 SDL 的动态 API（同 Emscripten）：它让每个静态
  的 SDL 都带上整套 API 的跳转表，链接器只好留下每个函数，示例因此 2,244,782 字节；关掉后 1,513,938。
- 编程序：`wl-client` 链 `pkg-config wayland-client`，加上由 `xdg-shell.xml` 生成的客户端代码；`sdl3-demo` 链
  `pkg-config --static sdl3`（libwayland-client、-cursor、-egl、libxkbcommon 跟着来）。`sdl3-demo` 仍导入 `fork`、`execve`、`dlopen`：SDL 的
  Wayland 驱动经 zenity 弹消息框（`SDL_CreateProcess`，盒里没有 zenity，弹不出就失败），还留着 `SDL_LoadObject`；所以 prepare-wasm 给它过
  Asyncify。`wl-client` 不 fork，只加信号检查。
- 同样的源码两次构建逐字节相同（`wl-client.wasm` 在两次构建之间逐字节相同；sha256 见下）。

**体积**（字节；gzip 是 `-9`；Debian 上原生的共享库 libwayland-client 94 KB、libxkbcommon 317 KB，见 [gui.md](gui.md)）：

| | 链接产物 | 预处理后 | gzip（预处理后） | 预处理 |
| --- | --: | --: | --: | --- |
| `wl-client.wasm` | 115,448 | 107,331 | 43,379 | 只加信号检查（251 个循环），0.2 秒 |
| `sdl3-demo.wasm` | 1,513,957 | 1,842,887 | 545,186 | Asyncify（因为 `fork`）与信号检查（2,768 个循环），38 秒 |

静态库：`libwayland-client.a` 72,078，`libwayland-cursor.a` 26,230，`libwayland-egl.a` 1,104，`libxkbcommon.a` 488,830，`libSDL3.a` 2,110,828
（不用的 `libwayland-server.a` 94,394）。预处理后的 sha256：`wl-client.wasm` `4cb371c0…`，`sdl3-demo.wasm` `07aacc69…`（全文在
`apps-g4.tgz` 的清单里；第 3 步之二之前的那一版 `d2c5160f…`、`e1dbd1ad…` 在 `apps-g2.tgz` 里）。16 个线程编完整个脚本 18–19 秒（下载的包已在时）。

一期收尾给 `sdl3-demo` 加了菜单、工具提示与 `--hidpi`（[display.md](display.md)“真实的客户端”），在镜像 `h5box-toolchain:g5` 上用同一个
脚本重编（库没变）：链接产物 1,519,687 字节（sha256 `01de2474…a5271a`），预处理后 1,854,547（gzip 549,374，sha256 `ab880a89…13e48`；
Asyncify 与 2,778 个循环的信号检查，本机 38 秒），进 `apps-g6.tgz`。`wl-client.wasm` 没改，程序包里仍是 `apps-g4.tgz` 的那一份。

浏览器能力第二批给 `wl-client` 加了 `--text-input`（[display.md](display.md)“输入法”）：脚本多生成 `text-input-unstable-v3.xml` 的客户端代码、
链进 wl-client（SDL3 的部分不变）。在 `h5box-toolchain:g5` 上重编：链接产物 120,709 字节，预处理后 111,722（gzip 45,344，sha256
`bc0e05c439262841a7e74ea04c17d1be2b1569d3008f1cdb0ec6ffdb911da9e5`；256 个循环的信号检查），进 `apps-g10.tgz`；同一次编出的 `sdl3-demo.wasm`
与 apps-g6 的链接产物逐字节相同（`01de2474…a5271a`），没换（那一次用的脚本还没有下一节给 SDL3 加的声音开关；合起来的程序包里的
`sdl3-demo.wasm` 是下一节重编的那一份）。

### 声音（OSS）

盒里的程序经 `/dev/dsp` 出声（[audio.md](audio.md)）。sysroot 里有 `sys/soundcard.h`（musl 的，经 `bits/soundcard.h` 引 Linux UAPI 的
`linux/soundcard.h`），所以不必改镜像，构建开关即可，三处都在构建后核对，没开成就失败：

- SDL3（`build-wayland.sh`，`build-gles.sh` 的那一份同样）：`-DSDL_AUDIO=ON -DSDL_OSS=ON`（Linux 上 OSS 默认关），核对
  `SDL_build_config.h` 的 `SDL_AUDIO_DRIVER_OSS`。SDL 的 `dsp` 驱动之外只有它默认带的 `disk`、`dummy`（要点名才用），所以不设
  `SDL_AUDIODRIVER` 就是 OSS。`sdl3-demo --beep` 是会出声的示例。
- FFmpeg（`build-ffmpeg.sh`）：`--enable-outdev=oss`，核对 `config_components.h` 的 `CONFIG_OSS_OUTDEV`（FFmpeg 9 的组件开关在这个文件，
  不在 `config.h`）。

为声音在镜像 `h5box-toolchain:g5` 上重编了链 SDL3 的三个程序与默认（LGPL）版 FFmpeg（`FFMPEG_SRC=src-ff`，同发布的做法；以前在
`w7-ffmpeg` 上编，换到 g5 是照“libc 的修正随下次重编带上”的决定，带上 w10 起的 libc 修正），进程序包 `apps-au1.tgz`。脚本是 de5af0a 的，
源码包都由脚本按钉住的版本与 sha256 取、核对，一次 `tools/toolchain/run.sh`（`H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g5`）里依次跑：

| 程序 | 命令（在前一行之后） | 源码 | 声音的开关 |
| --- | --- | --- | --- |
| `sdl3-demo.wasm` | `build-wayland.sh out/wayland` | SDL3 3.4.20、Wayland 1.24.0、wayland-protocols 1.45、libxkbcommon 1.13.2；程序 `tools/toolchain/wayland/sdl3-demo.c` | SDL：`-DSDL_AUDIO=ON -DSDL_OSS=ON` |
| `sdl3-gl-demo.wasm` | `build-gles.sh out/gles` | 同一份 SDL3 另编一次（带 GL），加脚本里的 libEGL、libGLESv2 | 同上 |
| `imgui-demo.wasm` | `build-imgui.sh out/imgui` | Dear ImGui 1.93.0，链上一行的 SDL3 | 同上 |
| `ffmpeg.wasm` | `FFMPEG_SRC=src-ff build-ffmpeg.sh out/ffmpeg` | FFmpeg 9.0.2，zlib 1.4、libogg 1.3.6、libvorbis 1.3.7、Opus 1.6.1、LAME 4.0、libwebp 1.6.0、dav1d 1.5.4、openh264 2.7.0、libvpx 1.17.0 | `--enable-outdev=oss`（默认 LGPL 版） |

之后照各自一节的命令预处理（`node tools/prepare-wasm.mjs`，三个 SDL 程序带 `-O`、为 fork 做 Asyncify，FFmpeg 只加信号检查）：

| | 链接产物 | 预处理后 | gzip（预处理后） | 预处理 | 以前（预处理后） |
| --- | --: | --: | --: | --- | --: |
| `sdl3-demo.wasm` | 1,594,419 | 1,958,736 | 581,377 | Asyncify 与 2,968 个循环，本机 42 秒 | 1,854,547 |
| `sdl3-gl-demo.wasm` | 1,839,951 | 2,258,388 | 656,564 | Asyncify 与 3,142 个循环，46 秒 | 2,215,599 |
| `imgui-demo.wasm` | 2,737,548 | 3,591,025 | 1,161,178 | Asyncify 与 3,794 个循环，89 秒 | 3,548,628 |
| `ffmpeg.wasm` | 26,393,128 | 26,953,144 | 9,229,907 | 51,863 个循环，16 秒 | 26,943,385 |

SDL 的音频子系统（混音、格式转换、`dsp` 驱动）让三个程序各大 42–104 KB（sdl3-demo 还多了 `--beep` 的代码）；FFmpeg 大 10 KB（oss 输出
与 g5 的 libc）。GPL 版 FFmpeg 没有重编。

浏览器能力第四批给 `sdl3-demo` 加了拖放的打印、Ctrl+V 读 PNG 与 F3（[display.md](display.md)“拖放”“常亮”），在 `h5box-toolchain:g5` 上用同一个
`build-wayland.sh` 重编（库与开关不变）：链接产物 1,595,828 字节，预处理后 1,961,306（gzip `-9` 581,773，sha256 `3a1eaf31…1304b874`；Asyncify 与
2,971 个循环的信号检查，本机 43 秒），进 `apps-g11.tgz`。同一次构建把改之前的 `sdl3-demo.c` 链上这次编的库、同样预处理，与 `apps-g10b.tgz` 里的
那份逐字节相同（`29122223…3f64a33`），所以库就是原来的（那份源码以 `sdl3-demo.orig.c` 的名字编，链接产物 1,594,424 字节，比上表的 1,594,419
多 5 字节，与文件名多出的 `.orig` 一样长，推断是名字进了产物；预处理之后相同）。工作站上 gitlab.freedesktop.org 连不上（下载停在头 8 KiB），Wayland 与 wayland-protocols
的源码包是从别处取来放进 `$WAYLAND_SRC` 的，脚本照样按钉住的 sha256 核对（`fetch` 遇到已有的文件不再下载）。

## foot：终端与它的库

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g5 tools/toolchain/run.sh sh -c \
  'tools/toolchain/build-wayland.sh out/wayland && tools/toolchain/build-foot.sh out/foot'   # 16 个线程约 20 + 24 秒
node tools/prepare-wasm.mjs out/foot/foot.wasm demo/apps/foot.wasm -O   # Asyncify（因为 fork）与信号检查，本机 4 核约 82 秒
node tools/toolchain/foot-data.mjs out/foot demo/apps                    # foot-data.tar.gz；要程序包里有 matplotlib 的 wheel
```

显示（[display.md](display.md)“foot”）的终端。`build-foot.sh` 要在同一个 `$WAYLAND_SRC` 里先跑过 `build-wayland.sh`：foot 链它的
libwayland-client、-cursor 与 libxkbcommon，构建时用它的 wayland-scanner 与 Meson；它把那个 `wayland-root` 复制成 `foot-root`，别的库装进去，
pkg-config 只在那里找（同 build-wayland.sh 的做法）。全部静态；foot 打一个 h5box 的补丁（下面“怎样编的”），别的都不打。

| 部件 | 版本 | 许可 | 来源（sha256） |
| --- | --- | --- | --- |
| foot | 1.28.0（2026-09-02，最新稳定版） | MIT | codeberg.org/dnkl/foot 的发布包（发布页上带 `.sig` 的那份，不是自动生成的归档；签名没核对），`ee73c292…6cf110710` |
| fcft（foot 的 Meson 子项目） | 3.3.3 | MIT | codeberg.org/dnkl/fcft 的发布包，`bb298772…3816563c` |
| tllist（子项目） | 1.1.0 | MIT | codeberg.org/dnkl/tllist 的发布包，`a1f0ce0d…a5d1d8767` |
| wayland-protocols（子项目） | 1.45 | MIT | 同“Wayland 客户端栈”，`4d2b2a9e…7cd41ef0` |
| pixman | 0.46.4 | MIT | cairographics.org/releases，`a098c339…ebce1239` |
| FreeType | 2.15.0 | FTL（它是 FTL 或 GPL-2.0 二选一，这里取 FTL） | download.savannah.gnu.org，`93cd47eb…dea1dd5` |
| Expat | 2.10.0 | MIT | GitHub 的发布包，`c624ba29…01b1bc7f` |
| fontconfig | 2.18.4 | HPND-sell-variant AND MIT AND MIT-Modern-Variant AND Unicode-TOU（它的 `COPYING`） | gitlab.freedesktop.org 的发布包，`95013637…b2794bee3`（与它发布的 `.sha256sum` 一致） |
| HarfBuzz、utf8proc（只在 `FOOT_SHAPING=1` 时） | 15.2.0、2.12.0 | MIT-Modern-Variant；MIT（Unicode 数据另有 Unicode 的许可） | GitHub 的发布包与 tag 归档，`e2ec4909…5fe546ba585f12cb`、`f564011d…b9b49ef1dfe1fa25111` |
| Meson（构建工具，不进产物） | 1.12.1 | Apache-2.0 | 同“Wayland 客户端栈” |

每个包的 sha256 写在脚本开头，`<名字>_VERSION`、`<名字>_SHA256` 可换。`out/foot/versions.txt` 记下各部件的版本、许可、来源、sha256 与各个库和程序的
字节数，`out/foot/licenses/` 是各部件的许可文件，`terminfo/` 是 foot 的 terminfo，`foot.ini` 是 foot 自带的（每项都注释掉的）配置。

**怎样编的**：

- foot、fcft、tllist、wayland-protocols 用 foot 自己的 Meson 构建，后三个作子项目（它们的目录放进 `subprojects/`，`--force-fallback-for`，
  `--wrap-mode=nodownload`，不联网）。foot 打开输入法（`-Dime=true`，浏览器能力第二批起；之前盒里没有 `text-input-v3`，关着），关掉主题、文档、测试、utmp；fcft 关掉 SVG 字形与 HarfBuzz 的
  塑形。别的库照常用 Meson（pixman、FreeType、fontconfig）或 CMake（Expat、utf8proc）编成静态库。pixman 不带任何 CPU 的 SIMD，FreeType 不带
  zlib、bzip2、libpng、Brotli、HarfBuzz（读不了 gzip 压缩的、彩色位图的、WOFF2 的字体，这里用不着），fontconfig 不带 iconv 与 NLS、用 Expat 读配置。
- **补丁**（`apps-g10b.tgz` 起）：`build-foot.sh` 解开 foot 之后按文件名打 `patches/foot-*.patch`，现在只有 `foot-ime-done-serial.patch`。
  foot 1.28.0 的 `ime.c` 只认序号等于它自己 `commit` 次数的 text-input `done`，协议要求序号落后时照样应用，原样的 foot 因此丢输入法提交的字
  （[display.md](display.md)“输入法”的 foot 一条）。补丁改 `ime.c` 的 `done()`（照样应用，只丢合成器看到最后一次 `enable` 或 `disable`
  之前发的）、`ime_enable()` 与 `ime_disable()`（记下那时的序号），`wayland.h` 里座位的输入法状态多一个 `reset_serial`。h5box 写的部分
  `Apache-2.0 OR MIT`，文件仍是 foot 的 MIT。
- **构建类型**：Meson 只给 `-Doptimization=2 -Ddebug=false` 时构建类型仍是默认的 `debug`，foot 据此定义 `_DEBUG`：每次启动跑它自己的单元
  测试（其中一个按名字编瑞典键表，盒里没有 XKB 数据，stderr 里一串 xkbcommon 的错误）。所以给 `--buildtype=release -Doptimization=2`。
- **FreeType 的 setjmp**：它的光栅化（`smooth`、`raster`）每画一个字形都 `setjmp()`，内存不够时 `longjmp()`。box 的 setjmp 每次经 Asyncify
  把整个调用栈存一遍，foot 画字的路径也就全要插桩；所以 FreeType 用 WebAssembly 异常编（`-mexception-handling -mllvm -wasm-enable-sjlj
  -mllvm -wasm-use-legacy-eh`），运行时 `ffmpeg/sjlj.c` 编好放进 `libfreetype.a`（同 libvpx 的做法，见“坑”）。这样 foot 只导入 `fork`、`execve`
  （起 shell），预处理只为 fork 过 Asyncify；fc-cache 不导入它们，不过 Asyncify。
- 链接时没有 wasm-ld 的 signature mismatch 警告。同样的源码两次构建，`foot.wasm`、`fc-cache.wasm` 逐字节相同（工作站，sha256
  `27bf73cf…6983e8`、`9493badf…ce339412a`）。

**HarfBuzz 与 utf8proc 不链**（量过再定的）。fcft 能用 HarfBuzz 给每个字素簇塑形，foot 能用 utf8proc 按字素簇切分（组合字符、表情的连写）。
带上它们（`FOOT_SHAPING=1`）的 `foot.wasm` 链接产物 3,947,698 字节、预处理后 4,670,658 字节（gzip 1,499,876），比不带的大 1,343,736、
1,292,742 字节（gzip 多 367,515，32%）。效果上：盒里只有 DejaVu Sans Mono，没有表情和要塑形的文字（CJK 是以后按需的层，gui.md 取舍 6），
组合字符 foot 不塑形也照样画（先找预组合的字形，没有就叠在前一个字上）。所以不链；以后有了要塑形的字体再开。

**体积**（字节；gzip 是 `-9`）：

| | 链接产物 | 预处理后 | gzip（预处理后） |
| --- | --: | --: | --: |
| `foot.wasm` | 2,603,962 | 3,377,916 | 1,132,361 |
| `fc-cache.wasm`（只给 foot-data.mjs 做缓存，不进程序包） | 1,216,492 | — | — |

打开输入法（浏览器能力第二批，`apps-g10.tgz`）：`foot.wasm` 链接产物 2,611,737 字节、预处理后 3,390,241（gzip 1,135,581，sha256
`174398190c1f1568c2ca50962366e62a38ce2ab14f417d9b8fbf8792fa5d0a85`），比关着时大 7,775、12,325；预处理 Asyncify 与 5,139 个循环的信号检查，
本机 76 秒；`fc-cache.wasm` 与之前逐字节相同；Meson 的摘要里 `IME: YES`。打了补丁（`apps-g10b.tgz`）：链接产物 2,611,760 字节、预处理后
3,390,264（gzip 1,135,655，sha256 `32db6449ced5af73aa686c89d3b61c45b25efd3233e4b4561ab62b49fbebeff8`），各大 23；预处理本机 81 秒；`fc-cache.wasm`
仍逐字节相同。

静态库：`libpixman-1.a` 519,916，`libfreetype.a` 876,180（含 sjlj.o），`libexpat.a` 198,908，`libfontconfig.a` 527,132（`FOOT_SHAPING=1` 时另有
`libharfbuzz.a` 3,144,204、`libutf8proc.a` 355,474）。预处理：Asyncify（因为 fork）与 5,118 个循环的信号检查，本机 4 核 82 秒。16 个线程编完
`build-wayland.sh` 与 `build-foot.sh` 共 43–44 秒（下载的包已在时；`FOOT_SHAPING=1` 时 foot 那段 51–54 秒）。

**foot-data.tar.gz**（`foot-data.mjs`，410,083 字节，解开 692,866 字节，sha256 `8e275f22…44f58b75`；apps-g10 起 410,229 字节、解开 693,122，
sha256 `03d4e9d4…1ee74fe7d`，只有 `fonts.conf` 变了：最后读 `/etc/fonts/conf.d`，给字体层用，两份缓存逐字节相同）：

- 字体：DejaVu Sans Mono 2.35 的常规与粗体（340,240、331,536 字节）与它的 `LICENSE`，取自程序包里 matplotlib 3.11.2 的 wheel（`mpl-data/fonts/ttf/`），
  与 DejaVu 2.35 的发布包 `dejavu-fonts-ttf-2.35.tar.bz2`（sha256 `f6d79655…6c194d88`）里的逐字节相同，脚本按 sha256 核对。斜体不带（两个斜体
  共 504,588 字节，gzip 约 30 万字节），由 fontconfig 把正体斜切（`fonts.conf`）。
- `fonts.conf`、`foot.ini`：`tools/toolchain/foot/` 里的两份，说明在 [display.md](display.md)“foot”。
- terminfo：foot 的 `foot`、`foot-direct`（构建时用镜像里 ncurses 6.4 的 `tic -x` 编的）。
- 字体缓存：`/usr/share/fonts` 与 `/usr/share/fonts/dejavu` 各一个（`<md5>-le32d8.cache-12`），`foot-data.mjs` 在 Node 的盒里用 fontconfig 自己的
  fc-cache 对这些文件（目录日期为 `IMAGE_EPOCH`，同默认的镜像；11-30 之前是 0）做的（`font-caches.mjs`，字体层也用它）；fontconfig 还写三个指向它的旧版本名的符号链接，盒里没有旧版本的读者，不带。
- 同样的输入，两次做出的包逐字节相同（成员按名字排、属主 0、日期 0）。
- 11-30：`foot.ini` 加了 `pad=6x6`，两份缓存按新的默认镜像时间（`IMAGE_EPOCH`）重做（大小仍是 128、4,832 字节）：`foot-data.tar.gz` 410,300 字节，sha256 `57d9f7cb…7cb64fb2`（候选包 `apps-sc1j-tc.tgz` 里的）。`fc-cache.wasm` 在 `sc2` 上重编，仍与 `9493badf…ce339412a` 逐字节相同。

## CJK 字体层

```sh
node tools/toolchain/fonts-cjk.mjs out/foot demo/apps [--zip 18_NotoSansSC.zip] [--image fonts-noto-sans-sc.h5img]   # 本机 Node，约 5 秒（zip 已在时）
```

中日文字的字体，按需的一层（[images.md](images.md)“字体”）：`demo/apps/fonts-noto-sans-sc.tar.gz`（数据包，`mkrootfs --programs` 点名才并进镜像），
`--image` 再出同样内容的 `.h5img` 给 `box.mountImage()`。要 `build-foot.sh` 的输出目录（它的 `fc-cache.wasm` 在 Node 的盒里给字体目录做缓存，
`font-caches.mjs`）；发布包不给时下载到那个目录。不进工具链镜像，没有要编的东西。

| 部件 | 版本 | 许可 | 来源（sha256） |
| --- | --- | --- | --- |
| Noto Sans SC 的常规体 `NotoSansSC-Regular.otf`（地区子集的 OTF：GB 18030 的汉字、假名、全角形，没有韩文） | 2.004（noto-cjk 的 Sans2.004，2022-01-27 发布） | SIL OFL 1.1（发布包里的 `LICENSE`，字体的 name 表：© 2014-2021 Adobe） | github.com/notofonts/noto-cjk 的发布附件 `18_NotoSansSC.zip`，`4d107c09…e068292ec`（50,077,940 字节，七种字重）；取出的 `NotoSansSC-Regular.otf` `faa6c9df…706d5ea9`（8,331,336 字节）、`LICENSE` `6a73f954…53efe2bf2`（4,301） |

- 选它而不选别的：同一字形的地区子集里 SC 那份 7.95 MiB，汉字是 GB 18030 的（CJK 统一汉字基本区 20,976 个、扩展 A 6,582 个）外加假名，中文与日文假名都
  画得出；Noto Sans Mono CJK SC 只有全地区的版本（含韩文，发布附件 `13_NotoSansMonoCJKsc.zip` 两个字重 27,750,553 字节）。终端里拉丁字母仍由
  DejaVu Sans Mono 画，汉字本来就是两格宽，不必等宽版。只带常规体：粗体由 fontconfig 加粗（配置里的 `embolden`；foot 里 `\e[1m` 的中文截图看得出加粗），省 8.5 MB。许可 OFL 允许随软件再分发（不能单独卖字体）。
- 配置 `tools/toolchain/fonts/65-noto-sans-sc.conf`：自己的目录 `/usr/share/fonts/noto-sans-sc`（单独列出：foot-data 的 `/usr/share/fonts` 缓存
  里记着自己的日期，只在目录日期相同时才用，不会发现新的子目录；原来按日期 0 做时它根本不比较），三个通用族在先前的之后回落到它，粗体加粗。
- 同样的输入两次出的数据包与镜像逐字节相同（数据包 sha256 `68bec639…a46b4807dbe1`，镜像的摘要 `b619c84d…6733bde267`）。

## LVGL：小部件演示

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g5 tools/toolchain/run.sh sh -c \
  'tools/toolchain/build-wayland.sh out/wayland && tools/toolchain/build-lvgl.sh out/lvgl'   # 16 个线程约 18 + 3 秒
node tools/prepare-wasm.mjs out/lvgl/lvgl-demo.wasm demo/apps/lvgl-demo.wasm -O              # 只加信号检查，1 秒以内
```

显示（[display.md](display.md)“LVGL：小部件演示”）的 LVGL 示例。`build-lvgl.sh` 要在同一个 `$WAYLAND_SRC` 里先跑过 `build-wayland.sh`：链它的
libwayland-client、-cursor 与 libxkbcommon，用它的 wayland-scanner 与下载的 wayland-protocols。不要新镜像（g2 起的都行，这里用 g5）。

| 部件 | 版本 | 许可 | 来源（sha256） |
| --- | --- | --- | --- |
| LVGL（库与 `demos/widgets`） | 9.6.0（最新稳定版） | MIT（`LICENCE.txt`）；内置字体 UNSCII 是公有领域；Montserrat 与符号的字形见下 | GitHub 的 tag 归档 `v9.6.0.tar.gz`，`b20ee3ac…2defa84df` |
| wayland-protocols（`xdg-shell.xml`、`xdg-output-unstable-v1.xml`，给 LVGL 的驱动生成代码） | 1.45 | MIT | 同“Wayland 客户端栈”，`4d2b2a9e…7cd41ef0` |

`LVGL_VERSION`、`LVGL_SHA256` 可换。`out/lvgl/versions.txt` 记下版本、许可、来源、sha256 与字节数，`out/lvgl/licenses/` 是 LVGL 的 `LICENCE.txt`
（Wayland、wayland-protocols、libxkbcommon 的同“Wayland 客户端栈”）。

**怎样编的**：

- 只解出 LVGL 的 `src`、`include`、`demos` 与几个头文件，`src` 与 `demos/widgets` 的每个 `.c` 都编（`lv_conf.h` 关掉的编成空的），打成
  `liblvgl.a`；程序 `tools/toolchain/lvgl/lvgl-demo.c`（建窗口与默认的组、起演示，`--slideshow` 让它自己滚；主循环在显示的描述符上
  `poll`，超时取 `lv_timer_handler()` 的返回）。LVGL 的驱动按它 CMake 里的名字包含 xdg-shell 与 xdg-output 的协议代码，由
  build-wayland.sh 的 wayland-scanner 生成。
- **`tools/toolchain/lvgl/lv_conf.h`**（只写与 LVGL 默认不同的）：XRGB8888，C 库的 `malloc`、字符串与 `printf`（不编 LVGL 自带的 TLSF 与 printf），
  没有 OS 层（单线程），刷新与读输入 16 ms 一次，日志到 Warn；关掉演示不用的部件（动画图、弧形标签、画布、图片按钮、LED、列表、菜单、
  消息框、滚轮选择器、span、数字调节框、转圈、表格、tileview、窗口）与 simple、mono 两个主题；不带图片解码、文件系统、矢量图与 LVGL 的
  第三方库；开 Wayland 驱动（SHM 后端）与 `LV_USE_DEMO_WIDGETS`。
- **字体**：默认只有 UNSCII 16（公有领域）；`LVGL_FONTS=montserrat` 时带 Montserrat 12–24 与 LVGL 的符号。LVGL 的 Montserrat 字体文件
  是由 Montserrat 与 Font Awesome 5 Free 的字形转出的位图，两者都是 SIL OFL 1.1；LVGL 的 `LICENCE.txt` 只有 MIT，没写这一层。OFL 允许随软件
  分发（要带许可与版权声明，不能单独卖字体），程序包里 matplotlib 的 wheel 已带 OFL 的 STIX 字体；默认只带 UNSCII 是为了体积，Montserrat 的那一份编好、量过（下表）。
- **补丁** `patches/lvgl-wayland-memfd.patch`：LVGL 的驱动用 `shm_open` 建缓冲的文件、马上 `unlink`。盒里的 C 库按设计对 `shm_open` 回
  `ENOSYS`（进程之间不共享内存，POSIX 共享内存在每个映射它的进程里会是各自的一份），而这个文件只交给合成器，正是 `memfd_create` 的
  用处（libwayland-cursor、SDL、foot 都用它）。补丁里 h5box 的改动 `Apache-2.0 OR MIT`，文件仍在 LVGL 的 MIT 之下。
- 不 fork、不用 setjmp，预处理只加信号检查（2,013 个循环）。编译时只有 LVGL 的 `#include <sys/poll.h>` 引来 musl 的重定向警告。
- 同样的源码两次构建，`lvgl-demo.wasm` 逐字节相同（sha256 `b65880ed…435a6e36`）。16 个线程编 LVGL 3 秒。

**体积**（字节；gzip 是 `-9`）：

| | 链接产物 | 预处理后 | gzip（预处理后） |
| --- | --: | --: | --: |
| `lvgl-demo.wasm`（UNSCII 16，进 `apps-g6.tgz`） | 1,115,421 | 1,057,123 | 390,442 |
| `lvgl-demo.wasm`（`LVGL_FONTS=montserrat`，没进程序包） | 1,222,513 | 1,164,263 | 440,599 |

`liblvgl.a` 1,413,648。预处理后的 sha256：UNSCII 的 `54b3840c…1322d43a3`，Montserrat 的 `10e381ce…`。

## libdbus：盒里程序的会话总线客户库

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:sc1 tools/toolchain/run.sh tools/toolchain/build-dbus.sh src out/dbus-build out/dbus-root out/dbus.log   # 4 个线程约 20 秒
```

`build-dbus.sh <src> <空的构建目录> <根> <日志>`（做法同 `build-font-libs.sh`）：dbus.freedesktop.org 的 libdbus 1.14.10（`dbus-1.14.10.tar.xz`，sha256
`ba1f21d2bd9d339da2d4aa8780c09df32fea87998b73da24f49ab9df1e36a50f`，1.14 系列的最后一版）只编客户库 `libdbus-1.a`（587,818 字节）与头文件，装进根的 `/usr`。
给 rfd 0.17 用：它在运行时 `dlopen("libdbus-1.so.3")` 调 23 个函数，`rust/static-dl.sh` 的 `dbus` 项把头文件里声明、库里定义的 `dbus_*`（240 个）排成表，
由 `static-dl.c` 回答这个 `dlopen`，程序不带共享库。`build-craft.sh` 在 `$WAYLAND_SRC` 里先备好源码包，在每个应用的私有根里编一次。

- **许可**：源码包的 `COPYING` 开头写明 libdbus “is licensed to you under your choice of the Academic Free License version 2.1, or the GNU General Public
  License version 2 (or, at your option any later version)”，两份全文都附在后面（552 行）。两个办公程序取 **Academic Free License 2.1**（宽松，不是著佐权），
  `COPYING` 原文随程序包的许可附件（[第三方清单](third-party-programs.md)）。源码文件头也是这两种之选。
- **不起子进程**：`--disable-x11-autolaunch`（没有 `dbus-launch` 的 fork 与 exec）之外，`dbus-sysdeps-unix.c` 里还有两处用 `fork`、`execv`、`execvp`
  的代码是配置项关不掉的：`unixexec:` 传输（`_dbus_connect_exec`）与读一个辅助程序输出的 `_read_subprocess_line_argv`。配方给 `CPPFLAGS` 加
  `-Dfork=h5box_dbus_fork -Dexecv=h5box_dbus_execv -Dexecvp=h5box_dbus_execvp`，把 `tools/toolchain/dbus-no-spawn.c`（三个函数，设 `ENOSYS`、返回 -1）并进
  `libdbus-1.a`；脚本最后查归档里没有对 `fork`、`vfork`、`execv`、`execvp`、`execve`、`posix_spawn`、`posix_spawnp`、`system`、`popen` 的未定义引用，有就失败。
  这样链它的程序不导入 `SYS_fork`，`prepare-wasm` 不给它做 Asyncify（[toolchain-rust.md](toolchain-rust.md)“ArtCraft 应用”记了两个程序的核对）。
- 只有 rfd 的 portal 后端会用它；`DBUS_SESSION_BUS_ADDRESS` 与 `XDG_RUNTIME_DIR/bus` 的找法是 libdbus 的（[portal-chooser.md](portal-chooser.md)第 1.1 节）。

## OpenGL ES：libEGL、libGLESv2 与示例

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g5 tools/toolchain/run.sh sh -c \
  'tools/toolchain/build-wayland.sh out/wayland && tools/toolchain/build-gles.sh out/gles'   # 16 个线程约 16 秒（不算 build-wayland.sh）
for p in gles2-demo es2gears sdl3-gl-demo gles3-check; do node tools/prepare-wasm.mjs out/gles/$p.wasm demo/apps/$p.wasm -O; done
```

二期第 1 步（[gui.md](gui.md)“二期第 1 步”）的两个库与三个示例，第 2 步（ES 3.0 补齐）加了测试程序 `gles3-check`。`build-gles.sh` 要在同一个 `$WAYLAND_SRC` 里先跑过 `build-wayland.sh`：链它的
libwayland-client、-egl、-cursor 与 libxkbcommon，用它的 wayland-scanner、下载的 wayland-protocols 与 SDL3 源码包；两个库连同 Khronos 的头文件、
`egl.pc`、`glesv2.pc` 装进它的根（`wayland-root`），之后在那里编的程序可以 `pkg-config egl glesv2`。不要新镜像（g5 就行，没有新的系统包）。

| 部件 | 版本 | 许可 | 来源（sha256） |
| --- | --- | --- | --- |
| Khronos 的 EGL 头文件（`EGL/egl.h`、`eglext.h`、`eglplatform.h`、`KHR/khrplatform.h`） | EGL-Registry `00de6df1…5345123` | Apache-2.0（`egl.h` 等）与 MIT（`khrplatform.h`） | GitHub 的原始文件，逐个核对 sha256（写在脚本里） |
| Khronos 的 GLES 头文件（`GLES2/gl2.h`、`gl2ext.h`、`gl2platform.h`、`GLES3/gl3.h`、`gl3platform.h`） | OpenGL-Registry `6af574a1…9813` | MIT（`gl2.h`、`gl2ext.h`、`gl3.h`）与 Apache-2.0（两个 `*platform.h`） | 同上 |
| mesa-demos（`es2gears.c`、eglut、`util/matrix.c`，只这几个文件进程序） | 9.0.0 | MIT（各文件开头的声明；发布包没有许可文件） | archive.mesa3d.org，`3046a3d2…1ed496b` |
| SDL3（再编一份，带 OpenGL ES） | 3.4.20 | Zlib | 同“Wayland 客户端栈”，`f3bb06f5…3ef8581f` |

`out/gles/versions.txt` 记下这些与各头文件的 sha256、两个库与三个程序的字节数；`out/gles/licenses/` 是 SDL3 的 `LICENSE.txt`、mesa-demos 三个文件
开头的声明、Khronos 头文件的声明。

**怎样编的**：

- `tools/toolchain/gles/`：`ring.c`（每线程的命令环、`/dev/gpu`、等应答）、`gles2.c`（有状态的与带数据、要应答的 GL 函数）、`egl.c`（EGL 1.5），
  `commands.h` 由 `node tools/gen-gles.mjs` 从 `src/gpu/commands.ts` 生成（只写命令的 GL 函数在这里；`--check` 只核对，单元测试也核对），
  `h5box-gpu-v1.xml` 是给显示的私有协议。`-Wall -Wextra -Werror` 编；`libGLESv2.a` 是 ring 与 gles2，`libEGL.a` 是 egl、生成的
  `procs.c`（`eglGetProcAddress` 的表：两个库定义的每个 `gl*`、`egl*`，由 `llvm-nm` 列出）与协议代码。
- **EGL 的原生类型取 Wayland 的**：WALI 的 `long` 是 64 位、指针 32 位，Khronos 的 `eglplatform.h` 在 Unix 上默认 `EGLNativeWindowType` 是
  `unsigned long`，而 `wayland-egl.h` 一旦先被包含就成了 `struct wl_egl_window *`，同一个结构在两个文件里布局不同。库、`egl.pc`、SDL3 都带
  `-DWL_EGL_PLATFORM`（库里 `_Static_assert` 核对），**客户要用 `pkg-config --cflags egl`**。三个示例链接时加 `-Wl,--fatal-warnings`：函数签名
  对不上（wasm-ld 的警告）在运行时是陷阱。
- **窗口改大小**（`wl_egl_window_resize` 的回调）：照 Mesa（`platform_wayland.c` 的 `resize_callback`），这一帧还没开画就当场改尺寸，
  已开画的到交换之后才改（下一帧）。“开画”分得出：本线程放进环里、会改状态的命令数（`h5_gl_changes()`，查询不算）自 `eglMakeCurrent`
  或上次交换后没变就是没画；要分，因为 worker 改画布尺寸会清掉画过的。不在本线程当前的面照旧到 `eglMakeCurrent` 才跟上。
  eframe（glutin）先 resize、紧接着画一帧、中间不 `eglMakeCurrent`，之后就闲下来：回调空着时这一帧画进旧尺寸，页面按 viewporter
  的目标大小摆放，缩在一角直到下一帧（“文档”“表格”、egui-glow-demo 改大小后）。`libEGL.a` 静态链进程序，改它要重编程序。
  测试：`gles2-demo --resize WxH`（`95-display-gl.mjs`；三帧各打出窗口与挂上去的缓冲的尺寸）。
- **不经 libc 的 `syscall()`**：`ring.c` 直接导入 WALI 的 `SYS_futex`；用 `syscall()` 会把所有系统调用连同 `SYS_fork` 链进来，prepare-wasm
  就给整个程序做 Asyncify。
- **es2gears**：mesa-demos 的 eglut 的 Wayland 部分要 libdecor，换成 `gles/eglut-h5box.c`（xdg-shell、evdev 键码，Esc 退出、方向键转、关窗退出 0）。
- **SDL3**：同一份源码与补丁再编一次，开 `SDL_OPENGLES`、`SDL_VIDEO_STATIC_ANGLE`（直接链 EGL，不 `dlopen`；脚本核对它进了
  `SDL_build_config.h`），GL 函数经 `eglGetProcAddress` 取；`build-wayland.sh` 那份不带 GL 的照旧给 `sdl3-demo`。
- gles2-demo、es2gears 不 fork、不 setjmp，预处理只加信号检查；sdl3-gl-demo 与 sdl3-demo 一样经 Asyncify（SDL 的消息框会 fork）。
- **ES 3.0 齐不齐由脚本核对**（第 2 步）：`GLES3/gl3.h` 声明的每个 `gl*` 都要在 `llvm-nm` 列出的 `gles2.o` 里，少一个就失败。
  `gles/gles3-check.c` 是测试程序（不进演示镜像）：在真实的 WebGL 上逐类核对 ES 3.0（采样器、3D 纹理、像素缓冲、映射、栅栏、查询、变换
  反馈、统一块、整数、本地答的查询、顶点数组、程序二进制），打出 `checks 12 failed 0`。顶点数组一项比同一次运行里开头与后面库的耗时，
  不看绝对值（`apps-flk2` 起，[gui.md](gui.md)“二期第 2 步”）。
- **Rust 的程序**（wgpu 的 gles 后端，三期第 3 步）链这两个库与 Wayland、libxkbcommon 的静态库，crate 原本 `dlopen` 它们：做法见
  [toolchain-rust.md](toolchain-rust.md)“wgpu 与 winit”（`--wrap` 的 dlopen 与符号表，`GLintptr`、`GLsizeiptr` 按 Rust 宽度的垫片）。
- **SDL3 带手柄子系统**（第 2 步）：Dear ImGui 的示例 `SDL_Init(SDL_INIT_VIDEO | SDL_INIT_GAMEPAD)`，没有它起不来；开的是它的 Linux 驱动
  （盒里没有 `/dev/input`，找不到设备），HIDAPI 仍关。sdl3-gl-demo 因此大 11%。

**体积**（字节；gzip 是 `-9`；三期第 2 步重编的：`ring.c`、`h5ring.h` 两个库共用，WebGPU 改过之后从同一份源码重编，镜像 g12）：

| | 链接产物 | 预处理后 | gzip（预处理后） | sha256（预处理后） |
| --- | --: | --: | --: | --- |
| `gles2-demo.wasm` | 149,712 | 140,165 | 58,163 | `223b20ef…da221817` |
| `es2gears.wasm` | 133,205 | 122,602 | 51,131 | `ec50bda6…e725f32c` |
| `sdl3-gl-demo.wasm` | 1,840,057 | 2,258,604 | 656,760 | `c40c8399…8c9492ef` |
| `gles3-check.wasm`（`apps-flk2`：vertex-arrays 改了判定） | 123,611 | 112,703 | 44,127 | `c3b05c5b…45781bbf` |

`libEGL.a` 51,694、`libGLESv2.a` 60,838（第 2 步 60,256，第 1 步 43,338、38,822）；第 1 步时链进程序的部分按名字段量：gles2-demo 里 64 个函数 13.4 KiB
代码，sdl3-gl-demo 里 249 个 32.4 KiB（SDL 经 `eglGetProcAddress` 取，整张表都链进去）。

## WebGPU：libwebgpu 与示例

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g12 tools/toolchain/run.sh sh -c \
  'tools/toolchain/build-wayland.sh out/wayland && tools/toolchain/build-webgpu.sh out/webgpu'   # build-webgpu.sh 本身 2 秒
for p in wgpu-triangle wgpu-compute wgpu-windows; do node tools/prepare-wasm.mjs out/webgpu/$p.wasm demo/apps/$p.wasm -O; done
node tools/gen-webgpu.mjs                       # 改了 src/gpu/webgpu-api.ts 或 webgpu-ops.ts 之后：重写 webgpu/wgpu-gen.h
node tools/gen-webgpu.mjs --from webgpu.json --commit <webgpu-headers 的提交>   # 换 webgpu.h 时：重写 webgpu-api.ts（op 保持）
```

三期第 1 步（[webgpu.md](webgpu.md)）；第 2 步加了示例 `wgpu-compute`（计算、跨线程，不链 Wayland）与 `wgpu-windows`（两个窗口）。要镜像 g12（`webgpu.h` 在 sysroot 里，上文“现在的镜像”）与同一个 `$WAYLAND_SRC` 里先跑过的
`build-wayland.sh`（链它的 libwayland-client，用它的 wayland-scanner 与下载的 wayland-protocols）。`libwebgpu.a` 与 `webgpu.pc`
（`Requires.private: wayland-client`）装进它的根，之后在那里编的程序可以 `pkg-config webgpu`。

| 部件 | 版本 | 许可 | 来源（sha256） |
| --- | --- | --- | --- |
| webgpu-headers 的 `webgpu.h` | `a1dc77409bb2b8bd80540cbf4b8db219e123e909`（2026-09-28） | BSD-3-Clause | GitHub 的原始文件，`0314dc40d4641dfe9638ae82071926c0a4136a4bf525c54098b58be345e9b4ed`（镜像里核对）；`LICENSE` `17420d366df90c474bd70ad474694956cdb7fc64be70387a49a45458c4152d22` |
| webgpu-headers 的 `webgpu.json`（webgpu.yml 的 JSON 形式，只给生成器） | 同上 | BSD-3-Clause | `5f576cc34ae066e32e2d0fcbe8f5af11a0de8cf01a52c745e7e2d17e8c86641f`；生成的 `src/gpu/webgpu-api.ts` 带它的声明与许可全文 |

**怎样编的**：

- `tools/toolchain/webgpu/`：`wgpu.c`（对象、流、Future 与事件环、instance、adapter、device、缓冲的映射、查询的回答）、`surface.c`（Wayland
  表面，单独一个目标文件：不建表面的程序不链 Wayland）、`h5wgpu.h`；`wgpu-gen.h` 由 `node tools/gen-webgpu.mjs` 生成（`--check` 只核对，单元测试
  也核对）；命令环用 GLES 的 `gles/ring.c`（`h5ring.h`），一个程序两个库都链时只链进一份。`-Wall -Wextra -Werror` 编。`procs.c`
  （`wgpuGetProcAddress` 的表：库定义的每个 `wgpu*`，`llvm-nm` 列出）同 EGL 的做法。
- **webgpu.h 声明的每个函数都在**：脚本拿 `webgpu.h` 的 `WGPU_EXPORT` 与 `llvm-nm` 列出的比，少一个就失败（202 个）。结构的大小在
  `wgpu-gen.h` 里 `_Static_assert` 核对（webgpu-api.ts 按 wasm32 算的，对不上就是头文件与表不是同一版）。
- 不 fork、不 setjmp：预处理只加信号检查。示例链接时加 `-Wl,--fatal-warnings`。

| | 链接产物 | 预处理后 | gzip（预处理后） | sha256（预处理后） |
| --- | --: | --: | --: | --- |
| `wgpu-triangle.wasm` | 160,523 | 150,149 | 57,123 | `b7686009…43b9010d` |
| `wgpu-compute.wasm` | 94,053 | 87,616 | 33,298 | `684bb341…28ea93d3` |
| `wgpu-windows.wasm` | 132,418 | 122,639 | 47,295 | `5124e808…acecc5fc` |

第 2 步的；第 1 步的 wgpu-triangle 159,965、149,444、56,886。`libwebgpu.a` 111,914 字节（目标文件：wgpu 67,035、surface 3,556、procs 26,319、ring 6,276、
协议 1,369；第 1 步 111,610，ring 6,046）。链进程序的部分（`-O2`，strip 后，
减去空程序 13,755 / gzip 6,117；6c6ba84 的库）：整个库连同 libwayland-client 121,560（gzip 38,644）；只建、放一个 instance 31,452（13,069）。

## raylib 与 Dear ImGui

```sh
H5BOX_TOOLCHAIN_IMAGE=h5box-toolchain:g12 tools/toolchain/run.sh sh -c 'tools/toolchain/build-wayland.sh out/wayland &&
  tools/toolchain/build-webgpu.sh out/webgpu && tools/toolchain/build-gles.sh out/gles &&
  tools/toolchain/build-raylib.sh out/raylib && tools/toolchain/build-imgui.sh out/imgui'
node tools/prepare-wasm.mjs out/raylib/raylib-demo.wasm demo/apps/raylib-demo.wasm -O
for p in imgui-demo imgui-wgpu-demo; do node tools/prepare-wasm.mjs out/imgui/$p.wasm demo/apps/$p.wasm -O; done   # Asyncify：本机 4 核各约 90 秒
```

二期第 2 步（[gui.md](gui.md)“二期第 2 步”）的两个真实程序，都在 `build-gles.sh` 之后、同一个 `$WAYLAND_SRC` 里编（链它装进根里的
libEGL、libGLESv2 与 Wayland 的库，用它的 wayland-scanner；imgui 链它编的带 GL 的 SDL3）；三期第 2 步的 `imgui-wgpu-demo`（[webgpu.md](webgpu.md)
“现成的程序”）还要 `build-webgpu.sh` 装进根里的 libwebgpu，所以 `build-imgui.sh` 要镜像 g12。16 个线程各几秒。

| 部件 | 版本 | 许可 | 来源（sha256） |
| --- | --- | --- | --- |
| raylib（`src/` 的 rcore、rshapes、rtextures、rtext，与它带的 rlgl、rprand） | 6.2 | Zlib（rprand 里 Xoshiro128**、SplitMix64 的部分是公有领域） | GitHub 的标签包，`df7a1312…6b4db5ee` |
| GLFW（raylib 6.2 带的 `src/external/glfw`，Wayland 后端） | 3.5.1（`glfw3.h` 的版本号） | Zlib | 同上 |
| GLFW 的 Wayland 协议（`deps/wayland/*.xml`，wayland-scanner 生成代码） | raylib 6.2 带的 | MIT | 同上 |
| stb_image_resize2（raylib 6.2 带的） | 同上 | MIT 或公有领域（Unlicense） | 同上 |
| Dear ImGui（`imgui*.cpp`、`imstb_*.h`、SDL3、OpenGL3 与 WebGPU 后端、`examples/example_sdl3_opengl3/main.cpp`、`examples/example_sdl3_wgpu/main.cpp`） | 1.93.0 | MIT；`imstb_*.h` 是 stb 的（MIT 或公有领域）；内置字体 ProggyClean 与 ProggyForever 是 MIT | GitHub 的标签包，`f7bf6bc7…51c8eeee` |

`out/raylib/`、`out/imgui/` 各有 `versions.txt`（部件、版本、许可、来源、sha256、字节数）与 `licenses/`（raylib 的 `LICENSE`、GLFW 的
`LICENSE.md`、stb_image_resize2 的许可段；ImGui 的 `LICENSE.txt`、SDL3 的 `LICENSE.txt`）。

**怎样编的**：

- **raylib 走 GLFW 平台**（`PLATFORM_DESKTOP_GLFW`、`GRAPHICS_API_OPENGL_ES3`、`_GLFW_WAYLAND`），不走 SDL 平台：GLFW 不 fork，程序不过
  Asyncify；SDL 的消息框 fork，整个程序要过 Asyncify（imgui-demo 因此由 2.71 MB 涨到 3.55 MB）。GLFW 的源文件逐个编（不经 raylib 的
  `rglfw.c`，它带 `posix_module.c`）：GLFW 的 Wayland 后端按名字 `dlopen` libwayland-client、-cursor、-egl、libxkbcommon、libEGL、
  libGLESv2，`raylib/glfw-modules.c` 代替 `posix_module.c`，给出链进来的函数表（EGL 与 GLES 的经 `eglGetProcAddress`）；libdecor 不在，
  GLFW 就请合成器画框（xdg-decoration）。
- raylib 不带音频、3D 模型、文件格式（示例不读文件，字体是 raylib 自己的）、压缩、截屏与 GIF：链进来的 `src/external` 只有 GLFW、
  stb_image_resize2 与 rprand。示例是 `raylib/raylib-demo.c`：按 L 是 `DisableCursor()`/`EnableCursor()`（GLFW 的 Wayland 后端用
  `zwp_pointer_constraints_v1` 锁指针、`zwp_relative_pointer_v1` 读相对移动，它的 `deps/wayland/` 本来就带这两个协议文件），F 是
  `ToggleFullscreen()`（`xdg_toplevel.set_fullscreen`），`--lock` 一开始就禁用光标（浏览器能力第一批，[display.md](display.md)“指针锁、全屏与键盘锁”）。
  只改了示例时只重编它：在工作站上 `build-wayland.sh`、`build-gles.sh`、`build-raylib.sh` 连着跑（前两个只为装好根里的库，它们的程序不用），
  16 个线程共约 50 秒。
- **Dear ImGui 的示例原样编**：`-DIMGUI_IMPL_OPENGL_ES3`（GLSL `#version 300 es`、`GLES3/gl3.h`，不要加载器），链 `build-gles.sh` 的
  `libSDL3.a`；与 sdl3-gl-demo 一样经 Asyncify。WebGPU 的示例 `-DIMGUI_IMPL_WEBGPU_BACKEND_WGVK`（后端认的三种 webgpu.h 里照上游写的那种），
  链 `pkg-config webgpu` 与同一份 SDL3（它带 EGL，所以 libEGL、libGLESv2 也链进来）；编时只有示例自己的一条 `-Wreturn-type` 警告。
- 链接都加 `-Wl,--fatal-warnings`，客户的 EGL 用 `pkg-config --cflags egl`（同“OpenGL ES”）。

**体积**（字节；gzip 是 `-9`）：

| | 链接产物 | 预处理后 | gzip（预处理后） | sha256（预处理后） |
| --- | --: | --: | --: | --- |
| `raylib-demo.wasm` | 872,347 | 815,652 | 269,805 | `be0a2660…3d378618` |
| `imgui-demo.wasm` | 2,737,654 | 3,591,243 | 1,161,331 | `08c926ff…4e7c0eea` |
| `imgui-wgpu-demo.wasm` | 2,775,368 | 3,633,998 | 1,174,364 | `15f97f2b…33e70e32` |

三期第 2 步从当前源码重编的（镜像 g12；二期第 2 步时 raylib-demo 872,241、815,375、269,594，imgui-demo 2,709,749、3,548,628、1,154,691，之后
声音那一批给 SDL3 加了音频，imgui-demo 3,591,025）。

## GNU 用户态与常用工具

每个程序一个 `tools/toolchain/build-<名>.sh`（用法写在脚本开头），共用被 source 的 `gnu.sh`：下载并核对 sha256、解出新的
一份、按包名打 `patches/<包名>-*.patch`、以交叉编译方式跑 configure（`--prefix=/usr --disable-nls`，并给出 configure 在 musl
上跑不了的答案）、make，日志进输出目录，链接时出现 wasm-ld 的 `signature mismatch` 警告就失败。都在 `h5box-toolchain:w10`
上编，产物经 prepare-wasm 放进 `demo/apps/`，再在 `tools/userland.mjs` 登记一行（命令的链接、包着它的脚本、数据包）：

| 脚本 | 程序 |
| --- | --- |
| `build-coreutils.sh` | GNU coreutils（一个多调用程序，101 个命令，链 `libc-printscan-long-double.a`） |
| `build-grep.sh` | GNU grep（带 PCRE2） |
| `build-sed.sh`、`build-findutils.sh`、`build-gawk.sh`、`build-diffutils.sh`、`build-patch.sh`、`build-tar.sh`、`build-make.sh` | 同名的 GNU 程序 |
| `build-xz.sh`、`build-zstd.sh` | XZ Utils、Zstandard 的命令行 |
| `build-jq.sh` | jq（带 Oniguruma） |
| `build-procps.sh` | procps-ng 的 `ps`、`pgrep`/`pkill`、`free`、`uptime` |
| `build-file.sh` | file 与 magic 数据库（`file-magic.tar.gz`） |
| `build-tree.sh` | tree |
| `build-ncurses.sh`、`build-less.sh` | ncurses 的库、`tput` 与 terminfo；链 ncurses 的 less |
| `build-infozip.sh` | Info-ZIP 的 zip、unzip（加 Debian 的补丁与 h5box 标明改过的版本行的补丁，原作者的署名留着；unzip 另有 ALT Linux 的 iconv 补丁、h5box 的默认字符集，见 userland.md） |
| `build-rsync.sh`、`build-openssh.sh` | rsync（自带的 zlib、popt）；OpenSSH 的 ssh、scp、ssh-keygen（不带 OpenSSL） |
| `build-column.sh`、`build-envsubst.sh` | util-linux 的 column；gettext 的 envsubst |
| `build-tzdata.sh` | IANA tzdata（`tzdata.tar.gz`，`zic -b fat`，数据包不预处理） |

包补丁：`findutils-long-wider-than-size_t.patch`、`jq-oniguruma-pointer-width.patch`、`tree-size_t-format.patch`、
`procps-ng-end-sentinel.patch` 都源于 `long` 比指针宽；`make-main-two-args.patch` 是三参数的 `main` 链接不上（同 bash）。
版本、许可、大小、各包的要点与 Debian 的不同见 [userland.md](userland.md)；Rust 写的 rg、fd 用 `tools/toolchain/rust/` 的
配方（[toolchain-rust.md](toolchain-rust.md)）。

## 坑

- **LLVM 要 ≥ 21**。LLVM 20 没有 muslwali 目标，wasm32 的 `long` 是 32 位，编不了 wali-musl。
- **从 `main` 返回不刷 stdio**。wali-musl 的 `_start` 在 `main` 返回后直接 `__proc_exit`，不调 `exit()`：
  atexit 不执行，写到管道或文件的缓冲输出丢失。`patches/wali-musl-exit-on-return.patch` 改为 `exit(r)`。
- **fcntl 读错可变参数**。`fcntl(fd, F_DUPFD_CLOEXEC, 10)` 传的是 int，wali-musl 按 64 位 `long` 读，高 32 位
  是栈上垃圾，随机得到 EINVAL（BusyBox ash 的重定向因此偶发失败）。`patches/wali-musl-fcntl-int-arg.patch`
  改为按 int 读。`prctl` 有同样的问题，未修。
- **`SIG_IGN` 是 -2**。wali-musl 把 `SIG_IGN` 定义成 `(void (*)(int))-2`（1 可能是合法的表索引），h5box
  自带的无 libc 程序用 1。运行时读 `sigaction` 时把 -2 当作 `SIG_IGN`；写回旧值时仍是 1。
- **`syscall()` 只认表里的号**。wali-musl 的 `syscall(n, ...)` 按号查表转成 `wali.SYS_*`；表里没有的号返回 ENOSYS
  （例如 `sched_getscheduler`，BusyBox `chrt` 因此失败）。原来还会往 stdout 打印 `Invalid syscall var call -- NR n`，
  探测系统调用的程序（CPython 用 `syscall(SYS_pidfd_open)` 决定 asyncio 怎么等子进程）的输出里就多一行；
  `patches/wali-musl-syscall-var.patch` 去掉了它。 sc2 起表里有 `pidfd_open`、`pidfd_send_signal`（`wali-musl-pidfd-preadv2.patch`），CPython 的探测因此成功、asyncio 改用 pidfd 看护。
- **`syscall()` 原来带着 fork**。表里本有 `SYS_fork`，链进 `syscall()` 的程序就都导入 `wali.SYS_fork`，prepare-wasm
  给整个程序做 Asyncify。Rust 的 std 与 parking_lot 的锁经 `syscall()` 进内核，所以每个 Rust 程序都这样。镜像 sc1 起
  `patches/wali-musl-syscall-var.patch` 去掉了这一项：`syscall(SYS_fork)` 同 `SYS_vfork` 一样回 ENOSYS，
  要 fork 用 `fork()`。盒里的程序没有经 `syscall()` 来 fork 的（查过 C 源码）。`fork()`、`posix_spawn()`、`vfork()`
  照旧，用到它们的程序照旧过 Asyncify。
- **`SSIZE_MAX` 不是 `ssize_t` 的最大值**。musl 把它定义成 `LONG_MAX`，而 WALI 上 `ssize_t` 是 32 位、`long` 是 64 位。
  CPython 的 `PY_SSIZE_T_MAX` 取它，算出的整数最大位数存进 `Py_ssize_t` 后成了负数，启动即失败；
  `patches/wali-musl-ssize-max.patch` 改为指针宽度（`__INTPTR_MAX__`）。改后要重建镜像。
- **`posix_spawn()`、`system()`、`popen()` 总是失败**。musl 用 `clone(CLONE_VM|CLONE_VFORK)` 起子进程，WALI 没有；
  `patches/wali-musl-posix-spawn-fork.patch` 原来改为 fork（同 vfork，不跑 atfork 回调），用到它们的程序因此导入 `SYS_fork`、
  要过 prepare-wasm。补丁现在改为调运行时的 `wali.SYS_h5box_spawn`，由内核一次起子进程、不 fork（architecture.md“posix_spawn”）；
  镜像 sc3 起已用上新补丁，只经它们起子进程的程序不再导入 `SYS_fork`（sc2 及以前仍是 fork 的版本）。fork 起的子进程
  原来在线程结构里留着父进程的线程号，子进程里的 `abort()`、`raise()` 发给了父进程（vfork 的子进程死于非法指令、父进程收到它的
  SIGABRT）；`w10` 起这个补丁让 `vfork()`（及当时的 `posix_spawn()`）的子进程像 `_Fork` 一样复位（`__fork_child()`），
  `tests/programs/musl/spawn.c`（`musl-spawn.wasm`）在 box 里与真实 Linux 输出相同。
  在旧镜像上编的程序（已发布的 BusyBox、bash、git 等）仍有这个问题，只影响“exec 之前子进程给自己发信号”的情形。
- **分离线程退出时在 stdout 打印并泄漏栈**。musl 的 `__unmapself` 要切换到另一个栈，wali-musl 做不到，改成打印
  `== Detached Thread End: unmapself TBD`，线程的栈和 TLS 不释放（CPython 的 http.server 每个请求一个分离线程，每次漏
  1 MiB）。`patches/wali-musl-detached-thread-exit.patch` 直接 munmap 再 exit：wasm 里此后不再访问内存。
- **`long` 比指针宽**。代码里“和指针一样宽的整数类型”只在 `long`、`long long` 里找的地方编不过（CPython 的
  `_multiprocessing`），`patches/python-pointer-format.patch` 补上 `unsigned int`。
- **进程共享的同步原语什么也不同步**。musl 把命名信号量和 `PTHREAD_PROCESS_SHARED` 的锁放在共享映射里用 futex，
  而 box 里的进程不共享内存。`patches/wali-musl-process-shared.patch`：命名信号量改由内核保管（三个导入
  `wali.SYS_h5box_sem_*`），`sem_init(pshared=1)`、`shm_open()` 得到 `ENOSYS`，`pthread_*attr_setpshared` 得到
  `ENOTSUP`。改后要重建镜像，用到信号量的程序（Python）要重编。
- **`CMSG_SPACE` 比 `CMSG_NXTHDR` 走的步子小**。WALI 上 `size_t` 是 4 字节，musl 的 `CMSG_ALIGN` 按它对齐，而
  x86-64 布局（Linux 和 `CMSG_NXTHDR`）按 `long` 的 8 字节；两条控制消息时缓冲区少算。`patches/wali-musl-cmsg-align.patch`
  改为按 `long` 对齐。
- **Linux UAPI 头文件与 musl 头文件的顺序**。先包含 libc 的再包含内核的（见上文）；反过来会重复定义
  `struct ethhdr` 之类。`linux/if_tunnel.h` 要求先包含 `<netinet/ip.h>`（同 Alpine）。
- **jmp_buf 会被按值复制**。bash 在嵌套求值前后把 `top_level` 整个复制走再复制回来。h5box 的 setjmp 把保存
  状态的编号写在 jmp_buf 里，所以复制回来的 jmp_buf 跳回的是填它的那次 setjmp（以前按地址找，`exit`、
  `set -e` 会死循环）。
- **readline 在重绘时收到 `^C`**。如果 SIGINT 不是在 readline 阻塞读键盘时到达，而是在它还在回显、重绘
  （做别的系统调用）时到达，readline 处理了信号但不调用 bash 的事件钩子，要等下一次按键 bash 才回到新提示符。
  这是 readline 自己的行为，h5box 的系统调用比原生慢，窗口更大；人手打字碰不到，测试里发 `^C` 前稍等即可。
- **GNU ld 专有参数**。wasm-ld 不认 `--start-group`、`--end-group`、`--warn-common`，`wali-cc` 会去掉
  （wasm-ld 解析静态库与顺序无关）；`-r` 不能和 `--shared-memory` 一起用，`wali-cc` 遇到 `-r` 不加 `-pthread`。
- **空库**。stock musl 会装空的 `libcrypt.a`、`libutil.a`、`libxnet.a`、`libresolv.a`，wali-musl 没有，镜像补上了。
- **默认不用异常处理**。WALI 的通用参数带 `-fwasm-exceptions -mexception-handling`（给 C++ 用）；C 不需要，`wali-cc` 默认不加，
  C++ 要时自己加 `-fwasm-exceptions`（见“C++”）。Binaryen 132 的 Asyncify 能穿过 try 块展开、回放，**不能从 catch 块里展开**
  （也不能从异常带着跑的析构函数里：那是 catch_all）：展开开始后那段 catch 里余下的代码照跑，到块尾才陷入。运行时据此在 catch 块
  与这类析构函数里拒绝 fork（`ENOSYS`）与 setjmp（同库帧在栈上时的拒绝）。
- **config.sub 不认 `muslwali`**。`wali-configure` 用 `--host=wasm32-unknown-linux-musl`；很老的 config.sub
  连 wasm32 都不认，换成新版即可。
- **fork 之后别用 `mbedtls_net_free()` 关连接**。它先 `shutdown()` 再 `close()`，`shutdown()` 作用于套接字本身，
  父进程这样关掉已交给子进程的连接，子进程的连接也断了（tlsproxy 最初就这样握手失败）；fork 服务器在父进程里用
  `mbedtls_net_close()`，同 Mbed TLS 的 `ssl_fork_server.c`。
- **可变参数 `syscall()` 的分发表不全**。BusyBox 的 `chrt` 经 `syscall()` 调用 `sched_*`，wali-musl 的表里没有
  这几项。`patches/wali-musl-syscall-var.patch` 补上了；`prctl` 的可变参数读法仍有同类问题。
- **`lrint()`、`lround()` 链接成会陷入的桩**。LLVM 把它们（及 `f`、`l` 结尾的变体）当作内建函数，经它自己的库调用表
  去调，表里按 wasm32 平常的 32 位 `long` 给签名；WALI 的 `long` 是 64 位，wasm-ld 见到两个签名，只报警告
  （`function signature mismatch: lrintf`），链接出调用即陷入的桩，`-O0` 也一样。FFmpeg 的音频滤镜、编码器到处用它们。
  `wali-cc` 加 `-fno-builtin-lrint` 等六个参数，让它们按 `<math.h>` 的原型普通调用。看到 wasm-ld 的
  `signature mismatch` 警告就要查：那是运行时才陷入的调用。
  **已知缺口（C++ `std::lrint` / `std::lround` 的非 `double` 重载）**：`-fno-builtin-*` 只对普通 C 调用有效；C++ 经
  `<cmath>` / `<math.h>` 调用 `std::lround` / `std::lrint` 时，实测（`h5box-toolchain:sc3` 加 `-Wl,--fatal-warnings`）按实参类型分两种情形：
  `double` 实参**不出桩**（libc++ 的 `double` 重载是 `template <class = int>`，按重载决议会选 musl 的非模板
  `::lround(double)` / `::lrint(double)`，受 `-fno-builtin-*` 约束走普通调用）；`float`、`long double` 与整型实参**会出桩**
  （sysroot 里 libc++ 的 `include/c++/v1/__math/rounding_functions.h` 及 `__cxx03/__math/rounding_functions.h` 直接写死
  `__builtin_lroundf` / `__builtin_lroundl` / `__builtin_lround` 与 `__builtin_lrint*`，显式内建绕过 `-fno-builtin-*`，仍按 32 位 `long`
  签名链接成陷入桩；加 `-Wl,--fatal-warnings` 可在链接期拦下，当前只能把这三类实参的调用处临时改为 `std::llround` / `std::llrint`）。
  修法：在 `tools/toolchain/Dockerfile` 里修补 sysroot 安装的上述两份头文件，在 `#if defined(__wali__)` 下把 `lrint`/`lround`
  改为调 `<math.h>` 的 `::lrint*`/`::lround*`（或因 WALI 上 `sizeof(long) == sizeof(long long) == 8` 而转发到
  `__builtin_llrint*`/`__builtin_llround*`）；仅改 `wali-cc` 加编译参数挡不住显式 `__builtin_*`。牵动范围：经 `llvm-nm -u`
  核实，工具链镜像里四套 `libc++.a` 与 `libc++abi.a`（默认、PIC、EH、EH+PIC）均未引用 `lround*` / `lrint*`（仅头文件内联函数），
  因此只需更新 sysroot 两份头文件、**不需要重编四套 `libc++.a`**；不改现有 ABI，未用到这三类重载的已发布程序不受影响，曾静默链入陷入桩的 C++ 程序需重编。
- **C++ 看到的 `pthread_t` 与 C 不一样宽**。musl 给 C++ 的 `pthread_t` 是 `unsigned long`（为了能比较、作键），在 musl
  支持的平台上与指针一样宽；WALI 上 `long` 64 位、指针 32 位，libc++ 调 `pthread_self()`、`pthread_join()` 时签名对不上
  （同上，链接出桩）。`patches/wali-musl-cxx-pthread-t.patch` 改为指针宽度，C 不受影响。
- **没有线程取消**。musl 的 `pthread_cancel()` 要汇编写的取消点（`__cp_begin` 等），wasm 上没有，链接不上。FFmpeg 的
  configure 用自己写的声明检查它，签名不对，wasm-ld 链接成桩，检查反而通过；`patches/ffmpeg-configure-pthread-cancel.patch`
  改用 `<pthread.h>` 的原型。
- **`llvm-strip` 会去掉 `target_features`**。不带参数的 strip 去掉所有自定义段，`tools/prepare-wasm.mjs` 就不知道程序用了 SIMD、
  异常处理，Binaryen 读入时报错（`hasBulkMemoryOpt` 的断言）。strip 时加 `--keep-section=target_features`。
- **C 程序里的 setjmp 不一定要 Asyncify**。只在库内部 setjmp/longjmp 的代码（如 libvpx 的错误处理）可以用 WebAssembly
  的异常实现：`-mexception-handling -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh` 编译，再链接
  `tools/toolchain/ffmpeg/sjlj.c`（三个运行时函数和 `__c_longjmp` 标签）。用旧的异常编码（`try`/`catch`），Node 22 和三种
  浏览器都支持，prepare-wasm 的信号检查也认得；程序就不再导入 `wali.setjmp`，不必过 Asyncify。只在 libvpx 上验证过；
  从信号 handler 里 longjmp 的程序（bash、BusyBox ash）仍用 h5box 的 setjmp（Asyncify），没有试过换。
- **校验值与源码目录名有关**。curl、tlsproxy、git-remote-http 里用 CMake 编的部分把源码的路径编进了断言信息，
  `GIT_SRC`、`CURL_SRC` 换个目录名字节就变。比对校验值时用同样的目录名（文档里的值是 `GIT_SRC=src-fresh` 的结果）。
