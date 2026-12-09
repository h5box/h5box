# 任务书的约定

主会话把一件事写成任务书，交给别的 agent 做：云端的会话（没有构建机），或能用构建机的 agent。
这一页是每份任务书共用的规矩，任务书只写那件事特有的；两处不一致以任务书为准。

## 开工前

- 整份读 `AGENTS.md`（用读文件的工具读：它比有些工具自动载入规则文件的上限长，自动载入的那份可能被截断）和任务书“先读”里列的。
- 从 `origin/main` 开分支 `task/<任务书的文件名>`，在单独的工作树里做，不动别人正在用的检出。
- 任务书里不清楚的、与实际不符的：能照代码判断的照代码做，在报告里写明；判断不了的走“提问”，不猜。

## 不许做

- 不改任务书“不做”里列的路径。任务书没另说时，内核不改：`src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`；
  `tools/release/`、`.github/` 也不改。查出要改这些才能做成的，写进报告交回。
- 不为了让检查通过而删、跳过、放宽已有的测试。测试确实错了的，逐条写原因。
- 不推 `main`，不打标签，不发版，不建 PR，不强推自己分支以外的东西；不在别的仓库（含上游）发 issue、评论、PR。
- 不碰演示站（容器 `h5box-demo`、`demo-*` 目录、替换脚本）；不读、不打印任何容器的环境变量和 `docker logs`；
  日志里的 `ws://` 地址先替换掉再看。
- 密钥、令牌、个人信息（姓名、邮箱、主机名、IP）、agent 与模型的名字，不进提交、文档、日志、报告；第三方的构建产物不进仓库。

## 构建机

规矩在 `AGENTS.md`“项目记忆”的“环境”一条，照做。要点：

- 只在任务书给的目录和名字以 `h5box-` 开头的容器里干活，别的目录只读。
- 吃多核的命令（编译、回归）经排队脚本串行，只用分给你的核。
  包进去的命令自己要有超时（起浏览器、连调试口、等页面都设上限）：挂住会挡住后面所有排队的。
- 不用 sudo，不装包，不清别人的东西；大文件用完即删，交付前把自己的目录清到只剩产物与日志。
- 云端的会话没有构建机：要重编 C / Rust 才能解决的，写进报告交回，不在云端硬凑。

## 提交

格式照 `AGENTS.md`（中文 `type:说明`，正文每行 `- ` 开头）。一个提交一件事，不夹带无关的格式化改动。

## 交付

- 推分支 `task/<名>`。分支上除了改动，再放（合入时主会话删）：
  - `docs/tasks/<名>.report.md`：做了什么；每条验收的结果（命令与原样输出里关键的几行）；数字表；没做成的；拿不准的；
    与任务书不同的做法及理由。没跑的不写成过了。分段的任务每段做完更新一次并推送。
  - 要问的写进 `docs/tasks/<名>.questions.md`（一问一条，带你倾向的选项），推送后停下。答复续在同一个对话里，或写回这个文件。
- 分支上有报告、没有待答的提问，就算交了；有待答的提问算卡住。
- 构建机上的产物留在任务书给的目录里，附 `SHA256SUMS`；报告里写路径、大小、sha256。

## 之后

主会话取分支，审代码，照计划跑回归（`npm run regress -- --plan`），合入；要改的地方回到同一个对话里说。
合入后任务书、报告、提问三个文件删掉，结论进手册。

## 兼容道（三份 `compat-*.md` 共用，12-05 起）

用户 12-05 定：余下的兼容道交用户电脑上的 agent，一道一个任务；**大改不做，体积与性能优先**。

| 道 | 任务书 | 分支（报告、提问照它命名） | 结果文档 |
| --- | --- | --- | --- |
| Node data | `compat-node-tests.md` | `task/compat-node-data` | `docs/compat/node-data.md` |
| npm web | `compat-npm-workloads.md` | `task/compat-npm-web` | `docs/compat/npm-web.md` |
| npm data | `compat-npm-workloads.md` | `task/compat-npm-data` | `docs/compat/npm-data.md` |
| CPython proc | `compat-python-tests.md` | `task/compat-python-proc` | `docs/compat/python-proc.md` |
| CPython rest | `compat-python-tests.md` | `task/compat-python-rest` | `docs/compat/python-rest.md` |

- **只做小而准的修**：一个根因一处改动，不动结构，不加模块、依赖、对外的接口与选项。要新的子系统、改接口、跨几层才修得了的，
  写进报告（现象、根因、要改哪里、估计多大），不做；拿不准算不算大改的，也不做、写进报告。可以改 `src/` 下 TypeScript 一侧
  （内核、运行时、`src/nodejs`、替身表；上面“不许做”里内核那条对兼容道不适用），`tools/release/`、`.github/` 照旧不改。
- **体积**：每个修复的提交，报告里记 `npm run build && node scripts/pack-dist.mjs` 打印的字节数改前、改后（v0.11 起 `.js.map` 拆入伴生包 `h5box-dist-<v>-maps.tar.gz`，
  主运行时包 `h5box-dist-<v>.tar.gz` 上限 **2.0 MiB**、伴生包 **2.0 MiB**，首屏常驻预算 T0 **≤ 300 KiB**（`kernel.worker.js ≤ 210 KiB`）、完整桌面首屏 **≤ 400 KiB**，
  另保留 `display.js`/`desktop.js` 单包护栏，见 `tests/unit/dist-budget.test.ts` 与 `tests/integration/pack-dist.test.ts`）；同样的效果挑短的写法，不为省字节改写无关的代码。
- **性能**：热路径（读写、`poll`、futex、管道、套接字、进程起停，流、crypto、zlib 的绑定）不许变慢。动到它们的，在机器空闲时
  （`with-lock.mjs --list` 是空的）改前、改后两棵树轮流各跑 5 次盒里同一条命令，报告里记中位数；慢了的不交。超时的、比原生慢 5 倍以上的
  单列一类，量出倍数；找得到热点又能小改的就做，否则写进报告。超时与计时类的失败，机器空闲时单跑复核再归类。
- **环境**（构建机上建克隆，分支照上表）：
  1. 用构建机上的 Node v22（带 npm，也是“原生对照”用的 Node）；直接跑的命令限定在分给你的核上。
  2. `npm ci`；把当前默认程序包解到 `demo/apps`；`npm run build:node`（盒里的 Node v26.13.1）；`npm run build`（出 `dist/` 与
     `demo/rootfs.h5img`）。一棵约 2 GB。
  3. 盒里：`node bin/h5box.mjs --rootfs demo/rootfs.h5img sh`；跑 Node 加 `--js-executables`；出网加 `--net direct --net-allow-private`
     （构建机的 DNS 若回 `198.18.0.0/15` 的替身地址，不加连不上）。
  4. 浏览器回归照 `npm run --silent regress -- --plan --json --since <基线>` 出计划，在构建机的 Docker 回归里跑计划里的道
     （Chromium、Firefox 都在里面）；只跑几个文件时派生只含它们的计划。
- **几道同时跑**：替身表、`node-apps.ts`、内核文件是共用的，改它们的那处单独一个提交、报告里写明，由主会话排先后；不等别的道。
  交之前跟上最新的 main（rebase），再跑一轮回归。
