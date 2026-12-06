# Go 编译到 WebAssembly 在 h5box 中的实测

> 2026-12-06（Go 路线图第一步，只量不改产品；已完成 A 节、B 节 Node 宿主与 Chromium 153 页面全部实测）。
> 量完之后内核已能直接运行 `wasip1` 程序（[wasi.md](wasi.md)）：本文“盒内 WASI”“`f`”各列都是经盒内 `node:wasi` 跑的，
> 直接运行省掉 Node 进程的启动与每次的编译（`hello` 约 1 ms 对 52 ms，`tsc.wasm` 的对比见 wasi.md“数字”）；B 节的基准由主会话在这台工作站上
> 按直接运行重量过（`hello`、`walk` 与纯计算的几个），也见 wasi.md“数字”。
> 测试版本：Go `go1.27.4`、`typescript@7.1.1-rc`（开工时 7.1 正式版尚未发布）、`@typescript/typescript-wasip1-wasm@7.1.1-rc`、`typescript@6.0.3`、`esbuild@0.28.2`、`esbuild-wasm@0.28.2`、原生对照与盒子的宿主都是 Node `v22.23.5`，盒内 `node` 报 `v26.13.1`（盒子实现的接口版本，代码跑在宿主的 V8 上；演示镜像 `demo/rootfs.h5img`，程序包 `apps-sc3a-spawn.tgz`）、Chromium `153.0.8010.12`（`h5box-playwright:1.63-all`）。

## 四个问题的一句话结论

1. **官方 TS 7.1 Wasm 版在盒里当 `tsc` 用**：在 Node 宿主上全部负载都比现有 TS 6 替身慢 **1.31×–1.74×**、宿主常驻内存多占 **368–752 MiB**（峰值 2.05 GiB），首次下载 tarball 大 **3.13×**（14.12 MB 对 4.52 MB）且缺 `--watch`；但在 Chromium 里同一页连着跑，第二次起在 T1（**0.69×**）、T2-noop（**0.82×**）、T2-incr（**0.71×**）上反超 TS 6（第一次 T1 仍慢 1.36×，T2-cold 连跑也慢 1.12×；Node 宿主同样在起好的盒子里连跑却没有这个提速，原因没查实），且诊断与 `tsc -b` 产物与原生 7.1.1-rc 逐字节一致。
2. **现有 TS 6 替身碰上 TS 7.1 项目**：`npm install -D typescript@7.1.1-rc` 可装且替身照常接上 `tsc`（报 `Version 6.0.3`），但 7.1 新选项（`"target": "es2026"`、`--disableDynamicImportExtensionRewriting`）与原生进程 API（`typescript/sync`、`typescript/async`）全部失败；额外安装 `@typescript/typescript-wasip1-wasm` 后，走进程内 Wasm reactor 的 `typescript/wasm` 不经替身即可直接工作。
3. **官方 `wasip1` Go 程序在盒里的倍率与缺口**：相比原生单线程 Go（`GOMAXPROCS=1`），纯计算/内存/GC/协程负载慢 **1.96×–5.80×**（`sort` 1.96×、`flate` 2.90×、`alloc` 3.64×、`json` 5.75×、`chan` 5.80×；缺硬件 SHA-NI 的 `sha`/`par` 为 **13.05×–13.75×**；Chromium 内 `sha` 14.79×、`chan` 5.97×），系统调用密集型 `walk` 在 Node 宿主慢 **7.49×**、在 Chromium 内慢 **5.25×**，启动 `hello` 慢 **27.51×**；真实网络（`net.Dial`/`net.Listen`/UDP DNS 均为进程内假网络）、`os/exec`、`os.Pipe`、`os.Chmod` 持久化、`signal.Notify`、真实 `Getpid`/`Hostname` 均不可用。
4. **多线程值多少**：在 8 物理核 / 16 硬件线程上，原生 Go 多线程相对单线程在并行 SHA-256（`par`）上快 **7.39×**（8 线程）/ **13.07×**（16 线程），在 TS 7.1 大工程类型检查（T3）上快 **3.63×**（4 线程）/ **4.05×**（8 线程），在小型打包 `esbuild src/index.ts` 上快 **1.81×**（4 线程封顶），甚至单线程语义的 GC 基准 `alloc` 也靠并发 GC 快 **1.58×**。

---

## 环境与量法

- **宿主与隔离**：Linux x86-64 环境，命令固定在 16 个硬件线程（`taskset -c 0-15`，8 物理核）；计时前核对任务队列为空，单进程顺序跑，无并发争用。
- **计时**：统一使用单调时钟（`performance.now()`）量墙钟时间；每项先跑 1 次冷启动（记为“冷”；盒里替身 `e` 的冷启动含首次经直连网络从 npm registry 安装 `typescript@~6.0.3`），再连跑 5 次取中位数。盒内步骤量“盒子起好之后该命令”的用时，盒子启动用时另记：挂载 `demo/rootfs.h5img` **65.84 ms**，首次 `sh -c true` **28.41 ms**，首次 `node -e 0` **89.74 ms**，第二次 `node -e 0` **26.55 ms**。
- **内存**：盒外记 `/usr/bin/time -v` 的最大常驻内存（Max RSS）；Wasm 另记导出 `memory.buffer.byteLength` 最终值（线性内存只增不减，即峰值）。盒内另经 `node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables …` 跑同负载量整个宿主进程的 Max RSS（基线：`sh -c true` 311.2 MiB、`node -e 0` 330.1 MiB）。
- **上游 Node v22 `node:wasi` 踩坑记录**：原生对照 Node `v22.23.5` 直接把 `wasi.getImportObject()` 传给 `WebAssembly.instantiate` 跑 `tsc.wasm -b` 时，在 V8 TurboFan 编译后因 C++ V8 Fast API 绑定（定位到 `fd_read`、`path_filestat_get`、`path_open` 三个导入）触发 `SIGSEGV`（退出码 139）。`prototypes/go-wasm/run-wasi.mjs` 在原生 Node < 24 上对 `wasi_snapshot_preview1` 导入套一层薄 JS 包装绕过 Fast API 路径（实测比 `--no-turbo-fast-api-calls` 略快：T1 中位数 923 ms 对 964 ms）；盒内 Node `v26.13.1` 的 `node:wasi` 是纯 JS 绑定（`src/nodejs/bindings/wasi.ts`），无需包装，直接运行无崩溃。
- **原始数据**：全部单次记录与原始日志保存在工作站 `w67-go-measure/out/`（`.tsv` 与 `logs/`），下表所有倍数均可由原始数字直接算得。

---

## A. TypeScript 7.1 的官方 Wasm 版

### A0. 体积

| 包 / 产物 | tarball（字节） | 装好后包目录（字节） | 文件数 | 备注 |
| --- | --: | --: | --: | --- |
| `typescript@7.1.1-rc` | 605,690 (591 KiB) | 4,283,538 (4.09 MiB) | 383 | 含 JS API、schema、启动器；装在 linux-x64 上另拉可选平台包后前缀总计 34,927,511 B |
| `@typescript/typescript-wasip1-wasm@7.1.1-rc` | 14,116,552 (13.46 MiB) | 57,506,236 (54.84 MiB) | 126 | 含 `lib/tsc.wasm` 与 116 份 `lib.*.d.ts` |
| `@typescript/typescript-linux-x64@7.1.1-rc`（对照） | 11,169,080 (10.65 MiB) | 30,641,707 (29.22 MiB) | 122 | 原生 Go 二进制 `lib/tsc`（26,714,272 B；`gzip -9` 10,451,990 B） |
| `typescript@6.0.3`（现替身） | 4,515,854 (4.31 MiB) | 24,346,827 (23.22 MiB) | 140 | 纯 JS 实现 |

`lib/tsc.wasm`（`7.1.1-rc`）压缩体积（`gzip -9` 用系统 `gzip`，brotli 用 Node `zlib.brotliCompressSync` 最高档 `BROTLI_MAX_QUALITY=11`）：

| 产物 | 原始（字节） | `gzip -9`（字节） | `brotli -11`（字节） |
| --- | --: | --: | --: |
| `lib/tsc.wasm` (`7.1.1-rc`) | 53,575,187 (51.09 MiB) | 13,429,410 (12.81 MiB, 25.1%) | 9,863,320 (9.41 MiB, 18.4%) |

首次下载对比：若把替身从 `typescript@6.0.3` 换成 `@typescript/typescript-wasip1-wasm@7.1.1-rc`，npm tarball 从 4.52 MB 增至 14.12 MB（**3.13×**），解压后磁盘占用从 24.35 MB 增至 57.51 MB（**2.36×**）。

### A1. 启动脚本

`prototypes/go-wasm/run-wasi.mjs` 使用 `node:wasi`（`version: 'preview1'`、`returnOnExit: true`）将任意 wasip1 `.wasm` 当命令行程序执行：原样透传参数，设置 `PWD=process.cwd()`，按 `--preopen` 预开目录（盒内 `/`、盒外只开项目目录与包目录），透传退出码；带 `--stats` 时在 stderr 输出 `compile_ms`、`run_ms`、`mem_bytes`（最终线性内存字节数）。盒内外使用同一份脚本。

### A2. 负载

| 记号 | 项目 | 命令 | 规模 |
| --- | --- | --- | --- |
| T1（小） | `create-vite@9.3.4` 的 `react-ts` 模板（`tests/fixtures/vite-react-ts`） | `tsc -b` | 2 个引用配置（`tsconfig.app.json`、`tsconfig.node.json`），含 React / Node / Vite 类型声明（`--listFiles` 共 75 文件） |
| T2（中） | `nodejs-tools.test.ts` 的 Project References 项目（`pkg-a` → `pkg-b`，置于 `tests/fixtures/tools` 夹具内） | `tsc -b`：冷构建（`T2-cold`）、无改动二次（`T2-noop`）、改上游 `pkg-a/src/index.ts` 增量（`T2-incr`） | 2 个 composite 子工程，产出 `.js`、`.d.ts`、`.tsbuildinfo` |
| T3（大） | 本仓库源码快照（含 `tsconfig.json`、`src`、`tests`、`scripts`、`bin`、`gateway`、`relay`、`examples`、`tools`、`userland`、`node_modules`，不含 `.git`、`node_modules/.cache`、`dist`、`demo`） | `tsc --noEmit -p .` | **583 个 `.ts` 文件、215,264 行** |

### A3. 耗时与内存（Node 宿主与 Chromium 页面 `g`）

`e` 使用 `typescript@7.1.1-rc` 的 `bin/tsc` 触发盒内既有 `@typescript/typescript-linux-wasm32` 替身（经实测 `7.1.1-rc` 可直接触发替身并拉起 `typescript@~6.0.3`，无需回退 `7.0.2`）。

#### 总表（中位数 / 冷启动，单位 ms）

| 负载 | `a` 原生 7.1 | `b1` 原生 1核 | `b2` 2核 | `b4` 4核 | `b8` 8核 | `c` 盒外 Wasm | `d` 盒外 TS 6 | `e` 盒内 TS 6 替身 | `f` 盒内 Wasm | `f / e` | `f / b1` | `f / a` |
| --- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| **T1**（小） | 42.7 (冷 73.6) | 101.1 (冷 106.5) | 63.4 | 38.3 | 36.7 | 1090.2 (冷 1202.7) | 591.3 (冷 580.5) | **775.4** (冷 4209.4) | **1077.0** (冷 1171.6) | **1.39×** | 10.65× | 25.22× |
| **T2-cold** | 132.2 (冷 130.9) | 179.3 (冷 177.9) | 135.7 | 130.7 | 129.2 | 1616.5 (冷 1729.5) | 928.6 (冷 911.5) | **1072.9** (冷 4300.4) | **1562.8** (冷 1621.1) | **1.46×** | 8.72× | 11.82× |
| **T2-noop** | 5.0 (冷 6.1) | 4.5 (冷 5.4) | 4.5 | 5.3 | 5.4 | 495.8 (冷 478.8) | 41.5 (冷 42.2) | **164.5** (冷 174.3) | **286.4** (冷 226.2) | **1.74×** | 64.37× | 57.63× |
| **T2-incr** | 29.0 (冷 29.6) | 33.7 (冷 34.2) | 24.2 | 22.8 | 25.7 | 718.1 (冷 715.3) | 243.4 (冷 244.0) | **403.7** (冷 376.4) | **647.0** (冷 626.4) | **1.60×** | 19.20× | 22.33× |
| **T3**（大） | 484.4 (冷 506.1) | 1944.4 (冷 1906.3) | 979.9 | 536.1 | 479.7 | 10581.8 (冷 10481.1) | 7949.7 (冷 7947.9) | **8351.4** (冷 12127.0) | **10937.5** (冷 10913.2) | **1.31×** | 5.63× | 22.58× |

注：
- `e` 在 T1 / T2-cold / T3 的“冷”时间（4.21 s / 4.30 s / 12.13 s）包含首次经 npm 从线上 registry 安装 `typescript@~6.0.3` 到 `~/.cache/h5box/standins/`（约 3.3–3.5 s，装一次后复用缓存）。
- `c` 与 `f` 的 `WebAssembly.compile` 中位数只有 **30.7–45.9 ms**；`T2-noop` 中 `c` 墙钟 495.8 ms 远高于 compile+run（31.2+147.4=178.6 ms）：`c` 每次新起一个 Node 进程，墙钟含进程起停与读 53.6 MB 文件，多出的约 317 ms 没拆开量。`f` 在起好的盒子里跑（墙钟 286.4 ms，其中 compile 45.9 ms、run 117.7 ms）。
- 盒内开销小：重负载 T3 上 `f`（10937.5 ms）与盒外 `c`（10581.8 ms）只差 **3.4%**；T1 / T2 上 `f` 还略快于 `c`（两者跑在同一个宿主 V8 上，差别应在 `c` 每次新起进程，没拆开量）。`tsc.wasm` 慢于 TS 6 的根源不在盒子，在单线程 Go Wasm 的执行速度（相对原生单线程 `b1`，T3 上慢 **5.44×–5.63×**）。
- Chromium 页面内配置 `g`（T1、T2 的 `e` 与 `f`）见下节“Chromium 页面内实测”：同一页连跑时，`f` 第二次起在 T1（0.69×）、T2-noop（0.82×）、T2-incr（0.71×）上快于 `e`（第一次 T1 仍慢 1.36×）。

#### 内存表（Max RSS 与 Wasm 线性内存峰值）

| 负载 | `a` 原生 7.1 RSS | `b1` 原生 1核 RSS | `c` 盒外 Wasm RSS (线性内存) | `d` 盒外 TS 6 RSS | `e` 盒内宿主 RSS（暖替身） | `f` 盒内宿主 RSS (线性内存) | `f − e` 宿主 RSS |
| --- | --: | --: | --: | --: | --: | --: | --: |
| 基线 | — | — | — | — | 311.2 MiB (`sh -c true`) / 330.1 MiB (`node -e 0`) | 同左 | — |
| **T1** | 90.3 MiB | 83.7 MiB | 1139.8 MiB (87.5 MiB) | 245.4 MiB | **735.1 MiB** (冷装替身 801.5 MiB) | **1348.6 MiB** (87.0 MiB) | **+613.5 MiB** |
| **T2-cold** | 91.2 MiB | 90.5 MiB | 1160.9 MiB (97.5 MiB) | 253.4 MiB | **773.9 MiB** | **1525.4 MiB** (97.0 MiB) | **+751.5 MiB** |
| **T2-noop** | 20.1 MiB | 17.8 MiB | 1057.8 MiB (29.0 MiB) | 62.6 MiB | 未单测 | 未单测 (29.0 MiB) | — |
| **T2-incr** | 49.1 MiB | 44.5 MiB | 1069.6 MiB (47.0 MiB) | 145.2 MiB | 未单测 | 未单测 (47.0 MiB) | — |
| **T3** | 491.5 MiB | 515.3 MiB | 1526.5 MiB (511.5 MiB) | 970.8 MiB | **1681.5 MiB** | **2049.3 MiB** (509.5 MiB) | **+367.8 MiB** |

关键现象：`tsc.wasm` 哪怕在 `T2-noop` 只用 29 MiB 线性内存，盒外 `c` 的常驻内存也有 **1057.8 MiB**（盒内 `f` 整个宿主 1348.6–2049.3 MiB）；大头不在线性内存，推测是 53.6 MB 模块编出的机器码与编译过程，没拆开量。在浏览器标签页的内存预算下压力远高于 TS 6。

### A4. 对不对（诊断与 `tsc -b` 产物逐项比对）

T1（`src/App.tsx` 末尾注入 `export const __a4TypeError: number = "not-a-number";`）、T2（`pkg-a/src/index.ts` 将 `greet(name: string)` 改为 `greet(name: number)` 触发跨引用错误）、T3（`src/index.ts` 注入同上类型错）各运行 `a`、`c`、`e`、`f`：

| 负载 | 配置 | 退出码 | 诊断条数 | `文件:行:列` 与 TS 码 |
| --- | --- | --: | --: | --- |
| T1 | `a` / `c` / `e` / `f` | 均为 `2` | 均为 `1` | 全部一致：`src/App.tsx:124:14 TS2322` |
| T2 | `a` / `c` / `e` / `f` | 均为 `2` | 均为 `1` | 全部一致：`pkg-b/src/index.ts:2:34 TS2345` |
| T3 | `a` / `c` / `e` / `f` | 均为 `2` | 均为 `1` | 全部一致：`src/index.ts:522:14 TS2322` |

干净构建 `tsc -b` 产物清单（`a` 原生 7.1.1-rc 对 `f` 盒内 `tsc.wasm`）：

| 负载 | 产物相对路径 | `a` 字节数 | `f` 字节数 | SHA-256 逐字节一致 |
| --- | --- | --: | --: | --- |
| T1 | `node_modules/.tmp/tsconfig.app.tsbuildinfo` | 866 | 866 | 是 |
| T1 | `node_modules/.tmp/tsconfig.node.tsbuildinfo` | 5,465 | 5,465 | 是 |
| T2 | `pkg-a/dist/index.d.ts` | 53 | 53 | 是 |
| T2 | `pkg-a/dist/index.js` | 150 | 150 | 是 |
| T2 | `pkg-b/dist/index.d.ts` | 34 | 34 | 是 |
| T2 | `pkg-b/dist/index.js` | 193 | 193 | 是 |
| T2 | `pkg-a/tsconfig.tsbuildinfo` | 7,281 | 7,281 | 是 |
| T2 | `pkg-b/tsconfig.tsbuildinfo` | 7,370 | 7,370 | 是 |

8 个输出文件全部文件名、字节数与 SHA-256 完全一致。

### A5. 功能点（`f`）与现有替身碰上 TS 7.1（第 2 问）

#### `f`（盒内 `tsc.wasm`）功能点实测

| 功能点 | 结果 | 现象与原样报错 |
| --- | --- | --- |
| `--version` | 行 | 退出 0，输出 `Version 7.1.1-rc` |
| `-p` | 行 | T1 `-p tsconfig.app.json --noEmit` 退出 0 |
| `-b` 增量 | 行 | 冷建构建两工程；无改动二次报 `is up to date` 跳过；修改 `pkg-a/src/index.ts` 后按依赖顺序重编 `pkg-a` 与 `pkg-b` |
| `--watch` | **不行** | 启动后立刻失败退出（退出码 1），无法监听文件变化。原样报错：`fswatch: watcher not available on this platform` → `fatal error: all goroutines are asleep - deadlock!` → `RuntimeError: unreachable` |
| `--pretty`（终端与管道） | 部分行（显式传参行，终端默认无色） | 终端（TTY）下不加 `--pretty` 默认不输出 ANSI 颜色（`wasip1` 无 `isatty` ioctl，Go 无法判 TTY）；显式加 `--pretty` 在终端与管道里均正常输出完整 ANSI 高亮与代码片段；管道默认无 ANSI |
| `--listFiles` | 行 | T1 退出 0，列 75 个文件，首行为 `bundled:///libs/lib.es5.d.ts`（标准库已内嵌在 `tsc.wasm` 内），末行为 `/work/t1/node_modules/vite/client.d.ts` |
| `node_modules/@types` 与 `paths` | 行 | 自定义 `@types/demo-global` 全局声明与 `@u/*` 路径别名均正确解析，正确代码退出 0，错类型报 `TS2322`（退出 2） |
| 符号链接包（pnpm 布局，`tests/fixtures/pm`） | 行 | `node_modules/{picocolors,chalk}` 指向相对符号链接 `.pnpm/<pkg>@<ver>/node_modules/<pkg>`，正确解析到 `.pnpm/` 内 `.d.ts`，配合 `skipLibCheck` 退出 0，错类型报 `TS2322` |
| `^C` 停下长检查（T3） | 行 | 运行 T3 1.5 s 后向 TTY 发送 `^C`（`0x03`），**0.4 ms** 内终止，退出码 `130`（`SIGINT`，因内核直接执行默认终止动作） |
| 同时跑两个 | 行 | 两个 T1 副本并行执行均退出 0，总耗时 **1218.6 ms**（仅比单次 1077.0 ms 多 13%，跨进程多 Worker 并行有效） |
| 附验：7.1 新选项与 `--api` | 行 | `f` 上 `"target": "es2026"`、`--disableDynamicImportExtensionRewriting` 均退出 0；将 `tsc.wasm` 包装成子进程传给 `tsserverPath` 时，`typescript/sync` 与 `typescript/async` 均正常返回 `export const x = 1;` |

#### 现有 TS 6 替身碰上 `typescript@7.1.1-rc`（第 2 问）

在空目录执行 `npm init -y && npm install -D typescript@7.1.1-rc`，原生 Node v22 与盒内各跑一遍：

| 测试项 | 装得上 | 盒内替身接上 | 原生 Node v22 | 盒内结果与原样报错 |
| --- | --- | --- | --- | --- |
| `npm install -D typescript@7.1.1-rc` | 是 | 否 | 退出 0（装主包 + `linux-x64`） | 退出 0（只装主包，无 `linux-wasm32` 可选包） |
| `npx tsc --version` | 是 | **是** | 退出 0：`Version 7.1.1-rc` | 退出 0：`Version 6.0.3`（stderr 提示安装 `typescript@~6.0.3` 替身） |
| `"target": "es2026"`（用 `Error.isError`、`Math.sumPrecise`） | 是 | 是 | 退出 0 | **失败**（退出 2）：`tsconfig.es2026.json(3,15): error TS6046: Argument for '--target' option must be: 'es6', 'es2015', ..., 'es2025', 'esnext'.`；`error TS2550: Property 'isError' does not exist on type 'ErrorConstructor'`；`error TS2339: Property 'sumPrecise' does not exist on type 'Math'.` |
| `--disableDynamicImportExtensionRewriting` | 是 | 是 | 退出 0 | **失败**（退出 1）：`error TS5023: Unknown compiler option '--disableDynamicImportExtensionRewriting'.` |
| `typescript/sync` 最小用例（`new API().transpileModule(...)`） | 是 | 是（经 `getExePath`） | 退出 0：`SYNC_OK: "export const x = 1;\n"` | **失败**（退出 1）：替身把 `--api` 转给 TS 6，`tsc` 输出明文报错首字节 `'e'` (`0x65`) 而非 Msgpack RPC 帧，原样报错：`Error: Expected fixed 3-element array (0x93), received: 0x65` (`at SyncRpcChannel.readTuple`) |
| `typescript/async` 最小用例（`await new API().transpileModule(...)`） | 是 | 是（经 `getExePath`） | 退出 0：`ASYNC_OK: "export const x = 1;\n"` | **失败**（退出 13）：子进程 TS 6 直接报错退出、不回应 stdio JSON-RPC，Promise 永不兑现，原样报错：`Warning: Detected unsettled top-level await` |
| `npm install -D @typescript/typescript-wasip1-wasm@7.1.1-rc` + `typescript/wasm` | 是 | **否** | 退出 0：`WASM_OK: "export const x = 1;\n"` | **通过**（退出 0）：`WASM_OK: "export const x = 1;\n"`（进程内 `WasmTransport` 自带最小 WASI 宿主，不走替身） |

### A6. 给主会话的结论（“替身换成官方 Wasm 版”的取舍）

- **利**：完整兼容 TS 7.1 新语言/选项（`target: es2026`、`--disableDynamicImportExtensionRewriting`）、进程 API（`typescript/sync` 与 `typescript/async` 经 `--api` 可通），诊断与 `tsc -b` 产物与原生 TS 7.1.1-rc 逐字节一致；且在 Chromium 同一页连跑时，第二次起在 T1（528.8 对 762.6 ms，快 1.44×）、T2-noop（153.4 对 185.9 ms，快 1.21×）、T2-incr（258.2 对 361.8 ms，快 1.40×）上反而快过 TS 6 替身。
- **弊**：冷启动（Node 宿主全部负载慢 **1.31×–1.74×**；Chromium T1 冷启动 1432.8 对 1053.1 ms 慢 **1.36×**）与未命中缓存场景显著慢于 TS 6；宿主内存多占 **368–752 MiB**（Node 宿主小工程即达 1.35–1.53 GiB，大工程 2.05 GiB，浏览器标签页内存预算压力大）；首次下载 tarball 大 **3.13×**（14.12 MB 对 4.52 MB）；并且**丢失 `--watch`**（`fswatch: watcher not available on this platform` 直接 deadlock trap，而现有 TS 6 替身能 watch 1100 个文件，见 [compat/npm-tools.md](compat/npm-tools.md) 第 24 项）以及终端自动 `--pretty`。
- **建议倾向（交主会话与用户拍板，本任务不改替身表）**：在官方 Wasm 版补齐 `--watch` 并缓解 53.6 MB 模块的冷编译内存/下载体积前，**不宜直接全量替换现有 TS 6 替身**（尤其会打断依赖 `tsc --watch` 的开发流）；但鉴于 Chromium 热运行已反超 TS 6 且 7.1 新语法/API 在 TS 6 下全部不可用，可考虑按显式 opt-in 开关或版本策略提供可选的官方 Wasm 替身，同时已验证 `typescript/wasm` 在盒内开箱可用。

---

## B. 官方 `wasip1` 目标的 Go 程序

使用官方稳定版 `go1.27.4`（linux-amd64，独立解压在工作站任务目录）。全部 10 个测试程序放在 [`prototypes/go-wasm/bench/`](../prototypes/go-wasm/bench/)，仅用 Go 标准库，每个目录一个 `main` 包。

### B1. 负载与参数标定

各计算/内存/GC/协程程序按参数标定，使原生单线程（`GOMAXPROCS=1`）落在 1.09–1.84 s；`walk` 构造自现有夹具 `node_modules`（`3 × tools/node_modules + pm/node_modules` 共 **20,200 个常规文件、229.7 MiB**），单次遍历读完所有文件并求字节和：

| 程序 | 参数 | 做什么 |
| --- | --- | --- |
| `hello` | 无 | 打印一行退出（量启动） |
| `sha` | `-mb 3072` | `crypto/sha256` 顺序处理 3072 MiB 伪随机缓冲 |
| `sort` | `-n 20000000` | 固定种子生成 2000 万个随机 `int` 并 `slices.Sort` |
| `flate` | `-mb 256` | `compress/gzip` 压缩再解压 256 MiB 伪随机文本 |
| `json` | `-n 310000 -rounds 2` | `encoding/json` 编解约 50.1 MB（50,107,003 B）结构 2 轮 |
| `alloc` | `-depth 18 -trees 10 -rounds 10` | 每轮建、拆 10 棵满二叉树（5,242,870 结点/轮 × 10 轮） |
| `chan` | `-pings 10000000 -fanout 10000 -fanrounds 40` | 两 goroutine 经无缓冲 channel 乒乓 1000 万次 + 1 万 goroutine 扇出汇总 40 轮 |
| `par` | `-mb 3072` | 同 `sha` 总量 3072 MiB，均分给 `GOMAXPROCS` 个 goroutine 并行（Wasm 恒为 1） |
| `walk` | `-dir <walktree> -rounds 1` | `filepath.WalkDir` 遍历 20,200 个文件并逐一读完求字节和（229,680,434 B） |
| `caps` | `-dial <host:port> -tmpdir <dir> -sigwait 5s` | 逐项探测网络、子进程、PID、主机名、管道、符号链接、chmod、sleep、SIGINT、环境变量与退出码 |

### B2. 编译产物体积（`go1.27.4`）

| 程序 | 原生 ELF（字节） | 原生 `gzip -9` | `wasip1/wasm` 默认（字节） | `wasm` `gzip -9` | `wasm -ldflags="-s -w"` | `-s -w` `gzip -9` |
| --- | --: | --: | --: | --: | --: | --: |
| `hello` | 2,350,841 | 1,415,575 | 2,482,523 | 715,883 | 2,438,003 | 700,358 |
| `sha` | 2,787,514 | 1,636,855 | 2,960,827 | 845,447 | 2,906,299 | 826,953 |
| `sort` | 2,484,687 | 1,491,605 | 2,655,151 | 761,378 | 2,608,111 | 745,078 |
| `flate` | 2,775,542 | 1,664,831 | 3,034,155 | 863,582 | 2,980,989 | 845,691 |
| `json` | 3,965,236 | 2,331,863 | 4,542,304 | 1,243,279 | 4,459,825 | 1,219,539 |
| `alloc` | 2,485,264 | 1,493,857 | 2,659,662 | 762,387 | 2,612,586 | 745,868 |
| `chan` | 2,498,059 | 1,501,401 | 2,679,031 | 767,977 | 2,631,443 | 752,113 |
| `par` | 2,803,941 | 1,643,284 | 2,977,171 | 849,850 | 2,922,257 | 831,456 |
| `walk` | 2,676,254 | 1,606,623 | 2,885,754 | 820,780 | 2,834,761 | 803,296 |
| `caps` | 3,866,108 | 2,252,612 | 4,060,309 | 1,116,052 | 3,985,460 | 1,092,886 |

注：Go `wasip1/wasm` 原始体积比原生 ELF 大 5%–15%，但压缩率显著更好（`gzip -9` 仅约原始的 27%–29%，约为原生 `gzip -9` 的一半）；`-ldflags="-s -w"` 只去掉 `name` 自定义段，仅省约 1.8%–2.2%。

### B3. 性能与内存（Node 宿主；Chromium `sha`/`chan`/`walk` 见末节）

#### 9 项基准汇总（5 次中位数，冷启动放括号内，倍数均相对原生 `GOMAXPROCS=1`）

| 程序 | 原生不限（ms） | 原生 `P=1`（ms） | 盒外 WASI（ms） | 盒外 / `P=1` | 盒内 WASI（ms） | 盒内 / `P=1` | 盒内 / 盒外 | 线性内存峰值（MiB） |
| --- | --: | --: | --: | --: | --: | --: | --: | --: |
| `hello` | 2.6 (冷 3.2) | 2.1 (冷 2.3) | 30.4 (冷 29.9) | 14.42× | **58.0** (冷 178.3) | **27.51×** | 1.91× | 2.81 |
| `sha` | 1106.3 (冷 1106.1) | 1138.5 (冷 1136.6) | 15249.7 (冷 14951.6) | 13.39× | **14861.4** (冷 15003.4) | **13.05×** | 0.97× | 4.50 |
| `sort` | 1141.1 (冷 1156.9) | 1106.3 (冷 1114.8) | 2187.3 (冷 2182.9) | 1.98× | **2169.2** (冷 2192.3) | **1.96×** | 0.99× | 156.00 |
| `flate` | 1847.5 (冷 1853.0) | 1839.9 (冷 1833.0) | 5439.1 (冷 5360.7) | 2.96× | **5339.9** (冷 5323.0) | **2.90×** | 0.98× | 11.75 |
| `json` | 1128.0 (冷 1207.2) | 1366.0 (冷 1401.7) | 7699.9 (冷 7782.9) | 5.64× | **7860.8** (冷 7699.8) | **5.75×** | 1.02× | 1127.50 |
| `alloc` | 808.7 (冷 812.6) | 1275.0 (冷 1230.0) | 4601.8 (冷 4649.9) | 3.61× | **4639.5** (冷 4645.7) | **3.64×** | 1.01× | 133.13 |
| `chan` | 1569.5 (冷 1542.3) | 1550.0 (冷 2240.1) | 8283.2 (冷 8236.2) | 5.34× | **8989.7** (冷 9230.5) | **5.80×** | 1.09× | 34.50 |
| `par` | 84.4 (冷 82.2) | 1087.6 (冷 1095.1) | 14705.4 (冷 14900.8) | 13.52× | **14959.2** (冷 15186.5) | **13.75×** | 1.02× | 5.50 |
| `walk` | 170.9 (冷 182.3) | 171.1 (冷 170.0) | 527.6 (冷 526.9) | 3.08× | **1281.3** (冷 1387.6) | **7.49×** | 2.43× | 7.63 |

关键观察：
- **计算型负载盒内几乎零额外损耗**：`sha`、`sort`、`flate`、`json`、`alloc`、`chan`、`par` 盒内/盒外比值为 **0.97×–1.09×**；倍率完全取决于 Go Wasm 代码生成与硬件指令差异：`sort`（1.96×）最接近原生；`flate`（2.90×）和 `alloc`（3.64×）居中；`json`（5.75×，同时 Wasm 线性内存膨胀到 1.10 GiB）与 `chan`（5.80×；Go 的 Wasm 后端切协程要退栈再重入，推测是主因）偏慢；`sha`/`par` 慢达 **13.05×–13.75×**，因原生 x86-64 使用硬件 SHA-NI 汇编而 Wasm 退回标量纯 Go 实现。
- **系统调用与启动开销明显**：`walk`（20,200 文件、每次 open/stat/read/close 经 `node:wasi` → WALI 通道 → 内核 memfs）盒内比盒外 WASI 慢 **2.43×**（相对原生 `P=1` 慢 **7.49×**）；`hello` 盒内暖启动 58.0 ms 中，Wasm 编译 2.5 ms + 运行 9.3 ms，其余 ~46 ms 为盒内 Node 进程启动。
- **盒内 `node:wasi` 兼容性**：9 项基准与 `caps` 均未碰到盒内 `src/nodejs/bindings/wasi.ts` 缺口，无需修改产品代码。

#### `par` 多线程扩展（第 4 问，3072 MiB SHA-256）

| 配置 | 冷启动（ms） | 中位数（ms） | 范围（ms） | 相对 `P=1` 加速比 | 盒外 Max RSS（MiB） |
| --- | --: | --: | --: | --: | --: |
| 原生 `GOMAXPROCS=1` | 1095.1 | **1087.6** | 1085.0–1090.9 | 1.00× | 5.9 |
| 原生 `GOMAXPROCS=2` | 547.4 | **548.4** | 545.1–553.7 | **1.98×** | 7.9 |
| 原生 `GOMAXPROCS=4` | 283.7 | **280.2** | 278.4–287.2 | **3.88×** | 12.2 |
| 原生 `GOMAXPROCS=8` | 149.8 | **147.2** | 145.7–150.8 | **7.39×** | 14.9 |
| 原生 `GOMAXPROCS=16` | 83.5 | **83.2** | 83.0–83.8 | **13.07×** | 25.1 |
| 原生不限（16 线程） | 82.2 | **84.4** | 82.7–84.9 | **12.88×** | 25.5 |
| 盒外 WASI（单线程） | 14900.8 | 14705.4 | 14664.2–15073.5 | 0.07×（慢 13.52×） | 70.2 |
| 盒内 WASI（单线程） | 15186.5 | 14959.2 | 14925.5–15289.0 | 0.07×（慢 13.75×；相对 16 核慢 **179.8×**） | — |

#### `caps` 功能探测（原生 vs 盒外 WASI vs 盒内 WASI）

在原生、盒外 WASI 与盒内 WASI（开启 `network: { direct: true, allowPrivate: true }` 并起宿主机 TCP 监听端口）各跑一遍 `caps`（完整日志见 `out/logs/b3-caps.log`）：

| 能力项 | 原生 Go | 盒内 `wasip1` | 结论与原样报错 / 说明 |
| --- | --- | --- | --- |
| `net.Dial("tcp", ...)` | 行（连上真实端口） | **不行** | Go `wasip1` 走 `net/net_fake.go` 进程内假网络，连不通任何外部 TCP 端口。原样报错：`dial tcp 10.0.2.2:33461: address 10.0.2.2:33461: connect: Connection refused`（盒外亦同：`dial tcp 127.0.0.1:33461: ... connect: Connection refused`） |
| `net.Listen("tcp", "127.0.0.1:0")` | 行（真实监听端口） | **假通过（不行）** | 返回 `OK: 127.0.0.1:2`，仅是 `net/net_fake.go` 在进程内存表里分配的假端口（从 1/2 起自增），并未打开操作系统/盒子套接字，外部与 Portal 均无法访问 |
| `net.LookupHost` | 行（`[127.0.0.1]`） | **仅 `/etc/hosts` 行；真 DNS 不行** | 盒内因预开 `/`，查 `localhost` 读 `/etc/hosts` 返回 `[127.0.0.1 ::1]`；未命中 hosts 走 UDP DNS 时（如盒外仅预开 `/tmp`），经 `net_fake.go` 失败，原样报错：`lookup localhost on [::1]:53: write udp 127.0.0.1:10->[::1]:53: write: Connection reset by peer` |
| `os/exec`（`/bin/true`） | 行（`exit=0`） | **不行** | 盒内原样报错：`fork/exec /bin/true: Not implemented on wasip1`（盒外未预开 `/dev` 时更早报 `open /dev/null: Invalid argument`） |
| `os.Getpid` | 行（真实 PID） | **假值** | 恒返回硬编码 `pid=3`（`syscall/syscall_wasip1.go` 写死 `Getpid()=3`、`Getppid()=2`） |
| `os.Hostname` | 行（宿主机名） | **假值** | 恒返回硬编码 `"wasip1"`（长度 6，`syscall.Sysctl("kern.hostname")` 写死） |
| `os.Pipe` | 行（`read="ping"`） | **不行** | 盒内外均原样报错：`pipe: Not implemented on wasip1` |
| `os.Symlink` & `os.Readlink` | 行 | **行** | 经 WASI `path_symlink` / `path_readlink` 返回 `target="caps-target.txt"` |
| `os.Chmod(0755)` | 行（`mode=0755`） | **静默无效（不行）** | `Chmod` 返回 `nil` 但不改权限，`os.Stat` 仍报 `mode=0600`（`syscall/fs_wasip1.go` 中 `Chmod` 仅调 `Stat` 占空，`setDefaultMode` 恒填文件 `0600`/目录 `0700`） |
| `time.Sleep(10ms)` | 行（实测 10.12 ms） | **行** | 盒外 10.18 ms、盒内 10.78 ms（走 WASI `poll_oneoff`） |
| `signal.Notify(SIGINT)` | 行（250.7 ms 收到 `interrupt`） | **不行** | `wasip1` 无信号投递；发 `^C`/`kill -INT` 时直接终止宿主 Node 进程（盒内退出码 `130`、信号 `2`，Go 清理逻辑无法执行）；不发信号则超时（`timeout after 100ms without receiving SIGINT`） |
| 环境变量与参数 | 行 | **行** | `CAPS_TEST_ENV="hello-caps"` 与全部命令行参数完整透传 |
| `os.Exit(7)` | 行（退出码 7） | **行** | 盒内外均准确返回退出码 `7` |

### B4. 二进制形状与 `tools/prepare-wasm.mjs`（给路线图后两步）

使用 [`prototypes/go-wasm/inspect-wasm.mjs`](../prototypes/go-wasm/inspect-wasm.mjs)（同时与 `WebAssembly.Module.imports()`/`exports()` 交叉校验，全部 `apiMatch=true`）解析 `hello.wasm` 与 `tsc.wasm`（完整 JSON 见 `out/b4-shapes.json`）：

| 项 | `hello.wasm`（`go1.27.4`） | `tsc.wasm`（`7.1.1-rc`） |
| --- | --- | --- |
| 文件大小 | 2,482,523 B（2.37 MiB） | 53,575,187 B（51.09 MiB） |
| 导入模块与个数 | `wasi_snapshot_preview1` 共 **16** 个（含重复：`fd_write` 出现 2 次，15 个去重名） | `wasi_snapshot_preview1` 共 **33** 个（含重复：`fd_write`/`proc_exit`/`path_unlink_file`/`path_remove_directory`/`path_filestat_get`/`path_readlink` 各出现 2 次，27 个去重名） |
| 导入函数清单 | `sched_yield`, `proc_exit`, `args_get`, `args_sizes_get`, `clock_time_get`, `environ_get`, `environ_sizes_get`, `fd_write`(×2), `random_get`, `poll_oneoff`, `fd_close`, `fd_fdstat_get`, `fd_fdstat_set_flags`, `fd_prestat_get`, `fd_prestat_dir_name` | 同左全部 15 个去重名，另加 `fd_pread`, `fd_read`, `fd_readdir`, `fd_filestat_get`, `path_create_directory`, `path_filestat_get`(×2), `path_filestat_set_times`, `path_readlink`(×2), `path_remove_directory`(×2), `path_unlink_file`(×2), `path_open`, `sock_accept`（外加 `proc_exit`×2） |
| 导出清单 | **2** 个：`_start` (func#1359), `memory` (memory#0) | **15** 个：`_start` (func#19375), `typescript_initialize` (func#1689), `memory` (memory#0), 及 12 个 reactor RPC 导出（`create_session`, `start_session`, `close_session`, `get_request_buffer`, `send_message`, `receive_message`, `set_file`, `read_file`, `remove_file`, `response_ptr`, `response_len`, `response_method_len`） |
| 内存声明 | 模块**自带**（非导入），`flags=0`，`initial=36` 页（2.25 MiB），**无上限**，**非共享**，32 位 | 模块**自带**（非导入），`flags=0`，`initial=400` 页（25.00 MiB），**无上限**，**非共享**，32 位 |
| 全局变量个数 | **8** 个（0 导入，8 模块内定义，全部可变） | **8** 个（0 导入，8 模块内定义，全部可变） |
| 函数个数 | **1,627**（16 导入 + 1,611 定义） | **19,376**（33 导入 + 19,343 定义） |
| 数据段 | **27,122** 个，全部为**主动段**（0 被动段），有效载荷 711,176 B | **100,000** 个（触及 Wasm 引擎单模块数据段上限），全部为**主动段**（0 被动段），有效载荷 22,902,110 B |
| 最大 5 个函数（字节） | `#1618` `fmt.__pp_.printValue` (25,200 B)、`#776` `runtime.findRunnable` (12,507 B)、`#1524` `internal_fmtsort.compare` (10,792 B)、`#362` `runtime.gcMarkTermination` (10,407 B)、`#499` `runtime.__sweepLocked_.sweep` (10,262 B) | 无 `name` 段：`#6580` (**186,287 B**)、`#8006` (141,964 B)、`#16034` (117,474 B)、`#18296` (107,362 B)、`#13160` (103,499 B) |
| `target_features` 段 | **无** | **无** |
| `producers` 段 | `language`: `Go go1.27.4`；`processed-by`: `Go cmd/compile go1.27.4` | `language`: `Go go1.27.4-1-microsoft`；`processed-by`: `Go cmd/compile go1.27.4-1-microsoft` |
| 其他自定义段 | `go:buildid` (114 B)、`producers` (71 B)、`name` (44,544 B) | `go:buildid` (114 B)、`producers` (95 B)（已 strip `name`） |

#### `node tools/prepare-wasm.mjs <入> <出>`（默认选项）实测

| 产物 | 是否通过 | 耗时（ms） | 处理前（字节） | 处理后 | 现象与原样报错 |
| --- | --- | --: | --: | --- | --- |
| `hello.wasm` | **拒收（崩溃，退出 1）** | 633.5 | 2,482,523 | 无输出 | `Aborted(Assertion failed: has \|\| !hasBulkMemory(), at: /home/runner/work/binaryen.js/binaryen.js/binaryen/src/wasm-features.h,183,hasBulkMemoryOpt)` |
| `tsc.wasm` | **拒收（崩溃，退出 1）** | 7319.9 | 53,575,187 | 无输出 | 同上：`Aborted(Assertion failed: has \|\| !hasBulkMemory(), at: /home/runner/work/binaryen.js/binaryen.js/binaryen/src/wasm-features.h,183,hasBulkMemoryOpt)` |

原因定位（只记录，不改 `tools/prepare-wasm.mjs`）：Go 编译器输出的 `.wasm` 不带 `target_features` 自定义段，Binaryen 读入后 `mod.getFeatures()` 不含 `BulkMemoryOpt`；而 `tools/prepare-wasm.mjs:118` 在 `readModule()` 中只按位或进了 `F.BulkMemory` 而未同步打开 `F.BulkMemoryOpt`，触发 Binaryen 内部断言（C/Rust 经 `wasm-ld` 产出的模块因 `target_features` 已自带 `bulk-memory-opt` 故未触发）。此外，后续路线图若要把 Go 编成 h5box 原生 `linux/wasm32` 多线程模块，还需注意：Go 当前产出非导入非共享内存、无上限、且含高达 27k–100k 个主动数据段（多线程需改为共享导入内存 + 被动段或一次初始化，否则新线程实例化会重复覆盖内存）。

### B5. `esbuild` 多线程扩展与盒内替身（第 4 问另一半）

输入命令：`esbuild src/index.ts --bundle --format=esm --outfile=/dev/null`（在 T3 仓快照上直接跑通，打包体积 211.8 kb，无需回退 `npm run build`）；版本 `esbuild@0.28.2` / `esbuild-wasm@0.28.2`。盒内使用纯净 `esbuild-0.28.2.tgz`（未经过 Linux postinstall 覆盖原生 ELF）触发盒内既有 `ESBUILD_BINARY_PATH` 替身：

| 配置 | 冷启动（ms） | 中位数（ms） | 范围（ms） | 相对 `P=1` 加速比 / 倍率 | Max RSS（MiB） |
| --- | --: | --: | --: | --: | --: |
| 盒外原生 `GOMAXPROCS=1` | 18.9 | **18.6** | 18.2–19.3 | 1.00× | 26.5 |
| 盒外原生 `GOMAXPROCS=2` | 12.6 | **12.7** | 12.4–13.3 | **1.46×**（更快） | 26.4 |
| 盒外原生 `GOMAXPROCS=4` | 10.5 | **10.3** | 9.9–11.2 | **1.81×**（更快，峰值） | 28.3 |
| 盒外原生 `GOMAXPROCS=8` | 10.5 | **10.6** | 10.3–11.6 | **1.76×**（更快） | 32.3 |
| 盒外原生 `GOMAXPROCS=16` | 11.3 | **11.8** | 10.9–13.0 | **1.57×**（更快） | 36.3 |
| 盒外原生默认（不限） | 14.3 | **12.4** | 12.3–13.5 | **1.50×**（更快） | 34.5 |
| 盒外 `esbuild-wasm`（Node v22） | 548.1 | **512.1** | 505.8–513.7 | 慢 **27.59×** | 382.4 |
| 盒内 `esbuild` 替身（Node v26） | 2997.3（含首次装替身） | **353.4** | 349.3–378.1 | 慢 **19.04×** | 1010.2（整个宿主） |

说明：对于 211.8 kb 的中型打包任务，原生 esbuild 在 4 线程达到峰值（**1.81×**），8/16 线程因调度开销略有回落；盒内 `esbuild` 替身（Node v26）暖运行 353.4 ms（其中 esbuild 自身报告 `Done in 259ms`），比盒外 Node v22 的 `esbuild-wasm`（512.1 ms）还快 31%，但仍比原生单线程慢 19.04×，比原生 4 线程慢 34.5×。

---

## Chromium 页面内实测

使用 [`prototypes/go-wasm/chromium-bench.mjs`](../prototypes/go-wasm/chromium-bench.mjs) 在回归浏览器镜像 `h5box-playwright:1.63-all`（Chromium `153.0.8010.12`，独占排队、`--cpuset-cpus 0-15`、`--shm-size 4g`、`--tmpfs /tmp`）内驱动演示页 `dev.html?node=1`，每组先 `boot({ jsExecutables: true })` 起干净盒子（起盒耗时 **39.3–42.0 ms**），将宿主机工作目录打包为未压缩 tar 经单次 `fetch` + `busybox tar -xf` 灌入 memfs（`e` 组预置 `~/.cache/h5box/standins/typescript@~6.0.3` 避免离线网络影响），然后每项 1 次冷运行 + 5 次热运行取中位数（原始记录见 `out/chromium-runs.tsv`、`out/chromium-summary.tsv`、`out/logs/chromium.log`）。

### A3 配置 `g`：Chromium 内 `e`（TS 6 替身）对 `f`（`tsc.wasm`）

| 负载 | Chromium `e` 中位数（冷） | Chromium `f` 中位数（冷） | `g(f) / g(e)`（冷比） | `g(f)` 编译 / 运行（ms） | `g(f) / Node f` | `g(f) / 原生 b1` | `g(f)` 线性内存 |
| --- | --: | --: | --: | --: | --: | --: | --: |
| **T1**（小） | 762.6 ms (冷 1053.1) | **528.8 ms** (冷 1432.8) | **0.69×** (冷 1.36×) | 25.9 / 384.3 | **0.49×** | 5.23× | 87.0 MiB |
| **T2-cold** | 893.3 ms (冷 890.0) | **999.1 ms** (冷 1143.8) | **1.12×** (冷 1.29×) | 27.1 / 860.4 | **0.64×** | 5.57× | 94.5 MiB |
| **T2-noop** | 185.9 ms (冷 178.2) | **153.4 ms** (冷 165.4) | **0.82×** (冷 0.93×) | 30.7 / 15.7 | **0.54×** | 34.46× | 29.0 MiB |
| **T2-incr** | 361.8 ms (冷 351.1) | **258.2 ms** (冷 272.1) | **0.71×** (冷 0.78×) | 29.5 / 126.2 | **0.40×** | 7.66× | 48.0 MiB |

关键现象（Chromium 里 `f` 连跑比 Node 宿主快 **1.6×–2.5×** 并反超 `e`）：
- `T1 f` 第一次 `run_ms = 1269.0 ms`（墙钟 1432.8 ms，比 `e` 第一次 1053.1 ms 慢 **1.36×**）。
- 第二次起 `run_ms` 降到 **381–433 ms**（降幅约 3×）；同页随后的 `T2-noop` `run_ms` 只有 **15.7 ms**（Node 宿主 `f` 为 117.7 ms，差 **7.5×**）、`T2-incr` **126.2 ms**（Node 宿主 `f` 为 534.2 ms）。
- 原因没查实。Node 宿主那边也是在起好的盒子里连跑（`T1 f` 第一次 1171.6 ms、中位数 1077.0 ms），几乎不见提速，所以不是“每次新起进程”造成的；两边 V8 版本不同（Node v22 对 Chromium 153），推测是新版 V8 在 Worker 之间复用了已编好的机器码。

### B3 Chromium：`sha`、`chan`、`walk`

| 程序 | 原生 `P=1`（ms） | Node 盒内 `wasi-box`（ms） | Chromium 盒内（ms，冷放括号） | Chromium / `P=1` | Chromium / Node 盒内 | 线性内存峰值 |
| --- | --: | --: | --: | --: | --: | --: |
| `sha` (`-mb 3072`) | 1138.5 | 14861.4 | **16838.7** (冷 17093.6) | **14.79×** | 1.13× | 4.50 MiB |
| `chan` (`10M + 10k×40`) | 1550.0 | 8989.7 | **9245.6** (冷 8991.7) | **5.97×** | 1.03× | 34.50 MiB |
| `walk` (`20,200 文件`) | 171.1 | 1281.3 | **898.5** (冷 973.5) | **5.25×** | **0.70×** | 7.63 MiB |

说明：
- 纯计算 `sha` 与协程 `chan` 在 Chromium 153 中与 Node 宿主处于同一量级（1.03×–1.13×，Wasm 线性内存完全一致）。
- 系统调用密集的 `walk` 在 Chromium 153 里反而比 Node v22 宿主快 **30%**（898.5 ms 对 1281.3 ms）；没拆开量，两边的 V8 版本与 Worker 实现都不同。
