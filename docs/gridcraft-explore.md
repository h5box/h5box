# GridCraft（表格）进盒子探索

> 2026-11-27 探索报告（保留原探索正文）；移植已做完：配方 [`tools/toolchain/rust/craft/gridcraft.env`](../tools/toolchain/rust/craft/gridcraft.env)，补丁、实编与实测见 [toolchain-rust.md](toolchain-rust.md#gridcraft)。下文在移植中定案或改了的结论已标注，6.4 的 8 项结果见 6.5。

## 结论摘要

| 问题 | 结论 |
| --- | --- |
| **能不能进盒** | **能，可行性高。** 依赖树比 WordCraft 更干净（无 `fontconfig` / FreeType / Expat / `harfbuzz-subset` / `fontique` / `cap-primitives` / `craft-proof` / `craft-font-store`），与 WordCraft 共享 681 个外部 crate 名称；全部 6 条 WordCraft 的 `craft-libs` vendor 补丁（含 `wordcraft-craft-dialogs.patch`（现名 `craft-dialogs-no-zenity-probe.patch`））和基础 WALI 补丁在 GridCraft `296a4bf9` 的 vendored 源码上均已 `--fuzz=0` 实装通过，且离线 `wasm32-wali-linux-musl` `cargo check` 零错误通过。 |
| **要改多少** | **第一段已定稿**：`build-craft.sh` 做了 **3 处**小泛化（可选 `craft-i18n.rev`、可选 `CRAFT_FONTCONFIG=0`、以及支持取依赖前补丁的 `CRAFT_PREFETCH_PATCHES`，WordCraft 行为逐字节不变）；新写 **1 条取依赖前补丁 + 5 条工作区补丁**（接入 `craft-dialogs[ui]`、渲染器改 Glow + 退出钩子、停用 Landlock/seccomp 沙箱、去 `rfd`/`craft-update`/`zbus`/`xdg-open`/打印子进程、对齐盒内字体路径并去 `fc-match`、接入 `craft-dialogs` 内置文件选择框）。 |
| **两条路选哪条** | **选定路线一：原生 WALI/Wayland 桌面版 + `gridcraft-cli`。** **路线二已不可行**：应用包这一层（含 `app-packages.md`）已随文件管理改由外壳自己做而删掉。原记：路线二（官方网页版 `.h5app` 应用包）当前受制于 `app-packages.md` 第 2、3、5 步未做（agent 既截不到画面也操作不了、更读写不了盒内文件），且官方网页版不带中文字体、无 CLI、且单个 `.wasm` 已超应用包推荐的 16 MiB 单文件上限；路线一与 WordCraft 共用整套 Wayland/GLES/sc1 工具链，落地即可被 agent 桌面工具看见、操作，并带 `gridcraft-cli` 供测试与脚本核对 `.xlsx`。 |
| **主要风险与最新进展** | **都已在工作站实编确认（11-28，见 6.5）**：sc1 上两个程序都不导入 `wali.SYS_fork`、不过 Asyncify；预处理后桌面版 25.1 MB、CLI 10.1 MB（比 6.3 的估计小一半）；Glow 在两种浏览器的 WebGL 2 上画得对，首帧 0.76–0.97 s；多窗口与内置选择框在盒里可用。 |

---

## 1. 源码、许可与锁文件对比

### 1.1 仓库与版本

- **仓库**：原 `https://github.com/storytold/sheetcraft` 已在 GitHub 重定向至 `https://github.com/storytold/gridcraft`。
- **审阅提交**：`296a4bf9a64a738c255877b546548a8594264092`（2026-11-27 `main` 分支 HEAD）。
- **版本号说明**：根 `Cargo.toml` 中 `version = "0.19.1"`，但该提交领先于 GitHub 发布的 tag `v0.19.1`（`476448d7d9f3a5f8e93fcf7d98b47fd52293fe7f`，2026-11-12）共 **1,143 个提交**。两者之间发生了重要架构变化：`v0.19.1` 使用旧版 `craft-libs`（`6e03f65b`，尚未引入 `craft-ui-contract`），而 HEAD 已迁到新版 `craft-ui` / `craft-ui-contract` / `craft-ui-shell` / `craft-ui-panels` / `craft-ui-widgets`（`8fa4db64`），与盒内 WordCraft 同源。

### 1.2 许可（引自许可文件原文）

根 `Cargo.toml` 第 9 行声明 `license = "MIT OR Apache-2.0"`，仓库根目录附带 `LICENSE-MIT`、`LICENSE-APACHE`、`NOTICE` 与 `ATTRIBUTION.md`。以下摘引原文：

- `LICENSE-MIT` 原文：

```text
MIT License

Copyright (c) 2026 ArtCraft Team and the GridCraft contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

- `LICENSE-APACHE` 为标准 `Apache License, Version 2.0, January 2004`；`NOTICE` 顶部声明原文：

```text
GridCraft
Copyright (c) 2026 ArtCraft Team and the GridCraft contributors.
Licensed under the MIT License or the Apache License, Version 2.0, at your option
(LICENSE-MIT, LICENSE-APACHE).

The ArtCraft name, wordmark and logos in docs/brand/ are trademarks of the ArtCraft Team. They are
not open source and are not covered by the license above; their terms are in
docs/brand/LICENSE-brand.txt.
```

- 桌面图标 `assets/app-icon/LICENSE.txt` 原文（`assets/app-icon/hicolor/scalable/apps/ai.storyteller.gridcraft.svg` 等衍生图标均可按 MIT 或 Apache-2.0 使用，不涉及 `docs/brand/` 商标）：

```text
GridCraft app icon (gridcraft.svg and every file derived from it in this directory:
gridcraft-1024.png, gridcraft-macos-512.png, gridcraft.icns, gridcraft.ico, hicolor/).

PLACEHOLDER artwork: original work written for this project by GridCraft contributors (simple
hand-written SVG geometry). No third-party material. Licensed like the rest of GridCraft, under
either of

  * Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
  * MIT license (https://opensource.org/licenses/MIT)

at your option.
```

- **内嵌的第三方素材**（见 `NOTICE` 与 `ATTRIBUTION.md`）：
  1. `epaint_default_fonts`（经 egui 携带，与 WordCraft 相同）：`egui-icons.ttf` / `emoji-icon-font.ttf`（MIT）、`Hack-Regular.ttf`（MIT + Bitstream Vera）、`NotoEmoji-Regular.ttf`（OFL-1.1）、`Ubuntu-Light.ttf`（Ubuntu Font Licence 1.0）。
  2. `crates/core/src/region.rs` 的 CLDR 区域格式数据（`Unicode-3.0`）。
  3. `crates/pdf/src/{metrics,symbol}.rs` 的 Adobe Core 14 AFM 字宽数值与 Unicode Symbol 编码映射表（均附带保留声明即可自由使用的宽松条款）。
  4. `docs/brand/` 商标文件不参与编译，不进入产物。
- **依赖树许可核查**：用 `cargo tree -p gridcraft -e normal` 列出 Linux 桌面版全部 455 个依赖 crate 的 SPDX 许可：
  - 仅 1 个弱 copyleft crate：`option-ext v0.2.0`（`MPL-2.0`），唯一引入路径为 `dirs-sys v0.5.0`。h5box 已有的 `tools/toolchain/rust/patches/dirs-sys-0.5-no-option-ext.patch` 已实测干净命中，可在 WALI 构建中完全剔除。
  - `self_cell v1.3.0` 为 `Apache-2.0 OR GPL-2.0-only` 双许可，按 `Apache-2.0` 采用。
  - 其余全部为宽松许可（`MIT`、`Apache-2.0`、`BSD-2/3-Clause`、`ISC`、`Zlib`、`CC0-1.0`、`0BSD`、`Unlicense`、`Unicode-3.0`）。

### 1.3 `Cargo.lock` 与 WordCraft 0.18.1 对比

对照盒内 WordCraft 0.18.1（`77a530b1796b7d19cfac3242502bf294751606b9`）与 GridCraft（`296a4bf9a64a738c255877b546548a8594264092`）的 `Cargo.lock`：

| 分类 | 数量 | 说明 |
| --- | ---: | --- |
| WordCraft `Cargo.lock` 总包数 | 876 | 18 workspace + 858 external |
| GridCraft `Cargo.lock` 总包数 | 780 | 18 workspace + 762 external |
| 两边共用的外部 crate 名称 | 681 | 其中 **599** 个名称的版本/来源集合完全一致（共 670 条完全相同）；**82** 个版本或 Git 提交不同 |
| 其中 Git 来源不同的 crate | 57 | `craft-libs` 45 个、`egui` 11 个、`linesweeper` 1 个（从 `craft-libs` git 迁回 crates.io `0.5.0`） |
| 其中 crates.io 版本不同的 crate | 25 | 见下表重点项 |
| GridCraft 独有外部 crate 名称 | **16** | 见 §1.4 逐个 WALI 风险表 |
| WordCraft 独有外部 crate 名称 | 100 | 含 `fontique`、`yeslogic-fontconfig-sys`、`harfbuzz-subset-sys`、`cap-primitives`、`craft-proof`、`craft-font-store`、`craft-dialogs`、`craft-cms`、`craft-color`、`craft-docx`、`craft-wordmodel` 等，均不在 GridCraft 中（`vello_cpu`/`fearless_simd` 经 `epaint 0.37` 进入 GridCraft 桌面版，但不进入 `gridcraft-cli`） |

**Git 分叉仓库对比**：

| 仓库 | WordCraft `77a530b1` | GridCraft `296a4bf9` | 差异与补丁兼容性 |
| --- | --- | --- | --- |
| `storytold/winit` | `a517b384` | `a517b384` | **完全同提交**。`winit-0.30-no-kwin-blur.patch` 与 `patch-craft-platform.sh` 直接复用。 |
| `storytold/vectorcraft` | `6b3a6b87` | `6b3a6b87` | **完全同提交**。 |
| `storytold/winprint.rs` | 同提交 | 同提交 | 仅 Windows 生效，WALI 不编。 |
| `storytold/egui` | `f5025284` | `b9770908` | 线性领先 **+10 个提交**：ComboBox 悬停完整文本与菜单回弹、浮层方向键焦点跳过、immediate viewport 共享纹理增量队列、`Context::pending_ime_reset`、每窗口独立 AccessKit 适配器。`patch-craft-platform.sh` 去掉 `egui-winit` 的 `arboard` 特性实测通过。 |
| `storytold/craft-libs` | `b436ae99` | `8fa4db64` | 领先 **+654 个提交**（1,386 文件变动，新增 `appkit`、`font-os-windows`、`material-graph`、`wayland` 四个 crate，均未进入 GridCraft Linux 目标图）。**5 条 WordCraft vendor 补丁实测全部命中**（见下）。 |

**关键 crates.io 版本差异（82 项里的 25 个 registry 差异中与 WALI 相关的）**：

- `libc`：`0.2.191`（WC） vs **`0.2.190`**（GC）—— `libc-0.2-wali-cmsg.patch` 在 vendored `libc-0.2.190` 上实测 `--fuzz=0` 命中。
- `rustix`：两边均为 `0.38.44` + `1.1.6` —— `patch-rustix.sh --vendor` 与 `rustix-1.1-wali-syscall.patch` 实测全部命中。
- `getrandom`：两边完全一致，均为 `0.2.17`、`0.3.4`、`0.4.3`。核查 `getrandom-0.4.3/src/backends.rs`：`wasm32-wali-linux-musl`（`target_os="linux"`, `target_env="musl"`）走 `linux_android_with_fallback`（静态链接 `libc::getrandom`，失败则退回 `/dev/urandom`），WALI 原生支持。
- `zip`：`9.1.0`（WC） → **`9.8.2`**（GC）—— 新增依赖 `constant_time_eq 0.6.2` 与 `zopfli 0.8.3`；仅在 AES 加密写路径调 `getrandom::fill`，无子进程、无 C 代码。
- `skrifa` / `read-fonts` / `font-types`：GridCraft 副本更少（`skrifa 0.44/0.47`，无 `0.42/0.49`）。

**WordCraft 既有补丁干跑验证**（按 `build-craft.sh` 真实顺序对 GridCraft `296a4bf9` 执行 `cargo vendor --locked --versioned-dirs` + `patch-craft-platform.sh` + `patch-rustix.sh --vendor` 后逐条 `--dry-run --fuzz=0`）：

| 补丁 | 目标 crate | 结果 |
| --- | --- | --- |
| `patch-craft-platform.sh`（含 `winit-0.30-no-kwin-blur.patch` 与 `egui-winit` 去 `arboard`） | workspace + 选定 vendor | **通过** |
| `patch-rustix.sh --vendor` + `rustix-1.1-wali-syscall.patch` | `rustix-0.38.44` / `rustix-1.1.6` | **通过** |
| `dirs-sys-0.5-no-option-ext.patch` | `dirs-sys-0.5.0` | **通过** |
| `libc-0.2-wali-cmsg.patch` | `libc-0.2.190` | **通过** |
| `ring-wali.patch` | `ring-0.17.14` | **通过**（停用 `craft-update` 后 `ring` 甚至不再进入 WALI 依赖图） |
| `wordcraft-craft-ui-shell.patch`（现名 `craft-ui-shell-no-wgpu-x11.patch`） | `craft-ui-shell-0.1.0` | **通过（偏移 0）** |
| `wordcraft-craft-print.patch`（现名 `craft-print-no-spool.patch`） | `craft-print-0.1.0` | **通过（偏移 0）** |
| `wordcraft-craft-ui-contract.patch`（现名 `craft-ui-contract-no-fc-match.patch`） | `craft-ui-contract-0.1.0` | **通过（偏移 0）** |
| `wordcraft-craft-dialog-focus.patch`（现名 `craft-ui-contract-dialog-focus.patch`） | `craft-ui-contract-0.1.0` | **通过（偏移 +76 行，fuzz 0）** |
| `wordcraft-craft-window.patch`（现名 `craft-window-no-gsettings.patch`） | `craft-window-0.1.0` | **通过（偏移 0）** |

### 1.4 GridCraft 独有的 16 个外部 crate 逐个 WALI 风险排查

对 16 个 GridCraft 独有外部 crate 的全部非测试 `.rs` 文件扫描 `Command::new`、`thread::spawn`、`mmap`/`memmap`、`dlopen`/`libloading`、`SYS_`/`syscall`、`asm!`/`core::arch`、`getrandom`、`cc::Build`/`bindgen` 与 `unsafe`：

| Crate | 版本 | 引入链 | 平台 / 是否进 WALI | 源码扫描结果与 WALI 风险 |
| --- | --- | --- | --- | --- |
| `craft-appkit` | 0.1.0 | `craft-window`（macOS） | 仅 macOS，**不进 WALI** | 无风险 |
| `sctk-adwaita` | 0.10.1 | `apps/gridcraft` 中 `winit` 的 `wayland-csd-adwaita-notitle` 特性 | Linux CSD 标题栏，**WALI 应去掉** | 去掉 `wayland-csd-adwaita-notitle` 特性即可完全剔除（h5box 默认服务端画框，或由 GridCraft 自绘标题栏） |
| `landlock` | 0.4.7 | `gridcraft-sandbox` | Linux 专用，**WALI 必须剥离** | 直接发 `landlock_*` Linux 系统调用（WALI 无 Landlock）；将 `gridcraft-sandbox` 在 WALI 上置为 `unsupported` 后连同 `nix` 一并剥离 |
| `seccompiler` | 0.5.0 | `gridcraft-sandbox` | Linux 专用，**WALI 必须剥离** | 生成架构相关 BPF 字节码（仅支持 x86_64/aarch64，wasm32 编不过）；同上剥离 |
| `constant_time_eq` | 0.6.2 | `zip 9.8.2` | 进 WALI（desktop + CLI） | 76 处 `asm!`/`unsafe` 全部严格由 `#[cfg(target_arch = "aarch64")]`（`src/dit.rs`）和 `sse2`/`neon` 门控；wasm32 落入纯安全 Rust `generic` 模块，**无风险** |
| `zopfli` | 0.8.3 | `zip 9.8.2` | 进 WALI（desktop + CLI） | 仅 4 处 `unsafe`（`src/hash.rs` 调标准分配器 `alloc::alloc`），无系统调用/线程/SIMD，**无风险** |
| `craft-csv` | 0.1.0 | `gridcraft-xlsx` / `gridcraft-engine` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，已在 `gridcraft-web` 编译通过，**无风险** |
| `craft-gridcraft-format` | 0.1.0 | `gridcraft-engine` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |
| `craft-stream-codecs` | 0.1.0 | `gridcraft-pdf` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |
| `fancy-regex` | 0.14.0 | `ratex-parser` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |
| `regex-lite` | 0.1.9 | `ratex-parser` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |
| `ratex-font` | 0.1.14 | `gridcraft-math` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust（LaTeX 数学字库度量），**无风险** |
| `ratex-layout` | 0.1.14 | `gridcraft-math` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |
| `ratex-lexer` | 0.1.14 | `gridcraft-math` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |
| `ratex-parser` | 0.1.14 | `gridcraft-math` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |
| `ratex-types` | 0.1.14 | `gridcraft-math` | 进 WALI（desktop + CLI） | 0 处风险命中，纯 Rust，**无风险** |

注：对 GridCraft 自己工作区 18 个 crate 做了同类扫描，未发现任何文件监视（`notify`/`inotify`）、`mmap`、`dlopen` 或 C 构建脚本（`cc::Build`）。`crates/ui-egui/src/`、`crates/engine/src/`、`crates/xlsx/src/`、`crates/calc/src/`、`crates/functions/src/`、`crates/chart/src/`、`crates/pdf/src/` 全部声明 `#![forbid(unsafe_code)]`。

---

## 2. 与宿主打交道的地方与补丁拆分

### 2.1 逐项拆解

| 宿主交互 | GridCraft 现状 | 在 h5box 里的处理方式 |
| --- | --- | --- |
| **渲染与窗口系统** | `apps/gridcraft/Cargo.toml` 启用 `eframe` 的 `wgpu`、`accesskit`、`wayland`、`x11`、`clipboard`，Linux 另启用 `winit` 的 `x11` + `wayland-csd-adwaita-notitle`；`apps/gridcraft/src/main.rs` 仅在 Windows/macOS 碰 `eframe::wgpu`。 | 照 WordCraft：WALI 上 `eframe` 改为 `glow` + `wayland`（去掉 `wgpu`、`accesskit`、`x11`），去掉 `winit` 的 `x11` 与 `wayland-csd-adwaita-notitle`；`main.rs` 补 Glow 版 `on_exit(&mut self, _gl: Option<&eframe::glow::Context>)`。 |
| **文件对话框（第一段已定案）** | 与 WordCraft 不同，上游 GridCraft 没有接入 `craft-dialogs`，直接调 `rfd::FileDialog` 与 `rfd::MessageDialog`。 | **选定方案 A（接入 `craft-dialogs[ui]`）**：经 `gridcraft-craft-dialogs-dep.patch`（取依赖前补丁）从已钉住的 `craft-libs@8fa4db64` 启用 `craft-dialogs[ui]`，锁文件仅增 `craft-browse` 与 `craft-dialogs` 两个同许可 crate（0 个新增 crates.io 依赖），且 `wordcraft-craft-dialogs.patch` 以 `--fuzz=0` 直接命中（仅 `src/service.rs` 偏移 +113）；`gridcraft-file-chooser.patch` 将打开、另存为、导出、保存副本与插入图片全部接入 `FileService`/`FilePanels`（WALI 始终启用，原生经 `GRIDCRAFT_FILE_DIALOG=builtin` 选用）。 |
| **剪贴板** | `apps/gridcraft/src/main.rs` 直接用 `arboard 3.7.0`（Linux 启用 `image-data` + `wayland-data-control`，依赖 `wl-clipboard-rs 0.9.4` + 纯 Rust `x11rb`）读写 HTML、纯文本与 PNG 图片。`WAYLAND_DISPLAY` 存在时优先走 Wayland data-control，不碰 X11。 | **可直接复用，零剪贴板补丁！** h5box 合成器已实现 `ext_data_control_manager_v1`（`docs/display.md`），且已在无头 `sway` 下实测 `arboard` 经 Wayland data-control 双向读写中文纯文本与 HTML。文本框内纯文本也走 `egui-winit` 的 `smithay-clipboard`。 |
| **打印** | `apps/gridcraft/src/print.rs` 在后台线程调 `craft_print::printers()` / `submit()`（经 `lpstat`/`lpoptions`/`lp` 子进程）；UI 层 `crates/ui-egui/src/printing.rs` 复用 `craft-print::ui`。 | `main.rs` 在 WALI 上将 `printers: None, print_native: None`（去掉 `apps/gridcraft` 对 `craft-print` 的直接调用），同时对 vendor 中的 `craft-print-0.1.0` 复用 `wordcraft-craft-print.patch`，避免 `lpstat`/`lp` 子进程。PDF 导出（`file.exportPdf`）仍完全可用。 |
| **字体（比 WordCraft 简单很多）** | **100% 纯 Rust**：`crates/ui-egui/src/fonts.rs` 在后台线程 `font-scan` 用 `std::fs::read_dir` + `skrifa` 递归扫描 `/usr/share/fonts`（自动发现盒内 `/usr/share/fonts/office/` 和 `/usr/share/fonts/noto-sans-sc/` 中的已装字体供单元格按名选用）；UI 与回退字体由 `theme/font_setup.rs`、`theme/font_fallback.rs` 按硬编码 Linux 路径表加载；仅 `font_fallback.rs:81` 为阿拉伯语调用一次 `Command::new("fc-match")`。**完全不依赖 `fontique` / `fontconfig` / FreeType / Expat / `harfbuzz-subset`。** `CRAFT_FONTS_DIR` 在未设 `CRAFT_FONTS_REQUIRED` 时可选。 | 两处小改动：① 在 `font_fallback.rs` 停用 WALI 上的 `fontconfig_arabic()`（去掉 `fc-match` 子进程），并在 `cjk_han_simplified()` 开头加入 h5box 简中字体层路径 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`；② 在 `font_setup.rs` 的 Linux 候选目录加入 `/usr/share/fonts/office`（`carlito/`、`caladea/`、`liberation-*/`）命中盒内 `fonts-office` 层。**零内嵌中文字体字节、零 C 字体库。** |
| **翻译（含简体中文）** | 19 种语言直接编在 `crates/ui-egui/src/i18n/` 中（含简体中文 `zh.rs`，645 条译文），启动时读 `sys-locale`（POSIX `LC_ALL`/`LANG`），支持菜单与命令 `app.language.set {"language":"zh"}` 切换。**没有外部 `craft-i18n.rev` 仓库。** | 直接可用（`LANG=zh_CN.UTF-8` 即自动切简中）。**第一段实测发现**：设置 `GRIDCRAFT_NO_PREFS=1` 会让 `load_prefs()` 提前返回、跳过 `Language::system()` 导致界面退回英文，因此盒内与测试启动中文界面时不设 `GRIDCRAFT_NO_PREFS`。`build-craft.sh` 已将 `craft-i18n.rev` 改为可选。 |
| **桌面服务与后台线程** | ① `main.rs:250` `open_with_system` 调 `Command::new("xdg-open")`；② `crates/ui-egui/src/desktop_theme.rs` 用 `zbus 5.19.0` 起常驻线程 `gridcraft-desktop-theme` 每 4 秒轮询 D-Bus 浅/深色；③ `craft-update` 起后台线程做 HTTPS 更新检查与自更新（拉入 `ureq`/`rustls`/`ring`）；④ `craft-window` 调 `gsettings` 查按钮布局；⑤ `craft-ui-contract` 调 `fc-match`；⑥ `crates/sandbox` 用 Landlock + seccomp + `Command::new` 做 Python 单元格沙箱；⑦ `backstage.rs:499` 短线程 `gridcraft-recent-files` 查最近文件是否存在；⑧ `control_server.rs` 仅在传 `--control <port>` 时起线程监听 `127.0.0.1`。 | ① `open_url: None`；② WALI 上停用 `desktop_theme` 并从 `ui-egui/Cargo.toml` 去掉 `zbus`；③ WALI 上停用 `craft-update`（同时把 `ureq`/`rustls`/`ring` 整条依赖链剥出 WALI 产物）；④⑤ 直接复用 `wordcraft-craft-window.patch` 与 `wordcraft-craft-ui-contract.patch`；⑥ WALI 上将 `crates/sandbox` 切为 `unsupported`（连同 `landlock`/`seccompiler`/`libc`/`nix` 剥离）；⑦⑧ 纯标准库文件系统/回环 TCP，WALI 原生支持。 |
| **自动保存与空闲重绘** | AutoSave 默认关闭（`ui.autosave = false`），开启后在工作簿有 `.xlsx` 路径且非编辑态时距上次 2 秒空闲保存（`request_repaint_after(2s)` 仅在开启且脏时触发）。**静止时无闪烁光标重绘循环**（不像 WordCraft 需要 `wordcraft-idle.patch`）：全仓 `request_repaint_after` 仅在剪贴板蚁行线选区（60 ms）、2.5 s 提示条（200 ms）、按住表单微调按钮（30 ms）或截图捕获（16 ms）期间触发。 | 不需要 `wordcraft-idle.patch` 类补丁（空闲 CPU 已在 §4 原生实测复核，并需在工作站盒内复验）。配置写 `$XDG_CONFIG_HOME/gridcraft/{ui.json,prefs.json}`。 |
| **多窗口与标题栏装饰** | `DocWindows`（`viewports.rs`）支持多工作簿独立窗口（首个在 `ViewportId::ROOT`，额外窗口经 `ctx.show_viewport_immediate` 开子原生窗口）。Linux 默认 `with_decorations(false)` 由 GridCraft 自绘标题栏与最小化/最大化/关闭按钮；设 `GRIDCRAFT_SYSTEM_TITLEBAR=1` 可退回系统标题栏。 | 单工作簿只走 ROOT 窗口，h5box 服务端画框：起初把 `GRIDCRAFT_SYSTEM_TITLEBAR=1` 写在 `gridcraft.desktop` 里（原生 `sway` 实测确认设置后不再出现双组窗口控制按钮），从命令行起的漏掉了；12-06 起改由 `gridcraft-box-frame.patch` 在 WALI 上一律用系统标题栏。多工作簿 immediate viewport 在 h5box Wayland/EGL 下的表现列为工作站必验项。 |

### 2.2 消除 `wali.SYS_fork`（sc1 免 Asyncify）的全量排查

在 `h5box-toolchain-rust:sc1` 上，只要最终 Wasm 不导入 `wali.SYS_fork`，`prepare-wasm` 就**只插信号检查、不过 Asyncify**（参考 WordCraft：`wordcraft.wasm` 从 94.88 MB 降到 58.73 MB，预处理从 12 分钟降到 18.6 秒）。第一段在补丁后的工作区 + 全部 384 个 WALI 目标 vendor crate 中全量扫描 `Command::new` / `fork` / `posix_spawn`：

| # | 位置 | 用途 | 消除方式 |
| --- | --- | --- | --- |
| 1 | `crates/sandbox/src/{lib,linux,probe}.rs` | Landlock/seccomp 子进程与自检 | `gridcraft-sandbox-wali.patch`（WALI 走 `unsupported`） |
| 2 | `apps/gridcraft/src/main.rs` | `xdg-open` 打开外部链接 | `gridcraft-desktop-services.patch`（`open_url: None`） |
| 3 | `apps/gridcraft/src/print.rs` + `craft-print` | `lpstat`/`lpoptions`/`lp` 打印 | `gridcraft-desktop-services.patch` + `wordcraft-craft-print.patch` |
| 4 | `crates/ui-egui/src/theme/font_fallback.rs:81` | `fc-match :lang=ar` | `gridcraft-fonts-h5box.patch`（WALI 跳过） |
| 5 | `craft-update` | 自更新拉起辅助进程 | `gridcraft-desktop-services.patch`（WALI 停用 `craft-update`） |
| 6 | `craft-ui-contract` | `fc-match` CJK 字体探测 | 复用 `wordcraft-craft-ui-contract.patch` |
| 7 | `craft-window` | `gsettings` 窗口按钮布局 | 复用 `wordcraft-craft-window.patch` |
| 8 | `craft-dialogs/src/probe.rs:123` | `ldconfig` 探测 GTK | 复用 `wordcraft-craft-dialogs.patch` |

注：`apps/gridcraft/src/graphics.rs:209` 仅在 Windows/macOS/test 编译；`craft-platform`（`open.rs`/`process.rs`/`default_app.rs`）与 `zbus`（经 `craft-ui-contract` 间接启用 `craft-platform/appearance`）中的未调用库函数不被 GridCraft 触发（`framework.rs` 传 `InstallSpec::new` → `SystemReader::unwatched()`），预期经 fat LTO + `--gc-sections` 裁除，仍列为第二段工作站实编后检查 Wasm import 表的必核项。以上全部关掉后，**`gridcraft.wasm` 与 `gridcraft-cli.wasm` 在 WALI 上无任何可达子进程调用点**。

---

## 3. 功能、格式与 CLI

### 3.1 文件格式支持

全部读写均在纯 Rust 中对字节切片完成（`#![forbid(unsafe_code)]`，无外部 C 解析库）：

| 格式 | 读 | 写 | 使用的 crate | 关键能力与边界 |
| --- | :---: | :---: | --- | --- |
| `.xlsx` / `.xlsm` / `.xltx` / `.xltm` | ✓ | ✓ | `gridcraft-xlsx` + `craft-{xlsx,opc,drawingml,xml,math}` + `quick-xml` + `zip 9.8.2` | Transitional & Strict OOXML 读、Transitional 写；公式（含动态数组 `cm` 元数据）、样式/主题、合并、条件格式（含 `x14`）、数据验证、表格、批注/线程评论、图表（未编辑图表原样透传）、迷你图、透视表、表单控件、Office Math、VBA 工程原样保留于 `.xlsm`/`.xltm`（不执行）、自定义 XML/外部链接/图表工作表透传；解压单部上限 512 MB / 整包 1 GB |
| 加密工作簿（Agile / Standard） | ✓ | — | `craft-offcrypto` + `aes` + `sha2` | 支持带密码打开，保存时写入不加密 `.xlsx` 并提示 |
| `.xls` / `.xlt`（Excel 97–2003 BIFF8） | ✓ | — | `craft-cfb` + `craft-xls` | 读工作表、共享字符串、公式、数字格式、样式、合并、列宽行高、名称、打印区域、数据验证 |
| `.xlsb`（Excel 二进制） | ✓（仅值） | — | `gridcraft-xlsx`（`xlsb.rs`） | 导入值、合并与缓存公式结果，不含公式与样式 |
| `.ods`（OpenDocument 表格） | ✓（仅值） | — | `craft-ods` + `craft-odf` | 导入工作表数据与缓存值，不含公式与样式 |
| `.csv` / `.tsv` / `.tab` / `.txt` | ✓ | ✓ | `craft-csv` | 支持 `sep=` 首行、保留原分隔符、自动日期/编码探测（UTF-8 / Windows-1252 / Windows-1256）、`csvAsText` 保留原文本 |
| `.slk`（SYLK） | ✓ | — | `gridcraft-engine`（`io/sylk.rs`） | 仅导入 |
| `.json` | ✓ | ✓ | `craft-gridcraft-format` + `serde_json` | GridCraft 调试/结构化 JSON 格式 |
| `.html` / `.htm` | ✓（表格导入） | ✓ | `gridcraft-engine` | 导出含样式、RTL、内嵌 SVG 图表与图片；导入网页首个 `<table>` |
| `.pdf`（PDF 1.7） | — | ✓ | `gridcraft-pdf` + `craft-pdf` + `craft-stream-codecs` + `harfrust` + `unicode-bidi` | 14 标准字体 + 非嵌入 Adobe-GB1 CID 字体支持 CJK（`UniGB-UTF16-H`）+ `harfrust` Type3 阿拉伯语塑形 + 矢量图表/边框 + RGBA 图片 |

### 3.2 公式引擎、图表与电子表格特性

- **公式与计算引擎**（`gridcraft-formula` / `gridcraft-calc` / `gridcraft-functions`）：按上游实测清单（`docs/function-parity.md`），按名覆盖 Excel 523 个函数中的 **514 个（98.3%）**，其中 **505 个实际可用（96.6%）**（仅 7 个 `CUBE*`、`WEBSERVICE`、`FILTERXML` 为设计桩）。支持依赖图增量重算、循环引用检测、动态数组溢出、`LET` / `LAMBDA` / `MAP` / `REDUCE` / `SCAN` / `BYROW` / `BYCOL` / `MAKEARRAY`、`XLOOKUP` / `FILTER` / `SORT` / `UNIQUE` / `GROUPBY` / `PIVOTBY`、`TRIMRANGE`、结构化表格引用。
- **图表与公式排版**（`gridcraft-chart` + `gridcraft-math` + `ratex-*`）：支持 **28 种图表类型**（簇状/堆积/百分比堆积柱形图与条形图、5 种折线图、饼图/圆环图、3 种面积图、2 种散点图、气泡图、雷达图、直方图、瀑布图、漏斗图、树状图、旭日图、箱线图、股价图、组合图含次坐标轴）、单元格迷你图、趋势线、多级分类轴、内置 RGBA 光栅化器与 egui 矢量绘制；数学公式支持 LaTeX 排版（`ratex-*`）与 Office Math 读写。
- **其他高级特性**：数据透视表、条件格式、数据验证、自动筛选与排序、分组大纲、冻结窗格、单变量求解（Goal Seek）、规划求解（Solver）、数据分析工具库、表单控件、宏步骤编辑器（内置步骤宏，不跑 VBA）。

### 3.3 CLI（`gridcraft-cli`）

`gridcraft-cli` 完全无头、无 GPU/GUI 依赖（未打补丁前 WALI 目标依赖仅 159 个 crate），提供 11 个子命令：

- `info <file> [--json]`：输出工作表、已用区域、单元格数、表格、图表、名称摘要。
- `cat <file> [--range R] [--sheet S] [--formulas] [--csv]`：读取展示值或公式，**极适合 Node 集成测试核对桌面版保存的 `.xlsx`**（等价于 WordCraft 的 `wordcraft-cli text`）。
- `convert <in> <out> [--sheet NAME]`：按扩展名转换（`.xlsx`/`.csv`/`.tsv`/`.json`/`.html`）。
- `eval <formula> [--in FILE] [--sheet S] [--cell A1] [--json]`：直接求值公式。
- `run [--in FILE | --sample sales|budget|grades] [--cmd ...] [--script ...] [--out FILE] [--print ...]`：脚本化执行任意引擎命令并导出，可直接作为测试造数工具与 agent 批处理命令。
- `check <file-or-dir>... [--json]`：缓存值重算比对（calc oracle）+ XLSX 往返保真校验。
- `commands` / `functions`：JSON 列出全部命令与工作表函数文档。
- `send <port> <method> [json]` / `mcp [--connect PORT]`：通过带令牌认证的本地控制通道（`--control <port>`）驱动运行中的桌面实例或起 stdio MCP 服务。
- `version`：打印版本。

---

## 4. Linux 原生版实测

测试环境：Linux 6.18.57 x86_64（2 vCPU、7.8 GiB 内存）、`rustc 1.100.0`、按上游锁文件（`--locked`）与默认 `[profile.release]`（`opt-level=3`、`lto="thin"`、`codegen-units=16`）在盒外直接编译 `gridcraft` 与 `gridcraft-cli`；桌面版在 `Xvfb`（`1440x900x24`，`LIBGL_ALWAYS_SOFTWARE=1`、`WGPU_BACKEND=gl`，Mesa 25.2.8 `llvmpipe` OpenGL 4.5）下带 `--control` 运行。

### 4.1 原生二进体积（未 strip，Linux x86-64 ELF）

| 产物 | 文件字节 | ELF `text` | ELF `data` | 说明 |
| --- | ---: | ---: | ---: | --- |
| `gridcraft`（桌面） | 91,337,408 B（91.34 MB） | 67.06 MB | 1.71 MB | 上游默认特性含 `wgpu`/`naga`/`accesskit`/`zbus`/`rfd`/`ureq`/`rustls`/`ring` |
| `gridcraft-cli` | 29,104,760 B（29.10 MB） | 22.57 MB | 0.65 MB | 无 GUI/GPU 依赖 |

### 4.2 `gridcraft-cli` 功能与性能基线

- **函数与命令清点**：`gridcraft-cli functions --json` 返回 **516 个**函数（514 个 Excel 名称 + 兼容函数 `USDOLLAR`、`ECMA.CEILING`）；`gridcraft-cli commands --json` 返回 **391 条**引擎命令。
- **示例生成与多格式转换**：
  - `run --sample sales --out sales.xlsx`：生成 67 单元格、1 个表格、2 个图表（簇状柱形图 + 饼图）、22 个公式单元格的 11,162 B `.xlsx`，耗时 **47.8 ms**，峰值 RSS **15.53 MiB**（15,904 KiB）。
  - `convert` 与导出：`sales.csv`（740 B）、`sales.html`（14,233 B，含内嵌 SVG 图表）、`file.exportPdf` 生成有效 `%PDF-1.7`（23,759 B）。
- **公式求值与往返保真**：
  - `eval '=SUM(10,20,30)+XLOOKUP("b",{"a","b","c"},{1,2,3})'` → `62`；`eval '=LET(x,5,f,LAMBDA(n,n*n),f(x)+1)'` → `26`；`eval '=SUM(SORT(UNIQUE({3;1;2;1;3})))'` → `6`。
  - `check sales.xlsx --json`：**22/22 公式单元格全部匹配**（`SUM`/`SUBTOTAL`/`AVERAGE`/`INDEX`/`MATCH`/`MAX`），14 项往返类别（`package`/`sheets`/`values`/`formulas`/`numFmts`/`merges`/`names`/`tables`/`condFormats`/`validations`/`charts`/`comments`/`hyperlinks`/`pivots`）全部 **0 差异**。
  - 中文读写往返：`run` 写入 `A1="中文销售汇总"`、`B1=120`、`B2=80`、`A3="总计"`、`B3="=SUM(B1:B2)*1.1"` 保存为 `zh.xlsx`（4,131 B），`cat` 与 `cat --formulas` 精确读回 `中文销售汇总`、`220` 与 `=SUM(B1:B2)*1.1`。
- **CLI 命令耗时（连续 5 轮，ms）**：

| 命令 | 最小 | 中位 | 最大 |
| --- | ---: | ---: | ---: |
| `gridcraft-cli version` | 3.8 | 5.1 | 8.1 |
| `gridcraft-cli eval '=1+1'` | 4.6 | 12.0 | 12.1 |
| `gridcraft-cli cat sales.xlsx --range A1:I12` | 19.7 | 19.9 | 20.7 |
| `gridcraft-cli check sales.xlsx --json` | 13.8 | 24.4 | 30.0 |

### 4.3 桌面版启动、内存、空闲 CPU 与读写验证

以 `GRIDCRAFT_NO_PREFS=1` 启动 `gridcraft --control <port> --sample sales`，经控制协议完成启动测时、静止采样、切简体中文、编辑公式、保存 `.xlsx`、打开 `zh.xlsx` 并正常退出：

| 指标 | 首轮（冷启动） | 后续 3 轮（热缓存范围） |
| --- | --- | --- |
| 启动至控制通道就绪（`ui.inspect`） | 558.2 ms（连接 510.1 ms） | **270.9–295.1 ms** |
| 启动至首张 `ui.screenshot` PNG 落盘（软件光栅 llvmpipe） | 1,647.5 ms | **993.8–1,092.3 ms** |
| 静止 `VmRSS` / 峰值 `VmHWM` | 180.1 MiB / 189.9 MiB（编辑保存重开后 192.6 MiB） | **166.9–167.4 MiB** / **181.1–181.7 MiB** |
| 进程线程数 | 12（含 llvmpipe 渲染、desktop-theme、control 等线程） | 12 |
| 静止 4.00 s CPU 占用（`/proc/<pid>/stat`） | **10.0 ms（0.25%）** — 实证无空闲重绘循环 | — |
| `app.quit` 退出码 | **0** | **0** |

**交互与打开/保存核对**：
1. 英文 `sales` 示例正常渲染（表格、条件格式数据条与图标集、单元格迷你图、柱形图、饼图）。
2. 发送 `app.language.set {"language":"zh"}` 切换简体中文界面：自动从系统加载 `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc`，标题栏、功能区选项卡（`文件`/`开始`/`插入`/`绘图`/`页面布局`/`公式`/`数据`/`审阅`/`视图`/`自动化`）、按钮标签与状态栏（`就绪`）全部清晰显示，无方框。
3. 通过 `cell.set` 写入 `B19="中文汇总校验"`、`C19="=SUM(C5:F5)"`（实时求值 `217420`），调用 `app.save` 保存为 `desktop-saved.xlsx`（11,214 B）；随后独立用 `gridcraft-cli cat --range B19:C19`（含 `--formulas`）与 `gridcraft-cli check --json` 核对，读取结果与 `23/23` 公式校验及 14 类往返全部 0 差异通过。
4. 在同一运行实例中调用 `app.open` 打开 CLI 生成的 `zh.xlsx`，`cell.get` 准确返回 `A1="中文销售汇总"`、`B3="220"`、公式 `=SUM(B1:B2)*1.1`。

![Linux 原生版简体中文界面、图表与编辑保存截图](gridcraft-native-zh.png)

---

## 5. 两条路对比与建议

将 GridCraft 引入 h5box 有两条路线（路线二已不可行：应用包这一层已删，下面是当时的比较，所引的 `app-packages.md` 已不在）：

- **路线一（原生 WALI/Wayland 版 + CLI）**：照 WordCraft 用 `h5box-toolchain-rust:sc1` 编出 `gridcraft.wasm`（eframe Glow + Wayland）与 `gridcraft-cli.wasm`，经现有 Wayland 合成器 + GPU Worker + `.desktop` 进盒。
- **路线二（官方网页版做成 `.h5app` 应用包）**：将上游 `gridcraft-web`（`wasm32-unknown-unknown`，单线程 WebGPU/WebGL2）打成应用包，按 `docs/app-packages.md` 在网页窗口里开。

| 对比维度 | 路线一：原生 WALI/Wayland 版 + CLI | 路线二：官方网页版应用包（`.h5app`） |
| --- | --- | --- |
| **当前在 h5box 的可用度** | **立即完整可用**（Wayland 合成器、GLES GPU Worker、剪贴板 `ext_data_control_v1`、输入法、拖入、桌面工具截图与输入均已就绪并经 WordCraft 实证） | **当前不可闭环**：`docs/app-packages.md` 仅完成第 1 步（登记与打开）；**第 2 步（网页窗口截图）、第 3 步（合成输入与仲裁）、第 4 步（安装）、第 5 步（`window.h5box.files`）均未做** |
| **agent 可见与可操作** | 桌面工具 `desktop_look` 直接截 GPU 合成帧，`desktop_input` 经 Wayland 注入真实指针/键盘/快捷键/中文输入；另支持 `--control` 与 CLI | 即使日后补齐第 2–3 步，仍有两道硬伤：① 第 2 步方案用 SnapDOM 重画 DOM，而 `gridcraft-web` 全画面画在 WebGPU/WebGL2 `<canvas>` 上（无 `preserveDrawingBuffer` 时 DOM 重画拿不到像素，除非另做适配去调 `window.gridcraft.screenshot()`）；② 第 3 步合成输入无法触发浏览器剪贴板写入与拖放（`app-packages.md` §实测 2） |
| **盒内文件读写** | 直接经 VFS 读写盒内任意路径（命令行打开、`Ctrl+S` 保存、拖入、内置选择框、自动保存、挂卷与快照均透明） | 无第 5 步时**完全碰不到盒内文件**（打开/保存只走浏览器本机弹窗与下载）；有了第 5 步后仍需在 `.h5app` 里另写桥接外壳页（用 `data-host="page"` 接 `gridcraft:open`/`gridcraft:save` 到 `window.h5box.files`）并自建盒内文件选择界面 |
| **CLI 与自动化核对** | 附带 `gridcraft-cli.wasm`（Node 集成测试、shell 转换/求值/核对保存的 `.xlsx`、agent 命令行批处理） | **无 CLI**；若测试或 agent 要用 CLI，仍得走 WALI 单独编 `gridcraft-cli.wasm` |
| **简体中文界面与字体** | 复用盒内现有 `fonts-noto-sans-sc` 与 `fonts-office` 字体层，开箱即显示简体中文界面与中英文单元格，**0 字节内嵌中文字体** | 官方 `gridcraft-web-0.19.1` 不读系统字体，`web.rs` 主动跳过 CJK 浏览器语言自动切换，且 `WEB_ALLOWED` 排除简中字体——**官包直接用会缺中文（豆腐块）**，要中文仍需自己重编并内嵌数 MB 字体 |
| **体积（实测 vs 预估）** | 预估 sc1 免 Asyncify：`gridcraft.wasm` 约 **42–50 MB**（gzip **16–20 MB**），`gridcraft-cli.wasm` 约 **18–25 MB**（gzip **7–10 MB**） | 官方 `gridcraft-web-0.19.1.zip`：单 `.wasm` **26.30 MB**（gzip **9.60 MB**，zip 9.68 MB）；但那是迁移 `craft-ui-contract` 之前的旧架构！若按 HEAD 重编 `gridcraft-web`（参照 WordCraft 同提交迁 `craft-ui-contract` 后的实测），`z/fat/1` + `wasm-opt -Oz` 预计跳到 **35–48 MB**（gzip **14–19 MB**），与路线一差距大幅缩小；且 **26.30 MB 已超过 `app-packages.md` 推荐的 16 MiB 单文件上限** |
| **运行内存与首屏** | WALI 进程经共享内存 + GPU Worker，参考 WordCraft 约 60–75 MiB 线性内存，首帧约 1.6–2.0 s（sc1） | 浏览器直接跑原生 WebGL2/WebGPU，免一层 GLES 命令环，流畅度略占优；但状态存于同源 `localStorage`（不随盒的卷与快照走） |
| **移植与维护工作量** | 需维护 5 条工作区补丁（含内置文件选择框）+ `build-craft.sh` 2 处小泛化，约 **2–4 人日**；后续升级随 `wordcraft.env` 同一套机制维护 | 零 Rust 移植，但**前置依赖 h5box 完成应用包第 2、3、5 步**（本身工程量远超 2–4 人日）+ 写宿主文件桥接页 + 若要中文与新版仍得自编 Web Wasm |
| **安全边界** | 走纯 Wasm/WALI 沙箱，完全受盒内 VFS、网络策略、资源上限、审计与快照约束 | 同源网页窗口受 Portal CSP 管而非盒网络后端，同源下缓存/SW 共享风险见 `docs/app-packages.md` §安全 |

**明确建议**：**选路线一（原生 WALI/Wayland 桌面版 + `gridcraft-cli`）。**
理由很直接：h5box 的核心价值是把桌面软件作为盒内一等程序交给用户和外部 agent 共同操作、直接读写盒内文件并受沙箱/快照/审计统一约束；路线一复用 WordCraft 已打通的整套 `sc1` + Wayland + GLES 基础设施，2–4 人日就能交出“能看、能点、能写中文、能读写盒内文件、有 CLI 核对”的完整闭环，而且 GridCraft 的依赖树比 WordCraft 更轻（无 C 字体栈、无 `craft-i18n` 外部仓库、无 `ring`/TLS）。路线二目前卡在应用包第 2/3/5 步及 canvas 截图、无中文字体、无 CLI 和 16 MiB 单文件上限，综合代价反倒更高。

---

## 6. 移植方案、体积预估与待工作站验证项

### 6.1 配方定稿与 `build-craft.sh` 调整（第一段已完成）

定稿配方已放在 [`tools/toolchain/rust/craft/gridcraft.env`](../tools/toolchain/rust/craft/gridcraft.env)（原 `.draft` 已删除）。钉住：
- `CRAFT_REPO=https://github.com/storytold/gridcraft.git`
- `CRAFT_REV=296a4bf9a64a738c255877b546548a8594264092`（第一段复查上游远端：最新 tag 仍为 `v0.19.1` `476448d7`，保持原钉不变）
- `CRAFT_PACKAGES=(gridcraft gridcraft-cli)`、`CRAFT_BINS=(gridcraft gridcraft-cli)`
- `CRAFT_DESKTOP_ICON=assets/app-icon/hicolor/scalable/apps/ai.storyteller.gridcraft.svg`
- 体积配置：`CARGO_PROFILE_RELEASE_OPT_LEVEL=z`、`LTO=fat`、`CODEGEN_UNITS=1`（上游为 `3/thin/16`）

`tools/toolchain/rust/build-craft.sh` 已完成 **3 处小泛化**（+29/−10 行，经 mock 对照验证 `wordcraft.env` 展开的 55 条命令与 `prepare.log` 逐字节一致）：
1. **取依赖前补丁 `CRAFT_PREFETCH_PATCHES`**：在 `cargo fetch --locked` / `cargo vendor` 之前应用，供 GridCraft 在锁文件里从已钉住的 `craft-libs@8fa4db64` 引入 `craft-dialogs[ui]`。
2. **可选外部 `craft-i18n.rev`**：仅在 `[[ -f craft-i18n.rev ]]` 时拉取 `storytold/craft-i18n` 并设置 `CRAFT_I18N_DIR` / `CRAFT_I18N_REQUIRED=1`；否则跳过并 `unset CRAFT_I18N_DIR CRAFT_I18N_REQUIRED`，来源清单也不再输出该行。
3. **可选 fontconfig/FreeType/Expat 静态库**：增加 `CRAFT_FONTCONFIG=${CRAFT_FONTCONFIG:-1}`（默认 1 兼容 WordCraft）；为 0 时跳过 `build-font-libs.sh`，`static_dl` 只导出 `egl wayland_client wayland_egl xkbcommon`，链接只给 `-lEGL -lGLESv2 -lwayland-client -lwayland-egl -lxkbcommon`，并按 `libEGL.a` 存在与否及是否残留 `libfontconfig.a` 判定静态前缀重建。

### 6.2 补丁清单与第一段验证（复用 + 新写）

**直接复用的已有补丁 / 脚本**（已按 `build-craft.sh` 真实顺序以 `--fuzz=0` 全量落盘通过）：
- `patch-craft-platform.sh`（含 `winit-0.30-no-kwin-blur.patch` 与 `egui-winit` 去 `arboard`）
- `patch-rustix.sh --vendor` + `rustix-1.1-wali-syscall.patch`
- `dirs-sys-0.5-no-option-ext.patch`（剔除 `option-ext` MPL-2.0）
- `libc-0.2-wali-cmsg.patch`（命中 `libc-0.2.190`）
- `wordcraft-craft-dialogs.patch`（`src/service.rs` 偏移 +113）、`wordcraft-craft-ui-shell.patch`、`wordcraft-craft-print.patch`、`wordcraft-craft-ui-contract.patch`、`wordcraft-craft-dialog-focus.patch`（`src/runtime/overlay.rs` 偏移 +76）、`wordcraft-craft-window.patch`

**第一段定稿的 6 条 GridCraft 补丁**（共 2,101 行，均 0 偏移 `--fuzz=0` 落盘）：

| 补丁名 | 改动文件 | 改动内容 | 实际行数 |
| --- | --- | --- | ---: |
| `gridcraft-craft-dialogs-dep.patch`（取依赖前） | `Cargo.toml`、`apps/gridcraft/Cargo.toml`、`Cargo.lock` | 从已钉住的 `craft-libs@8fa4db64` 接入 `craft-dialogs[ui]`，仅增 `craft-browse` 与 `craft-dialogs`（均 `MIT OR Apache-2.0`，0 个新增 crates.io 依赖） | 91 行 |
| `gridcraft-renderer.patch` | `apps/gridcraft/Cargo.toml`、`apps/gridcraft/src/main.rs` | WALI 上 `eframe` 改为 `glow` + `wayland`（去 `wgpu`/`accesskit`/`x11`），去 `winit` 的 `x11` 与 `wayland-csd-adwaita-notitle`；`main.rs` 增加 Glow `on_exit` | 117 行 |
| `gridcraft-sandbox-wali.patch` | `crates/sandbox/{Cargo.toml,src/{lib,probe}.rs}`、`apps/gridcraft-cli/src/sandbox_check.rs` | WALI 上去掉 `landlock`/`seccompiler`/`libc`/`nix` 依赖，走 `unsupported` 分支并停用 `launch`/`probe`/`sandbox-check` 子进程 | 394 行 |
| `gridcraft-desktop-services.patch` | `apps/gridcraft/{Cargo.toml,src/main.rs}`、`crates/ui-egui/{Cargo.toml,src/{lib,app,app/prefs,desktop_theme,ribbon/automate}.rs}` | WALI 上剥离 `craft-print`（app）、`craft-update`、`rfd`、`zbus`（连带去掉 `ureq`/`rustls`/`ring`）；关闭 `xdg-open`、打印子进程、`MessageDialog`、自更新与 4 s D-Bus 线程；保留 `arboard` 剪贴板 | 418 行 |
| `gridcraft-fonts-h5box.patch` | `crates/ui-egui/src/theme/{mod,font_fallback,font_setup,tests}.rs` | WALI 上禁用 `fontconfig_arabic()`（去 `fc-match`）；`cjk_han_simplified()` 加入 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`；`candidates()` 加入 `/usr/share/fonts/office`（`carlito/`、`caladea/`、`liberation-*/`） | 213 行 |
| `gridcraft-file-chooser.patch` | `apps/gridcraft/src/main.rs`、`crates/ui-egui/src/{app/file_chooser.rs,app.rs,app/commands.rs,app/keys.rs,app/print.rs,backstage.rs,dialogs/show.rs,formula_bar.rs,framework.rs,grid/{keyboard,menus}.rs,lib.rs,quick_analysis.rs}` | 接入 `craft-dialogs` 的 `FileService`/`FilePanels` 承接打开、另存为、导出（CSV/HTML/PDF）、保存副本与插入图片（WALI 始终启用，原生由 `GRIDCRAFT_FILE_DIALOG=builtin` 选用），补模态框快捷键与焦点守卫及 `ScriptedFiles` 单元测试 | 868 行 |

第一段不靠工具链的验证（离线 `wasm32-wali-linux-musl` `cargo check` 零错误、无头 `sway` + 软件渲染下简体中文启动 + 经内置选择框打开/另存/导出 CSV 与 PDF + Wayland data-control 双向剪贴板 + `=SUM(B1:B3)` 公式编辑 + `gridcraft-cli` 核对）已全部通过：

![无头 sway 原生版简体中文另存为与 craft-dialogs 内置选择框](gridcraft-native-chooser-zh.png)

![无头 sway 经内置选择框打开、剪贴板粘贴、公式编辑并另存后的工作簿](gridcraft-native-sway-zh.png)

### 6.3 预计 Wasm 体积（参照 WordCraft 分段）

以盒内 WordCraft 在 `h5box-toolchain-rust:sc1`（`z/fat/1`、免 Asyncify、只插信号检查，见 `docs/toolchain-rust.md` 与 `docs/wordcraft-size.md`）的实测为基线做分项扣减与增补（所有估算均标注为预估，待工作站实编校准）：

| 分段项 | WordCraft 实测（sc1 交付） | GridCraft 相对差额估计 | 依据 |
| --- | ---: | ---: | --- |
| **桌面 `data` 段** | **14.50 MB** | **约 −7.5 至 −9.0 MB**（预计 **5.5–7.0 MB**） | 减去 WordCraft 自带的 13 个完整字体（−4.31 MB）、内嵌简中子集（−0.64 MB）、ICC 色彩配置（−1.27 MB）、fontconfig/FreeType/Expat 常量（−0.38 MB）、拼写字典（−0.35 MB）、TLS 根证书（−0.05 MB）；保留 egui 5 字体（1.42 MB）、Craft UI 5 份 Deflate 字体（0.50 MB）、ICU 数据（~1.30 MB）、GridCraft 19 语种内置译文（源码 18,485 行，编译后数据约 0.5–0.8 MB）与 `ratex-font` 度量表 |
| **桌面 `code` 段（免 Asyncify）** | **44.02 MB** | **约 −2 至 −8 MB**（预计 **36–42 MB**） | 共享同一套 `craft-ui-contract`（~11.1 MB）+ `craft-ui-*`（~2.0 MB）+ `egui`/`epaint`（含 `vello_cpu` + `fearless_simd` ~1.62 MB）+ `skrifa`/`harfrust`/`core`/`alloc`；减去 C 字体三库（−0.47 MB）、`wordcraft-*` 排版/DOCX/RTF/PDF/font-store/proof/dialogs（~7–9 MB）与 `ureq`/`rustls`/`ring`；加上 `gridcraft-{engine,calc,functions,xlsx,chart,pdf,ui-egui,math}` + `ratex-*` + `zip 9.8.2`/`zopfli`（工作区逻辑体量预计与 WordCraft 业务层同级略轻） |
| **桌面交付总计（`gridcraft.wasm`，sc1）** | **58.73 MB**（gzip 23.26 MB） | 预计 **42–50 MB**（gzip **16–20 MB**） | 上述 `data` + `code` + 节头 |
| **CLI 交付总计（`gridcraft-cli.wasm`，sc1）** | **27.71 MB**（gzip 10.42 MB） | 预计 **18–25 MB**（gzip **7–10 MB**） | 无 egui/craft-ui/C 字体库/`vello_cpu`/`fearless_simd`/ring/`craft-proof`；主要为 `gridcraft-{engine,calc,functions,xlsx,chart,pdf,math,mcp}` + `zip`/`quick-xml`/`harfrust`/`serde`/`core` |

### 6.4 工作量与风险估计

- **工作量**：
  - 阶段一（工作站跑通首帧 + CLI 核对，不含文件选择框）：`build-craft.sh` 2 处小改 + 4 条补丁 + 试编与调通，约 **1 人日**。
  - 阶段二（内置文件选择框 + `.desktop` 条目 + 集成/浏览器回归用例 + 程序包入库）：约 **1.5–3 人日**（若采用简化版路径/目录选择框约 1.5 人日；若完整接 `craft-dialogs` 并过全套对话框交互测试约 2.5–3 人日）。
- **风险与必须到工作站编了才知道的项**：
  1. **`egui b9770908` + `eframe glow` 在 WALI/WebGL2 下的编译与着色器**：GridCraft 的 `egui` 领先 WordCraft 10 个提交（含 immediate viewport 共享纹理队列改动），需在工作站确认 `eframe` 只开 `glow` + `wayland` 无编译报错、无 GLES2/WebGL2 着色器回归。
  2. **`craft-ui-contract` 等 5 条 vendor 补丁的编译与运行语义**：干跑虽全部命中（`dialog-focus` 偏移 +76 行），但是否因 `craft-libs` +654 个提交出现新 `Command::new` 调用点或聚焦回归，需实编后检查 Wasm import 表与浏览器交互。
  3. **零 `wali.SYS_fork` 与 `sc1` 链接**：需在 `h5box-toolchain-rust:sc1` 编译后核对 `gridcraft.wasm` 和 `gridcraft-cli.wasm` 的 import 表不含 `wali.SYS_fork`、`wali.SYS_clone`（仅线程用 `SYS_clone` 不触发 Asyncify）及其他未实现系统调用；确认 `z/fat/1` 链接内存与时长在工作站容器内可控。
  4. **`arboard 3.7.0` 经 `ext_data_control_v1` 的双向剪贴板**：实测单元格复制 HTML/纯文本到宿主页、从外部粘入 HTML/纯文本/PNG 图片是否正常工作，以及无 `DISPLAY` 时失败路径是否不会卡顿。
  5. **多窗口（`View › New Window` / 多工作簿 `show_viewport_immediate`）**：h5box Wayland 合成器与 EGL 多表面共享在 `eframe` 同一进程开第二个 immediate viewport 时是否稳定；若不稳定，在盒内默认单窗口运行或加单窗口限制。
  6. **标题栏装饰模式**：验证 `GRIDCRAFT_SYSTEM_TITLEBAR=1`（h5box 服务端画框）与默认 CSD 自绘标题栏哪种在桌面模式下拖动/最大化/截图体验更好。
  7. **中文字体首帧与后台 `font-scan` 线程**：GridCraft 在主线程启动时按 `font_fallback.rs` 同步加载 `/usr/share/fonts/noto-sans-sc/NotoSansSC-Regular.otf`（8.3 MB OTF），需在浏览器实测首帧加载耗时、内存占用与简体中文菜单/单元格渲染是否无方框；同时观察空闲时帧率与 CPU 是否真正为 0（无意外重绘循环）。
  8. **真实交付体积与浏览器首帧**：核对 `gridcraft.wasm` / `gridcraft-cli.wasm` 实测大小及 Chromium / Firefox（页面与 frame 模式）首帧耗时与线性内存。

### 6.5 工作站实编的结果（11-28）

在 `h5box-toolchain-rust:sc1` 上照配方实编，程序包 `w10/apps-sc1g.tgz`，Chromium 153 与 Firefox 155 里跑 `99-display-gridcraft.mjs` 与探针：

1. **egui `b9770908` + Glow**：只开 `glow` + `wayland` 编过；两种浏览器的页面与 frame 里画面正确（菜单、功能区、网格与中文都对），没有着色器错误。
2. **复用的 craft-libs 补丁**：6 条都以 `--fuzz=0` 打上（偏移同第一段）；选择框的焦点与关闭正常，导入表里没有新的子进程调用。
3. **零 fork**：两份导入表都没有 `wali.SYS_fork`（与 WordCraft 一样有 `SYS_execve`），`prepare-wasm.mjs` 只加信号检查；fat LTO 链接
   桌面版约 2 分 18 秒、CLI 约 1 分钟，整次构建峰值 RSS 6.8 GiB。
4. **剪贴板**：复制单元格得纯文本与 HTML，`wl-paste` 读到同样内容；嵌入方写入的文字 Ctrl+V 进单元格、保存后 CLI 读到。图片粘入没测。
5. **多窗口**：Ctrl+N 与“打开”都新开一个 Wayland 窗口（每个工作簿一个），第二个窗口能画、能关，进程不退；不用限制为单窗口。
6. **标题栏**：`GRIDCRAFT_SYSTEM_TITLEBAR=1` 时合成器画框，GridCraft 不再画窗口按钮，只一套，与 WordCraft 一致；12-06 起盒里一律如此（`gridcraft-box-frame.patch`），不靠桌面条目设变量。
7. **中文字体与首帧**：启动时同步读 8.3 MB 的 Noto Sans SC，首帧仍只要 0.76–0.97 s，菜单与单元格的中文无方框；首帧后空闲 4 秒进程 CPU 为 0、不换帧。
8. **交付体积与首帧**：桌面版 25,088,914 字节（gzip 9,394,894），CLI 10,121,063（gzip 3,666,871）；线性内存 27–29 MiB，1 个线程。
