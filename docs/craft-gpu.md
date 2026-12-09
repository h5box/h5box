# PhotoCraft / CADCraft / SolidCraft 显卡摸底

> 2026-12-07 显卡摸底的精简版，仅留读本仓代码推不出来的上游显卡需求、设计取舍、坑与未裁剪原型基线。三款程序现均已完成正式移植（配方 [`photocraft.env`](../tools/toolchain/rust/craft/photocraft.env)、[`cadcraft.env`](../tools/toolchain/rust/craft/cadcraft.env)、[`modeling.env`](../tools/toolchain/rust/craft/modeling.env)），正式补丁、裁剪体积与终版实测见 [toolchain-rust.md](toolchain-rust.md)（[PhotoCraft](toolchain-rust.md#photocraft)、[CADCraft](toolchain-rust.md#cadcraft)、[三维建模](toolchain-rust.md#三维建模)），许可与发版清单见 [third-party-programs.md](third-party-programs.md)，图形桥与浏览器限制见 [webgpu.md](webgpu.md)、[gui.md](gui.md)，原型配方与量数脚本见 [`prototypes/craft-gpu/`](../prototypes/craft-gpu/README.md)。

**总结论与选路取舍**：三款程序均**无不可替代的仅 Chromium/WebGPU 独占功能**，统一按 **`webgpu + gles`** 出包即可同时支持 Chromium 与 Firefox：启动时先经 `h5box_wgpu::pick`（不开其 `gles` 特性，因 EGL adapter 绑窗口不能在建窗前先取）取 WebGPU，无 adapter 或设 `H5BOX_FORCE_GL=1` 时退回 `eframe`/`egui-wgpu` 的 `WgpuSetup::CreateNew`（`Backends::GL`）走 `wgpu/gles`；Linux WebKit 26.6 均因 Worker 既无 WebGPU 也无 WebGL 2 无法开窗（`libEGL` 报 `/dev/gpu: No such device`，`eframe` 报 `FailedToCreateSurfaceForAnyBackend`）。走 WebGL 2 的共性代价是命令环开销大 **3.8–4.5×**（真实硬件 GPU 上同样存在），外加 SolidCraft 多项画质/性能 GPU 加速自动退回 CPU / 1× MSAA。

## 1. PhotoCraft 0.23.1

- **上游与显卡边界**（`storytold/photocraft` `v0.23.1` `45066c48`，crates.io 原版 `wgpu 30.0.1`、`storytold/egui@6d518fc7`、`storytold/winit@a517b384`）：全仓 **0 compute shader、0 storage buffer/texture、0 MSAA（`sample_count = 1`）、0 强制 WebGPU 核心外原生特性**（无 `POLYGON_MODE_LINE`、无 push constants/immediates）；连 Camera Raw 的局部拉普拉斯金字塔、引导滤波与分位数二分均刻意按纯片元通道写成。`required_features` 仅在 adapter 同时含 `TIMESTAMP_QUERY | TIMESTAMP_QUERY_INSIDE_ENCODERS`（且未设 `PHOTOCRAFT_NO_GPU_TIMING`）时请求，`h5box-wgpu` 与 WebGL 2 均无后者故自动降空（仅省计时统计）；`required_limits` 按 GL 取 `downlevel_webgl2_defaults`、余取 `default`，经 `.or_worse_values_from(&supported)` 裁剪后再放宽 `max_texture_dimension_2d` 与 `max_buffer_size`。破坏性滤镜（`crates/algo`）为 100% CPU/Rayon。
- **上游 GPU 功能与退路**（窗口本身依赖 wgpu adapter，无 CPU 退路）：

| 功能 | 上游着色器/格式需求 | WebGL 2 兼容与现行状态 | CPU 退路 |
| --- | --- | --- | --- |
| GPU 文档画布（`gpu_canvas`） | 纯片元；8-bit `Rgba8Unorm`、16/32-bit `Rgba16Float`、3D LUT、`Rgba32Float` 曲线经 `textureLoad`（不要 `FLOAT32_FILTERABLE`） | 能（`src/gpu/gles.ts` 已开 `EXT_color_buffer_float`/`half_float`） | 有（`PHOTOCRAFT_CPU_CANVAS`、软件渲染、设备丢失、翻转/非方像素、超预算均退） |
| 图层合成与样式（`compose.wgsl`） | 纯片元；15 核 `Rgba32Float`/`Rgba16Float` 累加 + 9 个效果贴图核渲染 `R32Float`/`R16Float` | 能（Cr/FF 实测均选 `Rgba32Float`，全核编译通过） | 有（`photocraft-compose`；合成管线失败、超预算、Multichannel 自动退 CPU；效果贴图 map 管线失败时仅置 `effect_maps = false`，仅含图层样式的文档退 CPU 合成，普通图层与调整图层仍留 GPU） |
| Camera Raw 交互显影（`CameraRawDevelop`） | 23 趟纯片元（`Rgba32Float`/`R32Float`/`Rgba32Uint` + 同步 `map_async` 读回；Detail/Calibration 恒 CPU） | **上游退 CPU，正式版已修**：`camera_raw_tone.wgsl` 5 处 `select(vec4<u32>, ...)` 被 `naga 30.0.1` 译成 GLSL ES 3.00 不存在的 `mix(uvec4, uvec4, bvec4)` 致编译失败，正式版由 `photocraft-cameraraw-webgl2.patch` 改写修复；WALI 下 `wgpu-hal 30` GLES 无上限等待被截断为 2.147 s 的共性缺陷（不限于 Firefox，任何超 2.147 s 的 WebGL 2 软件渲染提交/读回均会触发，如 Firefox 软件渲染 Camera Raw 读回超时；CADCraft/SolidCraft 走 GLES 同路径尚未登记）由 `wgpu-hal-30-wali-fence-wait.patch` 修复（[toolchain-rust.md](toolchain-rust.md#wgpu-与-winit)、[PhotoCraft](toolchain-rust.md#photocraft)） | 有（`photocraft_algo::camera_raw::develop` 无感回退；最终确认提交本就在 CPU 算） |

- **不直观的坑与现状对齐**：
  1. **`DeviceType::Cpu` 三处默认保护**：桌面版在 `apps/photocraft/src/main.rs`、`crates/ui-egui/src/canvas/gpu_canvas.rs`、`crates/ui-egui/src/dialogs/camera_raw_gpu.rs` 遇软件渲染器（SwiftShader/llvmpipe）会跳过 GPU 画布、合成器与 Camera Raw 显影退回 CPU（窗口本身仍用 wgpu；网页版 `photocraft-web` 不做此判断）。正式版（`photocraft-renderer.patch`）保留默认保护供真用户使用，无头测 GPU 须设 `PHOTOCRAFT_FORCE_GPU=1`。
  2. **`cgroup_limits()` fail-closed 拒开图**：`crates/raster/src/memory/system.rs` 读不到 `/proc/self/cgroup` 时按 fail-closed 返回 0 B 空闲内存（h5box `procfs` 有 `/proc/meminfo` 但无 `/proc/self/cgroup`），导致所有 >0 B 图片被拒；正式版由 `photocraft-cgroup-wali.patch` 在 WALI 返回 `NotConstrained`。
  3. **依赖与脚本变化**：`build-craft.sh` 现已对 `rustix-1.1.*` 通配（不再仅匹配 `rustix-1.1.6`）；正式版（`photocraft-one-program.patch`）在 WALI 裁剪 `mcp`/`serve` 后不再拉入 `tokio`/`mio`，故 `photocraft.env` 只需 `CRAFT_CFG_CRATES+=(sysinfo)`（仅保留 `photocraft-automation` 的 `tokio`/`mio` 时才需一并加入）。

## 2. CADCraft 0.21.0

- **范围硬事实（无三维视图）**：`v0.21.0`（`8c0f7658`）**尚未实现三维视图与三维相机**——`crates/ui-egui/src/viewcube.rs:9-11` 明写 2D plan view，`ROADMAP.md` 标三维建模/渲染进度 2%（排 1.0 之后）；图纸内三维图元（`Face3d`/`Polyline3d`/`Helix`）在 CPU `cadcraft-render` 投影进同一套 2D `DisplayList`。
- **上游栈与能力边界**：crates.io 原版 `wgpu 30.0.1`（`naga` 仅作 dev-dep 在单测验 WGSL→GLSL ES 3.00）、`storytold/egui@b9770908`、`storytold/winit@a517b384`、`craft-libs@8fa4db64`。`required_features` 空，`required_limits` 仅放宽 `max_buffer_size` 到 adapter 上限；**无 `DeviceType::Cpu` 拒用**（软件渲染器默认即走 GPU 画布）。全仓 **0 compute、0 storage、0 浮点 RT、0 MSAA、0 时间戳、0 原生特性**——整个 GPU 渲染器只有 `crates/ui-egui/src/gpu.rs` 一份 85 行 WGSL（顶点缓冲 `LineList`/`TriangleList`/实例化宽线点四边形 + 80 B uniform）。退路：不调 `app.set_wgpu` 可由 `canvas/draw.rs` 经 `egui::Painter` 全 CPU 绘制（网页版 `?cpu`），无限线/网格/夹点本就由 egui 画，打印预览与导出 PNG 为 100% CPU `tiny-skia`。
- **关键坑与现状对齐**：
  1. **WebGL 2 默认 `Stencil8` 整窗静默空白**：上游桌面版默认 `depth_buffer: 0, stencil_buffer: 8`（`TextureFormat::Stencil8`；网页版传 `stencil: None`）→ `egui-wgpu` 带 `RENDER_ATTACHMENT | TEXTURE_BINDING` 建深度/模板纹理（`egui-wgpu-0.37.0/src/winit.rs:495-496`）→ `wgpu-hal/gles` 见 `TEXTURE_BINDING` 改走 `GL_TEXTURE_2D` 调 `glTexStorage2D(..., GL_STENCIL_INDEX8)`（`device.rs:882-927`）。WebGL 2 / GLES 3.0 仅允许 `GL_RENDERBUFFER` 用 `STENCIL_INDEX8`（`GL_INVALID_ENUM`），挂未分配纹理致 `draw_fbo` 不完整，含 egui 界面在内的全部 draw call 被静默丢弃（无报错无崩溃）。摸底期设 `CADCRAFT_STENCIL=0` 退回 CPU `cadcraft_render::viewport_clip`（零视觉缺失，仅 MSPACE 视口内实时平移失免重建快路）；**正式版**（`cadcraft-renderer.patch`）改为 `depth_buffer: 24, stencil_buffer: 8`（`Depth24PlusStencil8` → WebGL 2 原生支持的 `GL_DEPTH24_STENCIL8`）加只读深度状态，WebGPU 与 WebGL 2 均走硬件模板裁剪（实证与命令数注意见 [toolchain-rust.md](toolchain-rust.md#cadcraft) 与下文[第 4 节](#4-摸底原型基线与未测边界)表）。
  2. **构建坑**：根 `Cargo.toml` 的 `egui-wgpu = "0.37"` 开启默认特性，即使应用切 `wgpu_no_default_features` 仍会被特征合并拉进 `wgpu/vulkan`（`ash`），须改为 `default-features = false`（SolidCraft 同坑）；`craft-dwg-0.1.0/build.rs` 判 `arch == "wasm32"` 未排除 `os == "linux"` 与 `apps/cadcraft` 的 `hidapi`（SpaceMouse）已在 `cadcraft-craft-dwg-wali-build.patch` / `cadcraft-desktop-services.patch` 中修复。

## 3. SolidCraft 0.57.0

- **上游栈、分叉与启动退路**（`tangency-labs/solidcraft` `v0.57.0` `7e2995b7`，正式移植名“三维建模” `/usr/bin/modeling`；`solidcore` 同仓，`vendor/occt-capi`［LGPL］仅 `backend-occt` 启用且未开）：crates.io 原版 `wgpu 30.0.2`，经 `[patch.crates-io]` 自带本地路径分叉 `vendor/egui` 0.37.0（`egui-wgpu` 先取 drawable 再 prepare、超大表面限宽、`FrameCompositor`/`Callback::downcast_ref` 等，以及 `egui` 本体嵌套读锁与 `repaint_on_pointer_move`）与 `vendor/winit` 0.30.13（回移 Wayland 触控板手势 `zwp_pointer_gestures_v1`、**无 `seat/dnd.rs`**，与 `patch-craft-platform.sh` 专用 winit/egui-winit 分支不兼容［本地手势改动致 `no-kwin-blur` 补丁冲突、`egui-winit/Cargo.toml` 为单行 `clipboard`］，正式版由 `modeling-renderer.patch` 手动剥离 `kwin_blur`/`rustix/system`/`arboard`）。桌面版默认跑自有 `solidcraft-window-gpu` 运行器（`SOLIDCRAFT_WINDOW_RUNNER=eframe` 切回），启动失败时先切软件渲染并退回 `eframe` 运行器再试一轮，两轮均败才以退出码 1 退出（Linux WebKit 26.6 启动日志因此会出现两轮初始化报错）。
- **显卡特性与 MSAA 约束**：`required_features` 全部按 `adapter.features() & ...` 条件请求——`DEPTH32FLOAT_STENCIL8`（32 位浮点反向深度+模板）、`INDIRECT_FIRST_INSTANCE`（间接实例绘制）、`TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES`（wgpu 原生扩展，仅用于在原生后端查询 2×/8× MSAA，WebGPU 与 WebGL 2 不广告即自动跳过）、`TIMESTAMP_QUERY`（仅用于性能统计）；**0 强制 WebGPU 核心外原生特性**、0 `POLYGON_MODE_LINE`、`immediate_size: 0`。独立路径追踪设备（`crates/gpu/src/path/mod.rs`）另需 `max_storage_buffers_per_shader_stage >= 6`。窗口自身 `depth/stencil = 0, msaa = 1`（不踩 CADCraft 坑），三维视口离屏渲染再 blit；**`crates/ui-egui/src/gpu.rs:134-135` 显式规定 `Backend::Gl` 恒用 1× MSAA**（规避 Mesa/llvmpipe 多重采样 resolve 黑屏），`DeviceType::Cpu` 亦默认 1×，WebGPU 真显卡最高 4×（原生带扩展 8×）。
- **上游 GPU 功能与 WebGL 2 缺口**（核心 3D 建模、拾取与参数化重建在 WebGL 2 全可用；全部计算/存储缓冲加速项均有能力探测或错误作用域捕获后的自动 CPU 退路）：

| 功能 | 所需着色器/特性 | WebGL 2 兼容与退路 |
| --- | --- | --- |
| 三维视口主着色（`viewport.wgsl`：PBR/剖切帽 `Depth32FloatStencil8`/`Depth24PlusStencil8`、边线、草图、阴影、`Rgba16Float` 环境贴图、`Rgba32Float` 运动表） | 纯顶点+片元，无存储缓冲/计算 | **补 `is_webgl` 后能**（恒 1× MSAA）；交互视口需 GPU，仅离屏截图/缩略图有 CPU 光栅化器 `render_picture` |
| 顺序无关透明（OIT，`view/oit.rs`：`Rgba16Float` + `R8Unorm` MRT） | `INDEPENDENT_BLEND`（双独立混合） | **不能**（`oit: false`），自动退 CPU 排序透明（复杂多层透明体或有穿插排序瑕疵） |
| 曲面 GPU 细分（`tess.wgsl`） | compute + storage buffer | **不能**，退 CPU `solidcore-tess`（Cr WebGPU 实测启用） |
| 大装配视锥与 Hi-Z 遮挡剔除（`cull.wgsl` + `hiz.rs`） | compute + storage buffer + `texture_storage_2d<r32float>` + `INDIRECT_FIRST_INSTANCE` | **不能**，退 CPU 视锥剔除与常规绘制（大装配帧率差距显著大于小零件） |
| 重复零件共享边线（`view/edges.rs`） | 顶点阶段 `var<storage, read>` + `INDIRECT_FIRST_INSTANCE` | **不能**（`edges: false`），退 `expand_edges_into` CPU 展开顶点缓冲 |
| 渲染工作区路径追踪与降噪（`crates/gpu/src/path/*.wgsl`） | compute + 6 storage buffer | **不能**，退完整 CPU 光追 `raytrace-cpu`（耗时明显更长；正式版保留） |
| 拾取 / 磨砂模糊（`blur_native.rs`）/ 计时 / 插件计算着色器 | 拾取 100% CPU 射线；模糊为 `Rgba16Float` 纯片元（`DeviceType::Cpu` 自动关）；计时要 `TIMESTAMP_QUERY`；插件查 `COMPUTE_SHADERS` | 拾取一致；模糊真 GPU 上能、退纯色底；计时跳过；插件计算着色器 WebGL 2 跳过；正式版未开 `craft-plugin-wasm` 且禁用了 CLI `plugin` 子命令与 GitHub 下载，UI 侧 `plugin_tint` 着色器代码仍随 `crates/ui-egui` 编入 |

- **关键坑与现状对齐**：
  1. **`wgpu-hal` `is_webgl = false` 致 WebGL 2 整窗空白（跨程序共性坑）**：`wgpu-hal-30.0.2/src/gles/adapter.rs:292` 用 `is_webgl: cfg!(any(webgl, Emscripten))`，在 WALI 上为 `false` → `naga` 遇 `viewport.wgsl` 的 `@invariant @builtin(position)` 在片元着色器输出 WebGL 2 禁用的 `invariant gl_FragCoord;`（`naga/src/back/glsl/writer.rs:1065-1078`）→ 全部 `sc_tris_*` 管线编译失败并拖垮整帧 `CommandEncoder`。正式版已沉淀为公共补丁 [`wgpu-hal-30-gles-is-webgl.patch`](../tools/toolchain/rust/patches/wgpu-hal-30-gles-is-webgl.patch)（凡带 `@invariant` 的 wgpu 程序走 h5box GLES 均需）。
  2. **构建内存与平台点**：上游 `[profile.release]` 默认开 `debug = "line-tables-only"`，摸底原型与正式版均显式设 `debug = false` 与 `strip = symbols`（`CARGO_PROFILE_RELEASE_STRIP=symbols`，PhotoCraft/CADCraft 未设），干净全量编译峰值仍达 **40.37 GiB** RSS（未裁剪原型原 §3.3 基线见 §4）；`chrono` 须入 `CRAFT_CFG_CRATES`，WALI 须跳过启动期派生子进程的 `watchdog::supervise()` 与 `gpu_probe::run_for_launch()`。摸底期 `keyring` 带入的 `zbus-4.4.0`（原需 `zbus-4.4-no-spawn.patch` 禁 `Command::new`）在正式版已随 `modeling-trim.patch` 移除 `keyring` 消除。

### 3.4 品牌许可清点

SolidCraft 的 `LICENSE-BRAND`（`LicenseRef-SolidCraft-Brand`）第 3 条禁止未经维护者书面许可沿用 SolidCraft 名称、标志、应用图标或在其他产品复用受该许可的界面图标原稿。摸底统计：原 `ATTRIBUTION.md` 归 `LICENSE-BRAND` 的界面 SVG **497 枚**（`model` 380、`flat` 103、`small` 10、`workspace` 4；原表对同一份 `LICENSE-BRAND` 有两种表述：428 项标 `SolidCraft Brand Licence (LICENSE-BRAND)`、69 项标 `SolidCraft Brand and Interface Licence (LICENSE-BRAND)`，升级上游审计不可只按前一种字面搜；同目录另 60 枚 `MIT OR Apache-2.0`、2 枚第三方商标 `discord.svg`/`kofi.svg`），非界面品牌/应用图标 **27 项**（`assets/branding/` 9、`assets/icons/app/` 17，以及**直接编入桌面二进制**的矢量图标 `crates/viewport/src/app_icon.rs` 1）。**正式移植已清账并核正总数**：在 `crates/look/icons/design/svg/` 另查出 **7 枚未登记在 `ATTRIBUTION.md` 中的界面 SVG**（`model` +5、`flat` +2），全部 **504 枚**已重绘为原创 Apache-2.0（`tools/toolchain/rust/craft/modeling-icons/`，`tests/unit/modeling-icons.test.ts` 守卫），`assets/{branding,icons/app}` 与 `discord.svg`/`kofi.svg` 经 `CRAFT_REMOVE_FILES` 删除，`app_icon.rs`/`glyphs.rs`/界面文案由 `modeling-brand.patch` 完成去品牌（详见 [third-party-programs.md](third-party-programs.md)）。

## 4. 摸底原型基线与未测边界

以下为 2026-12-07 未裁剪摸底原型的实测基线（汇总原 §1.3 / §2.3 / §3.3，供 [toolchain-rust.md](toolchain-rust.md) 对照；裁剪后正式版体积与终版实测见该文）。构建环境：`h5box-toolchain-rust:sc3`（`rustc 1.102.0-nightly 5df8c02af`、LLVM 23.1.5），16 核，`opt-level=z` + fat LTO + `codegen-units=1` + `+simd128`（SolidCraft 另设 `debug=false` + `strip=symbols`），`prepare-wasm.mjs` 不加 `-O`，均 0 `wali.SYS_fork`（0 `aws-lc-rs`/`ash`/`wasm-bindgen`）：

| 程序（未裁剪原型） | 普通依赖 | 干净构建耗时 / 峰值 RSS | `prepare-wasm` 耗时 / 峰值 RSS / 循环 / 导入 | 原始 / 预处理 / `gzip -9`（MiB） |
| --- | ---: | ---: | ---: | ---: |
| PhotoCraft 0.23.1 | 496 | 344.89 s（5m 44s）/ 11.26 GiB | 13.21 s / 0.98 GiB / 63,157 / 177 | 59.08 / 46.27 / **18.83** |
| CADCraft 0.21.0 | 445 | 299.30 s（4m 59s）/ 10.17 GiB | 11.55 s / 0.84 GiB / 53,268 / 175 | 47.80 / 36.69 / **13.78** |
| SolidCraft 0.57.0（原 §3.3 基线；设 `debug=false` + `strip=symbols`，含 `bundled-render-library`/`cli`/`raytrace-cpu`） | 576 | **1,570.66 s（26m 10s）/ 40.37 GiB** | 49.36 s / 2.88 GiB / 215,037 / 176 | 203.57 / **165.17** / **64.60** |

浏览器摸底实测（空闲主机 load 0.79–0.97，两遍交换次序，`h5box-playwright:1.63-all`，脚本 `prototypes/craft-gpu/*/bench.mjs`；Cr = Chromium 153 SwiftShader，FF = Firefox 155 Xvfb llvmpipe；Linux WebKit 26.6 三款均起不来）：

| 程序与场景 | 通路 | 首帧 (ms) | 主场景帧间隔 (ms) | 进程 CPU / GPU Worker 忙 (ms/帧) | 命令/帧 | 专项操作与特性 | 峰值内存 (MiB) / 线程 |
| --- | --- | ---: | ---: | ---: | ---: | --- | ---: |
| PhotoCraft（10 MP `great-wave.jpg` 3859×2594，经 `filter.cameraRaw` 测 23 趟管线，`PHOTOCRAFT_FORCE_GPU=1`；默认 CPU 画布首帧 Cr WebGPU 725.9 / Cr GLES 752.8 ms） | Cr WebGPU | 848–1,190 | 46.45–49.27 | 10.87–12.06 / 0.53–0.54（异步） | 786–787（~21 KB） | 3 调整层+样式 `gpu-full` 1,136–1,143 cmds；Camera Raw **GPU** 4,321–4,704 ms | 703–761 / 53–58 |
| 〃 | Cr GLES | 1,206–1,239 | 56.18–57.09 | 4.18–4.26 / 51.09–51.84 | 3,327–3,376（4.2×，~50 KB） | 3 调整层+样式 `gpu-rect` 10,721 cmds；摸底 Camera Raw 退 CPU 372–400 ms（正式版已修） | 717–722 / 27 |
| 〃 | FF GLES | 831–1,294 | 24.50–25.35 | 4.84–5.07 / 19.06–20.00 | 3,323–3,346 | 3 调整层+样式 `gpu-rect` 5,466–5,624 cmds；摸底 Camera Raw 退 CPU 5,654–5,768 ms | 617–656 / 48–49 |
| CADCraft（`apartment.dxf` 331 图元，模型空间 + `Layout1` `mview.polygonal`；WebGPU 默认 `Stencil8`，GLES 传 `CADCRAFT_STENCIL=0`） | Cr WebGPU | 714.8–756.4 | 56.06–59.27 | 17.13–18.91 / 0.56–0.62（异步） | 273 | `Layout1` 多边形裁剪（原 §2.3 口径）：GPU `Stencil8` 89.2–95.6 ms / **253** cmds/帧 | 35 / 9 |
| 〃 | Cr GLES | 838.2–859.0 | 66.26–66.29 | 7.37 / 57.73–57.80 | 1,048（3.8×） | 默认 `Stencil8` 空白；`CADCRAFT_STENCIL=0` CPU `PolyClip` 112.2–112.3 ms / **983** cmds/帧 | 36 / 9–10 |
| 〃 | FF GLES | 777.6–835.8 | 32.79–32.84 | 8.97–9.62 / 23.46–23.49 | 1,047 | 默认 `Stencil8` 空白；`CADCRAFT_STENCIL=0` CPU `PolyClip` 56.3–61.3 ms / **982** cmds/帧 | 36 / 9 |
| SolidCraft（`--sample` `Sample Plate`，带 `is_webgl` 1 行补丁；旋转 + `parameters.change` `thickness 8→22`/`width 80→115 mm`） | Cr WebGPU | 1,805.6–1,817.3（管线 10.8–11.0 s） | 146.34–156.94 | 10.75–11.89 / 0.75–0.87（异步） | 1,070–1,073（~60 KB） | 改参重建 955–1,183 ms（含重绘 1,765–1,993）；`Depth32FloatStencil8`/OIT/共享边/GPU 细分 | 229–234 / 33 |
| 〃 | Cr GLES | 1,899.8–1,952.9（管线 6.7–6.8 s） | 155.82–156.55 | 10.00–10.34 / 146.21–147.47 | 4,820–4,831（4.5×，99–109 KB） | 未修 `is_webgl` 空白；改参重建 988–1,035 ms（含重绘 1,791–1,838）；`Depth32FloatStencil8`/1× MSAA，CPU 细分/透明/边线 | 237–244 / 33 |
| 〃 | FF GLES | 2,171.3–2,189.7（管线 5.4–6.9 s） | 43.58–44.87 | 11.70–12.02 / 32.15–33.68 | 4,814 | 未修 `is_webgl` 空白；改参重建 778–900 ms（含重绘 1,584–1,705）；特性同 Cr GLES | 300–308 / 41 |

- **口径提醒**：WebGPU 路径 GPU Worker 仅做录制与异步提交，光栅化跑在浏览器 GPU 进程的 SwiftShader 上，故其“GPU Worker 忙”远低于同步等待的 GLES，不可直接横向当作渲染耗时对比。
- **尚未解决与未测边界**：三款均未在真硬件 GPU 上实测（尤其是 SolidCraft 大装配体在 WebGL 2 退 CPU 细分/剔除/边线后的实际帧率差距）；Linux WebKit 26.6 均无法开窗，真 macOS/iOS Safari Worker WebGL 2/WebGPU 尚未实测（见 [gui.md](gui.md)、[webgpu.md](webgpu.md)）；CADCraft 0.21.0 本身尚未实现三维视图。
