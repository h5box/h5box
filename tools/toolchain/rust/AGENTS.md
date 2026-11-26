# AGENTS.md

## 项目导航
- 在盒外构建 WALI Rust 程序与回归夹具。入口是各 `build-*.sh` 脚本。
- 图形示例在 `h5box-toolchain-rust:g14` 构建，需要已装好的 Wayland 与 GLES 静态库。

## 项目目录树
```text
rust/
├── egui-demo/           同一份 eframe 示例，分别选 glow 与 wgpu
│   └── src/main.rs      窗口内容、操作记录、帧读回
├── rustix-038-check/    rustix 0.38 的 WALI ABI 夹具
├── rustix-epoll-check/  rustix 1.1 的 epoll 回归夹具
├── wgpu-rs-triangle/    wgpu 30 的 GLES 三角形示例
└── patches/             Rust 标准库及第三方 crate 补丁
```

## 项目架构图
`Cargo.lock` → 补丁脚本生成本地 crate → cargo 交叉链接 → `prepare-wasm.mjs` → 程序包

## 项目文档
- [Rust 工具链](../../../docs/toolchain-rust.md)记构建方法、版本与 ABI 取舍。
- [WebGPU](../../../docs/webgpu.md)记浏览器支持与测量结果。

## 项目约束
- 构建脚本只修改工作目录里的 crate 副本。保留 registry 源包和许可。
- 三角形与 egui 共用 `static-dl.sh`。新参数须保持原脚本的默认产物一致。

## 项目记忆
- 11-26 09:24 eframe 0.37 保留 winit 0.30。rustix 0.38 与 1.1 补丁能同时应用。
- 11-26 09:24 epoll 的 WALI 事件是 12 字节。egui 的 polling 路径打开 `--wali-epoll`。
