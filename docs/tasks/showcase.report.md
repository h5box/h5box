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
| `d2777360` | `docs/desktop.md` 演示站一节加三条（示例文件夹、回放栏、录制模式）；报告初版 |
| 本提交 | 按统筹更正：回放栏退回 `site/replay` 原样，只留录制模式与两处小修（见下“回放栏的改动”）；视频重录；手册与报告同改 |

- **回放栏退回原样**（统筹 12-12 更正：用户觉得 `site/replay` 的右栏好看，丑的是事例内容）：配色（`#1c1c1e` 那套，深浅随系统）、布局、宽 380、窄屏 44px 竖条、步骤折成行的结构都和 `site/replay` 一样；我中间改过的蓝紫配色、输入框打字、每调用一张卡都撤了。录视频时让浏览器用深色（录制脚本设 `colorScheme: 'dark'`）。
- **回放栏的改动**（逐条，`git diff f0bcdb3c -- demo/replay/index.ts`）：
  1. 录制时字号不小于 16 px：正文 17px、步骤行 16px、命令与输出 15.5px（等宽字的 15.5px 与正文 16px 同宽），步骤状态图标 18px、行间距加大、栏宽 480。
  2. 工具卡的展开与运行状态看得清：脚本里标了 `show` 的步骤（看数据、pandas 汇总、`rm` 那步）完成后自动展开输出；录制时只展开输出、命令点一下才出；步骤头的文字用次级色而不是三级灰。首页也自动展开这几步（含命令）。
  3. 用户 12-12 中途的意见：不出现“第 N 集”（原样本来就没有；题卡与参数也不用集数，`?record=` 用脚本 id）；栏头标题从“AI 回放”改成“AI 助手”、去掉副标题，“回放 · 没接模型，每一步都在你的浏览器里真跑”挪到栏底一行 11px 小字（录制时 13px）。这条是用户本人的要求，超出统筹限定的两点，一并列出。
  4. 录制模式本身：收起按钮、“全部回放”、底部播放控制在录制时不显示；访客动桌面暂停的监听在录制时不挂。
- **录制模式** `?record=report&lang=zh|en`：家目录在内存、不挂卷，桌面只留这段用到的“表格”“演示”，回放就在桌面上做（产出的文件成图标；检查点盖得到）。幕布后预热（Python 导入 pandas 与 matplotlib，两个程序各起一次再关，再摆好文件），出“就绪”按钮；点了：题卡 2.2 s → 回放 → 停 1.5 s → 片尾（字标、定位语、h5box.dev）。幕布、就绪、题卡、片尾都用右栏的深色（`#1c1c1e` 底、`#ececea` 字、就绪按钮同栏里的主按钮）。`<html data-replay>` 报阶段、`data-replay-done` 报完成的调用数，给录制脚本用。
- **节奏一样**：每个调用至少占 `hold`（按录制负载下的实测定）；英文字符约为中文 3 倍，按 2.8 倍速打，一句话用时相当。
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
| 首页原有步骤 | `STEP_FILES=99-desktop-page.mjs`（回放栏退回原样后的最终树）：`18 passed, 0 failed`（含改过的“跟随窗口”一步） |
| 单测 | `npm run test:unit` 2110 个：2108 过、1 失败——`wall-clock.test.ts` 查出录制脚本用了 `Date.now()`，改成 `performance.now()` 后该文件过（最终树上 `wall-clock`/`regress`/`desktop` 三个文件 88 过）；相关的 `desktop`/`shell-files`/`shell-place`/`agent-desktop` 四个文件 145 过；新单测“一层算、两层不算”在改 `apps.ts` 前失败、改后过；`desktop.js` gzip 仍在 28 450 B 内 |
| 首页 1440x900 与手机竖屏 | 截图（工作站 `homepage/`）：1440 下栏宽 380 在屏幕右侧，手机竖屏栏收成 44px 竖条，无滚动条 |
| `pack-pages.mjs` | `node scripts/pack-pages.mjs --image-base https://images.example.invalid` → `site-dist/: 93 files, 10.9 MiB`，两个镜像走 302；把镜像硬链进 `site-dist/`、`scripts/serve.mjs --root site-dist` 起站，最终两段视频就是从这个打包站点录的（中英都放完到片尾） |

### 视频与节奏

最终版（回放栏退回原样后，同一构建、从打包站点、深色录；工作站上放这一组）：

| 文件 | 时长 | 字节 | sha256 |
| --- | --: | --: | --- |
| `report-zh.mp4` | 45.4 s | 2 036 015 | `2299536f7c186a15b18518d598ac17da0b7553824feb94ceaf23b1cdebbec22d` |
| `report-en.mp4` | 45.3 s | 2 221 008 | `d2d1fe77815f240e1ba7037356195528dc9bc98dbebdad163f3dc08e844d885b` |

1920×1080、H.264、30 fps；含开头 0.5 s 与片尾约 4 s（片尾在 ~41.3 s 出现）。回放本身（点“就绪”到最后一句打完）约 39 s。

节奏：中英各连录两遍（a、b），关键帧时间（点“就绪”后的秒数；stepN 是第 N 个调用完成后 0.6 s）：

| 帧 | zh a | zh b | en a | en b |
| --- | --: | --: | --: | --: |
| 00-title | 1.21 | 1.21 | 1.21 | 1.21 |
| 01-step1 看数据 | 3.93 | 3.94 | 4.01 | 4.01 |
| 02-step2 pandas | 8.98 | 9.12 | 9.25 | 9.13 |
| 03-step3 matplotlib | 15.34 | 15.99 | 15.23 | 16.07 |
| 06-step6 表格加合计 | 21.80 | 21.91 | 21.99 | 22.22 |
| 08-step8 演示成页 | 27.36 | 27.76 | 27.81 | 28.14 |
| 11-step11 rm 后（桌面空） | 31.87 | 31.82 | 32.06 | 32.09 |
| 12-step12 回滚后 | 34.80 | 34.78 | 34.90 | 34.92 |
| 14-step14 重开汇报 | 38.42 | 38.42 | 38.72 | 38.30 |
| 15-end | 42.80 | 42.83 | 42.74 | 42.75 |

同语言两遍：matplotlib 那步差到 0.84 s（它完成的时刻随负载变，下一步的开始由 hold 拉齐），之后各帧差 ≤ 0.42 s，片尾差 ≤ 0.03 s；中英差 ≤ 0.45 s。调 hold 前，不同时段录的两遍差到 3.4 s：录制时截屏编码和盒内进程抢 CPU，pandas（空载 1.9 s、录制时 3.9 s）与 matplotlib（空载 2.9 s、录制时 6.4 s）超过了原来的 hold；提到 4.2 s、6.8 s 后才齐。代价：不录制时（首页）这两步后会多停几秒。

### 没做成的、拿不准的

- 回滚后第一条命令的输出里有工具包如实附的一段英文说明（shell 被回滚结束、已换新 shell）。数据不改，所以那一步（`ls`）不自动展开；文件回来靠桌面图标重现和重开汇报来证明。
- 浏览器道（Firefox、整套 Chromium）没在本机跑，按约定由统筹在工作站跑。集成测试没在本机跑（推送后 Actions 跑）。
- 视频在容器的无头 Chromium（SwiftShader）里录，GPU 机器上帧率会更高；脚本支持 `--url` 录别处的页面，但浏览器仍是本机的。
- `site/replay` 两个提交的作者是原作者身份，合入前照约定由统筹统一。
- 老访客已有的家目录不会自动把演示程序收进“示例”（只对新家目录做，不动用户数据）。
