# 盒里 `vite build` 时 Rolldown 的 wasm 绑定偶发 panic：查因报告

> 现状：上游已在 `@rolldown/binding-wasm32-wasi` 1.3.4（Vite 8.4.0）修复；本仓 5 份 Vite 8 夹具（`tests/fixtures/{vite,vite-react-ts,vite-vue-ts,vite-svelte-ts,vite-tailwind}/package-lock.json`）与 `tests/integration/nodejs-addons.test.ts` 已升级（`105c1b9f`），原 11-21 `nodejs-vite.test.ts` 与 11-22 `nodejs-frontend.test.ts`（react-ts）的门槛偶发已从 [testing.md](testing.md) 移出。盒内 WASI `sched_yield`（`src/shared/wasi.ts`）与 WALI `SYS_sched_yield`（`src/runtime/wali/syscalls.ts`）仍为空操作，是否改短睡待评估。
> 实测口径：定位与对照测于 2026-11-27（4 核容器、Node 22.23.5，无 Playwright 浏览器），另含同日工作站压测（`5d25c88`）。

## 根因与触发机理

- **上游版本边界与二进制排查坑**：
  - `@rolldown/binding-wasm32-wasi` **≤ 1.3.3**（实查 1.2.19 与 1.3.0–1.3.3；旧夹具 Vite 8.3.8 的 `package-lock.json` 锁在 1.2.19）编入了 `parking_lot_core` **0.9.12**。**注意**：1.2.19 中 `parking_lot_core` 0.9.12 与 0.10.0 **并存**（`wasm.rs` 与 `unix.rs` 路径都在），仅查到 `0.10.0` 容易误判；会 panic 的是 `dashmap` 6.2.1 链到的 0.9.12 那份。
  - `parking_lot_core` 0.9.12 未开 `feature = "nightly"` 时给 wasm 选 `src/thread_parker/wasm.rs`，其 `prepare_park`（26 行）、`park`（34 行）、`park_until`、`unpark_lock`（42 行）全部直接 `panic!("Parking not supported on this platform")`。
  - **1.3.4 起**（11-26 发布，Vite 8.4.0 依赖的 `rolldown ~1.3.2` 解析到此版）只含 `parking_lot_core` 0.10.0 / `parking_lot` 0.13.0，将 `target_os = "wasi"` 归入 `unix.rs`（pthread 条件变量，wasi-libc 走 `memory.atomic.wait32`），二进制中该 panic 字符串出现 0 次。
- **触发链与故障边界**：
  - `dashmap` 6.2.1 分片锁争用时先经 `SpinWait` 自旋 10 次（前 3 次 `cpu_relax(1 << n)`，后 7 次 `thread::yield_now()` → WASI `sched_yield`），仍未放锁即调 `parking_lot_core::park`，先锁哈希桶 `WordLock`（争用时同样自旋 10 次后 `prepare_park` → `wasm.rs:26`，原生完整栈 13 次崩溃占 12 次）或直接 `prepare_park`（1/13），触发 Rust `abort`（Wasm `RuntimeError: unreachable`）。`oxc_resolver` 缓存、`rolldown_common/file_emitter.rs`、`rolldown_utils/make_unique_name.rs`、插件驱动、`vite:resolve` 等共享 `DashMap` 均可能撞上；每次通常 2–4 个 wasi-threads Worker 同崩（总含 `tokio-rt-worker` 与 rayon/napi 工作线程）。
  - **与内核无关**：崩在绑定自有的线性内存（`SharedArrayBuffer`）锁上，不经过内核系统调用、页表或文件系统，panic 前最后进出的 WASI 调用仅为空操作 `sched_yield`。
  - **同批其他绑定核查**：`tests/fixtures/addons-standins` 锁定的 `@oxc-parser/binding-wasm32-wasi` 0.159.0 已查不含 `parking_lot_core`，无此问题。
- **为何盒内更易撞上、却难在低负载复现**：
  - 崩溃须**同时满足**：(1) 绑定线程争抢同一分片或桶；(2) 持锁线程在 10 次自旋窗口内未获调度。
  - `src/shared/wasi.ts` 的 `sched_yield`（`node:wasi` 与内核直跑 WASI 共用，[wasi.md](wasi.md)）直接返回 `W.SUCCESS`，10 次自旋不到 **1 µs**；原生 Node（uvwasi）走操作系统 `sched_yield`，在 2 核 + 6 死循环超订下实测（937 次）单次中位 **20 ms**（p90 33 ms、p99 48 ms、最大 59 ms），后 7 次让出合计上百毫秒，持锁线程几乎总能跑完。
  - 盒内 JS 侧较慢、绑定线程挤在同一分片的机会少（4 核上 36 次超订大工程构建仅探到 **1** 次进入 `dashmap` 慢路径的 `sched_yield` 让出——恰好为写锁慢路径，对比原生 20 次构建探到 13 次读写锁慢路径让出），故 4 核上 404 次盒内构建未凑齐抢占（0 崩）；当时门槛（以及 16 线程单跑集成道）11 路并行、每盒再起多条 Rolldown 线程，在 16 线程工作站上重度超订才会偶发撞上。

## 复现要点与实测数据

- **稳定复现条件（防走弯路）**：空闲串行、只加并发或只加负载在原生与盒里都复现不了；且当前 `tests/fixtures/vite` 已是 1.3.4，重现须先钉回 `@rolldown/binding-wasm32-wasi` 1.2.19（≤ 1.3.3）。做法：给 vanilla 工程生成 ~1500 个互引模块与资源拉高 `DashMap` 争用；经 `NODE_OPTIONS="--import … --stack-trace-limit=100"` 包装 `node:wasi`（**须调 `module.syncBuiltinESMExports()`**，否则 ESM 侧看不到替换；Rust `std` 的 panic 与 abort 占栈顶约 9 帧，V8 默认 10 帧会在看到 `WordLock`/`dashmap` 前截断）将 `wasiImport.sched_yield` 改为空操作；用 `taskset` 把 6 路 `vite build` 与 6 个 `node -e 'for(;;);'` 死循环关在同一 2 核上，约 1/6 至 4 成构建会复现同一 `wasm.rs:26` panic。
- **对照实验汇总**（除最后一行工作站外均测于 4 核容器 + Node 22.23.5；“大工程”= 1500 模块 vanilla 工程，“超订”= `taskset` 2 核 + 6 死循环，单批 6 路 × 10）：

| 环境与绑定 | 条件 | 次数 | panic | 构建中位数 |
| --- | --- | --: | --: | --: |
| 原生 1.2.19 | react-ts / vanilla / 大工程（空闲、4 路、单核、加探针），`sched_yield` 照原样 | 391 | 0 | — |
| 原生 1.2.19 | 超订大工程，`sched_yield` 照原样（另一批） | 60 | 0 | 8.0 s |
| 原生 1.2.19 | 超订大工程，`sched_yield` **空操作**（4 轮：常规 / 更多死循环 / 6×5 带完整栈 / 缓解同批） | 60 / 60 / 30 / 60 | **10 / 22 / 13 / 17** | 7.8 s（同批） |
| 原生 1.2.19 | 超订大工程，`sched_yield` 改为 `Atomics.wait` 睡 1 ms / 5 ms（与上行 17/60 同批） | 60 / 60 | **2 / 1** | 8.1 / 8.3 s |
| 原生 1.3.4 | 超订大工程，`sched_yield` 空操作 | 60 | 0 | — |
| 盒内 1.2.19 | react-ts / vanilla / 大工程，4 核（串行 120、4 路 120、单核 20、4 路+12 死循环 60、大工程各种 84） | 404 | 0 | — |
| 盒内 1.3.4 | 大工程：4 核（空闲 6 + 超订 18）/ 工作站 `5d25c88`（6 盒 × 5 与 11 路 24 文件集成并跑） | 24 / 30 | 0 / 0 | — |

- **盒内慢路径探针**：在 `sched_yield` 记录 wasm 调用栈，进入 `dashmap` `SpinWait` 慢路径的让出次数为：原生 react-ts 30 次 0 命中、原生大工程 20 次 **13** 命中（读写锁慢路径）；盒内 react-ts 30 次 0 命中、大工程空闲 10 次 0 命中、单核 8 次 0 命中、超订 36 次 **1** 命中（调用栈与原生直接停靠崩溃一致，证实盒内会走到同一路径，只是那次持锁线程未被抢占）。

## `sched_yield` 缓解取舍与归属

- **根治归上游与夹具（已落地）**：升到 `@rolldown/binding-wasm32-wasi` ≥ 1.3.4（Vite ≥ 8.4.0）去掉根因，内核无需改动；按仓规上游问题不上报（上游也已修）。
- **为什么运行时短睡只是缓解、不能代替升级**：
  - 现行代码：`src/shared/wasi.ts` 的 `sched_yield` 直接返回 `W.SUCCESS`；同文件 `poll_oneoff` 经 `WasiHost.sleep(ms)` 休眠（`src/nodejs/bindings/wasi.ts` 用 4 字节 `sleeper` 调 `Atomics.wait(sleeper, 0, 0, ms)`，`src/runtime/wasi.ts` 调 `sys.sleep()`）。
  - 同批模拟显示，改睡 1 ms / 5 ms 能把崩率压低约一个数量级（17/60 → 2/60、1/60）且构建耗时几乎不变（7.8 → 8.1 / 8.3 s），1 ms 与 5 ms 差别不显著；但**去不掉**：操作系统 `sched_yield` 把线程排回队尾，超订时自然让出十几到几十毫秒并把核交出去，而 `Atomics.wait` 到点就醒、不管持锁线程跑没跑过，只要抢占时间长过 7 次让出的总窗仍会崩。
  - **WALI `SYS_sched_yield`（`src/runtime/wali/syscalls.ts` 同样返回 0）与本 panic 无关**：WALI 程序面向 Linux，`parking_lot` 走 `futex` 停靠而不走 `wasm.rs`；空让出只会导致其他自旋锁在超订时多转。若日后决定为 WASI 加 ~1 ms 短睡，WALI 侧可顺手一并评估。

## 未验证与待定项

- **未在盒内复现旧版崩溃**：4 核上 404 次均 0 崩；工作站 `5d25c88` 仅跑了 Vite 8.4.0（绑定 1.3.4）压测（30/30 过），未补跑 1.2.19 旧夹具基线。
- **未在浏览器验证**：浏览器共用 `src/shared/wasi.ts` 且 Worker 为真线程，多页超订机理相同；现行浏览器步骤 `tests/e2e/steps/60-vite.mjs` 与 `65-vite-react.mjs` 仅跑 `npm run dev` + HMR（`vite build` 归 Node 集成 `nodejs-vite.test.ts` / `nodejs-frontend.test.ts` / `nodejs-addons.test.ts`，原 `66-tailwind.mjs` 已在回归去重时删除），要验浏览器端构建并发须另在 Chromium / Firefox 多页循环执行 `vite build`。
- **`sched_yield` 是否改短睡待评估**：运行时的短睡缓解仅在原生 Node 上模拟过，盒内未实测，暂保持空操作。后续评估时须注意 `src/shared/wasi.ts` 由 `node:wasi` 与内核直跑 WASI 共用，而 [wasi.md](wasi.md)“已知问题与限制”建议直跑 WASI 程序在 V8 跨线程 `memory.grow` 后调用一次 `sched_yield` 刷新视图——若改为短睡须避免无意拖慢直跑侧的该绕法（或仅在 `node:wasi` 侧生效）。
