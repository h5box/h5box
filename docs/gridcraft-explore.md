# GridCraft（表格）进盒子探索

> 2026-11-27 探索记录的精简版，仅保留读代码推不出来的设计取舍、上游边界、坑与实测基线。移植已完成：配方见 [`tools/toolchain/rust/craft/gridcraft.env`](../tools/toolchain/rust/craft/gridcraft.env)，盒内构建、字体、窗框、实测与 WPS `DISPIMG` 见 [toolchain-rust.md](toolchain-rust.md#gridcraft)，单一二进制与每进程 Unix 套接字 `ctl` 见 [craft-onebin.md](craft-onebin.md)，门户选择框与零 `SYS_fork` 机制见 [toolchain-rust.md](toolchain-rust.md#选择框经-portal)，许可合规清单见 [third-party-programs.md](third-party-programs.md)。

## 路线取舍：为什么选原生 WALI 而非官方网页版 `gridcraft-web`

将 GridCraft 引入 h5box 时对比过两条路：原生 WALI/Wayland（与 WordCraft 共用图形与工具链）和上游官方网页版 `gridcraft-web`（`wasm32-unknown-unknown`，直跑浏览器 WebGL 2/WebGPU、免一层 GLES 命令环，流畅度略占优）。定案选原生 WALI（放弃网页版这一流畅度优势），且原先设想承载网页应用的应用包（`.h5app`）层随后已删除。不改走 `gridcraft-web` 的五个硬理由：

1. **文件与沙箱边界**：`gridcraft-web` 状态落同源 `localStorage`、打开/保存走浏览器本机弹窗与下载，既碰不到盒内 VFS、挂卷与快照，也不受盒出站网络与审计约束。
2. **agent 可见与可控**：原生 WALI 直接走 Wayland 合成器（`desktop_look` 截 GPU 合成帧、`desktop_input` 注真实键鼠/中文）、每进程 Unix 套接字 `ctl` 与 CLI；`gridcraft-web` 全画面画在 WebGPU/WebGL 2 `<canvas>`（通用 DOM 截图拿不到无 `preserveDrawingBuffer` 的像素，虽上游暴露 `window.gridcraft.screenshot()` 但须逐应用另写桥接适配），且合成浏览器事件无法触发剪贴板写入与拖放。
3. **简中与字体**：官方 `gridcraft-web-0.19.1` 不读系统字体、`web.rs` 主动跳过 CJK 浏览器语言自动切换且 `WEB_ALLOWED` 排除简中字体（直接用缺中文，要中文仍需自编并内嵌数 MB 字体）；原生 WALI 复用盒内 `fonts-noto-sans-sc` 与 `fonts-office` 层，零内嵌中文字体字节。
4. **无 CLI**：测试与脚本核对 `.xlsx` 仍需单独编 WALI CLI；合一单二进制（[craft-onebin.md](craft-onebin.md)）直接免去第二份程序。
5. **体积并无显著优势**：官方 `gridcraft-web-0.19.1.zip`（尚未迁 `craft-ui-contract` 的旧架构）单 `.wasm` 已 **26.30 MB**（`gzip` 9.60 MB，zip 9.68 MB），与当前含 `craft-ui-contract`、CLI 和 `ctl` 的合一 `gridcraft.wasm`（**26.56 MB**，`gzip -6` 9.93 MB）几乎持平。

## 上游版本、许可与依赖边界

- **仓库与版本坑**：原 `storytold/sheetcraft` 已在 GitHub 重定向至 `storytold/gridcraft`。配方钉定提交 `296a4bf9a64a738c255877b546548a8594264092`（2026-11-27 `main` HEAD），其根 `Cargo.toml` 写 `version = "0.19.1"`，但**领先 tag `v0.19.1`（`476448d7`，2026-11-12）共 1,143 个提交**——tag 仍用旧版 `craft-libs@6e03f65b`（无 `craft-ui-contract`），HEAD 才迁到与 WordCraft 同源的新 `craft-ui-*`（`craft-libs@8fa4db64`）。复现或升级对照必须按提交号，切勿用 tag。
- **许可与弱 copyleft 坑**（完整许可清单与附件见 [third-party-programs.md](third-party-programs.md)）：
  - 根 `Cargo.toml` 声明 `MIT OR Apache-2.0`；`docs/brand/` 商标文件非开源且不参与编译；盒内不沿用上游 `assets/app-icon/`——编进 `.wasm` 的窗口图标经 `CRAFT_STAGE_FILES` 换为 h5box 自绘 `gridcraft-256.png`（发版由 `check-upstream-icons.py` 核查 0 残留，见 [toolchain-rust.md](toolchain-rust.md#artcraft-应用)），桌面图标（`gridcraft.svg` 与 `gridcraft.desktop`）则由 `tools/toolchain/desktop.mjs` 铺设并由 `tools/release/check.sh` 核对（均 Apache-2.0）。
  - 上游 Linux 桌面依赖树（455 个 crate）中**唯一弱 copyleft crate 是 `option-ext 0.2.0`（`MPL-2.0`）**，仅由 `dirs-sys 0.5.0` 引入，构建中由 `dirs-sys-0.5-no-option-ext.patch` 剔除（升级锁文件若更换 `dirs-sys` 版本，须留意 `build-craft.sh` 对它的精确目录名匹配，见 [toolchain-rust.md](toolchain-rust.md#给新程序要做的补丁)）。
  - 除 [third-party-programs.md](third-party-programs.md) 列出的内嵌素材外，`crates/pdf/src/{metrics,symbol}.rs` 另含 Adobe Core 14 AFM 字宽与 Unicode Symbol 映射表（保留声明的宽松条款）。
- **与 WordCraft 的依赖差异（体积不到一半的成因）**：不依赖 `fontconfig`/FreeType/Expat/`harfbuzz-subset`/`fontique`/`cap-primitives`/`craft-proof`/`craft-font-store` 与外部 `craft-i18n` 仓库，不链入 `ureq`/`rustls`/`ring`，也不内嵌文档字体、639 KB 简中子集、ICC 色彩配置与拼写词典；与 WordCraft `77a530b1` 共享 681 个外部 crate 名，其中 `storytold/winit@a517b384`、`vectorcraft@6b3a6b87` 同提交，`storytold/egui@b9770908` 线性领先 +10 提交（含 immediate viewport 共享纹理增量队列、`pending_ime_reset`），`craft-libs@8fa4db64` 领先 +654 提交（新增 4 个 crate 均不进 WALI 目标图）。
- **独有 16 个外部 crate 的 WALI 排查**：
  - **必须剥离（3 个）**：`landlock 0.4.7`（直接发 WALI 无实现的 `landlock_*` 系统调用）与 `seccompiler 0.5.0`（仅支持 x86_64/aarch64 BPF 字节码，wasm32 编不过）随 `crates/sandbox` 切 `unsupported` 连同 `nix` 剥离（CLI `sandbox-check` 在 WALI 退出码 2）；`sctk-adwaita 0.10.1` 随 `winit` 的 `wayland-csd-adwaita-notitle` 去掉。
  - **无风险（13 个）**：`craft-appkit` 仅 macOS；其余 12 个进 WALI（`constant_time_eq 0.6.2`、`zopfli 0.8.3`、`craft-{csv,gridcraft-format,stream-codecs}`、`fancy-regex`、`regex-lite`、`ratex-*`）全为纯 Rust，无系统调用、线程或 C 依赖（`constant_time_eq` 的 `asm!` 严格门控于 aarch64/sse2/neon，wasm32 落入纯安全 `generic`）。工作区 7 个核心 crate（`ui-egui`/`engine`/`xlsx`/`calc`/`functions`/`chart`/`pdf`）均 `#![forbid(unsafe_code)]`，全仓无 `notify`/`inotify`、`mmap`、`dlopen` 或 `cc::Build`。`getrandom 0.2/0.3/0.4` 在 `wasm32-wali-linux-musl` 走 `linux_android_with_fallback`，WALI 原生支持。

## 移植取舍与不直观的宿主交互

- **剪贴板保留 `arboard` 的原因（零剪贴板补丁）**：`patch-craft-platform.sh` 从 `egui-winit` 去掉了 `arboard`（文本框纯文本走 `smithay-clipboard`），但 `apps/gridcraft` 仍保留直接依赖 `arboard 3.7.0`（`image-data` + `wayland-data-control`，走 `wl-clipboard-rs 0.9.4`）以支持单元格 HTML、纯文本与 PNG 图片；`WAYLAND_DISPLAY` 存在时优先走 h5box 合成器已实现的 `ext_data_control_manager_v1`（[display.md](display.md#剪贴板)），不碰 X11（代价是 `arboard` 仍将纯 Rust `x11rb` 留在依赖树中，即便未来按 [toolchain-rust.md](toolchain-rust.md#给新程序要做的补丁) 启用 `craft-window-no-x11.patch` 亦然）。
- **预取期嫁接 `craft-dialogs[ui]` 的原因与现行门户链路**：上游 GridCraft 未接入 `craft-dialogs`，直接调阻塞式 `rfd::FileDialog`。通过 `CRAFT_PREFETCH_PATCHES`（`gridcraft-craft-dialogs-dep.patch`）从已钉住的 `craft-libs@8fa4db64` 启用 `craft-dialogs[ui]`，锁文件仅增同许可的 `craft-browse` 与 `craft-dialogs`（0 个新增 crates.io 依赖）。当前 WALI 上 `gridcraft-desktop-services.patch` 剥离了 `apps/gridcraft` 的直接阻塞 `rfd` 与 `crates/ui-egui` 每 4 s 轮询 D-Bus 的 `zbus` 主题线程，而文件选择（打开/另存/导出/保存副本/插图）统一走 `craft-dialogs`：默认先经 `rfd`/`zbus` + 静态 `libdbus-1.a` 问桌面 FileChooser portal，无门户/总线时退回内置 `FilePanels`；设 `GRIDCRAFT_FILE_DIALOG=builtin` 时跳过 portal 直接开内置 `FilePanels`；门户接线、零 `SYS_fork` 四处堵点与 300 ms `TOO_QUICK` 启发式坑见 [toolchain-rust.md](toolchain-rust.md#选择框经-portal) 与 [desktop.md](desktop.md#选择框)。
- **零 `wali.SYS_fork` 依赖 `fat LTO + --gc-sections`**：`craft-platform`（`open.rs`/`process.rs`/`default_app.rs`）中仍含 `Command::new`，之所以未把 `wali.SYS_fork` 拉进当前产物（`sc1` 构建；`sc3` 起 `Command` 改走 `posix_spawn`，见 [toolchain-rust.md](toolchain-rust.md#镜像构建与运行时边界)），是因为上游 `framework.rs` 传 `InstallSpec::new` → `SystemReader::unwatched()` 使这些路径不可达，**依赖 `fat LTO + --gc-sections` 裁除**；日后若为提速把 `LTO` 降为 `thin` 或升级上游激活相关路径，须复查 Wasm 导入表（否则在未启用 `posix_spawn` 补丁的镜像中会拉回 `SYS_fork` 并触发整模块 Asyncify）。
- **双轨字体发现（后台 `font-scan` + 主线程硬编码路径）**：GridCraft 纯 Rust 读字体、无 fontconfig/FreeType，但存在两条独立链路——`crates/ui-egui/src/fonts.rs` 在后台线程 `font-scan` 用 `std::fs::read_dir` + `skrifa` 递归扫描 `/usr/share/fonts` 供单元格按名选用已装字体（自动发现 `/usr/share/fonts/{office,noto-sans-sc}`），独立于 `theme/{font_setup,font_fallback}.rs` 在主线程按硬编码路径表同步加载界面与回退字体（含 8.3 MB Noto Sans SC；`gridcraft-fonts-h5box.patch` 只改后者并去掉阿拉伯语 `fc-match`，详见 [toolchain-rust.md](toolchain-rust.md#gridcraft)）。
- **无需空闲重绘补丁的原因**：不像 WordCraft 的闪烁光标（需 `wordcraft-idle.patch`），GridCraft 静止无重绘循环；全仓 `request_repaint_after` 仅在剪贴板蚁行线选区（60 ms）、2.5 s 提示条（200 ms）、按住表单微调按钮（30 ms）、截图捕获（16 ms）或开启且脏时的 AutoSave（2 s，默认关）期间触发。
- **其他裁剪与约定**：打印子进程（`lpstat`/`lpoptions`/`lp`）、`xdg-open` 与 `craft-update`（连带 `ureq`/`rustls`/`ring`）在 WALI 停用，PDF 导出仍可用；内置 19 语种（上游 `zh.rs` 645 条，品牌补丁后 659 条）与 `GRIDCRAFT_NO_PREFS=1` 退回英文坑、强制盒子画框与 WPS `DISPIMG` 见 [toolchain-rust.md](toolchain-rust.md#gridcraft)。

## 功能与格式边界（上游源码实查）

全部格式读写均在纯 Rust `#![forbid(unsafe_code)]` 中完成，无外部 C 解析库：

| 格式 | 读 / 写 | 关键能力与不直观边界 |
| --- | :---: | --- |
| `.xlsx` / `.xlsm` / `.xltx` / `.xltm` | 读 / 写 | Transitional & Strict 读、Transitional 写；公式（含动态数组 `cm`）、条件格式、透视表、表单控件、Office Math、未编辑图表、自定义 XML、外部链接与图表工作表透传；`.xlsm`/`.xltm` 的 VBA 工程原样保留但**不执行**；解压上限单部 **512 MB**、整包 **1 GB** |
| 加密工作簿（Agile / Standard） | 仅读 | 支持带密码打开，保存时写入**不加密** `.xlsx` 并提示 |
| `.xls` / `.xlt`（BIFF8） | 仅读 | 读工作表、公式、样式、合并、名称、数据验证 |
| `.xlsb` / `.ods` | 仅读（仅值） | 仅导入工作表值与缓存公式结果（`.xlsb` 另含合并），**不含公式与样式** |
| `.csv` / `.tsv` / `.tab` / `.txt` | 读 / 写 | 支持 `sep=` 首行、原分隔符保留、UTF-8 / Windows-1252 / Windows-1256 探测与 `csvAsText` |
| `.html` / `.htm`、`.json`、`.slk` | 读写 / 读写 / 仅读 | HTML 读首个 `<table>`，写含样式、RTL、内嵌 SVG 图表与图片；JSON 为结构化调试格式；SYLK 仅导入 |
| `.pdf`（PDF 1.7） | 仅写 | 14 标准字体 + 非嵌入 Adobe-GB1 CID（`UniGB-UTF16-H`）支 CJK + `harfrust` Type3 阿拉伯语塑形 + 矢量图表与 RGBA 图 |

- **公式、图表与宏**：按上游 `docs/function-parity.md`，按名覆盖 Excel 523 函数中的 **514 个（98.3%）**，其中 **505 个实际可用（96.6%）**（7 个 `CUBE*`、`WEBSERVICE`、`FILTERXML` 为设计桩）；支持动态数组与 `LET`/`LAMBDA` 高阶函数、28 种图表、LaTeX 数学排版（`ratex-*`）及内置步骤宏（不执行 VBA）。
- **无头 CLI**：13 个子命令（`convert` 支持 `xlsx/csv/tsv/json/html/pdf`，`sandbox-check` 在 WALI 退出码 2）已合入 `gridcraft.wasm`，入口分流与 `ctl` 见 [craft-onebin.md](craft-onebin.md)。

## 实测基线与未测边界

### Linux 原生版基线（上游 `296a4bf9`）

测试环境：Linux 6.18.57 x86-64（2 vCPU、7.8 GiB 内存）、`rustc 1.100.0`、`--locked` 默认 release（`3/thin/16`）；桌面版跑在 `Xvfb`（`1440×900×24`，`LIBGL_ALWAYS_SOFTWARE=1`、`WGPU_BACKEND=gl`，Mesa 25.2.8 `llvmpipe` OpenGL 4.5）。

- **未 strip ELF**：`gridcraft` **91.34 MB**（`text` 67.06 MB、`data` 1.71 MB，含 `wgpu`/`accesskit`/`zbus`/`rfd`/`ring`）；`gridcraft-cli` **29.10 MB**（`text` 22.57 MB、`data` 0.65 MB）。
- **CLI 基线**：`functions --json` 516 个（含兼容 `USDOLLAR`/`ECMA.CEILING`）、`commands --json` 391 条；`run --sample sales --out sales.xlsx`（67 单元格、2 图表、22 公式，11,162 B）耗时 **47.8 ms**、峰值 RSS **15.53 MiB**，`check --json` 22/22 公式匹配且 14 类往返 0 差异；连续 5 轮中位耗时：`version` 5.1 ms、`eval '=1+1'` 12.0 ms、`cat sales.xlsx --range A1:I12` 19.9 ms、`check sales.xlsx --json` 24.4 ms；中文往返与 CSV/HTML/PDF 导出全过。
- **桌面 `--control` 基线**（`GRIDCRAFT_NO_PREFS=1`、`--control <port> --sample sales`，供 [craft-mcp-explore.md](craft-mcp-explore.md) 对照）：

| 指标 | 首轮（冷启动） | 后续 3 轮（热缓存） |
| --- | --- | --- |
| 启动至控制通道就绪（`ui.inspect`） | 558.2 ms（连接 510.1 ms） | **270.9–295.1 ms** |
| 启动至首张 `ui.screenshot` PNG（llvmpipe） | 1,647.5 ms | **993.8–1,092.3 ms** |
| 静止 `VmRSS` / 峰值 `VmHWM`（12 线程） | 180.1 / 189.9 MiB（编辑重开后 192.6 MiB） | **166.9–167.4 / 181.1–181.7 MiB** |
| 静止 4.00 s CPU（`/proc/<pid>/stat`） / `app.quit` 退出码 | **10.0 ms（0.25%）** / **0** | — / **0** |

切简体中文（`app.language.set {"language":"zh"}`）+ `cell.set` 编辑公式 + `app.save` + `app.open` 往返经 CLI 核对 23/23 公式与 14 类 0 差异。

![Linux 原生版简体中文界面、图表与编辑保存截图](gridcraft-native-zh.png)

### 盒内实编补充记录与未测边界

盒内首帧、线性内存、空闲 CPU、合一单二进制体积与 `ctl` 耗时见 [toolchain-rust.md](toolchain-rust.md#gridcraft) 与 [craft-onebin.md](craft-onebin.md)。2026-11-28 工作站 `h5box-toolchain-rust:sc1`（`z/fat/1`、`apps-sc1g.tgz`）实编与盒内实测中未收进他文的五条记录：

1. **浏览器兼容与着色器核实**：`storytold/egui@b9770908`（+10 提交）+ Glow 在 **Chromium 153 与 Firefox 155（页面与 frame 模式）** 实测均渲染正常、无 GLES/WebGL 2 着色器错误；**Linux WebKit 26.6** 因 Worker 无 WebGL 2 报错非零退出（无 GPU 宿主通用退出行为见 [toolchain-rust.md](toolchain-rust.md#artcraft-应用)）。
2. **构建开销**：fat LTO 链接桌面版约 **2 分 18 秒**、旧独立 CLI（10,121,063 B / gzip 3,666,871 B）约 **1 分钟**，整次构建峰值 RSS **6.8 GiB**。
3. **导入表**：0 `wali.SYS_fork`（同 WordCraft 含 `SYS_execve`），`prepare-wasm.mjs` 只插信号检查、不过 Asyncify。
4. **多窗口**：`DocWindows`（`show_viewport_immediate`）下 `Ctrl+N` 与“打开”均新开独立 Wayland 窗口，关第二个窗口进程不退，无需限单窗口。
5. **未测边界与已知限制**：复制单元格经 `arboard` → `ext_data_control_manager_v1` 产出 `text/plain` 与 `text/html`（`wl-paste` 一致），外部写入纯文本 `Ctrl+V` 保存后 CLI 可读回，但**剪贴板粘入 PNG 图片未在盒内实测**；内置选择框字段名仍英文与 `xkbcommon` 无死键见 [toolchain-rust.md](toolchain-rust.md#gridcraft)。
