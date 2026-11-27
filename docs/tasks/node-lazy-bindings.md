# 任务书：盒里 Node.js 的绑定第一次用到才编译

> 2026-11-27 写，交给接手的人独立完成（不连工作站，门槛由主会话跑）。做完把结论并进 [process-start.md](../process-start.md)
> 与 [status.md](../status.md)，删掉这份文件。

## 背景

- 盒里的 JS 程序（`/usr/bin/node`，即 `node.jsexe`）的每个进程、每个线程都在自己的 Worker 里从头启动运行时。时间花在哪、做过的
  几种做法，见 process-start.md“盒里 Node.js 的新线程与新进程”：甲（原生库挪进数据段）、乙（Node 宿主的 V8 代码缓存）已做；
  丙（浏览器的代码缓存）做不了；**丁是这一件**。
- 程序是 `tools/nodejs/build.mjs` 用 esbuild 打的一整块（`src/nodejs/main.ts` 与 `src/nodejs/bindings/` 等，约 524 K 字符），
  每个线程都要解析一遍：Node 宿主约 15 ms，Chromium 约 14 ms。其中约 250 K 字符启动时用不到（启动只用到一部分绑定）。
  Node 的 `lib/` 本来就放在程序后面当数据，用到哪个才经启动上下文的 `compile` 编译（`src/nodejs/lib.ts`、`src/runtime/script.ts`）。
- 估计能省约 6 ms 一个线程，浏览器里省得可能少些。Node 宿主上程序有代码缓存，那里省的主要是第一次。

## 要做的

1. **先量**：插桩记下 `node -e 0`、起一个 `worker_threads` 线程各用到哪些绑定、各绑定的源码多大。用 process-start.md 的量法
   （Node：`tests/compat/procstart.mjs` 的 `node-10`、`node-threads-10`、`node-threads-20`、`node-broadcast-50`；Chromium：
   `tests/e2e/procstart-bench.mjs`）量出改前的数。
2. **拆**：启动用不到的绑定不进程序，像 `lib/` 一样作为数据跟在后面，第一次 `internalBinding(name)` 时经同一个 `compile` 编译，
   这样 Node 宿主的代码缓存也照样能存它们。按什么拆写成数据（一张表，或由构建量出来），不靠手写的特例。
3. **行为不变**：错误栈的文件名与行号照旧能读（`nodejs-stack.test.ts`）；在浏览器的开发者工具里按文件路径给盒里的程序下断点照旧；
   代码缓存只存运行时自己的代码（`nodejs-codecache.test.ts`）；Firefox、WebKit 里与 V8 相容的栈照旧。
4. **再量**：同一台机器、同样的量法，改前改后并排。两种宿主都省不到 3 ms 一个线程，就停下回报，不合入（先减后增：不为几毫秒
   加一套装载方式）。

## 不做

- 少加载内置模块、改 Node 的 `lib/`；预先备空闲 Worker（戊，已定不做）。

## 验收

1. 改前改后的表（墙上与 CPU，Node 宿主与 Chromium），写进 process-start.md 那一节。
2. 本机单元、集成（`nodejs*` 全部）、Chromium 里带 Node 的步骤全过（`npm run regress` 按改动跑；它会按树编 `node.jsexe`）。

## 交付

- **提交**：从最新的 `main` 开分支，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **回报**：拆了哪些、怎么认；改前改后的数；没做的。

## 规矩

- 许可与隐私：不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。先减后增，改完只留一条路径。
