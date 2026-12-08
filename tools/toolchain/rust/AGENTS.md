# AGENTS.md

## 项目导航
- 在盒外构建 WALI Rust 程序与回归夹具。入口是各 `build-*.sh` 脚本。
- 图形示例在 `h5box-toolchain-rust:g14` 构建，需要已装好的 Wayland、GLES 与 libwebgpu 静态库。
- Craft 应用用 `build-craft.sh` 接 `craft/*.env`（办公四件、三维建模、CAD）；宿主 HarfBuzz 用 g++。
- 三维建模图标与补丁验证：`node --test tests/unit/modeling-icons.test.ts tests/unit/modeling-patches.test.ts`。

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
├── wl-clipboard/        wl-copy、wl-paste 的上游锁文件，配方 build-wl-clipboard.sh
├── craft/               应用配方（wordcraft、gridcraft、deckcraft、pdfcraft、modeling、cadcraft.env）
│   ├── modeling-icons/  三维建模 504 枚自绘界面图标（Apache-2.0）；单测 modeling-icons.test.ts 验
│   ├── modeling-third-party-licenses.txt  三维建模内置许可全文（由 gen-modeling-licenses.py 生成）
│   └── gen-modeling-licenses.py           按 crates.txt 与 vendor 目录重生成三维建模许可全文
└── patches/             Rust 标准库、第三方 crate 及各 Craft / 三维建模 / CAD 补丁（modeling-patches.test.ts 验）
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
- `build-craft.sh` 加开关（`CRAFT_WEBGPU`、`CRAFT_REMOVE_FILES` 等）后，已有程序各跑 prepare 逐文件比对不变。
- wgpu 与 egui 的构建共用 `static-dl.sh` 的 `static_dl`、`static_dl_link`。新参数须保持原脚本的默认产物一致。
- 只走 WebGPU 的程序不得链进 wgpu-core、wgpu-hal、naga（`build-wgpu-rs.sh`、`build-egui.sh` 查 crate 清单）。

## 项目记忆
- 11-26 09:24 eframe 0.37 保留 winit 0.30。rustix 0.38 与 1.1 补丁能同时应用。
- 11-26 09:24 epoll 的 WALI 事件是 12 字节。`patch-rustix.sh` 总打 rustix 1.1 的 epoll 补丁。
- 11-27 14:10 GridCraft（`craft/gridcraft.env`）复用 6 条 WordCraft vendor 补丁并设 `CRAFT_FONTCONFIG=0`。
- 11-28 01:15 GridCraft 在 sc1 实编，两个程序不导入 fork；它的锁文件只由取依赖前补丁改，Git 依赖另钉 craft-libs、egui 的提交。
- 11-30 23:00 办公程序的选择框走 portal：libdbus 静态链入（`../build-dbus.sh`、`static-dl.sh` 的 `dbus` 项）。
- 11-30 23:00 程序不得导入 `SYS_fork`，否则整个程序过 Asyncify（WordCraft 8 分钟跑不完）：rfd、zbus、libdbus 的起进程处已堵。
