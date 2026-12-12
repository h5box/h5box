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

## 第 2 段：开发者工作流、桌面办公（12-12）

`git merge origin/main`（到 `7318eaaa`，无冲突）后做。提交 `b985b4f6`（盒内浏览器开网址）、`33524189`（两段回放、录制、端到端）。

### 两段回放

- **开发者**（`?record=dev`，“一个小网页，从建项目到提交”）：用户要番茄钟小网页 → `mkdir pomodoro && git init` → heredoc 写 `index.html`/`style.css`/`app.js`（主色一个 CSS 变量）→ `python3 -m http.server 8000` 后台起、`curl` 等到 `HTTP/1.0 200 OK` → `h5box-chrome http://localhost:8000` 盒里的浏览器打开预览 → 提交第一版 → 用户追问“颜色换成绿色吧”→ `sed` 改主色、`git diff` → 再 `h5box-chrome` 同址（同一标签页重载，红变绿）→ 提交，`git log` 两条。全程只用镜像里的 git、python3、curl，不碰外网。
- **办公**（`?record=office`，“一张产品图，变成一页 PDF”）：摆好产品图和卖点 → Pillow 量出 1200×900、平均亮度 61 → “图像编辑”打开 → `photocraft ctl` 色阶（白场 205、gamma 1.7）+ 自然饱和度 25、另存 JPEG，亮度 61 → 120 → “演示”打开，`deckcraft ctl` 新建、标题、插调亮的图、卖点成项目符号、存 `.pptx` → `file.export` 出 PDF → “PDF”打开。
- **没有换掉的步骤**：任务书第 4 集每一步都做成了。两处说明：产品图不是照片，是 numpy/Pillow 现画的（不往仓库塞图片；钢杯木盖、偏暗偏冷，回放开始前在目录里跑 2 s 左右）；“图像编辑”在录制时开了 GPU 通路（见下）。
- 回放脚本加了三样（`scripts.ts`）：`user` 步（对话中途用户追问，像真对话）、`setup`（写完 `files` 后在目录里跑的命令，造非文本文件）、`clean`（每次放之前停掉上次留下的服务）。每次放前还会关掉上次开的窗口（首页第一次放不动访客的窗口）。

### 改到的非回放代码

- `src/browser/host.ts`：`h5box-chrome <网址>`（非管道）原先只开浏览器窗口、丢掉网址，等到宿主关会话才返回。现在如真 Chrome：在窗口里开标签页，命令随即返回 0，标签页留着；同址（含正在去的）已开就切过去并重载。网址参数本来就由 `src/shared` 的 `parseChromeArgs` 解析好，没改 `src/shared`。单测一条（首开、同址带尾斜杠再开只重载）。
- **“图像编辑”的 CPU 弹框，两个原因**：
  1. 预热时起一次程序再 `kill`，正赶上它启动没完（`~/.config/photocraft/gpu-starting.json` 还在），下次启动日志 “the previous start didn't finish … using cpu”，弹“已切换到 CPU 渲染”。改为预热按关闭按钮关窗（`display.close`）、等进程退了再 `kill` 兜底；实测关后标记不留。
  2. 无显卡的无头浏览器（SwiftShader）本来就会让它走 CPU 路径并弹框（`docs/toolchain-rust.md` 的保护）。录制模式下 `demo/desktop.ts` 在列应用前往家目录写一份 `Exec=env PHOTOCRAFT_FORCE_GPU=1 …` 的桌面条目（家目录是内存的，不留）。`box.env`、`attach` 的 `desktop.env` 都到不了 agent 的 `launch`，所以用桌面条目。首页不动：真显卡没有弹框；无头浏览器的首页放这段会弹框，但 `ctl` 照样走通。
- 录制和端到端里的一条 502：桌面页第一次开盒里网页时探一下 `/__portal__/<box>/1/`（端口 1 没人听）判断浏览器能否把盒里页面隔开（`keptApart`），502 是预期答复。`record-replay.mjs` 和端到端只把这一条从报错里去掉（按出错地址认）。

### 验收

| 条目 | 结果 |
| --- | --- |
| affected 计划 | typecheck 全、unit 8、integration 2、e2e chromium/firefox 各 68 个步骤文件（`host.ts` 在 `browser.host.js` 里）、noapps 1。浏览器道请统筹在工作站跑 |
| 本机跑的 | `tsc --noEmit` 过；unit 8 个文件中 `browser`+`regress*` 116 过、其余 6 个 57 过；integration `npm-build`、`pack-dist` 5 过 |
| 端到端 | `STEP_FILES=99-desktop-replay.mjs`（Chromium 158）：9 过 0 败，新增两步：录制 `dev`（中文）8 个调用全 done、`HTTP/1.0 200 OK`、两条提交、`style.css` 是绿色、浏览器窗口标题“番茄钟”、无报错；录制 `office`（中文）8 个调用全 done、亮度前 <70 后 >100、调亮图/pptx/pdf 都在、PDF 窗口开着、无报错。原有的报告录制中英、首页播放、1440x900 与 390x844 无滚动条仍过 |
| 首页 | `STEP_FILES=99-desktop-page.mjs`：18 过 0 败 |

### 视频（工作站 `~/h5box-toolchain/w317-showcase/`，`SHA256SUMS` 已重算，86 个文件全 OK）

| 文件 | 时长 | 字节 | sha256 |
| --- | --: | --: | --- |
| `dev-zh.mp4` | 30.5 s | 1 112 547 | `a26c5c08f81b97fbde169de679203bb8b06f88c939405bcf083f474d4cf1558f` |
| `dev-en.mp4` | 31.4 s | 1 142 807 | `f9afe9684b99cb89aaed8a2bc606ace2501afeea8c4a88424a2d7a4f1a1335e1` |
| `office-zh.mp4` | 31.6 s | 1 369 479 | `8b292a93ad0e84cc6f582984b79ce4728d2b8cfc0bd288f706aa19010b102072` |
| `office-en.mp4` | 31.5 s | 1 412 428 | `90993af51f3629968076d278dbdddc55cbafc3bcee67ab57524f36602b7e961d` |

关键帧在同名目录（`frames.txt` 记时间）。1920×1080、H.264、30 fps、深色，与第 1 段同一录法；含片尾约 4 s。片尾出现时刻：dev 中 27.9 / 英 28.7 s，office 中 29.0 / 英 28.9 s。

### 拿不准的

- 两段约 31 s，在 30–45 s 的下沿；要长一点可加 hold（每步多停）或加一步（如开发段再点一下“开始”看倒计时走），看用户意见。
- 浏览器道（Firefox、整套 Chromium）没在本机跑。
