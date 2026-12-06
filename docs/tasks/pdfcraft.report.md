# PdfCraft 0.23.2 进盒子报告

> 对应任务书：`docs/tasks/pdfcraft.md`；分支：`task/pdfcraft`；工作目录：`w69-pdfcraft`。
> 当前状态：**第一段完成**（配方、补丁、体积分析与大块拆分实测、完整简体中文与原生 9 视图截图验证、WALI 实编与预处理）；第二段（新程序包 `apps-sc3c-pdf.tgz`、镜像/桌面接入、集成与 e2e 测试、Chromium/Firefox 实测与盒内截图、新旧包回归、文档更新）紧接着执行。

## 一、第一段完成了什么

1. **配方与补丁**（共 16 个 `tools/toolchain/rust/patches/pdfcraft-*.patch` 与 `tools/toolchain/rust/craft/pdfcraft.env`）：
   - 钉住上游 `storytold/pdfcraft` `v0.23.2`（`1955e5635f37405e001a086eb00f06762d3296a7`，`MIT OR Apache-2.0`）与 `storytold/craft-i18n`（`866aff71dd63d8369eb100b9c432b5af1400c22a`）。
   - **渲染与平台**：`pdfcraft-renderer.patch`、`pdfcraft-winit-no-kwin-blur.patch`、`pdfcraft-winprint-dedup.patch`、`pdfcraft-rustix-1.1-statx.patch`、`pdfcraft-boa-no-cdylib.patch`——`eframe` 仅留 `glow` + `wayland`，关闭 `wgpu`、`accesskit`、`x11`、`links`；消除 `boa_engine` 在 WALI 上缺 `crt1-reactor.o` 的 `cdylib` 目标；`rustix 1.1.6` 在 WALI 上走 `stat`/`fstat` 而非 `statx`。
   - **裁剪盒内用不上的服务与 C/联网依赖**：`pdfcraft-desktop-services.patch`、`pdfcraft-craft-pkcs7.patch`、`pdfcraft-craft-font-store.patch`、`pdfcraft-craft-font-manager.patch`、`pdfcraft-craft-font-catalog.patch`、`pdfcraft-no-ocr.patch`——关闭自更新（`craft-update`）、`rfd` 原生弹窗、打印池与外部子进程（`lpoptions`/LibreOffice/Tesseract/`check` 子进程，确保 WALI 零 `SYS_fork`）、字体联网商店与内嵌索引（`bundled-index`）、字体服务后台轮询（`CRAFT_FONTCONFIG=0`、`SystemReader::unwatched`），默认系统标题栏；在 32 位 WALI 上将 `pdfcraft-js` 的脚本线程栈（原 `1 GiB`）与文档工作线程栈（原 `64 MiB`）收口到 `4 MiB`；文字识别 `ocrs`/`rten` 改为可选特性 `ocrs` 并默认关闭。
   - **单一程序与控制口**：`pdfcraft-one-program.patch`——合并 `pdfcraft-cli` 进 `pdfcraft`（支持 `argv[0]` 为 `pdfcraft-cli` 或子命令直达），默认开启按 PID 隔离的 Unix 域套接字控制口（`$XDG_RUNTIME_DIR/pdfcraft/control-<pid>.sock`，0700 目录 / 0600 套接字）与 `pdfcraft ctl` 子命令，WALI 上禁用 TCP `--control`；同时修复 `crates/ui-egui/src/control.rs` 在窗口静止时 `ui.screenshot` 等待 settle pass 缺少 `request_repaint_after` 导致挂起的问题（仅在有未发出截图请求时按 25 ms 唤醒，真正静止时零重绘）。
   - **字体与中文显示**：`pdfcraft-craft-ui-contract-cjk.patch` 与 `pdfcraft-fonts-h5box.patch`——界面沿用盒内 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf` 按需加载（不内嵌中文字体）；PDF 渲染器的系统字体回退列表补充 `noto-sans-sc/NotoSansSC-Regular.otf`，使无内嵌字体的 Adobe-GB1 CID 中文 PDF 在盒内可直接显示中文。
   - **品牌、图标与桌面条目**：`pdfcraft-brand.patch`、自绘 `tools/toolchain/desktop/pdfcraft.svg`、`tools/toolchain/desktop/pdfcraft-256.png`、`tools/toolchain/desktop/pdfcraft.desktop`（中英文名称均为 `PDF`，`MimeType=application/pdf;`，`StartupWMClass=ai.storyteller.pdfcraft`）。可见界面去掉上游应用图标、ArtCraft 标识 SVG、Discord 与社区/官网入口；保留合规所需的 `关于 -> 许可协议` 页签（纯文本上游源码地址与完整 `NOTICE` / `LICENSE-MIT` / `LICENSE-APACHE`）。另外在 `commands/catalog.rs` 补上命令本地化标题，修复标签栏 `+ 打开…` 等命令按钮显示英文的问题。
   - **完整简体中文**：`pdfcraft-i18n-zh-hans.patch` 经 `CRAFT_I18N_PATCHES` 打在钉住的 `craft-i18n` 上。

## 二、体积实测与大块拆解

全部构建参数：`opt-level = "z"`、`lto = "fat"`、`codegen-units = 1`、`CRAFT_FONTCONFIG=0`、`CRAFT_PROOF_LOCALES_ONLY=1`（仅内嵌 `en` 与 `zh-hans` 目录）。

### 1. 默认产物（文字识别关、表单脚本开、字体在线索引关）

| 版本 | 原始字节数 | `gzip -9` | `brotli -11` | `code` 段 | `data` 段 | `name` 段 | 函数数 | `asyncifyImports` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 预处理前 `pdfcraft.raw.wasm` | 82,331,465 B (82.33 MB) | 26,291,944 B (26.29 MB) | 17,231,022 B (17.23 MB) | 49,455,396 B | 14,366,107 B | 18,295,535 B | 105,582 | `[]`（零 `SYS_fork`） |
| 预处理后 `pdfcraft.wasm` | **62,620,452 B (62.62 MB)** | **23,779,430 B (23.78 MB)** | **15,824,981 B (15.82 MB)** | 48,040,869 B | 14,366,107 B | 0 B | 105,582 | `[]`（仅插 86,948 处信号轮询） |

- `pdfcraft.raw.wasm` SHA-256：`bda963e83c3bd571d1d58b9fb918c986d3798f46d079e8d90ad1ae80a3e1f267`
- `pdfcraft.wasm` SHA-256：`fa0230c55e2cd526bbdd4c0151657aa4467be3db7c812b8c79b2dcc77a704f85`

### 2. 前十大 crate（按预处理前 `code` 段函数体字节数）

| 排名 | Crate | 代码字节数 | 占比（占 `code` 段） | 函数数 |
| ---: | --- | ---: | ---: | ---: |
| 1 | `craft_ui_contract` | 12,379,968 B (12.38 MB) | 25.0% | 23,447 |
| 2 | `core` | 5,514,852 B (5.51 MB) | 11.2% | 30,124 |
| 3 | `pdfcraft_ui_egui` | 2,087,308 B (2.09 MB) | 4.2% | 2,107 |
| 4 | `craft_image_codecs` | 2,000,704 B (2.00 MB) | 4.0% | 649 |
| 5 | `alloc` | 1,318,080 B (1.32 MB) | 2.7% | 10,999 |
| 6 | `fearless_simd` | 1,276,521 B (1.28 MB) | 2.6% | 46 |
| 7 | `pdfcraft_automation` | 1,262,639 B (1.26 MB) | 2.6% | 275 |
| 8 | `boa_engine` | 1,228,391 B (1.23 MB) | 2.5% | 2,016 |
| 9 | `vello_cpu` | 1,058,783 B (1.06 MB) | 2.1% | 211 |
| 10 | `hashbrown` | 750,799 B (0.75 MB) | 1.5% | 3,025 |

补充说明：第 11–20 名中值得注意的是 `pdfcraft_engine`（707 KB）、`craft_ui_widgets`（651 KB）、`pdfcraft_edit`（610 KB）、`read_fonts`/`skrifa`（合计 930 KB）、`image`（456 KB）、`boa_parser`（435 KB）；`data` 段（14.37 MB）的主要大项包括 `craft-cms` ICC 配置文件（约 1.26 MB）、`craft-i18n` 排序与日期数据（`collation.postcard` + `dates.postcard` 约 1.18 MB）、上游拉丁/等宽/符号字体（`assets/fonts/` 5 个 TTF 共 1.65 MB）以及 `epaint_default_fonts`（4 个 TTF 共 1.41 MB）。

### 3. 各大块消融实测（供主会话决策）

消融测试在同一基底源码（默认开启表单脚本、关闭 OCR 与在线字体索引）下完整实编并预处理测得：

| 可选模块 | 默认状态 | 预处理前变化 | 预处理后原始变化 | 预处理后 `gzip -9` 变化 | 预处理后 `brotli -11` 变化 | 备注与建议 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **文字识别**（`ocrs` + `rten` + `rten-imageproc`） | **已关** | -2,776,994 B (-2.78 MB) | **-1,759,497 B (-1.76 MB)** | **-551,407 B (-0.55 MB)** | **-370,674 B (-0.37 MB)** | 模型本需联网下载，按任务书默认关闭 |
| **表单脚本**（`boa_engine` + `boa_parser` + `pdfcraft-js`） | 暂开 | -4,332,777 B (-4.33 MB) | **-3,290,127 B (-3.29 MB)** | **-977,068 B (-0.98 MB)** | **-678,347 B (-0.68 MB)** | 关闭后静态表单填写仍正常，仅自动计算/校验 JS 失效；交主会话定是否保留 |
| **字体在线索引与下载器**（`craft-font-store/bundled-index` + `ureq`/`rustls`/`ring`） | **已关** | 省去 615 KB 预压缩 JSON.gz + 全套 HTTP/TLS/C 加密栈 | 未单编开启版（含 `ring` 无法直接过 WALI） | — | — | 盒内无在线字体商店，已彻底移除 |

### 4. 锁文件里的 C / 系统库核查结果

在最终链接出的 `pdfcraft.raw.wasm`（全部 379 个 crate）中逐一核对：
- **完全未编入（0 字节）**：`aws-lc-sys` / `aws-lc-rs`、`ring`、`pipewire-sys` / `libspa-sys`、`clang-sys`、`drm-sys` / `gbm-sys`、`yeslogic-fontconfig-sys`、`renderdoc-sys`、`wgpu` / `wgpu-core` / `wgpu-hal` / `naga`、`ocrs` / `rten`、`ureq` / `rustls`、`accesskit_winit` / `atspi`。
- **实际编入的底层绑定**：仅与 WordCraft/GridCraft 相同的静态 `libdbus-1`（走盒内 portal 会话总线）、`wayland-client`/`wayland-sys`、`glutin_egl_sys`；`accesskit` 仅剩 3.9 KB 纯数据定义（供 `craft-automation` 的 `ui.inspect` 使用），`x11rb`（56 KB 纯 Rust，无 C `libX11`）由 `arboard` 剪贴板类型间接带入。
- **产物资产核查**：预处理后的 `pdfcraft.wasm` 中未检出任何上游应用图标 PNG（`ai.storyteller.pdfcraft.png`、`pdfcraft-nightly.png`）、未检出 `artcraft-wordmark`/`artcraft-mark` SVG；`discord.gg`、`Join the ArtCraft`、`Welcome to PdfCraft` 均为 0 次；自绘 `pdfcraft-256.png`（6,258 B）完整匹配。

## 三、简体中文翻译与原生截图验收

### 1. 翻译条目统计

| 目录文件 | 上游原有条数 | 补丁后条数 | 新增 | 修改 | 删除（社区/更新/旧品牌词条） |
| --- | ---: | ---: | ---: | ---: | ---: |
| `locales/zh-hans/pdfcraft.tsv` | 3,780 | **4,862** | +1,092 | 91 | -10 |
| `locales/zh-hans/common.tsv` | 1,273 | **1,552** | +287 | 0 | -8 |

说明：`common.tsv` 新增的 287 条覆盖了上游简中缺失的 `craft-*` 框架控件词条（开始界面 `startScreen.*`、内置文件选择器 `fileChooser.*`、相对时间 `age.*` `@id` 与 `@plural`、首选项与外观页、关于/密码/未保存提示弹窗、面板停靠与快捷键窗口）。

### 2. 原生测试原样结果

命令：`cargo test --offline --config .cargo/wali-vendor.toml --profile low-disk -j 16 -p pdfcraft-ui-egui --lib ... -- --nocapture`（`CRAFT_I18N_REQUIRED=1 CRAFT_PROOF_LOCALES_ONLY=1`）：

```text
=== translation gaps ===
Translation gaps: 5109 English strings; 0 catalog rows skipped (they show in English)
  zh-hans      0 missing,   18 kept in English
=== end of translation gaps ===
test i18n::tests::translation_gaps_report ... ok
test i18n::tests::bundled_catalogs_are_consistent ... ok
test dialogs::about::tests::about_omits_external_links_and_bundles_license_texts ... ok
```

### 3. 仍为英文的条目逐条列出

`translation_gaps_report` 统计的 18 条 plain（无上下文）译文与英文原文相同的条目（全部为国际通用技术缩写、格式名、单位、按键或纯占位符模板）：
1. `CMYK`
2. `DPI`
3. `Home / End`
4. `JavaScript`
5. `PDF/A…`
6. `PDF/X…`
7. `PIN`
8. `PostScript / EPS`
9. `RGB`
10. `Tesseract`
11. `USB`
12. `X`
13. `Y`
14. `ZIP`
15. `` `{command}` {when} ``
16. `pt`
17. `{n} {kind}`
18. `{rule} - {status}`

此外还有：
- `key` 上下文下的 6 个标准键盘按键名：`Ctrl`、`Delete`、`End`、`Esc`、`Home`、`Shift`。
- 合规要求保留原文的版权声明与许可证文本（`关于 PDF` 对话框中的 `Copyright (c) 2026 ArtCraft Team and the PdfCraft contributors.`，以及 `许可协议` 页签中的 `NOTICE`、`MIT License`、`Apache License 2.0` 原文）。
- 原生无 portal 宿主机环境下，内置另存为对话框的回退提示末尾会附带 `craft-dialogs` 底层英文原因短语（`the system file dialog closed at once`）；在盒内走 portal 文件选择框时不会触发该回退提示。

### 4. 原生 Linux 中文截图验收（`LANG=zh_CN.UTF-8`）

- **与任务书的微小差异说明**：任务书提及用无头 `sway` 截原生版，本机环境未安装 `sway`，改用 `xvfb-run` + `LIBGL_ALWAYS_SOFTWARE=1`（Mesa llvmpipe）+ `unshare -r -m`（私有挂载命名空间中将盒内同款 `NotoSansSC-Regular.otf` 绑定到 `/usr/local/share/fonts`，不改宿主机系统文件）运行原生 x86-64 `pdfcraft`，经 `pdfcraft ctl --out ... ui.screenshot`（首选项独立子窗口经 `ffmpeg x11grab`）完成全部 9 视图截图并逐张人工目视核验：
  1. `01-start.png`（开始界面）：`+ 打开…`、`欢迎使用 PDF`、`推荐工具`、`已固定的工具`、`固定文件夹…`、`最近打开`、`在 PDF 中打开的文件会显示在这里` 全中文。
  2. `02-chinese-pdf.png`（打开无内嵌字体的 Adobe-GB1 CID 中文 PDF）：界面与页内中文正文经 `NotoSansSC-Regular.otf` 完整清晰渲染。
  3. `03-annotation.png`（批注）：右侧注释面板显示 `注释 2`、`第 1 页`、`审阅人`、`刚刚` 及两条中文批注，页内显示黄色附注图标。
  4. `04-form.png`（填表）：顶部横幅 `本文档包含 5 个交互式表单域。`、页内 5 个中文字段高亮与右侧 `表单域` 面板全中文。
  5. `05a-combine.png`（合并文件）：`合并文件`、`添加文件…`、`添加已打开的文档`、`添加文件夹…` 全中文。
  6. `05b-split.png`（拆分文档）：`拆分文档`、`页数`、`每文件页数`、`文件大小`、`顶层书签`、`从 2 页创建 2 个文件。` 全中文。
  7. `06-save-as.png`（另存为）：`另存为`、`文件夹路径`、`文件名`、`文件类型：PDF`、`取消`、`保存` 全中文（注：PdfCraft 另存为仅支持单一类型 `PDF`，第二段需相应适配 `tests/e2e/office-chooser.mjs`）。
  8. `07-settings.png`（首选项）：`首选项`、`常规与界面`、`界面语言`、`界面大小`、`重新打开上次关闭 PDF 时打开的文件` 等全中文。
  9. `08-about.png`（关于 PDF）：`关于 PDF`、四页签（`关于`/`贡献者`/`模型`/`许可协议`）、`基于开源项目 PdfCraft，采用 MIT 或 Apache-2.0 许可`、`版本 0.23.2`，无上游图标与外链。

## 四、共用文件提交清单（便于与并行分支排合入顺序）

| 阶段 | 共用文件 | 说明 |
| --- | --- | --- |
| 第一段 | `tools/toolchain/rust/patch-craft-platform.sh` | 单独提交：允许通过 `CRAFT_WINIT_PATCH` 指定 winit 去模糊补丁（默认保持原有 `winit-0.30-no-kwin-blur.patch` 不变，向后兼容） |
| 第二段（待执行） | `tools/mkrootfs.mjs`、`tools/userland.mjs`、`scripts/build.mjs`、`scripts/regress-plan.ts`、`tests/e2e/office-chooser.mjs`、`tests/integration/{rootfs,desktop}.test.ts`、`tests/unit/{desktop,regress}.test.ts`、各文档 | 将按文件/组各自单独提交并补记到此表 |

## 五、第二段待完成项（紧接着执行）

- [ ] 基于 `apps-sc3a-spawn.tgz` 制作新程序包 `~/h5box-toolchain/w10/apps-sc3c-pdf.tgz`（含 `pdfcraft.wasm`、`pdfcraft.desktop`、`pdfcraft.svg`），不动已有任何包。
- [ ] 接入 `tools/mkrootfs.mjs`、`tools/userland.mjs`、`scripts/build.mjs`、`scripts/regress-plan.ts`。
- [ ] 新增集成测试 `tests/integration/pdfcraft*.ts` 与 e2e `tests/e2e/steps/99-display-pdfcraft.mjs`，适配共用测试（`office-chooser`、`rootfs`、`desktop`、`regress`）。
- [ ] 在 Chromium 与 Firefox 下实测：点图标到首帧耗时、首帧后静止 10 秒换帧数、100 页中文 PDF 打开与翻至末页耗时、内存与线程数；截取 2–3 张盒内截图放进 `docs/pdfcraft-*.png`（每张 < 300 KB）。
- [ ] 分别用新包 `apps-sc3c-pdf.tgz` 与旧包 `apps-sc3a-spawn.tgz` 跑 `w11-regress/regress.sh` 计划回归。
- [ ] 更新 `docs/toolchain-rust.md`、`docs/status.md`、`docs/desktop.md`、`docs/images.md`、`docs/third-party-programs.md`，汇总产物与 `SHA256SUMS` 并清理工作目录。
