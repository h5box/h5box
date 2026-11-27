# 任务书：回归脚本选得准、本地与工作站一致

> 2026-11-27 写，交给接手的人独立完成（不连工作站，门槛由主会话跑）。做完后把结果并进 [testing.md](../testing.md) 与
> [status.md](../status.md)，删掉这份文件。另一份 [test-diet.md](test-diet.md) 改测试本身，与这份不碰同样的文件。

## 背景（项目所有者 11-27 定）

- Node 与 Chromium 两道在云端容器跑，Firefox 与编程序在工作站（AGENTS.md 的约束）。
- 同一件事不测三遍、跑数不进门槛、测试镜像不压缩且共用一份、压测够用即可：由 test-diet.md 那件做。
- 这一件只管回归脚本：按改动选得准，不多跑不相干的；本地跑出的结果与工作站的等价；顺手修掉已知的毛病。

## 要做的

1. **本地与工作站一致**（`scripts/regress.ts`）：
   - 工作站的 `regress-docker.ts` 在准备阶段从当前树编 `node.jsexe` 与 `npm.tar.gz`（按输入的摘要缓存），本地的 `npm run regress`
     不编，用 `demo/apps` 里现成的；没有时 Node 运行时的几十组测试与浏览器里的 Node 步骤都被跳过，结果却算“过”。
     改成本地也照样编（同一份代码，不留两套）。
   - 宿主的 `NODE_OPTIONS` 带 `--max-old-space-size` 时，测试进程里 box 的内存上限失效，起 box 还会警告，查内核日志的测试因此败。
     测试的子进程去掉这类参数，并在回归开头说一声。
2. **`times/` 被覆盖**（testing.md 记的“回归脚本自己的（没修）”）：`regress-docker.ts` 每轮把各道的用时整份抄进缓存，
   按改动只跑了几个文件的一轮会把别的文件的用时冲掉。改成按文件合并。
3. **选得准**（`scripts/regress-plan.ts`）：
   - `USES.display` 把显示、屏幕、外壳、桌面、网页窗口、GL、WebGPU 八个脚本当成一个，改任务栏的样式也跑全部显示与 GPU 步骤；
     按各步骤实际用到的拆开。
   - `tools/mkrootfs.mjs` 打镜像时动态引入 `src/node/index.ts`（`busyboxApplets`），步骤文件的闭包把这条边也算上，改 Node 宿主就连带
     十几个浏览器步骤；`graph.image` 已经跳过它，步骤的闭包照此处理。
   - `NAMED_ONLY` 这类只是程序名的清单改了，不该牵动全部集成与浏览器步骤：把数据和逻辑分开，或让规则认出只改了清单。
   - `node-runtime`、`test-programs` 两条规则按实际用到的收窄（例如只有用 JS 可执行文件的测试受 `src/nodejs` 影响）。
   - `regress-docker.ts` 的 `NODE_INPUTS` 把整个 `src` 当成 `node.jsexe` 的输入，收窄到它真正打包进去的。
4. **证明选得准而不漏**：用 `npm run regress -- replay <从>..<到>` 对最近二三十个合入，列出改前改后每个合入选中的文件数；
   每一处少选的，说明为什么那些文件与那次改动无关。`tests/unit/regress*.test.ts` 补上相应的用例。

## 不做

- 测试本身的增删改（test-diet.md 那件）；`full` 的范围不变。

## 验收

1. replay 的对照表；本地按改动跑一轮与工作站跑同一计划的结果一致（同样的测试被选中、同样的跳过）。
2. 本机的单元、集成、Chromium 全过。

## 交付

- **提交**：在自己的分支上，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **门槛**：本机跑 Node 与 Chromium；Firefox 由主会话在工作站跑，再合入。
- **回报**：改了哪些规则、为什么；replay 对照；本地与工作站对得上的核对；没做的。

## 规矩

- 许可与隐私：文档与提交里不写个人信息。先减后增：改完只留一条路径。
