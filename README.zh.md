<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/logo/h5box-wordmark-dark.svg">
  <img src="docs/logo/h5box-wordmark-light.svg" alt="h5box" width="280">
</picture>

[![在线体验: h5box.dev](https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E4%BD%93%E9%AA%8C-h5box.dev-ff6a00)](https://h5box.dev/)
[![Release](https://img.shields.io/github/v/release/h5box/h5box?label=release)](https://github.com/h5box/h5box/releases/latest)
[![性能](https://img.shields.io/endpoint?url=https%3A%2F%2Fh5box.github.io%2Fh5box%2Fbadges%2Fsummary.json&label=%E6%80%A7%E8%83%BD)](https://h5box.github.io/h5box/)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
[![Browsers: Chromium · Firefox](https://img.shields.io/badge/browsers-Chromium%20%7C%20Firefox-brightgreen)](#浏览器支持与限制)
[![Node.js ≥ 22.18](https://img.shields.io/badge/node-%E2%89%A522.18-339933)](package.json)
[![ABI: WALI · WASI · ARM64](https://img.shields.io/badge/ABI-WALI%20%7C%20WASI%20%7C%20ARM64-informational)](#能力一览)

[English](README.md) · [快速开始](#快速开始) · [截图画廊](#截图画廊) · [能力一览](#能力一览) · [架构](#架构) · [性能](#性能) · [文档目录](docs/README.md)

**h5box 是跑在浏览器标签页里的 Linux 兼容内核与人机共享桌面。**<br>
不用服务器，打开网页就是一台 AI 和人一起用的电脑。<br>
**[▶ 在线体验](https://h5box.dev/)**：打开就是浏览器桌面，另有 [开发者视图](https://h5box.dev/dev.html)。<br>
<sub>2026 年 12 月 10 日开源（Apache-2.0）</sub>

<img src="docs/deckcraft-box-desktop-zh.png" alt="h5box 浏览器桌面：桌面图标、任务栏与在标签页中运行的办公演示程序" width="780">

*浏览器桌面（`/`）：内置 Wayland 合成器、桌面外壳与在标签页中运行的办公演示程序（支持 `?lang=en` / `?lang=zh`）。*

</div>

盒子里直接跑真实的 Linux 用户态程序（shell、Python、Node、git、桌面与办公创作程序），不需要服务器。AI 和人都能看见、都能操作同一台电脑（用户输入始终优先）。沙箱边界就在盒子里面和盒子外面，轻量与性能优先。作者已在多个生产项目中使用 h5box。

## 能做什么

- **给 AI agent 当执行沙箱**：把模型循环留在你的页面或后端，把 shell 命令、文件读写、Python/Node 脚本、桌面软件与 `ctl` 自动化交给用户浏览器里的 box 执行；附带资源上限、审计记录、检查点回滚与宿主命令，无需为每个用户维护云端容器。
- **嵌进产品页面的人机共享电脑**：把终端、文件窗口或完整桌面直接挂进产品页面，让用户实时看到 AI 正在做什么、拖入本地文件并随时接管键鼠（用户输入始终优先）；需要强隔离时用 `boot({ frame })` 把盒子隔到专用源。
- **浏览器里跑 Linux 工具链与 Python/Node**：在标签页中直接运行 BusyBox、GNU 工具、git、sqlite3、FFmpeg、ripgrep、fd 与 Python 3.14（含 numpy、pandas、matplotlib 等 23 个预编包），并可按需开启实验性 Node.js 运行 Vite、Next.js 等前端项目；大程序第一次用到才下载并缓存在本地。
- **标签页里的办公、CAD、三维建模与图像编辑**：借助内置 Wayland 合成器与 WebGL 2 / WebGPU 桥，在浏览器桌面中运行文档、表格、演示、PDF、三维建模、CAD 与图像编辑 7 款桌面与命令行合一软件，同时保留命令行和每进程 `ctl` 控制口。
- **免服务器的教学实验、交互文档与离线演示**：纯静态文件即可托管，打开网页就能跑真实 Linux 命令、Python 分析、本地 Web 服务（经 Portal 预览）或 Web Serial 串口调试；文件留在浏览器存储或用户授权的本地目录中，适合课堂、文档沙盒与离线演示。

## 截图画廊

除上方的浏览器桌面（办公演示）与开发者视图外，下面是更多在 h5box 盒内运行的真实程序：

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/cadcraft-model.png" alt="CADCraft 在 h5box 盒内编辑户型 DXF 图纸" width="420"><br>
      <strong>CAD（<code>CADCraft</code>）</strong>—— DXF/DWG 编辑、视口裁剪、CLI 与 <code>ctl</code>
    </td>
    <td width="50%" align="center">
      <img src="docs/photocraft-workspace.png" alt="PhotoCraft 在 h5box 盒内进行图层与色彩图像编辑" width="420"><br>
      <strong>图像编辑（<code>PhotoCraft</code>）</strong>—— 多图层、27 种格式含 RAW、GPU Camera Raw
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/gridcraft-box-desktop-zh.png" alt="GridCraft 表格程序在 h5box 桌面中运行" width="420"><br>
      <strong>表格（<code>GridCraft</code>）</strong>—— 公式计算、单元格内嵌图片、CLI 与 <code>ctl</code>
    </td>
    <td width="50%" align="center">
      <img src="docs/readme-pdfcraft-16x10.png" alt="PdfCraft 在 h5box 盒内渲染并批注中文 PDF" width="420"><br>
      <strong>PDF（<code>PdfCraft</code>）</strong>—— 无内嵌字体中文渲染、批注、表单与签名验签
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/modeling-part-zh.png" alt="SolidCraft 三维建模参数化零件视口在 h5box 中运行" width="420"><br>
      <strong>三维建模（<code>SolidCraft</code>）</strong>—— 参数化建模、STEP/IGES/STL/glTF、WebGPU / WebGL 2
    </td>
    <td width="50%" align="center">
      <img src="docs/llama-api-desktop.png" alt="盒内浏览器与 foot 终端并排调用本地 llama-server 对话" width="420"><br>
      <strong>盒内浏览器、<code>foot</code> 与 <code>llama.cpp</code>（原型）</strong>—— 本地 <code>/v1</code> 接口与对话（<a href="docs/llama.md">docs/llama.md</a>，v0.11）
    </td>
  </tr>
</table>

## 能力一览

| 领域 | 能力说明 | 手册 |
| --- | --- | --- |
| **内核与进程** | Worker 里的 TypeScript 内核：`fork`/`execve`/`posix_spawn`、`pthread` 与 futex、信号（计算循环中也可送达）、管道、伪终端、TCP/UNIX 套接字、`epoll`、`inotify`、资源上限（默认 96 进程 / 256 任务）与审计记录 | [architecture.md](docs/architecture.md) · [process-start.md](docs/process-start.md) · [limits.md](docs/limits.md) · [audit.md](docs/audit.md) |
| **程序与运行时** | WALI 编译的 C/C++/Rust 用户态（BusyBox、bash、GNU coreutils/grep/sed/awk/make、git、curl、sqlite3、FFmpeg、rg、fd、jq、vim、lua、ssh），Python 3.14（`dlopen` + 23 个预编包），内核直跑 WASI preview1 与 `wasi-threads`，实验性 Node.js（默认关闭） | [userland.md](docs/userland.md) · [dynamic-loading.md](docs/dynamic-loading.md) · [wasi.md](docs/wasi.md) · [third-party-programs.md](docs/third-party-programs.md) |
| **桌面与应用** | Wayland 子集合成器、桌面外壳（文件资源管理器、任务管理器、记事本、支持 Playwright/`pywebview` 的内置浏览器）、`foot` 终端、7 款带每进程 `ctl` 的桌面与命令行合一程序 | [display.md](docs/display.md) · [desktop.md](docs/desktop.md) · [browser.md](docs/browser.md) · [craft-onebin.md](docs/craft-onebin.md) |
| **AI agent 沙箱** | 模型循环留在盒外；`box.exec`（超时、`AbortSignal`、结束进程树）、有状态 shell、文件与 V4A 补丁工具、桌面查看/输入/管理工具（用户输入优先）、Claude / OpenAI / 通用工具适配、远程 WebSocket 与 MCP 服务器、宿主命令 | [agent.md](docs/agent.md) · [agent-remote.md](docs/agent-remote.md) · [host-commands.md](docs/host-commands.md) |
| **嵌入与隔离** | 预构建 Apache-2.0 浏览器包（`h5box-dist`）与 Node 宿主（`bin/h5box.mjs`）；`boot({ frame })` 将内核、存储与 Portal 隔到专用源（Chromium 137+ 带 DIP）；无共享内存时 `boot({ fallback: 'lite' })` 回退精简 shell | [embedding.md](docs/embedding.md) · [architecture.md](docs/architecture.md) · [lite.md](docs/lite.md) |
| **存储与快照** | 分块压缩 `.h5img` 根镜像（v3 逐块 SHA-256、Range 按需下载 + Cache API）、持久卷（如 IndexedDB）、OPFS、只读本地文件、本地项目目录读写挂载（Chromium）、内存检查点、就地回滚与克隆 | [images.md](docs/images.md) · [volumes.md](docs/volumes.md) · [local-dir.md](docs/local-dir.md) · [snapshots.md](docs/snapshots.md) |
| **网络与 Portal** | 默认关闭出网；免网关走浏览器 `fetch()` 访问 HTTP(S) 与 WebSocket（TLS 在盒内终结、页面注入的密钥不进盒），可选自托管 Wisp 网关（其他 TCP 与按端口放行的 UDP），Service Worker Portal 预览与可选公网中继 | [fetch-network.md](docs/fetch-network.md) · [architecture.md](docs/architecture.md) |
| **GPU、媒体与外设** | OpenGL ES 2/3 → WebGL 2 与 `webgpu.h` → WebGPU 命令环 GPU Worker；`/dev/webcodecs` 硬件编解码接入 FFmpeg；`/dev/dsp` 音频播放；Web Serial → `/dev/ttyUSB<n>` 串口 | [gui.md](docs/gui.md) · [webgpu.md](docs/webgpu.md) · [audio.md](docs/audio.md) · [serial.md](docs/serial.md) |
| **ARM64（实验性）** | 可选用户态 AArch64 → Wasm 翻译与解释器（`boot({ arm64: true })`，默认关闭且关闭时零下载），可运行静态、PIE 与动态链接（musl / glibc）AArch64 Linux ELF 程序（比 WebAssembly 慢一些） | [arm64-jit.md](docs/arm64-jit.md) |

## 架构

```mermaid
flowchart TB
  agent["外部 AI Agent / MCP"]
  portal["Portal Service Worker"]
  page["嵌入页面 · H5Box API（可选 iframe）"]
  kernel["内核 Worker · VFS · 网络 · 资源上限"]
  proc["进程 Worker ×N · WALI / WASI / ARM64"]
  store[("根镜像 .h5img · 持久卷 · OPFS · 本地目录")]
  disp["显示 / 桌面与 GPU Worker（Wayland · GL / WebGPU）"]

  agent -- "AgentToolkit / WebSocket / MCP" --> page
  portal -- "端口请求" --> page
  page -- "postMessage / MessagePort" --> kernel
  kernel <-- "Worker 复用池与 SharedArrayBuffer 系统调用" --> proc
  kernel --> store
  proc -- "Wayland 与 /dev/gpu" --> disp
  disp -- "画面与键鼠输入" --> page
```

- **真实 Linux 进程直接在 WebAssembly JIT 上跑**：C、C++、Rust 程序用上游 LLVM 与 Rust 工具链按开放的 [WALI](https://github.com/arjunr2/WALI) ABI 编译（[WASI preview1](docs/wasi.md) 程序也直接运行），不逐条模拟 CPU，计算类工作就是 WebAssembly JIT 的速度。不跑现成 x86 二进制；AArch64 Linux 程序可经可选翻译运行（`boot({ arm64: true })`，默认关闭，比 WebAssembly 慢一些，见 [docs/arm64-jit.md](docs/arm64-jit.md)）。
- **轻量、复用与按需下载**：干净退出的进程 Worker 回池复用（`workerReuse`）。核心运行时三个脚本约 830 KB（brotli 约 245 KB）；默认 BusyBox 系统启动只读镜像约 1 MB，大程序第一次用到才下载并缓存在浏览器里（[docs/images.md](docs/images.md)）。
- **不需要服务器**：内核、文件系统、进程和 Portal 预览全部在标签页内完成。`boot()` 默认关闭出网；按需开启 `network: { fetch: true }` 即可免网关走浏览器 `fetch()` 访问 HTTP(S) 与 WebSocket（TLS 在盒内终结，页面注入的 API 密钥不进盒，见 [docs/fetch-network.md](docs/fetch-network.md)），其他 TCP 与按端口放行的 UDP 流量可配可选的自托管 Wisp 网关。
- **沙箱边界清晰**：WebAssembly 将盒内程序限定在内核导入之内，需要与嵌入页彻底分源隔离时使用 `boot({ frame })`。仓库源码与浏览器发布件为 Apache-2.0，仅用宽松许可依赖；第三方程序独立放进根文件系统镜像（[NOTICE](NOTICE)）。

## 性能

**体积与浏览器启动**（Chromium 153，本机回环；见 [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md) 与 [docs/status.md](docs/status.md#性能与已知限制)）：

- **运行时体积**：核心 3 个脚本约 **830 KB**（brotli 约 **245 KB**）；完整 `h5box-dist` 发布件（含按需加载的显示、桌面、agent、精简、frame 与 ARM64 模块）约 **2.32 MB**；默认 BusyBox 系统首次启动只读镜像约 **1 MB**。
- **启动耗时（10 轮中位数）**：最小 `boot()` 冷 / 热就绪 **74 / 72 ms**（到 shell 提示符 **129 / 115 ms**）；完整浏览器桌面冷 / 热就绪 **151 / 113 ms**（遮罩淡出 **318 / 292 ms**，冷启 **1** 次 384 KiB Range 请求，传入 `rootfsSha256` 热启 `.h5img` **0** 次网络请求）。
- **系统调用通道**：跨 Worker 通道单次系统调用往返约 **3 µs**。

**吞吐与进程开销** —— 同一个脚本，box 跑在 Node 22 里，对照同一台机器上的原生 Linux（4 核 Xeon，2026-12-08；两边都是 GNU 工具，box 里的 awk 是 gawk、原生的是 mawk；毫秒，各跑 3 遍取中位数）：

| 命令 | 原生 | h5box |
| --- | ---: | ---: |
| `seq 1000000 \| gzip \| gunzip \| md5sum` | 256 | 857 |
| `dd if=/dev/zero bs=1M count=200 \| sha256sum` | 259 | 1,771 |
| `awk` 循环 300 万次 | 85 | 672 |
| `seq 300000 \| sort -r \| md5sum` | 47 | 205 |
| 连着起 500 次 `/bin/true`（fork、exec、wait） | 589 | 2,577 |
| `dd` 写 200 MiB 到 `/tmp` | 93 | 983 |
| `dd` 500 MiB 过管道 | 423 | 3,071 |

计算付的是 WebAssembly 的代价；起进程、管道和小 I/O 走内核跨 Worker 通道，是慢的那一边。可复现基准套件见 [bench/README.md](bench/README.md)；公开 CI 基准看板（Chromium 对照同机原生 Linux，附 Sigstore 证明）：[h5box.github.io/h5box](https://h5box.github.io/h5box/)（口径与验真见 [docs/bench-ci.md](docs/bench-ci.md)）。

<details>
<summary>更多实测数据（Wasm vs ARM64 JIT 基准套件与桌面应用启动）</summary>

**跨运行时基准套件**（[bench/results/20261208-2301.md](bench/results/20261208-2301.md)；4 核 Xeon 2.10 GHz，Linux 6.18，Node v22.23.5，3 遍中位数，单位 ms）：

| 负载 | 原生 Linux | h5box（Wasm） | h5box（ARM64 JIT） |
| --- | ---: | ---: | ---: |
| `kernels` —— 8 个 C 计算核（总墙上） | 2,122 | 3,413（1.6×；单项 0.5–1.8×） | 7,013（3.3×；单项 1.6–5.4×） |
| `tools` —— gzip/xz/sort/awk/sed/grep 处理 15 MB（总墙上） | 2,318 | 10,529（4.5×） | 16,477（7.1×） |
| `python` —— CPython 3.14 启动 + 7 项负载（总墙上） | 1,957 | 9,292（4.7×） | 21,662（11.1×） |
| `spawn-300` —— 连续启动 300 个进程 | 407 | 2,083（5.1×） | 2,445（6.0×） |
| `files-2000` —— 创建 2,000 个文件 | 116 | 238（2.1×） | 910（7.9×） |
| `pipe-256m` —— 256 MiB 数据过管道 | 162 | 1,552（9.6×） | 2,091（12.9×） |

**桌面应用启动**（Chromium 153，1280×800，本机回环，5 轮中位数；[docs/releases/v0.10.0.md](docs/releases/v0.10.0.md)）：

- **表格（`GridCraft`）**：冷启窗口 **428.5 ms**（首帧着色 **515.9 ms**，6 次 `.h5img` Range 请求）/ 热启 **352.4 ms**。
- **文档（`WordCraft`）**：冷启窗口 **751.0 ms**（首帧着色 **831.2 ms**，8 次 `.h5img` Range 请求）/ 热启 **406.8 ms**（桌面空闲预热后）。
- **演示（`DeckCraft`）**：20 页 `.pptx` 命令行渲染 **31 ms**（Chromium）/ **32 ms**（Firefox）。

</details>

## 浏览器支持与限制

- **浏览器支持**：Chromium、Firefox 上全部测试通过；WebKit（Playwright 的 Linux 构建）只作记录；真正的 Safari 与移动端尚未测试。启用了 Wasm SIMD128 的特性（可选 ARM64 翻译、FFmpeg 与部分办公和创作程序）需要 Chrome 91 / Firefox 89 / Safari 16.4 及以上版本。
- **沙箱边界**：WebAssembly 将盒内程序限定在内核导入之内；需要把 box 与 Portal 页面和嵌入页彻底分源隔离时，使用 `boot({ frame })`。实验性 Node.js（`jsExecutables`）跑在浏览器 JS 引擎上、不在 WebAssembly 边界内，默认关闭。
- **进程与内存**：Chromium 里同时约 120 个进程（单 box 默认上限 96 进程 / 256 任务）；进程之间不共享内存（`MAP_SHARED` 是各自副本）。
- **命令兼容**：agent 最常用的 477 条命令里 435 条输出与 Ubuntu 一致（91%，[docs/compat.md](docs/compat.md)）。

完整的已知限制与路线图见 [docs/status.md](docs/status.md)。

## 快速上手

### 快速开始

需要 Node.js ≥ 22.18。

```bash
npm install
npm run build
npm run serve
```

- <http://localhost:8080/> —— 浏览器桌面（文件资源管理器、任务管理器、记事本、内置浏览器；装了程序包后还有终端与 7 款办公和创作程序）。主文件夹持久保存在浏览器里（地址末尾加 `#reset` 清空重来，`?lang=zh` / `?lang=en` 切换语言，见 [docs/desktop.md](docs/desktop.md)）。
- <http://localhost:8080/dev.html> —— 开发者视图：终端加进程、文件、Portal 与活动面板。

也可以不用浏览器，直接在本机终端里进入 box（须先执行 `npm install`）：

```bash
node bin/h5box.mjs                               # 自带工具箱 shell（装完依赖即可，无需先构建）
node bin/h5box.mjs --rootfs demo/rootfs.h5img    # 使用 npm run build 构建的命令行镜像（解包程序包后含第三方命令行工具）
```

### 嵌进页面

`dist/` 来自 `npm run build` 或 GitHub Releases 的 `h5box-dist-0.10.0.tar.gz`（目前仅发 GitHub Release，未发布到 npm）：

```ts
import { boot } from './dist/h5box.js';

const box = await boot({ rootfs: '/rootfs.h5img' });
const r = await box.exec('ls /usr/bin | wc -l');             // { stdout, stderr, exitCode, ... }

// 接上一个终端（xterm.js）
const term = await box.createTerminal(xterm);
await box.run('/bin/sh', [], { terminal: term, cwd: '/root' });

// 或者把共享桌面挂载到页面容器（配 desktop.h5img 可用全部桌面应用）
await box.display.enable();
await box.display.attach(el, { desktop: true });
```

页面需要跨源隔离（`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: require-corp`）且处于安全上下文（`https` 或 `localhost`）。做不到时，`boot({ frame })` 把 box 放进专用源的 iframe（Chromium 137 起配合 DIP 嵌入页不必跨源隔离），`boot({ fallback: 'lite' })` 回退到受限的 JavaScript shell。部署文件、缓存、CSP 与预载见 [docs/embedding.md](docs/embedding.md)（显示与桌面接口见 [docs/display.md](docs/display.md)、[docs/desktop.md](docs/desktop.md)）。

### 当 AI agent 的沙箱

模型循环留在 box 外（你的页面或后端）；box 负责执行命令、读写文件和操作桌面，并提供资源上限、审计记录、检查点与回滚、宿主命令。

```ts
// 在仓库检出内经打包器，或配置 import map 后，也可写作 'h5box' 与 'h5box/agent'。
import { boot } from './dist/h5box.js';
import { AgentToolkit, serveToolkit, webSocketTransport } from './dist/agent.js';

const box = await boot({ rootfs: '/rootfs.h5img', limits: { memoryBytes: 1 << 30 } });
const kit = new AgentToolkit(box, { cwd: '/root' });
serveToolkit(kit, () => webSocketTransport('wss://backend.example/agent'), {
  credential: () => fetch('/agent-token').then((r) => r.text()),
  allow: { tools: ['shell', 'read', 'write', 'search'], read: ['/root', '/tmp'], write: ['/root'] },
});
```

同页模型循环、Claude / OpenAI / 通用函数工具适配与桌面工具见 [docs/agent.md](docs/agent.md)；后端 Hub、MCP 服务器、多用户边车与协议见 [docs/agent-remote.md](docs/agent-remote.md)；办公与创作程序 `ctl` 见 [docs/craft-onebin.md](docs/craft-onebin.md)。

## 程序包与发布件

不装程序包时，box 里只有自带的工具箱：一个简易 shell 加 36 个命令（输入 `help` 列出）。从 [v0.10.0 发布页](https://github.com/h5box/h5box/releases/tag/v0.10.0) 下载 `h5box-apps-0.10.0.tar.gz`，解压到 `demo/apps` 后重新构建 `demo/rootfs.h5img`（命令行与开发者视图镜像，含基础工具及 numpy、pandas）与 `demo/desktop.h5img`（桌面镜像，含全部桌面应用、字体及 23 个 Python 预编包）：

```bash
tar -xzf h5box-apps-0.10.0.tar.gz -C demo --strip-components=1 h5box-apps-0.10.0/apps
npm run build
```

程序包包含的内容：

- **命令行与运行时**：BusyBox、bash、GNU coreutils/grep/sed/awk/make、git、curl、sqlite3、FFmpeg、ripgrep、fd、jq、vim、lua、OpenSSH 客户端，Python 3.14（含 `pip` 及 numpy、pandas、matplotlib、Pillow、lxml、pydantic 等 23 个预编包），以及实验性 Node.js 运行时（`node`、`npm`，默认关闭；浏览器演示地址加 `?node=1` 或命令行加 `--js-executables` 开启，原因见[浏览器支持与限制](#浏览器支持与限制)）。
- **桌面、办公与创作程序**：`foot` 终端、7 款桌面与命令行合一并支持每进程 Unix 套接字 `ctl` 控制的程序（文档、表格、演示、PDF、三维建模、CAD、图像编辑）、图形示例（SDL、raylib、Dear ImGui、OpenGL ES、WebGPU）以及中文与办公字体。

[v0.10.0 发布页](https://github.com/h5box/h5box/releases/tag/v0.10.0) 同时提供：`h5box-dist-0.10.0.tar.gz`（预构建的 Apache-2.0 浏览器运行时，约 2.32 MB，可直接托管、无需从源码构建）、`h5box-apps-0.10.0-source.tar`（copyleft 程序及同程序共链组件的对应源码）与 `SHA256SUMS`。完整清单与许可详见包内 `THIRD-PARTY.md`、[docs/third-party-programs.md](docs/third-party-programs.md) 与 [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md)。

## 文档

[docs/README.md](docs/README.md) 是全部文档的总目录。推荐先看 [docs/releases/v0.10.0.md](docs/releases/v0.10.0.md)（v0.10.0 发布说明）、[docs/status.md](docs/status.md)（能力、限制与数字）、[docs/architecture.md](docs/architecture.md)（架构说明）、[docs/embedding.md](docs/embedding.md)（嵌入与部署），在仓库里开发以 [AGENTS.md](AGENTS.md) 为准。

## 许可

仓库源码与浏览器运行时（`h5box-dist`）采用 [Apache-2.0](LICENSE)。仓库里的第三方材料见 [NOTICE](NOTICE)。程序包 `h5box-apps` 中的第三方程序保留各自许可（[docs/third-party-programs.md](docs/third-party-programs.md)）。
