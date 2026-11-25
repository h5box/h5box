# 任务书：egui（eframe）的程序在盒里跑

> 2026-11-26 写，交给接手的人独立完成。做完后把结果并进 [toolchain-rust.md](../toolchain-rust.md)、[webgpu.md](../webgpu.md) 等手册，删掉这份
> 文件。webgpu.md 里把这件事记作图形界面三期第 3 步的“第 4 项”。

## 目标

让用 eframe 0.37（egui 的应用框架）写的原生程序编成 `wasm32-wali-linux-musl`，在盒里的 Wayland 窗口里跑：画得出来，能点、能打字，
中文能显示、能输入，剪贴板通。eframe 的两种渲染器都试：glow（egui_glow 加 glutin，经 EGL、OpenGL ES 到 WebGL 2）与 wgpu（egui-wgpu
加 wgpu 30 的 gles 后端，同 `wgpu-rs-triangle`）。量体积与每帧，给出默认用哪个的建议。

为什么：egui 是 Rust 里最常用的界面库之一，很多现成的程序建在 eframe 上。现在盒里的 Rust 程序只能直接用 wgpu 加 winit 0.31 画图。
项目所有者的取舍是图形界面重性能与体积。

## 卡在哪里

- eframe 0.37.0、egui-winit 0.37.0、egui-wgpu 0.37.0 都钉在 winit 0.30.13。截至 2026-11-26，crates.io 上最新的 eframe 是 0.37.0，winit 0.31
  还是 0.31.0-beta.4，没有建在 0.31 上的 eframe 发布。
- winit 0.30.13 直接依赖 rustix 0.38.4，还经 calloop 0.13、sctk 0.19.2 用它。
- 我们的 `tools/toolchain/rust/patch-rustix.sh` 只会改 rustix 1.1。rustix 0.38.x（和 1.0.x）的 libc 后端到处用 linux-raw-sys 的类型（各约
  30 个编译错误），要给 linux-raw-sys 真加一个 wasm32 的架构才行（[toolchain-rust.md](../toolchain-rust.md)“第三方 crate”的 rustix 一段）。
- eframe、egui-winit、egui-wgpu、egui_glow、glutin、glutin-winit、winit 0.30 等 crate 很可能把一切 wasm32 当成网页（选 wasm-bindgen、web-sys
  的那份），要像 `patch-wasm-linux.sh` 对 wgpu、winit 0.31 做的那样改条件编译。

## 已经有的

- `wgpu-rs-triangle`（wgpu 30 加 winit 0.31 的 Wayland 后端，gles 后端）在 Chromium、Firefox 上画对。`patch-wasm-linux.sh` 把 crate 的 wasm32
  条件改成“wasm32 且不是 Linux”；`static-dl.c` 让 libEGL、libwayland-client、libwayland-egl、libxkbcommon 静态链进，它们的 `dlopen` 由表回答。
- 显示一侧（[display.md](../display.md)）：`zwp_text_input_v3`（输入法）、`wl_data_device_manager` 与 primary selection（剪贴板）、
  `zxdg_decoration_manager_v1`（窗口框由外壳画）、`wp_cursor_shape_v1`、`wp_fractional_scale_v1`、`wp_viewporter`、`xdg_activation_v1`。
- 盒里的 CJK 字体层（[images.md](../images.md)“CJK 字体层”）：Noto Sans SC，带 fontconfig 的配置与缓存，打镜像时点名才进。
- 网页版 egui 的体积可作对照（[gui.md](../gui.md)）：`eframe_template` 的 wasm 7.4 MiB（gzip 3.0 MiB），完整演示 11.5 MiB（4.4 MiB）。

## 先读

- `CLAUDE.md`、`AGENTS.md`：约定、目录、约束；工作站怎么用，在 AGENTS.md“项目记忆”的环境一条。
- [toolchain-rust.md](../toolchain-rust.md)：整篇，尤其“wgpu 与 winit”“第三方 crate”与“坑”。
- [webgpu.md](../webgpu.md)“Rust：wgpu”：“wgpu 与 winit 在 wasm32 的 Linux 上”“EGL 等库：静态链接，不用侧模块”“限制”“数字”。
- [display.md](../display.md)：“OpenGL ES 的窗口”“剪贴板”“键盘”“输入法”“子表面与光标”“分数缩放”。
- [testing.md](../testing.md)：门槛、按改动选测试的规则、在工作站上跑回归。

## 路子

先用最小的原型验证，选定一条，理由写进 toolchain-rust.md。开工前先看一眼 crates.io 与 egui 的仓库：如果 eframe 已经有建在 winit 0.31 上的
发布，就直接用它（只改条件编译），下面三条都不用走。

1. **让 rustix 0.38 能用**（推荐）：给 rustix 0.38 用的 linux-raw-sys 0.4.x 加一个 wasm32（WALI）的架构模块。WALI 用 x86-64 的结构体布局与
   内核头（[toolchain.md](../toolchain.md)：取 x86 的 `asm/`，`long` 64 位、指针 32 位），以 x86_64 的模块为底改出来；仿照 `rustix-check/` 建一个
   测试工程，核对结果与真实 Linux 上的期望一致。再让 `patch-rustix.sh` 也认 0.38，1.1 的那条路保持不变。好处不止 egui：所有还停在 rustix
   0.38 上的 crate（terminal_size 0.3、tempfile 3.20 之前的版本等）都能编了。
2. **给 winit 0.30.13 换依赖**：把 calloop、sctk 等升到用 rustix 1.x 的版本（API 有改动），以 `[patch.crates-io]` 用改过的 winit 0.30。改动面大、
   要长期维护，第一条走不通时再考虑。
3. **不用 eframe**：自己写 egui 接 winit 0.31 的那一层（代替 egui-winit），配 egui-wgpu 或 egui_glow 的渲染器。现成的 eframe 程序跑不了，
   只作最后的退路。

## 要做的

1. **最小示例**：在 `tools/toolchain/rust/` 下建一个 eframe 程序（名字自定）：一个标签、一个按钮、一个文本框、一个滑条、一段中文。
   带 `--frames N`：画 N 帧后打出几个固定位置的像素再退出，供测试核对；点按钮、改文本框后把状态打到 stdout，供测试读。
2. **eframe 的特性**：`default-features = false`，开 `default_fonts`、`wayland`、`clipboard` 与渲染器（`glow` 或 `wgpu`）；不开 `x11`、
   `accesskit`（读屏器走 D-Bus，盒里没有）、`links`（开浏览器）、`web_screen_reader`；winit 不开 `wayland-csd-adwaita`（外壳画窗口框）。
3. **两种渲染器都编出来**：glow（egui_glow 0.37、glutin 0.32.3、glutin-winit 0.5.0、glow 0.17；glutin 会 `dlopen` libEGL，由 `static-dl.c`
   的表答）与 wgpu（egui-wgpu 0.37 用 wgpu 30，同 `wgpu-rs-triangle` 的 gles 后端）。
4. **中文**：先试 eframe 的 `system_fonts` 特性（egui_system_font_provider 0.37 经 fontique 0.11 找系统字体，Linux 上靠 fontconfig；它是链
   libfontconfig 还是自己读配置与缓存，要看源码，要链就静态链进、加进 static-dl 的表）；不行就在示例里用 `FontDefinitions` 读字体文件。
   输入走盒里的输入法（`zwp_text_input_v3`）。
5. **构建**：照 `build-wgpu-rs.sh` 写 `build-egui.sh`（或扩展它），`crates.txt` 列出链进去的 crate 与许可；预处理照旧用 `tools/prepare-wasm.mjs`。
   `patch-wasm-linux.sh` 默认的那张 crate 表不改（现有构建的产物要不变），egui 要的 crate 用参数传或另起一张表，自定。
6. **可选**：egui 自己的完整演示 `egui_demo_app` 跑一下，量体积与每帧。

## 不做

- 改 wali-musl 的 `syscall()`（去掉 Rust 程序的 Asyncify 要靠它）：项目所有者 11-26 已同意，另外做，会换工具链镜像。这里照旧用
  现在的镜像、照旧过 Asyncify（预处理后大约大 22%），数字照实写；换了镜像以后重编、重量一次。
- wgpu 的自定义后端：另一份任务书 [wgpu-custom-backend.md](wgpu-custom-backend.md) 在做；做好以后 egui-wgpu 可以换上它，不在这里做。
- x11、读屏器、开浏览器链接。拖文件进窗口能顺带测就测，不要求。
- 不动 GLES、WebGPU 的执行端和显示一侧的协议实现；真有缺口，先停下来说明。

## 验收

1. **画得出**：glow 与 wgpu 两种渲染器的示例，在 Chromium、Firefox 上（页面与 frame 两种）都画出窗口：页面上与 `box.display.screenshot()`
   里的像素对，`--frames` 打出的像素对，关窗口后正常退出。
2. **输入**：步骤里点按钮后状态变了；往文本框里打英文与中文（中文照 `tests/e2e/steps/99-display-ime.mjs` 的做法走输入法），读回的内容对；
   改窗口大小后重画对。
3. **中文显示**：中文那段画出来是字，不是方块（截图核对那块区域）。
4. **剪贴板**：从 egui 的文本框复制，嵌入方读得到；从嵌入方粘贴进文本框也对（测法照 display.md“剪贴板”）。
5. **没有 GPU 的地方**：WebKit（Worker 里没有 WebGL 2）与 Node（没有 `/dev/gpu`）上程序打出原因、以非 0 退出，不挂住（同 `tests/integration/wgpu-rs.test.ts`）。
6. **数字**（工作站，机器空闲；口径同 webgpu.md“数字”）：两种渲染器的体积（链接产物、预处理后、gzip -9）、起动到第一帧、静止时与连续重画时
   每帧进程一侧的 CPU 与 GPU Worker 执行命令的时间，与 `wgpu-rs-triangle` 并列，再与网页版 egui 的体积比。
7. **不退步**：`rustix-check`、rg、fd、`wgpu-rs-triangle` 用改过的脚本重编，产物与现在逐字节相同（变了就说明为什么）；现有的 GL、WebGPU、
   wgpu-rs 步骤与集成测试照旧通过。

## 交付

- 在自己的分支上提交，格式照 CLAUDE.md（中文 `type:说明`，下面每行 `- 描述`）。合入 `main` 前过 testing.md 的门槛：`npm run regress`
  （按改动）在 Node、Chromium、Firefox 全绿；程序包里换了或加了程序时，在 `affected` 的计划上加跑用到它的文件（`--plan-file`），不跑 `full`；
  WebKit 只作记录。失败先归类，只有 testing.md 列为已知偶发的才能单独复跑。
- 程序包：新程序放进工作站上的一个新包（`w10/apps-<名>.tgz`，不覆盖已有的），并在 [third-party-programs.md](../third-party-programs.md)
  “下一个带程序包的版本要加的（未发布）”一节写清。新程序在 `tools/mkrootfs.mjs` 的 `NAMED_ONLY`（只在点名时进镜像）、
  `tools/release/components.tsv`、`tools/toolchain/desktop/` 各加一条。
- 文档：toolchain-rust.md 写编法、rustix 0.38 的做法与坑；webgpu.md“Rust：wgpu”的“限制”与 gui.md 里 egui 的那几处改成现状；status.md 加一行；
  testing.md 记门槛；目录有变就改 AGENTS.md。最后删掉这份任务书。
- 回报：一段结论（能不能用、选了哪条路、两种渲染器的取舍、限制、没做的）加上数字表。

## 工作站与规矩

- 编译和浏览器回归在工作站上做（AGENTS.md“项目记忆”的环境一条）：一切放在 `~/h5box-toolchain/` 里和以 `h5box-` 开头的 Docker 里，另起
  自己的目录，不动别人的目录、`h5box-demo` 容器和已有的程序包；吃 CPU 的命令经 `w11-regress/with-lock.mjs` 排队，合计最多 16 个线程
  （0–15 号）；临时文件和大文件用完就删。
- 工具链镜像：Rust 用 `h5box-toolchain-rust:g14`（以 `h5box-toolchain:g12` 为底）；在自己的机器上就照 toolchain.md、toolchain-rust.md，用仓库里的
  Dockerfile 建。
- 许可：项目是 Apache-2.0；新链进来的 crate 要宽松许可，逐个读 LICENSE 原文；改过的第三方 crate 照原许可保留版权声明，在 `NOTICE` 记来源。
  不用 BrowserPod 的代码或资源。文档与提交里不写个人信息。
