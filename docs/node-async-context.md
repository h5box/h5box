# AsyncLocalStorage 与异步上下文（box 里的 Node.js）

> 现状：运行时按 Node 24+ 默认开启 `--async-context-frame`，在无引擎 `continuation-preserved embedder data` 时自行跨 `await`、Promise 反应与事件循环传递帧（源码分布见 `src/nodejs/AGENTS.md`，离线用例：`tests/unit/nodejs-async-context.test.ts`、`tests/integration/nodejs-async-context.test.ts`）。验证：Node v26.13.1 `test-async-local-storage-*` **9/12**（[compat/node-misc.md](compat/node-misc.md)）、相关 9 项（AsyncResource、`EventEmitterAsyncResource`、`--async-context-frame`、http2 与流 `finished`）**9/9**；Next 16.4.6 + 本仓 `node_modules`（含各测试夹具与 Node 源码包）3899 个含 `await` 文件改写再解析，除 21 个含 `using` 的 Node 测试文件外全过且行数不变；Next.js 16 `next dev --webpack` 与 `next build --webpack` + `next start` 并发请求各自隔离 `headers()`/`cookies()`（Next.js 整体现状与构建数字见 [node-addons.md](node-addons.md#nextjs)）。

## 为何自做、为何不检测 TC39 `AsyncContext`

浏览器引擎不向页面暴露 V8 continuation-preserved embedder data 或 `PromiseHook`，故由运行时自持当前帧并经四层传递（`async_context_frame` 绑定、`Promise.prototype.then`、`await` 改写、事件循环/绑定回调）。**有意不写 TC39 `AsyncContext` 能力检测**，原因有二：

1. 尚无引擎发布（Chromium 153、Node 22 宿主、Firefox、WebKit 上 `typeof AsyncContext` 均为 `undefined`）；
2. 语义不兼容：`AsyncContext.Variable.run(value, fn)` 是动态作用域式的，而 Node `async_context_frame` 要求命令式 `get`/`set`（`enterWith` 与 `lib/` 回调前后设帧/恢复），垫不上去，强用须重写 `lib/` 所有设帧点。待引擎发布后再评估。

## 设计取舍与跨模块约束

- **`Promise.prototype.then` 两套包装与首设帧前零介入**（`asynccontext.ts`、`core.ts`、`bootstrap.ts`）：`primordials` 启动时拷走叠加在 `trackedThen` 之上的带帧版（仅给 `lib/` 追踪 promise 状态并带帧），拷完立即把全局 `Promise.prototype.then` 换回引擎原版 `nativeThen` 以保快速路径。首次设入非 `undefined` 帧且 `Promise.prototype.then` 未被用户覆写时，才切到仅包 `nativeThen` 的带帧版（不叠 `trackedThen`，避免拖慢用户 `then`，见 [compat/node-misc.md](compat/node-misc.md)）；此前事件循环的 `inFrame`/`withFrame` 也直接旁路。
- **`await` 改写入口约定与 `enterWith` 语义**：所有编译用户代码的入口（CJS、ESM［含顶层 `await`］、`vm.Script`、`vm.compileFunction`、`new Function`、直接 `eval`、`vm` 独立上下文内间接 `eval`）均须走 `awaits.ts`，新增入口遗漏即丢帧。直接 `eval(x)` 改写为 `eval(__h5box_eval(x, …))` 以维持直接 eval 语义（webpack `eval-source-map` / Next dev 依赖此行为）。须在 `await X` 的 `X` 求值**之后**才捕获帧，使 `enterWith` 在被调用异步函数首 `await` 前后对调用方的可见性与 V8 一致。另：改动 `__h5box_ac`（`c`/`r`/`s`）、`__h5box_eval` 或 `__h5box_ie` 的名字与签名时，须同步更新 `src/browser/agent.ts` 为 Playwright 序列化回调挂上的透传桩（[browser.md](browser.md#页面宿主页内代理与-playwright)）。
- **构建期改写 `lib/`、跳过镜像 npm、为何不按需延迟改写**：
  - `tools/nodejs/build.mjs` 在构建 `node.jsexe` 时改写内嵌 `lib/` 与 `deps/`（`Readable.from`、`stream/promises` 等内置异步函数 `await` 后会回调用户代码；独立文件 `LIB_FILES` 如 `amaro` 不改写）。
  - **跳过镜像 npm（`$PREFIX/lib/node_modules/npm/`）的脚本 `await` 改写**：npm 进程不跑用户代码、无有意义的帧，跳过省去约 1 MB 含 `await` 代码的 acorn 冷启动解析。
  - **不做“首次使用 `AsyncLocalStorage` 后再改写”**：启用 store 的业务模块通常晚于所调库加载（或自身编译时尚未触发），未提前改写的库 `await` 会在并发请求帧里恢复，性能换不来正确性。
- **两级脚本改写缓存**：脚本路径（不含 ESM `ModuleWrap`）配进程内 LRU（`esm.ts`）与持久化二进制缓存 `($TMPDIR 或 /tmp)/h5box-awaits-<运行时大小>-<mtime>/`（`awaitcache.ts`，按源码哈希、长度与改写模式位同时缓存 `await` 与 `import()`/`eval` 模板），**直走内核 syscall** 以防用户 monkey-patch `lib/` `fs`，用于消除 worker 线程与后续短命进程重复冷启动 acorn。
- **复用/共享句柄不可依赖 `loop.watch` 的单次帧**：`loop.ts` 在注册时 `inFrame`、每次 `invoke` 前 `resetFrame()`；但复用或多路复用的绑定须照 Node `AsyncWrap` 显式 `withFrame`——`HTTPParser` 在 `initialize()` 刷新帧（防 keep-alive 第二个请求串帧），`Http2Stream` 在建流时记帧并覆盖读/trailers/关闭，`FSEvent` 在单事件循环内共享单一 `inotifyFd`，须以 `withFrame(undefined, ...)` 注册 `loop.watch` 防钉住首个 watcher，再逐 watcher 恢复各自 `frame`（[compat/npm-tools.md](compat/npm-tools.md)）。
- **列号映射与行号保真**：改写不增删换行，`edits.ts` 按文件/行将插入文本映回原位（`await` 抛出的异步栈帧指向原 `await`）；`eval`（直接与 `vm` 间接）仅带 `//# sourceURL=` 时记列（`new Function`、`vm.compileFunction` 及无文件名 `vm.Script` 不记列）。V8 包住 `lib/` 的 `Error.prepareStackTrace`，Firefox 在 `stack.ts` 解析时换回。

## 代价（实测数字）

基准出处：`6e1ab3b6` 相对 `8c2b6ac`（4 核，Node 22 宿主，每次新 box 交替 7 次中位数——临时目录为空，改写缓存仅在同进程各线程间命中；机内噪声 ±10%；`b2097eb3` 后持久化缓存已扩展覆盖 `import()`/`eval`）。

- **启动与构建**：`node -e 0`、`npm --version`、`npm ls`（142 包；**不跳过 npm 时 +28%、+15 MiB**）、Babel 均在噪声内；`import('vite')` **+3%…+5%**、`vite build` **+2%**（**无缓存时 +9%…+12%**）。
- **解析与缓存**：耗时几乎全在 acorn 解析——`npm ls` 93 个含 `await` 文件（985 KiB）冷启动解析约 **210 ms**；ESM 原本已解析，仅多走 AST（Vite + rolldown 2.6 MiB 约 **20 ms**，跳过无 `await` 函数前约 **37 ms**）。rolldown 在主线程 + 2 worker 线程重复载入 `@napi-rs/wasm-runtime`（4 文件 102 KiB），改写前约 210 ms，无缓存涨至 **260 ms**，命中缓存回 **210 ms**。
- **微基准**（300 万次 `await`/`try-await`、100 万次 `then` 链，5 次最优、7 进程中位数）：无 store 时均在噪声内（每 `await` 至多多几 ns；不保持原版 `then` 时 `then` 链空慢 **+37%**）；`als.run()` 内（基线 `8c2b6ac` 跑同样代码但不传递 store）：**`then` 链 +114%…+126%**（199 → 450 ms，每反应多 1 闭包约 **0.25 µs**，引擎不协作时省不掉），`try` 内 `await` **+10%…+18%**，纯 `await` −4%…+17%。
- **真实请求占比**（`nextjs` 16.4.6 `next build --webpack` 后 `next start`，预热 5 次、连测 30 次平均，宿主 `box.fetch` 中位数；`await` 恢复合 < 1 µs）：

| 请求 | 带帧 `then` 反应 | `await` 恢复 | 按 0.25 µs 计 | 请求延迟 | 占比 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 静态页 `/` | 34 | 55 | 9 µs | 2.5 ms | 0.4% |
| 路由处理函数（`cookies()`/`headers()`） | 40 | 61 | 10 µs | 3.9 ms | 0.3% |
| 动态页（20 个异步服务器组件） | 119 | 193 | 30 µs | 8.0 ms | 0.4% |

## 已知限制

- **未改写的代码路径**：主上下文的间接 `eval`（`(0, eval)(s)`，含 `vm.runInThisContext`；`vm` 独立上下文内已走 `contextEval` 改写）、`AsyncFunction`（及 `AsyncGeneratorFunction`）构造器（`Object.getPrototypeOf(async function () {}).constructor` 等）及 `await using` 作用域结束时的隐式 `await` 不改写，恢复时落入当时的任意帧。
- **宿主直接回调**：运行时不认识的回调来源（宿主直接调入的函数）运行在当时的帧，而非注册时的帧。
- **微任务之间不清帧**：仅事件循环下一次 `invoke()`（含 `nextTick` 排空）前才 `resetFrame()`，引擎微任务（Promise 反应）之间不清帧；故上述未改写代码从 `await` 恢复时看到上一微任务遗留的帧，而原生 Node 里则是它自己的帧。
- **调试器与栈列号边界**：浏览器 DevTools“源代码”面板显示改写后源码（按行断点照常，面板内列号不映射）；WebKit（JSC）用户代码帧无文件名（[architecture.md](architecture.md#与-v8-相容的调用栈)），列号映射不生效；V8 下若程序自行覆写 `Error.prepareStackTrace`，同样拿不到映射后的原列。
- **Node 3 项未过测试**：`test-async-local-storage-run-scope`（宿主 Node 22 / V8 12.4 不支持 `using`）、`test-async-local-storage-http-parser-leak` 与 `test-async-local-storage-weak-asyncwrap-leak`（缺 `--expose-gc` / `global.gc`）。
