# 任务书：eframe 走 h5box-wgpu（WebGPU）

> 2026-11-26 写，交给接手的人独立完成。做完后把结果并进 [toolchain-rust.md](../toolchain-rust.md)、[webgpu.md](../webgpu.md)，删掉这份文件。

## 目标

让 eframe 0.37 的 wgpu 渲染器（egui-wgpu）经 h5box-wgpu 落到浏览器的 WebGPU。

- egui 示例（`tools/toolchain/rust/egui-demo/`）加第三种编法：只走 WebGPU，程序里没有 wgpu-core、wgpu-hal、naga。
- 视结果加第四种：先走 WebGPU，拿不到 adapter 时退回 GL。
- 量体积和每帧，和现有的 glow、wgpu（gles 后端）两种并列，给出 eframe 程序该默认用哪种的建议。

为什么做：

- 现在 egui 的 wgpu 版走 wgpu 的 gles 后端，预处理后 11.6 MB（gzip 3.9 MB），比 glow 版的 7.9 MB（2.7 MB）大，每帧 GPU Worker 也更忙。
- wgpu 三角形只走 WebGPU 时，预处理后 2.9 MB，不到 gles 版 6.6 MB 的一半，每帧命令也少得多（webgpu.md“Rust：wgpu”的数字）。
  egui 照样做，很可能比 glow 版还小、还快。
- WordCraft 等 ArtCraft 家的应用默认用 eframe 的 wgpu 渲染器。这条路走通了，它们就能留着 wgpu 渲染器，又不带 wgpu-core、naga。
  WordCraft 另有人在做（[wordcraft.md](wordcraft.md)），这次不动它。

## 现状

- **h5box-wgpu**：wgpu 30.0.2 的自定义后端，在 `tools/toolchain/rust/h5box-wgpu/`，提供 `h5box_wgpu::instance()`、`pick()`、
  `why_no_adapter()`。构建上有 `patch-wasm-linux.sh --webgpu-only`，以及 `build-wgpu-rs.sh` 里只走 WebGPU 的编法：wgpu 只改 send_sync，
  链 libwebgpu，crate 清单里出现 wgpu-core、wgpu-hal、naga 就算失败。
- **egui 示例**：`build-egui.sh` 按特性把同一份 eframe 示例编成 glow 与 wgpu 两种。eframe 0.37 用 winit 0.30.13，rustix 0.38 带 WALI 补丁。
  wgpu 那种开 eframe 的 `wgpu_no_default_features`，wgpu 只开 GL 后端。两种都过了门槛（testing.md 的 5a0deae 一行）。
- **静态链接**：`static-dl.sh` 里的 `static_dl`、`static_dl_link` 由 wgpu 和 egui 两个构建共用，按程序挑要链的库。
- **接口**：egui-wgpu 0.37 有 `WgpuSetup::Existing(WgpuSetupExisting { instance, adapter, device, queue })`，可以把现成的实例和设备
  交给 eframe。eframe 自己再用这个实例给窗口建表面。
- **基线**：上面这些合到 main 的提交是 82e8dfa。它的门槛还在工作站上跑，过了 main 就是它。现在先从开发分支 `claude/dreamy-fermat-l735gw`
  的最新提交开工（82e8dfa 加上这份任务书），main 更新后再合进来。

## 先读

- `CLAUDE.md`、`AGENTS.md`、`tools/toolchain/rust/AGENTS.md`。
- [webgpu.md](../webgpu.md)：“Rust：wgpu”（h5box-wgpu 的做法、数字、限制）与“eframe 0.37 第 4 项”。
- [toolchain-rust.md](../toolchain-rust.md)：“eframe 与 winit 0.30”和 wgpu 的几节。
- `build-egui.sh`、`build-wgpu-rs.sh`、`static-dl.sh`、`egui-demo/src/main.rs`，以及 `wgpu-rs-triangle/src/main.rs` 里 `pick` 的用法。
- [testing.md](../testing.md)：`99-display-egui`、`99-display-wgpu-rs` 两个步骤，以及门槛的规矩。

## 要做的

1. **示例**：egui-demo 加一个特性（名字自定，例如 `webgpu`）。
   - 起动时用 h5box-wgpu 取 adapter，建 device、queue，经 `WgpuSetup::Existing` 交给 eframe。
   - 第四种（同时开 GL）：拿不到 adapter 时，退回 eframe 自己建的 GL（`WgpuSetup::CreateNew`，后端只开 GL）。EGL 的 adapter 要和窗口的
     表面配，所以 GL 这条走 eframe 原来的路，不要先自己取。
   - stderr 说走了哪条，说法同 `h5box_wgpu::pick`。
   - 读回（`--frames N`）、缩放、关窗、静止时不重画，都要和另两种一样。
2. **构建**：`build-egui.sh` 加这一种（或两种）。
   - 只走 WebGPU 的：用 `--webgpu-only` 改 wgpu，链 libwebgpu，不链 EGL、GLES。`static_dl` 只给它要的库。
   - 编完检查 crate 清单，里面不得有 wgpu-core、wgpu-hal、naga。
   - 现有两种的产物要逐字节不变。
3. **缺口**：h5box-wgpu 若缺 egui-wgpu 要用的东西（表面的格式与 alpha 模式、缩放时重配、读回、多个视口等），补在 h5box-wgpu 里，
   写明。不动 libwebgpu、GPU Worker 的执行端；真要动，先停下来说明。
4. **测试**
   - `99-display-egui.mjs` 加 WebGPU 的那种。Chromium 由步骤自己起带开关的浏览器（开关同 `99-display-wgpu-rs`），在页面和 frame 里
     核对：画面与读回的像素、按钮、文本、缩放、中文组字、剪贴板、关窗。
   - 没有 WebGPU adapter 的地方（Firefox、WebKit、Node）：只走 WebGPU 的那种打出原因、以 3 退出、不挂住；第四种退回 GL，画对。
   - 集成测试 `egui.test.ts` 加 Node 上的退出。
5. **数字**：口径同 webgpu.md“eframe 0.37 第 4 项”，各种并列。
   - 体积：链接产物、预处理后、gzip -9。
   - 首帧；每帧的进程 CPU、GPU Worker 执行命令的时间、命令数；静止时的呈现次数。
   - 给出建议：eframe 程序默认用 glow、只走 WebGPU，还是 WebGPU 加 GL。要写清楚“只在有 WebGPU adapter 的浏览器上能画”
     （webgpu.md 的取舍 7）对这个建议的影响。

## 不做

- 不改 WordCraft 和它的任务书。结论写进手册，WordCraft 那边自己决定用哪种。
- wali-musl 的 `syscall()` 改动，以及去掉 Asyncify。
- egui 的完整演示 `egui_demo_app`、真 GPU 上的测量。

## 验收

1. **画得出**：在工作站的 Chromium 153 上（带开关），WebGPU 那种在页面和 frame 里画对：截图、读回的像素都核对，按键、组字、剪贴板、
   缩放、关窗都通过。
2. **没有 adapter**：Firefox、WebKit、Node 上照上面“测试”一条的说法退出或退回，不挂住。
3. **不带 wgpu 本体**：只走 WebGPU 的那种，crate 清单里没有 wgpu-core、wgpu-hal、naga。
4. **数字表**：写进 webgpu.md，附建议。
5. **不退步**：glow、wgpu（gles）两种 egui 示例和 `wgpu-rs-*` 四个程序的产物逐字节不变；现有的步骤和集成测试照旧通过。

## 交付

- **提交**：在自己的分支上提交，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。
- **门槛**：合入 main 要过 testing.md 的门槛，即在工作站上 `npm run regress`（按改动），Node、Chromium、Firefox 全绿。程序包里换了或加了
  程序时，在 `affected` 的计划上加跑用到它的文件（`--plan-file`），不跑 `full`。程序包用工作站上的一个新包（`w10/apps-<名>.tgz`，不覆盖
  已有的）。
- **连不上工作站时**：做到能做的，照上次那样写清楚哪些没做，由主会话编包、核对画图、过门槛、合入。
- **文档**：toolchain-rust.md 写编法；webgpu.md 写结果、数字和建议；status.md 改相应的行；testing.md 记门槛；目录有变就改 AGENTS.md。
  最后删掉这份任务书。
- **回报**：一段结论（能不能用、建议哪种、限制、没做的），加上数字表。

## 工作站与规矩

- **在哪里做**：编译和浏览器回归在工作站上做（AGENTS.md“项目记忆”的环境一条）。
  - 一切放在 `~/h5box-toolchain/` 里，Docker 的名字以 `h5box-` 开头。另起自己的目录，不动别人的目录、`h5box-demo` 容器和已有的程序包。
  - 工作站同时有别的会话在用。吃 CPU 的命令经 `w11-regress/with-lock.mjs` 排队，合计最多 16 个线程（0–15 号）。临时文件和大文件用完就删。
- **云端容器**：Playwright 带的 Chromium 158 上 WebGPU 画不上页面（webgpu.md“限制”），画图只能在工作站上核对。
- **工具链镜像**：Rust 用 `h5box-toolchain-rust:g14`。
- **许可与隐私**：新链进来的 crate 要宽松许可，逐个读 LICENSE 原文；不用 BrowserPod 的代码或资源；文档与提交里不写个人信息。
