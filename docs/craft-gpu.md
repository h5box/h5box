# PhotoCraft / CADCraft / SolidCraft 显卡摸底

> 状态：2026-12-07。PhotoCraft 0.23.1、CADCraft 0.21.0、SolidCraft 0.57.0 三个程序均已完成源码清单、盒内实测与对照结论。
> 渲染通路、WebGPU/GLES 限制与量法见 [webgpu.md](webgpu.md) 与 [gui.md](gui.md)，本文不重复；原型配方与脚本在 [`prototypes/craft-gpu/`](../prototypes/craft-gpu/README.md)。

## 1. PhotoCraft 0.23.1

- 上游：`https://github.com/storytold/photocraft`，标签 `v0.23.1`，提交 `45066c48292e92229ada3459a83453439514c83d`（`MIT OR Apache-2.0`）。
- 图形栈：crates.io 原版 `wgpu` / `wgpu-core` / `wgpu-hal` / `naga` **30.0.1**（未魔改），`storytold/egui@6d518fc7`（`eframe`/`egui-wgpu` 0.37.0），`storytold/winit@a517b384`（0.30.13）。
- Adapter / Device 选择（`apps/photocraft/src/gpu_startup.rs`、`crates/ui-egui/src/canvas/gpu_canvas/setup.rs`）：
  - `required_features`：仅当 `adapter.features()` 同时含 `TIMESTAMP_QUERY | TIMESTAMP_QUERY_INSIDE_ENCODERS`（且未设 `PHOTOCRAFT_NO_GPU_TIMING`）时请求，否则为空；WebGPU（`h5box-wgpu`）与 WebGL 2 均无 `TIMESTAMP_QUERY_INSIDE_ENCODERS`，自动降为空，无校验错误。
  - `required_limits`：GL 后端取 `Limits::downlevel_webgl2_defaults()`，其余取 `Limits::default()`，均经 `.or_worse_values_from(&supported)` 裁到 adapter 上限，再放宽 `max_texture_dimension_2d` 与 `max_buffer_size` 到 adapter 实值。
  - **关键默认保护**：桌面版在 `apps/photocraft/src/main.rs`、`crates/ui-egui/src/canvas/gpu_canvas.rs` 与 `crates/ui-egui/src/dialogs/camera_raw_gpu.rs` 三处遇到 `adapter.get_info().device_type == DeviceType::Cpu` 时，会跳过 GPU 画布、GPU 合成器与 Camera Raw GPU 显影，退回 CPU 合成（窗口本身仍由 `eframe`/wgpu 呈现）。无头浏览器软件渲染（SwiftShader、llvmpipe）下均命中此保护；网页版 `apps/photocraft-web` 不做此判断。正式移植时若面向真实 GPU 用户可保留默认，自动化测试用环境变量放行。
- 计算管线 / 原生特性：**全仓 0 个 compute shader、0 个 storage buffer、0 个 storage texture、0 处 MSAA（`sample_count = 1`）、0 项 WebGPU 核心外强制原生特性**（无 `POLYGON_MODE_LINE`、无 push constants / immediates）。连 Camera Raw 的局部拉普拉斯金字塔、引导滤波、分位数二分也是刻意按纯片元通道写的。

### 1.1 功能与显卡能力清单

| 功能 | 要不要计算着色器或原生特性 | WebGL 2 能不能画 | 有没有 CPU 退路 |
| --- | --- | --- | --- |
| 主界面与窗口（`eframe` / `egui-wgpu`） | 不要（纯顶点+片元，`Rgba8Unorm`/`Bgra8Unorm`） | 能 | 无（窗口需 wgpu adapter；WebKit 无 Worker WebGL 2/WebGPU 无法开窗） |
| GPU 文档画布（`gpu_canvas`：8-bit `Rgba8Unorm`、16/32-bit `Rgba16Float`、3D 显示 LUT、`Rgba32Float` 曲线经 `textureLoad` 采样） | 不要（纯片元，`textureLoad` 不要求 `FLOAT32_FILTERABLE`） | 能（h5box WebGL 2 已开 `EXT_color_buffer_float`/`half_float`） | 有（`PHOTOCRAFT_CPU_CANVAS`、软件渲染器、设备丢失、翻转/非方像素、超预算均退 CPU 画布） |
| GPU 图层合成、混合模式与调整图层（`compose.wgsl`，15 个片元核，`Rgba32Float` 或降级 `Rgba16Float` 累加） | 不要（纯片元） | 能（实测 Chromium 与 Firefox 均选 `Rgba32Float`，全部 15 核编译通过） | 有（完整 CPU 参考合成器 `photocraft-compose`；管线失败、超预算、Multichannel 等自动回退） |
| GPU 图层样式 / 效果贴图（阴影、发光、斜面、描边、光泽，`compose.wgsl` 9 个 map 核，渲染到 `R32Float`/`R16Float`） | 不要（纯片元） | 能（实测 Chromium 与 Firefox 均通过，Drop Shadow + Outer Glow 走 GPU） | 有（map 管线失败时置 `effect_maps = false`，仅含样式的文档退 CPU 合成） |
| Camera Raw 交互预览显影（`CameraRawDevelop`：23 趟片元通道，渲染 `Rgba32Float`/`R32Float`/`Rgba32Uint` + 同步 `map_async` 读回；Detail 与 Calibration 恒为 CPU） | 不要计算着色器或原生特性 | **现版本不能走 GPU（自动退 CPU）**：`camera_raw_tone.wgsl` 5 处 `select(vec4<u32>, ...)` 被 `naga 30.0.1` 译为 GLSL ES 3.00 不存在的 `mix(uvec4, uvec4, bvec4)`，管线编译失败 | 有（`photocraft_algo::camera_raw::develop`，自动无感回退；最终确认提交本就在 CPU 算） |
| 破坏性滤镜（模糊、锐化、液化、扭曲、风格化等，`crates/algo`） | 不要（100% CPU / Rayon） | 不涉及显卡 | 本身即 CPU |
| 合成 GPU 时间戳统计（`crates/gpu/src/timing.rs`） | 要原生 `TIMESTAMP_QUERY_INSIDE_ENCODERS` + `TIMESTAMP_QUERY` | 不能（按能力跳过，不报错） | 有（仅省略统计项，不影响渲染） |

### 1.2 盒内通路结论与 WebGL 2 差异

- **走得通的通路**：
  - **Chromium（带 WebGPU 开关）**：走 `h5box-wgpu`（`BrowserWebGpu`），UI、GPU 画布、`Rgba32Float` 合成器、图层样式与 Camera Raw GPU 23 趟显影**全部走通**。
  - **Chromium（无开关）与 Firefox 155（Xvfb）**：`h5box_wgpu::pick` 自动回退 `wgpu/gles`（WebGL 2），UI、GPU 画布、`Rgba32Float` 合成器、调整图层与图层样式**全部走通**。
  - **WebKit 26.6**：起不来（Worker 内既无 WebGPU 也无 WebGL 2，`libEGL` 报 `/dev/gpu: No such device`，`eframe` 报 `WGPU error: Failed to create surface for any enabled backend`）。
- **走 WebGL 2 少了什么**：
  - **零功能缺失**，仅 1 处 GPU 加速退回 CPU：`CameraRawDevelop` 交互预览因 `naga 30.0.1` 把 `camera_raw_tone.wgsl` 中 5 处 `vec4<u32>` 的 `select()` 译成 GLSL ES 3.00 不合法的 `mix(uvec4, uvec4, bvec4)`，在 Chromium GLES 与 Firefox GLES 上均报着色器编译错误并自动切回 CPU 显影（画面、直方图与操作完全正常；正式移植时把这 5 处改写为位/算术运算即可在 WebGL 2 上也恢复 GPU 显影）。
  - 其余差异是命令环开销：同一缩放平移场景下 WebGL 2 每帧发约 **3,330 条**命令（约 50 KB），是 WebGPU（**786 条**，约 21 KB）的 **4.2 倍**；叠加 3 个调整图层与图层样式时 WebGL 2 升至 5,466–10,721 条/帧，WebGPU 仅 1,136–1,143 条/帧。
- **盒内移植发现的两处额外点**：
  1. `crates/raster/src/memory/system.rs` 的 `cgroup_limits()` 在读不到 `/proc/self/cgroup` 时按 fail-closed 返回 `0 B` 空闲内存（h5box `procfs` 已有反映 2 GiB/上限的 `/proc/meminfo`，但无 `/proc/self/cgroup`），导致所有大于 0 字节的图片打开直接被拒；WALI 上让 `cgroup_limits` 返回 `NotConstrained` 即可。
  2. `build-craft.sh` 仅对精确目录 `rustix-1.1.6` 打 `rustix-1.1-wali-syscall.patch`，PhotoCraft 锁的是 `rustix-1.1.5`，原型脚本按 `rustix-1.1.*` 补上后干净通过；另需把 `sysinfo`、`mio`、`tokio` 加入 `patch-craft-platform.sh` 列表（`photocraft-automation` 带入 `tokio`/`mio`，`photocraft-raster` 带入 `sysinfo`）。

### 1.3 构建、体积与实测数字

构建环境：`h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5），16 核，`opt-level=z` + fat LTO + `codegen-units=1` + `+simd128`，普通依赖 **496** 个（0 个 `aws-lc-rs`、`ash`、`wasm-bindgen`）；`prepare-wasm.mjs` 不加 `-O`（同既有 Craft 程序），0 个 `wali.SYS_fork` 导入（不过 Asyncify）。

| 项 | 数值 |
| --- | --- |
| 干净全量构建耗时 / 峰值 RSS | **344.89 s**（5m 44s）/ **11.26 GiB**（11,810,944 KiB） |
| `prepare-wasm` 耗时 / 峰值 RSS / 循环插桩 | 13.21 s / 0.98 GiB（1,030,460 KiB）/ 63,157 循环 / 177 导入 |
| 链接原始 `.wasm` | **61,950,660 B（59.08 MiB）** |
| 预处理后 `.wasm` | **48,513,508 B（46.27 MiB）** |
| `gzip -n -9` | **19,746,507 B（18.83 MiB）** |

实测场景：打开上游 10.0 MP 实拍图 `docs/images/multi-channel-editing/great-wave.jpg`（3859×2594，2.35 MB；上游仓库无二进制 RAW 样例，用 Camera Raw 滤镜 `filter.cameraRaw` 实测完整的 23 趟 `CameraRawDevelop` 管线），缩放并 Space+拖拽平移约 4–5 秒，再叠加 3 个调整图层（Hue/Saturation、Levels、Color Balance）+ 图层样式（Drop Shadow + Outer Glow）并拖拽，最后打开 Camera Raw 滤镜并调整曝光/对比度/清晰度/自然饱和度。空闲主机（load 0.82），`PHOTOCRAFT_FORCE_GPU=1`，两遍交换次序（Chromium WebGPU ↔ Chromium GLES ↔ Firefox GLES）：

| 通路 | 状态 | 首帧 (ms) | 缩放平移帧间隔 (ms) | 进程 CPU (ms/帧) | GPU Worker 忙 (ms/帧) | 命令/帧 | 滤镜/样式 | Camera Raw 显影 | 峰值线性内存 (MiB) | 峰值线程 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | ---: | ---: |
| **Chromium 153 WebGPU**（SwiftShader） | 正常（默认走 CPU 画布，首帧 725.9 ms） | 848–1,190 | 46.45–49.27 | 10.87–12.06 | 0.53–0.54（异步） | 786–787 | GPU（`gpu-full`，1,136–1,143 cmds/帧） | **GPU**（4,321–4,704 ms） | 703–761 | 53–58 |
| **Chromium 153 GLES**（自动回退，ANGLE SwiftShader） | 正常（默认走 CPU 画布，首帧 752.8 ms） | 1,206–1,239 | 56.18–57.09 | 4.18–4.26 | 51.09–51.84 | 3,327–3,376 | GPU（`gpu-rect`，10,721 cmds/帧） | 退 CPU（372–400 ms，naga GLSL `mix(uvec4)` 错） | 717–722 | 27 |
| **Firefox 155 GLES**（Xvfb 自动回退，llvmpipe） | 正常 | 831–1,294 | 24.50–25.35 | 4.84–5.07 | 19.06–20.00 | 3,323–3,346 | GPU（`gpu-rect`，5,466–5,624 cmds/帧） | 退 CPU（5,654–5,768 ms，同上错） | 617–656 | 48–49 |
| **WebKit 26.6** | 起不来 | — | — | — | — | — | — | — | — | — |

> 注：WebGPU 路径 GPU Worker 仅做提交与异步等待，实际光栅化在 Chromium GPU 进程的 SwiftShader 上跑，故“GPU Worker 忙”显著低于 GLES 路径的同步执行时间；真实硬件 GPU 上 WebGPU 与 GLES 的帧间隔都会明显更低，但命令数 4× 的结构差异与 Camera Raw GLSL 编译差异在真实硬件上同样存在。

---

## 2. CADCraft 0.21.0

- 上游：`https://github.com/storytold/cadcraft`，标签 `v0.21.0`，提交 `8c0f7658a3cadea9c9b303bd1cc80b5108328bc6`（`MIT OR Apache-2.0`）。
- 图形栈：crates.io 原版 `wgpu` / `wgpu-core` / `wgpu-hal` / `naga` **30.0.1**（未魔改；`crates/ui-egui/Cargo.toml` 里的 `naga` 仅作 dev-dependency 用来在单测里验证 WGSL → GLSL ES 3.00），`storytold/egui@b9770908`（`eframe`/`egui-wgpu` 0.37.0），`storytold/winit@a517b384`（0.30.13），`storytold/craft-libs@8fa4db64`。
- **关键范围事实（三维视图）**：**CADCraft 0.21.0 尚未实现三维视图与三维相机**。`crates/ui-egui/src/viewcube.rs:9-11` 明写 *"CADCraft's model view is a 2D plan view: there is no view twist and no 3D view direction yet"*，`ROADMAP.md:82,140` 标注三维建模与渲染进度 2%（计划在 1.0 之后）。图纸里的三维图元（`Face3d`、`Polyline3d`、`Helix` 等）在 CPU 侧 `cadcraft-render` 投影到同一套二维 `DisplayList` 后绘制，故实测场景为 `examples/apartment.dxf` 的模型空间缩放平移 + 图纸空间 `Layout1` 多边形裁剪视口（`mview.polygonal`，用于验证 `Stencil8` 模板裁剪管线）。
- Adapter / Device 选择（`apps/cadcraft/src/main.rs:582-589`、`crates/ui-egui/src/gpu.rs`）：
  - `required_features`：空（沿用 `eframe` 默认）。
  - `required_limits`：沿用 `eframe` 默认（GL 后端用 `downlevel_webgl2_defaults`），仅把 `max_buffer_size` 提高到 `adapter.limits().max_buffer_size`。
  - **无 `DeviceType::Cpu` 拒用逻辑**：在 SwiftShader / llvmpipe 等软件渲染器下默认就会走 GPU 画布（`renderer: "gpu"`）。
  - **模板缓冲默认开启**：桌面版 `NativeOptions.stencil_buffer` 默认为 `8`（`CADCRAFT_STENCIL=0` 关闭），对应 `TextureFormat::Stencil8`；网页版 `apps/cadcraft-web/src/main.rs:201` 传 `stencil: None`。
- 计算管线 / 原生特性：**全仓 0 个 compute shader、0 个 storage buffer、0 个 storage texture、0 处浮点渲染目标、0 处 MSAA（`sample_count = 1`）、0 处时间戳查询、0 项 WebGPU 核心外原生特性**（`immediate_size: 0`，无 `POLYGON_MODE_LINE`）。整个 GPU 渲染器只有 `crates/ui-egui/src/gpu.rs:411-498` 一份 85 行 WGSL 着色器，只用顶点缓冲（`LineList`、`TriangleList`、实例化屏幕空间宽线/点四边形）+ 一个 80 字节 `uniform` 缓冲。

### 2.1 功能与显卡能力清单

| 功能 | 要不要计算着色器或原生特性 | WebGL 2 能不能画 | 有没有 CPU 退路 |
| --- | --- | --- | --- |
| 主界面与窗口（`eframe` / `egui-wgpu`） | 不要（但默认开 `stencil_buffer: 8` 踩 WebGL 2 模板纹理坑，见 2.2） | 关 `CADCRAFT_STENCIL=0` 后能（默认开会整窗空白） | 无（窗口需 wgpu adapter；WebKit 无法开窗） |
| 二维 GPU 画布（`gpu.rs`：细线、实心填充/擦除遮罩、实例化宽线与虚线、点标记） | 不要（仅顶点缓冲 + 80 B uniform） | 能（`CADCRAFT_STENCIL=0` 下完整走 GPU） | 有（不调 `app.set_wgpu` 时经 `canvas/draw.rs` 用 `egui::Painter` 全 CPU 绘制，网页版支持 `?cpu`） |
| 图纸空间非矩形裁剪视口（`Layout` + `mview.polygonal` / `vpclip`） | 不要（桌面版默认用 `Stencil8` 模板缓冲作实时 MSPACE 平移加速） | 关 `CADCRAFT_STENCIL=0` 后仍能正确裁剪（退回 CPU `PolyClip` 几何裁剪）；默认 `Stencil8` 会令整个 WebGL 2 FBO 不完整而黑/空白 | 有（静态显示与非实时重绘均由 `cadcraft_render::viewport_clip` 在 CPU 裁剪；无模板时仅激活 MSPACE 视口内实时平移失去零重建快捷路径，画面结果一致） |
| 无限线 / 射线 / 网格 / 光标十字 / 选择与夹点覆盖层 | 不要（直接由 `egui::Painter` 画） | 能 | 本身由 egui 绘制 |
| 打印预览 / 导出 PNG（`cadcraft-render::raster` / `ui.render`） | 不要（100% CPU `tiny-skia`） | 不涉及显卡 | 本身即 CPU |
| 三维视图 / 三维着色 | 0.21.0 尚未实现（三维图元在 CPU 投影为二维 `DisplayList`） | 同二维画布 | 同二维画布 |

### 2.2 盒内通路结论与 WebGL 2 差异

- **走得通的通路**：
  - **Chromium（带 WebGPU 开关）**：走 `h5box-wgpu`（`BrowserWebGpu`），**开箱即用**，模型空间与 `Layout1` 多边形裁剪视口的 `Stencil8` GPU 模板管线全部正常渲染。
  - **Chromium（无开关）与 Firefox 155（Xvfb）**：`h5box_wgpu::pick` 自动回退 `wgpu/gles`（WebGL 2），**但默认配置下整窗完全空白（无报错、无崩溃、所有绘制被静默丢弃）**；传入内置环境变量 **`CADCRAFT_STENCIL=0`** 后，Chromium GLES 与 Firefox GLES 均完整正常渲染（画布仍走 GPU）。
  - **WebKit 26.6**：起不来（同 PhotoCraft，`libEGL` 报 `/dev/gpu: No such device`，`eframe` 报 `FailedToCreateSurfaceForAnyBackend({})`）。
- **默认空白的精确根因与走 WebGL 2 少了什么**：
  - **根因**：CADCraft 桌面版向 `eframe` 要 `depth_buffer: 0, stencil_buffer: 8` → `egui-wgpu` 选 `TextureFormat::Stencil8` 并带 `RENDER_ATTACHMENT | TEXTURE_BINDING` 创建深度/模板纹理（`egui-wgpu-0.37.0/src/winit.rs:495-496`）→ `wgpu-hal/gles` 见含 `TEXTURE_BINDING` 便改走 `GL_TEXTURE_2D` 路径（`device.rs:882-927`），调用 `glTexStorage2D(..., GL_STENCIL_INDEX8, ...)`。WebGL 2 与 GLES 3.0 仅允许对 `GL_RENDERBUFFER` 用 `STENCIL_INDEX8`，不允许作为 `GL_TEXTURE_2D` 内部格式（`GL_INVALID_ENUM`），挂上未分配存储的纹理后 `draw_fbo` 不完整，导致包括整个 egui 界面在内的全部 draw call 被 WebGL 2 丢弃。
  - **正式移植解法**：① 走 GL 后端时设 `CADCRAFT_STENCIL=0`（与上游 `cadcraft-web` 传 `stencil: None` 一致）；或 ② 改为 `depth_buffer: 24, stencil_buffer: 8`（`Depth24PlusStencil8` → `GL_DEPTH24_STENCIL8`，WebGL 2 对 `GL_TEXTURE_2D` 原生支持），可在 WebGL 2 上同时保留 GPU 模板裁剪。
  - **关 `CADCRAFT_STENCIL=0` 后少了什么**：**零视觉功能缺失**。实测 `Layout1` 的五边形裁剪视口仍沿边界精确裁剪（由 CPU `cadcraft_render::viewport_clip` 完成）；仅在双击进入非矩形裁剪视口的 MSPACE 实时平移缩放时失去“不重建显示列表”的模板快捷路径（退回随视图重建 CPU 裁剪列表）。命令数差异仍明显：模型空间平移缩放时 GLES 为 **1,047–1,048 条/帧**，是 WebGPU（**273 条/帧**）的 **3.8 倍**。
- **盒内移植发现的两处额外点**：
  1. 根 `Cargo.toml` 声明了 `egui-wgpu = "0.37"`（开启默认特性），会导致即使 `apps/cadcraft` 切到 `eframe/wgpu_no_default_features` 仍被特征合并拉进 `wgpu/vulkan`（`ash`）；需改为 `default-features = false`。
  2. `craft-dwg-0.1.0/build.rs:9` 判 `arch == "wasm32"` 未排除 `os == "linux"`，会触发 `no_dwg_bridge` 与 `patch-craft-platform.sh` 改写的 `crates/io/src/lib.rs` 冲突；把条件收窄为 `arch == "wasm32" && os != "linux"` 即可。另 `apps/cadcraft` 的 `hidapi`（SpaceMouse）需对 WALI 条件禁用。

### 2.3 构建、体积与实测数字

构建环境同 PhotoCraft（`h5box-toolchain-rust:sc3`，16 核，`opt-level=z` + fat LTO + `codegen-units=1` + `+simd128`），普通依赖 **445** 个（0 个 `aws-lc-rs`、`ash`、`hidapi`、`wasm-bindgen`）；`prepare-wasm.mjs` 不加 `-O`，0 个 `wali.SYS_fork` 导入。

| 项 | 数值 |
| --- | --- |
| 干净全量构建耗时 / 峰值 RSS | **299.30 s**（4m 59s）/ **10.17 GiB**（10,666,036 KiB） |
| `prepare-wasm` 耗时 / 峰值 RSS / 循环插桩 | 11.55 s / 0.84 GiB（884,160 KiB）/ 53,268 循环 / 175 导入 |
| 链接原始 `.wasm` | **50,118,865 B（47.80 MiB）** |
| 预处理后 `.wasm` | **38,469,608 B（36.69 MiB）** |
| `gzip -n -9` | **14,451,326 B（13.78 MiB）** |

实测场景：打开上游示例图纸 `examples/apartment.dxf`（48.8 KB，331 个图元），在模型空间滚轮缩放并中键拖拽平移约 4–5 秒，再切到图纸空间 `Layout1` 并经控制口执行 `mview.polygonal` 新建五边形裁剪视口与平移验证裁剪效果。空闲主机（load 0.79），两遍交换次序（WebGPU 用默认 `Stencil8`，两条 GLES 通路设 `CADCRAFT_STENCIL=0`）：

| 通路 | 状态 | 首帧 (ms) | 缩放平移帧间隔 (ms) | 进程 CPU (ms/帧) | GPU Worker 忙 (ms/帧) | 命令/帧 | `Layout1` 多边形视口裁剪 | 峰值线性内存 (MiB) | 峰值线程 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| **Chromium 153 WebGPU**（SwiftShader，默认 `Stencil8`） | 正常 | 714.8–756.4 | 56.06–59.27 | 17.13–18.91 | 0.56–0.62（异步） | 273 | **正常**（GPU `Stencil8`，89.2–95.6 ms/帧，253 cmds/帧） | 35 | 9 |
| **Chromium 153 GLES**（自动回退，ANGLE SwiftShader） | 默认 `Stencil8` 空白；**`CADCRAFT_STENCIL=0` 正常** | 838.2–859.0 | 66.26–66.29 | 7.37 | 57.73–57.80 | 1,048 | **正常**（CPU `PolyClip`，112.2–112.3 ms/帧，983 cmds/帧） | 36 | 9–10 |
| **Firefox 155 GLES**（Xvfb 自动回退，llvmpipe） | 默认 `Stencil8` 空白；**`CADCRAFT_STENCIL=0` 正常** | 777.6–835.8 | 32.79–32.84 | 8.97–9.62 | 23.46–23.49 | 1,047 | **正常**（CPU `PolyClip`，56.3–61.3 ms/帧，982 cmds/帧） | 36 | 9 |
| **WebKit 26.6** | 起不来 | — | — | — | — | — | — | — | — |

---

## 3. SolidCraft 0.57.0

- 上游：`https://github.com/tangency-labs/solidcraft`，标签 `v0.57.0`，提交 `7e2995b7b28dc8bde00ff9159c191839a95634f6`（代码 `MIT OR Apache-2.0`；品牌与部分图标另受 `LICENSE-BRAND` / `LicenseRef-SolidCraft-Brand` 约束，见 3.4）。几何内核 `solidcore` 同仓在 `solidcore/`；`vendor/occt-capi`（LGPL）仅在 `backend-occt` 特性下启用，未开启。
- 图形栈：crates.io 原版 `wgpu` / `wgpu-core` / `wgpu-hal` / `naga` **30.0.2**（未魔改 `wgpu`/`wgpu-hal`）；自带经 `[patch.crates-io]` 接入的修改版 `vendor/egui` 0.37.0（主要改动：`egui-wgpu` 先取 drawable 再 prepare 回调、限制超大表面尺寸、支持 `FrameCompositor` 与 `Callback::downcast_ref`，`egui` 嵌套读锁与 `repaint_on_pointer_move`，详见 `vendor/README.md`）与 `vendor/winit` 0.30.13（回移 Wayland 触控板捏合/旋转手势 `zwp_pointer_gestures_v1`、Windows 静默拖拽与多按键等）。窗口默认跑自有 `solidcraft-window-gpu` 运行器（`SOLIDCRAFT_WINDOW_RUNNER=eframe` 切回 `eframe`，二者共用 `WgpuConfiguration`）。
- Adapter / Device 选择（`apps/solidcraft/src/main.rs:2839`、`apps/solidcraft/src/startup.rs`、`crates/viewport-gpu/src/lib.rs:45-85`、`apps/solidcraft-web/src/main.rs:1676-1688`）：
  - `required_features`：全部按 `adapter.features() & ...` **条件请求**——有则开 `DEPTH32FLOAT_STENCIL8`（32 位浮点反向深度+模板）、`INDIRECT_FIRST_INSTANCE`（间接实例绘制）、`TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES`（wgpu 原生扩展，仅用于在原生后端查询 2×/8× MSAA，WebGPU 与 WebGL 2 不广告即自动跳过）、`TIMESTAMP_QUERY`（仅用于性能统计）。无任何强制的 WebGPU 核心外原生特性（0 处 `POLYGON_MODE_LINE`，所有 `immediate_size` 均为 `0`）。
  - `required_limits`：沿用 `egui-wgpu` 默认，经 `window_device_request` 仅对低于默认上限的老驱动下调。独立路径追踪设备（`crates/gpu/src/path/mod.rs:166-190`）另要求 `max_storage_buffers_per_shader_stage >= 6`。
  - **窗口与离屏分离 + MSAA 策略**：egui 窗口自身 `depth_buffer: 0, stencil_buffer: 0, multisampling: 1`（因此**不踩** CADCraft 的 `Stencil8` 交换链坑）；三维视口渲染到离屏纹理后再 blit。`crates/ui-egui/src/gpu.rs:134-135` 显式规定 `Backend::Gl`（OpenGL/WebGL 2）恒用 **1× MSAA**（规避 Mesa/llvmpipe 多重采样 resolve 黑屏），软件渲染器（`DeviceType::Cpu`）默认也用 1×，WebGPU 真显卡最高 4×（原生带扩展最高 8×）。
  - **后端退路**：桌面版启动失败会切软件渲染并退回 `eframe` 运行器；网页版 `apps/solidcraft-web` 先 WebGPU，按需 `?webgl` 走 WebGL 2。
- 计算管线 / 存储缓冲 / 存储纹理：共有 3 组计算管线与 1 处顶点存储缓冲，**每一组都在能力探测或误差作用域捕获失败后自动回退到 CPU 或普通绘制**：
  1. 渲染工作区路径追踪（`crates/gpu/src/path/{path,denoise,denoise_guides,photons,adaptive_preview,shadows,textures}.wgsl`：compute + 6 个 storage buffer）→ 退回默认开启的完整 CPU 光线追踪器（`raytrace-cpu` / `CpuHost`）。
  2. 视口曲面 GPU 细分（`crates/viewport-gpu/shaders/tess.wgsl`：compute + storage buffer）→ 退回 CPU `solidcore-tess`（`TessPlan::evaluate`）。
  3. 大装配 GPU 视锥与 Hi-Z 遮挡剔除（`crates/viewport-gpu/src/view/{cull.wgsl,gpu_cull.rs,hiz.rs}`：compute + storage buffer + `texture_storage_2d<r32float>` + `INDIRECT_FIRST_INSTANCE`）→ 退回 CPU 视锥剔除与常规绘制。
  4. 重复零件共享边线（`crates/viewport-gpu/src/view/edges.rs`：顶点着色器 `var<storage, read>` + `INDIRECT_FIRST_INSTANCE`）→ 退回 CPU 展开成常规顶点缓冲。
  5. 插件计算着色器（`crates/ui-egui/src/plugin_tint.rs`、`crates/craft-plugin/src/shader.rs`）→ 查 `DownlevelFlags::COMPUTE_SHADERS`，无则跳过。

### 3.1 功能与显卡能力清单

| 功能 | 要不要计算着色器或原生特性 | WebGL 2 能不能画 | 有没有 CPU 退路 |
| --- | --- | --- | --- |
| 主界面与窗口（`solidcraft-window-gpu` / `eframe`） | 不要（0 深度、0 模板、1× MSAA） | 修 `wgpu-hal` `is_webgl` 后能（未修时因视口管线失败拖垮整帧提交而空白） | 无（窗口需 wgpu adapter；WebKit 无法开窗） |
| 三维建模视口主着色（`viewport.wgsl`：实体/PBR/剖切帽 `Depth32FloatStencil8` 或 `Depth24PlusStencil8`、边线、草图、高亮、点云、阴影、环境贴图 `Rgba16Float`、运动表 `Rgba32Float`） | 不要（纯顶点+片元，无存储缓冲/计算） | **能**（需 1 行 `wgpu-hal` `is_webgl` 补丁去掉片元 `invariant gl_FragCoord;`；MSAA 恒 1×） | 有离屏截图/缩略图 CPU 光栅化器（`solidcraft_viewport::render_picture`），交互视口需 GPU |
| 透明体顺序无关混合（OIT，`view/oit.rs`：`Rgba16Float` + `R8Unorm` MRT 双独立混合） | 不要计算着色器（但需多目标独立混合 `INDEPENDENT_BLEND`） | **不能走 OIT**（WebGL 2 无独立 MRT 混合，实测 `oit: false`，自动降级） | 有（自动退回 CPU 排序透明绘制，透明材质仍可显示） |
| 三维拾取 / 选面选边（`crates/ui-egui/src/viewport.rs:5887`） | 不要（100% CPU 射线求交） | 不涉及显卡（完全一致） | 本身即 CPU |
| 曲面 GPU 细分（`tess.wgsl`） | **要计算着色器 + storage buffer** | 不能（WebGL 2 无 compute） | 有（自动退回 CPU `solidcore-tess`；Chromium WebGPU 上实测成功启用） |
| 大装配 GPU 视锥 / Hi-Z 遮挡剔除（`cull.wgsl` + `hiz.rs`） | **要计算着色器 + storage buffer + `texture_storage_2d<r32float>` + `INDIRECT_FIRST_INSTANCE`** | 不能（WebGL 2 无 compute / storage texture） | 有（自动退回 CPU 视锥剔除 + 常规绘制） |
| 重复零件共享边线（`view/edges.rs`） | **要顶点阶段 `var<storage, read>` + `INDIRECT_FIRST_INSTANCE`** | 不能（WebGL 2 顶点阶段无 storage buffer，实测 `edges: false`） | 有（`InstancedMesh::expand_edges_into` 展开到普通顶点缓冲） |
| 渲染工作区路径追踪出图与降噪（`crates/gpu/src/path/*.wgsl`） | **要计算着色器 + 6 个 storage buffer** | 不能走 GPU 路径追踪 | 有（默认编入完整 CPU 光线追踪器 `raytrace-cpu` / `CpuHost`；交互预览走视口光栅化） |
| 面板背景磨砂模糊（`ui-kit/src/blur_native.rs`，`Rgba16Float`） | 不要计算着色器（纯片元；`DeviceType::Cpu` 自动跳过） | 真 GPU 上能（软件渲染器自动关） | 有（直接回退不透明/半透明面板底色） |
| 插件自定义着色器（`plugin_tint.rs`、`craft-plugin/src/shader.rs`） | 要计算着色器（按 `DownlevelFlags::COMPUTE_SHADERS` 判断） | 不能 | 有（跳过着色器特效） |
| 视口 Pass GPU 耗时统计（`pass_times.rs`） | 要 `TIMESTAMP_QUERY` | 不能（按能力跳过） | 有（省略计时项） |

### 3.2 盒内通路结论与 WebGL 2 差异

- **走得通的通路**：
  - **Chromium（带 WebGPU 开关）**：走 `h5box-wgpu`（`BrowserWebGpu`），**开箱即用**。实测启用了 `Depth32FloatStencil8`、OIT 透明（`oit: true`）、共享边线（`edges: true`）与异步 GPU 曲面细分（`GPU tessellation ready`），`Sample Plate` 渲染、旋转高亮与参数修改重建（`thickness 8→22 mm`、`width 80→115 mm`）全部正常。
  - **Chromium（无开关）与 Firefox 155（Xvfb）**：`h5box_wgpu::pick` 自动回退 `wgpu/gles`（WebGL 2）。
    - **未补 `wgpu-hal` 前**：两条 GLES 通路**整窗完全空白**。根因是 `wgpu-hal-30.0.2/src/gles/adapter.rs:292` 用 `is_webgl: cfg!(any(webgl, Emscripten))` 判断是否面向 WebGL 2，在 WALI（`target_arch = "wasm32", target_os = "linux"`）上为 `false`；于是 `naga` 见到 `viewport.wgsl` 的 `@invariant @builtin(position)` 后在片元着色器里输出了 WebGL 2 禁止的 `invariant gl_FragCoord;`（见 `naga/src/back/glsl/writer.rs:1065-1078`），导致所有 `sc_tris_*` 管线编译失败并令整帧 `CommandEncoder` 被拒。
    - **给 `wgpu-hal` 补上 1 行 `is_webgl`（对 WALI 置 `true`）后**：**Chromium GLES 与 Firefox GLES 均零报错完整渲染**，3D 零件着色、轮廓边线、悬停高亮、旋转与参数重建全部正常。这是一处影响所有用 `@invariant` 的 wgpu 程序在 h5box GLES 通路运行的共性问题，正式移植时值得放进公共补丁。
  - **WebKit 26.6**：起不来（同前两程序，`FailedToCreateSurfaceForAnyBackend({})`，主备两轮尝试后均以退出码 1 退出）。
- **走 WebGL 2 少了什么**：
  - **核心 3D 建模、浏览、拾取、参数化重建全部可用**，缺失项均为画质/性能加速层且都有退路：
    1. **无 MSAA**（恒 1×；WebGPU 在真 GPU 上支持 4×）；
    2. **无 OIT 顺序无关透明**（`oit: false`，退回 CPU 排序透明，复杂多层透明体可能有穿插排序瑕疵）；
    3. **无 GPU 细分、GPU 视锥/Hi-Z 剔除与共享边线**（`tess: false`、`edges: false`，均自动退回 CPU 细分、CPU 剔除与 CPU 展开边线，大装配体帧率差距会比小零件显著得多）；
    4. **无 GPU 路径追踪出图与插件计算着色器**（出图自动退回 CPU 光线追踪 `raytrace-cpu`，耗时明显更长）。
  - 命令环开销同样显著：同一 `Sample Plate` 旋转场景，WebGL 2 为 **4,814–4,831 条/帧**（约 99–109 KB/帧），是 WebGPU（**1,070–1,073 条/帧**，约 60 KB/帧）的 **4.5 倍**。
- **盒内移植发现的额外平台点**：
  1. SolidCraft 的 `vendor/winit`（path 依赖，无 git 提交号）在 `Cargo.toml` 和 `wayland/state.rs` 上有本地手势改动，`patch-craft-platform.sh` 自带的 `winit-0.30-no-kwin-blur*.patch` 两份都会冲突失败；需跳过其内建 winit 补丁、单手移掉 `kwin_blur` 与 `rustix/system`。同理 `vendor/egui/crates/egui-winit/Cargo.toml` 是未规范化的单行 `clipboard = [...]`，需手移 `"arboard"`。
  2. 需对 `chrono-0.4.45` 跑 `patch-craft-platform.sh` 去掉 `wasm-bindgen`/`js-sys`，并对 `keyring` 带入的 `zbus-4.4.0` 补上禁 `Command::new`（与 `zbus-5.19-no-spawn.patch` 同理）才能保持 0 个 `fork` 导入。另需在 WALI 上跳过启动期派生子进程的 `watchdog::supervise()` 与 `gpu_probe::run_for_launch()`。

### 3.3 构建、体积与实测数字

构建环境同前两程序（`h5box-toolchain-rust:sc3`，16 核，`opt-level=z` + fat LTO + `codegen-units=1` + `debug=false` + `strip=symbols` + `+simd128`；上游 `[profile.release]` 默认开 `debug = "line-tables-only"`，构建时已显式关闭），普通依赖 **576** 个（0 个 `aws-lc-rs`、`ash`、`occt`、`hidapi`、`wasm-bindgen`）；`prepare-wasm.mjs` 不加 `-O`，0 个 `wali.SYS_fork` 导入。体积含默认开启的 `solidcore`、`solidcraft-cli`、`raytrace-cpu`、`bundled-render-library` 及 559 个内嵌图标。

| 项 | 数值 |
| --- | --- |
| 干净全量构建耗时 / 峰值 RSS | **1,570.66 s**（26m 10s）/ **40.37 GiB**（42,326,356 KiB） |
| `prepare-wasm` 耗时 / 峰值 RSS / 循环插桩 | 49.36 s / 2.88 GiB（3,022,804 KiB）/ 215,037 循环 / 176 导入 |
| 链接原始 `.wasm` | **213,453,388 B（203.57 MiB）** |
| 预处理后 `.wasm` | **173,196,862 B（165.17 MiB）** |
| `gzip -n -9` | **67,733,122 B（64.60 MiB）** |

实测场景：以 `--sample` 启动内置 `Sample Plate` 参数化零件，等待首帧与后台着色器管线就绪（`pipelinesReadyMs`），先 Shift+中键拖拽并按住右方向键连续旋转 3D 视口约 4.5–5.8 秒，再通过控制口执行 `parameters.change` 把 `thickness` 从 `8 mm` 改为 `22 mm`、`width` 从 `80 mm` 改为 `115 mm` 并等待 `solidcore` 重建与重绘。空闲主机（load 0.97），带 `wgpu-hal` `is_webgl` 1 行修正，两遍交换次序：

| 通路 | 状态 | 首帧 (ms) | 管线就绪 (ms) | 3D 旋转帧间隔 (ms) | 进程 CPU (ms/帧) | GPU Worker 忙 (ms/帧) | 命令/帧 | 参数修改重建 (ms) | 启用的视口特性 | 峰值线性内存 (MiB) | 峰值线程 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| **Chromium 153 WebGPU**（SwiftShader） | **正常**（开箱即用） | 1,805.6–1,817.3 | 10,845–10,950 | 146.34–156.94 | 10.75–11.89 | 0.75–0.87（异步） | 1,070–1,073 | 955–1,183（含重绘 1,765–1,993） | `Depth32FloatStencil8`, `oit`, `edges`, **GPU `tess`** | 229–234 | 33 |
| **Chromium 153 GLES**（自动回退，ANGLE SwiftShader） | 未修 `is_webgl` 空白；**补 1 行后正常** | 1,899.8–1,952.9 | 6,745–6,813 | 155.82–156.55 | 10.00–10.34 | 146.21–147.47 | 4,820–4,831 | 988–1,035（含重绘 1,791–1,838） | `Depth32FloatStencil8`, 1× MSAA, CPU `tess`/透明/边线 | 237–244 | 33 |
| **Firefox 155 GLES**（Xvfb 自动回退，llvmpipe） | 未修 `is_webgl` 空白；**补 1 行后正常** | 2,171.3–2,189.7 | 5,352–6,948 | 43.58–44.87 | 11.70–12.02 | 32.15–33.68 | 4,814 | 778–900（含重绘 1,584–1,705） | 同 Chromium GLES | 300–308 | 41 |
| **WebKit 26.6** | 起不来 | — | — | — | — | — | — | — | — | — | — |

### 3.4 品牌许可清点（只记录，未改动）

SolidCraft 仓库的 `LICENSE-BRAND`（SPDX：`LicenseRef-SolidCraft-Brand`）第 3 条规定：**未经维护者书面许可，不得以 SolidCraft 名称、标志或应用图标分发修改版/派生构建，也不得在其他产品中复用归该许可的界面图标原稿**。本次只记录出现位置与数量，未做去品牌处理：

1. **`ATTRIBUTION.md` 中归 `LicenseRef-SolidCraft-Brand` 的界面图标**：
   - 合计 **497 个** SVG 原稿（全部位于 `crates/look/icons/design/svg/`，由 `crates/look/build.rs` 编译进二进制）：
     - `crates/look/icons/design/svg/model/`：**380 个**
     - `crates/look/icons/design/svg/flat/`：**103 个**
     - `crates/look/icons/design/svg/small/`：**10 个**
     - `crates/look/icons/design/svg/workspace/`：**4 个**
   - （表中表述分为两类但都指同一份 `LICENSE-BRAND`：428 项标 `SolidCraft Brand Licence (LICENSE-BRAND)`，69 项标 `SolidCraft Brand and Interface Licence (LICENSE-BRAND)`。）
   - 同目录其余 62 个 SVG：**60 个**为 `MIT OR Apache-2.0`，另 **2 个**为第三方商标（`discord.svg`、`kofi.svg`，分别受 Discord 与 Ko-fi 品牌条款约束，不属 `LICENSE-BRAND` 也不属 MIT/Apache-2.0）。
2. **`ATTRIBUTION.md` 中归 `LicenseRef-SolidCraft-Brand` 的品牌与应用图标文件（非界面图标，27 个）**：
   - `assets/branding/logo/`（8 个：`solidcraft-mark*.svg/png`、`solidcraft-wordmark.svg`、`solidcraft-lockup-horizontal.svg`）与 `assets/branding/web/source/og.png`（1 个）；
   - `assets/icons/app/`（17 个：macOS `SolidCraft.icon/*`、`Assets.car`、`icon.icns`；Linux hicolor 16–512 px `io.tangencylabs.solidcraft.png` 8 个；Windows `solidcraft.ico`、`solidcraft-executable.ico`、`windows_ico.rs`）；
   - `crates/viewport/src/app_icon.rs`（1 个：矢量绘制代码版应用图标，**直接编入桌面二进制**并在 `apps/solidcraft/src/main.rs:1790` 作窗口图标）。
3. **界面与产物中出现 SolidCraft 名称、标志、应用图标的主要位置**：
   - **顶部标题栏 / 应用栏与启动页**：`crates/look/src/glyphs.rs`（`brand_mark`、`brand_mark_silhouette`，绘制立方体标志）、`crates/ui-egui/src/toolbar.rs:310-311`（左上角标志 + `"SolidCraft"`）、`crates/ui-egui/src/view_windows.rs:1445,1853`（弹出视口栏标志与窗口标题）、`crates/ui-egui/src/documents.rs:3477-3479`（主窗口标题 `"{name} — SolidCraft"`）、`crates/ui-egui/src/starting.rs:142`（启动页大字 `"SolidCraft"`）、`crates/ui-kit/src/preferences_figures.rs:248`（偏好设置示意图标剪影）。
   - **关于、帮助、对话框、匿名统计与剪贴板/提示文案**：`crates/ui-egui/src/help.rs`（`About SolidCraft` 弹窗与诊断版本行）、`crates/ui-egui/src/home.rs:931`、`crates/ui-egui/src/recovery_ui.rs:407`、`crates/ui-egui/src/crash_ui.rs`、`crates/ui-egui/src/issue_report/`、`crates/ui-egui/src/prefs/general.rs:73`、`crates/ui-egui/src/edit_clipboard.rs`、`crates/ui-egui/src/keymap.rs`、`crates/ui-egui/src/agent_chat/`、底部统计弹窗（见截图）及顶部栏 Donate（Ko-fi）/ Discord 按钮。
   - **应用图标、二进制与打包产物**：`apps/solidcraft/src/main.rs:1790`（`app_icon::rgba(64)` 窗口图标）、`apps/solidcraft/build.rs:24`（Windows `solidcraft.ico`）、`apps/solidcraft/src/space_mouse/lcd.rs:14`（`include_str!(".../solidcraft-mark.svg")`）、`apps/solidcraft-web/index.html`（`<title>SolidCraft</title>`、`loading-logo.svg`、`io.tangencylabs.solidcraft.png`）、`crates/io/src/legacy_dir.rs:9`（`APP_ID = "io.tangencylabs.solidcraft"`）、以及 `packaging/{linux,macos,windows,web,docker}/` 全部桌面条目/包元数据。

---

## 4. 三个程序对照与建议

| 维度 | PhotoCraft 0.23.1 | CADCraft 0.21.0 | SolidCraft 0.57.0 |
| --- | --- | --- | --- |
| 盒内可行通路 | **Chromium WebGPU / Chromium GLES / Firefox GLES**（WebKit 不可） | **Chromium WebGPU**；加 `CADCRAFT_STENCIL=0` 后 **Chromium GLES / Firefox GLES** 也通（WebKit 不可） | **Chromium WebGPU**；给 `wgpu-hal` 补 1 行 `is_webgl` 后 **Chromium GLES / Firefox GLES** 也通（WebKit 不可） |
| 有无仅 Chromium（WebGPU）独享功能 | **无不可替代功能**（仅 Camera Raw 预览 GPU 加速在 WebGL 2 退 CPU，且改 5 处 WGSL 可修） | **无不可替代功能**（0.21.0 尚无 3D 视图；关 `CADCRAFT_STENCIL=0` 后仅 MSPACE 裁剪视口实时平移失去免重建快捷路径，或改 `Depth24PlusStencil8` 保留） | **无不可替代建模功能，但 GPU 加速项全在 WebGPU**：4× MSAA、OIT 透明、GPU 曲面细分、大装配 GPU/Hi-Z 剔除、共享边线、GPU 路径追踪出图（WebGL 2 全自动退 CPU/1× MSAA） |
| 关键前置/坑 | `cgroup_limits()` fail-closed 拒开图片；`DeviceType::Cpu` 跳过 GPU；`rustix-1.1.5` | `eframe` 默认 `Stencil8` 致 WebGL 2 整窗空白；`craft-dwg/build.rs`；根 `egui-wgpu` 默认特性 | `wgpu-hal` `is_webgl=false` 致 WebGL 2 整窗空白；**`LICENSE-BRAND` 覆盖 497 个界面 SVG + 全部品牌/应用图标**；体积极大、编译吃 40 GiB 内存 |
| 干净全量构建（16 核） | 344.9 s / 11.26 GiB RSS | 299.3 s / 10.17 GiB RSS | **1,570.7 s（26m 10s）/ 40.37 GiB RSS** |
| wasm 原始 / 预处理 / `gzip -9` | 59.08 / 46.27 / **18.83 MiB** | 47.80 / 36.69 / **13.78 MiB** | 203.57 / 165.17 / **64.60 MiB** |
| 首帧（WebGPU / Cr-GLES / FF-GLES） | 848–1,190 / 1,206–1,239 / 831–1,294 ms | 715–756 / 838–859 / 778–836 ms | 1,806–1,817 / 1,900–1,953 / 2,171–2,190 ms（管线 5.4–11.0 s） |
| 主场景帧间隔（WebGPU / Cr-GLES / FF-GLES） | 46.5–49.3 / 56.2–57.1 / 24.5–25.4 ms | 56.1–59.3 / 66.3 / 32.8 ms | 146.3–156.9 / 155.8–156.6 / 43.6–44.9 ms |
| 命令/帧（WebGPU vs GLES） | 786 vs 3,330（4.2×） | 273 vs 1,048（3.8×） | 1,071 vs 4,820（4.5×） |
| 峰值线性内存 / 峰值线程 | 617–761 MiB / 27–58 | 35–36 MiB / 9–10 | 229–308 MiB / 33–41 |

**建议**：三个程序都不必限定“仅 Chromium”——统一按 `webgpu + gles`（先 WebGPU、无 adapter 退 GLES）出包即可同时支持 Chromium 与 Firefox（WebKit 均因 Worker 无显卡接口不可用）；优先正式移植体量小且许可干净的 **CADCraft** 与 **PhotoCraft**，**SolidCraft** 在立项前需先过 `LICENSE-BRAND`（497 个界面图标与品牌标识）的合规/替换关，并评估 64.6 MiB `gzip` 体积（可先裁剪 `bundled-render-library` / `solidcraft-cli` 等特性）与 40 GiB 构建内存开销。
