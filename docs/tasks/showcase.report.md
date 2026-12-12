# showcase 报告

## 第 1 段：接进 main，重做界面，录制模式，第一段回放（12-12）

分支 `task/showcase`（从 `origin/main` `e66eb8ac` 开）。视频与截图不进分支，放工作站 `~/h5box-toolchain/w317-showcase/`（见文末）。

### 做了什么

| 提交 | 内容 |
| --- | --- |
| `f0bcdb3c`、`85a0ffb2` | `site/replay` 的两个提交原样摘过来（它与 main 历史不相连，只能 cherry-pick）；`scripts/build.mjs` 冲突合成两边都留（replay 与 vulkan-bench 两个入口），`.gitignore` 两边都留 |
| `0eeb4477` | `src/display/apps.ts`：`~/Desktop` 下一层文件夹里的 `.desktop` 也登记为桌面启动器（“示例”文件夹要用：不登记的话文件夹里只是文本文件，双击进记事本） |
| `9982926b` | `src/display/desktop.ts`：桌面只补画顶层启动器，文件夹里的不画到桌面上 |
| `838b9420` | `99-desktop-page.mjs` 的“桌面跟随窗口”一步按回放栏留出的宽度核对（`site/replay` 加了回放栏后这一步按整窗判，1024x600 超时） |
| `d1ec86c1` | 回放栏重做、录制模式、第一段回放“一句话做完数据汇报”、首页“示例”文件夹、录制脚本、端到端步骤、regress 规则 |
| `d5b33ebd` | `pack-pages.mjs` 带上 `vulkan-bench.html`（main 后加的页面，首页链到它，原打包脚本报缺文件、打不出包） |
| `0ed68d4e` | pandas、matplotlib 两步 hold 按录制负载定；英文打字按 2.8 倍速；录制脚本计时用 `performance.now()` |
| 本提交 | `docs/desktop.md` 演示站一节加三条（示例文件夹、回放栏、录制模式）；本报告 |

- **回放栏**：AI 对话样式。用户的话先在底部输入框里打出再发送成气泡；AI 逐字打出；每个工具调用一张卡（图标、标题、`bash · 命令首行`、运行中转圈 → 绿勾与用时 / 失败），点开看命令与输出；需要看结果的卡（`show`）完成后自动展开输出。深蓝到紫的底，和壁纸一致；首页同一套。
- **按用户 12-12 中途的意见**：不出现“第 N 集”（题卡、首页卡片、参数都不用集数，`?record=` 用脚本 id）；栏头只写“AI 助手”，“回放 · 未接模型，每一步都在本页真实运行”放在输入框下面一行小字。
- **录制模式** `?record=report&lang=zh|en`：栏宽 500、正文 17px（卡片标题 17px，代码与输出 16px）；家目录在内存、不挂卷，桌面只留这段用到的“表格”“演示”，回放就在桌面上做（产出的文件成图标；检查点盖得到）。幕布后预热（Python 导入 pandas 与 matplotlib，两个程序各起一次再关，再摆好文件），出“就绪”按钮；点了：题卡 2.2 s → 回放 → 停 1.5 s → 片尾（字标、定位语、h5box.dev）。`<html data-replay>` 报阶段、`data-replay-done` 报完成的调用数，给录制脚本用。
- **节奏一样**：每个调用至少占 `hold`（按热启动后实测定，比实际耗时长）；英文用同样的时间打出（英文字符约中文的 3 倍，按 2.8 倍速打）。
- **第一段回放**（`demo/replay/scripts.ts` 的 `report`）：`sales.csv`（3 个月 × 4 个地区，12 行）→ `head` 看数据 → pandas 透视并算出四条要点 → matplotlib 出堆叠柱状图（中文字体 Noto Sans SC）→ `gridcraft-cli convert` 成 xlsx → “表格”打开、`ctl` 加合计行公式、加粗、放大到 200%、保存（回出合计 1151）→ “演示”打开、`ctl` 新建、改用本机有的字体（避免“Inter 未安装”提示）、标题、插图、要点文本框、存 `report.pptx` → 关掉两个程序 → 存检查点 → `rm -rf tmp *; ls -l`（多了个空格，`total 0`，桌面图标全没了）→ 回滚 → 图标全回来 → `ls` → 重新打开汇报。
- **用到的程序**：表格（gridcraft）、演示（deckcraft）都有 `ctl`，实测能稳定驱动；没用“文档”，因为“一页汇报”用一页幻灯片更贴切，且演示能直接插图。
- **首页**：新家目录里，终端与 7 款办公创作程序留在桌面，其余 15 个图形栈演示收进“示例”（英文 `Examples`）文件夹，打开是文件窗口、双击能启动（实测 es2gears 起窗）；已有家目录不动（老访客 IndexedDB 里的桌面照旧）。Vulkan 性能对比链接改到屏幕右上角（避开回放栏），录制时和 600px 以下不显示（手机竖屏上它会盖住图标）。
- **录制脚本** `scripts/record-replay.mjs --id report --lang zh`：起 `scripts/serve.mjs`（或 `--url`），1920×1080 打开、等“就绪”、点击，用 DevTools 截屏帧（JPEG 95，带时间戳）录到片尾后 3.5 s，ffmpeg 按 30 fps 出 H.264（CRF 18），另存每个调用完成后 0.6 s 的 PNG 关键帧与 `frames.txt`。没用 Playwright 自带 `recordVideo`：它是 VP8 1 Mbit/s，1080p 下文字发糊。

### 片尾定位语

现用统筹给的初稿：中文“浏览器标签页里的 Linux 电脑，人和 AI 一起用”；英文“A Linux computer in a browser tab, shared by people and AI”（在 `demo/replay/index.ts` 的 `tagline`）。可选的更短版（片尾一屏只看两三秒，短的读得完）：

- 中文“开个标签页，就是一台 Linux 电脑——你和 AI 一起用”：先给动作再给结果，口语些。
- 英文“A Linux computer in a browser tab — for you and your AI”：比 “shared by people and AI” 短，“your AI” 暗示能接自己的 agent。

没改，等统筹定。

### 验收

| 条目 | 结果 |
| --- | --- |
| `npm run regress` affected 计划 | 计划：typecheck 全、unit 23 个、integration 129 个（`src/display/apps.ts` 被广泛导入）、e2e chromium 与 firefox 全套（改了 `scripts/build.mjs`）、e2e-noapps 两个步骤文件。类型检查、单测、集成由推送触发的 GitHub Actions 跑；浏览器道由统筹在工作站跑。本机跑了：`tsc --noEmit` 过；`npm run test:unit` 结果见下；`regress.test.ts` 53 过（新增文件都有规则覆盖） |
| 新回放的端到端步骤 | `STEP_FILES=99-desktop-replay.mjs node tests/e2e/run.mjs`（Chromium 158，本机，最终树）：`7 passed, 0 failed`——录制模式中英各一遍（就绪 → 14 个调用全部 done → 片尾；pandas 输出含“一季度合计 1151 万元”/“Q1 total: $1151k”；`rm` 那步输出 `total 0`；回滚后桌面文件都在、汇报窗口开着；页面无报错）、首页从卡片播放到完、`/opt/replay/report.pptx` 在、桌面有“示例”无“齿轮”、1440x900 与 390x844 无滚动条 |
| 首页原有步骤 | `STEP_FILES=99-desktop-page.mjs`：`18 passed, 0 failed`（含改过的“跟随窗口”一步） |
| 单测 | `npm run test:unit` 2110 个：2108 过、1 失败——`wall-clock.test.ts` 查出录制脚本用了 `Date.now()`，改成 `performance.now()` 后该文件过（最终树上 `wall-clock`/`regress`/`desktop` 三个文件 88 过）；相关的 `desktop`/`shell-files`/`shell-place`/`agent-desktop` 四个文件 145 过；新单测“一层算、两层不算”在改 `apps.ts` 前失败、改后过；`desktop.js` gzip 仍在 28 450 B 内 |
| 首页 1440x900 与手机竖屏 | 截图（工作站 `homepage/`）：1440 下栏宽 400 在屏幕右侧，手机竖屏栏收成 44px 竖条，无滚动条 |
| `pack-pages.mjs` | `node scripts/pack-pages.mjs --image-base https://images.example.invalid` → `site-dist/: 93 files, 10.9 MiB`，两个镜像走 302；把镜像硬链进 `site-dist/`、`scripts/serve.mjs --root site-dist` 起站，最终两段视频就是从这个打包站点录的（中英都放完到片尾） |

### 视频与节奏

最终版（同一构建、从打包站点录；工作站上放这一组）：

| 文件 | 时长 | 字节 | sha256 |
| --- | --: | --: | --- |
| `report-zh.mp4` | 46.8 s | 3 045 283 | `50a5ad23af1e89310762f0d89e0a57bdfa9827556f2819df383fb5c300cd52aa` |
| `report-en.mp4` | 46.8 s | 2 860 957 | `943efcbb07001dbe15f66259d475be98414d4c429c5011eb4b3f9ea49bdcea28` |

1920×1080、H.264、30 fps；含开头 0.5 s 与片尾约 4 s（片尾在 ~42.6 s 出现）。回放本身（点“就绪”到最后一句打完）约 40 s；比 45 s 略长的部分在片尾，剪时可截。

节奏：中英各连录两遍（a、b），关键帧时间（点“就绪”后的秒数；stepN 是第 N 个调用完成后 0.6 s）：

| 帧 | zh a | zh b | en a | en b |
| --- | --: | --: | --: | --: |
| 00-title | 1.21 | 1.22 | 1.21 | 1.21 |
| 01-step1 看数据 | 5.23 | 5.24 | 5.50 | 5.61 |
| 02-step2 pandas | 10.16 | 10.47 | 10.48 | 10.91 |
| 03-step3 matplotlib | 16.90 | 17.11 | 17.19 | 17.58 |
| 06-step6 表格加合计 | 23.25 | 23.15 | 23.28 | 23.51 |
| 08-step8 演示成页 | 28.94 | 29.16 | 29.22 | 29.37 |
| 11-step11 rm 后（桌面空） | 33.20 | 33.23 | 33.64 | 33.64 |
| 12-step12 回滚后 | 36.16 | 36.09 | 36.38 | 36.52 |
| 14-step14 重开汇报 | 39.63 | 39.70 | 39.86 | 40.09 |
| 15-end | 44.16 | 44.09 | 44.22 | 44.30 |

同语言两遍差 ≤ 0.44 s，中英差 ≤ 0.75 s。调 hold 前，不同时段录的两遍差到 3.4 s：录制时截屏编码和盒内进程抢 CPU，pandas（空载 1.9 s、录制时 3.9 s）与 matplotlib（空载 2.9 s、录制时 6.4 s）超过了原来的 hold；把这两步的 hold 提到 4.2 s、6.8 s 后才齐。代价：不录制时（首页）这两步后会多停几秒。

### 没做成的、拿不准的

- 回滚后第一条命令的输出里有工具包如实附的一段英文说明（shell 被回滚结束、已换新 shell）。数据不改，所以那张卡（`ls`）不自动展开；文件回来靠桌面图标重现和重开汇报来证明。
- 浏览器道（Firefox、整套 Chromium）没在本机跑，按约定由统筹在工作站跑。集成测试没在本机跑（推送后 Actions 跑）。
- 视频在容器的无头 Chromium（SwiftShader）里录，GPU 机器上帧率会更高；脚本支持 `--url` 录别处的页面，但浏览器仍是本机的。
- `site/replay` 两个提交的作者是原作者身份，合入前照约定由统筹统一。
- 老访客已有的家目录不会自动把演示程序收进“示例”（只对新家目录做，不动用户数据）。
