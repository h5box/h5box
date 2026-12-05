# 任务书：PDF 程序 PdfCraft 进盒子

> 12-06 用户定：把 PdfCraft（storytold 家的 PDF 程序，仓库 `storytold/pdfcraft`）也做进盒子，与“文档”“表格”“演示”并列。
> 共用规矩见 [README.md](README.md)。工作站目录 `w69-pdfcraft`，分支 `task/pdfcraft`，报告 `docs/tasks/pdfcraft.report.md`。

## 目标

1. **盒里能跑 PdfCraft 0.23.2 的桌面版**：只出一个程序 `pdfcraft.wasm`，桌面版、命令行与 `ctl` 合在一起，做法与 GridCraft 同形。
2. **简体中文界面完整**：系统语言是 `zh_CN.UTF-8` 时全中文。
3. **体积与性能优先**：PdfCraft 比别的几个大得多，这一条最要紧。

## 已知情况（主会话 12-06 读过源码）

**版本与许可**
- 钉标签 `v0.23.2`，即 `1955e56`（2026-12-02），我们不追主干。
- 许可 `MIT OR Apache-2.0`。
- eframe 0.37 开着 `wgpu` 与 `glow` 两个后端；wgpu 另外只出现在 macOS 专用的 `metal_fullscreen.rs` 和测试里。

**PDF 引擎与重依赖**
- PDF 引擎是自己的纯 Rust 实现（`crates/cos`、`render`、`engine` 等 34 个 crate），仓库里没有 C 代码。
- `vendor/` 里放了上游改过的 `winit`、`egui-wgpu`、`lopdf`、`vello_cpu` 等。
- 文字识别：`crates/ocr` 用 `ocrs` 与 `rten`，另有单独的 `pdfcraft-ocr-worker`。
- 表单脚本：`crates/js` 用 `boa_engine`。
- 签名：`crates/sign` 用纯 Rust 的 RustCrypto。
- 锁文件里带 C 或系统库的 crate：`aws-lc-sys`、`ring`、`pipewire-sys`、`libspa-sys`、`clang-sys`、`drm-sys`、`gbm-sys`、`yeslogic-fontconfig-sys`、`renderdoc-sys` 等。
  多数随平台或特性进来，要查清哪些会编进 Linux 版。

**翻译**
- 界面文字经共用翻译库 `storytold/craft-i18n`，版本钉在 `craft-i18n.rev`。
- `LANGUAGES` 里已有 `zh-hans`、`zh-hant`。
- craft-i18n 主干上，`zh-hans/pdfcraft.tsv` 有 3,780 行，`de` 有 3,975 行，简中缺的大约是两百条。

## 先读

- `AGENTS.md`（整份）、[README.md](README.md)。
- [toolchain-rust.md](../toolchain-rust.md)：
  - GridCraft 一节：`build-craft.sh` 的泛化、补丁清单与验证。
  - WordCraft 一节里讲翻译、字体、检查更新与联网服务的部分。
- [gridcraft-explore.md](../gridcraft-explore.md)。
- [craft-onebin.md](../craft-onebin.md)：一个程序，`ctl` 走 Unix 套接字。
- [desktop.md](../desktop.md)：程序的登记、图标与按文件类型打开。
- [images.md](../images.md)：`--programs` 与依赖的两张表。
- [wordcraft-size.md](../wordcraft-size.md)：怎么查体积大头。
- 代码与测试：
  - `tools/toolchain/rust/craft/*.env`
  - `tools/toolchain/rust/patches/gridcraft-*.patch`
  - `tools/toolchain/desktop/gridcraft.*`
  - `tools/mkrootfs.mjs`
  - `tests/integration/gridcraft*.ts`
  - `tests/e2e/steps/99-display-gridcraft.mjs`、`tests/e2e/office-chooser.mjs`

## 要做

分两段。每段做完都更新报告并推送。

### 第一段：编出来，压体积，补中文

**1. 配方与补丁**

写 `tools/toolchain/rust/craft/pdfcraft.env`，钉 `v0.23.2`。补丁放 `tools/toolchain/rust/patches/pdfcraft-*.patch`，照 GridCraft 的写；已有的补丁能复用就复用。

- **绘制**：eframe 只留 `glow` + `wayland`，去掉 `wgpu`、`accesskit`、`x11`。
- **合成一个程序**：
  - 把 `pdfcraft-cli` 合进 `pdfcraft`。
  - 控制口走每个进程自己的 Unix 套接字和 `ctl` 子命令，与 `gridcraft-one-program.patch` 同形。
  - 盒里不开 TCP 控制口。
- **关掉盒里用不上的**：
  - 检查更新，以及其他要联网的服务。
  - `pipewire`、`renderdoc`，以及 C 写的加密库（`aws-lc`、`ring`）。如果确实非用不可，报告里写清是谁要的、能不能换成纯 Rust 的实现。
- **文件选择框**：走 `craft-dialogs` 和盒里的 portal，同 GridCraft。
- **名字与图标**：
  - 界面名中英文都叫 `PDF`。
  - 自己画窗口图标 `tools/toolchain/desktop/pdfcraft.svg` 与 `pdfcraft-256.png`，风格同 `gridcraft.*`。产物里不放上游的图标和商标字样。
  - 桌面条目 `pdfcraft.desktop`，带 `application/pdf`，让文件窗口双击 PDF 时用它打开（照 desktop.md 现有的做法；没有这个机制就写进报告，不新做）。
- **字体**：用镜像已有的 `fonts-noto-sans-sc`、`fonts-office` 字体层，不内嵌中文字体（同 GridCraft）。PDF 里没嵌字体的中文也要显示得出来。
- **体积**：
  - `opt-level=z`、fat LTO、1 个 codegen unit。
  - 文字识别（`ocrs`/`rten`，模型要联网下载）、表单脚本（`boa_engine`）等大块：先各自量出能省多少，写进报告。
  - 文字识别默认关掉；表单脚本 12-06 用户定不留（关掉后省 3.29 MB，gzip 省 0.98 MB；表单只能静态填写）；其余的由主会话定。

**2. 简体中文**

- 用 craft-i18n 的工具（如 `tools/sync_app.py`），对 `v0.23.2` 的源码找出 zh-hans 缺的条目。
- 补齐后做成补丁 `pdfcraft-i18n-zh-hans.patch`，经 `CRAFT_I18N_PATCHES` 打到钉住的 craft-i18n 上。
- 译法跟已有的简中条目和 craft-i18n 的 `GLOSSARY.md` 一致；书面语、简短，不要翻译腔。
- 验收：
  - 缺的条数为 0。
  - 在 Linux 原生版（无头 sway，同 GridCraft 的验证）设 `LANG=zh_CN.UTF-8` 截图：开始界面、打开一份中文 PDF、批注、填表、合并与拆分、另存为、设置。

**3. 实编**

在工作站用 `build-craft.sh` 实编，再用 `tools/prepare-wasm.mjs` 预处理。记下原始、gzip、brotli 三种字节数，以及前十大的 crate 各占多少。

### 第二段：进盒子，测试

1. **新程序包** `~/h5box-toolchain/w10/apps-sc3c-pdf.tgz`：在 `apps-sc3a-spawn.tgz` 基础上加 `pdfcraft.wasm`。**不覆盖 `w10/` 里已有的包。**
2. **镜像与桌面**：`tools/mkrootfs.mjs` 的两张表加 `pdfcraft.wasm`，字体层同 GridCraft；照 [desktop.md](../desktop.md) 在桌面登记它。
3. **测试**（照 GridCraft 写）：
   - 集成测试：命令行打开 PDF、取文字、合并两份、拆一页出来，以及中文 PDF 的文字往返。
   - e2e，Chromium 与 Firefox 都跑：
     - 起“PDF”，首帧是中文界面。
     - 打开一份 PDF 并翻页、加一个批注、保存后读回。
     - 静止时不换帧。
   - `office-chooser`、`rootfs`、`desktop` 的测试跟着改。
4. **回归**：
   - 照 README“兼容道”环境的第 1–4 步建树，用 `w11-regress/regress.sh` 跑计划里的道，新包经 `H5BOX_APPS=` 指过去。
   - 旧包也跑一遍，确认没有 `pdfcraft.wasm` 时什么都不坏。
5. **文档**：
   - [toolchain-rust.md](../toolchain-rust.md) 加 PdfCraft 一节：钉住的版本、补丁清单、编法、数字。
   - `docs/status.md`、`docs/desktop.md`、`docs/images.md`、`docs/third-party-programs.md` 跟着改。

## 和“演示”同时做

工作站上 `23-deckcraft`（DeckCraft，分支 `task/deckcraft`）同时在做，两边都会改共用的文件：`build-craft.sh`、`mkrootfs.mjs` 的表、`office-chooser`/`rootfs`/`desktop` 的测试和几份文档。

- 改这些共用文件的，各自单独一个提交，在报告里列出来。合入的先后由主会话排，不用等对方。
- 磁盘只够两边省着用：
  - 开工前，以及每次编之前，都看一下 `df -h ~`。
  - 剩不到 15 GB 时，先做不占磁盘的部分（读源码、写补丁、核对中文），等有空间再编。
  - 还是不够，就照 README 的“提问”停下，不删别人的东西。

## 报告里要有的数字

- **体积**：`pdfcraft.wasm` 的原始、gzip、brotli 字节数，前十大 crate 各占多少；关掉文字识别、表单脚本等各能省多少。
- **速度与内存**（Chromium 与 Firefox）：
  - 从点图标到首帧的时间。
  - 首帧后静止 10 秒里的换帧数。
  - 打开一份 100 页 PDF 的时间，翻到最后一页的时间。
  - 内存。
- **简中**：条数，补了多少条，仍是英文的地方逐条列出。

## 不做

- 内核（`src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`）、`tools/release/`、`.github/` 不改。要改它们才能做成的，写进报告。
- 不给上游（pdfcraft、craft-i18n）发 issue 或 PR。
- 文字识别不做进盒子：模型要联网下载，体积也大。

## 交付

照 README。产物放 `~/h5box-toolchain/w69-pdfcraft/out/`，附 `SHA256SUMS`：
- `pdfcraft.wasm`（预处理前和预处理后）
- 新程序包
- 截图

截图也放进仓库：`docs/pdfcraft-*.png`，挑 2–3 张，每张 300 KB 以内。
