# 任务书：门槛里两条反复出现的偶发

> 2026-11-27 写，排在 [image-cache.md](image-cache.md) 之后做。做完后改 [testing.md](../testing.md) 的偶发清单（修掉的删掉，或写清查到哪里），
> 去掉 [status.md](../status.md) 里的这两项，删掉这份文件。

## 目标

查清这两条偶发的原因，在产品上修掉，让门槛少复跑。修不了的，写清楚试过什么、查到哪里，就停下。

## 两条

1. **bash 会话中止之后多一个换行**：`tests/integration/agent.test.ts` 的 “ends everything an aborted command started and keeps the shell (bash)”。
   - 败过 1 次（11-25，v0.5.0 定版那一轮整套，各道同时跑）：中止之后，下一条命令的输出开头多一个换行（`'\n130 /tmp\n…'`）。
   - ash 的同一现象以前已经改成按标记归属（testing.md“这一批修掉的”），bash 是第一次。
   - 推断：bash 在收尾的标记之后、等下一行时往 stdout 写了一个换行。代码在 `src/agent/shell.ts`。
2. **worker 的 BroadcastChannel**：`tests/integration/nodejs-workers.test.ts` 的
   “delivers what threads post just before they end (BroadcastChannel)”。
   - 单跑集成一道、11 路并行时败过 2 次（11-21、11-25）：18 s 后进程 `exit null`。同一棵树的整套里都过，按 3 路单跑也全过。
   - 用例走 `boot()`，不经镜像。可能与清单里 worker 的 Atomics 与 BroadcastChannel 那条是同一件事（testing.md“没查清（宿主一侧，集成）”）。

## 做法

- 先复现，再定位，再修。本机 4 核：用 `npm run regress -- --lane integration --jobs <n>` 加大并行，或者单个用例循环很多遍，同时加 CPU 压力。
- 修在产品代码上，不放宽测试的断言或时限；测试只为复现补报错里的内容。
- 修完用同样的条件循环跑，次数和结果写进回报。

## 不做

- 浏览器自己的崩溃（Firefox 内容进程、Chromium 浏览器进程退出），这两条不在这次范围里。

## 交付

- 每条一个提交，在自己的分支上，格式照 CLAUDE.md。回报：每条的原因、改法、循环的次数与结果；没查清的写清楚查到哪里。
- 门槛由主会话在工作站上跑。
