# 任务书：内核直接运行 WASI 程序

> 12-06 用户定：先做这件事，受益的不只是 Go（Rust、C、Zig、TypeScript 7 等的 `wasm32-wasip1` 产物都是这一类）。
> 共用规矩见 [README.md](README.md)。云端对话，分支 `task/wasi-exec`，报告 `docs/tasks/wasi-exec.report.md`。
> **本任务要改内核与运行时**：README“不许做”里“内核不改”那条对本任务不适用；`tools/release/`、`.github/` 照旧不改。

## 目标

1. **WASI preview1 程序当普通进程跑**：
   - 带执行权限的 `.wasm` 从 shell 直接运行（`./hello.wasm`、`tsc.wasm -p .`），经 `execve`、`posix_spawn` 都行。
   - 能接管道、能重定向，退出码对，参数、环境、当前目录对，`/proc` 里看得到。
   - 终端里 Ctrl+C 能结束它，包括正在算、不做系统调用的时候。
2. **一份实现**：盒里已有一份 WASI preview1（`src/nodejs/bindings/wasi.ts`，990 行，照 uvwasi 写，给盒内 `node:wasi` 用）。
   内核这边与它共用一份核心，不另写第二份。
3. **体积与性能优先**：
   - 主包只多该多的。
   - WALI 程序的起停与系统调用不许变慢。
   - WASI 程序起得快：没有盒内 `node` 那一层，应接近同样大小的 WALI 程序。

## 已知情况（主会话 12-06 读过代码）

- **现状**：`src/kernel/loader.ts:126-141` 已经按导入认出 WASI 模块（`wasi_snapshot_preview1` 或 `wasi_unstable`，且没有 `wali`），
  但直接回 `ENOEXEC 'WASI modules are not supported yet'`。现在跑 WASI 程序只能经盒内 `node` 的 `node:wasi`，
  实测见 [go-wasm.md](../go-wasm.md)：Go 的 `wasip1` 程序这样能跑，启动 58 ms（原生 2 ms）。
- **装载**：
  - `src/wasm/module.ts` 的 `prepareModule` 把模块自带的内存改成共享导入（上限取 min(自带上限或 32768, 65536) 页），
    导出表与可变全局；WASI 模块也走这一步。
  - `src/runtime/process.ts` 的 `buildImports`（302 行起） 按导入模块名接实现：`wali` 接 `createWaliSyscalls`；
    认不得的导入一律接回 `ENOSYS` 的桩。
  - 编好的模块按 inode 缓存（`loader.ts`），同一个大程序第二次起不再编。
- **现成的 WASI 实现**：`src/nodejs/bindings/wasi.ts`。
  - 自己的描述符表（WASI 描述符到本进程描述符），按 uvwasi 解析路径。
  - 每个函数经 `K` 调内核并阻塞到完成，`poll_oneoff` 用 `Atomics.wait` 或内核的 poll。
  - 测试 `tests/integration/nodejs-wasi.test.ts`：拿 Node 自己的 WASI 测试程序（`test/wasi/wasm/*.wasm`，wasi-libc，
    其中一个起线程）在盒里与原生 Node 下各跑一遍比输出。程序来自 `tools/nodejs/fetch-fixtures.mjs` 取到的 Node 源码包，
    不进仓库。
- **线程**：内核已有起线程的路（`wali.__wasm_thread_spawn` 到 `kernel.thread_spawn`，一线程一个 Worker，
  各自 `new WebAssembly.Instance`）。wasi-threads（导入 `wasi`.`thread-spawn`，导出 `wasi_thread_start`，共享内存）
  可以接到同一条路上；wasi-sdk 出的模块用被动数据段加 `__wasm_init_memory`，多实例不会重写内存。
- **与 Go 多线程的关系**：[go-threads.md](../go-threads.md) 的路线 A 要的“WASI 人格”就是这件事（第 5 节总表第 18 行）。
  同表第 16、17、19 行（Go 的主动数据段、内存声明、后处理）不在本任务里。

## 先读

- `AGENTS.md`（整份，用读文件的工具读）、[README.md](README.md)。
- [go-wasm.md](../go-wasm.md)、[go-threads.md](../go-threads.md)（第 4、5 节）。
- [architecture.md](../architecture.md) 里进程、装载、线程、信号几节；[testing.md](../testing.md) 的“命令”与“怎样加测试”。
- 代码：
  - `src/kernel/loader.ts`、`src/wasm/module.ts`
  - `src/runtime/process.ts`、`src/runtime/wali/syscalls.ts`
  - `src/nodejs/bindings/wasi.ts`、`tests/integration/nodejs-wasi.test.ts`

## 环境（全新云端容器）

1. `npm install`；照 README 把 v0.8.0 release 的程序包 `h5box-apps-0.8.0.tar.gz` 解进 `demo/`。
2. `node tools/nodejs/fetch-fixtures.mjs`；`npm run build:node`；`npm run build`。
3. 盒里：`node bin/h5box.mjs --rootfs demo/rootfs.h5img sh`。
4. 测试命令照 testing.md；单步 `STEP_FILES=<文件> npm run test:e2e`；合入前跑 `npm run regress -- --plan` 与 `npm run regress`（affected）。
   Firefox、WebKit 由主会话在工作站跑。
5. 下载的第三方程序（测试套件、编好的 `.wasm`、工具链）放仓库外的临时目录，钉版本、核 sha256，不进仓库。

## 要做

分两段。每段做完都更新报告并推送；第一段推送后接着做第二段，不用等。

### 第一段：单线程的 WASI 程序直接运行

**1. 装载与导入**
- `loader.ts` 认出 WASI 模块后照常装载。
- `buildImports` 给 `wasi_snapshot_preview1` 接上实现。`wasi_unstable` 能顺手带上就带上（布局差别 uvwasi 里有），带不上的回 `ENOEXEC` 并说明。
- 只有 `_initialize`、没有 `_start` 的 reactor 模块不能当命令跑：回 `ENOEXEC`，消息写清楚。

**2. 一份核心**
- 把 `src/nodejs/bindings/wasi.ts` 里与宿主无关的部分（错误码对照、结构布局、路径解析、`poll_oneoff`、目录项……）
  抽成共用模块，`node:wasi` 和内核这边都用它。放哪由你定，写进报告。
- `nodejs-wasi.test.ts` 照旧全过。

**3. 程序看到的世界与 Linux 进程一致**
- 绝对路径从盒子的根找。
- 相对路径从进程真正的当前目录找：wasi-libc（C、Rust）与 Go 的程序都要对。
  做法自定（例如预打开 `/` 与 `.`，给 Go 设 `PWD`），拿真程序验证。
- stdio 就是进程的 0、1、2；终端上 `fd_fdstat_get` 报字符设备。
- 描述符：与进程的一一对应，还是像 `node:wasi` 那样另立一张表，由你定，理由写进报告。
  注意 wasi-libc 从 3 号起逐个查预打开的目录，遇到 `EBADF` 就停；从父进程继承来的 3 号以上的描述符不能挡住它。
- 参数照 `execve` 给的（含 argv[0]），环境照进程的环境。
- 退出：`proc_exit` 与 trap 的退出状态和 WALI 程序一致。
- 信号：阻塞在读上、或在算的 WASI 程序都能被 SIGINT、SIGTERM、SIGKILL 结束，与 WALI 程序一致。

**4. 测试**
- 仓库里的测试不放第三方的 `.wasm`。
  - 定向的小模块在测试时用 `binaryen`（已是开发依赖）从 WAT 生成。
  - 覆盖：参数与环境、各类错误码、目录项布局、`poll_oneoff`（时钟与描述符）、退出码、相对路径与当前目录、管道。
- Node 的 WASI 测试程序改成在盒里经 shell 直接运行，和 `node:wasi` 下的结果比。
- 兼容性：用 WebAssembly/wasi-testsuite（钉提交、核 sha256，下到仓库外）跑 preview1 的 C、Rust、AssemblyScript 三组。
  跑它的脚本放进 `scripts/`。没过的逐条写原因。
- e2e：Chromium 里一步就够，在终端里跑一个 WASI 程序、接管道、按 Ctrl+C。

**5. 真实程序与数字**
- 起停：WASI 的 hello 与同样的 WALI hello、经盒内 `node:wasi` 跑的同一个 WASI hello，三者从起到退的时间。
  Node 宿主与 Chromium 各量，取中位数。
- TypeScript 7.1 官方的 `tsc.wasm`（npm 上的 `@typescript/typescript-wasip1-wasm`，版本与 go-wasm.md 同）：
  直接运行，对照 go-wasm.md 里经 `node:wasi` 的 T1、T2 数字。
- Go：能下到 Go 1.27.4 的，就编 `prototypes/go-wasm/` 的基准，对照 go-wasm.md。下不到就写进报告，主会话到工作站补测。
- 体积：`npm run build && node scripts/pack-dist.mjs` 打印的字节数，改前改后各一次。
  未压缩多出 40 KB 以上先停下问。
- 性能：WALI 程序的起停（如 `/bin/true` 连起 200 次）与一条读写密集的命令，改前改后两棵树轮流各跑 5 次，取中位数，不许变慢。

**6. 文档**
- 新写 `docs/wasi.md`：WASI 程序在盒里怎么跑、看到的文件系统、与 WALI 程序的差别、限制、数字。
- 跟着改：`docs/status.md`（对比表与路线图的 Go 一行）、`docs/architecture.md`、`docs/go-wasm.md`（提一句现在能直接跑）、
  `AGENTS.md` 的文档导航（加一行，注意每板块少于 50 行、每行少于 100 字）。

### 第二段：wasi-threads

- 接上 `wasi`.`thread-spawn` 与 `wasi_thread_start`，走内核现有的起线程的路：
  - 任何线程 `proc_exit` 或 trap，整个进程退出。
  - 线程号与 `/proc/<pid>/task` 一致。
  - 内存共享，用模块导入的那块（wasi-threads 的模块从 `env`.`memory` 导入共享内存）。
- 测试：Node 测试程序里起线程的那个，在盒里直接运行要对；再从 WAT 写一个最小的多线程模块（起 4 个线程各加一个原子计数器）。
- 能拿到 wasi-sdk 或 Rust 的 `wasm32-wasip1-threads` 目标的，编一个用 pthread（或 `std::thread`）的小程序，在盒里跑对，
  并量 1、2、4 线程的耗时。拿不到的写进报告。
- 文档：`docs/wasi.md` 加线程一节。

## 报告里要有的数字

- 起停三者对比（Node 宿主、Chromium），`tsc.wasm` 直接运行对经 `node:wasi`，Go 基准（若编得出）。
- 主包字节数改前改后；WALI 程序起停与读写命令的改前改后中位数。
- wasi-testsuite 三组各过几条、没过的原因。
- 第二段：线程程序 1、2、4 线程的耗时。

## 不做

- WASI preview2（组件模型、`wasm32-wasip2`）、wasi-nn 一类的扩展。
- 改 Go 的编译器、运行时，Go 的多线程（那是 [go-threads.md](../go-threads.md) 的路线 A，另做）。
- 改 WALI 的约定，改 `tools/prepare-wasm.mjs`。
- 运行时加新的依赖。
- 为 WASI 程序开额外的权限：它与 WALI 程序在同一个沙箱里，看到的一样，不多也不少。

## 交付

照 README。
