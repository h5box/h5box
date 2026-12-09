# 盒内 C 编译器探索（`@yowasp/clang` 在盒内 Node 上）

> 现状（2026-11-27 调研，原型与基准脚本见 [prototypes/inbox-cc/](../prototypes/inbox-cc/README.md)，不接构建、不进程序包）：项目所有者 11-27 定**最小可用版先不做**（盒内不做 C/Rust 编译器，[status.md](status.md)）。
>
> 总体结论：盒内 Node 现已实现 `wasm_web_api`（`src/nodejs/bindings/index.ts`），未改动 `@yowasp/clang@22.0.0-git20695-13`（实为 LLVM 22.1.6）+ `binaryen` 可直接跑通，热编译与原生持平；但下载 ~28.3 MiB（解开 ~114 MiB，未含 sysroot；Tier 1 C sysroot 预计另增 ~2–4 MiB）、调用期峰值 RSS 增量 +522–655 MiB、每进程冷启 ~2.3–2.7 s，且缺工作站导出的 WALI sysroot。**定位取舍**：仅适合作为默认关闭的按需可选扩展（重启产品化时可评估打为独立可选 `.h5img` 镜像层，按需 Range 下载与 Cache API 缓存），面向 `< 20–50 KLOC` 的小中型 C 工具、教学与少量文件的纯 C Python 扩展，不适合进默认镜像、BusyBox 或大型 C++ 工程，也不替代盒外工具链（[toolchain.md](toolchain.md)）。

## 上游机制与许可坑

`@yowasp/clang` 及其依赖不在本仓内，以下上游事实与合规坑无法从本仓代码推出：

- **实例化与内存 VFS 机制**：不走 `node:wasi`，而是经 `jco` 将 LLVM 多合一二进制（含 `clang`/`clang++`/`wasm-ld`/`ar`/`nm`/`objdump`/`strip` 等）转译为 WASI Preview 2 组件（`gen/llvm.core.wasm` + `gen/llvm.core{2,3,4}.wasm` 垫片），由打包在 `gen/bundle.js` 的 `@yowasp/runtime`（`wasi-virt.js`）提供纯 JS 内存 VFS；Node 下用 `node:fs/promises` 读出文件后包成 `new Response` 走 `WebAssembly.compileStreaming`（即前文 `wasm_web_api` 绑定与下文预加载收齐 71 MiB 的来源）。每次 `runClang` 先调 `clang -###` 再顺序实例化 `clang -cc1` 与 `wasm-ld`（一次编链跑 **3 次** Wasm 实例），且**每次执行都用 `gen/llvm-resources.tar` 覆写虚拟 `/usr`**。编出的 `wasm32-wasip1` 程序当年实测经 `node:wasi` 可跑（12.8 ms；内核现已支持直跑 `wasip1`，见 [wasi.md](wasi.md)）。
- **上游 npm 许可元数据错误（分发必避坑）**：`@yowasp/clang@22.0.0-git20695-13` 的 npm `package.json` 错标 `"ISC"` 且 `files` 未含 `LICENSE.txt`；查核仓库 `YoWASP/clang` `LICENSE.txt` 与 `npmjs/README.md` License 一节，实际为 **Apache-2.0**（基于 LLVM 的 `Apache-2.0 WITH LLVM-exception`）。实际分发不得轻信 npm 字段，必须附 Apache-2.0 与 LLVM 许可原文。
- **全链许可与 UAPI 边界**：编译器与预处理链全部为宽松许可（无 copyleft）——`@yowasp/runtime@11.0.67`（ISC）、`nanotar`（MIT）、`@bytecodealliance/jco` 适配层（`Apache-2.0 WITH LLVM-exception`）、未裁减的 `wasi-libc`（`Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT`，含 musl/cloudlibc/musl-fts/dlmalloc）、`binaryen@132.0.0`（Apache-2.0）。若进一步分发工作站 sysroot 中的 Linux 6.18.63 UAPI 头文件，其许可为 **`GPL-2.0-only WITH Linux-syscall-note`**（用户态引用不传染，但分发头文件包本身须附 GPL-2.0 原文与 `Linux-syscall-note` 并核对仓库源码附带政策）。

## WALI 目标兼容、版本差与集成坑

经 [prototypes/inbox-cc/probe-target.mjs](../prototypes/inbox-cc/probe-target.mjs) 探测，`@yowasp/clang@22.0.0-git20695-13` 实际源码为 **LLVM 22.1.6**（`YoWASP/llvm-project@a8982d30`，开 `+assertions`），注册目标 `wasm32`/`wasm64`，原生支持 `wasm32-unknown-linux-muslwali`（`__wali__=1`、`long` 64 位、指针 32 位、`long double` binary128、`__int128` 均正确），`-pthread -fPIC` 产出的 9 项 `target_features` 与工作站 LLVM 23.1.4 编出的 `tests/programs/bin/musl-hello.wasm` 完全一致；对照 `tools/toolchain/check-dl.py` 的 7 项默认行为（含 `-fwasm-exceptions` 默认旧 `try`/`catch` 编码），除下述第 1 项外其余 6 项均与 23.1.4 一致。另经 11-27 手工实测确认：支持 `-mextended-const`（wasi-sdk 34 builtins 需要），侧模块 SJLJ 降级（`-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh`）亦产出 `try`，且与 `wali-cc` 同有 `lrint`/`lround*` 内建 32 位 `long` 签名错配（仍须带 6 个 `-fno-builtin-lrint/lround*`）。集成仍有以下 **5 处必踩坑**：

1. **`-fwasm-exceptions` 不自动搜 `lib/wasm32-linux-muslwali/eh`**：LLVM 23 才在 `WebAssembly.cpp` 新增 `GetCXXExceptionsDir()`；22.1.6 包装链接可执行文件须显式加 `-L<sysroot>/lib/eh`。
2. **`wasm-ld -shared` 吐不稳定告警**：`-shared` 与 `--unresolved-symbols=import-dynamic` 在 22.1.6 输出 `not yet stable` 告警（LLVM 23 `d063eeb4` 移除），会撞 `-Werror` 与 `check-dl.py` 的无告警检查；22.1.6 亦缺 LLVM 23 `lld/wasm` 的 TLS-base GC 修复（`2c70d35e`）。
3. **编死 `-DCLANG_RESOURCE_DIR=/usr` 且覆写 `/usr`**：WALI 的 `libclang_rt.builtins.a` 无法直接放入 `files.usr`，须传 `-resource-dir=/wali-res`（附精简内建头，建议直接抽 `@yowasp/clang` 自带 22.1.6 子集防 23/22 头不匹配）或 `-nodefaultlibs` 显式传入；另 `runClang` 的 `-###` 解析会拦截 `-print-libgcc-file-name` 等查询吐到 stderr，此类查询须改调 `runLLVM`。
4. **`tools/prepare-wasm.mjs` 的 `.ts` 依赖与自动预处理**：它仍从 `../src/wasm/module.ts` 导入 3 个 `SIGNAL_*` 字符串常量。盒内 Node 现已支持按需加载 `/usr/lib/h5box/node-amaro.js`（~3.7 MB，`src/nodejs/lib.ts`）擦除 `.ts`（缺该文件报 `ERR_NO_TYPESCRIPT`），但为 3 个常量拉入 3.7 MB `amaro` 或在无 `amaro` 镜像失败均不划算，盒内复用前应拆成纯 `.mjs` 或打包（原型 `demo.mjs`/`bench.mjs` 即如此绕过）。盒内 `wali-cc` 包装还须在链接后自动调 `prepare-wasm`：运行时动态装载器（`src/runtime/dl.ts`）拒绝未预处理 `.so`，含 `fork`/`vfork`/`setjmp` 的可执行文件须过 Asyncify，全部可执行文件也须补循环头与原子等待后的信号检查。
5. **LLVM 22.1.6 混链工作站 23.1.4 sysroot 未实测**：核对上游 `Wasm.h`/`WasmRelocs.def`（wasm32 目标格式与 `dylink.0` 无破坏改动，唯一新增重定位仅用于 wasm64）与 `libc++` 文档（23.1.4 官方支持 Clang 21–23），且静态归档不含 LTO bitcode，理论上可混用，但未在拿到 sysroot 后实测（尤其是 `libc++` 异常/模板边界与 wasi-sdk 34 builtins 链接）。

## 体积、速度与内存实测

> 口径：全部测于 **2026-11-27**（当时仓库树），Ubuntu 24.04 云端容器，宿主 Node v22.23.5 vs 盒内 Node v26.13.1（`--js-executables`），峰值 RSS 按每进程独立 `wait4` `ru_maxrss` 量测（盒内 `process.memoryUsage()` 仅反映 JS 堆、无 `performance.memory` 的浏览器仍报 0，均不含 Wasm/原生 RSS；空盒+node 基线 303.2 MiB / 1,407 ms）。[prototypes/inbox-cc/bench.mjs](../prototypes/inbox-cc/bench.mjs) 复现宿主 vs 盒 `--mount ro` 的 C/C++/11 文件与 `envsubst`/`column`/`curl` 无 `-O` Asyncify 计时，[demo.mjs](../prototypes/inbox-cc/demo.mjs) 复现无 libc 端到端编链与运行；其余项（`ru_maxrss`、`--copy`、单文件函数扩展、`toolbox.c` 暖编、`unzip`/`grep`/`jq` 与 `-O` Asyncify）为当日同环境额外脚本量测。

### 体积拆解

`@yowasp/clang@22.0.0-git20695-13` tarball **27.0 MB**（25.75 MiB；解开 100 MiB / 104.4 MB）：`gen/llvm.core.wasm` **71.02 MiB**（gzip-9 **21.60 MiB**，因上游开 `-DLLVM_ENABLE_ASSERTIONS=ON` 且打包十余个 LLVM 工具）、`gen/llvm-resources.tar` **28.26 MiB**（gzip-9 **4.07 MiB**，2,345 文件，其中 Clang 内建头原占 **8.04 MiB**［大头为 x86/ARM/PPC/RISC-V/CUDA 等多架构头，剔除后预计 **< 200 KB**，说明 `-resource-dir` 必须裁减］，整体 ~99% 为 WASI `libc++`/wasi-libc 与非 wasm 架构头，对 WALI 无用）、胶水与垫片 0.28 MiB（gzip-9 ~0.04 MiB）；另加 `binaryen/index.js` **14.16 MiB**（gzip-9 **2.51 MiB**）。不含 sysroot 合计下载 **~28.3 MiB**（~29.6 MB）、解开 **~114 MiB**（~119 MB）（加 Tier 1 C sysroot 预计另增 **~2–4 MiB** 下载）。仅裁 WASI 资源最多省 4 MiB 下载，大头仍在 `llvm.core.wasm`。

### 编译速度与内存（宿主原生 Node vs 盒内 Node）

| 场景 | 冷启动（加载+首编） | 暖编译（同进程） | 峰值 RSS（盒内含 303 MiB 基线） | Wasm 线性内存峰值 |
| --- | --: | --: | --: | --: |
| `hello.c`（wasip1）：宿主 / 盒 `--mount ro` / 盒 `--copy` | 1,455 / 2,285 / 2,678 ms | 179.4 / **174.3** / 141.9 ms | 475.9 / **825.3**（+522）/ **958.2**（+655）MiB | 22.3 MiB |
| C++ STL `-O2 -fno-exceptions`（wasip1）¹：宿主 / 盒 `--mount ro` | 7,237 / 8,035 ms | 3,859 / **3,842** ms | 485.4 / **940.8**（+638）MiB | 56.3 MiB |
| 单文件 `-O2` 扩展（盒 `--mount ro`）：200（29 KB）/ 1,000（147 KB）/ 3,000 函数（448 KB） | — | 3.56 / 16.99 / **61.96 s**（宿主 3.63 / 15.79 / 57.25 s） | — | 33.3 / 86.2 / **218.5 MiB** |
| 11 个 `.c` 分编再链 `-O2`：同进程暖编 / `make` 逐文件起新 `node` | — | **997 ms**（83 ms/单元，宿主 923 ms）/ ~28–33 s（估算） | 并发 `-j4` 易撞 OOM / Chromium 每页 Wasm 内存限制 | ~25 MiB |

- ¹ 上游编 WASI `libc++` 设了 `-DLIBCXX_ENABLE_EXCEPTIONS=OFF`，不加 `-fno-exceptions` 宿主与盒内均报缺 `__cxa_allocate_exception`/`__cxa_throw`。
- **冷启多 ~0.8–1.2 s 的来源与 RSS 增量**：经 SAB 读 71 MiB wasm（331 vs 51 ms）+ 28 MiB tar（117 vs 22 ms）+ `Response`/拷贝与 `parseTar` 2,345 文件（preload 1,357 vs 608 ms，未预热约 2.0–2.8 s）；`WebAssembly.compile` 与宿主持平（367 vs 369 ms）。`--mount ro` 峰值 RSS 增量 +522 MiB 相对宿主增量 +450 MiB 多约 70 MiB，来自 `wasm_web_api` 收齐 71 MiB 字节与内核 VFS 读取缓冲；`--copy` 进 MemFS 再多驻留 ~133 MiB（MemFS 驻留 104 MB 原文件）。
- **无 libc WALI 端到端实证（2026-11-27 树，`demo.mjs`）**：盒内编链 + `prepare-wasm -O` + 装进 `/usr/bin/inbox-*`（`toolbox` 装 `/usr/local/bin/toolbox`）原生跑通 `hello`、`jmp`、`procs`（编链 1.40–3.52 s、预处理 0.13–1.10 s）与 `toolbox`（当时 74 KB 源 + 25 KB `wali.h` 头：同进程暖编 `-O0` 2.71 s / `-O1` 7.23 s / `-O2` 6.96 s，Wasm 内存 ~40 MiB；`demo.mjs` 批编 `-O2` 10.95 s、`prepare-wasm -O` 5.11 s、终产物 85.7 KB vs 当时仓库 85.3 KB；后 `jmp.c`/`toolbox.c` 在主干有增补，此处为 11-27 基线），4 项的导入/导出/内存（`shared, min 5, max 32768`）/函数表/`target_features` 与当时仓库件完全一致；体积多 +0.5%–+8% 因虚拟 FS 无 `wasm-opt` 自动优化（宿主 `build-programs.mjs` 会经 `PATH` 触发 `wasm-opt`）及 LLVM 版本差。

### 盒内 `prepare-wasm` Asyncify 实测（`demo/apps/*.wasm`，`--force`）

| 二进制（已含 musl） | 输入 | 盒内耗时（无 `-O` / `-O`） | 宿主耗时（无 `-O` / `-O`） | 盒内峰值 RSS（含 303 MiB 基线） |
| --- | --: | --: | --: | --: |
| `envsubst.wasm`（musl-hello 级） | 56.9 KiB | **2.10 s** / 4.78 s | 2.33 / 4.90 s | 634 / 668 MiB（宿主 213 / 231） |
| `column.wasm` / `unzip.wasm` | 175.9 / 362.7 KiB | **5.01**（`-O` 12.59）/ **6.12 s** | 4.93（12.62）/ 6.17 s | 666（`-O` 703；宿主 223 / 218）/ 688（宿主 264）MiB |
| `grep.wasm`（PCRE2/DFA 密集分支） | 653.8 KiB | **72.31 s** | 82.69 s | 681 MiB（宿主 249） |
| `jq.wasm` / `curl.wasm`（BusyBox 级） | 1,017 / 1,460 KiB | **21.06** / **40.72 s**（`-O` **96.75 s**） | 20.78 / 41.08（96.83）s | 641（宿主 234）/ **729**（`-O` 721；宿主 284 / 307）MiB |

盒内 Binaryen CPU 速度与宿主 **1.0× 持平**（仅多 ~1.4–2.1 s 加载 `binaryen/index.js`），1.46 MiB 未 OOM。小程序（~57 KiB）不带 `-O` 2.1 s 可用；BusyBox/curl 级或密集控制流（`grep`）不实用。**两个减负边界**：① 共享库 `.so` 侧模块不链 `libc.a`，默认不走 Asyncify（仅做弱定义就地绑定、C++ 异常标签改导入、`side_depth` 帧计数与循环头/原子等待后信号检查，见 `tools/prepare-wasm.mjs`）；② 当前 `h5box-toolchain:sc3` 已将 `posix_spawn`/`system`/`popen` 改为 `wali.SYS_h5box_spawn`，不直接调 `fork`/`vfork`/`setjmp` 的程序不再过 Asyncify（[toolchain.md](toolchain.md)）。

## 工程边界、Sysroot 分档与架构取舍

- **规模门槛与用例适配度**：
  - **高（可行）**：AI agent 写小 C 工具（单文件至几十个文件、`< 20–50 KLOC`，如 `toolbox`/小 CLI；冷编 3–5 s、常驻暖编 `< 1 s`，`-O0` 秒级、Asyncify 2–6 s，产物可直接作盒内命令运行）；浏览器内 C / 系统编程（`fork`/`pipe`/信号）教学实验（`-O0` + 不带 `-O` Asyncify 仅 2–5 s，无需服务器）。
  - **中（有明确前提）**：`pip install` 轻量纯 C sdist（几个到十几个 `.c`、无外部 C 库依赖）——可行前提之一是 `.so` 侧模块**不链 `libc.a`** 且默认不走 Asyncify，另须维护 Python 头文件、自动 `prepare-wasm` 的 `wali-cc` 与常驻编译守护进程；含 C++/Fortran/meson/cmake/外部 C 库的大包（`numpy`/`pandas`/`lxml`/`matplotlib`）仍走工作站预编 wheel（[toolchain.md](toolchain.md#c-扩展)）。
  - **低（不做）**：盒内自编 BusyBox / git / 大型 C++ 工程——数百文件单线程编译需数分钟、内存逼近 1 GiB 且 Asyncify 41–97 s，远不如盒外工作站预编译。
- **多文件构建必须做常驻编译守护进程且禁并发**：每进程冷启 ~2.3–2.7 s 且单实例 RSS 增 522–655 MiB（若同进程放 `binaryen` 再增 200–400 MiB，宜分步进程释放）。桌面浏览器标签页单实例可承受，但对 `make`/`pip` 每文件 `fork+exec` 调 `cc` 的场景，必须改为常驻后台 `node` 经 Unix 套接字接任务 + 极轻量原生 WALI 客户端 `/usr/bin/cc`（把每文件摊到 ~80–180 ms），同时禁止 `make -j4` 等并发拉起多编译器 Worker（会迅速触发 OOM 或 **Chromium 每页 Wasm 内存限制**）。
- **Sysroot 分档（重启时须从工作站 `h5box-toolchain:sc3` 导出，源路径见 `tools/toolchain/Dockerfile`）**：
  - **Tier 1（最小 C：POSIX + pthreads + `dlopen`，预计另增下载 ~2–4 MiB）**：`wali-musl` 头文件与静态库/CRT（`libc.a` 约 1.55 MB，MIT）+ `compiler-rt` builtins 与 `wali_rt.o`（`Apache-2.0 WITH LLVM-exception` / MIT）+ 精简 Clang 内建头（剔除多架构头后预计 `< 200 KB`）+ 可选 Linux 6.18.63 UAPI 头文件（`GPL-2.0-only WITH Linux-syscall-note`）。
  - **Tier 2（C++ 与共享库/异常，按需）**：`include/c++/v1/`（同规模约 12 MiB 原始）+ 无异常 `lib/{libc++,libc++abi}.a`；共享库与 `-fwasm-exceptions` 另需 `lib/pic/{libc++,libc++abi}.a` 与 `lib/{eh,pic/eh}/{libc++,libc++abi,libunwind}.a`（四套全带体积大，须按需拆包）。
  - **Tier 3（`pip install` 纯 C sdist，按需）**：`demo/apps/python3-lib.tar.gz` **不含** `Python.h` 与 `config-3.14-*`（`tools/toolchain/build-python.sh` 将它们连同 `_sysconfigdata_*.py` 另打进不入盒的 `python3-dev.tar.gz`，盒内 `_sysconfigdata__linux_wasm32-linux-muslwali.py` 中 `INCLUDEPY=/usr/include/python3.14`、`CC=wali-cc`、`LDSHARED=wali-cc -shared -Wl,--strip-debug`，PSF-2.0）；侧模块用 `setjmp` 另需 `tools/toolchain/ffmpeg/sjlj.c`（`Apache-2.0 OR MIT`）；图形程序才需 `webgpu/webgpu.h`（BSD-3-Clause）。

## 未测项与待拍板项（11-27 暂缓，重启时再定）

- **未实测项（立项首验门）**：① 工作站实际导出并量测各档 sysroot 文件数与体积；② 用 `@yowasp/clang` 22.1.6 实测链接工作站 23.1.4 `libc.a` + `libclang_rt.builtins.a` 跑通 `tests/programs/musl/{hello,dl}.c` 与 `check-dl.py`；③ 浏览器（Chromium / Firefox）实测峰值内存与编译耗时（上文全部数字均测自 Node 宿主）。
- **待拍板 4 项**：
  1. **LLVM 版本路线**：接受现成 `@yowasp/clang`（22.1.6，`+assertions`，带 28 MiB 无用 WASI 资源）混接 23.1.4 sysroot，还是在工作站自编精简 LLVM 23.1.4 Wasm（关断言、去多余工具与 WASI 资源、消除版本差）？
  2. **体积、内存预算与打包形态**：按需下载 ~28.3 MiB（解开 ~114 MiB，未含 sysroot；Tier 1 C sysroot 预计另增 ~2–4 MiB 下载）、调用期峰值 RSS ~825–960 MiB（需开 `--js-executables`）是否可接受；重启产品化时是否打为独立可选 `.h5img` 镜像层（按需 Range 下载与 Cache API 缓存）？
  3. **首版范围**：仅 Tier 1 纯 C，还是同时带 C++（Tier 2）或 Python sdist 头文件（Tier 3）？
  4. **Linux UAPI 头文件分发**：可选包是否携带 `GPL-2.0-only WITH Linux-syscall-note` 头文件（附许可与源码说明），还是只带纯 MIT 的 `wali-musl` 头文件（牺牲少量依赖 `<linux/*.h>` 的程序）？
