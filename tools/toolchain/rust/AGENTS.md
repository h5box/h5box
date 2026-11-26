# AGENTS.md

## 项目导航
- 在盒外构建 WALI Rust 程序与回归夹具。入口是各 `build-*.sh` 脚本。
- 图形示例在 `h5box-toolchain-rust:g14` 构建，需要已装好的 Wayland、GLES 与 libwebgpu 静态库。
- ArtCraft 应用用 `build-craft.sh`，参数给 `craft/` 下的配方。宿主 HarfBuzz 构建用 g++。

## 项目目录树
```text
rust/
├── egui-demo/           同一份 eframe 示例：glow、wgpu（GL）、webgpu（经 h5box-wgpu）、webgpu wgpu 四种编法
│   └── src/main.rs      窗口内容、操作记录、帧读回
├── h5box-wgpu/          wgpu 30 的自定义后端，经 libwebgpu 到浏览器的 WebGPU
│   └── src/ffi.rs       由 tools/gen-webgpu.mjs 生成，不手改
├── rustix-038-check/    rustix 0.38 的 WALI ABI 夹具
├── rustix-epoll-check/  rustix 1.1 的 epoll 回归夹具
├── wgpu-rs-triangle/    wgpu 30 的三角形：按特性编 gles、webgpu、两条都开三种
├── wgpu-rs-compute/     wgpu 计算示例，只走 WebGPU
├── wl-clipboard/       wl-copy、wl-paste 的上游锁文件，配方 build-wl-clipboard.sh
├── craft/              ArtCraft 应用的版本、构建参数和专用补丁
│   └── wordcraft/      桌面版与命令行版共用的应用补丁
└── patches/             Rust 标准库及第三方 crate 补丁
```

## 项目架构图
```mermaid
flowchart TB
  lock["各示例与夹具的 Cargo.lock"]
  patch["patch-wasm-linux.sh、patch-rustix.sh：拷出 crate、改条件与 ABI、写 Cargo 配置"]
  build["cargo 交叉编译（-Zbuild-std）；static-dl.sh 按程序静态链进 EGL、Wayland、xkbcommon"]
  prep["tools/prepare-wasm.mjs：预处理（含 Asyncify）"]
  pkg[("程序包 w10/apps-*.tgz")]
  lock --> patch --> build --> prep --> pkg
```

## 项目文档
- [Rust 工具链](../../../docs/toolchain-rust.md)记构建方法、版本与 ABI 取舍。
- [WebGPU](../../../docs/webgpu.md)记浏览器支持与测量结果。

## 项目约束
- 构建脚本只修改工作目录里的 crate 副本。保留 registry 源包和许可。
- ArtCraft 工作区和附加资源用 git archive 展开。Git 与 registry 依赖一同 vendor，修改后清空校验表的 files。
- wgpu 与 egui 的构建共用 `static-dl.sh` 的 `static_dl`、`static_dl_link`。新参数须保持原脚本的默认产物一致。
- 只走 WebGPU 的程序不得链进 wgpu-core、wgpu-hal、naga（`build-wgpu-rs.sh`、`build-egui.sh` 查 crate 清单）。

## 项目记忆
- 11-26 09:24 eframe 0.37 保留 winit 0.30。rustix 0.38 与 1.1 补丁能同时应用。
- 11-26 09:24 epoll 的 WALI 事件是 12 字节。egui 的 polling 路径打开 `--wali-epoll`。
