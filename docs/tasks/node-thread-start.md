# 任务书：盒里的 Node.js 起线程、起进程更便宜

> 2026-11-27 写，交给接手的人独立完成（不连工作站，门槛由主会话跑）。做完后把结果并进
> [process-start.md](../process-start.md)、[architecture.md](../architecture.md)（Node.js 运行时那几节）与 [status.md](../status.md)，删掉这份文件。

## 目标

- 盒里 JS 程序（`/usr/bin/node`，即 `node.jsexe`）新起一个 worker_threads 线程，花的 CPU 和时间明显变少；
  新起一个 node 进程的也尽量变少。Node 宿主与浏览器两边都量改前改后。
- Node.js 的行为不变：现有的 Node 兼容测试照旧通过。

## 现状

- Node 宿主上，盒里 JS 程序的一个新线程约 170 ms CPU，其中进程 Worker 本身约 45 ms（上一件刚省下的），其余是 Node.js
  运行时在这个线程里从头启动。`node -e 0` 十次约 900 ms，即每个进程约 90 ms；起 20 个线程的 JS 程序约 950 ms
  （process-start.md“Node 宿主的新 Worker”）。浏览器里的数没量过。
- `node.jsexe` 是 JavaScript 可执行文件：约 370 KiB 的运行时程序，后面是 431 个内置模块的源码当数据段；启动时扫一遍条目头，
  模块第一次被 require 时才编译（architecture.md“JavaScript 可执行文件”“构建”）。
- 每个线程在自己的 Worker 里从头跑这个运行时（architecture.md“worker_threads”）；运行时会改 Worker 的全局对象，
  所以跑过 JS 程序的 Worker 不回池子。

## 先读

- `CLAUDE.md`、`AGENTS.md`；architecture.md 里 Node.js 运行时的几节（JavaScript 可执行文件、构建、worker_threads、与宿主隔离）；
  process-start.md 与 `tests/compat/procstart.mjs`。
- `src/kernel/loader.ts`、`src/runtime/script.ts`、`src/nodejs/`、`tools/nodejs/build.mjs`。

## 要做的

1. **先量清时间花在哪**：一个新线程、一个新进程里，求值运行时的函数体、扫数据段、启动时加载的内置模块（哪些、各多少）、
   线程自己的设置，各占多少。Node 宿主与本机 Chromium 都量。
2. **定做法**：先做最小原型比较，再定；这是可逆的技术决定，自己定，写清理由。方向举例（不限于这些）：
   - 启动时少加载、晚加载内置模块；
   - 让宿主能用的代码缓存派上用场（Node 宿主有 `vm.Script` 的 `cachedData`；浏览器只缓存有 URL 的脚本，先查清能不能用上）；
   - 线程之间共用已经解析好的模块表，不各读一遍；
   - 预先备好一个空闲的 Worker 给下一个线程（藏延迟，不省 CPU）。
   比较这几项：省下多少（墙上时间与 CPU）、两种宿主是否都受益、复杂度、对 Node 兼容性的风险。改动大的（例如改可执行文件的格式、
   改装载方式）先回报再做。
3. **实现**：删掉不再需要的代码，只留一条路径。
4. **量**：改前改后并列：新线程、`node -e 0`、起 20 个线程的程序、BroadcastChannel 那一例；Node 宿主与 Chromium 各一份。

## 不做

- 不改 Node.js 的行为与兼容层的语义；不改普通进程的 Worker 池复用规则。
- 不碰 Wasm 工具链与 wali-musl（另有人在做）。

## 验收

1. 改前改后的数并列（上面第 4 条）。
2. 本机的单元、集成全过（在 main 上本来就败的两例照旧说明）；本机 Chromium 跑 Node.js 相关的浏览器步骤全过。

## 交付

- **提交**：在自己的分支上，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **门槛**：本机跑能跑的；工作站上的门槛（Node、Chromium、Firefox）由主会话跑，再合入。
- **回报**：时间花在哪；选了哪种、为什么；数字；剩下的大头与下一步；没做的。

## 规矩

- 许可与隐私：不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 先减后增：改完只留一条路径。
