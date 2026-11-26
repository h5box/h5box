# 任务书：Node 宿主起进程 Worker 更便宜

> 2026-11-27 写，交给接手的人独立完成（不连工作站，门槛由主会话跑）。做完后把结果并进
> [process-start.md](../process-start.md)、[limits.md](../limits.md)、[testing.md](../testing.md) 与 [status.md](../status.md)，删掉这份文件。

## 目标

- Node 宿主上新起一个进程 Worker（一个新进程，或 JS 程序的一个新线程）到能处理消息，花的 CPU 和时间明显变少，量出改前改后。
- 宿主的 `--max-old-space-size` 让 box 给 JS 进程的内存上限失效，这件事要让嵌入方看得见。
- 回头看 worker 的 BroadcastChannel 那条偶发：变便宜之后，它在负载下还会不会超时。

## 现状

- `src/node/platform.ts` 以 `src/runtime/worker.node.ts` 起进程 Worker，每个新 isolate 都要加载并擦除类型 23 个 TS 模块。
- 11-27 在 4 核的云端容器里量过：一个线程约 205 ms CPU，其中 123–139 ms 花在加载这些模块；打成一个 JS 文件时是 39 ms。
  process-start.md 记的是“新建进程 Worker 到能处理消息 Node 30–40 ms”（墙上时间）。两个数的口径要先对齐。
- 普通进程复用一个两个 Worker 的池子；JS 可执行文件（Node.js 运行时）的 Worker 不复用，JS 程序的每个线程都是新 Worker。
  管道一条命令要 3 个 Worker 时，第三个现建。
- `nodejs-workers.test.ts` 的 BroadcastChannel 一例起 50 个线程，整例约 10.5 s CPU，主线程起 50 个 Worker 的循环 1.65–1.9 s。
  单跑集成一道 11 路时它超时过 3 次，推断是分到的 CPU 不够（testing.md 偶发清单），没证实。
- 宿主的 `NODE_OPTIONS` 里有 `--max-old-space-size` 时，它盖过每个 Worker 的 `resourceLimits`（要 64 MiB 得 8240 MiB），
  limits.md 写了，没有警告。
- Node 宿主按 TS 源码发布（`package.json` 的 `exports["./node"]`），浏览器那边的进程脚本是打包好的。

## 先读

- `CLAUDE.md`、`AGENTS.md`；process-start.md（量法：`tests/compat/procstart.mjs`）、limits.md 的 Node 宿主一节。
- `src/node/platform.ts`、`src/runtime/worker.node.ts`；`scripts/build.mjs`（浏览器的脚本怎么打包）。

## 要做的

1. **先量**：同一口径下，空闲与有负载时，新 Worker 到能处理消息的墙上时间与 CPU；process-start.md 里 Node 的几行；
   一个起几十个线程的 JS 程序。
2. **定做法**：先做最小原型比较，再定；这是可逆的技术决定，自己定，写清理由。候选：
   - 甲：Node 宿主的进程 Worker 也用打包好的一个文件；
   - 乙：Node 的编译缓存（`module.enableCompileCache()`），源码照旧是 TS；
   - 别的也行。
   比较这几项：省下多少；发布包和源码检出各怎么用；测试从源码跑时要不要先构建；维护成本。
   不能让用户多一步手工构建，也不能留两条加载路径。
3. **实现**：删掉不再需要的代码。
4. **内存上限**：宿主的 V8 参数会盖过 `resourceLimits` 时，让嵌入方知道（例如起 box 时警告），写进 limits.md。
5. **复核偶发**：改完在受限的 CPU 下（`taskset` 1 个核、集成一道 11 路）循环跑 BroadcastChannel 那一例，记下次数与时间；
   推断证实或推翻都写进 testing.md 的偶发清单。

## 不做

- 浏览器那边的进程脚本（已经打包）。
- 改进程 Worker 池的复用规则，除非量出来非改不可，那时先回报再改。

## 验收

1. 改前改后的数并列：新 Worker 的墙上时间与 CPU、process-start.md 里 Node 的几行、BroadcastChannel 一例的时间。
2. 本机的单元、集成全过；本机 Chromium 跑与进程启动相关的浏览器步骤全过。
3. 从源码直接跑测试、从发布包用 Node 宿主，两种都照常工作，不需要额外步骤。

## 交付

- **提交**：在自己的分支上，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **门槛**：本机跑能跑的；工作站上的门槛（Node、Chromium、Firefox）由主会话跑，再合入。
- **回报**：选了哪种、为什么；数字；内存上限怎么提示；偶发查到哪里；没做的。

## 规矩

- 许可与隐私：不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 先减后增：改完只留一条路径。
