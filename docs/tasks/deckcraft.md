# 任务书：演示程序 DeckCraft 进盒子，并做简体中文

> 12-06 用户定：把 DeckCraft 做成盒里的“演示”，与“文档”（WordCraft）、“表格”（GridCraft）并列。
> DeckCraft 是 storytold 家的演示程序，仓库 `storytold/slidecraft`。它没有简体中文，要汉化。
> 共用规矩见 [README.md](README.md)。工作站目录 `w68-deckcraft`，分支 `task/deckcraft`，报告 `docs/tasks/deckcraft.report.md`。

## 目标

1. **盒里能跑 DeckCraft 0.20.0 的桌面版**：只出一个程序 `deckcraft.wasm`，桌面版、命令行与 `ctl` 合在一起，做法与 GridCraft 同形。
2. **简体中文界面**：系统语言是 `zh_CN.UTF-8` 时，菜单、功能区、对话框、提示与状态栏都是中文；术语与 PowerPoint 简体中文版一致。
3. **体积与性能优先**：产物尽量小，启动快，静止时不重画。

## 已知情况（主会话 12-06 读过源码）

**版本与界面**
- 钉标签 `v0.20.0`，即 `99f845c691382f9d6e38d224cd19b617ac49096d`（2026-11-29）。上游主干每天都有提交，我们不追主干。
- eframe 0.37，与 WordCraft、GridCraft 同一家的 egui、winit 分叉，以锁文件为准。
- 幻灯片用 CPU 画：`crates/render` 用的是 vello_cpu。
- 源码里 wgpu 只出现在 `apps/deckcraft/src/main.rs`（eframe 的后端）和网页版。
- 另有：声音 `cpal`、检查更新 `craft-update`、`--control <端口>` 的 JSON 控制口，以及单独的 `deckcraft-cli`（含 `mcp`）。

**翻译机制**
- 界面文字是代码里的英文字面量，绘制时经 `tl!` 到共用翻译库 `storytold/craft-i18n` 去查。
- 查的是 `locales/<语言>/common.tsv` 与 `deckcraft.tsv`，版本钉在仓库根的 `craft-i18n.rev`。
- `crates/ui-egui/src/i18n.rs` 的 `LANGUAGES` 在主干（12-05）上只有 `en`、`de`。
- 上游自己说仍是英文的几处：渲染器画的占位提示、引擎的状态消息、部分对话框的选项列表。见仓库的 `docs/localization-parity.md`。

**craft-i18n 主干（12-04）的现状**
- `zh-hans` 有 `common.tsv`（1,273 行），也有 WordCraft 等程序的表，但**没有 `deckcraft.tsv`**。
- 别的语言的 `deckcraft.tsv`：`de` 1,105 行，`ru` 1,253 行。
- 加一种语言的做法见它的 `docs/catalog-format.md`、`docs/integration.md`、`GLOSSARY.md`，以及 `tools/sync_app.py`、`tools/new_locale.py`。

## 先读

- `AGENTS.md`（整份）、[README.md](README.md)。
- [toolchain-rust.md](../toolchain-rust.md)：
  - GridCraft 一节：`build-craft.sh` 的泛化、补丁清单与验证。
  - WordCraft 一节里讲翻译和字体的部分：`CRAFT_LOCALES`、`CRAFT_I18N_PATCHES`、界面字体。
- [gridcraft-explore.md](../gridcraft-explore.md)。
- [craft-onebin.md](../craft-onebin.md)：一个程序，`ctl` 走 Unix 套接字。
- [desktop.md](../desktop.md)：程序的登记与图标。
- [images.md](../images.md)：`--programs` 与依赖的两张表。
- 代码与测试：
  - `tools/toolchain/rust/craft/gridcraft.env`、`wordcraft.env`
  - `tools/toolchain/rust/patches/gridcraft-*.patch`
  - `tools/toolchain/desktop/gridcraft.*`
  - `tools/mkrootfs.mjs`
  - `tests/integration/gridcraft*.ts`
  - `tests/e2e/steps/99-display-gridcraft.mjs`、`tests/e2e/office-chooser.mjs`

## 要做

分两段。每段做完都更新报告并推送。

### 第一段：编出来，做中文

**1. 配方与补丁**

写 `tools/toolchain/rust/craft/deckcraft.env`，钉 `v0.20.0`。补丁放 `tools/toolchain/rust/patches/deckcraft-*.patch`，照 GridCraft 的写；已有的补丁能复用就复用。

- **绘制**：eframe 改用 `glow` + `wayland`，去掉 `wgpu`、`accesskit`、`x11`。
- **合成一个程序**：
  - 把 `deckcraft-cli`（含 `mcp`）合进 `deckcraft`。
  - 控制口改走每个进程自己的 Unix 套接字和 `ctl` 子命令，与 `gridcraft-one-program.patch` 同形。
  - 盒里不开 TCP 控制口。
- **关掉盒里用不上的**：
  - 检查更新，以及其他要联网的服务。
  - 声音（`cpal`）：盒里没有 ALSA。带声音的幻灯片照常显示，只是不出声。
- **文件选择框**：走 `craft-dialogs` 和盒里的 portal，同 GridCraft。
- **名字与图标**：
  - 界面名在简中是“演示”，其余语言是 `Presentations`。
  - 自己画窗口图标 `tools/toolchain/desktop/deckcraft.svg` 与 `deckcraft-256.png`，风格同 `gridcraft.*`。产物里不放上游的图标和商标字样。
  - 桌面条目 `deckcraft.desktop`：`Name=Presentations`、`Name[zh_CN]=演示`。
- **字体**：中文界面和幻灯片里的中文，都用镜像已有的 `fonts-noto-sans-sc`、`fonts-office` 字体层，不内嵌中文字体（同 GridCraft）。
  核对 `crates/fonts` 的后备字体表在盒里能找到 Noto Sans SC。
- **体积**：`opt-level=z`、fat LTO、1 个 codegen unit。能关的默认特性都关掉。

**2. 简体中文**

- **补齐 deckcraft.tsv**：
  - 用 craft-i18n 的工具（如 `tools/sync_app.py`），从 `v0.20.0` 的源码取出 DeckCraft 要查的全部英文。
  - 写出 `locales/zh-hans/deckcraft.tsv`，做成补丁 `deckcraft-i18n-zh-hans.patch`，经 `CRAFT_I18N_PATCHES` 打到钉住的 craft-i18n 上。
  - DeckCraft 用到、而 zh-hans 的 `common.tsv` 里缺的，也补上。
- **启用中文**：补丁把 `zh-hans` 加进 `LANGUAGES`，界面跟随系统语言。设置里的“界面语言”能选“简体中文”。
- **译法**：
  - 照 PowerPoint 简体中文版：演示文稿、幻灯片、版式、母版、主题、切换、动画、幻灯片放映、备注、大纲、开始、插入、设计、审阅、视图……
  - 也参照 craft-i18n 的 `GLOSSARY.md`。同一个英文在 zh-hans 的 `common.tsv`、`wordcraft.tsv` 里已有译法的，用一样的。
  - 书面语，简短，不要翻译腔。
  - `{名字}` 占位、`\n` 等转义、`@plural`、`@id` 这些都照 `docs/catalog-format.md`。
- **上游说仍是英文的那几处**（占位提示、状态消息、选项列表）：
  - 改动小的就做，比如给字面量套上 `tl!` 再加进表。“单击此处添加标题”这类占位提示最显眼，优先。
  - 要动结构才能做的，写进报告。
- **验收**：
  - 工具报告缺的条数为 0，DeckCraft 启动日志里没有 `interface catalogs:` 报缺。
  - 占位与转义逐条对得上。
  - 在 Linux 原生版（无头 sway，同 GridCraft 的验证）设 `LANG=zh_CN.UTF-8` 截图，截这些：开始界面、功能区的每个选项卡、文件菜单、另存为、插入图片/表格/形状、幻灯片放映、设置。

**3. 实编**

在工作站用 `build-craft.sh` 实编，再用 `tools/prepare-wasm.mjs` 预处理。记下原始、gzip、brotli 三种字节数。

### 第二段：进盒子，测试

1. **新程序包** `~/h5box-toolchain/w10/apps-sc3b-deck.tgz`：在 `apps-sc3a-spawn.tgz` 基础上加 `deckcraft.wasm`。**不覆盖 `w10/` 里已有的包。**
2. **镜像与桌面**：`tools/mkrootfs.mjs` 的两张表加 `deckcraft.wasm`，字体层同 GridCraft；照 [desktop.md](../desktop.md) 在桌面登记它。
3. **测试**（照 GridCraft 写）：
   - 集成测试：
     - 命令行新建、写入、读回 `.pptx`。
     - `ctl` 改一页后保存。
     - 中文文字往返。
   - e2e，Chromium 与 Firefox 都跑：
     - 起“演示”，首帧是中文界面。
     - 打开 `.pptx`、编辑、保存。
     - 静止时不换帧。
   - `office-chooser`、`rootfs`、`desktop` 的测试跟着改。
4. **回归**：
   - 照 README“兼容道”环境的第 1–4 步建树，用 `w11-regress/regress.sh` 跑计划里的道，新包经 `H5BOX_APPS=` 指过去。
   - 旧包 `apps-sc3a-spawn.tgz` 也跑一遍，确认没有 `deckcraft.wasm` 时什么都不坏。
5. **文档**：
   - [toolchain-rust.md](../toolchain-rust.md) 加 DeckCraft 一节：钉住的版本、补丁清单、编法、数字。
   - `docs/status.md`、`docs/desktop.md`、`docs/images.md`、`docs/third-party-programs.md` 跟着改。

## 报告里要有的数字

- **体积**：`deckcraft.wasm` 的原始、gzip、brotli 字节数。对照 `apps-sc3a-spawn.tgz` 里的 `gridcraft.wasm`、`wordcraft.wasm`。
- **速度与内存**（Chromium 与 Firefox）：
  - 从点图标到首帧的时间。
  - 首帧后静止 10 秒里的换帧数。
  - 打开一份 20 页 `.pptx` 的时间。
  - 内存。
- **简中**：条数，缺的条数，仍是英文的地方逐条列出。

## 不做

- 内核（`src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`）、`tools/release/`、`.github/` 不改。要改它们才能做成的，写进报告。
- 不给上游（slidecraft、craft-i18n）发 issue 或 PR。译文只进我们的补丁。
- 重功能（视频导出、旧 `.ppt` 写出之类）：上游有就保留，不为它们加补丁。要是很占体积、又能用特性关掉，在报告里写出能省多少，由主会话定。

## 交付

照 README。产物放 `~/h5box-toolchain/w68-deckcraft/out/`，附 `SHA256SUMS`：
- `deckcraft.wasm`（预处理前和预处理后）
- 新程序包
- 截图

截图也放进仓库：`docs/deckcraft-*.png`，挑 2–3 张，每张 300 KB 以内。
