# AGENTS.md（src/nodejs：实验性的 Node.js 运行时）

## 项目导航
- 简介：box 里的 `/usr/bin/node`。Node 发布版的 `lib/`（不改）跑在 Worker 的 JS 引擎上，本目录实现其下的
  `internalBinding()`，全部落到内核调用。设计与评估见 `docs/architecture.md` 的“Node.js（原型）”。
- 入口：`main.ts`（JS 可执行文件的程序）→ `bootstrap.ts`（per-context、realm、bootstrap、主脚本、事件循环）。
- 构建：`node tools/nodejs/build.mjs` → `demo/apps/node.jsexe`（不入库，固定 Node v26.13.1 源码包）。
- 验证：`tests/integration/nodejs.test.ts`、`tests/unit/nodejs.test.ts`、浏览器步骤 `50-nodejs.mjs`；
  Node 自己的测试 `node tools/nodejs/run-node-tests.mjs`；数字 `node tests/e2e/nodejs-bench.mjs`。

## 项目目录树
```text
src/nodejs/
├── main.ts / bootstrap.ts  启动：取宿主原语、建 process 对象、跑 Node 的 bootstrap 与主脚本
├── host.ts                 取下宿主的 Web 原语后删掉非 ECMAScript 全局
├── sys.ts                  内核调用：同步调用；可取消的异步 wait_events
├── loop.ts                 libuv 式事件循环：timers / pending / poll / check / close，信号
├── cli.ts                  node 命令行与 NODE_OPTIONS → options 绑定、主脚本选择
├── runtime.ts / uv.ts      共享状态与类型；libuv 错误码
└── bindings/               internalBinding 的实现：core、buffer、fs、stream、process、cares、
                            http_parser、url、modules（contextify）、esm（module_wrap）、crypto、zlib
```

## 项目架构图
```mermaid
flowchart TB
  lib["Node lib/（构建时打包为字符串，按需编译）"] --> ib["internalBinding（bindings/*）"]
  ib --> loop["loop.ts：epoll 就绪、定时器、信号"]
  ib --> sys["sys.ts：kcall（SAB 通道）"]
  loop --> sys
  sys --> kernel["内核：fs、socket、spawn(230)、wait_events(231)"]
```

## 项目文档
- `docs/architecture.md` 的“Node.js（原型）”：设计、能做什么、证据、缺口与估算、建议。

## 项目约束
- 不改 Node 的 `lib/`；缺的东西在绑定里补。绑定里不得引用全局的 `TextDecoder`/`performance` 等：Node 会
  替换它们，宿主的原语只经 `Host` 或模块加载时捕获。
- 编译用户代码的地方（CJS、vm、ESM）都要改写动态 `import()`，否则会落到宿主的加载器。
- 只实现了一部分的绑定（crypto、http2）用 `withStandIns`，模块能加载、用到才报错。
- JS 可执行文件不在沙箱内，内核默认拒绝执行（`EACCES`）；测试和工具都要显式传 `jsExecutables: true`。
  `host.ts` 删全局对象只为避免误用宿主的东西，不得当作安全措施来依赖。

## 项目记忆
- 11-16 11:10 踩坑：微任务不能同步排空，同一阶段多个定时器回调之间的 promise 任务推迟到阶段末尾。
- 11-16 11:10 踩坑：Node 22 的 V8 没有 `Float16Array`、不认 `using`：占位类与 esbuild 降级。
- 11-16 11:50 踩坑：JS 进程没有内存上限（不像 Wasm 有线性内存上限）；比较大 Buffer 失败的测试让 assert 的
  Myers diff 吃掉十几 GB，宿主进程被 OOM 杀掉。测试切片按领域分进程跑。
- 11-16 11:30 踩坑：Node.js 宿主与程序共用全局对象，宿主 MessagePort 首条消息会懒加载宿主 undici、调到被
  包装的 `WebAssembly.compile`（循环被拖住）：宿主下的任务跳转改用宿主 `setImmediate`。
