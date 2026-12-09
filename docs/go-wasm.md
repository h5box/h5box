# Go 编译到 WebAssembly 在 h5box 中的实测

> 实测日期 2026-12-06，脚本与基准源码见 [`prototypes/go-wasm/`](../prototypes/go-wasm/)，原始 `.tsv`/日志存工作站 `w67-go-measure/out/`。**口径提示**：本文“盒内 WASI”与 `f` 均在内核支持直跑 WASI 之前经盒内 `node:wasi` 测得；内核现已直接运行 `wasip1` 程序，省去 Node 启动与每次编译：`hello` 降至 Node 宿主 2.75 ms / Chromium 153 1.15 ms，`walk` 提速 1.63× / 1.70×，B 节纯计算基准按直跑重测持平（`chan` 慢 1.4%–1.9%，其余快 0.2%–6.5%，1.96×–13.75× 倍率仍为当前值），`tsc.wasm` 在 Node 与 Chromium 上 T1/T2 暖中位数均已反超 TS 6 替身（工作站重测见 [wasi.md](wasi.md)“数字”）。
> 测试版本：Go `go1.27.4`、`typescript@7.1.1-rc`、`@typescript/typescript-wasip1-wasm@7.1.1-rc`、`typescript@6.0.3`、`esbuild@0.28.2`、`esbuild-wasm@0.28.2`；原生对照与盒宿主均为 Node `v22.23.5`，盒内 `node` 报 `v26.13.1`（跑在宿主 V8 上；`demo/rootfs.h5img`、`apps-sc3a-spawn.tgz`），Chromium `153.0.8010.12`（`h5box-playwright:1.63-all`）。

## 四个问题的一句话结论

1. **官方 TS 7.1 Wasm 版当 `tsc` 用**：经 `node:wasi` 时 Node 宿主全负载慢于 TS 6 替身 **1.31×–1.74×**（Chromium 同页连跑第二次起已在 T1 **0.69×**、T2-noop **0.82×**、T2-incr **0.71×** 反超），内核直跑 WASI 落地后在 Node 与 Chromium 上 T1/T2 暖中位数均已快过 TS 6（[wasi.md](wasi.md)“数字”），且诊断与 `tsc -b` 产物和原生 7.1.1-rc 逐字节一致；**但**宿主常驻内存多占 **368–752 MiB**、峰值 2.05 GiB（经 `node:wasi` 测得，直跑未重测 RSS 与 T3；盒外单跑 `c` 本身即占 1.06–1.53 GiB）、首次下载 tarball 大 **3.13×**（14.12 vs 4.52 MB）、**缺 `--watch`** 与终端自动 `--pretty`，故当前替身仍留在 TS 6。
2. **现有 TS 6 替身碰上 TS 7.1 项目**：`npm install -D typescript@7.1.1-rc` 可装且替身照常接上 `tsc`（报 `Version 6.0.3`），但 7.1 新选项（`"target": "es2026"`、`--disableDynamicImportExtensionRewriting`）与原生进程 API（`typescript/sync`、`typescript/async`）全败；加装 `@typescript/typescript-wasip1-wasm` 后，走进程内 Wasm reactor 的 `typescript/wasm` 不经替身即可直接工作。
3. **官方 `wasip1` Go 程序倍率与缺口**：相对原生单线程 Go（`GOMAXPROCS=1`），纯计算/内存/GC/协程负载慢 **1.96×–5.80×**（`sort` 1.96×、`flate` 2.90×、`alloc` 3.64×、`json` 5.75×、`chan` 5.80×；缺硬件 SHA-NI 的 `sha`/`par` 为 **13.05×–13.75×**；Chromium 内 `sha` 14.79×、`chan` 5.97×；内核直跑重测持平）；经 `node:wasi` 时系统调用密集型 `walk` 在 Node 宿主慢 **7.49×**、Chromium 慢 **5.25×**，启动 `hello` 慢 **27.51×**（内核直跑均显著提速，见 [wasi.md](wasi.md)“数字”）；真实网络（`net.Dial`/`net.Listen`/UDP DNS 均为进程内假网络）、`os/exec`、`os.Pipe`、`os.Chmod` 持久化、`signal.Notify`、真实 `Getpid`/`Hostname` 均不可用。
4. **多线程值多少**：在 8 物理核 / 16 硬件线程上，原生 Go 多线程相对单线程在并行 SHA-256（`par`）上快 **7.39×**（8 线程）/ **13.07×**（16 线程），TS 7.1 大工程类型检查（T3）快 **3.63×**（4 线程）/ **4.05×**（8 线程），小型打包 `esbuild` 快 **1.81×**（4 线程封顶），甚至单线程语义的 GC 基准 `alloc` 亦靠并发 GC 快 **1.58×**。

## 环境、量法与上游坑

- **隔离与计时**：Linux x86-64，任务队列为空时单进程固定在 `taskset -c 0-15`（8 物理核 / 16 线程），`performance.now()` 先跑 1 次冷启动再连跑 5 次取中位数；Chromium 经 [`prototypes/go-wasm/chromium-bench.mjs`](../prototypes/go-wasm/chromium-bench.mjs) 驱动 `dev.html?node=1`（`--shm-size 4g --tmpfs /tmp`，每组起干净盒子 **39.3–42.0 ms**，未压缩 tar 单次 `fetch` + `busybox tar -xf` 灌入 memfs）。
- **起盒与内存口径**：Node 宿主挂 `demo/rootfs.h5img` **65.84 ms**，首跑 `sh -c true` **28.41 ms**，`node -e 0` 冷 **89.74 ms** / 暖 **26.55 ms**。盒外与盒内 Max RSS 均以 `/usr/bin/time -v` 测量；盒内经 `node bin/h5box.mjs --rootfs demo/rootfs.h5img --js-executables …` 跑同负载量整个宿主进程（含内核与宿主 V8，非盒内单进程；基线 `sh -c true` **311.2 MiB**、`node -e 0` **330.1 MiB**）；Wasm 线性内存记导出 `memory.buffer.byteLength` 最终值（只增不减，即峰值）。
- **WASI 启动脚本与 `--preopen` 口径**：`node:wasi` 口径的盒内外测试共用同一份 [`prototypes/go-wasm/run-wasi.mjs`](../prototypes/go-wasm/run-wasi.mjs)，但 `--preopen` 范围不同——盒内预开 `/`，盒外仅预开项目目录与包目录（`caps` 盒外仅预开 `/tmp`），因此下文 `caps` 中 `LookupHost` 读 `/etc/hosts`、`os/exec` 碰 `/dev/null` 在盒内外报错不同。
- **上游 Node v22 `node:wasi` 崩溃坑**：原生对照 Node `v22.23.5` 直接将 `wasi.getImportObject()` 传给 `WebAssembly.instantiate` 跑 `tsc.wasm -b`，在 TurboFan 编译后因 C++ V8 Fast API 绑定（定位到 `fd_read`、`path_filestat_get`、`path_open`）触发 **`SIGSEGV`（退出码 139）**。`prototypes/go-wasm/run-wasi.mjs` 在原生 Node `< 24` 上对 `wasi_snapshot_preview1` 导入套薄 JS 包装绕过（快于 `--no-turbo-fast-api-calls`：T1 中位数 **923 vs 964 ms**）；盒内 Node `v26.13.1` 的 `node:wasi` 为纯 JS 实现（`src/nodejs/bindings/wasi.ts` + `src/shared/wasi.ts`），无此崩溃、无需包装。

## A. TypeScript 7.1 官方 Wasm 版

### A0. 体积

| 包 / 产物 | tarball（字节） | 装好后包目录（字节） | 文件数 | 备注 |
| --- | --: | --: | --: | --- |
| `typescript@7.1.1-rc` | 605,690 (591 KiB) | 4,283,538 (4.09 MiB) | 383 | 含 JS API 与启动器；linux-x64 另拉可选平台包后共 34,927,511 B |
| `@typescript/typescript-wasip1-wasm@7.1.1-rc` | **14,116,552** (13.46 MiB) | **57,506,236** (54.84 MiB) | 126 | 含 `lib/tsc.wasm` 与 116 份 `lib.*.d.ts`；较 TS 6 下载 **3.13×**、磁盘 **2.36×** |
| `@typescript/typescript-linux-x64@7.1.1-rc`（对照） | 11,169,080 (10.65 MiB) | 30,641,707 (29.22 MiB) | 122 | 原生 Go `lib/tsc` 26,714,272 B（`gzip -9` 10,451,990 B） |
| `typescript@6.0.3`（现替身） | 4,515,854 (4.31 MiB) | 24,346,827 (23.22 MiB) | 140 | 纯 JS 实现 |

`lib/tsc.wasm`（`7.1.1-rc`）原始 **53,575,187 B（51.09 MiB）**，`gzip -9` **13,429,410 B（12.81 MiB，25.1%）**，`brotli -11` **9,863,320 B（9.41 MiB，18.4%）**。

### A2. 负载（T1–T3）与正确性

- **T1（小）**：`tests/fixtures/vite-react-ts`（`create-vite@9.3.4` react-ts 模板，2 个引用配置，`--listFiles` 75 文件），`tsc -b`。
- **T2（中）**：`tests/integration/nodejs-tools.test.ts` 的 Project References（`pkg-a` → `pkg-b`，置于 `tests/fixtures/tools` 夹具内），`tsc -b` 分冷构建（`T2-cold`）、无改动（`T2-noop`）、改 `pkg-a/src/index.ts` 增量（`T2-incr`）。
- **T3（大）**：本仓库源码快照（含 `src`/`tests` 等与 `node_modules`，不含 `.git`/`.cache`/`dist`/`demo`，**583 个 `.ts`、215,264 行**），`tsc --noEmit -p .`。
- **正确性**：T1/T2/T3 各注入 1 处类型错误后，`a`/`c`/`e`/`f` 均返回退出码 `2`、诊断条数 `1` 且 `文件:行:列` 与 TS 码完全一致（`src/App.tsx:124:14 TS2322`、`pkg-b/src/index.ts:2:34 TS2345`、`src/index.ts:522:14 TS2322`）；干净 `tsc -b` 产出的全部 8 个文件（T1 两份 `.tsbuildinfo`，T2 `pkg-a`/`pkg-b` 各 `.js`/`.d.ts`/`.tsbuildinfo`），原生 `a` 与盒内 `f` 文件名、字节数及 SHA-256 **逐字节一致**。

### A3. 耗时与内存（Node 宿主与 Chromium 页面 `g`）

配置：`a` 原生 7.1、`b1`–`b8` 原生限核、`c` 盒外 Wasm、`d` 盒外 TS 6、`e` 盒内 TS 6 替身（`typescript@7.1.1-rc` 的 `bin/tsc` 触发 `@typescript/typescript-linux-wasm32` → `typescript@~6.0.3`）、`f` 盒内 `tsc.wasm`（经 `node:wasi`）。

**Node 宿主耗时（5 次中位数 / 括号内冷启动，ms）**：

| 负载 | `a` 原生 7.1 | `b1` 1核 | `b2` 2核 | `b4` 4核 | `b8` 8核 | `c` 盒外 Wasm | `d` 盒外 TS 6 | `e` 盒内 TS 6 | `f` 盒内 Wasm | `f / e` | `f / b1` | `f / a` |
| --- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| **T1** | 42.7 (73.6) | 101.1 (106.5) | 63.4 | 38.3 | 36.7 | 1090.2 (1202.7) | 591.3 (580.5) | **775.4** (4209.4) | **1077.0** (1171.6) | **1.39×** | 10.65× | 25.22× |
| **T2-cold** | 132.2 (130.9) | 179.3 (177.9) | 135.7 | 130.7 | 129.2 | 1616.5 (1729.5) | 928.6 (911.5) | **1072.9** (4300.4) | **1562.8** (1621.1) | **1.46×** | 8.72× | 11.82× |
| **T2-noop** | 5.0 (6.1) | 4.5 (5.4) | 4.5 | 5.3 | 5.4 | 495.8 (478.8) | 41.5 (42.2) | **164.5** (174.3) | **286.4** (226.2) | **1.74×** | 64.37× | 57.63× |
| **T2-incr** | 29.0 (29.6) | 33.7 (34.2) | 24.2 | 22.8 | 25.7 | 718.1 (715.3) | 243.4 (244.0) | **403.7** (376.4) | **647.0** (626.4) | **1.60×** | 19.20× | 22.33× |
| **T3** | 484.4 (506.1) | 1944.4 (1906.3) | 979.9 | 536.1 | 479.7 | 10581.8 (10481.1) | 7949.7 (7947.9) | **8351.4** (12127.0) | **10937.5** (10913.2) | **1.31×** | 5.63× | 22.58× |

- `e` 冷启动含首次经 npm 装 `typescript@~6.0.3` 到 `~/.cache/h5box/standins/`（约 3.3–3.5 s，装一次后复用）；`c`/`f` 的 `WebAssembly.compile` 中位数仅 **30.7–45.9 ms**（`T2-noop` 中 `c` 墙钟 495.8 ms 远高于 compile 31.2 + run 147.4 ms，含每次新起 Node 进程与读 53.6 MB 文件，多出的约 317 ms 未拆开量；`f` 墙钟 286.4 ms 中 compile 45.9 + run 117.7 ms）。
- 重负载 T3 上 `f` 比盒外 `c` 仅多 **3.4%**，瓶颈在单线程 Go Wasm 执行速度（相对原生单线程 `b1` 慢 **5.44×–5.63×**），而非盒子。内核直跑 WASI 后（免每次起 Node 与重编译）T1/T2 暖中位数均反超 `e`（直跑未重测 T3 与 RSS，且首次冷跑仍显著偏慢），见 [wasi.md](wasi.md)“数字”。

**内存（Max RSS 与括号内 Wasm 线性内存峰值，MiB）**：

| 负载 | `a` 原生 7.1 | `b1` 1核 | `c` 盒外 Wasm (线性) | `d` 盒外 TS 6 | `e` 盒内宿主（暖替身） | `f` 盒内宿主 (线性) | `f − e` 宿主 RSS |
| --- | --: | --: | --: | --: | --: | --: | --: |
| **T1** | 90.3 | 83.7 | 1139.8 (87.5) | 245.4 | **735.1** (冷 801.5) | **1348.6** (87.0) | **+613.5** |
| **T2-cold** | 91.2 | 90.5 | 1160.9 (97.5) | 253.4 | **773.9** | **1525.4** (97.0) | **+751.5** |
| **T2-noop** / **T2-incr** | 20.1 / 49.1 | 17.8 / 44.5 | 1057.8 (29.0) / 1069.6 (47.0) | 62.6 / 145.2 | 未单测 | 未单测 (29.0 / 47.0) | — |
| **T3** | 491.5 | 515.3 | 1526.5 (511.5) | 970.8 | **1681.5** | **2049.3** (509.5) | **+367.8** |

`tsc.wasm` 哪怕在 `T2-noop` 仅用 29 MiB 线性内存，盒外 `c` 常驻内存已达 **1057.8 MiB**（盒内宿主 1348.6–2049.3 MiB），大头推测在 53.6 MB 模块编出的机器码与编译过程（未拆开量），对浏览器标签页内存预算压力远高于 TS 6。

**Chromium 153 页面内配置 `g`（预置 `~/.cache/h5box/standins/typescript@~6.0.3`，ms）**：

| 负载 | Chromium `e` 中位数（冷） | Chromium `f` 中位数（冷） | `g(f) / g(e)`（冷比） | `g(f)` 编译 / 运行 | `g(f) / Node f` | `g(f) / b1` | `g(f)` 线性内存 |
| --- | --: | --: | --: | --: | --: | --: | --: |
| **T1** | 762.6 (1053.1) | **528.8** (1432.8) | **0.69×** (1.36×) | 25.9 / 384.3 | **0.49×** | 5.23× | 87.0 MiB |
| **T2-cold** | 893.3 (890.0) | **999.1** (1143.8) | **1.12×** (1.29×) | 27.1 / 860.4 | **0.64×** | 5.57× | 94.5 MiB |
| **T2-noop** | 185.9 (178.2) | **153.4** (165.4) | **0.82×** (0.93×) | 30.7 / 15.7 | **0.54×** | 34.46× | 29.0 MiB |
| **T2-incr** | 361.8 (351.1) | **258.2** (272.1) | **0.71×** (0.78×) | 29.5 / 126.2 | **0.40×** | 7.66× | 48.0 MiB |

- **Chromium 连跑提速现象（原因未查实）**：同页内 `T1 f` 首次 `run_ms = 1269.0 ms`（墙钟 1432.8 ms，慢于 `e` 首次 1.36×），第二次起骤降至 **381–433 ms**（降约 3×）；随后 `T2-noop` `run_ms` 仅 **15.7 ms**（Node 宿主 `f` 为 117.7 ms，差 **7.5×**）、`T2-incr` 仅 **126.2 ms**（Node 宿主 534.2 ms）。暖盒 Node v22 宿主连跑几乎无此提速（`T1 f` 冷 1171.6 / 中位 1077.0 ms），推测是 Chromium 153 新版 V8 在 Worker 间复用了已编译机器码。

### A5. 功能缺口、TS 6 替身碰上 7.1 与取舍

- **`tsc.wasm`（`f`）可用项与两项缺口**：`--version`（`Version 7.1.1-rc`）、`-p`、`-b` 增量、`--listFiles`（标准库已内嵌为 `bundled:///libs/lib.es5.d.ts`）、`@types`/`paths`、pnpm 符号链接（`tests/fixtures/pm`）、7.1 新选项、包装 `tsserverPath` 跑 `typescript/sync`/`async`、`^C` 停 T3（**0.4 ms** 终止，退出 130）、双 T1 并行（**1218.6 ms**，仅比单跑 1077.0 ms 多 13%）均通过。**两项缺口**：
  1. **`--watch` 不可用**：启动即退出 1，原样报错 `fswatch: watcher not available on this platform` → `fatal error: all goroutines are asleep - deadlock!` → `RuntimeError: unreachable`（现有 TS 6 替身可 watch 1100 个文件，见 [compat/npm-tools.md](compat/npm-tools.md) 第 24 项）。
  2. **终端默认无 `--pretty`**：`wasip1` 无 `isatty` ioctl，Go 判不出 TTY，需显式传 `--pretty` 才输出 ANSI 高亮。
- **现有 TS 6 替身碰上 `typescript@7.1.1-rc`**（`src/nodejs/standins.cjs` `@typescript/typescript-linux-wasm32` → `typescript@~6.0.3`）：
  - `npm install -D typescript@7.1.1-rc` 可装（无 `linux-wasm32` 可选包），`npx tsc --version` 由替身接上报 `Version 6.0.3`。
  - 7.1 新选项全败：`"target": "es2026"`（`Error.isError`/`Math.sumPrecise`）退出 2（`TS6046`/`TS2550`/`TS2339`）；`--disableDynamicImportExtensionRewriting` 退出 1（`TS5023`）。
  - 进程 API 全败：`typescript/sync`（`new API().transpileModule`）替身把 `--api` 转给 TS 6 致明文报错首字节 `0x65` 撞 Msgpack 解析（`Error: Expected fixed 3-element array (0x93), received: 0x65`，退出 1）；`typescript/async` 子进程 TS 6 直接报错不回 JSON-RPC 致 Promise 永悬（`Warning: Detected unsettled top-level await`，退出 13）。
  - **可用退路**：加装 `@typescript/typescript-wasip1-wasm@7.1.1-rc` 后，`typescript/wasm` 经进程内 `WasmTransport`（自带最小 WASI 宿主，不走替身）开箱通过。
- **替身取舍现状**：`src/nodejs/standins.cjs` 当前维持 TS 6 替身。即便内核直跑 WASI 已令 `tsc.wasm` 在 T1/T2 暖中位数上快过 TS 6（[wasi.md](wasi.md)“数字”），在官方 Wasm 版补齐 `--watch` 并缓解 53.6 MB 模块的下载（3.13×）与内存（+368–752 MiB / 峰值 2.05 GiB，经 `node:wasi` 测得，直跑未重测 RSS 与 T3；盒外单跑 `c` 本身即占 1.06–1.53 GiB）压力前，仍不宜全量替换（会直接打断依赖 `tsc --watch` 的开发流）；后续可考虑按显式 opt-in 开关或版本策略提供可选官方 Wasm 替身。当前需要 7.1 新选项或 API 时，可显式安装 `@typescript/typescript-wasip1-wasm` 后先 `chmod +x` 再直跑 `tsc.wasm`（内核 `src/kernel/loader.ts` 校验 `X_OK`，未加执行位会报 `EACCES`），或直接用进程内 `typescript/wasm`。

## B. 官方 `wasip1` 目标的 Go 程序

10 个纯标准库基准程序在 [`prototypes/go-wasm/bench/`](../prototypes/go-wasm/bench/)（`go1.27.4` 编）。**体积规律（B2）**：`wasip1/wasm` 原始体积（`hello` 2.48 MB 至 `json`/`caps` 4.06–4.54 MB）比原生 ELF（2.35–3.97 MB）大 **5%–15%**，但 `gzip -9` 仅约原始的 **27%–29%**（`hello` 716 KB、`json` 1.24 MB，约为原生 `gzip -9` 的一半）；`-ldflags="-s -w"` 只去掉 `name` 自定义段，仅省 **1.8%–2.2%**。

### B3. 性能、多线程扩展与能力探测

计算类参数经标定使原生 `GOMAXPROCS=1` 落在 1.09–1.84 s（注意多处高于源码默认 flag）；`walk` 目录树为 `3 × tools/node_modules + pm/node_modules`，共 **20,200 个常规文件、229.7 MiB**（229,680,434 B）。下表为 5 次中位数（ms），括号内标注倍率或冷启动：

| 程序（实测参数） | 原生不限 | 原生 `P=1` | 盒外 WASI | 盒内 WASI（/ `P=1`，/ 盒外） | Chromium 盒内（/ `P=1`） | 线性内存峰值 |
| --- | --: | --: | --: | --: | --: | --: |
| `hello` | 2.6 | 2.1 | 30.4 | **58.0** (冷 178.3；**27.51×**，1.91×) | — | 2.81 MiB |
| `sha` (`-mb 3072`) | 1106.3 | 1138.5 | 15249.7 | **14861.4** (**13.05×**，0.97×) | **16838.7** (冷 17093.6；**14.79×**) | 4.50 MiB |
| `sort` (`-n 20000000`) | 1141.1 | 1106.3 | 2187.3 | **2169.2** (**1.96×**，0.99×) | — | 156.00 MiB |
| `flate` (`-mb 256`) | 1847.5 | 1839.9 | 5439.1 | **5339.9** (**2.90×**，0.98×) | — | 11.75 MiB |
| `json` (`-n 310000 -rounds 2`, ~50.1 MB) | 1128.0 | 1366.0 | 7699.9 | **7860.8** (**5.75×**，1.02×) | — | **1127.50 MiB** |
| `alloc` (`-depth 18 -trees 10 -rounds 10`) | 808.7 | 1275.0 | 4601.8 | **4639.5** (**3.64×**，1.01×) | — | 133.13 MiB |
| `chan` (`-pings 10M -fanout 10k -fanrounds 40`) | 1569.5 | 1550.0 | 8283.2 | **8989.7** (**5.80×**，1.09×) | **9245.6** (冷 8991.7；**5.97×**) | 34.50 MiB |
| `par` (`-mb 3072`) | 84.4 | 1087.6 | 14705.4 | **14959.2** (**13.75×**，1.02×) | — | 5.50 MiB |
| `walk` (`20,200 文件`, `-rounds 1`) | 170.9 | 171.1 | **527.6** | **1281.3** (**7.49×**，2.43×) | **898.5** (冷 973.5；**5.25×**) | 7.63 MiB |

- **计算 vs 系统调用**：纯计算项盒内/盒外比值为 **0.97×–1.09×**（Chromium `sha`/`chan` 为 Node 盒内的 1.03×–1.13×，线性内存一致），倍率完全来自 Go Wasm 代码生成与硬件指令差异——`sha`/`par` 缺 x86-64 SHA-NI 退回标量纯 Go；`chan` 切协程需退栈重入（推测主因）；`json` 线性内存膨胀至 **1.10 GiB**。系统调用密集的 `walk` 经 `node:wasi`（`src/nodejs/bindings/wasi.ts` + `src/shared/wasi.ts` 走 SAB 系统调用通道 `src/nodejs/sys.ts` 与 uvwasi 逐级 `readlink` 访问 memfs）在 Node 宿主比盒外慢 **2.43×**，但在 Chromium 153 反而比 Node 宿主快 **30%**（898.5 vs 1281.3 ms，未拆开量）；`hello` 经 `node:wasi` 暖 58.0 ms 中编译 2.5 + 运行 9.3 + 盒内 Node 启动 ~46 ms。内核直跑 WASI 后，`hello` 降至 Node 宿主 2.75 ms / Chromium 153 1.15 ms，`walk` 降至 Node 宿主 705.9 ms / Chromium 153 523.7 ms（后者与盒外原生 Node 的 527.6 ms 持平，Node 宿主仍慢约 1.34×），纯计算基准持平（`chan` 慢 1.4%–1.9%，其余快 0.2%–6.5%），见 [wasi.md](wasi.md)“数字”。全部 9 项与 `caps` 未触及盒内 `node:wasi` 缺口。
- **`par` 多线程扩展（`-mb 3072`，8 物理核 / 16 线程）**：原生 `GOMAXPROCS=1 / 2 / 4 / 8 / 16` 中位数 **1087.6 / 548.4 (1.98×) / 280.2 (3.88×) / 147.2 (7.39×) / 83.2 ms (13.07×)**（Max RSS 5.9 → 25.1 MiB；不限 16 线程 84.4 ms / 25.5 MiB）；单线程盒内 WASI `14959.2 ms` 相对 16 核原生慢 **179.8×**（盒外 WASI `14705.4 ms` / RSS 70.2 MiB）。单线程语义的 `alloc` 亦靠原生并发 GC 快 **1.58×**（808.7 vs 1275.0 ms）。
- **`caps` 能力缺口（`wasip1` 盒内外实测）**：`os.Symlink`/`Readlink`、`time.Sleep(10ms)`（10.78 ms，走 `poll_oneoff`）、环境变量/参数、`os.Exit` 可用；以下均不可用或存在暗坑：
  - `net.Dial` / `net.Listen` / UDP DNS：Go `wasip1` 走 `net/net_fake.go` 进程内假网络；即便开 `direct` 网络，`Dial` 亦恒报 `Connection refused`；`Listen("127.0.0.1:0")` **假通过**返回内存自增假端口（如 `127.0.0.1:2`），未开系统套接字、Portal 与外部均不可达；`LookupHost` 仅预开 `/` 读 `/etc/hosts` 有效，未命中走 UDP DNS 报 `write udp ... Connection reset by peer`。
  - `os/exec` 与 `os.Pipe`：均报 `Not implemented on wasip1`（未预开 `/dev` 时 `os/exec` 更早报 `open /dev/null: Invalid argument`）。
  - `os.Chmod`：**静默无效**——返回 `nil` 但不改权限，`os.Stat` 恒报文件 `0600` / 目录 `0700`（`syscall/fs_wasip1.go` 仅调 `Stat` 占空）。
  - `os.Getpid` / `os.Hostname`：**硬编码假值**（`Getpid()=3`、`Getppid()=2`、`Hostname()="wasip1"`）。
  - `signal.Notify(SIGINT)`：**不可用**——`wasip1` 无信号投递；发 `^C`/`kill -INT` 走默认终止（退出码 130），Go 清理逻辑无法执行（经 `node:wasi` 杀盒内 Node 进程，内核直跑直接杀 WASI 进程，见 [wasi.md](wasi.md)）。

### B4. 二进制形状与 `tools/prepare-wasm.mjs`

经 [`prototypes/go-wasm/inspect-wasm.mjs`](../prototypes/go-wasm/inspect-wasm.mjs)（与 `WebAssembly.Module` API 交叉校验通过）解析 `hello.wasm`（2,482,523 B）与 `tsc.wasm`（53,575,187 B）：

- **重复导入**：均只导入 `wasi_snapshot_preview1`，且含同名重复导入（`hello` 16 项 / 15 去重，`fd_write`×2；`tsc.wasm` 33 项 / 27 去重，6 个函数各 ×2）。
- **导出、函数与全局**：`hello` 2 导出（`_start`、`memory`）、1,627 函数（最大 25,200 B）；`tsc.wasm` 15 导出（`_start`、`memory`、`typescript_initialize` 及 12 个 reactor RPC）、19,376 函数（前 5 大函数均在 **103–186 KB**：186,287 / 141,964 / 117,474 / 107,362 / 103,499 B，`name` 段已 strip）；均模块自带 **8 个可变全局量**（0 导入全局）。
- **内存与主动数据段**：均声明自带非共享无上限 32 位内存（`flags=0`，`initial` 36 页 / 2.25 MiB 与 400 页 / 25.00 MiB），且数据段**全部为主动段**（0 被动段）：`hello` **27,122** 段（载荷 711 KB）、`tsc.wasm` 恰好 **100,000** 段（触及 V8 `kV8MaxWasmDataSegments`、Binaryen 及本仓库 `src/wasm/module.ts` `MAX_DATA_SEGMENTS` 的单模块上限 100,000，载荷 22.90 MB）。核对当前代码：`src/wasm/module.ts` 加载时已自动将自带非共享内存改写为共享导入内存（无上限时封顶 32,768 页 / 2 GiB），但多线程仍受主动数据段阻断——`src/kernel/sys/process.ts` 对带 `hasActiveData` 的 WASI 模块直接拒收 `thread_spawn`（`-EOPNOTSUPP`），WALI 线程实例化则会重放主动段覆写共享线性内存（把 `.data`/`.noptrdata` 中的程序全局变量写回初值；多线程改造见 [go-threads.md](go-threads.md)）。
- **自定义段与 `tools/prepare-wasm.mjs` 崩溃**：均**无 `target_features` 段**；`producers` 分别为 `Go go1.27.4` 与 **`Go go1.27.4-1-microsoft`**。默认执行 `node tools/prepare-wasm.mjs` 在 `hello.wasm`（633.5 ms）与 `tsc.wasm`（7319.9 ms）均以 Binaryen 内部断言崩溃退出 1：`Assertion failed: has || !hasBulkMemory() ... hasBulkMemoryOpt`。根因是模块缺 `target_features`，而 `tools/prepare-wasm.mjs:118` 在 `readModule()` 中只按位或入 `F.BulkMemory` 未同步开启 `F.BulkMemoryOpt`（C/Rust 经 `wasm-ld` 自带 `bulk-memory-opt` 故未触发）。当前 WASI 程序不走 `prepare-wasm.mjs`（[wasi.md](wasi.md)），仅将来接 WALI 或后处理 pass 时须修此行。

### B5. `esbuild` 多线程扩展与盒内替身

负载：`esbuild src/index.ts --bundle --format=esm --outfile=/dev/null`（T3 仓快照，打包 211.8 kb；`esbuild@0.28.2` / `esbuild-wasm@0.28.2`；盒内须用未经 Linux `postinstall` 覆盖原生 ELF 的纯净 `esbuild-0.28.2.tgz`，以触发 `src/nodejs/standins.cjs` 的 `ESBUILD_BINARY_PATH` 替身）：

- **原生多线程**（`GOMAXPROCS=1 / 2 / 4 / 8 / 16 / 默认`，中位数）：**18.6** (Max RSS 26.5 MiB) / **12.7** (1.46×) / **10.3** (**1.81× 峰值**，28.3 MiB) / **10.6** (1.76×，32.3 MiB) / **11.8** (1.57×，36.3 MiB) / **12.4 ms** (1.50×，34.5 MiB)；小中型打包 4 线程封顶，再增因调度略回落。
- **Wasm 对比**：盒外 `esbuild-wasm`（Node v22）中位数 **512.1 ms**（冷 548.1，慢原生 `P=1` **27.59×**，RSS 382.4 MiB）；盒内 `esbuild` 替身（Node v26，同宿主 V8）中位数 **353.4 ms**（冷 2997.3 含首次装替身；esbuild 自报 `Done in 259ms`；慢原生 `P=1` **19.04×**、慢原生 4 线程 **34.5×**，宿主 RSS 1010.2 MiB）——比盒外 `esbuild-wasm` 反快 31%（未拆开量）。

## 尚未查实与待决问题

- Chromium 153 同页连跑 `tsc.wasm` 第二次起 `run_ms` 骤降 ~3× 并反超 TS 6，而暖盒 Node v22 宿主无明显提速（推测新版 V8 跨 Worker 复用机器码，未查实）。
- `tsc.wasm` 29 MiB 线性内存的 `T2-noop` 仍占 >1 GiB RSS、Chromium `walk` 比 Node 宿主快 30%、盒内 `esbuild` 替身比盒外 `esbuild-wasm` 快 31%，均未拆开剖析。
- 官方 `wasip1` Go 程序的真多线程改造（主动数据段处理、原子指令、协作式抢占等）与 `linux/wasm32` 路线见 [go-threads.md](go-threads.md)。
