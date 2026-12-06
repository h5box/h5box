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
---

## 第三段：复审整改、叠入主干与候选包 `apps-sc3f-pdf.tgz`

本段在工作目录 `~/h5box-toolchain/w76-pdfcraft-fix/` 完成（工具链镜像 `h5box-toolchain-rust:sc3`，`HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++`，全部构建与回归经 `with-lock.mjs` 排队、绑核 `0-15`）。基于 `win/main`（`8d166a46`）开出新分支 `task/pdfcraft-2`，叠入 `task/pdfcraft` 的全部有效改动（丢弃重复的 `CRAFT_WINIT_PATCH` 提交 `c4849e65`），落实复审 3 条必改（M1–M3）与全部建议，合出新程序包 `~/h5box-toolchain/w10/apps-sc3f-pdf.tgz` 并完成工作站全量影响面回归。

### 1. 必改项（M1–M3）与改前败 / 改后过实证

#### M1：去掉表单脚本后，带自定义 Keystroke / Format 脚本字段改坏

- **改法**（`tools/toolchain/rust/patches/pdfcraft-no-boa.patch`）：
  - `pdfcraft_js` 导出 `pub const ENGINE: bool = cfg!(feature = "boa");`，`pdfcraft_engine` 导出 `pub const JS_ENGINE: bool = pdfcraft_js::ENGINE;`。
  - 无 `boa` 时引擎直接走上游现成的“关闭 JavaScript”路径：`Session::default()` 将 `js_off` 置为 `!pdfcraft_js::ENGINE`，`Session::set_javascript(on)` 强制 `let on = on && pdfcraft_js::ENGINE;`，`Session::javascript()` 返回 `!self.js_off && pdfcraft_js::ENGINE`。
  - `crates/ui-egui/src/dialogs/preferences.rs` 仅在 `pdfcraft_engine::JS_ENGINE` 为真时加入 `javascript_page()`（首选项隐藏“JavaScript”页）。
  - 占位执行函数（`run`、`run_shared`、`run_shared_calculations`、`ScriptSession::run*`）兜底统一改为返回 `Outcome { rc: true, value: event.value, realm_untouched: true, ..Default::default() }`。
- **测试补强**（`tests/integration/pdfcraft-cases.ts`、`tests/integration/pdfcraft.test.ts`、`tests/e2e/steps/99-display-pdfcraft.mjs`）：
  - `makeScriptedFormPdf()` 在原有 `qty`/`price`/`total`（`/AA /C`）/`note` 与 `/OpenAction` 基础上，新增带自定义 `/AA /K`（Keystroke）脚本的 `code` 字段与带自定义 `/AA /F`（Format）脚本的 `label` 字段。
  - CLI 集成测试与浏览器 e2e 均填写 `qty`、`note`、`code`、`label` 并保存，直接解析保存后的 PDF 字节核对 `/V` 与 `/AP /N` 外观流文本均含填入值、且 `total` 仍为 `"30"`。（注：本段原在 e2e 中调用未指定视口的 `ui.inspect` 查首选项隐藏 JavaScript，实际只查了主窗口 `ViewportId::ROOT` 而未落到首选项独立子视口；第四段已改为 `ui.inspect {"viewport":"focused"}` 并补正对照后实测核对。）
- **改前必败实证**（旧产物 `w69` `824f57c5…`）：
  - CLI（`logs/m1-before-cli.log`）：填写 `code` 直接报错退出码 1：`pdfcraft-cli: step 3 (form_fill): The value entered does not match the format of the field [ code ]`；单独填写 `label`（`"Visible-Label"`）虽写入 `/V (Visible-Label)`，但重画后的 `/AP /N` 外观流为 `1 0 0 1 2 7.934 Tm () Tj`（空串，PDF 内视觉为空白）。
  - Chromium e2e（`logs/m1-before-e2e.log`）：`8 passed, 1 failed, 33 skipped`，`PdfCraft opens a scripted-calculation form PDF without error, fills and saves a static field silently without running JS` 失败（`code` 拒收输入、`label` 外观为空）。
- **改后全过实证**（新产物 `d7022529…`）：
  - CLI（`logs/m1-after-cli.log`）：`tests/integration/pdfcraft.test.ts` **4/4 通过**（6.7 s），`code`（`"OK-42"`）与 `label`（`"Visible-Label"`）的 `/V` 与 `/AP /N` 外观流均含填入字，`total` 保持 `"30"`。
  - 双浏览器 e2e（`logs/m1-after-e2e-chromium.log`、`logs/m1-after-e2e-firefox.log`）：Chromium 153 **9/0/33**、Firefox 155 **9/0/33** 全过，含 `/V` + `/AP /N` 外观流核对（首选项隐藏 JavaScript 页的真子视口核对见第四段）。

#### M2：消除与主干重复的 winit 补丁

- **改法**：叠入 `win/main` 时丢弃加 `CRAFT_WINIT_PATCH` 的提交 `c4849e65`，删除 `tools/toolchain/rust/patches/pdfcraft-winit-no-kwin-blur.patch` 与 `pdfcraft.env` 中对应两行；`docs/toolchain-rust.md` 照实重写。
- **验证**：清洁 `CRAFT_ACTION=prepare`（`prepare.log:994`）确认主干 `patch-craft-platform.sh` 按 `Cargo.lock` 的 `winit@0dfcec0e` 自动套用 `winit-0.30-no-kwin-blur-0dfcec0e.patch`（`--fuzz=0`）。仅含 M1+M2 的对照构建 `buildA` 与 `w69` 对比：`crates.txt` 523 行逐行一致（0 差异），预处理后体积仅因 M1 差 `-1,311 B`（`59,329,000` 对 `59,330,311`）。
- 补丁计数演变：原 18 条 → 去 M2 重复 winit 补丁为 17 条 → 去死代码 `pdfcraft-boa-no-cdylib.patch` 为 16 条 → 新增 M3 `pdfcraft-rsa-sign.patch` 与满载选择框修复 `pdfcraft-rfd-wali.patch`、`pdfcraft-craft-dialogs-wali.patch` 共 3 条 → 最终 **19 条 PdfCraft 专用补丁 + 复用 9 条通用 vendor 补丁 + 自动选用的 `winit-0.30-no-kwin-blur-0dfcec0e.patch`**（全部通过清洁 `--fuzz=0` 验证）。

#### M3：盒内纯 Rust RSA 签名与建密钥（在体积门槛内，保留接入）

- **改法**（`tools/toolchain/rust/patches/pdfcraft-rsa-sign.patch`；本段曾误一并在 `pdfcraft-craft-pkcs7.patch` 添加未被引用的 RSA 实现，第四段经检索与编译期核实后已将 `pdfcraft-craft-pkcs7.patch` 退回首版）：
  - 不引入 `aws-lc-rs`、不新增任何外部 crate：复用 `Cargo.lock` 里已有的纯 Rust `rsa = "=0.10.0-rc.18"`（启用 `std` + `hazmat`）与 `getrandom`，在 `pdfcraft-sign`（`crates/sign/src/keys.rs`）的 WALI 分支接通 RSA 2048/3072/4096 密钥生成（`RsaPrivateKey::new` + PKCS#8 DER）、PKCS#8/PKCS#12 载入（`BoxedUint::from_be_slice_vartime` 处理任意字节长如 `e = 65537`）与 PKCS#1 v1.5（SHA-256/384/512）签名。
- **体积门槛实测**（纯 M3 增项 = `buildB − buildA`，预处理后）：
  - 原始增量：**`+113,548 B`**（+110.9 KB，**≤ +150 KB 门槛**）；
  - GNU `gzip -n -9` 增量：**`+48,657 B`**（+47.5 KB，**≤ +50 KB 门槛**）；
  - GNU `gzip -n -6` 增量：`+48,861 B`；`brotli -q 11` 增量：`+38,397 B`；新增 crate 数：**0**（仍为 523 个）。
  - 两项均低于门槛，按任务书要求**保留接入**。
- **改前必败 / 改后全过实证**（`logs/m3-rsa-probe.log` 与 `tests/integration/pdfcraft.test.ts` 第 3 项）：
  - 改前（`buildA`）：`sign_id_create`（`algorithm: "rsa2048"`）报错退出码 1：`step 1 (sign_id_create): not supported: creating RSA keys in the browser (use a P-256 key)`。
  - 改后（`buildB` 与最终 `buildC`）：盒内一次跑通 `sign_id_create`（RSA 2048 位，生成 `.p12` 与 `.cer`）→ `doc_open` → `sign_document`（`ETSI.CAdES.detached`）→ 重开已签 PDF → `sign_trust` 信任证书 → `sign_list` 验签返回 `all_valid: true`、`status: "valid"`、`algorithm: "RSA 2048-bit with SHA-256"`、`certificate.key: "RSA 2048-bit"`（`pdfcraft.test.ts` 3.4 秒通过）。

### 2. 复审建议逐项落实

1. **删死代码**：删除 `tools/toolchain/rust/patches/pdfcraft-boa-no-cdylib.patch` 及 `pdfcraft.env` 对应行；删除 `pdfcraft-desktop-services.patch` 中已失效的 `crates/js/src/run.rs` 片段。
2. **`mkrootfs.mjs` 与 `rootfs.test.ts`**：`NAMED_ONLY` 移去不存在的 `'pdfcraft-cli.wasm'`（照 DeckCraft 只保留 `'pdfcraft.wasm'`），`tests/integration/rootfs.test.ts` 旧包测试循环移除 `pdfcraft`。
3. **`docs/toolchain-rust.md` 勘误与挪位**：`### PdfCraft` 移至 `### DeckCraft` 之后；`egui` 提交号改为 `f5025284`；`ctl` 参数改写为 `--list`、`--pid`、`--out`（无 `--socket`）；`pdfcraft-renderer.patch` 说明不改 `winit` 的 `wayland-dlopen`、`csd-adwaita-notitle`；“复用 8 条”更正为“复用 9 条”；删除 `boa-no-cdylib` 描述；更新全部体积、补丁、导入与 M1–M3 说明。
4. **`docs/craft-onebin.md`**：补齐 PdfCraft 条目、16 个 CLI 子命令、`ctl --out`，写明盒内拒绝 TCP `--control`（其余三款办公程序保留 TCP）。
5. **`docs/desktop.md` `zh-TW` 实测**：在 `LANG=zh_TW.UTF-8` 下启动盒内 PdfCraft（`logs/zh-tw-and-prefs.log`），`ui.state.language` 为 `"auto"`，`ui.inspect` 查 `"File"` 命中 5 处、`"All tools"` 命中 6 处、`"文件"` 命中 0 处，确认为**退回英文界面**（与 WordCraft 同口径），已照实写进 `docs/desktop.md` 第 126 行。
6. **`tests/e2e/office-chooser.mjs`**：第 102 行注释标明 `otherType` 为可选参数。
7. **`tests/e2e/steps/99-display-pdfcraft.mjs` 稳定化与满载回退选择框超时根因查修**：
   - 替换全部固定等待：`create.blank` 改为等待 `ui.state` 出现活动文档、`Ctrl+B` 改为等待活动文档 `dirty === true`；静止检测与 DeckCraft 对齐（连续 1 秒换帧计数不变，最多等 15 秒后再测 3 秒 0 换帧）；点表单字段后等待 `ui.inspect` 返回 `focused === true` 再发键入。
   - **满载回退选择框超时根因实证**（`logs/repro-chooser-timeout.log`，4 并发 Chromium + 16 核满载压测，改前 11/12 在 `[W3 T2]` 稳定复现 `timed out: the page gone: the program draws its own chooser (last: null)`）：
     - 带时间戳日志锁定：`09:28:31.080Z` 页面 `detach()` → `<= 09:28:31.228Z` 收到 `Ctrl+O` → `rfd` 第 1 次尝试额外起线程向 Wayland 合成器请求 `zxdg_exporter_v2`（h5box 不宣告该协议），满载下线程启动 + 往返耗去 **~388 ms** 至 `09:28:31.616Z`（`Wayland compositor did not reposne with xdg foreign token`）→ `09:28:31.774Z`（+158 ms）`libdbus` 返回 `org.freedesktop.DBus.Error.ServiceUnknown` → `09:28:31.800Z`（+26 ms）zenity 回退 `unsupported`，整次调用耗 **~572 ms ≥ `craft-dialogs` 的 `TOO_QUICK = 300 ms`**。
     - `craft-dialogs::native::timed()` 将此次 `ServiceUnknown` 误判为用户按 Esc 取消（`Answer::Cancelled`），跳过第 2 次重试，从未弹出程序内置 `FileChooser`。
   - **根治修法**（`pdfcraft-rfd-wali.patch` + `pdfcraft-craft-dialogs-wali.patch`）：WALI 上直接跳过无用的 `WaylandWindowIdentifier` 线程/往返（顺带缩减产物 15,097 B / 79 个函数）；`rfd` 新增原子计数 `portal_unavailable_seq()`，在 D-Bus 连接/调用报错（`ServiceUnknown`/无总线）或 `OpenFile` 回复后 300 ms 内立即收到 `Response(2)`（剔除线程启动耗时）时自增；`craft-dialogs::native::retried` 在 WALI 上改按 `portal_unavailable_seq()` 判定门户不可用而非靠墙上总耗时 `TOO_QUICK`。
   - **改后压测验证**（`logs/after-chooser-stress.log`）：同等 4 并发 Chromium + 16 核满载条件下连跑 12 轮完整 `officeChooser`，**12/12 全部通过（0 超时）**。
8. **进程/线程/信号类完整导入表**：见下节第 4 项（不再只写“零 `SYS_fork`”）。
9. **`docs/third-party-programs.md` 资产与许可核查**：对最终 `pdfcraft.wasm` 逐字节核对内嵌资产（Inter Regular/SemiBold、JetBrains Mono Regular、Dancing Script Regular、Ubuntu Light、Noto Emoji、Hack Regular、emoji-icon-font、Foxit 14 字体与 Adobe CMap、Lucide、freehand-highlighter、CGATS001/sRGB ICC、ICU4X 32 个 crate、静态链入 `libdbus 1.14.10` AFL-2.1，以及 0 命中的未编入资产），汇总 `wasm32-wali-linux-musl` 实际 523 个普通 crate 许可（0 个静态链接 GPL/LGPL/AGPL/MPL-2.0 单一许可 crate），并按 `tools/release/check.sh` 将 OFL 计作 copyleft 的口径写明发版随附全文与禁止 `omit upstream`/`omit crates` 的要求（不改 `tools/release/`）。
10. **`tools/userland.mjs` `ON_DEMAND` 统一**：在 `foot`、`wordcraft`、`gridcraft` 后同时列入 `{ app: 'deckcraft' }` 与 `{ app: 'pdfcraft' }`。理由：`ON_DEMAND` 的桌面应用块原本已登记了 `foot`、`wordcraft`、`gridcraft` 三个 `NAMED_ONLY` 程序，`deckcraft` 与 `pdfcraft` 属同级桌面程序，统一补齐两者可保持 `ON_DEMAND` / `onDemandCommands()` 一致（是否打入默认镜像仍由 `mkrootfs.mjs` 的 `NAMED_ONLY` 控制）。

### 3. 体积实测与对照（`w69` 改前 → `buildA` → `buildB` → 最终 `buildC`）

| 阶段 / 产物 | 原始字节 | GNU `gzip -6` | GNU `gzip -9` | `brotli -11` | 函数 / 导入 | 相对改前 (`w69`) |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| 改前 `w69` `pdfcraft.raw.wasm` | 77,998,674 | — | 25,180,634 | 16,493,331 | 99,059 / 172 | 基线 |
| 改前 `w69` `pdfcraft.wasm`（预处理） | 59,330,311 | 22,886,546 | 22,801,841 | 15,149,242 | 99,059 / 174 | 基线 |
| `buildA`（M1+M2 无 RSA，预处理） | 59,329,000 | 22,883,309 | 22,803,245 | 15,154,277 | 99,059 / 174 | -1,311 B |
| `buildB`（M1+M2+M3 含 RSA，预处理） | 59,442,548 | 22,932,170 | 22,851,902 | 15,192,674 | 99,196 / 174 | +112,237 B（纯 M3: +113,548 B / gz9 +48,657 B） |
| **最终 `buildC` `pdfcraft.raw.wasm`** | **78,095,139** | 25,335,282 | 25,222,036 | 16,537,239 | 99,117 / 172 | +96,465 B |
| **最终 `buildC` `pdfcraft.wasm`（预处理）** | **59,427,451** | **22,927,284** | **22,849,663** | **15,189,355** | **99,117 / 174** | **+97,140 B / gz6 +40,738 B / gz9 +47,822 B / br11 +40,113 B** |

注：`buildC` 较 `buildB` 因跳过 `rfd` 的 `WaylandWindowIdentifier` 再缩减 `15,097 B` 与 79 个函数；`prepare-wasm.mjs` 在 83,598 处循环插入信号检查（耗时 15,228 ms），`asyncifyImports: []`；`check-upstream-icons.py` 校验 21 个上游图标文件 0 命中，预期 `pdfcraft-256.png`（6,258 B）命中于偏移 `0x2bd7088`。

### 4. 最终产物全部进程 / 线程 / 信号类 Wasm 导入清单

`pdfcraft.wasm` 全部 `WebAssembly.Module.imports` 共 **174** 项（172 个 `wali.*` + `h5box.signal_word` + `h5box.signal_poll`）。其中进程、线程与信号类相关导入全部列出如下（共 **38 项** = 36 个 `wali.*` + 2 个 `h5box.signal_*`；本段原按窄正则漏列了 `rt_sig*`/`sigaltstack`/`pause`/`futex`/`set_tid_address`/`set_robust_list`/`sched_*`/`prctl`，现照真实导入表补全）：

- 进程退出（3）：`wali.__proc_exit`、`wali.SYS_exit`、`wali.SYS_exit_group`
- 进程创建与回收（4）：`wali.SYS_execve`、`wali.SYS_wait4`、`wali.SYS_waitid`、`wali.SYS_h5box_spawn`
- 进程与会话标识及控制（8）：`wali.SYS_getpid`、`wali.SYS_getppid`、`wali.SYS_gettid`、`wali.SYS_setpgid`、`wali.SYS_getpgid`、`wali.SYS_setsid`、`wali.SYS_getsid`、`wali.SYS_prctl`
- 线程创建、同步与调度（10）：`wali.__wasm_thread_spawn`、`wali.SYS_set_tid_address`、`wali.SYS_set_robust_list`、`wali.SYS_futex`、`wali.SYS_sched_yield`、`wali.SYS_sched_getaffinity`、`wali.SYS_sched_getparam`、`wali.SYS_sched_setparam`、`wali.SYS_sched_getscheduler`、`wali.SYS_sched_setscheduler`
- 信号（11 + 2）：`wali.SYS_rt_sigaction`、`wali.SYS_rt_sigprocmask`、`wali.SYS_rt_sigreturn`、`wali.SYS_rt_sigpending`、`wali.SYS_rt_sigsuspend`、`wali.SYS_sigaltstack`、`wali.SYS_kill`、`wali.SYS_tkill`、`wali.SYS_pidfd_open`、`wali.SYS_pidfd_send_signal`、`wali.SYS_pause`，另预处理插入 `h5box.signal_word`（global）与 `h5box.signal_poll`（function）
- **零 `SYS_fork`、零 `SYS_vfork`、零 `SYS_clone`，不走 Asyncify。**

### 5. 新候选程序包 `~/h5box-toolchain/w10/apps-sc3f-pdf.tgz`

- **底包**：`~/h5box-toolchain/w10/apps-sc3e2-deck.tgz`（177,477,306 字节，145 个文件，sha256 `c06f23d47b11a76368acf3a621ba070065b921aa2459d835aeba11599eef1fe3`）。
- **打法校验**：`tar -xzpf` 解开底包后以 `tar --sort=name --mtime=@0 -cf - . | gzip -n -6` 原样重打，复现底包 sha256 逐字节一致；放入下表 3 个文件（`0644`）连打两次 `cmp` 逐字节一致；`diff -u apps-sc3e2-deck.files.txt apps-sc3f-pdf.files.txt` 仅多出下表 3 行；文本文件 `.desktop`/`.svg` 0 个 CR；`w10/` 原有包均未修改。
- **新包信息**：
  - 路径：`~/h5box-toolchain/w10/apps-sc3f-pdf.tgz`（附 `.sha256`、`.files.txt`）
  - 字节：**`200,402,575`**（较底包 `+22,925,269 B` / `+12.92%`，共 **148** 个文件）
  - SHA-256：**`78849d39215868ec3df3b7e531f5297545a227bc26e65942a705476b85079ac3`**

| 新增文件 | 字节 | GNU `gzip -9` | SHA-256 |
| --- | ---: | ---: | --- |
| `pdfcraft.wasm` | 59,427,451 | 22,849,663 | `d70225298479be86fcc9d8b1f2d55c9bc2f5a9a683c27b7bc160346781b337e3` |
| `pdfcraft.desktop` | 447 | 352 | `9d2eec1ea94202d00b21da1f72630f99a77a97b6f7918683fba8a75ec8a4618e` |
| `pdfcraft.svg` | 1,049 | 470 | `9d6eaaf2bcee34835685ba0f58c25f84efdc60dd23601bbe6c44143f9f890752` |

### 6. 工作站回归验收（`regress.sh`，`--since win/main`，`apps-sc3f-pdf.tgz`）

在叠入主干并提交复审整改的 `task/pdfcraft-2` 头 `15f00689` 上，以 `--plan --json --since win/main` 生成完整受影响计划，通过 `~/h5box-toolchain/w11-regress/regress.sh`（经 `with-lock.mjs` 排队、16 核、`H5BOX_APPS=~/h5box-toolchain/w10/apps-sc3f-pdf.tgz`）实跑完成，总耗时 **723 秒**。

- **结果目录**：`~/h5box-toolchain/w11-regress/results/w76-pdfcraft-2-15f00689-1206-181620`（临时上传文件 `upload/src-w76-pdfcraft-2-15f00689.tar.gz` 与 `upload/w76-pdfcraft-2-plan-15f00689.json` 已于回归完成后删除）

| 道（lane） | passed | failed | skipped | groups skipped | 耗时 | 结论 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `typecheck` | 1 | 0 | 0 | 0 | 1.3 s | **ok** |
| `unit`（5 jobs） | 109 | 0 | 0 | 0 | 6.4 s | **ok** |
| `integration`（4 jobs，112 文件） | 1,624 | 0 | 3 | 1 | 475 s | **ok** |
| `e2e:chromium`（2 shards，Chromium 153.0.8010.12） | 547 | 1 | 3 | 0 | 633 s | 仅已知基线 1 败（见下） |
| `e2e:firefox`（3 shards，Firefox 155.0） | 487 | 0 | 60 | 0 | 397 s | **ok** |
| `e2e-noapps:chromium`（Chromium 153.0.8010.12） | 3 | 0 | 27 | 0 | 1.1 s | **ok** |

- **`e2e:chromium` 唯一失败核查**：`99-display-pywebview.mjs: pywebview desktop app end-to-end (cross-site frame mode)`（`Error: frame: window closed: timed out (last=false)` at `99-display-pywebview.mjs:352`），属任务书已写明的已知基线失败，与 PdfCraft 无关。
- **PdfCraft 端到端多片满载实测**：
  - Chromium（shard 1/2）：全部 6 步通过（页面 8,065 ms、frame 4,192 ms、脚本表单 6,125 ms、门户与回退选择框 17,034 ms［回退 `detached 600 ms` / `noDesktop 402 ms` / `noBus 363 ms`］、双窗口 `ctl` 页面 4,018 ms / frame 5,393 ms）。
  - Firefox（shard 2/3）：全部 6 步通过（页面 9,543 ms、frame 4,750 ms、脚本表单 6,414 ms、门户与回退选择框 20,670 ms［回退 `detached 560 ms` / `noDesktop 654 ms` / `noBus 548 ms`］、双窗口 `ctl` 页面 5,185 ms / frame 4,080 ms）。
  - 同包内的 WordCraft、GridCraft、DeckCraft 全部端到端与集成用例在双浏览器下全部通过。

### 7. 红线核对与留存产物

- **红线核查**：`git diff --name-only win/main..HEAD` 对 `src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`、`tools/release/`、`.github/` 修改数均为 **0**；`task/pdfcraft` 未改动；`w69-pdfcraft/` 仅只读；`w10/` 原有包均未触碰。
- **工作站留存目录**（`~/h5box-toolchain/w76-pdfcraft-fix/`，源码与中间构建树已清）：
  - `out/{pdfcraft.wasm,pdfcraft.raw.wasm,pdfcraft.crates.txt,pdfcraft.crates.tree,SHA256SUMS}`（`sha256sum -c SHA256SUMS` 全部 OK）
  - `logs/`（构建、改前/改后实证、RSA 探针、`zh-TW`、满载压测复现与修复日志）
  - `repo/`（干净工作树，`task/pdfcraft-2`）

## 第四段：二轮复审整改、无墙钟门户与候选包 `apps-sc3f2-pdf.tgz`

本段在工作目录 `~/h5box-toolchain/w78-pdfcraft-fix2/` 完成（工具链镜像 `h5box-toolchain-rust:sc3`，`HOST_CC=/opt/llvm/bin/clang HOST_CXX=/opt/llvm/bin/clang++`，全部构建、浏览器测试与回归经 `with-lock.mjs` 排队、绑核 `0-15`）。基于 `win/main`（`c31e25a7`）开出新分支 `task/pdfcraft-3`，无冲突原样叠入 `task/pdfcraft-2` 在 `8d166a4` 之上的全部 31 个提交，落实二轮复审 4 项必改与 6 项建议，重编 `pdfcraft.wasm`，合出新候选程序包 `~/h5box-toolchain/w10/apps-sc3f2-pdf.tgz`，并完成工作站全量影响面回归。

### 1. 四项必改项与改前 / 改后实证

1. **回退选择框彻底去掉墙钟与全局计数器（通用名共享补丁）**
   - **改法**：删去 `pdfcraft-rfd-wali.patch` 与 `pdfcraft-craft-dialogs-wali.patch`，新建通用名共享补丁 `tools/toolchain/rust/patches/rfd-0.17-wali-portal.patch` 与 `tools/toolchain/rust/patches/craft-dialogs-wali-portal.patch`（本轮仅在 `tools/toolchain/rust/craft/pdfcraft.env` 启用）：
     - `rfd-0.17-wali-portal.patch`：WALI 上保留跳过无用的 `WaylandWindowIdentifier::from_raw`（`zxdg_exporter_v2` 往返）；彻底移除 `elapsed < 300ms` 墙钟条件及进程全局原子计数器 `PORTAL_UNAVAILABLE_SEQ`/`portal_unavailable_seq()`；`parse_response` 在 WALI 上将 `response_code != 1`（即 `Response(2)` 等）一律返回 `None`（门户不可用）、`response_code == 1` 返回 `Some(vec![])`（用户取消）；并在 `AsyncFileDialog` 上暴露逐次请求返回 `Result<Option<_>, ()>` 的 `pick_file_portal`、`pick_files_portal`、`pick_folder_portal`、`save_file_portal`，避免同进程双窗口并发开框串话。
     - `craft-dialogs-wali-portal.patch`：`src/portal.rs` 的 `classify()` 在 WALI 上无条件将 `code == 2` 判为 `Decision::Retry`（→ `SaveOutcome::UseRfd`），不再看 `elapsed < TOO_QUICK`（涵盖“另存为”先走 zbus 门户的路径）；`src/native.rs` 的 WALI `retried` 直接消费 `rfd` 的 `*_portal()` 逐次 `Result`（`Ok(Some)` → `Paths`、`Ok(None)` → `Cancelled`、`Err(())` → `Unavailable`）。
     - 测试适配：`tests/e2e/office-chooser.mjs` 在 `window.stopAsk()`（3 秒后发 `Response(2)`）后增加可选钩子 `app.dismissFallback`，仅在 `99-display-pdfcraft.mjs` 的 `OFFICE` 上启用（核实 PdfCraft 弹出内置选择框后按 `Escape` 收掉，不影响其余三款办公程序）；`99-display-pdfcraft.mjs` 新增专门步骤区分“打开”与“另存为”各自的 `Response(1)` 快速取消与 `Response(2)` 立即/延迟回退。
   - **改前必败实证**（`apps-sc3f-pdf.tgz`，日志 `logs/step2-before-and-bench.log`）：
     - `Open + delayed 500ms Response(2)` → `opened=false`（复现旧 `rfd` 补丁 300 ms 墙钟误判为取消）；
     - `SaveAs + delayed 500ms Response(2)` → `opened=false`（复现上游 `craft-dialogs/src/portal.rs:178` `elapsed < TOO_QUICK` 误判为取消）；
     - `Open/SaveAs + immediate Response(2)` → `opened=true`；`Open/SaveAs + quick Response(1)` → `opened=false`。
   - **改后全过实证**（`apps-sc3f2-pdf.tgz`，日志 `logs/step4-browser-suite-run2.log`、`logs/step4-e2e-and-stress.log`）：
     - 改后对照 6/6 全过：`Open` 与 `SaveAs` 在立即无处理器与延迟 500 ms `Response(2)` 下均 `opened=true`（`ui.inspect "文件名"` 命中 2），在 `<50 ms` 快速 `Response(1)` 下均 `opened=false` 且程序 `ui.state` 照常；
     - `99-display-pdfcraft.mjs` 在 Chromium 153（**10/0/33**）与 Firefox 155（**10/0/33**）全过；
     - 4 并发 Chromium + 16 核满载 12 轮完整 `officeChooser` 压测（含每轮 3 秒后 `stopAsk()` 触发的 `Response(2)` 回退校验）：**12/12 全部通过（0 失败）**。

2. **e2e 首选项隐藏 JavaScript 页改为真子视口检测**
   - **改前复现**（`logs/step2-before-and-bench.log`）：打开首选项后，`box.display.windows()` 显示独立子窗口 `{"id":2,"title":"首选项","focused":true}`，但未指定视口的 `ui.inspect` 只读主窗口 `ViewportId::ROOT`，对 `"常规"`、`"外观"`、`"文档"`、`"JavaScript"` 均返回 `count=0`，无法测出页面是否在场。
   - **改法**：`pdfcraft-one-program.patch` 扩展 `crates/ui-egui/src/control.rs` 的 `ui.inspect`，支持可选参数 `"viewport": "focused"`（剔除该键后按 `host.key_window()` 调 `access::inspect` 并在回复里返回 `"viewport": "child" | "root"`，缺省仍为 `ViewportId::ROOT`）。`99-display-pdfcraft.mjs` 打开首选项后聚焦 `"首选项"` 窗口，先用正对照 `ui.inspect '{"viewport":"focused","query":"填写与签名","limit":20}'` 断言 `viewport === 'child'` 且 `count > 0`，再查 `JavaScript` 断言 `viewport === 'child'` 且 `count === 0`。
   - **改后实证**（`logs/step4-browser-suite-run2.log`、`logs/step4-e2e-and-stress.log`）：聚焦首选项子视口时，`填写与签名` 命中 **7** 处、`外观` 命中 **6** 处、`注释` 命中 **7** 处（均 `viewport=child`），`JavaScript` 命中 **0** 处（`viewport=child`）；Chromium 与 Firefox e2e 均通过。`docs/toolchain-rust.md` 与报告第三段已照实改写。

3. **回退 `pdfcraft-craft-pkcs7.patch` 中无人调用的约 110 行 RSA 代码**
   - **核实证据**：
     - 全树检索确认 PdfCraft 工作区仅使用 `craft_pkcs7` 的 `der`、`cms::{sign_with, SigningCertificate, SigningInput}`、`keys::{Scheme, PssParams}`、`PublicKey`、`DigestAlg`、`Error`、`x509::Certificate`、`revocation::CertificateList`、`timestamp::parse_request`，零处引用 `craft_pkcs7::PrivateKey`、`generate_rsa`、`parse_rsa_wali`、`WaliRng` 或 `craft_pkcs7::pkcs12`。
     - 编译期证据（`logs/finish-build-check.log`）：将 `.cargo/wali-vendor/craft-pkcs7-0.1.0/src/` 中 `PrivateKey`、`from_pkcs8`、`generate_rsa`、`sign`、`pkcs12`、`sign_detached`、`self_signed` 全部收紧为 `pub(crate)` 后，通过 `CRAFT_ACTION=check` 跑 `cargo check --release --locked --offline --target wasm32-wali-linux-musl -p pdfcraft` 退出码 **0** 通过。
   - **改法**：将 `tools/toolchain/rust/patches/pdfcraft-craft-pkcs7.patch` 退回首版（`59edfa94`：仅改 `aws-lc-rs` cfg 并将 `Inner::Rsa` 留作单元变体）；`docs/toolchain-rust.md` 与报告第三段照实修改。重编后体积略降（预处理 `-7,348 B`，见第 3 节）。

4. **`docs/craft-onebin.md` 照实说明 WALI 上忽略 `PDFCRAFT_CONTROL_*`**
   - **改法**：核对 `pdfcraft-one-program.patch`（WALI 只拒绝 `--control`、`--control-token`、`--control-token-file` 三个命令行参数；`control_options` 在 WALI 上被 `#[cfg]` 掉，`PDFCRAFT_CONTROL_*` 环境变量不读也不起 TCP 监听）。将 `docs/craft-onebin.md` 第 71 行改为明确区分“显式拒绝三个命令行参数、忽略 `PDFCRAFT_CONTROL_*` 环境变量”，未改代码。

### 2. 六项复审建议逐项落实

1. **RSA 私钥临时缓冲 `Zeroizing`**：`pdfcraft-rsa-sign.patch` 在 `crates/sign/src/keys.rs` 新增 `zeroized_uint` 与 `zeroized_seq`，将 `d`/`p`/`q`/`dp`/`dq`/`qinv` 6 个私钥 DER 编码缓冲（含符号位补 `0x00` 临时缓冲）以及 `pkcs1`/`info` 的 `SEQUENCE` 拼接缓冲全部以 `Zeroizing` 包裹（照上游 EC 做法）。
2. **盒内 RSA 建密钥实测（Chromium 153，各 5 次）**：
   - `apps-sc3f2-pdf.tgz` 终版产物（`logs/step4-browser-suite.log`，`pdfcraft-cli run sign_id_create`，含 CLI 启动与 PKCS#12 PBKDF2；`p256` 基线 3 次 `[693, 697, 1029]`，中位 **697 ms** / 最长 **1,029 ms**）：
     - `rsa2048`：`[722, 784, 836, 854, 880]` → 中位 **836 ms**，最长 **880 ms**
     - `rsa3072`：`[935, 1222, 1315, 1981, 2281]` → 中位 **1,315 ms**，最长 **2,281 ms**
     - `rsa4096`：`[1194, 1685, 2319, 2980, 3235]` → 中位 **2,319 ms**，最长 **3,235 ms**（改前 `apps-sc3f-pdf.tgz` 同法 5 次 `[1346, 2309, 2361, 3164, 7426]`，中位 2,361 ms / 最长 7,426 ms）
   - 三种规格中位均低于 3 秒，WALI 上全部保留，实测数字及 4096 尾延迟已照实写入 `docs/toolchain-rust.md`。
3. **独立 CMS RSA 验签**：`tests/integration/pdfcraft.test.ts` 新增 `verifyPdfCmsRsaSha256`，直接解析已签 PDF 的 `/ByteRange` 与 `/Contents` CMS DER，用 Node `node:crypto`（OpenSSL）独立核对：`/ByteRange` 覆盖全文件除 `/Contents` 外字节、SHA-256 `messageDigest` 匹配、自签 X.509 RSA-2048 证书公钥与自身签名通过 `cert.verify(cert.publicKey)`、RFC 5652 §5.4 `signedAttrs` 改标 `0x31`（`SET OF`）后 `crypto.verify('sha256', ...)` 返回 `true` 且翻转 1 bit 负对照返回 `false`。
4. **完整进程 / 线程 / 信号类 Wasm 导入清单**：照真实 `WebAssembly.Module.imports`（174 项 = 172 `wali.*` + `h5box.signal_word` + `h5box.signal_poll`）完整重列全部 **38** 项进程、线程与信号导入（36 `wali.*` + 2 `h5box.signal_*`，补齐此前窄正则漏列的 `SYS_rt_sigaction`、`SYS_rt_sigprocmask`、`SYS_rt_sigreturn`、`SYS_rt_sigpending`、`SYS_rt_sigsuspend`、`SYS_sigaltstack`、`SYS_pause`、`SYS_futex`、`SYS_set_tid_address`、`SYS_set_robust_list`、`SYS_sched_*`、`SYS_prctl`），已同步 `docs/toolchain-rust.md` 与本报告第三段。
5. **关闭 JavaScript 的 XFA 副作用**：核对上游 `crates/engine/src/open.rs:223` 与 `crates/engine/src/session/editing.rs:158` 后，在 `docs/toolchain-rust.md`、`docs/status.md` 与 `docs/third-party-programs.md` 讲表单处明确写明“XFA 表单的初始化脚本不会运行，编辑 XFA 表单也不会回写 `datasets`”。
6. **`craft-ui-contract` 图标集第三方许可核查**：逐字节扫描 `demo/apps/` 中全部四款办公程序，确认四套图标集均 **100%** 编入 `wordcraft.wasm`、`gridcraft.wasm`、`deckcraft.wasm`、`pdfcraft.wasm`（合计 721 个 SVG / 314,090 B）：
   - **Lucide 1.63.0**（168/168，68,915 B，**ISC**，Feather 衍生 **MIT**）→ `storytold/craft-libs`：`crates/ui-contract/icons/lucide/LICENSE`
   - **Phosphor Icons v2.0.8**（256/256，104,960 B，**MIT**；套件自绘补缺字形 `MIT OR Apache-2.0`）→ `crates/ui-contract/icons/phosphor/LICENSE`
   - **IBM Carbon Icons v11.119.0**（`@carbon/icons` 11.91.0，136/136，60,279 B，**Apache-2.0**）→ `crates/ui-contract/icons/carbon/LICENSE`
   - **Tabler Icons v3.50.0**（161/161，79,936 B，**MIT**）→ `crates/ui-contract/icons/tabler/LICENSE`
   - 均已补入 `docs/third-party-programs.md` 的 PDF、文档、表格、演示四节及发版 `LICENSES/` 清单（仅改文档）。

### 3. 体积对照（`apps-sc3f-pdf` → `apps-sc3f2-pdf`）

| 产物 | 原始字节 | GNU `gzip -6` | GNU `gzip -9` | `brotli -11` | 函数 / 导入 | 相对 `apps-sc3f-pdf` |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| `apps-sc3f-pdf` `pdfcraft.raw.wasm` | 78,095,139 | 25,335,282 | 25,222,036 | 16,537,239 | 99,117 / 172 | 基线 |
| `apps-sc3f2-pdf` `pdfcraft.raw.wasm` | **78,085,433** | **25,339,696** | **25,224,800** | **16,533,129** | **99,097 / 172** | `-9,706 B` / br11 `-4,110 B` |
| `apps-sc3f-pdf` `pdfcraft.wasm`（预处理） | 59,427,451 | 22,927,284 | 22,849,663 | 15,189,355 | 99,117 / 174 | 基线 |
| **`apps-sc3f2-pdf` `pdfcraft.wasm`（预处理）** | **59,420,103** | **22,927,284** | **22,843,337** | **15,188,794** | **99,097 / 174** | **`-7,348 B` / gz6 `0 B` / gz9 `-6,326 B` / br11 `-561 B`** |

注：`prepare-wasm.mjs`（不加 `-O`）在 83,586 处循环插入信号检查（耗时 14,840 ms），`asyncifyImports: []`；`crates.txt` 523 个普通依赖与 `apps-sc3f-pdf` 逐行一致；`check-upstream-icons.py` 校验 21 个上游图标文件 0 命中，`pdfcraft-256.png`（6,258 B）命中于偏移 `0x2bd5524`。

### 4. 新候选程序包 `~/h5box-toolchain/w10/apps-sc3f2-pdf.tgz`

- **底包**：`~/h5box-toolchain/w10/apps-sc3e2-deck.tgz`（177,477,306 字节，145 个文件，sha256 `c06f23d47b11a76368acf3a621ba070065b921aa2459d835aeba11599eef1fe3`）。
- **打法校验**：同法重打底包逐字节复现原 sha256；放入 3 个 PDF 文件（`0644`，文本 0 CR）连打两次 `cmp` 逐字节一致；`diff -u apps-sc3e2-deck.files.txt apps-sc3f2-pdf.files.txt` 仅多出 `pdfcraft.{wasm,desktop,svg}` 3 行；`diff -u apps-sc3f-pdf.files.txt apps-sc3f2-pdf.files.txt` 仅差 `pdfcraft.wasm` 1 行；`w10/` 原有包均未修改。
- **新包信息**：
  - 路径：`~/h5box-toolchain/w10/apps-sc3f2-pdf.tgz`（附 `.sha256`、`.files.txt`）
  - 字节：**`200,407,214`**（较底包 `+22,929,908 B` / `+12.92%`，共 **148** 个文件）
  - SHA-256：**`829ff3ad66e8247504c0c48159085124bb385e2b74ceeda4238ea73895696c82`**
  - `pdfcraft.wasm` SHA-256：`e7446db32d9ca2d2440217667bd5d507246b52c89f32d5c8ea71148ec70357bd`（59,420,103 B，GNU `gzip -9` 22,843,337 B）

### 5. 工作站全量影响面回归（`regress.sh`，`--since win/main`，`apps-sc3f2-pdf.tgz`）

在 `task/pdfcraft-3` 头 `935bee48` 上以 `--plan --json --since win/main` 生成完整受影响计划，通过 `~/h5box-toolchain/w11-regress/regress.sh`（`with-lock.mjs` 排队、16 核、`H5BOX_APPS=~/h5box-toolchain/w10/apps-sc3f2-pdf.tgz`）实跑完成，总耗时 **683 秒**。

- **结果目录**：`~/h5box-toolchain/w11-regress/results/w78-pdfcraft-3-935bee48-1206-213557`（临时上传文件已清理）

| 道（lane） | passed | failed | skipped | groups skipped | 耗时 | 结论 |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `typecheck` | 1 | 0 | 0 | 0 | 1.3 s | **ok** |
| `unit`（5 jobs） | 109 | 0 | 0 | 0 | 7.3 s | **ok** |
| `integration`（4 jobs，112 文件） | 1,626 | 0 | 3 | 1 | 482 s | **ok** |
| `e2e:chromium`（2 shards，Chromium 153.0.8010.12） | 547 | 2 | 3 | 0 | 600 s | 仅 2 项既有基线/偶发（见下） |
| `e2e:firefox`（3 shards，Firefox 155.0） | 488 | 0 | 60 | 0 | 419 s | **ok** |
| `e2e-noapps:chromium`（Chromium 153.0.8010.12） | 3 | 0 | 27 | 0 | 1.2 s | **ok** |

- **`e2e:chromium` 2 项失败核查**（均与 PdfCraft 无关，且均已记于 `docs/testing.md`）：
  1. `99-display-pywebview.mjs: pywebview desktop app end-to-end (cross-site frame mode)`（`Error: frame: window closed: timed out (last=false)`）：已知基线失败。
  2. `99-display-browser.mjs: browser app (frame): lazy load, UI navigation, tabs, URL gate, and screen capture compositing`（`H5BoxError: EOPNOTSUPP: window 1 is the browser: its content is not in pictures` at `99-display-browser.mjs:717`）：主干提交 `c31e25a7` 已记入 `docs/testing.md` 偶发清单（主干 `8d166a4` 本机 8 遍偶发 1 次）。经锁单独复跑 `99-display-browser.mjs`（`logs/rerun-browser-e2e.log`）确认 `browser app (frame)` 截屏一步 4,102 ms 通过。
- **PdfCraft 与同包办公程序双浏览器实测**：
  - Chromium（shard 1/2）：PdfCraft 全部 **7/7** 步通过（页面 8,582 ms、frame 4,373 ms、脚本表单与首选项子视口 6,846 ms、门户回复码区分 8,028 ms、选择框 18,070 ms［回退 `detached 785 ms` / `noDesktop 547 ms` / `noBus 447 ms`］、双窗口 `ctl` 页面 4,508 ms / frame 4,954 ms）。
  - Firefox（shard 2/3）：PdfCraft 全部 **7/7** 步通过（页面 9,724 ms、frame 4,221 ms、脚本表单与首选项子视口 6,088 ms、门户回复码区分 7,382 ms、选择框 19,275 ms［回退 `detached 951 ms` / `noDesktop 698 ms` / `noBus 424 ms`］、双窗口 `ctl` 页面 4,515 ms / frame 5,142 ms）。
  - 同包内的 WordCraft、GridCraft、DeckCraft 全部集成与双浏览器端到端用例全过。

### 6. 后续（另外三个办公程序接入通用门户补丁建议）

- `rfd-0.17-wali-portal.patch` 与 `craft-dialogs-wali-portal.patch` 不依赖任何 PdfCraft 特性，WordCraft（“文档”）、GridCraft（“表格”）、DeckCraft（“演示”）同样使用 `rfd 0.17.2` + `craft-dialogs 0.1.0`，且在满载下同样受 `WaylandWindowIdentifier` 无用往返及 `TOO_QUICK = 300 ms` 墙钟误判影响（包括另存为的 zbus 门户路径）。
- 建议在下次统一整合 Craft 共用补丁或单独重编三款办公程序时：
  1. 在 `wordcraft.env`、`gridcraft.env`、`deckcraft.env` 的 `CRAFT_VENDOR_PATCHES` 中接入这两份补丁（紧跟 `wordcraft-craft-dialogs.patch` 与 `rfd-0.17-no-zenity.patch` 之后，确认 `--fuzz=0`）；
  2. 重编三款 `.wasm` 并合入新程序包；
  3. 同步在 `tests/e2e/steps/99-display-{wordcraft,gridcraft,deckcraft}.mjs` 的 `OFFICE` 上启用 `dismissFallback`（处理 `office-chooser.mjs` 3 秒后 `stopAsk()` 触发的 `Response(2)` 回退框）并补齐 `Response(1)`/`Response(2)` 区分用例（可待三者都接入后把 `office-chooser.mjs` 的旧 300 ms 分支合并统一）。

### 7. 红线核对与留存产物

- **红线核查**：`git diff --name-only win/main..HEAD` 对 `src/kernel/`、`src/runtime/`、`src/shared/`、`src/wasm/`、`src/display/`、`tools/release/`、`.github/` 修改数均为 **0**；`task/pdfcraft`、`task/pdfcraft-2` 只读未动；`w76-pdfcraft-fix/` 仅只读；`w10/` 原有包均未修改。
- **工作站留存目录**（`~/h5box-toolchain/w78-pdfcraft-fix2/`，中间源码与编译目录 `src/`、`out/build/`、`out/pkcs7-proof/`、`out/upstream-icons/`、`out/wayland/`、`out/gles/`、`out/prepare/` 已清理）：
  - `out/{pdfcraft.wasm,pdfcraft.raw.wasm,pdfcraft.crates.txt,pdfcraft.crates.tree,pdfcraft.imports.txt,SHA256SUMS}`（`sha256sum -c SHA256SUMS` 全部 OK）
  - `logs/`（构建、编译期核验、改前/改后实证、RSA 2048/3072/4096 实测、双浏览器 e2e、12 轮满载压测、打包与回归日志）
  - `repo/`（干净工作树，`task/pdfcraft-3`）
