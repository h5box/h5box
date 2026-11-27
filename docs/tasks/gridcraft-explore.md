# 任务书：GridCraft（表格）进盒子的探索

> 2026-11-27 写，交给接手的人独立完成（不连工作站）。这一件是探索：结论是“能不能、改多少、值不值”和一份移植方案，
> 不在盒里编、不进程序包。做完把结论写进 [toolchain-rust.md](../toolchain-rust.md)“ArtCraft 应用”（或一份新文档，
> 从那里链过去）与 [status.md](../status.md)，删掉这份文件。

## 背景

- 同一家的 WordCraft（文字处理）已经进了盒：原生桌面版（eframe 0.37、Glow 绘制）经 h5box 的 Wayland 合成器与 GPU Worker
  跑在浏览器里，另有 CLI 在 Node 测试里用。配方 `tools/toolchain/rust/craft/wordcraft.env`、`tools/toolchain/rust/build-craft.sh`，
  补丁在 `tools/toolchain/rust/patches/`（`wordcraft-*.patch`、`craft-*.patch`），平台适配在 `patch-craft-platform.sh`、
  `patch-wasm-linux.sh`、`patch-rustix.sh`。碰过的问题与做法见 toolchain-rust.md“ArtCraft 应用”及其后各节、
  [wordcraft-size.md](../wordcraft-size.md)（体积）、[third-party-programs.md](../third-party-programs.md)（程序包与许可的记法）。
- GridCraft 是同一家的表格程序（GitHub 上 storytold 名下的仓库 sheetcraft）。按 toolchain-rust.md 的记录，它也是 eframe 0.37，
  winit 分叉与 WordCraft 同一个提交，egui 分叉和 craft-libs 各钉各的提交。
- 盒里的程序用工作站上的工具链镜像编（`h5box-toolchain-rust:sc1`，LLVM 23 加 wali-musl），这台机器编不了；在盒里试编由主会话
  在工作站照你的配方草稿做，报错转给你。

## 要做的

1. **源码与锁文件**：版本与提交；许可（引许可文件的原文）。把 `Cargo.lock` 与 WordCraft 0.18.1 的对比：共用的；版本或提交不同的
   （egui 分叉、craft-libs 差在哪，WordCraft 打在它们上面的补丁还能不能用）；GridCraft 独有的 crate。独有的逐个看在 wasm32 Linux
   （WALI）上的风险：起子进程、线程、mmap、文件监视、动态装载、少见的系统调用、`getrandom` 一类，对照 WordCraft 碰到过的那些。
2. **与宿主打交道的地方**：文件对话框、剪贴板、打印、字体、翻译（有没有简体中文）、桌面服务（`xdg-open`、`gsettings` 一类）、
   自动保存、多窗口。哪些 WordCraft 的补丁能直接用，哪些要新写，各要改什么。
3. **功能与格式**：xlsx、csv 的读写用什么库，公式引擎，图表；有没有 CLI（有的话 Node 测试能直接用它核对保存的文件）。
4. **原生版跑一遍**：在自己的机器上编、跑 Linux 原生版（不进盒），看功能、打开与保存，量启动时间与内存作参照，截图留证。
5. **两条路比一比**：一是照 WordCraft 编原生桌面版进盒（Wayland 窗口，agent 的桌面工具截得到、操作得了）；二是官方网页版（有的话）
   做成应用包（不用移植 Rust，但网页窗口的截图与合成输入还没做，见 app-packages.md“分步”）。各自的工作量、体积、能力差别。
6. **移植方案**：配方草稿（`gridcraft.env` 的样子：钉住的提交、要打的补丁清单与每条改什么）、预计的体积（参照 WordCraft 的分段）、
   风险与工作量估计；写明哪些要在工作站上编了才知道。

## 不做

- 不在盒里编，不进程序包，不改 h5box 自己的代码：这些等探索的结论出来，项目所有者定了再说。

## 交付

- **提交**：从最新的 `main` 开分支，文档（中文）与配方草稿（放进 `tools/toolchain/rust/craft/`，不接进构建）；格式照 CLAUDE.md
  （中文 `type:说明`，下面每行 `- 描述`）。
- **回报**：能不能、要改多少、两条路怎么选的建议、风险；配方草稿在哪。

## 规矩

- 许可与隐私：第三方的许可引原文；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
