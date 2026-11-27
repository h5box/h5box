# 任务书：GridCraft 进盒子（第一段：配方、补丁与不靠工具链的验证）

> 2026-11-27 写，交给接手的人独立完成（不连工作站）。第二段（工作站实编）做完后，由主会话把结论并进
> [toolchain-rust.md](../toolchain-rust.md)、[third-party-programs.md](../third-party-programs.md)、[status.md](../status.md)，删掉这份文件。

## 背景（项目所有者定的）

- 11-27：GridCraft 进盒子，走 [gridcraft-explore.md](../gridcraft-explore.md) 推荐的路线一：照 WordCraft 编原生桌面版（Wayland 窗口、
  eframe 的 Glow 绘制）加 `gridcraft-cli`。文件选择框优先复用 WordCraft 用的 craft-libs 里的 `craft-dialogs`（取舍见“要做的”第 3 项）。
- 编盒里程序的工具链（`h5box-toolchain-rust:sc1` 与 Wayland/GLES 静态前缀）只在工作站上；本段在普通 Linux 容器里做到“送工作站就能编”。

## 先读

- `CLAUDE.md`、`AGENTS.md`、`tools/toolchain/rust/AGENTS.md`；gridcraft-explore.md 全文（尤其 1.3、2、6 节）；toolchain-rust.md 的“组成”
  “编译自己的程序”与“ArtCraft 应用”及其后各节；third-party-programs.md 里 WordCraft 的几段。
- `tools/toolchain/rust/` 的 `build-craft.sh`、`patch-craft-platform.sh`、`craft/` 两份配方、`patches/wordcraft-*.patch`；WordCraft 的测试
  （`tests/integration/wordcraft.test.ts`、`wordcraft-cases.ts`、`tests/e2e/steps/99-display-wordcraft.mjs`、`rootfs.test.ts` 的 WordCraft 一例）。

## 要做的

1. **配方**：`craft/gridcraft.env.draft` 定稿为 `craft/gridcraft.env`（钉 `296a4bf9a64a738c255877b546548a8594264092`；上游若已有新 tag，
   评估后在回报里说，不擅自改钉），补丁清单与顺序写实，删掉草稿。
2. **`build-craft.sh` 的泛化**（报告 6.1）：没有 `craft-i18n.rev` 时不取外部翻译、不设 `CRAFT_I18N_DIR`/`CRAFT_I18N_REQUIRED`，
   `prepare_sources` 末尾的来源清单也跟着改；加 `CRAFT_FONTCONFIG`（默认 1），为 0 时不跑 `build-font-libs.sh`，`static_dl`、`static_dl_link`
   不带 fontconfig/FreeType/Expat。注意 `$root` 现在按 `libfontconfig.a` 在不在来决定是否重建，为 0 时要另判。
   WordCraft 的行为一点不变。证明：`bash -n` 与 shellcheck；对 `wordcraft.env` 在改前改后各展开一遍要执行的命令（如 `bash -x` 配假的
   `git`、`cargo`、`patch`、`build-font-libs.sh`、`static_dl`，或 `CRAFT_ACTION=prepare` 走到能走的地方），对照应一致，对照方法与结果进回报。
3. **补丁**（放 `tools/toolchain/rust/patches/`，名字照报告 6.2）：`gridcraft-renderer.patch`（eframe 改 glow + wayland，去 wgpu、accesskit、
   x11 与 `wayland-csd-adwaita-notitle`，含 Glow 的 `on_exit`）、`gridcraft-sandbox-wali.patch`（WALI 上走 unsupported，剥 landlock、
   seccompiler、nix）、`gridcraft-desktop-services.patch`（剥 rfd、craft-update、zbus 的轮询、xdg-open、打印子进程；保留 arboard 剪贴板）、
   `gridcraft-fonts-h5box.patch`（WALI 上不调 `fc-match`，接上 `/usr/share/fonts/noto-sans-sc/` 与 `/usr/share/fonts/office/`）、
   `gridcraft-file-chooser.patch`（菜单的打开、另存、导出、插入图片走 `craft-dialogs` 的内置选择框）。
   - 条件照 WordCraft 只对 `all(target_arch = "wasm32", target_os = "linux")` 生效，改依赖只改 target 条件；除接 `craft-dialogs` 那一处外不改锁文件（构建带 `--locked`）。
   - `craft-dialogs` 不在 GridCraft 的 `Cargo.lock` 里（报告 1.3），而 `build-craft.sh` 先 `cargo fetch --locked`、`cargo vendor`，后打工作区补丁：
     要接它，须让脚本支持在取依赖之前改清单与锁文件（第三处泛化，WordCraft 的配方不受影响），并核对它在 `8fa4db64` 上带进的新 crate
     与许可；`wordcraft-craft-dialogs.patch` 先 `--dry-run --fuzz=0` 试，打不上就另写一条 GridCraft 的 vendor 补丁，不改 WordCraft 那条。
     带进的新 crate 多，或那条 vendor 补丁在这个提交上要大改时，改为在 `crates/ui-egui/src/dialogs/` 自写轻量的选择框（不动锁文件，
     也就不要第三处泛化）。选哪条路，把两边的改动量与理由写进回报。
   - 内置选择框在原生版上也能用环境变量选用（照 `WORDCRAFT_FILE_DIALOG=builtin`），WALI 上总是用它。
4. **不靠工具链的验证**（都留证据，日志与截图的位置写进回报）：
   - 在钉住提交的干净检出上照 `build-craft.sh` 的真实顺序（`cargo vendor --locked --versioned-dirs`、`patch-craft-platform.sh`、
     `patch-rustix.sh --vendor`、内置的 vendor 补丁、工作区补丁、配方的 vendor 补丁）把全部补丁以 `--fuzz=0` 打上，记下偏移。
   - 打完补丁的原生 Linux 版能编、能跑：无头 Wayland 合成器加软件渲染（如 sway 的 headless 后端，要有 data-control 剪贴板）下启动，
     `LANG=zh_CN.UTF-8` 看中文界面；经新的选择框走菜单的打开、另存、导出（选择框几步用合成器的虚拟输入，不用 `--control`），
     剪贴板进出、单元格编辑与公式后保存，再用 `gridcraft-cli cat --formulas`、`check --json` 核对。截图放 `docs/`（照 `gridcraft-native-zh.png`）。
   - 用钉住的 nightly（2026-11-17，`rustc -V` 应为 `5df8c02af`，带 rust-src 并打上 `patches/rust-std-*.patch`）在 `CRAFT_ACTION=prepare` 备好的
     树里，对 `wasm32-wali-linux-musl` 手动跑 `cargo check --offline --locked --config .cargo/wali-vendor.toml -p gridcraft -p gridcraft-cli
     --target wasm32-wali-linux-musl -Zbuild-std=std,panic_abort --release`（脚本的 check 要工作站的 `libEGL.a`，走不到），把 cfg 分支上的
     编译错误清掉；构建脚本缺 C 工具链或系统库就写明卡在哪个 crate、哪一步。
   - 照报告 2.2 全量排查补丁后的工作区与 vendor 树（含 craft-libs 多出的 654 个提交）里还会起子进程的地方（`Command::new`、`posix_spawn`、
     `fork`），目标是桌面版与 CLI 都不导入 `wali.SYS_fork`、不过 Asyncify。
5. **测试**（照 WordCraft 写，程序包里没有 `gridcraft*.wasm` 时跳过并写明原因；第二段由工作站跑、回头再修）：
   - 登记：`tools/userland.mjs`、`tools/mkrootfs.mjs` 的 `NAMED_ONLY`、`WANTS`（字体层 `fonts-noto-sans-sc`、`fonts-office`，不要 fontconfig 的
     `foot-data`），桌面条目 `tools/toolchain/desktop/gridcraft.desktop` 与 `desktop.mjs` 的上游图标；`rootfs.test.ts` 加一例（假文件，本段就能跑）。
   - Node 集成（`tests/integration/gridcraft.test.ts` 与共用的 `gridcraft-cases.ts`）：CLI 生成示例表并导出、公式核对、xlsx 往返；桌面版在 Node 下报没有 GPU 并退出。
   - 浏览器步骤（`tests/e2e/steps/99-display-gridcraft.mjs`）：启动、中文界面、经选择框打开与另存、剪贴板，用 agent 的桌面工具截图与输入，CLI 核对。
   - 新测试文件按 testing.md“选择的规则”需要时加进 `scripts/regress-plan.ts` 的 `RULES`；本段跑 `npm run regress`（按改动）全绿。
6. **文档**：toolchain-rust.md 加 GridCraft 一节（配方、各补丁改什么、与 WordCraft 的差别、本段的验证）；third-party-programs.md 在
   “下一个带程序包的版本要加的”加条目（许可引 `LICENSE-MIT`、`NOTICE`、`assets/app-icon/LICENSE.txt` 原文；`components.tsv` 等发版输入留给第二段）；
   status.md 那条改成进行中；gridcraft-explore.md 保留，结论变了的地方（选择框方案、验证结果）更新；`tools/toolchain/rust/AGENTS.md` 同步。

## 不做

- 不实编盒里的版本，不进程序包，不发版；不改 h5box 的 `src/`（合成器或内核的问题只记录，给最小复现）；不动 WordCraft 的补丁与配方的行为。

## 交付

- **分支与提交**：从最新的 `main` 开 `gridcraft-port`；格式照 CLAUDE.md（中文 `type:简短说明`，下面每行 `- 描述`）；配方与脚本、每条补丁、测试、
  文档分开提交。
- **回报**：每条补丁改了什么、行数；补丁打上的记录与偏移；原生版验证的结果与截图位置；对盒里目标的 `cargo check` 走到哪；还可能起子进程的地方；
  WordCraft 不变的证据；预计第二段会碰到的问题；要主会话或项目所有者定的事。

## 交付之后（第二段，不在本段）

- 主会话派人在工作站照配方实编（`build-craft.sh craft/gridcraft.env`、`prepare-wasm.mjs`），核 import 表与体积、跑本段写好的测试，
  连同报告 6.4 的 8 项待实编确认的结果转回本分支修；之后进程序包与发版输入。

## 规矩

- 许可与隐私：第三方的东西先读许可原文、引原文；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
- 上游源码不入库，只入补丁与配方；先减后增，与 WordCraft 共用的（vendor 补丁、平台脚本、静态链接）不另写一套。
