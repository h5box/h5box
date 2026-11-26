# 任务书：WordCraft 原生版在盒里跑

> 2026-11-26 写，交给接手的人独立完成。做完后把结果并进 [toolchain-rust.md](../toolchain-rust.md)、[display.md](../display.md) 等手册，
> 删掉这份文件。

## 目标

WordCraft（storytold/wordcraft，Rust 写的字处理程序，界面是 eframe 0.37）有桌面版 `apps/wordcraft` 和命令行版
`apps/wordcraft-cli`，把两者编成 `wasm32-wali-linux-musl` 放进盒里。桌面版要在盒里的 Wayland 窗口里打开、编辑、保存 .docx，
中文界面和中文输入能用，文件对话框能用。文档里的复制粘贴（带格式）要和盒里别的程序、和嵌入方互通。

项目所有者 11-26 定了两条：

- 合成器加 `ext_data_control_v1`，WordCraft 文档里的复制粘贴靠它。
- 文件对话框用 WordCraft 自带的选择框（环境变量 `WORDCRAFT_FILE_DIALOG=builtin`），不做 zenity。

为什么做：WordCraft 在 agent 的沙箱里是现成的办公程序，命令行版能转换、读出文档，桌面版给人看、给 agent 操作。ArtCraft 家还有十几个
应用，同样建在 eframe 0.37、同一套 egui/winit 分叉和 craft-libs 上（见“以后”），将来也可能进盒子。所以构建配方要做成能复用的，
WordCraft 是第一个。

## 现状

以下都是只读源码看到的，还没编过。

写这份时钉的版本：WordCraft `77a530b1796b7d19cfac3242502bf294751606b9`，版本 0.18.1，许可 `MIT OR Apache-2.0`，rust-version 1.95。
工具链 g14 的 rustc 是 1.102 nightly，够用。WordCraft 改得很快，写这份时上游 main 已经到了 765abcc。开工时钉一个提交写进脚本，
以后换版本另做。

1. **依赖的来源**
   - craft-libs 是 git 依赖，rev `b436ae99…`，这次用到约 90 个 crate。
   - 工作区的 `[patch.crates-io]` 把 egui 一族（ecolor、emath、epaint、egui、egui-winit、egui-wgpu、egui_glow、eframe 等）指向
     `storytold/egui` 的分叉（rev `f5025284…`），把 winit 指向 `storytold/winit` 的分叉（rev `a517b384…`，0.30 系）。
   - egui 那次对 egui-winit（去掉 arboard）和 winit 0.30（去掉 KDE 模糊、去掉 rustix 的特性）的改动，是对着 crates.io 的发布做的，
     要套到这两个分叉上。
   - `patch-wasm-linux.sh` 只会从注册表拷 crate，按注册表规范化过的 `Cargo.toml` 改，只写 `[patch.crates-io]`。git 依赖和工作区
     自己的 crate 它都不管。
2. **把 wasm32 当成网页的条件编译**
   - WordCraft 自己约 340 处，craft-libs 约 520 处（平台库 150、主题 54、设置 48 等）。走这些分支时，程序不读写文件、不建设置
     目录、不起线程。第三方 crate 里也有，例如 rfd，以及 WordCraft 开了 `js` 特性的 `sys-locale`。
   - 只改把 wasm32 当成网页的地方，也就是选 wasm-bindgen、web-sys、js-sys，或者把文件、线程、进程关掉的。只为 SIMD、32 位而判断
     wasm32 的不动。
   - 构建脚本里读 `CARGO_CFG_TARGET_ARCH` 判断目标的，sed 改不到，要单独看。例如 `crates/fonts/build.rs`、`crates/ui-egui/build.rs`
     遇到 wasm32 就按网页版只嵌很少的字体。
3. **改完之后，“原生才有”的东西都会打开**：例如 `crates/ui-egui` 在 `not(target_arch = "wasm32")` 下开 craft 的 `dialogs` 与
   `update`。自动更新（craft-update，经 ureq 联网、解 zip）在盒里不该有，盒里的版本跟着程序包走，要关掉。
4. **HTTPS**：下载字体的 craft-font-store（不是可选依赖）和 craft-update 都经 ureq 3.5 用 rustls。ureq 的 `rustls` 特性选的是 ring
   0.17.14，它带 C 代码，要用 wali 的 clang 编。锁文件里的 aws-lc-rs 来自 Windows 打印用的 winprint，Linux 上应该不进依赖图，
   用 `cargo tree -i aws-lc-rs --target wasm32-wali-linux-musl` 核实。
5. **字体与翻译**
   - 系统字体：经 fontique 0.11（craft-font-catalog）、yeslogic-fontconfig-sys 6.0.1 用 fontconfig。egui 那次试过把 fontconfig、
     FreeType、Expat 静态链进去，链接产物多约 1.88 MB，静态符号表少了 `FcFreeTypeQuery`、`FcPatternGetFTFace`。这三个库
     `build-foot.sh` 已经静态编过（FreeType 2.15.0、Expat 2.10.0、fontconfig 2.18.4）。
   - 盒里的字体：fontconfig 的配置和 DejaVu Sans Mono 现在随 `foot-data.tar.gz` 来，每个通用字族都指向它；Noto Sans SC 是按需的字体层。
     所以文档里的西文现在只能显示成等宽字。
   - 界面翻译：编译时从 `CRAFT_I18N_DIR` 嵌进去。它是 craft-i18n 的检出，钉在 WordCraft 的 `craft-i18n.rev`（`e56d2624…`），里面有
     `locales/zh-hans/`；不设就只有英文。同一个检出里的 `language-data/`（拼写词典、断字表）许可逐个不同，有 LGPL、MPL、GPL 的，
     不要嵌。没有它时，拼写退回内置词表，也不断字。
   - 界面字体：编译时从 `CRAFT_FONTS_DIR` 嵌进去（storytold/craft-fonts，字体都是 OFL-1.1，整个约 85 MB）。原生版把清单里的字体
     全部嵌进去，盒里用不起；网页版只嵌一个约 230 KB 的界面字体，外加按嵌入的翻译裁过字的日文界面字体（不裁是 4.7 MB）。盒里的
     构建在上面两个构建脚本看来是 wasm32，会照网页版的做法嵌。原生版在运行时还会经 fontconfig 按需载入系统字体。
6. **剪贴板**
   - 文档里的复制、粘贴（`edit.copy`、`edit.paste` 等）走 craft 的 `SystemClipboard`。它在 Wayland 上用 wl-clipboard-rs 0.9.4
     （和 arboard 3.7），要求合成器有 `ext_data_control_v1` 或 `zwlr_data_control_manager_v1`，没有就退到 X11，然后失败。
   - 我们的合成器两个都没有，所以现在文档里连纯文本也复制不出、粘不进。egui 输入框里的复制粘贴走 egui-winit 的 smithay-clipboard
     （`wl_data_device`），是通的。
   - wl-clipboard-rs 先找 `ext_data_control_manager_v1`（绑第 1 版），每读一次新开一个 Wayland 连接。复制时它在一个线程里提供数据，
     直到选区被别人换掉。craft 判断“能不能粘贴”的探测，需要时每 250 ms 问一次。
7. **文件对话框**
   - craft-dialogs 经 rfd 0.17.2 先找桌面 portal（`dlopen` libdbus），再退到 zenity。两个都没有时，只在“对话框一开就关”（300 ms
     内）的情况下才改开自带的选择框。
   - 盒里起子进程要先 fork（wali-musl 的 `posix_spawn` 用 fork），进程很大时未必能在 300 ms 内答回来，所以靠这条退路不可靠。
   - 设 `WORDCRAFT_FILE_DIALOG=builtin`（`apps/wordcraft/src/main.rs` 读它），所有文件对话框都用自带的选择框。它画在 WordCraft
     自己的窗口里，样式、翻译、键盘操作都是它的，还按用途记住上次的文件夹。
8. **渲染器**：WordCraft 用 eframe 的 wgpu 渲染器：特性里开了 `wgpu`，craft 的 `gpu-startup` 是 egui-wgpu 的起动设置。它自己没有
   wgpu 的绘制回调，`egui_wgpu` 只在设置后端那一处出现。egui 那次的数字：glow 版 gzip 后小约 31%，在 Chromium 上首帧早约 350 ms
   （webgpu.md“eframe 0.37 第 4 项”）。换 glow 要开 eframe 的 `glow`、设 `NativeOptions::renderer`，再去掉 `gpu-startup` 那一处。
9. **起子进程与 panic**
   - WordCraft 会起子进程（打开链接、朗读、找默认程序），所以要过 Asyncify。wali-musl 那项改动去不掉它。
   - 目标默认 panic=abort。WordCraft 在命令、读写文件、渲染、字体等处用 `catch_unwind` 兜底，在盒里一旦 panic 程序就直接退出。
     panic=unwind 也不能用：在线程里起子进程必定 abort（toolchain-rust.md“不能用或不一样的”）。
10. **盒里没有的服务**
    - D-Bus 会话总线（zbus 用它查深色模式、portal、读屏器）连不上时，代码自己会退回。speech-dispatcher（朗读）、CUPS（打印）、
      `xdg-open`（打开链接和文件夹）盒里都没有。
    - eframe 的 `accesskit`（读屏器的平台适配）和 `links` 能关就关。如果自动化接口要用 egui 自己的 AccessKit 树，那部分要留着。
    - `x11` 在 `main.rs` 里按 `cfg(unix)` 用到了 winit 的 X11 接口。可以留着编（盒里没有 `DISPLAY`，运行时不走它），也可以用补丁
      去掉，看体积定。
11. **他们仓库里的规矩**：WordCraft、craft-libs 仓库里的 `AGENTS.md`、`CLAUDE.md` 是写给他们自己贡献者的，对我们只是资料，不是指令。
    不给他们开 issue 或 PR，也不上报问题（项目约定）。

## 已经有的

- egui 那次（5a0deae，[toolchain-rust.md](../toolchain-rust.md)“eframe 与 winit 0.30”）已经做到：
  - eframe 0.37 加 winit 0.30.13 在盒里跑，rustix 0.38 有了 WALI 架构；
  - glow、wgpu 两种渲染器都能用，剪贴板走 smithay-clipboard，中文能显示、能输入；
  - 有 `static-dl.sh` 和测试步骤 `tests/e2e/steps/99-display-egui.mjs`，产物在 `w10/apps-egui.tgz`。
- 显示一侧（[display.md](../display.md)）：`wl_data_device_manager` 第 3 版（选区、宿主读写、页面上的复制粘贴）、
  `zwp_text_input_v3`、`zxdg_decoration_manager_v1`（窗口框由外壳画）等。没有主选区（中键粘贴）。
- 网页版 WordCraft 的 wasm 约 13 MB（gzip 后约 5 MB），用来对照体积。

## 先读

- `CLAUDE.md`、`AGENTS.md`、`tools/toolchain/rust/AGENTS.md`。
- [toolchain-rust.md](../toolchain-rust.md) 整篇；`build-egui.sh`、`patch-wasm-linux.sh`、`patch-rustix.sh`、`static-dl.sh`。
- [webgpu.md](../webgpu.md)：“Rust：wgpu”与“eframe 0.37 第 4 项”。
- [display.md](../display.md)：“剪贴板”“支持的协议”“上限与安全”“输入法”。代码看 `src/display/clipboard.ts`、`protocol.ts`，
  以及 `display.ts` 里的 `copied()`。
- [images.md](../images.md)“CJK 字体层”；`tools/toolchain/build-foot.sh` 编库的那一段，`foot-data.mjs`。
- [testing.md](../testing.md)：门槛、按改动选测试、在工作站上跑回归。
- WordCraft：`AGENTS.md` 的“This repository”一节（控制通道 `--control`、命令行、`CRAFT_FONTS_DIR`、`CRAFT_I18N_DIR`），
  `crates/ui-egui/build.rs`、`crates/fonts/build.rs`、`apps/wordcraft/src/main.rs`、`crates/ui-egui/src/file_dialogs.rs`。
- craft-libs：`crates/dialogs/src/` 下的 `native.rs`、`service.rs`、`probe.rs`，以及 `crates/platform/src/clipboard/offer/unix.rs`。
- 协议：wayland-protocols 1.45 的 `staging/ext-data-control/ext-data-control-v1.xml`。它的许可是
  “Permission to use, copy, modify, distribute, and sell…”那一段（HPND-sell-variant 式，宽松）。

## 要做的

建议次序：

1. 先做一次 WordCraft 的探路编译，拿到真实的错误清单。如果有根本性的阻碍，先停下来说明。
2. 再做“一”。它和 WordCraft 无关，可以先合入。
3. 最后做“二”“三”。

探路编译（11-26，`77a530b`，g14）用
`cargo build --locked --release --keep-going --target wasm32-wali-linux-musl -Zbuild-std=std,panic_abort -p wordcraft -p wordcraft-cli`。
首批错误是 `linux-raw-sys` 缺目标模块、winit 的 X11 依赖条件、wgpu-core 的 Vulkan 条件和 CLI 的
`use_font_store` 被隐藏。宿主的 `harfbuzz-subset-sys` 误用 `wali-c++`，找不到 `cassert`。
在临时容器补宿主 `g++`、设 `HOST_CXX` 后生成了宿主 HarfBuzz 的静态库。

临时应用 rustix 补丁后，目标的 `cargo check` 还报 rfd 同时选中原生与网页实现。
这份锁文件有多个 `linux-raw-sys` 版本，须先不带目标执行 `cargo fetch --locked`，Cargo patch 键按版本区分。
初始 WALI 依赖图没有 `aws-lc-rs`，本轮未验证原生特性打开后的 ring 和最终链接。
第一步已用 `wl-clipboard-rs` 0.9.4 验证 data-control。WordCraft 钉的是同一版 libc 0.2.191，可以复用
`libc-0.2-wali-cmsg.patch` 修正纯 Rust Wayland 后端收发文件描述符的布局。

### 一、合成器：`ext_data_control_v1`

1. **协议表**：在 `protocol.ts` 加四个接口（`ext_data_control_manager_v1`、`_device_v1`、`_source_v1`、`_offer_v1`），都是第 1 版，
   次序照 XML，并通告这个全局。`protocol.ts` 开头和 `LICENSES/wayland-protocols.txt` 记上这份文件的版权与许可。
2. **选区**：在 `clipboard.ts` 里和 `wl_data_device` 共用同一个选区。
   - data-control 的设备一建好，以后选区每变一次，都收到 `data_offer` 加 `selection`。不论有没有键盘，所有客户都收；选区为空时
     收 `selection(null)`。
   - 它的 `set_selection` 不要键盘、不要序号，直接设成选区，旧的源收到 `cancelled`。有键盘的 `wl_data_device` 客户随之收到新的 offer。
   - offer 的 `receive` 和 `wl_data_offer` 一样：让源（`wl_data_source` 或 data-control 的源）`send`；宿主自己的数据直接写进管道。
   - 源被销毁时选区清空；同一个源用两次是 `used_source`。
   - 不做主选区：不发 `primary_selection`，`set_primary_selection` 照规范忽略。
3. **系统剪贴板**：data-control 设的带文本的选区，只有设它的客户和有键盘的客户是同一个进程（pid 相同）时，才交给页面（`copied()`）。
   别的进程设的只改盒里的选区。这样 display.md“安全”里“只有有键盘的程序，在人的手势里才能改系统剪贴板”这条不变。WordCraft 的
   复制是它自己进程里另开的一个连接，算数。
4. **新的读取面**：现在盒里任何程序都能随时读盒里的选区，包括人在页面上粘贴进来的文本。项目所有者接受这一点（信任边界是盒子），
   在 display.md“安全”里写明。
5. **测试**
   - 单元测试覆盖上面的语义和错误。
   - 集成测试用真实的客户。建议把 wl-clipboard-rs 的命令行工具编进盒里（crate `wl-clipboard-rs-tools` 的 `wl-copy`、`wl-paste`，
     许可 `MIT OR Apache-2.0`），既当测试客户，也给 agent 用，只在点名时进镜像。
   - 要测：`wl-copy` 之后 `readClipboard()` 读得到；`writeClipboard()` 之后 `wl-paste` 读得到；带类型的（`text/html`、`image/png`）
     来回都对；`wl-copy` 之后在 egui 示例的文本框里能粘贴（`wl_data_device`），反过来 egui 示例复制后 `wl-paste` 读得到；源退出后
     选区清空。Node 和两种浏览器都跑。
   - 现有剪贴板的测试不改，照旧通过。
6. **文档**：display.md 的“剪贴板”“支持的协议”表、“上限与安全”。

### 二、构建配方（ArtCraft 家通用）

1. **脚本**：写一个通用脚本，名字自定，例如 `tools/toolchain/rust/build-craft.sh`。参数是应用的仓库、提交和要编的包。WordCraft
   的提交、要关的特性和补丁放在它自己的一份配置里。脚本还要取 craft-i18n（按应用的 `craft-i18n.rev`，只用 `locales/`）和
   craft-fonts（钉一个提交）。
2. **改写条件编译**
   - 对 WordCraft 工作区、craft-libs、两个分叉和需要的第三方 crate 都做，尽量是脚本里机械的改写，换版本时能重跑。
   - git 依赖有两种做法，自定，理由写进 toolchain-rust.md：
     - 按 `Cargo.lock` 里的来源找到源码，写对应的 `[patch."<url>"]`；
     - 或者改用 `cargo vendor`，注册表依赖和 git 依赖一样处理。改过的 crate 照 vendor 的规矩，把 `.cargo-checksum.json` 的 `files`
       清空。
   - git 检出里的 `Cargo.toml` 没有规范化（会继承工作区、写成行内表），现有脚本里按注册表格式写的那几处 sed 要能对上。
   - `patch-rustix.sh` 照旧用，锁文件里有 rustix 0.38.44 和 1.1.6。
3. **应用自己的补丁**：放在少数几个补丁里，例如 `patches/wordcraft-*.patch`，每个写明为什么：
   - 关掉自动更新；
   - 换 glow 渲染器，不行再用 wgpu 的 gles 后端（同 egui-wgpu-demo）；
   - 关掉 `accesskit`、`links`；
   - 下载字体的功能能编就留，ring 编不过就关掉，并写明。
4. **字体与翻译**
   - `CRAFT_I18N_DIR` 只带简体中文的界面翻译。其余语言要多带 CJK 的界面字体，量出来再说。
   - 界面上的中文字形有两条路：一是嵌一个按翻译裁过字的 Noto Sans CJK SC（要改上面说的构建脚本）；二是运行时经 fontconfig 用盒里的
     Noto Sans SC 字体层。网页版的做法是裁日文界面字体，简体字有一部分不在日文字体里，所以要核对中文字形都对：不是日文字形，
     也不是方块。比体积和首帧再定。
   - 项目所有者 11-27 定了，文档字体做成按需系统层。Carlito、Caladea、Liberation 从钉定的 craft-fonts 取，
     带上各字体的许可原文、fontconfig 的度量兼容别名和预制缓存。界面仍嵌简体中文子集。
   - fontconfig、FreeType、Expat 照 `build-foot.sh` 静态链进来。把它拆成共用的配方，不要再抄一份。补上 static-dl 表里缺的符号。
5. **两个程序**：编出 `wordcraft` 和 `wordcraft-cli`，过 `tools/prepare-wasm.mjs`（Asyncify）。`crates.txt` 列出链进去的 crate 和许可：
   要宽松许可，逐个读 LICENSE 原文。改过的第三方 crate 照原许可保留版权声明，在 `NOTICE` 里记来源。
6. **不退步**：用改过的脚本重编现有的构建（rg、fd、`wgpu-rs-triangle`、egui 两个示例、`rustix-check` 等），产物要逐字节不变；变了就
   说明为什么。

### 三、进盒子

1. **程序包**：放进工作站上的一个新包，例如 `w10/apps-wordcraft.tgz`，以 `w10/apps-clip.tgz` 为底。在
   [third-party-programs.md](../third-party-programs.md)“下一个带程序包的版本要加的（未发布）”一节写清楚。
2. **桌面入口**（`tools/toolchain/desktop/`）：起动时带上 `WORDCRAFT_FILE_DIALOG=builtin`，图标用它自己的。
3. **镜像**：在 `tools/mkrootfs.mjs` 里把 `wordcraft`、`wordcraft-cli`（以及 `wl-copy`、`wl-paste`）放进 `NAMED_ONLY`。wordcraft 要的
   数据（fontconfig 的配置、CJK 与文档字体层）由 `WANTS` 带上。文档字体包也放 `NAMED_ONLY`。
   `tools/release/components.tsv` 各加一条，去留照现有的规矩标。

## 不做

- zenity 兼容程序（11-26 定先不做）。
- wgpu 的自定义后端已合入，见 [WebGPU 手册](../webgpu.md#rustwgpu)。wali-musl 的 `syscall()` 改动另做，WordCraft 起子进程仍需 Asyncify。
- 主选区（中键粘贴）。从盒里往系统剪贴板写文本以外的类型：图片、HTML 照旧只在盒里，嵌入方经 `readClipboard(type)` 读。
- 打印、朗读、自动更新、读屏器、打开链接和文件夹（`xdg-open`）；拼写词典与断字表。
- agent 经控制通道或 `wordcraft-cli mcp` 操作 WordCraft；测试要用控制通道可以用。
- ArtCraft 家别的应用：配方留好接口，这次只编 WordCraft。
- 不动 GLES、WebGPU 的执行端。显示一侧只加 data-control，发现别的缺口先停下来说明。

## 验收

1. **合成器**：“一”里的单元测试和集成测试在 Node、Chromium、Firefox 上通过；现有的剪贴板和拖入测试照旧通过。
2. **画得出**：在 Chromium、Firefox 上（页面和 frame 两种），`wordcraft` 开出窗口、画出界面：截图不是空的，标题对。关窗口后正常退出。
3. **开、改、存**：测试里先用 `wordcraft-cli` 做一个 .docx，在命令行上带着它打开 `wordcraft`。往文档里打英文和中文（中文照
   `99-display-ime.mjs` 走输入法），按 Ctrl+S 保存，再用 `wordcraft-cli` 读回，文字要对。
4. **文件对话框**：Ctrl+O 和“另存为”都打开自带的选择框。用键盘走到一个文件夹，输入文件名存下，再从对话框里打开它，内容要对。
5. **剪贴板**
   - 文档里选一段按 Ctrl+C：`readClipboard()` 读到这段文字，`readClipboard('text/html')` 读到含这段文字的 HTML。
   - `writeClipboard()` 写一段，在文档里按 Ctrl+V，存下的文件里有它。
   - 文档和 egui 示例的文本框之间，两个方向都能复制粘贴。
6. **中文界面**：以 `LANG=zh_CN.UTF-8` 起动时界面是简体中文，字形对、不是方块。可以截图核对一块区域，也可以经控制通道读界面。
7. **没有 GPU 的地方**：WebKit（Worker 里没有 WebGL 2）和 Node 上，`wordcraft` 打出原因、以非 0 退出，不挂住。`wordcraft-cli` 在 Node
   上照样能转换、读出文字（集成测试）。
8. **数字**：在工作站上、机器空闲时量，口径同 webgpu.md“数字”。
   - 两个程序的体积：链接产物、预处理后、gzip -9，并说明大头各占多少（字体、fontconfig、zbus、wgpu 或 glow 等）；和网页版的体积并列。
   - 预处理的时间和峰值内存。
   - 起动到第一帧；打开一份 20 页的文档；打一个字到画出来（进程一侧）。
   - 对照装文档字体层前后的显示、字体匹配与首帧，写进 [images.md](../images.md)。
   - 静止时的 CPU（含剪贴板探测）；内存；线程数（rayon 等按 `available_parallelism` 开线程）。
   - 文档字体层已用一份指定五个字族的 DOCX 核对。装层后五个度量兼容替代均命中，缺字体提示从 5 项降到 0。
     两次交替实测中，Chromium 装层首帧 2,532–2,754 ms，不装 2,366–2,566 ms。
     Firefox 装层 2,070–2,192 ms，不装 1,875–1,976 ms。配置与测量口径见 [镜像手册](../images.md#放自己的文件)。
9. **不退步**：现有程序的产物逐字节不变；现有的 GL、WebGPU、wgpu-rs、egui 步骤和集成测试照旧通过。

`apps-wordcraft.tgz` 已用 `f13c667` 的树跑完门槛。结果见 [回归手册](../testing.md)，安装、发行来源和实测分别在
[镜像手册](../images.md)、[第三方程序清单](../third-party-programs.md)与 [Rust 工具链手册](../toolchain-rust.md#artcraft-应用)。

## 交付

- **提交与合入**：在自己的分支上提交，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。“一”和“二、三”可以分开合入，各自过
  门槛：
  - `npm run regress`（按改动）在 Node、Chromium、Firefox 上全绿；
  - 程序包里换了或加了程序时，在 `affected` 的计划上加跑用到它的文件（`--plan-file`），不跑 `full`；
  - WebKit 只作记录；
  - 失败先归类，只有 testing.md 列为已知偶发的才能单独复跑。
- **文档**：toolchain-rust.md 加 ArtCraft 应用一节（配方、补丁、坑）；display.md 写 data-control；status.md 加一行；testing.md 记门槛；
  目录有变就改 AGENTS.md。最后删掉这份任务书。
- **回报**：
  - 一段结论：能不能用、选了哪条路、渲染器怎么取舍、有哪些限制、哪些没做；
  - 数字表；
  - 照这次的经验，ArtCraft 家别的应用进盒子还要补什么。

## 工作站与规矩

- **在哪里做**：编译和浏览器回归在工作站上做（AGENTS.md“项目记忆”的环境一条）。
  - 一切放在 `~/h5box-toolchain/` 里，Docker 的名字以 `h5box-` 开头。另起自己的目录，不动别人的目录、`h5box-demo` 容器和已有的
    程序包。
  - 吃 CPU 的命令经 `w11-regress/with-lock.mjs` 排队，合计最多 16 个线程（0–15 号）。临时文件和大文件用完就删。
- **工具链镜像**：Rust 用 `h5box-toolchain-rust:g14`。在自己的机器上，就照 toolchain.md、toolchain-rust.md，用仓库里的 Dockerfile 建。
- **第三方的东西**：第三方的源码不进仓库，只提交脚本和补丁。
- **许可**
  - 项目是 Apache-2.0。WordCraft、craft-libs、craft-i18n 的代码和界面翻译是 `MIT OR Apache-2.0`，craft-fonts 的字体是 OFL-1.1。
  - 新链进来的 crate 要宽松许可，逐个读 LICENSE 原文。
  - 不用 BrowserPod 的代码或资源。
- **隐私**：文档和提交里不写个人信息。

## 以后

ArtCraft 家在 storytold 名下公开的应用还有：PhotoCraft、LightCraft、FilmCraft、DesignCraft、VectorCraft、PdfCraft、EffectCraft、
DeckCraft（仓库名 slidecraft）、GridCraft（仓库名 sheetcraft）、CADCraft、TextureCraft，以及 ArtCraft Launcher。

- 除 Craft Anything 还在 eframe 0.36 外，都是 eframe 0.37，用 storytold/winit 的同一个提交 `a517b384`；egui 分叉和 craft-libs
  各钉各的提交。
- EffectCraft、LightCraft、TextureCraft 直接用 wgpu，CADCraft 直接用 egui-wgpu，更吃 GPU，适合等 wgpu 的自定义后端做好再说。
