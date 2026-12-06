# PdfCraft 0.23.2 进盒子报告

> 对应任务书：`docs/tasks/pdfcraft.md`；分支：`task/pdfcraft`（已 rebase 到 `win/main` `1607eaec`）；工作目录：`w69-pdfcraft`。
> 当前状态：**两段全部完成**（配方与 18 个补丁、默认关闭 OCR 与表单脚本、WALI 始终由盒子画框、完整简体中文与原生/盒内截图、新程序包 `apps-sc3c-pdf.tgz`、镜像/桌面接入、单元/集成/双浏览器 e2e 测试、Chromium 与 Firefox 速度/内存实测、新旧双包工作站回归、五份手册文档更新与产物核验）。无待答提问。

## 一、完成了什么

1. **配方与补丁**（`tools/toolchain/rust/craft/pdfcraft.env` 及 18 个 `tools/toolchain/rust/patches/pdfcraft-*.patch`，另 1 处向后兼容的 `patch-craft-platform.sh` 扩展）：
   - 钉住上游 `storytold/pdfcraft` `v0.23.2`（`1955e5635f37405e001a086eb00f06762d3296a7`，`MIT OR Apache-2.0`）与 `storytold/craft-i18n`（`866aff71dd63d8369eb100b9c432b5af1400c22a`，由源码 `craft-i18n.rev` 钉定）。
   - **渲染与平台**：`pdfcraft-renderer.patch`、`pdfcraft-winit-no-kwin-blur.patch`（`patch-craft-platform.sh` 新增可选 `CRAFT_WINIT_PATCH` 环境变量）、`pdfcraft-winprint-dedup.patch`、`pdfcraft-rustix-1.1-statx.patch`、`pdfcraft-boa-no-cdylib.patch`——`eframe` 仅留 `glow` + `wayland`，去掉 `wgpu`、`accesskit`、`x11`、`links`；`rustix 1.1.6` 在 WALI 上走 `stat`/`fstat` 而非 `statx`。
   - **裁剪盒内用不上的模块与 C/联网依赖**：`pdfcraft-desktop-services.patch`、`pdfcraft-craft-pkcs7.patch`、`pdfcraft-craft-font-store.patch`、`pdfcraft-craft-font-manager.patch`、`pdfcraft-craft-font-catalog.patch`、`pdfcraft-no-ocr.patch`、`pdfcraft-no-boa.patch`——关闭自更新、外链打开、打印与外部子进程（保证零 `SYS_fork`/Asyncify）、字体联网商店与内嵌索引、字体服务后台轮询（`CRAFT_FONTCONFIG=0`）；文字识别（`ocrs`/`rten`）与表单脚本（`boa_engine`，按 12-06 `win/main` `2237cb71` 决策默认不留）均改为默认关闭的可选特性，静态 AcroForm 表单查看、填写与保存正常。
   - **单一程序与控制口**：`pdfcraft-one-program.patch`——合入 `pdfcraft-cli`（支持 `argv[0]` 为 `pdfcraft-cli` 或子命令直达），桌面模式常驻每进程 Unix 域套接字控制口（`$XDG_RUNTIME_DIR/pdfcraft/control-<pid>.sock`，目录 `0700`、套接字 `0600`）与 `pdfcraft ctl` 子命令，WALI 上拒绝 TCP `--control`；修复空闲窗口 `ui.screenshot` 等待 settle pass 挂起问题（仅在有待出截图时 25 ms 唤醒，静置零换帧）。
   - **盒画窗框**：`pdfcraft-box-frame.patch`（同步 `win/main` `560dd10e` 规范）——WALI 上 `requires_native_frame` 恒返回 `true`，无论从桌面图标还是命令行/agent 启动都由盒子画窗框，避免 `app.ron` 写回关闭系统标题栏；`pdfcraft.desktop` 使用 `Exec=pdfcraft %F`（不带 `env`）。
   - **字体与中文显示**：`pdfcraft-craft-ui-contract-cjk.patch` 与 `pdfcraft-fonts-h5box.patch`——不内嵌中文字体，直接读取镜像层的 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf` 与 `/usr/share/fonts/office/`；无内嵌字体的 Adobe-GB1 CID 中文 PDF 渲染与无头导出 PNG 均清晰显示中文。
   - **品牌、图标与桌面条目**：`pdfcraft-brand.patch`、自绘 `tools/toolchain/desktop/pdfcraft.svg`、`pdfcraft-256.png`（Apache-2.0，由 `CRAFT_STAGE_FILES` 替换上游内嵌图标）、`pdfcraft.desktop`（中英文名均为 `PDF`，`MimeType=application/pdf;`，文件窗口双击 `.pdf` 经现有 `src/display/files/open.ts` 映射自动以“PDF”打开）。去除所有上游图标、商标字样、Discord 与外链，仅在 `关于 -> 许可协议` 保留合规纯文本上游地址与完整许可原文。
   - **完整简体中文**：`pdfcraft-i18n-zh-hans.patch` 经 `CRAFT_I18N_PATCHES` 打在钉住的 `craft-i18n` 上。
2. **新程序包、镜像、测试与文档**：
   - 基于 `win/main` 当前默认包 `apps-sc3d-frame.tgz` 生成 `~/h5box-toolchain/w10/apps-sc3c-pdf.tgz`（不改动 `w10/` 内任何既有包），与底包仅差 `pdfcraft.wasm`、`pdfcraft.desktop`、`pdfcraft.svg` 三个文件。
   - 在 `tools/mkrootfs.mjs`、`tools/userland.mjs`、`scripts/build.mjs`、`scripts/regress-plan.ts` 完成镜像、按需程序表、桌面镜像与回归规则登记。
   - 新增集成测试 `tests/integration/pdfcraft*.ts` 与端到端测试 `tests/e2e/steps/99-display-pdfcraft.mjs`，适配共用测试（`office-chooser.mjs`、`rootfs.test.ts`、`desktop.test.ts`、`regress.test.ts`）。
   - 更新 `docs/toolchain-rust.md`、`docs/status.md`、`docs/desktop.md`、`docs/images.md`、`docs/third-party-programs.md`，收录 3 张盒内截图 `docs/pdfcraft-{reader,form,portal-save}.png`（每张约 120 KB，均远小于 300 KB）。

## 二、体积实测与大块拆解

构建参数：`opt-level = "z"`、`lto = "fat"`、`codegen-units = 1`、`CRAFT_FONTCONFIG=0`、`CRAFT_PROOF_LOCALES_ONLY=1`（仅内嵌 `en` 与 `zh-hans` 目录），镜像 `h5box-toolchain-rust:sc3`（16 核，完整从零实编 427 s，`prepare-wasm.mjs` 15.1 s）。

### 1. 最终交付产物与带脚本版本对照（文字识别关、表单脚本关、字体在线索引关）

| 版本 | 原始字节数 | `gzip -9` | `brotli -11` | `code` 段 | `data` 段 | 函数数 / 导入 | 链接 crate 数 | `asyncifyImports` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 带表单脚本对照 `pdfcraft.raw.wasm` | 82,331,465 B (82.33 MB) | 26,291,944 B (26.29 MB) | 17,231,022 B (17.23 MB) | 49,455,396 B | 14,366,107 B | 105,582 / 172 | 379（含 `boa_*` 6 个 / 1.85 MB） | `[]` |
| 带表单脚本对照 `pdfcraft.wasm`（预处理后） | 62,620,452 B (62.62 MB) | 23,779,430 B (23.78 MB) | 15,824,981 B (15.82 MB) | 48,040,869 B | 14,366,107 B | 105,582 / 173 | — | `[]`（86,948 处信号轮询） |
| **最终无脚本** `pdfcraft.raw.wasm` | 77,998,674 B (78.00 MB) | 25,180,634 B (25.18 MB) | 16,493,331 B (16.49 MB) | 46,671,997 B | 13,754,883 B | 99,059 / 172 | **353**（`boa_*` 0 个 / 0 B） | `[]`（零 `SYS_fork`） |
| **最终无脚本** `pdfcraft.wasm`（预处理后） | **59,330,311 B (59.33 MB)** | **22,801,841 B (22.80 MB)** | **15,149,242 B (15.15 MB)** | 45,373,708 B | 13,754,883 B | 99,059 / 173 | — | `[]`（83,462 处信号轮询） |
| **净节省（无脚本 − 带脚本，预处理后）** | **-3,290,141 B (-3.29 MB)** | **-977,589 B (-0.98 MB)** | **-675,739 B (-0.68 MB)** | -2,667,161 B | -611,224 B | -6,523 fns | -26 crates | — |

- `pdfcraft.raw.wasm` SHA-256：`2410a21dc78f4a1b337e31790822e55aa330c9083f67e519b898f92fb6f1723a`
- `pdfcraft.wasm` SHA-256：`824f57c545f1008b0c83ff29918dcd5cc808ceb2995c975acaaaa8e00515917d`
- 说明：表单只能静态填写，自动计算与校验不做（12-06 用户定）。`pdfcraft-no-boa.patch` 将 `crates/js` 的 `boa_engine` 改为默认关闭的可选特性 `boa`（无默认开启开关），`boa_*` 6 个 crate（1,853,612 B）及其独占传递依赖与许可全部移出构建与 `pdfcraft.crates.txt`；工作区内部 `pdfcraft_js` 仅剩 3,960 B（10 个函数，原 277,196 B / 351 个函数）的纯数据结构与空操作占位。

### 2. 前十大 crate（最终交付产物，按预处理前 `code` 段函数体字节数）

| 排名 | Crate | 代码字节数 | 占比（占 `code` 段） | 函数数 |
| ---: | --- | ---: | ---: | ---: |
| 1 | `craft_ui_contract` | 12,351,712 B (12.35 MB) | 26.5% | 23,408 |
| 2 | `core` | 5,326,557 B (5.33 MB) | 11.4% | 28,697 |
| 3 | `pdfcraft_ui_egui` | 2,090,320 B (2.09 MB) | 4.5% | 2,108 |
| 4 | `craft_image_codecs` | 2,000,739 B (2.00 MB) | 4.3% | 649 |
| 5 | `fearless_simd` | 1,276,519 B (1.28 MB) | 2.7% | 46 |
| 6 | `pdfcraft_automation` | 1,262,799 B (1.26 MB) | 2.7% | 275 |
| 7 | `alloc` | 1,238,500 B (1.24 MB) | 2.7% | 10,371 |
| 8 | `vello_cpu` | 1,058,553 B (1.06 MB) | 2.3% | 211 |
| 9 | `pdfcraft_engine` | 703,257 B (0.70 MB) | 1.5% | 569 |
| 10 | `hashbrown` | 689,596 B (0.69 MB) | 1.5% | 2,770 |

第 11–20 名：`craft_ui_widgets`（650 KB）、`pdfcraft_edit`（608 KB）、`read_fonts`（469 KB）、`skrifa`（461 KB）、`craft_ui_patterns`（459 KB）、`image`（456 KB）、`std`（443 KB）、`craft_behavior`（441 KB）、`egui`（348 KB）、`hayro_interpret`（340 KB）。`data` 段（13.75 MB）主要含 `craft-cms` ICC 配置文件（约 1.26 MB）、`craft-i18n` 排序与日期数据（约 1.18 MB）、上游拉丁/等宽/符号字体（1.65 MB）及 `epaint_default_fonts`（1.41 MB）。

### 3. 各大块消融实测（同一基底完整实编并预处理对照）

| 可选模块 | 最终状态 | 预处理前变化 | 预处理后原始变化 | 预处理后 `gzip -9` 变化 | 预处理后 `brotli -11` 变化 | 备注 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **文字识别**（`ocrs` + `rten` + `rten-imageproc`） | **默认关闭** | -2,776,994 B (-2.78 MB) | **-1,759,497 B (-1.76 MB)** | **-551,407 B (-0.55 MB)** | **-370,674 B (-0.37 MB)** | 模型需联网下载，按任务书默认关闭 |
| **表单脚本**（`boa_engine` + `boa_parser` + `boa_*`） | **默认已关** | -4,332,791 B (-4.33 MB) | **-3,290,141 B (-3.29 MB)** | **-977,589 B (-0.98 MB)** | **-675,739 B (-0.68 MB)** | 按 12-06 决策（`2237cb71`）默认关闭；表单只能静态填写，自动计算与校验不做 |
| **字体在线索引与下载器**（`bundled-index` + `ureq`/`rustls`/`ring`） | **默认关闭** | 省去 615 KB 预压缩 JSON.gz + 全套 HTTP/TLS/C 加密栈 | 未单编开启版（含 `ring` 无法直接过 WALI） | — | — | 盒内无在线字体商店，已彻底移除 |

### 4. 锁文件里的 C / 系统库与资产核查

- 最终链接产物 `pdfcraft.raw.wasm` 共 **353** 个 crate（`cargo tree` 普通依赖 **523** 个；较带表单脚本的 379 个减少 26 个 crate）。
- **完全未编入（0 字节、依赖树 0 出现）**：`boa_*`、`aws-lc-sys` / `aws-lc-rs`、`ring`、`pipewire-sys` / `libspa-sys`、`clang-sys`、`drm-sys` / `gbm-sys`、`yeslogic-fontconfig-sys`、`renderdoc-sys`、`wgpu` / `wgpu-core` / `wgpu-hal` / `naga`、`ocrs` / `rten`、`ureq` / `rustls`、`accesskit_winit` / `atspi`。
- **实际编入的底层绑定**：仅与 WordCraft/GridCraft 相同的静态 `libdbus-1`（走盒内 portal 会话总线）、`wayland-client`/`wayland-sys`、`glutin_egl_sys`；`accesskit` 仅剩 3.9 KB 纯数据定义（供 `ui.inspect` 使用），`x11rb`（56 KB 纯 Rust，无 C `libX11`）由 `arboard` 间接带入。
- **产物资产核查**：预处理后 `pdfcraft.wasm` 零上游应用图标 PNG、零 ArtCraft 标识 SVG、零 `discord.gg` / `Join the ArtCraft` / `Welcome to PdfCraft` 字样，内嵌自绘 `pdfcraft-256.png`（6,258 B）。

## 三、速度与内存实测（Chromium 153 与 Firefox 155）

测量环境：工作站 Playwright 容器（`demo/desktop.h5img`，桌面 `lang: 'zh-CN'`，1280×800，单击桌面 `PDF` 图标启动；100 页中文样本 `zh-100pages.pdf` 59 KB，无内嵌中文字体，由盒内 `NotoSansSC-Regular.otf` 渲染；线性内存与线程数取自 `box.usage()`，换帧数取自 `box.display.stats().gpuSwaps`）：

| 浏览器 | 点图标到首帧 | 首帧后静置 10 秒换帧数 | 打开 100 页中文 PDF | 翻至第 100 页 | 线性内存（启动 → 打开 100 页 → 翻至第 100 页） | 线程数（启动 → 100 页后） | 控制台错误 |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| **Chromium 153.0.8010.12** | **1,081 ms** | **0** (`4 -> 4`) | **244 ms** | **33 ms** | 38,039,552 B (36.3 MiB) → 98,922,496 B (94.3 MiB) → 98,922,496 B (94.3 MiB) | 3 → 11 | 0 |
| **Firefox 155.0** | **395 ms** | **0** (`4 -> 4`) | **247 ms** | **41 ms** | 41,185,280 B (39.3 MiB) → 101,642,240 B (96.9 MiB) → 101,642,240 B (96.9 MiB) | 3 → 13 | 0 |

## 四、简体中文翻译与截图验收

### 1. 翻译条目统计与原生校验输出

| 目录文件 | 上游原有条数 | 补丁后条数 | 新增 | 修改 | 删除（社区/更新/旧品牌词条） |
| --- | ---: | ---: | ---: | ---: | ---: |
| `locales/zh-hans/pdfcraft.tsv` | 3,780 | **4,862** | +1,092 | 91 | -10 |
| `locales/zh-hans/common.tsv` | 1,273 | **1,552** | +287 | 0 | -8 |

原生校验命令：`cargo test --offline --config .cargo/wali-vendor.toml --profile low-disk -j 16 -p pdfcraft-ui-egui --lib i18n::tests::translation_gaps_report i18n::tests::bundled_catalogs_are_consistent dialogs::about::tests::about_omits_external_links_and_bundles_license_texts -- --nocapture`（`CRAFT_I18N_REQUIRED=1 CRAFT_PROOF_LOCALES_ONLY=1`）：

```text
Translation gaps: 5109 English strings; 0 catalog rows skipped (they show in English)
  zh-hans      0 missing,   18 kept in English
test i18n::tests::translation_gaps_report ... ok
test i18n::tests::bundled_catalogs_are_consistent ... ok
test dialogs::about::tests::about_omits_external_links_and_bundles_license_texts ... ok
```

### 2. 仍为英文的地方逐条列出

`translation_gaps_report` 统计的 18 条 plain（无上下文）译文与英文原文相同的条目（国际通用缩写、格式名、单位、快捷键与纯占位符）：
1. `CMYK`  2. `DPI`  3. `Home / End`  4. `JavaScript`  5. `PDF/A…`  6. `PDF/X…`  7. `PIN`  8. `PostScript / EPS`  9. `RGB`  10. `Tesseract`  11. `USB`  12. `X`  13. `Y`  14. `ZIP`  15. `` `{command}` {when} ``  16. `pt`  17. `{n} {kind}`  18. `{rule} - {status}`

此外还有：
- `key` 上下文下的 6 个标准键盘按键名：`Ctrl`、`Delete`、`End`、`Esc`、`Home`、`Shift`。
- 合规要求保留原文的版权声明与开源许可证原文（`关于 PDF` 对话框的 `Copyright (c) 2026 ArtCraft Team and the PdfCraft contributors.` 与 `许可协议` 页签的 `NOTICE`、`MIT License`、`Apache License 2.0`）。
- 盒内桌面门户“另存为”对话框窗口标题栏显示 `Save As`（由共用 vendor crate `craft-dialogs::SaveFlow::open_picker` 传入的英文默认标题，与 WordCraft/GridCraft 行为一致；对话框内部全部路径、按钮、列头与“打开”对话框标题 `打开` 均为简体中文）。
- PDF 样本内复选框导出值 `Yes`（PDF AcroForm 字典 `/V /Yes` 字段值本身）。
- 无 portal 回退到内置选择框时，提示条末尾附带 `craft-dialogs` 底层英文原因短语（如 `the system file dialog closed at once`）。

### 3. 截图验收

- **原生 Linux 版（9 视图，留在 `out/native-shots/`）**：`01-start.png`（开始界面）、`02-chinese-pdf.png`（中文无内嵌字体 PDF）、`03-annotation.png`（批注）、`04-form.png`（填表）、`05a-combine.png`（合并）、`05b-split.png`（拆分）、`06-save-as.png`（另存为）、`07-settings.png`（首选项）、`08-about.png`（关于与许可），全部人工目视核验。
- **盒内桌面版（3 张，已入库 `docs/pdfcraft-*.png` 且留存于 `out/box-shots/`）**：
  - `docs/pdfcraft-reader.png`（123,872 B / 121 KB）：盒内桌面外壳标题栏 `zh-annotated.pdf — PDF`、任务栏 `PDF` 图标、中文界面与工具栏、无内嵌字体中文 PDF 渲染及右侧两条中文批注。
  - `docs/pdfcraft-form.png`（119,573 B / 117 KB）：关闭 `boa_engine` 后静态交互式中文 AcroForm（5 个字段高亮、中文输入值与右侧 `表单域` 面板）。
  - `docs/pdfcraft-portal-save.png`（122,015 B / 120 KB）：盒内桌面门户另存为选择框（中文路径栏、文件列表、PDF 类型与保存/取消按钮）。

## 五、测试与回归验收结果

### 1. 本机 Node 类型检查、单元与集成测试

命令：`npx tsc --noEmit && node --test tests/unit/desktop.test.ts tests/unit/regress.test.ts tests/unit/wall-clock.test.ts tests/integration/pdfcraft.test.ts`

关键输出：
- `tsc --noEmit`: 退出码 0
- `node --test`: `# tests 88 / # pass 88 / # fail 0 / # skipped 0`（含 `main` 新增的 `h5box's own entries set no environment` 检查、PdfCraft CLI 信息/中文提取/无内嵌字体中文 PNG 渲染/合并/拆分/批注往返/TCP `--control` 拒绝/无 GPU 退出、**带计算脚本表单 PDF 静态填写与静默跳过 JS 用例**、`regress` 规则全树扫描与墙上时钟检查）。

### 2. 带计算脚本表单 PDF 专项核对（关掉表单脚本后的行为）

- **测试夹具**（`makeScriptedFormPdf()`，见 `tests/integration/pdfcraft-cases.ts`）：构造标准 ISO 32000 PDF，含 4 个交互式 AcroForm 文本域 `qty`（初始 `"2"`）、`price`（`"15"`）、`total`（`"30"`，带 `/AA << /C << /S /JavaScript /JS (event.value = String(q * p);) >> >>` 且列入 `/AcroForm /CO`）与 `note`（`"draft"`），另在文档根带 `/OpenAction << /S /JavaScript /JS (app.alert(...)) >>`。
- **命令行集成测试**（`tests/integration/pdfcraft.test.ts` 第 2 项）：`doc_open` → `form_fields`（识别出 `total.calculate.script`）→ `form_fill` 将 `qty` 改为 `"7"`、`note` 改为 `"approved-static"`（0 报错、0 警告）→ `total` 保持 `"30"`（未变为 `105`，脚本静默未执行）→ `doc_save` 写出，独立 ISO 32000 解析器（`parsePdfFormFields` 解压 `/FlateDecode` 对象流）与 `pdfcraft-cli info`/`render` 均完整读回（`acroform_fields: 4`、`javascript: true`、`repairs: []`、`warnings: []`）。
- **桌面 GUI 端到端测试**（`tests/e2e/steps/99-display-pdfcraft.mjs` 新增步骤，Chromium 153 `2,033 ms`、Firefox 155 `1,966 ms` 均过）：真实桌面窗口打开同一份带脚本 PDF，`ui.state` 验证 `dialog: null`、`notice: null`、`page_errors: []`（不崩、不弹窗报错）；点击页面上 `qty` 字段键入 `"7"` 并 `file.save` 原地保存，`parsePdfFormFields` 与 `pdfcraft-cli info` 验证 `qty="7"`、`price="15"`、`total="30"`、`note="draft"`。
- **第三方阅读器独立打开核验**：用独立 HTTP 服务（`Content-Type: application/pdf`）将 PdfCraft 保存后的带脚本表单 PDF 交给 **Firefox 155 内置 Mozilla PDF.js** 打开，0 页内错误，渲染 1 页并完整显示全部文本与 4 个表单域输入值：
  ```text
  Mozilla PDF.js (Firefox 155) viewer result: {"pages":1,"spans":["Order Form - Scripted Calculation","Quantity:","Unit Price:","Total:","Note:"],"inputs":[{"name":"qty","value":"7"},{"name":"price","value":"15"},{"name":"total","value":"30"},{"name":"note","value":"approved-static"}]}
  PDF.js page errors: []
  ```

### 3. 双浏览器独立端到端测试（`99-display-pdfcraft.mjs`）

在 Chromium 153 与 Firefox 155 下独立运行 `STEP_FILES=99-display-pdfcraft.mjs`：
- **Chromium 153.0.8010.12**：`9 passed, 0 failed, 33 skipped`（含页内与 frame 中文启动、翻页/批注/写回/静置零换帧、`decorated` 窗框断言、**带计算脚本表单静默跳过与静态保存**、桌面门户选择框与三类回退 `detached 482 ms / noDesktop 201 ms / noBus 294 ms`、双窗口每进程 Unix 套接字 `ctl` + 8 并发 + 零 TCP 端口 + 零控制台错误）。
- **Firefox 155.0**：`9 passed, 0 failed, 33 skipped`（同上全部通过；三类回退 `detached 463 ms / noDesktop 237 ms / noBus 236 ms`）。

### 4. 工作站 `w11-regress/regress.sh` 计划回归（新包 `apps-sc3c2-pdf.tgz` 与旧包对照）

| 轮次 | 提交 / 程序包 | 结果目录 | `typecheck` | `unit` | `integration` | `e2e:chromium` | `e2e:firefox` | `e2e-noapps:chromium` | 结论 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **新包受影响计划（含脚本表单用例）** | `1d113b22` / **`apps-sc3c2-pdf.tgz`** | `w11-regress/results/w69-pdfcraft-sc3c2-1d113b22-1206-130938` | **1/0** | **55/0** | **30/0** | **9/0/33** | **9/0/33** | **3/0/27** | **六道一次全过（exit 0，112 s）** |
| 新包全量计划 | `15598630` / `apps-sc3c-pdf.tgz`（同份无脚本 `pdfcraft.wasm`） | `w11-regress/results/w69-pdfcraft-new-15598630-1206-073302` | 1/0 | 109/0 | 1,569/0/3 | 534/2/2 | **475/0/56** | 3/0/27 | ① `99-display-pywebview.mjs`（基线同错）；② `99-display-pdfcraft.mjs` 满载超时 |
| 新包单文件复跑 | `15598630` / `apps-sc3c-pdf.tgz` | `w11-regress/results/w69-pdfcraft-rerun-new-15598630-1206-075551` | — | — | — | 11/1/33 | — | — | **`99-display-pdfcraft.mjs` 全部通过（首跑败、单跑过）**；`99-display-pywebview.mjs` 复现基线同错 |
| 旧包全量计划 | `15598630` / `apps-sc3d-frame.tgz` | `w11-regress/results/w69-pdfcraft-old-15598630-1206-074401` | 1/0 | 109/0 | 1,565/1/5 | 530/1/3 | **469/0/58** | 3/0/27 | PdfCraft 用例全部干净跳过；① `nodejs-tools.test.ts` 满载偶发；② `99-display-pywebview.mjs` 基线同错 |
| 旧包单文件复跑 | `15598630` / `apps-sc3d-frame.tgz` | `w11-regress/results/w69-pdfcraft-rerun-old-15598630-1206-075649` | — | — | **17/0/0** | 6/1/33 | — | — | **`nodejs-tools.test.ts` 17/17 过（首跑败、单跑过）**；`99-display-pywebview.mjs` 复现基线同错 |

## 六、与任务书不同的做法及理由

1. **底包改用 `apps-sc3d-frame.tgz`（而非任务书/续跑指令中的 `apps-sc3a-spawn.tgz`）**：第二段同步 `win/main`（`1607eaec`）时，主干已合入 `560dd10e`（表格一律由盒子画框 + `desktop.test.ts` 禁止 `.desktop` 使用 `env`）及 `708d515c`（默认包切换为 `apps-sc3d-frame.tgz`）。若仍以 `sc3a` 为底包，回归中 `99-display-gridcraft.mjs` 会因缺少 `gridcraft-box-frame.patch` 失败；故在 `apps-sc3d-frame.tgz` 上仅增 3 个 PdfCraft 文件生成 `apps-sc3c-pdf.tgz` 与续跑要求的 `apps-sc3c2-pdf.tgz`（均未覆盖 `w10/` 内任何既有包），并以 `apps-sc3d-frame.tgz` 做旧包回归对照。
2. **本轮直接默认关闭表单脚本（`boa_engine`）与接入盒画窗框**：在第二段同步 `win/main` 时已直接合入 `pdfcraft-no-boa.patch`（`2237cb71`）与 `pdfcraft-box-frame.patch`（`560dd10e`），因此续跑中沿用同一份已通过清洁实编验证的无脚本 `pdfcraft.wasm`（`824f57c5…`，零 `boa_*`），另出 `apps-sc3c2-pdf.tgz` 并补齐带计算脚本表单 PDF 的集成/e2e/PDF.js 核验与六道全过回归（未改写已推历史）。
3. **原生 Linux 截图环境**：本机未装 `sway`，改用 `xvfb-run` + `LIBGL_ALWAYS_SOFTWARE=1` + 私有挂载命名空间挂载盒内同款 `NotoSansSC-Regular.otf` 完成全部 9 个视图的原生截图核验。

## 七、共用文件独立提交清单（便于与并行分支 `task/deckcraft` 排合入顺序）

分支 `task/pdfcraft` 上改动共用文件的提交均各自独立（基于 `win/main` `1607eaec`）：

| 提交 | 共用文件 | 说明 |
| --- | --- | --- |
| `c4849e65` | `tools/toolchain/rust/patch-craft-platform.sh` | 支持可选环境变量 `CRAFT_WINIT_PATCH` 指定 winit 去模糊补丁（默认向后兼容） |
| `ea509df8` | `tools/mkrootfs.mjs` | 在 `NAMED_ONLY`、`CLI_ALIASES`、`WANTS` 中登记 `pdfcraft` / `pdfcraft-cli` 与字体层 |
| `a5fe5856` | `tools/userland.mjs` | 在 `ON_DEMAND` 中登记 `pdfcraft` |
| `5283fba6` | `scripts/build.mjs` | 在 `DESKTOP_APPS` 中加入 `pdfcraft` |
| `97143163` | `scripts/regress-plan.ts` | 在 `USES.gpu` 规则中加入 `pdfcraft` |
| `820338a1` | `tests/integration/rootfs.test.ts` | 补充 `pdfcraft` 合一包符号链接与字体层用例 |
| `3422d9bf` | `tests/integration/desktop.test.ts` | 独立 `describe` 块核验 `pdfcraft.desktop`、图标与 `application/pdf`（缺包时自动跳过） |
| `2fd0a6d1` | `tests/unit/desktop.test.ts` | 补充 `pdfcraft` 桌面条目与图标生成单元测试 |
| `688f8a57` | `tests/unit/regress.test.ts` | 补充 `pdfcraft` 回归计划选择单元测试 |
| `c3540b5b` | `tests/e2e/office-chooser.mjs` | 当 `!app.otherType` 时允许另存为类型列表为单一项并跳过切换（不影响 WordCraft/GridCraft） |
| `4c8297a9` | `docs/images.md` | 补充 `pdfcraft.wasm` 字体层依赖与合一包符号链接说明 |
| `4874e2a5` | `docs/desktop.md` | 补充 PDF 桌面登记、语言继承、`office-chooser` 与 `application/pdf` 说明 |
| `53575065`、`581ba593` | `docs/toolchain-rust.md` | 新增 PdfCraft 构建配方、补丁、体积对照、静态表单口径与浏览器实测章节 |
| `7e3e64fa`、`dc54233b` | `docs/status.md` | 现状表新增 PdfCraft 0.23.2 行、静态表单口径与 `apps-sc3c2-pdf.tgz` |
| `377ac242`、`f6d61a3f` | `docs/third-party-programs.md` | 登记候选包 `apps-sc3c2-pdf.tgz`、明确移出 Boa 一族与回归结果 |

## 八、工作站产物清单与核验

- 新程序包位于 `~/h5box-toolchain/w10/apps-sc3c2-pdf.tgz`（附 `.sha256`、`.files.txt`，未覆盖 `apps-sc3c-pdf.tgz` 或 `w10/` 内任何既有包）及 `~/h5box-toolchain/w69-pdfcraft/out/apps-sc3c2-pdf.tgz`。
- `~/h5box-toolchain/w69-pdfcraft/out/SHA256SUMS` 已通过 `sha256sum -c SHA256SUMS` 全部 `OK`：

| 路径（相对 `~/h5box-toolchain/w69-pdfcraft/out/`） | 字节数 | SHA-256 |
| --- | ---: | --- |
| `pdfcraft.raw.wasm` | 77,998,674 | `2410a21dc78f4a1b337e31790822e55aa330c9083f67e519b898f92fb6f1723a` |
| `pdfcraft.wasm` | 59,330,311 | `824f57c545f1008b0c83ff29918dcd5cc808ceb2995c975acaaaa8e00515917d` |
| `apps-sc3c2-pdf.tgz` | 183,671,786 | `793df2fd689102c7ddf9ebedc811d9d431692c88edbb21d39d802726366f0fe9` |
| `apps-sc3c-pdf.tgz` | 183,671,707 | `bc3b432b59802f5a4a79c57df69214b3fdde9411efc17f4a14f3a313b5c0645a` |
| `pdfcraft.crates.txt` | 28,360 | `8d70405ba931cbe74327ecbc16defad81fd1d22806b4635567ee83791e7b2360` |
| `box-shots/pdfcraft-reader.png` | 123,872 | `c17c2eaba361bddc4919197851964c3f824934918c5dca4311a2b5abd1af864a` |
| `box-shots/pdfcraft-form.png` | 119,573 | `46bd94a97f97c9197943227f7d4f2f2fae0946014047a9a28f427435d291ede4` |
| `box-shots/pdfcraft-portal-save.png` | 122,015 | `5152dcc524e9faaf181a17576eda135c63a12cba92994cfcb529674cf9c7a6d8` |
| `native-shots/01-start.png` … `08-about.png`（9 张） | 共 2,432,506 | 见 `out/SHA256SUMS` |

## 九、红线核对与未做项

- **未改动禁止路径**：`git diff --name-only win/main..HEAD` 核验对 `src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`、`tools/release/`、`.github/` 修改数均为 0。
- **未改动他人目录与已有程序包**：`~/h5box-toolchain/w68-deckcraft/` 及 `w10/` 下原有全部程序包均未修改；回归上传临时文件已清理。
- **未向上游提交 issue/PR**：无任何对上游仓库的写操作。
- **待主会话合入后处理**：与 `task/deckcraft` 合并拼包并按发版流程在 `tools/release/` 登记 `pdfcraft` 与 `pdfcraft-256.png` 图标校验。
