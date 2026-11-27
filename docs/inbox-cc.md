# 盒内 C 编译器探索（`@yowasp/clang` 在盒内 Node 上）

> 探索分支 `explore/inbox-cc`（2026-11-27，不连工作站、不进程序包与构建）。演示与基准脚本在 [prototypes/inbox-cc/](../prototypes/inbox-cc/README.md)。

## 结论摘要

项目所有者 11-27 定：最小可用版先不做，以后再说（第六节要拍板的事项都留到以后要做时再定）。

| 问题 | 结论 | 关键证据 |
| --- | --- | --- |
| **能不能跑** | **能**（需补齐盒内 Node 的 `wasm_web_api` 绑定，已单独立项修复） | 修复前因 `WebAssembly.compileStreaming` 拒绝盒内 undici `Response` 报 `ERR_INVALID_ARG_TYPE`；修复后未改动的 `@yowasp/clang@22.0.0-git20695-13` 在盒内 Node 直接跑通，热编译速度与宿主原生几乎一致（174 ms vs 179 ms），峰值 RSS 825–958 MiB（相对空盒+node 基线 303 MiB 增量约 +522–655 MiB） |
| **能不能出盒内可跑程序** | **无 libc 路径已实证跑通；完整 libc/C++ 路径缺工作站 sysroot 包** | `@yowasp/clang`（实为 LLVM 22.1.6）原生认识 `wasm32-unknown-linux-muslwali`；已在盒内用它 + `binaryen` 编译、预处理（含 Asyncify 与信号检查）并装进 `/usr/bin` 运行了 `hello`、`jmp`、`procs`、`toolbox` 四个无 libc 程序，导入/导出/内存/函数表与仓库预编译件 100% 一致。`tools/prepare-wasm.mjs` 因导入 `.ts` 在盒内报错，去掉 `.ts` 导入即可直接跑 |
| **差什么** | 1. 工作站导出的 WALI sysroot（`wali-musl`、UAPI 头文件、`compiler-rt` + `wali_rt.o`，C++ 另加 `libc++` 系列）<br>2. 盒内 `wali-cc` 包装（含 `-resource-dir`、LLVM 22 `-fwasm-exceptions` 显式 `-L.../eh`、自动调 `prepare-wasm`）<br>3. 多文件构建需常驻编译守护进程，避免每文件冷启动 ~2.3–2.7 s | 详见第 2、3 节 |
| **值不值** | **作为按需下载的可选扩展值，进默认镜像或替代盒外工具链不值** | 首次下载约 29.5 MiB gzip（`@yowasp/clang` 27 MB + `binaryen` 2.5 MB，未含 sysroot），解开 ~119 MiB，峰值内存 ~825–960 MiB。适合 agent 写小 C 工具、教学/算法实验与少量文件的轻量 Python C 扩展；不适合 BusyBox 或大型 C++ 工程 |

---

## 许可核查（使用前已读原文）

| 组件 | 查核位置与原文 | 备注 |
| --- | --- | --- |
| `@yowasp/clang@22.0.0-git20695-13` | 仓库 `YoWASP/clang` 的 `LICENSE.txt` 与 npm 包说明 `npmjs/README.md` 的 License 一节：**Apache-2.0**（基于 LLVM） | **上游打包瑕疵**：npm `package.json` 的 `license` 字段写 `"ISC"`，且 `files` 列表未包含 `LICENSE.txt`。实际分发必须附 `Apache-2.0` 与 LLVM 许可原文 |
| LLVM / Clang / LLD | `llvm/llvm-project` `LICENSE.TXT`：**Apache-2.0 WITH LLVM-exception** | 含其 `LICENSE.TXT` 载明的第三方宽松条款 |
| `@yowasp/runtime@11.0.67` | `YoWASP/runtime-js` `LICENSE.txt`：**ISC** | 已由 esbuild 打包进 `gen/bundle.js` |
| `nanotar` | npm 元数据：**MIT** | 已打包进 `gen/bundle.js` |
| `@bytecodealliance/jco` 适配层 | npm 元数据：**Apache-2.0 WITH LLVM-exception** | 对应 `gen/llvm.core{2,3,4}.wasm` |
| `wasi-libc`（在 `llvm-resources.tar` 中） | `WebAssembly/wasi-libc` `LICENSE`：**Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT**（含 `musl` MIT、`cloudlibc` BSD-2-Clause、`musl-fts` BSD-3-Clause、`dlmalloc` CC0） | WALI 模式下不链接它，但未裁减原包内仍携带 |
| `binaryen@132.0.0` | `node_modules/binaryen/LICENSE`：**Apache-2.0** | 盒内跑 `prepare-wasm` 所需 |

以上编译器与预处理链全部为宽松许可（无 copyleft）。若进一步分发工作站 sysroot，其中 Linux UAPI 头文件为 `GPL-2.0-only WITH Linux-syscall-note`（见第 3 节）。

---

## 一、跑得起来吗

### 1.1 实例化方式

`@yowasp/clang` **不走 `node:wasi`**。从 `package.json` 与 `gen/bundle.js` 源码确认：
- 上游用 `jco new --wasi-command` 将 LLVM 多合一二进制（`llvm-driver`，内含 `clang`、`clang++`、`wasm-ld`、`ar`、`ranlib`、`nm`、`objcopy`、`objdump`、`readobj`、`size`、`strip`、`dwarfdump`、`c++filt`、`symbolizer`）封装成 WASI Preview 2 组件，再用 `jco transpile` 编成 `gen/llvm.core.wasm`（主程序）+ `gen/llvm.core{2,3,4}.wasm`（WASI 适配与垫片）。
- 运行时由打包在 `gen/bundle.js` 内的 `@yowasp/runtime` 提供纯 JS 内存虚拟文件系统（`wasi-virt.js`）：Node 环境下用 `node:fs/promises` 读 `file:` URL、包成 `new Response(data, { headers })`，若存在 `WebAssembly.compileStreaming` 则走流式编译，并把 `gen/llvm-resources.tar` 解到内存树，每次调用覆写虚拟根下的 `/usr`。
- `runClang` 在 JS 侧先调 `runLLVM(['clang', '-###', ...])` 解析命令行，再顺序实例化执行 `clang -cc1` 与 `wasm-ld`（因此一次编译加链接共运行 3 次 Wasm 实例）。
- 编译产出的 `wasm32-wasip1` 程序可在盒内直接经 `node:wasi` 运行（实测输出 `hello from yowasp clang!`，退出码 0，耗时 12.8 ms）。

### 1.2 盒内首次运行失败与归类

在 `main`（`b0de0d0`）上直接于盒内 `/usr/bin/node` 运行 `@yowasp/clang` 编译 `hello.c`，**立刻失败，报错原文**：

```text
TypeError: The "source" argument must be an instance of Response or an Promise resolving to Response. Received an instance of Response
    at node:internal/wasm_web_api:24:13 {
  code: 'ERR_INVALID_ARG_TYPE'
}
```

- **归类**：**Node 运行时缺口**（非内核缺口，也未触及资源上限）。
- **根因**：`src/nodejs/bindings/index.ts` 将 `wasm_web_api` 留成空桩 `() => ({ setImplementation() {} })`，`src/nodejs/bootstrap.ts` 则把 `WebAssembly.compileStreaming` / `instantiateStreaming` 直接转给宿主。于是盒内代码用盒内 undici 构造的 `new Response(...)` 被送进宿主的 `compileStreaming`——Node 宿主下被宿主自己的 `node:internal/wasm_web_api` 拒收（浏览器下同样会被宿主 Web IDL 拒收）。
- **处置**：已在分支上单独提交修复（在 `src/nodejs/bindings/index.ts` 实现 `wasm_web_api` 绑定并挂接 `lib/internal/wasm_web_api.js`，在 `tests/integration/nodejs.test.ts` 新增回归测试）。修后未改动的 `@yowasp/clang` 直接在盒内跑通，**没有发现其他运行时或内核缺口**。

### 1.3 体积拆解

`@yowasp/clang@22.0.0-git20695-13` 的 npm tarball 为 **27.0 MB（26 MiB）**，解开 **104.4 MB（100 MiB，9 个文件）**：

| 文件 / 目录 | 原始体积 | gzip-9 体积 | 说明 |
| --- | ---: | ---: | --- |
| `gen/llvm.core.wasm` | 71.02 MiB | 21.60 MiB | Clang + LLD + LLVM 工具多合一（上游构建开了 `-DLLVM_ENABLE_ASSERTIONS=ON`） |
| `gen/llvm-resources.tar` | 28.26 MiB | 4.07 MiB | 2,345 个文件，有效负载 26.49 MiB（细项见下） |
| `gen/bundle.js` | 0.24 MiB | 0.02 MiB | `@yowasp/runtime` + `jco` 胶水 + `nanotar` |
| `gen/llvm.core{2,3,4}.wasm` 等 | 0.04 MiB | ~0.02 MiB | WASI 适配垫片、元数据 |
| 另：`node_modules/binaryen/index.js` | 14.16 MiB | 2.51 MiB | 盒内跑 `prepare-wasm` 必需 |

`gen/llvm-resources.tar` 内部拆解（**其中约 99% 对 WALI 无用**）：
- `include/c++`（WASI libc++ 头文件，1,679 个文件）：11.93 MiB
- `include/*`（clang 内建头，295 个文件，大头是 x86/AVX/ARM/PPC/RISC-V/CUDA/HIP 头文件）：8.04 MiB
- `lib/wasm32-wasip1`（wasi-libc + WASI `libc++.a`，30 个文件）：5.63 MiB
- `include/wasm32-wasip1`（206 个文件）：0.37 MiB
- `lib/wasm32-unknown-wasip1`（WASI compiler-rt，2 个文件）：0.30 MiB
- `share/libc++`（C++20 模块源码，133 个文件）：0.22 MiB

### 1.4 速度与峰值内存（宿主原生 Node vs 盒内 Node）

测试环境：Ubuntu 24.04 云端容器，宿主 Node `v22.23.5`，盒内 Node `v26.13.1`（`demo/rootfs.h5img` + `--js-executables`）。峰值内存按每进程独立 `wait4` 的 `ru_maxrss` 量测（盒内 `process.memoryUsage()` 在 Node 宿主上无 `performance.memory`，报 0）。

| 场景 | 冷启动（含加载+首编） | 热编译（同进程第 2 次） | 总墙上时间 | 峰值 RSS | 产物字节 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 基线：空盒 + `/usr/bin/node -e "console.log('ok')"` | — | — | 1,407 ms | 303.2 MiB | — |
| 宿主原生 Node：`hello.c`（wasip1） | 1,455 ms | 179.4 ms | 1,748 ms | 475.9 MiB | 17,796 B |
| 盒内 Node（`--mount ro`）：`hello.c`（wasip1） | 2,285 ms | 174.3 ms | 4,138 ms | **825.3 MiB**（+522 MiB） | 17,796 B |
| 盒内 Node（`--copy` 进 MemFS）：`hello.c`（wasip1） | 2,678 ms | 141.9 ms | 4,858 ms | **958.2 MiB**（+655 MiB） | 17,796 B |
| 宿主原生 Node：C++ STL `-O2 -fno-exceptions`（wasip1） | 7,237 ms | 3,859 ms | 11,224 ms | 485.4 MiB | 606,437 B |
| 盒内 Node（`--mount ro`）：C++ STL `-O2 -fno-exceptions` | 8,035 ms | 3,842 ms | 13,657 ms | **940.8 MiB**（+638 MiB） | 606,437 B |

> 注：C++ STL 若不加 `-fno-exceptions`，无论宿主还是盒内都报：
> `wasm-ld: error: /tmp/a-62bf3f.o: undefined symbol: __cxa_allocate_exception` / `__cxa_throw`（上游编 WASI `libc++` 时设了 `-DLIBCXX_ENABLE_EXCEPTIONS=OFF`）。

**预加载耗时拆解**（为何盒内冷启动比宿主多 ~0.8–1.2 s）：
- 读 `llvm.core.wasm`（71 MiB）：宿主 51.2 ms vs 盒内（经 SAB 通道）331.1 ms
- 读 `llvm-resources.tar`（28 MiB）：宿主 22.1 ms vs 盒内 116.6 ms
- `WebAssembly.compile(wasm)`：宿主 369.3 ms vs 盒内 367.4 ms（完全一致）
- `@yowasp/clang` 完整 preload（含 `Response`/`TransformStream` + `wasm_web_api` 拷贝 + `parseTar` 解 2,345 个文件）：宿主 608 ms vs 盒内 1,357 ms（未预热文件缓存时约 2.0–2.8 s）
- 峰值 RSS 增量 +522 MiB（`--mount ro`）相对宿主 +450 MiB 多约 70 MiB，来自 `wasm_web_api` 流式收齐 71 MiB 字节与内核 VFS 读取缓冲；`--copy` 进 MemFS 再额外占 ~133 MiB（MemFS 驻留 104 MB 原文件）。
- `llvm.core.wasm` 自身 Wasm 线性内存峰值：`hello.c` 22.3 MiB、C++ STL 56.3 MiB、3,000 函数（448 KB 单文件 `-O2`）218.5 MiB。

---

## 二、能产出盒子能跑的程序吗

### 2.1 对 `wasm32-unknown-linux-muslwali` 的支持与 LLVM 22 vs 23.1.4 差异

实测 `clang --version` 与 `-print-targets`：
- 实际编译器版本：`clang version 22.1.6 (https://codeberg.org/YoWASP/llvm-project a8982d303c49a9e9f0ec66fd2ab6de2180f58ccc)`，`Build config: +assertions`（npm 版本号标 `22.0.0-git20695-13`，实际源码为 22.1.6 分支）。
- 注册目标：`wasm32`、`wasm64`。
- **原生认识 `wasm32-unknown-linux-muslwali`**：`-dM -E` 实测确认 `__wali__=1`、`__linux__=1`、`__wasm32__=1`、`__SIZEOF_LONG__=8`、`__SIZEOF_POINTER__=4`、`__SIZEOF_SIZE_T__=4`、`__SIZEOF_LONG_DOUBLE__=16`（`__LDBL_MANT_DIG__=113`，binary128）、`__SIZEOF_INT128__=16`。
- `-pthread -fPIC` 编译出的 `.o` 的 `target_features` 为：
  `+atomics, +bulk-memory, +bulk-memory-opt, +call-indirect-overlong, +multivalue, +mutable-globals, +nontrapping-fptoint, +reference-types, +sign-ext`
  ——**与工作站 LLVM 23.1.4 编出的 `tests/programs/bin/musl-hello.wasm` 的 9 项完全相同**；且实测支持 `-mextended-const`（`wasi-sdk 34` builtins 带此特性）。

**对照 `tools/toolchain/check-dl.py` 的 7 项 LLVM 默认值与已知绕法**：

| 检查项 | 工作站 LLVM 23.1.4 | `@yowasp/clang` 22.1.6 | 影响与绕法 |
| --- | --- | --- | --- |
| 默认 `-fvisibility=hidden` | 是 | **相同** | 沿用 `wali-cc` 的 `-fPIC` 加 `-fvisibility=default` |
| `-shared` 默认链 `crt1-reactor.o` 与 `--entry _initialize` | 是 | **相同** | 沿用 `-nostdlib -Wl,--no-entry` |
| `wasm-ld -shared` 拒绝未定义符号 | 是 | **相同**（`undefined symbol: ext_fn`） | 沿用 `-Wl,--unresolved-symbols=import-dynamic` |
| `wasm-ld -shared` 默认不导出 `__wasm_call_ctors` | 是 | **相同** | 沿用 `--export-if-defined=__wasm_call_ctors` 等 5 项 |
| 共享库弱定义既导入又导出 | 是 | **相同**（`ok.so` 同时导入导出 `my_weak`） | 沿用 `prepare-wasm` 的 `bindOwnWeak` |
| `-fwasm-exceptions` 默认旧编码（`try`/`catch`，非 `try_table`） | 是 | **相同**（`objdump -d` 实证 `06 40 try` / `07 catch 0`，无 `try_table`） | 与 Binaryen 132 Asyncify 及 h5box 兼容；SJLJ 侧模块 `-mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh` 亦实测产出 `try` |
| **`-fwasm-exceptions` 自动优先搜索 `lib/wasm32-linux-muslwali/eh`** | **是** | **不同（不搜索）** | LLVM 23 新增 `GetCXXExceptionsDir()`（对比 `clang/lib/Driver/ToolChains/WebAssembly.cpp` 确认）。22.1.6 包装脚本须在链接可执行文件时显式加 `-L<sysroot>/lib/eh` |
| `lrint` 内建库调用签名误用 32 位 `long` | 是 | **相同**（不加 `-fno-builtin-lrint` 时 `lrint` 导入类型为 `(f64)->(i32)`，加后为 `(f64)->(i64)`） | 沿用 `wali-cc` 的 6 个 `-fno-builtin-lrint/lround*` |

**其余 3 处版本/打包差异**：
1. `wasm-ld -shared` 与 `--unresolved-symbols=import-dynamic` 在 22.1.6 会输出告警 `wasm-ld: warning: creating shared libraries, with -shared, is not yet stable` 与 `dynamic imports are not yet stable`（LLVM 23 提交 `d063eeb4` 才移除），遇到 `-Werror` 或检查无告警的脚本（如 `check-dl.py` 的 `cxx_eh`）会受影响。
2. 22.1.6 不含 LLVM 23 `lld/wasm` 的 TLS-base GC 修复（提交 `2c70d35e`）。
3. `@yowasp/clang` 编死了 `-DCLANG_RESOURCE_DIR=/usr`，`runClang` 每次执行都会用 `llvm-resources.tar` 覆盖虚拟 FS 的 `/usr`，因此 WALI 的 `libclang_rt.builtins.a` 无法直接放入 `files.usr`，须通过 `-resource-dir=/wali-res`（把所需 clang 内建头一并放进 `/wali-res/include`）或 `-nodefaultlibs` 显式传入归档路径；另 `runClang` 的 `-###` 解析器会拦截 `-print-libgcc-file-name` 等查询参数并吐到 stderr，此类查询需直接调 `runLLVM`。

**LLVM 22.1.6 与工作站 LLVM 23.1.4 产物混用分析（未实测验证项已标明）**：
- 对比上游 `llvmorg-22.1.6` 与 `llvmorg-23.1.4` 的 `llvm/include/llvm/BinaryFormat/Wasm.h`、`WasmRelocs.def`：Wasm32 目标文件格式（`linking` v2、`dylink.0`）无破坏性变动；唯一新增重定位 `R_WASM_MEMORY_ADDR_LOCREL_I64`（27）仅用于 wasm64；新增原子内存序编码未在默认通用特征中启用。
- 对比 `libcxx/docs/index.rst`：LLVM 23.1.4 的 `libc++` 官方支持 Clang 21、22、23。
- 工作站 `libc.a`、`libclang_rt.builtins.a`、`libc++.a` 均为普通 wasm32 `.o` 归档（不含 LTO bitcode），因此**理论上** LLVM 22.1.6 的 `clang`/`wasm-ld` 可以链接工作站 23.1.4 导出的 sysroot。
- **但尚未实测**：在拿到工作站实际导出的 sysroot 包之前，**不能保证 0 问题**（特别是 `libc++` 23.1.4 头文件与 Clang 22.1.6 在异常/模板边界，以及 `wasi-sdk 34` builtins 与 22.1.6 `wasm-ld` 的实际链接），拿到包后第一步必须用 `tests/programs/musl/hello.c` 和 `check-dl.py` 用例实测。

### 2.2 不要 sysroot 的一路：盒内端到端实证（已跑通）

用 [prototypes/inbox-cc/demo.mjs](../prototypes/inbox-cc/demo.mjs) 照 `tools/build-programs.mjs` 的参数（`--target=wasm32-unknown-unknown -O2 -nostdlib -ffreestanding -fno-builtin -Iinclude` + 共享内存与函数表链接参数），**全程在盒内 `/usr/bin/node` 中**编译、`prepare-wasm`、写入 `/usr/bin/inbox-*` 并直接作为盒内原生 WALI 进程运行：

- **`tools/prepare-wasm.mjs` 直接在盒内运行的阻碍**：直接执行 `node /work/tools/prepare-wasm.mjs` 报错原文：
  ```text
  TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts" for /work/src/wasm/module.ts
      at Object.getFileProtocolModuleFormat [as file:] (node:internal/modules/esm/get_format:5:1629)
  ```
  原因：盒内 `node.jsexe` 未打包 TypeScript 类型擦除器，而 `prepare-wasm.mjs` 仅从 `../src/wasm/module.ts` 导入了 3 个字符串常量（`SIGNAL_POLL_MODULE`、`SIGNAL_WORD_IMPORT`、`SIGNAL_POLL_IMPORT`）。把这 3 个常量改由纯 `.mjs` 提供后，`node_modules/binaryen`（14.16 MiB）在盒内直接加载成功（约 2.0–2.6 s）并完整支持 Asyncify 与信号检查。

**盒内编译 + 预处理 + 原生运行 + 与仓库（`clang-20`）/ 宿主（`clang-18`）逐项比对**：

| 程序 | 盒内编+链 | 盒内 `prepare-wasm -O` | 盒内终产物 | 仓库件（clang-20） | 宿主件（clang-18） | 导入 / 导出 / 内存 / 函数表 / `target_features`（vs 仓库） | 盒内原生运行结果 |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `hello.c`（639 B） | 3,516 ms（首编含 JIT） | 128 ms（34 loops） | 5,839 B | 5,579 B | 5,514 B | **全部一致** | `exit=0`，`hello from h5box` + 参数/环境/stderr 全对；`fail` 返回 `exit=3` |
| `jmp.c`（2.5 KB，setjmp+fork） | 1,652 ms | 1,096 ms（Asyncify + 59 loops） | 9,729 B | 8,982 B | 8,910 B | **全部一致** | `exit=0`，`longjmp returned 7` / `jmp ok`（深栈、嵌套、`fork` 后跳转全过） |
| `procs.c`（4.1 KB，fork+exec） | 1,404 ms | 462 ms（Asyncify + 104 loops） | 14,158 B | 13,654 B | 13,575 B | **全部一致** | `exit=0`，`fork+wait ok` / `exec` / `procs ok` |
| `toolbox.c`（74 KB + 25 KB 头，37 applet + sh） | 10,954 ms（`-O2`；`-O0` 仅 2,709 ms） | 5,112 ms（Asyncify + 567 loops） | 85,735 B | 85,295 B | 85,206 B | **全部一致**（+0.5%） | `exit=0`，`sh -c 'echo ...'` 正常执行 |

> 体积小幅差异（+0.5%～+8%）来自宿主 `clang` 链后会自动调用 `PATH` 上的 `wasm-opt`，而 `@yowasp/clang` 虚拟 FS 中无 `wasm-opt`，加之 LLVM 22 vs 18/20 代码生成差异；所有程序内存均为 `shared: true, min: 5, max: 32768`，导入导出与 `target_features` 与仓库件逐项相等。

### 2.3 要 libc 的一路缺什么，以及盒内 Asyncify 开销实测

**缺的部件**：
1. **WALI sysroot**（见第 3 节清单）：`wali-musl` 头文件 + `libc.a` + `crt*.o` + 空桩库；`compiler-rt` builtins + `wali_rt.o`；Linux UAPI 头文件；C++ 另需 `libc++` / `libc++abi`（及共享库/异常的 `lib/pic`、`lib/eh`、`lib/pic/eh`、`libunwind.a`）。
2. **盒内 `wali-cc` / `wali-c++` 包装**：照 `tools/toolchain/wali-cc` 组织参数，再补三处差异：① `-resource-dir` 指向含 `libclang_rt.builtins.a` 与精简 clang 内建头的目录；② `-fwasm-exceptions` 链接可执行文件时显式加 `-L<sysroot>/lib/eh`；③ 链接出可执行文件或 `.so` 侧模块后自动调用 `prepare-wasm`（盒内核加载器对 `.so` 拒绝未预处理件，对含 `fork`/`setjmp` 的可执行文件必须过 Asyncify）。
3. **不带 `.ts` 依赖的 `prepare-wasm`**：把 `SIGNAL_*` 常量从 `.ts` 拆出或用 esbuild 打包成单文件 `.mjs`。

**盒内 `prepare-wasm` Asyncify 时间与峰值内存实测**（对 `demo/apps/` 中原本未做 Asyncify 的真实 musl 二进制用 `--force` 强制做 Asyncify，宿主原生 Node vs 盒内 Node）：

| 二进制（已含 musl） | 输入 | 输出（无 `-O` / `-O`） | 宿主 Asyncify | 盒内 Asyncify | 宿主峰值 RSS | 盒内峰值 RSS（含 303 MiB 基线） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `envsubst.wasm`（musl-hello 级） | 56.9 KiB | 78.5 / 72.7 KiB | 2.33 s / 4.90 s | **2.10 s / 4.78 s** | 213 / 231 MiB | **634 / 668 MiB** |
| `column.wasm` | 175.9 KiB | 256.5 / 247.2 KiB | 4.93 s / 12.62 s | **5.01 s / 12.59 s** | 223 / 218 MiB | **666 / 703 MiB** |
| `unzip.wasm` | 362.7 KiB | 431.3 KiB（无 `-O`） | 6.17 s | **6.12 s** | 264 MiB | **688 MiB** |
| `grep.wasm`（PCRE2/DFA 密集分支） | 653.8 KiB | 743.1 KiB（无 `-O`） | 82.69 s | **72.31 s** | 249 MiB | **681 MiB** |
| `jq.wasm` | 1,017.4 KiB | 1,391.6 KiB（无 `-O`） | 20.78 s | **21.06 s** | 234 MiB | **641 MiB** |
| `curl.wasm`（BusyBox 规模） | 1,460.2 KiB | 2,446.8 / 2,422.6 KiB | 41.08 s / 96.83 s | **40.72 s / 96.75 s** | 284 / 307 MiB | **729 / 721 MiB** |

结论：
- 盒内 Binaryen 的 CPU 速度与宿主 **1.00x 一致**（仅多 ~1.4–2.1 s 的 `binaryen/index.js` 加载时间），1.46 MiB 二进制也未 OOM（峰值 RSS ~729 MiB）。
- 小程序（~57 KiB）不带 `-O` 仅 **2.1 s**，完全可用；但到 BusyBox/curl 级（1.46 MiB）要 **40.7 s**（加 `-O` **96.7 s**），重控制流如 `grep` 要 **72.3 s**。
- **共享库（`.so` 侧模块）默认不走 Asyncify**（只做 `side_depth` 帧计数与信号检查），耗时远小于可执行文件。

---

## 三、工作站要导出什么（Sysroot 清单）

以下均严格依据 [tools/toolchain/Dockerfile](../tools/toolchain/Dockerfile)、[docs/toolchain.md](toolchain.md) 与 pinned `wali-musl` 构建规则列出；**未在工作站实测的文件数与字节数标为“待工作站实测”，不猜测**。来源镜像：`h5box-toolchain:sc1`（与 `Dockerfile` 一致，含最新 `wali-musl-syscall-var.patch`，`syscall()` 不再误拉进 `fork`）。

### Tier 1：最小 C 编译包（能编并跑标准 C + POSIX + pthreads + `dlopen`）

| 组别 | 镜像内源路径 | 包含内容 | 已知/待测体积 | 许可 |
| --- | --- | --- | --- | --- |
| 1. `wali-musl` 头文件 | `/opt/wali/sysroot/include/`（不含 `linux/`、`asm/`、`asm-generic/`、`c++/`、`webgpu/` 等） | musl 1.2 + WALI 适配头文件（`stdio.h`、`stdlib.h`、`pthread.h`、`bits/*`、`sys/*` 等） | 待工作站 `du -sh` 实测 | **MIT**（`wali-musl` `COPYRIGHT`；h5box 补丁自有部分 `Apache-2.0 OR MIT`） |
| 2. `wali-musl` 库与 CRT | `/opt/wali/sysroot/lib/{*.o,libc.a,libm.a,libpthread.a,librt.a,libdl.a,libcrypt.a,libutil.a,libxnet.a,libresolv.a,libc-printscan-long-double.a}` 及 `wasm32-linux-muslwali/` 下的同名链接 | `crt1.o`、`crt1-command.o`、`rcrt1.o`、`Scrt1.o`、`crti.o`、`crtn.o`（具体 `.o` 清单以镜像实际为准）、`libc.a`（默认可见性 + long double）、空桩 `.a` | `libc.a` 已知 **~1.55 MB**（`docs/toolchain.md` w12 记录为 1,552,080 B）；其余待实测 | **MIT**（同上） |
| 3. `compiler-rt` builtins + `wali_rt.o` | `/opt/llvm/lib/clang/23/lib/wasm32-unknown-linux-muslwali/libclang_rt.builtins.a` | `wasi-sdk 34`（LLVM 23.1.0）wasm32 builtins（已 `--strip-debug`）+ `wali_rt.o` | 待工作站实测（参考 WASI 同类库约 200–300 KB） | builtins：**Apache-2.0 WITH LLVM-exception**；`wali_rt.c`：**MIT** |
| 4. 精简 Clang 内建头文件（仅当改用 `-resource-dir` 时需要） | `/opt/llvm/lib/clang/23/include/` 中架构无关及 `wasm_simd128.h`（剔除 x86/ARM/PPC/RISC-V/CUDA/HIP 头文件） | `stddef.h`、`stdarg.h`、`stdint.h`、`stdatomic.h`、`stdbool.h`、`limits.h`、`float.h`、`inttypes.h`、`__stddef_*`、`__stdarg_*`、`wasm_simd128.h` 等（或先直接从 `@yowasp/clang` 已有 `/usr/include` 提取同版本 22.1.6 的子集，避免 23 vs 22 内建头不匹配） | 待实测（剔除其他架构后预计 < 200 KB） | **Apache-2.0 WITH LLVM-exception** |
| 5. Linux UAPI 头文件（可选，POSIX 进阶程序如 `ioctl`/网络/`linux/futex.h` 用） | `/opt/wali/sysroot/include/{linux,asm,asm-generic,mtd,rdma,scsi,sound,video,xen,drm,misc}/`（以 `make ARCH=x86_64 headers` 实际产物为准） | Linux 6.18.63 x86 UAPI 头文件 + `linux-uapi-{musl,wali}.patch` | 待工作站实测 | **GPL-2.0-only WITH Linux-syscall-note**（用户态引用不传染，但**分发头文件包本身须附 GPL-2.0 原文与 `Linux-syscall-note`**，且按仓库规定若随 release 发布须确认源码附带政策） |

### Tier 2：C++ 与共享库 / 异常支持（按需）

| 组别 | 镜像内源路径 | 包含内容 | 已知/待测体积 | 许可 |
| --- | --- | --- | --- | --- |
| 6. C++ 标准库头文件 | `/opt/wali/sysroot/include/c++/v1/` | LLVM 23.1.4 `libc++` 头文件（普通 / PIC / EH 四份共用同一套，构建时已 `diff -r` 核对） | 待工作站实测（参考 `@yowasp/clang` 内同规模头文件约 11.9 MiB 原始） | **Apache-2.0 WITH LLVM-exception** |
| 7. C++ 静态库（无异常） | `/opt/wali/sysroot/lib/{libc++.a,libc++abi.a}` | 默认 `-fno-exceptions` 静态程序用（`libc++abi` 已并入 `libc++.a`） | 待工作站实测（参考 WASI 版约 4 MiB） | **Apache-2.0 WITH LLVM-exception** |
| 8. C++ PIC / EH 变体（仅当盒内编 C++ 共享库或 `-fwasm-exceptions` 时需要） | `/opt/wali/sysroot/lib/{pic,eh,pic/eh}/{libc++.a,libc++abi.a,libunwind.a}` | 位置无关、带 Wasm 异常（legacy）及其组合变体 | 待工作站实测（4 份全带体积可观，建议按需拆包） | **Apache-2.0 WITH LLVM-exception** |

### Tier 3：仅当支持盒内 `pip install` 编译 C 扩展（sdist）时才需要

| 组别 | 来源 | 说明 | 已知/待测体积 | 许可 |
| --- | --- | --- | --- | --- |
| 9. CPython 3.14 C 头文件 | 工作站 `build-python.sh` 产出前缀下的 `include/python3.14/` | 已核实 `demo/apps/python3-lib.tar.gz` **不含** `Python.h`；`_sysconfigdata__linux_wasm32-linux-muslwali.py` 中 `INCLUDEPY` 指向 `/usr/include/python3.14`，`CC=wali-cc`、`LDSHARED=wali-cc -shared -Wl,--strip-debug` | 待工作站实测 | **PSF-2.0** |
| 10. 侧模块 SJLJ 辅助文件（按需） | 仓库已有 `tools/toolchain/ffmpeg/sjlj.c` | 若侧模块用 `setjmp` 走 Wasm 异常时需要 | 已有（几 KB） | **Apache-2.0 OR MIT** |
| 11. WebGPU 头文件（按需） | `/opt/wali/sysroot/include/webgpu/webgpu.h` + `share/licenses/webgpu-headers/LICENSE` | 仅图形程序用 | ~300 KB | **BSD-3-Clause** |

**供主会话在工作站执行的一次性导出与盘点命令**（仅做导出与量数，不改镜像）：

```sh
docker run --rm -v "$PWD/out/sysroot-export:/out" h5box-toolchain:sc1 sh -euxc '
  du -sh /opt/wali/sysroot /opt/wali/sysroot/include /opt/wali/sysroot/lib \
    /opt/wali/sysroot/include/c++ /opt/wali/sysroot/lib/pic /opt/wali/sysroot/lib/eh /opt/wali/sysroot/lib/pic/eh \
    /opt/llvm/lib/clang/23/lib/wasm32-unknown-linux-muslwali/libclang_rt.builtins.a
  ls -la /opt/wali/sysroot/lib/
  # Tier 1 最小 C sysroot（不含 c++、pic、eh、webgpu；是否拆出 UAPI 可按需决定）
  tar -czf /out/wali-sysroot-c.tar.gz \
    --exclude=include/c++ --exclude=include/webgpu --exclude=lib/pic --exclude=lib/eh \
    --exclude=lib/libc++.a --exclude=lib/libc++abi.a \
    --exclude=lib/wasm32-linux-muslwali/libc++.a --exclude=lib/wasm32-linux-muslwali/libc++abi.a \
    --exclude=lib/wasm32-linux-muslwali/eh \
    -C /opt/wali sysroot \
    -C /opt/llvm/lib/clang/23/lib/wasm32-unknown-linux-muslwali libclang_rt.builtins.a
  ls -lh /out/wali-sysroot-c.tar.gz
'
```

---

## 四、值不值

### 4.1 规模与性能上限（实测）

在盒内 Node（`--mount ro`）上用 `@yowasp/clang` 实测编译扩展曲线：

| 规模 | 编译选项 | 盒内耗时 | 宿主耗时 | 盒内 Wasm 线性内存峰值 |
| --- | --- | ---: | ---: | ---: |
| `hello.c`（WASI，暖） | 默认 | 174 ms | 179 ms | 22.3 MiB |
| `toolbox.c`（74 KB + 25 KB 头，暖） | `-O0` / `-O1` / `-O2` | **2.71 s** / 7.23 s / 6.96 s | — | ~40 MiB |
| 单文件 200 函数（29 KB） | `-O2` | 3.56 s | 3.63 s | 33.3 MiB |
| 单文件 1,000 函数（147 KB） | `-O2` | 16.99 s | 15.79 s | 86.2 MiB |
| 单文件 3,000 函数（448 KB） | `-O2` | 61.96 s | 57.25 s | 218.5 MiB |
| 11 个 `.c` 分开 `-c` 再链接（**同进程暖编译**） | `-O2` | **997 ms**（83 ms/单元） | 923 ms（77 ms/单元） | ~25 MiB |
| 11 个 `.c` 若按 `make` **每文件启一个新 `node`** | — | **~28–33 s**（估算：12 × ~2.3–2.7 s 冷启动） | — | 并行 `-jN` 易超浏览器内存 |

关键瓶颈总结：
1. **下载与磁盘体积**：`@yowasp/clang`（27 MB `.tgz` / 104 MB 解开）+ `binaryen`（2.5 MB gzip / 14.2 MB 解开）合计 **~29.5 MiB 下载、~119 MiB 展开**（再加 Tier 1 C sysroot 预计多 ~2–4 MiB 下载）。即便剔除 `llvm-resources.tar` 中 99% 无用的 WASI 内容，也只省 4 MiB 下载，核心大头仍是 `llvm.core.wasm`（21.6 MiB gzip / 71 MiB 原始；部分因上游开了 `+assertions` 且打包了十余个 LLVM 辅助工具）。
2. **内存占用**：单次编译进程峰值 RSS 相对空盒多 **~522–655 MiB**（加 `binaryen` 约再多 200–400 MiB，若不放同进程可分步释放）。在桌面浏览器标签页可承受单个实例，但 `make -j4` 并发起多个编译器 Worker 会迅速触发 OOM 或 Chromium 每页 Wasm 内存限制。
3. **每进程冷启动**：`node` 启动 + `llvm.core.wasm` 编译 + `llvm-resources.tar` 解包每次需 ~2.3–2.7 s。对单文件编译可接受；对 `make`/`pip` 这类每文件 `fork+exec` 调用 `cc` 的构建系统，**必须配常驻编译器守护进程**（背景 `node` 进程经 Unix 套接字接编译请求 + 极轻量的原生 WALI C 客户端 `/usr/bin/cc`），才能把每文件摊到 ~80–180 ms。
4. **能编到多大**：
   - **单文件到几十个文件的 C 工具（< 20–50 KLOC，如 `toolbox`、算法、小 CLI）**：**完全可行**（`-O0` 秒级，Asyncify 2–6 s）。
   - **BusyBox 级别（数百文件 + 1.4 MiB 链接 + Asyncify）**：**不实用**——仅 Asyncify 就要 41–97 s（`curl.wasm` 实测），加上数百文件单线程编译需数分钟且内存逼近 1 GiB，已有盒外预编译程序包。
   - **`pip` 装 sdist 里的 C 扩展**：**部分可行但有明确边界**。好处是侧模块 `.so` 默认不跑 Asyncify、也不链 `libc.a`；前提是补上 `/usr/include/python3.14`、自动 `prepare-wasm` 的 `wali-cc` 与常驻编译守护进程。适合纯 C 小中型扩展（几个到十几个 `.c`，无复杂外部 C 库依赖），**不适合** `numpy`/`pandas`/`lxml`/`matplotlib` 这类自带 C++、Fortran、meson/cmake 或外部 C 库的大包（这些仍应走工作站预编 wheel）。

### 4.2 用例对照与总体判断

| 用例 | 适配度 | 理由 |
| --- | --- | --- |
| AI agent 在盒里写小 C 程序/高性能小工具并运行 | **高** | 单/少数文件冷编 3–5 s、常驻暖编 < 1 s，产出的 WALI 二进制可直接当盒内命令运行 |
| 浏览器内 C 语言教学 / 系统编程（`fork`/`pipe`/信号）实验 | **高** | 无需服务器即可真编译真执行 Linux 系统调用程序；教学场景 `-O0` + 不带 `-O` 的 Asyncify 仅 2–5 s |
| `pip install` 轻量纯 C sdist | **中** | 需额外维护 Python 头文件 + 常驻 `wali-cc` 守护进程，且只能覆盖无外部 C 库的小包 |
| 盒内自编 BusyBox / git / 大型 C++ 工程 | **低（不做）** | 下载、内存、单线程编译与 Asyncify 耗时都远不如盒外工作站预编译 |

**总体建议**：**值得做成“按需加载的可选工具链层 / 独立扩展包”**（默认关闭，不进主镜像、不进 `h5box-apps` 默认包），定位明确为“盒内小中型 C 程序编译（agent 工具与教学）”。不替代盒外工作站工具链。

---

## 五、最小演示路线与分工

### 阶段 1：今天已完成（无需工作站，分支 `explore/inbox-cc`）

1. **云端会话（已完成）**：修复盒内 Node 缺失的 `internalBinding('wasm_web_api')`（单独立项提交 + 集成回归测试），使未改动的 `@yowasp/clang` 能在盒内运行。
2. **云端会话（已完成）**：在 [prototypes/inbox-cc/](../prototypes/inbox-cc/README.md) 落地无 sysroot 最小演示（`inbox-cc.mjs`、`demo.mjs`、`probe-target.mjs`、`bench.mjs`），实证盒内编译 + `prepare-wasm` + 装进 `/usr/bin` + 原生运行 `hello`、`jmp`、`procs`、`toolbox`。

### 阶段 2：等工作站导出最小 C sysroot 后即可做（预计半天～1 天）

1. **主会话（工作站）**：从 `h5box-toolchain:sc1` 导出 Tier 1 `wali-sysroot-c.tar.gz`，记录实测文件数、压缩/展开体积与许可清单（含 `Linux-syscall-note` 处理决定）。
2. **云端会话**：
   - 写盒内 `wali-cc` 原型包装（含 `-resource-dir` 挂载 `libclang_rt.builtins.a` 与 22.1.6 精简内建头，以及链接后自动调用无 `.ts` 依赖的 `prepare-wasm`）。
   - **首项验证**：用 `@yowasp/clang` 22.1.6 实测链接工作站 23.1.4 产出的 `libc.a` + `libclang_rt.builtins.a`，编译并盒内运行 `tests/programs/musl/hello.c`（覆盖 `printf`、`malloc`、`fcntl`、`pthreads`、`setjmp`、`fork`）与 `tests/programs/musl/dl.c`（含 `-rdynamic` 与 `-shared` 侧模块）。
   - 若验证通过，再在浏览器（Chromium/Firefox）实测峰值内存与编译耗时。

### 阶段 3：产品化（需项目所有者拍板后再做）

1. 按拍板结果决定直接复用 `@yowasp/clang` 还是在工作站自编同版本 LLVM 23.1.4（关 `-DLLVM_ENABLE_ASSERTIONS`、去无用工具与 WASI sysroot，预期体积与内存显著下降，且彻底消除 22 vs 23 版本差）。
2. 若需支持 `make` / 多文件项目或轻量 `pip` sdist，实现常驻编译守护进程（背景 `node` + 原生 WALI C 客户端 `/usr/bin/cc`）并评估是否打独立可选 `.h5img` 镜像层。

---

## 六、需要项目所有者拍板的事项

> 11-27 定最小可用版先不做：下列各项留到以后要做时再定。

1. **LLVM 版本一致性（22.1.6 vs 23.1.4）**：先接受用现成 `@yowasp/clang`（22.1.6，+assertions，带 28 MiB 无用 WASI 资源）对接工作站 23.1.4 sysroot 做 MVP，还是直接立项在工作站自编精简版 LLVM 23.1.4 Wasm（顺带去掉 `+assertions`、非必要工具与 WASI sysroot，并彻底对齐版本）？
2. **体积与内存预算**：按需下载 ~30 MiB（解开 ~120 MiB）、盒内峰值内存 ~825–960 MiB（仅在打开 `--js-executables` 且调用编译器时占用）是否可接受？
3. **范围边界**：第一版是否只做 **C（Tier 1 sysroot，不含 C++ 与 `pip` sdist）**，还是同时带 C++（Tier 2，体积再增十余 MiB）或 Python C 扩展头文件（Tier 3）？
4. **Linux UAPI 头文件分发**：Tier 1 中 `linux/`、`asm/` 头文件属 `GPL-2.0-only WITH Linux-syscall-note`，可选镜像/扩展包中是否一并携带（随附对应许可与源码说明），还是先只带纯 MIT 的 `wali-musl` 头文件（牺牲少量依赖 `<linux/*.h>` 的程序）？
