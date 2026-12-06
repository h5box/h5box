# PhotoCraft / CADCraft / SolidCraft 显卡摸底报告

- 分支：`task/craft-gpu-probe`（基于 `win/main` `009918ab1c28d6491751e6144bf1662aaa05c7fb`）
- 当前进度：**全部完成**（PhotoCraft 0.23.1、CADCraft 0.21.0、SolidCraft 0.57.0 均完成只读清单、盒内编译与四浏览器实测，含 SolidCraft 品牌许可清点与三程序对照建议）。
- 未改动禁止路径：`src/`、`tests/`、`tools/release/`、`.github/`、`tools/toolchain/rust/craft/`、`tools/toolchain/rust/patches/`、`w10/` 均未改动。

---

## 1. 环境准备

- 在任务工作目录内基于 `009918ab` 经 `h5box-toolchain-rust:sc3` 与 `with-lock.mjs` 编出全新 `wayland-root`（`libwayland-client.a`、`libwayland-egl.a`、`libxkbcommon.a`、`libEGL.a`、`libGLESv2.a`、`libwebgpu.a`），`npm run build` 编出 `dist/`。
- `repo/node_modules` 以只读符号链接指向与当前 `package-lock.json` 逐字节一致的回归依赖缓存；从 `w10/apps-sc3g-deck-pdf.tgz` 提取 `busybox.wasm`、`fonts-noto-sans-sc.tar.gz`、`fonts-office.tar.gz` 供临时根镜像使用。
- 磁盘：开始时 30 GiB 可用；PhotoCraft 完成后 31 GiB 可用（清理 `work/photocraft/` 后继续 CADCraft）。

---

## 2. PhotoCraft 0.23.1 过程与结果

- 钉定：`https://github.com/storytold/photocraft`，标签 `v0.23.1`，提交 `45066c48292e92229ada3459a83453439514c83d`。
- 耗时：约 1 小时 35 分钟（含等待另一项 `regress` 释放队列锁 15 分钟），在 3 小时时间盒内完成。
- 关键过程与踩坑：
  1. `h5box-wgpu` 副本把 `wgpu` 从 `30.0.2` 调为 `30.0.1` 以匹配 PhotoCraft `Cargo.lock`。
  2. `build-craft.sh` 硬编码只匹配 `rustix-1.1.6`，PhotoCraft 锁 `rustix-1.1.5`；原型按 `rustix-1.1.*` 套用 `rustix-1.1-wali-syscall.patch`（`--fuzz=0`，偏移 -2 行通过）。
  3. 首次 `cargo check` 仅 2 个 vendor crate 报错：`sysinfo-0.40.1`（`Cargo.toml` 含 `not(target_arch = "wasm32")` 导致漏链 `libc`）与 `mio-1.2.3`（`target_family = "wasm"` 触发 `compile_error!`）；对 `sysinfo`、`mio`、`tokio` 跑 `patch-craft-platform.sh` 后 0 报错通过。
  4. 首次链接产物导入检查检出 4 个 `__wbindgen_*` 导入：原因是原型脚本初版 `craft-*` 未加引号被目录内 `craft-i18n.rev` 展开，导致 `craft-ui` 未经 `patch-craft-platform.sh` 改写而走了浏览器分支；加引号补打全部 `craft-*` 后 `wasm-bindgen`/`web-sys`/`js-sys` 清零，最终普通依赖 496 个，177 个导入中 0 个 `fork`、0 个 `__wbindgen_*`。
  5. 首次浏览器实跑已成功开窗并编完 `Rgba32Float` 合成器，但打开 `great-wave.jpg` 报 `0.0 GB is free`：定位到 `crates/raster/src/memory/system.rs` 的 `cgroup_limits()` 因 h5box `procfs` 无 `/proc/self/cgroup` 走 fail-closed 返回 `Some(0)`；在原型中对 WALI 返回 `CgroupLimits::NotConstrained`（使 `/proc/meminfo` 的 2 GiB 生效）后正常打开。
  6. 实测证实 `CameraRawDevelop` 的 `camera_raw_tone.wgsl` 在 Chromium GLES 与 Firefox GLES 上均因 `naga 30.0.1` 将 `select(vec4<u32>, ...)` 译成 GLSL ES 3.00 不支持的 `mix(uvec4, uvec4, bvec4)` 而编译失败，自动无感退回 CPU 显影；Chromium WebGPU 上则正常走 GPU 显影。
- 偏差说明：
  - 上游仓库无二进制 RAW 样例文件（仅有 `crates/raw/src/testgen.rs` 测试生成器），故以 10.0 MP 实拍图 `docs/images/multi-channel-editing/great-wave.jpg`（3859×2594）执行主场景，并通过 `filter.cameraRaw` 菜单命令触发同一套 23 趟 `CameraRawDevelop` GPU 管线。
  - 原型在效果测试阶段通过 `--control` 的 `select.modify.contract` 参数名未收缩选区导致前景测试层 `FxBadge` 铺满画布，但仍完整触发了 3 个调整图层 + Drop Shadow + Outer Glow 的 GPU 合成与 `effect_maps` 管线（`lastRefresh` 为 `gpu-full`/`gpu-rect`，0 次 CPU 合成回退）。
- 详细清单、构建体积与四浏览器实测数据见 [`docs/craft-gpu.md`](../craft-gpu.md)。

---

## 3. CADCraft 0.21.0 过程与结果

- 钉定：`https://github.com/storytold/cadcraft`，标签 `v0.21.0`，提交 `8c0f7658a3cadea9c9b303bd1cc80b5108328bc6`。
- 耗时：约 20 分钟（远小于 2 小时时间盒）。
- 关键过程与踩坑：
  1. `h5box-wgpu` 副本调为 `wgpu 30.0.1` 以匹配 `Cargo.lock`。根 `Cargo.toml` 的 `egui-wgpu = "0.37"` 需改为 `default-features = false`，否则会经特性合并拉进 `wgpu/vulkan`（`ash`）。
  2. 首次 `cargo check` 仅 1 处 vendor 报错：`craft-dwg-0.1.0/build.rs:9` 判 `arch == "wasm32"` 未排除 `os == "linux"`，将条件改为 `(arch == "wasm32" && os != "linux")` 并清理缓存目标后 0 报错通过。桌面版另条件禁用了 `hidapi`（SpaceMouse）与 `winit/x11`。
  3. 干净全量构建 299.30 s，峰值 RSS 10.17 GiB；wasm 原始 47.80 MiB / 预处理 36.69 MiB / `gzip -9` 13.78 MiB；175 个导入中 0 个 `fork`、0 个外来模块。
  4. **重要实测发现**：首轮按默认参数跑四浏览器时，Chromium WebGPU 画面与 `Layout1` 多边形裁剪视口均正常，但 Chromium GLES 与 Firefox GLES 全部呈现空白灰屏（`ok: true` 且无报错，但检查截图发现整窗未绘制）。追踪定位到 `eframe` 的 `stencil_buffer: 8`（`TextureFormat::Stencil8`）经 `egui-wgpu` 带 `TEXTURE_BINDING` 建纹理，使 `wgpu-hal/gles` 对 `GL_TEXTURE_2D` 调 `glTexStorage2D(GL_STENCIL_INDEX8)`（WebGL 2 不支持模板纹理），令 `draw_fbo` 不完整而丢弃所有绘制。改传内置开关 `CADCRAFT_STENCIL=0` 后两条 GLES 通路立即正常绘制且五边形视口仍由 CPU `PolyClip` 精确裁剪，随后在空闲宿主机（load 0.79）完成两遍交换次序正式量数。
- 偏差说明：
  - CADCraft 0.21.0 尚未实现三维视图（`viewcube.rs:9-11` 与 `ROADMAP.md:82,140`），故以 `examples/apartment.dxf` 的模型空间缩放平移 + 图纸空间 `Layout1` 新建五边形裁剪视口（`mview.polygonal`）作为实测场景，并专门覆盖了其唯一的非基础管线特性（`Stencil8` 模板裁剪）。
- 详细清单、构建体积与四浏览器实测数据见 [`docs/craft-gpu.md`](../craft-gpu.md)。

---

## 4. SolidCraft 0.57.0 过程与结果

- 钉定：`https://github.com/tangency-labs/solidcraft`，标签 `v0.57.0`（摸底启动时已发布，按要求用最新版），提交 `7e2995b7b28dc8bde00ff9159c191839a95634f6`。未开启 `backend-occt`（LGPL）。
- 耗时：约 1 小时 10 分钟（在 2 小时时间盒内完成，含一次全量构建 26 分钟与一次加 `wgpu-hal` `is_webgl` 补丁后的 19 分钟增量重编）。
- 关键过程与踩坑：
  1. `h5box-wgpu` 本身已是 `wgpu 30.0.2`，与 SolidCraft `Cargo.lock` 一致。根 `Cargo.toml` 关 `egui-wgpu` 默认特性；`crates/{gpu,viewport-gpu,window-gpu}` 去掉 `metal`/`vulkan`/`dx12`/`x11`/`accesskit`/`links`（`crates/window-gpu/src/runner.rs` 3 处 AccessKit 调用加 `#[cfg(not(target_arch = "wasm32"))]`）。
  2. `vendor/winit`（path 依赖、无 git 提交号，且带本地 Wayland 手势补丁）与 `vendor/egui/crates/egui-winit`（单行 `clipboard` 特性）不能直接用 `patch-craft-platform.sh` 内建特判；传入非特判标签仅重写 `cfg` 后，由原型补丁手移 `kwin_blur`、`rustix/system` 与 `arboard`。
  3. 首次 `cargo tree` 检出 `gerber-types` 经 `chrono-0.4.45` 拉入 `wasm-bindgen`/`js-sys`，以及 `keyring` 经 `zbus-4.4.0` 拉入 `async_process::Command::new`（`fork`）；对 `chrono-0.4.45` 跑 `patch-craft-platform.sh` 并给 `zbus-4.4.0` 补上禁 `Command::new`（另在 `apps/solidcraft/src/main.rs` 跳过 `watchdog::supervise()` 与 `gpu_probe::run_for_launch()`）后，普通依赖 576 个，176 个导入中 0 个 `fork`、0 个外来模块。
  4. 上游 `[profile.release]` 默认设 `debug = "line-tables-only"`；为与其他 Craft 程序同口径，构建显式设 `CARGO_PROFILE_RELEASE_DEBUG=false` 与 `STRIP=symbols`。干净全量构建 1,570.66 s（26m 10s），峰值 RSS 40.37 GiB；wasm 原始 203.57 MiB / 预处理 165.17 MiB / `gzip -9` 64.60 MiB。
  5. **重要实测发现**：首轮 `diag` 时 Chromium WebGPU 开箱即用（`Sample Plate`、`Depth32FloatStencil8`、OIT、共享边线、GPU 细分计算着色器与参数修改重建全部正常），但 Chromium GLES 与 Firefox GLES 均整窗空白且全部 `sc_tris_*` 管线报 `ERROR: 0:61/81: 'invariant' : Cannot be qualified as invariant.`。定位到 `wgpu-hal-30.0.2/src/gles/adapter.rs:292` 把 `is_webgl` 写为 `cfg!(any(webgl, Emscripten))`，在 WALI 上为 `false`，导致 `naga` 给片元着色器输出了 WebGL 2 禁止的 `invariant gl_FragCoord;`。对 WALI 补上 1 行 `is_webgl: true` 增量重编后，两条 GLES 通路零报错完整渲染，随后在空闲宿主机（load 0.97）完成两遍交换次序正式量数与 WebKit 检查。
  6. 品牌许可清点结果见 [`docs/craft-gpu.md`](../craft-gpu.md) 第 3.4 节：`ATTRIBUTION.md` 中归 `LicenseRef-SolidCraft-Brand` 的界面 SVG 图标共 **497 个**（`model/` 380、`flat/` 103、`small/` 10、`workspace/` 4），另有 27 个品牌/应用图标文件（含直接编入二进制的 `crates/viewport/src/app_icon.rs`）及 2 个第三方商标图标（Discord、Ko-fi）。
- 偏差说明：
  - 实测使用内置 `--sample`（`Sample Plate`）完成旋转与参数修改重建（`thickness 8→22 mm`、`width 80→115 mm`）；未单测大型多零件装配体下的大装配 GPU 剔除/共享边线差距（已在清单表中按源码逻辑与实测 `GpuTarget` 标明 WebGL 2 退回 CPU）。
  - 三个程序均未动任何禁止路径，原型的 `wgpu-hal` 1 行补丁仅存于 `prototypes/craft-gpu/solidcraft/wgpu-hal-gles-is-webgl.patch`，未改动 `tools/toolchain/rust/patches/`。

---

## 5. 工作站留存文件与收尾核对

- 工作目录 `~/h5box-toolchain/w84-gpu-probe/` 已删除 `work/`、`wayland-src/`、`base-apps/`、`scripts/`、`repo/node_modules`、`repo/dist`，最终可用空间 **35 GiB**。
- 留存文件合计 **67 个**（`logs/` 1.2 MiB、`screenshots/` 11 MiB），校验和清单已写入 `~/h5box-toolchain/w84-gpu-probe/SHA256SUMS`（`sha256sum -c SHA256SUMS` 全通过），包含：
  - 三个程序的构建、打包、检查日志、依赖列表 `crates.txt`、`static-dl.log` 与原始两轮量数 JSON（`logs/{photocraft,cadcraft,solidcraft}/`）；
  - 三个程序在 Chromium WebGPU、Chromium GLES、Firefox GLES 下各场景截图及 CADCraft `Stencil8` / SolidCraft `invariant` 未修前空白对照截图（`screenshots/{photocraft,cadcraft,solidcraft}-*.png`，共 30 张）。
- 未做成的项：无。三个程序均在各自时间盒内完成源码清单、盒内编译与四浏览器实测。
