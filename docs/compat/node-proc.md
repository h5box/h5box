# Node.js 测试兼容结果：proc 道（child-process / cluster / process / worker）

> 对应任务书：`docs/tasks/compat-node-tests.md`（proc 道）。
> 测试版本：Node.js v26.13.1 `test/parallel`（含 `.js` 与 `--mjs`），默认参数（2 路并行、30 秒超时、1 GiB 堆上限、BusyBox 根文件系统），宿主 Node v22.23.5（V8 12.4）。
> 基线采自开分支时的 `main`（`cae0cb3`），复测采自 rebase 到 `origin/main`（`58dc7ca`，含只读文件租约）并完成评审修订、重编 `node.jsexe` 后。本道无 `TOO_BIG` 跳过项，合计 449 个测试（`.js` 439 个，`.mjs` 10 个）。

## 前后通过率

### 正式 `.js` 测试（`node tools/nodejs/run-node-tests.mjs --areas child-process,cluster,process,worker`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| child-process | 98 / 14 / 2 | 87.5% | 110 / 2 / 2 | 98.2% | +12 |
| cluster | 57 / 22 / 4 | 72.2% | 79 / 0 / 4 | 100.0% | +22 |
| process | 61 / 36 / 2 | 62.9% | 77 / 20 / 2 | 79.4% | +16 |
| worker | 103 / 40 / 0 | 72.0% | 124 / 19 / 0 | 86.7% | +21 |
| **合计（`.js`）** | **319 / 112 / 8** | **74.0%** | **390 / 41 / 8** | **90.5%** | **+71** |

### 补充 `.mjs` 测试（同参数加 `--mjs`）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| child-process (`.mjs`) | 3 / 0 / 0 | 100.0% | 3 / 0 / 0 | 100.0% | 0 |
| cluster (`.mjs`) | 0 / 0 / 0 | — | 0 / 0 / 0 | — | 0 |
| process (`.mjs`) | 2 / 1 / 0 | 66.7% | 2 / 1 / 0 | 66.7% | 0 |
| worker (`.mjs`) | 3 / 1 / 0 | 75.0% | 3 / 1 / 0 | 75.0% | 0 |
| **合计（`.mjs`）** | **8 / 2 / 0** | **80.0%** | **8 / 2 / 0** | **80.0%** | **0** |

### 合并总计（`.js` + `.mjs`，共 449 个）

| 领域 | 改前 通过/失败/跳过 | 改前通过率 | 改后 通过/失败/跳过 | 改后通过率 | 救回 |
| --- | --- | --- | --- | --- | --- |
| child-process | 101 / 14 / 2 | 87.8% | 113 / 2 / 2 | 98.3% | +12 |
| cluster | 57 / 22 / 4 | 72.2% | 79 / 0 / 4 | 100.0% | +22 |
| process | 63 / 37 / 2 | 63.0% | 79 / 21 / 2 | 79.0% | +16 |
| worker | 106 / 41 / 0 | 72.1% | 127 / 20 / 0 | 86.4% | +21 |
| **总计** | **327 / 114 / 8** | **74.1%** | **398 / 43 / 8** | **90.2%** | **+71** |

通过率按实际运行数（不含跳过）计算。改后 **0 回退**（0 个原通过用例转失败）。注：`child-process` 的 `test-child-process-fork-net-socket.js` 基线因缺 IPC 句柄传递而超时，修后单跑通过、压力 33–37/40 通过，偶发撞上游 Node `lib/net.js` 竞争（本轮全跑撞到一次，故 `child-process` 记 113/2/2，未撞竞争时为 114/1/2 = 99.1%）。

## 失败分类计数

### 正式 `.js` 测试（改前 112 → 改后 41）

| 分类 | 改前 | 改后 | 说明 |
| --- | --- | --- | --- |
| 运行时缺口 | 75 | 3 | 救回 71 条（其中 4 条 `process` 凭据测试同时依赖内核默认 `/etc/passwd` 与 `/etc/group` 补 `nobody`/`nogroup`）；1 条（`test-child-process-fork-net-socket.js`）解除超时后暴露上游 `lib/net.js` 竞争，改后计入测试不适用；剩余 3 条为引擎/解析器边界（8 MiB `Uint8Array` 的 `Object.keys` 开销、`eval` 栈帧函数名、acorn 报错文本） |
| 内核缺口 | 0 | 0 | 独立内核提交补齐 `/etc/passwd` 与 `/etc/group` 的 `nobody`/`nogroup`，与 `credentials` 绑定一同归入上行救回的 4 条凭据测试 |
| 测试宿主 | 0 | 0 | `.js` 无宿主版本缺口 |
| 不支持且不打算 | 33 | 33 | `process.execve`（8）、`--process-timeout`（5）、V8 堆/CPU 剖析与快照（4）、`JSStream`（4；本道测于 `net` 道合入前，后已在 `src/nodejs/bindings/js_stream.ts` 实现，见 [node-net.md](node-net.md)）、`inspector` 协议（3）、`--expose-gc`（3）、V8 内部选项/`%` 内建（5）、动态改 `process.env.TZ` 切宿主 ICU 时区（1） |
| 测试不适用 | 4 | 5 | 4 条缺源码树 `doc/`、`lib/`、`deps/` 或已编译 C++ 插件；1 条（`test-child-process-fork-net-socket.js`）为上游 `lib/net.js` `_usingWorkers` 竞争（已在原生 Linux Node 复现） |
| C 侧 | 0 | 0 | 无 |

### 补充 `.mjs` 测试（改前 2 → 改后 2）

| 分类 | 改前 | 改后 | 说明 |
| --- | --- | --- | --- |
| 测试宿主 | 1 | 1 | `test-worker-dispose.mjs`（宿主 Node 22 / V8 12.4 不支持 `await using` 语法） |
| 不支持且不打算 | 1 | 1 | `test-process-finalization.mjs`（依赖 `--expose-gc`） |
| 其余类别 | 0 | 0 | 无 |

## 本道修复与救回明细

1. **`child_process` 与 `cluster` 的 IPC 句柄传递与流/信号时序**（`src/nodejs/bindings/{core,process,serdes,stream}.ts`、`src/nodejs/loop.ts`；回归测试：`tests/integration/nodejs-child-process.test.ts`、`tests/integration/nodejs-util.test.ts`）：
   - IPC `Pipe` 经 `sendto`/`recvfrom` 的 `SCM_RIGHTS` 传递 TCP、Pipe、UDP 句柄，`guessHandleType` 识别 `SOCK_DGRAM`，`StreamWrap.write` 遵守调用方传入的 `WriteWrap`。
   - `TCP.bind` 响应 `UV_TCP_REUSEPORT`（`SO_REUSEPORT`）；`Pipe` 关闭时按绑定时规范化的路径 `unlink` Unix 套接字；`spawn` 继承的 stdio 清除 `O_NONBLOCK`。
   - `Loop.poll` 先派发就绪 fd 事件，若有新信号先再做一次非阻塞 `epoll_wait(..., 0)` 排空就绪 fd 后再派发信号，避免 `SIGKILL` 下 `SIGCHLD` 先于 IPC `EPOLLHUP`。
   - `ipc_serdes` 读写并校验 Node v26 宿主对象标签（无效标签抛 `ERR_INVALID_STATE`）；优化 `getOwnNonIndexProperties` 对 `TypedArray`、`ONLY_ENUMERABLE` 与 `SKIP_STRINGS` 的开销。
   - **救回 34 条**（稳定）：
     - `child-process`（+12，另 1 条偶发）：`test-child-process-advanced-serialization-host-objects.js`、`test-child-process-fork-closed-channel-segfault.js`、`test-child-process-fork-dgram.js`、`test-child-process-fork-getconnections.js`、`test-child-process-fork-net-server.js`、`test-child-process-fork-net.js`、`test-child-process-http-socket-leak.js`、`test-child-process-net-reuseport.js`、`test-child-process-pipe-dataflow.js`、`test-child-process-send-boundsocket.js`、`test-child-process-send-keep-open.js`、`test-child-process-stdio-reuse-readable-stdio.js`（另 `test-child-process-fork-net-socket.js` 解除基线超时，详见下方“偶发失败”）。
     - `cluster`（+22，达 100%）：`test-cluster-child-index-dgram.js`、`test-cluster-dgram-1.js`、`test-cluster-dgram-2.js`、`test-cluster-dgram-bind-fd.js`、`test-cluster-dgram-reuse.js`、`test-cluster-disconnect-race.js`、`test-cluster-disconnect-unshared-tcp.js`、`test-cluster-disconnect-unshared-udp.js`、`test-cluster-disconnect.js`、`test-cluster-http-pipe.js`、`test-cluster-message.js`、`test-cluster-net-listen-relative-path.js`、`test-cluster-net-reuseport.js`、`test-cluster-net-send.js`、`test-cluster-net-server-drop-connection.js`、`test-cluster-send-handle-twice.js`、`test-cluster-send-socket-to-worker-http-server.js`、`test-cluster-server-restart-none.js`、`test-cluster-shared-leak.js`、`test-cluster-worker-handle-close.js`、`test-cluster-worker-kill-signal.js`、`test-cluster-worker-wait-server-close.js`。

2. **内核默认用户/组表（独立内核提交，改动共用内核文件 `src/kernel/kernel.ts`）**：
   - 在默认 `/etc/passwd` 与 `/etc/group` 中补入 `nobody:x:65534:65534:nobody:/nonexistent:/bin/false` 与 `nogroup:x:65534:`，与下方 `credentials` 绑定配合救回 4 条凭据测试。

3. **`process` 环境、退出码、凭据、活跃句柄与 CLI 选项**（`src/nodejs/{bootstrap,cli,loop}.ts`、`src/nodejs/bindings/{core,fs,stream}.ts`；回归测试：`tests/integration/nodejs-process.test.ts`）：
   - `process.env` 继承 `Object.prototype`，拒绝 symbol 键值，忽略空键，`--pending-deprecation` 下首次赋非原始值发 `DEP0104`。
   - `process` 构造器名经属性字面量保留 `#<process>` 不被压缩；`--title` 初始化 `process.title`；`chdir` 报错带 `path=cwd` 与 `dest=dir`；补齐 `--perf-basic-prof` 等选项元数据。
   - `fatalException` 尊重 `'exit'` 监听器里改设的 `process.exitCode = 0`；`workerCommandLine` 取解析后的 `cli.execArgv` 去掉末尾 `--`。
   - `Loop` 区分存活 `HandleWrap` 登记表（`handleWraps`）与引用计数（`refs`），`_getActiveHandles` 返回 `owner_symbol` 对应包装对象，`FSEvent` 仅在 `start()` 成功后登记。
   - `credentials` 绑定按 `/etc/passwd` 与 `/etc/group` 解析用户/组名，照 `node_credentials.cc` 返回 `0`/`1`/`2`/`i+1` 状态码、`getgroups` 补 `egid`、权限错按 `CODE, Message` 与正数 `errno` 抛出。
   - **救回 16 条**（`process`）：`test-process-beforeexit-throw-exit.js`、`test-process-chdir-errormessage.js`、`test-process-env-allowed-flags.js`、`test-process-env-deprecation.js`、`test-process-env-symbols.js`、`test-process-env.js`、`test-process-euid-egid.js`、`test-process-exec-argv.js`、`test-process-exit-code-validation.js`、`test-process-exit-code.js`、`test-process-getactivehandles.js`、`test-process-getactiveresources-track-active-handles.js`（同时解决任务书中 `misc` 道转交的该条阻塞）、`test-process-initgroups.js`、`test-process-setgroups.js`、`test-process-title-cli.js`、`test-process-uid-gid.js`。

4. **`MessagePort` 生命周期、私有传递标记与 `moveMessagePortToContext`**（`src/nodejs/bootstrap.ts`、`src/nodejs/bindings/{core,messaging}.ts`；回归测试：`tests/integration/nodejs-workers.test.ts`）：
   - 用 `WeakMap` 在 `Object.prototype` 定义不可枚举、不继承的访问器模拟 `transfer_mode_private_symbol` 与 `untransferable_object_private_symbol`（不影响 `ArrayBuffer`，`getOwnNonIndexProperties` 过滤内部私有符号）。
   - `MessagePort.prototype` 去掉多余的 `getAsyncId`/`getProviderType`；端口创建默认不引用（`refed = false`），且先于 `oninit()` 触发 `MESSAGEPORT` `async_hooks` `init`。
   - 修复关闭与投递时序：`closing(st)` 须待 `!this.outstanding(st)` 才关闭本端（解决 `once()` 连续收信间的停读竞态，10,000 轮通过）；接收回调中调 `close()` 仍投递已排队消息；目标端口发给自己时同步拆离被传端口；嵌套 `kTransferList` 延后校验已拆离端口以便先跑 `kTransfer`。
   - 实现 `moveMessagePortToContext`：独立原型避免 `EventTarget` getter 报 `ERR_INVALID_THIS`，拒绝关闭中端口（`ERR_CLOSED_MESSAGE_PORT`），跨上下文收到 `FileHandle` 等原生/可转移对象时关闭其 fd（含 fd 0）并派发 `ERR_MESSAGE_TARGET_CONTEXT_UNAVAILABLE`。
   - **救回 11 条**（`worker`）：`test-worker-message-mark-as-uncloneable.js`、`test-worker-message-port-close-while-receiving.js`、`test-worker-message-port-close.js`、`test-worker-message-port-inspect-during-init-hook.js`、`test-worker-message-port-jstransferable-nested-untransferable.js`、`test-worker-message-port-message-before-close.js`、`test-worker-message-port-move.js`、`test-worker-message-port-transfer-filehandle-fd0.js`、`test-worker-message-port-transfer-filehandle.js`、`test-worker-message-port.js`、`test-worker-message-transfer-port-mark-as-untransferable.js`。

5. **Worker 共享环境、选项校验、句柄追踪、TLA 退出码、RSS 与原型安全**（`src/nodejs/{shared-env,host,runtime,cli,bootstrap,sys,loop}.ts`、`src/nodejs/bindings/{core,fs,messaging,serdes,worker}.ts`；回归测试：`tests/integration/nodejs-workers.test.ts`）：
   - 新增基于 `SharedArrayBuffer` 的 `SharedEnv`（自旋锁 + 版本号）实现 `worker_threads.SHARE_ENV`，线程间读写与删除 `process.env` 实时同步。
   - `Worker` 构造器校验显式 `execArgv` 与 `NODE_OPTIONS`（拒绝未知/进程级/V8 选项并设 `invalidExecArgv`/`invalidNodeOptions`，同时允许 `NODE_OPTIONS` 中的进程级选项如 `--title`），`reallyExit` 响应 `--trace-exit` 输出退出堆栈。
   - 启用 `trackUnmanagedFds` 时追踪 `fs.open`/`fs.close` 与 `ReadFileJob` 移交，线程退出自动关闭泄漏 fd，重复打开或意外关闭时告警。
   - 补齐 `WORKER` 类型的 `async_hooks` `init`/`destroy`；`Worker` 句柄的 `hasRef()` 在 `onexit` 期间保持引用状态、结束后返回 `undefined`。
   - 追踪 ESM 入口 promise 解决状态，未决顶层 `await` 以退出码 `13`（`kUnsettledTopLevelAwait`）结束；`--abort-on-uncaught-exception` 仅作用于主线程；`Host.heap()` 与 `memoryUsage`/`rss` 在 Node 宿主上报真实 `rss`。
   - 消息投递、序列化与循环关闭路径缓存 `Object.keys` 并以 `forEach`/下标循环取代集合迭代器，免疫用户篡改原型与迭代器。
   - **救回 10 条**（`worker`）：`test-worker-abort-on-uncaught-exception.js`、`test-worker-data-url.js`、`test-worker-execargv-invalid.js`、`test-worker-hasref.js`、`test-worker-memory.js`、`test-worker-messageport-hasref.js`、`test-worker-node-options.js`、`test-worker-process-env-shared.js`、`test-worker-terminate-source-map.js`、`test-worker-track-unmanaged-fds.js`。

## 剩余失败清单（逐条）

### 正式 `.js` 剩余 41 条

| 测试 | 原因 | 分类 |
| --- | --- | --- |
| `parallel/test-child-process-advanced-serialization-largebuffer.js` | 8 次发送 8 MiB `Uint8Array`（IPC 通道 < 1 s），`getOwnNonIndexProperties` 受 ECMAScript 无原生跳过下标键 API 所限，`Object.keys` 仍为每个 8 MiB 数组生成 8.4M 字符串键；单跑约 25 s 可过，2 路并行下撞 30 s 超时 | 运行时缺口 |
| `parallel/test-child-process-fork-net-socket.js` | 偶发 `exit 1`（单跑及 33–37/40 压力通过）：上游 `lib/net.js` 的 `Server.prototype._setupWorker` 在子进程退出时只删 `_workers` 不清 `_usingWorkers`，子进程退出早于父客户端 `'close'` 调 `server.close()` 时 `_connections` 滞留 1 不触发 `'close'`（已在原生 Linux Node v22.23.5 复现） | 测试不适用 |
| `parallel/test-process-dlopen-error-message-crash.js` | 依赖编译产出的 `test/addons/not-a-binding`（盒内未编译 C++ 测试插件，`ENOENT`） | 测试不适用 |
| `parallel/test-process-env-allowed-flags-are-documented.js` | 读取仓库文档 `/node/doc/api/cli.md`（盒内仅装 `test/`，不含 `doc/`，`ENOENT`） | 测试不适用 |
| `parallel/test-process-env-tz.js` | 运行时动态修改 `process.env.TZ` 期望切换 `Date.prototype.toString()` 时区；浏览器/Worker 宿主引擎不支持 JS 动态改进程 ICU 时区 | 不支持且不打算 |
| `parallel/test-process-execve-on-exit.js` | 依赖 `process.execve()`（Node 26 实验性原地替换 OS 进程 API，盒内 Worker 运行时不支持） | 不支持且不打算 |
| `parallel/test-process-execve-permission-fail.js` | 同上，依赖 `process.execve()` 与 `--permission` | 不支持且不打算 |
| `parallel/test-process-execve-permission-granted.js` | 同上，依赖 `process.execve()` 与 `--permission` | 不支持且不打算 |
| `parallel/test-process-execve-socket.js` | 同上，依赖 `process.execve()` | 不支持且不打算 |
| `parallel/test-process-execve-throws.js` | 同上，依赖 `process.execve()` | 不支持且不打算 |
| `parallel/test-process-execve-validation.js` | 同上，依赖 `process.execve()` | 不支持且不打算 |
| `parallel/test-process-execve-worker-threads.js` | 同上，依赖 `process.execve()` | 不支持且不打算 |
| `parallel/test-process-execve.js` | 同上，依赖 `process.execve()` | 不支持且不打算 |
| `parallel/test-process-hrtime-bigint.js` | 使用 `--allow-natives-syntax` 的 V8 `%` 内建语法（`SyntaxError: Unexpected token '%'`） | 不支持且不打算 |
| `parallel/test-process-hrtime.js` | 使用 `--allow-natives-syntax` 的 V8 `%` 内建语法（`SyntaxError: Unexpected token '%'`） | 不支持且不打算 |
| `parallel/test-process-load-env-file.js` | 执行 `process.chdir('/node/lib')`（盒内仅装 `test/`，不含源码树 `lib/`，`ENOENT`） | 测试不适用 |
| `parallel/test-process-timeout-blocked.js` | 依赖未实现的 `--process-timeout` 看门狗强杀选项（`bad option: --process-timeout`） | 不支持且不打算 |
| `parallel/test-process-timeout-coverage.js` | 同上，依赖 `--process-timeout` 与 V8 覆盖率交互（子进程非预期终止） | 不支持且不打算 |
| `parallel/test-process-timeout-inspector.js` | 同上，依赖 `--process-timeout` 与 inspector 交互 | 不支持且不打算 |
| `parallel/test-process-timeout-options.js` | 同上，依赖 `--process-timeout` CLI 选项行为 | 不支持且不打算 |
| `parallel/test-process-timeout.js` | 同上，依赖 `--process-timeout`（`bad option: --process-timeout`） | 不支持且不打算 |
| `parallel/test-process-versions.js` | `require('../../deps/acorn/acorn/package.json')`（盒内不含源码树 `deps/`） | 测试不适用 |
| `parallel/test-worker-cli-options.js` | 依赖 V8 `--expose-gc`（`globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-worker-cpu-profile.js` | 依赖 V8 CPU Profiler（`this[kHandle]?.startCpuProfile is not a function`） | 不支持且不打算 |
| `parallel/test-worker-debug.js` | 依赖内置 V8 `inspector` 协议（`ERR_INSPECTOR_COMMAND`） | 不支持且不打算 |
| `parallel/test-worker-eval-typescript.js` | 7 个子用例过 6 个；1 条测 `--input-type=module` 解析含 TS 类型的 ESM，期望 V8 报 `Missing initializer in const declaration`，盒内 acorn 报 `Unexpected token (3:13)` | 运行时缺口 |
| `parallel/test-worker-execargv.js` | `--trace-warnings` 与 `process.execArgv` 均正常，但 `eval` 包装执行使 V8 栈帧为 `at Object.eval`，测试断言 `/at Object\.<anonymous>/`（同 `node-misc.md` 的 `test-runner-cli.js`） | 运行时缺口 |
| `parallel/test-worker-exit-heapsnapshot.js` | 依赖 V8 堆快照 API（`createHeapSnapshotStream is not a function`） | 不支持且不打算 |
| `parallel/test-worker-heap-profile.js` | 依赖 V8 堆剖析 API（`this[kHandle]?.startHeapProfile is not a function`） | 不支持且不打算 |
| `parallel/test-worker-heap-snapshot.js` | 依赖 V8 堆快照 API（`this[kHandle]?.takeHeapSnapshot is not a function`） | 不支持且不打算 |
| `parallel/test-worker-heap-statistics.js` | 夹具 `fixtures/worker-name.js` 依赖 `inspector` 的 `NodeWorker.enable` 事件（超时），且依赖 `worker.getHeapStatistics()` | 不支持且不打算 |
| `parallel/test-worker-http2-generic-streams-terminate.js` | 依赖 `JSStream`（本道测于 `net` 道合入前，后已在 `src/nodejs/bindings/js_stream.ts` 实现，见 [node-net.md](node-net.md)） | 不支持且不打算 |
| `parallel/test-worker-http2-stream-terminate.js` | 同上，依赖 `JSStream` | 不支持且不打算 |
| `parallel/test-worker-message-channel-sharedarraybuffer.js` | 依赖 V8 `--expose-gc`（`globalThis.gc is not a function`） | 不支持且不打算 |
| `parallel/test-worker-message-port-transfer-native.js` | 依赖 `JSStream`（通过 `MessagePort` 传递原生 `JSStream` 包装） | 不支持且不打算 |
| `parallel/test-worker-name.js` | 夹具 `fixtures/worker-name.js` 依赖 `inspector` 的 `NodeWorker.enable` 事件获取 worker 标题（超时） | 不支持且不打算 |
| `parallel/test-worker-nearheaplimit-deadlock.js` | 依赖 V8 内部选项 `--no-maglev`（`bad option: --no-maglev`）与近堆上限 V8 钩子 | 不支持且不打算 |
| `parallel/test-worker-sharedarraybuffer-from-worker-thread.js` | 依赖 V8 内部选项 `--debug-arraybuffer-allocations` | 不支持且不打算 |
| `parallel/test-worker-stack-overflow-stack-size.js` | 调用 `v8.setFlagsFromString('--allow-natives-syntax')` 并使用 `%NeverOptimizeFunction` | 不支持且不打算 |
| `parallel/test-worker-terminate-http2-respond-with-file.js` | 依赖 `JSStream` | 不支持且不打算 |
| `parallel/test-worker-workerdata-sharedarraybuffer.js` | 依赖 V8 `--expose-gc`（`globalThis.gc is not a function`） | 不支持且不打算 |

### 补充 `.mjs` 剩余 2 条

| 测试 | 原因 | 分类 |
| --- | --- | --- |
| `parallel/test-process-finalization.mjs` | 依赖 V8 `--expose-gc`（`ReferenceError: gc is not defined`） | 不支持且不打算 |
| `parallel/test-worker-dispose.mjs` | 宿主 Node 22（V8 12.4）不支持 `await using` 显式资源管理语法 | 测试宿主 |

## 评审修订与热路径基准（基于 `origin/main` `58dc7ca`）

评审后逐项修清 8 处（每项独立提交）：

1. **`Outgoing.isHostObject` 热路径**（`395a383`）：将 `isArrayBuffer` 判别后移至 `transfer_mode` 标记存在时才执行，并先走 `instanceof ArrayBuffer` 快路，消除普通对象序列化时反复触发 `brand()` 抛错捕获。
2. **`SHARE_ENV` 终止防死锁与并发一致性**（`2a5012a`）：`SharedEnv` 改为双缓冲 + seqlock 无锁读 + 持有者内核 `tid` 写锁；`Worker.ended()` 收到内核退出即调用 `WakeTable.markDead`，持锁线程被 `terminate()` 杀死时由读端或下一个写端收回锁并保持已提交快照完整；超 4 MiB 上限时先回滚本地表再抛错。
3. **未共享 `process.env` 零读陷阱**（`56dec80`）：默认仅挂 `set`/`defineProperty` 陷阱，仅首次启用 `SHARE_ENV` 时才将 `process.env` 换为带 seqlock 同步读陷阱的 Proxy。
4. **`process.memoryUsage().rss` 不暴露宿主内存**（`5cae571`）：`Host.heap()` 在 Node 宿主下仅取当前 Worker 隔离堆的 `heapUsed`/`heapTotal`，不读宿主进程 `rss`；浏览器、frame、Node 三种宿主统一以隔离堆 `heap.total` 作为 `rss`。
5. **移除 `Object.prototype` 与 `globalThis` 私有符号**（`624ffdc`）：改用运行时内部 `WeakMap`/`WeakSet` 配合 `compileFunction` 包装内建导出，`Object.getOwnPropertySymbols(Object.prototype)` 恢复为 0 个，`globalThis` 不挂 `entry_point_promise`。
6. **未决顶层 `await` 告警**（`21ec1a0`）：在 `awaits.ts` 与 `esm.ts` 追踪顶层 `await` / `for await` 偏移（不增删换行），退出码 13 前向 stderr 输出与 Node 一致的 `Warning: Detected unsettled top-level await at <url>:<line>`、源码行与 `^`。
7. **Worker 选项校验报错文字**（`2ae05e2`）：对齐 Node 的 `Initiated Worker with invalid execArgv flags: --expose-gc` 及 `NODE_OPTIONS` 报错格式，并将 `--redirect-warnings` 移出进程级禁用表使其缺参时报 `requires an argument`。
8. **`wrapReceivedFd` 失败不泄漏句柄**（`462f992`）：`handle.open(fd) < 0` 时调用 `handle.close()` 从 `loop.handleWraps` 摘除再关 fd。

复核后补修 4 处（均在 `compat/node-proc` 各自单独提交）：

1. **不 `await terminate()` 紧接着写 `SHARE_ENV` 防死锁**（`23e32fb`）：`Worker.stopThread()` 在 `K.thread_kill` 返回后同步调 `WakeTable.markDead(slot)`，且 `createEnv` 的 `makeAlive` 补查 `K.tkill(tid, 0)`；补主线程与 Worker 父线程两类不 `await` 回归测试（最小复现由超时降至 ~1.6 ms）。
2. **`SHARE_ENV` 保持 `process.env` 代理同一性**（`f212ce3`）：始终共用同一个 `NativeProxy(store, handler)`，启用共享时仅向 `handler` 原地追加读/删陷阱；未共享时 100 万次 `process.env.NODE_ENV` 读耗时不变（57.8 ms → 57.3 ms），旧引用写删与 Worker 保持同步。
3. **隐藏 `DOMException` 与 ESM 入口 `globalThis` 私有符号**（`3a006b2`，二次复核替换为构建期改写 `1e419d1`）：`ModuleWrap.evaluate`/`evaluateSync` 在用户代码运行前清掉 `globalThis` 上的 `entry_point_module_private_symbol`；`3a006b2` 原以 `NativeProxy` 包装 `DOMException`/`QuotaExceededError` 构造器，二次复核发现热路径与栈帧退化后改为构建期直接改写（见下）。
4. **修正 `wrapReceivedFd` 回归测试断言**（`557abd3`）：将断言改为 `TCPSocketWrap` 及活跃句柄基线计数，并在 `462f992^`（`2ae05e2`）上实测确认失败。

二次复核补修 2 处（接续 `5627ee5`，各自单独提交）：

1. **构建期改写 `DOMException` 取代构造器 Proxy 包装**（`1e419d1`）：`tools/nodejs/build.mjs` 编译 `internal/per_context/domexception` 时移除两处 `transfer_mode_private_symbol` 赋值并登记其自身 `internalsMap`（同时提升内建缓存版本避免复用旧缓存），`bootstrap.ts` 移除 `DOMException`/`QuotaExceededError` 的 `NativeProxy` 包装并由 `rt.getTransferMode` 直接查询 `internalsMap`（仍支持 `markAsUncloneable` 覆盖）。消除额外 `Object.construct`/`h5box:node` 栈帧，`Error.stackTraceLimit` 与 `String(DOMException)`（`class DOMException...`）恢复与真 Node 一致；盒内 7 次中位数（预热后）：10 万次 `new DOMException` 由 `865.5 ms` `[827.0–1025.2 ms]` 降至 `640.8 ms` `[597.6–686.1 ms]`（−26%，贴近宿主 Node `629.3 ms`），10 万次 `AbortSignal.abort()` 由 `998.0 ms` `[963.6–1020.7 ms]` 降至 `742.8 ms` `[689.2–755.8 ms]`（−26%）。
2. **收窄 `SHARE_ENV` 被杀线程窗口**（`17fdfa6`，内核部分已由 `1a227fd` 退回）：`SharedEnv.unlock()` 改为 `Atomics.compareExchange(H_LOCK, tid, 0)`，过时持有者不再清掉他线程的锁；`writeStore()` 提交前复核锁归属；`reclaimIfDead()` 在 `H_LOCK === 0` 且 `H_SEQ` 为奇数时抢锁修复成偶数，读端不再无限自旋。`17fdfa6` 同时让 `K.thread_kill` 等宿主 Worker 真正停下（浏览器多等 `TERMINATE_DELAY_MS`），三次复核实测它使 `worker.terminate()` 同步阻塞调用线程、每个 Worker 约 100 ms 且逐个串行，丢写次数却与不等时相同，故退回（见下）。

三次复核补修 2 处（接续 `a040531`，各自单独提交）：

1. **退回 `thread_kill` 等宿主 Worker 停下的内核改动**（`1a227fd`）：`src/kernel/{kernel,platform,worker.web}.ts`、`src/kernel/sys/{process,spawn}.ts`、`src/node/platform.ts` 取回 `5627ee5` 的样子，删去模拟 100 ms 延迟终止的集成测试。循环里依次 `terminate()` 空闲 Worker 的阻塞时间（1／8／32 个，ms）：Chromium 退回前 101／807／3250、退回后 1／2／2；Firefox 104／824／3246 → 0／1／5；Node 宿主 idle32 114–160 → 25（主干 11–94）。
2. **未共享时写 `process.env` 不再每次走 `defineProperty`**（`0f0a483`）：`fa4e29b` 让 `process.env` 继承 `Object.prototype` 后，每次写都经 `Object.defineProperty`，只为 `__proto__` 键不撞上原型的访问器；现在只有 `__proto__` 走它。Node 宿主 10 万次写 19.1–20.5 → 3.9–6.8 ms（主干 4–6 ms）。

盒内微基准（同机 Node 宿主；前四项 5 次/3 次中位数，后两项 7 次中位数）：

| 项目 | 评审前 | 评审修订后 | 变化 |
| --- | --: | --: | --: |
| 10 万次扁平小对象 `structuredClone({ a: 1, b: 'x' })` | 2231 ms | 641 ms | −71%（3.5×） |
| 10 万次嵌套小对象 `structuredClone` | 4169 ms | 994 ms | −76%（4.2×） |
| Worker 5000 次 `postMessage` 往返 | 2454 ms | 1942 ms | −21% |
| 100 万次未共享 `process.env.NODE_ENV` 读取 | 95 ms | 56 ms | −41% |
| 10 万次 `new DOMException`（对比 `5627ee5` Proxy） | 865.5 ms `[827.0–1025.2]` | 640.8 ms `[597.6–686.1]` | −26% |
| 10 万次 `AbortSignal.abort()`（对比 `5627ee5` Proxy） | 998.0 ms `[963.6–1020.7]` | 742.8 ms `[689.2–755.8]` | −26% |

## 偶发失败说明

- `parallel/test-child-process-fork-net-socket.js`：IPC 句柄传递修复后单跑 **10/10 通过（100%）**，2 路并发 40 轮压力复测通过 **33–37/40（82.5%–92.5%）**；在 2 核容器上 2 次完整 `--jobs 2` 跑套中均撞到竞争（0/2）。排查确认并非盒内实现缺陷，而是上游 Node.js `lib/net.js` 自身竞争：`Server.prototype._setupWorker` 在 `socketList` 触发 `'exit'` 时仅从 `this._workers` 删去该项而保留 `this._usingWorkers = true`；当子进程发完 `'echo'` 后退出并断开 IPC 早于父进程客户端 `'close'` 回调调用 `server.close()` 时，`Server.prototype.close` 看到 `_usingWorkers === true` 且 `_workers.length === 0`，把 `_connections` 自增为 `1` 后循环 0 次，`_emitCloseIfDrained()` 永不触发。使用原生 Linux Node v22.23.5 在父客户端 `'close'` 延迟 200 ms 调用 `server.close()` 时复现了完全一致的现象（`_usingWorkers=true, _workers.length=0, _connections=1, serverClosed=false`）。
- `parallel/test-child-process-advanced-serialization-largebuffer.js`：评审修订后单跑 30 s 超时下 **3/3 通过（21.1–21.7 s）**；在 2 核容器上 2 路并行（`--jobs 2`）下因争抢 CPU 超过 30 s（2 次完整跑套均超时，0/2）。根因为 ECMAScript 无原生跳过下标键 API，`Object.keys` 扫描 8 次 8 MiB `Uint8Array` 耗时 ~21 s。

## 已知差异

- **`process.ts` 清除继承 stdio 的 `O_NONBLOCK`**：对 `'wrap'` 传入的父进程已打开句柄清 `O_NONBLOCK` 会修改同一个内核打开文件描述（open file description），因而会连带影响父进程同一句柄的阻塞标志；这与 libuv 在 POSIX 下的已知行为一致。
- **`SHARE_ENV` 容量上限与跨浏览器读开销**：双缓冲单槽上限为 4 MiB（总 `maxByteLength` 8 MiB + 32 B），超限时先回滚本地表再抛 `RangeError` 以保持本地与共享一致；可增长 `SharedArrayBuffer` 已在 Chromium 与 Firefox（页面与 frame 两种模式）实测通过。启用 `SHARE_ENV` 后百万次 `process.env` 读取：Chromium 约 35–40 ms、Firefox 约 12 ms、Node 宿主约 40–70 ms（与 `68a5bce` 一致，早先所记 700/97 ms 属误记）。
- **被杀线程的窗口只是收窄、没有封堵**：浏览器里被 `terminate()` 的 Worker 还会再跑约 100 ms（`TERMINATE_DELAY_MS`，宿主 `Worker.terminate()` 本身也是异步的），这期间它照样写共享表。量法：`SHARE_ENV` 的 Worker 紧循环写 40 个各约 3 KB 的键，主线程不 `await` 就 `w.terminate()`、随即 `process.env.M = 'r' + 轮次`，等 `'exit'` 后再读，每种 60 轮。修前（`5627ee5`）Chromium 丢 113 次、Firefox 83 次（读到 `undefined`）；现在 Chromium 11–18 次、Firefox 1–3 次，读到的是前几轮的旧值（如第 2 轮读到 `r1`）。改成 `terminate()` 后在约 150 ms 窗口里边写边查的写法，修前 Chromium 102 次，现在两种浏览器都是 0。Node 宿主即时终止，500 轮未复现。
- **“提交前复核持锁”是先查后做**：被判死但还在跑的写者先把序号写成奇数（用它读到的旧值）、把整份表写进它眼里的非活动缓冲区，最后才复核持锁；新持锁者若已把那块缓冲区翻成活动的，活动数据就被旧内容盖掉。这是读代码的推断，与上一条 Chromium 读到旧轮次值的实测相符。彻底的做法（写到写者独占的区域，再用一次 `compareExchange` 连同缓冲区号与序号一起提交）没有做。
- **终止父 Worker 不会级联终止其子（孙）Worker**：对父 Worker 调用 `terminate()` 仅终止该线程本身，若其此前又创建了嵌套子 Worker，孙线程会继续运行与写入（真 Node 会连带终止所有子孙 Worker；自 `68a5bce` 起即如此，留待后续补齐）。
- **`process.memoryUsage().rss`**：为守住盒内外边界，Node/浏览器/frame 三种宿主均不上报宿主进程 RSS，统一返回当前隔离堆的 `heap.total`（无 `performance.memory` 的引擎上为 `0`）。
- **私有符号包装导出的函数形态**：`markAsUntransferable`、`isMarkedAsUntransferable`、`markTransferMode`、`markAsUncloneable` 等包装函数为压缩后的箭头函数，`Function.prototype.toString()` 形态不同于真 Node 的 `function markAsUntransferable(obj) {…}` 且不可 `new`。
- **未决顶层 `for await` 的告警列号**：`for await` 所在行告警的 `^` 位于第 0 列，真 Node 位于第 17 列。

## C 侧问题

无（本道 4 个领域全部 449 个测试未发现需重编 C 程序、原生库或 BusyBox 才能修复的问题）。

## 附注

- 共用内核文件改动仅 1 处：默认 `/etc/passwd` 与 `/etc/group` 补 `nobody`/`nogroup`（`src/kernel/kernel.ts`，镜像自带时镜像优先）。`17fdfa6` 对 `src/kernel` 与 `src/node/platform.ts` 的改动已由 `1a227fd` 全部退回。
- `tools/nodejs/run-node-tests.mjs` 的 `MJS_AREAS` 当前不含本道领域；本道共 10 个 `.mjs` 测试（`child-process` 3/0/0、`process` 2/1/0、`worker` 3/1/0，合计 8/2/0 = 80%），按任务书约定本道不改运行器，可由主会话后续统一纳入。

