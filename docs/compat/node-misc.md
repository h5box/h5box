# Node.js 测试兼容结果：misc 道（具名 7 领域 + 其余未列领域）

> 对应任务书：`docs/tasks/compat-node-tests.md`（misc 道）及主会话合入 `main`（`957f920`）后的 5 项补充要求。
> 测试版本：Node.js v26.13.1 `test/parallel`（含 `.js` 与 `.mjs`）+ `test/wasi`，默认参数（2 路并行、30 秒超时、1 GiB 堆上限、BusyBox 根文件系统），宿主 Node v22.23.5（V8 12.4）。
> 范围合计 **2,307** 个测试：7 个具名领域（`events`、`util`、`timers`、`module`、`vm`、`sqlite`、`wasi`，共 291 个）与其余 4 条道未覆盖的全部 `test/parallel` 领域（共 2,016 个）。
> 基线说明：初始全量基线采自开分支时的 `main`（`b0de0d0`）；合入最新 `main`（`957f920`）后 `getLibuvNow` 修复使 `timers` 基线由 `52/7` 变为 `53/6`（下表同时标明原基线与合入后净救回数）。

## 合入审查（11-28）

合并了 main（a5211bd：npm 包管理器一道、CPython 测试集 fs 道、BOM 修复、GridCraft）之后复测与审查。下文“前后通过率”起是本道交来时的自报，
没改；与复测的出入、审查时改了什么记在这一节。

**复测**（合并后的树、审查时的修正之后，本机 4 核，默认参数）：

| 范围 | 自报 | 复测 | 出入 |
| --- | --- | --- | --- |
| timers、module、util、bench、domain、webstreams、performance、os、vfs、require、events、sqlite、wasi | 与右同 | 56/3、31/3/3、25/10/1、26/2、42/8、14/0、12/2、7/1、120/2/1、22/1/1、9/0、14/9、26/0 | 无 |
| vm | 55/46 | 53/48 | −2：`test-vm-module-evaluate-synthethic-module{,-rejection}.js` 断言程序自建 promise 的状态（见下“Promise”） |
| whatwg | 59/7/6 | 59/7/6 | `webstreams-coverage` 转败（同上），`whatwg-readablestream` 转过 |
| cli | 9/10 | 8/11 | −1：`test-cli-print-promise.mjs`（同上） |
| runner | 68/16 | 67/17 或 68/16 | `test-runner-complex-dependencies.mjs` 时过时败 |
| repl | 77/29/2 | 77/29/2 | 无 |
| fs、path、readline、url 的 `.js`（main 303/13/15） | “0 回退” | 合并后 301/15/15；修正后 303/13/15 | 合并来的树回退 2 条，见下“事件循环” |
| fs、readline 的 `.mjs` | — | 102/1/2 | `test-fs-promises-watch-ignore-*.mjs` 5 条确实转过 |

**审查时修的**（都带回归测试，修前败、修后过）：

1. 事件循环（80c10ae）：为避开数组迭代器把 pending、closing、线程池完成三个队列改成边取边跑，本阶段里新排进的回调也在同一阶段跑掉
   （libuv 留到下一轮）：readline 包着的流销毁后 `'close'` 早于 `once()` 挂上、node 直接退出，读流一例超时。改回先取快照再按下标跑。
2. Promise（a7177cf、525593c）：用 Proxy 换掉全局 `Promise`、包了 `then` 与 `resolve`，程序里 `Promise.resolve(1).constructor !== Promise`；
   原型链上挂 `Promise.prototype` 的仿 promise（p-cancelable）被 resolve 时对它调原生 `then` 抛错，Yarn 4 的解析一步失败（`nodejs-pm.test.ts`
   的 PnP 一例，main 上过）；每个 promise 反应多一层：盒里 `new Promise().then` 10 万次 16 → 120 ms，`Promise.resolve().then` 加 `all` 50 → 540 ms。
   改成只给 Node 的 lib/ 追踪（primordials 拷贝时挂上，拷完全局换回引擎的；webstreams 要问自己的 promise 是否待定），程序的 Promise、`then`、
   `resolve` 是引擎的。代价：程序自建的 promise 在 `util.inspect` 里一律 `<pending>`（宿主报过的未处理拒绝除外），上表少过的 4 条即此。
3. vm（19b911e）：查语法时把脚本包进 `void (function(){ … })` 交给 eval，`}); 代码; (function(){` 会在 `new vm.Script()` 时当场执行。
   改用引擎的 `Function` 构造器只解析。vm 的上下文只回退到 ECMAScript 的全局（`LANGUAGE_GLOBALS`），没有把宿主的对象交出去；
   新加的全局 `__h5box_vm_hoist` 不可枚举，与 `__h5box_ac` 同类。
4. amaro（74c3aca）：放在数据段时内核把整个运行时发给每个 node 进程与线程的 Worker，各存一份。改成放在文件尾段，第一次擦类型时
   经 `/proc/self/exe` 读（`lib.ts` 的 `libSource`，内核 loader 的 `SCRIPT_TAIL_MARKER`）。数字见下表。合入后改为单独的文件
   `node-amaro.js`（镜像的 `/usr/lib/h5box/`，`lib.ts` 的 `LIB_FILES`）：尾段仍随 `node.jsexe` 整份下载，见下一段；内核不再认尾段。
5. block_list、webstorage 两个绑定进 `LAZY_MODULES`（启动用不到，程序少约 11 KB）。

仍有的差别（status.md 的已知限制链到这里）：程序自建的 promise 在 `util.inspect` 里显示 `<pending>`；全局 `Proxy` 包了一层，新建代理慢约 10 倍（30 万个 20 → 240 ms，几乎全在 WeakMap 的写入：只写 WeakMap 不包也要约 200 ms），`Function.prototype.toString.call(Proxy)` 不带名字；`--abort-on-uncaught-exception` 以 SIGABRT 结束（原生 x64 是 SIGTRAP）；尾段时首次运行 node 下载整个 `node.jsexe` 连同尾段：镜像里的文件第一次用时整份读进内存（`memfs.ts` 的 `load()`），内核只读程序部分也省不下（试过）。实测（Node 宿主，记 HTTP 区间请求的服务器，busybox + node 的镜像）第一次 `node -e 0` 取 2,482,365 字节（63a3f40）→ 3,883,857（34d9e51，多 1,401,492）；amaro 单独成文件后 2,533,126（比 63a3f40 多 50,761：misc 道别的代码让 `node.jsexe` 大 44 KB，它的最后一块与 amaro 的开头同块；`standins.*` 排到 amaro 之后、多一块 9,526），第一次跑 `.ts` 再取 1,351,044。

**amaro 每进程的代价**（工作站，Chromium 153，`bench.mjs` 照 `tests/e2e/nodejs-bench.mjs` 的量法：演示页，各变体交替、每轮新开浏览器；
空闲的 node 进程与线程在 GC 之后的堆，经 CDP；墙上 ms 取各轮中位数）：

| | main（a5211bd） | 合并后原样（amaro 在数据段） | 修正后 |
| --- | --: | --: | --: |
| 每个 node 进程、线程的堆（MiB） | 11.06–11.59 | 14.76–15.37（+3.7） | 11.18–11.77（+0.15） |
| `node -e 0` | 49 | 54.5 | 51 |
| `node -e 0` 连跑 10 次 | 492 | 553 | 510 |
| 依次起 10 个线程 | 540 | 587 | 556 |
| 跑一个 `.ts` 小脚本 | 不支持 | 104 | 100 |

`node.jsexe` 12,009,503 B（main 8,156,622 B，+3.67 MiB），gzip −9 后 3,827,200 B（+1.33 MiB）；尾段 3,795,396 B 只在第一次擦类型时读（现为单独的 `node-amaro.js`，3.8 MB）。
许可：amaro 1.1.11 为 MIT（`deps/amaro/LICENSE.md`：“Copyright (c) Marco Ippolito and Amaro contributors”），其中 swc 的
`@swc/wasm-typescript` 1.15.43 为 Apache-2.0（`deps/amaro/dist/LICENSE`：“Copyright 2024 SWC contributors. Licensed under the Apache License,
Version 2.0”，没有 NOTICE 文件）；两段都取自 Node 的 LICENSE 写进 `node.jsexe` 文件头，发版的第三方清单跟着记。

**热路径**（Node 宿主，盒里的 vite 夹具与盒内 registry；与 main 交替 6 轮、每轮 3 次，取 18 次的中位数（最小–最大），ms；4 核云端容器）：

| | main | 合并后原样 | 修正后 |
| --- | --: | --: | --: |
| `node -e 0` | 73 (57–97) | 81（另一组 15 次，同组 main 79） | 79 (57–102) |
| 盒里 promise 微基准（`await`、`new Promise().then`、`Promise.all`，脚本自计） | 29 | 89 | 30 |
| `npm install`（删掉锁文件与 node_modules 后） | 2057 (1898–2330) | 2258（另一组，同组 main 2198） | 2051 (1850–2224) |
| `npx vite build` | 2379 (2231–2701) | 2575（另一组，同组 main 2508） | 2372 (2180–2679) |

`node -e 0` 在 Node 宿主上各组之间差到 ±8 ms（单个变体的极差 40 ms），以 Chromium 的为准（上表）。`shared/codec.ts` 的下标循环在内核通道的编码上
不慢（30 万次对象编码 125 → 122 ms）；fs 绑定每个异步请求多一次登记（`getActiveResourcesInfo` 用），`npm install` 量不出差别。

## 前后通过率

### 具名 7 领域（291 个测试，含 `.mjs`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 净增通过 |
| --- | --- | --- | --- | --- | --- |
| events | 9 / 0 / 0 | 100.0% | 9 / 0 / 0 | 100.0% | +0 |
| util | 22 / 12 / 2 | 64.7% | 25 / 10 / 1 | 71.4% | +3 |
| timers | 52 / 7 / 0 | 88.1% | 56 / 3 / 0 | 94.9% | +4（+3 本道 / +1 main `957f920`） |
| module | 26 / 7 / 4 | 78.8% | 31 / 3 / 3 | 91.2% | +5 |
| vm | 37 / 64 / 0 | 36.6% | 55 / 46 / 0 | 54.5% | +18 |
| sqlite | 14 / 9 / 0 | 60.9% | 14 / 9 / 0 | 60.9% | +0 |
| wasi | 26 / 0 / 0 | 100.0% | 26 / 0 / 0 | 100.0% | +0 |
| **具名小计** | **186 / 99 / 6** | **65.3%** | **216 / 71 / 4** | **75.3%** | **+30** |

### 其余未列领域（2,016 个测试，含 `.mjs`）及总计

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 净增通过 |
| --- | --- | --- | --- | --- | --- |
| bench | 4 / 24 / 0 | 14.3% | 26 / 2 / 0 | 92.9% | +22 |
| runner | 52 / 32 / 0 | 61.9% | 68 / 16 / 0 | 81.0% | +16 |
| domain | 31 / 19 / 0 | 62.0% | 42 / 8 / 0 | 84.0% | +11 |
| repl | 69 / 37 / 2 | 65.1% | 77 / 29 / 2 | 72.6% | +8 |
| vfs | 112 / 10 / 1 | 91.8% | 120 / 2 / 1 | 98.4% | +8 |
| cli | 2 / 17 / 0 | 10.5% | 9 / 10 / 0 | 47.4% | +7 |
| performance | 7 / 7 / 0 | 50.0% | 12 / 2 / 0 | 85.7% | +5 |
| os | 3 / 5 / 0 | 37.5% | 7 / 1 / 0 | 87.5% | +4 |
| whatwg | 55 / 11 / 6 | 83.3% | 59 / 7 / 6 | 89.4% | +4 |
| require | 19 / 4 / 1 | 82.6% | 22 / 1 / 1 | 95.7% | +3 |
| webstreams | 11 / 3 / 0 | 78.6% | 14 / 0 / 0 | 100.0% | +3 |
| 其余未列小领域合计（含 quic/dtls/inspector/debugger/permission/snapshot 等） | 536 / 553 / 383 | 49.2% | 577 / 516 / 379 | 52.8% | +41 |
| **未列领域小计** | **901 / 722 / 393** | **55.5%** | **1033 / 594 / 389** | **63.5%** | **+132** |
| **misc 全量总计（2,307）** | **1087 / 821 / 399** | **57.0%** | **1249 / 665 / 393** | **65.3%** | **+162** |

通过率按实际运行数（不含跳过）计算。改后 **0 回退**（0 个原通过测试转失败）；净增 **+162** 个通过（159 败→过 + 3 跳过→过，其中 `timers` 有 1 条来自合入的 `main` `957f920`，本道净救回 **+161** 条）。此外，主会话补充项 #3（多行 CJS 命名导出提取）另解除 `fs` 道 5 条 `test-fs-promises-watch-ignore-*.mjs` 阻塞（实测 5/5 通过），主会话补充项 #4（`process.getActiveResourcesInfo()`）使 `test-process-getactiveresources*.js` 5/6 通过。

## TypeScript 类型擦除（`amaro`）评估与实测

按主会话补充项 #5 要求，在 `origin/main`（`957f920`）基础上实测按需接入 Node 自带的 `deps/amaro/dist/index.js`（v1.1.11，MIT；内含 `swc` Wasm，Apache-2.0，已在 `node.jsexe` 头嵌入两者许可）：

| 指标 | 接入前 | 接入后（按需内建模块） | 变化 | 判据 |
| --- | --- | --- | --- | --- |
| `demo/apps/node.jsexe` 原始体积 | 8,191,586 B (7.812 MiB) | 12,000,217 B (11.444 MiB) | **+3,808,631 B (+3.632 MiB)** | 满足 ≤ 5 MB |
| `demo/apps/node.jsexe` `gzip -9` 体积 | 2,442,710 B (2.330 MiB) | 3,817,846 B (3.641 MiB) | **+1,375,136 B (+1.311 MiB)** | 满足 |
| 常规 JS 启动耗时（`/usr/bin/node -e ''`，2 轮预热 + 15 轮） | 中位 92.0 ms / 均 90.7 ms (78.0–104.3 ms) | 中位 90.0 ms / 均 91.3 ms (78.6–113.4 ms) | **无回退（-2.0 ms 中位）** | 满足 |
| 按需加载校验（`process.moduleLoadList`） | 无 `amaro` | 常规 JS 未加载；首次擦除 TS 后出现 `NativeModule internal/deps/amaro/dist/index` | 严格按需 | 满足 |

两项指标均达标，已直接合入实现并配套 `tests/integration/nodejs-typescript.test.ts`（覆盖 `.ts`/`.cts` 直接运行、`-e`、`module.stripTypeScriptTypes()`、`--no-strip-types` 与按需加载）。启用后原跳过项 `test-module-strip-types.js`、`test-webworker-typescript.js` 与 `test-util-getcallsites.js`（补齐 `scriptId` 后）全部转为通过（+3 跳过→过）；`test-compile-cache-typescript-*`（3）与 `test-inspector-strip-types.js`（1）因启用了 `node_use_amaro` 不再跳过，转而命中本就归入“不支持且不打算”的 `compile-cache`/`inspector` 缺口。

盒里的 node 与原生 Node v26 一样默认擦除类型、直接跑 `.ts`/`.mts`/`.cts`，只擦类型：`enum`、`namespace` 这类要变换的语法同原生一样报错（`--experimental-transform-types` 才变换）。

## 失败分类计数（改前 821 → 改后 665）

| 分类 | 改前 | 改后 | 说明与典型用例 |
| --- | --- | --- | --- |
| 不支持且不打算 | 377 | 381 | V8 `inspector`/`debugger`、`permission`、`snapshot`、`compile-cache`（含启用 amaro 后不再跳过的 3 条）、`heap-prof`/`heapsnapshot`/`heapdump`/`v8` 剖析与覆盖率、`shadow-realm`、`trace-events`、`quic`/`dtls`、`--expose-gc`、`--allow-natives-syntax`（`%` 内建）、V8 `TerminateExecution`/编译缓存、`JSStream`、机器码 `.node` 插件等 |
| 运行时缺口 | 377 | 214 | 改前 377 条降为 214 条：含 `vm` 跨 Realm 原型/代理/沙箱边界、`repl` 交互与预览/补全、`webcrypto`/`x509`（跨道 `data`）、`perf-hooks` 新版直方图/滑动窗口/QRDE、`async-hooks`/`async-wrap`、`runner`、`fastutf8stream`（跨道 `fs`）、`promise` hook、`domain`、`cli`、`util`、`net`/`tls` 相关（跨道 `net`）等 |
| 测试宿主 | 30 | 31 | 宿主 Node v22.23.5（V8 12.4）缺少 Node v26（V8 14.x）语言特性：`using` 声明语法、`RegExp.escape`、`Error.isError`、`Map.prototype.getOrInsert`、`WebAssembly.Suspending`、正则重复命名捕获组、`WebAssembly.Memory.prototype.toResizableBuffer`、`SharedArray` 等 |
| 测试不适用 | 19 | 19 | 依赖完整 Node 源码仓库（`doc/`、`tools/`、`benchmark/`、`deps/npm`、`test/wpt`、`test.py`）或原生 C++ 启动模块白名单（`test-bootstrap-modules.js`），盒内测试镜像仅挂载 `test/` |
| 内核缺口 | 4 | 4 | `test-cwd-enoent-improved-message.js`（删除 cwd 后 getcwd ENOENT）、`test-setproctitle.js`（`process.title` 未回写 `/proc/<pid>/cmdline`）、`test-pipe-stream.js`（AF_UNIX 相对路径绑定 `EADDRINUSE`，跨道 `net`）、`test-memory-usage-emfile.js`（EMFILE 下 `/proc/self/statm` 行为） |
| C 侧 | 14 | 16 | `test-sqlite.js`（`sqlite-noshm.c` 禁共享内存 WAL）、`test-webcrypto-*` 中 Mbed TLS 缺失算法（Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB/AES-KW/TurboSHAKE）与 Wasm 密钥生成耗时超时、`test-openssl-ca-options.js`（Mbed TLS 非 OpenSSL） |
| **合计** | **821** | **665** | — |

## 本道修复与救回明细

1. **运行器扩展与 `MJS_AREAS`（`tools/nodejs/run-node-tests.mjs`）**：新增 `--all`、`--exclude`、`--mjs`/`--no-mjs`，支持多词领域最长前缀匹配与目录挂载、改进失败行提取；按补充项 #2 将 `fs` 与 `readline` 加入 `MJS_AREAS`，原有参数全部保持兼容。
2. **`vm`、模块加载、`cjsExports` 与 VFS `package.json`（`src/nodejs/bindings/vm.ts`、`esm.ts`、`modules.ts`、`tests/integration/nodejs-vm.test.ts`、`tests/unit/nodejs.test.ts`）**：完善 `ModuleWrap`（`host_defined_option_symbol`、上下文执行、延迟 `initializeImportMeta`、链接校验与星号导出冲突）、`ContextifyScript`（语法校验、源码箭头信息、`runInContext` 顶层声明提升、非提升函数表达式防全局泄漏）、`compileFunction` 作用域链、`modules.parsePackageJSON`（救回 `vfs` 领域）、加固防 `Object.prototype` 污染、支持多行/带 getter/嵌套花括号的 `cjsExports`（解除 `fs` 道 5 条 `test-fs-promises-watch-ignore-*.mjs` 与 `test-webcrypto-fips-exceptions.mjs` 阻塞）；救回 `vm` +18、`vfs` +8、`module` +4、`repl` 部分用例等。
3. **`Proxy`/`Promise` 内省、调用栈与 `util/types`（`src/nodejs/bindings/core.ts`、`stack.ts`、`bootstrap.ts`、`tests/integration/nodejs-util.test.ts`、`nodejs-stack.test.ts`）**：修复用户 `Proxy`/可撤销代理追踪（不触发陷阱且屏蔽内部代理）、`Promise` 状态追踪与 `getPromiseDetails`、`async`/`generator` 防原型伪造检测、`SharedArrayBuffer.growable` 无属性读取检查、`Error.prepareStackTrace` 回调、以及 `util.getCallSites()` 字符串类型 `scriptId`；救回 `util` +3、`webstreams`/`whatwg` 与 `repl` 多条用例。
4. **CLI 选项、dotenv、`--disable-proto`、`--disallow-code-generation-from-strings` 与异常中止（`src/nodejs/cli.ts`、`bindings/core.ts`、`index.ts`、`tests/integration/nodejs-cli.test.ts`、`tests/unit/nodejs.test.ts`）**：补齐 `--env-file` / `--env-file-if-exists` 与 `util.parseEnv`、`-p`/`-e`/`--check` 冲突校验、`--no-*` 与下划线规范化、`--no-<v8-flag>`/`--no-node-snapshot`、`--frozen-intrinsics` Proxy 兼容、`--disable-proto`、`--disallow-code-generation-from-strings`、`--abort-on-uncaught-exception`；救回 `cli`、`dotenv`、`disable`、`domain`、`runner` 等大量用例。
5. **事件循环计量、直方图统计与 `os`/`uv`/`icu`/`v8`/`bench` 绑定（`src/nodejs/loop.ts`、`bindings/histogram.ts`、`bindings/core.ts`、`bindings/os.ts`、`cli.ts`、`tests/integration/nodejs-os-perf.test.ts`）**：实现 `loopIdleTime`、ELD 直方图（`createELDHistogram`、`meanCI`、`percentileCI`、`skewness`、`kurtosis`）、`os`/`credentials`/`performance`/`v8`/`icu`/`uv`/`constants`、`--bench-*` 参数校验与 `getCLIOptionsInfo()`；救回 `bench` +22、`timers` +3（另合入 `main` `957f920` `getLibuvNow` +1）、`perf-hooks`、`performance`、`os`、`uv` 等。
6. **跨模块公共文件独立提交（`src/shared/codec.ts`）**：对象键序列化改用下标循环（`for (let i = 0; i < keys.length; i++)`）避免依赖 `Array.prototype[Symbol.iterator]`，配合运行时迭代器加固救回删除数组迭代器相关测试。
7. **`block_list`、`webstorage`、`messaging` 与 `awaits`（`src/nodejs/bindings/block_list.ts`、`webstorage.ts`、`messaging.ts`、`awaits.ts`、`sys.ts`、`tests/integration/nodejs-misc.test.ts`）**：实现 `SocketAddress`/`BlockList`（支持 `WeakRef` 克隆共享）、`Storage`/`sessionStorage`/SQLite 持久化 `localStorage`（10 MiB 配额与损坏库 fd 防泄漏）、`MessagePort` 递归 `transferables`/`MESSAGEPORT` `async_hooks`/关闭延迟完成、`withAwaitsRewritten` 幂等化、`globalThis[Symbol.toStringTag] = 'global'`；救回 `blocklist`、`socketaddress`、`webstorage`、`message-port`/`worker`、`whatwg` 等。
8. **补充项 #4：`process.getActiveResourcesInfo()` 按实例列出活跃资源（`src/nodejs/loop.ts`、`bindings/core.ts`、`bindings/fs.ts`、`tests/integration/nodejs-os-perf.test.ts`）**：`Loop` 按实例枚举每个活跃 `Timeout`、`Immediate` 与挂起异步请求（`activeRequests` 映射），`core.ts` 接入 `_getActiveRequests` 与 `TCPSocketWrap` 名称，`fs.ts`（按主会话显式指示修改）为 `FSReqCallback`/`FSReqPromise`、`readWhenReady`、`CpDirJob`、`ReadFileJob`、`WriteFileJob` 登记/注销请求生命周期；验证 `test-process-getactiveresources*.js` 5/6 通过。
9. **补充项 #5：`amaro` 按需类型擦除（`tools/nodejs/build.mjs`、`src/nodejs/bindings/core.ts`、`cli.ts`、`tests/integration/nodejs-typescript.test.ts`）**：默认支持 `.ts`/`.mts`/`.cts` 直接运行与 `module.stripTypeScriptTypes()`，详见上表。

## C 侧问题清单（需重编 C 程序/原生库或属架构约束，仅记录不重编）

1. **SQLite `PRAGMA journal_mode=WAL` 回退为 `delete`（影响 `parallel/test-sqlite.js` 1/21 子测试）**
   - **现象**：在盒内打开文件数据库执行 `PRAGMA journal_mode=WAL` 返回 `{ journal_mode: 'delete' }` 而非 `wal`（其余 20 个子测试包括 FTS3/4/5、RTree、Geopoly、math/percentile/dbstat 均通过）。
   - **盒内最小复现**：
     ```sh
     /usr/bin/node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync('/tmp/wal.db'); console.log(db.prepare('PRAGMA journal_mode=WAL').get())"
     ```
   - **判断**：由 `tools/toolchain/sqlite-noshm.c` 将默认 VFS 设为 `unix-noshm` 所致（h5box 进程间不共享内存，刻意禁用 `-shm` 映射；若非 `locking_mode=EXCLUSIVE`，SQLite 拒绝切入 WAL 并回退 `delete`）。属架构取舍，已记录于 `docs/node-sqlite.md`。
2. **WebCrypto 缺失现代密码算法（影响 `test-webcrypto-{derivebits,derivekey,keygen,sign-verify,derivebits-cfrg,derivekey-cfrg,sign-verify-eddsa,digest-turboshake,digest-turboshake-rfc,aes-kw-short-input}.js`，共 10 条）**
   - **现象**：调用 `Ed448`、`X448`、`KMAC128/256`、`Argon2id`、`ML-DSA-*`、`ML-KEM-*`、`AES-OCB` 抛 `DOMException [NotSupportedError]: Unrecognized algorithm name`；调用 `TurboSHAKE128/256`、`KT128/256` 报 `Error: crypto: TurboShakeJob is not supported by this runtime`；`AES-KW` 短输入报 `OperationError`。
   - **盒内最小复现**：
     ```sh
     /usr/bin/node -e "(async()=>{ for (const a of ['Ed448','X448','KMAC128','ML-DSA-44']) { try { await crypto.subtle.generateKey({name:a},true,['sign']); } catch(e){ console.log(a, e.name, e.message); } } try { await crypto.subtle.digest({name:'TurboSHAKE128',outputLength:256}, new Uint8Array(4)); } catch(e){ console.log('TurboSHAKE128', e.name, e.cause?.message); } })()"
     ```
   - **判断**：`node-native.wasmlib` 基于 Mbed TLS 而非 OpenSSL 3.5，本身不含 ML-DSA/ML-KEM/Argon2/TurboSHAKE/Ed448/X448 且未导出 AES-KW/AES-OCB（其中部分算法未来也可在 `data` 道 `src/nodejs/bindings/crypto.ts` 中通过纯 JS 密码库补齐，其余需在 C 原生库侧接入）。
   - **12-01 甲档做了其中的 TurboSHAKE、KT 与 AES-KW（跟下一个版本）**：只在绑定层（`src/nodejs/bindings/crypto.ts`），原生库不动。TurboSHAKE128/256 用 `@noble/hashes`（1.8.0）的 `turboshake128/256`；
     KT128/256 的树形部分按 RFC 9861 自己写（`kangarooTwelve`，约 25 行，两档共用；`@noble/hashes` 的 `k12` 只有 KT128，没有用）；AES-KW 照 RFC 3394 写（`aesKeyWrap`，约 30 行），底下用已有的 AES-ECB。
     输入不是 8 的整倍数、包装的不足两块、解包的不足三块、或解包后的校验值不对，都抛错，WebCrypto 里是 `OperationError`。
     - Node 自带的测试（`crypto`、`webcrypto` 两类 246 条，同一台机器、改前改后各一轮）：`test-webcrypto-aes-kw-short-input.js`、`test-webcrypto-digest-turboshake.js`、
       `test-webcrypto-digest-turboshake-rfc.js`（RFC 9861 第 5 节的全部向量，含 KT128、KT256 的 24 MB 的一条，在 Node 宿主里 12.7 秒）三条由败转过，没有由过转败；webcrypto 一类 36 → 39 过，crypto 一类不变（58 过）。
       仓库的 `nodejs-tls.test.ts` 加了两条：AES-KW（RFC 3394 第 4.1、4.6 的向量、8/16/23/25 字节的解包与 8 字节的包装、改过一位的密文、与原生 Node 互相包装解包）与 TurboSHAKE/KT（RFC 9861 的 9 条向量：空消息、自定义串、域字节、8192 字节以上分成多片的消息），都在没改的树上先败。
     - 体积与启动（实测）：`node.jsexe` 8,275,481 → 8,278,345 字节（＋2,864，＋0.03%）；`crypto` 绑定是按需载入的块（`LAZY_MODULES`），所以其中 2,842 字节在块里，常驻的程序只多 22 字节（`host.ts` 的一行 `subtle`），不用 `require('crypto')` 的 node 进程不会载入那一块。
       `require('crypto')` 的求值时间交替各量：Node 宿主里的盒（各 40 次）中位 9.7 → 10.5 与 10.1 → 10.5 ms（先后次序各一遍）；Chromium（本机，各 6 组每组 10 次）中位 18.0 → 18.2 ms，两者的组间波动在 16–22 ms，看不出差别；
       `node -e 0` 的墙钟 Chromium 里 63.5 → 67 ms（组内 62–74，推断是噪声：常驻的程序只多了那 22 字节与一次属性读取）。没有做成另一个按需载入的块：增量小到没有载入的理由，而且 `@noble/hashes` 的 SHA-3 与 SHAKE 已在这一块里。
       （下面 11-30 一条里记的约 78 ms 与这里的量法不同：这里是同一个盒里启动过 node 以后的 `require('crypto')`，没有再查那个数是怎么量的。）
   - **11-30 查清（做法与工作量；做到哪等项目所有者定，见第 3 条末尾的分档）**：每一项都只缺绑定层（`src/nodejs/bindings/*.ts`），原生库不用动——Node 26 的
     `lib/internal/crypto/util.js` 按绑定里有没有对应的 Job 决定认不认算法名。逐项（“原型”指调查时在仓库的拷贝里写过并跑过 Node 自带的相应测试，没进仓库）：

     | 算法 | Mbed TLS 4.1.1 | 可行的来源 | 试验 | 估的工作量 |
     | --- | --- | --- | --- | --- |
     | Ed448、X448 | 无 EdDSA（X448 的 ECDH 有） | `@noble/curves` 的 `ed448`、`x448`（MIT，仓库已依赖） | 原型过 7 条相关测试；签名 0.85 ms、验证 2.9 ms、ECDH 1.9 ms | 1–1.5 天 |
     | KMAC128/256 | 无 | `@noble/hashes` 的 `sha3-addons`（已依赖） | 原型过 3 条 | 0.5 天 |
     | TurboSHAKE128/256、KT128/256（12-01 已做） | 无 | 同上的 `turboshake`、`k12`；KT256 与 RFC 9861 的树形部分照标准自己写约 25 行 | 原型过 2 条，RFC 向量含 KT128、KT256 | 0.5 天 |
     | Argon2d/i/id | 无 | `@noble/hashes` 的 `argon2`（纯 JS） | 原型过 `derivebits-argon2`；m＝19 MiB、t＝2 约 0.5 s，m＝64 MiB、t＝3 约 2.6 s | 0.5 天 |
     | AES-KW（12-01 已做） | 无（PSA 不导出） | 照 RFC 3394 自己写约 35 行，底下用已有的 AES-ECB | 原型过 RFC 3394 的向量与 2 条测试 | 0.5 天 |
     | AES-OCB | 无 | 照 RFC 7253 自己写约 100 行 | 只做了 WebCrypto 一次性的路，RFC 的 6 条向量过；`createCipheriv` 的流式没做 | 1.5 天 |
     | ML-KEM-512/768/1024、ML-DSA-44/65/87 | 无 | `@noble/post-quantum`（MIT，纯 JS，自述尚未独立审计；新依赖），或 C 库 mlkem-native、mldsa-native 编进原生库 | 没做原型；纯 JS 的速度：ML-KEM-768 生成 1.1 ms，ML-DSA-65 签名 11 ms | 2–3 天（三种编码、JWK、十几条 `pqc-*` 测试最费事）；走 C 库另加 1–2 天 |

     体积与启动（实测）：除 ML-* 外的原型全装上，`node.jsexe` 8,274,240 → 8,296,625 B（gzip 后 ＋8.3 KB），原生库不变；但 `ed448` 那个模块求值要约 70 ms，顶层导入让
     `require('crypto')` 从约 78 变成约 114 ms（Chromium；Firefox 75 → 140、WebKit 75 → 108 ms），所以这些算法要做成按需载入的块（像 `node-amaro.js`），不用的程序零开销。
     Node 自带测试（`crypto`、`webcrypto` 两类 246 条，各一轮）：只带三处小修是 94 过；加原型（不改版本号）107 过，本条的 10 条全部由败转过，另有 `crypto-argon2-unsupported` 1 条由过转败（它断言 Argon2 不可用）。
     一个要定的事：绑定把 `process.versions.openssl` 报成 `0.0.0-h5box`，Node 的测试据此把 KMAC、Argon2、ML-* 的测试整批跳过；报成 3.5 之后那些会跑，同时约 20 条原先跳过的测试因错误文本不是 OpenSSL 3 的而败（合计 102 过）。
     换成或并上 OpenSSL 3.5 也试了能不能编（实测）：3.5.9 用现在的工具链一次编过，裁剪后链接出的 wasm 1,534,796 B（gzip 542,278 B），而现在整个原生库 2.28 MB、其中 Mbed TLS 约 377 KiB；TLS 那一路（与 curl、tlsproxy 共用）不能动，只能并存。
     估（推断）：配方、绑定从 PSA 改 EVP、回归合计 3–4 周，是在绑定层补的 4 倍。
3. **Wasm 内 Mbed TLS 批量非对称密钥生成耗时触发 30s 超时（影响 `test-webcrypto-{export-import-cfrg,export-import-rsa,sign-verify-ecdsa,wrap-unwrap}.js`，共 4 条；另 `test-webcrypto-rsa-exponent-length.js` 偶发接近 30s 上限）**
   - **现象**：批量生成多组 2048–4096 位 RSA 或 ECDSA 密钥的 WebCrypto 测试在 30s 内未完成被判定超时。
   - **盒内最小复现**：
     ```sh
     /usr/bin/node -e "const t=performance.now(); crypto.subtle.generateKey({name:'RSA-OAEP',modulusLength:4096,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['encrypt','decrypt']).then(()=>console.log(Math.round(performance.now()-t),'ms'))"
     ```
   - **判断**：Mbed TLS 大数素性检验在 Wasm 单线程解释/JIT 下算力受限（纯 C/Wasm 计算性能问题，非逻辑死锁）。
   - **11-30 查清**：上面的判断不准，这 4 条也不是一回事。
     - `export-import-rsa`、`export-import-cfrg` 是绑定的 bug，不是慢：密钥句柄导出的 Buffer 是一段视图，webcrypto 取它的 `.buffer`，32 字节的密钥成了 65600 字节、`publicExponent` 成了整个 SPKI；
       断言失败时给这样的缓冲区算差异，把内存吃光（本机被系统杀掉，工作站上表现为超时）。已修（`src/nodejs/bindings/crypto.ts` 三处，集成测试 `nodejs-tls.test.ts` 加了一条）：修后 `export-import-rsa` 0.4 秒通过，`-cfrg` 还要 Ed448。
     - `sign-verify-ecdsa`（24–28 s）、`rsa-exponent-length`（21–28 s）的时间花在测试顺手生成的 RSA-1024/2048 上；ECDSA 的生成、签名、验证只要 1–14 ms。`wrap-unwrap` 是缺算法（第 2 条）。
     - 慢在哪（实测）：不是 Wasm 本身，是 Mbed TLS 4.1.1 找素数的筛。`mbedtls_mpi_gen_prime` 对每个候选数先做一次与 1380 位“小素数之积”的恒定时间 GCD（`mpi_check_small_factors`），过了才做米勒-拉宾；
       RSA-2048 平均要约 700 次这样的 GCD。同一份源码在 x86-64 上用 callgrind 看，77% 的指令在 `gcd_modinv_odd`；按 32 位肢的通用 C（wasm 的条件）数指令，GCD 一族占 60%。
       随机数来源、肢长、编译选项（`-O3`）都不是问题。
     - 数字（RSA-2048 生成一个，毫秒，中位数）：

       | | 原来 | 筛换成试除（补丁约 15 行，只改“要不要做米勒-拉宾”），再把窗口调到 6 | 交给宿主的 WebCrypto 生成 |
       | --- | --- | --- | --- |
       | Node 宿主里的盒（96 个） | 1350 | 584 | — |
       | Chromium 里的盒（24 个） | 1153 | 311 | 49 |
       | Firefox 里的盒 | 1201 | 389 | 35 |
       | WebKit 里的盒 | 940 | 611 | 75 |

       同一台机器上原生 Node 22（OpenSSL）中位 50 ms；RSA-4096 在盒里原来中位 13.5 秒、改后 7.4 秒。只换筛、不调窗口时均值 1585 → 734 ms（2.2 倍），窗口调到 6 只再多 6%；之后 93% 的指令在蒙哥马利乘的内循环里，不改大数核心就没有更多。
       交给宿主生成的做法：异步的生成（`generateKeyPair`、WebCrypto）调页面的 `crypto.subtle.generateKey`，导出 JWK 取各个数；同步的、指数不是 3 或 65537 的、小于 1024 位的仍走 Mbed TLS；页面不是安全上下文时没有 `crypto.subtle`，退回慢的路。
       改完之后那几条（Node 宿主，墙钟）：`sign-verify-ecdsa` 28.2 → 3.7（换筛加窗口）→ 1.2 秒（宿主生成），`rsa-exponent-length` 26.6 → 9.9 → 0.6 秒。
     - **12-01 甲档做了（跟下一个版本；项目所有者 12-01 定）**：
     - **找素数的筛**：`tools/toolchain/patches/mbedtls-small-factors-trial-division.patch`（约 15 行）与 `tls-config.h` 里的 `MBEDTLS_MPI_WINDOW_SIZE 6` 进了配方（`build-node-native.sh` 打补丁，见 [../toolchain.md](../toolchain.md)“Node.js 运行时的原生库”），
       工作站上用上一次编这个库的镜像重编，候选包 `w10/apps-sc2a-crypto.tgz`（[../third-party-programs.md](../third-party-programs.md)）。补丁只把“与 167 个奇素数之积做恒定时间 GCD”换成逐个素数试除，米勒-拉宾照旧判定；
       那个常数核对过就是 3 到 997 的 167 个奇素数之积，所以新旧两个筛接受和拒绝的候选数相同，差别只在用时。
       证据：同一镜像去掉补丁与窗口的配置重编，产物与随 `apps-sc2a` 的 `node-native.wasmlib` 逐字节相同，带补丁的编两次逐字节相同；盒里用 Mbed TLS 生成的 95 个密钥（512 位 40 个、1024 位 40 个、2048 位 12 个、3072 位 3 个）
       逐个交给原生 Node（OpenSSL）：两个素数都过 `checkPrime`（64 轮），积等于模数，位数对，签名、验签、加解密都通。（Mbed TLS 自带的 `mpi_self_test` 不覆盖找素数，没有用它。）
     - **取舍**：试除的用时随候选数变（碰到第一个整除的素数就停），原来的 GCD 不随候选数变，所以生成密钥时对同一台机器上的旁观者，计时侧信道比原来弱。盒里的程序本来就与页面同在一个进程里，
       项目的取舍是性能优先于盒内加固（[../handover.md](../handover.md) 第 4 节）。补丁文件头写了同样的话。
     - **RSA 的异步生成交给宿主的 WebCrypto**（`src/nodejs/bindings/asym.ts` 的 `generateRsaHost`、`crypto.ts` 的 `RsaKeyPairGenJob`、`host.ts` 的 `subtle`）：`crypto.generateKeyPair` 与 `crypto.subtle.generateKey` 的 RSA（含 RSA-PSS、RSA-OAEP）
       调页面的 `crypto.subtle.generateKey`，导出 JWK 取各个数，交给盒里的密钥对象；之后的签名、验签、加解密与各种格式的导出（PKCS#1、PKCS#8、SPKI、JWK）都由盒里的代码做，与 Mbed TLS 生成的密钥没有区别（集成测试对着原生 Node 逐项核）。
       **仍走 Mbed TLS 的**（行为与报错不变）：`generateKeyPairSync`；公开指数不是 3 或 65537 的；小于 1024 位或大于 4096 位的；宿主没有 `crypto.subtle` 的（页面不是安全上下文、精简的 box、老的宿主）。
       宿主拒绝、抛错，或返回的不是要的那把（位数、指数不对，p×q 不等于 n）时，退回 Mbed TLS，不把宿主的错误交给程序。
       **安全边界**：私钥由盒外（宿主页面的 WebCrypto）生成，各个数只在这个进程里经 JWK 过手，不进日志、不进缓存、不跨进程；项目所有者已同意这个取舍（盒本来就在页面里，没有新的暴露面）。`docs/status.md` 的 Node 一段也写了。
     - **数字**（RSA-2048 生成一个，毫秒，中位数；“原来”“筛＋窗口 6”都是盒里 Mbed TLS 的路，“宿主”是 `generateKeyPair`；每格改前改后轮流各量）：

       | | 原来 | 筛换成试除、窗口 6 | 交给宿主的 WebCrypto |
       | --- | --- | --- | --- |
       | Node 宿主里的盒（本机，每格 24＋24 个） | 1846（异步）、1671（同步） | 666（异步）、495（同步）；只换筛、窗口 3：788、694 | 32 |
       | Chromium（本机，12、12、24 个） | 1680 | 482 | 53 |
       | Chromium 153（工作站，各 9 个） | 1368 | 498 | 46、39 |
       | Firefox 155（工作站，各 9 个） | 882 | 398 | 24、40 |
       | WebKit 26.6（工作站，各 9 个） | 658 | 511 | 62、76 |

       宿主一列的两个数是旧包、新包那两轮各自的中位数（同一条路，差是波动）。盒里 Mbed TLS 的单个用时散得很开（Chromium 工作站的原来一列 353–4117 ms），所以只比中位数、也别指望每一个都快；
       WebKit 里 Mbed TLS 本来就最快，换筛只快 22%（原因没查）。原生 Node 22（OpenSSL）同机中位约 50 ms。
     - **Node 自带测试**（`crypto`、`webcrypto`，同上一轮对一轮，Node 宿主，jobs 2，单位秒；改后走宿主）：`sign-verify-ecdsa` 26.8 → 1.1，`rsa-exponent-length` 15.6 → 0.46，`sign-verify` 26.8 → 0.15，`wrap-unwrap` 16.3 → 0.63，
       `deduplicate-usages` 9.8 → 0.28，`sign-verify-hmac` 8.5 → 0.17，`keygen` 8.1 → 0.18；改后没有超过 8 秒的（除了上面 24 MB 的 KT 一条）。没有由过转败的。仍败的（`wrap-unwrap`、`keygen`、`export-import-cfrg` 等）败在缺算法（Ed448、X448、KMAC、Argon2、ML-*、AES-OCB），属于乙。
     - 仓库自己的：`tests/unit/nodejs-tls.test.ts` 4 条（宿主一路在什么条件下要、只向宿主要一把并且不碰原生库、e＝3、宿主拒绝或给了别的钥匙就给 null）；`nodejs-tls.test.ts` 一条（异步、WebCrypto、同步、e＝5、512 位六种生成，对着原生 Node 验各种格式、签名、加解密与两个素数）；
       浏览器步骤 `55-nodejs-tls.mjs` 一步（Chromium、Firefox、WebKit 都过）：`generateKeyPair` 三个与 `generateKeyPairSync` 三个各量一遍，断言走宿主的那一路的中位数比走 Mbed TLS 的小（不写死毫秒数；盒里看不到宿主的 `crypto.subtle` 有没有被调，
       “不碰原生库”由上面的单元测试保证），并核对每把密钥在原生 Node 里能用、AES-KW 的 RFC 向量与 KT128 的空消息向量。
     - **没做、留着的**：RSA-PSS 的参数（`hash`、`mgf1`、`saltLength`）仍由盒里加到密钥上，与以前一样；超过 4096 位的密钥原生库用不了（实测：交给宿主的话 5120、8192、16384 位都生成得出来、也导得出 PKCS#8，但一签名就报 `operation not supported`；4096 位正常），所以宿主那一路限在 1024–4096 位，更大的照旧由原生库在生成时就拒绝，同步、异步报的错相同（`nodejs-tls.test.ts` 有一条）。
   - **分档（项目所有者 12-01 定做甲；乙、丙不做）**：
       甲——三处小修（已进）、筛的补丁进配方、RSA 的异步生成交给宿主的 WebCrypto、AES-KW 与 TurboSHAKE/KT 落地：估 4–6 天；超时全消，RSA 生成在浏览器里到几十毫秒。
       乙——甲之上把 Ed448/X448、KMAC、Argon2、AES-OCB（含流式）、ML-KEM、ML-DSA 都做成按需载入的 JS 块，定版本号怎么报并补错误文本：再估 8–10 天；第 2 条的 10 条全过，另约 15 条 `pqc-*`；原生库不变，`node.jsexe` 常驻约 ＋8 KB、块约 25 KB（gzip）。
       丙——乙之上 ML-* 改走 C 库，或并入裁剪过的 OpenSSL 3.5：再 2–5 周；原生的速度与有第三方验证的实现，原生库 ＋1.5 MB（OpenSSL）或估 ＋60–150 KB（只 ML-* 的 C 库，推断）。
       要一并定的两处：私钥由宿主页面的 `crypto.subtle` 生成再交给盒（盒本来就在页面里，没有新的暴露面，但属于安全边界上的取舍）；`process.versions.openssl` 报什么。
4. **OpenSSL CA 选项测试（影响 `parallel/test-openssl-ca-options.js`，1 条）**
   - **现象**：断言 OpenSSL CA/CLI 行为失败。
   - **盒内最小复现**：`/usr/bin/node --use-openssl-ca -e "console.log(process.versions.openssl)"`（底层为 Mbed TLS 而非 OpenSSL）。
   - **判断**：`node-native.wasmlib` 使用 Mbed TLS，无 OpenSSL 原生 CA 存储。

## 剩余失败清单（逐条，共 665 条）

| 测试 | 原因 | 分类 |
| --- | --- | --- |
| `parallel/test-abort-controller-any-timeout.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-abortcontroller-internal.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-abortcontroller.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-aborted-util.js` | timeout | 运行时缺口 |
| `parallel/test-abortsignal-any-source-gc.mjs` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-abortsignal-drop-settled-signals.mjs` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-accessor-properties.js` | AssertionError [ERR_ASSERTION]: Missing expected exception (TypeError). | 运行时缺口 |
| `parallel/test-assert-partial-deep-equal.js` | AssertionError [ERR_ASSERTION]: Missing expected exception (Error). | 运行时缺口 |
| `parallel/test-assert-typedarray-deepequal.js` | AssertionError [ERR_ASSERTION]: Missing expected exception (AssertionError). | 运行时缺口 |
| `parallel/test-assert.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-async-hooks-async-await.js` | TypeError: Cannot read properties of undefined (reading '1') | 运行时缺口 |
| `parallel/test-async-hooks-correctly-switch-promise-hook.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-async-hooks-destroy-on-gc.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-async-hooks-disable-during-promise.js` | exit 1 | 运行时缺口 |
| `parallel/test-async-hooks-disable-gc-tracking.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-async-hooks-enable-before-promise-resolve.js` | exit 1 | 运行时缺口 |
| `parallel/test-async-hooks-enable-disable-enable.js` | AssertionError [ERR_ASSERTION]: Expected "actual" to be strictly unequal to: 1 | 运行时缺口 |
| `parallel/test-async-hooks-enable-during-promise.js` | exit 1 | 运行时缺口 |
| `parallel/test-async-hooks-execution-async-resource-await.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-async-hooks-fatal-error.js` | AssertionError [ERR_ASSERTION]: promiseResolve | 运行时缺口 |
| `parallel/test-async-hooks-http-agent-destroy.js` | AssertionError [ERR_ASSERTION]: -1 > 0 | 运行时缺口 |
| `parallel/test-async-hooks-http-agent.js` | AssertionError [ERR_ASSERTION]: -1 > 0 | 运行时缺口 |
| `parallel/test-async-hooks-http-parser-destroy.js` | timeout | 运行时缺口 |
| `parallel/test-async-hooks-prevent-double-destroy.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-async-hooks-promise-enable-disable.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-async-hooks-promise-triggerid.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-async-hooks-promise.js` | TypeError: Cannot read properties of undefined (reading 'triggerId') | 运行时缺口 |
| `parallel/test-async-hooks-vm-gc.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-async-local-storage-http-parser-leak.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-async-local-storage-run-scope.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-async-local-storage-weak-asyncwrap-leak.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-async-wrap-pop-id-during-load.js` | AssertionError [ERR_ASSERTION] | 运行时缺口 |
| `parallel/test-async-wrap-promise-after-enabled.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-async-wrap-uncaughtexception.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-bash-completion.js` | AssertionError [ERR_ASSERTION]: Expect | 运行时缺口 |
| `parallel/test-bench-cli.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-bench-run-file.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-benchmark-cli.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-benchmark-compare.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-blocklist-fast-api.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-bootstrap-modules.js` | 断言 Node C++ 预执行前已加载内建模块固定白名单（h5box 启动链与原生 C++ 不同） | 测试不适用 |
| `parallel/test-cli-node-cli-manpage-env-vars.mjs` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-cli-node-cli-manpage-options.mjs` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-cli-node-options-docs.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-cli-node-options.js` | AssertionError [ERR_ASSERTION]: worker: for "--stack-trace-limit=100", failed to find /(\s*at f \(\[(eval\|worker eval)\ | 运行时缺口 |
| `parallel/test-cli-node-print-help-style.js` | AssertionError [ERR_ASSERTION]: bold for headers should be present | 运行时缺口 |
| `parallel/test-cli-node-print-help.js` | 检查 --openssl-config 等 OpenSSL 专属帮助输出 | 不支持且不打算 |
| `parallel/test-cli-options-as-flags.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-cli-permission-deny-fs.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-cli-permission-multiple-allow.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-cli-syntax-piped-bad.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /^SyntaxError: Unexpected identifier\b/m. | 运行时缺口 |
| `parallel/test-code-cache.js` | 依赖 V8 编译缓存或实验性内部基准模块（Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:bench） | 不支持且不打算 |
| `parallel/test-common-gc.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-common-wpt-allowed-rejections.js` | 测试 Node WPT 运行框架（盒内未挂载 test/wpt 与完整 WPT 套件） | 测试不适用 |
| `parallel/test-common-wpt-any.js` | 测试 Node WPT 运行框架（盒内未挂载 test/wpt 与完整 WPT 套件） | 测试不适用 |
| `parallel/test-common-wpt-backends.js` | 测试 Node WPT 运行框架（盒内未挂载 test/wpt 与完整 WPT 套件） | 测试不适用 |
| `parallel/test-common-wpt-inspect.js` | 测试 Node WPT 运行框架（盒内未挂载 test/wpt 与完整 WPT 套件） | 测试不适用 |
| `parallel/test-common-wpt-runner.js` | 测试 Node WPT 运行框架（盒内未挂载 test/wpt 与完整 WPT 套件） | 测试不适用 |
| `parallel/test-common-wpt-script-modifier.js` | 测试 Node WPT 运行框架（盒内未挂载 test/wpt 与完整 WPT 套件） | 测试不适用 |
| `parallel/test-common-wpt-webworker-error.js` | 测试 Node WPT 运行框架（盒内未挂载 test/wpt 与完整 WPT 套件） | 测试不适用 |
| `parallel/test-compile-cache-api-env.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-error.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-flush.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-options-portable-env.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-permission.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-portable.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-readonly.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-success.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-api-tmpdir.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-bad-syntax.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-disable.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-dynamic-import.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-esm.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-existing-directory.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-permission-allowed.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-permission-disallowed.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-portable-esm.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-portable.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-success.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-typescript-commonjs.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-typescript-esm.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-typescript-strip-sourcemaps.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-compile-cache-updated-file.js` | 不支持 V8 字节码编译缓存（--experimental-compile-cache） | 不支持且不打算 |
| `parallel/test-config-file.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Cannot read configuration from i-do-not- | 运行时缺口 |
| `parallel/test-console-methods.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-console-table.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-cppheap-stats.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-cwd-enoent-improved-message.js` | 删除当前工作目录后 getcwd/子进程未对齐 Linux ENOENT 行为 | 内核缺口 |
| `parallel/test-debug-v8-fast-api.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-debugger-address.mjs` | 不支持内置 V8 debugger/inspector 协议（timeout） | 不支持且不打算 |
| `parallel/test-debugger-auto-resume.mjs` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-backtrace.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-break.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-breakpoint-exists.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-clear-breakpoints.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-exceptions.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-exec-scope.mjs` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-exec.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-extract-function-name.mjs` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-heap-profiler.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-help.mjs` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-inspect-help-forwarding.mjs` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-inspect-help.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-list.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-low-level.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-no-inspect-brk.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-object-type-remote-object.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-pid.js` | 不支持内置 V8 debugger/inspector 协议（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-debugger-preserve-breaks.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-probe-activation.js` | 不支持内置 V8 debugger/inspector 协议（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-debugger-probe-bound-never-hit.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-child-inspect-port-zero.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-cond-invalid.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-cond-max-hit.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-cond-shared.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-cond-throws.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-cond.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-explicit-column.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-expression-throws.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-failure-hang-during-evaluate.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-failure-process-exit.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-failure-resume.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-global-option-order.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-json-preview.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-json-special-values.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-json.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-late-resolution.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-launch.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-max-hit-invalid.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-max-hit-miss.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-max-hit-partial.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-max-hit-shared.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-max-hit-text.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-max-hit.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-miss.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-missing-expr.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-multi-location.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-narrow-suffix.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-no-column-indent.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-requires-separator.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-script-throws.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-startup-disconnect.js` | 不支持内置 V8 debugger/inspector 协议（Error [ERR_DEBUGGER_STARTUP_ERROR]: Target exited before the inspector was ready (code 0)） | 不支持且不打算 |
| `parallel/test-debugger-probe-target-syntax-error.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-text-special-values.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-text.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-timeout.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-probe-typescript.js` | 不支持内置 V8 debugger/inspector 协议（Error: Cannot find module '/node/test/fixtures/debugger/inspect'） | 不支持且不打算 |
| `parallel/test-debugger-profile-command.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-profile.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-random-port-with-inspect-port.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-random-port.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-restart-message.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for / ok\n/; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-run-after-quit-restart.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-sb-before-load.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-scripts.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-set-context-line-number.mjs` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-unavailable-port.js` | 不支持内置 V8 debugger/inspector 协议（AssertionError [ERR_ASSERTION]: Tells the user that the port wasn't available） | 不支持且不打算 |
| `parallel/test-debugger-use-strict.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-watch-validation.js` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-watchers.mjs` | 不支持内置 V8 debugger/inspector 协议（Error: Child exited, code 1 while waiting for /break (?:on start )?in/i; found: undefined） | 不支持且不打算 |
| `parallel/test-debugger-websocket-secret-mismatch.js` | 不支持内置 V8 debugger/inspector 协议（AssertionError [ERR_ASSERTION]: The input did not match the regular expression /\bWebSocke） | 不支持且不打算 |
| `parallel/test-diagnostics-channel-bounded-channel-scope-error.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-diagnostics-channel-bounded-channel-scope-nested.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-diagnostics-channel-bounded-channel-scope-transform-error.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-diagnostics-channel-bounded-channel-scope.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-diagnostics-channel-gc-maintains-subcriptions.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-diagnostics-channel-gc-race-condition.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-diagnostics-channel-memory-leak.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-diagnostics-channel-run-stores-scope-transform-error.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-diagnostics-channel-run-stores-scope.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-diagnostics-channel-web-locks.js` | timeout | 运行时缺口 |
| `parallel/test-dlopen-binary.js` | 测试加载宿主 ELF/Mach-O 机器码原生插件（盒内仅支持 Wasm 插件） | 不支持且不打算 |
| `parallel/test-domain-abort-on-uncaught.js` | Error: boom! | 运行时缺口 |
| `parallel/test-domain-async-id-map-leak.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-domain-dep0097.js` | 测试 domain 与 V8 inspector 的交互 | 不支持且不打算 |
| `parallel/test-domain-implicit-binding.js` | Error: foobar | 运行时缺口 |
| `parallel/test-domain-implicit-fs.js` | AssertionError [ERR_ASSERTION]: ifError got unwanted exception: ENOENT: no such file or directory, open 'this file does  | 运行时缺口 |
| `parallel/test-domain-promise.js` | Error: foo | 运行时缺口 |
| `parallel/test-domain-vm-promise-isolation.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-domain-with-abort-on-uncaught-exception.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-domexception-subclass.js` | 宿主 Node 22（V8 12.4）不支持 ES2025 Error.isError | 测试宿主 |
| `parallel/test-dotenv-node-options.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-double-tls-client.js` | （跨道 net/tls）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-double-tls-server.js` | （跨道 net/tls）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-err-name-deprecation.js` | (node:5) [DEP0111] DeprecationWarning: process.binding() is deprecated. Please use public APIs instead. | 运行时缺口 |
| `parallel/test-error-reporting.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /throw {\r?\n\^\r?\n{ toString: \[Functio | 运行时缺口 |
| `parallel/test-eventtarget-memoryleakwarning.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-eventtarget.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-experimental-shared-value-conveyor.js` | 宿主 Node 22（V8 12.4）不支持 --harmony-struct SharedArray | 测试宿主 |
| `parallel/test-external-memory-reasonable-size.js` | 依赖 V8 底层启动参数（大页、外部内存上限、hash seed、tick processor 或 debugPort） | 不支持且不打算 |
| `parallel/test-fastutf8stream-destroy.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-fastutf8stream-flush-mocks.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-fastutf8stream-flush-sync.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-fastutf8stream-flush.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: ifError got unwanted exception: Expected values to be stri | 运行时缺口 |
| `parallel/test-fastutf8stream-fsync.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-fastutf8stream-mode.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: ifError got unwanted exception: Expected values to be stri | 运行时缺口 |
| `parallel/test-fastutf8stream-periodicflush.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: ifError got unwanted exception: Expected values to be stri | 运行时缺口 |
| `parallel/test-fastutf8stream-retry.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：AssertionError [ERR_ASSERTION]: ifError got unwanted exception: Expected values to be stri | 运行时缺口 |
| `parallel/test-fastutf8stream-sync.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：Error: EIO: i/o error, write | 运行时缺口 |
| `parallel/test-fastutf8stream-write.js` | （跨道 fs）fs.FastUtf8Stream 绑定行为差异：Error: EIO: i/o error, write | 运行时缺口 |
| `parallel/test-ffi-missing-build.js` | 不支持实验性 node:ffi 本机动态库调用 | 不支持且不打算 |
| `parallel/test-filehandle-autoclose.mjs` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-finalization-registry-shutdown.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-gc-http-client-connaborted.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-gc-net-timeout.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-gc-tls-external-memory.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-global.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-h2leak-destroy-session-on-socket-ended.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-hash-seed.mjs` | 依赖 V8 底层启动参数（大页、外部内存上限、hash seed、tick processor 或 debugPort） | 不支持且不打算 |
| `parallel/test-heap-embedder-graph.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-basic.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-dir-absolute.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-dir-name.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-dir-relative.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-exec-argv.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-exit.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-interval.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-invalid-args.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-loop-drained.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-name.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heap-prof-sigint.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heapdump-async-hooks-init-promise.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heapdump-fs-mkdir-recursive.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heapsnapshot-near-heap-limit-by-api-in-worker.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-heapsnapshot-near-heap-limit-worker.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-icu-minimum-version.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-inspect-address-in-use.js` | 不支持 V8 inspector 协议与调试会话（Error: - stderr did not match expectation, checker throws:） | 不支持且不打算 |
| `parallel/test-inspect-publish-uid.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-inspector-already-activated-cli.js` | 不支持 V8 inspector 协议与调试会话（TypeError: Cannot read properties of undefined (reading 'startsWith')） | 不支持且不打算 |
| `parallel/test-inspector-async-context-brk.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-async-hook-after-done.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-inspector-bindings.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-inspector-break-e.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-break-when-eval.js` | 不支持 V8 inspector 协议与调试会话（timeout） | 不支持且不打算 |
| `parallel/test-inspector-close-terminate-connections.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-close-worker.js` | 不支持 V8 inspector 协议与调试会话（Error: Node.js's inspector is not available in a box: programs run on the browser's JavaSc） | 不支持且不打算 |
| `parallel/test-inspector-connect-main-thread.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-console-top-frame.js` | 不支持 V8 inspector 协议与调试会话（TypeError: Cannot read properties of undefined (reading 'url')） | 不支持且不打算 |
| `parallel/test-inspector-console.js` | 不支持 V8 inspector 协议与调试会话（[err] TypeError: require(...).console.log is not a function） | 不支持且不打算 |
| `parallel/test-inspector-contexts.js` | 不支持 V8 inspector 协议与调试会话（(node:83) [ERR_ASSERTION] AssertionError [ERR_ASSERTION]: ifError got unwanted exception: ） | 不支持且不打算 |
| `parallel/test-inspector-debug-async-hook.js` | 不支持 V8 inspector 协议与调试会话（timeout） | 不支持且不打算 |
| `parallel/test-inspector-debug-brk-flag.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-debug-end.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-dom-storage-malformed.js` | 不支持 V8 inspector 协议与调试会话（timeout） | 不支持且不打算 |
| `parallel/test-inspector-dom-storage.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-emit-protocol-event-errors.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-emit-protocol-event.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-enabled.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: inspector.isEnabled() should be true when run with --inspe） | 不支持且不打算 |
| `parallel/test-inspector-esm.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-exception.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-exit-worker-in-wait-for-connection.js` | 不支持 V8 inspector 协议与调试会话（Error: Node.js's inspector is not available in a box: programs run on the browser's JavaSc） | 不支持且不打算 |
| `parallel/test-inspector-exit-worker-in-wait-for-connection2.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-has-idle.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-heap-allocation-tracker.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]） | 不支持且不打算 |
| `parallel/test-inspector-host-warning.js` | 不支持 V8 inspector 协议与调试会话（Error: Node.js's inspector is not available in a box: programs run on the browser's JavaSc） | 不支持且不打算 |
| `parallel/test-inspector-inspect-brk-node.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-invalid-args.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: /usr/bin/node: bad option: --debug-brk） | 不支持且不打算 |
| `parallel/test-inspector-invalid-protocol.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-ip-detection.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-multisession-js.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-multisession-ws.js` | 不支持 V8 inspector 协议与调试会话（timeout） | 不支持且不打算 |
| `parallel/test-inspector-network-arbitrary-data.js` | 不支持 V8 inspector 协议与调试会话（Debugger: a box has no inspector to listen on; debug with the browser's developer tools, w） | 不支持且不打算 |
| `parallel/test-inspector-network-content-type.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-network-data-received.js` | 不支持 V8 inspector 协议与调试会话（Debugger: a box has no inspector to listen on; debug with the browser's developer tools, w） | 不支持且不打算 |
| `parallel/test-inspector-network-data-sent.js` | 不支持 V8 inspector 协议与调试会话（Debugger: a box has no inspector to listen on; debug with the browser's developer tools, w） | 不支持且不打算 |
| `parallel/test-inspector-network-fetch.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-network-http.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-network-http2.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-network-websocket.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-not-blocked-on-idle.js` | 不支持 V8 inspector 协议与调试会话（timeout） | 不支持且不打算 |
| `parallel/test-inspector-open-coverage.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-inspector-open.js` | 不支持 V8 inspector 协议与调试会话（Error: Node.js's inspector is not available in a box: programs run on the browser's JavaSc） | 不支持且不打算 |
| `parallel/test-inspector-overwrite-config.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: log statement did not reach the inspector） | 不支持且不打算 |
| `parallel/test-inspector-port-zero.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Debugger l） | 不支持且不打算 |
| `parallel/test-inspector-promises.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-reported-host.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-resource-name-to-url.js` | 不支持 V8 inspector 协议与调试会话（Error [ERR_INSPECTOR_COMMAND]: Inspector error -32000: Node.js's inspector is not availabl） | 不支持且不打算 |
| `parallel/test-inspector-runtime-evaluate-with-timeout.js` | 不支持 V8 inspector 协议与调试会话（AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:） | 不支持且不打算 |
| `parallel/test-inspector-scriptparsed-context.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-stop-profile-after-done.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-stress-http.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-strip-types.js` | 不支持 V8 inspector 协议与调试会话（timeout） | 不支持且不打算 |
| `parallel/test-inspector-tracing-domain.js` | 不支持 V8 inspector 协议与调试会话（Error: {"code":"ERR_INSPECTOR_COMMAND"}） | 不支持且不打算 |
| `parallel/test-inspector-wait-for-connection.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-wait.mjs` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-waiting-for-disconnect.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector-worker-target.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-inspector.js` | 不支持 V8 inspector 协议与调试会话（exit 1） | 不支持且不打算 |
| `parallel/test-internal-module-wrap.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-internal-util-construct-sab.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-internal-util-helpers.js` | AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value: | 运行时缺口 |
| `parallel/test-internal-util-weakreference.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-internal-webidl-buffer-source.js` | 宿主 Node 22（V8 12.4）不支持 WebAssembly.Memory.prototype.toResizableBuffer | 测试宿主 |
| `parallel/test-js-stream-call-properties.js` | 依赖内部 C++ JSStream 包装（本运行时不支持 JSStream） | 不支持且不打算 |
| `parallel/test-listen-fd-cluster.js` | （跨道 net/tls）timeout | 运行时缺口 |
| `parallel/test-memory-usage-emfile.js` | EMFILE 条件下 /proc/self/statm 读取与 process.memoryUsage() 行为差异 | 内核缺口 |
| `parallel/test-memory-usage.js` | AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value: | 运行时缺口 |
| `parallel/test-module-loading-error.js` | AssertionError [ERR_ASSERTION]: The validation function is expected to return "true". Received false | 运行时缺口 |
| `parallel/test-module-loading-globalpaths.js` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-module-print-timing.mjs` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-node-output-console.mjs` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-node-output-errors.mjs` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-node-output-eval.mjs` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-node-output-sourcemaps.mjs` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-node-output-vm.mjs` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-node-run.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Can't find package\.json[\s\S]*/. Input: | 运行时缺口 |
| `parallel/test-npm-install.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-npm-version.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-openssl-ca-options.js` | 盒内底层为 Mbed TLS 而非 OpenSSL，不支持 OpenSSL CA 选项与证书行为 | C 侧 |
| `parallel/test-options-binding.js` | AssertionError [ERR_ASSERTION]: `getOptionValue` must not call user-mutable method at /node/test/parallel/test-options-b | 运行时缺口 |
| `parallel/test-os-fast.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-parse-test-envs.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-parse-test-only-envs.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-analysis.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-perf-hooks-histogram-diff.js` | TypeError: this[kHandle].snapshot is not a function | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-external-memory.js` | TypeError: this[kHandle].snapshot is not a function | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-fast-calls.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-perf-hooks-histogram-import.js` | TypeError: _Histogram.import is not a function | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-qrde-oracle.js` | RangeError: Invalid array length | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-qrde-worker.js` | TypeError [Error]: this[kHandle]?.qrde is not a function | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-qrde.js` | TypeError: this[kHandle]?.qrde is not a function | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-record-zero.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-snapshot.js` | AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value: | 运行时缺口 |
| `parallel/test-perf-hooks-histogram-stats.js` | TypeError: Cannot convert undefined or null to object | 运行时缺口 |
| `parallel/test-perf-hooks-histogram.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-perf-hooks-monitor-event-loop-delay-fast-calls.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-perf-hooks-monitor-event-loop-delay-options.js` | TypeError: this[kHandle]?.export is not a function | 运行时缺口 |
| `parallel/test-perf-hooks-sliding-window-histogram-fast-calls.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-perf-hooks-sliding-window-histogram.js` | TypeError: _SlidingWindowHistogram is not a constructor | 运行时缺口 |
| `parallel/test-perf-hooks-worker-timeorigin.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-performance-gc-minor-ms.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-performance-gc.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-permission-allow-child-process-cli.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-allow-inspector.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-audit-addons-does-not-deny.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-audit-child-process-inherit-flags.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-audit-fs-does-not-deny.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-audit-fs-lstat-symlink-does-not-deny.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-audit-fs-realpath.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-audit-net-does-not-deny.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-child-process-cli.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-child-process-inherit-flags-substring.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-child-process-inherit-flags.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-config-file.mjs` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-diagnostics-channel.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-child-process.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-diagnostics-channel.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-errors.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-fs-all.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-fs-granted-path.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-fs-read.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-fs-scope.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-fs-specific-path.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-fs-write.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-net.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-drop-worker.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-read-entrypoint.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-read.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-repeat-path.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-require.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-symlink-relative.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-symlink-target-write.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-symlink.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-traversal-path.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-wildcard.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-write-report.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-write-v8.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-fs-write.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-has-fast-api.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-has-reference-types.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-has.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-inspector-brk.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-inspector.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-linked-binding-drop.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-linked-binding.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-cluster.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-dns.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-fetch.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-http.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-https.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-socket-fd.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-tcp.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-udp-handle.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-udp.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-net-uds.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-no-addons.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-sqlite-load-extension.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-warning-flags.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-wasi.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-permission-worker-threads-cli.js` | 不支持 --permission 权限模型（permission 绑定为常通桩） | 不支持且不打算 |
| `parallel/test-pipe-stream.js` | Unix 域套接字相对路径绑定报 EADDRINUSE（跨道 net/内核 AF_UNIX） | 内核缺口 |
| `parallel/test-primordials-promise.js` | 宿主 V8/运行时极端 Promise 原型递归触发崩溃（signal 11） | 测试宿主 |
| `parallel/test-primordials-regexp.js` | AssertionError [ERR_ASSERTION]: get %RegExp.prototype%.exec at /node/test/parallel/test-primordials-regexp.js:49 | 运行时缺口 |
| `parallel/test-promise-hook-create-hook.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-promise-hook-exceptions.js` | exit 1 | 运行时缺口 |
| `parallel/test-promise-hook-on-after.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-promise-hook-on-before.js` | /node/test/parallel/test-promise-hook-on-before.js:21 | 运行时缺口 |
| `parallel/test-promise-hook-on-init.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-promise-hook-on-resolve.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-promise-reject-callback-exception.js` | AssertionError [ERR_ASSERTION]: stderr: <> | 运行时缺口 |
| `parallel/test-promise-unhandled-flag.js` | TypeError [ERR_INVALID_ARG_TYPE]: The "message" argument must be one of type string or function. Received an instance of | 运行时缺口 |
| `parallel/test-promises-unhandled-rejections.js` | Error: unhandledRejection not supposed to be triggered | 运行时缺口 |
| `parallel/test-quotaexceedederror.js` | 宿主 Node 22（V8 12.4）不支持 ES2025 Error.isError | 测试宿主 |
| `parallel/test-release-changelog.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-release-npm.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-repl-autocomplete.js` | TypeError: w is not iterable | 运行时缺口 |
| `parallel/test-repl-completion-on-getters-disabled.js` | AssertionError [ERR_ASSERTION]: completion 'plainObj.foo' not found | 运行时缺口 |
| `parallel/test-repl-context.js` | AssertionError [ERR_ASSERTION]: Expected "actual" not to be reference-equal to "expected": | 运行时缺口 |
| `parallel/test-repl-custom-eval-previews.js` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-repl-history-navigation.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-repl-import-referrer.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-inspector.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-mode.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /ReferenceError: x is not defined/. Input | 运行时缺口 |
| `parallel/test-repl-pretty-custom-stack.js` | [AssertionError [ERR_ASSERTION] [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-repl-pretty-stack-custom-writer.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-repl-pretty-stack.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-repl-preview-newlines.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-repl-preview.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-require-context.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-reverse-search.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-save-load.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-sigint-nested-eval.js` | 依赖 V8 C++ TerminateExecution 看门狗中断同步 JS 执行 | 不支持且不打算 |
| `parallel/test-repl-sigint.js` | 依赖 V8 C++ TerminateExecution 看门狗中断同步 JS 执行 | 不支持且不打算 |
| `parallel/test-repl-strict-mode-previews.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /\/\/ ReferenceError: xyz is not defined/ | 运行时缺口 |
| `parallel/test-repl-tab-complete-computed-props.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-tab-complete-crash.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-tab-complete-nosideeffects.js` | AssertionError [ERR_ASSERTION]: Unexpected global(s) found: counter | 运行时缺口 |
| `parallel/test-repl-tab-complete.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-top-level-await.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-uncaught-exception-standalone.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-uncaught-exception.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-repl-underscore.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-repl-use-global.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-repl.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-require-delete-array-iterator.js` | TypeError: l is not a function or its return value is not iterable | 运行时缺口 |
| `parallel/test-runner-cli.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression / {8}TestContext\.<anonymous> .*/. Input: | 运行时缺口 |
| `parallel/test-runner-coverage-default-exclusion.mjs` | 依赖 V8 代码覆盖率引擎（startCoverage/takeCoverage 未实现） | 不支持且不打算 |
| `parallel/test-runner-coverage-isolation-none-api.mjs` | 依赖 V8 代码覆盖率引擎（startCoverage/takeCoverage 未实现） | 不支持且不打算 |
| `parallel/test-runner-coverage-source-map.js` | 依赖 V8 代码覆盖率引擎（startCoverage/takeCoverage 未实现） | 不支持且不打算 |
| `parallel/test-runner-coverage-thresholds.js` | 依赖 V8 代码覆盖率引擎（startCoverage/takeCoverage 未实现） | 不支持且不打算 |
| `parallel/test-runner-coverage.js` | 依赖 V8 代码覆盖率引擎（startCoverage/takeCoverage 未实现） | 不支持且不打算 |
| `parallel/test-runner-enqueue-file-syntax-error.js` | timeout | 运行时缺口 |
| `parallel/test-runner-extraneous-async-activity.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Error: Test "extraneous async activity t | 运行时缺口 |
| `parallel/test-runner-flag-propagation.js` | AssertionError [ERR_ASSERTION]: Flag propagation test failed for --config-file=node.config.json. | 运行时缺口 |
| `parallel/test-runner-no-isolation-filtering.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /# suites 2/. Input: | 运行时缺口 |
| `parallel/test-runner-reporters.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-runner-run-coverage.mjs` | 依赖 V8 代码覆盖率引擎（startCoverage/takeCoverage 未实现） | 不支持且不打算 |
| `parallel/test-runner-run.mjs` | timeout | 运行时缺口 |
| `parallel/test-runner-tag-filter-cli.mjs` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /requires an argument/. Input: | 运行时缺口 |
| `parallel/test-runner-tags-events.mjs` | 宿主 Node 22（V8 12.4）不支持 Map.prototype.getOrInsert | 测试宿主 |
| `parallel/test-runner-test-rerun-failures.js` | AssertionError [ERR_ASSERTION]: attempt 0 missing parent D passes at test/fixtures/test-runner/rerun-shared-helper-swall | 运行时缺口 |
| `parallel/test-security-revert-unknown.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-set-process-debug-port.js` | 依赖 V8 底层启动参数（大页、外部内存上限、hash seed、tick processor 或 debugPort） | 不支持且不打算 |
| `parallel/test-setproctitle.js` | process.title 赋值未回写内核 /proc/<pid>/cmdline，BusyBox ps -o pid,args 查不到新标题 | 内核缺口 |
| `parallel/test-shadow-realm-allowed-builtin-modules.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-custom-loaders.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-gc-module.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-gc.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-globals.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-import-value-resolve.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-module.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-preload-module.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm-prepare-stack-trace.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-shadow-realm.js` | 不支持 ShadowRealm 跨 Realm 隔离（宿主 V8 未启用） | 不支持且不打算 |
| `parallel/test-signal-safety.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /^TypeError: Illegal invocation$/. Input: | 运行时缺口 |
| `parallel/test-snapshot-api.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-argv1.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-basic.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-child-process-sync.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-cjs-main.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-config.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-console.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-coverage.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-cwd.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-dns-lookup-localhost-promise.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-dns-lookup-localhost.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-dns-resolve-localhost-promise.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-dns-resolve-localhost.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-error.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-eval.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-gzip.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-incompatible.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-invalid-blob.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-namespaced-builtin.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-net.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-perf-hooks-gc-observer.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-reproducible.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-stack-trace-limit-mutation.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-stack-trace-limit.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-typescript.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-umd.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-warning.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-weak-reference.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-snapshot-worker.js` | 不支持 V8 启动快照（--build-snapshot / --snapshot-blob） | 不支持且不打算 |
| `parallel/test-socket-writes-before-passed-to-tls-socket.js` | （跨道 net/tls）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-source-map-api.js` | timeout | 运行时缺口 |
| `parallel/test-source-map-cjs-require-cache.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-source-map-enable.js` | Error: ENOENT: no such file or directory, scandir '/tmp/node-test-1/.tmp.1/source_map_1' | 运行时缺口 |
| `parallel/test-sqlite-backup.mjs` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-sqlite-database.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-sqlite-diagnostic-channel.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-sqlite-named-parameters.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-sqlite-session.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-sqlite-statement.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-sqlite-template-tag.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-sqlite-virtual-table.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-sqlite.js` | PRAGMA journal_mode=WAL 返回 delete（tools/toolchain/sqlite-noshm.c 使用 unix-noshm VFS 禁用共享内存 WAL，其余 20/21 子测试通过） | C 侧 |
| `parallel/test-startup-empty-regexp-statics.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /^undefined\r?\n$/. Input: | 运行时缺口 |
| `parallel/test-startup-large-pages.js` | 依赖 V8 底层启动参数（大页、外部内存上限、hash seed、tick processor 或 debugPort） | 不支持且不打算 |
| `parallel/test-stdin-script-child-option.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-stdio-closed.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-sync-io-option.js` | TypeError: Cannot read properties of null (reading 'length') | 运行时缺口 |
| `parallel/test-tcp-wrap-connect.js` | （跨道 net/tls）timeout | 运行时缺口 |
| `parallel/test-testpy-env-var-via-comment.js` | 测试依赖完整 Node 源码仓库（doc/、tools/、benchmark/、deps/npm 或 test.py），盒内仅挂载 test/ | 测试不适用 |
| `parallel/test-throw-error-with-getter-throw-traced.mjs` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /^Thrown at:$/m. Input: | 运行时缺口 |
| `parallel/test-throw-undefined-or-null-traced.mjs` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /^Thrown at:$/m. Input: | 运行时缺口 |
| `parallel/test-tick-processor-arguments.js` | 依赖 V8 底层启动参数（大页、外部内存上限、hash seed、tick processor 或 debugPort） | 不支持且不打算 |
| `parallel/test-timers-async-store-leak.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-timers-fast-calls.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-timers-now.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-trace-env-stack.js` | Error: - stderr did not match /internal\/process\/pre_execution/ | 运行时缺口 |
| `parallel/test-trace-env.js` | Error: - stderr did not match expectation, checker throws: | 运行时缺口 |
| `parallel/test-trace-events-binding.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-events-category-used.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-events-console.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-events-dynamic-enable.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-events-fs-async.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-events-metadata.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-events-worker-metadata-with-name.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-events-worker-metadata.js` | 不支持 V8 trace_events 追踪子系统 | 不支持且不打算 |
| `parallel/test-trace-exit-stack-limit.js` | Error: - stderr did not match expectation, checker throws: | 运行时缺口 |
| `parallel/test-trace-exit.js` | TypeError: Cannot read properties of null (reading 'length') | 运行时缺口 |
| `parallel/test-tracing-no-crash.js` | AssertionError [ERR_ASSERTION]: undefinedError | 运行时缺口 |
| `parallel/test-ttywrap-invalid-fd.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-urlpattern-invalidthis.js` | TypeError: URLPattern is not a constructor | 运行时缺口 |
| `parallel/test-urlpattern-types.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-urlpattern.js` | TypeError: Cannot read properties of undefined (reading 'prototype') | 运行时缺口 |
| `parallel/test-util-callbackify.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-util-format.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-util-inspect-namespace.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-util-inspect-regexp.js` | 宿主 Node 22（V8 12.4）不支持 ES2025 正则重复命名捕获组 | 测试宿主 |
| `parallel/test-util-inspect.js` | 依赖内部 C++ JSStream 包装（本运行时不支持 JSStream） | 不支持且不打算 |
| `parallel/test-util-internal.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-util-promisify-custom-names.mjs` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-util-promisify.js` | AssertionError [ERR_ASSERTION]: Expected "actual" not to be reference-equal to "expected": | 运行时缺口 |
| `parallel/test-util-sigint-watchdog.js` | 依赖 V8 C++ TerminateExecution 看门狗中断同步 JS 执行 | 不支持且不打算 |
| `parallel/test-util-types.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-v8-collect-gc-profile-exit-before-stop.js` | 依赖 V8 私有覆盖率/剖析器/GC 统计或 V8 C++ 内部标志（TypeError: this[#profiler].start is not a function） | 不支持且不打算 |
| `parallel/test-v8-collect-gc-profile-in-worker.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-v8-collect-gc-profile-minor-ms.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-v8-collect-gc-profile-using.js` | 依赖 V8 私有覆盖率/剖析器/GC 统计或 V8 C++ 内部标志（TypeError: this[#profiler].start is not a function） | 不支持且不打算 |
| `parallel/test-v8-collect-gc-profile.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-v8-coverage.js` | 依赖 V8 私有覆盖率/剖析器/GC 统计或 V8 C++ 内部标志（Error: ENOENT: no such file or directory, scandir '/tmp/node-test-1/.tmp.1/cov_1） | 不支持且不打算 |
| `parallel/test-v8-cpu-profile.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-v8-flag-pool-size-0.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-v8-flags.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-v8-getheapsnapshot-twice.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-v8-heap-profile.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-v8-query-objects.js` | 不支持 V8 堆快照、堆/CPU 剖析器、queryObjects 与 EmbedderGraph 接口 | 不支持且不打算 |
| `parallel/test-v8-serdes.js` | 依赖内部 C++ JSStream 包装（本运行时不支持 JSStream） | 不支持且不打算 |
| `parallel/test-v8-serialize-leak.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-v8-stats.js` | 依赖 V8 私有覆盖率/剖析器/GC 统计或 V8 C++ 内部标志（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-v8-take-coverage.js` | 依赖 V8 私有覆盖率/剖析器/GC 统计或 V8 C++ 内部标志（AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:） | 不支持且不打算 |
| `parallel/test-vfs-load.js` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /hello from inside the mount/. Input: | 运行时缺口 |
| `parallel/test-vfs-zip-provider-dispose.js` | 宿主 Node 22（V8 12.4）不支持 Explicit Resource Management `using` 声明语法 | 测试宿主 |
| `parallel/test-vm-basic.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-cached-data.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-codegen.js` | AssertionError [ERR_ASSERTION]: The error is expected to be an instance of "EvalError". Received "ReferenceError" | 运行时缺口 |
| `parallel/test-vm-context-async-script.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-context-dont-contextify.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-context-property-forwarding.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-context.js` | AssertionError [ERR_ASSERTION]: stack not formatted as expected: null | 运行时缺口 |
| `parallel/test-vm-create-and-run-in-context.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-vm-createcacheddata.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-function-declaration.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-global-contextual-store.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-global-define-property.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-global-identity.js` | AssertionError [ERR_ASSERTION]: Expected "actual" to be reference-equal to "expected": | 运行时缺口 |
| `parallel/test-vm-global-property-prototype.js` | [TypeError: Cannot assign to read only property '2' of object '[object Array]'] | 运行时缺口 |
| `parallel/test-vm-global-restricted-property.js` | AssertionError [ERR_ASSERTION]: Missing expected exception (SyntaxError). | 运行时缺口 |
| `parallel/test-vm-global-setter.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-harmony-symbols.js` | AssertionError [ERR_ASSERTION]: Expected "actual" not to be reference-equal to "expected": | 运行时缺口 |
| `parallel/test-vm-measure-memory-lazy.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-vm-measure-memory-multi-context.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-measure-memory.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-module-after-evaluate.js` | AssertionError [ERR_ASSERTION]: function should not have been called at /node/test/parallel/test-vm-module-after-evaluat | 运行时缺口 |
| `parallel/test-vm-module-basic.js` | timeout | 运行时缺口 |
| `parallel/test-vm-module-cached-data.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-module-dynamic-import.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-module-evaluate-source-text-module.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-module-instantiate.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-module-linkmodulerequests.js` | SyntaxError: Unexpected token (3:18) | 运行时缺口 |
| `parallel/test-vm-module-modulerequests.js` | SyntaxError: Unexpected token (10:18) | 运行时缺口 |
| `parallel/test-vm-module-referrer-realm.mjs` | TypeError: A dynamic import callback was not specified. | 运行时缺口 |
| `parallel/test-vm-new-script-new-context.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-not-strict.js` | ReferenceError: b is not defined | 运行时缺口 |
| `parallel/test-vm-ownkeys.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-ownpropertynames.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-ownpropertysymbols.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-vm-property-definer-interception.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-property-not-on-sandbox.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-vm-proxies.js` | AssertionError [ERR_ASSERTION]: Expected "actual" not to be reference-equal to "expected": | 运行时缺口 |
| `parallel/test-vm-proxy-failure-CP.js` | Error: whoops | 运行时缺口 |
| `parallel/test-vm-run-in-new-context.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-vm-script-after-evaluate.js` | AssertionError [ERR_ASSERTION]: function should not have been called at /node/test/parallel/test-vm-script-after-evaluat | 运行时缺口 |
| `parallel/test-vm-sigint-existing-handler.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-sigint.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-timeout-escape-promise-2.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-timeout-escape-promise-module.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-timeout-escape-promise.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-vm-timeout.js` | 依赖 V8 私有编译缓存字节码、跨 isolate 内存计量或 V8 C++ TerminateExecution/SIGINT 中断 | 不支持且不打算 |
| `parallel/test-warn-sigprof.js` | 测试 SIGPROF 剖析器/inspector 警告（盒内无 inspector/V8 profiler） | 不支持且不打算 |
| `parallel/test-wasm.mjs` | 宿主 Node 22（V8 12.4）不支持 JSPI WebAssembly.Suspending | 测试宿主 |
| `parallel/test-watch-mode-kill-signal-default.mjs` | timeout | 运行时缺口 |
| `parallel/test-watch-mode-kill-signal-invalid.mjs` | AssertionError [ERR_ASSERTION]: The input did not match the regular expression /TypeError \[ERR_UNKNOWN_SIGNAL\]: Unknow | 运行时缺口 |
| `parallel/test-watch-mode-kill-signal-override.mjs` | timeout | 运行时缺口 |
| `parallel/test-weakref.js` | 依赖 V8 --expose-gc 强制垃圾回收（盒内未暴露 global.gc） | 不支持且不打算 |
| `parallel/test-web-locks-query.js` | TypeError: locks.request is not a function | 运行时缺口 |
| `parallel/test-web-locks.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-webcrypto-aes-kw-short-input.js` | AES-KW 在 Mbed TLS 原生库/绑定中未启用（OperationError） | C 侧 |
| `parallel/test-webcrypto-cipher-unrelated-errors.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Missing expected exception. | 运行时缺口 |
| `parallel/test-webcrypto-crypto-job-mode.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Missing expected exception. | 运行时缺口 |
| `parallel/test-webcrypto-cryptokey-clone-transfer.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-webcrypto-cryptokey-hidden-slots.js` | （跨道 data/crypto）TypeError: Cannot read properties of undefined (reading 'name') | 运行时缺口 |
| `parallel/test-webcrypto-cryptokey-workers.js` | （跨道 data/crypto）TypeError [Error]: Cannot read properties of undefined (reading 'name') | 运行时缺口 |
| `parallel/test-webcrypto-derivebits-cfrg.js` | WebCrypto 缺少 Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB 算法（Mbed TLS 原生库及 crypto 绑定未提供） | C 侧 |
| `parallel/test-webcrypto-derivebits.js` | WebCrypto 缺少 Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB 算法（Mbed TLS 原生库及 crypto 绑定未提供） | C 侧 |
| `parallel/test-webcrypto-derivekey-cfrg.js` | WebCrypto 缺少 Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB 算法（Mbed TLS 原生库及 crypto 绑定未提供） | C 侧 |
| `parallel/test-webcrypto-derivekey.js` | WebCrypto 缺少 Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB 算法（Mbed TLS 原生库及 crypto 绑定未提供） | C 侧 |
| `parallel/test-webcrypto-detached-parameters.js` | （跨道 data/crypto）DOMException [OperationError]: The operation failed for an operation-specific reason | 运行时缺口 |
| `parallel/test-webcrypto-digest-turboshake-rfc.js` | TurboSHAKE128/256 与 KT128/256 未接入（Mbed TLS 原生库及 crypto 绑定未实现 TurboShakeJob） | C 侧 |
| `parallel/test-webcrypto-digest-turboshake.js` | TurboSHAKE128/256 与 KT128/256 未接入（Mbed TLS 原生库及 crypto 绑定未实现 TurboShakeJob） | C 侧 |
| `parallel/test-webcrypto-digest.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-webcrypto-export-import-cfrg.js` | 30s 超时（Wasm 内 Mbed TLS 批量生成 RSA/ECDSA 密钥耗时较长） | C 侧 |
| `parallel/test-webcrypto-export-import-ec.js` | （跨道 data/crypto）DOMException [DataError]: Invalid keyData | 运行时缺口 |
| `parallel/test-webcrypto-export-import-rsa.js` | 30s 超时（Wasm 内 Mbed TLS 批量生成 RSA/ECDSA 密钥耗时较长） | C 侧 |
| `parallel/test-webcrypto-export-import.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-webcrypto-getrandomvalues-properties.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: function should not have been called at /node/test/parallel/test-web | 运行时缺口 |
| `parallel/test-webcrypto-keccak-byte-alignment.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-webcrypto-key-prototype.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected "actual" to be reference-equal to "expected": | 运行时缺口 |
| `parallel/test-webcrypto-keygen.js` | WebCrypto 缺少 Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB 算法（Mbed TLS 原生库及 crypto 绑定未提供） | C 侧 |
| `parallel/test-webcrypto-parameter-species.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-webcrypto-promise-prototype-pollution.mjs` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Promise.prototype.then at file:///node/test/parallel/test-webcrypto- | 运行时缺口 |
| `parallel/test-webcrypto-prototype-pollution.mjs` | （跨道 data/crypto）RangeError: offset is out of bounds | 运行时缺口 |
| `parallel/test-webcrypto-rsa-modulus-length.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-webcrypto-rsa-shared-key.js` | （跨道 data/crypto）TypeError [Error]: Failed to execute 'encrypt' on 'SubtleCrypto': 2nd argument is not of type Crypto | 运行时缺口 |
| `parallel/test-webcrypto-sign-verify-ecdsa.js` | 30s 超时（Wasm 内 Mbed TLS 批量生成 RSA/ECDSA 密钥耗时较长） | C 侧 |
| `parallel/test-webcrypto-sign-verify-eddsa.js` | WebCrypto 缺少 Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB 算法（Mbed TLS 原生库及 crypto 绑定未提供） | C 侧 |
| `parallel/test-webcrypto-sign-verify-rsa.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: The expression evaluated to a falsy value: | 运行时缺口 |
| `parallel/test-webcrypto-sign-verify.js` | WebCrypto 缺少 Ed448/X448/KMAC/Argon2/ML-DSA/ML-KEM/AES-OCB 算法（Mbed TLS 原生库及 crypto 绑定未提供） | C 侧 |
| `parallel/test-webcrypto-wrap-unwrap.js` | 30s 超时（Wasm 内 Mbed TLS 批量生成 RSA/ECDSA 密钥耗时较长） | C 侧 |
| `parallel/test-webworker-importscripts-conversion.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal: | 运行时缺口 |
| `parallel/test-webworker-postmessage-lifecycle.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-whatwg-encoding-custom-textdecoder-invalid-arg.js` | AssertionError [ERR_ASSERTION]: Missing expected exception (TypeError). | 运行时缺口 |
| `parallel/test-whatwg-encoding-custom-textdecoder.js` | TypeError: Cannot perform Construct on a detached ArrayBuffer | 运行时缺口 |
| `parallel/test-whatwg-readablestream.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-whatwg-url-canparse.js` | 依赖 V8 --allow-natives-syntax（% 内建语法） | 不支持且不打算 |
| `parallel/test-whatwg-webstreams-adapters-streambase.js` | 依赖内部 C++ JSStream 包装（本运行时不支持 JSStream） | 不支持且不打算 |
| `parallel/test-whatwg-webstreams-encoding.js` | 宿主 Node 22（V8 12.4）不支持 ES2025 RegExp.escape | 测试宿主 |
| `parallel/test-whatwg-webstreams-transfer.js` | timeout | 运行时缺口 |
| `parallel/test-wrap-js-stream-destroy.js` | 依赖内部 C++ JSStream 包装（本运行时不支持 JSStream） | 不支持且不打算 |
| `parallel/test-wrap-js-stream-duplex.js` | 依赖内部 C++ JSStream 包装（本运行时不支持 JSStream） | 不支持且不打算 |
| `parallel/test-wrap-js-stream-exceptions.js` | AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
| `parallel/test-wrap-js-stream-read-stop.js` | 依赖内部 C++ JSStream 包装（本运行时不支持 JSStream） | 不支持且不打算 |
| `parallel/test-x509-escaping.js` | （跨道 data/crypto）AssertionError [ERR_ASSERTION]: Expected values to be strictly equal: | 运行时缺口 |
