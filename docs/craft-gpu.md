# PhotoCraft / CADCraft / SolidCraft 显卡摸底

> 状态：2026-12-07。PhotoCraft 0.23.1 已完成源码清单与盒内实测；CADCraft、SolidCraft 随后补齐。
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

（待测）

---

## 3. SolidCraft

（待测）
