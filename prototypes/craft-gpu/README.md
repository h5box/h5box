# Craft 显卡摸底原型（PhotoCraft / CADCraft / SolidCraft）

这里放显卡摸底阶段用的最小原型配方、补丁与浏览器量数脚本（长期结论见 [`docs/craft-gpu.md`](../../docs/craft-gpu.md)）。不接进主构建，也不改 `tools/toolchain/rust/{craft,patches}/`。

## 目录

- `probe-harness.mjs`：四个浏览器通路（Chromium WebGPU、Chromium GLES、Firefox GLES + Xvfb、WebKit）与 `self.h5boxGpu` / `/proc/<pid>/stat` / `box.usage()` 共用驱动。
- `photocraft/`：PhotoCraft 0.23.1（`45066c48`）
  - `photocraft-gpu-probe.patch`：切 `eframe` 到 `wgpu_no_default_features`、接 `h5box_wgpu::pick`（先 WebGPU、无 adapter 退 GLES）、加 `PHOTOCRAFT_FORCE_GPU=1` 绕过软件渲染器保护以便在 SwiftShader/llvmpipe 下实测 GPU 通路、以及 `crates/raster/src/memory/system.rs` 绕过 h5box 无 `/proc/self/cgroup` 的 fail-closed。
  - `build.sh`：在 `h5box-toolchain-rust:sc3` 里拉取、vendor、打平台与原型补丁并构建 `photocraft.raw.wasm` 与 `ctl.raw.wasm`。
  - `ctl.c`：盒内连 `127.0.0.1:<port>` 与 `--control` 通信的最小 C 客户端（PhotoCraft 与 CADCraft 共用）。
  - `bench.mjs`：在 `h5box-playwright:1.63-all` 里跑四条浏览器通路并记录首帧、缩放平移、滤镜与 Camera Raw 指标及截图。
- `cadcraft/`：CADCraft 0.21.0（`8c0f7658`）
  - `cadcraft-gpu-probe.patch`：根 `Cargo.toml` 关 `egui-wgpu` 默认特性、`apps/cadcraft` 切 `eframe/wgpu_no_default_features` 并接 `h5box_wgpu::pick`、对 WALI 条件禁用 `hidapi`（SpaceMouse）与 `winit/x11`。
  - `build.sh`：在 `h5box-toolchain-rust:sc3` 里拉取、vendor、打平台补丁（含 `craft-dwg-0.1.0/build.rs` 条件修正）与原型补丁并构建 `cadcraft.raw.wasm` 与 `ctl.raw.wasm`。
  - `bench.mjs`：在 `h5box-playwright:1.63-all` 里跑四条浏览器通路（GLES 通路传 `CADCRAFT_STENCIL=0` 规避 WebGL 2 `Stencil8` 纹理问题），记录模型空间缩放平移与 `Layout1` 多边形裁剪视口指标及截图。
- `solidcraft/`：SolidCraft 0.57.0（`7e2995b7`）
  - `solidcraft-gpu-probe.patch`：关 `egui-wgpu` 默认特性、`crates/{gpu,viewport-gpu,window-gpu}` 去掉 `metal`/`vulkan`/`dx12`/`x11`/`accesskit`、手改 `vendor/winit`（去 `kwin_blur` 与 `rustix/system`）和 `vendor/egui/crates/egui-winit`（去 `arboard`）、`apps/solidcraft` 接 `h5box_wgpu::pick` 并对 WALI 跳过子进程 `watchdog`/`gpu_probe`。
  - `zbus-4.4-no-spawn.patch`：屏蔽 `keyring` 带入的 `zbus-4.4.0` 中 `async_process::Command::new`，保持 0 `fork` 导入。
  - `wgpu-hal-gles-is-webgl.patch`：在 `wgpu-hal-30.0.2/src/gles/adapter.rs` 对 WALI 置 `is_webgl: true`，让 `naga` 面向 WebGL 2 省略片元着色器 `invariant gl_FragCoord;`。
  - `build.sh`：在 `h5box-toolchain-rust:sc3` 里拉取、vendor、打平台补丁（含 `chrono-0.4.45`）与上述原型补丁并构建 `solidcraft.raw.wasm` 与 `ctl.raw.wasm`。
  - `bench.mjs`：在 `h5box-playwright:1.63-all` 里以 `--sample` 跑四条浏览器通路，记录首帧、管线就绪、3D 旋转与 `parameters.change` 参数重建指标及截图。

## 重做方式（以 PhotoCraft 为例）

1. 先按 `docs/toolchain.md` 与 `docs/webgpu.md` 编好 `wayland-root`（含 `libwayland-client.a`、`libwayland-egl.a`、`libxkbcommon.a`、`libEGL.a`、`libGLESv2.a`、`libwebgpu.a`），再 `npm run build` 生成 `dist/`。
2. 在 `h5box-toolchain-rust:sc3` 容器里挂载仓库到 `/repo`、`wayland-root` 所在目录到 `/wayland-src`、可写工作目录到 `/work`，跑：
   ```sh
   bash /repo/prototypes/craft-gpu/photocraft/build.sh
   ```
3. 盒外预处理与打镜像（`prepare-wasm.mjs` 不加 `-O`，同既有 Craft 程序）：
   ```sh
   node tools/prepare-wasm.mjs "$WORK/out/photocraft.raw.wasm" "$WORK/out/photocraft.wasm"
   node tools/prepare-wasm.mjs "$WORK/out/ctl.raw.wasm" "$WORK/out/ctl.wasm" -O
   node tools/mkrootfs.mjs "$WORK/out/photocraft.h5img" --apps "$APPS_DIR" --extra "$EXTRA_DIR:/"
   ```
   其中 `$APPS_DIR` 放 `busybox.wasm`、`fonts-noto-sans-sc.tar.gz`、`photocraft.wasm`、`ctl.wasm`，`$EXTRA_DIR/tmp/great-wave.jpg` 放上游 `docs/images/multi-channel-editing/great-wave.jpg`。
4. 在 `h5box-playwright:1.63-all`（`--init --shm-size=2g`）里跑量数：
   ```sh
   node /repo/prototypes/craft-gpu/photocraft/bench.mjs \
     --repo /repo --image /work/out/photocraft.h5img --shots /shots --out /work/out/pc-bench.json --mode all
   ```
