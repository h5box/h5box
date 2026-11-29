# 前端工程工具兼容矩阵（tools 道）

> 2026-11-29，分支 `compat/npm-tools`。范围：Jest 30（单进程/多进程/线程测试池、覆盖率、jsdom、`ts-jest`/`@swc/jest`/`babel-jest`、原生 ESM、`--watch`/`--watchAll`）、webpack 5 + webpack-dev-server（生产构建、`ts-loader`/`swc-loader`/`sass-loader`、持久化缓存、watch、HMR）、Vitest 5 watch 与覆盖率（`forks`/`threads`、Istanbul/V8）、`tsc --build`/`--watch`（TypeScript 7 经 TS 6 替身、TypeScript 6 直接运行、千文件 watch）、ESLint 10 + `typescript-eslint` 类型规则（Flat Config、`projectService`/`project`、`--cache`、`--fix` 与并发）、Prettier 3 整仓（`--list-different`、`--write`、`--check --cache`）。

## 总结与测试环境

- **环境**：参考端为 Ubuntu 24.04 原生 Node `v22.23.5` / npm `12.2.2`；盒内为演示镜像 `demo/rootfs.h5img`（Node `v26.13.1` / npm `11.20.0`，`jsExecutables: true`，Node 宿主 `DirectBackend` 直连网络）。
- **结论**：主流程矩阵 **30/30 通过**（修复前 **23/30 通过、4/30 部分、3/30 失败**），另记 3 条边界场景（Jest `--coverageProvider=v8` 与 `@vitest/coverage-v8` 依赖 `node:inspector`，属运行时架构限制，均以 `ERR_INSPECTOR_COMMAND` 明确拒绝，可用 Babel/Istanbul 覆盖率替代；`typescript-eslint@8.74.0` 搭 `typescript@7.0.2` 为上游尚未提供 JS 编译器 API，原生与盒内同样失败）。
- **C 侧问题**：本道未发现需要重编 C 程序或原生库才能修复的问题。
- **共用文件**：本道未修改 `src/nodejs/standins.cjs`、`tests/integration/node-apps.ts` 或 `src/kernel/`，全部修复均在 `src/nodejs/bindings/{esm,modules,fs}.ts`。
- **耗时**：修复后盒内与原生顺序无争用实测倍率 **1.03×–6.85×**（Prettier 整仓 387 文件 `1.03×`；TS 6 `tsc -b` 与千文件 `--watch` `1.4×–2.4×`；webpack / ESLint / Jest `2.2×–3.6×`；Vitest 与 TS 7 经 JS 替身相对原生 Go `tsgo` 约 `4.6×–6.9×`）。

## 兼容矩阵

状态记为修复后结果；“修复前”标出定位时最初的表现。“耗时”为同一套脚本在盒内与原生 Node 顺序单独运行、无 CPU 争用时的实测值。

| # | 项目与版本 | 命令 / 步骤 | 修复前 | 修复后 | 盒里耗时 | 原生耗时 | 倍率 | 原因与归类 |
|---|---|---|---|---|--:|--:|--:|---|
| 1 | Jest `30.5.2`（既有 `unrs-resolver` Wasm 替身） | 基础 JS：`--runInBand` + `--maxWorkers=2`（子进程）+ `--workerThreads --maxWorkers=2`（含异步、mock、fake timers、snapshot） | 通过 | 通过 | 15.63 s | 4.38 s | 3.57× | — |
| 2 | Jest `30.5.2` | 默认 Babel/Istanbul `--coverage`（`--runInBand`、`--maxWorkers=2`、`--workerThreads` 三种池） | 失败（0%） | 通过 | 12.48 s | 4.48 s | 2.79× | **运行时缺口**（已修）：`vm` 模拟上下文缺语言内建属性枚举与绑定上下文的 `Function`，导致 `istanbul-lib-instrument` 的 `new Function('return this')()` 落到外层 `globalThis`，覆盖率全 0%；修后与原生逐项一致（`math.js: 87.5/100/75/100`） |
| 3 | Jest `30.5.2` + `jest-environment-jsdom@30.5.2` | `testEnvironment: 'jsdom'` + DOM 断言 + `--coverage` | 部分（0% 覆盖率） | 通过 | 4.91 s | 1.92 s | 2.56× | 同 #2（**运行时缺口**，已修）；修后与原生一致（`math.js: 50/100/25/100`） |
| 4 | Jest `30.5.2` + `ts-jest@29.4.15` + `typescript@6.0.3` | TS 测试（`types: ["jest"]`）+ `--coverage` | 部分（0% 覆盖率） | 通过 | 9.20 s | 4.25 s | 2.16× | 同 #2（**运行时缺口**，已修）；修后与原生一致（`sum.ts: 83.33/100/50/100`） |
| 5 | Jest `30.5.2` + `@swc/jest@0.2.39` + `@swc/core@1.16.22` | TS 编译运行（`--maxWorkers=2`，经既有 `@swc/wasm` 替身） | 通过 | 通过 | 4.19 s | 1.39 s | 3.01× | — |
| 6 | Jest `30.5.2` + `babel-jest@30.5.2` + `@babel/preset-typescript` | TS 编译运行 + `--coverage` | 部分（0% 覆盖率） | 通过 | 6.23 s | 2.15 s | 2.89× | 同 #2（**运行时缺口**，已修）；修后与原生一致（`sum.ts: 75/100/50/100`） |
| 7 | Jest `30.5.2`（原生 ESM） | `NODE_OPTIONS=--experimental-vm-modules` + `jest.unstable_mockModule` + `--coverage` | 部分（0% 覆盖率） | 通过 | 4.14 s | 1.59 s | 2.60× | 同 #2（**运行时缺口**，已修）；`SourceTextModule` 与 `vm` 上下文覆盖率均与原生一致 |
| 8 | Jest `30.5.2`（480 包 git 仓，既有 `@parcel/watcher-wasm@2.5.1` 替身） | `--watch`（首次就绪 → 改文件触发重跑）与 `--watchAll` | 失败（`EMFILE`） | 通过 | 8.62 s | 3.16 s | 2.73× | **运行时缺口**（已修）：`fs.watch`（`FSEvent`）原为每个 watcher 独占一个 `inotify` fd，`@parcel/watcher-wasm` 递归监视 >1024 个子目录时耗尽 `RLIMIT_NOFILE`；改为单事件循环共享一个 `inotify` fd 后通过 |
| 9 | webpack `5.113.0` + `webpack-cli@7.3.1` | 生产构建：`ts-loader@9.6.2`、`typescript@6.0.3`、`css-loader@7.1.5`、`mini-css-extract-plugin@2.10.0`、`html-webpack-plugin@5.6.8`、动态 `import()` 分包、`source-map` | 通过 | 通过 | 10.37 s | 4.21 s | 2.47× | 7 个产物文件与原生**逐字节相同** |
| 10 | webpack `5.113.0` + `swc-loader@0.2.6` + `sass-loader@16.0.7` | 生产构建（经既有 `@swc/core@1.16.22` 与 `sass-embedded` 替身） | 通过 | 通过 | 8.92 s | 3.00 s | 2.98× | — |
| 11 | webpack `5.113.0` | `cache: { type: 'filesystem' }` 持久化缓存（冷构建） | 通过 | 通过 | 17.60 s | 6.44 s | 2.73× | — |
| 12 | webpack `5.113.0` | `cache: { type: 'filesystem' }` 持久化缓存（热构建） | 通过 | 通过 | 5.08 s | 1.74 s | 2.92× | — |
| 13 | webpack `5.113.0` | `webpack --mode development --watch`（首次编译 → 改文件增量重编） | 通过 | 通过 | 6.61 s | 2.66 s | 2.48× | — |
| 14 | `webpack-dev-server@6.1.0` | `webpack serve`：HTTP `/` 与 `/main.js`、WebSocket `/ws`（带 `Origin` 头）HMR（`invalid`→`hash`→`ok` + `.hot-update.js`）、`SIGTERM` 退出 | 通过 | 通过 | 7.78 s | 3.51 s | 2.22× | — |
| 15 | Vitest `5.1.2` | `--watch --pool=forks`（首次通过 → 改坏报失败 → 改回恢复通过） | 通过 | 通过 | 9.69 s | 1.62 s | 5.99× | — |
| 16 | Vitest `5.1.2` | `--watch --pool=threads`（首次通过 → 改坏报失败 → 改回恢复通过） | 通过 | 通过 | 7.77 s | 1.45 s | 5.35× | — |
| 17 | Vitest `5.1.2` + `@vitest/coverage-istanbul@5.1.2` | `vitest run --pool=forks --coverage`（`text`、`json-summary`、`lcov`） | 通过 | 通过 | 7.55 s | 1.64 s | 4.60× | 覆盖率与原生一致（`calc.ts: 83.33/75/100/100`） |
| 18 | Vitest `5.1.2` + `@vitest/coverage-istanbul@5.1.2` | `vitest run --pool=threads --coverage`（`text`、`json-summary`、`lcov`） | 通过 | 通过 | 7.13 s | 1.52 s | 4.69× | 覆盖率与原生一致（`calc.ts: 83.33/75/100/100`） |
| 19 | TypeScript `7.0.2`（经既有 TS 6 替身） | Project References `tsc -b`：冷构建（含首次装替身） | 通过 | 通过 | 11.49 s | 1.68 s | 6.85× | 原生为 Go 版 `tsgo`，盒内经 `@typescript/typescript-linux-wasm32` → `typescript@~6.0.3` 替身运行 |
| 20 | TypeScript `7.0.2`（经既有 TS 6 替身） | Project References `tsc -b`：无改动二次构建 / 改上游增量构建 / `--clean && --force` | 通过 | 通过 | 3.14 s / 4.11 s / 10.69 s | 0.65 s / 0.83 s / 2.33 s | 4.83× / 4.96× / 4.59× | 均与原生输出一致 |
| 21 | TypeScript `7.0.2`（经既有 TS 6 替身） | `tsc -b --watch`（首次 0 错 → 改上游下游报 2 错 → 改回 0 错） | 通过 | 通过 | 4.67 s | — | — | 原生 Go 版在容器 `/tmp` 因 `fanotify_mark` 不支持失败；盒内经 TS 6 替身走 `inotify` 正常通过 |
| 22 | TypeScript `6.0.3`（纯 JS 直接运行） | Project References `tsc -b`：冷构建 / 无改动 / 改上游增量 / `--clean && --force` | 通过 | 通过 | 7.35 s / 2.90 s / 3.86 s / 10.37 s | 5.08 s / 0.73 s / 1.62 s / 5.62 s | 1.45× / 3.98× / 2.38× / 1.85× | — |
| 23 | TypeScript `6.0.3` | `tsc -b --watch`（首次 0 错 → 改上游下游报错 → 改回 0 错） | 通过 | 通过 | 4.44 s | 2.87 s | 1.55× | — |
| 24 | TypeScript `6.0.3`（1100 个 `.ts` 文件） | `tsc --watch`（全部文件建 watch → 修改 `f1099.ts` 触发增量报错） | 失败（`EMFILE`） | 通过 | 7.15 s | 5.03 s | 1.42× | 同 #8（**运行时缺口**，已修）：原在第 ~1020 个文件处抛 `TS5033: EMFILE`；共享 `inotify` fd 后通过 |
| 25 | ESLint `10.16.0` + `@eslint/js@10.0.1` + `typescript-eslint@8.74.0` + `typescript@6.0.3` | Flat Config `recommendedTypeChecked` + `projectService: true`（正常文件通过 + 错误文件 `--format json` 报 5 条类型规则） | 通过 | 通过 | 6.52 s / 5.29 s | 3.06 s / 2.17 s | 2.13× / 2.44× | 5 条类型规则 ID 与原生完全一致 |
| 26 | ESLint `10.16.0` + `typescript-eslint@8.74.0` | 经典 `parserOptions.project: true` | 通过 | 通过 | 6.73 s | 2.61 s | 2.58× | — |
| 27 | ESLint `10.16.0` + `typescript-eslint@8.74.0` | `--cache`（热缓存重检） | 通过 | 通过 | 5.45 s | 1.48 s | 3.68× | — |
| 28 | ESLint `10.16.0` + `typescript-eslint@8.74.0` | `--fix --concurrency=2`（`worker_threads` 并发自动修复） | 通过 | 通过 | 19.68 s | 6.76 s | 2.91× | — |
| 29 | Prettier `3.10.1`（本仓 387 个文件，309 个待格式） | `--list-different .` 与 `--write .` | 通过 | 通过 | 33.58 s / 33.50 s | 32.69 s / 32.51 s | 1.03× / 1.03× | 差异列表完全一致，`--write` 后 `.ts`/`.mjs`/`.md`/`.html` 产物**逐字节相同** |
| 30 | Prettier `3.10.1`（本仓 387 个文件） | `--check --cache .`（冷缓存 / 热缓存） | 通过 | 通过 | 35.05 s / 3.42 s | 32.99 s / 1.34 s | 1.06× / 2.54× | — |
| — | Jest `30.5.2`（边界） | `--coverage --coverageProvider=v8` | 失败 | 失败（架构限制） | — | 1.45 s | — | **运行时架构限制**：`collect-v8-coverage` 调用 `node:inspector` 的 `Profiler.*` CDP 命令；盒内明确拒以 `ERR_INSPECTOR_COMMAND`，退路为默认 Babel/Istanbul 覆盖率（#2–#7） |
| — | Vitest `5.1.2` + `@vitest/coverage-v8@5.1.2`（边界） | `--coverage --coverage.provider=v8`（`forks` 与 `threads`） | 失败 | 失败（架构限制） | — | 1.40 s | — | **运行时架构限制**：同上（`ERR_INSPECTOR_COMMAND`）；退路为 `@vitest/coverage-istanbul`（#17–#18） |
| — | `typescript-eslint@8.74.0` + `typescript@7.0.2`（边界） | 类型规则 lint 搭配 TypeScript 7 | 失败 | 失败（上游限制） | — | — | — | **上游限制**：`typescript@7.0.2` 主入口仅导出 `version`/`versionMajorMinor`、无 JS 编译器 API（peerDep 限定 `<6.1.0`），原生 Node 与盒内报错完全相同 |

## 修复清单与救回的项目

按救回面从大到小排列（均仅改 `src/nodejs/bindings/`，未动共用文件）：

1. **`vm` 模拟上下文补齐语言内建属性描述符与绑定上下文的 `Function` 构造器**（`src/nodejs/bindings/modules.ts`、`src/nodejs/bindings/esm.ts`，`运行时缺口`）
   - 根因有三层：
     1. `istanbul-lib-instrument` 生成的插桩代码通过 `var global = new Function('return this')()` 写入 `global.__coverage__`。原 `globalProxy` 直接回落到外层 `globalThis.Function`，构造出的非严格模式函数把空接收者绑定到外层 `globalThis`，导致 Jest 沙箱内的 `global.__coverage__` 始终为空（覆盖率报告全 0%）。
     2. `jest-environment-node` 用 `Object.getOwnPropertyNames(vm.runInContext('this', ctx))` 识别沙箱已有内建属性；原 `globalProxy` 未实现 `ownKeys` / `getOwnPropertyDescriptor`，导致 Jest 把外层 `globalThis.Function` 作为自有属性拷进沙箱，遮蔽了上下文专属的 `Function`。
     3. 若只补 `ownKeys` / `getOwnPropertyDescriptor` 而不配 `set` / `defineProperty` / `deleteProperty`，JS 引擎的 `OrdinarySetWithOwnDescriptor` 在赋值虚拟内建属性（如 `@sinonjs/fake-timers` 的 `g.Date = FakeDate`）时会触发 `defineProperty({ value })` 丢失 `writable`/`configurable`，进而使 `jest.useRealTimers()` 报 `Cannot assign to read only property 'Date'`。
   - 修复：在 `modules.ts` 新增 `contextFunction(context, proxy)`（经无命名形参的 `compileInScope` 编译避免包装变量泄漏；仅在源码含 `import(`/ `eval(`/ `await` 时调 `callerFile` 与重写，简单 ASCII 参数且函数体不含 `}` 时免二次编译，其余先以 `NativeFunction` 校验语法不执行；仅当参数或函数体出现 `this`/`eval` 且为非严格模式时才包 `NativeProxy` 将 `undefined`/`null` 接收者绑定到 `proxy`，并通过 `Function.prototype.toString` 解包保持返回源码，且 `util.types.isProxy` 仍为 `false`）；为 `globalProxy` 预计算 `REALM_LANGUAGE_GLOBALS` 补齐 `ownKeys`、`getOwnPropertyDescriptor`、`set`、`deleteProperty` 及 `deleted` 追踪，保持 `Infinity`/`NaN`/`undefined` 只读不可删，且普通全局访问/赋值零回退。
   - 救回：**Jest 30** 全系默认 Babel/Istanbul 覆盖率（`--runInBand`、子进程池、`--workerThreads`、`jest-environment-jsdom`、`ts-jest`、`babel-jest`、原生 ESM）与 `@sinonjs/fake-timers`，以及所有在 `vm` 沙箱里用 `new Function('return this')()` 访问全局对象的库（Istanbul、lodash、core-js 等）。

2. **`fs.watch`（`FSEvent`）改为每事件循环共享单个 `inotify` 文件描述符**（`src/nodejs/bindings/fs.ts`，`运行时缺口`）
   - 根因：原 `createFsEventBinding` 在每次 `FSEvent.start()` 时各开一个 `inotify_init1` 描述符。默认 `RLIMIT_NOFILE` 为 1024，任何同时监视超过 ~1020 个文件或子目录的工具都会报 `EMFILE: too many open files`。libuv 的 `uv_fs_event` 在 Linux 上按事件循环共享同一个 `inotify` 实例并按 `wd` 分发事件。
   - 修复：同一事件循环内仅开一个 `inotifyFd`（按 `byWd: Map<number, Set<FSEvent>>` 路由事件，且以 `withFrame(undefined, ...)` 注册 epoll 监听避免钉住首个 watcher 的异步上下文）；每个 watcher 单独记录 `currentFrame()` 并在派发时 `withFrame` 恢复各自的 `AsyncLocalStorage` 上下文，派发前拷贝快照防止回调内 `close()` 引发迭代错乱；同一 `wd` 最后一个 watcher 关闭时调 `inotify_rm_watch`，全部 watcher 关闭后回收 `inotifyFd` 并递增 `inotifyGen`，`drain()` 检测到代次变化立即退出，防止回调关闭最后一个 watcher 并立刻重建新 watcher（`wd` 重回 1）时把旧缓冲区剩余事件误派给新 watcher。
   - 救回：**TypeScript `tsc --watch` / `tsc -b --watch`** 在 >1024 文件工程上的增量监听，以及 **Jest `--watch` / `--watchAll`**（经 `@parcel/watcher-wasm` 递归监视 >1024 个子目录）与所有大目录 `fs.watch({ recursive: true })` 负载。

## C 侧问题、上游原生二进制与已知限制

- **C 侧问题清单**：无。
- **上游只发原生二进制**：本道涉及的原生包均已有纯 JS 实现或既有替身可用（`unrs-resolver` → `@unrs/resolver-binding-wasm32-wasi`、`@parcel/watcher` → `@parcel/watcher-wasm`、`@swc/core` → `@swc/wasm`、`sass-embedded`、`typescript@7` → `typescript@~6`），未发现新的无法替代的原生二进制阻断项。
- **已知限制 / 边界**：
  - **V8 覆盖率（`jest --coverageProvider=v8`、`@vitest/coverage-v8`）**：依赖 `node:inspector` 的 V8 Profiler CDP 接口，浏览器 JS 引擎与盒内运行时均不提供该接口，调用时以 `ERR_INSPECTOR_COMMAND` 明确拒绝；两家测试框架均可通过 Babel/Istanbul 覆盖率得到与原生完全一致的结果。
  - **`typescript-eslint@8.74.0` 与 `typescript@7.0.2`**：上游 TS 7 尚未导出供 `typescript-eslint` 使用的 JS 编译器 API，原生与盒内同样报错；启用类型规则时使用 `typescript@6.x`。
  - **`typescript@7.0.2` 替身的信号清理**：因盒内不提供 `process.execve`，`typescript@7` 启动器回退到 `execFileSync` 拉起 TS 6；外部若仅向父 PID 发送单进程 `SIGTERM` 而非按进程组终止，子进程会残留。`box.exec` 的超时 / `AbortSignal` 及交互 shell 均按进程组清理，不受影响。
  - **模拟 `vm` 上下文与共享 `inotify` 的已知差异（单 realm 模拟 / Proxy 不变式约束）**：
    - `Function.prototype.constructor === Function` 在 `vm` 上下文内为 `false`：`ContextFunction.prototype` 必须沿用外层 `NativeFunction.prototype` 才能保证 `(() => {}) instanceof Function === true`，而修改 `NativeFunction.prototype.constructor` 会污染外层 realm；`fn.toString()` 与 `Function.prototype.toString.call(fn)` 均正常返回源码。
    - 虚拟的 `NaN`、`Infinity`、`undefined` 描述符因 Proxy 不变式只能报 `configurable: true`，`Object.defineProperty(this, 'NaN', …)` 会成功（原生 Node 抛 `TypeError`，与基线一致）。
    - `Object.freeze(this)` 不抛错（与基线一致）；`delete this.Math` / `delete Math` 之后 `'Math' in this` 为 `false`、`this.Math` 为 `undefined`、`typeof Math` 为 `'undefined'`、再赋值 `Math = 5` 落回上下文且不污染外层 realm，但裸读 `Math` 返回 `undefined` 而非抛 `ReferenceError`（`with (scope)` 下 `typeof Math` 与裸读 `Math` 触发完全相同的 `has`/`get` 陷阱，不能在不破坏 `typeof` 特性探测的前提下单独抛错；严格模式裸赋值 `Math = 5` 同理）。
    - `Function.prototype.toString.call({})` 的报错栈里多一帧运行时的 `Object.toString` 包装帧；上下文的 `Object.getOwnPropertyNames(this)` 次序与真 Node 不同（真 Node 先按引擎内建顺序，盒内按自有属性与 `LANGUAGE_GLOBALS` 顺序）。
    - 含 `eval` 的函数在 `Function.prototype.toString()` 中会露出编译期改写：直接 `eval(x)` 维持主干原有的 `eval(__h5box_eval(x, …))`（不加 `__h5box_deval`），`vm` 上下文内的间接 `eval` 引用（如 `(0, eval)`）会露出不带编号的 `__h5box_ie(eval)`。
    - `__h5box_ie` 由上下文的作用域代理提供：`'__h5box_ie' in this`、`this.__h5box_ie`、`Object.getOwnPropertyNames(this)` 都看不到它，但裸写的 `typeof __h5box_ie` 得 `'function'`（真 Node 为 `'undefined'`）；用户自己 `var __h5box_ie = 1` 或赋值之后，裸读这个名字得到的仍是钩子（真 Node 得 `1`），间接 `eval` 照旧留在上下文里。
    - 上下文里真正用到间接 `eval` 的每份不同源码都要经 `acorn` 解析一次（同一份源码按源码缓存，只解析一次）：同一上下文里 2 万段各不相同的 `(0, eval)("i")`，不做隔离的主干约 558 [548–656] ms，本分支约 775 [728–833] ms（+39%，3 轮交替）。
    - `mayContainCodeEval` 只在确定 `eval` 都在注释、字符串、正则或属性名里时才跳过解析；`)`、`}`、注释之后与 `of`／`yield`／`await` 之后的 `/`，以及代码里拼出 e、v、a、l 的 `\u` 转义，一律回落 `acorn`。
    - `fs.watch` 收到 `IN_IGNORED` 之后 `byWd` 中该项待 watcher `close()` 时再清（内核 `wd` 单调递增，实际不会碰撞）。
    - 上下文 `Function` 目前在 Node（V8）中完整验证，WebKit（JSC）尚未实测。
  - **上游版本行为备忘（与原生 Node 一致）**：TypeScript 6.0 默认 `types: []`（`ts-jest` 需在 `tsconfig.json` 显式写 `"types": ["jest"]`）、默认启用 `noUncheckedSideEffectImports`、使用 `outDir` 需配 `rootDir`；`webpack-dev-server@6.1.0` 默认校验 WebSocket `Origin` 头。

## 离线回归夹具与测试

- 夹具：`tests/fixtures/tools/`（`jest@30.5.2`、`ts-jest@29.4.15`、`@types/jest@30.0.0`、`typescript@6.0.3`，展开后含 1039 个子目录，天然超过 1024 fd 上限）与 `tests/fixtures/tools-standins/`（`@unrs/resolver-binding-wasm32-wasi@1.13.0`），仅入库 `package.json` 与 `package-lock.json`；与既有 `addons-standins`（提供 `@parcel/watcher-wasm@2.5.1`）一起由盒内离线 registry 提供。
- 集成测试 `tests/integration/nodejs-tools.test.ts`（17 例：14 例只要 `node.jsexe`，3 例另要 `tools` 夹具；完全离线）：覆盖本次修复的原语（`vm` 上下文语言内建属性、`Function` 绑定、`toString()` 源码保真、语法注入拒绝、包装变量隔离、`Date` 可写可删恢复、只读全局拒绝修改、`util.types.isProxy`；`vm` 间接 `eval` 隔离、省略分号 ASI、无状态防重入与同步循环不泄漏内存、逻辑赋值 `||=`/`??=`/`&&=`、`new eval` 原报错与局部同名 `eval`、`vm` 内动态 `import()`、函数提升 `finally` 复位与不可配置 `Symbol.unscopables`、`compileFunction` 屏蔽；`fs.watch` 1200 并发 watcher 不触发 `EMFILE`、同路径多 watcher 各自保留 `AsyncLocalStorage` 上下文、以及回调内关闭最后一个 watcher 并改监视另一文件时不派发旧事件），以及端到端离线回归（Jest 30 在 `--runInBand` / 子进程池 / `--workerThreads` / `ts-jest` / 原生 ESM 下的真实非零覆盖率与 fake timers；Jest `--watchAll` 在 >1024 子目录工程上经 `@parcel/watcher-wasm` 增量重跑；`tsc --watch` 1100 个 `.ts` 文件与 `tsc -b --watch` Project References 增量联动）。修前即通过的 webpack、Vitest、ESLint、Prettier 只记在矩阵里。

## 热路径性能对照

### 第一轮优化（对比 `origin/main` `58dc7ca` 与 `aaa0fe8`）

在合并 `origin/main`（`58dc7ca`）后的同一台机器上重编 `node.jsexe`，微基准交替 7 轮取中位数，端到端 12 文件 Jest `--runInBand` 交替 9 轮取中位数：

| 基准项 | `origin/main` 基线 | 优化前（`aaa0fe8`） | 第一轮优化后 | 相对基线 |
|---|--:|--:|--:|--:|
| 全局标识符查找 30 万次 × 4 个 | 1038.1 ms | 1393.1 ms（+27.4%） | 970.3 ms | -6.5% |
| 按 `jest-environment-node` 方式建上下文 × 1000 | 232.4 ms | 280.1 ms（+16.1%） | 218.8 ms | -5.9% |
| 上下文全局赋值 30 万次 | 284.4 ms | 634.7 ms（+106.0%） | 219.3 ms | -22.9% |
| 上下文非严格 `new Function` 调用 100 万次（无 `this`/`eval`） | 4.8 ms | 65.8 ms（+1279.2%） | 4.7 ms | -3.0% |
| 上下文创建 3000 个 `new Function` | 61.1 ms | 185.9 ms（+195.9%） | 63.7 ms | +4.3% |
| 端到端：12 个 Jest 测试文件 `--runInBand`（9 轮） | 3709 ms | 评审基线 +20% | 3780 ms | +1.9% |

注：含 `this`/`eval` 的非严格 `new Function`（如 `new Function('return this')`）仍需经 `NativeProxy` 绑定空接收者，100 万次调用为 67.0 ms，仅影响显式使用 `this`/`eval` 的动态构造函数。

### `vm` `eval` 改写、词法预筛与按源码缓存（对比已合入主干的 `a59db31` 与 `07c2e78`）

同一台机器上两棵树各自重编 `node.jsexe`（均嵌入同一份 `node-native.wasmlib`，8016 KiB 对 8025 KiB），交替 7 轮（Jest 12 文件为 3×3 共 9 轮）取中位数，方括号为 `[最小–最大]` 范围；范围重叠者记为噪声内：

| 基准项 | `a59db31`（主干基线） | `07c2e78`（候选） | 变化 / 结论 |
|---|--:|--:|---|
| 全局标识符查找 30 万次 × 4 个 | 1003.4 [955.8–1287.9] ms | 1047.2 [1043.3–1482.1] ms | +4.4%（区间重叠，噪声内） |
| 按 `jest-environment-node` 查全局 30 万次 × 4 个 | 1421.0 [1392.4–1700.2] ms | 1219.4 [1187.8–1751.1] ms | -14.2%（区间重叠，噪声内） |
| 按 `jest-environment-node` 建上下文 × 1000 | 214.2 [207.2–231.0] ms | 209.0 [190.9–299.6] ms | -2.4%（区间重叠，噪声内） |
| 上下文全局赋值 30 万次 | 230.9 [225.3–250.6] ms | 227.9 [223.2–336.0] ms | -1.3%（区间重叠，噪声内） |
| 上下文非严格 `new Function` 调用 100 万次（无 `this`/`eval`） | 10.0 [2.3–12.7] ms | 4.6 [4.3–9.2] ms | 区间重叠，噪声内 |
| 上下文非严格 `new Function` 调用 100 万次（含 `this`） | 65.5 [60.7–67.8] ms | 66.6 [61.9–128.5] ms | +1.7%（区间重叠，噪声内） |
| 上下文创建 3000 个 `new Function` | 65.4 [61.7–66.1] ms | 64.6 [62.6–120.6] ms | -1.2%（区间重叠，噪声内） |
| `vm.runInContext('x + 1')` × 10000 | 385.3 [369.1–400.6] ms | 292.9 [288.5–507.8] ms | -24.0%（`MAY_DECLARE` 免解析；含偶发尖峰） |
| `vm.runInContext` 含函数提升 × 1000 | 58.6 [55.1–65.0] ms | 61.8 [60.6–137.4] ms | +5.5%（区间重叠，噪声内） |
| `vm` 上下文内直接 `eval` × 10 万次 | 227.9 [207.4–235.8] ms | 205.0 [199.5–331.1] ms | -10.1%（区间重叠，噪声内） |
| 非 `vm` 直接 `eval` × 10 万次 | 55.7 [53.1–60.7] ms | 56.3 [53.4–92.3] ms | +1.1%（区间重叠，噪声内） |
| 同一个 ~28.5 KB CJS `vm.Script` 跑 1000 个新上下文（不含 `eval`，对照） | 4174.7 [4115.9–5353.5] ms | 4169.4 [4072.5–4339.9] ms | -0.1%（区间重叠，噪声内） |
| 同一个 ~28.6 KB CJS `vm.Script` 跑 1000 个新上下文（仅注释含 `eval`） | 4040.4 [4005.1–4112.2] ms | 4119.9 [4025.6–4240.4] ms | +2.0%（区间重叠，噪声内） |
| 同一个 ~28.5 KB CJS `vm.Script` 跑 1000 个新上下文（含 1 处 `eval('1')`） | 9672.8 [9449.4–11095.6] ms | 4144.0 [3985.2–4362.4] ms | **-57.2%**（区间不重叠；源码缓存省去 999 次 `acorn` 解析） |
| ~1.14 MB CJS 包进 `vm.runInContext`（仅注释含 `eval`） | 537.2 [507.3–546.8] ms | 533.7 [516.9–624.2] ms | -0.7%（区间重叠，噪声内；词法预筛跳过 `acorn`） |
| 端到端：12 个 Jest 测试文件 `--runInBand`（9 轮） | 3735 [3612–3949] ms | 3634 [3490–4047] ms | -2.7%（区间重叠，噪声内） |

注：对真实 `tools` 夹具中 160 个 >20 KB 的 JS 文件实测词法预筛 `mayContainCodeEval`，12 个含 `eval` 字样的文件中有 9 个直接跳过 `acorn`（含 8.9 MB `typescript.js` 42.1 ms、6.1 MB `_tsc.js` 29.9 ms、519 KB `@babel/parser` 3.2 ms）。


