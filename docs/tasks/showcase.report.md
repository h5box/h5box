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
| `1bf1910c` 等 | 按统筹更正：回放栏退回 `site/replay` 原样，只留录制模式与两处小修（见下“回放栏的改动”）；视频重录；手册与报告同改 |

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

用户 12-12 定：中文“浏览器标签页里的 Linux 电脑”，英文“A Linux computer in a browser tab”，中英一致、不加后半句（`demo/replay/index.ts` 的 `tagline`）。

### 验收

| 条目 | 结果 |
| --- | --- |
| `npm run regress` affected 计划 | 计划：typecheck 全、unit 23 个、integration 129 个（`src/display/apps.ts` 被广泛导入）、e2e chromium 与 firefox 全套（改了 `scripts/build.mjs`）、e2e-noapps 两个步骤文件。类型检查、单测、集成由推送触发的 GitHub Actions 跑；浏览器道由统筹在工作站跑。本机跑了：`tsc --noEmit` 过；`npm run test:unit` 结果见下；`regress.test.ts` 53 过（新增文件都有规则覆盖） |
| 新回放的端到端步骤 | `STEP_FILES=99-desktop-replay.mjs node tests/e2e/run.mjs`（Chromium 158，本机，最终树）：`7 passed, 0 failed`——录制模式中英各一遍（就绪 → 14 个调用全部 done → 片尾；pandas 输出含“一季度合计 1151 万元”/“Q1 total: $1151k”；`rm` 那步输出 `total 0`；回滚后桌面文件都在、汇报窗口开着；页面无报错）、首页从卡片播放到完、`/opt/replay/report.pptx` 在、桌面有“示例”无“齿轮”、1440x900 与 390x844 无滚动条 |
| 首页原有步骤 | `STEP_FILES=99-desktop-page.mjs`（回放栏退回原样后的最终树）：`18 passed, 0 failed`（含改过的“跟随窗口”一步） |
| 单测 | `npm run test:unit` 2110 个：2108 过、1 失败——`wall-clock.test.ts` 查出录制脚本用了 `Date.now()`，改成 `performance.now()` 后该文件过（最终树上 `wall-clock`/`regress`/`desktop` 三个文件 88 过）；相关的 `desktop`/`shell-files`/`shell-place`/`agent-desktop` 四个文件 145 过；新单测“一层算、两层不算”在改 `apps.ts` 前失败、改后过；`desktop.js` gzip 仍在 28 450 B 内 |
| 首页 1440x900 与手机竖屏 | 截图（工作站 `homepage/`）：1440 下栏宽 380 在屏幕右侧，手机竖屏栏收成 44px 竖条，无滚动条 |
| `pack-pages.mjs` | `node scripts/pack-pages.mjs --image-base https://images.example.invalid` → `site-dist/: 93 files, 10.9 MiB`，两个镜像走 302；把镜像硬链进 `site-dist/`、`scripts/serve.mjs --root site-dist` 起站，最终两段视频就是从这个打包站点录的（中英都放完到片尾） |

### Firefox 门槛（工作站浏览器道之后）

统筹在工作站跑 `1bf1910c` 的 affected：Chromium 598/0、noapps 18/0 过，Firefox 368 过 13 败。

**99-desktop-replay 三条（必修）**
- 根因：失败时把回放与内核的 `console.warn` 收进报错后（`58b32557`），工作站 Firefox 报 `[kernel] gpu: this browser has no WebGL 2 in a worker`，接着 `gridcraft.desktop … quit before it showed a window … InitializationFailed`（EGL 12289）。表格（gridcraft）开窗前就初始化 GL 失败：录制模式卡在预热（预热会先起一次表格），首页卡在第 6 步（表格的 `ctl` 等不到窗口）。
- 这是 Playwright 无头 Firefox 没有 X 显示时的环境限制，`docs/gui.md`“无头测试环境坑”有记：真 Firefox 有显示就有 Worker 里的 WebGL 2；`99-display-gridcraft`、`99-display-egui` 都是自起 Xvfb 的 Firefox 来跑。
- 改法（`bc81c189`）：
  - 页面：脚本标 `gl: true` 的回放，先在 Worker 里试一下 `OffscreenCanvas` 的 `webgl2`；没有就把卡片置灰，写上原因（“这个浏览器放不了这一段：‘表格’‘演示’要在后台线程里用 WebGL 2 画，这里没有……”），点了不放，不再放到一半才失败。本机用 `--disable-gpu --disable-software-rasterizer` 起 Chromium（Worker 里没有 WebGL 2）验过：卡片置灰、带说明、页面无报错。
  - 测试：Worker 里没有 WebGL 2 时，先验首页的置灰说明；Firefox 再照 `99-display-gridcraft` 用 `firefoxWithGl()`（自带 Xvfb）跑三条回放；别的引擎带理由跳过。
- 结果：工作站 Firefox 道只跑这五个文件（`bc81c189`），`results/showcase-fix-bc81c189-1212-171834`：44 过 0 败。回放五条全过：无 WebGL 时首页置灰并说明、录制模式中文 48.2 s 与英文 46.9 s、首页从卡片放到完、1440/竖屏布局。本机 Chromium（有 WebGL）7 过 0 败。

**92-display-foot、56-lite、99-display-webwin、87-host-commands（核对）**
- 在工作站只跑这几个文件、Firefox 道、同一程序包（默认 `apps-sc3s2-llama`）对照：
  - main `f03318d0`：`results/showcase-main-f03318d0-1212-171444`，39 过 0 败。
  - 本分支 `58b32557`：`results/showcase-diag-58b32557-1212-170714`，这四个文件全过；只有回放三条失败（上面的根因）。
  - 本分支 `bc81c189`：`results/showcase-fix-bc81c189-1212-171834`，这四个文件又全过一遍。
- 结论：两棵树单跑都过，不是 `src/display/apps.ts`、`desktop.ts`、`demo/desktop.ts` 或布局引起的；整道 5 片同跑时才失败，是负载下的时序问题（56-lite 的“160 ms”是流畅度计时，92-display-foot 是颜色取样）。
- 78-dl、77-rust、46-wheels 页面崩溃是缺口 9，按统筹说的不管。

### 视频与节奏

最终版（回放栏退回原样、定位语定稿后，同一构建、从打包站点、深色录；工作站上放这一组）：

| 文件 | 时长 | 字节 | sha256 |
| --- | --: | --: | --- |
| `report-zh.mp4` | 45.4 s | 2 075 468 | `f96d8c30db82022789dfb5ed339aeae8a6f818f7e0806f27f5fa07154953ed51` |
| `report-en.mp4` | 45.4 s | 2 272 238 | `a88a93c30ef5295672e72e2234b78a290cbe6ec731bc249503a8a07873d52e2e` |

1920×1080、H.264、30 fps；含开头 0.5 s 与片尾约 4 s（片尾在 ~41.3 s 出现）。回放本身（点“就绪”到最后一句打完）约 39 s。

节奏（定位语定稿前的同一套回放，中英各连录两遍 a、b；定稿后重录的两版片尾在 42.81 / 42.84 s）：关键帧时间（点“就绪”后的秒数；stepN 是第 N 个调用完成后 0.6 s）：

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

## 第 2 段：真 AI 录轨迹，换掉第 1 集（12-12）

合进 main `4d96f667` 后做。撤 Vulkan 入口单独一笔 `e643441c`；录轨迹、转换、数据 `24a159bf`；轨迹与新回放 `7c6bc333`（之后 `5e96cab1`、`20561e00` 补端到端与回归规则）；统筹审查后返工一轮，见本段末“返工”。

### 作废的旧第 2 段

开发者、办公两集（`33524189`）按统筹 12-12 的话作废：脚本、端到端两步，以及只为它们加的 `user` 步、`setup`、`clean`、
录制时“图像编辑”强制 GPU 的桌面条目，已在 `24a159bf` 撤掉。工作站上那 4 个视频不再用。留下、可单独用的：

- `b985b4f6`：盒内 `h5box-chrome <网址>`（非管道）如真 Chrome，在标签页打开后命令立即返回 0；同址再开只重载。单测覆盖。
- 预热时程序按关闭按钮关（`display.close`，等它退出再 `kill` 兜底）：直接杀会赶上启动没完，“图像编辑”下次当作 GPU 崩溃，退 CPU 并弹框。
- 录制与端到端把页面隔离探测（`keptApart`，`/__portal__/<box>/1/` 的 502）从报错里去掉。

### 录轨迹与转回放

- `scripts/record-agent.mjs`：桌面页开在 `?record=<id>&lang=<zh|en>&agent`，预热、摆好数据后停在 `data-replay=agent`。
  agent 循环走 OpenAI 兼容 Chat Completions；工具就是页面里 `h5box/agent` 的那套（bash、文件、桌面，不含检查点），
  每个调用要求带 `title`（步骤名，调用前去掉）；系统提示是几句通用要求加盒子自带的 `/etc/h5box/agent.md`。
  模型只读文字：截图不发给它（系统提示里说明）。轨迹每轮落盘：模型的话、推理、调用参数、工具真实输出、耗时、用量。
  密钥只从 `--key-file` 读、只进请求头；打印、轨迹、报错在输出前都剔除。端到端里用本机假模型跑通一轮，并核对轨迹里没有密钥。
- `scripts/trail-to-replay.mjs`：中英两份轨迹，按 `<id>.edit.json` 整理，生成 `demo/replay/trails/<id>.ts`。
  - 允许：去掉调用（必须写理由）、润色模型说过的话（不得出现原话里没有的数字）、改标题（同样不得加数字）、
    `hold`（大于 0 的毫秒数）、展开、`bind`（模型从某步输出读到、写进后面参数的值，如进程号：回放时从同一步当时的输出取）。
  - 转换器拒绝（抛错）：去掉模型跑失败的调用；给模型没说话的轮加话（等于加一步）；`drop`、`title`、`hold`、`show`
    用轮号而不是“轮.调用”、`say` 用调用号；`hold` 不大于 0；润色或标题里出现原话没有的数字；未知的整理项。加调用、改参数、改输出没有任何整理项能做到。
    目录 `/root/Desktop` 换成 `{{dir}}` 是转换器自己做的，也列进整理。
  - 模型跑失败的调用（工具报错，或 bash 退出码非 0）保留，标 `fails`：显示失败，接着放。
  - 每处整理逐条打印，原样抄在下面“整理”里；单测核对入库的 `trails/gdp.ts` 与轨迹加整理重新生成的逐字相同。

### 数据与问题

- **数据**：世界银行 WDI 人均 GDP（`NY.GDP.PCAP.KD`，2015 年不变价美元，1960–2025）。官网“下载 CSV”包里的两个文件原样放进
  `demo/replay-data/wdi/`（sha256 见目录 README）。CC BY 4.0，栏底小字和 README 写出处与许可。
  选它的理由：权威、人人能下到同一份，中英同一份；文件是真实的“脏”样子（前 4 行说明、宽表、夹着地区与收入组汇总行，
  要靠 Metadata 区分）；300 KB，盒里几秒算完。
- **问题**（中）：“这是我从世界银行下载的人均 GDP 数据。过去 30 年哪些国家人均 GDP 涨得最快？中国排第几？出一张图、三条结论，
  用‘演示’做成一页幻灯片。”英文同义。

### 轨迹

统筹在工作站真跑（检出 `9ef87f6f`，程序包 `apps-sc3s2-llama`，0–15 号核），中英各一份，放在
`demo/replay/trails/gdp.{zh,en}.json`：除去掉记模型名的 `model` 一项外与工作站原件相同（`record-agent.mjs` 也不再把它写进轨迹，
只打印到控制台）。另有一份换小模型的试跑只作参考，没用。

| | 轮 | 调用 | 失败 | token | 回放保留 |
| --- | --- | --- | --- | --- | --- |
| 中 | 36 | 35 | 3 | 98.2 万 | 34 调用（失败 3 个照放） |
| 英 | 24 | 27 | 0 | 65.1 万 | 27 调用，全部 |

**两版口径不同，不统一**：中文取 1995→2025，182 国；英文取 1994→2024，“189 economies”。这是两次跑模型各自的选择，
统一就得改参数和输出，回放就不再是模型的真跑。英文自己写明理由“2025 列还不全”，对着原数据属实：
有地区归属的 217 个国家里，2024 年有值 199 个，2025 年只有 186 个。端到端各按各的轨迹核对。

对原数据核对（只算 Metadata 里有 Region 的国家）：
- 中 1995→2025：182 国。圭亚那 11.83 倍第 1；中国 8.93 倍第 2（1545→13793 美元，年均 7.57%）；赤道几内亚 7.29 倍第 3。与模型一致。
- 英 1994→2024：两端都有值的正好 189 个，汇总行全部去掉了，189 不是模型的错。中国第 2，9.3 倍（1407→13119 美元）；
  圭亚那 10.4 倍第 1。与模型一致。

### 整理（转换器原样输出）

中（34/35 调用，3 个失败）：
- 参数里的 `/root/Desktop` 换成 `{{dir}}`（14 个调用：1.1、2.1、3.1、4.1、5.1、6.1、7.1、15.1、16.1、21.1、27.1、28.1、33.1、35.1）：
  模型在这个目录里做；回放在页面给的目录里做（首页是 `/opt/replay`）。
- 18.1 起参数里的 `deckcraft/control-56.sock` 换成 `deckcraft/control-{{pid}}.sock`：模型从这一步的输出读到 56 后写进后面的调用；
  回放时取同一步当时输出里的值（进程号每次不同，不换则回放连不上“演示”）。
- 29.1 去掉 bash「检查幻灯片元素坐标与文字」：没给出要找的坐标：`document.inspect` 只列出文档的版式、媒体与幻灯片，
  没有形状的位置；模型接着去找、改用 `slide.inspect`（30.1、31.1）。
- 36 措辞：“完成了。我做的东西都在桌面上，演示（deckc…” → “完成了。演示（deckc…”
- 36 措辞：“…增长 7.6%，翻了约 8.9 倍。” → “…增长 7.6%，是 1995 年的约 8.9 倍。”（“翻 n 倍”误用，数字不变）
- 36 措辞：“…增长 8.6%，涨了近 12 倍。” → “…增长 8.6%，是 1995 年的近 12 倍。”（同上）
- 36 措辞：“成品文件（在 /root/Desktop）：” → “成品文件：”（回放在别的目录里跑，路径不对）

英（27/27 调用，0 失败）：
- 参数里的 `/root/Desktop` 换成 `{{dir}}`（16 个调用：1.1、2.1、3.1、3.2、6.1、9.1、10.1、11.1、12.1、14.1、15.1、16.1、18.1、19.1、20.1、22.1）。
- 24 措辞：“…tation: /root/Desktop/GDP_Grow…” → “…tation: GDP_Grow…”（同上，路径）
- 24 措辞：“…tely as /root/Desktop/gdp_grow…” → “…tely as gdp_grow…”

没为缩短而去掉任何调用；节奏只用转换器默认的 `hold`（调用耗时 ×1.3，至少 0.8 秒）与展开（2–30 行的 bash 输出）。

### 留着的毛病（真输出，不靠剪辑盖）

- 失败照放：中 4.1 读表头 `KeyError`（文件带 BOM），5.1/6.1 改 `utf-8-sig` 修好；10.1 查 `cairosvg` 没装；
  18.1 没开文档就 `file.info`。
- 跑错但退出码 0、没标失败的：英 12.1 用了不存在的 `--out`，13.1/14.1 改对；英 18.1 把带 `slide.inspect → ` 前缀的文本
  交给 `json.tool`，错误被 `2>/dev/null` 吞掉、什么也没输出，19.1 去掉管道再看。两步照放（起初去掉了 18.1，统筹审查指出是
  跑错的调用，已恢复）。按理由给这类调用标 `fails` 放到合入后另做。
- 看图：模型只读文字，中 16.1 看图后说“图表 OK”，其实没看见；英 16 轮自己说了“since I can't see the rendered pixels”，改用数据核对。
- 中文幻灯片卡片上仍写“涨了近 12 倍”，与润色后答话里的“是 1995 年的近 12 倍”不一致：卡片是真实输出，照留。
- 超出数据的说法（数据里没有，模型自己加的）：中“靠石油开发”“主要经济体中增速第一”；
  英“lifted by oil … or post-war recovery”“the only major economy near the top”。
- 英文图把“Bosnia and Herzegovina”裁成“iosnia…”，图例压住越南的数值；中文最后一张卡片的文本框还在选中、带控制点。
  英文“演示”另弹出“Inter isn't installed…”的提示（程序自己的，字体不在盒里）。
- 关键帧不挑：录屏脚本照旧每个完成的调用后 0.6 秒截一张，上面这些都在帧里，没有为避开它们挑帧。

### 验收

| 条目 | 结果 |
| --- | --- |
| 回归计划 | `npm run regress -- --plan`：typecheck 全量、unit 9 个文件、integration 2 个、e2e chromium 与 firefox 各 68 个步骤文件、noapps 1 个，没有“未覆盖”（新增 `replay-trails` 规则：轨迹与整理只送读它们的步骤与 `trail-to-replay` 单测） |
| 本机 | 返工后：`tsc --noEmit` 过；`npm run test:unit` 全量 2120 个，2119 过、1 个原有的跳过、0 败（`trail-to-replay` 9 个）；integration `npm-build`、`pack-dist` 5 过；`npm run build` 过 |
| 端到端 | `STEP_FILES=99-desktop-replay.mjs`（Chromium 158）8 过 0 败。录制页中、英两步：每个调用的成败与模型那次一致（中 3 个失败照样失败），输出与轨迹逐条相同（只去掉时刻、进程号、`ls` 的块数与链接数），返工后重跑：中 100 秒、英 72 秒（英文 27 个调用全放，含恢复的 18.1）；首页 1440×900 从卡片放完中文版（88 秒），同样逐条核成败，`/opt/replay` 有 `人均GDP增速排名.pptx`；假模型录一轮、1440×900 与手机竖屏布局照旧过 |
| 站点包 | `pack-pages` 产物带 `replay-data/`，两个文件 sha256 与原文件一致；`replay.js` 带 gdp 的步骤 |
| Firefox | 本容器没有 Playwright 的 Firefox、不许装，`99-desktop-replay` 没能用 Firefox 跑；28.1 的放过只对工作站报出的原句离线核过。请统筹在工作站道上看 |
| 浏览器道 | 工作站 68 个步骤文件请统筹跑 |
| 名字自查 | `git grep -niE "deepseek\|qwen\|gpt-\|gemini\|kimi\|flash"`：本分支新增与改动的文件里没有；剩下的 Claude/OpenAI 是仓库原有的适配层与接口格式名。`AGENTS.md` 记忆里那条模型名来自 main `4d96f667`，main 已在 `8657e47c` 去掉，合入时随之消失 |

### 视频

本机 Chromium 渲染，1920×1080，`node scripts/record-replay.mjs --id gdp --lang <zh|en>`；放在工作站
`~/h5box-toolchain/w317-showcase/`，`SHA256SUMS` 已更新并 `sha256sum -c` 全过。旧的 `report-*`、`dev-*`、`office-*` 不再用，没删。

| 文件 | 时长 | 关键帧 |
| --- | --- | --- |
| `gdp-zh.mp4` | 104.8 秒 | `gdp-zh/`：片头、31 个完成的调用、片尾（失败的 3 个不截帧），`frames.txt` 记每帧在视频里的时刻 |
| `gdp-en.mp4` | 76.8 秒 | `gdp-en/`：片头、27 个调用、片尾 |

sha256：`gdp-zh.mp4` `1a00a4b307268e05052ff7aa5c13281a3b6a9c2f60c03136e296e32fac316711`；
`gdp-en.mp4` `ec59da527bab8f068ddd14cbfad28f94cc65c7193feb85966e61615b5a0b6107`。返工后重录（栏底许可加了链接、英 18.1 恢复），
替换了工作站上的旧文件与关键帧。中文比上一版（145.5 秒）短，节奏设置没变：两版的 `frames.txt` 里各调用间隔不同，
差在盒里命令实际跑的时间（尾段中 31 号调用在上一版 124.9 秒、这版 84.5 秒）。

中文 36 轮放完约 1 分 45 秒，没有再加 `hold` 压节奏，也没为缩短去掉调用；如嫌长，可改 `gdp.edit.json` 的 `hold`/`show` 再生成。

### 返工（统筹审查 `d66fcf04` 后）

工作站浏览器道：Chromium 462/0、noapps 3/0；Firefox 397/1，败的是 `99-desktop-replay` 中 28.1。按审查改：

- **Firefox 28.1**：`read_file` 读图时，图大于 1600×900 会被缩小、重新编码成 PNG，输出里写“scaled down to 1600x900 pixels
  (PNG, N bytes)”。N 取决于浏览器的 PNG 编码器（工作站 Firefox 202493，轨迹里的 Chromium 238171），不是盒里的结果。
  端到端的 `steady()` 只把这句里的 N 换成 `<n>`；原图大小、缩小后的尺寸仍逐字比。本容器没有 Playwright 的 Firefox、也不允许装，
  这一步没能在本机用 Firefox 跑，只用工作站报出的原句离线核过：两句归一后相同，改原图大小或尺寸仍不同。请统筹在工作站道上看。
- **转换器**：去掉跑失败的调用、给没说话的轮加话改为抛错；同时收紧：未知整理项、键的形式不对（`drop`/`title`/`hold`/`show`
  只收“轮.调用”，`say` 只收轮号）、`hold` 不大于 0、标题加了原标题没有的数字，都抛错。单测逐条 `assert.throws`。
  上面“转换器拒绝”一段按此改写。
- **英 18.1 恢复**（跑错的调用必须保留）；英文回放回到 27 个调用；重新生成 `gdp.ts`、重跑英文端到端、重录英文视频与关键帧。
- **`{{dir}}` 列进整理**：转换器把换了目录的调用逐个列进整理打印（中 14 个、英 16 个），上面“整理”照抄。
- **中 29.1 的理由**改为“没给出要找的坐标”（见上）。
- **模型名不进提交与文档**：两份入库轨迹去掉 `model` 一项（其余字节不变）；`record-agent.mjs` 不再写进轨迹，只打印到控制台；
  代码注释里的厂商名改泛称；本报告的模型与厂商名改为“模型”。`git grep -i` 自查见下“验收”。
- **栏底许可**：“CC BY 4.0”链到许可原文（新标签页打开，下划线用分隔线色，悬停加深）。样子变了，中英两段视频都重录。
- **同轮小修**：
  - 单测：`convert` 的全部输出与入库的 `gdp.ts` 逐字相同（由 `replay-trails` 规则选中）。
  - `src/browser/host.ts`：`chrome <url>` 开标签页出错时回 `error`，命令不再卡住。
  - `redact` 也剔除 JSON 字符串里转义后的密钥（单测用带引号、反斜杠的假密钥）。
  - 回归规则 `replay-data` 不再收 `.md`，交给 docs 规则。
- **不改，记在这里**：英 12.1、18.1 退出码 0，没标失败，“按理由标 `fails`”放到合入后；中文答话“是 1995 年的近 12 倍”与卡片上
  “涨了近 12 倍”不一致，卡片是真实输出，照留（见“留着的毛病”）。
