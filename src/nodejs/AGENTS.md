# AGENTS.md（src/nodejs：实验性的 Node.js 运行时）

## 项目导航
- 简介：box 里的 `/usr/bin/node`。Node 发布版的 `lib/`（不改）跑在 Worker 的 JS 引擎上，本目录实现其下的
  `internalBinding()`，全部落到内核调用。设计与评估见 `docs/architecture.md` 的“Node.js（原型）”。
- 入口：`main.ts`（JS 可执行文件的程序）→ `bootstrap.ts`（per-context、realm、bootstrap、主脚本、事件循环）；
  worker 线程走同一入口，先等创建它的线程经内核转来的 `ThreadStart`（`bindings/worker.ts`）。
- 构建：`node tools/nodejs/build.mjs` → `demo/apps/node.jsexe`（不入库，固定 Node v26.13.1 源码包）。文件 =
  程序 + `//h5box:data` 行 + Node 的 lib/（数据，引擎不解析，`lib.ts` 建索引）。
- 验证：`tests/integration/nodejs.test.ts`、`nodejs-workers.test.ts`、`tests/unit/nodejs.test.ts`、浏览器步骤
  `50-nodejs.mjs`、`55-node-workers.mjs`；Node 自己的测试 `node tools/nodejs/run-node-tests.mjs`（默认 2 路、
  每进程 1 GiB 堆）；数字 `node tests/e2e/nodejs-bench.mjs`。

## 项目目录树
```text
src/nodejs/
├── main.ts / bootstrap.ts  启动：取宿主原语、建 process 对象、跑 Node 的 bootstrap 与主脚本（主线程或 worker）
├── host.ts                 取下宿主的 Web 原语后删掉非 ECMAScript 全局
├── lib.ts                  Node lib/ 的源码：文件尾部的数据段切片，按需编译
├── sys.ts                  内核调用：同步调用；可取消的异步 wait_events
├── loop.ts                 libuv 式事件循环：timers / pending / poll（epoll、线程间消息、唤醒字）/ check / close
├── cli.ts                  node 命令行与 NODE_OPTIONS → options 绑定、主脚本选择
├── runtime.ts / uv.ts      共享状态与类型；libuv 错误码
└── bindings/               internalBinding 的实现：core、buffer、fs、stream、process、cares、
                            http_parser（llhttp）、url、modules、esm（活绑定）、crypto、zlib、worker、
                            messaging（端口与通道）、serdes（V8 序列化格式，也做 ipc_serdes）、histogram
```

## 项目架构图
```mermaid
flowchart TB
  lib["Node lib/（数据段，按需编译）"] --> ib["internalBinding（bindings/*）"]
  ib --> loop["loop.ts：epoll、定时器、信号、端口消息"]
  ib --> sys["sys.ts：kcall（SAB 通道）"]
  loop --> sys
  sys --> kernel["内核：fs、socket、spawn(230)、wait_events(231)、thread_create(240)、thread_kill(241)"]
  ib --> msg["messaging.ts：每方向一个共享环；SAB、端口、大消息走宿主 MessagePort"]
  msg --> serdes["serdes.ts：V8 的值序列化格式（v8.serialize 也用它）"]
  msg -. "唤醒表：每线程一个字" .- loop
  kernel -- "relay：线程间转交 MessagePort / SAB" --> thread["另一个 worker 线程（同一进程）"]
```

## 项目文档
- `docs/architecture.md` 的“Node.js（原型）”：设计、能做什么、证据（Node 测试通过率、真实程序、数字）、缺口与估算。

## 项目约束
- 不改 Node 的 `lib/`；缺的东西在绑定里补。绑定里不得引用全局的 `TextDecoder`/`performance` 等：Node 会
  替换它们，宿主的原语只经 `Host` 或模块加载时捕获。
- 编译用户代码的地方（CJS、vm、ESM）都要改写动态 `import()`，否则会落到宿主的加载器。
- 只实现了一部分的绑定（crypto、http2）用 `withStandIns`，模块能加载、用到才报错。
- JS 可执行文件不在沙箱内，内核默认拒绝执行（`EACCES`）；测试和工具都要显式传 `jsExecutables: true`。
  `host.ts` 删全局对象只为避免误用宿主的东西，不得当作安全措施来依赖。
- 盒内可见的构造器名（`MessagePort`、`MessageChannel`、`v8.Serializer`……）要显式 `defineProperty('name')`：
  产物 minify 会改名。lib/ 会改 `MessagePort` 的原型链：它是普通函数，内部状态放 WeakMap，不靠继承。
- 监听宿主 MessagePort 用 Node 风格的 `on('message')`（有就用）：宿主的事件对象由宿主 undici 构造，在本运行时
  替换全局后才加载的 undici 会继承本运行时的 `Event`，宿主的 `dispatchEvent` 随即拒收。
- 消息先走共享环（可被 `receiveMessageOnPort` 同步取到）；带 SAB、端口、Wasm 模块或超过环上限（4 MiB）的
  走宿主端口，按每方向的序号与环里的消息合并。线程退出前要让父线程等到经宿主的消息到齐（`settled()`）。
- 线程间的东西只经内核转交（`ScriptContext.post` → relay），只发给同一进程的线程。

## 项目记忆
- 11-16 11:10 踩坑：微任务不能同步排空，同一阶段多个定时器回调之间的 promise 任务推迟到阶段末尾。
- 11-16 11:10 踩坑：Node 22 的 V8 没有 `Float16Array`、不认 `using`：占位类与 esbuild 降级。
- 11-16 11:30 踩坑：Node.js 宿主与程序共用全局对象，宿主任务跳转用宿主 `setImmediate`；宿主端口见上条约束。
- 11-16 16:40 踩坑：Node.js 宿主下 worker 的 `resourceLimits` 太小（如 2 MiB）时 V8 连快照都反序列化不了，
  直接以致命 OOM 结束整个宿主进程：`src/node/platform.ts` 给下限（16 MiB）。
- 11-16 16:40 踩坑：`HTTPParser.getCurrentBuffer()` 要在 `kOnExecute` 回调期间可用（服务器的 upgrade 头、
  `rawPacket`）；解析器内部字段用 `#私有`，测试和 lib/ 会在解析器对象上放 `url`、`headers` 等属性。
- 11-16 16:40 踩坑：异步 `fs.read` 读管道/终端不能同步阻塞（esbuild-wasm 的服务模式因此死锁）：先在循环里等可读。
  NODE_OPTIONS 里的双引号要按 Node 的规则解析（synckit 的预加载路径带引号）。
